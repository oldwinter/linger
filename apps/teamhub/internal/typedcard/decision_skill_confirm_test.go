package typedcard

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/riverqueue/river"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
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
				StagingBatchID:    strings.Repeat("1", 32),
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

	// Negative: reject skill decision without staged files or staging batch ID.
	invalidMissingStaged := *validInstall
	invalidMissingStaged.Request.SkillPublish = &AgentSkillPublishRequest{
		AgentManagementID: "agent_mgmt_1",
		StagingBatchID:    strings.Repeat("1", 32),
		PackageSHA256:     digest,
	}
	cmd := DecisionCommand{AgentChange: &invalidMissingStaged}
	if _, err := cmd.draft(); err == nil {
		t.Fatal("expected error when staged_files is empty")
	}
	invalidMissingBatch := *validInstall
	batchless := *validInstall.Request.SkillPublish
	batchless.StagingBatchID = ""
	invalidMissingBatch.Request.SkillPublish = &batchless
	cmdBatch := DecisionCommand{AgentChange: &invalidMissingBatch}
	if _, err := cmdBatch.draft(); err == nil {
		t.Fatal("expected error when staging_batch_id is empty")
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
			StagingBatchID:    strings.Repeat("2", 32),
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

		var cleanedTenant, cleanedID, cleanedStatus string
		var cleanedKeys []string
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(_ context.Context, tenantID, decisionID, status string, raw json.RawMessage) {
			cleanedTenant = tenantID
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
		if cleanedTenant != "tenant_1" || cleanedID != "dec_1" || cleanedStatus != "denied" || len(cleanedKeys) != 1 || cleanedKeys[0] != "staged/skill/blob-1" {
			t.Fatalf("cleanup on denial = (%q, %q, %q, %v)", cleanedTenant, cleanedID, cleanedStatus, cleanedKeys)
		}
	})

	t.Run("expiry triggers cleanup with staged request", func(t *testing.T) {
		db := newLockOrderFakeDB(t, newState(time.Now().Add(-time.Minute)))
		svc := &Service{txBeginner: db.begin}

		var cleanedTenant, cleanedID, cleanedStatus string
		var cleanedKeys []string
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(_ context.Context, tenantID, decisionID, status string, raw json.RawMessage) {
			cleanedTenant = tenantID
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
		if cleanedTenant != "tenant_1" || cleanedID != "dec_1" || cleanedStatus != "expired" || len(cleanedKeys) != 1 || cleanedKeys[0] != "staged/skill/blob-1" {
			t.Fatalf("cleanup on expiry = (%q, %q, %q, %v)", cleanedTenant, cleanedID, cleanedStatus, cleanedKeys)
		}
	})

	t.Run("approval does not run cleanup prematurely", func(t *testing.T) {
		db := newLockOrderFakeDB(t, newState(time.Now().Add(time.Hour)))
		svc := &Service{txBeginner: db.begin, jobInserter: noopInsertJob}

		called := false
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(context.Context, string, string, string, json.RawMessage) {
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

func TestSkillConfirmationCleanupOnFinishDecision(t *testing.T) {
	t.Parallel()

	newApprovedSkillState := func(t *testing.T, artifacts *artifactstore.LocalStore, tamperAnswer bool) (*fakeDecisionState, string, string) {
		t.Helper()
		batchID, err := artifactstore.NewStagedSkillBatchID()
		if err != nil {
			t.Fatal(err)
		}
		key1, err := artifactstore.NewStagedSkillObjectKey("tenant_1", batchID)
		if err != nil {
			t.Fatal(err)
		}
		key2, err := artifactstore.NewStagedSkillObjectKey("tenant_1", batchID)
		if err != nil {
			t.Fatal(err)
		}
		skillMD := []byte("---\nname: demo\ndescription: demo\n---\n")
		helper := []byte("helper script")
		obj1, _, err := artifacts.PutIfAbsent(t.Context(), key1, bytes.NewReader(skillMD), int64(len(skillMD)), sha256.Sum256(skillMD))
		if err != nil {
			t.Fatal(err)
		}
		obj2, _, err := artifacts.PutIfAbsent(t.Context(), key2, bytes.NewReader(helper), int64(len(helper)), sha256.Sum256(helper))
		if err != nil {
			t.Fatal(err)
		}
		digest := hex.EncodeToString(obj1.SHA256[:])
		reqJSON, err := json.Marshal(AgentChangeRequest{
			SkillPublish: &AgentSkillPublishRequest{
				AgentManagementID: "agent_mgmt_1",
				OperationID:       "op-finish",
				StagingBatchID:    batchID,
				Action:            "install",
				Source:            "https://github.com/acme/skills/demo",
				PackageSHA256:     digest,
				StagedFiles: []StagedSkillFileRef{
					{Path: "SKILL.md", MediaType: "text/markdown", SizeBytes: obj1.Size, SHA256Hex: digest, ObjectKey: obj1.Key},
					{Path: "helper.sh", MediaType: "text/plain", SizeBytes: obj2.Size, SHA256Hex: hex.EncodeToString(obj2.SHA256[:]), ObjectKey: obj2.Key},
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
				FileCount:          2,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		sealedReqJSON, payloadDigest, err := sealDecisionRequestEnvelope(DecisionKindAgentChange, viewJSON, reqJSON, TriggerSourceForeground)
		if err != nil {
			t.Fatal(err)
		}
		approvedDigest := payloadDigest
		if tamperAnswer {
			approvedDigest = "sha256:" + strings.Repeat("0", 64)
		}
		answerJSON, err := json.Marshal(decisionAnswer{
			Decision:              "approve",
			ApprovedPayloadDigest: approvedDigest,
		})
		if err != nil {
			t.Fatal(err)
		}
		return &fakeDecisionState{
			id:               "dec_finish_1",
			tenantID:         "tenant_1",
			roomID:           "room_1",
			messageID:        "msg_1",
			kind:             DecisionKindAgentChange,
			requestedByID:    "actor_agent",
			deciderID:        "actor_decider",
			deciderAccountID: "acc_decider",
			agentMgmtID:      "agent_mgmt_1",
			status:           "approved",
			cardVersion:      1,
			request:          sealedReqJSON,
			view:             viewJSON,
			answer:           answerJSON,
			expiresAt:        pgtype.Timestamptz{Time: time.Now().Add(time.Hour), Valid: true},
			roomLive:         true,
		}, obj1.Key, obj2.Key
	}

	registerLocalStoreCleanup := func(svc *Service, artifacts *artifactstore.LocalStore, calls *int, gotStatus *string, gotCtxErr *error, gotDeadline *bool) {
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(ctx context.Context, tenantID, _ string, status string, raw json.RawMessage) {
			*calls++
			*gotStatus = status
			*gotCtxErr = ctx.Err()
			_, *gotDeadline = ctx.Deadline()
			var req AgentChangeRequest
			if json.Unmarshal(raw, &req) == nil && req.SkillPublish != nil {
				for _, f := range req.SkillPublish.StagedFiles {
					if artifactstore.ValidateStagedSkillObjectKey(tenantID, req.SkillPublish.StagingBatchID, f.ObjectKey) == nil {
						_ = artifacts.Delete(ctx, f.ObjectKey)
					}
				}
			}
		})
	}

	countPresent := func(t *testing.T, artifacts *artifactstore.LocalStore, keys ...string) int {
		t.Helper()
		present := 0
		for _, key := range keys {
			rc, err := artifacts.Open(t.Context(), key)
			if err == nil {
				_ = rc.Close()
				present++
			}
		}
		return present
	}

	t.Run("executor terminal failed runs post-commit cleanup and deletes staged objects", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newApprovedSkillState(t, artifacts, false)
		db := newLockOrderFakeDB(t, state)
		svc := &Service{txBeginner: db.begin}
		svc.RegisterDecisionExecutor(DecisionKindAgentChange, DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, ClaimedDecision) (DecisionResult, error) {
				return DecisionResult{Status: "failed", Outcome: "the Skill conflicts with an existing managed default."}, nil
			},
		})
		var calls int
		var gotStatus string
		var gotCtxErr error
		var gotDeadline bool
		registerLocalStoreCleanup(svc, artifacts, &calls, &gotStatus, &gotCtxErr, &gotDeadline)

		if _, err := svc.RunDecision(t.Context(), state.id); err != nil {
			t.Fatalf("RunDecision error: %v", err)
		}
		if snap := db.snapshot(); snap.status != "failed" {
			t.Fatalf("decision status = %q, want failed", snap.status)
		}
		if calls != 1 || gotStatus != "failed" || gotCtxErr != nil || !gotDeadline {
			t.Fatalf("cleanup = (calls=%d status=%q ctxErr=%v deadline=%v), want (1, failed, nil, true)", calls, gotStatus, gotCtxErr, gotDeadline)
		}
		if remaining := countPresent(t, artifacts, key1, key2); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable after finishDecision(failed)", remaining)
		}
	})

	t.Run("payload lock mismatch runs post-commit cleanup without running executor", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newApprovedSkillState(t, artifacts, true)
		db := newLockOrderFakeDB(t, state)
		svc := &Service{txBeginner: db.begin}
		executorCalled := false
		svc.RegisterDecisionExecutor(DecisionKindAgentChange, DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, ClaimedDecision) (DecisionResult, error) {
				executorCalled = true
				return DecisionResult{Status: "succeeded"}, nil
			},
		})
		var calls int
		var gotStatus string
		var gotCtxErr error
		var gotDeadline bool
		registerLocalStoreCleanup(svc, artifacts, &calls, &gotStatus, &gotCtxErr, &gotDeadline)

		if _, err := svc.RunDecision(t.Context(), state.id); err != nil {
			t.Fatalf("RunDecision error: %v", err)
		}
		if executorCalled {
			t.Fatal("executor must not run when payload lock check fails")
		}
		if snap := db.snapshot(); snap.status != "failed" {
			t.Fatalf("decision status = %q, want failed", snap.status)
		}
		if calls != 1 || gotStatus != "failed" {
			t.Fatalf("cleanup = (calls=%d status=%q), want (1, failed)", calls, gotStatus)
		}
		if remaining := countPresent(t, artifacts, key1, key2); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable after payload lock failure", remaining)
		}
	})

	t.Run("succeeded decision preserves published objects and skips cleanup", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newApprovedSkillState(t, artifacts, false)
		db := newLockOrderFakeDB(t, state)
		svc := &Service{txBeginner: db.begin}
		svc.RegisterDecisionExecutor(DecisionKindAgentChange, DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, ClaimedDecision) (DecisionResult, error) {
				return DecisionResult{
					Status: "succeeded",
					Data: map[string]any{
						"skill_id":         "skill_1",
						"name":             "demo",
						"manifest_version": "1.0.0",
						"binding_version":  1,
					},
				}, nil
			},
		})
		var calls int
		var gotStatus string
		var gotCtxErr error
		var gotDeadline bool
		registerLocalStoreCleanup(svc, artifacts, &calls, &gotStatus, &gotCtxErr, &gotDeadline)

		if _, err := svc.RunDecision(t.Context(), state.id); err != nil {
			t.Fatalf("RunDecision error: %v", err)
		}
		if snap := db.snapshot(); snap.status != "succeeded" {
			t.Fatalf("decision status = %q, want succeeded", snap.status)
		}
		if calls != 0 {
			t.Fatalf("cleanup must not run on succeeded decision, got %d calls", calls)
		}
		if remaining := countPresent(t, artifacts, key1, key2); remaining != 2 {
			t.Fatalf("expected 2 / 2 published objects intact on succeeded decision, got %d / 2", remaining)
		}
	})

	t.Run("transient executor error preserves staged objects and skips cleanup", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newApprovedSkillState(t, artifacts, false)
		db := newLockOrderFakeDB(t, state)
		svc := &Service{txBeginner: db.begin}
		transientErr := errors.New("temporary db outage")
		svc.RegisterDecisionExecutor(DecisionKindAgentChange, DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, ClaimedDecision) (DecisionResult, error) {
				return DecisionResult{}, transientErr
			},
		})
		var calls int
		var gotStatus string
		var gotCtxErr error
		var gotDeadline bool
		registerLocalStoreCleanup(svc, artifacts, &calls, &gotStatus, &gotCtxErr, &gotDeadline)

		if _, err := svc.RunDecision(t.Context(), state.id); !errors.Is(err, transientErr) {
			t.Fatalf("RunDecision err = %v, want %v", err, transientErr)
		}
		if snap := db.snapshot(); snap.status != "executing" {
			t.Fatalf("decision status = %q, want executing", snap.status)
		}
		if calls != 0 {
			t.Fatalf("cleanup must not run on transient error, got %d calls", calls)
		}
		if remaining := countPresent(t, artifacts, key1, key2); remaining != 2 {
			t.Fatalf("expected 2 / 2 staged objects preserved on transient error, got %d / 2", remaining)
		}
	})

	t.Run("unknown decision outcome preserves staged objects and skips cleanup", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newApprovedSkillState(t, artifacts, false)
		db := newLockOrderFakeDB(t, state)
		svc := &Service{txBeginner: db.begin}
		svc.RegisterDecisionExecutor(DecisionKindAgentChange, DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, ClaimedDecision) (DecisionResult, error) {
				return DecisionResult{Status: "unknown", Outcome: "commit outcome uncertain"}, nil
			},
		})
		var calls int
		var gotStatus string
		var gotCtxErr error
		var gotDeadline bool
		registerLocalStoreCleanup(svc, artifacts, &calls, &gotStatus, &gotCtxErr, &gotDeadline)

		if _, err := svc.RunDecision(t.Context(), state.id); err != nil {
			t.Fatalf("RunDecision error: %v", err)
		}
		if snap := db.snapshot(); snap.status != "unknown" {
			t.Fatalf("decision status = %q, want unknown", snap.status)
		}
		if calls != 0 {
			t.Fatalf("cleanup must not run on unknown outcome, got %d calls", calls)
		}
		if remaining := countPresent(t, artifacts, key1, key2); remaining != 2 {
			t.Fatalf("expected 2 / 2 staged objects preserved on unknown outcome, got %d / 2", remaining)
		}
	})

	t.Run("tampered stored request fails payload lock and skips cleanup fail-closed", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newApprovedSkillState(t, artifacts, false)
		// Corrupt stored request JSON after sealing so its own payload_digest fails.
		state.request = bytes.Replace(state.request, []byte("op-finish"), []byte("op-tamper"), 1)
		db := newLockOrderFakeDB(t, state)
		svc := &Service{txBeginner: db.begin}
		svc.RegisterDecisionExecutor(DecisionKindAgentChange, DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, ClaimedDecision) (DecisionResult, error) {
				t.Fatal("executor must not run on tampered request")
				return DecisionResult{}, nil
			},
		})
		var calls int
		var gotStatus string
		var gotCtxErr error
		var gotDeadline bool
		registerLocalStoreCleanup(svc, artifacts, &calls, &gotStatus, &gotCtxErr, &gotDeadline)

		if _, err := svc.RunDecision(t.Context(), state.id); err != nil {
			t.Fatalf("RunDecision error: %v", err)
		}
		if snap := db.snapshot(); snap.status != "failed" {
			t.Fatalf("decision status = %q, want failed", snap.status)
		}
		if calls != 0 {
			t.Fatalf("cleanup must fail closed and skip tampered stored request, got %d calls", calls)
		}
		if remaining := countPresent(t, artifacts, key1, key2); remaining != 2 {
			t.Fatalf("expected 2 / 2 blobs untouched when stored request itself was tampered, got %d / 2", remaining)
		}
	})

	t.Run("runDecisionCleanup detaches canceled parent context with bounded deadline", func(t *testing.T) {
		svc := &Service{}
		canceledCtx, cancel := context.WithCancel(t.Context())
		cancel()

		var gotErr error
		var hasDeadline bool
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(ctx context.Context, _, _, _ string, _ json.RawMessage) {
			gotErr = ctx.Err()
			_, hasDeadline = ctx.Deadline()
		})

		svc.runDecisionCleanup(canceledCtx, DecisionKindAgentChange, "tenant_1", "dec_canceled", "failed", []byte(`{}`))
		if gotErr != nil || !hasDeadline {
			t.Fatalf("cleanup ctx = (err=%v, hasDeadline=%v), want (nil, true)", gotErr, hasDeadline)
		}
	})

	t.Run("runDecisionCleanup detaches short caller HTTP deadline using its own bounded batch timeout", func(t *testing.T) {
		svc := &Service{cleanupTimeout: 200 * time.Millisecond}
		shortHTTP, cancel := context.WithTimeout(t.Context(), 15*time.Millisecond)
		defer cancel()
		httpDeadline, _ := shortHTTP.Deadline()

		var gotDeadline time.Time
		var hasDeadline bool
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(ctx context.Context, _, _, _ string, _ json.RawMessage) {
			gotDeadline, hasDeadline = ctx.Deadline()
		})

		svc.runDecisionCleanup(shortHTTP, DecisionKindAgentChange, "tenant_1", "dec_http_short", "failed", []byte(`{}`))
		if !hasDeadline || !gotDeadline.After(httpDeadline) {
			t.Fatalf("cleanup deadline = (%v, %v), want detached past short HTTP deadline %v", gotDeadline, hasDeadline, httpDeadline)
		}
	})

	t.Run("cross-tx finishDecision rollback preserves staged blobs until retry commits failed", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newApprovedSkillState(t, artifacts, false)
		db := newLockOrderFakeDB(t, state)
		commitErr := errors.New("finishDecision commit conflict")
		failNextFinish := true
		svc := &Service{
			txBeginner: func(ctx context.Context) (pgx.Tx, error) {
				tx, beginErr := db.begin(ctx)
				if beginErr != nil {
					return nil, beginErr
				}
				return &failNextFinishCommitTx{Tx: tx, commitErr: commitErr, armed: &failNextFinish}, nil
			},
		}
		executorRuns := 0
		svc.RegisterDecisionExecutor(DecisionKindAgentChange, DecisionExecutor{
			Rerun: true,
			Run: func(_ context.Context, _ ClaimedDecision) (DecisionResult, error) {
				executorRuns++
				// On both attempt 1 and retry attempt 2, staged objects must still be readable!
				if present := countPresent(t, artifacts, key1, key2); present != 2 {
					t.Fatalf("attempt %d: staged blobs = %d / 2 before finishDecision commit, want 2 / 2", executorRuns, present)
				}
				return DecisionResult{Status: "failed", Outcome: "the Skill conflicts with an existing managed default."}, nil
			},
		})
		var calls int
		var gotStatus string
		var gotCtxErr error
		var gotDeadline bool
		registerLocalStoreCleanup(svc, artifacts, &calls, &gotStatus, &gotCtxErr, &gotDeadline)

		// Attempt 1: finishDecision rolls back -> decision stays executing, cleanup does not run, blobs stay 2/2.
		if _, err := svc.RunDecision(t.Context(), state.id); !errors.Is(err, commitErr) {
			t.Fatalf("attempt 1 RunDecision err = %v, want %v", err, commitErr)
		}
		if snap := db.snapshot(); snap.status != "executing" {
			t.Fatalf("after rollback decision status = %q, want executing", snap.status)
		}
		if calls != 0 {
			t.Fatalf("cleanup must not run when finishDecision rolls back, got %d calls", calls)
		}
		if remaining := countPresent(t, artifacts, key1, key2); remaining != 2 {
			t.Fatalf("after rollback staged blobs = %d / 2, want 2 / 2 intact for retry", remaining)
		}

		// Attempt 2: retry commits failed -> post-commit cleanup deletes blobs to 0/2.
		if _, err := svc.RunDecision(t.Context(), state.id); err != nil {
			t.Fatalf("attempt 2 RunDecision unexpected err: %v", err)
		}
		if snap := db.snapshot(); snap.status != "failed" {
			t.Fatalf("after retry decision status = %q, want failed", snap.status)
		}
		if executorRuns != 2 || calls != 1 || gotStatus != "failed" {
			t.Fatalf("got executorRuns=%d cleanupCalls=%d status=%q, want (2, 1, failed)", executorRuns, calls, gotStatus)
		}
		if remaining := countPresent(t, artifacts, key1, key2); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable after committed retry failure", remaining)
		}
	})

	t.Run("cross-tx committed Skill publication survives finishDecision rollback and Sponsor permission loss on retry", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newApprovedSkillState(t, artifacts, false)
		db := newLockOrderFakeDB(t, state)
		commitErr := errors.New("finishDecision commit conflict")
		failNextFinish := true
		svc := &Service{
			txBeginner: func(ctx context.Context) (pgx.Tx, error) {
				tx, beginErr := db.begin(ctx)
				if beginErr != nil {
					return nil, beginErr
				}
				return &failNextFinishCommitTx{Tx: tx, commitErr: commitErr, armed: &failNextFinish}, nil
			},
		}
		committedPublication := false
		sponsorHasPermission := true
		svc.RegisterDecisionExecutor(DecisionKindAgentChange, DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, ClaimedDecision) (DecisionResult, error) {
				if committedPublication {
					return DecisionResult{
						Status: "succeeded",
						Data: map[string]any{
							"skill_id":         "skill_live_1",
							"name":             "demo",
							"manifest_version": "1.0.0",
							"binding_version":  1,
							"replayed":         true,
						},
					}, nil
				}
				if !sponsorHasPermission {
					return DecisionResult{Status: "failed", Outcome: "the Sponsor is no longer active."}, nil
				}
				committedPublication = true
				return DecisionResult{
					Status: "succeeded",
					Data: map[string]any{
						"skill_id":         "skill_live_1",
						"name":             "demo",
						"manifest_version": "1.0.0",
						"binding_version":  1,
						"replayed":         false,
					},
				}, nil
			},
		})
		var calls int
		var gotStatus string
		var gotCtxErr error
		var gotDeadline bool
		registerLocalStoreCleanup(svc, artifacts, &calls, &gotStatus, &gotCtxErr, &gotDeadline)

		// Attempt 1 commits Skill publication, then finishDecision rolls back.
		if _, err := svc.RunDecision(t.Context(), state.id); !errors.Is(err, commitErr) {
			t.Fatalf("attempt 1 RunDecision err = %v, want %v", err, commitErr)
		}
		// Sponsor loses permission before retry.
		sponsorHasPermission = false
		if _, err := svc.RunDecision(t.Context(), state.id); err != nil {
			t.Fatalf("attempt 2 RunDecision unexpected err: %v", err)
		}
		if snap := db.snapshot(); snap.status != "succeeded" {
			t.Fatalf("decision status = %q, want succeeded", snap.status)
		}
		if calls != 0 {
			t.Fatalf("cleanup must never run for committed publication, got %d calls", calls)
		}
		if remaining := countPresent(t, artifacts, key1, key2); remaining != 2 {
			t.Fatalf("live published Skill blobs corrupted: %d / 2 readable, want 2 / 2 INTACT", remaining)
		}
	})

	t.Run("uncommitted finishDecision commit error skips cleanup and preserves staged objects", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newApprovedSkillState(t, artifacts, false)
		state.status = "executing"
		db := newLockOrderFakeDB(t, state)
		commitErr := errors.New("connection dropped during commit")
		svc := &Service{
			txBeginner: func(ctx context.Context) (pgx.Tx, error) {
				tx, beginErr := db.begin(ctx)
				if beginErr != nil {
					return nil, beginErr
				}
				return &failCommitTx{Tx: tx, commitErr: commitErr}, nil
			},
		}
		var calls int
		var gotStatus string
		var gotCtxErr error
		var gotDeadline bool
		registerLocalStoreCleanup(svc, artifacts, &calls, &gotStatus, &gotCtxErr, &gotDeadline)

		err = svc.finishDecision(t.Context(), ClaimedDecision{
			ID:       state.id,
			TenantID: state.tenantID,
			Kind:     state.kind,
			View:     state.view,
			Request:  state.request,
		}, DecisionResult{Status: "failed", Outcome: "name conflict"})
		if !errors.Is(err, commitErr) {
			t.Fatalf("finishDecision err = %v, want %v", err, commitErr)
		}
		if calls != 0 {
			t.Fatalf("cleanup must not run when commit fails, got %d calls", calls)
		}
		if remaining := countPresent(t, artifacts, key1, key2); remaining != 2 {
			t.Fatalf("expected 2 / 2 staged objects preserved when commit fails, got %d / 2", remaining)
		}
	})

	t.Run("already settled finishDecision no-op skips cleanup", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newApprovedSkillState(t, artifacts, false)
		state.status = "succeeded"
		db := newLockOrderFakeDB(t, state)
		svc := &Service{txBeginner: db.begin}
		var calls int
		var gotStatus string
		var gotCtxErr error
		var gotDeadline bool
		registerLocalStoreCleanup(svc, artifacts, &calls, &gotStatus, &gotCtxErr, &gotDeadline)

		if err := svc.finishDecision(t.Context(), ClaimedDecision{
			ID:       state.id,
			TenantID: state.tenantID,
			Kind:     state.kind,
			View:     state.view,
			Request:  state.request,
		}, DecisionResult{Status: "failed", Outcome: "stale duplicate finish"}); err != nil {
			t.Fatalf("finishDecision unexpected err: %v", err)
		}
		if calls != 0 {
			t.Fatalf("cleanup must not run when UPDATE matched 0 rows, got %d calls", calls)
		}
		if remaining := countPresent(t, artifacts, key1, key2); remaining != 2 {
			t.Fatalf("expected 2 / 2 published objects untouched on zero-row finishDecision, got %d / 2", remaining)
		}
	})
}

type failCommitTx struct {
	pgx.Tx
	commitErr error
}

func (t *failCommitTx) Commit(ctx context.Context) error {
	_ = t.Tx.Rollback(ctx)
	return t.commitErr
}

type failNextFinishCommitTx struct {
	pgx.Tx
	commitErr error
	hitFinish bool
	armed     *bool
}

func (t *failNextFinishCommitTx) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	if *t.armed && strings.Contains(sql, "UPDATE decisions SET status=$2, result=$3, finished_at=clock_timestamp()") {
		t.hitFinish = true
	}
	return t.Tx.Exec(ctx, sql, args...)
}

func (t *failNextFinishCommitTx) Commit(ctx context.Context) error {
	if t.hitFinish && *t.armed {
		*t.armed = false
		_ = t.Tx.Rollback(ctx)
		return t.commitErr
	}
	return t.Tx.Commit(ctx)
}
