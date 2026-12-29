package agentregistry

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

func setupSentinelSkillPublishPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	if strings.TrimSpace(os.Getenv("TEST_DATABASE_URL")) == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := t.Context()
	controlCfg, err := testdb.ControlConfig(ctx)
	if err != nil {
		t.Fatalf("validate test control database sentinel: %v", err)
	}
	controlURL := controlCfg.ConnString()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect sentinel-verified control db: %v", err)
	}
	t.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("rand db suffix: %v", err)
	}
	dbName := "skill_pub_precond_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create isolated test db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	testDBURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		t.Fatalf("testdb.WithDatabase(%s): %v", dbName, err)
	}
	if err := migrations.Up(ctx, testDBURL); err != nil {
		t.Fatalf("migrate isolated skill publish preconditions db: %v", err)
	}
	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		t.Fatalf("connect isolated skill publish preconditions db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func makeNamedTestSkillPackage(t *testing.T, name, version string) skill.Package {
	t.Helper()
	var sb strings.Builder
	sb.WriteString("---\nname: ")
	sb.WriteString(name)
	sb.WriteString("\ndescription: Skill ")
	sb.WriteString(name)
	sb.WriteString("\n")
	if version != "" {
		sb.WriteString("version: ")
		sb.WriteString(version)
		sb.WriteString("\n")
	}
	sb.WriteString("---\n# ")
	sb.WriteString(name)
	sb.WriteString("\n")
	skillMD := []byte(sb.String())
	matter, err := skill.ParsePackageFrontmatter(skillMD)
	if err != nil {
		t.Fatalf("ParsePackageFrontmatter(%q): %v", name, err)
	}
	files := []skill.PackageFile{
		{
			Path:      "SKILL.md",
			MediaType: "text/markdown",
			SizeBytes: int64(len(skillMD)),
			SHA256:    sha256.Sum256(skillMD),
			Content:   skillMD,
		},
	}
	return skill.Package{
		Frontmatter: matter,
		Name:        matter.Name,
		Description: matter.Description,
		Files:       files,
		SizeBytes:   int64(len(skillMD)),
		SHA256:      skill.CanonicalPackageDigest(files),
	}
}

func seedPlatformSkillManifest(t *testing.T, pool *pgxpool.Pool, skillID, manifestID, name, version string, defaultAgentTypes []string) {
	t.Helper()
	ctx := t.Context()
	pkg := makeNamedTestSkillPackage(t, name, version)
	keyHash := sha256.Sum256([]byte("fixture:" + skillID + ":" + version))
	objectKey := "object_" + hex.EncodeToString(keyHash[:16])
	encodedFiles, err := skill.EncodeManifestFiles([]skill.ManifestFile{
		skill.NewManifestFile(pkg.Files[0], objectKey),
	})
	if err != nil {
		t.Fatalf("EncodeManifestFiles(%s): %v", skillID, err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO skills(
		skill_id, owner_kind, tenant_id, name, default_agent_types, access_scope, owner_actor_id
	) VALUES ($1, 'platform', NULL, $2, $3, 'platform', NULL)`,
		skillID, name, defaultAgentTypes); err != nil {
		t.Fatalf("insert platform skill %s: %v", skillID, err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO skill_manifests(
		manifest_id, skill_id, manifest_version, description, config_schema,
		content_hash, file_count, size_bytes, package_state, sealed_at, files, state
	) VALUES (
		$1, $2, $3, $4, '{"type":"object","additionalProperties":false}'::jsonb,
		$5, $6, $7, 'uploading', NULL, $8::jsonb, 'active'
	)`, manifestID, skillID, version, pkg.Description, pkg.SHA256[:], len(pkg.Files), pkg.SizeBytes, encodedFiles); err != nil {
		t.Fatalf("insert platform manifest %s: %v", manifestID, err)
	}
	if _, err := pool.Exec(ctx, `UPDATE skill_manifests SET package_state = 'sealed', sealed_at = now() WHERE manifest_id = $1`, manifestID); err != nil {
		t.Fatalf("seal platform manifest %s: %v", manifestID, err)
	}
	if _, err := pool.Exec(ctx, `UPDATE skills SET latest_manifest_id = $1 WHERE skill_id = $2`, manifestID, skillID); err != nil {
		t.Fatalf("set latest_manifest_id on %s: %v", skillID, err)
	}
}

func TestCheckAgentSkillPublishPreconditionsPostgres(t *testing.T) {
	pool := setupSentinelSkillPublishPool(t)
	ctx := t.Context()

	t.Run("zero active bindings returns initial version and rejects managed platform default", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "precond_zero")
		seedPlatformSkillManifest(t, pool, "skill_plat_def_zero", "man_plat_def_zero", "managed-default-zero", "1.0.0", []string{"anotherme"})

		preview, err := f.agents.CheckAgentSkillPublishPreconditions(ctx, f.tenantID, f.agentMgmtID, makeNamedTestSkillPackage(t, "fresh-skill", ""))
		if err != nil {
			t.Fatalf("CheckAgentSkillPublishPreconditions(new, 0 bindings) = %v", err)
		}
		if preview.AgentName != "Nova" || preview.ManifestVersion != "1.0.0" {
			t.Fatalf("preview = %+v, want {AgentName:Nova ManifestVersion:1.0.0}", preview)
		}

		explicitPreview, err := f.agents.CheckAgentSkillPublishPreconditions(ctx, f.tenantID, f.agentMgmtID, makeNamedTestSkillPackage(t, "fresh-skill", "2.1.0"))
		if err != nil {
			t.Fatalf("CheckAgentSkillPublishPreconditions(explicit version, 0 bindings) = %v", err)
		}
		if explicitPreview.ManifestVersion != "2.1.0" {
			t.Fatalf("explicit preview version = %q, want 2.1.0", explicitPreview.ManifestVersion)
		}

		if _, err := f.agents.CheckAgentSkillPublishPreconditions(ctx, f.tenantID, f.agentMgmtID, makeNamedTestSkillPackage(t, "managed-default-zero", "")); !errors.Is(err, ErrSkillDefaultNameConflict) {
			t.Fatalf("default name collision err = %v, want ErrSkillDefaultNameConflict", err)
		}
	})

	t.Run("active tenant binding resolves skills.name via skills.skill_id for new skill and same-name upgrade", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "precond_active")
		seedPlatformSkillManifest(t, pool, "skill_plat_def_active", "man_plat_def_active", "managed-default-active", "1.0.0", []string{"anotherme"})

		boundPkg := makeNamedTestSkillPackage(t, "bound-alpha", "1.0.0")
		if _, err := f.agents.UploadSkillPackage(ctx, SponsorSkillUploadCaller(f.accountID), f.tenantID, f.agentActorID, "seed-bound-alpha", boundPkg); err != nil {
			t.Fatalf("seed active tenant skill binding: %v", err)
		}
		secondBoundPkg := makeNamedTestSkillPackage(t, "bound-beta", "1.2.0")
		if _, err := f.agents.UploadSkillPackage(ctx, SponsorSkillUploadCaller(f.accountID), f.tenantID, f.agentActorID, "seed-bound-beta", secondBoundPkg); err != nil {
			t.Fatalf("seed second active tenant skill binding: %v", err)
		}

		// Publishing a distinct new skill while >= 1 active binding exists succeeds with initial version.
		newPreview, err := f.agents.CheckAgentSkillPublishPreconditions(ctx, f.tenantID, f.agentMgmtID, makeNamedTestSkillPackage(t, "second-skill", ""))
		if err != nil {
			t.Fatalf("CheckAgentSkillPublishPreconditions(new skill with active binding) = %v", err)
		}
		if newPreview.AgentName != "Nova" || newPreview.ManifestVersion != "1.0.0" {
			t.Fatalf("new skill preview = %+v, want {AgentName:Nova ManifestVersion:1.0.0}", newPreview)
		}

		// Publishing an upgrade matching a bound skill's name resolves skills.name
		// via skills.skill_id and bumps the patch version to 1.0.1 / 1.2.1.
		upgradePreview, err := f.agents.CheckAgentSkillPublishPreconditions(ctx, f.tenantID, f.agentMgmtID, makeNamedTestSkillPackage(t, "bound-alpha", ""))
		if err != nil {
			t.Fatalf("CheckAgentSkillPublishPreconditions(same-name upgrade) = %v", err)
		}
		if upgradePreview.AgentName != "Nova" || upgradePreview.ManifestVersion != "1.0.1" {
			t.Fatalf("upgrade preview = %+v, want {AgentName:Nova ManifestVersion:1.0.1}", upgradePreview)
		}
		secondUpgradePreview, err := f.agents.CheckAgentSkillPublishPreconditions(ctx, f.tenantID, f.agentMgmtID, makeNamedTestSkillPackage(t, "bound-beta", ""))
		if err != nil {
			t.Fatalf("CheckAgentSkillPublishPreconditions(second bound skill upgrade) = %v", err)
		}
		if secondUpgradePreview.AgentName != "Nova" || secondUpgradePreview.ManifestVersion != "1.2.1" {
			t.Fatalf("second upgrade preview = %+v, want {AgentName:Nova ManifestVersion:1.2.1}", secondUpgradePreview)
		}

		// Same-name upload requesting an already-existing manifest version still bumps past 1.0.0.
		dupVerPreview, err := f.agents.CheckAgentSkillPublishPreconditions(ctx, f.tenantID, f.agentMgmtID, makeNamedTestSkillPackage(t, "bound-alpha", "1.0.0"))
		if err != nil {
			t.Fatalf("CheckAgentSkillPublishPreconditions(same-name duplicate version) = %v", err)
		}
		if dupVerPreview.ManifestVersion != "1.0.1" {
			t.Fatalf("duplicate-version upgrade preview = %+v, want ManifestVersion 1.0.1", dupVerPreview)
		}

		// Same-name upload with a fresh explicit SemVer preserves that explicit version.
		explicitUpgradePreview, err := f.agents.CheckAgentSkillPublishPreconditions(ctx, f.tenantID, f.agentMgmtID, makeNamedTestSkillPackage(t, "bound-alpha", "2.0.0"))
		if err != nil {
			t.Fatalf("CheckAgentSkillPublishPreconditions(same-name explicit version) = %v", err)
		}
		if explicitUpgradePreview.ManifestVersion != "2.0.0" {
			t.Fatalf("explicit upgrade preview = %+v, want ManifestVersion 2.0.0", explicitUpgradePreview)
		}

		// Managed default collision still triggers after scanning active bindings.
		if _, err := f.agents.CheckAgentSkillPublishPreconditions(ctx, f.tenantID, f.agentMgmtID, makeNamedTestSkillPackage(t, "managed-default-active", "")); !errors.Is(err, ErrSkillDefaultNameConflict) {
			t.Fatalf("default collision with active binding err = %v, want ErrSkillDefaultNameConflict", err)
		}
	})

	t.Run("active platform non-default binding resolves name via skill_id", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "precond_platform")
		seedPlatformSkillManifest(t, pool, "skill_plat_opt_1", "man_plat_opt_1", "platform-optional", "1.0.0", []string{})
		if _, err := pool.Exec(ctx, `INSERT INTO agent_skill_bindings(
			id, tenant_id, agent_actor_id, skill_id, manifest_version, enabled, config, binding_version, updated_by_actor_id
		) VALUES ('asb_plat_opt_1', $1, $2, 'skill_plat_opt_1', '1.0.0', true, '{}'::jsonb, 2, $3)`,
			f.tenantID, f.agentActorID, f.sponsorActorID); err != nil {
			t.Fatalf("bind platform optional skill: %v", err)
		}

		newPreview, err := f.agents.CheckAgentSkillPublishPreconditions(ctx, f.tenantID, f.agentMgmtID, makeNamedTestSkillPackage(t, "tenant-new-skill", ""))
		if err != nil {
			t.Fatalf("new skill with platform binding err = %v", err)
		}
		if newPreview.ManifestVersion != "1.0.0" {
			t.Fatalf("new skill preview = %+v, want ManifestVersion 1.0.0", newPreview)
		}

		upgradePreview, err := f.agents.CheckAgentSkillPublishPreconditions(ctx, f.tenantID, f.agentMgmtID, makeNamedTestSkillPackage(t, "platform-optional", ""))
		if err != nil {
			t.Fatalf("same-name platform binding upgrade err = %v", err)
		}
		if upgradePreview.ManifestVersion != "1.0.1" {
			t.Fatalf("platform upgrade preview = %+v, want ManifestVersion 1.0.1", upgradePreview)
		}
	})

	t.Run("soft-deleted binding is excluded and treated as unbound", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "precond_softdel")

		boundPkg := makeNamedTestSkillPackage(t, "retired-skill", "1.0.0")
		if _, err := f.agents.UploadSkillPackage(ctx, SponsorSkillUploadCaller(f.accountID), f.tenantID, f.agentActorID, "seed-retired-skill", boundPkg); err != nil {
			t.Fatalf("seed binding before soft delete: %v", err)
		}
		list, err := f.agents.ListAgentSkillBindings(ctx, f.accountID, f.tenantID, f.agentActorID)
		if err != nil || len(list.Items) != 1 {
			t.Fatalf("ListAgentSkillBindings = (%+v, %v), want 1 item", list, err)
		}
		if err := f.agents.DeleteAgentSkillBinding(ctx, f.accountID, f.tenantID, f.agentActorID, list.Items[0].Skill.SkillId, list.BindingVersion); err != nil {
			t.Fatalf("DeleteAgentSkillBinding: %v", err)
		}

		preview, err := f.agents.CheckAgentSkillPublishPreconditions(ctx, f.tenantID, f.agentMgmtID, makeNamedTestSkillPackage(t, "retired-skill", ""))
		if err != nil {
			t.Fatalf("CheckAgentSkillPublishPreconditions after soft delete = %v", err)
		}
		if preview.AgentName != "Nova" || preview.ManifestVersion != "1.0.0" {
			t.Fatalf("soft-deleted binding preview = %+v, want {AgentName:Nova ManifestVersion:1.0.0}", preview)
		}
	})
}
