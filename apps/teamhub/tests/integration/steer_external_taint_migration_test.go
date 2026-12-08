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

// TestHardenSteerExternalTaintAndInboxMigration verifies migration 00953 adds
// external_trigger and external_non_owner columns and CHECK constraints on
// public.messages, installs the steer safety helper functions, and cleanly
// rolls back to 00952 and reapplies via goose Down/Up.
func TestHardenSteerExternalTaintAndInboxMigration(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "steer_taint_00953")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 952); err != nil {
		t.Fatalf("goose UpTo 952: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	if _, err := provider.UpTo(ctx, 953); err != nil {
		t.Fatalf("goose UpTo 953: %v", err)
	}

	assertMigration00953State := func(want bool, phase string) {
		t.Helper()
		for _, col := range []string{"external_trigger", "external_non_owner"} {
			var exists bool
			if err := pool.QueryRow(ctx, `
				SELECT EXISTS(
					SELECT 1 FROM information_schema.columns
					WHERE table_schema = 'public' AND table_name = 'messages' AND column_name = $1
				)`, col).Scan(&exists); err != nil {
				t.Fatalf("%s: check column %s: %v", phase, col, err)
			}
			if exists != want {
				t.Fatalf("%s: messages.%s exists=%v, want %v", phase, col, exists, want)
			}
		}
		for _, fn := range []string{
			"agent_local_run_matches_inbox",
			"agent_context_active_external_taint",
			"agent_actor_can_steer_run",
		} {
			var exists bool
			if err := pool.QueryRow(ctx, `
				SELECT EXISTS(
					SELECT 1 FROM pg_proc p
					JOIN pg_namespace n ON n.oid = p.pronamespace
					WHERE n.nspname = 'public' AND p.proname = $1
				)`, fn).Scan(&exists); err != nil {
				t.Fatalf("%s: check function %s: %v", phase, fn, err)
			}
			if exists != want {
				t.Fatalf("%s: function %s exists=%v, want %v", phase, fn, exists, want)
			}
		}
	}

	assertMigration00953State(true, "after UpTo 953")

	// Verify DB CHECK constraint rejects external_non_owner=true with delivery_mode='steer'.
	if _, err := pool.Exec(ctx, `INSERT INTO public.actors (id, tenant_id, kind, display_name) VALUES ('act_mig_953', 'ten_mig_953', 'human', 'Alice')`); err != nil {
		t.Fatalf("seed actor: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id) VALUES ('room_mig_953', 'ten_mig_953', 'Mig Room', 'act_mig_953')`); err != nil {
		t.Fatalf("seed room: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, delivery_mode, external_trigger, external_non_owner)
		VALUES ('msg_bad_953', 'ten_mig_953', 'room_mig_953', 'act_mig_953', 'bad', '[{"type":"text","content":"bad"}]'::jsonb, 'agent_runtime', 'steer', true, true)`)
	if err == nil {
		t.Fatalf("expected CHECK constraint to reject external_non_owner=true with delivery_mode='steer'")
	}
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "23514" || pgErr.ConstraintName != "messages_external_non_owner_queue_check" {
		t.Fatalf("expected 23514 messages_external_non_owner_queue_check, got %v", err)
	}

	if _, err := provider.DownTo(ctx, 952); err != nil {
		t.Fatalf("goose DownTo 952: %v", err)
	}
	assertMigration00953State(false, "after DownTo 952")

	if _, err := provider.UpTo(ctx, 953); err != nil {
		t.Fatalf("goose reapply UpTo 953: %v", err)
	}
	assertMigration00953State(true, "after reapply UpTo 953")
}

// TestHardenSteerAssignmentAndRuntimePolicyMigration00955 verifies migration
// 00955 adds proactive_pending_wakes.external_trigger, updates
// place_agent_inbox_input, and cleanly rolls back to 00954 and reapplies.
func TestHardenSteerAssignmentAndRuntimePolicyMigration00955(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "steer_policy_00955")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 954); err != nil {
		t.Fatalf("goose UpTo 954: %v", err)
	}
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	if _, err := provider.UpTo(ctx, 955); err != nil {
		t.Fatalf("goose UpTo 955: %v", err)
	}

	assertCol := func(want bool, phase string) {
		t.Helper()
		var exists bool
		if err := pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM information_schema.columns
				WHERE table_schema = 'public' AND table_name = 'proactive_pending_wakes' AND column_name = 'external_trigger'
			)`).Scan(&exists); err != nil {
			t.Fatalf("%s: check proactive_pending_wakes.external_trigger: %v", phase, err)
		}
		if exists != want {
			t.Fatalf("%s: proactive_pending_wakes.external_trigger exists=%v, want %v", phase, exists, want)
		}
	}

	assertCol(true, "after UpTo 955")
	if _, err := provider.DownTo(ctx, 954); err != nil {
		t.Fatalf("goose DownTo 954: %v", err)
	}
	assertCol(false, "after DownTo 954")
	if _, err := provider.UpTo(ctx, 955); err != nil {
		t.Fatalf("goose reapply UpTo 955: %v", err)
	}
	assertCol(true, "after reapply UpTo 955")
}
