//go:build windows

package sandbox

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func resetPendingJournalOpsForTest(t *testing.T) {
	t.Helper()
	t.Cleanup(func() {
		windowsSealMu.Lock()
		clear(windowsPendingJournalOps)
		windowsSealMu.Unlock()
	})
}

func waitForWindowsRetryWorkerIdle(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		windowsSealMu.Lock()
		active := windowsPendingRetryActive
		windowsSealMu.Unlock()
		if !active {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for Windows retry worker to become idle")
}

// TestWindowsParentPinMidTransitionAncestorReleaseBlocksChild verifies P1-1:
// releasing a local ReadOnly ancestor directory keeps blocksDescendants()=true
// via reconcilingReadOnly across the unlocked Win32/journal window so a
// concurrent child ParentPin arriving mid-transition is strictly blocked/
// deferred (both for a normal release and for a cross-process peer handoff).
func TestWindowsParentPinMidTransitionAncestorReleaseBlocksChild(t *testing.T) {
	t.Run("normal_release_mid_transition_defers_child_then_wakes", func(t *testing.T) {
		useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)

		origSchedule := windowsPendingRetrySchedule
		windowsPendingRetrySchedule = nil
		t.Cleanup(func() { windowsPendingRetrySchedule = origSchedule })

		root := t.TempDir()
		ancDir := filepath.Join(root, "rh-p11")
		childDir := filepath.Join(ancDir, ".claude")
		if err := os.MkdirAll(childDir, 0o700); err != nil {
			t.Fatal(err)
		}
		sibling := filepath.Join(childDir, "sib.txt")
		if err := os.WriteFile(sibling, []byte("init"), 0o600); err != nil {
			t.Fatal(err)
		}

		ancLease, _, err := sealReadOnlyPathLease(ancDir)
		if err != nil {
			t.Fatalf("sealReadOnlyPathLease(ancDir): %v", err)
		}

		entered := make(chan struct{})
		proceed := make(chan struct{})
		var pausedOnce sync.Once
		origRestore := restoreWindowsDACLHandleFn
		restoreWindowsDACLHandleFn = func(handle windows.Handle, cleanPath, origSDDL string, wasProtected bool) error {
			if matchesWindowsTestPath(cleanPath, ancDir) {
				pausedOnce.Do(func() {
					close(entered)
					<-proceed
				})
			}
			return origRestore(handle, cleanPath, origSDDL, wasProtected)
		}
		t.Cleanup(func() { restoreWindowsDACLHandleFn = origRestore })

		releaseErrCh := make(chan error, 1)
		go func() {
			releaseErrCh <- releaseWindowsSealLease(ancLease)
		}()

		<-entered

		// While ancDir release is paused outside windowsSealMu, blocksDescendants
		// MUST still report true via reconcilingReadOnly!
		windowsSealMu.Lock()
		ancState := windowsSealState[ancLease.key]
		stillBlocking := ancState != nil && ancState.reconcilingReadOnly && ancState.blocksDescendants()
		windowsSealMu.Unlock()
		if !stillBlocking {
			close(proceed)
			<-releaseErrCh
			t.Fatal("ancestor stopped blocking descendants during unlocked ReadOnly release transition")
		}

		// Concurrent child ParentPin arriving mid-transition MUST be strictly deferred!
		childLease, _, err := sealParentPinPathLease(childDir)
		if err != nil {
			close(proceed)
			<-releaseErrCh
			t.Fatalf("sealParentPinPathLease(childDir): %v", err)
		}
		defer func() { _ = releaseWindowsSealLease(childLease) }()

		windowsSealMu.Lock()
		childState := windowsSealState[childLease.key]
		childDeferred := childState != nil && childState.deferredByAncestor && childState.appliedMode == windowsSealModeReadOnly
		windowsSealMu.Unlock()
		if !childDeferred {
			close(proceed)
			<-releaseErrCh
			t.Fatal("child ParentPin bypassed ancestor blocking during mid-transition window")
		}
		if writeErr := os.WriteFile(sibling, []byte("blocked"), 0o600); writeErr == nil {
			close(proceed)
			<-releaseErrCh
			t.Fatal("child sibling became writable while ancestor release was still mid-transition")
		}

		// Allow ancestor release to complete -> child wakes cleanly to ParentPin.
		close(proceed)
		if err := <-releaseErrCh; err != nil {
			t.Fatalf("releaseWindowsSealLease(ancDir): %v", err)
		}
		if err := os.WriteFile(sibling, []byte("woken"), 0o600); err != nil {
			t.Fatalf("child sibling stayed blocked after ancestor finished releasing: %v", err)
		}
	})

	t.Run("peer_readonly_handoff_mid_transition_keeps_child_deferred_with_zero_gap", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)
		store := openWindowsACLJournalStore(journalDir)

		origSchedule := windowsPendingRetrySchedule
		windowsPendingRetrySchedule = nil
		t.Cleanup(func() { windowsPendingRetrySchedule = origSchedule })

		root := t.TempDir()
		ancDir := filepath.Join(root, "rh-p11-peer")
		childDir := filepath.Join(ancDir, ".claude")
		if err := os.MkdirAll(childDir, 0o700); err != nil {
			t.Fatal(err)
		}
		sibling := filepath.Join(childDir, "sib.txt")
		if err := os.WriteFile(sibling, []byte("init"), 0o600); err != nil {
			t.Fatal(err)
		}

		ancLease, _, err := sealReadOnlyPathLease(ancDir)
		if err != nil {
			t.Fatalf("sealReadOnlyPathLease(ancDir): %v", err)
		}

		peerOwner := windowsACLLeaseJournalOwner{PID: 64111, CreationTime: 841111, InstanceID: "peer-p11", Mode: "read-only"}
		var peerAlive atomic.Bool
		peerAlive.Store(true)
		origLiveness := windowsProcessLivenessFn
		windowsProcessLivenessFn = func(pid int, ct uint64) windowsProcessLiveness {
			if pid == peerOwner.PID && ct == peerOwner.CreationTime {
				if peerAlive.Load() {
					return windowsProcessAlive
				}
				return windowsProcessDead
			}
			return origLiveness(pid, ct)
		}
		t.Cleanup(func() { windowsProcessLivenessFn = origLiveness })

		windowsSealMu.Lock()
		st := windowsSealState[ancLease.key]
		ancEntryID := st.journalEntryID
		ancFID := st.fileID
		ancOrigSDDL := st.origSDDL
		ancOrigProt := st.wasProtected
		ancPinSDDL := st.parentPinSDDL
		windowsSealMu.Unlock()

		if _, err := store.registerOwner(windowsACLJournalEntry{
			CanonicalPath:      ancDir,
			NormalizedPath:     normalizeWindowsSealPath(ancDir),
			IsDir:              true,
			VolumeSerialNumber: ancFID.volumeSerial,
			FileIndexHigh:      ancFID.fileIndexHigh,
			FileIndexLow:       ancFID.fileIndexLow,
			OriginalSDDL:       ancOrigSDDL,
			OriginalProtected:  ancOrigProt,
			ParentPinSDDL:      ancPinSDDL,
		}, peerOwner, nil); err != nil {
			t.Fatalf("seed peer-p11: %v", err)
		}

		entered := make(chan struct{})
		proceed := make(chan struct{})
		var pausedOnce sync.Once
		origWrite := windowsACLJournalWriteFn
		windowsACLJournalWriteFn = func(path string, data []byte, overwrite bool) error {
			if strings.HasSuffix(strings.ToLower(path), strings.ToLower(ancEntryID+".json")) {
				pausedOnce.Do(func() {
					close(entered)
					<-proceed
				})
			}
			return os.WriteFile(path, data, 0o600)
		}
		t.Cleanup(func() { windowsACLJournalWriteFn = origWrite })

		releaseErrCh := make(chan error, 1)
		go func() {
			releaseErrCh <- releaseWindowsSealLease(ancLease)
		}()

		<-entered

		childLease, _, err := sealParentPinPathLease(childDir)
		if err != nil {
			close(proceed)
			<-releaseErrCh
			t.Fatalf("sealParentPinPathLease(childDir): %v", err)
		}
		defer func() { _ = releaseWindowsSealLease(childLease) }()

		close(proceed)
		if err := <-releaseErrCh; err != nil {
			t.Fatalf("releaseWindowsSealLease(ancDir with peer): %v", err)
		}

		// Seamless handoff: reconcilingReadOnly -> awaitingPeerAncestor, child still blocked!
		windowsSealMu.Lock()
		ancAfter := windowsSealState[ancLease.key]
		handedOff := ancAfter != nil && !ancAfter.reconcilingReadOnly && ancAfter.awaitingPeerAncestor && ancAfter.blocksDescendants()
		windowsSealMu.Unlock()
		if !handedOff {
			t.Fatal("expected seamless handoff from reconcilingReadOnly to awaitingPeerAncestor")
		}
		if writeErr := os.WriteFile(sibling, []byte("still-blocked"), 0o600); writeErr == nil {
			t.Fatal("child became writable while peer-p11 still held ReadOnly")
		}

		// Once peer exits and recovers, child wakes to ParentPin.
		peerAlive.Store(false)
		if err := RecoverStaleWindowsACLLeases(); err != nil {
			t.Fatalf("RecoverStaleWindowsACLLeases: %v", err)
		}
		if err := os.WriteFile(sibling, []byte("woken-peer"), 0o600); err != nil {
			t.Fatalf("child did not wake after peer exited: %v", err)
		}
	})
}

// TestWindowsJournalFailureNoSyncRecursionAndHandsOffToAsyncRetry verifies P1-2:
// a persistently failing journal unlink/write hook during ReadOnly directory
// unlock MUST NOT synchronously recurse on the same directory; it records
// pendingRestore=true, returns immediately with a single attempt, and converges
// cleanly via RetryPendingUnlocks once the fault clears.
func TestWindowsJournalFailureNoSyncRecursionAndHandsOffToAsyncRetry(t *testing.T) {
	journalDir := useIsolatedWindowsJournalDir(t)
	resetPendingJournalOpsForTest(t)

	origSchedule := windowsPendingRetrySchedule
	windowsPendingRetrySchedule = nil
	t.Cleanup(func() { windowsPendingRetrySchedule = origSchedule })

	root := t.TempDir()
	dir := filepath.Join(root, "rh-p12-no-recurse")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	origDACL := captureExactDACL(t, dir)

	lease, _, err := sealReadOnlyPathLease(dir)
	if err != nil {
		t.Fatalf("sealReadOnlyPathLease(dir): %v", err)
	}

	var removeCalls atomic.Int32
	unlinkErr := errors.New("persistent simulated journal unlink failure")
	origRemove := windowsACLJournalRemoveFn
	failRemove := true
	windowsACLJournalRemoveFn = func(path string) error {
		removeCalls.Add(1)
		if failRemove {
			return unlinkErr
		}
		return os.Remove(path)
	}
	t.Cleanup(func() { windowsACLJournalRemoveFn = origRemove })

	err = releaseWindowsSealLease(lease)
	if !errors.Is(err, errWindowsJournalUnlinkFailed) || !errors.Is(err, unlinkErr) {
		t.Fatalf("releaseWindowsSealLease err = %v, want errWindowsJournalUnlinkFailed wrapping %v", err, unlinkErr)
	}
	if calls := removeCalls.Load(); calls != 1 {
		t.Fatalf("expected exactly 1 synchronous unlink attempt (zero recursion), got %d", calls)
	}

	windowsSealMu.Lock()
	st := windowsSealState[lease.key]
	queued := st != nil && st.pendingRestore && !st.reconcilingReadOnly
	windowsSealMu.Unlock()
	if !queued {
		t.Fatalf("expected failing key handed off to pendingRestore queue cleanly (journalDir=%s)", journalDir)
	}

	// Single RetryPendingUnlocks pass while fault persists must also try ONCE (zero recursion).
	if retryErr := RetryPendingUnlocks(); !errors.Is(retryErr, unlinkErr) {
		t.Fatalf("RetryPendingUnlocks while failing = %v, want %v", retryErr, unlinkErr)
	}
	if calls := removeCalls.Load(); calls != 2 {
		t.Fatalf("expected exactly 1 attempt per RetryPendingUnlocks pass, got total %d", calls)
	}

	// Clearing the fault lets RetryPendingUnlocks converge cleanly.
	failRemove = false
	if err := RetryPendingUnlocks(); err != nil {
		t.Fatalf("RetryPendingUnlocks after fault cleared: %v", err)
	}
	assertExactDACLEqual(t, "dir restored after async retry", origDACL, captureExactDACL(t, dir))
}

// TestWindowsJournalMutexOpenErrorPropagationAndFallback verifies P2-1:
// OpenMutex errors are never silently discarded, Global\ -> Local\ fallback
// occurs ONLY on ERROR_ACCESS_DENIED / ERROR_FILE_NOT_FOUND from Global\, and
// unexpected OpenMutex errors (or failed fallbacks) preserve the real errors.
func TestWindowsJournalMutexOpenErrorPropagationAndFallback(t *testing.T) {
	origCreate := createWindowsMutexFn
	origOpen := openWindowsMutexFn
	t.Cleanup(func() {
		createWindowsMutexFn = origCreate
		openWindowsMutexFn = origOpen
	})

	fakeGlobal := windows.Handle(0x1001)
	fakeLocal := windows.Handle(0x2002)

	t.Run("global_access_denied_open_succeeds_no_fallback", func(t *testing.T) {
		var seen []string
		createWindowsMutexFn = func(_ *windows.SecurityAttributes, _ bool, name *uint16) (windows.Handle, error) {
			seen = append(seen, "create:"+windows.UTF16PtrToString(name))
			return 0, windows.ERROR_ACCESS_DENIED
		}
		openWindowsMutexFn = func(_ uint32, _ bool, name *uint16) (windows.Handle, error) {
			seen = append(seen, "open:"+windows.UTF16PtrToString(name))
			return fakeGlobal, nil
		}
		h, gotName, err := openWindowsACLJournalMutex(nil, "test-open-ok")
		if err != nil || h != fakeGlobal || gotName != `Global\test-open-ok` {
			t.Fatalf("got (%v, %q, %v), want (%v, Global\\test-open-ok, nil)", h, gotName, err, fakeGlobal)
		}
		if len(seen) != 2 {
			t.Fatalf("expected no Local fallback, got calls %v", seen)
		}
	})

	t.Run("global_no_privilege_falls_back_to_local", func(t *testing.T) {
		for _, openErr := range []error{windows.ERROR_FILE_NOT_FOUND, windows.ERROR_ACCESS_DENIED} {
			createWindowsMutexFn = func(_ *windows.SecurityAttributes, _ bool, name *uint16) (windows.Handle, error) {
				if strings.HasPrefix(windows.UTF16PtrToString(name), `Global\`) {
					return 0, windows.ERROR_ACCESS_DENIED
				}
				return fakeLocal, nil
			}
			openWindowsMutexFn = func(_ uint32, _ bool, _ *uint16) (windows.Handle, error) {
				return 0, openErr
			}
			h, gotName, err := openWindowsACLJournalMutex(nil, "test-fallback")
			if err != nil || h != fakeLocal || gotName != `Local\test-fallback` {
				t.Fatalf("openErr=%v: got (%v, %q, %v), want Local fallback", openErr, h, gotName, err)
			}
		}
	})

	t.Run("unexpected_open_error_propagates_without_fallback", func(t *testing.T) {
		localCalled := false
		createWindowsMutexFn = func(_ *windows.SecurityAttributes, _ bool, name *uint16) (windows.Handle, error) {
			if strings.HasPrefix(windows.UTF16PtrToString(name), `Local\`) {
				localCalled = true
			}
			return 0, windows.ERROR_ACCESS_DENIED
		}
		openWindowsMutexFn = func(_ uint32, _ bool, _ *uint16) (windows.Handle, error) {
			return 0, windows.ERROR_NOT_ENOUGH_MEMORY
		}
		_, _, err := openWindowsACLJournalMutex(nil, "test-unexpected-open")
		if localCalled {
			t.Fatal("must not fall back to Local\\ when OpenMutex returns unexpected error")
		}
		if !errors.Is(err, windows.ERROR_NOT_ENOUGH_MEMORY) || !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			t.Fatalf("expected wrapped OpenMutex ERROR_NOT_ENOUGH_MEMORY + ERROR_ACCESS_DENIED, got %v", err)
		}
	})

	t.Run("fallback_failure_preserves_both_global_and_local_open_errors", func(t *testing.T) {
		createWindowsMutexFn = func(_ *windows.SecurityAttributes, _ bool, _ *uint16) (windows.Handle, error) {
			return 0, windows.ERROR_ACCESS_DENIED
		}
		openWindowsMutexFn = func(_ uint32, _ bool, name *uint16) (windows.Handle, error) {
			if strings.HasPrefix(windows.UTF16PtrToString(name), `Global\`) {
				return 0, windows.ERROR_FILE_NOT_FOUND
			}
			return 0, windows.ERROR_INVALID_HANDLE
		}
		_, _, err := openWindowsACLJournalMutex(nil, "test-both-fail")
		if !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || !errors.Is(err, windows.ERROR_INVALID_HANDLE) {
			t.Fatalf("expected both Global OpenMutex and Local OpenMutex errors preserved, got %v", err)
		}
	})
}

// TestWindowsRetryWorkerKeepsNormalRetriesInitialBackoffAndDeterministicDedup
// verifies P2-2 and P3-3:
//  1. Clearing the last peer-watched ancestor NEVER drops an active normal retry.
//  2. First retry executes at initial backoff (~100ms, never 2s), and enqueuing
//     new work while sleeping on a longer backoff wakes/resets to initial step.
//  3. Multiple concurrent failing paths produce a deterministic error signature
//     across repeated ticks and emit only a single deduplicated warning log.
func TestWindowsRetryWorkerKeepsNormalRetriesInitialBackoffAndDeterministicDedup(t *testing.T) {
	t.Run("default_schedule_starts_at_100ms_and_caps_at_1s", func(t *testing.T) {
		if len(windowsPendingRetrySchedule) == 0 || windowsPendingRetrySchedule[0] != 100*time.Millisecond {
			t.Fatalf("unexpected initial retry backoff: %v (want 100ms)", windowsPendingRetrySchedule)
		}
		for _, d := range windowsPendingRetrySchedule {
			if d > time.Second {
				t.Fatalf("retry schedule contains step > 1s cap: %v", windowsPendingRetrySchedule)
			}
		}
	})

	t.Run("clearing_last_peer_watch_does_not_drop_normal_retry_and_runs_at_initial_backoff", func(t *testing.T) {
		useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)

		origRetryFn := retryPendingUnlocksFn
		origWarnFn := windowsPendingRetryWarnFn
		origSchedule := windowsPendingRetrySchedule
		t.Cleanup(func() {
			retryPendingUnlocksFn = origRetryFn
			windowsPendingRetryWarnFn = origWarnFn
			windowsPendingRetrySchedule = origSchedule
		})

		windowsPendingRetrySchedule = []time.Duration{50 * time.Millisecond, 250 * time.Millisecond, 500 * time.Millisecond}
		windowsPendingRetryWarnFn = func(error) {}

		peerKey := windowsSealKey{fallbackPath: `c:\p22-peer-watch`}
		normalKey := windowsSealKey{fallbackPath: `c:\p22-normal-retry`}
		childKey := windowsSealKey{fallbackPath: `c:\p22-peer-watch\child`}
		t.Cleanup(func() {
			windowsSealMu.Lock()
			delete(windowsSealState, peerKey)
			delete(windowsSealState, normalKey)
			delete(windowsSealState, childKey)
			windowsSealMu.Unlock()
		})

		var ticks atomic.Int32
		firstTickAt := make(chan time.Time, 1)
		normalDone := make(chan struct{})
		retryPendingUnlocksFn = func() error {
			n := ticks.Add(1)
			if n == 1 {
				firstTickAt <- time.Now()
				// Clear the last peer-watched ancestor on tick 1 while normalKey
				// still remains pendingRestore=true!
				windowsSealMu.Lock()
				delete(windowsSealState, peerKey)
				delete(windowsSealState, childKey)
				windowsSealMu.Unlock()
				return errors.New("normal still failing on tick 1")
			}
			windowsSealMu.Lock()
			delete(windowsSealState, normalKey)
			windowsSealMu.Unlock()
			close(normalDone)
			return nil
		}

		start := time.Now()
		windowsSealMu.Lock()
		windowsSealState[peerKey] = &windowsSealedState{
			isDir:                true,
			appliedMode:          windowsSealModeReadOnly,
			awaitingPeerAncestor: true,
			pendingRestore:       true,
			path:                 `C:\p22-peer-watch`,
			normPath:             `c:\p22-peer-watch`,
		}
		windowsSealState[childKey] = &windowsSealedState{
			isDir:              true,
			parentPinRefs:      1,
			refCount:           1,
			appliedMode:        windowsSealModeReadOnly,
			deferredByAncestor: true,
			path:               `C:\p22-peer-watch\child`,
			normPath:           `c:\p22-peer-watch\child`,
		}
		windowsSealState[normalKey] = &windowsSealedState{
			isDir:          false,
			appliedMode:    windowsSealModeReadOnly,
			pendingRestore: true,
			path:           `C:\p22-normal-retry`,
			normPath:       `c:\p22-normal-retry`,
		}
		schedulePendingRestoreRetryLocked()
		windowsSealMu.Unlock()

		select {
		case t1 := <-firstTickAt:
			elapsed := t1.Sub(start)
			if elapsed > 600*time.Millisecond {
				t.Fatalf("first retry waited %v (expected ~50ms initial backoff, never 2s)", elapsed)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for first retry tick")
		}

		select {
		case <-normalDone:
		case <-time.After(2 * time.Second):
			t.Fatal("normal pending retry was dropped after last peer-watched ancestor cleared")
		}
		waitForWindowsRetryWorkerIdle(t)
	})

	t.Run("enqueuing_new_work_resets_long_backoff_to_initial_step", func(t *testing.T) {
		useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)

		origRetryFn := retryPendingUnlocksFn
		origWarnFn := windowsPendingRetryWarnFn
		origSchedule := windowsPendingRetrySchedule
		t.Cleanup(func() {
			retryPendingUnlocksFn = origRetryFn
			windowsPendingRetryWarnFn = origWarnFn
			windowsPendingRetrySchedule = origSchedule
		})

		windowsPendingRetrySchedule = []time.Duration{40 * time.Millisecond, 2 * time.Second}
		windowsPendingRetryWarnFn = func(error) {}

		slowKey := windowsSealKey{fallbackPath: `c:\p22-slow-key`}
		fastKey := windowsSealKey{fallbackPath: `c:\p22-fast-key`}
		t.Cleanup(func() {
			windowsSealMu.Lock()
			delete(windowsSealState, slowKey)
			delete(windowsSealState, fastKey)
			windowsSealMu.Unlock()
		})

		var ticks atomic.Int32
		tick1Done := make(chan struct{})
		tick2At := make(chan time.Time, 1)
		retryPendingUnlocksFn = func() error {
			n := ticks.Add(1)
			if n == 1 {
				close(tick1Done)
				return errors.New("still failing tick 1")
			}
			tick2At <- time.Now()
			windowsSealMu.Lock()
			delete(windowsSealState, slowKey)
			delete(windowsSealState, fastKey)
			windowsSealMu.Unlock()
			return nil
		}

		windowsSealMu.Lock()
		windowsSealState[slowKey] = &windowsSealedState{
			appliedMode:    windowsSealModeReadOnly,
			pendingRestore: true,
			path:           `C:\p22-slow-key`,
			normPath:       `c:\p22-slow-key`,
		}
		schedulePendingRestoreRetryLocked()
		windowsSealMu.Unlock()

		select {
		case <-tick1Done:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for tick 1")
		}
		// Give worker a moment to enter its 1s-capped (originally 2s) sleep.
		time.Sleep(30 * time.Millisecond)

		enqueuedAt := time.Now()
		windowsSealMu.Lock()
		windowsSealState[fastKey] = &windowsSealedState{
			appliedMode:    windowsSealModeReadOnly,
			pendingRestore: true,
			path:           `C:\p22-fast-key`,
			normPath:       `c:\p22-fast-key`,
		}
		schedulePendingRestoreRetryLocked()
		windowsSealMu.Unlock()

		select {
		case t2 := <-tick2At:
			if elapsed := t2.Sub(enqueuedAt); elapsed > 450*time.Millisecond {
				t.Fatalf("new retry waited %v instead of resetting long sleep to ~40ms initial step", elapsed)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for tick 2 after backoff reset")
		}
		waitForWindowsRetryWorkerIdle(t)
	})

	t.Run("deterministic_error_ordering_and_dedup_across_multiple_failing_paths", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)

		origSchedule := windowsPendingRetrySchedule
		origWarn := windowsPendingRetryWarnFn
		origRemove := windowsACLJournalRemoveFn
		origWrite := windowsACLJournalWriteFn
		t.Cleanup(func() {
			windowsPendingRetrySchedule = origSchedule
			windowsPendingRetryWarnFn = origWarn
			windowsACLJournalRemoveFn = origRemove
			windowsACLJournalWriteFn = origWrite
		})

		windowsPendingRetrySchedule = nil
		root := t.TempDir()
		fA := filepath.Join(root, "alpha.txt")
		fB := filepath.Join(root, "beta.txt")
		fC := filepath.Join(root, "gamma.txt")
		for _, p := range []string{fA, fB, fC} {
			if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
				t.Fatal(err)
			}
		}

		leaseA, _, err := sealReadOnlyPathLease(fA)
		if err != nil {
			t.Fatal(err)
		}
		leaseB, _, err := sealReadOnlyPathLease(fB)
		if err != nil {
			t.Fatal(err)
		}
		leaseC, _, err := sealReadOnlyPathLease(fC)
		if err != nil {
			t.Fatal(err)
		}

		var failUnlink atomic.Bool
		failUnlink.Store(true)
		windowsACLJournalRemoveFn = func(path string) error {
			if failUnlink.Load() {
				return errors.New("fixed unlink fault")
			}
			return os.Remove(path)
		}
		_ = releaseWindowsSealLease(leaseC)
		_ = releaseWindowsSealLease(leaseA)
		_ = releaseWindowsSealLease(leaseB)

		// Also add two failing pending journal ops on real entries to verify
		// deterministic ordering across retry queues and single deduplicated
		// warning emission across repeated worker ticks.
		windowsSealMu.Lock()
		idA := windowsSealState[leaseA.key].journalEntryID
		idB := windowsSealState[leaseB.key].journalEntryID
		windowsSealMu.Unlock()
		windowsACLJournalWriteFn = func(path string, data []byte, _ bool) error {
			if failUnlink.Load() {
				return errors.New("fixed write fault")
			}
			return os.WriteFile(path, data, 0o600)
		}
		enqueuePendingJournalOp(windowsPendingJournalOp{
			kind:       windowsPendingJournalOpSyncAliases,
			key:        leaseB.key,
			journalDir: journalDir,
			entryID:    idB,
			aliases:    []string{`C:\alias\z`},
		})
		enqueuePendingJournalOp(windowsPendingJournalOp{
			kind:       windowsPendingJournalOpSyncAliases,
			key:        leaseA.key,
			journalDir: journalDir,
			entryID:    idA,
			aliases:    []string{`C:\alias\a`},
		})

		firstErr := RetryPendingUnlocks()
		if firstErr == nil {
			t.Fatal("expected aggregated retry error")
		}
		wantSig := firstErr.Error()
		if !strings.Contains(wantSig, "fixed write fault") || !strings.Contains(wantSig, "fixed unlink fault") {
			t.Fatalf("expected both journal op and restore errors in signature, got %q", wantSig)
		}
		for i := range 10 {
			got := RetryPendingUnlocks()
			if got == nil || got.Error() != wantSig {
				t.Fatalf("iteration %d error signature drifted:\ngot:  %q\nwant: %q", i, got, wantSig)
			}
		}

		// Verify the retry worker deduplicates repeated identical errors into a
		// single warning log across multiple ticks.
		var warnCount atomic.Int32
		windowsPendingRetryWarnFn = func(error) { warnCount.Add(1) }
		windowsPendingRetrySchedule = []time.Duration{20 * time.Millisecond, 20 * time.Millisecond}
		windowsSealMu.Lock()
		schedulePendingRestoreRetryLocked()
		windowsSealMu.Unlock()
		time.Sleep(120 * time.Millisecond)
		if gotWarns := warnCount.Load(); gotWarns != 1 {
			t.Fatalf("expected exactly 1 deduplicated retry warning across repeated failing ticks, got %d", gotWarns)
		}

		// Clean up: clear faults and wait for background worker to converge and exit.
		failUnlink.Store(false)
		waitForWindowsRetryWorkerIdle(t)
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("cleanup RetryPendingUnlocks: %v", err)
		}
	})
}
