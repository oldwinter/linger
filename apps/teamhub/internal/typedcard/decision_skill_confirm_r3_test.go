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
	"github.com/jackc/pgx/v5/pgtype"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

type statusLockFakeTx struct {
	pgx.Tx
	db *lockOrderFakeDB
}

func (t *statusLockFakeTx) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	if strings.Contains(sql, "SELECT status FROM decisions WHERE id=$1 FOR UPDATE") {
		snap := t.db.snapshot()
		return &singleStringFakeRow{value: snap.status}
	}
	return t.Tx.QueryRow(ctx, sql, args...)
}

type singleStringFakeRow struct {
	value string
}

func (r *singleStringFakeRow) Scan(dest ...any) error {
	*(dest[0].(*string)) = r.value
	return nil
}

func TestDecisionIDValidationAndFailureReconcilerInFinishDecision(t *testing.T) {
	t.Parallel()

	t.Run("NewDecisionID matches canonical decision ID grammar and CreateDecision rejects malformed DecisionID", func(t *testing.T) {
		id := NewDecisionID()
		if !decisionIDPattern.MatchString(id) {
			t.Fatalf("NewDecisionID() = %q, does not match %s", id, decisionIDPattern.String())
		}
		svc := &Service{}
		digest := strings.Repeat("a", 64)
		_, err := svc.CreateDecision(t.Context(), "room_1", "agent_mgmt_1", "idem-1", []byte("hash"), DecisionCommand{
			DecisionID:     "bad_decision_id",
			DeciderActorID: "actor_human",
			AgentChange: &AgentChangeDecision{
				View: AgentChangeView{
					Action:    AgentChangeActionSkillInstall,
					AgentName: "Nova",
					Changes:   []AgentChange{},
					SkillReview: &AgentSkillReviewView{
						Action:             "install",
						SkillName:          "demo",
						ManifestVersion:    "1.0.0",
						Source:             "https://github.com/acme/skills/demo",
						AllowedTools:       []string{},
						AllowedToolsStatus: "none",
						PackageSHA256:      digest,
						FileCount:          1,
					},
				},
				Request: AgentChangeRequest{
					SkillPublish: &AgentSkillPublishRequest{
						AgentManagementID: "agent_mgmt_1",
						OperationID:       "op-bad-id",
						Action:            "install",
						Source:            "https://github.com/acme/skills/demo",
						PackageSHA256:     digest,
						StagedFiles: []StagedSkillFileRef{
							{Path: "SKILL.md", MediaType: "text/markdown", SizeBytes: 10, SHA256Hex: digest, ObjectKey: "object_0123456789abcdef0123456789abcdef"},
						},
					},
				},
			},
		})
		if !errors.Is(err, ErrInvalid) {
			t.Fatalf("CreateDecision(malformed DecisionID) err = %v, want ErrInvalid", err)
		}
	})

	newExecutingSkillState := func(t *testing.T, artifacts *artifactstore.LocalStore) (*fakeDecisionState, string, string) {
		t.Helper()
		decisionID := NewDecisionID()
		key1, err := artifactstore.NewDecisionBoundStagedSkillKey("tenant_1", decisionID)
		if err != nil {
			t.Fatal(err)
		}
		key2, err := artifactstore.NewDecisionBoundStagedSkillKey("tenant_1", decisionID)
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
				OperationID:       "op-reconcile",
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
		answerJSON, err := json.Marshal(decisionAnswer{
			Decision:              "approve",
			ApprovedPayloadDigest: payloadDigest,
		})
		if err != nil {
			t.Fatal(err)
		}
		return &fakeDecisionState{
			id:               decisionID,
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

	t.Run("failure reconciler promotes racing failed completion to succeeded inside locked tx", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newExecutingSkillState(t, artifacts)
		db := newLockOrderFakeDB(t, state)
		svc := &Service{
			txBeginner: func(ctx context.Context) (pgx.Tx, error) {
				tx, beginErr := db.begin(ctx)
				if beginErr != nil {
					return nil, beginErr
				}
				return &statusLockFakeTx{Tx: tx, db: db}, nil
			},
		}
		svc.RegisterDecisionExecutor(DecisionKindAgentChange, DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, ClaimedDecision) (DecisionResult, error) {
				return DecisionResult{Status: "failed", Outcome: "stale failing executor"}, nil
			},
		})
		cleanupCalls := 0
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(context.Context, string, string, string, json.RawMessage) {
			cleanupCalls++
		})
		reconcilerCalls := 0
		svc.RegisterDecisionFailureReconciler(DecisionKindAgentChange, func(_ context.Context, tx pgx.Tx, claim ClaimedDecision) (DecisionResult, bool, error) {
			reconcilerCalls++
			if tx == nil || claim.ID != state.id {
				t.Fatalf("unexpected reconciler args: tx=%v id=%q", tx, claim.ID)
			}
			return DecisionResult{
				Status: "succeeded",
				Data: map[string]any{
					"skill_id":         "skill_reconciled_1",
					"name":             "demo",
					"manifest_version": "1.0.0",
					"binding_version":  1,
					"replayed":         true,
				},
			}, true, nil
		})

		if _, err := svc.RunDecision(t.Context(), state.id); err != nil {
			t.Fatalf("RunDecision error: %v", err)
		}
		if snap := db.snapshot(); snap.status != "succeeded" {
			t.Fatalf("decision status = %q, want succeeded after reconciler promotion", snap.status)
		}
		if reconcilerCalls != 1 || cleanupCalls != 0 {
			t.Fatalf("reconcilerCalls=%d cleanupCalls=%d, want (1, 0)", reconcilerCalls, cleanupCalls)
		}
		for _, key := range []string{key1, key2} {
			rc, openErr := artifacts.Open(t.Context(), key)
			if openErr != nil {
				t.Fatalf("reconciled live blob %q missing: %v", key, openErr)
			}
			_ = rc.Close()
		}
	})

	t.Run("failure reconciler DB error aborts finishDecision without deleting staged blobs", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newExecutingSkillState(t, artifacts)
		db := newLockOrderFakeDB(t, state)
		svc := &Service{
			txBeginner: func(ctx context.Context) (pgx.Tx, error) {
				tx, beginErr := db.begin(ctx)
				if beginErr != nil {
					return nil, beginErr
				}
				return &statusLockFakeTx{Tx: tx, db: db}, nil
			},
		}
		reconcileErr := errors.New("temporary replay lookup error")
		svc.RegisterDecisionExecutor(DecisionKindAgentChange, DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, ClaimedDecision) (DecisionResult, error) {
				return DecisionResult{Status: "failed", Outcome: "stale failure"}, nil
			},
		})
		cleanupCalls := 0
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(context.Context, string, string, string, json.RawMessage) {
			cleanupCalls++
		})
		svc.RegisterDecisionFailureReconciler(DecisionKindAgentChange, func(context.Context, pgx.Tx, ClaimedDecision) (DecisionResult, bool, error) {
			return DecisionResult{}, false, reconcileErr
		})

		if _, err := svc.RunDecision(t.Context(), state.id); !errors.Is(err, reconcileErr) {
			t.Fatalf("RunDecision err = %v, want %v", err, reconcileErr)
		}
		if snap := db.snapshot(); snap.status != "executing" || cleanupCalls != 0 {
			t.Fatalf("status=%q cleanupCalls=%d, want (executing, 0)", snap.status, cleanupCalls)
		}
		for _, key := range []string{key1, key2} {
			rc, openErr := artifacts.Open(t.Context(), key)
			if openErr != nil {
				t.Fatalf("staged blob %q missing after reconciler error: %v", key, openErr)
			}
			_ = rc.Close()
		}
	})
}
