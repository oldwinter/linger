package typedcard

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestCloudEscalationPrivacyDraftAndAnswerNormalization(t *testing.T) {
	t.Parallel()

	valid := CloudEscalationPrivacyDecision{
		Request: CloudEscalationPrivacyRequest{
			EscalationID:   "esc-abc123",
			ComputerID:     "comp-macbook",
			SponsorActorID: "actor-owner",
			TargetRuntime:  "claude",
			TargetModel:    "claude-sonnet-4-5",
		},
		View: CloudEscalationPrivacyView{
			EscalationID:          "esc-abc123",
			ComputerID:            "comp-macbook",
			RouteFrom:             "local",
			RouteTo:               "claude",
			TargetModel:           "claude-sonnet-4-5",
			Reason:                "deep_coding",
			ChannelKind:           "protected",
			WorkspaceRiskWarning:  false,
			EngineUsed:            "dedicated_ner",
			BlockReason:           "blocked_category:PRIVATE_KEY",
			SanitizedBriefPreview: "Debug TLS with {{PRIVATE_KEY_1}} on {{COMPANY_1}}.",
			TotalMasked:           2,
			EntityCounts:          map[string]int{"PRIVATE_KEY": 1, "COMPANY": 1},
			Items: []CloudEscalationPrivacyFindingItem{
				{
					Index:           0,
					Category:        "PRIVATE_KEY",
					Label:           "PEM_PRIVATE_KEY",
					Placeholder:     "{{PRIVATE_KEY_1}}",
					Risk:            "critical",
					Source:          "deterministic",
					RedactedPreview: "[private key]",
					MaskedByDefault: true,
					SnippetIndex:    -1,
				},
				{
					Index:           1,
					Category:        "COMPANY",
					Label:           "NER_COMPANY",
					Placeholder:     "{{COMPANY_1}}",
					Risk:            "medium",
					Source:          "dedicated_ner",
					RedactedPreview: "No****gs",
					MaskedByDefault: true,
					SnippetIndex:    -1,
				},
			},
			CanRemember: false,
		},
	}

	draft, err := (DecisionCommand{
		DeciderActorID:         "actor-owner",
		CloudEscalationPrivacy: &valid,
	}).draft()
	if err != nil {
		t.Fatalf("valid draft failed: %v", err)
	}
	if draft.kind != DecisionKindCloudEscalationPrivacy || draft.lifetime != cloudEscalationPrivacyTTL {
		t.Fatalf("unexpected draft: %+v", draft)
	}

	// Reject can_remember=true and bad channel_kind.
	badRemember := valid
	badRemember.View.CanRemember = true
	if _, err := (DecisionCommand{CloudEscalationPrivacy: &badRemember}).draft(); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected can_remember=true to fail, got %v", err)
	}
	badChannel := valid
	badChannel.View.ChannelKind = "unknown"
	if _, err := (DecisionCommand{CloudEscalationPrivacy: &badChannel}).draft(); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected bad channel_kind to fail, got %v", err)
	}

	viewJSON, _ := json.Marshal(valid.View)

	// Approve with mask_and_escalate and unchecking item 1.
	ans, status, err := normalizeDecisionAnswer(DecisionKindCloudEscalationPrivacy, viewJSON, DecisionAnswerCommand{
		Decision: "approve",
		Answers: map[string]any{
			"choice":           "mask_and_escalate",
			"unmasked_indices": []string{"1"},
		},
	})
	if err != nil || status != "answered" || ans.Answers["choice"] != "mask_and_escalate" {
		t.Fatalf("approve normalize = (%+v, %q, %v)", ans, status, err)
	}

	// Deny falls back to local.
	denyAns, denyStatus, err := normalizeDecisionAnswer(DecisionKindCloudEscalationPrivacy, viewJSON, DecisionAnswerCommand{
		Decision: "deny",
	})
	if err != nil || denyStatus != "denied" || denyAns.Answers["choice"] != "fallback_local" {
		t.Fatalf("deny normalize = (%+v, %q, %v)", denyAns, denyStatus, err)
	}

	// Reject out-of-range unmasked index and unknown choice.
	if _, _, err := normalizeDecisionAnswer(DecisionKindCloudEscalationPrivacy, viewJSON, DecisionAnswerCommand{
		Decision: "approve",
		Answers:  map[string]any{"unmasked_indices": []string{"9"}},
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected out-of-range index to fail, got %v", err)
	}
	if _, _, err := normalizeDecisionAnswer(DecisionKindCloudEscalationPrivacy, viewJSON, DecisionAnswerCommand{
		Decision: "approve",
		Answers:  map[string]any{"choice": "bypass_everything"},
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected unknown choice to fail, got %v", err)
	}

	// Encode card projection cleanly.
	rawCard, err := encodeDecisionCard(
		store.MessageCard{CardType: "personal_notice", Intent: "decision_requested", Version: 1},
		store.Actor{ID: "actor-owner", Kind: "human", DisplayName: "Owner"},
		store.Actor{ID: "actor-agent", Kind: "agent", DisplayName: "Local Bot"},
		nil,
		decisionRecord{
			ID:     "dec-esc-1",
			Kind:   DecisionKindCloudEscalationPrivacy,
			Status: "pending",
			View:   viewJSON,
		},
	)
	if err != nil {
		t.Fatalf("encodeDecisionCard: %v", err)
	}
	if !strings.Contains(string(rawCard), `"cloud_escalation_privacy"`) || !strings.Contains(string(rawCard), `"esc-abc123"`) {
		t.Fatalf("unexpected encoded card: %s", string(rawCard))
	}
}
