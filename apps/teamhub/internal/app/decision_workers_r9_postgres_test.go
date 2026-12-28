package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync/atomic"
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

func TestDecisionRunWorkerPostgresR9ConnectionDecisionsNeverCollide(t *testing.T) {
	ctx := t.Context()
	pool := setupRestartResumeHandlerPool(t)
	f := newR8DelegatedSkillFixture(t, pool, 0)
	baseEffects := f.countSubmitEffects(t)

	// Seed two distinct connection_auth decisions (D1, D2) for the EXACT SAME appKey
	// on the same delegated Task (different decision_id and connection_id), whose
	// delegated notice text does NOT embed decision_id.
	seedConnDecision := func(decID, msgID, connID string) {
		t.Helper()
		if _, err := pool.Exec(ctx, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments)
VALUES ($1, $2, $3, $4, 'Connect github', '[{"type":"text","text":"Connect github"}]'::jsonb)`,
			msgID, f.tenantID, f.roomID, f.agentActorID); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO message_cards(message_id, tenant_id, room_id, decision_owner_actor_id, card_type, intent, version)
VALUES ($1, $2, $3, $4, 'personal_notice', 'decision_requested', 1)`,
			msgID, f.tenantID, f.roomID, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}
		viewJSON := `{"app_key":"github","app_name":"GitHub","reason":"Need GitHub access"}`
		reqJSON := `{"app_key":"github"}`
		ansJSON, _ := json.Marshal(map[string]any{"decision": "approve", "connection_id": connID})
		if _, err := pool.Exec(ctx, `INSERT INTO decisions(
	id, tenant_id, room_id, message_id, kind, requested_by_actor_id, decider_actor_id, alter_ego_task_id,
	status, request, view, answer, result, decided_at, decided_by_actor_id, finished_at
) VALUES ($1, $2, $3, $4, 'connection_auth', $5, $6, $7, 'succeeded', $8::jsonb, $9::jsonb, $10::jsonb, '{"outcome":""}'::jsonb, clock_timestamp(), $6, clock_timestamp())`,
			decID, f.tenantID, f.roomID, msgID, f.agentActorID, f.sponsorActorID, f.taskID, reqJSON, viewJSON, ansJSON); err != nil {
			t.Fatal(err)
		}
	}

	dec1 := typedcard.NewDecisionID()
	dec2 := typedcard.NewDecisionID()
	seedConnDecision(dec1, "msg_r9_conn_1", "conn_github_1")
	seedConnDecision(dec2, "msg_r9_conn_2", "conn_github_2")

	worker := &decisionRunWorker{app: f.app}
	for _, decID := range []string{dec1, dec2} {
		job := &river.Job[jobs.DecisionRunArgs]{Args: jobs.DecisionRunArgs{DecisionID: decID}}
		if err := worker.Work(ctx, job); err != nil {
			t.Fatalf("worker.Work(%s) err = %v", decID, err)
		}
	}

	// Both distinct decisions MUST produce their own system input and submit_agent_turn effect!
	inputs := f.listSystemInputs(t)
	if len(inputs) != 2 || f.countSubmitEffects(t) != baseEffects+2 {
		t.Fatalf("R8-P1-1 collision: 2 distinct connection_auth decisions produced inputs=%d effectsDelta=%d, want (2, 2)",
			len(inputs), f.countSubmitEffects(t)-baseEffects)
	}
	var totalNoticeReplays, deliveredReplays, backfilled int
	if err := pool.QueryRow(ctx, `SELECT count(*),
       count(*) FILTER (WHERE convert_from(response_body, 'UTF8') = '{"delivered":true}'),
       count(*) FILTER (WHERE convert_from(response_body, 'UTF8') LIKE '%backfilled_legacy%')
FROM command_replays
WHERE scope = $1
  AND operation = $2`, "agent:"+f.agentMgmtID, "deliverDecisionNotice:"+f.taskID).Scan(&totalNoticeReplays, &deliveredReplays, &backfilled); err != nil {
		t.Fatal(err)
	}
	if totalNoticeReplays != 2 || deliveredReplays != 2 || backfilled != 0 {
		t.Fatalf("expected 2 delivered and 0 backfilled_legacy receipts for distinct decision_connection rows, got total=%d delivered=%d backfilled=%d",
			totalNoticeReplays, deliveredReplays, backfilled)
	}

	// Retrying both decisions must NOT emit any 3rd or 4th input!
	for _, decID := range []string{dec1, dec2} {
		job := &river.Job[jobs.DecisionRunArgs]{Args: jobs.DecisionRunArgs{DecisionID: decID}}
		if err := worker.Work(ctx, job); err != nil {
			t.Fatalf("retry worker.Work(%s) err = %v", decID, err)
		}
	}
	if len(f.listSystemInputs(t)) != 2 || f.countSubmitEffects(t) != baseEffects+2 {
		t.Fatalf("retries duplicated connection_auth notices: inputs=%d effectsDelta=%d, want (2, 2)",
			len(f.listSystemInputs(t)), f.countSubmitEffects(t)-baseEffects)
	}
}

func TestDecisionRunWorkerPostgresR9StalePendingNeverOverridesSucceeded(t *testing.T) {
	ctx := t.Context()
	pool := setupRestartResumeHandlerPool(t)
	f := newR8DelegatedSkillFixture(t, pool, 128) // 129 accounts -> unfenced pending failure
	decisionID, refs, pkgSHA := f.createApprovedDelegatedDecision(t, "op_r9_p12_race")
	baseEffects := f.countSubmitEffects(t)

	if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
		t.Fatal(err)
	}

	// Step 1: RunDecision commits unfenced failed (fence_status=pending) and returns stalePendingNotice,
	// simulating a worker paused BEFORE calling deliverDecisionNotice.
	stalePendingNotice, runErr := f.app.typedCards.RunDecision(ctx, decisionID)
	if !errors.Is(runErr, typedcard.ErrDecisionCleanupDeferred) {
		t.Fatalf("RunDecision err = %v, want ErrDecisionCleanupDeferred", runErr)
	}
	if stalePendingNotice.Status != "failed_pending_confirmation" {
		t.Fatalf("stalePendingNotice.Status = %q, want failed_pending_confirmation", stalePendingNotice.Status)
	}

	// Step 2: While worker is paused before delivering pending notice, late BASE commits AND
	// sweep promotes failed->succeeded and delivers the succeeded notice!
	f.seedCompletedBaseReplay(t, decisionID, pkgSHA)
	stats1, err1 := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx)
	if err1 != nil || stats1 != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
		t.Fatalf("promotion sweep = (%+v, %v), want ({Reconciled:1}, nil)", stats1, err1)
	}

	// Step 3: Now the paused worker resumes and delivers stalePendingNotice!
	// Locked decisions FOR UPDATE + live-status & monotonic rank guard MUST drop it as a strict no-op!
	if err := f.app.deliverDecisionNotice(ctx, stalePendingNotice); err != nil {
		t.Fatalf("stale deliverDecisionNotice err = %v, want nil no-op", err)
	}
	if res, err := f.app.taskDelegation.SendDecisionSystemInput(ctx, decisionID, stalePendingNotice.Status, stalePendingNotice.AgentManagementID, stalePendingNotice.AlterEgoTaskID, stalePendingNotice.Text); err != nil || !res.Replay {
		t.Fatalf("direct stale SendDecisionSystemInput = (%+v, %v), want (Replay=true, nil)", res, err)
	}

	inputs := f.listSystemInputs(t)
	if len(inputs) != 1 || !strings.Contains(inputs[0], "installed the Skill") || f.countSubmitEffects(t) != baseEffects+1 {
		t.Fatalf("stale pending notice leaked after succeeded: inputs=%v effectsDelta=%d, want 1 installed input",
			inputs, f.countSubmitEffects(t)-baseEffects)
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
	if dbStatus != "succeeded" || resObj["delegated_notified_status"] != "succeeded" {
		t.Fatalf("stale pending downgraded state: status=%q result=%s, want (succeeded, delegated_notified_status=succeeded)",
			dbStatus, string(resJSON))
	}

	// Subsequent sweep is strictly clean 0/0/0/0 with 0 extra inputs.
	stats2, err2 := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx)
	if err2 != nil || stats2 != (typedcard.SkillPublishCleanupSweepStats{}) || len(f.listSystemInputs(t)) != 1 {
		t.Fatalf("post-race sweep = (stats=%+v, err=%v, inputs=%d), want (zero, nil, 1)", stats2, err2, len(f.listSystemInputs(t)))
	}
	if rem := f.countReadableBlobs(t, refs); rem != 2 {
		t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", rem)
	}
}

func TestDecisionRunWorkerPostgresR9SweepNoticeCatchupAndPendingConfirmed(t *testing.T) {
	ctx := t.Context()

	t.Run("R8-P2-1 transient notify failure after discarded executing recovery is caught up on next sweep", func(t *testing.T) {
		pool := setupRestartResumeHandlerPool(t)
		f := newR8DelegatedSkillFixture(t, pool, 0)
		decisionID, refs, _ := f.createApprovedDelegatedDecision(t, "op_r9_p21_catchup")
		baseEffects := f.countSubmitEffects(t)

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

		logger := slog.New(slog.NewTextHandler(io.Discard, nil))
		timeoutApp := &App{
			logger:         logger,
			agents:         agentregistry.New(lockTimeoutPool, f.artifacts, nil, nil, logger),
			typedCards:     typedcard.New(lockTimeoutPool),
			taskDelegation: taskdelegation.New(lockTimeoutPool, nil),
		}
		timeoutApp.registerDecisionExecutors()

		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE river_job SET state = 'running', attempt = 1 WHERE kind = 'decision.run' AND args->>'decision_id' = $1`, decisionID); err != nil {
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

		worker := &decisionRunWorker{app: timeoutApp}
		job := &river.Job[jobs.DecisionRunArgs]{Args: jobs.DecisionRunArgs{DecisionID: decisionID}}
		for attempt := 1; attempt <= 5; attempt++ {
			workErr := worker.Work(ctx, job)
			var pgErr *pgconn.PgError
			if !errors.As(workErr, &pgErr) || pgErr.Code != "55P03" {
				t.Fatalf("attempt %d workErr = %v, want 55P03", attempt, workErr)
			}
		}
		if err := lockTx.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE river_job SET state='discarded', attempt=5, finalized_at=now() WHERE kind='decision.run' AND args->>'decision_id'=$1`, decisionID); err != nil {
			t.Fatal(err)
		}

		// Sweep 1: inject transient failure on notification delivery while recovery cleans 2/2 -> 0/2
		// and stamps staged_cleanup_completed_at!
		notifyErr := errors.New("transient delegated task inbox failure")
		var failNotify atomic.Bool
		failNotify.Store(true)
		f.app.typedCards.RegisterDecisionNoticeDeliverer(func(ctx context.Context, notice typedcard.DecisionNotice) error {
			if failNotify.Load() {
				return notifyErr
			}
			return f.app.deliverDecisionNotice(ctx, notice)
		})

		stats1, err1 := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx)
		if !errors.Is(err1, notifyErr) || stats1.Cleaned != 1 {
			t.Fatalf("sweep 1 with transient notify error = (%+v, %v), want (Cleaned=1, notifyErr)", stats1, err1)
		}
		if f.countReadableBlobs(t, refs) != 0 || len(f.listSystemInputs(t)) != 0 {
			t.Fatalf("after sweep 1: blobs=%d inputs=%d, want (0, 0)", f.countReadableBlobs(t, refs), len(f.listSystemInputs(t)))
		}

		// Clear transient fault -> Sweep 2 MUST catch up the undelivered notice even though
		// staged_cleanup_completed_at is already stamped!
		failNotify.Store(false)
		if _, err := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx); err != nil {
			t.Fatalf("sweep 2 catch-up err = %v", err)
		}
		if inputs := f.listSystemInputs(t); len(inputs) != 1 || !strings.Contains(inputs[0], "but it was not applied:") || f.countSubmitEffects(t) != baseEffects+1 {
			t.Fatalf("after sweep 2 catch-up: inputs=%v effectsDelta=%d, want 1 confirmed not-applied input",
				inputs, f.countSubmitEffects(t)-baseEffects)
		}

		// Sweeps 3..5 MUST deliver 0 additional notices!
		for round := 3; round <= 5; round++ {
			st, err := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx)
			if err != nil || st != (typedcard.SkillPublishCleanupSweepStats{}) || len(f.listSystemInputs(t)) != 1 || f.countSubmitEffects(t) != baseEffects+1 {
				t.Fatalf("sweep %d = (stats=%+v, err=%v, inputs=%d, effectsDelta=%d), want (zero, nil, 1, 1)",
					round, st, err, len(f.listSystemInputs(t)), f.countSubmitEffects(t)-baseEffects)
			}
		}
	})

	t.Run("R8-P2-3 delegated task 129->128 pending-to-confirmed finalization delivers definitive not-applied notice once", func(t *testing.T) {
		pool := setupRestartResumeHandlerPool(t)
		f := newR8DelegatedSkillFixture(t, pool, 128) // 129 accounts -> unfenced pending failure
		decisionID, refs, _ := f.createApprovedDelegatedDecision(t, "op_r9_p23_del")
		baseEffects := f.countSubmitEffects(t)

		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}

		worker := &decisionRunWorker{app: f.app}
		job := &river.Job[jobs.DecisionRunArgs]{Args: jobs.DecisionRunArgs{DecisionID: decisionID}}
		if err := worker.Work(ctx, job); err != nil {
			t.Fatalf("initial worker.Work err = %v", err)
		}
		inputs1 := f.listSystemInputs(t)
		if len(inputs1) != 1 || !strings.Contains(inputs1[0], "final confirmation is pending") || f.countSubmitEffects(t) != baseEffects+1 {
			t.Fatalf("after 129-account worker run: inputs=%v effectsDelta=%d, want 1 pending input", inputs1, f.countSubmitEffects(t)-baseEffects)
		}

		// Reduce accounts 129 -> 128 with NO late publish -> sweep cleans 2/2->0/2, transitions
		// fence_status pending->confirmed, and delivers 1 definitive not-applied notice!
		if _, err := pool.Exec(ctx, `DELETE FROM accounts WHERE id = 'acc_r8_extra_000'`); err != nil {
			t.Fatal(err)
		}
		stats1, err1 := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx)
		if err1 != nil || stats1 != (typedcard.SkillPublishCleanupSweepStats{Cleaned: 1}) {
			t.Fatalf("129->128 sweep = (%+v, %v), want ({Cleaned:1}, nil)", stats1, err1)
		}
		if f.countReadableBlobs(t, refs) != 0 {
			t.Fatalf("blobs after 129->128 sweep = %d / 2, want 0 / 2", f.countReadableBlobs(t, refs))
		}
		inputs2 := f.listSystemInputs(t)
		if len(inputs2) != 2 || !strings.Contains(inputs2[1], "but it was not applied:") || f.countSubmitEffects(t) != baseEffects+2 {
			t.Fatalf("after 129->128 confirmation: inputs=%v effectsDelta=%d, want [pending, confirmed not-applied]",
				inputs2, f.countSubmitEffects(t)-baseEffects)
		}

		// Subsequent 3 sweeps + worker.Work emit 0 further notices!
		for round := range 3 {
			st, err := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx)
			if err != nil || st != (typedcard.SkillPublishCleanupSweepStats{}) {
				t.Fatalf("repeat sweep %d = (%+v, %v), want (zero, nil)", round+1, st, err)
			}
		}
		if err := worker.Work(ctx, job); err != nil {
			t.Fatalf("post-confirmation worker.Work err = %v", err)
		}
		if len(f.listSystemInputs(t)) != 2 || f.countSubmitEffects(t) != baseEffects+2 {
			t.Fatalf("repeats duplicated notices: inputs=%d effectsDelta=%d, want (2, 2)",
				len(f.listSystemInputs(t)), f.countSubmitEffects(t)-baseEffects)
		}
	})
}
