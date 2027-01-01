package migrations_test

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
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
		"CREATE UNIQUE INDEX meeting_capture_segments_continuation_uniq_idx",
		"CREATE UNIQUE INDEX meeting_capture_segments_audio_doc_ver_uniq_idx",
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

// TestAnarlogMeetingLifecycleMigration01064RoundtripPostgres proves
// Up(01063) -> Up(01064) -> Down(01063) -> Up(01064) is lossless on PG17
// across every table, column, index, and memory_source view.
func TestAnarlogMeetingLifecycleMigration01064RoundtripPostgres(t *testing.T) {
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := t.Context()
	controlCfg, err := pgx.ParseConfig(controlURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	controlDB := openMigrationDB(t, controlURL)
	tempDBName := fmt.Sprintf("anarlog_01064_mig_%d", time.Now().UnixNano())
	if _, err := controlDB.ExecContext(ctx, "CREATE DATABASE "+pgx.Identifier{tempDBName}.Sanitize()); err != nil {
		t.Fatalf("create temp database %s: %v", tempDBName, err)
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = controlDB.ExecContext(cleanupCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{tempDBName}.Sanitize()+" WITH (FORCE)")
	})

	tempCfg := controlCfg.Copy()
	tempCfg.Database = tempDBName
	tempDB := stdlib.OpenDB(*tempCfg)
	t.Cleanup(func() { _ = tempDB.Close() })

	provider, err := goose.NewProvider(goose.DialectPostgres, tempDB, os.DirFS("."))
	if err != nil {
		t.Fatalf("goose.NewProvider: %v", err)
	}

	viewDef := func(db *sql.DB) string {
		t.Helper()
		var def string
		if err := db.QueryRowContext(ctx, `SELECT pg_get_viewdef('memory_source.meeting_summary_inputs'::regclass, true)`).Scan(&def); err != nil {
			t.Fatalf("pg_get_viewdef(meeting_summary_inputs): %v", err)
		}
		return def
	}

	assertCatalog01064 := func(phase string, applied bool) {
		t.Helper()
		for _, tbl := range []string{"public.meeting_pre_briefs", "public.meeting_capture_segments"} {
			var exists bool
			if err := tempDB.QueryRowContext(ctx, `SELECT to_regclass($1) IS NOT NULL`, tbl).Scan(&exists); err != nil {
				t.Fatalf("%s: check table %s: %v", phase, tbl, err)
			}
			if exists != applied {
				t.Fatalf("%s: table %s exists=%v want %v", phase, tbl, exists, applied)
			}
		}
		for _, idx := range []string{
			"public.capture_sessions_tenant_series_created_idx",
			"public.capture_sessions_audio_retention_pending_idx",
			"public.meeting_pre_briefs_owner_series_idx",
			"public.meeting_pre_briefs_owner_series_hash_idx",
			"public.meeting_capture_segments_one_active_idx",
			"public.meeting_capture_segments_continuation_uniq_idx",
			"public.meeting_capture_segments_audio_doc_ver_uniq_idx",
			"public.voice_transcript_segments_capture_segment_idx",
		} {
			var exists, valid bool
			if err := tempDB.QueryRowContext(ctx, `
				SELECT to_regclass($1) IS NOT NULL,
				       COALESCE((SELECT i.indisvalid FROM pg_index i WHERE i.indexrelid = to_regclass($1)), false)
			`, idx).Scan(&exists, &valid); err != nil {
				t.Fatalf("%s: check index %s: %v", phase, idx, err)
			}
			if exists != applied || (applied && !valid) {
				t.Fatalf("%s: index %s exists=%v valid=%v want applied=%v", phase, idx, exists, valid, applied)
			}
		}
		for _, col := range []struct {
			table, column string
		}{
			{"voice_settings", "audio_retention_policy"},
			{"meeting_workspace_preferences", "auto_prepare_meeting_briefs"},
			{"meeting_series_template_defaults", "default_folder_id"},
			{"capture_sessions", "calendar_series_id"},
			{"capture_sessions", "calendar_series_version"},
			{"capture_sessions", "calendar_series_updated_at"},
			{"voice_transcript_segments", "capture_segment_id"},
		} {
			var exists bool
			if err := tempDB.QueryRowContext(ctx, `
				SELECT EXISTS (
					SELECT 1 FROM information_schema.columns
					WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2
				)
			`, col.table, col.column).Scan(&exists); err != nil {
				t.Fatalf("%s: check column %s.%s: %v", phase, col.table, col.column, err)
			}
			if exists != applied {
				t.Fatalf("%s: column %s.%s exists=%v want %v", phase, col.table, col.column, exists, applied)
			}
		}
	}

	if _, err := provider.UpTo(ctx, 1063); err != nil {
		t.Fatalf("UpTo(1063): %v", err)
	}
	assertCatalog01064("at_01063_initial", false)
	view01063 := viewDef(tempDB)

	if _, err := provider.UpTo(ctx, 1064); err != nil {
		t.Fatalf("UpTo(1064) #1: %v", err)
	}
	assertCatalog01064("at_01064_first", true)
	view01064First := viewDef(tempDB)
	if !strings.Contains(view01064First, "effective_transcript_updated_at") {
		t.Fatalf("01064 view missing effective_transcript_updated_at:\n%s", view01064First)
	}

	if _, err := provider.DownTo(ctx, 1063); err != nil {
		t.Fatalf("DownTo(1063): %v", err)
	}
	assertCatalog01064("after_down_01063", false)
	if got := viewDef(tempDB); got != view01063 {
		t.Fatalf("DownTo(1063) view drift:\n--- want ---\n%s\n--- got ---\n%s", view01063, got)
	}

	if _, err := provider.UpTo(ctx, 1064); err != nil {
		t.Fatalf("UpTo(1064) #2: %v", err)
	}
	assertCatalog01064("at_01064_second", true)
	if got := viewDef(tempDB); got != view01064First {
		t.Fatalf("Re-UpTo(1064) view drift:\n--- want ---\n%s\n--- got ---\n%s", view01064First, got)
	}
}
