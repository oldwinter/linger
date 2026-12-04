package typedcard

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestNormalizeExternalAccessRequest(t *testing.T) {
	payload, view, err := normalizeExternalAccessRequest(ExternalAccessRequestDecision{
		AgentActorID:        "actor_agent_1",
		AgentDisplayName:    "Release\nBot",
		Provider:            "SLACK",
		WorkspaceID:         "T12345",
		WorkspaceName:       "Acme\tCorp",
		ExternalUserID:      "U99999",
		ExternalDisplayName: "Alice\r\nSmith",
		ChannelID:           "C11111",
		ThreadID:            "1750000000.000100",
		ExternalURL:         "https://acme.slack.com/archives/C11111/p1750000000000100",
		MessagePreview:      strings.Repeat("x", 600),
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if payload.Provider != "slack" || payload.DisplayName != "Alice Smith" {
		t.Fatalf("unexpected payload: %+v", payload)
	}
	if view.AgentDisplayName != "Release Bot" || view.WorkspaceName != "Acme Corp" {
		t.Fatalf("expected sanitized single-line labels, got %+v", view)
	}
	if len([]rune(view.MessagePreview)) != maxExternalPreviewRunes {
		t.Fatalf("expected preview truncated to %d runes, got %d", maxExternalPreviewRunes, len([]rune(view.MessagePreview)))
	}
	if !strings.Contains(view.Prompt, "Alice Smith") || !strings.Contains(view.Prompt, "Slack") {
		t.Fatalf("unexpected default prompt: %q", view.Prompt)
	}

	// Reject javascript: external URLs.
	_, unsafeView, err := normalizeExternalAccessRequest(ExternalAccessRequestDecision{
		AgentActorID:   "actor_agent_1",
		Provider:       "github",
		WorkspaceID:    "octo/repo",
		ExternalUserID: "alice",
		ExternalURL:    "javascript:alert(1)",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if unsafeView.ExternalURL != "" {
		t.Fatalf("expected unsafe URL stripped, got %q", unsafeView.ExternalURL)
	}

	// Reject unsupported provider.
	if _, _, err := normalizeExternalAccessRequest(ExternalAccessRequestDecision{
		AgentActorID:   "actor_agent_1",
		Provider:       "discord",
		WorkspaceID:    "G1",
		ExternalUserID: "U1",
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for unsupported provider, got %v", err)
	}
}

func TestNormalizeDecisionAnswerExternalAccessRequest(t *testing.T) {
	ans, status, err := normalizeDecisionAnswer(DecisionKindExternalAccessRequest, nil, DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	})
	if err != nil || status != "succeeded" || ans.Decision != "approve" {
		t.Fatalf("unexpected approve result: ans=%+v status=%q err=%v", ans, status, err)
	}

	ans, status, err = normalizeDecisionAnswer(DecisionKindExternalAccessRequest, nil, DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "deny",
		Comment:         "Not a team member",
	})
	if err != nil || status != "denied" || ans.Comment != "Not a team member" {
		t.Fatalf("unexpected deny result: ans=%+v status=%q err=%v", ans, status, err)
	}

	if _, _, err := normalizeDecisionAnswer(DecisionKindExternalAccessRequest, nil, DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
		Comment:         "unexpected comment",
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid when approve carries comment, got %v", err)
	}

	if _, _, err := normalizeDecisionAnswer(DecisionKindExternalAccessRequest, nil, DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "submit",
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for submit decision, got %v", err)
	}
}

func TestEncodeDecisionCardExternalAccessRequest(t *testing.T) {
	viewJSON, _ := json.Marshal(ExternalAccessRequestView{
		Prompt:              "Allow Alice to ask CodeBot from GitHub?",
		AgentActorID:        "actor_agent_1",
		AgentDisplayName:    "CodeBot",
		Provider:            "github",
		WorkspaceID:         "octo/repo",
		ExternalUserID:      "alice",
		ExternalDisplayName: "Alice",
	})
	raw, err := encodeDecisionCard(
		store.MessageCard{CardType: "personal_notice", Intent: "decision_requested", Version: 1},
		store.Actor{ID: "actor_sponsor", Kind: "human", DisplayName: "Owner"},
		store.Actor{ID: "actor_agent_1", Kind: "agent", DisplayName: "CodeBot"},
		nil,
		decisionRecord{
			ID:     "decision_1",
			Kind:   DecisionKindExternalAccessRequest,
			Status: "pending",
			View:   viewJSON,
		},
	)
	if err != nil {
		t.Fatalf("encodeDecisionCard failed: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["kind"] != DecisionKindExternalAccessRequest {
		t.Fatalf("unexpected kind: %v", decoded["kind"])
	}
	if decoded["title"] != "Allow Alice to ask CodeBot from GitHub?" {
		t.Fatalf("unexpected title: %v", decoded["title"])
	}
	ext, ok := decoded["external_access_request"].(map[string]any)
	if !ok || ext["provider"] != "github" || ext["external_user_id"] != "alice" {
		t.Fatalf("unexpected external_access_request view: %+v", decoded["external_access_request"])
	}
}
