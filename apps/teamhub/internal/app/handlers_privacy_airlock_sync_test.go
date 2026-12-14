package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
)

func TestPrivacyRegexRulesDifferCanonicalNormalization(t *testing.T) {
	t.Parallel()

	want := []policy.RegexRule{
		{
			ID:          " wafer-lot ",
			Name:        " Wafer Lot ",
			Pattern:     `WAFER-[0-9]{4}`,
			Category:    "internal_project",
			Replacement: "[REDACTED:INTERNAL_PROJECT]",
		},
		{
			ID:       "contract-id",
			Name:     "Contract ID",
			Pattern:  `HT-\d{4}-\d{6}`,
			Category: "CONTRACT_ID",
		},
		{
			ID:       "ignored-disabled",
			Pattern:  `DISABLED-\d+`,
			Category: "CUSTOM_TERM",
			Disabled: true,
		},
	}

	gotSame := []policy.RegexRule{
		{
			ID:       "contract-id",
			Name:     "Contract ID",
			Pattern:  `HT-\d{4}-\d{6}`,
			Category: "contract_id",
		},
		{
			ID:          "wafer-lot",
			Name:        "Wafer Lot",
			Pattern:     `WAFER-[0-9]{4}`,
			Category:    "INTERNAL_PROJECT",
			Replacement: "",
		},
	}

	if privacyRegexRulesDiffer(want, gotSame) {
		t.Fatalf("expected canonically equivalent regex rule sets not to differ")
	}
	if privacyRegexRulesDiffer(nil, []policy.RegexRule{}) {
		t.Fatalf("expected nil and empty regex rule lists not to differ")
	}

	gotModifiedPattern := append([]policy.RegexRule(nil), gotSame...)
	gotModifiedPattern[0].Pattern = `HT-\d{4}-\d{5}`
	if !privacyRegexRulesDiffer(want, gotModifiedPattern) {
		t.Fatalf("expected modified regex pattern to be detected as differing")
	}
	if !privacyRegexRulesDiffer(want, gotSame[:1]) {
		t.Fatalf("expected missing regex rule to be detected as differing")
	}
	if !privacyRegexRulesDiffer(nil, gotSame[:1]) {
		t.Fatalf("expected stale live regex rule to differ from empty org rules")
	}
}

func TestReconcileEnterpriseDaemonAirlockConfigRegexRulesNoPollingStorm(t *testing.T) {
	h := newEnterpriseTestHarness(t, true, false)
	h.seedUser("owner", "owner@acme.local", ent.RoleOwner)
	h.seedUser("member", "member@acme.local", ent.RoleMember)

	var (
		mu             sync.Mutex
		actions        []string
		updatePayloads []map[string]any
		livePolicy     = map[string]any{
			"mode":                       "strict",
			"block_categories":           []string{"PRIVATE_KEY", "SECRET"},
			"max_high_risk_before_block": 0,
			"local_classifier_enabled":   false,
			"classifier_engine":          "l1_only",
		}
		liveGlossary   = []any{}
		liveRegexRules = []any{}
	)

	mockNodeServices := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		defer mu.Unlock()
		actions = append(actions, body.Action)
		switch body.Action {
		case "airlock_status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"policy":      livePolicy,
					"glossary":    liveGlossary,
					"regex_rules": liveRegexRules,
				},
			})
		case "update_policy":
			updatePayloads = append(updatePayloads, body.Payload)
			if mode, ok := body.Payload["mode"].(string); ok {
				livePolicy["mode"] = mode
			}
			if cats, ok := body.Payload["block_categories"]; ok {
				livePolicy["block_categories"] = cats
			}
			if rules, ok := body.Payload["regex_rules"].([]any); ok {
				liveRegexRules = rules
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"result": livePolicy})
		case "update_glossary":
			if entries, ok := body.Payload["entries"].([]any); ok {
				liveGlossary = entries
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{"entries": liveGlossary}})
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer mockNodeServices.Close()

	h.app.cfg.NodeServicesURL = mockNodeServices.URL
	h.app.cfg.NodeServicesInternalToken = "test-internal-token"

	memberActorID := h.actorIDs["member"]
	now := time.Now().UTC()
	origLookup := lookupLocalAiComputer
	lookupLocalAiComputer = func(_ context.Context, _ *App, _ string) (agentruntimestate.LocalComputer, error) {
		return agentruntimestate.LocalComputer{
			ComputerID: "comp_regex_poll",
			Status:     "online",
			LastSeenAt: &now,
			Owner: agentruntimestate.LocalComputerOwner{
				TenantID:     h.tenantID,
				OwnerActorID: memberActorID,
			},
		}, nil
	}
	t.Cleanup(func() { lookupLocalAiComputer = origLookup })

	saveOrgRegexPolicy := func(rules []map[string]any) {
		t.Helper()
		rec := h.do("owner", http.MethodPut, "/v0/tenants/"+h.tenantID+"/enterprise/security-policy", map[string]any{
			"airgap_zero_egress":           false,
			"block_public_cloud_models":    false,
			"allowed_model_providers":      []string{"local", "cloud"},
			"allowed_egress_cidrs":         []string{},
			"allow_external_mcp":           true,
			"allowed_mcp_servers":          []string{},
			"allow_web_search":             true,
			"allow_mobile_relay":           true,
			"allow_skill_external_install": true,
			"require_sso_login":            false,
			"max_session_ttl_hours":        12,
			"audit_retention_days":         365,
			"dlp_redact_secrets":           true,
			"locked_fields":                []string{"privacy_mode"},
			"custom_rules": map[string]any{
				"privacy_airlock_locked":            true,
				"privacy_min_mode":                  "strict",
				"privacy_required_block_categories": []string{"PRIVATE_KEY", "SECRET"},
				"privacy_org_regex_rules":           rules,
			},
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("save org policy: status=%d body=%s", rec.Code, rec.Body.String())
		}
	}

	// Align stored personal config so ONLY regex_rules initially differ from live Daemon state.
	cfg, err := h.app.localAiLabService().GetPrivacyRouterConfig(context.Background(), h.tenantID, "comp_regex_poll")
	if err != nil {
		t.Fatalf("GetPrivacyRouterConfig: %v", err)
	}
	cfg.Policy = localailab.PrivacyPolicyState{
		Mode:                   "strict",
		BlockCategories:        []string{"PRIVATE_KEY", "SECRET"},
		MaxHighRiskBeforeBlock: 0,
		LocalClassifierEnabled: false,
		ClassifierEngine:       "l1_only",
	}
	if _, err := h.app.localAiLabService().SavePrivacyRouterConfig(context.Background(), cfg); err != nil {
		t.Fatalf("SavePrivacyRouterConfig: %v", err)
	}

	saveOrgRegexPolicy([]map[string]any{
		{"id": "wafer-lot", "name": "Wafer Lot", "pattern": `WAFER-[0-9]{4}`, "category": "INTERNAL_PROJECT"},
	})

	pollOverview := func() []string {
		t.Helper()
		mu.Lock()
		actions = nil
		mu.Unlock()
		rec := h.do("member", http.MethodGet, "/v0/tenants/"+h.tenantID+"/local-computers/comp_regex_poll/privacy-router", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET privacy-router status=%d body=%s", rec.Code, rec.Body.String())
		}
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), actions...)
	}

	// Poll 1: Daemon lacks org regex_rules -> must push update_policy exactly once.
	firstActions := pollOverview()
	if len(firstActions) != 2 || firstActions[0] != "airlock_status" || firstActions[1] != "update_policy" {
		t.Fatalf("poll 1 expected [airlock_status update_policy], got %v", firstActions)
	}
	mu.Lock()
	firstRules, _ := updatePayloads[0]["regex_rules"].([]any)
	mu.Unlock()
	if len(firstRules) != 1 {
		t.Fatalf("expected 1 regex_rule synced on poll 1, got %+v", updatePayloads[0])
	}

	// Polls 2 & 3: Daemon now matches -> 0 update_policy RPCs (no polling storm!).
	for poll := 2; poll <= 3; poll++ {
		got := pollOverview()
		if len(got) != 1 || got[0] != "airlock_status" {
			t.Fatalf("poll %d expected only [airlock_status] with 0 update_policy RPCs, got %v", poll, got)
		}
	}

	// Admin adds a second regex rule -> next poll syncs once, subsequent poll sends 0 writes.
	saveOrgRegexPolicy([]map[string]any{
		{"id": "wafer-lot", "name": "Wafer Lot", "pattern": `WAFER-[0-9]{4}`, "category": "INTERNAL_PROJECT"},
		{"id": "contract-id", "name": "Contract", "pattern": `HT-\d{4}-\d{6}`, "category": "CONTRACT_ID"},
	})
	addActions := pollOverview()
	if len(addActions) != 2 || addActions[1] != "update_policy" {
		t.Fatalf("poll after rule add expected [airlock_status update_policy], got %v", addActions)
	}
	if steady := pollOverview(); len(steady) != 1 || steady[0] != "airlock_status" {
		t.Fatalf("steady poll after rule add expected 0 writes, got %v", steady)
	}

	// Admin removes all org regex rules -> next poll sends explicit empty regex_rules once, then 0 writes.
	saveOrgRegexPolicy([]map[string]any{})
	clearActions := pollOverview()
	if len(clearActions) != 2 || clearActions[1] != "update_policy" {
		t.Fatalf("poll after clearing rules expected [airlock_status update_policy], got %v", clearActions)
	}
	mu.Lock()
	lastPayload := updatePayloads[len(updatePayloads)-1]
	rawEmpty, hasRegexKey := lastPayload["regex_rules"]
	mu.Unlock()
	emptySlice, ok := rawEmpty.([]any)
	if !hasRegexKey || !ok || len(emptySlice) != 0 {
		t.Fatalf("expected explicit empty regex_rules array when clearing stale rules, got %+v", lastPayload)
	}
	if afterClear := pollOverview(); len(afterClear) != 1 || afterClear[0] != "airlock_status" {
		t.Fatalf("steady poll after clearing rules expected 0 writes, got %v", afterClear)
	}
}
