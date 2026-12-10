package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestWikiDevSourceWhitelistMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("00965_wiki_dev_source_whitelist.sql")
	if err != nil {
		t.Fatalf("read 00965_wiki_dev_source_whitelist.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("00965_wiki_dev_source_whitelist.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("00965_wiki_dev_source_whitelist.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"CREATE OR REPLACE FUNCTION public.wiki_reads_file_format",
		"'patch', 'diff', 'rej', 'orig', 'tmp'",
		"'safetensors', 'gguf'",
		"CREATE OR REPLACE FUNCTION memory_source.personal_documents",
		"WHEN item.source_key LIKE 'dev:%' THEN split_part(item.source_key, ':', 2)",
		"CREATE TABLE public.wiki_dev_source_policies",
		"CHECK (enabled_kinds <@ ARRAY['agent_report', 'github_pr', 'github_issue', 'web_clip']::text[])",
		"CHECK (max_content_bytes BETWEEN 1024 AND 4194304)",
		"CHECK (min_prose_bytes BETWEEN 0 AND 10000)",
		"PRIMARY KEY (tenant_id, owner_actor_id)",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP TABLE public.wiki_dev_source_policies",
		"CREATE OR REPLACE FUNCTION memory_source.personal_documents",
		"CREATE OR REPLACE FUNCTION public.wiki_reads_file_format",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}
