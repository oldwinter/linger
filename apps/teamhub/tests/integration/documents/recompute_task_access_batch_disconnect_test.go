package documents_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	documentfixture "github.com/simplexai-labs/linger/apps/teamhub/tests/integration/documents/fixture"
)

type nonUniqueBatchTestJobArgs struct {
	Tag string `json:"tag"`
}

func (nonUniqueBatchTestJobArgs) Kind() string { return "test.non_unique_batch_job" }

func (nonUniqueBatchTestJobArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: jobs.QueueDefault, MaxAttempts: 3}
}

var wantTaskBatchEqPairs = []string{
	"doc_eq_01/actor_agent_eq_revoked_1",
	"doc_eq_01/actor_agent_eq_revoked_2",
	"doc_eq_02/actor_agent_eq_revoked_1",
	"doc_eq_02/actor_agent_eq_revoked_2",
	"doc_eq_03/actor_agent_eq_revoked_1",
	"doc_eq_03/actor_agent_eq_revoked_2",
}

func seedBatchDisconnectTaskFixture(t *testing.T, ctx context.Context, pool *pgxpool.Pool) {
	t.Helper()
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_items(
			id,tenant_id,number,kind,title,state,resolution,created_by_actor_id,updated_by_actor_id
		) VALUES
			('task_batch_eq','tenant_document_a',301,'task','Resolved task','resolved','completed','actor_human_a','actor_human_a'),
			('task_all_writable','tenant_document_a',302,'task','All writable task','resolved','completed','actor_human_a','actor_human_a');

		INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
			('actor_agent_eq_active','tenant_document_a','agent','Active EQ',NULL,'active-eq'),
			('actor_agent_eq_revoked_1','tenant_document_a','agent','Revoked EQ 1',NULL,'revoked-eq-1'),
			('actor_agent_eq_revoked_2','tenant_document_a','agent','Revoked EQ 2',NULL,'revoked-eq-2');

		INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
			created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id
		) VALUES
			('actor_agent_eq_active','tenant_document_a','mgmt_eq_active','active','i','m','actor_human_a','c','codex','g1'),
			('actor_agent_eq_revoked_1','tenant_document_a','mgmt_eq_rev1','revoked','i','m','actor_human_a','c','codex','g2'),
			('actor_agent_eq_revoked_2','tenant_document_a','mgmt_eq_rev2','revoked','i','m','actor_human_a','c','codex','g3');

		INSERT INTO work_item_assignments(work_item_id,tenant_id,actor_id,assigned_by_actor_id) VALUES
			('task_batch_eq','tenant_document_a','actor_agent_eq_active','actor_human_a'),
			('task_batch_eq','tenant_document_a','actor_agent_eq_revoked_1','actor_human_a'),
			('task_batch_eq','tenant_document_a','actor_agent_eq_revoked_2','actor_human_a'),
			('task_all_writable','tenant_document_a','actor_agent_eq_active','actor_human_a');

		INSERT INTO documents(
			id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status
		)
		SELECT
			'doc_eq_' || lpad(i::text, 2, '0'),
			'tenant_document_a',
			'EQ Doc ' || lpad(i::text, 2, '0'),
			'blocknote',
			'actor_human_a','human','actor_human_a','human','active'
		FROM generate_series(1, 4) AS i;

		INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,work_item_id,status,role)
		SELECT
			'bind_eq_' || lpad(i::text, 2, '0'),
			'tenant_document_a',
			'doc_eq_' || lpad(i::text, 2, '0'),
			'task','task_batch_eq','active','editor'
		FROM generate_series(1, 3) AS i;

		INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,work_item_id,status,role)
		VALUES ('bind_eq_writable','tenant_document_a','doc_eq_04','task','task_all_writable','active','editor');
	`); err != nil {
		t.Fatalf("seed batch disconnect fixture: %v", err)
	}
}

func assertExactTaskBatchEqDisconnectJobsForTx(t *testing.T, ctx context.Context, pool *pgxpool.Pool, txID string) {
	t.Helper()
	rows, err := pool.Query(ctx, `
		SELECT id, queue, state::text, max_attempts, args->>'document_id', args->>'actor_id', args->>'transaction_id'
		FROM river_job
		WHERE kind='document.runtime_disconnect' AND args->>'transaction_id'=$1
		ORDER BY id ASC`, txID)
	if err != nil {
		t.Fatalf("query river_job for tx %s: %v", txID, err)
	}
	defer rows.Close()

	var gotPairs []string
	for rows.Next() {
		var id int64
		var queue, state, docID, actorID, rowTxID string
		var maxAttempts int
		if err := rows.Scan(&id, &queue, &state, &maxAttempts, &docID, &actorID, &rowTxID); err != nil {
			t.Fatalf("scan river_job row for tx %s: %v", txID, err)
		}
		if queue != jobs.QueueDefault || state != "available" || maxAttempts != 10 || rowTxID != txID {
			t.Fatalf("unexpected river_job row for tx %s: id=%d queue=%s state=%s max_attempts=%d row_tx=%s",
				txID, id, queue, state, maxAttempts, rowTxID)
		}
		gotPairs = append(gotPairs, docID+"/"+actorID)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate river_job rows for tx %s: %v", txID, err)
	}
	if len(gotPairs) != len(wantTaskBatchEqPairs) || strings.Join(gotPairs, ",") != strings.Join(wantTaskBatchEqPairs, ",") {
		t.Fatalf("tx %s disconnect rows (%d) = %v, want (%d) %v",
			txID, len(gotPairs), gotPairs, len(wantTaskBatchEqPairs), wantTaskBatchEqPairs)
	}
}

func countSQLContaining(stmts []string, needle string) int {
	lowerNeedle := strings.ToLower(needle)
	count := 0
	for _, stmt := range stmts {
		if strings.Contains(strings.ToLower(stmt), lowerNeedle) {
			count++
		}
	}
	return count
}

func assertNoNotificationWithin(t *testing.T, ctx context.Context, listener *pgx.Conn, window time.Duration, stage string) {
	t.Helper()
	waitCtx, cancel := context.WithTimeout(ctx, window)
	defer cancel()
	notif, err := listener.WaitForNotification(waitCtx)
	if err == nil {
		t.Fatalf("unexpected notification during %s: channel=%s payload=%s", stage, notif.Channel, notif.Payload)
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("listener error during %s: %v", stage, err)
	}
}

func waitRiverFetchCooldownWindow(t *testing.T, ctx context.Context, window time.Duration) {
	t.Helper()
	timer := time.NewTimer(window)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		t.Fatalf("context canceled while waiting for River fetch cooldown window (%s): %v", window, ctx.Err())
	case <-timer.C:
	}
}

func TestRecomputeTaskAllActorAccessBatchDisconnectSemantics(t *testing.T) {
	ctx := t.Context()
	db, pool := newUnifiedDocumentDatabase(t, documentfixture.IdentitySQL)
	documentfixture.InsertContext(t, ctx, db)
	seedBatchDisconnectTaskFixture(t, ctx, pool)

	t.Run("InsertManyTx preserves legitimate duplicates for non-unique jobs", func(t *testing.T) {
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(context.Background()) }()
		if err := jobs.InsertManyTx(ctx, tx, nil); err != nil {
			t.Fatalf("InsertManyTx(nil): %v", err)
		}
		err = jobs.InsertManyTx(ctx, tx, []river.InsertManyParams{
			{Args: nonUniqueBatchTestJobArgs{Tag: "same"}},
			{Args: nonUniqueBatchTestJobArgs{Tag: "same"}},
		})
		if err != nil {
			t.Fatalf("InsertManyTx(non-unique duplicates): %v", err)
		}
		var count int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind='test.non_unique_batch_job' AND args->>'tag'='same'`).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 2 {
			t.Fatalf("non-unique duplicate count = %d, want 2", count)
		}
	})

	t.Run("InsertManyTx rejects intra-batch duplicate unique keys with SQLSTATE 21000", func(t *testing.T) {
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(context.Background()) }()
		dup := document.RuntimeDisconnectArgs{
			DocumentID: "doc_eq_01", ActorID: "actor_agent_eq_revoked_1", TransactionID: "dup_tx",
		}
		err = jobs.InsertManyTx(ctx, tx, []river.InsertManyParams{{Args: dup}, {Args: dup}})
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "21000" {
			t.Fatalf("intra-batch duplicate UniqueOpts err = %v, want PG SQLSTATE 21000", err)
		}
	})

	t.Run("InsertManyTx chunks batches exceeding 1000 jobs in the same transaction", func(t *testing.T) {
		const totalJobs = 1005
		params := make([]river.InsertManyParams, totalJobs)
		for i := range params {
			params[i] = river.InsertManyParams{
				Args: nonUniqueBatchTestJobArgs{Tag: fmt.Sprintf("chunk_%04d", i)},
			}
		}
		tracedPool, tracer := newQueryCountingPool(t, pool)
		tx, err := tracedPool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(context.Background()) }()
		tracer.Reset()
		if err := jobs.InsertManyTx(ctx, tx, params); err != nil {
			t.Fatalf("InsertManyTx(%d): %v", totalJobs, err)
		}
		stmts := tracer.SQLStatements()
		insertCount := countSQLContaining(stmts, "insert into")
		t.Logf("chunked InsertManyTx(%d): total_sql=%d insert_stmts=%d", totalJobs, len(stmts), insertCount)
		if insertCount != 2 {
			t.Fatalf("chunked InsertManyTx(%d) executed %d insert statements, want 2 (total=%d)", totalJobs, insertCount, len(stmts))
		}
		var inserted int
		var firstTag, lastTag string
		if err := tx.QueryRow(ctx, `SELECT
			count(*),
			(SELECT args->>'tag' FROM river_job WHERE kind='test.non_unique_batch_job' AND args->>'tag' LIKE 'chunk_%' ORDER BY id ASC LIMIT 1),
			(SELECT args->>'tag' FROM river_job WHERE kind='test.non_unique_batch_job' AND args->>'tag' LIKE 'chunk_%' ORDER BY id DESC LIMIT 1)
			FROM river_job WHERE kind='test.non_unique_batch_job' AND args->>'tag' LIKE 'chunk_%'`).Scan(&inserted, &firstTag, &lastTag); err != nil {
			t.Fatal(err)
		}
		if inserted != totalJobs || firstTag != "chunk_0000" || lastTag != "chunk_1004" {
			t.Fatalf("chunked rows = (%d, %q, %q), want (%d, chunk_0000, chunk_1004)", inserted, firstTag, lastTag, totalJobs)
		}
	})

	t.Run("zero disconnects when all actors remain writable succeeds without river_job inserts", func(t *testing.T) {
		tracedPool, tracer := newQueryCountingPool(t, pool)
		tx, err := tracedPool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(context.Background()) }()
		tracer.Reset()
		if err := document.RecomputeTaskAllActorAccess(ctx, tx, "tenant_document_a", "task_all_writable", "actor_human_a"); err != nil {
			t.Fatalf("RecomputeTaskAllActorAccess(all writable): %v", err)
		}
		stmts := tracer.SQLStatements()
		t.Logf("all-writable task: total_sql=%d", len(stmts))
		if len(stmts) > 10 {
			t.Fatalf("all-writable task executed %d SQL statements, want <= 10", len(stmts))
		}
		var jobCount, eventCount, permCount int
		if err := tx.QueryRow(ctx, `SELECT
			(SELECT count(*) FROM river_job WHERE kind='document.runtime_disconnect' AND args->>'document_id'='doc_eq_04'),
			(SELECT count(*) FROM document_events WHERE document_id='doc_eq_04' AND event_type='document.access_invalidated'),
			(SELECT permission_count FROM document_permission_counts WHERE document_id='doc_eq_04')
		`).Scan(&jobCount, &eventCount, &permCount); err != nil {
			t.Fatal(err)
		}
		if jobCount != 0 || eventCount != 1 || permCount != 1 {
			t.Fatalf("all-writable state jobs=%d events=%d perm=%d, want 0/1/1", jobCount, eventCount, permCount)
		}
	})

	t.Run("pure batch rollback is silent and commit publishes river_insert and realtime notifications", func(t *testing.T) {
		listenerConn, err := pool.Acquire(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer listenerConn.Release()
		listener := listenerConn.Conn()
		if _, err := listener.Exec(ctx, `LISTEN "public.river_insert"`); err != nil {
			t.Fatal(err)
		}
		if _, err := listener.Exec(ctx, `LISTEN teamhub_realtime`); err != nil {
			t.Fatal(err)
		}
		var listenReady int
		if err := listener.QueryRow(ctx, `SELECT 1`).Scan(&listenReady); err != nil {
			t.Fatal(err)
		}

		var baseEvents, basePermSum int
		if err := pool.QueryRow(ctx, `SELECT
			(SELECT count(*) FROM document_events WHERE document_id IN ('doc_eq_01','doc_eq_02','doc_eq_03') AND event_type='document.access_invalidated'),
			(SELECT coalesce(sum(permission_count), 0) FROM document_permission_counts WHERE document_id IN ('doc_eq_01','doc_eq_02','doc_eq_03'))
		`).Scan(&baseEvents, &basePermSum); err != nil {
			t.Fatal(err)
		}

		tracedPool, tracer := newQueryCountingPool(t, pool)

		// Clear River's 1ms FetchCooldownMin limiter window before the rollback probe.
		waitRiverFetchCooldownWindow(t, ctx, 5*time.Millisecond)

		txRollback, err := tracedPool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = txRollback.Rollback(context.Background()) }()
		var rollbackTxID string
		if err := txRollback.QueryRow(ctx, `SELECT txid_current()::text`).Scan(&rollbackTxID); err != nil {
			t.Fatal(err)
		}
		tracer.Reset()
		if err := document.RecomputeTaskAllActorAccess(ctx, txRollback, "tenant_document_a", "task_batch_eq", "actor_human_a"); err != nil {
			t.Fatalf("RecomputeTaskAllActorAccess(rollback): %v", err)
		}
		rollbackStmts := tracer.SQLStatements()
		t.Logf("rollback pure batch (6 disconnects): total_sql=%d pg_notify=%d", len(rollbackStmts), countSQLContaining(rollbackStmts, "pg_notify("))
		if len(rollbackStmts) > 35 {
			t.Fatalf("rollback pure batch executed %d SQL statements, want <= 35", len(rollbackStmts))
		}
		if notifyCount := countSQLContaining(rollbackStmts, "pg_notify("); notifyCount != 1 {
			t.Fatalf("rollback pure batch pg_notify statement count = %d, want 1", notifyCount)
		}
		assertNoNotificationWithin(t, ctx, listener, 50*time.Millisecond, "uncommitted rollback transaction")
		if err := txRollback.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		assertNoNotificationWithin(t, ctx, listener, 50*time.Millisecond, "after rollback")

		var rollbackJobs, afterRollbackEvents, afterRollbackPermSum int
		if err := pool.QueryRow(ctx, `SELECT
			(SELECT count(*) FROM river_job WHERE kind='document.runtime_disconnect' AND args->>'transaction_id'=$1),
			(SELECT count(*) FROM document_events WHERE document_id IN ('doc_eq_01','doc_eq_02','doc_eq_03') AND event_type='document.access_invalidated'),
			(SELECT coalesce(sum(permission_count), 0) FROM document_permission_counts WHERE document_id IN ('doc_eq_01','doc_eq_02','doc_eq_03'))
		`, rollbackTxID).Scan(&rollbackJobs, &afterRollbackEvents, &afterRollbackPermSum); err != nil {
			t.Fatal(err)
		}
		if rollbackJobs != 0 || afterRollbackEvents != baseEvents || afterRollbackPermSum != basePermSum {
			t.Fatalf("rollback persisted state: jobs=%d events=%d(want %d) permSum=%d(want %d)",
				rollbackJobs, afterRollbackEvents, baseEvents, afterRollbackPermSum, basePermSum)
		}

		// Clear River's 1ms FetchCooldownMin limiter window before the commit probe.
		waitRiverFetchCooldownWindow(t, ctx, 5*time.Millisecond)

		txCommit, err := tracedPool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = txCommit.Rollback(context.Background()) }()
		var commitTxID string
		if err := txCommit.QueryRow(ctx, `SELECT txid_current()::text`).Scan(&commitTxID); err != nil {
			t.Fatal(err)
		}
		tracer.Reset()
		if err := document.RecomputeTaskAllActorAccess(ctx, txCommit, "tenant_document_a", "task_batch_eq", "actor_human_a"); err != nil {
			t.Fatalf("RecomputeTaskAllActorAccess(pure batch commit): %v", err)
		}
		commitStmts := tracer.SQLStatements()
		t.Logf("commit pure batch (6 disconnects): total_sql=%d pg_notify=%d", len(commitStmts), countSQLContaining(commitStmts, "pg_notify("))
		if len(commitStmts) > 35 {
			t.Fatalf("pure batch commit executed %d SQL statements, want <= 35", len(commitStmts))
		}
		if notifyCount := countSQLContaining(commitStmts, "pg_notify("); notifyCount != 1 {
			t.Fatalf("pure batch commit pg_notify statement count = %d, want 1", notifyCount)
		}
		assertNoNotificationWithin(t, ctx, listener, 50*time.Millisecond, "uncommitted commit transaction")

		if err := txCommit.Commit(ctx); err != nil {
			t.Fatal(err)
		}

		sawRiverInsert := false
		sawRealtimeDue := false
		sawDocInvalidation := false
		notifyDeadline := time.Now().Add(3 * time.Second)
		for (!sawRiverInsert || !sawRealtimeDue || !sawDocInvalidation) && time.Now().Before(notifyDeadline) {
			waitCtx, cancelWait := context.WithDeadline(ctx, notifyDeadline)
			notif, err := listener.WaitForNotification(waitCtx)
			cancelWait()
			if err != nil {
				t.Fatalf("waiting for post-commit notifications (riverInsert=%t realtimeDue=%t docInvalidation=%t): %v",
					sawRiverInsert, sawRealtimeDue, sawDocInvalidation, err)
			}
			switch notif.Channel {
			case "public.river_insert":
				var payload struct {
					Queue string `json:"queue"`
				}
				if err := json.Unmarshal([]byte(notif.Payload), &payload); err != nil {
					t.Fatalf("decode river_insert payload %q: %v", notif.Payload, err)
				}
				if payload.Queue == jobs.QueueDefault {
					sawRiverInsert = true
				}
			case "teamhub_realtime":
				var wake struct {
					Topic string `json:"topic"`
					Kind  string `json:"kind"`
				}
				if err := json.Unmarshal([]byte(notif.Payload), &wake); err != nil {
					t.Fatalf("decode teamhub_realtime payload %q: %v", notif.Payload, err)
				}
				if wake.Topic == "work:river-due" {
					sawRealtimeDue = true
				}
				if wake.Kind == "invalidate.document-access" {
					sawDocInvalidation = true
				}
			}
		}
		if !sawRiverInsert || !sawRealtimeDue || !sawDocInvalidation {
			t.Fatalf("missing post-commit notifications: riverInsert=%t realtimeDue=%t docInvalidation=%t",
				sawRiverInsert, sawRealtimeDue, sawDocInvalidation)
		}
		assertExactTaskBatchEqDisconnectJobsForTx(t, ctx, pool, commitTxID)
	})

	t.Run("same-tx repeat deduplicates while new transaction enqueues distinct txid", func(t *testing.T) {
		txFirst, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = txFirst.Rollback(context.Background()) }()
		var txFirstID string
		if err := txFirst.QueryRow(ctx, `SELECT txid_current()::text`).Scan(&txFirstID); err != nil {
			t.Fatal(err)
		}
		if err := document.RecomputeTaskAllActorAccess(ctx, txFirst, "tenant_document_a", "task_batch_eq", "actor_human_a"); err != nil {
			t.Fatalf("RecomputeTaskAllActorAccess(first call): %v", err)
		}
		if err := document.RecomputeTaskAllActorAccess(ctx, txFirst, "tenant_document_a", "task_batch_eq", "actor_human_a"); err != nil {
			t.Fatalf("RecomputeTaskAllActorAccess(same-tx repeat): %v", err)
		}
		if err := txFirst.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		assertExactTaskBatchEqDisconnectJobsForTx(t, ctx, pool, txFirstID)

		txSecond, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = txSecond.Rollback(context.Background()) }()
		var txSecondID string
		if err := txSecond.QueryRow(ctx, `SELECT txid_current()::text`).Scan(&txSecondID); err != nil {
			t.Fatal(err)
		}
		if txSecondID == txFirstID {
			t.Fatalf("expected distinct second txid, got %s", txSecondID)
		}
		if err := document.RecomputeTaskAllActorAccess(ctx, txSecond, "tenant_document_a", "task_batch_eq", "actor_human_a"); err != nil {
			t.Fatalf("RecomputeTaskAllActorAccess(second tx): %v", err)
		}
		if err := txSecond.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		assertExactTaskBatchEqDisconnectJobsForTx(t, ctx, pool, txSecondID)
	})

	t.Run("concurrent transactions serialize locks and enqueue distinct tx disconnects without race", func(t *testing.T) {
		var wg sync.WaitGroup
		errs := make([]error, 2)
		txIDs := make([]string, 2)
		ready := make(chan struct{}, 2)
		start := make(chan struct{})
		for i := range 2 {
			wg.Go(func() {
				tx, err := pool.Begin(ctx)
				if err != nil {
					errs[i] = err
					ready <- struct{}{}
					return
				}
				defer func() { _ = tx.Rollback(context.Background()) }()
				var txID string
				if err := tx.QueryRow(ctx, `SELECT txid_current()::text`).Scan(&txID); err != nil {
					errs[i] = err
					ready <- struct{}{}
					return
				}
				txIDs[i] = txID
				ready <- struct{}{}
				<-start
				if err := document.RecomputeTaskAllActorAccess(ctx, tx, "tenant_document_a", "task_batch_eq", "actor_human_a"); err != nil {
					errs[i] = err
					return
				}
				errs[i] = tx.Commit(ctx)
			})
		}
		for range 2 {
			<-ready
		}
		close(start)
		wg.Wait()
		for i, err := range errs {
			if err != nil {
				t.Fatalf("concurrent worker %d failed: %v", i, err)
			}
		}
		if txIDs[0] == "" || txIDs[1] == "" || txIDs[0] == txIDs[1] {
			t.Fatalf("concurrent transactions did not get two distinct txids: %v", txIDs)
		}
		for _, txID := range txIDs {
			assertExactTaskBatchEqDisconnectJobsForTx(t, ctx, pool, txID)
		}
	})

	t.Run("large batch (40 docs x 10 revoked actors = 400 disconnects) stays within <=35 SQL budget", func(t *testing.T) {
		if _, err := pool.Exec(ctx, fmt.Sprintf(`
			INSERT INTO work_items(
				id,tenant_id,number,kind,title,state,resolution,created_by_actor_id,updated_by_actor_id
			) VALUES ('task_large_batch','tenant_document_a',399,'task','Large batch task','resolved','completed','actor_human_a','actor_human_a');

			INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle)
			SELECT
				'actor_large_rev_' || lpad(i::text, 2, '0'),
				'tenant_document_a','agent','Large Revoked ' || i,NULL,'large-rev-' || i
			FROM generate_series(1, %d) AS i;

			INSERT INTO agent_registrations(
				actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
				created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id
			)
			SELECT
				'actor_large_rev_' || lpad(i::text, 2, '0'),
				'tenant_document_a','mgmt_large_' || i,'revoked','i','m','actor_human_a','c','codex','gl-' || i
			FROM generate_series(1, %d) AS i;

			INSERT INTO work_item_assignments(work_item_id,tenant_id,actor_id,assigned_by_actor_id)
			SELECT 'task_large_batch','tenant_document_a','actor_large_rev_' || lpad(i::text, 2, '0'),'actor_human_a'
			FROM generate_series(1, %d) AS i;

			INSERT INTO documents(
				id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status
			)
			SELECT
				'doc_large_' || lpad(i::text, 3, '0'),
				'tenant_document_a','Large Doc ' || lpad(i::text, 3, '0'),'blocknote',
				'actor_human_a','human','actor_human_a','human','active'
			FROM generate_series(1, %d) AS i;

			INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,work_item_id,status,role)
			SELECT
				'bind_large_' || lpad(i::text, 3, '0'),
				'tenant_document_a','doc_large_' || lpad(i::text, 3, '0'),'task','task_large_batch','active','editor'
			FROM generate_series(1, %d) AS i;
		`, 10, 10, 10, 40, 40)); err != nil {
			t.Fatalf("seed large batch fixture: %v", err)
		}

		tracedPool, tracer := newQueryCountingPool(t, pool)
		tx, err := tracedPool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(context.Background()) }()
		tracer.Reset()
		if err := document.RecomputeTaskAllActorAccess(ctx, tx, "tenant_document_a", "task_large_batch", "actor_human_a"); err != nil {
			t.Fatalf("RecomputeTaskAllActorAccess(large): %v", err)
		}
		stmts := tracer.SQLStatements()
		t.Logf("large batch (400 disconnects): total_sql=%d", len(stmts))
		if len(stmts) > 35 {
			t.Fatalf("large batch executed %d SQL statements, want <= 35", len(stmts))
		}
		var disconnectCount int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind='document.runtime_disconnect' AND args->>'document_id' LIKE 'doc_large_%'`).Scan(&disconnectCount); err != nil {
			t.Fatal(err)
		}
		if disconnectCount != 400 {
			t.Fatalf("large batch disconnect job count = %d, want 400", disconnectCount)
		}
	})

	t.Run("negative control: unbatched serial River enqueue loop still exceeds <=35 SQL budget", func(t *testing.T) {
		tracedPool, tracer := newQueryCountingPool(t, pool)
		tx, err := tracedPool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(context.Background()) }()
		tracer.Reset()
		for i := range 40 {
			if err := jobs.InsertTx(ctx, tx, document.RuntimeDisconnectArgs{
				DocumentID:    fmt.Sprintf("doc_neg_%02d", i),
				ActorID:       "actor_agent_eq_revoked_1",
				TransactionID: "neg_control_tx",
			}, nil); err != nil {
				t.Fatalf("serial InsertTx(%d): %v", i, err)
			}
		}
		stmts := tracer.SQLStatements()
		t.Logf("negative control (40 serial InsertTx): total_sql=%d (budget <= 35)", len(stmts))
		if len(stmts) <= 35 {
			t.Fatalf("negative control serial enqueue loop recorded %d SQL statements, want > 35", len(stmts))
		}
	})
}
