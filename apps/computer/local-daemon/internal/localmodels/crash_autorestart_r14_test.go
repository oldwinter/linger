package localmodels

import (
	"context"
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

// P1: Close() on an attached backend cancels the registered tracker
// poll and the registered 202-unload poll while responses are held:
// settlement completes immediately, ownership releases, and NO new
// request on ANY route reaches the server after Close.
func TestR14CloseDuringStatusStopsEverything(t *testing.T) {
	t.Parallel()
	for _, action := range []string{"load", "unload"} {
		t.Run(action, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			var closed atomic.Bool
			held, release := make(chan struct{}), make(chan struct{})
			hold := sync.OnceFunc(func() { close(held) })
			resume := sync.OnceFunc(func() { close(release) })
			var mu sync.Mutex
			var late []string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if closed.Load() {
					mu.Lock()
					late = append(late, r.Method+" "+r.URL.Path)
					mu.Unlock()
				}
				switch {
				case strings.HasSuffix(r.URL.Path, "/"+action):
					w.WriteHeader(http.StatusAccepted)
				case r.URL.Path == "/v1/models/status":
					hold()
					select {
					case <-release:
					case <-r.Context().Done():
						return
					}
					w.WriteHeader(http.StatusNotFound)
				case r.URL.Path == "/admin/api/models":
					w.WriteHeader(http.StatusNotFound)
				case r.URL.Path == "/v1/models":
					_, _ = fmt.Fprint(w, `{"data":[]}`)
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
			go func() {
				if action == "load" {
					owner <- b.LoadModel(ctx, id)
				} else {
					owner <- b.UnloadModel(ctx, id)
				}
			}()
			select {
			case <-held:
			case <-ctx.Done():
				t.Fatal("status not started")
			}
			b.mu.Lock()
			op := b.lookupAsyncLoadLocked(id)
			b.mu.Unlock()
			if action == "load" && op == nil {
				t.Fatal("missing admitted operation")
			}
			if err := b.Close(ctx); err != nil {
				t.Fatal(err)
			}
			closed.Store(true)
			waitCtx, endWait := context.WithTimeout(ctx, 300*time.Millisecond)
			defer endWait()
			var waitErr error
			if action == "load" {
				waitErr = b.WaitModelLoadSettled(waitCtx, id)
			}
			pending := b.PendingAsyncLoad(id)
			resume()
			var ownerErr error
			select {
			case ownerErr = <-owner:
			case <-ctx.Done():
				t.Fatal("owner stuck")
			}
			if op != nil {
				select {
				case <-op.done:
				case <-ctx.Done():
					t.Fatal("tracker stuck")
				}
			}
			mu.Lock()
			defer mu.Unlock()
			t.Logf("caller=%v WaitModelLoadSettled=%v pendingAtClose=%v new requests=%v", ownerErr, waitErr, pending, late)
			if len(late) != 0 || waitErr != nil || ownerErr == nil {
				t.Error("poll or settlement waiter outlived Close")
			}
			if op != nil && b.PendingAsyncLoad(id) {
				t.Error("closed backend still pending after settlement")
			}
		})
	}
}

// P1 (cancellation POST guard): with the barrier held at each stage
// (status GET, legacy GET, admin unload POST), Close() must produce
// zero post-Close GETs and POSTs on every route.
func TestR14CancelPostGuardAllRoutes(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"status", "legacy", "admin-unload"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			held, release := make(chan struct{}), make(chan struct{})
			resume := sync.OnceFunc(func() { close(release) })
			block := sync.OnceFunc(func() { close(held); <-release })
			var closed atomic.Bool
			var posts, gets atomic.Int32
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if closed.Load() {
					if r.Method == http.MethodGet {
						gets.Add(1)
					} else {
						posts.Add(1)
					}
				}
				switch {
				case strings.HasSuffix(r.URL.Path, "/load"):
					w.WriteHeader(http.StatusAccepted)
				case r.URL.Path == "/v1/models/status":
					if mode == "status" {
						block()
					}
					w.WriteHeader(http.StatusNotFound)
				case r.URL.Path == "/admin/api/models":
					w.WriteHeader(http.StatusNotFound)
				case r.URL.Path == "/v1/models":
					if mode == "legacy" {
						block()
					}
					_, _ = fmt.Fprint(w, `{"data":[]}`)
				case strings.HasSuffix(r.URL.Path, "/unload"):
					if mode == "admin-unload" {
						block()
					}
					w.WriteHeader(http.StatusNotFound)
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer s.Close()
			defer resume()
			b, err := NewOMLXBackend(OMLXConfig{BaseURL: s.URL, TotalMemoryBytes: 24 << 30})
			if err != nil {
				t.Fatal(err)
			}
			id := "fake/Alpha"
			owner := make(chan error, 1)
			go func() { owner <- b.LoadModel(ctx, id) }()
			select {
			case <-held:
			case <-ctx.Done():
				t.Fatal("missing barrier")
			}
			b.mu.Lock()
			op := b.lookupAsyncLoadLocked(id)
			b.mu.Unlock()
			if op == nil {
				t.Fatal("missing operation")
			}
			if err = b.Close(ctx); err != nil {
				t.Fatal(err)
			}
			closed.Store(true)
			resume()
			select {
			case <-op.done:
			case <-ctx.Done():
				t.Fatal("operation stuck")
			}
			t.Logf("owner=%v post-Close GETs=%d POSTs=%d", <-owner, gets.Load(), posts.Load())
			if posts.Load() != 0 || gets.Load() != 0 {
				t.Error("requests after Close")
			}
		})
	}
}

// P2-1/P2-2: explicit legacy 404/405 publishes unsupported once while
// retaining ownership; transient failures (503/transport/decode)
// recover to loaded with zero unload POSTs; explicit legacy idle
// settles ONLY a standalone 202 unload with zero load admissions.
func TestR14LegacyClassification(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"unload_idle", "load_legacy_404", "load_legacy_405", "load_transport", "load_decode", "load_503"} {
		t.Run(mode, func(t *testing.T) {
			var posts, unloads, reads atomic.Int32
			ctx, cancel := context.WithTimeout(context.Background(), 900*time.Millisecond)
			defer cancel()
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/load"):
					posts.Add(1)
					w.WriteHeader(http.StatusAccepted)
				case strings.HasSuffix(r.URL.Path, "/unload"):
					unloads.Add(1)
					w.WriteHeader(http.StatusAccepted)
				case r.URL.Path == "/v1/models/status":
					w.WriteHeader(http.StatusNotFound)
				case r.URL.Path == "/admin/api/models":
					w.WriteHeader(http.StatusMethodNotAllowed)
				case r.URL.Path == "/v1/models":
					n := reads.Add(1)
					switch mode {
					case "unload_idle":
						_, _ = fmt.Fprint(w, `{"data":[{"id":"fake/Alpha","loaded":false,"is_loading":false}]}`)
						return
					case "load_legacy_404":
						w.WriteHeader(http.StatusNotFound)
						return
					case "load_legacy_405":
						w.WriteHeader(http.StatusMethodNotAllowed)
						return
					case "load_decode":
						if n == 1 {
							_, _ = fmt.Fprint(w, "{")
							return
						}
					case "load_503":
						if n == 1 {
							w.WriteHeader(http.StatusServiceUnavailable)
							return
						}
					}
					_, _ = fmt.Fprint(w, `{"data":[{"id":"fake/Alpha","loaded":true}]}`)
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()
			b, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, TotalMemoryBytes: 24 << 30})
			if err != nil {
				t.Fatal(err)
			}
			defer b.Close(context.Background())
			if mode == "load_transport" {
				next := b.client.Transport
				if next == nil {
					next = http.DefaultTransport
				}
				var fault atomic.Bool
				b.client = &http.Client{Timeout: b.client.Timeout, Transport: r12RoundTripFunc(func(r *http.Request) (*http.Response, error) {
					if r.URL.Path == "/v1/models" && !fault.Swap(true) {
						return nil, io.ErrUnexpectedEOF
					}
					return next.RoundTrip(r)
				})}
			}
			id := "fake/Alpha"
			if mode == "unload_idle" {
				err = b.UnloadModel(ctx, id)
			} else {
				err = b.LoadModel(ctx, id)
			}
			settledCtx, stop := context.WithTimeout(context.Background(), 120*time.Millisecond)
			defer stop()
			settled := b.WaitModelLoadSettled(settledCtx, id)
			t.Logf("loads=%d unloads=%d legacy reads=%d result=%v pending=%v settlement=%v", posts.Load(), unloads.Load(), reads.Load(), err, b.PendingAsyncLoad(id), settled)
			switch mode {
			case "unload_idle":
				if err != nil || posts.Load() != 0 || unloads.Load() != 1 {
					t.Error("explicit unload without a prior load failed on matching legacy idle")
				}
			case "load_legacy_404", "load_legacy_405":
				if !errors.Is(err, errOMLXStatusUnsupported) || settled != nil || !b.PendingAsyncLoad(id) {
					t.Error("permanently unsupported legacy endpoint did not publish typed unsupported and retain ownership")
				}
			default:
				if err != nil || unloads.Load() != 0 || b.PendingAsyncLoad(id) || settled != nil {
					t.Error("transient failure did not settle loaded")
				}
			}
		})
	}
}
