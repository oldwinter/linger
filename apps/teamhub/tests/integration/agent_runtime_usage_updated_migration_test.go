//go:build integration_migration_history

package integration_test

import (
	"context"
	"errors"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// TestAgentRuntimeStatusEventsUsageUpdatedMigration01000 verifies migration
// 01000 on a real PostgreSQL database: upgrading from 00999 unblocks
// usage.updated while keeping metadata constraints strict, DownTo(999) cleanly
// removes usage.updated rows with the immutability trigger restored, and
// re-applying UpTo(1000) succeeds.
func TestAgentRuntimeStatusEventsUsageUpdatedMigration01000(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "agent_runtime_usage_updated_01000")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 999); err != nil {
		t.Fatalf("goose UpTo 999: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	for _, stmt := range []string{
		`INSERT INTO public.actors (id, tenant_id, kind, display_name) VALUES ('act_mig1000_owner', 'ten_mig1000', 'human', 'Alice')`,
		`INSERT INTO public.actors (id, tenant_id, kind, display_name, handle) VALUES ('act_mig1000_agent', 'ten_mig1000', 'agent', 'Helper', 'helper_1000')`,
		`INSERT INTO public.agent_registrations (actor_id, tenant_id, agent_management_id, agent_type, instructions, runtime_model, computer_id, local_runtime_type, workspace_grant_id, created_by_actor_id, status, configuration_revision)
		 VALUES ('act_mig1000_agent', 'ten_mig1000', 'am_mig1000', 'general', 'Help Alice.', 'gpt-5', 'comp_1000', 'codex', 'wg_1000', 'act_mig1000_owner', 'active', 1)`,
		`INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id) VALUES ('room_mig1000', 'ten_mig1000', 'Migration Room', 'act_mig1000_owner')`,
		`INSERT INTO public.agent_execution_contexts (context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, room_id, room_kind, membership_epoch_id, target_residency, state_revision)
		 VALUES ('ctx_mig1000', 'ten_mig1000', 'act_mig1000_agent', 'am_mig1000', 'meta', 'room_mig1000', 'collaboration', 'mepoch_mig1000', 'active', 1)`,
		`INSERT INTO public.agent_local_runs (run_id, context_key, status, started_at, attempt_count, status_room_id)
		 VALUES ('run_mig1000', 'ctx_mig1000', 'running', clock_timestamp(), 1, 'room_mig1000')`,
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatalf("seed pre-01000 state (%s): %v", stmt, err)
		}
	}

	// Before 01000, inserting usage.updated must fail CHECK constraint.
	_, err = pool.Exec(ctx, `
		INSERT INTO public.agent_runtime_status_events
			(local_run_id, event_ordinal, command_id, event_type, payload, segment_id)
		VALUES
			('run_mig1000', 1, 'cmd-pre-1000-usage', 'usage.updated', '{"type":"usage.updated"}'::jsonb, 'seg_1')
	`)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "23514" {
		t.Fatalf("expected 23514 before 01000, got %v", err)
	}

	if _, err := provider.UpTo(ctx, 1000); err != nil {
		t.Fatalf("goose UpTo 1000: %v", err)
	}

	// After 01000, usage.updated with NULL metadata succeeds.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_runtime_status_events
			(local_run_id, event_ordinal, command_id, event_type, payload, segment_id)
		VALUES
			('run_mig1000', 1, 'cmd-post-1000-usage', 'usage.updated', '{"type":"usage.updated","final":true}'::jsonb, 'seg_1')
	`); err != nil {
		t.Fatalf("insert usage.updated after 01000: %v", err)
	}

	// Non-null metadata columns on usage.updated remain rejected.
	_, err = pool.Exec(ctx, `
		INSERT INTO public.agent_runtime_status_events
			(local_run_id, event_ordinal, command_id, event_type, payload, outcome, segment_id)
		VALUES
			('run_mig1000', 2, 'cmd-post-1000-bad', 'usage.updated', '{"type":"usage.updated"}'::jsonb, 'succeeded', 'seg_1')
	`)
	if !errors.As(err, &pgErr) || pgErr.Code != "23514" || pgErr.ConstraintName != "agent_runtime_status_events_metadata_check" {
		t.Fatalf("expected metadata_check 23514 for usage.updated with outcome, got %v", err)
	}

	// DownTo(999) cleanly removes usage.updated rows and restores constraints + immutability trigger.
	if _, err := provider.DownTo(ctx, 999); err != nil {
		t.Fatalf("goose DownTo 999: %v", err)
	}

	// Insert a valid status.changed row and confirm immutability trigger is still enabled.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_runtime_status_events
			(local_run_id, event_ordinal, command_id, event_type, payload, segment_id)
		VALUES
			('run_mig1000', 3, 'cmd-down-999-status', 'status.changed', '{"type":"status.changed","status":"working"}'::jsonb, 'seg_1')
	`); err != nil {
		t.Fatalf("insert status.changed after DownTo 999: %v", err)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM public.agent_runtime_status_events WHERE command_id = 'cmd-down-999-status'`); err == nil {
		t.Fatal("expected immutability trigger agent_runtime_status_event_guard to stay enabled after DownTo 999")
	}

	// Re-applying UpTo(1000) succeeds cleanly.
	if _, err := provider.UpTo(ctx, 1000); err != nil {
		t.Fatalf("goose UpTo 1000 reapply: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_runtime_status_events
			(local_run_id, event_ordinal, command_id, event_type, payload, segment_id)
		VALUES
			('run_mig1000', 4, 'cmd-reapply-1000-usage', 'usage.updated', '{"type":"usage.updated"}'::jsonb, 'seg_1')
	`); err != nil {
		t.Fatalf("insert usage.updated after reapply UpTo 1000: %v", err)
	}
}
