package localmodels

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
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

func TestOMLXTuningDrainGenerationRecoveryDoesNotKillNewChild(t *testing.T) {
	t.Parallel()

	t.Run("recovered_generation_during_drain_is_never_stopped", func(t *testing.T) {
		t.Parallel()
		backend := startFakeManagedOMLXBackend(t)
		env := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER": "1",
			"PATH":                    os.Getenv("PATH"),
		})

		drainEntered := make(chan struct{})
		releaseDrain := make(chan struct{})
		var drainOnce sync.Once
		var releaseOnce sync.Once
		t.Cleanup(func() { releaseOnce.Do(func() { close(releaseDrain) }) })
		nextGuard := 12

		errCh := make(chan error, 1)
		go func() {
			errCh <- backend.ApplyRuntimeRestartTuning(context.Background(), env, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				DrainTimeout: 3 * time.Second,
				PollInterval: 10 * time.Millisecond,
				ActiveRequests: func(context.Context) (int, error) {
					drainOnce.Do(func() { close(drainEntered) })
					<-releaseDrain
					return 0, nil
				},
			})
		}()

		<-drainEntered
		backend.mu.Lock()
		origCmd := backend.cmd
		origExited := backend.exited
		backend.mu.Unlock()
		if origCmd == nil || origCmd.Process == nil {
			t.Fatal("expected running initial fake child")
		}
		if err := origCmd.Process.Kill(); err != nil {
			t.Fatalf("kill initial child: %v", err)
		}
		<-origExited

		if err := backend.EnsureManagedProcessReady(context.Background()); err != nil {
			t.Fatalf("EnsureManagedProcessReady: %v", err)
		}
		recoveredGen, recoveredExited := backend.ProcessGenerationAndExited()
		releaseOnce.Do(func() { close(releaseDrain) })

		err := <-errCh
		if !errors.Is(err, errOMLXGenerationChanged) {
			t.Fatalf("expected errOMLXGenerationChanged when child recovered during drain, got %v", err)
		}
		if isClosedChan(recoveredExited) {
			t.Fatalf("recovered generation %d was killed by stale tuning drain", recoveredGen)
		}
		curGen, _ := backend.ProcessGenerationAndExited()
		if curGen != recoveredGen || !backend.Running() {
			t.Fatalf("expected recovered generation %d still running, got curGen=%d running=%v", recoveredGen, curGen, backend.Running())
		}
	})

	t.Run("starting_previously_down_backend_during_drain_is_never_stopped", func(t *testing.T) {
		t.Parallel()
		exe, err := os.Executable()
		if err != nil {
			t.Fatalf("os.Executable: %v", err)
		}
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            exe,
			BasePath:              t.TempDir(),
			ModelDir:              t.TempDir(),
			Host:                  "127.0.0.1",
			Port:                  freeLoopbackPort(t),
			NoHFCache:             true,
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		env := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER": "1",
			"PATH":                    os.Getenv("PATH"),
		})
		drainEntered := make(chan struct{})
		releaseDrain := make(chan struct{})
		var drainOnce sync.Once
		var releaseOnce sync.Once
		t.Cleanup(func() { releaseOnce.Do(func() { close(releaseDrain) }) })
		nextGuard := 12

		errCh := make(chan error, 1)
		go func() {
			errCh <- backend.ApplyRuntimeRestartTuning(context.Background(), env, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				DrainTimeout: 3 * time.Second,
				PollInterval: 10 * time.Millisecond,
				ActiveRequests: func(context.Context) (int, error) {
					drainOnce.Do(func() { close(drainEntered) })
					<-releaseDrain
					return 0, nil
				},
			})
		}()

		<-drainEntered
		if err := backend.Start(context.Background(), env); err != nil {
			t.Fatalf("backend.Start during drain: %v", err)
		}
		startedGen, startedExited := backend.ProcessGenerationAndExited()
		releaseOnce.Do(func() { close(releaseDrain) })

		applyErr := <-errCh
		if !errors.Is(applyErr, errOMLXGenerationChanged) {
			t.Fatalf("expected errOMLXGenerationChanged when down backend started during drain, got %v", applyErr)
		}
		if isClosedChan(startedExited) {
			t.Fatalf("newly started generation %d was killed by stale tuning drain", startedGen)
		}
		curGen, _ := backend.ProcessGenerationAndExited()
		if curGen != startedGen || !backend.Running() {
			t.Fatalf("expected started generation %d still running, got curGen=%d running=%v", startedGen, curGen, backend.Running())
		}
	})
}

func delayBackendExitForStopTimeoutTest(b *OMLXBackend, delay time.Duration) {
	b.mu.Lock()
	orig := b.exited
	if orig == nil {
		b.mu.Unlock()
		return
	}
	delayed := make(chan struct{})
	b.exited = delayed
	b.mu.Unlock()
	go func() {
		<-orig
		time.Sleep(delay)
		close(delayed)
	}()
}

func TestOMLXTuningBoundedStopTimeoutNoRaceAndPreservesTimeoutAttribution(t *testing.T) {
	t.Parallel()

	t.Run("direct_bounded_stop_timeout_is_race_free", func(t *testing.T) {
		t.Parallel()
		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_SIGINT_DELAY_MS": "600",
			"GORACE":                           "atexit_sleep_ms=0",
		})
		if runtime.GOOS == "windows" {
			delayBackendExitForStopTimeoutTest(b, 180*time.Millisecond)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel()
		_, stopErr, timedOut := b.runTuningStopBounded(ctx, b.currentGeneration(), 0, nil)
		if !timedOut || !errors.Is(stopErr, context.DeadlineExceeded) {
			t.Fatalf("expected (timedOut=true, context.DeadlineExceeded) from timed-out stop, got (timedOut=%v, err=%v)", timedOut, stopErr)
		}
		waitFor(t, "detached stopForTuning clears private deliberateStop", func() bool {
			b.mu.Lock()
			done := !b.running && !b.deliberateStop
			b.mu.Unlock()
			return done
		})
	})

	t.Run("primary_and_rollback_stop_timeouts_never_misreport_deliberate_stop", func(t *testing.T) {
		t.Parallel()
		env := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER":          "1",
			"LINGER_FAKE_OMLX_SIGINT_DELAY_MS": "600",
			"PATH":                             os.Getenv("PATH"),
		})

		bPrimary := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_SIGINT_DELAY_MS": "600",
			"GORACE":                           "atexit_sleep_ms=0",
		})
		if runtime.GOOS == "windows" {
			delayBackendExitForStopTimeoutTest(bPrimary, 180*time.Millisecond)
		}
		primaryCtx, primaryCancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer primaryCancel()
		nextGuard := 12
		primaryErr := bPrimary.ApplyRuntimeRestartTuning(primaryCtx, env, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			ActiveRequests: func(context.Context) (int, error) { return 0, nil },
		})
		if errors.Is(primaryErr, errOMLXDeliberateStop) || !errors.Is(primaryErr, context.DeadlineExceeded) {
			t.Fatalf("primary stop timeout misreported as %v, want context.DeadlineExceeded without errOMLXDeliberateStop", primaryErr)
		}
		waitFor(t, "primary detached stop finishes and clears deliberateStop", func() bool {
			bPrimary.mu.Lock()
			done := !bPrimary.running && !bPrimary.deliberateStop
			bPrimary.mu.Unlock()
			return done
		})

		bRollback := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"GORACE": "atexit_sleep_ms=0",
		})
		rbErr := bRollback.ApplyRuntimeRestartTuning(context.Background(), env, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			RollbackTimeout: 50 * time.Millisecond,
			ActiveRequests:  func(context.Context) (int, error) { return 0, nil },
			HealthFn: func(hCtx context.Context) bool {
				// Wait until the freshly spawned primary child is serving HTTP,
				// guaranteeing its SIGINT trap is already installed on Unix.
				deadline := time.Now().Add(5 * time.Second)
				for time.Now().Before(deadline) {
					probeCtx, probeCancel := context.WithTimeout(hCtx, 250*time.Millisecond)
					ok := bRollback.Healthy(probeCtx)
					probeCancel()
					if ok {
						break
					}
					time.Sleep(15 * time.Millisecond)
				}
				if runtime.GOOS == "windows" {
					delayBackendExitForStopTimeoutTest(bRollback, 180*time.Millisecond)
				}
				return false
			},
		})
		if errors.Is(rbErr, errOMLXDeliberateStop) || !errors.Is(rbErr, context.DeadlineExceeded) {
			t.Fatalf("rollback stop timeout misreported as %v, want context.DeadlineExceeded without errOMLXDeliberateStop", rbErr)
		}
		waitFor(t, "rollback detached stop finishes and clears deliberateStop", func() bool {
			bRollback.mu.Lock()
			done := !bRollback.running && !bRollback.deliberateStop
			bRollback.mu.Unlock()
			return done
		})
	})
}

func TestOMLXTuningRollbackAndApplyBoundedDrainOnNonCooperativeTransport(t *testing.T) {
	t.Parallel()

	t.Run("rollback_tx_hung_drain_releases_fence_and_tuning_mu_at_deadline", func(t *testing.T) {
		t.Parallel()
		releaseTransport := make(chan struct{})
		var closeOnce sync.Once
		t.Cleanup(func() { closeOnce.Do(func() { close(releaseTransport) }) })

		exe, err := os.Executable()
		if err != nil {
			t.Fatalf("os.Executable: %v", err)
		}
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            exe,
			BasePath:              t.TempDir(),
			ModelDir:              t.TempDir(),
			Host:                  "127.0.0.1",
			Port:                  freeLoopbackPort(t),
			NoHFCache:             true,
			HTTPClient:            &http.Client{Transport: blockingRoundTripper{release: releaseTransport}},
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() {
			closeOnce.Do(func() { close(releaseTransport) })
			_ = backend.Close(context.Background())
		})

		env := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER": "1",
			"PATH":                    os.Getenv("PATH"),
		})
		nextGuard := 12
		res, err := backend.ApplyRuntimeRestartTuningWithToken(context.Background(), env, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			ActiveRequests: func(context.Context) (int, error) { return 0, nil },
			HealthFn:       func(context.Context) bool { return true },
		})
		if err != nil {
			t.Fatalf("ApplyRuntimeRestartTuningWithToken: %v", err)
		}
		var tx OMLXTuningTx
		tx.Record(res)

		var fenceHeld atomic.Bool
		backend.setRestartFenceHook(func(string) (func(), error) {
			fenceHeld.Store(true)
			return func() { fenceHeld.Store(false) }, nil
		})

		type rbOut struct {
			rolled bool
			err    error
		}
		doneCh := make(chan rbOut, 1)
		go func() {
			rolled, rbErr := backend.RollbackTuningTx(context.Background(), env, &tx, OMLXRestartTuningOptions{
				RollbackTimeout: 40 * time.Millisecond,
			})
			doneCh <- rbOut{rolled: rolled, err: rbErr}
		}()

		select {
		case out := <-doneCh:
			if !errors.Is(out.err, context.DeadlineExceeded) {
				t.Fatalf("expected context.DeadlineExceeded from hung RollbackTuningTx drain, got (%v, %v)", out.rolled, out.err)
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatalf("RollbackTuningTx still blocked past 500ms (fenceHeld=%v)", fenceHeld.Load())
		}
		if fenceHeld.Load() {
			t.Fatal("crash-restart fence remained held after RollbackTuningTx deadline")
		}
		if !backend.tuningMu.TryLock() {
			t.Fatal("tuningMu remained locked after RollbackTuningTx deadline")
		}
		backend.tuningMu.Unlock()
	})

	t.Run("direct_apply_hung_drain_and_unknown_activity_are_bounded_and_conservative", func(t *testing.T) {
		t.Parallel()
		releaseTransport := make(chan struct{})
		var closeOnce sync.Once
		t.Cleanup(func() { closeOnce.Do(func() { close(releaseTransport) }) })

		backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
		var blockMode atomic.Int32 // 1 = block forever, 2 = 500 on /admin/api/activity
		blockMode.Store(1)
		baseTransport := backend.telemetry.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		backend.telemetry.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				switch blockMode.Load() {
				case 1:
					<-releaseTransport
					return nil, errors.New("released")
				case 2:
					if r.URL.Path == "/admin/api/activity" {
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusInternalServerError,
							Body:       http.NoBody,
						}, nil
					}
					return baseTransport.RoundTrip(r)
				default:
					return baseTransport.RoundTrip(r)
				}
			}),
		}

		var fenceHeld atomic.Bool
		backend.setRestartFenceHook(func(string) (func(), error) {
			fenceHeld.Store(true)
			return func() { fenceHeld.Store(false) }, nil
		})

		env := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER": "1",
			"PATH":                    os.Getenv("PATH"),
		})
		nextGuard := 12
		callerCtx, callerCancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
		defer callerCancel()

		errCh := make(chan error, 1)
		go func() {
			errCh <- backend.ApplyRuntimeRestartTuning(callerCtx, env, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				DrainTimeout: 20 * time.Millisecond,
				PollInterval: 5 * time.Millisecond,
			})
		}()

		select {
		case applyErr := <-errCh:
			if !errors.Is(applyErr, context.DeadlineExceeded) {
				t.Fatalf("expected context.DeadlineExceeded on hung drain, got %v", applyErr)
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatalf("ApplyRuntimeRestartTuning stayed locked past 500ms (fenceHeld=%v)", fenceHeld.Load())
		}
		if fenceHeld.Load() {
			t.Fatal("fence remained held after direct drain timeout")
		}
		if !backend.tuningMu.TryLock() {
			t.Fatal("tuningMu remained held after direct drain timeout")
		}
		backend.tuningMu.Unlock()

		// Release hung probe and switch /admin/api/activity to HTTP 500: unknown
		// activity on a live child must be treated conservatively (never treated as idle 0).
		blockMode.Store(2)
		closeOnce.Do(func() { close(releaseTransport) })
		genBefore, _ := backend.ProcessGenerationAndExited()
		unknownErr := backend.ApplyRuntimeRestartTuning(context.Background(), env, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			DrainTimeout: 60 * time.Millisecond,
			PollInterval: 10 * time.Millisecond,
		})
		if !errors.Is(unknownErr, context.DeadlineExceeded) {
			t.Fatalf("unknown activity (HTTP 500) must time out conservatively rather than stopping live child, got %v", unknownErr)
		}
		genAfter, _ := backend.ProcessGenerationAndExited()
		if genAfter != genBefore || !backend.Running() {
			t.Fatalf("live child was stopped despite unknown activity count (gen %d -> %d, running=%v)", genBefore, genAfter, backend.Running())
		}
	})
}

func TestOMLXTuningListenerCoherenceRejectsWrongEndpointAndOccupiedBind(t *testing.T) {
	t.Parallel()

	t.Run("incoherent_dual_stack_managed_endpoint_never_accepts_other_listener_readiness", func(t *testing.T) {
		t.Parallel()
		port := freeLoopbackPort(t)
		v6Ln, v6Err := net.Listen("tcp", fmt.Sprintf("[::1]:%d", port))
		if v6Err == nil {
			v6Srv := &http.Server{
				Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				}),
			}
			go func() { _ = v6Srv.Serve(v6Ln) }()
			t.Cleanup(func() { _ = v6Srv.Close() })
		}

		exe, err := os.Executable()
		if err != nil {
			t.Fatalf("os.Executable: %v", err)
		}
		cfg := OMLXConfig{
			BinaryPath:            exe,
			BasePath:              t.TempDir(),
			ModelDir:              t.TempDir(),
			Host:                  "127.0.0.1",
			Port:                  port,
			BaseURL:               fmt.Sprintf("http://[::1]:%d", port),
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		}
		if preflightErr := checkManagedAddressAvailable(context.Background(), cfg); preflightErr == nil {
			t.Fatal("expected checkManagedAddressAvailable to reject incoherent Host=127.0.0.1 vs BaseURL=http://[::1]")
		}
		backend, newErr := NewOMLXBackend(cfg)
		if newErr == nil {
			t.Cleanup(func() { _ = backend.Close(context.Background()) })
			nextGuard := 12
			applyErr := backend.ApplyRuntimeRestartTuning(context.Background(), withFakeGoRace(map[string]string{
				"LINGER_FAKE_OMLX_SERVER":          "1",
				"LINGER_FAKE_OMLX_HEALTH_DELAY_MS": "5000",
				"PATH":                             os.Getenv("PATH"),
			}), OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				HealthTimeout:   150 * time.Millisecond,
				RollbackTimeout: 300 * time.Millisecond,
			})
			if applyErr == nil {
				t.Fatal("ApplyRuntimeRestartTuning falsely succeeded from [::1] listener while 127.0.0.1 child was still 503")
			}
		}
	})

	t.Run("occupied_configured_bind_with_different_baseurl_port_rejected_and_attached_kept_separate", func(t *testing.T) {
		t.Parallel()
		occupiedLn, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen occupied port: %v", err)
		}
		defer func() { _ = occupiedLn.Close() }()
		occupiedPort := occupiedLn.Addr().(*net.TCPAddr).Port
		otherPort := freeLoopbackPort(t)

		exe, err := os.Executable()
		if err != nil {
			t.Fatalf("os.Executable: %v", err)
		}
		incoherentOccupied := OMLXConfig{
			BinaryPath: exe,
			Host:       "127.0.0.1",
			Port:       occupiedPort,
			BaseURL:    fmt.Sprintf("http://127.0.0.1:%d", otherPort),
		}
		preflightErr := checkManagedAddressAvailable(context.Background(), incoherentOccupied)
		if !errors.Is(preflightErr, errOMLXPortOccupied) {
			t.Fatalf("expected errOMLXPortOccupied for occupied configured bind with different BaseURL port, got %v", preflightErr)
		}

		incoherentFree := OMLXConfig{
			BinaryPath: exe,
			Host:       "127.0.0.1",
			Port:       freeLoopbackPort(t),
			BaseURL:    fmt.Sprintf("http://127.0.0.1:%d", otherPort),
		}
		if freeErr := checkManagedAddressAvailable(context.Background(), incoherentFree); !errors.Is(freeErr, errOMLXIncoherentManagedEndpoint) {
			t.Fatalf("expected errOMLXIncoherentManagedEndpoint for free configured bind with mismatched BaseURL port, got %v", freeErr)
		}

		// Explicit attached-mode endpoint (empty BinaryPath) remains completely separate and valid.
		attachedBackend, attachedErr := NewOMLXBackend(OMLXConfig{
			BaseURL: fmt.Sprintf("http://127.0.0.1:%d", occupiedPort),
		})
		if attachedErr != nil {
			t.Fatalf("expected explicit attached-mode endpoint to remain valid, got %v", attachedErr)
		}
		_ = attachedBackend.Close(context.Background())
	})
}

func TestOMLXTuningConfigIsolationDoesNotLeakAbortedCandidateIntoReplacement(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackend(t)
	env := withFakeGoRace(map[string]string{
		"LINGER_FAKE_OMLX_SERVER": "1",
		"PATH":                    os.Getenv("PATH"),
	})

	healthEntered := make(chan struct{})
	releaseHealth := make(chan struct{})
	var healthOnce sync.Once
	var releaseOnce sync.Once
	t.Cleanup(func() { releaseOnce.Do(func() { close(releaseHealth) }) })
	var replacementGen uint64
	nextGuard := 12

	errCh := make(chan error, 1)
	go func() {
		errCh <- backend.ApplyRuntimeRestartTuning(context.Background(), env, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			ActiveRequests: func(context.Context) (int, error) { return 0, nil },
			HealthFn: func(context.Context) bool {
				healthOnce.Do(func() { close(healthEntered) })
				<-releaseHealth
				return false
			},
		})
	}()

	<-healthEntered
	backend.SetMaxContextTokens(9999)
	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("backend.Stop: %v", err)
	}
	if err := backend.Start(context.Background(), env); err != nil {
		t.Fatalf("backend.Start: %v", err)
	}
	replacementGen, _ = backend.ProcessGenerationAndExited()
	releaseOnce.Do(func() { close(releaseHealth) })

	if applyErr := <-errCh; applyErr == nil {
		t.Fatal("expected aborted tuning restart to return error")
	}

	backend.mu.Lock()
	curGen := backend.processGeneration
	running := backend.running
	var cmdArgs []string
	if backend.cmd != nil {
		cmdArgs = slices.Clone(backend.cmd.Args)
	}
	backend.mu.Unlock()

	if !running || curGen != replacementGen {
		t.Fatalf("expected replacement generation %d running, got curGen=%d running=%v", replacementGen, curGen, running)
	}
	guardIdx := slices.Index(cmdArgs, "--memory-guard-gb")
	if guardIdx < 0 || guardIdx+1 >= len(cmdArgs) || cmdArgs[guardIdx+1] != "15" {
		t.Fatalf("aborted candidate guard leaked into replacement child CLI args: %v", cmdArgs)
	}
	cur := backend.CurrentRestartTuning()
	if cur.MemoryGuardGB != 15 || cur.MaxContextTokens != 9999 {
		t.Fatalf("expected CurrentRestartTuning guard=15 maxCtx=9999, got %+v", cur)
	}
}

func TestOMLXTuningGenerationHealthProbeBudgetCapsHungTransports(t *testing.T) {
	t.Parallel()
	releaseTransport := make(chan struct{})
	var closeOnce sync.Once
	t.Cleanup(func() { closeOnce.Do(func() { close(releaseTransport) }) })

	var blockedCalls atomic.Int32
	var maxBlocked atomic.Int32
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath: "/usr/local/bin/omlx-fake",
		BaseURL:    "http://127.0.0.1:18091",
		HTTPClient: &http.Client{
			Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				cur := blockedCalls.Add(1)
				for {
					prev := maxBlocked.Load()
					if cur <= prev || maxBlocked.CompareAndSwap(prev, cur) {
						break
					}
				}
				defer blockedCalls.Add(-1)
				<-releaseTransport
				return nil, errors.New("released")
			}),
		},
		ReadyTimeout: 25 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() {
		closeOnce.Do(func() { close(releaseTransport) })
		_ = backend.Close(context.Background())
	})
	backend.mu.Lock()
	backend.readyPollInterval = 5 * time.Millisecond
	backend.mu.Unlock()

	for step := 0; step < 4; step++ {
		backend.mu.Lock()
		backend.running = true
		backend.deliberateStop = false
		backend.exited = make(chan struct{})
		backend.advanceGenerationLocked()
		gen := backend.processGeneration
		backend.mu.Unlock()

		for w := 0; w < 2; w++ {
			if waitErr := backend.pollManagedReadyForGen(context.Background(), gen); waitErr == nil {
				t.Fatalf("gen %d wait %d unexpectedly succeeded on blocked transport", gen, w)
			}
		}
	}

	backend.mu.Lock()
	pendingEntries := len(backend.inflightHealthProbes)
	backend.mu.Unlock()

	if pendingEntries > 2 || maxBlocked.Load() > 2 {
		t.Fatalf("hung health probes accumulated across generations: pendingEntries=%d maxBlocked=%d (want <= 2)", pendingEntries, maxBlocked.Load())
	}

	closeOnce.Do(func() { close(releaseTransport) })
	waitFor(t, "hung health probes drained after transport release", func() bool {
		backend.mu.Lock()
		rem := len(backend.inflightHealthProbes)
		backend.mu.Unlock()
		return rem == 0 && blockedCalls.Load() == 0
	})
}

func TestOMLXTuningRollbackBoundsNonCooperativeStartAndOneShotHealthHooks(t *testing.T) {
	t.Parallel()

	runCase := func(t *testing.T, blockSecondStart bool) {
		t.Helper()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			Host:                  "127.0.0.1",
			Port:                  freeLoopbackPort(t),
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		releaseHook := make(chan struct{})
		var closeOnce sync.Once
		t.Cleanup(func() {
			closeOnce.Do(func() { close(releaseHook) })
			_ = backend.Close(context.Background())
		})

		var fenceHeld atomic.Bool
		backend.setRestartFenceHook(func(string) (func(), error) {
			fenceHeld.Store(true)
			return func() { fenceHeld.Store(false) }, nil
		})

		var startCalls atomic.Int32
		nextGuard := 12
		errCh := make(chan error, 1)
		go func() {
			errCh <- backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				RollbackTimeout: 30 * time.Millisecond,
				ActiveRequests:  func(context.Context) (int, error) { return 0, nil },
				StopFn:          func(context.Context) error { return nil },
				StartFn: func(_ context.Context, _ OMLXConfig, _ map[string]string) error {
					if startCalls.Add(1) == 1 {
						return errors.New("primary start failed")
					}
					if blockSecondStart {
						<-releaseHook
					}
					return nil
				},
				HealthFn: func(context.Context) bool {
					if !blockSecondStart {
						<-releaseHook
					}
					return true
				},
			})
		}()

		select {
		case applyErr := <-errCh:
			if !errors.Is(applyErr, context.DeadlineExceeded) {
				t.Fatalf("expected context.DeadlineExceeded from non-cooperative rollback hook, got %v", applyErr)
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatalf("ApplyRuntimeRestartTuning remained blocked past 500ms (blockSecondStart=%v, fenceHeld=%v)", blockSecondStart, fenceHeld.Load())
		}
		if fenceHeld.Load() {
			t.Fatal("fence remained held after rollback hook timeout")
		}
		if !backend.tuningMu.TryLock() {
			t.Fatal("tuningMu remained held after rollback hook timeout")
		}
		backend.tuningMu.Unlock()
	}

	t.Run("non_cooperative_rollback_start_hook_bounded", func(t *testing.T) {
		t.Parallel()
		runCase(t, true)
	})
	t.Run("non_cooperative_rollback_oneshot_health_hook_bounded", func(t *testing.T) {
		t.Parallel()
		runCase(t, false)
	})
}

func TestOMLXTuningDrainRejectsPreDrainReadinessSample(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
	genBefore, exitedBefore := backend.ProcessGenerationAndExited()

	var (
		liveActivity  atomic.Int32
		activityCalls atomic.Int32
	)
	firstActivityCaptured := make(chan struct{})
	releaseFirstActivity := make(chan struct{})
	var captureOnce sync.Once
	var releaseOnce sync.Once
	t.Cleanup(func() { releaseOnce.Do(func() { close(releaseFirstActivity) }) })

	baseTransport := backend.telemetry.client.Transport
	if baseTransport == nil {
		baseTransport = http.DefaultTransport
	}
	backend.telemetry.client = &http.Client{
		Timeout: 5 * time.Second,
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == "/admin/api/activity" {
				callNum := activityCalls.Add(1)
				if callNum == 1 {
					captured := liveActivity.Load()
					captureOnce.Do(func() { close(firstActivityCaptured) })
					select {
					case <-releaseFirstActivity:
					case <-r.Context().Done():
						return nil, r.Context().Err()
					}
					body := fmt.Sprintf(`{"active_requests":%d}`, captured)
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(bytes.NewBufferString(body)),
					}, nil
				}
				body := fmt.Sprintf(`{"active_requests":%d}`, liveActivity.Load())
				return &http.Response{
					Request:    r,
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(bytes.NewBufferString(body)),
				}, nil
			}
			return baseTransport.RoundTrip(r)
		}),
	}

	readyErrCh := make(chan error, 1)
	go func() {
		readyErrCh <- backend.EnsureManagedProcessReady(context.Background())
	}()

	select {
	case <-firstActivityCaptured:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for readiness probe to capture pre-drain activity")
	}

	// Set live activity to 1 strictly BEFORE ApplyRuntimeRestartTuning starts.
	liveActivity.Store(1)

	env := withFakeGoRace(map[string]string{
		"LINGER_FAKE_OMLX_SERVER": "1",
		"PATH":                    os.Getenv("PATH"),
	})
	nextGuard := 12
	applyErrCh := make(chan error, 1)
	go func() {
		applyErrCh <- backend.ApplyRuntimeRestartTuning(context.Background(), env, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			DrainTimeout: 180 * time.Millisecond,
			PollInterval: 10 * time.Millisecond,
		})
	}()

	waitFor(t, "drain joins existing pre-drain readiness probe", func() bool {
		backend.mu.Lock()
		p := backend.inflightHealthProbes[genBefore]
		joined := p != nil && p.waiters >= 2
		backend.mu.Unlock()
		return joined
	})

	releaseOnce.Do(func() { close(releaseFirstActivity) })

	if readyErr := <-readyErrCh; readyErr != nil {
		t.Fatalf("EnsureManagedProcessReady failed: %v", readyErr)
	}
	applyErr := <-applyErrCh
	if !errors.Is(applyErr, context.DeadlineExceeded) {
		t.Fatalf("drain accepted pre-drain idle sample while live activity=1: applyErr=%v, want context.DeadlineExceeded", applyErr)
	}
	if got := activityCalls.Load(); got < 2 {
		t.Fatalf("expected drain to perform at least one fresh post-drain activity sample, got activityCalls=%d", got)
	}
	if isClosedChan(exitedBefore) {
		t.Fatal("busy child exited after drain accepted stale pre-drain idle sample")
	}
	curGen, _ := backend.ProcessGenerationAndExited()
	if curGen != genBefore || !backend.Running() {
		t.Fatalf("busy child stopped or replaced (gen %d -> %d, running=%v)", genBefore, curGen, backend.Running())
	}
}

func TestOMLXTuningListenerCoherenceRejectsDefaultBindPortMismatch(t *testing.T) {
	var otherHealthCalls atomic.Int32
	otherSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			otherHealthCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		if r.URL.Path == "/admin/api/activity" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"active_requests":0}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer otherSrv.Close()

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	cfg := OMLXConfig{
		BinaryPath:            exe,
		BasePath:              t.TempDir(),
		ModelDir:              t.TempDir(),
		BaseURL:               otherSrv.URL,
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
	}

	preflightErr := checkManagedAddressAvailable(context.Background(), cfg)
	if !errors.Is(preflightErr, errOMLXIncoherentManagedEndpoint) && !errors.Is(preflightErr, errOMLXPortOccupied) {
		t.Fatalf("checkManagedAddressAvailable with unset Host/Port and mismatched BaseURL = %v, want errOMLXIncoherentManagedEndpoint or errOMLXPortOccupied", preflightErr)
	}

	backend, newErr := NewOMLXBackend(cfg)
	if newErr == nil {
		t.Cleanup(func() { _ = backend.Close(context.Background()) })
		nextGuard := 12
		applyErr := backend.ApplyRuntimeRestartTuning(context.Background(), withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER":          "1",
			"LINGER_FAKE_OMLX_HEALTH_DELAY_MS": "5000",
			"PATH":                             os.Getenv("PATH"),
		}), OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			HealthTimeout:   150 * time.Millisecond,
			RollbackTimeout: 300 * time.Millisecond,
		})
		if applyErr == nil {
			t.Fatalf("ApplyRuntimeRestartTuning accepted mismatched BaseURL port with unset Host/Port (otherHealthCalls=%d, guard=%d)",
				otherHealthCalls.Load(), backend.CurrentRestartTuning().MemoryGuardGB)
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
			t.Fatalf("mismatched default-bind apply mutated guard to %d, want 15", got)
		}
		if got := otherHealthCalls.Load(); got != 0 {
			t.Fatalf("mismatched default-bind apply probed unrelated server %d times, want 0", got)
		}
	}

	// Attached read-only mode (empty BinaryPath) remains completely separate.
	attached, attachedErr := NewOMLXBackend(OMLXConfig{BaseURL: otherSrv.URL})
	if attachedErr != nil {
		t.Fatalf("attached mode with arbitrary BaseURL port failed: %v", attachedErr)
	}
	_ = attached.Close(context.Background())
}

func TestOMLXTuningDrainAndRollbackRealFenceReleaseBounded(t *testing.T) {
	t.Parallel()

	runPath := func(t *testing.T, rollbackPath bool) {
		t.Helper()
		backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})

		var (
			blockTransport atomic.Bool
			transportCalls atomic.Int32
			activeCalls    atomic.Int32
		)
		releaseTransport := make(chan struct{})
		var releaseOnce sync.Once
		baseTransport := backend.telemetry.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		backend.telemetry.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if blockTransport.Load() {
					transportCalls.Add(1)
					activeCalls.Add(1)
					defer activeCalls.Add(-1)
					<-releaseTransport
					return nil, errors.New("released")
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		lib := New(Options{
			Backends:          []LocalModelBackend{backend},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(func() {
			releaseOnce.Do(func() { close(releaseTransport) })
			lib.Close()
			waitFor(t, "blocked transport calls exit after cleanup release", func() bool {
				return activeCalls.Load() == 0
			})
		})

		env := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER": "1",
			"PATH":                    os.Getenv("PATH"),
		})

		var tx OMLXTuningTx
		if rollbackPath {
			nextGuard := 12
			res, err := backend.ApplyRuntimeRestartTuningWithToken(context.Background(), env, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				ActiveRequests: func(context.Context) (int, error) { return 0, nil },
				HealthFn:       func(context.Context) bool { return true },
			})
			if err != nil {
				t.Fatalf("seed ApplyRuntimeRestartTuningWithToken: %v", err)
			}
			tx.Record(res)
			waitFor(t, "seed fence reconcile settles before blocking transport", func() bool {
				lib.mu.Lock()
				idle := !lib.crashRestart.fenceReconcileRunning && !lib.crashRestart.fenceReconcilePending
				lib.mu.Unlock()
				return idle
			})
		}

		blockTransport.Store(true)

		callerCtx, callerCancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
		defer callerCancel()

		errCh := make(chan error, 1)
		started := time.Now()
		go func() {
			if rollbackPath {
				_, rbErr := backend.RollbackTuningTx(callerCtx, env, &tx, OMLXRestartTuningOptions{
					DrainTimeout:    40 * time.Millisecond,
					RollbackTimeout: 40 * time.Millisecond,
					PollInterval:    5 * time.Millisecond,
				})
				errCh <- rbErr
				return
			}
			nextGuard := 12
			errCh <- backend.ApplyRuntimeRestartTuning(callerCtx, env, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				DrainTimeout: 40 * time.Millisecond,
				PollInterval: 5 * time.Millisecond,
			})
		}()

		select {
		case opErr := <-errCh:
			if !errors.Is(opErr, context.DeadlineExceeded) {
				t.Fatalf("expected context.DeadlineExceeded while transport blocked, got %v", opErr)
			}
			if elapsed := time.Since(started); elapsed > 180*time.Millisecond {
				t.Fatalf("operation took %v, exceeded bounded deadline", elapsed)
			}
		case <-time.After(220 * time.Millisecond):
			t.Fatalf("operation still blocked past 220ms under real fence release (transportCalls=%d activeCalls=%d)",
				transportCalls.Load(), activeCalls.Load())
		}

		if !backend.tuningMu.TryLock() {
			t.Fatal("tuningMu remained held after bounded operation return")
		}
		backend.tuningMu.Unlock()

		lib.mu.Lock()
		fenceCount := lib.crashRestart.fenceCount
		lib.mu.Unlock()
		if fenceCount != 0 {
			t.Fatalf("real crash fenceCount = %d after return, want 0", fenceCount)
		}
		if got := transportCalls.Load(); got > 1 {
			t.Fatalf("real fence release issued unbounded extra transport calls while blocked: transportCalls=%d, want <= 1", got)
		}
	}

	t.Run("direct_apply_real_fence_release_bounded", func(t *testing.T) {
		t.Parallel()
		runPath(t, false)
	})
	t.Run("rollback_tx_real_fence_release_bounded", func(t *testing.T) {
		t.Parallel()
		runPath(t, true)
	})
}

func TestOMLXTuningDrainActivityFailClosedOnEmptyUnknownNegative(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		body string
	}{
		{name: "empty_object", body: `{}`},
		{name: "unrecognized_fields", body: `{"other":3}`},
		{name: "negative_active_requests", body: `{"active_requests":-1}`},
		{name: "negative_phase_counts", body: `{"waiting":-1,"prefilling":-1,"generating":-1}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
			genBefore, exitedBefore := backend.ProcessGenerationAndExited()

			baseTransport := backend.telemetry.client.Transport
			if baseTransport == nil {
				baseTransport = http.DefaultTransport
			}
			backend.telemetry.client = &http.Client{
				Timeout: 5 * time.Second,
				Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
					if r.URL.Path == "/admin/api/activity" {
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Header:     http.Header{"Content-Type": []string{"application/json"}},
							Body:       io.NopCloser(bytes.NewBufferString(tc.body)),
						}, nil
					}
					return baseTransport.RoundTrip(r)
				}),
			}

			nextGuard := 12
			env := withFakeGoRace(map[string]string{
				"LINGER_FAKE_OMLX_SERVER": "1",
				"PATH":                    os.Getenv("PATH"),
			})
			err := backend.ApplyRuntimeRestartTuning(context.Background(), env, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				DrainTimeout: 80 * time.Millisecond,
				PollInterval: 10 * time.Millisecond,
			})
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("activity payload %s must fail closed with context.DeadlineExceeded, got %v", tc.body, err)
			}
			curGen, _ := backend.ProcessGenerationAndExited()
			if curGen != genBefore || isClosedChan(exitedBefore) || !backend.Running() {
				t.Fatalf("activity payload %s stopped live child (gen %d -> %d, exited=%v, running=%v)",
					tc.body, genBefore, curGen, isClosedChan(exitedBefore), backend.Running())
			}
		})
	}

	t.Run("negative_callback_and_explicit_zero_behavior", func(t *testing.T) {
		t.Parallel()
		backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
		genBefore, exitedBefore := backend.ProcessGenerationAndExited()

		nextGuard := 12
		env := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER": "1",
			"PATH":                    os.Getenv("PATH"),
		})
		negErr := backend.ApplyRuntimeRestartTuning(context.Background(), env, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			DrainTimeout:   60 * time.Millisecond,
			PollInterval:   10 * time.Millisecond,
			ActiveRequests: func(context.Context) (int, error) { return -1, nil },
		})
		if !errors.Is(negErr, context.DeadlineExceeded) {
			t.Fatalf("negative ActiveRequests callback must fail closed, got %v", negErr)
		}
		curGen, _ := backend.ProcessGenerationAndExited()
		if curGen != genBefore || isClosedChan(exitedBefore) || !backend.Running() {
			t.Fatalf("negative ActiveRequests callback stopped child (gen %d -> %d)", genBefore, curGen)
		}

		// Explicit zero activity payload authorizes idle restart.
		if okErr := backend.ApplyRuntimeRestartTuning(context.Background(), env, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			DrainTimeout:       2 * time.Second,
			PollInterval:       10 * time.Millisecond,
			HealthTimeout:      5 * time.Second,
			HealthPollInterval: 15 * time.Millisecond,
		}); okErr != nil {
			t.Fatalf("explicit zero activity payload should authorize restart, got %v", okErr)
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 12 {
			t.Fatalf("expected committed guard 12 after explicit zero drain, got %d", got)
		}
	})
}

func TestOMLXTuningProbeSaturationDoesNotStopHealthyGeneration(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
	env := withFakeGoRace(map[string]string{
		"LINGER_FAKE_OMLX_SERVER": "1",
		"PATH":                    os.Getenv("PATH"),
	})

	releaseHung := make(chan struct{})
	var releaseOnce sync.Once
	var totalHealthCalls atomic.Int32
	var activeHungCalls atomic.Int32
	t.Cleanup(func() {
		releaseOnce.Do(func() { close(releaseHung) })
		waitFor(t, "hung probes exit on cleanup", func() bool {
			return activeHungCalls.Load() == 0
		})
	})

	baseTransport := backend.telemetry.client.Transport
	if baseTransport == nil {
		baseTransport = http.DefaultTransport
	}
	backend.telemetry.client = &http.Client{
		Timeout: 5 * time.Second,
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == "/health" {
				if totalHealthCalls.Add(1) <= 2 {
					activeHungCalls.Add(1)
					defer activeHungCalls.Add(-1)
					<-releaseHung
					return nil, errors.New("hung probe released")
				}
			}
			return baseTransport.RoundTrip(r)
		}),
	}
	backend.mu.Lock()
	backend.cfg.ReadyTimeout = 180 * time.Millisecond
	backend.readyPollInterval = 10 * time.Millisecond
	backend.mu.Unlock()

	// Saturate both backend-wide probe slots across two earlier generations.
	for i := 0; i < 2; i++ {
		cCtx, cCancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		_ = backend.EnsureManagedProcessReady(cCtx)
		cCancel()
		if err := backend.Stop(context.Background()); err != nil {
			t.Fatalf("Stop #%d: %v", i+1, err)
		}
		if err := backend.Start(context.Background(), env); err != nil {
			t.Fatalf("Start #%d: %v", i+1, err)
		}
	}

	gen5, exited5 := backend.ProcessGenerationAndExited()
	// Verify generation 5 is actually serving HTTP 200 directly.
	waitFor(t, "generation 5 serves HTTP 200 directly", func() bool {
		req, reqErr := http.NewRequestWithContext(context.Background(), http.MethodGet, backend.baseURL+"/health", nil)
		if reqErr != nil {
			return false
		}
		resp, respErr := baseTransport.RoundTrip(req)
		if respErr != nil {
			return false
		}
		_ = resp.Body.Close()
		return resp.StatusCode == http.StatusOK
	})

	satErr := backend.EnsureManagedProcessReady(context.Background())
	if satErr == nil {
		t.Fatal("expected EnsureManagedProcessReady to report probe saturation while both slots are held by hung probes")
	}

	curGen, _ := backend.ProcessGenerationAndExited()
	backend.mu.Lock()
	unhealthy := backend.consecutiveUnhealthy
	unexpected := backend.unexpectedExit
	pendingMap := len(backend.inflightHealthProbes)
	backend.mu.Unlock()

	if curGen != gen5 || isClosedChan(exited5) || !backend.Running() {
		t.Fatalf("probe saturation killed/replaced healthy generation %d -> %d (exited=%v running=%v)",
			gen5, curGen, isClosedChan(exited5), backend.Running())
	}
	if unhealthy != 0 || unexpected {
		t.Fatalf("probe saturation polluted healthy generation counters: consecutiveUnhealthy=%d unexpectedExit=%v",
			unhealthy, unexpected)
	}
	if totalHealthCalls.Load() != 2 || pendingMap != 2 {
		t.Fatalf("expected exactly 2 hung probes tracked, got totalHealthCalls=%d pendingMap=%d",
			totalHealthCalls.Load(), pendingMap)
	}

	// Releasing the two old hung probes clears the cap and readiness succeeds on gen5.
	releaseOnce.Do(func() { close(releaseHung) })
	waitFor(t, "inflight health probes drained", func() bool {
		backend.mu.Lock()
		n := len(backend.inflightHealthProbes)
		backend.mu.Unlock()
		return n == 0
	})
	if err := backend.EnsureManagedProcessReady(context.Background()); err != nil {
		t.Fatalf("EnsureManagedProcessReady after releasing hung probes failed: %v", err)
	}
	afterGen, _ := backend.ProcessGenerationAndExited()
	if afterGen != gen5 {
		t.Fatalf("expected same healthy generation %d after recovery, got %d", gen5, afterGen)
	}
}

func TestOMLXTuningCancelQueuedCallsAndNestedRollbackDeadline(t *testing.T) {
	t.Parallel()

	t.Run("queued_direct_apply_and_rollback_tx_honor_40ms_deadline", func(t *testing.T) {
		t.Parallel()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			Host:                  "127.0.0.1",
			Port:                  freeLoopbackPort(t),
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		seedOpts := OMLXRestartTuningOptions{
			ActiveRequests: func(context.Context) (int, error) { return 0, nil },
			StopFn:         func(context.Context) error { return nil },
			StartFn:        func(context.Context, OMLXConfig, map[string]string) error { return nil },
			HealthFn:       func(context.Context) bool { return true },
		}
		seedGuard := 12
		seedRes, err := backend.ApplyRuntimeRestartTuningWithToken(context.Background(), nil, OMLXRestartTuningPatch{
			MemoryGuardGB: &seedGuard,
		}, seedOpts)
		if err != nil {
			t.Fatalf("seed apply: %v", err)
		}
		var tx OMLXTuningTx
		tx.Record(seedRes)

		drainEntered := make(chan struct{})
		releaseFirst := make(chan struct{})
		var enteredOnce sync.Once
		var releaseOnce sync.Once
		t.Cleanup(func() { releaseOnce.Do(func() { close(releaseFirst) }) })

		firstDone := make(chan error, 1)
		holdGuard := 10
		go func() {
			firstDone <- backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
				MemoryGuardGB: &holdGuard,
			}, OMLXRestartTuningOptions{
				DrainTimeout: 360 * time.Millisecond,
				PollInterval: 10 * time.Millisecond,
				ActiveRequests: func(dCtx context.Context) (int, error) {
					enteredOnce.Do(func() { close(drainEntered) })
					select {
					case <-releaseFirst:
					case <-dCtx.Done():
					}
					return 1, nil
				},
				StopFn:   func(context.Context) error { return nil },
				StartFn:  func(context.Context, OMLXConfig, map[string]string) error { return nil },
				HealthFn: func(context.Context) bool { return true },
			})
		}()

		select {
		case <-drainEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("first apply never entered drain")
		}

		// Queued direct apply with 40ms caller deadline must fail promptly (~40ms, not 360ms).
		directCtx, directCancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		directStart := time.Now()
		directGuard := 11
		directErr := backend.ApplyRuntimeRestartTuning(directCtx, nil, OMLXRestartTuningPatch{
			MemoryGuardGB: &directGuard,
		}, OMLXRestartTuningOptions{
			DrainTimeout: 40 * time.Millisecond,
		})
		directElapsed := time.Since(directStart)
		directCancel()
		if !errors.Is(directErr, context.DeadlineExceeded) {
			t.Fatalf("queued direct apply err = %v, want context.DeadlineExceeded", directErr)
		}
		if directElapsed >= 200*time.Millisecond {
			t.Fatalf("queued direct apply waited %v behind blocked holder, want < 200ms", directElapsed)
		}

		// Queued transaction rollback with 40ms caller deadline + 40ms RollbackTimeout must fail promptly.
		rbCtx, rbCancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		rbStart := time.Now()
		_, rbErr := backend.RollbackTuningTx(rbCtx, nil, &tx, OMLXRestartTuningOptions{
			RollbackTimeout: 40 * time.Millisecond,
			ActiveRequests:  func(context.Context) (int, error) { return 0, nil },
			StopFn:          func(context.Context) error { return nil },
			StartFn:         func(context.Context, OMLXConfig, map[string]string) error { return nil },
			HealthFn:        func(context.Context) bool { return true },
		})
		rbElapsed := time.Since(rbStart)
		rbCancel()
		if !errors.Is(rbErr, context.DeadlineExceeded) {
			t.Fatalf("queued RollbackTuningTx err = %v, want context.DeadlineExceeded", rbErr)
		}
		if rbElapsed >= 200*time.Millisecond {
			t.Fatalf("queued RollbackTuningTx waited %v behind blocked holder, want < 200ms", rbElapsed)
		}

		releaseOnce.Do(func() { close(releaseFirst) })
		if firstErr := <-firstDone; firstErr == nil {
			t.Fatal("expected blocked first apply to time out")
		}
	})

	t.Run("nested_rollback_tx_respects_single_80ms_budget", func(t *testing.T) {
		t.Parallel()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			Host:                  "127.0.0.1",
			Port:                  freeLoopbackPort(t),
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		seedGuard := 12
		seedRes, err := backend.ApplyRuntimeRestartTuningWithToken(context.Background(), nil, OMLXRestartTuningPatch{
			MemoryGuardGB: &seedGuard,
		}, OMLXRestartTuningOptions{
			ActiveRequests: func(context.Context) (int, error) { return 0, nil },
			StopFn:         func(context.Context) error { return nil },
			StartFn:        func(context.Context, OMLXConfig, map[string]string) error { return nil },
			HealthFn:       func(context.Context) bool { return true },
		})
		if err != nil {
			t.Fatalf("seed apply: %v", err)
		}
		var tx OMLXTuningTx
		tx.Record(seedRes)

		var healthCalls atomic.Int32
		started := time.Now()
		_, rbErr := backend.RollbackTuningTx(context.Background(), nil, &tx, OMLXRestartTuningOptions{
			RollbackTimeout:    80 * time.Millisecond,
			HealthTimeout:      80 * time.Millisecond,
			HealthPollInterval: 10 * time.Millisecond,
			ActiveRequests:     func(context.Context) (int, error) { return 0, nil },
			StopFn:             func(context.Context) error { return nil },
			StartFn:            func(context.Context, OMLXConfig, map[string]string) error { return nil },
			HealthFn: func(hCtx context.Context) bool {
				healthCalls.Add(1)
				<-hCtx.Done()
				return false
			},
		})
		elapsed := time.Since(started)
		if !errors.Is(rbErr, context.DeadlineExceeded) {
			t.Fatalf("nested RollbackTuningTx err = %v, want context.DeadlineExceeded", rbErr)
		}
		if elapsed >= 135*time.Millisecond {
			t.Fatalf("nested RollbackTuningTx doubled 80ms budget: elapsed=%v healthCalls=%d", elapsed, healthCalls.Load())
		}
	})
}

func TestOMLXTuningHookDeadlinesCapAndLateStartAfterRollback(t *testing.T) {
	t.Parallel()

	t.Run("primary_start_hook_bounded_capped_and_late_completion_never_clobbers_rollback", func(t *testing.T) {
		t.Parallel()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			Host:                  "127.0.0.1",
			Port:                  freeLoopbackPort(t),
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		releaseStart := make(chan struct{})
		var releaseOnce sync.Once
		var pendingStarts atomic.Int32
		t.Cleanup(func() {
			releaseOnce.Do(func() { close(releaseStart) })
			waitFor(t, "pending start hook exits on cleanup", func() bool {
				return pendingStarts.Load() == 0
			})
			_ = backend.Close(context.Background())
		})

		var fenceHeld atomic.Bool
		backend.setRestartFenceHook(func(string) (func(), error) {
			fenceHeld.Store(true)
			return func() { fenceHeld.Store(false) }, nil
		})

		var (
			firstHadDeadline atomic.Bool
			simulatedGuard   atomic.Int32
		)
		simulatedGuard.Store(15)

		startFn := func(startCtx context.Context, cfg OMLXConfig, _ map[string]string) error {
			if cfg.MemoryGuardGB == 12 {
				_, ok := startCtx.Deadline()
				firstHadDeadline.Store(ok)
				pendingStarts.Add(1)
				defer pendingStarts.Add(-1)
				<-releaseStart
				if startCtx.Err() == nil {
					simulatedGuard.Store(int32(cfg.MemoryGuardGB))
				}
				return startCtx.Err()
			}
			simulatedGuard.Store(int32(cfg.MemoryGuardGB))
			return nil
		}

		callerCtx, callerCancel := context.WithCancel(context.Background())
		defer callerCancel()
		nextGuard := 12

		errCh := make(chan error, 1)
		go func() {
			errCh <- backend.ApplyRuntimeRestartTuning(callerCtx, nil, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				HealthTimeout:   40 * time.Millisecond,
				RollbackTimeout: 40 * time.Millisecond,
				ActiveRequests:  func(context.Context) (int, error) { return 0, nil },
				StopFn:          func(context.Context) error { return nil },
				StartFn:         startFn,
				HealthFn:        func(context.Context) bool { return true },
			})
		}()

		select {
		case firstErr := <-errCh:
			if firstErr == nil {
				t.Fatal("expected primary blocked StartFn to time out")
			}
			if strings.Contains(firstErr.Error(), "restored previous config") {
				t.Fatalf("timed-out unconfirmed StartFn must not claim restored previous config: %v", firstErr)
			}
		case <-time.After(170 * time.Millisecond):
			callerCancel()
			t.Fatalf("primary StartFn without caller deadline stayed blocked at 170ms (hasDeadline=%v fenceHeld=%v)",
				firstHadDeadline.Load(), fenceHeld.Load())
		}

		if !firstHadDeadline.Load() {
			t.Fatal("primary StartFn context lacked a finite phase deadline")
		}
		if fenceHeld.Load() {
			t.Fatal("fence remained held after primary StartFn phase deadline")
		}
		if !backend.tuningMu.TryLock() {
			t.Fatal("tuningMu remained locked after primary StartFn phase deadline")
		}
		backend.tuningMu.Unlock()

		// Issue three additional calls with 25ms deadlines while the first hook is still blocked.
		for i := 0; i < 3; i++ {
			cCtx, cCancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
			_ = backend.ApplyRuntimeRestartTuning(cCtx, nil, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				HealthTimeout:   25 * time.Millisecond,
				RollbackTimeout: 25 * time.Millisecond,
				ActiveRequests:  func(context.Context) (int, error) { return 0, nil },
				StopFn:          func(context.Context) error { return nil },
				StartFn:         startFn,
				HealthFn:        func(context.Context) bool { return true },
			})
			cCancel()
		}

		if got := pendingStarts.Load(); got > 1 {
			t.Fatalf("unbounded StartFn callbacks accumulated: pendingStarts=%d, want <= 1", got)
		}

		releaseOnce.Do(func() { close(releaseStart) })
		waitFor(t, "late start callback drains", func() bool {
			return pendingStarts.Load() == 0
		})
		if got := simulatedGuard.Load(); got != 15 {
			t.Fatalf("late StartFn applied stale guard %d after rollback, want 15", got)
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
			t.Fatalf("backend guard = %d, want 15", got)
		}
	})

	t.Run("primary_oneshot_health_hook_bounded_and_capped", func(t *testing.T) {
		t.Parallel()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx-fake",
			Host:                  "127.0.0.1",
			Port:                  freeLoopbackPort(t),
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		releaseHealth := make(chan struct{})
		var releaseOnce sync.Once
		var pendingHealth atomic.Int32
		t.Cleanup(func() {
			releaseOnce.Do(func() { close(releaseHealth) })
			waitFor(t, "pending health hook exits on cleanup", func() bool {
				return pendingHealth.Load() == 0
			})
			_ = backend.Close(context.Background())
		})

		var healthHadDeadline atomic.Bool
		healthEntered := make(chan struct{})
		var enteredOnce sync.Once

		healthFn := func(hCtx context.Context) bool {
			_, ok := hCtx.Deadline()
			healthHadDeadline.Store(ok)
			pendingHealth.Add(1)
			defer pendingHealth.Add(-1)
			enteredOnce.Do(func() { close(healthEntered) })
			<-releaseHealth
			return false
		}

		callerCtx, callerCancel := context.WithCancel(context.Background())
		defer callerCancel()
		nextGuard := 12

		errCh := make(chan error, 1)
		go func() {
			errCh <- backend.ApplyRuntimeRestartTuning(callerCtx, nil, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				RollbackTimeout: 40 * time.Millisecond,
				ActiveRequests:  func(context.Context) (int, error) { return 0, nil },
				StopFn:          func(context.Context) error { return nil },
				StartFn:         func(context.Context, OMLXConfig, map[string]string) error { return nil },
				HealthFn:        healthFn,
			})
		}()

		select {
		case <-healthEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("primary HealthFn never entered")
		}
		if !healthHadDeadline.Load() {
			callerCancel()
			t.Fatalf("primary one-shot HealthFn context lacked a finite phase deadline (err=%v)", <-errCh)
		}

		callerCancel()
		select {
		case healthErr := <-errCh:
			if healthErr == nil {
				t.Fatal("expected canceled primary HealthFn call to return error")
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatal("primary HealthFn did not abort after caller cancel")
		}

		// Three more calls with 25ms deadlines while first HealthFn is still blocked.
		for i := 0; i < 3; i++ {
			cCtx, cCancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
			_ = backend.ApplyRuntimeRestartTuning(cCtx, nil, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				RollbackTimeout: 25 * time.Millisecond,
				ActiveRequests:  func(context.Context) (int, error) { return 0, nil },
				StopFn:          func(context.Context) error { return nil },
				StartFn:         func(context.Context, OMLXConfig, map[string]string) error { return nil },
				HealthFn:        healthFn,
			})
			cCancel()
		}

		if got := pendingHealth.Load(); got > 1 {
			t.Fatalf("unbounded HealthFn callbacks accumulated: pendingHealth=%d, want <= 1", got)
		}
	})
}

func TestOMLXTuningExpiredRollbackQuarantinesProvisionalGuard(t *testing.T) {
	t.Parallel()

	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{
		"GORACE": "atexit_sleep_ms=0",
	})
	baseEnv := withFakeGoRace(map[string]string{
		"LINGER_FAKE_OMLX_SERVER": "1",
		"PATH":                    os.Getenv("PATH"),
	})

	guard12 := 12
	applyRes, err := backend.ApplyRuntimeRestartTuningWithToken(context.Background(), baseEnv, OMLXRestartTuningPatch{
		MemoryGuardGB: &guard12,
	}, OMLXRestartTuningOptions{
		DrainTimeout:       2 * time.Second,
		PollInterval:       10 * time.Millisecond,
		HealthTimeout:      5 * time.Second,
		HealthPollInterval: 15 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("seed ApplyRuntimeRestartTuningWithToken(12): %v", err)
	}
	var tx OMLXTuningTx
	tx.Record(applyRes)
	if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 12 {
		t.Fatalf("seed CurrentRestartTuning guard = %d, want 12", got)
	}
	if got := backend.DefaultMemoryGuard().LimitGB; got != 12 {
		t.Fatalf("seed DefaultMemoryGuard limit = %d, want 12", got)
	}

	slowEnv := withFakeGoRace(map[string]string{
		"LINGER_FAKE_OMLX_SERVER":          "1",
		"LINGER_FAKE_OMLX_HEALTH_DELAY_MS": "180",
		"PATH":                             os.Getenv("PATH"),
	})
	started := time.Now()
	changed, rbErr := backend.RollbackTuningTx(context.Background(), slowEnv, &tx, OMLXRestartTuningOptions{
		DrainTimeout:       2 * time.Second,
		PollInterval:       10 * time.Millisecond,
		RollbackTimeout:    80 * time.Millisecond,
		HealthTimeout:      80 * time.Millisecond,
		HealthPollInterval: 10 * time.Millisecond,
	})
	elapsed := time.Since(started)
	if changed {
		t.Fatalf("expired 80ms RollbackTuningTx returned changed=true (err=%v)", rbErr)
	}
	if !errors.Is(rbErr, context.DeadlineExceeded) {
		t.Fatalf("expired 80ms RollbackTuningTx err = %v, want context.DeadlineExceeded", rbErr)
	}
	if elapsed >= 150*time.Millisecond {
		t.Fatalf("expired 80ms RollbackTuningTx overran budget: elapsed=%v", elapsed)
	}

	// Wait past the 180ms fake health startup delay to confirm the provisional
	// guard-15 child cannot recover in the background and diverge from b.cfg.
	time.Sleep(220 * time.Millisecond)

	backend.mu.Lock()
	liveRunning := backend.running
	var liveCmdLine string
	if backend.cmd != nil {
		liveCmdLine = strings.Join(backend.cmd.Args, " ")
	}
	genAfterTimeout := backend.processGeneration
	backend.mu.Unlock()
	if liveRunning && strings.Contains(liveCmdLine, "--memory-guard-gb 15") && backend.CurrentRestartTuning().MemoryGuardGB == 12 {
		t.Fatalf("expired rollback left provisional guard-15 child live while backend reports 12 (gen=%d cmd=%q)", genAfterTimeout, liveCmdLine)
	}
	healthCtx, healthCancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	healthyAfterExpiry := backend.Healthy(healthCtx)
	healthCancel()
	if healthyAfterExpiry {
		t.Fatalf("quarantined provisional child must not report Healthy=true after expired rollback (gen=%d cmd=%q cur=%d base=%d)",
			genAfterTimeout, liveCmdLine, backend.CurrentRestartTuning().MemoryGuardGB, backend.DefaultMemoryGuard().LimitGB)
	}

	// Verify EnsureManagedProcessReady recovers onto the committed guard (12)
	// on a new generation matching both CurrentRestartTuning and DefaultMemoryGuard.
	readyCtx, readyCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer readyCancel()
	if err := backend.EnsureManagedProcessReady(readyCtx); err != nil {
		t.Fatalf("EnsureManagedProcessReady after expired rollback: %v", err)
	}
	backend.mu.Lock()
	var recoveredCmdLine string
	if backend.cmd != nil {
		recoveredCmdLine = strings.Join(backend.cmd.Args, " ")
	}
	recoveredGen := backend.processGeneration
	backend.mu.Unlock()
	wantFlag := fmt.Sprintf("--memory-guard-gb %d", backend.CurrentRestartTuning().MemoryGuardGB)
	if !strings.Contains(recoveredCmdLine, wantFlag) {
		t.Fatalf("recovered live child cmd %q does not match committed guard flag %q (gen=%d)", recoveredCmdLine, wantFlag, recoveredGen)
	}
	if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 12 {
		t.Fatalf("recovered CurrentRestartTuning guard = %d, want 12", got)
	}
	if got := backend.DefaultMemoryGuard().LimitGB; got != 12 {
		t.Fatalf("recovered DefaultMemoryGuard limit = %d, want 12", got)
	}

	// A subsequent RollbackTuningTx with sufficient budget succeeds and aligns
	// live command, CurrentRestartTuning, and DefaultMemoryGuard back to 15.
	changed2, rbErr2 := backend.RollbackTuningTx(context.Background(), baseEnv, &tx, OMLXRestartTuningOptions{
		DrainTimeout:       2 * time.Second,
		PollInterval:       10 * time.Millisecond,
		RollbackTimeout:    5 * time.Second,
		HealthTimeout:      5 * time.Second,
		HealthPollInterval: 15 * time.Millisecond,
	})
	if !changed2 || rbErr2 != nil {
		t.Fatalf("retry RollbackTuningTx with sufficient budget = (%v, %v), want (true, nil)", changed2, rbErr2)
	}
	backend.mu.Lock()
	var restoredCmdLine string
	if backend.cmd != nil {
		restoredCmdLine = strings.Join(backend.cmd.Args, " ")
	}
	backend.mu.Unlock()
	if !strings.Contains(restoredCmdLine, "--memory-guard-gb 15") {
		t.Fatalf("restored live child cmd %q missing --memory-guard-gb 15", restoredCmdLine)
	}
	if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
		t.Fatalf("restored CurrentRestartTuning guard = %d, want 15", got)
	}
	if got := backend.DefaultMemoryGuard().LimitGB; got != 15 {
		t.Fatalf("restored DefaultMemoryGuard limit = %d, want 15", got)
	}
}

func TestOMLXTuningDrainActivityRejectsIncompletePhaseAndNestedPayloads(t *testing.T) {
	t.Parallel()

	incompletePayloads := []struct {
		name string
		body string
	}{
		{name: "waiting_requests_only", body: `{"waiting_requests":0}`},
		{name: "null_active_with_queued_only", body: `{"active_requests":null,"queued":[]}`},
		{name: "prefilling_only", body: `{"prefilling":0}`},
		{name: "generating_only", body: `{"generating":0}`},
		{name: "running_requests_only", body: `{"running_requests":0}`},
		{name: "nested_model_missing_counts", body: `{"active_models":{"models":[{"active_requests":0},{"id":"noCounts"}]}}`},
		{name: "nested_empty_object", body: `{"active_models":{}}`},
	}

	now := time.Now().UTC()
	for _, tc := range incompletePayloads {
		t.Run("decode_rejects_"+tc.name, func(t *testing.T) {
			t.Parallel()
			snap, err := decodeOMLXActivity([]byte(tc.body), now)
			if err != nil {
				t.Fatalf("decodeOMLXActivity(%s): unexpected error %v", tc.body, err)
			}
			if snap.confirmedIdle() {
				t.Fatalf("incomplete activity payload %s falsely reported confirmedIdle=true (snap=%+v)", tc.body, snap)
			}
		})
	}

	completeIdlePayloads := []struct {
		name string
		body string
	}{
		{name: "active_requests_zero", body: `{"active_requests":0}`},
		{name: "active_and_waiting_zero", body: `{"active_requests":0,"waiting_requests":0}`},
		{name: "all_three_phases_zero", body: `{"waiting":0,"prefilling":0,"generating":0}`},
		{name: "empty_requests_array", body: `{"requests":[]}`},
		{name: "nested_empty_models", body: `{"active_models":{"models":[]}}`},
		{name: "nested_total_active_zero", body: `{"active_models":{"total_active_requests":0,"models":[{"id":"noCounts"}]}}`},
		{name: "nested_all_models_complete", body: `{"active_models":{"models":[{"active_requests":0},{"waiting":[],"prefilling":[],"generating":[]}]}}`},
	}
	for _, tc := range completeIdlePayloads {
		t.Run("decode_accepts_"+tc.name, func(t *testing.T) {
			t.Parallel()
			snap, err := decodeOMLXActivity([]byte(tc.body), now)
			if err != nil {
				t.Fatalf("decodeOMLXActivity(%s): unexpected error %v", tc.body, err)
			}
			if !snap.confirmedIdle() {
				t.Fatalf("complete idle payload %s failed to report confirmedIdle=true (snap=%+v)", tc.body, snap)
			}
		})
	}

	t.Run("waiting_requests_zero_alone_never_stops_live_child", func(t *testing.T) {
		t.Parallel()
		backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
		genBefore, exitedBefore := backend.ProcessGenerationAndExited()

		baseTransport := backend.telemetry.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		backend.telemetry.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/admin/api/activity" {
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(bytes.NewBufferString(`{"waiting_requests":0}`)),
					}, nil
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		nextGuard := 12
		env := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER": "1",
			"PATH":                    os.Getenv("PATH"),
		})
		err := backend.ApplyRuntimeRestartTuning(context.Background(), env, OMLXRestartTuningPatch{
			MemoryGuardGB: &nextGuard,
		}, OMLXRestartTuningOptions{
			DrainTimeout: 80 * time.Millisecond,
			PollInterval: 10 * time.Millisecond,
		})
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("waiting_requests=0 alone must fail closed with context.DeadlineExceeded, got %v", err)
		}
		curGen, _ := backend.ProcessGenerationAndExited()
		if curGen != genBefore || isClosedChan(exitedBefore) || !backend.Running() {
			t.Fatalf("waiting_requests=0 alone stopped live child (gen %d -> %d, exited=%v, running=%v)",
				genBefore, curGen, isClosedChan(exitedBefore), backend.Running())
		}
	})
}

func TestOMLXTuningCancelledSnapshotSlotDoesNotReplaceHealthyChild(t *testing.T) {
	t.Parallel()

	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
	gen1, exited1 := backend.ProcessGenerationAndExited()

	releaseFirst := make(chan struct{})
	var releaseOnce sync.Once
	var healthCalls atomic.Int32
	var activeBlocked atomic.Int32
	t.Cleanup(func() {
		releaseOnce.Do(func() { close(releaseFirst) })
		waitFor(t, "blocked first health call exits", func() bool {
			return activeBlocked.Load() == 0
		})
	})

	baseTransport := backend.telemetry.client.Transport
	if baseTransport == nil {
		baseTransport = http.DefaultTransport
	}
	backend.telemetry.client = &http.Client{
		Timeout: 5 * time.Second,
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == "/health" && healthCalls.Add(1) == 1 {
				activeBlocked.Add(1)
				defer activeBlocked.Add(-1)
				<-releaseFirst
				return nil, errors.New("released")
			}
			return baseTransport.RoundTrip(r)
		}),
	}
	backend.mu.Lock()
	backend.cfg.ReadyTimeout = 180 * time.Millisecond
	backend.readyPollInterval = 10 * time.Millisecond
	backend.mu.Unlock()

	snapCtx, snapCancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	_, _, _ = backend.Snapshot(snapCtx, time.Now().UTC())
	snapCancel()

	backend.mu.Lock()
	p := backend.inflightHealthProbes[gen1]
	slotCancelled := p != nil && p.cancelled
	backend.mu.Unlock()
	if !slotCancelled {
		t.Fatal("precondition failed: expected cancelled generation-local probe slot")
	}

	// Confirm the child itself is serving HTTP 200 directly.
	req, reqErr := http.NewRequestWithContext(context.Background(), http.MethodGet, backend.baseURL+"/health", nil)
	if reqErr != nil {
		t.Fatalf("build direct /health request: %v", reqErr)
	}
	resp, respErr := baseTransport.RoundTrip(req)
	if respErr != nil {
		t.Fatalf("direct /health failed: %v", respErr)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("direct /health status = %d, want 200", resp.StatusCode)
	}

	readyErr := backend.EnsureManagedProcessReady(context.Background())
	if !errors.Is(readyErr, errOMLXHealthProbeSaturated) {
		t.Fatalf("EnsureManagedProcessReady under cancelled slot err = %v, want errOMLXHealthProbeSaturated", readyErr)
	}

	curGen, _ := backend.ProcessGenerationAndExited()
	backend.mu.Lock()
	unhealthy := backend.consecutiveUnhealthy
	unexpected := backend.unexpectedExit
	backend.mu.Unlock()
	if curGen != gen1 || isClosedChan(exited1) || !backend.Running() {
		t.Fatalf("cancelled snapshot slot replaced healthy child (gen %d -> %d, exited=%v, running=%v)",
			gen1, curGen, isClosedChan(exited1), backend.Running())
	}
	if unhealthy != 0 || unexpected {
		t.Fatalf("cancelled snapshot slot polluted failure counters: consecutiveUnhealthy=%d unexpectedExit=%v", unhealthy, unexpected)
	}

	// Unblocking the cancelled probe allows EnsureManagedProcessReady to succeed
	// on the exact original generation without replacing the child.
	releaseOnce.Do(func() { close(releaseFirst) })
	waitFor(t, "cancelled probe slot clears", func() bool {
		backend.mu.Lock()
		n := len(backend.inflightHealthProbes)
		backend.mu.Unlock()
		return n == 0
	})
	if err := backend.EnsureManagedProcessReady(context.Background()); err != nil {
		t.Fatalf("EnsureManagedProcessReady after releasing cancelled slot: %v", err)
	}
	finalGen, _ := backend.ProcessGenerationAndExited()
	if finalGen != gen1 || isClosedChan(exited1) {
		t.Fatalf("expected original generation %d to survive, got %d (exited=%v)", gen1, finalGen, isClosedChan(exited1))
	}
}

func TestOMLXTuningCoalescedSnapshot503CountsSingleStrike(t *testing.T) {
	t.Parallel()

	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
	seedSnap, _, err := backend.Snapshot(context.Background(), time.Now().UTC())
	if err != nil || len(seedSnap.Models) == 0 {
		t.Fatalf("seed Snapshot failed: err=%v models=%d", err, len(seedSnap.Models))
	}
	gen0, _ := backend.ProcessGenerationAndExited()

	hold503 := make(chan struct{})
	var holdOnce sync.Once
	var mode atomic.Int32 // 1 = hold single 503 until released, 2 = immediate 503, 0 = passthrough
	var health503Calls atomic.Int32
	t.Cleanup(func() { holdOnce.Do(func() { close(hold503) }) })

	baseTransport := backend.telemetry.client.Transport
	if baseTransport == nil {
		baseTransport = http.DefaultTransport
	}
	backend.telemetry.client = &http.Client{
		Timeout: 5 * time.Second,
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == "/health" {
				switch mode.Load() {
				case 1:
					health503Calls.Add(1)
					<-hold503
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusServiceUnavailable,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(bytes.NewBufferString(`{"status":"starting"}`)),
					}, nil
				case 2:
					health503Calls.Add(1)
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusServiceUnavailable,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(bytes.NewBufferString(`{"status":"starting"}`)),
					}, nil
				}
			}
			return baseTransport.RoundTrip(r)
		}),
	}

	mode.Store(1)
	type snapRes struct {
		avail bool
		err   error
	}
	results := make(chan snapRes, 3)
	for range 3 {
		go func() {
			s, _, sErr := backend.Snapshot(context.Background(), time.Now().UTC())
			results <- snapRes{avail: s.Available, err: sErr}
		}()
	}

	waitFor(t, "three concurrent Snapshot waiters coalesce on single probe", func() bool {
		backend.mu.Lock()
		p := backend.inflightHealthProbes[gen0]
		waiters := 0
		if p != nil {
			waiters = p.waiters
		}
		backend.mu.Unlock()
		return waiters == 3
	})
	holdOnce.Do(func() { close(hold503) })

	for i := range 3 {
		res := <-results
		if res.err == nil || res.avail {
			t.Fatalf("coalesced waiter #%d unexpectedly produced crash/available snapshot from single 503: avail=%v err=%v", i+1, res.avail, res.err)
		}
	}
	if got := health503Calls.Load(); got != 1 {
		t.Fatalf("expected 1 coalesced /health call, got %d", got)
	}
	backend.mu.Lock()
	unhealthyAfterOne := backend.consecutiveUnhealthy
	olderSeq := backend.healthAccountedSeq
	backend.mu.Unlock()
	if unhealthyAfterOne != 1 {
		t.Fatalf("3 coalesced Snapshot waiters turned 1 HTTP 503 into consecutiveUnhealthy=%d, want 1", unhealthyAfterOne)
	}

	// A newer healthy Snapshot clears consecutiveUnhealthy, and a late waiter
	// from an older failed probe sequence must never re-increment the counter.
	mode.Store(0)
	if _, _, okErr := backend.Snapshot(context.Background(), time.Now().UTC()); okErr != nil {
		t.Fatalf("healthy recovery Snapshot: %v", okErr)
	}
	if lateCrash, crashed := backend.notePersistentUnhealthySnapshot(context.Background(), time.Now().UTC(), gen0, olderSeq); crashed || lateCrash.Available {
		t.Fatalf("late older failed probe seq=%d produced crash snapshot after newer success", olderSeq)
	}
	backend.mu.Lock()
	unhealthyAfterLateOlder := backend.consecutiveUnhealthy
	backend.mu.Unlock()
	if unhealthyAfterLateOlder != 0 {
		t.Fatalf("late older failed probe incremented consecutiveUnhealthy to %d after newer success, want 0", unhealthyAfterLateOlder)
	}

	// Verify 3 distinct sequential 503 probes DO reach threshold 3 and emit a crash row.
	mode.Store(2)
	s1, _, err1 := backend.Snapshot(context.Background(), time.Now().UTC())
	if err1 == nil || s1.Available {
		t.Fatalf("1st distinct 503 should not emit crash row: avail=%v err=%v", s1.Available, err1)
	}
	s2, _, err2 := backend.Snapshot(context.Background(), time.Now().UTC())
	if err2 == nil || s2.Available {
		t.Fatalf("2nd distinct 503 should not emit crash row: avail=%v err=%v", s2.Available, err2)
	}
	s3, _, err3 := backend.Snapshot(context.Background(), time.Now().UTC())
	if err3 != nil || !s3.Available || len(s3.Models) == 0 || s3.Models[0].State != "failed" {
		t.Fatalf("3rd distinct 503 should emit crash snapshot: avail=%v err=%v models=%+v", s3.Available, err3, s3.Models)
	}
}

func TestOMLXTuningFenceReleaseNonBlockingUnderFreshHungReconcile(t *testing.T) {
	t.Parallel()

	runPath := func(t *testing.T, rollbackPath bool) {
		t.Helper()
		backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})

		releaseReconcile := make(chan struct{})
		var releaseOnce sync.Once
		var stage atomic.Int32 // 0=passthrough, 1=first activity busy then block next /health
		var activeBlocked atomic.Int32

		baseTransport := backend.telemetry.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		backend.telemetry.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				switch stage.Load() {
				case 1:
					if r.URL.Path == "/admin/api/activity" {
						stage.Store(2)
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Header:     http.Header{"Content-Type": []string{"application/json"}},
							Body:       io.NopCloser(bytes.NewBufferString(`{"active_requests":1}`)),
						}, nil
					}
				case 2:
					if r.URL.Path == "/health" {
						activeBlocked.Add(1)
						defer activeBlocked.Add(-1)
						<-releaseReconcile
						return nil, errors.New("released")
					}
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		lib := New(Options{
			Backends:          []LocalModelBackend{backend},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(func() {
			releaseOnce.Do(func() { close(releaseReconcile) })
			lib.Close()
			waitFor(t, "blocked reconcile transport exits", func() bool {
				return activeBlocked.Load() == 0
			})
		})

		env := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER": "1",
			"PATH":                    os.Getenv("PATH"),
		})

		var tx OMLXTuningTx
		if rollbackPath {
			nextGuard := 12
			res, err := backend.ApplyRuntimeRestartTuningWithToken(context.Background(), env, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				ActiveRequests: func(context.Context) (int, error) { return 0, nil },
				HealthFn:       func(context.Context) bool { return true },
			})
			if err != nil {
				t.Fatalf("seed apply: %v", err)
			}
			tx.Record(res)
			waitFor(t, "seed fence reconcile settles", func() bool {
				lib.mu.Lock()
				idle := !lib.crashRestart.fenceReconcileRunning && !lib.crashRestart.fenceReconcilePending
				lib.mu.Unlock()
				return idle
			})
			waitFor(t, "seed child serves healthy HTTP before staging busy drain", func() bool {
				hCtx, hCancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
				defer hCancel()
				return backend.Healthy(hCtx)
			})
		}

		stage.Store(1)
		callerCtx, callerCancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
		defer callerCancel()

		started := time.Now()
		var opErr error
		if rollbackPath {
			_, opErr = backend.RollbackTuningTx(callerCtx, env, &tx, OMLXRestartTuningOptions{
				DrainTimeout:    40 * time.Millisecond,
				RollbackTimeout: 40 * time.Millisecond,
				PollInterval:    time.Second,
			})
		} else {
			nextGuard := 12
			opErr = backend.ApplyRuntimeRestartTuning(callerCtx, env, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				DrainTimeout: 40 * time.Millisecond,
				PollInterval: time.Second,
			})
		}
		elapsed := time.Since(started)
		if !errors.Is(opErr, context.DeadlineExceeded) {
			t.Fatalf("expected context.DeadlineExceeded, got %v", opErr)
		}
		if elapsed >= 100*time.Millisecond {
			t.Fatalf("fresh hung fence reconciliation stretched 40ms call to %v (want < 100ms)", elapsed)
		}
		lib.mu.Lock()
		fenceCount := lib.crashRestart.fenceCount
		lib.mu.Unlock()
		if fenceCount != 0 {
			t.Fatalf("fenceCount = %d after return, want 0", fenceCount)
		}
	}

	t.Run("direct_apply", func(t *testing.T) {
		t.Parallel()
		runPath(t, false)
	})
	t.Run("rollback_tx", func(t *testing.T) {
		t.Parallel()
		runPath(t, true)
	})
}

func TestOMLXTuningFenceAdmissionHonorsCallerContextCancel(t *testing.T) {
	t.Parallel()

	runPath := func(t *testing.T, rollbackPath bool) {
		t.Helper()
		backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
		lib := New(Options{
			Backends:          []LocalModelBackend{backend},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(func() { lib.Close() })

		env := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER": "1",
			"PATH":                    os.Getenv("PATH"),
		})

		var tx OMLXTuningTx
		if rollbackPath {
			nextGuard := 12
			res, err := backend.ApplyRuntimeRestartTuningWithToken(context.Background(), env, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				ActiveRequests: func(context.Context) (int, error) { return 0, nil },
				HealthFn:       func(context.Context) bool { return true },
			})
			if err != nil {
				t.Fatalf("seed apply: %v", err)
			}
			tx.Record(res)
			waitFor(t, "seed fence reconcile settles", func() bool {
				lib.mu.Lock()
				idle := !lib.crashRestart.fenceReconcileRunning && !lib.crashRestart.fenceReconcilePending
				lib.mu.Unlock()
				return idle
			})
			waitFor(t, "seed child serves healthy HTTP before staging busy drain", func() bool {
				hCtx, hCancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
				defer hCancel()
				return backend.Healthy(hCtx)
			})
		}

		genBefore, _ := backend.ProcessGenerationAndExited()
		guardBefore := backend.CurrentRestartTuning().MemoryGuardGB

		// Inject a pending crash auto-restart whose settle channel closes in 220ms.
		pendingDone := make(chan struct{})
		var cancelled atomic.Bool
		lib.mu.Lock()
		st := lib.crashRestart.ensureModelLocked("model-pending-settle")
		st.everLoaded = true
		st.desiredLoaded = true
		st.pending = &pendingCrashRestart{
			attempt: 1,
			cancel:  func() { cancelled.Store(true) },
			done:    pendingDone,
		}
		lib.mu.Unlock()
		go func() {
			time.Sleep(220 * time.Millisecond)
			close(pendingDone)
		}()

		callerCtx, callerCancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		defer callerCancel()
		started := time.Now()
		var opErr error
		if rollbackPath {
			_, opErr = backend.RollbackTuningTx(callerCtx, env, &tx, OMLXRestartTuningOptions{
				DrainTimeout:    40 * time.Millisecond,
				RollbackTimeout: 40 * time.Millisecond,
				HealthTimeout:   40 * time.Millisecond,
			})
		} else {
			nextGuard := 12
			opErr = backend.ApplyRuntimeRestartTuning(callerCtx, env, OMLXRestartTuningPatch{
				MemoryGuardGB: &nextGuard,
			}, OMLXRestartTuningOptions{
				DrainTimeout:    40 * time.Millisecond,
				RollbackTimeout: 40 * time.Millisecond,
				HealthTimeout:   40 * time.Millisecond,
			})
		}
		elapsed := time.Since(started)
		if !errors.Is(opErr, context.DeadlineExceeded) {
			t.Fatalf("expected context.DeadlineExceeded from fence admission cancel, got %v", opErr)
		}
		if elapsed >= 120*time.Millisecond {
			t.Fatalf("40ms fence admission stalled %v waiting on 220ms worker settlement", elapsed)
		}
		if !cancelled.Load() {
			t.Fatal("fence admission did not cancel pending crash worker")
		}
		lib.mu.Lock()
		fenceCount := lib.crashRestart.fenceCount
		lib.mu.Unlock()
		if fenceCount != 0 {
			t.Fatalf("abandoned fence admission leaked fenceCount=%d, want 0", fenceCount)
		}
		genAfter, _ := backend.ProcessGenerationAndExited()
		if genAfter != genBefore || backend.CurrentRestartTuning().MemoryGuardGB != guardBefore {
			t.Fatalf("cancelled fence admission mutated process/config (gen %d->%d, guard %d->%d)",
				genBefore, genAfter, guardBefore, backend.CurrentRestartTuning().MemoryGuardGB)
		}
		<-pendingDone
	}

	t.Run("direct_apply", func(t *testing.T) {
		t.Parallel()
		runPath(t, false)
	})
	t.Run("rollback_tx", func(t *testing.T) {
		t.Parallel()
		runPath(t, true)
	})
}

func TestOMLXTuningRollbackShutdownCleanupHonorsRemainingBudget(t *testing.T) {
	t.Parallel()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx-fake",
		Host:                  "127.0.0.1",
		Port:                  freeLoopbackPort(t),
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	guard12 := 12
	seedRes, err := backend.ApplyRuntimeRestartTuningWithToken(context.Background(), nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &guard12,
	}, OMLXRestartTuningOptions{
		ActiveRequests: func(context.Context) (int, error) { return 0, nil },
		StopFn:         func(context.Context) error { return nil },
		StartFn:        func(context.Context, OMLXConfig, map[string]string) error { return nil },
		HealthFn:       func(context.Context) bool { return true },
	})
	if err != nil {
		t.Fatalf("seed apply: %v", err)
	}
	var tx OMLXTuningTx
	tx.Record(seedRes)

	var stopCalls atomic.Int32
	started := time.Now()
	_, rbErr := backend.RollbackTuningTx(context.Background(), nil, &tx, OMLXRestartTuningOptions{
		RollbackTimeout:    80 * time.Millisecond,
		HealthTimeout:      80 * time.Millisecond,
		HealthPollInterval: 10 * time.Millisecond,
		ActiveRequests:     func(context.Context) (int, error) { return 0, nil },
		StopFn: func(sCtx context.Context) error {
			if stopCalls.Add(1) == 1 {
				return nil
			}
			<-sCtx.Done()
			return sCtx.Err()
		},
		StartFn: func(context.Context, OMLXConfig, map[string]string) error { return nil },
		HealthFn: func(hCtx context.Context) bool {
			timer := time.NewTimer(55 * time.Millisecond)
			defer timer.Stop()
			select {
			case <-timer.C:
				_ = backend.Close(context.Background())
			case <-hCtx.Done():
			}
			return false
		},
	})
	elapsed := time.Since(started)
	if !errors.Is(rbErr, errOMLXBackendClosed) {
		t.Fatalf("RollbackTuningTx shutdown err = %v, want errOMLXBackendClosed", rbErr)
	}
	if elapsed >= 115*time.Millisecond {
		t.Fatalf("shutdown cleanup inside 80ms rollback reset budget: elapsed=%v stopCalls=%d", elapsed, stopCalls.Load())
	}
}

func TestOMLXTuningHookUncooperativeLateStartCompensation(t *testing.T) {
	t.Parallel()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx-fake",
		Host:                  "127.0.0.1",
		Port:                  freeLoopbackPort(t),
		MaxConcurrentRequests: 2,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	releaseStart := make(chan struct{})
	var releaseOnce sync.Once
	var pendingStarts atomic.Int32
	var simulatedGuard atomic.Int32
	simulatedGuard.Store(15)

	t.Cleanup(func() {
		releaseOnce.Do(func() { close(releaseStart) })
		waitFor(t, "uncooperative start hook drains", func() bool {
			return pendingStarts.Load() == 0
		})
		_ = backend.Close(context.Background())
	})

	startFn := func(_ context.Context, cfg OMLXConfig, _ map[string]string) error {
		if cfg.MemoryGuardGB == 12 {
			pendingStarts.Add(1)
			defer pendingStarts.Add(-1)
			<-releaseStart
			// Deliberately non-cooperative: ignores startCtx.Err() and writes unconditionally.
			simulatedGuard.Store(int32(cfg.MemoryGuardGB))
			return nil
		}
		simulatedGuard.Store(int32(cfg.MemoryGuardGB))
		return nil
	}

	nextGuard := 12
	applyErr := backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		HealthTimeout:   40 * time.Millisecond,
		RollbackTimeout: 40 * time.Millisecond,
		ActiveRequests:  func(context.Context) (int, error) { return 0, nil },
		StopFn:          func(context.Context) error { return nil },
		StartFn:         startFn,
		HealthFn:        func(context.Context) bool { return true },
	})
	if !errors.Is(applyErr, errOMLXHookBusy) {
		t.Fatalf("expected failed compensation with errOMLXHookBusy, got %v", applyErr)
	}
	if strings.Contains(applyErr.Error(), "restored previous config") {
		t.Fatalf("failed compensation must not claim restored previous config: %v", applyErr)
	}
	if got := simulatedGuard.Load(); got != 15 {
		t.Fatalf("simulatedGuard at return = %d, want 15", got)
	}
	if got := pendingStarts.Load(); got != 1 {
		t.Fatalf("pendingStarts = %d, want 1", got)
	}

	// Release the stuck uncooperative StartFn; once startSlot drains,
	// late compensation must restore simulatedGuard back to committed 15.
	releaseOnce.Do(func() { close(releaseStart) })
	waitFor(t, "uncooperative start slot completes compensation", func() bool {
		if pendingStarts.Load() != 0 {
			return false
		}
		if !backend.tuningHooks.startSlot.TryLock() {
			return false
		}
		backend.tuningHooks.startSlot.Unlock()
		return true
	})
	if got := simulatedGuard.Load(); got != 15 {
		t.Fatalf("late uncooperative StartFn left simulatedGuard=%d after compensation, want 15", got)
	}
	if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 15 {
		t.Fatalf("backend CurrentRestartTuning guard = %d, want 15", got)
	}
}

func TestOMLXTuningQuarantineProvisionalSpawnStopRaceAndExplicitStop(t *testing.T) {
	t.Parallel()

	seedCommittedGuard12 := func(t *testing.T) (*OMLXBackend, map[string]string, OMLXTuningTx) {
		t.Helper()
		backend := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"GORACE": "atexit_sleep_ms=0",
		})
		baseEnv := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER": "1",
			"PATH":                    os.Getenv("PATH"),
		})
		guard12 := 12
		applyRes, err := backend.ApplyRuntimeRestartTuningWithToken(context.Background(), baseEnv, OMLXRestartTuningPatch{
			MemoryGuardGB: &guard12,
		}, OMLXRestartTuningOptions{
			DrainTimeout:       2 * time.Second,
			PollInterval:       10 * time.Millisecond,
			HealthTimeout:      5 * time.Second,
			HealthPollInterval: 15 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("seed ApplyRuntimeRestartTuningWithToken(12): %v", err)
		}
		var tx OMLXTuningTx
		tx.Record(applyRes)
		if snap, _, snapErr := backend.Snapshot(context.Background(), time.Now().UTC()); snapErr != nil || len(snap.Models) == 0 {
			t.Fatalf("seed Snapshot after guard-12 commit: err=%v models=%d", snapErr, len(snap.Models))
		}
		return backend, baseEnv, tx
	}

	spawnProvisionalGuard15 := func(t *testing.T, backend *OMLXBackend, sigDelayMS string) (uint64, uint64) {
		t.Helper()
		backend.mu.Lock()
		entryExtGen := backend.externalStopGen
		preGen := backend.processGeneration
		backend.mu.Unlock()

		stopGen, stopErr := backend.stopForTuning(context.Background(), preGen, entryExtGen)
		if stopErr != nil {
			t.Fatalf("stopForTuning before provisional spawn: %v", stopErr)
		}
		provEnv := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER":          "1",
			"LINGER_FAKE_OMLX_SIGINT_DELAY_MS": sigDelayMS,
			"PATH":                             os.Getenv("PATH"),
		})
		provOwned := omlxRestartOwnedConfig{
			MaxConcurrentRequests: 2,
			MemoryGuardGB:         15,
		}
		spawn, _, _, spawnErr := backend.spawnTuningProcess(
			context.Background(),
			provEnv,
			provOwned,
			stopGen,
			entryExtGen,
			OMLXRestartTuningOptions{},
			defaultOMLXRestartRollbackTimeout,
		)
		if spawnErr != nil {
			t.Fatalf("spawnTuningProcess provisional guard-15: %v", spawnErr)
		}
		waitFor(t, "provisional guard-15 child serves healthy HTTP and installs signal handler", func() bool {
			hCtx, hCancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
			defer hCancel()
			return backend.Healthy(hCtx)
		})
		return spawn.gen, entryExtGen
	}

	t.Run("in_flight_stopForTuning_raced_by_quarantine_recovers_committed_guard", func(t *testing.T) {
		t.Parallel()
		for _, sigDelayMS := range []string{"500", "0"} {
			backend, _, _ := seedCommittedGuard12(t)
			provGen, entryExtGen := spawnProvisionalGuard15(t, backend, sigDelayMS)
			delayBackendExitForStopTimeoutTest(backend, 120*time.Millisecond)

			stopDone := make(chan tuningStopResult, 1)
			stopCtx, stopCancel := context.WithTimeout(context.Background(), 2*time.Second)
			go func() {
				gen, err := backend.stopForTuning(stopCtx, provGen, entryExtGen)
				stopDone <- tuningStopResult{gen: gen, err: err}
			}()

			waitFor(t, "stopForTuning enters in-flight transition", func() bool {
				backend.mu.Lock()
				inFlight := backend.processGeneration == provGen+1 &&
					backend.tuningStopGen == backend.processGeneration &&
					backend.deliberateStop
				backend.mu.Unlock()
				return inFlight
			})
			if sigDelayMS == "0" {
				// Deterministically exercise the already-reaped (!b.running)
				// in-flight stopForTuning race seen on Windows and loaded CI.
				waitFor(t, "provisional child reaped while delayed stopForTuning remains in flight", func() bool {
					return !backend.Running()
				})
			}

			retireCh := backend.quarantineProvisionalSpawn(provGen, entryExtGen)
			if retireCh == nil {
				stopCancel()
				t.Fatalf("sigDelay=%s: expected quarantineProvisionalSpawn to claim in-flight provisional child", sigDelayMS)
			}
			if !backend.NeedsManagedRecovery() {
				stopCancel()
				t.Fatalf("sigDelay=%s: NeedsManagedRecovery must report true immediately while provisional child retires", sigDelayMS)
			}

			// Invoke EnsureManagedProcessReady concurrently while delayed exit keeps
			// both stopForTuning and quarantine retire goroutines active.
			readyCtx, readyCancel := context.WithTimeout(context.Background(), 5*time.Second)
			readyErr := backend.EnsureManagedProcessReady(readyCtx)
			readyCancel()
			if readyErr != nil {
				stopCancel()
				t.Fatalf("sigDelay=%s: EnsureManagedProcessReady racing in-flight stopForTuning + quarantine: %v", sigDelayMS, readyErr)
			}

			stopRes := <-stopDone
			stopCancel()
			if !errors.Is(stopRes.err, errOMLXGenerationChanged) {
				t.Fatalf("sigDelay=%s: superseded stopForTuning err = %v, want errOMLXGenerationChanged", sigDelayMS, stopRes.err)
			}
			<-retireCh

			backend.mu.Lock()
			deliberate := backend.deliberateStop
			unexpected := backend.unexpectedExit
			recoveryNeeded := backend.tuningRecoveryNeeded
			running := backend.running
			var cmdLine string
			if backend.cmd != nil {
				cmdLine = strings.Join(backend.cmd.Args, " ")
			}
			backend.mu.Unlock()
			if deliberate || unexpected || recoveryNeeded || !running {
				t.Fatalf("sigDelay=%s: unexpected post-recovery lifecycle flags: running=%v deliberateStop=%v unexpectedExit=%v tuningRecoveryNeeded=%v",
					sigDelayMS, running, deliberate, unexpected, recoveryNeeded)
			}
			if !strings.Contains(cmdLine, "--memory-guard-gb 12") {
				t.Fatalf("sigDelay=%s: recovered child cmd %q missing committed --memory-guard-gb 12", sigDelayMS, cmdLine)
			}
			if len(backend.TransientCrashModelIDs()) != 0 {
				t.Fatalf("sigDelay=%s: tuning quarantine falsely emitted transient crash IDs: %v", sigDelayMS, backend.TransientCrashModelIDs())
			}
		}
	})

	t.Run("quarantine_before_late_stopForTuning_keeps_recovery_without_crash_snapshot", func(t *testing.T) {
		t.Parallel()
		backend, _, _ := seedCommittedGuard12(t)
		provGen, entryExtGen := spawnProvisionalGuard15(t, backend, "0")

		retireCh := backend.quarantineProvisionalSpawn(provGen, entryExtGen)
		if retireCh == nil {
			t.Fatal("expected quarantineProvisionalSpawn to retire provisional child")
		}
		<-retireCh

		if _, lateErr := backend.stopForTuning(context.Background(), provGen, entryExtGen); !errors.Is(lateErr, errOMLXGenerationChanged) {
			t.Fatalf("late stopForTuning(provGen) err = %v, want errOMLXGenerationChanged", lateErr)
		}
		curGen := backend.currentGeneration()
		if nopGen, nopErr := backend.stopForTuning(context.Background(), curGen, entryExtGen); nopErr != nil || nopGen != curGen {
			t.Fatalf("stopForTuning on already-quarantined down generation = (%d, %v), want (%d, nil)", nopGen, nopErr, curGen)
		}

		// Snapshot while down after tuning quarantine must report unreachable,
		// never a synthetic crash snapshot that would arm crash auto-restart.
		snap, _, snapErr := backend.Snapshot(context.Background(), time.Now().UTC())
		if snapErr == nil || snap.Available || len(backend.TransientCrashModelIDs()) != 0 {
			t.Fatalf("Snapshot after tuning quarantine falsely produced crash row: avail=%v err=%v crashIDs=%v",
				snap.Available, snapErr, backend.TransientCrashModelIDs())
		}
		if !backend.NeedsManagedRecovery() {
			t.Fatal("NeedsManagedRecovery must remain true after late stopForTuning calls")
		}

		readyCtx, readyCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer readyCancel()
		if err := backend.EnsureManagedProcessReady(readyCtx); err != nil {
			t.Fatalf("EnsureManagedProcessReady after quarantine + late stopForTuning: %v", err)
		}
		backend.mu.Lock()
		var cmdLine string
		if backend.cmd != nil {
			cmdLine = strings.Join(backend.cmd.Args, " ")
		}
		backend.mu.Unlock()
		if !strings.Contains(cmdLine, "--memory-guard-gb 12") {
			t.Fatalf("recovered child cmd %q missing committed --memory-guard-gb 12", cmdLine)
		}
	})

	t.Run("explicit_Stop_and_Close_still_enforce_errOMLXDeliberateStop", func(t *testing.T) {
		t.Parallel()
		backend, _, _ := seedCommittedGuard12(t)
		provGen, entryExtGen := spawnProvisionalGuard15(t, backend, "500")
		delayBackendExitForStopTimeoutTest(backend, 80*time.Millisecond)

		stopDone := make(chan tuningStopResult, 1)
		go func() {
			gen, err := backend.stopForTuning(context.Background(), provGen, entryExtGen)
			stopDone <- tuningStopResult{gen: gen, err: err}
		}()
		waitFor(t, "stopForTuning active before quarantine + explicit Stop", func() bool {
			backend.mu.Lock()
			inFlight := backend.processGeneration == provGen+1 && backend.deliberateStop
			backend.mu.Unlock()
			return inFlight
		})

		retireCh := backend.quarantineProvisionalSpawn(provGen, entryExtGen)
		if err := backend.Stop(context.Background()); err != nil {
			t.Fatalf("explicit Stop: %v", err)
		}
		if retireCh != nil {
			<-retireCh
		}
		<-stopDone

		if backend.NeedsManagedRecovery() {
			t.Fatal("NeedsManagedRecovery must be false after explicit Stop")
		}
		if err := backend.EnsureManagedProcessReady(context.Background()); !errors.Is(err, errOMLXDeliberateStop) {
			t.Fatalf("EnsureManagedProcessReady after explicit Stop = %v, want errOMLXDeliberateStop", err)
		}

		// Also verify Close racing an active RollbackTuningTx shuts down cleanly
		// without hanging and blocks subsequent EnsureManagedProcessReady.
		backendClose, _, txClose := seedCommittedGuard12(t)
		slowEnv := withFakeGoRace(map[string]string{
			"LINGER_FAKE_OMLX_SERVER":          "1",
			"LINGER_FAKE_OMLX_HEALTH_DELAY_MS": "600",
			"LINGER_FAKE_OMLX_SIGINT_DELAY_MS": "600",
			"PATH":                             os.Getenv("PATH"),
		})
		genBeforeRb := backendClose.currentGeneration()
		rbErrCh := make(chan error, 1)
		go func() {
			_, err := backendClose.RollbackTuningTx(context.Background(), slowEnv, &txClose, OMLXRestartTuningOptions{
				DrainTimeout:       2 * time.Second,
				PollInterval:       10 * time.Millisecond,
				RollbackTimeout:    2 * time.Second,
				HealthTimeout:      2 * time.Second,
				HealthPollInterval: 10 * time.Millisecond,
			})
			rbErrCh <- err
		}()
		waitFor(t, "RollbackTuningTx spawns provisional generation before Close", func() bool {
			backendClose.mu.Lock()
			spawned := backendClose.processGeneration >= genBeforeRb+2 && backendClose.running
			backendClose.mu.Unlock()
			return spawned
		})

		closeCtx, closeCancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer closeCancel()
		if err := backendClose.Close(closeCtx); err != nil {
			t.Fatalf("Close racing RollbackTuningTx: %v", err)
		}
		if rbErr := <-rbErrCh; !errors.Is(rbErr, errOMLXBackendClosed) && !errors.Is(rbErr, errOMLXDeliberateStop) {
			t.Fatalf("RollbackTuningTx under Close = %v, want errOMLXBackendClosed or errOMLXDeliberateStop", rbErr)
		}
		if backendClose.Running() || backendClose.hasPendingProvisionalRetire() {
			t.Fatalf("Close left running=%v pendingRetire=%v", backendClose.Running(), backendClose.hasPendingProvisionalRetire())
		}
		if err := backendClose.EnsureManagedProcessReady(context.Background()); !errors.Is(err, errOMLXDeliberateStop) {
			t.Fatalf("EnsureManagedProcessReady after Close = %v, want errOMLXDeliberateStop", err)
		}
	})
}
