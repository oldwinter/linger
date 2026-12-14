package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestLocalAiControlUpdatePolicyRegexRulesEnforcementAndPersistence(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	ctrl := NewLocalAiController("comp-regex-sync")
	ctrl.SetStateDir(stateDir)
	ctrl.SetDecisionWaitTimeout(0)
	defer ctrl.CloseEnterpriseAudit()

	// Apply custom RE2 regex rules via update_policy (matching TeamHub's payload shape).
	resp, err := ctrl.Execute("update_policy", mustJSON(map[string]any{
		"mode":             "standard",
		"block_categories": []string{"PRIVATE_KEY", "CONTRACT_ID"},
		"regex_rules": []map[string]any{
			{
				"id":          " wafer-lot ",
				"name":        " Wafer Lot ",
				"pattern":     `\bWAFER-[0-9]{4}\b`,
				"category":    "internal_project",
				"replacement": " [MASKED_WAFER] ",
			},
			{
				"id":       "contract-id",
				"name":     "Contract Number",
				"pattern":  `\bHT-\d{4}-\d{6}\b`,
				"category": "contract_id",
			},
		},
	}))
	if err != nil {
		t.Fatalf("update_policy with regex_rules failed: %v", err)
	}

	rawRules, err := json.Marshal(resp["regex_rules"])
	if err != nil {
		t.Fatalf("marshal update_policy regex_rules: %v", err)
	}
	var applied []privacy.OrgRegexRule
	if err := json.Unmarshal(rawRules, &applied); err != nil {
		t.Fatalf("unmarshal update_policy regex_rules: %v", err)
	}
	if len(applied) != 2 || applied[0].ID != "wafer-lot" || applied[0].Category != "INTERNAL_PROJECT" || applied[0].Replacement != "[MASKED_WAFER]" {
		t.Fatalf("unexpected canonical regex_rules in update_policy response: %+v", applied)
	}

	// Verify airlock_status exposes canonical regex_rules at top level.
	status, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status: %v", err)
	}
	statusRulesJSON, _ := json.Marshal(status["regex_rules"])
	var statusRules []privacy.OrgRegexRule
	if err := json.Unmarshal(statusRulesJSON, &statusRules); err != nil {
		t.Fatalf("unmarshal status regex_rules: %v", err)
	}
	if len(statusRules) != 2 || statusRules[1].ID != "contract-id" || statusRules[1].Category != "CONTRACT_ID" {
		t.Fatalf("unexpected airlock_status regex_rules: %+v", statusRules)
	}

	// Verify invalid / unsafe RE2 rules are rejected cleanly without mutating live rules.
	badPayloads := []map[string]any{
		{"regex_rules": []map[string]any{{"id": "zero", "pattern": ".*", "category": "INTERNAL_PROJECT"}}},
		{"regex_rules": []map[string]any{{"id": "syntax", "pattern": "[unclosed", "category": "INTERNAL_PROJECT"}}},
		{"regex_rules": []map[string]any{{"id": "repeat", "pattern": "a{1,500}", "category": "INTERNAL_PROJECT"}}},
		{"regex_rules": []map[string]any{
			{"id": "dup", "pattern": `WAFER-\d+`, "category": "INTERNAL_PROJECT"},
			{"id": "dup", "pattern": `LOT-\d+`, "category": "INTERNAL_PROJECT"},
		}},
	}
	for i, bad := range badPayloads {
		if _, err := ctrl.Execute("update_policy", mustJSON(bad)); err == nil {
			t.Fatalf("case %d: expected invalid regex_rules to fail", i)
		}
	}

	// End-to-end proxy test: non-blocked regex masks & rehydrates; blocked regex category blocks.
	var sawUpstream atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawUpstream.Add(1)
		raw, _ := io.ReadAll(r.Body)
		if strings.Contains(string(raw), "WAFER-9042") {
			t.Errorf("raw regex match WAFER-9042 leaked upstream: %s", string(raw))
		}
		var req struct {
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		_ = json.Unmarshal(raw, &req)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{"message": map[string]any{"role": "assistant", "content": "ACK " + req.Messages[0].Content}},
			},
		})
	}))
	defer upstream.Close()

	rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, *ctrl.AirlockConfig())
	client := &http.Client{Transport: rt}

	reqBody := mustJSON(map[string]any{
		"model":    "gpt-5",
		"messages": []map[string]any{{"role": "user", "content": "Inspect batch WAFER-9042 right away."}},
	})
	req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(reqBody))
	req.Header.Set("Content-Type", "application/json")
	resp1, err := client.Do(req)
	if err != nil {
		t.Fatalf("masking request failed: %v", err)
	}
	body1, _ := io.ReadAll(resp1.Body)
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusOK || !strings.Contains(string(body1), "WAFER-9042") {
		t.Fatalf("expected masked & rehydrated response with WAFER-9042, status=%d body=%s", resp1.StatusCode, string(body1))
	}
	if sawUpstream.Load() != 1 {
		t.Fatalf("expected 1 upstream call, got %d", sawUpstream.Load())
	}

	// Blocked category from custom regex must be blocked before leaving host.
	req2Body := mustJSON(map[string]any{
		"model":    "gpt-5",
		"messages": []map[string]any{{"role": "user", "content": "Approve contract HT-2026-009911."}},
	})
	req2, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(req2Body))
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := client.Do(req2)
	if err != nil {
		t.Fatalf("blocked request failed: %v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected HTTP 403 for blocked custom regex category, got %d", resp2.StatusCode)
	}
	if sawUpstream.Load() != 1 {
		t.Fatalf("blocked request must not hit upstream, hits=%d", sawUpstream.Load())
	}

	// Partial update_policy without regex_rules must preserve existing regex rules.
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{"mode": "strict"})); err != nil {
		t.Fatalf("partial update_policy failed: %v", err)
	}
	if res := ctrl.AirlockConfig().Detector.Detect(context.Background(), "Ship WAFER-1234"); len(res.Findings) == 0 {
		t.Fatal("expected partial update_policy without regex_rules to preserve active regex rules")
	}

	// Verify persistence across Daemon restart.
	restarted := NewLocalAiController("comp-regex-sync")
	restarted.SetStateDir(stateDir)
	defer restarted.CloseEnterpriseAudit()
	if res := restarted.AirlockConfig().Detector.Detect(context.Background(), "Ship WAFER-1234"); len(res.Findings) == 0 {
		t.Fatal("expected persisted regex_rules to reload after restart")
	}

	// Explicit empty regex_rules clears policy rules when no org lock is active.
	if _, err := restarted.Execute("update_policy", mustJSON(map[string]any{"regex_rules": []any{}})); err != nil {
		t.Fatalf("clearing regex_rules failed: %v", err)
	}
	if res := restarted.AirlockConfig().Detector.Detect(context.Background(), "Ship WAFER-1234"); len(res.Findings) != 0 {
		t.Fatalf("expected cleared regex_rules to match nothing, got %+v", res.Findings)
	}
}

func TestLocalAiControlUpdatePolicyRegexRulesRespectOrgPolicyLock(t *testing.T) {
	t.Parallel()

	ctrl := NewLocalAiController("comp-regex-org-lock")
	defer ctrl.CloseEnterpriseAudit()

	if _, err := ctrl.Execute("update_org_policy", mustJSON(map[string]any{
		"version":                   "org-regex-v1",
		"locked":                    true,
		"min_mode":                  "standard",
		"required_block_categories": []string{"CONTRACT_ID"},
		"regex_rules": []map[string]any{
			{
				"id":       "org-contract",
				"name":     "Org Contract",
				"pattern":  `\bHT-\d{4}-\d{6}\b`,
				"category": "CONTRACT_ID",
			},
		},
	})); err != nil {
		t.Fatalf("update_org_policy: %v", err)
	}

	// Omitting regex_rules in update_policy preserves locked org rules.
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{"mode": "strict"})); err != nil {
		t.Fatalf("update_policy without regex_rules failed: %v", err)
	}

	// Clearing, disabling, or altering a locked org regex rule must fail with POLICY_LOCKED.
	downgrades := []map[string]any{
		{"regex_rules": []any{}},
		{"regex_rules": []map[string]any{
			{"id": "org-contract", "pattern": `\bHT-\d{4}-\d{6}\b`, "category": "CONTRACT_ID", "disabled": true},
		}},
		{"regex_rules": []map[string]any{
			{"id": "org-contract", "pattern": `\bNEVER-\d+\b`, "category": "CONTRACT_ID"},
		}},
	}
	for i, payload := range downgrades {
		_, err := ctrl.Execute("update_policy", mustJSON(payload))
		var lockErr *privacy.OrgPolicyLockedError
		if !errors.As(err, &lockErr) || lockErr.Code != privacy.ErrorCodeOrgPolicyLocked {
			t.Fatalf("downgrade case %d: expected POLICY_LOCKED, got %v", i, err)
		}
	}

	// Retaining the org rule while adding an extra valid rule succeeds.
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{
		"regex_rules": []map[string]any{
			{"id": "org-contract", "name": "Org Contract", "pattern": `\bHT-\d{4}-\d{6}\b`, "category": "CONTRACT_ID"},
			{"id": "extra-lot", "name": "Extra Lot", "pattern": `\bLOT-[0-9]{4}\b`, "category": "PROJECT_CODE"},
		},
	})); err != nil {
		t.Fatalf("retaining org rule + adding personal rule should succeed: %v", err)
	}

	det := ctrl.AirlockConfig().Detector
	if r1 := det.Detect(context.Background(), "Contract HT-2026-000123 and LOT-8899"); len(r1.Findings) != 2 {
		t.Fatalf("expected both org and added regex findings, got %+v", r1.Findings)
	}

	// Clearing org policy drops the org-only rule while preserving the added policy rule.
	if _, err := ctrl.Execute("update_org_policy", mustJSON(map[string]any{"clear": true})); err != nil {
		t.Fatalf("clear org policy: %v", err)
	}
	afterClear := det.Detect(context.Background(), "Contract HT-2026-000123 and LOT-8899")
	if len(afterClear.Findings) != 1 || afterClear.Findings[0].Category != "PROJECT_CODE" {
		t.Fatalf("expected only non-org rule after clearOrgPolicy, got %+v", afterClear.Findings)
	}
}

func TestLocalAiControlAuditEventRouteAndEngineTelemetry(t *testing.T) {
	t.Parallel()

	ctrl := NewLocalAiController("comp-audit-telemetry")
	defer ctrl.CloseEnterpriseAudit()

	// 1. Enterprise audit record targeting Anthropic in default l1_only mode.
	ctrl.RecordEnterprise(privacy.EnterpriseAuditRecord{
		AuditRecord: privacy.AuditRecord{
			ID:              "ev-anthropic-l1",
			Protocol:        privacy.ProtocolAnthropicMessages,
			Endpoint:        "/v1/messages",
			Action:          privacy.ActionPseudonymize,
			EntityCounts:    map[privacy.EntityCategory]int{privacy.CategoryEmail: 1},
			TotalEntities:   1,
			RehydratedCount: 1,
		},
		TargetHost:  "api.anthropic.com",
		DomainClass: privacy.DomainClassInternet,
	})

	// 2. Enterprise audit record with hot_llm enabled and L2 classifier succeeded.
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{
		"classifier_engine": "hot_llm",
	})); err != nil {
		t.Fatalf("enable hot_llm: %v", err)
	}
	ctrl.RecordEnterprise(privacy.EnterpriseAuditRecord{
		AuditRecord: privacy.AuditRecord{
			ID:                 "ev-openai-hot",
			Protocol:           privacy.ProtocolOpenAIChat,
			Endpoint:           "/v1/chat/completions",
			Action:             privacy.ActionPseudonymize,
			EntityCounts:       map[privacy.EntityCategory]int{privacy.CategoryPerson: 1},
			TotalEntities:      1,
			ClassifierUsed:     true,
			ClassifierDegraded: false,
		},
		TargetHost:  "api.openai.com",
		DomainClass: privacy.DomainClassInternet,
	})

	// 3. Hot LLM degraded -> must honestly report l1_only.
	ctrl.RecordEnterprise(privacy.EnterpriseAuditRecord{
		AuditRecord: privacy.AuditRecord{
			ID:                 "ev-deepseek-degraded",
			Protocol:           privacy.ProtocolOpenAIChat,
			Endpoint:           "/v1/chat/completions",
			Action:             privacy.ActionPseudonymize,
			EntityCounts:       map[privacy.EntityCategory]int{privacy.CategoryAPIKey: 1},
			TotalEntities:      1,
			ClassifierUsed:     true,
			ClassifierDegraded: true,
		},
		TargetHost:  "api.deepseek.com",
		DomainClass: privacy.DomainClassInternet,
	})

	// 4. Blocked Gemini request + local fallback decision + custom cloud host.
	ctrl.RecordEnterprise(privacy.EnterpriseAuditRecord{
		AuditRecord: privacy.AuditRecord{
			ID:            "ev-gemini-block",
			Protocol:      privacy.ProtocolUnknown,
			Endpoint:      "/v1beta/models/gemini-2.5-pro:generateContent",
			Action:        privacy.ActionBlock,
			BlockedReason: "unsupported_protocol_gemini",
		},
		TargetHost:  "generativelanguage.googleapis.com",
		DomainClass: privacy.DomainClassInternet,
	})
	ctrl.RecordEnterprise(privacy.EnterpriseAuditRecord{
		AuditRecord: privacy.AuditRecord{
			ID:             "ev-fallback-local",
			Protocol:       privacy.ProtocolAnthropicMessages,
			Endpoint:       "/v1/messages",
			Action:         privacy.ActionBlock,
			DecisionChoice: privacy.DecisionFallbackLocal,
			EntityCounts:   map[privacy.EntityCategory]int{privacy.CategoryPrivateKey: 1},
			TotalEntities:  1,
			BlockedReason:  "owner_selected_fallback_local",
		},
		TargetHost:  "api.anthropic.com",
		DomainClass: privacy.DomainClassInternet,
	})
	ctrl.RecordEnterprise(privacy.EnterpriseAuditRecord{
		AuditRecord: privacy.AuditRecord{
			ID:            "ev-custom-cloud",
			Protocol:      privacy.ProtocolOpenAIChat,
			Endpoint:      "/v1/chat/completions",
			Action:        privacy.ActionPseudonymize,
			EntityCounts:  map[privacy.EntityCategory]int{privacy.CategoryEmail: 1},
			TotalEntities: 1,
		},
		TargetHost:  "gateway.custom-partner.example",
		DomainClass: privacy.DomainClassInternet,
	})

	// 5. Direct Record call with hot local model loaded vs protocol inference.
	ctrl.SetLocalModelsSnapshotter(func() *wire.LocalModelsSnapshot {
		return &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{
					ID:     "qwen-hot",
					Name:   "qwen-hot",
					Engine: "omlx",
					State:  "loaded",
					Endpoint: &wire.LocalModelEndpoint{
						BaseURL: "http://127.0.0.1:19999/v1",
					},
				},
			},
		}
	})
	ctrl.Record(privacy.AuditRecord{
		ID:            "ev-direct-hot",
		Protocol:      privacy.ProtocolAnthropicMessages,
		Endpoint:      "/v1/messages",
		Action:        privacy.ActionPseudonymize,
		EntityCounts:  map[privacy.EntityCategory]int{privacy.CategoryEmail: 1},
		TotalEntities: 1,
	})

	status, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status: %v", err)
	}
	encoded, err := json.Marshal(status["recent_events"])
	if err != nil {
		t.Fatalf("marshal recent_events: %v", err)
	}
	var events []struct {
		ID         string `json:"id"`
		RouteFrom  string `json:"route_from"`
		RouteTo    string `json:"route_to"`
		EngineUsed string `json:"engine_used"`
	}
	if err := json.Unmarshal(encoded, &events); err != nil {
		t.Fatalf("unmarshal recent_events: %v", err)
	}

	byID := make(map[string]struct{ from, to, engine string }, len(events))
	for _, ev := range events {
		byID[ev.ID] = struct{ from, to, engine string }{ev.RouteFrom, ev.RouteTo, ev.EngineUsed}
	}

	wants := map[string]struct{ from, to, engine string }{
		"ev-anthropic-l1":      {"local", "Anthropic", "l1_only"},
		"ev-openai-hot":        {"local", "OpenAI", "hot_llm"},
		"ev-deepseek-degraded": {"local", "DeepSeek", "l1_only"},
		"ev-gemini-block":      {"local", "Gemini", "l1_only"},
		"ev-fallback-local":    {"local", "local", "l1_only"},
		"ev-custom-cloud":      {"local", "Cloud", "l1_only"},
		"ev-direct-hot":        {"local", "Anthropic", "hot_llm"},
	}
	for id, want := range wants {
		got, ok := byID[id]
		if !ok {
			t.Fatalf("missing event %q in recent_events: %+v", id, events)
		}
		if got != want {
			t.Fatalf("event %q telemetry=%+v want %+v", id, got, want)
		}
	}
}

func TestLocalAiControlAuditEventEndToEndProxyHotLLM(t *testing.T) {
	t.Parallel()

	// Stub hot loopback oMLX L2 classifier server.
	hotLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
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
	defer hotLLM.Close()

	// Stub upstream cloud inference server.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		if strings.Contains(string(raw), "Dr. Maya Lin") {
			t.Errorf("PERSON entity leaked upstream: %s", string(raw))
		}
		var req struct {
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		_ = json.Unmarshal(raw, &req)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{"message": map[string]any{"role": "assistant", "content": "Noted: " + req.Messages[0].Content}},
			},
		})
	}))
	defer upstream.Close()

	ctrl := NewLocalAiController("comp-proxy-hot-audit")
	defer ctrl.CloseEnterpriseAudit()
	ctrl.SetLocalModelsSnapshotter(func() *wire.LocalModelsSnapshot {
		return &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{
					ID:     "qwen-2.5",
					Name:   "qwen-2.5",
					Engine: "omlx",
					State:  "loaded",
					Endpoint: &wire.LocalModelEndpoint{
						BaseURL: hotLLM.URL + "/v1",
					},
				},
			},
		}
	})
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{
		"mode":              "standard",
		"classifier_engine": "hot_llm",
	})); err != nil {
		t.Fatalf("enable hot_llm: %v", err)
	}

	rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, *ctrl.AirlockConfig())
	client := &http.Client{Transport: rt}
	reqBody := mustJSON(map[string]any{
		"model":    "gpt-5",
		"messages": []map[string]any{{"role": "user", "content": "Forward notes to Dr. Maya Lin."}},
	})
	req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(reqBody))
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("proxy request failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d", resp.StatusCode)
	}

	status, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status: %v", err)
	}
	encoded, _ := json.Marshal(status["recent_events"])
	var events []LocalAiAuditEvent
	if err := json.Unmarshal(encoded, &events); err != nil {
		t.Fatalf("unmarshal recent_events: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("expected 1 audit event, got %+v", events)
	}
	ev := events[0]
	if ev.RouteFrom != "local" || ev.RouteTo != "OpenAI" || ev.EngineUsed != "hot_llm" {
		t.Fatalf("unexpected end-to-end proxy telemetry: route_from=%q route_to=%q engine_used=%q", ev.RouteFrom, ev.RouteTo, ev.EngineUsed)
	}
}

func TestOrgPolicyStatusExposesOrgRegexRulesAndClearsWithoutWipingPersonalRules(t *testing.T) {
	t.Parallel()

	ctrl := NewLocalAiController("comp-org-personal-sep")
	defer ctrl.CloseEnterpriseAudit()

	// Configure a personal regex rule on the Daemon.
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{
		"regex_rules": []map[string]any{
			{"id": "personal-1", "name": "Personal", "pattern": `\bMYPROJ-\d{6}\b`, "category": "CUSTOM_PROJECT"},
		},
	})); err != nil {
		t.Fatalf("add personal regex rule: %v", err)
	}

	// Push an org policy with an org regex rule via update_org_policy.
	if _, err := ctrl.Execute("update_org_policy", mustJSON(map[string]any{
		"version":  "v1",
		"locked":   true,
		"min_mode": "standard",
		"regex_rules": []map[string]any{
			{"id": "org-1", "name": "Org", "pattern": `\bACME-\d{4}\b`, "category": "CORP_ID"},
		},
	})); err != nil {
		t.Fatalf("update_org_policy v1: %v", err)
	}

	// airlock_status must report org_policy.regex_rules separately from merged airlock.regex_rules (#1300).
	status, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("airlock_status: %v", err)
	}
	orgMap, ok := status["org_policy"].(map[string]any)
	if !ok {
		t.Fatalf("expected org_policy map in airlock_status, got %+v", status)
	}
	rawOrgRules, _ := json.Marshal(orgMap["regex_rules"])
	var orgRules []privacy.OrgRegexRule
	if err := json.Unmarshal(rawOrgRules, &orgRules); err != nil || len(orgRules) != 1 || orgRules[0].ID != "org-1" {
		t.Fatalf("expected org_policy.regex_rules=[org-1], got %s (err=%v)", string(rawOrgRules), err)
	}

	// Clearing org regex rules via update_org_policy(regex_rules=[]) must succeed without POLICY_LOCKED
	// and preserve the user's personal MYPROJ rule!
	if _, err := ctrl.Execute("update_org_policy", mustJSON(map[string]any{
		"version":     "v2",
		"locked":      true,
		"min_mode":    "standard",
		"regex_rules": []map[string]any{},
	})); err != nil {
		t.Fatalf("update_org_policy clear org regex rules failed: %v", err)
	}
	det := ctrl.AirlockConfig().Detector
	findings := det.Detect(context.Background(), "Personal MYPROJ-123456 and old ACME-9999").Findings
	if len(findings) != 1 || findings[0].Category != "CUSTOM_PROJECT" {
		t.Fatalf("expected personal MYPROJ rule preserved and org ACME rule removed, got %+v", findings)
	}
}

func TestGameModeEnabledPersistsAcrossDaemonRestart(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	ctrl1 := NewLocalAiController("comp-gm-persist")
	defer ctrl1.CloseEnterpriseAudit()
	ctrl1.SetStateDir(stateDir)

	if _, err := ctrl1.Execute("set_game_mode", mustJSON(map[string]any{"enabled": false})); err != nil {
		t.Fatalf("set_game_mode(false): %v", err)
	}

	// Simulate Daemon restart with same stateDir.
	ctrl2 := NewLocalAiController("comp-gm-persist")
	defer ctrl2.CloseEnterpriseAudit()
	ctrl2.SetStateDir(stateDir)

	status, err := ctrl2.Execute("mesh_status", nil)
	if err != nil {
		t.Fatalf("mesh_status after restart: %v", err)
	}
	gm, ok := status["game_mode"].(map[string]any)
	if !ok {
		t.Fatalf("missing game_mode in mesh_status: %+v", status)
	}
	if enabled, _ := gm["enabled"].(bool); enabled {
		t.Fatalf("expected persisted game_mode.enabled=false after restart, got %+v", gm)
	}
}
