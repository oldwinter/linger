package localmodels

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

// Relocation phases reported to clients.
const (
	RelocationPhasePreflight = "preflight"
	RelocationPhaseCopying   = "copying"
	RelocationPhaseVerifying = "verifying"
	RelocationPhaseSwitching = "switching"
	RelocationPhaseCleaning  = "cleaning"
	RelocationPhaseDone      = "done"
	RelocationPhaseFailed    = "failed"
	RelocationPhaseCancelled = "cancelled"
)

// relocationSafetyMarginBytes is held back from the destination volume check.
const relocationSafetyMarginBytes = 256 * 1024 * 1024

var (
	// ErrRelocationInProgress reports a relocation job is already running.
	ErrRelocationInProgress = errors.New("a models directory relocation is already in progress")
	// ErrRelocationBusyModels reports a model must be stopped first.
	ErrRelocationBusyModels = errors.New("stop or unload running local models before relocating the models folder")
	// ErrRelocationInvalidPath reports an unusable target path.
	ErrRelocationInvalidPath = errors.New("invalid relocation target path")
	// ErrRelocationInsufficientSpace reports the destination drive is full.
	ErrRelocationInsufficientSpace = errors.New("not enough free space on the destination drive")
	// ErrRelocationSymlinkEscape reports a symlink inside the source folder.
	ErrRelocationSymlinkEscape = errors.New("models folder contains a symbolic link; relocation refuses to follow it")
)

// RelocationStatus is a point-in-time view of the single relocation job.
type RelocationStatus struct {
	Phase          string  `json:"phase"`
	SourceDir      string  `json:"source_dir,omitempty"`
	TargetDir      string  `json:"target_dir,omitempty"`
	FilesTotal     int     `json:"files_total"`
	FilesCopied    int     `json:"files_copied"`
	BytesTotal     int64   `json:"bytes_total"`
	BytesCopied    int64   `json:"bytes_copied"`
	CurrentFile    string  `json:"current_file,omitempty"`
	SpeedBps       float64 `json:"speed_bps"`
	SameFilesystem bool    `json:"same_filesystem"`
	Warning        string  `json:"warning,omitempty"`
	ErrorCode      string  `json:"error_code,omitempty"`
	ErrorMessage   string  `json:"error_message,omitempty"`
	StartedAt      string  `json:"started_at,omitempty"`
	UpdatedAt      string  `json:"updated_at,omitempty"`
}

// RelocationPreflight previews a relocation without starting it.
type RelocationPreflight struct {
	SourceDir      string `json:"source_dir"`
	TargetDir      string `json:"target_dir"`
	FilesTotal     int    `json:"files_total"`
	BytesTotal     int64  `json:"bytes_total"`
	FreeBytes      uint64 `json:"free_bytes"`
	SameFilesystem bool   `json:"same_filesystem"`
	RequiresCopy   bool   `json:"requires_copy"`
}

// DirRelocator relocates one managed directory (the local models folder)
// with single-flight execution, integrity verification, atomic switch, and
// fail-closed rollback. Hooks keep persistence and live-state refresh in the
// owning package.
type DirRelocator struct {
	// SourceDir is the current models directory (canonicalized by caller).
	SourceDir string
	// IsBusy reports whether relocation must currently refuse (a model is
	// loaded/loading/downloading or inference is active).
	IsBusy func() (bool, string)
	// PersistSwitch atomically persists the new directory location (config
	// write). Called only after data is fully in place at the target.
	PersistSwitch func(ctx context.Context, newDir string) error
	// OnSwitched refreshes live in-process state after a successful switch.
	OnSwitched func(ctx context.Context, newDir string)
	// FreeSpace overrides disk-free lookup (tests).
	FreeSpace func(dir string) (uint64, error)
	// Now overrides the clock (tests).
	Now func() time.Time
	// CopyBufferBytes overrides the streaming copy buffer size (tests).
	CopyBufferBytes int
	// forceSameFilesystem overrides device detection (tests only).
	forceSameFilesystem *bool

	mu  sync.Mutex
	job *relocationJob
}

type relocationJob struct {
	ctx    context.Context
	cancel context.CancelFunc
	status RelocationStatus
	// committing is set atomically with the cancel check when the job enters
	// the uncancellable commit phase (rename + config persist). Guarded by
	// DirRelocator.mu.
	committing bool
	// reservation is the shared exclusive storage-mutation reservation held
	// for the whole job lifecycle.
	reservation *storageReservation
}

// NewDirRelocator builds a relocator for sourceDir.
func NewDirRelocator(sourceDir string, isBusy func() (bool, string), persist func(ctx context.Context, newDir string) error) *DirRelocator {
	return &DirRelocator{SourceDir: filepath.Clean(sourceDir), IsBusy: isBusy, PersistSwitch: persist}
}

func (r *DirRelocator) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

func (r *DirRelocator) freeSpace(dir string) (uint64, error) {
	if r.FreeSpace != nil {
		return r.FreeSpace(dir)
	}
	return diskFreeBytesForDir(dir)
}

// CanonicalizeRelocationTarget resolves targetDir against its nearest
// existing ancestor, rejecting relative paths and overlaps with sourceDir.
func CanonicalizeRelocationTarget(sourceDir, targetDir string) (string, error) {
	raw := strings.TrimSpace(targetDir)
	if raw == "" || strings.ContainsRune(raw, 0) {
		return "", fmt.Errorf("%w: empty target", ErrRelocationInvalidPath)
	}
	if !filepath.IsAbs(raw) {
		return "", fmt.Errorf("%w: target must be an absolute path", ErrRelocationInvalidPath)
	}
	source := canonicalizePath(filepath.Clean(sourceDir))
	target := canonicalizePath(raw)
	if pathsEqual(source, target) {
		return "", fmt.Errorf("%w: target is the current models folder", ErrRelocationInvalidPath)
	}
	if relocationPathWithin(target, source) {
		return "", fmt.Errorf("%w: target is inside the current models folder", ErrRelocationInvalidPath)
	}
	if relocationPathWithin(source, target) {
		return "", fmt.Errorf("%w: target contains the current models folder", ErrRelocationInvalidPath)
	}
	return target, nil
}

func canonicalizePath(raw string) string {
	cleaned := filepath.Clean(raw)
	ancestor := cleaned
	suffix := ""
	for {
		if _, err := os.Lstat(ancestor); err == nil {
			break
		}
		parent := filepath.Dir(ancestor)
		if parent == ancestor {
			break
		}
		suffix = filepath.Join(filepath.Base(ancestor), suffix)
		ancestor = parent
	}
	if resolved, err := filepath.EvalSymlinks(ancestor); err == nil {
		ancestor = resolved
	}
	if suffix != "" {
		return filepath.Clean(filepath.Join(ancestor, suffix))
	}
	return filepath.Clean(ancestor)
}

func pathsEqual(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

func relocationPathWithin(child, parent string) bool {
	child = filepath.Clean(child)
	parent = filepath.Clean(parent)
	if pathsEqual(child, parent) {
		return false
	}
	rel, err := filepath.Rel(parent, child)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// currentSourceDir reads SourceDir under mu so polling, preflight, and
// SetSourceDir never race.
func (r *DirRelocator) currentSourceDir() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return filepath.Clean(r.SourceDir)
}

// Preflight validates a relocation to targetDir (already resolved to the
// final directory by the caller) without mutating anything beyond ensuring
// the target parent exists.
func (r *DirRelocator) Preflight(ctx context.Context, targetDir string) (RelocationPreflight, error) {
	if err := ctx.Err(); err != nil {
		return RelocationPreflight{}, err
	}
	if r.IsBusy != nil {
		if busy, _ := r.IsBusy(); busy {
			return RelocationPreflight{}, ErrRelocationBusyModels
		}
	}
	source := r.currentSourceDir()
	if !filepath.IsAbs(source) {
		return RelocationPreflight{}, fmt.Errorf("%w: current models folder must be absolute", ErrRelocationInvalidPath)
	}
	info, err := os.Lstat(source)
	if err != nil {
		return RelocationPreflight{}, fmt.Errorf("%w: current models folder is unavailable", ErrRelocationInvalidPath)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return RelocationPreflight{}, fmt.Errorf("%w: current models folder is not a real directory", ErrRelocationInvalidPath)
	}
	files, bytesTotal, err := scanRelocationTree(ctx, source)
	if err != nil {
		return RelocationPreflight{}, err
	}
	// The final target must not already exist (even as an empty directory):
	// publication renames onto the exact path, so any pre-existing entry
	// would be ambiguous or fail unpredictably per platform.
	if _, terr := os.Lstat(targetDir); terr == nil {
		return RelocationPreflight{}, fmt.Errorf("%w: target already exists; choose a folder that does not exist yet", ErrRelocationInvalidPath)
	} else if !os.IsNotExist(terr) {
		return RelocationPreflight{}, fmt.Errorf("%w: cannot inspect target: %w", ErrRelocationInvalidPath, terr)
	}
	parent := filepath.Dir(targetDir)
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return RelocationPreflight{}, fmt.Errorf("%w: cannot prepare target parent: %w", ErrRelocationInvalidPath, err)
	}
	// Probe writability now so a read-only parent fails preflight instead of
	// surfacing mid-move after copying has begun.
	if err := probeDirWritable(parent); err != nil {
		return RelocationPreflight{}, fmt.Errorf("%w: target parent is not writable: %w", ErrRelocationInvalidPath, err)
	}
	if err := ctx.Err(); err != nil {
		return RelocationPreflight{}, err
	}
	sameFS := sameFilesystemForRelocate(source, parent)
	if r.forceSameFilesystem != nil {
		sameFS = *r.forceSameFilesystem
	}
	freeBytes, ferr := r.freeSpace(parent)
	if ferr != nil {
		return RelocationPreflight{}, fmt.Errorf("%w: cannot check free space on target drive", ErrRelocationInvalidPath)
	}
	requiredFreeBytes, rerr := relocationRequiredFreeBytes(bytesTotal, relocationSafetyMarginBytes)
	if rerr != nil {
		return RelocationPreflight{}, rerr
	}
	if !sameFS && freeBytes < requiredFreeBytes {
		return RelocationPreflight{}, ErrRelocationInsufficientSpace
	}
	return RelocationPreflight{
		SourceDir: source, TargetDir: targetDir,
		FilesTotal: files, BytesTotal: bytesTotal, FreeBytes: freeBytes,
		SameFilesystem: sameFS, RequiresCopy: !sameFS,
	}, nil
}

// probeDirWritable creates and removes a probe file in dir.
func probeDirWritable(dir string) error {
	f, err := os.CreateTemp(dir, ".linger-relocate-probe-*")
	if err != nil {
		return err
	}
	name := f.Name()
	_ = f.Close()
	return os.Remove(name)
}

// SetSourceDir updates the managed source directory after a successful
// relocation so subsequent jobs start from the new location.
func (r *DirRelocator) SetSourceDir(dir string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.SourceDir = filepath.Clean(dir)
}

// DiskFreeBytes returns free bytes on the volume holding dir.
func DiskFreeBytes(dir string) (uint64, error) {
	return diskFreeBytesForDir(dir)
}

// Status returns the current job status, or a preflight-phase idle status.
func (r *DirRelocator) Status() RelocationStatus {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.job == nil {
		return RelocationStatus{Phase: RelocationPhasePreflight, SourceDir: filepath.Clean(r.SourceDir)}
	}
	return r.job.status
}

// Start begins relocation asynchronously. It reserves the single job slot
// atomically before preflight so status polling, a concurrent Start, and
// Cancel during preflight are all race-free and single-flight. It fails fast
// with ErrRelocationInProgress when a job is already running.
func (r *DirRelocator) Start(ctx context.Context, targetDir string) (RelocationStatus, error) {
	jobCtx, cancel := context.WithCancel(context.Background())
	now := r.now().UTC().Format(time.RFC3339Nano)
	r.mu.Lock()
	if r.job != nil && isActivePhase(r.job.status.Phase) {
		r.mu.Unlock()
		cancel()
		return RelocationStatus{}, ErrRelocationInProgress
	}
	reservation := tryAcquireStorageReservation()
	if reservation == nil {
		r.mu.Unlock()
		cancel()
		return RelocationStatus{}, ErrStorageMutationBusy
	}
	r.job = &relocationJob{
		ctx:         jobCtx,
		cancel:      cancel,
		reservation: reservation,
		status: RelocationStatus{
			Phase: RelocationPhasePreflight, SourceDir: filepath.Clean(r.SourceDir), TargetDir: targetDir,
			StartedAt: now, UpdatedAt: now,
		},
	}
	r.mu.Unlock()

	preflight, err := r.Preflight(jobCtx, targetDir)
	if err != nil {
		if jobCtx.Err() != nil {
			r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCancelled })
			reservation.release()
			return r.Status(), nil //nolint:nilerr // user cancellation during preflight is a clean cancelled status, not a Start failure
		}
		r.clearJob(jobCtx)
		reservation.release()
		cancel()
		return RelocationStatus{}, err
	}
	if jobCtx.Err() != nil {
		r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCancelled })
		reservation.release()
		return r.Status(), nil //nolint:nilerr // cancelled after preflight succeeded; report the cancelled job status
	}
	r.mu.Lock()
	if r.job == nil || r.job.ctx != jobCtx {
		r.mu.Unlock()
		reservation.release()
		cancel()
		return RelocationStatus{}, ErrRelocationInProgress
	}
	r.job.status.SourceDir = preflight.SourceDir
	r.job.status.TargetDir = preflight.TargetDir
	r.job.status.FilesTotal = preflight.FilesTotal
	r.job.status.BytesTotal = preflight.BytesTotal
	r.job.status.SameFilesystem = preflight.SameFilesystem
	r.mu.Unlock()
	go r.run(jobCtx, preflight)
	return r.Status(), nil
}

func (r *DirRelocator) clearJob(ctx context.Context) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.job != nil && r.job.ctx == ctx {
		r.job = nil
	}
}

// Cancel cancels the running relocation, if any. Once the job is committing
// (atomic rename + config persist) it returns false and the move finishes.
func (r *DirRelocator) Cancel() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.job == nil || !isActivePhase(r.job.status.Phase) || r.job.committing {
		return false
	}
	r.job.cancel()
	return true
}

// tryBeginCommit atomically transitions the job into the uncancellable commit
// phase when it has not been cancelled. It returns false when cancellation
// already won, in which case the caller must abort without persisting.
func (r *DirRelocator) tryBeginCommit() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.job == nil || r.job.committing {
		return false
	}
	if r.job.ctx != nil && r.job.ctx.Err() != nil {
		return false
	}
	r.job.committing = true
	r.job.status.Phase = RelocationPhaseSwitching
	r.job.status.UpdatedAt = r.now().UTC().Format(time.RFC3339Nano)
	return true
}

func (r *DirRelocator) busyNow() bool {
	if r.IsBusy == nil {
		return false
	}
	busy, _ := r.IsBusy()
	return busy
}

func isActivePhase(phase string) bool {
	switch phase {
	case RelocationPhasePreflight, RelocationPhaseCopying, RelocationPhaseVerifying, RelocationPhaseSwitching, RelocationPhaseCleaning:
		return true
	default:
		return false
	}
}

func (r *DirRelocator) setStatus(update func(*RelocationStatus)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.job == nil {
		return
	}
	update(&r.job.status)
	r.job.status.UpdatedAt = r.now().UTC().Format(time.RFC3339Nano)
}

func (r *DirRelocator) fail(code string, err error) {
	r.setStatus(func(s *RelocationStatus) {
		s.Phase = RelocationPhaseFailed
		s.ErrorCode = code
		s.ErrorMessage = err.Error()
	})
}

func (r *DirRelocator) run(ctx context.Context, preflight RelocationPreflight) {
	defer r.releaseJobReservation(ctx)
	source := preflight.SourceDir
	target := preflight.TargetDir
	if preflight.SameFilesystem {
		if r.runSameFilesystem(ctx, source, target) {
			return
		}
	}
	r.runCrossFilesystem(ctx, source, target, preflight)
}

func (r *DirRelocator) releaseJobReservation(ctx context.Context) {
	r.mu.Lock()
	var reservation *storageReservation
	if r.job != nil && r.job.ctx == ctx {
		reservation = r.job.reservation
	}
	r.mu.Unlock()
	reservation.release()
}

// runSameFilesystem attempts the atomic rename fast path. It returns false
// when the rename proves impossible (cross-device) and the caller should
// fall back to copy+verify.
func (r *DirRelocator) runSameFilesystem(ctx context.Context, source, target string) bool {
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		r.fail("TARGET_PREPARE_FAILED", err)
		return true
	}
	if r.busyNow() {
		r.fail("MODELS_BUSY", ErrRelocationBusyModels)
		return true
	}
	if !r.tryBeginCommit() {
		r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCancelled })
		return true
	}
	// Preflight rejects pre-existing targets; refuse any target that
	// appeared by publication time instead of renaming onto it.
	if _, err := os.Lstat(target); err == nil {
		r.fail("TARGET_CONFLICT", fmt.Errorf("target appeared during relocation"))
		return true
	} else if !os.IsNotExist(err) {
		r.fail("TARGET_READ_FAILED", err)
		return true
	}
	if err := os.Rename(source, target); err != nil {
		if isCrossDeviceError(err) {
			// The commit gate already fired; fall back to the copy path with
			// a fresh job context state by clearing the committing flag.
			r.mu.Lock()
			if r.job != nil {
				r.job.committing = false
			}
			r.mu.Unlock()
			return false
		}
		r.fail("RENAME_FAILED", err)
		return true
	}
	if err := r.persist(context.Background(), target); err != nil {
		// Roll the directory back so config and data stay consistent.
		if rerr := os.Rename(target, source); rerr != nil {
			r.fail("CONFIG_SWITCH_FAILED_ROLLBACK_FAILED", fmt.Errorf("persist failed (%w) and rollback failed: %w", err, rerr))
			return true
		}
		r.fail("CONFIG_SWITCH_FAILED", err)
		return true
	}
	r.afterSwitch(context.Background(), target)
	r.setStatus(func(s *RelocationStatus) {
		s.Phase = RelocationPhaseDone
		s.FilesCopied = s.FilesTotal
		s.BytesCopied = s.BytesTotal
	})
	return true
}

func (r *DirRelocator) runCrossFilesystem(ctx context.Context, source, target string, preflight RelocationPreflight) {
	parent := filepath.Dir(target)
	staging := filepath.Join(parent, ".linger-models-staging-"+randomSuffix())
	r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCopying })
	manifest, err := r.copyTree(ctx, source, staging, &preflight)
	// A verified staging file may be the only intact copy if the original
	// changed before publication. Apply the same checks as config rollback
	// before reporting the terminal status.
	cleanupStaging := func() {
		if _, err := os.Lstat(staging); os.IsNotExist(err) {
			return
		}
		// A cancellation stops copying, but checking completed files can take time.
		r.setStatus(func(s *RelocationStatus) {
			s.Phase = RelocationPhaseCleaning
			s.CurrentFile = ""
		})
		if kept, err := cleanupManifestTree(staging, source, manifest, true); err != nil || len(kept) != 0 {
			r.setStatus(func(s *RelocationStatus) {
				s.Warning = "Relocation retained files for recovery in " + staging
			})
		}
	}
	if err != nil {
		cleanupStaging()
		if errors.Is(err, context.Canceled) || ctx.Err() != nil {
			r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCancelled })
			return
		}
		r.fail("COPY_FAILED", err)
		return
	}
	r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseVerifying })
	if err := verifyTreesIdentical(ctx, source, staging); err != nil {
		cleanupStaging()
		if errors.Is(err, context.Canceled) || ctx.Err() != nil {
			r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCancelled })
			return
		}
		r.fail("VERIFY_FAILED", err)
		return
	}
	if r.busyNow() {
		cleanupStaging()
		r.fail("MODELS_BUSY", ErrRelocationBusyModels)
		return
	}
	if !r.tryBeginCommit() {
		cleanupStaging()
		r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCancelled })
		return
	}
	if err := publishStagingDir(staging, target); err != nil {
		cleanupStaging()
		code := "SWITCH_RENAME_FAILED"
		if errors.Is(err, errTargetConflict) {
			code = "TARGET_NOT_EMPTY"
		}
		r.fail(code, err)
		return
	}
	if err := r.persist(context.Background(), target); err != nil {
		// Manifest-only rollback: remove solely unchanged, positively
		// identified copies; late user files in the published tree stay
		// untouched and are reported. The source remains the live copy.
		keptRollback, _ := cleanupManifestTree(target, source, manifest, true)
		if len(keptRollback) > 0 {
			r.fail("CONFIG_SWITCH_FAILED", fmt.Errorf("%w; rollback retained files at: %s", err, strings.Join(keptRollback, ", ")))
		} else {
			r.fail("CONFIG_SWITCH_FAILED", err)
		}
		return
	}
	r.afterSwitch(context.Background(), target)
	r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCleaning })
	// Publication and the live refresh can outlast a removable drive.
	// Check the entire published copy before removing even one original.
	if err := verifyPublishedModels(target, manifest); err != nil {
		if rollbackErr := r.persist(context.Background(), source); rollbackErr != nil {
			r.fail("VERIFY_FAILED_ROLLBACK_FAILED", fmt.Errorf("%w; originals retained at %s but config rollback failed: %w", err, source, rollbackErr))
			return
		}
		r.afterSwitch(context.Background(), source)
		r.fail("VERIFY_FAILED", err)
		return
	}
	kept, cerr := cleanupManifestTree(source, target, manifest, false)
	if len(kept) > 0 {
		// Cleanup may have stopped keeping pace with the target volume.
		// Only suggest manual cleanup when the retained copy still verifies.
		if err := verifyPublishedModels(target, manifest); err != nil {
			r.fail("VERIFY_FAILED", fmt.Errorf("%w; retained originals: %s", err, strings.Join(kept, ", ")))
			return
		}
		r.setStatus(func(s *RelocationStatus) {
			s.Phase = RelocationPhaseDone
			s.Warning = fmt.Sprintf("Some files appeared in the old models folder during the move and were left untouched: %s. Nothing was lost; delete them manually when ready.", strings.Join(kept, ", "))
		})
		return
	}
	if cerr != nil {
		r.setStatus(func(s *RelocationStatus) {
			s.Phase = RelocationPhaseDone
			s.Warning = fmt.Sprintf("The old models folder could not be fully removed yet: %s (%v). It can be deleted manually later; nothing was lost.", source, cerr)
		})
		return
	}
	r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseDone })
}

var errTargetConflict = errors.New("target appeared during relocation")

// publishStagingDir atomically publishes the verified staging tree at target.
// It never removes or replaces an unowned entry: an existing target must be a
// verified-empty directory (the preflight placeholder), and every inspection
// error fails closed.
func publishStagingDir(staging, target string) error {
	switch _, err := os.Lstat(target); {
	case err == nil:
		return fmt.Errorf("%w: target already exists", errTargetConflict)
	case os.IsNotExist(err):
	default:
		return fmt.Errorf("%w: cannot inspect target: %w", errTargetConflict, err)
	}
	if err := os.Rename(staging, target); err != nil {
		return err
	}
	return nil
}

// copiedFileRecord identifies one verified copied file for manifest-only
// cleanup of the source tree.
type copiedFileRecord struct {
	Source, Destination os.FileInfo
	SHA256              string
}

func verifyPublishedModels(target string, manifest map[string]copiedFileRecord) error {
	if info, err := os.Lstat(target); err != nil || !info.IsDir() {
		return errors.New("published models folder is unavailable")
	}
	for rel, rec := range manifest {
		if !manifestMatches(filepath.Join(target, rel), rec, true) {
			return fmt.Errorf("published model file changed or is unavailable: %s", rel)
		}
	}
	return nil
}

// cleanupManifestTree removes only positively identified manifest entries:
// each candidate is isolated by a same-directory rename, then its physical
// identity and SHA-256 digest must match the copied manifest before it is
// unlinked. New, changed, replaced, or unverifiable entries are preserved
// untouched (restored to their path, or kept at the isolation path when the
// original path was retaken) and reported in kept.
func cleanupManifestTree(root, retainedRoot string, manifest map[string]copiedFileRecord, useDestIdentity bool) ([]string, error) {
	var kept []string
	var dirs []string
	walkErr := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			rel, rerr := filepath.Rel(root, path)
			if rerr == nil {
				kept = append(kept, rel)
			}
			return nil
		}
		if path == root {
			return nil
		}
		rel, rerr := filepath.Rel(root, path)
		if rerr != nil {
			kept = append(kept, path)
			return nil //nolint:nilerr // unrelatable entry is kept untouched; continue inspecting siblings
		}
		if d.IsDir() {
			dirs = append(dirs, path)
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 || !d.Type().IsRegular() {
			kept = append(kept, rel)
			return nil
		}
		rec, ok := manifest[rel]
		if !ok {
			kept = append(kept, rel)
			return nil
		}
		removed, keptPath := unlinkManifestVerified(path, filepath.Join(retainedRoot, rel), rec, useDestIdentity)
		if !removed {
			kept = append(kept, keptPath)
		}
		return nil
	})
	if walkErr != nil {
		return kept, walkErr
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		entries, rerr := os.ReadDir(dirs[i])
		if rerr == nil && len(entries) == 0 {
			_ = os.Remove(dirs[i])
		}
	}
	if len(kept) == 0 {
		if entries, rerr := os.ReadDir(root); rerr == nil && len(entries) == 0 {
			if err := os.Remove(root); err != nil {
				return kept, err
			}
		}
	}
	sort.Strings(kept)
	return kept, nil
}

// unlinkManifestVerified isolates path via a same-directory rename and
// unlinks it only when identity and SHA-256 still match the manifest. On
// any mismatch it restores the file to its original path when possible and
// otherwise keeps it at the isolation path, which it returns as keptPath.
func unlinkManifestVerified(path, retainedPath string, rec copiedFileRecord, useDestIdentity bool) (bool, string) {
	// Avoid moving or hashing a large file if its peer is already missing.
	if !manifestMetadataMatches(retainedPath, rec, !useDestIdentity) {
		return false, path
	}
	isolated := filepath.Join(filepath.Dir(path), ".linger-relocate-isolate-"+randomSuffix())
	if err := os.Rename(path, isolated); err != nil {
		return false, path
	}
	// An open file can still be read after its path disappears. Check the
	// paths again after streaming both files, immediately before removal.
	if manifestMatches(isolated, rec, useDestIdentity) &&
		manifestMatches(retainedPath, rec, !useDestIdentity) &&
		manifestMetadataMatches(isolated, rec, useDestIdentity) &&
		manifestMetadataMatches(retainedPath, rec, !useDestIdentity) &&
		os.Remove(isolated) == nil {
		return true, ""
	}
	// Atomic no-replace restore: never overwrite a file that appeared at
	// the original path while hashing; keep the isolated copy intact.
	if err := restoreIsolatedNoReplace(isolated, path); err == nil {
		return false, path
	}
	return false, isolated
}

func manifestMetadataMatches(path string, rec copiedFileRecord, useDestIdentity bool) bool {
	info, err := os.Lstat(path)
	want := rec.Source
	if useDestIdentity {
		want = rec.Destination
	}
	return err == nil && sameRelocationFile(want, info)
}

func sameRelocationFile(want, info os.FileInfo) bool {
	return want != nil && info.Mode().IsRegular() && info.Size() == want.Size() &&
		info.ModTime().Equal(want.ModTime()) && sameRelocationIdentity(want, info)
}

func sameRelocationIdentity(want, info os.FileInfo) bool {
	// Two unknown inode numbers are not proof of identity. On Windows,
	// SameFile checks the volume and file ID instead of a Unix inode.
	if runtime.GOOS != "windows" {
		if _, ino := fileIdentityOf(want); ino == 0 {
			return false
		}
	}
	return os.SameFile(want, info)
}

func manifestMatches(path string, rec copiedFileRecord, useDestIdentity bool) bool {
	if rec.SHA256 == "" || !manifestMetadataMatches(path, rec, useDestIdentity) {
		return false
	}
	digest, err := sha256OfFile(context.Background(), path)
	return err == nil && digest == rec.SHA256
}

// persist and afterSwitch run the optional hooks.
func (r *DirRelocator) persist(ctx context.Context, target string) error {
	if r.PersistSwitch == nil {
		return nil
	}
	if err := r.PersistSwitch(ctx, target); err != nil {
		return err
	}
	return nil
}

func (r *DirRelocator) afterSwitch(ctx context.Context, target string) {
	if r.OnSwitched != nil {
		r.OnSwitched(ctx, target)
	}
}

func (r *DirRelocator) copyTree(ctx context.Context, source, staging string, preflight *RelocationPreflight) (map[string]copiedFileRecord, error) {
	manifest := map[string]copiedFileRecord{}
	bufSize := r.CopyBufferBytes
	if bufSize <= 0 {
		bufSize = 128 * 1024
	}
	buf := make([]byte, bufSize)
	started := r.now()
	var copiedBytes int64
	var copiedFiles int
	lastProgress := started
	err := filepath.WalkDir(source, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		rel, rerr := filepath.Rel(source, path)
		if rerr != nil {
			return rerr
		}
		dest := filepath.Join(staging, rel)
		if d.Type()&os.ModeSymlink != 0 {
			return ErrRelocationSymlinkEscape
		}
		if d.IsDir() {
			return os.MkdirAll(dest, 0o700)
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("unsupported special file in models folder: %s", rel)
		}
		info, ierr := d.Info()
		if ierr != nil {
			return ierr
		}
		r.setStatus(func(s *RelocationStatus) { s.CurrentFile = rel })
		rec, cerr := copyFileStreaming(ctx, path, dest, info, buf)
		// A cancellation during the final write or sync can still leave a
		// complete file. Register it for two-sided cleanup before stopping.
		if rec.SHA256 != "" {
			manifest[rel] = rec
		}
		if cerr != nil {
			return cerr
		}
		copiedFiles++
		copiedBytes += info.Size()
		now := r.now()
		if now.Sub(lastProgress) >= 250*time.Millisecond || copiedFiles == preflight.FilesTotal {
			elapsed := now.Sub(started).Seconds()
			speed := float64(0)
			if elapsed > 0 {
				speed = float64(copiedBytes) / elapsed
			}
			lastProgress = now
			r.setStatus(func(s *RelocationStatus) {
				s.FilesCopied = copiedFiles
				s.BytesCopied = copiedBytes
				s.SpeedBps = speed
			})
		}
		return nil
	})
	if err != nil {
		return manifest, err
	}
	r.setStatus(func(s *RelocationStatus) {
		s.FilesCopied = copiedFiles
		s.BytesCopied = copiedBytes
		s.CurrentFile = ""
	})
	return manifest, nil
}

func copyFileStreaming(ctx context.Context, src, dest string, info os.FileInfo, buf []byte) (copiedFileRecord, error) {
	in, err := os.Open(src)
	if err != nil {
		return copiedFileRecord{}, err
	}
	defer in.Close()
	source, err := in.Stat()
	if err != nil {
		return copiedFileRecord{}, err
	}
	if !sameRelocationFile(info, source) {
		return copiedFileRecord{}, fmt.Errorf("source changed before copy: %s", src)
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return copiedFileRecord{}, err
	}
	out, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_EXCL, source.Mode().Perm())
	if err != nil {
		return copiedFileRecord{}, err
	}
	var total int64
	hasher := sha256.New()
	var copyErr error
	for {
		if ctx.Err() != nil {
			break
		}
		n, rerr := in.Read(buf)
		if n > 0 {
			written := 0
			for written < n {
				m, werr := out.Write(buf[written:n])
				written += m
				total += int64(m)
				if werr != nil {
					copyErr = werr
					break
				}
				_, _ = hasher.Write(buf[written-m : written])
			}
			if copyErr != nil {
				break
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			copyErr = rerr
			break
		}
	}
	syncErr := out.Sync()
	output, statErr := out.Stat()
	closeErr := out.Close()

	// A name can be taken over while the output handle is open. Never
	// adopt or remove a replacement, even if its size and contents match.
	current, pathErr := os.Lstat(dest)
	if err := errors.Join(statErr, pathErr); err != nil {
		return copiedFileRecord{}, err
	}
	if !current.Mode().IsRegular() || !sameRelocationIdentity(output, current) {
		return copiedFileRecord{}, fmt.Errorf("staging file changed during copy: %s", dest)
	}
	copyFailed := copyErr != nil || syncErr != nil || closeErr != nil || total != source.Size() || current.Size() != total
	if copyFailed {
		// Remove our incomplete or size-mismatched staging file whenever the
		// source path still exists on disk so corrupt partial copies never
		// linger in staging or block staging directory cleanup.
		if original, err := os.Lstat(src); err == nil && original.Mode().IsRegular() {
			_ = os.Remove(dest)
		}
	}
	if err := errors.Join(copyErr, syncErr, closeErr); err != nil {
		return copiedFileRecord{}, err
	}
	if total != source.Size() || current.Size() != total {
		if err := ctx.Err(); err != nil {
			return copiedFileRecord{}, err
		}
		return copiedFileRecord{}, fmt.Errorf("size changed during copy: %s", src)
	}
	return copiedFileRecord{Source: source, Destination: current, SHA256: hex.EncodeToString(hasher.Sum(nil))}, ctx.Err()
}

func verifyTreesIdentical(ctx context.Context, source, staging string) error {
	srcFiles, err := listTreeFiles(ctx, source)
	if err != nil {
		return err
	}
	dstFiles, err := listTreeFiles(ctx, staging)
	if err != nil {
		return err
	}
	if len(srcFiles) != len(dstFiles) {
		return fmt.Errorf("file count mismatch: source %d, copied %d", len(srcFiles), len(dstFiles))
	}
	for rel, srcInfo := range srcFiles {
		dstInfo, ok := dstFiles[rel]
		if !ok {
			return fmt.Errorf("copied file missing: %s", rel)
		}
		if srcInfo.Size() != dstInfo.Size() {
			return fmt.Errorf("size mismatch for %s: source %d, copied %d", rel, srcInfo.Size(), dstInfo.Size())
		}
		srcHash, err := sha256OfFile(ctx, filepath.Join(source, rel))
		if err != nil {
			return err
		}
		dstHash, err := sha256OfFile(ctx, filepath.Join(staging, rel))
		if err != nil {
			return err
		}
		if srcHash != dstHash {
			return fmt.Errorf("content mismatch for %s", rel)
		}
	}
	return nil
}

func listTreeFiles(ctx context.Context, root string) (map[string]os.FileInfo, error) {
	out := map[string]os.FileInfo{}
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if d.Type()&os.ModeSymlink != 0 {
			return ErrRelocationSymlinkEscape
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("unsupported special file: %s", path)
		}
		info, ierr := d.Info()
		if ierr != nil {
			return ierr
		}
		rel, rerr := filepath.Rel(root, path)
		if rerr != nil {
			return rerr
		}
		out[rel] = info
		return nil
	})
	return out, err
}

func sha256OfFile(ctx context.Context, path string) (string, error) {
	f, err := openNoFollowReadOnly(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("path is not a regular file")
	}
	h := sha256.New()
	buf := make([]byte, 128*1024)
	for {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		n, rerr := f.Read(buf)
		if n > 0 {
			_, _ = h.Write(buf[:n])
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return "", rerr
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func scanRelocationTree(ctx context.Context, root string) (int, int64, error) {
	files := 0
	var total int64
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if d.Type()&os.ModeSymlink != 0 {
			return ErrRelocationSymlinkEscape
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("unsupported special file in models folder: %s", path)
		}
		info, ierr := d.Info()
		if ierr != nil {
			return ierr
		}
		files++
		total += info.Size()
		return nil
	})
	return files, total, err
}

func randomSuffix() string {
	var b [6]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b[:])
}
