package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func newLockTimeoutApp(t *testing.T, pool *pgxpool.Pool, f *r8DelegatedSkillFixture, lockTimeout string) *App {
	t.Helper()
	cfg := pool.Config().Copy()
	cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
		_, err := conn.Exec(ctx, "SET lock_timeout = '"+lockTimeout+"'")
		return err
	}
	timeoutPool, err := pgxpool.NewWithConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(timeoutPool.Close)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	timeoutApp := &App{
		logger:         logger,
		agents:         agentregistry.New(timeoutPool, f.artifacts, nil, nil, logger),
		typedCards:     typedcard.New(timeoutPool),
		taskDelegation: taskdelegation.New(timeoutPool, nil),
	}
	timeoutApp.registerDecisionExecutors()
	return timeoutApp
}

func (f *r8DelegatedSkillFixture) listRoomHandoffBodies(t *testing.T) []string {
	t.Helper()
	rows, err := f.pool.Query(t.Context(), `SELECT body
FROM messages
WHERE room_id = $1
  AND card_context_message_id IS NOT NULL
ORDER BY created_at ASC, id ASC`, f.roomID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var body string
		if err := rows.Scan(&body); err != nil {
			t.Fatal(err)
		}
		out = append(out, body)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestDecisionRunWorkerPostgresR10LegacyFailedDeferredNeverFalseNotApplied(t *testing.T) {
	ctx := t.Context()

	for _, delegated := range []bool{true, false} {
		mode := "room"
		if delegated {
			mode = "delegated"
		}
		t.Run("R9-P1-1_"+mode+"_legacy_BASE_failed_55P03_emits_0_not_applied_then_promotes_to_succeeded", func(t *testing.T) {
			pool := setupRestartResumeHandlerPool(t)
			f := newR8DelegatedSkillFixture(t, pool, 0)
			decisionID, refs, pkgSHA := f.createApprovedDelegatedDecision(t, "op_r10_p11_"+mode)
			if !delegated {
				if _, err := pool.Exec(ctx, `UPDATE decisions SET alter_ego_task_id = NULL WHERE id = $1`, decisionID); err != nil {
					t.Fatal(err)
				}
			}
			baseEffects := f.countSubmitEffects(t)

			// Seed legacy BASE state: BASE already committed 1 completed replay + 1 manifest
			// with 2/2 readable blobs, while a concurrent BASE row marked status='failed'
			// WITHOUT fence_status and WITHOUT any prior notice.
			f.seedCompletedBaseReplay(t, decisionID, pkgSHA)
			if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed',
    finished_at = clock_timestamp() - interval '5 minutes',
    result = '{"outcome":"legacy base fail before replay check"}'::jsonb
WHERE id = $1`, decisionID); err != nil {
				t.Fatal(err)
			}

			// Hold unified Skill policy exclusive lock -> cleanup hits 55P03 (Deferred=1).
			lockTx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = lockTx.Rollback(ctx) }()
			if err := store.New(lockTx).AcquireUnifiedSkillPolicyExclusiveLock(ctx); err != nil {
				t.Fatal(err)
			}

			timeoutApp := newLockTimeoutApp(t, pool, f, "80ms")
			stats1, err1 := timeoutApp.typedCards.SweepPendingSkillPublishCleanups(ctx)
			var pgErr *pgconn.PgError
			if !errors.As(err1, &pgErr) || pgErr.Code != "55P03" || stats1.Deferred != 1 {
				t.Fatalf("sweep 1 under policy lock = (%+v, %v), want (Deferred=1, 55P03)", stats1, err1)
			}

			// Direct RunDecision retry while policy lock is still held must ALSO emit 0 false notices!
			worker := &decisionRunWorker{app: timeoutApp}
			job := &river.Job[jobs.DecisionRunArgs]{Args: jobs.DecisionRunArgs{DecisionID: decisionID}}
			if workErr := worker.Work(ctx, job); workErr != nil {
				t.Fatalf("worker.Work deferred cleanup err = %v, want nil (logged deferred)", workErr)
			}

			// Assert ZERO false "not applied" notices emitted while replay check was deferred!
			if delegated {
				if inputs := f.listSystemInputs(t); len(inputs) != 0 || f.countSubmitEffects(t) != baseEffects {
					t.Fatalf("false delegated notice emitted on deferred legacy failed: inputs=%v effectsDelta=%d",
						inputs, f.countSubmitEffects(t)-baseEffects)
				}
			} else {
				if bodies := f.listRoomHandoffBodies(t); len(bodies) != 0 {
					t.Fatalf("false Room notice emitted on deferred legacy failed: bodies=%v", bodies)
				}
			}
			if rem := f.countReadableBlobs(t, refs); rem != 2 {
				t.Fatalf("blobs under deferred lock = %d / 2, want 2 / 2 INTACT", rem)
			}

			// Release lock -> next sweep promotes directly to succeeded and emits strictly 1 succeeded notice!
			if err := lockTx.Rollback(ctx); err != nil {
				t.Fatal(err)
			}
			stats2, err2 := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx)
			if err2 != nil || stats2 != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
				t.Fatalf("sweep 2 after lock release = (%+v, %v), want ({Reconciled:1}, nil)", stats2, err2)
			}

			var dbStatus string
			if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id = $1`, decisionID).Scan(&dbStatus); err != nil {
				t.Fatal(err)
			}
			if dbStatus != "succeeded" {
				t.Fatalf("status after reconciliation = %q, want succeeded", dbStatus)
			}
			if rem := f.countReadableBlobs(t, refs); rem != 2 {
				t.Fatalf("blobs after reconciliation = %d / 2, want 2 / 2 INTACT", rem)
			}

			if delegated {
				inputs := f.listSystemInputs(t)
				if len(inputs) != 1 || !strings.Contains(inputs[0], "installed the Skill") || strings.Contains(inputs[0], "not applied") || f.countSubmitEffects(t) != baseEffects+1 {
					t.Fatalf("delegated notices after promotion = %v (effectsDelta=%d), want strictly 1 succeeded notice",
						inputs, f.countSubmitEffects(t)-baseEffects)
				}
			} else {
				bodies := f.listRoomHandoffBodies(t)
				if len(bodies) != 1 || !strings.Contains(bodies[0], "installed the Skill") || strings.Contains(bodies[0], "not applied") {
					t.Fatalf("Room notices after promotion = %v, want strictly 1 succeeded notice", bodies)
				}
			}

			// Subsequent sweep emits 0 further notices.
			stats3, err3 := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx)
			if err3 != nil || stats3 != (typedcard.SkillPublishCleanupSweepStats{}) {
				t.Fatalf("sweep 3 = (%+v, %v), want (zero, nil)", stats3, err3)
			}
			if delegated {
				if len(f.listSystemInputs(t)) != 1 {
					t.Fatalf("delegated inputs after sweep 3 = %d, want 1", len(f.listSystemInputs(t)))
				}
			} else {
				if len(f.listRoomHandoffBodies(t)) != 1 {
					t.Fatalf("Room messages after sweep 3 = %d, want 1", len(f.listRoomHandoffBodies(t)))
				}
			}
		})
	}
}

func TestDecisionRunWorkerPostgresR10RoomSweepBroadCatchupAfterDiscard(t *testing.T) {
	ctx := t.Context()

	for _, directSucceeded := range []bool{false, true} {
		name := "R9-P2-1a_Room_discard_recovery_normal_failed_catches_up_after_Room_write_fault"
		if directSucceeded {
			name = "R9-P2-1b_Room_discard_recovery_direct_replayed_succeeded_catches_up_after_Room_write_fault"
		}
		t.Run(name, func(t *testing.T) {
			pool := setupRestartResumeHandlerPool(t)
			f := newR8DelegatedSkillFixture(t, pool, 0)
			decisionID, refs, pkgSHA := f.createApprovedDelegatedDecision(t, "op_r10_p21_"+name[:10])
			// Make this a Room Agent Skill publish decision (alter_ego_task_id IS NULL).
			if _, err := pool.Exec(ctx, `UPDATE decisions SET alter_ego_task_id = NULL WHERE id = $1`, decisionID); err != nil {
				t.Fatal(err)
			}
			if !directSucceeded {
				if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := pool.Exec(ctx, `UPDATE river_job SET state = 'running', attempt = 1 WHERE kind = 'decision.run' AND args->>'decision_id' = $1`, decisionID); err != nil {
				t.Fatal(err)
			}

			// Step 1: Exhaust 5/5 River decision.run attempts with 55P03 on policy lock -> discarded.
			timeoutApp := newLockTimeoutApp(t, pool, f, "80ms")
			policyLockTx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = policyLockTx.Rollback(ctx) }()
			if err := store.New(policyLockTx).AcquireUnifiedSkillPolicyExclusiveLock(ctx); err != nil {
				t.Fatal(err)
			}

			worker := &decisionRunWorker{app: timeoutApp}
			job := &river.Job[jobs.DecisionRunArgs]{Args: jobs.DecisionRunArgs{DecisionID: decisionID}}
			for attempt := 1; attempt <= 5; attempt++ {
				workErr := worker.Work(ctx, job)
				var pgErr *pgconn.PgError
				if !errors.As(workErr, &pgErr) || pgErr.Code != "55P03" {
					t.Fatalf("attempt %d workErr = %v, want 55P03", attempt, workErr)
				}
			}
			if err := policyLockTx.Rollback(ctx); err != nil {
				t.Fatal(err)
			}
			if _, err := pool.Exec(ctx, `UPDATE river_job SET state = 'discarded', attempt = 5, finalized_at = now() WHERE kind = 'decision.run' AND args->>'decision_id' = $1`, decisionID); err != nil {
				t.Fatal(err)
			}

			if directSucceeded {
				// Late BASE commit while decision is stalled in executing -> recovery replays directly to succeeded!
				f.seedCompletedBaseReplay(t, decisionID, pkgSHA)
			}

			// Step 2: Inject transient Room handoff write failure by locking
			// message_cards FOR UPDATE (acquired exclusively by HandOffDecision,
			// never by claimDecision/finishDecision/cleanup) while Sweep 1
			// recovers stalled executing -> commits terminal state (and cleans
			// blobs on normal failed), then fails Room HandOffDecision with 55P03!
			cardLockTx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = cardLockTx.Rollback(ctx) }()
			var lockedCard int
			if err := cardLockTx.QueryRow(ctx, `SELECT 1 FROM message_cards WHERE message_id = (SELECT message_id FROM decisions WHERE id = $1) FOR UPDATE`, decisionID).Scan(&lockedCard); err != nil {
				t.Fatal(err)
			}

			stats1, err1 := timeoutApp.typedCards.SweepPendingSkillPublishCleanups(ctx)
			var pgErr *pgconn.PgError
			if !errors.As(err1, &pgErr) || pgErr.Code != "55P03" {
				t.Fatalf("sweep 1 under card lock = (%+v, %v), want 55P03 on Room handoff", stats1, err1)
			}
			if bodies := f.listRoomHandoffBodies(t); len(bodies) != 0 {
				t.Fatalf("Room messages after faulted sweep 1 = %v, want 0", bodies)
			}

			var dbStatus string
			var resJSON json.RawMessage
			if err := pool.QueryRow(ctx, `SELECT status, result FROM decisions WHERE id = $1`, decisionID).Scan(&dbStatus, &resJSON); err != nil {
				t.Fatal(err)
			}
			var resObj map[string]any
			if err := json.Unmarshal(resJSON, &resObj); err != nil {
				t.Fatal(err)
			}
			if directSucceeded {
				if dbStatus != "succeeded" || stats1.Reconciled != 1 || resObj["reconciled_from_failed"] != nil {
					t.Fatalf("direct-replayed succeeded state after sweep 1: status=%q stats=%+v result=%s", dbStatus, stats1, string(resJSON))
				}
				if rem := f.countReadableBlobs(t, refs); rem != 2 {
					t.Fatalf("direct-replayed blobs = %d / 2, want 2 / 2 INTACT", rem)
				}
			} else {
				completedAt, ok := resObj["staged_cleanup_completed_at"].(string)
				if dbStatus != "failed" || stats1.Cleaned != 1 || resObj["fence_status"] != "confirmed" || !ok || strings.TrimSpace(completedAt) == "" {
					t.Fatalf("normal recovered failed state after sweep 1: status=%q stats=%+v result=%s", dbStatus, stats1, string(resJSON))
				}
				if rem := f.countReadableBlobs(t, refs); rem != 0 {
					t.Fatalf("normal recovered failed blobs = %d / 2, want 0 / 2", rem)
				}
			}

			// Step 3: Clear card lock -> brand-new fresh service Sweep 2 MUST catch up the Room notice (0 -> 1)!
			if err := cardLockTx.Rollback(ctx); err != nil {
				t.Fatal(err)
			}
			freshCards := typedcard.New(pool)
			freshCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.app.agents.CleanupSkillPublishDecision)
			if _, err := freshCards.SweepPendingSkillPublishCleanups(ctx); err != nil {
				t.Fatalf("fresh sweep 2 catch-up err = %v", err)
			}

			bodies2 := f.listRoomHandoffBodies(t)
			wantSubstring := "but it was not applied:"
			wantRoomStatus := "failed"
			if directSucceeded {
				wantSubstring = "installed the Skill"
				wantRoomStatus = "succeeded"
			}
			if len(bodies2) != 1 || !strings.Contains(bodies2[0], wantSubstring) {
				t.Fatalf("Room messages after sweep 2 = %v, want 1 message containing %q", bodies2, wantSubstring)
			}
			if err := pool.QueryRow(ctx, `SELECT result FROM decisions WHERE id = $1`, decisionID).Scan(&resJSON); err != nil {
				t.Fatal(err)
			}
			resObj = nil
			if err := json.Unmarshal(resJSON, &resObj); err != nil {
				t.Fatal(err)
			}
			if resObj["room_notified_status"] != wantRoomStatus {
				t.Fatalf("room_notified_status = %v, want %q (result=%s)", resObj["room_notified_status"], wantRoomStatus, string(resJSON))
			}

			// Step 4: Subsequent sweeps deliver 0 additional Room messages.
			for round := 3; round <= 4; round++ {
				st, err := freshCards.SweepPendingSkillPublishCleanups(ctx)
				if err != nil || st != (typedcard.SkillPublishCleanupSweepStats{}) {
					t.Fatalf("sweep %d = (%+v, %v), want (zero, nil)", round, st, err)
				}
				if got := len(f.listRoomHandoffBodies(t)); got != 1 {
					t.Fatalf("Room messages after sweep %d = %d, want 1", round, got)
				}
			}
		})
	}
}
