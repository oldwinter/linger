package unifiedgateway

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

type slowGatewayUpstream struct {
	server         *httptest.Server
	activeRequests atomic.Int64
	totalRequests  atomic.Int64
	cancelledCh    chan time.Time
}

func newSlowGatewayUpstream(t *testing.T) *slowGatewayUpstream {
	t.Helper()
	u := &slowGatewayUpstream{
		cancelledCh: make(chan time.Time, 8),
	}
	u.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bodyBytes, _ := io.ReadAll(r.Body)
		bodyText := string(bodyBytes)

		u.activeRequests.Add(1)
		u.totalRequests.Add(1)
		defer func() {
			u.activeRequests.Add(-1)
		}()

		if strings.HasSuffix(r.URL.Path, "/embeddings") {
			if strings.Contains(bodyText, "healthy-embed") {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"object":"list","model":"embed-1","data":[{"object":"embedding","index":0,"embedding":[0.25,0.75]}],"usage":{"prompt_tokens":3,"total_tokens":3}}`)
				return
			}
			<-r.Context().Done()
			select {
			case u.cancelledCh <- time.Now():
			default:
			}
			return
		}

		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)

		if strings.Contains(bodyText, "healthy-check") {
			_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-ok\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"qwen-local\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"recovered-ok\"},\"finish_reason\":null}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-ok\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"qwen-local\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":2,\"total_tokens\":6}}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			if flusher != nil {
				flusher.Flush()
			}
			return
		}

		_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-slow\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"qwen-local\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"partial-1\"},\"finish_reason\":null}]}\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		<-r.Context().Done()
		select {
		case u.cancelledCh <- time.Now():
		default:
		}
	}))
	t.Cleanup(u.server.Close)
	return u
}

func waitUntilZero(t *testing.T, timeout time.Duration, check func() bool, label string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if check() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", label)
}

func readFirstGatewaySSEChunk(t *testing.T, body io.Reader) string {
	t.Helper()
	reader := bufio.NewReader(body)
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read first gateway SSE line: %v", err)
		}
		if strings.HasPrefix(line, "data:") {
			return strings.TrimSpace(line)
		}
	}
}

func TestUnifiedGatewayStreamingAbortPropagation(t *testing.T) {
	cases := []struct {
		name           string
		path           string
		slowBody       string
		healthyBody    string
		expectedMarker string
	}{
		{
			name:           "openai_chat",
			path:           "/v1/chat/completions",
			slowBody:       `{"model":"qwen-local","stream":true,"messages":[{"role":"user","content":"slow-chat"}]}`,
			healthyBody:    `{"model":"qwen-local","stream":true,"messages":[{"role":"user","content":"healthy-check"}]}`,
			expectedMarker: "recovered-ok",
		},
		{
			name:           "openai_responses",
			path:           "/v1/responses",
			slowBody:       `{"model":"qwen-local","stream":true,"input":"slow-responses"}`,
			healthyBody:    `{"model":"qwen-local","stream":true,"input":"healthy-check"}`,
			expectedMarker: "recovered-ok",
		},
		{
			name:           "anthropic_messages",
			path:           "/v1/messages",
			slowBody:       `{"model":"qwen-local","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"slow-anthropic"}]}`,
			healthyBody:    `{"model":"qwen-local","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"healthy-check"}]}`,
			expectedMarker: "recovered-ok",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			up := newSlowGatewayUpstream(t)
			cat := &fakeCatalog{
				models: []ModelInfo{{
					ID:             "qwen-local",
					Name:           "Qwen Local",
					Kind:           ModelKindLLM,
					Capabilities:   []string{CapabilityChat},
					PiModel:        "localmodels-lib/qwen-local",
					State:          "loaded",
					BaseURL:        up.server.URL,
					ServedModel:    "qwen-local",
					Installed:      true,
					MaxConcurrency: 1,
				}},
			}
			port := freeLoopbackPort(t)
			svc, err := NewService(Options{
				StateDirectory: t.TempDir(),
				Catalog:        cat,
				HTTPClient:     up.server.Client(),
			})
			if err != nil {
				t.Fatalf("NewService: %v", err)
			}
			defer svc.Close(context.Background())

			if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
				t.Fatalf("UpdateConfig: %v", err)
			}
			if _, err := svc.Start(); err != nil {
				t.Fatalf("Start: %v", err)
			}
			apiKey, _ := svc.SecretAPIKey()
			baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
			client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}

			ctx, cancel := context.WithCancel(t.Context())
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+tc.path, strings.NewReader(tc.slowBody))
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", "application/json")

			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("POST %s: %v", tc.path, err)
			}
			defer func() { _ = resp.Body.Close() }()
			if resp.StatusCode != http.StatusOK {
				raw, _ := io.ReadAll(resp.Body)
				t.Fatalf("status=%d body=%s", resp.StatusCode, string(raw))
			}

			_ = readFirstGatewaySSEChunk(t, resp.Body)
			if got := up.activeRequests.Load(); got != 1 {
				t.Fatalf("expected 1 active upstream request, got %d", got)
			}

			cancelAt := time.Now()
			cancel()

			var cancelledAt time.Time
			select {
			case cancelledAt = <-up.cancelledCh:
			case <-time.After(2 * time.Second):
				t.Fatalf("%s: upstream r.Context().Done() did not fire after client cancel", tc.name)
			}
			latency := cancelledAt.Sub(cancelAt)
			t.Logf("UnifiedGateway %s cancel -> upstream ctx.Done() latency: %v", tc.name, latency)
			if latency >= 200*time.Millisecond {
				t.Fatalf("%s: expected upstream cancel latency < 200ms, got %v", tc.name, latency)
			}
			if got := up.totalRequests.Load(); got != 1 {
				t.Fatalf("%s: expected zero retries (1 upstream hit), got %d", tc.name, got)
			}

			waitUntilZero(t, 500*time.Millisecond, func() bool {
				return up.activeRequests.Load() == 0 && svc.ActiveRequestCount() == 0 && cat.activeLeases.Load() == 0
			}, "active requests and leases to drain to 0")

			metrics := svc.Metrics()
			foundCancelled := false
			for _, rec := range metrics.Recent {
				if rec.Status == 499 && rec.State == "cancelled" {
					foundCancelled = true
					break
				}
			}
			if !foundCancelled {
				t.Fatalf("%s: expected 499/cancelled metric record, got %+v", tc.name, metrics.Recent)
			}

			// Next healthy streaming request must succeed cleanly with MaxConcurrency==1.
			okReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, baseURL+tc.path, strings.NewReader(tc.healthyBody))
			okReq.Header.Set("Authorization", "Bearer "+apiKey)
			okReq.Header.Set("Content-Type", "application/json")
			okResp, err := client.Do(okReq)
			if err != nil {
				t.Fatalf("%s: subsequent healthy request: %v", tc.name, err)
			}
			defer func() { _ = okResp.Body.Close() }()
			raw, err := io.ReadAll(okResp.Body)
			if err != nil {
				t.Fatalf("%s: read healthy response: %v", tc.name, err)
			}
			if okResp.StatusCode != http.StatusOK || !strings.Contains(string(raw), tc.expectedMarker) {
				t.Fatalf("%s: unexpected healthy response status=%d body=%s", tc.name, okResp.StatusCode, string(raw))
			}
		})
	}
}

func TestUnifiedGatewayEmbeddingsAndTTSAbortPropagation(t *testing.T) {
	t.Run("embeddings", func(t *testing.T) {
		up := newSlowGatewayUpstream(t)
		cat := &fakeCatalog{
			models: []ModelInfo{{
				ID:             "embed-1",
				Name:           "Embed Local",
				Kind:           ModelKindEmbedding,
				Capabilities:   []string{CapabilityEmbedding},
				PiModel:        "localmodels-lib/embed-1",
				State:          "loaded",
				BaseURL:        up.server.URL,
				ServedModel:    "embed-1",
				Installed:      true,
				MaxConcurrency: 1,
			}},
		}
		port := freeLoopbackPort(t)
		svc, err := NewService(Options{
			StateDirectory: t.TempDir(),
			Catalog:        cat,
			HTTPClient:     up.server.Client(),
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer svc.Close(context.Background())

		if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
			t.Fatalf("UpdateConfig: %v", err)
		}
		if _, err := svc.Start(); err != nil {
			t.Fatalf("Start: %v", err)
		}
		apiKey, _ := svc.SecretAPIKey()
		baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
		client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}

		ctx, cancel := context.WithCancel(t.Context())
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/v1/embeddings", strings.NewReader(`{"model":"embed-1","input":["slow-item-1","slow-item-2"]}`))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")

		errCh := make(chan error, 1)
		go func() {
			resp, doErr := client.Do(req)
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			errCh <- doErr
		}()

		waitUntilZero(t, time.Second, func() bool {
			return up.activeRequests.Load() == 1
		}, "upstream embeddings request to become active")

		cancelAt := time.Now()
		cancel()

		var cancelledAt time.Time
		select {
		case cancelledAt = <-up.cancelledCh:
		case <-time.After(2 * time.Second):
			t.Fatal("upstream embeddings r.Context().Done() did not fire")
		}
		latency := cancelledAt.Sub(cancelAt)
		t.Logf("UnifiedGateway /v1/embeddings cancel -> upstream ctx.Done() latency: %v", latency)
		if latency >= 200*time.Millisecond {
			t.Fatalf("expected embeddings cancel latency < 200ms, got %v", latency)
		}
		if doErr := <-errCh; doErr == nil {
			t.Fatal("expected cancelled embeddings request error")
		}

		waitUntilZero(t, 500*time.Millisecond, func() bool {
			return up.activeRequests.Load() == 0 && svc.ActiveRequestCount() == 0 && cat.activeLeases.Load() == 0
		}, "embeddings active count and lease drain")

		// Subsequent healthy embeddings request succeeds.
		okReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, baseURL+"/v1/embeddings", strings.NewReader(`{"model":"embed-1","input":["healthy-embed"]}`))
		okReq.Header.Set("Authorization", "Bearer "+apiKey)
		okReq.Header.Set("Content-Type", "application/json")
		okResp, err := client.Do(okReq)
		if err != nil {
			t.Fatalf("healthy embeddings: %v", err)
		}
		defer func() { _ = okResp.Body.Close() }()
		if okResp.StatusCode != http.StatusOK {
			raw, _ := io.ReadAll(okResp.Body)
			t.Fatalf("healthy embeddings status=%d body=%s", okResp.StatusCode, string(raw))
		}
	})

	t.Run("audio_speech_stream", func(t *testing.T) {
		ttsCancelCh := make(chan time.Time, 4)
		var activeTTS atomic.Int64
		ttsProv := &fakeTTSProvider{
			models: []ModelInfo{{
				ID:             "kokoro-local",
				Name:           "Kokoro Local",
				Kind:           ModelKindAudioSpeech,
				Capabilities:   []string{CapabilityAudioSpeech},
				State:          "loaded",
				Installed:      true,
				Voices:         []string{"alloy"},
				DefaultVoice:   "alloy",
				MaxConcurrency: 1,
			}},
			streamFn: func(ctx context.Context, req TTSSynthesizeInput, onChunk func(TTSStreamChunkMeta, []byte) error) (uint64, error) {
				activeTTS.Add(1)
				defer activeTTS.Add(-1)
				meta := TTSStreamChunkMeta{SampleRate: 24000, Model: req.ModelID, Voice: req.Voice}
				if strings.Contains(req.Input, "healthy-tts") {
					chunk := []byte("pcm-recovered-ok")
					if err := onChunk(meta, chunk); err != nil {
						return 0, err
					}
					return uint64(len(chunk)), nil
				}
				first := []byte("pcm-chunk-0123456789")
				if err := onChunk(meta, first); err != nil {
					return 0, err
				}
				<-ctx.Done()
				select {
				case ttsCancelCh <- time.Now():
				default:
				}
				return uint64(len(first)), ctx.Err()
			},
		}

		port := freeLoopbackPort(t)
		svc, err := NewService(Options{
			StateDirectory: t.TempDir(),
			TTS:            ttsProv,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer svc.Close(context.Background())

		if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
			t.Fatalf("UpdateConfig: %v", err)
		}
		if _, err := svc.Start(); err != nil {
			t.Fatalf("Start: %v", err)
		}
		apiKey, _ := svc.SecretAPIKey()
		baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
		client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}

		ctx, cancel := context.WithCancel(t.Context())
		bodyBytes, _ := json.Marshal(map[string]any{
			"model":           "kokoro-local",
			"input":           "slow-tts-stream",
			"voice":           "alloy",
			"response_format": "pcm",
			"stream":          true,
		})
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/v1/audio/speech", strings.NewReader(string(bodyBytes)))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")

		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("POST /v1/audio/speech: %v", err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			raw, _ := io.ReadAll(resp.Body)
			t.Fatalf("status=%d body=%s", resp.StatusCode, string(raw))
		}

		firstBuf := make([]byte, 8)
		if _, err := io.ReadFull(resp.Body, firstBuf); err != nil {
			t.Fatalf("read first PCM chunk: %v", err)
		}

		cancelAt := time.Now()
		cancel()

		var cancelledAt time.Time
		select {
		case cancelledAt = <-ttsCancelCh:
		case <-time.After(2 * time.Second):
			t.Fatal("TTS provider ctx.Done() did not fire after client cancel")
		}
		latency := cancelledAt.Sub(cancelAt)
		t.Logf("UnifiedGateway /v1/audio/speech stream cancel -> TTS ctx.Done() latency: %v", latency)
		if latency >= 200*time.Millisecond {
			t.Fatalf("expected TTS cancel latency < 200ms, got %v", latency)
		}

		waitUntilZero(t, 500*time.Millisecond, func() bool {
			return activeTTS.Load() == 0 && svc.ActiveRequestCount() == 0
		}, "TTS active request drain")

		// Subsequent healthy TTS stream succeeds.
		okBody, _ := json.Marshal(map[string]any{
			"model":           "kokoro-local",
			"input":           "healthy-tts",
			"voice":           "alloy",
			"response_format": "pcm",
			"stream":          true,
		})
		okReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, baseURL+"/v1/audio/speech", strings.NewReader(string(okBody)))
		okReq.Header.Set("Authorization", "Bearer "+apiKey)
		okReq.Header.Set("Content-Type", "application/json")
		okResp, err := client.Do(okReq)
		if err != nil {
			t.Fatalf("healthy TTS: %v", err)
		}
		defer func() { _ = okResp.Body.Close() }()
		raw, err := io.ReadAll(okResp.Body)
		if err != nil {
			t.Fatalf("read healthy TTS: %v", err)
		}
		if okResp.StatusCode != http.StatusOK || string(raw) != "pcm-recovered-ok" {
			t.Fatalf("unexpected healthy TTS response status=%d body=%q", okResp.StatusCode, string(raw))
		}
	})
}

type blockingSSEReader struct {
	enteredCh  chan struct{}
	enterOnce  sync.Once
	closedCh   chan struct{}
	closeOnce  sync.Once
	closeCount atomic.Int32
}

func (b *blockingSSEReader) Read(_ []byte) (int, error) {
	b.enterOnce.Do(func() {
		if b.enteredCh != nil {
			close(b.enteredCh)
		}
	})
	<-b.closedCh
	return 0, io.EOF
}

func (b *blockingSSEReader) Close() error {
	b.closeOnce.Do(func() {
		b.closeCount.Add(1)
		close(b.closedCh)
	})
	return nil
}

func TestCancelClosingReadCloserUnblocksBlockedSSERead(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	rawBody := &blockingSSEReader{
		enteredCh: make(chan struct{}),
		closedCh:  make(chan struct{}),
	}
	body := newCancelClosingReadCloser(ctx, rawBody)
	defer func() { _ = body.Close() }()

	errCh := make(chan error, 1)
	go func() {
		errCh <- readOpenAISSE(ctx, body, func([]byte) error { return nil })
	}()

	select {
	case <-rawBody.enteredCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for readOpenAISSE to enter blocked Read")
	}

	cancelAt := time.Now()
	cancel()

	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("readOpenAISSE err=%v, want context.Canceled (not premature EOF)", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("readOpenAISSE did not unblock when ctx was cancelled")
	}
	latency := time.Since(cancelAt)
	t.Logf("newCancelClosingReadCloser + readOpenAISSE unblock latency: %v", latency)
	if latency >= 100*time.Millisecond {
		t.Fatalf("expected unblock latency < 100ms, got %v", latency)
	}
	if got := rawBody.closeCount.Load(); got != 1 {
		t.Fatalf("expected rawBody.Close() called once, got %d", got)
	}
}

type failingReadCloser struct {
	err error
}

func (f *failingReadCloser) Read(_ []byte) (int, error) {
	return 0, f.err
}

func (f *failingReadCloser) Close() error {
	return nil
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func TestUnifiedGatewayIndependentUpstreamTimeoutAndCancelNotMisclassifiedAs499(t *testing.T) {
	endpoints := []struct {
		name          string
		path          string
		nonStreamBody string
		streamBody    string
		streamErrHint string
	}{
		{
			name:          "openai_chat",
			path:          "/v1/chat/completions",
			nonStreamBody: `{"model":"qwen-local","stream":false,"messages":[{"role":"user","content":"hi"}]}`,
			streamBody:    `{"model":"qwen-local","stream":true,"messages":[{"role":"user","content":"hi"}]}`,
			streamErrHint: "error",
		},
		{
			name:          "openai_responses",
			path:          "/v1/responses",
			nonStreamBody: `{"model":"qwen-local","stream":false,"input":"hi"}`,
			streamBody:    `{"model":"qwen-local","stream":true,"input":"hi"}`,
			streamErrHint: "response.failed",
		},
		{
			name:          "anthropic_messages",
			path:          "/v1/messages",
			nonStreamBody: `{"model":"qwen-local","stream":false,"max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`,
			streamBody:    `{"model":"qwen-local","stream":true,"max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`,
			streamErrHint: "event: error",
		},
	}

	scenarios := []struct {
		name            string
		transport       roundTripFunc
		wantHTTPStatus  int
		wantMetricState string
	}{
		{
			name: "header_timeout_deadline_exceeded",
			transport: func(_ *http.Request) (*http.Response, error) {
				return nil, context.DeadlineExceeded
			},
			wantHTTPStatus:  http.StatusGatewayTimeout,
			wantMetricState: "failed",
		},
		{
			name: "header_independent_upstream_cancel",
			transport: func(_ *http.Request) (*http.Response, error) {
				return nil, context.Canceled
			},
			wantHTTPStatus:  http.StatusBadGateway,
			wantMetricState: "failed",
		},
		{
			name: "body_read_independent_upstream_cancel",
			transport: func(_ *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       &failingReadCloser{err: context.Canceled},
				}, nil
			},
			wantHTTPStatus:  http.StatusBadGateway,
			wantMetricState: "failed",
		},
		{
			name: "body_read_upstream_deadline_exceeded",
			transport: func(_ *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       &failingReadCloser{err: context.DeadlineExceeded},
				}, nil
			},
			wantHTTPStatus:  http.StatusGatewayTimeout,
			wantMetricState: "failed",
		},
	}

	for _, ep := range endpoints {
		for _, sc := range scenarios {
			t.Run(ep.name+"/"+sc.name+"/non_stream", func(t *testing.T) {
				cat := &fakeCatalog{
					models: []ModelInfo{{
						ID:             "qwen-local",
						Name:           "Qwen Local",
						Kind:           ModelKindLLM,
						Capabilities:   []string{CapabilityChat},
						PiModel:        "localmodels-lib/qwen-local",
						State:          "loaded",
						BaseURL:        "http://127.0.0.1:18080",
						ServedModel:    "qwen-local",
						Installed:      true,
						MaxConcurrency: 1,
					}},
				}
				port := freeLoopbackPort(t)
				svc, err := NewService(Options{
					StateDirectory: t.TempDir(),
					Catalog:        cat,
					HTTPClient:     &http.Client{Transport: sc.transport},
				})
				if err != nil {
					t.Fatalf("NewService: %v", err)
				}
				defer svc.Close(context.Background())
				if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
					t.Fatalf("UpdateConfig: %v", err)
				}
				if _, err := svc.Start(); err != nil {
					t.Fatalf("Start: %v", err)
				}
				apiKey, _ := svc.SecretAPIKey()
				req, err := http.NewRequestWithContext(
					t.Context(),
					http.MethodPost,
					fmt.Sprintf("http://127.0.0.1:%d%s", port, ep.path),
					strings.NewReader(ep.nonStreamBody),
				)
				if err != nil {
					t.Fatalf("new request: %v", err)
				}
				req.Header.Set("Authorization", "Bearer "+apiKey)
				req.Header.Set("Content-Type", "application/json")

				client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
				resp, err := client.Do(req)
				if err != nil {
					t.Fatalf("POST %s: %v", ep.path, err)
				}
				defer func() { _ = resp.Body.Close() }()
				raw, err := io.ReadAll(resp.Body)
				if err != nil {
					t.Fatalf("read body: %v", err)
				}
				if resp.StatusCode != sc.wantHTTPStatus {
					t.Fatalf("status=%d body=%q, want %d (must never be 499 or empty 200)", resp.StatusCode, string(raw), sc.wantHTTPStatus)
				}
				if len(strings.TrimSpace(string(raw))) == 0 {
					t.Fatalf("expected non-empty error body for status %d", resp.StatusCode)
				}
				metrics := svc.Metrics()
				if len(metrics.Recent) == 0 {
					t.Fatalf("expected recorded metric")
				}
				rec := metrics.Recent[len(metrics.Recent)-1]
				if rec.Status != sc.wantHTTPStatus || rec.State != sc.wantMetricState {
					t.Fatalf("metric = %+v, want status=%d state=%q (not 499/cancelled)", rec, sc.wantHTTPStatus, sc.wantMetricState)
				}
			})
		}

		t.Run(ep.name+"/stream_body_independent_upstream_cancel", func(t *testing.T) {
			cat := &fakeCatalog{
				models: []ModelInfo{{
					ID:             "qwen-local",
					Name:           "Qwen Local",
					Kind:           ModelKindLLM,
					Capabilities:   []string{CapabilityChat},
					PiModel:        "localmodels-lib/qwen-local",
					State:          "loaded",
					BaseURL:        "http://127.0.0.1:18080",
					ServedModel:    "qwen-local",
					Installed:      true,
					MaxConcurrency: 1,
				}},
			}
			port := freeLoopbackPort(t)
			svc, err := NewService(Options{
				StateDirectory: t.TempDir(),
				Catalog:        cat,
				HTTPClient: &http.Client{Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
						Body:       &failingReadCloser{err: context.Canceled},
					}, nil
				})},
			})
			if err != nil {
				t.Fatalf("NewService: %v", err)
			}
			defer svc.Close(context.Background())
			if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
				t.Fatalf("UpdateConfig: %v", err)
			}
			if _, err := svc.Start(); err != nil {
				t.Fatalf("Start: %v", err)
			}
			apiKey, _ := svc.SecretAPIKey()
			req, _ := http.NewRequestWithContext(
				t.Context(),
				http.MethodPost,
				fmt.Sprintf("http://127.0.0.1:%d%s", port, ep.path),
				strings.NewReader(ep.streamBody),
			)
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", "application/json")

			client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("POST %s stream: %v", ep.path, err)
			}
			defer func() { _ = resp.Body.Close() }()
			raw, err := io.ReadAll(resp.Body)
			if err != nil {
				t.Fatalf("read stream body: %v", err)
			}
			if !strings.Contains(string(raw), ep.streamErrHint) {
				t.Fatalf("expected SSE error containing %q when upstream cancels independently, got %q", ep.streamErrHint, string(raw))
			}
			metrics := svc.Metrics()
			if len(metrics.Recent) == 0 {
				t.Fatalf("expected recorded metric")
			}
			rec := metrics.Recent[len(metrics.Recent)-1]
			if rec.Status != http.StatusBadGateway || rec.State != "failed" {
				t.Fatalf("metric = %+v, want status=502 state=failed (not 499/cancelled)", rec)
			}
		})
	}
}

func TestUnifiedGatewayEnsureLoadedIndependentCancelAndTimeout(t *testing.T) {
	endpoints := []struct {
		name          string
		path          string
		nonStreamBody string
		streamBody    string
	}{
		{
			name:          "openai_chat",
			path:          "/v1/chat/completions",
			nonStreamBody: `{"model":"qwen-cold","stream":false,"messages":[{"role":"user","content":"hi"}]}`,
			streamBody:    `{"model":"qwen-cold","stream":true,"messages":[{"role":"user","content":"hi"}]}`,
		},
		{
			name:          "openai_responses",
			path:          "/v1/responses",
			nonStreamBody: `{"model":"qwen-cold","stream":false,"input":"hi"}`,
			streamBody:    `{"model":"qwen-cold","stream":true,"input":"hi"}`,
		},
		{
			name:          "anthropic_messages",
			path:          "/v1/messages",
			nonStreamBody: `{"model":"qwen-cold","stream":false,"max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`,
			streamBody:    `{"model":"qwen-cold","stream":true,"max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`,
		},
	}

	scenarios := []struct {
		name           string
		loadErr        error
		wantHTTPStatus int
		secretNeedle   string
	}{
		{
			name:           "independent_ensure_loaded_deadline_exceeded",
			loadErr:        fmt.Errorf("internal /var/secret/socket timeout: %w", context.DeadlineExceeded),
			wantHTTPStatus: http.StatusGatewayTimeout,
			secretNeedle:   "/var/secret/socket",
		},
		{
			name:           "independent_ensure_loaded_canceled",
			loadErr:        fmt.Errorf("internal /var/secret/loader aborted: %w", context.Canceled),
			wantHTTPStatus: http.StatusServiceUnavailable,
			secretNeedle:   "/var/secret/loader",
		},
	}

	for _, ep := range endpoints {
		for _, sc := range scenarios {
			t.Run(ep.name+"/"+sc.name, func(t *testing.T) {
				cat := &fakeCatalog{
					models: []ModelInfo{{
						ID:             "qwen-cold",
						Name:           "Qwen Cold",
						Kind:           ModelKindLLM,
						Capabilities:   []string{CapabilityChat},
						PiModel:        "localmodels-lib/qwen-cold",
						State:          "unloaded",
						BaseURL:        "http://127.0.0.1:18080",
						ServedModel:    "qwen-cold",
						Installed:      true,
						MaxConcurrency: 1,
					}},
					loadErr: sc.loadErr,
				}
				port := freeLoopbackPort(t)
				svc, err := NewService(Options{
					StateDirectory: t.TempDir(),
					Catalog:        cat,
				})
				if err != nil {
					t.Fatalf("NewService: %v", err)
				}
				defer svc.Close(context.Background())
				if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
					t.Fatalf("UpdateConfig: %v", err)
				}
				if _, err := svc.Start(); err != nil {
					t.Fatalf("Start: %v", err)
				}
				apiKey, _ := svc.SecretAPIKey()
				client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}

				for _, mode := range []struct {
					label string
					body  string
				}{
					{label: "non_stream", body: ep.nonStreamBody},
					{label: "stream", body: ep.streamBody},
				} {
					req, err := http.NewRequestWithContext(
						t.Context(),
						http.MethodPost,
						fmt.Sprintf("http://127.0.0.1:%d%s", port, ep.path),
						strings.NewReader(mode.body),
					)
					if err != nil {
						t.Fatalf("new request (%s): %v", mode.label, err)
					}
					req.Header.Set("Authorization", "Bearer "+apiKey)
					req.Header.Set("Content-Type", "application/json")

					resp, err := client.Do(req)
					if err != nil {
						t.Fatalf("POST %s (%s): %v", ep.path, mode.label, err)
					}
					raw, readErr := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					if readErr != nil {
						t.Fatalf("read body (%s): %v", mode.label, readErr)
					}
					if resp.StatusCode != sc.wantHTTPStatus {
						t.Fatalf("%s (%s): status=%d body=%q, want %d (must never be 500 or 499)", ep.name, mode.label, resp.StatusCode, string(raw), sc.wantHTTPStatus)
					}
					if strings.Contains(string(raw), sc.secretNeedle) {
						t.Fatalf("%s (%s): leaked internal error detail %q in body %q", ep.name, mode.label, sc.secretNeedle, string(raw))
					}
					metrics := svc.Metrics()
					if len(metrics.Recent) == 0 {
						t.Fatalf("%s (%s): expected recorded metric", ep.name, mode.label)
					}
					rec := metrics.Recent[len(metrics.Recent)-1]
					if rec.Status != sc.wantHTTPStatus || rec.State != "failed" {
						t.Fatalf("%s (%s): metric=%+v, want status=%d state=failed", ep.name, mode.label, rec, sc.wantHTTPStatus)
					}
				}
			})
		}
	}
}

func extractOMLXAbortRequestID(path string) (string, bool) {
	const prefix = "/admin/api/models/"
	const marker = "/requests/"
	const suffix = "/abort"
	if !strings.HasPrefix(path, prefix) || !strings.HasSuffix(path, suffix) {
		return "", false
	}
	idx := strings.Index(path, marker)
	if idx < 0 {
		return "", false
	}
	reqID := path[idx+len(marker) : len(path)-len(suffix)]
	if reqID == "" || strings.Contains(reqID, "/") {
		return "", false
	}
	return reqID, true
}

func TestUnifiedGatewayOMLXCancelAbortZeroDropsUnderStress(t *testing.T) {
	t.Run("direct_cancel_closing_race", func(t *testing.T) {
		var (
			mu          sync.Mutex
			abortCounts = make(map[string]int)
			totalAborts atomic.Int64
		)
		abortCh := make(chan string, 512)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost {
				if reqID, ok := extractOMLXAbortRequestID(r.URL.Path); ok {
					mu.Lock()
					abortCounts[reqID]++
					mu.Unlock()
					totalAborts.Add(1)
					abortCh <- reqID
					w.WriteHeader(http.StatusOK)
					return
				}
			}
			http.NotFound(w, r)
		}))
		defer srv.Close()

		model := ModelInfo{
			ID:          "qwen35-local",
			ServedModel: "qwen35-local",
			Engine:      localmodels.EngineOMLX,
			BaseURL:     srv.URL + "/v1",
			APIKey:      "omlx-test-key",
		}

		// Verify idempotence: normal completion never aborts even if Disarm is called
		// again after ctx cancellation.
		normalCtx, cancelNormal := context.WithCancel(t.Context())
		normalResp := &http.Response{Header: http.Header{}}
		normalResp.Header.Set(localmodels.OMLXRequestIDHeader, "req-normal-0")
		normalGuard := newOMLXStreamAbort(normalCtx, srv.Client(), model, normalResp)
		normalGuard.MarkCompleted()
		normalGuard.Disarm()
		cancelNormal()
		normalGuard.Disarm()

		// Also verify armOMLXStreamAbort wrapper idempotence on normal completion.
		wrapCtx, cancelWrap := context.WithCancel(t.Context())
		wrapResp := &http.Response{Header: http.Header{}}
		wrapResp.Header.Set(localmodels.OMLXRequestIDHeader, "req-normal-wrap")
		stopWrap := armOMLXStreamAbort(wrapCtx, srv.Client(), model, wrapResp)
		stopWrap()
		cancelWrap()
		stopWrap()

		const iterations = 200
		for i := range iterations {
			reqID := fmt.Sprintf("req-direct-%03d", i)
			ctx, cancel := context.WithCancel(t.Context())
			rawBody := &blockingSSEReader{
				enteredCh: make(chan struct{}),
				closedCh:  make(chan struct{}),
			}
			closingBody := newCancelClosingReadCloser(ctx, rawBody)
			resp := &http.Response{Header: http.Header{}}
			resp.Header.Set(localmodels.OMLXRequestIDHeader, reqID)
			guard := newOMLXStreamAbort(ctx, srv.Client(), model, resp)

			doneCh := make(chan struct{})
			go func() {
				defer close(doneCh)
				defer guard.Disarm()
				buf := make([]byte, 32)
				_, _ = closingBody.Read(buf)
				_ = closingBody.Close()
			}()

			<-rawBody.enteredCh
			cancel()
			<-doneCh
			// Repeated Disarm must remain idempotent.
			guard.Disarm()

			select {
			case gotID := <-abortCh:
				if gotID != reqID {
					t.Fatalf("iter %d: abort reqID = %q, want %q", i, gotID, reqID)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("iter %d: dropped oMLX /abort POST for %s", i, reqID)
			}
		}

		time.Sleep(30 * time.Millisecond)
		mu.Lock()
		defer mu.Unlock()
		if got := totalAborts.Load(); got != iterations {
			t.Fatalf("total oMLX /abort POSTs = %d, want %d (dropped or duplicated aborts)", got, iterations)
		}
		for i := range iterations {
			reqID := fmt.Sprintf("req-direct-%03d", i)
			if c := abortCounts[reqID]; c != 1 {
				t.Fatalf("reqID %s abort count = %d, want 1", reqID, c)
			}
		}
		if abortCounts["req-normal-0"] != 0 || abortCounts["req-normal-wrap"] != 0 {
			t.Fatalf("normal completion fired spurious abort: %+v", abortCounts)
		}
	})

	endpoints := []struct {
		name string
		path string
		body string
	}{
		{
			name: "openai_chat",
			path: "/v1/chat/completions",
			body: `{"model":"qwen35-local","stream":true,"messages":[{"role":"user","content":"cancel-stress"}]}`,
		},
		{
			name: "anthropic_messages",
			path: "/v1/messages",
			body: `{"model":"qwen35-local","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"cancel-stress"}]}`,
		},
		{
			name: "openai_responses",
			path: "/v1/responses",
			body: `{"model":"qwen35-local","stream":true,"input":"cancel-stress"}`,
		},
	}

	const iterationsPerTranslator = 60
	for _, ep := range endpoints {
		t.Run(ep.name, func(t *testing.T) {
			var (
				mu          sync.Mutex
				abortCounts = make(map[string]int, iterationsPerTranslator)
				totalAborts atomic.Int64
				seq         atomic.Int64
			)
			abortCh := make(chan string, iterationsPerTranslator*2)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPost {
					if reqID, ok := extractOMLXAbortRequestID(r.URL.Path); ok {
						mu.Lock()
						abortCounts[reqID]++
						mu.Unlock()
						totalAborts.Add(1)
						abortCh <- reqID
						w.WriteHeader(http.StatusOK)
						return
					}
				}
				_, _ = io.Copy(io.Discard, r.Body)
				n := seq.Add(1)
				reqID := fmt.Sprintf("req-%s-%03d", ep.name, n)
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set("Cache-Control", "no-cache")
				w.Header().Set(localmodels.OMLXRequestIDHeader, reqID)
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-stress\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"qwen35-local\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"chunk-1\"},\"finish_reason\":null}]}\n\n")
				if fl, ok := w.(http.Flusher); ok {
					fl.Flush()
				}
				<-r.Context().Done()
			}))
			defer srv.Close()

			cat := &fakeCatalog{
				models: []ModelInfo{{
					ID:             "qwen35-local",
					Name:           "Qwen3.5 Local",
					Kind:           ModelKindLLM,
					Capabilities:   []string{CapabilityChat},
					PiModel:        "localmodels-lib-omlx/qwen35-local",
					State:          "loaded",
					Engine:         localmodels.EngineOMLX,
					BaseURL:        srv.URL + "/v1",
					ServedModel:    "qwen35-local",
					APIKey:         "omlx-stress-key",
					Installed:      true,
					MaxConcurrency: 1,
				}},
			}
			port := freeLoopbackPort(t)
			svc, err := NewService(Options{
				StateDirectory:     t.TempDir(),
				Catalog:            cat,
				HTTPClient:         srv.Client(),
				AirgapEnabled:      func() bool { return false },
				DiscoverLANIPs:     func() []string { return nil },
				LANRefreshInterval: -1,
			})
			if err != nil {
				t.Fatalf("NewService: %v", err)
			}
			defer svc.Close(context.Background())

			if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
				t.Fatalf("UpdateConfig: %v", err)
			}
			if _, err := svc.Start(); err != nil {
				t.Fatalf("Start: %v", err)
			}
			apiKey, _ := svc.SecretAPIKey()
			baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
			client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}

			for i := 1; i <= iterationsPerTranslator; i++ {
				wantReqID := fmt.Sprintf("req-%s-%03d", ep.name, i)
				ctx, cancel := context.WithCancel(t.Context())
				req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+ep.path, strings.NewReader(ep.body))
				if err != nil {
					cancel()
					t.Fatalf("iter %d: new request: %v", i, err)
				}
				req.Header.Set("Authorization", "Bearer "+apiKey)
				req.Header.Set("Content-Type", "application/json")

				resp, err := client.Do(req)
				if err != nil {
					cancel()
					t.Fatalf("iter %d: POST %s: %v", i, ep.path, err)
				}
				if resp.StatusCode != http.StatusOK {
					raw, _ := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					cancel()
					t.Fatalf("iter %d: status=%d body=%s", i, resp.StatusCode, string(raw))
				}

				_ = readFirstGatewaySSEChunk(t, resp.Body)
				cancel()
				_ = resp.Body.Close()

				select {
				case gotID := <-abortCh:
					if gotID != wantReqID {
						t.Fatalf("iter %d: abort reqID = %q, want %q", i, gotID, wantReqID)
					}
				case <-time.After(2 * time.Second):
					t.Fatalf("%s iter %d: dropped oMLX /abort POST for %s", ep.name, i, wantReqID)
				}

				waitUntilZero(t, time.Second, func() bool {
					return svc.ActiveRequestCount() == 0 && cat.activeLeases.Load() == 0
				}, fmt.Sprintf("%s iter %d drain", ep.name, i))
			}

			time.Sleep(30 * time.Millisecond)
			mu.Lock()
			defer mu.Unlock()
			if got := totalAborts.Load(); got != iterationsPerTranslator {
				t.Fatalf("%s: total oMLX /abort POSTs = %d, want %d", ep.name, got, iterationsPerTranslator)
			}
			for i := 1; i <= iterationsPerTranslator; i++ {
				reqID := fmt.Sprintf("req-%s-%03d", ep.name, i)
				if c := abortCounts[reqID]; c != 1 {
					t.Fatalf("%s: reqID %s abort count = %d, want 1", ep.name, reqID, c)
				}
			}
		})
	}
}

func TestUnifiedGatewayOMLXLateHeaderTimeoutRaceFiresAbort(t *testing.T) {
	cases := []struct {
		name      string
		path      string
		body      string
		engine    string
		wantAbort bool
	}{
		{
			name:      "openai_chat_stream_omlx",
			path:      "/v1/chat/completions",
			body:      `{"model":"qwen35-local","stream":true,"messages":[{"role":"user","content":"late-header"}]}`,
			engine:    localmodels.EngineOMLX,
			wantAbort: true,
		},
		{
			name:      "openai_chat_non_stream_omlx",
			path:      "/v1/chat/completions",
			body:      `{"model":"qwen35-local","stream":false,"messages":[{"role":"user","content":"late-header"}]}`,
			engine:    localmodels.EngineOMLX,
			wantAbort: true,
		},
		{
			name:      "anthropic_messages_stream_omlx",
			path:      "/v1/messages",
			body:      `{"model":"qwen35-local","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"late-header"}]}`,
			engine:    localmodels.EngineOMLX,
			wantAbort: true,
		},
		{
			name:      "openai_responses_stream_omlx",
			path:      "/v1/responses",
			body:      `{"model":"qwen35-local","stream":true,"input":"late-header"}`,
			engine:    localmodels.EngineOMLX,
			wantAbort: true,
		},
		{
			name:      "openai_chat_non_omlx_skips_abort",
			path:      "/v1/chat/completions",
			body:      `{"model":"qwen35-local","stream":true,"messages":[{"role":"user","content":"late-header"}]}`,
			engine:    "llama.cpp",
			wantAbort: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reqID := "req-late-" + tc.name
			var abortHits atomic.Int32
			abortURICh := make(chan string, 4)

			upSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/requests/") && strings.HasSuffix(r.URL.Path, "/abort") {
					abortHits.Add(1)
					abortURICh <- r.RequestURI
					w.WriteHeader(http.StatusOK)
					return
				}
				_, _ = io.Copy(io.Discard, r.Body)
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set(localmodels.OMLXRequestIDHeader, reqID)
				w.WriteHeader(http.StatusOK)
				if fl, ok := w.(http.Flusher); ok {
					fl.Flush()
				}
				<-r.Context().Done()
			}))
			defer upSrv.Close()

			baseTransport := upSrv.Client().Transport
			raceClient := &http.Client{
				Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
					if strings.HasSuffix(req.URL.Path, "/chat/completions") {
						// Fetch a real loopback response carrying X-oMLX-Request-ID, then hold
						// returning it until the gateway header-timeout timer has fired and
						// cancelled req.Context() so forwardUpstreamJSONRequestWithTimeout
						// deterministically takes the !wonHeader discard branch.
						detached := req.Clone(context.Background())
						realResp, err := baseTransport.RoundTrip(detached)
						if err != nil {
							return nil, err
						}
						<-req.Context().Done()
						return realResp, nil
					}
					return baseTransport.RoundTrip(req)
				}),
			}

			cat := &fakeCatalog{
				models: []ModelInfo{{
					ID:             "qwen35-local",
					Name:           "Qwen3.5 Local",
					Kind:           ModelKindLLM,
					Capabilities:   []string{CapabilityChat},
					PiModel:        "localmodels-lib-omlx/qwen35-local",
					State:          "loaded",
					Engine:         tc.engine,
					BaseURL:        upSrv.URL + "/v1",
					ServedModel:    "qwen35-local",
					APIKey:         "omlx-late-key",
					Installed:      true,
					MaxConcurrency: 1,
				}},
			}
			port := freeLoopbackPort(t)
			svc, err := NewService(Options{
				StateDirectory:      t.TempDir(),
				Catalog:             cat,
				HTTPClient:          raceClient,
				UpstreamIdleTimeout: 30 * time.Millisecond,
				AirgapEnabled:       func() bool { return false },
				DiscoverLANIPs:      func() []string { return nil },
				LANRefreshInterval:  -1,
			})
			if err != nil {
				t.Fatalf("NewService: %v", err)
			}
			defer svc.Close(context.Background())

			if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
				t.Fatalf("UpdateConfig: %v", err)
			}
			if _, err := svc.Start(); err != nil {
				t.Fatalf("Start: %v", err)
			}
			apiKey, _ := svc.SecretAPIKey()
			req, err := http.NewRequestWithContext(
				t.Context(),
				http.MethodPost,
				fmt.Sprintf("http://127.0.0.1:%d%s", port, tc.path),
				strings.NewReader(tc.body),
			)
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", "application/json")

			client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("POST %s: %v", tc.path, err)
			}
			raw, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if readErr != nil {
				t.Fatalf("read response body: %v", readErr)
			}
			if resp.StatusCode != http.StatusGatewayTimeout {
				t.Fatalf("status=%d body=%q, want 504 Gateway Timeout", resp.StatusCode, string(raw))
			}

			if tc.wantAbort {
				select {
				case gotURI := <-abortURICh:
					wantURI := "/admin/api/models/qwen35-local/requests/" + reqID + "/abort"
					if gotURI != wantURI {
						t.Fatalf("abort URI = %q, want %q", gotURI, wantURI)
					}
				case <-time.After(2 * time.Second):
					t.Fatalf("late response losing header timeout race did not fire oMLX /abort POST")
				}
				time.Sleep(30 * time.Millisecond)
				if got := abortHits.Load(); got != 1 {
					t.Fatalf("abort hits = %d, want exactly 1", got)
				}
			} else {
				time.Sleep(40 * time.Millisecond)
				if got := abortHits.Load(); got != 0 {
					t.Fatalf("non-oMLX late response fired %d abort POSTs, want 0", got)
				}
			}

			waitUntilZero(t, time.Second, func() bool {
				return svc.ActiveRequestCount() == 0 && cat.activeLeases.Load() == 0
			}, "late header race drain")
		})
	}
}

type slowFinalFrameResponseWriter struct {
	http.ResponseWriter
	triggerSubstring string
	delay            time.Duration
	delayed          atomic.Bool
}

func (w *slowFinalFrameResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *slowFinalFrameResponseWriter) Write(p []byte) (int, error) {
	if w.triggerSubstring != "" && strings.Contains(string(p), w.triggerSubstring) && w.delayed.CompareAndSwap(false, true) {
		time.Sleep(w.delay)
	}
	return w.ResponseWriter.Write(p)
}

func (w *slowFinalFrameResponseWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func TestUnifiedGatewayOMLXSlowFinalDownstreamFlushNoSpuriousAbort(t *testing.T) {
	cases := []struct {
		name             string
		path             string
		body             string
		nonStream        bool
		triggerSubstring string
		wantBodyMarker   string
	}{
		{
			name:             "openai_chat_stream",
			path:             "/v1/chat/completions",
			body:             `{"model":"qwen35-local","stream":true,"messages":[{"role":"user","content":"slow-flush"}]}`,
			triggerSubstring: "[DONE]",
			wantBodyMarker:   "data: [DONE]",
		},
		{
			name:             "openai_chat_non_stream",
			path:             "/v1/chat/completions",
			body:             `{"model":"qwen35-local","stream":false,"messages":[{"role":"user","content":"slow-flush"}]}`,
			nonStream:        true,
			triggerSubstring: "slow-flush-ok",
			wantBodyMarker:   "slow-flush-ok",
		},
		{
			name:             "anthropic_messages_stream",
			path:             "/v1/messages",
			body:             `{"model":"qwen35-local","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"slow-flush"}]}`,
			triggerSubstring: "message_stop",
			wantBodyMarker:   "event: message_stop",
		},
		{
			name:             "openai_responses_stream",
			path:             "/v1/responses",
			body:             `{"model":"qwen35-local","stream":true,"input":"slow-flush"}`,
			triggerSubstring: "response.completed",
			wantBodyMarker:   "event: response.completed",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var abortHits atomic.Int32
			upSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/requests/") && strings.HasSuffix(r.URL.Path, "/abort") {
					abortHits.Add(1)
					w.WriteHeader(http.StatusOK)
					return
				}
				_, _ = io.Copy(io.Discard, r.Body)
				w.Header().Set(localmodels.OMLXRequestIDHeader, "req-slow-flush-"+tc.name)
				if tc.nonStream {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusOK)
					_, _ = io.WriteString(w, `{"id":"chatcmpl-ok","object":"chat.completion","created":1700000000,"model":"qwen35-local","choices":[{"index":0,"message":{"role":"assistant","content":"slow-flush-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":3,"total_tokens":7}}`)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set("Cache-Control", "no-cache")
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-ok\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"qwen35-local\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"slow-flush-ok\"},\"finish_reason\":null}]}\n\n")
				_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-ok\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"qwen35-local\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":3,\"total_tokens\":7}}\n\n")
				_, _ = io.WriteString(w, "data: [DONE]\n\n")
				if fl, ok := w.(http.Flusher); ok {
					fl.Flush()
				}
			}))
			defer upSrv.Close()

			cat := &fakeCatalog{
				models: []ModelInfo{{
					ID:             "qwen35-local",
					Name:           "Qwen3.5 Local",
					Kind:           ModelKindLLM,
					Capabilities:   []string{CapabilityChat},
					PiModel:        "localmodels-lib-omlx/qwen35-local",
					State:          "loaded",
					Engine:         localmodels.EngineOMLX,
					BaseURL:        upSrv.URL + "/v1",
					ServedModel:    "qwen35-local",
					APIKey:         "omlx-slow-flush-key",
					Installed:      true,
					MaxConcurrency: 1,
				}},
			}
			svc, err := NewService(Options{
				StateDirectory:      t.TempDir(),
				Catalog:             cat,
				HTTPClient:          upSrv.Client(),
				UpstreamIdleTimeout: 50 * time.Millisecond,
				ClientWriteTimeout:  5 * time.Second,
				AirgapEnabled:       func() bool { return false },
				DiscoverLANIPs:      func() []string { return nil },
				LANRefreshInterval:  -1,
			})
			if err != nil {
				t.Fatalf("NewService: %v", err)
			}
			defer svc.Close(context.Background())

			var slowTriggered atomic.Bool
			frontend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				sw := &slowFinalFrameResponseWriter{
					ResponseWriter:   w,
					triggerSubstring: tc.triggerSubstring,
					delay:            130 * time.Millisecond,
				}
				svc.handler.ServeHTTP(sw, r)
				if sw.delayed.Load() {
					slowTriggered.Store(true)
				}
			}))
			defer frontend.Close()

			frontendPort := frontend.Listener.Addr().(*net.TCPAddr).Port
			if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &frontendPort}); err != nil {
				t.Fatalf("UpdateConfig: %v", err)
			}
			apiKey, _ := svc.SecretAPIKey()

			req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, frontend.URL+tc.path, strings.NewReader(tc.body))
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", "application/json")

			resp, err := frontend.Client().Do(req)
			if err != nil {
				t.Fatalf("POST %s: %v", tc.path, err)
			}
			raw, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if readErr != nil {
				t.Fatalf("read response body: %v", readErr)
			}
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status=%d body=%q, want 200 OK", resp.StatusCode, string(raw))
			}
			if !slowTriggered.Load() {
				t.Fatalf("expected 130ms slow final downstream write delay to trigger for %q", tc.triggerSubstring)
			}
			bodyText := string(raw)
			if !strings.Contains(bodyText, "slow-flush-ok") || !strings.Contains(bodyText, tc.wantBodyMarker) {
				t.Fatalf("unexpected response body %q; want slow-flush-ok and %q", bodyText, tc.wantBodyMarker)
			}

			// Wait beyond another idle timeout window to catch any late spurious abort.
			time.Sleep(70 * time.Millisecond)
			if got := abortHits.Load(); got != 0 {
				t.Fatalf("%s: slow final downstream flush triggered %d spurious oMLX /abort POSTs, want 0", tc.name, got)
			}

			metrics := svc.Metrics()
			if len(metrics.Recent) == 0 {
				t.Fatalf("expected recorded metric")
			}
			rec := metrics.Recent[len(metrics.Recent)-1]
			if rec.Status != http.StatusOK || rec.State != "complete" {
				t.Fatalf("metric = %+v, want status=200 state=complete", rec)
			}
			waitUntilZero(t, time.Second, func() bool {
				return svc.ActiveRequestCount() == 0 && cat.activeLeases.Load() == 0
			}, "slow final flush drain")
		})
	}
}

func TestUnifiedGatewayOMLXWhitespaceRequestIDRejected(t *testing.T) {
	t.Run("direct_launcher_rejects_whitespace_and_malformed_ids", func(t *testing.T) {
		model := ModelInfo{
			ID:          "qwen35-local",
			ServedModel: "qwen35-local",
			Engine:      localmodels.EngineOMLX,
			BaseURL:     "http://127.0.0.1:18080/v1",
			APIKey:      "omlx-test-key",
		}

		validResp := &http.Response{Header: http.Header{}}
		validResp.Header.Set(localmodels.OMLXRequestIDHeader, "req-valid_1:2.3")
		if launcher := newOMLXAbortLauncher(t.Context(), http.DefaultClient, model, validResp); launcher == nil {
			t.Fatal("expected non-nil abort launcher for valid unmodified X-oMLX-Request-ID")
		}

		invalidIDs := []string{
			"",
			"\u00a0req-123",
			"req-123\u00a0",
			"\u00a0req-123\u00a0",
			"\u0085req-123",
			"\u2000req-123",
			"\u3000req-123",
			" req-123",
			"req-123 ",
			"\treq-123",
			"req\u00a0123",
			"req 123",
			".",
			"..",
			"../unload",
			"req/1",
			"req%2f1",
			strings.Repeat("a", 257),
		}
		var unexpectedHTTP atomic.Int32
		noHTTPClient := &http.Client{
			Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
				unexpectedHTTP.Add(1)
				return nil, errors.New("unexpected outbound HTTP request for invalid request ID")
			}),
		}
		for _, badID := range invalidIDs {
			resp := &http.Response{Header: http.Header{}}
			resp.Header.Set(localmodels.OMLXRequestIDHeader, badID)
			if launcher := newOMLXAbortLauncher(t.Context(), noHTTPClient, model, resp); launcher != nil {
				t.Fatalf("newOMLXAbortLauncher accepted invalid X-oMLX-Request-ID %q, want nil", badID)
			}
			if err := localmodels.AbortOMLXRequest(t.Context(), noHTTPClient, model.BaseURL, model.APIKey, model.ServedModel, badID); err == nil {
				t.Fatalf("localmodels.AbortOMLXRequest accepted invalid X-oMLX-Request-ID %q, want error", badID)
			}
		}
		if got := unexpectedHTTP.Load(); got != 0 {
			t.Fatalf("invalid X-oMLX-Request-ID validation made %d outbound HTTP calls, want 0", got)
		}
	})

	endpoints := []struct {
		name string
		path string
		body string
	}{
		{
			name: "openai_chat",
			path: "/v1/chat/completions",
			body: `{"model":"qwen35-local","stream":true,"messages":[{"role":"user","content":"nbsp-check"}]}`,
		},
		{
			name: "anthropic_messages",
			path: "/v1/messages",
			body: `{"model":"qwen35-local","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"nbsp-check"}]}`,
		},
		{
			name: "openai_responses",
			path: "/v1/responses",
			body: `{"model":"qwen35-local","stream":true,"input":"nbsp-check"}`,
		},
	}

	nbspVariants := []struct {
		name  string
		build func(base string) string
	}{
		{
			name:  "leading_nbsp",
			build: func(base string) string { return "\u00a0" + base },
		},
		{
			name:  "trailing_nbsp",
			build: func(base string) string { return base + "\u00a0" },
		},
		{
			name:  "surrounding_nbsp",
			build: func(base string) string { return "\u00a0" + base + "\u00a0" },
		},
	}

	for _, ep := range endpoints {
		for _, variant := range nbspVariants {
			t.Run("late_header_504/"+ep.name+"/"+variant.name, func(t *testing.T) {
				badReqID := variant.build("req-late-" + ep.name)
				var abortHits atomic.Int32
				var observedHeader atomic.Value

				upSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/requests/") && strings.HasSuffix(r.URL.Path, "/abort") {
						abortHits.Add(1)
						w.WriteHeader(http.StatusOK)
						return
					}
					_, _ = io.Copy(io.Discard, r.Body)
					w.Header().Set("Content-Type", "text/event-stream")
					w.Header().Set(localmodels.OMLXRequestIDHeader, badReqID)
					w.WriteHeader(http.StatusOK)
					if fl, ok := w.(http.Flusher); ok {
						fl.Flush()
					}
					<-r.Context().Done()
				}))
				defer upSrv.Close()

				baseTransport := upSrv.Client().Transport
				raceClient := &http.Client{
					Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
						if strings.HasSuffix(req.URL.Path, "/chat/completions") {
							detached := req.Clone(context.Background())
							realResp, err := baseTransport.RoundTrip(detached)
							if err != nil {
								return nil, err
							}
							observedHeader.Store(realResp.Header.Get(localmodels.OMLXRequestIDHeader))
							<-req.Context().Done()
							return realResp, nil
						}
						return baseTransport.RoundTrip(req)
					}),
				}

				cat := &fakeCatalog{
					models: []ModelInfo{{
						ID:             "qwen35-local",
						Name:           "Qwen3.5 Local",
						Kind:           ModelKindLLM,
						Capabilities:   []string{CapabilityChat},
						PiModel:        "localmodels-lib-omlx/qwen35-local",
						State:          "loaded",
						Engine:         localmodels.EngineOMLX,
						BaseURL:        upSrv.URL + "/v1",
						ServedModel:    "qwen35-local",
						APIKey:         "omlx-nbsp-key",
						Installed:      true,
						MaxConcurrency: 1,
					}},
				}
				port := freeLoopbackPort(t)
				svc, err := NewService(Options{
					StateDirectory:      t.TempDir(),
					Catalog:             cat,
					HTTPClient:          raceClient,
					UpstreamIdleTimeout: 30 * time.Millisecond,
					AirgapEnabled:       func() bool { return false },
					DiscoverLANIPs:      func() []string { return nil },
					LANRefreshInterval:  -1,
				})
				if err != nil {
					t.Fatalf("NewService: %v", err)
				}
				defer svc.Close(context.Background())

				if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
					t.Fatalf("UpdateConfig: %v", err)
				}
				if _, err := svc.Start(); err != nil {
					t.Fatalf("Start: %v", err)
				}
				apiKey, _ := svc.SecretAPIKey()
				req, err := http.NewRequestWithContext(
					t.Context(),
					http.MethodPost,
					fmt.Sprintf("http://127.0.0.1:%d%s", port, ep.path),
					strings.NewReader(ep.body),
				)
				if err != nil {
					t.Fatalf("new request: %v", err)
				}
				req.Header.Set("Authorization", "Bearer "+apiKey)
				req.Header.Set("Content-Type", "application/json")

				client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
				resp, err := client.Do(req)
				if err != nil {
					t.Fatalf("POST %s: %v", ep.path, err)
				}
				raw, readErr := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if readErr != nil {
					t.Fatalf("read response body: %v", readErr)
				}
				if resp.StatusCode != http.StatusGatewayTimeout {
					t.Fatalf("status=%d body=%q, want 504 Gateway Timeout", resp.StatusCode, string(raw))
				}
				if got, _ := observedHeader.Load().(string); got != badReqID {
					t.Fatalf("wire header %s = %q, want %q", localmodels.OMLXRequestIDHeader, got, badReqID)
				}

				time.Sleep(40 * time.Millisecond)
				if got := abortHits.Load(); got != 0 {
					t.Fatalf("late-header 504 with %s X-oMLX-Request-ID %q fired %d /abort POSTs, want 0", variant.name, badReqID, got)
				}

				waitUntilZero(t, time.Second, func() bool {
					return svc.ActiveRequestCount() == 0 && cat.activeLeases.Load() == 0
				}, "late header NBSP drain")
			})

			t.Run("stream_cancel/"+ep.name+"/"+variant.name, func(t *testing.T) {
				badReqID := variant.build("req-stream-" + ep.name)
				var abortHits atomic.Int32
				var observedHeader atomic.Value
				cancelledCh := make(chan struct{}, 1)

				upSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/requests/") && strings.HasSuffix(r.URL.Path, "/abort") {
						abortHits.Add(1)
						w.WriteHeader(http.StatusOK)
						return
					}
					_, _ = io.Copy(io.Discard, r.Body)
					w.Header().Set("Content-Type", "text/event-stream")
					w.Header().Set("Cache-Control", "no-cache")
					w.Header().Set(localmodels.OMLXRequestIDHeader, badReqID)
					w.WriteHeader(http.StatusOK)
					_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-nbsp\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"qwen35-local\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"chunk-1\"},\"finish_reason\":null}]}\n\n")
					if fl, ok := w.(http.Flusher); ok {
						fl.Flush()
					}
					<-r.Context().Done()
					select {
					case cancelledCh <- struct{}{}:
					default:
					}
				}))
				defer upSrv.Close()

				baseTransport := upSrv.Client().Transport
				observingClient := &http.Client{
					Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
						resp, err := baseTransport.RoundTrip(req)
						if err == nil && resp != nil && strings.HasSuffix(req.URL.Path, "/chat/completions") {
							observedHeader.Store(resp.Header.Get(localmodels.OMLXRequestIDHeader))
						}
						return resp, err
					}),
				}

				cat := &fakeCatalog{
					models: []ModelInfo{{
						ID:             "qwen35-local",
						Name:           "Qwen3.5 Local",
						Kind:           ModelKindLLM,
						Capabilities:   []string{CapabilityChat},
						PiModel:        "localmodels-lib-omlx/qwen35-local",
						State:          "loaded",
						Engine:         localmodels.EngineOMLX,
						BaseURL:        upSrv.URL + "/v1",
						ServedModel:    "qwen35-local",
						APIKey:         "omlx-nbsp-key",
						Installed:      true,
						MaxConcurrency: 1,
					}},
				}
				port := freeLoopbackPort(t)
				svc, err := NewService(Options{
					StateDirectory:     t.TempDir(),
					Catalog:            cat,
					HTTPClient:         observingClient,
					AirgapEnabled:      func() bool { return false },
					DiscoverLANIPs:     func() []string { return nil },
					LANRefreshInterval: -1,
				})
				if err != nil {
					t.Fatalf("NewService: %v", err)
				}
				defer svc.Close(context.Background())

				if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
					t.Fatalf("UpdateConfig: %v", err)
				}
				if _, err := svc.Start(); err != nil {
					t.Fatalf("Start: %v", err)
				}
				apiKey, _ := svc.SecretAPIKey()
				ctx, cancel := context.WithCancel(t.Context())
				req, err := http.NewRequestWithContext(
					ctx,
					http.MethodPost,
					fmt.Sprintf("http://127.0.0.1:%d%s", port, ep.path),
					strings.NewReader(ep.body),
				)
				if err != nil {
					cancel()
					t.Fatalf("new request: %v", err)
				}
				req.Header.Set("Authorization", "Bearer "+apiKey)
				req.Header.Set("Content-Type", "application/json")

				client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
				resp, err := client.Do(req)
				if err != nil {
					cancel()
					t.Fatalf("POST %s: %v", ep.path, err)
				}
				if resp.StatusCode != http.StatusOK {
					raw, _ := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					cancel()
					t.Fatalf("status=%d body=%q, want 200 OK", resp.StatusCode, string(raw))
				}

				_ = readFirstGatewaySSEChunk(t, resp.Body)
				cancel()
				_ = resp.Body.Close()

				select {
				case <-cancelledCh:
				case <-time.After(2 * time.Second):
					t.Fatalf("upstream did not observe stream cancellation for %s/%s", ep.name, variant.name)
				}

				if got, _ := observedHeader.Load().(string); got != badReqID {
					t.Fatalf("wire header %s = %q, want %q", localmodels.OMLXRequestIDHeader, got, badReqID)
				}

				waitUntilZero(t, time.Second, func() bool {
					return svc.ActiveRequestCount() == 0 && cat.activeLeases.Load() == 0
				}, "stream cancel NBSP drain")

				time.Sleep(40 * time.Millisecond)
				if got := abortHits.Load(); got != 0 {
					t.Fatalf("stream cancel with %s X-oMLX-Request-ID %q fired %d /abort POSTs, want 0", variant.name, badReqID, got)
				}
			})
		}
	}
}
