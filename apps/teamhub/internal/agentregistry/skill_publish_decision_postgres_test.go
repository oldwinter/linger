package agentregistry

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

func setupIsolatedSkillPublishPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := t.Context()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect control db: %v", err)
	}
	t.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("rand db suffix: %v", err)
	}
	dbName := "skill_pub_it_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create isolated test db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	testDBURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		t.Fatalf("testdb.WithDatabase(%s): %v", dbName, err)
	}
	if err := migrations.Up(ctx, testDBURL); err != nil {
		t.Fatalf("migrate isolated skill publish db: %v", err)
	}
	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		t.Fatalf("connect isolated skill publish db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

type pgSkillPublishFixture struct {
	pool           *pgxpool.Pool
	artifacts      *artifactstore.LocalStore
	agents         *Service
	cards          *typedcard.Service
	tenantID       string
	accountID      string
	sponsorActorID string
	agentActorID   string
	agentMgmtID    string
	roomID         string
}

func newPGSkillPublishFixture(t *testing.T, pool *pgxpool.Pool, artifacts *artifactstore.LocalStore, suffix string) *pgSkillPublishFixture {
	t.Helper()
	ctx := t.Context()
	f := &pgSkillPublishFixture{
		pool:           pool,
		artifacts:      artifacts,
		agents:         New(pool, artifacts, nil, nil, slog.New(slog.NewTextHandler(os.Stderr, nil))),
		cards:          typedcard.New(pool),
		tenantID:       "ten_sp_" + suffix,
		accountID:      "acc_sp_" + suffix,
		sponsorActorID: "act_sponsor_" + suffix,
		agentActorID:   "act_agent_" + suffix,
		agentMgmtID:    "agm_sp_" + suffix,
		roomID:         "room_sp_" + suffix,
	}
	f.cards.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
		Rerun: true,
		Run:   f.agents.RunAgentChangeDecision,
	})
	f.cards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
	f.cards.RegisterDecisionFailureReconciler(typedcard.DecisionKindAgentChange, f.agents.ReconcileCommittedSkillPublishInTx)

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`, f.accountID, "sponsor-"+suffix+"@example.test")
	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		($1, $2, 'human', 'Alice', $3, NULL),
		($4, $2, 'agent', 'Nova', NULL, $5)`,
		f.sponsorActorID, f.tenantID, f.accountID, f.agentActorID, "nova_"+suffix)
	mustExec(`INSERT INTO agent_registrations(
		actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
		created_by_actor_id, agent_type, represented_human_actor_id, user_artifact_owner_actor_id,
		computer_id, local_runtime_type, workspace_grant_id
	) VALUES ($1, $2, $3, 'active', 'Assist', 'test-model', $4, 'anotherme', $4, $4, 'comp_1', 'codex', 'grant_1')`,
		f.agentActorID, f.tenantID, f.agentMgmtID, f.sponsorActorID)
	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Direct Chat', $3)`,
		f.roomID, f.tenantID, f.sponsorActorID)
	for _, actor := range []string{f.sponsorActorID, f.agentActorID} {
		mustExec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
			VALUES ($1, $2, $3, 'member', $4, $5)`,
			f.roomID, f.tenantID, actor, f.sponsorActorID, "epoch_"+suffix+"_"+actor)
	}
	return f
}

func (f *pgSkillPublishFixture) createApprovedSkillDecision(t *testing.T, opID string) (string, []typedcard.StagedSkillFileRef, typedcard.AgentSkillPublishRequest) {
	t.Helper()
	decisionID, refs, publishReq := f.createPendingSkillDecision(t, opID)
	if _, err := f.cards.DecideDecision(t.Context(), f.accountID, decisionID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	}); err != nil {
		t.Fatalf("DecideDecision(approve): %v", err)
	}
	return decisionID, refs, publishReq
}

func (f *pgSkillPublishFixture) createPendingSkillDecision(t *testing.T, opID string) (string, []typedcard.StagedSkillFileRef, typedcard.AgentSkillPublishRequest) {
	t.Helper()
	ctx := t.Context()
	pkg := makeTestSkillPackage(t)
	decisionID := typedcard.NewDecisionID()
	refs, err := f.agents.StageSkillPackageFiles(ctx, f.tenantID, decisionID, pkg)
	if err != nil {
		t.Fatalf("StageSkillPackageFiles: %v", err)
	}
	pkgSHA := hex.EncodeToString(pkg.SHA256[:])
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
		DecisionID:     decisionID,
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
		t.Fatalf("CreateDecision: %v", err)
	}
	if created.DecisionID != decisionID {
		t.Fatalf("created DecisionID = %q, want pre-generated %q", created.DecisionID, decisionID)
	}
	return created.DecisionID, refs, publishReq
}

func TestSkillPublishDecisionPostgresR2StaleExecutorSerialization(t *testing.T) {
	pool := setupIsolatedSkillPublishPool(t)
	ctx := t.Context()

	t.Run("stale executor aborts when decision commits failed first leaving 0 manifests and 0/2 blobs", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "stale_first")
		decisionID, refs, publishReq := f.createApprovedSkillDecision(t, "op_stale_1")

		// Transition decision to executing (simulating Worker A claiming and loading staged files).
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='executing' WHERE id=$1`, decisionID); err != nil {
			t.Fatal(err)
		}
		pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
		if err != nil {
			t.Fatalf("loadVerifiedStagedSkillPackage: %v", err)
		}

		// Worker B commits terminal failed + runs post-commit cleanup.
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=clock_timestamp(), result='{"outcome":"failed"}'::jsonb WHERE id=$1`, decisionID); err != nil {
			t.Fatal(err)
		}

		// Concurrently run stale Worker A's uploadAgentSkillPackageTx AND Worker B's CleanupSkillPublishDecision!
		var wg sync.WaitGroup
		var staleErr error
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, _, staleErr = f.agents.uploadAgentSkillPackageTx(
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
			_, _ = f.agents.CleanupSkillPublishDecision(ctx, f.tenantID, decisionID, "failed", nil)
		}()
		wg.Wait()

		if !errors.Is(staleErr, errSkillPublishDecisionNotExecuting) {
			t.Fatalf("stale upload err = %v, want errSkillPublishDecisionNotExecuting", staleErr)
		}
		var manifestCount int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM skill_manifests sm JOIN skills s ON s.skill_id=sm.skill_id WHERE s.tenant_id=$1`, f.tenantID).Scan(&manifestCount); err != nil {
			t.Fatal(err)
		}
		if manifestCount != 0 {
			t.Fatalf("stale executor committed %d skill_manifests after decision failed, want 0", manifestCount)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 remain after failed cleanup", remaining)
		}
	})

	t.Run("committed publish before failed cleanup preserves 2/2 live Skill blobs", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "pub_first")
		decisionID, refs, publishReq := f.createApprovedSkillDecision(t, "op_pub_first")

		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='executing' WHERE id=$1`, decisionID); err != nil {
			t.Fatal(err)
		}
		pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
		if err != nil {
			t.Fatalf("loadVerifiedStagedSkillPackage: %v", err)
		}

		// Publish commits cleanly while decision is executing.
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
			t.Fatalf("uploadAgentSkillPackageTx = (referenced=%v, err=%v), want (true, nil)", referenced, err)
		}

		// Even if a separate path later marks the decision failed and invokes CleanupSkillPublishDecision,
		// Layer 2 sees the committed skill_manifests row and keeps 2/2 live blobs intact!
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=clock_timestamp(), result='{"outcome":"late fail"}'::jsonb WHERE id=$1`, decisionID); err != nil {
			t.Fatal(err)
		}
		if outcome, err := f.agents.CleanupSkillPublishDecision(ctx, f.tenantID, decisionID, "failed", nil); err != nil || outcome != typedcard.DecisionCleanupOutcomeReconciled {
			t.Fatalf("CleanupSkillPublishDecision = (%q, %v), want (reconciled, nil)", outcome, err)
		}

		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("live published Skill blobs corrupted: %d / 2 readable, want 2 / 2 INTACT", remaining)
		}
	})
}

func TestSkillPublishDecisionPostgresR2CrossTenantAndTamperedPayloadProtection(t *testing.T) {
	pool := setupIsolatedSkillPublishPool(t)
	ctx := t.Context()
	artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
	if err != nil {
		t.Fatal(err)
	}

	tenantA := newPGSkillPublishFixture(t, pool, artifacts, "ten_a")
	tenantB := newPGSkillPublishFixture(t, pool, artifacts, "ten_b")

	// Tenant B has an in-flight staged Skill package NOT YET committed to any DB table!
	pkgB := makeTestSkillPackage(t)
	decBUncommitted := typedcard.NewDecisionID()
	refsB, err := tenantB.agents.StageSkillPackageFiles(ctx, tenantB.tenantID, decBUncommitted, pkgB)
	if err != nil {
		t.Fatalf("Tenant B StageSkillPackageFiles: %v", err)
	}

	// Tenant A creates an approved Skill publish decision.
	decA, refsA, _ := tenantA.createApprovedSkillDecision(t, "op_ten_a_tamper")

	// Tamper Tenant A's stored request JSON in Postgres to point at Tenant B's in-flight staged blob!
	var origReq json.RawMessage
	if err := pool.QueryRow(ctx, `SELECT request FROM decisions WHERE id=$1`, decA).Scan(&origReq); err != nil {
		t.Fatal(err)
	}
	tamperedReq := strings.Replace(string(origReq), refsA[0].ObjectKey, refsB[0].ObjectKey, 1)
	if tamperedReq == string(origReq) {
		t.Fatal("failed to construct tampered request")
	}
	if _, err := pool.Exec(ctx, `UPDATE decisions SET request=$2::jsonb WHERE id=$1`, decA, tamperedReq); err != nil {
		t.Fatal(err)
	}

	// RunDecision triggers payload lock failure -> finishDecision(failed); cleanup must NOT touch Tenant B!
	if _, err := tenantA.cards.RunDecision(ctx, decA); err != nil {
		t.Fatalf("RunDecision on tampered decA: %v", err)
	}
	if remaining := countReadableStagedObjects(t, artifacts, refsB[0].ObjectKey, refsB[1].ObjectKey); remaining != 2 {
		t.Fatalf("Tenant B in-flight staged blobs deleted by Tenant A tampered decision: %d / 2 remain, want 2 / 2 INTACT", remaining)
	}

	// Even if CleanupSkillPublishDecision is called directly with a forged request naming Tenant B's batch,
	// authoritative DB tenant_id + ValidateDecisionBoundStagedSkillKey refuses to delete Tenant B's blobs!
	forgedReq := mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
		AgentManagementID: tenantA.agentMgmtID,
		PackageSHA256:     hex.EncodeToString(pkgB.SHA256[:]),
		StagedFiles:       refsB,
	})
	if outcome, err := tenantA.agents.CleanupSkillPublishDecision(ctx, tenantA.tenantID, decA, "failed", forgedReq); err != nil || outcome != typedcard.DecisionCleanupOutcomeSkipped {
		t.Fatalf("CleanupSkillPublishDecision(forged) = (%q, %v), want (skipped, nil)", outcome, err)
	}
	if remaining := countReadableStagedObjects(t, artifacts, refsB[0].ObjectKey, refsB[1].ObjectKey); remaining != 2 {
		t.Fatalf("Tenant B in-flight staged blobs deleted by direct forged cleanup: %d / 2 remain, want 2 / 2 INTACT", remaining)
	}

	// Even if decA's DB row is re-sealed with a valid payload_digest pointing at Tenant B's in-flight batch,
	// independent decision-bound key verification MUST still block deletion!
	var viewA json.RawMessage
	if err := pool.QueryRow(ctx, `SELECT view FROM decisions WHERE id=$1`, decA).Scan(&viewA); err != nil {
		t.Fatal(err)
	}
	resealedDigest, err := typedcard.ComputeDecisionPayloadDigest(typedcard.DecisionKindAgentChange, viewA, forgedReq)
	if err != nil {
		t.Fatalf("ComputeDecisionPayloadDigest: %v", err)
	}
	var resealedObj map[string]any
	if err := json.Unmarshal(forgedReq, &resealedObj); err != nil {
		t.Fatal(err)
	}
	resealedObj["payload_digest"] = resealedDigest
	resealedJSON, err := json.Marshal(resealedObj)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE decisions SET request=$2::jsonb WHERE id=$1`, decA, resealedJSON); err != nil {
		t.Fatal(err)
	}
	if outcome, err := tenantA.agents.CleanupSkillPublishDecision(ctx, tenantA.tenantID, decA, "failed", resealedJSON); err != nil || outcome != typedcard.DecisionCleanupOutcomeSkipped {
		t.Fatalf("CleanupSkillPublishDecision(resealed) = (%q, %v), want (skipped, nil)", outcome, err)
	}
	if remaining := countReadableStagedObjects(t, artifacts, refsB[0].ObjectKey, refsB[1].ObjectKey); remaining != 2 {
		t.Fatalf("Tenant B in-flight staged blobs deleted even with re-sealed Tenant A row: %d / 2 remain, want 2 / 2 INTACT", remaining)
	}

	// Positive control on real PG17: Tenant A's own untampered failed decision cleanly deletes 0/2 of Tenant A's blobs
	// while still leaving Tenant B's 2/2 in-flight staged blobs completely untouched.
	decAClean, refsAClean, _ := tenantA.createApprovedSkillDecision(t, "op_ten_a_clean_fail")
	if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=clock_timestamp(), result='{"outcome":"policy conflict"}'::jsonb WHERE id=$1`, decAClean); err != nil {
		t.Fatal(err)
	}
	if outcome, err := tenantA.agents.CleanupSkillPublishDecision(ctx, tenantA.tenantID, decAClean, "failed", nil); err != nil || outcome != typedcard.DecisionCleanupOutcomeCleaned {
		t.Fatalf("CleanupSkillPublishDecision(clean) = (%q, %v), want (cleaned, nil)", outcome, err)
	}
	if remaining := countReadableStagedObjects(t, artifacts, refsAClean[0].ObjectKey, refsAClean[1].ObjectKey); remaining != 0 {
		t.Fatalf("Tenant A untampered failed decision leaked %d / 2 staged blobs on real PG17", remaining)
	}
	if remaining := countReadableStagedObjects(t, artifacts, refsB[0].ObjectKey, refsB[1].ObjectKey); remaining != 2 {
		t.Fatalf("Tenant B in-flight blobs disturbed by Tenant A positive cleanup: %d / 2 remain", remaining)
	}
}

func TestSkillPublishDecisionPostgresR2CommittedReplayAfterSponsorLoss(t *testing.T) {
	pool := setupIsolatedSkillPublishPool(t)
	ctx := t.Context()
	artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
	if err != nil {
		t.Fatal(err)
	}
	f := newPGSkillPublishFixture(t, pool, artifacts, "replay_loss")
	decisionID, refs, publishReq := f.createApprovedSkillDecision(t, "op_replay_loss")

	// Step 1: Claim executing and commit Skill publication (simulating commit followed by finishDecision rollback).
	if _, err := pool.Exec(ctx, `UPDATE decisions SET status='executing' WHERE id=$1`, decisionID); err != nil {
		t.Fatal(err)
	}
	var viewJSON, reqJSON, answerJSON json.RawMessage
	if err := pool.QueryRow(ctx, `SELECT view, request, answer FROM decisions WHERE id=$1`, decisionID).Scan(&viewJSON, &reqJSON, &answerJSON); err != nil {
		t.Fatal(err)
	}
	res1, err := f.agents.runSkillPublishDecision(ctx, typedcard.ClaimedDecision{
		ID:                 decisionID,
		Kind:               typedcard.DecisionKindAgentChange,
		TenantID:           f.tenantID,
		RoomID:             f.roomID,
		RequestedByActorID: f.agentActorID,
		DeciderActorID:     f.sponsorActorID,
		View:               viewJSON,
		Request:            reqJSON,
		Answer:             answerJSON,
	}, publishReq)
	if err != nil || res1.Status != "succeeded" {
		t.Fatalf("initial runSkillPublishDecision = (%+v, %v), want succeeded", res1, err)
	}

	// Step 2: Simulate Sponsor losing account_id BEFORE retry of RunDecision (while decision is still executing).
	if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
		t.Fatal(err)
	}

	// Step 3: Retry RunDecision -> Layer 1 replays committed command_replays row -> decision commits succeeded, 2/2 blobs intact!
	if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
		t.Fatalf("retry RunDecision after Sponsor permission loss: %v", err)
	}
	var finalStatus string
	if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&finalStatus); err != nil {
		t.Fatal(err)
	}
	if finalStatus != "succeeded" {
		t.Fatalf("final decision status = %q, want succeeded", finalStatus)
	}
	if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
		t.Fatalf("live published Skill blobs corrupted: %d / 2 readable, want 2 / 2 INTACT", remaining)
	}
}
