package restartresume_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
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
	boundary, idle, consumed                   int
	rows                                       *int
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
	case strings.HasPrefix(d.SQL, "-- name: RetireIdleShutdownHints "):
		tr.idle++
	case strings.HasPrefix(d.SQL, "-- name: GetInterruptionEpochStart "):
		tr.boundary++
	case strings.HasPrefix(d.SQL, "-- name: ConsumeObservedShutdownHints "):
		tr.consumed++
	case strings.HasPrefix(d.SQL, "-- name: PublishInterruptionInvalidations "):
		tr.rows = &tr.invalidations
		if tr.failAt == "after insert" {
			tr.cancel()
		}
	case strings.HasPrefix(d.SQL, "-- name: ListInterruptedRecoveryInputs "):
		tr.rows = &tr.snapshots
	case strings.HasPrefix(d.SQL, "-- name: InsertInterruptedRecoveries "):
		tr.rows = &tr.records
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
	case strings.HasPrefix(d.SQL, "-- name: UpsertRestartRecoveryRecord "), strings.HasPrefix(d.SQL, "-- name: InsertInterruptedRecovery "):
		tr.records++
	}
	return ctx
}

func (epochTracer) TraceQueryEnd(ctx context.Context, conn *pgx.Conn, d pgx.TraceQueryEndData) {
	if tr, _ := ctx.Value(epochTraceKey{}).(*epochTrace); tr != nil && tr.rows != nil {
		*tr.rows += int(d.CommandTag.RowsAffected())
		tr.rows = nil
	}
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
	// A real second-row error must roll back the first insert as well as
	// the terminal transitions. This also proves the statement processed both.
	f.mustExec(`CREATE FUNCTION reject_second() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
        IF NEW.source_run_id='second' AND EXISTS (SELECT FROM agent_run_restart_recoveries WHERE source_run_id='first') THEN
          RAISE EXCEPTION 'second decision' USING ERRCODE='P3132';
        END IF;
        RETURN NEW;
    END $$`)
	f.mustExec("CREATE TRIGGER reject_second BEFORE INSERT ON agent_run_restart_recoveries FOR EACH ROW EXECUTE FUNCTION reject_second()")
	for _, point := range []string{"second row", "after insert", "commit"} {
		attempt, cancel := context.WithCancel(ctx)
		tr := &epochTrace{cancel: cancel, failAt: point}
		_, err := f.runtimeState.StartEpoch(context.WithValue(attempt, epochTraceKey{}, tr), "new")
		canceled := attempt.Err()
		cancel()
		if point == "second row" {
			var pgErr *pgconn.PgError
			if !errors.As(err, &pgErr) || pgErr.Code != "P3132" || tr.snapshots != 2 {
				t.Fatalf("second-row fault not reached: %v", err)
			}
			f.mustExec("DROP TRIGGER reject_second ON agent_run_restart_recoveries")
		} else if canceled == nil || err == nil || tr.snapshots != 2 || tr.records != 2 {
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
			tr.recoveryQueries != 4*min(n, 1) || tr.consumed != min(n, 1) || tr.boundary != 1 {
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
		t: t, pool: f.pool, svc: f.svc, tenantID: "other", accountID: "acct2",
		humanActorID: "human2", agentActorID: "agent2", agentManagementID: "mgmt2",
		computerID: "computer2", roomID: "room2",
	}
	other.seedBaseEntities("codex", "gpt-5.3-codex")

	return other
}

type epochWorkload struct {
	runtime   *agentruntimestate.Service
	tenants   []*fixtureEnv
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
	for _, tenant := range tenants {
		tenant.svc = svc
	}
	w := &epochWorkload{runtime: runtime, tenants: tenants}
	// Stale runs need different contexts so fresh samples never supersede them.
	for i := range 32 {
		owner := tenants[i%2]
		key, room, _, _ := owner.addSecondaryMetaContext(fmt.Sprintf("bench%02d", i), "codex", "gpt-5.3-codex")
		w.targets = append(w.targets, &fixtureEnv{t: t, pool: f.pool, contextKey: key, roomID: room, tenantID: owner.tenantID, humanActorID: owner.humanActorID})
	}
	return w
}

func (w *epochWorkload) seed(n int, manual bool) string {
	return w.seedBatch(n, manual, false)
}

func (w *epochWorkload) seedBatch(n int, manual, mixed bool) string {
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
		if mixed && i%4 >= 2 {
			w.tenants[i%2].seedNonRoom(id, prev, started, i%4 == 2)
		} else {
			dst.seedMetaRun("run"+id, "msg"+id, "running", "foreground", "default", nil, started, started, started, prev)
		}
	}
	if mixed {
		reportHint(f.t, w.tenants[0], restartresume.ShutdownHintCleanRestartUpdate)
		reportHint(f.t, w.tenants[1], restartresume.ShutdownHintManualQuit)
	}
	return next
}

func (f *fixtureEnv) seedNonRoom(id, epoch string, at time.Time, doc bool) {
	f.t.Helper()
	runID := "run" + id
	if !doc {
		task := "task-" + id
		key := "alter_ego:" + f.agentManagementID + ":" + task
		f.mustExec(`INSERT INTO work_items(id, tenant_id, number, kind, title, created_by_actor_id, updated_by_actor_id)
            SELECT $1,$2,COALESCE(max(number),0)+1,'task','Delegated task',$3,$3 FROM work_items WHERE tenant_id=$2`, task, f.tenantID, f.humanActorID)
		f.mustExec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,task_id)
            VALUES ($1,$2,$3,$4,'alter_ego','active',$5)`, key, f.tenantID, f.agentActorID, f.agentManagementID, task)
		// A Task can surface in a Room. Its presentation alone cannot identify it.
		f.mustExec(`INSERT INTO agent_local_runs(run_id,context_key,status,created_at,updated_at,started_at,attempt_count,epoch,status_room_id,visibility_kind,context_kind,context_id,policy_mode)
            VALUES ($1,$2,'running',$3,$3,$3,1,$4,$5,'foreground','room',$5,'default')`, runID, key, at, epoch, f.roomID)
		return
	}
	document, thread, comment := "doc-"+id, "thread-"+id, "comment-"+id
	key := "document:" + f.agentManagementID + ":" + document
	f.mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
        VALUES($1,$2,'Draft','markdown',$3,'human',$3,'human','active')`, document, f.tenantID, f.humanActorID)
	f.mustExec(`INSERT INTO room_document_comment_threads(id,tenant_id,room_id,document_id,current_anchor_id,anchor_status,created_by_actor_id,anchor_kind,anchor_quoted_text,anchor_block_id,anchor_context_before,anchor_context_after,anchor_version_number,anchor_created_by_actor_id)
        VALUES($1,$2,$3,$4,$1,'attached',$5,'selection','quote','block','','',1,$5)`, thread, f.tenantID, f.roomID, document, f.humanActorID)
	f.mustExec(`INSERT INTO room_document_comments(id,tenant_id,room_id,document_id,thread_id,author_actor_id,body,segments)
        VALUES($1,$2,$3,$4,$5,$6,'Edit','[{"type":"text","content":"Edit"}]')`, comment, f.tenantID, f.roomID, document, thread, f.humanActorID)
	f.mustExec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,document_id)
        VALUES ($1,$2,$3,$4,'document','active',$5)`, key, f.tenantID, f.agentActorID, f.agentManagementID, document)
	f.mustExec(`INSERT INTO agent_local_runs(run_id,context_key,status,created_at,updated_at,started_at,attempt_count,epoch,visibility_kind,context_kind,context_id,policy_mode)
        VALUES ($1,$2,'running',$3,$3,$3,1,$4,'foreground','document',$5,'default')`, runID, key, at, epoch, document)
	f.mustExec(`INSERT INTO agent_runtime_inputs(context_key,input_id,input_sequence,payload,payload_hash,source_kind,source_message_id,source_inbox_id,status,local_run_id,created_at,updated_at)
        SELECT $1,$2,nextval('agent_runtime_input_sequence'),p,sha256(convert_to(p::text,'UTF8')),'inbox',$3,$4,'handled',$5,$6,$6
        FROM (SELECT jsonb_build_object('commentId',$3::text) p) payload`, key, "input-"+id, comment, "document:"+document, runID, at)
	f.mustExec(`INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal) VALUES ($1,$2,$3,'initial',0)`, runID, key, "input-"+id)
}

func TestMixedEpochWork(t *testing.T) {
	w := newEpochWorkload(t)
	for _, n := range []int{0, 1, 8, 16} {
		epoch := w.seedBatch(n, false, true)
		tr := &epochTrace{}
		result, err := w.runtime.StartEpoch(context.WithValue(t.Context(), epochTraceKey{}, tr), epoch)
		if err != nil || len(result.InterruptedRunIDs) != n {
			t.Fatalf("n=%d interrupted=%d err=%v", n, len(result.InterruptedRunIDs), err)
		}
		want := n - n/4
		budget := 3*min(n, 1) + min(n/4, 1)
		if tr.boundary != 1 || tr.snapshots != want || tr.records != want || tr.invalidations != n/4 || tr.consumed != min(n, 1) || tr.recoveryQueries != budget || tr.txQueries != tr.queries ||
			tr.idle != 1-min(n, 1) || tr.queries > 14+tr.idle+26*n-12*(n/4)+budget {
			t.Fatalf("mixed n=%d want=%d decisions, %d queries: %+v", n, want, budget, tr)
		}
		t.Logf("mixed n=%d tx=%d afterQueue=%d boundary=%d idle=%d inputs=%d inserted=%d invalidations=%d", n, tr.txQueries, tr.recoveryQueries, tr.boundary, tr.idle, tr.snapshots, tr.records, tr.invalidations)
		f := w.tenants[0]
		for i := range n {
			id := fmt.Sprintf("run%d-%d", w.iteration, i)
			switch i % 4 {
			case 3:
				if _, err := store.New(f.pool).GetRestartRecoveryBySourceRunID(t.Context(), id); !errors.Is(err, pgx.ErrNoRows) {
					t.Fatalf("delegated %s has recovery: %v", id, err)
				}
			case 1:
				requireRecovery(t, f, id, restartresume.StateSuppressedManualQuit, restartresume.CauseManualQuit)
			default:
				requireRecovery(t, f, id, restartresume.StateScheduled, restartresume.CauseCleanRestartUpdate)
			}
		}
	}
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
			// One snapshot, one insert and at most one bulk CTA wake. Include
			// the epoch boundary and bound the entire call to catch work moved
			// before the queued-context read (13 fixed + 26 per Room Run).
			budget := 2*min(n, 1) + min(invalidations, 1)
			recovery := tr.queries - tr.beforeRecovery - 1
			t.Logf("runs=%d manual=%t total=%d tx=%d recovery=%d clocks=%d settings=%d invalidations=%d", n, manual, tr.queries, tr.txQueries, recovery, tr.clocks, tr.settings, tr.invalidations)
			if tr.snapshots != n || tr.records != n || tr.beforeRecovery == 0 || tr.txQueries != tr.queries ||
				tr.boundary != 1 || tr.clocks != 0 || tr.settings != 0 || tr.invalidations != invalidations || recovery != budget || tr.idle != 1-min(n, 1) || tr.queries > 14+tr.idle+26*n+budget {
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
	for _, scenario := range []string{"scheduled", "cta", "mixed"} {
		for _, n := range []int{0, 1, 8, 16} {
			b.Run(fmt.Sprintf("%s/runs_%d", scenario, n), func(b *testing.B) {
				var txTime time.Duration
				var queries, txQueries int
				for b.Loop() {
					b.StopTimer()
					next := w.seedBatch(n, scenario == "cta", scenario == "mixed")
					expected := n
					if scenario == "mixed" {
						expected -= n / 4
					}
					tr := &epochTrace{}
					ctx := context.WithValue(b.Context(), epochTraceKey{}, tr)
					b.StartTimer()
					result, err := w.runtime.StartEpoch(ctx, next)
					b.StopTimer()
					if err != nil || len(result.InterruptedRunIDs) != n || tr.records != expected || tr.commit.IsZero() {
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
