//go:build integration_migration_history

package integration_test

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	migrationfiles "github.com/simplexai-labs/linger/apps/teamhub/migrations"
)

func seedMessagesForReconcilerTest(t *testing.T, ctx context.Context, db *sql.DB, count int) {
	t.Helper()
	for _, stmt := range []string{
		`INSERT INTO accounts (id, email, password_hash) VALUES ('acc_mig_1', 'mig1@example.com', 'x')`,
		`INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES ('act_mig_1', 'ten_mig_1', 'human', 'Mig Alice', 'acc_mig_1')`,
		`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ('room_mig_1', 'ten_mig_1', 'Mig Room', 'act_mig_1')`,
	} {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			t.Fatalf("seed setup (%s): %v", stmt, err)
		}
	}
	if _, err := db.ExecContext(ctx, `
INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
SELECT
  'msg_mig_' || lpad(g::text, 6, '0'),
  'ten_mig_1',
  'room_mig_1',
  'act_mig_1',
  'Concurrent migration test message #' || g || ' with KrakenDeploy payload and padding text for trigram GIN build',
  '[{"type":"text","content":"x"}]'::jsonb,
  'conversation',
  now() - ((10000 - g) || ' seconds')::interval
FROM generate_series(1, $1) g`, count); err != nil {
		t.Fatalf("seed messages: %v", err)
	}
}

// runConcurrentDDLWithInFlightWrites holds an open REPEATABLE READ transaction
// touching public.messages so PostgreSQL deterministically pauses the
// CONCURRENTLY DDL in-flight on virtualxid lock wait, executes and commits
// independent INSERT and UPDATE statements on public.messages while the DDL is
// actively paused in pg_stat_activity, then releases the holder transaction so
// the DDL finishes cleanly.
func runConcurrentDDLWithInFlightWrites(
	t *testing.T,
	ctx context.Context,
	db *sql.DB,
	phase string,
	expectedQuerySubstring string,
	runDDL func(context.Context) error,
) (inserts, updates int) {
	t.Helper()

	holderConn, err := db.Conn(ctx)
	if err != nil {
		t.Fatalf("%s: open holder conn: %v", phase, err)
	}
	defer func() {
		if closeErr := holderConn.Close(); closeErr != nil {
			t.Errorf("%s: close holder conn: %v", phase, closeErr)
		}
	}()

	ddlCtx, ddlCancel := context.WithCancel(ctx)
	ddlDone := make(chan struct{})
	ddlErrCh := make(chan error, 1)
	ddlStarted := false
	defer func() {
		ddlCancel()
		if !ddlStarted {
			return
		}
		select {
		case <-ddlDone:
		case <-time.After(15 * time.Second):
			t.Errorf("%s: timed out waiting for background DDL goroutine to exit during cleanup", phase)
		}
	}()

	holderTx, err := holderConn.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead})
	if err != nil {
		t.Fatalf("%s: begin holder tx: %v", phase, err)
	}
	holderReleased := false
	defer func() {
		if !holderReleased {
			if rbErr := holderTx.Rollback(); rbErr != nil && !errors.Is(rbErr, sql.ErrTxDone) && !errors.Is(rbErr, pgx.ErrTxClosed) {
				t.Errorf("%s: rollback holder tx: %v", phase, rbErr)
			}
		}
	}()

	var one int
	if err := holderTx.QueryRowContext(ctx, `SELECT 1 FROM public.messages LIMIT 1`).Scan(&one); err != nil {
		t.Fatalf("%s: holder snapshot read on public.messages: %v", phase, err)
	}

	ddlStarted = true
	go func() {
		defer close(ddlDone)
		ddlErrCh <- runDDL(ddlCtx)
	}()

	// Wait until pg_stat_activity confirms the CONCURRENTLY DDL is actively
	// in-flight and paused waiting on our holder's virtualxid.
	deadline := time.Now().Add(15 * time.Second)
	inFlight := false
	for time.Now().Before(deadline) {
		select {
		case ddlErr := <-ddlErrCh:
			t.Fatalf("%s: DDL finished before in-flight pause was observed (err=%v)", phase, ddlErr)
		default:
		}
		var waiting bool
		if err := db.QueryRowContext(ctx, `
			SELECT EXISTS (
				SELECT 1
				FROM pg_stat_activity
				WHERE datname = current_database()
				  AND pid <> pg_backend_pid()
				  AND state = 'active'
				  AND wait_event_type = 'Lock'
				  AND wait_event = 'virtualxid'
				  AND query ILIKE '%' || $1 || '%'
			)`, expectedQuerySubstring).Scan(&waiting); err != nil {
			t.Fatalf("%s: inspect pg_stat_activity: %v", phase, err)
		}
		if waiting {
			inFlight = true
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !inFlight {
		t.Fatalf("%s: timed out waiting for %q to pause in-flight on virtualxid", phase, expectedQuerySubstring)
	}

	// Execute and commit independent INSERT and UPDATE writes on public.messages
	// while the CONCURRENTLY DDL is provably paused mid-flight.
	writeCtx, cancelWrite := context.WithTimeout(ctx, 5*time.Second)
	defer cancelWrite()
	for i := 1; i <= 2; i++ {
		msgID := fmt.Sprintf("msg_inflight_%s_%d", phase, i)
		if _, err := db.ExecContext(writeCtx, `
			INSERT INTO public.messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind)
			VALUES ($1, 'ten_mig_1', 'room_mig_1', 'act_mig_1', $2, '[{"type":"text","content":"x"}]'::jsonb, 'conversation')`,
			msgID, fmt.Sprintf("In-flight concurrent insert %s #%d KrakenDeploy", phase, i),
		); err != nil {
			t.Fatalf("%s: in-flight INSERT blocked or failed while %q paused: %v", phase, expectedQuerySubstring, err)
		}
		inserts++
		if _, err := db.ExecContext(writeCtx, `
			UPDATE public.messages SET body = body || ' updated' WHERE id = $1`, msgID,
		); err != nil {
			t.Fatalf("%s: in-flight UPDATE blocked or failed while %q paused: %v", phase, expectedQuerySubstring, err)
		}
		updates++
	}

	select {
	case ddlErr := <-ddlErrCh:
		t.Fatalf("%s: DDL completed unexpectedly before holder release (err=%v)", phase, ddlErr)
	default:
	}

	if err := holderTx.Commit(); err != nil {
		t.Fatalf("%s: release holder tx: %v", phase, err)
	}
	holderReleased = true

	select {
	case ddlErr := <-ddlErrCh:
		if ddlErr != nil {
			t.Fatalf("%s: DDL failed after holder release: %v", phase, ddlErr)
		}
	case <-time.After(30 * time.Second):
		t.Fatalf("%s: timed out waiting for DDL completion after holder release", phase)
	}
	return inserts, updates
}

func TestMessagesBodyTrgmIndexConcurrentWritesInvalidRecoveryAndReversibility(t *testing.T) {
	ctx := t.Context()
	dbURL := newEmptyDatabase(t, "trgm_concurrent")
	db := openMigrationTestDatabase(t, dbURL)
	assertCurrentDatabaseMatchesURL(t, ctx, db, dbURL)

	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrationfiles.Files)
	if err != nil {
		t.Fatalf("goose.NewProvider: %v", err)
	}
	if _, err := provider.UpTo(ctx, 1057); err != nil {
		t.Fatalf("goose UpTo 1057: %v", err)
	}
	assertTrgmIndexCatalogState(t, ctx, db, false, false, "at version 1057")

	seedMessagesForReconcilerTest(t, ctx, db, 1000)

	// 1. Initial migrations.Up (CREATE INDEX CONCURRENTLY) with provable
	// in-flight non-blocking INSERT + UPDATE overlap.
	upIns, upUpd := runConcurrentDDLWithInFlightWrites(t, ctx, db, "up", "CREATE INDEX CONCURRENTLY", func(ddlCtx context.Context) error {
		return migrations.Up(ddlCtx, dbURL)
	})
	assertTrgmIndexCatalogState(t, ctx, db, true, true, "after migrations.Up")

	// Serialize two parallel EnsureMessagesBodyTrgmIndex callers cleanly.
	var parallelWG sync.WaitGroup
	parallelErrs := make([]error, 2)
	for i := range 2 {
		parallelWG.Add(1)
		go func(idx int) {
			defer parallelWG.Done()
			parallelErrs[idx] = migrations.EnsureMessagesBodyTrgmIndex(ctx, db)
		}(i)
	}
	parallelWG.Wait()
	for i, pErr := range parallelErrs {
		if pErr != nil {
			t.Fatalf("concurrent EnsureMessagesBodyTrgmIndex #%d failed: %v", i, pErr)
		}
	}

	// 2. Simulate residual invalid index (indisvalid = false) and prove
	// migrations.Up heals it non-blockingly while in-flight writes commit.
	if _, err := db.ExecContext(ctx, `UPDATE pg_index SET indisvalid = false WHERE indexrelid = $1::regclass`, messagesBodyTrgmIndexQualified); err != nil {
		t.Fatalf("mark index invalid: %v", err)
	}
	assertTrgmIndexCatalogState(t, ctx, db, true, false, "simulated residual invalid index")

	healIns, healUpd := runConcurrentDDLWithInFlightWrites(t, ctx, db, "heal", "INDEX CONCURRENTLY", func(ddlCtx context.Context) error {
		return migrations.Up(ddlCtx, dbURL)
	})
	assertTrgmIndexCatalogState(t, ctx, db, true, true, "after invalid-index recovery")

	// 3. Roll back ONLY migration 01058 (DROP INDEX CONCURRENTLY) with provable
	// in-flight non-blocking INSERT + UPDATE overlap.
	downIns, downUpd := runConcurrentDDLWithInFlightWrites(t, ctx, db, "down", "DROP INDEX CONCURRENTLY", func(ddlCtx context.Context) error {
		_, downErr := provider.DownTo(ddlCtx, 1057)
		return downErr
	})
	assertTrgmIndexCatalogState(t, ctx, db, false, false, "after DownTo 1057")

	// 4. Reapply via migrations.Up (CREATE INDEX CONCURRENTLY) with provable
	// in-flight non-blocking INSERT + UPDATE overlap.
	reapplyIns, reapplyUpd := runConcurrentDDLWithInFlightWrites(t, ctx, db, "reapply", "CREATE INDEX CONCURRENTLY", func(ddlCtx context.Context) error {
		return migrations.Up(ddlCtx, dbURL)
	})
	assertTrgmIndexCatalogState(t, ctx, db, true, true, "after reapply migrations.Up")

	t.Logf("in-flight non-blocking DDL verified across all 4 phases: up=%d/%d heal=%d/%d down=%d/%d reapply=%d/%d (inserts/updates)",
		upIns, upUpd, healIns, healUpd, downIns, downUpd, reapplyIns, reapplyUpd)
}

func TestMessagesBodyTrgmIndexDriftCollationQuoteAndUnrelatedGuard(t *testing.T) {
	ctx := t.Context()
	dbURL := newEmptyDatabase(t, "trgm_drift_quote")
	db := openMigrationTestDatabase(t, dbURL)
	assertCurrentDatabaseMatchesURL(t, ctx, db, dbURL)

	if err := migrations.Up(ctx, dbURL); err != nil {
		t.Fatalf("migrations.Up: %v", err)
	}
	canonicalOID := assertTrgmIndexCatalogState(t, ctx, db, true, true, "initial canonical index")

	// 1. Pin quotedDB to a single physical session with quote_all_identifiers=on
	// and verify repeated EnsureMessagesBodyTrgmIndex calls preserve BOTH the
	// index OID (no false rebuild) AND the session's quote_all_identifiers=on.
	quotedURL, err := url.Parse(dbURL)
	if err != nil {
		t.Fatalf("parse dbURL: %v", err)
	}
	q := quotedURL.Query()
	q.Del("dbname")
	q.Del("database")
	q.Set("quote_all_identifiers", "on")
	quotedURL.RawQuery = q.Encode()
	quotedDB := openMigrationTestDatabase(t, quotedURL.String())
	quotedDB.SetMaxOpenConns(1)
	quotedDB.SetMaxIdleConns(1)
	assertCurrentDatabaseMatchesURL(t, ctx, quotedDB, quotedURL.String())

	var beforePID int
	var quoteSetting string
	if err := quotedDB.QueryRowContext(ctx, `SELECT pg_backend_pid(), current_setting('quote_all_identifiers')`).Scan(&beforePID, &quoteSetting); err != nil {
		t.Fatalf("check initial quoted session: %v", err)
	}
	if quoteSetting != "on" {
		t.Fatalf("initial quote_all_identifiers=%q, want on", quoteSetting)
	}
	for run := 1; run <= 2; run++ {
		if err := migrations.EnsureMessagesBodyTrgmIndex(ctx, quotedDB); err != nil {
			t.Fatalf("EnsureMessagesBodyTrgmIndex run %d under quote_all_identifiers=on: %v", run, err)
		}
		var afterPID int
		var afterQuote string
		if err := quotedDB.QueryRowContext(ctx, `SELECT pg_backend_pid(), current_setting('quote_all_identifiers')`).Scan(&afterPID, &afterQuote); err != nil {
			t.Fatalf("check post-run %d quoted session: %v", run, err)
		}
		if afterPID != beforePID {
			t.Fatalf("run %d switched backend pid %d -> %d; expected single pinned session", run, beforePID, afterPID)
		}
		if afterQuote != "on" {
			t.Fatalf("run %d leaked quote_all_identifiers=%q, want on", run, afterQuote)
		}
		afterOID := assertTrgmIndexCatalogState(t, ctx, db, true, true, fmt.Sprintf("after quote_all_identifiers=on run %d", run))
		if afterOID != canonicalOID {
			t.Fatalf("quote_all_identifiers=on run %d triggered false rebuild: oid %d -> %d", run, canonicalOID, afterOID)
		}
	}

	// 2. Replace index with a narrower predicate (extra tenant_id filter) and
	// verify reconciler detects structural drift and rebuilds to canonical.
	if _, err := db.ExecContext(ctx, `DROP INDEX CONCURRENTLY IF EXISTS `+messagesBodyTrgmIndexQualified); err != nil {
		t.Fatalf("drop canonical index: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
		CREATE INDEX messages_conversation_body_trgm_idx
		ON public.messages USING gin (lower(body) public.gin_trgm_ops)
		WHERE message_kind = 'conversation'::text
		  AND card_context_message_id IS NULL
		  AND tenant_id = 'ten_only_one'::text`); err != nil {
		t.Fatalf("create narrower drifted index: %v", err)
	}
	var driftedOID uint32
	if err := db.QueryRowContext(ctx, `SELECT $1::regclass::oid`, messagesBodyTrgmIndexQualified).Scan(&driftedOID); err != nil {
		t.Fatalf("inspect drifted oid: %v", err)
	}
	if err := migrations.EnsureMessagesBodyTrgmIndex(ctx, db); err != nil {
		t.Fatalf("EnsureMessagesBodyTrgmIndex rebuild drifted predicate: %v", err)
	}
	rebuiltOID := assertTrgmIndexCatalogState(t, ctx, db, true, true, "after narrower-predicate rebuild")
	if rebuiltOID == driftedOID {
		t.Fatalf("narrower drifted index was not rebuilt (oid remained %d)", rebuiltOID)
	}

	// 3. Replace index with a mismatched key collation (COLLATE "C" !=
	// public.messages.body attcollation) and verify reconciler detects drift,
	// rebuilds to matching collation, and keeps the rebuilt OID on repeat run.
	if _, err := db.ExecContext(ctx, `DROP INDEX CONCURRENTLY IF EXISTS `+messagesBodyTrgmIndexQualified); err != nil {
		t.Fatalf("drop canonical index before collation drift test: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
		CREATE INDEX messages_conversation_body_trgm_idx
		ON public.messages USING gin (lower(body) COLLATE "C" public.gin_trgm_ops)
		WHERE message_kind = 'conversation'::text
		  AND card_context_message_id IS NULL`); err != nil {
		t.Fatalf("create mismatched-collation index: %v", err)
	}
	var wrongCollOID, wrongIndColl, bodyColl uint32
	if err := db.QueryRowContext(ctx, `
		SELECT c.oid, i.indcollation[0], a.attcollation
		FROM pg_class c
		JOIN pg_index i ON i.indexrelid = c.oid
		JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attname = 'body' AND NOT a.attisdropped
		WHERE c.oid = $1::regclass`, messagesBodyTrgmIndexQualified,
	).Scan(&wrongCollOID, &wrongIndColl, &bodyColl); err != nil {
		t.Fatalf("inspect mismatched collation index: %v", err)
	}
	if wrongIndColl == bodyColl {
		t.Fatalf("test setup expected mismatched collation, got indcollation=%d == attcollation=%d", wrongIndColl, bodyColl)
	}
	if err := migrations.EnsureMessagesBodyTrgmIndex(ctx, db); err != nil {
		t.Fatalf("EnsureMessagesBodyTrgmIndex rebuild mismatched collation: %v", err)
	}
	fixedCollOID := assertTrgmIndexCatalogState(t, ctx, db, true, true, "after collation-mismatch rebuild")
	if fixedCollOID == wrongCollOID {
		t.Fatalf("mismatched-collation index was not rebuilt (oid remained %d)", fixedCollOID)
	}
	var fixedIndColl uint32
	if err := db.QueryRowContext(ctx, `SELECT indcollation[0] FROM pg_index WHERE indexrelid = $1::regclass`, messagesBodyTrgmIndexQualified).Scan(&fixedIndColl); err != nil {
		t.Fatalf("inspect rebuilt index collation: %v", err)
	}
	if fixedIndColl != bodyColl {
		t.Fatalf("rebuilt index indcollation=%d, want messages.body attcollation=%d", fixedIndColl, bodyColl)
	}
	if err := migrations.EnsureMessagesBodyTrgmIndex(ctx, db); err != nil {
		t.Fatalf("repeat EnsureMessagesBodyTrgmIndex after collation rebuild: %v", err)
	}
	repeatOID := assertTrgmIndexCatalogState(t, ctx, db, true, true, "after repeat run post collation rebuild")
	if repeatOID != fixedCollOID {
		t.Fatalf("repeat run rebuilt canonical collation index: oid %d -> %d", fixedCollOID, repeatOID)
	}
}

func TestMessagesBodyTrgmIndexUnrelatedTableRefusedInUpAndDown(t *testing.T) {
	ctx := t.Context()
	dbURL := newEmptyDatabase(t, "trgm_unrelated_down")
	db := openMigrationTestDatabase(t, dbURL)
	assertCurrentDatabaseMatchesURL(t, ctx, db, dbURL)

	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrationfiles.Files)
	if err != nil {
		t.Fatalf("goose.NewProvider: %v", err)
	}
	if _, err := provider.UpTo(ctx, 1057); err != nil {
		t.Fatalf("goose UpTo 1057: %v", err)
	}

	if _, err := db.ExecContext(ctx, `CREATE TABLE public.unrelated_trgm_guard (id text primary key, body text not null)`); err != nil {
		t.Fatalf("create unrelated table: %v", err)
	}
	if _, err := db.ExecContext(ctx, `CREATE INDEX messages_conversation_body_trgm_idx ON public.unrelated_trgm_guard (body)`); err != nil {
		t.Fatalf("create unrelated index: %v", err)
	}
	var unrelatedOID uint32
	if err := db.QueryRowContext(ctx, `SELECT $1::regclass::oid`, messagesBodyTrgmIndexQualified).Scan(&unrelatedOID); err != nil {
		t.Fatalf("inspect unrelated index oid: %v", err)
	}

	// migrations.Up records 01058 then reconciler refuses to drop the unrelated index.
	err = migrations.Up(ctx, dbURL)
	if err == nil || !strings.Contains(err.Error(), "refusing to drop unrelated object") {
		t.Fatalf("migrations.Up expected unrelated-object refusal, got: %v", err)
	}

	// Rolling back via DownTo(1057) must ALSO fail closed and refuse to drop the
	// unrelated table's index.
	_, err = provider.DownTo(ctx, 1057)
	if err == nil || !strings.Contains(err.Error(), "refusing to drop unrelated object") {
		t.Fatalf("DownTo(1057) expected unrelated-object refusal, got: %v", err)
	}

	var survivingOID uint32
	var targetTable string
	if err := db.QueryRowContext(ctx, `
		SELECT c.oid, i.indrelid::regclass::text
		FROM pg_class c
		JOIN pg_index i ON i.indexrelid = c.oid
		WHERE c.oid = $1::regclass`, messagesBodyTrgmIndexQualified,
	).Scan(&survivingOID, &targetTable); err != nil {
		t.Fatalf("unrelated index did not survive Up+DownTo refusal: %v", err)
	}
	if survivingOID != unrelatedOID || !strings.Contains(targetTable, "unrelated_trgm_guard") {
		t.Fatalf("unrelated index changed: oid=%d (want %d) table=%q", survivingOID, unrelatedOID, targetTable)
	}
}

func TestMessagesBodyTrgmIndexCustomSearchPath(t *testing.T) {
	ctx := t.Context()
	dbURL := newEmptyDatabase(t, "trgm_search_path")
	db := openMigrationTestDatabase(t, dbURL)
	dbName := assertCurrentDatabaseMatchesURL(t, ctx, db, dbURL)

	// Migrate schema through 1057 first, then relocate goose_db_version into a
	// custom schema on search_path so Goose records 1058 in
	// custom_mig.goose_db_version (and installs pg_trgm into custom_mig) while
	// public.goose_db_version does not exist.
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrationfiles.Files)
	if err != nil {
		t.Fatalf("goose.NewProvider: %v", err)
	}
	if _, err := provider.UpTo(ctx, 1057); err != nil {
		t.Fatalf("goose UpTo 1057: %v", err)
	}
	if _, err := db.ExecContext(ctx, `CREATE SCHEMA custom_mig`); err != nil {
		t.Fatalf("create custom_mig schema: %v", err)
	}
	if _, err := db.ExecContext(ctx, `ALTER TABLE public.goose_db_version SET SCHEMA custom_mig`); err != nil {
		t.Fatalf("move goose_db_version to custom_mig: %v", err)
	}
	if _, err := db.ExecContext(ctx, `ALTER DATABASE `+pgx.Identifier{dbName}.Sanitize()+` SET search_path TO custom_mig, public`); err != nil {
		t.Fatalf("set database search_path: %v", err)
	}

	if err := migrations.Up(ctx, dbURL); err != nil {
		t.Fatalf("migrations.Up under custom search_path: %v", err)
	}

	checkDB := openMigrationTestDatabase(t, dbURL)
	assertCurrentDatabaseMatchesURL(t, ctx, checkDB, dbURL)
	var publicGooseExists bool
	if err := checkDB.QueryRowContext(ctx, `SELECT to_regclass('public.goose_db_version') IS NOT NULL`).Scan(&publicGooseExists); err != nil {
		t.Fatalf("check public.goose_db_version: %v", err)
	}
	if publicGooseExists {
		t.Fatal("expected goose_db_version in custom_mig, not public")
	}
	var appliedInCustom bool
	if err := checkDB.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM custom_mig.goose_db_version WHERE version_id = 1058 AND is_applied = true)`).Scan(&appliedInCustom); err != nil {
		t.Fatalf("check custom_mig.goose_db_version: %v", err)
	}
	if !appliedInCustom {
		t.Fatal("expected version 1058 applied in custom_mig.goose_db_version")
	}
	var extSchema string
	if err := checkDB.QueryRowContext(ctx, `SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'`).Scan(&extSchema); err != nil {
		t.Fatalf("check pg_trgm extension schema: %v", err)
	}
	if extSchema != "custom_mig" {
		t.Fatalf("pg_trgm extension schema=%q, want custom_mig", extSchema)
	}
	assertTrgmIndexCatalogState(t, ctx, checkDB, true, true, "after migrations.Up with custom search_path")
}

func TestMessagesBodyTrgmIndexPrivilegeErrorSQLSTATE42501AndBackfill(t *testing.T) {
	ctx := t.Context()
	dbURL := newEmptyDatabase(t, "trgm_priv42501")
	db := openMigrationTestDatabase(t, dbURL)
	assertCurrentDatabaseMatchesURL(t, ctx, db, dbURL)

	if err := migrations.Up(ctx, dbURL); err != nil {
		t.Fatalf("migrations.Up: %v", err)
	}
	if _, err := db.ExecContext(ctx, `DROP INDEX CONCURRENTLY IF EXISTS `+messagesBodyTrgmIndexQualified); err != nil {
		t.Fatalf("drop index: %v", err)
	}
	if _, err := db.ExecContext(ctx, `DROP EXTENSION IF EXISTS pg_trgm`); err != nil {
		t.Fatalf("drop pg_trgm: %v", err)
	}
	assertTrgmIndexCatalogState(t, ctx, db, false, false, "clean state without pg_trgm")

	var roleRand [8]byte
	if _, err := rand.Read(roleRand[:]); err != nil {
		t.Fatalf("generate unprivileged role suffix: %v", err)
	}
	roleName := "trgm_nopriv_" + hex.EncodeToString(roleRand[:])
	skipRoleCleanup := false
	t.Cleanup(func() {
		if skipRoleCleanup {
			return
		}
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := db.ExecContext(cleanupCtx, "DROP ROLE IF EXISTS "+pgx.Identifier{roleName}.Sanitize()); err != nil {
			t.Errorf("drop unprivileged role %q: %v", roleName, err)
		}
	})
	if _, err := db.ExecContext(ctx, "CREATE ROLE "+pgx.Identifier{roleName}.Sanitize()+" LOGIN PASSWORD 'nopriv'"); err != nil {
		var createPgErr *pgconn.PgError
		if errors.As(err, &createPgErr) {
			skipRoleCleanup = true
		}
		t.Fatalf("create unprivileged role: %v", err)
	}
	if _, err := db.ExecContext(ctx, "REVOKE CREATE ON SCHEMA public FROM PUBLIC"); err != nil {
		t.Fatalf("revoke public create: %v", err)
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := db.ExecContext(cleanupCtx, "GRANT CREATE ON SCHEMA public TO PUBLIC"); err != nil {
			t.Errorf("restore public create grant: %v", err)
		}
	})

	noprivURL, err := url.Parse(dbURL)
	if err != nil {
		t.Fatalf("parse dbURL: %v", err)
	}
	q := noprivURL.Query()
	q.Del("dbname")
	q.Del("database")
	noprivURL.RawQuery = q.Encode()
	noprivURL.User = url.UserPassword(roleName, "nopriv")
	noprivCfg, err := pgx.ParseConfig(noprivURL.String())
	if err != nil {
		t.Fatalf("parse nopriv URL: %v", err)
	}
	noprivDB := stdlib.OpenDB(*noprivCfg)
	t.Cleanup(func() {
		if err := noprivDB.Close(); err != nil {
			t.Errorf("close unprivileged database: %v", err)
		}
	})
	assertCurrentDatabaseMatchesURL(t, ctx, noprivDB, noprivURL.String())

	err = migrations.EnsureMessagesBodyTrgmIndex(ctx, noprivDB)
	if err == nil {
		t.Fatal("expected insufficient_privilege error when unprivileged role runs CREATE EXTENSION pg_trgm, got nil")
	}
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "42501" {
		t.Fatalf("expected PostgreSQL SQLSTATE 42501, got err=%v (pgErr=%+v)", err, pgErr)
	}

	// Re-running migrations.Up as owner with version 1058 ALREADY recorded
	// must backfill pg_trgm and build messages_conversation_body_trgm_idx validly.
	if err := migrations.Up(ctx, dbURL); err != nil {
		t.Fatalf("re-entrant backfill via migrations.Up: %v", err)
	}
	assertTrgmIndexCatalogState(t, ctx, db, true, true, "after re-entrant backfill")
}

func TestUpFromPre1058DoesNotCreateTrgmIndex(t *testing.T) {
	ctx := t.Context()
	dbURL := newEmptyDatabase(t, "trgm_pre1058")
	db := openMigrationTestDatabase(t, dbURL)
	assertCurrentDatabaseMatchesURL(t, ctx, db, dbURL)

	tmpDir := t.TempDir()
	entries, err := fs.ReadDir(migrationfiles.Files, ".")
	if err != nil {
		t.Fatalf("read embedded migrations dir: %v", err)
	}
	copiedCount := 0
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sql") {
			continue
		}
		prefix, _, ok := strings.Cut(entry.Name(), "_")
		if !ok {
			t.Fatalf("unexpected migration filename without version prefix: %s", entry.Name())
		}
		version, err := strconv.ParseInt(prefix, 10, 64)
		if err != nil {
			t.Fatalf("parse migration version from %s: %v", entry.Name(), err)
		}
		if version >= 1058 {
			continue
		}
		data, err := fs.ReadFile(migrationfiles.Files, entry.Name())
		if err != nil {
			t.Fatalf("read %s: %v", entry.Name(), err)
		}
		if err := os.WriteFile(filepath.Join(tmpDir, entry.Name()), data, 0o600); err != nil {
			t.Fatalf("write %s: %v", entry.Name(), err)
		}
		copiedCount++
	}
	if copiedCount == 0 {
		t.Fatal("expected at least one pre-1058 migration file")
	}

	if err := migrations.UpFrom(ctx, dbURL, tmpDir); err != nil {
		t.Fatalf("UpFrom pre-1058 migrations: %v", err)
	}
	assertTrgmIndexCatalogState(t, ctx, db, false, false, "after UpFrom pre-1058")
}
