package localmodels

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestOMLXTuningRestartReadinessPollsTransientStartupBeforeHealthy(t *testing.T) {
	t.Parallel()

	t.Run("cold_boot_transient_econnrefused_and_503_polled_until_healthy", func(t *testing.T) {
		t.Parallel()
		backend := startFakeManagedOMLXBackend(t)
		backend.SetMaxContextTokens(49152)
		genBefore, _ := backend.ProcessGenerationAndExited()

		nextConc := 1
		nextGuard := 12
		env := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER":          "1",
			"LINGER_FAKE_OMLX_HEALTH_DELAY_MS": "120",
			"PATH":                             os.Getenv("PATH"),
		})

		err := backend.ApplyRuntimeRestartTuning(context.Background(), env, OMLXRestartTuningPatch{
			MaxConcurrentRequests: &nextConc,
			MemoryGuardGB:         &nextGuard,
		}, OMLXRestartTuningOptions{
			DrainTimeout:       2 * time.Second,
			PollInterval:       10 * time.Millisecond,
			HealthTimeout:      5 * time.Second,
			HealthPollInterval: 15 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("ApplyRuntimeRestartTuning failed on transient cold-boot ECONNREFUSED/503: %v", err)
		}

		genAfter, _ := backend.ProcessGenerationAndExited()
		if genAfter <= genBefore {
			t.Fatalf("expected processGeneration to advance across managed restart (before=%d, after=%d)", genBefore, genAfter)
		}
		cur := backend.CurrentRestartTuning()
		if cur.MaxConcurrentRequests != 1 || cur.MemoryGuardGB != 12 || cur.MaxContextTokens != 49152 {
			t.Fatalf("expected committed tuning conc=1 guard=12 maxCtx=49152, got %+v", cur)
		}
		if !backend.Healthy(context.Background()) {
			t.Fatal("expected restarted managed oMLX backend to be healthy")
		}
	})

	t.Run("occupied_loopback_port_rejected_before_spawn_and_rolled_back", func(t *testing.T) {
		t.Parallel()
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen occupied port: %v", err)
		}
		defer func() { _ = ln.Close() }()
		occupiedPort := ln.Addr().(*net.TCPAddr).Port

		exe, err := os.Executable()
		if err != nil {
			t.Fatalf("os.Executable: %v", err)
		}
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            exe,
			Host:                  "127.0.0.1",
			Port:                  occupiedPort,
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		nextGuard := 12
		err = backend.ApplyRuntimeRestartTuning(context.Background(), withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER": "1",
			"PATH":                    os.Getenv("PATH"),
		}), OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			HealthTimeout:   300 * time.Millisecond,
			RollbackTimeout: 500 * time.Millisecond,
		})
		if !errors.Is(err, errOMLXPortOccupied) {
			t.Fatalf("expected errOMLXPortOccupied, got %v", err)
		}
		if backend.Running() {
			t.Fatal("backend must not report Running when loopback port was occupied by another listener")
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
			t.Fatalf("expected MemoryGuardGB restored to 15, got %d", got)
		}
	})

	t.Run("instant_child_exit_fails_fast_without_waiting_full_health_timeout", func(t *testing.T) {
		t.Parallel()
		exe, err := os.Executable()
		if err != nil {
			t.Fatalf("os.Executable: %v", err)
		}
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            exe,
			Host:                  "127.0.0.1",
			Port:                  freeLoopbackPort(t),
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		// LOCALMODELS_FAKE_TOOL=1 makes the test binary exit immediately on unknown subcommand "serve".
		nextGuard := 12
		started := time.Now()
		err = backend.ApplyRuntimeRestartTuning(context.Background(), withFakeGoRace(map[string]string{
			"LOCALMODELS_FAKE_TOOL": "1",
			"PATH":                  os.Getenv("PATH"),
		}), OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			HealthTimeout:      8 * time.Second,
			HealthPollInterval: 20 * time.Millisecond,
			RollbackTimeout:    8 * time.Second,
		})
		elapsed := time.Since(started)
		if !errors.Is(err, errOMLXProcessExited) {
			t.Fatalf("expected errOMLXProcessExited on instant child exit, got %v", err)
		}
		if elapsed >= 4*time.Second {
			t.Fatalf("instant child exit waited %v instead of failing fast (< 4s)", elapsed)
		}
	})
}

type blockingRoundTripper struct {
	release <-chan struct{}
}

func (rt blockingRoundTripper) RoundTrip(*http.Request) (*http.Response, error) {
	<-rt.release
	return nil, errors.New("unblocked non-cooperative transport")
}

func TestOMLXTuningRollbackBoundedTimeoutOnCallerCancelAndHungRollback(t *testing.T) {
	t.Parallel()

	t.Run("caller_canceled_still_restores_previous_config_within_bounded_rollback", func(t *testing.T) {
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
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		callerCtx, callerCancel := context.WithCancel(context.Background())
		var startCalls atomic.Int32
		var lastRollbackHasDeadline atomic.Bool
		var rollbackGuards []int
		nextGuard := 10

		err = backend.ApplyRuntimeRestartTuning(callerCtx, nil, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			RollbackTimeout: 2 * time.Second,
			ActiveRequests:  func(context.Context) (int, error) { return 0, nil },
			StopFn:          func(context.Context) error { return nil },
			StartFn: func(startCtx context.Context, cfg OMLXConfig, _ map[string]string) error {
				n := startCalls.Add(1)
				rollbackGuards = append(rollbackGuards, cfg.MemoryGuardGB)
				if n == 1 {
					callerCancel()
					return context.Canceled
				}
				_, hasDeadline := startCtx.Deadline()
				lastRollbackHasDeadline.Store(hasDeadline)
				return startCtx.Err()
			},
			HealthFn: func(hCtx context.Context) bool {
				return hCtx.Err() == nil
			},
		})
		if err == nil {
			t.Fatal("expected error when primary start fails under caller cancel")
		}
		if !strings.Contains(err.Error(), "restored previous config") {
			t.Fatalf("expected clean rollback confirmation in error, got %v", err)
		}
		if len(rollbackGuards) != 2 || rollbackGuards[0] != 10 || rollbackGuards[1] != 15 {
			t.Fatalf("expected primary(10) then rollback(15), got %v", rollbackGuards)
		}
		if !lastRollbackHasDeadline.Load() {
			t.Fatal("rollback context lacked a bounded deadline")
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
			t.Fatalf("expected restored MemoryGuardGB=15, got %d", got)
		}
	})

	t.Run("hung_rollback_stop_times_out_boundedly_and_skips_duplicate_spawn", func(t *testing.T) {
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
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		unblockStop := make(chan struct{})
		var closeOnce sync.Once
		t.Cleanup(func() { closeOnce.Do(func() { close(unblockStop) }) })

		var stopCalls atomic.Int32
		var startCalls atomic.Int32
		nextGuard := 11
		callerCtx, callerCancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		defer callerCancel()

		started := time.Now()
		err = backend.ApplyRuntimeRestartTuning(callerCtx, nil, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			RollbackTimeout: 80 * time.Millisecond,
			ActiveRequests:  func(context.Context) (int, error) { return 0, nil },
			StopFn: func(context.Context) error {
				if stopCalls.Add(1) == 1 {
					return nil
				}
				<-unblockStop
				return nil
			},
			StartFn: func(startCtx context.Context, _ OMLXConfig, _ map[string]string) error {
				if startCalls.Add(1) == 1 {
					<-startCtx.Done()
					return startCtx.Err()
				}
				return nil
			},
			HealthFn: func(context.Context) bool { return false },
		})
		elapsed := time.Since(started)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected context.DeadlineExceeded from bounded rollback stop, got %v", err)
		}
		if elapsed >= 2*time.Second {
			t.Fatalf("hung rollback stop took %v, expected bounded < 2s", elapsed)
		}
		if got := startCalls.Load(); got != 1 {
			t.Fatalf("expected rollback start skipped when rollback stop timed out, got startCalls=%d", got)
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
			t.Fatalf("expected in-memory MemoryGuardGB restored to 15, got %d", got)
		}
	})

	t.Run("non_cooperative_health_transport_honors_health_and_rollback_deadlines", func(t *testing.T) {
		t.Parallel()
		releaseTransport := make(chan struct{})
		defer close(releaseTransport)

		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			BaseURL:               "http://127.0.0.1:18089",
			HTTPClient:            &http.Client{Transport: blockingRoundTripper{release: releaseTransport}},
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		nextGuard := 12
		started := time.Now()
		err = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			HealthTimeout:      60 * time.Millisecond,
			HealthPollInterval: 10 * time.Millisecond,
			RollbackTimeout:    80 * time.Millisecond,
			ActiveRequests:     func(context.Context) (int, error) { return 0, nil },
			StopFn:             func(context.Context) error { return nil },
			StartFn:            func(context.Context, OMLXConfig, map[string]string) error { return nil },
		})
		elapsed := time.Since(started)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected context.DeadlineExceeded under blocked RoundTripper, got %v", err)
		}
		if elapsed >= 2*time.Second {
			t.Fatalf("blocked RoundTripper stalled %v past HealthTimeout+RollbackTimeout", elapsed)
		}
	})

	t.Run("rollback_tuning_tx_with_already_canceled_caller_ctx_executes_boundedly", func(t *testing.T) {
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
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		var observedGuards []int
		opts := OMLXRestartTuningOptions{
			RollbackTimeout: 2 * time.Second,
			ActiveRequests:  func(context.Context) (int, error) { return 0, nil },
			StopFn:          func(context.Context) error { return nil },
			StartFn: func(startCtx context.Context, cfg OMLXConfig, _ map[string]string) error {
				if startCtx.Err() != nil {
					return startCtx.Err()
				}
				observedGuards = append(observedGuards, cfg.MemoryGuardGB)
				return nil
			},
			HealthFn: func(hCtx context.Context) bool { return hCtx.Err() == nil },
		}

		nextGuard := 12
		res, err := backend.ApplyRuntimeRestartTuningWithToken(context.Background(), nil, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, opts)
		if err != nil {
			t.Fatalf("ApplyRuntimeRestartTuningWithToken: %v", err)
		}
		var tx OMLXTuningTx
		tx.Record(res)

		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()

		rolledBack, rbErr := backend.RollbackTuningTx(canceledCtx, nil, &tx, opts)
		if rbErr != nil || !rolledBack {
			t.Fatalf("RollbackTuningTx with canceled ctx = (rolledBack=%v, err=%v), want (true, nil)", rolledBack, rbErr)
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
			t.Fatalf("expected MemoryGuardGB restored to 15, got %d", got)
		}
		if len(observedGuards) != 2 || observedGuards[0] != 12 || observedGuards[1] != 15 {
			t.Fatalf("expected [12, 15] starts across apply + tx rollback, got %v", observedGuards)
		}
	})
}

func TestOMLXTuningConcurrentStopCloseAndGenerationOwnership(t *testing.T) {
	t.Parallel()

	t.Run("already_stopped_backend_is_never_resurrected_by_tuning_restart", func(t *testing.T) {
		t.Parallel()
		backend := startFakeManagedOMLXBackend(t)
		if err := backend.Stop(context.Background()); err != nil {
			t.Fatalf("Stop: %v", err)
		}

		nextGuard := 12
		err := backend.ApplyRuntimeRestartTuning(context.Background(), withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER": "1",
			"PATH":                    os.Getenv("PATH"),
		}), OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{})
		if !errors.Is(err, errOMLXDeliberateStop) {
			t.Fatalf("expected errOMLXDeliberateStop on deliberately stopped backend, got %v", err)
		}
		if backend.Running() {
			t.Fatal("deliberately stopped backend was resurrected by ApplyRuntimeRestartTuning")
		}
	})

	t.Run("concurrent_stop_during_restart_never_resurrects_managed_process", func(t *testing.T) {
		t.Parallel()
		backend := startFakeManagedOMLXBackend(t)

		drainEntered := make(chan struct{})
		allowDrainFinish := make(chan struct{})
		var drainChecks atomic.Int32
		nextGuard := 12

		errCh := make(chan error, 1)
		go func() {
			errCh <- backend.ApplyRuntimeRestartTuning(context.Background(), withFakeGoRace(map[string]string{
				"LINGER_FAKE_OMLX_SERVER": "1",
				"PATH":                    os.Getenv("PATH"),
			}), OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				DrainTimeout: 3 * time.Second,
				PollInterval: 10 * time.Millisecond,
				ActiveRequests: func(context.Context) (int, error) {
					if drainChecks.Add(1) == 1 {
						close(drainEntered)
						<-allowDrainFinish
						return 1, nil
					}
					return 0, nil
				},
			})
		}()

		<-drainEntered
		if err := backend.Stop(context.Background()); err != nil {
			t.Fatalf("concurrent backend.Stop: %v", err)
		}
		close(allowDrainFinish)

		select {
		case err := <-errCh:
			if !errors.Is(err, errOMLXDeliberateStop) {
				t.Fatalf("expected errOMLXDeliberateStop after concurrent Stop, got %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("ApplyRuntimeRestartTuning hung after concurrent Stop")
		}

		if backend.Running() {
			t.Fatal("stale ApplyRuntimeRestartTuning resurrected a deliberately stopped OMLXBackend")
		}
	})

	t.Run("concurrent_close_during_failed_primary_never_spawns_rollback", func(t *testing.T) {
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

		var startCalls atomic.Int32
		nextGuard := 12

		err = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			ActiveRequests: func(context.Context) (int, error) { return 0, nil },
			StopFn:         func(context.Context) error { return nil },
			StartFn: func(_ context.Context, _ OMLXConfig, _ map[string]string) error {
				if startCalls.Add(1) == 1 {
					_ = backend.Close(context.Background())
					return errors.New("primary start aborted during Close")
				}
				return nil
			},
			HealthFn: func(context.Context) bool { return true },
		})
		if !errors.Is(err, errOMLXBackendClosed) {
			t.Fatalf("expected errOMLXBackendClosed when backend closed during tuning restart, got %v", err)
		}
		if got := startCalls.Load(); got != 1 {
			t.Fatalf("expected 0 rollback StartFn calls after backend.Close(), got total starts=%d", got)
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
			t.Fatalf("expected in-memory config restored to 15 after Close abort, got %d", got)
		}
	})

	t.Run("superseded_generation_is_never_stopped_by_stale_rollback", func(t *testing.T) {
		t.Parallel()
		backend := startFakeManagedOMLXBackend(t)
		env := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER": "1",
			"PATH":                    os.Getenv("PATH"),
		})

		var newerGen uint64
		var healthCalls atomic.Int32
		nextGuard := 12

		err := backend.ApplyRuntimeRestartTuning(context.Background(), env, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			ActiveRequests: func(context.Context) (int, error) { return 0, nil },
			HealthFn: func(context.Context) bool {
				if healthCalls.Add(1) == 1 {
					_ = backend.Stop(context.Background())
					if startErr := backend.Start(context.Background(), env); startErr != nil {
						t.Errorf("external replacement Start failed: %v", startErr)
					}
					newerGen, _ = backend.ProcessGenerationAndExited()
					return false
				}
				return true
			},
		})
		if err == nil {
			t.Fatal("expected superseded tuning restart to fail rather than commit over newer generation")
		}

		curGen, _ := backend.ProcessGenerationAndExited()
		if newerGen == 0 || curGen != newerGen || !backend.Running() {
			t.Fatalf("stale tuning rollback killed or replaced newer generation (newerGen=%d, curGen=%d, running=%v)", newerGen, curGen, backend.Running())
		}
	})
}

func TestOMLXTuningNeverTouchesExternalAttachedServer(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	attached, err := NewOMLXBackend(OMLXConfig{
		BaseURL:               srv.URL,
		AllowAdminWrite:       true,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend attached: %v", err)
	}
	t.Cleanup(func() { _ = attached.Close(context.Background()) })

	var stopCalled atomic.Bool
	var startCalled atomic.Bool
	opts := OMLXRestartTuningOptions{
		ActiveRequests: func(context.Context) (int, error) { return 0, nil },
		StopFn: func(context.Context) error {
			stopCalled.Store(true)
			return nil
		},
		StartFn: func(context.Context, OMLXConfig, map[string]string) error {
			startCalled.Store(true)
			return nil
		},
		HealthFn: func(context.Context) bool { return true },
	}

	nextGuard := 12
	err = attached.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, opts)
	if err == nil {
		t.Fatal("expected ApplyRuntimeRestartTuning to reject unmanaged attached oMLX server")
	}

	presetRes, presetErr := attached.ApplyEffectivePresetBeforeLoadWithToken(
		context.Background(), nil, "qwen3-8b", &ModelPreset{MemoryGuardGB: &nextGuard}, true, opts,
	)
	if presetErr != nil || presetRes.Applied || presetRes.Mutated {
		t.Fatalf("ApplyEffectivePresetBeforeLoadWithToken on attached = (%+v, %v), want no-op", presetRes, presetErr)
	}

	var fakeTx OMLXTuningTx
	fakeTx.Record(OMLXTuningApplyResult{Mutated: true, CfgChanged: true, Epoch: 1})
	rolled, rbErr := attached.RollbackTuningTx(context.Background(), nil, &fakeTx, opts)
	if rbErr != nil || rolled {
		t.Fatalf("RollbackTuningTx on attached = (%v, %v), want (false, nil)", rolled, rbErr)
	}

	if stopCalled.Load() || startCalled.Load() {
		t.Fatalf("unmanaged attached oMLX must never invoke StopFn (%v) or StartFn (%v)", stopCalled.Load(), startCalled.Load())
	}
	if got := attached.CurrentRestartTuning().MemoryGuardGB; got != 15 {
		t.Fatalf("unmanaged attached oMLX config must stay untouched (15), got %d", got)
	}
}
