//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"testing"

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
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.messages (id, tenant_id, room_id, author_actor_id, kind, delivery_mode, external_trigger, external_non_owner, body)
		VALUES ('msg_bad_953', 'ten_mig_953', 'room_mig_953', 'act_mig_953', 'agent_runtime', 'steer', true, true, 'bad')`); err == nil {
		t.Fatalf("expected CHECK constraint to reject external_non_owner=true with delivery_mode='steer'")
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
