package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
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

type recordingExternalAccessGrantStore struct {
	ops          []string
	lockKey      string
	lockErr      error
	existing     store.AgentExternalAsker
	existingErr  error
	activeCount  int64
	countErr     error
	upsertErr    error
	upsertedArgs []store.UpsertExternalAskerParams
}

func (s *recordingExternalAccessGrantStore) AcquireAdvisoryTransactionLock(_ context.Context, lockKey string) error {
	s.ops = append(s.ops, "lock:"+lockKey)
	s.lockKey = lockKey
	return s.lockErr
}

func (s *recordingExternalAccessGrantStore) GetExternalAskerByIdentity(_ context.Context, _ store.GetExternalAskerByIdentityParams) (store.AgentExternalAsker, error) {
	s.ops = append(s.ops, "get")
	return s.existing, s.existingErr
}

func (s *recordingExternalAccessGrantStore) CountActiveExternalAskersForAgent(_ context.Context, _ store.CountActiveExternalAskersForAgentParams) (int64, error) {
	s.ops = append(s.ops, "count")
	return s.activeCount, s.countErr
}

func (s *recordingExternalAccessGrantStore) UpsertExternalAsker(_ context.Context, arg store.UpsertExternalAskerParams) (store.AgentExternalAsker, error) {
	s.ops = append(s.ops, "upsert")
	s.upsertedArgs = append(s.upsertedArgs, arg)
	return store.AgentExternalAsker{}, s.upsertErr
}

func TestGrantExternalAskerInTxAcquiresAdvisoryLockBeforeCountAndEnforcesCap(t *testing.T) {
	t.Parallel()
	req := externalAccessRequestPayload{
		Provider:       "slack",
		WorkspaceID:    "T123",
		ExternalUserID: "U999",
		DisplayName:    "Alice",
	}

	t.Run("acquires canonical advisory lock before get, count, and upsert", func(t *testing.T) {
		st := &recordingExternalAccessGrantStore{
			existingErr: pgx.ErrNoRows,
			activeCount: MaxExternalAskersPerAgent - 1,
		}
		if err := grantExternalAskerInTx(context.Background(), st, "tenant_1", "actor_agent_1", "actor_sponsor_1", req, "Alice"); err != nil {
			t.Fatalf("grantExternalAskerInTx failed: %v", err)
		}
		wantLock := "external-askers|tenant_1|actor_agent_1"
		if st.lockKey != wantLock {
			t.Fatalf("lockKey=%q want %q", st.lockKey, wantLock)
		}
		wantOps := []string{"lock:" + wantLock, "get", "count", "upsert"}
		if strings.Join(st.ops, ",") != strings.Join(wantOps, ",") {
			t.Fatalf("operation order=%v want %v", st.ops, wantOps)
		}
	})

	t.Run("rejects new asker at cap after acquiring lock", func(t *testing.T) {
		st := &recordingExternalAccessGrantStore{
			existingErr: pgx.ErrNoRows,
			activeCount: MaxExternalAskersPerAgent,
		}
		if err := grantExternalAskerInTx(context.Background(), st, "tenant_1", "actor_agent_1", "actor_sponsor_1", req, "Alice"); !errors.Is(err, ErrConflict) {
			t.Fatalf("at cap: err=%v, want ErrConflict", err)
		}
		if len(st.upsertedArgs) != 0 {
			t.Fatal("must not upsert when cap reached")
		}
		if len(st.ops) == 0 || !strings.HasPrefix(st.ops[0], "lock:") {
			t.Fatalf("lock must be acquired first, ops=%v", st.ops)
		}
	})

	t.Run("lock acquisition failure aborts before reading or writing", func(t *testing.T) {
		lockErr := errors.New("lock timeout")
		st := &recordingExternalAccessGrantStore{lockErr: lockErr}
		if err := grantExternalAskerInTx(context.Background(), st, "tenant_1", "actor_agent_1", "actor_sponsor_1", req, "Alice"); !errors.Is(err, lockErr) {
			t.Fatalf("lock failure: err=%v, want %v", err, lockErr)
		}
		if len(st.ops) != 1 {
			t.Fatalf("must stop immediately on lock error, ops=%v", st.ops)
		}
	})

	t.Run("already active asker succeeds idempotently even at cap", func(t *testing.T) {
		st := &recordingExternalAccessGrantStore{
			existing:    store.AgentExternalAsker{Status: "active"},
			activeCount: MaxExternalAskersPerAgent,
		}
		if err := grantExternalAskerInTx(context.Background(), st, "tenant_1", "actor_agent_1", "actor_sponsor_1", req, "Alice"); err != nil {
			t.Fatalf("already-active refresh failed: %v", err)
		}
		if len(st.upsertedArgs) != 1 {
			t.Fatalf("expected 1 upsert, got %d", len(st.upsertedArgs))
		}
	})
}
