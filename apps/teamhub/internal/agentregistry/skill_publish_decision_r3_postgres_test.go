package agentregistry

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"sync"
	"testing"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func resealSkillPublishDecisionJSON(t *testing.T, viewJSON json.RawMessage, req typedcard.AgentSkillPublishRequest) (json.RawMessage, string) {
	t.Helper()
	raw := mustMarshalSkillPublishRequest(t, req)
	digest, err := typedcard.ComputeDecisionPayloadDigest(typedcard.DecisionKindAgentChange, viewJSON, raw)
	if err != nil {
		t.Fatalf("ComputeDecisionPayloadDigest: %v", err)
	}
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil {
		t.Fatal(err)
	}
	obj["payload_digest"] = digest
	obj["trigger_source"] = typedcard.TriggerSourceForeground
	sealed, err := json.Marshal(obj)
	if err != nil {
		t.Fatal(err)
	}
	return sealed, digest
}

func (f *pgSkillPublishFixture) createLegacyBaseApprovedSkillDecision(t *testing.T, opID string) (string, []typedcard.StagedSkillFileRef, typedcard.AgentSkillPublishRequest) {
	t.Helper()
	ctx := t.Context()
	pkg := makeTestSkillPackage(t)
	_, _, refs, pkgSHA := stageLegacyBaseSkillObjects(t, f.artifacts)
	publishReq := typedcard.AgentSkillPublishRequest{
		AgentManagementID: f.agentMgmtID,
		OperationID:       opID,
		Action:            "install",
		Source:            "https://github.com/acme/skills/demo-skill",
		PackageSHA256:     pkgSHA,
		StagedFiles:       refs,
	}
	hash := sha256.Sum256([]byte(f.roomID + "\x00" + opID + "\x00" + pkgSHA))
	created, err := f.cards.CreateDecision(ctx, f.roomID, f.agentMgmtID, "skill-publish-"+opID, hash[:], typedcard.DecisionCommand{
		DeciderActorID: f.sponsorActorID,
		AgentChange: &typedcard.AgentChangeDecision{
			View: typedcard.AgentChangeView{
				Action:    typedcard.AgentChangeActionSkillInstall,
				AgentName: "Nova",
				Changes:   []typedcard.AgentChange{},
				SkillReview: &typedcard.AgentSkillReviewView{
					Action:             "install",
					SkillName:          pkg.Name,
					Description:        pkg.Description,
					ManifestVersion:    "1.0.0",
					Source:             publishReq.Source,
					AllowedTools:       []string{},
					AllowedToolsStatus: "none",
					PackageSHA256:      pkgSHA,
					FileCount:          len(refs),
				},
			},
			Request: typedcard.AgentChangeRequest{SkillPublish: &publishReq},
		},
	})
	if err != nil {
		t.Fatalf("CreateDecision(legacy BASE): %v", err)
	}
	if _, err := f.cards.DecideDecision(ctx, f.accountID, created.DecisionID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	}); err != nil {
		t.Fatalf("DecideDecision(approve legacy BASE): %v", err)
	}
	return created.DecisionID, refs, publishReq
}

func TestSkillPublishDecisionPostgresR3SameTenantBatchSwap(t *testing.T) {
	pool := setupIsolatedSkillPublishPool(t)
	ctx := t.Context()
	artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
	if err != nil {
		t.Fatal(err)
	}
	f := newPGSkillPublishFixture(t, pool, artifacts, "r3_swap")

	// Decision B has an unstaged/in-flight decision-bound batch in the SAME tenant
	// (not yet committed to any DB row).
	pkgB := makeTestSkillPackage(t)
	decBUncommitted := typedcard.NewDecisionID()
	refsB, err := f.agents.StageSkillPackageFiles(ctx, f.tenantID, decBUncommitted, pkgB)
	if err != nil {
		t.Fatalf("StageSkillPackageFiles(decB): %v", err)
	}
	pkgBSHA := hex.EncodeToString(pkgB.SHA256[:])

	// Decision A is created and approved in the SAME tenant.
	decA, _, _ := f.createApprovedSkillDecision(t, "op_same_ten_swap")
	var viewA json.RawMessage
	if err := pool.QueryRow(ctx, `SELECT view FROM decisions WHERE id=$1`, decA).Scan(&viewA); err != nil {
		t.Fatal(err)
	}

	swappedReq := typedcard.AgentSkillPublishRequest{
		AgentManagementID: f.agentMgmtID,
		OperationID:       "op_same_ten_swap",
		Action:            "install",
		Source:            "https://github.com/acme/skills/demo-skill",
		PackageSHA256:     pkgBSHA,
		StagedFiles:       refsB,
	}
	sealedSwappedReq, swappedDigest := resealSkillPublishDecisionJSON(t, viewA, swappedReq)

	t.Run("re-sealing ONLY request fails payload lock and deletes 0/2 of Decision B blobs", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `UPDATE decisions SET request=$2::jsonb WHERE id=$1`, decA, sealedSwappedReq); err != nil {
			t.Fatal(err)
		}
		if _, err := f.cards.RunDecision(ctx, decA); err != nil {
			t.Fatalf("RunDecision(request-only reseal): %v", err)
		}
		var status string
		if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decA).Scan(&status); err != nil {
			t.Fatal(err)
		}
		if status != "failed" {
			t.Fatalf("decA status = %q, want failed", status)
		}
		// Direct CleanupSkillPublishDecision must ALSO reject due to approved answer mismatch + decB key binding.
		if outcome, err := f.agents.CleanupSkillPublishDecision(ctx, f.tenantID, decA, "failed", sealedSwappedReq); err != nil || outcome != typedcard.DecisionCleanupOutcomeSkipped {
			t.Fatalf("CleanupSkillPublishDecision = (%q, %v), want (skipped, nil)", outcome, err)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refsB[0].ObjectKey, refsB[1].ObjectKey); remaining != 2 {
			t.Fatalf("Decision B blobs deleted by request-only reseal: %d / 2 remain, want 2 / 2 INTACT", remaining)
		}
	})

	t.Run("re-sealing BOTH request AND answer STILL blocks publish AND deletes 0/2 of Decision B blobs", func(t *testing.T) {
		answerJSON, err := json.Marshal(map[string]any{
			"decision":                "approve",
			"approved_payload_digest": swappedDigest,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='approved', finished_at=NULL, result=NULL, request=$2::jsonb, answer=$3::jsonb WHERE id=$1`,
			decA, sealedSwappedReq, answerJSON); err != nil {
			t.Fatal(err)
		}
		if _, err := f.cards.RunDecision(ctx, decA); err != nil {
			t.Fatalf("RunDecision(request+answer reseal): %v", err)
		}
		var status string
		if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decA).Scan(&status); err != nil {
			t.Fatal(err)
		}
		if status != "failed" {
			t.Fatalf("decA status = %q, want failed", status)
		}
		var manifestCount int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM skill_manifests sm JOIN skills s ON s.skill_id=sm.skill_id WHERE s.tenant_id=$1`, f.tenantID).Scan(&manifestCount); err != nil {
			t.Fatal(err)
		}
		if manifestCount != 0 {
			t.Fatalf("Decision A published %d manifests from Decision B's batch, want 0", manifestCount)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refsB[0].ObjectKey, refsB[1].ObjectKey); remaining != 2 {
			t.Fatalf("Decision B blobs deleted by request+answer reseal: %d / 2 remain, want 2 / 2 INTACT", remaining)
		}
	})

	t.Run("expired decision with NULL answer cleans up its own bound blobs cleanly", func(t *testing.T) {
		decExp, refsExp, _ := f.createPendingSkillDecision(t, "op_expire_clean")
		if _, err := pool.Exec(ctx, `UPDATE decisions SET expires_at=clock_timestamp() - interval '1 minute' WHERE id=$1`, decExp); err != nil {
			t.Fatal(err)
		}
		expired, wait, err := f.cards.ExpireDecision(ctx, decExp)
		if err != nil || !expired || wait != 0 {
			t.Fatalf("ExpireDecision = (%v, %v, %v), want (true, 0, nil)", expired, wait, err)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refsExp[0].ObjectKey, refsExp[1].ObjectKey); remaining != 0 {
			t.Fatalf("expired decision leaked %d / 2 staged blobs", remaining)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refsB[0].ObjectKey, refsB[1].ObjectKey); remaining != 2 {
			t.Fatalf("Decision B blobs disturbed by sibling expiry: %d / 2 remain", remaining)
		}
		// DeleteStagedSkillPackageFiles on real PG17 preserves live pending decision blobs
		// and deletes uncommitted rollback blobs cleanly.
		decLive, refsLive, _ := f.createPendingSkillDecision(t, "op_live_pending")
		f.agents.DeleteStagedSkillPackageFiles(ctx, f.tenantID, decLive, refsLive)
		if remaining := countReadableStagedObjects(t, artifacts, refsLive[0].ObjectKey, refsLive[1].ObjectKey); remaining != 2 {
			t.Fatalf("DeleteStagedSkillPackageFiles deleted live pending decision blobs: %d / 2 remain", remaining)
		}
		f.agents.DeleteStagedSkillPackageFiles(ctx, f.tenantID, decBUncommitted, refsB)
		if remaining := countReadableStagedObjects(t, artifacts, refsB[0].ObjectKey, refsB[1].ObjectKey); remaining != 0 {
			t.Fatalf("DeleteStagedSkillPackageFiles leaked uncommitted blobs on PG17: %d / 2 remain", remaining)
		}
	})
}

func TestSkillPublishDecisionPostgresR3FinishDecisionRaceReconciliation(t *testing.T) {
	pool := setupIsolatedSkillPublishPool(t)
	ctx := t.Context()

	t.Run("deterministic post-commit upload before racing finishDecision(failed) reconciles to succeeded", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r3_reconcile")
		decisionID, refs, publishReq := f.createApprovedSkillDecision(t, "op_race_det")

		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='executing' WHERE id=$1`, decisionID); err != nil {
			t.Fatal(err)
		}
		pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
		if err != nil {
			t.Fatalf("loadVerifiedStagedSkillPackage: %v", err)
		}

		// Executor A commits skill_manifests + command_replays while decision is still executing.
		if _, referenced, err := f.agents.uploadAgentSkillPackageTx(
			ctx,
			SponsorSkillUploadCaller(f.accountID),
			f.tenantID,
			f.agentActorID,
			"skill-confirm:"+decisionID,
			pkg,
			storedFiles,
			SkillPackageUploadOptions{ConfirmDecisionID: decisionID},
		); err != nil || !referenced {
			t.Fatalf("Executor A uploadAgentSkillPackageTx = (referenced=%v, err=%v)", referenced, err)
		}

		// Racing Executor B uses a failing executor to drive finishDecision("failed") while decision is still executing.
		cardsB := typedcard.New(pool)
		cardsB.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, typedcard.ClaimedDecision) (typedcard.DecisionResult, error) {
				return typedcard.DecisionResult{Status: "failed", Outcome: "stale concurrent failure"}, nil
			},
		})
		cardsB.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		cardsB.RegisterDecisionFailureReconciler(typedcard.DecisionKindAgentChange, f.agents.ReconcileCommittedSkillPublishInTx)

		if _, err := cardsB.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("Executor B RunDecision: %v", err)
		}

		var finalStatus string
		if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&finalStatus); err != nil {
			t.Fatal(err)
		}
		if finalStatus != "succeeded" {
			t.Fatalf("final decisions.status = %q, want succeeded (reconciled inside finishDecision tx)", finalStatus)
		}
		var manifestCount, replayCount int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM skill_manifests sm JOIN skills s ON s.skill_id=sm.skill_id WHERE s.tenant_id=$1`, f.tenantID).Scan(&manifestCount); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM command_replays WHERE key=$1 AND state='completed'`, "skill-confirm:"+decisionID).Scan(&replayCount); err != nil {
			t.Fatal(err)
		}
		if manifestCount != 1 || replayCount != 1 {
			t.Fatalf("manifestCount=%d replayCount=%d, want (1, 1)", manifestCount, replayCount)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", remaining)
		}
	})

	t.Run("concurrent lock-wait barrier between uploadAgentSkillPackageTx and failing RunDecision preserves atomic consistency", func(t *testing.T) {
		for iter := range 5 {
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, fmt.Sprintf("r3_conc_%d", iter))
			decisionID, refs, publishReq := f.createApprovedSkillDecision(t, fmt.Sprintf("op_conc_%d", iter))

			if _, err := pool.Exec(ctx, `UPDATE decisions SET status='executing' WHERE id=$1`, decisionID); err != nil {
				t.Fatal(err)
			}
			pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
			if err != nil {
				t.Fatalf("loadVerifiedStagedSkillPackage: %v", err)
			}

			cardsB := typedcard.New(pool)
			cardsB.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
				Rerun: true,
				Run: func(context.Context, typedcard.ClaimedDecision) (typedcard.DecisionResult, error) {
					return typedcard.DecisionResult{Status: "failed", Outcome: "concurrent failing worker"}, nil
				},
			})
			cardsB.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
			cardsB.RegisterDecisionFailureReconciler(typedcard.DecisionKindAgentChange, f.agents.ReconcileCommittedSkillPublishInTx)

			start := make(chan struct{})
			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				<-start
				_, _, _ = f.agents.uploadAgentSkillPackageTx(
					ctx,
					SponsorSkillUploadCaller(f.accountID),
					f.tenantID,
					f.agentActorID,
					"skill-confirm:"+decisionID,
					pkg,
					storedFiles,
					SkillPackageUploadOptions{ConfirmDecisionID: decisionID},
				)
			}()
			go func() {
				defer wg.Done()
				<-start
				_, _ = cardsB.RunDecision(ctx, decisionID)
			}()
			close(start)
			wg.Wait()

			var finalStatus string
			if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&finalStatus); err != nil {
				t.Fatal(err)
			}
			// If upload won while cardsB failed before claiming, let normal RunDecision finish executing -> succeeded.
			if finalStatus == "executing" {
				if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
					t.Fatalf("iter %d settle RunDecision: %v", iter, err)
				}
				if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&finalStatus); err != nil {
					t.Fatal(err)
				}
			}
			var manifestCount, replayCount int
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM skill_manifests sm JOIN skills s ON s.skill_id=sm.skill_id WHERE s.tenant_id=$1`, f.tenantID).Scan(&manifestCount); err != nil {
				t.Fatal(err)
			}
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM command_replays WHERE key=$1 AND state='completed'`, "skill-confirm:"+decisionID).Scan(&replayCount); err != nil {
				t.Fatal(err)
			}
			blobs := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey)
			switch finalStatus {
			case "succeeded":
				if manifestCount != 1 || replayCount != 1 || blobs != 2 {
					t.Fatalf("iter %d inconsistent succeeded state: manifests=%d replays=%d blobs=%d/2", iter, manifestCount, replayCount, blobs)
				}
			case "failed":
				if manifestCount != 0 || replayCount != 0 || blobs != 0 {
					t.Fatalf("iter %d inconsistent failed state: manifests=%d replays=%d blobs=%d/2", iter, manifestCount, replayCount, blobs)
				}
			default:
				t.Fatalf("iter %d unexpected final status %q", iter, finalStatus)
			}
		}
	})
}

func TestSkillPublishDecisionPostgresR3LegacyBaseAndRollingUpgrade(t *testing.T) {
	pool := setupIsolatedSkillPublishPool(t)
	ctx := t.Context()

	t.Run("R3-P1-3 legacy BASE approved decision executes to succeeded with 2/2 readable files", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r3_base_ok")
		decisionID, refs, _ := f.createLegacyBaseApprovedSkillDecision(t, "op_base_ok")

		if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("RunDecision(legacy BASE): %v", err)
		}
		var status string
		var resultRaw json.RawMessage
		if err := pool.QueryRow(ctx, `SELECT status, result FROM decisions WHERE id=$1`, decisionID).Scan(&status, &resultRaw); err != nil {
			t.Fatal(err)
		}
		if status != "succeeded" {
			t.Fatalf("legacy BASE decision status = %q (result=%s), want succeeded", status, string(resultRaw))
		}
		var stored struct {
			Data struct {
				SkillID         string `json:"skill_id"`
				ManifestVersion string `json:"manifest_version"`
			} `json:"data"`
		}
		if err := json.Unmarshal(resultRaw, &stored); err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{"SKILL.md", "helper.sh"} {
			file, err := f.agents.GetSkillManifestFile(ctx, f.tenantID, f.sponsorActorID, stored.Data.SkillID, stored.Data.ManifestVersion, path)
			if err != nil || file.ContentBase64 == "" {
				t.Fatalf("GetSkillManifestFile(%s) = (len=%d, err=%v)", path, len(file.ContentBase64), err)
			}
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("legacy published blobs = %d / 2, want 2 / 2", remaining)
		}
	})

	t.Run("R3-P1-3 legacy BASE committed upload recovers succeeded on finishDecision retry", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r3_base_retry")
		decisionID, refs, publishReq := f.createLegacyBaseApprovedSkillDecision(t, "op_base_retry")

		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='executing' WHERE id=$1`, decisionID); err != nil {
			t.Fatal(err)
		}
		pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
		if err != nil {
			t.Fatalf("loadVerifiedStagedSkillPackage(legacy BASE): %v", err)
		}
		if _, referenced, err := f.agents.uploadAgentSkillPackageTx(
			ctx,
			SponsorSkillUploadCaller(f.accountID),
			f.tenantID,
			f.agentActorID,
			"skill-confirm:"+decisionID,
			pkg,
			storedFiles,
			SkillPackageUploadOptions{ConfirmDecisionID: decisionID},
		); err != nil || !referenced {
			t.Fatalf("legacy uploadAgentSkillPackageTx = (referenced=%v, err=%v)", referenced, err)
		}
		// Simulate Sponsor losing account_id before retry after finishDecision hit 40001.
		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id=NULL WHERE id=$1`, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("retry RunDecision(legacy BASE committed): %v", err)
		}
		var status string
		var resultRaw json.RawMessage
		if err := pool.QueryRow(ctx, `SELECT status, result FROM decisions WHERE id=$1`, decisionID).Scan(&status, &resultRaw); err != nil {
			t.Fatal(err)
		}
		if status != "succeeded" {
			t.Fatalf("retry status = %q (result=%s), want succeeded", status, string(resultRaw))
		}
		var stored struct {
			Data struct {
				Replayed bool `json:"replayed"`
			} `json:"data"`
		}
		if err := json.Unmarshal(resultRaw, &stored); err != nil || !stored.Data.Replayed {
			t.Fatalf("expected replayed=true in recovered result, got %s (err=%v)", string(resultRaw), err)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("legacy committed blobs = %d / 2, want 2 / 2 INTACT", remaining)
		}
	})

	t.Run("R3-P1-3 legacy BASE terminal failed decision cleans up 0/2 orphaned blobs", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r3_base_fail")
		decisionID, refs, _ := f.createLegacyBaseApprovedSkillDecision(t, "op_base_fail")
		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id=NULL WHERE id=$1`, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("RunDecision(legacy BASE fail): %v", err)
		}
		var status string
		if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&status); err != nil {
			t.Fatal(err)
		}
		if status != "failed" {
			t.Fatalf("status = %q, want failed", status)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 legacy BASE blobs remain after failed cleanup", remaining)
		}
	})

	t.Run("R3-P2-1 newly staged decision-bound keys pass unmodified BASE grammar and GetSkillManifestFile", func(t *testing.T) {
		baseKeyPattern := regexp.MustCompile(`^object_[a-f0-9]{32}$`)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r3_rolling")
		decisionID, refs, _ := f.createApprovedSkillDecision(t, "op_r3_rolling")
		for _, ref := range refs {
			if len(ref.ObjectKey) != 39 || !baseKeyPattern.MatchString(ref.ObjectKey) {
				t.Fatalf("staged key %q (len=%d) violates unmodified BASE pattern %s", ref.ObjectKey, len(ref.ObjectKey), baseKeyPattern.String())
			}
			if err := artifactstore.ValidateDecisionBoundStagedSkillKey(f.tenantID, decisionID, ref.ObjectKey); err != nil {
				t.Fatalf("ValidateDecisionBoundStagedSkillKey(%q) = %v", ref.ObjectKey, err)
			}
		}
		if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("RunDecision(r3 rolling): %v", err)
		}
		var status string
		var resultRaw json.RawMessage
		if err := pool.QueryRow(ctx, `SELECT status, result FROM decisions WHERE id=$1`, decisionID).Scan(&status, &resultRaw); err != nil {
			t.Fatal(err)
		}
		if status != "succeeded" {
			t.Fatalf("status = %q (result=%s), want succeeded", status, string(resultRaw))
		}
		var stored struct {
			Data struct {
				SkillID         string `json:"skill_id"`
				ManifestVersion string `json:"manifest_version"`
			} `json:"data"`
		}
		if err := json.Unmarshal(resultRaw, &stored); err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{"SKILL.md", "helper.sh"} {
			file, err := f.agents.GetSkillManifestFile(ctx, f.tenantID, f.sponsorActorID, stored.Data.SkillID, stored.Data.ManifestVersion, path)
			if err != nil || file.ContentBase64 == "" {
				t.Fatalf("GetSkillManifestFile(%s) = (len=%d, err=%v)", path, len(file.ContentBase64), err)
			}
		}
	})
}
