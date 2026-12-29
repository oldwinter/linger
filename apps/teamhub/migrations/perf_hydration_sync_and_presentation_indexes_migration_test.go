package migrations_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
)

const (
	issue2333MigrationFile    = "01059_perf_hydration_sync_and_presentation_indexes.sql"
	issue2333MigrationVersion = 1059
	issue2333BaseVersion      = 1058
)

var issue2333AddedIndexes = []string{
	"public.river_job_document_text_sync_pending_idx",
	"public.messages_room_visible_created_idx",
	"public.messages_agent_runtime_mentioned_id_idx",
	"public.messages_with_attachments_id_idx",
	"public.room_events_routine_fired_idx",
	"public.room_events_routine_created_idx",
	"public.document_context_bindings_active_room_source_idx",
	"public.agent_runtime_status_events_run_type_ordinal_idx",
}

var issue2333ConcurrentLargeTableIndexes = []string{
	"public.messages_room_visible_created_idx",
	"public.messages_agent_runtime_mentioned_id_idx",
	"public.messages_with_attachments_id_idx",
	"public.room_events_routine_fired_idx",
	"public.room_events_routine_created_idx",
	"public.document_context_bindings_active_room_source_idx",
	"public.agent_runtime_status_events_run_type_ordinal_idx",
}

func assertAllDropIndexStatementsAreConcurrent(t *testing.T, section, sqlText string) {
	t.Helper()
	upper := strings.ToUpper(sqlText)
	for offset := 0; ; {
		idx := strings.Index(upper[offset:], "DROP INDEX")
		if idx < 0 {
			return
		}
		start := offset + idx
		if !strings.HasPrefix(upper[start:], "DROP INDEX CONCURRENTLY IF EXISTS ") {
			snippetEnd := min(start+64, len(sqlText))
			t.Errorf("01059 %s contains non-concurrent DROP INDEX: %q", section, sqlText[start:snippetEnd])
		}
		offset = start + len("DROP INDEX")
	}
}

// TestPerfHydrationSyncAndPresentationIndexesMigration01059UpAndDown verifies
// non-transactional Goose directives, non-blocking DROP INDEX CONCURRENTLY
// recovery, atomic river_job unique-index upgrade, fail-closed index definition
// validation, and static DDL symmetry of migration 01059.
func TestPerfHydrationSyncAndPresentationIndexesMigration01059UpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile(issue2333MigrationFile)
	if err != nil {
		t.Fatalf("read %s: %v", issue2333MigrationFile, err)
	}
	upPart, downPart, ok := strings.Cut(string(raw), "-- +goose Down")
	if !ok {
		t.Fatalf("%s missing -- +goose Down section", issue2333MigrationFile)
	}
	if !strings.Contains(upPart, "-- +goose NO TRANSACTION") {
		t.Fatalf("%s missing -- +goose NO TRANSACTION directive before Up", issue2333MigrationFile)
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatalf("%s missing -- +goose Up header", issue2333MigrationFile)
	}

	upSQL := stripSQLComments(upPart)
	downSQL := stripSQLComments(downPart)

	assertAllDropIndexStatementsAreConcurrent(t, "up", upSQL)
	assertAllDropIndexStatementsAreConcurrent(t, "down", downSQL)

	for _, qualified := range issue2333AddedIndexes {
		if !strings.Contains(upSQL, "DROP INDEX CONCURRENTLY IF EXISTS "+qualified) {
			t.Errorf("01059 up migration missing DROP INDEX CONCURRENTLY IF EXISTS %s", qualified)
		}
		if !strings.Contains(downSQL, "DROP INDEX CONCURRENTLY IF EXISTS "+qualified) {
			t.Errorf("01059 down migration missing DROP INDEX CONCURRENTLY IF EXISTS %s", qualified)
		}
	}

	for _, qualified := range issue2333ConcurrentLargeTableIndexes {
		_, name, _ := strings.Cut(qualified, ".")
		if !strings.Contains(upSQL, "CREATE INDEX CONCURRENTLY IF NOT EXISTS "+name) {
			t.Errorf("01059 up migration missing CREATE INDEX CONCURRENTLY IF NOT EXISTS %s", name)
		}
	}

	for _, required := range []string{
		"LOCK TABLE public.river_job IN ROW EXCLUSIVE MODE;",
		"LOCK TABLE public.river_job IN SHARE ROW EXCLUSIVE MODE;",
		"CREATE UNIQUE INDEX river_job_document_text_sync_pending_idx",
		"AND job.state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)",
		"AND job.attempted_at IS NULL",
		"pg_catalog.pg_get_indexdef(i.indexrelid)",
		"idx_unique IS DISTINCT FROM rec.want_unique",
		"idx_def IS DISTINCT FROM rec.want_def",
		"EXCEPTION WHEN unique_violation THEN",
		"v_constraint = CONSTRAINT_NAME",
		"notify_river_queue('indexing')",
		"WHERE (message_kind NOT IN ('agent_runtime'::text, 'task_terminal_notice'::text)) IS TRUE;",
	} {
		if !strings.Contains(upSQL, required) {
			t.Errorf("01059 up migration missing %q", required)
		}
	}
	if !strings.Contains(downSQL, "WHERE NOT EXISTS") {
		t.Error("01059 down migration missing original enqueue_document_text_sync restoration")
	}
	if !strings.Contains(downSQL, "notify_river_queue('indexing')") {
		t.Error("01059 down migration missing notify_river_queue('indexing')")
	}
	restorePos := strings.Index(downSQL, "CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync")
	dropUniquePos := strings.Index(downSQL, "DROP INDEX CONCURRENTLY IF EXISTS public.river_job_document_text_sync_pending_idx")
	if restorePos < 0 || dropUniquePos < 0 || restorePos > dropUniquePos {
		t.Error("01059 down migration must restore enqueue_document_text_sync before dropping river_job_document_text_sync_pending_idx")
	}
}

// TestPerfHydrationSyncAndPresentationIndexesMigration01059DiscoveredByGoose
// verifies Goose collects version 1059.
func TestPerfHydrationSyncAndPresentationIndexesMigration01059DiscoveredByGoose(t *testing.T) {
	t.Parallel()

	collected, err := goose.CollectMigrations(".", 0, math.MaxInt64)
	if err != nil {
		t.Fatalf("goose.CollectMigrations: %v", err)
	}
	for _, m := range collected {
		if m.Version == issue2333MigrationVersion {
			return
		}
	}
	t.Fatalf("expected migration version %d in Goose migration list", issue2333MigrationVersion)
}

func createTempMigration01059DB(t *testing.T, controlURL string) (*sql.DB, *goose.Provider) {
	t.Helper()
	ctx := context.Background()
	controlCfg, err := pgx.ParseConfig(controlURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	controlDB := openMigrationDB(t, controlURL)

	tempDBName := fmt.Sprintf("issue2333_mig_%d", time.Now().UnixNano())
	if _, err := controlDB.ExecContext(ctx, "CREATE DATABASE "+pgx.Identifier{tempDBName}.Sanitize()); err != nil {
		t.Fatalf("create temp database %s: %v", tempDBName, err)
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = controlDB.ExecContext(cleanupCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{tempDBName}.Sanitize()+" WITH (FORCE)")
	})

	tempCfg := controlCfg.Copy()
	tempCfg.Database = tempDBName
	tempDB := stdlib.OpenDB(*tempCfg)
	tempDB.SetMaxOpenConns(48)
	t.Cleanup(func() { _ = tempDB.Close() })

	provider, err := goose.NewProvider(goose.DialectPostgres, tempDB, os.DirFS("."))
	if err != nil {
		t.Fatalf("goose.NewProvider: %v", err)
	}
	return tempDB, provider
}

func waitForMigrationActivity(t *testing.T, ctx context.Context, db *sql.DB, querySubstring string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		var waiting int
		err := db.QueryRowContext(ctx, `
			SELECT count(*)
			FROM pg_stat_activity
			WHERE datname = current_database()
			  AND pid <> pg_backend_pid()
			  AND wait_event_type = 'Lock'
			  AND query LIKE $1
		`, "%"+querySubstring+"%").Scan(&waiting)
		if err == nil && waiting > 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for migration statement containing %q to block on a lock", querySubstring)
}

func assertIssue2333IndexCatalogState(t *testing.T, ctx context.Context, db *sql.DB, applied bool, phase string) {
	t.Helper()
	check := func(qualified string, want bool) {
		t.Helper()
		var exists, valid bool
		if err := db.QueryRowContext(ctx, `
			SELECT to_regclass($1) IS NOT NULL,
			       COALESCE((SELECT i.indisvalid FROM pg_index i WHERE i.indexrelid = to_regclass($1)), false)
		`, qualified).Scan(&exists, &valid); err != nil {
			t.Fatalf("%s: check index %s: %v", phase, qualified, err)
		}
		if exists != want {
			t.Fatalf("%s: index %s exists=%v, want %v", phase, qualified, exists, want)
		}
		if want && !valid {
			t.Fatalf("%s: index %s exists but is invalid", phase, qualified)
		}
	}
	for _, idx := range issue2333AddedIndexes {
		check(idx, applied)
	}
	for _, preexisting := range []string{
		"public.messages_room_created_idx",
		"public.room_events_room_id_room_seq_key",
		"public.document_bindings_room_list_idx",
	} {
		check(preexisting, true)
	}
	var fnDef string
	if err := db.QueryRowContext(ctx, `SELECT pg_get_functiondef('public.enqueue_document_text_sync(text)'::regprocedure)`).Scan(&fnDef); err != nil {
		t.Fatalf("%s: read enqueue_document_text_sync def: %v", phase, err)
	}
	if applied && !strings.Contains(fnDef, "unique_violation") {
		t.Fatalf("%s: expected unique_violation handler in enqueue_document_text_sync, got:\n%s", phase, fnDef)
	}
	if !applied && !strings.Contains(fnDef, "WHERE NOT EXISTS") {
		t.Fatalf("%s: expected WHERE NOT EXISTS in rolled-back enqueue_document_text_sync, got:\n%s", phase, fnDef)
	}
}

func runSynchronizedEnqueueBurst(
	t *testing.T,
	ctx context.Context,
	db *sql.DB,
	iso sql.IsolationLevel,
	workers int,
	docID string,
) {
	t.Helper()
	var snapWG sync.WaitGroup
	snapWG.Add(workers)
	goAll := make(chan struct{})
	errCh := make(chan error, workers)
	var runWG sync.WaitGroup

	for i := range workers {
		runWG.Add(1)
		go func(idx int) {
			defer runWG.Done()
			tx, beginErr := db.BeginTx(ctx, &sql.TxOptions{Isolation: iso})
			if beginErr != nil {
				snapWG.Done()
				errCh <- fmt.Errorf("worker %d begin: %w", idx, beginErr)
				return
			}
			defer func() { _ = tx.Rollback() }()

			var one int
			if scanErr := tx.QueryRowContext(ctx, `SELECT 1`).Scan(&one); scanErr != nil {
				snapWG.Done()
				errCh <- fmt.Errorf("worker %d snapshot: %w", idx, scanErr)
				return
			}
			snapWG.Done()
			<-goAll

			if _, execErr := tx.ExecContext(ctx, `SELECT public.enqueue_document_text_sync($1)`, docID); execErr != nil {
				errCh <- fmt.Errorf("worker %d enqueue: %w", idx, execErr)
				return
			}
			if commitErr := tx.Commit(); commitErr != nil {
				errCh <- fmt.Errorf("worker %d commit: %w", idx, commitErr)
				return
			}
		}(i)
	}
	snapWG.Wait()
	close(goAll)
	runWG.Wait()
	close(errCh)

	for err := range errCh {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) {
			t.Fatalf("synchronized %s burst on %s failed with SQLSTATE %s: %v", iso, docID, pgErr.Code, err)
		}
		t.Fatalf("synchronized %s burst on %s failed: %v", iso, docID, err)
	}

	var rows int
	if err := db.QueryRowContext(ctx, `
		SELECT count(*) FROM public.river_job
		WHERE kind = 'document_text.sync'
		  AND state = 'available'
		  AND attempted_at IS NULL
		  AND args->>'document_id' = $1
	`, docID).Scan(&rows); err != nil {
		t.Fatalf("count %s rows: %v", docID, err)
	}
	if rows != 1 {
		t.Fatalf("synchronized %s burst on %s left %d pending jobs, want 1", iso, docID, rows)
	}
}

// TestPerfHydrationSyncAndPresentationIndexesMigration01059LivePostgresUpDownUp
// exercises real PostgreSQL Up -> DownTo(1058) -> Up idempotency, non-blocking
// invalid-index self-healing, fail-closed valid-index definition checks, and
// live concurrent upgrade races (uncommitted 01058 enqueues, 16 synchronized
// REPEATABLE READ snapshots, messages ROW EXCLUSIVE contention, and claimed
// running job preservation).
func TestPerfHydrationSyncAndPresentationIndexesMigration01059LivePostgresUpDownUp(t *testing.T) {
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set; skipping live PostgreSQL Up->DownTo(1058)->Up check")
	}

	ctx := context.Background()

	t.Run("up_down_up_and_dedup", func(t *testing.T) {
		tempDB, provider := createTempMigration01059DB(t, controlURL)

		if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, false, "at 1058 before UpTo 1059")

		if _, err := tempDB.ExecContext(ctx, `
			INSERT INTO public.river_job (kind, queue, state, args, max_attempts)
			VALUES
				('document_text.sync', 'indexing', 'available', '{"document_id":"doc_dup_1"}'::jsonb, 6),
				('document_text.sync', 'indexing', 'available', '{"document_id":"doc_dup_1"}'::jsonb, 6);
			INSERT INTO public.river_job (kind, queue, state, args, max_attempts, attempted_at, scheduled_at)
			VALUES
				('document_text.sync', 'indexing', 'scheduled', '{"document_id":"doc_dup_1"}'::jsonb, 6, now(), now() + interval '5 minutes');
		`); err != nil {
			t.Fatalf("seed duplicate document_text.sync rows: %v", err)
		}

		if _, err := provider.UpTo(ctx, issue2333MigrationVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after UpTo 1059")

		var unattemptedCount, attemptedCount int
		if err := tempDB.QueryRowContext(ctx, `
			SELECT count(*) FILTER (WHERE attempted_at IS NULL),
			       count(*) FILTER (WHERE attempted_at IS NOT NULL)
			FROM public.river_job
			WHERE kind = 'document_text.sync' AND args->>'document_id' = 'doc_dup_1'
		`).Scan(&unattemptedCount, &attemptedCount); err != nil {
			t.Fatalf("count deduped rows: %v", err)
		}
		if unattemptedCount != 1 || attemptedCount != 1 {
			t.Fatalf("after 1059 dedup: unattempted=%d attempted=%d, want 1 and 1", unattemptedCount, attemptedCount)
		}

		if _, err := provider.DownTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose DownTo %d: %v", issue2333BaseVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, false, "after DownTo 1058")

		if _, err := provider.UpTo(ctx, issue2333MigrationVersion); err != nil {
			t.Fatalf("reapply goose UpTo %d: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after reapply UpTo 1059")
	})

	t.Run("heals_leftover_invalid_unique_index_and_avoids_42P10", func(t *testing.T) {
		tempDB, provider := createTempMigration01059DB(t, controlURL)

		if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
		}

		if _, err := tempDB.ExecContext(ctx, `
			INSERT INTO public.river_job (kind, queue, state, args, max_attempts)
			VALUES
				('document_text.sync', 'indexing', 'available', '{"document_id":"doc_inv_1"}'::jsonb, 6),
				('document_text.sync', 'indexing', 'available', '{"document_id":"doc_inv_1"}'::jsonb, 6);
		`); err != nil {
			t.Fatalf("seed duplicates for invalid index: %v", err)
		}
		if _, err := tempDB.ExecContext(ctx, `
			CREATE UNIQUE INDEX CONCURRENTLY river_job_document_text_sync_pending_idx
			    ON public.river_job ((args ->> 'document_id'))
			    WHERE kind = 'document_text.sync'::text
			      AND state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)
			      AND attempted_at IS NULL
		`); err == nil {
			t.Fatal("expected CONCURRENTLY unique index build over duplicates to fail with 23505")
		}
		var exists, valid bool
		if err := tempDB.QueryRowContext(ctx, `
			SELECT to_regclass('public.river_job_document_text_sync_pending_idx') IS NOT NULL,
			       COALESCE((SELECT i.indisvalid FROM pg_index i WHERE i.indexrelid = to_regclass('public.river_job_document_text_sync_pending_idx')), false)
		`).Scan(&exists, &valid); err != nil {
			t.Fatalf("check invalid index: %v", err)
		}
		if !exists || valid {
			t.Fatalf("precondition failed: expected existing invalid index, got exists=%v valid=%v", exists, valid)
		}

		if _, err := provider.UpTo(ctx, issue2333MigrationVersion); err != nil {
			t.Fatalf("goose UpTo %d over invalid index: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after healing invalid index")

		for range 2 {
			if _, err := tempDB.ExecContext(ctx, `SELECT public.enqueue_document_text_sync('doc_inv_1')`); err != nil {
				t.Fatalf("enqueue_document_text_sync failed after healing invalid index: %v", err)
			}
			if _, err := tempDB.ExecContext(ctx, `SELECT public.enqueue_document_text_sync('doc_inv_new')`); err != nil {
				t.Fatalf("enqueue_document_text_sync new doc failed after healing invalid index: %v", err)
			}
		}
	})

	t.Run("non_blocking_invalid_index_recovery_behind_open_reader", func(t *testing.T) {
		tempDB, provider := createTempMigration01059DB(t, controlURL)

		if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
		}

		if _, err := tempDB.ExecContext(ctx, `
			INSERT INTO public.river_job (kind, queue, state, args, max_attempts)
			VALUES
				('document_text.sync', 'indexing', 'available', '{"document_id":"doc_nb_1"}'::jsonb, 6),
				('document_text.sync', 'indexing', 'available', '{"document_id":"doc_nb_1"}'::jsonb, 6);
		`); err != nil {
			t.Fatalf("seed duplicates: %v", err)
		}
		if _, err := tempDB.ExecContext(ctx, `
			CREATE UNIQUE INDEX CONCURRENTLY river_job_document_text_sync_pending_idx
			    ON public.river_job ((args ->> 'document_id'))
			    WHERE kind = 'document_text.sync'::text
			      AND state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)
			      AND attempted_at IS NULL
		`); err == nil {
			t.Fatal("expected CONCURRENTLY unique index build over duplicates to fail")
		}

		// Hold Reader 1 open on river_job so DROP INDEX CONCURRENTLY must wait
		// for Reader 1's snapshot without queuing an AccessExclusiveLock.
		reader1, err := tempDB.BeginTx(ctx, nil)
		if err != nil {
			t.Fatalf("begin reader1: %v", err)
		}
		defer func() { _ = reader1.Rollback() }()
		var initialCount int
		if err := reader1.QueryRowContext(ctx, `SELECT count(*) FROM public.river_job`).Scan(&initialCount); err != nil {
			t.Fatalf("reader1 count: %v", err)
		}

		migErrCh := make(chan error, 1)
		go func() {
			_, upErr := provider.UpTo(ctx, issue2333MigrationVersion)
			migErrCh <- upErr
		}()

		waitForMigrationActivity(t, ctx, tempDB, "DROP INDEX CONCURRENTLY IF EXISTS public.river_job_document_text_sync_pending_idx")

		// While Reader 1 remains open for >300ms, both Reader 2 and
		// enqueue_document_text_sync MUST complete promptly (<150ms each).
		holdUntil := time.Now().Add(320 * time.Millisecond)

		probeCtx, probeCancel := context.WithTimeout(ctx, 150*time.Millisecond)
		defer probeCancel()
		var reader2Count int
		startRead := time.Now()
		if err := tempDB.QueryRowContext(probeCtx, `SELECT count(*) FROM public.river_job`).Scan(&reader2Count); err != nil {
			t.Fatalf("reader2 blocked behind DROP INDEX CONCURRENTLY: %v", err)
		}
		if elapsed := time.Since(startRead); elapsed >= 150*time.Millisecond {
			t.Fatalf("reader2 took %s while reader1 open, want < 150ms", elapsed)
		}

		writeCtx, writeCancel := context.WithTimeout(ctx, 150*time.Millisecond)
		defer writeCancel()
		startWrite := time.Now()
		if _, err := tempDB.ExecContext(writeCtx, `SELECT public.enqueue_document_text_sync('doc_nb_writer')`); err != nil {
			t.Fatalf("enqueue_document_text_sync blocked behind DROP INDEX CONCURRENTLY: %v", err)
		}
		if elapsed := time.Since(startWrite); elapsed >= 150*time.Millisecond {
			t.Fatalf("enqueue_document_text_sync took %s while reader1 open, want < 150ms", elapsed)
		}

		if rem := time.Until(holdUntil); rem > 0 {
			time.Sleep(rem)
		}
		if err := reader1.Commit(); err != nil {
			t.Fatalf("commit reader1: %v", err)
		}
		if err := <-migErrCh; err != nil {
			t.Fatalf("goose UpTo %d after non-blocking drop failed: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after non-blocking invalid index recovery")

		var writerRows int
		if err := tempDB.QueryRowContext(ctx, `
			SELECT count(*) FROM public.river_job
			WHERE kind = 'document_text.sync'
			  AND state = 'available'
			  AND attempted_at IS NULL
			  AND args->>'document_id' = 'doc_nb_writer'
		`).Scan(&writerRows); err != nil {
			t.Fatalf("count doc_nb_writer rows: %v", err)
		}
		if writerRows != 1 {
			t.Fatalf("pending rows for doc_nb_writer = %d, want 1", writerRows)
		}
	})

	t.Run("fails_closed_on_mismatched_valid_index_definition", func(t *testing.T) {
		tempDB, provider := createTempMigration01059DB(t, controlURL)

		if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
		}

		// Create a valid non-unique same-name index on river_job(id) (exact R2-P2-2 repro).
		if _, err := tempDB.ExecContext(ctx, `
			CREATE INDEX river_job_document_text_sync_pending_idx ON public.river_job (id)
		`); err != nil {
			t.Fatalf("create mismatched valid index: %v", err)
		}

		_, err := provider.UpTo(ctx, issue2333MigrationVersion)
		if err == nil {
			t.Fatal("expected 01059 Up to fail closed on pre-existing mismatched valid index, got nil")
		}
		if !strings.Contains(err.Error(), "mismatched valid index") {
			t.Fatalf("expected mismatched valid index error, got: %v", err)
		}

		// Pre-existing valid index must remain intact (never dropped) and
		// enqueue_document_text_sync must remain at its 01058 definition.
		var stillExists, stillValid, isUnique bool
		if err := tempDB.QueryRowContext(ctx, `
			SELECT to_regclass('public.river_job_document_text_sync_pending_idx') IS NOT NULL,
			       COALESCE((SELECT i.indisvalid FROM pg_index i WHERE i.indexrelid = to_regclass('public.river_job_document_text_sync_pending_idx')), false),
			       COALESCE((SELECT i.indisunique FROM pg_index i WHERE i.indexrelid = to_regclass('public.river_job_document_text_sync_pending_idx')), false)
		`).Scan(&stillExists, &stillValid, &isUnique); err != nil {
			t.Fatalf("inspect pre-existing index: %v", err)
		}
		if !stillExists || !stillValid || isUnique {
			t.Fatalf("pre-existing mismatched valid index altered: exists=%v valid=%v unique=%v", stillExists, stillValid, isUnique)
		}
		var fnDef string
		if err := tempDB.QueryRowContext(ctx, `SELECT pg_get_functiondef('public.enqueue_document_text_sync(text)'::regprocedure)`).Scan(&fnDef); err != nil {
			t.Fatalf("read enqueue_document_text_sync def: %v", err)
		}
		if !strings.Contains(fnDef, "WHERE NOT EXISTS") || strings.Contains(fnDef, "unique_violation") {
			t.Fatalf("expected 01058 enqueue_document_text_sync unchanged on fail-closed abort, got:\n%s", fnDef)
		}

		// Also verify a mismatched valid non-unique index on messages (missing
		// IS TRUE predicate) fails closed before any DDL runs.
		if _, err := tempDB.ExecContext(ctx, `
			DROP INDEX public.river_job_document_text_sync_pending_idx;
			CREATE INDEX messages_room_visible_created_idx
			    ON public.messages (room_id, created_at DESC, id DESC)
			    WHERE message_kind NOT IN ('agent_runtime'::text, 'task_terminal_notice'::text);
		`); err != nil {
			t.Fatalf("create mismatched messages index: %v", err)
		}
		if _, err := provider.UpTo(ctx, issue2333MigrationVersion); err == nil || !strings.Contains(err.Error(), "mismatched valid index") {
			t.Fatalf("expected mismatched valid index error for messages_room_visible_created_idx, got: %v", err)
		}
	})

	t.Run("handles_two_uncommitted_01058_enqueues_without_23505", func(t *testing.T) {
		tempDB, provider := createTempMigration01059DB(t, controlURL)

		if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
		}

		tx1, err := tempDB.BeginTx(ctx, nil)
		if err != nil {
			t.Fatalf("begin tx1: %v", err)
		}
		defer func() { _ = tx1.Rollback() }()
		tx2, err := tempDB.BeginTx(ctx, nil)
		if err != nil {
			t.Fatalf("begin tx2: %v", err)
		}
		defer func() { _ = tx2.Rollback() }()

		// Both uncommitted 01058 writers insert the same document_id before 01059 starts.
		if _, err := tx1.ExecContext(ctx, `SELECT public.enqueue_document_text_sync('doc_uncommitted_01058')`); err != nil {
			t.Fatalf("tx1 enqueue: %v", err)
		}
		if _, err := tx2.ExecContext(ctx, `SELECT public.enqueue_document_text_sync('doc_uncommitted_01058')`); err != nil {
			t.Fatalf("tx2 enqueue: %v", err)
		}

		migErrCh := make(chan error, 1)
		go func() {
			_, upErr := provider.UpTo(ctx, issue2333MigrationVersion)
			migErrCh <- upErr
		}()

		waitForMigrationActivity(t, ctx, tempDB, "LOCK TABLE public.river_job IN SHARE ROW EXCLUSIVE MODE")

		if err := tx1.Commit(); err != nil {
			t.Fatalf("commit tx1: %v", err)
		}
		if err := tx2.Commit(); err != nil {
			t.Fatalf("commit tx2: %v", err)
		}

		if err := <-migErrCh; err != nil {
			t.Fatalf("goose UpTo %d failed with two uncommitted 01058 enqueues: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after two uncommitted 01058 enqueues")

		var pending int
		if err := tempDB.QueryRowContext(ctx, `
			SELECT count(*) FROM public.river_job
			WHERE kind = 'document_text.sync'
			  AND state = 'available'
			  AND attempted_at IS NULL
			  AND args->>'document_id' = 'doc_uncommitted_01058'
		`).Scan(&pending); err != nil {
			t.Fatalf("count uncommitted_01058 rows: %v", err)
		}
		if pending != 1 {
			t.Fatalf("pending rows for doc_uncommitted_01058 = %d, want 1", pending)
		}
	})

	t.Run("handles_16_synchronized_snapshots_across_upgrade", func(t *testing.T) {
		for _, tc := range []struct {
			name  string
			iso   sql.IsolationLevel
			docID string
		}{
			{name: "repeatable_read", iso: sql.LevelRepeatableRead, docID: "doc_rr_upgrade_16"},
			{name: "serializable", iso: sql.LevelSerializable, docID: "doc_ser_upgrade_16"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				tempDB, provider := createTempMigration01059DB(t, controlURL)

				if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
					t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
				}

				// Hold a brief ROW EXCLUSIVE lock on river_job so 01059 installs Step 2
				// and queues at Step 3 SHARE ROW EXCLUSIVE right as all 16 pre-existing
				// snapshots fire for the same document_id.
				holderTx, err := tempDB.BeginTx(ctx, nil)
				if err != nil {
					t.Fatalf("begin holderTx: %v", err)
				}
				defer func() { _ = holderTx.Rollback() }()
				if _, err := holderTx.ExecContext(ctx, `LOCK TABLE public.river_job IN ROW EXCLUSIVE MODE`); err != nil {
					t.Fatalf("lock river_job: %v", err)
				}

				const workers = 16
				var snapWG sync.WaitGroup
				snapWG.Add(workers)
				goAll := make(chan struct{})
				workerErrs := make(chan error, workers)
				var workersWG sync.WaitGroup

				for i := range workers {
					workersWG.Add(1)
					go func(idx int) {
						defer workersWG.Done()
						tx, beginErr := tempDB.BeginTx(ctx, &sql.TxOptions{Isolation: tc.iso})
						if beginErr != nil {
							snapWG.Done()
							workerErrs <- fmt.Errorf("worker %d begin: %w", idx, beginErr)
							return
						}
						defer func() { _ = tx.Rollback() }()

						var one int
						if scanErr := tx.QueryRowContext(ctx, `SELECT 1`).Scan(&one); scanErr != nil {
							snapWG.Done()
							workerErrs <- fmt.Errorf("worker %d snapshot: %w", idx, scanErr)
							return
						}
						snapWG.Done()
						<-goAll

						if _, execErr := tx.ExecContext(ctx, `SELECT public.enqueue_document_text_sync($1)`, tc.docID); execErr != nil {
							workerErrs <- fmt.Errorf("worker %d enqueue: %w", idx, execErr)
							return
						}
						if commitErr := tx.Commit(); commitErr != nil {
							workerErrs <- fmt.Errorf("worker %d commit: %w", idx, commitErr)
							return
						}
					}(i)
				}
				snapWG.Wait()

				migErrCh := make(chan error, 1)
				go func() {
					_, upErr := provider.UpTo(ctx, issue2333MigrationVersion)
					migErrCh <- upErr
				}()

				waitForMigrationActivity(t, ctx, tempDB, "LOCK TABLE public.river_job IN SHARE ROW EXCLUSIVE MODE")

				// Release all 16 pre-snapshot workers right into Step 3, then commit
				// holderTx so Step 3 and all 16 workers race directly.
				close(goAll)
				time.Sleep(40 * time.Millisecond)
				if err := holderTx.Commit(); err != nil {
					t.Fatalf("commit holderTx: %v", err)
				}

				if err := <-migErrCh; err != nil {
					t.Fatalf("goose UpTo %d failed under 16 synchronized %s snapshots: %v", issue2333MigrationVersion, tc.name, err)
				}
				workersWG.Wait()
				close(workerErrs)
				for wErr := range workerErrs {
					t.Fatalf("synchronized %s worker failed across 01059 upgrade: %v", tc.name, wErr)
				}

				assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after 16 synchronized "+tc.name+" snapshots across upgrade")

				var pending int
				if err := tempDB.QueryRowContext(ctx, `
					SELECT count(*) FROM public.river_job
					WHERE kind = 'document_text.sync'
					  AND state = 'available'
					  AND attempted_at IS NULL
					  AND args->>'document_id' = $1
				`, tc.docID).Scan(&pending); err != nil {
					t.Fatalf("count %s rows: %v", tc.docID, err)
				}
				if pending != 1 {
					t.Fatalf("pending rows for %s = %d, want 1", tc.docID, pending)
				}
			})
		}
	})

	t.Run("messages_row_exclusive_lock_does_not_break_river_job_enqueues", func(t *testing.T) {
		tempDB, provider := createTempMigration01059DB(t, controlURL)

		if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
		}

		msgTx, err := tempDB.BeginTx(ctx, nil)
		if err != nil {
			t.Fatalf("begin msgTx: %v", err)
		}
		defer func() { _ = msgTx.Rollback() }()
		if _, err := msgTx.ExecContext(ctx, `LOCK TABLE public.messages IN ROW EXCLUSIVE MODE`); err != nil {
			t.Fatalf("lock messages: %v", err)
		}
		var xid int64
		if err := msgTx.QueryRowContext(ctx, `SELECT pg_current_xact_id()::text::bigint`).Scan(&xid); err != nil {
			t.Fatalf("assign xid on msgTx: %v", err)
		}

		migErrCh := make(chan error, 1)
		go func() {
			_, upErr := provider.UpTo(ctx, issue2333MigrationVersion)
			migErrCh <- upErr
		}()

		waitForMigrationActivity(t, ctx, tempDB, "CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_room_visible_created_idx")

		// While 01059 is paused waiting on messages' ROW EXCLUSIVE lock,
		// river_job is already atomically upgraded, so both 16-worker
		// REPEATABLE READ and 16-worker SERIALIZABLE bursts hit zero 23505/40001.
		runSynchronizedEnqueueBurst(t, ctx, tempDB, sql.LevelRepeatableRead, 16, "doc_msg_lock_rr")
		runSynchronizedEnqueueBurst(t, ctx, tempDB, sql.LevelSerializable, 16, "doc_msg_lock_ser")

		if err := msgTx.Commit(); err != nil {
			t.Fatalf("commit msgTx: %v", err)
		}
		if err := <-migErrCh; err != nil {
			t.Fatalf("goose UpTo %d failed after releasing messages lock: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after messages ROW EXCLUSIVE contention")
	})

	t.Run("preserves_concurrently_claimed_running_job_and_handles_concurrent_enqueues", func(t *testing.T) {
		tempDB, provider := createTempMigration01059DB(t, controlURL)

		if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
		}

		var keeperID, claimedID int64
		if err := tempDB.QueryRowContext(ctx, `
			INSERT INTO public.river_job (kind, queue, state, args, max_attempts, scheduled_at)
			VALUES ('document_text.sync', 'indexing', 'available', '{"document_id":"doc_run_race"}'::jsonb, 6, now() - interval '2 minutes')
			RETURNING id
		`).Scan(&keeperID); err != nil {
			t.Fatalf("insert keeper job: %v", err)
		}
		if err := tempDB.QueryRowContext(ctx, `
			INSERT INTO public.river_job (kind, queue, state, args, max_attempts, scheduled_at)
			VALUES ('document_text.sync', 'indexing', 'available', '{"document_id":"doc_run_race"}'::jsonb, 6, now() - interval '1 minute')
			RETURNING id
		`).Scan(&claimedID); err != nil {
			t.Fatalf("insert second job: %v", err)
		}

		riverTx, err := tempDB.BeginTx(ctx, nil)
		if err != nil {
			t.Fatalf("begin river claim tx: %v", err)
		}
		defer func() { _ = riverTx.Rollback() }()
		if _, err := riverTx.ExecContext(ctx, `
			UPDATE public.river_job
			SET state = 'running', attempt = 1, attempted_at = now()
			WHERE id = $1
		`, claimedID); err != nil {
			t.Fatalf("claim duplicate job as running: %v", err)
		}

		migErrCh := make(chan error, 1)
		go func() {
			_, upErr := provider.UpTo(ctx, issue2333MigrationVersion)
			migErrCh <- upErr
		}()

		waitForMigrationActivity(t, ctx, tempDB, "LOCK TABLE public.river_job IN SHARE ROW EXCLUSIVE MODE")

		var writersWG sync.WaitGroup
		writerErrs := make(chan error, 8)
		for range 8 {
			writersWG.Add(1)
			go func() {
				defer writersWG.Done()
				if _, execErr := tempDB.ExecContext(ctx, `SELECT public.enqueue_document_text_sync('doc_conc_upgrade')`); execErr != nil {
					writerErrs <- execErr
				}
			}()
		}

		if err := riverTx.Commit(); err != nil {
			t.Fatalf("commit river claim tx: %v", err)
		}

		if err := <-migErrCh; err != nil {
			t.Fatalf("goose UpTo %d failed with concurrent running claim + writers: %v", issue2333MigrationVersion, err)
		}
		writersWG.Wait()
		close(writerErrs)
		for wErr := range writerErrs {
			t.Fatalf("concurrent enqueue_document_text_sync during 01059 Up failed: %v", wErr)
		}

		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after concurrent claim + writers")

		var claimedState string
		if err := tempDB.QueryRowContext(ctx, `SELECT state::text FROM public.river_job WHERE id = $1`, claimedID).Scan(&claimedState); err != nil {
			t.Fatalf("claimed running job id=%d was unexpectedly deleted: %v", claimedID, err)
		}
		if claimedState != "running" {
			t.Fatalf("claimed job state = %q, want running", claimedState)
		}
		var keeperState string
		if err := tempDB.QueryRowContext(ctx, `SELECT state::text FROM public.river_job WHERE id = $1`, keeperID).Scan(&keeperState); err != nil {
			t.Fatalf("keeper job id=%d missing: %v", keeperID, err)
		}
		var concCount int
		if err := tempDB.QueryRowContext(ctx, `
			SELECT count(*) FROM public.river_job
			WHERE kind = 'document_text.sync'
			  AND state = 'available'
			  AND attempted_at IS NULL
			  AND args->>'document_id' = 'doc_conc_upgrade'
		`).Scan(&concCount); err != nil {
			t.Fatalf("count concurrent upgrade enqueues: %v", err)
		}
		if concCount != 1 {
			t.Fatalf("concurrent upgrade enqueue rows = %d, want 1", concCount)
		}
	})
}
