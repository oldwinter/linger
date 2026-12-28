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

// RetryPendingUnlocks retries DACL restoration, peer-watched ancestor
// reconciliation, and pending journal operations for any Windows seals whose
// final unlock, downgrade, or journal persistence failed transiently or whose
// blocking ancestor (local or cross-process peer) has since unlocked. It
// executes Win32 I/O and retry backoffs outside windowsSealMu (serialized per
// key) shallowest-first and returns any remaining errors.
func RetryPendingUnlocks() error {
	var errs []error
	if peerErr := reconcilePeerWatchedAncestors(); peerErr != nil {
		errs = append(errs, peerErr)
	}
	if opErr := drainPendingJournalOps(); opErr != nil {
		errs = append(errs, opErr)
	}
	if unlockErr := drainReadyUnlocks(nil); unlockErr != nil {
		errs = append(errs, unlockErr)
	}
	return errors.Join(errs...)
}

type windowsClearedAncestorFilter struct {
	excludeKey windowsSealKey
	normPaths  []string
}

func collectNormalizedAncestorPathsLocked(state *windowsSealedState) []string {
	if state == nil {
		return nil
	}
	seen := make(map[string]struct{}, 1+len(state.aliases))
	out := make([]string, 0, 1+len(state.aliases))
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		if _, dup := seen[p]; dup {
			return
		}
		seen[p] = struct{}{}
		out = append(out, p)
	}
	add(state.normPath)
	for alias := range state.aliases {
		add(alias)
	}
	sort.Strings(out)
	return out
}

func matchesAnyClearedAncestorLocked(cleared []string, child *windowsSealedState) bool {
	for _, ancNorm := range cleared {
		if ancestorMatchesChildLocked(ancNorm, child) {
			return true
		}
	}
	return false
}

// releaseDeferredChildren synchronously wakes ONLY deferred descendant keys
// strictly distinct from filter.excludeKey whose path/aliases lie under the
// cleared ancestor's canonical path or recorded aliases. It NEVER drains
// unrelated pending restores or synchronously executes pending journal ops.
func releaseDeferredChildren(filter windowsClearedAncestorFilter) error {
	return drainReadyUnlocks(&filter)
}

func drainReadyUnlocks(filter *windowsClearedAncestorFilter) error {
	var errs []error
	type readyEntry struct {
		key       windowsSealKey
		path      string
		normPath  string
		normPaths []string
		depth     int
	}
	// Track keys excluded by caller or failed during this pass so a failing
	// key is NEVER re-entered synchronously; it stays queued for the bounded
	// asynchronous retry worker.
	failedKeys := make(map[windowsSealKey]struct{})
	var clearedAncestors []string
	if filter != nil {
		failedKeys[filter.excludeKey] = struct{}{}
		clearedAncestors = append(clearedAncestors, filter.normPaths...)
	}
	for {
		windowsSealMu.Lock()
		var ready []readyEntry
		for key, state := range windowsSealState {
			if _, failed := failedKeys[key]; failed {
				continue
			}
			if state.awaitingPeerAncestor || state.reconcilingReadOnly {
				continue
			}
			if state.desiredMode() == state.effectiveAppliedMode() {
				continue
			}
			if filter != nil {
				// Strictly drain ONLY deferred children matching the cleared
				// ancestor (or an already-unblocked descendant directory in
				// the same cleared subtree); never drain unrelated pending keys.
				if !state.deferredByAncestor || !matchesAnyClearedAncestorLocked(clearedAncestors, state) {
					continue
				}
			} else if !state.pendingRestore && !state.deferredByAncestor {
				continue
			}
			if hasActiveSealedAncestorLocked(key, state) {
				continue
			}
			ready = append(ready, readyEntry{
				key:       key,
				path:      state.path,
				normPath:  state.normPath,
				normPaths: collectNormalizedAncestorPathsLocked(state),
				depth:     windowsPathDepth(state.normPath),
			})
		}
		windowsSealMu.Unlock()
		if len(ready) == 0 {
			break
		}
		sort.Slice(ready, func(i, j int) bool {
			if ready[i].depth != ready[j].depth {
				return ready[i].depth < ready[j].depth
			}
			if len(ready[i].path) != len(ready[j].path) {
				return len(ready[i].path) < len(ready[j].path)
			}
			if ready[i].path != ready[j].path {
				return ready[i].path < ready[j].path
			}
			if ready[i].normPath != ready[j].normPath {
				return ready[i].normPath < ready[j].normPath
			}
			return compareWindowsSealKeys(ready[i].key, ready[j].key) < 0
		})
		progressed := false
		for _, entry := range ready {
			unblocked, err := releaseReadyKey(entry.key, entry.path)
			if err != nil {
				failedKeys[entry.key] = struct{}{}
				errs = append(errs, fmt.Errorf("unlock %s: %w", entry.path, err))
				continue
			}
			if unblocked {
				progressed = true
				if filter != nil && len(entry.normPaths) > 0 {
					clearedAncestors = append(clearedAncestors, entry.normPaths...)
				}
			}
		}
		if !progressed {
			break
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
	if wasReadOnlyDir {
		// Hold ancestor-blocking across the unlocked I/O transition so no
		// concurrent child ParentPin can observe an unlocked gap before disk
		// restore or awaitingPeerAncestor publication completes.
		state.reconcilingReadOnly = true
	}
	isDir := state.isDir
	fileID := state.fileID
	hasFileID := state.hasFileID
	journalDir := state.journalDir
	journalEntryID := state.journalEntryID
	journalOwner := state.journalOwner
	aliases := snapshotAliasesLocked(state)
	clearedNormPaths := collectNormalizedAncestorPathsLocked(state)
	windowsSealMu.Unlock()

	unblocked, trErr := finishTransitionWithSlot(
		key, releaseSlot, restorePath, aliases, desired, wasReadOnlyDir, isDir,
		targetSDDL, targetProtected, fileID, hasFileID,
		journalDir, journalEntryID, journalOwner,
	)
	if unblocked {
		if childErr := releaseDeferredChildren(windowsClearedAncestorFilter{
			excludeKey: key,
			normPaths:  clearedNormPaths,
		}); childErr != nil {
			return errors.Join(trErr, childErr)
		}
	}
	return trErr
}

func releaseReadyKey(key windowsSealKey, targetPath string) (bool, error) {
	releaseSlot := acquireWindowsSealKeySlot(key)
	defer releaseSlot()

	windowsSealMu.Lock()
	state, ok := windowsSealState[key]
	if !ok {
		windowsSealMu.Unlock()
		return false, nil
	}
	desired := state.desiredMode()
	currentApplied := state.effectiveAppliedMode()
	if state.reconcilingReadOnly || desired == currentApplied || hasActiveSealedAncestorLocked(key, state) ||
		(!state.pendingRestore && !state.deferredByAncestor) {
		windowsSealMu.Unlock()
		return false, nil
	}
	targetSDDL, targetProtected, err := state.transitionTarget(desired)
	if err != nil {
		windowsSealMu.Unlock()
		return false, err
	}
	restorePath := targetPath
	if restorePath == "" {
		restorePath = state.path
	}
	wasReadOnlyDir := state.isDir && currentApplied == windowsSealModeReadOnly
	if wasReadOnlyDir {
		state.reconcilingReadOnly = true
	}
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
) (bool, error) {
	defer releaseSlot()

	var outcome windowsTransitionOutcome
	appliedModeOverride := desired
	keepPeerAncestorWatch := false
	markPeerAncestorWatch := false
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
			keepPeerAncestorWatch = wasReadOnlyDir && remainingMode == windowsSealModeReadOnly
			outcome = windowsTransitionOutcome{
				action:          windowsTransitionDeleteEntry,
				triggerDeferred: wasReadOnlyDir && remainingMode != windowsSealModeReadOnly,
				err:             jErr,
			}
		} else if errors.Is(jErr, errWindowsJournalUnlinkFailed) || errors.Is(jErr, errWindowsJournalWriteFailed) {
			// Journal write or unlink failed: schedule async retry (NEVER
			// synchronously recurse on the same directory via triggerDeferred)
			// and propagate the error immediately.
			outcome = windowsTransitionOutcome{
				action:          windowsTransitionScheduleRetry,
				triggerDeferred: false,
				err:             jErr,
			}
		} else if jErr != nil && outcome.action == windowsTransitionKeepApplied {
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
			// A cross-process peer still holds ReadOnly while we retain a local
			// ParentPin: keep awaitingPeerAncestor independent of local refs or
			// deferred children so ancestor blocking stays enforced and both
			// this directory and any later children wake once the peer clears.
			appliedModeOverride = windowsSealModeReadOnly
			markPeerAncestorWatch = true
			outcome = windowsTransitionOutcome{
				action:          windowsTransitionMarkApplied,
				triggerDeferred: false,
				err:             nil,
			}
		} else if uErr != nil && (outcome.err == nil || errors.Is(uErr, errWindowsJournalWriteFailed) || errors.Is(uErr, errWindowsJournalMissing)) {
			// Retain ancestor blocking and async retry on any downgrade/journal
			// error (including missing journal) until disk/journal converges.
			outcome = windowsTransitionOutcome{
				action:          windowsTransitionScheduleRetry,
				triggerDeferred: false,
				err:             uErr,
			}
		} else {
			outcome.err = uErr
		}

	default:
		gone, err := verifyAndRestoreWindowsDACLWithAliases(restorePath, aliases, targetSDDL, targetProtected, fileID, hasFileID, expectedIsDir, hasFileID)
		outcome = resolveWindowsTransitionOutcome(restorePath, desired, wasReadOnlyDir, gone, err, errors.Is(err, errSealIdentityMismatch))
	}

	if outcome.action == windowsTransitionScheduleRetry {
		outcome.triggerDeferred = false
	}

	windowsSealMu.Lock()
	state, ok := windowsSealState[key]
	if ok {
		state.reconcilingReadOnly = false
		switch outcome.action {
		case windowsTransitionDeleteEntry:
			if keepPeerAncestorWatch && (state.refCount > 0 || hasLocalDeferredDescendantLocked(key, state)) {
				if state.parentPinRefs == 0 {
					state.closePinHandle()
				}
				newlyQueued := !state.awaitingPeerAncestor
				state.awaitingPeerAncestor = true
				state.appliedMode = windowsSealModeReadOnly
				// Our own release committed cleanly; this entry is purely a
				// peer-watch (pendingRestore stays false so peer-watch cleanup
				// stays orthogonal from uncommitted local restore retries).
				state.pendingRestore = false
				state.deferredByAncestor = false
				if newlyQueued {
					schedulePendingRestoreRetryLocked()
				} else {
					ensurePendingRestoreRetryRunningLocked()
				}
			} else {
				state.closePinHandle()
				deleteWindowsSealEntryLocked(key, state)
			}
		case windowsTransitionMarkApplied:
			newlyWatched := markPeerAncestorWatch && !state.awaitingPeerAncestor
			state.appliedMode = appliedModeOverride
			if desired != windowsSealModeNone {
				state.journalOwner = state.journalOwner.withMode(desired)
			}
			state.awaitingPeerAncestor = markPeerAncestorWatch
			state.pendingRestore = false
			state.deferredByAncestor = false
			if markPeerAncestorWatch {
				if newlyWatched {
					schedulePendingRestoreRetryLocked()
				} else {
					ensurePendingRestoreRetryRunningLocked()
				}
			}
		case windowsTransitionKeepApplied:
			state.pendingRestore = false
			state.deferredByAncestor = false
			if hasPendingRetryWorkLocked() {
				ensurePendingRestoreRetryRunningLocked()
			}
		case windowsTransitionScheduleRetry:
			// Clear peer-watch on a failed local restore/downgrade so
			// reconcilePeerWatchedAncestors can NEVER delete this uncommitted
			// pendingRestore entry before it commits cleanly.
			newlyQueued := !state.pendingRestore
			state.awaitingPeerAncestor = false
			state.pendingRestore = true
			state.deferredByAncestor = false
			state.path = restorePath
			if newlyQueued {
				schedulePendingRestoreRetryLocked()
			} else {
				ensurePendingRestoreRetryRunningLocked()
			}
		}
	}
	windowsSealMu.Unlock()

	// Release this key's slot before callers drain deferred descendants so no
	// goroutine ever holds more than one key slot at once.
	releaseSlot()

	return outcome.triggerDeferred, outcome.err
}

func hasLocalDeferredDescendantLocked(ancKey windowsSealKey, anc *windowsSealedState) bool {
	if anc == nil || !anc.isDir {
		return false
	}
	for childKey, child := range windowsSealState {
		if childKey == ancKey || child.awaitingPeerAncestor {
			continue
		}
		if !child.deferredByAncestor && child.desiredMode() == child.effectiveAppliedMode() {
			continue
		}
		if ancestorMatchesChildLocked(anc.normPath, child) {
			return true
		}
		for ancAlias := range anc.aliases {
			if ancestorMatchesChildLocked(ancAlias, child) {
				return true
			}
		}
	}
	return false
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
	return handleStaleAliasUnlock(key, normPath, false)
}

func handleIdentityMismatch(key windowsSealKey, normPath string) error {
	return handleStaleAliasUnlock(key, normPath, true)
}

// handleStaleAliasUnlock releases one ReadOnly ref when normPath is missing or
// identity-mismatched. Before abandoning the entry on final release or
// downgrade, it checks ALL remaining recorded aliases by verified non-reparse
// handle + exact NTFS File-ID via finishTransitionWithSlot so a surviving hard
// link is always restored cleanly without touching any replacement object.
func handleStaleAliasUnlock(key windowsSealKey, normPath string, isMismatch bool) error {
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
	clearedNormPaths := collectNormalizedAncestorPathsLocked(state)
	state.releaseRef(windowsSealModeReadOnly)
	delete(state.aliases, normPath)
	delete(windowsSealPathToKey, normPath)

	desired := state.desiredMode()
	currentApplied := state.effectiveAppliedMode()
	if desired == currentApplied {
		windowsSealMu.Unlock()
		if isMismatch {
			return errSealIdentityMismatch
		}
		return nil
	}

	remainingAliases := snapshotAliasesLocked(state)
	if len(remainingAliases) > 0 && state.hasFileID {
		if hasActiveSealedAncestorLocked(key, state) {
			state.deferredByAncestor = true
			state.pendingRestore = false
			state.path = remainingAliases[0]
			state.normPath = normalizeWindowsSealPath(remainingAliases[0])
			windowsSealMu.Unlock()
			if isMismatch {
				return errSealIdentityMismatch
			}
			return nil
		}
		targetSDDL, targetProtected, err := state.transitionTarget(desired)
		if err != nil {
			windowsSealMu.Unlock()
			return err
		}
		if wasReadOnlyDir {
			state.reconcilingReadOnly = true
		}
		isDir := state.isDir
		fileID := state.fileID
		hasFileID := state.hasFileID
		journalDir := state.journalDir
		journalEntryID := state.journalEntryID
		journalOwner := state.journalOwner
		windowsSealMu.Unlock()

		unblocked, trErr := finishTransitionWithSlot(
			key, releaseSlot, remainingAliases[0], remainingAliases, desired, wasReadOnlyDir, isDir,
			targetSDDL, targetProtected, fileID, hasFileID,
			journalDir, journalEntryID, journalOwner,
		)
		if unblocked {
			if childErr := releaseDeferredChildren(windowsClearedAncestorFilter{
				excludeKey: key,
				normPaths:  clearedNormPaths,
			}); childErr != nil {
				trErr = errors.Join(trErr, childErr)
			}
		}
		if isMismatch && trErr == nil {
			return nil
		}
		if isMismatch && !errors.Is(trErr, errSealIdentityMismatch) {
			return errors.Join(errSealIdentityMismatch, trErr)
		}
		return trErr
	}

	if state.refCount > 0 {
		windowsSealMu.Unlock()
		if isMismatch {
			return errSealIdentityMismatch
		}
		return fmt.Errorf("downgrade %s to %s failed: target missing: %w", normPath, desired, os.ErrNotExist)
	}
	journalDir, journalEntryID, journalOwner := state.journalDir, state.journalEntryID, state.journalOwner
	state.closePinHandle()
	deleteWindowsSealEntryLocked(key, state)
	windowsSealMu.Unlock()

	var rmErr error
	if strings.TrimSpace(journalDir) != "" && strings.TrimSpace(journalEntryID) != "" {
		_, rmErr = openWindowsACLJournalStore(journalDir).removeOwnerOnly(journalEntryID, journalOwner, windowsProcessLivenessFn)
		if rmErr != nil {
			enqueuePendingJournalOp(windowsPendingJournalOp{
				kind:       windowsPendingJournalOpRemoveOwner,
				key:        key,
				journalDir: journalDir,
				entryID:    journalEntryID,
				owner:      journalOwner,
			})
		}
	}
	releaseSlot()

	var childErr error
	if wasReadOnlyDir {
		childErr = releaseDeferredChildren(windowsClearedAncestorFilter{
			excludeKey: key,
			normPaths:  clearedNormPaths,
		})
	}
	if isMismatch {
		return errors.Join(errSealIdentityMismatch, rmErr, childErr)
	}
	return errors.Join(rmErr, childErr)
}

// verifyAndRestoreWindowsDACLWithAliases checks EVERY recorded alias by
// non-reparse handle + exact NTFS File-ID BEFORE failing on a stale or replaced
// primary alias, ensuring a surviving hard link is still restored cleanly
// without touching any replacement object at the stale alias.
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
	candidates := make([]string, 0, 1+len(aliases))
	seen := make(map[string]struct{}, 1+len(aliases))
	addCand := func(p string) {
		if strings.TrimSpace(p) == "" {
			return
		}
		norm := normalizeWindowsSealPath(p)
		if _, dup := seen[norm]; dup {
			return
		}
		seen[norm] = struct{}{}
		candidates = append(candidates, p)
	}
	addCand(primaryPath)
	if checkID {
		for _, alias := range aliases {
			addCand(alias)
		}
	}

	var (
		firstMismatchErr  error
		firstTransientErr error
	)
	for _, cand := range candidates {
		candGone, candErr := verifyAndRestoreWindowsDACL(cand, origSDDL, wasProtected, expectedID, checkID, expectedIsDir, checkIsDir)
		if !candGone && candErr == nil {
			return false, nil
		}
		if candGone {
			continue
		}
		if errors.Is(candErr, errSealIdentityMismatch) ||
			errors.Is(candErr, errUnsafeTargetReparsePoint) ||
			errors.Is(candErr, errUnsafeAncestorReparsePoint) {
			if firstMismatchErr == nil {
				firstMismatchErr = candErr
			}
			continue
		}
		if firstTransientErr == nil {
			firstTransientErr = candErr
		}
	}
	if firstTransientErr != nil {
		return false, firstTransientErr
	}
	if firstMismatchErr != nil {
		return false, firstMismatchErr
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
