package migrations_test

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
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

// TestPerfHydrationSyncAndPresentationIndexesMigration01059UpAndDown verifies
// non-transactional Goose directives, self-healing invalid-index guards,
// EvalPlanQual-safe deduplication, and static DDL symmetry of migration 01059.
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

	for _, qualified := range issue2333AddedIndexes {
		_, name, _ := strings.Cut(qualified, ".")
		hasCreate := strings.Contains(upSQL, "CREATE INDEX CONCURRENTLY IF NOT EXISTS "+name) ||
			strings.Contains(upSQL, "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "+name)
		if !hasCreate {
			t.Errorf("01059 up migration missing CREATE [UNIQUE] INDEX CONCURRENTLY for %s", qualified)
		}
		if !strings.Contains(downSQL, "DROP INDEX CONCURRENTLY IF EXISTS "+qualified) {
			t.Errorf("01059 down migration missing DROP INDEX CONCURRENTLY for %s", qualified)
		}
	}

	for _, required := range []string{
		"pg_advisory_xact_lock",
		"AND job.state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)",
		"AND job.attempted_at IS NULL",
		"AND NOT i.indisvalid",
		"AND i.indisvalid",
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
	t.Cleanup(func() { _ = tempDB.Close() })

	provider, err := goose.NewProvider(goose.DialectPostgres, tempDB, os.DirFS("."))
	if err != nil {
		t.Fatalf("goose.NewProvider: %v", err)
	}
	return tempDB, provider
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

// TestPerfHydrationSyncAndPresentationIndexesMigration01059LivePostgresUpDownUp
// exercises real PostgreSQL Up -> DownTo(1058) -> Up idempotency, invalid-index
// self-healing on retry, preservation of concurrently claimed running jobs, and
// concurrent enqueue_document_text_sync writers during 01059 Up.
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

		// Seed duplicate unattempted pending document_text.sync jobs plus an
		// already-attempted scheduled row for the same document_id to prove Up
		// deduplicates unattempted rows cleanly without touching attempted rows.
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

		// Deliberately trigger a failed CONCURRENTLY unique index build over
		// duplicate pending rows so PostgreSQL leaves an INVALID index behind.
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

		// Running 01059 MUST drop the invalid remnant, rebuild validly, and
		// leave enqueue_document_text_sync working with zero 42P10 errors.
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

		// Simulate River claiming the duplicate job (rn=2) and transitioning it
		// to 'running' while holding its row lock across the start of 01059's
		// dedup DELETE.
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

		// Wait until 01059's DELETE is actively blocked on riverTx's row lock,
		// then commit riverTx so EvalPlanQual evaluates the updated 'running' row.
		waitDeadline := time.Now().Add(10 * time.Second)
		blockedObserved := false
		for time.Now().Before(waitDeadline) {
			var waiting int
			if qErr := tempDB.QueryRowContext(ctx, `
				SELECT count(*)
				FROM pg_stat_activity
				WHERE datname = current_database()
				  AND wait_event_type = 'Lock'
				  AND query LIKE '%DELETE FROM public.river_job%'
			`).Scan(&waiting); qErr == nil && waiting > 0 {
				blockedObserved = true
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		if !blockedObserved {
			t.Fatal("expected 01059 dedup DELETE to wait on claimed job's row lock")
		}

		// Also fire concurrent enqueue_document_text_sync writers while 01059
		// progresses through index creation.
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

		// Verify the claimed 'running' job survived intact alongside the keeper.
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
