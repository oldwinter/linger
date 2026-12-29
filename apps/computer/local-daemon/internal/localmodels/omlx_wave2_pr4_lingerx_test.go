package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func newManagedTestOMLXBackend(t *testing.T, srv *httptest.Server) *OMLXBackend {
	t.Helper()
	b, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		APIKey:           "test-omlx-key",
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	b.client = srv.Client()
	t.Cleanup(func() { _ = b.Close(context.Background()) })
	return b
}

func newReadOnlyAttachedTestOMLXBackend(t *testing.T, srv *httptest.Server) *OMLXBackend {
	t.Helper()
	b, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          srv.URL,
		APIKey:           "test-readonly-key",
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend external: %v", err)
	}
	b.client = srv.Client()
	t.Cleanup(func() { _ = b.Close(context.Background()) })
	return b
}

func TestOM6BenchSSEStreamCancelExclusiveLocksAndDegradation(t *testing.T) {
	t.Run("sse_stream_normal_and_clamping", func(t *testing.T) {
		var receivedPayload map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer test-omlx-key" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			switch r.URL.Path {
			case "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0,"waiting":0,"prefilling":0,"generating":0}`))
			case "/admin/api/bench/start":
				_ = json.NewDecoder(r.Body).Decode(&receivedPayload)
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				flusher, _ := w.(http.Flusher)
				_, _ = fmt.Fprint(w, ": heartbeat\n\n")
				_, _ = fmt.Fprint(w, `data: {"phase":"prefill","progress":0.4,"run":1,"total_runs":10,"prefill_tok_s":812.34,"ttft_ms":91.5,"status":"running"}`+"\n\n")
				if flusher != nil {
					flusher.Flush()
				}
				_, _ = fmt.Fprint(w, `data: {"phase":"completed","progress":1.0,"run":10,"total_runs":10,"prefill_tok_s":820.1,"decode_tok_s":64.25,"ttft_ms":88.0,"status":"completed"}`+"\n\n")
				if flusher != nil {
					flusher.Flush()
				}
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend := newManagedTestOMLXBackend(t, srv)
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			StandaloneBackend: backend,
			HostPlatform:      "darwin",
			HostArch:          "arm64",
		})

		req := httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/bench/start", strings.NewReader(`{"model_id":"qwen3-8b:4bit","prompt_tokens":99999,"output_tokens":4,"runs":50}`))
		req.Header.Set("Accept", "text/event-stream")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "text/event-stream") {
			t.Fatalf("Content-Type=%q, want text/event-stream", ct)
		}
		body := rec.Body.String()
		if !strings.Contains(body, "event: progress") || !strings.Contains(body, "event: done") || !strings.Contains(body, `"decode_tok_s":64.25`) {
			t.Fatalf("unexpected SSE body: %s", body)
		}
		// Verify server-side parameter clamping before upstream dispatch.
		if got := receivedPayload["prompt_tokens"]; got != float64(MaxOMLXBenchPromptTokens) {
			t.Fatalf("prompt_tokens=%v, want clamped %d", got, MaxOMLXBenchPromptTokens)
		}
		if got := receivedPayload["output_tokens"]; got != float64(MinOMLXBenchOutputTokens) {
			t.Fatalf("output_tokens=%v, want clamped %d", got, MinOMLXBenchOutputTokens)
		}
		if got := receivedPayload["runs"]; got != float64(MaxOMLXBenchRuns) {
			t.Fatalf("runs=%v, want clamped %d", got, MaxOMLXBenchRuns)
		}
		if backend.HasActiveBench() {
			t.Fatal("exclusive bench lock must be released after completion")
		}
	})

	t.Run("rejects_busy_active_chat_layer1_daemon_counter", func(t *testing.T) {
		var benchHits atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/admin/api/bench/start" {
				benchHits.Add(1)
			}
			_, _ = w.Write([]byte(`{"active_requests":0}`))
		}))
		defer srv.Close()

		backend := newManagedTestOMLXBackend(t, srv)
		lib := New(Options{
			StateDirectory: t.TempDir(),
			Backends:       []LocalModelBackend{backend},
		})
		t.Cleanup(lib.Close)
		releaseChat := lib.EnterForegroundChat()
		defer releaseChat()

		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:           lib,
			StandaloneBackend: backend,
			HostPlatform:      "darwin",
			HostArch:          "arm64",
		})

		req := httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/bench/start", strings.NewReader(`{"model_id":"qwen3-8b:4bit"}`))
		req.Header.Set("Accept", "text/event-stream")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), `"code":"busy_active_chat"`) {
			t.Fatalf("expected 409 busy_active_chat, got %d %s", rec.Code, rec.Body.String())
		}
		if benchHits.Load() != 0 {
			t.Fatalf("bench/start must not be hit when foreground chat is active, got %d", benchHits.Load())
		}
		if backend.HasActiveBench() {
			t.Fatal("lock must not stay held after busy_active_chat refusal")
		}
	})

	t.Run("rejects_busy_active_chat_layer2_upstream_activity", func(t *testing.T) {
		var benchHits atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/admin/api/activity":
				_, _ = w.Write([]byte(`{"active_requests":1,"generating":1}`))
			case "/admin/api/bench/start":
				benchHits.Add(1)
				_, _ = w.Write([]byte(`{"status":"completed"}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend := newManagedTestOMLXBackend(t, srv)
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			StandaloneBackend: backend,
			HostPlatform:      "darwin",
			HostArch:          "arm64",
		})

		req := httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/bench/start", strings.NewReader(`{"model_id":"qwen3-8b:4bit"}`))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), `"code":"busy_active_chat"`) {
			t.Fatalf("expected 409 busy_active_chat from live activity, got %d %s", rec.Code, rec.Body.String())
		}
		if benchHits.Load() != 0 {
			t.Fatalf("bench/start must not be called when upstream activity is busy, got %d", benchHits.Load())
		}
		if backend.HasActiveBench() {
			t.Fatal("lock must be released after upstream activity busy rejection")
		}
	})

	t.Run("rejects_concurrent_second_bench_and_cancel_releases_lock", func(t *testing.T) {
		streamStarted := make(chan struct{})
		releaseStream := make(chan struct{})
		var cancelHits atomic.Int32
		var startOnce sync.Once

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case "/admin/api/bench/start":
				_, _ = io.Copy(io.Discard, r.Body)
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				flusher, _ := w.(http.Flusher)
				_, _ = fmt.Fprint(w, `data: {"phase":"warmup","progress":0.1,"status":"running"}`+"\n\n")
				if flusher != nil {
					flusher.Flush()
				}
				startOnce.Do(func() { close(streamStarted) })
				select {
				case <-r.Context().Done():
				case <-releaseStream:
				}
			case "/admin/api/bench/cancel":
				_, _ = io.Copy(io.Discard, r.Body)
				cancelHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"cancelled":true}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()
		defer close(releaseStream)

		backend := newManagedTestOMLXBackend(t, srv)
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			StandaloneBackend: backend,
			HostPlatform:      "darwin",
			HostArch:          "arm64",
		})

		firstDone := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			req := httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/bench/start", strings.NewReader(`{"model_id":"qwen3-8b:4bit"}`))
			req.Header.Set("Accept", "text/event-stream")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			firstDone <- rec
		}()

		select {
		case <-streamStarted:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for first bench stream to open")
		}

		// Second concurrent bench must fail immediately with 409 bench_already_running.
		req2 := httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/bench/start", strings.NewReader(`{"model_id":"qwen3-8b:4bit"}`))
		rec2 := httptest.NewRecorder()
		handler.ServeHTTP(rec2, req2)
		if rec2.Code != http.StatusConflict || !strings.Contains(rec2.Body.String(), `"code":"bench_already_running"`) {
			t.Fatalf("expected 409 bench_already_running, got %d %s", rec2.Code, rec2.Body.String())
		}

		// Cancel via control endpoint must cancel stream, notify upstream, and release lock.
		cancelReq := httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/bench/cancel", strings.NewReader(`{}`))
		cancelRec := httptest.NewRecorder()
		handler.ServeHTTP(cancelRec, cancelReq)
		if cancelRec.Code != http.StatusOK || !strings.Contains(cancelRec.Body.String(), `"cancelled":true`) {
			t.Fatalf("expected 200 cancelled:true, got %d %s", cancelRec.Code, cancelRec.Body.String())
		}

		select {
		case <-firstDone:
		case <-time.After(3 * time.Second):
			t.Fatal("first bench stream did not terminate promptly after cancel")
		}
		if backend.HasActiveBench() {
			t.Fatal("exclusive lock was not released after bench/cancel")
		}
		if cancelHits.Load() < 1 {
			t.Fatalf("expected upstream /admin/api/bench/cancel call, got %d", cancelHits.Load())
		}
	})

	t.Run("rejects_readonly_external_engine_non_mac_and_legacy_404_405_501", func(t *testing.T) {
		var upstreamHits atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			upstreamHits.Add(1)
			http.NotFound(w, r)
		}))
		defer srv.Close()

		// External read-only engine refuses with 403 readonly_external_engine and 0 upstream calls.
		roBackend := newReadOnlyAttachedTestOMLXBackend(t, srv)
		roHandler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			StandaloneBackend: roBackend,
			HostPlatform:      "darwin",
			HostArch:          "arm64",
		})
		for _, path := range []string{"/v1/local-models/omlx/bench/start", "/v1/local-models/omlx/bench/cancel"} {
			body := `{"model_id":"qwen3-8b:4bit"}`
			if strings.HasSuffix(path, "/cancel") {
				body = `{}`
			}
			req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
			rec := httptest.NewRecorder()
			roHandler.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), `"code":"readonly_external_engine"`) {
				t.Fatalf("%s on read-only engine: got %d %s", path, rec.Code, rec.Body.String())
			}
		}
		if upstreamHits.Load() != 0 {
			t.Fatalf("read-only engine issued %d upstream calls, want 0", upstreamHits.Load())
		}

		// Non-darwin/arm64 degrades gracefully with 0 upstream calls.
		managedBackend := newManagedTestOMLXBackend(t, srv)
		linuxHandler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			StandaloneBackend: managedBackend,
			HostPlatform:      "linux",
			HostArch:          "amd64",
		})
		reqLinux := httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/bench/start", strings.NewReader(`{"model_id":"qwen3-8b:4bit"}`))
		recLinux := httptest.NewRecorder()
		linuxHandler.ServeHTTP(recLinux, reqLinux)
		if recLinux.Code != http.StatusOK || !strings.Contains(recLinux.Body.String(), `"supported":false`) || !strings.Contains(recLinux.Body.String(), `"unsupported_platform"`) {
			t.Fatalf("non-mac bench: got %d %s", recLinux.Code, recLinux.Body.String())
		}
		if upstreamHits.Load() != 0 {
			t.Fatalf("non-mac issued %d upstream calls, want 0", upstreamHits.Load())
		}

		// Older oMLX 404 / 405 / 501 degrade gracefully and release lock.
		for _, status := range []int{http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented} {
			legacySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/admin/api/activity" {
					w.WriteHeader(http.StatusNotFound)
					return
				}
				w.WriteHeader(status)
			}))
			b := newManagedTestOMLXBackend(t, legacySrv)
			h := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
				StandaloneBackend: b,
				HostPlatform:      "darwin",
				HostArch:          "arm64",
			})
			req := httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/bench/start", strings.NewReader(`{"model_id":"qwen3-8b:4bit"}`))
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			legacySrv.Close()
			if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"supported":false`) || !strings.Contains(rec.Body.String(), `"endpoint_unsupported"`) {
				t.Fatalf("legacy status %d: got %d %s", status, rec.Code, rec.Body.String())
			}
			if b.HasActiveBench() {
				t.Fatalf("legacy status %d left bench lock held", status)
			}
		}
	})

	t.Run("rejects_invalid_params_redirects_and_oversized_sse_event", func(t *testing.T) {
		redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data", http.StatusFound)
		}))
		defer redirSrv.Close()

		b := newManagedTestOMLXBackend(t, redirSrv)
		h := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			StandaloneBackend: b,
			HostPlatform:      "darwin",
			HostArch:          "arm64",
		})

		badPayloads := []string{
			`{"model_id":""}`,
			`{"model_id":"../etc/passwd"}`,
			`{"model_id":"model?inject=1"}`,
			`{"model_id":"model#frag"}`,
			`{"model_id":"qwen3-8b:4bit","prompt_tokens":-1}`,
			`{"model_id":"qwen3-8b:4bit","output_tokens":-5}`,
			`{"model_id":"qwen3-8b:4bit","runs":-2}`,
		}
		for _, body := range badPayloads {
			req := httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/bench/start", strings.NewReader(body))
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("payload %s: got %d %s, want 400", body, rec.Code, rec.Body.String())
			}
		}

		// Redirect blocked with 502.
		reqRedir := httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/bench/start", strings.NewReader(`{"model_id":"qwen3-8b:4bit"}`))
		recRedir := httptest.NewRecorder()
		h.ServeHTTP(recRedir, reqRedir)
		if recRedir.Code != http.StatusBadGateway || !strings.Contains(recRedir.Body.String(), "upstream_redirect_blocked") {
			t.Fatalf("redirect: got %d %s, want 502 upstream_redirect_blocked", recRedir.Code, recRedir.Body.String())
		}

		// Oversized SSE frame fails with bench_stream_overflow and releases lock.
		bigSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/admin/api/activity" {
				_, _ = w.Write([]byte(`{"active_requests":0}`))
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprintf(w, "data: {\"phase\":\"%s\"}\n\n", strings.Repeat("x", maxOMLXBenchSSEEventBytes+1024))
		}))
		defer bigSrv.Close()
		bigBackend := newManagedTestOMLXBackend(t, bigSrv)
		_, err := bigBackend.StartBench(context.Background(), OMLXBenchStartRequest{ModelID: "qwen3-8b:4bit"}, OMLXBenchRunOptions{})
		if !errors.Is(err, ErrOMLXBenchStreamOverflow) {
			t.Fatalf("oversized SSE event err=%v, want ErrOMLXBenchStreamOverflow", err)
		}
		if bigBackend.HasActiveBench() {
			t.Fatal("oversized SSE event must release exclusive lock")
		}
	})

	t.Run("rejects_busy_active_chat_via_library_inference_lease_and_client_disconnect_releases_lock", func(t *testing.T) {
		var cancelHits atomic.Int32
		streamOpened := make(chan struct{})
		var openOnce sync.Once
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case "/admin/api/bench/start":
				_, _ = io.Copy(io.Discard, r.Body)
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				flusher, _ := w.(http.Flusher)
				_, _ = fmt.Fprint(w, `data: {"phase":"prefill","progress":0.25,"status":"running"}`+"\n\n")
				if flusher != nil {
					flusher.Flush()
				}
				openOnce.Do(func() { close(streamOpened) })
				<-r.Context().Done()
			case "/admin/api/bench/cancel":
				_, _ = io.Copy(io.Discard, r.Body)
				cancelHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"cancelled":true}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend := newManagedTestOMLXBackend(t, srv)
		lib := New(Options{
			StateDirectory: t.TempDir(),
			Backends:       []LocalModelBackend{backend},
		})
		t.Cleanup(lib.Close)

		// Simulate an active foreground chat lease on Library.
		lib.mu.Lock()
		lib.activity["qwen3-8b:4bit"] = &modelActivity{activeLeases: 1}
		lib.mu.Unlock()

		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:           lib,
			StandaloneBackend: backend,
			HostPlatform:      "darwin",
			HostArch:          "arm64",
		})
		recBusy := httptest.NewRecorder()
		handler.ServeHTTP(recBusy, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/bench/start", strings.NewReader(`{"model_id":"qwen3-8b:4bit"}`)))
		if recBusy.Code != http.StatusConflict || !strings.Contains(recBusy.Body.String(), `"code":"busy_active_chat"`) {
			t.Fatalf("expected 409 busy_active_chat when Library has active lease, got %d %s", recBusy.Code, recBusy.Body.String())
		}

		// Release foreground lease and verify SSE client disconnect cancels upstream and releases lock.
		lib.mu.Lock()
		lib.activity["qwen3-8b:4bit"].activeLeases = 0
		lib.mu.Unlock()

		reqCtx, reqCancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() {
			defer close(done)
			req := httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/bench/start", strings.NewReader(`{"model_id":"qwen3-8b:4bit"}`)).WithContext(reqCtx)
			req.Header.Set("Accept", "text/event-stream")
			handler.ServeHTTP(httptest.NewRecorder(), req)
		}()

		select {
		case <-streamOpened:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for SSE stream open")
		}
		reqCancel()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for handler exit after client disconnect")
		}
		if backend.HasActiveBench() {
			t.Fatal("exclusive bench lock must be released on client disconnect")
		}
		if cancelHits.Load() < 1 {
			t.Fatalf("expected upstream bench/cancel on client disconnect, got %d", cancelHits.Load())
		}
	})
}

func TestOM6UsagePassthroughPrivacyBoundsAndDegradation(t *testing.T) {
	const (
		secretPrompt     = "SECRET_PROMPT_DO_NOT_LEAK_998877"
		secretCompletion = "SECRET_COMPLETION_DO_NOT_LEAK_665544"
	)

	var seenQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/admin/api/usage" {
			http.NotFound(w, r)
			return
		}
		seenQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{
			"window": "7d",
			"total_requests": 42,
			"total_prompt_tokens": 12000,
			"total_completion_tokens": 3500,
			"total_cached_tokens": 8000,
			"avg_prefill_tok_s": 715.2,
			"avg_decode_tok_s": 58.9,
			"avg_ttft_ms": 92.4,
			"prompt": %q,
			"completion": %q,
			"models": [
				{"model_id":"qwen3-8b:4bit","requests":42,"prompt_tokens":12000,"completion_tokens":3500,"messages":[{"role":"user","content":%q}]}
			],
			"buckets": [
				{"timestamp":"2026-12-30T00:00:00Z","model_id":"qwen3-8b:4bit","requests":20,"prompt_tokens":6000,"completion_tokens":1750,"prompt":%q},
				{"timestamp":"2026-12-30T01:00:00Z","model_id":"qwen3-8b:4bit","requests":22,"prompt_tokens":6000,"completion_tokens":1750,"completion":%q}
			]
		}`, secretPrompt, secretCompletion, secretPrompt, secretPrompt, secretCompletion)
	}))
	defer srv.Close()

	// Capture slog output to verify zero raw prompt/completion text is logged.
	var logBuf bytes.Buffer
	origLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(origLogger) })

	// Read-only attached engine IS allowed to fetch read-only usage!
	roBackend := newReadOnlyAttachedTestOMLXBackend(t, srv)
	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		StandaloneBackend: roBackend,
		HostPlatform:      "darwin",
		HostArch:          "arm64",
	})

	req := httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/usage?window=7d&limit=1&model_id=qwen3-8b:4bit", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("usage status=%d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(seenQuery, "window=7d") || !strings.Contains(seenQuery, "limit=1") || !strings.Contains(seenQuery, "model_id=qwen3-8b%3A4bit") {
		t.Fatalf("unexpected upstream query=%q", seenQuery)
	}
	bodyStr := rec.Body.String()
	if strings.Contains(bodyStr, secretPrompt) || strings.Contains(bodyStr, secretCompletion) {
		t.Fatalf("PRIVACY VIOLATION: secret prompt/completion leaked in usage response: %s", bodyStr)
	}
	if strings.Contains(logBuf.String(), secretPrompt) || strings.Contains(logBuf.String(), secretCompletion) {
		t.Fatalf("PRIVACY VIOLATION: secret prompt/completion leaked in slog output: %s", logBuf.String())
	}

	var env struct {
		OK   bool            `json:"ok"`
		Data OMLXUsageResult `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode usage envelope: %v", err)
	}
	if !env.OK || !env.Data.Supported || env.Data.TotalRequests != 42 || len(env.Data.Buckets) != 1 || !env.Data.Truncated {
		t.Fatalf("unexpected usage data: %+v", env.Data)
	}

	// Negative query validation.
	for _, badPath := range []string{
		"/v1/local-models/omlx/usage?window=99y",
		"/v1/local-models/omlx/usage?limit=0",
		"/v1/local-models/omlx/usage?limit=501",
		"/v1/local-models/omlx/usage?limit=abc",
		"/v1/local-models/omlx/usage?model_id=../bad",
	} {
		badReq := httptest.NewRequest(http.MethodGet, badPath, nil)
		badRec := httptest.NewRecorder()
		handler.ServeHTTP(badRec, badReq)
		if badRec.Code != http.StatusBadRequest {
			t.Fatalf("%s: got %d %s, want 400", badPath, badRec.Code, badRec.Body.String())
		}
	}

	// Non-loopback rejected cleanly.
	if _, err := FetchOMLXUsage(context.Background(), "http://example.com:8000", "", OMLXUsageQuery{}, nil, time.Second); err == nil {
		t.Fatal("expected non-loopback usage URL to be rejected")
	}

	// Legacy 404/405/501 graceful degradation.
	for _, code := range []int{http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented} {
		legacySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(code)
		}))
		res, err := FetchOMLXUsage(context.Background(), legacySrv.URL, "", OMLXUsageQuery{}, legacySrv.Client(), time.Second)
		legacySrv.Close()
		if err != nil || res.Supported || res.Reason != OMLXDegradeReasonEndpointUnsupported {
			t.Fatalf("legacy %d: res=%+v err=%v", code, res, err)
		}
	}
}

func TestOM7PerRequestLoRAValidationMutualExclusionAndDegradation(t *testing.T) {
	// 1. Symlink containment under authorized LoRA root.
	rootDir := t.TempDir()
	outsideDir := t.TempDir()
	validAdapterDir := filepath.Join(rootDir, "adapters", "coding-v1")
	if err := os.MkdirAll(validAdapterDir, 0o755); err != nil {
		t.Fatalf("mkdir validAdapterDir: %v", err)
	}
	outsideTarget := filepath.Join(outsideDir, "evil-adapter")
	if err := os.MkdirAll(outsideTarget, 0o755); err != nil {
		t.Fatalf("mkdir outsideTarget: %v", err)
	}
	escapeLink := filepath.Join(rootDir, "adapters", "escape-link")
	if err := os.Symlink(outsideTarget, escapeLink); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	if got, err := ValidateOMLXPerRequestLoRA("adapters/coding-v1", []string{rootDir}, nil); err != nil || got != "adapters/coding-v1" {
		t.Fatalf("valid contained adapter failed: got=%q err=%v", got, err)
	}
	if _, err := ValidateOMLXPerRequestLoRA("adapters/escape-link", []string{rootDir}, nil); !errors.Is(err, ErrInvalidOMLXLoRAAdapter) {
		t.Fatalf("symlink escape must fail closed, got err=%v", err)
	}
	for _, bad := range []string{"", ".", "..", "../escape", "/etc/passwd", "C:\\win\\lora", "-flag", "a//b", "a/b/", "bad?q=1", "bad#f", "bad\x00null", " spaced ", strings.Repeat("a", 161)} {
		if _, err := ValidateOMLXPerRequestLoRA(bad, nil, nil); !errors.Is(err, ErrInvalidOMLXLoRAAdapter) {
			t.Fatalf("bad LoRA %q must fail closed, got err=%v", bad, err)
		}
	}

	// 2. Mutual exclusion with DFlash / MTP (preset AND live conflicts).
	for _, mode := range []string{ModelPresetSpeculativeDecodingDFlash, ModelPresetSpeculativeDecodingMTP} {
		_, err := BuildOMLXPerRequestLoRAPayload(map[string]any{"model": "qwen3-8b:4bit"}, OMLXPerRequestLoRAOptions{
			Adapter: "coding-v1",
			Preset:  &ModelPreset{SpeculativeDecoding: mode},
		})
		if !errors.Is(err, ErrSpeculativeLoRAConflict) {
			t.Fatalf("preset speculative=%s must reject per-request LoRA, got err=%v", mode, err)
		}
	}
	_, errLive := BuildOMLXPerRequestLoRAPayload(map[string]any{"model": "qwen3-8b:4bit"}, OMLXPerRequestLoRAOptions{
		Adapter: "coding-v1",
		LiveConflicts: &OMLXLiveConflictSnapshot{
			Readable:          true,
			ActiveSpeculative: OMLXConflictStatusTrue,
			SpeculativeMode:   "dflash",
		},
	})
	if !errors.Is(errLive, ErrSpeculativeLoRAConflict) {
		t.Fatalf("live speculative conflict must reject per-request LoRA, got err=%v", errLive)
	}
	_, errUnknown := BuildOMLXPerRequestLoRAPayload(map[string]any{"model": "qwen3-8b:4bit"}, OMLXPerRequestLoRAOptions{
		Adapter:       "coding-v1",
		LiveConflicts: &OMLXLiveConflictSnapshot{Readable: false, Reason: "live_settings_unreachable"},
	})
	if !errors.Is(errUnknown, ErrSpeculativeConflictStateUnknown) {
		t.Fatalf("unreadable live conflicts must fail closed, got err=%v", errUnknown)
	}

	// 3. Normal passthrough and older oMLX 422 degradation via PostChatCompletionWithLoRA.
	var mode422 atomic.Bool
	var lastPayload map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/admin/api/models/qwen3-8b:4bit/settings":
			_, _ = w.Write([]byte(`{"speculative_decoding":"off","speculative_enabled":false}`))
		case "/v1/chat/completions":
			_ = json.NewDecoder(r.Body).Decode(&lastPayload)
			if mode422.Load() {
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = w.Write([]byte(`{"detail":[{"type":"extra_forbidden","loc":["body","lora_adapter"],"msg":"Extra inputs are not permitted"}]}`))
				return
			}
			_, _ = w.Write([]byte(`{"id":"chatcmpl-1","choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	backend := newManagedTestOMLXBackend(t, srv)
	respBody, deg, err := backend.PostChatCompletionWithLoRA(context.Background(), "qwen3-8b:4bit", map[string]any{
		"messages": []map[string]string{{"role": "user", "content": "hi"}},
	}, OMLXPerRequestLoRAOptions{Adapter: "coding-v1"})
	if err != nil || deg != nil || !strings.Contains(string(respBody), "chatcmpl-1") {
		t.Fatalf("normal per-request LoRA failed: body=%s deg=%+v err=%v", respBody, deg, err)
	}
	if lastPayload["lora_adapter"] != "coding-v1" {
		t.Fatalf("expected lora_adapter=coding-v1 in payload, got %+v", lastPayload)
	}

	mode422.Store(true)
	_, deg422, err422 := backend.PostChatCompletionWithLoRA(context.Background(), "qwen3-8b:4bit", map[string]any{
		"messages": []map[string]string{{"role": "user", "content": "hi"}},
	}, OMLXPerRequestLoRAOptions{Adapter: "coding-v1"})
	if err422 == nil || deg422 == nil || deg422.Code != OMLXDegradeReasonPerRequestLoRAUnsupp || !deg422.FallbackAllowed {
		t.Fatalf("expected structured 422 degradation, got deg=%+v err=%v", deg422, err422)
	}
}

func TestOM7AdditionalAliasesValidation422DegradationAndAliasLoadUnload(t *testing.T) {
	// 1. Negative validation: charset, traversal, count > 16, case-insensitive duplicates, reserved, canonical collision.
	badAliases := [][]string{
		{"../escape"},
		{"team/../bad"},
		{"/leading"},
		{"trailing/"},
		{"double//slash"},
		{"-leading-dash"},
		{"has space"},
		{"bad?query=1"},
		{"bad#frag"},
		{"bad%2f"},
		{"bad\\win"},
		{"bad\x00null"},
		{strings.Repeat("a", MaxOMLXAliasLen+1)},
		{"default"},
		{"ADMIN"},
		{"pi-default"},
		{"qwen3-8b:4bit"}, // collides with canonical model ID
		{"Coder", "coder"},
	}
	for _, list := range badAliases {
		if _, err := ValidateOMLXAdditionalAliases(list, "qwen3-8b:4bit"); err == nil {
			t.Fatalf("expected ValidateOMLXAdditionalAliases(%v) to fail", list)
		}
	}
	tooMany := make([]string, MaxOMLXAdditionalAliases+1)
	for i := range tooMany {
		tooMany[i] = fmt.Sprintf("alias-%d", i)
	}
	if _, err := ValidateOMLXAdditionalAliases(tooMany, "qwen3-8b:4bit"); !errors.Is(err, ErrTooManyOMLXAliases) {
		t.Fatalf("17 aliases err=%v, want ErrTooManyOMLXAliases", err)
	}

	// 2. Preset PUT with additional_aliases + older oMLX 422 extra_forbidden degradation keeps sibling settings intact.
	var putBodies []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings") {
			var patch map[string]any
			_ = json.NewDecoder(r.Body).Decode(&patch)
			putBodies = append(putBodies, patch)
			if _, hasAliases := patch["additional_aliases"]; hasAliases {
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = w.Write([]byte(`{"detail":[{"type":"extra_forbidden","loc":["body","additional_aliases"]}]}`))
				return
			}
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	backend := newManagedTestOMLXBackend(t, srv)
	target := &ModelPreset{
		KVCacheCompression: ModelPresetKVCacheCompressionAffine8,
		AdditionalAliases:  []string{"fast-coder", "team/coder:v1"},
	}
	report, err := backend.ApplyModelPresetV2SettingsWithDegradation(context.Background(), "qwen3-8b:4bit", target, nil, OMLXV2ExplicitClears{})
	if err != nil {
		t.Fatalf("ApplyModelPresetV2SettingsWithDegradation: %v", err)
	}
	if !report.Degraded || !slices.Contains(report.UnsupportedFields, "additional_aliases") || !slices.Contains(report.AppliedFields, "kv_cache_compression") {
		t.Fatalf("expected additional_aliases stripped while kv_cache_compression applied, got %+v", report)
	}

	// 3. Preset HTTP endpoint rejects explicit null, read-only engine, and invalid aliases.
	stateDir := t.TempDir()
	presetsHandler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:              stateDir,
		StandaloneManagedOMLX: true,
	})
	recNull := httptest.NewRecorder()
	presetsHandler.ServeHTTP(recNull, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{"model_id":"qwen3-8b:4bit","engine":"omlx","preset":{"additional_aliases":null}}`)))
	if recNull.Code != http.StatusBadRequest {
		t.Fatalf("null additional_aliases: got %d %s, want 400", recNull.Code, recNull.Body.String())
	}
	recDup := httptest.NewRecorder()
	presetsHandler.ServeHTTP(recDup, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{"model_id":"qwen3-8b:4bit","engine":"omlx","preset":{"additional_aliases":["Fast","fast"]}}`)))
	if recDup.Code != http.StatusBadRequest || !strings.Contains(recDup.Body.String(), "invalid_additional_aliases") {
		t.Fatalf("duplicate additional_aliases: got %d %s, want 400 invalid_additional_aliases", recDup.Code, recDup.Body.String())
	}
	recRO := httptest.NewRecorder()
	presetsHandler.ServeHTTP(recRO, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{"model_id":"qwen3-8b:4bit","engine":"omlx_attached","preset":{"additional_aliases":["fast-coder"]}}`)))
	if recRO.Code != http.StatusBadRequest {
		t.Fatalf("read-only engine additional_aliases: got %d %s, want 400", recRO.Code, recRO.Body.String())
	}

	// 4. Load/Unload by semantic alias (#7056) with strict url.PathEscape verification.
	var rawPaths []string
	aliasSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rawPaths = append(rawPaths, r.URL.EscapedPath())
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"model_id":"qwen3-8b:4bit","status":"ok"}`))
	}))
	defer aliasSrv.Close()

	managedAliasBackend := newManagedTestOMLXBackend(t, aliasSrv)
	aliasHandler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		StandaloneBackend: managedAliasBackend,
		HostPlatform:      "darwin",
		HostArch:          "arm64",
	})

	for _, ep := range []struct {
		route string
		want  string
	}{
		{"/v1/local-models/omlx/models/load", "/admin/api/models/team%2Fcoder:v1/load"},
		{"/v1/local-models/omlx/models/unload", "/admin/api/models/team%2Fcoder:v1/unload"},
	} {
		req := httptest.NewRequest(http.MethodPost, ep.route, strings.NewReader(`{"alias":"team/coder:v1"}`))
		rec := httptest.NewRecorder()
		aliasHandler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"accepted":true`) {
			t.Fatalf("%s: got %d %s", ep.route, rec.Code, rec.Body.String())
		}
	}
	if len(rawPaths) != 2 ||
		!strings.Contains(rawPaths[0], "team%2Fcoder") ||
		!strings.Contains(rawPaths[1], "team%2Fcoder") {
		t.Fatalf("expected url.PathEscape preserving %%2F in wire path, got %v", rawPaths)
	}

	// External read-only engine refused on alias load/unload.
	roAliasHandler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		StandaloneBackend: newReadOnlyAttachedTestOMLXBackend(t, aliasSrv),
		HostPlatform:      "darwin",
		HostArch:          "arm64",
	})
	recROLoad := httptest.NewRecorder()
	roAliasHandler.ServeHTTP(recROLoad, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/models/load", strings.NewReader(`{"alias":"fast-coder"}`)))
	if recROLoad.Code != http.StatusForbidden || !strings.Contains(recROLoad.Body.String(), `"code":"readonly_external_engine"`) {
		t.Fatalf("read-only alias load: got %d %s, want 403 readonly_external_engine", recROLoad.Code, recROLoad.Body.String())
	}
}

func TestOM7MultimodalEmbeddingCapabilitiesProbe(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/admin/api/models" {
			_, _ = w.Write([]byte(`{"models":[
				{"id":"jina-embeddings-v5-omni","model_type":"embedding","loaded":true,"context_length":32768},
				{"id":"embeddinggemma-2-300m","model_type":"embedding","loaded":true,"context_length":8192},
				{"id":"custom-text-embed-v1","model_type":"embedding","loaded":false,"embedding_dimensions":384,"context_length":4096},
				{"id":"qwen3-8b:4bit","model_type":"llm","loaded":true}
			]}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	backend := newReadOnlyAttachedTestOMLXBackend(t, srv)
	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		StandaloneBackend: backend,
		HostPlatform:      "darwin",
		HostArch:          "arm64",
	})

	req := httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/embedding-capabilities", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("embedding-capabilities status=%d body=%s", rec.Code, rec.Body.String())
	}

	var env struct {
		OK   bool                            `json:"ok"`
		Data OMLXEmbeddingCapabilitiesResult `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode embedding capabilities: %v", err)
	}
	if !env.OK || !env.Data.Supported || len(env.Data.Models) != 3 {
		t.Fatalf("unexpected embedding capabilities: %+v", env.Data)
	}

	byID := make(map[string]OMLXEmbeddingCapability, len(env.Data.Models))
	for _, m := range env.Data.Models {
		byID[m.ModelID] = m
	}

	jina := byID["jina-embeddings-v5-omni"]
	if !jina.Multimodal || !slices.Equal(jina.Modalities, []string{"text", "image", "audio"}) || jina.Dimensions != 1024 {
		t.Fatalf("jina v5 omni mismatch: %+v", jina)
	}
	gemma2 := byID["embeddinggemma-2-300m"]
	if !gemma2.Multimodal || !slices.Equal(gemma2.Modalities, []string{"text", "image"}) || gemma2.Dimensions != 768 {
		t.Fatalf("embeddinggemma 2 mismatch: %+v", gemma2)
	}
	textOnly := byID["custom-text-embed-v1"]
	if textOnly.Multimodal || !slices.Equal(textOnly.Modalities, []string{"text"}) || textOnly.Dimensions != 384 {
		t.Fatalf("unknown text-only embed fallback mismatch: %+v", textOnly)
	}

	// Non-mac graceful degradation.
	linuxHandler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		StandaloneBackend: backend,
		HostPlatform:      "windows",
		HostArch:          "amd64",
	})
	recWin := httptest.NewRecorder()
	linuxHandler.ServeHTTP(recWin, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/embedding-capabilities", nil))
	if recWin.Code != http.StatusOK || !strings.Contains(recWin.Body.String(), `"unsupported_platform"`) {
		t.Fatalf("windows embedding-capabilities: got %d %s", recWin.Code, recWin.Body.String())
	}
}
