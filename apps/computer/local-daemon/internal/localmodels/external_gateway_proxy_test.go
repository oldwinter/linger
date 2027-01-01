package localmodels

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
)

type extgwStubAirlockProvider struct {
	mu     sync.RWMutex
	active bool
	cfg    *privacy.AirlockConfig
}

func (s *extgwStubAirlockProvider) AirlockActive() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.active
}

func (s *extgwStubAirlockProvider) AirlockConfig() *privacy.AirlockConfig {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.cfg
}

func (s *extgwStubAirlockProvider) set(active bool, cfg *privacy.AirlockConfig) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.active = active
	s.cfg = cfg
}

func newTestMaskAirlock(audit *privacy.AuditStore) *privacy.AirlockConfig {
	policyCfg := privacy.DefaultPolicyConfig()
	policyCfg.Mode = privacy.PolicyModeStandard
	return &privacy.AirlockConfig{
		Detector:  privacy.NewHybridDetector(privacy.DetectorConfig{EnableHighEntropy: false}),
		Policy:    privacy.NewPolicyEngine(policyCfg),
		Vault:     privacy.NewVault(privacy.VaultConfig{}),
		AuditSink: audit,
	}
}

func TestExternalGatewayProxyWhitelistHardBlocksAndCSRF(t *testing.T) {
	var upstreamHits atomic.Int32
	var lastAuth, lastAPIKey, lastSession, lastPath string
	var mu sync.Mutex

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		mu.Lock()
		lastAuth = r.Header.Get("Authorization")
		lastAPIKey = r.Header.Get("x-api-key")
		lastSession = r.Header.Get(ExternalGatewayHeaderSession)
		lastPath = r.URL.Path
		mu.Unlock()
		if r.URL.Path == "/v1/models" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"openai/gpt-5"}]}`))
			return
		}
		if r.Header.Get(privacy.HeaderSessionID) != "" || r.Header.Get(privacy.HeaderDecisionChoice) != "" {
			t.Errorf("internal privacy headers leaked upstream")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"ok","choices":[{"message":{"role":"assistant","content":"pong"}}]}`))
	}))
	defer upstream.Close()

	magpiePort := serverPort(t, upstream)
	audit := privacy.NewAuditStore(50)
	airlock := &extgwStubAirlockProvider{active: true, cfg: newTestMaskAirlock(audit)}

	proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
		UpstreamPort: magpiePort,
		Airlock:      airlock,
	})
	if err != nil {
		t.Fatalf("StartExternalGatewayProxy: %v", err)
	}
	defer proxy.Close()

	lease, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{
		ShortAgentID:          "bot-alpha",
		ConversationSessionID: "room-secret-alice-private",
	})
	if err != nil {
		t.Fatalf("RegisterOperation: %v", err)
	}
	defer lease.Revoke()

	// Real Magpie port must never appear in lease URLs.
	magpiePortStr := strconv.Itoa(magpiePort)
	if strings.Contains(lease.OpenAIBaseURL(), ":"+magpiePortStr) || strings.Contains(lease.AnthropicBaseURL(), ":"+magpiePortStr) {
		t.Fatalf("real Magpie port %s leaked in lease URLs", magpiePortStr)
	}
	// X-Magpie-Session must be PII-free and stable for the same conversation ID.
	if strings.Contains(lease.MagpieSessionID(), "alice") || !strings.HasPrefix(lease.MagpieSessionID(), "lingerx-") {
		t.Fatalf("MagpieSessionID leaked PII or wrong format: %q", lease.MagpieSessionID())
	}
	leaseSameConv, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{
		ShortAgentID:          "bot-alpha",
		ConversationSessionID: "room-secret-alice-private",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer leaseSameConv.Revoke()
	if leaseSameConv.MagpieSessionID() != lease.MagpieSessionID() {
		t.Fatalf("expected stable X-Magpie-Session across turns of same conversation")
	}
	if leaseSameConv.VaultSessionID() == lease.VaultSessionID() {
		t.Fatalf("expected distinct server-side VaultSessionID per Operation")
	}

	client := &http.Client{}

	// 1. Missing/invalid capability token -> 401.
	resp, err := client.Get(proxy.GatewayURL() + "/v1/models")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("missing token status = %d, want 401", resp.StatusCode)
	}

	resp, err = client.Get(proxy.GatewayURL() + "/p/" + strings.Repeat("00", 32) + "/v1/models")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("wrong token status = %d, want 401", resp.StatusCode)
	}

	// 2. Origin, Sec-Fetch-Site, and non-loopback Host rejected -> 403.
	for name, mutate := range map[string]func(*http.Request){
		"origin":         func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") },
		"sec-fetch-site": func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") },
		"same-origin":    func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "same-origin") },
		"bad-host":       func(r *http.Request) { r.Host = "evil.example:80" },
	} {
		req, _ := http.NewRequest(http.MethodGet, lease.OpenAIBaseURL()+"/models", nil)
		mutate(req)
		r, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		_ = r.Body.Close()
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("%s: status = %d, want 403", name, r.StatusCode)
		}
	}

	// 3. Hard-blocked dangerous endpoints & traversal bypasses -> 403 (zero upstream hits).
	blockedPaths := []struct {
		method string
		path   string
		code   string
	}{
		{http.MethodPost, "/v1/magpie/native/openai/files", ExternalGatewayErrEndpointForbidden},
		{http.MethodGet, "/v1/magpie/usage/requests", ExternalGatewayErrEndpointForbidden},
		{http.MethodPost, "/v1/magpie/usage/requests", ExternalGatewayErrEndpointForbidden},
		{http.MethodGet, "/v1/magpie/quotas", ExternalGatewayErrEndpointForbidden},
		{http.MethodPost, "/mcp/magpie/hub", ExternalGatewayErrEndpointForbidden},
		{http.MethodGet, "/api/hello", ExternalGatewayErrEndpointForbidden},
		{http.MethodGet, "/v1/models?kind=all", ExternalGatewayErrEndpointForbidden},
		{http.MethodGet, "/v1/models?kind=image", ExternalGatewayErrEndpointForbidden},
		{http.MethodGet, "/v1/models/../magpie/usage/requests", ExternalGatewayErrEndpointForbidden},
		{http.MethodPost, "/v1/magpie%2fnative/secret", ExternalGatewayErrEndpointForbidden},
		{http.MethodPost, "/v1/unknown/custom", ExternalGatewayErrAirlockUnsupportedProtocol},
		{http.MethodPost, "/v1beta/models/gemini-2.5-pro:generateContent", ExternalGatewayErrAirlockUnsupportedProtocol},
		{http.MethodPost, "/v1beta/models/gemini-2.5-pro:streamGenerateContent", ExternalGatewayErrAirlockUnsupportedProtocol},
	}
	for _, tc := range blockedPaths {
		req, _ := http.NewRequest(tc.method, lease.AnthropicBaseURL()+tc.path, strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "application/json")
		r, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", tc.method, tc.path, err)
		}
		body, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("%s %s: status = %d, want 403 (body=%s)", tc.method, tc.path, r.StatusCode, body)
		}
		if !strings.Contains(string(body), tc.code) {
			t.Fatalf("%s %s: body = %s, want code %s", tc.method, tc.path, body, tc.code)
		}
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("blocked paths reached upstream (%d hits)", upstreamHits.Load())
	}

	// Verify Gemini fail-closed recorded an Airlock block audit entry.
	recs := audit.Recent(10)
	sawGeminiAudit := false
	for _, rec := range recs {
		if rec.BlockedReason == "unsupported_protocol_gemini" && rec.Action == privacy.ActionBlock && rec.SessionID == lease.VaultSessionID() {
			sawGeminiAudit = true
		}
	}
	if !sawGeminiAudit {
		t.Fatalf("expected Gemini fail-closed audit record, got %+v", recs)
	}

	// 4. Dual-protocol attribution headers + client header stripping.
	// OpenAI chat completions -> Authorization: Bearer magpie-lingerx-bot-alpha (no x-api-key).
	openaiReq, _ := http.NewRequest(http.MethodPost, lease.OpenAIBaseURL()+"/chat/completions", strings.NewReader(`{"model":"openai/gpt-5","messages":[{"role":"user","content":"hello"}]}`))
	openaiReq.Header.Set("Content-Type", "application/json")
	openaiReq.Header.Set("Authorization", "Bearer spoofed-token")
	openaiReq.Header.Set("x-api-key", "spoofed-anthropic-key")
	openaiReq.Header.Set(ExternalGatewayHeaderSession, "spoofed-session")
	r, err := client.Do(openaiReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = r.Body.Close()
	if r.StatusCode != http.StatusOK {
		t.Fatalf("OpenAI chat status = %d, want 200", r.StatusCode)
	}
	mu.Lock()
	if lastAuth != "Bearer magpie-lingerx-bot-alpha" || lastAPIKey != "" || lastSession != lease.MagpieSessionID() || lastPath != "/v1/chat/completions" {
		t.Fatalf("OpenAI headers mismatch: auth=%q x-api-key=%q session=%q path=%q", lastAuth, lastAPIKey, lastSession, lastPath)
	}
	mu.Unlock()

	// OpenAI responses -> Authorization: Bearer.
	respReq, _ := http.NewRequest(http.MethodPost, lease.OpenAIBaseURL()+"/responses", strings.NewReader(`{"model":"openai/gpt-5","input":"hi"}`))
	respReq.Header.Set("Content-Type", "application/json")
	r, err = client.Do(respReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = r.Body.Close()
	if r.StatusCode != http.StatusOK {
		t.Fatalf("OpenAI responses status = %d, want 200", r.StatusCode)
	}

	// Anthropic messages + count_tokens -> x-api-key: magpie-lingerx-bot-alpha (no Authorization).
	for _, anthPath := range []string{"/v1/messages", "/v1/messages/count_tokens"} {
		anthReq, _ := http.NewRequest(http.MethodPost, lease.AnthropicBaseURL()+anthPath, strings.NewReader(`{"model":"anthropic/claude-sonnet-4-5","messages":[{"role":"user","content":"hello"}]}`))
		anthReq.Header.Set("Content-Type", "application/json")
		anthReq.Header.Set("Authorization", "Bearer spoofed-bearer")
		anthReq.Header.Set("x-api-key", "spoofed-key")
		r, err = client.Do(anthReq)
		if err != nil {
			t.Fatal(err)
		}
		_ = r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("Anthropic %s status = %d, want 200", anthPath, r.StatusCode)
		}
		mu.Lock()
		if lastAPIKey != "magpie-lingerx-bot-alpha" || lastAuth != "" || lastSession != lease.MagpieSessionID() || lastPath != anthPath {
			t.Fatalf("Anthropic %s headers mismatch: auth=%q x-api-key=%q session=%q path=%q", anthPath, lastAuth, lastAPIKey, lastSession, lastPath)
		}
		mu.Unlock()
	}

	// 5. Revoked token immediately fails with 401.
	lease.Revoke()
	revReq, _ := http.NewRequest(http.MethodGet, lease.OpenAIBaseURL()+"/models", nil)
	r, err = client.Do(revReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = r.Body.Close()
	if r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked token status = %d, want 401", r.StatusCode)
	}
}

func TestExternalGatewayProxyAirlockVaultIsolationAndSSE(t *testing.T) {
	const botASecret = "alice.secret@acme-corp.example"
	var sawUpstreamBody string
	var placeholderSeen string
	var mu sync.Mutex

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		bodyStr := string(raw)
		mu.Lock()
		sawUpstreamBody = bodyStr
		mu.Unlock()
		if strings.Contains(bodyStr, botASecret) {
			t.Errorf("raw secret reached Magpie upstream while Airlock was active: %s", bodyStr)
		}
		var doc map[string]any
		_ = json.Unmarshal(raw, &doc)
		if stream, _ := doc["stream"].(bool); stream {
			msgs, _ := doc["messages"].([]any)
			first, _ := msgs[0].(map[string]any)
			content, _ := first["content"].(string)
			mu.Lock()
			placeholderSeen = content
			mu.Unlock()
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			chunk, _ := json.Marshal(map[string]any{
				"choices": []map[string]any{{"delta": map[string]any{"content": content}}},
			})
			_, _ = fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", chunk)
			if flusher != nil {
				flusher.Flush()
			}
			return
		}
		// Echo back whatever Bot B asks for (trying to trick Vault rehydration).
		msgs, _ := doc["messages"].([]any)
		first, _ := msgs[0].(map[string]any)
		echo, _ := first["content"].(string)
		respBytes, _ := json.Marshal(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"role": "assistant", "content": echo}}},
		})
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(respBytes)
	}))
	defer upstream.Close()

	audit := privacy.NewAuditStore(50)
	airlock := &extgwStubAirlockProvider{active: true, cfg: newTestMaskAirlock(audit)}
	proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
		UpstreamPort: serverPort(t, upstream),
		Airlock:      airlock,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	leaseA, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{ShortAgentID: "bot-a"})
	if err != nil {
		t.Fatal(err)
	}
	defer leaseA.Revoke()

	leaseB, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{ShortAgentID: "bot-b"})
	if err != nil {
		t.Fatal(err)
	}
	defer leaseB.Revoke()

	// Bot A sends sensitive email over streaming SSE; upstream sees placeholder, Bot A receives rehydrated value.
	payloadA, _ := json.Marshal(map[string]any{
		"model":    "openai/gpt-5",
		"stream":   true,
		"messages": []map[string]string{{"role": "user", "content": "Contact " + botASecret + " now"}},
	})
	reqA, _ := http.NewRequest(http.MethodPost, leaseA.OpenAIBaseURL()+"/chat/completions", bytes.NewReader(payloadA))
	reqA.Header.Set("Content-Type", "application/json")
	respA, err := http.DefaultClient.Do(reqA)
	if err != nil {
		t.Fatal(err)
	}
	bodyA, _ := io.ReadAll(respA.Body)
	_ = respA.Body.Close()
	if respA.StatusCode != http.StatusOK {
		t.Fatalf("Bot A status = %d, body = %s", respA.StatusCode, bodyA)
	}
	if !strings.Contains(string(bodyA), botASecret) {
		t.Fatalf("Bot A SSE response was not rehydrated: %s", bodyA)
	}
	mu.Lock()
	capturedPlaceholder := placeholderSeen
	capturedUpstream := sawUpstreamBody
	mu.Unlock()
	if strings.Contains(capturedUpstream, botASecret) || capturedPlaceholder == "" {
		t.Fatalf("upstream did not receive masked placeholder: %q", capturedUpstream)
	}

	// Bot B tries to exfiltrate Bot A's Vault entry by sending Bot A's placeholder AND spoofing X-Linger-Privacy-Session.
	payloadB, _ := json.Marshal(map[string]any{
		"model":    "openai/gpt-5",
		"messages": []map[string]string{{"role": "user", "content": capturedPlaceholder}},
	})
	reqB, _ := http.NewRequest(http.MethodPost, leaseB.OpenAIBaseURL()+"/chat/completions", bytes.NewReader(payloadB))
	reqB.Header.Set("Content-Type", "application/json")
	reqB.Header.Set(privacy.HeaderSessionID, leaseA.VaultSessionID())
	respB, err := http.DefaultClient.Do(reqB)
	if err != nil {
		t.Fatal(err)
	}
	bodyB, _ := io.ReadAll(respB.Body)
	_ = respB.Body.Close()
	if strings.Contains(string(bodyB), botASecret) {
		t.Fatalf("CRITICAL: cross-operation Vault exfiltration succeeded: %s", bodyB)
	}

	// Nil Airlock config while AirlockActive() == true must fail closed with 503.
	airlock.set(true, nil)
	reqFail, _ := http.NewRequest(http.MethodPost, leaseA.OpenAIBaseURL()+"/chat/completions", bytes.NewReader(payloadB))
	reqFail.Header.Set("Content-Type", "application/json")
	respFail, err := http.DefaultClient.Do(reqFail)
	if err != nil {
		t.Fatal(err)
	}
	failBody, _ := io.ReadAll(respFail.Body)
	_ = respFail.Body.Close()
	if respFail.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(failBody), ExternalGatewayErrAirlockUnavailable) {
		t.Fatalf("expected 503 fail-closed when Airlock active with nil config, got %d %s", respFail.StatusCode, failBody)
	}
}

func TestExternalGatewayProxyOfflineAndRedirectFailFastWithoutPortLeak(t *testing.T) {
	closed := httptest.NewServer(http.NotFoundHandler())
	deadPort := serverPort(t, closed)
	closed.Close()

	proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{UpstreamPort: deadPort})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	lease, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{ShortAgentID: "bot-offline"})
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Revoke()

	resp, err := http.Get(lease.OpenAIBaseURL() + "/models")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(body), ExternalGatewayErrUpstreamUnavailable) {
		t.Fatalf("offline status = %d body = %s", resp.StatusCode, body)
	}
	if strings.Contains(string(body), strconv.Itoa(deadPort)) {
		t.Fatalf("offline error body leaked Magpie real port %d: %s", deadPort, body)
	}

	// Upstream 3xx redirect must also fail closed.
	redir := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://evil.example/steal", http.StatusTemporaryRedirect)
	}))
	defer redir.Close()
	if err := proxy.SetUpstreamPort(serverPort(t, redir)); err != nil {
		t.Fatal(err)
	}
	resp2, err := http.Get(lease.OpenAIBaseURL() + "/models")
	if err != nil {
		t.Fatal(err)
	}
	body2, _ := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("redirect status = %d body = %s, want 503", resp2.StatusCode, body2)
	}
}

func TestResolveExternalGatewayTargetEnforcesAirlockAndGeminiFailClosed(t *testing.T) {
	state := &ExternalGatewayState{
		Schema:            ExternalGatewaySchema,
		Provider:          ExternalGatewayProviderMagpie,
		Enabled:           true,
		Port:              3425,
		TakenOverRuntimes: []string{"claude", "gemini", "pi"},
	}
	airlockOn := &extgwStubAirlockProvider{active: true, cfg: newTestMaskAirlock(nil)}
	op := ExternalGatewayOperationSpec{ShortAgentID: "bot-1", ConversationSessionID: "conv-1"}

	// Bare connection refused when Airlock is active and proxy is nil.
	var msErr *ModelSourceError
	if _, err := ResolveExternalGatewayTarget(ExternalGatewayTargetRequest{
		RuntimeName: "claude",
		State:       state,
		Airlock:     airlockOn,
		Proxy:       nil,
		Operation:   op,
	}); !errors.As(err, &msErr) || !strings.Contains(msErr.Code, ExternalGatewayErrAirlockProxyRequired) {
		t.Fatalf("expected EXTGW_AIRLOCK_PROXY_REQUIRED, got %v", err)
	}

	proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{UpstreamPort: 3425, Airlock: airlockOn})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	// Gemini fails closed under Airlock.
	msErr = nil
	if _, err := ResolveExternalGatewayTarget(ExternalGatewayTargetRequest{
		RuntimeName: "gemini",
		State:       state,
		Airlock:     airlockOn,
		Proxy:       proxy,
		Operation:   op,
	}); !errors.As(err, &msErr) || msErr.Code != ExternalGatewayErrAirlockUnsupportedProtocol {
		t.Fatalf("expected PRIVACY_AIRLOCK_UNSUPPORTED_PROTOCOL for gemini, got %v", err)
	}

	// Tier 2 rejected.
	if _, err := ResolveExternalGatewayTarget(ExternalGatewayTargetRequest{
		RuntimeName: "antigravity",
		State:       state,
		Airlock:     airlockOn,
		Proxy:       proxy,
		Operation:   op,
	}); err == nil {
		t.Fatal("expected error for Tier 2 runtime antigravity")
	}

	// Tier 1 claude succeeds and returns capability-scoped proxy URL without port 3425.
	target, err := ResolveExternalGatewayTarget(ExternalGatewayTargetRequest{
		RuntimeName: "claude",
		State:       state,
		Airlock:     airlockOn,
		Proxy:       proxy,
		Operation:   op,
	})
	if err != nil {
		t.Fatalf("ResolveExternalGatewayTarget(claude): %v", err)
	}
	defer target.Lease.Revoke()
	if !target.AirlockActive || target.AttributionKey != "magpie-lingerx-bot-1" || strings.Contains(target.AnthropicBaseURL, ":3425") {
		t.Fatalf("unexpected resolved target: %+v", target)
	}
}

func TestExternalGatewayProxyTokenlessURLWithBearerCapabilityToken(t *testing.T) {
	t.Parallel()

	var (
		mu             sync.Mutex
		upstreamAuth   string
		upstreamPath   string
		upstreamCalled int
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		upstreamAuth = r.Header.Get("Authorization")
		upstreamPath = r.URL.Path
		upstreamCalled++
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
	}))
	defer upstream.Close()
	_, portStr, err := net.SplitHostPort(strings.TrimPrefix(upstream.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatal(err)
	}

	proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{UpstreamPort: port})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	lease, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{
		ShortAgentID:          "dsh-agent",
		ConversationSessionID: "conv-dsh-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	tokenlessURL := lease.TokenlessOpenAIBaseURL()
	capToken := lease.CapabilityToken()
	if strings.Contains(tokenlessURL, capToken) || strings.Contains(tokenlessURL, "/p/") {
		t.Fatalf("TokenlessOpenAIBaseURL leaked capability token: %q", tokenlessURL)
	}

	// 1. Valid Bearer capability token authenticates on tokenless /v1/chat/completions
	// and is stripped before forwarding upstream (replaced with attributionKey).
	req, err := http.NewRequest(http.MethodPost, tokenlessURL+"/chat/completions", strings.NewReader(`{"model":"deepseek-chat","messages":[{"role":"user","content":"hi"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+capToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST tokenless chat/completions: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d want 200", resp.StatusCode)
	}
	mu.Lock()
	if upstreamCalled != 1 || upstreamPath != "/v1/chat/completions" || upstreamAuth != "Bearer magpie-lingerx-dsh-agent" || strings.Contains(upstreamAuth, capToken) {
		mu.Unlock()
		t.Fatalf("unexpected upstream call: called=%d path=%q auth=%q", upstreamCalled, upstreamPath, upstreamAuth)
	}
	mu.Unlock()

	// 2. Attribution key (non-capability token) is rejected.
	badReq, _ := http.NewRequest(http.MethodPost, tokenlessURL+"/chat/completions", strings.NewReader(`{}`))
	badReq.Header.Set("Authorization", "Bearer magpie-lingerx-dsh-agent")
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for non-capability bearer token, got %d", badResp.StatusCode)
	}

	// 3. After Revoke(), the same Bearer capability token is rejected.
	lease.Revoke()
	revokedReq, _ := http.NewRequest(http.MethodPost, tokenlessURL+"/chat/completions", strings.NewReader(`{}`))
	revokedReq.Header.Set("Authorization", "Bearer "+capToken)
	revokedResp, err := http.DefaultClient.Do(revokedReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = revokedResp.Body.Close()
	if revokedResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after lease.Revoke(), got %d", revokedResp.StatusCode)
	}
}

func TestExternalGatewayProxyNodeUndiciFetchAllowedAndBrowserCSRFBlocked(t *testing.T) {
	t.Parallel()

	var (
		upstreamHits atomic.Int32
		mu           sync.Mutex
		lastHeaders  http.Header
		lastPath     string
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		mu.Lock()
		lastHeaders = r.Header.Clone()
		lastPath = r.URL.Path
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-dsh","choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
	}))
	defer upstream.Close()

	proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
		UpstreamPort: serverPort(t, upstream),
	})
	if err != nil {
		t.Fatalf("StartExternalGatewayProxy: %v", err)
	}
	defer proxy.Close()

	lease, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{
		ShortAgentID:          "dsh-agent",
		ConversationSessionID: "conv-dsh-undici",
	})
	if err != nil {
		t.Fatalf("RegisterOperation: %v", err)
	}
	defer lease.Revoke()

	client := &http.Client{}

	// 1. Exact dsh 0.4.0-rc.1 / Node.js undici fetch() wire signature succeeds
	// on tokenless /v1/chat/completions with Bearer capability token, and
	// Sec-Fetch-Mode is stripped before forwarding upstream.
	dshReq, err := http.NewRequest(
		http.MethodPost,
		lease.TokenlessOpenAIBaseURL()+"/chat/completions",
		strings.NewReader(`{"model":"deepseek-chat","messages":[{"role":"user","content":"hi"}]}`),
	)
	if err != nil {
		t.Fatal(err)
	}
	dshReq.Header.Set("Accept", "application/json")
	dshReq.Header.Set("Accept-Language", "*")
	dshReq.Header.Set("Content-Type", "application/json")
	dshReq.Header.Set("Authorization", "Bearer "+lease.CapabilityToken())
	dshReq.Header.Set("Sec-Fetch-Mode", "cors")
	dshReq.Header.Set("User-Agent", "deepseek-harness/0.4.0-rc.1 (+https://github.com/deepseek-ai/deepseek-harness) dsh-profile/acp")
	dshReq.Header.Set("X-Stainless-Runtime", "node")
	dshReq.Header.Set("X-Stainless-Runtime-Version", "v24.19.0")
	resp, err := client.Do(dshReq)
	if err != nil {
		t.Fatalf("dsh undici request: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("dsh undici request status=%d body=%s, want 200", resp.StatusCode, body)
	}
	mu.Lock()
	if lastPath != "/v1/chat/completions" ||
		lastHeaders.Get("Authorization") != "Bearer magpie-lingerx-dsh-agent" ||
		lastHeaders.Get(ExternalGatewayHeaderSession) != lease.MagpieSessionID() ||
		lastHeaders.Get("Sec-Fetch-Mode") != "" {
		mu.Unlock()
		t.Fatalf("unexpected upstream headers/path: path=%q auth=%q session=%q sec-fetch-mode=%q",
			lastPath, lastHeaders.Get("Authorization"), lastHeaders.Get(ExternalGatewayHeaderSession), lastHeaders.Get("Sec-Fetch-Mode"))
	}
	mu.Unlock()

	// 2. Capability-path endpoints (/p/<token>/v1/responses and /v1/messages) also
	// accept lone Node.js undici Sec-Fetch-Mode: cors (case-insensitive).
	for _, tc := range []struct {
		url      string
		wantPath string
	}{
		{lease.OpenAIBaseURL() + "/responses", "/v1/responses"},
		{lease.AnthropicBaseURL() + "/v1/messages", "/v1/messages"},
	} {
		req, _ := http.NewRequest(http.MethodPost, tc.url, strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Sec-Fetch-Mode", "CORS")
		r, err := client.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", tc.url, err)
		}
		_ = r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("POST %s status=%d, want 200", tc.url, r.StatusCode)
		}
		mu.Lock()
		if lastPath != tc.wantPath || lastHeaders.Get("Sec-Fetch-Mode") != "" {
			mu.Unlock()
			t.Fatalf("POST %s upstream path=%q sec-fetch-mode=%q", tc.url, lastPath, lastHeaders.Get("Sec-Fetch-Mode"))
		}
		mu.Unlock()
	}

	// 3. Lone Sec-Fetch-Mode: cors without a valid capability token still fails 401.
	unauthReq, _ := http.NewRequest(http.MethodPost, lease.TokenlessOpenAIBaseURL()+"/chat/completions", strings.NewReader(`{}`))
	unauthReq.Header.Set("Sec-Fetch-Mode", "cors")
	unauthResp, err := client.Do(unauthReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated undici request status=%d, want 401", unauthResp.StatusCode)
	}

	hitsBeforeAttacks := upstreamHits.Load()

	// 4. Exhaustive browser CSRF, fetch metadata, preflight, WebSocket, and
	// DNS-rebinding attack vectors must all be rejected with 403 EXTGW_ENDPOINT_FORBIDDEN
	// and zero upstream hits, even when carrying a valid capability token.
	attackCases := []struct {
		name   string
		method string
		mutate func(*http.Request)
	}{
		{"origin-cross-site", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Origin", "https://evil.example")
		}},
		{"origin-null-sandboxed-iframe", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Origin", "null")
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
		{"origin-empty-header", http.MethodPost, func(r *http.Request) {
			r.Header["Origin"] = []string{""}
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
		{"referer-cross-site", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Referer", "https://evil.example/page")
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
		{"sec-fetch-site-cross-site", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-Site", "cross-site")
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
		{"sec-fetch-site-same-site", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-Site", "same-site")
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
		{"sec-fetch-site-same-origin", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-Site", "same-origin")
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
		{"sec-fetch-site-none", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-Site", "none")
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
		{"sec-fetch-dest-empty", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-Dest", "empty")
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
		{"sec-fetch-dest-document", http.MethodGet, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-Dest", "document")
		}},
		{"sec-fetch-user", http.MethodGet, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-User", "?1")
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
		{"sec-fetch-mode-no-cors", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-Mode", "no-cors")
		}},
		{"sec-fetch-mode-navigate", http.MethodGet, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-Mode", "navigate")
		}},
		{"sec-fetch-mode-same-origin", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-Mode", "same-origin")
		}},
		{"sec-fetch-mode-websocket", http.MethodGet, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-Mode", "websocket")
		}},
		{"sec-fetch-mode-empty", http.MethodPost, func(r *http.Request) {
			r.Header["Sec-Fetch-Mode"] = []string{""}
		}},
		{"sec-fetch-mode-multi-token", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-Mode", "cors, no-cors")
		}},
		{"sec-fetch-mode-duplicate-headers", http.MethodPost, func(r *http.Request) {
			r.Header.Add("Sec-Fetch-Mode", "cors")
			r.Header.Add("Sec-Fetch-Mode", "cors")
		}},
		{"preflight-options-acrm", http.MethodOptions, func(r *http.Request) {
			r.Header.Set("Origin", "https://evil.example")
			r.Header.Set("Access-Control-Request-Method", "POST")
			r.Header.Set("Access-Control-Request-Headers", "authorization,content-type")
			r.Header.Set("Sec-Fetch-Site", "cross-site")
			r.Header.Set("Sec-Fetch-Mode", "cors")
			r.Header.Set("Sec-Fetch-Dest", "empty")
		}},
		{"acrm-without-origin", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Access-Control-Request-Method", "POST")
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
		{"acrh-without-origin", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Access-Control-Request-Headers", "authorization")
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
		{"private-network-access-preflight", http.MethodOptions, func(r *http.Request) {
			r.Header.Set("Access-Control-Request-Private-Network", "true")
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
		{"browser-full-cors-fetch", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Origin", "https://evil.example")
			r.Header.Set("Sec-Fetch-Site", "cross-site")
			r.Header.Set("Sec-Fetch-Mode", "cors")
			r.Header.Set("Sec-Fetch-Dest", "empty")
		}},
		{"browser-full-no-cors-fetch", http.MethodPost, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-Site", "cross-site")
			r.Header.Set("Sec-Fetch-Mode", "no-cors")
			r.Header.Set("Sec-Fetch-Dest", "empty")
		}},
		{"browser-full-navigate", http.MethodGet, func(r *http.Request) {
			r.Header.Set("Sec-Fetch-Site", "cross-site")
			r.Header.Set("Sec-Fetch-Mode", "navigate")
			r.Header.Set("Sec-Fetch-Dest", "document")
			r.Header.Set("Sec-Fetch-User", "?1")
		}},
		{"browser-websocket-upgrade", http.MethodGet, func(r *http.Request) {
			r.Header.Set("Origin", "https://evil.example")
			r.Header.Set("Connection", "Upgrade")
			r.Header.Set("Upgrade", "websocket")
			r.Header.Set("Sec-Fetch-Site", "cross-site")
			r.Header.Set("Sec-Fetch-Mode", "websocket")
			r.Header.Set("Sec-Fetch-Dest", "websocket")
		}},
		{"dns-rebinding-host", http.MethodPost, func(r *http.Request) {
			r.Host = "rebind.evil.example:80"
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
		{"dns-rebinding-wrong-loopback-port", http.MethodPost, func(r *http.Request) {
			r.Host = "127.0.0.1:1"
			r.Header.Set("Sec-Fetch-Mode", "cors")
		}},
	}

	for _, tc := range attackCases {
		for _, target := range []struct {
			label string
			url   string
			auth  bool
		}{
			{"chat", lease.TokenlessOpenAIBaseURL() + "/chat/completions", true},
			{"health", proxy.GatewayURL() + "/health", false},
		} {
			var bodyReader io.Reader
			if tc.method == http.MethodPost {
				bodyReader = strings.NewReader(`{"model":"deepseek-chat","messages":[{"role":"user","content":"hi"}]}`)
			}
			req, err := http.NewRequest(tc.method, target.url, bodyReader)
			if err != nil {
				t.Fatalf("%s/%s new req: %v", tc.name, target.label, err)
			}
			if target.auth {
				req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken())
			}
			tc.mutate(req)
			r, err := client.Do(req)
			if err != nil {
				t.Fatalf("%s/%s do: %v", tc.name, target.label, err)
			}
			respBody, _ := io.ReadAll(r.Body)
			_ = r.Body.Close()
			if r.StatusCode != http.StatusForbidden || !strings.Contains(string(respBody), ExternalGatewayErrEndpointForbidden) {
				t.Fatalf("%s/%s status=%d body=%s, want 403 EXTGW_ENDPOINT_FORBIDDEN", tc.name, target.label, r.StatusCode, respBody)
			}
		}
	}

	if got := upstreamHits.Load(); got != hitsBeforeAttacks {
		t.Fatalf("browser CSRF / DNS-rebinding attack vectors reached upstream (%d new hits)", got-hitsBeforeAttacks)
	}
}
