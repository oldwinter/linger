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
	"net/http/httptrace"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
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
		var syncLoad, serverFailed atomic.Bool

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

		// While the timed-out HTTP 202 remains unresolved, a duplicate load for
		// the same model must be refused instead of clearing the unconfirmed
		// marker, while loading a different model still succeeds immediately.
		syncLoad.Store(true)
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("duplicate same-model LoadModel while unconfirmed = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if err := b.LoadModel(ctx, "fake/Beta"); err != nil {
			t.Fatalf("LoadModel for different model failed while Alpha unconfirmed: %v", err)
		}
		// Once live status confirms terminal failure for Alpha, retrying load
		// and unload for Alpha succeeds cleanly.
		serverFailed.Store(true)
		if err := b.LoadModel(ctx, modelID); err != nil {
			t.Fatalf("subsequent LoadModel after confirmed terminal failure: %v", err)
		}
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("subsequent UnloadModel after confirmed recovery: %v", err)
		}
		if loadPosts.Load() != 3 || unloadPosts.Load() != 1 {
			t.Fatalf("loadPosts=%d unloadPosts=%d, want 3 and 1", loadPosts.Load(), unloadPosts.Load())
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

		// UnloadModel and same-model LoadModel must both refuse while the
		// server's status remains hung/unconfirmed; another model can still load.
		if err := b.UnloadModel(ctx, "fake/Hung"); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("UnloadModel while status hung/unconfirmed = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		syncLoad.Store(true)
		if err := b.LoadModel(ctx, "fake/Hung"); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("same-model LoadModel while status hung/unconfirmed = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if err := b.LoadModel(ctx, "fake/Other"); err != nil {
			t.Fatalf("LoadModel for different model while Hung unconfirmed: %v", err)
		}
		if err := b.UnloadModel(ctx, "fake/Other"); err != nil {
			t.Fatalf("UnloadModel for different model: %v", err)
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

		// UnloadModel and same-model LoadModel must both refuse while the
		// server remains dual-unsupported/unconfirmed; another model can still load.
		if err := b.UnloadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("UnloadModel after unconfirmed deadline = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		syncLoad.Store(true)
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("same-model LoadModel after unconfirmed deadline = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if err := b.LoadModel(ctx, "fake/Other"); err != nil {
			t.Fatalf("LoadModel for different model while LegacyOnly unconfirmed: %v", err)
		}
		if err := b.UnloadModel(ctx, "fake/Other"); err != nil {
			t.Fatalf("UnloadModel for different model: %v", err)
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

func TestOMLXStaleProbeNeverClearsNewerUnconfirmedTimeout(t *testing.T) {
	t.Run("stale_refresh_stats_does_not_clear_newer_marker", func(t *testing.T) {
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

		initSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(initSnap.Models) != 1 {
			t.Fatalf("initial snapshot: err=%v models=%+v", err, initSnap.Models)
		}
		modelID := initSnap.Models[0].ID
		gen, _ := b.ProcessGenerationAndExited()

		// Pause an older Snapshot inside FetchStats AFTER it already observed
		// loaded=true on the same generation.
		statsEntered := make(chan struct{})
		statsRelease := make(chan struct{})
		var statsOnce atomic.Bool
		baseTelemetryTransport := b.telemetry.client.Transport
		if baseTelemetryTransport == nil {
			baseTelemetryTransport = http.DefaultTransport
		}
		b.telemetry.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if (r.URL.Path == "/admin/api/stats" || r.URL.Path == "/api/status") && statsOnce.CompareAndSwap(false, true) {
					close(statsEntered)
					select {
					case <-statsRelease:
					case <-r.Context().Done():
						return nil, r.Context().Err()
					}
				}
				return baseTelemetryTransport.RoundTrip(r)
			}),
		}

		staleSnapDone := make(chan error, 1)
		go func() {
			_, _, snapErr := b.Snapshot(ctx, time.Now())
			staleSnapDone <- snapErr
		}()
		select {
		case <-statsEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("stale Snapshot never reached FetchStats")
		}

		// While the stale Snapshot is paused, unload and start a fresh held 202
		// load on the SAME generation that times out unconfirmed.
		if err := b.UnloadModel(ctx, modelID); err != nil {
			close(statsRelease)
			t.Fatalf("UnloadModel: %v", err)
		}
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			close(statsRelease)
			t.Fatalf("LoadModel err = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		waitForZeroAsyncLoadTrackers(t)
		if !b.hasUnconfirmedAsyncLoadTimeout(modelID, gen) {
			close(statsRelease)
			t.Fatal("expected unconfirmed async timeout marker before stale Snapshot finishes")
		}

		// Unblock the older Snapshot whose catalog read started before the
		// timeout marker was recorded.
		close(statsRelease)
		if err := <-staleSnapDone; err != nil {
			t.Fatalf("stale Snapshot err = %v", err)
		}

		if !b.hasUnconfirmedAsyncLoadTimeout(modelID, gen) {
			t.Fatal("stale Snapshot cleared newer same-generation unconfirmed async timeout marker")
		}
		if err := b.UnloadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("UnloadModel after stale Snapshot = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}

		fakeOMLXControl(t, b, "/__control__/release-load")
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("UnloadModel after release-load = %v, want nil", err)
		}
		afterSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil {
			t.Fatalf("final Snapshot: %v", err)
		}
		if row := modelState(afterSnap, modelID); row == nil || row.State != "idle" {
			t.Fatalf("final state = %+v, want idle", row)
		}
	})

	t.Run("stale_unload_probe_does_not_clear_newer_marker", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_HOLD_LOAD": "2",
			"GORACE":                     "atexit_sleep_ms=0",
		})
		b.mu.Lock()
		b.cfg.AsyncLoadTimeout = 140 * time.Millisecond
		b.loadPollInterval = 15 * time.Millisecond
		b.mu.Unlock()

		initSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(initSnap.Models) != 1 {
			t.Fatalf("initial snapshot: err=%v", err)
		}
		modelID := initSnap.Models[0].ID
		gen, _ := b.ProcessGenerationAndExited()

		// Record first unconfirmed timeout marker (seq 1).
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("initial unload: %v", err)
		}
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			t.Fatalf("first LoadModel = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		waitForZeroAsyncLoadTrackers(t)

		// Commit the first queued load so an unload verification probe reads
		// loaded=true, then pause that probe before returning its response.
		fakeOMLXControl(t, b, "/__control__/release-load")
		probeEntered := make(chan struct{})
		probeRelease := make(chan struct{})
		var holdNextStatus atomic.Bool
		holdNextStatus.Store(true)
		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				resp, rtErr := baseTransport.RoundTrip(r)
				if rtErr == nil && r.URL.Path == "/v1/models/status" && holdNextStatus.CompareAndSwap(true, false) {
					close(probeEntered)
					select {
					case <-probeRelease:
					case <-r.Context().Done():
						_ = resp.Body.Close()
						return nil, r.Context().Err()
					}
				}
				return resp, rtErr
			}),
		}

		staleUnloadErrCh := make(chan error, 1)
		go func() { staleUnloadErrCh <- b.UnloadModel(ctx, modelID) }()
		select {
		case <-probeEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("stale UnloadModel probe never entered /v1/models/status")
		}

		// While the first unload probe is paused, a Snapshot clears seq 1 so a
		// second unload unloads cleanly and a fresh held 202 load records seq 2
		// on the same generation without bypassing the single-flight poll cap.
		if _, _, err := b.Snapshot(ctx, time.Now()); err != nil {
			close(probeRelease)
			t.Fatalf("Snapshot clearing seq 1: %v", err)
		}
		if err := b.UnloadModel(ctx, modelID); err != nil {
			close(probeRelease)
			t.Fatalf("second UnloadModel clearing seq 1: %v", err)
		}
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			close(probeRelease)
			t.Fatalf("second LoadModel = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		waitForZeroAsyncLoadTrackers(t)

		close(probeRelease)
		if err := <-staleUnloadErrCh; !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("stale UnloadModel err = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if !b.hasUnconfirmedAsyncLoadTimeout(modelID, gen) {
			t.Fatal("stale UnloadModel probe cleared newer unconfirmed timeout marker")
		}
		if err := b.UnloadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("subsequent UnloadModel = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}

		fakeOMLXControl(t, b, "/__control__/release-load")
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("final UnloadModel after release-load = %v, want nil", err)
		}
	})
}

func TestOMLXSameModelSync200NeverClearsUnconfirmedTimeout(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	var (
		mu              sync.Mutex
		modelALoadPosts int
		modelBLoadPosts int
		modelAQueued    bool
		modelALoaded    bool
		modelBLoaded    bool
		unloadPosts     int
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.URL.Path == "/admin/api/models/fake%2FModel-A/load" || r.URL.Path == "/admin/api/models/fake/Model-A/load":
			modelALoadPosts++
			if modelALoadPosts == 1 {
				modelAQueued = true
				modelALoaded = false
				w.WriteHeader(http.StatusAccepted)
				_, _ = w.Write([]byte(`{}`))
				return
			}
			// Simulate a server that would answer synchronous HTTP 200 to a
			// duplicate load while the first HTTP 202 is still queued.
			modelALoaded = true
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"loaded"}`))
		case r.URL.Path == "/admin/api/models/fake%2FModel-B/load" || r.URL.Path == "/admin/api/models/fake/Model-B/load":
			modelBLoadPosts++
			modelBLoaded = true
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"loaded"}`))
		case strings.HasSuffix(r.URL.Path, "/unload"):
			unloadPosts++
			if strings.Contains(r.URL.Path, "Model-A") {
				modelALoaded = false
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		case r.URL.Path == "/v1/models/status":
			_, _ = fmt.Fprintf(w, `{"models":[{"id":"fake/Model-A","loaded":%t,"is_loading":false},{"id":"fake/Model-B","loaded":%t,"is_loading":false}]}`, modelALoaded, modelBLoaded)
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

	if err := b.LoadModel(ctx, "fake/Model-A"); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
		t.Fatalf("first LoadModel(A) = %v, want ErrOMLXAsyncLoadTimeout", err)
	}
	waitForZeroAsyncLoadTrackers(t)

	// Duplicate load for Model-A MUST be blocked rather than issuing a sync 200
	// load that clears the unconfirmed marker while the first 202 is queued.
	if err := b.LoadModel(ctx, "fake/Model-A"); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
		t.Fatalf("duplicate LoadModel(A) = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
	}
	if err := b.UnloadModel(ctx, "fake/Model-A"); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
		t.Fatalf("UnloadModel(A) while 202 queued = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
	}
	mu.Lock()
	postsA, unloadsBefore := modelALoadPosts, unloadPosts
	queuedA := modelAQueued
	mu.Unlock()
	if postsA != 1 || unloadsBefore != 0 || !queuedA {
		t.Fatalf("unexpected server traffic while A unconfirmed: postsA=%d unloads=%d queued=%v", postsA, unloadsBefore, queuedA)
	}

	// Loading a different model (Model-B) MUST remain unblocked.
	if err := b.LoadModel(ctx, "fake/Model-B"); err != nil {
		t.Fatalf("LoadModel(B) while A unconfirmed = %v, want nil", err)
	}
	mu.Lock()
	postsB := modelBLoadPosts
	// Now simulate the first queued 202 for Model-A finally committing.
	modelAQueued = false
	modelALoaded = true
	mu.Unlock()
	if postsB != 1 {
		t.Fatalf("modelBLoadPosts = %d, want 1", postsB)
	}

	if err := b.UnloadModel(ctx, "fake/Model-A"); err != nil {
		t.Fatalf("UnloadModel(A) after queued 202 committed = %v, want nil", err)
	}
	if b.hasUnconfirmedAsyncLoadTimeout("fake/Model-A", 0) {
		t.Fatal("unconfirmed timeout marker not cleared after confirmed commit and unload")
	}
}

func TestOMLXExternalStopPreservesUnconfirmedAsyncTimeout(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	var (
		committed   atomic.Bool
		unloadPosts atomic.Int32
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/load"):
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{}`))
		case strings.HasSuffix(r.URL.Path, "/unload"):
			unloadPosts.Add(1)
			committed.Store(false)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		case r.URL.Path == "/v1/models/status":
			_, _ = fmt.Fprintf(w, `{"models":[{"id":"fake/External","loaded":%t,"is_loading":false}]}`, committed.Load())
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// External (unmanaged) backend: BinaryPath is intentionally empty.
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

	if err := b.LoadModel(ctx, "fake/External"); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
		t.Fatalf("LoadModel = %v, want ErrOMLXAsyncLoadTimeout", err)
	}
	waitForZeroAsyncLoadTrackers(t)

	// Calling Stop on an external backend does NOT kill the remote server: the
	// unconfirmed async timeout marker MUST survive Stop.
	if err := b.Stop(ctx); err != nil {
		t.Fatalf("external Stop: %v", err)
	}
	if !b.hasUnconfirmedAsyncLoadTimeout("fake/External", 0) {
		t.Fatal("external Stop cleared unconfirmed async timeout marker while external server still running")
	}
	if err := b.UnloadModel(ctx, "fake/External"); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
		t.Fatalf("post-Stop UnloadModel while queued = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
	}
	if err := b.LoadModel(ctx, "fake/External"); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
		t.Fatalf("post-Stop LoadModel while queued = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
	}
	if got := unloadPosts.Load(); got != 0 {
		t.Fatalf("unloadPosts = %d, want 0 while external queued load is unconfirmed", got)
	}

	// Once a live probe started after the marker observes the committed load,
	// UnloadModel clears the marker and unloads cleanly.
	committed.Store(true)
	if err := b.UnloadModel(ctx, "fake/External"); err != nil {
		t.Fatalf("UnloadModel after external commit = %v, want nil", err)
	}
	if unloadPosts.Load() != 1 {
		t.Fatalf("unloadPosts = %d, want 1", unloadPosts.Load())
	}
	if b.hasUnconfirmedAsyncLoadTimeout("fake/External", 0) {
		t.Fatal("external unconfirmed marker still set after confirmed unload")
	}
}

func TestOMLXDrainFencedBackendLoadConfirmedLoadUnloadsWhenRowHidden(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	b := startFakeManagedOMLXBackendEnv(t, map[string]string{
		"GORACE": "atexit_sleep_ms=0",
	})
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{b},
		ActionTimeout:     5 * time.Second,
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)

	snap := lib.Refresh(ctx)
	if !snap.Available || len(snap.Models) != 1 {
		t.Fatalf("initial refresh: %+v", snap)
	}
	modelID := snap.Models[0].ID
	if err := b.UnloadModel(ctx, modelID); err != nil {
		t.Fatalf("initial unload: %v", err)
	}

	// Perform a confirmed LoadModel with a binding slot.
	slot := &asyncLoadBindingSlot{}
	if err := b.LoadModel(context.WithValue(ctx, asyncBindingCtxKey{}, slot), modelID); err != nil {
		t.Fatalf("confirmed LoadModel: %v", err)
	}
	if slot.gen == 0 || slot.done == nil {
		t.Fatalf("missing binding slot after confirmed load: %+v", slot)
	}

	// Hide the status row for 3.3s (> 30 * 100ms reconciliation polls) while
	// keeping the model actually loaded on the backend.
	var hideStatus atomic.Bool
	hideStatus.Store(true)
	baseTransport := b.client.Transport
	if baseTransport == nil {
		baseTransport = http.DefaultTransport
	}
	b.client = &http.Client{
		Timeout: b.client.Timeout,
		Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
			if hideStatus.Load() && r.URL.Path == "/v1/models/status" {
				return &http.Response{
					Request:    r,
					StatusCode: http.StatusOK,
					Body:       io.NopCloser(bytes.NewBufferString(`{"models":[]}`)),
				}, nil
			}
			return baseTransport.RoundTrip(r)
		}),
	}

	lib.mu.Lock()
	res, ok := lib.tryAcquireLoadReservationLocked(modelID, "auto_restart")
	lib.mu.Unlock()
	if !ok {
		t.Fatal("failed to acquire load reservation")
	}
	defer lib.releaseLoadReservation(res)

	unloadsBefore := fakeOMLXUnloadPosts(t, b)
	start := time.Now()
	// Verify both the explicit confirmedLoad=true path AND 6-arg op.loaded
	// detection trigger same-generation corrective unload on poll exhaustion.
	lib.drainFencedBackendLoad(b, modelID, res, slot.gen, slot.exited, slot.done, true)
	elapsed := time.Since(start)
	if elapsed > 8*time.Second {
		t.Fatalf("drainFencedBackendLoad took %v, want within drain budget", elapsed)
	}

	hideStatus.Store(false)
	unloadsAfter := fakeOMLXUnloadPosts(t, b)
	if unloadsAfter <= unloadsBefore {
		t.Fatalf("drainFencedBackendLoad abandoned confirmed load without corrective unload (unloads %d -> %d)", unloadsBefore, unloadsAfter)
	}
	afterSnap, _, err := b.Snapshot(ctx, time.Now())
	if err != nil {
		t.Fatalf("post-drain Snapshot: %v", err)
	}
	if row := modelState(afterSnap, modelID); row == nil || row.State != "idle" {
		t.Fatalf("model left %+v after fenced drain of confirmed load, want idle", row)
	}

	// Also verify the 6-arg drainFencedBackendLoad path (used by
	// retainReservationUntilAsyncSettled) detects confirmed op.loaded via
	// confirmedAsyncLoadLoaded and unloads when the status row stays hidden.
	slot2 := &asyncLoadBindingSlot{}
	if err := b.LoadModel(context.WithValue(ctx, asyncBindingCtxKey{}, slot2), modelID); err != nil {
		t.Fatalf("second confirmed LoadModel: %v", err)
	}
	hideStatus.Store(true)
	unloadsBefore2 := fakeOMLXUnloadPosts(t, b)
	lib.drainFencedBackendLoad(b, modelID, res, slot2.gen, slot2.exited, slot2.done)
	hideStatus.Store(false)
	if unloadsAfter2 := fakeOMLXUnloadPosts(t, b); unloadsAfter2 <= unloadsBefore2 {
		t.Fatalf("6-arg drainFencedBackendLoad abandoned confirmed load without corrective unload (unloads %d -> %d)", unloadsBefore2, unloadsAfter2)
	}
	afterSnap2, _, err := b.Snapshot(ctx, time.Now())
	if err != nil {
		t.Fatalf("second post-drain Snapshot: %v", err)
	}
	if row := modelState(afterSnap2, modelID); row == nil || row.State != "idle" {
		t.Fatalf("model left %+v after 6-arg fenced drain of confirmed load, want idle", row)
	}
}

func TestOMLXDrainFencedBackendLoadAbortsPromptlyOnCancelAndContendedRefresh(t *testing.T) {
	t.Run("cancelled_library_ctx_aborts_while_refresh_lock_held", func(t *testing.T) {
		t.Parallel()
		owner := newR3StubBackend(backendModelRow(testModel, "idle", "", ""))
		record := &recorder{}
		lib := New(Options{
			Backends:          []LocalModelBackend{owner},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			Publish:           record.publish,
			RuntimeChanged:    record.runtimeChanged,
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)

		lib.Refresh(context.Background())
		lib.mu.Lock()
		res, ok := lib.tryAcquireLoadReservationLocked(testModel, "auto_restart")
		lib.mu.Unlock()
		if !ok {
			t.Fatal("failed to acquire reservation")
		}
		defer lib.releaseLoadReservation(res)

		// Hold refreshMu to simulate a concurrent slow Refresh (>10s).
		lib.refreshMu.Lock()
		defer lib.refreshMu.Unlock()

		done := make(chan struct{})
		go func() {
			defer close(done)
			lib.drainFencedBackendLoad(owner, testModel, res, 0, nil, nil)
		}()

		// Give drainFencedBackendLoad a moment to enter Refresh and block on
		// refreshMu.LockContext, then cancel the library context.
		time.Sleep(50 * time.Millisecond)
		cancelAt := time.Now()
		lib.stop()

		select {
		case <-done:
			if dur := time.Since(cancelAt); dur > 500*time.Millisecond {
				t.Fatalf("drainFencedBackendLoad took %v after ctx cancel while refreshMu held, want <500ms", dur)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("drainFencedBackendLoad blocked behind contended refreshMu after library context cancellation")
		}
	})

	t.Run("unconfirmed_timeout_skips_contended_refresh_lock", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_HOLD_LOAD": "3",
			"GORACE":                     "atexit_sleep_ms=0",
		})
		b.mu.Lock()
		b.cfg.AsyncLoadTimeout = 140 * time.Millisecond
		b.loadPollInterval = 15 * time.Millisecond
		b.mu.Unlock()

		record := &recorder{}
		lib := New(Options{
			Backends:          []LocalModelBackend{b},
			ActionTimeout:     5 * time.Second,
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			Publish:           record.publish,
			RuntimeChanged:    record.runtimeChanged,
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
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
		if err := b.LoadModel(context.WithValue(ctx, asyncBindingCtxKey{}, slot), modelID); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			t.Fatalf("LoadModel = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		waitForZeroAsyncLoadTrackers(t)

		lib.mu.Lock()
		res, ok := lib.tryAcquireLoadReservationLocked(modelID, "auto_restart")
		lib.mu.Unlock()
		if !ok {
			t.Fatal("failed to acquire reservation")
		}
		defer lib.releaseLoadReservation(res)

		// Hold refreshMu to prove drainFencedBackendLoad checks unconfirmed
		// timeout BEFORE calling Refresh.
		lib.refreshMu.Lock()
		defer lib.refreshMu.Unlock()

		start := time.Now()
		done := make(chan struct{})
		go func() {
			defer close(done)
			lib.drainFencedBackendLoad(b, modelID, res, slot.gen, slot.exited, slot.done)
		}()
		select {
		case <-done:
			if dur := time.Since(start); dur > 300*time.Millisecond {
				t.Fatalf("drainFencedBackendLoad took %v with unconfirmed timeout, want immediate exit without waiting on refreshMu", dur)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("drainFencedBackendLoad blocked on contended refreshMu despite unconfirmed timeout")
		}
	})
}

func TestOMLXStaleHealthTimeoutNeverKillsNewerHealthyGeneration(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	b := startFakeManagedOMLXBackendEnv(t, map[string]string{
		"GORACE": "atexit_sleep_ms=0",
	})
	gen1, _ := b.ProcessGenerationAndExited()

	healthEntered := make(chan struct{})
	healthRelease := make(chan struct{})
	var blockFirstHealth atomic.Bool
	blockFirstHealth.Store(true)
	baseTransport := b.telemetry.client.Transport
	if baseTransport == nil {
		baseTransport = http.DefaultTransport
	}
	b.telemetry.client = &http.Client{
		Timeout: b.telemetry.client.Timeout,
		Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == "/health" && blockFirstHealth.CompareAndSwap(true, false) {
				close(healthEntered)
				<-healthRelease
				return nil, context.DeadlineExceeded
			}
			return baseTransport.RoundTrip(r)
		}),
	}
	b.mu.Lock()
	b.cfg.ReadyTimeout = 120 * time.Millisecond
	b.readyPollInterval = 15 * time.Millisecond
	b.mu.Unlock()

	ensureErrCh := make(chan error, 1)
	go func() {
		ensureErrCh <- b.ensureManagedProcessForLoad(ctx)
	}()
	select {
	case <-healthEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("stale health check never entered /health")
	}

	// Replace gen 1 with a healthy gen 3 while gen 1's health check is stalled.
	if err := b.Stop(ctx); err != nil {
		close(healthRelease)
		t.Fatalf("Stop gen 1: %v", err)
	}
	b.mu.Lock()
	env := b.startEnv
	b.mu.Unlock()
	if err := b.Start(ctx, env); err != nil {
		close(healthRelease)
		t.Fatalf("Start gen 3: %v", err)
	}
	waitFor(t, "gen 3 healthy", func() bool {
		c, cCancel := context.WithTimeout(ctx, time.Second)
		defer cCancel()
		return b.Healthy(c)
	})
	gen3, exited3 := b.ProcessGenerationAndExited()
	if gen3 <= gen1 {
		close(healthRelease)
		t.Fatalf("expected gen3 > gen1, got gen1=%d gen3=%d", gen1, gen3)
	}

	// Let the stale gen-1 health probe finish past ReadyTimeout.
	time.Sleep(140 * time.Millisecond)
	close(healthRelease)

	err := <-ensureErrCh
	if !errors.Is(err, errOMLXGenerationChanged) && !errors.Is(err, errOMLXDeliberateStop) {
		t.Fatalf("stale ensureManagedProcessForLoad err = %v, want generation changed or deliberate stop", err)
	}

	b.mu.Lock()
	genAfter := b.processGeneration
	runningAfter := b.running
	unhealthyAfter := b.consecutiveUnhealthy
	unexpectedAfter := b.unexpectedExit
	recoveryGen := b.recoveryStopGen
	b.mu.Unlock()
	if !runningAfter || exitedClosed(exited3) || genAfter != gen3 {
		t.Fatalf("stale health timeout killed healthy gen %d: running=%v exited=%v genAfter=%d", gen3, runningAfter, exitedClosed(exited3), genAfter)
	}
	if unhealthyAfter != 0 || unexpectedAfter || recoveryGen != 0 {
		t.Fatalf("stale health timeout mutated gen %d failure state: unhealthy=%d unexpected=%v recoveryGen=%d", gen3, unhealthyAfter, unexpectedAfter, recoveryGen)
	}

	// Direct cross-generation check: a stale timeout write targeting gen1 while
	// gen3 is healthy must be rejected atomically without mutating gen3 state.
	if staleErr := b.pollManagedReadyTimedOut(gen1); !errors.Is(staleErr, errOMLXGenerationChanged) {
		t.Fatalf("pollManagedReadyTimedOut(gen1) = %v, want errOMLXGenerationChanged", staleErr)
	}
	b.mu.Lock()
	unhealthyDirect := b.consecutiveUnhealthy
	unexpectedDirect := b.unexpectedExit
	b.mu.Unlock()
	if unhealthyDirect != 0 || unexpectedDirect {
		t.Fatalf("stale pollManagedReadyTimedOut mutated gen %d state: unhealthy=%d unexpected=%v", gen3, unhealthyDirect, unexpectedDirect)
	}
}

func TestOMLXStaleHealthSnapshotNeverResetsNewerGenFailureCount(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	b := startFakeManagedOMLXBackendEnv(t, map[string]string{
		"GORACE": "atexit_sleep_ms=0",
	})
	b.telemetry.timeout = 8 * time.Second
	b.telemetry.client.Timeout = 8 * time.Second
	if _, _, err := b.Snapshot(ctx, time.Now()); err != nil {
		t.Fatalf("initial gen-1 snapshot: %v", err)
	}

	// Pause a healthy gen-1 Snapshot inside /v1/models/status before cache commit.
	statusEntered := make(chan struct{})
	statusRelease := make(chan struct{})
	var holdOnce atomic.Bool
	holdOnce.Store(true)
	baseTransport := b.client.Transport
	if baseTransport == nil {
		baseTransport = http.DefaultTransport
	}
	b.client = &http.Client{
		Timeout: 10 * time.Second,
		Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
			resp, rtErr := baseTransport.RoundTrip(r)
			if rtErr == nil && r.URL.Path == "/v1/models/status" && holdOnce.CompareAndSwap(true, false) {
				close(statusEntered)
				<-statusRelease
			}
			return resp, rtErr
		}),
	}

	staleSnapDone := make(chan error, 1)
	go func() {
		_, _, snapErr := b.Snapshot(ctx, time.Now())
		staleSnapDone <- snapErr
	}()
	select {
	case <-statusEntered:
	case snapErr := <-staleSnapDone:
		t.Fatalf("stale Snapshot returned before /v1/models/status: %v", snapErr)
	case <-time.After(10 * time.Second):
		t.Fatal("stale Snapshot never entered /v1/models/status")
	}

	// Restart into a newer generation, seed lastLoaded, then accumulate 3
	// consecutive health failures on the new generation.
	if err := b.Stop(ctx); err != nil {
		close(statusRelease)
		t.Fatalf("Stop: %v", err)
	}
	b.mu.Lock()
	env := b.startEnv
	b.mu.Unlock()
	if err := b.Start(ctx, env); err != nil {
		close(statusRelease)
		t.Fatalf("Start: %v", err)
	}
	waitFor(t, "restarted omlx healthy", func() bool {
		c, cCancel := context.WithTimeout(ctx, time.Second)
		defer cCancel()
		return b.Healthy(c)
	})
	if _, _, err := b.Snapshot(ctx, time.Now()); err != nil {
		close(statusRelease)
		t.Fatalf("seed new-gen snapshot: %v", err)
	}
	fakeOMLXControl(t, b, "/__control__/health?state=503")
	for range 3 {
		_, _, _ = b.Snapshot(ctx, time.Now())
	}
	b.mu.Lock()
	unhealthyBefore := b.consecutiveUnhealthy
	b.mu.Unlock()
	if unhealthyBefore != 3 {
		close(statusRelease)
		t.Fatalf("precondition consecutiveUnhealthy = %d, want 3", unhealthyBefore)
	}

	// Unblock the older gen-1 Snapshot; it must NOT reset gen-3's failure count.
	close(statusRelease)
	if staleErr := <-staleSnapDone; staleErr != nil {
		t.Logf("stale Snapshot returned %v", staleErr)
	}

	b.mu.Lock()
	unhealthyAfter := b.consecutiveUnhealthy
	b.mu.Unlock()
	if unhealthyAfter != 3 {
		t.Fatalf("stale pre-restart Snapshot reset new generation consecutiveUnhealthy from 3 to %d", unhealthyAfter)
	}
}

func TestOMLXCallerCancelledSnapshotsNeverCountTowardFailureThreshold(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	b := startFakeManagedOMLXBackendEnv(t, map[string]string{
		"GORACE": "atexit_sleep_ms=0",
	})
	initSnap, _, err := b.Snapshot(ctx, time.Now())
	if err != nil || len(initSnap.Models) != 1 {
		t.Fatalf("initial snapshot: err=%v", err)
	}
	gen0, exited0 := b.ProcessGenerationAndExited()

	// 1) Already-cancelled caller context.
	c1, cancel1 := context.WithCancel(ctx)
	cancel1()
	if _, _, err := b.Snapshot(c1, time.Now()); !errors.Is(err, context.Canceled) {
		t.Fatalf("already-cancelled Snapshot err = %v, want context.Canceled", err)
	}

	// 2 & 3) Caller contexts cancelled deterministically mid-/health probe.
	origTelemetryClient := b.telemetry.client
	origTransport := origTelemetryClient.Transport
	if origTransport == nil {
		origTransport = http.DefaultTransport
	}
	var cancelHealthGate atomic.Bool
	cancelHealthGate.Store(true)
	b.telemetry.client = &http.Client{
		Timeout: origTelemetryClient.Timeout,
		Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
			if cancelHealthGate.Load() && r.URL.Path == "/health" {
				<-r.Context().Done()
				return nil, r.Context().Err()
			}
			return origTransport.RoundTrip(r)
		}),
	}
	for range 2 {
		reqCtx, reqCancel := context.WithCancel(ctx)
		go func() {
			time.Sleep(15 * time.Millisecond)
			reqCancel()
		}()
		if _, _, err := b.Snapshot(reqCtx, time.Now()); !errors.Is(err, context.Canceled) {
			reqCancel()
			t.Fatalf("mid-health cancelled Snapshot err = %v, want context.Canceled", err)
		}
		reqCancel()
	}
	cancelHealthGate.Store(false)
	b.telemetry.client = origTelemetryClient

	b.mu.Lock()
	unhealthyAfterCancels := b.consecutiveUnhealthy
	b.mu.Unlock()
	if unhealthyAfterCancels != 0 {
		t.Fatalf("3 caller-cancelled snapshots incremented consecutiveUnhealthy to %d, want 0", unhealthyAfterCancels)
	}

	// A single transient 503 after 3 cancelled snapshots must only reach count=1
	// and MUST NOT produce a crash snapshot or kill the healthy managed process.
	fakeOMLXControl(t, b, "/__control__/health?state=503")
	crashSnap, _, snapErr := b.Snapshot(ctx, time.Now())
	if snapErr == nil || crashSnap.Available {
		t.Fatalf("single transient 503 after cancelled snapshots emitted crash snapshot: avail=%v err=%v", crashSnap.Available, snapErr)
	}
	b.mu.Lock()
	unhealthyAfterOne503 := b.consecutiveUnhealthy
	b.mu.Unlock()
	if unhealthyAfterOne503 != 1 {
		t.Fatalf("consecutiveUnhealthy after 1 transient 503 = %d, want 1", unhealthyAfterOne503)
	}

	fakeOMLXControl(t, b, "/__control__/health?state=ok")
	if err := b.ensureManagedProcessForLoad(ctx); err != nil {
		t.Fatalf("ensureManagedProcessForLoad after transient 503: %v", err)
	}
	genAfter, _ := b.ProcessGenerationAndExited()
	b.mu.Lock()
	recoveryGen := b.recoveryStopGen
	b.mu.Unlock()
	if genAfter != gen0 || exitedClosed(exited0) || recoveryGen != 0 {
		t.Fatalf("healthy managed process restarted unnecessarily: gen %d->%d exited=%v recoveryGen=%d", gen0, genAfter, exitedClosed(exited0), recoveryGen)
	}

	// Confirm an internal telemetry probe timeout (where caller ctx is still
	// active) DOES still increment consecutiveUnhealthy.
	baseTransport := b.telemetry.client.Transport
	if baseTransport == nil {
		baseTransport = http.DefaultTransport
	}
	b.telemetry.timeout = 40 * time.Millisecond
	b.telemetry.client = &http.Client{
		Timeout: 40 * time.Millisecond,
		Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == "/health" {
				<-r.Context().Done()
				return nil, r.Context().Err()
			}
			return baseTransport.RoundTrip(r)
		}),
	}
	if _, _, err := b.Snapshot(ctx, time.Now()); err == nil {
		t.Fatal("expected internal probe timeout Snapshot to return error")
	}
	b.mu.Lock()
	unhealthyAfterInternalTimeout := b.consecutiveUnhealthy
	b.mu.Unlock()
	if unhealthyAfterInternalTimeout != 1 {
		t.Fatalf("internal probe timeout consecutiveUnhealthy = %d, want 1", unhealthyAfterInternalTimeout)
	}
}

func TestOMLXPollManagedReadyNonCooperativeTransportReturnsAtReadyTimeout(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	b := startFakeManagedOMLXBackendEnv(t, map[string]string{
		"GORACE": "atexit_sleep_ms=0",
	})

	var healthCalls atomic.Int32
	lateFinished := make(chan struct{})
	baseTransport := b.telemetry.client.Transport
	if baseTransport == nil {
		baseTransport = http.DefaultTransport
	}
	b.telemetry.client = &http.Client{
		Timeout: 2 * time.Second,
		Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == "/health" {
				callNum := healthCalls.Add(1)
				// Intentionally ignore r.Context().Done() to emulate a custom
				// RoundTripper blocking well past ReadyTimeout.
				time.Sleep(350 * time.Millisecond)
				if callNum == 1 {
					close(lateFinished)
				}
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
	start := time.Now()
	err := b.pollManagedReady(ctx)
	elapsed := time.Since(start)
	b.restartMu.Unlock()

	if err == nil {
		t.Fatalf("pollManagedReady succeeded despite non-cooperative 350ms transport past ReadyTimeout=60ms")
	}
	if elapsed < 50*time.Millisecond || elapsed > 180*time.Millisecond {
		t.Fatalf("pollManagedReady elapsed = %v, want prompt return near 60ms ReadyTimeout (must not wait 350ms)", elapsed)
	}
	if calls := healthCalls.Load(); calls != 1 {
		t.Fatalf("healthCalls = %d, want 1 (single in-flight probe, no per-tick goroutine storm)", calls)
	}

	// Ensure the late non-cooperative goroutine finishes cleanly without leaking.
	select {
	case <-lateFinished:
	case <-time.After(2 * time.Second):
		t.Fatal("late non-cooperative transport goroutine did not exit")
	}
}

func TestOMLXStaleUnloadProbeRejectsMissingOrReplacedToken(t *testing.T) {
	t.Run("seq_1_to_2_to_absent_preserves_loaded", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_HOLD_LOAD": "2",
			"GORACE":                     "atexit_sleep_ms=0",
		})
		b.mu.Lock()
		b.cfg.AsyncLoadTimeout = 120 * time.Millisecond
		b.loadPollInterval = 15 * time.Millisecond
		b.mu.Unlock()

		initSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(initSnap.Models) != 1 {
			t.Fatalf("initial snapshot: err=%v", err)
		}
		modelID := initSnap.Models[0].ID
		gen, _ := b.ProcessGenerationAndExited()

		// Record seq 1 unconfirmed timeout marker.
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("initial unload: %v", err)
		}
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			t.Fatalf("first LoadModel = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		waitForZeroAsyncLoadTrackers(t)

		// Commit load 1 so Unload 1's probe observes loaded=true, then hold its
		// status response before reconcileUnconfirmedAsyncTimeout re-locks b.mu.
		fakeOMLXControl(t, b, "/__control__/release-load")
		probeEntered := make(chan struct{})
		probeRelease := make(chan struct{})
		var holdNextStatus atomic.Bool
		holdNextStatus.Store(true)
		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				resp, rtErr := baseTransport.RoundTrip(r)
				if rtErr == nil && r.URL.Path == "/v1/models/status" && holdNextStatus.CompareAndSwap(true, false) {
					close(probeEntered)
					select {
					case <-probeRelease:
					case <-r.Context().Done():
						_ = resp.Body.Close()
						return nil, r.Context().Err()
					}
				}
				return resp, rtErr
			}),
		}

		staleUnloadErrCh := make(chan error, 1)
		go func() { staleUnloadErrCh <- b.UnloadModel(ctx, modelID) }()
		select {
		case <-probeEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("stale UnloadModel probe never entered /v1/models/status")
		}

		// Transition marker seq 1 -> 2 -> absent while a new load commits to
		// loaded on the same generation. Clear seq 1 via Snapshot so Unload 2
		// proceeds without bypassing Unload 1's single-flight poll slot.
		if _, _, err := b.Snapshot(ctx, time.Now()); err != nil {
			close(probeRelease)
			t.Fatalf("Snapshot clearing seq 1: %v", err)
		}
		if err := b.UnloadModel(ctx, modelID); err != nil {
			close(probeRelease)
			t.Fatalf("second UnloadModel clearing seq 1: %v", err)
		}
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			close(probeRelease)
			t.Fatalf("second LoadModel recording seq 2 = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		waitForZeroAsyncLoadTrackers(t)
		fakeOMLXControl(t, b, "/__control__/release-load")
		if snapAfterCommit, _, err := b.Snapshot(ctx, time.Now()); err != nil {
			close(probeRelease)
			t.Fatalf("Snapshot clearing seq 2: %v", err)
		} else if row := modelState(snapAfterCommit, modelID); row == nil || row.State != "loaded" {
			close(probeRelease)
			t.Fatalf("state before releasing stale unload = %+v, want loaded", row)
		}
		if b.hasUnconfirmedAsyncLoadTimeout(modelID, gen) {
			close(probeRelease)
			t.Fatal("expected marker to be absent after seq 2 commit and Snapshot")
		}

		unloadsBefore := fakeOMLXUnloadPosts(t, b)
		close(probeRelease)
		if err := <-staleUnloadErrCh; !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("stale UnloadModel err = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if unloadsAfter := fakeOMLXUnloadPosts(t, b); unloadsAfter != unloadsBefore {
			t.Fatalf("stale UnloadModel sent /unload after marker vanished (unloads %d -> %d)", unloadsBefore, unloadsAfter)
		}
		finalSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil {
			t.Fatalf("final Snapshot: %v", err)
		}
		if row := modelState(finalSnap, modelID); row == nil || row.State != "loaded" {
			t.Fatalf("stale UnloadModel flipped newly committed model from loaded to %+v", row)
		}
	})

	t.Run("captured_zero_rejects_marker_created_and_cleared_during_unload", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()

		unloadEntered := make(chan struct{})
		unloadRelease := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/unload"):
				close(unloadEntered)
				<-unloadRelease
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{}`))
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())

		const modelID = "fake/ZeroSeq"
		gen, _ := b.ProcessGenerationAndExited()
		unloadErrCh := make(chan error, 1)
		go func() { unloadErrCh <- b.UnloadModel(ctx, modelID) }()

		select {
		case <-unloadEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("UnloadModel never entered /unload")
		}

		// Record and clear an unconfirmed marker (0 -> 1 -> absent) while the
		// unload HTTP POST is in flight.
		b.mu.Lock()
		b.recordUnconfirmedAsyncTimeoutLocked(modelID, gen, nil)
		delete(b.unconfirmedAsyncTimeouts, omlxAsyncModelKey(modelID))
		b.mu.Unlock()

		close(unloadRelease)
		if err := <-unloadErrCh; !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("UnloadModel err = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
	})
}

func TestOMLXExternalStopBeforeAsyncTimeoutRecordsUnconfirmedMarker(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	var (
		committed   atomic.Bool
		statusPolls atomic.Int32
		unloadPosts atomic.Int32
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/load"):
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{}`))
		case strings.HasSuffix(r.URL.Path, "/unload"):
			unloadPosts.Add(1)
			committed.Store(false)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		case r.URL.Path == "/v1/models/status":
			statusPolls.Add(1)
			_, _ = fmt.Fprintf(w, `{"models":[{"id":"fake/ExternalPreTimeout","loaded":%t,"is_loading":false}]}`, committed.Load())
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// External (unmanaged) backend with long AsyncLoadTimeout so Stop() runs
	// well before the tracker timeout expires.
	b, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
		AsyncLoadTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	defer b.Close(context.Background())
	b.mu.Lock()
	b.loadPollInterval = 15 * time.Millisecond
	b.mu.Unlock()

	const modelID = "fake/ExternalPreTimeout"
	loadErrCh := make(chan error, 1)
	go func() { loadErrCh <- b.LoadModel(ctx, modelID) }()

	waitFor(t, "external async load active before Stop", func() bool {
		return b.PendingAsyncLoad(modelID) && statusPolls.Load() >= 1
	})

	if err := b.Stop(ctx); err != nil {
		t.Fatalf("external Stop: %v", err)
	}
	select {
	case err := <-loadErrCh:
		if !errors.Is(err, errOMLXGenerationChanged) {
			t.Fatalf("LoadModel err after external Stop = %v, want errOMLXGenerationChanged", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("LoadModel did not wake promptly on external Stop")
	}
	waitForZeroAsyncLoadTrackers(t)
	if b.PendingAsyncLoad(modelID) {
		t.Fatal("PendingAsyncLoad remained true after external Stop")
	}
	if !b.hasUnconfirmedAsyncLoadTimeout(modelID, 0) {
		t.Fatal("external Stop before HTTP 202 timeout dropped in-flight load without recording unconfirmed marker")
	}

	// UnloadModel and duplicate LoadModel must refuse while the external queued
	// load has not yet reached a confirmed terminal state.
	if err := b.UnloadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
		t.Fatalf("post-Stop UnloadModel while queued = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
	}
	if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
		t.Fatalf("post-Stop LoadModel while queued = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
	}
	if got := unloadPosts.Load(); got != 0 {
		t.Fatalf("unloadPosts = %d, want 0 while external queued load is unconfirmed", got)
	}

	// Once the queued external load commits, UnloadModel clears the marker and
	// unloads cleanly.
	committed.Store(true)
	if err := b.UnloadModel(ctx, modelID); err != nil {
		t.Fatalf("UnloadModel after external commit = %v, want nil", err)
	}
	if got := unloadPosts.Load(); got != 1 {
		t.Fatalf("unloadPosts = %d, want 1", got)
	}
	if b.hasUnconfirmedAsyncLoadTimeout(modelID, 0) {
		t.Fatal("external unconfirmed marker remained set after confirmed unload")
	}
}

func TestOMLXLost202ResponseFollowedByCommitDrainsWhenRowHidden(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	b := startFakeManagedOMLXBackendEnv(t, map[string]string{
		"LINGER_FAKE_OMLX_HOLD_LOAD": "2",
		"GORACE":                     "atexit_sleep_ms=0",
	})
	b.mu.Lock()
	b.loadPollInterval = 15 * time.Millisecond
	b.mu.Unlock()

	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{b},
		ActionTimeout:     5 * time.Second,
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)

	snap := lib.Refresh(ctx)
	if !snap.Available || len(snap.Models) != 1 {
		t.Fatalf("initial refresh: %+v", snap)
	}
	modelID := snap.Models[0].ID
	if err := b.UnloadModel(ctx, modelID); err != nil {
		t.Fatalf("initial unload: %v", err)
	}

	// Deliver the POST /load to the server so it accepts HTTP 202 and queues
	// the load, then drop the HTTP 202 response on the client side so
	// LoadModel returns an error (confirmed=false).
	var dropFirstLoadResp atomic.Bool
	dropFirstLoadResp.Store(true)
	baseLoadTransport := b.loadClient.Transport
	if baseLoadTransport == nil {
		baseLoadTransport = http.DefaultTransport
	}
	b.loadClient = &http.Client{
		Timeout: b.loadClient.Timeout,
		Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
			resp, rtErr := baseLoadTransport.RoundTrip(r)
			if rtErr == nil && strings.HasSuffix(r.URL.Path, "/load") && dropFirstLoadResp.CompareAndSwap(true, false) {
				_, _ = io.Copy(io.Discard, resp.Body)
				_ = resp.Body.Close()
				return nil, io.ErrUnexpectedEOF
			}
			return resp, rtErr
		}),
	}

	slot := &asyncLoadBindingSlot{}
	loadErr := b.LoadModel(context.WithValue(ctx, asyncBindingCtxKey{}, slot), modelID)
	if loadErr == nil {
		t.Fatal("LoadModel succeeded despite dropped HTTP 202 response")
	}
	if slot.gen == 0 || slot.done == nil {
		t.Fatalf("missing binding slot after dispatched load response loss: %+v", slot)
	}
	if !b.PendingAsyncLoad(modelID) {
		t.Fatal("backend released async load ownership after post-dispatch response loss")
	}

	// Server commits the queued load; the tracker settles final loaded state
	// even though the first LoadModel call already published an error.
	fakeOMLXControl(t, b, "/__control__/release-load")
	select {
	case <-slot.done:
	case <-time.After(5 * time.Second):
		t.Fatal("async load tracker did not settle after server commit")
	}
	if !b.confirmedAsyncLoadLoaded(modelID, slot.gen, slot.done) {
		t.Fatal("confirmedAsyncLoadLoaded = false after tracker observed commit following lost HTTP 202 response")
	}

	// Hide /v1/models/status through all 30 drain reconciliation polls while
	// keeping the model loaded on the backend.
	var hideStatus atomic.Bool
	hideStatus.Store(true)
	baseClientTransport := b.client.Transport
	if baseClientTransport == nil {
		baseClientTransport = http.DefaultTransport
	}
	b.client = &http.Client{
		Timeout: b.client.Timeout,
		Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
			if hideStatus.Load() && r.URL.Path == "/v1/models/status" {
				return &http.Response{
					Request:    r,
					StatusCode: http.StatusOK,
					Body:       io.NopCloser(bytes.NewBufferString(`{"models":[]}`)),
				}, nil
			}
			return baseClientTransport.RoundTrip(r)
		}),
	}

	lib.mu.Lock()
	res, ok := lib.tryAcquireLoadReservationLocked(modelID, "auto_restart")
	lib.mu.Unlock()
	if !ok {
		t.Fatal("failed to acquire load reservation")
	}
	defer lib.releaseLoadReservation(res)

	unloadsBefore := fakeOMLXUnloadPosts(t, b)
	// Pass confirmedLoad=false to mirror LoadModel returning an error on the
	// lost HTTP 202 response: drainFencedBackendLoad must still execute a
	// same-generation corrective unload after seeing final tracker settlement.
	lib.drainFencedBackendLoad(b, modelID, res, slot.gen, slot.exited, slot.done, false)

	hideStatus.Store(false)
	unloadsAfter := fakeOMLXUnloadPosts(t, b)
	if unloadsAfter <= unloadsBefore {
		t.Fatalf("drainFencedBackendLoad skipped corrective unload after lost-202 commit (unloads %d -> %d)", unloadsBefore, unloadsAfter)
	}
	afterSnap, _, err := b.Snapshot(ctx, time.Now())
	if err != nil {
		t.Fatalf("post-drain Snapshot: %v", err)
	}
	if row := modelState(afterSnap, modelID); row == nil || row.State != "idle" {
		t.Fatalf("final state after drain = %+v, want idle", row)
	}
}

func TestOMLXUncooperativeHealthTransportCapsBlockedProbesAtOne(t *testing.T) {
	t.Parallel()

	t.Run("six_serial_pollManagedReady_waits", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"GORACE": "atexit_sleep_ms=0",
		})

		var (
			totalProbes  atomic.Int32
			activeProbes atomic.Int32
			maxActive    atomic.Int32
			blockHealth  atomic.Bool
		)
		blockHealth.Store(true)
		releaseHealth := make(chan struct{})
		baseTransport := b.telemetry.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.telemetry.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/health" && blockHealth.Load() {
					totalProbes.Add(1)
					cur := activeProbes.Add(1)
					for {
						prev := maxActive.Load()
						if cur <= prev || maxActive.CompareAndSwap(prev, cur) {
							break
						}
					}
					defer activeProbes.Add(-1)
					// Deliberately ignore r.Context().Done() to emulate an
					// uncooperative custom RoundTripper.
					<-releaseHealth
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

		for i := range 6 {
			b.restartMu.Lock()
			start := time.Now()
			err := b.pollManagedReady(ctx)
			elapsed := time.Since(start)
			b.restartMu.Unlock()
			if err == nil {
				close(releaseHealth)
				t.Fatalf("serial pollManagedReady #%d unexpectedly succeeded", i+1)
			}
			if elapsed > 220*time.Millisecond {
				close(releaseHealth)
				t.Fatalf("serial pollManagedReady #%d took %v, want prompt return near 60ms", i+1, elapsed)
			}
		}

		if got := totalProbes.Load(); got != 1 {
			close(releaseHealth)
			t.Fatalf("totalProbes across 6 serial waits = %d, want 1", got)
		}
		if got := maxActive.Load(); got != 1 {
			close(releaseHealth)
			t.Fatalf("maxActive blocked probes = %d, want 1", got)
		}

		blockHealth.Store(false)
		close(releaseHealth)
		waitFor(t, "single blocked probe exited", func() bool {
			return activeProbes.Load() == 0
		})

		// Once the single blocked probe finishes, subsequent readiness succeeds.
		b.restartMu.Lock()
		err := b.pollManagedReady(ctx)
		b.restartMu.Unlock()
		if err != nil {
			t.Fatalf("pollManagedReady after unblocking transport = %v, want nil", err)
		}
	})

	t.Run("twelve_cancelled_loads_and_close", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"GORACE": "atexit_sleep_ms=0",
		})
		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 1 {
			t.Fatalf("initial snapshot: err=%v", err)
		}
		modelID := snap.Models[0].ID

		var (
			totalProbes  atomic.Int32
			activeProbes atomic.Int32
		)
		releaseHealth := make(chan struct{})
		b.telemetry.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/health" {
					totalProbes.Add(1)
					activeProbes.Add(1)
					defer activeProbes.Add(-1)
					// Ignore r.Context().Done() to verify single-flight cap.
					<-releaseHealth
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusOK,
						Body:       io.NopCloser(bytes.NewBufferString(`{"status":"ok"}`)),
					}, nil
				}
				return &http.Response{
					Request:    r,
					StatusCode: http.StatusOK,
					Body:       io.NopCloser(bytes.NewBufferString(`{}`)),
				}, nil
			}),
		}

		b.mu.Lock()
		b.cfg.ReadyTimeout = 500 * time.Millisecond
		b.readyPollInterval = 10 * time.Millisecond
		b.mu.Unlock()

		for i := range 12 {
			reqCtx, reqCancel := context.WithTimeout(ctx, 25*time.Millisecond)
			loadErr := b.LoadModel(reqCtx, modelID)
			reqCancel()
			if !errors.Is(loadErr, context.DeadlineExceeded) && !errors.Is(loadErr, context.Canceled) {
				close(releaseHealth)
				t.Fatalf("cancelled LoadModel #%d err = %v, want context cancellation", i+1, loadErr)
			}
		}

		if err := b.Close(context.Background()); err != nil {
			close(releaseHealth)
			t.Fatalf("Close: %v", err)
		}

		if got := totalProbes.Load(); got != 1 {
			close(releaseHealth)
			t.Fatalf("totalProbes after 12 cancelled loads + Close = %d, want 1", got)
		}
		if got := activeProbes.Load(); got > 1 {
			close(releaseHealth)
			t.Fatalf("activeProbes after Close = %d, want <= 1", got)
		}

		close(releaseHealth)
		waitFor(t, "single blocked probe exited after Close", func() bool {
			return activeProbes.Load() == 0
		})
	})
}

func TestOMLXAsyncLoadTrackerExpiresPromptlyOnUncooperativeTransport(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/load"):
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{}`))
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

	var pollCalls atomic.Int32
	transportFinished := make(chan struct{})
	b.client = &http.Client{
		Timeout: 5 * time.Second,
		Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == "/v1/models/status" {
				callNum := pollCalls.Add(1)
				// Intentionally ignore r.Context().Done() for 350ms (well past
				// the 60ms AsyncLoadTimeout).
				time.Sleep(350 * time.Millisecond)
				if callNum == 1 {
					close(transportFinished)
				}
				return &http.Response{
					Request:    r,
					StatusCode: http.StatusOK,
					Body:       io.NopCloser(bytes.NewBufferString(`{"models":[{"id":"fake/HungPoll","loaded":false,"is_loading":true}]}`)),
				}, nil
			}
			return &http.Response{
				Request:    r,
				StatusCode: http.StatusNotFound,
				Body:       http.NoBody,
			}, nil
		}),
	}

	const modelID = "fake/HungPoll"
	start := time.Now()
	loadErr := b.LoadModel(ctx, modelID)
	elapsed := time.Since(start)

	if !errors.Is(loadErr, ErrOMLXAsyncLoadTimeout) {
		t.Fatalf("LoadModel err = %v, want ErrOMLXAsyncLoadTimeout", loadErr)
	}
	if !errors.Is(loadErr, context.DeadlineExceeded) {
		t.Fatalf("LoadModel err = %v, want wrapped context.DeadlineExceeded", loadErr)
	}
	if elapsed < 50*time.Millisecond || elapsed > 180*time.Millisecond {
		t.Fatalf("LoadModel elapsed = %v, want prompt expiration near 60ms AsyncLoadTimeout (not 350ms)", elapsed)
	}
	if b.PendingAsyncLoad(modelID) {
		t.Fatal("PendingAsyncLoad remained true past 60ms AsyncLoadTimeout")
	}
	gen, _ := b.ProcessGenerationAndExited()
	if !b.hasUnconfirmedAsyncLoadTimeout(modelID, gen) {
		t.Fatal("unconfirmed timeout marker missing immediately after 60ms AsyncLoadTimeout")
	}
	if got := pollCalls.Load(); got != 1 {
		t.Fatalf("pollCalls = %d, want 1 single-flight poll", got)
	}
	waitForZeroAsyncLoadTrackers(t)

	// Wait for the single uncooperative poll goroutine to finish cleanly.
	select {
	case <-transportFinished:
	case <-time.After(2 * time.Second):
		t.Fatal("single uncooperative poll goroutine did not exit")
	}
}

func TestOMLXDrainFencedBackendLoadStaysStrictlyWithinTotalDeadline(t *testing.T) {
	t.Parallel()

	t.Run("default_10s_reserves_2s_cleanup_inside_total_budget", func(t *testing.T) {
		t.Parallel()
		if defaultDrainReconcileTimeout != 10*time.Second {
			t.Fatalf("defaultDrainReconcileTimeout = %v, want 10s", defaultDrainReconcileTimeout)
		}
		if got := drainCleanupReserveFor(defaultDrainReconcileTimeout); got != 2*time.Second {
			t.Fatalf("drainCleanupReserveFor(10s) = %v, want 2s", got)
		}
	})

	t.Run("poll_saturation_plus_hung_unload_bounded_by_total_deadline", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"GORACE": "atexit_sleep_ms=0",
		})
		record := &recorder{}
		lib := New(Options{
			Backends:          []LocalModelBackend{b},
			ActionTimeout:     5 * time.Second,
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			Publish:           record.publish,
			RuntimeChanged:    record.runtimeChanged,
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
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
		if err := b.LoadModel(context.WithValue(ctx, asyncBindingCtxKey{}, slot), modelID); err != nil {
			t.Fatalf("confirmed LoadModel: %v", err)
		}

		// Hang both /v1/models/status and /unload until ctx.Done() to verify
		// polling stops with cleanup reserve remaining AND corrective unload
		// never extends past totalTimeout.
		var (
			unloadAttempted atomic.Bool
			intercept       atomic.Bool
		)
		intercept.Store(true)
		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.client = &http.Client{
			Timeout: 10 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if intercept.Load() {
					if r.URL.Path == "/v1/models/status" {
						<-r.Context().Done()
						return nil, r.Context().Err()
					}
					if strings.HasSuffix(r.URL.Path, "/unload") {
						unloadAttempted.Store(true)
						<-r.Context().Done()
						return nil, r.Context().Err()
					}
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		lib.mu.Lock()
		res, ok := lib.tryAcquireLoadReservationLocked(modelID, "auto_restart")
		lib.mu.Unlock()
		if !ok {
			t.Fatal("failed to acquire load reservation")
		}
		defer lib.releaseLoadReservation(res)

		const totalTimeout = 480 * time.Millisecond
		start := time.Now()
		lib.drainFencedBackendLoadWithin(b, modelID, res, slot.gen, slot.exited, slot.done, totalTimeout, true)
		elapsed := time.Since(start)
		intercept.Store(false)

		if !unloadAttempted.Load() {
			t.Fatal("corrective unload never attempted inside reserved cleanup window")
		}
		if elapsed > totalTimeout+250*time.Millisecond {
			t.Fatalf("drainFencedBackendLoadWithin elapsed = %v, exceeded totalTimeout=%v (cleanup must fit inside deadline)", elapsed, totalTimeout)
		}
	})

	t.Run("poll_saturation_completes_fast_corrective_unload_within_deadline", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"GORACE": "atexit_sleep_ms=0",
		})
		record := &recorder{}
		lib := New(Options{
			Backends:          []LocalModelBackend{b},
			ActionTimeout:     5 * time.Second,
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			Publish:           record.publish,
			RuntimeChanged:    record.runtimeChanged,
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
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
		if err := b.LoadModel(context.WithValue(ctx, asyncBindingCtxKey{}, slot), modelID); err != nil {
			t.Fatalf("confirmed LoadModel: %v", err)
		}

		var hangStatus atomic.Bool
		hangStatus.Store(true)
		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.client = &http.Client{
			Timeout: 10 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if hangStatus.Load() && r.URL.Path == "/v1/models/status" {
					<-r.Context().Done()
					return nil, r.Context().Err()
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		lib.mu.Lock()
		res, ok := lib.tryAcquireLoadReservationLocked(modelID, "auto_restart")
		lib.mu.Unlock()
		if !ok {
			t.Fatal("failed to acquire load reservation")
		}
		defer lib.releaseLoadReservation(res)

		const totalTimeout = 480 * time.Millisecond
		start := time.Now()
		lib.drainFencedBackendLoadWithin(b, modelID, res, slot.gen, slot.exited, slot.done, totalTimeout, true)
		elapsed := time.Since(start)
		hangStatus.Store(false)

		if elapsed > totalTimeout+200*time.Millisecond {
			t.Fatalf("drainFencedBackendLoadWithin elapsed = %v, want within totalTimeout=%v", elapsed, totalTimeout)
		}
		afterSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil {
			t.Fatalf("post-drain Snapshot: %v", err)
		}
		if row := modelState(afterSnap, modelID); row == nil || row.State != "idle" {
			t.Fatalf("model state after reserved corrective unload = %+v, want idle", row)
		}
	})
}

func TestOMLXDelayedCancelUnloadFencesMarkerAndRetry(t *testing.T) {
	for _, legacyMode := range []string{"failed", "committed"} {
		t.Run("delayed_server_"+legacyMode+"_legacy_row", func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()

			var (
				mu            sync.Mutex
				loaded        bool
				loadPosts     int
				unloadPosts   int
				legacyState   = "empty"
				unloadEntered = make(chan struct{})
				unloadRelease = make(chan struct{})
			)
			markUnloadEntered := sync.OnceFunc(func() { close(unloadEntered) })
			releaseUnload := sync.OnceFunc(func() { close(unloadRelease) })

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.URL.Path == "/health":
					_, _ = fmt.Fprint(w, `{"status":"ok"}`)
				case r.URL.Path == "/admin/api/activity":
					_, _ = fmt.Fprint(w, `{"active_requests":0}`)
				case strings.HasSuffix(r.URL.Path, "/load"):
					if strings.Contains(r.URL.Path, "Sibling") {
						w.WriteHeader(http.StatusOK)
						_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
						return
					}
					mu.Lock()
					loadPosts++
					n := loadPosts
					if n > 1 {
						loaded = true
					}
					mu.Unlock()
					if n == 1 {
						w.WriteHeader(http.StatusAccepted)
						_, _ = fmt.Fprint(w, `{}`)
						return
					}
					w.WriteHeader(http.StatusOK)
					_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
				case strings.HasSuffix(r.URL.Path, "/unload"):
					// Intentionally ignore r.Context().Done() to emulate a delayed
					// server finishing the unload after AsyncLoadTimeout expired.
					markUnloadEntered()
					<-unloadRelease
					mu.Lock()
					unloadPosts++
					loaded = false
					mu.Unlock()
					w.WriteHeader(http.StatusOK)
					_, _ = fmt.Fprint(w, `{}`)
				case r.URL.Path == "/v1/models/status", r.URL.Path == "/admin/api/models":
					w.WriteHeader(http.StatusNotFound)
				case r.URL.Path == "/v1/models":
					mu.Lock()
					mode := legacyState
					mu.Unlock()
					switch mode {
					case "failed":
						_, _ = fmt.Fprint(w, `{"data":[{"id":"fake/DelayedCancel","status":"failed"}]}`)
					case "committed":
						_, _ = fmt.Fprint(w, `{"data":[{"id":"fake/DelayedCancel","loaded":true,"is_loading":false}]}`)
					default:
						_, _ = fmt.Fprint(w, `{"data":[]}`)
					}
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()
			defer releaseUnload()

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
			b.loadPollInterval = 10 * time.Millisecond
			b.mu.Unlock()

			const modelID = "fake/DelayedCancel"
			if err := b.LoadModel(ctx, modelID); !errors.Is(err, errOMLXStatusUnsupported) {
				t.Fatalf("initial LoadModel = %v, want errOMLXStatusUnsupported", err)
			}
			select {
			case <-unloadEntered:
			case <-time.After(3 * time.Second):
				t.Fatal("delayed cancel-unload POST never reached server")
			}
			waitFor(t, "tracker expired after AsyncLoadTimeout", func() bool {
				return !b.PendingAsyncLoad(modelID)
			})
			waitForZeroAsyncLoadTrackers(t)
			gen, _ := b.ProcessGenerationAndExited()
			if !b.hasUnconfirmedAsyncLoadTimeout(modelID, gen) {
				t.Fatal("expected unconfirmed marker after tracker timeout")
			}

			// Flip legacy listing to failed or committed while the earlier
			// cancel-unload POST is still delayed on the server: neither Snapshot
			// nor a retry LoadModel may clear the marker or report loaded=true.
			mu.Lock()
			legacyState = legacyMode
			mu.Unlock()

			if _, _, err := b.Snapshot(ctx, time.Now()); err != nil {
				t.Fatalf("Snapshot while cancel-unload delayed: %v", err)
			}
			if !b.hasUnconfirmedAsyncLoadTimeout(modelID, gen) {
				t.Fatal("Snapshot cleared unconfirmed marker while cancel-unload POST was still in flight")
			}
			if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
				t.Fatalf("retry LoadModel while cancel-unload delayed = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
			}
			if !b.hasUnconfirmedAsyncLoadTimeout(modelID, gen) {
				t.Fatal("retry LoadModel cleared unconfirmed marker while cancel-unload POST was still in flight")
			}
			if err := b.LoadModel(ctx, "fake/Sibling"); err != nil {
				t.Fatalf("sibling LoadModel blocked by unrelated cancel-unload: %v", err)
			}

			// Let the delayed cancel-unload POST finish on the server.
			releaseUnload()
			waitFor(t, "delayed cancel-unload settled", func() bool {
				b.mu.Lock()
				defer b.mu.Unlock()
				return !b.hasPendingCancelUnloadLocked(modelID, modelID, gen)
			})

			// Once the delayed unload has landed, confirm terminal failure on the
			// server and verify a fresh retry loads cleanly and stays loaded.
			mu.Lock()
			legacyState = "failed"
			mu.Unlock()
			if err := b.LoadModel(ctx, modelID); err != nil {
				t.Fatalf("post-settle retry LoadModel = %v, want nil", err)
			}
			time.Sleep(40 * time.Millisecond)
			mu.Lock()
			finalLoaded := loaded
			gotLoadPosts := loadPosts
			gotUnloadPosts := unloadPosts
			mu.Unlock()
			if !finalLoaded || gotLoadPosts != 2 || gotUnloadPosts != 1 {
				t.Fatalf("after post-settle retry: finalLoaded=%v loadPosts=%d unloadPosts=%d, want true, 2, 1", finalLoaded, gotLoadPosts, gotUnloadPosts)
			}
		})
	}

	t.Run("delayed_server_client_timeout_keeps_fence_after_lost_unload_response", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		var (
			mu            sync.Mutex
			loaded        bool
			loadPosts     int
			legacyState   = "empty"
			unloadEntered = make(chan struct{})
			unloadRelease = make(chan struct{})
		)
		markUnloadEntered := sync.OnceFunc(func() { close(unloadEntered) })
		releaseUnload := sync.OnceFunc(func() { close(unloadRelease) })

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/load"):
				mu.Lock()
				loadPosts++
				n := loadPosts
				if n > 1 {
					loaded = true
				}
				mu.Unlock()
				if n == 1 {
					w.WriteHeader(http.StatusAccepted)
					return
				}
				w.WriteHeader(http.StatusOK)
			case strings.HasSuffix(r.URL.Path, "/unload"):
				markUnloadEntered()
				<-unloadRelease
				mu.Lock()
				loaded = false
				mu.Unlock()
				w.WriteHeader(http.StatusOK)
			case r.URL.Path == "/v1/models/status", r.URL.Path == "/admin/api/models":
				w.WriteHeader(http.StatusNotFound)
			case r.URL.Path == "/v1/models":
				mu.Lock()
				mode := legacyState
				mu.Unlock()
				if mode == "failed" {
					_, _ = fmt.Fprint(w, `{"data":[{"id":"fake/LostUnload","status":"failed"}]}`)
					return
				}
				_, _ = fmt.Fprint(w, `{"data":[]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		defer releaseUnload()

		// RequestTimeout (90ms) expires BEFORE unloadRelease unblocks the server:
		// the unload POST was dispatched, its HTTP response was lost, and the
		// server may still execute it later.
		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			TotalMemoryBytes: 24 << 30,
			RequestTimeout:   90 * time.Millisecond,
			AsyncLoadTimeout: 60 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())
		b.mu.Lock()
		b.loadPollInterval = 10 * time.Millisecond
		b.mu.Unlock()

		const modelID = "fake/LostUnload"
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, errOMLXStatusUnsupported) {
			t.Fatalf("initial LoadModel = %v, want errOMLXStatusUnsupported", err)
		}
		select {
		case <-unloadEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("cancel-unload POST never reached server")
		}
		waitFor(t, "tracker expired", func() bool {
			return !b.PendingAsyncLoad(modelID)
		})
		waitForZeroAsyncLoadTrackers(t)
		// Wait past client RequestTimeout (90ms) so postModelUnloadBounded returns
		// with dispatched=true, err=DeadlineExceeded while server still holds /unload.
		time.Sleep(130 * time.Millisecond)

		mu.Lock()
		legacyState = "failed"
		mu.Unlock()
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("retry after lost cancel-unload response = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		releaseUnload()
		mu.Lock()
		gotLoads := loadPosts
		gotLoaded := loaded
		mu.Unlock()
		if gotLoads != 1 || gotLoaded {
			t.Fatalf("unexpected retry while lost cancel-unload pending: loadPosts=%d loaded=%v", gotLoads, gotLoaded)
		}
	})

	t.Run("non_cooperative_transport_delayed_cancel_unload", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		var (
			mu          sync.Mutex
			loaded      bool
			loadPosts   int
			unloadPosts int
			legacyState = "empty"
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/load"):
				mu.Lock()
				loadPosts++
				n := loadPosts
				if n > 1 {
					loaded = true
				}
				mu.Unlock()
				if n == 1 {
					w.WriteHeader(http.StatusAccepted)
					return
				}
				w.WriteHeader(http.StatusOK)
			case strings.HasSuffix(r.URL.Path, "/unload"):
				mu.Lock()
				unloadPosts++
				loaded = false
				mu.Unlock()
				w.WriteHeader(http.StatusOK)
			case r.URL.Path == "/v1/models/status", r.URL.Path == "/admin/api/models":
				w.WriteHeader(http.StatusNotFound)
			case r.URL.Path == "/v1/models":
				mu.Lock()
				mode := legacyState
				mu.Unlock()
				switch mode {
				case "failed":
					_, _ = fmt.Fprint(w, `{"data":[{"id":"fake/NonCoopUnload","status":"failed"}]}`)
				case "committed":
					_, _ = fmt.Fprint(w, `{"data":[{"id":"fake/NonCoopUnload","loaded":true,"is_loading":false}]}`)
				default:
					_, _ = fmt.Fprint(w, `{"data":[]}`)
				}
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
		b.loadPollInterval = 10 * time.Millisecond
		b.mu.Unlock()

		unloadBlocked := make(chan struct{})
		unloadRelease := make(chan struct{})
		markBlocked := sync.OnceFunc(func() { close(unloadBlocked) })
		releaseTransport := sync.OnceFunc(func() { close(unloadRelease) })
		defer releaseTransport()

		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if strings.HasSuffix(r.URL.Path, "/unload") {
					// Intentionally ignore r.Context().Done() and deliver the unload
					// POST only after releaseTransport fires.
					markBlocked()
					<-unloadRelease
					return roundTripDetachedHTTPRequest(baseTransport, r, 5*time.Second)
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		const modelID = "fake/NonCoopUnload"
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, errOMLXStatusUnsupported) {
			t.Fatalf("initial LoadModel = %v, want errOMLXStatusUnsupported", err)
		}
		select {
		case <-unloadBlocked:
		case <-time.After(3 * time.Second):
			t.Fatal("non-cooperative transport never intercepted cancel-unload POST")
		}
		waitFor(t, "tracker expired while transport held unload", func() bool {
			return !b.PendingAsyncLoad(modelID)
		})
		waitForZeroAsyncLoadTrackers(t)
		gen, _ := b.ProcessGenerationAndExited()

		for _, mode := range []string{"failed", "committed"} {
			mu.Lock()
			legacyState = mode
			mu.Unlock()
			if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
				t.Fatalf("retry under %s legacy row while transport held unload = %v, want ErrOMLXAsyncLoadUnconfirmed", mode, err)
			}
			if !b.hasUnconfirmedAsyncLoadTimeout(modelID, gen) {
				t.Fatalf("marker cleared under %s legacy row while transport held unload", mode)
			}
		}

		releaseTransport()
		waitFor(t, "non-cooperative cancel-unload settled", func() bool {
			b.mu.Lock()
			defer b.mu.Unlock()
			return !b.hasPendingCancelUnloadLocked(modelID, modelID, gen)
		})

		mu.Lock()
		legacyState = "failed"
		mu.Unlock()
		if err := b.LoadModel(ctx, modelID); err != nil {
			t.Fatalf("retry after non-cooperative unload settled = %v, want nil", err)
		}
		mu.Lock()
		finalLoaded := loaded
		gotLoads := loadPosts
		gotUnloads := unloadPosts
		mu.Unlock()
		if !finalLoaded || gotLoads != 2 || gotUnloads != 1 {
			t.Fatalf("post-settle state: finalLoaded=%v loadPosts=%d unloadPosts=%d, want true, 2, 1", finalLoaded, gotLoads, gotUnloads)
		}
	})
}

func TestOMLXExternalStopDuringPreLoadSettingsPutLeavesNoUnconfirmedMarker(t *testing.T) {
	t.Run("stop_during_qwen35_settings_put_allows_idle_retries", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()

		var (
			settingsCalls atomic.Int32
			loadPosts     atomic.Int32
			loaded        atomic.Bool
		)
		settingsEntered := make(chan struct{})
		settingsRelease := make(chan struct{})
		markSettings := sync.OnceFunc(func() { close(settingsEntered) })
		releaseSettings := sync.OnceFunc(func() { close(settingsRelease) })

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/settings"):
				w.WriteHeader(http.StatusOK)
				_, _ = fmt.Fprint(w, `{"qwen35_ane_prefill_enabled":false}`)
			case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
				_, _ = io.Copy(io.Discard, r.Body)
				settingsCalls.Add(1)
				markSettings()
				select {
				case <-r.Context().Done():
					return
				case <-settingsRelease:
				}
				w.WriteHeader(http.StatusOK)
				_, _ = fmt.Fprint(w, `{}`)
			case strings.HasSuffix(r.URL.Path, "/load"):
				loadPosts.Add(1)
				loaded.Store(true)
				w.WriteHeader(http.StatusOK)
				_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
			case strings.HasSuffix(r.URL.Path, "/unload"):
				loaded.Store(false)
				w.WriteHeader(http.StatusOK)
				_, _ = fmt.Fprint(w, `{}`)
			case r.URL.Path == "/v1/models/status":
				_, _ = fmt.Fprintf(w, `{"models":[{"id":"fake/Qwen3.5-9B-MLX-4bit","loaded":%t,"is_loading":false}]}`, loaded.Load())
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		defer releaseSettings()

		// External (unmanaged) backend with darwin/arm64 + Apple M5+ overrides so
		// the Qwen3.5 pre-load settings PUT path runs deterministically on every OS/CPU.
		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:            srv.URL,
			TotalMemoryBytes:   24 << 30,
			HostCPUBrandString: "Apple M5 Max",
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())
		b.mu.Lock()
		b.goosOverride = "darwin"
		b.goarchOverride = "arm64"
		b.mu.Unlock()

		const modelID = "fake/Qwen3.5-9B-MLX-4bit"
		firstErrCh := make(chan error, 1)
		go func() { firstErrCh <- b.LoadModel(ctx, modelID) }()

		select {
		case <-settingsEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("pre-load Qwen3.5 settings PUT never started")
		}
		if got := loadPosts.Load(); got != 0 {
			t.Fatalf("loadPosts before Stop during settings PUT = %d, want 0", got)
		}

		stopStart := time.Now()
		if err := b.Stop(ctx); err != nil {
			t.Fatalf("external Stop: %v", err)
		}
		select {
		case firstErr := <-firstErrCh:
			if !errors.Is(firstErr, errOMLXGenerationChanged) {
				t.Fatalf("first LoadModel err = %v, want errOMLXGenerationChanged", firstErr)
			}
		case <-time.After(time.Second):
			t.Fatal("LoadModel did not abort promptly when external Stop fired during settings PUT")
		}
		if elapsed := time.Since(stopStart); elapsed > 500*time.Millisecond {
			t.Fatalf("Stop during settings PUT took %v to abort LoadModel, want prompt cancellation", elapsed)
		}
		if got := loadPosts.Load(); got != 0 {
			t.Fatalf("loadPosts after Stop during settings PUT = %d, want 0", got)
		}
		if b.hasUnconfirmedAsyncLoadTimeout(modelID, 0) {
			t.Fatal("external Stop during pre-load settings PUT spuriously recorded unconfirmed marker")
		}
		if b.PendingAsyncLoad(modelID) {
			t.Fatal("PendingAsyncLoad remained true after external Stop during settings PUT")
		}
		if got := settingsCalls.Load(); got != 1 {
			t.Fatalf("settingsCalls = %d, want 1", got)
		}

		// Three idle retries must all succeed starting from the very first retry.
		for attempt := 1; attempt <= 3; attempt++ {
			if err := b.LoadModel(ctx, modelID); err != nil {
				t.Fatalf("idle retry #%d LoadModel = %v, want nil", attempt, err)
			}
			if !loaded.Load() {
				t.Fatalf("idle retry #%d did not load model", attempt)
			}
			if err := b.UnloadModel(ctx, modelID); err != nil {
				t.Fatalf("idle retry #%d UnloadModel = %v, want nil", attempt, err)
			}
		}
		if got := loadPosts.Load(); got != 3 {
			t.Fatalf("loadPosts after 3 idle retries = %d, want 3", got)
		}
	})

	t.Run("stop_after_load_post_dispatched_preserves_unconfirmed_marker", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()

		var (
			loadPosts atomic.Int32
			committed atomic.Bool
		)
		loadEntered := make(chan struct{})
		loadRelease := make(chan struct{})
		markLoadEntered := sync.OnceFunc(func() { close(loadEntered) })
		releaseLoad := sync.OnceFunc(func() { close(loadRelease) })

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/load"):
				loadPosts.Add(1)
				markLoadEntered()
				<-loadRelease
				w.WriteHeader(http.StatusAccepted)
			case strings.HasSuffix(r.URL.Path, "/unload"):
				committed.Store(false)
				w.WriteHeader(http.StatusOK)
			case r.URL.Path == "/v1/models/status":
				_, _ = fmt.Fprintf(w, `{"models":[{"id":"fake/Qwen3.5-Dispatched","loaded":%t,"is_loading":false}]}`, committed.Load())
			case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/settings"):
				w.WriteHeader(http.StatusOK)
				_, _ = fmt.Fprint(w, `{"qwen35_ane_prefill_enabled":false}`)
			case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
				w.WriteHeader(http.StatusOK)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		defer releaseLoad()

		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:            srv.URL,
			TotalMemoryBytes:   24 << 30,
			HostCPUBrandString: "Apple M5 Max",
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())
		b.mu.Lock()
		b.goosOverride = "darwin"
		b.goarchOverride = "arm64"
		b.mu.Unlock()

		const modelID = "fake/Qwen3.5-Dispatched"
		loadErrCh := make(chan error, 1)
		go func() { loadErrCh <- b.LoadModel(ctx, modelID) }()

		select {
		case <-loadEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("load POST never reached server")
		}
		if err := b.Stop(ctx); err != nil {
			t.Fatalf("external Stop after load POST dispatched: %v", err)
		}
		if err := <-loadErrCh; !errors.Is(err, errOMLXGenerationChanged) {
			t.Fatalf("LoadModel err = %v, want errOMLXGenerationChanged", err)
		}
		if loadPosts.Load() != 1 {
			t.Fatalf("loadPosts = %d, want 1", loadPosts.Load())
		}
		if !b.hasUnconfirmedAsyncLoadTimeout(modelID, 0) {
			t.Fatal("external Stop after load POST dispatched failed to record unconfirmed marker")
		}
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("retry while dispatched load unconfirmed = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if err := b.UnloadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("unload while dispatched load unconfirmed = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		releaseLoad()
		committed.Store(true)
		if err := b.UnloadModel(ctx, modelID); err != nil {
			t.Fatalf("UnloadModel after commit = %v, want nil", err)
		}
	})
}

func TestOMLXUncooperativePollTransportCapsBlockedGetsAcrossTrackerExpiries(t *testing.T) {
	t.Run("six_serial_expiries_cap_blocked_gets_at_one", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		var loadPosts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/health":
				_, _ = fmt.Fprint(w, `{"status":"ok"}`)
			case r.URL.Path == "/admin/api/activity":
				_, _ = fmt.Fprint(w, `{"active_requests":0}`)
			case strings.HasSuffix(r.URL.Path, "/load"):
				loadPosts.Add(1)
				w.WriteHeader(http.StatusAccepted)
				_, _ = fmt.Fprint(w, `{}`)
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
		b.loadPollInterval = 10 * time.Millisecond
		b.mu.Unlock()

		var (
			confirmNextFailed atomic.Bool
			totalBlockedGets  atomic.Int32
			activeBlockedGets atomic.Int32
		)
		releaseBlocked := make(chan struct{})
		releaseOnce := sync.OnceFunc(func() { close(releaseBlocked) })
		defer releaseOnce()

		b.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/v1/models/status" {
					if confirmNextFailed.CompareAndSwap(true, false) {
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Body:       io.NopCloser(bytes.NewBufferString(`{"models":[{"id":"fake/RepeatHang","status":"failed"}]}`)),
						}, nil
					}
					totalBlockedGets.Add(1)
					activeBlockedGets.Add(1)
					defer activeBlockedGets.Add(-1)
					// Intentionally ignore r.Context().Done() to emulate an
					// uncooperative custom RoundTripper across tracker lifecycles.
					<-releaseBlocked
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusOK,
						Body:       io.NopCloser(bytes.NewBufferString(`{"models":[{"id":"fake/RepeatHang","loaded":false,"is_loading":true}]}`)),
					}, nil
				}
				return &http.Response{
					Request:    r,
					StatusCode: http.StatusNotFound,
					Body:       http.NoBody,
				}, nil
			}),
		}

		const modelID = "fake/RepeatHang"
		blockedSeries := make([]int32, 0, 6)
		for i := range 6 {
			if i > 0 {
				// Clear the unconfirmed marker via a catalog Snapshot so each
				// iteration admits a fresh async load tracker while the single
				// uncooperative per-model poll worker remains blocked.
				confirmNextFailed.Store(true)
				if _, _, err := b.Snapshot(ctx, time.Now()); err != nil {
					t.Fatalf("expiry #%d Snapshot clearing marker: %v", i+1, err)
				}
			}
			start := time.Now()
			loadErr := b.LoadModel(ctx, modelID)
			elapsed := time.Since(start)
			if !errors.Is(loadErr, ErrOMLXAsyncLoadTimeout) {
				t.Fatalf("expiry #%d LoadModel err = %v, want ErrOMLXAsyncLoadTimeout", i+1, loadErr)
			}
			if elapsed < 45*time.Millisecond || elapsed > 220*time.Millisecond {
				t.Fatalf("expiry #%d elapsed = %v, want prompt expiry near 60ms", i+1, elapsed)
			}
			if b.PendingAsyncLoad(modelID) {
				t.Fatalf("expiry #%d left slot pending", i+1)
			}
			gen, _ := b.ProcessGenerationAndExited()
			if !b.hasUnconfirmedAsyncLoadTimeout(modelID, gen) {
				t.Fatalf("expiry #%d did not record unconfirmed marker", i+1)
			}
			waitForZeroAsyncLoadTrackers(t)
			blockedSeries = append(blockedSeries, activeBlockedGets.Load())
		}

		for i, count := range blockedSeries {
			if count != 1 {
				t.Fatalf("blocked GETs across 6 expiries = %v (at index %d got %d), want all <= 1", blockedSeries, i, count)
			}
		}
		if got := totalBlockedGets.Load(); got != 1 {
			t.Fatalf("totalBlockedGets across 6 expiries = %d, want 1", got)
		}
		if got := loadPosts.Load(); got != 6 {
			t.Fatalf("loadPosts = %d, want 6", got)
		}

		if err := b.Close(ctx); err != nil {
			t.Fatalf("Close: %v", err)
		}
		if afterClose := activeBlockedGets.Load(); afterClose > 1 {
			t.Fatalf("blocked GETs after Close = %d, want <= 1", afterClose)
		}

		releaseOnce()
		waitFor(t, "single blocked GET exited after release", func() bool {
			return activeBlockedGets.Load() == 0
		})
	})

	t.Run("recovers_cleanly_after_blocked_poll_unblocks", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/load"):
				w.WriteHeader(http.StatusAccepted)
				_, _ = fmt.Fprint(w, `{}`)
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
		b.loadPollInterval = 10 * time.Millisecond
		b.mu.Unlock()

		var (
			blockPolls        atomic.Bool
			confirmNextFailed atomic.Bool
			activeBlocked     atomic.Int32
		)
		blockPolls.Store(true)
		releaseBlocked := make(chan struct{})
		releaseOnce := sync.OnceFunc(func() { close(releaseBlocked) })
		defer releaseOnce()

		b.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/v1/models/status" {
					if confirmNextFailed.CompareAndSwap(true, false) {
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Body:       io.NopCloser(bytes.NewBufferString(`{"models":[{"id":"fake/RecoverPoll","status":"failed"}]}`)),
						}, nil
					}
					if blockPolls.Load() {
						activeBlocked.Add(1)
						defer activeBlocked.Add(-1)
						<-releaseBlocked
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Body:       io.NopCloser(bytes.NewBufferString(`{"models":[{"id":"fake/RecoverPoll","loaded":false,"is_loading":true}]}`)),
						}, nil
					}
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusOK,
						Body:       io.NopCloser(bytes.NewBufferString(`{"models":[{"id":"fake/RecoverPoll","loaded":true,"is_loading":false}]}`)),
					}, nil
				}
				return &http.Response{
					Request:    r,
					StatusCode: http.StatusNotFound,
					Body:       http.NoBody,
				}, nil
			}),
		}

		const modelID = "fake/RecoverPoll"
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			t.Fatalf("first LoadModel = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		waitForZeroAsyncLoadTrackers(t)

		// Unblock the single stale poll worker and verify the next retry launches
		// a fresh poll worker and settles loaded=true cleanly.
		blockPolls.Store(false)
		releaseOnce()
		waitFor(t, "stale poll worker exited", func() bool {
			return activeBlocked.Load() == 0
		})
		confirmNextFailed.Store(true)
		if err := b.LoadModel(ctx, modelID); err != nil {
			t.Fatalf("post-recovery LoadModel = %v, want nil", err)
		}
		if b.PendingAsyncLoad(modelID) {
			t.Fatal("PendingAsyncLoad remained true after clean recovery")
		}
		waitForZeroAsyncLoadTrackers(t)
	})
}

func TestOMLXManagedSamePortRestartFencesInFlightCancelUnloadUntilReturn(t *testing.T) {
	t.Run("same_port_restart_fences_same_model_until_cancel_unload_returns", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_TWO_MODELS": "1",
			"LINGER_FAKE_OMLX_HOLD_LOAD":  "2",
			"GORACE":                      "atexit_sleep_ms=0",
		})
		b.mu.Lock()
		b.cfg.AsyncLoadTimeout = 80 * time.Millisecond
		b.loadPollInterval = 10 * time.Millisecond
		b.mu.Unlock()

		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 2 {
			t.Fatalf("initial snapshot: err=%v models=%+v", err, snap.Models)
		}
		modelA := snap.Models[0].ID
		modelB := snap.Models[1].ID
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("initial unload A: %v", err)
		}
		if err := b.UnloadModel(ctx, modelB); err != nil {
			t.Fatalf("initial unload B: %v", err)
		}
		gen1, _ := b.ProcessGenerationAndExited()
		if gen1 != 1 {
			t.Fatalf("initial generation = %d, want 1", gen1)
		}

		var (
			emulateDualUnsupported atomic.Bool
			holdCancelUnload       atomic.Bool
		)
		emulateDualUnsupported.Store(true)
		holdCancelUnload.Store(true)
		cancelUnloadEntered := make(chan struct{})
		cancelUnloadRelease := make(chan struct{})
		markCancelEntered := sync.OnceFunc(func() { close(cancelUnloadEntered) })
		releaseCancelUnload := sync.OnceFunc(func() { close(cancelUnloadRelease) })
		defer releaseCancelUnload()

		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.client = &http.Client{
			Timeout: 10 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if emulateDualUnsupported.Load() {
					switch r.URL.Path {
					case "/v1/models/status", "/admin/api/models":
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusNotFound,
							Body:       http.NoBody,
						}, nil
					case "/v1/models":
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Body:       io.NopCloser(bytes.NewBufferString(`{"data":[]}`)),
						}, nil
					}
				}
				if strings.HasSuffix(r.URL.Path, "/unload") && holdCancelUnload.CompareAndSwap(true, false) {
					// Hold gen-1 cancel-unload POST in flight across a managed
					// same-port restart, ignoring r.Context().Done(), then
					// forward it to the same port once released.
					markCancelEntered()
					<-cancelUnloadRelease
					return roundTripDetachedHTTPRequest(baseTransport, r, 5*time.Second)
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		// Trigger gen-1 HTTP 202 async load + dual-unsupported cancel-unload POST.
		if err := b.LoadModel(ctx, modelA); !errors.Is(err, errOMLXStatusUnsupported) {
			t.Fatalf("gen-1 LoadModel(A) = %v, want errOMLXStatusUnsupported", err)
		}
		select {
		case <-cancelUnloadEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("gen-1 cancel-unload POST never entered transport")
		}

		// Perform a managed same-port restart (gen 1 -> 2 -> 3) while gen 1's
		// cancel-unload POST is STILL held inside the transport.
		emulateDualUnsupported.Store(false)
		if err := b.Stop(ctx); err != nil {
			t.Fatalf("Stop gen 1: %v", err)
		}
		b.mu.Lock()
		delete(b.startEnv, "LINGER_FAKE_OMLX_HOLD_LOAD")
		env := b.startEnv
		b.mu.Unlock()
		if err := b.Start(ctx, env); err != nil {
			t.Fatalf("Start gen 3 on same port: %v", err)
		}
		waitFor(t, "gen 3 healthy on same port", func() bool {
			c, cCancel := context.WithTimeout(ctx, time.Second)
			defer cCancel()
			return b.Healthy(c)
		})
		gen3, _ := b.ProcessGenerationAndExited()
		if gen3 != 3 {
			t.Fatalf("restarted generation = %d, want 3", gen3)
		}
		waitForZeroAsyncLoadTrackers(t)

		// Same-model admission on gen 3 MUST remain fenced until gen 1's
		// in-flight cancel-unload POST actually returns from http.Client.Do.
		if err := b.LoadModel(ctx, modelA); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("gen-3 LoadModel(A) while gen-1 cancel-unload in flight = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if err := b.UnloadModel(ctx, modelA); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("gen-3 UnloadModel(A) while gen-1 cancel-unload in flight = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if got := fakeOMLXLoadPosts(t, b); got != 0 {
			t.Fatalf("gen-3 load POSTs while gen-1 cancel-unload in flight = %d, want 0", got)
		}
		if _, _, err := b.Snapshot(ctx, time.Now()); err != nil {
			t.Fatalf("gen-3 Snapshot while gen-1 cancel-unload in flight: %v", err)
		}
		if err := b.LoadModel(ctx, modelA); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("gen-3 LoadModel(A) after Snapshot while gen-1 cancel-unload in flight = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}

		// A different model on the same replacement server MUST remain unblocked.
		if err := b.UnloadModel(ctx, modelB); err != nil {
			t.Fatalf("gen-3 UnloadModel(B) blocked by modelA cancel-unload: %v", err)
		}
		if err := b.LoadModel(ctx, modelB); err != nil {
			t.Fatalf("gen-3 LoadModel(B) blocked by modelA cancel-unload: %v", err)
		}

		// Release gen 1's held cancel-unload POST: it lands on gen 3's port
		// (flipping modelA idle) and returns from http.Client.Do, clearing the fence.
		releaseCancelUnload()
		waitFor(t, "in-flight cancel-unload returned and cleared endpoint fence", func() bool {
			b.mu.Lock()
			defer b.mu.Unlock()
			return !b.hasPendingCancelUnloadLocked(modelA, modelA, gen3)
		})
		if got := fakeOMLXUnloadPosts(t, b); got < 2 {
			t.Fatalf("gen-3 unload POSTs after gen-1 delayed unload landed = %d, want >= 2 (modelB + delayed modelA)", got)
		}
		afterDelayedSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil {
			t.Fatalf("Snapshot after delayed cancel-unload landed: %v", err)
		}
		if row := modelState(afterDelayedSnap, modelA); row == nil || row.State != "idle" {
			t.Fatalf("modelA state after delayed gen-1 unload landed = %+v, want idle", row)
		}

		// Now gen 3 admits modelA cleanly and modelA stays loaded (no delayed
		// unload POST remains to flip loaded -> idle).
		unloadsBeforeReload := fakeOMLXUnloadPosts(t, b)
		if err := b.LoadModel(ctx, modelA); err != nil {
			t.Fatalf("gen-3 post-return LoadModel(A) = %v, want nil", err)
		}
		time.Sleep(40 * time.Millisecond)
		if got := fakeOMLXUnloadPosts(t, b); got != unloadsBeforeReload {
			t.Fatalf("unexpected unload POST after gen-3 reload (unloads %d -> %d)", unloadsBeforeReload, got)
		}
		finalSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil {
			t.Fatalf("final gen-3 Snapshot: %v", err)
		}
		if row := modelState(finalSnap, modelA); row == nil || row.State != "loaded" {
			t.Fatalf("final modelA state after gen-3 reload = %+v, want loaded", row)
		}
	})

	t.Run("different_port_restart_is_not_blocked_by_old_port_inflight_cancel_unload", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_HOLD_LOAD": "2",
			"GORACE":                     "atexit_sleep_ms=0",
		})
		b.mu.Lock()
		b.cfg.AsyncLoadTimeout = 80 * time.Millisecond
		b.loadPollInterval = 10 * time.Millisecond
		b.mu.Unlock()

		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 1 {
			t.Fatalf("initial snapshot: err=%v models=%+v", err, snap.Models)
		}
		modelA := snap.Models[0].ID
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("initial unload A: %v", err)
		}

		var (
			emulateDualUnsupported atomic.Bool
			holdCancelUnload       atomic.Bool
		)
		emulateDualUnsupported.Store(true)
		holdCancelUnload.Store(true)
		cancelUnloadEntered := make(chan struct{})
		cancelUnloadRelease := make(chan struct{})
		markCancelEntered := sync.OnceFunc(func() { close(cancelUnloadEntered) })
		releaseCancelUnload := sync.OnceFunc(func() { close(cancelUnloadRelease) })
		defer releaseCancelUnload()

		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.client = &http.Client{
			Timeout: 10 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if emulateDualUnsupported.Load() {
					switch r.URL.Path {
					case "/v1/models/status", "/admin/api/models":
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusNotFound,
							Body:       http.NoBody,
						}, nil
					case "/v1/models":
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Body:       io.NopCloser(bytes.NewBufferString(`{"data":[]}`)),
						}, nil
					}
				}
				if strings.HasSuffix(r.URL.Path, "/unload") && holdCancelUnload.CompareAndSwap(true, false) {
					markCancelEntered()
					<-cancelUnloadRelease
					return nil, context.Canceled
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		if err := b.LoadModel(ctx, modelA); !errors.Is(err, errOMLXStatusUnsupported) {
			t.Fatalf("gen-1 LoadModel(A) = %v, want errOMLXStatusUnsupported", err)
		}
		select {
		case <-cancelUnloadEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("gen-1 cancel-unload POST never entered transport")
		}

		// Stop gen 1 and restart gen 3 on a DIFFERENT port while gen 1's
		// cancel-unload POST to port 1 is still held in flight.
		emulateDualUnsupported.Store(false)
		if err := b.Stop(ctx); err != nil {
			t.Fatalf("Stop gen 1: %v", err)
		}
		port2 := freeLoopbackPort(t)
		baseURL2 := fmt.Sprintf("http://127.0.0.1:%d", port2)
		telemetry2, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{
			BaseURL: baseURL2,
		})
		if err != nil {
			t.Fatalf("NewOMLXTelemetryClient(port2): %v", err)
		}
		b.mu.Lock()
		b.cfg.Port = port2
		b.baseURL = baseURL2
		b.telemetry = telemetry2
		delete(b.startEnv, "LINGER_FAKE_OMLX_HOLD_LOAD")
		env := b.startEnv
		b.mu.Unlock()
		if err := b.Start(ctx, env); err != nil {
			t.Fatalf("Start gen 3 on port2: %v", err)
		}
		waitFor(t, "gen 3 healthy on port2", func() bool {
			c, cCancel := context.WithTimeout(ctx, time.Second)
			defer cCancel()
			return b.Healthy(c)
		})

		// Different endpoint/port MUST NOT be fenced by port 1's held unload.
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("port2 UnloadModel(A) unexpectedly fenced by port1 cancel-unload: %v", err)
		}
		if err := b.LoadModel(ctx, modelA); err != nil {
			t.Fatalf("port2 LoadModel(A) unexpectedly fenced by port1 cancel-unload: %v", err)
		}
		snap2, _, err := b.Snapshot(ctx, time.Now())
		if err != nil {
			t.Fatalf("port2 Snapshot: %v", err)
		}
		if row := modelState(snap2, modelA); row == nil || row.State != "loaded" {
			t.Fatalf("port2 modelA state = %+v, want loaded", row)
		}

		releaseCancelUnload()
		waitFor(t, "port1 in-flight cancel-unload cleaned up", func() bool {
			b.mu.Lock()
			defer b.mu.Unlock()
			return len(b.inflightCancelUnloads) == 0
		})
	})
}

func TestOMLXReconciliationSharesSingleFlightPollCapOnUncooperativeTransport(t *testing.T) {
	t.Run("repeated_60ms_expiries_and_reconcile_retries_no_hang_and_single_blocked_get", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		var loadPosts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/load"):
				if strings.Contains(r.URL.Path, "Sibling") {
					w.WriteHeader(http.StatusOK)
					_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
					return
				}
				loadPosts.Add(1)
				w.WriteHeader(http.StatusAccepted)
				_, _ = fmt.Fprint(w, `{}`)
			case strings.HasSuffix(r.URL.Path, "/unload"):
				w.WriteHeader(http.StatusOK)
				_, _ = fmt.Fprint(w, `{}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		// Intentionally omit RequestTimeout (default 5s probeTimeout) to verify
		// synchronous reconciliation retries never hang for 45s or 5s*N while an
		// uncooperative RoundTripper holds the single per-model poll GET.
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
		b.loadPollInterval = 10 * time.Millisecond
		b.mu.Unlock()

		var (
			blockStatus       atomic.Bool
			confirmOneFailure atomic.Bool
			confirmedFailures atomic.Int32
			totalBlockedGets  atomic.Int32
			activeBlockedGets atomic.Int32
		)
		releaseBlocked := make(chan struct{})
		releaseOnce := sync.OnceFunc(func() { close(releaseBlocked) })
		defer releaseOnce()

		b.client = &http.Client{
			Timeout: 45 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/v1/models/status" {
					if confirmOneFailure.CompareAndSwap(true, false) {
						confirmedFailures.Add(1)
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Body:       io.NopCloser(bytes.NewBufferString(`{"models":[{"id":"fake/RepeatedPoll","status":"failed"}]}`)),
						}, nil
					}
					if !blockStatus.Load() {
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Body:       io.NopCloser(bytes.NewBufferString(`{"models":[{"id":"fake/RepeatedPoll","loaded":false,"is_loading":true}]}`)),
						}, nil
					}
					totalBlockedGets.Add(1)
					activeBlockedGets.Add(1)
					defer activeBlockedGets.Add(-1)
					// Intentionally ignore r.Context().Done().
					<-releaseBlocked
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusOK,
						Body:       io.NopCloser(bytes.NewBufferString(`{"models":[{"id":"fake/RepeatedPoll","loaded":false,"is_loading":true}]}`)),
					}, nil
				}
				return &http.Response{
					Request:    r,
					StatusCode: http.StatusNotFound,
					Body:       http.NoBody,
				}, nil
			}),
		}

		const modelID = "fake/RepeatedPoll"

		// Attempt 1: 60ms expiry leaves an unconfirmed marker cleanly.
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			t.Fatalf("attempt #1 LoadModel = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		waitForZeroAsyncLoadTrackers(t)

		// Attempt 2: synchronous reconciliation confirms 1 failure, admits
		// POST #2, and then its tracker GET blocks in the uncooperative transport.
		confirmOneFailure.Store(true)
		blockStatus.Store(true)
		start2 := time.Now()
		if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			t.Fatalf("attempt #2 LoadModel = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		if elapsed := time.Since(start2); elapsed > 1500*time.Millisecond {
			t.Fatalf("attempt #2 elapsed = %v, want prompt 60ms expiry", elapsed)
		}
		waitForZeroAsyncLoadTrackers(t)

		// Attempts 3..6: synchronous reconciliation retries (both LoadModel and
		// UnloadModel) MUST share the single-flight poll coordinator, complete
		// promptly without hanging (no 45s timeout or 5s*N stall), and never
		// spawn a second GET.
		retriesStart := time.Now()
		for attempt := 3; attempt <= 6; attempt++ {
			start := time.Now()
			if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
				t.Fatalf("retry #%d LoadModel = %v, want ErrOMLXAsyncLoadUnconfirmed", attempt, err)
			}
			if elapsed := time.Since(start); elapsed > 1500*time.Millisecond {
				t.Fatalf("retry #%d LoadModel took %v, want prompt bounded return", attempt, elapsed)
			}
			unloadStart := time.Now()
			if err := b.UnloadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
				t.Fatalf("retry #%d UnloadModel = %v, want ErrOMLXAsyncLoadUnconfirmed", attempt, err)
			}
			if elapsed := time.Since(unloadStart); elapsed > 1500*time.Millisecond {
				t.Fatalf("retry #%d UnloadModel took %v, want prompt bounded return", attempt, elapsed)
			}
		}
		if totalRetries := time.Since(retriesStart); totalRetries > 3*time.Second {
			t.Fatalf("8 reconciliation retries took %v, want <3s (no 5s/45s stalls)", totalRetries)
		}

		// Sibling model MUST remain unblocked.
		if err := b.LoadModel(ctx, "fake/Sibling"); err != nil {
			t.Fatalf("sibling LoadModel blocked by unrelated model poll: %v", err)
		}

		if got := loadPosts.Load(); got != 2 {
			t.Fatalf("loadPosts = %d, want 2", got)
		}
		if got := confirmedFailures.Load(); got != 1 {
			t.Fatalf("confirmedFailures = %d, want 1", got)
		}
		if got := totalBlockedGets.Load(); got != 1 {
			t.Fatalf("totalBlockedGets = %d, want 1", got)
		}

		if err := b.Close(ctx); err != nil {
			t.Fatalf("Close: %v", err)
		}
		if afterClose := activeBlockedGets.Load(); afterClose > 1 {
			t.Fatalf("afterClose blocked GETs = %d, want <= 1", afterClose)
		}

		releaseOnce()
		waitFor(t, "single blocked GET exited after release", func() bool {
			return activeBlockedGets.Load() == 0
		})
	})

	t.Run("fresh_reconcile_get_blocked_bounds_ctx_stop_and_close", func(t *testing.T) {
		for _, wakeMode := range []string{"ctx_timeout", "stop_generation", "backend_close"} {
			t.Run(wakeMode, func(t *testing.T) {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()

				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if strings.HasSuffix(r.URL.Path, "/load") {
						w.WriteHeader(http.StatusAccepted)
						_, _ = fmt.Fprint(w, `{}`)
						return
					}
					w.WriteHeader(http.StatusNotFound)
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
				b.loadPollInterval = 10 * time.Millisecond
				b.mu.Unlock()

				var (
					blockStatus       atomic.Bool
					totalBlockedGets  atomic.Int32
					activeBlockedGets atomic.Int32
				)
				pollEntered := make(chan struct{})
				markEntered := sync.OnceFunc(func() { close(pollEntered) })
				releaseBlocked := make(chan struct{})
				releaseOnce := sync.OnceFunc(func() { close(releaseBlocked) })
				defer releaseOnce()

				b.client = &http.Client{
					Timeout: 45 * time.Second,
					Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
						if r.URL.Path == "/v1/models/status" {
							if !blockStatus.Load() {
								return &http.Response{
									Request:    r,
									StatusCode: http.StatusOK,
									Body:       io.NopCloser(bytes.NewBufferString(`{"models":[{"id":"fake/FreshReconcile","loaded":false,"is_loading":true}]}`)),
								}, nil
							}
							totalBlockedGets.Add(1)
							activeBlockedGets.Add(1)
							defer activeBlockedGets.Add(-1)
							markEntered()
							// Intentionally ignore r.Context().Done().
							<-releaseBlocked
							return &http.Response{
								Request:    r,
								StatusCode: http.StatusOK,
								Body:       io.NopCloser(bytes.NewBufferString(`{"models":[{"id":"fake/FreshReconcile","loaded":false,"is_loading":true}]}`)),
							}, nil
						}
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusNotFound,
							Body:       http.NoBody,
						}, nil
					}),
				}

				const modelID = "fake/FreshReconcile"
				// Seed an unconfirmed marker cleanly with cooperative polls.
				if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
					t.Fatalf("seed LoadModel = %v, want ErrOMLXAsyncLoadTimeout", err)
				}
				waitForZeroAsyncLoadTrackers(t)

				// Now make the fresh synchronous reconciliation GET itself block.
				blockStatus.Store(true)
				switch wakeMode {
				case "ctx_timeout":
					callCtx, callCancel := context.WithTimeout(ctx, 70*time.Millisecond)
					start := time.Now()
					err = b.LoadModel(callCtx, modelID)
					elapsed := time.Since(start)
					callCancel()
					if !errors.Is(err, context.DeadlineExceeded) {
						t.Fatalf("ctx_timeout LoadModel = %v, want context.DeadlineExceeded", err)
					}
					if elapsed > 1500*time.Millisecond {
						t.Fatalf("ctx_timeout LoadModel took %v, want prompt wake near 70ms", elapsed)
					}
					// Subsequent retry MUST reuse the single-flight slot and NOT
					// spawn a second blocked GET.
					start2 := time.Now()
					if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
						t.Fatalf("post-ctx retry LoadModel = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
					}
					if elapsed2 := time.Since(start2); elapsed2 > 1500*time.Millisecond {
						t.Fatalf("post-ctx retry took %v, want prompt bounded return", elapsed2)
					}
				case "stop_generation":
					errCh := make(chan error, 1)
					go func() { errCh <- b.LoadModel(ctx, modelID) }()
					select {
					case <-pollEntered:
					case <-time.After(3 * time.Second):
						t.Fatal("fresh reconcile GET never entered transport")
					}
					start := time.Now()
					if err := b.Stop(ctx); err != nil {
						t.Fatalf("Stop: %v", err)
					}
					select {
					case err = <-errCh:
					case <-time.After(2 * time.Second):
						t.Fatal("reconcile waiter did not wake promptly on Stop")
					}
					if !errors.Is(err, errOMLXGenerationChanged) {
						t.Fatalf("stop_generation LoadModel = %v, want errOMLXGenerationChanged", err)
					}
					if elapsed := time.Since(start); elapsed > 1500*time.Millisecond {
						t.Fatalf("stop_generation wake took %v, want prompt wake", elapsed)
					}
					// Post-Stop retry on external server MUST STILL reuse the same
					// endpoint-scoped single-flight poll slot (no 2nd GET).
					start2 := time.Now()
					if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
						t.Fatalf("post-Stop retry LoadModel = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
					}
					if elapsed2 := time.Since(start2); elapsed2 > 1500*time.Millisecond {
						t.Fatalf("post-Stop retry took %v, want prompt bounded return", elapsed2)
					}
				case "backend_close":
					errCh := make(chan error, 1)
					go func() { errCh <- b.LoadModel(ctx, modelID) }()
					select {
					case <-pollEntered:
					case <-time.After(3 * time.Second):
						t.Fatal("fresh reconcile GET never entered transport")
					}
					start := time.Now()
					if err := b.Close(ctx); err != nil {
						t.Fatalf("Close: %v", err)
					}
					select {
					case err = <-errCh:
					case <-time.After(2 * time.Second):
						t.Fatal("reconcile waiter did not wake promptly on Close")
					}
					if !errors.Is(err, errOMLXBackendClosed) && !errors.Is(err, errOMLXGenerationChanged) {
						t.Fatalf("backend_close LoadModel = %v, want errOMLXBackendClosed or errOMLXGenerationChanged", err)
					}
					if elapsed := time.Since(start); elapsed > 1500*time.Millisecond {
						t.Fatalf("backend_close wake took %v, want prompt wake", elapsed)
					}
				}

				if err := b.Close(ctx); err != nil {
					t.Fatalf("final Close: %v", err)
				}
				if got := totalBlockedGets.Load(); got != 1 {
					t.Fatalf("%s totalBlockedGets = %d, want 1", wakeMode, got)
				}
				if afterClose := activeBlockedGets.Load(); afterClose > 1 {
					t.Fatalf("%s afterClose = %d, want <= 1", wakeMode, afterClose)
				}
				releaseOnce()
				waitFor(t, "blocked reconcile GET exited after release", func() bool {
					return activeBlockedGets.Load() == 0
				})
			})
		}
	})

	t.Run("unload_202_drain_also_bounds_and_caps_blocked_gets", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/unload") {
				w.WriteHeader(http.StatusAccepted)
				_, _ = fmt.Fprint(w, `{}`)
				return
			}
			w.WriteHeader(http.StatusNotFound)
		}))
		defer srv.Close()

		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:            srv.URL,
			TotalMemoryBytes:   24 << 30,
			UnloadPollInterval: 10 * time.Millisecond,
			UnloadDrainTimeout: 70 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())

		var (
			totalBlockedGets  atomic.Int32
			activeBlockedGets atomic.Int32
		)
		releaseBlocked := make(chan struct{})
		releaseOnce := sync.OnceFunc(func() { close(releaseBlocked) })
		defer releaseOnce()

		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.client = &http.Client{
			Timeout: 45 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/v1/models/status" {
					totalBlockedGets.Add(1)
					activeBlockedGets.Add(1)
					defer activeBlockedGets.Add(-1)
					<-releaseBlocked
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusOK,
						Body:       io.NopCloser(bytes.NewBufferString(`{"models":[{"id":"fake/UnloadHang","loaded":true,"is_loading":false}]}`)),
					}, nil
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		for i := range 3 {
			start := time.Now()
			err := b.UnloadModel(ctx, "fake/UnloadHang")
			elapsed := time.Since(start)
			if err == nil {
				t.Fatalf("unload #%d unexpectedly succeeded", i+1)
			}
			if elapsed > 1500*time.Millisecond {
				t.Fatalf("unload #%d took %v, want prompt timeout near 70ms", i+1, elapsed)
			}
		}
		if err := b.Close(ctx); err != nil {
			t.Fatalf("Close: %v", err)
		}
		if got := totalBlockedGets.Load(); got != 1 {
			t.Fatalf("totalBlockedGets across 3 HTTP 202 unloads = %d, want 1", got)
		}
		if afterClose := activeBlockedGets.Load(); afterClose > 1 {
			t.Fatalf("afterClose = %d, want <= 1", afterClose)
		}
		releaseOnce()
		waitFor(t, "blocked unload drain GET exited after release", func() bool {
			return activeBlockedGets.Load() == 0
		})
	})
}

type detachedHTTPRequestSpec struct {
	method string
	rawURL string
	header http.Header
	body   []byte
}

func snapshotHTTPRequestForForwarding(r *http.Request) (detachedHTTPRequestSpec, error) {
	var bodyBytes []byte
	if r.Body != nil && r.Body != http.NoBody {
		var err error
		bodyBytes, err = io.ReadAll(r.Body)
		if err != nil {
			return detachedHTTPRequestSpec{}, fmt.Errorf("read request body: %w", err)
		}
		_ = r.Body.Close()
		r.Body = io.NopCloser(bytes.NewReader(bodyBytes))
	}
	return detachedHTTPRequestSpec{
		method: r.Method,
		rawURL: r.URL.String(),
		header: r.Header.Clone(),
		body:   bodyBytes,
	}, nil
}

func roundTripDetachedHTTPRequest(
	transport http.RoundTripper,
	r *http.Request,
	timeout time.Duration,
) (*http.Response, error) {
	spec, err := snapshotHTTPRequestForForwarding(r)
	if err != nil {
		return nil, err
	}
	fwdCtx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	var bodyReader io.Reader
	if len(spec.body) > 0 {
		bodyReader = bytes.NewReader(spec.body)
	}
	fwdReq, err := http.NewRequestWithContext(fwdCtx, spec.method, spec.rawURL, bodyReader)
	if err != nil {
		return nil, fmt.Errorf("build forwarded request: %w", err)
	}
	fwdReq.Header = spec.header.Clone()
	resp, err := transport.RoundTrip(fwdReq)
	if err != nil {
		return nil, err
	}
	if resp == nil || resp.Body == nil {
		return resp, nil
	}
	respBytes, readErr := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if readErr != nil {
		return nil, fmt.Errorf("read forwarded response body: %w", readErr)
	}
	resp.Body = io.NopCloser(bytes.NewReader(respBytes))
	return resp, nil
}

func executeDetachedHTTPRequest2xx(
	transport http.RoundTripper,
	spec detachedHTTPRequestSpec,
	timeout time.Duration,
) error {
	fwdCtx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	var bodyReader io.Reader
	if len(spec.body) > 0 {
		bodyReader = bytes.NewReader(spec.body)
	}
	fwdReq, err := http.NewRequestWithContext(fwdCtx, spec.method, spec.rawURL, bodyReader)
	if err != nil {
		return fmt.Errorf("build forwarded request: %w", err)
	}
	fwdReq.Header = spec.header.Clone()
	resp, err := transport.RoundTrip(fwdReq)
	if err != nil {
		return fmt.Errorf("forward %s %s: %w", spec.method, spec.rawURL, err)
	}
	if resp == nil {
		return fmt.Errorf("forward %s %s: nil response", spec.method, spec.rawURL)
	}
	defer func() {
		if resp.Body != nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
		}
	}()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("forward %s %s: unexpected HTTP status %d", spec.method, spec.rawURL, resp.StatusCode)
	}
	return nil
}

func TestOMLXManagedSamePortRestartCarriesUnsettledCancelUnloadFence(t *testing.T) {
	t.Run("http_202_unsettled_cancel_unload_fences_replacement_until_restart", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_TWO_MODELS": "1",
			"LINGER_FAKE_OMLX_HOLD_LOAD":  "2",
			"GORACE":                      "atexit_sleep_ms=0",
		})
		b.mu.Lock()
		b.cfg.AsyncLoadTimeout = 80 * time.Millisecond
		b.loadPollInterval = 10 * time.Millisecond
		b.mu.Unlock()

		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 2 {
			t.Fatalf("initial snapshot: err=%v models=%+v", err, snap.Models)
		}
		modelA := snap.Models[0].ID
		modelB := snap.Models[1].ID
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("initial unload A: %v", err)
		}
		if err := b.UnloadModel(ctx, modelB); err != nil {
			t.Fatalf("initial unload B: %v", err)
		}
		gen1, _ := b.ProcessGenerationAndExited()
		if gen1 != 1 {
			t.Fatalf("initial generation = %d, want 1", gen1)
		}

		var (
			emulateDualUnsupported atomic.Bool
			holdCancelUnload       atomic.Bool
		)
		emulateDualUnsupported.Store(true)
		holdCancelUnload.Store(true)
		cancelUnloadEntered := make(chan struct{})
		cancelUnloadRelease := make(chan struct{})
		commitQueuedUnload := make(chan struct{})
		abortQueuedUnload := make(chan struct{})
		queuedUnloadCommitted := make(chan struct{})
		queuedUnloadErrCh := make(chan error, 1)
		markCancelEntered := sync.OnceFunc(func() { close(cancelUnloadEntered) })
		releaseCancelUnload := sync.OnceFunc(func() { close(cancelUnloadRelease) })
		commitQueuedUnloadOnce := sync.OnceFunc(func() { close(commitQueuedUnload) })
		abortQueuedUnloadOnce := sync.OnceFunc(func() { close(abortQueuedUnload) })
		markQueuedUnloadCommitted := sync.OnceFunc(func() { close(queuedUnloadCommitted) })
		var (
			fwdMu      sync.Mutex
			fwdAborted bool
			fwdWG      sync.WaitGroup
		)
		defer func() {
			fwdMu.Lock()
			fwdAborted = true
			fwdMu.Unlock()
			releaseCancelUnload()
			abortQueuedUnloadOnce()
			fwdWG.Wait()
		}()

		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.client = &http.Client{
			Timeout: 10 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if emulateDualUnsupported.Load() {
					switch r.URL.Path {
					case "/v1/models/status", "/admin/api/models":
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusNotFound,
							Body:       http.NoBody,
						}, nil
					case "/v1/models":
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Body:       io.NopCloser(bytes.NewBufferString(`{"data":[]}`)),
						}, nil
					}
				}
				if strings.HasSuffix(r.URL.Path, "/unload") && holdCancelUnload.CompareAndSwap(true, false) {
					markCancelEntered()
					<-cancelUnloadRelease
					// Emulate the same-port replacement server queueing the delayed
					// gen-1 cancel-unload asynchronously and replying HTTP 202.
					spec, snapErr := snapshotHTTPRequestForForwarding(r)
					fwdMu.Lock()
					if !fwdAborted {
						fwdWG.Add(1)
						go func() {
							defer fwdWG.Done()
							select {
							case <-commitQueuedUnload:
							case <-abortQueuedUnload:
								return
							}
							if snapErr != nil {
								queuedUnloadErrCh <- snapErr
								return
							}
							if err := executeDetachedHTTPRequest2xx(baseTransport, spec, 5*time.Second); err != nil {
								queuedUnloadErrCh <- err
								return
							}
							markQueuedUnloadCommitted()
						}()
					}
					fwdMu.Unlock()
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusAccepted,
						Body:       io.NopCloser(bytes.NewBufferString(`{}`)),
					}, nil
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		// Trigger gen-1 HTTP 202 async load + dual-unsupported cancel-unload POST.
		if err := b.LoadModel(ctx, modelA); !errors.Is(err, errOMLXStatusUnsupported) {
			t.Fatalf("gen-1 LoadModel(A) = %v, want errOMLXStatusUnsupported", err)
		}
		select {
		case <-cancelUnloadEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("gen-1 cancel-unload POST never entered transport")
		}

		// Managed same-port restart (gen 1 -> 2 -> 3) while gen-1 cancel-unload is in flight.
		emulateDualUnsupported.Store(false)
		if err := b.Stop(ctx); err != nil {
			t.Fatalf("Stop gen 1: %v", err)
		}
		b.mu.Lock()
		delete(b.startEnv, "LINGER_FAKE_OMLX_HOLD_LOAD")
		env := b.startEnv
		b.mu.Unlock()
		if err := b.Start(ctx, env); err != nil {
			t.Fatalf("Start gen 3 on same port: %v", err)
		}
		waitFor(t, "gen 3 healthy on same port", func() bool {
			c, cCancel := context.WithTimeout(ctx, time.Second)
			defer cCancel()
			return b.Healthy(c)
		})
		gen3, _ := b.ProcessGenerationAndExited()
		if gen3 != 3 {
			t.Fatalf("restarted generation = %d, want 3", gen3)
		}
		waitForZeroAsyncLoadTrackers(t)

		b.mu.Lock()
		cancelSeqBefore := b.latestCancelUnloadSeqLocked(modelA, modelA)
		b.mu.Unlock()

		// Hammer concurrent gen-3 LoadModel(modelA) calls right across the HTTP 202
		// return to prove zero window between releasing inflightCancelUnloads and
		// recording the unsettled cancel fence on gen 3.
		var (
			stopHammer atomic.Bool
			wg         sync.WaitGroup
		)
		hammerErrCh := make(chan string, 64)
		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for !stopHammer.Load() {
					if loadErr := b.LoadModel(ctx, modelA); !errors.Is(loadErr, ErrOMLXAsyncLoadUnconfirmed) {
						select {
						case hammerErrCh <- fmt.Sprintf("concurrent gen-3 LoadModel(A) = %v, want ErrOMLXAsyncLoadUnconfirmed", loadErr):
						default:
						}
						return
					}
				}
			}()
		}

		releaseCancelUnload()
		waitFor(t, "in-flight cancel-unload HTTP 202 returned", func() bool {
			b.mu.Lock()
			defer b.mu.Unlock()
			return len(b.inflightCancelUnloads) == 0
		})
		stopHammer.Store(true)
		wg.Wait()
		select {
		case hammerErr := <-hammerErrCh:
			t.Fatal(hammerErr)
		default:
		}

		// Gen 3 MUST keep modelA fenced after HTTP 202 returned, with 0 load POSTs.
		b.mu.Lock()
		stillFenced := b.hasPendingCancelUnloadLocked(modelA, modelA, gen3)
		cancelSeqAfter := b.latestCancelUnloadSeqLocked(modelA, modelA)
		b.mu.Unlock()
		if !stillFenced {
			t.Fatal("gen-3 cancel-unload fence dropped after HTTP 202 return")
		}
		if cancelSeqAfter <= cancelSeqBefore {
			t.Fatalf("cancelUnloadSeq did not advance: before=%d after=%d", cancelSeqBefore, cancelSeqAfter)
		}
		if err := b.LoadModel(ctx, modelA); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("gen-3 LoadModel(A) after HTTP 202 = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if err := b.UnloadModel(ctx, modelA); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("gen-3 UnloadModel(A) after HTTP 202 = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if got := fakeOMLXLoadPosts(t, b); got != 0 {
			t.Fatalf("gen-3 load POSTs while modelA fenced after HTTP 202 = %d, want 0", got)
		}
		if _, _, err := b.Snapshot(ctx, time.Now()); err != nil {
			t.Fatalf("gen-3 Snapshot while modelA fenced: %v", err)
		}
		if err := b.LoadModel(ctx, modelA); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("gen-3 LoadModel(A) after Snapshot = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if got := fakeOMLXLoadPosts(t, b); got != 0 {
			t.Fatalf("gen-3 load POSTs after Snapshot while modelA fenced = %d, want 0", got)
		}

		// Sibling model on gen 3 MUST remain unblocked.
		if err := b.UnloadModel(ctx, modelB); err != nil {
			t.Fatalf("gen-3 UnloadModel(B) blocked by modelA HTTP 202 fence: %v", err)
		}
		if err := b.LoadModel(ctx, modelB); err != nil {
			t.Fatalf("gen-3 LoadModel(B) blocked by modelA HTTP 202 fence: %v", err)
		}
		loadsAfterModelB := fakeOMLXLoadPosts(t, b)

		// Let the queued unload commit on gen 3 and verify modelA flips idle while
		// remaining fenced for gen 3's lifetime (zero extra load POSTs).
		commitQueuedUnloadOnce()
		select {
		case fwdErr := <-queuedUnloadErrCh:
			t.Fatalf("queued HTTP 202 unload forward failed on gen 3: %v", fwdErr)
		case <-queuedUnloadCommitted:
		case <-time.After(5 * time.Second):
			t.Fatal("queued HTTP 202 unload never committed on gen 3")
		}
		afterCommitSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil {
			t.Fatalf("gen-3 Snapshot after queued unload committed: %v", err)
		}
		if row := modelState(afterCommitSnap, modelA); row == nil || row.State != "idle" {
			t.Fatalf("gen-3 modelA state after queued unload committed = %+v, want idle", row)
		}
		if err := b.LoadModel(ctx, modelA); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("gen-3 LoadModel(A) after queued unload committed = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if got := fakeOMLXLoadPosts(t, b); got != loadsAfterModelB {
			t.Fatalf("unexpected gen-3 load POST while fenced: before=%d after=%d", loadsAfterModelB, got)
		}

		// Replacement process restart (gen 3 -> 4 -> 5) cleanly clears gen 3's
		// unsettled cancel-unload fence so modelA loads and stays loaded.
		if err := b.Stop(ctx); err != nil {
			t.Fatalf("Stop gen 3: %v", err)
		}
		if err := b.Start(ctx, env); err != nil {
			t.Fatalf("Start gen 5 on same port: %v", err)
		}
		waitFor(t, "gen 5 healthy on same port", func() bool {
			c, cCancel := context.WithTimeout(ctx, time.Second)
			defer cCancel()
			return b.Healthy(c)
		})
		gen5, _ := b.ProcessGenerationAndExited()
		if gen5 != 5 {
			t.Fatalf("post-recovery generation = %d, want 5", gen5)
		}
		b.mu.Lock()
		fencedGen5 := b.hasPendingCancelUnloadLocked(modelA, modelA, gen5)
		remainingCancels := len(b.cancelUnloads)
		b.mu.Unlock()
		if fencedGen5 || remainingCancels != 0 {
			t.Fatalf("gen 5 unexpectedly retained cancel-unload fence: fenced=%v remaining=%d", fencedGen5, remainingCancels)
		}
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("gen-5 UnloadModel(A) = %v, want nil", err)
		}
		if err := b.LoadModel(ctx, modelA); err != nil {
			t.Fatalf("gen-5 LoadModel(A) = %v, want nil", err)
		}
		if got := fakeOMLXLoadPosts(t, b); got != 1 {
			t.Fatalf("gen-5 load POSTs = %d, want 1", got)
		}
		finalSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil {
			t.Fatalf("final gen-5 Snapshot: %v", err)
		}
		if row := modelState(finalSnap, modelA); row == nil || row.State != "loaded" {
			t.Fatalf("final gen-5 modelA state = %+v, want loaded", row)
		}
	})

	t.Run("eof_lost_response_cancel_unload_fences_replacement_until_process_exit", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_TWO_MODELS": "1",
			"LINGER_FAKE_OMLX_HOLD_LOAD":  "2",
			"GORACE":                      "atexit_sleep_ms=0",
		})
		b.mu.Lock()
		b.cfg.AsyncLoadTimeout = 80 * time.Millisecond
		b.loadPollInterval = 10 * time.Millisecond
		b.mu.Unlock()

		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 2 {
			t.Fatalf("initial snapshot: err=%v models=%+v", err, snap.Models)
		}
		modelA := snap.Models[0].ID
		modelB := snap.Models[1].ID
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("initial unload A: %v", err)
		}
		if err := b.UnloadModel(ctx, modelB); err != nil {
			t.Fatalf("initial unload B: %v", err)
		}
		gen1, _ := b.ProcessGenerationAndExited()
		if gen1 != 1 {
			t.Fatalf("initial generation = %d, want 1", gen1)
		}

		var (
			emulateDualUnsupported atomic.Bool
			holdCancelUnload       atomic.Bool
		)
		emulateDualUnsupported.Store(true)
		holdCancelUnload.Store(true)
		cancelUnloadEntered := make(chan struct{})
		cancelUnloadRelease := make(chan struct{})
		commitQueuedUnload := make(chan struct{})
		abortQueuedUnload := make(chan struct{})
		queuedUnloadCommitted := make(chan struct{})
		queuedUnloadErrCh := make(chan error, 1)
		markCancelEntered := sync.OnceFunc(func() { close(cancelUnloadEntered) })
		releaseCancelUnload := sync.OnceFunc(func() { close(cancelUnloadRelease) })
		commitQueuedUnloadOnce := sync.OnceFunc(func() { close(commitQueuedUnload) })
		abortQueuedUnloadOnce := sync.OnceFunc(func() { close(abortQueuedUnload) })
		markQueuedUnloadCommitted := sync.OnceFunc(func() { close(queuedUnloadCommitted) })
		var (
			fwdMu      sync.Mutex
			fwdAborted bool
			fwdWG      sync.WaitGroup
		)
		defer func() {
			fwdMu.Lock()
			fwdAborted = true
			fwdMu.Unlock()
			releaseCancelUnload()
			abortQueuedUnloadOnce()
			fwdWG.Wait()
		}()

		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.client = &http.Client{
			Timeout: 10 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if emulateDualUnsupported.Load() {
					switch r.URL.Path {
					case "/v1/models/status", "/admin/api/models":
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusNotFound,
							Body:       http.NoBody,
						}, nil
					case "/v1/models":
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Body:       io.NopCloser(bytes.NewBufferString(`{"data":[]}`)),
						}, nil
					}
				}
				if strings.HasSuffix(r.URL.Path, "/unload") && holdCancelUnload.CompareAndSwap(true, false) {
					markCancelEntered()
					<-cancelUnloadRelease
					// Emulate the same-port replacement server queueing the delayed
					// gen-1 cancel-unload and dropping the connection (EOF / lost response).
					spec, snapErr := snapshotHTTPRequestForForwarding(r)
					fwdMu.Lock()
					if !fwdAborted {
						fwdWG.Add(1)
						go func() {
							defer fwdWG.Done()
							select {
							case <-commitQueuedUnload:
							case <-abortQueuedUnload:
								return
							}
							if snapErr != nil {
								queuedUnloadErrCh <- snapErr
								return
							}
							if err := executeDetachedHTTPRequest2xx(baseTransport, spec, 5*time.Second); err != nil {
								queuedUnloadErrCh <- err
								return
							}
							markQueuedUnloadCommitted()
						}()
					}
					fwdMu.Unlock()
					return nil, io.EOF
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		// Trigger gen-1 HTTP 202 async load + dual-unsupported cancel-unload POST.
		if err := b.LoadModel(ctx, modelA); !errors.Is(err, errOMLXStatusUnsupported) {
			t.Fatalf("gen-1 LoadModel(A) = %v, want errOMLXStatusUnsupported", err)
		}
		select {
		case <-cancelUnloadEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("gen-1 cancel-unload POST never entered transport")
		}

		// Managed same-port restart (gen 1 -> 2 -> 3) while gen-1 cancel-unload is in flight.
		emulateDualUnsupported.Store(false)
		if err := b.Stop(ctx); err != nil {
			t.Fatalf("Stop gen 1: %v", err)
		}
		b.mu.Lock()
		delete(b.startEnv, "LINGER_FAKE_OMLX_HOLD_LOAD")
		env := b.startEnv
		b.mu.Unlock()
		if err := b.Start(ctx, env); err != nil {
			t.Fatalf("Start gen 3 on same port: %v", err)
		}
		waitFor(t, "gen 3 healthy on same port", func() bool {
			c, cCancel := context.WithTimeout(ctx, time.Second)
			defer cCancel()
			return b.Healthy(c)
		})
		gen3, _ := b.ProcessGenerationAndExited()
		if gen3 != 3 {
			t.Fatalf("restarted generation = %d, want 3", gen3)
		}
		waitForZeroAsyncLoadTrackers(t)

		b.mu.Lock()
		cancelSeqBefore := b.latestCancelUnloadSeqLocked(modelA, modelA)
		b.mu.Unlock()

		// Hammer concurrent gen-3 LoadModel(modelA) calls right across the EOF return
		// to prove zero window between clearing inflightCancelUnloads and carrying
		// the unsettled cancel fence into gen 3.
		var (
			stopHammer atomic.Bool
			wg         sync.WaitGroup
		)
		hammerErrCh := make(chan string, 64)
		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for !stopHammer.Load() {
					if loadErr := b.LoadModel(ctx, modelA); !errors.Is(loadErr, ErrOMLXAsyncLoadUnconfirmed) {
						select {
						case hammerErrCh <- fmt.Sprintf("concurrent gen-3 LoadModel(A) = %v, want ErrOMLXAsyncLoadUnconfirmed", loadErr):
						default:
						}
						return
					}
				}
			}()
		}

		releaseCancelUnload()
		waitFor(t, "in-flight cancel-unload EOF returned", func() bool {
			b.mu.Lock()
			defer b.mu.Unlock()
			return len(b.inflightCancelUnloads) == 0
		})
		stopHammer.Store(true)
		wg.Wait()
		select {
		case hammerErr := <-hammerErrCh:
			t.Fatal(hammerErr)
		default:
		}

		// Gen 3 MUST keep modelA fenced after EOF returned, with 0 load POSTs.
		b.mu.Lock()
		stillFenced := b.hasPendingCancelUnloadLocked(modelA, modelA, gen3)
		cancelSeqAfter := b.latestCancelUnloadSeqLocked(modelA, modelA)
		b.mu.Unlock()
		if !stillFenced {
			t.Fatal("gen-3 cancel-unload fence dropped after EOF return")
		}
		if cancelSeqAfter <= cancelSeqBefore {
			t.Fatalf("cancelUnloadSeq did not advance: before=%d after=%d", cancelSeqBefore, cancelSeqAfter)
		}
		if err := b.LoadModel(ctx, modelA); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("gen-3 LoadModel(A) after EOF = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if err := b.UnloadModel(ctx, modelA); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("gen-3 UnloadModel(A) after EOF = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if got := fakeOMLXLoadPosts(t, b); got != 0 {
			t.Fatalf("gen-3 load POSTs while modelA fenced after EOF = %d, want 0", got)
		}
		if _, _, err := b.Snapshot(ctx, time.Now()); err != nil {
			t.Fatalf("gen-3 Snapshot while modelA fenced: %v", err)
		}
		if err := b.LoadModel(ctx, modelA); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("gen-3 LoadModel(A) after Snapshot = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if got := fakeOMLXLoadPosts(t, b); got != 0 {
			t.Fatalf("gen-3 load POSTs after Snapshot while modelA fenced = %d, want 0", got)
		}

		// Sibling model on gen 3 MUST remain unblocked.
		if err := b.UnloadModel(ctx, modelB); err != nil {
			t.Fatalf("gen-3 UnloadModel(B) blocked by modelA EOF fence: %v", err)
		}
		if err := b.LoadModel(ctx, modelB); err != nil {
			t.Fatalf("gen-3 LoadModel(B) blocked by modelA EOF fence: %v", err)
		}
		loadsAfterModelB := fakeOMLXLoadPosts(t, b)

		// Commit the queued unload on gen 3 and verify modelA flips idle while
		// staying fenced for gen 3's lifetime.
		commitQueuedUnloadOnce()
		select {
		case fwdErr := <-queuedUnloadErrCh:
			t.Fatalf("queued EOF unload forward failed on gen 3: %v", fwdErr)
		case <-queuedUnloadCommitted:
		case <-time.After(5 * time.Second):
			t.Fatal("queued EOF unload never committed on gen 3")
		}
		afterCommitSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil {
			t.Fatalf("gen-3 Snapshot after queued unload committed: %v", err)
		}
		if row := modelState(afterCommitSnap, modelA); row == nil || row.State != "idle" {
			t.Fatalf("gen-3 modelA state after queued unload committed = %+v, want idle", row)
		}
		if err := b.LoadModel(ctx, modelA); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
			t.Fatalf("gen-3 LoadModel(A) after queued unload committed = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
		}
		if got := fakeOMLXLoadPosts(t, b); got != loadsAfterModelB {
			t.Fatalf("unexpected gen-3 load POST while fenced: before=%d after=%d", loadsAfterModelB, got)
		}

		// Unexpected replacement process exit clears gen 3's fence automatically,
		// and LoadModel(modelA) auto-restarts gen 4 and loads cleanly.
		b.mu.Lock()
		gen3Cmd := b.cmd
		b.mu.Unlock()
		if err := killOMLXGroup(gen3Cmd); err != nil {
			t.Fatalf("kill gen 3 process: %v", err)
		}
		waitFor(t, "gen 3 exited and cleared cancel-unload fence", func() bool {
			b.mu.Lock()
			defer b.mu.Unlock()
			return !b.running && !b.hasPendingCancelUnloadLocked(modelA, modelA, 0) && len(b.cancelUnloads) == 0
		})
		if err := b.LoadModel(ctx, modelA); err != nil {
			t.Fatalf("post-exit auto-restart LoadModel(A) = %v, want nil", err)
		}
		gen4, _ := b.ProcessGenerationAndExited()
		if gen4 != 4 {
			t.Fatalf("auto-restarted generation = %d, want 4", gen4)
		}
		if got := fakeOMLXLoadPosts(t, b); got != 1 {
			t.Fatalf("gen-4 load POSTs after auto-restart = %d, want 1", got)
		}
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("gen-4 UnloadModel(A) = %v, want nil", err)
		}
		if err := b.LoadModel(ctx, modelA); err != nil {
			t.Fatalf("gen-4 reload LoadModel(A) = %v, want nil", err)
		}
		if got := fakeOMLXLoadPosts(t, b); got != 2 {
			t.Fatalf("gen-4 load POSTs after reload = %d, want 2", got)
		}
		finalSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil {
			t.Fatalf("final gen-4 Snapshot: %v", err)
		}
		if row := modelState(finalSnap, modelA); row == nil || row.State != "loaded" {
			t.Fatalf("final gen-4 modelA state = %+v, want loaded", row)
		}
	})

	t.Run("conn_refused_before_replacement_does_not_stick_fence", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_HOLD_LOAD": "2",
			"GORACE":                     "atexit_sleep_ms=0",
		})
		b.mu.Lock()
		b.cfg.AsyncLoadTimeout = 80 * time.Millisecond
		b.loadPollInterval = 10 * time.Millisecond
		b.mu.Unlock()

		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 1 {
			t.Fatalf("initial snapshot: err=%v models=%+v", err, snap.Models)
		}
		modelA := snap.Models[0].ID
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("initial unload A: %v", err)
		}

		var (
			emulateDualUnsupported atomic.Bool
			holdCancelUnload       atomic.Bool
		)
		emulateDualUnsupported.Store(true)
		holdCancelUnload.Store(true)
		cancelUnloadEntered := make(chan struct{})
		cancelUnloadRelease := make(chan struct{})
		markCancelEntered := sync.OnceFunc(func() { close(cancelUnloadEntered) })
		releaseCancelUnload := sync.OnceFunc(func() { close(cancelUnloadRelease) })
		defer releaseCancelUnload()

		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.client = &http.Client{
			Timeout: 10 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if emulateDualUnsupported.Load() {
					switch r.URL.Path {
					case "/v1/models/status", "/admin/api/models":
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusNotFound,
							Body:       http.NoBody,
						}, nil
					case "/v1/models":
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Body:       io.NopCloser(bytes.NewBufferString(`{"data":[]}`)),
						}, nil
					}
				}
				if strings.HasSuffix(r.URL.Path, "/unload") && holdCancelUnload.CompareAndSwap(true, false) {
					markCancelEntered()
					<-cancelUnloadRelease
					return nil, fmt.Errorf("dial tcp: %w", syscall.ECONNREFUSED)
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		if err := b.LoadModel(ctx, modelA); !errors.Is(err, errOMLXStatusUnsupported) {
			t.Fatalf("gen-1 LoadModel(A) = %v, want errOMLXStatusUnsupported", err)
		}
		select {
		case <-cancelUnloadEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("gen-1 cancel-unload POST never entered transport")
		}

		// Restart gen 3 on the same port while gen-1 cancel-unload fails with
		// connection refused (never reached any listener).
		emulateDualUnsupported.Store(false)
		if err := b.Stop(ctx); err != nil {
			t.Fatalf("Stop gen 1: %v", err)
		}
		b.mu.Lock()
		delete(b.startEnv, "LINGER_FAKE_OMLX_HOLD_LOAD")
		env := b.startEnv
		b.mu.Unlock()
		if err := b.Start(ctx, env); err != nil {
			t.Fatalf("Start gen 3 on same port: %v", err)
		}
		waitFor(t, "gen 3 healthy on same port", func() bool {
			c, cCancel := context.WithTimeout(ctx, time.Second)
			defer cCancel()
			return b.Healthy(c)
		})
		gen3, _ := b.ProcessGenerationAndExited()
		if gen3 != 3 {
			t.Fatalf("restarted generation = %d, want 3", gen3)
		}
		waitForZeroAsyncLoadTrackers(t)

		releaseCancelUnload()
		waitFor(t, "connection-refused cancel-unload cleaned up without sticking fence", func() bool {
			b.mu.Lock()
			defer b.mu.Unlock()
			return len(b.inflightCancelUnloads) == 0 && len(b.cancelUnloads) == 0 && !b.hasPendingCancelUnloadLocked(modelA, modelA, gen3)
		})

		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("gen-3 UnloadModel(A) after connection refused = %v, want nil", err)
		}
		if err := b.LoadModel(ctx, modelA); err != nil {
			t.Fatalf("gen-3 LoadModel(A) after connection refused = %v, want nil", err)
		}
		if got := fakeOMLXLoadPosts(t, b); got != 1 {
			t.Fatalf("gen-3 load POSTs = %d, want 1", got)
		}
		finalSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil {
			t.Fatalf("final gen-3 Snapshot: %v", err)
		}
		if row := modelState(finalSnap, modelA); row == nil || row.State != "loaded" {
			t.Fatalf("final gen-3 modelA state = %+v, want loaded", row)
		}
	})
}

type asyncBindingPauseContext struct {
	context.Context
	onLookup func()
}

func (c *asyncBindingPauseContext) Value(key any) any {
	if _, ok := key.(asyncBindingCtxKey); ok && c.onLookup != nil {
		c.onLookup()
	}
	return c.Context.Value(key)
}

func TestOMLXUnexpectedCrashBeforeDialCancelsInFlightRequestAndPreventsStaleLoad(t *testing.T) {
	t.Run("crash_before_dial_cancels_registered_request_and_blocks_stale_post", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_TWO_MODELS": "1",
			"GORACE":                      "atexit_sleep_ms=0",
		})

		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 2 {
			t.Fatalf("initial snapshot: err=%v models=%+v", err, snap.Models)
		}
		modelA := snap.Models[0].ID
		modelB := snap.Models[1].ID
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("initial unload A: %v", err)
		}
		if err := b.UnloadModel(ctx, modelB); err != nil {
			t.Fatalf("initial unload B: %v", err)
		}

		getConnPaused := make(chan struct{})
		releaseGetConn := make(chan struct{})
		markGetConnPaused := sync.OnceFunc(func() { close(getConnPaused) })
		unpauseGetConn := sync.OnceFunc(func() { close(releaseGetConn) })
		defer unpauseGetConn()

		var pausedOnce atomic.Bool
		ctxA := httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
			GetConn: func(string) {
				// Pause only on the admitted load POST (not the pre-admission /health check).
				if !b.PendingAsyncLoad(modelA) {
					return
				}
				if pausedOnce.CompareAndSwap(true, false) {
					markGetConnPaused()
					<-releaseGetConn
				}
			},
		})
		pausedOnce.Store(true)

		errACh := make(chan error, 1)
		go func() { errACh <- b.LoadModel(ctxA, modelA) }()

		select {
		case <-getConnPaused:
		case <-time.After(5 * time.Second):
			t.Fatal("Request A never reached httptrace.GetConn before dial")
		}

		b.mu.Lock()
		registeredBeforeCrash := len(b.inflightCancels)
		b.mu.Unlock()
		if registeredBeforeCrash != 1 {
			t.Fatalf("registered managed requests before crash = %d, want 1", registeredBeforeCrash)
		}

		// Unplanned crash (NOT deliberate Stop): wait goroutine must cancel and
		// remove all registered requests for the exited generation immediately.
		killManagedProcess(t, b)

		b.mu.Lock()
		registeredImmediatelyAfterCrash := len(b.inflightCancels)
		b.mu.Unlock()
		if registeredImmediatelyAfterCrash != 0 {
			t.Fatalf("registered managed requests immediately after crash = %d, want 0", registeredImmediatelyAfterCrash)
		}

		// LoadModel(B) recovers the replacement process on the same port.
		if err := b.LoadModel(ctx, modelB); err != nil {
			t.Fatalf("LoadModel(B) recovery after crash: %v", err)
		}
		b.mu.Lock()
		registeredAfterRestart := len(b.inflightCancels)
		b.mu.Unlock()
		if registeredAfterRestart != 0 {
			t.Fatalf("registeredAfterRestart = %d, want 0", registeredAfterRestart)
		}

		// Ensure modelA is idle on the replacement process, then unpause stale Request A.
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("UnloadModel(A) on replacement process: %v", err)
		}
		loadsBeforeRelease := fakeOMLXLoadPosts(t, b)

		unpauseGetConn()
		select {
		case errA := <-errACh:
			if errA == nil {
				t.Fatal("stale Request A returned nil after crash and restart, want termination error")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("stale Request A did not finish after GetConn release")
		}

		staleLoads := fakeOMLXLoadPosts(t, b) - loadsBeforeRelease
		if staleLoads != 0 {
			t.Fatalf("stale_loads = %d, want 0", staleLoads)
		}
		finalSnap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil {
			t.Fatalf("final Snapshot: %v", err)
		}
		if row := modelState(finalSnap, modelA); row == nil || row.State != "idle" {
			t.Fatalf("modelA state after stale Request A released = %+v, want idle", row)
		}
		if row := modelState(finalSnap, modelB); row == nil || row.State != "loaded" {
			t.Fatalf("modelB state = %+v, want loaded", row)
		}
	})

	t.Run("delayed_stale_a8_get_across_restart_never_puts_or_poisons_new_gen", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_TWO_MODELS": "1",
			"GORACE":                      "atexit_sleep_ms=0",
		})
		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 2 {
			t.Fatalf("initial snapshot: err=%v models=%+v", err, snap.Models)
		}
		modelA := snap.Models[0].ID
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("initial unload A: %v", err)
		}

		b.mu.Lock()
		b.goosOverride = "darwin"
		b.goarchOverride = "arm64"
		b.hostBrandFn = func() string { return "Apple M5 Max" }
		b.configModelTypes[modelA] = "qwen3_5"
		b.mu.Unlock()

		getEntered := make(chan struct{})
		releaseGet := make(chan struct{})
		markGetEntered := sync.OnceFunc(func() { close(getEntered) })
		unpauseGet := sync.OnceFunc(func() { close(releaseGet) })
		defer unpauseGet()

		var (
			holdFirstGet   atomic.Bool
			afterRestart   atomic.Bool
			newGenGetCount atomic.Int32
			newGenPutCount atomic.Int32
		)
		holdFirstGet.Store(true)

		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.client = &http.Client{
			Timeout: 10 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/settings") {
					if holdFirstGet.CompareAndSwap(true, false) {
						markGetEntered()
						<-releaseGet
						// Delayed gen-1 GET returns ANE=false AFTER gen-2 is running.
						return &http.Response{
							Request:    r,
							StatusCode: http.StatusOK,
							Header:     http.Header{"Content-Type": []string{"application/json"}},
							Body:       io.NopCloser(strings.NewReader(`{"qwen35_ane_prefill_enabled":false}`)),
						}, nil
					}
					if afterRestart.Load() {
						newGenGetCount.Add(1)
					}
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(strings.NewReader(`{"qwen35_ane_prefill_enabled":false}`)),
					}, nil
				}
				if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings") {
					if afterRestart.Load() {
						newGenPutCount.Add(1)
					}
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(strings.NewReader(`{"status":"ok"}`)),
					}, nil
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		loadErrCh := make(chan error, 1)
		go func() { loadErrCh <- b.LoadModel(ctx, modelA) }()

		select {
		case <-getEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("gen-1 A8 settings GET never entered transport")
		}

		// Crash gen 1 and restart gen 2 on the same port while gen-1 GET is held.
		killManagedProcess(t, b)
		b.mu.Lock()
		env := b.startEnv
		b.mu.Unlock()
		if err := b.Start(ctx, env); err != nil {
			t.Fatalf("Start gen 2 on same port: %v", err)
		}
		waitFor(t, "gen 2 healthy on same port", func() bool {
			c, cCancel := context.WithTimeout(ctx, time.Second)
			defer cCancel()
			return b.Healthy(c)
		})
		afterRestart.Store(true)

		// Unpause the delayed gen-1 ANE=false GET response.
		unpauseGet()
		select {
		case loadErr := <-loadErrCh:
			if loadErr == nil {
				t.Fatal("gen-1 LoadModel returned nil across restart, want termination error")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("gen-1 LoadModel hung after delayed A8 GET returned")
		}

		if gotGets := newGenGetCount.Load(); gotGets != 0 {
			t.Fatalf("newGenGetCount = %d, want 0", gotGets)
		}
		if gotPuts := newGenPutCount.Load(); gotPuts != 0 {
			t.Fatalf("newGenPutCount = %d, want 0 (stale gen-1 A8 GET leaked PUT into gen 2)", gotPuts)
		}
		b.mu.Lock()
		attempted := b.attemptedA8Models[modelA]
		tuned := b.tunedA8Models[modelA]
		registered := len(b.inflightCancels)
		b.mu.Unlock()
		if attempted || tuned || registered != 0 {
			t.Fatalf("stale gen-1 A8 GET polluted gen 2 state: attempted=%v tuned=%v registered=%d", attempted, tuned, registered)
		}
	})

	t.Run("direct_ensure_a8_delayed_get_across_restart_never_puts", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"GORACE": "atexit_sleep_ms=0",
		})
		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 1 {
			t.Fatalf("initial snapshot: err=%v models=%+v", err, snap.Models)
		}
		modelA := snap.Models[0].ID

		getEntered := make(chan struct{})
		releaseGet := make(chan struct{})
		markGetEntered := sync.OnceFunc(func() { close(getEntered) })
		unpauseGet := sync.OnceFunc(func() { close(releaseGet) })
		defer unpauseGet()

		var (
			holdFirstGet atomic.Bool
			afterRestart atomic.Bool
			newGenPuts   atomic.Int32
		)
		holdFirstGet.Store(true)

		baseTransport := b.client.Transport
		if baseTransport == nil {
			baseTransport = http.DefaultTransport
		}
		b.client = &http.Client{
			Timeout: 10 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/settings") && holdFirstGet.CompareAndSwap(true, false) {
					markGetEntered()
					<-releaseGet
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(strings.NewReader(`{"qwen35_ane_prefill_enabled":false}`)),
					}, nil
				}
				if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings") {
					if afterRestart.Load() {
						newGenPuts.Add(1)
					}
					return &http.Response{
						Request:    r,
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(strings.NewReader(`{"status":"ok"}`)),
					}, nil
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		errCh := make(chan error, 1)
		go func() {
			errCh <- b.ensureA8PrefillForHost(ctx, modelA, "qwen3_5", "darwin", "arm64", "Apple M5 Max")
		}()

		select {
		case <-getEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("direct ensureA8PrefillForHost GET never entered transport")
		}

		killManagedProcess(t, b)
		b.mu.Lock()
		env := b.startEnv
		b.mu.Unlock()
		if err := b.Start(ctx, env); err != nil {
			t.Fatalf("Start gen 2 on same port: %v", err)
		}
		waitFor(t, "gen 2 healthy on same port", func() bool {
			c, cCancel := context.WithTimeout(ctx, time.Second)
			defer cCancel()
			return b.Healthy(c)
		})
		afterRestart.Store(true)

		unpauseGet()
		select {
		case ensureErr := <-errCh:
			if ensureErr == nil {
				t.Fatal("stale ensureA8PrefillForHost returned nil across restart, want termination error")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("ensureA8PrefillForHost hung after delayed GET release")
		}
		if gotPuts := newGenPuts.Load(); gotPuts != 0 {
			t.Fatalf("newGenPuts = %d, want 0", gotPuts)
		}
		b.mu.Lock()
		tuned := b.tunedA8Models[modelA]
		registered := len(b.inflightCancels)
		b.mu.Unlock()
		if tuned || registered != 0 {
			t.Fatalf("stale direct A8 GET polluted gen 2: tuned=%v registered=%d", tuned, registered)
		}
	})
}

func TestOMLXLoadAdmissionBindsGenerationAndBaseURLAtomically(t *testing.T) {
	t.Run("port_rotation_at_async_binding_never_pairs_new_gen_with_old_port", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		b := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"GORACE": "atexit_sleep_ms=0",
		})
		snap, _, err := b.Snapshot(ctx, time.Now())
		if err != nil || len(snap.Models) != 1 {
			t.Fatalf("initial snapshot: err=%v models=%+v", err, snap.Models)
		}
		modelA := snap.Models[0].ID
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("initial unload A: %v", err)
		}
		oldPort := b.Config().Port
		gen1, _ := b.ProcessGenerationAndExited()
		if gen1 != 1 {
			t.Fatalf("initial generation = %d, want 1", gen1)
		}

		pausedAtBinding := make(chan struct{})
		releaseBinding := make(chan struct{})
		markPaused := sync.OnceFunc(func() { close(pausedAtBinding) })
		unpauseBinding := sync.OnceFunc(func() { close(releaseBinding) })
		defer unpauseBinding()

		slot := &asyncLoadBindingSlot{}
		var pauseOnce atomic.Bool
		pauseOnce.Store(true)
		boundCtx := &asyncBindingPauseContext{
			Context: context.WithValue(ctx, asyncBindingCtxKey{}, slot),
			onLookup: func() {
				if pauseOnce.CompareAndSwap(true, false) {
					markPaused()
					<-releaseBinding
				}
			},
		}

		loadErrCh := make(chan error, 1)
		go func() { loadErrCh <- b.LoadModel(boundCtx, modelA) }()

		select {
		case <-pausedAtBinding:
		case <-time.After(5 * time.Second):
			t.Fatal("LoadModel never reached asyncBindingCtxKey lookup")
		}

		// Stop gen 1 on oldPort, bind a spy HTTP server on oldPort to catch any
		// stale-port POST, and start gen 3 on a brand-new port.
		if err := b.Stop(ctx); err != nil {
			t.Fatalf("Stop gen 1: %v", err)
		}
		var oldPortPosts atomic.Int32
		spyLn, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", oldPort))
		if err != nil {
			t.Fatalf("rebind spy listener on oldPort %d: %v", oldPort, err)
		}
		spySrv := &http.Server{
			ReadHeaderTimeout: 5 * time.Second,
			Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/load") {
					oldPortPosts.Add(1)
				}
				w.WriteHeader(http.StatusOK)
				_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
			}),
		}
		go func() { _ = spySrv.Serve(spyLn) }()
		defer func() {
			shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer shutdownCancel()
			_ = spySrv.Shutdown(shutdownCtx)
		}()

		newPort := freeLoopbackPort(t)
		newBaseURL := fmt.Sprintf("http://127.0.0.1:%d", newPort)
		telemetry2, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{BaseURL: newBaseURL})
		if err != nil {
			t.Fatalf("NewOMLXTelemetryClient(newPort): %v", err)
		}
		b.mu.Lock()
		b.cfg.Port = newPort
		b.baseURL = newBaseURL
		b.telemetry = telemetry2
		env := b.startEnv
		b.mu.Unlock()
		if err := b.Start(ctx, env); err != nil {
			t.Fatalf("Start gen 3 on newPort: %v", err)
		}
		waitFor(t, "gen 3 healthy on newPort", func() bool {
			c, cCancel := context.WithTimeout(ctx, time.Second)
			defer cCancel()
			return b.Healthy(c)
		})
		gen3, _ := b.ProcessGenerationAndExited()
		if gen3 != 3 {
			t.Fatalf("rotated generation = %d, want 3", gen3)
		}
		if err := b.UnloadModel(ctx, modelA); err != nil {
			t.Fatalf("UnloadModel(A) on gen 3: %v", err)
		}

		// Release the paused LoadModel: gen 3 must bind atomically to newBaseURL,
		// sending 0 POSTs to oldPort and 1 POST to newPort.
		unpauseBinding()
		select {
		case loadErr := <-loadErrCh:
			if loadErr != nil {
				t.Fatalf("LoadModel after port rotation = %v, want nil on gen 3 newPort", loadErr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("LoadModel hung after releasing asyncBindingCtxKey")
		}

		if gotOld := oldPortPosts.Load(); gotOld != 0 {
			t.Fatalf("oldPort POST = %d, want 0 (gen 3 bound to stale oldPort)", gotOld)
		}
		if gotNew := fakeOMLXLoadPosts(t, b); gotNew != 1 {
			t.Fatalf("newPort POST = %d, want 1", gotNew)
		}
		if slot.gen != gen3 {
			t.Fatalf("slot.gen = %d, want %d", slot.gen, gen3)
		}
	})

	t.Run("port_rotation_after_admission_rejects_stale_baseurl_before_post", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		var oldPortPosts, newPortPosts atomic.Int32
		getEntered := make(chan struct{})
		releaseGet := make(chan struct{})
		markGetEntered := sync.OnceFunc(func() { close(getEntered) })
		unpauseGet := sync.OnceFunc(func() { close(releaseGet) })
		defer unpauseGet()

		oldSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/settings"):
				markGetEntered()
				<-releaseGet
				w.WriteHeader(http.StatusOK)
				_, _ = fmt.Fprint(w, `{"qwen35_ane_prefill_enabled":false}`)
			case strings.HasSuffix(r.URL.Path, "/load"):
				oldPortPosts.Add(1)
				w.WriteHeader(http.StatusOK)
				_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer oldSrv.Close()

		newSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/load") {
				newPortPosts.Add(1)
			}
			w.WriteHeader(http.StatusOK)
			_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
		}))
		defer newSrv.Close()

		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:            oldSrv.URL,
			TotalMemoryBytes:   24 << 30,
			HostCPUBrandString: "Apple M5 Max",
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())
		b.mu.Lock()
		b.goosOverride = "darwin"
		b.goarchOverride = "arm64"
		b.mu.Unlock()

		loadErrCh := make(chan error, 1)
		go func() { loadErrCh <- b.LoadModel(ctx, "fake/Qwen3.5-Rotate") }()

		select {
		case <-getEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("settings GET never entered oldSrv")
		}

		// Rotate baseURL under b.mu even without bumping generation to prove
		// op.baseURL vs b.baseURL is validated atomically inside beginLoadPostRequest.
		b.mu.Lock()
		b.baseURL = newSrv.URL
		b.mu.Unlock()

		unpauseGet()
		select {
		case loadErr := <-loadErrCh:
			if !errors.Is(loadErr, errOMLXGenerationChanged) {
				t.Fatalf("LoadModel after post-admission baseURL rotation = %v, want errOMLXGenerationChanged", loadErr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("LoadModel hung after releasing settings GET")
		}
		if oldPortPosts.Load() != 0 || newPortPosts.Load() != 0 {
			t.Fatalf("load POSTs after baseURL rotation: old=%d new=%d, want 0 and 0", oldPortPosts.Load(), newPortPosts.Load())
		}
	})
}

func TestOMLXA8PrefillFailClosedOnMissingOrContradictoryANE(t *testing.T) {
	cases := []struct {
		name     string
		payload  string
		wantPuts int32
	}{
		{name: "empty_object", payload: `{}`, wantPuts: 0},
		{name: "empty_nested_settings", payload: `{"settings":{}}`, wantPuts: 0},
		{name: "missing_ane_with_other_setting", payload: `{"ttl_seconds":600}`, wantPuts: 0},
		{name: "null_qwen35_ane", payload: `{"qwen35_ane_prefill_enabled":null}`, wantPuts: 0},
		{name: "string_false_qwen35_ane", payload: `{"qwen35_ane_prefill_enabled":"false"}`, wantPuts: 0},
		{name: "int_zero_qwen35_ane", payload: `{"qwen35_ane_prefill_enabled":0}`, wantPuts: 0},
		{name: "nested_null_qwen35_ane", payload: `{"settings":{"qwen35_ane_prefill_enabled":null}}`, wantPuts: 0},
		{name: "contradictory_top_false_nested_true", payload: `{"qwen35_ane_prefill_enabled":false,"settings":{"qwen35_ane_prefill_enabled":true}}`, wantPuts: 0},
		{name: "contradictory_top_true_nested_false", payload: `{"qwen35_ane_prefill_enabled":true,"settings":{"qwen35_ane_prefill_enabled":false}}`, wantPuts: 0},
		{name: "contradictory_top_null_nested_false", payload: `{"qwen35_ane_prefill_enabled":null,"settings":{"qwen35_ane_prefill_enabled":false}}`, wantPuts: 0},
		{name: "contradictory_top_false_nested_null", payload: `{"qwen35_ane_prefill_enabled":false,"settings":{"qwen35_ane_prefill_enabled":null}}`, wantPuts: 0},
		{name: "malformed_nested_settings_non_object", payload: `{"qwen35_ane_prefill_enabled":false,"settings":"invalid"}`, wantPuts: 0},
		{name: "contradictory_ane_prefill_enabled_true", payload: `{"qwen35_ane_prefill_enabled":false,"ane_prefill_enabled":true}`, wantPuts: 0},
		{name: "contradictory_use_ane_true", payload: `{"qwen35_ane_prefill_enabled":false,"use_ane":true}`, wantPuts: 0},
		{name: "contradictory_ane_bool_true", payload: `{"qwen35_ane_prefill_enabled":false,"ane":true}`, wantPuts: 0},
		{name: "contradictory_ane_enabled_true", payload: `{"qwen35_ane_prefill_enabled":false,"ane_enabled":true}`, wantPuts: 0},
		{name: "contradictory_ane_prefill_object_enabled_true", payload: `{"qwen35_ane_prefill_enabled":false,"ane_prefill":{"enabled":true}}`, wantPuts: 0},
		{name: "contradictory_ane_prefill_object_non_bool", payload: `{"qwen35_ane_prefill_enabled":false,"ane_prefill":{"enabled":"false"}}`, wantPuts: 0},
		{name: "contradictory_use_ane_null", payload: `{"qwen35_ane_prefill_enabled":false,"use_ane":null}`, wantPuts: 0},
		{name: "missing_primary_only_use_ane_false", payload: `{"use_ane":false}`, wantPuts: 0},
		{name: "only_patch_available_no_explicit_false", payload: `{"ane_prefill":{"patch_available":true}}`, wantPuts: 0},
		{name: "explicit_true", payload: `{"qwen35_ane_prefill_enabled":true}`, wantPuts: 0},
		{name: "duplicate_top_level_qwen35_ane_true_then_false", payload: `{"qwen35_ane_prefill_enabled":true,"qwen35_ane_prefill_enabled":false}`, wantPuts: 0},
		{name: "duplicate_top_level_qwen35_ane_false_then_false", payload: `{"qwen35_ane_prefill_enabled":false,"qwen35_ane_prefill_enabled":false}`, wantPuts: 0},
		{name: "duplicate_top_level_qwen35_ane_case_variant", payload: `{"qwen35_ane_prefill_enabled":true,"QWEN35_ANE_PREFILL_ENABLED":false}`, wantPuts: 0},
		{name: "duplicate_top_level_qwen35_ane_case_variant_both_false", payload: `{"qwen35_ane_prefill_enabled":false,"QWEN35_ANE_PREFILL_ENABLED":false}`, wantPuts: 0},
		{name: "duplicate_top_level_qwen35_ane_unicode_escape", payload: `{"qwen35_ane_prefill_enabled":true,"\u0071wen35_ane_prefill_enabled":false}`, wantPuts: 0},
		{name: "duplicate_nested_settings_qwen35_ane_true_then_false", payload: `{"settings":{"qwen35_ane_prefill_enabled":true,"qwen35_ane_prefill_enabled":false}}`, wantPuts: 0},
		{name: "duplicate_nested_settings_qwen35_ane_case_variant", payload: `{"settings":{"qwen35_ane_prefill_enabled":true,"QWEN35_ANE_PREFILL_ENABLED":false}}`, wantPuts: 0},
		{name: "duplicate_settings_container_true_then_false", payload: `{"settings":{"qwen35_ane_prefill_enabled":true},"settings":{"qwen35_ane_prefill_enabled":false}}`, wantPuts: 0},
		{name: "duplicate_settings_container_case_variant", payload: `{"settings":{"qwen35_ane_prefill_enabled":true},"Settings":{"qwen35_ane_prefill_enabled":false}}`, wantPuts: 0},
		{name: "duplicate_use_ane_true_then_false", payload: `{"qwen35_ane_prefill_enabled":false,"use_ane":true,"use_ane":false}`, wantPuts: 0},
		{name: "duplicate_use_ane_case_variant", payload: `{"qwen35_ane_prefill_enabled":false,"use_ane":true,"USE_ANE":false}`, wantPuts: 0},
		{name: "duplicate_ane_prefill_enabled_true_then_false", payload: `{"qwen35_ane_prefill_enabled":false,"ane_prefill_enabled":true,"ane_prefill_enabled":false}`, wantPuts: 0},
		{name: "duplicate_ane_enabled_true_then_false", payload: `{"qwen35_ane_prefill_enabled":false,"ane_enabled":true,"ane_enabled":false}`, wantPuts: 0},
		{name: "duplicate_ane_bool_true_then_false", payload: `{"qwen35_ane_prefill_enabled":false,"ane":true,"ane":false}`, wantPuts: 0},
		{name: "duplicate_ane_prefill_object_true_then_false", payload: `{"qwen35_ane_prefill_enabled":false,"ane_prefill":{"enabled":true},"ane_prefill":{"enabled":false}}`, wantPuts: 0},
		{name: "duplicate_ane_prefill_nested_enabled_true_then_false", payload: `{"qwen35_ane_prefill_enabled":false,"ane_prefill":{"enabled":true,"enabled":false}}`, wantPuts: 0},
		{name: "duplicate_ane_prefill_nested_enabled_case_variant", payload: `{"qwen35_ane_prefill_enabled":false,"ane_prefill":{"enabled":true,"Enabled":false}}`, wantPuts: 0},
		{name: "duplicate_key_inside_nested_array_object", payload: `{"qwen35_ane_prefill_enabled":false,"entries":[{"flag":true,"flag":false}]}`, wantPuts: 0},
		{name: "explicit_top_level_false", payload: `{"qwen35_ane_prefill_enabled":false}`, wantPuts: 1},
		{name: "explicit_nested_false", payload: `{"settings":{"qwen35_ane_prefill_enabled":false}}`, wantPuts: 1},
		{name: "explicit_consistent_top_and_nested_false", payload: `{"qwen35_ane_prefill_enabled":false,"settings":{"qwen35_ane_prefill_enabled":false}}`, wantPuts: 1},
		{name: "explicit_consistent_all_ane_fields_false", payload: `{"qwen35_ane_prefill_enabled":false,"ane_prefill_enabled":false,"use_ane":false,"ane":false,"ane_prefill":{"patch_available":true,"enabled":false}}`, wantPuts: 1},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var putHits atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/api/status":
					_, _ = fmt.Fprint(w, `{"version":"0.8.9"}`)
				case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/settings"):
					_, _ = fmt.Fprint(w, tc.payload)
				case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
					putHits.Add(1)
					_, _ = fmt.Fprint(w, `{"status":"ok"}`)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()

			b, err := NewOMLXBackend(OMLXConfig{
				BaseURL:            srv.URL,
				APIKey:             "k",
				HostCPUBrandString: "Apple M5 Max",
			})
			if err != nil {
				t.Fatalf("NewOMLXBackend: %v", err)
			}
			defer b.Close(context.Background())

			if err := b.ensureA8PrefillForHost(context.Background(), "Qwen3.5-9B-MLX-4bit", "qwen3_5", "darwin", "arm64", "Apple M5 Max"); err != nil {
				t.Fatalf("ensureA8PrefillForHost(%s): %v", tc.name, err)
			}
			if got := putHits.Load(); got != tc.wantPuts {
				t.Fatalf("payload %s: A8 PUT count = %d, want %d", tc.payload, got, tc.wantPuts)
			}
		})
	}

	t.Run("fetch_model_settings_rejects_duplicate_json_keys", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprint(w, `{"qwen35_ane_prefill_enabled":true,"qwen35_ane_prefill_enabled":false}`)
		}))
		defer srv.Close()

		b, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, APIKey: "k"})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())

		if _, err := b.FetchModelSettings(context.Background(), "Qwen3.5-9B-MLX-4bit"); !errors.Is(err, errOMLXDuplicateSettingsKey) {
			t.Fatalf("FetchModelSettings duplicate key err = %v, want errOMLXDuplicateSettingsKey", err)
		}
	})

	t.Run("parse_state_rejects_case_duplicate_keys_in_map", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			settings map[string]any
		}{
			{
				name: "case_duplicate_primary",
				settings: map[string]any{
					"qwen35_ane_prefill_enabled": false,
					"QWEN35_ANE_PREFILL_ENABLED": false,
				},
			},
			{
				name: "case_duplicate_settings_container",
				settings: map[string]any{
					"settings": map[string]any{"qwen35_ane_prefill_enabled": false},
					"Settings": map[string]any{"qwen35_ane_prefill_enabled": false},
				},
			},
			{
				name: "case_duplicate_nested_ane_prefill_enabled",
				settings: map[string]any{
					"qwen35_ane_prefill_enabled": false,
					"ane_prefill": map[string]any{
						"enabled": false,
						"Enabled": false,
					},
				},
			},
		} {
			if got := parseOMLXANEPrefillState(tc.settings); got != omlxANEPrefillUnknown {
				t.Fatalf("%s: parseOMLXANEPrefillState = %v, want omlxANEPrefillUnknown", tc.name, got)
			}
		}
	})
}

func TestOMLXLoadModelPanicInHTTPTransportDoesNotLeakManagedRequestOrSlot(t *testing.T) {
	runExpectPanic := func(t *testing.T, wantNeedle string, fn func()) {
		t.Helper()
		var recovered any
		func() {
			defer func() {
				recovered = recover()
			}()
			fn()
		}()
		if recovered == nil {
			t.Fatalf("expected panic containing %q, got no panic", wantNeedle)
		}
		if !strings.Contains(fmt.Sprint(recovered), wantNeedle) {
			t.Fatalf("recovered panic = %v, want substring %q", recovered, wantNeedle)
		}
	}

	assertNoLeaks := func(t *testing.T, b *OMLXBackend, modelID string, wantUnconfirmed bool) {
		t.Helper()
		b.mu.Lock()
		inflight := len(b.inflightCancels)
		activeLoads := len(b.asyncLoads)
		b.mu.Unlock()
		if inflight != 0 {
			t.Fatalf("leaked managed requests: inflightCancels = %d, want 0", inflight)
		}
		if activeLoads != 0 || b.PendingAsyncLoad(modelID) {
			t.Fatalf("leaked load slot: activeLoads=%d pending=%v, want 0 and false", activeLoads, b.PendingAsyncLoad(modelID))
		}
		if gotUnconfirmed := b.hasUnconfirmedAsyncLoadTimeout(modelID, 0); gotUnconfirmed != wantUnconfirmed {
			t.Fatalf("hasUnconfirmedAsyncLoadTimeout = %v, want %v", gotUnconfirmed, wantUnconfirmed)
		}
	}

	t.Run("panic_during_settings_get", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		var loadPosts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/settings"):
				_, _ = fmt.Fprint(w, `{"qwen35_ane_prefill_enabled":false}`)
			case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
				_, _ = fmt.Fprint(w, `{"status":"ok"}`)
			case strings.HasSuffix(r.URL.Path, "/load"):
				loadPosts.Add(1)
				_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:            srv.URL,
			TotalMemoryBytes:   24 << 30,
			HostCPUBrandString: "Apple M5 Max",
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())
		b.mu.Lock()
		b.goosOverride = "darwin"
		b.goarchOverride = "arm64"
		b.mu.Unlock()

		var panicOnce atomic.Bool
		panicOnce.Store(true)
		baseTransport := b.client.Transport
		b.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/settings") && panicOnce.CompareAndSwap(true, false) {
					panic("injected panic during settings GET")
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		const modelID = "fake/Qwen3.5-PanicGet"
		runExpectPanic(t, "injected panic during settings GET", func() {
			_ = b.LoadModel(ctx, modelID)
		})
		assertNoLeaks(t, b, modelID, false)

		if err := b.LoadModel(ctx, modelID); err != nil {
			t.Fatalf("follow-up LoadModel after GET panic = %v, want nil", err)
		}
		if got := loadPosts.Load(); got != 1 {
			t.Fatalf("loadPosts = %d, want 1", got)
		}
	})

	t.Run("panic_during_settings_put", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		var loadPosts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/settings"):
				_, _ = fmt.Fprint(w, `{"qwen35_ane_prefill_enabled":false}`)
			case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
				_, _ = fmt.Fprint(w, `{"status":"ok"}`)
			case strings.HasSuffix(r.URL.Path, "/load"):
				loadPosts.Add(1)
				_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		b, err := NewOMLXBackend(OMLXConfig{
			BaseURL:            srv.URL,
			TotalMemoryBytes:   24 << 30,
			HostCPUBrandString: "Apple M5 Max",
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		defer b.Close(context.Background())
		b.mu.Lock()
		b.goosOverride = "darwin"
		b.goarchOverride = "arm64"
		b.mu.Unlock()

		var panicOnce atomic.Bool
		panicOnce.Store(true)
		baseTransport := b.client.Transport
		b.client = &http.Client{
			Timeout: 5 * time.Second,
			Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings") && panicOnce.CompareAndSwap(true, false) {
					panic("injected panic during settings PUT")
				}
				return baseTransport.RoundTrip(r)
			}),
		}

		const modelID = "fake/Qwen3.5-PanicPut"
		runExpectPanic(t, "injected panic during settings PUT", func() {
			_ = b.LoadModel(ctx, modelID)
		})
		assertNoLeaks(t, b, modelID, false)

		if err := b.LoadModel(ctx, modelID); err != nil {
			t.Fatalf("follow-up LoadModel after PUT panic = %v, want nil", err)
		}
		if got := loadPosts.Load(); got != 1 {
			t.Fatalf("loadPosts = %d, want 1", got)
		}
	})

	t.Run("panic_during_primary_post_pre_write_and_possibly_dispatched", func(t *testing.T) {
		t.Run("pre_write_standard_transport", func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()

			var loadPosts atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/load") {
					loadPosts.Add(1)
					_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
					return
				}
				w.WriteHeader(http.StatusNotFound)
			}))
			defer srv.Close()

			b, err := NewOMLXBackend(OMLXConfig{
				BaseURL:          srv.URL,
				TotalMemoryBytes: 24 << 30,
			})
			if err != nil {
				t.Fatalf("NewOMLXBackend: %v", err)
			}
			defer b.Close(context.Background())

			var panicOnce atomic.Bool
			panicOnce.Store(true)
			panicCtx := httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
				GetConn: func(string) {
					if panicOnce.CompareAndSwap(true, false) {
						panic("injected panic before primary POST write")
					}
				},
			})

			const modelID = "fake/PrimaryPreWrite"
			runExpectPanic(t, "injected panic before primary POST write", func() {
				_ = b.LoadModel(panicCtx, modelID)
			})
			assertNoLeaks(t, b, modelID, false)

			if err := b.LoadModel(ctx, modelID); err != nil {
				t.Fatalf("follow-up LoadModel after pre-write primary POST panic = %v, want nil", err)
			}
			if got := loadPosts.Load(); got != 1 {
				t.Fatalf("loadPosts = %d, want 1", got)
			}
		})

		t.Run("possibly_dispatched_custom_transport", func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()

			var (
				loadPosts atomic.Int32
				loaded    atomic.Bool
			)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/load"):
					loadPosts.Add(1)
					loaded.Store(true)
					_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
				case r.URL.Path == "/v1/models/status":
					_, _ = fmt.Fprintf(w, `{"models":[{"id":"fake/PrimaryDispatched","loaded":%t,"is_loading":false}]}`, loaded.Load())
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()

			b, err := NewOMLXBackend(OMLXConfig{
				BaseURL:          srv.URL,
				TotalMemoryBytes: 24 << 30,
			})
			if err != nil {
				t.Fatalf("NewOMLXBackend: %v", err)
			}
			defer b.Close(context.Background())

			var panicOnce atomic.Bool
			panicOnce.Store(true)
			baseTransport := b.loadClient.Transport
			b.loadClient = &http.Client{
				Timeout: 5 * time.Second,
				Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
					resp, rtErr := baseTransport.RoundTrip(r)
					if strings.HasSuffix(r.URL.Path, "/load") && panicOnce.CompareAndSwap(true, false) {
						if resp != nil && resp.Body != nil {
							_ = resp.Body.Close()
						}
						panic("injected panic after primary POST dispatched")
					}
					return resp, rtErr
				}),
			}

			const modelID = "fake/PrimaryDispatched"
			runExpectPanic(t, "injected panic after primary POST dispatched", func() {
				_ = b.LoadModel(ctx, modelID)
			})
			assertNoLeaks(t, b, modelID, true)
			waitForZeroAsyncLoadTrackers(t)

			// Follow-up LoadModel reconciles the committed server load and succeeds
			// without sending a duplicate load POST.
			if err := b.LoadModel(ctx, modelID); err != nil {
				t.Fatalf("follow-up LoadModel after dispatched primary POST panic = %v, want nil", err)
			}
			if got := loadPosts.Load(); got != 1 {
				t.Fatalf("loadPosts = %d, want 1 (reconciled without duplicate POST)", got)
			}
		})

		t.Run("possibly_dispatched_in_progress_fences_until_terminal", func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()

			var (
				loadPosts atomic.Int32
				failed    atomic.Bool
			)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/load"):
					n := loadPosts.Add(1)
					if n == 1 {
						w.WriteHeader(http.StatusAccepted)
						return
					}
					_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
				case r.URL.Path == "/v1/models/status":
					if failed.Load() {
						_, _ = fmt.Fprint(w, `{"models":[{"id":"fake/PrimaryInProgress","status":"failed"}]}`)
						return
					}
					_, _ = fmt.Fprint(w, `{"models":[{"id":"fake/PrimaryInProgress","loaded":false,"is_loading":true}]}`)
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()

			b, err := NewOMLXBackend(OMLXConfig{
				BaseURL:          srv.URL,
				TotalMemoryBytes: 24 << 30,
			})
			if err != nil {
				t.Fatalf("NewOMLXBackend: %v", err)
			}
			defer b.Close(context.Background())

			var panicOnce atomic.Bool
			panicOnce.Store(true)
			baseTransport := b.loadClient.Transport
			b.loadClient = &http.Client{
				Timeout: 5 * time.Second,
				Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
					resp, rtErr := baseTransport.RoundTrip(r)
					if strings.HasSuffix(r.URL.Path, "/load") && panicOnce.CompareAndSwap(true, false) {
						if resp != nil && resp.Body != nil {
							_ = resp.Body.Close()
						}
						panic("injected panic after in-progress primary POST")
					}
					return resp, rtErr
				}),
			}

			const modelID = "fake/PrimaryInProgress"
			runExpectPanic(t, "injected panic after in-progress primary POST", func() {
				_ = b.LoadModel(ctx, modelID)
			})
			assertNoLeaks(t, b, modelID, true)
			waitForZeroAsyncLoadTrackers(t)

			// While server is still loading, retries fail closed immediately (no hang/wedge).
			if err := b.LoadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
				t.Fatalf("LoadModel while panicked 202 still loading = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
			}
			if err := b.UnloadModel(ctx, modelID); !errors.Is(err, ErrOMLXAsyncLoadUnconfirmed) {
				t.Fatalf("UnloadModel while panicked 202 still loading = %v, want ErrOMLXAsyncLoadUnconfirmed", err)
			}

			// Once server reports terminal failure, immediate follow-up LoadModel recovers cleanly.
			failed.Store(true)
			if err := b.LoadModel(ctx, modelID); err != nil {
				t.Fatalf("follow-up LoadModel after terminal failure = %v, want nil", err)
			}
			if got := loadPosts.Load(); got != 2 {
				t.Fatalf("loadPosts = %d, want 2", got)
			}
		})
	})

	t.Run("panic_during_fallback_post_pre_write_and_possibly_dispatched", func(t *testing.T) {
		t.Run("pre_write_standard_transport", func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()

			var adminPosts, v1Posts atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/load"):
					adminPosts.Add(1)
					http.NotFound(w, r)
				case strings.HasPrefix(r.URL.Path, "/v1/models/") && strings.HasSuffix(r.URL.Path, "/load"):
					v1Posts.Add(1)
					_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()

			b, err := NewOMLXBackend(OMLXConfig{
				BaseURL:          srv.URL,
				TotalMemoryBytes: 24 << 30,
			})
			if err != nil {
				t.Fatalf("NewOMLXBackend: %v", err)
			}
			defer b.Close(context.Background())

			// GetConn #1 is primary admin POST (returns 404); GetConn #2 is fallback v1 POST (panics before write).
			var getConnCount atomic.Int32
			panicCtx := httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
				GetConn: func(string) {
					if getConnCount.Add(1) == 2 {
						panic("injected panic before fallback POST write")
					}
				},
			})

			const modelID = "fake/FallbackPreWrite"
			runExpectPanic(t, "injected panic before fallback POST write", func() {
				_ = b.LoadModel(panicCtx, modelID)
			})
			assertNoLeaks(t, b, modelID, false)

			if err := b.LoadModel(ctx, modelID); err != nil {
				t.Fatalf("follow-up LoadModel after pre-write fallback POST panic = %v, want nil", err)
			}
			if adminPosts.Load() != 2 || v1Posts.Load() != 1 {
				t.Fatalf("adminPosts=%d v1Posts=%d, want 2 and 1", adminPosts.Load(), v1Posts.Load())
			}
		})

		t.Run("possibly_dispatched_custom_transport", func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()

			var (
				adminPosts atomic.Int32
				v1Posts    atomic.Int32
				loaded     atomic.Bool
			)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/load"):
					adminPosts.Add(1)
					http.Error(w, "unauthorized", http.StatusUnauthorized)
				case strings.HasPrefix(r.URL.Path, "/v1/models/") && strings.HasSuffix(r.URL.Path, "/load"):
					v1Posts.Add(1)
					loaded.Store(true)
					_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
				case r.URL.Path == "/v1/models/status":
					_, _ = fmt.Fprintf(w, `{"models":[{"id":"fake/FallbackDispatched","loaded":%t,"is_loading":false}]}`, loaded.Load())
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()

			b, err := NewOMLXBackend(OMLXConfig{
				BaseURL:          srv.URL,
				TotalMemoryBytes: 24 << 30,
			})
			if err != nil {
				t.Fatalf("NewOMLXBackend: %v", err)
			}
			defer b.Close(context.Background())

			var panicOnce atomic.Bool
			panicOnce.Store(true)
			baseTransport := b.loadClient.Transport
			b.loadClient = &http.Client{
				Timeout: 5 * time.Second,
				Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
					resp, rtErr := baseTransport.RoundTrip(r)
					if strings.HasPrefix(r.URL.Path, "/v1/models/") && strings.HasSuffix(r.URL.Path, "/load") && panicOnce.CompareAndSwap(true, false) {
						if resp != nil && resp.Body != nil {
							_ = resp.Body.Close()
						}
						panic("injected panic after fallback POST dispatched")
					}
					return resp, rtErr
				}),
			}

			const modelID = "fake/FallbackDispatched"
			runExpectPanic(t, "injected panic after fallback POST dispatched", func() {
				_ = b.LoadModel(ctx, modelID)
			})
			assertNoLeaks(t, b, modelID, true)
			waitForZeroAsyncLoadTrackers(t)

			if err := b.LoadModel(ctx, modelID); err != nil {
				t.Fatalf("follow-up LoadModel after dispatched fallback POST panic = %v, want nil", err)
			}
			if adminPosts.Load() != 1 || v1Posts.Load() != 1 {
				t.Fatalf("adminPosts=%d v1Posts=%d, want 1 and 1", adminPosts.Load(), v1Posts.Load())
			}
		})
	})
}
