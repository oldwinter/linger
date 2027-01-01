package localmodels

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func settleTestGoroutines(rounds int) int {
	for range rounds {
		runtime.GC()
		runtime.Gosched()
		time.Sleep(5 * time.Millisecond)
	}
	return runtime.NumGoroutine()
}

func waitForBoundedGoroutines(t *testing.T, label string, baseline, maxDelta int, timeout time.Duration) int {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		runtime.GC()
		runtime.Gosched()
		latest := runtime.NumGoroutine()
		if latest-baseline <= maxDelta {
			t.Logf("%s: baseline=%d after=%d delta=%+d", label, baseline, latest, latest-baseline)
			return latest - baseline
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: goroutine leak detected: baseline=%d after=%d delta=%+d (max allowed +%d)",
				label, baseline, latest, latest-baseline, maxDelta)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func newLoopbackOMLXLeakTestServer(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/api/status":
			_, _ = w.Write([]byte(`{"version":"0.8.9","custom_kernels":4}`))
		case "/admin/api/update-check":
			_, _ = w.Write([]byte(`{"current_version":"0.8.9","latest_version":"0.8.9","update_available":false}`))
		case "/admin/api/activity":
			_, _ = w.Write([]byte(`{"waiting":0,"prefilling":0,"generating":0,"active_requests":0}`))
		case "/admin/api/stats":
			_, _ = w.Write([]byte(`{"cache_efficiency":0.9,"avg_prefill_tps":500.0,"avg_generation_tps":45.0,"loaded_models":1}`))
		case "/v1/models":
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen-test","context_length":32768}]}`))
		case "/admin/api/models/qwen-test/requests/req-1/abort":
			_, _ = w.Write([]byte(`{"aborted":true}`))
		case "/admin/api/hf/recommendations":
			_, _ = w.Write([]byte(`{"chip_generation":"M4 Pro","recommendations":[{"id":"qwen3-8b:4bit","quantization":"oQe"}]}`))
		case "/admin/api/models/qwen-test/moe-offload-fit":
			_, _ = w.Write([]byte(`{"is_moe":true,"ssd_offload_feasible":true,"expert_resident_ratio":0.5}`))
		case "/admin/api/hot-cache/clear":
			_, _ = w.Write([]byte(`{"cleared":true,"freed_bytes":1024,"cleared_entries":2}`))
		case "/admin/api/ssd-cache/clear":
			_, _ = w.Write([]byte(`{"cleared":true,"freed_bytes":2048,"cleared_entries":4}`))
		case "/admin/api/cache/probe":
			_, _ = w.Write([]byte(`{"total_tokens":100,"hot_ram_blocks":1,"cold_ssd_blocks":1,"miss_blocks":0}`))
		case "/admin/api/models/qwen-test/settings":
			_, _ = w.Write([]byte(`{"turboquant_kv_enabled":false,"speculative_decoding":"off","speculative_enabled":false}`))
		case "/admin/api/usage":
			_, _ = w.Write([]byte(`{"window":"24h","total_requests":3,"total_prompt_tokens":100,"total_completion_tokens":50}`))
		case "/admin/api/bench/start":
			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			flusher, _ := w.(http.Flusher)
			_, _ = w.Write([]byte("data: {\"phase\":\"prefill\",\"progress\":0.5,\"prefill_tok_s\":500,\"status\":\"running\"}\n\n"))
			if flusher != nil {
				flusher.Flush()
			}
			if r.URL.Query().Get("hold") == "1" {
				<-r.Context().Done()
				return
			}
			_, _ = w.Write([]byte("data: {\"phase\":\"completed\",\"progress\":1.0,\"decode_tok_s\":55,\"status\":\"completed\"}\n\n"))
			if flusher != nil {
				flusher.Flush()
			}
		case "/admin/api/bench/cancel":
			_, _ = w.Write([]byte(`{"cancelled":true}`))
		case "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"jina-embeddings-v5-omni","model_type":"embedding","loaded":true}]}`))
		case "/admin/api/models/fast-coder/load", "/admin/api/models/fast-coder/unload":
			_, _ = w.Write([]byte(`{"model_id":"qwen-test","status":"ok"}`))
		case "/v1/chat/completions":
			_, _ = w.Write([]byte(`{"id":"chatcmpl-leak","choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

type trackingCustomRoundTripper struct {
	closeIdleCalls atomic.Int32
}

func (rt *trackingCustomRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	body := `{"current_version":"0.8.9","latest_version":"0.8.9","update_available":false}`
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(body)),
		Request:    req,
	}, nil
}

func (rt *trackingCustomRoundTripper) CloseIdleConnections() {
	rt.closeIdleCalls.Add(1)
}

func TestTransportCloneOneShotCallsDoNotLeakGoroutines(t *testing.T) {
	const (
		iterations = 40
		maxDelta   = 8
	)

	t.Run("FetchOMLXUpdateCheck", func(t *testing.T) {
		srv := newLoopbackOMLXLeakTestServer(t)
		baseline := settleTestGoroutines(4)

		for range iterations {
			snap, err := FetchOMLXUpdateCheck(context.Background(), srv.URL, "secret-key", nil, 2*time.Second)
			if err != nil {
				t.Fatalf("FetchOMLXUpdateCheck: %v", err)
			}
			if snap.CurrentVersion != "0.8.9" {
				t.Fatalf("unexpected update-check snapshot: %+v", snap)
			}
		}

		waitForBoundedGoroutines(t, "FetchOMLXUpdateCheck(nil client)", baseline, maxDelta, 2*time.Second)
	})

	t.Run("OMLXTelemetryClient_FetchUpdateCheck_And_CloseIdleConnections", func(t *testing.T) {
		srv := newLoopbackOMLXLeakTestServer(t)
		client, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{
			BaseURL:    srv.URL,
			APIKey:     "secret-key",
			HTTPClient: srv.Client(),
			Timeout:    2 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewOMLXTelemetryClient: %v", err)
		}
		t.Cleanup(client.CloseIdleConnections)

		baseline := settleTestGoroutines(4)

		for range iterations {
			snap, updErr := client.FetchUpdateCheck(context.Background())
			if updErr != nil {
				t.Fatalf("FetchUpdateCheck: %v", updErr)
			}
			if snap.CurrentVersion != "0.8.9" {
				t.Fatalf("unexpected update-check snapshot: %+v", snap)
			}
		}

		waitForBoundedGoroutines(t, "OMLXTelemetryClient.FetchUpdateCheck", baseline, maxDelta, 2*time.Second)

		if assessment := client.AssessHealth(context.Background()); !assessment.Healthy {
			t.Fatalf("AssessHealth healthy=false: %+v", assessment)
		}
		client.CloseIdleConnections()
		waitForBoundedGoroutines(t, "OMLXTelemetryClient.CloseIdleConnections", baseline, maxDelta, 2*time.Second)
	})

	t.Run("RefreshOMLXRuntimeProbe", func(t *testing.T) {
		srv := newLoopbackOMLXLeakTestServer(t)
		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			APIKey:           "secret-key",
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })
		// Exercise keep-alive client transport cloning directly.
		backend.client = srv.Client()

		baseline := settleTestGoroutines(4)

		for range iterations {
			probe, probeErr := backend.RefreshOMLXRuntimeProbe(context.Background())
			if probeErr != nil {
				t.Fatalf("RefreshOMLXRuntimeProbe: %v", probeErr)
			}
			if probe.Version != "0.8.9" {
				t.Fatalf("unexpected runtime probe: %+v", probe)
			}
		}

		waitForBoundedGoroutines(t, "RefreshOMLXRuntimeProbe(keep-alive client)", baseline, maxDelta, 2*time.Second)
	})

	t.Run("AbortOMLXRequest", func(t *testing.T) {
		srv := newLoopbackOMLXLeakTestServer(t)
		baseline := settleTestGoroutines(4)

		for range iterations {
			if err := AbortOMLXRequest(context.Background(), srv.Client(), srv.URL, "secret-key", "qwen-test", "req-1"); err != nil {
				t.Fatalf("AbortOMLXRequest: %v", err)
			}
		}

		waitForBoundedGoroutines(t, "AbortOMLXRequest(keep-alive client)", baseline, maxDelta, 2*time.Second)
	})

	t.Run("ProbeOMLXEngineTelemetry_WithCustomHTTPClient", func(t *testing.T) {
		srv := newLoopbackOMLXLeakTestServer(t)
		baseline := settleTestGoroutines(4)

		for range iterations {
			status, _ := ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{
				BaseURL:          srv.URL,
				APIKey:           "secret-key",
				HTTPClient:       srv.Client(),
				TotalMemoryBytes: 24 << 30,
			})
			if !status.Healthy {
				t.Fatalf("ProbeOMLXEngineTelemetry healthy=false: %+v", status)
			}
		}

		waitForBoundedGoroutines(t, "ProbeOMLXEngineTelemetry(custom HTTPClient)", baseline, maxDelta, 2*time.Second)
	})

	t.Run("probeOMLXBackendTelemetry_WithCustomHTTPClient", func(t *testing.T) {
		srv := newLoopbackOMLXLeakTestServer(t)
		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			APIKey:           "secret-key",
			HTTPClient:       srv.Client(),
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		sharedClient := newEngineTelemetryClient()
		t.Cleanup(sharedClient.CloseIdleConnections)

		baseline := settleTestGoroutines(4)

		for range iterations {
			status, _ := probeOMLXBackendTelemetry(context.Background(), backend, sharedClient)
			if !status.Healthy {
				t.Fatalf("probeOMLXBackendTelemetry healthy=false: %+v", status)
			}
		}

		waitForBoundedGoroutines(t, "probeOMLXBackendTelemetry(custom HTTPClient)", baseline, maxDelta, 2*time.Second)
	})

	t.Run("OMLXWave2Endpoints_NoTransportGoroutineLeaks", func(t *testing.T) {
		srv := newLoopbackOMLXLeakTestServer(t)
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:       "/usr/local/bin/omlx",
			BaseURL:          srv.URL,
			APIKey:           "secret-key",
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })
		backend.client = srv.Client()

		baseline := settleTestGoroutines(4)

		for range iterations {
			if recs, err := FetchOMLXHFRecommendations(context.Background(), srv.URL, "secret-key", srv.Client(), 2*time.Second); err != nil || !recs.Supported {
				t.Fatalf("FetchOMLXHFRecommendations: %+v err=%v", recs, err)
			}
			if fit, err := FetchOMLXMoEOffloadFit(context.Background(), srv.URL, "secret-key", "qwen-test", srv.Client(), 2*time.Second); err != nil || !fit.Supported {
				t.Fatalf("FetchOMLXMoEOffloadFit: %+v err=%v", fit, err)
			}
			if clr, err := ClearOMLXHotCache(context.Background(), srv.URL, "secret-key", true, srv.Client(), 2*time.Second); err != nil || !clr.Cleared {
				t.Fatalf("ClearOMLXHotCache: %+v err=%v", clr, err)
			}
			if clr, err := ClearOMLXSSDCache(context.Background(), srv.URL, "secret-key", true, srv.Client(), 2*time.Second); err != nil || !clr.Cleared {
				t.Fatalf("ClearOMLXSSDCache: %+v err=%v", clr, err)
			}
			if prb, err := ProbeOMLXCache(context.Background(), srv.URL, "secret-key", OMLXCacheProbeRequest{Prompt: "hello", ModelID: "qwen-test"}, srv.Client(), 2*time.Second); err != nil || !prb.Supported {
				t.Fatalf("ProbeOMLXCache: %+v err=%v", prb, err)
			}
			if snap := backend.ProbeModelLiveConflicts(context.Background(), "qwen-test"); !snap.Readable {
				t.Fatalf("ProbeModelLiveConflicts unreadable: %+v", snap)
			}
		}

		waitForBoundedGoroutines(t, "OMLXWave2Endpoints(40 iterations)", baseline, maxDelta, 2*time.Second)
	})

	t.Run("OMLXWave2PR4Endpoints_And_SSECancels_NoTransportGoroutineLeaks", func(t *testing.T) {
		srv := newLoopbackOMLXLeakTestServer(t)
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:       "/usr/local/bin/omlx",
			BaseURL:          srv.URL,
			APIKey:           "secret-key",
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })
		backend.client = srv.Client()

		// Dedicated SSE hold server for testing 40 mid-stream cancel cycles.
		cancelSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case "/admin/api/bench/start":
				_, _ = io.Copy(io.Discard, r.Body)
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				flusher, _ := w.(http.Flusher)
				_, _ = w.Write([]byte("data: {\"phase\":\"prefill\",\"progress\":0.2,\"status\":\"running\"}\n\n"))
				if flusher != nil {
					flusher.Flush()
				}
				<-r.Context().Done()
			case "/admin/api/bench/cancel":
				_, _ = io.Copy(io.Discard, r.Body)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"cancelled":true}`))
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(cancelSrv.Close)

		cancelBackend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:       "/usr/local/bin/omlx",
			BaseURL:          cancelSrv.URL,
			APIKey:           "secret-key",
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend cancel: %v", err)
		}
		t.Cleanup(func() { _ = cancelBackend.Close(context.Background()) })
		cancelBackend.client = cancelSrv.Client()

		baseline := settleTestGoroutines(4)

		for range iterations {
			if benchRes, err := backend.StartBench(context.Background(), OMLXBenchStartRequest{ModelID: "qwen-test"}, OMLXBenchRunOptions{}); err != nil || !benchRes.Supported {
				t.Fatalf("StartBench: %+v err=%v", benchRes, err)
			}
			// Cancel an active mid-stream SSE benchmark on every iteration.
			ctx, cancel := context.WithCancel(context.Background())
			_, _ = cancelBackend.StartBench(ctx, OMLXBenchStartRequest{ModelID: "qwen-test"}, OMLXBenchRunOptions{
				OnEvent: func(_ OMLXBenchEvent) error {
					cancel()
					return context.Canceled
				},
			})
			cancel()
			if cancelBackend.HasActiveBench() {
				t.Fatal("cancelBackend kept bench lock after SSE cancel")
			}

			if usage, err := backend.FetchUsage(context.Background(), OMLXUsageQuery{Window: "24h", Limit: 50}); err != nil || !usage.Supported {
				t.Fatalf("FetchUsage: %+v err=%v", usage, err)
			}
			if loadRes, err := backend.LoadModelByAlias(context.Background(), "fast-coder"); err != nil || !loadRes.Accepted {
				t.Fatalf("LoadModelByAlias: %+v err=%v", loadRes, err)
			}
			if unloadRes, err := backend.UnloadModelByAlias(context.Background(), "fast-coder"); err != nil || !unloadRes.Accepted {
				t.Fatalf("UnloadModelByAlias: %+v err=%v", unloadRes, err)
			}
			if emb, err := backend.FetchEmbeddingCapabilities(context.Background(), ""); err != nil || !emb.Supported {
				t.Fatalf("FetchEmbeddingCapabilities: %+v err=%v", emb, err)
			}
			if _, deg, err := backend.PostChatCompletionWithLoRA(context.Background(), "qwen-test", map[string]any{
				"messages": []map[string]string{{"role": "user", "content": "ping"}},
			}, OMLXPerRequestLoRAOptions{Adapter: "coding-v1"}); err != nil || deg != nil {
				t.Fatalf("PostChatCompletionWithLoRA: deg=%+v err=%v", deg, err)
			}
		}

		waitForBoundedGoroutines(t, "OMLXWave2PR4Endpoints+SSECancels(40 iterations)", baseline, maxDelta, 2*time.Second)
	})

	t.Run("CustomNonStandardRoundTripperNotClosed", func(t *testing.T) {
		customRT := &trackingCustomRoundTripper{}
		customClient := &http.Client{Transport: customRT}

		snap, err := FetchOMLXUpdateCheck(context.Background(), "http://127.0.0.1:18080", "", customClient, 2*time.Second)
		if err != nil {
			t.Fatalf("FetchOMLXUpdateCheck with custom RoundTripper: %v", err)
		}
		if snap.CurrentVersion != "0.8.9" {
			t.Fatalf("unexpected update-check snapshot: %+v", snap)
		}
		if got := customRT.closeIdleCalls.Load(); got != 0 {
			t.Fatalf("custom caller RoundTripper.CloseIdleConnections called %d times, want 0", got)
		}
	})
}
