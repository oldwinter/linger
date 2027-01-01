package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestHardenDocumentAccessFunctionsMigration01061(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01061_harden_document_access_functions_lingerx.sql")
	if err != nil {
		t.Fatalf("read 01061_harden_document_access_functions_lingerx.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01061_harden_document_access_functions_lingerx.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01061_harden_document_access_functions_lingerx.sql missing -- +goose Up header")
	}

	if strings.Count(upPart, "-- +goose StatementBegin") != strings.Count(upPart, "-- +goose StatementEnd") {
		t.Fatal("01061 Up migration has unbalanced StatementBegin/StatementEnd markers")
	}
	if strings.Count(downPart, "-- +goose StatementBegin") != strings.Count(downPart, "-- +goose StatementEnd") {
		t.Fatal("01061 Down migration has unbalanced StatementBegin/StatementEnd markers")
	}

	for _, needle := range []string{
		"CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_account_id text, p_document_id text)",
		"CREATE OR REPLACE FUNCTION public.resolve_human_documents_access_v2(",
		"CREATE OR REPLACE FUNCTION public.resolve_agent_document_access_v2(",
		"access_room.parent_room_id IS NULL",
		"access_room.deleted_at IS NULL",
		"access_room.deletion_started_at IS NULL",
		"room.deleted_at IS NULL",
		"room.deletion_started_at IS NULL",
		"public.room_actor_participating(",
		"public.enterprise_memberships",
		"suppressed_room_bindings",
		"withdrawn_upload_bindings",
		"room_standalone:",
		"room_message_attachment:",
		"room_removed:",
		"document.agent_type <> 'anotherme'",
		"document.represented_human_actor_id",
		"blocked_capture_docs",
		"cap.transcript_document_id = document.id",
		"cap.document_id = document.id",
		"cap.source_audio_document_id = document.id",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("01061 Up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"CREATE OR REPLACE FUNCTION public.resolve_agent_document_access_v2(",
		"CREATE OR REPLACE FUNCTION public.resolve_human_documents_access_v2(",
		"CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_account_id text, p_document_id text)",
		"blocked_capture_docs",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("01061 Down migration missing %q", needle)
		}
	}
}
