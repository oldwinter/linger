package app

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func TestPrivacyGlossaryOverwriteDowngradeRequiresTierCAndExecutesOnApproval(t *testing.T) {
	t.Parallel()

	app, cards := newW1ATestApp(t, &fakeW1AComputers{}, nil)

	// 1. Seed a high-protection glossary term (CONTRACT, case-insensitive, substring match).
	addRec := invokeAgentJSON(app.addAgentPrivacyGlossaryTerm, http.MethodPost, "/api/agent/v1/privacy/glossary/add", map[string]any{
		"term":           "ProjectApollo",
		"category":       "CONTRACT",
		"case_sensitive": false,
		"whole_word":     false,
	})
	if addRec.Code != http.StatusOK || len(*cards) != 0 {
		t.Fatalf("seed add status=%d cards=%d body=%s", addRec.Code, len(*cards), addRec.Body.String())
	}

	// 2. Weakening an existing term (category downgrade + narrower match scope) must open a Tier C confirmation card.
	downgradeCases := []struct {
		name string
		body map[string]any
	}{
		{
			name: "combined category and scope downgrade",
			body: map[string]any{
				"term":           "ProjectApollo",
				"category":       "CUSTOM_TERM",
				"case_sensitive": true,
				"whole_word":     true,
			},
		},
		{
			name: "case_sensitive false to true only",
			body: map[string]any{
				"term":           "ProjectApollo",
				"category":       "CONTRACT",
				"case_sensitive": true,
				"whole_word":     false,
			},
		},
		{
			name: "whole_word false to true only",
			body: map[string]any{
				"term":           "ProjectApollo",
				"category":       "CONTRACT",
				"case_sensitive": false,
				"whole_word":     true,
			},
		},
		{
			name: "category rank downgrade only",
			body: map[string]any{
				"term":           "ProjectApollo",
				"category":       "COMPANY",
				"case_sensitive": false,
				"whole_word":     false,
			},
		},
	}

	var firstDowngradeReq []byte
	for i, tc := range downgradeCases {
		beforeCards := len(*cards)
		rec := invokeAgentJSON(app.addAgentPrivacyGlossaryTerm, http.MethodPost, "/api/agent/v1/privacy/glossary/add", tc.body)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: status=%d body=%s", tc.name, rec.Code, rec.Body.String())
		}
		var receipt CliPendingConfirmationResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &receipt); err != nil {
			t.Fatalf("%s: decode receipt: %v", tc.name, err)
		}
		if receipt.Status != "pending_confirmation" || receipt.ActionCode != cliActionCodePrivacyGlossaryMutate {
			t.Fatalf("%s: expected pending_confirmation/%s, got %+v", tc.name, cliActionCodePrivacyGlossaryMutate, receipt)
		}
		if len(*cards) != beforeCards+1 {
			t.Fatalf("%s: expected confirmation card created, got %d -> %d", tc.name, beforeCards, len(*cards))
		}
		card := (*cards)[len(*cards)-1].CliActionConfirmation
		if i == 0 {
			firstDowngradeReq, _ = json.Marshal(card.Request)
		}
		cardJSON, _ := json.Marshal(card.View)
		if strings.Contains(string(cardJSON), "ProjectApollo") {
			t.Fatalf("%s: confirmation card view leaked raw glossary term: %s", tc.name, string(cardJSON))
		}
		if strings.Contains(rec.Body.String(), "ProjectApollo") {
			t.Fatalf("%s: response leaked raw glossary term: %s", tc.name, rec.Body.String())
		}

		// Stored glossary must remain unchanged while awaiting approval.
		cfg, err := app.localAiLabService().GetPrivacyRouterConfig(context.Background(), "tenant_1", "lc_test_1")
		if err != nil {
			t.Fatalf("%s: get config: %v", tc.name, err)
		}
		if len(cfg.Glossary) != 1 || cfg.Glossary[0].Category != "CONTRACT" || cfg.Glossary[0].CaseSensitive || cfg.Glossary[0].WholeWord {
			t.Fatalf("%s: glossary mutated without approval: %+v", tc.name, cfg.Glossary)
		}
	}

	// 3. Approving the Tier C downgrade card applies the change cleanly and TOCTOU blocks replay.
	reqBytes := firstDowngradeReq
	res, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_glossary_downgrade_1",
		TenantID:           "tenant_1",
		RoomID:             "room_1",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            reqBytes,
	})
	if err != nil || res.Status != "succeeded" {
		t.Fatalf("approve glossary downgrade status=%q outcome=%q err=%v", res.Status, res.Outcome, err)
	}
	cfg, err := app.localAiLabService().GetPrivacyRouterConfig(context.Background(), "tenant_1", "lc_test_1")
	if err != nil {
		t.Fatalf("get config after approval: %v", err)
	}
	if len(cfg.Glossary) != 1 || cfg.Glossary[0].Category != "CUSTOM_TERM" || !cfg.Glossary[0].CaseSensitive || !cfg.Glossary[0].WholeWord {
		t.Fatalf("unexpected glossary after approved downgrade: %+v", cfg.Glossary)
	}

	// Stale replay must fail TOCTOU check.
	staleRes, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_glossary_downgrade_stale",
		TenantID:           "tenant_1",
		RoomID:             "room_1",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            reqBytes,
	})
	if err != nil || staleRes.Status != "failed" || !strings.Contains(staleRes.Outcome, "state_conflict") {
		t.Fatalf("expected TOCTOU state_conflict on replay, got status=%q outcome=%q err=%v", staleRes.Status, staleRes.Outcome, err)
	}

	// 4. Strengthening an existing term (CUSTOM_TERM -> CONTRACT, CaseSensitive true -> false, WholeWord true -> false) applies immediately without a card.
	cardsBeforeStrengthen := len(*cards)
	strengthenRec := invokeAgentJSON(app.addAgentPrivacyGlossaryTerm, http.MethodPost, "/api/agent/v1/privacy/glossary/add", map[string]any{
		"term":           "ProjectApollo",
		"category":       "CONTRACT",
		"case_sensitive": false,
		"whole_word":     false,
	})
	if strengthenRec.Code != http.StatusOK || len(*cards) != cardsBeforeStrengthen {
		t.Fatalf("strengthening glossary term should apply without card: status=%d cards=%d->%d body=%s",
			strengthenRec.Code, cardsBeforeStrengthen, len(*cards), strengthenRec.Body.String())
	}
	var addResp teamhubagentapi.AgentPrivacyGlossaryAddResponse
	if err := json.Unmarshal(strengthenRec.Body.Bytes(), &addResp); err != nil || !addResp.Added {
		t.Fatalf("expected applied glossary add response, got %s (err=%v)", strengthenRec.Body.String(), err)
	}
}

func TestPrivacyPolicyMaxHighRiskBeforeBlockSemantics(t *testing.T) {
	t.Parallel()

	// Unit matrix covering 0 (+infinity) vs positive finite thresholds.
	base := localailab.PrivacyPolicyState{
		Mode:                   "standard",
		BlockCategories:        []string{"PRIVATE_KEY", "CONTRACT", "SOURCE_CODE"},
		MaxHighRiskBeforeBlock: 0,
		LocalClassifierEnabled: true,
	}
	if isPrivacyPolicyDowngrade(base, withMaxHighRisk(base, 3)) {
		t.Fatalf("0 -> 3 tightens protection and must NOT be classified as a downgrade")
	}
	if isPrivacyPolicyDowngrade(withMaxHighRisk(base, 5), withMaxHighRisk(base, 3)) {
		t.Fatalf("5 -> 3 tightens protection and must NOT be classified as a downgrade")
	}
	if !isPrivacyPolicyDowngrade(withMaxHighRisk(base, 3), withMaxHighRisk(base, 0)) {
		t.Fatalf("3 -> 0 disables threshold and MUST be classified as a downgrade")
	}
	if !isPrivacyPolicyDowngrade(withMaxHighRisk(base, 3), withMaxHighRisk(base, 5)) {
		t.Fatalf("3 -> 5 relaxes threshold and MUST be classified as a downgrade")
	}

	// End-to-end handler check: tightening 0 -> 3 applies immediately; relaxing 3 -> 5 or 3 -> 0 opens Tier C card.
	app, cards := newW1ATestApp(t, &fakeW1AComputers{}, nil)

	tightRec := invokeAgentJSON(app.setAgentPrivacyPolicy, http.MethodPost, "/api/agent/v1/privacy/policy", map[string]any{
		"mode":                       "standard",
		"max_high_risk_before_block": 3,
	})
	if tightRec.Code != http.StatusOK || len(*cards) != 0 {
		t.Fatalf("0 -> 3 should apply immediately without card: status=%d cards=%d body=%s", tightRec.Code, len(*cards), tightRec.Body.String())
	}
	var applied teamhubagentapi.AgentPrivacyPolicyAppliedResponse
	if err := json.Unmarshal(tightRec.Body.Bytes(), &applied); err != nil || !applied.Applied || applied.Policy.MaxHighRiskBeforeBlock != 3 {
		t.Fatalf("unexpected applied policy response: %s (err=%v)", tightRec.Body.String(), err)
	}

	relaxRec := invokeAgentJSON(app.setAgentPrivacyPolicy, http.MethodPost, "/api/agent/v1/privacy/policy", map[string]any{
		"max_high_risk_before_block": 5,
	})
	if relaxRec.Code != http.StatusOK || len(*cards) != 1 {
		t.Fatalf("3 -> 5 must open Tier C confirmation card: status=%d cards=%d body=%s", relaxRec.Code, len(*cards), relaxRec.Body.String())
	}
	var receipt CliPendingConfirmationResponse
	if err := json.Unmarshal(relaxRec.Body.Bytes(), &receipt); err != nil || receipt.ActionCode != cliActionCodePrivacyPolicyDowngrade {
		t.Fatalf("expected privacy.policy.downgrade receipt, got %s (err=%v)", relaxRec.Body.String(), err)
	}

	disableRec := invokeAgentJSON(app.setAgentPrivacyPolicy, http.MethodPost, "/api/agent/v1/privacy/policy", map[string]any{
		"max_high_risk_before_block": 0,
	})
	if disableRec.Code != http.StatusOK || len(*cards) != 2 {
		t.Fatalf("3 -> 0 must open Tier C confirmation card: status=%d cards=%d body=%s", disableRec.Code, len(*cards), disableRec.Body.String())
	}
}

func withMaxHighRisk(p localailab.PrivacyPolicyState, n int) localailab.PrivacyPolicyState {
	p.MaxHighRiskBeforeBlock = n
	return p
}
