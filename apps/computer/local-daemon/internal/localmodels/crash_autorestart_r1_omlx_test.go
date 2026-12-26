package localmodels

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// P1-7: a real managed oMLXBackend whose process is killed unexpectedly
// produces a structured crash row, schedules bounded recovery, and the
// recovery attempt restarts the process and restores the model.
func TestCrashAutoRestartRealOMLXMixedProcessExitRecovers(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackend(t)
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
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

	snap := lib.Refresh(context.Background())
	if !snap.Available || len(snap.Models) != 1 || snap.Models[0].State != "loaded" {
		t.Fatalf("precondition: fake managed omlx model not loaded: %+v", snap)
	}
	modelID := snap.Models[0].ID

	backend.mu.Lock()
	cmd := backend.cmd
	backend.mu.Unlock()
	if cmd == nil || cmd.Process == nil {
		t.Fatal("precondition: managed process missing")
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatalf("kill managed omlx: %v", err)
	}
	waitFor(t, "managed process exit recorded", func() bool {
		return !backend.Running()
	})

	// Refresh must now publish a structured crash row and schedule recovery.
	var tm *fakeCrashTimer
	waitFor(t, "crash row + timer after unexpected exit", func() bool {
		lib.Refresh(context.Background())
		row := modelState(*lib.Snapshot(), modelID)
		st := lib.CrashAutoRestartStatus(modelID)
		return row != nil && row.State == "failed" && row.Error != nil &&
			row.Error.Code == "HEALTH_CHECK_FAILED" && st.PendingRestart && timers.count() >= 1
	})
	// Retire the timer created by whichever poll scheduled it.
	tm = timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())

	waitFor(t, "process restarted and model restored", func() bool {
		row := modelState(*lib.Snapshot(), modelID)
		st := lib.CrashAutoRestartStatus(modelID)
		return row != nil && row.State == "loaded" && backend.Running() && !st.PendingRestart
	})
}

// P1-7 exclusions: attached servers (HTTP 503 blip) and deliberate stops
// never produce a crash row.
func TestCrashAutoRestartOMLXAttachedAndDeliberateStopExcluded(t *testing.T) {
	t.Parallel()
	t.Run("attached_503_blip", func(t *testing.T) {
		var healthyMu sync.Mutex
		healthy := true
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			healthyMu.Lock()
			isHealthy := healthy
			healthyMu.Unlock()
			switch r.URL.Path {
			case "/health":
				if !isHealthy {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/v1/models/status":
				_, _ = w.Write([]byte(`{"models":[{"id":"fake/Model-Q4","loaded":true,"memory_bytes":1048576,"context_length":32768}]}`))
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer server.Close()
		backend, err := NewOMLXBackend(OMLXConfig{BaseURL: server.URL, TotalMemoryBytes: 24 << 30})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		if _, _, err := backend.Snapshot(context.Background(), time.Now()); err != nil {
			t.Fatalf("healthy snapshot: %v", err)
		}
		healthyMu.Lock()
		healthy = false
		healthyMu.Unlock()
		if _, _, err := backend.Snapshot(context.Background(), time.Now()); err == nil {
			t.Fatal("attached 503 must remain an unavailable snapshot error, not a crash row")
		}
	})

	t.Run("deliberate_stop", func(t *testing.T) {
		backend := startFakeManagedOMLXBackend(t)
		if _, _, err := backend.Snapshot(context.Background(), time.Now()); err != nil {
			t.Fatalf("healthy snapshot: %v", err)
		}
		if err := backend.Stop(context.Background()); err != nil {
			t.Fatalf("deliberate Stop: %v", err)
		}
		if _, _, err := backend.Snapshot(context.Background(), time.Now()); err == nil {
			t.Fatal("deliberate stop must not produce a crash snapshot row")
		}
	})
}

// P1-8: racing Snapshot/Refresh/health ticks with ApplyRuntimeRestartTuning
// must be race-free (consistent cfg snapshot) and the tuning restart fences
// pending crash auto-restart through the Library hook.
func TestCrashAutoRestartTuningRaceAndFence(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackend(t)
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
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

	snap := lib.Refresh(context.Background())
	if !snap.Available || len(snap.Models) != 1 {
		t.Fatalf("precondition snapshot: %+v", snap)
	}
	modelID := snap.Models[0].ID

	// Schedule a pending automatic restart directly, then tune: the hook
	// installed by Library.New must fence it for the whole tuning restart.
	lib.mu.Lock()
	st := lib.crashRestart.ensureModelLocked(modelID)
	st.everLoaded = true
	st.desiredLoaded = true
	spec, _ := lib.scheduleCrashAutoRestartLocked(modelID, st, "HEALTH_CHECK_FAILED")
	lib.mu.Unlock()
	if spec == nil {
		t.Fatal("precondition: failed to schedule pending restart")
	}
	go lib.runCrashAutoRestartAttempt(spec.ctx, modelID, spec.epoch, spec.stopGen, spec.pending, "HEALTH_CHECK_FAILED")

	stopFn := func(context.Context) error { return nil }
	startFn := func(context.Context, OMLXConfig, map[string]string) error { return nil }
	healthFn := func(context.Context) bool { return true }
	applyOnce := func(n int) {
		_ = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{MaxConcurrentRequests: &n}, OMLXRestartTuningOptions{
			StopFn: stopFn, StartFn: startFn, HealthFn: healthFn,
		})
	}

	// The stop/start stubs above do not touch the real process; the fence
	// hook alone must cancel the pending timer.
	applyOnce(2)
	if !spec.pending.timer.(*fakeCrashTimer).Stopped() {
		t.Fatal("tuning did not fence/stop the pending crash auto-restart timer")
	}
	if st := lib.CrashAutoRestartStatus(modelID); st.PendingRestart {
		t.Fatalf("restart still pending after tuning fence: %+v", st)
	}

	// Race snapshots, refreshes and health ticks against repeated tuning
	// applications (cfg replacement under b.mu). Clean under -race.
	var wg sync.WaitGroup
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 15; j++ {
				_, _, _ = backend.Snapshot(context.Background(), time.Now())
			}
		}()
	}
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 6; j++ {
				applyOnce(2 + (j % 2))
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for j := 0; j < 8; j++ {
			lib.Refresh(context.Background())
			lib.checkLoadedModelsHealthForAutoRestart()
		}
	}()
	wg.Wait()
}
