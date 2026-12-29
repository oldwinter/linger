package migrations_test

import (
	"context"
	"fmt"
	"math"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
)

const (
	issue2333MigrationFile    = "01059_perf_hydration_sync_and_presentation_indexes.sql"
	issue2333MigrationVersion = 1059
	issue2333BaseVersion      = 1058
)

var issue2333AddedIndexes = []string{
	"public.river_job_document_text_sync_pending_idx",
	"public.messages_room_visible_created_idx",
	"public.messages_agent_runtime_mentioned_id_idx",
	"public.messages_with_attachments_id_idx",
	"public.room_events_routine_fired_idx",
	"public.room_events_routine_created_idx",
	"public.document_context_bindings_active_room_source_idx",
	"public.agent_runtime_status_events_run_type_ordinal_idx",
}

// TestPerfHydrationSyncAndPresentationIndexesMigration01059UpAndDown verifies
// non-transactional Goose directives and static DDL symmetry of migration 01059.
func TestPerfHydrationSyncAndPresentationIndexesMigration01059UpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile(issue2333MigrationFile)
	if err != nil {
		t.Fatalf("read %s: %v", issue2333MigrationFile, err)
	}
	upPart, downPart, ok := strings.Cut(string(raw), "-- +goose Down")
	if !ok {
		t.Fatalf("%s missing -- +goose Down section", issue2333MigrationFile)
	}
	if !strings.Contains(upPart, "-- +goose NO TRANSACTION") {
		t.Fatalf("%s missing -- +goose NO TRANSACTION directive before Up", issue2333MigrationFile)
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatalf("%s missing -- +goose Up header", issue2333MigrationFile)
	}

	upSQL := stripSQLComments(upPart)
	downSQL := stripSQLComments(downPart)

	for _, qualified := range issue2333AddedIndexes {
		_, name, _ := strings.Cut(qualified, ".")
		hasCreate := strings.Contains(upSQL, "CREATE INDEX CONCURRENTLY IF NOT EXISTS "+name) ||
			strings.Contains(upSQL, "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "+name)
		if !hasCreate {
			t.Errorf("01059 up migration missing CREATE [UNIQUE] INDEX CONCURRENTLY for %s", qualified)
		}
		if !strings.Contains(downSQL, "DROP INDEX CONCURRENTLY IF EXISTS "+qualified) {
			t.Errorf("01059 down migration missing DROP INDEX CONCURRENTLY for %s", qualified)
		}
	}

	if !strings.Contains(upSQL, "ON CONFLICT ((args ->> 'document_id'))") {
		t.Error("01059 up migration missing ON CONFLICT in enqueue_document_text_sync")
	}
	if !strings.Contains(upSQL, "notify_river_queue('indexing')") {
		t.Error("01059 up migration missing notify_river_queue('indexing')")
	}
	if !strings.Contains(downSQL, "WHERE NOT EXISTS") {
		t.Error("01059 down migration missing original enqueue_document_text_sync restoration")
	}
	if !strings.Contains(downSQL, "notify_river_queue('indexing')") {
		t.Error("01059 down migration missing notify_river_queue('indexing')")
	}
	restorePos := strings.Index(downSQL, "CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync")
	dropUniquePos := strings.Index(downSQL, "DROP INDEX CONCURRENTLY IF EXISTS public.river_job_document_text_sync_pending_idx")
	if restorePos < 0 || dropUniquePos < 0 || restorePos > dropUniquePos {
		t.Error("01059 down migration must restore enqueue_document_text_sync before dropping river_job_document_text_sync_pending_idx")
	}
}

// TestPerfHydrationSyncAndPresentationIndexesMigration01059DiscoveredByGoose
// verifies Goose collects version 1059.
func TestPerfHydrationSyncAndPresentationIndexesMigration01059DiscoveredByGoose(t *testing.T) {
	t.Parallel()

	collected, err := goose.CollectMigrations(".", 0, math.MaxInt64)
	if err != nil {
		t.Fatalf("goose.CollectMigrations: %v", err)
	}
	for _, m := range collected {
		if m.Version == issue2333MigrationVersion {
			return
		}
	}
	t.Fatalf("expected migration version %d in Goose migration list", issue2333MigrationVersion)
}

// TestPerfHydrationSyncAndPresentationIndexesMigration01059LivePostgresUpDownUp
// exercises real PostgreSQL Up -> DownTo(1058) -> Up idempotency including
// duplicate pending document_text.sync deduplication before creating the
// partial unique index, and verifies DownTo(1058) drops only 01059 objects.
func TestPerfHydrationSyncAndPresentationIndexesMigration01059LivePostgresUpDownUp(t *testing.T) {
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set; skipping live PostgreSQL Up->DownTo(1058)->Up check")
	}

	ctx := context.Background()
	controlCfg, err := pgx.ParseConfig(controlURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	controlDB := openMigrationDB(t, controlURL)

	tempDBName := fmt.Sprintf("issue2333_mig_%d", time.Now().UnixNano())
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

	assertIndexState := func(qualified string, want bool, phase string) {
		t.Helper()
		var exists bool
		var valid bool
		if err := tempDB.QueryRowContext(ctx, `
			SELECT to_regclass($1) IS NOT NULL,
			       COALESCE((SELECT i.indisvalid FROM pg_index i WHERE i.indexrelid = to_regclass($1)), false)
		`, qualified).Scan(&exists, &valid); err != nil {
			t.Fatalf("%s: check index %s: %v", phase, qualified, err)
		}
		if exists != want {
			t.Fatalf("%s: index %s exists=%v, want %v", phase, qualified, exists, want)
		}
		if want && !valid {
			t.Fatalf("%s: index %s exists but is invalid", phase, qualified)
		}
	}

	assertState := func(applied bool, phase string) {
		t.Helper()
		for _, idx := range issue2333AddedIndexes {
			assertIndexState(idx, applied, phase)
		}
		for _, preexisting := range []string{
			"public.messages_room_created_idx",
			"public.room_events_room_id_room_seq_key",
			"public.document_bindings_room_list_idx",
		} {
			assertIndexState(preexisting, true, phase)
		}
		var fnDef string
		if err := tempDB.QueryRowContext(ctx, `SELECT pg_get_functiondef('public.enqueue_document_text_sync(text)'::regprocedure)`).Scan(&fnDef); err != nil {
			t.Fatalf("%s: read enqueue_document_text_sync def: %v", phase, err)
		}
		if applied && !strings.Contains(fnDef, "ON CONFLICT") {
			t.Fatalf("%s: expected ON CONFLICT in enqueue_document_text_sync, got:\n%s", phase, fnDef)
		}
		if !applied && !strings.Contains(fnDef, "WHERE NOT EXISTS") {
			t.Fatalf("%s: expected WHERE NOT EXISTS in rolled-back enqueue_document_text_sync, got:\n%s", phase, fnDef)
		}
	}

	if _, err := provider.UpTo(ctx, issue2333BaseVersion); err != nil {
		t.Fatalf("goose UpTo %d: %v", issue2333BaseVersion, err)
	}
	assertState(false, "at 1058 before UpTo 1059")

	// Seed duplicate unattempted pending document_text.sync jobs plus an
	// already-attempted scheduled row for the same document_id to prove Up
	// deduplicates unattempted rows cleanly without touching attempted rows.
	if _, err := tempDB.ExecContext(ctx, `
		INSERT INTO public.river_job (kind, queue, state, args, max_attempts)
		VALUES
			('document_text.sync', 'indexing', 'available', '{"document_id":"doc_dup_1"}'::jsonb, 6),
			('document_text.sync', 'indexing', 'available', '{"document_id":"doc_dup_1"}'::jsonb, 6);
		INSERT INTO public.river_job (kind, queue, state, args, max_attempts, attempted_at, scheduled_at)
		VALUES
			('document_text.sync', 'indexing', 'scheduled', '{"document_id":"doc_dup_1"}'::jsonb, 6, now(), now() + interval '5 minutes');
	`); err != nil {
		t.Fatalf("seed duplicate document_text.sync rows: %v", err)
	}

	if _, err := provider.UpTo(ctx, issue2333MigrationVersion); err != nil {
		t.Fatalf("goose UpTo %d: %v", issue2333MigrationVersion, err)
	}
	assertState(true, "after UpTo 1059")

	var unattemptedCount, attemptedCount int
	if err := tempDB.QueryRowContext(ctx, `
		SELECT count(*) FILTER (WHERE attempted_at IS NULL),
		       count(*) FILTER (WHERE attempted_at IS NOT NULL)
		FROM public.river_job
		WHERE kind = 'document_text.sync' AND args->>'document_id' = 'doc_dup_1'
	`).Scan(&unattemptedCount, &attemptedCount); err != nil {
		t.Fatalf("count deduped rows: %v", err)
	}
	if unattemptedCount != 1 || attemptedCount != 1 {
		t.Fatalf("after 1059 dedup: unattempted=%d attempted=%d, want 1 and 1", unattemptedCount, attemptedCount)
	}

	if _, err := provider.DownTo(ctx, issue2333BaseVersion); err != nil {
		t.Fatalf("goose DownTo %d: %v", issue2333BaseVersion, err)
	}
	assertState(false, "after DownTo 1058")

	if _, err := provider.UpTo(ctx, issue2333MigrationVersion); err != nil {
		t.Fatalf("reapply goose UpTo %d: %v", issue2333MigrationVersion, err)
	}
	assertState(true, "after reapply UpTo 1059")
}
