package integration_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubLocalSkillComputers struct {
	recordingLocalComputers
	packageFn func(ctx context.Context, cmd roomagent.LocalSkillPackageCommand) (roomagent.LocalSkillPackageArchive, error)
}

func (s *stubLocalSkillComputers) PackageLocalSkill(ctx context.Context, cmd roomagent.LocalSkillPackageCommand) (roomagent.LocalSkillPackageArchive, error) {
	if s.packageFn != nil {
		return s.packageFn(ctx, cmd)
	}
	return roomagent.LocalSkillPackageArchive{}, roomagent.ErrLocalSkillNotFound
}

func newSkillLifecycleEnv(t *testing.T, localComputers roomagent.LocalComputerManagement) (*testEnv, *http.Client, *http.Client) {
	t.Helper()
	artifactRoot := integrationArtifactRoot(t)
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(context.Background(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	seedReadyFixtureComputers(t, pool)
	management := &recordingAgentManagement{}
	application, err := newIntegrationApp(context.Background(), config.ForTest(func(c *config.Config) {
		c.ArtifactStorageRoot = artifactRoot
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
	}), withAgentManagement(management), withLocalComputers(localComputers))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(application.Close)
	server := httptest.NewServer(application.Handler())
	registerIntegrationServerCleanup(t, server)
	env := &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: server, artifactRoot: artifactRoot}
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	return env, alice, bob
}

func TestStandaloneSkillManifestCreateUpdateForkAndDelete(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, bob := newSkillLifecycleEnv(t, &stubLocalSkillComputers{})

	// 1. Standalone create works even when the caller owns 0 Agents.
	publishPath := "/v0/tenants/" + acmeTenant + "/skill-manifests"
	v1Markdown := []byte("---\nname: standalone-check\ndescription: Initial standalone Skill.\nversion: 1.0.0\n---\n\n# Standalone\n")
	status, _, body := env.uploadAgentSkillPackage(alice, publishPath, v1Markdown, "SKILL.md", "standalone-create-1")
	if status != http.StatusCreated {
		t.Fatalf("standalone create: %d %s", status, body)
	}
	var created httpapi.SkillManifest
	decode(t, body, &created)
	if created.Name != "standalone-check" || created.ManifestVersion != "1.0.0" || created.AccessScope != httpapi.SkillManifestAccessScopeOwner {
		t.Fatalf("unexpected standalone manifest: %+v", created)
	}

	// Idempotent replay returns identical manifest without publishing a duplicate version.
	status, headers, replay := env.uploadAgentSkillPackage(alice, publishPath, v1Markdown, "SKILL.md", "standalone-create-1")
	if status != http.StatusCreated || headers.Get("Idempotent-Replay") != "true" || !bytes.Equal(replay, body) {
		t.Fatalf("standalone replay failed: %d %s", status, replay)
	}

	// 2. Standalone update on 0-bound personal Skill publishes v1.0.1 directly to Library.
	v2Markdown := []byte("---\nname: standalone-check\ndescription: Updated standalone Skill.\n---\n\n# Updated\n")
	status, _, body = env.uploadAgentSkillPackage(alice, publishPath+"?skill_id="+created.SkillId, v2Markdown, "SKILL.md", "standalone-update-2")
	if status != http.StatusCreated {
		t.Fatalf("standalone update: %d %s", status, body)
	}
	var updated httpapi.SkillManifest
	decode(t, body, &updated)
	if updated.SkillId != created.SkillId || updated.ManifestVersion != "1.0.1" {
		t.Fatalf("unexpected updated manifest: %+v", updated)
	}

	// 3. Reject creating a standalone Skill whose name belongs to a platform default Skill.
	defaultConflict := []byte("---\nname: teamhub-files\ndescription: Collides with default.\n---\n")
	status, _, body = env.uploadAgentSkillPackage(alice, publishPath, defaultConflict, "SKILL.md", "standalone-default-name")
	if status != http.StatusConflict || !bytes.Contains(body, []byte("SKILL_SET_CONFLICT")) {
		t.Fatalf("default name conflict: %d %s", status, body)
	}

	// 4. Reject editing or deleting platform built-in default Skills (403).
	var defaultSkillID string
	if err := env.pool.QueryRow(t.Context(), `SELECT skill_id FROM skills WHERE owner_kind='platform' AND cardinality(default_agent_types)>0 LIMIT 1`).Scan(&defaultSkillID); err != nil {
		t.Fatalf("query platform default skill: %v", err)
	}
	status, _, body = env.uploadAgentSkillPackage(alice, publishPath+"?skill_id="+defaultSkillID, v1Markdown, "SKILL.md", "edit-platform-default")
	if status != http.StatusForbidden || !bytes.Contains(body, []byte("SKILL_DEFAULT_IMMUTABLE")) {
		t.Fatalf("edit platform default: %d %s", status, body)
	}
	status, _, body = env.request(alice, http.MethodDelete, publishPath+"/"+defaultSkillID, nil, "")
	if status != http.StatusForbidden || !bytes.Contains(body, []byte("SKILL_DELETE_FORBIDDEN")) {
		t.Fatalf("delete platform default: %d %s", status, body)
	}

	// 5. Fork optional platform library Skill (non-default) into caller's private identity, and reject deleting the platform original.
	var optionalPlatformSkillID, optionalPlatformName string
	if err := env.pool.QueryRow(t.Context(), `
		SELECT skill.skill_id, skill.name
		FROM skills skill
		JOIN skill_manifests manifest ON manifest.manifest_id=skill.latest_manifest_id
		WHERE skill.owner_kind='platform' AND cardinality(skill.default_agent_types)=0
		  AND manifest.package_state='sealed' AND manifest.state='active'
		LIMIT 1
	`).Scan(&optionalPlatformSkillID, &optionalPlatformName); err == nil {
		status, _, body = env.request(alice, http.MethodDelete, publishPath+"/"+optionalPlatformSkillID, nil, "")
		if status != http.StatusForbidden || !bytes.Contains(body, []byte("SKILL_DELETE_FORBIDDEN")) {
			t.Fatalf("delete optional platform skill: %d %s", status, body)
		}
		forkMd := []byte("---\nname: " + optionalPlatformName + "\ndescription: Alice private fork.\n---\n\n# Forked\n")
		status, _, body = env.uploadAgentSkillPackage(alice, publishPath+"?skill_id="+optionalPlatformSkillID, forkMd, "SKILL.md", "fork-platform-optional")
		if status != http.StatusCreated {
			t.Fatalf("fork optional platform skill: %d %s", status, body)
		}
		var forked httpapi.SkillManifest
		decode(t, body, &forked)
		if forked.SkillId == optionalPlatformSkillID || forked.AccessScope != httpapi.SkillManifestAccessScopeOwner {
			t.Fatalf("expected private fork identity, got %+v", forked)
		}
	}

	// 6. Another user (Bob) cannot delete Alice's private Skill (404, no existence leak).
	status, _, _ = env.request(bob, http.MethodDelete, publishPath+"/"+created.SkillId, nil, "")
	if status != http.StatusNotFound {
		t.Fatalf("bob delete alice private skill: want 404, got %d", status)
	}

	// 7. Bind the personal Skill to an Agent, then delete the Skill:
	// active binding is soft-deleted and all versions are revoked cleanly.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name": "delete-test-agent", "instructions": "Test skill archive.", "runtime": fixtureRuntime("gpt-5"),
	}, "create-delete-test-agent")
	if status != http.StatusCreated {
		t.Fatalf("create agent: %d %s", status, body)
	}
	var agent httpapi.TenantAgent
	decode(t, body, &agent)
	bindPath := "/v0/tenants/" + acmeTenant + "/agents/" + agent.Actor.Id + "/skill-bindings/" + created.SkillId
	status, _, body = env.request(alice, http.MethodPut, bindPath, map[string]any{
		"expected_binding_version": 1,
		"manifest_version":         "1.0.1",
		"enabled":                  true,
		"config":                   map[string]any{},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("bind skill before delete: %d %s", status, body)
	}

	// Delete the Skill.
	status, _, body = env.request(alice, http.MethodDelete, publishPath+"/"+created.SkillId, nil, "")
	if status != http.StatusNoContent {
		t.Fatalf("delete custom skill: %d %s", status, body)
	}

	// Second delete returns 404.
	status, _, _ = env.request(alice, http.MethodDelete, publishPath+"/"+created.SkillId, nil, "")
	if status != http.StatusNotFound {
		t.Fatalf("second delete: want 404, got %d", status)
	}

	// Gone from Library listing, content endpoint, and Agent bindings.
	status, _, body = env.request(alice, http.MethodGet, publishPath+"?limit=200", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list manifests after delete: %d %s", status, body)
	}
	var page httpapi.SkillManifestPage
	decode(t, body, &page)
	for _, item := range page.Items {
		if item.SkillId == created.SkillId {
			t.Fatalf("deleted skill %s still listed in manifests", created.SkillId)
		}
	}
	status, _, _ = env.request(alice, http.MethodGet, publishPath+"/"+created.SkillId+"/versions/1.0.1/content", nil, "")
	if status != http.StatusNotFound {
		t.Fatalf("content after delete: want 404, got %d", status)
	}
	bindings := readEditorBindings(t, env, alice, agent.Actor.Id)
	if len(bindings.Items) != 0 {
		t.Fatalf("expected 0 bindings after skill delete, got %+v", bindings.Items)
	}

	// Recreating a new Skill with the same slug succeeds cleanly after archiving the old one.
	status, _, body = env.uploadAgentSkillPackage(alice, publishPath, v1Markdown, "SKILL.md", "recreate-same-slug")
	if status != http.StatusCreated {
		t.Fatalf("recreate same slug: %d %s", status, body)
	}
	var recreated httpapi.SkillManifest
	decode(t, body, &recreated)
	if recreated.SkillId == created.SkillId || recreated.Name != "standalone-check" {
		t.Fatalf("expected new skill_id on recreate, got %+v", recreated)
	}
}

func TestLocalSkillImportFlowConflictsScriptsAndSecurityGuards(t *testing.T) {
	allowParallelIntegrationTest(t)

	plainZip := makeIntegrationSkillZIP(t, "local-notes", "Plain local Skill.", false, nil)
	plainPkg, err := skill.ParsePackage(bytes.NewReader(plainZip), int64(len(plainZip)), skill.DefaultPackageLimits())
	if err != nil {
		t.Fatal(err)
	}
	plainSHA := hex.EncodeToString(plainPkg.SHA256[:])

	scriptZip := makeIntegrationSkillZIP(t, "scripted-helper", "Local Skill with helper script.", false, map[string]string{
		"scripts/lint.sh": "#!/bin/sh\necho ok\n",
	})
	scriptPkg, err := skill.ParsePackage(bytes.NewReader(scriptZip), int64(len(scriptZip)), skill.DefaultPackageLimits())
	if err != nil {
		t.Fatal(err)
	}
	scriptSHA := hex.EncodeToString(scriptPkg.SHA256[:])

	stub := &stubLocalSkillComputers{
		packageFn: func(_ context.Context, cmd roomagent.LocalSkillPackageCommand) (roomagent.LocalSkillPackageArchive, error) {
			switch cmd.SkillName {
			case "local-notes":
				return roomagent.LocalSkillPackageArchive{
					ComputerID: cmd.ComputerID, RuntimeType: cmd.RuntimeType, SkillName: "local-notes",
					Description: "Plain local Skill.", PackageSHA256: plainSHA,
					FileCount: len(plainPkg.Files), SizeBytes: plainPkg.SizeBytes,
					RiskFlags: []string{}, ArchiveZIPBase64: base64.StdEncoding.EncodeToString(plainZip),
				}, nil
			case "scripted-helper":
				return roomagent.LocalSkillPackageArchive{
					ComputerID: cmd.ComputerID, RuntimeType: cmd.RuntimeType, SkillName: "scripted-helper",
					Description: "Local Skill with helper script.", PackageSHA256: scriptSHA,
					FileCount: len(scriptPkg.Files), SizeBytes: scriptPkg.SizeBytes,
					RiskFlags: []string{"contains_scripts"}, ArchiveZIPBase64: base64.StdEncoding.EncodeToString(scriptZip),
				}, nil
			case "secret-leak":
				return roomagent.LocalSkillPackageArchive{}, &roomagent.LocalSkillPackageError{
					Status: http.StatusConflict, Code: "LOCAL_SKILL_SECRET_FILE_UNSUPPORTED",
					Message: "Local Skill contains a hidden or secret file that cannot be imported",
				}
			default:
				return roomagent.LocalSkillPackageArchive{}, roomagent.ErrLocalSkillNotFound
			}
		},
	}

	env, alice, _ := newSkillLifecycleEnv(t, stub)
	importPath := "/v0/tenants/" + acmeTenant + "/local-computers/computer_alice_mac/skill-imports"

	// 1. Plain local Skill imports cleanly into caller's personal Library.
	status, _, body := env.request(alice, http.MethodPost, importPath, map[string]any{
		"runtime_type":            "codex",
		"skill_name":              "local-notes",
		"expected_package_sha256": plainSHA,
	}, "import-plain-1")
	if status != http.StatusCreated {
		t.Fatalf("import plain local skill: %d %s", status, body)
	}
	var imported httpapi.LocalSkillImportResult
	decode(t, body, &imported)
	if imported.Manifest.Name != "local-notes" || imported.Manifest.ManifestVersion != "1.0.0" || imported.UpdatedExisting {
		t.Fatalf("unexpected import result: %+v", imported)
	}

	// 2. Duplicate slug without on_conflict="new_version" fails with 409 SKILL_ALREADY_EXISTS (never silently overwrites).
	status, _, body = env.request(alice, http.MethodPost, importPath, map[string]any{
		"runtime_type": "codex",
		"skill_name":   "local-notes",
	}, "import-plain-dup")
	if status != http.StatusConflict || !bytes.Contains(body, []byte("SKILL_ALREADY_EXISTS")) {
		t.Fatalf("duplicate local import: %d %s", status, body)
	}

	// 3. Explicit on_conflict="new_version" publishes v1.0.1 on the existing owned Skill.
	status, _, body = env.request(alice, http.MethodPost, importPath, map[string]any{
		"runtime_type": "codex",
		"skill_name":   "local-notes",
		"on_conflict":  "new_version",
	}, "import-plain-update")
	if status != http.StatusCreated {
		t.Fatalf("update local import: %d %s", status, body)
	}
	var updatedImport httpapi.LocalSkillImportResult
	decode(t, body, &updatedImport)
	if !updatedImport.UpdatedExisting || updatedImport.Manifest.SkillId != imported.Manifest.SkillId || updatedImport.Manifest.ManifestVersion != "1.0.1" {
		t.Fatalf("unexpected updated import result: %+v", updatedImport)
	}

	// 4. Scripted local Skill rejected unless confirm_scripts=true.
	status, _, body = env.request(alice, http.MethodPost, importPath, map[string]any{
		"runtime_type": "codex",
		"skill_name":   "scripted-helper",
	}, "import-script-unconfirmed")
	if status != http.StatusConflict || !bytes.Contains(body, []byte("LOCAL_SKILL_SCRIPTS_CONFIRMATION_REQUIRED")) {
		t.Fatalf("unconfirmed scripts import: %d %s", status, body)
	}

	// 5. Create an Agent and import scripted Skill with confirm_scripts=true + agent_id (atomic import + bind!).
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name": "import-bind-agent", "instructions": "Bind imported skill.", "runtime": fixtureRuntime("gpt-5"),
	}, "create-import-bind-agent")
	if status != http.StatusCreated {
		t.Fatalf("create agent: %d %s", status, body)
	}
	var agent httpapi.TenantAgent
	decode(t, body, &agent)

	status, _, body = env.request(alice, http.MethodPost, importPath, map[string]any{
		"runtime_type":    "codex",
		"skill_name":      "scripted-helper",
		"confirm_scripts": true,
		"agent_id":        agent.Actor.Id,
	}, "import-script-confirmed-bind")
	if status != http.StatusCreated {
		t.Fatalf("confirmed scripted import + bind: %d %s", status, body)
	}
	var boundImport httpapi.LocalSkillImportResult
	decode(t, body, &boundImport)
	if boundImport.Binding == nil || boundImport.Binding.AgentActorId != agent.Actor.Id || boundImport.Binding.Skill.SkillId != boundImport.Manifest.SkillId {
		t.Fatalf("expected atomic binding in import result, got %+v", boundImport)
	}

	// 6. Stale expected_package_sha256 fails with LOCAL_SKILL_CHANGED.
	status, _, body = env.request(alice, http.MethodPost, importPath, map[string]any{
		"runtime_type":            "codex",
		"skill_name":              "local-notes",
		"expected_package_sha256": "0000000000000000000000000000000000000000000000000000000000000000",
	}, "import-stale-digest")
	if status != http.StatusConflict || !bytes.Contains(body, []byte("LOCAL_SKILL_CHANGED")) {
		t.Fatalf("stale digest import: %d %s", status, body)
	}

	// 7. Path traversal skill_name fails 400 before contacting Computer, and Daemon secret rejection maps to 409.
	status, _, _ = env.request(alice, http.MethodPost, importPath, map[string]any{
		"runtime_type": "codex",
		"skill_name":   "../etc",
	}, "import-traversal")
	if status != http.StatusBadRequest {
		t.Fatalf("traversal skill_name: want 400, got %d", status)
	}
	status, _, body = env.request(alice, http.MethodPost, importPath, map[string]any{
		"runtime_type": "codex",
		"skill_name":   "secret-leak",
	}, "import-secret")
	if status != http.StatusConflict || !bytes.Contains(body, []byte("LOCAL_SKILL_SECRET_FILE_UNSUPPORTED")) {
		t.Fatalf("secret file import: %d %s", status, body)
	}
}

func seedTenantWorkspaceSkillForDeleteTest(t *testing.T, env *testEnv, skillID, name, description, creatorActorID string) {
	t.Helper()
	ctx := t.Context()
	archive := makeIntegrationSkillZIP(t, name, description, false, nil)
	pkg, err := skill.ParsePackage(bytes.NewReader(archive), int64(len(archive)), skill.DefaultPackageLimits())
	if err != nil {
		t.Fatalf("parse workspace skill archive: %v", err)
	}
	objects, err := artifactstore.NewLocalStore(env.artifactRoot, 64<<20)
	if err != nil {
		t.Fatal(err)
	}
	manifestFiles := make([]skill.ManifestFile, 0, len(pkg.Files))
	for _, file := range pkg.Files {
		object, putErr := objects.Put(ctx, bytes.NewReader(file.Content))
		if putErr != nil {
			t.Fatal(putErr)
		}
		manifestFiles = append(manifestFiles, skill.NewManifestFile(file, object.Key))
	}
	encodedFiles, err := skill.EncodeManifestFiles(manifestFiles)
	if err != nil {
		t.Fatal(err)
	}
	tx, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := store.New(tx)
	creator := pgtype.Text{String: creatorActorID, Valid: creatorActorID != ""}
	if err := q.CreateTenantSkill(ctx, store.CreateTenantSkillParams{
		SkillID:          skillID,
		TenantID:         pgtype.Text{String: acmeTenant, Valid: true},
		Name:             pkg.Name,
		AccessScope:      "tenant",
		CreatedByActorID: creator,
	}); err != nil {
		t.Fatalf("create tenant workspace skill: %v", err)
	}
	manifestID := ids.New("skill_manifest")
	if err := q.CreateSkillManifest(ctx, store.CreateSkillManifestParams{
		ManifestID:       manifestID,
		SkillID:          skillID,
		ManifestVersion:  "1.0.0",
		Description:      pkg.Description,
		ConfigSchema:     []byte(`{"type":"object","additionalProperties":false}`),
		FrontmatterExtra: pkg.Frontmatter.FrontmatterExtra,
		ContentHash:      pkg.SHA256[:],
		FileCount:        int32(len(pkg.Files)),
		SizeBytes:        pkg.SizeBytes,
		CreatedByActorID: creator,
		Files:            encodedFiles,
	}); err != nil {
		t.Fatalf("create workspace skill manifest: %v", err)
	}
	if err := q.SealSkillManifest(ctx, manifestID); err != nil {
		t.Fatalf("seal workspace skill manifest: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestWorkspaceSkillDeleteFailClosedAndCrossSponsorBoundary(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, bob := newSkillLifecycleEnv(t, &stubLocalSkillComputers{})
	publishPath := "/v0/tenants/" + acmeTenant + "/skill-manifests"

	aliceAgentID := seedCrossSponsorGeneralAgent(t, env, "actor_alice_ws_skill_agent", "actor_acme_alice")
	bobAgentID := seedCrossSponsorGeneralAgent(t, env, "actor_bob_ws_skill_agent", "actor_acme_bob")

	// 1. Tenant-scoped Skill with NULL created_by_actor_id must fail closed for non-admins.
	nullCreatorSkillID := "skill_ws_null_creator"
	seedTenantWorkspaceSkillForDeleteTest(t, env, nullCreatorSkillID, "ws-null-creator", "Legacy workspace skill with NULL creator.", "")

	status, _, body := env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/agents/"+aliceAgentID+"/skill-bindings/"+nullCreatorSkillID, map[string]any{
		"expected_binding_version": 1,
		"manifest_version":         "1.0.0",
		"enabled":                  true,
		"config":                   map[string]any{},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("bind null-creator workspace skill: %d %s", status, body)
	}

	for name, client := range map[string]*http.Client{"alice": alice, "bob": bob} {
		status, _, body = env.request(client, http.MethodDelete, publishPath+"/"+nullCreatorSkillID, nil, "")
		if status != http.StatusForbidden || !bytes.Contains(body, []byte("SKILL_DELETE_FORBIDDEN")) {
			t.Fatalf("non-admin %s delete NULL-creator workspace skill: want 403 SKILL_DELETE_FORBIDDEN, got %d %s", name, status, body)
		}
	}
	// Verify manifest is still active and Alice's binding was NOT touched.
	aliceBindings := readEditorBindings(t, env, alice, aliceAgentID)
	if len(aliceBindings.Items) != 1 || aliceBindings.Items[0].Skill.SkillId != nullCreatorSkillID {
		t.Fatalf("expected alice binding preserved after rejected delete, got %+v", aliceBindings.Items)
	}

	// Tenant admin CAN delete the NULL-creator workspace Skill and unbind bound Agents.
	regSvc := agentregistry.New(env.pool, nil, nil, nil, nil)
	if err := regSvc.DeleteSkillManifest(t.Context(), acmeTenant, "actor_acme_alice", true, nullCreatorSkillID); err != nil {
		t.Fatalf("tenant admin delete NULL-creator workspace skill failed: %v", err)
	}
	aliceBindings = readEditorBindings(t, env, alice, aliceAgentID)
	if len(aliceBindings.Items) != 0 {
		t.Fatalf("expected 0 alice bindings after admin delete, got %+v", aliceBindings.Items)
	}

	// 2. Non-admin creator cannot delete a tenant-scoped Skill while another sponsor's Agent is bound.
	sharedSkillID := "skill_ws_alice_created"
	seedTenantWorkspaceSkillForDeleteTest(t, env, sharedSkillID, "ws-alice-shared", "Workspace skill created by Alice.", "actor_acme_alice")

	// Refresh Alice's binding revision after previous admin delete.
	aliceBindings = readEditorBindings(t, env, alice, aliceAgentID)
	status, _, body = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/agents/"+aliceAgentID+"/skill-bindings/"+sharedSkillID, map[string]any{
		"expected_binding_version": aliceBindings.BindingVersion,
		"manifest_version":         "1.0.0",
		"enabled":                  true,
		"config":                   map[string]any{},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("bind shared skill to alice agent: %d %s", status, body)
	}
	status, _, body = env.request(bob, http.MethodPut, "/v0/tenants/"+acmeTenant+"/agents/"+bobAgentID+"/skill-bindings/"+sharedSkillID, map[string]any{
		"expected_binding_version": 1,
		"manifest_version":         "1.0.0",
		"enabled":                  true,
		"config":                   map[string]any{},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("bind shared skill to bob agent: %d %s", status, body)
	}

	// Non-creator Bob is rejected.
	status, _, body = env.request(bob, http.MethodDelete, publishPath+"/"+sharedSkillID, nil, "")
	if status != http.StatusForbidden || !bytes.Contains(body, []byte("SKILL_DELETE_FORBIDDEN")) {
		t.Fatalf("non-creator bob delete workspace skill: want 403, got %d %s", status, body)
	}

	// Non-admin creator Alice is ALSO rejected while Bob's Agent is still bound.
	status, _, body = env.request(alice, http.MethodDelete, publishPath+"/"+sharedSkillID, nil, "")
	if status != http.StatusForbidden || !bytes.Contains(body, []byte("SKILL_DELETE_FORBIDDEN")) {
		t.Fatalf("non-admin creator alice delete workspace skill bound to bob agent: want 403, got %d %s", status, body)
	}
	// Verify Bob's and Alice's bindings are both untouched.
	bobBindings := readEditorBindings(t, env, bob, bobAgentID)
	if len(bobBindings.Items) != 1 || bobBindings.Items[0].Skill.SkillId != sharedSkillID {
		t.Fatalf("expected bob binding preserved after forbidden cross-sponsor delete, got %+v", bobBindings.Items)
	}
	aliceBindings = readEditorBindings(t, env, alice, aliceAgentID)
	if len(aliceBindings.Items) != 1 || aliceBindings.Items[0].Skill.SkillId != sharedSkillID {
		t.Fatalf("expected alice binding preserved after forbidden cross-sponsor delete, got %+v", aliceBindings.Items)
	}

	// Once Bob unbinds his own Agent, creator Alice CAN delete her workspace Skill (unbinding only her own Agent).
	status, _, body = env.request(bob, http.MethodDelete, "/v0/tenants/"+acmeTenant+"/agents/"+bobAgentID+"/skill-bindings/"+sharedSkillID+"?expected_binding_version=2", nil, "")
	if status != http.StatusNoContent {
		t.Fatalf("bob unbind own agent: %d %s", status, body)
	}
	status, _, body = env.request(alice, http.MethodDelete, publishPath+"/"+sharedSkillID, nil, "")
	if status != http.StatusNoContent {
		t.Fatalf("creator alice delete workspace skill after bob unbound: want 204, got %d %s", status, body)
	}
	aliceBindings = readEditorBindings(t, env, alice, aliceAgentID)
	if len(aliceBindings.Items) != 0 {
		t.Fatalf("expected 0 alice bindings after creator delete, got %+v", aliceBindings.Items)
	}

	// 3. Tenant admin CAN delete a workspace Skill even when bound to multiple sponsors' Agents.
	adminTargetSkillID := "skill_ws_admin_delete"
	seedTenantWorkspaceSkillForDeleteTest(t, env, adminTargetSkillID, "ws-admin-target", "Workspace skill deleted by admin.", "actor_acme_alice")
	aliceBindings = readEditorBindings(t, env, alice, aliceAgentID)
	bobBindings = readEditorBindings(t, env, bob, bobAgentID)
	status, _, body = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/agents/"+aliceAgentID+"/skill-bindings/"+adminTargetSkillID, map[string]any{
		"expected_binding_version": aliceBindings.BindingVersion,
		"manifest_version":         "1.0.0",
		"enabled":                  true,
		"config":                   map[string]any{},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("bind admin-target to alice: %d %s", status, body)
	}
	status, _, body = env.request(bob, http.MethodPut, "/v0/tenants/"+acmeTenant+"/agents/"+bobAgentID+"/skill-bindings/"+adminTargetSkillID, map[string]any{
		"expected_binding_version": bobBindings.BindingVersion,
		"manifest_version":         "1.0.0",
		"enabled":                  true,
		"config":                   map[string]any{},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("bind admin-target to bob: %d %s", status, body)
	}
	if err := regSvc.DeleteSkillManifest(t.Context(), acmeTenant, "actor_acme_bob", true, adminTargetSkillID); err != nil {
		t.Fatalf("tenant admin delete multi-sponsor workspace skill failed: %v", err)
	}
	if got := readEditorBindings(t, env, alice, aliceAgentID).Items; len(got) != 0 {
		t.Fatalf("expected 0 alice bindings after admin delete, got %+v", got)
	}
	if got := readEditorBindings(t, env, bob, bobAgentID).Items; len(got) != 0 {
		t.Fatalf("expected 0 bob bindings after admin delete, got %+v", got)
	}
}

func TestLocalSkillImportScriptConfirmationBypassGuards(t *testing.T) {
	allowParallelIntegrationTest(t)

	type fixture struct {
		zipBytes       []byte
		pkg            skill.Package
		sha            string
		requiresScript bool
	}
	makeFixture := func(name, description string, files map[string]string, requiresScript bool) fixture {
		z := makeIntegrationSkillZIP(t, name, description, false, files)
		p, err := skill.ParsePackage(bytes.NewReader(z), int64(len(z)), skill.DefaultPackageLimits())
		if err != nil {
			t.Fatalf("parse fixture %s: %v", name, err)
		}
		return fixture{zipBytes: z, pkg: p, sha: hex.EncodeToString(p.SHA256[:]), requiresScript: requiresScript}
	}

	fixtures := map[string]fixture{
		"unix-assets-sh": makeFixture("unix-assets-sh", "0644 shell script in assets.", map[string]string{
			"assets/run.sh": "#!/bin/sh\necho hi\n",
		}, true),
		"unix-refs-py": makeFixture("unix-refs-py", "0644 python script in references.", map[string]string{
			"references/setup.py": "print('hi')\n",
		}, true),
		"uppercase-scripts-dir": makeFixture("uppercase-scripts-dir", "Uppercase Scripts directory.", map[string]string{
			"Scripts/helper.txt": "helper content\n",
		}, true),
		"shebang-no-ext": makeFixture("shebang-no-ext", "Extensionless shebang script.", map[string]string{
			"assets/task": "#!/usr/bin/env bash\necho ok\n",
		}, true),
		"plain-resource-skill": makeFixture("plain-resource-skill", "Plain markdown and JSON only.", map[string]string{
			"references/guide.md":   "# Guide\n\n```sh\n#!/bin/sh\necho doc\n```\n",
			"references/scripts.md": "# About scripts\n",
			"assets/config.json":    `{"ok":true}`,
		}, false),
	}

	// Simulate an unflagged client sending empty RiskFlags so server-side parity is enforced independently.
	stub := &stubLocalSkillComputers{
		packageFn: func(_ context.Context, cmd roomagent.LocalSkillPackageCommand) (roomagent.LocalSkillPackageArchive, error) {
			fx, ok := fixtures[cmd.SkillName]
			if !ok {
				return roomagent.LocalSkillPackageArchive{}, roomagent.ErrLocalSkillNotFound
			}
			return roomagent.LocalSkillPackageArchive{
				ComputerID:       cmd.ComputerID,
				RuntimeType:      cmd.RuntimeType,
				SkillName:        cmd.SkillName,
				Description:      fx.pkg.Description,
				PackageSHA256:    fx.sha,
				FileCount:        len(fx.pkg.Files),
				SizeBytes:        fx.pkg.SizeBytes,
				RiskFlags:        []string{},
				ArchiveZIPBase64: base64.StdEncoding.EncodeToString(fx.zipBytes),
			}, nil
		},
	}

	env, alice, _ := newSkillLifecycleEnv(t, stub)
	importPath := "/v0/tenants/" + acmeTenant + "/local-computers/computer_alice_mac/skill-imports"

	for name, fx := range fixtures {
		status, _, body := env.request(alice, http.MethodPost, importPath, map[string]any{
			"runtime_type":    "codex",
			"skill_name":      name,
			"confirm_scripts": false,
		}, "unconfirmed-"+name)
		if fx.requiresScript {
			if status != http.StatusConflict || !bytes.Contains(body, []byte("LOCAL_SKILL_SCRIPTS_CONFIRMATION_REQUIRED")) {
				t.Fatalf("%s with confirm_scripts=false: want 409 LOCAL_SKILL_SCRIPTS_CONFIRMATION_REQUIRED, got %d %s", name, status, body)
			}
			// Explicit confirm_scripts=true imports cleanly.
			status, _, body = env.request(alice, http.MethodPost, importPath, map[string]any{
				"runtime_type":    "codex",
				"skill_name":      name,
				"confirm_scripts": true,
			}, "confirmed-"+name)
			if status != http.StatusCreated {
				t.Fatalf("%s with confirm_scripts=true: want 201, got %d %s", name, status, body)
			}
		} else if status != http.StatusCreated {
			t.Fatalf("plain %s with confirm_scripts=false: want 201, got %d %s", name, status, body)
		}
	}
}
