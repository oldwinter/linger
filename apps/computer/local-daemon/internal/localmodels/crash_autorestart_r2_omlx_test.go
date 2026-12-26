package localmodels

import (
	"context"
	"errors"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func fakeOMLXControl(t *testing.T, backend *OMLXBackend, path string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, backend.BaseURL()+path, nil)
	if err != nil {
		t.Fatalf("control request build: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("control %s: %v", path, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("control %s status=%d", path, resp.StatusCode)
	}
}

func newOMLXCrashLibrary(t *testing.T, backend *OMLXBackend, clock *testClock, timers *fakeCrashTimerFactory) *Library {
	t.Helper()
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
		Now:               clock.Now,
	})
	lib.configureCrashAutoRestartForTest(deterministicCrashPolicy(), timers.NewTimer)
	t.Cleanup(lib.Close)
	return lib
}

func killManagedProcess(t *testing.T, backend *OMLXBackend) {
	t.Helper()
	backend.mu.Lock()
	cmd := backend.cmd
	backend.mu.Unlock()
	if cmd == nil || cmd.Process == nil {
		t.Fatal("managed process missing")
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatalf("kill managed process: %v", err)
	}
	waitFor(t, "managed process exit recorded", func() bool {
		return !backend.Running()
	})
}

// P1-1: a backend async (HTTP 202) load completing after an acknowledged
// unload cannot undo it: the worker drains to terminal settlement and
// corrective-unloads before teardown is acknowledged.
func TestR2ManagedLate202(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2"})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib := newOMLXCrashLibrary(t, backend, clock, timers)

	snap := lib.Refresh(context.Background())
	if !snap.Available || len(snap.Models) != 1 || snap.Models[0].State != "loaded" {
		t.Fatalf("precondition loaded: %+v", snap)
	}
	modelID := snap.Models[0].ID

	killManagedProcess(t, backend)
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())

	// Attempt restarts the process and issues the held 202 load; wait until
	// the server reports the model loading.
	// Queued 202: the restarted server reports loaded:false (idle row in
	// library terms) while the accepted load is still pending settlement.
	waitFor(t, "restarted process with queued 202 load", func() bool {
		if !backend.Running() {
			return false
		}
		lib.Refresh(context.Background())
		row := modelState(*lib.Snapshot(), modelID)
		return row != nil && row.State == "idle"
	})

	unloadDone := make(chan error, 1)
	go func() {
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: modelID}, time.Now().Add(60*time.Second))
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
	// Unload must not acknowledge while the async load is unsettled.
	select {
	case err := <-unloadDone:
		t.Fatalf("unload acknowledged before async load settled: %v", err)
	case <-time.After(120 * time.Millisecond):
	}
	// Release the server-side load: it lands loaded, then reconciliation
	// must corrective-unload before the unload acknowledges.
	fakeOMLXControl(t, backend, "/__control__/release-load")
	if err := <-unloadDone; err != nil {
		t.Fatal(err)
	}
	row := modelState(*lib.Snapshot(), modelID)
	if row == nil || row.State != "idle" {
		t.Fatalf("late 202 completion undid unload: row=%+v", row)
	}
	if st := lib.CrashAutoRestartStatus(modelID); st.DesiredLoaded || st.PendingRestart {
		t.Fatalf("recovery armed after late 202 unload: %+v", st)
	}
}

// P1-7: persistent managed 503s (with a healthy peer preserving rows in
// between) route into bounded recovery; a subsequent confirmed exit keeps
// the desired model tracked until the process is restored.
func TestR2ManagedOMLX(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackend(t)
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	peer := newFakeCrashBackend(backendModelRow("peer-model:Q4_K_M", "loaded", "", ""))
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{backend, peer},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
		Now:               clock.Now,
	})
	lib.configureCrashAutoRestartForTest(deterministicCrashPolicy(), timers.NewTimer)
	t.Cleanup(lib.Close)

	snap := lib.Refresh(context.Background())
	var modelID string
	for _, row := range snap.Models {
		if strings.Contains(row.ID, "fake") {
			modelID = row.ID
		}
	}
	if modelID == "" {
		t.Fatalf("precondition: managed row missing: %+v", snap.Models)
	}

	fakeOMLXControl(t, backend, "/__control__/health?state=503")
	// Blips 1-2: rows preserved via the healthy peer, never dropped/disarmed.
	for i := 0; i < 2; i++ {
		snap = lib.Refresh(context.Background())
		row := modelState(snap, modelID)
		if row == nil || row.State != "loaded" {
			t.Fatalf("503 blip %d dropped managed row: %+v", i+1, row)
		}
		if st := lib.CrashAutoRestartStatus(modelID); !st.DesiredLoaded || st.PendingRestart {
			t.Fatalf("503 blip %d disarmed managed model: %+v", i+1, st)
		}
	}
	if timers.count() != 0 {
		t.Fatalf("isolated 503 blips scheduled %d restarts", timers.count())
	}
	// Third consecutive 503: persistent failure -> crash row + timer.
	snap = lib.Refresh(context.Background())
	row := modelState(snap, modelID)
	if row == nil || row.State != "failed" {
		t.Fatalf("persistent 503 did not produce crash row: %+v", row)
	}
	tm := timers.waitNext(t)
	if !lib.CrashAutoRestartStatus(modelID).PendingRestart {
		t.Fatal("persistent 503 did not schedule recovery")
	}

	// Confirmed exit afterwards: desired tracking survives and the timer
	// remains single-flight.
	killManagedProcess(t, backend)
	lib.Refresh(context.Background())
	if timers.count() != 1 {
		t.Fatalf("timers=%d after confirmed exit, want single-flight 1", timers.count())
	}
	if st := lib.CrashAutoRestartStatus(modelID); !st.DesiredLoaded {
		t.Fatalf("confirmed exit disarmed desired model: %+v", st)
	}

	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	waitFor(t, "managed process restored after persistent 503 + exit", func() bool {
		row := modelState(*lib.Snapshot(), modelID)
		return row != nil && row.State == "loaded" && backend.Running()
	})
}

// P1-7: one shared restart/readiness barrier across models with a slow
// cold boot: no per-model attempts are burned before readiness.
func TestR2ManagedSlowReady(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{
		"LINGER_FAKE_OMLX_TWO_MODELS":      "1",
		"LINGER_FAKE_OMLX_HEALTH_DELAY_MS": "200",
	})
	backend.mu.Lock()
	backend.readyPollInterval = 25 * time.Millisecond
	backend.mu.Unlock()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib := newOMLXCrashLibrary(t, backend, clock, timers)

	snap := lib.Refresh(context.Background())
	if len(snap.Models) != 2 {
		t.Fatalf("precondition: want 2 managed models, got %+v", snap.Models)
	}
	var ids []string
	for _, row := range snap.Models {
		ids = append(ids, row.ID)
	}

	killManagedProcess(t, backend)
	waitFor(t, "both crash rows + timers", func() bool {
		lib.Refresh(context.Background())
		if timers.count() < 2 {
			return false
		}
		for _, id := range ids {
			row := modelState(*lib.Snapshot(), id)
			if row == nil || row.State != "failed" {
				return false
			}
		}
		return true
	})
	tm1 := timers.waitNext(t)
	tm2 := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm1.Fire(clock.Now())
	tm2.Fire(clock.Now())

	waitFor(t, "both models restored after slow ready", func() bool {
		for _, id := range ids {
			row := modelState(*lib.Snapshot(), id)
			if row == nil || row.State != "loaded" {
				return false
			}
		}
		return backend.Running()
	})
	for _, id := range ids {
		st := lib.CrashAutoRestartStatus(id)
		if st.AttemptsInWindow != 1 {
			t.Fatalf("model %s burned attempts against cold boot: %+v (want exactly 1)", id, st)
		}
		if st.CircuitOpen {
			t.Fatalf("model %s circuit opened during slow ready: %+v", id, st)
		}
	}
	if timers.count() != 2 {
		t.Fatalf("timers=%d, want 2 (no retry attempts burned)", timers.count())
	}
}

// P1-8 (tuning hook): observation is blocked while a tuning restart is
// held (inside StartFn), and the outermost release reconciles.
func TestR2TuningFenceBlocksObserveDuringStart(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackend(t)
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib := newOMLXCrashLibrary(t, backend, clock, timers)

	var duringEverLoaded bool
	var duringModelID string
	startFn := func(ctx context.Context, _ OMLXConfig, _ map[string]string) error {
		snap := lib.Refresh(ctx)
		for _, row := range snap.Models {
			duringModelID = row.ID
		}
		if duringModelID != "" {
			duringEverLoaded = lib.CrashAutoRestartStatus(duringModelID).EverLoaded
		}
		return nil
	}
	n := 2
	err := backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{MaxConcurrentRequests: &n}, OMLXRestartTuningOptions{
		StopFn:   func(context.Context) error { return nil },
		StartFn:  startFn,
		HealthFn: func(context.Context) bool { return true },
	})
	if err != nil {
		t.Fatalf("ApplyRuntimeRestartTuning: %v", err)
	}
	if duringModelID == "" {
		t.Fatal("no model observed during tuning start")
	}
	if duringEverLoaded {
		t.Fatal("observation promoted tracking inside held tuning fence")
	}
	if st := lib.CrashAutoRestartStatus(duringModelID); !st.EverLoaded {
		t.Fatalf("outermost fence release did not reconcile: %+v", st)
	}
}
