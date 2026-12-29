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
	"path/filepath"
	"slices"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/pressly/goose/v3"
	goosedb "github.com/pressly/goose/v3/database"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/demodata"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
)

const (
	stableV090MigrationVersion     int64 = 1015
	stableForwardOnlyBarrier       int64 = 1035
	stableMinimumUpgradedSchema    int64 = 1043
	stableReversibleTailCap        int64 = 1051
	stableLatestForwardOnlyBarrier int64 = 1056
)

type stableRehearsalDigest struct {
	AccountsCount   int
	ActorsCount     int
	RoomsCount      int
	GuidelinesCount int
	SkillsCount     int
	DataSHA256      string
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

type stableHistory struct {
	versions   []int64
	gallery    bool
	directives bool
	summaries  bool
}

func checkoutHistory(sources []*goose.Source) stableHistory {
	var history stableHistory
	for _, source := range sources {
		history.versions = append(history.versions, source.Version)
		switch filepath.Base(source.Path) {
		case "01044_library_image_gallery.sql":
			history.gallery = true
		case "01046_message_runtime_directives.sql":
			history.directives = true
		case "01047_activity_group_summaries_lingerx.sql":
			history.summaries = true
		}
	}
	return history
}

func (h stableHistory) head() int64 { return h.versions[len(h.versions)-1] }

// Match the checkout's actual prefix, including gaps. A matching maximum alone
// misses an intermediate migration omitted from the embedded upgrade source.
func (h stableHistory) assertApplied(ctx context.Context, t *testing.T, db *sql.DB, through int64) {
	t.Helper()
	last, found := slices.BinarySearch(h.versions, through)
	if !found {
		t.Fatalf("missing checkout migration at checkpoint %d", through)
	}
	store, err := goosedb.NewStore(goosedb.DialectPostgres, goose.TableName())
	if err != nil {
		t.Fatal(err)
	}
	rows, err := store.ListMigrations(ctx, db)
	if err != nil {
		t.Fatalf("read applied migrations: %v", err)
	}
	var got []int64
	for _, row := range rows {
		if row.IsApplied && row.Version != 0 {
			got = append(got, row.Version)
		}
	}
	slices.Sort(got)
	if want := h.versions[:last+1]; !slices.Equal(got, want) {
		t.Fatalf("migration inventory mismatch at %d: got %v want %v", through, got, want)
	}
}

func assertStableNotification(ctx context.Context, t *testing.T, db *sql.DB, upgraded bool) {
	t.Helper()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	const message = ` FROM (SELECT public.agent_inbox_notification_payload(
	    'input_stable', 'tenant_acme', 'actor_acme_official', 'room:room_rehearsal',
	    'msg_rehearsal', 1, false, true) #> '{acceptedNotification,messages,0}' AS msg) payload`
	var ok bool
	if err := tx.QueryRowContext(ctx, `SELECT msg->>'id' = 'msg_rehearsal'
	    AND NOT (msg ?| ARRAY['runtimeDirectives', 'cancelGoal'])`+message).Scan(&ok); err != nil || !ok {
		t.Fatalf("unexpected default notification after migration: %v", err)
	}
	if !upgraded {
		return
	}
	if _, err := tx.ExecContext(ctx, `UPDATE public.messages
	    SET runtime_directives = '[{"type":"sample"}]', cancel_goal = true
	    WHERE id = 'msg_rehearsal' AND runtime_directives IS NULL AND NOT cancel_goal`); err != nil {
		t.Fatal(err)
	}
	if err := tx.QueryRowContext(ctx, `SELECT msg->'runtimeDirectives' = '[{"type":"sample"}]'::jsonb
	    AND msg->'cancelGoal' = 'true'::jsonb`+message).Scan(&ok); err != nil || !ok {
		t.Fatalf("runtime notification fields missing or incorrect: %v", err)
	}
}

func assertStableSummary(ctx context.Context, t *testing.T, db *sql.DB, retained bool) {
	t.Helper()
	var ok bool
	if err := db.QueryRowContext(ctx, `
		SELECT to_regclass('public.idx_activity_group_summaries_room_updated') IS NOT NULL
		    AND count(*) = CASE WHEN $1::boolean THEN 1 ELSE 0 END
		    AND count(*) = count(*) FILTER (WHERE tenant_id = 'tenant_acme' AND room_id = 'room_rehearsal'
		        AND segment_key = 'stable' AND summary_en = 'one' AND summary_zh = 'sample')
		FROM public.activity_group_summaries
	`, retained).Scan(&ok); err != nil || !ok {
		t.Fatalf("activity summary mismatch (retained=%v): %v", retained, err)
	}
}

func assertStableTailSchema(ctx context.Context, t *testing.T, db *sql.DB, history stableHistory, upgraded bool) {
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
			    ('public.messages', 'runtime_directives', $3::boolean),
			    ('public.messages', 'cancel_goal', $3),
		    ('public.system_model_routes', 'runtime_temperature', true),
		    ('public.trust_a2a_exchanges', 'origin_room_id', true)
		) AS expected(rel, col, present)
		WHERE EXISTS (
		    SELECT 1 FROM pg_attribute
		    WHERE attrelid = rel::regclass AND attname = col AND NOT attisdropped
		) <> present
	`, upgraded, upgraded && history.gallery, upgraded && history.directives).Scan(&mismatch); err != nil || mismatch != "" {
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
	`, upgraded, upgraded && history.gallery).Scan(&objectsReady); err != nil || !objectsReady {
		t.Fatalf("tail object mismatch (upgraded=%v) err=%v", upgraded, err)
	}
	if history.directives {
		assertStableNotification(ctx, t, db, upgraded)
	}
}

func assertUpgradedSchemaInvariants(ctx context.Context, t *testing.T, db *sql.DB, expectedRules string, history stableHistory) {
	t.Helper()
	targetVersion := history.head()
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

	assertStableTailSchema(ctx, t, db, history, true)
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
	seedDB := openMigrationTestDatabase(t, databaseURL)
	seedProvider, err := goose.NewProvider(goose.DialectPostgres, seedDB, os.DirFS(migrationDir))
	if err != nil {
		t.Fatalf("create goose provider: %v", err)
	}
	if _, err := seedProvider.UpTo(ctx, stableV090MigrationVersion); err != nil {
		t.Fatalf("prepare v0.9.0 schema at %d: %v", stableV090MigrationVersion, err)
	}
	// Use the checkout's migration inventory, independent of the embedded SQL
	// applied by migrations.Up. The floor alone cannot prove we reached HEAD.
	history := checkoutHistory(seedProvider.ListSources())
	targetVersion := history.head()
	v090Version, err := goose.GetDBVersionContext(ctx, seedDB)
	if err != nil || v090Version != stableV090MigrationVersion {
		t.Fatalf("v0.9.0 baseline version=%d want=%d err=%v", v090Version, stableV090MigrationVersion, err)
	}

	// Phase 2: Seed 100% synthetic, desensitized production-shaped state.
	if err := demodata.SeedIdentities(ctx, databaseURL); err != nil {
		t.Fatalf("seed synthetic identities at v0.9.0: %v", err)
	}
	if history.directives || history.summaries {
		if _, err := seedDB.ExecContext(ctx, `
			INSERT INTO public.rooms(id, tenant_id, name, created_by_actor_id)
			VALUES ('room_rehearsal', 'tenant_acme', 'Synthetic', 'actor_acme_alice');
			INSERT INTO public.messages(id, tenant_id, room_id, author_actor_id, body, segments)
			VALUES ('msg_rehearsal', 'tenant_acme', 'room_rehearsal', 'actor_acme_alice',
			        'sample', '[{"type":"text","content":"sample"}]')
		`); err != nil {
			t.Fatalf("seed synthetic room and message: %v", err)
		}
	}
	syntheticRules := `[{"id":"pr_v090rehearsal000000000000000001","text":"Synthetic stable catch-up rehearsal rule.","status":"active","pinned":true,"source":"human","mandate":"create_and_delegate"}]`
	if _, err := seedDB.ExecContext(ctx, `
		INSERT INTO public.proactive_guidelines(tenant_id, owner_actor_id, version, rules, deleted_rules, clues)
		VALUES('tenant_acme', 'actor_acme_alice', 1, $1::jsonb, '[]', '[]')
	`, syntheticRules); err != nil {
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
		t.Fatalf("seed synthetic skills fixture: %v", err)
	}

	history.assertApplied(ctx, t, seedDB, stableV090MigrationVersion)
	baselineDigest := captureStableRehearsalDigest(ctx, t, seedDB)
	if err := seedDB.Close(); err != nil {
		t.Fatalf("close seed connection before pre-upgrade snapshot: %v", err)
	}
	if baselineDigest.AccountsCount == 0 || baselineDigest.GuidelinesCount != 1 || baselineDigest.SkillsCount != 1 {
		t.Fatalf("unexpected synthetic v0.9.0 baseline counts: %+v", baselineDigest)
	}
	checkState := func(db *sql.DB, through int64, retainedSummary bool) {
		t.Helper()
		history.assertApplied(ctx, t, db, through)
		// The summary is inserted after the snapshot. Down retains it, whereas
		// upgrading a restored 01015 snapshot must recreate an empty table.
		if history.summaries && through != stableV090MigrationVersion {
			assertStableSummary(ctx, t, db, retainedSummary)
		}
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
	checkState(db, targetVersion, false)
	if history.summaries {
		if _, err := db.ExecContext(ctx, `
			INSERT INTO public.activity_group_summaries(tenant_id, room_id, segment_key, summary_en, summary_zh)
			VALUES ('tenant_acme','room_rehearsal','stable','one','sample')
		`); err != nil {
			t.Fatalf("seed synthetic activity summary: %v", err)
		}
	}
	if err := migrations.Up(ctx, databaseURL); err != nil {
		t.Fatalf("idempotent repeat migrations.Up failed: %v", err)
	}
	assertUpgradedSchemaInvariants(ctx, t, db, syntheticRules, history)
	checkState(db, targetVersion, true)

	// Phase 5a: Exercise the fixed 01056 forward-only barrier on an isolated
	// clone capped at version 01056 so this check keeps validating 01056's
	// P0001 guard even after future 01057+ migrations are added, then verify
	// clean forward recovery all the way to HEAD.
	if targetVersion >= stableLatestForwardOnlyBarrier {
		barrierURL := snapshotDatabaseFromTemplate(ctx, t, preUpgradeSnapshotURL, "stable_v090_barrier_1056")
		barrierDB := openMigrationTestDatabase(t, barrierURL)
		barrierProvider, err := goose.NewProvider(goose.DialectPostgres, barrierDB, os.DirFS(migrationDir))
		if err != nil {
			t.Fatalf("create barrier goose provider: %v", err)
		}
		if _, err := barrierProvider.UpTo(ctx, stableLatestForwardOnlyBarrier); err != nil {
			t.Fatalf("upgrade v0.9.0 -> forward-only barrier %d failed: %v", stableLatestForwardOnlyBarrier, err)
		}
		checkState(barrierDB, stableLatestForwardOnlyBarrier, false)
		_, err = barrierProvider.DownTo(ctx, stableLatestForwardOnlyBarrier-1)
		var barrierPartial *goose.PartialError
		var barrierPgErr *pgconn.PgError
		if !errors.As(err, &barrierPartial) || barrierPartial.Failed.Source.Version != stableLatestForwardOnlyBarrier ||
			!errors.As(err, &barrierPgErr) || barrierPgErr.Code != "P0001" {
			t.Fatalf("expected PostgreSQL P0001 at forward-only migration %d, got err=%v", stableLatestForwardOnlyBarrier, err)
		}
		if version, err := barrierProvider.GetDBVersion(ctx); err != nil || version != stableLatestForwardOnlyBarrier {
			t.Fatalf("blocked %d rollback left version=%d, want %d, err=%v", stableLatestForwardOnlyBarrier, version, stableLatestForwardOnlyBarrier, err)
		}
		checkState(barrierDB, stableLatestForwardOnlyBarrier, false)
		if err := migrations.Up(ctx, barrierURL); err != nil {
			t.Fatalf("upgrade after blocked %d barrier failed: %v", stableLatestForwardOnlyBarrier, err)
		}
		assertUpgradedSchemaInvariants(ctx, t, barrierDB, syntheticRules, history)
		checkState(barrierDB, targetVersion, false)
	}

	// Phase 5b (Rollback Path A): On an isolated pre-forward-only tail clone
	// upgraded to 01051, verify reversible tail step-down (1051 -> 1035),
	// fail-closed forward-only barrier at 01035, and clean forward recovery
	// all the way through HEAD (01056).
	tailURL := snapshotDatabaseFromTemplate(ctx, t, preUpgradeSnapshotURL, "stable_v090_tail")
	tailDB := openMigrationTestDatabase(t, tailURL)
	tailProvider, err := goose.NewProvider(goose.DialectPostgres, tailDB, os.DirFS(migrationDir))
	if err != nil {
		t.Fatalf("create tail goose provider: %v", err)
	}
	if _, err := tailProvider.UpTo(ctx, stableReversibleTailCap); err != nil {
		t.Fatalf("upgrade v0.9.0 -> reversible tail cap %d failed: %v", stableReversibleTailCap, err)
	}
	checkState(tailDB, stableReversibleTailCap, false)
	if history.summaries {
		if _, err := tailDB.ExecContext(ctx, `
			INSERT INTO public.activity_group_summaries(tenant_id, room_id, segment_key, summary_en, summary_zh)
			VALUES ('tenant_acme','room_rehearsal','stable','one','sample')
		`); err != nil {
			t.Fatalf("seed synthetic tail activity summary: %v", err)
		}
	}
	assertStableTailSchema(ctx, t, tailDB, history, true)
	checkState(tailDB, stableReversibleTailCap, true)

	if _, err := tailProvider.DownTo(ctx, stableForwardOnlyBarrier); err != nil {
		t.Fatalf("tail step-down %d -> %d failed: %v", stableReversibleTailCap, stableForwardOnlyBarrier, err)
	}
	tailVersion, err := goose.GetDBVersionContext(ctx, tailDB)
	if err != nil || tailVersion != stableForwardOnlyBarrier {
		t.Fatalf("tail rollback version=%d want=%d err=%v", tailVersion, stableForwardOnlyBarrier, err)
	}
	assertStableTailSchema(ctx, t, tailDB, history, false)
	checkState(tailDB, stableForwardOnlyBarrier, true)
	_, err = tailProvider.DownTo(ctx, stableForwardOnlyBarrier-1)
	var partial *goose.PartialError
	var pgErr *pgconn.PgError
	if !errors.As(err, &partial) || partial.Failed.Source.Version != stableForwardOnlyBarrier ||
		!errors.As(err, &pgErr) || pgErr.Code != "P0001" {
		t.Fatalf("expected PostgreSQL P0001 at forward-only migration %d, got err=%v", stableForwardOnlyBarrier, err)
	}
	if version, err := tailProvider.GetDBVersion(ctx); err != nil || version != stableForwardOnlyBarrier {
		t.Fatalf("blocked rollback left version=%d, want %d, err=%v", version, stableForwardOnlyBarrier, err)
	}
	assertStableTailSchema(ctx, t, tailDB, history, false)
	checkState(tailDB, stableForwardOnlyBarrier, true)
	if err := migrations.Up(ctx, tailURL); err != nil {
		t.Fatalf("re-upgrade after tail rollback failed: %v", err)
	}
	assertUpgradedSchemaInvariants(ctx, t, tailDB, syntheticRules, history)
	checkState(tailDB, targetVersion, true)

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
		SELECT to_regclass('public.activity_group_summaries') IS NOT NULL OR EXISTS(
			SELECT 1 FROM information_schema.columns
			WHERE table_schema = 'public'
			  AND ((table_name = 'trust_a2a_exchanges' AND column_name = 'origin_room_id')
			    OR (table_name = 'system_model_routes' AND column_name = 'runtime_temperature')
			    OR (table_name = 'messages' AND column_name IN ('runtime_directives','cancel_goal')))
		)
	`).Scan(&hasPostUpgradeColumn); err != nil || hasPostUpgradeColumn {
		t.Fatalf("restored v0.9.0 DB unexpectedly retained post-upgrade columns=%v err=%v", hasPostUpgradeColumn, err)
	}
	checkState(restoredDB, stableV090MigrationVersion, false)

	if err := migrations.Up(ctx, restoreURL); err != nil {
		t.Fatalf("re-upgrade from restored v0.9.0 snapshot failed: %v", err)
	}
	checkState(restoredDB, targetVersion, false)
	if err := migrations.Up(ctx, restoreURL); err != nil {
		t.Fatalf("repeat idempotent upgrade after snapshot restore failed: %v", err)
	}
	assertUpgradedSchemaInvariants(ctx, t, restoredDB, syntheticRules, history)
	checkState(restoredDB, targetVersion, false)
	t.Logf("PASS: v0.9.0 (%d) -> HEAD (%d) upgrade, tail rollback/forward-only barrier, snapshot restore rollback, and re-upgrade verified (sha256=%s)",
		stableV090MigrationVersion, targetVersion, fmt.Sprintf("%.16s", baselineDigest.DataSHA256))
}
