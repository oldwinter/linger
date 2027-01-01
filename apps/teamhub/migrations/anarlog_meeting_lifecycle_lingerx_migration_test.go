package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestAnarlogMeetingLifecycleMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01064_anarlog_meeting_lifecycle_lingerx.sql")
	if err != nil {
		t.Fatalf("read 01064_anarlog_meeting_lifecycle_lingerx.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01064_anarlog_meeting_lifecycle_lingerx.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01064_anarlog_meeting_lifecycle_lingerx.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"ADD COLUMN audio_retention_policy text NOT NULL DEFAULT 'forever'",
		"CHECK (audio_retention_policy IN ('dont_save', '1d', '3d', '7d', '30d', 'forever'))",
		"ADD COLUMN auto_prepare_meeting_briefs boolean NOT NULL DEFAULT true",
		"ADD COLUMN default_folder_id text NULL",
		"ADD COLUMN calendar_series_id text NULL",
		"ADD COLUMN calendar_series_version bigint NOT NULL DEFAULT 0",
		"ADD COLUMN calendar_series_updated_at timestamp with time zone NULL",
		"ADD COLUMN base_timeline_duration_ms bigint NULL",
		"ADD COLUMN audio_deleted_at timestamp with time zone NULL",
		"ADD COLUMN audio_deletion_last_error text NULL",
		"ADD COLUMN audio_deletion_failed_at timestamp with time zone NULL",
		"ADD COLUMN audio_deletion_next_retry_at timestamp with time zone NULL",
		"ADD COLUMN audio_deletion_attempts integer NOT NULL DEFAULT 0",
		"ADD COLUMN audio_deleted_object_keys jsonb NOT NULL DEFAULT '[]'::jsonb",
		"ADD COLUMN retranscribe_count integer NOT NULL DEFAULT 0",
		"ADD COLUMN last_retranscribed_at timestamp with time zone NULL",
		"CREATE INDEX capture_sessions_tenant_series_created_idx",
		"CREATE INDEX capture_sessions_audio_retention_pending_idx",
		"CREATE TABLE public.meeting_pre_briefs",
		"CREATE TABLE public.meeting_capture_segments",
		"CREATE UNIQUE INDEX meeting_capture_segments_one_active_idx",
		"ADD COLUMN capture_segment_id text NULL",
		"AND capture.hidden_at IS NULL",
		"AS effective_transcript_updated_at",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP VIEW memory_source.meeting_summary_inputs;",
		"AND capture.hidden_at IS NULL",
		"DROP COLUMN IF EXISTS capture_segment_id",
		"DROP TABLE IF EXISTS public.meeting_capture_segments",
		"DROP TABLE IF EXISTS public.meeting_pre_briefs",
		"DROP INDEX IF EXISTS public.capture_sessions_audio_retention_pending_idx",
		"DROP INDEX IF EXISTS public.capture_sessions_tenant_series_created_idx",
		"DROP COLUMN IF EXISTS base_timeline_duration_ms",
		"DROP COLUMN IF EXISTS calendar_series_updated_at",
		"DROP COLUMN IF EXISTS calendar_series_version",
		"DROP COLUMN IF EXISTS calendar_series_id",
		"DROP COLUMN IF EXISTS audio_deleted_at",
		"DROP COLUMN IF EXISTS audio_deletion_last_error",
		"DROP COLUMN IF EXISTS audio_deletion_next_retry_at",
		"DROP COLUMN IF EXISTS audio_deleted_object_keys",
		"DROP COLUMN IF EXISTS default_folder_id",
		"DROP COLUMN IF EXISTS auto_prepare_meeting_briefs",
		"DROP COLUMN IF EXISTS audio_retention_policy",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}
