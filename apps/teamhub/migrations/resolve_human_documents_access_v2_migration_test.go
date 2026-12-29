package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestResolveHumanDocumentsAccessV2Migration(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01057_resolve_human_documents_access_v2_lingerx.sql")
	if err != nil {
		t.Fatalf("read 01057_resolve_human_documents_access_v2_lingerx.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01057_resolve_human_documents_access_v2_lingerx.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01057_resolve_human_documents_access_v2_lingerx.sql missing -- +goose Up header")
	}
	if strings.Contains(upPart, "CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2") ||
		strings.Contains(upPart, "CREATE INDEX") ||
		strings.Contains(upPart, "CREATE UNIQUE INDEX") {
		t.Fatal("Up migration must not modify single-row resolve_human_document_access_v2 or add SQL indexes")
	}

	for _, needle := range []string{
		"CREATE OR REPLACE FUNCTION public.resolve_human_documents_access_v2",
		"LANGUAGE plpgsql STABLE ROWS 500",
		"public.agent_registrations",
		"public.document_direct_collaborators",
		"public.active_room_members",
		"public.work_item_assignments",
		"public.work_item_description_references",
		"public.work_item_comment_references",
		"public.work_item_access_grants",
		"public.personal_wikis",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("Up migration missing %q", needle)
		}
	}

	if !strings.Contains(downPart, "DROP FUNCTION IF EXISTS public.resolve_human_documents_access_v2(text, text[])") {
		t.Error("Down migration missing DROP FUNCTION for resolve_human_documents_access_v2")
	}
}
