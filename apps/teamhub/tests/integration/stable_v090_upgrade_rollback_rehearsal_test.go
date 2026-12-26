//go:build integration_migration_history

package integration_test

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/demodata"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
)

const (
	stableV090MigrationVersion  int64 = 1015
	stableForwardOnlyBarrier    int64 = 1035
	stableMinimumUpgradedSchema int64 = 1043
)

type stableRehearsalDigest struct {
	AccountsCount   int
	ActorsCount     int
	RoomsCount      int
	GuidelinesCount int
	SkillsCount     int
	DataSHA256      string
}

func openUnmanagedMigrationDB(t *testing.T, databaseURL string) *sql.DB {
	t.Helper()
	config, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		t.Fatalf("parse isolated migration-test database URL: %v", err)
	}
	return stdlib.OpenDB(*config)
}

func rehearsalDatabaseNameFromURL(t *testing.T, rawURL string) string {
	t.Helper()
	config, err := pgx.ParseConfig(rawURL)
	if err != nil {
		t.Fatalf("parse database URL: %v", err)
	}
	return config.Database
}

func snapshotDatabaseFromTemplate(ctx context.Context, t *testing.T, sourceURL, purpose string) string {
	t.Helper()
	control, err := integrationDatabaseSuite.testControlPool(ctx)
	if err != nil {
		t.Fatalf("acquire test control pool: %v", err)
	}
	sourceName := rehearsalDatabaseNameFromURL(t, sourceURL)
	snapshotName, err := randomDatabaseName(purpose)
	if err != nil {
		t.Fatalf("allocate snapshot database name: %v", err)
	}
	integrationDatabaseSuite.registerDatabase(snapshotName)
	if err := createDatabase(ctx, control, snapshotName, sourceName); err != nil {
		t.Fatalf("create database snapshot %s from template %s: %v", snapshotName, sourceName, err)
	}
	snapshotURL, err := databaseURL(testControlDatabaseURL(), snapshotName)
	if err != nil {
		t.Fatalf("build snapshot database URL: %v", err)
	}
	registerDatabaseCleanup(t, snapshotURL)
	return snapshotURL
}

func captureStableRehearsalDigest(ctx context.Context, t *testing.T, db *sql.DB) stableRehearsalDigest {
	t.Helper()
	var digest stableRehearsalDigest
	if err := db.QueryRowContext(ctx, `
		SELECT
			(SELECT count(*) FROM public.accounts),
			(SELECT count(*) FROM public.actors),
			(SELECT count(*) FROM public.rooms),
			(SELECT count(*) FROM public.proactive_guidelines),
			(SELECT count(*) FROM public.skills)
	`).Scan(
		&digest.AccountsCount,
		&digest.ActorsCount,
		&digest.RoomsCount,
		&digest.GuidelinesCount,
		&digest.SkillsCount,
	); err != nil {
		t.Fatalf("capture rehearsal row counts: %v", err)
	}

	var canonicalPayload string
	if err := db.QueryRowContext(ctx, `
		SELECT concat_ws(
			'|',
			coalesce((SELECT string_agg(email, ',' ORDER BY email) FROM public.accounts), ''),
			coalesce((SELECT string_agg(tenant_id || ':' || owner_actor_id || ':' || rules::text, ';' ORDER BY tenant_id, owner_actor_id) FROM public.proactive_guidelines), ''),
			coalesce((SELECT string_agg(skill_id || ':' || name, ',' ORDER BY skill_id) FROM public.skills), '')
		)
	`).Scan(&canonicalPayload); err != nil {
		t.Fatalf("capture rehearsal canonical digest: %v", err)
	}
	sum := sha256.Sum256([]byte(canonicalPayload))
	digest.DataSHA256 = hex.EncodeToString(sum[:])
	return digest
}

func assertUpgradedSchemaInvariants(ctx context.Context, t *testing.T, db *sql.DB, expectedRules string, targetVersion int64) {
	t.Helper()
	version, err := goose.GetDBVersionContext(ctx, db)
	if err != nil {
		t.Fatalf("read upgraded goose version: %v", err)
	}
	if version != targetVersion || version < stableMinimumUpgradedSchema {
		t.Fatalf("upgraded goose version=%d, want HEAD %d (minimum %d)", version, targetVersion, stableMinimumUpgradedSchema)
	}

	var preserved bool
	if err := db.QueryRowContext(ctx, `
		SELECT rules = $1::jsonb AND
		       proactive_mandate_in_force(tenant_id, owner_actor_id, 'pr_v090rehearsal000000000000000001', 'create_and_delegate')
		FROM public.proactive_guidelines
		WHERE tenant_id = 'tenant_acme' AND owner_actor_id = 'actor_acme_alice'
	`, expectedRules).Scan(&preserved); err != nil || !preserved {
		t.Fatalf("synthetic v0.9.0 guidelines/mandate preserved=%v err=%v", preserved, err)
	}

	var schemaReady bool
	if err := db.QueryRowContext(ctx, `
		SELECT to_regclass('public.work_item_acceptance') IS NOT NULL
		   AND to_regclass('public.task_budgets') IS NOT NULL
		   AND to_regclass('public.task_budget_members') IS NOT NULL
		   AND EXISTS(
		       SELECT 1 FROM information_schema.columns
		       WHERE table_schema = 'public' AND table_name = 'system_model_routes' AND column_name = 'runtime_temperature'
		   )
		   AND EXISTS(
		       SELECT 1 FROM information_schema.columns
		       WHERE table_schema = 'public' AND table_name = 'agent_local_runs' AND column_name = 'claim_not_before'
		   )
		   AND EXISTS(
		       SELECT 1 FROM information_schema.columns
		       WHERE table_schema = 'public' AND table_name = 'trust_a2a_exchanges' AND column_name = 'origin_room_id'
		   )
		   AND EXISTS(
		       SELECT 1 FROM pg_trigger
		       WHERE tgname = 'system_model_routes_clear_temp_on_follow' AND NOT tgisinternal
		   )
		   AND EXISTS(
		       SELECT 1 FROM pg_constraint
		       WHERE conname = 'agent_registrations_placement_check'
		         AND pg_get_constraintdef(oid) LIKE '%''dsh''%'
		   )
		   AND EXISTS(
		       SELECT 1 FROM pg_proc
		       WHERE proname = 'place_agent_inbox_input'
		         AND pg_get_functiondef(oid) LIKE '%v_msg_fold_key%'
		   )
	`).Scan(&schemaReady); err != nil || !schemaReady {
		t.Fatalf("post-v0.9.0 upgraded schema invariants ready=%v err=%v", schemaReady, err)
	}
}

func TestStableV090UpgradeAndRollbackRehearsal(t *testing.T) {
	ctx := t.Context()
	migrationDir := teamHubMigrationDirectory(t)
	databaseURL := newEmptyDatabase(t, "stable_v090")

	// Phase 1: Establish exact v0.9.0 stable baseline schema (migration 01015).
	seedDB := openUnmanagedMigrationDB(t, databaseURL)
	seedProvider, err := goose.NewProvider(goose.DialectPostgres, seedDB, os.DirFS(migrationDir))
	if err != nil {
		_ = seedDB.Close()
		t.Fatalf("create goose provider: %v", err)
	}
	if _, err := seedProvider.UpTo(ctx, stableV090MigrationVersion); err != nil {
		_ = seedDB.Close()
		t.Fatalf("prepare v0.9.0 schema at %d: %v", stableV090MigrationVersion, err)
	}
	// Use the checkout's migration inventory, independent of the embedded SQL
	// applied by migrations.Up. The floor alone cannot prove we reached HEAD.
	sources := seedProvider.ListSources()
	targetVersion := sources[len(sources)-1].Version
	v090Version, err := goose.GetDBVersionContext(ctx, seedDB)
	if err != nil || v090Version != stableV090MigrationVersion {
		_ = seedDB.Close()
		t.Fatalf("v0.9.0 baseline version=%d want=%d err=%v", v090Version, stableV090MigrationVersion, err)
	}

	// Phase 2: Seed 100% synthetic, desensitized production-shaped state.
	if err := demodata.SeedIdentities(ctx, databaseURL); err != nil {
		_ = seedDB.Close()
		t.Fatalf("seed synthetic identities at v0.9.0: %v", err)
	}
	syntheticRules := `[{"id":"pr_v090rehearsal000000000000000001","text":"Synthetic stable catch-up rehearsal rule.","status":"active","pinned":true,"source":"human","mandate":"create_and_delegate"}]`
	if _, err := seedDB.ExecContext(ctx, `
		INSERT INTO public.proactive_guidelines(tenant_id, owner_actor_id, version, rules, deleted_rules, clues)
		VALUES('tenant_acme', 'actor_acme_alice', 1, $1::jsonb, '[]', '[]')
	`, syntheticRules); err != nil {
		_ = seedDB.Close()
		t.Fatalf("seed synthetic proactive guidelines: %v", err)
	}
	if _, err := seedDB.ExecContext(ctx, `
		INSERT INTO public.skills(skill_id, owner_kind, name, default_agent_types, access_scope)
		VALUES('rehearsal_skill_alpha', 'platform', 'rehearsal-alpha', '{general}', 'platform');
		INSERT INTO public.skill_manifests(manifest_id, skill_id, manifest_version, description, config_schema, content_hash, file_count, size_bytes)
		SELECT 'manifest_' || name, skill_id, '1.0.0', 'Synthetic v0.9.0 rehearsal skill', '{}',
		       sha256(convert_to('teamhub.skill-package.v1', 'UTF8') || decode('00', 'hex') ||
		              int8send(8::bigint) || convert_to('SKILL.md', 'UTF8') ||
		              int8send(1::bigint) || decode(repeat('32', 32), 'hex')), 1, 1
		FROM public.skills
		WHERE skill_id = 'rehearsal_skill_alpha';
		UPDATE public.skill_manifests
		SET files = jsonb_build_array(jsonb_build_object(
		        'path', 'SKILL.md', 'media_type', 'text/markdown', 'size_bytes', 1,
		        'sha256', repeat('32', 32), 'object_key', skill_id || '/SKILL.md')),
		    package_state = 'sealed',
		    sealed_at = now()
		WHERE skill_id = 'rehearsal_skill_alpha';
		UPDATE public.skills
		SET latest_manifest_id = 'manifest_rehearsal-alpha'
		WHERE skill_id = 'rehearsal_skill_alpha';
	`); err != nil {
		_ = seedDB.Close()
		t.Fatalf("seed synthetic skills fixture: %v", err)
	}

	baselineDigest := captureStableRehearsalDigest(ctx, t, seedDB)
	if err := seedDB.Close(); err != nil {
		t.Fatalf("close seed connection before pre-upgrade snapshot: %v", err)
	}
	if baselineDigest.AccountsCount == 0 || baselineDigest.GuidelinesCount != 1 || baselineDigest.SkillsCount != 1 {
		t.Fatalf("unexpected synthetic v0.9.0 baseline counts: %+v", baselineDigest)
	}

	// Phase 3: Capture an exact pre-upgrade PostgreSQL snapshot before running migrations > 01015.
	// Using PostgreSQL's native TEMPLATE snapshot guarantees deterministic rollback parity
	// across PostgreSQL server versions without host pg_dump version-skew failures.
	preUpgradeSnapshotURL := snapshotDatabaseFromTemplate(ctx, t, databaseURL, "stable_v090_snap")

	// Phase 4: Upgrade v0.9.0 (01015) -> HEAD (01043+) and verify idempotency.
	if err := migrations.Up(ctx, databaseURL); err != nil {
		t.Fatalf("upgrade v0.9.0 -> HEAD failed: %v", err)
	}
	if err := migrations.Up(ctx, databaseURL); err != nil {
		t.Fatalf("idempotent repeat migrations.Up failed: %v", err)
	}
	db := openMigrationTestDatabase(t, databaseURL)
	assertUpgradedSchemaInvariants(ctx, t, db, syntheticRules, targetVersion)
	upgradedDigest := captureStableRehearsalDigest(ctx, t, db)
	if upgradedDigest != baselineDigest {
		t.Fatalf("synthetic data mutated across v0.9.0 -> HEAD upgrade: got %+v want %+v", upgradedDigest, baselineDigest)
	}

	// Phase 5 (Rollback Path A): Verify reversible tail step-down (HEAD -> 1035),
	// fail-closed forward-only barrier at 01035, and clean forward recovery back to HEAD.
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(migrationDir))
	if err != nil {
		t.Fatalf("create upgraded goose provider: %v", err)
	}
	if _, err := provider.DownTo(ctx, stableForwardOnlyBarrier); err != nil {
		t.Fatalf("tail step-down HEAD -> %d failed: %v", stableForwardOnlyBarrier, err)
	}
	tailVersion, err := goose.GetDBVersionContext(ctx, db)
	if err != nil || tailVersion != stableForwardOnlyBarrier {
		t.Fatalf("tail rollback version=%d want=%d err=%v", tailVersion, stableForwardOnlyBarrier, err)
	}
	if _, err := provider.DownTo(ctx, stableForwardOnlyBarrier-1); err == nil || !strings.Contains(strings.ToLower(err.Error()), "forward-only") {
		t.Fatalf("expected forward-only guard at %d, got err=%v", stableForwardOnlyBarrier, err)
	}
	if version, err := provider.GetDBVersion(ctx); err != nil || version != stableForwardOnlyBarrier {
		t.Fatalf("blocked rollback left version=%d, want %d, err=%v", version, stableForwardOnlyBarrier, err)
	}
	if err := migrations.Up(ctx, databaseURL); err != nil {
		t.Fatalf("re-upgrade after tail rollback failed: %v", err)
	}
	assertUpgradedSchemaInvariants(ctx, t, db, syntheticRules, targetVersion)
	if recoveredDigest := captureStableRehearsalDigest(ctx, t, db); recoveredDigest != baselineDigest {
		t.Fatalf("synthetic data drifted after tail rollback + re-upgrade: got %+v want %+v", recoveredDigest, baselineDigest)
	}

	// Phase 6 (Rollback Path B): Restore pre-upgrade snapshot to a fresh isolated DB,
	// verify exact v0.9.0 (01015) schema & data parity, then re-upgrade cleanly to HEAD.
	restoreURL := snapshotDatabaseFromTemplate(ctx, t, preUpgradeSnapshotURL, "stable_v090_restore")
	restoredDB := openMigrationTestDatabase(t, restoreURL)
	restoredVersion, err := goose.GetDBVersionContext(ctx, restoredDB)
	if err != nil || restoredVersion != stableV090MigrationVersion {
		t.Fatalf("restored rollback version=%d want=%d err=%v", restoredVersion, stableV090MigrationVersion, err)
	}
	var hasPostUpgradeColumn bool
	if err := restoredDB.QueryRowContext(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM information_schema.columns
			WHERE table_schema = 'public'
			  AND ((table_name = 'trust_a2a_exchanges' AND column_name = 'origin_room_id')
			    OR (table_name = 'system_model_routes' AND column_name = 'runtime_temperature'))
		)
	`).Scan(&hasPostUpgradeColumn); err != nil || hasPostUpgradeColumn {
		t.Fatalf("restored v0.9.0 DB unexpectedly retained post-upgrade columns=%v err=%v", hasPostUpgradeColumn, err)
	}
	restoredDigest := captureStableRehearsalDigest(ctx, t, restoredDB)
	if restoredDigest != baselineDigest {
		t.Fatalf("restored v0.9.0 snapshot digest mismatch: got %+v want %+v", restoredDigest, baselineDigest)
	}

	if err := migrations.Up(ctx, restoreURL); err != nil {
		t.Fatalf("re-upgrade from restored v0.9.0 snapshot failed: %v", err)
	}
	if err := migrations.Up(ctx, restoreURL); err != nil {
		t.Fatalf("repeat idempotent upgrade after snapshot restore failed: %v", err)
	}
	assertUpgradedSchemaInvariants(ctx, t, restoredDB, syntheticRules, targetVersion)
	finalDigest := captureStableRehearsalDigest(ctx, t, restoredDB)
	if finalDigest != baselineDigest {
		t.Fatalf("final re-upgraded digest mismatch: got %+v want %+v", finalDigest, baselineDigest)
	}
	t.Logf("PASS: v0.9.0 (%d) -> HEAD (%d) upgrade, tail rollback/forward-only barrier, snapshot restore rollback, and re-upgrade verified (sha256=%s)",
		stableV090MigrationVersion, targetVersion, fmt.Sprintf("%.16s", finalDigest.DataSHA256))
}
