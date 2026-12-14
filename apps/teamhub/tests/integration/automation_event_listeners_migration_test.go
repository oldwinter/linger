//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// TestAutomationEventListenersMigrationConstraintsAndSafeDown proves against
// real PostgreSQL 17:
//   - P2-02: CHECK constraints reject cadence_kind IS NULL with non-null
//     event_rules or event_owner_actor_id, reject event_listener without
//     event_owner_actor_id, and reject event_listener with precheck_command.
//   - P1-14: 01005 Down migration fails closed when active event_listener rows
//     exist (preserving all rows untouched), and cleanly rolls back + reapplies
//     when no event_listener data exists (preserving legacy daily routines).
func TestAutomationEventListenersMigrationConstraintsAndSafeDown(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "automation_event_listeners_mig")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 1004); err != nil {
		t.Fatalf("goose UpTo 1004: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	// Seed pre-01005 tenant, human actor, room, and a legacy daily routine.
	for _, stmt := range []string{
		`INSERT INTO public.actors (id, tenant_id, kind, display_name) VALUES ('act_m1005_alice', 'ten_m1005', 'human', 'Alice')`,
		`INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id) VALUES ('room_m1005', 'ten_m1005', 'General', 'act_m1005_alice')`,
		`INSERT INTO public.room_reminders (id, tenant_id, room_id, name, instruction, cadence_kind, timezone, hour, minute, next_run_at, enabled, created_by_actor_id)
		 VALUES ('rem_m1005_daily', 'ten_m1005', 'room_m1005', 'Daily Standup', 'Post standup', 'daily', 'UTC', 9, 0, now() + interval '1 day', true, 'act_m1005_alice')`,
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatalf("seed pre-01005 (%s): %v", stmt, err)
		}
	}

	if _, err := provider.UpTo(ctx, 1006); err != nil {
		t.Fatalf("goose UpTo 1006: %v", err)
	}

	// P2-02: cadence_kind IS NULL (app_listener shape) MUST reject non-null event_rules.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.room_reminders (id, tenant_id, room_id, name, instruction, cadence_kind, timezone, "trigger", event_rules, enabled, created_by_actor_id)
		VALUES ('rem_m1005_bad_null_rules', 'ten_m1005', 'room_m1005', 'Bad Null Rules', 'x', NULL, 'UTC', '[{"type":"gmail","account":"c1"}]'::jsonb, '[{"source":"webhook","event":"call"}]'::jsonb, true, 'act_m1005_alice')
	`); err == nil {
		t.Fatal("expected CHECK constraint to reject cadence_kind IS NULL with non-null event_rules")
	}

	// P2-02: cadence_kind IS NULL MUST reject non-null event_owner_actor_id.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.room_reminders (id, tenant_id, room_id, name, instruction, cadence_kind, timezone, "trigger", event_owner_actor_id, enabled, created_by_actor_id)
		VALUES ('rem_m1005_bad_null_owner', 'ten_m1005', 'room_m1005', 'Bad Null Owner', 'x', NULL, 'UTC', '[{"type":"gmail","account":"c1"}]'::jsonb, 'act_m1005_alice', true, 'act_m1005_alice')
	`); err == nil {
		t.Fatal("expected CHECK constraint to reject cadence_kind IS NULL with non-null event_owner_actor_id")
	}

	// P0-01: event_listener MUST reject NULL event_owner_actor_id.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.room_reminders (id, tenant_id, room_id, name, instruction, cadence_kind, timezone, event_rules, event_owner_actor_id, enabled, created_by_actor_id)
		VALUES ('rem_m1005_bad_no_owner', 'ten_m1005', 'room_m1005', 'No Owner', 'x', 'event_listener', 'UTC', '[{"source":"webhook","event":"call"}]'::jsonb, NULL, true, 'act_m1005_alice')
	`); err == nil {
		t.Fatal("expected CHECK constraint to reject event_listener without event_owner_actor_id")
	}

	// P1-05: event_listener MUST reject non-null precheck_command.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.room_reminders (id, tenant_id, room_id, name, instruction, cadence_kind, timezone, event_rules, event_owner_actor_id, precheck_command, enabled, created_by_actor_id)
		VALUES ('rem_m1005_bad_precheck', 'ten_m1005', 'room_m1005', 'With Precheck', 'x', 'event_listener', 'UTC', '[{"source":"webhook","event":"call"}]'::jsonb, 'act_m1005_alice', 'echo ok', true, 'act_m1005_alice')
	`); err == nil {
		t.Fatal("expected CHECK constraint to reject event_listener with precheck_command")
	}

	// Valid event_listener row succeeds.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.room_reminders (id, tenant_id, room_id, name, instruction, cadence_kind, timezone, event_rules, event_owner_actor_id, enabled, created_by_actor_id)
		VALUES ('rem_m1005_evt', 'ten_m1005', 'room_m1005', 'Valid Listener', 'Handle webhook', 'event_listener', 'UTC', '[{"source":"webhook","event":"call"}]'::jsonb, 'act_m1005_alice', true, 'act_m1005_alice')
	`); err != nil {
		t.Fatalf("insert valid event_listener: %v", err)
	}

	// P1-14: DownTo 1004 MUST fail closed while event_listener rows exist and leave all rows untouched.
	if _, err := provider.DownTo(ctx, 1004); err == nil {
		t.Fatal("expected DownTo 1004 to fail closed while event_listener rows exist")
	}
	var preservedCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM public.room_reminders WHERE id IN ('rem_m1005_daily', 'rem_m1005_evt')`).Scan(&preservedCount); err != nil {
		t.Fatalf("count preserved reminders after refused rollback: %v", err)
	}
	if preservedCount != 2 {
		t.Fatalf("refused Down migration must preserve all rows, got %d/2", preservedCount)
	}

	// Remove only the event_listener row (legacy daily routine remains) -> DownTo 1004 succeeds losslessly.
	if _, err := pool.Exec(ctx, `DELETE FROM public.room_reminders WHERE id = 'rem_m1005_evt'`); err != nil {
		t.Fatalf("delete event_listener row: %v", err)
	}
	if _, err := provider.DownTo(ctx, 1004); err != nil {
		t.Fatalf("goose DownTo 1004 after removing event_listener rows: %v", err)
	}

	var dailyStillPresent int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM public.room_reminders WHERE id = 'rem_m1005_daily'`).Scan(&dailyStillPresent); err != nil {
		t.Fatalf("verify daily routine preserved: %v", err)
	}
	if dailyStillPresent != 1 {
		t.Fatalf("expected legacy daily routine preserved after rollback, got %d", dailyStillPresent)
	}
	var runMsgsExists, receiptsExists bool
	if err := pool.QueryRow(ctx, `
		SELECT to_regclass('public.routine_run_messages') IS NOT NULL,
		       to_regclass('public.routine_event_listener_receipts') IS NOT NULL
	`).Scan(&runMsgsExists, &receiptsExists); err != nil {
		t.Fatalf("check dropped tables: %v", err)
	}
	if runMsgsExists || receiptsExists {
		t.Fatalf("expected new tables dropped after DownTo 1004, got runMsgs=%v receipts=%v", runMsgsExists, receiptsExists)
	}

	// Re-applying UpTo 1006 succeeds cleanly.
	if _, err := provider.UpTo(ctx, 1006); err != nil {
		t.Fatalf("goose UpTo 1006 reapply: %v", err)
	}
}
