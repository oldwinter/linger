//go:build windows

package sandbox

import (
	"errors"
	"log/slog"
	"strings"
	"time"
)

// reconcilePeerWatchedAncestors checks every directory carrying an active
// cross-process ReadOnly peer watch, whether our own process dropped to zero
// local refs while a child ParentPin was deferred OR still retains a local
// ParentPin on the same directory. As soon as the cross-process peer releases
// or crashes, it clears the watch (and marks any retained local ParentPin
// pendingRestore=true) so drainReadyUnlocks immediately reconciles both this
// directory and any deferred local child ParentPin directories.
func reconcilePeerWatchedAncestors() error {
	type peerWatch struct {
		key windowsSealKey
	}
	windowsSealMu.Lock()
	var watches []peerWatch
	for key, state := range windowsSealState {
		if !state.awaitingPeerAncestor {
			continue
		}
		watches = append(watches, peerWatch{key: key})
	}
	windowsSealMu.Unlock()
	if len(watches) == 0 {
		return nil
	}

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
		if strings.TrimSpace(jDir) != "" && strings.TrimSpace(jEntryID) != "" {
			peerMode, err := openWindowsACLJournalStore(jDir).inspectEffectiveMode(jEntryID, windowsProcessLivenessFn)
			if err != nil {
				errs = append(errs, err)
				peerStillReadOnly = true
			} else {
				peerStillReadOnly = peerMode == windowsSealModeReadOnly
			}
		}

		windowsSealMu.Lock()
		if cur, exists := windowsSealState[w.key]; exists && cur.awaitingPeerAncestor {
			switch {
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
				schedulePendingRestoreRetryLocked()
			}
		}
		windowsSealMu.Unlock()
		releaseSlot()
	}
	return errors.Join(errs...)
}

func schedulePendingRestoreRetryLocked() {
	if windowsPendingRetryActive || len(windowsPendingRetrySchedule) == 0 {
		return
	}
	schedule := append([]time.Duration(nil), windowsPendingRetrySchedule...)
	maxPeerBackoff := windowsPeerWatchMaxBackoff
	if maxPeerBackoff <= 0 {
		maxPeerBackoff = time.Second
	}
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

		lastErrMsg := ""
		runOnce := func() (stillWork bool, keepWatchingPeer bool) {
			if err := RetryPendingUnlocks(); err != nil {
				msg := err.Error()
				if msg != lastErrMsg {
					slog.Default().Warn("process.sandbox.windows_pending_unlock_retry_failed", "error", err)
					lastErrMsg = msg
				}
			} else {
				lastErrMsg = ""
			}
			windowsSealMu.Lock()
			stillWork = hasPendingRestoresLocked()
			keepWatchingPeer = hasActivePeerAncestorWatchLocked()
			if !stillWork {
				windowsPendingRetryActive = false
				cleared = true
			}
			windowsSealMu.Unlock()
			return stillWork, keepWatchingPeer
		}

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

			if stillWork, _ := runOnce(); !stillWork {
				return
			}
		}

		// Keep polling with bounded backoff (capped at 1s) for as long as any
		// peer-watched ancestor still guards a retained local ParentPin or live
		// deferred child so long-running peer sweeps never strand local leases.
		peerDelay := 100 * time.Millisecond
		for {
			windowsSealMu.Lock()
			if !hasActivePeerAncestorWatchLocked() {
				windowsPendingRetryActive = false
				cleared = true
				windowsSealMu.Unlock()
				return
			}
			windowsSealMu.Unlock()

			time.Sleep(peerDelay)
			if peerDelay < maxPeerBackoff {
				peerDelay *= 2
				if peerDelay > maxPeerBackoff {
					peerDelay = maxPeerBackoff
				}
			}
			if _, keepWatching := runOnce(); !keepWatching {
				windowsSealMu.Lock()
				if !hasPendingRestoresLocked() {
					windowsPendingRetryActive = false
					cleared = true
				}
				windowsSealMu.Unlock()
				return
			}
		}
	}()
}

func hasActivePeerAncestorWatchLocked() bool {
	for key, state := range windowsSealState {
		if !state.awaitingPeerAncestor {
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
		if state.desiredMode() != state.effectiveAppliedMode() &&
			(state.pendingRestore || state.deferredByAncestor) &&
			!hasActiveSealedAncestorLocked(key, state) {
			return true
		}
	}
	return false
}
