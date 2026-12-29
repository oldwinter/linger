package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestMatrixC_MockOMLXSettingsAndRollback(t *testing.T) {
	var mu sync.Mutex
	var settingsHistory []map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/settings") {
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			mu.Lock()
			settingsHistory = append(settingsHistory, body)
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          srv.URL,
		APIKey:           "test-key",
		MaxContextTokens: 65536,
		HTTPClient:       srv.Client(),
	})
	if err != nil {
		t.Fatalf("new omlx backend: %v", err)
	}

	// 1. Hot-update TTL and A8 prefill via PUT /admin/api/models/{id}/settings + rollback.
	if err := backend.ConfigureModelIdleTTL(context.Background(), "qwen3-8b", 20*time.Minute); err != nil {
		t.Fatalf("ConfigureModelIdleTTL: %v", err)
	}
	if err := backend.ConfigureModelA8Prefill(context.Background(), "qwen3-8b", true); err != nil {
		t.Fatalf("ConfigureModelA8Prefill(true): %v", err)
	}
	if err := backend.ConfigureModelIdleTTL(context.Background(), "qwen3-8b", 10*time.Minute); err != nil {
		t.Fatalf("rollback ConfigureModelIdleTTL: %v", err)
	}
	if err := backend.ConfigureModelA8Prefill(context.Background(), "qwen3-8b", false); err != nil {
		t.Fatalf("rollback ConfigureModelA8Prefill(false): %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(settingsHistory) != 4 {
		t.Fatalf("expected 4 PUT settings requests, got %d (%+v)", len(settingsHistory), settingsHistory)
	}
	if settingsHistory[0]["ttl_seconds"] != float64(1200) {
		t.Fatalf("expected ttl_seconds=1200, got %v", settingsHistory[0]["ttl_seconds"])
	}
	if settingsHistory[1]["a8_prefill_enabled"] != true {
		t.Fatalf("expected a8_prefill_enabled=true, got %v", settingsHistory[1]["a8_prefill_enabled"])
	}
	if settingsHistory[2]["ttl_seconds"] != float64(600) {
		t.Fatalf("expected rollback ttl_seconds=600, got %v", settingsHistory[2]["ttl_seconds"])
	}
	if settingsHistory[3]["a8_prefill_enabled"] != false {
		t.Fatalf("expected rollback a8_prefill_enabled=false, got %v", settingsHistory[3]["a8_prefill_enabled"])
	}

	// 2. Live MaxContextTokens hot-update without restart.
	backend.SetMaxContextTokens(32768)
	if got := backend.MaxContextTokens(); got != 32768 {
		t.Fatalf("expected MaxContextTokens=32768, got %d", got)
	}
}

func TestMatrixC_OMLXRestartDrainAndFailureRollback(t *testing.T) {
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx-fake",
		Host:                  "127.0.0.1",
		Port:                  18080,
		MaxConcurrentRequests: 3,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("new backend: %v", err)
	}

	// 1. Drains active requests (2 -> 1 -> 0) before Stop -> Start.
	var activeSeq atomic.Int32
	activeSeq.Store(3)
	var events []string
	var startedConfigs []OMLXConfig
	nextConc := 1
	nextGuard := 12

	err = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MaxConcurrentRequests: &nextConc,
		MemoryGuardGB:         &nextGuard,
	}, OMLXRestartTuningOptions{
		DrainTimeout: 2 * time.Second,
		PollInterval: 5 * time.Millisecond,
		ActiveRequests: func(context.Context) (int, error) {
			v := int(activeSeq.Add(-1))
			if v < 0 {
				v = 0
			}
			return v, nil
		},
		StopFn: func(context.Context) error {
			if activeSeq.Load() > 0 {
				t.Error("StopFn invoked before active requests drained to 0")
			}
			events = append(events, "stop")
			return nil
		},
		StartFn: func(_ context.Context, cfg OMLXConfig, _ map[string]string) error {
			events = append(events, "start")
			startedConfigs = append(startedConfigs, cfg)
			return nil
		},
		HealthFn: func(context.Context) bool { return true },
	})
	if err != nil {
		t.Fatalf("expected clean restart tuning, got %v", err)
	}
	if len(events) != 2 || events[0] != "stop" || events[1] != "start" {
		t.Fatalf("expected [stop, start], got %v", events)
	}
	cur := backend.CurrentRestartTuning()
	if cur.MaxConcurrentRequests != 1 || cur.MemoryGuardGB != 12 {
		t.Fatalf("expected updated tuning conc=1 guard=12, got %+v", cur)
	}

	// 2. If Start fails under new config, immediately roll back and restart with previous config!
	badConc := 2
	badGuard := 8
	var rollbackStarts []OMLXConfig
	attempts := 0
	err = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MaxConcurrentRequests: &badConc,
		MemoryGuardGB:         &badGuard,
	}, OMLXRestartTuningOptions{
		ActiveRequests: func(context.Context) (int, error) { return 0, nil },
		StopFn:         func(context.Context) error { return nil },
		StartFn: func(_ context.Context, cfg OMLXConfig, _ map[string]string) error {
			attempts++
			rollbackStarts = append(rollbackStarts, cfg)
			if attempts == 1 {
				return errors.New("omlx exited with OOM on new guard")
			}
			return nil
		},
		HealthFn: func(context.Context) bool { return true },
	})
	if err == nil {
		t.Fatal("expected error when new restart config fails")
	}
	if len(rollbackStarts) != 2 || rollbackStarts[0].MemoryGuardGB != 8 || rollbackStarts[1].MemoryGuardGB != 12 {
		t.Fatalf("expected failed start(8) followed by rollback start(12), got %+v", rollbackStarts)
	}
	afterRB := backend.CurrentRestartTuning()
	if afterRB.MaxConcurrentRequests != 1 || afterRB.MemoryGuardGB != 12 {
		t.Fatalf("expected previous config restored (conc=1, guard=12), got %+v", afterRB)
	}
}

func TestOMLXRestartTuningWaitsForManagedStartupHealth(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	port := freeLoopbackPort(t)
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            exe,
		BasePath:              t.TempDir(),
		ModelDir:              t.TempDir(),
		Host:                  "127.0.0.1",
		Port:                  port,
		NoHFCache:             true,
		TotalMemoryBytes:      24 << 30,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	baseEnv := map[string]string{
		"LINGER_FAKE_OMLX_SERVER":          "1",
		"LINGER_FAKE_OMLX_HEALTH_DELAY_MS": "150",
		"PATH":                             os.Getenv("PATH"),
		"GORACE":                           "atexit_sleep_ms=0",
	}
	if err := backend.Start(context.Background(), baseEnv); err != nil {
		t.Fatalf("initial Start: %v", err)
	}
	waitFor(t, "initial managed fake omlx healthy", func() bool {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		return backend.Healthy(ctx)
	})

	nextGuard := 12
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := backend.ApplyRuntimeRestartTuning(ctx, baseEnv, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{}); err != nil {
		t.Fatalf("ApplyRuntimeRestartTuning with real managed startup failed: %v", err)
	}

	cur := backend.CurrentRestartTuning()
	if cur.MemoryGuardGB != 12 {
		t.Fatalf("MemoryGuardGB = %d, want 12", cur.MemoryGuardGB)
	}
	if !backend.Healthy(ctx) {
		t.Fatal("expected restarted managed oMLX backend to be healthy")
	}
}

func TestOMLXRestartTuningRollbackWaitsForDelayedHealth(t *testing.T) {
	t.Parallel()

	var ready atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !ready.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/activity":
			_, _ = w.Write([]byte(`{"waiting":0,"prefilling":0,"generating":0,"active_requests":0,"completed_requests":0,"total_generated_tokens":0}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx-fake",
		BaseURL:               srv.URL,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
		HTTPClient:            srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	var startAttempts atomic.Int32
	nextGuard := 10
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err = backend.ApplyRuntimeRestartTuning(ctx, nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		ActiveRequests: func(context.Context) (int, error) { return 0, nil },
		StopFn: func(context.Context) error {
			ready.Store(false)
			return nil
		},
		StartFn: func(_ context.Context, cfg OMLXConfig, _ map[string]string) error {
			if startAttempts.Add(1) == 1 {
				return errors.New("primary start failed")
			}
			// Simulate rollback server taking 150ms to bind /health.
			go func() {
				time.Sleep(150 * time.Millisecond)
				ready.Store(true)
			}()
			return nil
		},
	})
	if err == nil {
		t.Fatal("expected primary start error")
	}
	if !strings.Contains(err.Error(), "restored previous config") {
		t.Fatalf("expected rollback to succeed after delayed health, got: %v", err)
	}
	if strings.Contains(err.Error(), "rollback to previous config also failed") {
		t.Fatalf("rollback should not have failed immediately before delayed health: %v", err)
	}
	if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
		t.Fatalf("MemoryGuardGB after rollback = %d, want 15", got)
	}
}

func TestOMLXRestartTuningRollbackContextHasBoundedDeadline(t *testing.T) {
	t.Parallel()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx-fake",
		Host:                  "127.0.0.1",
		Port:                  18081,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	parentCtx, parentCancel := context.WithCancel(context.Background())
	var (
		mu             sync.Mutex
		rbStopDeadline bool
		rbStopErr      error
		rbStartDeadl   bool
		rbStartErr     error
		rbHealthDeadl  bool
		rbHealthErr    error
		stopCalls      int
		startCalls     int
	)
	nextGuard := 12
	err = backend.ApplyRuntimeRestartTuning(parentCtx, nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		ActiveRequests: func(context.Context) (int, error) { return 0, nil },
		StopFn: func(c context.Context) error {
			mu.Lock()
			stopCalls++
			call := stopCalls
			if call == 2 {
				_, rbStopDeadline = c.Deadline()
				rbStopErr = c.Err()
			}
			mu.Unlock()
			return nil
		},
		StartFn: func(c context.Context, _ OMLXConfig, _ map[string]string) error {
			mu.Lock()
			startCalls++
			call := startCalls
			if call == 2 {
				_, rbStartDeadl = c.Deadline()
				rbStartErr = c.Err()
			}
			mu.Unlock()
			if call == 1 {
				parentCancel()
				return errors.New("primary start failed after cancel")
			}
			return nil
		},
		HealthFn: func(c context.Context) bool {
			mu.Lock()
			_, rbHealthDeadl = c.Deadline()
			rbHealthErr = c.Err()
			mu.Unlock()
			return true
		},
	})
	if err == nil || !strings.Contains(err.Error(), "restored previous config") {
		t.Fatalf("expected restored previous config error, got %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if !rbStopDeadline || !rbStartDeadl || !rbHealthDeadl {
		t.Fatalf("rollback context must have a finite deadline: stop=%v start=%v health=%v", rbStopDeadline, rbStartDeadl, rbHealthDeadl)
	}
	if rbStopErr != nil || rbStartErr != nil || rbHealthErr != nil {
		t.Fatalf("rollback context must survive parent cancellation: stop=%v start=%v health=%v", rbStopErr, rbStartErr, rbHealthErr)
	}
}

func TestOMLXRestartDrainPreservesContextCanceled(t *testing.T) {
	t.Parallel()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx-fake",
		Host:                  "127.0.0.1",
		Port:                  18082,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(30 * time.Millisecond)
		cancel()
	}()

	nextGuard := 12
	err = backend.ApplyRuntimeRestartTuning(ctx, nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		DrainTimeout: 5 * time.Second,
		PollInterval: 10 * time.Millisecond,
		ActiveRequests: func(context.Context) (int, error) {
			return 1, nil
		},
		StopFn:   func(context.Context) error { return fmt.Errorf("unexpected stop") },
		StartFn:  func(context.Context, OMLXConfig, map[string]string) error { return fmt.Errorf("unexpected start") },
		HealthFn: func(context.Context) bool { return true },
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected errors.Is(err, context.Canceled), got %v", err)
	}
}

func TestOMLXRestartDrainAlreadyCanceledAndTimeout(t *testing.T) {
	t.Parallel()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx-fake",
		Host:                  "127.0.0.1",
		Port:                  18083,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	var activeCalls atomic.Int32
	nextGuard := 12
	err = backend.ApplyRuntimeRestartTuning(canceledCtx, nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		DrainTimeout: 5 * time.Second,
		PollInterval: 10 * time.Millisecond,
		ActiveRequests: func(context.Context) (int, error) {
			activeCalls.Add(1)
			return 0, nil
		},
		StopFn:   func(context.Context) error { return fmt.Errorf("unexpected stop") },
		StartFn:  func(context.Context, OMLXConfig, map[string]string) error { return fmt.Errorf("unexpected start") },
		HealthFn: func(context.Context) bool { return true },
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("already-canceled ctx error = %v, want context.Canceled", err)
	}
	if activeCalls.Load() != 0 {
		t.Fatalf("already-canceled ctx should not poll ActiveRequests, got %d calls", activeCalls.Load())
	}

	err = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		DrainTimeout: 40 * time.Millisecond,
		PollInterval: 10 * time.Millisecond,
		ActiveRequests: func(context.Context) (int, error) {
			return 2, nil
		},
		StopFn:   func(context.Context) error { return fmt.Errorf("unexpected stop") },
		StartFn:  func(context.Context, OMLXConfig, map[string]string) error { return fmt.Errorf("unexpected start") },
		HealthFn: func(context.Context) bool { return true },
	})
	if err == nil || !strings.Contains(err.Error(), "timed out waiting for active oMLX requests to drain before restart") || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("drain timeout error = %v, want timeout message wrapping context.DeadlineExceeded", err)
	}
}

func TestOMLXRestartTuningFailsFastWhenManagedChildExitsDuringStartup(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	port := freeLoopbackPort(t)
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            exe,
		BasePath:              t.TempDir(),
		ModelDir:              t.TempDir(),
		Host:                  "127.0.0.1",
		Port:                  port,
		NoHFCache:             true,
		TotalMemoryBytes:      24 << 30,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	// LOCALMODELS_FAKE_TOOL=1 causes the test binary invoked with
	// "serve --headless ..." to exit immediately with code 3 cross-platform
	// without occupying the port, exercising genuine post-spawn child exit on
	// both primary and rollback spawns.
	baseEnv := map[string]string{
		"LOCALMODELS_FAKE_TOOL": "1",
		"PATH":                  os.Getenv("PATH"),
		"GORACE":                "atexit_sleep_ms=0",
	}
	nextGuard := 12
	started := time.Now()
	err = backend.ApplyRuntimeRestartTuning(context.Background(), baseEnv, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		ActiveRequests:     func(context.Context) (int, error) { return 0, nil },
		HealthTimeout:      30 * time.Second,
		HealthPollInterval: 20 * time.Millisecond,
		RollbackTimeout:    30 * time.Second,
	})
	elapsed := time.Since(started)
	if err == nil {
		t.Fatal("expected error when managed child exits immediately during startup")
	}
	if !errors.Is(err, errOMLXProcessExited) {
		t.Fatalf("expected errors.Is(err, errOMLXProcessExited), got: %v", err)
	}
	const sep = " and rollback to previous config also failed: "
	primarySeg, rollbackSeg, found := strings.Cut(err.Error(), sep)
	if !found {
		t.Fatalf("expected primary and rollback error segments separated by %q, got: %v", sep, err)
	}
	if !strings.Contains(primarySeg, "process exited during startup") {
		t.Fatalf("primary error segment missing exit diagnostic: primary=%q full=%v", primarySeg, err)
	}
	if !strings.Contains(rollbackSeg, "rollback health check failed: process exited during startup") {
		t.Fatalf("rollback error segment missing exit diagnostic: rollback=%q full=%v", rollbackSeg, err)
	}
	if elapsed > 10*time.Second {
		t.Fatalf("managed child exit did not fail fast: elapsed=%v (HealthTimeout/RollbackTimeout were 30s)", elapsed)
	}
}

func TestOMLXRestartTuningCustomHealthFnSingleShotAndPolled(t *testing.T) {
	t.Parallel()

	t.Run("single_shot_when_HealthTimeout_zero", func(t *testing.T) {
		t.Parallel()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			Host:                  "127.0.0.1",
			Port:                  18084,
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		var healthCalls atomic.Int32
		nextGuard := 12
		started := time.Now()
		err = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			ActiveRequests: func(context.Context) (int, error) { return 0, nil },
			StopFn:         func(context.Context) error { return nil },
			StartFn:        func(context.Context, OMLXConfig, map[string]string) error { return nil },
			HealthFn: func(context.Context) bool {
				healthCalls.Add(1)
				return false
			},
		})
		elapsed := time.Since(started)
		if err == nil || !strings.Contains(err.Error(), "rollback to previous config also failed") {
			t.Fatalf("expected rollback failure, got %v", err)
		}
		if got := healthCalls.Load(); got != 2 {
			t.Fatalf("single-shot custom HealthFn calls = %d, want 2 (1 primary + 1 rollback)", got)
		}
		if elapsed > 2*time.Second {
			t.Fatalf("single-shot custom HealthFn unexpectedly slept: elapsed=%v", elapsed)
		}
	})

	t.Run("polled_when_HealthTimeout_positive", func(t *testing.T) {
		t.Parallel()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			Host:                  "127.0.0.1",
			Port:                  18085,
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		var healthCalls atomic.Int32
		nextGuard := 12
		err = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			ActiveRequests:     func(context.Context) (int, error) { return 0, nil },
			HealthTimeout:      2 * time.Second,
			HealthPollInterval: 10 * time.Millisecond,
			StopFn:             func(context.Context) error { return nil },
			StartFn:            func(context.Context, OMLXConfig, map[string]string) error { return nil },
			HealthFn: func(context.Context) bool {
				return healthCalls.Add(1) >= 3
			},
		})
		if err != nil {
			t.Fatalf("polled custom HealthFn failed: %v", err)
		}
		if got := healthCalls.Load(); got != 3 {
			t.Fatalf("polled custom HealthFn calls = %d, want 3", got)
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 12 {
			t.Fatalf("MemoryGuardGB = %d, want 12", got)
		}
	})
}

func TestOMLXRestartTuningRollbackTimeoutBoundsHungRollback(t *testing.T) {
	t.Parallel()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx-fake",
		Host:                  "127.0.0.1",
		Port:                  18086,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	parentCtx, parentCancel := context.WithCancel(context.Background())
	var starts atomic.Int32
	nextGuard := 12
	started := time.Now()
	err = backend.ApplyRuntimeRestartTuning(parentCtx, nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		ActiveRequests:     func(context.Context) (int, error) { return 0, nil },
		HealthTimeout:      5 * time.Second,
		HealthPollInterval: 10 * time.Millisecond,
		RollbackTimeout:    120 * time.Millisecond,
		StopFn:             func(context.Context) error { return nil },
		StartFn: func(context.Context, OMLXConfig, map[string]string) error {
			if starts.Add(1) == 1 {
				parentCancel()
				return errors.New("primary start boom")
			}
			return nil
		},
		HealthFn: func(context.Context) bool { return false },
	})
	elapsed := time.Since(started)
	if err == nil || !strings.Contains(err.Error(), "rollback to previous config also failed") {
		t.Fatalf("expected rollback timeout failure, got %v", err)
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected errors.Is(err, context.DeadlineExceeded) from bounded RollbackTimeout, got %v", err)
	}
	if elapsed > 3*time.Second {
		t.Fatalf("RollbackTimeout did not bound rollback duration: elapsed=%v", elapsed)
	}
}

func TestOMLXRestartTuningParentCancelDuringHealthRollsBackCleanly(t *testing.T) {
	t.Parallel()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx-fake",
		Host:                  "127.0.0.1",
		Port:                  18087,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	parentCtx, parentCancel := context.WithCancel(context.Background())
	var stopCalls, startCalls, healthCalls atomic.Int32
	nextGuard := 12
	err = backend.ApplyRuntimeRestartTuning(parentCtx, nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		ActiveRequests:     func(context.Context) (int, error) { return 0, nil },
		HealthTimeout:      2 * time.Second,
		HealthPollInterval: 10 * time.Millisecond,
		StopFn: func(context.Context) error {
			stopCalls.Add(1)
			return nil
		},
		StartFn: func(context.Context, OMLXConfig, map[string]string) error {
			startCalls.Add(1)
			return nil
		},
		HealthFn: func(context.Context) bool {
			if healthCalls.Add(1) == 1 {
				// Simulate caller cancelling right as health returns true.
				parentCancel()
				return true
			}
			return true
		},
	})
	if err == nil {
		t.Fatal("expected cancelled restart to roll back instead of succeeding")
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected errors.Is(err, context.Canceled), got %v", err)
	}
	if !strings.Contains(err.Error(), "restored previous config") {
		t.Fatalf("expected clean rollback after cancellation, got %v", err)
	}
	if stopCalls.Load() != 2 || startCalls.Load() != 2 {
		t.Fatalf("expected 2 stop and 2 start calls for rollback, got stop=%d start=%d", stopCalls.Load(), startCalls.Load())
	}
	if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
		t.Fatalf("MemoryGuardGB after cancelled restart = %d, want restored 15", got)
	}
}

type tuningRoundTripFunc func(*http.Request) (*http.Response, error)

func (f tuningRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestOMLXRestartTuningDoesNotRespawnAfterBackendShutdown(t *testing.T) {
	runCase := func(t *testing.T, useLibraryClose bool) {
		exe, err := os.Executable()
		if err != nil {
			t.Fatalf("os.Executable: %v", err)
		}
		port := freeLoopbackPort(t)
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            exe,
			BasePath:              t.TempDir(),
			ModelDir:              t.TempDir(),
			Host:                  "127.0.0.1",
			Port:                  port,
			NoHFCache:             true,
			TotalMemoryBytes:      24 << 30,
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		var lib *Library
		if useLibraryClose {
			lib = New(Options{
				Backends:          []LocalModelBackend{backend},
				JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
				IdleSweepInterval: time.Hour,
			})
			t.Cleanup(lib.Close)
		} else {
			t.Cleanup(func() { _ = backend.Close(context.Background()) })
		}

		baseEnv := map[string]string{
			"LINGER_FAKE_OMLX_SERVER":          "1",
			"LINGER_FAKE_OMLX_HEALTH_DELAY_MS": "700",
			"PATH":                             os.Getenv("PATH"),
			"GORACE":                           "atexit_sleep_ms=0",
		}
		if err := backend.Start(context.Background(), baseEnv); err != nil {
			t.Fatalf("initial Start: %v", err)
		}
		waitFor(t, "initial fake managed omlx healthy", func() bool {
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			return backend.Healthy(ctx)
		})

		backend.mu.Lock()
		genBefore := backend.processGeneration
		backend.mu.Unlock()

		closeDone := make(chan struct{})
		go func() {
			defer close(closeDone)
			// Wait until replacement spawn advances generation past the initial
			// Stop (+1) and replacement Start (+2), then trigger shutdown.
			deadline := time.Now().Add(10 * time.Second)
			for time.Now().Before(deadline) {
				backend.mu.Lock()
				gen := backend.processGeneration
				running := backend.running
				backend.mu.Unlock()
				if gen >= genBefore+2 && running {
					time.Sleep(90 * time.Millisecond)
					if useLibraryClose {
						lib.Close()
					} else {
						_ = backend.Close(context.Background())
					}
					return
				}
				time.Sleep(10 * time.Millisecond)
			}
		}()

		nextGuard := 12
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		applyErr := backend.ApplyRuntimeRestartTuning(ctx, baseEnv, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{})
		<-closeDone
		if applyErr == nil {
			t.Fatal("expected ApplyRuntimeRestartTuning to fail on backend shutdown")
		}
		if !errors.Is(applyErr, errOMLXBackendClosed) {
			t.Fatalf("expected errOMLXBackendClosed, got: %v", applyErr)
		}
		if backend.Running() {
			t.Fatal("closed backend was restarted by rollback and is still Running()")
		}
		probeCtx, probeCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		defer probeCancel()
		if backend.Healthy(probeCtx) {
			t.Fatal("closed backend must not report Healthy() after shutdown")
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
			t.Fatalf("MemoryGuardGB after shutdown abort = %d, want 15", got)
		}
		backend.mu.Lock()
		epoch := backend.tuningEpoch
		backend.mu.Unlock()
		if epoch != 0 {
			t.Fatalf("tuningEpoch after shutdown abort = %d, want 0", epoch)
		}
	}

	t.Run("direct_backend_close", func(t *testing.T) {
		runCase(t, false)
	})
	t.Run("library_close_with_fence", func(t *testing.T) {
		runCase(t, true)
	})
}

func TestOMLXRestartDrainDoesNotAcceptTimeoutAsIdle(t *testing.T) {
	t.Parallel()

	var activityCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/activity":
			if activityCalls.Add(1) == 1 {
				_, _ = w.Write([]byte(`{"waiting":0,"prefilling":1,"generating":0,"active_requests":1,"completed_requests":0,"total_generated_tokens":0}`))
				return
			}
			// Hold second activity GET until request context cancels.
			<-r.Context().Done()
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx-fake",
		BaseURL:               srv.URL,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
		HTTPClient:            srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	var stopCalls atomic.Int32
	nextGuard := 12
	applyErr := backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		DrainTimeout: 120 * time.Millisecond,
		PollInterval: 10 * time.Millisecond,
		StopFn: func(context.Context) error {
			stopCalls.Add(1)
			return nil
		},
		StartFn:  func(context.Context, OMLXConfig, map[string]string) error { return nil },
		HealthFn: func(context.Context) bool { return true },
	})
	if !errors.Is(applyErr, context.DeadlineExceeded) {
		t.Fatalf("expected drain timeout (context.DeadlineExceeded), got: %v", applyErr)
	}
	if got := stopCalls.Load(); got != 0 {
		t.Fatalf("StopFn was called %d times despite drain timeout, want 0", got)
	}
	if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
		t.Fatalf("MemoryGuardGB mutated after drain timeout: got %d, want 15", got)
	}
}

func TestOMLXRestartTuningRollbackStopBoundedOnHungStopFn(t *testing.T) {
	t.Parallel()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx-fake",
		Host:                  "127.0.0.1",
		Port:                  18088,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	hungStopDone := make(chan struct{})
	var stopCalls, startCalls atomic.Int32
	nextGuard := 12
	started := time.Now()
	applyErr := backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		ActiveRequests:  func(context.Context) (int, error) { return 0, nil },
		RollbackTimeout: 60 * time.Millisecond,
		StopFn: func(context.Context) error {
			if stopCalls.Add(1) == 2 {
				// Simulate an uncooperative stop blocking past RollbackTimeout.
				time.Sleep(350 * time.Millisecond)
				close(hungStopDone)
				return nil
			}
			return nil
		},
		StartFn: func(context.Context, OMLXConfig, map[string]string) error {
			if startCalls.Add(1) == 1 {
				return errors.New("primary start failed")
			}
			return nil
		},
		HealthFn: func(context.Context) bool { return true },
	})
	elapsed := time.Since(started)
	t.Cleanup(func() {
		select {
		case <-hungStopDone:
		case <-time.After(2 * time.Second):
		}
	})

	if applyErr == nil || !errors.Is(applyErr, context.DeadlineExceeded) {
		t.Fatalf("expected rollback stop deadline error, got: %v", applyErr)
	}
	if elapsed >= 250*time.Millisecond {
		t.Fatalf("hung rollback StopFn held tuning lock past RollbackTimeout: elapsed=%v", elapsed)
	}
	if got := startCalls.Load(); got != 1 {
		t.Fatalf("rollback StartFn must not run when rollback stop timed out: startCalls=%d, want 1", got)
	}
	if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
		t.Fatalf("MemoryGuardGB after unconfirmed rollback stop = %d, want 15", got)
	}
}

func TestOMLXRestartTuningNonCooperativeRoundTripperHonorsRollbackTimeout(t *testing.T) {
	t.Parallel()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx-fake",
		BaseURL:               "http://127.0.0.1:18089",
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	var probeCalls atomic.Int32
	lateDone := make(chan struct{})
	backend.telemetry.client = &http.Client{
		Timeout: 2 * time.Second,
		Transport: tuningRoundTripFunc(func(r *http.Request) (*http.Response, error) {
			if probeCalls.Add(1) == 1 {
				defer close(lateDone)
			}
			// Ignore r.Context().Done() to emulate an uncooperative RoundTripper.
			time.Sleep(350 * time.Millisecond)
			return &http.Response{
				Request:    r,
				StatusCode: http.StatusOK,
				Body:       io.NopCloser(bytes.NewBufferString(`{"status":"ok"}`)),
			}, nil
		}),
	}
	t.Cleanup(func() {
		select {
		case <-lateDone:
		case <-time.After(2 * time.Second):
		}
	})

	var startCalls atomic.Int32
	nextGuard := 12
	started := time.Now()
	applyErr := backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		ActiveRequests:     func(context.Context) (int, error) { return 0, nil },
		HealthPollInterval: 10 * time.Millisecond,
		RollbackTimeout:    60 * time.Millisecond,
		StopFn:             func(context.Context) error { return nil },
		StartFn: func(context.Context, OMLXConfig, map[string]string) error {
			if startCalls.Add(1) == 1 {
				return errors.New("primary start failed")
			}
			return nil
		},
	})
	elapsed := time.Since(started)

	if applyErr == nil || !errors.Is(applyErr, context.DeadlineExceeded) {
		t.Fatalf("expected rollback deadline error with non-cooperative transport, got: %v", applyErr)
	}
	if elapsed >= 250*time.Millisecond {
		t.Fatalf("non-cooperative RoundTripper stalled rollback past RollbackTimeout=60ms: elapsed=%v", elapsed)
	}
	if got := probeCalls.Load(); got != 1 {
		t.Fatalf("expected single in-flight probe cap (1 call), got %d", got)
	}

	t.Run("child_exit_wakes_blocked_roundtripper", func(t *testing.T) {
		t.Parallel()
		exitBackend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			BaseURL:               "http://127.0.0.1:18092",
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		var calls atomic.Int32
		probeDone := make(chan struct{})
		exitBackend.telemetry.client = &http.Client{
			Timeout: 2 * time.Second,
			Transport: tuningRoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if calls.Add(1) == 1 {
					defer close(probeDone)
				}
				time.Sleep(400 * time.Millisecond)
				return &http.Response{
					Request:    r,
					StatusCode: http.StatusOK,
					Body:       io.NopCloser(bytes.NewBufferString(`{"status":"ok"}`)),
				}, nil
			}),
		}
		t.Cleanup(func() {
			select {
			case <-probeDone:
			case <-time.After(2 * time.Second):
			}
		})

		exitedCh := make(chan struct{})
		go func() {
			time.Sleep(30 * time.Millisecond)
			close(exitedCh)
		}()

		startWait := time.Now()
		waitErr := exitBackend.waitForRestartHealth(
			context.Background(),
			nil,
			true,
			true,
			10*time.Second,
			10*time.Millisecond,
			omlxRestartSpawn{
				managed:  false,
				exitedCh: exitedCh,
			},
		)
		waitElapsed := time.Since(startWait)
		if !errors.Is(waitErr, errOMLXProcessExited) {
			t.Fatalf("expected errOMLXProcessExited on child exit, got: %v", waitErr)
		}
		if waitElapsed >= 250*time.Millisecond {
			t.Fatalf("exitedCh did not wake blocked RoundTripper promptly: elapsed=%v", waitElapsed)
		}
		if got := calls.Load(); got != 1 {
			t.Fatalf("expected 1 in-flight probe call, got %d", got)
		}
	})
}

func TestOMLXRestartTuningRejectsOccupiedPortWithHealthyUnrelatedListener(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	var healthProbes atomic.Int32
	rogue := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			if healthProbes.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer rogue.Close()

	port := rogue.Listener.Addr().(*net.TCPAddr).Port
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            exe,
		BasePath:              t.TempDir(),
		ModelDir:              t.TempDir(),
		Host:                  "127.0.0.1",
		Port:                  port,
		NoHFCache:             true,
		TotalMemoryBytes:      24 << 30,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
		HTTPClient:            rogue.Client(),
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	baseEnv := map[string]string{
		"LINGER_FAKE_OMLX_SERVER": "1",
		"PATH":                    os.Getenv("PATH"),
		"GORACE":                  "atexit_sleep_ms=0",
	}
	nextGuard := 12
	applyErr := backend.ApplyRuntimeRestartTuning(context.Background(), baseEnv, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		ActiveRequests:     func(context.Context) (int, error) { return 0, nil },
		HealthTimeout:      3 * time.Second,
		HealthPollInterval: 20 * time.Millisecond,
		RollbackTimeout:    3 * time.Second,
	})
	if applyErr == nil {
		t.Fatal("unrelated listener on managed port falsely satisfied restart readiness")
	}
	if strings.Contains(applyErr.Error(), "restored previous config") {
		t.Fatalf("occupied port must not falsely claim rollback restored previous config: %v", applyErr)
	}
	if !errors.Is(applyErr, errOMLXPortOccupied) {
		t.Fatalf("expected errOMLXPortOccupied, got: %v", applyErr)
	}
	if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
		t.Fatalf("MemoryGuardGB = %d, want 15", got)
	}
	backend.mu.Lock()
	epoch := backend.tuningEpoch
	backend.mu.Unlock()
	if epoch != 0 {
		t.Fatalf("tuningEpoch = %d, want 0", epoch)
	}
}

func TestOMLXRestartTuningPreservesConcurrentSetMaxContextTokens(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	port := freeLoopbackPort(t)
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            exe,
		BasePath:              t.TempDir(),
		ModelDir:              t.TempDir(),
		Host:                  "127.0.0.1",
		Port:                  port,
		NoHFCache:             true,
		TotalMemoryBytes:      24 << 30,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
		MaxContextTokens:      4096,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	baseEnv := map[string]string{
		"LINGER_FAKE_OMLX_SERVER":          "1",
		"LINGER_FAKE_OMLX_HEALTH_DELAY_MS": "400",
		"PATH":                             os.Getenv("PATH"),
		"GORACE":                           "atexit_sleep_ms=0",
	}
	if err := backend.Start(context.Background(), baseEnv); err != nil {
		t.Fatalf("initial Start: %v", err)
	}
	waitFor(t, "initial fake omlx healthy", func() bool {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		return backend.Healthy(ctx)
	})

	backend.mu.Lock()
	genBefore := backend.processGeneration
	backend.mu.Unlock()

	parentCtx, parentCancel := context.WithCancel(context.Background())
	hotUpdated := make(chan struct{})
	go func() {
		defer close(hotUpdated)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			backend.mu.Lock()
			gen := backend.processGeneration
			running := backend.running
			backend.mu.Unlock()
			if gen >= genBefore+2 && running {
				backend.SetMaxContextTokens(8192)
				if backend.MaxContextTokens() != 8192 {
					t.Errorf("SetMaxContextTokens did not persist 8192")
				}
				parentCancel()
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		parentCancel()
	}()

	nextGuard := 12
	applyErr := backend.ApplyRuntimeRestartTuning(parentCtx, baseEnv, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{})
	<-hotUpdated

	if applyErr == nil || !strings.Contains(applyErr.Error(), "restored previous config") {
		t.Fatalf("expected clean rollback after parent cancellation, got: %v", applyErr)
	}
	if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
		t.Fatalf("MemoryGuardGB = %d, want 15", got)
	}
	if got := backend.MaxContextTokens(); got != 8192 {
		t.Fatalf("concurrent SetMaxContextTokens(8192) was clobbered by rollback: got %d", got)
	}
	backend.mu.Lock()
	epoch := backend.tuningEpoch
	backend.mu.Unlock()
	if epoch != 0 {
		t.Fatalf("tuningEpoch = %d, want 0", epoch)
	}
}

func TestOMLXRestartTuningLocalHealthTimeoutWrapsDeadlineExceeded(t *testing.T) {
	t.Parallel()

	t.Run("primary_local_health_timeout_with_clean_rollback", func(t *testing.T) {
		t.Parallel()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			Host:                  "127.0.0.1",
			Port:                  18090,
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		var starts atomic.Int32
		nextGuard := 12
		applyErr := backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			ActiveRequests:     func(context.Context) (int, error) { return 0, nil },
			HealthTimeout:      30 * time.Millisecond,
			HealthPollInterval: 10 * time.Millisecond,
			RollbackTimeout:    2 * time.Second,
			StopFn:             func(context.Context) error { return nil },
			StartFn: func(context.Context, OMLXConfig, map[string]string) error {
				starts.Add(1)
				return nil
			},
			HealthFn: func(context.Context) bool {
				return starts.Load() >= 2
			},
		})
		if applyErr == nil || !strings.Contains(applyErr.Error(), "restored previous config") {
			t.Fatalf("expected restored previous config error, got: %v", applyErr)
		}
		if !errors.Is(applyErr, context.DeadlineExceeded) {
			t.Fatalf("primary local HealthTimeout must wrap context.DeadlineExceeded, got: %v", applyErr)
		}
	})

	t.Run("rollback_local_health_timeout_before_outer_rollback_timeout", func(t *testing.T) {
		t.Parallel()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			Host:                  "127.0.0.1",
			Port:                  18091,
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		var starts atomic.Int32
		nextGuard := 12
		applyErr := backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			ActiveRequests:     func(context.Context) (int, error) { return 0, nil },
			HealthTimeout:      30 * time.Millisecond,
			HealthPollInterval: 10 * time.Millisecond,
			RollbackTimeout:    2 * time.Second,
			StopFn:             func(context.Context) error { return nil },
			StartFn: func(context.Context, OMLXConfig, map[string]string) error {
				if starts.Add(1) == 1 {
					return errors.New("primary start failed")
				}
				return nil
			},
			HealthFn: func(context.Context) bool { return false },
		})
		if applyErr == nil || !strings.Contains(applyErr.Error(), "rollback to previous config also failed") {
			t.Fatalf("expected rollback failure, got: %v", applyErr)
		}
		if !errors.Is(applyErr, context.DeadlineExceeded) {
			t.Fatalf("rollback local HealthTimeout must wrap context.DeadlineExceeded, got: %v", applyErr)
		}
	})
}

func TestOMLXRestartWaitForHealthControlledExitAndGenerationChange(t *testing.T) {
	t.Parallel()

	t.Run("controlled_exited_channel_wakes_poll", func(t *testing.T) {
		t.Parallel()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			Host:                  "127.0.0.1",
			Port:                  18093,
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		exitedCh := make(chan struct{})
		go func() {
			time.Sleep(25 * time.Millisecond)
			close(exitedCh)
		}()
		started := time.Now()
		waitErr := backend.waitForRestartHealth(
			context.Background(),
			func(context.Context) bool { return false },
			false,
			true,
			30*time.Second,
			10*time.Millisecond,
			omlxRestartSpawn{exitedCh: exitedCh},
		)
		elapsed := time.Since(started)
		if !errors.Is(waitErr, errOMLXProcessExited) {
			t.Fatalf("expected errOMLXProcessExited, got: %v", waitErr)
		}
		if elapsed > 2*time.Second {
			t.Fatalf("controlled exit did not wake waitForRestartHealth promptly: elapsed=%v", elapsed)
		}
	})

	t.Run("controlled_generation_change_wakes_poll", func(t *testing.T) {
		t.Parallel()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			Host:                  "127.0.0.1",
			Port:                  18094,
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		genChangedCh := make(chan struct{})
		go func() {
			time.Sleep(25 * time.Millisecond)
			close(genChangedCh)
		}()
		started := time.Now()
		waitErr := backend.waitForRestartHealth(
			context.Background(),
			func(context.Context) bool { return false },
			false,
			true,
			30*time.Second,
			10*time.Millisecond,
			omlxRestartSpawn{genChangedCh: genChangedCh},
		)
		elapsed := time.Since(started)
		if !errors.Is(waitErr, errOMLXGenerationChanged) {
			t.Fatalf("expected errOMLXGenerationChanged, got: %v", waitErr)
		}
		if elapsed > 2*time.Second {
			t.Fatalf("generation change did not wake waitForRestartHealth promptly: elapsed=%v", elapsed)
		}
	})

	t.Run("managed_spawn_rejects_running_child_noop", func(t *testing.T) {
		t.Parallel()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			Host:                  "127.0.0.1",
			Port:                  18095,
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		// Simulate a still-running managed child where StopFn fails to stop it.
		backend.mu.Lock()
		backend.running = true
		backend.mu.Unlock()

		nextGuard := 12
		applyErr := backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			ActiveRequests: func(context.Context) (int, error) { return 0, nil },
			StopFn:         func(context.Context) error { return nil },
			HealthFn:       func(context.Context) bool { return true },
		})
		if !errors.Is(applyErr, errOMLXGenerationChanged) {
			t.Fatalf("expected errOMLXGenerationChanged when managed child remained running after StopFn, got: %v", applyErr)
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
			t.Fatalf("MemoryGuardGB mutated despite running-child rejection: got %d, want 15", got)
		}
		backend.mu.Lock()
		epoch := backend.tuningEpoch
		backend.mu.Unlock()
		if epoch != 0 {
			t.Fatalf("tuningEpoch = %d, want 0", epoch)
		}
	})
}
