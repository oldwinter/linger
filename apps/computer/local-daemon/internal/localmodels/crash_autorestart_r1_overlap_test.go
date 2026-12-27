package localmodels

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// P1-5 (backend): a manual load held in flight reserves the model; refreshing
// the old failed row and firing the old timer cannot start a second load.
func TestCrashAutoRestartManualBackendLoadBlocksAutomaticOverlap(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
	release := make(chan struct{})
	entered := make(chan struct{}, 1)
	backend.loadFn = func(_ context.Context, id string) error {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release
		backend.SetModel(backendModelRow(id, "loaded", "", ""))
		return nil
	}
	lib := newBackendCrashLibrary(t, backend, clock, timers)
	lib.Refresh(context.Background())
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)

	done := make(chan error, 1)
	go func() {
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: testModel}, soon())
		if !answered {
			done <- errors.New("manual load unanswered")
			return
		}
		if refusal != nil {
			done <- errors.New("manual load refused: " + refusal.Code)
			return
		}
		done <- nil
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("manual backend load never entered")
	}
	if !tm.Stopped() {
		t.Fatal("manual admission did not cancel pending automatic timer")
	}
	// Refresh the old failed row while the manual load is held: no new
	// automatic restart may be scheduled behind the reservation.
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	if timers.count() != 1 {
		t.Fatalf("timers=%d, want 1 (no automatic scheduling during manual load)", timers.count())
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if got := backend.LoadCallCount(); got != 1 {
		t.Fatalf("backend load calls = %d, want exactly 1 (manual only)", got)
	}
	waitFor(t, "manual load settled loaded", func() bool {
		row := modelState(*lib.Snapshot(), testModel)
		return row != nil && row.State == "loaded"
	})
}

// P1-5 (legacy): a manual child blocked before first output reserves the
// model; the old timer cannot spawn a concurrent load.
func TestCrashAutoRestartManualLegacyLoadBlocksAutomaticOverlap(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: statusJSON(model(testModel, "idle")),
	})
	gate := filepath.Join(fake.state, "load-gate")
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(gate) })
	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: progressLine(testModel, "load", 0, 2), WaitFile: "load-gate"},
			{Line: resultLine(testModel)},
		},
		StatusAfter: statusJSON(model(testModel, "loaded")),
	})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib, _ := newCrashTestLibrary(t, fake, clock, timers)

	lib.Refresh(context.Background())
	fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", "engine died")))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)

	done := make(chan error, 1)
	go func() {
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: testModel}, soon())
		if !answered {
			done <- errors.New("manual load unanswered")
			return
		}
		if refusal != nil {
			done <- errors.New("manual load refused: " + refusal.Code)
			return
		}
		done <- nil
	}()
	// Manual child has started but printed nothing (blocked before first
	// progress line): the reservation must already exclude automation.
	waitFor(t, "manual legacy load child started", func() bool {
		return len(callsWithPrefix(fake, "load "+testModel+" ")) >= 1
	})
	lib.Refresh(context.Background())
	if timers.count() != 1 {
		t.Fatalf("timers=%d, want 1 (no automatic scheduling during manual child)", timers.count())
	}
	clock.Advance(5 * time.Second)
	tm.Fire(clock.Now())
	time.Sleep(40 * time.Millisecond)
	if loads := callsWithPrefix(fake, "load "+testModel+" "); len(loads) != 1 {
		t.Fatalf("overlapping load spawned while manual child blocked: %v", loads)
	}
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	waitFor(t, "manual legacy load settled loaded", func() bool {
		row := modelState(*lib.Snapshot(), testModel)
		return row != nil && row.State == "loaded"
	})
	if loads := callsWithPrefix(fake, "load "+testModel+" "); len(loads) != 1 {
		t.Fatalf("expected exactly 1 load call, got %v", loads)
	}
}

// P1-6: a manual load whose settled refresh publishes "failed" must not
// reset the breaker (reset only on confirmed settled loaded).
func TestCrashAutoRestartManualSuccessPublishingFailedDoesNotResetBreaker(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
	var attempts int32
	var mu sync.Mutex
	backend.loadFn = func(_ context.Context, id string) error {
		mu.Lock()
		attempts++
		n := attempts
		mu.Unlock()
		if n == 1 {
			backend.SetModel(backendModelRow(id, "failed", "ENGINE_START_FAILED", "transient startup failure"))
			return errors.New("transient startup failure")
		}
		// Manual load "succeeds" but publishes failed on settled refresh.
		backend.SetModel(backendModelRow(id, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
		return nil
	}
	lib := newBackendCrashLibrary(t, backend, clock, timers)
	lib.Refresh(context.Background())
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm1 := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm1.Fire(clock.Now())
	tm2 := timers.waitNext(t)
	if st := lib.CrashAutoRestartStatus(testModel); st.AttemptsInWindow != 1 {
		t.Fatalf("precondition attempts=%d, want 1", st.AttemptsInWindow)
	}

	refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: testModel}, soon())
	if !answered || refusal != nil {
		t.Fatalf("manual load = (%+v, %v), want accepted", refusal, answered)
	}
	st := lib.CrashAutoRestartStatus(testModel)
	if st.AttemptsInWindow != 1 {
		t.Fatalf("breaker budget reset by failed-publishing manual load: %+v (want AttemptsInWindow=1)", st)
	}
	_ = tm2
}

// P1-6 + P2-1: an automatic ensure success does not reset an open circuit,
// but continued stability probes close it after the stability window.
func TestCrashAutoRestartEnsureDoesNotResetBreakerButStabilityDoes(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
	var failLoad atomic.Bool
	failLoad.Store(true)
	backend.loadFn = func(_ context.Context, id string) error {
		if failLoad.Load() {
			backend.SetModel(backendModelRow(id, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
			return errors.New("engine crashed")
		}
		backend.SetModel(backendModelRow(id, "loaded", "", ""))
		return nil
	}
	lib := newBackendCrashLibrary(t, backend, clock, timers)
	lib.Refresh(context.Background())
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	for _, backoff := range []time.Duration{2 * time.Second, 6 * time.Second, 18 * time.Second} {
		tm := timers.waitNext(t)
		clock.Advance(backoff)
		tm.Fire(clock.Now())
	}
	waitFor(t, "circuit open", func() bool {
		return lib.CrashAutoRestartStatus(testModel).CircuitOpen
	})

	// Automatic ensure succeeds in loading the model: breaker must stay
	// open (only explicit manual success or verified stability resets).
	failLoad.Store(false)
	backend.SetModel(backendModelRow(testModel, "idle", "", ""))
	if err := lib.EnsureLoadedByID(context.Background(), testModel); err != nil {
		t.Fatalf("EnsureLoadedByID: %v", err)
	}
	st := lib.CrashAutoRestartStatus(testModel)
	if !st.CircuitOpen || st.AttemptsInWindow != 3 {
		t.Fatalf("automatic ensure reset the breaker: %+v (want open, 3 attempts)", st)
	}
	if !st.EverLoaded {
		t.Fatalf("confirmed loaded ensure must set EverLoaded: %+v", st)
	}

	// P2-1: probes continue while the circuit is open; after >=60s healthy
	// the breaker closes/resets.
	clock.Advance(61 * time.Second)
	lib.checkLoadedModelsHealthForAutoRestart()
	st = lib.CrashAutoRestartStatus(testModel)
	if st.CircuitOpen || st.AttemptsInWindow != 0 {
		t.Fatalf("stability probe at +61s did not close breaker: %+v", st)
	}
}

// P1-9: an injected clock a day behind/ahead must not expire real I/O
// deadlines (attempt 1 succeeds on both paths).
func TestCrashAutoRestartInjectedClockOffsetDoesNotExpireIO(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		base time.Time
	}{
		{name: "clock_one_day_behind", base: time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)},
		{name: "clock_one_day_ahead", base: time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)},
	} {
		t.Run(tc.name+"_backend", func(t *testing.T) {
			clock := newTestClock(tc.base)
			timers := newFakeCrashTimerFactory()
			backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
			lib := newBackendCrashLibrary(t, backend, clock, timers)
			lib.Refresh(context.Background())
			backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
			lib.Refresh(context.Background())
			tm := timers.waitNext(t)
			clock.Advance(2 * time.Second)
			tm.Fire(clock.Now())
			waitFor(t, "recovery with offset clock (backend)", func() bool {
				row := modelState(*lib.Snapshot(), testModel)
				st := lib.CrashAutoRestartStatus(testModel)
				return row != nil && row.State == "loaded" && !st.PendingRestart && st.AttemptsInWindow == 1
			})
		})
		t.Run(tc.name+"_legacy", func(t *testing.T) {
			fake := newFakeTool(t)
			fake.write("status.json", status(model(testModel, "loaded")))
			fake.script("unload", fakeScript{
				Lines:       []fakeLine{{Line: resultLine(testModel)}},
				StatusAfter: statusJSON(model(testModel, "idle")),
			})
			fake.script("load", fakeScript{
				Lines:       []fakeLine{{Line: progressLine(testModel, "load", 0, 2)}, {Line: resultLine(testModel)}},
				StatusAfter: statusJSON(model(testModel, "loaded")),
			})
			clock := newTestClock(tc.base)
			timers := newFakeCrashTimerFactory()
			lib, _ := newCrashTestLibrary(t, fake, clock, timers)
			lib.Refresh(context.Background())
			fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", "engine process exited unexpectedly")))
			lib.Refresh(context.Background())
			tm := timers.waitNext(t)
			clock.Advance(2 * time.Second)
			tm.Fire(clock.Now())
			waitFor(t, "recovery with offset clock (legacy)", func() bool {
				row := modelState(*lib.Snapshot(), testModel)
				st := lib.CrashAutoRestartStatus(testModel)
				return row != nil && row.State == "loaded" && !st.PendingRestart && st.AttemptsInWindow == 1
			})
		})
	}
}
