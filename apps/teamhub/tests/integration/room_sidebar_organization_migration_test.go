//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// TestRoomSidebarOrganizationMigration verifies migration 00941 creates
// public.room_sidebar_organizations with its primary key, JSONB object CHECK
// constraint, and ON DELETE CASCADE foreign key to public.accounts, and that
// goose Down/Up cleanly drops and recreates the table.
func TestRoomSidebarOrganizationMigration(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "room_sidebar_organization")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 940); err != nil {
		t.Fatalf("goose UpTo 940: %v", err)
	}
	if _, err := provider.UpTo(ctx, 941); err != nil {
		t.Fatalf("goose UpTo 941: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	assertTableExists := func(want bool, phase string) {
		t.Helper()
		var exists bool
		if err := pool.QueryRow(ctx, `SELECT to_regclass('public.room_sidebar_organizations') IS NOT NULL`).Scan(&exists); err != nil {
			t.Fatalf("%s: check table: %v", phase, err)
		}
		if exists != want {
			t.Fatalf("%s: room_sidebar_organizations exists=%v, want %v", phase, exists, want)
		}
	}

	assertTableExists(true, "after UpTo 941")

	if _, err := pool.Exec(ctx, `INSERT INTO public.accounts (id, password_hash, email) VALUES ('acc_mig_941', 'hash', 'mig941@example.com')`); err != nil {
		t.Fatalf("seed account: %v", err)
	}

	// Non-object JSONB must violate the CHECK constraint.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.room_sidebar_organizations (account_id, tenant_id, organization)
		VALUES ('acc_mig_941', 'ten_mig_941', '[]'::jsonb)`); err == nil {
		t.Fatal("expected CHECK constraint error for array JSONB")
	}

	// Valid JSONB object succeeds and primary key rejects duplicate (account_id, tenant_id).
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.room_sidebar_organizations (account_id, tenant_id, organization)
		VALUES ('acc_mig_941', 'ten_mig_941', '{"sort_mode":"manual"}'::jsonb)`); err != nil {
		t.Fatalf("insert valid organization: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.room_sidebar_organizations (account_id, tenant_id, organization)
		VALUES ('acc_mig_941', 'ten_mig_941', '{"sort_mode":"default"}'::jsonb)`); err == nil {
		t.Fatal("expected primary key violation for duplicate (account_id, tenant_id)")
	}

	// Deleting the owning account cascades to room_sidebar_organizations.
	if _, err := pool.Exec(ctx, `DELETE FROM public.accounts WHERE id = 'acc_mig_941'`); err != nil {
		t.Fatalf("delete account: %v", err)
	}
	var remaining int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM public.room_sidebar_organizations`).Scan(&remaining); err != nil {
		t.Fatalf("count remaining rows: %v", err)
	}
	if remaining != 0 {
		t.Fatalf("expected ON DELETE CASCADE to remove rows, remaining=%d", remaining)
	}

	// Down cleanly drops the table and Up reapplies idempotently.
	if _, err := provider.DownTo(ctx, 940); err != nil {
		t.Fatalf("goose DownTo 940: %v", err)
	}
	assertTableExists(false, "after DownTo 940")

	if _, err := provider.UpTo(ctx, 941); err != nil {
		t.Fatalf("reapply goose UpTo 941: %v", err)
	}
	assertTableExists(true, "after reapply UpTo 941")
}
