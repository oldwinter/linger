package localmodels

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
	"net/url"
	"strings"
	"sync"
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

type r10CaptureEnterpriseAuditSink struct {
	local             *privacy.AuditStore
	directRecordCalls atomic.Int32
	mu                sync.Mutex
	enterprise        []privacy.EnterpriseAuditRecord
}

func newR10CaptureEnterpriseAuditSink() *r10CaptureEnterpriseAuditSink {
	return &r10CaptureEnterpriseAuditSink{local: privacy.NewAuditStore(32)}
}

func (s *r10CaptureEnterpriseAuditSink) Record(rec privacy.AuditRecord) {
	s.directRecordCalls.Add(1)
	s.local.Record(rec)
}

func (s *r10CaptureEnterpriseAuditSink) RecordEnterprise(rec privacy.EnterpriseAuditRecord) {
	s.local.Record(rec.AuditRecord)
	s.mu.Lock()
	s.enterprise = append(s.enterprise, rec)
	s.mu.Unlock()
}

func (s *r10CaptureEnterpriseAuditSink) snapshotEnterprise() []privacy.EnterpriseAuditRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]privacy.EnterpriseAuditRecord, len(s.enterprise))
	copy(out, s.enterprise)
	return out
}

type r10TrackingReadCloser struct {
	io.ReadCloser
	reads  atomic.Int32
	closed atomic.Int32
}

func (b *r10TrackingReadCloser) Read(p []byte) (int, error) {
	b.reads.Add(1)
	return b.ReadCloser.Read(p)
}

func (b *r10TrackingReadCloser) Close() error {
	b.closed.Add(1)
	return b.ReadCloser.Close()
}

type r10RoundTripFunc func(*http.Request) (*http.Response, error)

func (f r10RoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func assertR10AirlockReadOnlyRejectionPayload(
	t *testing.T,
	label, method string,
	hdr http.Header,
	body string,
	wantSessPrefix, wantExactSess string,
) string {
	t.Helper()
	if got := hdr.Get(privacy.HeaderAirlockAction); got != string(privacy.ActionBlock) {
		t.Fatalf("%s: %s=%q, want %q", label, privacy.HeaderAirlockAction, got, privacy.ActionBlock)
	}
	if got := hdr.Get("X-Linger-Privacy-Msg"); got != "readonly_method_body_not_allowed" {
		t.Fatalf("%s: X-Linger-Privacy-Msg=%q, want readonly_method_body_not_allowed", label, got)
	}
	if !strings.HasPrefix(hdr.Get("Content-Type"), "application/json") {
		t.Fatalf("%s: Content-Type=%q, want application/json", label, hdr.Get("Content-Type"))
	}
	sess := hdr.Get(privacy.HeaderSessionID)
	if sess == "" || sess == "forged-client-session" {
		t.Fatalf("%s: untrusted or empty session header %q", label, sess)
	}
	if wantExactSess != "" && sess != wantExactSess {
		t.Fatalf("%s: session header=%q, want %q", label, sess, wantExactSess)
	}
	if wantSessPrefix != "" && !strings.HasPrefix(sess, wantSessPrefix) {
		t.Fatalf("%s: session header=%q missing prefix %q", label, sess, wantSessPrefix)
	}
	if method != http.MethodHead {
		var decoded struct {
			Error struct {
				Code    string `json:"code"`
				Message string `json:"message"`
				Details struct {
					Reason    string `json:"reason"`
					SessionID string `json:"session_id"`
				} `json:"details"`
			} `json:"error"`
		}
		if err := json.Unmarshal([]byte(body), &decoded); err != nil {
			t.Fatalf("%s: invalid JSON error body %q: %v", label, body, err)
		}
		if decoded.Error.Code != "PRIVACY_AIRLOCK_BODY_NOT_ALLOWED" ||
			decoded.Error.Message == "" ||
			decoded.Error.Details.Reason != "readonly_method_body_not_allowed" ||
			decoded.Error.Details.SessionID != sess {
			t.Fatalf("%s: unexpected structured error body: %+v (want session %q)", label, decoded.Error, sess)
		}
	}
	return sess
}

func TestByokProxyAirlockIssue3120R10AuditHeadersTargetAndPreCanceledParity(t *testing.T) {
	t.Parallel()

	entSink := newR10CaptureEnterpriseAuditSink()
	cfg := makeR9StrictAirlockConfig()
	cfg.AuditSink = entSink

	var transportCalls atomic.Int32
	rt := r10RoundTripFunc(func(*http.Request) (*http.Response, error) {
		transportCalls.Add(1)
		return nil, errors.New("unexpected reverse proxy transport call")
	})
	creds := ByokCredentials{
		Protocol: "openai-chat",
		BaseURL:  "https://api.openai.com",
		Path:     "/v1",
		Endpoint: "/chat/completions",
		APIKey:   "sk-test-byok-r10",
		ModelID:  "gpt-5",
	}
	proxy, err := startByokPathProxyWithAirlock(creds, rt, cfg)
	if err != nil {
		t.Fatalf("startByokPathProxyWithAirlock: %v", err)
	}
	defer proxy.Close()

	prefix := "/p/" + proxy.capabilityToken
	cases := []struct {
		name     string
		method   string
		extraHdr string
		wireBody string
	}{
		{"cl3_get", http.MethodGet, "Content-Length: 3\r\n", "abc"},
		{"cl3_head", http.MethodHead, "Content-Length: 3\r\n", "abc"},
		{"chunked_get", http.MethodGet, "Transfer-Encoding: chunked\r\n", ""},
		{"chunked_head", http.MethodHead, "Transfer-Encoding: chunked\r\n", ""},
	}
	for i, tc := range cases {
		wire := fmt.Sprintf("%s %s/v1/models HTTP/1.1\r\nHost: %s\r\n%s: forged-client-session\r\n%s\r\n%s",
			tc.method, prefix, proxy.addr, privacy.HeaderSessionID, tc.extraHdr, tc.wireBody)
		resp, body, elapsed := sendRawLoopbackRequest(t, proxy.addr, tc.method, wire)
		if resp.StatusCode != http.StatusForbidden || !resp.Close || elapsed >= 100*time.Millisecond {
			t.Fatalf("byok %s: status=%d resp.Close=%v elapsed=%v, want 403/true/<100ms", tc.name, resp.StatusCode, resp.Close, elapsed)
		}
		sess := assertR10AirlockReadOnlyRejectionPayload(t, "byok/"+tc.name, tc.method, resp.Header, body, "byok-proxy-", "")

		entRecs := entSink.snapshotEnterprise()
		localRecs := entSink.local.Recent(32)
		if len(entRecs) != i+1 || len(localRecs) != i+1 || entSink.directRecordCalls.Load() != 0 {
			t.Fatalf("byok %s: enterprise=%d local=%d directRecord=%d, want %d/%d/0",
				tc.name, len(entRecs), len(localRecs), entSink.directRecordCalls.Load(), i+1, i+1)
		}
		got := entRecs[i]
		if got.SessionID != sess || got.Endpoint != "/v1/models" || got.Action != privacy.ActionBlock ||
			got.BlockedReason != "readonly_method_body_not_allowed" ||
			got.TargetHost != "api.openai.com" || got.DomainClass != privacy.DomainClassInternet ||
			got.AirlockMode != string(privacy.PolicyModeStrict) {
			t.Fatalf("byok %s: unexpected enterprise audit record: %+v", tc.name, got)
		}
	}

	// Pre-canceled CL=3 and chunked GET/HEAD both return 408 + Connection: close
	// with 0 reads, 0 closes, 0 ReverseProxy calls, and 0 new audit records.
	auditsBefore := len(entSink.snapshotEnterprise())
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		for _, chunked := range []bool{false, true} {
			canceledCtx, cancel := context.WithCancel(context.Background())
			cancel()
			canceledCtx = context.WithValue(canceledCtx, http.ServerContextKey, proxy.server)
			tracker := &r10TrackingReadCloser{ReadCloser: io.NopCloser(strings.NewReader("abc"))}
			req := httptest.NewRequest(method, prefix+"/v1/models", tracker).WithContext(canceledCtx)
			req.Host = proxy.addr
			if chunked {
				req.ContentLength = -1
				req.TransferEncoding = []string{"chunked"}
			} else {
				req.ContentLength = 3
			}
			rec := httptest.NewRecorder()
			proxy.server.Handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusRequestTimeout || !strings.EqualFold(rec.Header().Get("Connection"), "close") ||
				tracker.reads.Load() != 0 || tracker.closed.Load() != 0 {
				t.Fatalf("byok pre-canceled %s chunked=%v: code=%d conn=%q reads=%d closed=%d, want 408/close/0/0",
					method, chunked, rec.Code, rec.Header().Get("Connection"), tracker.reads.Load(), tracker.closed.Load())
			}
		}
	}
	if len(entSink.snapshotEnterprise()) != auditsBefore || transportCalls.Load() != 0 {
		t.Fatalf("byok pre-canceled: audits=%d (want %d) transportCalls=%d (want 0)",
			len(entSink.snapshotEnterprise()), auditsBefore, transportCalls.Load())
	}

	// Plain non-enterprise AuditStore also receives exactly 1 local record.
	plainStore := privacy.NewAuditStore(8)
	plainCfg := makeR9StrictAirlockConfig()
	plainCfg.AuditSink = plainStore
	plainProxy, err := startByokPathProxyWithAirlock(creds, rt, plainCfg)
	if err != nil {
		t.Fatalf("startByokPathProxyWithAirlock plain: %v", err)
	}
	defer plainProxy.Close()
	wire := fmt.Sprintf("GET /p/%s/v1/models HTTP/1.1\r\nHost: %s\r\nContent-Length: 3\r\n\r\nabc",
		plainProxy.capabilityToken, plainProxy.addr)
	resp, _, _ := sendRawLoopbackRequest(t, plainProxy.addr, http.MethodGet, wire)
	if resp.StatusCode != http.StatusForbidden || len(plainStore.Recent(8)) != 1 || transportCalls.Load() != 0 {
		t.Fatalf("byok plain audit: status=%d audits=%d transportCalls=%d, want 403/1/0",
			resp.StatusCode, len(plainStore.Recent(8)), transportCalls.Load())
	}
}

func TestExternalGatewayProxyAirlockIssue3120R10AuditHeadersTargetAndPreCanceledParity(t *testing.T) {
	t.Parallel()

	entSink := newR10CaptureEnterpriseAuditSink()
	cfg := makeR9StrictAirlockConfig()
	cfg.AuditSink = entSink

	var transportCalls atomic.Int32
	rt := r10RoundTripFunc(func(*http.Request) (*http.Response, error) {
		transportCalls.Add(1)
		return nil, errors.New("unexpected reverse proxy transport call")
	})
	provider := &extgwStubAirlockProvider{active: true, cfg: cfg}
	proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
		UpstreamPort: 18443,
		Airlock:      provider,
		Transport:    rt,
	})
	if err != nil {
		t.Fatalf("StartExternalGatewayProxy: %v", err)
	}
	defer proxy.Close()

	lease, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{
		ShortAgentID:          "dsh-r10-audit",
		ConversationSessionID: "conv-r10-audit",
	})
	if err != nil {
		t.Fatalf("RegisterOperation: %v", err)
	}
	defer lease.Revoke()

	prefix := "/p/" + lease.CapabilityToken()
	cases := []struct {
		name     string
		method   string
		extraHdr string
		wireBody string
	}{
		{"cl3_get", http.MethodGet, "Content-Length: 3\r\n", "abc"},
		{"cl3_head", http.MethodHead, "Content-Length: 3\r\n", "abc"},
		{"chunked_get", http.MethodGet, "Transfer-Encoding: chunked\r\n", ""},
		{"chunked_head", http.MethodHead, "Transfer-Encoding: chunked\r\n", ""},
	}
	for i, tc := range cases {
		wire := fmt.Sprintf("%s %s/v1/models HTTP/1.1\r\nHost: %s\r\n%s: forged-client-session\r\n%s\r\n%s",
			tc.method, prefix, proxy.Addr(), privacy.HeaderSessionID, tc.extraHdr, tc.wireBody)
		resp, body, elapsed := sendRawLoopbackRequest(t, proxy.Addr(), tc.method, wire)
		if resp.StatusCode != http.StatusForbidden || !resp.Close || elapsed >= 100*time.Millisecond {
			t.Fatalf("extgw %s: status=%d resp.Close=%v elapsed=%v, want 403/true/<100ms", tc.name, resp.StatusCode, resp.Close, elapsed)
		}
		assertR10AirlockReadOnlyRejectionPayload(t, "extgw/"+tc.name, tc.method, resp.Header, body, "", lease.VaultSessionID())

		entRecs := entSink.snapshotEnterprise()
		localRecs := entSink.local.Recent(32)
		if len(entRecs) != i+1 || len(localRecs) != i+1 || entSink.directRecordCalls.Load() != 0 {
			t.Fatalf("extgw %s: enterprise=%d local=%d directRecord=%d, want %d/%d/0",
				tc.name, len(entRecs), len(localRecs), entSink.directRecordCalls.Load(), i+1, i+1)
		}
		got := entRecs[i]
		if got.SessionID != lease.VaultSessionID() || got.Endpoint != "/v1/models" || got.Action != privacy.ActionBlock ||
			got.BlockedReason != "readonly_method_body_not_allowed" ||
			got.TargetHost != "127.0.0.1" || got.DomainClass != privacy.DomainClassLoopback ||
			got.AirlockMode != string(privacy.PolicyModeStrict) {
			t.Fatalf("extgw %s: unexpected enterprise audit record: %+v", tc.name, got)
		}
	}

	// Pre-canceled CL=3 and chunked GET/HEAD both return 408 + Connection: close
	// with 0 reads, 0 closes, 0 ReverseProxy calls, and 0 new audit records.
	auditsBefore := len(entSink.snapshotEnterprise())
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		for _, chunked := range []bool{false, true} {
			canceledCtx, cancel := context.WithCancel(context.Background())
			cancel()
			canceledCtx = context.WithValue(canceledCtx, http.ServerContextKey, proxy.server)
			tracker := &r10TrackingReadCloser{ReadCloser: io.NopCloser(strings.NewReader("abc"))}
			req := httptest.NewRequest(method, prefix+"/v1/models", tracker).WithContext(canceledCtx)
			req.Host = proxy.Addr()
			if chunked {
				req.ContentLength = -1
				req.TransferEncoding = []string{"chunked"}
			} else {
				req.ContentLength = 3
			}
			rec := httptest.NewRecorder()
			proxy.server.Handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusRequestTimeout || !strings.EqualFold(rec.Header().Get("Connection"), "close") ||
				tracker.reads.Load() != 0 || tracker.closed.Load() != 0 {
				t.Fatalf("extgw pre-canceled %s chunked=%v: code=%d conn=%q reads=%d closed=%d, want 408/close/0/0",
					method, chunked, rec.Code, rec.Header().Get("Connection"), tracker.reads.Load(), tracker.closed.Load())
			}
		}
	}
	if len(entSink.snapshotEnterprise()) != auditsBefore || transportCalls.Load() != 0 {
		t.Fatalf("extgw pre-canceled: audits=%d (want %d) transportCalls=%d (want 0)",
			len(entSink.snapshotEnterprise()), auditsBefore, transportCalls.Load())
	}

	// Direct PrepareServerReadOnlyRequest OPTIONS coverage (live CL=3/chunked 403 +
	// enterprise audit, and pre-canceled CL=3/chunked 408 + 0 audit).
	optSink := newR10CaptureEnterpriseAuditSink()
	optCfg := makeR9StrictAirlockConfig()
	optCfg.AuditSink = optSink
	optCfg.SessionIDFunc = func(*http.Request) string { return "trusted-opt-sess" }
	optRT := privacy.NewAirlockRoundTripper(rt, *optCfg)
	target, _ := url.Parse("https://api.anthropic.com")
	for i, chunked := range []bool{false, true} {
		tracker := &r10TrackingReadCloser{ReadCloser: io.NopCloser(strings.NewReader("abc"))}
		req := httptest.NewRequest(http.MethodOptions, "/v1/models", tracker)
		req.Header.Set(privacy.HeaderSessionID, "forged-client-session")
		if chunked {
			req.ContentLength = -1
			req.TransferEncoding = []string{"chunked"}
		} else {
			req.ContentLength = 3
		}
		rec := httptest.NewRecorder()
		out, handled := optRT.PrepareServerReadOnlyRequest(rec, req, target)
		if !handled || out != nil || rec.Code != http.StatusForbidden ||
			!strings.EqualFold(rec.Header().Get("Connection"), "close") ||
			tracker.reads.Load() != 0 || tracker.closed.Load() != 0 {
			t.Fatalf("OPTIONS chunked=%v: handled=%v code=%d conn=%q reads=%d closed=%d",
				chunked, handled, rec.Code, rec.Header().Get("Connection"), tracker.reads.Load(), tracker.closed.Load())
		}
		assertR10AirlockReadOnlyRejectionPayload(t, "OPTIONS", http.MethodOptions, rec.Header(), rec.Body.String(), "", "trusted-opt-sess")
		entRecs := optSink.snapshotEnterprise()
		if len(entRecs) != i+1 || entRecs[i].TargetHost != "api.anthropic.com" || entRecs[i].DomainClass != privacy.DomainClassInternet {
			t.Fatalf("OPTIONS chunked=%v enterprise audit: %+v", chunked, entRecs)
		}
	}
	for _, chunked := range []bool{false, true} {
		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		tracker := &r10TrackingReadCloser{ReadCloser: io.NopCloser(strings.NewReader("abc"))}
		req := httptest.NewRequest(http.MethodOptions, "/v1/models", tracker).WithContext(canceledCtx)
		if chunked {
			req.ContentLength = -1
			req.TransferEncoding = []string{"chunked"}
		} else {
			req.ContentLength = 3
		}
		rec := httptest.NewRecorder()
		out, handled := optRT.PrepareServerReadOnlyRequest(rec, req, target)
		if !handled || out != nil || rec.Code != http.StatusRequestTimeout ||
			!strings.EqualFold(rec.Header().Get("Connection"), "close") ||
			tracker.reads.Load() != 0 || tracker.closed.Load() != 0 {
			t.Fatalf("OPTIONS pre-canceled chunked=%v: handled=%v code=%d conn=%q reads=%d closed=%d",
				chunked, handled, rec.Code, rec.Header().Get("Connection"), tracker.reads.Load(), tracker.closed.Load())
		}
	}
	if len(optSink.snapshotEnterprise()) != 2 || optSink.directRecordCalls.Load() != 0 {
		t.Fatalf("OPTIONS final audits: enterprise=%d directRecord=%d, want 2/0",
			len(optSink.snapshotEnterprise()), optSink.directRecordCalls.Load())
	}
}
