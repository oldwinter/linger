package agentregistry

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestSkillPublishDecisionPostgresR7PolicyLockAndReconciliation(t *testing.T) {
	ctx := t.Context()

	t.Run("R6-P1-1a finishDecision acquires shared policy lock in >128-account tenant so in-flight BASE commit transitions directly to succeeded", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r7_p11a")
		// Seed 128 additional accounts (total 129 > defaultMaxSkillCleanupFenceAccounts 128)
		// matching Codex R6's exact counterexample.
		for i := range defaultMaxSkillCleanupFenceAccounts {
			if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
				fmt.Sprintf("acc_r7a_%03d", i), fmt.Sprintf("r7a-%03d@example.test", i)); err != nil {
				t.Fatal(err)
			}
		}

		decisionID, refs, publishReq := f.createLegacyBaseApprovedSkillDecision(t, "op_r7_p11a")
		capturedAccountA := f.accountID
		pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
		if err != nil {
			t.Fatalf("loadVerifiedStagedSkillPackage: %v", err)
		}

		// BASE passes auth, enters upload tx, acquires AcquireUnifiedSkillPolicyExclusiveLock,
		// and pauses right after idempotency.Replay (before committing manifest).
		baseHoldingLock := make(chan struct{})
		releaseBase := make(chan struct{})
		var baseErr error
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			baseErr = runUnmodifiedBaseUploadTx(ctx, f.agents, capturedAccountA, f.tenantID, f.agentActorID, decisionID, pkg, storedFiles, func() {
				close(baseHoldingLock)
				<-releaseBase
			})
		}()
		<-baseHoldingLock

		// Unbind Sponsor while BASE holds the exclusive policy lock so R7's executor returns failed.
		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
			close(releaseBase)
			wg.Wait()
			t.Fatal(err)
		}

		var (
			notice typedcard.DecisionNotice
			runErr error
		)
		wg.Add(1)
		go func() {
			defer wg.Done()
			notice, runErr = f.cards.RunDecision(ctx, decisionID)
		}()

		// Wait until finishDecision is blocked waiting on BASE's exclusive policy advisory lock.
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			var waiting int
			if pool.QueryRow(ctx, `SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`).Scan(&waiting) == nil && waiting > 0 {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}

		// Before BASE releases, decisions must NOT have committed failed!
		var midStatus string
		if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&midStatus); err != nil {
			close(releaseBase)
			wg.Wait()
			t.Fatal(err)
		}
		if midStatus == "failed" {
			close(releaseBase)
			wg.Wait()
			t.Fatal("finishDecision committed failed while BASE still held exclusive policy lock")
		}

		// Release BASE -> BASE commits 1 manifest + 1 completed replay -> finishDecision wakes up
		// and promotes decisions directly to succeeded!
		close(releaseBase)
		wg.Wait()

		if baseErr != nil {
			t.Fatalf("BASE commit err = %v, want nil", baseErr)
		}
		if runErr != nil {
			t.Fatalf("R7 RunDecision err = %v, want nil", runErr)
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
		if status != "succeeded" || manifests != 1 || completedReplays != 1 {
			t.Fatalf("got status=%q manifests=%d completedReplays=%d, want (succeeded, 1, 1)", status, manifests, completedReplays)
		}
		if !strings.Contains(notice.Text, "installed the Skill") || strings.Contains(notice.Text, "was not applied") {
			t.Fatalf("DecisionNotice.Text = %q, want installed notice without not-applied text", notice.Text)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", remaining)
		}
	})

	for _, mode := range []string{"run_decision_rerun", "cleanup_sweep"} {
		t.Run("R6-P1-1b late BASE commit after failed in >128-account tenant reconciles failed->succeeded via "+mode, func(t *testing.T) {
			pool := setupIsolatedSkillPublishPool(t)
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r7_p11b_"+mode)
			for i := range defaultMaxSkillCleanupFenceAccounts {
				if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
					fmt.Sprintf("acc_r7b_%03d", i), fmt.Sprintf("r7b-%03d@example.test", i)); err != nil {
					t.Fatal(err)
				}
			}

			decisionID, refs, publishReq := f.createApprovedSkillDecision(t, "op_r7_p11b_"+mode)
			capturedAccountA := f.accountID
			pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
			if err != nil {
				t.Fatal(err)
			}

			// Step 1: Unbind Sponsor; R7 commits failed and defers cleanup fail-closed (>128 accounts),
			// leaving 2/2 blobs intact and 0 fences.
			if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
				t.Fatal(err)
			}
			_, deferErr := f.cards.RunDecision(ctx, decisionID)
			if !errors.Is(deferErr, errSkillPublishFenceIncomplete) || !errors.Is(deferErr, typedcard.ErrDecisionCleanupDeferred) {
				t.Fatalf("initial RunDecision err = %v, want ErrDecisionCleanupDeferred wrapping errSkillPublishFenceIncomplete", deferErr)
			}
			var beforeStatus string
			if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&beforeStatus); err != nil {
				t.Fatal(err)
			}
			if beforeStatus != "failed" {
				t.Fatalf("before late BASE commit status = %q, want failed", beforeStatus)
			}

			// Step 2: Sponsor rebounds and paused BASE commits 1 completed replay + 1 manifest.
			if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = $2 WHERE id = $1`, f.sponsorActorID, capturedAccountA); err != nil {
				t.Fatal(err)
			}
			if err := runUnmodifiedBaseUploadTx(ctx, f.agents, capturedAccountA, f.tenantID, f.agentActorID, decisionID, pkg, storedFiles, nil); err != nil {
				t.Fatalf("late BASE commit err = %v", err)
			}

			// Step 3: Trigger reconciliation via RunDecision re-run OR SweepPendingSkillPublishCleanups!
			switch mode {
			case "run_decision_rerun":
				notice, err := f.cards.RunDecision(ctx, decisionID)
				if err != nil {
					t.Fatalf("RunDecision re-run err = %v", err)
				}
				if !strings.Contains(notice.Text, "installed the Skill") || strings.Contains(notice.Text, "was not applied") {
					t.Fatalf("reconciled DecisionNotice.Text = %q, want installed notice", notice.Text)
				}
			case "cleanup_sweep":
				fresh := typedcard.New(pool)
				fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
				stats, err := fresh.SweepPendingSkillPublishCleanups(ctx)
				if err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
					t.Fatalf("SweepPendingSkillPublishCleanups = (%+v, %v), want ({Reconciled:1}, nil)", stats, err)
				}
				// Consecutive sweep must no longer match the reconciled succeeded row!
				stats2, err2 := fresh.SweepPendingSkillPublishCleanups(ctx)
				if err2 != nil || stats2 != (typedcard.SkillPublishCleanupSweepStats{}) {
					t.Fatalf("sweep 2 after reconciliation = (%+v, %v), want (zero, nil)", stats2, err2)
				}
			}

			var afterStatus string
			var resultJSON json.RawMessage
			if err := pool.QueryRow(ctx, `SELECT status, result FROM decisions WHERE id=$1`, decisionID).Scan(&afterStatus, &resultJSON); err != nil {
				t.Fatal(err)
			}
			if afterStatus != "succeeded" {
				t.Fatalf("after reconciliation status = %q, want succeeded", afterStatus)
			}
			if hasStagedCleanupCompletedMarker(resultJSON) {
				t.Fatalf("reconciled row must NOT set staged_cleanup_completed_at: %s", string(resultJSON))
			}
			if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
				t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", remaining)
			}
		})
	}
}

func TestSkillPublishDecisionPostgresR7UnboundedAgeSweepAndAccurateStats(t *testing.T) {
	ctx := t.Context()

	t.Run("R6-P2-2 failed row aged 25 hours is still swept and cleaned once fencing deferral clears", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		hooked := &hookObjectStore{ObjectStore: local}
		f := newPGSkillPublishFixture(t, pool, local, "r7_aged25h")
		f.agents.artifacts = hooked

		// Exceed fencing cap (129 > 128) so cleanup initially defers.
		for i := range defaultMaxSkillCleanupFenceAccounts {
			if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
				fmt.Sprintf("acc_r7age_%03d", i), fmt.Sprintf("r7age-%03d@example.test", i)); err != nil {
				t.Fatal(err)
			}
		}

		decID, refs, _ := f.createApprovedSkillDecision(t, "op_r7_aged25h")
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed',
    finished_at = clock_timestamp() - interval '25 hours',
    result = '{"outcome":"deferred >24h ago"}'::jsonb
WHERE id = $1`, decID); err != nil {
			t.Fatal(err)
		}

		// While >128 accounts exist, sweep still visits the 25h-old row and defers fail-closed.
		sweepDeferred := typedcard.New(pool)
		sweepDeferred.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		statsDeferred, errDeferred := sweepDeferred.SweepPendingSkillPublishCleanups(ctx)
		if !errors.Is(errDeferred, errSkillPublishFenceIncomplete) || statsDeferred != (typedcard.SkillPublishCleanupSweepStats{Deferred: 1}) {
			t.Fatalf("deferred sweep on 25h-old row = (%+v, %v), want ({Deferred:1}, errSkillPublishFenceIncomplete)", statsDeferred, errDeferred)
		}
		if rem := countReadableStagedObjects(t, local, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
			t.Fatalf("deferred 25h-old blobs = %d / 2, want 2 / 2 preserved", rem)
		}

		// Drop account count back within cap (128 <= 128) -> fresh sweep MUST reclaim the 25h-old row!
		if _, err := pool.Exec(ctx, `DELETE FROM accounts WHERE id = 'acc_r7age_000'`); err != nil {
			t.Fatal(err)
		}
		sweepClean := typedcard.New(pool)
		sweepClean.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		statsClean, errClean := sweepClean.SweepPendingSkillPublishCleanups(ctx)
		if errClean != nil || statsClean != (typedcard.SkillPublishCleanupSweepStats{Cleaned: 1}) {
			t.Fatalf("clean sweep on 25h-old row = (%+v, %v), want ({Cleaned:1}, nil)", statsClean, errClean)
		}
		if rem := countReadableStagedObjects(t, local, refs[0].ObjectKey, refs[1].ObjectKey); rem != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS on 25h-old row: %d / 2 remain", rem)
		}

		// Consecutive sweep must skip the now-completed row with 0 deletes.
		beforeCalls := len(hooked.calls())
		sweepDone := typedcard.New(pool)
		sweepDone.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		statsDone, errDone := sweepDone.SweepPendingSkillPublishCleanups(ctx)
		if errDone != nil || statsDone != (typedcard.SkillPublishCleanupSweepStats{}) || len(hooked.calls()) != beforeCalls {
			t.Fatalf("post-clean sweep = (%+v, %v, newDeletes=%d), want (zero, nil, 0)", statsDone, errDone, len(hooked.calls())-beforeCalls)
		}
	})

	t.Run("R6-Nit-1 sweep separates Cleaned Reconciled Skipped and Deferred counts accurately", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		deleteErrMap := make(map[string]error)
		hooked := &hookObjectStore{ObjectStore: local, deleteErrBy: deleteErrMap}
		f := newPGSkillPublishFixture(t, pool, local, "r7_stats")
		f.agents.artifacts = hooked

		baseTime := time.Now().UTC().Add(-30 * time.Hour)

		// Row 1: live-referenced via document_versions -> MUST be Skipped (0 deletes, 2/2 intact).
		decLiveRef, refsLiveRef, _ := f.createApprovedSkillDecision(t, "op_r7_stat_live")
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=$2, result='{"outcome":"live ref"}'::jsonb WHERE id=$1`, decLiveRef, baseTime); err != nil {
			t.Fatal(err)
		}
		docID := "doc_r7_stat_live"
		if _, err := pool.Exec(ctx, `INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
VALUES ($1, $2, 'Live Doc', 'markdown', $3, 'human', $3, 'human', 'active')`, docID, f.tenantID, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}
		for i, ref := range refsLiveRef {
			if _, err := pool.Exec(ctx, `INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id)
VALUES ($1, $2, $3, $4, $5, 'markdown', 'text/markdown', $6, $7, $8, 'ordinary_upload', $9)`,
				fmt.Sprintf("docv_r7_%d", i), f.tenantID, docID, i+1, ref.Path, ref.SizeBytes, ref.SHA256Hex, ref.ObjectKey, f.sponsorActorID); err != nil {
				t.Fatal(err)
			}
		}

		// Row 2: already-published BASE replay on failed row -> MUST be Reconciled (promoted to succeeded, 0 deletes, 2/2 intact).
		decReconcile, refsReconcile, pubReconcile := f.createApprovedSkillDecision(t, "op_r7_stat_rec")
		pkgRec, storedRec, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decReconcile, pubReconcile)
		if err != nil {
			t.Fatal(err)
		}
		if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decReconcile, pkgRec, storedRec, nil); err != nil {
			t.Fatalf("BASE commit for reconcile row: %v", err)
		}
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=$2, result='{"outcome":"stale fail"}'::jsonb WHERE id=$1`, decReconcile, baseTime.Add(time.Minute)); err != nil {
			t.Fatal(err)
		}

		// Row 3: legitimately cleanable failed row -> MUST be Cleaned (2 deletes, 0/2 remain).
		decClean, refsClean, _ := f.createApprovedSkillDecision(t, "op_r7_stat_clean")
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=$2, result='{"outcome":"policy conflict"}'::jsonb WHERE id=$1`, decClean, baseTime.Add(2*time.Minute)); err != nil {
			t.Fatal(err)
		}

		// Row 4: transient delete error -> MUST be Deferred (2/2 remain).
		decDefer, refsDefer, _ := f.createApprovedSkillDecision(t, "op_r7_stat_defer")
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=$2, result='{"outcome":"transient"}'::jsonb WHERE id=$1`, decDefer, baseTime.Add(3*time.Minute)); err != nil {
			t.Fatal(err)
		}
		transientErr := errors.New("temporary object store timeout")
		deleteErrMap[refsDefer[0].ObjectKey] = transientErr
		deleteErrMap[refsDefer[1].ObjectKey] = transientErr

		fresh := typedcard.New(pool)
		fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats, sweepErr := fresh.SweepPendingSkillPublishCleanups(ctx)
		wantStats := typedcard.SkillPublishCleanupSweepStats{
			Cleaned:    1,
			Reconciled: 1,
			Skipped:    1,
			Deferred:   1,
		}
		if !errors.Is(sweepErr, transientErr) || stats != wantStats {
			t.Fatalf("SweepPendingSkillPublishCleanups = (%+v, %v), want (%+v, transientErr)", stats, sweepErr, wantStats)
		}
		if rem := countReadableStagedObjects(t, local, refsLiveRef[0].ObjectKey, refsLiveRef[1].ObjectKey); rem != 2 {
			t.Fatalf("live-ref blobs = %d / 2, want 2 / 2 INTACT", rem)
		}
		if rem := countReadableStagedObjects(t, local, refsReconcile[0].ObjectKey, refsReconcile[1].ObjectKey); rem != 2 {
			t.Fatalf("reconciled blobs = %d / 2, want 2 / 2 INTACT", rem)
		}
		if rem := countReadableStagedObjects(t, local, refsClean[0].ObjectKey, refsClean[1].ObjectKey); rem != 0 {
			t.Fatalf("cleanable blobs = %d / 2, want 0 / 2", rem)
		}
		if rem := countReadableStagedObjects(t, local, refsDefer[0].ObjectKey, refsDefer[1].ObjectKey); rem != 2 {
			t.Fatalf("deferred blobs = %d / 2, want 2 / 2 preserved", rem)
		}
	})
}
