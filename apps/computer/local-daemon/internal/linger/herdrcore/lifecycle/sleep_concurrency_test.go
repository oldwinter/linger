package lifecycle

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type syncClock struct {
	mu  sync.Mutex
	now time.Time
}

func newSyncClock(start time.Time) *syncClock {
	return &syncClock{now: start}
}

func (c *syncClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *syncClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

func waitForSignal(t *testing.T, ch <-chan struct{}, desc string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", desc)
	}
}

func newAutoSleepManager(t *testing.T, clock *syncClock, ops SleepOps) *SleepManager {
	t.Helper()
	mgr := NewSleepManager(SleepManagerOptions{
		StateDir: t.TempDir(),
		Now:      clock.Now,
		Ops:      ops,
	})
	if _, err := mgr.UpdateSettings(SleepSettings{
		AutoSleepEnabled:        true,
		IdleTimeoutSeconds:      300,
		RestShellTimeoutSeconds: 600,
	}); err != nil {
		t.Fatalf("UpdateSettings failed: %v", err)
	}
	return mgr
}

// TestSleepPaneConcurrentSameAddressSingleflight verifies Invariant I6:
// concurrent SleepPane calls for the same address execute HasActiveChildProcess
// and SendGracefulExit at most once, even across both unlocked RPC windows.
func TestSleepPaneConcurrentSameAddressSingleflight(t *testing.T) {
	clock := newSyncClock(time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC))

	enteredCheck := make(chan struct{})
	releaseCheck := make(chan struct{})
	enteredExit := make(chan struct{})
	releaseExit := make(chan struct{})

	var checkCalls atomic.Int32
	var exitCalls atomic.Int32
	var checkOnce sync.Once
	var exitOnce sync.Once

	mgr := newAutoSleepManager(t, clock, SleepOps{
		HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
			checkCalls.Add(1)
			checkOnce.Do(func() { close(enteredCheck) })
			<-releaseCheck
			return false, nil
		},
		SendGracefulExit: func(_ context.Context, _, _ string) error {
			exitCalls.Add(1)
			exitOnce.Do(func() { close(enteredExit) })
			<-releaseExit
			return nil
		},
	})

	cand := SleepCandidate{
		Address:        "t1",
		Agent:          "claude",
		LastActivityAt: clock.Now().Add(-1 * time.Hour),
	}

	type callResult struct {
		state SleepPaneState
		slept bool
		err   error
	}

	// Launch Wave A (8 concurrent callers) while HasActiveChildProcess blocks.
	const waveACount = 8
	startWaveA := make(chan struct{})
	waveAResults := make(chan callResult, waveACount)
	var waveAWG sync.WaitGroup
	for range waveACount {
		waveAWG.Add(1)
		go func() {
			defer waveAWG.Done()
			<-startWaveA
			st, slept, err := mgr.SleepPane(t.Context(), cand, false)
			waveAResults <- callResult{state: st, slept: slept, err: err}
		}()
	}

	close(startWaveA)
	waitForSignal(t, enteredCheck, "winner to enter HasActiveChildProcess")

	// All waveACount-1 losers must return immediately without blocking on the winner.
	for i := range waveACount - 1 {
		select {
		case res := <-waveAResults:
			if res.err != nil || res.slept {
				t.Fatalf("wave A loser %d unexpected result: slept=%v err=%v", i, res.slept, res.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for wave A loser %d to exit while winner is in HasActiveChildProcess", i)
		}
	}

	// Let the winner proceed into SendGracefulExit and block there.
	close(releaseCheck)
	waitForSignal(t, enteredExit, "winner to enter SendGracefulExit")

	// Launch Wave B (8 more concurrent callers) while SendGracefulExit blocks.
	const waveBCount = 8
	startWaveB := make(chan struct{})
	waveBResults := make(chan callResult, waveBCount)
	var waveBWG sync.WaitGroup
	for range waveBCount {
		waveBWG.Add(1)
		go func() {
			defer waveBWG.Done()
			<-startWaveB
			st, slept, err := mgr.SleepPane(t.Context(), cand, false)
			waveBResults <- callResult{state: st, slept: slept, err: err}
		}()
	}

	close(startWaveB)
	waveBWG.Wait()
	close(waveBResults)
	for res := range waveBResults {
		if res.err != nil || res.slept {
			t.Fatalf("wave B caller during SendGracefulExit returned unexpected result: slept=%v err=%v", res.slept, res.err)
		}
	}

	// Release the winner and verify its result.
	close(releaseExit)
	waveAWG.Wait()
	close(waveAResults)

	winnerCount := 0
	for res := range waveAResults {
		if res.err != nil {
			t.Fatalf("winner returned unexpected error: %v", res.err)
		}
		if res.slept {
			winnerCount++
			if !res.state.Sleeping {
				t.Fatalf("winner state expected Sleeping=true, got %+v", res.state)
			}
		}
	}
	if winnerCount != 1 {
		t.Fatalf("expected exactly 1 caller to sleep the pane, got %d", winnerCount)
	}
	if got := checkCalls.Load(); got != 1 {
		t.Fatalf("expected HasActiveChildProcess called 1 time, got %d", got)
	}
	if got := exitCalls.Load(); got != 1 {
		t.Fatalf("expected SendGracefulExit called 1 time, got %d", got)
	}
	if !mgr.IsSleeping("t1") {
		t.Fatal("expected IsSleeping(t1) == true after singleflight sleep")
	}
}

// TestSleepPaneConcurrentDifferentAddressesDoNotSerialize verifies that
// per-pane singleflight locking allows unrelated panes to sleep independently.
func TestSleepPaneConcurrentDifferentAddressesDoNotSerialize(t *testing.T) {
	clock := newSyncClock(time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC))

	enteredA := make(chan struct{})
	releaseA := make(chan struct{})
	var exitA atomic.Int32
	var exitB atomic.Int32

	mgr := newAutoSleepManager(t, clock, SleepOps{
		HasActiveChildProcess: func(_ context.Context, address string) (bool, error) {
			if address == "t-a" {
				close(enteredA)
				<-releaseA
			}
			return false, nil
		},
		SendGracefulExit: func(_ context.Context, address, _ string) error {
			switch address {
			case "t-a":
				exitA.Add(1)
			case "t-b":
				exitB.Add(1)
			}
			return nil
		},
	})

	candA := SleepCandidate{
		Address:        "t-a",
		Agent:          "claude",
		LastActivityAt: clock.Now().Add(-1 * time.Hour),
	}
	candB := SleepCandidate{
		Address:        "t-b",
		Agent:          "codex",
		LastActivityAt: clock.Now().Add(-1 * time.Hour),
	}

	doneA := make(chan error, 1)
	var sleptA atomic.Bool
	go func() {
		_, slept, err := mgr.SleepPane(t.Context(), candA, false)
		sleptA.Store(slept)
		doneA <- err
	}()

	waitForSignal(t, enteredA, "t-a to block in HasActiveChildProcess")

	// Pane B must complete end-to-end while Pane A is still blocked.
	stB, sleptB, errB := mgr.SleepPane(t.Context(), candB, false)
	if errB != nil || !sleptB || !stB.Sleeping {
		t.Fatalf("expected pane B to sleep while pane A is blocked, st=%+v slept=%v err=%v", stB, sleptB, errB)
	}
	if !mgr.IsSleeping("t-b") {
		t.Fatal("expected IsSleeping(t-b) == true while pane A is blocked")
	}
	if mgr.IsSleeping("t-a") {
		t.Fatal("expected IsSleeping(t-a) == false while pane A is blocked")
	}
	if exitB.Load() != 1 || exitA.Load() != 0 {
		t.Fatalf("unexpected exit counts while A blocked: exitA=%d exitB=%d", exitA.Load(), exitB.Load())
	}

	// Unblock Pane A and confirm it also sleeps cleanly.
	close(releaseA)
	select {
	case errA := <-doneA:
		if errA != nil || !sleptA.Load() {
			t.Fatalf("expected pane A to finish sleeping, slept=%v err=%v", sleptA.Load(), errA)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for pane A to finish")
	}
	if !mgr.IsSleeping("t-a") || exitA.Load() != 1 {
		t.Fatalf("expected pane A sleeping with exitA=1, sleeping=%v exitA=%d", mgr.IsSleeping("t-a"), exitA.Load())
	}
}

// TestSleepPaneTypingDuringChildCheckAbortsBeforeGracefulExit verifies
// Invariant I11: user typing during HasActiveChildProcess aborts before
// SendGracefulExit is invoked and releases the in-flight lock cleanly.
func TestSleepPaneTypingDuringChildCheckAbortsBeforeGracefulExit(t *testing.T) {
	clock := newSyncClock(time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC))

	enteredCheck := make(chan struct{})
	releaseCheck := make(chan struct{})
	var checkCalls atomic.Int32
	var exitCalls atomic.Int32

	mgr := newAutoSleepManager(t, clock, SleepOps{
		HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
			if checkCalls.Add(1) == 1 {
				close(enteredCheck)
				<-releaseCheck
			}
			return false, nil
		},
		SendGracefulExit: func(_ context.Context, _, _ string) error {
			exitCalls.Add(1)
			return nil
		},
	})

	cand := SleepCandidate{
		Address:        "t1",
		Agent:          "claude",
		LastActivityAt: clock.Now().Add(-1 * time.Hour),
	}

	type result struct {
		state SleepPaneState
		slept bool
		err   error
	}
	done := make(chan result, 1)
	go func() {
		st, slept, err := mgr.SleepPane(t.Context(), cand, false)
		done <- result{state: st, slept: slept, err: err}
	}()

	waitForSignal(t, enteredCheck, "HasActiveChildProcess entry")
	mgr.RecordTypedInto("t1")
	close(releaseCheck)

	select {
	case res := <-done:
		if res.err != nil || res.slept || res.state.Sleeping {
			t.Fatalf("expected typing during child check to abort cleanly, res=%+v", res)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for SleepPane abort after typing")
	}

	if got := exitCalls.Load(); got != 0 {
		t.Fatalf("Invariant I11 violated: SendGracefulExit called %d times after typing, want 0", got)
	}
	if mgr.IsSleeping("t1") {
		t.Fatal("expected IsSleeping(t1) == false after typing abort")
	}

	// Still inside UserTypedGraceDuration: sleep must remain suppressed.
	clock.Advance(30 * time.Second)
	if _, slept, err := mgr.SleepPane(t.Context(), cand, false); err != nil || slept || exitCalls.Load() != 0 {
		t.Fatalf("expected sleep suppressed inside typing grace, slept=%v err=%v exitCalls=%d", slept, err, exitCalls.Load())
	}

	// Once the typing grace window passes, a subsequent SleepPane must succeed,
	// confirming the in-flight lock was released.
	clock.Advance(31 * time.Second)
	st, slept, err := mgr.SleepPane(t.Context(), cand, false)
	if err != nil || !slept || !st.Sleeping || !mgr.IsSleeping("t1") {
		t.Fatalf("expected subsequent SleepPane to succeed after grace window, st=%+v slept=%v err=%v", st, slept, err)
	}
	if got := exitCalls.Load(); got != 1 {
		t.Fatalf("expected exactly 1 SendGracefulExit call after grace window, got %d", got)
	}
}

// TestSleepPaneAbortPathsDuringChildCheckReleaseInFlightLock verifies that
// context cancellation, child-probe errors, concurrent WakePane, concurrent
// Prune, concurrent viewer attachment, and probe panics never call
// SendGracefulExit and always release the per-pane in-flight lock.
func TestSleepPaneAbortPathsDuringChildCheckReleaseInFlightLock(t *testing.T) {
	t.Run("context_cancel_during_child_check", func(t *testing.T) {
		clock := newSyncClock(time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC))
		entered := make(chan struct{})
		release := make(chan struct{})
		var checkCalls atomic.Int32
		var exitCalls atomic.Int32

		mgr := newAutoSleepManager(t, clock, SleepOps{
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				if checkCalls.Add(1) == 1 {
					close(entered)
					<-release
				}
				// Deliberately return (false, nil) even though ctx was cancelled to
				// exercise SleepPane's pre-SendGracefulExit cancellation re-check.
				return false, nil
			},
			SendGracefulExit: func(_ context.Context, _, _ string) error {
				exitCalls.Add(1)
				return nil
			},
		})

		cand := SleepCandidate{Address: "t1", Agent: "claude", LastActivityAt: clock.Now().Add(-1 * time.Hour)}
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan error, 1)
		var sleptFirst atomic.Bool
		go func() {
			_, slept, err := mgr.SleepPane(ctx, cand, false)
			sleptFirst.Store(slept)
			done <- err
		}()

		waitForSignal(t, entered, "child check entry")
		cancel()
		close(release)

		select {
		case err := <-done:
			if !errors.Is(err, context.Canceled) || sleptFirst.Load() {
				t.Fatalf("expected context.Canceled abort, slept=%v err=%v", sleptFirst.Load(), err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for cancelled SleepPane")
		}
		if exitCalls.Load() != 0 || mgr.IsSleeping("t1") {
			t.Fatalf("expected no graceful exit on cancel, exitCalls=%d sleeping=%v", exitCalls.Load(), mgr.IsSleeping("t1"))
		}

		// Subsequent SleepPane must succeed (in-flight lock released).
		st, slept, err := mgr.SleepPane(t.Context(), cand, false)
		if err != nil || !slept || !st.Sleeping || exitCalls.Load() != 1 {
			t.Fatalf("expected future SleepPane to succeed, st=%+v slept=%v err=%v exitCalls=%d", st, slept, err, exitCalls.Load())
		}
	})

	t.Run("child_check_error", func(t *testing.T) {
		clock := newSyncClock(time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC))
		entered := make(chan struct{})
		release := make(chan struct{})
		probeErr := errors.New("process table unavailable")
		var checkCalls atomic.Int32
		var exitCalls atomic.Int32

		mgr := newAutoSleepManager(t, clock, SleepOps{
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				if checkCalls.Add(1) == 1 {
					close(entered)
					<-release
					return false, probeErr
				}
				return false, nil
			},
			SendGracefulExit: func(_ context.Context, _, _ string) error {
				exitCalls.Add(1)
				return nil
			},
		})

		cand := SleepCandidate{Address: "t1", Agent: "claude", LastActivityAt: clock.Now().Add(-1 * time.Hour)}
		done := make(chan error, 1)
		var sleptFirst atomic.Bool
		go func() {
			_, slept, err := mgr.SleepPane(t.Context(), cand, false)
			sleptFirst.Store(slept)
			done <- err
		}()

		waitForSignal(t, entered, "child check entry")
		close(release)

		select {
		case err := <-done:
			if !errors.Is(err, probeErr) || sleptFirst.Load() {
				t.Fatalf("expected probeErr abort, slept=%v err=%v", sleptFirst.Load(), err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for errored SleepPane")
		}
		if exitCalls.Load() != 0 || mgr.IsSleeping("t1") {
			t.Fatalf("expected no graceful exit on probe error, exitCalls=%d sleeping=%v", exitCalls.Load(), mgr.IsSleeping("t1"))
		}

		// Subsequent SleepPane must succeed (in-flight lock released).
		st, slept, err := mgr.SleepPane(t.Context(), cand, false)
		if err != nil || !slept || !st.Sleeping || exitCalls.Load() != 1 {
			t.Fatalf("expected future SleepPane to succeed, st=%+v slept=%v err=%v exitCalls=%d", st, slept, err, exitCalls.Load())
		}
	})

	t.Run("wake_pane_during_child_check", func(t *testing.T) {
		clock := newSyncClock(time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC))
		entered := make(chan struct{})
		release := make(chan struct{})
		var checkCalls atomic.Int32
		var exitCalls atomic.Int32
		var wakeTerminalCalls atomic.Int32

		mgr := newAutoSleepManager(t, clock, SleepOps{
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				if checkCalls.Add(1) == 1 {
					close(entered)
					<-release
				}
				return false, nil
			},
			SendGracefulExit: func(_ context.Context, _, _ string) error {
				exitCalls.Add(1)
				return nil
			},
			WakeTerminal: func(_ context.Context, _ SleepPaneState, _ string) error {
				wakeTerminalCalls.Add(1)
				return nil
			},
		})

		cand := SleepCandidate{Address: "t1", Agent: "claude", LastActivityAt: clock.Now().Add(-1 * time.Hour)}
		done := make(chan error, 1)
		var sleptFirst atomic.Bool
		go func() {
			_, slept, err := mgr.SleepPane(t.Context(), cand, false)
			sleptFirst.Store(slept)
			done <- err
		}()

		waitForSignal(t, entered, "child check entry")
		_, didWake, wakeErr := mgr.WakePane(t.Context(), "t1", "resume")
		if wakeErr != nil || didWake {
			t.Fatalf("expected WakePane during in-flight sleep to abort without WakeTerminal, didWake=%v err=%v", didWake, wakeErr)
		}
		close(release)

		select {
		case err := <-done:
			if err != nil || sleptFirst.Load() {
				t.Fatalf("expected WakePane to abort SleepPane cleanly, slept=%v err=%v", sleptFirst.Load(), err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for WakePane-aborted SleepPane")
		}
		if exitCalls.Load() != 0 || wakeTerminalCalls.Load() != 0 || mgr.IsSleeping("t1") {
			t.Fatalf("expected zero exit/wake RPCs and non-sleeping pane, exitCalls=%d wakeCalls=%d sleeping=%v",
				exitCalls.Load(), wakeTerminalCalls.Load(), mgr.IsSleeping("t1"))
		}

		// Anti-flicker carry window holds for 60s, then future SleepPane succeeds.
		clock.Advance(30 * time.Second)
		if _, slept, err := mgr.SleepPane(t.Context(), cand, false); err != nil || slept || exitCalls.Load() != 0 {
			t.Fatalf("expected wake carry window to suppress immediate re-sleep, slept=%v err=%v exitCalls=%d", slept, err, exitCalls.Load())
		}
		clock.Advance(31 * time.Second)
		st, slept, err := mgr.SleepPane(t.Context(), cand, false)
		if err != nil || !slept || !st.Sleeping || exitCalls.Load() != 1 {
			t.Fatalf("expected future SleepPane to succeed after wake carry, st=%+v slept=%v err=%v exitCalls=%d", st, slept, err, exitCalls.Load())
		}
	})

	t.Run("prune_during_child_check", func(t *testing.T) {
		clock := newSyncClock(time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC))
		entered := make(chan struct{})
		release := make(chan struct{})
		var checkCalls atomic.Int32
		var exitCalls atomic.Int32

		mgr := newAutoSleepManager(t, clock, SleepOps{
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				if checkCalls.Add(1) == 1 {
					close(entered)
					<-release
				}
				return false, nil
			},
			SendGracefulExit: func(_ context.Context, _, _ string) error {
				exitCalls.Add(1)
				return nil
			},
		})

		cand := SleepCandidate{Address: "t1", Agent: "claude", LastActivityAt: clock.Now().Add(-1 * time.Hour)}
		done := make(chan error, 1)
		var sleptFirst atomic.Bool
		go func() {
			_, slept, err := mgr.SleepPane(t.Context(), cand, false)
			sleptFirst.Store(slept)
			done <- err
		}()

		waitForSignal(t, entered, "child check entry")
		// Prune drops t1 as no longer live; singleflight must still block a second concurrent caller.
		mgr.Prune(map[string]struct{}{"t-other": {}})
		if _, sleptDup, errDup := mgr.SleepPane(t.Context(), cand, false); errDup != nil || sleptDup {
			t.Fatalf("expected concurrent SleepPane after Prune still blocked by singleflight, slept=%v err=%v", sleptDup, errDup)
		}
		close(release)

		select {
		case err := <-done:
			if err != nil || sleptFirst.Load() {
				t.Fatalf("expected Prune to abort SleepPane cleanly, slept=%v err=%v", sleptFirst.Load(), err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for pruned SleepPane")
		}
		if exitCalls.Load() != 0 || mgr.IsSleeping("t1") {
			t.Fatalf("expected no graceful exit after Prune, exitCalls=%d sleeping=%v", exitCalls.Load(), mgr.IsSleeping("t1"))
		}
		if _, tracked := mgr.PaneState("t1"); tracked {
			t.Fatal("expected pruned pane not to be resurrected in panes map")
		}

		// Reusing the address later must succeed (in-flight lock released).
		st, slept, err := mgr.SleepPane(t.Context(), cand, false)
		if err != nil || !slept || !st.Sleeping || exitCalls.Load() != 1 {
			t.Fatalf("expected future SleepPane to succeed after Prune, st=%+v slept=%v err=%v exitCalls=%d", st, slept, err, exitCalls.Load())
		}
	})

	t.Run("viewed_during_child_check", func(t *testing.T) {
		clock := newSyncClock(time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC))
		entered := make(chan struct{})
		release := make(chan struct{})
		var viewed atomic.Bool
		var checkCalls atomic.Int32
		var exitCalls atomic.Int32

		mgr := newAutoSleepManager(t, clock, SleepOps{
			IsViewed: func(address string) bool {
				return address == "t1" && viewed.Load()
			},
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				if checkCalls.Add(1) == 1 {
					close(entered)
					<-release
				}
				return false, nil
			},
			SendGracefulExit: func(_ context.Context, _, _ string) error {
				exitCalls.Add(1)
				return nil
			},
		})

		cand := SleepCandidate{Address: "t1", Agent: "claude", LastActivityAt: clock.Now().Add(-1 * time.Hour)}
		done := make(chan error, 1)
		var sleptFirst atomic.Bool
		go func() {
			_, slept, err := mgr.SleepPane(t.Context(), cand, false)
			sleptFirst.Store(slept)
			done <- err
		}()

		waitForSignal(t, entered, "child check entry")
		viewed.Store(true)
		close(release)

		select {
		case err := <-done:
			if err != nil || sleptFirst.Load() {
				t.Fatalf("expected viewer attach during child check to abort cleanly, slept=%v err=%v", sleptFirst.Load(), err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for viewer-aborted SleepPane")
		}
		if exitCalls.Load() != 0 || mgr.IsSleeping("t1") {
			t.Fatalf("expected no graceful exit when viewed attached during child check, exitCalls=%d sleeping=%v", exitCalls.Load(), mgr.IsSleeping("t1"))
		}

		// Once viewer detaches, subsequent SleepPane must succeed.
		viewed.Store(false)
		st, slept, err := mgr.SleepPane(t.Context(), cand, false)
		if err != nil || !slept || !st.Sleeping || exitCalls.Load() != 1 {
			t.Fatalf("expected future SleepPane to succeed after viewer detach, st=%+v slept=%v err=%v exitCalls=%d", st, slept, err, exitCalls.Load())
		}
	})

	t.Run("panic_in_child_check_releases_lock", func(t *testing.T) {
		clock := newSyncClock(time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC))
		var checkCalls atomic.Int32
		var exitCalls atomic.Int32

		mgr := newAutoSleepManager(t, clock, SleepOps{
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				if checkCalls.Add(1) == 1 {
					panic("simulated probe panic")
				}
				return false, nil
			},
			SendGracefulExit: func(_ context.Context, _, _ string) error {
				exitCalls.Add(1)
				return nil
			},
		})

		cand := SleepCandidate{Address: "t1", Agent: "claude", LastActivityAt: clock.Now().Add(-1 * time.Hour)}
		var recovered any
		func() {
			defer func() { recovered = recover() }()
			_, _, _ = mgr.SleepPane(t.Context(), cand, false)
		}()
		if recovered == nil {
			t.Fatal("expected panic from HasActiveChildProcess to propagate")
		}
		if exitCalls.Load() != 0 || mgr.IsSleeping("t1") {
			t.Fatalf("expected no graceful exit after panic, exitCalls=%d sleeping=%v", exitCalls.Load(), mgr.IsSleeping("t1"))
		}

		// Subsequent SleepPane must succeed (defer released the in-flight lock).
		st, slept, err := mgr.SleepPane(t.Context(), cand, false)
		if err != nil || !slept || !st.Sleeping || exitCalls.Load() != 1 {
			t.Fatalf("expected future SleepPane to succeed after panic recovery, st=%+v slept=%v err=%v exitCalls=%d", st, slept, err, exitCalls.Load())
		}
	})
}
