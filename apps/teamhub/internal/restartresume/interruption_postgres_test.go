package restartresume_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/restartresume"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestFinishInterruptionAtomicity(t *testing.T) {
	f := newTracedFixture(t, -1, -1, epochTracer{})
	ctx := t.Context()
	f.mustExec("INSERT INTO agent_service_epochs(epoch) VALUES ('old')")
	started := f.now.Add(-time.Minute)
	for i, cause := range []string{"process_interrupted", "computer_disconnected", "update_install", "rate_limited"} {
		id := fmt.Sprintf("finish-%d", i)
		f.seedMetaRun(id, "msg-"+id, "running", "foreground", "default", nil, started, started, started, "old")
		input := agentruntimestate.FinishLocalRunInput{ContextKey: f.contextKey, RunID: id, Epoch: "old", Terminal: json.RawMessage(fmt.Sprintf(`{"type":"failed","error":%q}`, cause))}
		attempt, cancel := context.WithCancel(ctx)
		tr := &epochTrace{before: func(sql string) {
			if strings.HasPrefix(sql, "-- name: GetRestartResumeRunSnapshot ") {
				cancel()
			}
		}}
		_, err := f.runtimeState.FinishLocalRun(context.WithValue(attempt, epochTraceKey{}, tr), input)
		injected := attempt.Err() != nil
		cancel()
		q := store.New(f.pool)
		if cause == "rate_limited" {
			if err != nil || injected {
				t.Errorf("ordinary failure ran recovery: %v, snapshot=%v", err, injected)
			}
			if _, err = q.GetRestartRecoveryBySourceRunID(ctx, id); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("ordinary terminal recovery: %v", err)
			}
			continue
		}
		run, readErr := q.GetAgentLocalRun(ctx, store.GetAgentLocalRunParams{RunID: id, ContextKey: f.contextKey})
		if !injected || err == nil || readErr != nil || run.Status != "running" {
			t.Errorf("%s cancellation injected=%v finish=%v read=%v status=%s", cause, injected, err, readErr, run.Status)
		}
		for range 2 {
			if _, err = f.runtimeState.FinishLocalRun(ctx, input); err != nil {
				t.Fatal(err)
			}
		}
		rec, err := q.GetRestartRecoveryBySourceRunID(ctx, id)
		if err != nil || rec.RecoveryState != restartresume.StateScheduled || rec.InterruptedCause != cause {
			t.Errorf("%s after retry: %s %s %v", cause, rec.RecoveryState, rec.InterruptedCause, err)
		}
	}
	epoch, err := f.runtimeState.StartEpoch(ctx, "new")
	var total int
	if err != nil || len(epoch.InterruptedRunIDs) != 0 {
		t.Fatalf("next epoch: %+v %v", epoch, err)
	}
	if err := f.pool.QueryRow(ctx, "SELECT count(*) FROM agent_run_restart_recoveries").Scan(&total); err != nil || total != 3 {
		t.Fatalf("after retry and next epoch: records=%d err=%v", total, err)
	}
}

func TestLateObservationCannotUndoManualResume(t *testing.T) {
	f := newTracedFixture(t, -1, -1, epochTracer{})
	ctx := t.Context()
	started := f.now.Add(-time.Minute)
	f.seedMetaRun("source", "msg", "failed", "foreground", "default", nil, started, started, started, "old")
	var resumed string
	tr := &epochTrace{before: func(sql string) {
		if !strings.HasPrefix(sql, "-- name: UpsertRestartRecoveryRecord ") && !strings.HasPrefix(sql, "-- name: InsertInterruptedRecovery ") {
			return
		}
		result, err := f.svc.ManualResumeRun(ctx, f.tenantID, f.roomID, "source", "manual")
		if err != nil || result.ResumedRunID == "" {
			t.Fatalf("manual: %+v %v", result, err)
		}
		resumed = result.ResumedRunID
	}}
	_, err := f.svc.RecordInterruptedRun(context.WithValue(ctx, epochTraceKey{}, tr), restartresume.InterruptedRunObservation{RunID: "source"})
	if err != nil || resumed == "" {
		t.Fatalf("late write after %q: %v", resumed, err)
	}
	for range 2 {
		stats, err := f.svc.Sweep(ctx)
		if err != nil || stats.Dispatched != 0 {
			t.Fatalf("sweep: %+v %v", stats, err)
		}
		rec, err := store.New(f.pool).GetRestartRecoveryBySourceRunID(ctx, "source")
		if err != nil || rec.RecoveryState != restartresume.StateResumed || rec.ResumedRunID.String != resumed || rec.RecoveryOrigin.String != restartresume.OriginManualResume || rec.AttemptNumber != 0 || rec.NextEligibleAt.Valid || rec.ManualRequestID.String != "manual" {
			t.Fatalf("late observation: state=%s resumed=%s origin=%s attempt=%d err=%v", rec.RecoveryState, rec.ResumedRunID.String, rec.RecoveryOrigin.String, rec.AttemptNumber, err)
		}
	}
}

func TestEpochConsumesOnlyObservedHints(t *testing.T) {
	f := newTracedFixture(t, -1, -1, epochTracer{})
	ctx := t.Context()
	f.mustExec("INSERT INTO agent_service_epochs(epoch) VALUES ('old')")
	started := f.now.Add(-time.Minute)
	f.seedMetaRun("source", "msg", "running", "foreground", "default", nil, started, started, started, "old")
	hint, err := f.svc.RecordShutdownHint(ctx, f.tenantID, f.humanActorID, f.computerID, restartresume.ShutdownHintCleanRestartUpdate)
	if err != nil {
		t.Fatal(err)
	}
	// Same reported_at, higher ID, uncommitted when the first decision reads its hint.
	pending, err := f.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer pending.Rollback(ctx)
	if _, err := pending.Exec(ctx, `INSERT INTO restart_resume_shutdown_hints(id,tenant_id,computer_id,cause,reported_at,expires_at)
        VALUES ('z-late',$1,$2,'manual_quit',$3,$4), ('other-tenant','elsewhere',$2,'manual_quit',$3,$4),
               ('other-device',$1,'elsewhere','manual_quit',$3,$4)`, f.tenantID, f.computerID, hint.ReportedAt, hint.ExpiresAt); err != nil {
		t.Fatal(err)
	}
	committed := false
	tr := &epochTrace{before: func(sql string) {
		if !strings.HasPrefix(sql, "-- name: UpsertRestartRecoveryRecord ") && !strings.HasPrefix(sql, "-- name: InsertInterruptedRecovery ") {
			return
		}
		if err := pending.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		committed = true
	}}
	if _, err := f.runtimeState.StartEpoch(context.WithValue(ctx, epochTraceKey{}, tr), "new"); err != nil || !committed {
		t.Fatalf("interleaving=%v: %v", committed, err)
	}
	if _, err := f.runtimeState.StartEpoch(ctx, "empty"); err != nil {
		t.Fatal(err)
	}
	var consumed []string
	if err := f.pool.QueryRow(ctx, "SELECT array_agg(id ORDER BY id) FROM restart_resume_shutdown_hints WHERE consumed_at IS NOT NULL").Scan(&consumed); err != nil || len(consumed) != 1 || consumed[0] != hint.ID {
		t.Errorf("consumed=%v want only %q, err=%v", consumed, hint.ID, err)
	}
	f.mustExec("UPDATE local_computers SET status='online'")
	stats, err := f.svc.Sweep(ctx)
	if err != nil || stats.Dispatched != 0 || stats.Suppressed != 1 {
		t.Fatalf("late manual quit: %+v %v", stats, err)
	}
	rec, err := store.New(f.pool).GetRestartRecoveryBySourceRunID(ctx, "source")
	if err != nil || rec.RecoveryState != restartresume.StateSuppressedManualQuit || rec.ResumedRunID.Valid {
		t.Fatalf("late manual quit: state=%s err=%v", rec.RecoveryState, err)
	}
}

// The second context observes the late quit. It cannot consume the first
// context's only remaining evidence before that scheduled source is rechecked.
func TestQuitBetweenDecisionsOnOneComputer(t *testing.T) {
	f := newTracedFixture(t, -1, -1, epochTracer{})
	ctx := t.Context()
	f.mustExec("INSERT INTO agent_service_epochs(epoch) VALUES ('old')")
	started := f.now.Add(-time.Minute)
	f.seedMetaRun("a", "msg-a", "running", "foreground", "default", nil, started, started, started, "old")
	f.contextKey, f.roomID, _, _ = f.addSecondaryMetaContext("other", "codex", "gpt-5.3-codex")
	f.seedMetaRun("b", "msg-b", "running", "foreground", "default", nil, started, started, started, "old")
	reported := false
	tr := &epochTrace{before: func(sql string) {
		if reported || !strings.HasPrefix(sql, "-- name: InsertInterruptedRecovery ") {
			return
		}
		if _, err := f.svc.RecordShutdownHint(ctx, f.tenantID, f.humanActorID, f.computerID, restartresume.ShutdownHintManualQuit); err != nil {
			t.Fatal(err)
		}
		reported = true
	}}
	if _, err := f.runtimeState.StartEpoch(context.WithValue(ctx, epochTraceKey{}, tr), "new"); err != nil || !reported {
		t.Fatalf("reported=%t err=%v", reported, err)
	}
	f.mustExec("UPDATE local_computers SET status='online'")
	stats, err := f.svc.Sweep(ctx)
	if err != nil || stats.Suppressed != 1 || stats.Dispatched != 0 {
		t.Fatalf("first decision: %+v %v", stats, err)
	}
	var suppressed int
	if err := f.pool.QueryRow(ctx, `SELECT count(*) FROM agent_run_restart_recoveries WHERE recovery_state='suppressed_manual_quit' AND resumed_run_id IS NULL`).Scan(&suppressed); err != nil || suppressed != 2 {
		t.Fatalf("suppressed=%d err=%v", suppressed, err)
	}
}

func TestNewerUpgradeStillWinsAtDispatch(t *testing.T) {
	f := newFixture(t, -1, -1)
	ctx := t.Context()
	f.mustExec("INSERT INTO agent_service_epochs(epoch) VALUES ('old')")
	started := f.now.Add(-time.Minute)
	f.seedMetaRun("active", "msg", "running", "foreground", "default", nil, started, started, started, "old")
	f.mustExec(`INSERT INTO restart_resume_shutdown_hints(id,tenant_id,computer_id,cause,reported_at,expires_at)
      VALUES ('a',$1,$2,'manual_quit',$3,$4),('b',$1,$2,'clean_restart_update',$3,$4)`, f.tenantID, f.computerID, f.now, f.now.Add(time.Hour))
	if _, err := f.runtimeState.StartEpoch(ctx, "new"); err != nil {
		t.Fatal(err)
	}
	f.mustExec("UPDATE local_computers SET status='online'")
	stats, err := f.svc.Sweep(ctx)
	if err != nil || stats.Dispatched != 1 {
		t.Fatalf("superseded quit: %+v %v", stats, err)
	}
}
