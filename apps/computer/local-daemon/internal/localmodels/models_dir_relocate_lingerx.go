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
	// Target must be absent or an empty directory.
	if tinfo, terr := os.Lstat(targetDir); terr == nil {
		if tinfo.Mode()&os.ModeSymlink != 0 || !tinfo.IsDir() {
			return RelocationPreflight{}, fmt.Errorf("%w: target exists and is not a directory", ErrRelocationInvalidPath)
		}
		entries, rerr := os.ReadDir(targetDir)
		if rerr != nil {
			return RelocationPreflight{}, rerr
		}
		if len(entries) > 0 {
			return RelocationPreflight{}, fmt.Errorf("%w: target folder is not empty", ErrRelocationInvalidPath)
		}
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
	if !sameFS && freeBytes < uint64(bytesTotal)+relocationSafetyMarginBytes {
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
	r.job = &relocationJob{
		ctx:    jobCtx,
		cancel: cancel,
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
			return r.Status(), nil //nolint:nilerr // user cancellation during preflight is a clean cancelled status, not a Start failure
		}
		r.clearJob(jobCtx)
		cancel()
		return RelocationStatus{}, err
	}
	if jobCtx.Err() != nil {
		r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCancelled })
		return r.Status(), nil //nolint:nilerr // cancelled after preflight succeeded; report the cancelled job status
	}
	r.mu.Lock()
	if r.job == nil || r.job.ctx != jobCtx {
		r.mu.Unlock()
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
	source := preflight.SourceDir
	target := preflight.TargetDir
	if preflight.SameFilesystem {
		if r.runSameFilesystem(ctx, source, target) {
			return
		}
	}
	r.runCrossFilesystem(ctx, source, target, preflight)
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
	// An existing empty target directory (allowed by preflight) would make
	// os.Rename fail with EEXIST on macOS; remove only a verified-empty,
	// owned placeholder immediately before the atomic rename.
	if info, err := os.Lstat(target); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			r.fail("TARGET_CONFLICT", fmt.Errorf("target exists and is not a directory"))
			return true
		}
		entries, rerr := os.ReadDir(target)
		if rerr != nil {
			r.fail("TARGET_READ_FAILED", rerr)
			return true
		}
		if len(entries) > 0 {
			r.fail("TARGET_NOT_EMPTY", fmt.Errorf("target folder filled during relocation"))
			return true
		}
		if err := os.Remove(target); err != nil {
			r.fail("TARGET_PREPARE_FAILED", err)
			return true
		}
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
	cleaned := false
	defer func() {
		if !cleaned {
			_ = os.RemoveAll(staging)
		}
	}()
	r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCopying })
	manifest, err := r.copyTree(ctx, source, staging, &preflight)
	if err != nil {
		if errors.Is(err, context.Canceled) || ctx.Err() != nil {
			r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCancelled })
			return
		}
		r.fail("COPY_FAILED", err)
		return
	}
	r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseVerifying })
	if err := verifyTreesIdentical(ctx, source, staging); err != nil {
		if errors.Is(err, context.Canceled) || ctx.Err() != nil {
			r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCancelled })
			return
		}
		r.fail("VERIFY_FAILED", err)
		return
	}
	if r.busyNow() {
		r.fail("MODELS_BUSY", ErrRelocationBusyModels)
		return
	}
	if !r.tryBeginCommit() {
		r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCancelled })
		return
	}
	if err := publishStagingDir(staging, target); err != nil {
		code := "SWITCH_RENAME_FAILED"
		if errors.Is(err, errTargetConflict) {
			code = "TARGET_NOT_EMPTY"
		}
		r.fail(code, err)
		return
	}
	cleaned = true // staging path no longer exists; target owns the data now.
	if err := r.persist(context.Background(), target); err != nil {
		// Roll back: remove the verified copy, keep the source untouched.
		_ = os.RemoveAll(target)
		r.fail("CONFIG_SWITCH_FAILED", err)
		return
	}
	r.afterSwitch(context.Background(), target)
	r.setStatus(func(s *RelocationStatus) { s.Phase = RelocationPhaseCleaning })
	kept, cerr := cleanupVerifiedSourceTree(source, manifest)
	if len(kept) > 0 {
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
	switch info, err := os.Lstat(target); {
	case err == nil:
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("%w: target exists and is not a directory", errTargetConflict)
		}
		entries, rerr := os.ReadDir(target)
		if rerr != nil {
			return fmt.Errorf("%w: cannot inspect target: %w", errTargetConflict, rerr)
		}
		if len(entries) > 0 {
			return fmt.Errorf("%w: target folder filled during relocation", errTargetConflict)
		}
		if err := os.Remove(target); err != nil {
			return fmt.Errorf("%w: cannot clear empty target placeholder: %w", errTargetConflict, err)
		}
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
	Size            int64
	ModTimeUnixNano int64
}

// cleanupVerifiedSourceTree deletes only files whose size and mtime still
// match the verified copy manifest. New, changed, or unverifiable entries
// are kept untouched and returned so the caller can warn without data loss.
func cleanupVerifiedSourceTree(source string, manifest map[string]copiedFileRecord) ([]string, error) {
	var kept []string
	var dirs []string
	walkErr := filepath.WalkDir(source, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			rel, rerr := filepath.Rel(source, path)
			if rerr == nil {
				kept = append(kept, rel)
			}
			return nil //nolint:nilerr // unverifiable entry is kept untouched; continue inspecting siblings
		}
		if path == source {
			return nil
		}
		rel, rerr := filepath.Rel(source, path)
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
		info, ierr := d.Info()
		if ierr != nil || info.Size() != rec.Size || info.ModTime().UnixNano() != rec.ModTimeUnixNano {
			kept = append(kept, rel)
			return nil
		}
		if rerr := os.Remove(path); rerr != nil {
			kept = append(kept, rel)
		}
		return nil
	})
	if walkErr != nil {
		return kept, walkErr
	}
	// Remove now-empty directories deepest-first; the root goes last and
	// only when nothing was kept inside it.
	for i := len(dirs) - 1; i >= 0; i-- {
		entries, rerr := os.ReadDir(dirs[i])
		if rerr == nil && len(entries) == 0 {
			_ = os.Remove(dirs[i])
		}
	}
	if len(kept) == 0 {
		if entries, rerr := os.ReadDir(source); rerr == nil && len(entries) == 0 {
			if err := os.Remove(source); err != nil {
				return kept, err
			}
		}
	}
	sort.Strings(kept)
	return kept, nil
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
		if cerr := copyFileStreaming(ctx, path, dest, info.Mode().Perm(), buf); cerr != nil {
			return cerr
		}
		manifest[rel] = copiedFileRecord{Size: info.Size(), ModTimeUnixNano: info.ModTime().UnixNano()}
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

func copyFileStreaming(ctx context.Context, src, dest string, perm os.FileMode, buf []byte) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return err
	}
	out, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	var copyErr error
	for {
		if ctxErr := ctx.Err(); ctxErr != nil {
			copyErr = ctxErr
			break
		}
		n, rerr := in.Read(buf)
		if n > 0 {
			written := 0
			for written < n {
				m, werr := out.Write(buf[written:n])
				written += m
				if werr != nil {
					copyErr = werr
					break
				}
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
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	if syncErr != nil {
		return syncErr
	}
	if closeErr != nil {
		return closeErr
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return nil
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
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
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
