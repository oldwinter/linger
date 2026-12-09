package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestWikiGardenPublishAndSnapshotsMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("00962_wiki_garden_publish_and_snapshots.sql")
	if err != nil {
		t.Fatalf("read 00962_wiki_garden_publish_and_snapshots.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("00962_wiki_garden_publish_and_snapshots.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("00962_wiki_garden_publish_and_snapshots.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"ADD COLUMN IF NOT EXISTS publish_approved boolean NOT NULL DEFAULT false",
		"CREATE INDEX IF NOT EXISTS wiki_page_display_states_publish_approved_idx",
		"CREATE TABLE IF NOT EXISTS public.wiki_garden_snapshots",
		"token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32)",
		"guide_enabled boolean NOT NULL DEFAULT false",
		"CREATE TABLE IF NOT EXISTS public.wiki_garden_snapshot_pages",
		"PRIMARY KEY (snapshot_id, page_key)",
		"UNIQUE (snapshot_id, slug)",
		"ON DELETE CASCADE",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP TABLE IF EXISTS public.wiki_garden_snapshot_pages",
		"DROP TABLE IF EXISTS public.wiki_garden_snapshots",
		"DROP INDEX IF EXISTS public.wiki_page_display_states_publish_approved_idx",
		"DROP COLUMN IF EXISTS publish_approved",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}

	// Ensure memory_source view is NOT modified to expose or write publish_approved.
	if strings.Contains(upPart, "memory_source") {
		t.Fatal("migration must not expose publish_approved through memory_source views")
	}
}
