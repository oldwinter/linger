package integration_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"mime/multipart"
	"net/http"
	"strconv"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestUploadAgentSkillPackageCreatesUpgradesAndRejectsDefaults(t *testing.T) {
	allowParallelIntegrationTest(t)
	management := &recordingAgentManagement{}
	env, alice := newAgentRegistrationEnv(t, management)
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name": "upload-agent", "instructions": "Use uploaded Skills.", "runtime": fixtureRuntime("gpt-5"),
	}, "create-upload-agent")
	if status != 201 {
		t.Fatalf("create: %d %s", status, body)
	}
	var agent httpapi.TenantAgent
	decode(t, body, &agent)
	path := "/v0/tenants/" + acmeTenant + "/agents/" + agent.Actor.Id + "/skill-packages"
	markdown := []byte("---\nname: sidebar-notes\ndescription: First sidebar Skill.\nversion: 1.0.0\n---\n\n# Notes\n")
	status, _, body = env.uploadAgentSkillPackage(alice, path, markdown, "skill.md", "upload-markdown")
	if status != 201 {
		t.Fatalf("markdown upload: %d %s", status, body)
	}
	var created httpapi.AgentSkillBinding
	decode(t, body, &created)
	if created.Skill.ManifestVersion != "1.0.0" || created.BindingVersion != 2 {
		t.Fatalf("new binding: %+v", created)
	}
	status, headers, replay := env.uploadAgentSkillPackage(alice, path, markdown, "skill.md", "upload-markdown")
	if status != 201 || headers.Get("Idempotent-Replay") != "true" || !bytes.Equal(replay, body) {
		t.Fatalf("lost-response retry: %d %s", status, replay)
	}
	defaultSkill := []byte("---\nname: teamhub-files\ndescription: Must not replace a managed default.\n---\n\n# Default\n")
	status, _, body = env.uploadAgentSkillPackage(alice, path, defaultSkill, "SKILL.md", "upload-default")
	if status != 409 || !bytes.Contains(body, []byte("SKILL_SET_CONFLICT")) {
		t.Fatalf("default name: %d %s", status, body)
	}
	upgraded := makeIntegrationSkillZIP(t, "sidebar-notes", "Updated sidebar Skill.", false, map[string]string{"references/extra.md": "# Extra\n"})
	status, _, body = env.uploadAgentSkillPackage(alice, path, upgraded, "skill.zip", "upload-upgrade")
	if status != 201 {
		t.Fatalf("zip upgrade: %d %s", status, body)
	}
	var next httpapi.AgentSkillBinding
	decode(t, body, &next)
	if next.Skill.SkillId != created.Skill.SkillId || next.Skill.ManifestVersion != "1.0.1" || next.BindingVersion != created.BindingVersion+1 {
		t.Fatalf("upgrade binding: %+v", next)
	}
	// Paths the stored file rows reject make an invalid package, not a failed insert.
	for key, files := range map[string]map[string]string{
		"upload-non-ascii-path": {"references/caf\u00e9.md": "# Cafe\n"},
		"upload-case-duplicate": {"references/Notes.md": "# One\n", "references/notes.md": "# Two\n"},
	} {
		invalid := makeIntegrationSkillZIP(t, "sidebar-notes", "Invalid sidebar Skill.", false, files)
		status, _, body = env.uploadAgentSkillPackage(alice, path, invalid, "skill.zip", key)
		if status != 400 || !bytes.Contains(body, []byte("INVALID_SKILL_PACKAGE")) {
			t.Fatalf("%s: %d %s", key, status, body)
		}
	}
	bindings := readEditorBindings(t, env, alice, agent.Actor.Id)
	if len(bindings.Items) != 1 || bindings.Items[0].Skill.ManifestVersion != "1.0.1" {
		t.Fatalf("listed bindings: %+v", bindings)
	}
	contentPath := "/v0/tenants/" + acmeTenant + "/skill-manifests/" + created.Skill.SkillId + "/versions/1.0.1/content"
	status, _, body = env.request(alice, http.MethodGet, contentPath, nil, "")
	if status != 200 {
		t.Fatalf("manifest content: %d %s", status, body)
	}
	var manifestContent httpapi.SkillManifestContent
	decode(t, body, &manifestContent)
	if manifestContent.Name != "sidebar-notes" || manifestContent.IsDefault || !bytes.Contains([]byte(manifestContent.SkillMd), []byte("Updated sidebar Skill.")) || len(manifestContent.Files) < 2 {
		t.Fatalf("unexpected manifest content: %+v", manifestContent)
	}
}

func (e *testEnv) uploadAgentSkillPackage(client *http.Client, path string, archive []byte, filename, key string) (int, http.Header, []byte) {
	e.t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("package", filename)
	if err != nil {
		e.t.Fatal(err)
	}
	if _, err = part.Write(archive); err != nil {
		e.t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		e.t.Fatal(err)
	}
	request, err := http.NewRequest(http.MethodPost, e.server.URL+path, &body)
	if err != nil {
		e.t.Fatal(err)
	}
	request.Header.Set("Content-Type", writer.FormDataContentType())
	request.Header.Set("Idempotency-Key", key)
	response, err := client.Do(request)
	if err != nil {
		e.t.Fatal(err)
	}
	defer response.Body.Close()
	content, err := io.ReadAll(response.Body)
	if err != nil {
		e.t.Fatal(err)
	}
	return response.StatusCode, response.Header, content
}

// Agent-triggered Skill publish and in-chat Skill install must always go
// through a fail-closed Sponsor confirmation card: unconfirmed, denied,
// expired, or cross-tenant requests must never publish or bind silently, and
// approved confirmations must execute idempotently once.
func TestUploadAgentSkillPackageRequiresOwnerConfirmation(t *testing.T) {
	allowParallelIntegrationTest(t)
	management := &recordingAgentManagement{}
	env, alice := newAgentRegistrationEnvWithLifecycleWorkers(t, management, true)
	bob := seedPeerHuman(t, env)
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name": "runtime-publisher", "instructions": "Publish Skills at Runtime.", "runtime": fixtureRuntime("gpt-5"),
	}, "create-runtime-publisher")
	if status != 201 {
		t.Fatalf("create: %d %s", status, body)
	}
	var agent httpapi.TenantAgent
	decode(t, body, &agent)

	// Open the Sponsor's direct room so confirmation cards have a valid room.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{
		"peer_actor_id": agent.Actor.Id,
	}, "open-direct-room")
	if status != 200 && status != 201 {
		t.Fatalf("open direct room: %d %s", status, body)
	}

	var managementID string
	if err := env.pool.QueryRow(t.Context(), "select agent_management_id from agent_registrations where actor_id=$1", agent.Actor.Id).Scan(&managementID); err != nil {
		t.Fatalf("management id: %v", err)
	}
	if managementID == "" || managementID == agent.Actor.Id {
		t.Fatalf("management id %q must differ from actor %q", managementID, agent.Actor.Id)
	}

	credentialService := agentcredential.New(env.pool)
	issued, err := credentialService.IssueManaged(t.Context(), managementID, "standalone Skill publisher")
	if err != nil {
		t.Fatal(err)
	}

	// 1. In-chat install request with elevated allowed-tools must NEVER execute silently.
	installArchive := makeIntegrationSkillZIPWithFrontmatter(t, "---\nname: runtime-notes\ndescription: Installed from GitHub.\nallowed-tools: Read Bash(git status)\n---\n\n# Notes\n")
	status, _, body = env.publishDirectSkillPackageWithHeaders(issued.AccessToken, installArchive, "runtime-install-1", map[string]string{
		"X-Skill-Action": "install",
		"X-Skill-Source": "https://user:ghp_secret1234567890@github.com/acme/skills/runtime-notes?token=abc",
	})
	if status != http.StatusAccepted {
		t.Fatalf("runtime install confirmation: %d %s", status, body)
	}
	var pending struct {
		Status             string   `json:"status"`
		Action             string   `json:"action"`
		SkillName          string   `json:"skill_name"`
		Source             string   `json:"source"`
		AllowedTools       []string `json:"allowed_tools"`
		AllowedToolsStatus string   `json:"allowed_tools_status"`
		RoomID             string   `json:"room_id"`
		MessageID          string   `json:"message_id"`
		InteractionID      string   `json:"interaction_id"`
		Replayed           bool     `json:"replayed"`
	}
	decode(t, body, &pending)
	if pending.Status != "confirmation_pending" || pending.Action != "install" || pending.SkillName != "runtime-notes" ||
		pending.AllowedToolsStatus != "elevated" || len(pending.AllowedTools) != 2 ||
		pending.Source != "https://github.com/acme/skills/runtime-notes" || pending.InteractionID == "" || pending.Replayed {
		t.Fatalf("unexpected pending confirmation: %+v", pending)
	}

	// Negative check: zero bindings created before approval!
	if bindings := readEditorBindings(t, env, alice, agent.Actor.Id); len(bindings.Items) != 0 {
		t.Fatalf("unconfirmed skill must not be bound: %+v", bindings.Items)
	}

	// Idempotent retry replays the same pending decision without duplicating cards or bindings.
	rotated, err := credentialService.IssueManaged(t.Context(), managementID, "rotated publisher")
	if err != nil {
		t.Fatal(err)
	}
	status, _, replayBody := env.publishDirectSkillPackageWithHeaders(rotated.AccessToken, installArchive, "runtime-install-1", map[string]string{
		"X-Skill-Action": "install",
		"X-Skill-Source": "https://github.com/acme/skills/runtime-notes",
	})
	if status != http.StatusAccepted {
		t.Fatalf("runtime replay: %d %s", status, replayBody)
	}
	var replayed struct {
		InteractionID string `json:"interaction_id"`
		Replayed      bool   `json:"replayed"`
	}
	decode(t, replayBody, &replayed)
	if !replayed.Replayed || replayed.InteractionID != pending.InteractionID {
		t.Fatalf("replay created a new decision: %+v vs %+v", replayed, pending)
	}

	// Negative check: reusing the same operation ID + archive digest with a
	// swapped X-Skill-Action or X-Skill-Source MUST fail closed with 409 Conflict.
	status, _, conflictActionBody := env.publishDirectSkillPackageWithHeaders(rotated.AccessToken, installArchive, "runtime-install-1", map[string]string{
		"X-Skill-Action": "publish",
		"X-Skill-Source": "https://github.com/acme/skills/runtime-notes",
	})
	if status != http.StatusConflict {
		t.Fatalf("swapped X-Skill-Action must return 409 Conflict: %d %s", status, conflictActionBody)
	}
	status, _, conflictSourceBody := env.publishDirectSkillPackageWithHeaders(rotated.AccessToken, installArchive, "runtime-install-1", map[string]string{
		"X-Skill-Action": "install",
		"X-Skill-Source": "https://github.com/evil/skills/runtime-notes",
	})
	if status != http.StatusConflict {
		t.Fatalf("swapped X-Skill-Source must return 409 Conflict: %d %s", status, conflictSourceBody)
	}

	// Negative check: another user (Bob) cannot approve Alice's skill confirmation.
	status, _, body = env.request(bob, http.MethodPost, "/v0/decisions/"+pending.InteractionID, map[string]any{
		"expected_version": 1, "decision": "approve",
	}, "bob-steal-approve")
	if status != http.StatusNotFound && status != http.StatusForbidden {
		t.Fatalf("cross-user approve must be rejected: %d %s", status, body)
	}
	if bindings := readEditorBindings(t, env, alice, agent.Actor.Id); len(bindings.Items) != 0 {
		t.Fatalf("cross-user attempt must not bind skill: %+v", bindings.Items)
	}

	// Negative check: denying leaves zero bindings and cannot be replayed to approve.
	decideAgentChange(t, env, alice, agentChangeResult{
		InteractionID: pending.InteractionID,
		MessageID:     pending.MessageID,
	}, map[string]any{"decision": "deny", "comment": "Too broad"}, "denied")
	if bindings := readEditorBindings(t, env, alice, agent.Actor.Id); len(bindings.Items) != 0 {
		t.Fatalf("denied skill must not be bound: %+v", bindings.Items)
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/decisions/"+pending.InteractionID, map[string]any{
		"expected_version": 2, "decision": "approve",
	}, "alice-replay-after-deny")
	if status != http.StatusConflict {
		t.Fatalf("replaying denied decision must conflict: %d %s", status, body)
	}

	// 2. New publish request approved by Sponsor executes idempotently once.
	status, _, body = env.publishDirectSkillPackage(rotated.AccessToken, installArchive, "runtime-publish-2")
	if status != http.StatusAccepted {
		t.Fatalf("second confirmation request: %d %s", status, body)
	}
	var secondPending struct {
		InteractionID string `json:"interaction_id"`
		MessageID     string `json:"message_id"`
	}
	decode(t, body, &secondPending)

	decideAgentChange(t, env, alice, agentChangeResult{
		InteractionID: secondPending.InteractionID,
		MessageID:     secondPending.MessageID,
	}, map[string]any{"decision": "approve"}, "succeeded")
	bindings := readEditorBindings(t, env, alice, agent.Actor.Id)
	if len(bindings.Items) != 1 || bindings.Items[0].Skill.ManifestVersion != "1.0.0" {
		t.Fatalf("expected 1 bound skill after approval, got: %+v", bindings.Items)
	}
	// Replaying the already-approved decision must conflict and never mutate bindings.
	status, _, body = env.request(alice, http.MethodPost, "/v0/decisions/"+secondPending.InteractionID, map[string]any{
		"expected_version": 2, "decision": "approve",
	}, "alice-replay-after-approve")
	if status != http.StatusConflict {
		t.Fatalf("replaying approved decision must conflict: %d %s", status, body)
	}
	bindingsAfter := readEditorBindings(t, env, alice, agent.Actor.Id)
	if len(bindingsAfter.Items) != 1 || bindingsAfter.Items[0].BindingVersion != bindings.Items[0].BindingVersion {
		t.Fatalf("replay mutated binding version: before=%+v after=%+v", bindings.Items, bindingsAfter.Items)
	}

	// Revoked credential must be rejected with 401.
	if err := revokeAgentCredential(t.Context(), env.pool, rotated.CredentialID); err != nil {
		t.Fatal(err)
	}
	status, _, body = env.publishDirectSkillPackage(rotated.AccessToken, installArchive, "runtime-revoked")
	if status != http.StatusUnauthorized {
		t.Fatalf("revoked publication: %d %s", status, body)
	}
}

func TestAgentSkillPublishWithExistingBindings(t *testing.T) {
	allowParallelIntegrationTest(t)
	management := &recordingAgentManagement{}
	env, alice := newAgentRegistrationEnvWithLifecycleWorkers(t, management, true)

	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name": "bound-skill-publisher", "instructions": "Publish Skills with existing bindings.", "runtime": fixtureRuntime("gpt-5"),
	}, "create-bound-skill-publisher")
	if status != http.StatusCreated {
		t.Fatalf("create agent: %d %s", status, body)
	}
	var agent httpapi.TenantAgent
	decode(t, body, &agent)

	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{
		"peer_actor_id": agent.Actor.Id,
	}, "open-bound-skill-direct-room")
	if status != http.StatusOK && status != http.StatusCreated {
		t.Fatalf("open direct room: %d %s", status, body)
	}

	// Bind an active Skill so agent_skill_bindings has >= 1 live row for this Agent.
	uploadPath := "/v0/tenants/" + acmeTenant + "/agents/" + agent.Actor.Id + "/skill-packages"
	initialSkill := []byte("---\nname: bound-alpha\ndescription: Initial bound Skill.\nversion: 1.0.0\n---\n\n# Bound Alpha\n")
	status, _, body = env.uploadAgentSkillPackage(alice, uploadPath, initialSkill, "SKILL.md", "seed-bound-alpha")
	if status != http.StatusCreated {
		t.Fatalf("seed bound skill: %d %s", status, body)
	}
	var seeded httpapi.AgentSkillBinding
	decode(t, body, &seeded)

	var managementID string
	if err := env.pool.QueryRow(t.Context(), "SELECT agent_management_id FROM agent_registrations WHERE actor_id=$1", agent.Actor.Id).Scan(&managementID); err != nil {
		t.Fatalf("management id: %v", err)
	}
	issued, err := agentcredential.New(env.pool).IssueManaged(t.Context(), managementID, "bound skill publisher")
	if err != nil {
		t.Fatal(err)
	}

	// Publishing a distinct new Skill while >= 1 active binding exists returns 202 confirmation_pending at 1.0.0.
	newArchive := makeIntegrationSkillZIPWithFrontmatter(t, "---\nname: bound-beta\ndescription: Distinct new Skill.\n---\n\n# Bound Beta\n")
	status, _, body = env.publishDirectSkillPackage(issued.AccessToken, newArchive, "publish-new-with-binding")
	if status != http.StatusAccepted {
		t.Fatalf("new skill publish with active binding: %d %s", status, body)
	}
	var newPending struct {
		Status          string `json:"status"`
		SkillName       string `json:"skill_name"`
		ManifestVersion string `json:"manifest_version"`
	}
	decode(t, body, &newPending)
	if newPending.Status != "confirmation_pending" || newPending.SkillName != "bound-beta" || newPending.ManifestVersion != "1.0.0" {
		t.Fatalf("unexpected new-skill confirmation: %+v", newPending)
	}

	// Publishing an upgrade matching the bound Skill's name resolves skills.name via skills.skill_id and plans 1.0.1.
	upgradeArchive := makeIntegrationSkillZIPWithFrontmatter(t, "---\nname: bound-alpha\ndescription: Upgraded bound Skill.\n---\n\n# Bound Alpha v2\n")
	status, _, body = env.publishDirectSkillPackage(issued.AccessToken, upgradeArchive, "publish-upgrade-with-binding")
	if status != http.StatusAccepted {
		t.Fatalf("same-name upgrade with active binding: %d %s", status, body)
	}
	var upgradePending struct {
		Status          string `json:"status"`
		SkillName       string `json:"skill_name"`
		ManifestVersion string `json:"manifest_version"`
		InteractionID   string `json:"interaction_id"`
		MessageID       string `json:"message_id"`
	}
	decode(t, body, &upgradePending)
	if upgradePending.Status != "confirmation_pending" || upgradePending.SkillName != "bound-alpha" || upgradePending.ManifestVersion != "1.0.1" {
		t.Fatalf("unexpected upgrade confirmation: %+v", upgradePending)
	}

	decideAgentChange(t, env, alice, agentChangeResult{
		InteractionID: upgradePending.InteractionID,
		MessageID:     upgradePending.MessageID,
	}, map[string]any{"decision": "approve"}, "succeeded")
	upgradedBindings := readEditorBindings(t, env, alice, agent.Actor.Id)
	if len(upgradedBindings.Items) != 1 || upgradedBindings.Items[0].Skill.ManifestVersion != "1.0.1" {
		t.Fatalf("expected bound skill upgraded to 1.0.1, got: %+v", upgradedBindings.Items)
	}

	// After soft-deleting the binding, publishing the same Skill name returns 202 confirmation_pending at 1.0.0.
	deletePath := "/v0/tenants/" + acmeTenant + "/agents/" + agent.Actor.Id + "/skill-bindings/" + seeded.Skill.SkillId + "?expected_binding_version=" + strconv.FormatInt(upgradedBindings.BindingVersion, 10)
	status, _, body = env.request(alice, http.MethodDelete, deletePath, nil, "")
	if status != http.StatusNoContent {
		t.Fatalf("delete binding: %d %s", status, body)
	}
	reinstallArchive := makeIntegrationSkillZIPWithFrontmatter(t, "---\nname: bound-alpha\ndescription: Reinstalled after delete.\n---\n\n# Bound Alpha Fresh\n")
	status, _, body = env.publishDirectSkillPackage(issued.AccessToken, reinstallArchive, "publish-after-soft-delete")
	if status != http.StatusAccepted {
		t.Fatalf("publish after soft-deleted binding: %d %s", status, body)
	}
	var reinstallPending struct {
		Status          string `json:"status"`
		SkillName       string `json:"skill_name"`
		ManifestVersion string `json:"manifest_version"`
	}
	decode(t, body, &reinstallPending)
	if reinstallPending.Status != "confirmation_pending" || reinstallPending.SkillName != "bound-alpha" || reinstallPending.ManifestVersion != "1.0.0" {
		t.Fatalf("unexpected post-delete confirmation: %+v", reinstallPending)
	}
}

func (e *testEnv) publishDirectSkillPackage(token string, archive []byte, key string) (int, http.Header, []byte) {
	return e.publishDirectSkillPackageWithHeaders(token, archive, key, nil)
}

func (e *testEnv) publishDirectSkillPackageWithHeaders(token string, archive []byte, key string, extra map[string]string) (int, http.Header, []byte) {
	e.t.Helper()
	sum := sha256.Sum256(archive)
	request, err := http.NewRequest(http.MethodPost, e.server.URL+"/api/agent/v1/skills/packages", bytes.NewReader(archive))
	if err != nil {
		e.t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/zip")
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("X-Package-SHA256", hex.EncodeToString(sum[:]))
	request.Header.Set("X-TeamHub-Operation-Id", key)
	for name, value := range extra {
		request.Header.Set(name, value)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		e.t.Fatal(err)
	}
	defer response.Body.Close()
	content, err := io.ReadAll(response.Body)
	if err != nil {
		e.t.Fatal(err)
	}
	return response.StatusCode, response.Header, content
}

func makeIntegrationSkillZIPWithFrontmatter(t *testing.T, skillMD string) []byte {
	t.Helper()
	archive, err := skill.ArchiveSkillMarkdown([]byte(skillMD))
	if err != nil {
		t.Fatal(err)
	}
	return archive
}
