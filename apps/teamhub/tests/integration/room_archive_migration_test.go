//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// TestRoomArchiveMigration verifies migration 00949 adds archived_by_actor_id
// alongside migration 00947's archived_at on public.rooms, backfills any
// previously archived rows, enforces the archive shape CHECK constraint and
// actor foreign key, creates the partial index, allows archiving alongside
// soft-delete, and cleanly rolls back (leaving archived_at owned by 00947) and
// reapplies via goose Down/Up.
func TestRoomArchiveMigration(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "room_archive")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 948); err != nil {
		t.Fatalf("goose UpTo 948: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	// Seed a pre-existing archived Room (e.g., a Side Chat archived under 00947)
	// before applying 00949 so backfill behavior is covered.
	if _, err := pool.Exec(ctx, `INSERT INTO public.actors (id, tenant_id, kind, display_name) VALUES ('act_mig_949', 'ten_mig_949', 'human', 'Alice')`); err != nil {
		t.Fatalf("seed actor: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id, archived_at) VALUES ('room_mig_949_pre', 'ten_mig_949', 'Pre Archived', 'act_mig_949', now())`); err != nil {
		t.Fatalf("seed pre-archived room: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id) VALUES ('room_mig_949', 'ten_mig_949', 'Archive Mig', 'act_mig_949')`); err != nil {
		t.Fatalf("seed room: %v", err)
	}

	if _, err := provider.UpTo(ctx, 949); err != nil {
		t.Fatalf("goose UpTo 949: %v", err)
	}

	assertArchiveSchema := func(want bool, phase string) {
		t.Helper()
		var archivedAtExists bool
		if err := pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1
				FROM information_schema.columns
				WHERE table_schema = 'public'
					AND table_name = 'rooms'
					AND column_name = 'archived_at'
			)
		`).Scan(&archivedAtExists); err != nil {
			t.Fatalf("%s: check archived_at column: %v", phase, err)
		}
		if !archivedAtExists {
			t.Fatalf("%s: expected archived_at column (owned by 00947) to remain present", phase)
		}
		var archivedByExists bool
		if err := pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1
				FROM information_schema.columns
				WHERE table_schema = 'public'
					AND table_name = 'rooms'
					AND column_name = 'archived_by_actor_id'
			)
		`).Scan(&archivedByExists); err != nil {
			t.Fatalf("%s: check archived_by_actor_id column: %v", phase, err)
		}
		if archivedByExists != want {
			t.Fatalf("%s: archived_by_actor_id exists=%v want=%v", phase, archivedByExists, want)
		}
		var indexExists bool
		if err := pool.QueryRow(ctx, `SELECT to_regclass('public.rooms_tenant_archived_idx') IS NOT NULL`).Scan(&indexExists); err != nil {
			t.Fatalf("%s: check index: %v", phase, err)
		}
		if indexExists != want {
			t.Fatalf("%s: rooms_tenant_archived_idx exists=%v want=%v", phase, indexExists, want)
		}
	}

	assertArchiveSchema(true, "after UpTo 949")

	var backfilledActor string
	if err := pool.QueryRow(ctx, `SELECT archived_by_actor_id FROM public.rooms WHERE id = 'room_mig_949_pre'`).Scan(&backfilledActor); err != nil {
		t.Fatalf("query backfilled archived_by_actor_id: %v", err)
	}
	if backfilledActor != "act_mig_949" {
		t.Fatalf("backfilled archived_by_actor_id=%q want=%q", backfilledActor, "act_mig_949")
	}

	// rooms_archive_shape must reject setting only archived_at or only archived_by_actor_id.
	if _, err := pool.Exec(ctx, `UPDATE public.rooms SET archived_at = now() WHERE id = 'room_mig_949'`); err == nil {
		t.Fatal("expected CHECK constraint error when archived_at is set without archived_by_actor_id")
	}
	if _, err := pool.Exec(ctx, `UPDATE public.rooms SET archived_by_actor_id = 'act_mig_949' WHERE id = 'room_mig_949'`); err == nil {
		t.Fatal("expected CHECK constraint error when archived_by_actor_id is set without archived_at")
	}

	// Foreign key must reject unknown actor.
	if _, err := pool.Exec(ctx, `UPDATE public.rooms SET archived_at = now(), archived_by_actor_id = 'act_missing' WHERE id = 'room_mig_949'`); err == nil {
		t.Fatal("expected foreign key error for missing actor")
	}

	// Valid archive update succeeds, and subsequent soft-delete does not conflict with rooms_deletion_shape.
	if _, err := pool.Exec(ctx, `UPDATE public.rooms SET archived_at = now(), archived_by_actor_id = 'act_mig_949' WHERE id = 'room_mig_949'`); err != nil {
		t.Fatalf("valid archive update: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		UPDATE public.rooms
		SET deletion_started_at = now(),
			deletion_started_by_actor_id = 'act_mig_949',
			deleted_at = now(),
			deleted_by_actor_id = 'act_mig_949'
		WHERE id = 'room_mig_949'
	`); err != nil {
		t.Fatalf("soft-delete archived room: %v", err)
	}

	// Down cleanly removes archived_by_actor_id, constraints, and index while preserving archived_at (owned by 00947).
	if _, err := provider.DownTo(ctx, 948); err != nil {
		t.Fatalf("goose DownTo 948: %v", err)
	}
	assertArchiveSchema(false, "after DownTo 948")

	if _, err := provider.UpTo(ctx, 949); err != nil {
		t.Fatalf("reapply goose UpTo 949: %v", err)
	}
	assertArchiveSchema(true, "after reapply UpTo 949")
}
