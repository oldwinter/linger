//go:build windows

package sandbox

import (
	"errors"
	"fmt"
	"os"
	"sort"
	"sync"
	"time"

	"golang.org/x/sys/windows"
)

const windowsSealModifyAccess = windows.FILE_READ_ATTRIBUTES | windows.READ_CONTROL | windows.WRITE_DAC

var (
	windowsSealMu             sync.Mutex
	windowsSealState          = make(map[windowsSealKey]*windowsSealedState)
	windowsSealPathToKey      = make(map[string]windowsSealKey)
	windowsSealBusy           = make(map[windowsSealKey]chan struct{})
	windowsPendingRetryActive bool

	// Bounded retry schedules and test seams; never mutated in production.
	restoreRetryBackoffs        = []time.Duration{10 * time.Millisecond, 25 * time.Millisecond, 50 * time.Millisecond}
	windowsPendingRetrySchedule = []time.Duration{100 * time.Millisecond, 250 * time.Millisecond, 500 * time.Millisecond, time.Second, 2 * time.Second}
	lstatWindowsSealFn          = os.Lstat
	sealReadOnlyPathLeaseFn     = sealReadOnlyPathLease
	sealParentPinPathLeaseFn    = sealParentPinPathLease
	releaseWindowsSealLeaseFn   = releaseWindowsSealLease
	restoreWindowsDACLHandleFn  = restoreWindowsDACLHandle
)

// acquireWindowsSealKeySlot serializes Win32 DACL operations on the same
// windowsSealKey without holding windowsSealMu across I/O or retry backoffs.
// Callers never hold more than one key slot at a time, eliminating deadlocks
// while letting distinct targets seal, unlock, and retry concurrently.
func acquireWindowsSealKeySlot(key windowsSealKey) func() {
	for {
		windowsSealMu.Lock()
		waitCh, busy := windowsSealBusy[key]
		if !busy {
			done := make(chan struct{})
			windowsSealBusy[key] = done
			windowsSealMu.Unlock()
			var once sync.Once
			return func() {
				once.Do(func() {
					windowsSealMu.Lock()
					delete(windowsSealBusy, key)
					close(done)
					windowsSealMu.Unlock()
				})
			}
		}
		windowsSealMu.Unlock()
		<-waitCh
	}
}

// SealReadOnlyPath seals an existing file or directory on Windows by pinning
// every ancestor directory (rejecting ancestor junctions/symlinks), opening a
// single handle on the target, monotonically attenuating its DACL (whitelisting
// only read/execute rights on non-SYSTEM allow ACEs), and snapshotting its
// original DACL and inheritance state so UnlockPath can restore it without
// permanent ACL damage. Concurrent seals on the same NTFS object share one
// reference count and snapshot.
func SealReadOnlyPath(path string) error {
	_, _, err := sealReadOnlyPathLease(path)
	return err
}

func sealReadOnlyPathLease(path string) (windowsSealLease, bool, error) {
	return sealWindowsPathLease(path, windowsSealModeReadOnly)
}

func sealParentPinPathLease(path string) (windowsSealLease, bool, error) {
	return sealWindowsPathLease(path, windowsSealModeParentPin)
}

func sealWindowsPathLease(path string, mode windowsSealMode) (windowsSealLease, bool, error) {
	ensureWindowsACLJournalRecovered()

	clean, err := canonicalCleanWindowsPath(path)
	if err != nil {
		return windowsSealLease{}, false, err
	}
	if _, statErr := lstatWindowsSealFn(clean); statErr != nil {
		return windowsSealLease{}, false, statErr
	}
	target, err := openPinnedWindowsTargetFn(clean, windowsSealModifyAccess)
	if err != nil {
		return windowsSealLease{}, false, err
	}
	defer target.Close()
	if target.isNameSurrogate {
		return windowsSealLease{}, false, fmt.Errorf("%w (%s)", errUnsafeTargetReparsePoint, target.cleanPath)
	}
	if target.isAppExecLink {
		return windowsSealLease{}, true, nil
	}
	if mode == windowsSealModeParentPin && !target.isDir {
		return windowsSealLease{}, false, fmt.Errorf("cannot parent-pin non-directory %s", target.cleanPath)
	}

	normPath := normalizeWindowsSealPath(target.cleanPath)
	key := makeWindowsSealKey(target.cleanPath, target.fileID, target.hasFileID)
	lease := windowsSealLease{
		key:       key,
		fileID:    target.fileID,
		hasFileID: target.hasFileID,
		path:      target.cleanPath,
		normPath:  normPath,
		isDir:     target.isDir,
		mode:      mode,
	}

	releaseSlot := acquireWindowsSealKeySlot(key)
	defer releaseSlot()

	windowsSealMu.Lock()
	if state, ok := windowsSealState[key]; ok {
		needPinHandle := mode == windowsSealModeParentPin && state.pinHandle == 0
		currentApplied := state.effectiveAppliedMode()
		targetMode := mode
		if state.effectiveReadOnlyRefs() > 0 {
			targetMode = windowsSealModeReadOnly
		}

		switch {
		case targetMode == currentApplied:
			windowsSealMu.Unlock()
			var pinHandle windows.Handle
			if needPinHandle {
				var pinErr error
				pinHandle, pinErr = openPinnedParentDirHandle(target.cleanPath, target.fileID, target.hasFileID)
				if pinErr != nil {
					return windowsSealLease{}, false, fmt.Errorf("pin parent handle %s: %w", target.cleanPath, pinErr)
				}
			}
			windowsSealMu.Lock()
			state.addRef(mode)
			if pinHandle != 0 {
				if state.pinHandle == 0 {
					state.pinHandle = pinHandle
				} else {
					_ = windows.CloseHandle(pinHandle)
				}
			}
			state.pendingRestore = false
			state.deferredByAncestor = false
			state.path = target.cleanPath
			state.normPath = normPath
			recordWindowsSealAliasLocked(key, state, normPath)
			windowsSealMu.Unlock()
			return lease, false, nil

		case targetMode > currentApplied:
			// Upgrade existing ParentPin -> ReadOnly while keeping the true
			// pre-seal origSDDL, parentPinSDDL, and journal baseline intact.
			upgradeSDDL := state.readOnlySDDL
			windowsSealMu.Unlock()
			if upgradeSDDL == "" {
				return windowsSealLease{}, false, fmt.Errorf("missing precomputed read-only SDDL for %s", target.cleanPath)
			}
			if err := applyWindowsSDDLToHandle(target.handle, upgradeSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
				return windowsSealLease{}, false, err
			}
			windowsSealMu.Lock()
			state.addRef(mode)
			state.appliedMode = windowsSealModeReadOnly
			state.pendingRestore = false
			state.deferredByAncestor = false
			state.path = target.cleanPath
			state.normPath = normPath
			recordWindowsSealAliasLocked(key, state, normPath)
			windowsSealMu.Unlock()
			return lease, false, nil

		default:
			// targetMode < currentApplied: state has zero active read-only refs
			// (pendingRestore or deferredByAncestor on a ReadOnly dir) and the
			// new caller requests ParentPin. Never weaken below an active
			// ReadOnly strict ancestor.
			blockedByAncestor := hasActiveSealedAncestorLocked(key, state)
			downgradeSDDL := state.parentPinSDDL
			wasReadOnlyDir := state.isDir && currentApplied == windowsSealModeReadOnly
			windowsSealMu.Unlock()

			var pinHandle windows.Handle
			if needPinHandle {
				var pinErr error
				pinHandle, pinErr = openPinnedParentDirHandle(target.cleanPath, target.fileID, target.hasFileID)
				if pinErr != nil {
					return windowsSealLease{}, false, fmt.Errorf("pin parent handle %s: %w", target.cleanPath, pinErr)
				}
			}
			if blockedByAncestor {
				windowsSealMu.Lock()
				stillBlocked := hasActiveSealedAncestorLocked(key, state)
				if stillBlocked {
					state.addRef(mode)
					if pinHandle != 0 {
						if state.pinHandle == 0 {
							state.pinHandle = pinHandle
						} else {
							_ = windows.CloseHandle(pinHandle)
						}
					}
					state.pendingRestore = false
					state.deferredByAncestor = true
					state.path = target.cleanPath
					state.normPath = normPath
					recordWindowsSealAliasLocked(key, state, normPath)
					windowsSealMu.Unlock()
					return lease, false, nil
				}
				windowsSealMu.Unlock()
			}
			if downgradeSDDL == "" {
				if pinHandle != 0 {
					_ = windows.CloseHandle(pinHandle)
				}
				return windowsSealLease{}, false, fmt.Errorf("missing precomputed parent-pin SDDL for %s", target.cleanPath)
			}
			if err := applyWindowsSDDLToHandle(target.handle, downgradeSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
				if pinHandle != 0 {
					_ = windows.CloseHandle(pinHandle)
				}
				return windowsSealLease{}, false, err
			}
			windowsSealMu.Lock()
			state.addRef(mode)
			if pinHandle != 0 {
				if state.pinHandle == 0 {
					state.pinHandle = pinHandle
				} else {
					_ = windows.CloseHandle(pinHandle)
				}
			}
			state.appliedMode = windowsSealModeParentPin
			state.pendingRestore = false
			state.deferredByAncestor = false
			state.path = target.cleanPath
			state.normPath = normPath
			recordWindowsSealAliasLocked(key, state, normPath)
			windowsSealMu.Unlock()
			releaseSlot()
			if wasReadOnlyDir {
				_ = releaseDeferredChildren()
			}
			return lease, false, nil
		}
	}
	windowsSealMu.Unlock()

	// Snapshot pre-seal DACL outside windowsSealMu while holding the per-key
	// slot so distinct targets proceed without global contention.
	snap, err := snapshotWindowsDACLFromHandle(target.handle, target.isDir)
	if err != nil {
		return windowsSealLease{}, false, err
	}

	var pinHandle windows.Handle
	if mode == windowsSealModeParentPin {
		pinHandle, err = openPinnedParentDirHandle(target.cleanPath, target.fileID, target.hasFileID)
		if err != nil {
			return windowsSealLease{}, false, fmt.Errorf("pin parent handle %s: %w", target.cleanPath, err)
		}
	}
	closePinOnErr := func() {
		if pinHandle != 0 {
			_ = windows.CloseHandle(pinHandle)
			pinHandle = 0
		}
	}

	// Persist write-ahead baseline journal BEFORE modifying on-disk DACL so an
	// abrupt crash can always recover the original security descriptor.
	journalDir, journalFile, err := persistWindowsACLJournalBaseline(
		target.cleanPath,
		normPath,
		target.isDir,
		target.fileID,
		target.hasFileID,
		snap.origSDDL,
		snap.wasProtected,
	)
	if err != nil {
		closePinOnErr()
		return windowsSealLease{}, false, err
	}

	candidateState := &windowsSealedState{
		isDir:    target.isDir,
		normPath: normPath,
		aliases:  map[string]struct{}{normPath: {}},
	}
	applyMode := mode
	deferredByAncestor := false
	if mode == windowsSealModeParentPin {
		windowsSealMu.Lock()
		if hasActiveSealedAncestorLocked(key, candidateState) {
			// Do not punch a writable hole beneath an active ReadOnlySweep
			// ancestor; keep this child sealed ReadOnly until the ancestor
			// releases/downgrades, then transition cleanly to ParentPin.
			applyMode = windowsSealModeReadOnly
			deferredByAncestor = true
		}
		windowsSealMu.Unlock()
	}

	sddlToApply := snap.readOnlySDDL
	if applyMode == windowsSealModeParentPin {
		sddlToApply = snap.parentPinSDDL
	}
	if err := applyWindowsSDDLToHandle(target.handle, sddlToApply, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		closePinOnErr()
		removeWindowsACLJournalBaseline(journalDir, journalFile)
		return windowsSealLease{}, false, err
	}

	// Close the race where the blocking ReadOnly ancestor released while we
	// were applying the deferred ReadOnly DACL on disk.
	if deferredByAncestor {
		windowsSealMu.Lock()
		stillBlocked := hasActiveSealedAncestorLocked(key, candidateState)
		windowsSealMu.Unlock()
		if !stillBlocked {
			if err := applyWindowsSDDLToHandle(target.handle, snap.parentPinSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err == nil {
				applyMode = windowsSealModeParentPin
				deferredByAncestor = false
			}
		}
	}

	windowsSealMu.Lock()
	state := &windowsSealedState{
		appliedMode:        applyMode,
		deferredByAncestor: deferredByAncestor,
		origSDDL:           snap.origSDDL,
		wasProtected:       snap.wasProtected,
		readOnlySDDL:       snap.readOnlySDDL,
		parentPinSDDL:      snap.parentPinSDDL,
		isDir:              target.isDir,
		fileID:             target.fileID,
		hasFileID:          target.hasFileID,
		path:               target.cleanPath,
		normPath:           normPath,
		aliases:            map[string]struct{}{normPath: {}},
		pinHandle:          pinHandle,
		journalDir:         journalDir,
		journalFile:        journalFile,
	}
	state.addRef(mode)
	windowsSealState[key] = state
	windowsSealPathToKey[normPath] = key
	windowsSealMu.Unlock()
	return lease, false, nil
}

// UnlockPath releases one seal reference on a Windows file or directory
// previously sealed with SealReadOnlyPath. It pins all ancestor directories
// before resolving NTFS file identity so an ancestor junction cannot redirect
// UnlockPath onto an unrelated sealed target. When the final reference drops,
// it verifies identity and restores the original DACL on a single pinned
// handle. If an active strict ancestor directory is still sealed, restoration
// is deferred until the last sealed ancestor unlocks. If no active snapshot
// exists, UnlockPath is a strict no-op.
func UnlockPath(path string) error {
	clean, err := canonicalCleanWindowsPath(path)
	if err != nil {
		return err
	}
	normPath := normalizeWindowsSealPath(clean)
	if _, statErr := lstatWindowsSealFn(clean); statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return handleDeletedAlias(normPath)
		}
		return statErr
	}

	target, openErr := openPinnedWindowsTargetFn(clean, windows.FILE_READ_ATTRIBUTES)
	if openErr != nil {
		if errors.Is(openErr, errUnsafeAncestorReparsePoint) {
			return openErr
		}
		if isWindowsNotFoundError(openErr) {
			return handleDeletedAlias(normPath)
		}
		// Fallback to path-mapped key only on non-security lookup errors so a
		// transiently unreadable handle still attempts verified restore.
		return unlockByResolvedOrMapped(clean, normPath, windowsFileIdentity{}, false)
	}
	fileID := target.fileID
	hasFileID := target.hasFileID
	isReparse := target.isNameSurrogate || target.isAppExecLink
	target.Close()

	if isReparse {
		return unlockReparseReplacement(normPath)
	}
	return unlockByResolvedOrMapped(clean, normPath, fileID, hasFileID)
}

func unlockReparseReplacement(normPath string) error {
	windowsSealMu.Lock()
	prevKey, mapped := windowsSealPathToKey[normPath]
	windowsSealMu.Unlock()
	if !mapped {
		return nil
	}
	return handleIdentityMismatch(prevKey, normPath)
}

func unlockByResolvedOrMapped(clean, normPath string, fileID windowsFileIdentity, hasFileID bool) error {
	windowsSealMu.Lock()
	if hasFileID {
		currentKey := makeWindowsSealKey(clean, fileID, true)
		if _, ok := windowsSealState[currentKey]; ok {
			windowsSealMu.Unlock()
			return releaseWindowsSealKey(currentKey, clean, windowsSealModeReadOnly)
		}
	}
	if prevKey, mapped := windowsSealPathToKey[normPath]; mapped {
		prevState, exists := windowsSealState[prevKey]
		if !exists {
			delete(windowsSealPathToKey, normPath)
			windowsSealMu.Unlock()
			return nil
		}
		mismatch := hasFileID && prevState.hasFileID && prevState.fileID != fileID
		windowsSealMu.Unlock()
		if mismatch {
			return handleIdentityMismatch(prevKey, normPath)
		}
		return releaseWindowsSealKey(prevKey, clean, windowsSealModeReadOnly)
	}
	windowsSealMu.Unlock()
	return nil
}

// RetryPendingUnlocks retries DACL restoration for any Windows seals whose
// final unlock failed transiently or whose blocking ancestor has since
// unlocked. It executes Win32 I/O and retry backoffs outside windowsSealMu
// (serialized per key) shallowest-first and returns any remaining errors.
func RetryPendingUnlocks() error {
	return drainReadyUnlocks()
}

func releaseDeferredChildren() error {
	return drainReadyUnlocks()
}

func drainReadyUnlocks() error {
	type readyEntry struct {
		key   windowsSealKey
		path  string
		depth int
	}
	windowsSealMu.Lock()
	var ready []readyEntry
	for key, state := range windowsSealState {
		if state.desiredMode() == state.effectiveAppliedMode() {
			continue
		}
		if !state.pendingRestore && !state.deferredByAncestor {
			continue
		}
		if hasActiveSealedAncestorLocked(key, state) {
			continue
		}
		ready = append(ready, readyEntry{
			key:   key,
			path:  state.path,
			depth: windowsPathDepth(state.normPath),
		})
	}
	windowsSealMu.Unlock()
	if len(ready) == 0 {
		return nil
	}
	sort.Slice(ready, func(i, j int) bool {
		if ready[i].depth != ready[j].depth {
			return ready[i].depth < ready[j].depth
		}
		if len(ready[i].path) != len(ready[j].path) {
			return len(ready[i].path) < len(ready[j].path)
		}
		return ready[i].path < ready[j].path
	})
	var errs []error
	for _, entry := range ready {
		if err := releaseReadyKey(entry.key, entry.path); err != nil {
			errs = append(errs, fmt.Errorf("unlock %s: %w", entry.path, err))
		}
	}
	return errors.Join(errs...)
}

func releaseWindowsSealLease(lease windowsSealLease) error {
	mode := lease.mode
	if mode == windowsSealModeNone {
		mode = windowsSealModeReadOnly
	}
	return releaseWindowsSealKey(lease.key, lease.path, mode)
}

func releaseWindowsSealKey(key windowsSealKey, targetPath string, mode windowsSealMode) error {
	releaseSlot := acquireWindowsSealKeySlot(key)
	defer releaseSlot()

	windowsSealMu.Lock()
	state, ok := windowsSealState[key]
	if !ok {
		windowsSealMu.Unlock()
		return nil
	}
	if !state.releaseRef(mode) {
		windowsSealMu.Unlock()
		return nil
	}
	if state.parentPinRefs == 0 {
		state.closePinHandle()
	}
	desired := state.desiredMode()
	currentApplied := state.effectiveAppliedMode()
	if desired == currentApplied {
		windowsSealMu.Unlock()
		return nil
	}
	if hasActiveSealedAncestorLocked(key, state) {
		state.deferredByAncestor = true
		state.pendingRestore = false
		windowsSealMu.Unlock()
		return nil
	}
	targetSDDL, targetProtected, err := state.transitionTarget(desired)
	if err != nil {
		windowsSealMu.Unlock()
		return err
	}
	restorePath := targetPath
	if restorePath == "" {
		restorePath = state.path
	}
	wasReadOnlyDir := state.isDir && currentApplied == windowsSealModeReadOnly
	isDir := state.isDir
	fileID := state.fileID
	hasFileID := state.hasFileID
	windowsSealMu.Unlock()

	return finishTransitionWithSlot(key, releaseSlot, restorePath, desired, wasReadOnlyDir, isDir, targetSDDL, targetProtected, fileID, hasFileID)
}

func releaseReadyKey(key windowsSealKey, targetPath string) error {
	releaseSlot := acquireWindowsSealKeySlot(key)
	defer releaseSlot()

	windowsSealMu.Lock()
	state, ok := windowsSealState[key]
	if !ok {
		windowsSealMu.Unlock()
		return nil
	}
	desired := state.desiredMode()
	currentApplied := state.effectiveAppliedMode()
	if desired == currentApplied || hasActiveSealedAncestorLocked(key, state) ||
		(!state.pendingRestore && !state.deferredByAncestor) {
		windowsSealMu.Unlock()
		return nil
	}
	targetSDDL, targetProtected, err := state.transitionTarget(desired)
	if err != nil {
		windowsSealMu.Unlock()
		return err
	}
	restorePath := targetPath
	if restorePath == "" {
		restorePath = state.path
	}
	wasReadOnlyDir := state.isDir && currentApplied == windowsSealModeReadOnly
	isDir := state.isDir
	fileID := state.fileID
	hasFileID := state.hasFileID
	windowsSealMu.Unlock()

	return finishTransitionWithSlot(key, releaseSlot, restorePath, desired, wasReadOnlyDir, isDir, targetSDDL, targetProtected, fileID, hasFileID)
}

func finishTransitionWithSlot(
	key windowsSealKey,
	releaseSlot func(),
	restorePath string,
	desired windowsSealMode,
	wasReadOnlyDir bool,
	expectedIsDir bool,
	targetSDDL string,
	targetProtected bool,
	fileID windowsFileIdentity,
	hasFileID bool,
) error {
	defer releaseSlot()
	gone, err := verifyAndRestoreWindowsDACL(restorePath, targetSDDL, targetProtected, fileID, hasFileID, expectedIsDir, hasFileID)
	outcome := resolveWindowsTransitionOutcome(
		restorePath,
		desired,
		wasReadOnlyDir,
		gone,
		err,
		errors.Is(err, errSealIdentityMismatch),
	)

	var journalDir, journalFile string
	windowsSealMu.Lock()
	state, ok := windowsSealState[key]
	if ok {
		switch outcome.action {
		case windowsTransitionDeleteEntry:
			journalDir, journalFile = state.journalDir, state.journalFile
			state.closePinHandle()
			deleteWindowsSealEntryLocked(key, state)
		case windowsTransitionMarkApplied:
			state.appliedMode = desired
			state.pendingRestore = false
			state.deferredByAncestor = false
		case windowsTransitionKeepApplied:
			state.pendingRestore = false
			state.deferredByAncestor = false
		case windowsTransitionScheduleRetry:
			state.pendingRestore = true
			state.deferredByAncestor = false
			state.path = restorePath
			schedulePendingRestoreRetryLocked()
		}
	}
	windowsSealMu.Unlock()

	if outcome.removeJournal {
		removeWindowsACLJournalBaseline(journalDir, journalFile)
	}

	// Release this key's slot before draining deferred descendants so no
	// goroutine ever holds more than one key slot at once.
	releaseSlot()

	outErr := outcome.err
	if outcome.triggerDeferred {
		if childErr := releaseDeferredChildren(); childErr != nil {
			if outErr != nil {
				return errors.Join(outErr, childErr)
			}
			return childErr
		}
	}
	return outErr
}

func hasActiveSealedAncestorLocked(selfKey windowsSealKey, child *windowsSealedState) bool {
	for candKey, cand := range windowsSealState {
		if candKey == selfKey || !cand.blocksDescendants() {
			continue
		}
		if ancestorMatchesChildLocked(cand.normPath, child) {
			return true
		}
		for candAlias := range cand.aliases {
			if ancestorMatchesChildLocked(candAlias, child) {
				return true
			}
		}
	}
	return false
}

func ancestorMatchesChildLocked(ancestorNorm string, child *windowsSealedState) bool {
	if isStrictWindowsAncestor(ancestorNorm, child.normPath) {
		return true
	}
	for childAlias := range child.aliases {
		if isStrictWindowsAncestor(ancestorNorm, childAlias) {
			return true
		}
	}
	return false
}

func handleDeletedAlias(normPath string) error {
	windowsSealMu.Lock()
	key, ok := windowsSealPathToKey[normPath]
	windowsSealMu.Unlock()
	if !ok {
		return nil
	}

	releaseSlot := acquireWindowsSealKeySlot(key)
	defer releaseSlot()
	windowsSealMu.Lock()
	mappedKey, ok := windowsSealPathToKey[normPath]
	if !ok || mappedKey != key {
		windowsSealMu.Unlock()
		return nil
	}
	state, exists := windowsSealState[key]
	if !exists {
		delete(windowsSealPathToKey, normPath)
		windowsSealMu.Unlock()
		return nil
	}
	if state.effectiveReadOnlyRefs() == 0 {
		windowsSealMu.Unlock()
		return nil
	}
	wasReadOnlyDir := state.isDir && state.effectiveAppliedMode() == windowsSealModeReadOnly
	state.releaseRef(windowsSealModeReadOnly)
	if state.refCount > 0 {
		// Remove the deleted alias so repeated UnlockPath calls on the same
		// deleted path cannot drain active aliases' refCount to zero. Never
		// claim a pending downgrade succeeded when the target is absent.
		delete(state.aliases, normPath)
		delete(windowsSealPathToKey, normPath)
		downgradeFailed := wasReadOnlyDir && state.effectiveReadOnlyRefs() == 0
		desired := state.desiredMode()
		windowsSealMu.Unlock()
		if downgradeFailed {
			return fmt.Errorf("downgrade %s to %s failed: target missing: %w", normPath, desired, os.ErrNotExist)
		}
		return nil
	}
	journalDir, journalFile := state.journalDir, state.journalFile
	state.closePinHandle()
	deleteWindowsSealEntryLocked(key, state)
	windowsSealMu.Unlock()
	removeWindowsACLJournalBaseline(journalDir, journalFile)
	releaseSlot()

	if wasReadOnlyDir {
		return releaseDeferredChildren()
	}
	return nil
}

func handleIdentityMismatch(key windowsSealKey, normPath string) error {
	releaseSlot := acquireWindowsSealKeySlot(key)
	defer releaseSlot()
	windowsSealMu.Lock()
	mappedKey, ok := windowsSealPathToKey[normPath]
	if !ok || mappedKey != key {
		windowsSealMu.Unlock()
		return nil
	}
	state, exists := windowsSealState[key]
	if !exists {
		delete(windowsSealPathToKey, normPath)
		windowsSealMu.Unlock()
		return nil
	}
	if state.effectiveReadOnlyRefs() == 0 {
		windowsSealMu.Unlock()
		return nil
	}
	wasReadOnlyDir := state.isDir && state.effectiveAppliedMode() == windowsSealModeReadOnly
	state.releaseRef(windowsSealModeReadOnly)
	if state.refCount > 0 {
		// Do not mark a pending downgrade applied when identity mismatched.
		delete(state.aliases, normPath)
		delete(windowsSealPathToKey, normPath)
		windowsSealMu.Unlock()
		return errSealIdentityMismatch
	}
	journalDir, journalFile := state.journalDir, state.journalFile
	state.closePinHandle()
	deleteWindowsSealEntryLocked(key, state)
	windowsSealMu.Unlock()
	removeWindowsACLJournalBaseline(journalDir, journalFile)
	releaseSlot()

	if wasReadOnlyDir {
		if childErr := releaseDeferredChildren(); childErr != nil {
			return errors.Join(errSealIdentityMismatch, childErr)
		}
	}
	return errSealIdentityMismatch
}

func verifyAndRestoreWindowsDACL(
	cleanPath, origSDDL string,
	wasProtected bool,
	expectedID windowsFileIdentity,
	checkID bool,
	expectedIsDir bool,
	checkIsDir bool,
) (gone bool, err error) {
	if _, statErr := lstatWindowsSealFn(cleanPath); statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return true, nil
		}
		return false, statErr
	}
	target, err := openPinnedWindowsTargetFn(cleanPath, windowsSealModifyAccess)
	if err != nil {
		if isWindowsNotFoundError(err) {
			return true, nil
		}
		return false, err
	}
	defer target.Close()

	if target.isNameSurrogate || target.isAppExecLink {
		return false, errSealIdentityMismatch
	}
	if checkID && (!target.hasFileID || target.fileID != expectedID) {
		return false, errSealIdentityMismatch
	}
	if checkIsDir && target.isDir != expectedIsDir {
		return false, errSealIdentityMismatch
	}
	restoreErr := restoreWindowsDACLWithRetry(target.handle, target.cleanPath, origSDDL, wasProtected)
	if restoreErr != nil && isWindowsNotFoundError(restoreErr) {
		return true, nil
	}
	return false, restoreErr
}

func restoreWindowsDACLWithRetry(handle windows.Handle, cleanPath, origSDDL string, wasProtected bool) error {
	err := restoreWindowsDACLHandleFn(handle, cleanPath, origSDDL, wasProtected)
	if err == nil || isWindowsNotFoundError(err) {
		return err
	}
	for _, backoff := range restoreRetryBackoffs {
		if backoff > 0 {
			time.Sleep(backoff)
		}
		err = restoreWindowsDACLHandleFn(handle, cleanPath, origSDDL, wasProtected)
		if err == nil || isWindowsNotFoundError(err) {
			return err
		}
	}
	return err
}

func restoreWindowsDACLHandle(handle windows.Handle, _ string, origSDDL string, wasProtected bool) error {
	var flag windows.SECURITY_INFORMATION = windows.UNPROTECTED_DACL_SECURITY_INFORMATION
	if wasProtected {
		flag = windows.PROTECTED_DACL_SECURITY_INFORMATION
	}
	return applyWindowsSDDLToHandle(handle, origSDDL, flag)
}

func isWindowsNotFoundError(err error) bool {
	return errors.Is(err, os.ErrNotExist) ||
		errors.Is(err, windows.ERROR_FILE_NOT_FOUND) ||
		errors.Is(err, windows.ERROR_PATH_NOT_FOUND)
}

func schedulePendingRestoreRetryLocked() {
	if windowsPendingRetryActive || len(windowsPendingRetrySchedule) == 0 {
		return
	}
	schedule := append([]time.Duration(nil), windowsPendingRetrySchedule...)
	windowsPendingRetryActive = true
	go func() {
		cleared := false
		defer func() {
			if !cleared {
				windowsSealMu.Lock()
				windowsPendingRetryActive = false
				windowsSealMu.Unlock()
			}
		}()
		for _, delay := range schedule {
			if delay > 0 {
				time.Sleep(delay)
			}
			windowsSealMu.Lock()
			if !hasPendingRestoresLocked() {
				windowsPendingRetryActive = false
				cleared = true
				windowsSealMu.Unlock()
				return
			}
			windowsSealMu.Unlock()

			_ = RetryPendingUnlocks()

			windowsSealMu.Lock()
			if !hasPendingRestoresLocked() {
				windowsPendingRetryActive = false
				cleared = true
				windowsSealMu.Unlock()
				return
			}
			windowsSealMu.Unlock()
		}
		windowsSealMu.Lock()
		windowsPendingRetryActive = false
		cleared = true
		windowsSealMu.Unlock()
	}()
}

func hasPendingRestoresLocked() bool {
	for key, state := range windowsSealState {
		if state.desiredMode() != state.effectiveAppliedMode() &&
			(state.pendingRestore || state.deferredByAncestor) &&
			!hasActiveSealedAncestorLocked(key, state) {
			return true
		}
	}
	return false
}

func recordWindowsSealAliasLocked(key windowsSealKey, state *windowsSealedState, normPath string) {
	if state.aliases == nil {
		state.aliases = make(map[string]struct{}, 2)
	}
	state.aliases[normPath] = struct{}{}
	windowsSealPathToKey[normPath] = key
}

func deleteWindowsSealEntryLocked(key windowsSealKey, state *windowsSealedState) {
	delete(windowsSealState, key)
	if state == nil {
		return
	}
	for alias := range state.aliases {
		if mapped, ok := windowsSealPathToKey[alias]; ok && mapped == key {
			delete(windowsSealPathToKey, alias)
		}
	}
	if mapped, ok := windowsSealPathToKey[state.normPath]; ok && mapped == key {
		delete(windowsSealPathToKey, state.normPath)
	}
}
