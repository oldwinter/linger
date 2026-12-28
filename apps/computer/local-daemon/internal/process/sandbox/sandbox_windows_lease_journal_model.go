package sandbox

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	windowsACLJournalSchemaVersion = 2
	maxWindowsACLLeaseJournalBytes = 64 * 1024
	maxWindowsACLJournalAliases    = 32
	windowsACLJournalLockTimeout   = 3 * time.Second
)

var (
	errInvalidWindowsFileIdentity = errors.New("Windows NTFS file identity is invalid or zero")
	errWindowsJournalOversize     = errors.New("Windows ACL journal entry exceeds 64 KiB limit")
	errWindowsJournalWriteFailed  = errors.New("Windows ACL journal write failed")
	errWindowsJournalUnlinkFailed = errors.New("Windows ACL journal unlink failed")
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
	Aliases            []string                      `json:"aliases,omitempty"`
	IsDir              bool                          `json:"is_dir"`
	VolumeSerialNumber uint32                        `json:"volume_serial_number"`
	FileIndexHigh      uint32                        `json:"file_index_high"`
	FileIndexLow       uint32                        `json:"file_index_low"`
	OriginalSDDL       string                        `json:"original_sddl"`
	OriginalProtected  bool                          `json:"original_protected"`
	ParentPinSDDL      string                        `json:"parent_pin_sddl,omitempty"`
	Owners             []windowsACLLeaseJournalOwner `json:"owners"`
}

func mergeJournalAliases(existing []string, canonicalPath string, extras ...string) []string {
	seen := make(map[string]struct{}, len(existing)+len(extras)+1)
	if canonNorm := strings.ToLower(strings.TrimSpace(canonicalPath)); canonNorm != "" {
		seen[canonNorm] = struct{}{}
	}
	out := make([]string, 0, min(maxWindowsACLJournalAliases, len(existing)+len(extras)))
	add := func(raw string) {
		if len(out) >= maxWindowsACLJournalAliases {
			return
		}
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.ContainsAny(trimmed, "\x00\r\n") {
			return
		}
		norm := strings.ToLower(trimmed)
		if _, dup := seen[norm]; dup {
			return
		}
		seen[norm] = struct{}{}
		out = append(out, trimmed)
	}
	for _, a := range existing {
		add(a)
	}
	for _, a := range extras {
		add(a)
	}
	if len(out) == 0 {
		return nil
	}
	return out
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
	lockFn   func(dir, entryID string) (func(), error)
	writeFn  func(path string, data []byte, overwrite bool) error
	removeFn func(path string) error
}

func newWindowsACLJournalStore(dir string) windowsACLJournalStore {
	return windowsACLJournalStore{
		dir:      filepath.Clean(dir),
		lockFn:   acquireWindowsACLJournalObjectLock,
		writeFn:  privatefs.WriteFile,
		removeFn: privatefs.RemoveFile,
	}
}

func (s windowsACLJournalStore) entryPath(filename string) string {
	return filepath.Join(s.dir, filename)
}

// withEntryLock acquires the file-free cross-process mutex for entryID without
// creating any files or directories on disk until an actual journal write is
// validated and ready.
func (s windowsACLJournalStore) withEntryLock(entryID string, fn func() error) error {
	if strings.TrimSpace(entryID) == "" {
		return errors.New("Windows ACL journal entryID is empty")
	}
	lockFn := s.lockFn
	if lockFn == nil {
		lockFn = acquireWindowsACLJournalObjectLock
	}
	unlock, err := lockFn(s.dir, entryID)
	if err != nil {
		return err
	}
	defer unlock()
	return fn()
}

func (s windowsACLJournalStore) writeEntryLocked(filename string, entry windowsACLJournalEntry) error {
	data, err := marshalWindowsACLJournalEntry(entry)
	if err != nil {
		return err
	}
	if err := privatefs.EnsureDir(s.dir); err != nil {
		return fmt.Errorf("%w: prepare Windows ACL journal dir %s: %w", errWindowsJournalWriteFailed, s.dir, err)
	}
	writeFn := s.writeFn
	if writeFn == nil {
		writeFn = privatefs.WriteFile
	}
	if err := writeFn(s.entryPath(filename), data, false); err != nil {
		return fmt.Errorf("%w: write Windows ACL journal %s: %w", errWindowsJournalWriteFailed, filename, err)
	}
	return nil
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

type windowsACLJournalAcquireHooks struct {
	// captureFreshBaselineFn is invoked strictly INSIDE the per-object lock and
	// ONLY when no valid live journal entry already exists on disk.
	captureFreshBaselineFn func() (windowsACLJournalCapturedBaseline, error)
	// deriveExistingSDDLsFn is invoked strictly INSIDE the per-object lock when
	// a live journal entry ALREADY exists on disk (reusing its immutable
	// OriginalSDDL/OriginalProtected without re-capturing on-disk baseline).
	deriveExistingSDDLsFn func(existing windowsACLJournalEntry) (parentPinSDDL string, err error)
	// applyInsideLockFn applies the computed effective cross-process mode to
	// disk strictly INSIDE the per-object lock right after persisting the owner.
	applyInsideLockFn func(effectiveMode windowsSealMode, entry windowsACLJournalEntry) error
	// rollbackIfSoleOwnerFn runs strictly INSIDE the per-object lock when
	// applyInsideLockFn fails and zero other live/unknown owners remain. It
	// returns shouldRemoveJournal=true only when disk is verified clean at
	// baseline (or restored to baseline).
	rollbackIfSoleOwnerFn func(origSDDL string, origProtected bool) (shouldRemoveJournal bool, err error)
}

// registerOwner registers owner with a pre-built baseline entry (no disk apply
// callback), enforcing the 64 KiB cap before touching disk.
func (s windowsACLJournalStore) registerOwner(
	baseline windowsACLJournalEntry,
	owner windowsACLLeaseJournalOwner,
	livenessFn func(pid int, createTime uint64) windowsProcessLiveness,
) (windowsACLJournalRegisterResult, error) {
	return s.acquireOwnerAndApply(baseline, owner, livenessFn, windowsACLJournalAcquireHooks{})
}

// acquireOwnerAndApply performs the complete cross-process acquisition sequence
// strictly inside the file-free per-object mutex:
//  1. Reads any existing journal entry FIRST before capturing baseline.
//  2. Reuses the immutable OriginalSDDL/OriginalProtected if an entry exists,
//     or calls captureFreshBaselineFn ONLY when no live journal exists.
//  3. Enforces the 64 KiB JSON cap BEFORE touching the filesystem (0 files on
//     oversize).
//  4. Persists the updated multi-owner journal entry atomically.
//  5. Computes the effective cross-process mode (ReadOnly > ParentPin) and
//     invokes applyInsideLockFn strictly INSIDE the lock.
//  6. Rolls back cleanly inside the lock if applyInsideLockFn fails, preserving
//     live peers and propagating any rollback or journal-delete error.
func (s windowsACLJournalStore) acquireOwnerAndApply(
	baseline windowsACLJournalEntry,
	owner windowsACLLeaseJournalOwner,
	livenessFn func(pid int, createTime uint64) windowsProcessLiveness,
	hooks windowsACLJournalAcquireHooks,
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
	if hooks.captureFreshBaselineFn == nil {
		if _, err := marshalWindowsACLJournalEntry(baseline); err != nil {
			return windowsACLJournalRegisterResult{}, err
		}
	}

	entryID := baseline.entryID()
	filename := entryID + ".json"
	res := windowsACLJournalRegisterResult{entryID: entryID, filename: filename}

	err := s.withEntryLock(entryID, func() error {
		existing, readErr := s.readEntryFile(filename)
		var (
			activeEntry     windowsACLJournalEntry
			hadExisting     bool
			otherSurviving  []windowsACLLeaseJournalOwner
			prevEntryBackup windowsACLJournalEntry
		)

		switch {
		case errors.Is(readErr, os.ErrNotExist):
			if hooks.captureFreshBaselineFn != nil {
				captured, capErr := hooks.captureFreshBaselineFn()
				if capErr != nil {
					return capErr
				}
				baseline.OriginalSDDL = captured.origSDDL
				baseline.OriginalProtected = captured.origProtected
				if baseline.IsDir && captured.parentPinSDDL != "" {
					baseline.ParentPinSDDL = captured.parentPinSDDL
				}
			}
			activeEntry = baseline
		case readErr != nil:
			return fmt.Errorf("inspect existing Windows ACL journal %s: %w", filename, readErr)
		default:
			if existing.VolumeSerialNumber != baseline.VolumeSerialNumber ||
				existing.FileIndexHigh != baseline.FileIndexHigh ||
				existing.FileIndexLow != baseline.FileIndexLow ||
				existing.IsDir != baseline.IsDir {
				return fmt.Errorf("Windows ACL journal %s file identity collision", filename)
			}
			hadExisting = true
			prevEntryBackup = existing
			if hooks.deriveExistingSDDLsFn != nil {
				derivedPin, drvErr := hooks.deriveExistingSDDLsFn(existing)
				if drvErr != nil {
					return drvErr
				}
				if existing.IsDir && existing.ParentPinSDDL == "" && derivedPin != "" {
					existing.ParentPinSDDL = derivedPin
				}
			} else if existing.IsDir && existing.ParentPinSDDL == "" && baseline.ParentPinSDDL != "" {
				existing.ParentPinSDDL = baseline.ParentPinSDDL
			}
			otherSurviving = filterSurvivingOwners(existing.Owners, &owner, livenessFn)
			existing.Owners = upsertJournalOwner(append([]windowsACLLeaseJournalOwner(nil), otherSurviving...), owner)
			existing.Aliases = mergeJournalAliases(existing.Aliases, existing.CanonicalPath, append([]string{baseline.CanonicalPath}, baseline.Aliases...)...)
			activeEntry = existing
		}

		activeEntry.Aliases = mergeJournalAliases(activeEntry.Aliases, activeEntry.CanonicalPath)
		if err := s.writeEntryLocked(filename, activeEntry); err != nil {
			return err
		}

		effectiveMode := effectiveJournalOwnersMode(activeEntry.Owners)
		if hooks.applyInsideLockFn != nil {
			if applyErr := hooks.applyInsideLockFn(effectiveMode, activeEntry); applyErr != nil {
				rbErr := s.rollbackFailedAcquireLocked(
					filename,
					hadExisting,
					prevEntryBackup,
					activeEntry,
					otherSurviving,
					hooks.rollbackIfSoleOwnerFn,
				)
				return errors.Join(applyErr, rbErr)
			}
		}

		res.origSDDL = activeEntry.OriginalSDDL
		res.origProtected = activeEntry.OriginalProtected
		res.parentPinSDDL = activeEntry.ParentPinSDDL
		res.effectiveMode = effectiveMode
		return nil
	})
	if err != nil {
		return windowsACLJournalRegisterResult{}, err
	}
	return res, nil
}

func (s windowsACLJournalStore) rollbackFailedAcquireLocked(
	filename string,
	hadExisting bool,
	prevEntry windowsACLJournalEntry,
	activeEntry windowsACLJournalEntry,
	otherSurviving []windowsACLLeaseJournalOwner,
	rollbackIfSoleOwnerFn func(origSDDL string, origProtected bool) (bool, error),
) error {
	if len(otherSurviving) > 0 {
		restoreEntry := activeEntry
		if hadExisting {
			restoreEntry = prevEntry
		}
		restoreEntry.Owners = otherSurviving
		return s.writeEntryLocked(filename, restoreEntry)
	}
	if rollbackIfSoleOwnerFn != nil {
		shouldRemove, rbErr := rollbackIfSoleOwnerFn(activeEntry.OriginalSDDL, activeEntry.OriginalProtected)
		if !shouldRemove {
			return rbErr
		}
		rmErr := s.removeEntryLocked(filename)
		if rmErr != nil {
			rmErr = fmt.Errorf("%w: %s: %w", errWindowsJournalUnlinkFailed, filename, rmErr)
		}
		return errors.Join(rbErr, rmErr)
	}
	if rmErr := s.removeEntryLocked(filename); rmErr != nil {
		return fmt.Errorf("%w: %s: %w", errWindowsJournalUnlinkFailed, filename, rmErr)
	}
	return nil
}

// recordAliases persists additional deduplicated path aliases (such as hard
// links or 8.3/long-path variants) onto an existing v2 journal entry inside the
// per-object lock without exceeding the bounded alias cap or 64 KiB entry limit.
func (s windowsACLJournalStore) recordAliases(entryID string, extraAliases ...string) error {
	if strings.TrimSpace(entryID) == "" || len(extraAliases) == 0 {
		return nil
	}
	filename := entryID + ".json"
	return s.withEntryLock(entryID, func() error {
		existing, readErr := s.readEntryFile(filename)
		if errors.Is(readErr, os.ErrNotExist) {
			return nil
		}
		if readErr != nil {
			return readErr
		}
		merged := mergeJournalAliases(existing.Aliases, existing.CanonicalPath, extraAliases...)
		if len(merged) == len(existing.Aliases) {
			return nil
		}
		existing.Aliases = merged
		if _, sizeErr := marshalWindowsACLJournalEntry(existing); errors.Is(sizeErr, errWindowsJournalOversize) {
			// Keep existing journal intact rather than overflowing the 64 KiB cap.
			return nil
		}
		return s.writeEntryLocked(filename, existing)
	})
}

// updateOwnerMode updates our process's owner mode inside the per-object lock
// whenever our LOCAL strongest mode changes, recomputes the effective
// cross-process mode across all surviving peers, and invokes applyFn inside the
// lock when an on-disk DACL transition is required.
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
		if newMode == windowsSealModeReadOnly {
			// Write-ahead upgrade of our local owner mode BEFORE mutating disk
			// so even if another peer already holds ReadOnly, our owner records
			// ReadOnly and prevents premature downgrade when the peer exits.
			prevOwners := existing.Owners
			existing.Owners = candidate
			if writeErr := s.writeEntryLocked(filename, existing); writeErr != nil {
				return writeErr
			}
			if applyFn != nil {
				if _, applyErr := applyFn(effectiveMode, existing.ParentPinSDDL); applyErr != nil {
					existing.Owners = prevOwners
					rbWriteErr := s.writeEntryLocked(filename, existing)
					return errors.Join(applyErr, rbWriteErr)
				}
			}
			return nil
		}
		if applyFn != nil && effectiveMode == newMode {
			applied, applyErr := applyFn(effectiveMode, existing.ParentPinSDDL)
			if applyErr != nil || !applied {
				return applyErr
			}
		}
		existing.Owners = candidate
		return s.writeEntryLocked(filename, existing)
	})
	return effectiveMode, err
}

// removeOwnerOnly removes owner under the per-object lock without mutating
// on-disk DACLs (used when target is gone or identity-mismatched).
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
		return s.writeEntryLocked(filename, existing)
	})
	return remaining, err
}

// releaseOwnerAndRestore coordinates final cross-process lease release strictly
// inside the per-object mutex: removes owner and dead peers, downgrades disk to
// ParentPin if remaining live/unknown peers only hold ParentPin, or invokes
// restoreIfLastFn when zero owners remain and removes the journal only when
// authorized, propagating all delete errors.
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
			if writeErr := s.writeEntryLocked(filename, existing); writeErr != nil {
				return writeErr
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
			rmErr = fmt.Errorf("%w: %s: %w", errWindowsJournalUnlinkFailed, filename, rmErr)
		}
		return errors.Join(restoreErr, rmErr)
	})
	return otherOwnersRemain, remainingMode, err
}

// inspectEffectiveMode returns the strongest surviving peer mode in the journal
// for entryID under the per-object lock (pruning confirmed-dead owners if any).
// Used to wake deferred local children once a cross-process ReadOnly ancestor
// peer finishes or crashes.
func (s windowsACLJournalStore) inspectEffectiveMode(
	entryID string,
	livenessFn func(pid int, createTime uint64) windowsProcessLiveness,
) (windowsSealMode, error) {
	filename := entryID + ".json"
	mode := windowsSealModeNone
	err := s.withEntryLock(entryID, func() error {
		existing, readErr := s.readEntryFile(filename)
		if errors.Is(readErr, os.ErrNotExist) {
			mode = windowsSealModeNone
			return nil
		}
		if readErr != nil {
			return readErr
		}
		surviving := filterSurvivingOwners(existing.Owners, nil, livenessFn)
		mode = effectiveJournalOwnersMode(surviving)
		return nil
	})
	return mode, err
}
