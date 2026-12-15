package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestEnterpriseDocumentAccessIsolationMigration(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01011_enterprise_document_access_isolation.sql")
	if err != nil {
		t.Fatalf("read 01011_enterprise_document_access_isolation.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01011_enterprise_document_access_isolation.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01011_enterprise_document_access_isolation.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2",
		"CREATE OR REPLACE FUNCTION public.resolve_human_document_access_expiry",
		"CREATE OR REPLACE FUNCTION memory_source.human_can_read_document",
		"document.owner_actor_id = principal.id",
		"document_direct_collaborators",
		"active_room_members",
		"work_item_assignments",
		"work_item_access_grants",
		"personal_wikis",
		"granted.role_rank > 0",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("Up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2",
		"CREATE OR REPLACE FUNCTION public.resolve_human_document_access_expiry",
		"CREATE OR REPLACE FUNCTION memory_source.human_can_read_document",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("Down migration missing %q", needle)
		}
	}
}
