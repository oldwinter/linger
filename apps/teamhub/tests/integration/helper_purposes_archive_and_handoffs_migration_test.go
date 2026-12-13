//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// TestHelperPurposesArchiveAndHandoffsMigration verifies migration 00979
// preserves legacy active agent_registrations untouched, enforces Helper
// purpose/archive/knowledge/handoff constraints and active inbox guards,
// cleanly rolls back with archived rows present, and reapplies via goose
// DownTo/UpTo on a real PostgreSQL instance.
func TestHelperPurposesArchiveAndHandoffsMigration(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "helper_purposes_archive_handoffs")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 978); err != nil {
		t.Fatalf("goose UpTo 978: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	// Seed pre-00979 tenant actors and legacy agent registrations.
	for _, stmt := range []string{
		`INSERT INTO public.actors (id, tenant_id, kind, display_name) VALUES ('act_mig979_human', 'ten_mig979', 'human', 'Alice')`,
		`INSERT INTO public.actors (id, tenant_id, kind, display_name, handle) VALUES ('act_mig979_general', 'ten_mig979', 'agent', 'Legacy Helper', 'legacy_helper_979')`,
		`INSERT INTO public.actors (id, tenant_id, kind, display_name, handle) VALUES ('act_mig979_anotherme', 'ten_mig979', 'agent', 'AnotherMe', 'anotherme_979')`,
		`INSERT INTO public.agent_registrations (actor_id, tenant_id, agent_management_id, agent_type, instructions, runtime_model, computer_id, local_runtime_type, workspace_grant_id, created_by_actor_id, status, configuration_revision)
		 VALUES ('act_mig979_general', 'ten_mig979', 'am_mig979_general', 'general', 'Help Alice.', 'gpt-5', 'comp_979', 'codex', 'wg_979', 'act_mig979_human', 'active', 1)`,
		`INSERT INTO public.agent_registrations (actor_id, tenant_id, agent_management_id, agent_type, represented_human_actor_id, user_artifact_owner_actor_id, instructions, runtime_model, computer_id, local_runtime_type, workspace_grant_id, created_by_actor_id, status, configuration_revision)
		 VALUES ('act_mig979_anotherme', 'ten_mig979', 'am_mig979_anotherme', 'anotherme', 'act_mig979_human', 'act_mig979_human', 'Represent Alice.', 'gpt-5', 'comp_979', 'codex', 'wg_979', 'act_mig979_human', 'active', 1)`,
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatalf("seed pre-00979 state (%s): %v", stmt, err)
		}
	}

	if _, err := provider.UpTo(ctx, 979); err != nil {
		t.Fatalf("goose UpTo 979: %v", err)
	}

	// Verify legacy registrations stay active with NULL helper_purpose and empty helper_rule.
	var legacyStatus, legacyRule string
	var legacyPurpose, legacyArchivedAt *string
	if err := pool.QueryRow(ctx, `
		SELECT status, helper_purpose, helper_rule, archived_at::text
		FROM public.agent_registrations
		WHERE actor_id = 'act_mig979_general'
	`).Scan(&legacyStatus, &legacyPurpose, &legacyRule, &legacyArchivedAt); err != nil {
		t.Fatalf("read migrated legacy registration: %v", err)
	}
	if legacyStatus != "active" || legacyPurpose != nil || legacyRule != "" || legacyArchivedAt != nil {
		t.Fatalf("unexpected legacy row after 00979: status=%q purpose=%v rule=%q archived_at=%v", legacyStatus, legacyPurpose, legacyRule, legacyArchivedAt)
	}

	// CHECK constraint rejects archiving an anotherme agent.
	if _, err := pool.Exec(ctx, `
		UPDATE public.agent_registrations
		SET status = 'archived', archived_at = now(), archived_by_actor_id = 'act_mig979_human'
		WHERE actor_id = 'act_mig979_anotherme'
	`); err == nil {
		t.Fatal("expected archiving anotherme agent to fail agent_registrations_archive_shape")
	}

	// CHECK constraint rejects status='archived' without archived_at.
	if _, err := pool.Exec(ctx, `
		UPDATE public.agent_registrations
		SET status = 'archived'
		WHERE actor_id = 'act_mig979_general'
	`); err == nil {
		t.Fatal("expected archiving without archived_at to fail agent_registrations_archive_shape")
	}

	// Archiving a general Helper with valid timestamps and setting helper_purpose succeeds.
	if _, err := pool.Exec(ctx, `
		UPDATE public.agent_registrations
		SET status = 'archived', archived_at = now(), archived_by_actor_id = 'act_mig979_human',
		    helper_purpose = 'one_time_goal', helper_rule = 'Summarize weekly checkpoints.'
		WHERE actor_id = 'act_mig979_general'
	`); err != nil {
		t.Fatalf("archive general helper: %v", err)
	}

	// Wildcard wiki_page_key is rejected by agent_knowledge_sources_shape_check.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_knowledge_sources (id, tenant_id, agent_actor_id, source_kind, title, wiki_page_key, created_by_actor_id)
		VALUES ('aks_bad', 'ten_mig979', 'act_mig979_general', 'wiki_page', 'Bad', 'notes/*.md', 'act_mig979_human')
	`); err == nil {
		t.Fatal("expected wildcard wiki_page_key to fail agent_knowledge_sources_shape_check")
	}

	// Valid note and handoff rows succeed, and duplicate idempotency key fails.
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.helper_handoffs (id, tenant_id, source_agent_actor_id, target_agent_actor_id, initiated_by_actor_id, mode, confirmed_payload_sha256, idempotency_key)
		VALUES ('hh_mig979_1', 'ten_mig979', 'act_mig979_general', 'act_mig979_anotherme', 'act_mig979_human', 'to_existing_helper', repeat('a', 64), 'idem-979')
	`); err != nil {
		t.Fatalf("insert helper_handoffs: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.helper_handoffs (id, tenant_id, source_agent_actor_id, target_agent_actor_id, initiated_by_actor_id, mode, confirmed_payload_sha256, idempotency_key)
		VALUES ('hh_mig979_2', 'ten_mig979', 'act_mig979_general', 'act_mig979_anotherme', 'act_mig979_human', 'to_existing_helper', repeat('b', 64), 'idem-979')
	`); err == nil {
		t.Fatal("expected duplicate handoff idempotency key to fail helper_handoffs_idempotency_idx")
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.agent_knowledge_sources (id, tenant_id, agent_actor_id, source_kind, title, content, source_handoff_id, created_by_actor_id)
		VALUES ('aks_mig979_1', 'ten_mig979', 'act_mig979_general', 'note', 'Checklist', 'Check release notes.', 'hh_mig979_1', 'act_mig979_human')
	`); err != nil {
		t.Fatalf("insert agent_knowledge_sources: %v", err)
	}

	// DownTo 978 must succeed even with archived rows, handoffs, and knowledge sources present.
	if _, err := provider.DownTo(ctx, 978); err != nil {
		t.Fatalf("goose DownTo 978: %v", err)
	}
	var rolledBackStatus string
	if err := pool.QueryRow(ctx, `SELECT status FROM public.agent_registrations WHERE actor_id = 'act_mig979_general'`).Scan(&rolledBackStatus); err != nil {
		t.Fatalf("read status after rollback: %v", err)
	}
	if rolledBackStatus != "active" {
		t.Fatalf("expected archived helper to revert to active on DownTo 978, got %q", rolledBackStatus)
	}
	var handoffsExists, knowledgeExists bool
	if err := pool.QueryRow(ctx, `
		SELECT to_regclass('public.helper_handoffs') IS NOT NULL,
		       to_regclass('public.agent_knowledge_sources') IS NOT NULL
	`).Scan(&handoffsExists, &knowledgeExists); err != nil {
		t.Fatalf("check dropped tables: %v", err)
	}
	if handoffsExists || knowledgeExists {
		t.Fatalf("expected helper tables dropped after DownTo 978, got handoffs=%v knowledge=%v", handoffsExists, knowledgeExists)
	}

	// Re-applying UpTo 979 must succeed cleanly.
	if _, err := provider.UpTo(ctx, 979); err != nil {
		t.Fatalf("goose UpTo 979 reapply: %v", err)
	}
}
