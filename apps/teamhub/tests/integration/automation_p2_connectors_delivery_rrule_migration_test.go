//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// TestAutomationP2ConnectorsDeliveryRRuleMigrationDownGuards verifies migration
// 01013 + 01014 Up/Down semantics against real PostgreSQL 17:
//   - 01013 Down fails closed when active managed OAuth webhooks, pending
//     cleanups, external delivery rows, undelivered pending wakes, or
//     routine_runs with external delivery state remain (even after the parent
//     room_reminders row was edited back to local room delivery).
//   - Once all P2 artifacts are drained, 01014 + 01013 Down succeeds cleanly
//     and re-applying 01013 + 01014 Up succeeds cleanly.
func TestAutomationP2ConnectorsDeliveryRRuleMigrationDownGuards(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "auto_p2_rrule_down_guard")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 1014); err != nil {
		t.Fatalf("goose UpTo 1014: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	// Seed minimal tenant, account, actor, room, connection, and local routine.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.accounts (id, password_hash, email)
		VALUES ('acc_mig1009', 'hash', 'mig1009@example.com');
		INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id)
		VALUES ('act_mig1009', 'ten_mig1009', 'human', 'Mig 1009', 'acc_mig1009');
		INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id)
		VALUES ('room_mig1009', 'ten_mig1009', 'Mig Room', 'act_mig1009');
		INSERT INTO public.external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status)
		VALUES ('conn_mig1009', 'acc_mig1009', 'github', 'up_mig1009', 'gh_u1', 'mig-gh', 'active');
		INSERT INTO public.room_reminders (
			id, tenant_id, room_id, name, instruction, cadence_kind, timezone,
			hour, minute, enabled, next_run_at, created_by_actor_id, results_to_mode
		) VALUES (
			'rem_mig1009', 'ten_mig1009', 'room_mig1009', 'Local Routine', 'Check status',
			'daily', 'UTC', 9, 0, true, now() + interval '1 hour', 'act_mig1009', 'room'
		);
	`); err != nil {
		t.Fatalf("seed baseline rows: %v", err)
	}

	assertDownBlocked := func(label, wantErrSubstr string) {
		t.Helper()
		_, err := provider.DownTo(ctx, 1012)
		if err == nil {
			t.Fatalf("%s: expected 01013 Down to fail closed, but it succeeded", label)
		}
		if !strings.Contains(err.Error(), wantErrSubstr) {
			t.Fatalf("%s: unexpected Down error %v, want substring %q", label, err, wantErrSubstr)
		}
		// Re-ensure 01014 is up because DownTo may have stepped down 01014 before 01013 failed.
		if _, err := provider.UpTo(ctx, 1014); err != nil {
			t.Fatalf("%s: restore UpTo 1014: %v", label, err)
		}
	}

	// Guard 1: Active managed OAuth webhook blocks Down even when no room_reminders use external features.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.webhook_endpoints (id, tenant_id, owner_actor_id, name, adapter, secret_ciphertext, enabled, managed, created_by_actor_id)
		VALUES ('wh_00000000000000000000000000001009', 'ten_mig1009', 'act_mig1009', 'Managed GH', 'github', '\x01'::bytea, true, true, 'act_mig1009');
		INSERT INTO public.managed_oauth_webhooks (id, tenant_id, owner_actor_id, provider, target_scope, external_connection_id, connection_revision, webhook_endpoint_id, remote_webhook_id)
		VALUES ('mwh_mig1009', 'ten_mig1009', 'act_mig1009', 'github', 'acme/linger', 'conn_mig1009', 1, 'wh_00000000000000000000000000001009', '999001');
	`); err != nil {
		t.Fatalf("seed managed oauth webhook: %v", err)
	}
	assertDownBlocked("active managed_oauth_webhooks", "managed OAuth webhooks exist")

	// Guard 2: Pending remote webhook cleanup blocks Down even after deleting managed_oauth_webhooks.
	if _, err := pool.Exec(ctx, `
		DELETE FROM public.managed_oauth_webhooks WHERE id = 'mwh_mig1009';
		DELETE FROM public.webhook_endpoints WHERE id = 'wh_00000000000000000000000000001009';
		INSERT INTO public.managed_oauth_webhook_cleanups (id, tenant_id, owner_actor_id, external_connection_id, upstream_connection_id, provider, target_scope, remote_webhook_id, status)
		VALUES ('mwc_mig1009', 'ten_mig1009', 'act_mig1009', 'conn_mig1009', 'up_mig1009', 'github', 'acme/linger', '999001', 'pending');
	`); err != nil {
		t.Fatalf("seed managed webhook cleanup: %v", err)
	}
	assertDownBlocked("pending managed_oauth_webhook_cleanups", "managed_oauth_webhook_cleanups exist")
	if _, err := pool.Exec(ctx, `DELETE FROM public.managed_oauth_webhook_cleanups WHERE id = 'mwc_mig1009'`); err != nil {
		t.Fatalf("clear cleanups: %v", err)
	}

	// Guard 3: routine_runs with external delivery state blocks Down even though room_reminders is local 'room'.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.routine_runs (
			id, tenant_id, room_id, routine_id, trigger_kind, status,
			results_to_mode, results_to_target, results_to_owner_actor_id, results_to_binding_snapshot, external_delivery_status
		) VALUES (
			'rrun_mig1009', 'ten_mig1009', 'room_mig1009', 'rem_mig1009', 'scheduled', 'succeeded',
			'external_channel', 'channel:C_OPS', 'act_mig1009', '{"version":1,"route_kind":"oauth_connection","provider":"slack","external_channel_id":"C_OPS"}'::jsonb, 'pending'
		);
	`); err != nil {
		t.Fatalf("seed external routine_run: %v", err)
	}
	assertDownBlocked("external routine_runs state", "routine_runs with external delivery state exist")

	// Guard 4: routine_external_deliveries row blocks Down even after routine_runs is reset to local.
	if _, err := pool.Exec(ctx, `
		UPDATE public.routine_runs
		SET results_to_mode = 'room', results_to_target = NULL, results_to_owner_actor_id = NULL, results_to_binding_snapshot = NULL, external_delivery_status = NULL
		WHERE id = 'rrun_mig1009';
		INSERT INTO public.routine_external_deliveries (
			id, tenant_id, routine_id, routine_run_id, owner_actor_id, delivery_mode, target_ref, provider, idempotency_key, status
		) VALUES (
			'red_mig1009', 'ten_mig1009', 'rem_mig1009', 'rrun_mig1009', 'act_mig1009',
			'external_channel', 'channel:C_OPS', 'slack', 'rdel:rrun_mig1009', 'pending'
		);
	`); err != nil {
		t.Fatalf("seed routine_external_deliveries: %v", err)
	}
	assertDownBlocked("routine_external_deliveries rows", "routine_external_deliveries rows exist")

	// Drain remaining P2 rows: DownTo 1012 MUST now succeed cleanly, and UpTo 1014 reapplies cleanly!
	if _, err := pool.Exec(ctx, `DELETE FROM public.routine_external_deliveries WHERE id = 'red_mig1009'`); err != nil {
		t.Fatalf("drain routine_external_deliveries: %v", err)
	}
	if _, err := provider.DownTo(ctx, 1012); err != nil {
		t.Fatalf("goose DownTo 1012 after draining P2 data: %v", err)
	}
	var tableExists bool
	if err := pool.QueryRow(ctx, `SELECT to_regclass('public.managed_oauth_webhooks') IS NOT NULL`).Scan(&tableExists); err != nil {
		t.Fatalf("check table dropped: %v", err)
	}
	if tableExists {
		t.Fatal("expected managed_oauth_webhooks to be dropped after DownTo 1012")
	}

	if _, err := provider.UpTo(ctx, 1014); err != nil {
		t.Fatalf("reapply goose UpTo 1014: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT to_regclass('public.managed_oauth_webhooks') IS NOT NULL`).Scan(&tableExists); err != nil {
		t.Fatalf("check table recreated: %v", err)
	}
	if !tableExists {
		t.Fatal("expected managed_oauth_webhooks to exist after reapply UpTo 1014")
	}
}

// TestAutomationP2MigrationBackfillsRoutineRunsResultsToMode verifies R2-P1-1
// against real PostgreSQL 17: upgrading from 01012 to 01014 preserves every
// pre-existing routine_runs row's true non-external results_to_mode ('none',
// 'thread', 'room') from its parent room_reminders row instead of coercing
// quiet ('none') runs into 'room'.
func TestAutomationP2MigrationBackfillsRoutineRunsResultsToMode(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "auto_p2_rrule_backfill_r2p11")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 1012); err != nil {
		t.Fatalf("goose UpTo 1012: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	if _, err := pool.Exec(ctx, `
		INSERT INTO public.accounts (id, password_hash, email)
		VALUES ('acc_bf1', 'hash', 'bf1@example.com');
		INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id, handle)
		VALUES
		  ('act_bf1', 'ten_bf1', 'human', 'BF Human', 'acc_bf1', NULL),
		  ('act_bf_agent', 'ten_bf1', 'agent', 'BF Agent', NULL, 'bf-agent');
		INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id)
		VALUES ('room_bf1', 'ten_bf1', 'BF Room', 'act_bf1');
		INSERT INTO public.room_reminders (
			id, tenant_id, room_id, name, instruction, cadence_kind, timezone,
			hour, minute, enabled, next_run_at, created_by_actor_id, mention_actor_id, runs_in_mode, results_to_mode
		) VALUES
		  ('rem_bf_none',   'ten_bf1', 'room_bf1', 'Quiet None',  'Stay silent', 'daily', 'UTC', 9, 0, true, now() + interval '1 hour', 'act_bf1', 'act_bf_agent', 'room',       'none'),
		  ('rem_bf_thread', 'ten_bf1', 'room_bf1', 'Thread Mode', 'Reply thread','daily', 'UTC', 9, 0, true, now() + interval '1 hour', 'act_bf1', 'act_bf_agent', 'new_thread', 'thread'),
		  ('rem_bf_room',   'ten_bf1', 'room_bf1', 'Room Mode',   'Post room',   'daily', 'UTC', 9, 0, true, now() + interval '1 hour', 'act_bf1', 'act_bf_agent', 'room',       'room');
		INSERT INTO public.routine_runs (
			id, tenant_id, room_id, routine_id, trigger_kind, status
		) VALUES
		  ('rrun_bf_none',   'ten_bf1', 'room_bf1', 'rem_bf_none',   'scheduled', 'running'),
		  ('rrun_bf_thread', 'ten_bf1', 'room_bf1', 'rem_bf_thread', 'scheduled', 'running'),
		  ('rrun_bf_room',   'ten_bf1', 'room_bf1', 'rem_bf_room',   'scheduled', 'running');
	`); err != nil {
		t.Fatalf("seed pre-01013 routines and runs: %v", err)
	}

	if _, err := provider.UpTo(ctx, 1014); err != nil {
		t.Fatalf("goose UpTo 1014: %v", err)
	}

	wantModes := map[string]string{
		"rrun_bf_none":   "none",
		"rrun_bf_thread": "thread",
		"rrun_bf_room":   "room",
	}
	for runID, want := range wantModes {
		var got string
		if err := pool.QueryRow(ctx, `SELECT coalesce(results_to_mode, '') FROM public.routine_runs WHERE id = $1`, runID).Scan(&got); err != nil {
			t.Fatalf("query backfilled results_to_mode for %s: %v", runID, err)
		}
		if got != want {
			t.Fatalf("R2-P1-1 VIOLATION: run %s backfilled results_to_mode = %q, want %q", runID, got, want)
		}
	}

	// Verify old rolling writer compatibility: inserting a routine_runs row
	// without specifying results_to_mode leaves results_to_mode NULL (not 'room')
	// so runtime queries inherit parent room_reminders.results_to_mode ('none').
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.routine_runs (id, tenant_id, room_id, routine_id, trigger_kind, status)
		VALUES ('rrun_bf_oldwriter', 'ten_bf1', 'room_bf1', 'rem_bf_none', 'scheduled', 'running')
	`); err != nil {
		t.Fatalf("insert old-writer routine_run: %v", err)
	}
	var rawMode *string
	if err := pool.QueryRow(ctx, `SELECT results_to_mode FROM public.routine_runs WHERE id = 'rrun_bf_oldwriter'`).Scan(&rawMode); err != nil {
		t.Fatalf("query old-writer results_to_mode: %v", err)
	}
	if rawMode != nil {
		t.Fatalf("R2-P1-1 VIOLATION: old-writer routine_runs defaulted results_to_mode = %q, want NULL so reader inherits parent 'none'", *rawMode)
	}
}
