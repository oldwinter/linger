package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestLocalAiControlCommandActions(t *testing.T) {
	t.Parallel()
	d := &Daemon{
		computerID:     "comp-1",
		owners:         []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "actor-1"}},
		localAiControl: NewLocalAiController("comp-1"),
	}
	d.localAiControl.Vault().GetOrCreatePlaceholder("sess-1", privacy.CategoryEmail, "alice@example.com")

	stream := &telemetryTestStream{}
	sendCmd := func(action string, payload any) protocol.Event {
		t.Helper()
		var rawPayload json.RawMessage
		if payload != nil {
			b, err := json.Marshal(payload)
			if err != nil {
				t.Fatalf("marshal payload: %v", err)
			}
			rawPayload = b
		}
		frame := wire.CapabilityLocalAiControl{
			ProtocolVersion: wire.ProtocolVersion,
			CommandID:       "cmd-" + action,
			RunnerID:        "comp-1",
			TenantID:        "tenant-1",
			OwnerActorID:    "actor-1",
			ConnectionEpoch: 7,
			ExpiresAt:       time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
			Type:            wire.TypeExecute,
			Kind:            wire.KindLocalAiControl,
			Action:          action,
			Payload:         rawPayload,
		}
		encoded, err := json.Marshal(frame)
		if err != nil {
			t.Fatalf("marshal frame: %v", err)
		}
		before := len(stream.events)
		if err := d.handleLocalAiControlCommand(context.Background(), stream, protocol.Command{
			Type:            protocol.CommandCapabilityLocalAiControl,
			ProtocolVersion: wire.ProtocolVersion,
			CommandID:       frame.CommandID,
			RunnerID:        "comp-1",
			ConnectionEpoch: 7,
			Payload:         encoded,
		}); err != nil {
			t.Fatalf("handleLocalAiControlCommand(%s): %v", action, err)
		}
		if len(stream.events) != before+1 {
			t.Fatalf("expected 1 event for %s, got %d", action, len(stream.events)-before)
		}
		return stream.events[len(stream.events)-1]
	}

	evMesh := sendCmd("mesh_status", nil)
	if evMesh.Type != protocol.EventCapabilityLocalAiControlSucceeded {
		t.Fatalf("mesh_status failed: %s", evMesh.Type)
	}

	evGame := sendCmd("set_game_mode", map[string]any{"enabled": false})
	if evGame.Type != protocol.EventCapabilityLocalAiControlSucceeded {
		t.Fatalf("set_game_mode failed: %s", evGame.Type)
	}

	evPolicy := sendCmd("update_policy", map[string]any{"mode": "strict"})
	if evPolicy.Type != protocol.EventCapabilityLocalAiControlSucceeded {
		t.Fatalf("update_policy failed: %s", evPolicy.Type)
	}

	evPurge := sendCmd("purge_vault", map[string]any{"session_id": "sess-1"})
	if evPurge.Type != protocol.EventCapabilityLocalAiControlSucceeded {
		t.Fatalf("purge_vault failed: %s", evPurge.Type)
	}
	if d.localAiControl.Vault().HasSession("sess-1") {
		t.Fatalf("expected volatile session vault sess-1 to be purged")
	}
}

func TestLocalAiControllerInputValidationAndL1Default(t *testing.T) {
	t.Parallel()

	ctrl := NewLocalAiController("comp-validate")
	status, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status: %v", err)
	}
	pol := status["policy"].(LocalAiPolicyState)
	if pol.Mode != string(privacy.PolicyModeStandard) {
		t.Fatalf("default mode = %q, want standard", pol.Mode)
	}
	// 24 GB Mac anti-OOM default: L1 deterministic + glossary only.
	if pol.LocalClassifierEnabled {
		t.Fatalf("default LocalClassifierEnabled = true, want false for 24 GB Mac L1-default guard")
	}
	if !ctrl.AirlockActive() {
		t.Fatal("expected AirlockActive()=true for default standard mode")
	}

	// Reject invalid policy modes.
	for _, badMode := range []string{"", "yolo", "STRICT", "bypass"} {
		if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{"mode": badMode})); err == nil {
			t.Fatalf("update_policy accepted invalid mode %q", badMode)
		}
	}
	// Reject negative threshold.
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{"max_high_risk_before_block": -1})); err == nil {
		t.Fatal("update_policy accepted negative max_high_risk_before_block")
	}

	// Reject submit_decision with invalid choice or unknown decision_id.
	if _, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
		"decision_id": "non-existent",
		"choice":      "pseudonymize_and_send",
	})); err == nil {
		t.Fatal("submit_decision accepted unknown decision_id")
	}

	// Insert a real pending decision and verify invalid choice is rejected,
	// valid choice succeeds once, and replay is rejected.
	ctrl.mu.Lock()
	ctrl.pending["dec-valid-1"] = LocalAiPendingDecision{
		DecisionID:   "dec-valid-1",
		SessionID:    ctrl.sessionID,
		Reason:       "blocked_category:PRIVATE_KEY",
		EntityCounts: map[string]int{"PRIVATE_KEY": 1},
		Choices:      []string{"pseudonymize_and_send", "fallback_local", "abort"},
	}
	ctrl.pendingOrder = append(ctrl.pendingOrder, "dec-valid-1")
	ctrl.mu.Unlock()

	for _, badChoice := range []string{"", "allow", "send_as_is", "override"} {
		if _, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
			"decision_id": "dec-valid-1",
			"choice":      badChoice,
		})); err == nil {
			t.Fatalf("submit_decision accepted invalid choice %q", badChoice)
		}
	}
	if _, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
		"decision_id": "dec-valid-1",
		"choice":      "pseudonymize_and_send",
	})); err != nil {
		t.Fatalf("valid submit_decision failed: %v", err)
	}
	// Replaying the consumed decision_id must fail.
	if _, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
		"decision_id": "dec-valid-1",
		"choice":      "pseudonymize_and_send",
	})); err == nil {
		t.Fatal("submit_decision allowed replay of already-resolved decision_id")
	}
}

func readPiByokBaseURL(t *testing.T, stateDir string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(localmodels.ManagedPiDir(stateDir), "models.json"))
	if err != nil {
		t.Fatalf("read models.json: %v", err)
	}
	var doc struct {
		Providers map[string]struct {
			BaseURL string `json:"baseUrl"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal models.json: %v", err)
	}
	return doc.Providers["localmodels-byok"].BaseURL
}

func writeTestByokState(t *testing.T, stateDir string, creds localmodels.ByokCredentials) {
	t.Helper()
	if creds.ThinkingControl == "" {
		creds.ThinkingControl = "none"
	}
	if creds.NativeJSONSchema == "" {
		creds.NativeJSONSchema = "unsupported"
	}
	if err := localmodels.SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatalf("SaveByokCredentials: %v", err)
	}
	raw, err := json.Marshal(map[string]any{
		"schema":        "localmodels.model-source/v1",
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": "localmodels-byok/" + creds.ModelID,
		"model_label":   creds.ModelID,
		"gateway_url":   nil,
		"environment": map[string]string{
			"PI_CODING_AGENT_DIR": localmodels.ManagedPiDir(stateDir),
		},
	})
	if err != nil {
		t.Fatalf("marshal model-source.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, "model-source.json"), raw, 0o600); err != nil {
		t.Fatalf("write model-source.json: %v", err)
	}
}

func newAirlockWiredTestDaemon(t *testing.T, ms *localmodels.ModelSource, lib LocalModelLibrary) *Daemon {
	t.Helper()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatalf("GenerateIdentity: %v", err)
	}
	d, err := newTestDaemon(t, Options{
		ComputerID:        "comp-airlock-e2e",
		ControlPlane:      scriptedControlPlane{stream: newScriptedStream()},
		IdentityStore:     fakeStore{value: device},
		OperationResolver: &blockingResolver{entered: make(chan struct{}), release: make(chan struct{})},
		EnabledRuntimes:   []string{"pi"},
		ModelSource:       ms,
		LocalModels:       lib,
	})
	if err != nil {
		t.Fatalf("newTestDaemon: %v", err)
	}
	return d
}

func TestDaemonByokAirlockEndToEndOpenAIAndAnthropicJSONAndSSE(t *testing.T) {
	var mu sync.Mutex
	var upstreamPayloads []string

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		bodyStr := string(raw)
		mu.Lock()
		upstreamPayloads = append(upstreamPayloads, bodyStr)
		mu.Unlock()

		var req map[string]any
		_ = json.Unmarshal(raw, &req)
		stream, _ := req["stream"].(bool)

		switch r.URL.Path {
		case "/v1/chat/completions":
			if stream {
				w.Header().Set("Content-Type", "text/event-stream")
				flusher, _ := w.(http.Flusher)
				chunks := []string{
					"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Noted {{EM\"}}]}\n\n",
					"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"AIL_1}}, {{PHO\"}}]}\n\n",
					"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"NE_1}} and {{CUSTOM_TERM_1}}\"}}]}\n\n",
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
							"content": "Confirmed {{EMAIL_1}}, {{PHONE_1}}, {{CUSTOM_TERM_1}}.",
						},
					},
				},
			})
		case "/v1/messages/count_tokens":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"input_tokens":77}`)
		case "/v1/messages":
			if stream {
				w.Header().Set("Content-Type", "text/event-stream")
				flusher, _ := w.(http.Flusher)
				chunks := []string{
					"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Anthropic {{EM\"}}\n\n",
					"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"AIL_1}} / {{CUSTOM_TERM_1}}\"}}\n\n",
					"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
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
				"id":   "msg_1",
				"type": "message",
				"content": []map[string]any{
					{"type": "text", "text": "Reply to {{EMAIL_1}} regarding {{CUSTOM_TERM_1}}."},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	openAICreds := localmodels.ByokCredentials{
		Protocol:      "openai-chat",
		BaseURL:       upstream.URL,
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-test-openai",
		ModelID:       "gpt-5",
		ContextWindow: 128000,
		KeySaved:      true,
	}
	if _, _, direct := localmodels.DirectPiByokTarget(openAICreds); !direct {
		t.Fatal("expected OpenAI fixture to be direct=true")
	}
	writeTestByokState(t, stateDir, openAICreds)

	ms := localmodels.NewModelSource(localmodels.ModelSourceOptions{
		StateDirectory: stateDir,
		HTTPClient:     upstream.Client(),
	})
	defer ms.Close()

	d := newAirlockWiredTestDaemon(t, ms, nil)
	defer func() {
		d.Drain()
		d.WaitForOperations()
	}()

	ctrl := d.LocalAiControl()
	if _, err := ctrl.Execute("update_glossary", mustJSON(map[string]any{
		"entries": []LocalAiGlossaryEntry{
			{Term: "Project Aurora", Category: "CUSTOM_TERM"},
		},
	})); err != nil {
		t.Fatalf("update_glossary: %v", err)
	}

	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("EnsureGateway(openai): %v", err)
	}
	overlay := localmodels.ReadOverlay(stateDir)
	if overlay == nil || !strings.HasPrefix(overlay.GatewayURL, "http://127.0.0.1:") || strings.Contains(overlay.GatewayURL, "/p/") {
		t.Fatalf("expected secret-free loopback GatewayURL, got %+v", overlay)
	}
	openAIBase := readPiByokBaseURL(t, stateDir)
	if !strings.HasPrefix(openAIBase, overlay.GatewayURL+"/p/") || !strings.HasSuffix(openAIBase, "/v1") {
		t.Fatalf("expected capability-prefixed OpenAI baseUrl, got %q", openAIBase)
	}

	secretEmail := "cto@aurora-labs.internal"
	secretPhone := "+1 (415) 555-0142"
	secretTerm := "Project Aurora"

	// 1. OpenAI Chat non-streaming JSON.
	openAIJSON, _ := json.Marshal(map[string]any{
		"model":    "gpt-5",
		"messages": []map[string]any{{"role": "user", "content": fmt.Sprintf("Email %s or call %s about %s", secretEmail, secretPhone, secretTerm)}},
	})
	req1, _ := http.NewRequest(http.MethodPost, openAIBase+"/chat/completions", bytes.NewReader(openAIJSON))
	req1.Header.Set("Content-Type", "application/json")
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatalf("openai JSON request: %v", err)
	}
	body1, _ := io.ReadAll(resp1.Body)
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("openai JSON status=%d body=%s", resp1.StatusCode, string(body1))
	}
	if !strings.Contains(string(body1), secretEmail) || !strings.Contains(string(body1), secretPhone) || !strings.Contains(string(body1), secretTerm) {
		t.Fatalf("openai JSON response not rehydrated: %s", string(body1))
	}

	// 2. OpenAI Chat streaming SSE.
	openAISSE, _ := json.Marshal(map[string]any{
		"model":    "gpt-5",
		"stream":   true,
		"messages": []map[string]any{{"role": "user", "content": fmt.Sprintf("Stream %s %s %s", secretEmail, secretPhone, secretTerm)}},
	})
	req2, _ := http.NewRequest(http.MethodPost, openAIBase+"/chat/completions", bytes.NewReader(openAISSE))
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("openai SSE request: %v", err)
	}
	body2, _ := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("openai SSE status=%d body=%s", resp2.StatusCode, string(body2))
	}
	if !strings.Contains(string(body2), secretEmail) || !strings.Contains(string(body2), secretPhone) || !strings.Contains(string(body2), secretTerm) {
		t.Fatalf("openai SSE response not rehydrated: %s", string(body2))
	}

	// 3. Switch to standard (direct=true) Anthropic Messages and test JSON, SSE, and count_tokens.
	anthropicCreds := localmodels.ByokCredentials{
		Protocol:      "anthropic",
		BaseURL:       upstream.URL,
		Path:          "/v1",
		Endpoint:      "/messages",
		APIKey:        "sk-ant-test",
		ModelID:       "claude-sonnet-4-5",
		ContextWindow: 200000,
		KeySaved:      true,
	}
	if _, _, direct := localmodels.DirectPiByokTarget(anthropicCreds); !direct {
		t.Fatal("expected Anthropic fixture to be direct=true")
	}
	writeTestByokState(t, stateDir, anthropicCreds)
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("EnsureGateway(anthropic): %v", err)
	}
	anthropicBase := readPiByokBaseURL(t, stateDir)
	if strings.HasSuffix(anthropicBase, "/v1") || !strings.Contains(anthropicBase, "/p/") {
		t.Fatalf("expected Anthropic capability baseUrl without /v1, got %q", anthropicBase)
	}

	antJSON, _ := json.Marshal(map[string]any{
		"model":    "claude-sonnet-4-5",
		"system":   "Brief on " + secretTerm,
		"messages": []map[string]any{{"role": "user", "content": "Reach " + secretEmail}},
	})
	req3, _ := http.NewRequest(http.MethodPost, anthropicBase+"/v1/messages", bytes.NewReader(antJSON))
	req3.Header.Set("Content-Type", "application/json")
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatalf("anthropic JSON request: %v", err)
	}
	body3, _ := io.ReadAll(resp3.Body)
	_ = resp3.Body.Close()
	if resp3.StatusCode != http.StatusOK || !strings.Contains(string(body3), secretEmail) || !strings.Contains(string(body3), secretTerm) {
		t.Fatalf("anthropic JSON status=%d body=%s", resp3.StatusCode, string(body3))
	}

	antSSE, _ := json.Marshal(map[string]any{
		"model":    "claude-sonnet-4-5",
		"stream":   true,
		"messages": []map[string]any{{"role": "user", "content": secretEmail + " " + secretTerm}},
	})
	req4, _ := http.NewRequest(http.MethodPost, anthropicBase+"/v1/messages", bytes.NewReader(antSSE))
	req4.Header.Set("Content-Type", "application/json")
	resp4, err := http.DefaultClient.Do(req4)
	if err != nil {
		t.Fatalf("anthropic SSE request: %v", err)
	}
	body4, _ := io.ReadAll(resp4.Body)
	_ = resp4.Body.Close()
	if resp4.StatusCode != http.StatusOK || !strings.Contains(string(body4), secretEmail) || !strings.Contains(string(body4), secretTerm) {
		t.Fatalf("anthropic SSE status=%d body=%s", resp4.StatusCode, string(body4))
	}

	req5, _ := http.NewRequest(http.MethodPost, anthropicBase+"/v1/messages/count_tokens", bytes.NewReader(antJSON))
	req5.Header.Set("Content-Type", "application/json")
	resp5, err := http.DefaultClient.Do(req5)
	if err != nil {
		t.Fatalf("anthropic count_tokens request: %v", err)
	}
	_ = resp5.Body.Close()
	if resp5.StatusCode != http.StatusOK {
		t.Fatalf("anthropic count_tokens status=%d", resp5.StatusCode)
	}

	// Upstream MUST NEVER have seen any raw PII or glossary term across all 5 requests.
	mu.Lock()
	allUpstream := strings.Join(upstreamPayloads, "\n")
	mu.Unlock()
	for _, secret := range []string{secretEmail, secretPhone, secretTerm} {
		if strings.Contains(allUpstream, secret) {
			t.Fatalf("upstream received unredacted secret %q: %s", secret, allUpstream)
		}
	}

	// airlock_status MUST report accurate counts and ZERO raw sensitive strings or capability token.
	statusPayload, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status: %v", err)
	}
	audit := statusPayload["session_audit"].(LocalAiSessionAudit)
	if audit.TotalRequests != 5 || audit.PseudonymizedCount != 5 || audit.BlockedCount != 0 {
		t.Fatalf("unexpected audit counts: %+v", audit)
	}
	if audit.TotalMasked < 12 || audit.TotalRehydrated < 10 {
		t.Fatalf("unexpected masked/rehydrated totals: %+v", audit)
	}
	if audit.EntityCounts["EMAIL"] < 5 || audit.EntityCounts["CUSTOM_TERM"] < 5 || audit.EntityCounts["PHONE"] < 2 {
		t.Fatalf("unexpected entity counts: %+v", audit.EntityCounts)
	}
	auditJSON, _ := json.Marshal(audit)
	for _, secret := range []string{secretEmail, secretPhone, secretTerm, "/p/"} {
		if strings.Contains(string(auditJSON), secret) {
			t.Fatalf("session_audit leaked %q: %s", secret, string(auditJSON))
		}
	}
	statusJSON, _ := json.Marshal(statusPayload)
	for _, secret := range []string{secretEmail, secretPhone, "/p/"} {
		if strings.Contains(string(statusJSON), secret) {
			t.Fatalf("airlock_status leaked %q: %s", secret, string(statusJSON))
		}
	}
}

func TestDaemonByokAirlockPrivateKeyBlockForgedHeaderAndAuthenticatedOverride(t *testing.T) {
	var upstreamCalls atomic.Int32
	var upstreamSeen atomic.Value
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls.Add(1)
		raw, _ := io.ReadAll(r.Body)
		upstreamSeen.Store(string(raw))
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"Audited {{PRIVATE_KEY_1}}"}}]}`)
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	writeTestByokState(t, stateDir, localmodels.ByokCredentials{
		Protocol:      "openai-chat",
		BaseURL:       upstream.URL,
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-block-test",
		ModelID:       "gpt-5",
		ContextWindow: 128000,
		KeySaved:      true,
	})
	ms := localmodels.NewModelSource(localmodels.ModelSourceOptions{
		StateDirectory: stateDir,
		HTTPClient:     upstream.Client(),
	})
	defer ms.Close()

	d := newAirlockWiredTestDaemon(t, ms, nil)
	defer func() {
		d.Drain()
		d.WaitForOperations()
	}()
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("EnsureGateway: %v", err)
	}
	piBase := readPiByokBaseURL(t, stateDir)
	ctrl := d.LocalAiControl()

	pemBody := "-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END " + "PRIVATE KEY-----"
	payload, _ := json.Marshal(map[string]any{
		"model":    "gpt-5",
		"messages": []map[string]any{{"role": "user", "content": pemBody}},
	})

	sendBlocked := func(forgedHeader string) *http.Response {
		req, _ := http.NewRequest(http.MethodPost, piBase+"/chat/completions", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		if forgedHeader != "" {
			req.Header.Set(privacy.HeaderDecisionChoice, forgedHeader)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		return resp
	}

	// 1. Initial request with PRIVATE_KEY blocks with 403 and records a pending decision with zero raw secret.
	resp1 := sendBlocked("")
	raw1, _ := io.ReadAll(resp1.Body)
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusForbidden || !strings.Contains(string(raw1), "PRIVACY_AIRLOCK_BLOCKED") {
		t.Fatalf("expected 403 PRIVACY_AIRLOCK_BLOCKED, got status=%d body=%s", resp1.StatusCode, string(raw1))
	}
	if upstreamCalls.Load() != 0 {
		t.Fatalf("expected 0 upstream calls on block, got %d", upstreamCalls.Load())
	}

	// 2. Forged X-Linger-Privacy-Decision header MUST be ignored.
	respForged := sendBlocked(string(privacy.DecisionPseudonymizeAndSend))
	_ = respForged.Body.Close()
	if respForged.StatusCode != http.StatusForbidden || upstreamCalls.Load() != 0 {
		t.Fatalf("forged decision header bypassed block: status=%d calls=%d", respForged.StatusCode, upstreamCalls.Load())
	}

	status, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status: %v", err)
	}
	statusBytes, _ := json.Marshal(status)
	if strings.Contains(string(statusBytes), "MIIEvQIBADAN") {
		t.Fatalf("pending decision leaked raw private key material: %s", string(statusBytes))
	}
	pending := status["pending_decisions"].([]LocalAiPendingDecision)
	if len(pending) == 0 {
		t.Fatal("expected pending decision after PRIVATE_KEY block")
	}
	decisionID := pending[len(pending)-1].DecisionID

	// 3. Submit authenticated owner override via local_ai_control.
	if _, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
		"decision_id": decisionID,
		"choice":      string(privacy.DecisionPseudonymizeAndSend),
	})); err != nil {
		t.Fatalf("submit_decision: %v", err)
	}

	// 4. Retry succeeds with PRIVATE_KEY pseudonymized upstream and rehydrated on return.
	resp2 := sendBlocked("")
	raw2, _ := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK || upstreamCalls.Load() != 1 {
		t.Fatalf("override retry failed: status=%d calls=%d body=%s", resp2.StatusCode, upstreamCalls.Load(), string(raw2))
	}
	if seen, _ := upstreamSeen.Load().(string); strings.Contains(seen, "MIIEvQIBADAN") {
		t.Fatalf("upstream received raw private key even after pseudonymize_and_send: %s", seen)
	}
	if !strings.Contains(string(raw2), "MIIEvQIBADAN") {
		t.Fatalf("override response was not rehydrated: %s", string(raw2))
	}

	// 5. Override is single-use: next PRIVATE_KEY request blocks again with 403.
	resp3 := sendBlocked("")
	_ = resp3.Body.Close()
	if resp3.StatusCode != http.StatusForbidden || upstreamCalls.Load() != 1 {
		t.Fatalf("single-use override was not consumed: status=%d calls=%d", resp3.StatusCode, upstreamCalls.Load())
	}

	// 6. Pending decision map stays strictly bounded to maxLocalAiPendingDecisions (64).
	for i := 0; i < maxLocalAiPendingDecisions+16; i++ {
		r := sendBlocked("")
		_ = r.Body.Close()
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("iteration %d: status=%d want 403", i, r.StatusCode)
		}
	}
	statusAfter, _ := ctrl.Execute("airlock_status", nil)
	pendingAfter := statusAfter["pending_decisions"].([]LocalAiPendingDecision)
	if len(pendingAfter) > maxLocalAiPendingDecisions {
		t.Fatalf("pending_decisions grew past cap: got %d, max %d", len(pendingAfter), maxLocalAiPendingDecisions)
	}
}

func TestLocalAiController24GBHotOMLXClassifierGuard(t *testing.T) {
	t.Parallel()

	ctrl := NewLocalAiController("comp-24gb")
	ctrl.classifierTimeout = 120 * time.Millisecond

	// 1. Default policy is L1-only (LocalClassifierEnabled == false).
	status, _ := ctrl.Execute("airlock_status", nil)
	if status["policy"].(LocalAiPolicyState).LocalClassifierEnabled {
		t.Fatal("expected LocalClassifierEnabled=false by default")
	}

	var omlxHits atomic.Int32
	var omlxCacheHeader atomic.Value
	var llamaHits atomic.Int32
	var omlxMode atomic.Value
	omlxMode.Store("ok")

	omlxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		omlxHits.Add(1)
		omlxCacheHeader.Store(r.Header.Get(privacy.HeaderOMLXCacheStore))
		switch omlxMode.Load().(string) {
		case "error":
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		case "slow":
			select {
			case <-time.After(500 * time.Millisecond):
			case <-r.Context().Done():
				return
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{
					"message": map[string]any{
						"content": `{"entities":[{"text":"Dr. Maya Lin","category":"PERSON","risk":"medium","confidence":0.95}]}`,
					},
				},
			},
		})
	}))
	defer omlxSrv.Close()

	llamaSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		llamaHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer llamaSrv.Close()

	var currentSnap atomic.Pointer[wire.LocalModelsSnapshot]
	ctrl.SetLocalModelsSnapshotter(func() *wire.LocalModelsSnapshot {
		return currentSnap.Load()
	})

	// Enable L2 classifier via policy update.
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{
		"local_classifier_enabled": true,
	})); err != nil {
		t.Fatalf("enable L2 classifier: %v", err)
	}

	// Case A: No loaded local model (idle/absent) -> L2 skips immediately with zero network calls.
	currentSnap.Store(&wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:       "qwen3-4b",
				Engine:   localmodels.EngineOMLX,
				State:    "idle",
				Endpoint: &wire.LocalModelEndpoint{BaseURL: omlxSrv.URL},
			},
			{
				ID:     "qwen3-8b",
				Engine: localmodels.EngineOMLX,
				State:  "absent",
			},
		},
	})
	resIdle := ctrl.AirlockConfig().Detector.Detect(t.Context(), "Send notes to Dr. Maya Lin (ops@corp.example)")
	if omlxHits.Load() != 0 || llamaHits.Load() != 0 {
		t.Fatalf("L2 called unloaded model: omlx=%d llama=%d", omlxHits.Load(), llamaHits.Load())
	}
	if len(resIdle.Findings) != 1 || resIdle.Findings[0].Category != privacy.CategoryEmail {
		t.Fatalf("expected only L1 email finding when idle, got %+v", resIdle.Findings)
	}

	// Case B: Hot oMLX model loaded alongside llama.cpp -> prefers oMLX, sends X-oMLX-Cache-Store: off.
	currentSnap.Store(&wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:       "llama-small",
				PiModel:  "localmodels-lib-llama/llama-small",
				Engine:   "llama.cpp",
				State:    "loaded",
				Endpoint: &wire.LocalModelEndpoint{BaseURL: llamaSrv.URL},
			},
			{
				ID:       "qwen3-4b",
				PiModel:  "localmodels-lib-qwen3/Qwen3-4B",
				Engine:   localmodels.EngineOMLX,
				State:    "loaded",
				Endpoint: &wire.LocalModelEndpoint{BaseURL: omlxSrv.URL},
			},
		},
	})
	resHot := ctrl.AirlockConfig().Detector.Detect(t.Context(), "Send notes to Dr. Maya Lin (ops@corp.example)")
	if omlxHits.Load() != 1 || llamaHits.Load() != 0 {
		t.Fatalf("expected hot oMLX preferred over llama.cpp: omlx=%d llama=%d", omlxHits.Load(), llamaHits.Load())
	}
	if gotHdr, _ := omlxCacheHeader.Load().(string); gotHdr != "off" {
		t.Fatalf("X-oMLX-Cache-Store = %q, want off", gotHdr)
	}
	foundPerson, foundEmail := false, false
	for _, f := range resHot.Findings {
		if f.Category == privacy.CategoryPerson && f.Value == "Dr. Maya Lin" {
			foundPerson = true
		}
		if f.Category == privacy.CategoryEmail && f.Value == "ops@corp.example" {
			foundEmail = true
		}
	}
	if !foundPerson || !foundEmail {
		t.Fatalf("expected merged L1+L2 findings (person+email), got %+v", resHot.Findings)
	}

	// Case C: Error & timeout degrade cleanly back to L1 without failing detection.
	for _, mode := range []string{"error", "slow"} {
		omlxMode.Store(mode)
		resDeg := ctrl.AirlockConfig().Detector.Detect(t.Context(), "Send notes to Dr. Maya Lin (ops@corp.example)")
		if !resDeg.ClassifierDegraded {
			t.Fatalf("mode=%s: expected ClassifierDegraded=true", mode)
		}
		if len(resDeg.Findings) != 1 || resDeg.Findings[0].Category != privacy.CategoryEmail {
			t.Fatalf("mode=%s: expected L1 email preserved on degradation, got %+v", mode, resDeg.Findings)
		}
	}
}

func TestLocalAiControllerHotOMLXClassifierBearerAuthAndServedID(t *testing.T) {
	t.Parallel()

	const servedModel = "mlx-community/Qwen3-4B-4bit"
	const wireModel = "mlx-community--Qwen3-4B-4bit"

	var currentKey atomic.Value
	currentKey.Store("omlx-daemon-key-v1")
	var lastAuth atomic.Value
	var lastModel atomic.Value

	omlxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		lastAuth.Store(auth)
		wantAuth := "Bearer " + currentKey.Load().(string)
		if auth != wantAuth {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"message":"invalid api key"}}`))
			return
		}
		var payload struct {
			Model string `json:"model"`
		}
		_ = json.NewDecoder(r.Body).Decode(&payload)
		lastModel.Store(payload.Model)
		if payload.Model != servedModel {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"message":"unknown model"}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{
					"message": map[string]any{
						"content": `{"entities":[{"text":"Dr. Maya Lin","category":"PERSON","risk":"medium","confidence":0.95}]}`,
					},
				},
			},
		})
	}))
	defer omlxSrv.Close()

	stateDir := t.TempDir()
	descriptorPath := filepath.Join(stateDir, "local-models", "omlx-runtime.json")
	if err := os.MkdirAll(filepath.Dir(descriptorPath), 0o700); err != nil {
		t.Fatal(err)
	}
	writeDescriptor := func(apiKey string) {
		t.Helper()
		raw, err := json.Marshal(map[string]any{
			"version":    1,
			"base_url":   omlxSrv.URL,
			"api_key":    apiKey,
			"chat_model": servedModel,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(descriptorPath, raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeDescriptor("omlx-daemon-key-v1")

	ctrl := NewLocalAiController("comp-omlx-auth")
	ctrl.classifierTimeout = time.Second
	ctrl.SetOMLXDescriptorPath(descriptorPath)
	ctrl.SetLocalModelsSnapshotter(func() *wire.LocalModelsSnapshot {
		return &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{
					ID:       wireModel,
					Name:     servedModel,
					PiModel:  "localmodels-lib-qwen3/" + servedModel,
					Engine:   localmodels.EngineOMLX,
					State:    "loaded",
					Endpoint: &wire.LocalModelEndpoint{BaseURL: omlxSrv.URL},
				},
			},
		}
	})
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{
		"local_classifier_enabled": true,
	})); err != nil {
		t.Fatalf("enable L2 classifier: %v", err)
	}

	res1 := ctrl.AirlockConfig().Detector.Detect(t.Context(), "Send brief to Dr. Maya Lin (ops@corp.example)")
	if !res1.ClassifierUsed || res1.ClassifierDegraded {
		t.Fatalf("expected authenticated L2 oMLX hit without degradation, got %+v", res1)
	}
	if gotAuth, _ := lastAuth.Load().(string); gotAuth != "Bearer omlx-daemon-key-v1" {
		t.Fatalf("Authorization = %q, want Bearer omlx-daemon-key-v1", gotAuth)
	}
	if gotModel, _ := lastModel.Load().(string); gotModel != servedModel {
		t.Fatalf("model = %q, want servedID %q (not wireID)", gotModel, servedModel)
	}

	// Rotate API key in omlx-runtime.json -> cached classifier client refreshes cleanly.
	currentKey.Store("omlx-daemon-key-v2")
	writeDescriptor("omlx-daemon-key-v2")
	res2 := ctrl.AirlockConfig().Detector.Detect(t.Context(), "Send brief to Dr. Maya Lin (ops@corp.example)")
	if !res2.ClassifierUsed || res2.ClassifierDegraded {
		t.Fatalf("expected rotated-key L2 oMLX hit without degradation, got %+v", res2)
	}
	if gotAuth, _ := lastAuth.Load().(string); gotAuth != "Bearer omlx-daemon-key-v2" {
		t.Fatalf("rotated Authorization = %q, want Bearer omlx-daemon-key-v2", gotAuth)
	}

	// Auth resolver override takes precedence when configured.
	currentKey.Store("omlx-resolver-key-v3")
	ctrl.SetLocalModelAuthResolver(func(_ wire.LocalModel, baseURL string) (string, string, bool) {
		if baseURL == omlxSrv.URL {
			return servedModel, "omlx-resolver-key-v3", true
		}
		return "", "", false
	})
	res3 := ctrl.AirlockConfig().Detector.Detect(t.Context(), "Send brief to Dr. Maya Lin (ops@corp.example)")
	if !res3.ClassifierUsed || res3.ClassifierDegraded {
		t.Fatalf("expected auth-resolver L2 oMLX hit without degradation, got %+v", res3)
	}
	if gotAuth, _ := lastAuth.Load().(string); gotAuth != "Bearer omlx-resolver-key-v3" {
		t.Fatalf("resolver Authorization = %q, want Bearer omlx-resolver-key-v3", gotAuth)
	}
}

func TestDaemonAirlockPolicyToggleReconcilesModelSourceWithoutDeadlockOrLeak(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`)
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	writeTestByokState(t, stateDir, localmodels.ByokCredentials{
		Protocol:      "openai-chat",
		BaseURL:       upstream.URL,
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-toggle",
		ModelID:       "gpt-5",
		ContextWindow: 128000,
		KeySaved:      true,
	})

	ms := localmodels.NewModelSource(localmodels.ModelSourceOptions{
		StateDirectory: stateDir,
		HTTPClient:     upstream.Client(),
	})
	defer ms.Close()

	d := newAirlockWiredTestDaemon(t, ms, nil)
	ctrl := d.LocalAiControl()

	// Initial reconcile under default "standard" policy -> Airlock proxy active.
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("initial EnsureGateway: %v", err)
	}
	firstBase := readPiByokBaseURL(t, stateDir)
	if !strings.HasPrefix(firstBase, "http://127.0.0.1:") || !strings.Contains(firstBase, "/p/") {
		t.Fatalf("expected Airlock proxy URL in standard mode, got %q", firstBase)
	}

	waitForBaseURL := func(desc string, pred func(string) bool) string {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			cur := readPiByokBaseURL(t, stateDir)
			if pred(cur) {
				return cur
			}
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for %s; current baseUrl=%q", desc, readPiByokBaseURL(t, stateDir))
		return ""
	}

	// Toggle standard -> off: async reconciliation must switch models.json to direct upstream.
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{"mode": "off"})); err != nil {
		t.Fatalf("update_policy(off): %v", err)
	}
	waitForBaseURL("direct upstream after mode=off", func(cur string) bool {
		ov := localmodels.ReadOverlay(stateDir)
		return cur == upstream.URL+"/v1" && ov != nil && ov.GatewayURL == ""
	})

	// Toggle off -> standard: async reconciliation must restore loopback Airlock proxy with a fresh token.
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{"mode": "standard"})); err != nil {
		t.Fatalf("update_policy(standard): %v", err)
	}
	secondBase := waitForBaseURL("loopback Airlock proxy after mode=standard", func(cur string) bool {
		ov := localmodels.ReadOverlay(stateDir)
		return strings.HasPrefix(cur, "http://127.0.0.1:") && strings.Contains(cur, "/p/") &&
			ov != nil && strings.HasPrefix(ov.GatewayURL, "http://127.0.0.1:") && !strings.Contains(ov.GatewayURL, "/p/")
	})
	if secondBase == firstBase {
		t.Fatalf("expected fresh capability token after policy toggle off -> standard")
	}

	// Clean daemon drain & wait verifies zero hanging goroutines or races.
	d.Drain()
	d.WaitForOperations()
}

func TestLocalAiControllerPersistsPolicyAndGlossaryAcrossRestartWithoutVaultSecrets(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	ctrl1 := NewLocalAiController("comp-persist")
	ctrl1.SetStateDir(stateDir)

	// Populate volatile vault with a secret that must never be written to disk.
	vaultSecret := "sk-proj-neverwritetodisk999999999"
	ctrl1.Vault().GetOrCreatePlaceholder("sess-1", privacy.CategoryAPIKey, vaultSecret)

	if _, err := ctrl1.Execute("update_policy", mustJSON(map[string]any{
		"mode":                     "strict",
		"local_classifier_enabled": true,
	})); err != nil {
		t.Fatalf("update_policy: %v", err)
	}
	if _, err := ctrl1.Execute("update_glossary", mustJSON(map[string]any{
		"entries": []map[string]any{
			{"term": "Project Orion", "category": "COMPANY", "whole_word": true},
		},
	})); err != nil {
		t.Fatalf("update_glossary: %v", err)
	}

	rawDisk, err := os.ReadFile(filepath.Join(stateDir, airlockConfigFileName))
	if err != nil {
		t.Fatalf("expected persisted config file: %v", err)
	}
	if strings.Contains(string(rawDisk), vaultSecret) {
		t.Fatalf("persisted airlock config leaked volatile vault secret")
	}

	// Simulate daemon restart with a fresh controller bound to the same state dir.
	ctrl2 := NewLocalAiController("comp-persist")
	ctrl2.SetStateDir(stateDir)
	status, err := ctrl2.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status after restart: %v", err)
	}
	pol := status["policy"].(LocalAiPolicyState)
	if pol.Mode != string(privacy.PolicyModeStrict) {
		t.Fatalf("reloaded mode = %q, want strict", pol.Mode)
	}
	if !pol.LocalClassifierEnabled {
		t.Fatalf("reloaded LocalClassifierEnabled = false, want true")
	}
	glossary := status["glossary"].([]LocalAiGlossaryEntry)
	if len(glossary) != 1 || glossary[0].Term != "Project Orion" {
		t.Fatalf("reloaded glossary = %+v, want Project Orion", glossary)
	}

	// Reloaded detector must actively match the persisted glossary term.
	detected := ctrl2.AirlockConfig().Detector.Detect(context.Background(), "Discuss Project Orion roadmap")
	foundOrion := false
	for _, f := range detected.Findings {
		if f.Value == "Project Orion" && f.Category == privacy.CategoryCompany {
			foundOrion = true
		}
	}
	if !foundOrion {
		t.Fatalf("expected reloaded detector to match persisted glossary term, got %+v", detected.Findings)
	}
}

func TestLocalAiControllerInFlightDecisionHoldResumeTimeoutAndAuditEvents(t *testing.T) {
	t.Parallel()

	var upstreamCalls atomic.Int32
	var upstreamSeen atomic.Value
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls.Add(1)
		raw, _ := io.ReadAll(r.Body)
		upstreamSeen.Store(string(raw))
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"Audited {{PRIVATE_KEY_1}} safely"}}]}`)
	}))
	defer upstream.Close()

	ctrl := NewLocalAiController("comp-inflight")
	ctrl.SetDecisionWaitTimeout(2 * time.Second)
	var activeOp atomic.Bool
	activeOp.Store(true)
	ctrl.SetHasActiveOperation(activeOp.Load)

	rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, *ctrl.AirlockConfig())
	client := &http.Client{Transport: rt}

	pemBody := "-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END " + "PRIVATE KEY-----"
	payload, _ := json.Marshal(map[string]any{
		"model":    "gpt-5",
		"messages": []map[string]any{{"role": "user", "content": pemBody}},
	})

	type reqResult struct {
		status int
		body   string
		err    error
	}

	// 1. Live in-flight request holds until owner approves via submit_decision,
	//    then resumes seamlessly without HTTP 403 and records a secret-free recent event.
	doneCh := make(chan reqResult, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			doneCh <- reqResult{err: err}
			return
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		doneCh <- reqResult{status: resp.StatusCode, body: string(raw)}
	}()

	var decisionID string
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		status, err := ctrl.Execute("airlock_status", nil)
		if err != nil {
			t.Fatalf("airlock_status: %v", err)
		}
		pending := status["pending_decisions"].([]LocalAiPendingDecision)
		if len(pending) == 1 && pending[0].InFlight {
			decisionID = pending[0].DecisionID
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if decisionID == "" {
		t.Fatal("expected an in-flight pending decision while request is held")
	}

	submitRes, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
		"decision_id": decisionID,
		"choice":      string(privacy.DecisionPseudonymizeAndSend),
	}))
	if err != nil {
		t.Fatalf("submit_decision in-flight: %v", err)
	}
	if resumed, _ := submitRes["resumed_in_flight"].(bool); !resumed {
		t.Fatalf("expected resumed_in_flight=true, got %+v", submitRes)
	}

	res := <-doneCh
	if res.err != nil {
		t.Fatalf("in-flight resumed request error: %v", res.err)
	}
	if res.status != http.StatusOK {
		t.Fatalf("expected HTTP 200 after in-flight approval, got %d body=%s", res.status, res.body)
	}
	if upstreamCalls.Load() != 1 {
		t.Fatalf("expected 1 upstream call, got %d", upstreamCalls.Load())
	}
	if seen, _ := upstreamSeen.Load().(string); strings.Contains(seen, "MIIEvQIBADAN") {
		t.Fatalf("upstream received raw private key after in-flight approval: %s", seen)
	}
	if !strings.Contains(res.body, "MIIEvQIBADAN") {
		t.Fatalf("resumed response was not rehydrated: %s", res.body)
	}

	// Verify recent_events records the real masked + rehydrated event with zero secret leakage.
	statusAfter, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status after resume: %v", err)
	}
	recent := statusAfter["recent_events"].([]LocalAiAuditEvent)
	if len(recent) != 1 || recent[0].Action != string(privacy.ActionPseudonymize) || recent[0].TotalMasked < 1 || recent[0].RehydratedCount < 1 {
		t.Fatalf("unexpected recent_events: %+v", recent)
	}
	if recent[0].EntityCounts["PRIVATE_KEY"] != 1 {
		t.Fatalf("expected PRIVATE_KEY count=1 in recent event, got %+v", recent[0].EntityCounts)
	}
	recentJSON, _ := json.Marshal(recent)
	if strings.Contains(string(recentJSON), "MIIEvQIBADAN") {
		t.Fatalf("recent_events leaked raw secret: %s", string(recentJSON))
	}

	// 2. When wait timeout elapses without an approval, request returns 403,
	//    pending decision flips to in_flight=false, and later submit_decision arms an override.
	ctrl.SetDecisionWaitTimeout(40 * time.Millisecond)
	req2, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(payload))
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := client.Do(req2)
	if err != nil {
		t.Fatalf("timed-out blocked request error: %v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected HTTP 403 after wait timeout, got %d", resp2.StatusCode)
	}

	statusTimedOut, _ := ctrl.Execute("airlock_status", nil)
	pendingAfterTimeout := statusTimedOut["pending_decisions"].([]LocalAiPendingDecision)
	if len(pendingAfterTimeout) != 1 || pendingAfterTimeout[0].InFlight {
		t.Fatalf("expected 1 non-in-flight pending decision after timeout, got %+v", pendingAfterTimeout)
	}
	submitLate, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
		"decision_id": pendingAfterTimeout[0].DecisionID,
		"choice":      string(privacy.DecisionPseudonymizeAndSend),
	}))
	if err != nil {
		t.Fatalf("late submit_decision failed: %v", err)
	}
	if resumed, _ := submitLate["resumed_in_flight"].(bool); resumed {
		t.Fatalf("expected resumed_in_flight=false for timed-out decision, got %+v", submitLate)
	}

	// Retry consumes the armed override immediately.
	req3, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(payload))
	req3.Header.Set("Content-Type", "application/json")
	resp3, err := client.Do(req3)
	if err != nil {
		t.Fatalf("override retry error: %v", err)
	}
	_ = resp3.Body.Close()
	if resp3.StatusCode != http.StatusOK || upstreamCalls.Load() != 2 {
		t.Fatalf("expected HTTP 200 and 2 upstream calls after override retry, got status=%d calls=%d", resp3.StatusCode, upstreamCalls.Load())
	}

	// 3. purge_vault clears recent_events and unblocks any active waiters cleanly.
	if _, err := ctrl.Execute("purge_vault", mustJSON(map[string]any{"session_id": "all"})); err != nil {
		t.Fatalf("purge_vault: %v", err)
	}
	statusPurged, _ := ctrl.Execute("airlock_status", nil)
	if got := statusPurged["recent_events"].([]LocalAiAuditEvent); len(got) != 0 {
		t.Fatalf("expected empty recent_events after purge, got %+v", got)
	}
}

func TestLocalAiControllerClassifierPolicyCompatibilityAndCompare(t *testing.T) {
	t.Parallel()

	// Mock loopback Hot LLM (oMLX OpenAI-compatible server).
	hotLLMServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"{\"entities\":[{\"text\":\"Dr. Elena Rostova\",\"category\":\"PERSON\",\"risk\":\"medium\"},{\"text\":\"Project Helios\",\"category\":\"CUSTOM_TERM\",\"risk\":\"high\"}]}"}}]}`)
	}))
	defer hotLLMServer.Close()

	stateDir := t.TempDir()
	ctrl := NewLocalAiController("comp-hot-clf")
	ctrl.SetStateDir(stateDir)
	ctrl.SetLocalModelsSnapshotter(func() *wire.LocalModelsSnapshot {
		return &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{
					ID:      "qwen3.5-9b-mlx",
					Engine:  localmodels.EngineOMLX,
					State:   "loaded",
					PiModel: "omlx/qwen3.5-9b-mlx",
					Endpoint: &wire.LocalModelEndpoint{
						BaseURL: hotLLMServer.URL,
					},
				},
			},
		}
	})

	// Reject unknown/empty classifier engines.
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{"classifier_engine": "cloud_gpt"})); err == nil {
		t.Fatal("expected invalid classifier_engine to fail")
	}
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{"classifier_engine": ""})); err == nil {
		t.Fatal("expected empty classifier_engine to fail")
	}

	// Removed escalation actions must be rejected cleanly.
	for _, removedAction := range []string{"escalation_prepare", "escalation_resolve", "escalation_rehydrate"} {
		if _, err := ctrl.Execute(removedAction, mustJSON(map[string]any{})); err == nil {
			t.Fatalf("expected removed action %q to fail", removedAction)
		}
	}

	// Legacy client values ("dedicated_ner", "cascade") upgrade cleanly to "hot_llm".
	for _, legacyEngine := range []string{"dedicated_ner", "cascade"} {
		updated, err := ctrl.Execute("update_policy", mustJSON(map[string]any{
			"classifier_engine": legacyEngine,
		}))
		if err != nil {
			t.Fatalf("update_policy(%s): %v", legacyEngine, err)
		}
		if updated["classifier_engine"] != "hot_llm" || updated["local_classifier_enabled"] != true {
			t.Fatalf("legacy %s did not normalize to hot_llm: %+v", legacyEngine, updated)
		}
	}

	// airlock_status surfaces live hot_llm classifier_status.
	statusPayload, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status: %v", err)
	}
	clfStatus, ok := statusPayload["classifier_status"].(LocalAiClassifierStatus)
	if !ok {
		t.Fatalf("expected LocalAiClassifierStatus, got %T", statusPayload["classifier_status"])
	}
	if clfStatus.ActiveEngine != "hot_llm" || !clfStatus.HotLLMAvailable || clfStatus.HotLLMModel != "qwen3.5-9b-mlx" || clfStatus.HotLLMEndpoint != hotLLMServer.URL {
		t.Fatalf("unexpected classifier_status: %+v", clfStatus)
	}

	// Live detector uses hot_llm when classifier_engine=hot_llm.
	detRes := ctrl.detector.Detect(context.Background(), "Contact Dr. Elena Rostova about Project Helios (13800138000).")
	foundPerson := false
	for _, f := range detRes.Findings {
		if f.Value == "Dr. Elena Rostova" && f.Source == privacy.SourceLocalClassifier {
			foundPerson = true
		}
	}
	if !foundPerson {
		t.Fatalf("expected active hot_llm detector to catch Dr. Elena Rostova, got %+v", detRes.Findings)
	}

	// Legacy persisted privacy-airlock.json with hybrid_escalation, ner_endpoint, and
	// classifier_engine="dedicated_ner" loads cleanly without error and upgrades to "hot_llm".
	legacyDir := t.TempDir()
	legacyJSON := `{
  "schema": "linger.privacy-airlock/v1",
  "policy": {
    "mode": "strict",
    "block_categories": ["PRIVATE_KEY", "CONTRACT"],
    "max_high_risk_before_block": 1,
    "local_classifier_enabled": true,
    "classifier_engine": "dedicated_ner",
    "ner_endpoint": "http://127.0.0.1:18421",
    "hybrid_escalation": {
      "enabled": true,
      "cloud_partner_runtime": "claude",
      "silent_level1": true
    }
  },
  "glossary": [
    {"term": "Legacy Codename", "category": "CUSTOM_TERM", "whole_word": true}
  ]
}`
	if err := os.WriteFile(filepath.Join(legacyDir, airlockConfigFileName), []byte(legacyJSON), 0o600); err != nil {
		t.Fatalf("write legacy airlock config: %v", err)
	}
	ctrlLegacy := NewLocalAiController("comp-legacy-disk")
	ctrlLegacy.SetStateDir(legacyDir)
	legacyStatus, err := ctrlLegacy.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status(legacy): %v", err)
	}
	legacyPol := legacyStatus["policy"].(LocalAiPolicyState)
	if legacyPol.Mode != "strict" || legacyPol.ClassifierEngine != "hot_llm" || !legacyPol.LocalClassifierEnabled {
		t.Fatalf("reloaded legacy policy = %+v, want strict + hot_llm", legacyPol)
	}
	legacyGlossary := legacyStatus["glossary"].([]LocalAiGlossaryEntry)
	if len(legacyGlossary) != 1 || legacyGlossary[0].Term != "Legacy Codename" {
		t.Fatalf("reloaded legacy glossary = %+v, want Legacy Codename", legacyGlossary)
	}

	// privacy_compare validates input without echoing secrets.
	if _, err := ctrl.Execute("privacy_compare", mustJSON(map[string]any{"text": "   "})); err == nil {
		t.Fatal("expected empty privacy_compare text to fail")
	}
	if _, err := ctrl.Execute("privacy_compare", mustJSON(map[string]any{"text": strings.Repeat("SECRET", 4000)})); err == nil || strings.Contains(err.Error(), "SECRET") {
		t.Fatalf("expected oversized privacy_compare error without secret echo, got %v", err)
	}

	// privacy_compare executes strictly l1_only and hot_llm tracks and returns clean diff summary.
	sample := "Share Project Helios terms with Dr. Elena Rostova (13800138000)."
	cmpRes, err := ctrl.Execute("privacy_compare", mustJSON(map[string]any{"text": sample}))
	if err != nil {
		t.Fatalf("privacy_compare: %v", err)
	}
	tracks := cmpRes["tracks"].(map[privacy.ClassifierEngine]privacy.EngineCompareTrack)
	diff := cmpRes["diff"].(privacy.CompareDiffSummary)
	if len(tracks) != 2 {
		t.Fatalf("expected strictly 2 compare tracks, got %d (%+v)", len(tracks), tracks)
	}
	if tracks[privacy.ClassifierEngineL1Only].FindingCount != 1 {
		t.Fatalf("L1 finding count = %d, want 1", tracks[privacy.ClassifierEngineL1Only].FindingCount)
	}
	if !tracks[privacy.ClassifierEngineHotLLM].Available || tracks[privacy.ClassifierEngineHotLLM].FindingCount != 3 {
		t.Fatalf("HotLLM track = %+v, want available + 3 findings", tracks[privacy.ClassifierEngineHotLLM])
	}
	if diff.L1BaselineCount != 1 || diff.HotLLMCount != 3 || diff.OnlyHotLLMCount != 2 {
		t.Fatalf("unexpected diff summary: %+v", diff)
	}
}

func TestLocalAiControllerAirlockEndToEndStreamingAndCompare(t *testing.T) {
	t.Parallel()

	secretEmail := "elena.rostova@northstar.internal"
	secretAPIKey := strings.Join([]string{"sk", "live", "9f8e7d6c5b4a3210fedcba9876543210"}, "_")
	glossaryTerm := "Project Helios"
	semanticPerson := "Dr. Elena Rostova"

	// 1. Real loopback httptest.Server acting as a hot oMLX semantic classifier.
	var hotLLMCalls atomic.Int32
	hotLLMServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		hotLLMCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"{\"entities\":[{\"text\":\"Dr. Elena Rostova\",\"category\":\"PERSON\",\"risk\":\"medium\",\"confidence\":0.94}]}"}}]}`)
	}))
	defer hotLLMServer.Close()

	// 2. Real httptest.Server acting as an upstream OpenAI SSE Chat Completions endpoint.
	var upstreamPrompt atomic.Value
	upstreamServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		rawBody, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read upstream request body: %v", err)
			http.Error(w, "read failed", http.StatusBadRequest)
			return
		}
		bodyStr := string(rawBody)
		upstreamPrompt.Store(bodyStr)

		// Upstream MUST NEVER observe raw PII, glossary term, or hot-LLM semantic entity.
		for _, forbidden := range []string{secretEmail, secretAPIKey, glossaryTerm, semanticPerson} {
			if strings.Contains(bodyStr, forbidden) {
				t.Errorf("raw sensitive value %q leaked to upstream: %s", forbidden, bodyStr)
			}
		}

		// Upstream MUST receive reversible placeholders instead.
		for _, expectedPlaceholder := range []string{"{{EMAIL_1}}", "{{SECRET_1}}", "{{CUSTOM_TERM_1}}", "{{PERSON_1}}"} {
			if !strings.Contains(bodyStr, expectedPlaceholder) {
				t.Errorf("expected placeholder %q in masked upstream request, got: %s", expectedPlaceholder, bodyStr)
			}
		}

		// Stream OpenAI SSE chunks with placeholders split across frame boundaries.
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		sseFrames := []string{
			"data: {\"id\":\"chatcmpl-e2e\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"Notified {{PER\"}}]}\n\n",
			"data: {\"id\":\"chatcmpl-e2e\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"SON_1}} at {{EMA\"}}]}\n\n",
			"data: {\"id\":\"chatcmpl-e2e\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"IL_1}} for {{CUST\"}}]}\n\n",
			"data: {\"id\":\"chatcmpl-e2e\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"OM_TERM_1}} using {{SEC\"}}]}\n\n",
			"data: {\"id\":\"chatcmpl-e2e\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"RET_1}}.\"}}]}\n\n",
			"data: {\"id\":\"chatcmpl-e2e\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
			"data: [DONE]\n\n",
		}
		for _, frame := range sseFrames {
			_, _ = io.WriteString(w, frame)
			if flusher != nil {
				flusher.Flush()
			}
		}
	}))
	defer upstreamServer.Close()

	// 3. Configure LocalAiController with mode="standard", classifier_engine="hot_llm",
	//    and a custom glossary entry.
	ctrl := NewLocalAiController("comp-e2e-airlock")
	ctrl.SetLocalModelsSnapshotter(func() *wire.LocalModelsSnapshot {
		return &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{
					ID:      "qwen3.5-9b-mlx",
					Engine:  localmodels.EngineOMLX,
					State:   "loaded",
					PiModel: "omlx/qwen3.5-9b-mlx",
					Endpoint: &wire.LocalModelEndpoint{
						BaseURL: hotLLMServer.URL,
					},
				},
			},
		}
	})
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{
		"mode":              "standard",
		"classifier_engine": "hot_llm",
	})); err != nil {
		t.Fatalf("update_policy: %v", err)
	}
	if _, err := ctrl.Execute("update_glossary", mustJSON(map[string]any{
		"entries": []map[string]any{
			{"term": glossaryTerm, "category": "CUSTOM_TERM", "whole_word": true},
		},
	})); err != nil {
		t.Fatalf("update_glossary: %v", err)
	}

	// 4. Send a real OpenAI Chat Completions streaming request through AirlockRoundTripper.
	rt := privacy.NewAirlockRoundTripper(upstreamServer.Client().Transport, *ctrl.AirlockConfig())
	httpClient := &http.Client{Transport: rt}

	prompt := fmt.Sprintf("Coordinate with %s (%s) on %s using key %s", semanticPerson, secretEmail, glossaryTerm, secretAPIKey)
	reqBody, err := json.Marshal(map[string]any{
		"model":  "gpt-5",
		"stream": true,
		"messages": []map[string]any{
			{"role": "user", "content": prompt},
		},
	})
	if err != nil {
		t.Fatalf("marshal chat request: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, upstreamServer.URL+"/v1/chat/completions", bytes.NewReader(reqBody))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := httpClient.Do(req)
	if err != nil {
		t.Fatalf("airlock streaming request failed: %v", err)
	}
	rawSSE, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read SSE response: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body=%s)", resp.StatusCode, string(rawSSE))
	}
	if resp.Header.Get(privacy.HeaderAirlockAction) != string(privacy.ActionPseudonymize) {
		t.Fatalf("airlock action header = %q, want pseudonymize", resp.Header.Get(privacy.HeaderAirlockAction))
	}
	if hotLLMCalls.Load() < 1 {
		t.Fatal("expected hot loopback oMLX classifier to be invoked during streaming request")
	}
	if upstreamPrompt.Load() == nil {
		t.Fatal("expected upstream OpenAI server to receive the masked request")
	}

	// 5. Reassemble SSE delta content and verify exact rehydration of all 4 entities.
	var reassembled strings.Builder
	for _, line := range strings.Split(string(rawSSE), "\n") {
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		data := strings.TrimPrefix(line, "data: ")
		if data == "[DONE]" {
			continue
		}
		var chunk struct {
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			t.Fatalf("invalid SSE JSON chunk %q: %v", data, err)
		}
		if len(chunk.Choices) > 0 {
			reassembled.WriteString(chunk.Choices[0].Delta.Content)
		}
	}
	wantText := fmt.Sprintf("Notified %s at %s for %s using %s.", semanticPerson, secretEmail, glossaryTerm, secretAPIKey)
	if reassembled.String() != wantText {
		t.Fatalf("rehydrated SSE text = %q, want %q", reassembled.String(), wantText)
	}
	if strings.Contains(reassembled.String(), "{{") {
		t.Fatalf("unresolved placeholder remained in rehydrated stream: %q", reassembled.String())
	}

	// Capture live audit & vault state before dry-run privacy_compare.
	beforeStatus, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status before compare: %v", err)
	}
	beforeAudit := beforeStatus["session_audit"].(LocalAiSessionAudit)
	if beforeAudit.TotalRequests != 1 || beforeAudit.PseudonymizedCount != 1 || beforeAudit.TotalMasked != 4 || beforeAudit.TotalRehydrated != 4 {
		t.Fatalf("unexpected live session_audit after streaming round-trip: %+v", beforeAudit)
	}

	// 6. Run privacy_compare dry-run and assert both tracks, clean diff, classifier_status,
	//    and ZERO mutation to the live session vault or audit counters.
	compareEmail := "dryrun.audit@northstar.internal"
	compareSample := fmt.Sprintf("Brief %s (%s) on %s status.", semanticPerson, compareEmail, glossaryTerm)
	cmpRes, err := ctrl.Execute("privacy_compare", mustJSON(map[string]any{"text": compareSample}))
	if err != nil {
		t.Fatalf("privacy_compare: %v", err)
	}

	tracks := cmpRes["tracks"].(map[privacy.ClassifierEngine]privacy.EngineCompareTrack)
	if len(tracks) != 2 {
		t.Fatalf("expected 2 tracks (l1_only, hot_llm), got %d", len(tracks))
	}
	l1Track := tracks[privacy.ClassifierEngineL1Only]
	hotTrack := tracks[privacy.ClassifierEngineHotLLM]

	if !l1Track.Available || l1Track.FindingCount != 2 {
		t.Fatalf("l1_only track = %+v, want available + 2 findings (email + glossary)", l1Track)
	}
	if strings.Contains(l1Track.MaskedText, compareEmail) || strings.Contains(l1Track.MaskedText, glossaryTerm) {
		t.Fatalf("l1_only masked preview leaked L1/glossary entities: %q", l1Track.MaskedText)
	}
	if !strings.Contains(l1Track.MaskedText, semanticPerson) {
		t.Fatalf("l1_only track should not mask semantic person without hot_llm: %q", l1Track.MaskedText)
	}

	if !hotTrack.Available || hotTrack.FindingCount != 3 {
		t.Fatalf("hot_llm track = %+v, want available + 3 findings (email + glossary + person)", hotTrack)
	}
	for _, sensitive := range []string{compareEmail, glossaryTerm, semanticPerson} {
		if strings.Contains(hotTrack.MaskedText, sensitive) {
			t.Fatalf("hot_llm masked preview leaked %q: %q", sensitive, hotTrack.MaskedText)
		}
	}

	diff := cmpRes["diff"].(privacy.CompareDiffSummary)
	if diff.L1BaselineCount != 2 || diff.HotLLMCount != 3 || diff.OnlyHotLLMCount != 1 {
		t.Fatalf("unexpected compare diff: %+v", diff)
	}

	clfStatus := cmpRes["classifier_status"].(LocalAiClassifierStatus)
	if clfStatus.ActiveEngine != "hot_llm" || !clfStatus.HotLLMAvailable || clfStatus.HotLLMModel != "qwen3.5-9b-mlx" || clfStatus.HotLLMEndpoint != hotLLMServer.URL {
		t.Fatalf("unexpected compare classifier_status: %+v", clfStatus)
	}

	// Verify ZERO mutation to live session vault and audit counters.
	afterStatus, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status after compare: %v", err)
	}
	afterAudit := afterStatus["session_audit"].(LocalAiSessionAudit)
	if afterAudit.TotalRequests != beforeAudit.TotalRequests ||
		afterAudit.PseudonymizedCount != beforeAudit.PseudonymizedCount ||
		afterAudit.TotalMasked != beforeAudit.TotalMasked ||
		afterAudit.TotalRehydrated != beforeAudit.TotalRehydrated ||
		len(afterAudit.EntityCounts) != len(beforeAudit.EntityCounts) {
		t.Fatalf("privacy_compare mutated session_audit: before=%+v after=%+v", beforeAudit, afterAudit)
	}
	if restored, count := ctrl.Vault().RehydrateText(beforeAudit.SessionID, "{{EMAIL_2}}"); count != 0 || restored != "{{EMAIL_2}}" {
		t.Fatalf("privacy_compare leaked entry into live session vault: restored=%q count=%d", restored, count)
	}
}

type fakeMeshTelemetryProvider struct {
	mu    sync.RWMutex
	snap  wire.SystemTelemetrySnapshot
	calls atomic.Int32
}

func (f *fakeMeshTelemetryProvider) Set(snap wire.SystemTelemetrySnapshot) {
	f.mu.Lock()
	f.snap = snap
	f.mu.Unlock()
}

func (f *fakeMeshTelemetryProvider) Sample(context.Context) (wire.SystemTelemetrySnapshot, error) {
	f.calls.Add(1)
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.snap, nil
}

func TestComputeMeshLocalPeerSelfRegistrationAndGameModeLoop(t *testing.T) {
	t.Parallel()

	ctrl := NewLocalAiController("comp-mac-24gb")
	ctrl.SetDisplayName("MacBook-24GB")
	ctrl.gameMode = computemesh.NewGameModeYieldController(computemesh.GameModeConfig{
		Enabled:           true,
		EnterHoldDuration: 25 * time.Millisecond,
		CooldownDuration:  40 * time.Millisecond,
	})
	ctrl.SetComputeMeshLoopInterval(10 * time.Millisecond)

	ws16GiB := uint64(16) << 30
	gpuIdle := 8.0
	gpuSurge := 82.0

	telemetryProv := &fakeMeshTelemetryProvider{}
	telemetryProv.Set(wire.SystemTelemetrySnapshot{
		ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Hostname:     "macbook-24gb.local",
			Gpu:          wire.SystemTelemetryGpu{UtilPct: &gpuIdle},
			Thermal:      wire.SystemTelemetryThermal{State: "nominal", Throttling: false},
			Memory: wire.SystemTelemetryMemory{
				SystemRamTotalBytes:        uint64(24) << 30,
				RecommendedWorkingSetBytes: &ws16GiB,
				ModelWeightsBytes:          uint64(5) << 30,
				FreeHeadroomBytes:          uint64(10) << 30,
			},
		},
		Inference: wire.SystemTelemetryInference{
			ActiveSlots: 0,
			TotalSlots:  2,
		},
	})
	ctrl.SetSystemTelemetry(telemetryProv)
	ctrl.SetLocalModelsSnapshotter(func() *wire.LocalModelsSnapshot {
		return &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{
					ID:       "mlx-community--Qwen3-8B-4bit",
					Name:     "mlx-community/Qwen3-8B-4bit",
					Engine:   localmodels.EngineOMLX,
					State:    "loaded",
					Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18100/v1"},
				},
				{
					ID:     "mlx-community--Qwen3-4B-4bit",
					Name:   "mlx-community/Qwen3-4B-4bit",
					Engine: localmodels.EngineOMLX,
					State:  "downloaded",
				},
			},
		}
	})

	var fgMu sync.RWMutex
	fgCtx := computemesh.ForegroundContext{ProcessName: "Terminal", IsFullscreen: false}
	ctrl.SetForegroundProbe(func(context.Context) computemesh.ForegroundContext {
		fgMu.RLock()
		defer fgMu.RUnlock()
		return fgCtx
	})

	var (
		actionsMu sync.Mutex
		actions   []computemesh.YieldAction
	)
	ctrl.SetOnYieldAction(func(act computemesh.YieldAction) {
		actionsMu.Lock()
		actions = append(actions, act)
		actionsMu.Unlock()
	})

	ctx, cancel := context.WithCancel(context.Background())
	loopDone := make(chan struct{})
	go func() {
		defer close(loopDone)
		ctrl.RunComputeMeshLoop(ctx)
	}()
	defer func() {
		cancel()
		select {
		case <-loopDone:
		case <-time.After(time.Second):
			t.Errorf("RunComputeMeshLoop did not stop cleanly on context cancellation")
		}
	}()

	waitForCondition := func(desc string, cond func() bool) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if cond() {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for %s", desc)
	}

	// 1. Local peer is self-registered with healthy status, memory, and loaded oMLX model.
	waitForCondition("local peer registration", func() bool {
		return len(ctrl.MeshRouter().SnapshotPeers()) == 1
	})
	status, err := ctrl.Execute("mesh_status", nil)
	if err != nil {
		t.Fatalf("mesh_status: %v", err)
	}
	peers := status["peers"].([]map[string]any)
	if len(peers) != 1 {
		t.Fatalf("expected 1 local peer, got %d", len(peers))
	}
	peer := peers[0]
	if peer["id"] != "comp-mac-24gb" || peer["display_name"] != "MacBook-24GB" || peer["is_local"] != true || peer["healthy"] != true {
		t.Fatalf("unexpected local peer metadata: %+v", peer)
	}
	if peer["endpoint_url"] != "http://127.0.0.1:18100/v1" {
		t.Fatalf("endpoint_url=%v want http://127.0.0.1:18100/v1", peer["endpoint_url"])
	}
	loadedModels := peer["loaded_models"].([]string)
	if len(loadedModels) != 1 || loadedModels[0] != "mlx-community/Qwen3-8B-4bit" {
		t.Fatalf("loaded_models=%v want [mlx-community/Qwen3-8B-4bit]", loadedModels)
	}

	// 2. Sustained heavy foreground GPU workload drives Game Mode to yielding.
	fgMu.Lock()
	fgCtx = computemesh.ForegroundContext{ProcessName: "Blender", IsFullscreen: true}
	fgMu.Unlock()
	telemetryProv.Set(wire.SystemTelemetrySnapshot{
		ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Hostname:     "macbook-24gb.local",
			Gpu:          wire.SystemTelemetryGpu{UtilPct: &gpuSurge},
			Thermal:      wire.SystemTelemetryThermal{State: "nominal", Throttling: false},
			Memory: wire.SystemTelemetryMemory{
				SystemRamTotalBytes:        uint64(24) << 30,
				RecommendedWorkingSetBytes: &ws16GiB,
				FreeHeadroomBytes:          uint64(8) << 30,
			},
		},
	})

	waitForCondition("game mode entering yielding", func() bool {
		st := ctrl.GameModeController().Status()
		return st.State == computemesh.YieldStateYielding && st.ActiveAction == computemesh.YieldActionPauseBackgroundModels
	})
	if got := ctrl.GameModeController().Status().TriggerProcess; got != "Blender" {
		t.Fatalf("TriggerProcess=%q want Blender", got)
	}

	// 3. Clearing GPU pressure transitions cleanly through cooldown back to normal.
	fgMu.Lock()
	fgCtx = computemesh.ForegroundContext{ProcessName: "Notes", IsFullscreen: false}
	fgMu.Unlock()
	telemetryProv.Set(wire.SystemTelemetrySnapshot{
		ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Hostname:     "macbook-24gb.local",
			Gpu:          wire.SystemTelemetryGpu{UtilPct: &gpuIdle},
			Thermal:      wire.SystemTelemetryThermal{State: "nominal", Throttling: false},
			Memory: wire.SystemTelemetryMemory{
				SystemRamTotalBytes:        uint64(24) << 30,
				RecommendedWorkingSetBytes: &ws16GiB,
				FreeHeadroomBytes:          uint64(11) << 30,
			},
		},
	})

	waitForCondition("game mode resuming after cooldown and draining yield actions", func() bool {
		if ctrl.GameModeController().Status().State != computemesh.YieldStateNormal {
			return false
		}
		actionsMu.Lock()
		defer actionsMu.Unlock()
		seenPause := false
		seenResume := false
		for _, act := range actions {
			if act.Kind == computemesh.YieldActionPauseBackgroundModels {
				seenPause = true
			}
			if act.Kind == computemesh.YieldActionResumeAfterCooldown {
				seenResume = true
			}
		}
		return seenPause && seenResume
	})

	actionsMu.Lock()
	snapshotActions := append([]computemesh.YieldAction(nil), actions...)
	actionsMu.Unlock()
	seenPause := false
	seenResume := false
	for _, act := range snapshotActions {
		if act.Kind == computemesh.YieldActionPauseBackgroundModels {
			seenPause = true
		}
		if act.Kind == computemesh.YieldActionResumeAfterCooldown {
			seenResume = true
		}
	}
	if !seenPause || !seenResume {
		t.Fatalf("expected both pause and resume actions, got %+v", snapshotActions)
	}

	// 4. Context cancellation stops the background loop promptly.
	cancel()
	select {
	case <-loopDone:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("RunComputeMeshLoop did not exit after cancel()")
	}
	callsAfterStop := telemetryProv.calls.Load()
	time.Sleep(40 * time.Millisecond)
	if after := telemetryProv.calls.Load(); after != callsAfterStop {
		t.Fatalf("telemetry calls continued after stop: %d -> %d", callsAfterStop, after)
	}
}

func TestComputeMeshRefreshMigratesToHealthyRemotePeer(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}

	ctrl := NewLocalAiController("comp-laptop")
	ctrl.now = clock
	ctrl.gameMode = computemesh.NewGameModeYieldController(computemesh.GameModeConfig{
		Enabled:           true,
		EnterHoldDuration: 5 * time.Second,
		Now:               clock,
	})
	if err := ctrl.MeshRouter().UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-studio",
		DisplayName:     "Mac Studio",
		IsLocal:         false,
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.50:18100",
		RTTMs:           3.5,
		LastSeenAt:      now,
		Telemetry: wire.SystemTelemetrySnapshot{
			Hardware: wire.SystemTelemetryHardware{
				Thermal: wire.SystemTelemetryThermal{State: "nominal", Throttling: false},
			},
		},
	}); err != nil {
		t.Fatalf("UpsertPeer remote: %v", err)
	}

	telemetryProv := &fakeMeshTelemetryProvider{}
	telemetryProv.Set(wire.SystemTelemetrySnapshot{
		Hardware: wire.SystemTelemetryHardware{
			Thermal: wire.SystemTelemetryThermal{State: "serious", Throttling: true},
		},
	})
	ctrl.SetSystemTelemetry(telemetryProv)
	ctrl.SetForegroundProbe(func(context.Context) computemesh.ForegroundContext {
		return computemesh.ForegroundContext{ProcessName: "Cyberpunk2077", IsFullscreen: true}
	})

	_, firstAction := ctrl.RefreshComputeMeshOnce(context.Background())
	if firstAction.Kind != computemesh.YieldActionNone {
		t.Fatalf("first tick should hold hysteresis, got %+v", firstAction)
	}

	clockMu.Lock()
	now = now.Add(6 * time.Second)
	clockMu.Unlock()

	_, secondAction := ctrl.RefreshComputeMeshOnce(context.Background())
	if secondAction.Kind != computemesh.YieldActionMigrateToPeer || secondAction.TargetPeerID != "peer-studio" {
		t.Fatalf("expected migrate_to_peer -> peer-studio, got %+v", secondAction)
	}
}

func TestLocalAiControllerPurgeVaultClearsNonWaitingPendingDecisions(t *testing.T) {
	t.Parallel()

	ctrl := NewLocalAiController("comp-purge-pending")
	ctrl.mu.Lock()
	ctrl.pending["dec-s1-stale"] = LocalAiPendingDecision{
		DecisionID:   "dec-s1-stale",
		SessionID:    "sess-1",
		Reason:       "blocked_category:PRIVATE_KEY",
		EntityCounts: map[string]int{"PRIVATE_KEY": 1},
		Choices:      []string{"pseudonymize_and_send", "abort"},
	}
	ctrl.pending["dec-s2-stale"] = LocalAiPendingDecision{
		DecisionID:   "dec-s2-stale",
		SessionID:    "sess-2",
		Reason:       "blocked_category:API_KEY",
		EntityCounts: map[string]int{"API_KEY": 1},
		Choices:      []string{"pseudonymize_and_send", "abort"},
	}
	ctrl.pendingOrder = []string{"dec-s1-stale", "dec-s2-stale"}
	ctrl.mu.Unlock()

	if _, err := ctrl.Execute("purge_vault", mustJSON(map[string]any{"session_id": "sess-1"})); err != nil {
		t.Fatalf("purge sess-1: %v", err)
	}
	ctrl.mu.RLock()
	_, hasS1 := ctrl.pending["dec-s1-stale"]
	_, hasS2 := ctrl.pending["dec-s2-stale"]
	ctrl.mu.RUnlock()
	if hasS1 || !hasS2 {
		t.Fatalf("single-session purge should remove only sess-1 pending decision: hasS1=%v hasS2=%v", hasS1, hasS2)
	}

	if _, err := ctrl.Execute("purge_vault", mustJSON(map[string]any{"session_id": "all"})); err != nil {
		t.Fatalf("purge all: %v", err)
	}
	ctrl.mu.RLock()
	remaining := len(ctrl.pending)
	orderLen := len(ctrl.pendingOrder)
	ctrl.mu.RUnlock()
	if remaining != 0 || orderLen != 0 {
		t.Fatalf("purge all should clear all non-waiting pending decisions: remaining=%d orderLen=%d", remaining, orderLen)
	}
}

func TestLocalAiControllerHardwareAccelRoundtrip(t *testing.T) {
	t.Parallel()

	ctrl := NewLocalAiController("comp-hw-accel")
	ctrl.SetStateDir(t.TempDir())

	initial, err := ctrl.Execute("hardware_accel_get", nil)
	if err != nil {
		t.Fatalf("hardware_accel_get: %v", err)
	}
	if enabled, _ := initial["enabled"].(bool); !enabled {
		t.Fatalf("expected enabled=true by default, got %+v", initial)
	}
	if label, _ := initial["device_label"].(string); label == "" {
		t.Fatalf("expected non-empty device_label, got %+v", initial)
	}

	disabled, err := ctrl.Execute("hardware_accel_set", mustJSON(map[string]any{"enabled": false}))
	if err != nil {
		t.Fatalf("hardware_accel_set(false): %v", err)
	}
	if enabled, _ := disabled["enabled"].(bool); enabled {
		t.Fatalf("expected enabled=false after set, got %+v", disabled)
	}
	if eff, _ := disabled["effective_backend"].(string); eff != "cpu" {
		t.Fatalf("expected effective_backend=cpu when disabled, got %+v", disabled)
	}

	if _, err := ctrl.Execute("hardware_accel_set", mustJSON(map[string]any{})); err == nil {
		t.Fatal("expected error when enabled field is missing")
	}

	reloaded, err := ctrl.Execute("hardware_accel_get", nil)
	if err != nil {
		t.Fatalf("hardware_accel_get after disable: %v", err)
	}
	if enabled, _ := reloaded["enabled"].(bool); enabled {
		t.Fatalf("expected persisted enabled=false, got %+v", reloaded)
	}

	// Monotonic seq guard: higher seq persists, lower out-of-order seq is rejected without overwriting disk.
	seqNew, err := ctrl.Execute("hardware_accel_set", mustJSON(map[string]any{"enabled": true, "seq": 500}))
	if err != nil {
		t.Fatalf("hardware_accel_set(true, seq=500): %v", err)
	}
	if enabled, _ := seqNew["enabled"].(bool); !enabled {
		t.Fatalf("expected enabled=true for seq=500, got %+v", seqNew)
	}
	seqStale, err := ctrl.Execute("hardware_accel_set", mustJSON(map[string]any{"enabled": false, "seq": 100}))
	if err != nil {
		t.Fatalf("hardware_accel_set(false, seq=100): %v", err)
	}
	if enabled, _ := seqStale["enabled"].(bool); !enabled {
		t.Fatalf("stale seq=100 must not overwrite seq=500 state, got %+v", seqStale)
	}
	afterStale, err := ctrl.Execute("hardware_accel_get", nil)
	if err != nil {
		t.Fatalf("hardware_accel_get after stale seq: %v", err)
	}
	if enabled, _ := afterStale["enabled"].(bool); !enabled {
		t.Fatalf("persisted state must remain enabled=true after stale seq, got %+v", afterStale)
	}
}

func TestLocalAiControllerDSHSettingsRoundtrip(t *testing.T) {
	t.Parallel()

	ctrl := NewLocalAiController("comp-dsh-settings")
	ctrl.SetStateDir(t.TempDir())

	initial, err := ctrl.Execute("dsh_settings_get", nil)
	if err != nil {
		t.Fatalf("dsh_settings_get: %v", err)
	}
	if allow, _ := initial["allow_host_plugins"].(bool); allow {
		t.Fatalf("expected allow_host_plugins=false by default, got %+v", initial)
	}

	enabled, err := ctrl.Execute("dsh_settings_set", mustJSON(map[string]any{"allow_host_plugins": true}))
	if err != nil {
		t.Fatalf("dsh_settings_set(true): %v", err)
	}
	if allow, _ := enabled["allow_host_plugins"].(bool); !allow {
		t.Fatalf("expected allow_host_plugins=true after set, got %+v", enabled)
	}

	reloaded, err := ctrl.Execute("dsh_settings_get", nil)
	if err != nil {
		t.Fatalf("dsh_settings_get after enable: %v", err)
	}
	if allow, _ := reloaded["allow_host_plugins"].(bool); !allow {
		t.Fatalf("expected persisted allow_host_plugins=true, got %+v", reloaded)
	}

	disabled, err := ctrl.Execute("dsh_settings_set", mustJSON(map[string]any{"allow_host_plugins": false}))
	if err != nil {
		t.Fatalf("dsh_settings_set(false): %v", err)
	}
	if allow, _ := disabled["allow_host_plugins"].(bool); allow {
		t.Fatalf("expected allow_host_plugins=false after disable, got %+v", disabled)
	}

	if _, err := ctrl.Execute("dsh_settings_set", mustJSON(map[string]any{})); err == nil {
		t.Fatal("expected error when allow_host_plugins field is missing")
	}
}

func TestLocalAiControllerDSHSettingsGetPropagatesReadError(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	// Write corrupt JSON so ReadDSHSettings fails; dsh_settings_get MUST return
	// an error instead of silently reporting allow_host_plugins=false.
	if err := os.WriteFile(filepath.Join(stateDir, "dsh-settings.json"), []byte("{not-json"), 0o600); err != nil {
		t.Fatal(err)
	}
	ctrl := NewLocalAiController("comp-dsh-corrupt")
	ctrl.SetStateDir(stateDir)

	if res, err := ctrl.Execute("dsh_settings_get", nil); err == nil {
		t.Fatalf("expected dsh_settings_get to propagate read error on corrupt file, got res=%+v", res)
	}
}
