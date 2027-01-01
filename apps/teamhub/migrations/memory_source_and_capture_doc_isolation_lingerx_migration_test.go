package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestMemorySourceAndCaptureDocIsolationMigration01060(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01060_memory_source_and_capture_doc_isolation_lingerx.sql")
	if err != nil {
		t.Fatalf("read 01060_memory_source_and_capture_doc_isolation_lingerx.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01060_memory_source_and_capture_doc_isolation_lingerx.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01060_memory_source_and_capture_doc_isolation_lingerx.sql missing -- +goose Up header")
	}

	// Zero-overlap guarantee: #3428 Slice 2 (01060) must not modify #3450's agent resolver.
	if strings.Contains(upPart, "resolve_agent_document_access_v2") || strings.Contains(downPart, "resolve_agent_document_access_v2") {
		t.Fatal("01060 must not modify resolve_agent_document_access_v2 (reserved for #3450 / 01061)")
	}

	for _, needle := range []string{
		"CREATE INDEX IF NOT EXISTS idx_capture_sessions_transcript_document_id",
		"CREATE INDEX IF NOT EXISTS idx_capture_sessions_document_id",
		"CREATE INDEX IF NOT EXISTS idx_capture_sessions_source_audio_document_id",
		"CREATE OR REPLACE VIEW memory_source.finalized_meetings AS",
		"CREATE OR REPLACE VIEW memory_source.subject_recordings AS",
		"CREATE OR REPLACE VIEW memory_source.meeting_summary_inputs AS",
		"CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_account_id text, p_document_id text)",
		"CREATE OR REPLACE FUNCTION public.resolve_human_documents_access_v2(",
		"CREATE OR REPLACE FUNCTION memory_source.human_can_read_document(",
		"capture.hidden_at IS NULL",
		"access_room.parent_room_id IS NULL",
		"access_room.deletion_started_at IS NULL",
		"room.deletion_started_at IS NULL",
		"public.room_membership_event_floors",
		"public.room_member_states",
		"public.enterprise_memberships",
		"'capture.session.changed'",
		"'starting'",
		"blocked_capture_docs",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("Up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"CREATE OR REPLACE FUNCTION memory_source.human_can_read_document(",
		"CREATE OR REPLACE FUNCTION public.resolve_human_documents_access_v2(",
		"CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_account_id text, p_document_id text)",
		"CREATE OR REPLACE VIEW memory_source.meeting_summary_inputs AS",
		"CREATE OR REPLACE VIEW memory_source.subject_recordings AS",
		"CREATE OR REPLACE VIEW memory_source.finalized_meetings AS",
		"DROP INDEX IF EXISTS public.idx_capture_sessions_source_audio_document_id;",
		"DROP INDEX IF EXISTS public.idx_capture_sessions_document_id;",
		"DROP INDEX IF EXISTS public.idx_capture_sessions_transcript_document_id;",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("Down migration missing %q", needle)
		}
	}
}
