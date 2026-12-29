package agentregistry

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestSkillPublishDecisionPostgresR6ExhaustiveAccountFencing(t *testing.T) {
	pool := setupIsolatedSkillPublishPool(t)
	ctx := t.Context()

	for _, tc := range []struct {
		name   string
		legacy bool
	}{
		{name: "legacy BASE untagged keys", legacy: true},
		{name: "new 39-char Sks1 keys", legacy: false},
	} {
		t.Run("R5-P1-1a Sponsor unbound during BASE pause fences original account A ("+tc.name+")", func(t *testing.T) {
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, fmt.Sprintf("r6_unbind_%t", tc.legacy))
			var (
				decisionID string
				refs       []typedcard.StagedSkillFileRef
				publishReq typedcard.AgentSkillPublishRequest
			)
			if tc.legacy {
				decisionID, refs, publishReq = f.createLegacyBaseApprovedSkillDecision(t, "op_unbind")
			} else {
				decisionID, refs, publishReq = f.createApprovedSkillDecision(t, "op_unbind")
			}

			// Step 1: Unmodified BASE worker captures sponsor account A, reads both files, and pauses.
			capturedAccountA := f.accountID
			pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
			if err != nil {
				t.Fatalf("loadVerifiedStagedSkillPackage: %v", err)
			}

			// Step 2: Sponsor account A is unbound before R6 RunDecision runs!
			if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
				t.Fatal(err)
			}

			// Step 3: R6 RunDecision fails ("the Sponsor no longer has an account."), fences A, and deletes 2/2 blobs!
			if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
				t.Fatalf("R6 RunDecision while Sponsor unbound: %v", err)
			}
			if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 0 {
				t.Fatalf("expected 0 / 2 blobs after failed cleanup, got %d / 2", remaining)
			}

			// Step 4: Sponsor account A is rebound and paused unmodified BASE worker resumes!
			if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = $2 WHERE id = $1`, f.sponsorActorID, capturedAccountA); err != nil {
				t.Fatal(err)
			}
			baseErr := runUnmodifiedBaseUploadTx(ctx, f.agents, capturedAccountA, f.tenantID, f.agentActorID, decisionID, pkg, storedFiles, nil)
			if !errors.Is(baseErr, idempotency.ErrConflict) {
				t.Fatalf("resumed BASE upload err = %v, want idempotency.ErrConflict", baseErr)
			}

			var status string
			var manifests, completedReplays int
			if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&status); err != nil {
				t.Fatal(err)
			}
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM skill_manifests sm JOIN skills s ON s.skill_id=sm.skill_id WHERE s.tenant_id=$1`, f.tenantID).Scan(&manifests); err != nil {
				t.Fatal(err)
			}
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM command_replays WHERE key=$1 AND state='completed'`, "skill-confirm:"+decisionID).Scan(&completedReplays); err != nil {
				t.Fatal(err)
			}
			if status != "failed" || manifests != 0 || completedReplays != 0 {
				t.Fatalf("inconsistent state: status=%q manifests=%d completedReplays=%d", status, manifests, completedReplays)
			}
		})
	}

	t.Run("R5-P1-1b Sponsor A->B->A rebind during BASE pause fences BOTH A and B", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r6_rebind_aba")
		accountA := f.accountID
		accountB := "acc_sp_r6_rebind_b"
		if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, 'sponsor-b@example.test', 'hash')`, accountB); err != nil {
			t.Fatal(err)
		}

		decisionID, refs, publishReq := f.createApprovedSkillDecision(t, "op_rebind_aba")

		// BASE captures A, reads both files, and pauses.
		pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
		if err != nil {
			t.Fatal(err)
		}

		// Switch Sponsor A -> B; R6 RunDecision fails (e.g. policy conflict) while B is bound.
		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = $2 WHERE id = $1`, f.sponsorActorID, accountB); err != nil {
			t.Fatal(err)
		}
		failCards := typedcard.New(pool)
		failCards.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, typedcard.ClaimedDecision) (typedcard.DecisionResult, error) {
				return typedcard.DecisionResult{Status: "failed", Outcome: "policy conflict"}, nil
			},
		})
		failCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		failCards.RegisterDecisionFailureReconciler(typedcard.DecisionKindAgentChange, f.agents.ReconcileCommittedSkillPublishInTx)

		if _, err := failCards.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("R6 fail RunDecision while bound to B: %v", err)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 0 {
			t.Fatalf("expected 0 / 2 blobs after failed cleanup, got %d / 2", remaining)
		}

		// Switch Sponsor back B -> A and resume paused BASE worker under A!
		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = $2 WHERE id = $1`, f.sponsorActorID, accountA); err != nil {
			t.Fatal(err)
		}
		baseErr := runUnmodifiedBaseUploadTx(ctx, f.agents, accountA, f.tenantID, f.agentActorID, decisionID, pkg, storedFiles, nil)
		if !errors.Is(baseErr, idempotency.ErrConflict) {
			t.Fatalf("resumed BASE under A err = %v, want idempotency.ErrConflict", baseErr)
		}
		var manifests int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM skill_manifests sm JOIN skills s ON s.skill_id=sm.skill_id WHERE s.tenant_id=$1`, f.tenantID).Scan(&manifests); err != nil {
			t.Fatal(err)
		}
		if manifests != 0 {
			t.Fatalf("resumed BASE committed %d manifests after A->B->A rebind, want 0", manifests)
		}
	})

	t.Run("R5-P1-1c fail-closed defer when accounts exceed default fencing cap (129 > 128)", func(t *testing.T) {
		capPool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, capPool, artifacts, "r6_cap")
		// Insert 128 additional accounts (total 129 > defaultMaxSkillCleanupFenceAccounts 128).
		for i := range defaultMaxSkillCleanupFenceAccounts {
			if _, err := capPool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
				fmt.Sprintf("acc_extra_%03d", i), fmt.Sprintf("extra-%03d@example.test", i)); err != nil {
				t.Fatal(err)
			}
		}

		decisionID, refs, _ := f.createApprovedSkillDecision(t, "op_cap_defer")
		if _, err := capPool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}

		_, runErr := f.cards.RunDecision(ctx, decisionID)
		if !errors.Is(runErr, errSkillPublishFenceIncomplete) {
			t.Fatalf("RunDecision(> cap accounts) err = %v, want errSkillPublishFenceIncomplete", runErr)
		}

		// Decision still settles as failed, ZERO partial fences written, 2/2 blobs preserved, and NOT marked completed!
		var status string
		var resultJSON json.RawMessage
		if err := capPool.QueryRow(ctx, `SELECT status, result FROM decisions WHERE id=$1`, decisionID).Scan(&status, &resultJSON); err != nil {
			t.Fatal(err)
		}
		if status != "failed" {
			t.Fatalf("status = %q, want failed", status)
		}
		if hasStagedCleanupCompletedMarker(resultJSON) {
			t.Fatalf("deferred unfenceable cleanup must NOT set staged_cleanup_completed_at: %s", string(resultJSON))
		}
		var reservedCount int
		if err := capPool.QueryRow(ctx, `SELECT count(*) FROM command_replays WHERE key=$1`, "skill-confirm:"+decisionID).Scan(&reservedCount); err != nil {
			t.Fatal(err)
		}
		if reservedCount != 0 {
			t.Fatalf("partial fence rows inserted = %d, want 0", reservedCount)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("unfenceable blobs = %d / 2, want 2 / 2 preserved fail-closed", remaining)
		}
	})
}

func TestSkillPublishDecisionPostgresR6AlreadyFailedRowFencing(t *testing.T) {
	pool := setupIsolatedSkillPublishPool(t)
	ctx := t.Context()

	for _, mode := range []string{"run_decision_rerun", "cleanup_sweep"} {
		t.Run("R5-P1-2 already-failed BASE1 row fences account A before deletion via "+mode, func(t *testing.T) {
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r6_p12_"+mode)
			decisionID, refs, publishReq := f.createApprovedSkillDecision(t, "op_p12_"+mode)

			// Paused BASE2 captured account A and read both files.
			accountA := f.accountID
			pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
			if err != nil {
				t.Fatal(err)
			}

			// BASE1 wrote status='failed' while Sponsor A was unbound, leaving 0 reserved fences and 2/2 blobs.
			if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=clock_timestamp(), result='{"outcome":"the Sponsor no longer has an account."}'::jsonb WHERE id=$1`, decisionID); err != nil {
				t.Fatal(err)
			}

			// Trigger R6 cleanup via RunDecision re-run OR DB-backed SweepPendingSkillPublishCleanups.
			switch mode {
			case "run_decision_rerun":
				if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
					t.Fatalf("RunDecision on already-failed row: %v", err)
				}
			case "cleanup_sweep":
				freshCards := typedcard.New(pool)
				freshCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
				stats, err := freshCards.SweepPendingSkillPublishCleanups(ctx)
				if err != nil || stats.Cleaned < 1 {
					t.Fatalf("SweepPendingSkillPublishCleanups = (%+v, %v), want (Cleaned>=1, nil)", stats, err)
				}
			}

			if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 0 {
				t.Fatalf("expected 0 / 2 blobs after fenced cleanup, got %d / 2", remaining)
			}

			// Paused BASE2 resumes -> MUST hit idempotency.ErrConflict!
			baseErr := runUnmodifiedBaseUploadTx(ctx, f.agents, accountA, f.tenantID, f.agentActorID, decisionID, pkg, storedFiles, nil)
			if !errors.Is(baseErr, idempotency.ErrConflict) {
				t.Fatalf("paused BASE2 resume err = %v, want idempotency.ErrConflict", baseErr)
			}
			var manifests, completedReplays int
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM skill_manifests sm JOIN skills s ON s.skill_id=sm.skill_id WHERE s.tenant_id=$1`, f.tenantID).Scan(&manifests); err != nil {
				t.Fatal(err)
			}
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM command_replays WHERE key=$1 AND state='completed'`, "skill-confirm:"+decisionID).Scan(&completedReplays); err != nil {
				t.Fatal(err)
			}
			if manifests != 0 || completedReplays != 0 {
				t.Fatalf("BASE2 committed after already-failed cleanup: manifests=%d completedReplays=%d", manifests, completedReplays)
			}
		})
	}

	t.Run("R5-P1-2 already-failed row with completed BASE2 replay preserves 2/2 live blobs and avoids completion marker", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r6_p12_completed")
		decisionID, refs, publishReq := f.createApprovedSkillDecision(t, "op_p12_completed")
		pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
		if err != nil {
			t.Fatal(err)
		}
		// BASE2 commits 1 manifest + 1 completed replay, while BASE1 wrote status='failed'.
		if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decisionID, pkg, storedFiles, nil); err != nil {
			t.Fatalf("BASE2 commit: %v", err)
		}
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=clock_timestamp(), result='{"outcome":"stale base1 fail"}'::jsonb WHERE id=$1`, decisionID); err != nil {
			t.Fatal(err)
		}

		if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("RunDecision on already-failed row with completed replay: %v", err)
		}
		freshCards := typedcard.New(pool)
		freshCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		sweepStats, err := freshCards.SweepPendingSkillPublishCleanups(ctx)
		if err != nil || sweepStats.Cleaned != 0 {
			t.Fatalf("SweepPendingSkillPublishCleanups = (%+v, %v), want (Cleaned=0, nil)", sweepStats, err)
		}
		var status string
		var resultJSON json.RawMessage
		if err := pool.QueryRow(ctx, `SELECT status, result FROM decisions WHERE id=$1`, decisionID).Scan(&status, &resultJSON); err != nil {
			t.Fatal(err)
		}
		if status != "succeeded" {
			t.Fatalf("status = %q, want succeeded after completed-replay reconciliation", status)
		}
		if hasStagedCleanupCompletedMarker(resultJSON) {
			t.Fatalf("completed-replay row must NOT be marked staged_cleanup_completed_at: %s", string(resultJSON))
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("live BASE2 blobs corrupted: %d / 2 remain, want 2 / 2 INTACT", remaining)
		}
	})
}

func TestSkillPublishDecisionPostgresR6StrictClaimTokenOnClearedResult(t *testing.T) {
	pool := setupIsolatedSkillPublishPool(t)
	ctx := t.Context()

	for _, tc := range []struct {
		name      string
		suffix    string
		clearExpr string
	}{
		{name: "cleared result NULL", suffix: "r6_clear_null", clearExpr: `NULL`},
		{name: "cleared result empty object", suffix: "r6_clear_empty", clearExpr: `'{}'::jsonb`},
		{name: "replaced claim token", suffix: "r6_clear_other", clearExpr: `jsonb_build_object('claim_token', 'claim_other_worker')`},
	} {
		t.Run("R5-P2-1 "+tc.name+" aborts BOTH upload and finishDecision with 0 reserved and 2/2 blobs intact", func(t *testing.T) {
			local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, local, tc.suffix)
			decisionID, refs, _ := f.createApprovedSkillDecision(t, "op_clear_claim")

			cleared := false
			f.agents.artifacts = &hookObjectStore{
				ObjectStore: local,
				onOpen: func(key string) {
					if key == refs[1].ObjectKey && !cleared {
						cleared = true
						_, _ = pool.Exec(ctx, `UPDATE decisions SET result = `+tc.clearExpr+` WHERE id = $1`, decisionID)
					}
				},
			}

			if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
				t.Fatalf("RunDecision: %v", err)
			}
			if !cleared {
				t.Fatal("onOpen clear hook did not fire")
			}

			var status string
			var manifests, replayCount int
			if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&status); err != nil {
				t.Fatal(err)
			}
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM skill_manifests sm JOIN skills s ON s.skill_id=sm.skill_id WHERE s.tenant_id=$1`, f.tenantID).Scan(&manifests); err != nil {
				t.Fatal(err)
			}
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM command_replays WHERE key=$1`, "skill-confirm:"+decisionID).Scan(&replayCount); err != nil {
				t.Fatal(err)
			}
			if status != "executing" || manifests != 0 || replayCount != 0 {
				t.Fatalf("got status=%q manifests=%d replayCount=%d, want (executing, 0, 0)", status, manifests, replayCount)
			}
			if remaining := countReadableStagedObjects(t, local, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
				t.Fatalf("blobs = %d / 2, want 2 / 2 INTACT when claim_token was cleared", remaining)
			}
		})
	}
}

func TestSkillPublishDecisionPostgresR6SweepPaginationCompletionAndMalformedJSON(t *testing.T) {
	ctx := t.Context()

	t.Run("R5-P2-2a 201 valid failed decisions (402 files) drain completely on sweep 1 and sweeps 2-3 issue 0 deletes", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		hooked := &hookObjectStore{ObjectStore: local}
		f := newPGSkillPublishFixture(t, pool, local, "r6_sweep201")
		f.agents.artifacts = hooked

		const totalDecisions = 201
		allRefs := make([][]typedcard.StagedSkillFileRef, 0, totalDecisions)
		baseTime := time.Now().UTC().Add(-2 * time.Hour)
		for i := range totalDecisions {
			decID, refs, _ := f.createApprovedSkillDecision(t, fmt.Sprintf("op_sw201_%03d", i))
			finishedAt := baseTime.Add(time.Duration(i) * time.Second)
			if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=$2, result='{"outcome":"policy conflict"}'::jsonb WHERE id=$1`, decID, finishedAt); err != nil {
				t.Fatal(err)
			}
			allRefs = append(allRefs, refs)
		}

		// Sweep 1 on fresh service must drain ALL 201 decisions (including oldest/201st)!
		sweep1 := typedcard.New(pool)
		sweep1.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats1, err := sweep1.SweepPendingSkillPublishCleanups(ctx)
		if err != nil || stats1.Cleaned != totalDecisions || stats1.Reconciled != 0 || stats1.Skipped != 0 || stats1.Deferred != 0 {
			t.Fatalf("sweep 1 = (%+v, %v), want ({Cleaned:%d}, nil)", stats1, err, totalDecisions)
		}
		if gotDeletes := len(hooked.calls()); gotDeletes != totalDecisions*2 {
			t.Fatalf("sweep 1 delete calls = %d, want %d", gotDeletes, totalDecisions*2)
		}
		for i, refs := range allRefs {
			if rem := countReadableStagedObjects(t, local, refs[0].ObjectKey, refs[1].ObjectKey); rem != 0 {
				t.Fatalf("decision %d still has %d / 2 blobs after sweep 1", i, rem)
			}
		}

		// Consecutive fresh sweeps 2 & 3 MUST skip all persistently completed rows with 0 Delete calls!
		for round := 2; round <= 3; round++ {
			beforeCalls := len(hooked.calls())
			fresh := typedcard.New(pool)
			fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
			stats, sweepErr := fresh.SweepPendingSkillPublishCleanups(ctx)
			afterCalls := len(hooked.calls())
			if sweepErr != nil || stats != (typedcard.SkillPublishCleanupSweepStats{}) || afterCalls != beforeCalls {
				t.Fatalf("sweep %d = (stats=%+v, err=%v, newDeletes=%d), want (zero, nil, 0)", round, stats, sweepErr, afterCalls-beforeCalls)
			}
		}
	})

	t.Run("R5-P2-2b 200 deferred rows do NOT starve cleanable row 201 via keyset pagination", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		deleteErrMap := make(map[string]error)
		hooked := &hookObjectStore{ObjectStore: local, deleteErrBy: deleteErrMap}
		f := newPGSkillPublishFixture(t, pool, local, "r6_defer200")
		f.agents.artifacts = hooked

		const totalDecisions = 201
		allRefs := make([][]typedcard.StagedSkillFileRef, 0, totalDecisions)
		baseTime := time.Now().UTC().Add(-2 * time.Hour)
		transientDelErr := errors.New("temporary object store failure")
		for i := range totalDecisions {
			decID, refs, _ := f.createApprovedSkillDecision(t, fmt.Sprintf("op_def200_%03d", i))
			finishedAt := baseTime.Add(time.Duration(i) * time.Second)
			if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=$2, result='{"outcome":"policy conflict"}'::jsonb WHERE id=$1`, decID, finishedAt); err != nil {
				t.Fatal(err)
			}
			if i < 200 {
				deleteErrMap[refs[0].ObjectKey] = transientDelErr
				deleteErrMap[refs[1].ObjectKey] = transientDelErr
			}
			allRefs = append(allRefs, refs)
		}

		// Sweep 1: rows 0..199 defer with transient error, YET row 200 (#201) MUST still be reached and cleaned!
		sweep1 := typedcard.New(pool)
		sweep1.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats1, err1 := sweep1.SweepPendingSkillPublishCleanups(ctx)
		if !errors.Is(err1, transientDelErr) || stats1.Cleaned != 1 || stats1.Deferred != 200 {
			t.Fatalf("sweep 1 = (stats=%+v, err=%v), want ({Cleaned:1 Deferred:200}, transientDelErr)", stats1, err1)
		}
		if rem := countReadableStagedObjects(t, local, allRefs[200][0].ObjectKey, allRefs[200][1].ObjectKey); rem != 0 {
			t.Fatalf("row #201 starved behind 200 deferred rows: %d / 2 blobs remain", rem)
		}
		if rem := countReadableStagedObjects(t, local, allRefs[0][0].ObjectKey, allRefs[0][1].ObjectKey); rem != 2 {
			t.Fatalf("deferred row 0 blobs = %d / 2, want 2 / 2", rem)
		}

		// Clear transient errors -> Sweep 2 cleans remaining 200 rows WITHOUT re-deleting row #201!
		hooked.mu.Lock()
		clear(deleteErrMap)
		beforeSweep2 := len(hooked.deleteCalls)
		hooked.mu.Unlock()
		sweep2 := typedcard.New(pool)
		sweep2.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats2, err2 := sweep2.SweepPendingSkillPublishCleanups(ctx)
		if err2 != nil || stats2.Cleaned != 200 || stats2.Deferred != 0 {
			t.Fatalf("sweep 2 = (stats=%+v, err=%v), want ({Cleaned:200}, nil)", stats2, err2)
		}
		if newDeletes := len(hooked.calls()) - beforeSweep2; newDeletes != 400 {
			t.Fatalf("sweep 2 deletes = %d, want 400 (0 redundant deletes on row #201)", newDeletes)
		}
	})

	t.Run("R5-P2-3 malformed staged_files={} row does not trigger SQLSTATE 22023 and valid row cleans 2/2 -> 0/2", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, local, "r6_json22023")

		// Row 1: malformed staged_files = '{}' (previously caused SQLSTATE 22023).
		badDec1, _, _ := f.createApprovedSkillDecision(t, "op_bad_obj")
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET status='failed', finished_at=clock_timestamp() - interval '2 minutes',
    request=jsonb_set(request, '{skill_publish,staged_files}', '{}'::jsonb),
    result='{"outcome":"malformed"}'::jsonb
WHERE id=$1`, badDec1); err != nil {
			t.Fatal(err)
		}
		// Row 2: malformed skill_publish scalar string.
		badDec2, _, _ := f.createApprovedSkillDecision(t, "op_bad_scalar")
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET status='failed', finished_at=clock_timestamp() - interval '90 seconds',
    request=jsonb_set(request, '{skill_publish}', '"not-an-object"'::jsonb),
    result='{"outcome":"malformed scalar"}'::jsonb
WHERE id=$1`, badDec2); err != nil {
			t.Fatal(err)
		}
		// Row 3: valid failed decision whose blobs MUST be cleaned cleanly!
		validDec, validRefs, _ := f.createApprovedSkillDecision(t, "op_valid_alongside")
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET status='failed', finished_at=clock_timestamp() - interval '30 seconds',
    result='{"outcome":"policy conflict"}'::jsonb
WHERE id=$1`, validDec); err != nil {
			t.Fatal(err)
		}

		fresh := typedcard.New(pool)
		fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats, sweepErr := fresh.SweepPendingSkillPublishCleanups(ctx)
		if sweepErr != nil || stats.Cleaned != 1 {
			t.Fatalf("SweepPendingSkillPublishCleanups with malformed JSON = (stats=%+v, err=%v), want (Cleaned=1, nil)", stats, sweepErr)
		}
		if rem := countReadableStagedObjects(t, local, validRefs[0].ObjectKey, validRefs[1].ObjectKey); rem != 0 {
			t.Fatalf("valid row blobs = %d / 2, want 0 / 2", rem)
		}
	})
}
