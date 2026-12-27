package localmodels

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
)

type slowSSEUpstream struct {
	server         *httptest.Server
	activeRequests atomic.Int64
	totalRequests  atomic.Int64
	cancelledCh    chan time.Time
}

func newSlowSSEUpstream(t *testing.T) *slowSSEUpstream {
	t.Helper()
	u := &slowSSEUpstream{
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

		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)

		if strings.Contains(bodyText, "healthy-check") {
			_, _ = io.WriteString(w, "data: {\"id\":\"ok\",\"choices\":[{\"delta\":{\"content\":\"recovered-ok\"}}]}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			if flusher != nil {
				flusher.Flush()
			}
			return
		}

		// Emit one streaming chunk and then hold the stream open until the client cancels.
		_, _ = io.WriteString(w, "data: {\"id\":\"s1\",\"choices\":[{\"delta\":{\"content\":\"chunk-1 {{EMAIL_1}}\"}}]}\n\n")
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

func readFirstSSELine(t *testing.T, body io.Reader) string {
	t.Helper()
	reader := bufio.NewReader(body)
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read first SSE line: %v", err)
		}
		if strings.HasPrefix(line, "data:") {
			return strings.TrimSpace(line)
		}
	}
}

func TestByokPathProxyStreamingCancelPropagatesToUpstream(t *testing.T) {
	up := newSlowSSEUpstream(t)
	proxy, err := startByokPathProxy(
		ByokCredentials{
			Protocol: "openai-chat",
			BaseURL:  up.server.URL,
			Path:     "/v1",
			Endpoint: "/chat/completions",
		},
		up.server.Client().Transport,
	)
	if err != nil {
		t.Fatalf("startByokPathProxy: %v", err)
	}
	defer proxy.Close()

	endpoint := proxy.PiBaseURL("openai-chat") + "/chat/completions"

	ctx, cancel := context.WithCancel(t.Context())
	req, err := http.NewRequestWithContext(
		ctx,
		http.MethodPost,
		endpoint,
		strings.NewReader(`{"model":"local-qwen","stream":true,"messages":[{"role":"user","content":"slow"}]}`),
	)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")

	client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("proxy do: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d, want 200", resp.StatusCode)
	}
	_ = readFirstSSELine(t, resp.Body)
	if got := up.activeRequests.Load(); got != 1 {
		t.Fatalf("expected 1 active upstream request, got %d", got)
	}

	cancelAt := time.Now()
	cancel()

	var cancelledAt time.Time
	select {
	case cancelledAt = <-up.cancelledCh:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream r.Context().Done() did not fire after BYOK proxy client cancel")
	}
	latency := cancelledAt.Sub(cancelAt)
	t.Logf("BYOK proxy streaming cancel -> upstream ctx.Done() latency: %v", latency)
	if latency >= 200*time.Millisecond {
		t.Fatalf("expected upstream cancel latency < 200ms, got %v", latency)
	}
	if got := up.totalRequests.Load(); got != 1 {
		t.Fatalf("expected zero retries on cancelled request, got %d upstream requests", got)
	}

	deadline := time.Now().Add(500 * time.Millisecond)
	for up.activeRequests.Load() != 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := up.activeRequests.Load(); got != 0 {
		t.Fatalf("expected activeRequests==0, got %d", got)
	}

	// Subsequent healthy streaming request must succeed cleanly.
	okReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		endpoint,
		strings.NewReader(`{"model":"local-qwen","stream":true,"messages":[{"role":"user","content":"healthy-check"}]}`),
	)
	okReq.Header.Set("Content-Type", "application/json")
	okResp, err := client.Do(okReq)
	if err != nil {
		t.Fatalf("subsequent healthy request: %v", err)
	}
	defer func() { _ = okResp.Body.Close() }()
	raw, err := io.ReadAll(okResp.Body)
	if err != nil {
		t.Fatalf("read healthy response: %v", err)
	}
	if okResp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "recovered-ok") {
		t.Fatalf("unexpected healthy response: status=%d body=%s", okResp.StatusCode, string(raw))
	}
}

func TestByokPathProxyWithAirlockStreamingCancelNoRace(t *testing.T) {
	up := newSlowSSEUpstream(t)
	vault := privacy.NewVault(privacy.VaultConfig{})
	detector := privacy.NewHybridDetector(privacy.DetectorConfig{EnableHighEntropy: false})
	policy := privacy.NewPolicyEngine(privacy.DefaultPolicyConfig())

	proxy, err := startByokPathProxyWithAirlock(
		ByokCredentials{
			Protocol: "openai-chat",
			BaseURL:  up.server.URL,
			Path:     "/v1",
			Endpoint: "/chat/completions",
		},
		up.server.Client().Transport,
		&privacy.AirlockConfig{
			Detector: detector,
			Policy:   policy,
			Vault:    vault,
		},
	)
	if err != nil {
		t.Fatalf("startByokPathProxyWithAirlock: %v", err)
	}
	defer proxy.Close()

	endpoint := proxy.PiBaseURL("openai-chat") + "/chat/completions"
	ctx, cancel := context.WithCancel(t.Context())
	req, err := http.NewRequestWithContext(
		ctx,
		http.MethodPost,
		endpoint,
		strings.NewReader(`{"model":"cloud-smart","stream":true,"messages":[{"role":"user","content":"Contact alice@corp.example for details"}]}`),
	)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")

	client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("airlock proxy do: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	firstLine := readFirstSSELine(t, resp.Body)
	if !strings.Contains(firstLine, "alice@corp.example") {
		t.Fatalf("expected rehydrated first chunk, got %q", firstLine)
	}

	cancelAt := time.Now()
	cancel()

	var cancelledAt time.Time
	select {
	case cancelledAt = <-up.cancelledCh:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream r.Context().Done() did not fire after Airlock BYOK proxy cancel")
	}
	latency := cancelledAt.Sub(cancelAt)
	t.Logf("BYOK+Airlock proxy streaming cancel -> upstream ctx.Done() latency: %v", latency)
	if latency >= 200*time.Millisecond {
		t.Fatalf("expected upstream cancel latency < 200ms, got %v", latency)
	}

	// Verify next streaming request succeeds with clean state.
	okReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		endpoint,
		strings.NewReader(`{"model":"cloud-smart","stream":true,"messages":[{"role":"user","content":"healthy-check"}]}`),
	)
	okReq.Header.Set("Content-Type", "application/json")
	okResp, err := client.Do(okReq)
	if err != nil {
		t.Fatalf("subsequent healthy request: %v", err)
	}
	defer func() { _ = okResp.Body.Close() }()
	raw, err := io.ReadAll(okResp.Body)
	if err != nil {
		t.Fatalf("read healthy response: %v", err)
	}
	if okResp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "recovered-ok") {
		t.Fatalf("unexpected healthy response: status=%d body=%s", okResp.StatusCode, string(raw))
	}
}

func TestExternalGatewayProxyStreamingCancelPropagatesToUpstream(t *testing.T) {
	for _, airlockOn := range []bool{false, true} {
		name := "airlock_off"
		if airlockOn {
			name = "airlock_on"
		}
		t.Run(name, func(t *testing.T) {
			up := newSlowSSEUpstream(t)
			var airlock AirlockProvider
			if airlockOn {
				airlock = &extgwStubAirlockProvider{
					active: true,
					cfg:    newTestMaskAirlock(privacy.NewAuditStore(20)),
				}
			}

			proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
				UpstreamPort: serverPort(t, up.server),
				Airlock:      airlock,
				Transport:    up.server.Client().Transport,
			})
			if err != nil {
				t.Fatalf("StartExternalGatewayProxy: %v", err)
			}
			defer proxy.Close()

			lease, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{
				ShortAgentID:          "agent-abort",
				ConversationSessionID: "conv-abort-1",
			})
			if err != nil {
				t.Fatalf("RegisterOperation: %v", err)
			}
			defer lease.Revoke()

			endpoint := lease.OpenAIBaseURL() + "/chat/completions"
			ctx, cancel := context.WithCancel(t.Context())
			req, err := http.NewRequestWithContext(
				ctx,
				http.MethodPost,
				endpoint,
				strings.NewReader(`{"model":"openai/gpt-5","stream":true,"messages":[{"role":"user","content":"Email bob@corp.example"}]}`),
			)
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			req.Header.Set("Content-Type", "application/json")

			client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("extgw do: %v", err)
			}
			defer func() { _ = resp.Body.Close() }()

			if resp.StatusCode != http.StatusOK {
				raw, _ := io.ReadAll(resp.Body)
				t.Fatalf("status=%d body=%s", resp.StatusCode, string(raw))
			}
			_ = readFirstSSELine(t, resp.Body)

			cancelAt := time.Now()
			cancel()

			var cancelledAt time.Time
			select {
			case cancelledAt = <-up.cancelledCh:
			case <-time.After(2 * time.Second):
				t.Fatal("upstream r.Context().Done() did not fire after ExternalGatewayProxy cancel")
			}
			latency := cancelledAt.Sub(cancelAt)
			t.Logf("ExternalGatewayProxy (%s) cancel -> upstream ctx.Done() latency: %v", name, latency)
			if latency >= 200*time.Millisecond {
				t.Fatalf("expected upstream cancel latency < 200ms, got %v", latency)
			}
			if got := up.totalRequests.Load(); got != 1 {
				t.Fatalf("expected 1 upstream request (no retry), got %d", got)
			}

			// Next healthy streaming request succeeds.
			okReq, _ := http.NewRequestWithContext(
				t.Context(),
				http.MethodPost,
				endpoint,
				strings.NewReader(`{"model":"openai/gpt-5","stream":true,"messages":[{"role":"user","content":"healthy-check"}]}`),
			)
			okReq.Header.Set("Content-Type", "application/json")
			okResp, err := client.Do(okReq)
			if err != nil {
				t.Fatalf("subsequent healthy request: %v", err)
			}
			defer func() { _ = okResp.Body.Close() }()
			raw, err := io.ReadAll(okResp.Body)
			if err != nil {
				t.Fatalf("read healthy response: %v", err)
			}
			if okResp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "recovered-ok") {
				t.Fatalf("unexpected healthy response: status=%d body=%s", okResp.StatusCode, string(raw))
			}
		})
	}
}

type blockingTestBody struct {
	enteredCh  chan struct{}
	enterOnce  sync.Once
	closedCh   chan struct{}
	closeOnce  sync.Once
	closeCount atomic.Int32
}

func (b *blockingTestBody) Read(_ []byte) (int, error) {
	b.enterOnce.Do(func() {
		if b.enteredCh != nil {
			close(b.enteredCh)
		}
	})
	<-b.closedCh
	return 0, io.ErrClosedPipe
}

func (b *blockingTestBody) Close() error {
	b.closeOnce.Do(func() {
		b.closeCount.Add(1)
		close(b.closedCh)
	})
	return nil
}

type abortRoundTripFunc func(*http.Request) (*http.Response, error)

func (f abortRoundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func TestCancelClosingRoundTripperClosesBlockedBodyOnCancel(t *testing.T) {
	body := &blockingTestBody{
		enteredCh: make(chan struct{}),
		closedCh:  make(chan struct{}),
	}
	var baseCalls atomic.Int32
	rt := cancelClosingRoundTripper{
		base: abortRoundTripFunc(func(_ *http.Request) (*http.Response, error) {
			baseCalls.Add(1)
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     make(http.Header),
				Body:       body,
			}, nil
		}),
	}

	// Pre-cancelled context fails fast without dialing upstream.
	preCtx, preCancel := context.WithCancel(t.Context())
	preCancel()
	preReq, _ := http.NewRequestWithContext(preCtx, http.MethodPost, "http://127.0.0.1:9999/v1/chat/completions", bytes.NewReader(nil))
	if resp, err := rt.RoundTrip(preReq); !errors.Is(err, context.Canceled) {
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		t.Fatalf("pre-cancelled RoundTrip err=%v, want context.Canceled", err)
	}
	if got := baseCalls.Load(); got != 0 {
		t.Fatalf("expected 0 base RoundTrip calls for pre-cancelled context, got %d", got)
	}

	// Active blocked Read unblocks immediately when ctx cancels.
	ctx, cancel := context.WithCancel(t.Context())
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, "http://127.0.0.1:9999/v1/chat/completions", bytes.NewReader(nil))
	resp, err := rt.RoundTrip(req)
	if err != nil {
		t.Fatalf("RoundTrip: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	readErrCh := make(chan error, 1)
	go func() {
		buf := make([]byte, 16)
		_, rErr := resp.Body.Read(buf)
		readErrCh <- rErr
	}()

	select {
	case <-body.enteredCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for goroutine to enter blocked Read")
	}

	cancelAt := time.Now()
	cancel()

	select {
	case rErr := <-readErrCh:
		if !errors.Is(rErr, context.Canceled) {
			t.Fatalf("Read err=%v, want context.Canceled", rErr)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("blocked resp.Body.Read did not unblock on context cancel")
	}
	latency := time.Since(cancelAt)
	t.Logf("cancelClosingRoundTripper blocked Read unblock latency: %v", latency)
	if latency >= 100*time.Millisecond {
		t.Fatalf("expected unblock latency < 100ms, got %v", latency)
	}
	if got := body.closeCount.Load(); got != 1 {
		t.Fatalf("expected body.Close() called once, got %d", got)
	}
}

func TestSidecarRetrySkipsCancelledContext(t *testing.T) {
	activeCtx := t.Context()
	dialErr := &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}
	urlTimeoutErr := &url.Error{Op: "Post", URL: "http://127.0.0.1:8000", Err: context.DeadlineExceeded}

	// (a) Caller context canceled -> never retry even on transient dial/timeout errors.
	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	if isRetryableSidecarDialError(canceledCtx, dialErr) {
		t.Fatal("canceled caller ctx must not retry dial errors")
	}
	if isRetryableSidecarDialError(canceledCtx, context.DeadlineExceeded) {
		t.Fatal("canceled caller ctx must not retry DeadlineExceeded")
	}
	if isRetryableSidecarDialError(canceledCtx, context.Canceled) {
		t.Fatal("canceled caller ctx must not retry context.Canceled")
	}

	// (b) Caller context deadline exceeded -> never retry.
	expiredCtx, expireCancel := context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
	defer expireCancel()
	if isRetryableSidecarDialError(expiredCtx, dialErr) {
		t.Fatal("expired caller ctx must not retry dial errors")
	}
	if isRetryableSidecarDialError(expiredCtx, context.DeadlineExceeded) {
		t.Fatal("expired caller ctx must not retry DeadlineExceeded")
	}

	// (c) Caller context still active + per-attempt dial timeout -> retryable.
	if !isRetryableSidecarDialError(activeCtx, context.DeadlineExceeded) {
		t.Fatal("active caller ctx + per-attempt context.DeadlineExceeded must remain retryable")
	}
	if !isRetryableSidecarDialError(activeCtx, fmt.Errorf("dial attempt timed out: %w", context.DeadlineExceeded)) {
		t.Fatal("active caller ctx + wrapped DeadlineExceeded must remain retryable")
	}
	if !isRetryableSidecarDialError(activeCtx, urlTimeoutErr) {
		t.Fatal("active caller ctx + url.Error wrapping DeadlineExceeded must remain retryable")
	}
	if !isRetryableSidecarDialError(activeCtx, dialErr) {
		t.Fatal("active caller ctx + transient dial error should remain retryable")
	}

	// Explicit cancellation errors remain non-retryable.
	if isRetryableSidecarDialError(activeCtx, context.Canceled) {
		t.Fatal("context.Canceled must not be retryable")
	}
	if isRetryableSidecarDialError(activeCtx, fmt.Errorf("wrapped: %w", context.Canceled)) {
		t.Fatal("wrapped context.Canceled must not be retryable")
	}
	if isRetryableSidecarDialError(activeCtx, &net.OpError{Op: "dial", Net: "tcp", Err: context.Canceled}) {
		t.Fatal("dial error wrapping context.Canceled must not be retryable")
	}
	if isRetryableSidecarDialError(activeCtx, &net.OpError{Op: "read", Net: "tcp", Err: errors.New("connection reset")}) {
		t.Fatal("non-dial net.OpError must not be retryable")
	}
	if isRetryableSidecarDialError(activeCtx, errors.New("non-network error")) {
		t.Fatal("non-network error must not be retryable")
	}
}

type stubAudioSidecar struct {
	baseURL  string
	keyFile  string
	restarts atomic.Int32
	calls    atomic.Int32
}

func (s *stubAudioSidecar) waitForActiveLoad(ctx context.Context) error {
	return ctx.Err()
}

func (s *stubAudioSidecar) ensureSidecar(_ context.Context, forceRestart bool) (string, string, error) {
	s.calls.Add(1)
	if forceRestart {
		s.restarts.Add(1)
	}
	return s.baseURL, s.keyFile, nil
}

func TestRunAudioRetryHonorsCancelAndDialTimeouts(t *testing.T) {
	keyFile, err := os.CreateTemp(t.TempDir(), "sidecar-*.key")
	if err != nil {
		t.Fatalf("create temp key: %v", err)
	}
	if _, err := keyFile.WriteString("test-sidecar-token"); err != nil {
		_ = keyFile.Close()
		t.Fatalf("write temp key: %v", err)
	}
	if err := keyFile.Close(); err != nil {
		t.Fatalf("close temp key: %v", err)
	}

	t.Run("canceled_ctx_skips_restart_even_on_dial_error", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		sidecar := &stubAudioSidecar{baseURL: "http://127.0.0.1:1", keyFile: keyFile.Name()}
		client := &http.Client{
			Transport: abortRoundTripFunc(func(_ *http.Request) (*http.Response, error) {
				cancel()
				return nil, &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}
			}),
		}
		tr := newAudioTransport(nil, nil, nil, client, transcriptionFailure)
		_, runErr := runAudio(ctx, tr, nil, sidecar, func(c *KitClient) (string, error) {
			resp, postErr := c.postAudio(ctx, kitASR, "application/octet-stream", []byte("RIFF"), false, nil)
			if postErr != nil {
				return "", postErr
			}
			_ = resp.Body.Close()
			return "ok", nil
		})
		if runErr == nil {
			t.Fatal("expected error on canceled dial")
		}
		if got := sidecar.restarts.Load(); got != 0 {
			t.Fatalf("restarts=%d, want 0 when caller ctx is canceled", got)
		}
	})

	t.Run("active_ctx_retries_once_on_per_attempt_timeout", func(t *testing.T) {
		sidecar := &stubAudioSidecar{baseURL: "http://127.0.0.1:1", keyFile: keyFile.Name()}
		var attempts atomic.Int32
		client := &http.Client{
			Transport: abortRoundTripFunc(func(_ *http.Request) (*http.Response, error) {
				if attempts.Add(1) == 1 {
					return nil, &url.Error{Op: "Post", URL: "http://127.0.0.1:1/v1/audio/transcriptions", Err: context.DeadlineExceeded}
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     make(http.Header),
					Body:       io.NopCloser(strings.NewReader("ok")),
				}, nil
			}),
		}
		tr := newAudioTransport(nil, nil, nil, client, transcriptionFailure)
		got, runErr := runAudio(t.Context(), tr, nil, sidecar, func(c *KitClient) (string, error) {
			resp, postErr := c.postAudio(t.Context(), kitASR, "application/octet-stream", []byte("RIFF"), false, nil)
			if postErr != nil {
				return "", postErr
			}
			defer func() { _ = resp.Body.Close() }()
			raw, _ := io.ReadAll(resp.Body)
			return string(raw), nil
		})
		if runErr != nil {
			t.Fatalf("runAudio returned unexpected error: %v", runErr)
		}
		if got != "ok" {
			t.Fatalf("got=%q, want %q", got, "ok")
		}
		if restarts := sidecar.restarts.Load(); restarts != 1 {
			t.Fatalf("restarts=%d, want 1", restarts)
		}
	})

	t.Run("downstream_callback_network_error_never_restarts", func(t *testing.T) {
		sidecar := &stubAudioSidecar{baseURL: "http://127.0.0.1:1", keyFile: keyFile.Name()}
		client := &http.Client{
			Transport: abortRoundTripFunc(func(_ *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     make(http.Header),
					Body:       io.NopCloser(strings.NewReader("pcm")),
				}, nil
			}),
		}
		tr := newAudioTransport(nil, nil, nil, client, synthesisFailure)
		cbErr := &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("downstream sink failed")}
		_, runErr := runAudio(t.Context(), tr, nil, sidecar, func(c *KitClient) (string, error) {
			resp, postErr := c.postAudio(t.Context(), kitTTS, "application/json", []byte(`{}`), true, nil)
			if postErr != nil {
				return "", postErr
			}
			_ = resp.Body.Close()
			return "", cbErr
		})
		if !errors.Is(runErr, cbErr) {
			t.Fatalf("err=%v, want downstream callback error %v", runErr, cbErr)
		}
		if restarts := sidecar.restarts.Load(); restarts != 0 {
			t.Fatalf("restarts=%d, want 0 for post-response downstream callback error", restarts)
		}
	})
}

func TestByokPathProxyLiveClientUpstreamCancelAndTimeoutReturn502And504(t *testing.T) {
	cases := []struct {
		name       string
		upstreamEr error
		wantStatus int
	}{
		{
			name:       "upstream_context_canceled_returns_502_not_empty_200",
			upstreamEr: context.Canceled,
			wantStatus: http.StatusBadGateway,
		},
		{
			name:       "upstream_deadline_exceeded_returns_504_not_empty_200",
			upstreamEr: context.DeadlineExceeded,
			wantStatus: http.StatusGatewayTimeout,
		},
		{
			name:       "upstream_net_op_etimedout_returns_504",
			upstreamEr: &net.OpError{Op: "read", Net: "tcp", Err: syscall.ETIMEDOUT},
			wantStatus: http.StatusGatewayTimeout,
		},
		{
			name:       "upstream_os_deadline_exceeded_returns_504",
			upstreamEr: fmt.Errorf("upstream read timed out: %w", os.ErrDeadlineExceeded),
			wantStatus: http.StatusGatewayTimeout,
		},
		{
			name:       "upstream_non_timeout_net_error_returns_502",
			upstreamEr: &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")},
			wantStatus: http.StatusBadGateway,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			proxy, err := startByokPathProxy(
				ByokCredentials{
					Protocol: "openai-chat",
					BaseURL:  "http://127.0.0.1:18080",
					Path:     "/v1",
					Endpoint: "/chat/completions",
				},
				abortRoundTripFunc(func(_ *http.Request) (*http.Response, error) {
					return nil, tc.upstreamEr
				}),
			)
			if err != nil {
				t.Fatalf("startByokPathProxy: %v", err)
			}
			defer proxy.Close()

			endpoint := proxy.PiBaseURL("openai-chat") + "/chat/completions"
			req, err := http.NewRequestWithContext(
				t.Context(),
				http.MethodPost,
				endpoint,
				strings.NewReader(`{"model":"local-qwen","messages":[{"role":"user","content":"hi"}]}`),
			)
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			req.Header.Set("Content-Type", "application/json")

			client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("proxy do: %v", err)
			}
			_, _ = io.ReadAll(resp.Body)
			_ = resp.Body.Close()

			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("status=%d, want %d (must never return empty 200 to live client)", resp.StatusCode, tc.wantStatus)
			}
		})
	}
}

func TestExternalGatewayProxyLiveClientUpstreamCancelAndTimeoutReturn502And504(t *testing.T) {
	cases := []struct {
		name       string
		upstreamEr error
		wantStatus int
	}{
		{
			name:       "upstream_context_canceled_returns_502_not_empty_200",
			upstreamEr: context.Canceled,
			wantStatus: http.StatusBadGateway,
		},
		{
			name:       "upstream_deadline_exceeded_returns_504_not_empty_200",
			upstreamEr: context.DeadlineExceeded,
			wantStatus: http.StatusGatewayTimeout,
		},
		{
			name:       "upstream_net_op_etimedout_returns_504",
			upstreamEr: &net.OpError{Op: "read", Net: "tcp", Err: syscall.ETIMEDOUT},
			wantStatus: http.StatusGatewayTimeout,
		},
		{
			name:       "upstream_os_deadline_exceeded_returns_504",
			upstreamEr: fmt.Errorf("upstream read timed out: %w", os.ErrDeadlineExceeded),
			wantStatus: http.StatusGatewayTimeout,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
				UpstreamPort: 18081,
				Transport: abortRoundTripFunc(func(_ *http.Request) (*http.Response, error) {
					return nil, tc.upstreamEr
				}),
			})
			if err != nil {
				t.Fatalf("StartExternalGatewayProxy: %v", err)
			}
			defer proxy.Close()

			lease, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{
				ShortAgentID:          "agent-live-err",
				ConversationSessionID: "conv-live-err",
			})
			if err != nil {
				t.Fatalf("RegisterOperation: %v", err)
			}
			defer lease.Revoke()

			req, err := http.NewRequestWithContext(
				t.Context(),
				http.MethodPost,
				lease.OpenAIBaseURL()+"/chat/completions",
				strings.NewReader(`{"model":"openai/gpt-5","messages":[{"role":"user","content":"hi"}]}`),
			)
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			req.Header.Set("Content-Type", "application/json")

			client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("extgw do: %v", err)
			}
			raw, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if readErr != nil {
				t.Fatalf("read body: %v", readErr)
			}

			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("status=%d body=%q, want %d (must never return empty 200 to live client)", resp.StatusCode, string(raw), tc.wantStatus)
			}
			if !strings.Contains(string(raw), ExternalGatewayErrUpstreamUnavailable) {
				t.Fatalf("expected structured external gateway error body, got %q", string(raw))
			}
			if strings.Contains(string(raw), "18081") {
				t.Fatalf("error body leaked upstream port: %q", string(raw))
			}
		})
	}
}
