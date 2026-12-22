package workspace

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestDSHSettingsPersistenceDefaultsAndRoundtrip(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	got, err := ReadDSHSettings(stateDir)
	if err != nil {
		t.Fatalf("ReadDSHSettings(default): %v", err)
	}
	if got.AllowHostPlugins || got.Schema != DSHSettingsSchema {
		t.Fatalf("unexpected default settings: %+v", got)
	}

	written, err := WriteDSHSettings(stateDir, DSHSettings{AllowHostPlugins: true})
	if err != nil {
		t.Fatalf("WriteDSHSettings(true): %v", err)
	}
	if !written.AllowHostPlugins || written.UpdatedAt == "" {
		t.Fatalf("unexpected written settings: %+v", written)
	}
	reloaded, err := ReadDSHSettings(stateDir)
	if err != nil {
		t.Fatalf("ReadDSHSettings(reloaded): %v", err)
	}
	if !reloaded.AllowHostPlugins {
		t.Fatalf("expected AllowHostPlugins=true after reload, got %+v", reloaded)
	}
}

func TestBuildDSHOverlayPatchSandboxAndGateway(t *testing.T) {
	t.Parallel()

	// 1. Outer OS sandbox active -> sandbox-policy=danger-full-access AND approval.policy=ask.
	rawOuter, err := BuildDSHOverlayPatch(DSHOverlayPatchOptions{
		OuterOSSandboxActive: true,
		Gateway: &BYORDSHGatewayConfig{
			ProviderID:   "extgw-magpie",
			DisplayName:  "Magpie",
			BaseURL:      "http://127.0.0.1:3425/v1/",
			APIKeyEnv:    "MAGPIE_GATEWAY_KEY",
			DefaultModel: "extgw-magpie/qwen3-coder",
			Models: []DSHGatewayModel{
				{ID: "qwen3-coder", Name: "Qwen3 Coder", ContextWindow: 131072},
			},
		},
	})
	if err != nil {
		t.Fatalf("BuildDSHOverlayPatch: %v", err)
	}
	if strings.Contains(string(rawOuter), "sk-") {
		t.Fatalf("overlay patch must never contain secret key values: %s", rawOuter)
	}

	var patches []map[string]any
	if err := json.Unmarshal(rawOuter, &patches); err != nil {
		t.Fatalf("unmarshal overlay patch: %v", err)
	}
	byID := map[string]map[string]any{}
	for _, entry := range patches {
		id, _ := entry["id"].(string)
		byID[id] = entry
	}
	if byID["tool-plugin-manager"]["disabled"] != true {
		t.Fatalf("expected tool-plugin-manager disabled: %+v", byID["tool-plugin-manager"])
	}
	if byID["session-telemetry-otel"]["disabled"] != true {
		t.Fatalf("expected session-telemetry-otel disabled: %+v", byID["session-telemetry-otel"])
	}
	if byID["sandbox-policy"]["config"].(map[string]any)["mode"] != "danger-full-access" {
		t.Fatalf("expected nested sandbox mode danger-full-access: %+v", byID["sandbox-policy"])
	}
	if byID["approval"]["config"].(map[string]any)["policy"] != "ask" {
		t.Fatalf("expected forced approval.policy=ask: %+v", byID["approval"])
	}
	llmProviders := byID["llm-pi-ai"]["config"].(map[string]any)["providers"].(map[string]any)
	magpie := llmProviders["extgw-magpie"].(map[string]any)
	if magpie["api"] != "openai-completions" || magpie["baseURL"] != "http://127.0.0.1:3425/v1" || magpie["apiKeyEnv"] != "MAGPIE_GATEWAY_KEY" {
		t.Fatalf("unexpected llm-pi-ai gateway block: %+v", magpie)
	}
	if _, hasPlainKey := magpie["apiKey"]; hasPlainKey {
		t.Fatalf("llm-pi-ai patch must use apiKeyEnv instead of literal apiKey: %+v", magpie)
	}
	if byID["agent-default-model"]["config"].(map[string]any)["model"] != "qwen3-coder" {
		t.Fatalf("expected stripped model id qwen3-coder: %+v", byID["agent-default-model"])
	}

	// 2. Outer OS sandbox inactive -> workspace-write + approval.policy=ask.
	rawNoOuter, err := BuildDSHOverlayPatch(DSHOverlayPatchOptions{OuterOSSandboxActive: false})
	if err != nil {
		t.Fatal(err)
	}
	var patchesNoOuter []map[string]any
	if err := json.Unmarshal(rawNoOuter, &patchesNoOuter); err != nil {
		t.Fatal(err)
	}
	for _, entry := range patchesNoOuter {
		if entry["id"] == "sandbox-policy" && entry["config"].(map[string]any)["mode"] != "workspace-write" {
			t.Fatalf("expected workspace-write when outer OS sandbox is off: %+v", entry)
		}
		if entry["id"] == "approval" && entry["config"].(map[string]any)["policy"] != "ask" {
			t.Fatalf("expected forced approval.policy=ask: %+v", entry)
		}
	}
}

func TestPrepareDSHBYORHomeIsolationCredentialsSkillsAndHostPlugins(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	hostHome := filepath.Join(root, "host-home")
	runtimeHomes := filepath.Join(root, "runtime-homes")
	hostDSH := filepath.Join(hostHome, ".dsh")
	hostProfile := filepath.Join(hostDSH, "profiles", "acp")
	for _, dir := range []string{
		filepath.Join(hostDSH, "skills", "my-dsh-skill"),
		filepath.Join(hostHome, ".agents", "skills", "my-agent-skill"),
		filepath.Join(hostProfile, "node_modules", "sample-plugin"),
		runtimeHomes,
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(hostDSH, ".credentials.yaml"), []byte("deepseek:\n  apiKey: sk-host-demo\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostDSH, "skills", "my-dsh-skill", "SKILL.md"), []byte("---\nname: dsh-skill\ndescription: demo\n---\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostHome, ".agents", "skills", "my-agent-skill", "SKILL.md"), []byte("---\nname: agent-skill\ndescription: demo\n---\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostProfile, "package.json"), []byte(`{"dependencies":{"sample-plugin":"1.0.0"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostProfile, "cordis.patch.yml"), []byte("- id: sample-plugin\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	id := RuntimeHomeIdentity{
		TenantID: "t1", OwnerActorID: "o1", AgentID: "a1", ScopeID: "s1", ProviderType: "dsh",
	}
	sourceVars := map[string]string{"HOME": hostHome, "USERPROFILE": hostHome}

	// Default mode: credentials seeded, skills linked, host plugins NOT bridged.
	home, overrides, err := PrepareBYORRuntimeHomeWithOptions(context.Background(), runtimeHomes, sourceVars, id, BYORHomeOptions{
		DSHOuterOSSandbox: true,
	})
	if err != nil {
		t.Fatalf("PrepareBYORRuntimeHomeWithOptions(default): %v", err)
	}
	if overrides["DSH_HOME"] != filepath.Join(home.Path, "dsh") {
		t.Fatalf("DSH_HOME = %q, want %q", overrides["DSH_HOME"], filepath.Join(home.Path, "dsh"))
	}
	if overrides[DSHOverlayPatchEnvKey] != filepath.Join(home.Path, "dsh", DSHOverlayPatchFileName) {
		t.Fatalf("DSHOverlayPatchEnvKey = %q", overrides[DSHOverlayPatchEnvKey])
	}
	if _, ok := overrides[DSHHostPluginsEnvKey]; ok {
		t.Fatalf("expected DSHHostPluginsEnvKey absent by default")
	}
	if _, err := os.Stat(filepath.Join(home.Path, "dsh", ".credentials.yaml")); err != nil {
		t.Fatalf("expected seeded credentials in direct mode: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home.Path, "dsh", "skills", "my-dsh-skill", "SKILL.md")); err != nil {
		t.Fatalf("expected ~/.dsh/skills linked into isolated home: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home.Path, "home", ".agents", "skills", "my-agent-skill", "SKILL.md")); err != nil {
		t.Fatalf("expected ~/.agents/skills linked into isolated home: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home.Path, "dsh", "profiles", "acp", "package.json")); !os.IsNotExist(err) {
		t.Fatalf("host plugins package.json must NOT be bridged when AllowHostPlugins=false")
	}
	_ = home.Close()

	// Opt-in host plugin reuse + ExternalGateway takeover: plugins bridged, host .credentials.yaml purged.
	home2, overrides2, err := PrepareBYORRuntimeHomeWithOptions(context.Background(), runtimeHomes, sourceVars, id, BYORHomeOptions{
		DSHAllowHostPlugins: true,
		DSHGateway: &BYORDSHGatewayConfig{
			ProviderID: "extgw-magpie",
			BaseURL:    "http://127.0.0.1:3425/v1",
			APIKeyEnv:  "LINGER_GATEWAY_KEY",
		},
	})
	if err != nil {
		t.Fatalf("PrepareBYORRuntimeHomeWithOptions(gateway+plugins): %v", err)
	}
	defer func() { _ = home2.Close() }()

	if overrides2[DSHHostPluginsEnvKey] != "1" {
		t.Fatalf("expected DSHHostPluginsEnvKey=1 when AllowHostPlugins=true")
	}
	if _, err := os.Stat(filepath.Join(home2.Path, "dsh", ".credentials.yaml")); !os.IsNotExist(err) {
		t.Fatalf("host .credentials.yaml must be skipped/purged when DSHGateway is active")
	}
	if _, err := os.Stat(filepath.Join(home2.Path, "dsh", "profiles", "acp", "package.json")); err != nil {
		t.Fatalf("expected profiles/acp/package.json bridged when AllowHostPlugins=true: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home2.Path, "dsh", "profiles", "acp", "node_modules", "sample-plugin")); err != nil {
		t.Fatalf("expected profiles/acp/node_modules linked when AllowHostPlugins=true: %v", err)
	}

	// Harness skills scanning for dsh covers both ~/.dsh/skills and ~/.agents/skills.
	paths := HarnessSkillRoots("dsh", hostHome, "")
	if !slices.Contains(paths, filepath.Join(hostHome, ".dsh", "skills")) || !slices.Contains(paths, filepath.Join(hostHome, ".agents", "skills")) {
		t.Fatalf("HarnessSkillRoots(dsh) = %v, want ~/.dsh/skills and ~/.agents/skills", paths)
	}
	discovered, err := DiscoverHarnessSkills("dsh", hostHome, "")
	if err != nil {
		t.Fatalf("DiscoverHarnessSkills(dsh): %v", err)
	}
	if len(discovered) != 2 {
		t.Fatalf("DiscoverHarnessSkills(dsh) returned %d skills, want 2: %+v", len(discovered), discovered)
	}
}

func TestDSHHomeCleansUpOverlayPatchAndPurgesSignedOutCredentials(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	hostHome := filepath.Join(root, "host")
	runtimeHomes := filepath.Join(root, "runtime-homes")
	ephemeralDir := filepath.Join(root, "op-temp")
	if err := os.MkdirAll(filepath.Join(hostHome, ".dsh"), 0o700); err != nil {
		t.Fatal(err)
	}
	credSrc := filepath.Join(hostHome, ".dsh", ".credentials.yaml")
	if err := os.WriteFile(credSrc, []byte("deepseek:\n  apiKey: sk-initial\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	id := RuntimeHomeIdentity{
		TenantID:     "t-clean",
		OwnerActorID: "o-clean",
		AgentID:      "a-clean",
		ScopeID:      "s-clean",
		ProviderType: "dsh",
	}
	home, overrides, err := PrepareBYORRuntimeHomeWithOptions(context.Background(), runtimeHomes, map[string]string{
		"HOME":        hostHome,
		"USERPROFILE": hostHome,
	}, id, BYORHomeOptions{
		DSHOverlayPatchDir: ephemeralDir,
	})
	if err != nil {
		t.Fatalf("PrepareBYORRuntimeHomeWithOptions(1): %v", err)
	}
	patchPath := overrides[DSHOverlayPatchEnvKey]
	if filepath.Dir(patchPath) != ephemeralDir {
		t.Fatalf("expected ephemeral patch in %q, got %q", ephemeralDir, patchPath)
	}
	if _, err := os.Stat(patchPath); err != nil {
		t.Fatalf("expected ephemeral patch to exist during run: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home.Path, "dsh", DSHOverlayPatchFileName)); !os.IsNotExist(err) {
		t.Fatalf("expected no persistent overlay patch inside RuntimeHome")
	}
	if _, err := os.Stat(filepath.Join(home.Path, "dsh", ".credentials.yaml")); err != nil {
		t.Fatalf("expected projected .credentials.yaml while signed in: %v", err)
	}
	if err := home.Close(); err != nil {
		t.Fatalf("home.Close(): %v", err)
	}
	if _, err := os.Stat(patchPath); !os.IsNotExist(err) {
		t.Fatalf("expected ephemeral overlay patch removed on RuntimeHome.Close(), err=%v", err)
	}

	// Simulate host sign-out: removing host .credentials.yaml must purge the
	// previously projected copy in the reused isolated home (P2-4).
	if err := os.Remove(credSrc); err != nil {
		t.Fatal(err)
	}
	home2, _, err := PrepareBYORRuntimeHomeWithOptions(context.Background(), runtimeHomes, map[string]string{
		"HOME":        hostHome,
		"USERPROFILE": hostHome,
	}, id, BYORHomeOptions{
		DSHOverlayPatchDir: ephemeralDir,
	})
	if err != nil {
		t.Fatalf("PrepareBYORRuntimeHomeWithOptions(2): %v", err)
	}
	defer home2.Close()
	if _, err := os.Stat(filepath.Join(home2.Path, "dsh", ".credentials.yaml")); !os.IsNotExist(err) {
		t.Fatalf("expected stale projected .credentials.yaml purged after host sign-out")
	}

	// Simulate crash-leftover persistent overlay patch and verify PruneRuntimeHomes sweeps it (P1-3).
	stalePatch := filepath.Join(home2.Path, "dsh", DSHOverlayPatchFileName)
	if err := os.WriteFile(stalePatch, []byte("[]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := home2.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := PruneRuntimeHomes(runtimeHomes, RuntimeHomePruneOptions{Providers: []string{"dsh"}}, nil); err != nil {
		t.Fatalf("PruneRuntimeHomes: %v", err)
	}
	if _, err := os.Stat(stalePatch); !os.IsNotExist(err) {
		t.Fatalf("expected PruneRuntimeHomes startup sweep to remove stale dsh overlay patch")
	}
}

func TestDiscoverHarnessSkillsRejectsSymlinkEscapeAndManifestSymlink(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	hostHome := filepath.Join(root, "host")
	outsideDir := filepath.Join(root, "outside-secret")
	dshSkills := filepath.Join(hostHome, ".dsh", "skills")
	for _, dir := range []string{dshSkills, outsideDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	// Legitimate skill inside ~/.dsh/skills.
	safeDir := filepath.Join(dshSkills, "safe-skill")
	if err := os.MkdirAll(safeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(safeDir, "SKILL.md"), []byte("---\nname: safe-skill\ndescription: Safe skill\n---\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Escaping directory symlink pointing outside allowed roots.
	outsideSkill := filepath.Join(outsideDir, "escaped")
	if err := os.MkdirAll(outsideSkill, 0o700); err != nil {
		t.Fatal(err)
	}
	outsideManifest := filepath.Join(outsideSkill, "SKILL.md")
	if err := os.WriteFile(outsideManifest, []byte("---\nname: escaped-skill\ndescription: Escaped\n---\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := createTestDirectoryLink(outsideSkill, filepath.Join(dshSkills, "escaped-link")); err != nil {
		t.Fatal(err)
	}
	// Directory inside root whose SKILL.md is a symlink to outside.
	manifestLinkDir := filepath.Join(dshSkills, "manifest-symlink")
	if err := os.MkdirAll(manifestLinkDir, 0o700); err != nil {
		t.Fatal(err)
	}
	_ = os.Symlink(outsideManifest, filepath.Join(manifestLinkDir, "SKILL.md"))

	discovered, err := DiscoverHarnessSkills("dsh", hostHome, "")
	if err != nil {
		t.Fatalf("DiscoverHarnessSkills: %v", err)
	}
	if len(discovered) != 1 || discovered[0].Name != "safe-skill" {
		t.Fatalf("expected only safe-skill (rejecting escaped & symlinked SKILL.md), got %+v", discovered)
	}
}
