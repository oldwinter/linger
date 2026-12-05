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

	rt := NewAirlockRoundTripper(upstream.Client().Transport, AirlockConfig{
		Detector:  detector,
		Policy:    NewPolicyEngine(DefaultPolicyConfig()),
		Vault:     vault,
		AuditSink: auditStore,
		Logger:    logger,
	})
	client := &http.Client{Transport: rt}

	t.Run("JSON round-trip pseudonymizes and re-hydrates", func(t *testing.T) {
		payload := map[string]any{
			"model": "gpt-5",
			"messages": []map[string]any{
				{"role": "user", "content": "Help Acme Robotics (" + secretEmail + ") rotate " + secretKey},
			},
		}
		raw, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(HeaderSessionID, "sess-json")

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
		req.Header.Set(HeaderSessionID, "sess-sse")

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
