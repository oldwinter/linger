package sandbox

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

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
	// Always persist schema v2 (even when updating a migrated v1 entry).
	entry.Version = windowsACLJournalSchemaVersion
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
	entryPath := s.entryPath(filename)
	// Read with a max+1 limit so privatefs.ReadFile returns data at max+1
	// bytes, and if privatefs rejects an even larger regular file (> max+1)
	// with its untyped size error, Lstat structurally maps it to the typed
	// errWindowsJournalOversize sentinel without string matching.
	data, err := privatefs.ReadFile(entryPath, maxWindowsACLLeaseJournalBytes+1)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			if info, statErr := os.Lstat(entryPath); statErr == nil && info.Mode().IsRegular() && info.Size() > maxWindowsACLLeaseJournalBytes {
				return windowsACLJournalEntry{}, fmt.Errorf("%w (%d bytes > %d): %w", errWindowsJournalOversize, info.Size(), maxWindowsACLLeaseJournalBytes, err)
			}
		}
		return windowsACLJournalEntry{}, err
	}
	if len(data) > maxWindowsACLLeaseJournalBytes {
		return windowsACLJournalEntry{}, fmt.Errorf("%w (%d bytes > %d)", errWindowsJournalOversize, len(data), maxWindowsACLLeaseJournalBytes)
	}
	entry, err := parseWindowsACLJournalEntry(data)
	if err != nil {
		return windowsACLJournalEntry{}, fmt.Errorf("parse/validate Windows ACL journal %s: %w", filename, err)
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
//  4. Persists the updated multi-owner journal entry atomically (schema v2).
//  5. Computes the effective cross-process mode (ReadOnly > ParentPin) and
//     invokes applyInsideLockFn strictly INSIDE the lock.
//  6. Rolls back cleanly inside the lock if applyInsideLockFn fails, preserving
//     live peers and tagging any failed rollback with
//     errWindowsJournalRollbackFailed so callers enqueue async convergence.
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
			mergedAliases, aliasErr := mergeWindowsJournalAliasesChecked(
				existing.Aliases,
				existing.CanonicalPath,
				append([]string{baseline.CanonicalPath}, baseline.Aliases...)...,
			)
			if aliasErr != nil {
				return fmt.Errorf("merge Windows ACL journal aliases for %s: %w", filename, aliasErr)
			}
			existing.Aliases = mergedAliases
			activeEntry = existing
		}

		normalizedAliases, aliasErr := mergeWindowsJournalAliasesChecked(activeEntry.Aliases, activeEntry.CanonicalPath)
		if aliasErr != nil {
			return fmt.Errorf("normalize Windows ACL journal aliases for %s: %w", filename, aliasErr)
		}
		activeEntry.Aliases = normalizedAliases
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
		if writeErr := s.writeEntryLocked(filename, restoreEntry); writeErr != nil {
			return fmt.Errorf("%w: %w", errWindowsJournalRollbackFailed, writeErr)
		}
		return nil
	}
	if rollbackIfSoleOwnerFn != nil {
		shouldRemove, rbErr := rollbackIfSoleOwnerFn(activeEntry.OriginalSDDL, activeEntry.OriginalProtected)
		if !shouldRemove {
			if rbErr == nil {
				return fmt.Errorf("%w: %s retained after failed seal rollback", errWindowsJournalRollbackFailed, filename)
			}
			return fmt.Errorf("%w: %w", errWindowsJournalRollbackFailed, rbErr)
		}
		rmErr := s.removeEntryLocked(filename)
		if rmErr != nil {
			rmErr = fmt.Errorf("%w: %w: %s: %w", errWindowsJournalRollbackFailed, errWindowsJournalUnlinkFailed, filename, rmErr)
		}
		return errors.Join(rbErr, rmErr)
	}
	if rmErr := s.removeEntryLocked(filename); rmErr != nil {
		return fmt.Errorf("%w: %w: %s: %w", errWindowsJournalRollbackFailed, errWindowsJournalUnlinkFailed, filename, rmErr)
	}
	return nil
}

// recordAliases persists additional deduplicated path aliases (such as hard
// links or 8.3/long-path variants) onto an existing journal entry inside the
// per-object lock. It returns errWindowsJournalMissing if the journal entry is
// absent and errWindowsJournalAliasCapExceeded if the alias count cap or 64 KiB
// entry budget prevents storing any requested alias.
func (s windowsACLJournalStore) recordAliases(entryID string, extraAliases ...string) error {
	if strings.TrimSpace(entryID) == "" || len(extraAliases) == 0 {
		return nil
	}
	filename := entryID + ".json"
	return s.withEntryLock(entryID, func() error {
		existing, readErr := s.readEntryFile(filename)
		if errors.Is(readErr, os.ErrNotExist) {
			return fmt.Errorf("%w: %s: %w", errWindowsJournalMissing, filename, readErr)
		}
		if readErr != nil {
			return readErr
		}
		merged, capErr := mergeWindowsJournalAliasesChecked(existing.Aliases, existing.CanonicalPath, extraAliases...)
		if len(merged) == len(existing.Aliases) {
			if capErr != nil {
				return fmt.Errorf("%w: %s", capErr, filename)
			}
			return nil
		}
		existing.Aliases = merged
		existing.Version = windowsACLJournalSchemaVersion
		if _, sizeErr := marshalWindowsACLJournalEntry(existing); errors.Is(sizeErr, errWindowsJournalOversize) {
			return fmt.Errorf("%w: %s: %w", errWindowsJournalAliasCapExceeded, filename, sizeErr)
		}
		if writeErr := s.writeEntryLocked(filename, existing); writeErr != nil {
			return writeErr
		}
		if capErr != nil {
			return fmt.Errorf("%w: %s", capErr, filename)
		}
		return nil
	})
}

// updateOwnerMode updates our process's owner mode inside the per-object lock
// whenever our LOCAL strongest mode changes, recomputes the effective
// cross-process mode across all surviving peers, and invokes applyFn inside the
// lock when an on-disk DACL transition is required. If the journal entry is
// missing on disk, updateOwnerMode fails explicitly with
// errWindowsJournalMissing instead of silently succeeding without crash
// recovery persistence.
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
			return fmt.Errorf("%w: %s: %w", errWindowsJournalMissing, filename, readErr)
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
					if rbWriteErr := s.writeEntryLocked(filename, existing); rbWriteErr != nil {
						return errors.Join(applyErr, fmt.Errorf("%w: %w", errWindowsJournalRollbackFailed, rbWriteErr))
					}
					return applyErr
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
			if rmErr := s.removeEntryLocked(filename); rmErr != nil {
				return fmt.Errorf("%w: %s: %w", errWindowsJournalUnlinkFailed, filename, rmErr)
			}
			return nil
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
