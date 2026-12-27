package lifecycle

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const testWaitTimeout = 5 * time.Second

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

type testBarrier struct {
	ch   chan struct{}
	once sync.Once
}

func newTestBarrier(t *testing.T) *testBarrier {
	t.Helper()
	b := &testBarrier{ch: make(chan struct{})}
	t.Cleanup(b.Release)
	return b
}

func (b *testBarrier) Release() {
	b.once.Do(func() { close(b.ch) })
}

func (b *testBarrier) Wait() {
	<-b.ch
}

func (b *testBarrier) Signal() <-chan struct{} {
	return b.ch
}

type sleepCallResult struct {
	state SleepPaneState
	slept bool
	err   error
}

func waitForSignal(t *testing.T, ch <-chan struct{}, desc string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(testWaitTimeout):
		t.Fatalf("timed out waiting for %s", desc)
	}
}

func waitForGroup(t *testing.T, wg *sync.WaitGroup, desc string) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	waitForSignal(t, done, desc)
}

func waitForSleepResult(t *testing.T, ch <-chan sleepCallResult, desc string) sleepCallResult {
	t.Helper()
	select {
	case res := <-ch:
		return res
	case <-time.After(testWaitTimeout):
		t.Fatalf("timed out waiting for %s", desc)
		return sleepCallResult{}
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

	enteredCheck := newTestBarrier(t)
	releaseCheck := newTestBarrier(t)
	enteredExit := newTestBarrier(t)
	releaseExit := newTestBarrier(t)

	var checkCalls atomic.Int32
	var exitCalls atomic.Int32

	mgr := newAutoSleepManager(t, clock, SleepOps{
		HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
			checkCalls.Add(1)
			enteredCheck.Release()
			releaseCheck.Wait()
			return false, nil
		},
		SendGracefulExit: func(_ context.Context, _, _ string) error {
			exitCalls.Add(1)
			enteredExit.Release()
			releaseExit.Wait()
			return nil
		},
	})

	cand := SleepCandidate{
		Address:        "t1",
		Agent:          "claude",
		LastActivityAt: clock.Now().Add(-1 * time.Hour),
	}

	// Launch Wave A (8 concurrent callers) while HasActiveChildProcess blocks.
	const waveACount = 8
	startWaveA := newTestBarrier(t)
	waveAResults := make(chan sleepCallResult, waveACount)
	var waveAWG sync.WaitGroup
	for range waveACount {
		waveAWG.Add(1)
		go func() {
			defer waveAWG.Done()
			startWaveA.Wait()
			st, slept, err := mgr.SleepPane(t.Context(), cand, false)
			waveAResults <- sleepCallResult{state: st, slept: slept, err: err}
		}()
	}

	startWaveA.Release()
	waitForSignal(t, enteredCheck.Signal(), "winner to enter HasActiveChildProcess")

	// All waveACount-1 losers must return immediately without blocking on the winner.
	for i := range waveACount - 1 {
		res := waitForSleepResult(t, waveAResults, "wave A loser to exit while winner is in HasActiveChildProcess")
		if res.err != nil || res.slept {
			t.Fatalf("wave A loser %d unexpected result: slept=%v err=%v", i, res.slept, res.err)
		}
	}

	// Let the winner proceed into SendGracefulExit and block there.
	releaseCheck.Release()
	waitForSignal(t, enteredExit.Signal(), "winner to enter SendGracefulExit")

	// Launch Wave B (8 more concurrent callers) while SendGracefulExit blocks.
	const waveBCount = 8
	startWaveB := newTestBarrier(t)
	waveBResults := make(chan sleepCallResult, waveBCount)
	var waveBWG sync.WaitGroup
	for range waveBCount {
		waveBWG.Add(1)
		go func() {
			defer waveBWG.Done()
			startWaveB.Wait()
			st, slept, err := mgr.SleepPane(t.Context(), cand, false)
			waveBResults <- sleepCallResult{state: st, slept: slept, err: err}
		}()
	}

	startWaveB.Release()
	waitForGroup(t, &waveBWG, "wave B callers during SendGracefulExit")
	close(waveBResults)
	for res := range waveBResults {
		if res.err != nil || res.slept {
			t.Fatalf("wave B caller during SendGracefulExit returned unexpected result: slept=%v err=%v", res.slept, res.err)
		}
	}

	// Release the winner and verify its result.
	releaseExit.Release()
	waitForGroup(t, &waveAWG, "wave A winner to complete")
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

	enteredA := newTestBarrier(t)
	releaseA := newTestBarrier(t)
	var exitA atomic.Int32
	var exitB atomic.Int32

	mgr := newAutoSleepManager(t, clock, SleepOps{
		HasActiveChildProcess: func(_ context.Context, address string) (bool, error) {
			if address == "t-a" {
				enteredA.Release()
				releaseA.Wait()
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

	doneA := make(chan sleepCallResult, 1)
	go func() {
		st, slept, err := mgr.SleepPane(t.Context(), candA, false)
		doneA <- sleepCallResult{state: st, slept: slept, err: err}
	}()

	waitForSignal(t, enteredA.Signal(), "t-a to block in HasActiveChildProcess")

	// Pane B must complete end-to-end while Pane A is still blocked; run under a
	// bounded wait so accidental serialization fails fast instead of hanging.
	doneB := make(chan sleepCallResult, 1)
	go func() {
		st, slept, err := mgr.SleepPane(t.Context(), candB, false)
		doneB <- sleepCallResult{state: st, slept: slept, err: err}
	}()
	resB := waitForSleepResult(t, doneB, "pane B to sleep while pane A is blocked")
	if resB.err != nil || !resB.slept || !resB.state.Sleeping {
		t.Fatalf("expected pane B to sleep while pane A is blocked, res=%+v", resB)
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
	releaseA.Release()
	resA := waitForSleepResult(t, doneA, "pane A to finish sleeping")
	if resA.err != nil || !resA.slept {
		t.Fatalf("expected pane A to finish sleeping, res=%+v", resA)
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

	enteredCheck := newTestBarrier(t)
	releaseCheck := newTestBarrier(t)
	var checkCalls atomic.Int32
	var exitCalls atomic.Int32

	mgr := newAutoSleepManager(t, clock, SleepOps{
		HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
			if checkCalls.Add(1) == 1 {
				enteredCheck.Release()
				releaseCheck.Wait()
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

	done := make(chan sleepCallResult, 1)
	go func() {
		st, slept, err := mgr.SleepPane(t.Context(), cand, false)
		done <- sleepCallResult{state: st, slept: slept, err: err}
	}()

	waitForSignal(t, enteredCheck.Signal(), "HasActiveChildProcess entry")
	mgr.RecordTypedInto("t1")
	releaseCheck.Release()

	res := waitForSleepResult(t, done, "SleepPane abort after typing")
	if res.err != nil || res.slept || res.state.Sleeping {
		t.Fatalf("expected typing during child check to abort cleanly, res=%+v", res)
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
		entered := newTestBarrier(t)
		release := newTestBarrier(t)
		var checkCalls atomic.Int32
		var exitCalls atomic.Int32

		mgr := newAutoSleepManager(t, clock, SleepOps{
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				if checkCalls.Add(1) == 1 {
					entered.Release()
					release.Wait()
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
		done := make(chan sleepCallResult, 1)
		go func() {
			st, slept, err := mgr.SleepPane(ctx, cand, false)
			done <- sleepCallResult{state: st, slept: slept, err: err}
		}()

		waitForSignal(t, entered.Signal(), "child check entry")
		cancel()
		release.Release()

		res := waitForSleepResult(t, done, "cancelled SleepPane")
		if !errors.Is(res.err, context.Canceled) || res.slept {
			t.Fatalf("expected context.Canceled abort, res=%+v", res)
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
		entered := newTestBarrier(t)
		release := newTestBarrier(t)
		probeErr := errors.New("process table unavailable")
		var checkCalls atomic.Int32
		var exitCalls atomic.Int32

		mgr := newAutoSleepManager(t, clock, SleepOps{
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				if checkCalls.Add(1) == 1 {
					entered.Release()
					release.Wait()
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
		done := make(chan sleepCallResult, 1)
		go func() {
			st, slept, err := mgr.SleepPane(t.Context(), cand, false)
			done <- sleepCallResult{state: st, slept: slept, err: err}
		}()

		waitForSignal(t, entered.Signal(), "child check entry")
		release.Release()

		res := waitForSleepResult(t, done, "errored SleepPane")
		if !errors.Is(res.err, probeErr) || res.slept {
			t.Fatalf("expected probeErr abort, res=%+v", res)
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
		entered := newTestBarrier(t)
		release := newTestBarrier(t)
		var checkCalls atomic.Int32
		var exitCalls atomic.Int32
		var wakeTerminalCalls atomic.Int32

		mgr := newAutoSleepManager(t, clock, SleepOps{
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				if checkCalls.Add(1) == 1 {
					entered.Release()
					release.Wait()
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
		done := make(chan sleepCallResult, 1)
		go func() {
			st, slept, err := mgr.SleepPane(t.Context(), cand, false)
			done <- sleepCallResult{state: st, slept: slept, err: err}
		}()

		waitForSignal(t, entered.Signal(), "child check entry")
		_, didWake, wakeErr := mgr.WakePane(t.Context(), "t1", "resume")
		if wakeErr != nil || didWake {
			t.Fatalf("expected WakePane during in-flight sleep to abort without WakeTerminal, didWake=%v err=%v", didWake, wakeErr)
		}
		release.Release()

		res := waitForSleepResult(t, done, "WakePane-aborted SleepPane")
		if res.err != nil || res.slept {
			t.Fatalf("expected WakePane to abort SleepPane cleanly, res=%+v", res)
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
		entered := newTestBarrier(t)
		release := newTestBarrier(t)
		var checkCalls atomic.Int32
		var exitCalls atomic.Int32

		mgr := newAutoSleepManager(t, clock, SleepOps{
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				if checkCalls.Add(1) == 1 {
					entered.Release()
					release.Wait()
				}
				return false, nil
			},
			SendGracefulExit: func(_ context.Context, _, _ string) error {
				exitCalls.Add(1)
				return nil
			},
		})

		cand := SleepCandidate{Address: "t1", Agent: "claude", LastActivityAt: clock.Now().Add(-1 * time.Hour)}
		done := make(chan sleepCallResult, 1)
		go func() {
			st, slept, err := mgr.SleepPane(t.Context(), cand, false)
			done <- sleepCallResult{state: st, slept: slept, err: err}
		}()

		waitForSignal(t, entered.Signal(), "child check entry")
		// Prune drops t1 as no longer live; singleflight must still block a second concurrent caller.
		mgr.Prune(map[string]struct{}{"t-other": {}})
		if _, sleptDup, errDup := mgr.SleepPane(t.Context(), cand, false); errDup != nil || sleptDup {
			t.Fatalf("expected concurrent SleepPane after Prune still blocked by singleflight, slept=%v err=%v", sleptDup, errDup)
		}
		release.Release()

		res := waitForSleepResult(t, done, "pruned SleepPane")
		if res.err != nil || res.slept {
			t.Fatalf("expected Prune to abort SleepPane cleanly, res=%+v", res)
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
		entered := newTestBarrier(t)
		release := newTestBarrier(t)
		var viewed atomic.Bool
		var checkCalls atomic.Int32
		var exitCalls atomic.Int32

		mgr := newAutoSleepManager(t, clock, SleepOps{
			IsViewed: func(address string) bool {
				return address == "t1" && viewed.Load()
			},
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				if checkCalls.Add(1) == 1 {
					entered.Release()
					release.Wait()
				}
				return false, nil
			},
			SendGracefulExit: func(_ context.Context, _, _ string) error {
				exitCalls.Add(1)
				return nil
			},
		})

		cand := SleepCandidate{Address: "t1", Agent: "claude", LastActivityAt: clock.Now().Add(-1 * time.Hour)}
		done := make(chan sleepCallResult, 1)
		go func() {
			st, slept, err := mgr.SleepPane(t.Context(), cand, false)
			done <- sleepCallResult{state: st, slept: slept, err: err}
		}()

		waitForSignal(t, entered.Signal(), "child check entry")
		viewed.Store(true)
		release.Release()

		res := waitForSleepResult(t, done, "viewer-aborted SleepPane")
		if res.err != nil || res.slept {
			t.Fatalf("expected viewer attach during child check to abort cleanly, res=%+v", res)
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

// TestSleepPaneCancelDuringIsViewedAbortsBeforeExitAndCommit verifies that
// context cancellation observed while the pre-exit (2nd) or pre-commit (3rd)
// IsViewed callback is blocked aborts with ctx.Err() without dispatching
// SendGracefulExit or committing IsSleeping=true.
func TestSleepPaneCancelDuringIsViewedAbortsBeforeExitAndCommit(t *testing.T) {
	t.Run("cancel_during_second_is_viewed_skips_graceful_exit", func(t *testing.T) {
		clock := newSyncClock(time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC))
		enteredSecondView := newTestBarrier(t)
		releaseSecondView := newTestBarrier(t)
		var isViewedCalls atomic.Int32
		var exitCalls atomic.Int32

		mgr := newAutoSleepManager(t, clock, SleepOps{
			IsViewed: func(_ string) bool {
				if isViewedCalls.Add(1) == 2 {
					enteredSecondView.Release()
					releaseSecondView.Wait()
				}
				return false
			},
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				return false, nil
			},
			SendGracefulExit: func(_ context.Context, _, _ string) error {
				exitCalls.Add(1)
				return nil
			},
		})

		cand := SleepCandidate{Address: "t1", Agent: "claude", LastActivityAt: clock.Now().Add(-1 * time.Hour)}
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan sleepCallResult, 1)
		go func() {
			st, slept, err := mgr.SleepPane(ctx, cand, false)
			done <- sleepCallResult{state: st, slept: slept, err: err}
		}()

		waitForSignal(t, enteredSecondView.Signal(), "2nd IsViewed entry before SendGracefulExit")
		cancel()
		releaseSecondView.Release()

		res := waitForSleepResult(t, done, "SleepPane abort after cancel during 2nd IsViewed")
		if !errors.Is(res.err, context.Canceled) || res.slept || res.state.Sleeping {
			t.Fatalf("expected context.Canceled abort before SendGracefulExit, res=%+v", res)
		}
		if exitCalls.Load() != 0 || mgr.IsSleeping("t1") {
			t.Fatalf("expected zero SendGracefulExit calls and non-sleeping pane, exitCalls=%d sleeping=%v",
				exitCalls.Load(), mgr.IsSleeping("t1"))
		}

		// Subsequent SleepPane with a live context must succeed (in-flight lock released).
		st, slept, err := mgr.SleepPane(t.Context(), cand, false)
		if err != nil || !slept || !st.Sleeping || exitCalls.Load() != 1 {
			t.Fatalf("expected future SleepPane to succeed, st=%+v slept=%v err=%v exitCalls=%d",
				st, slept, err, exitCalls.Load())
		}
	})

	t.Run("cancel_during_third_is_viewed_skips_commit", func(t *testing.T) {
		clock := newSyncClock(time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC))
		enteredThirdView := newTestBarrier(t)
		releaseThirdView := newTestBarrier(t)
		var isViewedCalls atomic.Int32
		var exitCalls atomic.Int32

		mgr := newAutoSleepManager(t, clock, SleepOps{
			IsViewed: func(_ string) bool {
				if isViewedCalls.Add(1) == 3 {
					enteredThirdView.Release()
					releaseThirdView.Wait()
				}
				return false
			},
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				return false, nil
			},
			SendGracefulExit: func(_ context.Context, _, _ string) error {
				exitCalls.Add(1)
				return nil
			},
		})

		cand := SleepCandidate{Address: "t1", Agent: "claude", LastActivityAt: clock.Now().Add(-1 * time.Hour)}
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan sleepCallResult, 1)
		go func() {
			st, slept, err := mgr.SleepPane(ctx, cand, false)
			done <- sleepCallResult{state: st, slept: slept, err: err}
		}()

		waitForSignal(t, enteredThirdView.Signal(), "3rd IsViewed entry before commit")
		if got := exitCalls.Load(); got != 1 {
			t.Fatalf("expected SendGracefulExit called once before 3rd IsViewed, got %d", got)
		}
		cancel()
		releaseThirdView.Release()

		res := waitForSleepResult(t, done, "SleepPane abort after cancel during 3rd IsViewed")
		if !errors.Is(res.err, context.Canceled) || res.slept || res.state.Sleeping {
			t.Fatalf("expected context.Canceled abort before commit, res=%+v", res)
		}
		if mgr.IsSleeping("t1") {
			t.Fatal("expected IsSleeping(t1) == false when cancelled during 3rd IsViewed")
		}

		// Subsequent SleepPane with a live context must succeed (in-flight lock released).
		st, slept, err := mgr.SleepPane(t.Context(), cand, false)
		if err != nil || !slept || !st.Sleeping || exitCalls.Load() != 2 {
			t.Fatalf("expected future SleepPane to succeed, st=%+v slept=%v err=%v exitCalls=%d",
				st, slept, err, exitCalls.Load())
		}
	})
}

// TestWakePaneNowPanicDoesNotDeadlockMutex verifies that recovering a panic
// from an injected Now() callback during WakePane (while a sleep probe is in
// flight) or RecordTypedInto never leaves SleepManager.mu locked.
func TestWakePaneNowPanicDoesNotDeadlockMutex(t *testing.T) {
	clock := newSyncClock(time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC))
	enteredCheck := newTestBarrier(t)
	releaseCheck := newTestBarrier(t)
	var panicNextNow atomic.Bool
	var checkCalls atomic.Int32
	var exitCalls atomic.Int32

	mgr := NewSleepManager(SleepManagerOptions{
		StateDir: t.TempDir(),
		Now: func() time.Time {
			if panicNextNow.CompareAndSwap(true, false) {
				panic("simulated clock panic")
			}
			return clock.Now()
		},
		Ops: SleepOps{
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				if checkCalls.Add(1) == 1 {
					enteredCheck.Release()
					releaseCheck.Wait()
				}
				return false, nil
			},
			SendGracefulExit: func(_ context.Context, _, _ string) error {
				exitCalls.Add(1)
				return nil
			},
		},
	})
	if _, err := mgr.UpdateSettings(SleepSettings{
		AutoSleepEnabled:        true,
		IdleTimeoutSeconds:      300,
		RestShellTimeoutSeconds: 600,
	}); err != nil {
		t.Fatalf("UpdateSettings failed: %v", err)
	}

	cand := SleepCandidate{Address: "t1", Agent: "claude", LastActivityAt: clock.Now().Add(-1 * time.Hour)}
	doneFirst := make(chan sleepCallResult, 1)
	go func() {
		st, slept, err := mgr.SleepPane(t.Context(), cand, false)
		doneFirst <- sleepCallResult{state: st, slept: slept, err: err}
	}()

	waitForSignal(t, enteredCheck.Signal(), "HasActiveChildProcess entry before WakePane panic")

	// Trigger a panic inside Now() while WakePane holds m.mu on the in-flight abort branch.
	panicNextNow.Store(true)
	var recoveredWake any
	func() {
		defer func() { recoveredWake = recover() }()
		_, _, _ = mgr.WakePane(t.Context(), "t1", "resume")
	}()
	if recoveredWake == nil {
		t.Fatal("expected panic from WakePane Now() callback to propagate")
	}

	// Unblock SleepPane; if m.mu had leaked, SleepPane's recheck and defer cleanup would deadlock.
	releaseCheck.Release()
	resFirst := waitForSleepResult(t, doneFirst, "SleepPane cleanup after recovered WakePane panic")
	if resFirst.err != nil || resFirst.slept || resFirst.state.Sleeping {
		t.Fatalf("expected in-flight SleepPane aborted cleanly after WakePane panic, res=%+v", resFirst)
	}
	if exitCalls.Load() != 0 || mgr.IsSleeping("t1") {
		t.Fatalf("expected zero graceful exit calls after WakePane abort, exitCalls=%d sleeping=%v",
			exitCalls.Load(), mgr.IsSleeping("t1"))
	}

	// Verify RecordTypedInto panic recovery also releases m.mu cleanly.
	panicNextNow.Store(true)
	var recoveredTyped any
	func() {
		defer func() { recoveredTyped = recover() }()
		mgr.RecordTypedInto("t1")
	}()
	if recoveredTyped == nil {
		t.Fatal("expected panic from RecordTypedInto Now() callback to propagate")
	}

	// Subsequent SleepPane must complete without deadlocking.
	doneSecond := make(chan sleepCallResult, 1)
	go func() {
		st, slept, err := mgr.SleepPane(t.Context(), cand, false)
		doneSecond <- sleepCallResult{state: st, slept: slept, err: err}
	}()
	resSecond := waitForSleepResult(t, doneSecond, "subsequent SleepPane after recovered panics")
	if resSecond.err != nil || !resSecond.slept || !resSecond.state.Sleeping || !mgr.IsSleeping("t1") {
		t.Fatalf("expected subsequent SleepPane to succeed without deadlock, res=%+v sleeping=%v",
			resSecond, mgr.IsSleeping("t1"))
	}
	if got := exitCalls.Load(); got != 1 {
		t.Fatalf("expected 1 SendGracefulExit call after recovery, got %d", got)
	}
}
