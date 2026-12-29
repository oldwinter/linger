package migrations_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

// TestPerfHydrationSyncAndPresentationIndexesMigration01059TransitionalOrdering
// verifies that 01059 drops any leftover river_job index CONCURRENTLY before
// installing the transitional enqueue_document_text_sync body and checks strict
// pg_index readiness rather than to_regclass presence.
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

	dropPos := strings.Index(upSQL, "DROP INDEX CONCURRENTLY IF EXISTS public.river_job_document_text_sync_pending_idx;")
	fnPos := strings.Index(upSQL, "CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync")
	lockPos := strings.Index(upSQL, "LOCK TABLE public.river_job IN SHARE ROW EXCLUSIVE MODE;")
	if dropPos < 0 || fnPos < 0 || lockPos < 0 {
		t.Fatalf("expected drop (%d), transitional function (%d), and Step 3 lock (%d) in 01059 up SQL", dropPos, fnPos, lockPos)
	}
	if !(dropPos < fnPos && fnPos < lockPos) {
		t.Fatalf("expected ordering DROP INDEX CONCURRENTLY (%d) < transitional function (%d) < SHARE ROW EXCLUSIVE (%d)", dropPos, fnPos, lockPos)
	}

	transitionalSQL := upSQL[fnPos:lockPos]
	if strings.Contains(transitionalSQL, "to_regclass('public.river_job_document_text_sync_pending_idx') IS NOT NULL") {
		t.Error("transitional enqueue_document_text_sync must not trust to_regclass presence over an INVALID index")
	}
	for _, required := range []string{
		"FROM pg_catalog.pg_index i",
		"AND i.indisvalid",
		"AND i.indisunique",
		"pg_catalog.current_setting('transaction_isolation') IN ('serializable', 'repeatable read')",
		"pg_catalog.pg_advisory_xact_lock(",
	} {
		if !strings.Contains(transitionalSQL, required) {
			t.Errorf("transitional enqueue_document_text_sync missing %q", required)
		}
	}
}

// TestPerfHydrationSyncAndPresentationIndexesMigration01059LiveInterleavingEdges
// verifies the two live PG17 upgrade interleaving edges:
//  1. 16 synchronized SERIALIZABLE transactions that already hold ROW EXCLUSIVE
//     on public.river_job (via either a prior unrelated INSERT or explicit
//     LOCK TABLE) before Step 3 queues SHARE ROW EXCLUSIVE commit 16/16 with
//     zero 40001/23505 errors and deduplicate to 1 pending row.
//  2. Sequential enqueue_document_text_sync calls executed while DROP INDEX
//     CONCURRENTLY waits behind an open reader over a leftover INVALID index
//     still deduplicate to 1 pending row (never leaving 2 claimable duplicates).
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

				// Start 01059 Up while all 16 SERIALIZABLE transactions already hold
				// ROW EXCLUSIVE on river_job; Step 2b installs the transitional
				// function and Step 3 queues on SHARE ROW EXCLUSIVE.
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
					t.Fatalf("%s pending rows for %s = %d, want 1", tc.name, tc.docID, pending)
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

		// Execute two sequential enqueues for the same document_id while
		// DROP INDEX CONCURRENTLY is blocked on reader1. Both must succeed
		// promptly (<150ms) and leave ONLY 1 pending row (never 2 duplicates).
		for call := 1; call <= 2; call++ {
			callCtx, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
			_, execErr := tempDB.ExecContext(callCtx, `SELECT public.enqueue_document_text_sync('doc_seq_invalid')`)
			cancel()
			if execErr != nil {
				t.Fatalf("sequential enqueue #%d blocked or failed during invalid-index concurrent drop: %v", call, execErr)
			}
		}

		var duringDropCount int
		if err := tempDB.QueryRowContext(ctx, `
			SELECT count(*) FROM public.river_job
			WHERE kind = 'document_text.sync'
			  AND state = 'available'
			  AND attempted_at IS NULL
			  AND args->>'document_id' = 'doc_seq_invalid'
		`).Scan(&duringDropCount); err != nil {
			t.Fatalf("count doc_seq_invalid during drop: %v", err)
		}
		if duringDropCount != 1 {
			t.Fatalf("sequential enqueues during invalid-index concurrent drop created %d rows, want 1", duringDropCount)
		}

		if err := reader1.Commit(); err != nil {
			t.Fatalf("commit reader1: %v", err)
		}
		if err := <-migErrCh; err != nil {
			t.Fatalf("goose UpTo %d failed after invalid-index concurrent drop: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after sequential enqueues during invalid-index drop")

		var afterUpCount int
		if err := tempDB.QueryRowContext(ctx, `
			SELECT count(*) FROM public.river_job
			WHERE kind = 'document_text.sync'
			  AND state = 'available'
			  AND attempted_at IS NULL
			  AND args->>'document_id' = 'doc_seq_invalid'
		`).Scan(&afterUpCount); err != nil {
			t.Fatalf("count doc_seq_invalid after up: %v", err)
		}
		if afterUpCount != 1 {
			t.Fatalf("post-upgrade rows for doc_seq_invalid = %d, want 1", afterUpCount)
		}
	})
}
