package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestCompanionClientStateMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("00996_companion_client_state.sql")
	if err != nil {
		t.Fatalf("read 00996_companion_client_state.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("00996_companion_client_state.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("00996_companion_client_state.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"ALTER TABLE public.mobile_relay_settings",
		"ALTER COLUMN enabled SET DEFAULT false",
		"CREATE TABLE IF NOT EXISTS public.companion_client_state",
		"auth_token_sealed bytea",
		"master_key_sealed bytea",
		"entitlement_token_sealed bytea",
		"CREATE TABLE IF NOT EXISTS public.companion_sync_conflicts",
		"CREATE TABLE IF NOT EXISTS public.companion_local_snapshots",
		"CHECK (kind IN ('pre_rollback', 'manual', 'sync_checkpoint'))",
		"CREATE TABLE IF NOT EXISTS public.companion_garden_deployments",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP TABLE IF EXISTS public.companion_garden_deployments",
		"DROP TABLE IF EXISTS public.companion_local_snapshots",
		"DROP TABLE IF EXISTS public.companion_sync_conflicts",
		"DROP TABLE IF EXISTS public.companion_client_state",
		"ALTER COLUMN enabled SET DEFAULT true",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}
