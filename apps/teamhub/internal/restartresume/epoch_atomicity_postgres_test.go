package restartresume_test

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/restartresume"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Only trace the synchronous StartEpoch call, never fixture setup or pool maintenance.
type epochTraceKey struct{}

type epochTrace struct {
	queries, snapshots, records     int
	beforeRecovery, recoveryQueries int
	begin, commit                   time.Time
	cancel                          context.CancelFunc
	failAt                          string
}

type epochTracer struct{}

func (epochTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	tr, _ := ctx.Value(epochTraceKey{}).(*epochTrace)
	if tr == nil {
		return ctx
	}
	tr.queries++
	switch {
	case d.SQL == "begin":
		tr.begin = time.Now()
	case strings.HasPrefix(d.SQL, "-- name: ListAgentContextsWithQueuedWork "):
		tr.beforeRecovery = tr.queries
	case d.SQL == "commit":
		tr.recoveryQueries = tr.queries - tr.beforeRecovery - 1
		if tr.failAt == "commit" {
			tr.cancel()
		}
	case strings.HasPrefix(d.SQL, "-- name: GetRestartResumeRunSnapshot "):
		tr.snapshots++
		if tr.failAt == "second snapshot" && tr.snapshots == 2 {
			tr.cancel()
		}
	case strings.HasPrefix(d.SQL, "-- name: UpsertRestartRecoveryRecord "):
		tr.records++
	}
	return ctx
}

func (epochTracer) TraceQueryEnd(ctx context.Context, conn *pgx.Conn, _ pgx.TraceQueryEndData) {
	if tr, _ := ctx.Value(epochTraceKey{}).(*epochTrace); tr != nil && !tr.begin.IsZero() && tr.commit.IsZero() && conn.PgConn().TxStatus() == 'I' {
		tr.commit = time.Now()
	}
}

func TestEpochRecoveryAtomicity(t *testing.T) {
	f := newTracedFixture(t, -1, -1, epochTracer{})
	ctx := t.Context()
	f.mustExec("INSERT INTO agent_service_epochs(epoch) VALUES ('old')")
	started := f.now.Add(-time.Minute)
	f.seedMetaRun("first", "msg-first", "running", "foreground", "default", nil, started, started, started, "old")
	other := &fixtureEnv{
		t: t, pool: f.pool, tenantID: "other", accountID: "acct2",
		humanActorID: "human2", agentActorID: "agent2", agentManagementID: "mgmt2",
		computerID: "computer2", roomID: "room2",
	}
	other.seedBaseEntities("codex", "gpt-5.3-codex")
	other.seedMetaRun("second", "msg-second", "running", "foreground", "default", nil, started, started, started, "old")
	if _, err := f.svc.RecordShutdownHint(ctx, other.tenantID, other.humanActorID, other.computerID, restartresume.ShutdownHintManualQuit); err != nil {
		t.Fatal(err)
	}
	for _, point := range []string{"second snapshot", "commit"} {
		attempt, cancel := context.WithCancel(ctx)
		tr := &epochTrace{cancel: cancel, failAt: point}
		_, err := f.runtimeState.StartEpoch(context.WithValue(attempt, epochTraceKey{}, tr), "new")
		canceled := attempt.Err()
		cancel()
		if canceled == nil || err == nil || tr.snapshots != 2 || tr.records < 1 || (point == "commit" && tr.records != 2) {
			t.Fatalf("%s: canceled=%v err=%v snapshots=%d records=%d", point, canceled, err, tr.snapshots, tr.records)
		}
		var intact bool
		if err := f.pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM agent_service_epochs WHERE epoch='old')
    AND (SELECT count(*) FROM agent_local_runs WHERE status='running' AND epoch='old')=2
    AND NOT EXISTS(SELECT FROM agent_run_restart_recoveries)
    AND EXISTS(SELECT FROM restart_resume_shutdown_hints WHERE consumed_at IS NULL)`).Scan(&intact); err != nil || !intact {
			t.Fatalf("%s: partial epoch, intact=%v err=%v", point, intact, err)
		}
	}
	for _, epoch := range []string{"new", "retry"} {
		tr := &epochTrace{}
		result, err := f.runtimeState.StartEpoch(context.WithValue(ctx, epochTraceKey{}, tr), epoch)
		if err != nil {
			t.Fatal(err)
		}
		n := len(result.InterruptedRunIDs)
		// From the waiting-context read to COMMIT the fixed work is the hint
		// cutoff and consumption. Each fresh source has at most eight queries
		// including a possible manual CTA invalidation (fixture clock injected).
		if (epoch == "new" && n != 2) || (epoch == "retry" && n != 0) ||
			tr.snapshots != n || tr.records != n || tr.beforeRecovery == 0 ||
			tr.recoveryQueries < 2 || tr.recoveryQueries > 2+8*n {
			t.Fatalf("%s: interrupted=%d snapshots=%d records=%d recovery queries=%d", epoch, n, tr.snapshots, tr.records, tr.recoveryQueries)
		}
		for id, want := range map[string]string{"first": restartresume.StateScheduled, "second": restartresume.StateSuppressedManualQuit} {
			row, err := store.New(f.pool).GetRestartRecoveryBySourceRunID(ctx, id)
			if err != nil || row.RecoveryState != want {
				t.Fatalf("%s: %s state=%q want %q err=%v", epoch, id, row.RecoveryState, want, err)
			}
		}
	}
}

// BenchmarkEpochRecovery measures synchronous wall time and transaction duration
// separately. Each iteration interrupts fresh runs, retaining the terminal history.
func BenchmarkEpochRecovery(b *testing.B) {
	f := newTracedFixture(b, -1, -1, epochTracer{})
	f.mustExec("INSERT INTO agent_service_epochs(epoch) VALUES ('epoch-0')")
	started := f.now.Add(-time.Minute)
	type target struct{ key, room string }
	var targets []target
	iteration := 0
	for _, n := range []int{0, 1, 8, 16} {
		for len(targets) < n {
			key, room, _, _ := f.addSecondaryMetaContext(fmt.Sprintf("bench%d", len(targets)), "codex", "gpt-5.3-codex")
			targets = append(targets, target{key, room})
		}
		b.Run(fmt.Sprintf("runs_%d", n), func(b *testing.B) {
			var txTime time.Duration
			var queries int
			for b.Loop() {
				b.StopTimer()
				prev := fmt.Sprintf("epoch-%d", iteration)
				iteration++
				next := fmt.Sprintf("epoch-%d", iteration)
				for i, dst := range targets[:n] {
					f.contextKey, f.roomID = dst.key, dst.room
					id := fmt.Sprintf("%d-%d", iteration, i)
					f.seedMetaRun("run"+id, "msg"+id, "running", "foreground", "default", nil, started, started, started, prev)
				}
				tr := &epochTrace{}
				ctx := context.WithValue(b.Context(), epochTraceKey{}, tr)
				b.StartTimer()
				result, err := f.runtimeState.StartEpoch(ctx, next)
				b.StopTimer()
				if err != nil || len(result.InterruptedRunIDs) != n || tr.records != n || tr.commit.IsZero() {
					b.Fatalf("runs=%d recorded=%d error=%v", len(result.InterruptedRunIDs), tr.records, err)
				}
				txTime += tr.commit.Sub(tr.begin)
				queries += tr.queries
				b.StartTimer()
			}
			b.ReportMetric(float64(txTime.Microseconds())/float64(b.N), "tx-us/op")
			b.ReportMetric(float64(queries)/float64(b.N), "queries/op")
		})
	}
}
