package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestAnarlogMeetingWorkspaceMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01047_anarlog_meeting_workspace_lingerx.sql")
	if err != nil {
		t.Fatalf("read 01047_anarlog_meeting_workspace_lingerx.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01047_anarlog_meeting_workspace_lingerx.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01047_anarlog_meeting_workspace_lingerx.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"CREATE TABLE public.meeting_memos",
		"CREATE TABLE public.meeting_transcript_revisions",
		"CREATE TABLE public.meeting_speaker_bindings",
		"CREATE UNIQUE INDEX meeting_speaker_bindings_one_self_idx",
		"CREATE TABLE public.meeting_workspace_preferences",
		"CREATE TABLE public.meeting_summary_templates",
		"CREATE TABLE public.meeting_series_template_defaults",
		"CREATE TABLE public.meeting_summary_configs",
		"ADD COLUMN quick_notes_memo_fused boolean NOT NULL DEFAULT false",
		"CREATE OR REPLACE VIEW memory_source.meeting_summary_inputs",
		"owner_memo_markdown",
		"auto_summarize_meetings",
		"summary_template_sections",
		"summary_template_prompt_instructions",
		"summary_attendees",
		"CHECK (length_mode IS NULL OR length_mode IN ('concise', 'standard', 'detailed'))",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP VIEW memory_source.meeting_summary_inputs;",
		"CREATE VIEW memory_source.meeting_summary_inputs AS",
		"DROP COLUMN quick_notes_memo_fused;",
		"DROP TABLE public.meeting_summary_configs;",
		"DROP TABLE public.meeting_series_template_defaults;",
		"DROP TABLE public.meeting_summary_templates;",
		"DROP TABLE public.meeting_workspace_preferences;",
		"DROP TABLE public.meeting_speaker_bindings;",
		"DROP TABLE public.meeting_transcript_revisions;",
		"DROP TABLE public.meeting_memos;",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}
