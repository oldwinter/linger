package api_test

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestCliActionRiskFlagsUnmarshalDualFormats(t *testing.T) {
	t.Run("canonical_string_array", func(t *testing.T) {
		var flags api.CliActionRiskFlags
		if err := json.Unmarshal([]byte(`["security_downgrade", "irreversible", "future_flag"]`), &flags); err != nil {
			t.Fatalf("unmarshal array: %v", err)
		}
		if !flags.SecurityDowngrade || !flags.Irreversible || !flags.HasAny() {
			t.Fatalf("expected both known flags true, got %+v", flags)
		}
		if len(flags.Extra) != 1 || flags.Extra[0] != "future_flag" {
			t.Fatalf("expected extra future_flag, got %+v", flags.Extra)
		}
		encoded, err := json.Marshal(flags)
		if err != nil {
			t.Fatalf("marshal flags: %v", err)
		}
		if string(encoded) != `["security_downgrade","irreversible","future_flag"]` {
			t.Fatalf("expected canonical string array marshal, got %s", string(encoded))
		}
	})

	t.Run("defensive_boolean_object", func(t *testing.T) {
		var flags api.CliActionRiskFlags
		if err := json.Unmarshal([]byte(`{"security_downgrade":true,"irreversible":false,"custom_risk":true}`), &flags); err != nil {
			t.Fatalf("unmarshal object: %v", err)
		}
		if !flags.SecurityDowngrade || flags.Irreversible {
			t.Fatalf("unexpected flags from object: %+v", flags)
		}
		if len(flags.Extra) != 1 || flags.Extra[0] != "custom_risk" {
			t.Fatalf("expected extra custom_risk, got %+v", flags.Extra)
		}
	})

	t.Run("null_and_empty_and_unknown_scalar", func(t *testing.T) {
		for _, raw := range []string{`null`, `[]`, `{}`, `123`} {
			var flags api.CliActionRiskFlags
			if err := json.Unmarshal([]byte(raw), &flags); err != nil {
				t.Fatalf("unmarshal %s: %v", raw, err)
			}
			if flags.HasAny() {
				t.Fatalf("expected empty flags for %s, got %+v", raw, flags)
			}
		}
	})
}

func TestDecisionRequestedMessageCardCliActionDecode(t *testing.T) {
	exp := time.Date(2026, 12, 8, 22, 10, 0, 0, time.UTC)
	raw := `{
		"card_type": "decision_requested",
		"decision_id": "dec_cli_1",
		"kind": "cli_action_confirmation",
		"status": "pending",
		"title": "Server fallback title",
		"intent": "cli_action_confirmation",
		"version": 3,
		"expires_at": "` + exp.Format(time.RFC3339) + `",
		"requester": {"id": "ag_1", "kind": "agent", "display_name": "Privacy Bot"},
		"decision_owner": {"id": "hu_1", "kind": "human", "display_name": "Alex"},
		"cli_action_confirmation": {
			"action_code": "privacy.policy.downgrade",
			"domain": "privacy",
			"risk_level": "critical",
			"target_summary": "Mac Studio Privacy Airlock",
			"command_preview": "teamhub privacy policy set --mode off",
			"risk_flags": ["security_downgrade"],
			"frozen_diff": [
				{"field": "privacy_mode", "before": "strict", "after": "off"}
			],
			"agent_rationale": "User asked to test cloud passthrough.",
			"action_digest": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
			"can_remember": false
		}
	}`
	var card api.DecisionRequestedMessageCard
	if err := json.Unmarshal([]byte(raw), &card); err != nil {
		t.Fatalf("unmarshal card: %v", err)
	}
	if card.Kind != "cli_action_confirmation" || card.DecisionID != "dec_cli_1" {
		t.Fatalf("unexpected card header: %+v", card)
	}
	if card.ExpiresAt == nil || !card.ExpiresAt.Equal(exp) {
		t.Fatalf("unexpected expires_at: %v", card.ExpiresAt)
	}
	var view api.CliActionConfirmationDecisionView
	if err := json.Unmarshal(card.CliActionConfirmation, &view); err != nil {
		t.Fatalf("unmarshal cli_action_confirmation view: %v", err)
	}
	if view.ActionCode != "privacy.policy.downgrade" || view.RiskLevel != "critical" || !view.RiskFlags.SecurityDowngrade {
		t.Fatalf("unexpected view: %+v", view)
	}
	if view.CommandPreview != "teamhub privacy policy set --mode off" || len(view.FrozenDiff) != 1 {
		t.Fatalf("unexpected preview/diff: %+v", view)
	}
}
