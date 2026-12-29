package localmodels

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
	activeCtx := t.Context()
	dialErr := &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}
	dialDeadlineErr := &net.OpError{Op: "dial", Net: "tcp", Err: os.ErrDeadlineExceeded}
	urlTimeoutErr := &url.Error{Op: "Post", URL: "http://127.0.0.1:8000", Err: context.DeadlineExceeded}
	urlDialErr := &url.Error{Op: "Post", URL: "http://127.0.0.1:8000", Err: dialErr}
	urlDialDeadlineErr := &url.Error{Op: "Post", URL: "http://127.0.0.1:8000", Err: dialDeadlineErr}

	// (a) Caller context canceled -> never retry even on transient dial/timeout errors.
	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	if isRetryableSidecarDialError(canceledCtx, dialErr, false) {
		t.Fatal("canceled caller ctx must not retry dial errors")
	}
	if isRetryableSidecarDialError(canceledCtx, context.DeadlineExceeded, false) {
		t.Fatal("canceled caller ctx must not retry DeadlineExceeded")
	}
	if isRetryableSidecarDialError(canceledCtx, context.Canceled, false) {
		t.Fatal("canceled caller ctx must not retry context.Canceled")
	}

	// (b) Caller context deadline exceeded -> never retry.
	expiredCtx, expireCancel := context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
	defer expireCancel()
	if isRetryableSidecarDialError(expiredCtx, dialErr, false) {
		t.Fatal("expired caller ctx must not retry dial errors")
	}
	if isRetryableSidecarDialError(expiredCtx, context.DeadlineExceeded, false) {
		t.Fatal("expired caller ctx must not retry DeadlineExceeded")
	}

	// (c) Caller context still active + pre-send dial timeout or dial error -> retryable.
	if !isRetryableSidecarDialError(activeCtx, context.DeadlineExceeded, false) {
		t.Fatal("active caller ctx + pre-send context.DeadlineExceeded must remain retryable")
	}
	if !isRetryableSidecarDialError(activeCtx, fmt.Errorf("dial attempt timed out: %w", context.DeadlineExceeded), false) {
		t.Fatal("active caller ctx + pre-send wrapped DeadlineExceeded must remain retryable")
	}
	if !isRetryableSidecarDialError(activeCtx, urlTimeoutErr, false) {
		t.Fatal("active caller ctx + pre-send url.Error wrapping DeadlineExceeded must remain retryable")
	}
	if !isRetryableSidecarDialError(activeCtx, dialErr, false) {
		t.Fatal("active caller ctx + transient dial error should remain retryable")
	}
	if !isRetryableSidecarDialError(activeCtx, dialDeadlineErr, false) {
		t.Fatal("active caller ctx + pre-send dial deadline error should remain retryable")
	}
	if !isRetryableSidecarDialError(activeCtx, urlDialErr, false) {
		t.Fatal("active caller ctx + pre-send url.Error wrapping dial error should remain retryable")
	}
	if !isRetryableSidecarDialError(activeCtx, urlDialDeadlineErr, false) {
		t.Fatal("active caller ctx + pre-send url.Error wrapping dial deadline error should remain retryable")
	}

	// (d) Once request headers/body have been written/sent, no transport error may replay
	// (including header timeouts, expired net.Dialer deadlines, and ECONNREFUSED dials).
	if isRetryableSidecarDialError(activeCtx, context.DeadlineExceeded, true) {
		t.Fatal("post-send context.DeadlineExceeded must not replay")
	}
	if isRetryableSidecarDialError(activeCtx, urlTimeoutErr, true) {
		t.Fatal("post-send url.Error wrapping DeadlineExceeded must not replay")
	}
	if isRetryableSidecarDialError(activeCtx, dialErr, true) {
		t.Fatal("post-send net.OpError dial error must not replay")
	}
	if isRetryableSidecarDialError(activeCtx, dialDeadlineErr, true) {
		t.Fatal("post-send net.OpError dial deadline error must not replay")
	}
	if isRetryableSidecarDialError(activeCtx, urlDialErr, true) {
		t.Fatal("post-send url.Error wrapping dial error must not replay")
	}
	if isRetryableSidecarDialError(activeCtx, urlDialDeadlineErr, true) {
		t.Fatal("post-send url.Error wrapping dial deadline error must not replay")
	}

	// Explicit cancellation errors remain non-retryable.
	if isRetryableSidecarDialError(activeCtx, context.Canceled, false) {
		t.Fatal("context.Canceled must not be retryable")
	}
	if isRetryableSidecarDialError(activeCtx, fmt.Errorf("wrapped: %w", context.Canceled), false) {
		t.Fatal("wrapped context.Canceled must not be retryable")
	}
	if isRetryableSidecarDialError(activeCtx, &net.OpError{Op: "dial", Net: "tcp", Err: context.Canceled}, false) {
		t.Fatal("dial error wrapping context.Canceled must not be retryable")
	}
	if isRetryableSidecarDialError(activeCtx, &net.OpError{Op: "read", Net: "tcp", Err: errors.New("connection reset")}, false) {
		t.Fatal("non-dial net.OpError must not be retryable")
	}
	if isRetryableSidecarDialError(activeCtx, errors.New("non-network error"), false) {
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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

func writeTestSidecarKeyFile(t *testing.T) string {
	t.Helper()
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
	return keyFile.Name()
}

type switchableAudioSidecar struct {
	initialURL string
	restartURL string
	keyFile    string
	restarts   atomic.Int32
	calls      atomic.Int32
}

func (s *switchableAudioSidecar) waitForActiveLoad(ctx context.Context) error {
	return ctx.Err()
}

func (s *switchableAudioSidecar) ensureSidecar(ctx context.Context, forceRestart bool) (string, string, error) {
	if err := ctx.Err(); err != nil {
		return "", "", err
	}
	s.calls.Add(1)
	if forceRestart {
		s.restarts.Add(1)
		return s.restartURL, s.keyFile, nil
	}
	return s.initialURL, s.keyFile, nil
}

func TestKitAudioHeaderTimeoutNeverReplaysASRAndTTS(t *testing.T) {
	t.Parallel()
	keyFile := writeTestSidecarKeyFile(t)

	cases := []struct {
		name           string
		path           string
		useClientTimer bool
		run            func(ctx context.Context, tr audioTransport, sidecar audioSidecar) error
	}{
		{
			name: "asr_response_header_timeout",
			path: kitASR,
			run: func(ctx context.Context, tr audioTransport, sidecar audioSidecar) error {
				s := &SpeechLibrary{}
				_, err := runAudio(ctx, tr, nil, sidecar, func(c *KitClient) (SpeechTranscribeResult, error) {
					return s.postKitTranscription(ctx, c, []byte("RIFF-asr-audio"), SpeechTranscribeRequest{ModelID: "whisper"})
				})
				return err
			},
		},
		{
			name:           "asr_client_timeout_awaiting_headers",
			path:           kitASR,
			useClientTimer: true,
			run: func(ctx context.Context, tr audioTransport, sidecar audioSidecar) error {
				s := &SpeechLibrary{}
				_, err := runAudio(ctx, tr, nil, sidecar, func(c *KitClient) (SpeechTranscribeResult, error) {
					return s.postKitTranscription(ctx, c, []byte("RIFF-asr-audio"), SpeechTranscribeRequest{ModelID: "whisper"})
				})
				return err
			},
		},
		{
			name: "tts_response_header_timeout",
			path: kitTTS,
			run: func(ctx context.Context, tr audioTransport, sidecar audioSidecar) error {
				_, err := runAudio(ctx, tr, nil, sidecar, func(c *KitClient) (TtsSynthesizeResult, error) {
					return c.postSynthesis(ctx, TtsSynthesizeRequest{Input: "hello world"})
				})
				return err
			},
		},
		{
			name:           "tts_client_timeout_awaiting_headers",
			path:           kitTTS,
			useClientTimer: true,
			run: func(ctx context.Context, tr audioTransport, sidecar audioSidecar) error {
				_, err := runAudio(ctx, tr, nil, sidecar, func(c *KitClient) (TtsSynthesizeResult, error) {
					return c.postSynthesis(ctx, TtsSynthesizeRequest{Input: "hello world"})
				})
				return err
			},
		},
		{
			name: "tts_stream_response_header_timeout",
			path: kitTTS,
			run: func(ctx context.Context, tr audioTransport, sidecar audioSidecar) error {
				_, err := runAudio(ctx, tr, nil, sidecar, func(c *KitClient) (TtsStreamResult, error) {
					return c.postSynthesisStream(ctx, TtsSynthesizeRequest{Input: "hello stream"}, func(TtsStreamMeta, []byte) error {
						return nil
					})
				})
				return err
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var receivedPosts atomic.Int32
			var receivedBytes atomic.Int64
			release := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != tc.path {
					http.NotFound(w, r)
					return
				}
				body, _ := io.ReadAll(r.Body)
				receivedBytes.Add(int64(len(body)))
				receivedPosts.Add(1)
				select {
				case <-r.Context().Done():
				case <-release:
				}
			}))
			defer func() {
				close(release)
				srv.Close()
			}()

			transport := &http.Transport{
				Proxy:             nil,
				DisableKeepAlives: true,
			}
			client := &http.Client{Transport: transport}
			if tc.useClientTimer {
				client.Timeout = 60 * time.Millisecond
			} else {
				transport.ResponseHeaderTimeout = 60 * time.Millisecond
				client.Timeout = 5 * time.Second
			}

			sidecar := &stubAudioSidecar{baseURL: srv.URL, keyFile: keyFile}
			tr := newAudioTransport(nil, nil, nil, client, transcriptionFailure)

			err := tc.run(t.Context(), tr, sidecar)
			if err == nil {
				t.Fatal("expected header timeout error, got nil")
			}
			if got := receivedBytes.Load(); got == 0 {
				t.Fatal("expected sidecar to receive full POST body before header timeout")
			}
			if got := receivedPosts.Load(); got != 1 {
				t.Fatalf("sidecar received %d POSTs, want exactly 1 (0 replays)", got)
			}
			if got := sidecar.restarts.Load(); got != 0 {
				t.Fatalf("sidecar restarts=%d, want 0 after request was written", got)
			}
		})
	}
	t.Run("keepalive_reused_conn_header_timeout_never_replays", func(t *testing.T) {
		var posts atomic.Int32
		release := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.ReadAll(r.Body)
			if posts.Add(1) == 1 {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"text":"warmup","model":"whisper","requested_device":"cpu"}`)
				return
			}
			select {
			case <-r.Context().Done():
			case <-release:
			}
		}))
		defer func() {
			close(release)
			srv.Close()
		}()

		transport := &http.Transport{
			Proxy:                 nil,
			DisableKeepAlives:     false,
			ResponseHeaderTimeout: 60 * time.Millisecond,
		}
		defer transport.CloseIdleConnections()
		client := &http.Client{Transport: transport, Timeout: 5 * time.Second}
		sidecar := &stubAudioSidecar{baseURL: srv.URL, keyFile: keyFile}
		tr := newAudioTransport(nil, nil, nil, client, transcriptionFailure)
		speech := &SpeechLibrary{}

		// Warm up an idle keep-alive connection.
		res, err := runAudio(t.Context(), tr, nil, sidecar, func(c *KitClient) (SpeechTranscribeResult, error) {
			return speech.postKitTranscription(t.Context(), c, []byte("RIFF"), SpeechTranscribeRequest{ModelID: "whisper"})
		})
		if err != nil || res.Text != "warmup" {
			t.Fatalf("warmup request failed: res=%+v err=%v", res, err)
		}

		// Second request reuses the keep-alive connection and hits ResponseHeaderTimeout.
		_, err = runAudio(t.Context(), tr, nil, sidecar, func(c *KitClient) (SpeechTranscribeResult, error) {
			return speech.postKitTranscription(t.Context(), c, []byte("RIFF"), SpeechTranscribeRequest{ModelID: "whisper"})
		})
		if err == nil {
			t.Fatal("expected header timeout error on second request, got nil")
		}
		if got := posts.Load(); got != 2 {
			t.Fatalf("total POSTs=%d, want 2 (1 warmup + 1 timed-out, 0 replays)", got)
		}
		if got := sidecar.restarts.Load(); got != 0 {
			t.Fatalf("restarts=%d, want 0", got)
		}
	})
}

func closedLoopbackURL(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen loopback: %v", err)
	}
	addr := ln.Addr().String()
	if err := ln.Close(); err != nil {
		t.Fatalf("close loopback listener: %v", err)
	}
	return "http://" + addr
}

func TestKitAudioDialRefusedRetriesLiveAndAbortsCanceled(t *testing.T) {
	keyFile := writeTestSidecarKeyFile(t)

	t.Run("live_ctx_econnrefused_retries_once_and_succeeds", func(t *testing.T) {
		var asrPosts atomic.Int32
		var ttsPosts atomic.Int32
		liveSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.ReadAll(r.Body)
			switch r.URL.Path {
			case kitASR:
				asrPosts.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"text":"hello","model":"whisper","requested_device":"cpu"}`)
			case kitTTS:
				ttsPosts.Add(1)
				w.Header().Set("Content-Type", "audio/wav")
				_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"))
			default:
				http.NotFound(w, r)
			}
		}))
		defer liveSrv.Close()

		deadURL := closedLoopbackURL(t)
		client := &http.Client{
			Timeout:   2 * time.Second,
			Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true},
		}

		asrSidecar := &switchableAudioSidecar{initialURL: deadURL, restartURL: liveSrv.URL, keyFile: keyFile}
		asrTr := newAudioTransport(nil, nil, nil, client, transcriptionFailure)
		speech := &SpeechLibrary{}
		asrRes, err := runAudio(t.Context(), asrTr, nil, asrSidecar, func(c *KitClient) (SpeechTranscribeResult, error) {
			return speech.postKitTranscription(t.Context(), c, []byte("RIFF"), SpeechTranscribeRequest{ModelID: "whisper"})
		})
		if err != nil {
			t.Fatalf("ASR retry after ECONNREFUSED failed: %v", err)
		}
		if asrRes.Text != "hello" || asrSidecar.restarts.Load() != 1 || asrPosts.Load() != 1 {
			t.Fatalf("ASR result=%+v restarts=%d posts=%d, want text=hello restarts=1 posts=1", asrRes, asrSidecar.restarts.Load(), asrPosts.Load())
		}

		ttsSidecar := &switchableAudioSidecar{initialURL: deadURL, restartURL: liveSrv.URL, keyFile: keyFile}
		ttsTr := newAudioTransport(nil, nil, nil, client, synthesisFailure)
		ttsRes, err := runAudio(t.Context(), ttsTr, nil, ttsSidecar, func(c *KitClient) (TtsSynthesizeResult, error) {
			return c.postSynthesis(t.Context(), TtsSynthesizeRequest{Input: "hello"})
		})
		if err != nil {
			t.Fatalf("TTS retry after ECONNREFUSED failed: %v", err)
		}
		if ttsRes.AudioWavBase64 == "" || ttsSidecar.restarts.Load() != 1 || ttsPosts.Load() != 1 {
			t.Fatalf("TTS restarts=%d posts=%d, want restarts=1 posts=1", ttsSidecar.restarts.Load(), ttsPosts.Load())
		}
	})

	t.Run("canceled_ctx_econnrefused_aborts_immediately_without_retry", func(t *testing.T) {
		deadURL := closedLoopbackURL(t)
		ctx, cancel := context.WithCancel(t.Context())
		var dialAttempts atomic.Int32
		baseDialer := &net.Dialer{Timeout: time.Second}
		transport := &http.Transport{
			Proxy:             nil,
			DisableKeepAlives: true,
			DialContext: func(dctx context.Context, network, addr string) (net.Conn, error) {
				dialAttempts.Add(1)
				conn, err := baseDialer.DialContext(dctx, network, addr)
				if err != nil {
					cancel()
				}
				return conn, err
			},
		}
		client := &http.Client{Timeout: 2 * time.Second, Transport: transport}
		sidecar := &switchableAudioSidecar{initialURL: deadURL, restartURL: deadURL, keyFile: keyFile}
		tr := newAudioTransport(nil, nil, nil, client, transcriptionFailure)

		start := time.Now()
		_, err := runAudio(ctx, tr, nil, sidecar, func(c *KitClient) (string, error) {
			resp, postErr := c.postAudio(ctx, kitASR, "application/octet-stream", []byte("RIFF"), false, nil)
			if postErr != nil {
				return "", postErr
			}
			_ = resp.Body.Close()
			return "ok", nil
		})
		elapsed := time.Since(start)
		if err == nil {
			t.Fatal("expected error on ECONNREFUSED with canceled ctx")
		}
		if elapsed >= 200*time.Millisecond {
			t.Fatalf("expected immediate abort on canceled dial, took %v", elapsed)
		}
		if got := sidecar.restarts.Load(); got != 0 {
			t.Fatalf("restarts=%d, want 0 on canceled ctx", got)
		}
		if got := dialAttempts.Load(); got != 1 {
			t.Fatalf("dialAttempts=%d, want 1", got)
		}
	})

	t.Run("live_ctx_pre_write_dial_timeout_retries_once", func(t *testing.T) {
		var posts atomic.Int32
		liveSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.ReadAll(r.Body)
			posts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"text":"recovered","model":"whisper","requested_device":"cpu"}`)
		}))
		defer liveSrv.Close()

		var dialAttempts atomic.Int32
		baseDialer := &net.Dialer{Timeout: time.Second}
		transport := &http.Transport{
			Proxy:             nil,
			DisableKeepAlives: true,
			DialContext: func(dctx context.Context, network, addr string) (net.Conn, error) {
				if dialAttempts.Add(1) == 1 {
					<-dctx.Done()
					return nil, dctx.Err()
				}
				return baseDialer.DialContext(dctx, network, addr)
			},
		}
		client := &http.Client{Timeout: 50 * time.Millisecond, Transport: transport}
		sidecar := &switchableAudioSidecar{initialURL: liveSrv.URL, restartURL: liveSrv.URL, keyFile: keyFile}
		tr := newAudioTransport(nil, nil, nil, client, transcriptionFailure)
		speech := &SpeechLibrary{}

		res, err := runAudio(t.Context(), tr, nil, sidecar, func(c *KitClient) (SpeechTranscribeResult, error) {
			return speech.postKitTranscription(t.Context(), c, []byte("RIFF"), SpeechTranscribeRequest{ModelID: "whisper"})
		})
		if err != nil {
			t.Fatalf("expected live dial timeout before write to retry cleanly, got: %v", err)
		}
		if res.Text != "recovered" || sidecar.restarts.Load() != 1 || posts.Load() != 1 {
			t.Fatalf("result=%+v restarts=%d posts=%d, want recovered/1/1", res, sidecar.restarts.Load(), posts.Load())
		}
	})

	t.Run("live_ctx_pre_write_expired_dialer_deadline_retries_once", func(t *testing.T) {
		var posts atomic.Int32
		liveSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.ReadAll(r.Body)
			posts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"text":"recovered-dialer","model":"whisper","requested_device":"cpu"}`)
		}))
		defer liveSrv.Close()

		var dialAttempts atomic.Int32
		baseDialer := &net.Dialer{Timeout: time.Second}
		transport := &http.Transport{
			Proxy:             nil,
			DisableKeepAlives: true,
			DialContext: func(dctx context.Context, network, addr string) (net.Conn, error) {
				if dialAttempts.Add(1) == 1 {
					expiredDialer := &net.Dialer{Deadline: time.Now().Add(-time.Second)}
					return expiredDialer.DialContext(dctx, network, addr)
				}
				return baseDialer.DialContext(dctx, network, addr)
			},
		}
		client := &http.Client{Timeout: 2 * time.Second, Transport: transport}
		sidecar := &switchableAudioSidecar{initialURL: liveSrv.URL, restartURL: liveSrv.URL, keyFile: keyFile}
		tr := newAudioTransport(nil, nil, nil, client, transcriptionFailure)
		speech := &SpeechLibrary{}

		res, err := runAudio(t.Context(), tr, nil, sidecar, func(c *KitClient) (SpeechTranscribeResult, error) {
			return speech.postKitTranscription(t.Context(), c, []byte("RIFF"), SpeechTranscribeRequest{ModelID: "whisper"})
		})
		if err != nil {
			t.Fatalf("expected pre-write expired net.Dialer deadline to retry cleanly, got: %v", err)
		}
		if res.Text != "recovered-dialer" || sidecar.restarts.Load() != 1 || posts.Load() != 1 {
			t.Fatalf("result=%+v restarts=%d posts=%d, want recovered-dialer/1/1", res, sidecar.restarts.Load(), posts.Load())
		}
	})
}

func TestKitAudioStartGateCancelsPromptly(t *testing.T) {
	keyFile := writeTestSidecarKeyFile(t)

	t.Run("speech_transcribe_cancels_promptly_while_configure_holds_start_gate", func(t *testing.T) {
		configEntered := make(chan struct{})
		releaseConfig := make(chan struct{})
		var configEnteredOnce sync.Once
		var releaseOnce sync.Once
		release := func() { releaseOnce.Do(func() { close(releaseConfig) }) }
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/speech/config":
				configEnteredOnce.Do(func() { close(configEntered) })
				select {
				case <-time.After(650 * time.Millisecond):
				case <-releaseConfig:
				case <-r.Context().Done():
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"state":"standby","requested_device":"cpu"}`)
			default:
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"state":"standby"}`)
			}
		}))
		defer func() {
			release()
			srv.Close()
		}()

		dir := t.TempDir()
		lib := NewSpeech(SpeechOptions{
			Tool:       &Tool{BaseDirectory: dir, StateDirectory: dir},
			HTTPClient: &http.Client{Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true}},
		})
		defer lib.Close()
		lib.mu.Lock()
		lib.sidecarBaseURL = srv.URL
		lib.sidecarKeyFile = keyFile
		lib.mu.Unlock()

		configDone := make(chan struct{})
		go func() {
			defer close(configDone)
			_, _ = lib.Act(t.Context(), SpeechAction{Name: SpeechActionConfigure, Language: "en"}, time.Now().Add(5*time.Second))
		}()

		select {
		case <-configEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for speech configure to acquire start gate")
		}

		ctx2, cancel2 := context.WithCancel(t.Context())
		errCh := make(chan error, 1)
		go func() {
			_, err := lib.Transcribe(ctx2, SpeechTranscribeRequest{
				AudioWavBase64: base64.StdEncoding.EncodeToString([]byte("RIFF")),
			})
			errCh <- err
		}()

		// Give goroutine 2 time to enter startMu.LockContext while configure holds the gate.
		time.Sleep(25 * time.Millisecond)

		cancelAt := time.Now()
		cancel2()

		var err error
		select {
		case err = <-errCh:
		case <-time.After(500 * time.Millisecond):
			t.Fatal("SpeechLibrary.Transcribe stalled behind startMu during configuration")
		}
		latency := time.Since(cancelAt)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Transcribe err=%v, want context.Canceled", err)
		}
		if latency >= 100*time.Millisecond {
			t.Fatalf("expected SpeechLibrary.Transcribe cancel latency < 100ms, got %v", latency)
		}
		t.Logf("SpeechLibrary.Transcribe start-gate cancel latency: %v", latency)

		// Configure is still holding the gate until released; verify clean completion.
		select {
		case <-configDone:
			t.Fatal("configure completed unexpectedly early before cancellation check")
		default:
		}
		release()
		select {
		case <-configDone:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for speech configure to finish")
		}
	})

	t.Run("tts_synthesize_cancels_promptly_while_configure_holds_start_gate", func(t *testing.T) {
		configEntered := make(chan struct{})
		releaseConfig := make(chan struct{})
		var configEnteredOnce sync.Once
		var releaseOnce sync.Once
		release := func() { releaseOnce.Do(func() { close(releaseConfig) }) }
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/tts/config":
				configEnteredOnce.Do(func() { close(configEntered) })
				select {
				case <-time.After(650 * time.Millisecond):
				case <-releaseConfig:
				case <-r.Context().Done():
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"state":"standby","requested_device":"cpu"}`)
			default:
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"state":"standby"}`)
			}
		}))
		defer func() {
			release()
			srv.Close()
		}()

		dir := t.TempDir()
		lib := NewTts(TtsOptions{
			Tool:       &Tool{BaseDirectory: dir, StateDirectory: dir},
			HTTPClient: &http.Client{Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true}},
		})
		defer lib.Close()
		lib.mu.Lock()
		lib.sidecarBaseURL = srv.URL
		lib.sidecarKeyFile = keyFile
		lib.mu.Unlock()

		configDone := make(chan struct{})
		go func() {
			defer close(configDone)
			_, _ = lib.Act(t.Context(), TtsAction{Name: TtsActionConfigure, Voice: "vivian"}, time.Now().Add(5*time.Second))
		}()

		select {
		case <-configEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for TTS configure to acquire start gate")
		}

		ctx2, cancel2 := context.WithCancel(t.Context())
		errCh := make(chan error, 1)
		go func() {
			_, err := lib.Synthesize(ctx2, TtsSynthesizeRequest{Input: "hello"})
			errCh <- err
		}()

		ctx3, cancel3 := context.WithCancel(t.Context())
		streamErrCh := make(chan error, 1)
		go func() {
			_, err := lib.SynthesizeStream(ctx3, TtsSynthesizeRequest{Input: "hello"}, func(TtsStreamMeta, []byte) error {
				return nil
			})
			streamErrCh <- err
		}()

		time.Sleep(25 * time.Millisecond)

		cancelAt := time.Now()
		cancel2()
		cancel3()

		for label, ch := range map[string]chan error{"Synthesize": errCh, "SynthesizeStream": streamErrCh} {
			var err error
			select {
			case err = <-ch:
			case <-time.After(500 * time.Millisecond):
				t.Fatalf("TtsLibrary.%s stalled behind startMu during configuration", label)
			}
			latency := time.Since(cancelAt)
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("TtsLibrary.%s err=%v, want context.Canceled", label, err)
			}
			if latency >= 100*time.Millisecond {
				t.Fatalf("expected TtsLibrary.%s cancel latency < 100ms, got %v", label, latency)
			}
			t.Logf("TtsLibrary.%s start-gate cancel latency: %v", label, latency)
		}

		select {
		case <-configDone:
			t.Fatal("TTS configure completed unexpectedly early before cancellation check")
		default:
		}
		release()
		select {
		case <-configDone:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for TTS configure to finish")
		}
	})

	t.Run("zero_value_structs_and_start_gate_mutual_exclusion", func(t *testing.T) {
		var speech SpeechLibrary
		var tts TtsLibrary
		if err := speech.startMu.LockContext(t.Context()); err != nil {
			t.Fatalf("zero-value SpeechLibrary LockContext: %v", err)
		}
		canceledCtx, cancel := context.WithCancel(t.Context())
		cancel()
		if err := speech.startMu.LockContext(canceledCtx); !errors.Is(err, context.Canceled) {
			t.Fatalf("zero-value SpeechLibrary canceled LockContext=%v, want context.Canceled", err)
		}
		speech.startMu.Unlock()

		var active atomic.Int32
		var maxActive atomic.Int32
		var counter int
		var wg sync.WaitGroup
		for range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for range 25 {
					tts.startMu.Lock()
					cur := active.Add(1)
					for {
						prev := maxActive.Load()
						if cur <= prev || maxActive.CompareAndSwap(prev, cur) {
							break
						}
					}
					counter++
					active.Add(-1)
					tts.startMu.Unlock()
				}
			}()
		}
		wg.Wait()
		if maxActive.Load() != 1 || counter != 200 {
			t.Fatalf("mutual exclusion violated: maxActive=%d counter=%d, want 1 and 200", maxActive.Load(), counter)
		}
	})
}

func TestTtsStreamMidErrorBodyCancelReturnsContextCanceled(t *testing.T) {
	t.Run("blocking_504_body_cancel_returns_context_canceled_and_closes_once", func(t *testing.T) {
		body := &blockingTestBody{
			enteredCh: make(chan struct{}),
			closedCh:  make(chan struct{}),
		}
		client := &KitClient{
			origin: "http://127.0.0.1:18080",
			token:  "test-token",
			http: &http.Client{
				Transport: abortRoundTripFunc(func(_ *http.Request) (*http.Response, error) {
					return &http.Response{
						StatusCode: http.StatusGatewayTimeout,
						Header:     make(http.Header),
						Body:       body,
					}, nil
				}),
			},
		}

		ctx, cancel := context.WithCancel(t.Context())
		errCh := make(chan error, 1)
		go func() {
			_, err := client.postSynthesisStream(ctx, TtsSynthesizeRequest{Input: "hello"}, func(TtsStreamMeta, []byte) error {
				return nil
			})
			errCh <- err
		}()

		select {
		case <-body.enteredCh:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for postSynthesisStream to enter 504 error-body read")
		}

		cancelAt := time.Now()
		cancel()

		var err error
		select {
		case err = <-errCh:
		case <-time.After(500 * time.Millisecond):
			t.Fatal("postSynthesisStream did not unblock when canceled mid-504-body")
		}
		latency := time.Since(cancelAt)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err=%v, want context.Canceled", err)
		}
		var ttsErr *TtsSynthesizeError
		if errors.As(err, &ttsErr) {
			t.Fatalf("expected non-retryable context.Canceled, got TtsSynthesizeError %+v", ttsErr)
		}
		if latency >= 100*time.Millisecond {
			t.Fatalf("expected unblock latency < 100ms, got %v", latency)
		}
		if got := body.closeCount.Load(); got != 1 {
			t.Fatalf("body.Close() count=%d, want 1", got)
		}
	})

	t.Run("real_http_504_stalled_error_body_returns_context_canceled", func(t *testing.T) {
		headersFlushed := make(chan struct{})
		release := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusGatewayTimeout)
			_, _ = io.WriteString(w, `{"error":{"code":"GATEWAY_TIMEOUT","message":"partial`)
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			close(headersFlushed)
			select {
			case <-r.Context().Done():
			case <-release:
			}
		}))
		defer func() {
			close(release)
			srv.Close()
		}()

		client := &KitClient{
			origin: srv.URL,
			token:  "test-token",
			http: &http.Client{
				Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true},
			},
		}

		ctx, cancel := context.WithCancel(t.Context())
		errCh := make(chan error, 1)
		go func() {
			_, err := client.postSynthesisStream(ctx, TtsSynthesizeRequest{Input: "hello"}, func(TtsStreamMeta, []byte) error {
				return nil
			})
			errCh <- err
		}()

		select {
		case <-headersFlushed:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for server to flush 504 headers")
		}
		time.Sleep(15 * time.Millisecond)

		cancelAt := time.Now()
		cancel()

		var err error
		select {
		case err = <-errCh:
		case <-time.After(500 * time.Millisecond):
			t.Fatal("postSynthesisStream did not unblock on real HTTP 504 mid-body cancel")
		}
		latency := time.Since(cancelAt)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err=%v, want context.Canceled", err)
		}
		var ttsErr *TtsSynthesizeError
		if errors.As(err, &ttsErr) {
			t.Fatalf("expected non-retryable context.Canceled, got TtsSynthesizeError %+v", ttsErr)
		}
		if latency >= 200*time.Millisecond {
			t.Fatalf("expected unblock latency < 200ms, got %v", latency)
		}
	})
}

type epipeAfterIdleConn struct {
	net.Conn
	failWrites   atomic.Bool
	failedWrites atomic.Int32
}

func (c *epipeAfterIdleConn) Write(p []byte) (int, error) {
	if c.failWrites.Load() {
		c.failedWrites.Add(1)
		return 0, &net.OpError{Op: "write", Net: "tcp", Err: syscall.EPIPE}
	}
	return c.Conn.Write(p)
}

func TestKitAudioReusedSocketEPIPERedialTimeoutRecoversASRAndTTS(t *testing.T) {
	t.Parallel()
	keyFile := writeTestSidecarKeyFile(t)
	validWAV := []byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00")

	audioModes := []struct {
		name    string
		path    string
		failure func(string, string) error
		send    func(ctx context.Context, c *KitClient) (string, error)
		want    string
	}{
		{
			name:    "asr",
			path:    kitASR,
			failure: transcriptionFailure,
			send: func(ctx context.Context, c *KitClient) (string, error) {
				s := &SpeechLibrary{}
				res, err := s.postKitTranscription(ctx, c, []byte("RIFF-asr-audio"), SpeechTranscribeRequest{ModelID: "whisper"})
				if err != nil {
					return "", err
				}
				return res.Text, nil
			},
			want: "recovered-after-epipe",
		},
		{
			name:    "tts",
			path:    kitTTS,
			failure: synthesisFailure,
			send: func(ctx context.Context, c *KitClient) (string, error) {
				res, err := c.postSynthesis(ctx, TtsSynthesizeRequest{Input: "hello after epipe"})
				if err != nil {
					return "", err
				}
				if res.AudioWavBase64 == "" {
					return "", errors.New("empty audio wav")
				}
				return "wav-ok", nil
			},
			want: "wav-ok",
		},
	}

	for _, mode := range audioModes {
		t.Run(mode.name+"_epipe_redial_client_timeout_recovers_3x", func(t *testing.T) {
			for round := range 3 {
				var stalePosts atomic.Int32
				var healthyPosts atomic.Int32

				staleSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					_, _ = io.ReadAll(r.Body)
					if r.URL.Path != mode.path {
						http.NotFound(w, r)
						return
					}
					stalePosts.Add(1)
					if mode.path == kitASR {
						w.Header().Set("Content-Type", "application/json")
						_, _ = io.WriteString(w, `{"text":"warmup","model":"whisper","requested_device":"cpu"}`)
						return
					}
					w.Header().Set("Content-Type", "audio/wav")
					_, _ = w.Write(validWAV)
				}))

				healthySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					_, _ = io.ReadAll(r.Body)
					if r.URL.Path != mode.path {
						http.NotFound(w, r)
						return
					}
					healthyPosts.Add(1)
					if mode.path == kitASR {
						w.Header().Set("Content-Type", "application/json")
						_, _ = io.WriteString(w, `{"text":"recovered-after-epipe","model":"whisper","requested_device":"cpu"}`)
						return
					}
					w.Header().Set("Content-Type", "audio/wav")
					_, _ = w.Write(validWAV)
				}))

				staleAddr := staleSrv.Listener.Addr().String()
				var staleDialCount atomic.Int32
				var staleRedials atomic.Int32
				var staleConnMu sync.Mutex
				var staleConn *epipeAfterIdleConn
				baseDialer := &net.Dialer{Timeout: time.Second}

				transport := &http.Transport{
					Proxy:             nil,
					DisableKeepAlives: false,
					DialContext: func(dctx context.Context, network, addr string) (net.Conn, error) {
						if addr == staleAddr {
							if staleDialCount.Add(1) == 1 {
								raw, err := baseDialer.DialContext(dctx, network, addr)
								if err != nil {
									return nil, err
								}
								wrapped := &epipeAfterIdleConn{Conn: raw}
								staleConnMu.Lock()
								staleConn = wrapped
								staleConnMu.Unlock()
								return wrapped, nil
							}
							staleRedials.Add(1)
							<-dctx.Done()
							return nil, dctx.Err()
						}
						return baseDialer.DialContext(dctx, network, addr)
					},
				}

				// Warm up an idle keep-alive connection to staleSrv.
				idleReady := make(chan struct{}, 1)
				warmupCtx := httptrace.WithClientTrace(t.Context(), &httptrace.ClientTrace{
					PutIdleConn: func(err error) {
						if err == nil {
							select {
							case idleReady <- struct{}{}:
							default:
							}
						}
					},
				})
				warmupClient := &http.Client{Timeout: 2 * time.Second, Transport: transport}
				warmupSidecar := &switchableAudioSidecar{initialURL: staleSrv.URL, restartURL: healthySrv.URL, keyFile: keyFile}
				warmupTr := newAudioTransport(nil, nil, nil, warmupClient, mode.failure)
				if _, err := runAudio(warmupCtx, warmupTr, nil, warmupSidecar, func(c *KitClient) (string, error) {
					return mode.send(warmupCtx, c)
				}); err != nil {
					transport.CloseIdleConnections()
					staleSrv.Close()
					healthySrv.Close()
					t.Fatalf("round %d warmup failed: %v", round, err)
				}
				select {
				case <-idleReady:
				case <-time.After(2 * time.Second):
					transport.CloseIdleConnections()
					staleSrv.Close()
					healthySrv.Close()
					t.Fatalf("round %d timed out waiting for idle keep-alive connection", round)
				}

				staleConnMu.Lock()
				conn := staleConn
				staleConnMu.Unlock()
				if conn == nil {
					transport.CloseIdleConnections()
					staleSrv.Close()
					healthySrv.Close()
					t.Fatalf("round %d expected wrapped keep-alive conn", round)
				}
				conn.failWrites.Store(true)

				var getConnCalls atomic.Int32
				var reusedGotConn atomic.Int32
				var wroteReqErrs atomic.Int32
				reqCtx := httptrace.WithClientTrace(t.Context(), &httptrace.ClientTrace{
					GetConn: func(string) {
						getConnCalls.Add(1)
					},
					GotConn: func(info httptrace.GotConnInfo) {
						if info.Reused {
							reusedGotConn.Add(1)
						}
					},
					WroteRequest: func(info httptrace.WroteRequestInfo) {
						if info.Err != nil {
							wroteReqErrs.Add(1)
						}
					},
				})

				client := &http.Client{Timeout: 120 * time.Millisecond, Transport: transport}
				sidecar := &switchableAudioSidecar{initialURL: staleSrv.URL, restartURL: healthySrv.URL, keyFile: keyFile}
				tr := newAudioTransport(nil, nil, nil, client, mode.failure)
				got, err := runAudio(reqCtx, tr, nil, sidecar, func(c *KitClient) (string, error) {
					return mode.send(reqCtx, c)
				})

				transport.CloseIdleConnections()
				staleSrv.Close()
				healthySrv.Close()

				if err != nil {
					t.Fatalf("round %d expected safe recovery after reused-socket EPIPE + redial timeout, got err=%v (reusedGotConn=%d wroteReqErrs=%d getConnCalls=%d failedWrites=%d staleRedials=%d restarts=%d healthyPosts=%d)",
						round, err, reusedGotConn.Load(), wroteReqErrs.Load(), getConnCalls.Load(), conn.failedWrites.Load(), staleRedials.Load(), sidecar.restarts.Load(), healthyPosts.Load())
				}
				if got != mode.want {
					t.Fatalf("round %d got=%q, want %q", round, got, mode.want)
				}
				if reusedGotConn.Load() == 0 || conn.failedWrites.Load() == 0 || wroteReqErrs.Load() == 0 {
					t.Fatalf("round %d did not exercise reused-socket EPIPE path: reusedGotConn=%d failedWrites=%d wroteReqErrs=%d",
						round, reusedGotConn.Load(), conn.failedWrites.Load(), wroteReqErrs.Load())
				}
				if staleRedials.Load() != 1 || getConnCalls.Load() < 2 {
					t.Fatalf("round %d expected 1 internal redial after EPIPE, got staleRedials=%d getConnCalls=%d",
						round, staleRedials.Load(), getConnCalls.Load())
				}
				if stalePosts.Load() != 1 {
					t.Fatalf("round %d staleSrv posts=%d, want 1 (warmup only, 0 during EPIPE attempt)", round, stalePosts.Load())
				}
				if sidecar.restarts.Load() != 1 || healthyPosts.Load() != 1 {
					t.Fatalf("round %d restarts=%d healthyPosts=%d, want 1 and 1", round, sidecar.restarts.Load(), healthyPosts.Load())
				}
			}
		})

		t.Run(mode.name+"_epipe_redial_then_header_timeout_never_replays", func(t *testing.T) {
			var stalePosts atomic.Int32
			var slowBytes atomic.Int64
			var slowPosts atomic.Int32
			releaseSlow := make(chan struct{})

			staleSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if r.URL.Path != mode.path {
					http.NotFound(w, r)
					return
				}
				n := stalePosts.Add(1)
				if n == 1 {
					if mode.path == kitASR {
						w.Header().Set("Content-Type", "application/json")
						_, _ = io.WriteString(w, `{"text":"warmup","model":"whisper","requested_device":"cpu"}`)
						return
					}
					w.Header().Set("Content-Type", "audio/wav")
					_, _ = w.Write(validWAV)
					return
				}
				// Redialed fresh connection actually delivered the POST; stall before headers.
				slowBytes.Add(int64(len(body)))
				slowPosts.Add(1)
				select {
				case <-r.Context().Done():
				case <-releaseSlow:
				}
			}))
			defer func() {
				close(releaseSlow)
				staleSrv.Close()
			}()

			var staleDialCount atomic.Int32
			var staleConnMu sync.Mutex
			var staleConn *epipeAfterIdleConn
			baseDialer := &net.Dialer{Timeout: time.Second}
			transport := &http.Transport{
				Proxy:                 nil,
				DisableKeepAlives:     false,
				ResponseHeaderTimeout: 60 * time.Millisecond,
				DialContext: func(dctx context.Context, network, addr string) (net.Conn, error) {
					raw, err := baseDialer.DialContext(dctx, network, addr)
					if err != nil {
						return nil, err
					}
					if staleDialCount.Add(1) == 1 {
						wrapped := &epipeAfterIdleConn{Conn: raw}
						staleConnMu.Lock()
						staleConn = wrapped
						staleConnMu.Unlock()
						return wrapped, nil
					}
					return raw, nil
				},
			}
			defer transport.CloseIdleConnections()

			idleReady := make(chan struct{}, 1)
			warmupCtx := httptrace.WithClientTrace(t.Context(), &httptrace.ClientTrace{
				PutIdleConn: func(err error) {
					if err == nil {
						select {
						case idleReady <- struct{}{}:
						default:
						}
					}
				},
			})
			client := &http.Client{Timeout: 5 * time.Second, Transport: transport}
			sidecar := &switchableAudioSidecar{initialURL: staleSrv.URL, restartURL: staleSrv.URL, keyFile: keyFile}
			tr := newAudioTransport(nil, nil, nil, client, mode.failure)

			if _, err := runAudio(warmupCtx, tr, nil, sidecar, func(c *KitClient) (string, error) {
				return mode.send(warmupCtx, c)
			}); err != nil {
				t.Fatalf("warmup failed: %v", err)
			}
			select {
			case <-idleReady:
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for idle keep-alive connection")
			}

			staleConnMu.Lock()
			conn := staleConn
			staleConnMu.Unlock()
			conn.failWrites.Store(true)

			_, err := runAudio(t.Context(), tr, nil, sidecar, func(c *KitClient) (string, error) {
				return mode.send(t.Context(), c)
			})
			if err == nil {
				t.Fatal("expected header timeout error after redialed fresh connection wrote POST")
			}
			if conn.failedWrites.Load() == 0 || staleDialCount.Load() != 2 {
				t.Fatalf("expected stale EPIPE + 1 fresh redial, got failedWrites=%d dials=%d", conn.failedWrites.Load(), staleDialCount.Load())
			}
			if slowBytes.Load() == 0 || slowPosts.Load() != 1 {
				t.Fatalf("expected exactly 1 delivered POST after redial, got slowPosts=%d slowBytes=%d", slowPosts.Load(), slowBytes.Load())
			}
			if sidecar.restarts.Load() != 0 {
				t.Fatalf("restarts=%d, want 0 (must never replay after redialed connection wrote request)", sidecar.restarts.Load())
			}
		})

		t.Run(mode.name+"_reused_conn_header_timeout_never_replays", func(t *testing.T) {
			var posts atomic.Int32
			release := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.ReadAll(r.Body)
				if r.URL.Path != mode.path {
					http.NotFound(w, r)
					return
				}
				if posts.Add(1) == 1 {
					if mode.path == kitASR {
						w.Header().Set("Content-Type", "application/json")
						_, _ = io.WriteString(w, `{"text":"warmup","model":"whisper","requested_device":"cpu"}`)
						return
					}
					w.Header().Set("Content-Type", "audio/wav")
					_, _ = w.Write(validWAV)
					return
				}
				select {
				case <-r.Context().Done():
				case <-release:
				}
			}))
			defer func() {
				close(release)
				srv.Close()
			}()

			transport := &http.Transport{
				Proxy:                 nil,
				DisableKeepAlives:     false,
				ResponseHeaderTimeout: 60 * time.Millisecond,
			}
			defer transport.CloseIdleConnections()
			client := &http.Client{Timeout: 5 * time.Second, Transport: transport}
			sidecar := &switchableAudioSidecar{initialURL: srv.URL, restartURL: srv.URL, keyFile: keyFile}
			tr := newAudioTransport(nil, nil, nil, client, mode.failure)

			idleReady := make(chan struct{}, 1)
			warmupCtx := httptrace.WithClientTrace(t.Context(), &httptrace.ClientTrace{
				PutIdleConn: func(err error) {
					if err == nil {
						select {
						case idleReady <- struct{}{}:
						default:
						}
					}
				},
			})
			if _, err := runAudio(warmupCtx, tr, nil, sidecar, func(c *KitClient) (string, error) {
				return mode.send(warmupCtx, c)
			}); err != nil {
				t.Fatalf("warmup failed: %v", err)
			}
			select {
			case <-idleReady:
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for idle keep-alive connection")
			}

			var reused atomic.Bool
			reqCtx := httptrace.WithClientTrace(t.Context(), &httptrace.ClientTrace{
				GotConn: func(info httptrace.GotConnInfo) {
					if info.Reused {
						reused.Store(true)
					}
				},
			})
			_, err := runAudio(reqCtx, tr, nil, sidecar, func(c *KitClient) (string, error) {
				return mode.send(reqCtx, c)
			})
			if err == nil {
				t.Fatal("expected response header timeout on reused connection")
			}
			if !reused.Load() {
				t.Fatal("expected second request to reuse keep-alive connection")
			}
			if posts.Load() != 2 {
				t.Fatalf("total posts=%d, want 2 (1 warmup + 1 timed-out, 0 replays)", posts.Load())
			}
			if sidecar.restarts.Load() != 0 {
				t.Fatalf("restarts=%d, want 0", sidecar.restarts.Load())
			}
		})
	}

	t.Run("canceled_ctx_during_epipe_redial_skips_restart", func(t *testing.T) {
		var healthyPosts atomic.Int32
		staleSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"text":"warmup","model":"whisper","requested_device":"cpu"}`)
		}))
		defer staleSrv.Close()
		healthySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.ReadAll(r.Body)
			healthyPosts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"text":"should-not-run","model":"whisper","requested_device":"cpu"}`)
		}))
		defer healthySrv.Close()

		staleAddr := staleSrv.Listener.Addr().String()
		var staleDialCount atomic.Int32
		var staleConnMu sync.Mutex
		var staleConn *epipeAfterIdleConn
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		baseDialer := &net.Dialer{Timeout: time.Second}
		transport := &http.Transport{
			Proxy:             nil,
			DisableKeepAlives: false,
			DialContext: func(dctx context.Context, network, addr string) (net.Conn, error) {
				if addr == staleAddr {
					if staleDialCount.Add(1) == 1 {
						raw, err := baseDialer.DialContext(dctx, network, addr)
						if err != nil {
							return nil, err
						}
						wrapped := &epipeAfterIdleConn{Conn: raw}
						staleConnMu.Lock()
						staleConn = wrapped
						staleConnMu.Unlock()
						return wrapped, nil
					}
					cancel()
					<-dctx.Done()
					return nil, dctx.Err()
				}
				return baseDialer.DialContext(dctx, network, addr)
			},
		}
		defer transport.CloseIdleConnections()

		idleReady := make(chan struct{}, 1)
		warmupCtx := httptrace.WithClientTrace(t.Context(), &httptrace.ClientTrace{
			PutIdleConn: func(err error) {
				if err == nil {
					select {
					case idleReady <- struct{}{}:
					default:
					}
				}
			},
		})
		warmupClient := &http.Client{Timeout: 2 * time.Second, Transport: transport}
		sidecar := &switchableAudioSidecar{initialURL: staleSrv.URL, restartURL: healthySrv.URL, keyFile: keyFile}
		warmupTr := newAudioTransport(nil, nil, nil, warmupClient, transcriptionFailure)
		speech := &SpeechLibrary{}
		if _, err := runAudio(warmupCtx, warmupTr, nil, sidecar, func(c *KitClient) (SpeechTranscribeResult, error) {
			return speech.postKitTranscription(warmupCtx, c, []byte("RIFF"), SpeechTranscribeRequest{ModelID: "whisper"})
		}); err != nil {
			t.Fatalf("warmup failed: %v", err)
		}
		select {
		case <-idleReady:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for idle keep-alive connection")
		}

		staleConnMu.Lock()
		staleConn.failWrites.Store(true)
		staleConnMu.Unlock()

		client := &http.Client{Timeout: 2 * time.Second, Transport: transport}
		tr := newAudioTransport(nil, nil, nil, client, transcriptionFailure)
		_, err := runAudio(ctx, tr, nil, sidecar, func(c *KitClient) (SpeechTranscribeResult, error) {
			return speech.postKitTranscription(ctx, c, []byte("RIFF"), SpeechTranscribeRequest{ModelID: "whisper"})
		})
		if err == nil {
			t.Fatal("expected cancellation error during EPIPE redial")
		}
		if sidecar.restarts.Load() != 0 || healthyPosts.Load() != 0 {
			t.Fatalf("restarts=%d healthyPosts=%d, want 0 and 0 when caller ctx is canceled", sidecar.restarts.Load(), healthyPosts.Load())
		}
	})
}

func TestKitAudioDispatchTrackerPerAttemptSemantics(t *testing.T) {
	t.Parallel()
	t.Run("reused_epipe_then_getconn_redial_clears_provisional_state", func(t *testing.T) {
		var tracker audioDispatchTracker
		body1 := tracker.wrapBody(io.NopCloser(bytes.NewReader([]byte("payload"))))

		tracker.onGetConn()
		tracker.onGotConn(httptrace.GotConnInfo{Reused: true, WasIdle: true})
		tracker.markAttemptWrite()
		buf := make([]byte, 4)
		if n, err := body1.Read(buf); err != nil || n == 0 {
			t.Fatalf("body1.Read n=%d err=%v", n, err)
		}
		if !tracker.mayHaveDispatched() {
			t.Fatal("expected provisional dispatch to be true while reused attempt is active")
		}

		// Go's Transport rewinds the body and starts a fresh redial via GetConn.
		body2 := tracker.wrapBody(io.NopCloser(bytes.NewReader([]byte("payload"))))
		tracker.onGetConn()
		if tracker.mayHaveDispatched() {
			t.Fatal("expected GetConn redial after failed reused attempt to clear provisional state")
		}

		// Late straggler callbacks from the aborted reused attempt while dialing must not poison the fresh dial.
		tracker.markAttemptWrite()
		_, _ = body1.Read(buf)
		if tracker.mayHaveDispatched() {
			t.Fatal("expected late callbacks during fresh dial to be ignored")
		}

		// Once the fresh connection connects and writes, dispatch becomes irreversible.
		tracker.onGotConn(httptrace.GotConnInfo{Reused: false})
		if n, err := body2.Read(buf); err != nil || n == 0 {
			t.Fatalf("body2.Read n=%d err=%v", n, err)
		}
		if !tracker.mayHaveDispatched() {
			t.Fatal("expected dispatch to be true after fresh attempt reads body")
		}
		tracker.onGetConn()
		if !tracker.mayHaveDispatched() {
			t.Fatal("non-reused write evidence must never be cleared by a subsequent GetConn")
		}
	})

	t.Run("reused_first_response_byte_is_irreversible", func(t *testing.T) {
		var tracker audioDispatchTracker
		tracker.onGetConn()
		tracker.onGotConn(httptrace.GotConnInfo{Reused: true, WasIdle: true})
		tracker.markAttemptWrite()
		tracker.markConfirmed()
		tracker.onGetConn()
		if !tracker.mayHaveDispatched() {
			t.Fatal("GotFirstResponseByte confirmation must never be cleared")
		}
	})

	t.Run("non_reused_write_failure_is_never_cleared", func(t *testing.T) {
		var tracker audioDispatchTracker
		tracker.onGetConn()
		tracker.onGotConn(httptrace.GotConnInfo{Reused: false})
		tracker.markAttemptWrite()
		tracker.onGetConn()
		if !tracker.mayHaveDispatched() {
			t.Fatal("non-reused write must remain confirmed across GetConn")
		}
	})
}

func TestKitAudioReusedConnWroteRequestConfirmedNeverReplaysASRAndTTS(t *testing.T) {
	t.Parallel()
	keyFile := writeTestSidecarKeyFile(t)
	validWAV := []byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00")

	audioModes := []struct {
		name    string
		path    string
		failure func(string, string) error
		send    func(ctx context.Context, c *KitClient) (string, error)
		want    string
	}{
		{
			name:    "asr",
			path:    kitASR,
			failure: transcriptionFailure,
			send: func(ctx context.Context, c *KitClient) (string, error) {
				s := &SpeechLibrary{}
				res, err := s.postKitTranscription(ctx, c, []byte("RIFF-asr-audio"), SpeechTranscribeRequest{ModelID: "whisper"})
				if err != nil {
					return "", err
				}
				return res.Text, nil
			},
			want: "recovered-after-epipe",
		},
		{
			name:    "tts",
			path:    kitTTS,
			failure: synthesisFailure,
			send: func(ctx context.Context, c *KitClient) (string, error) {
				res, err := c.postSynthesis(ctx, TtsSynthesizeRequest{Input: "hello reused wrote request"})
				if err != nil {
					return "", err
				}
				if res.AudioWavBase64 == "" {
					return "", errors.New("empty audio wav")
				}
				return "wav-ok", nil
			},
			want: "wav-ok",
		},
	}

	retryDialModes := []struct {
		name          string
		clientTimeout time.Duration
		dialSecond    func(baseDialer *net.Dialer, dctx context.Context, network, addr, closedAddr string) (net.Conn, error)
		validateErr   func(t *testing.T, round int, err error)
	}{
		{
			name:          "client_timeout",
			clientTimeout: 120 * time.Millisecond,
			dialSecond: func(_ *net.Dialer, dctx context.Context, _, _, _ string) (net.Conn, error) {
				<-dctx.Done()
				return nil, dctx.Err()
			},
			validateErr: func(_ *testing.T, _ int, _ error) {},
		},
		{
			name:          "expired_dialer_deadline",
			clientTimeout: 2 * time.Second,
			dialSecond: func(_ *net.Dialer, dctx context.Context, network, addr, _ string) (net.Conn, error) {
				expiredDialer := &net.Dialer{Deadline: time.Now().Add(-time.Second)}
				return expiredDialer.DialContext(dctx, network, addr)
			},
			validateErr: func(t *testing.T, round int, err error) {
				t.Helper()
				var op *net.OpError
				if !errors.As(err, &op) || op.Op != "dial" || !op.Timeout() {
					t.Fatalf("round %d expected net.OpError dial timeout, got %T (%v)", round, err, err)
				}
			},
		},
		{
			name:          "closed_listener_econnrefused",
			clientTimeout: 2 * time.Second,
			dialSecond: func(baseDialer *net.Dialer, dctx context.Context, network, _, closedAddr string) (net.Conn, error) {
				return baseDialer.DialContext(dctx, network, closedAddr)
			},
			validateErr: func(t *testing.T, round int, err error) {
				t.Helper()
				var op *net.OpError
				if !errors.As(err, &op) || op.Op != "dial" || op.Timeout() {
					t.Fatalf("round %d expected non-timeout net.OpError dial (ECONNREFUSED), got %T (%v)", round, err, err)
				}
			},
		},
	}

	for _, mode := range audioModes {
		for _, dialMode := range retryDialModes {
			t.Run(mode.name+"_reused_wrote_request_ok_retrying_transport_"+dialMode.name+"_no_replay_3x", func(t *testing.T) {
				for round := range 3 {
					var primaryPosts atomic.Int32
					var replayPosts atomic.Int32
					closedAddr := strings.TrimPrefix(closedLoopbackURL(t), "http://")

					primarySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						_, _ = io.ReadAll(r.Body)
						if r.URL.Path != mode.path {
							http.NotFound(w, r)
							return
						}
						if primaryPosts.Add(1) == 1 {
							if mode.path == kitASR {
								w.Header().Set("Content-Type", "application/json")
								_, _ = io.WriteString(w, `{"text":"warmup","model":"whisper","requested_device":"cpu"}`)
								return
							}
							w.Header().Set("Content-Type", "audio/wav")
							_, _ = w.Write(validWAV)
							return
						}
						// Request #2 arrived on the reused connection and finished writing
						// its full body. Drop the socket before any response byte so
						// WroteRequest(Err == nil) fired while GotFirstResponseByte never does.
						if hj, ok := w.(http.Hijacker); ok {
							if conn, _, err := hj.Hijack(); err == nil {
								_ = conn.Close()
								return
							}
						}
						w.WriteHeader(http.StatusInternalServerError)
					}))

					replaySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						_, _ = io.ReadAll(r.Body)
						if r.URL.Path != mode.path {
							http.NotFound(w, r)
							return
						}
						replayPosts.Add(1)
						if mode.path == kitASR {
							w.Header().Set("Content-Type", "application/json")
							_, _ = io.WriteString(w, `{"text":"duplicate-replay","model":"whisper","requested_device":"cpu"}`)
							return
						}
						w.Header().Set("Content-Type", "audio/wav")
						_, _ = w.Write(validWAV)
					}))

					primaryAddr := primarySrv.Listener.Addr().String()
					var primaryDialCount atomic.Int32
					var retryDials atomic.Int32
					baseDialer := &net.Dialer{Timeout: time.Second}

					baseTransport := &http.Transport{
						Proxy:             nil,
						DisableKeepAlives: false,
						DialContext: func(dctx context.Context, network, addr string) (net.Conn, error) {
							if addr == primaryAddr {
								if primaryDialCount.Add(1) == 1 {
									return baseDialer.DialContext(dctx, network, addr)
								}
								retryDials.Add(1)
								return dialMode.dialSecond(baseDialer, dctx, network, addr, closedAddr)
							}
							return baseDialer.DialContext(dctx, network, addr)
						},
					}

					// Warm up an idle keep-alive connection to primarySrv.
					idleReady := make(chan struct{}, 1)
					warmupCtx := httptrace.WithClientTrace(t.Context(), &httptrace.ClientTrace{
						PutIdleConn: func(err error) {
							if err == nil {
								select {
								case idleReady <- struct{}{}:
								default:
								}
							}
						},
					})
					warmupClient := &http.Client{Timeout: 2 * time.Second, Transport: baseTransport}
					warmupSidecar := &switchableAudioSidecar{initialURL: primarySrv.URL, restartURL: replaySrv.URL, keyFile: keyFile}
					warmupTr := newAudioTransport(nil, nil, nil, warmupClient, mode.failure)
					if _, err := runAudio(warmupCtx, warmupTr, nil, warmupSidecar, func(c *KitClient) (string, error) {
						return mode.send(warmupCtx, c)
					}); err != nil {
						baseTransport.CloseIdleConnections()
						primarySrv.Close()
						replaySrv.Close()
						t.Fatalf("round %d warmup failed: %v", round, err)
					}
					select {
					case <-idleReady:
					case <-time.After(2 * time.Second):
						baseTransport.CloseIdleConnections()
						primarySrv.Close()
						replaySrv.Close()
						t.Fatalf("round %d timed out waiting for idle keep-alive connection", round)
					}

					var retryTriggered atomic.Bool
					retryingTransport := abortRoundTripFunc(func(req *http.Request) (*http.Response, error) {
						resp, err := baseTransport.RoundTrip(req)
						if err == nil || !retryTriggered.CompareAndSwap(false, true) {
							return resp, err
						}
						if req.GetBody != nil {
							rewound, getErr := req.GetBody()
							if getErr != nil {
								return nil, getErr
							}
							req = req.Clone(req.Context())
							req.Body = rewound
						}
						return baseTransport.RoundTrip(req)
					})

					var getConnCalls atomic.Int32
					var reusedGotConn atomic.Int32
					var wroteReqOK atomic.Int32
					var gotFirstRespByte atomic.Int32
					reqCtx := httptrace.WithClientTrace(t.Context(), &httptrace.ClientTrace{
						GetConn: func(string) {
							getConnCalls.Add(1)
						},
						GotConn: func(info httptrace.GotConnInfo) {
							if info.Reused {
								reusedGotConn.Add(1)
							}
						},
						WroteRequest: func(info httptrace.WroteRequestInfo) {
							if info.Err == nil {
								wroteReqOK.Add(1)
							}
						},
						GotFirstResponseByte: func() {
							gotFirstRespByte.Add(1)
						},
					})

					client := &http.Client{Timeout: dialMode.clientTimeout, Transport: retryingTransport}
					sidecar := &switchableAudioSidecar{initialURL: primarySrv.URL, restartURL: replaySrv.URL, keyFile: keyFile}
					tr := newAudioTransport(nil, nil, nil, client, mode.failure)
					_, err := runAudio(reqCtx, tr, nil, sidecar, func(c *KitClient) (string, error) {
						return mode.send(reqCtx, c)
					})

					baseTransport.CloseIdleConnections()
					primarySrv.Close()
					replaySrv.Close()

					if err == nil {
						t.Fatalf("round %d expected %s error without sidecar restart/replay, got nil (restarts=%d primaryPosts=%d replayPosts=%d)",
							round, dialMode.name, sidecar.restarts.Load(), primaryPosts.Load(), replayPosts.Load())
					}
					dialMode.validateErr(t, round, err)
					if reusedGotConn.Load() == 0 || wroteReqOK.Load() == 0 {
						t.Fatalf("round %d did not exercise reused WroteRequest(Err==nil) path: reusedGotConn=%d wroteReqOK=%d",
							round, reusedGotConn.Load(), wroteReqOK.Load())
					}
					if gotFirstRespByte.Load() != 0 {
						t.Fatalf("round %d expected 0 GotFirstResponseByte callbacks, got %d", round, gotFirstRespByte.Load())
					}
					if getConnCalls.Load() < 2 || retryDials.Load() != 1 {
						t.Fatalf("round %d expected injected retrying RoundTripper to invoke GetConn again before %s: getConnCalls=%d retryDials=%d",
							round, dialMode.name, getConnCalls.Load(), retryDials.Load())
					}
					if primaryPosts.Load() != 2 {
						t.Fatalf("round %d primaryPosts=%d, want 2 (1 warmup + 1 real POST)", round, primaryPosts.Load())
					}
					if replayPosts.Load() != 0 || sidecar.restarts.Load() != 0 {
						t.Fatalf("round %d duplicate replay detected after WroteRequest.Err==nil (%s): restarts=%d replayPosts=%d, want 0 and 0",
							round, dialMode.name, sidecar.restarts.Load(), replayPosts.Load())
					}
				}
			})
		}

		t.Run(mode.name+"_synthetic_retrying_roundtripper_wrote_request_err_nil_vs_epipe", func(t *testing.T) {
			t.Run("wrote_request_nil_err_then_getconn_timeout_never_replays", func(t *testing.T) {
				pipeClient, pipeServer := net.Pipe()
				defer func() {
					_ = pipeClient.Close()
					_ = pipeServer.Close()
				}()
				var roundTrips atomic.Int32
				rt := abortRoundTripFunc(func(req *http.Request) (*http.Response, error) {
					roundTrips.Add(1)
					trace := httptrace.ContextClientTrace(req.Context())
					if trace != nil {
						if trace.GetConn != nil {
							trace.GetConn(req.URL.Host)
						}
						if trace.GotConn != nil {
							trace.GotConn(httptrace.GotConnInfo{Conn: pipeClient, Reused: true, WasIdle: true})
						}
						if trace.WroteHeaderField != nil {
							trace.WroteHeaderField("Content-Type", []string{req.Header.Get("Content-Type")})
						}
						if trace.WroteHeaders != nil {
							trace.WroteHeaders()
						}
					}
					if req.Body != nil {
						_, _ = io.ReadAll(req.Body)
						_ = req.Body.Close()
					}
					if trace != nil {
						if trace.WroteRequest != nil {
							trace.WroteRequest(httptrace.WroteRequestInfo{Err: nil})
						}
						// Custom retrying RoundTripper invokes GetConn again before Client.Timeout fires.
						if trace.GetConn != nil {
							trace.GetConn(req.URL.Host)
						}
					}
					<-req.Context().Done()
					return nil, req.Context().Err()
				})

				client := &http.Client{Timeout: 40 * time.Millisecond, Transport: rt}
				sidecar := &switchableAudioSidecar{initialURL: "http://127.0.0.1:18090", restartURL: "http://127.0.0.1:18091", keyFile: keyFile}
				tr := newAudioTransport(nil, nil, nil, client, mode.failure)
				_, err := runAudio(t.Context(), tr, nil, sidecar, func(c *KitClient) (string, error) {
					return mode.send(t.Context(), c)
				})
				if err == nil {
					t.Fatal("expected Client.Timeout error without sidecar restart")
				}
				if roundTrips.Load() != 1 || sidecar.restarts.Load() != 0 {
					t.Fatalf("roundTrips=%d restarts=%d, want 1 and 0 after WroteRequest.Err==nil", roundTrips.Load(), sidecar.restarts.Load())
				}
			})

			t.Run("wrote_request_epipe_err_then_getconn_timeout_recovers", func(t *testing.T) {
				pipeClient, pipeServer := net.Pipe()
				defer func() {
					_ = pipeClient.Close()
					_ = pipeServer.Close()
				}()
				var roundTrips atomic.Int32
				rt := abortRoundTripFunc(func(req *http.Request) (*http.Response, error) {
					attempt := roundTrips.Add(1)
					if attempt == 1 {
						trace := httptrace.ContextClientTrace(req.Context())
						if trace != nil {
							if trace.GetConn != nil {
								trace.GetConn(req.URL.Host)
							}
							if trace.GotConn != nil {
								trace.GotConn(httptrace.GotConnInfo{Conn: pipeClient, Reused: true, WasIdle: true})
							}
							if trace.WroteHeaderField != nil {
								trace.WroteHeaderField("Content-Type", []string{req.Header.Get("Content-Type")})
							}
							if trace.WroteHeaders != nil {
								trace.WroteHeaders()
							}
						}
						if req.Body != nil {
							_, _ = io.ReadAll(req.Body)
							_ = req.Body.Close()
						}
						if trace != nil {
							if trace.WroteRequest != nil {
								trace.WroteRequest(httptrace.WroteRequestInfo{Err: syscall.EPIPE})
							}
							if trace.GetConn != nil {
								trace.GetConn(req.URL.Host)
							}
						}
						<-req.Context().Done()
						return nil, req.Context().Err()
					}
					if req.Body != nil {
						_, _ = io.ReadAll(req.Body)
						_ = req.Body.Close()
					}
					if mode.path == kitASR {
						return &http.Response{
							StatusCode: http.StatusOK,
							Header:     http.Header{"Content-Type": []string{"application/json"}},
							Body:       io.NopCloser(strings.NewReader(`{"text":"recovered-after-epipe","model":"whisper","requested_device":"cpu"}`)),
						}, nil
					}
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"audio/wav"}},
						Body:       io.NopCloser(bytes.NewReader(validWAV)),
					}, nil
				})

				client := &http.Client{Timeout: 40 * time.Millisecond, Transport: rt}
				sidecar := &switchableAudioSidecar{initialURL: "http://127.0.0.1:18090", restartURL: "http://127.0.0.1:18091", keyFile: keyFile}
				tr := newAudioTransport(nil, nil, nil, client, mode.failure)
				got, err := runAudio(t.Context(), tr, nil, sidecar, func(c *KitClient) (string, error) {
					return mode.send(t.Context(), c)
				})
				if err != nil {
					t.Fatalf("expected safe recovery after WroteRequest.Err!=nil + GetConn timeout, got err=%v", err)
				}
				if got != mode.want || roundTrips.Load() != 2 || sidecar.restarts.Load() != 1 {
					t.Fatalf("got=%q roundTrips=%d restarts=%d, want %q / 2 / 1", got, roundTrips.Load(), sidecar.restarts.Load(), mode.want)
				}
			})
		})
	}
}
