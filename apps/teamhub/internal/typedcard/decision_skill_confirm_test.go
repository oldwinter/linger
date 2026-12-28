package typedcard

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestSkillReviewDecisionDraftProjectionAndNotices(t *testing.T) {
	t.Parallel()

	digest := strings.Repeat("a", 64)
	validInstall := &AgentChangeDecision{
		View: AgentChangeView{
			Action:    AgentChangeActionSkillInstall,
			AgentName: "Nova",
			Changes:   []AgentChange{},
			SkillReview: &AgentSkillReviewView{
				Action:             "install",
				SkillName:          "release-helper",
				Description:        "Automates release checks.",
				ManifestVersion:    "1.2.0",
				Source:             "https://github.com/acme/skills/release-helper",
				AllowedTools:       []string{"Read", "Bash(git status)"},
				AllowedToolsStatus: "elevated",
				ElevatedTools:      []string{"Bash(git status)"},
				PackageSHA256:      digest,
				FileCount:          3,
			},
		},
		Request: AgentChangeRequest{
			SkillPublish: &AgentSkillPublishRequest{
				AgentManagementID: "agent_mgmt_1",
				OperationID:       "op-1",
				Action:            "install",
				Source:            "https://github.com/acme/skills/release-helper",
				PackageSHA256:     digest,
				StagedFiles: []StagedSkillFileRef{
					{Path: "SKILL.md", MediaType: "text/markdown", SizeBytes: 42, SHA256Hex: digest, ObjectKey: "obj/1"},
				},
			},
		},
	}

	draft, err := DecisionCommand{AgentChange: validInstall}.draft()
	if err != nil {
		t.Fatalf("draft() error: %v", err)
	}
	if draft.kind != DecisionKindAgentChange || draft.text != "Approval needed: Install Skill “release-helper”" {
		t.Fatalf("draft = %+v", draft)
	}

	// Negative: reject skill decision without staged files or review metadata.
	invalidMissingStaged := *validInstall
	invalidMissingStaged.Request.SkillPublish = &AgentSkillPublishRequest{
		AgentManagementID: "agent_mgmt_1",
		PackageSHA256:     digest,
	}
	cmd := DecisionCommand{AgentChange: &invalidMissingStaged}
	if _, err := cmd.draft(); err == nil {
		t.Fatal("expected error when staged_files is empty")
	}

	// Projection includes skill_review with allowed_tools intact.
	viewBytes, err := json.Marshal(validInstall.View)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := encodeDecisionCard(
		store.MessageCard{CardType: "personal_notice", Intent: "decision_requested", Version: 1},
		store.Actor{ID: "human_1", Kind: "human", DisplayName: "Alice"},
		store.Actor{ID: "agent_1", Kind: "agent", DisplayName: "Nova"},
		nil,
		decisionRecord{ID: "decision_skill_1", Kind: DecisionKindAgentChange, Status: "pending", View: viewBytes},
	)
	if err != nil {
		t.Fatalf("encodeDecisionCard error: %v", err)
	}
	var card map[string]any
	if err := json.Unmarshal(encoded, &card); err != nil {
		t.Fatal(err)
	}
	if card["title"] != "Install Skill “release-helper”" {
		t.Fatalf("card title = %v", card["title"])
	}
	agentChange, _ := card["agent_change"].(map[string]any)
	skillReview, _ := agentChange["skill_review"].(map[string]any)
	if skillReview == nil || skillReview["skill_name"] != "release-helper" || skillReview["allowed_tools_status"] != "elevated" {
		t.Fatalf("unexpected skill_review projection: %+v", skillReview)
	}

	// Notices for succeeded, denied, expired.
	cases := []struct {
		status string
		answer string
		result string
		want   string
	}{
		{"succeeded", "", `{"data":{"skill_id":"skill_1","name":"release-helper","manifest_version":"1.2.0","binding_version":3}}`, "installed the Skill (skill_id skill_1, version 1.2.0, binding_version 3)"},
		{"denied", `{"decision":"deny","comment":"Too broad"}`, "", "the Skill was not installed.\nReason: Too broad\nDo not try to achieve the same effect another way."},
		{"expired", "", "", "nobody approved it within 24 hours, so the Skill was not installed."},
	}
	for _, tc := range cases {
		notice, err := decisionNoticeText("decision_skill_1", decisionRecord{
			Kind:   DecisionKindAgentChange,
			Status: tc.status,
			View:   viewBytes,
			Answer: []byte(tc.answer),
			Result: []byte(tc.result),
		})
		if err != nil {
			t.Fatalf("notice(%s) error: %v", tc.status, err)
		}
		if !strings.Contains(notice, tc.want) {
			t.Fatalf("notice(%s) = %q, want substring %q", tc.status, notice, tc.want)
		}
	}
}

func TestSkillConfirmationCleanupRunsOnBothDenialAndExpiry(t *testing.T) {
	t.Parallel()

	digest := strings.Repeat("b", 64)
	reqJSON, err := json.Marshal(AgentChangeRequest{
		SkillPublish: &AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			OperationID:       "op-clean",
			Action:            "install",
			Source:            "https://github.com/acme/skills/demo",
			PackageSHA256:     digest,
			StagedFiles: []StagedSkillFileRef{
				{Path: "SKILL.md", MediaType: "text/markdown", SizeBytes: 24, SHA256Hex: digest, ObjectKey: "staged/skill/blob-1"},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	viewJSON, err := json.Marshal(AgentChangeView{
		Action:    AgentChangeActionSkillInstall,
		AgentName: "Nova",
		Changes:   []AgentChange{},
		SkillReview: &AgentSkillReviewView{
			Action:             "install",
			SkillName:          "demo",
			ManifestVersion:    "1.0.0",
			Source:             "https://github.com/acme/skills/demo",
			AllowedTools:       []string{"Read"},
			AllowedToolsStatus: "declared",
			PackageSHA256:      digest,
			FileCount:          1,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	sealedReqJSON, _, err := sealDecisionRequestEnvelope(DecisionKindAgentChange, viewJSON, reqJSON, TriggerSourceForeground)
	if err != nil {
		t.Fatal(err)
	}

	newState := func(expiresAt time.Time) *fakeDecisionState {
		return &fakeDecisionState{
			id:               "dec_1",
			tenantID:         "tenant_1",
			roomID:           "room_1",
			messageID:        "msg_1",
			kind:             DecisionKindAgentChange,
			requestedByID:    "actor_agent",
			deciderID:        "actor_decider",
			deciderAccountID: "acc_decider",
			agentMgmtID:      "agent_mgmt_1",
			status:           "pending",
			cardVersion:      1,
			request:          sealedReqJSON,
			view:             viewJSON,
			expiresAt:        pgtype.Timestamptz{Time: expiresAt, Valid: true},
			roomLive:         true,
		}
	}

	noopInsertJob := func(context.Context, pgx.Tx, river.JobArgs, *river.InsertOpts) error { return nil }

	t.Run("denial triggers cleanup with staged request", func(t *testing.T) {
		db := newLockOrderFakeDB(t, newState(time.Now().Add(time.Hour)))
		svc := &Service{txBeginner: db.begin, jobInserter: noopInsertJob}

		var cleanedID, cleanedStatus string
		var cleanedKeys []string
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(_ context.Context, decisionID, status string, raw json.RawMessage) {
			cleanedID = decisionID
			cleanedStatus = status
			var req AgentChangeRequest
			if json.Unmarshal(raw, &req) == nil && req.SkillPublish != nil {
				for _, f := range req.SkillPublish.StagedFiles {
					cleanedKeys = append(cleanedKeys, f.ObjectKey)
				}
			}
		})

		if _, err := svc.DecideDecision(t.Context(), "acc_decider", "dec_1", DecisionAnswerCommand{
			ExpectedVersion: 1,
			Decision:        "deny",
			Comment:         "not needed",
		}); err != nil {
			t.Fatalf("DecideDecision(deny) error: %v", err)
		}
		if cleanedID != "dec_1" || cleanedStatus != "denied" || len(cleanedKeys) != 1 || cleanedKeys[0] != "staged/skill/blob-1" {
			t.Fatalf("cleanup on denial = (%q, %q, %v)", cleanedID, cleanedStatus, cleanedKeys)
		}
	})

	t.Run("expiry triggers cleanup with staged request", func(t *testing.T) {
		db := newLockOrderFakeDB(t, newState(time.Now().Add(-time.Minute)))
		svc := &Service{txBeginner: db.begin}

		var cleanedID, cleanedStatus string
		var cleanedKeys []string
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(_ context.Context, decisionID, status string, raw json.RawMessage) {
			cleanedID = decisionID
			cleanedStatus = status
			var req AgentChangeRequest
			if json.Unmarshal(raw, &req) == nil && req.SkillPublish != nil {
				for _, f := range req.SkillPublish.StagedFiles {
					cleanedKeys = append(cleanedKeys, f.ObjectKey)
				}
			}
		})

		expired, wait, err := svc.ExpireDecision(t.Context(), "dec_1")
		if err != nil || !expired || wait != 0 {
			t.Fatalf("ExpireDecision = (%v, %v, %v), want (true, 0, nil)", expired, wait, err)
		}
		if cleanedID != "dec_1" || cleanedStatus != "expired" || len(cleanedKeys) != 1 || cleanedKeys[0] != "staged/skill/blob-1" {
			t.Fatalf("cleanup on expiry = (%q, %q, %v)", cleanedID, cleanedStatus, cleanedKeys)
		}
	})

	t.Run("approval does not run cleanup prematurely", func(t *testing.T) {
		db := newLockOrderFakeDB(t, newState(time.Now().Add(time.Hour)))
		svc := &Service{txBeginner: db.begin, jobInserter: noopInsertJob}

		called := false
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(context.Context, string, string, json.RawMessage) {
			called = true
		})

		if _, err := svc.DecideDecision(t.Context(), "acc_decider", "dec_1", DecisionAnswerCommand{
			ExpectedVersion: 1,
			Decision:        "approve",
		}); err != nil {
			t.Fatalf("DecideDecision(approve) error: %v", err)
		}
		if called {
			t.Fatal("cleanup must NOT run on approval before executor reads staged blobs")
		}
	})
}
