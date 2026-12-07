package privacy

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAirlockRoundTripperOpenAIChatJSONAndSSE(t *testing.T) {
	t.Parallel()

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	auditStore := NewAuditStore(50)
	vault := NewVault(VaultConfig{})
	detector := NewHybridDetector(DetectorConfig{
		EnableHighEntropy: true,
		Glossary: []GlossaryEntry{
			{Term: "Acme Robotics", Category: CategoryCompany},
		},
	})

	secretKey := "sk-live-secret-token-9876543210abcdef"
	secretEmail := "cto@acme-robotics.internal"

	var upstreamReceived string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bodyBytes, _ := io.ReadAll(r.Body)
		upstreamReceived = string(bodyBytes)

		// Upstream must NEVER see raw secrets or internal session headers.
		if r.Header.Get(HeaderSessionID) != "" || r.Header.Get(HeaderDecisionChoice) != "" {
			t.Errorf("internal privacy headers leaked upstream")
		}
		if strings.Contains(upstreamReceived, secretKey) || strings.Contains(upstreamReceived, secretEmail) || strings.Contains(upstreamReceived, "Acme Robotics") {
			t.Errorf("raw sensitive values leaked upstream: %s", upstreamReceived)
		}

		var reqBody struct {
			Stream bool `json:"stream"`
		}
		_ = json.Unmarshal(bodyBytes, &reqBody)
		if reqBody.Stream {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			chunks := []string{
				"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Rotated key {{SEC\"}}]}\n\n",
				"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"RET_1}} for {{COMP\"}}]}\n\n",
				"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ANY_1}} ({{EMAIL_1}})\"}}]}\n\n",
				"data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
				"data: [DONE]\n\n",
			}
			for _, ch := range chunks {
				_, _ = io.WriteString(w, ch)
				if flusher != nil {
					flusher.Flush()
				}
			}
			return
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{
					"message": map[string]any{
						"role":    "assistant",
						"content": "Confirmed for {{COMPANY_1}} ({{EMAIL_1}}) using {{SECRET_1}}.",
					},
				},
			},
		})
	}))
	defer upstream.Close()

	var currentSession string
	rt := NewAirlockRoundTripper(upstream.Client().Transport, AirlockConfig{
		Detector:      detector,
		Policy:        NewPolicyEngine(DefaultPolicyConfig()),
		Vault:         vault,
		AuditSink:     auditStore,
		Logger:        logger,
		SessionIDFunc: func(*http.Request) string { return currentSession },
	})
	client := &http.Client{Transport: rt}

	t.Run("JSON round-trip pseudonymizes and re-hydrates", func(t *testing.T) {
		currentSession = "sess-json"
		payload := map[string]any{
			"model": "gpt-5",
			"messages": []map[string]any{
				{"role": "user", "content": "Help Acme Robotics (" + secretEmail + ") rotate " + secretKey},
			},
		}
		raw, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(HeaderSessionID, "spoofed-client-session")

		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("round trip failed: %v", err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("unexpected status %d", resp.StatusCode)
		}
		if resp.Header.Get(HeaderAirlockAction) != string(ActionPseudonymize) {
			t.Fatalf("expected action=pseudonymize, got %q", resp.Header.Get(HeaderAirlockAction))
		}
		body, _ := io.ReadAll(resp.Body)
		if !strings.Contains(string(body), "Acme Robotics") || !strings.Contains(string(body), secretEmail) || !strings.Contains(string(body), secretKey) {
			t.Fatalf("response was not re-hydrated: %s", body)
		}
	})

	t.Run("SSE round-trip restores split placeholders across frames", func(t *testing.T) {
		currentSession = "sess-sse"
		payload := map[string]any{
			"model":  "gpt-5",
			"stream": true,
			"messages": []map[string]any{
				{"role": "user", "content": "Audit Acme Robotics (" + secretEmail + ") key " + secretKey},
			},
		}
		raw, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(HeaderSessionID, "spoofed-sse-session")

		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("sse round trip failed: %v", err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()

		var text strings.Builder
		for _, line := range strings.Split(string(body), "\n") {
			if !strings.HasPrefix(line, "data: ") || line == "data: [DONE]" {
				continue
			}
			var f struct {
				Choices []struct {
					Delta struct {
						Content string `json:"content"`
					} `json:"delta"`
				} `json:"choices"`
			}
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &f); err != nil {
				t.Fatalf("invalid SSE frame: %v", err)
			}
			for _, c := range f.Choices {
				text.WriteString(c.Delta.Content)
			}
		}
		want := "Rotated key " + secretKey + " for Acme Robotics (" + secretEmail + ")"
		if text.String() != want {
			t.Fatalf("got %q, want %q", text.String(), want)
		}

		summary := auditStore.SessionSummary("sess-sse")
		if summary.TotalMasked != 3 || summary.TotalRehydrated != 3 {
			t.Fatalf("unexpected SSE audit summary: %+v", summary)
		}
	})

	// Critical security invariant: logs & audit records must NEVER contain raw secret values.
	logs := logBuf.String()
	for _, secret := range []string{secretKey, secretEmail, "Acme Robotics"} {
		if strings.Contains(logs, secret) {
			t.Fatalf("slog output leaked raw secret %q: %s", secret, logs)
		}
	}
	auditJSON, _ := json.Marshal(auditStore.Recent(20))
	for _, secret := range []string{secretKey, secretEmail, "Acme Robotics"} {
		if strings.Contains(string(auditJSON), secret) {
			t.Fatalf("audit store leaked raw secret %q: %s", secret, auditJSON)
		}
	}
}

func TestAirlockHandlerBlockAndDecisionCardOverridesAndAnthropic(t *testing.T) {
	t.Parallel()

	auditStore := NewAuditStore(50)
	vault := NewVault(VaultConfig{})
	pemKey := "-----BEGIN PRIVATE KEY-----\nABCDEF1234567890\n-----END PRIVATE KEY-----"

	upstreamCalls := 0
	upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls++
		raw, _ := io.ReadAll(r.Body)
		if strings.Contains(string(raw), "ABCDEF1234567890") {
			t.Errorf("private key leaked upstream")
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":   "msg_1",
			"type": "message",
			"content": []map[string]any{
				{"type": "text", "text": "Inspecting {{PRIVATE_KEY_1}} safely."},
			},
		})
	})

	var resolvedChoice DecisionChoice
	handler := NewAirlockHandler(upstream, AirlockConfig{
		Detector:  NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:    NewPolicyEngine(DefaultPolicyConfig()),
		Vault:     vault,
		AuditSink: auditStore,
		Logger:    slog.New(slog.NewJSONHandler(io.Discard, nil)),
		DecisionResolver: func(_ context.Context, _ string, _ PolicyDecision) DecisionChoice {
			return resolvedChoice
		},
	})

	makeReq := func(spoofedHeader string) *http.Request {
		payload := map[string]any{
			"model":  "claude-sonnet-4-5",
			"system": "Review this key",
			"messages": []map[string]any{
				{"role": "user", "content": pemKey},
			},
		}
		raw, _ := json.Marshal(payload)
		req := httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(HeaderSessionID, "sess-block")
		if spoofedHeader != "" {
			req.Header.Set(HeaderDecisionChoice, spoofedHeader)
		}
		return req
	}

	// 1. Default block without decision aborts before reaching upstream.
	resolvedChoice = ""
	rec1 := httptest.NewRecorder()
	handler.ServeHTTP(rec1, makeReq(""))
	if rec1.Code != http.StatusForbidden || upstreamCalls != 0 {
		t.Fatalf("expected 403 block with 0 upstream calls, got %d (calls=%d)", rec1.Code, upstreamCalls)
	}
	if strings.Contains(rec1.Body.String(), "ABCDEF1234567890") {
		t.Fatalf("blocked response body leaked raw secret")
	}

	// 2. Owner chooses fallback_local via authenticated DecisionResolver -> 428 Precondition Required.
	resolvedChoice = DecisionFallbackLocal
	rec2 := httptest.NewRecorder()
	handler.ServeHTTP(rec2, makeReq(""))
	if rec2.Code != http.StatusPreconditionRequired || upstreamCalls != 0 {
		t.Fatalf("expected 428 fallback_local, got %d (calls=%d)", rec2.Code, upstreamCalls)
	}
	if !strings.Contains(rec2.Body.String(), "PRIVACY_AIRLOCK_FALLBACK_LOCAL") {
		t.Fatalf("expected fallback code in body: %s", rec2.Body.String())
	}

	// 3. Owner chooses pseudonymize_and_send via authenticated DecisionResolver -> masks PEM key, calls upstream, re-hydrates Anthropic response.
	resolvedChoice = DecisionPseudonymizeAndSend
	rec3 := httptest.NewRecorder()
	handler.ServeHTTP(rec3, makeReq(""))
	if rec3.Code != http.StatusOK || upstreamCalls != 1 {
		t.Fatalf("expected 200 after pseudonymize_and_send, got %d (calls=%d)", rec3.Code, upstreamCalls)
	}
	if !strings.Contains(rec3.Body.String(), "ABCDEF1234567890") {
		t.Fatalf("expected re-hydrated Anthropic response body, got %s", rec3.Body.String())
	}

	// 4. Non-inference route (/v1/models) passes straight through untouched.
	modelsHit := false
	passHandler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		modelsHit = true
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"data":[]}`)
	}), AirlockConfig{Logger: slog.New(slog.NewJSONHandler(io.Discard, nil))})
	rec4 := httptest.NewRecorder()
	passHandler.ServeHTTP(rec4, httptest.NewRequest(http.MethodGet, "/v1/models", nil))
	if !modelsHit || rec4.Code != http.StatusOK {
		t.Fatalf("expected /v1/models passthrough, got hit=%v code=%d", modelsHit, rec4.Code)
	}

	// 5. Handler SSE streaming re-hydrates Anthropic delta frames incrementally.
	sseVault := NewVault(VaultConfig{})
	sseHandler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Mail {{EM\"}}\n\n")
		_, _ = io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"AIL_1}} ok\"}}\n\n")
		_, _ = io.WriteString(w, "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n")
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{}),
		Policy:   NewPolicyEngine(DefaultPolicyConfig()),
		Vault:    sseVault,
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	sseBody, _ := json.Marshal(map[string]any{
		"model":    "claude-sonnet-4-5",
		"stream":   true,
		"messages": []map[string]any{{"role": "user", "content": "Reply to ops@private.local"}},
	})
	sseReq := httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewReader(sseBody))
	sseReq.Header.Set("Content-Type", "application/json")
	sseReq.Header.Set(HeaderSessionID, "sess-handler-sse")
	rec5 := httptest.NewRecorder()
	sseHandler.ServeHTTP(rec5, sseReq)
	if !strings.Contains(rec5.Body.String(), "ops@private.local") {
		t.Fatalf("expected handler SSE re-hydration, got %s", rec5.Body.String())
	}
}

func TestAirlockIgnoresSpoofedClientDecisionHeader(t *testing.T) {
	t.Parallel()

	pemKey := strings.Join([]string{
		"-----BEGIN " + "PRIVATE KEY-----",
		"TESTFIXTURE123456",
		"-----END " + "PRIVATE KEY-----",
	}, "\n")
	payload, _ := json.Marshal(map[string]any{
		"model":    "gpt-5",
		"messages": []map[string]any{{"role": "user", "content": pemKey}},
	})

	var handlerUpstreamCalls int
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handlerUpstreamCalls++
		w.WriteHeader(http.StatusOK)
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(DefaultPolicyConfig()),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})

	for _, spoofed := range []DecisionChoice{
		DecisionPseudonymizeAndSend,
		DecisionFallbackLocal,
		DecisionAbort,
		"send_as_is",
	} {
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(HeaderSessionID, "sess-spoof")
		req.Header.Set(HeaderDecisionChoice, string(spoofed))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("handler with spoofed header %q returned status %d, want 403", spoofed, rec.Code)
		}
		if rec.Header().Get(HeaderAirlockAction) != string(ActionBlock) {
			t.Fatalf("handler with spoofed header %q action = %q, want %q", spoofed, rec.Header().Get(HeaderAirlockAction), ActionBlock)
		}
	}
	if handlerUpstreamCalls != 0 {
		t.Fatalf("handler upstream called %d times on spoofed decision headers, want 0", handlerUpstreamCalls)
	}

	var rtUpstreamCalls int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rtUpstreamCalls++
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	rt := NewAirlockRoundTripper(upstream.Client().Transport, AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(DefaultPolicyConfig()),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	client := &http.Client{Transport: rt}
	req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(HeaderSessionID, "sess-rt-spoof")
	req.Header.Set(HeaderDecisionChoice, string(DecisionPseudonymizeAndSend))
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("round trip failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("round tripper with spoofed header returned %d, want 403", resp.StatusCode)
	}
	if rtUpstreamCalls != 0 {
		t.Fatalf("round tripper upstream called %d times on spoofed header, want 0", rtUpstreamCalls)
	}
}

func TestAirlockAnthropicCountTokensAndCustomProtocolPathsCannotBypass(t *testing.T) {
	t.Parallel()

	pemKey := strings.Join([]string{
		"-----BEGIN " + "PRIVATE KEY-----",
		"SECRETKEYMATERIAL999",
		"-----END " + "PRIVATE KEY-----",
	}, "\n")

	var upstreamCalls int
	var lastUpstreamBody string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls++
		raw, _ := io.ReadAll(r.Body)
		lastUpstreamBody = string(raw)
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/count_tokens") {
			_, _ = io.WriteString(w, `{"input_tokens":42}`)
			return
		}
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"Processed {{EMAIL_1}}"}}]}`)
	}))
	defer upstream.Close()

	// 1. Anthropic /v1/messages/count_tokens must be inspected and pseudonymized/blocked.
	countRT := NewAirlockRoundTripper(upstream.Client().Transport, AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{
			Glossary: []GlossaryEntry{{Term: "Project Titan", Category: CategoryCustomTerm}},
		}),
		Policy:        NewPolicyEngine(DefaultPolicyConfig()),
		Vault:         NewVault(VaultConfig{}),
		Logger:        slog.New(slog.NewJSONHandler(io.Discard, nil)),
		SessionIDFunc: func(*http.Request) string { return "sess-count" },
	})
	countClient := &http.Client{Transport: countRT}

	piiCountBody, _ := json.Marshal(map[string]any{
		"model":    "claude-sonnet-4-5",
		"system":   "Review Project Titan contract",
		"messages": []map[string]any{{"role": "user", "content": "Contact legal@titan.example"}},
	})
	reqCount, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/messages/count_tokens", bytes.NewReader(piiCountBody))
	reqCount.Header.Set("Content-Type", "application/json")
	respCount, err := countClient.Do(reqCount)
	if err != nil {
		t.Fatalf("count_tokens request failed: %v", err)
	}
	_ = respCount.Body.Close()
	if respCount.StatusCode != http.StatusOK {
		t.Fatalf("count_tokens status = %d, want 200", respCount.StatusCode)
	}
	if strings.Contains(lastUpstreamBody, "legal@titan.example") || strings.Contains(lastUpstreamBody, "Project Titan") {
		t.Fatalf("count_tokens leaked unredacted PII upstream: %s", lastUpstreamBody)
	}

	// Critical finding in /v1/messages/count_tokens must be blocked before hitting upstream.
	beforeCalls := upstreamCalls
	blockCountBody, _ := json.Marshal(map[string]any{
		"model":    "claude-sonnet-4-5",
		"messages": []map[string]any{{"role": "user", "content": pemKey}},
	})
	reqBlockCount, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/messages/count_tokens", bytes.NewReader(blockCountBody))
	reqBlockCount.Header.Set("Content-Type", "application/json")
	respBlockCount, err := countClient.Do(reqBlockCount)
	if err != nil {
		t.Fatalf("count_tokens block request failed: %v", err)
	}
	_ = respBlockCount.Body.Close()
	if respBlockCount.StatusCode != http.StatusForbidden || upstreamCalls != beforeCalls {
		t.Fatalf("count_tokens private key status=%d calls=%d->%d, want 403 and no upstream call", respBlockCount.StatusCode, beforeCalls, upstreamCalls)
	}

	// 2. Custom non-standard path (/custom/ai/infer) inspected via DefaultProtocol & WithWireProtocol.
	customRT := NewAirlockRoundTripper(upstream.Client().Transport, AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{}),
		Policy:          NewPolicyEngine(DefaultPolicyConfig()),
		Vault:           NewVault(VaultConfig{}),
		Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		DefaultProtocol: ProtocolOpenAIChat,
		SessionIDFunc:   func(*http.Request) string { return "sess-custom" },
	})
	customClient := &http.Client{Transport: customRT}

	customPayload, _ := json.Marshal(map[string]any{
		"model":    "custom-cloud",
		"messages": []map[string]any{{"role": "user", "content": "Ping bob@custom.example"}},
	})
	reqCustom, _ := http.NewRequestWithContext(
		WithWireProtocol(context.Background(), ProtocolOpenAIChat),
		http.MethodPost,
		upstream.URL+"/custom/ai/infer",
		bytes.NewReader(customPayload),
	)
	reqCustom.Header.Set("Content-Type", "application/json")
	respCustom, err := customClient.Do(reqCustom)
	if err != nil {
		t.Fatalf("custom path request failed: %v", err)
	}
	customRespBytes, _ := io.ReadAll(respCustom.Body)
	_ = respCustom.Body.Close()
	if respCustom.StatusCode != http.StatusOK {
		t.Fatalf("custom path status = %d, want 200", respCustom.StatusCode)
	}
	if strings.Contains(lastUpstreamBody, "bob@custom.example") {
		t.Fatalf("custom path bypassed Airlock and leaked email upstream: %s", lastUpstreamBody)
	}
	if !strings.Contains(string(customRespBytes), "bob@custom.example") {
		t.Fatalf("custom path response did not rehydrate email: %s", string(customRespBytes))
	}
}

func TestAirlockFailClosedWhenActiveAndPassThroughWhenOff(t *testing.T) {
	t.Parallel()

	var upstreamHits int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits++
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer upstream.Close()

	policy := NewPolicyEngine(DefaultPolicyConfig())
	rt := NewAirlockRoundTripper(upstream.Client().Transport, AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{}),
		Policy:          policy,
		Vault:           NewVault(VaultConfig{}),
		Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		MaxPayloadBytes: 128,
	})
	client := &http.Client{Transport: rt}

	handlerUpstreamHits := 0
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handlerUpstreamHits++
		w.WriteHeader(http.StatusOK)
	}), AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{}),
		Policy:          policy,
		Vault:           NewVault(VaultConfig{}),
		Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		MaxPayloadBytes: 128,
	})

	cases := []struct {
		name            string
		contentType     string
		contentEncoding string
		body            string
		wantStatus      int
		wantCode        string
	}{
		{
			name:            "compressed payload rejected",
			contentType:     "application/json",
			contentEncoding: "gzip",
			body:            `{"messages":[{"role":"user","content":"hi"}]}`,
			wantStatus:      http.StatusUnsupportedMediaType,
			wantCode:        "PRIVACY_AIRLOCK_UNSUPPORTED_ENCODING",
		},
		{
			name:        "non-JSON content type rejected",
			contentType: "text/plain",
			body:        `{"messages":[{"role":"user","content":"alice@example.com"}]}`,
			wantStatus:  http.StatusUnsupportedMediaType,
			wantCode:    "PRIVACY_AIRLOCK_UNSUPPORTED_MEDIA_TYPE",
		},
		{
			name:        "empty content type rejected",
			contentType: "",
			body:        `{"messages":[{"role":"user","content":"alice@example.com"}]}`,
			wantStatus:  http.StatusUnsupportedMediaType,
			wantCode:    "PRIVACY_AIRLOCK_UNSUPPORTED_MEDIA_TYPE",
		},
		{
			name:        "malformed JSON rejected",
			contentType: "application/json",
			body:        `{"messages":[broken`,
			wantStatus:  http.StatusBadRequest,
			wantCode:    "PRIVACY_AIRLOCK_INVALID_JSON",
		},
		{
			name:        "null JSON literal rejected",
			contentType: "application/json",
			body:        `null`,
			wantStatus:  http.StatusBadRequest,
			wantCode:    "PRIVACY_AIRLOCK_INVALID_JSON",
		},
		{
			name:        "oversized payload rejected",
			contentType: "application/json",
			body:        `{"messages":[{"role":"user","content":"` + strings.Repeat("x", 200) + `"}]}`,
			wantStatus:  http.StatusRequestEntityTooLarge,
			wantCode:    "PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE",
		},
	}

	for _, tc := range cases {
		t.Run("active/"+tc.name, func(t *testing.T) {
			// RoundTripper path
			req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", strings.NewReader(tc.body))
			if tc.contentType != "" {
				req.Header.Set("Content-Type", tc.contentType)
			}
			if tc.contentEncoding != "" {
				req.Header.Set("Content-Encoding", tc.contentEncoding)
			}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("RoundTripper returned error instead of fail-closed HTTP response: %v", err)
			}
			raw, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != tc.wantStatus || !strings.Contains(string(raw), tc.wantCode) {
				t.Fatalf("RT got status=%d body=%s, want status=%d code=%s", resp.StatusCode, string(raw), tc.wantStatus, tc.wantCode)
			}

			// Handler path
			hReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(tc.body))
			if tc.contentType != "" {
				hReq.Header.Set("Content-Type", tc.contentType)
			}
			if tc.contentEncoding != "" {
				hReq.Header.Set("Content-Encoding", tc.contentEncoding)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, hReq)
			if rec.Code != tc.wantStatus || !strings.Contains(rec.Body.String(), tc.wantCode) {
				t.Fatalf("Handler got status=%d body=%s, want status=%d code=%s", rec.Code, rec.Body.String(), tc.wantStatus, tc.wantCode)
			}
		})
	}
	if upstreamHits != 0 || handlerUpstreamHits != 0 {
		t.Fatalf("expected 0 upstream hits while fail-closed, got rt=%d handler=%d", upstreamHits, handlerUpstreamHits)
	}

	// When policy mode is PolicyModeOff, malformed JSON and non-JSON payloads pass through.
	policy.UpdateConfig(PolicyConfig{Mode: PolicyModeOff})
	reqOff, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", strings.NewReader(`{not-json`))
	reqOff.Header.Set("Content-Type", "text/plain")
	respOff, err := client.Do(reqOff)
	if err != nil {
		t.Fatalf("off-mode request failed: %v", err)
	}
	_ = respOff.Body.Close()
	if respOff.StatusCode != http.StatusOK || upstreamHits != 1 {
		t.Fatalf("off-mode status=%d hits=%d, want 200 and 1 hit", respOff.StatusCode, upstreamHits)
	}

	hReqOff := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{not-json`))
	hReqOff.Header.Set("Content-Type", "text/plain")
	recOff := httptest.NewRecorder()
	handler.ServeHTTP(recOff, hReqOff)
	if recOff.Code != http.StatusOK || handlerUpstreamHits != 1 {
		t.Fatalf("off-mode handler status=%d hits=%d, want 200 and 1 hit", recOff.Code, handlerUpstreamHits)
	}
}

func TestAirlockIgnoresSpoofedClientSessionHeaderPreventingCrossSessionVaultLeak(t *testing.T) {
	t.Parallel()

	vault := NewVault(VaultConfig{})
	victimSecret := "sk-victim-secret-9999999999999999999"
	placeholder := vault.GetOrCreatePlaceholder("victim-session", CategoryAPIKey, victimSecret)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{"message": map[string]any{"role": "assistant", "content": "Leak attempt: " + placeholder}},
			},
		})
	}))
	defer upstream.Close()

	// SessionIDFunc is nil: Airlock must isolate each request and ignore client X-Linger-Privacy-Session.
	rt := NewAirlockRoundTripper(upstream.Client().Transport, AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{}),
		Policy:   NewPolicyEngine(DefaultPolicyConfig()),
		Vault:    vault,
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	client := &http.Client{Transport: rt}

	body, _ := json.Marshal(map[string]any{
		"model":    "gpt-5",
		"messages": []map[string]any{{"role": "user", "content": "repeat " + placeholder}},
	})
	req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(HeaderSessionID, "victim-session")

	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("round trip failed: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if strings.Contains(string(raw), victimSecret) {
		t.Fatalf("cross-session Vault exfiltration succeeded via spoofed header: %s", string(raw))
	}
}

func TestAirlockFailsClosedOnUnknownAndGeminiProtocols(t *testing.T) {
	upstreamHits := 0
	var leakedHeader string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits++
		leakedHeader = r.Header.Get(HeaderSessionID) + r.Header.Get(HeaderDecisionChoice)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	audit := NewAuditStore(20)
	policyCfg := DefaultPolicyConfig()
	policyCfg.Mode = PolicyModeStandard
	cfg := AirlockConfig{
		Detector:  NewHybridDetector(DetectorConfig{}),
		Policy:    NewPolicyEngine(policyCfg),
		Vault:     NewVault(VaultConfig{}),
		AuditSink: audit,
	}

	// 1. AirlockRoundTripper rejects POST to unknown and Gemini paths fail-closed.
	rtClient := &http.Client{Transport: NewAirlockRoundTripper(http.DefaultTransport, cfg)}
	for _, tc := range []struct {
		method     string
		path       string
		wantReason string
	}{
		{http.MethodPost, "/v1beta/models/gemini-2.5-pro:generateContent", "unsupported_protocol_gemini"},
		{http.MethodPost, "/v1/custom/unrecognized", "unsupported_protocol"},
		{http.MethodPut, "/v1/custom/unrecognized", "unsupported_protocol"},
	} {
		req, _ := http.NewRequest(tc.method, upstream.URL+tc.path, strings.NewReader(`{"contents":[]}`))
		req.Header.Set("Content-Type", "application/json")
		resp, err := rtClient.Do(req)
		if err != nil {
			t.Fatalf("round trip %s %s: %v", tc.method, tc.path, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("%s %s status = %d, want 403 (body=%s)", tc.method, tc.path, resp.StatusCode, raw)
		}
		if !strings.Contains(string(raw), "PRIVACY_AIRLOCK_UNSUPPORTED_PROTOCOL") || !strings.Contains(string(raw), tc.wantReason) {
			t.Fatalf("%s %s body = %s, want PRIVACY_AIRLOCK_UNSUPPORTED_PROTOCOL/%s", tc.method, tc.path, raw, tc.wantReason)
		}
	}

	// 2. AirlockHandler enforces the exact same fail-closed rule.
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstreamHits++
		w.WriteHeader(http.StatusOK)
	}), cfg)
	rec := httptest.NewRecorder()
	hReq := httptest.NewRequest(http.MethodPost, "/v1beta/models/gemini-2.5-pro:streamGenerateContent", strings.NewReader(`{}`))
	hReq.Header.Set("Content-Type", "application/json")
	handler.ServeHTTP(rec, hReq)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "PRIVACY_AIRLOCK_UNSUPPORTED_PROTOCOL") {
		t.Fatalf("handler gemini = %d %s, want 403 fail-closed", rec.Code, rec.Body.String())
	}
	if upstreamHits != 0 {
		t.Fatalf("expected 0 upstream hits for blocked unknown/Gemini requests, got %d", upstreamHits)
	}

	// 3. Safe read-only GET /v1/models still passes through and strips internal headers.
	getReq, _ := http.NewRequest(http.MethodGet, upstream.URL+"/v1/models", nil)
	getReq.Header.Set(HeaderSessionID, "internal-sess")
	getReq.Header.Set(HeaderDecisionChoice, "abort")
	getResp, err := rtClient.Do(getReq)
	if err != nil {
		t.Fatalf("GET /v1/models: %v", err)
	}
	_ = getResp.Body.Close()
	if getResp.StatusCode != http.StatusOK || upstreamHits != 1 {
		t.Fatalf("GET /v1/models status=%d hits=%d, want 200/1", getResp.StatusCode, upstreamHits)
	}
	if leakedHeader != "" {
		t.Fatalf("internal Airlock headers leaked on read-only GET: %q", leakedHeader)
	}
}
