package localskills

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestCatalogScansSkillTrees(t *testing.T) {
	home := t.TempDir()
	root := filepath.Join(home, ".agents", "skills")
	skill := filepath.Join(root, "review-helper")
	writeSkillFile(t, filepath.Join(skill, "SKILL.md"), "---\nname: review-helper\ndescription: Review changes\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(skill, "scripts", "check.sh"), "#!/bin/sh\nexit 0\n", 0o700)
	now := time.Date(2026, 9, 2, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)

	scan := testCommand(now)
	scan.RuntimeType = "codex"
	scanned := handleOutcome[scannedOutcome](t, catalog, scan)
	if len(scanned.Items) != 1 || scanned.Items[0].Importability != "ready" || scanned.Items[0].Name != "review-helper" {
		t.Fatalf("scan outcome=%+v", scanned)
	}
	if scanned.Items[0].NativeSource != "user" || scanned.Items[0].NativeEnabled == nil || !*scanned.Items[0].NativeEnabled {
		t.Fatal("native inheritance metadata missing")
	}
	if len(scanned.Items[0].RiskFlags) != 2 || scanned.Items[0].RiskFlags[0] != "contains_scripts" || scanned.Items[0].RiskFlags[1] != "contains_executables" {
		t.Fatalf("risk flags=%v", scanned.Items[0].RiskFlags)
	}
}

func TestCatalogMarksUnsafeSymlinkUnsupported(t *testing.T) {
	home := t.TempDir()
	root := filepath.Join(home, ".claude", "skills")
	skill := filepath.Join(root, "safe-skill")
	manifest := filepath.Join(skill, "SKILL.md")
	writeSkillFile(t, manifest, "---\nname: safe-skill\ndescription: Safe\n---\n", 0o600)
	outside := filepath.Join(t.TempDir(), "outside-skill")
	writeSkillFile(t, filepath.Join(outside, "SKILL.md"), "---\nname: outside-skill\ndescription: Outside\n---\n", 0o600)
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := createTestDirectoryLink(outside, filepath.Join(root, "outside-skill")); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 9, 2, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)
	scan := testCommand(now)
	scan.RuntimeType = "claude"
	scanned := handleOutcome[scannedOutcome](t, catalog, scan)
	if len(scanned.Items) != 2 {
		t.Fatalf("items=%+v", scanned.Items)
	}
	var ready, unsupported Candidate
	for _, item := range scanned.Items {
		if item.Importability == "ready" {
			ready = item
		} else {
			unsupported = item
		}
	}
	if ready.Name != "safe-skill" || unsupported.ErrorCode != "LOCAL_SKILL_UNSAFE_PATH" {
		t.Fatalf("ready=%+v unsupported=%+v", ready, unsupported)
	}
}

func TestPackageDigestMatchesTypeScriptContract(t *testing.T) {
	root := t.TempDir()
	skill := filepath.Join(root, "sample-skill")
	writeSkillFile(t, filepath.Join(skill, "SKILL.md"), "---\nname: sample-skill\ndescription: A sample local Skill\n---\n\n# Sample\n", 0o600)
	writeSkillFile(t, filepath.Join(skill, "scripts", "run.sh"), "#!/bin/sh\nexit 0\n", 0o700)
	inspected, err := inspectSkill(skill, os.Getuid())
	if err != nil {
		t.Fatal(err)
	}
	const expected = "d37a492e077c9dbea7ad7de7de46bcf668b12ec8678dc6a569afbc7901d241b0"
	if inspected.PackageSHA256 != expected {
		t.Fatalf("package digest=%s, want TypeScript digest=%s", inspected.PackageSHA256, expected)
	}
}

func openTestCatalog(t *testing.T, home string, now time.Time) *Catalog {
	t.Helper()
	catalog, err := Open(Options{
		HomeDirectory: home, CurrentUID: os.Getuid(),
		Now: func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	return catalog
}

func testCommand(now time.Time) Command {
	return Command{
		Type: wire.TypeExecute, Kind: wire.KindSkillsScan, ProtocolVersion: wire.ProtocolVersion, CommandID: "command-scan",
		RunnerID: "computer-local", TenantID: "tenant-acme", OwnerActorID: "actor-alice",
		ConnectionEpoch: 1, ExpiresAt: now.Add(time.Hour), ScanID: "scan-local-skills",
	}
}

func handleOutcome[T any](t *testing.T, catalog *Catalog, command Command) T {
	t.Helper()
	encoded, err := json.Marshal(command)
	if err != nil {
		t.Fatal(err)
	}
	outcome, err := catalog.Handle(context.Background(), encoded)
	if err != nil {
		t.Fatal(err)
	}
	var decoded T
	if err := json.Unmarshal(outcome, &decoded); err != nil {
		t.Fatal(err)
	}
	return decoded
}

func writeSkillFile(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
}

// The Skills panel distinguishes an inherited Skill from an importable one by
// native_source. Without native discovery for Claude, a Local Claude Agent's
// own Skills are listed as ordinary import candidates and the panel shows none
// of them as inherited.
func TestCatalogReportsClaudeSkillsAsInherited(t *testing.T) {
	home := t.TempDir()
	root := filepath.Join(home, ".claude", "skills")
	writeSkillFile(t, filepath.Join(root, "impeccable", "SKILL.md"),
		"---\nname: impeccable\ndescription: Design quality\n---\n", 0o600)
	// Account-synced Skills sit one level deeper and are not inherited.
	writeSkillFile(t, filepath.Join(root, "synced", "abc123", "xlsx", "SKILL.md"),
		"---\nname: xlsx\ndescription: Spreadsheets\n---\n", 0o600)
	now := time.Date(2026, 9, 2, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)

	scan := testCommand(now)
	scan.RuntimeType = "claude"
	scanned := handleOutcome[scannedOutcome](t, catalog, scan)

	var inherited []string
	for _, item := range scanned.Items {
		if item.NativeSource != "" {
			inherited = append(inherited, item.Name)
		}
	}
	if len(inherited) != 1 || inherited[0] != "impeccable" {
		t.Fatalf("inherited Skills reported as %v (all items %+v)", inherited, scanned.Items)
	}
	for _, item := range scanned.Items {
		if item.Name == "impeccable" && (item.NativeSource != "user" || item.NativeEnabled == nil || !*item.NativeEnabled) {
			t.Fatalf("inheritance metadata missing: %+v", item)
		}
	}
}

func TestCatalogScansAntigravityAndPiSkillTrees(t *testing.T) {
	home := t.TempDir()
	writeSkillFile(t, filepath.Join(home, ".gemini", "config", "skills", "architect", "SKILL.md"),
		"---\nname: architect\ndescription: Sketch types before code\npaths:\n  - \"**/*.ts\"\n---\n# Architect\n", 0o600)
	writeSkillFile(t, filepath.Join(home, ".agents", "skills", "shared-review", "SKILL.md"),
		"---\nname: shared-review\ndescription: Review diffs carefully\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(home, ".pi", "agent", "skills", "pi-tool", "SKILL.md"),
		"---\nname: pi-tool\ndescription: Pi workflow helper\n---\n", 0o600)
	now := time.Date(2026, 9, 2, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)

	agyScan := testCommand(now)
	agyScan.RuntimeType = "antigravity"
	agyOutcome := handleOutcome[scannedOutcome](t, catalog, agyScan)
	if len(agyOutcome.Items) != 2 {
		t.Fatalf("expected 2 antigravity skills, got %+v", agyOutcome.Items)
	}
	byName := map[string]Candidate{}
	for _, item := range agyOutcome.Items {
		byName[item.Name] = item
	}
	if byName["architect"].NativeSource != "antigravity" || byName["architect"].Description != "Sketch types before code" {
		t.Fatalf("unexpected architect candidate: %+v", byName["architect"])
	}
	if byName["shared-review"].NativeSource != "user" || byName["shared-review"].Importability != "ready" {
		t.Fatalf("unexpected shared-review candidate: %+v", byName["shared-review"])
	}

	piScan := testCommand(now)
	piScan.RuntimeType = "pi"
	piOutcome := handleOutcome[scannedOutcome](t, catalog, piScan)
	if len(piOutcome.Items) != 2 {
		t.Fatalf("expected 2 pi skills, got %+v", piOutcome.Items)
	}
}

func TestCatalogCodexBoundary255_256_257PluginsAndRecovery(t *testing.T) {
	home := t.TempDir()
	agentsRoot := filepath.Join(home, ".agents", "skills")
	codexRoot := filepath.Join(home, ".codex", "skills")
	pluginSkillsRoot := filepath.Join(home, ".codex", "plugins", "cache", "market", "acme", "v1", "skills")

	writeSkillFile(t, filepath.Join(codexRoot, ".system", "imagegen", "SKILL.md"),
		"---\nname: imagegen\ndescription: Bundled system skill\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(home, ".codex", "config.toml"),
		"[plugins.\"acme@market\"]\nenabled = true\n", 0o600)
	for i := 1; i <= 255; i++ {
		name := fmt.Sprintf("skill-%03d", i)
		writeSkillFile(t, filepath.Join(agentsRoot, name, "SKILL.md"),
			fmt.Sprintf("---\nname: %s\ndescription: Synthetic skill %03d\n---\n", name, i), 0o600)
	}
	// Duplicate symlink in ~/.codex/skills must not count twice.
	if err := createTestDirectoryLink(filepath.Join(agentsRoot, "skill-001"), filepath.Join(codexRoot, "skill-001")); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)
	runScan := func() scannedOutcome {
		t.Helper()
		scan := testCommand(now)
		scan.RuntimeType = "codex"
		return handleOutcome[scannedOutcome](t, catalog, scan)
	}

	// 255 user skills.
	out255 := runScan()
	if out255.Outcome != wire.OutcomeSucceeded || len(out255.Items) != 255 {
		t.Fatalf("255 scan outcome=%q len=%d", out255.Outcome, len(out255.Items))
	}

	// 256 user skills (+ .system + duplicate symlink).
	writeSkillFile(t, filepath.Join(agentsRoot, "skill-256", "SKILL.md"),
		"---\nname: skill-256\ndescription: Synthetic skill 256\n---\n", 0o600)
	out256 := runScan()
	if out256.Outcome != wire.OutcomeSucceeded || len(out256.Items) != 256 {
		t.Fatalf("256 scan outcome=%q len=%d", out256.Outcome, len(out256.Items))
	}
	for _, item := range out256.Items {
		if item.NativeSource != "user" || item.NativeEnabled == nil || !*item.NativeEnabled {
			t.Fatalf("256 scan lost native metadata on %+v", item)
		}
	}

	// 257 user skills + 2 plugin skills: capped cleanly at 256 without failing, preserving native metadata.
	writeSkillFile(t, filepath.Join(agentsRoot, "skill-257", "SKILL.md"),
		"---\nname: skill-257\ndescription: Synthetic skill 257\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(pluginSkillsRoot, "plugin-a", "SKILL.md"),
		"---\nname: plugin-a\ndescription: Plugin skill A\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(pluginSkillsRoot, "plugin-b", "SKILL.md"),
		"---\nname: plugin-b\ndescription: Plugin skill B\n---\n", 0o600)
	out257 := runScan()
	if out257.Outcome != wire.OutcomeSucceeded || len(out257.Items) != 256 {
		t.Fatalf("257 scan outcome=%q len=%d", out257.Outcome, len(out257.Items))
	}
	if out257.Items[0].NativeSource != "user" || out257.Items[0].NativeEnabled == nil || !*out257.Items[0].NativeEnabled {
		t.Fatalf("257 scan lost native metadata: %+v", out257.Items[0])
	}

	// Shrink back to 253 user skills + 2 plugin skills = 255 total: deterministic recovery with plugin skills included.
	for _, removed := range []string{"skill-001", "skill-002", "skill-003", "skill-004"} {
		if err := os.RemoveAll(filepath.Join(agentsRoot, removed)); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.Remove(filepath.Join(codexRoot, "skill-001"))
	outRecovered1 := runScan()
	outRecovered2 := runScan()
	if outRecovered1.Outcome != wire.OutcomeSucceeded || len(outRecovered1.Items) != 255 {
		t.Fatalf("recovered scan outcome=%q len=%d", outRecovered1.Outcome, len(outRecovered1.Items))
	}
	if len(outRecovered2.Items) != len(outRecovered1.Items) {
		t.Fatalf("recovered scan not deterministic: %d vs %d", len(outRecovered1.Items), len(outRecovered2.Items))
	}
	foundPluginA, foundSkill257 := false, false
	for i, item := range outRecovered1.Items {
		if item.Name != outRecovered2.Items[i].Name {
			t.Fatalf("recovered scan order diverged at %d: %q vs %q", i, item.Name, outRecovered2.Items[i].Name)
		}
		if item.Name == "plugin-a" && item.NativeSource == "acme" {
			foundPluginA = true
		}
		if item.Name == "skill-257" && item.NativeSource == "user" {
			foundSkill257 = true
		}
	}
	if !foundPluginA || !foundSkill257 {
		t.Fatalf("recovered scan missing expected skills: plugin-a=%v skill-257=%v", foundPluginA, foundSkill257)
	}
}
