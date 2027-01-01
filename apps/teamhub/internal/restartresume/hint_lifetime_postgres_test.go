package restartresume_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/restartresume"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Keep the production database clock. Only the scheduler delays are disabled.
func liveClockFixture(t *testing.T) *fixtureEnv {
	f := newTracedFixture(t, -1, -1, epochTracer{})
	f.svc = restartresume.New(f.pool, restartresume.Options{ParentCtx: t.Context(), SettleWindow: -1, StaggerMin: -1, StaggerMax: -1})
	t.Cleanup(f.svc.Close)
	f.runtimeState.Close()
	f.runtimeState = agentruntimestate.New(f.pool)
	t.Cleanup(f.runtimeState.Close)
	f.runtimeState.OnRunsInterrupted(f.svc.HandleInterruptedRuns)
	f.mustExec("INSERT INTO agent_service_epochs(epoch) VALUES ('old')")
	return f
}

func reportHint(t testing.TB, f *fixtureEnv, cause string) restartresume.ShutdownHint {
	t.Helper()
	h, err := f.svc.RecordShutdownHint(t.Context(), f.tenantID, f.humanActorID, f.computerID, cause)
	if err != nil {
		t.Fatal(err)
	}
	ttl := restartresume.UpdateRestartHintTTL
	if cause == restartresume.ShutdownHintManualQuit {
		ttl = restartresume.ManualQuitHintTTL
	}
	if got := h.ExpiresAt.Sub(h.ReportedAt); got > ttl || got < ttl-time.Minute {
		t.Fatalf("%s TTL %v", cause, got)
	}
	return h
}

func finishInterrupted(t *testing.T, f *fixtureEnv, run, epoch string) {
	t.Helper()
	_, err := f.runtimeState.FinishLocalRun(t.Context(), agentruntimestate.FinishLocalRunInput{RunID: run, ContextKey: f.contextKey, Epoch: epoch, Terminal: json.RawMessage(`{"type":"failed","error":"process_interrupted"}`)})
	if err != nil {
		t.Fatal(err)
	}
}

func requireRecovery(t *testing.T, f *fixtureEnv, id, state, cause string) {
	t.Helper()
	rec, err := store.New(f.pool).GetRestartRecoveryBySourceRunID(t.Context(), id)
	if err != nil || rec.RecoveryState != state || rec.InterruptedCause != cause {
		t.Fatalf("%s state=%s cause=%s want %s/%s err=%v", id, rec.RecoveryState, rec.InterruptedCause, state, cause, err)
	}
}

func TestUpgradeDoesNotReviveEarlierQuit(t *testing.T) {
	for _, upgrade := range []string{restartresume.ShutdownHintCleanRestartUpdate, restartresume.ShutdownHintForceSwitchUpdate} {
		for _, entry := range []string{"epoch", "finish"} {
			t.Run(upgrade+"/"+entry, func(t *testing.T) {
				f := liveClockFixture(t)
				at := f.now.Add(-time.Minute)
				f.seedMetaRun("source", "msg", "running", "foreground", "default", nil, at, at, at, "old")
				reportHint(t, f, restartresume.ShutdownHintManualQuit)
				reportHint(t, f, upgrade)
				if entry == "finish" {
					finishInterrupted(t, f, "source", "old")
				}
				if _, err := f.runtimeState.StartEpoch(t.Context(), "new"); err != nil {
					t.Fatal(err)
				}
				requireRecovery(t, f, "source", restartresume.StateScheduled, upgrade)
				// Advance the persisted timeline, preserving both real TTLs and their order.
				f.mustExec("UPDATE restart_resume_shutdown_hints SET reported_at=reported_at-interval '16 minutes',expires_at=expires_at-interval '16 minutes',consumed_at=consumed_at-interval '16 minutes'")
				f.mustExec("UPDATE agent_local_runs SET started_at=started_at-interval '16 minutes',created_at=created_at-interval '16 minutes',finished_at=finished_at-interval '16 minutes'")
				f.mustExec("UPDATE agent_run_restart_recoveries SET created_at=created_at-interval '16 minutes', last_activity_at=last_activity_at-interval '16 minutes'")
				f.mustExec("UPDATE local_computers SET status='online',last_seen_at=clock_timestamp()")
				stats, err := f.svc.Sweep(t.Context())
				if err != nil || stats.Dispatched != 1 {
					t.Fatalf("after 16m: %+v %v", stats, err)
				}
				requireRecovery(t, f, "source", restartresume.StateResumed, upgrade)
			})
		}
	}
}

func TestQuitCannotCrossEmptyEpoch(t *testing.T) {
	for _, mode := range []string{"finish", "idle"} {
		t.Run(mode, func(t *testing.T) {
			f := liveClockFixture(t)
			at := f.now.Add(-time.Minute)
			if mode == "finish" {
				f.seedMetaRun("source", "msg", "running", "foreground", "default", nil, at, at, at, "old")
			}
			h := reportHint(t, f, restartresume.ShutdownHintManualQuit)
			if mode == "finish" {
				finishInterrupted(t, f, "source", "old")
				requireRecovery(t, f, "source", restartresume.StateSuppressedManualQuit, restartresume.CauseManualQuit)
			}
			for _, epoch := range []string{"empty", "again"} {
				if e, err := f.runtimeState.StartEpoch(t.Context(), epoch); err != nil || len(e.InterruptedRunIDs) != 0 {
					t.Fatal(e, err)
				}
			}
			f.mustExec("UPDATE local_computers SET status='online',last_seen_at=clock_timestamp()")
			requireActiveHints(t, f, 0)
			var now time.Time
			if err := f.pool.QueryRow(t.Context(), "SELECT clock_timestamp()").Scan(&now); err != nil || now.Sub(h.ReportedAt) > 5*time.Second {
				t.Fatalf("missed 5s window: %v %v", now.Sub(h.ReportedAt), err)
			}
			f.seedMetaRun("new", "msg-new", "running", "foreground", "default", nil, now, now, now, "again")
			if _, err := f.runtimeState.StartEpoch(t.Context(), "last"); err != nil {
				t.Fatal(err)
			}
			requireRecovery(t, f, "new", restartresume.StateScheduled, restartresume.CauseProcessInterrupted)
		})
	}
}

func TestDeviceHintSnapshot(t *testing.T) {
	for _, first := range []string{restartresume.ShutdownHintManualQuit, restartresume.ShutdownHintCleanRestartUpdate} {
		t.Run(first, func(t *testing.T) {
			f := liveClockFixture(t)
			at := f.now.Add(-time.Minute)
			f.seedMetaRun("a", "ma", "running", "foreground", "default", nil, at, at, at, "old")
			f.contextKey, f.roomID, _, _ = f.addSecondaryMetaContext("b", "codex", "gpt-5.3-codex")
			f.seedMetaRun("b", "mb", "running", "foreground", "default", nil, at, at, at, "old")
			reportHint(t, f, first)
			second := restartresume.ShutdownHintManualQuit
			want := restartresume.StateScheduled
			if first == second {
				second = restartresume.ShutdownHintCleanRestartUpdate
				want = restartresume.StateSuppressedManualQuit
			}
			var late restartresume.ShutdownHint
			tr := &epochTrace{before: func(sql string) {
				if late.ID == "" && (strings.HasPrefix(sql, "-- name: InsertInterruptedRecover") || strings.HasPrefix(sql, "-- name: UpsertRestartRecoveryRecord ")) {
					late = reportHint(t, f, second)
				}
			}}
			if _, err := f.runtimeState.StartEpoch(context.WithValue(t.Context(), epochTraceKey{}, tr), "new"); err != nil || late.ID == "" {
				t.Fatalf("interleaving=%s err=%v", late.ID, err)
			}
			for _, id := range []string{"a", "b"} {
				requireRecovery(t, f, id, want, first)
			}
			var left []string
			if err := f.pool.QueryRow(t.Context(), "SELECT array_agg(id) FROM restart_resume_shutdown_hints WHERE consumed_at IS NULL").Scan(&left); err != nil || len(left) != 1 || left[0] != late.ID {
				t.Fatalf("active hints=%v want only %s err=%v", left, late.ID, err)
			}
			if second == restartresume.ShutdownHintManualQuit {
				f.mustExec("UPDATE local_computers SET status='online',last_seen_at=clock_timestamp()")
				stats, err := f.svc.Sweep(t.Context())
				if err != nil || stats.Suppressed != 2 || stats.Dispatched != 0 {
					t.Fatalf("%+v %v", stats, err)
				}
				for _, id := range []string{"a", "b"} {
					requireRecovery(t, f, id, restartresume.StateSuppressedManualQuit, restartresume.CauseManualQuit)
				}
			}
		})
	}
}

func TestLateQuitProjectionAndManualResume(t *testing.T) {
	f := liveClockFixture(t)
	at := f.now.Add(-time.Minute)
	f.seedMetaRun("source", "msg", "running", "foreground", "default", nil, at, at, at, "old")
	if _, err := f.runtimeState.StartEpoch(t.Context(), "new"); err != nil {
		t.Fatal(err)
	}
	reportHint(t, f, restartresume.ShutdownHintManualQuit)
	f.mustExec("UPDATE local_computers SET status='online',last_seen_at=clock_timestamp()")
	stats, err := f.svc.Sweep(t.Context())
	if err != nil || stats.Suppressed != 1 {
		t.Fatalf("%+v %v", stats, err)
	}
	requireActiveHints(t, f, 0)
	q := store.New(f.pool)
	p, err := q.GetRestartRecoveryProjectionForRun(t.Context(), "source")
	if err != nil || !p.ResumeAvailable || p.RecoveryInterruptedCause != restartresume.CauseManualQuit || p.RecoverySuppressionReason != restartresume.SuppressionManualQuit {
		t.Fatalf("projection %+v %v", p, err)
	}
	res, err := f.svc.ManualResumeRun(t.Context(), f.tenantID, f.roomID, "source", "req")
	if err != nil || res.ResumedRunID == "" {
		t.Fatal(res, err)
	}
	requireRecovery(t, f, "source", restartresume.StateResumed, restartresume.CauseManualQuit)
	p, err = q.GetRestartRecoveryProjectionForRun(t.Context(), res.ResumedRunID)
	if err != nil || p.RecoveryInterruptedCause != restartresume.CauseManualQuit || p.ResumedFromRunID != "source" {
		t.Fatalf("manual projection %+v %v", p, err)
	}
}

func requireActiveHints(t *testing.T, f *fixtureEnv, want int) {
	t.Helper()
	var n int
	if err := f.pool.QueryRow(t.Context(), "SELECT count(*) FROM restart_resume_shutdown_hints WHERE consumed_at IS NULL AND tenant_id=$1 AND computer_id=$2", f.tenantID, f.computerID).Scan(&n); err != nil || n != want {
		t.Fatalf("active hints=%d want %d err=%v", n, want, err)
	}
}

func TestShutdownHintLifetimeAcrossFinishes(t *testing.T) {
	f := liveClockFixture(t)
	start := f.now.Add(-time.Minute)
	f.seedMetaRun("first", "m1", "running", "foreground", "default", nil, start, start, start, "old")
	key, room, _, _ := f.addSecondaryMetaContext("second", "codex", "gpt-5.3-codex")
	other := &fixtureEnv{t: t, pool: f.pool, runtimeState: f.runtimeState, tenantID: f.tenantID, contextKey: key, roomID: room, humanActorID: f.humanActorID}
	other.seedMetaRun("second", "m2", "running", "foreground", "default", nil, start, start, start, "old")
	reportHint(t, f, restartresume.ShutdownHintManualQuit)
	finishInterrupted(t, f, "first", "old")
	requireActiveHints(t, f, 1)
	if _, err := f.svc.Sweep(t.Context()); err != nil {
		t.Fatal(err)
	}
	requireActiveHints(t, f, 1)
	finishInterrupted(t, other, "second", "old")
	requireActiveHints(t, f, 0)
	for _, id := range []string{"first", "second"} {
		requireRecovery(t, f, id, restartresume.StateSuppressedManualQuit, restartresume.CauseManualQuit)
	}
}

func TestShutdownHintEligibilityPerRun(t *testing.T) {
	f := liveClockFixture(t)
	at := f.now.Add(-time.Minute)
	f.seedMetaRun("older", "m1", "running", "foreground", "default", nil, at, at, at, "old")
	reportHint(t, f, restartresume.ShutdownHintManualQuit)
	// Preserve expiry relative to reporting, crossing the five-second skew boundary.
	f.mustExec("UPDATE restart_resume_shutdown_hints SET reported_at=reported_at-interval '7 seconds',expires_at=expires_at-interval '7 seconds'")
	f.mustExec("UPDATE agent_service_epochs SET started_at=started_at-interval '2 minutes'")
	f.contextKey, f.roomID, _, _ = f.addSecondaryMetaContext("later", "codex", "gpt-5.3-codex")
	f.seedMetaRun("later", "m2", "running", "foreground", "default", nil, f.now, f.now, f.now, "old")
	if _, err := f.runtimeState.StartEpoch(t.Context(), "next"); err != nil {
		t.Fatal(err)
	}
	requireRecovery(t, f, "older", restartresume.StateSuppressedManualQuit, restartresume.CauseManualQuit)
	requireRecovery(t, f, "later", restartresume.StateScheduled, restartresume.CauseProcessInterrupted)
	requireActiveHints(t, f, 0)
}

func TestExpiredUpgradeBeforeClassification(t *testing.T) {
	f := liveClockFixture(t)
	at := f.now.Add(-17 * time.Minute)
	f.seedMetaRun("source", "m", "running", "foreground", "default", nil, at, at, at, "old")
	reportHint(t, f, restartresume.ShutdownHintManualQuit)
	reportHint(t, f, restartresume.ShutdownHintForceSwitchUpdate)
	f.mustExec("UPDATE restart_resume_shutdown_hints SET reported_at=reported_at-interval '16 minutes',expires_at=expires_at-interval '16 minutes'")
	if _, err := f.runtimeState.StartEpoch(t.Context(), "next"); err != nil {
		t.Fatal(err)
	}
	requireRecovery(t, f, "source", restartresume.StateScheduled, restartresume.CauseProcessInterrupted)
	requireActiveHints(t, f, 0)
}

func TestSweepRetiresExpiredHintsInBatches(t *testing.T) {
	f := liveClockFixture(t)
	for range 65 {
		reportHint(t, f, restartresume.ShutdownHintCleanRestartUpdate)
	}
	f.mustExec("UPDATE restart_resume_shutdown_hints SET reported_at=reported_at-interval '16 minutes',expires_at=expires_at-interval '16 minutes'")
	other := secondTenant(t, f)
	reportHint(t, other, restartresume.ShutdownHintManualQuit)
	for _, want := range []int{1, 0, 0} {
		if _, err := f.svc.Sweep(t.Context()); err != nil {
			t.Fatal(err)
		}
		requireActiveHints(t, f, want)
		requireActiveHints(t, other, 1)
	}
}

func TestShutdownHintBurstRetainsWinningVersion(t *testing.T) {
	f := liveClockFixture(t)
	at := f.now.Add(-time.Minute)
	f.seedMetaRun("source", "m", "running", "foreground", "default", nil, at, at, at, "old")
	for range 65 {
		reportHint(t, f, restartresume.ShutdownHintManualQuit)
	}
	update := reportHint(t, f, restartresume.ShutdownHintCleanRestartUpdate)
	if _, err := f.runtimeState.StartEpoch(t.Context(), "new"); err != nil {
		t.Fatal(err)
	}
	requireRecovery(t, f, "source", restartresume.StateScheduled, update.Cause)
	requireActiveHints(t, f, 2)
	var kept bool
	if err := f.pool.QueryRow(t.Context(), "SELECT consumed_at IS NULL FROM restart_resume_shutdown_hints WHERE id=$1", update.ID).Scan(&kept); err != nil || !kept {
		t.Fatal("upgrade fence lost", err)
	}
	f.mustExec("UPDATE local_computers SET status='online',last_seen_at=clock_timestamp()")
	stats, err := f.svc.Sweep(t.Context())
	if err != nil || stats.Dispatched != 1 {
		t.Fatal(stats, err)
	}
	requireRecovery(t, f, "source", restartresume.StateResumed, update.Cause)
	requireActiveHints(t, f, 0)
}

type hintReportResult struct {
	hint restartresume.ShutdownHint
	err  error
}

func pendingReport(ctx context.Context, f *fixtureEnv, cause string) <-chan hintReportResult {
	ready := make(chan hintReportResult, 1)
	go func() {
		h, err := f.svc.RecordShutdownHint(ctx, f.tenantID, f.humanActorID, f.computerID, cause)
		ready <- hintReportResult{h, err}
	}()
	return ready
}

// Hold a real report after its database timestamp has been assigned, just
// before commit. Other sessions can keep classifying interrupted Runs.
func holdQuit(t *testing.T, ctx context.Context, f *fixtureEnv) (pgx.Tx, <-chan hintReportResult) {
	t.Helper()
	f.mustExec(`CREATE FUNCTION hold_report() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN IF NEW.cause='manual_quit' THEN PERFORM pg_advisory_xact_lock(3132,3155); END IF; RETURN NEW; END $$`)
	f.mustExec("CREATE CONSTRAINT TRIGGER hold_report AFTER INSERT ON restart_resume_shutdown_hints DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION hold_report()")
	gate, err := f.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	ctxCleanup := context.WithoutCancel(ctx)
	t.Cleanup(func() { _ = gate.Rollback(ctxCleanup) })
	if _, err = gate.Exec(ctx, "SELECT pg_advisory_xact_lock(3132,3155)"); err != nil {
		t.Fatal(err)
	}
	ready := pendingReport(ctx, f, restartresume.ShutdownHintManualQuit)
	for {
		var blocked bool
		if err := gate.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory'
     AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
     AND classid=3132 AND objid=3155 AND NOT granted)`).Scan(&blocked); err != nil {
			t.Fatal(err)
		}
		if blocked {
			break
		}
		select {
		case got := <-ready:
			t.Fatalf("report escaped barrier: %v", got.err)
		case <-time.After(5 * time.Millisecond):
		}
	}
	return gate, ready
}

// An empty epoch cannot see the uncommitted report. A Run in that new epoch
// must not inherit it through the normal clock-skew allowance.
func TestLateQuitCommitCannotCrossEpoch(t *testing.T) {
	f := liveClockFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	gate, ready := holdQuit(t, ctx, f)
	if _, err := f.runtimeState.StartEpoch(ctx, "new"); err != nil {
		t.Fatal(err)
	}
	requireActiveHints(t, f, 0)
	if err := gate.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	got := <-ready
	if got.err != nil {
		t.Fatal(got.err)
	}
	requireActiveHints(t, f, 1)
	var start time.Time
	if err := f.pool.QueryRow(ctx, "SELECT started_at FROM agent_service_epochs WHERE epoch='new'").Scan(&start); err != nil {
		t.Fatal(err)
	}
	if d := start.Sub(got.hint.ReportedAt); d <= 0 || d >= 5*time.Second {
		t.Fatalf("missed cross-epoch skew window: %v", d)
	}
	f.mustExec("UPDATE local_computers SET status='online',last_seen_at=clock_timestamp()")
	f.seedMetaRun("fresh", "mf", "running", "foreground", "default", nil, start, start, start, "new")
	finishInterrupted(t, f, "fresh", "new")
	requireRecovery(t, f, "fresh", restartresume.StateScheduled, restartresume.CauseProcessInterrupted)
	requireActiveHints(t, f, 0)
}

// Without writer ordering a later upgrade can be acknowledged before a
// previously timestamped quit commits. The old quit then wins at dispatch.
func TestOverlappingShutdownReports(t *testing.T) {
	f := liveClockFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	at := f.now.Add(-time.Minute)
	f.seedMetaRun("source", "m", "running", "foreground", "default", nil, at, at, at, "old")
	gate, first := holdQuit(t, ctx, f)
	second := pendingReport(ctx, f, restartresume.ShutdownHintCleanRestartUpdate)
	var upgrade hintReportResult
	var waiting bool
	for !waiting && upgrade.hint.ID == "" {
		if err := gate.QueryRow(ctx, `SELECT count(*)=2 FROM pg_locks WHERE locktype='advisory'
            AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
            AND NOT granted`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if !waiting {
			select {
			case upgrade = <-second:
				if upgrade.err != nil {
					t.Fatal(upgrade.err)
				}
			case <-time.After(5 * time.Millisecond):
			}
		}
	}
	interrupt := func() {
		if _, err := f.runtimeState.StartEpoch(ctx, "next"); err != nil {
			t.Fatal(err)
		}
		requireRecovery(t, f, "source", restartresume.StateScheduled, restartresume.CauseCleanRestartUpdate)
	}
	if !waiting {
		interrupt()
	}
	if err := gate.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	quit := <-first
	if quit.err != nil {
		t.Fatal(quit.err)
	}
	if waiting {
		upgrade = <-second
		if upgrade.err != nil {
			t.Fatal(upgrade.err)
		}
		interrupt()
	}
	if upgrade.hint.ReportedAt.Before(quit.hint.ReportedAt) {
		t.Fatal("unexpected report order")
	}
	f.mustExec("UPDATE local_computers SET status='online',last_seen_at=clock_timestamp()")
	stats, err := f.svc.Sweep(ctx)
	if err != nil || stats.Dispatched != 1 {
		t.Fatalf("prior quit resurfaced after upgrade: %+v %v", stats, err)
	}
	requireRecovery(t, f, "source", restartresume.StateResumed, restartresume.CauseCleanRestartUpdate)
	requireActiveHints(t, f, 0)
}
