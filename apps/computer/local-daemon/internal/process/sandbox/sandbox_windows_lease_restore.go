//go:build windows

package sandbox

import (
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"time"

	"golang.org/x/sys/windows"
)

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

func snapshotAliasesLocked(state *windowsSealedState) []string {
	if state == nil || len(state.aliases) == 0 {
		return nil
	}
	out := make([]string, 0, len(state.aliases))
	for alias := range state.aliases {
		out = append(out, alias)
	}
	sort.Strings(out)
	return out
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
		if targetPath != "" {
			state.path = targetPath
			state.normPath = normalizeWindowsSealPath(targetPath)
			recordWindowsSealAliasLocked(key, state, state.normPath)
		}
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
	journalDir := state.journalDir
	journalEntryID := state.journalEntryID
	journalOwner := state.journalOwner
	aliases := snapshotAliasesLocked(state)
	windowsSealMu.Unlock()

	return finishTransitionWithSlot(
		key, releaseSlot, restorePath, aliases, desired, wasReadOnlyDir, isDir,
		targetSDDL, targetProtected, fileID, hasFileID,
		journalDir, journalEntryID, journalOwner,
	)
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
	journalDir := state.journalDir
	journalEntryID := state.journalEntryID
	journalOwner := state.journalOwner
	aliases := snapshotAliasesLocked(state)
	windowsSealMu.Unlock()

	return finishTransitionWithSlot(
		key, releaseSlot, restorePath, aliases, desired, wasReadOnlyDir, isDir,
		targetSDDL, targetProtected, fileID, hasFileID,
		journalDir, journalEntryID, journalOwner,
	)
}

func finishTransitionWithSlot(
	key windowsSealKey,
	releaseSlot func(),
	restorePath string,
	aliases []string,
	desired windowsSealMode,
	wasReadOnlyDir bool,
	expectedIsDir bool,
	targetSDDL string,
	targetProtected bool,
	fileID windowsFileIdentity,
	hasFileID bool,
	journalDir string,
	journalEntryID string,
	journalOwner windowsACLLeaseJournalOwner,
) error {
	defer releaseSlot()

	var outcome windowsTransitionOutcome
	appliedModeOverride := desired
	hasJournal := strings.TrimSpace(journalDir) != "" && strings.TrimSpace(journalEntryID) != ""

	switch {
	case desired == windowsSealModeNone && hasJournal:
		otherRemain, remainingMode, jErr := openWindowsACLJournalStore(journalDir).releaseOwnerAndRestore(
			journalEntryID,
			journalOwner,
			targetSDDL,
			targetProtected,
			windowsProcessLivenessFn,
			func(parentPinSDDL string) error {
				gone, err := verifyAndRestoreWindowsDACLWithAliases(restorePath, aliases, parentPinSDDL, true, fileID, hasFileID, expectedIsDir, hasFileID)
				if gone {
					return nil
				}
				return err
			},
			func(origSDDL string, origProtected bool) (bool, error) {
				gone, err := verifyAndRestoreWindowsDACLWithAliases(restorePath, aliases, origSDDL, origProtected, fileID, hasFileID, expectedIsDir, hasFileID)
				outcome = resolveWindowsTransitionOutcome(restorePath, desired, wasReadOnlyDir, gone, err, errors.Is(err, errSealIdentityMismatch))
				return outcome.removeJournal, outcome.err
			},
		)
		if otherRemain {
			outcome = windowsTransitionOutcome{
				action:          windowsTransitionDeleteEntry,
				triggerDeferred: wasReadOnlyDir && remainingMode != windowsSealModeReadOnly,
				err:             jErr,
			}
		} else if jErr != nil && outcome.action == windowsTransitionKeepApplied {
			// Journal lock/read/downgrade failure before restoreIfLastFn ran: retry later.
			outcome = windowsTransitionOutcome{
				action: windowsTransitionScheduleRetry,
				err:    jErr,
			}
		} else {
			outcome.err = jErr
		}

	case desired == windowsSealModeParentPin && hasJournal:
		effMode, uErr := openWindowsACLJournalStore(journalDir).updateOwnerMode(
			journalEntryID,
			journalOwner,
			windowsSealModeParentPin,
			windowsProcessLivenessFn,
			func(_ windowsSealMode, _ string) (bool, error) {
				gone, err := verifyAndRestoreWindowsDACLWithAliases(restorePath, aliases, targetSDDL, targetProtected, fileID, hasFileID, expectedIsDir, hasFileID)
				outcome = resolveWindowsTransitionOutcome(restorePath, desired, wasReadOnlyDir, gone, err, errors.Is(err, errSealIdentityMismatch))
				return outcome.action == windowsTransitionMarkApplied, outcome.err
			},
		)
		if uErr == nil && effMode == windowsSealModeReadOnly {
			// Another live/unknown peer process still holds ReadOnly: keep
			// ReadOnly on disk without weakening peer enforcement.
			appliedModeOverride = windowsSealModeReadOnly
			outcome = windowsTransitionOutcome{
				action:          windowsTransitionMarkApplied,
				triggerDeferred: false,
				err:             nil,
			}
		} else if uErr != nil && outcome.err == nil {
			outcome = windowsTransitionOutcome{
				action: windowsTransitionScheduleRetry,
				err:    uErr,
			}
		} else {
			outcome.err = uErr
		}

	default:
		gone, err := verifyAndRestoreWindowsDACLWithAliases(restorePath, aliases, targetSDDL, targetProtected, fileID, hasFileID, expectedIsDir, hasFileID)
		outcome = resolveWindowsTransitionOutcome(restorePath, desired, wasReadOnlyDir, gone, err, errors.Is(err, errSealIdentityMismatch))
	}

	windowsSealMu.Lock()
	state, ok := windowsSealState[key]
	if ok {
		switch outcome.action {
		case windowsTransitionDeleteEntry:
			state.closePinHandle()
			deleteWindowsSealEntryLocked(key, state)
		case windowsTransitionMarkApplied:
			state.appliedMode = appliedModeOverride
			if desired != windowsSealModeNone {
				state.journalOwner = state.journalOwner.withMode(desired)
			}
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
	journalDir, journalEntryID, journalOwner := state.journalDir, state.journalEntryID, state.journalOwner
	state.closePinHandle()
	deleteWindowsSealEntryLocked(key, state)
	windowsSealMu.Unlock()

	var rmErr error
	if strings.TrimSpace(journalDir) != "" && strings.TrimSpace(journalEntryID) != "" {
		_, rmErr = openWindowsACLJournalStore(journalDir).removeOwnerOnly(journalEntryID, journalOwner, windowsProcessLivenessFn)
	}
	releaseSlot()

	if wasReadOnlyDir {
		return errors.Join(rmErr, releaseDeferredChildren())
	}
	return rmErr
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
		delete(state.aliases, normPath)
		delete(windowsSealPathToKey, normPath)
		windowsSealMu.Unlock()
		return errSealIdentityMismatch
	}
	journalDir, journalEntryID, journalOwner := state.journalDir, state.journalEntryID, state.journalOwner
	state.closePinHandle()
	deleteWindowsSealEntryLocked(key, state)
	windowsSealMu.Unlock()

	var rmErr error
	if strings.TrimSpace(journalDir) != "" && strings.TrimSpace(journalEntryID) != "" {
		_, rmErr = openWindowsACLJournalStore(journalDir).removeOwnerOnly(journalEntryID, journalOwner, windowsProcessLivenessFn)
	}
	releaseSlot()

	if wasReadOnlyDir {
		return errors.Join(errSealIdentityMismatch, rmErr, releaseDeferredChildren())
	}
	return errors.Join(errSealIdentityMismatch, rmErr)
}

func verifyAndRestoreWindowsDACLWithAliases(
	primaryPath string,
	aliases []string,
	origSDDL string,
	wasProtected bool,
	expectedID windowsFileIdentity,
	checkID bool,
	expectedIsDir bool,
	checkIsDir bool,
) (gone bool, err error) {
	gone, err = verifyAndRestoreWindowsDACL(primaryPath, origSDDL, wasProtected, expectedID, checkID, expectedIsDir, checkIsDir)
	if !gone || !checkID || len(aliases) == 0 {
		return gone, err
	}
	primaryNorm := normalizeWindowsSealPath(primaryPath)
	for _, alias := range aliases {
		if alias == "" || alias == primaryNorm {
			continue
		}
		aliasGone, aliasErr := verifyAndRestoreWindowsDACL(alias, origSDDL, wasProtected, expectedID, checkID, expectedIsDir, checkIsDir)
		if !aliasGone {
			return false, aliasErr
		}
	}
	return true, nil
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
	return applyWindowsSDDLToHandleFn(handle, origSDDL, flag)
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
