package localmodels

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func countAsyncLoadTrackerGoroutines() int {
	buf := make([]byte, 1<<20)
	n := runtime.Stack(buf, true)
	count := 0
	for _, stack := range strings.Split(string(buf[:n]), "\n\n") {
		if strings.Contains(stack, ".runAsyncLoadTracker(") {
			count++
		}
	}
	return count
}

func waitForZeroAsyncLoadTrackers(t *testing.T) {
	t.Helper()
	waitFor(t, "zero runAsyncLoadTracker goroutines", func() bool {
		return countAsyncLoadTrackerGoroutines() == 0
	})
}

func TestOMLXAsyncLoadTrackerTimeoutUnlocksSlotAndNoGoroutineLeak(t *testing.T) {
	t.Run("never_loads_timeout", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()

		var loadPosts, unloadPosts, statusPolls atomic.Int32
		var syncLoad atomic.Bool

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/load"):
				loadPosts.Add(1)
				if syncLoad.Load() {
					w.WriteHeader(http.StatusOK)
					_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
					return
				}
				w.WriteHeader(http.StatusAccepted)
			case strings.HasSuffix(r.URL.Path, "/unload"):
				unloadPosts.Add(1)
				w.WriteHeader(http.StatusOK)
			case r.URL.Path == "/v1/models/status":
				statusPolls.Add(1)
				_, _ = fmt.Fprint(w, `{"models":[{"id":"fake/Alpha","loaded":false,"is_loading":true}]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			TotalMemoryBytes: 24 << 30,
			AsyncLoadTimeout: 220 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())
		b.mu.Lock()
		b.loadPollInterval = 15 * time.Millisecond
		b.mu.Unlock()

		const modelID = "fake/Alpha"
		ownerErrCh := make(chan error, 1)
		go func() { ownerErrCh <- b.LoadModel(ctx, modelID) }()

		waitFor(t, "async load admitted", func() bool {
			return b.PendingAsyncLoad(modelID) && statusPolls.Load() >= 1
		})
		b.mu.Lock()
		op := b.lookupAsyncLoadLocked(modelID)
		b.mu.Unlock()
		if op == nil {
			t.Fatal("expected admitted async load operation")
		}
		if op.exited != nil {
			t.Fatal("expected external attached backend to have nil exitedCh")
		}

		joinerErrCh := make(chan error, 1)
		go func() { joinerErrCh <- b.LoadModel(ctx, modelID) }()

		ownerErr := <-ownerErrCh
		joinerErr := <-joinerErrCh
		for label, gotErr := range map[string]error{"owner": ownerErr, "joiner": joinerErr} {
			if !errors.Is(gotErr, ErrOMLXAsyncLoadTimeout) {
				t.Fatalf("%s error = %v, want ErrOMLXAsyncLoadTimeout", label, gotErr)
			}
			if !errors.Is(gotErr, context.DeadlineExceeded) {
				t.Fatalf("%s error = %v, want wrapped context.DeadlineExceeded", label, gotErr)
			}
		}

		select {
		case <-op.done:
		case <-time.After(time.Second):
			t.Fatal("op.done did not close on tracking deadline expiry")
		}
		if b.PendingAsyncLoad(modelID) {
			t.Fatal("async load slot remained locked after tracking timeout")
		}
		waitForZeroAsyncLoadTrackers(t)

		// Capped exponential backoff (15ms -> 30ms -> 60ms -> 120ms) produces
		// far fewer polls than a fixed 15ms ticker over 220ms (~15 polls).
		if got := statusPolls.Load(); got < 2 || got > 8 {
			t.Fatalf("statusPolls = %d, want bounded exponential backoff count in [2, 8]", got)
		}

		// Subsequent LoadModel and UnloadModel must succeed immediately on the unlocked slot.
		syncLoad.Store(true)
		if err := b.LoadModel(ctx, modelID); err != nil {
			t.Fatalf("subsequent LoadModel failed after timeout cleanup: %v", err)
		}
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("subsequent UnloadModel failed after timeout cleanup: %v", err)
		}
		if loadPosts.Load() != 2 || unloadPosts.Load() != 1 {
			t.Fatalf("loadPosts=%d unloadPosts=%d, want 2 and 1", loadPosts.Load(), unloadPosts.Load())
		}
	})

	t.Run("hung_status_poll_aborted_at_deadline", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()

		var syncLoad atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/load"):
				if syncLoad.Load() {
					w.WriteHeader(http.StatusOK)
					return
				}
				w.WriteHeader(http.StatusAccepted)
			case strings.HasSuffix(r.URL.Path, "/unload"):
				w.WriteHeader(http.StatusOK)
			case r.URL.Path == "/v1/models/status":
				<-r.Context().Done()
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			TotalMemoryBytes: 24 << 30,
			AsyncLoadTimeout: 160 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())

		start := time.Now()
		err = b.LoadModel(ctx, "fake/Hung")
		elapsed := time.Since(start)
		if !errors.Is(err, ErrOMLXAsyncLoadTimeout) || !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("LoadModel error = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		if elapsed > 1500*time.Millisecond {
			t.Fatalf("hung status poll took %v, want cancellation near 160ms deadline", elapsed)
		}
		if b.PendingAsyncLoad("fake/Hung") {
			t.Fatal("slot remained locked after hung poll deadline")
		}
		waitForZeroAsyncLoadTrackers(t)

		syncLoad.Store(true)
		if err := b.UnloadModel(ctx, "fake/Hung"); err != nil {
			t.Fatalf("UnloadModel after timeout: %v", err)
		}
		if err := b.LoadModel(ctx, "fake/Hung"); err != nil {
			t.Fatalf("LoadModel after timeout: %v", err)
		}
	})

	t.Run("dual_unsupported_releases_slot_on_deadline", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()

		var syncLoad atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/load"):
				if syncLoad.Load() {
					w.WriteHeader(http.StatusOK)
					return
				}
				w.WriteHeader(http.StatusAccepted)
			case strings.HasSuffix(r.URL.Path, "/unload"):
				w.WriteHeader(http.StatusOK)
			case r.URL.Path == "/v1/models":
				_, _ = fmt.Fprint(w, `{"data":[]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			TotalMemoryBytes: 24 << 30,
			AsyncLoadTimeout: 160 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())
		b.mu.Lock()
		b.loadPollInterval = 15 * time.Millisecond
		b.mu.Unlock()

		const modelID = "fake/LegacyOnly"
		err = b.LoadModel(ctx, modelID)
		if !errors.Is(err, errOMLXStatusUnsupported) {
			t.Fatalf("initial LoadModel error = %v, want errOMLXStatusUnsupported", err)
		}
		waitFor(t, "slot unlocked after tracking deadline", func() bool {
			return !b.PendingAsyncLoad(modelID)
		})
		waitForZeroAsyncLoadTrackers(t)

		syncLoad.Store(true)
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("UnloadModel after deadline: %v", err)
		}
		if err := b.LoadModel(ctx, modelID); err != nil {
			t.Fatalf("LoadModel after deadline: %v", err)
		}
	})
}

func TestOMLXAsyncLoadTrackerCloseImmediateNoRace(t *testing.T) {
	t.Run("concurrent_close_during_backoff_wait", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()

		var polls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/load"):
				w.WriteHeader(http.StatusAccepted)
			case r.URL.Path == "/v1/models/status":
				polls.Add(1)
				_, _ = fmt.Fprint(w, `{"models":[{"id":"fake/CloseMe","loaded":false,"is_loading":true}]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			TotalMemoryBytes: 24 << 30,
			AsyncLoadTimeout: 30 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		b.mu.Lock()
		b.loadPollInterval = 5 * time.Second
		b.mu.Unlock()

		const modelID = "fake/CloseMe"
		ownerErrCh := make(chan error, 1)
		go func() { ownerErrCh <- b.LoadModel(ctx, modelID) }()

		waitFor(t, "tracker entered backoff wait", func() bool {
			return b.PendingAsyncLoad(modelID) && polls.Load() >= 1
		})
		b.mu.Lock()
		op := b.lookupAsyncLoadLocked(modelID)
		b.mu.Unlock()
		if op == nil {
			t.Fatal("missing admitted operation")
		}

		start := time.Now()
		var wg sync.WaitGroup
		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				_ = b.Close(ctx)
			}()
		}
		wg.Wait()

		select {
		case err := <-ownerErrCh:
			if !errors.Is(err, errOMLXBackendClosed) && !errors.Is(err, errOMLXGenerationChanged) {
				t.Fatalf("LoadModel err = %v, want backend closed or generation changed", err)
			}
		case <-time.After(time.Second):
			t.Fatal("LoadModel hung after Close")
		}
		select {
		case <-op.done:
		case <-time.After(time.Second):
			t.Fatal("op.done did not close immediately on Close")
		}
		if elapsed := time.Since(start); elapsed > time.Second {
			t.Fatalf("Close took %v, want immediate exit without waiting for 5s poll or 30s deadline", elapsed)
		}
		if b.PendingAsyncLoad(modelID) {
			t.Fatal("PendingAsyncLoad remained true after Close")
		}
		waitForZeroAsyncLoadTrackers(t)
	})

	t.Run("stop_generation_change_wakes_immediately", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()

		var polls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/load"):
				w.WriteHeader(http.StatusAccepted)
			case r.URL.Path == "/v1/models/status":
				polls.Add(1)
				_, _ = fmt.Fprint(w, `{"models":[{"id":"fake/StopMe","loaded":false,"is_loading":true}]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			TotalMemoryBytes: 24 << 30,
			AsyncLoadTimeout: 30 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())
		b.mu.Lock()
		b.loadPollInterval = 5 * time.Second
		b.mu.Unlock()

		const modelID = "fake/StopMe"
		ownerErrCh := make(chan error, 1)
		go func() { ownerErrCh <- b.LoadModel(ctx, modelID) }()

		waitFor(t, "tracker entered backoff wait", func() bool {
			return b.PendingAsyncLoad(modelID) && polls.Load() >= 1
		})
		b.mu.Lock()
		op := b.lookupAsyncLoadLocked(modelID)
		b.mu.Unlock()
		if op == nil {
			t.Fatal("missing admitted operation")
		}

		start := time.Now()
		if err := b.Stop(ctx); err != nil {
			t.Fatalf("Stop: %v", err)
		}
		select {
		case err := <-ownerErrCh:
			if !errors.Is(err, errOMLXGenerationChanged) && !errors.Is(err, errOMLXDeliberateStop) {
				t.Fatalf("LoadModel err = %v, want generation changed or deliberate stop", err)
			}
		case <-time.After(time.Second):
			t.Fatal("LoadModel waited for next poll tick instead of waking on generation change")
		}
		select {
		case <-op.done:
		case <-time.After(time.Second):
			t.Fatal("op.done did not close immediately on generation change")
		}
		if elapsed := time.Since(start); elapsed > time.Second {
			t.Fatalf("Stop wake took %v, want immediate exit without waiting for 5s poll", elapsed)
		}
		waitForZeroAsyncLoadTrackers(t)
	})
}

func TestOMLXRecoveryPersistent503SkipsReadyTimeout(t *testing.T) {
	t.Parallel()
	b := startFakeManagedOMLXBackendEnv(t, map[string]string{
		"LINGER_FAKE_OMLX_TWO_MODELS": "1",
		"GORACE":                      "atexit_sleep_ms=0",
	})
	if got := b.readyTimeout(); got != 45*time.Second {
		t.Fatalf("default readyTimeout() = %v, want 45s", got)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	snap, _, err := b.Snapshot(ctx, time.Now())
	if err != nil || len(snap.Models) != 2 {
		t.Fatalf("initial snapshot: err=%v models=%+v", err, snap.Models)
	}
	modelID := snap.Models[0].ID

	fakeOMLXControl(t, b, "/__control__/health?state=503")
	for range 3 {
		_, _, _ = b.Snapshot(ctx, time.Now())
	}
	b.mu.Lock()
	unhealthyBefore := b.consecutiveUnhealthy
	genBefore := b.processGeneration
	runningBefore := b.running
	b.mu.Unlock()
	if !runningBefore || unhealthyBefore < 3 {
		t.Fatalf("precondition failed: running=%v consecutiveUnhealthy=%d", runningBefore, unhealthyBefore)
	}

	recoveryEntered := make(chan time.Duration, 1)
	start := time.Now()
	loadDone := make(chan error, 1)
	go func() {
		loadDone <- b.LoadModel(ctx, modelID)
	}()
	go func() {
		for {
			b.mu.Lock()
			entered := b.recoveryStopGen > genBefore
			b.mu.Unlock()
			if entered {
				recoveryEntered <- time.Since(start)
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(5 * time.Millisecond):
			}
		}
	}()

	select {
	case toRecovery := <-recoveryEntered:
		if toRecovery >= 500*time.Millisecond {
			t.Fatalf("entered stopForRecovery in %v, want <500ms (must skip 45s pollManagedReady)", toRecovery)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting to enter stopForRecovery (stalled in pollManagedReady)")
	}

	if err := <-loadDone; err != nil {
		t.Fatalf("LoadModel recovery failed: %v", err)
	}
	genAfter, _ := b.ProcessGenerationAndExited()
	if genAfter <= genBefore {
		t.Fatalf("generation did not advance after persistent 503 recovery: before=%d after=%d", genBefore, genAfter)
	}
}

func TestOMLXRecoveryPersistentHealthyClearsWithoutRestart(t *testing.T) {
	t.Parallel()
	b := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	if _, _, err := b.Snapshot(ctx, time.Now()); err != nil {
		t.Fatalf("initial snapshot: %v", err)
	}
	fakeOMLXControl(t, b, "/__control__/health?state=503")
	for range 3 {
		_, _, _ = b.Snapshot(ctx, time.Now())
	}

	b.mu.Lock()
	genBefore := b.processGeneration
	exitedBefore := b.exited
	pidBefore := 0
	if b.cmd != nil && b.cmd.Process != nil {
		pidBefore = b.cmd.Process.Pid
	}
	unhealthyBefore := b.consecutiveUnhealthy
	b.mu.Unlock()
	if unhealthyBefore < 3 || pidBefore == 0 {
		t.Fatalf("precondition failed: unhealthy=%d pid=%d", unhealthyBefore, pidBefore)
	}

	fakeOMLXControl(t, b, "/__control__/health?state=ok")
	if err := b.ensureManagedProcessForLoad(ctx); err != nil {
		t.Fatalf("ensureManagedProcessForLoad: %v", err)
	}

	b.mu.Lock()
	genAfter := b.processGeneration
	unhealthyAfter := b.consecutiveUnhealthy
	unexpectedAfter := b.unexpectedExit
	recoveryGen := b.recoveryStopGen
	pidAfter := 0
	if b.cmd != nil && b.cmd.Process != nil {
		pidAfter = b.cmd.Process.Pid
	}
	b.mu.Unlock()
	if unhealthyAfter != 0 || unexpectedAfter || recoveryGen != 0 {
		t.Fatalf("expected cleared failure state without recovery: unhealthy=%d unexpected=%v recoveryGen=%d", unhealthyAfter, unexpectedAfter, recoveryGen)
	}
	if genAfter != genBefore || pidAfter != pidBefore || exitedClosed(exitedBefore) {
		t.Fatalf("process restarted despite immediate Healthy success: gen %d->%d pid %d->%d exited=%v", genBefore, genAfter, pidBefore, pidAfter, exitedClosed(exitedBefore))
	}
}

func TestOMLXRecoveryPersistentCancelledCtxDoesNotKill(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"already_cancelled", "cancelled_during_health"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			b := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()

			if _, _, err := b.Snapshot(ctx, time.Now()); err != nil {
				t.Fatalf("initial snapshot: %v", err)
			}
			fakeOMLXControl(t, b, "/__control__/health?state=503")
			for range 3 {
				_, _, _ = b.Snapshot(ctx, time.Now())
			}

			b.mu.Lock()
			genBefore := b.processGeneration
			exitedBefore := b.exited
			pidBefore := 0
			if b.cmd != nil && b.cmd.Process != nil {
				pidBefore = b.cmd.Process.Pid
			}
			b.mu.Unlock()
			if pidBefore == 0 {
				t.Fatal("missing managed pid")
			}

			reqCtx, reqCancel := context.WithCancel(ctx)
			defer reqCancel()
			if mode == "already_cancelled" {
				reqCancel()
			} else {
				reqCtx = httptrace.WithClientTrace(reqCtx, &httptrace.ClientTrace{
					WroteRequest: func(httptrace.WroteRequestInfo) {
						reqCancel()
					},
				})
			}

			err := b.ensureManagedProcessForLoad(reqCtx)
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("ensureManagedProcessForLoad(%s) = %v, want context.Canceled", mode, err)
			}

			b.mu.Lock()
			genAfter := b.processGeneration
			runningAfter := b.running
			recoveryGen := b.recoveryStopGen
			pidAfter := 0
			if b.cmd != nil && b.cmd.Process != nil {
				pidAfter = b.cmd.Process.Pid
			}
			b.mu.Unlock()
			if !runningAfter || genAfter != genBefore || pidAfter != pidBefore || recoveryGen != 0 || exitedClosed(exitedBefore) {
				t.Fatalf("cancelled caller triggered recovery restart: running=%v gen=%d->%d pid=%d->%d recoveryGen=%d exited=%v",
					runningAfter, genBefore, genAfter, pidBefore, pidAfter, recoveryGen, exitedClosed(exitedBefore))
			}
		})
	}
}

func TestOMLXConfigReadyTimeoutAndAsyncLoadTimeout(t *testing.T) {
	t.Parallel()

	t.Run("defaults_and_overrides", func(t *testing.T) {
		for _, tc := range []struct {
			name             string
			cfg              OMLXConfig
			wantReady        time.Duration
			wantAsyncTimeout time.Duration
		}{
			{
				name:             "zero_uses_defaults",
				cfg:              OMLXConfig{BaseURL: "http://127.0.0.1:8000"},
				wantReady:        45 * time.Second,
				wantAsyncTimeout: 5 * time.Minute,
			},
			{
				name:             "negative_uses_defaults",
				cfg:              OMLXConfig{BaseURL: "http://127.0.0.1:8000", ReadyTimeout: -5 * time.Second, AsyncLoadTimeout: -1 * time.Second},
				wantReady:        45 * time.Second,
				wantAsyncTimeout: 5 * time.Minute,
			},
			{
				name:             "custom_positive_values",
				cfg:              OMLXConfig{BaseURL: "http://127.0.0.1:8000", ReadyTimeout: 250 * time.Millisecond, AsyncLoadTimeout: 2 * time.Second},
				wantReady:        250 * time.Millisecond,
				wantAsyncTimeout: 2 * time.Second,
			},
			{
				name:             "large_request_timeout_extends_default_async_timeout",
				cfg:              OMLXConfig{BaseURL: "http://127.0.0.1:8000", RequestTimeout: 8 * time.Minute},
				wantReady:        45 * time.Second,
				wantAsyncTimeout: 8 * time.Minute,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				b, err := NewOMLXBackend(tc.cfg)
				if err != nil {
					t.Fatalf("NewOMLXBackend: %v", err)
				}
				defer b.Close(context.Background())
				if got := b.readyTimeout(); got != tc.wantReady {
					t.Fatalf("readyTimeout() = %v, want %v", got, tc.wantReady)
				}
				if got := b.asyncLoadTimeout(); got != tc.wantAsyncTimeout {
					t.Fatalf("asyncLoadTimeout() = %v, want %v", got, tc.wantAsyncTimeout)
				}
			})
		}
	})

	t.Run("pollManagedReady_honors_custom_ReadyTimeout", func(t *testing.T) {
		exe, err := os.Executable()
		if err != nil {
			t.Fatalf("os.Executable: %v", err)
		}
		b, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:       exe,
			BasePath:         t.TempDir(),
			ModelDir:         t.TempDir(),
			Host:             "127.0.0.1",
			Port:             freeLoopbackPort(t),
			NoHFCache:        true,
			TotalMemoryBytes: 24 << 30,
			ReadyTimeout:     180 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		b.mu.Lock()
		b.readyPollInterval = 15 * time.Millisecond
		b.mu.Unlock()
		env := map[string]string{"LINGER_FAKE_OMLX_SERVER": "1", "PATH": os.Getenv("PATH"), "GORACE": "atexit_sleep_ms=0"}
		if err := b.Start(context.Background(), env); err != nil {
			t.Fatalf("Start: %v", err)
		}
		t.Cleanup(func() { _ = b.Close(context.Background()) })
		waitFor(t, "fake managed omlx healthy", func() bool {
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			return b.Healthy(ctx)
		})

		fakeOMLXControl(t, b, "/__control__/health?state=503")
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		b.restartMu.Lock()
		start := time.Now()
		err = b.pollManagedReady(ctx)
		elapsed := time.Since(start)
		b.restartMu.Unlock()

		if err == nil {
			t.Fatal("expected pollManagedReady to time out on persistent 503")
		}
		if elapsed < 140*time.Millisecond || elapsed > 2*time.Second {
			t.Fatalf("pollManagedReady elapsed = %v, want near custom ReadyTimeout 180ms", elapsed)
		}
		b.mu.Lock()
		unexpected := b.unexpectedExit
		unhealthy := b.consecutiveUnhealthy
		b.mu.Unlock()
		if !unexpected || unhealthy < 3 {
			t.Fatalf("expected timeout to record persistent failure: unexpected=%v consecutiveUnhealthy=%d", unexpected, unhealthy)
		}
	})
}
