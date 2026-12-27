package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type r12RoundTripFunc func(*http.Request) (*http.Response, error)

func (f r12RoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// P1: tracker and joiner must agree on one validated legacy result. The
// tracker keeps its poll context alive through the legacy GET (no
// canceled legacy request) and publishes loaded; the joiner consumes
// that published result instead of racing its own poll outcome.
func TestR12LegacyJoinConsistent(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	var posts, canceled atomic.Int32
	status := make(chan bool, 2)
	release := make(chan struct{})
	openGate := sync.OnceFunc(func() { close(release) })
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/load"):
			posts.Add(1)
			w.WriteHeader(http.StatusAccepted)
		case r.URL.Path == "/v1/models/status":
			status <- true
			<-release
			w.WriteHeader(http.StatusMethodNotAllowed)
		case r.URL.Path == "/admin/api/models":
			w.WriteHeader(http.StatusNotImplemented)
		case r.URL.Path == "/v1/models":
			_, _ = fmt.Fprint(w, `{"data":[{"id":"fake/Alpha","loaded":true}]}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	defer openGate()
	b, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, TotalMemoryBytes: 24 << 30})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close(context.Background())
	next := b.client.Transport
	if next == nil {
		next = http.DefaultTransport
	}
	b.client = &http.Client{Timeout: b.client.Timeout, Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path == "/v1/models" && r.Context().Err() != nil {
			canceled.Add(1)
		}
		return next.RoundTrip(r)
	})}
	id := "fake/Alpha"
	owner, join := make(chan error, 1), make(chan error, 1)
	go func() { owner <- b.LoadModel(ctx, id) }()
	// Sole-tracker architecture: exactly one shared status poll is held.
	for range 1 {
		select {
		case <-status:
		case <-ctx.Done():
			t.Fatal("status reads missing")
		}
	}
	slot := &asyncLoadBindingSlot{}
	go func() { join <- b.LoadModel(context.WithValue(ctx, asyncBindingCtxKey{}, slot), id) }()
	waitFor(t, "caller attached", func() bool {
		b.mu.Lock()
		defer b.mu.Unlock()
		op := b.lookupAsyncLoadLocked(id)
		return op != nil && slot.done == op.done
	})
	openGate()
	if a, j := <-owner, <-join; a != nil || j != nil || posts.Load() != 1 {
		t.Fatalf("one accepted load, positive legacy response: owner=%v joiner=%v posts=%d canceled=%d", a, j, posts.Load(), canceled.Load())
	}
	if canceled.Load() != 0 {
		t.Fatalf("tracker canceled its own legacy request %d times", canceled.Load())
	}
}

// P1: a queued load whose status endpoints are unsupported must never
// undo an acknowledged unload, and an ID-only or explicit-false legacy
// catalog entry must never falsely confirm the load. The unsupported
// result is published to callers while ownership stays retained, so
// unload refuses success until a terminal signal or child exit.
func TestR12QueuedLegacyNeverUndoesUnload(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"catalog", "explicit_false", "absent"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			b := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2", "GORACE": "atexit_sleep_ms=0"})
			snapshot, _, err := b.Snapshot(ctx, time.Now())
			if err != nil {
				t.Fatal(err)
			}
			id := snapshot.Models[0].ID
			next := b.client.Transport
			if next == nil {
				next = http.DefaultTransport
			}
			b.client = &http.Client{Timeout: b.client.Timeout, Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				switch r.URL.Path {
				case "/v1/models/status", "/admin/api/models":
					return &http.Response{Request: r, StatusCode: http.StatusNotFound, Body: http.NoBody}, nil
				case "/v1/models":
					if mode != "catalog" {
						body := `{"data":[{"id":"fake/Model-Q4","loaded":false,"is_loading":true}]}`
						if mode == "absent" {
							body = `{"data":[]}`
						}
						return &http.Response{Request: r, StatusCode: http.StatusOK, Body: io.NopCloser(bytes.NewBufferString(body))}, nil
					}
				}
				return next.RoundTrip(r)
			})}
			realLoaded := func() bool {
				resp, err := http.Get(b.BaseURL() + "/v1/models/status")
				if err != nil {
					t.Fatal(err)
				}
				defer resp.Body.Close()
				var status struct {
					Models []struct{ Loaded bool }
				}
				if err := json.NewDecoder(resp.Body).Decode(&status); err != nil || len(status.Models) != 1 {
					t.Fatalf("status: %v %v", status, err)
				}
				return status.Models[0].Loaded
			}
			load := b.LoadModel(ctx, id)
			if err := b.WaitModelLoadSettled(ctx, id); err != nil {
				t.Fatalf("published result must settle waiters: %v", err)
			}
			before, pending := realLoaded(), b.PendingAsyncLoad(id)
			unload := b.UnloadModel(ctx, id)
			after := realLoaded()
			fakeOMLXControl(t, b, "/__control__/release-load")
			late := realLoaded()
			t.Logf("load=%v loaded before unload=%v pending=%v unload=%v after unload=%v after queued completion=%v loads=%d unloads=%d", load, before, pending, unload, after, late, fakeOMLXLoadPosts(t, b), fakeOMLXUnloadPosts(t, b))
			if load == nil && !before {
				t.Error("premature load success")
			}
			if !pending {
				t.Error("unsupported result released queued-load ownership")
			}
			if unload == nil && !after && late {
				t.Error("late load undid acknowledged unload")
			}
		})
	}
}

// P1: a synchronous (HTTP 200) response held in flight while the child
// dies must not acknowledge success to owner or joiner. The operation
// identity (gen, exited, done) is fixed at admission, so the joiner's
// slot captures the live exit channel before any response arrives.
func TestR12ChildExitSyncNeverAcknowledged(t *testing.T) {
	t.Parallel()
	b := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	snap, _, err := b.Snapshot(ctx, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	id := snap.Models[0].ID
	_, exited := b.ProcessGenerationAndExited()
	blocked, release := make(chan struct{}), make(chan struct{})
	openGate := sync.OnceFunc(func() { close(release) })
	defer openGate()
	next := b.loadClient.Transport
	if next == nil {
		next = http.DefaultTransport
	}
	b.loadClient = &http.Client{Timeout: b.loadClient.Timeout, Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
		resp, err := next.RoundTrip(r)
		if strings.HasSuffix(r.URL.Path, "/load") && err == nil && resp.StatusCode == http.StatusOK {
			close(blocked)
			<-release
		}
		return resp, err
	})}
	owner, joined := make(chan error, 1), make(chan error, 1)
	ownerSlot := &asyncLoadBindingSlot{}
	go func() { owner <- b.LoadModel(context.WithValue(ctx, asyncBindingCtxKey{}, ownerSlot), id) }()
	select {
	case <-blocked:
	case <-ctx.Done():
		t.Fatal("missing 200")
	}
	joinSlot := &asyncLoadBindingSlot{}
	go func() { joined <- b.LoadModel(context.WithValue(ctx, asyncBindingCtxKey{}, joinSlot), id) }()
	waitFor(t, "joiner attached to sync operation", func() bool {
		b.mu.Lock()
		defer b.mu.Unlock()
		op := b.lookupAsyncLoadLocked(id)
		return op != nil && joinSlot.done == op.done
	})
	if fakeOMLXLoadPosts(t, b) != 1 {
		t.Fatal("expected one POST")
	}
	b.mu.Lock()
	op := b.lookupAsyncLoadLocked(id)
	captured := op != nil && op.exited == exited && joinSlot.exited == exited && ownerSlot.exited == exited
	b.mu.Unlock()
	if !captured {
		t.Fatal("admission did not capture the live child exit channel")
	}
	killManagedProcess(t, b)
	<-exited
	openGate()
	a, j := <-owner, <-joined
	t.Logf("owner=%v joiner=%v running=%v", a, j, b.Running())
	if a == nil || j == nil {
		t.Error("confirmed child exit before synchronous response, success acknowledged")
	}
}

// P2: process termination takes precedence over unsupported status. Stop
// finishing while both status reads are held must surface typed
// cancellation, never errOMLXStatusUnsupported.
func TestR12StopDuringUnsupportedIsTypedCancellation(t *testing.T) {
	t.Parallel()
	b := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0", "LINGER_FAKE_OMLX_HOLD_LOAD": "2"})
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	snap, _, err := b.Snapshot(ctx, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	id := snap.Models[0].ID
	blocked, release := make(chan struct{}, 2), make(chan struct{})
	openGate := sync.OnceFunc(func() { close(release) })
	defer openGate()
	next := b.client.Transport
	if next == nil {
		next = http.DefaultTransport
	}
	b.client = &http.Client{Timeout: b.client.Timeout, Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/v1/models/status":
			blocked <- struct{}{}
			<-release
		case "/admin/api/models", "/v1/models":
		default:
			return next.RoundTrip(r)
		}
		return &http.Response{Request: r, StatusCode: http.StatusNotFound, Body: http.NoBody}, nil
	})}
	owner := make(chan error, 1)
	go func() { owner <- b.LoadModel(ctx, id) }()
	// Sole-tracker architecture: exactly one shared status poll is held.
	for range 1 {
		select {
		case <-blocked:
		case <-ctx.Done():
			t.Fatal("missing status")
		}
	}
	if err := b.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	openGate()
	a := <-owner
	if !errors.Is(a, errOMLXDeliberateStop) && !errors.Is(a, errOMLXGenerationChanged) {
		t.Fatalf("Stop completed before unsupported response, got %v", a)
	}
}

// P2: retention selects on the ORIGINAL done channel. After the original
// generation stops and a replacement accepts a fresh pending load, the
// stale reservation releases immediately instead of waiting for the
// replacement's settlement (no model-ID re-lookup before the stale
// check).
func TestR12StaleRetentionReleasesOnOriginalDone(t *testing.T) {
	t.Parallel()
	b := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2", "GORACE": "atexit_sleep_ms=0"})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	snap, _, err := b.Snapshot(ctx, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	id := snap.Models[0].ID
	lib := newOMLXCrashLibrary(t, b, newTestClock(time.Now()), newFakeCrashTimerFactory())

	// Original (gen 2 after the snapshot-time start) queued load.
	slot := &asyncLoadBindingSlot{}
	loadCtx, loadCancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer loadCancel()
	ownerDone := make(chan error, 1)
	go func() { ownerDone <- b.LoadModel(context.WithValue(loadCtx, asyncBindingCtxKey{}, slot), id) }()
	waitFor(t, "original load accepted", func() bool {
		return fakeOMLXLoadPosts(t, b) == 1 && slot.done != nil && slot.gen != 0
	})
	if err := <-ownerDone; err == nil {
		t.Fatal("held queued load unexpectedly succeeded")
	}
	origGen, origExited, origDone := slot.gen, slot.exited, slot.done

	lib.mu.Lock()
	res, ok := lib.tryAcquireLoadReservationLocked(id, "auto_restart")
	lib.mu.Unlock()
	if !ok {
		t.Fatal("reservation acquire failed")
	}
	pending := &pendingCrashRestart{reservation: res}
	lib.wg.Add(1)
	go lib.retainReservationUntilAsyncSettled(b, id, pending, 1, 0, origGen, origExited, origDone)

	// Stop the original process (its tracker settles origDone), start the
	// replacement, and keep a fresh load pending on it.
	if err := b.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case <-origDone:
	case <-time.After(4 * time.Second):
		t.Fatal("original done never closed")
	}
	b.mu.Lock()
	env := b.startEnv
	b.mu.Unlock()
	if err := b.Start(ctx, env); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "replacement ready", func() bool { return b.Healthy(ctx) })
	repl := make(chan error, 1)
	replCtx, replCancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer replCancel()
	go func() { repl <- b.LoadModel(replCtx, id) }()
	waitFor(t, "replacement load pending", func() bool {
		gen, _, ok := b.AsyncLoadBinding(id)
		return ok && gen != origGen && b.PendingAsyncLoad(id)
	})
	select {
	case <-res.done:
	case <-time.After(time.Second):
		t.Fatal("stale reservation still held waiting for replacement settlement")
	}
	<-repl
}
