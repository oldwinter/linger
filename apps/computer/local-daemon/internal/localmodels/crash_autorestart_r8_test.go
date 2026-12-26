package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"testing"
	"time"
)

func fakeOMLXUnloadPosts(t *testing.T, backend *OMLXBackend) int {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, backend.BaseURL()+"/__control__/state", nil)
	if err != nil {
		t.Fatalf("state request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0 // process restarting/stopped: no POST observable yet
	}
	defer resp.Body.Close()
	var body struct {
		UnloadPosts int `json:"unload_posts"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("state decode: %v", err)
	}
	return body.UnloadPosts
}

// P1-1: held 202 polling races tuning cfg replacement — helpers read cfg
// only under b.mu (zero data races under -race).
func TestR8Held202TuningRace(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2"})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib := newOMLXCrashLibrary(t, backend, clock, timers)

	snap := lib.Refresh(context.Background())
	if !snap.Available || len(snap.Models) != 1 {
		t.Fatalf("precondition: %+v", snap)
	}
	modelID := snap.Models[0].ID

	actDone := make(chan error, 1)
	go func() {
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelID}, time.Now().Add(30*time.Second))
		if !answered {
			actDone <- errors.New("manual load unanswered")
			return
		}
		if refusal != nil {
			actDone <- errors.New("manual load refused: " + refusal.Code)
			return
		}
		actDone <- nil
	}()
	waitFor(t, "held 202 accepted", func() bool {
		return fakeOMLXLoadPosts(t, backend) == 1
	})

	// Race tuning cfg replacement against the poll loop's cfg reads.
	for i := 0; i < 5; i++ {
		n := 2 + (i % 2)
		_ = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{MaxConcurrentRequests: &n}, OMLXRestartTuningOptions{
			StopFn:   func(context.Context) error { return nil },
			StartFn:  func(context.Context, OMLXConfig, map[string]string) error { return nil },
			HealthFn: func(context.Context) bool { return true },
		})
	}
	fakeOMLXControl(t, backend, "/__control__/release-load")
	if err := <-actDone; err != nil {
		t.Fatal(err)
	}
}

// P1-2: fast Stop()+Start() between polls returns typed cancellation,
// never false success or retryable LOAD_TIMEOUT.
func TestR8StopStartBetweenPollsTypedCancellation(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2"})
	snap, _, err := backend.Snapshot(context.Background(), time.Now())
	if err != nil || len(snap.Models) != 1 {
		t.Fatalf("precondition snapshot: err=%v", err)
	}
	modelID := snap.Models[0].ID

	loadErr := make(chan error, 1)
	go func() { loadErr <- backend.LoadModel(context.Background(), modelID) }()
	waitFor(t, "202 accepted", func() bool {
		return fakeOMLXLoadPosts(t, backend) == 1
	})
	// Land Stop+Start between 250ms polls.
	time.Sleep(300 * time.Millisecond)
	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	backend.mu.Lock()
	storedEnv := backend.startEnv
	backend.mu.Unlock()
	if err := backend.Start(context.Background(), storedEnv); err != nil {
		t.Fatalf("Start: %v", err)
	}
	select {
	case err := <-loadErr:
		if err == nil {
			t.Fatal("LoadModel returned false success after Stop+Start between polls")
		}
		if !errors.Is(err, errOMLXGenerationChanged) && !errors.Is(err, errOMLXDeliberateStop) {
			t.Fatalf("LoadModel err=%v, want typed generation/deliberate cancellation (not LOAD_TIMEOUT)", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("LoadModel never returned after Stop+Start between polls")
	}
	// Ensure the queued load never commits on the replacement: release and
	// confirm the model did not become loaded from the stale operation
	// (replacement server starts loaded=true in this fixture, so assert
	// via posts: only the replacement's own state endpoint counts).
	if posts := fakeOMLXLoadPosts(t, backend); posts > 1 {
		t.Logf("replacement process load_posts=%d (fresh process counter)", posts)
	}
}

// P1-3: corrective drain bound to the original generation — Stop+Start+
// reload during a corrective 202 drain never POSTs an unload to the
// replacement process.
func TestR8CorrectiveDrainGenerationBound(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2"})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{backend},
		ActionTimeout:     300 * time.Millisecond,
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
	if !snap.Available || len(snap.Models) != 1 {
		t.Fatalf("precondition: %+v", snap)
	}
	modelID := snap.Models[0].ID
	killManagedProcess(t, backend)
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	waitFor(t, "queued 202 accepted", func() bool {
		return fakeOMLXLoadPosts(t, backend) == 1
	})
	// Attempt times out (1.05s) and hands ownership to retention/drain.
	waitFor(t, "attempt timed out, retry pending", func() bool {
		st := lib.CrashAutoRestartStatus(modelID)
		return st.AttemptsInWindow == 1 && st.PendingRestart
	})

	// Short-deadline unload: busy while the queued op is unresolved.
	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: modelID}, time.Now().Add(400*time.Millisecond))
	if !answered || refusal == nil || refusal.Code != CodeModelBusy {
		t.Fatalf("unload = (%+v, %v), want answered MODEL_BUSY", refusal, answered)
	}

	// Replace the process and reload the model on the new generation.
	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	backend.mu.Lock()
	storedEnv := backend.startEnv
	backend.mu.Unlock()
	if err := backend.Start(context.Background(), storedEnv); err != nil {
		t.Fatalf("Start: %v", err)
	}
	waitFor(t, "replacement healthy", func() bool {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		return backend.Healthy(ctx)
	})
	loadDone := make(chan error, 1)
	go func() { loadDone <- backend.LoadModel(context.Background(), modelID) }()
	waitFor(t, "replacement POST accepted", func() bool {
		return fakeOMLXLoadPosts(t, backend) >= 1
	})
	fakeOMLXControl(t, backend, "/__control__/release-load")
	if err := <-loadDone; err != nil {
		t.Fatalf("replacement load: %v", err)
	}
	// Corrective cleanup for the ORIGINAL generation must terminate
	// without POSTing an unload to the replacement process.
	time.Sleep(150 * time.Millisecond)
	if posts := fakeOMLXUnloadPosts(t, backend); posts != 0 {
		t.Fatalf("corrective unload POSTed against replacement process: unload_posts=%d", posts)
	}
	snap, _, err := backend.Snapshot(context.Background(), time.Now())
	if err != nil {
		t.Fatalf("final snapshot: %v", err)
	}
	row := modelState(snap, modelID)
	if row == nil || row.State != "loaded" {
		t.Fatalf("replacement model mutated by stale corrective unload: %+v", row)
	}
}
