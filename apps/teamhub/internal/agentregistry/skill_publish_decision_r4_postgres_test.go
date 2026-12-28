package agentregistry

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// runUnmodifiedBaseUploadTx reproduces unmodified BASE agent_skill_upload.go
// (no decisions FOR UPDATE check; relies on AcquireUnifiedSkillPolicyExclusiveLock,
// idempotency.Replay, skill/manifest insert, and idempotency.Save).
func runUnmodifiedBaseUploadTx(
	ctx context.Context,
	svc *Service,
	accountID, tenantID, agentActorID, decisionID string,
	pkg skill.Package,
	files []storedSkillPackageFile,
	afterReplay func(),
) error {
	requestHash := idempotency.HashRequest(map[string]any{"package_sha256": hex.EncodeToString(pkg.SHA256[:])})
	tx, err := svc.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	if err = q.AcquireUnifiedSkillPolicyExclusiveLock(ctx); err != nil {
		return err
	}
	authority, resolvedAccountID, err := SponsorSkillUploadCaller(accountID)(ctx, q, tenantID, agentActorID)
	if err != nil {
		return err
	}
	actorID := authority.ActorID
	operation := "uploadAgentSkillPackage:" + tenantID + ":" + actorID
	if err = q.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+actorID); err != nil {
		return err
	}
	registration, err := q.GetSkillAgentForShare(ctx, store.GetSkillAgentForShareParams{AgentActorID: actorID, TenantID: tenantID})
	if err != nil {
		return err
	}
	idemKey := idempotency.AccountKey(resolvedAccountID, operation, "skill-confirm:"+decisionID)
	if _, found, replayErr := idempotency.Replay(ctx, tx, idemKey, requestHash); replayErr != nil {
		return replayErr
	} else if found {
		return tx.Commit(ctx)
	}
	if afterReplay != nil {
		afterReplay()
	}
	revision, err := q.GetAgentSkillBindingVersion(ctx, actorID)
	if err != nil {
		return err
	}
	record, err := svc.publishNewAgentSkillPackageInTx(ctx, tx, q, authority, registration, tenantID, actorID, revision, pkg, files, SkillPackageUploadOptions{})
	if err != nil {
		return err
	}
	body, err := json.Marshal(agentSkillBindingModel(record))
	if err != nil {
		return err
	}
	if err = idempotency.Save(ctx, tx, idemKey, requestHash, idempotency.Record{ResourceID: record.ID, Status: 201, Body: body}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func TestSkillPublishDecisionPostgresR4BaseWriterFence(t *testing.T) {
	pool := setupIsolatedSkillPublishPool(t)
	ctx := t.Context()

	for _, tc := range []struct {
		name   string
		legacy bool
	}{
		{name: "legacy BASE untagged keys", legacy: true},
		{name: "new Sks1 decision-bound keys", legacy: false},
	} {
		t.Run("paused unmodified BASE worker blocked by command_replays fence after R4 failed ("+tc.name+")", func(t *testing.T) {
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, fmt.Sprintf("r4_fence_%t", tc.legacy))
			var (
				decisionID string
				refs       []typedcard.StagedSkillFileRef
				publishReq typedcard.AgentSkillPublishRequest
			)
			if tc.legacy {
				decisionID, refs, publishReq = f.createLegacyBaseApprovedSkillDecision(t, "op_base_fence")
			} else {
				decisionID, refs, publishReq = f.createApprovedSkillDecision(t, "op_s1_fence")
			}

			// Step 1: Unmodified BASE worker reads both staged files into memory and pauses!
			pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
			if err != nil {
				t.Fatalf("loadVerifiedStagedSkillPackage: %v", err)
			}

			// Step 2: R4 RunDecision fails the decision (e.g. policy conflict), writes command_replays fence, and deletes 2/2 blobs!
			failCards := typedcard.New(pool)
			failCards.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
				Rerun: true,
				Run: func(context.Context, typedcard.ClaimedDecision) (typedcard.DecisionResult, error) {
					return typedcard.DecisionResult{Status: "failed", Outcome: "the Skill conflicts with an existing managed default."}, nil
				},
			})
			failCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
			failCards.RegisterDecisionFailureReconciler(typedcard.DecisionKindAgentChange, f.agents.ReconcileCommittedSkillPublishInTx)

			if _, err := failCards.RunDecision(ctx, decisionID); err != nil {
				t.Fatalf("R4 fail RunDecision: %v", err)
			}
			if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 0 {
				t.Fatalf("R4 failed cleanup left %d / 2 blobs", remaining)
			}

			// Step 3: Paused unmodified BASE worker resumes -> MUST hit idempotency.ErrConflict on fence row!
			baseErr := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decisionID, pkg, storedFiles, nil)
			if !errors.Is(baseErr, idempotency.ErrConflict) {
				t.Fatalf("paused unmodified BASE upload err = %v, want idempotency.ErrConflict", baseErr)
			}

			var status string
			var manifestCount, completedReplays int
			if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&status); err != nil {
				t.Fatal(err)
			}
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM skill_manifests sm JOIN skills s ON s.skill_id=sm.skill_id WHERE s.tenant_id=$1`, f.tenantID).Scan(&manifestCount); err != nil {
				t.Fatal(err)
			}
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM command_replays WHERE key=$1 AND state='completed'`, "skill-confirm:"+decisionID).Scan(&completedReplays); err != nil {
				t.Fatal(err)
			}
			if status != "failed" || manifestCount != 0 || completedReplays != 0 {
				t.Fatalf("inconsistent state after fenced BASE resume: status=%q manifests=%d completedReplays=%d", status, manifestCount, completedReplays)
			}
		})
	}

	t.Run("unmodified BASE mid-tx after Replay vs concurrent R4 finishDecision(failed) stays atomically consistent", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r4_midtx_base")
		decisionID, refs, publishReq := f.createLegacyBaseApprovedSkillDecision(t, "op_base_midtx")
		pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
		if err != nil {
			t.Fatalf("loadVerifiedStagedSkillPackage: %v", err)
		}

		failCards := typedcard.New(pool)
		failCards.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, typedcard.ClaimedDecision) (typedcard.DecisionResult, error) {
				return typedcard.DecisionResult{Status: "failed", Outcome: "concurrent failure"}, nil
			},
		})
		failCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		failCards.RegisterDecisionFailureReconciler(typedcard.DecisionKindAgentChange, f.agents.ReconcileCommittedSkillPublishInTx)

		basePassedReplay := make(chan struct{})
		releaseBase := make(chan struct{})
		var baseErr error
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			baseErr = runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decisionID, pkg, storedFiles, func() {
				close(basePassedReplay)
				<-releaseBase
			})
		}()

		// Wait until BASE already passed idempotency.Replay (holding exclusive policy lock!).
		<-basePassedReplay

		// Start R7 fail RunDecision: finishDecision now acquires AcquireUnifiedSkillPolicySharedLock
		// BEFORE checking command_replays, so it waits for BASE (holding the exclusive policy lock)
		// to commit and then reconciles directly to succeeded with 2/2 blobs intact!
		var r4Err error
		wg.Add(1)
		go func() {
			defer wg.Done()
			r4Err = func() error {
				_, err := failCards.RunDecision(ctx, decisionID)
				return err
			}()
		}()

		// Wait until finishDecision is waiting on BASE's exclusive policy advisory lock.
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			var waiting int
			if pool.QueryRow(ctx, `SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`).Scan(&waiting) == nil && waiting > 0 {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		close(releaseBase)
		wg.Wait()

		if baseErr != nil {
			t.Fatalf("BASE mid-tx commit err = %v, want nil", baseErr)
		}
		if r4Err != nil {
			t.Fatalf("R7 fail RunDecision err = %v, want nil", r4Err)
		}
		var status string
		var manifestCount int
		if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&status); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM skill_manifests sm JOIN skills s ON s.skill_id=sm.skill_id WHERE s.tenant_id=$1`, f.tenantID).Scan(&manifestCount); err != nil {
			t.Fatal(err)
		}
		if status != "succeeded" || manifestCount != 1 {
			t.Fatalf("got status=%q manifests=%d, want (succeeded, 1)", status, manifestCount)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("live published blobs = %d / 2, want 2 / 2 INTACT", remaining)
		}
	})

	t.Run("unmodified BASE commits FIRST -> R4 finishDecision(failed) reconciles to succeeded with 2/2 intact", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r4_base_first")
		decisionID, refs, publishReq := f.createLegacyBaseApprovedSkillDecision(t, "op_base_first")
		pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
		if err != nil {
			t.Fatalf("loadVerifiedStagedSkillPackage: %v", err)
		}
		if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decisionID, pkg, storedFiles, nil); err != nil {
			t.Fatalf("BASE commit first: %v", err)
		}

		failCards := typedcard.New(pool)
		failCards.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
			Rerun: true,
			Run: func(context.Context, typedcard.ClaimedDecision) (typedcard.DecisionResult, error) {
				return typedcard.DecisionResult{Status: "failed", Outcome: "late R4 failure"}, nil
			},
		})
		failCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		failCards.RegisterDecisionFailureReconciler(typedcard.DecisionKindAgentChange, f.agents.ReconcileCommittedSkillPublishInTx)

		if _, err := failCards.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("R4 fail RunDecision after BASE commit: %v", err)
		}
		var status string
		if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&status); err != nil {
			t.Fatal(err)
		}
		if status != "succeeded" {
			t.Fatalf("status = %q, want succeeded", status)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", remaining)
		}
	})
}

func TestSkillPublishDecisionPostgresR4MidExecutionMutationAbortsUpload(t *testing.T) {
	pool := setupIsolatedSkillPublishPool(t)
	ctx := t.Context()

	t.Run("R4-P1-2 mutating approved_payload_digest mid-execution aborts upload inside decisions FOR UPDATE lock", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, local, "r4_mid_digest")
		decisionID, refs, _ := f.createApprovedSkillDecision(t, "op_mid_digest")

		mutated := false
		hooked := &hookObjectStore{
			ObjectStore: local,
			onOpen: func(key string) {
				if key == refs[1].ObjectKey && !mutated {
					mutated = true
					_, _ = pool.Exec(ctx,
						`UPDATE decisions SET answer = jsonb_set(answer, '{approved_payload_digest}', '"sha256:0000000000000000000000000000000000000000000000000000000000000000"'::jsonb) WHERE id=$1`,
						decisionID,
					)
				}
			},
		}
		f.agents.artifacts = hooked

		if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("RunDecision: %v", err)
		}
		if !mutated {
			t.Fatal("mid-execution mutation hook did not fire")
		}
		var status string
		var manifestCount, completedReplays int
		if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&status); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM skill_manifests sm JOIN skills s ON s.skill_id=sm.skill_id WHERE s.tenant_id=$1`, f.tenantID).Scan(&manifestCount); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM command_replays WHERE key=$1 AND state='completed'`, "skill-confirm:"+decisionID).Scan(&completedReplays); err != nil {
			t.Fatal(err)
		}
		if status != "failed" || manifestCount != 0 || completedReplays != 0 {
			t.Fatalf("got status=%q manifests=%d completedReplays=%d, want (failed, 0, 0)", status, manifestCount, completedReplays)
		}
		// Because approved_payload_digest no longer matches request, untrusted cleanup MUST be skipped (2/2 intact).
		if remaining := countReadableStagedObjects(t, local, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("untrusted blobs = %d / 2, want 2 / 2 preserved on mid-execution digest mutation", remaining)
		}
	})

	t.Run("R4-P1-2 mutating active claim_token mid-execution aborts upload inside decisions FOR UPDATE lock", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, local, "r4_mid_claim")
		decisionID, refs, _ := f.createApprovedSkillDecision(t, "op_mid_claim")

		mutated := false
		hooked := &hookObjectStore{
			ObjectStore: local,
			onOpen: func(key string) {
				if key == refs[1].ObjectKey && !mutated {
					mutated = true
					_, _ = pool.Exec(ctx, `UPDATE decisions SET result = jsonb_build_object('claim_token', 'claim_superseded_by_other_worker') WHERE id=$1`, decisionID)
				}
			},
		}
		f.agents.artifacts = hooked

		if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("RunDecision: %v", err)
		}
		if !mutated {
			t.Fatal("mid-execution claim mutation hook did not fire")
		}
		var status string
		var manifestCount, completedReplays int
		if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&status); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM skill_manifests sm JOIN skills s ON s.skill_id=sm.skill_id WHERE s.tenant_id=$1`, f.tenantID).Scan(&manifestCount); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM command_replays WHERE key=$1 AND state='completed'`, "skill-confirm:"+decisionID).Scan(&completedReplays); err != nil {
			t.Fatal(err)
		}
		// Upload aborted AND superseded worker did NOT clobber the newer claim's executing status or delete its blobs!
		if status != "executing" || manifestCount != 0 || completedReplays != 0 {
			t.Fatalf("got status=%q manifests=%d completedReplays=%d, want (executing, 0, 0)", status, manifestCount, completedReplays)
		}
		if remaining := countReadableStagedObjects(t, local, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("active claim blobs = %d / 2, want 2 / 2 preserved when superseded worker aborts", remaining)
		}
	})
}

func TestSkillPublishDecisionPostgresR4EmptyAnswerFailClosed(t *testing.T) {
	pool := setupIsolatedSkillPublishPool(t)
	ctx := t.Context()
	artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
	if err != nil {
		t.Fatal(err)
	}
	f := newPGSkillPublishFixture(t, pool, artifacts, "r4_empty_ans")

	t.Run("R4-P2-1 approved legacy BASE decision with answer {} refuses publish AND refuses deletion", func(t *testing.T) {
		decisionID, refs, _ := f.createLegacyBaseApprovedSkillDecision(t, "op_empty_ans")
		if _, err := pool.Exec(ctx, `UPDATE decisions SET answer='{}'::jsonb WHERE id=$1`, decisionID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("RunDecision: %v", err)
		}
		var status string
		var manifestCount int
		if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&status); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM skill_manifests sm JOIN skills s ON s.skill_id=sm.skill_id WHERE s.tenant_id=$1`, f.tenantID).Scan(&manifestCount); err != nil {
			t.Fatal(err)
		}
		if status != "failed" || manifestCount != 0 {
			t.Fatalf("got status=%q manifests=%d, want (failed, 0)", status, manifestCount)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("untagged BASE blobs deleted despite {} answer: %d / 2 remain, want 2 / 2 INTACT", remaining)
		}
		// Direct CleanupSkillPublishDecision on failed decision with {} answer must also skip!
		if outcome, err := f.agents.CleanupSkillPublishDecision(ctx, f.tenantID, decisionID, "failed", nil); err != nil || outcome != typedcard.DecisionCleanupOutcomeSkipped {
			t.Fatalf("CleanupSkillPublishDecision = (%q, %v), want (skipped, nil)", outcome, err)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("direct cleanup deleted untagged BASE blobs despite {} answer: %d / 2 remain", remaining)
		}
	})

	t.Run("R4-P2-1 control denied decision with {} answer still cleans valid Sks1 decision-bound files", func(t *testing.T) {
		decDenied, refsDenied, _ := f.createPendingSkillDecision(t, "op_denied_empty_ans")
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='denied', answer='{}'::jsonb, decided_at=clock_timestamp(), decided_by_actor_id=$2, finished_at=clock_timestamp() WHERE id=$1`,
			decDenied, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}
		if outcome, err := f.agents.CleanupSkillPublishDecision(ctx, f.tenantID, decDenied, "denied", nil); err != nil || outcome != typedcard.DecisionCleanupOutcomeCleaned {
			t.Fatalf("CleanupSkillPublishDecision(denied) = (%q, %v), want (cleaned, nil)", outcome, err)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refsDenied[0].ObjectKey, refsDenied[1].ObjectKey); remaining != 0 {
			t.Fatalf("denied Sks1 decision leaked %d / 2 blobs", remaining)
		}
	})
}

func TestSkillPublishDecisionPostgresR4LockTimeoutRetryableCleanup(t *testing.T) {
	pool := setupIsolatedSkillPublishPool(t)
	ctx := t.Context()

	t.Run("R4-P2-2 exclusive policy lock timeout on RunDecision retries cleanly on subsequent RunDecision", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r4_lock_run")
		f.agents.stagedCleanupTimeout = 200 * time.Millisecond
		decisionID, refs, _ := f.createApprovedSkillDecision(t, "op_lock_run")
		decFailed, refsFailed, _ := f.createApprovedSkillDecision(t, "op_lock_run_failed")
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=clock_timestamp(), result='{"outcome":"policy conflict"}'::jsonb WHERE id=$1`, decFailed); err != nil {
			t.Fatal(err)
		}

		// Force terminal failure (Sponsor account removed) so finishDecision commits failed and runs cleanup.
		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id=NULL WHERE id=$1`, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}

		// Hold exclusive skill policy lock on a separate PG17 transaction longer than stagedCleanupTimeout.
		lockTx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = lockTx.Rollback(ctx) }()
		if err := store.New(lockTx).AcquireUnifiedSkillPolicyExclusiveLock(ctx); err != nil {
			t.Fatal(err)
		}

		// Part 1: finish-stage lock timeout keeps decision executing with 2/2 blobs intact.
		_, firstErr := f.cards.RunDecision(ctx, decisionID)
		if !errors.Is(firstErr, context.DeadlineExceeded) {
			t.Fatalf("first RunDecision during lock contention err = %v, want context.DeadlineExceeded", firstErr)
		}
		var status string
		if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&status); err != nil {
			t.Fatal(err)
		}
		if status != "executing" {
			t.Fatalf("status = %q, want executing while finishDecision lock timed out", status)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 2 {
			t.Fatalf("expected 2 / 2 blobs still present while lock held, got %d / 2", remaining)
		}

		// Part 2: cleanup-stage lock timeout on an already-failed row returns ErrDecisionCleanupDeferred.
		_, cleanupTimeoutErr := f.cards.RunDecision(ctx, decFailed)
		if !errors.Is(cleanupTimeoutErr, context.DeadlineExceeded) || !errors.Is(cleanupTimeoutErr, typedcard.ErrDecisionCleanupDeferred) {
			t.Fatalf("already-failed RunDecision during lock contention err = %v, want ErrDecisionCleanupDeferred + DeadlineExceeded", cleanupTimeoutErr)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refsFailed[0].ObjectKey, refsFailed[1].ObjectKey); remaining != 2 {
			t.Fatalf("expected 2 / 2 blobs on already-failed row while lock held, got %d / 2", remaining)
		}

		// Release lock and discard decisionID's River job (simulating River exhausting
		// lock-timeout retries) -> brand-new restarted typedcard.Service MUST recover BOTH
		// stalled executing decisionID AND already-failed decFailed automatically via
		// SweepPendingSkillPublishCleanups (ZERO manual RunDecision calls!).
		if _, err := pool.Exec(ctx, `UPDATE river_job
SET state = 'discarded', attempt = 5, finalized_at = now()
WHERE kind = 'decision.run' AND args->>'decision_id' = $1`, decisionID); err != nil {
			t.Fatal(err)
		}
		if err := lockTx.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		freshCards := typedcard.New(pool)
		freshCards.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
			Rerun: true,
			Run:   f.agents.RunAgentChangeDecision,
		})
		freshCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		freshCards.RegisterDecisionFailureReconciler(typedcard.DecisionKindAgentChange, f.agents.ReconcileCommittedSkillPublishInTx)

		stats, sweepErr := freshCards.SweepPendingSkillPublishCleanups(ctx)
		if sweepErr != nil || stats.Cleaned != 2 {
			t.Fatalf("SweepPendingSkillPublishCleanups after timeout lock release = (%+v, %v), want ({Cleaned:2}, nil)", stats, sweepErr)
		}
		var finalStatus string
		if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decisionID).Scan(&finalStatus); err != nil {
			t.Fatal(err)
		}
		if finalStatus != "failed" {
			t.Fatalf("decisionID status after automatic sweeper recovery = %q, want failed", finalStatus)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 remain after automatic sweeper recovery", remaining)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refsFailed[0].ObjectKey, refsFailed[1].ObjectKey); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 remain on already-failed row after automatic sweeper recovery", remaining)
		}
	})

	t.Run("R4-P2-2 SQLSTATE 55P03 lock_not_available recovered by DB-backed SweepPendingSkillPublishCleanups and succeeded untouched", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		// Build a second pool targeting the same isolated DB with lock_timeout='80ms' to trigger real PG17 SQLSTATE 55P03.
		cfg := pool.Config().Copy()
		cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
			_, err := conn.Exec(ctx, `SET lock_timeout = '80ms'`)
			return err
		}
		lockTimeoutPool, err := pgxpool.NewWithConfig(ctx, cfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(lockTimeoutPool.Close)

		f := newPGSkillPublishFixture(t, pool, artifacts, "r4_lock_55p03")
		// Wire both services on the lock_timeout pool (matching production's shared pool)
		// so AcquireUnifiedSkillPolicySharedLock hits real PG17 SQLSTATE 55P03 in BOTH
		// finishDecision AND post-commit cleanup!
		agents55P03 := New(lockTimeoutPool, artifacts, nil, nil, slog.New(slog.NewTextHandler(os.Stderr, nil)))
		cards55P03 := typedcard.New(lockTimeoutPool)
		cards55P03.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
			Rerun: true,
			Run:   agents55P03.RunAgentChangeDecision,
		})
		cards55P03.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, agents55P03.CleanupSkillPublishDecision)
		cards55P03.RegisterDecisionFailureReconciler(typedcard.DecisionKindAgentChange, agents55P03.ReconcileCommittedSkillPublishInTx)

		// Control: create and succeed one decision FIRST so we verify sweep & RunDecision never delete live succeeded blobs.
		decSucceeded, refsSucceeded, _ := f.createApprovedSkillDecision(t, "op_succeeded_ctrl")
		if _, err := f.cards.RunDecision(ctx, decSucceeded); err != nil {
			t.Fatalf("control succeeded RunDecision: %v", err)
		}

		// Failing decisions under 55P03 lock contention: one at finish-stage, one already-failed at cleanup-stage.
		decFail, refsFail, _ := f.createApprovedSkillDecision(t, "op_lock_55p03")
		decFailCleanup, refsFailCleanup, _ := f.createApprovedSkillDecision(t, "op_lock_55p03_cleanup")
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=clock_timestamp(), result='{"outcome":"policy conflict"}'::jsonb WHERE id=$1`, decFailCleanup); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id=NULL WHERE id=$1`, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}

		lockTx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = lockTx.Rollback(ctx) }()
		if err := store.New(lockTx).AcquireUnifiedSkillPolicyExclusiveLock(ctx); err != nil {
			t.Fatal(err)
		}

		_, err55P03 := cards55P03.RunDecision(ctx, decFail)
		var pgErr *pgconn.PgError
		if !errors.As(err55P03, &pgErr) || pgErr.Code != "55P03" {
			_ = lockTx.Rollback(ctx)
			t.Fatalf("finish-stage RunDecision err = %v, want PG SQLSTATE 55P03", err55P03)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refsFail[0].ObjectKey, refsFail[1].ObjectKey); remaining != 2 {
			_ = lockTx.Rollback(ctx)
			t.Fatalf("expected 2 / 2 blobs on finish-stage decision while lock held, got %d / 2", remaining)
		}

		_, cleanup55P03 := cards55P03.RunDecision(ctx, decFailCleanup)
		var cleanupPgErr *pgconn.PgError
		if !errors.Is(cleanup55P03, typedcard.ErrDecisionCleanupDeferred) || !errors.As(cleanup55P03, &cleanupPgErr) || cleanupPgErr.Code != "55P03" {
			_ = lockTx.Rollback(ctx)
			t.Fatalf("cleanup-stage RunDecision err = %v, want ErrDecisionCleanupDeferred + PG SQLSTATE 55P03", cleanup55P03)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refsFailCleanup[0].ObjectKey, refsFailCleanup[1].ObjectKey); remaining != 2 {
			_ = lockTx.Rollback(ctx)
			t.Fatalf("expected 2 / 2 blobs on cleanup-stage decision while lock held, got %d / 2", remaining)
		}

		// Simulate River exhausting all 5 attempts on decFail's decision.run job (state='discarded')
		// and release the lock; then run DB-backed SweepPendingSkillPublishCleanups on a brand-new
		// restarted typedcard.Service (ZERO manual RunDecision calls!).
		if _, err := pool.Exec(ctx, `UPDATE river_job
SET state = 'discarded', attempt = 5, finalized_at = now()
WHERE kind = 'decision.run' AND args->>'decision_id' = $1`, decFail); err != nil {
			t.Fatal(err)
		}
		if err := lockTx.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		freshCards := typedcard.New(pool)
		freshCards.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
			Rerun: true,
			Run:   f.agents.RunAgentChangeDecision,
		})
		freshCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		freshCards.RegisterDecisionFailureReconciler(typedcard.DecisionKindAgentChange, f.agents.ReconcileCommittedSkillPublishInTx)

		stats, sweepErr := freshCards.SweepPendingSkillPublishCleanups(ctx)
		if sweepErr != nil || stats.Cleaned != 2 {
			t.Fatalf("SweepPendingSkillPublishCleanups = (%+v, %v), want (Cleaned=2, nil)", stats, sweepErr)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refsFailCleanup[0].ObjectKey, refsFailCleanup[1].ObjectKey); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 remain on decFailCleanup after DB-backed sweeper", remaining)
		}
		var decFailStatus string
		if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id=$1`, decFail).Scan(&decFailStatus); err != nil {
			t.Fatal(err)
		}
		if decFailStatus != "failed" {
			t.Fatalf("decFail status after automatic sweeper recovery = %q, want failed", decFailStatus)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refsFail[0].ObjectKey, refsFail[1].ObjectKey); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 remain on decFail after automatic sweeper recovery", remaining)
		}
		// Succeeded control blobs MUST remain 2/2 INTACT after both RunDecision and SweepPendingSkillPublishCleanups!
		if _, err := f.cards.RunDecision(ctx, decSucceeded); err != nil {
			t.Fatalf("re-run RunDecision(succeeded): %v", err)
		}
		if remaining := countReadableStagedObjects(t, artifacts, refsSucceeded[0].ObjectKey, refsSucceeded[1].ObjectKey); remaining != 2 {
			t.Fatalf("control succeeded blobs corrupted: %d / 2 remain, want 2 / 2 INTACT", remaining)
		}
	})
}
