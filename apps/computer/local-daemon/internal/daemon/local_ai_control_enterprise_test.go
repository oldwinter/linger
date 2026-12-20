package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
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

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestLocalAiControlEnterpriseOrgPolicyLockAndDowngradeRejection(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	ctrl := NewLocalAiController("comp-ent-lock")
	ctrl.SetStateDir(stateDir)
	defer ctrl.CloseEnterpriseAudit()

	// Start in personal mode="off" to verify org policy monotonically raises the floor.
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{"mode": "off"})); err != nil {
		t.Fatalf("personal mode=off failed: %v", err)
	}
	if ctrl.AirlockActive() {
		t.Fatal("expected AirlockActive()=false before org policy")
	}

	var policyChangeNotified atomic.Int32
	ctrl.SetOnAirlockPolicyChange(func() { policyChangeNotified.Add(1) })

	// Push canonical Wave 1B OrgSecurityPolicy fields via update_org_policy.
	orgPayload := map[string]any{
		"version":                           "org-v3",
		"privacy_airlock_locked":            true,
		"privacy_min_mode":                  "standard",
		"privacy_required_block_categories": []string{"PRIVATE_KEY", "CONTRACT", "CONTRACT_ID"},
		"privacy_org_glossary": []map[string]any{
			{
				"term":           "Project Obsidian",
				"category":       "CUSTOM_TERM",
				"case_sensitive": false,
				"whole_word":     false,
			},
		},
		"privacy_org_regex_rules": []map[string]any{
			{
				"id":       "org-contract-id",
				"name":     "Contract Number",
				"pattern":  `\bHT-\d{4}-\d{6}\b`,
				"category": "CONTRACT_ID",
			},
		},
		"privacy_disallow_cloud_override": true,
		"network_mode":                    "lan_allowlist",
	}

	res, err := ctrl.Execute("update_org_policy", mustJSON(orgPayload))
	if err != nil {
		t.Fatalf("update_org_policy failed: %v", err)
	}
	if res["org_policy_locked"] != true || res["effective_mode"] != "standard" || res["disallow_cloud_override"] != true {
		t.Fatalf("unexpected update_org_policy result: %+v", res)
	}
	if !ctrl.AirlockActive() {
		t.Fatal("expected AirlockActive()=true after org policy raised floor to standard")
	}

	// Reject downgrading mode below standard or disabling airlock.
	for _, weakMode := range []string{"off", "permissive"} {
		_, err := ctrl.Execute("update_policy", mustJSON(map[string]any{"mode": weakMode}))
		var lockErr *privacy.OrgPolicyLockedError
		if !errors.As(err, &lockErr) || lockErr.Code != privacy.ErrorCodeOrgPolicyLocked {
			t.Fatalf("expected POLICY_LOCKED when downgrading to %q, got %v", weakMode, err)
		}
	}

	// Reject removing a required block category.
	_, err = ctrl.Execute("update_policy", mustJSON(map[string]any{
		"block_categories": []string{"PRIVATE_KEY", "CONTRACT"},
	}))
	if !errors.Is(err, privacy.ErrOrgPolicyLocked) {
		t.Fatalf("expected POLICY_LOCKED when omitting CONTRACT_ID, got %v", err)
	}

	// Reject deleting or narrowing org glossary entries.
	if _, err := ctrl.Execute("update_glossary", mustJSON(map[string]any{"entries": []any{}})); !errors.Is(err, privacy.ErrOrgPolicyLocked) {
		t.Fatalf("expected POLICY_LOCKED when clearing org glossary, got %v", err)
	}
	if _, err := ctrl.Execute("update_glossary", mustJSON(map[string]any{
		"entries": []map[string]any{
			{"term": "Project Obsidian", "category": "CUSTOM_TERM", "case_sensitive": true},
		},
	})); !errors.Is(err, privacy.ErrOrgPolicyLocked) {
		t.Fatalf("expected POLICY_LOCKED when narrowing org glossary case_sensitive, got %v", err)
	}

	// Permit tightening mode to strict and adding personal categories/glossary entries.
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{
		"mode":             "strict",
		"block_categories": []string{"PRIVATE_KEY", "CONTRACT", "CONTRACT_ID", "EMAIL"},
	})); err != nil {
		t.Fatalf("tightening policy should succeed, got %v", err)
	}
	if _, err := ctrl.Execute("update_glossary", mustJSON(map[string]any{
		"entries": []map[string]any{
			{"term": "Project Obsidian", "category": "CUSTOM_TERM"},
			{"term": "Personal Alias", "category": "CUSTOM_TERM"},
		},
	})); err != nil {
		t.Fatalf("adding personal glossary entry while retaining org term should succeed, got %v", err)
	}

	// Reject invalid org regex update without corrupting live org policy.
	if _, err := ctrl.Execute("update_org_policy", mustJSON(map[string]any{
		"version":     "org-bad",
		"locked":      true,
		"min_mode":    "strict",
		"regex_rules": []map[string]any{{"id": "bad", "pattern": ".*", "category": "CONTRACT_ID"}},
	})); err == nil {
		t.Fatal("expected empty-matching org regex to be rejected")
	}
	status, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status: %v", err)
	}
	orgSummary, ok := status["org_policy"].(map[string]any)
	if !ok || orgSummary["version"] != "org-v3" {
		t.Fatalf("expected live org_policy version org-v3 preserved, got %+v", status["org_policy"])
	}

	// Tamper personal privacy-airlock.json on disk to mode="off" and verify restart reloads org lock monotonically.
	tampered := []byte(`{"schema":"linger.privacy-airlock/v1","policy":{"mode":"off","block_categories":[]},"glossary":[]}`)
	if err := os.WriteFile(filepath.Join(stateDir, airlockConfigFileName), tampered, 0o600); err != nil {
		t.Fatalf("write tampered personal config: %v", err)
	}
	restarted := NewLocalAiController("comp-ent-lock")
	restarted.SetStateDir(stateDir)
	defer restarted.CloseEnterpriseAudit()
	if !restarted.AirlockActive() {
		t.Fatal("restarted controller must enforce persisted org policy floor even if personal config says off")
	}
	if _, err := restarted.Execute("update_policy", mustJSON(map[string]any{"mode": "off"})); !errors.Is(err, privacy.ErrOrgPolicyLocked) {
		t.Fatalf("restarted controller must continue rejecting personal downgrade, got %v", err)
	}
}

func TestDaemonHandleLocalAiControlEnterprisePolicyLockedWireCode(t *testing.T) {
	t.Parallel()

	d := &Daemon{
		computerID:     "comp-wire-ent",
		owners:         []ComputerOwner{{TenantID: "tenant-ent", OwnerActorID: "actor-ent"}},
		localAiControl: NewLocalAiController("comp-wire-ent"),
		controlPlane:   transport.GatewayControlPlane{URL: "ws://127.0.0.1:18080/v0/runner-gateway", BearerToken: "runner-tok"},
	}
	defer d.localAiControl.CloseEnterpriseAudit()

	stream := &telemetryTestStream{}
	send := func(action string, payload any) protocol.Event {
		t.Helper()
		frame := wire.CapabilityLocalAiControl{
			ProtocolVersion: wire.ProtocolVersion,
			CommandID:       "cmd-" + action,
			RunnerID:        "comp-wire-ent",
			TenantID:        "tenant-ent",
			OwnerActorID:    "actor-ent",
			ConnectionEpoch: 1,
			ExpiresAt:       time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
			Type:            wire.TypeExecute,
			Kind:            wire.KindLocalAiControl,
			Action:          action,
			Payload:         mustJSON(payload),
		}
		encoded, _ := json.Marshal(frame)
		if err := d.handleLocalAiControlCommand(context.Background(), stream, protocol.Command{
			Type:            protocol.CommandCapabilityLocalAiControl,
			ProtocolVersion: wire.ProtocolVersion,
			CommandID:       frame.CommandID,
			RunnerID:        "comp-wire-ent",
			ConnectionEpoch: 1,
			Payload:         encoded,
		}); err != nil {
			t.Fatalf("handleLocalAiControlCommand(%s): %v", action, err)
		}
		return stream.events[len(stream.events)-1]
	}

	evSet := send("update_org_policy", map[string]any{
		"version":                 "v10",
		"locked":                  true,
		"min_mode":                "strict",
		"disallow_cloud_override": true,
	})
	if evSet.Type != protocol.EventCapabilityLocalAiControlSucceeded {
		t.Fatalf("update_org_policy failed: %s (%s)", evSet.Type, string(evSet.Payload))
	}

	evDowngrade := send("update_policy", map[string]any{"mode": "permissive"})
	if evDowngrade.Type != protocol.EventCapabilityLocalAiControlFailed {
		t.Fatalf("expected failed event for personal downgrade, got %s", evDowngrade.Type)
	}
	var failed wire.CapabilityLocalAiControlFailed
	if err := json.Unmarshal(evDowngrade.Payload, &failed); err != nil {
		t.Fatalf("unmarshal failed frame: %v", err)
	}
	if failed.Error.Code != privacy.ErrorCodeOrgPolicyLocked {
		t.Fatalf("wire error code=%q want %q", failed.Error.Code, privacy.ErrorCodeOrgPolicyLocked)
	}
}

func TestLocalAiControlEnterpriseDisallowCloudOverrideAndStreamingRoundTrip(t *testing.T) {
	t.Parallel()

	ctrl := NewLocalAiController("comp-ent-stream")
	defer ctrl.CloseEnterpriseAudit()
	ctrl.SetDecisionWaitTimeout(0)

	contractID := "HT-2026-008812"
	cnID := "11010519491231002X"
	uscc := "91110000MA01ABCD1X"
	projectCode := "PROJ-TITAN-2026"

	_, err := ctrl.Execute("update_org_policy", mustJSON(map[string]any{
		"version":                   "ent-v12",
		"locked":                    true,
		"min_mode":                  "standard",
		"required_block_categories": []string{"PRIVATE_KEY", "CONTRACT_ID"},
		"disallow_cloud_override":   true,
		"regex_rules": []map[string]any{
			{"id": "contract-id", "pattern": `\bHT-\d{4}-\d{6}\b`, "category": "CONTRACT_ID"},
			{"id": "cn-id", "pattern": `\b[1-8]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b`, "category": "CN_ID_CARD"},
			{"id": "cn-uscc", "pattern": `\b[0-9A-HJ-NPQRTUWXY]{2}\d{6}[0-9A-HJ-NPQRTUWXY]{10}\b`, "category": "CN_USCC"},
			{"id": "proj-code", "pattern": `\bPROJ-[A-Z]{3,12}-\d{2,4}\b`, "category": "PROJECT_CODE"},
		},
	}))
	if err != nil {
		t.Fatalf("update_org_policy: %v", err)
	}

	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		raw, _ := io.ReadAll(r.Body)
		bodyStr := string(raw)
		for _, secret := range []string{contractID, cnID, uscc, projectCode} {
			if strings.Contains(bodyStr, secret) {
				t.Errorf("raw sensitive string %q leaked upstream: %s", secret, bodyStr)
			}
		}
		var req struct {
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		_ = json.Unmarshal(raw, &req)
		reply := "ACK: " + req.Messages[0].Content
		w.Header().Set("Content-Type", "text/event-stream")
		for i := 0; i < len(reply); i += 2 {
			end := min(i+2, len(reply))
			ev, _ := json.Marshal(map[string]any{
				"choices": []map[string]any{{"delta": map[string]any{"content": reply[i:end]}}},
			})
			_, _ = io.WriteString(w, "data: "+string(ev)+"\n\n")
		}
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
	}))
	defer upstream.Close()

	rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, *ctrl.AirlockConfig())
	client := &http.Client{Transport: rt}

	// 1. Non-blocked org regex categories pseudonymize and stream-rehydrate cleanly.
	promptMask := fmt.Sprintf("Check ID %s, USCC %s, and %s.", cnID, uscc, projectCode)
	req1Body := mustJSON(map[string]any{
		"model":    "gpt-5",
		"stream":   true,
		"messages": []map[string]any{{"role": "user", "content": promptMask}},
	})
	req1, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(req1Body))
	req1.Header.Set("Content-Type", "application/json")
	resp1, err := client.Do(req1)
	if err != nil {
		t.Fatalf("req1 failed: %v", err)
	}
	rawSSE, _ := io.ReadAll(resp1.Body)
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("req1 status=%d want 200 (body=%s)", resp1.StatusCode, string(rawSSE))
	}
	var assembled strings.Builder
	for _, line := range strings.Split(string(rawSSE), "\n") {
		if !strings.HasPrefix(line, "data: ") || line == "data: [DONE]" {
			continue
		}
		var chunk struct {
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &chunk) == nil && len(chunk.Choices) > 0 {
			assembled.WriteString(chunk.Choices[0].Delta.Content)
		}
	}
	if assembled.String() != "ACK: "+promptMask {
		t.Fatalf("restored stream mismatch: got %q want %q", assembled.String(), "ACK: "+promptMask)
	}

	// 2. Blocked org regex category CONTRACT_ID blocks and prohibits cloud override.
	hitsBeforeBlock := upstreamHits.Load()
	req2Body := mustJSON(map[string]any{
		"model":    "gpt-5",
		"messages": []map[string]any{{"role": "user", "content": "Forward contract " + contractID}},
	})
	req2, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(req2Body))
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := client.Do(req2)
	if err != nil {
		t.Fatalf("req2 failed: %v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden {
		t.Fatalf("req2 status=%d want 403", resp2.StatusCode)
	}
	if upstreamHits.Load() != hitsBeforeBlock {
		t.Fatalf("blocked request reached upstream")
	}

	status, _ := ctrl.Execute("airlock_status", nil)
	pending := status["pending_decisions"].([]LocalAiPendingDecision)
	if len(pending) == 0 {
		t.Fatal("expected pending decision for blocked contract")
	}
	decID := pending[0].DecisionID
	for _, ch := range pending[0].Choices {
		if ch == string(privacy.DecisionPseudonymizeAndSend) {
			t.Fatalf("pending decision choices must not expose pseudonymize_and_send: %+v", pending[0].Choices)
		}
	}

	// Attempting submit_decision with pseudonymize_and_send must be rejected with POLICY_LOCKED.
	if _, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
		"decision_id": decID,
		"choice":      "pseudonymize_and_send",
	})); !errors.Is(err, privacy.ErrOrgPolicyLocked) {
		t.Fatalf("expected POLICY_LOCKED for cloud override submit_decision, got %v", err)
	}

	// Safe non-cloud fallback_local remains accepted.
	if _, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
		"decision_id": decID,
		"choice":      "fallback_local",
	})); err != nil {
		t.Fatalf("expected fallback_local to succeed, got %v", err)
	}
}

func TestEnterpriseAuditUploaderZeroPlaintextBatchAndBackoffRetry(t *testing.T) {
	t.Parallel()

	var (
		mu              sync.Mutex
		attempts        int
		receivedBodies  []string
		receivedBatches []EnterpriseAuditBatchRequest
		authHeader      string
		computerHeader  string
	)
	auditServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		attempts++
		curAttempt := attempts
		authHeader = r.Header.Get("Authorization")
		computerHeader = r.Header.Get("X-Linger-Computer-ID")
		mu.Unlock()

		// Simulate transient failures (503 then 429) to exercise exponential backoff retry.
		if curAttempt == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if curAttempt == 2 {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}

		var batch EnterpriseAuditBatchRequest
		if err := json.Unmarshal(raw, &batch); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		mu.Lock()
		receivedBodies = append(receivedBodies, string(raw))
		receivedBatches = append(receivedBatches, batch)
		mu.Unlock()
		w.WriteHeader(http.StatusAccepted)
	}))
	defer auditServer.Close()

	ctrl := NewLocalAiController("comp-audit-1")
	defer ctrl.CloseEnterpriseAudit()
	ctrl.ConfigureEnterpriseAudit(EnterpriseAuditUploaderConfig{
		BaseURL:        auditServer.URL,
		TenantID:       "tenant-acme",
		ActorID:        "actor-alice",
		ComputerID:     "comp-audit-1",
		BearerToken:    "runner-secret-token-xyz",
		BatchSize:      10,
		FlushInterval:  time.Hour, // flushed explicitly below
		InitialBackoff: 5 * time.Millisecond,
		MaxBackoff:     20 * time.Millisecond,
		MaxRetries:     4,
	})

	_, err := ctrl.Execute("update_org_policy", mustJSON(map[string]any{
		"version":                   "audit-pol-v9",
		"locked":                    true,
		"min_mode":                  "standard",
		"required_block_categories": []string{"PRIVATE_KEY"},
		"disallow_cloud_override":   true,
		"network_mode":              "lan_allowlist",
		"regex_rules": []map[string]any{
			{"id": "contract", "pattern": `\bHT-\d{4}-\d{6}\b`, "category": "CONTRACT_ID"},
			{"id": "uscc", "pattern": `\b[0-9A-HJ-NPQRTUWXY]{2}\d{6}[0-9A-HJ-NPQRTUWXY]{10}\b`, "category": "CN_USCC"},
		},
	}))
	if err != nil {
		t.Fatalf("update_org_policy: %v", err)
	}

	rawContract := "HT-2026-778899"
	rawUSCC := "91110000MA01ABCD1X"
	rawAPIKey := "sk-live-secret-key-9876543210abcdef"
	rawEmail := "cfo@secret-corp.example"
	rawPrompt := fmt.Sprintf("SuperSecretPromptPhrase: send %s, %s, %s to %s", rawContract, rawUSCC, rawAPIKey, rawEmail)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{"message": map[string]any{"role": "assistant", "content": "Processed {{SECRET_1}} and {{EMAIL_1}}"}},
			},
		})
	}))
	defer upstream.Close()

	rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, *ctrl.AirlockConfig())
	client := &http.Client{Transport: rt}
	req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(mustJSON(map[string]any{
		"model":    "gpt-5",
		"messages": []map[string]any{{"role": "user", "content": rawPrompt}},
	})))
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("airlock request failed: %v", err)
	}
	_, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()

	// Also trigger a policy violation event.
	_, _ = ctrl.Execute("update_policy", mustJSON(map[string]any{"mode": "off"}))

	if err := ctrl.FlushEnterpriseAudit(context.Background()); err != nil {
		t.Fatalf("FlushEnterpriseAudit failed: %v", err)
	}

	mu.Lock()
	gotAttempts := attempts
	gotAuth := authHeader
	gotComputer := computerHeader
	bodies := append([]string(nil), receivedBodies...)
	batches := append([]EnterpriseAuditBatchRequest(nil), receivedBatches...)
	mu.Unlock()

	if gotAttempts != 3 {
		t.Fatalf("expected 3 attempts (2 retries + 1 success), got %d", gotAttempts)
	}
	if gotAuth != "Bearer runner-secret-token-xyz" || gotComputer != "comp-audit-1" {
		t.Fatalf("unexpected headers auth=%q computer=%q", gotAuth, gotComputer)
	}
	if len(batches) != 1 || len(batches[0].Events) != 2 {
		t.Fatalf("expected 1 batch with 2 events, got %+v", batches)
	}
	if batches[0].SchemaVersion != enterpriseAuditBatchSchema {
		t.Fatalf("schema_version=%q want %q", batches[0].SchemaVersion, enterpriseAuditBatchSchema)
	}

	// Strictly assert ZERO sensitive plaintext anywhere in wire JSON payload.
	wirePayload := bodies[0]
	for _, forbiddenVal := range []string{
		rawContract,
		rawUSCC,
		rawAPIKey,
		rawEmail,
		"SuperSecretPromptPhrase",
		"runner-secret-token-xyz",
	} {
		if strings.Contains(wirePayload, forbiddenVal) {
			t.Fatalf("raw sensitive plaintext %q leaked into audit batch payload: %s", forbiddenVal, wirePayload)
		}
	}
	for _, forbiddenKey := range []string{
		`"prompt"`, `"message"`, `"content"`, `"body"`, `"payload"`,
		`"raw"`, `"plaintext"`, `"secret"`, `"token"`, `"password"`, `"matched_value"`, `"vault"`,
	} {
		if strings.Contains(wirePayload, forbiddenKey) {
			t.Fatalf("forbidden key %s present in audit batch payload: %s", forbiddenKey, wirePayload)
		}
	}

	airlockEv := batches[0].Events[0]
	if airlockEv.EventType != enterpriseAuditEventAirlock ||
		airlockEv.Action != string(privacy.ActionPseudonymize) ||
		airlockEv.Outcome != "redacted" ||
		airlockEv.PolicyVersion != "audit-pol-v9" ||
		airlockEv.DomainClass != privacy.DomainClassLoopback ||
		airlockEv.BytesSent <= 0 ||
		airlockEv.BytesReceived <= 0 {
		t.Fatalf("unexpected airlock audit event: %+v", airlockEv)
	}
	if airlockEv.RedactedCategoryCounts["CONTRACT_ID"] != 1 ||
		airlockEv.RedactedCategoryCounts["CN_USCC"] != 1 ||
		airlockEv.RedactedCategoryCounts["API_KEY"] != 1 ||
		airlockEv.RedactedCategoryCounts["EMAIL"] != 1 {
		t.Fatalf("unexpected redacted_category_counts: %+v", airlockEv.RedactedCategoryCounts)
	}

	violEv := batches[0].Events[1]
	if violEv.EventType != enterpriseAuditEventViolate || violEv.Outcome != "denied" {
		t.Fatalf("unexpected policy violation audit event: %+v", violEv)
	}

	// Direct sanitizer unit check against hostile dirty attributes & secret strings.
	dirty := SanitizeEnterpriseAuditEvent(EnterpriseAuditUploadEvent{
		EventID:       "ev-dirty",
		EventType:     enterpriseAuditEventAirlock,
		Action:        "Bearer supersecrettoken123456",
		TargetHost:    "api.openai.com/v1/chat?api_key=sk-12345678901234567890",
		BytesSent:     -50,
		BytesReceived: -10,
		RedactedCategoryCounts: map[string]int{
			"CONTRACT_ID": 2,
			"bad key!":    5,
		},
		Attributes: map[string]string{
			"prompt":      "never store raw prompt",
			"secret":      "sk-live-secret-token-9876543210",
			"reason_code": "sk-ant-api03-secretvalue12345678",
			"decision":    "abort",
		},
	})
	if dirty.Action != "" || dirty.TargetHost != "" || dirty.BytesSent != 0 || dirty.BytesReceived != 0 {
		t.Fatalf("sanitizer failed to scrub dirty core fields: %+v", dirty)
	}
	if _, ok := dirty.RedactedCategoryCounts["bad key!"]; ok || dirty.RedactedCategoryCounts["CONTRACT_ID"] != 2 {
		t.Fatalf("sanitizer failed to validate category counts: %+v", dirty.RedactedCategoryCounts)
	}
	if len(dirty.Attributes) != 1 || dirty.Attributes["decision"] != "abort" {
		t.Fatalf("sanitizer failed to strip forbidden/secret attributes: %+v", dirty.Attributes)
	}
}

func TestEnterpriseAuditUploaderSilentDegradationNonEnterprise404And403(t *testing.T) {
	t.Parallel()

	for _, statusCode := range []int{http.StatusNotFound, http.StatusForbidden} {
		t.Run(fmt.Sprintf("HTTP_%d_silent_degrade", statusCode), func(t *testing.T) {
			t.Parallel()

			var serverHits atomic.Int32
			var currentStatus atomic.Int32
			currentStatus.Store(int32(statusCode))

			teamhub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				serverHits.Add(1)
				w.WriteHeader(int(currentStatus.Load()))
			}))
			defer teamhub.Close()

			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"choices": []map[string]any{{"message": map[string]any{"role": "assistant", "content": "ok"}}},
				})
			}))
			defer upstream.Close()

			ctrl := NewLocalAiController("comp-non-ent")
			defer ctrl.CloseEnterpriseAudit()
			uploader := ctrl.ConfigureEnterpriseAudit(EnterpriseAuditUploaderConfig{
				BaseURL:               teamhub.URL,
				TenantID:              "tenant-free",
				BatchSize:             4,
				FlushInterval:         time.Hour,
				InitialBackoff:        5 * time.Millisecond,
				MaxRetries:            3,
				SilentDegradeCooldown: 10 * time.Minute,
			})

			rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, *ctrl.AirlockConfig())
			client := &http.Client{Transport: rt}

			sendInference := func() {
				t.Helper()
				req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(mustJSON(map[string]any{
					"model":    "gpt-5",
					"messages": []map[string]any{{"role": "user", "content": "Hello ops@corp.example"}},
				})))
				req.Header.Set("Content-Type", "application/json")
				resp, err := client.Do(req)
				if err != nil {
					t.Fatalf("inference failed: %v", err)
				}
				_, _ = io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusOK {
					t.Fatalf("inference status=%d want 200", resp.StatusCode)
				}
			}

			sendInference()
			if err := ctrl.FlushEnterpriseAudit(context.Background()); err != nil {
				t.Fatalf("expected nil error on silent degrade, got %v", err)
			}
			stats := uploader.Stats()
			if !stats.Degraded || stats.DegradedResponses != 1 || stats.Queued != 0 {
				t.Fatalf("expected silent degraded state, got %+v", stats)
			}
			if serverHits.Load() != 1 {
				t.Fatalf("expected exactly 1 probe hit before silent degrade (no retry loop), got %d", serverHits.Load())
			}

			// Subsequent inference calls must neither crash, block, nor hammer the 404/403 endpoint.
			sendInference()
			sendInference()
			if err := ctrl.FlushEnterpriseAudit(context.Background()); err != nil {
				t.Fatalf("flush while degraded should be no-op, got %v", err)
			}
			if serverHits.Load() != 1 {
				t.Fatalf("expected no additional hits while silently degraded, got %d", serverHits.Load())
			}

			// Once enterprise mode is enabled and org policy is pushed, uploader resumes cleanly.
			currentStatus.Store(http.StatusAccepted)
			if _, err := ctrl.Execute("update_org_policy", mustJSON(map[string]any{
				"version":  "ent-re-enabled",
				"locked":   true,
				"min_mode": "standard",
			})); err != nil {
				t.Fatalf("update_org_policy: %v", err)
			}
			sendInference()
			if err := ctrl.FlushEnterpriseAudit(context.Background()); err != nil {
				t.Fatalf("flush after recovery failed: %v", err)
			}
			statsAfter := uploader.Stats()
			if statsAfter.Degraded || statsAfter.Uploaded != 1 {
				t.Fatalf("expected resumed upload after org policy push, got %+v", statsAfter)
			}
		})
	}

	t.Run("slow_audit_server_never_blocks_inference", func(t *testing.T) {
		t.Parallel()

		release := make(chan struct{})
		slowAudit := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-release:
			case <-r.Context().Done():
			}
			w.WriteHeader(http.StatusOK)
		}))
		defer slowAudit.Close()

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{"message": map[string]any{"role": "assistant", "content": "fast"}}},
			})
		}))
		defer upstream.Close()

		ctrl := NewLocalAiController("comp-non-block")
		defer ctrl.CloseEnterpriseAudit()
		// Server.Close waits for active handlers, even if the client has cancelled.
		defer close(release)
		ctrl.ConfigureEnterpriseAudit(EnterpriseAuditUploaderConfig{
			BaseURL:        slowAudit.URL,
			TenantID:       "tenant-slow",
			BatchSize:      1,
			FlushInterval:  10 * time.Millisecond,
			RequestTimeout: 500 * time.Millisecond,
			MaxRetries:     0,
		})

		rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, *ctrl.AirlockConfig())
		client := &http.Client{Transport: rt}
		start := time.Now()
		req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(mustJSON(map[string]any{
			"model":    "gpt-5",
			"messages": []map[string]any{{"role": "user", "content": "Hello alice@corp.example"}},
		})))
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("inference failed: %v", err)
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if elapsed := time.Since(start); elapsed > 250*time.Millisecond {
			t.Fatalf("inference took %v; slow audit server must never block inference", elapsed)
		}
	})
}

func TestPersonalModeZeroBehaviorChangeWithoutOrgPolicy(t *testing.T) {
	t.Parallel()

	ctrl := NewLocalAiController("comp-personal-noop")
	status, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status: %v", err)
	}
	if _, hasOrg := status["org_policy"]; hasOrg {
		t.Fatalf("personal mode airlock_status must not attach org_policy key: %+v", status)
	}
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{"mode": "off"})); err != nil {
		t.Fatalf("personal mode must freely switch to off: %v", err)
	}
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{"mode": "permissive"})); err != nil {
		t.Fatalf("personal mode must freely switch to permissive: %v", err)
	}
	if _, err := ctrl.Execute("update_glossary", mustJSON(map[string]any{"entries": []any{}})); err != nil {
		t.Fatalf("personal mode must freely clear glossary: %v", err)
	}
}
