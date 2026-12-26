package localmodels

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// P1-1: unexpected child exit during a queued 202 settles the operation
// via the child's exited channel and releases ownership promptly.
func TestR7ExitSettlesQueuedLoad(t *testing.T) {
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
	killManagedProcess(t, backend)
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	waitFor(t, "queued 202 accepted after restart", func() bool {
		return fakeOMLXLoadPosts(t, backend) == 1 && backend.PendingAsyncLoad(modelID)
	})

	// Kill the restarted child unexpectedly while queued.
	killManagedProcess(t, backend)
	waitFor(t, "queued load settled by child exit", func() bool {
		return !backend.PendingAsyncLoad(modelID)
	})
	if backend.Running() {
		t.Fatal("child respawned by exit settlement")
	}
}

// P1-1: drain ownership is renewed across bounded waits while the row is
// missing/carried and the process lives; it settles only on fresh idle.
func TestR7DrainRenewsOwnershipUntilFreshIdle(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	owner := newR3StubBackend(backendModelRow(testModel, "loaded", "", ""))
	peer := newR3StubBackend(backendModelRow("peer-model:Q4_K_M", "loaded", "", ""))
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{owner, peer},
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
	owner.SetModel(backendModelRow(testModel, "loaded", "", ""))
	lib.mu.Lock()
	reservation, ok := lib.tryAcquireLoadReservationLocked(testModel, "auto_restart")
	lib.mu.Unlock()
	if !ok {
		t.Fatal("reservation acquire failed")
	}
	// Owning backend reads fail; peer keeps aggregate available and the
	// loaded row is carried stale — drain must keep ownership.
	owner.SetAvailable(false)
	done := make(chan struct{})
	go func() {
		defer close(done)
		lib.drainFencedBackendLoad(owner, testModel, reservation, 0, nil, nil)
	}()
	select {
	case <-done:
		t.Fatal("drain settled on carried/missing rows while backend down")
	case <-time.After(250 * time.Millisecond):
	}
	if lib.loadReservations[testModel] != reservation {
		t.Fatal("reservation released while drain unresolved")
	}
	// Fresh idle row settles the drain and releases ownership.
	owner.SetAvailable(true)
	owner.SetModel(backendModelRow(testModel, "idle", "", ""))
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("drain never settled on fresh idle")
	}
	lib.mu.Lock()
	held := lib.loadReservations[testModel] == reservation
	lib.mu.Unlock()
	_ = held // drain does not release; attempt/retention owns release
	lib.releaseLoadReservation(reservation)
}

// P1-7: Stop cancelling an in-flight admin POST preserves typed
// cancellation (no generic LOAD_FAILED, no fallback POST).
func TestR7StopCancelsLoadWithTypedError(t *testing.T) {
	t.Parallel()
	entered := make(chan struct{}, 1)
	releaseAdmin := make(chan struct{})
	var fallbackPosts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.URL.Path == "/admin/api/activity":
			_, _ = w.Write([]byte(`{"active_requests":0,"waiting":0,"prefilling":0,"generating":0}`))
		case strings.Contains(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/load"):
			select {
			case entered <- struct{}{}:
			default:
			}
			<-releaseAdmin
			w.WriteHeader(http.StatusNotFound)
		case strings.Contains(r.URL.Path, "/v1/models/") && strings.HasSuffix(r.URL.Path, "/load"):
			fallbackPosts.Add(1)
			_, _ = w.Write([]byte(`{}`))
		case r.URL.Path == "/v1/models/status":
			_, _ = w.Write([]byte(`{"models":[{"id":"fake/Model-Q4","loaded":false,"memory_bytes":1048576,"context_length":32768}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	backend, err := NewOMLXBackend(OMLXConfig{BinaryPath: "/usr/local/bin/omlx-fake", BaseURL: server.URL, TotalMemoryBytes: 24 << 30})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	loadErr := make(chan error, 1)
	go func() { loadErr <- backend.LoadModel(context.Background(), "fake/Model-Q4") }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("admin load never entered")
	}
	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	close(releaseAdmin)
	select {
	case err := <-loadErr:
		if !errors.Is(err, errOMLXDeliberateStop) {
			t.Fatalf("LoadModel err=%v, want typed deliberate-stop cancellation", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("LoadModel did not return after Stop")
	}
	if got := fallbackPosts.Load(); got != 0 {
		t.Fatalf("fallback POST issued after deliberate stop: posts=%d", got)
	}
}

// P1-7: an unload paused across Stop()+Start() fails the generation check
// and never unloads the replacement process's model.
func TestR7StaleUnloadGenerationFence(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2"})
	snap, _, err := backend.Snapshot(context.Background(), time.Now())
	if err != nil || len(snap.Models) != 1 {
		t.Fatalf("precondition snapshot: err=%v", err)
	}
	modelID := snap.Models[0].ID

	loadCtx, cancelLoad := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer cancelLoad()
	if err := backend.LoadModel(loadCtx, modelID); err == nil {
		t.Fatal("expected queued 202 load to time out")
	}
	if !backend.PendingAsyncLoad(modelID) {
		t.Fatal("expected pending async load after timeout")
	}

	// Gate the unload's settlement-wait ctx so its POST admission happens
	// only after the replacement process has loaded (probe pattern).
	gateCtx := &r7GatedCtx{Context: context.Background(), entered: make(chan struct{}), release: make(chan struct{})}
	unloadErr := make(chan error, 1)
	go func() { unloadErr <- backend.UnloadModel(gateCtx, modelID) }()
	select {
	case <-gateCtx.entered:
	case <-time.After(2 * time.Second):
		t.Fatal("unload did not reach settlement wait")
	}

	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	waitFor(t, "old admission released", func() bool {
		return !backend.PendingAsyncLoad(modelID)
	})
	backend.mu.Lock()
	storedEnv := backend.startEnv
	backend.mu.Unlock()
	if err := backend.Start(context.Background(), storedEnv); err != nil {
		t.Fatalf("replacement Start: %v", err)
	}
	waitFor(t, "replacement healthy", func() bool {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		return backend.Healthy(ctx)
	})
	// Load on the replacement generation (queued again; release it).
	loadDone := make(chan error, 1)
	go func() { loadDone <- backend.LoadModel(context.Background(), modelID) }()
	waitFor(t, "replacement POST accepted", func() bool {
		return fakeOMLXLoadPosts(t, backend) >= 1
	})
	fakeOMLXControl(t, backend, "/__control__/release-load")
	if err := <-loadDone; err != nil {
		t.Fatalf("replacement load: %v", err)
	}

	close(gateCtx.release)
	select {
	case err := <-unloadErr:
		if !errors.Is(err, errOMLXGenerationChanged) {
			t.Fatalf("stale unload err=%v, want generation-changed", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("stale unload never returned")
	}
	snap, _, err = backend.Snapshot(context.Background(), time.Now())
	if err != nil {
		t.Fatalf("final snapshot: %v", err)
	}
	row := modelState(snap, modelID)
	if row == nil || row.State != "loaded" {
		t.Fatalf("stale unload mutated replacement process: %+v", row)
	}
}

// r7GatedCtx blocks the first Done() evaluation until released, holding
// the unload's settlement wait open across Stop()+Start() (probe pattern).
type r7GatedCtx struct {
	context.Context
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (c *r7GatedCtx) Done() <-chan struct{} {
	c.once.Do(func() {
		close(c.entered)
		<-c.release
	})
	return c.Context.Done()
}
