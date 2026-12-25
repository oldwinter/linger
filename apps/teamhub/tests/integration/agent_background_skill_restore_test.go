package integration_test

import (
	"bytes"
	"encoding/base64"
	"net/http"
	"strings"
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestBackgroundCardSponsorAndDirectPeer(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	bob := seedPeerHuman(t, env)
	root := "/v0/tenants/" + acmeTenant
	status, _, body := env.request(alice, http.MethodPost, root+"/agents", map[string]any{"name": "Briefing assistant", "instructions": "Write a briefing.", "runtime": fixtureRuntime("gpt-5"), "visibility_scope": "workspace"}, "create-briefing")
	if status != 201 {
		t.Fatalf("create: %d %s", status, body)
	}
	var agent httpapi.TenantAgent
	decode(t, body, &agent)
	path := root + "/agents/" + agent.Actor.Id + "/background-card"
	text := strings.Repeat("\U0001F33F", 2400)
	req := map[string]any{"content": text, "expected_source_id": ""}
	status, _, body = env.request(alice, http.MethodPut, path, req, "")
	if status != 200 {
		t.Fatalf("create card: %d %s", status, body)
	}
	var card httpapi.AgentBackgroundCard
	decode(t, body, &card)
	if !card.CanEdit || card.SourceId == "" || card.Content != text {
		t.Fatal("card was not saved intact")
	}
	if status, _, _ := env.request(alice, http.MethodPut, path, req, ""); status != 409 {
		t.Fatalf("stale: %d", status)
	}
	req["expected_source_id"] = card.SourceId
	if status, _, _ := env.request(bob, http.MethodPut, path, req, ""); status != 403 {
		t.Fatalf("non-sponsor write: %d", status)
	}
	if status, _, _ := env.request(bob, http.MethodGet, path, nil, ""); status != 404 {
		t.Fatalf("outside room: %d", status)
	}
	status, _, body = env.request(bob, http.MethodPost, root+"/direct-rooms", map[string]any{"peer_actor_id": agent.Actor.Id}, "")
	if status != 200 && status != 201 {
		t.Fatalf("direct room: %d %s", status, body)
	}
	status, _, body = env.request(bob, http.MethodGet, path, nil, "")
	if status != 200 {
		t.Fatalf("direct read: %d %s", status, body)
	}
	var peer httpapi.AgentBackgroundCard
	decode(t, body, &peer)
	if peer.CanEdit || peer.Content != text {
		t.Fatal("expected read-only card")
	}
	if status, _, _ := env.request(bob, http.MethodGet, root+"/agents/"+agent.Actor.Id+"/knowledge-sources", nil, ""); status != 403 {
		t.Fatalf("other sources: %d", status)
	}
	status, _, body = agentWorkItemRequest(t, env, http.MethodGet, "/v0/agents/"+agent.AgentManagementId+"/identity", teamHubInternalToken, "", nil)
	if status != 200 || !bytes.Contains(body, []byte(text)) || !bytes.Contains(body, []byte("background-context-card.md")) {
		t.Fatalf("missing full identity excerpt: %d", status)
	}
	req["content"] = text + "x"
	if status, _, _ := env.request(alice, http.MethodPut, path, req, ""); status != 400 {
		t.Fatalf("oversize: %d", status)
	}
	req["content"] = ""
	if status, _, body := env.request(alice, http.MethodPut, path, req, ""); status != 200 || bytes.Contains(body, []byte(text)) {
		t.Fatalf("clear: %d", status)
	}
}

func TestSkillAssetsReadAndRestoreOwnedVersion(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, bob := newSkillLifecycleEnv(t, &stubLocalSkillComputers{})
	root := "/v0/tenants/" + acmeTenant
	status, _, body := env.request(alice, http.MethodPost, root+"/agents", map[string]any{"name": "Reports", "instructions": "Write reports.", "runtime": fixtureRuntime("gpt-5")}, "reports")
	if status != 201 {
		t.Fatalf("agent: %d %s", status, body)
	}
	var agent httpapi.TenantAgent
	decode(t, body, &agent)
	upload := root + "/agents/" + agent.Actor.Id + "/skill-packages"
	pkg := makeIntegrationSkillZIP(t, "reports", "Weekly reports.", false, map[string]string{"assets/outline.md": "Original", "assets/data.csv": "id,name\n", "references/logo.png": "\x00\xff"})
	status, _, body = env.uploadAgentSkillPackage(alice, upload, pkg, "reports.zip", "add-reports")
	if status != 201 {
		t.Fatalf("create: %d %s", status, body)
	}
	var first httpapi.AgentSkillBinding
	decode(t, body, &first)
	status, _, body = env.uploadAgentSkillPackage(alice, upload, []byte("---\nname: reports\ndescription: Daily reports.\n---\n# Daily\n"), "SKILL.md", "update-reports")
	if status != 201 {
		t.Fatalf("update: %d %s", status, body)
	}
	var latest httpapi.AgentSkillBinding
	decode(t, body, &latest)
	versions := root + "/skill-manifests/" + first.Skill.SkillId + "/versions/"
	path := versions + first.Skill.ManifestVersion
	file := "/file?path=assets%2Foutline.md"
	for _, suffix := range []string{file, "/file?path=..%2Foutside", "/file?path=assets%2F.env"} {
		if status, _, _ := env.request(bob, http.MethodGet, path+suffix, nil, ""); status != 404 {
			t.Fatalf("unauthorized read: %d", status)
		}
	}
	if status, _, _ := env.request(alice, http.MethodGet, path+"/file?path=assets%2F..%2FSKILL.md", nil, ""); status != 404 {
		t.Fatalf("path traversal: %d", status)
	}
	if status, _, denial := env.request(bob, http.MethodPost, path+"/restore", map[string]any{}, "deny-restore"); status != 404 {
		t.Fatalf("unauthorized restore: %d %s", status, denial)
	}
	req := map[string]any{"agent_id": agent.Actor.Id, "expected_binding_version": first.BindingVersion}
	if status, _, _ := env.request(alice, http.MethodPost, path+"/restore", req, "stale-restore"); status != 409 {
		t.Fatalf("stale restore: %d", status)
	}
	req["expected_binding_version"] = latest.BindingVersion
	status, _, body = env.request(alice, http.MethodPost, path+"/restore", req, "restore-reports")
	if status != 201 {
		t.Fatalf("restore: %d %s", status, body)
	}
	var result httpapi.SkillRestoreResult
	decode(t, body, &result)
	if result.Binding == nil || result.Binding.Skill.ManifestVersion != "1.0.2" || result.Manifest.ManifestVersion != "1.0.2" || result.Binding.BindingVersion != latest.BindingVersion+1 {
		t.Fatalf("unexpected version or binding: %+v", result)
	}
	if status, headers, replay := env.request(alice, http.MethodPost, path+"/restore", req, "restore-reports"); status != 201 || headers.Get("Idempotent-Replay") != "true" || !bytes.Equal(body, replay) {
		t.Fatalf("replay: %d", status)
	}
	for _, version := range []string{first.Skill.ManifestVersion, result.Manifest.ManifestVersion} {
		status, _, body = env.request(alice, http.MethodGet, versions+version+file, nil, "")
		if status != 200 || !bytes.Contains(body, []byte(base64.StdEncoding.EncodeToString([]byte("Original")))) {
			t.Fatalf("read: %d %s", status, body)
		}
	}
	if status, _, body := env.request(alice, http.MethodGet, versions+latest.Skill.ManifestVersion+"/content", nil, ""); status != 200 || !bytes.Contains(body, []byte("Daily reports.")) {
		t.Fatalf("lost intermediate version: %d", status)
	}
}

func TestSkillAssetsLev8ReferencesSurviveEditAndRestore(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _ := newSkillLifecycleEnv(t, &stubLocalSkillComputers{})
	catalog := "/v0/tenants/" + acmeTenant + "/skill-manifests"
	const reference = "references/auth-and-config.md"
	read := func(id, version string) string {
		t.Helper()
		status, _, body := env.request(alice, http.MethodGet, catalog+"/"+id+"/versions/"+version+"/file?path="+reference, nil, "")
		if status != http.StatusOK {
			t.Fatalf("read %s@%s: %d %s", id, version, status, body)
		}
		var file httpapi.SkillManifestFileContent
		decode(t, body, &file)
		data, err := base64.StdEncoding.DecodeString(file.ContentBase64)
		if err != nil || len(data) == 0 {
			t.Fatalf("missing reference: %v", err)
		}
		return string(data)
	}
	const builtin = "simplexai_lev8_search"
	doc := read(builtin, "1.0.1")
	publish := func(id, description, text string) httpapi.SkillManifest {
		t.Helper()
		pkg := makeIntegrationSkillZIP(t, "lev8-search", description, true, map[string]string{
			reference:                    text,
			"references/token-budget.md": "Limits",
			"assets/example.txt":         "Example",
		})
		status, _, body := env.uploadAgentSkillPackage(alice, catalog+"?skill_id="+id, pkg, "lev8-search.zip", "lev8-"+id)
		if status != http.StatusCreated {
			t.Fatalf("publish %s: %d %s", id, status, body)
		}
		var manifest httpapi.SkillManifest
		decode(t, body, &manifest)
		return manifest
	}
	first := publish(builtin, "Private instructions", doc)
	if first.SkillId == builtin || read(first.SkillId, first.ManifestVersion) != doc {
		t.Fatal("editing must preserve the reference in a personal copy")
	}
	updated := publish(first.SkillId, "Updated instructions", "New reference")
	if read(updated.SkillId, updated.ManifestVersion) != "New reference" {
		t.Fatal("missing updated reference")
	}
	status, _, body := env.request(alice, http.MethodPost, catalog+"/"+first.SkillId+"/versions/"+first.ManifestVersion+"/restore", map[string]any{}, "lev8-restore")
	if status != http.StatusCreated {
		t.Fatalf("restore: %d %s", status, body)
	}
	var restored httpapi.SkillRestoreResult
	decode(t, body, &restored)
	if restored.Manifest.ManifestVersion == updated.ManifestVersion || read(first.SkillId, restored.Manifest.ManifestVersion) != doc {
		t.Fatal("restoring the personal copy must bring back its original reference")
	}
}
