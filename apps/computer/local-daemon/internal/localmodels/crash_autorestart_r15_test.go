package localmodels

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// P1: a possibly-sent load POST whose response was lost (caller cancel
// mid-POST on either route, or client Timeout with a live parent ctx)
// retains ownership under the tracker: unload refuses, duplicate
// admission is forbidden, and terminal confirmation releases cleanly.
func TestR15MidPostAmbiguousRetainsOwnership(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"admin", "fallback401", "fallback404", "clientTimeout", "shutdown"} {
		t.Run(mode, func(t *testing.T) {
			ctx, stop := context.WithTimeout(context.Background(), 6*time.Second)
			defer stop()
			loading, release, committed := make(chan struct{}), make(chan struct{}), make(chan struct{})
			resume := sync.OnceFunc(func() { close(release) })
			var posts, unloads, reads atomic.Int32
			var loaded atomic.Bool
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/load"):
					if strings.HasPrefix(r.URL.Path, "/admin/") && strings.HasPrefix(mode, "fallback") {
						if mode == "fallback401" {
							w.WriteHeader(http.StatusUnauthorized)
						} else {
							w.WriteHeader(http.StatusNotFound)
						}
						return
					}
					if posts.Add(1) == 1 {
						close(loading)
						<-release
						loaded.Store(true)
						close(committed)
						w.WriteHeader(http.StatusAccepted)
						return
					}
					w.WriteHeader(http.StatusConflict)
				case strings.HasSuffix(r.URL.Path, "/unload"):
					unloads.Add(1)
					loaded.Store(false)
					w.WriteHeader(http.StatusOK)
				case r.URL.Path == "/v1/models/status":
					reads.Add(1)
					_, _ = fmt.Fprintf(w, `{"models":[{"id":"fake/Alpha","loaded":%t,"is_loading":false}]}`, loaded.Load())
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer s.Close()
			defer resume()
			cfg := OMLXConfig{BaseURL: s.URL, TotalMemoryBytes: 24 << 30}
			if mode == "clientTimeout" {
				cfg.HTTPClient = &http.Client{Timeout: 125 * time.Millisecond}
			}
			b, err := NewOMLXBackend(cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer b.Close(ctx)
			id := "fake/Alpha"
			owner := make(chan error, 1)
			loadingCtx, cancel := context.WithCancel(ctx)
			defer cancel()
			go func() { owner <- b.LoadModel(loadingCtx, id) }()
			select {
			case <-loading:
			case <-ctx.Done():
				t.Fatal("server missed load")
			}
			b.mu.Lock()
			op := b.lookupAsyncLoadLocked(id)
			b.mu.Unlock()
			if op == nil {
				t.Fatal("missing admission")
			}
			if mode == "shutdown" {
				if err := b.Close(ctx); err != nil {
					t.Fatal(err)
				}
			} else if mode != "clientTimeout" {
				cancel()
			}
			select {
			case err = <-owner:
			case <-ctx.Done():
				t.Fatal("owner hung")
			}
			if err == nil {
				t.Fatal("owner success after interruption")
			}
			if mode == "shutdown" {
				select {
				case <-op.done:
				case <-time.After(300 * time.Millisecond):
					t.Fatal("Close leaked admission")
				}
				if b.PendingAsyncLoad(id) || reads.Load() != 0 {
					t.Error("unexpected ownership or polls after Close")
				}
				return
			}
			pending := b.PendingAsyncLoad(id)
			unloadErr := b.UnloadModel(ctx, id)
			retryErr := b.LoadModel(ctx, id)
			resume()
			select {
			case <-committed:
			case <-ctx.Done():
				t.Fatal("missing late commit")
			}
			select {
			case <-op.done:
			case <-ctx.Done():
				t.Fatal("no terminal settlement")
			}
			t.Logf("owner=%v pending=%v unload=%v unloadPOSTs=%d retry=%v effectiveLoadPOSTs=%d loadedAfterRelease=%v polls=%d", err, pending, unloadErr, unloads.Load(), retryErr, posts.Load(), loaded.Load(), reads.Load())
			if !pending || unloadErr == nil || unloads.Load() != 0 || posts.Load() != 1 || b.PendingAsyncLoad(id) {
				t.Error("unowned queued load or duplicate admission")
			}
		})
	}
}

// P1: a context cancelled BEFORE dispatch (already-cancelled at entry)
// sends zero load POSTs and releases the admission cleanly: no polls,
// no retained ownership, and a fresh retry succeeds immediately.
func TestR15BeforeSendReleasesCleanly(t *testing.T) {
	t.Parallel()
	ctx, stop := context.WithTimeout(context.Background(), 4*time.Second)
	defer stop()
	var posts, reads atomic.Int32
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/load"):
			posts.Add(1)
			w.WriteHeader(http.StatusOK)
		case r.URL.Path == "/v1/models/status":
			reads.Add(1)
			_, _ = fmt.Fprint(w, `{"models":[{"id":"fake/Alpha","loaded":false,"is_loading":false}]}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer s.Close()
	b, err := NewOMLXBackend(OMLXConfig{BaseURL: s.URL, TotalMemoryBytes: 24 << 30})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close(ctx)
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	id := "fake/Alpha"
	first := b.LoadModel(canceled, id)
	if first == nil || posts.Load() != 0 {
		t.Fatal("expected no load sent")
	}
	time.Sleep(550 * time.Millisecond)
	pending := b.PendingAsyncLoad(id)
	second := b.LoadModel(ctx, id)
	unload := b.UnloadModel(ctx, id)
	t.Logf("canceled before entry: first=%v pending=%v polls=%d live retry=%v total load POSTs=%d unload=%v", first, pending, reads.Load(), second, posts.Load(), unload)
	if pending || second != nil || posts.Load() != 1 {
		t.Error("unsent request permanently blocks fresh load")
	}
}

// P1: cancellation during the settings/prefill PUT (before any load
// POST is dispatched) releases cleanly with zero polls and zero load
// POSTs; a fresh retry succeeds immediately.
func TestR15CancelDuringPrefillReleasesCleanly(t *testing.T) {
	t.Parallel()
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" {
		t.Skip("Apple Silicon only")
	}
	ctx, stop := context.WithTimeout(context.Background(), 4*time.Second)
	defer stop()
	var posts, reads atomic.Int32
	tuning, release := make(chan struct{}), make(chan struct{})
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/settings"):
			close(tuning)
			<-release
			w.WriteHeader(http.StatusOK)
		case strings.HasSuffix(r.URL.Path, "/load"):
			posts.Add(1)
			w.WriteHeader(http.StatusOK)
		case r.URL.Path == "/v1/models/status":
			reads.Add(1)
			_, _ = fmt.Fprint(w, `{"models":[{"id":"fake/Qwen3.5","loaded":false,"is_loading":false}]}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer s.Close()
	defer close(release)
	b, err := NewOMLXBackend(OMLXConfig{BaseURL: s.URL, TotalMemoryBytes: 24 << 30})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close(ctx)
	id := "fake/Qwen3.5"
	owner := make(chan error, 1)
	reqCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() { owner <- b.LoadModel(reqCtx, id) }()
	select {
	case <-tuning:
	case <-ctx.Done():
		t.Fatal("no prefill settings")
	}
	cancel()
	select {
	case err = <-owner:
	case <-ctx.Done():
		t.Fatal("owner hung")
	}
	if err == nil || posts.Load() != 0 {
		t.Fatal("expected no load sent")
	}
	time.Sleep(320 * time.Millisecond)
	pending := b.PendingAsyncLoad(id)
	retry := b.LoadModel(ctx, id)
	t.Logf("canceled during settings: first=%v pending=%v polls=%d retry=%v total load POSTs=%d", err, pending, reads.Load(), retry, posts.Load())
	if pending || retry != nil || posts.Load() != 1 {
		t.Error("unsent request blocked fresh load")
	}
}
