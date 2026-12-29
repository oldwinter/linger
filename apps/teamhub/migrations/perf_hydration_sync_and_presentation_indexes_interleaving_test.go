package migrations_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"maps"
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

func openTimeoutGooseProvider(
	t *testing.T,
	controlURL string,
	tempDB *sql.DB,
	runtimeParams map[string]string,
) *goose.Provider {
	t.Helper()
	var dbName string
	if err := tempDB.QueryRowContext(context.Background(), `SELECT current_database()`).Scan(&dbName); err != nil {
		t.Fatalf("read current_database: %v", err)
	}
	cfg, err := pgx.ParseConfig(controlURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	cfg.Database = dbName
	if cfg.RuntimeParams == nil {
		cfg.RuntimeParams = make(map[string]string, len(runtimeParams))
	}
	maps.Copy(cfg.RuntimeParams, runtimeParams)
	db := stdlib.OpenDB(*cfg)
	t.Cleanup(func() { _ = db.Close() })

	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS("."))
	if err != nil {
		t.Fatalf("goose.NewProvider (timeout): %v", err)
	}
	return provider
}

func countPendingSyncRows(t *testing.T, ctx context.Context, db *sql.DB, docID string) int {
	t.Helper()
	var count int
	if err := db.QueryRowContext(ctx, `
		SELECT count(*) FROM public.river_job
		WHERE kind = 'document_text.sync'
		  AND state = 'available'
		  AND attempted_at IS NULL
		  AND args->>'document_id' = $1
	`, docID).Scan(&count); err != nil {
		t.Fatalf("count pending rows for %s: %v", docID, err)
	}
	return count
}

// TestPerfHydrationSyncAndPresentationIndexesMigration01059TransitionalOrdering
// verifies that 01059 installs the safe pre-drop guard before dropping any
// leftover river_job index CONCURRENTLY, then installs the pg_locks- and
// pg_index-guarded transitional enqueue_document_text_sync immediately before
// Step 3's atomic SHARE ROW EXCLUSIVE block.
func TestPerfHydrationSyncAndPresentationIndexesMigration01059TransitionalOrdering(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile(issue2333MigrationFile)
	if err != nil {
		t.Fatalf("read %s: %v", issue2333MigrationFile, err)
	}
	upPart, _, ok := strings.Cut(string(raw), "-- +goose Down")
	if !ok {
		t.Fatalf("%s missing -- +goose Down section", issue2333MigrationFile)
	}
	upSQL := stripSQLComments(upPart)

	fnMarker := "CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync"
	preDropFnPos := strings.Index(upSQL, fnMarker)
	dropPos := strings.Index(upSQL, "DROP INDEX CONCURRENTLY IF EXISTS public.river_job_document_text_sync_pending_idx;")
	transRel := strings.Index(upSQL[dropPos:], fnMarker)
	lockPos := strings.Index(upSQL, "LOCK TABLE public.river_job IN SHARE ROW EXCLUSIVE MODE;")
	if preDropFnPos < 0 || dropPos < 0 || transRel < 0 || lockPos < 0 {
		t.Fatalf("missing expected markers in 01059 up SQL: preDrop=%d drop=%d transRel=%d lock=%d", preDropFnPos, dropPos, transRel, lockPos)
	}
	transFnPos := dropPos + transRel
	if !(preDropFnPos < dropPos && dropPos < transFnPos && transFnPos < lockPos) {
		t.Fatalf("expected ordering pre-drop guard (%d) < DROP INDEX CONCURRENTLY (%d) < transitional (%d) < SHARE ROW EXCLUSIVE (%d)",
			preDropFnPos, dropPos, transFnPos, lockPos)
	}

	preDropSQL := upSQL[preDropFnPos:dropPos]
	for _, required := range []string{
		"pg_catalog.pg_advisory_xact_lock(",
		"WHERE NOT EXISTS",
		"EXCEPTION WHEN unique_violation THEN",
	} {
		if !strings.Contains(preDropSQL, required) {
			t.Errorf("pre-drop enqueue_document_text_sync missing %q", required)
		}
	}
	if strings.Contains(preDropSQL, "ShareRowExclusiveLock") {
		t.Error("pre-drop enqueue_document_text_sync must not bypass WHERE NOT EXISTS")
	}

	transitionalSQL := upSQL[transFnPos:lockPos]
	if strings.Contains(transitionalSQL, "to_regclass('public.river_job_document_text_sync_pending_idx') IS NOT NULL") {
		t.Error("transitional enqueue_document_text_sync must not trust to_regclass presence over an INVALID index")
	}
	for _, required := range []string{
		"FROM pg_catalog.pg_index i",
		"AND i.indisvalid",
		"AND i.indisunique",
		"FROM pg_catalog.pg_locks l",
		"l.mode = 'ShareRowExclusiveLock'",
		"pg_catalog.pg_get_functiondef('public.enqueue_document_text_sync(text)'::regprocedure)",
		"pg_catalog.current_setting('transaction_isolation') IN ('serializable', 'repeatable read')",
		"pg_catalog.pg_advisory_xact_lock(",
	} {
		if !strings.Contains(transitionalSQL, required) {
			t.Errorf("transitional enqueue_document_text_sync missing %q", required)
		}
	}
}

// TestPerfHydrationSyncAndPresentationIndexesMigration01059LiveInterleavingEdges
// verifies live PG17 upgrade interleaving and retry-after-timeout edges:
//  1. 16 synchronized SERIALIZABLE transactions holding ROW EXCLUSIVE on
//     public.river_job before Step 3 queues commit 16/16 with zero 40001/23505
//     errors and deduplicate to 1 pending row.
//  2. Sequential enqueue_document_text_sync calls during a stalled DROP INDEX
//     CONCURRENTLY over a leftover INVALID index leave only 1 pending row.
//  3. Step 3 aborting on lock_timeout leaves sequential SERIALIZABLE and
//     REPEATABLE READ calls deduplicating to 1 pending row (never 2).
//  4. Step 4 timing out after Step 3 followed by a retry stalled on DROP INDEX
//     CONCURRENTLY behind an open reader leaves sequential READ COMMITTED
//     calls deduplicating to 1 pending row (never 2).
func TestPerfHydrationSyncAndPresentationIndexesMigration01059LiveInterleavingEdges(t *testing.T) {
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set; skipping live PostgreSQL interleaving check")
	}

	ctx := context.Background()

	t.Run("reentrant_serializable_row_exclusive_writers", func(t *testing.T) {
		for _, tc := range []struct {
			name        string
			docID       string
			acquireLock func(ctx context.Context, tx *sql.Tx, idx int) error
		}{
			{
				name:  "prior_unrelated_insert",
				docID: "doc_reentrant_ser_insert",
				acquireLock: func(ctx context.Context, tx *sql.Tx, idx int) error {
					_, err := tx.ExecContext(ctx, `
						INSERT INTO public.river_job (kind, queue, args, max_attempts)
						VALUES ('other.unrelated', 'default', jsonb_build_object('worker', $1::int), 1)
					`, idx)
					return err
				},
			},
			{
				name:  "explicit_row_exclusive_lock",
				docID: "doc_reentrant_ser_lock",
				acquireLock: func(ctx context.Context, tx *sql.Tx, _ int) error {
					if _, err := tx.ExecContext(ctx, `LOCK TABLE public.river_job IN ROW EXCLUSIVE MODE`); err != nil {
						return err
					}
					var one int
					return tx.QueryRowContext(ctx, `SELECT 1`).Scan(&one)
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				tempDB, provider := createTempMigration01059DB(t, controlURL)

				if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
					t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
				}

				const workers = 16
				var readyWG sync.WaitGroup
				readyWG.Add(workers)
				fire := make(chan struct{})
				errCh := make(chan error, workers)
				var runWG sync.WaitGroup

				for i := range workers {
					runWG.Add(1)
					go func(idx int) {
						defer runWG.Done()
						tx, beginErr := tempDB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
						if beginErr != nil {
							readyWG.Done()
							errCh <- fmt.Errorf("worker %d begin: %w", idx, beginErr)
							return
						}
						defer func() { _ = tx.Rollback() }()

						if lockErr := tc.acquireLock(ctx, tx, idx); lockErr != nil {
							readyWG.Done()
							errCh <- fmt.Errorf("worker %d acquire ROW EXCLUSIVE: %w", idx, lockErr)
							return
						}
						readyWG.Done()
						<-fire

						if _, execErr := tx.ExecContext(ctx, `SELECT public.enqueue_document_text_sync($1)`, tc.docID); execErr != nil {
							errCh <- fmt.Errorf("worker %d enqueue: %w", idx, execErr)
							return
						}
						if commitErr := tx.Commit(); commitErr != nil {
							errCh <- fmt.Errorf("worker %d commit: %w", idx, commitErr)
							return
						}
					}(i)
				}
				readyWG.Wait()

				migErrCh := make(chan error, 1)
				go func() {
					_, upErr := provider.UpTo(ctx, issue2333MigrationVersion)
					migErrCh <- upErr
				}()

				waitForMigrationActivity(t, ctx, tempDB, "LOCK TABLE public.river_job IN SHARE ROW EXCLUSIVE MODE")

				close(fire)
				runWG.Wait()
				close(errCh)

				for wErr := range errCh {
					var pgErr *pgconn.PgError
					if errors.As(wErr, &pgErr) {
						t.Fatalf("%s reentrant SERIALIZABLE worker failed with SQLSTATE %s: %v", tc.name, pgErr.Code, wErr)
					}
					t.Fatalf("%s reentrant SERIALIZABLE worker failed: %v", tc.name, wErr)
				}

				if err := <-migErrCh; err != nil {
					t.Fatalf("%s goose UpTo %d failed: %v", tc.name, issue2333MigrationVersion, err)
				}
				assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after "+tc.name+" reentrant SERIALIZABLE upgrade")

				if got := countPendingSyncRows(t, ctx, tempDB, tc.docID); got != 1 {
					t.Fatalf("%s pending rows for %s = %d, want 1", tc.name, tc.docID, got)
				}
			})
		}
	})

	t.Run("invalid_index_concurrent_drop_dedups_sequential_enqueues", func(t *testing.T) {
		tempDB, provider := createTempMigration01059DB(t, controlURL)

		if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
		}

		if _, err := tempDB.ExecContext(ctx, `
			INSERT INTO public.river_job (kind, queue, state, args, max_attempts)
			VALUES
				('document_text.sync', 'indexing', 'available', '{"document_id":"doc_inv_seq_seed"}'::jsonb, 6),
				('document_text.sync', 'indexing', 'available', '{"document_id":"doc_inv_seq_seed"}'::jsonb, 6);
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

		for call := 1; call <= 2; call++ {
			callCtx, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
			_, execErr := tempDB.ExecContext(callCtx, `SELECT public.enqueue_document_text_sync('doc_seq_invalid')`)
			cancel()
			if execErr != nil {
				t.Fatalf("sequential enqueue #%d failed during invalid-index concurrent drop: %v", call, execErr)
			}
		}

		if got := countPendingSyncRows(t, ctx, tempDB, "doc_seq_invalid"); got != 1 {
			t.Fatalf("sequential enqueues during invalid-index concurrent drop created %d rows, want 1", got)
		}

		if err := reader1.Commit(); err != nil {
			t.Fatalf("commit reader1: %v", err)
		}
		if err := <-migErrCh; err != nil {
			t.Fatalf("goose UpTo %d failed after invalid-index concurrent drop: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after sequential enqueues during invalid-index drop")

		if got := countPendingSyncRows(t, ctx, tempDB, "doc_seq_invalid"); got != 1 {
			t.Fatalf("post-upgrade rows for doc_seq_invalid = %d, want 1", got)
		}
	})

	t.Run("step3_lock_timeout_preserves_sequential_serializable_and_rr_dedup", func(t *testing.T) {
		tempDB, provider := createTempMigration01059DB(t, controlURL)

		if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
		}

		blockerTx, err := tempDB.BeginTx(ctx, nil)
		if err != nil {
			t.Fatalf("begin blockerTx: %v", err)
		}
		defer func() { _ = blockerTx.Rollback() }()
		if _, err := blockerTx.ExecContext(ctx, `LOCK TABLE public.river_job IN ROW EXCLUSIVE MODE`); err != nil {
			t.Fatalf("lock river_job: %v", err)
		}

		// Force Step 3 to abort on lock_timeout (55P03) right after Step 2b
		// installs the transitional function.
		timeoutProvider := openTimeoutGooseProvider(t, controlURL, tempDB, map[string]string{
			"lock_timeout": "50ms",
		})
		_, upErr := timeoutProvider.UpTo(ctx, issue2333MigrationVersion)
		if upErr == nil {
			t.Fatal("expected Step 3 to fail on lock_timeout, got nil")
		}
		var pgErr *pgconn.PgError
		if !errors.As(upErr, &pgErr) || pgErr.Code != "55P03" {
			t.Fatalf("expected SQLSTATE 55P03 lock_timeout on Step 3, got: %v", upErr)
		}
		if err := blockerTx.Commit(); err != nil {
			t.Fatalf("commit blockerTx: %v", err)
		}

		// Verify precondition: transitional function is active and unique index does not exist.
		var fnDef string
		if err := tempDB.QueryRowContext(ctx, `SELECT pg_get_functiondef('public.enqueue_document_text_sync(text)'::regprocedure)`).Scan(&fnDef); err != nil {
			t.Fatalf("read function def after lock_timeout: %v", err)
		}
		if !strings.Contains(fnDef, "ShareRowExclusiveLock") {
			t.Fatalf("expected Step 2b transitional function after Step 3 lock_timeout, got:\n%s", fnDef)
		}
		var idxExists bool
		if err := tempDB.QueryRowContext(ctx, `SELECT to_regclass('public.river_job_document_text_sync_pending_idx') IS NOT NULL`).Scan(&idxExists); err != nil {
			t.Fatalf("check index existence: %v", err)
		}
		if idxExists {
			t.Fatal("expected river_job_document_text_sync_pending_idx absent after Step 3 lock_timeout")
		}

		// Sequential SERIALIZABLE and REPEATABLE READ calls MUST deduplicate
		// cleanly to 1 pending job (never 2 claimable jobs).
		for _, tc := range []struct {
			name  string
			iso   sql.IsolationLevel
			docID string
		}{
			{name: "serializable", iso: sql.LevelSerializable, docID: "doc_lock_timeout_ser"},
			{name: "repeatable_read", iso: sql.LevelRepeatableRead, docID: "doc_lock_timeout_rr"},
		} {
			for call := 1; call <= 2; call++ {
				tx, beginErr := tempDB.BeginTx(ctx, &sql.TxOptions{Isolation: tc.iso})
				if beginErr != nil {
					t.Fatalf("%s call #%d begin: %v", tc.name, call, beginErr)
				}
				if _, execErr := tx.ExecContext(ctx, `SELECT public.enqueue_document_text_sync($1)`, tc.docID); execErr != nil {
					_ = tx.Rollback()
					t.Fatalf("%s call #%d enqueue: %v", tc.name, call, execErr)
				}
				if commitErr := tx.Commit(); commitErr != nil {
					t.Fatalf("%s call #%d commit: %v", tc.name, call, commitErr)
				}
			}
			if got := countPendingSyncRows(t, ctx, tempDB, tc.docID); got != 1 {
				t.Fatalf("after Step 3 lock_timeout, two sequential %s calls left %d rows, want 1", tc.name, got)
			}
		}

		// Retrying 01059 Up without lock_timeout must complete cleanly.
		if _, err := provider.UpTo(ctx, issue2333MigrationVersion); err != nil {
			t.Fatalf("retry goose UpTo %d after lock_timeout failed: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after retry following Step 3 lock_timeout")
	})

	t.Run("step4_timeout_retry_stalled_drop_dedups_sequential_read_committed", func(t *testing.T) {
		tempDB, provider := createTempMigration01059DB(t, controlURL)

		if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
		}

		// Hold ROW EXCLUSIVE + active XID on messages so Step 3 succeeds (valid
		// unique index + final lock-free function committed) and Step 4 times
		// out (57014) on messages_room_visible_created_idx before Goose records 1059.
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

		timeoutProvider := openTimeoutGooseProvider(t, controlURL, tempDB, map[string]string{
			"statement_timeout": "250ms",
		})
		_, upErr := timeoutProvider.UpTo(ctx, issue2333MigrationVersion)
		if upErr == nil {
			t.Fatal("expected Step 4 to time out on messages lock, got nil")
		}
		var pgErr *pgconn.PgError
		if !errors.As(upErr, &pgErr) || pgErr.Code != "57014" {
			t.Fatalf("expected SQLSTATE 57014 statement_timeout on Step 4, got: %v", upErr)
		}
		if err := msgTx.Commit(); err != nil {
			t.Fatalf("commit msgTx: %v", err)
		}

		// Verify precondition: Step 3 left the final lock-free function AND
		// valid unique index active, while 01059 is not yet recorded by Goose.
		var fnDef string
		if err := tempDB.QueryRowContext(ctx, `SELECT pg_get_functiondef('public.enqueue_document_text_sync(text)'::regprocedure)`).Scan(&fnDef); err != nil {
			t.Fatalf("read function def after Step 4 timeout: %v", err)
		}
		if strings.Contains(fnDef, "WHERE NOT EXISTS") {
			t.Fatalf("expected Step 3 final lock-free function before retry, got:\n%s", fnDef)
		}
		var validBeforeRetry bool
		if err := tempDB.QueryRowContext(ctx, `
			SELECT COALESCE((SELECT i.indisvalid FROM pg_index i WHERE i.indexrelid = to_regclass('public.river_job_document_text_sync_pending_idx')), false)
		`).Scan(&validBeforeRetry); err != nil {
			t.Fatalf("check unique index before retry: %v", err)
		}
		if !validBeforeRetry {
			t.Fatal("expected valid river_job_document_text_sync_pending_idx before retry")
		}

		// Hold Reader 1 open on public.river_job so Retry's DROP INDEX
		// CONCURRENTLY stalls after marking the index unready.
		reader1, err := tempDB.BeginTx(ctx, nil)
		if err != nil {
			t.Fatalf("begin reader1: %v", err)
		}
		defer func() { _ = reader1.Rollback() }()
		var initialCount int
		if err := reader1.QueryRowContext(ctx, `SELECT count(*) FROM public.river_job`).Scan(&initialCount); err != nil {
			t.Fatalf("reader1 count: %v", err)
		}

		retryErrCh := make(chan error, 1)
		go func() {
			_, retryErr := provider.UpTo(ctx, issue2333MigrationVersion)
			retryErrCh <- retryErr
		}()

		waitForMigrationActivity(t, ctx, tempDB, "DROP INDEX CONCURRENTLY IF EXISTS public.river_job_document_text_sync_pending_idx")

		// Two sequential READ COMMITTED calls while Retry's DROP INDEX
		// CONCURRENTLY is stalled behind Reader 1 MUST both complete promptly
		// (<150ms) and leave ONLY 1 pending job (never 2 claimable duplicates).
		for call := 1; call <= 2; call++ {
			callCtx, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
			_, execErr := tempDB.ExecContext(callCtx, `SELECT public.enqueue_document_text_sync('doc_retry_drop_rc')`)
			cancel()
			if execErr != nil {
				t.Fatalf("sequential READ COMMITTED call #%d failed during stalled retry drop: %v", call, execErr)
			}
		}

		if got := countPendingSyncRows(t, ctx, tempDB, "doc_retry_drop_rc"); got != 1 {
			t.Fatalf("sequential READ COMMITTED calls during stalled retry drop left %d rows, want 1", got)
		}

		if err := reader1.Commit(); err != nil {
			t.Fatalf("commit reader1: %v", err)
		}
		if err := <-retryErrCh; err != nil {
			t.Fatalf("retry goose UpTo %d after Step 4 timeout failed: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after retry following Step 4 timeout")

		if got := countPendingSyncRows(t, ctx, tempDB, "doc_retry_drop_rc"); got != 1 {
			t.Fatalf("post-retry rows for doc_retry_drop_rc = %d, want 1", got)
		}
	})
}
