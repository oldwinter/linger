package localmodels

import (
	"context"
	"net/http"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// r9GateTransport blocks /v1/models/status GETs until released (probe
// pattern), so polls are held while the child is killed.
type r9GateTransport struct {
	next    http.RoundTripper
	notify  chan struct{}
	release chan struct{}
}

func (g *r9GateTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Path == "/v1/models/status" {
		select {
		case g.notify <- struct{}{}:
		default:
		}
		select {
		case <-g.release:
		case <-r.Context().Done():
			return nil, r.Context().Err()
		}
	}
	return g.next.RoundTrip(r)
}

// P1-1: child dying during both status GETs must never acknowledge
// Library.Act success; transport failure is not "unsupported".
func TestR9ChildExitsDuringAcceptedPoll(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{
		"LINGER_FAKE_OMLX_HOLD_LOAD": "2",
		"GORACE":                     "atexit_sleep_ms=0",
	})
	lib := newOMLXCrashLibrary(t, backend, newTestClock(time.Now()), newFakeCrashTimerFactory())
	id := lib.Refresh(ctx).Models[0].ID
	_, exited := backend.ProcessGenerationAndExited()

	gate := &r9GateTransport{next: backend.client.Transport, notify: make(chan struct{}, 4), release: make(chan struct{})}
	if gate.next == nil {
		gate.next = http.DefaultTransport
	}
	backend.client = &http.Client{Transport: gate, Timeout: backend.client.Timeout}
	release := sync.OnceFunc(func() { close(gate.release) })
	defer release()

	done := make(chan string, 1)
	go func() {
		r, ok := lib.Act(ctx, Action{Name: ActionLoad, Model: id}, time.Now().Add(20*time.Second))
		if !ok {
			done <- "unanswered"
		} else if r != nil {
			done <- r.Code
		} else {
			done <- "success"
		}
	}()
	// Sole-tracker architecture: exactly one shared poll is held.
	for i := 0; i < 1; i++ {
		select {
		case <-gate.notify:
		case <-time.After(5 * time.Second):
			t.Fatal("missing poll or tracker GET")
		}
	}
	if !backend.PendingAsyncLoad(id) || fakeOMLXLoadPosts(t, backend) != 1 {
		t.Fatal("no held 202")
	}
	killManagedProcess(t, backend)
	<-exited
	release()
	select {
	case result := <-done:
		if result == "success" {
			t.Fatal("manual load acknowledged after original process exited without ever loading")
		}
	case <-ctx.Done():
		t.Fatal("action timed out")
	}
	waitFor(t, "pending async cleared after exit", func() bool {
		return !backend.PendingAsyncLoad(id)
	})
}

// P1-2 (retention gate): retention delayed behind l.mu across
// Stop()+Start()+reload must not recapture the replacement generation.
func TestR9ReplaceBeforeRetainedDrain(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2"})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{backend},
		ActionTimeout:     1050 * time.Millisecond,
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
	waitFor(t, "queued 202 retained", func() bool {
		return fakeOMLXLoadPosts(t, backend) == 1 && backend.PendingAsyncLoad(modelID)
	})
	// Attempt times out at 1.05s action timeout; retention owns the op.
	waitFor(t, "timed out load still retained", func() bool {
		lib.mu.Lock()
		defer lib.mu.Unlock()
		return lib.loadReservationHeldLocked(modelID) && backend.PendingAsyncLoad(modelID)
	})
	ref, ok := lib.Act(ctx, Action{Name: ActionUnload, Model: modelID}, time.Now().Add(600*time.Millisecond))
	if !ok || ref == nil || ref.Code != CodeModelBusy {
		t.Fatalf("want MODEL_BUSY got %+v %v", ref, ok)
	}
	// Hold l.mu so retention's post-settlement epoch check blocks while we
	// replace the process generation underneath it.
	lib.mu.Lock()
	locked := true
	defer func() {
		if locked {
			lib.mu.Unlock()
		}
	}()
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
	waitFor(t, "replacement healthy", func() bool {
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
		t.Fatal(err)
	}
	snap2, _, err := backend.Snapshot(ctx, time.Now())
	if err != nil || modelState(snap2, modelID).State != "loaded" || fakeOMLXUnloadPosts(t, backend) != 0 {
		t.Fatalf("precondition err=%v state=%+v", err, modelState(snap2, modelID))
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
	if state := modelState(snap, modelID).State; state != "loaded" || fakeOMLXUnloadPosts(t, backend) != 0 {
		t.Fatalf("retained drain unloaded replacement state=%s unload_posts=%d", state, fakeOMLXUnloadPosts(t, backend))
	}
}

func r9WaitRefresh(t *testing.T) {
	t.Helper()
	waitFor(t, "corrective drain waiting on refreshMu", func() bool {
		buf := make([]byte, 1<<20)
		n := runtime.Stack(buf, true)
		for _, stack := range strings.Split(string(buf[:n]), "\n\n") {
			if strings.Contains(stack, ".drainFencedBackendLoad(") && strings.Contains(stack, ".Refresh(") {
				return true
			}
		}
		return false
	})
}

// P1-2 (refreshMu gate): corrective refresh delayed across
// Stop()+Start()+reload must not POST an unload to the replacement.
func TestR9ReplaceDuringCorrectiveRefresh(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2"})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{backend},
		ActionTimeout:     1050 * time.Millisecond,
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
	waitFor(t, "202 accepted", func() bool {
		return fakeOMLXLoadPosts(t, backend) == 1 && backend.PendingAsyncLoad(modelID)
	})
	time.Sleep(75 * time.Millisecond)
	r, a := lib.Act(ctx, Action{Name: ActionUnload, Model: modelID}, time.Now().Add(600*time.Millisecond))
	if !a || r == nil || r.Code != CodeModelBusy {
		t.Fatalf("explicit unload must be busy, got %+v %t", r, a)
	}
	// Let the queued load land so corrective drain reaches its refresh.
	fakeOMLXControl(t, backend, "/__control__/release-load")
	lib.refreshMu.Lock()
	locked := true
	defer func() {
		if locked {
			lib.refreshMu.Unlock()
		}
	}()
	r9WaitRefresh(t)

	if err := backend.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	backend.mu.Lock()
	storedEnv := backend.startEnv
	backend.mu.Unlock()
	if err := backend.Start(ctx, storedEnv); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "healthy replacement", func() bool {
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
		t.Fatal(err)
	}
	snap2, _, err := backend.Snapshot(ctx, time.Now())
	if err != nil || modelState(snap2, modelID).State != "loaded" || fakeOMLXUnloadPosts(t, backend) != 0 {
		t.Fatalf("bad setup err=%v state=%+v unload_posts=%d", err, modelState(snap2, modelID), fakeOMLXUnloadPosts(t, backend))
	}
	locked = false
	lib.refreshMu.Unlock()

	waitFor(t, "drain finished", func() bool {
		lib.mu.Lock()
		defer lib.mu.Unlock()
		return !lib.loadReservationHeldLocked(modelID)
	})
	snap, _, err = backend.Snapshot(ctx, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if s := modelState(snap, modelID).State; s != "loaded" || fakeOMLXUnloadPosts(t, backend) != 0 {
		t.Fatalf("stale corrective POST, replacement=%s unload_posts=%d", s, fakeOMLXUnloadPosts(t, backend))
	}
}
