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
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

type statusLockFakeTx struct {
	pgx.Tx
	db                *lockOrderFakeDB
	pendingClaimToken string
}

func (t *statusLockFakeTx) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	if strings.Contains(sql, "UPDATE decisions SET status='executing'") && len(args) >= 2 {
		tag, err := t.Tx.Exec(ctx, sql, args...)
		if err == nil {
			if token, ok := args[1].(string); ok {
				t.pendingClaimToken = token
			}
		}
		return tag, err
	}
	if strings.Contains(sql, "AND coalesce(result->>'claim_token', '')=$4") && len(args) >= 4 {
		snap := t.db.snapshot()
		var stored struct {
			ClaimToken string `json:"claim_token"`
		}
		_ = json.Unmarshal(snap.result, &stored)
		wantToken, _ := args[3].(string)
		if stored.ClaimToken != wantToken {
			return pgconn.NewCommandTag("UPDATE 0"), nil
		}
	}
	return t.Tx.Exec(ctx, sql, args...)
}

func (t *statusLockFakeTx) Commit(ctx context.Context) error {
	if err := t.Tx.Commit(ctx); err != nil {
		return err
	}
	if t.pendingClaimToken != "" {
		raw, _ := json.Marshal(map[string]any{"claim_token": t.pendingClaimToken})
		t.db.stateMu.Lock()
		t.db.state.result = raw
		t.db.stateMu.Unlock()
	}
	return nil
}

func (t *statusLockFakeTx) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	if strings.Contains(sql, "SELECT status, coalesce(result->>'claim_token', ''), view, request, answer FROM decisions WHERE id=$1 FOR UPDATE") {
		snap := t.db.snapshot()
		var claimToken string
		if len(snap.result) > 0 {
			var res struct {
				ClaimToken string `json:"claim_token"`
			}
			_ = json.Unmarshal(snap.result, &res)
			claimToken = res.ClaimToken
		}
		return &decisionLockFakeRow{
			status:     snap.status,
			claimToken: claimToken,
			view:       snap.view,
			request:    snap.request,
			answer:     snap.answer,
		}
	}
	return t.Tx.QueryRow(ctx, sql, args...)
}

type decisionLockFakeRow struct {
	status     string
	claimToken string
	view       json.RawMessage
	request    json.RawMessage
	answer     json.RawMessage
}

func (r *decisionLockFakeRow) Scan(dest ...any) error {
	*(dest[0].(*string)) = r.status
	*(dest[1].(*string)) = r.claimToken
	*(dest[2].(*json.RawMessage)) = r.view
	*(dest[3].(*json.RawMessage)) = r.request
	*(dest[4].(*json.RawMessage)) = r.answer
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
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(context.Context, string, string, string, json.RawMessage) (DecisionCleanupOutcome, error) {
			cleanupCalls++
			return DecisionCleanupOutcomeCleaned, nil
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
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(context.Context, string, string, string, json.RawMessage) (DecisionCleanupOutcome, error) {
			cleanupCalls++
			return DecisionCleanupOutcomeCleaned, nil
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

	t.Run("R4-P2-1 empty {} answer fails VerifyApprovedDecisionPayloadLock and skips execution and failed cleanup", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newExecutingSkillState(t, artifacts)
		state.answer = []byte(`{}`)
		for _, badAnswer := range [][]byte{nil, []byte(`{}`), []byte(`{"decision":"deny"}`), []byte(`{"decision":"approve"}`)} {
			if err := VerifyApprovedDecisionPayloadLock(DecisionKindAgentChange, state.view, state.request, badAnswer); !errors.Is(err, ErrPayloadDigestMismatch) {
				t.Fatalf("VerifyApprovedDecisionPayloadLock(%s) = %v, want ErrPayloadDigestMismatch", string(badAnswer), err)
			}
		}
		db := newLockOrderFakeDB(t, state)
		svc := &Service{txBeginner: db.begin}
		execCalls := 0
		svc.RegisterDecisionExecutor(DecisionKindAgentChange, DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, ClaimedDecision) (DecisionResult, error) {
				execCalls++
				return DecisionResult{Status: "succeeded"}, nil
			},
		})
		cleanupCalls := 0
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(context.Context, string, string, string, json.RawMessage) (DecisionCleanupOutcome, error) {
			cleanupCalls++
			return DecisionCleanupOutcomeCleaned, nil
		})
		if _, err := svc.RunDecision(t.Context(), state.id); err != nil {
			t.Fatalf("RunDecision(empty answer): %v", err)
		}
		if snap := db.snapshot(); snap.status != "failed" || execCalls != 0 || cleanupCalls != 0 {
			t.Fatalf("got status=%q execCalls=%d cleanupCalls=%d, want (failed, 0, 0)", snap.status, execCalls, cleanupCalls)
		}
		for _, key := range []string{key1, key2} {
			rc, openErr := artifacts.Open(t.Context(), key)
			if openErr != nil {
				t.Fatalf("blob %q deleted despite {} answer: %v", key, openErr)
			}
			_ = rc.Close()
		}
	})

	t.Run("R4-P2-2 retryable cleanup error retries on RunDecision and SweepPendingSkillPublishCleanups while succeeded never cleans", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		state, key1, key2 := newExecutingSkillState(t, artifacts)
		db := newLockOrderFakeDB(t, state)
		svc := &Service{txBeginner: db.begin}
		svc.RegisterDecisionExecutor(DecisionKindAgentChange, DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, ClaimedDecision) (DecisionResult, error) {
				return DecisionResult{Status: "failed", Outcome: "name conflict"}, nil
			},
		})
		lockErr := errors.New("lock timeout 55P03")
		failCleanup := true
		cleanupCalls := 0
		svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(ctx context.Context, _, _, _ string, raw json.RawMessage) (DecisionCleanupOutcome, error) {
			cleanupCalls++
			if failCleanup {
				return DecisionCleanupOutcomeSkipped, lockErr
			}
			var req AgentChangeRequest
			if json.Unmarshal(raw, &req) == nil && req.SkillPublish != nil {
				for _, f := range req.SkillPublish.StagedFiles {
					_ = artifacts.Delete(ctx, f.ObjectKey)
				}
			}
			return DecisionCleanupOutcomeCleaned, nil
		})

		// First RunDecision commits failed, hands off notice, and returns retryable cleanup error.
		if _, err := svc.RunDecision(t.Context(), state.id); !errors.Is(err, lockErr) || !errors.Is(err, ErrDecisionCleanupDeferred) {
			t.Fatalf("first RunDecision err = %v, want ErrDecisionCleanupDeferred wrapping %v", err, lockErr)
		}
		if snap := db.snapshot(); snap.status != "failed" {
			t.Fatalf("status = %q, want failed", snap.status)
		}
		// Release lock and retry via SweepPendingSkillPublishCleanups -> cleans 2/2 -> 0/2!
		failCleanup = false
		stats, err := svc.SweepPendingSkillPublishCleanups(t.Context())
		if err != nil || stats.Cleaned != 1 || stats.Reconciled != 0 || stats.Skipped != 0 || stats.Deferred != 0 {
			t.Fatalf("SweepPendingSkillPublishCleanups = (%+v, %v), want ({Cleaned:1}, nil)", stats, err)
		}
		for _, key := range []string{key1, key2} {
			if _, openErr := artifacts.Open(t.Context(), key); openErr == nil {
				t.Fatalf("blob %q still exists after sweep retry", key)
			}
		}

		// Re-running RunDecision on an already-succeeded decision MUST NEVER run cleanup.
		state2, sk1, sk2 := newExecutingSkillState(t, artifacts)
		state2.status = "succeeded"
		db2 := newLockOrderFakeDB(t, state2)
		svc2 := &Service{txBeginner: db2.begin}
		succeededCleanupCalls := 0
		svc2.RegisterDecisionCleanup(DecisionKindAgentChange, func(context.Context, string, string, string, json.RawMessage) (DecisionCleanupOutcome, error) {
			succeededCleanupCalls++
			return DecisionCleanupOutcomeCleaned, nil
		})
		if _, err := svc2.RunDecision(t.Context(), state2.id); err != nil {
			t.Fatalf("RunDecision(succeeded): %v", err)
		}
		if succeededCleanupCalls != 0 {
			t.Fatalf("RunDecision(succeeded) invoked cleanup %d times, want 0", succeededCleanupCalls)
		}
		for _, key := range []string{sk1, sk2} {
			rc, openErr := artifacts.Open(t.Context(), key)
			if openErr != nil {
				t.Fatalf("succeeded blob %q missing: %v", key, openErr)
			}
			_ = rc.Close()
		}
	})

	t.Run("R5-P2-1 cleared or missing stored claim_token aborts finishDecision without mutating status reconciling or deleting blobs", func(t *testing.T) {
		for _, tc := range []struct {
			name          string
			mutatedResult json.RawMessage
		}{
			{name: "cleared NULL result", mutatedResult: nil},
			{name: "empty JSON object result", mutatedResult: json.RawMessage(`{}`)},
			{name: "replaced non-empty claim token", mutatedResult: json.RawMessage(`{"claim_token":"claim_other_worker"}`)},
		} {
			t.Run(tc.name, func(t *testing.T) {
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
				reconcilerCalls := 0
				cleanupCalls := 0
				svc.RegisterDecisionFailureReconciler(DecisionKindAgentChange, func(context.Context, pgx.Tx, ClaimedDecision) (DecisionResult, bool, error) {
					reconcilerCalls++
					return DecisionResult{}, false, nil
				})
				svc.RegisterDecisionCleanup(DecisionKindAgentChange, func(context.Context, string, string, string, json.RawMessage) (DecisionCleanupOutcome, error) {
					cleanupCalls++
					return DecisionCleanupOutcomeCleaned, nil
				})
				svc.RegisterDecisionExecutor(DecisionKindAgentChange, DecisionExecutor{
					Rerun: true,
					Run: func(context.Context, ClaimedDecision) (DecisionResult, error) {
						db.stateMu.Lock()
						db.state.result = tc.mutatedResult
						db.stateMu.Unlock()
						return DecisionResult{Status: "failed", Outcome: "stale failure after claim cleared"}, nil
					},
				})

				if _, err := svc.RunDecision(t.Context(), state.id); err != nil {
					t.Fatalf("RunDecision: %v", err)
				}
				if snap := db.snapshot(); snap.status != "executing" {
					t.Fatalf("status = %q, want executing (aborted finishDecision)", snap.status)
				}
				if reconcilerCalls != 0 || cleanupCalls != 0 {
					t.Fatalf("reconcilerCalls=%d cleanupCalls=%d, want (0, 0)", reconcilerCalls, cleanupCalls)
				}
				for _, key := range []string{key1, key2} {
					rc, openErr := artifacts.Open(t.Context(), key)
					if openErr != nil {
						t.Fatalf("staged blob %q missing after aborted finishDecision: %v", key, openErr)
					}
					_ = rc.Close()
				}
			})
		}
	})
}
