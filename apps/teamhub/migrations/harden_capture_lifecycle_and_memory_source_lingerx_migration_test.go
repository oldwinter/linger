package migrations_test

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
)

func TestHardenCaptureLifecycleAndMemorySourceMigration01062(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01062_harden_capture_lifecycle_and_memory_source_lingerx.sql")
	if err != nil {
		t.Fatalf("read 01062_harden_capture_lifecycle_and_memory_source_lingerx.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01062 migration missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01062 migration missing -- +goose Up header")
	}

	if strings.Count(upPart, "-- +goose StatementBegin") != strings.Count(upPart, "-- +goose StatementEnd") {
		t.Fatal("01062 Up migration has unbalanced StatementBegin/StatementEnd markers")
	}
	if strings.Count(downPart, "-- +goose StatementBegin") != strings.Count(downPart, "-- +goose StatementEnd") {
		t.Fatal("01062 Down migration has unbalanced StatementBegin/StatementEnd markers")
	}

	for _, needle := range []string{
		"ALTER TABLE public.room_membership_event_floors",
		"ADD COLUMN IF NOT EXISTS updated_at timestamp with time zone;",
		"CREATE INDEX IF NOT EXISTS idx_enterprise_memberships_tenant_actor_inactive",
		"CREATE INDEX IF NOT EXISTS idx_enterprise_memberships_tenant_account_inactive",
		"CREATE INDEX IF NOT EXISTS idx_room_events_membership_rejoin_lookup",
		"CREATE INDEX IF NOT EXISTS idx_messages_room_conversation_seq",
		"CREATE OR REPLACE VIEW memory_source.another_me_subjects AS",
		"CREATE OR REPLACE VIEW memory_source.subject_recordings AS",
		"CREATE OR REPLACE VIEW memory_source.subject_rooms AS",
		"CREATE OR REPLACE VIEW memory_source.subject_conversation_messages AS",
		"CREATE OR REPLACE VIEW memory_source.conversation_messages AS",
		"CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_account_id text, p_document_id text)",
		"CREATE OR REPLACE FUNCTION public.resolve_human_documents_access_v2(",
		"CREATE OR REPLACE FUNCTION public.resolve_agent_document_access_v2(",
		"CREATE OR REPLACE FUNCTION memory_source.human_can_read_document(",
		"CREATE OR REPLACE FUNCTION memory_source.personal_documents(",
		"CREATE OR REPLACE FUNCTION memory_source.personal_document_markdown(",
		"CREATE OR REPLACE FUNCTION memory_source.proactive_exchanges(",
		"parent_floor.updated_at",
		"room_floor.updated_at",
		"rejoin_event_at",
		"memory_source.human_can_read_document(p_owner_actor_id, p_tenant_id, document.id)",
		"suppressed_room_bindings",
		"withdrawn_upload_bindings",
		"blocked_capture_docs",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("01062 Up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"CREATE OR REPLACE FUNCTION memory_source.proactive_exchanges(",
		"CREATE OR REPLACE FUNCTION memory_source.personal_document_markdown(",
		"CREATE OR REPLACE FUNCTION memory_source.personal_documents(",
		"CREATE OR REPLACE FUNCTION memory_source.human_can_read_document(",
		"CREATE OR REPLACE FUNCTION public.resolve_agent_document_access_v2(",
		"CREATE OR REPLACE FUNCTION public.resolve_human_documents_access_v2(",
		"CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_account_id text, p_document_id text)",
		"DROP VIEW IF EXISTS memory_source.subject_conversation_messages;",
		"CREATE OR REPLACE VIEW memory_source.conversation_messages AS",
		"CREATE OR REPLACE VIEW memory_source.subject_rooms AS",
		"CREATE OR REPLACE VIEW memory_source.subject_recordings AS",
		"CREATE OR REPLACE VIEW memory_source.another_me_subjects AS",
		"DROP INDEX IF EXISTS public.idx_messages_room_conversation_seq;",
		"DROP INDEX IF EXISTS public.idx_room_events_membership_rejoin_lookup;",
		"DROP INDEX IF EXISTS public.idx_enterprise_memberships_tenant_account_inactive;",
		"DROP INDEX IF EXISTS public.idx_enterprise_memberships_tenant_actor_inactive;",
		"DROP COLUMN IF EXISTS updated_at;",
		// Must restore exact 01061 resolvers (including #3450 + #3484 + #3428 guards).
		"suppressed_room_bindings",
		"withdrawn_upload_bindings",
		"blocked_capture_docs",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("01062 Down migration missing %q", needle)
		}
	}
}

// TestHardenCaptureLifecycleAndMemorySourceMigration01062RoundtripPostgres proves
// Up(01061) -> Up(01062) -> Down(01061) -> Up(01062) is 100% lossless on PG17
// across every touched view, function, index, and column.
func TestHardenCaptureLifecycleAndMemorySourceMigration01062RoundtripPostgres(t *testing.T) {
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := t.Context()
	controlCfg, err := pgx.ParseConfig(controlURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	controlDB := openMigrationDB(t, controlURL)
	tempDBName := fmt.Sprintf("issue3524_mig_%d", time.Now().UnixNano())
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

	views := []string{
		"memory_source.another_me_subjects",
		"memory_source.subject_recordings",
		"memory_source.meeting_summary_inputs",
		"memory_source.subject_rooms",
		"memory_source.conversation_messages",
	}
	funcs := []string{
		"public.resolve_human_document_access_v2(text, text)",
		"public.resolve_human_documents_access_v2(text, text[])",
		"public.resolve_agent_document_access_v2(text, text)",
		"memory_source.human_can_read_document(text, text, text)",
		"memory_source.personal_documents(text, text)",
		"memory_source.personal_document_markdown(text, text, text[])",
		"memory_source.proactive_exchanges(text, text, timestamp with time zone)",
	}
	addedIndexes := []string{
		"public.idx_enterprise_memberships_tenant_actor_inactive",
		"public.idx_enterprise_memberships_tenant_account_inactive",
		"public.idx_room_events_membership_rejoin_lookup",
		"public.idx_messages_room_conversation_seq",
	}

	snapshot := func(db *sql.DB, includeNewView bool) map[string]string {
		t.Helper()
		out := make(map[string]string, len(views)+len(funcs)+1)
		for _, v := range views {
			var def string
			if err := db.QueryRowContext(ctx, `SELECT pg_get_viewdef($1::regclass, true)`, v).Scan(&def); err != nil {
				t.Fatalf("pg_get_viewdef(%s): %v", v, err)
			}
			out["view:"+v] = def
		}
		if includeNewView {
			var def string
			if err := db.QueryRowContext(ctx, `SELECT pg_get_viewdef('memory_source.subject_conversation_messages'::regclass, true)`).Scan(&def); err != nil {
				t.Fatalf("pg_get_viewdef(subject_conversation_messages): %v", err)
			}
			out["view:memory_source.subject_conversation_messages"] = def
		}
		for _, f := range funcs {
			var def string
			if err := db.QueryRowContext(ctx, `SELECT pg_get_functiondef($1::regprocedure)`, f).Scan(&def); err != nil {
				t.Fatalf("pg_get_functiondef(%s): %v", f, err)
			}
			out["func:"+f] = def
		}
		return out
	}

	assertCatalog01062 := func(phase string, applied bool) {
		t.Helper()
		var newViewExists bool
		if err := tempDB.QueryRowContext(ctx, `SELECT to_regclass('memory_source.subject_conversation_messages') IS NOT NULL`).Scan(&newViewExists); err != nil {
			t.Fatalf("%s: check subject_conversation_messages: %v", phase, err)
		}
		if newViewExists != applied {
			t.Fatalf("%s: subject_conversation_messages exists=%v want %v", phase, newViewExists, applied)
		}
		var colExists bool
		var dataType, isNullable string
		var colDefault sql.NullString
		err := tempDB.QueryRowContext(ctx, `
			SELECT true, data_type, is_nullable, column_default
			FROM information_schema.columns
			WHERE table_schema = 'public' AND table_name = 'room_membership_event_floors' AND column_name = 'updated_at'
		`).Scan(&colExists, &dataType, &isNullable, &colDefault)
		if err != nil && err != sql.ErrNoRows {
			t.Fatalf("%s: check updated_at column: %v", phase, err)
		}
		if colExists != applied {
			t.Fatalf("%s: room_membership_event_floors.updated_at exists=%v want %v", phase, colExists, applied)
		}
		if applied && (dataType != "timestamp with time zone" || isNullable != "YES" || colDefault.Valid) {
			t.Fatalf("%s: updated_at metadata=(%q, %q, %+v) want timestamptz nullable default NULL", phase, dataType, isNullable, colDefault)
		}
		for _, idx := range addedIndexes {
			var exists, valid bool
			if err := tempDB.QueryRowContext(ctx, `
				SELECT to_regclass($1) IS NOT NULL,
				       COALESCE((SELECT i.indisvalid FROM pg_index i WHERE i.indexrelid = to_regclass($1)), false)
			`, idx).Scan(&exists, &valid); err != nil {
				t.Fatalf("%s: check index %s: %v", phase, idx, err)
			}
			if exists != applied || (applied && !valid) {
				t.Fatalf("%s: index %s exists=%v valid=%v want applied=%v", phase, idx, exists, valid, applied)
			}
		}
	}

	if _, err := provider.UpTo(ctx, 1061); err != nil {
		t.Fatalf("UpTo(1061): %v", err)
	}
	assertCatalog01062("at_01061_initial", false)
	snap01061 := snapshot(tempDB, false)

	if _, err := provider.UpTo(ctx, 1062); err != nil {
		t.Fatalf("UpTo(1062) #1: %v", err)
	}
	assertCatalog01062("at_01062_first", true)
	snap01062First := snapshot(tempDB, true)

	if _, err := provider.DownTo(ctx, 1061); err != nil {
		t.Fatalf("DownTo(1061): %v", err)
	}
	assertCatalog01062("after_down_01061", false)
	snapAfterDown := snapshot(tempDB, false)
	for k, want := range snap01061 {
		if got := snapAfterDown[k]; got != want {
			t.Errorf("DownTo(1061) drift on %s:\n--- want (01061) ---\n%s\n--- got (after Down) ---\n%s", k, want, got)
		}
	}

	if _, err := provider.UpTo(ctx, 1062); err != nil {
		t.Fatalf("UpTo(1062) #2: %v", err)
	}
	assertCatalog01062("at_01062_second", true)
	snap01062Second := snapshot(tempDB, true)
	for k, want := range snap01062First {
		if got := snap01062Second[k]; got != want {
			t.Errorf("Re-UpTo(1062) drift on %s:\n--- want (first Up) ---\n%s\n--- got (second Up) ---\n%s", k, want, got)
		}
	}
}
