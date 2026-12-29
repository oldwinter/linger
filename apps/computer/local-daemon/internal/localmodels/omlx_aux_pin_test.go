package localmodels

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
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
			<-errCh
			t.Fatalf("overlapping Snapshots issued %d PUTs while 1 was in flight, want 1", got)
		}
		if got := maxInFlight.Load(); got != 1 {
			close(releaseFirstCh)
			<-errCh
			t.Fatalf("max concurrent PUTs in flight = %d, want 1", got)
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
			<-errCh
			t.Fatalf("overlapping Snapshot failed: %v", err)
		}
		if got := totalPuts.Load(); got != 1 {
			close(releaseFirstCh)
			<-errCh
			t.Fatalf("overlapping Snapshot issued duplicate PUT (%d), want 1", got)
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

	t.Run("stale_inflight_completion_from_prior_generation_ignored", func(t *testing.T) {
		t.Parallel()

		const (
			embRace  = "Qwen3-Embedding-Race"
			rerStale = "Qwen3-Reranker-Stale200"
		)
		clock := newTestClock(time.Date(2026, 12, 29, 11, 45, 0, 0, time.UTC))

		var (
			mu                  sync.Mutex
			phase               = "gen0"
			putsByPhaseAndModel = map[string]int{}
			gen0RaceEntered     = make(chan struct{})
			releaseGen0Race     = make(chan struct{})
			gen0RerEntered      = make(chan struct{})
			releaseGen0Rer      = make(chan struct{})
			gen1RaceEntered     = make(chan struct{})
			releaseGen1Race     = make(chan struct{})
		)

		rt := &scriptedOMLXAuxPinTransport{
			catalogFn: func(req *http.Request) (*http.Response, error) {
				return jsonOMLXTestResponse(req, http.StatusOK, `{"models":[`+
					`{"id":"`+embRace+`","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":500000000},`+
					`{"id":"`+rerStale+`","model_type":"reranker","loaded":false,"is_pinned":false,"estimated_size":400000000}`+
					`]}`), nil
			},
			putSettingsFn: func(req *http.Request, modelID string, _ map[string]any) (*http.Response, error) {
				mu.Lock()
				curPhase := phase
				putsByPhaseAndModel[curPhase+":"+modelID]++
				callNum := putsByPhaseAndModel[curPhase+":"+modelID]
				mu.Unlock()

				switch {
				case curPhase == "gen0" && modelID == embRace && callNum == 1:
					close(gen0RaceEntered)
					<-releaseGen0Race
					// Return permanent 404 from stale gen 0 while gen 1 is active!
					return jsonOMLXTestResponse(req, http.StatusNotFound, `{"detail":"stale 404"}`), nil
				case curPhase == "gen0" && modelID == rerStale && callNum == 1:
					close(gen0RerEntered)
					<-releaseGen0Rer
					// Return 200 OK from stale gen 0 after bump to gen 1!
					return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"stale ok"}`), nil
				case curPhase == "gen1" && modelID == embRace && callNum == 1:
					close(gen1RaceEntered)
					<-releaseGen1Race
					// Return transient 503 on gen 1 attempt 1 so we can prove gen 0's 404 did not poison gen 1.
					return jsonOMLXTestResponse(req, http.StatusServiceUnavailable, `{"detail":"gen1 busy"}`), nil
				default:
					return jsonOMLXTestResponse(req, http.StatusOK, `{"status":"ok"}`), nil
				}
			},
		}

		backend := newAuxPinTestBackend(t, clock, rt)

		// Start stale gen 0 Snapshot: pauses on embRace first.
		gen0Done := make(chan error, 1)
		go func() {
			_, _, err := backend.Snapshot(context.Background(), clock.Now())
			gen0Done <- err
		}()
		<-gen0RaceEntered

		// Advance processGeneration (g -> g+1) while gen 0's PUT on embRace is in flight.
		backend.mu.Lock()
		backend.processGeneration++
		mu.Lock()
		phase = "gen1"
		mu.Unlock()
		backend.mu.Unlock()

		// Start gen 1 Snapshot concurrently: must NOT be blocked by gen 0's stale inFlight entry.
		gen1Snap1Done := make(chan error, 1)
		go func() {
			_, _, err := backend.Snapshot(context.Background(), clock.Now())
			gen1Snap1Done <- err
		}()
		select {
		case <-gen1RaceEntered:
		case err := <-gen1Snap1Done:
			close(releaseGen0Race)
			close(releaseGen0Rer)
			<-gen0Done
			t.Fatalf("gen 1 Snapshot finished without attempting %s (err=%v)", embRace, err)
		}

		// Release stale gen 0's embRace PUT (returns 404); gen 0 must NOT continue pinning rerStale
		// once generation has advanced, nor poison gen 1's embRace state.
		close(releaseGen0Race)
		close(releaseGen0Rer)
		if err := <-gen0Done; err != nil {
			t.Fatalf("gen 0 Snapshot returned error: %v", err)
		}
		select {
		case <-gen0RerEntered:
			// Even if gen 0 had entered rerStale before noticing generation change, gen 1 must still pin rerStale.
		default:
		}

		// Now let gen 1's first Snapshot finish (embRace gets 503, rerStale gets 200 OK).
		close(releaseGen1Race)
		if err := <-gen1Snap1Done; err != nil {
			t.Fatalf("gen 1 Snapshot 1: %v", err)
		}

		if !backend.IsModelPinned(rerStale) {
			t.Fatal("expected rerStale to be pinned in gen 1 despite stale gen 0 activity")
		}

		// Advance 2s backoff in gen 1: embRace MUST retry and succeed (not poisoned as unsupported by gen 0's 404).
		clock.Advance(2 * time.Second)
		if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
			t.Fatalf("gen 1 Snapshot 2: %v", err)
		}
		if !backend.IsModelPinned(embRace) {
			t.Fatal("expected embRace to retry and succeed in gen 1 (stale gen 0 404 must be ignored)")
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
