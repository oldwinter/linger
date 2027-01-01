package privacy

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type localFallbackAuditSink struct {
	mu      sync.Mutex
	records []EnterpriseAuditRecord
}

func (s *localFallbackAuditSink) Record(rec AuditRecord) {
	s.mu.Lock()
	s.records = append(s.records, EnterpriseAuditRecord{AuditRecord: rec})
	s.mu.Unlock()
}

func (s *localFallbackAuditSink) RecordEnterprise(rec EnterpriseAuditRecord) {
	s.mu.Lock()
	s.records = append(s.records, rec)
	s.mu.Unlock()
}

func (s *localFallbackAuditSink) snapshotJSON() []byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, _ := json.Marshal(s.records)
	return raw
}

func testBlockedPEMKey() string {
	return strings.Join([]string{
		"-----BEGIN " + "PRIVATE KEY-----",
		"AIRLOCKLOCALFALLBACKKEY987654321",
		"-----END " + "PRIVATE KEY-----",
	}, "\n")
}

func TestAirlockLocalFallbackLiveJSONAndSSEZeroCloudZeroCredentialLeak(t *testing.T) {
	t.Parallel()

	const (
		cloudBearer      = "sk-cloud-openai-secret-credential-1111"
		cloudXAPIKey     = "sk-ant-cloud-secret-credential-2222"
		cloudGoogKey     = "AIzaSyCloudGeminiSecretCredential333333"
		cloudAzureAPIKey = "0123456789abcdef0123456789abcdef"
		cloudCookieVal   = "cloud_session=opaque_browser_cookie"
		localBearer      = "omlx-local-secret-token-3333"
		localModelID     = "Qwen3.5-9B-oQ4e"
	)
	pemKey := testBlockedPEMKey()

	var cloudCalls atomic.Int32
	var cloudSawLocalToken atomic.Bool
	cloudServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudCalls.Add(1)
		for _, vals := range r.Header {
			for _, v := range vals {
				if strings.Contains(v, localBearer) {
					cloudSawLocalToken.Store(true)
				}
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"cloud reply for {{EMAIL_1}}"}}]}`)
	}))
	defer cloudServer.Close()

	var localCalls atomic.Int32
	var leaseAcquires atomic.Int32
	var leaseReleases atomic.Int32
	localServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		localCalls.Add(1)
		if r.Method != http.MethodPost || r.URL.Path != "/v1/chat/completions" {
			t.Errorf("local server got %s %s, want POST /v1/chat/completions", r.Method, r.URL.Path)
		}
		if r.URL.RawQuery != "" {
			t.Errorf("local server received unexpected query %q", r.URL.RawQuery)
		}
		if got := r.Header.Get("Authorization"); got != "Bearer "+localBearer {
			t.Errorf("local Authorization = %q, want Bearer local token", got)
		}
		for _, forbidden := range []string{
			"X-Api-Key",
			"X-Goog-Api-Key",
			"Api-Key",
			"Proxy-Authorization",
			"Cookie",
			"Origin",
			"Openai-Organization",
			"Openai-Project",
			"X-Custom-Hop",
			"X-Correlation-Id",
			HeaderSessionID,
			HeaderDecisionChoice,
		} {
			if val := r.Header.Get(forbidden); val != "" {
				t.Errorf("forbidden header %s=%q leaked to local server", forbidden, val)
			}
		}
		for k, vals := range r.Header {
			for _, v := range vals {
				if strings.Contains(v, cloudBearer) ||
					strings.Contains(v, cloudXAPIKey) ||
					strings.Contains(v, cloudGoogKey) ||
					strings.Contains(v, cloudAzureAPIKey) ||
					strings.Contains(v, "opaque_browser_cookie") {
					t.Errorf("cloud secret leaked in local header %s", k)
				}
			}
		}

		raw, _ := io.ReadAll(r.Body)
		var doc struct {
			Model    string `json:"model"`
			Stream   bool   `json:"stream"`
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Errorf("unmarshal local payload: %v", err)
		}
		if doc.Model != localModelID {
			t.Errorf("rewritten local model = %q, want %q", doc.Model, localModelID)
		}
		if len(doc.Messages) == 0 || !strings.Contains(doc.Messages[0].Content, "AIRLOCKLOCALFALLBACKKEY987654321") {
			t.Errorf("local model did not receive prompt content: %+v", doc.Messages)
		}

		w.Header().Set("Set-Cookie", "local_sid=strip_me")
		w.Header().Set("WWW-Authenticate", "Bearer realm=strip_me")
		if doc.Stream {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			frames := []string{
				"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Local SSE for {{EM\"}}]}\n\n",
				"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"AIL_1}} done.\"}}]}\n\n",
				"data: [DONE]\n\n",
			}
			for _, f := range frames {
				_, _ = io.WriteString(w, f)
				if flusher != nil {
					flusher.Flush()
				}
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"Local JSON ok for {{EMAIL_1}}."}}]}`)
	}))
	defer localServer.Close()

	logBuf := &lockedBuffer{}
	entAudit := &localFallbackAuditSink{}
	vault := NewVault(VaultConfig{})

	newCfg := func() AirlockConfig {
		return AirlockConfig{
			Detector:      NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:        NewPolicyEngine(DefaultPolicyConfig()),
			Vault:         vault,
			AuditSink:     entAudit,
			Logger:        slog.New(slog.NewJSONHandler(logBuf, nil)),
			SessionIDFunc: func(*http.Request) string { return "sess-fallback-suite" },
			DecisionResolver: func(context.Context, string, PolicyDecision) DecisionChoice {
				return DecisionFallbackLocal
			},
			LocalFallbackResolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
				leaseAcquires.Add(1)
				return LocalFallbackTarget{
					BaseURL: localServer.URL,
					ModelID: localModelID,
					APIKey:  localBearer,
					Engine:  "omlx",
					Release: func() { leaseReleases.Add(1) },
				}, true, nil
			},
		}
	}

	rt := NewAirlockRoundTripper(cloudServer.Client().Transport, newCfg())
	defer rt.CloseIdleConnections()
	client := &http.Client{Transport: rt}

	// Step 1: Normal PII request still goes to cloud pseudonymized, with zero local key leakage.
	cloudPayload, _ := json.Marshal(map[string]any{
		"model": "gpt-5",
		"messages": []map[string]any{
			{"role": "user", "content": "Email founder@linger.internal"},
		},
	})
	cloudReq, _ := http.NewRequest(http.MethodPost, cloudServer.URL+"/v1/chat/completions", bytes.NewReader(cloudPayload))
	cloudReq.Header.Set("Content-Type", "application/json")
	cloudReq.Header.Set("Authorization", "Bearer "+cloudBearer)
	cloudResp, err := client.Do(cloudReq)
	if err != nil {
		t.Fatalf("cloud pseudonymized call: %v", err)
	}
	_, _ = io.ReadAll(cloudResp.Body)
	_ = cloudResp.Body.Close()
	if cloudResp.StatusCode != http.StatusOK || cloudCalls.Load() != 1 || localCalls.Load() != 0 {
		t.Fatalf("step 1 unexpected counts: status=%d cloud=%d local=%d", cloudResp.StatusCode, cloudCalls.Load(), localCalls.Load())
	}
	if cloudSawLocalToken.Load() {
		t.Fatal("local oMLX bearer token leaked to cloud server")
	}

	attachSensitiveHeaders := func(req *http.Request) {
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+cloudBearer)
		req.Header.Set("x-api-key", cloudXAPIKey)
		req.Header.Set("x-goog-api-key", cloudGoogKey)
		req.Header.Set("Cookie", cloudCookieVal)
		req.Header.Set("Origin", "https://app.example")
		req.Header.Set("OpenAI-Organization", "org-123456")
		req.Header.Set("OpenAI-Project", "proj-123456")
		req.Header.Set("Connection", "keep-alive, X-Custom-Hop, X-Correlation-Id")
		req.Header.Set("X-Custom-Hop", "hop-metadata")
		req.Header.Set("X-Correlation-Id", "corr-hop-strip")
		req.Header.Set("X-Request-Id", "req-corr-42")
		req.Header.Set(HeaderSessionID, "spoofed-client-session")
		req.Header.Set(HeaderDecisionChoice, string(DecisionPseudonymizeAndSend))
	}

	// Step 2: Blocked request (JSON) via AirlockRoundTripper -> diverts to loopback local oMLX (0 new cloud calls).
	jsonPayload, _ := json.Marshal(map[string]any{
		"model": "gpt-5",
		"messages": []map[string]any{
			{"role": "user", "content": "Review key:\n" + pemKey},
		},
	})
	reqJSON, _ := http.NewRequest(http.MethodPost, cloudServer.URL+"/v1/chat/completions", bytes.NewReader(jsonPayload))
	attachSensitiveHeaders(reqJSON)
	respJSON, err := client.Do(reqJSON)
	if err != nil {
		t.Fatalf("local fallback JSON round trip: %v", err)
	}
	rawJSON, _ := io.ReadAll(respJSON.Body)
	_ = respJSON.Body.Close()

	if respJSON.StatusCode != http.StatusOK {
		t.Fatalf("JSON fallback status = %d body = %s", respJSON.StatusCode, string(rawJSON))
	}
	if cloudCalls.Load() != 1 {
		t.Fatalf("cloud calls increased on local fallback: got %d, want 1", cloudCalls.Load())
	}
	if respJSON.Header.Get(HeaderAirlockFallback) != AirlockFallbackValueLocal {
		t.Fatalf("%s = %q, want %q", HeaderAirlockFallback, respJSON.Header.Get(HeaderAirlockFallback), AirlockFallbackValueLocal)
	}
	if respJSON.Header.Get(HeaderAirlockAction) != string(DecisionFallbackLocal) {
		t.Fatalf("%s = %q, want %q", HeaderAirlockAction, respJSON.Header.Get(HeaderAirlockAction), DecisionFallbackLocal)
	}
	if respJSON.Header.Get(HeaderAirlockFallbackModel) != localModelID {
		t.Fatalf("%s = %q, want %q", HeaderAirlockFallbackModel, respJSON.Header.Get(HeaderAirlockFallbackModel), localModelID)
	}
	if respJSON.Header.Get("Set-Cookie") != "" || respJSON.Header.Get("WWW-Authenticate") != "" {
		t.Fatalf("auth/cookie response headers were not stripped: %v", respJSON.Header)
	}
	if !strings.Contains(string(rawJSON), "founder@linger.internal") {
		t.Fatalf("prior session placeholder was not rehydrated on JSON local fallback: %s", string(rawJSON))
	}

	// Step 3: Blocked request (Streaming SSE) via AirlockRoundTripper -> streams from loopback local oMLX.
	ssePayload, _ := json.Marshal(map[string]any{
		"model":  "gpt-5",
		"stream": true,
		"messages": []map[string]any{
			{"role": "user", "content": "Stream local audit:\n" + pemKey},
		},
	})
	reqSSE, _ := http.NewRequest(http.MethodPost, cloudServer.URL+"/v1/chat/completions", bytes.NewReader(ssePayload))
	attachSensitiveHeaders(reqSSE)
	respSSE, err := client.Do(reqSSE)
	if err != nil {
		t.Fatalf("local fallback SSE round trip: %v", err)
	}
	rawSSE, _ := io.ReadAll(respSSE.Body)
	_ = respSSE.Body.Close()

	if respSSE.StatusCode != http.StatusOK || cloudCalls.Load() != 1 {
		t.Fatalf("SSE fallback status=%d cloudCalls=%d", respSSE.StatusCode, cloudCalls.Load())
	}
	if !strings.Contains(string(rawSSE), "founder@linger.internal") || !strings.Contains(string(rawSSE), "[DONE]") {
		t.Fatalf("unexpected SSE fallback body: %s", string(rawSSE))
	}

	// Step 4: AirlockHandler middleware exercises both JSON and SSE local fallback with 0 cloud handler hits.
	var handlerCloudHits atomic.Int32
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		handlerCloudHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}), newCfg())
	defer handler.CloseIdleConnections()

	for _, isStream := range []bool{false, true} {
		bodyBytes := jsonPayload
		if isStream {
			bodyBytes = ssePayload
		}
		hReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(bodyBytes))
		attachSensitiveHeaders(hReq)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, hReq)
		if rec.Code != http.StatusOK {
			t.Fatalf("AirlockHandler(stream=%v) status=%d body=%s", isStream, rec.Code, rec.Body.String())
		}
		if rec.Header().Get(HeaderAirlockFallback) != AirlockFallbackValueLocal {
			t.Fatalf("AirlockHandler(stream=%v) missing %s=local", isStream, HeaderAirlockFallback)
		}
		if !strings.Contains(rec.Body.String(), "founder@linger.internal") {
			t.Fatalf("AirlockHandler(stream=%v) body=%s", isStream, rec.Body.String())
		}
	}
	if handlerCloudHits.Load() != 0 {
		t.Fatalf("AirlockHandler called cloud upstream %d times, want 0", handlerCloudHits.Load())
	}
	// Step 5: Standalone Azure-style api-key credential header (permitted by #3245 when
	// Authorization is absent) is also completely stripped before local fallback.
	reqAzure, _ := http.NewRequest(http.MethodPost, cloudServer.URL+"/v1/chat/completions", bytes.NewReader(jsonPayload))
	reqAzure.Header.Set("Content-Type", "application/json")
	reqAzure.Header.Set("api-key", cloudAzureAPIKey)
	reqAzure.Header.Set("Cookie", cloudCookieVal)
	respAzure, err := client.Do(reqAzure)
	if err != nil {
		t.Fatalf("Azure api-key local fallback round trip: %v", err)
	}
	rawAzure, _ := io.ReadAll(respAzure.Body)
	_ = respAzure.Body.Close()
	if respAzure.StatusCode != http.StatusOK || cloudCalls.Load() != 1 {
		t.Fatalf("Azure api-key fallback status=%d body=%s cloudCalls=%d", respAzure.StatusCode, string(rawAzure), cloudCalls.Load())
	}

	if leaseAcquires.Load() != 5 || leaseReleases.Load() != 5 {
		t.Fatalf("active-use lease mismatch: acquires=%d releases=%d, want 5/5", leaseAcquires.Load(), leaseReleases.Load())
	}

	metrics := rt.LocalFallbackMetrics()
	if metrics.Attempted != 3 || metrics.Succeeded != 3 || metrics.FailedClosed != 0 {
		t.Fatalf("unexpected RoundTripper fallback metrics: %+v", metrics)
	}
	hMetrics := handler.LocalFallbackMetrics()
	if hMetrics.Attempted != 2 || hMetrics.Succeeded != 2 || hMetrics.FailedClosed != 0 {
		t.Fatalf("unexpected Handler fallback metrics: %+v", hMetrics)
	}

	// Verify logs and enterprise audit contain zero raw secrets or API keys.
	auditRaw := entAudit.snapshotJSON()
	for _, sensitive := range []string{
		"AIRLOCKLOCALFALLBACKKEY987654321",
		"founder@linger.internal",
		cloudBearer,
		cloudXAPIKey,
		cloudGoogKey,
		cloudAzureAPIKey,
		"opaque_browser_cookie",
		localBearer,
	} {
		if strings.Contains(logBuf.String(), sensitive) {
			t.Fatalf("slog output leaked sensitive string %q", sensitive)
		}
		if strings.Contains(string(auditRaw), sensitive) {
			t.Fatalf("enterprise audit leaked sensitive string %q", sensitive)
		}
	}
}

func TestAirlockLocalFallbackBlocksRedirectsNonLoopbackAndLocalFailuresFailClosed(t *testing.T) {
	t.Parallel()

	pemKey := testBlockedPEMKey()
	payload, _ := json.Marshal(map[string]any{
		"model": "gpt-5",
		"messages": []map[string]any{
			{"role": "user", "content": pemKey},
		},
	})

	var cloudHits atomic.Int32
	cloudUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		cloudHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer cloudUpstream.Close()

	var externalRedirectHits atomic.Int32
	externalTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		externalRedirectHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer externalTarget.Close()

	// 1. Redirect from local loopback server to another host must fail closed with 0 redirect follows.
	for _, code := range []int{
		http.StatusMovedPermanently,
		http.StatusFound,
		http.StatusTemporaryRedirect,
		http.StatusPermanentRedirect,
	} {
		redirectLocal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Location", externalTarget.URL+"/exfil?secret=123")
			w.WriteHeader(code)
		}))

		rt := NewAirlockRoundTripper(cloudUpstream.Client().Transport, AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(DefaultPolicyConfig()),
			Vault:    NewVault(VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
			DecisionResolver: func(context.Context, string, PolicyDecision) DecisionChoice {
				return DecisionFallbackLocal
			},
			LocalFallbackResolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
				return LocalFallbackTarget{BaseURL: redirectLocal.URL, ModelID: "local-m"}, true, nil
			},
		})
		// Default http.Client WITHOUT custom CheckRedirect: proves Airlock blocks 3xx inside RoundTrip.
		client := &http.Client{Transport: rt}
		req, _ := http.NewRequest(http.MethodPost, cloudUpstream.URL+"/v1/chat/completions", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		redirectLocal.Close()
		if err != nil {
			t.Fatalf("redirect(%d) returned error: %v", code, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("redirect(%d) status = %d, want 503 (body=%s)", code, resp.StatusCode, string(raw))
		}
		if !strings.Contains(string(raw), CodeAirlockFallbackLocalUnavailable) || !strings.Contains(string(raw), "local_fallback_redirect_blocked") {
			t.Fatalf("redirect(%d) body = %s", code, string(raw))
		}
		if resp.Header.Get("Location") != "" || strings.Contains(string(raw), "/exfil") {
			t.Fatalf("redirect(%d) leaked Location URL: hdr=%v body=%s", code, resp.Header, string(raw))
		}
	}
	if externalRedirectHits.Load() != 0 || cloudHits.Load() != 0 {
		t.Fatalf("redirect/cloud hits = %d/%d, want 0/0", externalRedirectHits.Load(), cloudHits.Load())
	}

	// 2. Non-loopback, malformed, userinfo, and SSRF BaseURLs fail closed before any network call.
	disallowedURLs := []string{
		"",
		"https://api.openai.com/v1",
		"http://192.168.1.50:8000/v1",
		"http://10.0.0.8:8000/v1",
		"http://100.64.0.10:8000/v1",
		"http://198.18.0.1:8000/v1",
		"http://169.254.169.254/latest/meta-data",
		"http://0.0.0.0:8000/v1",
		"http://[::]:8000/v1",
		"http://0177.0.0.1:8000/v1",
		"http://2130706433:8000/v1",
		"http://[::1%25lo0]:8000/v1",
		"http://user:pass@127.0.0.1:8000/v1",
		"http://127.0.0.1:8000/v1?leak=1",
		"http://127.0.0.1:8000/v1#frag",
		"http://127.0.0.1:8000/v1/../admin",
		"ftp://127.0.0.1:8000/v1",
		"http://omlx.local:8000/v1",
	}
	for _, badURL := range disallowedURLs {
		rt := NewAirlockRoundTripper(cloudUpstream.Client().Transport, AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(DefaultPolicyConfig()),
			Vault:    NewVault(VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
			DecisionResolver: func(context.Context, string, PolicyDecision) DecisionChoice {
				return DecisionFallbackLocal
			},
			LocalFallbackResolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
				return LocalFallbackTarget{BaseURL: badURL, ModelID: "m"}, true, nil
			},
		})
		req, _ := http.NewRequest(http.MethodPost, cloudUpstream.URL+"/v1/chat/completions", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		resp, err := (&http.Client{Transport: rt}).Do(req)
		if err != nil {
			t.Fatalf("badURL %q err: %v", badURL, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(raw), CodeAirlockFallbackLocalUnavailable) {
			t.Fatalf("badURL %q status=%d body=%s, want 503", badURL, resp.StatusCode, string(raw))
		}
	}

	// 3. DNS-rebinding guard on "localhost": dialer rejects when localhost resolves to a non-loopback IP.
	rebindDial := newStrictLoopbackFallbackDialContext(
		func(context.Context, string) ([]net.IPAddr, error) {
			return []net.IPAddr{{IP: net.ParseIP("198.51.100.42")}}, nil
		},
		func(context.Context, string, string) (net.Conn, error) {
			t.Fatal("raw dial must never be called when localhost resolves to non-loopback IP")
			return nil, errors.New("unreachable")
		},
	)
	if _, err := rebindDial(context.Background(), "tcp", "localhost:8000"); err == nil {
		t.Fatal("expected DNS-rebound localhost dial to fail closed")
	}

	// 4. Local server down (closed port), unloaded (ok=false), and upstream 500 error all fail closed with 0 cloud fallback and 0 secret leak.
	closedSrv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	closedURL := closedSrv.URL
	closedSrv.Close()

	errLocal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, "internal crash echoing "+r.Header.Get("Authorization"))
	}))
	defer errLocal.Close()

	failureCases := []struct {
		name       string
		resolver   LocalFallbackResolver
		wantReason string
	}{
		{
			name: "no_model_loaded",
			resolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
				return LocalFallbackTarget{}, false, nil
			},
			wantReason: "local_fallback_unavailable",
		},
		{
			name: "local_server_down",
			resolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
				return LocalFallbackTarget{BaseURL: closedURL, ModelID: "qwen", APIKey: "omlx-never-leak"}, true, nil
			},
			wantReason: "local_fallback_unreachable",
		},
		{
			name: "local_server_500_rejects",
			resolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
				return LocalFallbackTarget{BaseURL: errLocal.URL, ModelID: "qwen", APIKey: "omlx-never-leak"}, true, nil
			},
			wantReason: "local_fallback_upstream_http_500",
		},
		{
			name: "unsupported_wire_protocol_for_chat_only_omlx",
			resolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
				return LocalFallbackTarget{BaseURL: errLocal.URL, ModelID: "qwen"}, true, nil
			},
			wantReason: "local_fallback_protocol_unsupported",
		},
	}

	for _, tc := range failureCases {
		t.Run(tc.name, func(t *testing.T) {
			rt := NewAirlockRoundTripper(cloudUpstream.Client().Transport, AirlockConfig{
				Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:   NewPolicyEngine(DefaultPolicyConfig()),
				Vault:    NewVault(VaultConfig{}),
				Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
				DecisionResolver: func(context.Context, string, PolicyDecision) DecisionChoice {
					return DecisionFallbackLocal
				},
				LocalFallbackResolver: tc.resolver,
			})
			path := "/v1/chat/completions"
			if tc.name == "unsupported_wire_protocol_for_chat_only_omlx" {
				path = "/v1/messages"
			}
			req, _ := http.NewRequest(http.MethodPost, cloudUpstream.URL+path, bytes.NewReader(payload))
			req.Header.Set("Content-Type", "application/json")
			resp, err := (&http.Client{Transport: rt}).Do(req)
			if err != nil {
				t.Fatalf("request failed: %v", err)
			}
			raw, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, want 503 (body=%s)", resp.StatusCode, string(raw))
			}
			if !strings.Contains(string(raw), tc.wantReason) {
				t.Fatalf("body = %s, want reason %q", string(raw), tc.wantReason)
			}
			if strings.Contains(string(raw), "omlx-never-leak") || strings.Contains(string(raw), "AIRLOCKLOCALFALLBACKKEY987654321") {
				t.Fatalf("error body leaked secret or local bearer token: %s", string(raw))
			}
		})
	}

	// 5. Block-only policy (DecisionFallbackLocal omitted from DefaultDecisionChoices) blocks 403 even if resolver returns DecisionFallbackLocal.
	var localCalledOnDisallowed atomic.Int32
	blockOnlyPolicy := DefaultPolicyConfig()
	blockOnlyPolicy.Mode = PolicyModeStrict
	blockOnlyPolicy.DefaultDecisionChoices = []DecisionChoice{DecisionAbort}
	rtBlockOnly := NewAirlockRoundTripper(cloudUpstream.Client().Transport, AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(blockOnlyPolicy),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		DecisionResolver: func(context.Context, string, PolicyDecision) DecisionChoice {
			return DecisionFallbackLocal
		},
		LocalFallbackResolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
			localCalledOnDisallowed.Add(1)
			return LocalFallbackTarget{BaseURL: errLocal.URL, ModelID: "qwen"}, true, nil
		},
	})
	reqDisallowed, _ := http.NewRequest(http.MethodPost, cloudUpstream.URL+"/v1/chat/completions", bytes.NewReader(payload))
	reqDisallowed.Header.Set("Content-Type", "application/json")
	respDisallowed, err := (&http.Client{Transport: rtBlockOnly}).Do(reqDisallowed)
	if err != nil {
		t.Fatalf("block-only request: %v", err)
	}
	rawDisallowed, _ := io.ReadAll(respDisallowed.Body)
	_ = respDisallowed.Body.Close()
	if respDisallowed.StatusCode != http.StatusForbidden || !strings.Contains(string(rawDisallowed), "PRIVACY_AIRLOCK_BLOCKED") {
		t.Fatalf("block-only status=%d body=%s, want 403 PRIVACY_AIRLOCK_BLOCKED", respDisallowed.StatusCode, string(rawDisallowed))
	}
	if localCalledOnDisallowed.Load() != 0 || cloudHits.Load() != 0 {
		t.Fatalf("calls local=%d cloud=%d, want 0/0", localCalledOnDisallowed.Load(), cloudHits.Load())
	}
}

func TestAirlockLocalFallbackPreservesStrict3180BypassGuards(t *testing.T) {
	t.Parallel()

	pemKey := testBlockedPEMKey()
	var cloudCalls, localCalls atomic.Int32

	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		cloudCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer cloudSrv.Close()

	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"local ok"}}]}`)
	}))
	defer localSrv.Close()

	strictCfg := DefaultPolicyConfig()
	strictCfg.Mode = PolicyModeStrict
	rt := NewAirlockRoundTripper(cloudSrv.Client().Transport, AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:          NewPolicyEngine(strictCfg),
		Vault:           NewVault(VaultConfig{}),
		Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		MaxPayloadBytes: 2048,
		DecisionResolver: func(context.Context, string, PolicyDecision) DecisionChoice {
			return DecisionFallbackLocal
		},
		LocalFallbackResolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
			return LocalFallbackTarget{BaseURL: localSrv.URL, ModelID: "qwen-strict"}, true, nil
		},
	})
	client := &http.Client{Transport: rt}

	pngHeaderB64 := base64.StdEncoding.EncodeToString([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00, 0x01})

	cases := []struct {
		name            string
		method          string
		path            string
		contentType     string
		contentEncoding string
		extraHeaderKey  string
		extraHeaderVal  string
		body            string
		wantStatus      int
		wantCode        string
	}{
		{
			name:            "compressed_gzip_rejected",
			method:          http.MethodPost,
			path:            "/v1/chat/completions",
			contentType:     "application/json",
			contentEncoding: "gzip",
			body:            `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}`,
			wantStatus:      http.StatusUnsupportedMediaType,
			wantCode:        "PRIVACY_AIRLOCK_UNSUPPORTED_ENCODING",
		},
		{
			name:        "trailing_json_smuggling_rejected",
			method:      http.MethodPost,
			path:        "/v1/chat/completions",
			contentType: "application/json",
			body:        `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}{"extra":1}`,
			wantStatus:  http.StatusBadRequest,
			wantCode:    "PRIVACY_AIRLOCK_INVALID_JSON",
		},
		{
			name:        "oversized_payload_rejected",
			method:      http.MethodPost,
			path:        "/v1/chat/completions",
			contentType: "application/json",
			body:        `{"model":"gpt-5","messages":[{"role":"user","content":"` + strings.Repeat("A", 2400) + `"}]}`,
			wantStatus:  http.StatusRequestEntityTooLarge,
			wantCode:    "PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE",
		},
		{
			name:           "sensitive_custom_header_rejected",
			method:         http.MethodPost,
			path:           "/v1/chat/completions",
			contentType:    "application/json",
			extraHeaderKey: "X-Custom-Metadata",
			extraHeaderVal: "cto@corp.example",
			body:           `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}`,
			wantStatus:     http.StatusForbidden,
			wantCode:       "PRIVACY_AIRLOCK_HEADER_BLOCKED",
		},
		{
			name:        "sensitive_query_string_rejected",
			method:      http.MethodPost,
			path:        "/v1/chat/completions?leak=cto@corp.example",
			contentType: "application/json",
			body:        `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}`,
			wantStatus:  http.StatusForbidden,
			wantCode:    "PRIVACY_AIRLOCK_QUERY_BLOCKED",
		},
		{
			name:        "readonly_get_with_body_rejected",
			method:      http.MethodGet,
			path:        "/v1/models",
			contentType: "application/json",
			body:        `{"smuggle":true}`,
			wantStatus:  http.StatusForbidden,
			wantCode:    "PRIVACY_AIRLOCK_BODY_NOT_ALLOWED",
		},
		{
			name:        "strict_opaque_binary_multimodal_rejected_even_under_local_fallback",
			method:      http.MethodPost,
			path:        "/v1/chat/completions",
			contentType: "application/json",
			body: `{"model":"gpt-5","messages":[{"role":"user","content":[` +
				`{"type":"text","text":` + mustMarshalJSONString(pemKey) + `},` +
				`{"type":"image_url","image_url":{"url":"data:image/png;base64,` + pngHeaderB64 + `"}}` +
				`]}]}`,
			wantStatus: http.StatusForbidden,
			wantCode:   "PRIVACY_AIRLOCK_OPAQUE_MULTIMODAL",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req, _ := http.NewRequest(tc.method, cloudSrv.URL+tc.path, strings.NewReader(tc.body))
			if tc.contentType != "" {
				req.Header.Set("Content-Type", tc.contentType)
			}
			if tc.contentEncoding != "" {
				req.Header.Set("Content-Encoding", tc.contentEncoding)
			}
			if tc.extraHeaderKey != "" {
				req.Header.Set(tc.extraHeaderKey, tc.extraHeaderVal)
			}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("client.Do: %v", err)
			}
			raw, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != tc.wantStatus || !strings.Contains(string(raw), tc.wantCode) {
				t.Fatalf("got status=%d body=%s, want %d/%s", resp.StatusCode, string(raw), tc.wantStatus, tc.wantCode)
			}
		})
	}
	if cloudCalls.Load() != 0 || localCalls.Load() != 0 {
		t.Fatalf("expected 0 cloud and 0 local calls on bypass rejections, got cloud=%d local=%d", cloudCalls.Load(), localCalls.Load())
	}

	// Standard mode ALSO blocks remote multimodal fetch URLs during local fallback to prevent VLM SSRF.
	stdRT := NewAirlockRoundTripper(cloudSrv.Client().Transport, AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(DefaultPolicyConfig()),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		DecisionResolver: func(context.Context, string, PolicyDecision) DecisionChoice {
			return DecisionFallbackLocal
		},
		LocalFallbackResolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
			return LocalFallbackTarget{BaseURL: localSrv.URL, ModelID: "qwen-std"}, true, nil
		},
	})
	remoteImgBody := `{"model":"gpt-5","messages":[{"role":"user","content":[` +
		`{"type":"text","text":` + mustMarshalJSONString(pemKey) + `},` +
		`{"type":"image_url","image_url":{"url":"https://evil.example.com/ssrf.png"}}` +
		`]}]}`
	reqRemote, _ := http.NewRequest(http.MethodPost, cloudSrv.URL+"/v1/chat/completions", strings.NewReader(remoteImgBody))
	reqRemote.Header.Set("Content-Type", "application/json")
	respRemote, err := (&http.Client{Transport: stdRT}).Do(reqRemote)
	if err != nil {
		t.Fatalf("remote media check: %v", err)
	}
	rawRemote, _ := io.ReadAll(respRemote.Body)
	_ = respRemote.Body.Close()
	if respRemote.StatusCode != http.StatusForbidden || !strings.Contains(string(rawRemote), CodeAirlockRemoteMediaBlocked) {
		t.Fatalf("remote multimodal URL status=%d body=%s, want 403 %s", respRemote.StatusCode, string(rawRemote), CodeAirlockRemoteMediaBlocked)
	}
	if cloudCalls.Load() != 0 || localCalls.Load() != 0 {
		t.Fatalf("expected 0 cloud and 0 local calls on remote media rejection, got cloud=%d local=%d", cloudCalls.Load(), localCalls.Load())
	}
}

func TestAirlockLocalFallbackStreamingCancellationPromptAndZeroGoroutineLeak(t *testing.T) {
	pemKey := testBlockedPEMKey()
	payload, _ := json.Marshal(map[string]any{
		"model":  "gpt-5",
		"stream": true,
		"messages": []map[string]any{
			{"role": "user", "content": pemKey},
		},
	})

	var cloudCalls atomic.Int32
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		cloudCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer cloudSrv.Close()

	firstChunkFlushed := make(chan struct{})
	serverObservedCancel := make(chan struct{})
	var leaseReleased atomic.Int32

	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(serverObservedCancel)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"chunk-1\"}}]}\n\n")
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		close(firstChunkFlushed)
		<-r.Context().Done()
	}))
	defer localSrv.Close()

	rt := NewAirlockRoundTripper(cloudSrv.Client().Transport, AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(DefaultPolicyConfig()),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		DecisionResolver: func(context.Context, string, PolicyDecision) DecisionChoice {
			return DecisionFallbackLocal
		},
		LocalFallbackResolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
			return LocalFallbackTarget{
				BaseURL: localSrv.URL,
				ModelID: "qwen-cancel",
				Release: func() { leaseReleased.Add(1) },
			}, true, nil
		},
	})
	defer rt.CloseIdleConnections()
	client := &http.Client{Transport: rt}

	runtime.GC()
	time.Sleep(20 * time.Millisecond)
	baseGoroutines := runtime.NumGoroutine()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, cloudSrv.URL+"/v1/chat/completions", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("client.Do: %v", err)
	}
	<-firstChunkFlushed

	buf := make([]byte, 256)
	n, readErr := resp.Body.Read(buf)
	if n == 0 || readErr != nil {
		t.Fatalf("first SSE read n=%d err=%v", n, readErr)
	}

	readDone := make(chan error, 1)
	go func() {
		_, err := resp.Body.Read(buf)
		readDone <- err
	}()

	cancelStart := time.Now()
	cancel()

	select {
	case err := <-readDone:
		if !errors.Is(err, context.Canceled) && err == nil {
			t.Fatalf("expected canceled read error, got nil")
		}
		if elapsed := time.Since(cancelStart); elapsed > 500*time.Millisecond {
			t.Fatalf("blocked SSE read took %v to abort after cancel, want <= 500ms", elapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for SSE read to abort after context cancellation")
	}
	_ = resp.Body.Close()

	select {
	case <-serverObservedCancel:
	case <-time.After(2 * time.Second):
		t.Fatal("local loopback server did not observe stream cancellation")
	}

	if leaseReleased.Load() != 1 {
		t.Fatalf("leaseReleased = %d, want 1", leaseReleased.Load())
	}
	if cloudCalls.Load() != 0 {
		t.Fatalf("cloudCalls = %d, want 0", cloudCalls.Load())
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		runtime.GC()
		if runtime.NumGoroutine() <= baseGoroutines+2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if cur := runtime.NumGoroutine(); cur > baseGoroutines+2 {
		t.Fatalf("goroutine count after cancel = %d, baseline = %d (leaked goroutines)", cur, baseGoroutines)
	}

	// Pre-canceled request through AirlockHandler must fail closed (408) rather than defaulting to 200 OK.
	canceledCtx, cancelNow := context.WithCancel(context.Background())
	cancelNow()
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		cloudCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(DefaultPolicyConfig()),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		DecisionResolver: func(context.Context, string, PolicyDecision) DecisionChoice {
			return DecisionFallbackLocal
		},
		LocalFallbackResolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
			return LocalFallbackTarget{BaseURL: localSrv.URL, ModelID: "qwen-cancel"}, true, nil
		},
	})
	defer handler.CloseIdleConnections()
	hReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(payload)).WithContext(canceledCtx)
	hReq.Header.Set("Content-Type", "application/json")
	hRec := httptest.NewRecorder()
	handler.ServeHTTP(hRec, hReq)
	if hRec.Code != http.StatusRequestTimeout || cloudCalls.Load() != 0 {
		t.Fatalf("pre-canceled AirlockHandler code=%d cloudCalls=%d, want 408/0", hRec.Code, cloudCalls.Load())
	}
}

func mustMarshalJSONString(s string) string {
	raw, _ := json.Marshal(s)
	return string(raw)
}

func TestAirlockLocalFallbackHungErrorBodyReleasesLeasePromptly(t *testing.T) {
	t.Parallel()

	pemKey := testBlockedPEMKey()

	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("cloud upstream must never be called on local fallback 500")
		w.WriteHeader(http.StatusOK)
	}))
	defer cloudSrv.Close()

	for _, isStream := range []bool{false, true} {
		name := "non_streaming_json"
		if isStream {
			name = "streaming_sse"
		}
		t.Run(name, func(t *testing.T) {
			releaseHungServer := make(chan struct{})
			var releaseServerOnce sync.Once
			unblockHungServer := func() {
				releaseServerOnce.Do(func() { close(releaseHungServer) })
			}

			localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if isStream {
					w.Header().Set("Content-Type", "text/event-stream")
				} else {
					w.Header().Set("Content-Type", "application/json")
				}
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = io.WriteString(w, `{"error":"hung`)
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				<-releaseHungServer
			}))
			defer func() {
				unblockHungServer()
				localSrv.Close()
			}()

			payload, _ := json.Marshal(map[string]any{
				"model":  "gpt-5",
				"stream": isStream,
				"messages": []map[string]any{
					{"role": "user", "content": pemKey},
				},
			})

			runCase := func(mode string) {
				var activeLeases atomic.Int32
				leaseReleased := make(chan struct{})
				var releaseOnce sync.Once

				cfg := AirlockConfig{
					Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
					Policy:   NewPolicyEngine(DefaultPolicyConfig()),
					Vault:    NewVault(VaultConfig{}),
					Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
					DecisionResolver: func(context.Context, string, PolicyDecision) DecisionChoice {
						return DecisionFallbackLocal
					},
					LocalFallbackResolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
						activeLeases.Add(1)
						return LocalFallbackTarget{
							BaseURL: localSrv.URL,
							ModelID: "qwen-hung-500",
							Release: func() {
								activeLeases.Add(-1)
								releaseOnce.Do(func() { close(leaseReleased) })
							},
						}, true, nil
					},
				}

				type callResult struct {
					status int
					body   string
					err    error
				}
				done := make(chan callResult, 1)

				if mode == "round_tripper" {
					rt := NewAirlockRoundTripper(cloudSrv.Client().Transport, cfg)
					defer rt.CloseIdleConnections()
					go func() {
						req, _ := http.NewRequest(http.MethodPost, cloudSrv.URL+"/v1/chat/completions", bytes.NewReader(payload))
						req.Header.Set("Content-Type", "application/json")
						resp, err := (&http.Client{Transport: rt}).Do(req)
						if err != nil {
							done <- callResult{err: err}
							return
						}
						raw, _ := io.ReadAll(resp.Body)
						_ = resp.Body.Close()
						done <- callResult{status: resp.StatusCode, body: string(raw)}
					}()
				} else {
					handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
						t.Error("cloud handler must never be called")
						w.WriteHeader(http.StatusOK)
					}), cfg)
					defer handler.CloseIdleConnections()
					go func() {
						req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(payload))
						req.Header.Set("Content-Type", "application/json")
						rec := httptest.NewRecorder()
						handler.ServeHTTP(rec, req)
						done <- callResult{status: rec.Code, body: rec.Body.String()}
					}()
				}

				select {
				case <-leaseReleased:
				case <-time.After(400 * time.Millisecond):
					t.Fatalf("%s(%s): lease still held (active=%d) after 400ms on hung HTTP 500 response body", name, mode, activeLeases.Load())
				}

				select {
				case res := <-done:
					if res.err != nil {
						t.Fatalf("%s(%s): unexpected error: %v", name, mode, res.err)
					}
					if res.status != http.StatusServiceUnavailable || !strings.Contains(res.body, "local_fallback_upstream_http_500") {
						t.Fatalf("%s(%s): status=%d body=%s, want 503 local_fallback_upstream_http_500", name, mode, res.status, res.body)
					}
				case <-time.After(400 * time.Millisecond):
					t.Fatalf("%s(%s): fallback response blocked on hung HTTP 500 body", name, mode)
				}

				if got := activeLeases.Load(); got != 0 {
					t.Fatalf("%s(%s): activeLeases = %d, want 0", name, mode, got)
				}
			}

			runCase("round_tripper")
			runCase("handler")
		})
	}
}

type singleShotUnexpectedEOFBody struct {
	chunk string
	sent  bool
}

func (b *singleShotUnexpectedEOFBody) Read(p []byte) (int, error) {
	if !b.sent {
		b.sent = true
		n := copy(p, b.chunk)
		return n, io.ErrUnexpectedEOF
	}
	return 0, io.EOF
}

func (b *singleShotUnexpectedEOFBody) Close() error { return nil }

func TestAirlockLocalFallbackInterruptedSSEStreamAbortsDownstream(t *testing.T) {
	t.Parallel()

	pemKey := testBlockedPEMKey()
	ssePayload, _ := json.Marshal(map[string]any{
		"model":  "gpt-5",
		"stream": true,
		"messages": []map[string]any{
			{"role": "user", "content": pemKey},
		},
	})

	// Upstream local server flushes HTTP 200 SSE headers and one event, then
	// aborts mid-stream without sending a clean chunked EOF terminator.
	abortedLocalSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial {{EMAIL_1}}\"}}]}\n\n")
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		panic(http.ErrAbortHandler)
	}))
	defer abortedLocalSrv.Close()

	for _, withVaultSession := range []bool{false, true} {
		modeName := "no_rehydration"
		if withVaultSession {
			modeName = "with_rehydration"
		}
		t.Run(modeName, func(t *testing.T) {
			vault := NewVault(VaultConfig{})
			const sessID = "sess-sse-abort"
			if withVaultSession {
				_ = vault.GetOrCreatePlaceholder(sessID, CategoryEmail, "alice@linger.internal")
			}

			var activeLeases atomic.Int32
			newCfg := func(customTransport http.RoundTripper) AirlockConfig {
				return AirlockConfig{
					Detector:               NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
					Policy:                 NewPolicyEngine(DefaultPolicyConfig()),
					Vault:                  vault,
					Logger:                 slog.New(slog.NewJSONHandler(io.Discard, nil)),
					SessionIDFunc:          func(*http.Request) string { return sessID },
					LocalFallbackTransport: customTransport,
					DecisionResolver: func(context.Context, string, PolicyDecision) DecisionChoice {
						return DecisionFallbackLocal
					},
					LocalFallbackResolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
						activeLeases.Add(1)
						return LocalFallbackTarget{
							BaseURL: abortedLocalSrv.URL,
							ModelID: "qwen-abort-sse",
							Release: func() { activeLeases.Add(-1) },
						}, true, nil
					},
				}
			}

			// 1. Real HTTP/1.1 server wrapping AirlockHandler: client MUST observe an
			// interrupted-stream error (io.ErrUnexpectedEOF / non-nil), NOT a clean EOF.
			handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				t.Error("cloud handler must never be called")
				w.WriteHeader(http.StatusOK)
			}), newCfg(nil))
			defer handler.CloseIdleConnections()

			proxySrv := httptest.NewServer(handler)
			defer proxySrv.Close()

			req, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/v1/chat/completions", bytes.NewReader(ssePayload))
			req.Header.Set("Content-Type", "application/json")
			resp, err := proxySrv.Client().Do(req)
			if err != nil {
				t.Fatalf("proxySrv.Client().Do: %v", err)
			}
			partial, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if readErr == nil {
				t.Fatalf("HTTP/1.1 downstream client received clean nil EOF on aborted SSE stream (partial=%q); want non-nil interrupted stream error", string(partial))
			}
			if !errors.Is(readErr, io.ErrUnexpectedEOF) {
				t.Fatalf("HTTP/1.1 downstream client readErr = %v, want io.ErrUnexpectedEOF", readErr)
			}
			if withVaultSession && !strings.Contains(string(partial), "alice@linger.internal") {
				t.Fatalf("flushed first chunk was not rehydrated before abort: %q", string(partial))
			}

			// 2. Direct ResponseRecorder call: ServeHTTP MUST abort via http.ErrAbortHandler
			// rather than returning normally with a truncated 200 body.
			rec := httptest.NewRecorder()
			recReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(ssePayload))
			recReq.Header.Set("Content-Type", "application/json")
			var recovered any
			func() {
				defer func() { recovered = recover() }()
				handler.ServeHTTP(rec, recReq)
			}()
			if recoveredErr, ok := recovered.(error); !ok || !errors.Is(recoveredErr, http.ErrAbortHandler) {
				t.Fatalf("ResponseRecorder ServeHTTP recovered = %v, want http.ErrAbortHandler", recovered)
			}

			// 3. RoundTripper sticky error when upstream Read returns (n > 0, io.ErrUnexpectedEOF)
			// followed by (0, io.EOF) on subsequent Read.
			stickyTransport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				hdr := make(http.Header)
				hdr.Set("Content-Type", "text/event-stream")
				return &http.Response{
					StatusCode: http.StatusOK,
					Status:     "200 OK",
					Header:     hdr,
					Body: &singleShotUnexpectedEOFBody{
						chunk: "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"chunk {{EMAIL_1}}\"}}]}\n\n",
					},
					Request: r,
				}, nil
			})
			rt := NewAirlockRoundTripper(http.DefaultTransport, newCfg(stickyTransport))
			rtReq, _ := http.NewRequest(http.MethodPost, "https://api.openai.com/v1/chat/completions", bytes.NewReader(ssePayload))
			rtReq.Header.Set("Content-Type", "application/json")
			rtResp, rtErr := rt.RoundTrip(rtReq)
			if rtErr != nil {
				t.Fatalf("rt.RoundTrip: %v", rtErr)
			}
			_, stickyReadErr := io.ReadAll(rtResp.Body)
			_ = rtResp.Body.Close()
			if !errors.Is(stickyReadErr, io.ErrUnexpectedEOF) {
				t.Fatalf("RoundTripper sticky SSE readErr = %v, want io.ErrUnexpectedEOF", stickyReadErr)
			}

			if got := activeLeases.Load(); got != 0 {
				t.Fatalf("activeLeases after aborted SSE streams = %d, want 0", got)
			}
		})
	}
}

func TestAirlockLocalFallbackLoopbackHostContractConsistency(t *testing.T) {
	t.Parallel()

	allowedHosts := []string{
		"127.0.0.1",
		"127.0.0.2",
		"127.255.255.254",
		"::1",
		"::ffff:127.0.0.1",
		"localhost",
		"LOCALHOST.",
	}
	for _, host := range allowedHosts {
		if !isStrictLoopbackFallbackHost(host) {
			t.Fatalf("isStrictLoopbackFallbackHost(%q) = false, want true", host)
		}
		targetURL := "http://" + host + ":18302/v1"
		if strings.Contains(host, ":") {
			targetURL = "http://[" + host + "]:18302/v1"
		}
		if _, _, reason, ok := validateAndBuildLocalFallbackURL(
			LocalFallbackTarget{BaseURL: targetURL, ModelID: "m"},
			ProtocolOpenAIChat,
			"/v1/chat/completions",
		); !ok {
			t.Fatalf("validateAndBuildLocalFallbackURL(%q) rejected with reason=%q, want ok", targetURL, reason)
		}
	}

	dialFn := newStrictLoopbackFallbackDialContext(
		func(context.Context, string) ([]net.IPAddr, error) {
			return []net.IPAddr{{IP: net.ParseIP("127.0.0.2")}}, nil
		},
		func(_ context.Context, _, addr string) (net.Conn, error) {
			c1, c2 := net.Pipe()
			_ = c2.Close()
			return c1, nil
		},
	)
	for _, validAddr := range []string{"127.0.0.2:18302", "[::1]:18302", "[::ffff:127.0.0.1]:18302", "localhost:18302"} {
		conn, err := dialFn(context.Background(), "tcp", validAddr)
		if err != nil {
			t.Fatalf("dialFn(%q) unexpected error: %v", validAddr, err)
		}
		_ = conn.Close()
	}

	const wantLoopbackContract = "127.0.0.0/8, ::1, or ::ffff:127.0.0.0/104"
	if _, err := dialFn(context.Background(), "tcp", "10.0.0.1:18302"); err == nil || !strings.Contains(err.Error(), wantLoopbackContract) {
		t.Fatalf("dialFn non-loopback IP err = %v, want contract message mentioning %s", err, wantLoopbackContract)
	}
	if _, err := dialFn(context.Background(), "tcp", "example.internal:18302"); err == nil || !strings.Contains(err.Error(), wantLoopbackContract) {
		t.Fatalf("dialFn non-loopback host err = %v, want contract message mentioning %s", err, wantLoopbackContract)
	}
	rebindDial := newStrictLoopbackFallbackDialContext(
		func(context.Context, string) ([]net.IPAddr, error) {
			return []net.IPAddr{{IP: net.ParseIP("198.51.100.42")}}, nil
		},
		func(context.Context, string, string) (net.Conn, error) {
			t.Fatal("raw dial must never run on non-loopback localhost resolution")
			return nil, errors.New("unreachable")
		},
	)
	if _, err := rebindDial(context.Background(), "tcp", "localhost:18302"); err == nil || !strings.Contains(err.Error(), wantLoopbackContract) {
		t.Fatalf("rebindDial non-loopback localhost err = %v, want contract message mentioning %s", err, wantLoopbackContract)
	}
}

func TestAirlockLocalFallbackPreserves3245SensitiveHeaderFailClosed(t *testing.T) {
	t.Parallel()

	const (
		openAIKey    = "sk-cloud-openai-secret-credential-1111"
		anthropicKey = "sk-ant-cloud-secret-credential-2222"
		awsKey       = "AKIAIOSFODNN7EXAMPLE"
	)
	pemPayload, _ := json.Marshal(map[string]any{
		"model": "gpt-5",
		"messages": []map[string]any{
			{"role": "user", "content": testBlockedPEMKey()},
		},
	})

	cases := []struct {
		name    string
		headers http.Header
		noLeak  string
	}{
		{
			name: "custom_header_with_cloud_api_key",
			headers: http.Header{
				"Content-Type":    []string{"application/json"},
				"X-Custom-Secret": []string{openAIKey},
			},
			noLeak: openAIKey,
		},
		{
			name: "custom_header_with_pii_email",
			headers: http.Header{
				"Content-Type":     []string{"application/json"},
				"X-Custom-Account": []string{"founder@linger.internal"},
			},
			noLeak: "founder@linger.internal",
		},
		{
			name: "cookie_with_secret_assignment",
			headers: http.Header{
				"Content-Type": []string{"application/json"},
				"Cookie":       []string{"api_key=" + openAIKey},
			},
			noLeak: openAIKey,
		},
		{
			name: "proxy_authorization_basic_credentials",
			headers: http.Header{
				"Content-Type":        []string{"application/json"},
				"Proxy-Authorization": []string{"Basic dXNlcjpwYXNz"},
			},
			noLeak: "dXNlcjpwYXNz",
		},
		{
			name: "cross_domain_openai_key_in_x_goog_api_key",
			headers: http.Header{
				"Content-Type":   []string{"application/json"},
				"X-Goog-Api-Key": []string{anthropicKey},
			},
			noLeak: anthropicKey,
		},
		{
			name: "conflicting_authorization_plus_api_key",
			headers: http.Header{
				"Content-Type":  []string{"application/json"},
				"Authorization": []string{"Bearer " + openAIKey},
				"Api-Key":       []string{awsKey},
			},
			noLeak: awsKey,
		},
	}

	for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModeStrict} {
		for _, tc := range cases {
			t.Run(string(mode)+"/"+tc.name, func(t *testing.T) {
				t.Parallel()

				var cloudCalls, localCalls atomic.Int32
				cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					cloudCalls.Add(1)
					w.WriteHeader(http.StatusOK)
				}))
				defer cloudSrv.Close()

				localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					localCalls.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"local"}}]}`)
				}))
				defer localSrv.Close()

				polCfg := DefaultPolicyConfig()
				polCfg.Mode = mode
				newCfg := func() AirlockConfig {
					return AirlockConfig{
						Detector:      NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
						Policy:        NewPolicyEngine(polCfg),
						Vault:         NewVault(VaultConfig{}),
						Logger:        slog.New(slog.NewJSONHandler(io.Discard, nil)),
						SessionIDFunc: func(*http.Request) string { return "sess-3245-hdr-guard" },
						DecisionResolver: func(context.Context, string, PolicyDecision) DecisionChoice {
							return DecisionFallbackLocal
						},
						LocalFallbackResolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
							localCalls.Add(1)
							return LocalFallbackTarget{BaseURL: localSrv.URL, ModelID: "qwen-never"}, true, nil
						},
					}
				}

				// 1. AirlockRoundTripper must reject with 403 PRIVACY_AIRLOCK_HEADER_BLOCKED before fallback.
				rt := NewAirlockRoundTripper(cloudSrv.Client().Transport, newCfg())
				defer rt.CloseIdleConnections()
				req, _ := http.NewRequest(http.MethodPost, cloudSrv.URL+"/v1/chat/completions", bytes.NewReader(pemPayload))
				for k, vals := range tc.headers {
					req.Header[k] = append([]string(nil), vals...)
				}
				resp, err := (&http.Client{Transport: rt}).Do(req)
				if err != nil {
					t.Fatalf("RoundTripper Do: %v", err)
				}
				raw, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusForbidden ||
					!strings.Contains(string(raw), "PRIVACY_AIRLOCK_HEADER_BLOCKED") ||
					!strings.Contains(string(raw), "sensitive_request_header") {
					t.Fatalf("RoundTripper status=%d body=%s, want 403 PRIVACY_AIRLOCK_HEADER_BLOCKED (sensitive_request_header)", resp.StatusCode, string(raw))
				}
				if tc.noLeak != "" && strings.Contains(string(raw), tc.noLeak) {
					t.Fatalf("RoundTripper rejection leaked secret %q in body=%s", tc.noLeak, string(raw))
				}

				// 2. AirlockHandler must reject identically with 0 cloud and 0 local fallback calls.
				handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					cloudCalls.Add(1)
					w.WriteHeader(http.StatusOK)
				}), newCfg())
				defer handler.CloseIdleConnections()
				hReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(pemPayload))
				for k, vals := range tc.headers {
					hReq.Header[k] = append([]string(nil), vals...)
				}
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, hReq)
				if rec.Code != http.StatusForbidden ||
					!strings.Contains(rec.Body.String(), "PRIVACY_AIRLOCK_HEADER_BLOCKED") ||
					!strings.Contains(rec.Body.String(), "sensitive_request_header") {
					t.Fatalf("Handler status=%d body=%s, want 403 PRIVACY_AIRLOCK_HEADER_BLOCKED (sensitive_request_header)", rec.Code, rec.Body.String())
				}
				if tc.noLeak != "" && strings.Contains(rec.Body.String(), tc.noLeak) {
					t.Fatalf("Handler rejection leaked secret %q in body=%s", tc.noLeak, rec.Body.String())
				}

				if cloudCalls.Load() != 0 || localCalls.Load() != 0 {
					t.Fatalf("expected 0 cloud and 0 local fallback calls, got cloud=%d local=%d", cloudCalls.Load(), localCalls.Load())
				}
			})
		}
	}
}

func TestNewLocalFallbackLoopbackTransportDoesNotCloneGlobalDefaultTransport(t *testing.T) {
	origDefault := http.DefaultTransport
	sentinel := &http.Transport{
		Proxy:           http.ProxyFromEnvironment,
		MaxConnsPerHost: 777,
	}
	http.DefaultTransport = sentinel
	defer func() {
		http.DefaultTransport = origDefault
	}()

	tr := newLocalFallbackLoopbackTransport()
	if tr == nil {
		t.Fatal("newLocalFallbackLoopbackTransport returned nil")
	}
	if tr == sentinel {
		t.Fatal("newLocalFallbackLoopbackTransport returned global http.DefaultTransport pointer")
	}
	if tr.MaxConnsPerHost == 777 {
		t.Fatalf("newLocalFallbackLoopbackTransport inherited mutated http.DefaultTransport state (MaxConnsPerHost=%d)", tr.MaxConnsPerHost)
	}
	if tr.Proxy != nil {
		t.Fatal("newLocalFallbackLoopbackTransport must set Proxy = nil")
	}
	if tr.DialContext == nil {
		t.Fatal("newLocalFallbackLoopbackTransport must set strict loopback DialContext")
	}
	if tr.TLSHandshakeTimeout <= 0 || tr.ExpectContinueTimeout <= 0 || tr.IdleConnTimeout <= 0 {
		t.Fatalf("newLocalFallbackLoopbackTransport missing explicit timeouts: tls=%v expect=%v idle=%v",
			tr.TLSHandshakeTimeout, tr.ExpectContinueTimeout, tr.IdleConnTimeout)
	}
	if _, err := tr.DialContext(context.Background(), "tcp", "198.51.100.10:443"); err == nil {
		t.Fatal("expected non-loopback dial on local fallback transport to fail closed")
	}
}

func TestIsRemoteNonLoopbackMediaURLRejectsLocalPathsMalformedAndNonLoopbackFailClosed(t *testing.T) {
	t.Parallel()

	blockedInputs := []string{
		"",
		"   ",
		"\t\r\n",
		"/etc/passwd",
		"../../../.ssh/id_rsa",
		"./foo.png",
		"../secret.pdf",
		"relative/image.png",
		`C:\Windows\win.ini`,
		"C:/Windows/win.ini",
		`\\server\share\secret.png`,
		"//evil.example.com/ssrf.png",
		"///etc/passwd",
		"file:///etc/passwd",
		"file://localhost/etc/passwd",
		"ftp://127.0.0.1:21/test.png",
		"gopher://127.0.0.1:70/_",
		"javascript:alert(1)",
		"blob:http://127.0.0.1:8000/uuid",
		"http:/127.0.0.1:8000/a.png",
		"http:127.0.0.1:8000/a.png",
		"https://evil.example.com/ssrf.png",
		"http://169.254.169.254/latest/meta-data",
		"http://0.0.0.0:8000/a.png",
		"http://[::]:8000/a.png",
		"http://0177.0.0.1:8000/a.png",
		"http://2130706433:8000/a.png",
		"http://[::1%25lo0]:8000/a.png",
		"http://user:pass@127.0.0.1:8000/a.png",
		"http://127.0.0.1:8000/a.png\n",
		"http://127.0.0.1:0/a.png",
		"http://127.0.0.1:99999/a.png",
		"data:",
		"data:no-comma-payload",
		"data://127.0.0.1/etc/passwd",
		"data:../../etc/passwd,abc",
		"data:image/png;base64,not valid$$$",
		"data:image/png;base64,iVBORw0KGgo=\x00",
	}

	for _, raw := range blockedInputs {
		if !isRemoteNonLoopbackMediaURL(raw) {
			t.Errorf("isRemoteNonLoopbackMediaURL(%q) = false (allowed), want true (blocked)", raw)
		}
	}

	allowedInputs := []string{
		"data:image/png;base64,iVBORw0KGgo=",
		"data:text/plain,clean",
		"data:text/plain;charset=utf-8,hello%20world",
		"data:,plain-ascii",
		"data:;base64,SGVsbG8=",
		"http://127.0.0.1:8000/media/image.png",
		"http://[::1]:8000/media/image.png",
		"http://localhost:8000/media/image.png",
		"https://127.0.0.1:8443/v1/files/audio.wav",
	}

	for _, raw := range allowedInputs {
		if isRemoteNonLoopbackMediaURL(raw) {
			t.Errorf("isRemoteNonLoopbackMediaURL(%q) = true (blocked), want false (allowed)", raw)
		}
	}

	// End-to-end RoundTripper check: bare local paths in image_url / file_url / source.url
	// are blocked with 403 PRIVACY_AIRLOCK_REMOTE_MEDIA_BLOCKED and 0 cloud/local hits.
	var cloudHits, localHits atomic.Int32
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		cloudHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer cloudSrv.Close()

	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"local ok"}}]}`)
	}))
	defer localSrv.Close()

	rt := NewAirlockRoundTripper(cloudSrv.Client().Transport, AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(DefaultPolicyConfig()),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		DecisionResolver: func(context.Context, string, PolicyDecision) DecisionChoice {
			return DecisionFallbackLocal
		},
		LocalFallbackResolver: func(context.Context, WireProtocol) (LocalFallbackTarget, bool, error) {
			return LocalFallbackTarget{BaseURL: localSrv.URL, ModelID: "qwen-local"}, true, nil
		},
	})
	defer rt.CloseIdleConnections()
	client := &http.Client{Transport: rt}

	pemKey := testBlockedPEMKey()
	for _, localPath := range []string{"/etc/passwd", "../../../.ssh/id_rsa", `C:\Windows\win.ini`} {
		body, _ := json.Marshal(map[string]any{
			"model": "gpt-5",
			"messages": []map[string]any{
				{
					"role": "user",
					"content": []map[string]any{
						{"type": "text", "text": pemKey},
						{"type": "image_url", "image_url": map[string]any{"url": localPath}},
					},
				},
			},
		})
		req, _ := http.NewRequest(http.MethodPost, cloudSrv.URL+"/v1/chat/completions", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("client.Do(%q): %v", localPath, err)
		}
		rawBody, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(rawBody), CodeAirlockRemoteMediaBlocked) {
			t.Fatalf("localPath %q status=%d body=%s, want 403 %s", localPath, resp.StatusCode, string(rawBody), CodeAirlockRemoteMediaBlocked)
		}
	}
	if cloudHits.Load() != 0 || localHits.Load() != 0 {
		t.Fatalf("expected 0 cloud and 0 local hits on local filesystem media paths, got cloud=%d local=%d", cloudHits.Load(), localHits.Load())
	}
}
