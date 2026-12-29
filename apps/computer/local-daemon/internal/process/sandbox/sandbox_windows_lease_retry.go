//go:build windows

package sandbox

import (
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"time"
)

type windowsPendingJournalOpKind uint8

const (
	windowsPendingJournalOpSyncAliases windowsPendingJournalOpKind = iota + 1
	windowsPendingJournalOpRemoveOwner
	windowsPendingJournalOpRollbackAcquire
	windowsPendingJournalOpSyncOwnerMode
)

type windowsPendingJournalOpKey struct {
	journalDir string
	entryID    string
	kind       windowsPendingJournalOpKind
}

type windowsPendingJournalOp struct {
	seq           uint64
	kind          windowsPendingJournalOpKind
	key           windowsSealKey
	journalDir    string
	entryID       string
	owner         windowsACLLeaseJournalOwner
	aliases       []string
	canonicalPath string
	origSDDL      string
	origProtected bool
	fileID        windowsFileIdentity
	hasFileID     bool
	isDir         bool
}

var (
	windowsPendingRetryWake         chan struct{}
	windowsPendingRetryResetBackoff bool
	windowsPendingJournalOps        = make(map[windowsPendingJournalOpKey]windowsPendingJournalOp)
	windowsPendingJournalSeq        uint64

	// Test seams; never mutated in production.
	retryPendingUnlocksFn     func() error
	windowsPendingRetryWarnFn = func(err error) {
		slog.Default().Warn("process.sandbox.windows_pending_unlock_retry_failed", "error", err)
	}
	windowsJournalAliasWarnFn = func(entryID string, err error) {
		slog.Default().Warn("process.sandbox.windows_journal_alias_sync_failed", "entry_id", entryID, "error", err)
	}
)

func compareWindowsSealKeys(a, b windowsSealKey) int {
	if a.hasFileID != b.hasFileID {
		if a.hasFileID {
			return -1
		}
		return 1
	}
	if a.fileID.volumeSerial != b.fileID.volumeSerial {
		if a.fileID.volumeSerial < b.fileID.volumeSerial {
			return -1
		}
		return 1
	}
	if a.fileID.fileIndexHigh != b.fileID.fileIndexHigh {
		if a.fileID.fileIndexHigh < b.fileID.fileIndexHigh {
			return -1
		}
		return 1
	}
	if a.fileID.fileIndexLow != b.fileID.fileIndexLow {
		if a.fileID.fileIndexLow < b.fileID.fileIndexLow {
			return -1
		}
		return 1
	}
	return strings.Compare(a.fallbackPath, b.fallbackPath)
}

func isTerminalWindowsSealTargetError(err error) bool {
	return errors.Is(err, errSealIdentityMismatch) ||
		errors.Is(err, errUnsafeTargetReparsePoint) ||
		errors.Is(err, errUnsafeAncestorReparsePoint) ||
		isWindowsNotFoundError(err)
}

func enqueuePendingJournalOp(op windowsPendingJournalOp) {
	if strings.TrimSpace(op.journalDir) == "" || strings.TrimSpace(op.entryID) == "" || op.kind == 0 {
		return
	}
	opKey := windowsPendingJournalOpKey{
		journalDir: normalizeWindowsSealPath(op.journalDir),
		entryID:    op.entryID,
		kind:       op.kind,
	}
	windowsSealMu.Lock()
	windowsPendingJournalSeq++
	op.seq = windowsPendingJournalSeq
	existing, existed := windowsPendingJournalOps[opKey]
	newlyQueued := !existed
	if existed && op.kind == windowsPendingJournalOpSyncAliases {
		merged, aliasErr := mergeWindowsJournalAliasesChecked(existing.aliases, "", op.aliases...)
		if aliasErr != nil {
			// Terminal alias cap overflow: drop the non-retryable sync op from
			// the queue and warn outside windowsSealMu instead of silently
			// discarding aliases or spinning forever.
			delete(windowsPendingJournalOps, opKey)
			windowsSealMu.Unlock()
			windowsJournalAliasWarnFn(op.entryID, aliasErr)
			return
		}
		if len(merged) > len(existing.aliases) {
			newlyQueued = true
		}
		op.aliases = merged
	}
	windowsPendingJournalOps[opKey] = op
	if newlyQueued {
		schedulePendingRestoreRetryLocked()
	} else {
		ensurePendingRestoreRetryRunningLocked()
	}
	windowsSealMu.Unlock()
}

func persistWindowsJournalAliases(key windowsSealKey, journalDir, journalEntryID string, rawAliases ...string) {
	if strings.TrimSpace(journalDir) == "" || strings.TrimSpace(journalEntryID) == "" {
		return
	}
	aliases, aliasErr := mergeWindowsJournalAliasesChecked(nil, "", rawAliases...)
	if aliasErr != nil {
		windowsJournalAliasWarnFn(journalEntryID, aliasErr)
		return
	}
	if len(aliases) == 0 {
		return
	}
	if err := openWindowsACLJournalStore(journalDir).recordAliases(journalEntryID, aliases...); err != nil {
		windowsJournalAliasWarnFn(journalEntryID, err)
		// Non-retryable terminal journal or missing-journal errors are logged
		// without spinning an infinite async retry loop.
		if isTerminalWindowsJournalError(err) || errors.Is(err, errWindowsJournalMissing) {
			return
		}
		enqueuePendingJournalOp(windowsPendingJournalOp{
			kind:          windowsPendingJournalOpSyncAliases,
			key:           key,
			journalDir:    journalDir,
			entryID:       journalEntryID,
			canonicalPath: aliases[0],
			aliases:       aliases,
			fileID:        key.fileID,
			hasFileID:     key.hasFileID,
		})
	}
}

func drainPendingJournalOps() error {
	type opRecord struct {
		opKey windowsPendingJournalOpKey
		op    windowsPendingJournalOp
	}
	windowsSealMu.Lock()
	if len(windowsPendingJournalOps) == 0 {
		windowsSealMu.Unlock()
		return nil
	}
	records := make([]opRecord, 0, len(windowsPendingJournalOps))
	for k, v := range windowsPendingJournalOps {
		records = append(records, opRecord{opKey: k, op: v})
	}
	windowsSealMu.Unlock()

	sort.Slice(records, func(i, j int) bool {
		if records[i].opKey.journalDir != records[j].opKey.journalDir {
			return records[i].opKey.journalDir < records[j].opKey.journalDir
		}
		if records[i].opKey.entryID != records[j].opKey.entryID {
			return records[i].opKey.entryID < records[j].opKey.entryID
		}
		return records[i].opKey.kind < records[j].opKey.kind
	})

	var errs []error
	for _, rec := range records {
		if err := executePendingJournalOp(rec.opKey, rec.op); err != nil {
			errs = append(errs, fmt.Errorf("journal op %d (%s): %w", rec.op.kind, rec.op.entryID, err))
		}
	}
	return errors.Join(errs...)
}

func executePendingJournalOp(opKey windowsPendingJournalOpKey, op windowsPendingJournalOp) error {
	releaseSlot := acquireWindowsSealKeySlot(op.key)
	defer releaseSlot()

	clearIfUnchanged := func() {
		windowsSealMu.Lock()
		if cur, ok := windowsPendingJournalOps[opKey]; ok && cur.seq == op.seq {
			delete(windowsPendingJournalOps, opKey)
		}
		windowsSealMu.Unlock()
	}

	store := openWindowsACLJournalStore(op.journalDir)
	switch op.kind {
	case windowsPendingJournalOpSyncAliases:
		err := store.recordAliases(op.entryID, op.aliases...)
		if err == nil {
			clearIfUnchanged()
			return nil
		}
		if errors.Is(err, errWindowsJournalMissing) {
			windowsSealMu.Lock()
			state, active := windowsSealState[op.key]
			stillActive := active && state.refCount > 0
			windowsSealMu.Unlock()
			clearIfUnchanged()
			if !stillActive {
				return nil
			}
			windowsJournalAliasWarnFn(op.entryID, err)
			return err
		}
		if isTerminalWindowsJournalError(err) {
			windowsJournalAliasWarnFn(op.entryID, err)
			clearIfUnchanged()
			return err
		}
		return err

	case windowsPendingJournalOpRemoveOwner:
		windowsSealMu.Lock()
		if state, ok := windowsSealState[op.key]; ok && state.refCount > 0 {
			windowsSealMu.Unlock()
			clearIfUnchanged()
			return nil
		}
		windowsSealMu.Unlock()
		if _, err := store.removeOwnerOnly(op.entryID, op.owner, windowsProcessLivenessFn); err != nil {
			if isTerminalWindowsJournalError(err) {
				markTerminalJournalBlockedOnRetry(op.key, err)
				clearIfUnchanged()
			}
			return err
		}
		clearIfUnchanged()
		return nil

	case windowsPendingJournalOpRollbackAcquire:
		windowsSealMu.Lock()
		if state, ok := windowsSealState[op.key]; ok && state.refCount > 0 {
			windowsSealMu.Unlock()
			clearIfUnchanged()
			return nil
		}
		windowsSealMu.Unlock()
		_, _, err := store.releaseOwnerAndRestore(
			op.entryID,
			op.owner,
			op.origSDDL,
			op.origProtected,
			windowsProcessLivenessFn,
			func(parentPinSDDL string) error {
				gone, dgErr := verifyAndRestoreWindowsDACLWithAliases(
					op.canonicalPath, op.aliases, parentPinSDDL, true, op.fileID, op.hasFileID, op.isDir, op.hasFileID,
				)
				if gone || isTerminalWindowsSealTargetError(dgErr) {
					// Target is terminally absent or replaced: leave its DACL
					// untouched and let releaseOwnerAndRestore clean up our owner.
					return nil
				}
				return dgErr
			},
			func(origSDDL string, origProtected bool) (bool, error) {
				gone, rErr := verifyAndRestoreWindowsDACLWithAliases(
					op.canonicalPath, op.aliases, origSDDL, origProtected, op.fileID, op.hasFileID, op.isDir, op.hasFileID,
				)
				if gone || rErr == nil || isTerminalWindowsSealTargetError(rErr) {
					// Verified terminal completion (restored, gone, or replaced
					// without touching replacement DACL): delete journal and
					// exit the retry queue unless journal unlink itself fails.
					return true, nil
				}
				return false, rErr
			},
		)
		if err != nil {
			if isTerminalWindowsJournalError(err) {
				markTerminalJournalBlockedOnRetry(op.key, err)
				clearIfUnchanged()
			}
			return err
		}
		clearIfUnchanged()
		return nil

	case windowsPendingJournalOpSyncOwnerMode:
		windowsSealMu.Lock()
		state, ok := windowsSealState[op.key]
		if !ok || state.refCount == 0 {
			windowsSealMu.Unlock()
			if _, err := store.removeOwnerOnly(op.entryID, op.owner, windowsProcessLivenessFn); err != nil {
				if isTerminalWindowsJournalError(err) {
					markTerminalJournalBlockedOnRetry(op.key, err)
					clearIfUnchanged()
				}
				return err
			}
			clearIfUnchanged()
			return nil
		}
		desired := state.desiredMode()
		if desired == windowsSealModeReadOnly {
			windowsSealMu.Unlock()
			clearIfUnchanged()
			return nil
		}
		owner := state.journalOwner
		deferred := state.deferredByAncestor || hasActiveSealedAncestorLocked(op.key, state)
		restorePath := state.path
		aliases := snapshotAliasesLocked(state)
		pinSDDL := state.parentPinSDDL
		fileID := state.fileID
		hasFileID := state.hasFileID
		isDir := state.isDir
		windowsSealMu.Unlock()

		var applyFn func(windowsSealMode, string) (bool, error)
		if !deferred && strings.TrimSpace(pinSDDL) != "" {
			applyFn = func(_ windowsSealMode, _ string) (bool, error) {
				gone, rErr := verifyAndRestoreWindowsDACLWithAliases(
					restorePath, aliases, pinSDDL, true, fileID, hasFileID, isDir, hasFileID,
				)
				if gone || isTerminalWindowsSealTargetError(rErr) {
					return true, nil
				}
				if rErr != nil {
					return false, rErr
				}
				return true, nil
			}
		}
		effMode, err := store.updateOwnerMode(op.entryID, owner, desired, windowsProcessLivenessFn, applyFn)
		if err != nil && !errors.Is(err, errWindowsJournalMissing) {
			if isTerminalWindowsJournalError(err) {
				markTerminalJournalBlockedOnRetry(op.key, err)
				clearIfUnchanged()
			}
			return err
		}
		windowsSealMu.Lock()
		if cur, exists := windowsSealState[op.key]; exists && cur.desiredMode() == desired {
			cur.journalOwner = cur.journalOwner.withMode(desired)
			if err == nil && effMode == windowsSealModeReadOnly {
				cur.appliedMode = windowsSealModeReadOnly
				cur.awaitingPeerAncestor = true
				ensurePendingRestoreRetryRunningLocked()
			} else if err == nil && effMode == desired && !deferred {
				cur.appliedMode = desired
				cur.awaitingPeerAncestor = false
			}
		}
		windowsSealMu.Unlock()
		clearIfUnchanged()
		return nil

	default:
		clearIfUnchanged()
		return nil
	}
}

func markTerminalJournalBlockedOnRetry(key windowsSealKey, err error) {
	windowsPendingRetryWarnFn(err)
	windowsSealMu.Lock()
	if cur, exists := windowsSealState[key]; exists {
		cur.terminalJournalBlocked = true
		cur.awaitingPeerAncestor = false
		cur.pendingRestore = false
	}
	windowsSealMu.Unlock()
}

// reconcilePeerWatchedAncestors checks every directory carrying an active
// cross-process ReadOnly peer watch in deterministic sorted order, whether our
// own process dropped to zero local refs while a child ParentPin was deferred
// OR still retains a local ParentPin on the same directory.
func reconcilePeerWatchedAncestors() error {
	type peerWatch struct {
		key      windowsSealKey
		normPath string
		entryID  string
		depth    int
	}
	windowsSealMu.Lock()
	var watches []peerWatch
	for key, state := range windowsSealState {
		if !state.awaitingPeerAncestor {
			continue
		}
		watches = append(watches, peerWatch{
			key:      key,
			normPath: state.normPath,
			entryID:  state.journalEntryID,
			depth:    windowsPathDepth(state.normPath),
		})
	}
	windowsSealMu.Unlock()
	if len(watches) == 0 {
		return nil
	}

	sort.Slice(watches, func(i, j int) bool {
		if watches[i].depth != watches[j].depth {
			return watches[i].depth < watches[j].depth
		}
		if watches[i].normPath != watches[j].normPath {
			return watches[i].normPath < watches[j].normPath
		}
		if watches[i].entryID != watches[j].entryID {
			return watches[i].entryID < watches[j].entryID
		}
		return compareWindowsSealKeys(watches[i].key, watches[j].key) < 0
	})

	var errs []error
	for _, w := range watches {
		releaseSlot := acquireWindowsSealKeySlot(w.key)
		windowsSealMu.Lock()
		state, ok := windowsSealState[w.key]
		if !ok || !state.awaitingPeerAncestor {
			windowsSealMu.Unlock()
			releaseSlot()
			continue
		}
		if state.pendingRestore {
			// An uncommitted local restore/downgrade retry owns this entry;
			// clear the peer-watch flag and NEVER delete it here so
			// drainReadyUnlocks retries it until committed cleanly.
			state.awaitingPeerAncestor = false
			windowsSealMu.Unlock()
			releaseSlot()
			continue
		}
		if state.effectiveReadOnlyRefs() > 0 {
			state.awaitingPeerAncestor = false
			windowsSealMu.Unlock()
			releaseSlot()
			continue
		}
		if state.refCount == 0 && !hasLocalDeferredDescendantLocked(w.key, state) {
			state.closePinHandle()
			deleteWindowsSealEntryLocked(w.key, state)
			windowsSealMu.Unlock()
			releaseSlot()
			continue
		}
		jDir := state.journalDir
		jEntryID := state.journalEntryID
		windowsSealMu.Unlock()

		peerStillReadOnly := false
		terminalJournalErr := false
		if strings.TrimSpace(jDir) != "" && strings.TrimSpace(jEntryID) != "" {
			peerMode, err := openWindowsACLJournalStore(jDir).inspectEffectiveMode(jEntryID, windowsProcessLivenessFn)
			if err != nil {
				errs = append(errs, err)
				peerStillReadOnly = true
				if isTerminalWindowsJournalError(err) {
					terminalJournalErr = true
					slog.Default().Warn(
						"process.sandbox.windows_peer_watch_terminal_journal_error",
						"entry_id", jEntryID,
						"error", err,
					)
				}
			} else {
				peerStillReadOnly = peerMode == windowsSealModeReadOnly
			}
		}

		windowsSealMu.Lock()
		if cur, exists := windowsSealState[w.key]; exists && cur.awaitingPeerAncestor {
			switch {
			case terminalJournalErr:
				// Preserve fail-closed ancestor blocking while terminating
				// background auto-retry on an oversized/corrupt journal.
				cur.terminalJournalBlocked = true
				cur.awaitingPeerAncestor = false
				cur.pendingRestore = false
			case cur.pendingRestore:
				cur.awaitingPeerAncestor = false
			case cur.effectiveReadOnlyRefs() > 0:
				cur.awaitingPeerAncestor = false
			case !peerStillReadOnly && cur.refCount == 0:
				cur.closePinHandle()
				deleteWindowsSealEntryLocked(w.key, cur)
			case !peerStillReadOnly:
				// Retained local ParentPin can now downgrade from ReadOnly to
				// ParentPin (and subsequently wake deferred children).
				cur.awaitingPeerAncestor = false
				cur.pendingRestore = true
			default:
				ensurePendingRestoreRetryRunningLocked()
			}
		}
		windowsSealMu.Unlock()
		releaseSlot()
	}
	return errors.Join(errs...)
}

func startWindowsPendingRetryWorkerLocked(resetBackoff bool) {
	if len(windowsPendingRetrySchedule) == 0 {
		return
	}
	if resetBackoff {
		windowsPendingRetryResetBackoff = true
	}
	if windowsPendingRetryActive {
		if resetBackoff && windowsPendingRetryWake != nil {
			select {
			case windowsPendingRetryWake <- struct{}{}:
			default:
			}
		}
		return
	}
	schedule := append([]time.Duration(nil), windowsPendingRetrySchedule...)
	maxBackoff := windowsPeerWatchMaxBackoff
	if maxBackoff > 0 {
		for i, d := range schedule {
			if d > maxBackoff {
				schedule[i] = maxBackoff
			}
		}
	}
	wakeCh := make(chan struct{}, 1)
	windowsPendingRetryWake = wakeCh
	windowsPendingRetryActive = true
	windowsPendingRetryResetBackoff = false
	go runWindowsPendingRetryWorker(schedule, wakeCh)
}

func schedulePendingRestoreRetryLocked() {
	startWindowsPendingRetryWorkerLocked(true)
}

func ensurePendingRestoreRetryRunningLocked() {
	startWindowsPendingRetryWorkerLocked(false)
}

func runWindowsPendingRetryWorker(schedule []time.Duration, wakeCh chan struct{}) {
	defer func() {
		windowsSealMu.Lock()
		if windowsPendingRetryWake == wakeCh {
			windowsPendingRetryActive = false
			windowsPendingRetryWake = nil
			windowsPendingRetryResetBackoff = false
			if hasPendingRetryWorkLocked() {
				ensurePendingRestoreRetryRunningLocked()
			}
		}
		windowsSealMu.Unlock()
	}()

	stepIdx := 0
	lastErrMsg := ""
	for {
		windowsSealMu.Lock()
		if !hasPendingRetryWorkLocked() {
			windowsPendingRetryActive = false
			windowsPendingRetryWake = nil
			windowsPendingRetryResetBackoff = false
			windowsSealMu.Unlock()
			return
		}
		if windowsPendingRetryResetBackoff {
			stepIdx = 0
			windowsPendingRetryResetBackoff = false
			select {
			case <-wakeCh:
			default:
			}
		}
		windowsSealMu.Unlock()

		delay := schedule[min(stepIdx, len(schedule)-1)]
		if stepIdx < len(schedule)-1 {
			stepIdx++
		}
		if delay > 0 {
			timer := time.NewTimer(delay)
			if delay > schedule[0] {
				select {
				case <-timer.C:
				case <-wakeCh:
					if !timer.Stop() {
						select {
						case <-timer.C:
						default:
						}
					}
					windowsSealMu.Lock()
					windowsPendingRetryResetBackoff = false
					select {
					case <-wakeCh:
					default:
					}
					stillHasWork := hasPendingRetryWorkLocked()
					windowsSealMu.Unlock()
					if !stillHasWork {
						continue
					}
					if schedule[0] > 0 {
						initTimer := time.NewTimer(schedule[0])
						<-initTimer.C
					}
					stepIdx = min(1, len(schedule)-1)
				}
			} else {
				<-timer.C
			}
		}

		windowsSealMu.Lock()
		if !hasPendingRetryWorkLocked() {
			windowsPendingRetryActive = false
			windowsPendingRetryWake = nil
			windowsPendingRetryResetBackoff = false
			windowsSealMu.Unlock()
			return
		}
		windowsSealMu.Unlock()

		retryFn := retryPendingUnlocksFn
		if retryFn == nil {
			retryFn = RetryPendingUnlocks
		}
		if err := retryFn(); err != nil {
			msg := err.Error()
			if msg != lastErrMsg {
				windowsPendingRetryWarnFn(err)
				lastErrMsg = msg
			}
		} else {
			lastErrMsg = ""
		}
	}
}

func hasActivePeerAncestorWatchLocked() bool {
	for key, state := range windowsSealState {
		if !state.awaitingPeerAncestor || state.terminalJournalBlocked {
			continue
		}
		if state.desiredMode() == windowsSealModeParentPin || hasLocalDeferredDescendantLocked(key, state) {
			return true
		}
	}
	return false
}

func hasPendingRestoresLocked() bool {
	if hasActivePeerAncestorWatchLocked() {
		return true
	}
	for key, state := range windowsSealState {
		if state.terminalJournalBlocked {
			continue
		}
		if state.desiredMode() != state.effectiveAppliedMode() &&
			(state.pendingRestore || state.deferredByAncestor) &&
			!hasActiveSealedAncestorLocked(key, state) {
			return true
		}
	}
	return false
}

func hasPendingRetryWorkLocked() bool {
	return hasPendingRestoresLocked() || len(windowsPendingJournalOps) > 0
}
