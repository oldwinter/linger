package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type scriptedOMLXAuxPinTransport struct {
	catalogFn     func(req *http.Request) (*http.Response, error)
	statsFn       func(req *http.Request) (*http.Response, error)
	putSettingsFn func(req *http.Request, modelID string, patch map[string]any) (*http.Response, error)
}

func (rt *scriptedOMLXAuxPinTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	switch {
	case req.Method == http.MethodGet && req.URL.Path == "/health":
		return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
	case req.Method == http.MethodGet && req.URL.Path == "/admin/api/activity":
		return jsonOMLXTestResponse(req, http.StatusNotFound, `{"detail":"not found"}`), nil
	case req.Method == http.MethodGet && req.URL.Path == "/admin/api/stats":
		if rt.statsFn != nil {
			return rt.statsFn(req)
		}
		return jsonOMLXTestResponse(req, http.StatusNotFound, `{"detail":"not found"}`), nil
	case req.Method == http.MethodGet && req.URL.Path == "/api/status":
		return jsonOMLXTestResponse(req, http.StatusNotFound, `{"detail":"not found"}`), nil
	case req.Method == http.MethodGet && req.URL.Path == "/v1/models/status":
		if rt.catalogFn != nil {
			return rt.catalogFn(req)
		}
		return jsonOMLXTestResponse(req, http.StatusOK, `{"models":[]}`), nil
	case req.Method == http.MethodPut &&
		strings.HasPrefix(req.URL.Path, "/admin/api/models/") &&
		strings.HasSuffix(req.URL.Path, "/settings"):
		modelID := strings.TrimSuffix(strings.TrimPrefix(req.URL.Path, "/admin/api/models/"), "/settings")
		var patch map[string]any
		if req.Body != nil {
			_ = json.NewDecoder(req.Body).Decode(&patch)
			_ = req.Body.Close()
		}
		if rt.putSettingsFn != nil {
			return rt.putSettingsFn(req, modelID, patch)
		}
		return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
	default:
		return jsonOMLXTestResponse(req, http.StatusNotFound, `{"detail":"not found"}`), nil
	}
}

func jsonOMLXTestResponse(req *http.Request, statusCode int, body string) *http.Response {
	return &http.Response{
		StatusCode: statusCode,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(body)),
		Request:    req,
	}
}

func singleAuxCatalogJSON(embID string, pinned bool) string {
	pinStr := "false"
	if pinned {
		pinStr = "true"
	}
	return `{"models":[` +
		`{"id":"Qwen3.5-9B-MLX-4bit","model_type":"llm","loaded":true,"is_pinned":false,"max_model_len":32768,"actual_size":5800000000},` +
		`{"id":"` + embID + `","model_type":"embedding","loaded":true,"is_pinned":` + pinStr + `,"actual_size":680000000}` +
		`]}`
}

func newAuxPinTestBackend(t *testing.T, clock *testClock, rt http.RoundTripper) *OMLXBackend {
	t.Helper()
	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          "http://127.0.0.1:18080",
		APIKey:           "sk-aux-pin-test",
		TotalMemoryBytes: 24 << 30,
		HTTPClient:       &http.Client{Transport: rt},
		Now:              clock.Now,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() {
		_ = backend.Close(context.Background())
	})
	return backend
}

func TestOMLXAuxPinConcurrentOverlappingSnapshotsSingleInFlight(t *testing.T) {
	t.Parallel()

	t.Run("inflight_success_deduplicates_concurrent_and_subsequent_snapshots", func(t *testing.T) {
		t.Parallel()

		const embID = "Qwen3-Embedding-0.6B-8bit"
		clock := newTestClock(time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))

		var (
			totalPuts      atomic.Int32
			activePuts     atomic.Int32
			maxInFlight    atomic.Int32
			enteredOnce    sync.Once
			firstEnteredCh = make(chan struct{})
			releaseFirstCh = make(chan struct{})
		)

		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, singleAuxCatalogJSON(embID, false)), nil
			},
			putSettingsFn: func(req *http.Request, modelID string, patch map[string]any) (*http.Response, error) {
				if modelID != embID || patch["is_pinned"] != true {
					t.Errorf("unexpected PUT model=%q patch=%+v", modelID, patch)
				}
				totalPuts.Add(1)
				cur := activePuts.Add(1)
				for {
					prev := maxInFlight.Load()
					if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
						break
					}
				}
				defer activePuts.Add(-1)

				enteredOnce.Do(func() { close(firstEnteredCh) })
				<-releaseFirstCh
				return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		errCh := make(chan error, 1)
		go func() {
			_, _, err := backend.Snapshot(context.Background(), clock.Now())
			errCh <- err
		}()

		<-firstEnteredCh

		// Run two overlapping Snapshot calls while the first PUT is still in flight.
		var wg sync.WaitGroup
		for range 2 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
					t.Errorf("overlapping Snapshot failed: %v", err)
				}
			}()
		}
		wg.Wait()

		if got := totalPuts.Load(); got != 1 {
			close(releaseFirstCh)
			bgErr := <-errCh
			t.Fatalf("overlapping Snapshots issued %d PUTs while 1 was in flight, want 1 (first err=%v)", got, bgErr)
		}
		if got := maxInFlight.Load(); got != 1 {
			close(releaseFirstCh)
			bgErr := <-errCh
			t.Fatalf("max concurrent PUTs in flight = %d, want 1 (first err=%v)", got, bgErr)
		}

		close(releaseFirstCh)
		if err := <-errCh; err != nil {
			t.Fatalf("first Snapshot failed: %v", err)
		}

		// Subsequent Snapshot after success must issue zero extra PUTs.
		clock.Advance(30 * time.Second)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("post-pin Snapshot failed: %v", err)
		}
		if got := totalPuts.Load(); got != 1 {
			t.Fatalf("total PUTs after post-pin Snapshot = %d, want 1", got)
		}
	})

	t.Run("inflight_transient_failure_prevents_overlap_then_retries_after_backoff", func(t *testing.T) {
		t.Parallel()

		const embID = "Qwen3-Embedding-0.6B-8bit"
		clock := newTestClock(time.Date(2026, 12, 29, 10, 2, 0, 0, time.UTC))

		var (
			totalPuts      atomic.Int32
			enteredOnce    sync.Once
			firstEnteredCh = make(chan struct{})
			releaseFirstCh = make(chan struct{})
		)

		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, singleAuxCatalogJSON(embID, false)), nil
			},
			putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
				n := totalPuts.Add(1)
				if n == 1 {
					enteredOnce.Do(func() { close(firstEnteredCh) })
					<-releaseFirstCh
					return jsonOMLXTestResponse(req, http.StatusServiceUnavailable, `{"detail":"busy"}`), nil
				}
				return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		errCh := make(chan error, 1)
		go func() {
			_, _, err := backend.Snapshot(context.Background(), clock.Now())
			errCh <- err
		}()
		<-firstEnteredCh

		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			close(releaseFirstCh)
			bgErr := <-errCh
			t.Fatalf("overlapping Snapshot failed: %v (first err=%v)", err, bgErr)
		}
		if got := totalPuts.Load(); got != 1 {
			close(releaseFirstCh)
			bgErr := <-errCh
			t.Fatalf("overlapping Snapshot issued duplicate PUT (%d), want 1 (first err=%v)", got, bgErr)
		}

		close(releaseFirstCh)
		if err := <-errCh; err != nil {
			t.Fatalf("first Snapshot failed: %v", err)
		}

		clock.Advance(omlxAuxPinBaseBackoff)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("post-backoff Snapshot failed: %v", err)
		}
		if got := totalPuts.Load(); got != 2 {
			t.Fatalf("post-backoff PUT count = %d, want 2", got)
		}
		if !backend.IsModelPinned(embID) {
			t.Fatal("expected IsModelPinned=true after retry recovery")
		}
	})
}

func TestOMLXAuxPinTransientRetryBackoffAndUserUnpinDeduplication(t *testing.T) {
	t.Parallel()

	t.Run("http_503_and_429_backoff_then_200_and_user_unpin", func(t *testing.T) {
		t.Parallel()

		const embID = "Qwen3-Embedding-0.6B-8bit"
		clock := newTestClock(time.Date(2026, 12, 29, 10, 5, 0, 0, time.UTC))

		var (
			mu           sync.Mutex
			serverPinned bool
			putCount     int
		)

		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				mu.Lock()
				pinned := serverPinned
				mu.Unlock()
				return jsonOMLXTestResponse(req, http.StatusOK, singleAuxCatalogJSON(embID, pinned)), nil
			},
			putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
				mu.Lock()
				putCount++
				attempt := putCount
				switch attempt {
				case 1:
					mu.Unlock()
					return jsonOMLXTestResponse(req, http.StatusServiceUnavailable, `{"detail":"busy prefill"}`), nil
				case 2:
					mu.Unlock()
					return jsonOMLXTestResponse(req, http.StatusTooManyRequests, `{"detail":"rate limited"}`), nil
				default:
					serverPinned = true
					mu.Unlock()
					return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
				}
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		// Attempt 1 fails with transient 503.
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 1: %v", err)
		}
		if backend.IsModelPinned(embID) {
			t.Fatal("expected IsModelPinned=false after 503")
		}

		// Immediate retry before 2s initial backoff must be gated (0 new PUTs).
		clock.Advance(time.Second)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 2 (within backoff 1): %v", err)
		}
		mu.Lock()
		gotAfterBackoffGate1 := putCount
		mu.Unlock()
		if gotAfterBackoffGate1 != 1 {
			t.Fatalf("PUT count during backoff 1 = %d, want 1", gotAfterBackoffGate1)
		}

		// At t = 2s, initial backoff elapses -> attempt 2 runs and gets 429.
		clock.Advance(time.Second)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 3 (attempt 2): %v", err)
		}
		mu.Lock()
		gotAfterAttempt2 := putCount
		mu.Unlock()
		if gotAfterAttempt2 != 2 {
			t.Fatalf("PUT count after first backoff elapsed = %d, want 2", gotAfterAttempt2)
		}

		// Exponential backoff after 2nd failure is 4s: advancing 3s must stay gated.
		clock.Advance(3 * time.Second)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 4 (within backoff 2): %v", err)
		}
		mu.Lock()
		gotAfterBackoffGate2 := putCount
		mu.Unlock()
		if gotAfterBackoffGate2 != 2 {
			t.Fatalf("PUT count during backoff 2 = %d, want 2", gotAfterBackoffGate2)
		}

		// Advancing 1s more completes the 4s second backoff -> attempt 3 succeeds with 200 OK.
		clock.Advance(time.Second)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 5 (attempt 3 success): %v", err)
		}
		mu.Lock()
		gotAfterSuccess := putCount
		mu.Unlock()
		if gotAfterSuccess != 3 {
			t.Fatalf("PUT count on recovery = %d, want 3", gotAfterSuccess)
		}
		if !backend.IsModelPinned(embID) {
			t.Fatal("expected IsModelPinned=true after 200 OK")
		}

		// User manually unpins the model later in the same generation -> 0 extra PUTs.
		mu.Lock()
		serverPinned = false
		mu.Unlock()
		clock.Advance(2 * time.Minute)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 6 (after user unpin): %v", err)
		}
		mu.Lock()
		gotAfterUserUnpin := putCount
		mu.Unlock()
		if gotAfterUserUnpin != 3 {
			t.Fatalf("PUT count after user unpin = %d, want 3 (0 extra PUTs)", gotAfterUserUnpin)
		}
		if backend.IsModelPinned(embID) {
			t.Fatal("expected IsModelPinned=false after user manually unpinned model")
		}
	})

	t.Run("timeout_and_connection_error_then_200", func(t *testing.T) {
		t.Parallel()

		const embID = "Qwen3-Reranker-0.6B-4bit"
		clock := newTestClock(time.Date(2026, 12, 29, 10, 15, 0, 0, time.UTC))

		var putCount atomic.Int32
		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK,
					`{"models":[{"id":"`+embID+`","model_type":"reranker","loaded":false,"is_pinned":false,"estimated_size":420000000}]}`), nil
			},
			putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
				switch putCount.Add(1) {
				case 1:
					return nil, context.DeadlineExceeded
				case 2:
					return nil, io.ErrUnexpectedEOF
				default:
					return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
				}
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 1 (timeout): %v", err)
		}
		clock.Advance(2 * time.Second)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 2 (transport EOF): %v", err)
		}
		clock.Advance(4 * time.Second)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 3 (200 OK): %v", err)
		}
		if got := putCount.Load(); got != 3 {
			t.Fatalf("PUT count = %d, want 3", got)
		}
		if !backend.IsModelPinned(embID) {
			t.Fatal("expected IsModelPinned=true after retry recovery")
		}

		clock.Advance(5 * time.Minute)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 4: %v", err)
		}
		if got := putCount.Load(); got != 3 {
			t.Fatalf("expected 0 extra PUTs after success, got total=%d", got)
		}
	})
}

func TestOMLXAuxPinExhaustingMaxRetriesStopsInSameGeneration(t *testing.T) {
	t.Parallel()

	const embID = "Qwen3-Embedding-0.6B-8bit"
	clock := newTestClock(time.Date(2026, 12, 29, 10, 30, 0, 0, time.UTC))

	var putCount atomic.Int32
	rt := &scriptedOMLXAuxPinTransport{
		catalogFn: func(req *http.Request) (*http.Response, error) {
			return jsonOMLXTestResponse(req, http.StatusOK, singleAuxCatalogJSON(embID, false)), nil
		},
		putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
			putCount.Add(1)
			return jsonOMLXTestResponse(req, http.StatusServiceUnavailable, `{"detail":"overloaded"}`), nil
		},
	}

	backend := newAuxPinTestBackend(t, clock, rt)

	// 3 attempts across exponential backoff: t=0s, t=2s, t=6s.
	for i, step := range []time.Duration{0, 2 * time.Second, 4 * time.Second} {
		clock.Advance(step)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot attempt %d: %v", i+1, err)
		}
	}
	if got := putCount.Load(); got != 3 {
		t.Fatalf("PUT count after 3 transient failures = %d, want 3", got)
	}

	// Further snapshots in the same generation must never retry once max attempts is exhausted.
	for _, step := range []time.Duration{10 * time.Second, time.Minute, time.Hour} {
		clock.Advance(step)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("post-exhaustion Snapshot: %v", err)
		}
	}
	if got := putCount.Load(); got != 3 {
		t.Fatalf("PUT count after retry budget exhausted = %d, want 3", got)
	}
}

func TestOMLXAuxPinPermanentUnsupportedStatusesNeverRetry(t *testing.T) {
	t.Parallel()

	statuses := []struct {
		name string
		code int
	}{
		{name: "400_bad_request", code: http.StatusBadRequest},
		{name: "401_unauthorized", code: http.StatusUnauthorized},
		{name: "403_forbidden", code: http.StatusForbidden},
		{name: "404_not_found", code: http.StatusNotFound},
		{name: "405_method_not_allowed", code: http.StatusMethodNotAllowed},
		{name: "422_unprocessable_entity", code: http.StatusUnprocessableEntity},
		{name: "501_not_implemented", code: http.StatusNotImplemented},
	}

	for _, tc := range statuses {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			const embID = "Qwen3-Embedding-0.6B-8bit"
			clock := newTestClock(time.Date(2026, 12, 29, 11, 0, 0, 0, time.UTC))

			var putCount atomic.Int32
			rt := &scriptedOMLXAuxPinTransport{
				catalogFn: func(req *http.Request) (*http.Response, error) {
					return jsonOMLXTestResponse(req, http.StatusOK, singleAuxCatalogJSON(embID, false)), nil
				},
				putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
					putCount.Add(1)
					return jsonOMLXTestResponse(req, tc.code, `{"detail":"unsupported"}`), nil
				},
			}

			backend := newAuxPinTestBackend(t, clock, rt)

			if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
				t.Fatalf("Snapshot 1: %v", err)
			}
			if got := putCount.Load(); got != 1 {
				t.Fatalf("initial PUT count = %d, want 1", got)
			}

			for _, wait := range []time.Duration{5 * time.Second, 10 * time.Minute} {
				clock.Advance(wait)
				if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
					t.Fatalf("subsequent Snapshot: %v", err)
				}
			}
			if got := putCount.Load(); got != 1 {
				t.Fatalf("permanent status %d retried (%d PUTs), want 1", tc.code, got)
			}
		})
	}
}

func TestOMLXAuxPinParentContextCancellationPreservesRetryBudget(t *testing.T) {
	t.Parallel()

	t.Run("canceled_before_pin_start", func(t *testing.T) {
		t.Parallel()

		const embID = "Qwen3-Embedding-0.6B-8bit"
		clock := newTestClock(time.Date(2026, 12, 29, 11, 15, 0, 0, time.UTC))

		var (
			mu          sync.Mutex
			cancelOnHit context.CancelFunc
			putCount    atomic.Int32
		)
		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, singleAuxCatalogJSON(embID, false)), nil
			},
			statsFn: func(req *http.Request) (*http.Response, error) {
				resp := jsonOMLXTestResponse(req, http.StatusNotFound, `{"detail":"not found"}`)
				mu.Lock()
				cancelFn := cancelOnHit
				cancelOnHit = nil
				mu.Unlock()
				if cancelFn != nil {
					cancelFn()
				}
				return resp, nil
			},
			putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
				putCount.Add(1)
				return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		ctx, cancel := context.WithCancel(context.Background())
		mu.Lock()
		cancelOnHit = cancel
		mu.Unlock()

		_, _, _ = backend.Snapshot(ctx, clock.Now())
		if got := putCount.Load(); got != 0 {
			t.Fatalf("expected 0 PUTs when parent ctx is canceled before pin loop starts, got %d", got)
		}

		// Subsequent non-canceled Snapshot without advancing clock must succeed immediately.
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("non-canceled Snapshot: %v", err)
		}
		if got := putCount.Load(); got != 1 {
			t.Fatalf("PUT count on subsequent Snapshot = %d, want 1", got)
		}
		if !backend.IsModelPinned(embID) {
			t.Fatal("expected IsModelPinned=true after non-canceled Snapshot")
		}
	})

	t.Run("canceled_mid_request_repeatedly_does_not_burn_attempts", func(t *testing.T) {
		t.Parallel()

		const embID = "Qwen3-Embedding-0.6B-8bit"
		clock := newTestClock(time.Date(2026, 12, 29, 11, 20, 0, 0, time.UTC))

		var (
			mu          sync.Mutex
			cancelOnPut context.CancelFunc
			putCount    atomic.Int32
		)
		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, singleAuxCatalogJSON(embID, false)), nil
			},
			putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
				putCount.Add(1)
				mu.Lock()
				cancelFn := cancelOnPut
				cancelOnPut = nil
				mu.Unlock()
				if cancelFn != nil {
					cancelFn()
					return nil, req.Context().Err()
				}
				return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		// Cancel 5 consecutive attempts mid-request (> max retry count of 3) with zero clock advance.
		for i := range 5 {
			ctx, cancel := context.WithCancel(context.Background())
			mu.Lock()
			cancelOnPut = cancel
			mu.Unlock()
			if _, _, err := backend.Snapshot(ctx, clock.Now()); err != nil {
				t.Fatalf("canceled Snapshot %d returned unexpected error: %v", i+1, err)
			}
		}
		if got := putCount.Load(); got != 5 {
			t.Fatalf("PUT count across 5 mid-request cancellations = %d, want 5", got)
		}

		// Next non-canceled Snapshot (still zero clock advance) must immediately succeed.
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot after cancellations: %v", err)
		}
		if got := putCount.Load(); got != 6 {
			t.Fatalf("PUT count on non-canceled follow-up = %d, want 6", got)
		}
		if !backend.IsModelPinned(embID) {
			t.Fatal("expected IsModelPinned=true after follow-up Snapshot")
		}
	})
}

func TestOMLXAuxPinGenerationRestartResetsAndFencesStaleInFlightCompletion(t *testing.T) {
	t.Parallel()

	t.Run("restart_resets_succeeded_unsupported_and_exhausted_states", func(t *testing.T) {
		t.Parallel()

		const (
			embOK  = "Qwen3-Embedding-OK"
			emb404 = "Qwen3-Embedding-404"
			rer503 = "Qwen3-Reranker-503"
		)
		clock := newTestClock(time.Date(2026, 12, 29, 11, 30, 0, 0, time.UTC))

		var (
			mu          sync.Mutex
			restarted   bool
			putsByModel = map[string]int{}
		)
		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, `{"models":[`+
					`{"id":"`+embOK+`","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":500000000},`+
					`{"id":"`+emb404+`","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":500000000},`+
					`{"id":"`+rer503+`","model_type":"reranker","loaded":false,"is_pinned":false,"estimated_size":400000000}`+
					`]}`), nil
			},
			putSettingsFn: func(req *http.Request, modelID string, _ map[string]any) (*http.Response, error) {
				mu.Lock()
				putsByModel[modelID]++
				afterRestart := restarted
				mu.Unlock()
				if afterRestart {
					return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
				}
				switch modelID {
				case embOK:
					return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
				case emb404:
					return jsonOMLXTestResponse(req, http.StatusNotFound, `{"detail":"not found"}`), nil
				default:
					return jsonOMLXTestResponse(req, http.StatusServiceUnavailable, `{"detail":"busy"}`), nil
				}
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		for _, step := range []time.Duration{0, 2 * time.Second, 4 * time.Second, time.Minute} {
			clock.Advance(step)
			if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
				t.Fatalf("gen 0 Snapshot: %v", err)
			}
		}
		mu.Lock()
		if putsByModel[embOK] != 1 || putsByModel[emb404] != 1 || putsByModel[rer503] != 3 {
			t.Fatalf("unexpected gen 0 PUT counts: %+v", putsByModel)
		}
		mu.Unlock()

		// Advance processGeneration via Stop (simulating process restart to new generation).
		if err := backend.Stop(context.Background()); err != nil {
			t.Fatalf("Stop: %v", err)
		}
		mu.Lock()
		restarted = true
		mu.Unlock()

		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("gen 1 Snapshot: %v", err)
		}
		mu.Lock()
		gotOK := putsByModel[embOK]
		got404 := putsByModel[emb404]
		got503 := putsByModel[rer503]
		mu.Unlock()
		if gotOK != 2 || got404 != 2 || got503 != 4 {
			t.Fatalf("expected all 3 models re-pinned once after generation restart, got ok=%d 404=%d 503=%d", gotOK, got404, got503)
		}
		for _, id := range []string{embOK, emb404, rer503} {
			if !backend.IsModelPinned(id) {
				t.Fatalf("expected IsModelPinned(%q)=true in new generation", id)
			}
		}
	})

	t.Run("stale_inflight_404_after_stop_does_not_poison_new_generation", func(t *testing.T) {
		t.Parallel()

		const embRace = "Qwen3-Embedding-Race"
		clock := newTestClock(time.Date(2026, 12, 29, 11, 45, 0, 0, time.UTC))

		var (
			calls            atomic.Int32
			stale404Returned atomic.Bool
			gen0Entered      = make(chan struct{})
			releaseGen0      = make(chan struct{})
		)

		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, singleAuxCatalogJSON(embRace, false)), nil
			},
			putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
				switch calls.Add(1) {
				case 1:
					close(gen0Entered)
					<-releaseGen0
					if req.Context().Err() == nil {
						t.Error("expected old generation request context to be canceled by Stop")
					}
					stale404Returned.Store(true)
					return jsonOMLXTestResponse(req, http.StatusNotFound, `{"detail":"stale 404"}`), nil
				case 2:
					return jsonOMLXTestResponse(req, http.StatusServiceUnavailable, `{"detail":"gen1 busy"}`), nil
				default:
					return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
				}
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		gen0Done := make(chan error, 1)
		go func() {
			_, _, err := backend.Snapshot(context.Background(), clock.Now())
			gen0Done <- err
		}()
		select {
		case <-gen0Entered:
		case <-time.After(2 * time.Second):
			close(releaseGen0)
			t.Fatal("timed out waiting for gen 0 PUT")
		}

		if err := backend.Stop(context.Background()); err != nil {
			close(releaseGen0)
			gen0Err := <-gen0Done
			t.Fatalf("Stop: %v (gen0 err=%v)", err, gen0Err)
		}

		// Finish new-generation Snapshot 1 (transient 503) before old 404 finishes.
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			close(releaseGen0)
			gen0Err := <-gen0Done
			t.Fatalf("gen 1 Snapshot 1: %v (gen0 err=%v)", err, gen0Err)
		}

		close(releaseGen0)
		if err := <-gen0Done; err != nil {
			t.Fatalf("gen 0 Snapshot returned error: %v", err)
		}
		if !stale404Returned.Load() {
			t.Fatal("expected stale gen 0 404 branch to execute")
		}

		backend.mu.Lock()
		st := backend.auxPinStates[embRace]
		inflightCount := len(backend.inflightCancels)
		var gotStatus omlxAuxPinStatus
		var gotInFlight bool
		if st != nil {
			gotStatus = st.status
			gotInFlight = st.inFlight
		}
		backend.mu.Unlock()
		if st == nil || gotInFlight || gotStatus != omlxAuxPinRetryable || inflightCount != 0 {
			t.Fatalf("stale 404 altered gen 1 state: st=%+v inflightCancels=%d", st, inflightCount)
		}

		// Advance 2s backoff in gen 1: embRace must retry and succeed.
		clock.Advance(2 * time.Second)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("gen 1 Snapshot 2: %v", err)
		}
		if !backend.IsModelPinned(embRace) {
			t.Fatal("expected embRace to retry and succeed in gen 1 after stale gen 0 404 was fenced")
		}
		if got := calls.Load(); got != 3 {
			t.Fatalf("total PUT calls = %d, want 3", got)
		}
	})

	t.Run("stale_inflight_200_after_stop_does_not_poison_new_generation", func(t *testing.T) {
		t.Parallel()

		const rerStale = "Qwen3-Reranker-Stale200"
		clock := newTestClock(time.Date(2026, 12, 29, 11, 50, 0, 0, time.UTC))

		var (
			calls            atomic.Int32
			stale200Returned atomic.Bool
			gen0Entered      = make(chan struct{})
			releaseGen0      = make(chan struct{})
		)

		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, singleAuxCatalogJSON(rerStale, false)), nil
			},
			putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
				if calls.Add(1) == 1 {
					close(gen0Entered)
					<-releaseGen0
					if req.Context().Err() == nil {
						t.Error("expected old generation request context to be canceled by Stop")
					}
					stale200Returned.Store(true)
					return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"stale ok"}`), nil
				}
				return jsonOMLXTestResponse(req, http.StatusNotFound, `{"detail":"unsupported in gen 1"}`), nil
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		gen0Done := make(chan error, 1)
		go func() {
			_, _, err := backend.Snapshot(context.Background(), clock.Now())
			gen0Done <- err
		}()
		select {
		case <-gen0Entered:
		case <-time.After(2 * time.Second):
			close(releaseGen0)
			t.Fatal("timed out waiting for gen 0 PUT")
		}

		if err := backend.Stop(context.Background()); err != nil {
			close(releaseGen0)
			gen0Err := <-gen0Done
			t.Fatalf("Stop: %v (gen0 err=%v)", err, gen0Err)
		}

		// Finish new-generation Snapshot returning permanent 404 before releasing old 200.
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			close(releaseGen0)
			gen0Err := <-gen0Done
			t.Fatalf("gen 1 Snapshot: %v (gen0 err=%v)", err, gen0Err)
		}

		close(releaseGen0)
		if err := <-gen0Done; err != nil {
			t.Fatalf("gen 0 Snapshot returned error: %v", err)
		}
		if !stale200Returned.Load() {
			t.Fatal("expected stale gen 0 200 branch to execute")
		}
		if backend.IsModelPinned(rerStale) {
			t.Fatal("stale gen 0 200 poisoned new generation pin cache")
		}

		backend.mu.Lock()
		st := backend.auxPinStates[rerStale]
		inflightCount := len(backend.inflightCancels)
		var gotStatus omlxAuxPinStatus
		var gotInFlight bool
		if st != nil {
			gotStatus = st.status
			gotInFlight = st.inFlight
		}
		backend.mu.Unlock()
		if st == nil || gotInFlight || gotStatus != omlxAuxPinUnsupported || inflightCount != 0 {
			t.Fatalf("unexpected gen 1 state after stale 200: st=%+v inflightCancels=%d", st, inflightCount)
		}

		// Follow-up Snapshot in gen 1 must issue zero extra PUTs.
		clock.Advance(10 * time.Second)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("gen 1 follow-up Snapshot: %v", err)
		}
		if got := calls.Load(); got != 2 {
			t.Fatalf("total PUT calls = %d, want 2", got)
		}
	})
}

func TestOMLXAuxPinMultiCandidateFairnessAndBoundedSnapshotBudget(t *testing.T) {
	t.Parallel()

	const (
		candA = "Qwen3-Embedding-SlowA"
		candB = "Qwen3-Embedding-FastB"
		candC = "Qwen3-Reranker-FastC"
	)
	threeAuxCatalog := `{"models":[` +
		`{"id":"` + candA + `","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":500000000},` +
		`{"id":"` + candB + `","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":500000000},` +
		`{"id":"` + candC + `","model_type":"reranker","loaded":false,"is_pinned":false,"estimated_size":400000000}` +
		`]}`

	t.Run("three_slow_candidates_bounded_to_1s_total_per_snapshot", func(t *testing.T) {
		t.Parallel()

		clock := newTestClock(time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC))

		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, threeAuxCatalog), nil
			},
			putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
				const simulatedCost = 700 * time.Millisecond
				if deadline, ok := req.Context().Deadline(); ok {
					rem := time.Until(deadline)
					if rem < 600*time.Millisecond {
						// Request context deadline was clamped to remaining snapshot budget (< 700ms).
						// Advance by the clamped 300ms remaining budget and time out.
						clock.Advance(300 * time.Millisecond)
						return nil, context.DeadlineExceeded
					}
				}
				clock.Advance(simulatedCost)
				return jsonOMLXTestResponse(req, http.StatusServiceUnavailable, `{"detail":"slow"}`), nil
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		start := clock.Now()
		if _, _, err := backend.Snapshot(context.Background(), start); err != nil {
			t.Fatalf("Snapshot: %v", err)
		}
		elapsed := clock.Now().Sub(start)
		if elapsed > time.Second {
			t.Fatalf("Snapshot spent %v pinning multiple slow candidates, want <= 1s", elapsed)
		}
	})

	t.Run("slow_candidate_a_never_starves_unattempted_b_and_c", func(t *testing.T) {
		t.Parallel()

		clock := newTestClock(time.Date(2026, 12, 29, 12, 10, 0, 0, time.UTC))

		var (
			mu    sync.Mutex
			calls []string
		)
		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, threeAuxCatalog), nil
			},
			putSettingsFn: func(req *http.Request, modelID string, _ map[string]any) (*http.Response, error) {
				mu.Lock()
				calls = append(calls, modelID)
				mu.Unlock()
				if modelID == candA {
					// Slow candidate A burns its available timeout budget (1s when first,
					// or 800ms when clamped after candB and candC each used 100ms).
					budget := time.Second
					if deadline, ok := req.Context().Deadline(); ok {
						if rem := time.Until(deadline); rem < 900*time.Millisecond {
							budget = 800 * time.Millisecond
						}
					}
					clock.Advance(budget)
					return nil, context.DeadlineExceeded
				}
				clock.Advance(100 * time.Millisecond)
				return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		// Snapshot 1: candA runs and burns the entire 1s budget; candB and candC wait for next snapshot.
		snap1Start := clock.Now()
		if _, _, err := backend.Snapshot(context.Background(), snap1Start); err != nil {
			t.Fatalf("Snapshot 1: %v", err)
		}
		if elapsed := clock.Now().Sub(snap1Start); elapsed > time.Second {
			t.Fatalf("Snapshot 1 elapsed = %v, want <= 1s", elapsed)
		}
		mu.Lock()
		snap1Calls := append([]string(nil), calls...)
		calls = nil
		mu.Unlock()
		if len(snap1Calls) != 1 || snap1Calls[0] != candA {
			t.Fatalf("Snapshot 1 PUT calls = %v, want [%s]", snap1Calls, candA)
		}

		// Advance 5s so candA's 2s retry backoff has ALSO elapsed (all 3 are eligible).
		// Snapshot 2 MUST prioritize unattempted candB and candC ahead of previously failed candA!
		clock.Advance(5 * time.Second)
		snap2Start := clock.Now()
		if _, _, err := backend.Snapshot(context.Background(), snap2Start); err != nil {
			t.Fatalf("Snapshot 2: %v", err)
		}
		if elapsed := clock.Now().Sub(snap2Start); elapsed > time.Second {
			t.Fatalf("Snapshot 2 elapsed = %v, want <= 1s", elapsed)
		}
		mu.Lock()
		snap2Calls := append([]string(nil), calls...)
		mu.Unlock()
		if len(snap2Calls) < 2 || snap2Calls[0] != candB || snap2Calls[1] != candC {
			t.Fatalf("Snapshot 2 failed to prioritize unattempted B and C ahead of slow A: got %v", snap2Calls)
		}
		if !backend.IsModelPinned(candB) || !backend.IsModelPinned(candC) {
			t.Fatalf("expected candB and candC pinned on Snapshot 2, got B=%v C=%v",
				backend.IsModelPinned(candB), backend.IsModelPinned(candC))
		}
	})

	t.Run("round_robin_fairness_rotates_among_retryable_candidates", func(t *testing.T) {
		t.Parallel()

		clock := newTestClock(time.Date(2026, 12, 29, 12, 20, 0, 0, time.UTC))

		var (
			mu       sync.Mutex
			snapshot int
			calls    []string
		)
		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, threeAuxCatalog), nil
			},
			putSettingsFn: func(req *http.Request, modelID string, _ map[string]any) (*http.Response, error) {
				mu.Lock()
				curSnap := snapshot
				calls = append(calls, modelID)
				mu.Unlock()

				switch curSnap {
				case 1:
					// All 3 fail fast with 503 on Snapshot 1 -> all 3 enter retryable state.
					return jsonOMLXTestResponse(req, http.StatusServiceUnavailable, `{"detail":"busy"}`), nil
				case 2:
					// On Snapshot 2, candA hangs and burns the entire 1s budget.
					clock.Advance(time.Second)
					return nil, context.DeadlineExceeded
				default:
					// On Snapshot 3, candB and candC recover quickly while candA stays slow.
					if modelID == candA {
						budget := time.Second
						if deadline, ok := req.Context().Deadline(); ok {
							if rem := time.Until(deadline); rem < 900*time.Millisecond {
								budget = 800 * time.Millisecond
							}
						}
						clock.Advance(budget)
						return nil, context.DeadlineExceeded
					}
					clock.Advance(100 * time.Millisecond)
					return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
				}
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		mu.Lock()
		snapshot = 1
		mu.Unlock()
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 1: %v", err)
		}

		clock.Advance(omlxAuxPinBaseBackoff)
		mu.Lock()
		snapshot = 2
		calls = nil
		mu.Unlock()
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 2: %v", err)
		}

		// Advance past candA's second backoff (4s) as well so all 3 retryable candidates are eligible.
		// Least-recently-attempted rotation must try candB and candC BEFORE candA!
		clock.Advance(5 * time.Second)
		mu.Lock()
		snapshot = 3
		calls = nil
		mu.Unlock()
		snap3Start := clock.Now()
		if _, _, err := backend.Snapshot(context.Background(), snap3Start); err != nil {
			t.Fatalf("Snapshot 3: %v", err)
		}
		if elapsed := clock.Now().Sub(snap3Start); elapsed > time.Second {
			t.Fatalf("Snapshot 3 elapsed = %v, want <= 1s", elapsed)
		}
		mu.Lock()
		snap3Calls := append([]string(nil), calls...)
		mu.Unlock()
		if len(snap3Calls) < 2 || snap3Calls[0] != candB || snap3Calls[1] != candC {
			t.Fatalf("Snapshot 3 did not rotate retryable candB and candC ahead of slow candA: got %v", snap3Calls)
		}
		if !backend.IsModelPinned(candB) || !backend.IsModelPinned(candC) {
			t.Fatalf("expected candB and candC pinned on Snapshot 3, got B=%v C=%v",
				backend.IsModelPinned(candB), backend.IsModelPinned(candC))
		}
	})

	t.Run("clamped_to_shorter_parent_context_deadline", func(t *testing.T) {
		t.Parallel()

		const embID = "Qwen3-Embedding-0.6B-8bit"
		clock := newTestClock(time.Date(2026, 12, 29, 12, 30, 0, 0, time.UTC))

		var observedBudget atomic.Int64
		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, singleAuxCatalogJSON(embID, false)), nil
			},
			putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
				deadline, ok := req.Context().Deadline()
				if !ok {
					t.Error("expected PUT request context to carry a deadline")
				} else {
					observedBudget.Store(int64(time.Until(deadline)))
				}
				return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
		defer cancel()
		if _, _, err := backend.Snapshot(ctx, clock.Now()); err != nil {
			t.Fatalf("Snapshot with 250ms parent deadline: %v", err)
		}
		if got := time.Duration(observedBudget.Load()); got <= 0 || got > 300*time.Millisecond {
			t.Fatalf("observed PUT context remaining budget = %v, want clamped to <= 250ms parent deadline", got)
		}
	})
}

func newAuxPinLoopbackTestBackend(t *testing.T, catalog string, putHandler http.HandlerFunc) *OMLXBackend {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			_, _ = io.Copy(io.Discard, r.Body)
			putHandler(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = io.WriteString(w, `{"status":"ok"}`)
		case "/v1/models/status":
			_, _ = io.WriteString(w, catalog)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          srv.URL,
		APIKey:           "sk-aux-pin-loopback",
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() {
		_ = backend.Close(context.Background())
	})
	return backend
}

func TestOMLXAuxPinSwitchingProtocolsUpgradeClosesImmediatelyWithoutBlocking(t *testing.T) {
	t.Parallel()

	const embID = "slow-upgrade-emb"
	var calls atomic.Int32
	entered := make(chan struct{})
	var enteredOnce sync.Once
	releasePeer := make(chan struct{})
	var releaseOnce sync.Once
	closePeer := func() { releaseOnce.Do(func() { close(releasePeer) }) }
	t.Cleanup(closePeer)

	backend := newAuxPinLoopbackTestBackend(t, singleAuxCatalogJSON(embID, false), func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Error("expected http.Hijacker on loopback test response")
			return
		}
		conn, buf, err := hj.Hijack()
		if err != nil {
			t.Errorf("Hijack: %v", err)
			return
		}
		defer func() { _ = conn.Close() }()
		enteredOnce.Do(func() { close(entered) })
		_, _ = fmt.Fprint(buf, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: demo\r\n\r\n")
		_ = buf.Flush()
		<-releasePeer
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	done := make(chan error, 1)
	go func() {
		_, _, err := backend.Snapshot(ctx, time.Now())
		done <- err
	}()

	var (
		snapDone bool
		snapErr  error
	)
	select {
	case <-entered:
	case snapErr = <-done:
		snapDone = true
		select {
		case <-entered:
		default:
			t.Fatalf("Snapshot returned before PUT entered: %v", snapErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for PUT handler")
	}

	if !snapDone {
		select {
		case snapErr = <-done:
		case <-time.After(1200 * time.Millisecond):
			closePeer()
			t.Fatalf("Snapshot blocked on idle 101 upgraded stream; final err=%v", <-done)
		}
	}
	if snapErr != nil {
		t.Fatalf("Snapshot failed on 101 response: %v", snapErr)
	}

	backend.mu.Lock()
	st := backend.auxPinStates[embID]
	inflightCount := len(backend.inflightCancels)
	var gotStatus omlxAuxPinStatus
	var gotInFlight bool
	if st != nil {
		gotStatus = st.status
		gotInFlight = st.inFlight
	}
	backend.mu.Unlock()
	if st == nil || gotInFlight || gotStatus != omlxAuxPinUnsupported || inflightCount != 0 {
		t.Fatalf("unexpected state after 101 response: st=%+v inflightCancels=%d", st, inflightCount)
	}

	// Second Snapshot while upgraded peer handler has not yet noticed must issue zero extra PUTs.
	if _, _, err := backend.Snapshot(context.Background(), time.Now()); err != nil {
		t.Fatalf("second Snapshot: %v", err)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("PUT count after 101 classification = %d, want 1", got)
	}
}

func TestOMLXAuxPinRetryTargetsExactCatalogServedIDDespiteWireAliasCollision(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name         string
		chatServedID string
		auxServedID  string
		chatPinned   bool
	}{
		{
			name:         "aux_served_id_matches_chat_wire_id",
			chatServedID: "team/alpha",
			auxServedID:  "team--alpha",
			chatPinned:   false,
		},
		{
			name:         "chat_served_id_matches_aux_wire_id",
			chatServedID: "team--alpha",
			auxServedID:  "team/alpha",
			chatPinned:   false,
		},
		{
			name:         "distinct_slash_ids_share_normalized_wire_id",
			chatServedID: "team/a--b",
			auxServedID:  "team--a/b",
			chatPinned:   false,
		},
		{
			name:         "non_colliding_control",
			chatServedID: "team/alpha",
			auxServedID:  "team/embed",
			chatPinned:   false,
		},
		{
			name:         "genuinely_pinned_chat_control",
			chatServedID: "team/alpha",
			auxServedID:  "team--alpha",
			chatPinned:   true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			clock := newTestClock(time.Date(2026, 12, 29, 13, 0, 0, 0, time.UTC))
			wantPutPath := "/admin/api/models/" + url.PathEscape(tc.auxServedID) + "/settings"
			wantUnloadPath := "/admin/api/models/" + url.PathEscape(tc.chatServedID) + "/unload"

			var (
				mu           sync.Mutex
				escapedPaths []string
				unloadPaths  []string
				auxPinned    bool
				chatLoaded   = true
			)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodPut:
					_, _ = io.Copy(io.Discard, r.Body)
					mu.Lock()
					escapedPaths = append(escapedPaths, r.URL.EscapedPath())
					callNum := len(escapedPaths)
					if callNum >= 2 {
						auxPinned = true
					}
					mu.Unlock()
					if callNum == 1 {
						w.WriteHeader(http.StatusServiceUnavailable)
						return
					}
					w.WriteHeader(http.StatusNoContent)
				case r.Method == http.MethodPost && strings.HasSuffix(r.URL.EscapedPath(), "/unload"):
					_, _ = io.Copy(io.Discard, r.Body)
					mu.Lock()
					unloadPaths = append(unloadPaths, r.URL.EscapedPath())
					chatLoaded = false
					mu.Unlock()
					w.Header().Set("Content-Type", "application/json")
					_, _ = io.WriteString(w, `{"status":"ok"}`)
				default:
					w.Header().Set("Content-Type", "application/json")
					switch r.URL.Path {
					case "/health":
						_, _ = io.WriteString(w, `{"status":"ok"}`)
					case "/v1/models/status":
						mu.Lock()
						curAuxPinned := auxPinned
						curChatLoaded := chatLoaded
						mu.Unlock()
						_, _ = fmt.Fprintf(w,
							`{"models":[{"id":%q,"model_type":"llm","loaded":%t,"is_pinned":%t,"max_model_len":32768,"actual_size":5800000000},{"id":%q,"model_type":"embedding","loaded":true,"is_pinned":%t,"actual_size":500000000}]}`,
							tc.chatServedID,
							curChatLoaded,
							tc.chatPinned,
							tc.auxServedID,
							curAuxPinned,
						)
					default:
						w.WriteHeader(http.StatusNotFound)
					}
				}
			}))
			t.Cleanup(srv.Close)

			backend, err := NewOMLXBackend(OMLXConfig{
				BaseURL:          srv.URL,
				APIKey:           "sk-aux-pin-alias",
				TotalMemoryBytes: 24 << 30,
				Now:              clock.Now,
			})
			if err != nil {
				t.Fatalf("NewOMLXBackend: %v", err)
			}
			lib := New(Options{
				Backends:       []LocalModelBackend{backend},
				StateDirectory: t.TempDir(),
			})
			t.Cleanup(func() {
				lib.Close()
				_ = backend.Close(context.Background())
			})

			ctx := context.Background()
			arb := newFakeArbiterGuard()
			arb.setExclusive(true)
			lib.SetMemoryArbiter(arb)

			var chatWireID string
			for step := 1; step <= 3; step++ {
				snap := lib.Refresh(ctx)
				if len(snap.Models) != 1 || snap.Models[0].State != "loaded" {
					t.Fatalf("Refresh %d snapshot = %+v, want 1 loaded chat model", step, snap)
				}
				chatWireID = snap.Models[0].ID
				if gotServed := backend.resolveServedModelID(chatWireID); gotServed != tc.chatServedID {
					t.Fatalf("Refresh %d resolveServedModelID(%q) = %q, want %q", step, chatWireID, gotServed, tc.chatServedID)
				}
				if got := backend.IsModelPinned(tc.chatServedID); got != tc.chatPinned {
					t.Fatalf("Refresh %d IsModelPinned(chatServed=%q) = %v, want %v", step, tc.chatServedID, got, tc.chatPinned)
				}
				if got := backend.IsModelPinned(chatWireID); got != tc.chatPinned {
					t.Fatalf("Refresh %d IsModelPinned(chatWire=%q) = %v, want %v", step, chatWireID, got, tc.chatPinned)
				}
				wantAuxPinned := step >= 2
				embs := backend.EmbeddingModels()
				if len(embs) != 1 || embs[0].ServedModel != tc.auxServedID {
					t.Fatalf("Refresh %d EmbeddingModels() = %+v, want 1 embedding for %q", step, embs, tc.auxServedID)
				}
				if got := backend.IsModelPinned(embs[0].ID); got != wantAuxPinned {
					t.Fatalf("Refresh %d IsModelPinned(emb.ID=%q) = %v, want %v", step, embs[0].ID, got, wantAuxPinned)
				}
				if got := backend.IsModelPinned("omlx-embed:" + tc.auxServedID); got != wantAuxPinned {
					t.Fatalf("Refresh %d IsModelPinned(omlx-embed:%s) = %v, want %v", step, tc.auxServedID, got, wantAuxPinned)
				}
				if tc.auxServedID != chatWireID {
					if got := backend.IsModelPinned(tc.auxServedID); got != wantAuxPinned {
						t.Fatalf("Refresh %d IsModelPinned(auxServed=%q) = %v, want %v", step, tc.auxServedID, got, wantAuxPinned)
					}
				}
				auxFootprints := lib.LoadedAuxiliaryModels()
				if len(auxFootprints) != 1 || auxFootprints[0].MemoryBytes != 500_000_000 {
					t.Fatalf("Refresh %d LoadedAuxiliaryModels() = %+v, want 1 loaded 500MB auxiliary footprint", step, auxFootprints)
				}
				if auxFootprints[0].Pinned != wantAuxPinned {
					t.Fatalf("Refresh %d LoadedAuxiliaryModels()[0].Pinned = %v, want %v", step, auxFootprints[0].Pinned, wantAuxPinned)
				}
				for _, auxSelector := range []string{"omlx-embed:" + tc.auxServedID, "omlx-embed:" + embs[0].ID} {
					rel, leaseErr := lib.AcquireAuxiliaryUseCheckedWithError(auxSelector)
					if wantAuxPinned {
						if leaseErr != nil {
							t.Fatalf("Refresh %d AcquireAuxiliaryUseCheckedWithError(%s) err = %v, want nil for pinned embedding", step, auxSelector, leaseErr)
						}
						rel()
					} else if leaseErr == nil {
						rel()
						t.Fatalf("Refresh %d AcquireAuxiliaryUseCheckedWithError(%s) succeeded while unpinned under active exclusive lease", step, auxSelector)
					}
				}
				wantCanUnload := !tc.chatPinned
				if got := lib.CanUnloadIdle(chatWireID); got != wantCanUnload {
					t.Fatalf("Refresh %d CanUnloadIdle(%q) = %v, want %v", step, chatWireID, got, wantCanUnload)
				}
				clock.Advance(3 * time.Second)
			}

			mu.Lock()
			gotPaths := append([]string(nil), escapedPaths...)
			mu.Unlock()
			if len(gotPaths) != 2 || gotPaths[0] != wantPutPath || gotPaths[1] != wantPutPath {
				t.Fatalf("PUT escaped paths = %v, want [%s %s]", gotPaths, wantPutPath, wantPutPath)
			}

			report := lib.UnloadIdleModels(ctx, chatWireID)
			if tc.chatPinned {
				if report.Confirmed != 0 || report.Failed != 1 || len(report.Failures) != 1 || report.Failures[0].Code != "model_pinned" {
					t.Fatalf("UnloadIdleModels on pinned chat = %+v, want model_pinned failure", report)
				}
				return
			}
			if report.Confirmed != 1 || report.Failed != 0 {
				t.Fatalf("UnloadIdleModels on unpinned chat = %+v, want Confirmed=1 Failed=0", report)
			}
			mu.Lock()
			gotUnloads := append([]string(nil), unloadPaths...)
			mu.Unlock()
			if len(gotUnloads) != 1 || gotUnloads[0] != wantUnloadPath {
				t.Fatalf("unload escaped paths = %v, want [%s]", gotUnloads, wantUnloadPath)
			}
		})
	}
}

func TestOMLXAuxPinShortParentDeadlinesRotateCandidatesWithoutStarvationOrRetryBurn(t *testing.T) {
	t.Parallel()

	const catalog = `{"models":[` +
		`{"id":"slow-A","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":400000000},` +
		`{"id":"fast-B","model_type":"reranker","loaded":true,"is_pinned":false,"actual_size":300000000}` +
		`]}`

	t.Run("rotates_past_slow_first_candidate_to_pin_later_unattempted_candidate", func(t *testing.T) {
		t.Parallel()

		var aCount, bCount atomic.Int32
		backend := newAuxPinLoopbackTestBackend(t, catalog, func(w http.ResponseWriter, r *http.Request) {
			if strings.Contains(r.URL.Path, "slow-A") {
				aCount.Add(1)
				select {
				case <-r.Context().Done():
				case <-time.After(2 * time.Second):
				}
				return
			}
			bCount.Add(1)
			w.WriteHeader(http.StatusNoContent)
		})

		var sawFastBPinned bool
		for i := range 5 {
			ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
			_, _, err := backend.Snapshot(ctx, time.Now())
			cancel()
			if err != nil {
				t.Fatalf("Snapshot %d: %v", i+1, err)
			}
			if backend.IsModelPinned("fast-B") {
				sawFastBPinned = true
			}
		}

		if gotB := bCount.Load(); gotB != 1 {
			t.Fatalf("fast-B PUT count = %d, want 1 (slow-A count = %d)", gotB, aCount.Load())
		}
		if !sawFastBPinned {
			t.Fatal("expected fast-B to report IsModelPinned=true on the snapshot that pinned it")
		}
		backend.mu.Lock()
		stA := backend.auxPinStates["slow-A"]
		stB := backend.auxPinStates["fast-B"]
		inflightCount := len(backend.inflightCancels)
		var attemptsA int
		var inFlightA bool
		var statusA, statusB omlxAuxPinStatus
		if stA != nil {
			attemptsA = stA.attempts
			inFlightA = stA.inFlight
			statusA = stA.status
		}
		if stB != nil {
			statusB = stB.status
		}
		backend.mu.Unlock()
		if stB == nil || statusB != omlxAuxPinSucceeded {
			t.Fatalf("expected fast-B status=omlxAuxPinSucceeded, got %+v", stB)
		}
		if stA == nil || inFlightA || attemptsA != 0 || statusA != omlxAuxPinUnattempted || inflightCount != 0 {
			t.Fatalf("unexpected slow-A state after parent-canceled dispatches: st=%+v inflightCancels=%d", stA, inflightCount)
		}
	})

	t.Run("rotates_past_slow_canceled_candidate_to_retryable_candidate_after_backoff", func(t *testing.T) {
		t.Parallel()

		clock := newTestClock(time.Date(2026, 12, 29, 13, 15, 0, 0, time.UTC))
		var bCalls atomic.Int32
		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, catalog), nil
			},
			putSettingsFn: func(req *http.Request, modelID string, _ map[string]any) (*http.Response, error) {
				if modelID == "slow-A" {
					<-req.Context().Done()
					return nil, req.Context().Err()
				}
				if bCalls.Add(1) == 1 {
					return jsonOMLXTestResponse(req, http.StatusServiceUnavailable, `{"detail":"busy"}`), nil
				}
				return jsonOMLXTestResponse(req, http.StatusNoContent, ""), nil
			},
		}
		backend := newAuxPinTestBackend(t, clock, rt)

		// Snapshot 1: slow-A is dispatched and canceled by short parent deadline.
		ctx1, cancel1 := context.WithTimeout(context.Background(), 40*time.Millisecond)
		_, _, err := backend.Snapshot(ctx1, clock.Now())
		cancel1()
		if err != nil {
			t.Fatalf("Snapshot 1: %v", err)
		}

		// Snapshot 2: fast-B rotates ahead of slow-A and gets 503; remaining parent deadline cancels slow-A again.
		ctx2, cancel2 := context.WithTimeout(context.Background(), 40*time.Millisecond)
		_, _, err = backend.Snapshot(ctx2, clock.Now())
		cancel2()
		if err != nil {
			t.Fatalf("Snapshot 2: %v", err)
		}
		if gotB := bCalls.Load(); gotB != 1 {
			t.Fatalf("fast-B calls after Snapshot 2 = %d, want 1", gotB)
		}

		// Snapshot 3 after 2s backoff: fast-B (older dispatch seq) must run before slow-A and succeed.
		clock.Advance(2100 * time.Millisecond)
		ctx3, cancel3 := context.WithTimeout(context.Background(), 40*time.Millisecond)
		_, _, err = backend.Snapshot(ctx3, clock.Now())
		cancel3()
		if err != nil {
			t.Fatalf("Snapshot 3: %v", err)
		}
		if gotB := bCalls.Load(); gotB != 2 || !backend.IsModelPinned("fast-B") {
			t.Fatalf("expected fast-B retried and pinned on Snapshot 3, calls=%d pinned=%v", gotB, backend.IsModelPinned("fast-B"))
		}
	})
}

func TestOMLXAuxPinLockContentionClampsRemainingBudgetAndReleasesExpiredClaim(t *testing.T) {
	t.Parallel()

	const catalog = `{"models":[` +
		`{"id":"slow-A","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":400000000},` +
		`{"id":"fast-B","model_type":"reranker","loaded":true,"is_pinned":false,"actual_size":300000000}` +
		`]}`

	t.Run("partial_lock_wait_subtracts_from_one_second_budget", func(t *testing.T) {
		t.Parallel()

		var calls atomic.Int32
		backend := newAuxPinLoopbackTestBackend(t, catalog, func(_ http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			select {
			case <-r.Context().Done():
			case <-time.After(3 * time.Second):
			}
		})

		var tick int
		startLock := make(chan struct{})
		locked := make(chan struct{})
		go func() {
			<-startLock
			backend.mu.Lock()
			close(locked)
			time.Sleep(450 * time.Millisecond)
			backend.mu.Unlock()
		}()
		backend.now = func() time.Time {
			tick++
			if tick == 2 {
				close(startLock)
				<-locked
			}
			return time.Now()
		}

		start := time.Now()
		backend.pinAuxiliaryModelsForSnapshot(
			context.Background(),
			0,
			nil,
			backend.baseURL,
			[]omlxAuxPinCandidate{{servedID: "slow-A"}, {servedID: "fast-B"}},
			map[string]bool{},
		)
		elapsed := time.Since(start)
		if elapsed > 1200*time.Millisecond {
			t.Fatalf("pin phase took %v after 450ms lock wait, want <= 1.2s", elapsed)
		}
		if got := calls.Load(); got != 1 {
			t.Fatalf("PUT calls = %d, want 1", got)
		}
	})

	t.Run("expired_lock_wait_releases_claim_without_dispatch_or_attempt_charge", func(t *testing.T) {
		t.Parallel()

		clock := newTestClock(time.Date(2026, 12, 29, 13, 30, 0, 0, time.UTC))
		var calls atomic.Int32
		backend := newAuxPinTestBackend(t, clock, &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, catalog), nil
			},
			putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
				calls.Add(1)
				return jsonOMLXTestResponse(req, http.StatusNoContent, ""), nil
			},
		})

		var (
			tick               int
			sawRegisteredClaim bool
		)
		startLock := make(chan struct{})
		locked := make(chan struct{})
		doneLock := make(chan struct{})
		go func() {
			defer close(doneLock)
			<-startLock
			backend.mu.Lock()
			close(locked)
			clock.Advance(1050 * time.Millisecond)
			backend.mu.Unlock()
		}()
		backend.now = func() time.Time {
			tick++
			switch tick {
			case 2:
				preWait := clock.Now()
				close(startLock)
				<-locked
				return preWait
			case 3:
				backend.mu.Lock()
				st := backend.auxPinStates["slow-A"]
				sawRegisteredClaim = st != nil &&
					st.inFlight &&
					st.lastAttemptSeq == 1 &&
					backend.auxPinSeq == 1 &&
					len(backend.inflightCancels) == 1
				backend.mu.Unlock()
			}
			return clock.Now()
		}

		backend.pinAuxiliaryModelsForSnapshot(
			context.Background(),
			0,
			nil,
			backend.baseURL,
			[]omlxAuxPinCandidate{{servedID: "slow-A"}, {servedID: "fast-B"}},
			map[string]bool{},
		)
		<-doneLock
		if tick != 3 || !sawRegisteredClaim {
			t.Fatalf("expected post-lock sample after claim registration (tick=%d sawRegisteredClaim=%v)", tick, sawRegisteredClaim)
		}
		if got := calls.Load(); got != 0 {
			t.Fatalf("expected 0 PUT dispatches when lock wait exhausted budget, got %d", got)
		}
		backend.mu.Lock()
		stateLen := len(backend.auxPinStates)
		seq := backend.auxPinSeq
		inflightLen := len(backend.inflightCancels)
		backend.mu.Unlock()
		if stateLen != 0 || seq != 0 || inflightLen != 0 {
			t.Fatalf("expired claim left state behind: len(auxPinStates)=%d auxPinSeq=%d len(inflightCancels)=%d", stateLen, seq, inflightLen)
		}
	})

	t.Run("expired_lock_wait_restores_prior_retryable_state", func(t *testing.T) {
		t.Parallel()

		clock := newTestClock(time.Date(2026, 12, 29, 13, 45, 0, 0, time.UTC))
		var calls atomic.Int32
		backend := newAuxPinTestBackend(t, clock, &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, catalog), nil
			},
			putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
				if calls.Add(1) == 1 {
					return jsonOMLXTestResponse(req, http.StatusServiceUnavailable, ""), nil
				}
				return jsonOMLXTestResponse(req, http.StatusNoContent, ""), nil
			},
		})

		backend.pinAuxiliaryModelsForSnapshot(
			context.Background(),
			0,
			nil,
			backend.baseURL,
			[]omlxAuxPinCandidate{{servedID: "slow-A"}},
			map[string]bool{},
		)
		backend.mu.Lock()
		if backend.auxPinStates["slow-A"] == nil {
			backend.mu.Unlock()
			t.Fatal("expected initial retryable state for slow-A")
		}
		prevState := *backend.auxPinStates["slow-A"]
		prevSeq := backend.auxPinSeq
		backend.mu.Unlock()

		clock.Advance(3 * time.Second)

		var (
			tick               int
			sawRegisteredClaim bool
		)
		startLock := make(chan struct{})
		locked := make(chan struct{})
		doneLock := make(chan struct{})
		go func() {
			defer close(doneLock)
			<-startLock
			backend.mu.Lock()
			close(locked)
			clock.Advance(1050 * time.Millisecond)
			backend.mu.Unlock()
		}()
		backend.now = func() time.Time {
			tick++
			switch tick {
			case 2:
				preWait := clock.Now()
				close(startLock)
				<-locked
				return preWait
			case 3:
				backend.mu.Lock()
				st := backend.auxPinStates["slow-A"]
				sawRegisteredClaim = st != nil &&
					st.inFlight &&
					st.lastAttemptSeq == prevSeq+1 &&
					backend.auxPinSeq == prevSeq+1 &&
					len(backend.inflightCancels) == 1
				backend.mu.Unlock()
			}
			return clock.Now()
		}

		backend.pinAuxiliaryModelsForSnapshot(
			context.Background(),
			0,
			nil,
			backend.baseURL,
			[]omlxAuxPinCandidate{{servedID: "slow-A"}},
			map[string]bool{},
		)
		<-doneLock
		if tick != 3 || !sawRegisteredClaim {
			t.Fatalf("expected post-lock sample after retryable claim registration (tick=%d sawRegisteredClaim=%v)", tick, sawRegisteredClaim)
		}
		if got := calls.Load(); got != 1 {
			t.Fatalf("expected 0 new PUT dispatches when retry lock wait exhausted budget, total=%d", got)
		}
		backend.mu.Lock()
		st := backend.auxPinStates["slow-A"]
		var gotState omlxAuxPinState
		if st != nil {
			gotState = *st
		}
		seq := backend.auxPinSeq
		inflightLen := len(backend.inflightCancels)
		backend.mu.Unlock()
		if st == nil || gotState != prevState || seq != prevSeq || inflightLen != 0 {
			t.Fatalf("expired retry claim altered state: got=%+v want=%+v seq=%d/%d inflightCancels=%d",
				gotState, prevState, seq, prevSeq, inflightLen)
		}
	})
}

func TestOMLXAuxPinPermanentStatusWithStalledBodyRecordedImmediately(t *testing.T) {
	t.Parallel()

	const embID = "slow-404-body"
	var calls atomic.Int32
	backend := newAuxPinLoopbackTestBackend(t, singleAuxCatalogJSON(embID, false), func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusNotFound)
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		select {
		case <-r.Context().Done():
		case <-time.After(2 * time.Second):
		}
	})

	for i := range 2 {
		ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
		_, _, err := backend.Snapshot(ctx, time.Now())
		cancel()
		if err != nil {
			t.Fatalf("Snapshot %d: %v", i+1, err)
		}
	}

	if got := calls.Load(); got != 1 {
		t.Fatalf("permanent 404 with stalled body dispatched %d PUTs, want 1", got)
	}
	backend.mu.Lock()
	st := backend.auxPinStates[embID]
	inflightLen := len(backend.inflightCancels)
	var gotStatus omlxAuxPinStatus
	var gotInFlight bool
	if st != nil {
		gotStatus = st.status
		gotInFlight = st.inFlight
	}
	backend.mu.Unlock()
	if st == nil || gotInFlight || gotStatus != omlxAuxPinUnsupported || inflightLen != 0 {
		t.Fatalf("unexpected state after permanent 404: st=%+v inflightCancels=%d", st, inflightLen)
	}
}

func TestOMLXAuxPinCatalogConfirmedPinLatchesAgainstPostUnpinRetry(t *testing.T) {
	t.Parallel()

	t.Run("lost_put_response_then_catalog_pinned_then_manual_unpin_does_not_repin", func(t *testing.T) {
		t.Parallel()

		const embID = "Qwen3-Embedding-0.6B-8bit"
		clock := newTestClock(time.Date(2026, 12, 29, 14, 0, 0, 0, time.UTC))

		var (
			mu           sync.Mutex
			serverPinned bool
			putCount     int
		)
		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				mu.Lock()
				pinned := serverPinned
				mu.Unlock()
				return jsonOMLXTestResponse(req, http.StatusOK, singleAuxCatalogJSON(embID, pinned)), nil
			},
			putSettingsFn: func(req *http.Request, modelID string, patch map[string]any) (*http.Response, error) {
				if modelID != embID || patch["is_pinned"] != true {
					t.Errorf("unexpected PUT model=%q patch=%+v", modelID, patch)
				}
				mu.Lock()
				putCount++
				attempt := putCount
				// Simulate server committing is_pinned=true while the HTTP PUT
				// response is lost in transport on the first attempt.
				serverPinned = true
				mu.Unlock()
				if attempt == 1 {
					return nil, io.ErrUnexpectedEOF
				}
				return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		// Snapshot 1: PUT commits server-side, response is lost -> retryable state recorded.
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 1 (lost PUT response): %v", err)
		}
		mu.Lock()
		gotAfterLostPut := putCount
		mu.Unlock()
		if gotAfterLostPut != 1 {
			t.Fatalf("PUT count after Snapshot 1 = %d, want 1", gotAfterLostPut)
		}

		// Snapshot 2: catalog now confirms is_pinned=true for embID in this generation.
		clock.Advance(time.Second)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 2 (catalog confirms pinned): %v", err)
		}
		if !backend.IsModelPinned(embID) {
			t.Fatal("expected IsModelPinned=true when catalog reports is_pinned=true")
		}

		// User manually unpins embID later in the same processGeneration.
		mu.Lock()
		serverPinned = false
		mu.Unlock()

		// Advance well past exponential retry backoff: subsequent Snapshots must respect manual unpin.
		for i, step := range []time.Duration{10 * time.Second, 2 * time.Minute} {
			clock.Advance(step)
			if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
				t.Fatalf("post-unpin Snapshot %d: %v", i+1, err)
			}
			if backend.IsModelPinned(embID) {
				t.Fatalf("post-unpin Snapshot %d: expected IsModelPinned=false", i+1)
			}
		}
		mu.Lock()
		gotAfterManualUnpin := putCount
		mu.Unlock()
		if gotAfterManualUnpin != 1 {
			t.Fatalf("PUT count after catalog-confirmed pin and manual unpin = %d, want 1 (0 unwanted re-pin retries)", gotAfterManualUnpin)
		}
	})

	t.Run("catalog_already_pinned_at_generation_start_then_manual_unpin_does_not_autopin_until_restart", func(t *testing.T) {
		t.Parallel()

		const embID = "Qwen3-Reranker-0.6B-8bit"
		clock := newTestClock(time.Date(2026, 12, 29, 14, 15, 0, 0, time.UTC))

		var (
			mu           sync.Mutex
			serverPinned = true
			putCount     int
		)
		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				mu.Lock()
				pinned := serverPinned
				mu.Unlock()
				return jsonOMLXTestResponse(req, http.StatusOK,
					`{"models":[{"id":"`+embID+`","model_type":"reranker","loaded":true,"is_pinned":`+fmt.Sprintf("%t", pinned)+`,"actual_size":520000000}]}`), nil
			},
			putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
				mu.Lock()
				putCount++
				serverPinned = true
				mu.Unlock()
				return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		// Snapshot 1 observes model already pinned in gen 0 -> 0 PUTs.
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 1: %v", err)
		}
		if !backend.IsModelPinned(embID) {
			t.Fatal("expected IsModelPinned=true on initial Snapshot")
		}

		// User manually unpins in gen 0 -> Snapshot 2 must respect manual unpin (0 PUTs).
		mu.Lock()
		serverPinned = false
		mu.Unlock()
		clock.Advance(30 * time.Second)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("Snapshot 2 (after manual unpin): %v", err)
		}
		mu.Lock()
		gotGen0Puts := putCount
		mu.Unlock()
		if gotGen0Puts != 0 {
			t.Fatalf("gen 0 PUT count after manual unpin = %d, want 0", gotGen0Puts)
		}

		// Process restart (new generation) resets generation-scoped pin latch -> auto-pins once.
		if err := backend.Stop(context.Background()); err != nil {
			t.Fatalf("Stop: %v", err)
		}
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("gen 1 Snapshot: %v", err)
		}
		mu.Lock()
		gotGen1Puts := putCount
		mu.Unlock()
		if gotGen1Puts != 1 || !backend.IsModelPinned(embID) {
			t.Fatalf("expected 1 PUT and IsModelPinned=true after generation restart, got puts=%d pinned=%v",
				gotGen1Puts, backend.IsModelPinned(embID))
		}
	})

	t.Run("overlapping_catalog_pinned_observation_while_lost_put_inflight_preserves_succeeded_latch", func(t *testing.T) {
		t.Parallel()

		const embID = "Qwen3-Embedding-0.6B-InflightLatch"
		clock := newTestClock(time.Date(2026, 12, 29, 14, 30, 0, 0, time.UTC))

		var (
			mu           sync.Mutex
			serverPinned bool
			putCount     int
			putEntered   = make(chan struct{})
			releasePut   = make(chan struct{})
		)
		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				mu.Lock()
				pinned := serverPinned
				mu.Unlock()
				return jsonOMLXTestResponse(req, http.StatusOK, singleAuxCatalogJSON(embID, pinned)), nil
			},
			putSettingsFn: func(req *http.Request, _ string, _ map[string]any) (*http.Response, error) {
				mu.Lock()
				putCount++
				n := putCount
				serverPinned = true
				mu.Unlock()
				if n == 1 {
					close(putEntered)
					<-releasePut
					return nil, io.ErrUnexpectedEOF
				}
				return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		snap1ErrCh := make(chan error, 1)
		go func() {
			_, _, err := backend.Snapshot(context.Background(), clock.Now())
			snap1ErrCh <- err
		}()
		<-putEntered

		// Overlapping Snapshot 2 observes serverPinned=true while Snapshot 1's PUT is still in flight.
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			close(releasePut)
			snap1Err := <-snap1ErrCh
			t.Fatalf("overlapping Snapshot 2: %v (snap1 err=%v)", err, snap1Err)
		}
		if !backend.IsModelPinned(embID) {
			close(releasePut)
			snap1Err := <-snap1ErrCh
			t.Fatalf("expected IsModelPinned=true on overlapping Snapshot 2 (snap1 err=%v)", snap1Err)
		}

		// Now Snapshot 1's PUT fails with lost response: finishAuxPinAttempt must not overwrite succeeded latch.
		close(releasePut)
		if err := <-snap1ErrCh; err != nil {
			t.Fatalf("Snapshot 1: %v", err)
		}

		// User manually unpins embID; advancing past retry backoff must issue 0 re-pin PUTs.
		mu.Lock()
		serverPinned = false
		mu.Unlock()
		clock.Advance(10 * time.Second)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("post-unpin Snapshot 3: %v", err)
		}
		mu.Lock()
		gotPuts := putCount
		mu.Unlock()
		if gotPuts != 1 {
			t.Fatalf("PUT count after overlapping catalog pin + lost response + manual unpin = %d, want 1", gotPuts)
		}
	})
}

func TestOMLXUnloadHTTP202ChatModelIgnoresCollidingAuxiliaryCatalogRows(t *testing.T) {
	t.Parallel()

	longPrefix := "team--" + strings.Repeat("q", 154) // 160 chars after wire normalization
	cases := []struct {
		name         string
		auxServedID  string
		chatServedID string
	}{
		{
			name:         "aux_served_id_matches_chat_wire_id",
			auxServedID:  "team--alpha",
			chatServedID: "team/alpha",
		},
		{
			name:         "chat_served_id_matches_aux_wire_id",
			auxServedID:  "team/alpha",
			chatServedID: "team--alpha",
		},
		{
			name:         "distinct_slash_ids_share_normalized_wire_id",
			auxServedID:  "team--a/b",
			chatServedID: "team/a--b",
		},
		{
			name:         "long_served_ids_share_160_char_clipped_wire_prefix",
			auxServedID:  longPrefix + "-embedding",
			chatServedID: longPrefix + "-chat-9b",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			t.Run("idle_colliding_aux_row_never_reports_false_5800000000_byte_reclamation", func(t *testing.T) {
				t.Parallel()

				var (
					unloadCalls atomic.Int32
					statusPolls atomic.Int32
				)
				wantUnloadPath := "/admin/api/models/" + url.PathEscape(tc.chatServedID) + "/unload"

				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					switch {
					case r.Method == http.MethodGet && r.URL.Path == "/health":
						_, _ = io.WriteString(w, `{"status":"ok"}`)
					case r.Method == http.MethodPut:
						_, _ = io.Copy(io.Discard, r.Body)
						w.WriteHeader(http.StatusNoContent)
					case r.Method == http.MethodPost && strings.HasSuffix(r.URL.EscapedPath(), "/unload"):
						_, _ = io.Copy(io.Discard, r.Body)
						if r.URL.EscapedPath() != wantUnloadPath {
							t.Errorf("unexpected unload path = %q, want %q", r.URL.EscapedPath(), wantUnloadPath)
						}
						unloadCalls.Add(1)
						w.WriteHeader(http.StatusAccepted)
						_, _ = io.WriteString(w, `{"status":"draining"}`)
					case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
						statusPolls.Add(1)
						// Colliding auxiliary row is listed FIRST and is loaded=false (idle),
						// while the 5.8 GB chat LLM remains loaded=true (still draining).
						_, _ = fmt.Fprintf(w,
							`{"models":[{"id":%q,"model_type":"embedding","loaded":false,"is_pinned":true,"estimated_size":500000000},{"id":%q,"model_type":"llm","loaded":true,"is_pinned":false,"max_model_len":32768,"actual_size":5800000000}]}`,
							tc.auxServedID,
							tc.chatServedID,
						)
					default:
						w.WriteHeader(http.StatusNotFound)
					}
				}))
				t.Cleanup(srv.Close)

				backend, err := NewOMLXBackend(OMLXConfig{
					BaseURL:            srv.URL,
					APIKey:             "sk-http202-unload-collision",
					TotalMemoryBytes:   24 << 30,
					UnloadPollInterval: 20 * time.Millisecond,
					UnloadDrainTimeout: 110 * time.Millisecond,
				})
				if err != nil {
					t.Fatalf("NewOMLXBackend: %v", err)
				}
				lib := New(Options{
					Backends:       []LocalModelBackend{backend},
					StateDirectory: t.TempDir(),
				})
				t.Cleanup(func() {
					lib.Close()
					_ = backend.Close(context.Background())
				})

				snap := lib.Refresh(context.Background())
				if len(snap.Models) != 1 || snap.Models[0].MemoryBytes != 5_800_000_000 {
					t.Fatalf("Refresh snapshot = %+v, want 1 loaded 5.8 GB chat model", snap)
				}
				chatWireID := snap.Models[0].ID

				statusPolls.Store(0)
				rep := lib.UnloadIdleModels(context.Background(), chatWireID)
				if rep.Confirmed != 0 || rep.Failed != 1 || rep.ReclaimedBytes != 0 {
					t.Fatalf("UnloadIdleModels falsely settled on colliding idle aux row: report=%+v (want Confirmed=0 Failed=1 ReclaimedBytes=0)", rep)
				}
				if len(rep.Failures) != 1 || rep.Failures[0].Code != "model_unload_failed" || !strings.Contains(rep.Failures[0].Reason, "unload drain timed out") {
					t.Fatalf("UnloadIdleModels failures = %+v, want unload drain timeout failure", rep.Failures)
				}
				if unloadCalls.Load() != 1 || statusPolls.Load() < 2 {
					t.Fatalf("expected 1 unload POST and >=2 drain polls before timeout, got unloads=%d polls=%d",
						unloadCalls.Load(), statusPolls.Load())
				}
			})

			t.Run("loaded_pinned_colliding_aux_row_never_blocks_http202_chat_unload_settlement", func(t *testing.T) {
				t.Parallel()

				var (
					unloadStarted atomic.Bool
					unloadPolls   atomic.Int32
					unloadCalls   atomic.Int32
				)
				wantUnloadPath := "/admin/api/models/" + url.PathEscape(tc.chatServedID) + "/unload"

				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					switch {
					case r.Method == http.MethodGet && r.URL.Path == "/health":
						_, _ = io.WriteString(w, `{"status":"ok"}`)
					case r.Method == http.MethodPut:
						_, _ = io.Copy(io.Discard, r.Body)
						w.WriteHeader(http.StatusNoContent)
					case r.Method == http.MethodPost && strings.HasSuffix(r.URL.EscapedPath(), "/unload"):
						_, _ = io.Copy(io.Discard, r.Body)
						if r.URL.EscapedPath() != wantUnloadPath {
							t.Errorf("unexpected unload path = %q, want %q", r.URL.EscapedPath(), wantUnloadPath)
						}
						unloadCalls.Add(1)
						unloadStarted.Store(true)
						w.WriteHeader(http.StatusAccepted)
						_, _ = io.WriteString(w, `{"status":"draining"}`)
					case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
						chatLoaded := true
						if unloadStarted.Load() {
							// Stay loaded on poll 1 after HTTP 202, then finish unloading on poll 2+.
							if unloadPolls.Add(1) >= 2 {
								chatLoaded = false
							}
						}
						// Colliding auxiliary row is listed FIRST and stays loaded=true, is_pinned=true permanently.
						_, _ = fmt.Fprintf(w,
							`{"models":[{"id":%q,"model_type":"embedding","loaded":true,"is_pinned":true,"actual_size":500000000},{"id":%q,"model_type":"llm","loaded":%t,"is_pinned":false,"max_model_len":32768,"actual_size":5800000000}]}`,
							tc.auxServedID,
							tc.chatServedID,
							chatLoaded,
						)
					default:
						w.WriteHeader(http.StatusNotFound)
					}
				}))
				t.Cleanup(srv.Close)

				backend, err := NewOMLXBackend(OMLXConfig{
					BaseURL:            srv.URL,
					APIKey:             "sk-http202-unload-collision",
					TotalMemoryBytes:   24 << 30,
					UnloadPollInterval: 20 * time.Millisecond,
					UnloadDrainTimeout: 250 * time.Millisecond,
				})
				if err != nil {
					t.Fatalf("NewOMLXBackend: %v", err)
				}
				lib := New(Options{
					Backends:       []LocalModelBackend{backend},
					StateDirectory: t.TempDir(),
				})
				t.Cleanup(func() {
					lib.Close()
					_ = backend.Close(context.Background())
				})

				snap := lib.Refresh(context.Background())
				if len(snap.Models) != 1 || snap.Models[0].MemoryBytes != 5_800_000_000 {
					t.Fatalf("Refresh snapshot = %+v, want 1 loaded 5.8 GB chat model", snap)
				}
				chatWireID := snap.Models[0].ID

				rep := lib.UnloadIdleModels(context.Background(), chatWireID)
				if rep.Confirmed != 1 || rep.Failed != 0 || rep.ReclaimedBytes != 5_800_000_000 {
					t.Fatalf("UnloadIdleModels failed to settle HTTP 202 chat unload past colliding loaded aux row: report=%+v (want Confirmed=1 Failed=0 ReclaimedBytes=5800000000)", rep)
				}
				if unloadCalls.Load() != 1 || unloadPolls.Load() < 2 {
					t.Fatalf("expected 1 unload POST and >=2 drain polls, got unloads=%d polls=%d",
						unloadCalls.Load(), unloadPolls.Load())
				}
				embs := backend.EmbeddingModels()
				if len(embs) != 1 || embs[0].ServedModel != tc.auxServedID || embs[0].State != "loaded" || embs[0].VRAMBytes != 500_000_000 {
					t.Fatalf("chat unload corrupted colliding cached embedding model state: %+v", embs)
				}
			})
		})
	}
}

func TestOMLXAuxPinArbiterVisibilityAndPinnedExecutionAcrossChatCollisionAndWireAliases(t *testing.T) {
	t.Parallel()

	newLoopbackLibrary := func(t *testing.T, catalogFn func() string) (*OMLXBackend, *Library) {
		t.Helper()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodPut:
				_, _ = io.Copy(io.Discard, r.Body)
				w.WriteHeader(http.StatusNoContent)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				_, _ = io.WriteString(w, catalogFn())
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			APIKey:           "sk-aux-pin-arbiter-visibility",
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{
			Backends:       []LocalModelBackend{backend},
			StateDirectory: t.TempDir(),
		})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})
		return backend, lib
	}

	t.Run("colliding_aux_served_id_matches_chat_wire_id_keeps_aux_pin_visible_and_grants_exclusive_lease", func(t *testing.T) {
		t.Parallel()

		orders := []struct {
			name    string
			catalog string
		}{
			{
				name: "chat_then_embedding",
				catalog: `{"models":[` +
					`{"id":"team/alpha","model_type":"llm","loaded":false,"is_pinned":false,"max_model_len":32768,"estimated_size":5800000000},` +
					`{"id":"team--alpha","model_type":"embedding","loaded":true,"is_pinned":true,"actual_size":500000000}` +
					`]}`,
			},
			{
				name: "embedding_then_chat",
				catalog: `{"models":[` +
					`{"id":"team--alpha","model_type":"embedding","loaded":true,"is_pinned":true,"actual_size":500000000},` +
					`{"id":"team/alpha","model_type":"llm","loaded":false,"is_pinned":false,"max_model_len":32768,"estimated_size":5800000000}` +
					`]}`,
			},
		}

		for _, ord := range orders {
			t.Run(ord.name, func(t *testing.T) {
				t.Parallel()

				_, lib := newLoopbackLibrary(t, func() string { return ord.catalog })
				lib.Refresh(context.Background())

				if lib.IsModelPinned("team/alpha") || lib.IsModelPinned("team--alpha") {
					t.Fatalf("expected unpinned chat team/alpha (wire team--alpha) to keep chat precedence (false), got served=%v wire=%v",
						lib.IsModelPinned("team/alpha"), lib.IsModelPinned("team--alpha"))
				}

				aux := lib.LoadedAuxiliaryModels()
				if len(aux) != 1 || aux[0].MemoryBytes != 500_000_000 || !aux[0].Pinned {
					t.Fatalf("LoadedAuxiliaryModels() = %+v, want 1 loaded 500MB pinned auxiliary model", aux)
				}

				arb := newFakeArbiterGuard()
				arb.setExclusive(true)
				lib.SetMemoryArbiter(arb)

				if err := lib.CheckModelExecutionAllowed("team--alpha"); err == nil {
					t.Fatal("expected unpinned chat wire ID team--alpha execution check to be denied during active exclusive lease")
				}
				if err := lib.CheckModelExecutionAllowed("omlx-embed:team--alpha"); err != nil {
					t.Fatalf("CheckModelExecutionAllowed(omlx-embed:team--alpha) = %v, want nil for pinned embedding", err)
				}

				rel, err := lib.AcquireAuxiliaryUseCheckedWithError("omlx-embed:team--alpha")
				if err != nil {
					t.Fatalf("AcquireAuxiliaryUseCheckedWithError(omlx-embed:team--alpha) = %v, want nil for pinned embedding", err)
				}
				rel()
			})
		}
	})

	t.Run("unambiguous_auxiliary_wire_aliases_resolve_pin_and_pass_execution_check", func(t *testing.T) {
		t.Parallel()

		var pinned atomic.Bool
		pinned.Store(true)
		_, lib := newLoopbackLibrary(t, func() string {
			p := pinned.Load()
			return fmt.Sprintf(`{"models":[`+
				`{"id":"team/alpha","model_type":"llm","loaded":false,"is_pinned":false,"max_model_len":32768,"estimated_size":5800000000},`+
				`{"id":"team/embed","model_type":"embedding","loaded":true,"is_pinned":%t,"actual_size":500000000},`+
				`{"id":"team/rerank","model_type":"reranker","loaded":true,"is_pinned":%t,"actual_size":350000000}`+
				`]}`, p, p)
		})

		lib.Refresh(context.Background())

		if !lib.IsModelPinned("team/embed") || !lib.IsModelPinned("team--embed") {
			t.Fatalf("IsModelPinned(team/embed, team--embed) = (%v, %v), want (true, true)",
				lib.IsModelPinned("team/embed"), lib.IsModelPinned("team--embed"))
		}
		if !lib.IsModelPinned("team/rerank") || !lib.IsModelPinned("team--rerank") {
			t.Fatalf("IsModelPinned(team/rerank, team--rerank) = (%v, %v), want (true, true)",
				lib.IsModelPinned("team/rerank"), lib.IsModelPinned("team--rerank"))
		}
		aux := lib.LoadedAuxiliaryModels()
		if len(aux) != 1 || aux[0].ID != "team--embed" || aux[0].MemoryBytes != 500_000_000 || !aux[0].Pinned {
			t.Fatalf("LoadedAuxiliaryModels() = %+v, want [{ID:team--embed MemoryBytes:500000000 Pinned:true}]", aux)
		}

		arb := newFakeArbiterGuard()
		arb.setExclusive(true)
		lib.SetMemoryArbiter(arb)

		for _, allowedID := range []string{"team/embed", "team--embed", "omlx-embed:team--embed", "team/rerank", "team--rerank"} {
			if err := lib.CheckModelExecutionAllowed(allowedID); err != nil {
				t.Fatalf("CheckModelExecutionAllowed(%q) = %v, want nil for pinned auxiliary model", allowedID, err)
			}
		}
		rel, err := lib.AcquireAuxiliaryUseCheckedWithError("omlx-embed:team--embed")
		if err != nil {
			t.Fatalf("AcquireAuxiliaryUseCheckedWithError(omlx-embed:team--embed) = %v, want nil", err)
		}
		rel()

		// Manual unpin observed in catalog must drop both exact and wire-alias pin visibility immediately.
		pinned.Store(false)
		lib.Refresh(context.Background())
		for _, unpinnedID := range []string{"team/embed", "team--embed", "team/rerank", "team--rerank"} {
			if lib.IsModelPinned(unpinnedID) {
				t.Fatalf("IsModelPinned(%q) = true after manual unpin, want false", unpinnedID)
			}
			if err := lib.CheckModelExecutionAllowed(unpinnedID); err == nil {
				t.Fatalf("CheckModelExecutionAllowed(%q) = nil after manual unpin, want exclusive lease refusal", unpinnedID)
			}
		}
	})

	t.Run("plain_id_control_and_ambiguous_aux_wire_alias_fail_closed", func(t *testing.T) {
		t.Parallel()

		const catalog = `{"models":[` +
			`{"id":"team/alpha","model_type":"llm","loaded":false,"is_pinned":false,"max_model_len":32768,"estimated_size":5800000000},` +
			`{"id":"solo","model_type":"embedding","loaded":true,"is_pinned":true,"actual_size":500000000},` +
			`{"id":"team/a--b","model_type":"embedding","loaded":true,"is_pinned":true,"actual_size":400000000},` +
			`{"id":"team--a/b","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":3_000_000_000}` +
			`]}`
		// Replace Go underscore literal in JSON payload with valid JSON integer.
		cleanCatalog := strings.ReplaceAll(catalog, "3_000_000_000", "3000000000")

		_, lib := newLoopbackLibrary(t, func() string { return cleanCatalog })
		lib.Refresh(context.Background())

		arb := newFakeArbiterGuard()
		arb.setExclusive(true)
		lib.SetMemoryArbiter(arb)

		if !lib.IsModelPinned("solo") {
			t.Fatal("IsModelPinned(solo) = false, want true")
		}
		if err := lib.CheckModelExecutionAllowed("solo"); err != nil {
			t.Fatalf("CheckModelExecutionAllowed(solo) = %v, want nil", err)
		}
		relSolo, err := lib.AcquireAuxiliaryUseCheckedWithError("omlx-embed:solo")
		if err != nil {
			t.Fatalf("AcquireAuxiliaryUseCheckedWithError(omlx-embed:solo) = %v, want nil", err)
		}
		relSolo()

		// Exact served IDs stay accurate, while ambiguous shared wire alias team--a--b fails closed.
		if !lib.IsModelPinned("team/a--b") {
			t.Fatal("IsModelPinned(team/a--b) = false, want true")
		}
		if lib.IsModelPinned("team--a/b") {
			t.Fatal("IsModelPinned(team--a/b) = true, want false")
		}
		if lib.IsModelPinned("team--a--b") {
			t.Fatal("IsModelPinned(team--a--b) = true for ambiguous two-aux wire alias, want false")
		}
		if err := lib.CheckModelExecutionAllowed("team--a--b"); err == nil {
			t.Fatal("CheckModelExecutionAllowed(team--a--b) = nil for ambiguous wire alias, want refusal")
		}

		aux := lib.LoadedAuxiliaryModels()
		if len(aux) != 3 {
			t.Fatalf("LoadedAuxiliaryModels() len = %d (%+v), want 3 distinct loaded embeddings", len(aux), aux)
		}
		pinnedCount := 0
		unpinnedCount := 0
		for _, item := range aux {
			if item.Pinned {
				pinnedCount++
			} else {
				unpinnedCount++
			}
		}
		if pinnedCount != 2 || unpinnedCount != 1 {
			t.Fatalf("LoadedAuxiliaryModels() pinned=%d unpinned=%d (%+v), want pinned=2 unpinned=1", pinnedCount, unpinnedCount, aux)
		}
	})
}

func TestOMLXAuxPinR5RoleResolutionRegressions(t *testing.T) {
	t.Parallel()

	t.Run("p2_1_unload_embedding_alias_with_leased_colliding_chat_unloads_only_embedding", func(t *testing.T) {
		t.Parallel()

		var (
			mu          sync.Mutex
			unloadPaths []string
			chatLoaded  = true
			embLoaded   = true
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.EscapedPath(), "/unload"):
				_, _ = io.Copy(io.Discard, r.Body)
				mu.Lock()
				unloadPaths = append(unloadPaths, r.URL.EscapedPath())
				switch r.URL.EscapedPath() {
				case "/admin/api/models/" + url.PathEscape("team/alpha") + "/unload":
					chatLoaded = false
				case "/admin/api/models/" + url.PathEscape("team--alpha") + "/unload":
					embLoaded = false
				}
				mu.Unlock()
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				mu.Lock()
				cLoaded := chatLoaded
				eLoaded := embLoaded
				mu.Unlock()
				_, _ = fmt.Fprintf(w,
					`{"models":[{"id":"team/alpha","model_type":"llm","loaded":%t,"is_pinned":false,"max_model_len":32768,"actual_size":5800000000},{"id":"team--alpha","model_type":"embedding","loaded":%t,"is_pinned":false,"actual_size":3000000000}]}`,
					cLoaded,
					eLoaded,
				)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			APIKey:           "sk-r5-p2-1-leased",
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{
			Backends:       []LocalModelBackend{backend},
			StateDirectory: t.TempDir(),
		})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		snap := lib.Refresh(ctx)
		if len(snap.Models) != 1 || snap.Models[0].ID != "team--alpha" {
			t.Fatalf("Refresh snapshot = %+v, want chat wire ID team--alpha", snap)
		}
		_, releaseChat, err := lib.AcquireUseCheckedWithError(snap.Models[0].PiModel)
		if err != nil {
			t.Fatalf("AcquireUseCheckedWithError(%q): %v", snap.Models[0].PiModel, err)
		}
		defer releaseChat()

		deadline := time.Now().Add(5 * time.Second)
		if refusal, answered := lib.Act(ctx, Action{Name: ActionUnload, Model: snap.Models[0].ID}, deadline); !answered || refusal == nil || refusal.Code != CodeModelBusy {
			t.Fatalf("Act(ActionUnload, chat=%q) = (%+v, %v), want (%s, true)", snap.Models[0].ID, refusal, answered, CodeModelBusy)
		}

		embs := backend.EmbeddingModels()
		if len(embs) != 1 || embs[0].ID != "omlx-aux--team--alpha" || embs[0].ServedModel != "team--alpha" {
			t.Fatalf("EmbeddingModels() = %+v, want disambiguated omlx-aux--team--alpha", embs)
		}
		if refusal, answered := lib.Act(ctx, Action{Name: ActionUnload, Model: embs[0].ID}, deadline); !answered || refusal != nil {
			t.Fatalf("Act(ActionUnload, emb=%q) = (%+v, %v), want (nil, true)", embs[0].ID, refusal, answered)
		}

		wantEmbUnload := "/admin/api/models/" + url.PathEscape("team--alpha") + "/unload"
		mu.Lock()
		gotPaths := append([]string(nil), unloadPaths...)
		stillChatLoaded := chatLoaded
		mu.Unlock()
		if len(gotPaths) != 1 || gotPaths[0] != wantEmbUnload {
			t.Fatalf("unload POST paths = %v, want [%s]", gotPaths, wantEmbUnload)
		}
		if !stillChatLoaded {
			t.Fatal("unloading embedding alias unloaded leased chat model team/alpha")
		}
	})

	t.Run("p2_1_unload_embedding_alias_without_lease_targets_embedding_served_id", func(t *testing.T) {
		t.Parallel()

		var (
			mu          sync.Mutex
			unloadPaths []string
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.EscapedPath(), "/unload"):
				_, _ = io.Copy(io.Discard, r.Body)
				mu.Lock()
				unloadPaths = append(unloadPaths, r.URL.EscapedPath())
				mu.Unlock()
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				_, _ = io.WriteString(w, `{"models":[`+
					`{"id":"team/alpha","model_type":"llm","loaded":true,"is_pinned":false,"max_model_len":32768,"actual_size":5800000000},`+
					`{"id":"team--alpha","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":3000000000}`+
					`]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			APIKey:           "sk-r5-p2-1-unleased",
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{
			Backends:       []LocalModelBackend{backend},
			StateDirectory: t.TempDir(),
		})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		lib.Refresh(ctx)
		embs := backend.EmbeddingModels()
		if len(embs) != 1 {
			t.Fatalf("EmbeddingModels() = %+v, want 1 entry", embs)
		}
		if refusal, answered := lib.Act(ctx, Action{Name: ActionUnload, Model: embs[0].ID}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
			t.Fatalf("Act(ActionUnload, %q) = (%+v, %v), want (nil, true)", embs[0].ID, refusal, answered)
		}

		wantEmbUnload := "/admin/api/models/" + url.PathEscape("team--alpha") + "/unload"
		mu.Lock()
		gotPaths := append([]string(nil), unloadPaths...)
		mu.Unlock()
		if len(gotPaths) != 1 || gotPaths[0] != wantEmbUnload {
			t.Fatalf("unload POST paths = %v, want [%s]", gotPaths, wantEmbUnload)
		}
	})

	t.Run("p2_2_chat_id_with_omlx_embed_prefix_http202_keeps_chat_precedence_and_zero_false_reclaim", func(t *testing.T) {
		t.Parallel()

		var (
			mu          sync.Mutex
			unloadPaths []string
			embLoaded   = true
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.EscapedPath(), "/unload"):
				_, _ = io.Copy(io.Discard, r.Body)
				mu.Lock()
				unloadPaths = append(unloadPaths, r.URL.EscapedPath())
				if r.URL.EscapedPath() == "/admin/api/models/alpha/unload" {
					embLoaded = false
				}
				mu.Unlock()
				w.WriteHeader(http.StatusAccepted)
				_, _ = io.WriteString(w, `{"status":"draining"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				mu.Lock()
				eLoaded := embLoaded
				mu.Unlock()
				_, _ = fmt.Fprintf(w,
					`{"models":[{"id":"omlx-embed:alpha","model_type":"llm","loaded":true,"is_pinned":false,"max_model_len":32768,"actual_size":5800000000},{"id":"alpha","model_type":"embedding","loaded":%t,"is_pinned":false,"actual_size":3000000000}]}`,
					eLoaded,
				)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:            srv.URL,
			APIKey:             "sk-r5-p2-2-202",
			TotalMemoryBytes:   24 << 30,
			UnloadPollInterval: 20 * time.Millisecond,
			UnloadDrainTimeout: 110 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{
			Backends:       []LocalModelBackend{backend},
			StateDirectory: t.TempDir(),
		})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		snap := lib.Refresh(ctx)
		if len(snap.Models) != 1 || snap.Models[0].ID != "omlx-embed:alpha" {
			t.Fatalf("Refresh snapshot = %+v, want chat ID omlx-embed:alpha", snap)
		}

		rep := lib.UnloadIdleModels(ctx, "omlx-embed:alpha")
		wantChatUnload := "/admin/api/models/" + url.PathEscape("omlx-embed:alpha") + "/unload"
		mu.Lock()
		gotPaths := append([]string(nil), unloadPaths...)
		mu.Unlock()
		if len(gotPaths) != 1 || gotPaths[0] != wantChatUnload {
			t.Fatalf("unload POST paths = %v, want [%s]", gotPaths, wantChatUnload)
		}
		if rep.Confirmed != 0 || rep.Failed != 1 || rep.ReclaimedBytes != 0 {
			t.Fatalf("UnloadIdleModels(omlx-embed:alpha) = %+v, want Confirmed=0 Failed=1 ReclaimedBytes=0", rep)
		}
	})

	t.Run("p2_2_chat_id_with_omlx_embed_prefix_http200_targets_chat_path_and_preserves_embedding", func(t *testing.T) {
		t.Parallel()

		var (
			mu          sync.Mutex
			unloadPaths []string
			chatLoaded  = true
			embLoaded   = true
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.EscapedPath(), "/unload"):
				_, _ = io.Copy(io.Discard, r.Body)
				mu.Lock()
				unloadPaths = append(unloadPaths, r.URL.EscapedPath())
				switch r.URL.EscapedPath() {
				case "/admin/api/models/" + url.PathEscape("omlx-embed:alpha") + "/unload":
					chatLoaded = false
				case "/admin/api/models/alpha/unload":
					embLoaded = false
				}
				mu.Unlock()
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				mu.Lock()
				cLoaded := chatLoaded
				eLoaded := embLoaded
				mu.Unlock()
				_, _ = fmt.Fprintf(w,
					`{"models":[{"id":"omlx-embed:alpha","model_type":"llm","loaded":%t,"is_pinned":false,"max_model_len":32768,"actual_size":5800000000},{"id":"alpha","model_type":"embedding","loaded":%t,"is_pinned":false,"actual_size":3000000000}]}`,
					cLoaded,
					eLoaded,
				)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			APIKey:           "sk-r5-p2-2-200",
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{
			Backends:       []LocalModelBackend{backend},
			StateDirectory: t.TempDir(),
		})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		lib.Refresh(ctx)
		rep := lib.UnloadIdleModels(ctx, "omlx-embed:alpha")
		wantChatUnload := "/admin/api/models/" + url.PathEscape("omlx-embed:alpha") + "/unload"
		mu.Lock()
		gotPaths := append([]string(nil), unloadPaths...)
		stillEmbLoaded := embLoaded
		mu.Unlock()
		if len(gotPaths) != 1 || gotPaths[0] != wantChatUnload {
			t.Fatalf("unload POST paths = %v, want [%s]", gotPaths, wantChatUnload)
		}
		if rep.Confirmed != 1 || rep.Failed != 0 || rep.ReclaimedBytes != 5_800_000_000 {
			t.Fatalf("UnloadIdleModels(omlx-embed:alpha) = %+v, want Confirmed=1 Failed=0 ReclaimedBytes=5800000000", rep)
		}
		if !stillEmbLoaded {
			t.Fatal("unloading chat omlx-embed:alpha unloaded embedding alpha")
		}
	})

	t.Run("p2_3_pinned_chat_never_authorizes_colliding_unpinned_embedding_under_exclusive_lease", func(t *testing.T) {
		t.Parallel()

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				_, _ = io.WriteString(w, `{"models":[`+
					`{"id":"team/alpha","model_type":"llm","loaded":true,"is_pinned":true,"max_model_len":32768,"actual_size":5800000000},`+
					`{"id":"team--alpha","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":3000000000}`+
					`]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			APIKey:           "sk-r5-p2-3",
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{
			Backends:       []LocalModelBackend{backend},
			StateDirectory: t.TempDir(),
		})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		lib.Refresh(ctx)
		arb := newFakeArbiterGuard()
		arb.setExclusive(true)
		lib.SetMemoryArbiter(arb)

		embs := backend.EmbeddingModels()
		if len(embs) != 1 || embs[0].ID != "omlx-aux--team--alpha" {
			t.Fatalf("EmbeddingModels() = %+v, want omlx-aux--team--alpha", embs)
		}
		if !backend.IsModelPinned("team/alpha") || !backend.IsModelPinned("team--alpha") {
			t.Fatalf("expected pinned chat team/alpha (wire team--alpha) to report true, got (%v, %v)",
				backend.IsModelPinned("team/alpha"), backend.IsModelPinned("team--alpha"))
		}
		if backend.IsModelPinned(embs[0].ID) || backend.IsModelPinned("omlx-embed:"+embs[0].ID) || backend.IsModelPinned("omlx-embed:team--alpha") {
			t.Fatalf("expected unpinned embedding alias and selectors to report false, got alias=%v prefAlias=%v prefServed=%v",
				backend.IsModelPinned(embs[0].ID),
				backend.IsModelPinned("omlx-embed:"+embs[0].ID),
				backend.IsModelPinned("omlx-embed:team--alpha"))
		}

		aux := lib.LoadedAuxiliaryModels()
		if len(aux) != 1 || aux[0].MemoryBytes != 3_000_000_000 || aux[0].Pinned {
			t.Fatalf("LoadedAuxiliaryModels() = %+v, want 1 loaded 3GB auxiliary footprint with Pinned=false", aux)
		}
		if gotEst, gotPinned := lib.estimateModelMemoryBytesForID("team--alpha"); gotEst != 5_800_000_000 || !gotPinned {
			t.Fatalf("estimateModelMemoryBytesForID(chat wire team--alpha) = (%d, %v), want (5800000000, true)", gotEst, gotPinned)
		}
		if gotEst, gotPinned := lib.estimateModelMemoryBytesForID(embs[0].ID); gotEst != 3_000_000_000 || gotPinned {
			t.Fatalf("estimateModelMemoryBytesForID(aux alias %q) = (%d, %v), want (3000000000, false)", embs[0].ID, gotEst, gotPinned)
		}
		for _, selector := range []string{"omlx-embed:" + embs[0].ID, "omlx-embed:team--alpha"} {
			if rel, leaseErr := lib.AcquireAuxiliaryUseCheckedWithError(selector); leaseErr == nil {
				rel()
				t.Fatalf("AcquireAuxiliaryUseCheckedWithError(%q) succeeded for unpinned embedding under active exclusive lease", selector)
			}
		}
	})

	t.Run("p2_2_both_roles_pin_lease_and_unload_when_chat_id_starts_with_omlx_embed_prefix", func(t *testing.T) {
		t.Parallel()

		var (
			mu          sync.Mutex
			chatPinned  bool
			embPinned   = true
			embSize     = uint64(500_000_000)
			chatLoaded  = true
			embLoaded   = true
			unloadPaths []string
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodPut:
				_, _ = io.Copy(io.Discard, r.Body)
				w.WriteHeader(http.StatusNoContent)
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.EscapedPath(), "/unload"):
				_, _ = io.Copy(io.Discard, r.Body)
				mu.Lock()
				unloadPaths = append(unloadPaths, r.URL.EscapedPath())
				if r.URL.EscapedPath() == "/admin/api/models/alpha/unload" {
					embLoaded = false
				}
				if r.URL.EscapedPath() == "/admin/api/models/"+url.PathEscape("omlx-embed:alpha")+"/unload" {
					chatLoaded = false
				}
				mu.Unlock()
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				mu.Lock()
				cp, ep, es, cl, el := chatPinned, embPinned, embSize, chatLoaded, embLoaded
				mu.Unlock()
				_, _ = fmt.Fprintf(w,
					`{"models":[{"id":"omlx-embed:alpha","model_type":"llm","loaded":%t,"is_pinned":%t,"max_model_len":32768,"actual_size":5800000000},{"id":"alpha","model_type":"embedding","loaded":%t,"is_pinned":%t,"actual_size":%d}]}`,
					cl, cp, el, ep, es,
				)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			APIKey:           "sk-r5-p2-2-both-roles",
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{
			Backends:       []LocalModelBackend{backend},
			StateDirectory: t.TempDir(),
		})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		arb := newFakeArbiterGuard()
		arb.setExclusive(true)
		lib.SetMemoryArbiter(arb)

		// Phase 1: chat omlx-embed:alpha unpinned, embedding alpha pinned.
		lib.Refresh(ctx)
		if backend.IsModelPinned("omlx-embed:alpha") {
			t.Fatal("IsModelPinned(omlx-embed:alpha) = true for unpinned chat, want false")
		}
		if !backend.IsAuxiliaryModelPinned("alpha") || !backend.IsAuxiliaryModelPinned("omlx-embed:alpha") {
			t.Fatal("expected IsAuxiliaryModelPinned(alpha / omlx-embed:alpha) = true")
		}
		if !lib.CanUnloadIdle("omlx-embed:alpha") {
			t.Fatal("CanUnloadIdle(omlx-embed:alpha) = false for unpinned chat, want true")
		}
		if err := lib.CheckModelExecutionAllowed("omlx-embed:alpha"); err == nil {
			t.Fatal("CheckModelExecutionAllowed(omlx-embed:alpha) = nil for unpinned chat under exclusive lease, want refusal")
		}
		rel, err := lib.AcquireAuxiliaryUseCheckedWithError("omlx-embed:alpha")
		if err != nil {
			t.Fatalf("AcquireAuxiliaryUseCheckedWithError(omlx-embed:alpha) = %v, want nil for pinned embedding alpha", err)
		}
		rel()

		// Phase 2: chat omlx-embed:alpha pinned, embedding alpha unpinned (3 GB).
		mu.Lock()
		chatPinned = true
		embPinned = false
		embSize = 3_000_000_000
		mu.Unlock()
		lib.Refresh(ctx)
		if !backend.IsModelPinned("omlx-embed:alpha") {
			t.Fatal("IsModelPinned(omlx-embed:alpha) = false for pinned chat, want true")
		}
		if backend.IsAuxiliaryModelPinned("alpha") || backend.IsAuxiliaryModelPinned("omlx-embed:alpha") {
			t.Fatal("expected IsAuxiliaryModelPinned(alpha / omlx-embed:alpha) = false after unpin")
		}
		if lib.CanUnloadIdle("omlx-embed:alpha") {
			t.Fatal("CanUnloadIdle(omlx-embed:alpha) = true for pinned chat, want false")
		}
		if err := lib.CheckModelExecutionAllowed("omlx-embed:alpha"); err != nil {
			t.Fatalf("CheckModelExecutionAllowed(omlx-embed:alpha) = %v, want nil for pinned chat", err)
		}
		aux := lib.LoadedAuxiliaryModels()
		if len(aux) != 1 || aux[0].ID != "alpha" || aux[0].Pinned {
			t.Fatalf("LoadedAuxiliaryModels() = %+v, want unpinned alpha", aux)
		}
		if rel2, err2 := lib.AcquireAuxiliaryUseCheckedWithError("omlx-embed:alpha"); err2 == nil {
			rel2()
			t.Fatal("AcquireAuxiliaryUseCheckedWithError(omlx-embed:alpha) succeeded for unpinned embedding under exclusive lease")
		}
		if refusal, answered := lib.Act(ctx, Action{Name: ActionUnload, Model: "alpha"}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
			t.Fatalf("Act(ActionUnload, alpha) = (%+v, %v), want (nil, true)", refusal, answered)
		}
		mu.Lock()
		gotUnloads := append([]string(nil), unloadPaths...)
		stillChatLoaded := chatLoaded
		mu.Unlock()
		if len(gotUnloads) != 1 || gotUnloads[0] != "/admin/api/models/alpha/unload" || !stillChatLoaded {
			t.Fatalf("auxiliary unload paths=%v chatLoaded=%v, want [/admin/api/models/alpha/unload] and chatLoaded=true", gotUnloads, stillChatLoaded)
		}
	})

	t.Run("p2_1_http202_auxiliary_unload_and_load_isolate_poll_settlement_from_colliding_chat", func(t *testing.T) {
		t.Parallel()

		var (
			mu          sync.Mutex
			chatLoaded  bool
			embLoaded   = true
			drainEmb    bool
			embPolls    int
			actionPaths []string
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodPost && (strings.HasSuffix(r.URL.EscapedPath(), "/unload") || strings.HasSuffix(r.URL.EscapedPath(), "/load")):
				_, _ = io.Copy(io.Discard, r.Body)
				mu.Lock()
				actionPaths = append(actionPaths, r.URL.EscapedPath())
				if strings.HasSuffix(r.URL.EscapedPath(), "/load") && r.URL.EscapedPath() == "/admin/api/models/team--alpha/load" {
					embLoaded = true
					mu.Unlock()
					_, _ = io.WriteString(w, `{"status":"ok"}`)
					return
				}
				embPolls = 0
				mu.Unlock()
				w.WriteHeader(http.StatusAccepted)
				_, _ = io.WriteString(w, `{"status":"draining"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				mu.Lock()
				if drainEmb {
					embPolls++
					if embPolls >= 2 {
						embLoaded = false
					}
				}
				cl, el := chatLoaded, embLoaded
				mu.Unlock()
				_, _ = fmt.Fprintf(w,
					`{"models":[{"id":"team/alpha","model_type":"llm","loaded":%t,"is_pinned":false,"max_model_len":32768,"estimated_size":5800000000},{"id":"team--alpha","model_type":"embedding","loaded":%t,"is_pinned":false,"actual_size":3000000000}]}`,
					cl, el,
				)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:            srv.URL,
			APIKey:             "sk-r5-p2-1-202",
			TotalMemoryBytes:   24 << 30,
			UnloadPollInterval: 20 * time.Millisecond,
			UnloadDrainTimeout: 110 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{
			Backends:       []LocalModelBackend{backend},
			StateDirectory: t.TempDir(),
		})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		lib.Refresh(ctx)
		embs := backend.EmbeddingModels()
		if len(embs) != 1 || embs[0].ID != "omlx-aux--team--alpha" {
			t.Fatalf("EmbeddingModels() = %+v, want omlx-aux--team--alpha", embs)
		}

		// 1. Colliding chat team/alpha is idle (loaded=false) while embedding stays loaded=true:
		// HTTP 202 auxiliary unload MUST NOT falsely settle on the idle chat row.
		if err := backend.UnloadAuxiliaryModel(ctx, "team--alpha"); err == nil || !strings.Contains(err.Error(), "unload drain timed out") {
			t.Fatalf("UnloadAuxiliaryModel(team--alpha) while still loaded = %v, want unload drain timeout", err)
		}

		// 2. Colliding chat team/alpha is loaded=true while embedding drains to loaded=false on poll 2:
		// HTTP 202 auxiliary unload via Library.Act(embs[0].ID) MUST settle cleanly.
		mu.Lock()
		chatLoaded = true
		drainEmb = true
		actionPaths = nil
		mu.Unlock()
		if refusal, answered := lib.Act(ctx, Action{Name: ActionUnload, Model: embs[0].ID}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
			t.Fatalf("Act(ActionUnload, %q) = (%+v, %v), want (nil, true)", embs[0].ID, refusal, answered)
		}

		// 3. LoadAuxiliaryModel(team--alpha) MUST target /admin/api/models/team--alpha/load, never team%2Falpha.
		mu.Lock()
		drainEmb = false
		mu.Unlock()
		if err := backend.LoadAuxiliaryModel(ctx, "team--alpha"); err != nil {
			t.Fatalf("LoadAuxiliaryModel(team--alpha): %v", err)
		}
		mu.Lock()
		gotActions := append([]string(nil), actionPaths...)
		mu.Unlock()
		wantActions := []string{"/admin/api/models/team--alpha/unload", "/admin/api/models/team--alpha/load"}
		if !slices.Equal(gotActions, wantActions) {
			t.Fatalf("HTTP lifecycle paths = %v, want %v", gotActions, wantActions)
		}
	})
}
