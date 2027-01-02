package migrations_test

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
)

func TestHardenMemorySourceAttachmentsAndRejoinFloorMigration01065(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01065_harden_memory_source_attachments_and_rejoin_floor_lingerx.sql")
	if err != nil {
		t.Fatalf("read 01065_harden_memory_source_attachments_and_rejoin_floor_lingerx.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01065 migration missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01065 migration missing -- +goose Up header")
	}
	if strings.Count(upPart, "-- +goose StatementBegin") != strings.Count(upPart, "-- +goose StatementEnd") {
		t.Fatal("01065 Up migration has unbalanced StatementBegin/StatementEnd markers")
	}
	if strings.Count(downPart, "-- +goose StatementBegin") != strings.Count(downPart, "-- +goose StatementEnd") {
		t.Fatal("01065 Down migration has unbalanced StatementBegin/StatementEnd markers")
	}

	for _, needle := range []string{
		"CREATE OR REPLACE VIEW memory_source.subject_rooms AS",
		"CREATE OR REPLACE VIEW memory_source.subject_conversation_messages AS",
		"CREATE OR REPLACE VIEW memory_source.conversation_messages AS",
		"CREATE OR REPLACE VIEW memory_source.message_attachments AS",
		"CREATE OR REPLACE VIEW memory_source.subject_message_attachments AS",
		`withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb`,
		"document.status = 'active'::text",
		"memory_source.human_can_read_document(",
		"UPDATE public.room_members rm",
		"UPDATE public.room_membership_event_floors f",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("01065 Up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP VIEW IF EXISTS memory_source.subject_message_attachments;",
		"CREATE OR REPLACE VIEW memory_source.message_attachments AS",
		"CREATE OR REPLACE VIEW memory_source.conversation_messages AS",
		"CREATE OR REPLACE VIEW memory_source.subject_conversation_messages AS",
		"CREATE OR REPLACE VIEW memory_source.subject_rooms AS",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("01065 Down migration missing %q", needle)
		}
	}
}

// TestHardenMemorySourceAttachmentsAndRejoinFloorMigration01065RoundtripPostgres
// proves Up(01064) -> Up(01065) -> Down(01064) -> Re-Up(01065) yields
// byte-for-byte SHA-256 identical view definitions and idempotent historical
// rejoin backfill on PG17.
func TestHardenMemorySourceAttachmentsAndRejoinFloorMigration01065RoundtripPostgres(t *testing.T) {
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
	tempDBName := fmt.Sprintf("sec_mig_01065_%d", time.Now().UnixNano())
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
		"memory_source.subject_rooms",
		"memory_source.subject_conversation_messages",
		"memory_source.conversation_messages",
		"memory_source.message_attachments",
	}

	hashDef := func(def string) string {
		sum := sha256.Sum256([]byte(def))
		return hex.EncodeToString(sum[:])
	}

	snapshot := func(db *sql.DB, includeNewView bool) map[string]string {
		t.Helper()
		out := make(map[string]string, len(views)+1)
		for _, v := range views {
			var def string
			if err := db.QueryRowContext(ctx, `SELECT pg_get_viewdef($1::regclass, true)`, v).Scan(&def); err != nil {
				t.Fatalf("pg_get_viewdef(%s): %v", v, err)
			}
			out[v] = def
		}
		if includeNewView {
			var def string
			if err := db.QueryRowContext(ctx, `SELECT pg_get_viewdef('memory_source.subject_message_attachments'::regclass, true)`).Scan(&def); err != nil {
				t.Fatalf("pg_get_viewdef(subject_message_attachments): %v", err)
			}
			out["memory_source.subject_message_attachments"] = def
		}
		return out
	}

	if _, err := provider.UpTo(ctx, 1064); err != nil {
		t.Fatalf("UpTo(1064): %v", err)
	}

	// Seed a legacy pre-01062 voluntary rejoin row and a benign never-departed member
	// to prove 01065 backfills only the rejoined row and stays idempotent on Re-Up.
	t0 := time.Date(2026, 9, 10, 8, 0, 0, 0, time.UTC)
	tLeave := t0.Add(1 * time.Hour)
	tRejoin := t0.Add(3 * time.Hour)
	for _, stmt := range []struct {
		query string
		args  []any
	}{
		{`INSERT INTO accounts(id, email, password_hash) VALUES ('acc_01065_a', 'a01065@example.com', 'x'), ('acc_01065_b', 'b01065@example.com', 'x')`, nil},
		{`INSERT INTO actors(id, tenant_id, kind, display_name, account_id) VALUES ('act_01065_a', 'ten_01065', 'human', 'Alice', 'acc_01065_a'), ('act_01065_b', 'ten_01065', 'human', 'Bob', 'acc_01065_b')`, nil},
		{`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ('rm_01065_root', 'ten_01065', 'Root', 'act_01065_a', $1)`, []any{t0}},
		{`INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, created_at) VALUES ('msg_01065_root', 'ten_01065', 'rm_01065_root', 'act_01065_a', 'root', '[{"type":"text","text":"root"}]'::jsonb, $1)`, []any{t0}},
		{`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at) VALUES ('rm_01065_thread', 'ten_01065', 'Thread', 'act_01065_a', 'rm_01065_root', 'msg_01065_root', $1)`, []any{t0}},
		{`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, updated_at, membership_epoch_id) VALUES ('rm_01065_root', 'ten_01065', 'act_01065_a', 'owner', 'act_01065_a', $1, $1, 'ep_01065_a'), ('rm_01065_root', 'ten_01065', 'act_01065_b', 'member', 'act_01065_a', $1, $1, 'ep_01065_b')`, []any{t0}},
		{`INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES ('ev_01065_1', 'ten_01065', 'rm_01065_root', 1, 'room.participation.changed', 'act_01065_b', 'act_01065_b', '{"kind":"room.participation.changed","status":"left"}'::jsonb, $1), ('ev_01065_2', 'ten_01065', 'rm_01065_root', 2, 'room.participation.changed', 'act_01065_b', 'act_01065_b', '{"kind":"room.participation.changed","status":"joined"}'::jsonb, $2)`, []any{tLeave, tRejoin}},
		{`UPDATE room_membership_event_floors SET floor_room_seq = 2, updated_at = NULL WHERE membership_epoch_id = 'ep_01065_b' AND room_id = 'rm_01065_root'`, nil},
		{`UPDATE room_membership_event_floors SET floor_room_seq = 0, updated_at = NULL WHERE membership_epoch_id = 'ep_01065_b' AND room_id = 'rm_01065_thread'`, nil},
		{`UPDATE room_membership_event_floors SET floor_room_seq = 0, updated_at = NULL WHERE membership_epoch_id = 'ep_01065_a'`, nil},
	} {
		if _, err := tempDB.ExecContext(ctx, stmt.query, stmt.args...); err != nil {
			t.Fatalf("seed 01065 backfill fixture (%s): %v", stmt.query, err)
		}
	}

	var existsBefore bool
	if err := tempDB.QueryRowContext(ctx, `SELECT to_regclass('memory_source.subject_message_attachments') IS NOT NULL`).Scan(&existsBefore); err != nil {
		t.Fatalf("check subject_message_attachments before 01065: %v", err)
	}
	if existsBefore {
		t.Fatal("subject_message_attachments unexpectedly exists at 01064")
	}
	snap01064 := snapshot(tempDB, false)

	if _, err := provider.UpTo(ctx, 1065); err != nil {
		t.Fatalf("UpTo(1065) #1: %v", err)
	}
	snap01065First := snapshot(tempDB, true)

	// Verify backfill healed Bob's rejoined row and left Alice untouched.
	var bobJoinedAt, aliceJoinedAt time.Time
	var bobRootUpdated, bobThreadUpdated, aliceRootUpdated sql.NullTime
	if err := tempDB.QueryRowContext(ctx, `SELECT joined_at FROM room_members WHERE membership_epoch_id = 'ep_01065_b'`).Scan(&bobJoinedAt); err != nil {
		t.Fatalf("read Bob joined_at: %v", err)
	}
	if err := tempDB.QueryRowContext(ctx, `SELECT joined_at FROM room_members WHERE membership_epoch_id = 'ep_01065_a'`).Scan(&aliceJoinedAt); err != nil {
		t.Fatalf("read Alice joined_at: %v", err)
	}
	if err := tempDB.QueryRowContext(ctx, `SELECT updated_at FROM room_membership_event_floors WHERE membership_epoch_id = 'ep_01065_b' AND room_id = 'rm_01065_root'`).Scan(&bobRootUpdated); err != nil {
		t.Fatalf("read Bob root floor updated_at: %v", err)
	}
	if err := tempDB.QueryRowContext(ctx, `SELECT updated_at FROM room_membership_event_floors WHERE membership_epoch_id = 'ep_01065_b' AND room_id = 'rm_01065_thread'`).Scan(&bobThreadUpdated); err != nil {
		t.Fatalf("read Bob thread floor updated_at: %v", err)
	}
	if err := tempDB.QueryRowContext(ctx, `SELECT updated_at FROM room_membership_event_floors WHERE membership_epoch_id = 'ep_01065_a' AND room_id = 'rm_01065_root'`).Scan(&aliceRootUpdated); err != nil {
		t.Fatalf("read Alice root floor updated_at: %v", err)
	}
	if !bobJoinedAt.UTC().Equal(tRejoin) {
		t.Fatalf("Bob joined_at = %v, want %v", bobJoinedAt.UTC(), tRejoin)
	}
	if !aliceJoinedAt.UTC().Equal(t0) {
		t.Fatalf("Alice joined_at = %v, want untouched %v", aliceJoinedAt.UTC(), t0)
	}
	if !bobRootUpdated.Valid || !bobRootUpdated.Time.UTC().Equal(tRejoin) {
		t.Fatalf("Bob root floor updated_at = %+v, want %v", bobRootUpdated, tRejoin)
	}
	if !bobThreadUpdated.Valid || !bobThreadUpdated.Time.UTC().Equal(tRejoin) {
		t.Fatalf("Bob thread floor updated_at = %+v, want %v", bobThreadUpdated, tRejoin)
	}
	if aliceRootUpdated.Valid {
		t.Fatalf("Alice root floor updated_at = %+v, want NULL", aliceRootUpdated)
	}

	if _, err := provider.DownTo(ctx, 1064); err != nil {
		t.Fatalf("DownTo(1064): %v", err)
	}
	var existsAfterDown bool
	if err := tempDB.QueryRowContext(ctx, `SELECT to_regclass('memory_source.subject_message_attachments') IS NOT NULL`).Scan(&existsAfterDown); err != nil {
		t.Fatalf("check subject_message_attachments after Down: %v", err)
	}
	if existsAfterDown {
		t.Fatal("subject_message_attachments still exists after DownTo(1064)")
	}
	snapAfterDown := snapshot(tempDB, false)
	for k, want := range snap01064 {
		got := snapAfterDown[k]
		if got != want {
			t.Errorf("DownTo(1064) SHA-256 drift on %s: want=%s got=%s\n--- want ---\n%s\n--- got ---\n%s",
				k, hashDef(want), hashDef(got), want, got)
		}
		t.Logf("01064 Down parity %-42s sha256=%s", k, hashDef(got))
	}

	if _, err := provider.UpTo(ctx, 1065); err != nil {
		t.Fatalf("UpTo(1065) #2: %v", err)
	}
	snap01065Second := snapshot(tempDB, true)
	for k, want := range snap01065First {
		got := snap01065Second[k]
		if got != want {
			t.Errorf("Re-UpTo(1065) SHA-256 drift on %s: want=%s got=%s\n--- want ---\n%s\n--- got ---\n%s",
				k, hashDef(want), hashDef(got), want, got)
		}
		t.Logf("01065 Re-Up parity %-42s sha256=%s", k, hashDef(got))
	}
}
