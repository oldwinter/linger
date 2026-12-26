package localmodels

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// P1-2: bulk suppression bumps the global read generation unconditionally,
// so a Refresh whose read started before it (capturing a later "loaded"
// state for a never-tracked model) can never arm crash recovery.
func TestR2StaleEpoch(t *testing.T) {
	t.Parallel()
	for _, bulk := range []string{"UnloadAllLoaded", "CancelAll"} {
		t.Run(bulk, func(t *testing.T) {
			fake := newFakeTool(t)
			fake.write("status.json", status(model(testModel, "idle")))
			clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
			timers := newFakeCrashTimerFactory()
			lib, _ := newCrashTestLibrary(t, fake, clock, timers)
			lib.Refresh(context.Background())
			if st := lib.CrashAutoRestartStatus(testModel); st.EverLoaded {
				t.Fatalf("precondition: idle model tracked as everLoaded: %+v", st)
			}

			gate := filepath.Join(fake.state, "status-wait")
			if err := os.WriteFile(gate, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Remove(gate) })
			// The gated read will observe "loaded" once released.
			fake.write("status.json", status(model(testModel, "loaded")))
			done := make(chan struct{})
			go func() {
				defer close(done)
				lib.Refresh(context.Background())
			}()
			entered := filepath.Join(fake.state, "status-entered")
			waitFor(t, "status read entered gate", func() bool {
				_, err := os.Stat(entered)
				return err == nil
			})
			if bulk == "UnloadAllLoaded" {
				lib.UnloadAllLoaded(context.Background())
			} else {
				lib.CancelAllCrashAutoRestarts("reset_to_defaults")
			}
			if err := os.Remove(gate); err != nil {
				t.Fatal(err)
			}
			<-done

			st := lib.CrashAutoRestartStatus(testModel)
			if st.EverLoaded || st.DesiredLoaded {
				t.Fatalf("stale pre-suppression loaded observation rearmed tracking: %+v", st)
			}
			// A subsequent crash must not schedule: the model was never
			// confirmed loaded through a non-stale observation.
			fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", "engine crashed")))
			lib.Refresh(context.Background())
			if timers.count() != 0 {
				t.Fatalf("stale epoch scheduled %d restarts after crash publish", timers.count())
			}
		})
	}
}

// P1-3: substring prose matching is gone; wrapped fatals never schedule.
func TestR2BackendFatalWrapped(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ name, detail string }{
		{name: "worker_exited_oom", detail: "worker exited: OOM"},
		{name: "unchanged_configuration", detail: "unchanged configuration"},
		{name: "invalid_startup_options", detail: "health check failed: invalid startup options"},
		{name: "invalid_launch_parameters", detail: "health check failed: invalid launch parameters"},
		{name: "unspecified_health_error", detail: "unspecified health error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
			timers := newFakeCrashTimerFactory()
			backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
			lib := newBackendCrashLibrary(t, backend, clock, timers)
			lib.Refresh(context.Background())
			backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", tc.detail))
			lib.Refresh(context.Background())
			if timers.count() != 0 {
				t.Fatalf("wrapped fatal %q scheduled %d restarts, want 0", tc.detail, timers.count())
			}
		})
	}
}

func TestR2LegacyFatal(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ name, detail string }{
		{name: "worker_exited_oom", detail: "worker exited: OOM"},
		{name: "unchanged_configuration", detail: "unchanged configuration"},
		{name: "invalid_launch_parameters", detail: "health check failed: invalid launch parameters"},
		{name: "unspecified_health_error", detail: "unspecified health error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			fake.write("status.json", status(model(testModel, "loaded")))
			clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
			timers := newFakeCrashTimerFactory()
			lib, _ := newCrashTestLibrary(t, fake, clock, timers)
			lib.Refresh(context.Background())
			fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", tc.detail)))
			lib.Refresh(context.Background())
			if timers.count() != 0 {
				t.Fatalf("legacy wrapped fatal %q scheduled %d restarts, want 0", tc.detail, timers.count())
			}
		})
	}
}

// P1-4: a backend LoadModel refusal veto is preserved even when the
// snapshot still shows the original transient crash row.
func TestR2BackendRefusalOOM(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
	backend.loadFn = func(_ context.Context, _ string) error {
		// Snapshot row intentionally left as the original transient crash.
		return errors.New("insufficient VRAM: cannot allocate model")
	}
	lib := newBackendCrashLibrary(t, backend, clock, timers)
	lib.Refresh(context.Background())
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())

	waitFor(t, "VRAM refusal aborted retries", func() bool {
		st := lib.CrashAutoRestartStatus(testModel)
		return !st.PendingRestart && !st.DesiredLoaded
	})
	time.Sleep(60 * time.Millisecond)
	if timers.count() != 1 {
		t.Fatalf("timers=%d, want 1 (refusal veto must not launch again)", timers.count())
	}
	if got := backend.LoadCallCount(); got != 1 {
		t.Fatalf("load calls=%d, want 1", got)
	}
}

// P1-4: losing error metadata or switching to an unknown code during
// backoff vetoes the pending launch.
func TestR2BackendSuppressAndVeto(t *testing.T) {
	t.Parallel()
	setup := func(t *testing.T) (*Library, *fakeCrashBackend, *fakeCrashTimerFactory, *fakeCrashTimer, *testClock) {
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
	assertVetoed := func(t *testing.T, lib *Library, backend *fakeCrashBackend, tm *fakeCrashTimer, clock *testClock) {
		t.Helper()
		if !tm.Stopped() {
			t.Fatal("veto did not stop pending timer")
		}
		if st := lib.CrashAutoRestartStatus(testModel); st.PendingRestart || st.DesiredLoaded {
			t.Fatalf("veto left model armed: %+v", st)
		}
		clock.Advance(10 * time.Second)
		tm.Fire(clock.Now())
		time.Sleep(40 * time.Millisecond)
		if got := backend.LoadCallCount(); got != 0 {
			t.Fatalf("load fired after veto: loads=%d", got)
		}
	}
	t.Run("error_metadata_lost", func(t *testing.T) {
		lib, backend, _, tm, clock := setup(t)
		backend.SetModel(backendModelRow(testModel, "failed", "", ""))
		lib.Refresh(context.Background())
		assertVetoed(t, lib, backend, tm, clock)
	})
	t.Run("unknown_code", func(t *testing.T) {
		lib, backend, _, tm, clock := setup(t)
		backend.SetModel(backendModelRow(testModel, "failed", "SOME_FUTURE_CODE", "engine crashed"))
		lib.Refresh(context.Background())
		assertVetoed(t, lib, backend, tm, clock)
	})
}

// P1-5: the automatic backend worker owns the reservation through
// reconciliation; a manual load queues behind its completion and the
// stale worker's corrective unload can never wipe the manual load.
func TestR2AutoFirstThenManual(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))

	var mu sync.Mutex
	var events []string
	record := func(e string) {
		mu.Lock()
		events = append(events, e)
		mu.Unlock()
	}
	release := make(chan struct{})
	entered := make(chan struct{}, 1)
	var loadCalls int
	backend.loadFn = func(_ context.Context, id string) error {
		mu.Lock()
		loadCalls++
		n := loadCalls
		mu.Unlock()
		record("load-enter")
		if n == 1 {
			select {
			case entered <- struct{}{}:
			default:
			}
			<-release // ignores cancellation like a stuck backend call
		}
		backend.SetModel(backendModelRow(id, "loaded", "", ""))
		record("load-exit")
		return nil
	}
	backend.unloadFn = func(_ context.Context, id string) error {
		record("unload")
		backend.SetModel(backendModelRow(id, "idle", "", ""))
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
		t.Fatal("automatic load never entered")
	}

	manualDone := make(chan error, 1)
	go func() {
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: testModel}, soon())
		if !answered {
			manualDone <- errors.New("manual load unanswered")
			return
		}
		if refusal != nil {
			manualDone <- errors.New("manual load refused: " + refusal.Code)
			return
		}
		manualDone <- nil
	}()
	time.Sleep(250 * time.Millisecond)
	mu.Lock()
	enteredCount := 0
	for _, e := range events {
		if e == "load-enter" {
			enteredCount++
		}
	}
	mu.Unlock()
	if enteredCount != 1 {
		t.Fatalf("manual load entered concurrently with automatic worker: events=%v", events)
	}

	close(release)
	if err := <-manualDone; err != nil {
		t.Fatal(err)
	}
	waitFor(t, "manual load settled loaded", func() bool {
		row := modelState(*lib.Snapshot(), testModel)
		return row != nil && row.State == "loaded"
	})
	mu.Lock()
	defer mu.Unlock()
	// Order must be: auto load, its corrective unload, then manual load.
	firstUnload, secondEnter := -1, -1
	enters := 0
	for i, e := range events {
		if e == "unload" && firstUnload < 0 {
			firstUnload = i
		}
		if e == "load-enter" {
			enters++
			if enters == 2 {
				secondEnter = i
			}
		}
	}
	if firstUnload < 0 || secondEnter < 0 || firstUnload > secondEnter {
		t.Fatalf("corrective unload did not precede manual load: events=%v", events)
	}
	if got := backend.LoadCallCount(); got != 2 {
		t.Fatalf("load calls=%d, want 2 (auto + manual)", got)
	}
}

// P1-6: a provisional loaded row during an active reservation never
// promotes everLoaded/desiredLoaded; only the settled refresh counts.
func TestR2BackendFirstLoad(t *testing.T) {
	t.Parallel()
	setup := func(t *testing.T, loadFn func(id string) error) (*Library, *fakeCrashBackend, *fakeCrashTimerFactory, chan struct{}, chan struct{}) {
		t.Helper()
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "idle", "", ""))
		release := make(chan struct{})
		entered := make(chan struct{}, 1)
		backend.loadFn = func(_ context.Context, id string) error {
			backend.SetModel(backendModelRow(id, "loaded", "", "")) // provisional
			select {
			case entered <- struct{}{}:
			default:
			}
			<-release
			return loadFn(id)
		}
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())
		return lib, backend, timers, release, entered
	}
	failSettled := func(backend *fakeCrashBackend) func(id string) error {
		return func(id string) error {
			backend.SetModel(backendModelRow(id, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
			return nil
		}
	}

	t.Run("ensure_provisional_loaded_before_settle", func(t *testing.T) {
		var backend *fakeCrashBackend
		var lib *Library
		var timers *fakeCrashTimerFactory
		var release, entered chan struct{}
		// loadFn closure needs backend first; build via setup with a
		// late-bound failSettled through a holder.
		holder := &struct{ b *fakeCrashBackend }{}
		lib, backend, timers, release, entered = setup(t, func(id string) error {
			return failSettled(holder.b)(id)
		})
		holder.b = backend

		errCh := make(chan error, 1)
		go func() { errCh <- lib.EnsureLoadedByID(context.Background(), testModel) }()
		select {
		case <-entered:
		case <-time.After(5 * time.Second):
			t.Fatal("load never entered")
		}
		lib.Refresh(context.Background())
		if st := lib.CrashAutoRestartStatus(testModel); st.EverLoaded || st.DesiredLoaded {
			t.Fatalf("provisional loaded promoted tracking during reservation: %+v", st)
		}
		close(release)
		if err := <-errCh; err == nil {
			t.Fatal("EnsureLoadedByID succeeded despite settled failed row")
		}
		lib.Refresh(context.Background())
		if st := lib.CrashAutoRestartStatus(testModel); st.EverLoaded || st.DesiredLoaded {
			t.Fatalf("failed first load armed recovery: %+v", st)
		}
		if timers.count() != 0 {
			t.Fatalf("failed first load scheduled %d restarts", timers.count())
		}
	})

	t.Run("manual_provisional_loaded_before_settle", func(t *testing.T) {
		holder := &struct{ b *fakeCrashBackend }{}
		lib, backend, timers, release, entered := setup(t, func(id string) error {
			return failSettled(holder.b)(id)
		})
		holder.b = backend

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
			t.Fatal("load never entered")
		}
		lib.Refresh(context.Background())
		if st := lib.CrashAutoRestartStatus(testModel); st.EverLoaded || st.DesiredLoaded {
			t.Fatalf("provisional loaded promoted tracking during reservation: %+v", st)
		}
		close(release)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		lib.Refresh(context.Background())
		if st := lib.CrashAutoRestartStatus(testModel); st.EverLoaded || st.DesiredLoaded {
			t.Fatalf("failed first load armed recovery: %+v", st)
		}
		if timers.count() != 0 {
			t.Fatalf("failed first load scheduled %d restarts", timers.count())
		}
	})
}

// P1-8: nested fence refcount blocks observation/scheduling/launch until
// the outermost release, which reconciles from a fresh snapshot.
func TestR2TuneAndRollbackFence(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
	lib := newBackendCrashLibrary(t, backend, clock, timers)
	lib.Refresh(context.Background())
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm1 := timers.waitNext(t)

	releaseOuter, err := lib.FenceCrashAutoRestartsForTuning("runtime_restart_tuning")
	if err != nil {
		t.Fatalf("fence acquire: %v", err)
	}
	if !tm1.Stopped() {
		t.Fatal("fence acquire did not cancel pending timer")
	}
	releaseInner, err := lib.FenceCrashAutoRestartsForTuning("rollback")
	if err != nil {
		t.Fatalf("nested fence acquire: %v", err)
	}

	// While fenced (even after inner release), observation is blocked: the
	// still-failed row cannot schedule a new timer.
	lib.Refresh(context.Background())
	releaseInner()
	lib.Refresh(context.Background())
	if timers.count() != 1 {
		t.Fatalf("timers=%d while fenced, want 1 (no scheduling inside fence)", timers.count())
	}
	if st := lib.CrashAutoRestartStatus(testModel); st.PendingRestart {
		t.Fatalf("restart pending while fenced: %+v", st)
	}

	// Outermost release reconciles from a fresh snapshot and reschedules.
	releaseOuter()
	waitFor(t, "reconcile after outermost release schedules recovery", func() bool {
		return lib.CrashAutoRestartStatus(testModel).PendingRestart
	})
	tm2 := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm2.Fire(clock.Now())
	waitFor(t, "recovery after fence release", func() bool {
		row := modelState(*lib.Snapshot(), testModel)
		return row != nil && row.State == "loaded" && backend.LoadCallCount() == 1
	})
}
