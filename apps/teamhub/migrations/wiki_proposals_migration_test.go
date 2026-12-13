package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestWikiProposalsMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("00978_wiki_proposals.sql")
	if err != nil {
		t.Fatalf("read 00978_wiki_proposals.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("00978_wiki_proposals.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("00978_wiki_proposals.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"CREATE TABLE public.wiki_proposals",
		"CHECK (kind IN ('add_fact', 'update_claim', 'add_adr', 'add_runbook', 'add_idea', 'correction'))",
		"CHECK (status IN ('pending', 'accepted', 'rejected'))",
		"merged_annotation_id text NULL REFERENCES public.wiki_page_annotations(id) ON DELETE SET NULL",
		"wiki_proposals_owner_status_idx",
		"wiki_proposals_owner_page_idx",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	if !strings.Contains(downPart, "DROP TABLE public.wiki_proposals") {
		t.Error("down migration missing DROP TABLE public.wiki_proposals")
	}
}
