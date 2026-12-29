package restartresume_test

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/restartresume"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Only trace the synchronous StartEpoch call, never fixture setup or pool maintenance.
type epochTraceKey struct{}

type epochTrace struct {
	queries, snapshots, records                int
	clocks, settings, invalidations, txQueries int
	beforeRecovery, recoveryQueries            int
	begin, commit                              time.Time
	cancel                                     context.CancelFunc
	failAt                                     string
	before                                     func(string)
}

type epochTracer struct{}

func (epochTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	tr, _ := ctx.Value(epochTraceKey{}).(*epochTrace)
	if tr == nil {
		return ctx
	}
	tr.queries++
	if tr.before != nil {
		tr.before(d.SQL)
	}
	switch {
	case d.SQL == "begin":
		tr.begin = time.Now()
	case strings.HasPrefix(d.SQL, "-- name: ListAgentContextsWithQueuedWork "):
		tr.beforeRecovery = tr.queries
	case strings.HasPrefix(d.SQL, "-- name: RestartResumeDatabaseNow "):
		tr.clocks++
	case strings.HasPrefix(d.SQL, "-- name: GetRestartResumeSettings "):
		tr.settings++
	case strings.HasPrefix(d.SQL, "-- name: PublishRoomRunStatusInvalidation "):
		tr.invalidations++
	case d.SQL == "commit":
		tr.txQueries = tr.queries
		tr.recoveryQueries = tr.queries - tr.beforeRecovery - 1
		if tr.failAt == "commit" {
			tr.cancel()
		}
	case strings.HasPrefix(d.SQL, "-- name: GetRestartResumeRunSnapshot "):
		tr.snapshots++
		if tr.failAt == "second snapshot" && tr.snapshots == 2 {
			tr.cancel()
		}
	case strings.HasPrefix(d.SQL, "-- name: UpsertRestartRecoveryRecord "), strings.HasPrefix(d.SQL, "-- name: InsertInterruptedRecovery "):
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
	other := secondTenant(t, f)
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
		// Fixture clock, two distinct tenants, one manual CTA and one
		// consumed hint. An empty epoch must perform no recovery SQL.
		if (epoch == "new" && n != 2) || (epoch == "retry" && n != 0) ||
			tr.snapshots != n || tr.records != n || tr.beforeRecovery == 0 ||
			tr.recoveryQueries > 7*n {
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

func secondTenant(t testing.TB, f *fixtureEnv) *fixtureEnv {
	other := &fixtureEnv{
		t: t, pool: f.pool, tenantID: "other", accountID: "acct2",
		humanActorID: "human2", agentActorID: "agent2", agentManagementID: "mgmt2",
		computerID: "computer2", roomID: "room2",
	}
	other.seedBaseEntities("codex", "gpt-5.3-codex")

	return other
}

type epochWorkload struct {
	runtime   *agentruntimestate.Service
	targets   []*fixtureEnv
	iteration int
}

func newEpochWorkload(t testing.TB) *epochWorkload {
	f := newTracedFixture(t, -1, -1, epochTracer{})
	tenants := []*fixtureEnv{f, secondTenant(t, f)}
	f.mustExec("INSERT INTO agent_service_epochs(epoch) VALUES ('epoch-0')")
	runtime := agentruntimestate.New(f.pool)
	t.Cleanup(runtime.Close)
	// Exercise the production database clock and default tenant settings.
	svc := restartresume.New(f.pool, restartresume.Options{ParentCtx: t.Context(), Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	t.Cleanup(svc.Close)
	runtime.OnRunsInterrupted(svc.HandleInterruptedRuns)
	w := &epochWorkload{runtime: runtime}
	// Stale runs need different contexts so fresh samples never supersede them.
	for i := range 32 {
		owner := tenants[i%2]
		key, room, _, _ := owner.addSecondaryMetaContext(fmt.Sprintf("bench%02d", i), "codex", "gpt-5.3-codex")
		w.targets = append(w.targets, &fixtureEnv{t: t, pool: f.pool, contextKey: key, roomID: room, tenantID: owner.tenantID, humanActorID: owner.humanActorID})
	}
	return w
}

func (w *epochWorkload) seed(n int, manual bool) string {
	f := w.targets[0]
	f.mustExec("UPDATE local_computers SET status='online', last_seen_at=clock_timestamp()")
	var started time.Time
	if err := f.pool.QueryRow(f.t.Context(), "SELECT clock_timestamp() - interval '1 minute'").Scan(&started); err != nil {
		f.t.Fatal(err)
	}
	targets := w.targets[:16]
	if manual {
		targets = w.targets[16:]
		started = started.Add(-10 * time.Hour)
	}
	prev := fmt.Sprintf("epoch-%d", w.iteration)
	w.iteration++
	next := fmt.Sprintf("epoch-%d", w.iteration)
	for i, dst := range targets[:n] {
		id := fmt.Sprintf("%d-%d", w.iteration, i)
		dst.seedMetaRun("run"+id, "msg"+id, "running", "foreground", "default", nil, started, started, started, prev)
	}
	return next
}

func TestEpochRecoveryWork(t *testing.T) {
	w := newEpochWorkload(t)
	for _, manual := range []bool{false, true} {
		for _, n := range []int{0, 1, 8, 16} {
			epoch := w.seed(n, manual)
			tr := &epochTrace{}
			result, err := w.runtime.StartEpoch(context.WithValue(t.Context(), epochTraceKey{}, tr), epoch)
			if err != nil || len(result.InterruptedRunIDs) != n {
				t.Fatalf("runs=%d manual=%t result=%+v err=%v", n, manual, result, err)
			}
			invalidations, want := 0, restartresume.StateScheduled
			if manual {
				invalidations, want = n, restartresume.StateStaleManualOnly
			}
			// Snapshot, hint, reply, prior link and conditional insert per run.
			// Only the batch clock, tenant preferences and actual CTA wakes are extra.
			budget := 5*n + min(n, 1) + min(n, 2) + invalidations
			recovery := tr.queries - tr.beforeRecovery - 1
			t.Logf("runs=%d manual=%t total=%d tx=%d recovery=%d clocks=%d settings=%d invalidations=%d", n, manual, tr.queries, tr.txQueries, recovery, tr.clocks, tr.settings, tr.invalidations)
			if tr.snapshots != n || tr.records != n || tr.beforeRecovery == 0 || tr.txQueries != tr.queries ||
				tr.clocks != min(n, 1) || tr.settings != min(n, 2) || tr.invalidations != invalidations || recovery > budget {
				t.Errorf("runs=%d manual=%t recovery work exceeds budget %d or missing required queries: %+v", n, manual, budget, tr)
			}
			q := store.New(w.targets[0].pool)
			for _, id := range result.InterruptedRunIDs {
				rec, err := q.GetRestartRecoveryBySourceRunID(t.Context(), id)
				if err != nil || rec.RecoveryState != want {
					t.Fatalf("run %s: state=%s err=%v", id, rec.RecoveryState, err)
				}
			}
		}
	}
}

// BenchmarkEpochRecovery times the complete call and the transaction separately.
// Setup reopens both Computers and seeds fresh runs outside the timed region.
func BenchmarkEpochRecovery(b *testing.B) {
	w := newEpochWorkload(b)
	for _, manual := range []bool{false, true} {
		for _, n := range []int{0, 1, 8, 16} {
			b.Run(fmt.Sprintf("manual_%t/runs_%d", manual, n), func(b *testing.B) {
				var txTime time.Duration
				var queries, txQueries int
				for b.Loop() {
					b.StopTimer()
					next := w.seed(n, manual)
					tr := &epochTrace{}
					ctx := context.WithValue(b.Context(), epochTraceKey{}, tr)
					b.StartTimer()
					result, err := w.runtime.StartEpoch(ctx, next)
					b.StopTimer()
					if err != nil || len(result.InterruptedRunIDs) != n || tr.records != n || tr.commit.IsZero() {
						b.Fatalf("runs=%d recorded=%d error=%v", n, tr.records, err)
					}
					txTime += tr.commit.Sub(tr.begin)
					queries += tr.queries
					txQueries += tr.txQueries
					b.StartTimer()
				}
				b.ReportMetric(float64(txTime.Microseconds())/float64(b.N), "tx-us/op")
				b.ReportMetric(float64(queries)/float64(b.N), "queries/op")
				b.ReportMetric(float64(txQueries)/float64(b.N), "tx-queries/op")
			})
		}
	}
}
