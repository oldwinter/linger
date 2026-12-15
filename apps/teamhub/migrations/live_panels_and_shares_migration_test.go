package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestLivePanelsAndSharesMigration(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01007_live_panels_and_shares.sql")
	if err != nil {
		t.Fatalf("read 01005_live_panels_and_shares.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01005_live_panels_and_shares.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01005_live_panels_and_shares.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"ALTER TABLE public.pinned_widgets",
		"ALTER COLUMN source_room_id DROP NOT NULL",
		"ALTER COLUMN source_message_id DROP NOT NULL",
		"ADD COLUMN panel_kind text NOT NULL DEFAULT 'widget'",
		"ADD COLUMN template_kind text NOT NULL DEFAULT 'custom'",
		"ADD COLUMN dock_home boolean NOT NULL DEFAULT false",
		"ADD COLUMN dock_sidebar boolean NOT NULL DEFAULT false",
		"ADD COLUMN panel_spec_json jsonb NOT NULL DEFAULT '{}'::jsonb",
		"ADD COLUMN bound_routine_id text NULL",
		"ADD COLUMN last_refreshed_at timestamp with time zone NULL",
		"ADD COLUMN refresh_status text NOT NULL DEFAULT 'idle'",
		"ADD COLUMN refresh_error_code text NOT NULL DEFAULT ''",
		"CREATE TABLE public.live_panel_shares",
		"token_hash bytea NOT NULL UNIQUE",
		"allow_team_live_refresh boolean NOT NULL DEFAULT false",
		"ON DELETE CASCADE",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("Up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP TABLE public.live_panel_shares",
		"DROP INDEX public.pinned_widgets_bound_routine_idx",
		"DROP COLUMN panel_spec_json",
		"ALTER COLUMN source_room_id SET NOT NULL",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("Down migration missing %q", needle)
		}
	}
}
