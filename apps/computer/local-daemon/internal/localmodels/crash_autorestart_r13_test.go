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

// P1-1: a plain idle legacy observation (or a failed/effective
// cancellation unload POST) NEVER releases ownership of a queued load.
// The unsupported result is published, but done stays open and unload
// refuses success until a terminal signal or termination.
func TestR13QueuedIdleNeverReleasesOwnership(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"idle", "idle_cancel_503", "absent_duplicate"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			b := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2", "GORACE": "atexit_sleep_ms=0"})
			snapshot, _, err := b.Snapshot(ctx, time.Now())
			if err != nil {
				t.Fatal(err)
			}
			id := snapshot.Models[0].ID
			var cancels atomic.Int32
			next := b.client.Transport
			if next == nil {
				next = http.DefaultTransport
			}
			b.client = &http.Client{Timeout: b.client.Timeout, Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if mode == "idle_cancel_503" && strings.HasSuffix(r.URL.Path, "/unload") && cancels.Add(1) == 1 {
					return &http.Response{Request: r, StatusCode: http.StatusServiceUnavailable, Body: http.NoBody}, nil
				}
				switch r.URL.Path {
				case "/v1/models/status", "/admin/api/models":
					return &http.Response{Request: r, StatusCode: http.StatusNotFound, Body: http.NoBody}, nil
				case "/v1/models":
					body := `{"data":[{"id":"fake/Model-Q4","loaded":false,"is_loading":false}]}`
					if mode == "absent_duplicate" {
						body = `{"data":[]}`
					}
					return &http.Response{Request: r, StatusCode: http.StatusOK, Body: io.NopCloser(bytes.NewBufferString(body))}, nil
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
			loadCtx, endLoad := context.WithTimeout(ctx, 180*time.Millisecond)
			defer endLoad()
			load := b.LoadModel(loadCtx, id)
			if mode == "absent_duplicate" {
				if err := b.LoadModel(ctx, id); err == nil || fakeOMLXLoadPosts(t, b) != 1 {
					t.Fatal("allowed duplicate admission behind retained ownership")
				}
			}
			if err := b.WaitModelLoadSettled(ctx, id); err != nil {
				t.Fatalf("published result must settle waiters: %v", err)
			}
			before, pending := realLoaded(), b.PendingAsyncLoad(id)
			unload := b.UnloadModel(ctx, id)
			after := realLoaded()
			fakeOMLXControl(t, b, "/__control__/release-load")
			late := realLoaded()
			t.Logf("load=%v before=%v pending=%v unload=%v after=%v late=%v loads=%d unloads=%d", load, before, pending, unload, after, late, fakeOMLXLoadPosts(t, b), fakeOMLXUnloadPosts(t, b))
			if load == nil && !before {
				t.Error("premature load success")
			}
			if !pending {
				t.Error("idle observation released queued-load ownership")
			}
			if unload == nil && !after && late {
				t.Error("late load undid acknowledged unload")
			}
		})
	}
}

// P1-2: the tracker is the sole validator for HTTP 202. A transient
// legacy 503 on the first poll is unresolved (no unsupported publish,
// no destructive unload); the next poll's explicit loaded=true settles
// owner and joiner identically from the one published result.
func TestR13LegacyJoinSplitConsistent(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	var posts, legacy, canceled, unloads atomic.Int32
	status := make(chan bool, 1)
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
			if legacy.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			_, _ = fmt.Fprint(w, `{"data":[{"id":"fake/Alpha","loaded":true}]}`)
		case strings.HasSuffix(r.URL.Path, "/unload"):
			unloads.Add(1)
			w.WriteHeader(http.StatusOK)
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
	// Sole tracker: exactly one shared status poll is held.
	select {
	case <-status:
	case <-ctx.Done():
		t.Fatal("status read missing")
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
	a, j := <-owner, <-join
	t.Logf("posts=%d legacy=%d canceled=%d unloads=%d owner=%v joiner=%v", posts.Load(), legacy.Load(), canceled.Load(), unloads.Load(), a, j)
	if a != nil || j != nil || posts.Load() != 1 {
		t.Errorf("owner and joiner must share the one validated result: owner=%v joiner=%v posts=%d", a, j, posts.Load())
	}
	if unloads.Load() != 0 {
		t.Errorf("transient legacy failure issued %d destructive unload POSTs", unloads.Load())
	}
	if canceled.Load() != 0 {
		t.Errorf("tracker canceled its own legacy requests %d times", canceled.Load())
	}
}

// P1-2 (managed variant): a delayed transient legacy failure after the
// owner confirmed loaded must never publish unsupported to the joiner
// nor issue an unsolicited unload that undoes the confirmed load.
func TestR13NoUnsolicitedUnloadAfterOwnerSuccess(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	b := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2", "GORACE": "atexit_sleep_ms=0"})
	snapshot, _, err := b.Snapshot(ctx, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	id := snapshot.Models[0].ID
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
	releaseStatus, releaseFailure := make(chan struct{}), make(chan struct{})
	resume := sync.OnceFunc(func() { close(releaseStatus) })
	failRead := sync.OnceFunc(func() { close(releaseFailure) })
	defer resume()
	defer failRead()
	var legacyReads atomic.Int32
	next := b.client.Transport
	if next == nil {
		next = http.DefaultTransport
	}
	b.client = &http.Client{Timeout: b.client.Timeout, Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/v1/models/status":
			<-releaseStatus
			return &http.Response{Request: r, StatusCode: http.StatusMethodNotAllowed, Body: http.NoBody}, nil
		case "/admin/api/models":
			return &http.Response{Request: r, StatusCode: http.StatusNotImplemented, Body: http.NoBody}, nil
		case "/v1/models":
			if legacyReads.Add(1) == 1 {
				<-releaseFailure
				return &http.Response{Request: r, StatusCode: http.StatusServiceUnavailable, Body: http.NoBody}, nil
			}
			return &http.Response{Request: r, StatusCode: http.StatusOK, Body: io.NopCloser(bytes.NewBufferString(`{"data":[{"id":"fake/Model-Q4","loaded":true}]}`))}, nil
		}
		return next.RoundTrip(r)
	})}
	a, j := make(chan error, 1), make(chan error, 1)
	go func() { a <- b.LoadModel(ctx, id) }()
	// Sole tracker poll held on the status gate; synchronize on admission.
	waitFor(t, "load admitted", func() bool { return fakeOMLXLoadPosts(t, b) == 1 && b.PendingAsyncLoad(id) })
	slot := &asyncLoadBindingSlot{}
	go func() { j <- b.LoadModel(context.WithValue(ctx, asyncBindingCtxKey{}, slot), id) }()
	waitFor(t, "joined", func() bool {
		b.mu.Lock()
		defer b.mu.Unlock()
		op := b.lookupAsyncLoadLocked(id)
		return op != nil && slot.done == op.done
	})
	fakeOMLXControl(t, b, "/__control__/release-load")
	resume()
	failRead()
	owner, join := <-a, <-j
	// Give any erroneous delayed tracker cleanup a chance to fire.
	time.Sleep(100 * time.Millisecond)
	after := realLoaded()
	t.Logf("owner=%v joiner=%v unsolicited unloads=%d child loaded=%v", owner, join, fakeOMLXUnloadPosts(t, b), after)
	if owner != nil || join != nil {
		t.Errorf("owner and joiner must agree on the published loaded result: owner=%v joiner=%v", owner, join)
	}
	if !after || fakeOMLXUnloadPosts(t, b) != 0 {
		t.Error("tracker undid a confirmed load without any caller unload")
	}
}

// P1-3: Close() cancels the backend-lifetime shutdown signal in
// BaseURL-only attached mode too: no unload POST and no further polls
// after Close, ownership released, owner woken without unsupported.
func TestR13AttachedCloseStopsTracker(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	held, release := make(chan bool, 1), make(chan struct{})
	resume := sync.OnceFunc(func() { close(release) })
	var closed, final atomic.Bool
	var afterClosePolls, afterCloseUnloads, afterCloseRequests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Count EVERY route arriving after Close, not just status polls.
		if closed.Load() {
			afterCloseRequests.Add(1)
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/load"):
			w.WriteHeader(http.StatusAccepted)
		case strings.HasSuffix(r.URL.Path, "/unload"):
			if closed.Load() {
				afterCloseUnloads.Add(1)
			}
			w.WriteHeader(http.StatusOK)
		case r.URL.Path == "/v1/models/status":
			if closed.Load() {
				afterClosePolls.Add(1)
			} else {
				held <- true
				<-release
			}
			w.WriteHeader(http.StatusNotFound)
		case r.URL.Path == "/admin/api/models":
			w.WriteHeader(http.StatusNotFound)
		case r.URL.Path == "/v1/models":
			if final.Load() {
				_, _ = fmt.Fprint(w, `{"data":[{"id":"fake/Alpha","loaded":true}]}`)
			} else {
				_, _ = fmt.Fprint(w, `{"data":[]}`)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	defer resume()
	b, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, TotalMemoryBytes: 24 << 30})
	if err != nil {
		t.Fatal(err)
	}
	id := "fake/Alpha"
	owner := make(chan error, 1)
	go func() { owner <- b.LoadModel(ctx, id) }()
	select {
	case <-held:
	case <-ctx.Done():
		t.Fatal("status read missing")
	}
	b.mu.Lock()
	op := b.lookupAsyncLoadLocked(id)
	b.mu.Unlock()
	if op == nil {
		t.Fatal("missing admitted operation")
	}
	if err := b.Close(ctx); err != nil {
		t.Fatal(err)
	}
	closed.Store(true)
	// Settlement must complete while the status response is STILL held:
	// Close cancels the registered poll and wakes waiters on shutdown.
	settleCtx, settleCancel := context.WithTimeout(ctx, 300*time.Millisecond)
	settleErr := b.WaitModelLoadSettled(settleCtx, id)
	settleCancel()
	if settleErr != nil {
		t.Fatalf("settlement waiter outlived Close while response held: %v", settleErr)
	}
	resume()
	a := <-owner
	select {
	case <-op.done:
	case <-time.After(720 * time.Millisecond):
	}
	pending := b.PendingAsyncLoad(id)
	t.Logf("owner=%v post-Close requests=%d unloads=%d new status polls=%d pending=%v", a, afterCloseRequests.Load(), afterCloseUnloads.Load(), afterClosePolls.Load(), pending)
	if pending || afterCloseRequests.Load() != 0 || afterCloseUnloads.Load() != 0 || afterClosePolls.Load() != 0 || errors.Is(a, errOMLXStatusUnsupported) {
		t.Error("closed backend still owns and operates on attached server")
	}
	final.Store(true)
	select {
	case <-op.done:
	case <-ctx.Done():
		t.Fatal("probe cleanup failed")
	}
}

// P2: a generation-bound unload checks termination/generation on the
// ORIGINAL binding before waiting on the current operation's reported
// channel: a stale gen-2 unload against a pending gen-4 load fails
// typed immediately instead of waiting out its deadline.
func TestR13StaleBoundUnloadFailsImmediately(t *testing.T) {
	t.Parallel()
	b := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2", "GORACE": "atexit_sleep_ms=0"})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	snap, _, err := b.Snapshot(ctx, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	id := snap.Models[0].ID

	slot := &asyncLoadBindingSlot{}
	loadCtx, loadCancel := context.WithTimeout(ctx, 900*time.Millisecond)
	defer loadCancel()
	ownerDone := make(chan error, 1)
	go func() { ownerDone <- b.LoadModel(context.WithValue(loadCtx, asyncBindingCtxKey{}, slot), id) }()
	waitFor(t, "original accepted", func() bool {
		return fakeOMLXLoadPosts(t, b) == 1 && slot.done != nil && slot.gen != 0
	})
	if err := <-ownerDone; err == nil {
		t.Fatal("held load unexpectedly succeeded")
	}
	origGen, origExited, origDone := slot.gen, slot.exited, slot.done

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
	replCtx, replCancel := context.WithTimeout(ctx, 900*time.Millisecond)
	defer replCancel()
	go func() { repl <- b.LoadModel(replCtx, id) }()
	waitFor(t, "replacement pending", func() bool {
		gen, _, ok := b.AsyncLoadBinding(id)
		return ok && gen != origGen && b.PendingAsyncLoad(id)
	})

	limit, cancel := context.WithTimeout(ctx, 350*time.Millisecond)
	defer cancel()
	before := time.Now()
	err = b.UnloadModelForGeneration(limit, id, origGen, origExited)
	elapsed := time.Since(before)
	t.Logf("stale unload took %s err=%v", elapsed, err)
	if !errors.Is(err, errOMLXGenerationChanged) && !errors.Is(err, errOMLXDeliberateStop) && !errors.Is(err, errOMLXProcessExited) && !errors.Is(err, errOMLXBackendClosed) {
		t.Errorf("stale unload waited on fresh operation: %v", err)
	}
	if elapsed > 300*time.Millisecond {
		t.Errorf("stale unload waited %s instead of failing on the original binding", elapsed)
	}
	<-repl
}
