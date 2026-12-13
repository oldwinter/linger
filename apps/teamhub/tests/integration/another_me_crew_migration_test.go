//go:build integration_migration_history

package integration_test

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"path"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// TestAnotherMeCrewMigration00999 verifies migration 00999 on a real PostgreSQL instance:
// upgrading from latest main (00998), enforcing all five life_wheel template checks and
// focus_area/focus_areas constraints, clean DownTo(998) -> UpTo(999) round-trip, and fresh build.
func TestAnotherMeCrewMigration00999(t *testing.T) {
	ctx := context.Background()

	// 1. Upgrade from latest published main (00998) -> 00999 -> DownTo(998) -> UpTo(999).
	databaseURL := newEmptyDatabase(t, "another_me_crew_00999_upgrade")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 998); err != nil {
		t.Fatalf("goose UpTo 998: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	for _, stmt := range []string{
		`INSERT INTO public.actors (id, tenant_id, kind, display_name) VALUES ('act_mig999_owner', 'ten_mig999', 'human', 'Alice')`,
		`INSERT INTO public.actors (id, tenant_id, kind, display_name, handle) VALUES ('act_mig999_helper', 'ten_mig999', 'agent', 'Planner', 'planner_999')`,
		`INSERT INTO public.agent_registrations (actor_id, tenant_id, agent_management_id, agent_type, instructions, runtime_model, computer_id, local_runtime_type, workspace_grant_id, created_by_actor_id, status, configuration_revision)
		 VALUES ('act_mig999_helper', 'ten_mig999', 'am_mig999_helper', 'general', 'Help Alice.', 'gpt-5', 'comp_999', 'codex', 'wg_999', 'act_mig999_owner', 'active', 1)`,
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatalf("seed pre-00999 state (%s): %v", stmt, err)
		}
	}

	if _, err := provider.UpTo(ctx, 999); err != nil {
		t.Fatalf("goose UpTo 999: %v", err)
	}

	// Verify all five SQL template constraints accept 'life_wheel' and focus_area/focus_areas work.
	for _, stmt := range []string{
		`INSERT INTO public.crew_owner_states (tenant_id, owner_actor_id, preferred_templates) VALUES ('ten_mig999', 'act_mig999_owner', ARRAY['by_purpose','expert_panel','life_assistant','life_wheel'])`,
		`INSERT INTO public.crew_groups (id, tenant_id, owner_actor_id, group_key, name, template_kind, purpose_slot, focus_area) VALUES ('cgrp_999', 'ten_mig999', 'act_mig999_owner', 'family_grp', 'Family Circle', 'life_wheel', 'ongoing_help', 'family')`,
		`INSERT INTO public.crew_scenarios (id, tenant_id, owner_actor_id, scenario_key, name, template_kind, focus_area, group_id, entry_agent_actor_id) VALUES ('cscn_999', 'ten_mig999', 'act_mig999_owner', 'weekly_family', 'Weekly Family', 'life_wheel', 'family', 'cgrp_999', 'act_mig999_helper')`,
		`INSERT INTO public.crew_suggestions (id, tenant_id, owner_actor_id, origin, status, verdict, template_lens, recommended_template, focus_areas, matter_key, evidence_fingerprint, base_crew_version, model_used, payload_json, expires_at) VALUES ('csug_999', 'ten_mig999', 'act_mig999_owner', 'manual', 'proposed', 'propose', 'life_wheel', 'life_wheel', ARRAY['health','career','finances','growth','family','intimacy','friends','leisure'], 'wheel_999', 'fp_999', 1, 'test', '{}'::jsonb, now() + interval '1 day')`,
		`INSERT INTO public.crew_revisions (id, tenant_id, owner_actor_id, suggestion_id, base_crew_version, applied_crew_version, template_kind, summary, before_snapshot_json, after_snapshot_json, baseline_metrics_json) VALUES ('crev_999', 'ten_mig999', 'act_mig999_owner', 'csug_999', 1, 2, 'life_wheel', 'Applied life wheel', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb)`,
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatalf("insert valid 00999 row (%s): %v", stmt, err)
		}
	}

	// Verify CHECK constraints reject invalid template and focus_area values.
	for _, badStmt := range []string{
		`INSERT INTO public.crew_groups (id, tenant_id, owner_actor_id, group_key, name, template_kind, purpose_slot, focus_area) VALUES ('cgrp_bad_tpl', 'ten_mig999', 'act_mig999_owner', 'bad_tpl', 'Bad', 'not_a_template', 'ongoing_help', '')`,
		`INSERT INTO public.crew_groups (id, tenant_id, owner_actor_id, group_key, name, template_kind, purpose_slot, focus_area) VALUES ('cgrp_bad_area', 'ten_mig999', 'act_mig999_owner', 'bad_area', 'Bad', 'life_wheel', 'ongoing_help', 'not_an_area')`,
		`INSERT INTO public.crew_suggestions (id, tenant_id, owner_actor_id, origin, status, verdict, template_lens, recommended_template, focus_areas, matter_key, evidence_fingerprint, base_crew_version, model_used, payload_json, expires_at) VALUES ('csug_bad_area', 'ten_mig999', 'act_mig999_owner', 'manual', 'proposed', 'propose', 'life_wheel', 'life_wheel', ARRAY['invalid_area'], 'bad_999', 'fp_bad', 1, 'test', '{}'::jsonb, now() + interval '1 day')`,
	} {
		if _, err := pool.Exec(ctx, badStmt); err == nil {
			t.Fatalf("expected CHECK constraint failure for: %s", badStmt)
		}
	}

	// DownTo 998 cleanly drops all 10 crew tables even when populated, leaving 00998 recovery state intact.
	if _, err := provider.DownTo(ctx, 998); err != nil {
		t.Fatalf("goose DownTo 998: %v", err)
	}
	var remaining int
	if err := pool.QueryRow(ctx, `
		SELECT count(*) FROM information_schema.tables
		WHERE table_schema = 'public' AND table_name LIKE 'crew_%'
	`).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 0 {
		t.Fatalf("expected 0 crew_* tables after DownTo 998, got %d", remaining)
	}

	// Re-applying UpTo 999 restores all 10 tables cleanly.
	if _, err := provider.UpTo(ctx, 999); err != nil {
		t.Fatalf("goose UpTo 999 reapply: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		SELECT count(*) FROM information_schema.tables
		WHERE table_schema = 'public' AND table_name LIKE 'crew_%'
	`).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 10 {
		t.Fatalf("expected 10 crew_* tables after reapply UpTo 999, got %d", remaining)
	}

	// 2. Fresh empty database full migration through the highest available migration (>= 999),
	//    never hardcoding an upper cap that would break when future migrations (e.g. 01000) land.
	freshURL := newEmptyDatabase(t, "another_me_crew_00999_fresh")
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
	var maxVersion int64
	for _, src := range freshProvider.ListSources() {
		if src.Version > maxVersion {
			maxVersion = src.Version
		}
	}
	if maxVersion < 999 || ver != maxVersion {
		t.Fatalf("expected fresh DB version %d (>= 999), got %d", maxVersion, ver)
	}

	// 3. Dynamic future forward migration (maxVersion + 1) on an isolated in-memory overlay must
	//    upgrade cleanly past the current directory maximum without colliding when 00999/01000 land.
	verifyDynamicFutureUpgrade := func(label string, baseFS fs.FS, expectedMinBase int64) {
		t.Helper()
		baseProbeURL := newEmptyDatabase(t, "another_me_crew_"+label+"_base")
		baseProbeDB := openMigrationTestDatabase(t, baseProbeURL)
		baseProvider, err := goose.NewProvider(goose.DialectPostgres, baseProbeDB, baseFS)
		if err != nil {
			t.Fatalf("%s base provider: %v", label, err)
		}
		var baseMax int64
		for _, src := range baseProvider.ListSources() {
			if src.Version > baseMax {
				baseMax = src.Version
			}
		}
		if baseMax < expectedMinBase {
			t.Fatalf("%s expected baseMax >= %d, got %d", label, expectedMinBase, baseMax)
		}
		nextVer := baseMax + 1
		nextName := fmt.Sprintf("%05d_future_crew_followup_noop.sql", nextVer)
		futureURL := newEmptyDatabase(t, fmt.Sprintf("another_me_crew_%s_%d", label, nextVer))
		futureDB := openMigrationTestDatabase(t, futureURL)
		overlayFS := overlayMigrationFS{
			base: baseFS,
			extra: fstest.MapFS{
				nextName: &fstest.MapFile{
					Data: []byte("-- +goose Up\nSELECT 1;\n\n-- +goose Down\nSELECT 1;\n"),
				},
			},
		}
		futureProvider, err := goose.NewProvider(goose.DialectPostgres, futureDB, overlayFS)
		if err != nil {
			t.Fatalf("%s future overlay provider: %v", label, err)
		}
		if _, err := futureProvider.UpTo(ctx, baseMax); err != nil {
			t.Fatalf("%s UpTo %d: %v", label, baseMax, err)
		}
		if _, err := futureProvider.Up(ctx); err != nil {
			t.Fatalf("%s Up past %d: %v", label, baseMax, err)
		}
		futureVer, err := futureProvider.GetDBVersion(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if futureVer != nextVer {
			t.Fatalf("%s expected future overlay DB version %d, got %d", label, nextVer, futureVer)
		}
	}

	realMigrationsFS := os.DirFS(teamHubMigrationDirectory(t))
	verifyDynamicFutureUpgrade("real_dir", realMigrationsFS, maxVersion)

	// 4. Prove the dynamic migration test stays conflict-free even after 01000 and 01001 exist.
	simExtra := fstest.MapFS{}
	existingVersions := make(map[int64]struct{})
	for _, src := range freshProvider.ListSources() {
		existingVersions[src.Version] = struct{}{}
	}
	for _, v := range []int64{1000, 1001} {
		if _, already := existingVersions[v]; !already {
			simExtra[fmt.Sprintf("%05d_simulated_future_noop.sql", v)] = &fstest.MapFile{
				Data: []byte("-- +goose Up\nSELECT 1;\n\n-- +goose Down\nSELECT 1;\n"),
			}
		}
	}
	verifyDynamicFutureUpgrade("with_1000_1001", overlayMigrationFS{base: realMigrationsFS, extra: simExtra}, 1001)
}

type overlayMigrationFS struct {
	base  fs.FS
	extra fstest.MapFS
}

func (o overlayMigrationFS) Open(name string) (fs.File, error) {
	clean := path.Clean(name)
	if f, err := o.extra.Open(clean); err == nil {
		return f, nil
	}
	return o.base.Open(clean)
}

func (o overlayMigrationFS) ReadDir(name string) ([]fs.DirEntry, error) {
	clean := path.Clean(name)
	baseEntries, err := fs.ReadDir(o.base, clean)
	if err != nil {
		return nil, err
	}
	if clean != "." {
		return baseEntries, nil
	}
	extraEntries, err := fs.ReadDir(o.extra, ".")
	if err != nil {
		return nil, err
	}
	return append(baseEntries, extraEntries...), nil
}
