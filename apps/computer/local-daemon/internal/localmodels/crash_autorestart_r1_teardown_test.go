package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// P1-1 (legacy): an accepted automatic load blocked after its first progress
// line is killed/reaped by Unload; releasing its gate afterwards cannot
// resurrect the model or rearm recovery.
func TestCrashAutoRestartLegacyLoadKilledByUnload(t *testing.T) {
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
			{Line: progressLine(testModel, "load", 0, 2)},
			{Line: resultLine(testModel), WaitFile: "load-gate"},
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
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())

	waitFor(t, "automatic legacy load started", func() bool {
		return len(callsWithPrefix(fake, "load "+testModel+" ")) >= 1
	})
	time.Sleep(80 * time.Millisecond) // let progress register the job

	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: testModel}, soon())
	if !answered || refusal != nil {
		t.Fatalf("unload during blocked automatic load = (%+v, %v), want accepted", refusal, answered)
	}
	// The child was killed on invalidation, before its gate is released.
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	time.Sleep(120 * time.Millisecond)

	row := modelState(*lib.Snapshot(), testModel)
	if row == nil || row.State == "loaded" {
		t.Fatalf("blocked automatic load wrote loaded after unload: %+v", row)
	}
	st := lib.CrashAutoRestartStatus(testModel)
	if st.DesiredLoaded || st.PendingRestart {
		t.Fatalf("recovery rearmed after killed load + unload: %+v", st)
	}
}

// P1-1 (legacy Close): Close kills the automatic child and returns without
// waiting for the blocked gate.
func TestCrashAutoRestartLegacyLoadKilledByClose(t *testing.T) {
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
			{Line: progressLine(testModel, "load", 0, 2)},
			{Line: resultLine(testModel), WaitFile: "load-gate"},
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
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	waitFor(t, "automatic legacy load started", func() bool {
		return len(callsWithPrefix(fake, "load "+testModel+" ")) >= 1
	})
	time.Sleep(80 * time.Millisecond)

	closeDone := make(chan struct{})
	go func() {
		defer close(closeDone)
		lib.Close()
	}()
	select {
	case <-closeDone:
	case <-time.After(8 * time.Second):
		t.Fatal("Close hung on blocked automatic load child (not killed/reaped)")
	}
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	time.Sleep(80 * time.Millisecond)
	st := lib.CrashAutoRestartStatus(testModel)
	if st.DesiredLoaded || st.PendingRestart {
		t.Fatalf("recovery rearmed after Close killed load: %+v", st)
	}
}

// P1-1 (backend): a backend load completing after cancellation (teardown)
// is reconciled by a corrective unload and cannot undo the unload.
func TestCrashAutoRestartBackendCompletionAfterUnloadReconciled(t *testing.T) {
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
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("automatic backend load never entered")
	}

	// Unload now waits for the worker to reconcile before acknowledging:
	// release the blocked load while the unload is in flight.
	unloadDone := make(chan error, 1)
	go func() {
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: testModel}, soon())
		if !answered {
			unloadDone <- errors.New("unload unanswered")
			return
		}
		if refusal != nil {
			unloadDone <- errors.New("unload refused: " + refusal.Code)
			return
		}
		unloadDone <- nil
	}()
	time.Sleep(200 * time.Millisecond)
	close(release)
	if err := <-unloadDone; err != nil {
		t.Fatal(err)
	}
	waitFor(t, "corrective unload after late backend completion", func() bool {
		row := modelState(*lib.Snapshot(), testModel)
		return row != nil && row.State == "idle" && !lib.CrashAutoRestartStatus(testModel).DesiredLoaded
	})
	if got := backend.LoadCallCount(); got != 1 {
		t.Fatalf("backend load calls = %d, want 1", got)
	}
}

// P1-4: a veto arriving during backoff cancels the pending timer.
func TestCrashAutoRestartLaterVetoDuringBackoffCancelsTimer(t *testing.T) {
	t.Parallel()
	setupPending := func(t *testing.T) (*Library, *fakeCrashBackend, *fakeCrashTimerFactory, *fakeCrashTimer, *testClock) {
		t.Helper()
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
		lib.Refresh(context.Background())
		tm := timers.waitNext(t)
		return lib, backend, timers, tm, clock
	}
	assertVetoed := func(t *testing.T, lib *Library, backend *fakeCrashBackend, timers *fakeCrashTimerFactory, tm *fakeCrashTimer, clock *testClock) {
		t.Helper()
		if !tm.Stopped() {
			t.Fatal("later veto did not stop pending backoff timer immediately")
		}
		if st := lib.CrashAutoRestartStatus(testModel); st.PendingRestart || st.DesiredLoaded {
			t.Fatalf("later veto left model armed: %+v", st)
		}
		clock.Advance(10 * time.Second)
		tm.Fire(clock.Now())
		time.Sleep(40 * time.Millisecond)
		if got := backend.LoadCallCount(); got != 0 {
			t.Fatalf("load fired after later veto: loads=%d", got)
		}
		if timers.count() != 1 {
			t.Fatalf("timers=%d, want exactly the original 1", timers.count())
		}
	}

	t.Run("shortfall_bytes", func(t *testing.T) {
		lib, backend, timers, tm, clock := setupPending(t)
		failed := backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed again")
		shortfall := uint64(2 << 30)
		failed.Error.ShortfallBytes = &shortfall
		backend.SetModel(failed)
		lib.Refresh(context.Background())
		assertVetoed(t, lib, backend, timers, tm, clock)
	})
	t.Run("structured_cause", func(t *testing.T) {
		lib, backend, timers, tm, clock := setupPending(t)
		failed := backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed again")
		failed.Error.Cause = "GATEWAY_HOME_NOT_PRIVATE"
		backend.SetModel(failed)
		lib.Refresh(context.Background())
		assertVetoed(t, lib, backend, timers, tm, clock)
	})
	t.Run("rollback_flag", func(t *testing.T) {
		lib, backend, timers, tm, clock := setupPending(t)
		failed := backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed again")
		failed.EngineUpdate = &wire.LocalModelEngineUpdate{Available: true, Upgradeable: true, UpgradeState: engineUpgradeStateRolledBack}
		backend.SetModel(failed)
		lib.Refresh(context.Background())
		assertVetoed(t, lib, backend, timers, tm, clock)
	})
}

// P1-4: a legacy terminal OUT_OF_MEMORY error after progress (followed by
// an idle snapshot) aborts retries instead of launching a second load.
func TestCrashAutoRestartLegacyTerminalOOMThroughIdleAborts(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: statusJSON(model(testModel, "idle")),
	})
	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: progressLine(testModel, "load", 0, 2)},
			{Line: errorLine(testModel, "OUT_OF_MEMORY", "")},
		},
		Exit:        1,
		StatusAfter: statusJSON(model(testModel, "idle")),
	})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib, _ := newCrashTestLibrary(t, fake, clock, timers)

	lib.Refresh(context.Background())
	fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", "engine died")))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())

	waitFor(t, "terminal OOM aborted retries", func() bool {
		st := lib.CrashAutoRestartStatus(testModel)
		return !st.PendingRestart && !st.DesiredLoaded
	})
	time.Sleep(60 * time.Millisecond)
	if timers.count() != 1 {
		t.Fatalf("timers=%d, want 1 (no second attempt after terminal OOM)", timers.count())
	}
	if loads := callsWithPrefix(fake, "load "+testModel+" "); len(loads) != 1 {
		t.Fatalf("expected exactly 1 load attempt, got %v", loads)
	}
}

// P1-4: a structured shortfall refusal on the legacy load itself aborts
// immediately (shortfall carried through the refusal).
func TestCrashAutoRestartLegacyShortfallRefusalAborts(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: statusJSON(model(testModel, "idle")),
	})
	shortfallLine := json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"error","ok":false,"code":"LOAD_FAILED","detail":"not enough room to load","shortfall_bytes":1073741824,"model":"` + testModel + `"}`)
	fake.script("load", fakeScript{
		Lines:       []fakeLine{{Line: shortfallLine}},
		Exit:        1,
		StatusAfter: statusJSON(failedRow(testModel, "LOAD_FAILED", "not enough room to load")),
	})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib, _ := newCrashTestLibrary(t, fake, clock, timers)

	lib.Refresh(context.Background())
	fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", "engine died")))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())

	waitFor(t, "shortfall refusal aborted retries", func() bool {
		st := lib.CrashAutoRestartStatus(testModel)
		return !st.PendingRestart && !st.DesiredLoaded
	})
	time.Sleep(60 * time.Millisecond)
	if timers.count() != 1 {
		t.Fatalf("timers=%d, want 1 (shortfall refusal must abort)", timers.count())
	}
	if loads := callsWithPrefix(fake, "load "+testModel+" "); len(loads) != 1 {
		t.Fatalf("expected exactly 1 load attempt, got %v", loads)
	}
}
