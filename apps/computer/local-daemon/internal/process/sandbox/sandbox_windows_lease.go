//go:build windows

package sandbox

import (
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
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
	windowsPendingRetrySchedule = []time.Duration{100 * time.Millisecond, 250 * time.Millisecond, 500 * time.Millisecond, time.Second}
	windowsPeerWatchMaxBackoff  = time.Second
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
	// Retryable startup recovery; never latches done on errors or unknown probes.
	if recErr := ensureWindowsACLJournalRecovered(); recErr != nil {
		slog.Warn("process.sandbox.windows_journal_recovery_failed", "error", recErr)
	}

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
	longAlias := expandWindowsLongPathAlias(target.cleanPath)
	longNormPath := ""
	if longAlias != "" {
		longNormPath = normalizeWindowsSealPath(longAlias)
	}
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
	existingState, hasState := windowsSealState[key]
	reacquiringFromPeerWatch := hasState && existingState.awaitingPeerAncestor && existingState.refCount == 0
	if hasState && !reacquiringFromPeerWatch {
		state := existingState
		wasInactive := state.refCount == 0
		prevLocalMode := state.desiredMode()
		newLocalMode := prevLocalMode
		if mode > newLocalMode {
			newLocalMode = mode
		}
		needPinHandle := mode == windowsSealModeParentPin && state.pinHandle == 0
		currentApplied := state.effectiveAppliedMode()
		journalDir := state.journalDir
		journalEntryID := state.journalEntryID
		journalOwner := state.journalOwner
		hasJournal := strings.TrimSpace(journalDir) != "" && strings.TrimSpace(journalEntryID) != ""
		_, hadNormAlias := state.aliases[normPath]
		_, hadLongAlias := state.aliases[longNormPath]
		needPersistAlias := hasJournal && (!hadNormAlias || (longNormPath != "" && !hadLongAlias))

		switch {
		case newLocalMode == windowsSealModeReadOnly && (newLocalMode != prevLocalMode || currentApplied != windowsSealModeReadOnly):
			// Local upgrade (None/ParentPin -> ReadOnly) OR reconciling a stale
			// non-ReadOnly applied state: ALWAYS update our owner mode to
			// ReadOnly AND reconcile the on-disk DACL to ReadOnly strictly
			// INSIDE the per-object lock (never assuming a cross-process peer's
			// ReadOnly is still present on disk!).
			upgradeSDDL := state.readOnlySDDL
			statePath := state.path
			stateAliases := snapshotAliasesLocked(state)
			windowsSealMu.Unlock()
			if upgradeSDDL == "" {
				return windowsSealLease{}, false, fmt.Errorf("missing precomputed read-only SDDL for %s", target.cleanPath)
			}
			applyUpgrade := func(windowsSealMode, string) (bool, error) {
				if err := applyWindowsSDDLToHandleFn(target.handle, upgradeSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
					return false, err
				}
				return true, nil
			}
			if hasJournal {
				if _, err := openWindowsACLJournalStore(journalDir).updateOwnerMode(
					journalEntryID,
					journalOwner,
					windowsSealModeReadOnly,
					windowsProcessLivenessFn,
					applyUpgrade,
				); err != nil {
					if errors.Is(err, errWindowsJournalRollbackFailed) {
						canonicalPath := statePath
						if strings.TrimSpace(canonicalPath) == "" {
							canonicalPath = target.cleanPath
						}
						pendingAliases, _ := mergeWindowsJournalAliasesChecked(stateAliases, canonicalPath, target.cleanPath, longAlias)
						enqueuePendingJournalOp(windowsPendingJournalOp{
							kind:          windowsPendingJournalOpSyncOwnerMode,
							key:           key,
							journalDir:    journalDir,
							entryID:       journalEntryID,
							owner:         journalOwner,
							canonicalPath: canonicalPath,
							aliases:       pendingAliases,
							fileID:        target.fileID,
							hasFileID:     target.hasFileID,
							isDir:         target.isDir,
						})
					}
					return windowsSealLease{}, false, err
				}
				if needPersistAlias {
					persistWindowsJournalAliases(key, journalDir, journalEntryID, target.cleanPath, longAlias)
				}
			} else if _, err := applyUpgrade(windowsSealModeReadOnly, ""); err != nil {
				return windowsSealLease{}, false, err
			}
			windowsSealMu.Lock()
			state.addRef(mode)
			state.appliedMode = windowsSealModeReadOnly
			state.terminalJournalBlocked = false
			state.awaitingPeerAncestor = false
			state.journalOwner = state.journalOwner.withMode(windowsSealModeReadOnly)
			state.pendingRestore = false
			state.deferredByAncestor = false
			if wasInactive {
				state.path = target.cleanPath
				state.normPath = normPath
			}
			recordWindowsSealAliasLocked(key, state, normPath)
			if longNormPath != "" {
				recordWindowsSealAliasLocked(key, state, longNormPath)
			}
			windowsSealMu.Unlock()
			return lease, false, nil

		case newLocalMode == currentApplied:
			terminalBlocked := state.terminalJournalBlocked
			windowsSealMu.Unlock()
			if terminalBlocked && hasJournal {
				if _, err := openWindowsACLJournalStore(journalDir).updateOwnerMode(
					journalEntryID,
					journalOwner,
					newLocalMode,
					windowsProcessLivenessFn,
					nil,
				); err != nil {
					return windowsSealLease{}, false, err
				}
			}
			if needPersistAlias {
				persistWindowsJournalAliases(key, journalDir, journalEntryID, target.cleanPath, longAlias)
			}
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
			if terminalBlocked {
				state.terminalJournalBlocked = false
			}
			if pinHandle != 0 {
				if state.pinHandle == 0 {
					state.pinHandle = pinHandle
				} else {
					_ = windows.CloseHandle(pinHandle)
				}
			}
			state.pendingRestore = false
			state.deferredByAncestor = false
			if wasInactive {
				state.path = target.cleanPath
				state.normPath = normPath
			}
			recordWindowsSealAliasLocked(key, state, normPath)
			if longNormPath != "" {
				recordWindowsSealAliasLocked(key, state, longNormPath)
			}
			windowsSealMu.Unlock()
			return lease, false, nil

		default:
			// newLocalMode < currentApplied: local desired mode is ParentPin
			// while currentApplied is ReadOnly (either due to a live cross-
			// process ReadOnly peer, a blocking local ReadOnly ancestor, or a
			// pending restore). Never weaken below an active ancestor or peer.
			recordWindowsSealAliasLocked(key, state, normPath)
			if longNormPath != "" {
				recordWindowsSealAliasLocked(key, state, longNormPath)
			}
			blockedByAncestor := hasActiveSealedAncestorLocked(key, state)
			downgradeSDDL := state.parentPinSDDL
			wasReadOnlyDir := state.isDir && currentApplied == windowsSealModeReadOnly
			if wasReadOnlyDir {
				state.reconcilingReadOnly = true
			}
			windowsSealMu.Unlock()
			clearReconciling := func() {
				if !wasReadOnlyDir {
					return
				}
				windowsSealMu.Lock()
				if cur, ok := windowsSealState[key]; ok {
					cur.reconcilingReadOnly = false
				}
				if hasPendingRetryWorkLocked() {
					ensurePendingRestoreRetryRunningLocked()
				}
				windowsSealMu.Unlock()
			}

			if needPersistAlias {
				persistWindowsJournalAliases(key, journalDir, journalEntryID, target.cleanPath, longAlias)
			}

			var pinHandle windows.Handle
			if needPinHandle {
				var pinErr error
				pinHandle, pinErr = openPinnedParentDirHandle(target.cleanPath, target.fileID, target.hasFileID)
				if pinErr != nil {
					clearReconciling()
					return windowsSealLease{}, false, fmt.Errorf("pin parent handle %s: %w", target.cleanPath, pinErr)
				}
			}
			if blockedByAncestor {
				windowsSealMu.Lock()
				stillBlocked := hasActiveSealedAncestorLocked(key, state)
				if stillBlocked {
					state.reconcilingReadOnly = false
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
					if wasInactive {
						state.path = target.cleanPath
						state.normPath = normPath
					}
					if hasPendingRetryWorkLocked() {
						ensurePendingRestoreRetryRunningLocked()
					}
					windowsSealMu.Unlock()
					return lease, false, nil
				}
				windowsSealMu.Unlock()
			}
			if downgradeSDDL == "" {
				clearReconciling()
				if pinHandle != 0 {
					_ = windows.CloseHandle(pinHandle)
				}
				return windowsSealLease{}, false, fmt.Errorf("missing precomputed parent-pin SDDL for %s", target.cleanPath)
			}

			appliedMode := windowsSealModeParentPin
			if hasJournal {
				effMode, uErr := openWindowsACLJournalStore(journalDir).updateOwnerMode(
					journalEntryID,
					journalOwner,
					windowsSealModeParentPin,
					windowsProcessLivenessFn,
					func(_ windowsSealMode, _ string) (bool, error) {
						if err := restoreWindowsDACLWithRetry(target.handle, target.cleanPath, downgradeSDDL, true); err != nil {
							return false, err
						}
						return true, nil
					},
				)
				if uErr != nil {
					if isTerminalWindowsJournalError(uErr) {
						slog.Default().Warn(
							"process.sandbox.windows_journal_terminal_error_retry_stopped",
							"op", "acquire_downgrade",
							"path", target.cleanPath,
							"entry_id", journalEntryID,
							"error", uErr,
						)
						windowsSealMu.Lock()
						if cur, ok := windowsSealState[key]; ok {
							cur.reconcilingReadOnly = false
							cur.terminalJournalBlocked = true
							cur.awaitingPeerAncestor = false
							cur.pendingRestore = false
						}
						windowsSealMu.Unlock()
					} else {
						clearReconciling()
					}
					if pinHandle != 0 {
						_ = windows.CloseHandle(pinHandle)
					}
					return windowsSealLease{}, false, uErr
				}
				appliedMode = effMode
			} else if err := restoreWindowsDACLWithRetry(target.handle, target.cleanPath, downgradeSDDL, true); err != nil {
				clearReconciling()
				if pinHandle != 0 {
					_ = windows.CloseHandle(pinHandle)
				}
				return windowsSealLease{}, false, err
			}

			windowsSealMu.Lock()
			state.reconcilingReadOnly = false
			state.terminalJournalBlocked = false
			state.addRef(mode)
			if pinHandle != 0 {
				if state.pinHandle == 0 {
					state.pinHandle = pinHandle
				} else {
					_ = windows.CloseHandle(pinHandle)
				}
			}
			state.appliedMode = appliedMode
			state.journalOwner = state.journalOwner.withMode(windowsSealModeParentPin)
			state.pendingRestore = false
			state.deferredByAncestor = false
			if appliedMode == windowsSealModeReadOnly {
				newlyWatched := !state.awaitingPeerAncestor
				state.awaitingPeerAncestor = true
				if newlyWatched {
					schedulePendingRestoreRetryLocked()
				} else {
					ensurePendingRestoreRetryRunningLocked()
				}
			} else {
				state.awaitingPeerAncestor = false
			}
			if wasInactive {
				state.path = target.cleanPath
				state.normPath = normPath
			}
			clearedNormPaths := collectNormalizedAncestorPathsLocked(state)
			windowsSealMu.Unlock()
			releaseSlot()
			if wasReadOnlyDir && appliedMode == windowsSealModeParentPin {
				if childErr := releaseDeferredChildren(windowsClearedAncestorFilter{
					excludeKey: key,
					normPaths:  clearedNormPaths,
				}); childErr != nil {
					if rbErr := releaseWindowsSealKey(key, target.cleanPath, mode); rbErr != nil {
						return windowsSealLease{}, false, errors.Join(childErr, rbErr)
					}
					return windowsSealLease{}, false, childErr
				}
			}
			return lease, false, nil
		}
	}
	windowsSealMu.Unlock()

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

	aliases := map[string]struct{}{normPath: {}}
	var extraAliases []string
	if longNormPath != "" {
		aliases[longNormPath] = struct{}{}
		extraAliases = append(extraAliases, longAlias)
	}

	// Execute journal read -> baseline capture (if new) -> owner registration ->
	// effective cross-process mode calculation -> atomic state publication ->
	// SetSecurityInfo apply -> rollback-on-error strictly INSIDE the file-free
	// per-object cross-process mutex so no stale mode can ever be applied!
	var (
		publishedState *windowsSealedState
		appliedAsRODir bool
		deferredReconc bool
	)
	_, err = acquireWindowsACLJournalAndApply(
		target.handle,
		target.cleanPath,
		normPath,
		extraAliases,
		target.isDir,
		target.fileID,
		target.hasFileID,
		mode,
		func(effectiveMode windowsSealMode, snap windowsDACLSnapshot, dir, entryID string, owner windowsACLLeaseJournalOwner) error {
			state := &windowsSealedState{
				origSDDL:       snap.origSDDL,
				wasProtected:   snap.wasProtected,
				readOnlySDDL:   snap.readOnlySDDL,
				parentPinSDDL:  snap.parentPinSDDL,
				isDir:          target.isDir,
				fileID:         target.fileID,
				hasFileID:      target.hasFileID,
				path:           target.cleanPath,
				normPath:       normPath,
				aliases:        aliases,
				pinHandle:      pinHandle,
				journalDir:     dir,
				journalEntryID: entryID,
				journalOwner:   owner,
			}
			state.addRef(mode)

			applyMode := effectiveMode
			if mode > applyMode {
				applyMode = mode
			}
			deferredByAncestor := false
			peerReadOnlyActive := mode == windowsSealModeParentPin && effectiveMode == windowsSealModeReadOnly

			windowsSealMu.Lock()
			if mode == windowsSealModeParentPin && hasActiveSealedAncestorLocked(key, state) {
				applyMode = windowsSealModeReadOnly
				deferredByAncestor = true
			}
			state.appliedMode = applyMode
			state.deferredByAncestor = deferredByAncestor
			state.awaitingPeerAncestor = peerReadOnlyActive
			windowsSealState[key] = state
			for alias := range aliases {
				windowsSealPathToKey[alias] = key
			}
			if peerReadOnlyActive {
				schedulePendingRestoreRetryLocked()
			}
			windowsSealMu.Unlock()

			sddlToApply := snap.readOnlySDDL
			if applyMode == windowsSealModeParentPin {
				sddlToApply = snap.parentPinSDDL
			}
			if applyErr := applyWindowsSDDLToHandleFn(target.handle, sddlToApply, windows.PROTECTED_DACL_SECURITY_INFORMATION); applyErr != nil {
				appliedAsRODir = target.isDir && applyMode == windowsSealModeReadOnly
				windowsSealMu.Lock()
				state.closePinHandle()
				pinHandle = 0
				deleteWindowsSealEntryLocked(key, state)
				windowsSealMu.Unlock()
				return applyErr
			}

			publishedState = state
			// If a blocking local ReadOnly ancestor released while we applied
			// the deferred ReadOnly DACL, reconcile immediately inside the lock
			// (unless a cross-process peer still holds ReadOnly).
			if deferredByAncestor && effectiveMode == windowsSealModeParentPin {
				windowsSealMu.Lock()
				stillBlocked := hasActiveSealedAncestorLocked(key, state)
				windowsSealMu.Unlock()
				if !stillBlocked {
					if reconcileErr := restoreWindowsDACLWithRetry(target.handle, target.cleanPath, snap.parentPinSDDL, true); reconcileErr != nil {
						deferredReconc = true
						windowsSealMu.Lock()
						state.pendingRestore = true
						state.deferredByAncestor = false
						schedulePendingRestoreRetryLocked()
						windowsSealMu.Unlock()
						return fmt.Errorf("reconcile parent-pin %s: %w", target.cleanPath, reconcileErr)
					}
					windowsSealMu.Lock()
					state.appliedMode = windowsSealModeParentPin
					state.deferredByAncestor = false
					state.pendingRestore = false
					windowsSealMu.Unlock()
				}
			}
			return nil
		},
	)
	if err != nil {
		clearedNormPaths := []string{normPath}
		if longNormPath != "" && longNormPath != normPath {
			clearedNormPaths = append(clearedNormPaths, longNormPath)
		}
		if publishedState != nil && deferredReconc {
			releaseSlot()
			rbErr := releaseWindowsSealKey(key, target.cleanPath, mode)
			var childErr error
			if target.isDir {
				childErr = releaseDeferredChildren(windowsClearedAncestorFilter{
					excludeKey: key,
					normPaths:  clearedNormPaths,
				})
			}
			return windowsSealLease{}, false, errors.Join(err, rbErr, childErr)
		}
		closePinOnErr()
		releaseSlot()
		var childErr error
		if appliedAsRODir {
			childErr = releaseDeferredChildren(windowsClearedAncestorFilter{
				excludeKey: key,
				normPaths:  clearedNormPaths,
			})
		}
		return windowsSealLease{}, false, errors.Join(err, childErr)
	}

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
