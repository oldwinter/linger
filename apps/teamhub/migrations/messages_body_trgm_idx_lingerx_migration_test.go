package migrations_test

import (
	"math"
	"os"
	"strings"
	"testing"

	"github.com/pressly/goose/v3"
)

const (
	messagesBodyTrgmMigrationFile    = "01058_messages_body_trgm_idx_lingerx.sql"
	messagesBodyTrgmMigrationVersion = 1058
	messagesBodyTrgmIndexQualified   = "public.messages_conversation_body_trgm_idx"
)

// TestMessagesBodyTrgmIdxMigration01058StaticDDL verifies the non-transactional
// Goose directives, graceful pg_trgm availability check (without swallowing
// unrelated errors), non-blocking concurrent Down drop, and absence of
// concurrent DDL inside transactions or DO blocks.
func TestMessagesBodyTrgmIdxMigration01058StaticDDL(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile(messagesBodyTrgmMigrationFile)
	if err != nil {
		t.Fatalf("read %s: %v", messagesBodyTrgmMigrationFile, err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatalf("%s missing -- +goose Down section", messagesBodyTrgmMigrationFile)
	}
	if !strings.Contains(upPart, "-- +goose NO TRANSACTION") {
		t.Fatalf("%s missing -- +goose NO TRANSACTION directive before Up", messagesBodyTrgmMigrationFile)
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatalf("%s missing -- +goose Up header", messagesBodyTrgmMigrationFile)
	}

	upSQL := stripSQLComments(upPart)
	downSQL := stripSQLComments(downPart)

	for _, needle := range []string{
		"pg_available_extensions",
		"name = 'pg_trgm'",
		"CREATE EXTENSION IF NOT EXISTS pg_trgm",
	} {
		if !strings.Contains(upSQL, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}
	if strings.Contains(strings.ToUpper(upSQL), "EXCEPTION") {
		t.Error("up migration must not swallow unrelated errors with an EXCEPTION block")
	}
	if strings.Contains(strings.ToUpper(upSQL), "CONCURRENTLY") {
		t.Error("up migration must not run CONCURRENTLY inside a DO block")
	}
	if strings.Contains(strings.ToUpper(upSQL), "CREATE INDEX") {
		t.Error("up migration must delegate non-blocking CONCURRENTLY index creation to the migration reconciler")
	}

	for _, needle := range []string{
		"to_regclass('public.messages_conversation_body_trgm_idx')",
		"to_regclass('public.messages')",
		"c.relkind = 'i'",
		"i.indrelid = messages_oid",
		"RAISE EXCEPTION 'refusing to drop unrelated object public.messages_conversation_body_trgm_idx'",
	} {
		if !strings.Contains(downSQL, needle) {
			t.Errorf("down migration missing fail-closed guard %q", needle)
		}
	}
	guardPart, dropPart, hasGuardEnd := strings.Cut(downPart, "-- +goose StatementEnd")
	if !hasGuardEnd {
		t.Fatal("down migration missing -- +goose StatementEnd after fail-closed guard")
	}
	if strings.Contains(strings.ToUpper(stripSQLComments(guardPart)), "CONCURRENTLY") {
		t.Error("down migration must not run CONCURRENTLY inside the DO guard block")
	}
	if !strings.Contains(stripSQLComments(dropPart), "DROP INDEX CONCURRENTLY IF EXISTS "+messagesBodyTrgmIndexQualified+";") {
		t.Errorf("down migration missing top-level DROP INDEX CONCURRENTLY IF EXISTS %s; after guard", messagesBodyTrgmIndexQualified)
	}
	if strings.Contains(strings.ToUpper(downSQL), "DROP EXTENSION") {
		t.Error("down migration must not drop pg_trgm extension")
	}
}

// TestMessagesBodyTrgmIdxMigration01058DiscoveredByGoose verifies Goose
// discovers migration version 1058 cleanly.
func TestMessagesBodyTrgmIdxMigration01058DiscoveredByGoose(t *testing.T) {
	t.Parallel()

	collected, err := goose.CollectMigrations(".", 0, math.MaxInt64)
	if err != nil {
		t.Fatalf("goose.CollectMigrations: %v", err)
	}
	for _, m := range collected {
		if m.Version == messagesBodyTrgmMigrationVersion {
			return
		}
	}
	t.Fatalf("expected migration version %d in Goose migration list", messagesBodyTrgmMigrationVersion)
}
