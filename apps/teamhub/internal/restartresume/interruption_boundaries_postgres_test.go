package restartresume_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/restartresume"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
)

func TestInterruptionCommitEffects(t *testing.T) {
	ctx := t.Context()
	f := newTracedFixture(t, -1, -1, epochTracer{})
	f.mustExec("INSERT INTO agent_service_epochs(epoch) VALUES ('old')")
	started := f.now.Add(-time.Minute)
	f.seedMetaRun("first", "msg", "running", "foreground", "default", nil, started, started, started, "old")
	var log bytes.Buffer
	s := restartresume.New(f.pool, restartresume.Options{
		ParentCtx: ctx, Now: func() time.Time { return f.now }, SettleWindow: 2 * time.Hour,
		Logger: slog.New(slog.NewJSONHandler(&log, nil)),
	})
	defer s.Close()
	for _, tc := range []struct {
		svc *restartresume.Service
		q   *store.Queries
	}{
		{nil, store.New(f.pool)}, {&restartresume.Service{}, store.New(f.pool)}, {s, nil}, {s, &store.Queries{}},
	} {
		if after, err := tc.svc.HandleInterruptedRuns(ctx, tc.q, []agentruntimestate.InterruptedRunEvent{{RunID: "first"}}, true); after != nil || !errors.Is(err, restartresume.ErrInvalid) || !errors.Is(err, agentruntimestate.ErrDependency) {
			t.Fatalf("missing dependency: %v", err)
		}
	}
	rt := agentruntimestate.New(f.pool)
	defer rt.Close()
	rt.OnRunsInterrupted(s.HandleInterruptedRuns)
	if !s.OnComputerOnline(f.tenantID, f.computerID) {
		t.Fatal("online marker missing")
	}
	// This task is stale only after the epoch clears the online clock.
	check := func(committed bool) {
		t.Helper()
		gate, err := s.EvaluateTaskCandidate(ctx, taskexecution.InterruptRecoveryGateRequest{
			TenantID: f.tenantID, ComputerID: f.computerID, LastActivityAt: started, Now: f.now.Add(time.Hour),
		})
		if err != nil || (gate.Reason == restartresume.SuppressionStale) != committed || (!committed && gate.Reason != "settle_window") ||
			strings.Contains(log.String(), "restart_resume.candidate_recorded") != committed {
			t.Fatalf("committed=%t gate=%+v err=%v log=%s", committed, gate, err, log.String())
		}
	}
	for _, rollback := range []bool{true, false} {
		attempt, cancel := context.WithCancel(ctx)
		atCommit := false
		tr := &epochTrace{before: func(sql string) {
			if sql == "commit" {
				atCommit = true
				check(false)
				if rollback {
					cancel()
				}
			}
		}}
		_, err := rt.StartEpoch(context.WithValue(attempt, epochTraceKey{}, tr), "new")
		cancel()
		if !atCommit || (err != nil) != rollback {
			t.Fatalf("commit reached=%t rollback=%t err=%v", atCommit, rollback, err)
		}
		check(!rollback)
	}
	log.Reset()
	f.seedMetaRun("second", "msg-second", "failed", "foreground", "default", nil, started, started, started, "new")
	if _, err := s.RecordInterruptedRun(ctx, restartresume.InterruptedRunObservation{RunID: "second", ContextKey: "untrusted"}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(log.String(), f.contextKey) || strings.Contains(log.String(), "untrusted") {
		t.Fatalf("wrong logged context: %s", log.String())
	}
}

func TestObservedHintChangedBeforeConsume(t *testing.T) {
	ctx := t.Context()
	f := newTracedFixture(t, -1, -1, epochTracer{})
	f.mustExec("INSERT INTO agent_service_epochs(epoch) VALUES ('old')")
	started := f.now.Add(-time.Minute)
	f.seedMetaRun("source", "msg", "running", "foreground", "default", nil, started, started, started, "old")
	hint, err := f.svc.RecordShutdownHint(ctx, f.tenantID, f.humanActorID, f.computerID, restartresume.ShutdownHintCleanRestartUpdate)
	if err != nil {
		t.Fatal(err)
	}
	changed := false
	tr := &epochTrace{before: func(sql string) {
		if strings.HasPrefix(sql, "-- name: ConsumeObservedShutdownHints ") {
			f.mustExec("UPDATE restart_resume_shutdown_hints SET cause='manual_quit' WHERE id=$1", hint.ID)
			changed = true
		}
	}}
	if _, err := f.runtimeState.StartEpoch(context.WithValue(ctx, epochTraceKey{}, tr), "new"); !changed || !errors.Is(err, restartresume.ErrConflict) || !errors.Is(err, agentruntimestate.ErrConflict) {
		t.Fatalf("changed=%t err=%v", changed, err)
	}
	epoch, err := f.runtimeState.StartEpoch(ctx, "retry")
	if err != nil || len(epoch.InterruptedRunIDs) != 1 {
		t.Fatalf("retry=%+v err=%v", epoch, err)
	}
	rec, err := store.New(f.pool).GetRestartRecoveryBySourceRunID(ctx, "source")
	if err != nil || rec.RecoveryState != restartresume.StateSuppressedManualQuit {
		t.Fatalf("retry state=%s err=%v", rec.RecoveryState, err)
	}
	var consumed time.Time
	if err := f.pool.QueryRow(ctx, "SELECT consumed_at FROM restart_resume_shutdown_hints WHERE id=$1", hint.ID).Scan(&consumed); err != nil {
		t.Fatal(err)
	}
	gate, err := f.svc.EvaluateTaskCandidate(ctx, taskexecution.InterruptRecoveryGateRequest{
		TenantID: f.tenantID, ComputerID: f.computerID, LastActivityAt: started, Now: consumed.Add(time.Second),
	})
	if err != nil || gate.Reason != restartresume.SuppressionManualQuit {
		t.Fatalf("delegated task after consumption: %+v %v", gate, err)
	}
}

func TestDefaultSettingsClockFailure(t *testing.T) {
	f := newTracedFixture(t, -1, -1, epochTracer{})
	s := restartresume.New(f.pool, restartresume.Options{ParentCtx: t.Context()})
	defer s.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	tr := &epochTrace{before: func(sql string) {
		if strings.HasPrefix(sql, "-- name: RestartResumeDatabaseNow ") {
			cancel()
		}
	}}
	if _, err := s.GetSettings(context.WithValue(ctx, epochTraceKey{}, tr), f.tenantID); err == nil || ctx.Err() == nil {
		t.Fatalf("clock canceled=%v err=%v", ctx.Err(), err)
	}
}
