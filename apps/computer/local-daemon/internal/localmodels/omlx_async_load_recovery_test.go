package localmodels

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"os"
	"path/filepath"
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
			RequestTimeout:   150 * time.Millisecond,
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

		// UnloadModel must refuse while the server's status remains hung/unconfirmed.
		if err := b.UnloadModel(ctx, "fake/Hung"); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("UnloadModel while status hung/unconfirmed = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		// A subsequent LoadModel that succeeds clears the unconfirmed-timeout
		// guard, allowing UnloadModel to succeed cleanly afterwards.
		syncLoad.Store(true)
		if err := b.LoadModel(ctx, "fake/Hung"); err != nil {
			t.Fatalf("LoadModel after timeout: %v", err)
		}
		if err := b.UnloadModel(ctx, "fake/Hung"); err != nil {
			t.Fatalf("UnloadModel after confirmed LoadModel: %v", err)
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

		// UnloadModel must refuse while the server remains dual-unsupported/unconfirmed.
		if err := b.UnloadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("UnloadModel after unconfirmed deadline = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		// A confirmed LoadModel clears the unconfirmed-timeout guard so a
		// subsequent UnloadModel succeeds cleanly.
		syncLoad.Store(true)
		if err := b.LoadModel(ctx, modelID); err != nil {
			t.Fatalf("LoadModel after deadline: %v", err)
		}
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("UnloadModel after confirmed LoadModel: %v", err)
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

func TestOMLXAsyncLoadTimeoutUnconfirmedUnloadRefusedUntilCommitted(t *testing.T) {
	t.Run("direct_unload_hold_load_2", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_HOLD_LOAD": "2",
			"GORACE":                     "atexit_sleep_ms=0",
		})
		b.mu.Lock()
		b.cfg.AsyncLoadTimeout = 200 * time.Millisecond
		b.loadPollInterval = 15 * time.Millisecond
		b.mu.Unlock()

		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 1 {
			t.Fatalf("initial snapshot: err=%v models=%+v", err, snap.Models)
		}
		modelID := snap.Models[0].ID
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("initial UnloadModel: %v", err)
		}

		// Accepted HTTP 202 held past AsyncLoadTimeout must NOT be treated as
		// confirmed server termination.
		err = b.LoadModel(ctx, modelID)
		if !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			t.Fatalf("LoadModel error = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		gen, _ := b.ProcessGenerationAndExited()
		if b.PendingAsyncLoad(modelID) {
			t.Fatal("PendingAsyncLoad remained true after tracker timeout")
		}
		if !b.hasUnconfirmedAsyncLoadTimeout(modelID, gen) {
			t.Fatal("expected unconfirmed async timeout marker for active generation")
		}
		waitForZeroAsyncLoadTrackers(t)

		// UnloadModel before the server commits MUST refuse instead of falsely
		// reporting idle that release-load would then flip idle -> loaded.
		if err := b.UnloadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("UnloadModel before release-load = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}

		// Once the queued load finishes on the server, UnloadModel observes
		// loaded=true, clears the unconfirmed marker, unloads the weights, and
		// stays idle.
		fakeOMLXControl(t, b, "/__control__/release-load")
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("UnloadModel after release-load = %v, want nil", err)
		}
		if b.hasUnconfirmedAsyncLoadTimeout(modelID, gen) {
			t.Fatal("unconfirmed timeout marker not cleared after confirmed unload")
		}
		afterSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil {
			t.Fatalf("post-unload Snapshot: %v", err)
		}
		if row := modelState(afterSnap, modelID); row == nil || row.State != "idle" {
			t.Fatalf("post-unload state = %+v, want idle", row)
		}
	})

	t.Run("library_act_unload_hold_load_2", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_HOLD_LOAD": "2",
			"GORACE":                     "atexit_sleep_ms=0",
		})
		b.mu.Lock()
		b.cfg.AsyncLoadTimeout = 200 * time.Millisecond
		b.loadPollInterval = 15 * time.Millisecond
		b.mu.Unlock()

		lib := newOMLXCrashLibrary(t, b, newTestClock(time.Now()), newFakeCrashTimerFactory())
		snap := lib.Refresh(ctx)
		if !snap.Available || len(snap.Models) != 1 {
			t.Fatalf("initial refresh: %+v", snap)
		}
		modelID := snap.Models[0].ID

		if ref, ok := lib.Act(ctx, Action{Name: ActionUnload, Model: modelID}, time.Now().Add(5*time.Second)); !ok || ref != nil {
			t.Fatalf("initial ActionUnload: ok=%v ref=%+v", ok, ref)
		}
		if ref, ok := lib.Act(ctx, Action{Name: ActionLoad, Model: modelID}, time.Now().Add(5*time.Second)); !ok || ref == nil {
			t.Fatalf("timed-out ActionLoad: ok=%v ref=%+v, want refusal", ok, ref)
		}
		waitForZeroAsyncLoadTrackers(t)

		// ActionUnload while queued load is unconfirmed must refuse rather than
		// reporting idle and later flipping idle -> loaded on release-load.
		ref, ok := lib.Act(ctx, Action{Name: ActionUnload, Model: modelID}, time.Now().Add(5*time.Second))
		if !ok || ref == nil {
			t.Fatalf("ActionUnload before release-load: ok=%v ref=%+v, want refusal", ok, ref)
		}

		// After the queued load commits, ActionUnload unloads cleanly to idle.
		fakeOMLXControl(t, b, "/__control__/release-load")
		ref, ok = lib.Act(ctx, Action{Name: ActionUnload, Model: modelID}, time.Now().Add(5*time.Second))
		if !ok || ref != nil {
			t.Fatalf("ActionUnload after release-load: ok=%v ref=%+v, want success", ok, ref)
		}
		finalSnap := lib.Refresh(ctx)
		if row := modelState(finalSnap, modelID); row == nil || row.State != "idle" {
			t.Fatalf("final state = %+v, want idle", row)
		}
	})

	t.Run("generation_advance_clears_unconfirmed_marker", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_HOLD_LOAD": "2",
			"GORACE":                     "atexit_sleep_ms=0",
		})
		b.mu.Lock()
		b.cfg.AsyncLoadTimeout = 160 * time.Millisecond
		b.loadPollInterval = 15 * time.Millisecond
		b.mu.Unlock()

		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 1 {
			t.Fatalf("initial snapshot: %v", err)
		}
		modelID := snap.Models[0].ID
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("initial unload: %v", err)
		}
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			t.Fatalf("LoadModel err = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		gen1, _ := b.ProcessGenerationAndExited()
		if !b.hasUnconfirmedAsyncLoadTimeout(modelID, gen1) {
			t.Fatal("expected unconfirmed marker before restart")
		}

		if err := b.Stop(ctx); err != nil {
			t.Fatalf("Stop: %v", err)
		}
		if b.hasUnconfirmedAsyncLoadTimeout(modelID, 0) {
			t.Fatal("Stop did not clear unconfirmed async timeout marker")
		}
		b.mu.Lock()
		env := b.startEnv
		b.mu.Unlock()
		if err := b.Start(ctx, env); err != nil {
			t.Fatalf("Start: %v", err)
		}
		waitFor(t, "restarted omlx healthy", func() bool {
			c, cCancel := context.WithTimeout(ctx, time.Second)
			defer cCancel()
			return b.Healthy(c)
		})
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("UnloadModel on fresh generation = %v, want nil", err)
		}
	})

	t.Run("server_failed_state_clears_unconfirmed_marker", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()

		var serverFailed atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/load"):
				w.WriteHeader(http.StatusAccepted)
			case strings.HasSuffix(r.URL.Path, "/unload"):
				w.WriteHeader(http.StatusOK)
			case r.URL.Path == "/v1/models/status":
				if serverFailed.Load() {
					_, _ = fmt.Fprint(w, `{"models":[{"id":"fake/Alpha","status":"failed"}]}`)
					return
				}
				_, _ = fmt.Fprint(w, `{"models":[{"id":"fake/Alpha","loaded":false,"is_loading":true}]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			TotalMemoryBytes: 24 << 30,
			AsyncLoadTimeout: 120 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())
		b.mu.Lock()
		b.loadPollInterval = 15 * time.Millisecond
		b.mu.Unlock()

		if err := b.LoadModel(ctx, "fake/Alpha"); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			t.Fatalf("LoadModel err = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		if err := b.UnloadModel(ctx, "fake/Alpha"); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("UnloadModel while loading = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		serverFailed.Store(true)
		if err := b.UnloadModel(ctx, "fake/Alpha"); err != nil {
			t.Fatalf("UnloadModel after terminal failed state = %v, want nil", err)
		}
	})
}

func TestOMLXAsyncDrainFencedBackendLoadBoundedOnTimeoutMissingRow(t *testing.T) {
	t.Run("omlx_hold_load_3_missing_row_releases_reservation", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_HOLD_LOAD": "3",
			"GORACE":                     "atexit_sleep_ms=0",
		})
		b.mu.Lock()
		b.cfg.AsyncLoadTimeout = 180 * time.Millisecond
		b.loadPollInterval = 15 * time.Millisecond
		b.mu.Unlock()

		clock := newTestClock(time.Now())
		timers := newFakeCrashTimerFactory()
		record := &recorder{}
		lib := New(Options{
			Backends:          []LocalModelBackend{b},
			ActionTimeout:     500 * time.Millisecond,
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			Publish:           record.publish,
			RuntimeChanged:    record.runtimeChanged,
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
			Now:               clock.Now,
		})
		lib.configureCrashAutoRestartForTest(deterministicCrashPolicy(), timers.NewTimer)
		t.Cleanup(lib.Close)

		snap := lib.Refresh(ctx)
		if !snap.Available || len(snap.Models) != 1 {
			t.Fatalf("initial refresh: %+v", snap)
		}
		modelID := snap.Models[0].ID
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("initial unload: %v", err)
		}

		slot := &asyncLoadBindingSlot{}
		loadErrCh := make(chan error, 1)
		go func() {
			loadErrCh <- b.LoadModel(context.WithValue(ctx, asyncBindingCtxKey{}, slot), modelID)
		}()
		waitFor(t, "async load admitted with hidden row", func() bool {
			return b.PendingAsyncLoad(modelID) && fakeOMLXLoadPosts(t, b) == 1 && slot.done != nil && slot.gen != 0
		})

		lib.mu.Lock()
		res, ok := lib.tryAcquireLoadReservationLocked(modelID, "auto_restart")
		lib.mu.Unlock()
		if !ok {
			t.Fatal("failed to acquire load reservation")
		}
		pending := &pendingCrashRestart{reservation: res}
		start := time.Now()
		lib.wg.Add(1)
		go lib.retainReservationUntilAsyncSettled(b, modelID, pending, 99, 0, slot.gen, slot.exited, slot.done)

		if err := <-loadErrCh; !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			t.Fatalf("LoadModel err = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		select {
		case <-res.done:
		case <-time.After(3 * time.Second):
			t.Fatal("fenced drain spun indefinitely holding reservation on missing row after timeout")
		}
		if elapsed := time.Since(start); elapsed > 3*time.Second {
			t.Fatalf("bounded drain took %v, want prompt termination after unconfirmed timeout", elapsed)
		}
		lib.mu.Lock()
		held := lib.loadReservationHeldLocked(modelID)
		lib.mu.Unlock()
		if held {
			t.Fatal("load reservation still held after bounded drain exited")
		}
		waitForZeroAsyncLoadTrackers(t)
	})

	t.Run("generic_missing_row_reconciliation_bounded", func(t *testing.T) {
		t.Parallel()
		clock := newTestClock(time.Now())
		timers := newFakeCrashTimerFactory()
		owner := newR3StubBackend(backendModelRow(testModel, "loaded", "", ""))
		record := &recorder{}
		lib := New(Options{
			Backends:          []LocalModelBackend{owner},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			Publish:           record.publish,
			RuntimeChanged:    record.runtimeChanged,
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
			Now:               clock.Now,
		})
		lib.configureCrashAutoRestartForTest(deterministicCrashPolicy(), timers.NewTimer)
		t.Cleanup(lib.Close)

		lib.Refresh(context.Background())
		// Make backend return an empty model list so rowByIDLocked stays nil.
		owner.SetAvailable(false)
		lib.mu.Lock()
		reservation, ok := lib.tryAcquireLoadReservationLocked(testModel, "auto_restart")
		lib.mu.Unlock()
		if !ok {
			t.Fatal("reservation acquire failed")
		}
		defer lib.releaseLoadReservation(reservation)

		done := make(chan struct{})
		go func() {
			defer close(done)
			lib.drainFencedBackendLoad(owner, testModel, reservation, 0, nil, nil)
		}()
		select {
		case <-done:
		case <-time.After(8 * time.Second):
			t.Fatal("drainFencedBackendLoad did not bound missing-row refresh loop")
		}
	})
}

func TestOMLXProcessExitAndRecoveryCancelHungTrackerGetImmediately(t *testing.T) {
	t.Run("unexpected_child_exit_aborts_hung_get_and_allows_retry", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_HOLD_LOAD": "2",
			"GORACE":                     "atexit_sleep_ms=0",
		})
		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 1 {
			t.Fatalf("initial snapshot: err=%v", err)
		}
		modelID := snap.Models[0].ID
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("initial unload: %v", err)
		}

		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		getEntered := make(chan struct{}, 2)
		getCanceled := make(chan time.Time, 2)
		var gateActive atomic.Bool
		gateActive.Store(true)
		b.client = &http.Client{
			Timeout: b.client.Timeout,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if gateActive.Load() && r.URL.Path == "/v1/models/status" {
					select {
					case getEntered <- struct{}{}:
					default:
					}
					<-r.Context().Done()
					select {
					case getCanceled <- time.Now():
					default:
					}
					return nil, r.Context().Err()
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		_, exited := b.ProcessGenerationAndExited()
		firstErrCh := make(chan error, 1)
		go func() { firstErrCh <- b.LoadModel(ctx, modelID) }()

		select {
		case <-getEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("tracker never entered /v1/models/status GET")
		}
		if !b.PendingAsyncLoad(modelID) {
			t.Fatal("expected pending async load")
		}

		// Strip HOLD_LOAD from startEnv so the replacement process loads cleanly.
		b.mu.Lock()
		delete(b.startEnv, "LINGER_FAKE_OMLX_HOLD_LOAD")
		b.mu.Unlock()

		killManagedProcess(t, b)
		<-exited
		exitedAt := time.Now()

		select {
		case canceledAt := <-getCanceled:
			if dur := canceledAt.Sub(exitedAt); dur > 250*time.Millisecond {
				t.Fatalf("hung tracker GET canceled %v after exit, want <250ms", dur)
			}
		case <-time.After(time.Second):
			t.Fatal("hung tracker GET was NOT canceled promptly on child exit")
		}

		if err := <-firstErrCh; err == nil {
			t.Fatal("expected first LoadModel to fail on child exit")
		}
		if b.PendingAsyncLoad(modelID) {
			t.Fatal("old-generation async slot still occupied after child exit")
		}
		waitForZeroAsyncLoadTrackers(t)

		gateActive.Store(false)
		if err := b.LoadModel(ctx, modelID); err != nil {
			t.Fatalf("fresh retry LoadModel on replacement process failed: %v", err)
		}
		if posts := fakeOMLXLoadPosts(t, b); posts < 1 {
			t.Fatalf("replacement process received %d load POSTs, want >= 1", posts)
		}
	})

	t.Run("private_recovery_aborts_hung_get_and_allows_retry", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_TWO_MODELS": "1",
			"LINGER_FAKE_OMLX_HOLD_LOAD":  "2",
			"GORACE":                      "atexit_sleep_ms=0",
		})
		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 2 {
			t.Fatalf("initial snapshot: err=%v models=%+v", err, snap.Models)
		}
		modelA := snap.Models[0].ID
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("initial unload: %v", err)
		}

		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		getEntered := make(chan struct{}, 2)
		getCanceled := make(chan time.Time, 2)
		var blockedOnce atomic.Bool
		b.client = &http.Client{
			Timeout: b.client.Timeout,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/v1/models/status" && blockedOnce.CompareAndSwap(false, true) {
					select {
					case getEntered <- struct{}{}:
					default:
					}
					<-r.Context().Done()
					select {
					case getCanceled <- time.Now():
					default:
					}
					return nil, r.Context().Err()
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		firstErrCh := make(chan error, 1)
		go func() { firstErrCh <- b.LoadModel(ctx, modelA) }()

		select {
		case <-getEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("tracker never entered hung /v1/models/status GET")
		}
		genBefore, _ := b.ProcessGenerationAndExited()

		// Drive persistent 503 so retry triggers private stopForRecovery.
		fakeOMLXControl(t, b, "/__control__/health?state=503")
		for range 3 {
			_, _, _ = b.Snapshot(ctx, time.Now())
		}
		b.mu.Lock()
		delete(b.startEnv, "LINGER_FAKE_OMLX_HOLD_LOAD")
		b.mu.Unlock()

		recoveryStart := time.Now()
		if err := b.LoadModel(ctx, modelA); err != nil {
			t.Fatalf("recovery LoadModel failed: %v", err)
		}

		select {
		case canceledAt := <-getCanceled:
			if dur := canceledAt.Sub(recoveryStart); dur > 500*time.Millisecond {
				t.Fatalf("hung tracker GET canceled %v after recovery start, want prompt abort", dur)
			}
		case <-time.After(time.Second):
			t.Fatal("hung tracker GET was NOT canceled by stopForRecovery")
		}
		if err := <-firstErrCh; err == nil {
			t.Fatal("first LoadModel unexpectedly succeeded across private recovery")
		}
		genAfter, _ := b.ProcessGenerationAndExited()
		if genAfter <= genBefore {
			t.Fatalf("generation did not advance: before=%d after=%d", genBefore, genAfter)
		}
		if posts := fakeOMLXLoadPosts(t, b); posts < 1 {
			t.Fatalf("replacement process received %d load POSTs, want >= 1", posts)
		}
		waitForZeroAsyncLoadTrackers(t)
	})
}

func TestOMLXPollManagedReadyRejectsLateHealthyPastReadyTimeout(t *testing.T) {
	t.Parallel()

	t.Run("cooperative_slow_health_aborted_near_ready_timeout", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 1 {
			t.Fatalf("initial snapshot: %v", err)
		}
		modelID := snap.Models[0].ID

		baseTransport := b.telemetry.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.telemetry.client = &http.Client{
			Timeout: b.telemetry.client.Timeout,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/health" {
					timer := time.NewTimer(300 * time.Millisecond)
					defer timer.Stop()
					select {
					case <-timer.C:
					case <-r.Context().Done():
						return nil, r.Context().Err()
					}
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		b.mu.Lock()
		b.cfg.ReadyTimeout = 60 * time.Millisecond
		b.readyPollInterval = 10 * time.Millisecond
		b.mu.Unlock()

		b.restartMu.Lock()
		start := time.Now()
		readyErr := b.pollManagedReady(ctx)
		elapsed := time.Since(start)
		b.restartMu.Unlock()

		if readyErr == nil {
			t.Fatalf("pollManagedReady accepted late health success at %v with ReadyTimeout=60ms", elapsed)
		}
		if elapsed > 220*time.Millisecond {
			t.Fatalf("pollManagedReady took %v, want prompt failure near ReadyTimeout=60ms", elapsed)
		}

		// LoadModel must also fail readiness without issuing a load POST.
		loadErr := b.LoadModel(ctx, modelID)
		if loadErr == nil {
			t.Fatal("LoadModel succeeded despite health latency exceeding ReadyTimeout=60ms")
		}
		if posts := fakeOMLXLoadPosts(t, b); posts != 0 {
			t.Fatalf("load POSTs = %d, want 0 when ReadyTimeout expires", posts)
		}
	})

	t.Run("non_cooperative_late_health_response_rejected", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
		baseTransport := b.telemetry.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.telemetry.client = &http.Client{
			Timeout: b.telemetry.client.Timeout,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/health" {
					time.Sleep(120 * time.Millisecond)
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusOK,
						Body:       io.NopCloser(bytes.NewBufferString(`{"status":"ok"}`)),
					}, nil
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		b.mu.Lock()
		b.cfg.ReadyTimeout = 60 * time.Millisecond
		b.readyPollInterval = 10 * time.Millisecond
		b.mu.Unlock()

		b.restartMu.Lock()
		err := b.pollManagedReady(ctx)
		b.restartMu.Unlock()
		if err == nil {
			t.Fatal("pollManagedReady accepted late 200 OK health response after ReadyTimeout=60ms")
		}
	})
}

func TestOMLXReadyRecoveryClearManagedFailurePreservesUnexpectedExit(t *testing.T) {
	t.Parallel()

	t.Run("ctx_canceled_during_activity_probe_keeps_unexpected_exit", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
		reqCtx, reqCancel := context.WithCancel(ctx)
		defer reqCancel()

		baseTransport := b.telemetry.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.telemetry.client = &http.Client{
			Timeout: b.telemetry.client.Timeout,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/admin/api/activity" {
					reqCancel()
					return nil, context.Canceled
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		b.mu.Lock()
		b.unexpectedExit = true
		b.consecutiveUnhealthy = 3
		b.mu.Unlock()

		err := b.ensureManagedProcessForLoad(reqCtx)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("ensureManagedProcessForLoad = %v, want context.Canceled", err)
		}
		b.mu.Lock()
		unexpectedAfter := b.unexpectedExit
		unhealthyAfter := b.consecutiveUnhealthy
		b.mu.Unlock()
		if !unexpectedAfter || unhealthyAfter != 3 {
			t.Fatalf("cancelled activity probe wiped failure state: unexpectedExit=%v consecutiveUnhealthy=%d", unexpectedAfter, unhealthyAfter)
		}
	})

	t.Run("child_exits_during_activity_probe_keeps_unexpected_exit_and_restarts", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 1 {
			t.Fatalf("initial snapshot: %v", err)
		}
		modelID := snap.Models[0].ID
		gen0, exited0 := b.ProcessGenerationAndExited()

		baseTransport := b.telemetry.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		var killedOnce atomic.Bool
		b.telemetry.client = &http.Client{
			Timeout: b.telemetry.client.Timeout,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/admin/api/activity" && killedOnce.CompareAndSwap(false, true) {
					killManagedProcess(t, b)
					<-exited0
					return nil, io.ErrUnexpectedEOF
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		// Healthy returns true because /health returned 200 before the child
		// exited during /admin/api/activity, yet clearManagedFailureIfMatching
		// must refuse to clear unexpectedExit for the dead process.
		if !b.Healthy(ctx) {
			t.Fatal("expected Healthy to return true after /health 200 and activity EOF")
		}
		if b.clearManagedFailureIfMatching(ctx, gen0) {
			t.Fatal("clearManagedFailureIfMatching cleared failure state for exited process")
		}
		b.mu.Lock()
		unexpectedAfter := b.unexpectedExit
		runningAfter := b.running
		b.mu.Unlock()
		if runningAfter || !unexpectedAfter {
			t.Fatalf("expected running=false unexpectedExit=true after exit during activity probe, got running=%v unexpectedExit=%v", runningAfter, unexpectedAfter)
		}

		// Subsequent LoadModel must restart the dead process cleanly.
		if err := b.LoadModel(ctx, modelID); err != nil {
			t.Fatalf("LoadModel retry after exit failed: %v", err)
		}
		genAfter, _ := b.ProcessGenerationAndExited()
		if genAfter <= gen0 || !b.Running() {
			t.Fatalf("expected restart on new generation: gen %d->%d running=%v", gen0, genAfter, b.Running())
		}
	})

	t.Run("ensureManagedProcessForLoad_restarts_when_child_exits_during_activity", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
		gen0, exited0 := b.ProcessGenerationAndExited()

		baseTransport := b.telemetry.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		var killedOnce atomic.Bool
		b.telemetry.client = &http.Client{
			Timeout: b.telemetry.client.Timeout,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/admin/api/activity" && killedOnce.CompareAndSwap(false, true) {
					killManagedProcess(t, b)
					<-exited0
					return nil, io.ErrUnexpectedEOF
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		// Force persistent-unhealthy branch so ensureManagedProcessForLoad runs
		// its immediate Healthy check before stopForRecovery.
		b.mu.Lock()
		b.consecutiveUnhealthy = 3
		b.mu.Unlock()

		if err := b.ensureManagedProcessForLoad(ctx); err != nil {
			t.Fatalf("ensureManagedProcessForLoad failed to recover exited child: %v", err)
		}
		genAfter, _ := b.ProcessGenerationAndExited()
		if genAfter <= gen0 || !b.Running() {
			t.Fatalf("expected process restart after exit during activity probe: gen %d->%d running=%v", gen0, genAfter, b.Running())
		}
	})
}

func TestOMLXAsyncLoadTrackerRejectsLateSuccessPastDeadline(t *testing.T) {
	for _, mode := range []string{"status_endpoint", "legacy_endpoint"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/load"):
					w.WriteHeader(http.StatusAccepted)
				case r.URL.Path == "/v1/models/status":
					if mode == "legacy_endpoint" {
						w.WriteHeader(http.StatusNotFound)
						return
					}
					_, _ = fmt.Fprint(w, `{"models":[{"id":"fake/Late","loaded":true,"is_loading":false}]}`)
				case r.URL.Path == "/admin/api/models":
					w.WriteHeader(http.StatusNotFound)
				case r.URL.Path == "/v1/models":
					_, _ = fmt.Fprint(w, `{"data":[{"id":"fake/Late","loaded":true}]}`)
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()

			b, err := NewOMLXBackend(OMLXConfig{
				BaseURL:          srv.URL,
				TotalMemoryBytes: 24 << 30,
				AsyncLoadTimeout: 60 * time.Millisecond,
			})
			if err != nil {
				t.Fatalf("NewOMLXBackend: %v", err)
			}
			defer b.Close(context.Background())
			b.mu.Lock()
			b.loadPollInterval = 15 * time.Millisecond
			b.mu.Unlock()

			// Simulate a slow response/parse crossing the 60ms tracker deadline
			// without aborting mid-flight (for example response body decode
			// finishing after deadline expiry).
			targetPath := "/v1/models/status"
			if mode == "legacy_endpoint" {
				targetPath = "/v1/models"
			}
			b.client = &http.Client{
				Timeout: b.client.Timeout,
				Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
					if r.URL.Path == targetPath {
						time.Sleep(150 * time.Millisecond)
						body := `{"models":[{"id":"fake/Late","loaded":true,"is_loading":false}]}`
						if mode == "legacy_endpoint" {
							body = `{"data":[{"id":"fake/Late","loaded":true}]}`
						}
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Body:       io.NopCloser(bytes.NewBufferString(body)),
						}, nil
					}
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusNotFound,
						Body:       http.NoBody,
					}, nil
				}),
			}

			err = b.LoadModel(ctx, "fake/Late")
			if !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
				t.Fatalf("LoadModel(%s) = %v, want ErrOMLXAsyncLoadTimeout (must never publish late success)", mode, err)
			}
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("LoadModel(%s) = %v, want wrapped context.DeadlineExceeded", mode, err)
			}
			if b.PendingAsyncLoad("fake/Late") {
				t.Fatal("PendingAsyncLoad remained true after deadline expiry")
			}
			gen, _ := b.ProcessGenerationAndExited()
			if !b.hasUnconfirmedAsyncLoadTimeout("fake/Late", gen) {
				t.Fatal("expected unconfirmed timeout marker after late-response deadline expiry")
			}
			waitForZeroAsyncLoadTrackers(t)
		})
	}
}
