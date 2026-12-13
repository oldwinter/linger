//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// TestAnotherMeCrewMigration00998 verifies migration 00998 on a real PostgreSQL instance:
// upgrading from latest main (00996), enforcing all five life_wheel template checks and
// focus_area/focus_areas constraints, clean DownTo(996) -> UpTo(998) round-trip, and fresh build.
func TestAnotherMeCrewMigration00998(t *testing.T) {
	ctx := context.Background()

	// 1. Upgrade from latest published main (00996) -> 00998 -> DownTo(996) -> UpTo(998).
	databaseURL := newEmptyDatabase(t, "another_me_crew_00998_upgrade")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 996); err != nil {
		t.Fatalf("goose UpTo 996: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	for _, stmt := range []string{
		`INSERT INTO public.actors (id, tenant_id, kind, display_name) VALUES ('act_mig998_owner', 'ten_mig998', 'human', 'Alice')`,
		`INSERT INTO public.actors (id, tenant_id, kind, display_name, handle) VALUES ('act_mig998_helper', 'ten_mig998', 'agent', 'Planner', 'planner_998')`,
		`INSERT INTO public.agent_registrations (actor_id, tenant_id, agent_management_id, agent_type, instructions, runtime_model, computer_id, local_runtime_type, workspace_grant_id, created_by_actor_id, status, configuration_revision)
		 VALUES ('act_mig998_helper', 'ten_mig998', 'am_mig998_helper', 'general', 'Help Alice.', 'gpt-5', 'comp_998', 'codex', 'wg_998', 'act_mig998_owner', 'active', 1)`,
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatalf("seed pre-00998 state (%s): %v", stmt, err)
		}
	}

	if _, err := provider.UpTo(ctx, 998); err != nil {
		t.Fatalf("goose UpTo 998: %v", err)
	}

	// Verify all five SQL template constraints accept 'life_wheel' and focus_area/focus_areas work.
	for _, stmt := range []string{
		`INSERT INTO public.crew_owner_states (tenant_id, owner_actor_id, preferred_templates) VALUES ('ten_mig998', 'act_mig998_owner', ARRAY['by_purpose','expert_panel','life_assistant','life_wheel'])`,
		`INSERT INTO public.crew_groups (id, tenant_id, owner_actor_id, group_key, name, template_kind, purpose_slot, focus_area) VALUES ('cgrp_998', 'ten_mig998', 'act_mig998_owner', 'family_grp', 'Family Circle', 'life_wheel', 'ongoing_help', 'family')`,
		`INSERT INTO public.crew_scenarios (id, tenant_id, owner_actor_id, scenario_key, name, template_kind, focus_area, group_id, entry_agent_actor_id) VALUES ('cscn_998', 'ten_mig998', 'act_mig998_owner', 'weekly_family', 'Weekly Family', 'life_wheel', 'family', 'cgrp_998', 'act_mig998_helper')`,
		`INSERT INTO public.crew_suggestions (id, tenant_id, owner_actor_id, origin, status, verdict, template_lens, recommended_template, focus_areas, matter_key, evidence_fingerprint, base_crew_version, model_used, payload_json, expires_at) VALUES ('csug_998', 'ten_mig998', 'act_mig998_owner', 'manual', 'proposed', 'propose', 'life_wheel', 'life_wheel', ARRAY['health','career','finances','growth','family','intimacy','friends','leisure'], 'wheel_998', 'fp_998', 1, 'test', '{}'::jsonb, now() + interval '1 day')`,
		`INSERT INTO public.crew_revisions (id, tenant_id, owner_actor_id, suggestion_id, base_crew_version, applied_crew_version, template_kind, summary, before_snapshot_json, after_snapshot_json, baseline_metrics_json) VALUES ('crev_998', 'ten_mig998', 'act_mig998_owner', 'csug_998', 1, 2, 'life_wheel', 'Applied life wheel', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb)`,
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatalf("insert valid 00998 row (%s): %v", stmt, err)
		}
	}

	// Verify CHECK constraints reject invalid template and focus_area values.
	for _, badStmt := range []string{
		`INSERT INTO public.crew_groups (id, tenant_id, owner_actor_id, group_key, name, template_kind, purpose_slot, focus_area) VALUES ('cgrp_bad_tpl', 'ten_mig998', 'act_mig998_owner', 'bad_tpl', 'Bad', 'not_a_template', 'ongoing_help', '')`,
		`INSERT INTO public.crew_groups (id, tenant_id, owner_actor_id, group_key, name, template_kind, purpose_slot, focus_area) VALUES ('cgrp_bad_area', 'ten_mig998', 'act_mig998_owner', 'bad_area', 'Bad', 'life_wheel', 'ongoing_help', 'not_an_area')`,
		`INSERT INTO public.crew_suggestions (id, tenant_id, owner_actor_id, origin, status, verdict, template_lens, recommended_template, focus_areas, matter_key, evidence_fingerprint, base_crew_version, model_used, payload_json, expires_at) VALUES ('csug_bad_area', 'ten_mig998', 'act_mig998_owner', 'manual', 'proposed', 'propose', 'life_wheel', 'life_wheel', ARRAY['invalid_area'], 'bad_998', 'fp_bad', 1, 'test', '{}'::jsonb, now() + interval '1 day')`,
	} {
		if _, err := pool.Exec(ctx, badStmt); err == nil {
			t.Fatalf("expected CHECK constraint failure for: %s", badStmt)
		}
	}

	// DownTo 996 cleanly drops all 10 crew tables even when populated, leaving 00996 companion state intact.
	if _, err := provider.DownTo(ctx, 996); err != nil {
		t.Fatalf("goose DownTo 996: %v", err)
	}
	var remaining int
	if err := pool.QueryRow(ctx, `
		SELECT count(*) FROM information_schema.tables
		WHERE table_schema = 'public' AND table_name LIKE 'crew_%'
	`).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 0 {
		t.Fatalf("expected 0 crew_* tables after DownTo 996, got %d", remaining)
	}

	// Re-applying UpTo 998 restores all 10 tables cleanly.
	if _, err := provider.UpTo(ctx, 998); err != nil {
		t.Fatalf("goose UpTo 998 reapply: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		SELECT count(*) FROM information_schema.tables
		WHERE table_schema = 'public' AND table_name LIKE 'crew_%'
	`).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 10 {
		t.Fatalf("expected 10 crew_* tables after reapply UpTo 998, got %d", remaining)
	}

	// 2. Fresh empty database full migration through 00998.
	freshURL := newEmptyDatabase(t, "another_me_crew_00998_fresh")
	freshDB := openMigrationTestDatabase(t, freshURL)
	freshProvider, err := goose.NewProvider(goose.DialectPostgres, freshDB, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := freshProvider.Up(ctx); err != nil {
		t.Fatalf("fresh goose Up: %v", err)
	}
	ver, err := freshProvider.GetDBVersion(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if ver != 998 {
		t.Fatalf("expected fresh DB version 998, got %d", ver)
	}
}
