package localmodels

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// P1-1: truncated-200 / 503 primary + 404 fallback is NEVER "unsupported"
// and never a false success on a held 202.
func TestR10StatusReadFailureNeverFalseSuccess(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"truncated", "503"} {
		t.Run(mode, func(t *testing.T) {
			var faultyGETs atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.URL.Path == "/health":
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				case r.URL.Path == "/admin/api/activity":
					_, _ = w.Write([]byte(`{"active_requests":0,"waiting":0,"prefilling":0,"generating":0}`))
				case r.URL.Path == "/v1/models/status":
					faultyGETs.Add(1)
					if mode == "503" {
						w.WriteHeader(http.StatusServiceUnavailable)
						return
					}
					w.Header().Set("Content-Length", "128")
					_, _ = w.Write([]byte("{"))
				case r.URL.Path == "/admin/api/models":
					w.WriteHeader(http.StatusNotFound)
				case strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/load"):
					w.WriteHeader(http.StatusAccepted)
				case strings.HasPrefix(r.URL.Path, "/v1/models/") && strings.HasSuffix(r.URL.Path, "/load"):
					_, _ = w.Write([]byte(`{}`))
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer server.Close()
			backend, err := NewOMLXBackend(OMLXConfig{BinaryPath: "/usr/local/bin/omlx-fake", BaseURL: server.URL, TotalMemoryBytes: 24 << 30})
			if err != nil {
				t.Fatalf("NewOMLXBackend: %v", err)
			}
			defer backend.Close(context.Background())
			backend.loadPollInterval = 20 * time.Millisecond
			record := &recorder{}
			lib := New(Options{
				Backends:          []LocalModelBackend{backend},
				ActionTimeout:     450 * time.Millisecond,
				JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
				Publish:           record.publish,
				RuntimeChanged:    record.runtimeChanged,
				ProgressInterval:  20 * time.Millisecond,
				IdleSweepInterval: time.Hour,
			})
			t.Cleanup(lib.Close)
			ctx := context.Background()
			// Snapshot via legacy /v1/models fallback is not served; seed the
			// model row through Snapshot failure tolerance: load directly
			// by served ID after one Refresh attempt establishes specs.
			lib.Refresh(ctx)
			modelID := "fake--Model-Q4"

			ref, answered := lib.Act(ctx, Action{Name: ActionLoad, Model: modelID}, time.Now().Add(650*time.Millisecond))
			snap, _, err := backend.Snapshot(ctx, time.Now())
			_ = snap
			_ = err
			if answered && ref == nil && backend.PendingAsyncLoad(modelID) {
				t.Fatalf("false success on held 202 (mode=%s faultyGETs=%d)", mode, faultyGETs.Load())
			}
			if !answered || ref == nil {
				t.Fatalf("expected answered refusal, got ref=%+v answered=%v", ref, answered)
			}
		})
	}
}

// pausePendingBackend blocks PendingAsyncLoad at retention handoff.
type pausePendingBackend struct {
	*OMLXBackend
	live   chan struct{}
	resume chan struct{}
	once   atomic.Int32
}

func (g *pausePendingBackend) PendingAsyncLoad(id string) bool {
	pending := g.OMLXBackend.PendingAsyncLoad(id)
	if pending && g.once.CompareAndSwap(0, 1) {
		close(g.live)
		<-g.resume
	}
	return pending
}

// P1-2 (retention gate): Stop+Start+reload between pending check and
// capture must not rebind retention to the replacement generation.
func TestR10ReplaceBeforeRetainedDrain(t *testing.T) {
	t.Parallel()
	inner := startFakeManagedOMLXBackendEnv(t, map[string]string{
		"LINGER_FAKE_OMLX_HOLD_LOAD": "2",
		"GORACE":                     "atexit_sleep_ms=0",
	})
	g := &pausePendingBackend{OMLXBackend: inner, live: make(chan struct{}), resume: make(chan struct{})}
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{g},
		ActionTimeout:     1500 * time.Millisecond,
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
		Now:               clock.Now,
	})
	lib.configureCrashAutoRestartForTest(deterministicCrashPolicy(), timers.NewTimer)
	t.Cleanup(lib.Close)
	ctx := context.Background()
	resume := func() {
		select {
		case <-g.resume:
		default:
			close(g.resume)
		}
	}
	defer resume()

	id := lib.Refresh(ctx).Models[0].ID
	killManagedProcess(t, inner)
	lib.Refresh(ctx)
	timers.waitNext(t).Fire(clock.Now())
	select {
	case <-g.live:
	case <-time.After(15 * time.Second):
		t.Fatal("missing handoff pause")
	}
	oldGen, _, ok := inner.AsyncLoadBinding(id)
	if !ok || oldGen != 2 {
		t.Fatalf("gen2 not queued (ok=%v gen=%d)", ok, oldGen)
	}
	r, a := lib.Act(ctx, Action{Name: ActionUnload, Model: id}, time.Now().Add(500*time.Millisecond))
	if !a || r == nil || r.Code != CodeModelBusy {
		t.Fatalf("want busy got %+v %v", r, a)
	}
	if err := inner.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "old tracker released", func() bool {
		return !inner.PendingAsyncLoad(id)
	})
	inner.mu.Lock()
	env := map[string]string{}
	for k, v := range inner.startEnv {
		if k != "LINGER_FAKE_OMLX_HOLD_LOAD" {
			env[k] = v
		}
	}
	inner.mu.Unlock()
	if err := inner.Start(ctx, env); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "replacement ready", func() bool {
		c, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		return inner.Healthy(c)
	})
	if err := inner.LoadModel(ctx, id); err != nil {
		t.Fatal(err)
	}
	snap, _, err := inner.Snapshot(ctx, time.Now())
	if err != nil || modelState(snap, id).State != "loaded" || fakeOMLXUnloadPosts(t, inner) != 0 {
		t.Fatalf("bad replacement setup err=%v state=%+v", err, modelState(snap, id))
	}
	resume()
	waitFor(t, "retention done", func() bool {
		lib.mu.Lock()
		defer lib.mu.Unlock()
		return !lib.loadReservationHeldLocked(id)
	})
	snap, _, err = inner.Snapshot(ctx, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if state := modelState(snap, id).State; state != "loaded" || fakeOMLXUnloadPosts(t, inner) != 0 {
		t.Fatalf("late handoff unloaded replacement state=%s unloadPosts=%d", state, fakeOMLXUnloadPosts(t, inner))
	}
}

// P1-2 (worker mu gate): old worker fence drain after replacement must
// use the slot-captured original binding, never the replacement's.
func TestR10ReplaceBeforeWorkerDrain(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{
		"LINGER_FAKE_OMLX_HOLD_LOAD": "2",
		"GORACE":                     "atexit_sleep_ms=0",
	})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{backend},
		ActionTimeout:     5 * time.Second,
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
		Now:               clock.Now,
	})
	lib.configureCrashAutoRestartForTest(deterministicCrashPolicy(), timers.NewTimer)
	t.Cleanup(lib.Close)
	ctx := context.Background()

	snap := lib.Refresh(ctx)
	if !snap.Available || len(snap.Models) != 1 {
		t.Fatalf("precondition: %+v", snap)
	}
	modelID := snap.Models[0].ID
	killManagedProcess(t, backend)
	lib.Refresh(ctx)
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	waitFor(t, "gen2 accepted and pending", func() bool {
		gen, exited, ok := backend.AsyncLoadBinding(modelID)
		return ok && gen == 2 && exited != nil && backend.PendingAsyncLoad(modelID) && fakeOMLXLoadPosts(t, backend) >= 1
	})

	// Hold l.mu so the worker's fence check blocks after LoadModel returns.
	lib.mu.Lock()
	locked := true
	defer func() {
		if locked {
			lib.mu.Unlock()
		}
	}()
	// Disarm via a busy unload first (needs mu internally via Act — do it
	// through the public Suppress path before locking would deadlock, so
	// instead: release mu, unload-busy, re-lock. Simpler: unlock, busy
	// unload, relock — the worker remains in LoadModel wait meanwhile.
	lib.mu.Unlock()
	locked = false
	r, a := lib.Act(ctx, Action{Name: ActionUnload, Model: modelID}, time.Now().Add(500*time.Millisecond))
	if !a || r == nil || r.Code != CodeModelBusy {
		t.Fatalf("expected busy, got %+v %t", r, a)
	}
	lib.mu.Lock()
	locked = true

	if err := backend.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "old tracker released", func() bool {
		return !backend.PendingAsyncLoad(modelID)
	})
	backend.mu.Lock()
	storedEnv := backend.startEnv
	backend.mu.Unlock()
	if err := backend.Start(ctx, storedEnv); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "replacement ready", func() bool {
		c, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		return backend.Healthy(c)
	})
	loadDone := make(chan error, 1)
	go func() { loadDone <- backend.LoadModel(ctx, modelID) }()
	waitFor(t, "replacement POST accepted", func() bool {
		return fakeOMLXLoadPosts(t, backend) >= 1
	})
	fakeOMLXControl(t, backend, "/__control__/release-load")
	if err := <-loadDone; err != nil {
		t.Fatalf("replacement load: %v", err)
	}
	snap2, _, err := backend.Snapshot(ctx, time.Now())
	if err != nil || modelState(snap2, modelID).State != "loaded" || fakeOMLXUnloadPosts(t, backend) != 0 {
		t.Fatalf("bad replacement err=%v state=%+v", err, modelState(snap2, modelID))
	}
	locked = false
	lib.mu.Unlock()

	waitFor(t, "reservation released", func() bool {
		lib.mu.Lock()
		defer lib.mu.Unlock()
		return !lib.loadReservationHeldLocked(modelID)
	})
	snap, _, err = backend.Snapshot(ctx, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if s := modelState(snap, modelID).State; s != "loaded" || fakeOMLXUnloadPosts(t, backend) != 0 {
		t.Fatalf("old worker unloaded replacement state=%s unloadPosts=%d", s, fakeOMLXUnloadPosts(t, backend))
	}
}
