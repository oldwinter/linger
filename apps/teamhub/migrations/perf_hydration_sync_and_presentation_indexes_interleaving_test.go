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

func verifyEnqueueUnderEmptySearchPath(t *testing.T, ctx context.Context, db *sql.DB, docID string) {
	t.Helper()
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatalf("acquire conn for empty search_path check (%s): %v", docID, err)
	}
	defer func() { _ = conn.Close() }()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin empty search_path tx (%s): %v", docID, err)
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `SET LOCAL search_path = ''`); err != nil {
		t.Fatalf("SET LOCAL search_path = '' (%s): %v", docID, err)
	}
	if _, err := tx.ExecContext(ctx, `SELECT public.enqueue_document_text_sync($1)`, docID); err != nil {
		t.Fatalf("enqueue_document_text_sync(%s) failed under search_path='': %v", docID, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("commit empty search_path tx (%s): %v", docID, err)
	}
	if got := countPendingSyncRows(t, ctx, db, docID); got != 1 {
		t.Fatalf("pending rows for %s under search_path='' = %d, want 1", docID, got)
	}
}

// TestPerfHydrationSyncAndPresentationIndexesMigration01059AtomicStructure
// verifies the simplified first-principles 01059 layout: no unconditional
// top-level DROP INDEX CONCURRENTLY on river_job, no pg_locks/isolation bypass
// heuristic, conditional Step 2 guard before atomic Step 3 river_job upgrade,
// and Step 3 ahead of Step 4 large-table CONCURRENTLY indexes.
func TestPerfHydrationSyncAndPresentationIndexesMigration01059AtomicStructure(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile(issue2333MigrationFile)
	if err != nil {
		t.Fatalf("read %s: %v", issue2333MigrationFile, err)
	}
	upPart, downPart, ok := strings.Cut(string(raw), "-- +goose Down")
	if !ok {
		t.Fatalf("%s missing -- +goose Down section", issue2333MigrationFile)
	}
	upSQL := stripSQLComments(upPart)
	downSQL := stripSQLComments(downPart)

	for _, forbidden := range []string{
		"DROP INDEX CONCURRENTLY IF EXISTS public.river_job_document_text_sync_pending_idx",
		"FROM pg_catalog.pg_locks",
		"ShareRowExclusiveLock",
		"current_setting('transaction_isolation')",
		"LOCK TABLE public.river_job IN ROW EXCLUSIVE MODE",
	} {
		if strings.Contains(upSQL, forbidden) {
			t.Errorf("01059 up migration must not contain removed R2/R4 construct %q", forbidden)
		}
	}

	step2Marker := "pg_catalog.pg_advisory_xact_lock("
	step3LockMarker := "LOCK TABLE public.river_job IN SHARE ROW EXCLUSIVE MODE;"
	step3IdxMarker := "CREATE UNIQUE INDEX river_job_document_text_sync_pending_idx"
	step4Marker := "CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_room_visible_created_idx"

	step2Pos := strings.Index(upSQL, step2Marker)
	step3LockPos := strings.Index(upSQL, step3LockMarker)
	step3IdxPos := strings.Index(upSQL, step3IdxMarker)
	step4Pos := strings.Index(upSQL, step4Marker)
	if step2Pos < 0 || step3LockPos < 0 || step3IdxPos < 0 || step4Pos < 0 {
		t.Fatalf("missing expected structure markers: step2=%d step3Lock=%d step3Idx=%d step4=%d",
			step2Pos, step3LockPos, step3IdxPos, step4Pos)
	}
	if !(step2Pos < step3LockPos && step3LockPos < step3IdxPos && step3IdxPos < step4Pos) {
		t.Fatalf("expected ordering Step 2 (%d) < Step 3 SRX (%d) < Step 3 UNIQUE INDEX (%d) < Step 4 (%d)",
			step2Pos, step3LockPos, step3IdxPos, step4Pos)
	}

	step3ToStep4 := upSQL[step3IdxPos:step4Pos]
	if !strings.Contains(step3ToStep4, "CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync") {
		t.Error("Step 3 must install the final lock-free enqueue_document_text_sync atomically after CREATE UNIQUE INDEX")
	}
	if !strings.Contains(upSQL, "SET search_path = public, pg_temp") {
		t.Error("01059 up migration must pin search_path = public, pg_temp on enqueue_document_text_sync")
	}
	if !strings.Contains(downSQL, "SET search_path = public, pg_temp") {
		t.Error("01059 down migration must pin search_path = public, pg_temp on restored enqueue_document_text_sync")
	}
}

// TestPerfHydrationSyncAndPresentationIndexesMigration01059LiveAtomicInvariants
// exercises real PG17.12 invariants for the simplified atomic 01059 design:
//  1. Step 3 lock_timeout (55P03) clean rollback leaves zero invalid indexes,
//     sequential RC/RR/SERIALIZABLE calls leave exact 1 row, and 16 concurrent
//     SERIALIZABLE writers racing an aborted Step 3 never create >1 duplicate.
//  2. Step 4 statement_timeout (57014) + retry with Reader 1 open on river_job
//     never drops or invalidates river_job_document_text_sync_pending_idx (same
//     indexrelid OID, indisvalid=true, indisready=true throughout), completes
//     without stalling behind Reader 1, and keeps RC/RR/SERIALIZABLE callers
//     at exact 1 row with zero 40001/23505.
//  3. Externally-left INVALID river_job_document_text_sync_pending_idx is
//     atomically replaced with a valid canonical index and deduplicated.
//  4. Post-01059 steady-state 16 synchronized SERIALIZABLE + 16 REPEATABLE READ
//     writers commit 16/16 with zero 40001/23505 and exact 1 row.
//  5. Empty search_path succeeds for pre-Step-3 guard, post-Step-3 final,
//     and post-Down 01058 function definitions (zero 42P01).
//  6. messages ROW EXCLUSIVE lock during Step 4 does not block river_job
//     enqueues (<150ms), and Up -> Down -> Up cleanly cycles 8 -> 0 -> 8 valid
//     indexes.
func TestPerfHydrationSyncAndPresentationIndexesMigration01059LiveAtomicInvariants(t *testing.T) {
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set; skipping live PostgreSQL atomic invariants check")
	}

	ctx := context.Background()

	t.Run("step3_lock_timeout_rollback_prevents_duplicates_and_recovers", func(t *testing.T) {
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

		// Verify clean rollback: version still 1058, 0 invalid indexes, safe
		// Step 2 guard active (works under search_path = '' too).
		var idxExists bool
		if err := tempDB.QueryRowContext(ctx, `SELECT to_regclass('public.river_job_document_text_sync_pending_idx') IS NOT NULL`).Scan(&idxExists); err != nil {
			t.Fatalf("check river_job index after rollback: %v", err)
		}
		if idxExists {
			t.Fatal("expected no river_job_document_text_sync_pending_idx after Step 3 lock_timeout rollback")
		}
		verifyEnqueueUnderEmptySearchPath(t, ctx, tempDB, "doc_pre_step3_empty_sp")

		// Sequential RC, RR, and SERIALIZABLE calls each leave exact 1 pending row.
		for _, tc := range []struct {
			name  string
			iso   sql.IsolationLevel
			docID string
		}{
			{name: "read_committed", iso: sql.LevelReadCommitted, docID: "doc_timeout_rc"},
			{name: "repeatable_read", iso: sql.LevelRepeatableRead, docID: "doc_timeout_rr"},
			{name: "serializable", iso: sql.LevelSerializable, docID: "doc_timeout_ser"},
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
				t.Fatalf("after Step 3 lock_timeout, sequential %s calls left %d rows, want 1", tc.name, got)
			}
		}

		// 16 concurrent SERIALIZABLE writers racing after Step 3's rollback
		// must NEVER leave >1 silent duplicate pending row.
		const workers = 16
		var snapWG sync.WaitGroup
		snapWG.Add(workers)
		fire := make(chan struct{})
		var runWG sync.WaitGroup
		errCh := make(chan error, workers)
		for i := range workers {
			runWG.Add(1)
			go func(idx int) {
				defer runWG.Done()
				tx, beginErr := tempDB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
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
				<-fire
				if _, execErr := tx.ExecContext(ctx, `SELECT public.enqueue_document_text_sync('doc_timeout_ser_16')`); execErr != nil {
					errCh <- execErr
					return
				}
				if commitErr := tx.Commit(); commitErr != nil {
					errCh <- commitErr
					return
				}
			}(i)
		}
		snapWG.Wait()
		close(fire)
		runWG.Wait()
		close(errCh)
		for wErr := range errCh {
			var wPgErr *pgconn.PgError
			if !errors.As(wErr, &wPgErr) || wPgErr.Code != "40001" {
				t.Fatalf("concurrent SERIALIZABLE after Step 3 rollback hit non-40001 error: %v", wErr)
			}
		}
		if got := countPendingSyncRows(t, ctx, tempDB, "doc_timeout_ser_16"); got != 1 {
			t.Fatalf("16 concurrent SERIALIZABLE writers after aborted Step 3 left %d rows, want 1", got)
		}

		// Retrying 01059 Up without lock_timeout succeeds cleanly with 8 valid indexes.
		if _, err := provider.UpTo(ctx, issue2333MigrationVersion); err != nil {
			t.Fatalf("retry goose UpTo %d after lock_timeout failed: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after retry following Step 3 lock_timeout")
	})

	t.Run("step4_timeout_retry_keeps_valid_index_untouched_with_open_reader", func(t *testing.T) {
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

		// Record indexrelid OID + indisvalid + indisready before retry.
		var oidBefore uint32
		var validBefore, readyBefore bool
		if err := tempDB.QueryRowContext(ctx, `
			SELECT i.indexrelid::oid, i.indisvalid, i.indisready
			FROM pg_catalog.pg_index i
			WHERE i.indexrelid = pg_catalog.to_regclass('public.river_job_document_text_sync_pending_idx')
		`).Scan(&oidBefore, &validBefore, &readyBefore); err != nil {
			t.Fatalf("inspect river_job index before retry: %v", err)
		}
		if !validBefore || !readyBefore {
			t.Fatalf("before retry: indisvalid=%v indisready=%v, want true/true", validBefore, readyBefore)
		}

		// Hold Reader 1 open on public.river_job. Because Step 2 and Step 3 are
		// no-ops when the valid index already exists, retry MUST sail straight
		// past river_job into Step 4 (messages_room_visible_created_idx) without
		// dropping river_job_document_text_sync_pending_idx or stalling on
		// river_job. (CREATE INDEX CONCURRENTLY on messages waits for Reader 1's
		// database-wide snapshot xmin in Phase 2, giving us a live window while
		// retry is in-flight to assert index OID, indisvalid/indisready, and
		// live RC/RR/SERIALIZABLE bursts!)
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

		// Reaching Step 4's messages index proves Steps 1-3 did NOT stall on
		// river_job behind Reader 1.
		waitForMigrationActivity(t, ctx, tempDB, "messages_room_visible_created_idx")

		// While retry is in-flight and Reader 1 is still open, index OID must
		// be identical and indisvalid/indisready must remain true.
		var oidDuring uint32
		var validDuring, readyDuring bool
		if err := tempDB.QueryRowContext(ctx, `
			SELECT i.indexrelid::oid, i.indisvalid, i.indisready
			FROM pg_catalog.pg_index i
			WHERE i.indexrelid = pg_catalog.to_regclass('public.river_job_document_text_sync_pending_idx')
		`).Scan(&oidDuring, &validDuring, &readyDuring); err != nil {
			t.Fatalf("inspect river_job index during retry: %v", err)
		}
		if oidDuring != oidBefore || !validDuring || !readyDuring {
			t.Fatalf("retry unexpectedly modified river_job index in-flight: oid %d->%d valid=%v ready=%v",
				oidBefore, oidDuring, validDuring, readyDuring)
		}

		// While Reader 1 is still open and retry is in-flight, sequential RC
		// and synchronized 16-worker RR + SERIALIZABLE bursts all complete
		// cleanly with 0 40001/23505 and exact 1 row.
		for call := 1; call <= 2; call++ {
			callCtx, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
			_, execErr := tempDB.ExecContext(callCtx, `SELECT public.enqueue_document_text_sync('doc_retry_rc')`)
			cancel()
			if execErr != nil {
				t.Fatalf("sequential RC call #%d during retry failed: %v", call, execErr)
			}
		}
		if got := countPendingSyncRows(t, ctx, tempDB, "doc_retry_rc"); got != 1 {
			t.Fatalf("sequential RC calls during retry left %d rows, want 1", got)
		}
		runSynchronizedEnqueueBurst(t, ctx, tempDB, sql.LevelRepeatableRead, 16, "doc_retry_rr_16")
		runSynchronizedEnqueueBurst(t, ctx, tempDB, sql.LevelSerializable, 16, "doc_retry_ser_16")

		if err := reader1.Commit(); err != nil {
			t.Fatalf("commit reader1: %v", err)
		}
		if err := <-retryErrCh; err != nil {
			t.Fatalf("retry goose UpTo %d with open reader1 failed: %v", issue2333MigrationVersion, err)
		}

		var oidAfter uint32
		var validAfter, readyAfter bool
		if err := tempDB.QueryRowContext(ctx, `
			SELECT i.indexrelid::oid, i.indisvalid, i.indisready
			FROM pg_catalog.pg_index i
			WHERE i.indexrelid = pg_catalog.to_regclass('public.river_job_document_text_sync_pending_idx')
		`).Scan(&oidAfter, &validAfter, &readyAfter); err != nil {
			t.Fatalf("inspect river_job index after retry: %v", err)
		}
		if oidAfter != oidBefore || !validAfter || !readyAfter {
			t.Fatalf("retry unexpectedly modified river_job index after completion: oid %d->%d valid=%v ready=%v",
				oidBefore, oidAfter, validAfter, readyAfter)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after Step 4 timeout retry")
	})

	t.Run("valid_index_with_legacy_unpinned_function_upgrades_search_path_without_dropping_index", func(t *testing.T) {
		tempDB, provider := createTempMigration01059DB(t, controlURL)

		if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
		}

		// Pre-create the canonical valid river_job index alongside a legacy
		// unique_violation function body whose proconfig is NULL yet contains
		// a misleading comment mentioning "SET search_path".
		if _, err := tempDB.ExecContext(ctx, `
			CREATE UNIQUE INDEX river_job_document_text_sync_pending_idx
			    ON public.river_job ((args ->> 'document_id'))
			    WHERE kind = 'document_text.sync'::text
			      AND state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)
			      AND attempted_at IS NULL;
			CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync(target_document_id text) RETURNS void
			    LANGUAGE plpgsql
			    AS $$
			DECLARE
			    v_constraint text;
			BEGIN
			    -- Caller may SET search_path before enqueue.
			    BEGIN
			        INSERT INTO river_job(kind, queue, args, max_attempts)
			        VALUES ('document_text.sync', 'indexing', jsonb_build_object('document_id', target_document_id), 6);
			        PERFORM notify_river_queue('indexing');
			    EXCEPTION WHEN unique_violation THEN
			        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
			        IF v_constraint <> 'river_job_document_text_sync_pending_idx' THEN
			            RAISE;
			        END IF;
			    END;
			END $$;
		`); err != nil {
			t.Fatalf("seed valid index + legacy unpinned function: %v", err)
		}

		var proconfigNullBefore bool
		if err := tempDB.QueryRowContext(ctx, `
			SELECT p.proconfig IS NULL
			FROM pg_catalog.pg_proc p
			WHERE p.oid = 'public.enqueue_document_text_sync(text)'::regprocedure
		`).Scan(&proconfigNullBefore); err != nil {
			t.Fatalf("check legacy proconfig before UpTo 1059: %v", err)
		}
		if !proconfigNullBefore {
			t.Fatal("precondition failed: expected legacy function proconfig IS NULL")
		}

		var oidBefore uint32
		if err := tempDB.QueryRowContext(ctx, `
			SELECT i.indexrelid::oid
			FROM pg_catalog.pg_index i
			WHERE i.indexrelid = pg_catalog.to_regclass('public.river_job_document_text_sync_pending_idx')
		`).Scan(&oidBefore); err != nil {
			t.Fatalf("read index OID before UpTo 1059: %v", err)
		}

		if _, err := provider.UpTo(ctx, issue2333MigrationVersion); err != nil {
			t.Fatalf("goose UpTo %d with valid index + legacy unpinned function failed: %v", issue2333MigrationVersion, err)
		}

		var oidAfter uint32
		if err := tempDB.QueryRowContext(ctx, `
			SELECT i.indexrelid::oid
			FROM pg_catalog.pg_index i
			WHERE i.indexrelid = pg_catalog.to_regclass('public.river_job_document_text_sync_pending_idx')
		`).Scan(&oidAfter); err != nil {
			t.Fatalf("read index OID after UpTo 1059: %v", err)
		}
		if oidAfter != oidBefore {
			t.Fatalf("UpTo 1059 unexpectedly replaced valid river_job index: oid %d -> %d", oidBefore, oidAfter)
		}

		var hasPinnedSearchPath bool
		if err := tempDB.QueryRowContext(ctx, `
			SELECT p.proconfig IS NOT NULL
			   AND 'search_path=public, pg_temp' = ANY (p.proconfig)
			FROM pg_catalog.pg_proc p
			WHERE p.oid = 'public.enqueue_document_text_sync(text)'::regprocedure
		`).Scan(&hasPinnedSearchPath); err != nil {
			t.Fatalf("read upgraded function proconfig: %v", err)
		}
		if !hasPinnedSearchPath {
			t.Fatal("expected upgraded enqueue_document_text_sync pg_proc.proconfig to contain search_path=public, pg_temp")
		}
		verifyEnqueueUnderEmptySearchPath(t, ctx, tempDB, "doc_legacy_unpinned_upgraded")
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after upgrading legacy unpinned function")
	})

	t.Run("externally_left_invalid_index_replaced_atomically", func(t *testing.T) {
		tempDB, provider := createTempMigration01059DB(t, controlURL)

		if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
		}

		if _, err := tempDB.ExecContext(ctx, `
			INSERT INTO public.river_job (kind, queue, state, args, max_attempts)
			VALUES
				('document_text.sync', 'indexing', 'available', '{"document_id":"doc_ext_inv"}'::jsonb, 6),
				('document_text.sync', 'indexing', 'available', '{"document_id":"doc_ext_inv"}'::jsonb, 6);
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

		if _, err := provider.UpTo(ctx, issue2333MigrationVersion); err != nil {
			t.Fatalf("goose UpTo %d over externally-left invalid index failed: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after atomic invalid index replacement")
		if got := countPendingSyncRows(t, ctx, tempDB, "doc_ext_inv"); got != 1 {
			t.Fatalf("deduped rows for doc_ext_inv = %d, want 1", got)
		}
	})

	t.Run("steady_state_bursts_empty_search_path_and_messages_lock_up_down_up", func(t *testing.T) {
		tempDB, provider := createTempMigration01059DB(t, controlURL)

		if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
		}

		// Hold ROW EXCLUSIVE on messages across Step 4 and prove river_job
		// enqueues complete in <150ms during Step 4.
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

		callCtx, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
		_, execErr := tempDB.ExecContext(callCtx, `SELECT public.enqueue_document_text_sync('doc_during_msg_lock')`)
		cancel()
		if execErr != nil {
			t.Fatalf("enqueue_document_text_sync blocked during messages lock: %v", execErr)
		}
		if err := msgTx.Commit(); err != nil {
			t.Fatalf("commit msgTx: %v", err)
		}
		if err := <-migErrCh; err != nil {
			t.Fatalf("goose UpTo %d after messages lock failed: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after initial UpTo 1059")

		// Steady-state 16 synchronized SERIALIZABLE + 16 REPEATABLE READ bursts.
		runSynchronizedEnqueueBurst(t, ctx, tempDB, sql.LevelSerializable, 16, "doc_steady_ser_16")
		runSynchronizedEnqueueBurst(t, ctx, tempDB, sql.LevelRepeatableRead, 16, "doc_steady_rr_16")

		// SET search_path = '' on post-Step-3 final function.
		verifyEnqueueUnderEmptySearchPath(t, ctx, tempDB, "doc_post_step3_empty_sp")

		// DownTo(1058) removes all 8 indexes cleanly and restored 01058
		// function also succeeds under SET search_path = ''.
		if _, err := provider.DownTo(ctx, issue2333BaseVersion); err != nil {
			t.Fatalf("goose DownTo %d: %v", issue2333BaseVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, false, "after DownTo 1058")
		verifyEnqueueUnderEmptySearchPath(t, ctx, tempDB, "doc_post_down_empty_sp")

		// Re-apply UpTo(1059) restores all 8 valid indexes cleanly.
		if _, err := provider.UpTo(ctx, issue2333MigrationVersion); err != nil {
			t.Fatalf("re-apply goose UpTo %d: %v", issue2333MigrationVersion, err)
		}
		assertIssue2333IndexCatalogState(t, ctx, tempDB, true, "after re-apply UpTo 1059")
	})
}
