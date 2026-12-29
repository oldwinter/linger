package localmodels

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
)

func sendRawLoopbackRequest(t *testing.T, addr, method, wire string) (*http.Response, string, time.Duration) {
	t.Helper()
	conn, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		t.Fatalf("dial %s: %v", addr, err)
	}
	defer func() { _ = conn.Close() }()

	start := time.Now()
	if _, err := io.WriteString(conn, wire); err != nil {
		t.Fatalf("write wire request: %v", err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: method})
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("ReadResponse after %v: %v", elapsed, err)
	}
	bodyBytes, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp, string(bodyBytes), elapsed
}

func makeR9StrictAirlockConfig() *privacy.AirlockConfig {
	policyCfg := privacy.DefaultPolicyConfig()
	policyCfg.Mode = privacy.PolicyModeStrict
	return &privacy.AirlockConfig{
		Detector: privacy.NewHybridDetector(privacy.DetectorConfig{EnableHighEntropy: true}),
		Policy:   privacy.NewPolicyEngine(policyCfg),
		Vault:    privacy.NewVault(privacy.VaultConfig{}),
	}
}

func TestByokProxyAirlockIssue3120R9FramedReadOnlyAndStalledEarlyRejects(t *testing.T) {
	t.Parallel()

	var upstreamCalls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = io.WriteString(w, `{"object":"list","data":[]}`)
		}
	}))
	defer upstream.Close()

	creds := ByokCredentials{
		Protocol: "openai-chat",
		BaseURL:  upstream.URL,
		Path:     "/v1",
		Endpoint: "/chat/completions",
		APIKey:   "sk-test-byok-r9",
		ModelID:  "gpt-5",
	}
	proxy, err := startByokPathProxyWithAirlock(creds, nil, makeR9StrictAirlockConfig())
	if err != nil {
		t.Fatalf("startByokPathProxyWithAirlock: %v", err)
	}
	defer proxy.Close()

	if proxy.server.ReadTimeout != 30*time.Second || proxy.server.WriteTimeout != 0 {
		t.Fatalf("byok server timeouts: ReadTimeout=%v WriteTimeout=%v, want 30s/0",
			proxy.server.ReadTimeout, proxy.server.WriteTimeout)
	}

	prefix := "/p/" + proxy.capabilityToken
	cases := []struct {
		name       string
		method     string
		path       string
		extraHdr   string
		wantStatus int
		wantSubstr string
	}{
		{"stalled_chunked_get_models_403", http.MethodGet, prefix + "/v1/models", "Transfer-Encoding: chunked\r\n", http.StatusForbidden, "PRIVACY_AIRLOCK_BODY_NOT_ALLOWED"},
		{"stalled_chunked_head_models_403", http.MethodHead, prefix + "/v1/models", "Transfer-Encoding: chunked\r\n", http.StatusForbidden, ""},
		{"stalled_cl_get_models_403", http.MethodGet, prefix + "/v1/models", "Content-Length: 6\r\n", http.StatusForbidden, "PRIVACY_AIRLOCK_BODY_NOT_ALLOWED"},
		{"stalled_chunked_get_chat_405", http.MethodGet, prefix + "/v1/chat/completions", "Transfer-Encoding: chunked\r\n", http.StatusMethodNotAllowed, ""},
		{"stalled_chunked_post_bad_ct_415", http.MethodPost, prefix + "/v1/chat/completions", "Content-Type: text/plain\r\nTransfer-Encoding: chunked\r\n", http.StatusUnsupportedMediaType, "PRIVACY_AIRLOCK_UNSUPPORTED_MEDIA_TYPE"},
	}

	for _, tc := range cases {
		wire := fmt.Sprintf("%s %s HTTP/1.1\r\nHost: %s\r\n%s\r\n", tc.method, tc.path, proxy.addr, tc.extraHdr)
		resp, body, elapsed := sendRawLoopbackRequest(t, proxy.addr, tc.method, wire)
		if resp.StatusCode != tc.wantStatus || !resp.Close || elapsed >= 100*time.Millisecond {
			t.Fatalf("byok %s: status=%d resp.Close=%v elapsed=%v body=%q, want %d/true/<100ms",
				tc.name, resp.StatusCode, resp.Close, elapsed, body, tc.wantStatus)
		}
		if tc.wantSubstr != "" && !strings.Contains(body, tc.wantSubstr) {
			t.Fatalf("byok %s: body=%q missing %q", tc.name, body, tc.wantSubstr)
		}
	}
	if upstreamCalls.Load() != 0 {
		t.Fatalf("byok stalled/framed rejects invoked upstream %d times, want 0", upstreamCalls.Load())
	}

	for _, method := range []string{http.MethodGet, http.MethodHead} {
		wire := fmt.Sprintf("%s %s/v1/models HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n", method, prefix, proxy.addr)
		resp, body, _ := sendRawLoopbackRequest(t, proxy.addr, method, wire)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("byok normal empty %s /v1/models: status=%d body=%q, want 200", method, resp.StatusCode, body)
		}
	}
	if upstreamCalls.Load() != 2 {
		t.Fatalf("byok normal empty GET+HEAD upstreamCalls=%d, want 2", upstreamCalls.Load())
	}
}

func TestExternalGatewayProxyAirlockIssue3120R9FramedReadOnlyAndStalledEarlyRejects(t *testing.T) {
	t.Parallel()

	var upstreamCalls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = io.WriteString(w, `{"object":"list","data":[]}`)
		}
	}))
	defer upstream.Close()

	provider := &extgwStubAirlockProvider{
		active: true,
		cfg:    makeR9StrictAirlockConfig(),
	}

	proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
		UpstreamPort: serverPort(t, upstream),
		Airlock:      provider,
	})
	if err != nil {
		t.Fatalf("StartExternalGatewayProxy: %v", err)
	}
	defer proxy.Close()

	if proxy.server.ReadTimeout != 30*time.Second || proxy.server.WriteTimeout != 0 {
		t.Fatalf("extgw server timeouts: ReadTimeout=%v WriteTimeout=%v, want 30s/0",
			proxy.server.ReadTimeout, proxy.server.WriteTimeout)
	}

	lease, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{
		ShortAgentID:          "dsh-r9-boundary",
		ConversationSessionID: "conv-r9-boundary",
	})
	if err != nil {
		t.Fatalf("RegisterOperation: %v", err)
	}
	defer lease.Revoke()

	prefix := "/p/" + lease.CapabilityToken()
	cases := []struct {
		name       string
		method     string
		path       string
		extraHdr   string
		wantStatus int
		wantSubstr string
	}{
		{"stalled_chunked_get_models_403", http.MethodGet, prefix + "/v1/models", "Transfer-Encoding: chunked\r\n", http.StatusForbidden, "PRIVACY_AIRLOCK_BODY_NOT_ALLOWED"},
		{"stalled_chunked_head_models_403", http.MethodHead, prefix + "/v1/models", "Transfer-Encoding: chunked\r\n", http.StatusForbidden, ""},
		{"stalled_cl_get_models_403", http.MethodGet, prefix + "/v1/models", "Content-Length: 6\r\n", http.StatusForbidden, "PRIVACY_AIRLOCK_BODY_NOT_ALLOWED"},
		{"stalled_chunked_get_chat_405", http.MethodGet, prefix + "/v1/chat/completions", "Transfer-Encoding: chunked\r\n", http.StatusMethodNotAllowed, ""},
		{"stalled_chunked_post_bad_ct_415", http.MethodPost, prefix + "/v1/chat/completions", "Content-Type: text/plain\r\nTransfer-Encoding: chunked\r\n", http.StatusUnsupportedMediaType, "PRIVACY_AIRLOCK_UNSUPPORTED_MEDIA_TYPE"},
	}

	for _, tc := range cases {
		wire := fmt.Sprintf("%s %s HTTP/1.1\r\nHost: %s\r\n%s\r\n", tc.method, tc.path, proxy.Addr(), tc.extraHdr)
		resp, body, elapsed := sendRawLoopbackRequest(t, proxy.Addr(), tc.method, wire)
		if resp.StatusCode != tc.wantStatus || !resp.Close || elapsed >= 100*time.Millisecond {
			t.Fatalf("extgw %s: status=%d resp.Close=%v elapsed=%v body=%q, want %d/true/<100ms",
				tc.name, resp.StatusCode, resp.Close, elapsed, body, tc.wantStatus)
		}
		if tc.wantSubstr != "" && !strings.Contains(body, tc.wantSubstr) {
			t.Fatalf("extgw %s: body=%q missing %q", tc.name, body, tc.wantSubstr)
		}
	}
	if upstreamCalls.Load() != 0 {
		t.Fatalf("extgw stalled/framed rejects invoked upstream %d times, want 0", upstreamCalls.Load())
	}

	for _, method := range []string{http.MethodGet, http.MethodHead} {
		wire := fmt.Sprintf("%s %s/v1/models HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n", method, prefix, proxy.Addr())
		resp, body, _ := sendRawLoopbackRequest(t, proxy.Addr(), method, wire)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("extgw normal empty %s /v1/models: status=%d body=%q, want 200", method, resp.StatusCode, body)
		}
	}
	if upstreamCalls.Load() != 2 {
		t.Fatalf("extgw normal empty GET+HEAD upstreamCalls=%d, want 2", upstreamCalls.Load())
	}
}
