//go:build integration_migration_history

package integration_test

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/demodata"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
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

	// Independently compute the expected package identity from the seeded file.
	file := skill.PackageFile{Path: "SKILL.md", SizeBytes: 1}
	for i := range file.SHA256 {
		file.SHA256[i] = 0x32
	}
	wantHash := skill.CanonicalPackageDigest([]skill.PackageFile{file})
	var canonicalPayload string
	if err := db.QueryRowContext(ctx, `
		SELECT concat_ws(
			'|',
			coalesce((SELECT string_agg(email, ',' ORDER BY email) FROM public.accounts), ''),
			coalesce((SELECT string_agg(tenant_id || ':' || owner_actor_id || ':' || rules::text, ';' ORDER BY tenant_id, owner_actor_id) FROM public.proactive_guidelines), ''),
			coalesce((SELECT string_agg(skill_id || ':' || name, ',' ORDER BY skill_id) FROM public.skills), ''),
			s.latest_manifest_id, m.state, m.package_state, m.sealed_at, encode(m.content_hash, 'hex')
		)
		FROM public.skills s
		JOIN public.skill_manifests m ON m.skill_id = s.skill_id AND m.manifest_id = s.latest_manifest_id
		WHERE s.skill_id = 'rehearsal_skill_alpha' AND s.latest_manifest_id = 'manifest_rehearsal-alpha'
		  AND m.state = 'active' AND m.package_state = 'sealed' AND m.sealed_at IS NOT NULL
		  AND m.content_hash = $1
	`, wantHash[:]).Scan(&canonicalPayload); err != nil {
		t.Fatalf("capture rehearsal digest with linked active sealed manifest and expected hash: %v", err)
	}
	sum := sha256.Sum256([]byte(canonicalPayload))
	digest.DataSHA256 = hex.EncodeToString(sum[:])
	return digest
}

func assertStableTailSchema(ctx context.Context, t *testing.T, db *sql.DB, targetVersion int64, upgraded bool) {
	t.Helper()
	// 01043 deliberately keeps the origin binding across Down. All reversible
	// tail columns must be gone before reapplying any IF NOT EXISTS statements.
	var mismatch string
	if err := db.QueryRowContext(ctx, `
		SELECT coalesce(string_agg(rel || '.' || col, ', '), '')
		FROM (VALUES
		    ('public.accounts', 'generation_language', $1::boolean),
		    ('public.personal_profile_revisions', 'language', $1),
		    ('public.proactive_pending_wakes', 'plan_item_ids', $1),
		    ('memory_index.tracking_items', 'notified_message_ids', $1),
		    ('public.agent_local_runs', 'claim_not_before', $1),
		    ('public.document_versions', 'image_width', $2::boolean),
		    ('public.document_versions', 'image_height', $2),
		    ('public.system_model_routes', 'runtime_temperature', true),
		    ('public.trust_a2a_exchanges', 'origin_room_id', true)
		) AS expected(rel, col, present)
		WHERE EXISTS (
		    SELECT 1 FROM pg_attribute
		    WHERE attrelid = rel::regclass AND attname = col AND NOT attisdropped
		) <> present
	`, upgraded, upgraded && targetVersion >= 1044).Scan(&mismatch); err != nil || mismatch != "" {
		t.Fatalf("tail column mismatch (upgraded=%v): %s err=%v", upgraded, mismatch, err)
	}
	var objectsReady bool
	if err := db.QueryRowContext(ctx, `
		SELECT (to_regclass('memory_source.meeting_summary_inputs') IS NOT NULL) = $1
		   AND (to_regclass('memory_index.tracking_item_revision_seq') IS NOT NULL) = $1
		   AND (to_regprocedure('public.agent_local_run_is_background_only(text)') IS NOT NULL) = $1
		   AND (to_regclass('public.gallery_hidden_items') IS NOT NULL) = $2
		   AND EXISTS (
		       SELECT 1 FROM pg_proc
		       WHERE pronamespace = 'public'::regnamespace AND proname = 'place_agent_inbox_input'
		         AND (pg_get_functiondef(oid) LIKE '%v_msg_fold_key%') = $1
		   )
	`, upgraded, upgraded && targetVersion >= 1044).Scan(&objectsReady); err != nil || !objectsReady {
		t.Fatalf("tail object mismatch (upgraded=%v) err=%v", upgraded, err)
	}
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

	assertStableTailSchema(ctx, t, db, targetVersion, true)
	var schemaReady bool
	if err := db.QueryRowContext(ctx, `
		SELECT to_regclass('public.work_item_acceptance') IS NOT NULL
		   AND to_regclass('public.task_budgets') IS NOT NULL
		   AND to_regclass('public.task_budget_members') IS NOT NULL
		   AND EXISTS(
		       SELECT 1 FROM pg_trigger
		       WHERE tgname = 'system_model_routes_clear_temp_on_follow' AND NOT tgisinternal
		   )
		   AND EXISTS(
		       SELECT 1 FROM pg_constraint
		       WHERE conname = 'agent_registrations_placement_check'
		         AND pg_get_constraintdef(oid) LIKE '%''dsh''%'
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
	checkData := func(db *sql.DB) {
		t.Helper()
		if got := captureStableRehearsalDigest(ctx, t, db); got != baselineDigest {
			t.Fatalf("synthetic data drift: got %+v want %+v", got, baselineDigest)
		}
	}

	// Phase 3: Capture an exact pre-upgrade PostgreSQL snapshot before running migrations > 01015.
	// Using PostgreSQL's native TEMPLATE snapshot guarantees deterministic rollback parity
	// across PostgreSQL server versions without host pg_dump version-skew failures.
	preUpgradeSnapshotURL := snapshotDatabaseFromTemplate(ctx, t, databaseURL, "stable_v090_snap")

	// Phase 4: Upgrade v0.9.0 (01015) -> HEAD (01043+) and verify idempotency.
	if err := migrations.Up(ctx, databaseURL); err != nil {
		t.Fatalf("upgrade v0.9.0 -> HEAD failed: %v", err)
	}
	db := openMigrationTestDatabase(t, databaseURL)
	checkData(db)
	if err := migrations.Up(ctx, databaseURL); err != nil {
		t.Fatalf("idempotent repeat migrations.Up failed: %v", err)
	}
	assertUpgradedSchemaInvariants(ctx, t, db, syntheticRules, targetVersion)
	checkData(db)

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
	assertStableTailSchema(ctx, t, db, targetVersion, false)
	checkData(db)
	_, err = provider.DownTo(ctx, stableForwardOnlyBarrier-1)
	var partial *goose.PartialError
	var pgErr *pgconn.PgError
	if !errors.As(err, &partial) || partial.Failed.Source.Version != stableForwardOnlyBarrier ||
		!errors.As(err, &pgErr) || pgErr.Code != "P0001" {
		t.Fatalf("expected PostgreSQL P0001 at forward-only migration %d, got err=%v", stableForwardOnlyBarrier, err)
	}
	if version, err := provider.GetDBVersion(ctx); err != nil || version != stableForwardOnlyBarrier {
		t.Fatalf("blocked rollback left version=%d, want %d, err=%v", version, stableForwardOnlyBarrier, err)
	}
	assertStableTailSchema(ctx, t, db, targetVersion, false)
	checkData(db)
	if err := migrations.Up(ctx, databaseURL); err != nil {
		t.Fatalf("re-upgrade after tail rollback failed: %v", err)
	}
	assertUpgradedSchemaInvariants(ctx, t, db, syntheticRules, targetVersion)
	checkData(db)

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
	checkData(restoredDB)

	if err := migrations.Up(ctx, restoreURL); err != nil {
		t.Fatalf("re-upgrade from restored v0.9.0 snapshot failed: %v", err)
	}
	checkData(restoredDB)
	if err := migrations.Up(ctx, restoreURL); err != nil {
		t.Fatalf("repeat idempotent upgrade after snapshot restore failed: %v", err)
	}
	assertUpgradedSchemaInvariants(ctx, t, restoredDB, syntheticRules, targetVersion)
	checkData(restoredDB)
	t.Logf("PASS: v0.9.0 (%d) -> HEAD (%d) upgrade, tail rollback/forward-only barrier, snapshot restore rollback, and re-upgrade verified (sha256=%s)",
		stableV090MigrationVersion, targetVersion, fmt.Sprintf("%.16s", baselineDigest.DataSHA256))
}
