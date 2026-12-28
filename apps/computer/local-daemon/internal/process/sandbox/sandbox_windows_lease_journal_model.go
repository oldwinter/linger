package sandbox

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	windowsACLJournalSchemaVersion = 2
	maxWindowsACLLeaseJournalBytes = 64 * 1024
	windowsACLJournalLockTimeout   = 3 * time.Second
)

var (
	errInvalidWindowsFileIdentity = errors.New("Windows NTFS file identity is invalid or zero")
	errWindowsJournalOversize     = errors.New("Windows ACL journal entry exceeds 64 KiB limit")
)

type windowsSealMode uint8

const (
	windowsSealModeNone windowsSealMode = iota
	windowsSealModeParentPin
	windowsSealModeReadOnly
)

func (m windowsSealMode) String() string {
	switch m {
	case windowsSealModeNone:
		return "none"
	case windowsSealModeParentPin:
		return "parent-pin"
	case windowsSealModeReadOnly:
		return "read-only"
	default:
		return fmt.Sprintf("unknown(%d)", m)
	}
}

func parseWindowsSealMode(raw string) (windowsSealMode, error) {
	switch strings.TrimSpace(raw) {
	case "parent-pin":
		return windowsSealModeParentPin, nil
	case "read-only":
		return windowsSealModeReadOnly, nil
	default:
		return windowsSealModeNone, fmt.Errorf("invalid Windows seal mode %q", raw)
	}
}

// windowsProcessLiveness classifies whether a journal owner process generation
// is confirmed alive, confirmed dead, or indeterminate (for example
// ERROR_ACCESS_DENIED on OpenProcess). Zero value defaults to unknown so
// recovery fails safe and never strips an active lease when liveness is unsure.
type windowsProcessLiveness uint8

const (
	windowsProcessUnknown windowsProcessLiveness = iota
	windowsProcessAlive
	windowsProcessDead
)

type windowsTransitionAction uint8

const (
	windowsTransitionKeepApplied windowsTransitionAction = iota
	windowsTransitionDeleteEntry
	windowsTransitionMarkApplied
	windowsTransitionScheduleRetry
)

type windowsTransitionOutcome struct {
	action          windowsTransitionAction
	triggerDeferred bool
	removeJournal   bool
	err             error
}

// resolveWindowsTransitionOutcome determines the exact state-machine transition
// after attempting to apply a downgrade or final restore on disk. Final
// restores (desired == none) clean up stale entries when the target is missing
// or identity-mismatched; downgrades (e.g. ReadOnly -> ParentPin) NEVER mark
// the target mode applied unless handle identity verification and DACL write
// both succeeded.
func resolveWindowsTransitionOutcome(
	path string,
	desired windowsSealMode,
	wasReadOnlyDir bool,
	gone bool,
	restoreErr error,
	isIdentityMismatch bool,
) windowsTransitionOutcome {
	if desired == windowsSealModeNone {
		switch {
		case gone || restoreErr == nil:
			return windowsTransitionOutcome{
				action:          windowsTransitionDeleteEntry,
				triggerDeferred: wasReadOnlyDir,
				removeJournal:   true,
				err:             nil,
			}
		case isIdentityMismatch:
			return windowsTransitionOutcome{
				action:          windowsTransitionDeleteEntry,
				triggerDeferred: wasReadOnlyDir,
				removeJournal:   true,
				err:             restoreErr,
			}
		default:
			return windowsTransitionOutcome{
				action: windowsTransitionScheduleRetry,
				err:    restoreErr,
			}
		}
	}

	switch {
	case !gone && restoreErr == nil:
		return windowsTransitionOutcome{
			action:          windowsTransitionMarkApplied,
			triggerDeferred: wasReadOnlyDir,
			err:             nil,
		}
	case gone:
		return windowsTransitionOutcome{
			action: windowsTransitionKeepApplied,
			err:    fmt.Errorf("downgrade %s to %s failed: target missing: %w", path, desired, os.ErrNotExist),
		}
	case isIdentityMismatch:
		return windowsTransitionOutcome{
			action: windowsTransitionKeepApplied,
			err:    fmt.Errorf("downgrade %s to %s refused: %w", path, desired, restoreErr),
		}
	default:
		return windowsTransitionOutcome{
			action: windowsTransitionScheduleRetry,
			err:    restoreErr,
		}
	}
}

// windowsACLLeaseJournalOwner identifies one active process instance holding a
// lease on an NTFS object along with its strongest local lease mode
// ("read-only" or "parent-pin"). Including CreationTime and InstanceID defeats
// PID reuse and distinguishes concurrent holders cleanly.
type windowsACLLeaseJournalOwner struct {
	PID          int    `json:"pid"`
	CreationTime uint64 `json:"creation_time"`
	InstanceID   string `json:"instance_id"`
	Mode         string `json:"mode"`
}

func sameJournalOwnerIdentity(a, b windowsACLLeaseJournalOwner) bool {
	return a.PID == b.PID && a.CreationTime == b.CreationTime && a.InstanceID == b.InstanceID
}

func (o windowsACLLeaseJournalOwner) withMode(mode windowsSealMode) windowsACLLeaseJournalOwner {
	o.Mode = mode.String()
	return o
}

func validateWindowsACLJournalOwner(owner windowsACLLeaseJournalOwner) error {
	if owner.PID <= 0 {
		return fmt.Errorf("Windows ACL journal owner has invalid pid %d", owner.PID)
	}
	if owner.CreationTime == 0 {
		return errors.New("Windows ACL journal owner has zero creation_time")
	}
	if strings.TrimSpace(owner.InstanceID) == "" {
		return errors.New("Windows ACL journal owner has empty instance_id")
	}
	if _, err := parseWindowsSealMode(owner.Mode); err != nil {
		return fmt.Errorf("Windows ACL journal owner %w", err)
	}
	return nil
}

func effectiveJournalOwnersMode(owners []windowsACLLeaseJournalOwner) windowsSealMode {
	effective := windowsSealModeNone
	for _, owner := range owners {
		mode, err := parseWindowsSealMode(owner.Mode)
		if err != nil {
			continue
		}
		if mode > effective {
			effective = mode
		}
	}
	return effective
}

// windowsACLJournalEntry (schema v2) records the single immutable pre-seal
// baseline security descriptor, optional precomputed ParentPin SDDL for
// directories, and all active owning process generations (with their active
// lease mode) for one NTFS file or directory, keyed by its mandatory non-zero
// NTFS File-ID.
type windowsACLJournalEntry struct {
	Version            int                           `json:"version"`
	CanonicalPath      string                        `json:"canonical_path"`
	NormalizedPath     string                        `json:"normalized_path"`
	IsDir              bool                          `json:"is_dir"`
	VolumeSerialNumber uint32                        `json:"volume_serial_number"`
	FileIndexHigh      uint32                        `json:"file_index_high"`
	FileIndexLow       uint32                        `json:"file_index_low"`
	OriginalSDDL       string                        `json:"original_sddl"`
	OriginalProtected  bool                          `json:"original_protected"`
	ParentPinSDDL      string                        `json:"parent_pin_sddl,omitempty"`
	Owners             []windowsACLLeaseJournalOwner `json:"owners"`
}

func isValidJournalFileID(volSerial, fileIndexHigh, fileIndexLow uint32) bool {
	return volSerial != 0 && (fileIndexHigh != 0 || fileIndexLow != 0)
}

func validateWindowsACLJournalEntry(entry windowsACLJournalEntry) error {
	if entry.Version != windowsACLJournalSchemaVersion {
		return fmt.Errorf("unsupported Windows ACL journal schema version %d (want %d)", entry.Version, windowsACLJournalSchemaVersion)
	}
	if strings.TrimSpace(entry.CanonicalPath) == "" {
		return errors.New("Windows ACL journal entry has empty canonical_path")
	}
	if strings.TrimSpace(entry.NormalizedPath) == "" {
		return errors.New("Windows ACL journal entry has empty normalized_path")
	}
	if strings.TrimSpace(entry.OriginalSDDL) == "" {
		return errors.New("Windows ACL journal entry has empty original_sddl")
	}
	if !isValidJournalFileID(entry.VolumeSerialNumber, entry.FileIndexHigh, entry.FileIndexLow) {
		return errInvalidWindowsFileIdentity
	}
	if len(entry.Owners) == 0 {
		return errors.New("Windows ACL journal entry has no owners")
	}
	for _, owner := range entry.Owners {
		if err := validateWindowsACLJournalOwner(owner); err != nil {
			return err
		}
	}
	return nil
}

func marshalWindowsACLJournalEntry(entry windowsACLJournalEntry) ([]byte, error) {
	if err := validateWindowsACLJournalEntry(entry); err != nil {
		return nil, err
	}
	data, err := json.Marshal(entry)
	if err != nil {
		return nil, err
	}
	if len(data) > maxWindowsACLLeaseJournalBytes {
		return nil, fmt.Errorf("%w (%d bytes > %d)", errWindowsJournalOversize, len(data), maxWindowsACLLeaseJournalBytes)
	}
	return data, nil
}

// preflightWindowsACLJournalSize rejects obviously oversized entries BEFORE
// creating the journal directory or <entryID>.lock file on disk.
func preflightWindowsACLJournalSize(entry windowsACLJournalEntry) error {
	data, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	if len(data) > maxWindowsACLLeaseJournalBytes {
		return fmt.Errorf("%w (%d bytes > %d)", errWindowsJournalOversize, len(data), maxWindowsACLLeaseJournalBytes)
	}
	return nil
}

func windowsACLJournalEntryID(volSerial, fileIndexHigh, fileIndexLow uint32) string {
	raw := fmt.Sprintf("fid:%08x:%08x:%08x", volSerial, fileIndexHigh, fileIndexLow)
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:16])
}

func (e windowsACLJournalEntry) entryID() string {
	return windowsACLJournalEntryID(e.VolumeSerialNumber, e.FileIndexHigh, e.FileIndexLow)
}

func (e windowsACLJournalEntry) filename() string {
	return e.entryID() + ".json"
}

type windowsACLJournalRecord struct {
	entryID  string
	filename string
	entry    windowsACLJournalEntry
}

type windowsACLJournalStore struct {
	dir      string
	lockFn   func(lockPath string) (func(), error)
	removeFn func(path string) error
}

func newWindowsACLJournalStore(dir string) windowsACLJournalStore {
	return windowsACLJournalStore{
		dir:      filepath.Clean(dir),
		lockFn:   acquireWindowsACLJournalLock,
		removeFn: privatefs.RemoveFile,
	}
}

func acquireWindowsACLJournalLock(lockPath string) (func(), error) {
	deadline := time.Now().Add(windowsACLJournalLockTimeout)
	backoff := 2 * time.Millisecond
	for {
		lockFile, acquired, err := privatefs.AcquireLock(lockPath)
		if err != nil {
			return nil, fmt.Errorf("acquire Windows ACL journal lock %s: %w", lockPath, err)
		}
		if acquired {
			return func() { privatefs.ReleaseLock(lockFile) }, nil
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("timed out waiting for Windows ACL journal lock %s", lockPath)
		}
		time.Sleep(backoff)
		if backoff < 25*time.Millisecond {
			backoff *= 2
			if backoff > 25*time.Millisecond {
				backoff = 25 * time.Millisecond
			}
		}
	}
}

func (s windowsACLJournalStore) entryPath(filename string) string {
	return filepath.Join(s.dir, filename)
}

func (s windowsACLJournalStore) lockPath(entryID string) string {
	return filepath.Join(s.dir, entryID+".lock")
}

func (s windowsACLJournalStore) withEntryLock(entryID string, fn func() error) error {
	if strings.TrimSpace(entryID) == "" {
		return errors.New("Windows ACL journal entryID is empty")
	}
	if err := privatefs.EnsureDir(s.dir); err != nil {
		return fmt.Errorf("prepare Windows ACL journal dir %s: %w", s.dir, err)
	}
	lockFn := s.lockFn
	if lockFn == nil {
		lockFn = acquireWindowsACLJournalLock
	}
	unlock, err := lockFn(s.lockPath(entryID))
	if err != nil {
		return err
	}
	defer unlock()
	return fn()
}

func (s windowsACLJournalStore) readEntryFile(filename string) (windowsACLJournalEntry, error) {
	data, err := privatefs.ReadFile(s.entryPath(filename), maxWindowsACLLeaseJournalBytes)
	if err != nil {
		return windowsACLJournalEntry{}, err
	}
	if len(data) > maxWindowsACLLeaseJournalBytes {
		return windowsACLJournalEntry{}, fmt.Errorf("%w (%d bytes)", errWindowsJournalOversize, len(data))
	}
	var entry windowsACLJournalEntry
	if err := json.Unmarshal(data, &entry); err != nil {
		return windowsACLJournalEntry{}, fmt.Errorf("parse Windows ACL journal %s: %w", filename, err)
	}
	if err := validateWindowsACLJournalEntry(entry); err != nil {
		return windowsACLJournalEntry{}, fmt.Errorf("validate Windows ACL journal %s: %w", filename, err)
	}
	return entry, nil
}

func (s windowsACLJournalStore) removeEntryLocked(filename string) error {
	if strings.TrimSpace(filename) == "" {
		return nil
	}
	removeFn := s.removeFn
	if removeFn == nil {
		removeFn = privatefs.RemoveFile
	}
	err := removeFn(s.entryPath(filename))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func upsertJournalOwner(owners []windowsACLLeaseJournalOwner, owner windowsACLLeaseJournalOwner) []windowsACLLeaseJournalOwner {
	for i := range owners {
		if sameJournalOwnerIdentity(owners[i], owner) {
			owners[i] = owner
			return owners
		}
	}
	return append(owners, owner)
}

type windowsACLJournalRegisterResult struct {
	entryID       string
	filename      string
	origSDDL      string
	origProtected bool
	parentPinSDDL string
	effectiveMode windowsSealMode
}

type windowsACLJournalCapturedBaseline struct {
	origSDDL      string
	origProtected bool
	parentPinSDDL string
}

// registerOwner registers owner with a pre-built baseline entry, enforcing the
// 64 KiB cap BEFORE creating any .lock or .json file on disk.
func (s windowsACLJournalStore) registerOwner(
	baseline windowsACLJournalEntry,
	owner windowsACLLeaseJournalOwner,
	livenessFn func(pid int, createTime uint64) windowsProcessLiveness,
) (windowsACLJournalRegisterResult, error) {
	return s.registerOwnerWithCapture(baseline, owner, livenessFn, nil)
}

// registerOwnerWithCapture validates identity and preflights the 64 KiB cap
// BEFORE creating any .lock file, then acquires the per-object cross-process
// lock, invokes captureBaselineFn strictly INSIDE the lock so fresh on-disk
// DACL baselines can never race a peer's final release, preserves any existing
// immutable baseline, prunes confirmed-dead owners, upserts owner with its
// active mode, enforces the 64 KiB cap, and atomically persists the entry.
func (s windowsACLJournalStore) registerOwnerWithCapture(
	baseline windowsACLJournalEntry,
	owner windowsACLLeaseJournalOwner,
	livenessFn func(pid int, createTime uint64) windowsProcessLiveness,
	captureBaselineFn func() (windowsACLJournalCapturedBaseline, error),
) (windowsACLJournalRegisterResult, error) {
	if err := validateWindowsACLJournalOwner(owner); err != nil {
		return windowsACLJournalRegisterResult{}, err
	}
	if strings.TrimSpace(baseline.CanonicalPath) == "" {
		return windowsACLJournalRegisterResult{}, errors.New("Windows ACL journal entry has empty canonical_path")
	}
	if strings.TrimSpace(baseline.NormalizedPath) == "" {
		return windowsACLJournalRegisterResult{}, errors.New("Windows ACL journal entry has empty normalized_path")
	}
	if !isValidJournalFileID(baseline.VolumeSerialNumber, baseline.FileIndexHigh, baseline.FileIndexLow) {
		return windowsACLJournalRegisterResult{}, errInvalidWindowsFileIdentity
	}
	baseline.Version = windowsACLJournalSchemaVersion
	baseline.Owners = []windowsACLLeaseJournalOwner{owner}

	// Preflight size check BEFORE acquiring <entryID>.lock so oversized entries
	// fail closed without ever creating a stray .lock file on disk.
	if captureBaselineFn == nil {
		if _, err := marshalWindowsACLJournalEntry(baseline); err != nil {
			return windowsACLJournalRegisterResult{}, err
		}
	} else {
		if err := preflightWindowsACLJournalSize(baseline); err != nil {
			return windowsACLJournalRegisterResult{}, err
		}
	}

	entryID := baseline.entryID()
	filename := entryID + ".json"
	res := windowsACLJournalRegisterResult{entryID: entryID, filename: filename}

	err := s.withEntryLock(entryID, func() error {
		var captured windowsACLJournalCapturedBaseline
		if captureBaselineFn != nil {
			var capErr error
			captured, capErr = captureBaselineFn()
			if capErr != nil {
				return capErr
			}
			baseline.OriginalSDDL = captured.origSDDL
			baseline.OriginalProtected = captured.origProtected
			if baseline.IsDir && captured.parentPinSDDL != "" {
				baseline.ParentPinSDDL = captured.parentPinSDDL
			}
		}

		existing, readErr := s.readEntryFile(filename)
		switch {
		case errors.Is(readErr, os.ErrNotExist):
			data, marshalErr := marshalWindowsACLJournalEntry(baseline)
			if marshalErr != nil {
				return marshalErr
			}
			if writeErr := privatefs.WriteFile(s.entryPath(filename), data, false); writeErr != nil {
				return fmt.Errorf("write Windows ACL journal %s: %w", filename, writeErr)
			}
			res.origSDDL = baseline.OriginalSDDL
			res.origProtected = baseline.OriginalProtected
			res.parentPinSDDL = baseline.ParentPinSDDL
			res.effectiveMode = effectiveJournalOwnersMode(baseline.Owners)
			return nil
		case readErr != nil:
			return fmt.Errorf("inspect existing Windows ACL journal %s: %w", filename, readErr)
		default:
			if existing.VolumeSerialNumber != baseline.VolumeSerialNumber ||
				existing.FileIndexHigh != baseline.FileIndexHigh ||
				existing.FileIndexLow != baseline.FileIndexLow ||
				existing.IsDir != baseline.IsDir {
				return fmt.Errorf("Windows ACL journal %s file identity collision", filename)
			}
			if existing.IsDir && existing.ParentPinSDDL == "" && baseline.ParentPinSDDL != "" {
				existing.ParentPinSDDL = baseline.ParentPinSDDL
			}
			existing.Owners = filterSurvivingOwners(existing.Owners, nil, livenessFn)
			existing.Owners = upsertJournalOwner(existing.Owners, owner)
			data, marshalErr := marshalWindowsACLJournalEntry(existing)
			if marshalErr != nil {
				return marshalErr
			}
			if writeErr := privatefs.WriteFile(s.entryPath(filename), data, false); writeErr != nil {
				return fmt.Errorf("update Windows ACL journal %s: %w", filename, writeErr)
			}
			res.origSDDL = existing.OriginalSDDL
			res.origProtected = existing.OriginalProtected
			res.parentPinSDDL = existing.ParentPinSDDL
			res.effectiveMode = effectiveJournalOwnersMode(existing.Owners)
			return nil
		}
	})
	if err != nil {
		return windowsACLJournalRegisterResult{}, err
	}
	return res, nil
}

// updateOwnerMode updates an existing owner's active lease mode under the
// per-object cross-process lock, recomputes the effective strongest mode
// across all surviving owners, and invokes applyFn when an on-disk transition
// is needed. On downgrade (ReadOnly -> ParentPin), if another live/unknown
// peer still holds ReadOnly, disk is NOT weakened and effectiveMode stays
// ReadOnly; if disk must downgrade to ParentPin, the journal mode is updated
// only after applyFn succeeds.
func (s windowsACLJournalStore) updateOwnerMode(
	entryID string,
	owner windowsACLLeaseJournalOwner,
	newMode windowsSealMode,
	livenessFn func(pid int, createTime uint64) windowsProcessLiveness,
	applyFn func(effectiveMode windowsSealMode, parentPinSDDL string) (bool, error),
) (effectiveMode windowsSealMode, err error) {
	updatedOwner := owner.withMode(newMode)
	if err := validateWindowsACLJournalOwner(updatedOwner); err != nil {
		return windowsSealModeNone, err
	}
	filename := entryID + ".json"
	err = s.withEntryLock(entryID, func() error {
		existing, readErr := s.readEntryFile(filename)
		if errors.Is(readErr, os.ErrNotExist) {
			effectiveMode = newMode
			if applyFn != nil {
				_, applyErr := applyFn(newMode, "")
				return applyErr
			}
			return nil
		}
		if readErr != nil {
			return readErr
		}
		surviving := filterSurvivingOwners(existing.Owners, nil, livenessFn)
		candidate := upsertJournalOwner(append([]windowsACLLeaseJournalOwner(nil), surviving...), updatedOwner)
		effectiveMode = effectiveJournalOwnersMode(candidate)
		if applyFn != nil {
			if newMode == windowsSealModeReadOnly {
				// Write-ahead journal upgrade before mutating disk.
				prevOwners := existing.Owners
				existing.Owners = candidate
				data, marshalErr := marshalWindowsACLJournalEntry(existing)
				if marshalErr != nil {
					return marshalErr
				}
				if writeErr := privatefs.WriteFile(s.entryPath(filename), data, false); writeErr != nil {
					return fmt.Errorf("upgrade Windows ACL journal %s: %w", filename, writeErr)
				}
				if _, applyErr := applyFn(effectiveMode, existing.ParentPinSDDL); applyErr != nil {
					existing.Owners = prevOwners
					if rbData, mErr := marshalWindowsACLJournalEntry(existing); mErr == nil {
						_ = privatefs.WriteFile(s.entryPath(filename), rbData, false)
					}
					return applyErr
				}
				return nil
			}
			if effectiveMode == newMode {
				applied, applyErr := applyFn(effectiveMode, existing.ParentPinSDDL)
				if applyErr != nil || !applied {
					return applyErr
				}
			}
		}
		existing.Owners = candidate
		data, marshalErr := marshalWindowsACLJournalEntry(existing)
		if marshalErr != nil {
			return marshalErr
		}
		return privatefs.WriteFile(s.entryPath(filename), data, false)
	})
	return effectiveMode, err
}

// removeOwnerOnly removes owner under the per-object lock without mutating
// on-disk DACLs (used when target is gone or identity-mismatched). It
// preserves any other alive/unknown owners and propagates any delete error.
func (s windowsACLJournalStore) removeOwnerOnly(
	entryID string,
	owner windowsACLLeaseJournalOwner,
	livenessFn func(pid int, createTime uint64) windowsProcessLiveness,
) (int, error) {
	filename := entryID + ".json"
	remaining := 0
	err := s.withEntryLock(entryID, func() error {
		existing, readErr := s.readEntryFile(filename)
		if errors.Is(readErr, os.ErrNotExist) {
			return nil
		}
		if readErr != nil {
			return readErr
		}
		surviving := filterSurvivingOwners(existing.Owners, &owner, livenessFn)
		remaining = len(surviving)
		if remaining == 0 {
			return s.removeEntryLocked(filename)
		}
		existing.Owners = surviving
		data, marshalErr := marshalWindowsACLJournalEntry(existing)
		if marshalErr != nil {
			return marshalErr
		}
		return privatefs.WriteFile(s.entryPath(filename), data, false)
	})
	return remaining, err
}

// releaseOwnerAndRestore coordinates final cross-process lease release under
// the per-object exclusive lock:
//   - Removes owner (by {PID, CreationTime, InstanceID}) and any confirmed-dead peers.
//   - If remaining live/unknown owners exist:
//   - If beforeMode was ReadOnly and remaining effective mode drops to ParentPin
//     on a directory with ParentPinSDDL, invokes downgradeToParentPinFn first
//     so surviving ParentPin peers are never left stuck ReadOnly; writes back
//     surviving owners only if downgrade succeeds.
//   - Otherwise writes back surviving owners and leaves on-disk DACL intact.
//   - If zero owners remain: invokes restoreIfLastFn with the single immutable
//     baseline, deleting the journal only when restoreIfLastFn authorizes
//     removal and propagating any delete error.
func (s windowsACLJournalStore) releaseOwnerAndRestore(
	entryID string,
	owner windowsACLLeaseJournalOwner,
	fallbackSDDL string,
	fallbackProtected bool,
	livenessFn func(pid int, createTime uint64) windowsProcessLiveness,
	downgradeToParentPinFn func(parentPinSDDL string) error,
	restoreIfLastFn func(origSDDL string, origProtected bool) (shouldRemoveJournal bool, err error),
) (otherOwnersRemain bool, remainingMode windowsSealMode, err error) {
	filename := entryID + ".json"
	err = s.withEntryLock(entryID, func() error {
		existing, readErr := s.readEntryFile(filename)
		if errors.Is(readErr, os.ErrNotExist) {
			_, restoreErr := restoreIfLastFn(fallbackSDDL, fallbackProtected)
			return restoreErr
		}
		if readErr != nil {
			return readErr
		}
		beforeMode := effectiveJournalOwnersMode(existing.Owners)
		surviving := filterSurvivingOwners(existing.Owners, &owner, livenessFn)
		if len(surviving) > 0 {
			remainingMode = effectiveJournalOwnersMode(surviving)
			if beforeMode == windowsSealModeReadOnly &&
				remainingMode == windowsSealModeParentPin &&
				existing.IsDir &&
				strings.TrimSpace(existing.ParentPinSDDL) != "" &&
				downgradeToParentPinFn != nil {
				if dgErr := downgradeToParentPinFn(existing.ParentPinSDDL); dgErr != nil {
					return dgErr
				}
			}
			existing.Owners = surviving
			data, marshalErr := marshalWindowsACLJournalEntry(existing)
			if marshalErr != nil {
				return marshalErr
			}
			if writeErr := privatefs.WriteFile(s.entryPath(filename), data, false); writeErr != nil {
				return fmt.Errorf("update Windows ACL journal %s: %w", filename, writeErr)
			}
			otherOwnersRemain = true
			return nil
		}
		shouldRemove, restoreErr := restoreIfLastFn(existing.OriginalSDDL, existing.OriginalProtected)
		if !shouldRemove {
			return restoreErr
		}
		rmErr := s.removeEntryLocked(filename)
		if rmErr != nil {
			rmErr = fmt.Errorf("remove Windows ACL journal %s: %w", filename, rmErr)
		}
		return errors.Join(restoreErr, rmErr)
	})
	return otherOwnersRemain, remainingMode, err
}

func filterSurvivingOwners(
	owners []windowsACLLeaseJournalOwner,
	dropSelf *windowsACLLeaseJournalOwner,
	livenessFn func(pid int, createTime uint64) windowsProcessLiveness,
) []windowsACLLeaseJournalOwner {
	surviving := make([]windowsACLLeaseJournalOwner, 0, len(owners))
	for _, o := range owners {
		if dropSelf != nil && sameJournalOwnerIdentity(o, *dropSelf) {
			continue
		}
		if livenessFn != nil && livenessFn(o.PID, o.CreationTime) == windowsProcessDead {
			continue
		}
		surviving = append(surviving, o)
	}
	return surviving
}

func (s windowsACLJournalStore) listEntries() ([]windowsACLJournalRecord, []error) {
	dirEntries, err := os.ReadDir(s.dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, []error{fmt.Errorf("list Windows ACL journal dir %s: %w", s.dir, err)}
	}
	var records []windowsACLJournalRecord
	var errs []error
	for _, de := range dirEntries {
		name := de.Name()
		if de.IsDir() || strings.HasPrefix(name, ".") || !strings.HasSuffix(name, ".json") {
			continue
		}
		entry, readErr := s.readEntryFile(name)
		if readErr != nil {
			if errors.Is(readErr, os.ErrNotExist) {
				continue
			}
			errs = append(errs, readErr)
			continue
		}
		records = append(records, windowsACLJournalRecord{
			entryID:  strings.TrimSuffix(name, ".json"),
			filename: name,
			entry:    entry,
		})
	}
	return records, errs
}

type windowsACLRecoveryOutcome uint8

const (
	windowsACLRecoveryRestored windowsACLRecoveryOutcome = iota
	windowsACLRecoveryTargetMissing
	windowsACLRecoveryIdentityMismatch
	windowsACLRecoverySkippedActive
	windowsACLRecoveryFailed
)

type windowsACLRecoverySummary struct {
	Recovered           int
	Downgraded          int
	CleanedMissing      int
	CleanedMismatch     int
	SkippedLiveOwner    int
	SkippedUnknownOwner int
	SkippedActive       int
	Failed              int
}

func recoverWindowsACLJournalEntries(
	store windowsACLJournalStore,
	livenessFn func(pid int, createTime uint64) windowsProcessLiveness,
	beforeEntryLock func(entry windowsACLJournalEntry) func(),
	downgradeFn func(entry windowsACLJournalEntry) (windowsACLRecoveryOutcome, error),
	restoreFn func(entry windowsACLJournalEntry) (windowsACLRecoveryOutcome, error),
) (windowsACLRecoverySummary, error) {
	records, listErrs := store.listEntries()
	summary := windowsACLRecoverySummary{Failed: len(listErrs)}
	errs := append([]error(nil), listErrs...)
	if len(records) == 0 {
		return summary, errors.Join(errs...)
	}

	// Restore shallowest-first so ancestor directories are unlocked before
	// descendants restore unprotected inheritance.
	sort.Slice(records, func(i, j int) bool {
		di := windowsPathDepthPortable(records[i].entry.NormalizedPath)
		dj := windowsPathDepthPortable(records[j].entry.NormalizedPath)
		if di != dj {
			return di < dj
		}
		if len(records[i].entry.NormalizedPath) != len(records[j].entry.NormalizedPath) {
			return len(records[i].entry.NormalizedPath) < len(records[j].entry.NormalizedPath)
		}
		return records[i].entry.NormalizedPath < records[j].entry.NormalizedPath
	})

	for _, rec := range records {
		var releaseOuter func()
		if beforeEntryLock != nil {
			releaseOuter = beforeEntryLock(rec.entry)
		}
		lockErr := store.withEntryLock(rec.entryID, func() error {
			entry, readErr := store.readEntryFile(rec.filename)
			if errors.Is(readErr, os.ErrNotExist) {
				return nil
			}
			if readErr != nil {
				summary.Failed++
				errs = append(errs, readErr)
				return nil
			}

			beforeMode := effectiveJournalOwnersMode(entry.Owners)
			var surviving []windowsACLLeaseJournalOwner
			sawAlive := false
			sawUnknown := false
			for _, owner := range entry.Owners {
				state := windowsProcessUnknown
				if livenessFn != nil {
					state = livenessFn(owner.PID, owner.CreationTime)
				}
				switch state {
				case windowsProcessDead:
					continue
				case windowsProcessAlive:
					sawAlive = true
					surviving = append(surviving, owner)
				default:
					sawUnknown = true
					surviving = append(surviving, owner)
				}
			}

			if len(surviving) > 0 {
				afterMode := effectiveJournalOwnersMode(surviving)
				needsDowngrade := beforeMode == windowsSealModeReadOnly &&
					afterMode == windowsSealModeParentPin &&
					entry.IsDir &&
					strings.TrimSpace(entry.ParentPinSDDL) != "" &&
					downgradeFn != nil
				if needsDowngrade {
					outcome, dgErr := downgradeFn(entry)
					switch outcome {
					case windowsACLRecoveryRestored:
						entry.Owners = surviving
						if data, marshalErr := marshalWindowsACLJournalEntry(entry); marshalErr != nil {
							summary.Failed++
							errs = append(errs, marshalErr)
							return nil
						} else if writeErr := privatefs.WriteFile(store.entryPath(rec.filename), data, false); writeErr != nil {
							summary.Failed++
							errs = append(errs, fmt.Errorf("update downgraded journal %s: %w", rec.filename, writeErr))
							return nil
						}
						summary.Downgraded++
					case windowsACLRecoveryTargetMissing:
						if rmErr := store.removeEntryLocked(rec.filename); rmErr != nil {
							summary.Failed++
							errs = append(errs, fmt.Errorf("remove missing-target journal %s: %w", rec.filename, rmErr))
						} else {
							summary.CleanedMissing++
						}
						return nil
					case windowsACLRecoveryIdentityMismatch:
						if rmErr := store.removeEntryLocked(rec.filename); rmErr != nil {
							summary.Failed++
							errs = append(errs, fmt.Errorf("remove mismatched journal %s: %w", rec.filename, rmErr))
						} else {
							summary.CleanedMismatch++
						}
						return nil
					case windowsACLRecoverySkippedActive:
						summary.SkippedActive++
					default:
						summary.Failed++
						if dgErr != nil {
							errs = append(errs, fmt.Errorf("downgrade %s: %w", entry.CanonicalPath, dgErr))
						} else {
							errs = append(errs, fmt.Errorf("downgrade %s: unknown failure", entry.CanonicalPath))
						}
						return nil
					}
				} else if len(surviving) != len(entry.Owners) {
					entry.Owners = surviving
					if data, marshalErr := marshalWindowsACLJournalEntry(entry); marshalErr != nil {
						summary.Failed++
						errs = append(errs, marshalErr)
						return nil
					} else if writeErr := privatefs.WriteFile(store.entryPath(rec.filename), data, false); writeErr != nil {
						summary.Failed++
						errs = append(errs, fmt.Errorf("prune dead owners in %s: %w", rec.filename, writeErr))
						return nil
					}
				}
				if sawUnknown {
					summary.SkippedUnknownOwner++
				} else if sawAlive {
					summary.SkippedLiveOwner++
				}
				return nil
			}

			outcome, restoreErr := restoreFn(entry)
			switch outcome {
			case windowsACLRecoveryRestored:
				if rmErr := store.removeEntryLocked(rec.filename); rmErr != nil {
					summary.Failed++
					errs = append(errs, fmt.Errorf("remove recovered journal %s: %w", rec.filename, rmErr))
				} else {
					summary.Recovered++
				}
			case windowsACLRecoveryTargetMissing:
				if rmErr := store.removeEntryLocked(rec.filename); rmErr != nil {
					summary.Failed++
					errs = append(errs, fmt.Errorf("remove missing-target journal %s: %w", rec.filename, rmErr))
				} else {
					summary.CleanedMissing++
				}
			case windowsACLRecoveryIdentityMismatch:
				if rmErr := store.removeEntryLocked(rec.filename); rmErr != nil {
					summary.Failed++
					errs = append(errs, fmt.Errorf("remove mismatched journal %s: %w", rec.filename, rmErr))
				} else {
					summary.CleanedMismatch++
				}
			case windowsACLRecoverySkippedActive:
				summary.SkippedActive++
			default:
				summary.Failed++
				if restoreErr != nil {
					errs = append(errs, fmt.Errorf("recover %s: %w", entry.CanonicalPath, restoreErr))
				} else {
					errs = append(errs, fmt.Errorf("recover %s: unknown failure", entry.CanonicalPath))
				}
			}
			return nil
		})
		if releaseOuter != nil {
			releaseOuter()
		}
		if lockErr != nil {
			summary.Failed++
			errs = append(errs, fmt.Errorf("lock journal %s: %w", rec.filename, lockErr))
		}
	}
	return summary, errors.Join(errs...)
}
