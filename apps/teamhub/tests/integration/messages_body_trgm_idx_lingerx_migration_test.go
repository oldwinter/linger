//go:build integration_migration_history

package integration_test

import (
	"context"
	"database/sql"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	messagesBodyTrgmIndexQualified = "public.messages_conversation_body_trgm_idx"
	messagesBodyTrgmIndexName      = "messages_conversation_body_trgm_idx"
)

// assertCurrentDatabaseMatchesURL verifies the live session is bound to the
// freshly allocated ephemeral database from databaseURL (never the control DB)
// before running any DDL, catalog updates, or role changes.
func assertCurrentDatabaseMatchesURL(t *testing.T, ctx context.Context, db *sql.DB, databaseURL string) string {
	t.Helper()
	cfg, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		t.Fatalf("parse database URL: %v", err)
	}
	if cfg.Database == "" || cfg.Database == "teamhub_test_control" {
		t.Fatalf("refusing non-ephemeral target database %q", cfg.Database)
	}
	var currentDB string
	if err := db.QueryRowContext(ctx, `SELECT current_database()`).Scan(&currentDB); err != nil {
		t.Fatalf("query current_database(): %v", err)
	}
	if currentDB != cfg.Database {
		t.Fatalf("current_database()=%q, want ephemeral %q", currentDB, cfg.Database)
	}
	return currentDB
}

func assertTrgmIndexCatalogState(t *testing.T, ctx context.Context, db *sql.DB, wantExists, wantValid bool, phase string) (oid uint32) {
	t.Helper()
	var (
		relkind    string
		onMessages bool
		valid      bool
		unique     bool
		amname     string
		indexExpr  string
		indexPred  string
	)
	err := db.QueryRowContext(ctx, `
		SELECT c.oid,
		       c.relkind::text,
		       COALESCE(i.indrelid = to_regclass('public.messages'), false),
		       COALESCE(i.indisvalid, false),
		       COALESCE(i.indisunique, false),
		       COALESCE(am.amname, ''),
		       COALESCE(pg_get_expr(i.indexprs, i.indrelid), ''),
		       COALESCE(pg_get_expr(i.indpred, i.indrelid), '')
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		LEFT JOIN pg_index i ON i.indexrelid = c.oid
		LEFT JOIN pg_am am ON am.oid = c.relam
		WHERE n.nspname = 'public' AND c.relname = $1`,
		messagesBodyTrgmIndexName,
	).Scan(&oid, &relkind, &onMessages, &valid, &unique, &amname, &indexExpr, &indexPred)
	exists := err == nil
	if err != nil && err != sql.ErrNoRows {
		t.Fatalf("%s: inspect index catalog: %v", phase, err)
	}
	if exists != wantExists {
		t.Fatalf("%s: index %s exists=%v, want %v", phase, messagesBodyTrgmIndexQualified, exists, wantExists)
	}
	if !wantExists {
		return 0
	}
	if relkind != "i" || !onMessages || valid != wantValid || unique || amname != "gin" {
		t.Fatalf("%s: unexpected index state relkind=%q onMessages=%v valid=%v (want %v) unique=%v am=%q",
			phase, relkind, onMessages, valid, wantValid, unique, amname)
	}
	if wantValid {
		if strings.TrimSpace(indexExpr) != "lower(body)" {
			t.Fatalf("%s: unexpected index expr %q", phase, indexExpr)
		}
		if strings.TrimSpace(indexPred) != "((message_kind = 'conversation'::text) AND (card_context_message_id IS NULL))" {
			t.Fatalf("%s: unexpected index pred %q", phase, indexPred)
		}
	}
	return oid
}

// TestMessagesBodyTrgmIdxMigrationHistory replays migration 01058 against a
// migrated database, verifies non-blocking concurrent index creation, rolls
// back ONLY migration 01058 (DownTo 1057) without touching earlier migrations,
// verifies search still works without the index, and reapplies cleanly.
func TestMessagesBodyTrgmIdxMigrationHistory(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "messages_body_trgm_idx")
	db := openMigrationTestDatabase(t, databaseURL)
	assertCurrentDatabaseMatchesURL(t, ctx, db, databaseURL)

	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}

	if _, err := provider.UpTo(ctx, 1057); err != nil {
		t.Fatalf("goose UpTo 1057: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	assertTrgmIndexCatalogState(t, ctx, db, false, false, "at 1057 before 01058")

	// Seed a readable room and message before upgrading to 01058.
	if _, err := pool.Exec(ctx, `
INSERT INTO accounts (id, email, password_hash) VALUES ('acc_mh_1', 'mh1@example.com', 'x');
INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES ('act_mh_1', 'ten_mh_1', 'human', 'MH Alice', 'acc_mh_1');
INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ('room_mh_1', 'ten_mh_1', 'MH Room', 'act_mh_1');
INSERT INTO room_members (tenant_id, room_id, actor_id, role, added_by_actor_id, membership_epoch_id)
VALUES ('ten_mh_1', 'room_mh_1', 'act_mh_1', 'owner', 'act_mh_1', 'ep_mh_1');
INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind)
VALUES ('msg_mh_1', 'ten_mh_1', 'room_mh_1', 'act_mh_1', 'Migration replay KrakenDeploy 100% check', '[{"type":"text","content":"x"}]'::jsonb, 'conversation');
`); err != nil {
		t.Fatalf("seed message: %v", err)
	}

	// Upgrade via migrations.Up (applies 01058 + concurrent index reconciler).
	if err := migrations.Up(ctx, databaseURL); err != nil {
		t.Fatalf("migrations.Up: %v", err)
	}
	firstOID := assertTrgmIndexCatalogState(t, ctx, db, true, true, "after migrations.Up")

	// Repeat run must be idempotent without rebuilding the index.
	if err := migrations.Up(ctx, databaseURL); err != nil {
		t.Fatalf("repeat migrations.Up: %v", err)
	}
	secondOID := assertTrgmIndexCatalogState(t, ctx, db, true, true, "after repeat migrations.Up")
	if firstOID != secondOID {
		t.Fatalf("repeat migrations.Up rebuilt canonical index: oid %d -> %d", firstOID, secondOID)
	}

	searchParams := store.SearchTenantMessagesForAccountParams{
		AccountID: "acc_mh_1",
		TenantID:  "ten_mh_1",
		Query:     "krakendeploy 100%",
		PageLimit: 10,
	}
	hits, err := store.New(pool).SearchTenantMessagesForAccount(ctx, searchParams)
	if err != nil {
		t.Fatalf("search with index: %v", err)
	}
	if len(hits) != 1 || hits[0].ID != "msg_mh_1" {
		t.Fatalf("search with index got %d hits, want [msg_mh_1]", len(hits))
	}

	// Roll back ONLY migration 01058 (DownTo 1057).
	if _, err := provider.DownTo(ctx, 1057); err != nil {
		t.Fatalf("goose DownTo 1057: %v", err)
	}
	assertTrgmIndexCatalogState(t, ctx, db, false, false, "after DownTo 1057")

	var extStillInstalled bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm')`).Scan(&extStillInstalled); err != nil {
		t.Fatalf("check pg_trgm extension after DownTo 1057: %v", err)
	}
	if !extStillInstalled {
		t.Fatal("DownTo 1057 must not drop pg_trgm extension")
	}

	// Search must remain exact after rolling back only 01058.
	hits, err = store.New(pool).SearchTenantMessagesForAccount(ctx, searchParams)
	if err != nil {
		t.Fatalf("search after DownTo 1057: %v", err)
	}
	if len(hits) != 1 || hits[0].ID != "msg_mh_1" {
		t.Fatalf("search after DownTo 1057 got %d hits, want [msg_mh_1]", len(hits))
	}

	// Reapply via migrations.Up and verify valid index restoration.
	if err := migrations.Up(ctx, databaseURL); err != nil {
		t.Fatalf("reapply migrations.Up: %v", err)
	}
	assertTrgmIndexCatalogState(t, ctx, db, true, true, "after reapply migrations.Up")
}
