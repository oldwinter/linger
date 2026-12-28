package localmodels

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// P1-1: concurrent joiners + tuning cfg writes race the admission binding
// copy — the immutable tuple is copied per caller under b.mu (no shared
// mutable op.slot). Run under -race (count=20 in verification).
func TestR11JoinSlotRace(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2"})
	snap, _, err := backend.Snapshot(context.Background(), time.Now())
	if err != nil || len(snap.Models) != 1 {
		t.Fatalf("precondition snapshot: err=%v", err)
	}
	modelID := snap.Models[0].ID

	var wg sync.WaitGroup
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = backend.LoadModel(context.Background(), modelID)
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for j := 0; j < 8; j++ {
			n := 2 + (j % 2)
			_ = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{MaxConcurrentRequests: &n}, OMLXRestartTuningOptions{
				StopFn:   func(context.Context) error { return nil },
				StartFn:  func(context.Context, OMLXConfig, map[string]string) error { return nil },
				HealthFn: func(context.Context) bool { return true },
			})
		}
	}()
	waitFor(t, "single POST accepted", func() bool {
		return fakeOMLXLoadPosts(t, backend) == 1
	})
	time.Sleep(300 * time.Millisecond) // let joiners race the accept path
	fakeOMLXControl(t, backend, "/__control__/release-load")
	wg.Wait()
}

// P1-4: dual-unsupported status — an explicitly validated legacy loaded
// state settles the tracker once; without one the caller-visible result
// is unsupported while ownership stays retained (Round-12 semantics:
// never hangs, never falsely succeeds, never releases a queued load).
func TestR11DualUnsupportedSettles(t *testing.T) {
	t.Parallel()
	newBackend := func(t *testing.T, primaryStatus int, legacyPresent bool) *OMLXBackend {
		t.Helper()
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case r.URL.Path == "/admin/api/activity":
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case r.URL.Path == "/v1/models/status":
				w.WriteHeader(primaryStatus)
			case r.URL.Path == "/admin/api/models":
				w.WriteHeader(http.StatusNotFound)
			case r.URL.Path == "/v1/models":
				if legacyPresent {
					_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"fake/Model-Q4","loaded":true}]}`))
				} else {
					_, _ = w.Write([]byte(`{"object":"list","data":[]}`))
				}
			case strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/load"):
				w.WriteHeader(http.StatusAccepted)
			case strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/unload"):
				_, _ = w.Write([]byte(`{}`))
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(server.Close)
		backend, err := NewOMLXBackend(OMLXConfig{BinaryPath: "/usr/local/bin/omlx-fake", BaseURL: server.URL, TotalMemoryBytes: 24 << 30})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })
		return backend
	}

	t.Run("unsupported_without_legacy_signal", func(t *testing.T) {
		backend := newBackend(t, http.StatusMethodNotAllowed, false)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		err := backend.LoadModel(ctx, "fake/Model-Q4")
		if !errors.Is(err, errOMLXStatusUnsupported) {
			t.Fatalf("LoadModel err=%v, want explicit unsupported (never false success/hang)", err)
		}
		// Round-12: the unsupported RESULT is published, but ownership is
		// retained — the queued load may still commit server-side, so an
		// unload must refuse success (never acknowledge an undoable idle).
		if !backend.PendingAsyncLoad("fake/Model-Q4") {
			t.Fatal("unsupported result released queued-load ownership")
		}
		unloadCtx, unloadCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer unloadCancel()
		if err := backend.UnloadModel(unloadCtx, "fake/Model-Q4"); err == nil {
			t.Fatal("UnloadModel acknowledged success behind unconfirmed queued load")
		}
	})

	t.Run("legacy_signal_settles_loaded_once", func(t *testing.T) {
		backend := newBackend(t, http.StatusNotFound, true)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := backend.LoadModel(ctx, "fake/Model-Q4"); err != nil {
			t.Fatalf("LoadModel with legacy signal: %v", err)
		}
		waitFor(t, "tracker settled via legacy signal", func() bool {
			return !backend.PendingAsyncLoad("fake/Model-Q4")
		})
	})
}

// P1-1 (status reads): truncated 200 / 503 primary + 404 fallback is
// NEVER unsupported and never a false success on a held 202.
func TestR11StatusReadFailureNeverFalseSuccess(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"truncated", "503"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			var faultyGETs atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.URL.Path == "/health":
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				case r.URL.Path == "/admin/api/activity":
					_, _ = w.Write([]byte(`{"active_requests":0}`))
				case r.URL.Path == "/v1/models/status":
					faultyGETs.Add(1)
					if mode == "503" {
						w.WriteHeader(http.StatusServiceUnavailable)
						return
					}
					w.Header().Set("Content-Length", "128")
					_, _ = io.WriteString(w, "{")
				case r.URL.Path == "/admin/api/models":
					w.WriteHeader(http.StatusNotFound)
				case strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/load"):
					w.WriteHeader(http.StatusAccepted)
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
			ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
			defer cancel()
			err = backend.LoadModel(ctx, "fake/Model-Q4")
			if err == nil {
				t.Fatalf("false success on held 202 with faulty status reads (mode=%s)", mode)
			}
			if !backend.PendingAsyncLoad("fake/Model-Q4") {
				t.Fatal("held 202 ownership dropped on status read failure")
			}
		})
	}
}

// gatedStatusTransport holds /v1/models/status responses until released.
type gatedStatusTransport struct {
	next    http.RoundTripper
	release chan struct{}
}

func (g *gatedStatusTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Path == "/v1/models/status" {
		<-g.release
	}
	return g.next.RoundTrip(r)
}

// P1-3: tracker and joiner revalidate (gen, deliberate, exited) after
// polling and before success when the child dies mid-poll.
func TestR11JoinerDoesNotTrustStaleLoaded(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2"})
	snap, _, err := backend.Snapshot(context.Background(), time.Now())
	if err != nil || len(snap.Models) != 1 {
		t.Fatalf("precondition snapshot: err=%v", err)
	}
	modelID := snap.Models[0].ID
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseGate := func() { releaseOnce.Do(func() { close(release) }) }
	defer releaseGate()
	next := backend.client.Transport
	if next == nil {
		next = http.DefaultTransport
	}
	backend.client = &http.Client{Transport: &gatedStatusTransport{next: next, release: release}, Timeout: backend.client.Timeout}

	fakeOMLXControl(t, backend, "/__control__/release-load") // server-side loaded=true, polls held by gate

	errs := make(chan error, 2)
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- backend.LoadModel(context.Background(), modelID)
		}()
	}
	waitFor(t, "held 202 pending", func() bool {
		return backend.PendingAsyncLoad(modelID) && fakeOMLXLoadPosts(t, backend) == 1
	})
	killManagedProcess(t, backend)
	_, exited := backend.ProcessGenerationAndExited()
	<-exited
	releaseGate()
	wg.Wait()
	close(errs)
	for err := range errs {
		if err == nil {
			t.Fatal("caller returned success after child exited mid-poll")
		}
	}
	waitFor(t, "pending async cleared after exit", func() bool {
		return !backend.PendingAsyncLoad(modelID)
	})
}
