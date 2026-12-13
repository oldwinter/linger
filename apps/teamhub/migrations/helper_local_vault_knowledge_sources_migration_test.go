package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestHelperLocalVaultKnowledgeSourcesMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("00997_helper_local_vault_knowledge_sources.sql")
	if err != nil {
		t.Fatalf("read 00997_helper_local_vault_knowledge_sources.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("00997_helper_local_vault_knowledge_sources.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("00997_helper_local_vault_knowledge_sources.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"ADD COLUMN local_computer_id text NULL",
		"ADD COLUMN local_vault_id text NULL",
		"ADD COLUMN local_vault_meta jsonb NOT NULL DEFAULT '{}'::jsonb",
		"CHECK (source_kind IN ('note', 'document', 'wiki_page', 'local_vault'))",
		"source_kind = 'local_vault'",
		"^lvlt_[A-Za-z0-9_-]{8,64}$",
		"agent_knowledge_sources_local_vault_unique_idx",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP INDEX IF EXISTS public.agent_knowledge_sources_local_vault_unique_idx",
		"DROP COLUMN IF EXISTS local_vault_meta",
		"DROP COLUMN IF EXISTS local_vault_id",
		"DROP COLUMN IF EXISTS local_computer_id",
		"CHECK (source_kind IN ('note', 'document', 'wiki_page'))",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}
