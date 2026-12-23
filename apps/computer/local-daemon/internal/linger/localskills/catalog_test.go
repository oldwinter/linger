package localskills

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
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

func TestCatalogCodexReservesSlotsForExplicitlyPinnedAndEnabledOverLeadingDisabledAndInvalid(t *testing.T) {
	now := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)

	t.Run("256_user_plus_explicitly_enabled_codex_zz_pinned", func(t *testing.T) {
		home := t.TempDir()
		agentsRoot := filepath.Join(home, ".agents", "skills")
		codexRoot := filepath.Join(home, ".codex", "skills")

		for i := 1; i <= 256; i++ {
			name := fmt.Sprintf("skill-%03d", i)
			writeSkillFile(t, filepath.Join(agentsRoot, name, "SKILL.md"),
				fmt.Sprintf("---\nname: %s\ndescription: User skill %03d\n---\n", name, i), 0o600)
		}
		writeSkillFile(t, filepath.Join(codexRoot, "zz-pinned", "SKILL.md"),
			"---\nname: zz-pinned\ndescription: Explicitly enabled codex skill\n---\n", 0o600)
		writeSkillFile(t, filepath.Join(home, ".codex", "config.toml"),
			"[[skills.config]]\npath = \"skills/zz-pinned/SKILL.md\"\nenabled = true\n", 0o600)

		catalog := openTestCatalog(t, home, now)
		scan := testCommand(now)
		scan.RuntimeType = "codex"
		out := handleOutcome[scannedOutcome](t, catalog, scan)
		if out.Outcome != wire.OutcomeSucceeded || len(out.Items) != 256 {
			t.Fatalf("scan outcome=%q len=%d, want succeeded/256", out.Outcome, len(out.Items))
		}
		byName := make(map[string]Candidate, len(out.Items))
		for _, item := range out.Items {
			byName[item.Name] = item
		}
		pinned, ok := byName["zz-pinned"]
		if !ok {
			t.Fatal("explicitly enabled codex skill zz-pinned was omitted from catalog scan")
		}
		if pinned.Importability != "ready" || pinned.NativeSource != "codex" || pinned.NativeEnabled == nil || !*pinned.NativeEnabled {
			t.Fatalf("zz-pinned metadata incomplete: %+v", pinned)
		}
		if _, hasOmitted := byName["skill-256"]; hasOmitted {
			t.Fatal("displaced skill-256 should not have crowded out zz-pinned")
		}
	})

	t.Run("leading_disabled_and_invalid_entries_never_crowd_out_256_enabled", func(t *testing.T) {
		home := t.TempDir()
		agentsRoot := filepath.Join(home, ".agents", "skills")

		var cfg strings.Builder
		for i := 1; i <= 60; i++ {
			name := fmt.Sprintf("aaa-disabled-%03d", i)
			writeSkillFile(t, filepath.Join(agentsRoot, name, "SKILL.md"),
				fmt.Sprintf("---\nname: %s\ndescription: Disabled skill %03d\n---\n", name, i), 0o600)
			fmt.Fprintf(&cfg, "[[skills.config]]\nname = %q\nenabled = false\n", name)
		}
		for i := 1; i <= 40; i++ {
			name := fmt.Sprintf("bbb-invalid-%03d", i)
			writeSkillFile(t, filepath.Join(agentsRoot, name, "SKILL.md"),
				"---\nname: [broken-yaml\n---\n", 0o600)
		}
		for i := 1; i <= 256; i++ {
			name := fmt.Sprintf("zzz-enabled-%03d", i)
			writeSkillFile(t, filepath.Join(agentsRoot, name, "SKILL.md"),
				fmt.Sprintf("---\nname: %s\ndescription: Enabled skill %03d\n---\n", name, i), 0o600)
		}
		writeSkillFile(t, filepath.Join(home, ".codex", "config.toml"), cfg.String(), 0o600)

		catalog := openTestCatalog(t, home, now)
		scan := testCommand(now)
		scan.RuntimeType = "codex"
		out := handleOutcome[scannedOutcome](t, catalog, scan)
		if out.Outcome != wire.OutcomeSucceeded || len(out.Items) != 256 {
			t.Fatalf("scan outcome=%q len=%d, want succeeded/256", out.Outcome, len(out.Items))
		}
		byName := make(map[string]Candidate, len(out.Items))
		for _, item := range out.Items {
			byName[item.Name] = item
		}
		for i := 1; i <= 256; i++ {
			name := fmt.Sprintf("zzz-enabled-%03d", i)
			cand, ok := byName[name]
			if !ok {
				t.Fatalf("enabled skill %s was crowded out by leading disabled/invalid entries", name)
			}
			if cand.NativeEnabled == nil || !*cand.NativeEnabled || cand.NativeSource != "user" {
				t.Fatalf("enabled skill %s lost native metadata: %+v", name, cand)
			}
		}
	})
}

func TestCatalogScanExceeding4096ReportsLimitErrorAndRecoversWithDisabledMetadata(t *testing.T) {
	home := t.TempDir()
	agentsRoot := filepath.Join(home, ".agents", "skills")
	writeSkillFile(t, filepath.Join(agentsRoot, "off-skill", "SKILL.md"),
		"---\nname: off-skill\ndescription: Disabled skill\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(agentsRoot, "on-skill", "SKILL.md"),
		"---\nname: on-skill\ndescription: Enabled skill\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(home, ".codex", "config.toml"),
		"[[skills.config]]\nname = \"off-skill\"\nenabled = false\n", 0o600)

	// Populate > 4096 raw entries in ~/.agents/skills so scan hits the bounded
	// limit rather than swallowing native errors and falling back to unbounded
	// os.ReadDir without native_enabled=false.
	for i := 0; i < 4100; i++ {
		if err := os.WriteFile(filepath.Join(agentsRoot, fmt.Sprintf("junk-%04d", i)), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	now := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)

	codexScan := testCommand(now)
	codexScan.RuntimeType = "codex"
	failedCodex := handleOutcome[failedOutcome](t, catalog, codexScan)
	if failedCodex.Outcome != wire.OutcomeFailed || failedCodex.Error.Code != "LOCAL_SKILL_LIMIT_EXCEEDED" {
		t.Fatalf("expected LOCAL_SKILL_LIMIT_EXCEEDED for >4096 codex root, got %+v", failedCodex)
	}

	// Non-codex runtime scan must also enforce the bounded 4096-entry limit.
	claudeRoot := filepath.Join(home, ".claude", "skills")
	if err := os.MkdirAll(claudeRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 4100; i++ {
		if err := os.WriteFile(filepath.Join(claudeRoot, fmt.Sprintf("junk-%04d", i)), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	claudeScan := testCommand(now)
	claudeScan.RuntimeType = "claude"
	failedClaude := handleOutcome[failedOutcome](t, catalog, claudeScan)
	if failedClaude.Outcome != wire.OutcomeFailed || failedClaude.Error.Code != "LOCAL_SKILL_LIMIT_EXCEEDED" {
		t.Fatalf("expected LOCAL_SKILL_LIMIT_EXCEEDED for >4096 claude root, got %+v", failedClaude)
	}

	// Remove excess entries -> codex scan recovers and preserves native_enabled=false.
	for i := 0; i < 4100; i++ {
		if err := os.Remove(filepath.Join(agentsRoot, fmt.Sprintf("junk-%04d", i))); err != nil {
			t.Fatal(err)
		}
	}
	recovered := handleOutcome[scannedOutcome](t, catalog, codexScan)
	if recovered.Outcome != wire.OutcomeSucceeded || len(recovered.Items) != 2 {
		t.Fatalf("recovered scan outcome=%q len=%d, want succeeded/2", recovered.Outcome, len(recovered.Items))
	}
	byName := make(map[string]Candidate, len(recovered.Items))
	for _, item := range recovered.Items {
		byName[item.Name] = item
	}
	off, ok := byName["off-skill"]
	if !ok || off.NativeEnabled == nil || *off.NativeEnabled {
		t.Fatalf("recovered scan lost native_enabled=false on off-skill: %+v", off)
	}
	on, ok := byName["on-skill"]
	if !ok || on.NativeEnabled == nil || !*on.NativeEnabled {
		t.Fatalf("recovered scan lost native_enabled=true on on-skill: %+v", on)
	}
}

func TestCatalogPackageMatchesExpectedDigestAcrossSameNameRoots(t *testing.T) {
	home := t.TempDir()
	agentsRoot := filepath.Join(home, ".agents", "skills")
	codexRoot := filepath.Join(home, ".codex", "skills")

	// 255 distinct user skills + same-name user/report (USER template) and
	// explicitly enabled codex/report (CODEX template). Scan reports codex/report
	// as ready with its package digest; packaging with that expected digest must
	// continue past user/report and package codex/report rather than failing with
	// LOCAL_SKILL_CHANGED (P2-2).
	for i := 1; i <= 255; i++ {
		name := fmt.Sprintf("skill-%03d", i)
		writeSkillFile(t, filepath.Join(agentsRoot, name, "SKILL.md"),
			fmt.Sprintf("---\nname: %s\ndescription: Skill %03d\n---\n", name, i), 0o600)
	}
	writeSkillFile(t, filepath.Join(agentsRoot, "report", "SKILL.md"),
		"---\nname: report\ndescription: Shared report skill\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(agentsRoot, "report", "references", "template.md"),
		"USER_TEMPLATE\n", 0o600)

	writeSkillFile(t, filepath.Join(codexRoot, "report", "SKILL.md"),
		"---\nname: report\ndescription: Shared report skill\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(codexRoot, "report", "references", "template.md"),
		"CODEX_TEMPLATE\n", 0o600)
	writeSkillFile(t, filepath.Join(home, ".codex", "config.toml"),
		"[[skills.config]]\npath = \"skills/report/SKILL.md\"\nenabled = true\n", 0o600)

	now := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)

	scan := testCommand(now)
	scan.RuntimeType = "codex"
	scanned := handleOutcome[scannedOutcome](t, catalog, scan)
	if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 256 {
		t.Fatalf("scan outcome=%q len=%d, want succeeded/256", scanned.Outcome, len(scanned.Items))
	}
	var reportCand Candidate
	found := false
	for _, item := range scanned.Items {
		if item.Name == "report" {
			reportCand = item
			found = true
			break
		}
	}
	if !found || reportCand.Importability != "ready" || reportCand.NativeSource != "codex" {
		t.Fatalf("expected ready codex report candidate, got found=%v %+v", found, reportCand)
	}

	pkgCmd := Command{
		Type: wire.TypeExecute, Kind: wire.KindSkillsPackage, ProtocolVersion: wire.ProtocolVersion,
		CommandID: "command-package", RunnerID: "computer-local", TenantID: "tenant-acme",
		OwnerActorID: "actor-alice", ConnectionEpoch: 1, ExpiresAt: now.Add(time.Hour),
		RuntimeType: "codex", SkillName: "report", ExpectedPackageSHA256: reportCand.PackageSHA256,
	}
	packaged := handleOutcome[packagedOutcome](t, catalog, pkgCmd)
	if packaged.Outcome != wire.OutcomeSucceeded || packaged.PackageSHA256 != reportCand.PackageSHA256 {
		t.Fatalf("package failed or digest mismatch: %+v", packaged)
	}
	zipBytes, err := base64.StdEncoding.DecodeString(packaged.ArchiveZIPBase64)
	if err != nil {
		t.Fatalf("decode archive zip: %v", err)
	}
	reader, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		t.Fatalf("open archive zip: %v", err)
	}
	var templateContent string
	for _, f := range reader.File {
		if f.Name == "report/references/template.md" {
			rc, openErr := f.Open()
			if openErr != nil {
				t.Fatal(openErr)
			}
			raw, readErr := io.ReadAll(rc)
			_ = rc.Close()
			if readErr != nil {
				t.Fatal(readErr)
			}
			templateContent = string(raw)
		}
	}
	if templateContent != "CODEX_TEMPLATE\n" {
		t.Fatalf("packaged template.md = %q, want CODEX_TEMPLATE\\n", templateContent)
	}

	// A bogus expected digest that matches neither root still fails with LOCAL_SKILL_CHANGED.
	pkgCmd.CommandID = "command-package-stale"
	pkgCmd.ExpectedPackageSHA256 = strings.Repeat("a", 64)
	staleOutcome := handleOutcome[failedOutcome](t, catalog, pkgCmd)
	if staleOutcome.Outcome != wire.OutcomeFailed || staleOutcome.Error.Code != "LOCAL_SKILL_CHANGED" {
		t.Fatalf("expected LOCAL_SKILL_CHANGED for stale digest, got %+v", staleOutcome)
	}
}

func TestCatalogScanBoundsAllOtherRuntimesWith4100HiddenEntries(t *testing.T) {
	now := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	cases := []struct {
		runtime string
		relRoot string
	}{
		{runtime: "claude", relRoot: filepath.Join(".claude", "skills")},
		{runtime: "cursor", relRoot: filepath.Join(".cursor", "skills")},
		{runtime: "pi", relRoot: filepath.Join(".pi", "agent", "skills")},
		{runtime: "dsh", relRoot: filepath.Join(".dsh", "skills")},
	}
	for _, tc := range cases {
		t.Run(tc.runtime, func(t *testing.T) {
			home := t.TempDir()
			root := filepath.Join(home, tc.relRoot)
			if err := os.MkdirAll(root, 0o700); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 4100; i++ {
				if err := os.WriteFile(filepath.Join(root, fmt.Sprintf(".hidden-%04d", i)), nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			catalog := openTestCatalog(t, home, now)
			scan := testCommand(now)
			scan.RuntimeType = tc.runtime
			out := handleOutcome[failedOutcome](t, catalog, scan)
			if out.Outcome != wire.OutcomeFailed || out.Error.Code != "LOCAL_SKILL_LIMIT_EXCEEDED" {
				t.Fatalf("runtime %s with 4100 hidden entries: got %+v, want LOCAL_SKILL_LIMIT_EXCEEDED", tc.runtime, out)
			}
		})
	}
}

func TestCatalogCodexScanFailsOnUnreadableConfigWithoutWashingDisabledState(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX chmod 000 does not block owner reads on Windows")
	}
	if os.Geteuid() == 0 {
		t.Skip("root bypasses POSIX 000 file permissions")
	}

	home := t.TempDir()
	agentsRoot := filepath.Join(home, ".agents", "skills")
	writeSkillFile(t, filepath.Join(agentsRoot, "off-skill", "SKILL.md"),
		"---\nname: off-skill\ndescription: Disabled skill\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(agentsRoot, "on-skill", "SKILL.md"),
		"---\nname: on-skill\ndescription: Enabled skill\n---\n", 0o600)
	cfgPath := filepath.Join(home, ".codex", "config.toml")
	writeSkillFile(t, cfgPath, "[[skills.config]]\nname = \"off-skill\"\nenabled = false\n", 0o600)

	now := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)
	scan := testCommand(now)
	scan.RuntimeType = "codex"

	// Baseline: off-skill is reported with native_enabled=false.
	baseline := handleOutcome[scannedOutcome](t, catalog, scan)
	if baseline.Outcome != wire.OutcomeSucceeded || len(baseline.Items) != 2 {
		t.Fatalf("baseline scan outcome=%q len=%d", baseline.Outcome, len(baseline.Items))
	}
	var baselineOff Candidate
	for _, item := range baseline.Items {
		if item.Name == "off-skill" {
			baselineOff = item
		}
	}
	if baselineOff.NativeEnabled == nil || *baselineOff.NativeEnabled {
		t.Fatalf("baseline off-skill missing native_enabled=false: %+v", baselineOff)
	}

	// Make config.toml unreadable (chmod 000): scan MUST fail explicitly instead
	// of succeeding and washing native_enabled=false into unmarked ready (P2-5).
	if err := os.Chmod(cfgPath, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.Chmod(cfgPath, 0o600)
	})
	failed := handleOutcome[failedOutcome](t, catalog, scan)
	if failed.Outcome != wire.OutcomeFailed || failed.Error.Code != "LOCAL_SKILL_CONFIG_UNREADABLE" {
		t.Fatalf("unreadable config.toml scan = %+v, want failed LOCAL_SKILL_CONFIG_UNREADABLE", failed)
	}

	// Restore readable permissions: scan recovers cleanly with native_enabled=false.
	if err := os.Chmod(cfgPath, 0o600); err != nil {
		t.Fatal(err)
	}
	recovered := handleOutcome[scannedOutcome](t, catalog, scan)
	if recovered.Outcome != wire.OutcomeSucceeded || len(recovered.Items) != 2 {
		t.Fatalf("recovered scan outcome=%q len=%d", recovered.Outcome, len(recovered.Items))
	}
	for _, item := range recovered.Items {
		if item.Name == "off-skill" && (item.NativeEnabled == nil || *item.NativeEnabled) {
			t.Fatalf("recovered off-skill lost native_enabled=false: %+v", item)
		}
	}
}

func TestCatalogCodexAgentsAliasDoesNotPreemptReadyCodexSkill(t *testing.T) {
	home := t.TempDir()
	agentsRoot := filepath.Join(home, ".agents", "skills")
	codexRoot := filepath.Join(home, ".codex", "skills")

	// Cross-root alias: ~/.agents/skills/report-alias -> ~/.codex/skills/report.
	// ~/.agents/skills is scanned first, so the alias must NOT occupy seenDirs
	// and downgrade codex/report to unsupported with a zero digest (P2-2).
	codexReport := filepath.Join(codexRoot, "report")
	writeSkillFile(t, filepath.Join(codexReport, "SKILL.md"),
		"---\nname: report\ndescription: Codex report skill\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(codexReport, "references", "template.md"),
		"CODEX_REPORT\n", 0o600)
	if err := os.MkdirAll(agentsRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := createTestDirectoryLink(codexReport, filepath.Join(agentsRoot, "report-alias")); err != nil {
		t.Fatal(err)
	}

	// Intra-root alias sorted before real directory: ~/.agents/skills/aaa-alias -> my-skill.
	userSkill := filepath.Join(agentsRoot, "my-skill")
	writeSkillFile(t, filepath.Join(userSkill, "SKILL.md"),
		"---\nname: my-skill\ndescription: User skill\n---\n", 0o600)
	if err := createTestDirectoryLink(userSkill, filepath.Join(agentsRoot, "aaa-alias")); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)
	scan := testCommand(now)
	scan.RuntimeType = "codex"
	scanned := handleOutcome[scannedOutcome](t, catalog, scan)
	if scanned.Outcome != wire.OutcomeSucceeded {
		t.Fatalf("scan outcome = %q, want succeeded", scanned.Outcome)
	}
	byName := make(map[string]Candidate, len(scanned.Items))
	for _, item := range scanned.Items {
		byName[item.Name] = item
	}
	zeroSHA := strings.Repeat("0", 64)
	for _, name := range []string{"report", "my-skill"} {
		cand, ok := byName[name]
		if !ok {
			t.Fatalf("missing ready candidate %q in %+v", name, scanned.Items)
		}
		if cand.Importability != "ready" || cand.PackageSHA256 == "" || cand.PackageSHA256 == zeroSHA {
			t.Fatalf("candidate %q was preempted by alias: %+v", name, cand)
		}
	}

	// Confirm packaging report with the scanned digest succeeds.
	pkgCmd := Command{
		Type: wire.TypeExecute, Kind: wire.KindSkillsPackage, ProtocolVersion: wire.ProtocolVersion,
		CommandID: "command-package-alias", RunnerID: "computer-local", TenantID: "tenant-acme",
		OwnerActorID: "actor-alice", ConnectionEpoch: 1, ExpiresAt: now.Add(time.Hour),
		RuntimeType: "codex", SkillName: "report", ExpectedPackageSHA256: byName["report"].PackageSHA256,
	}
	packaged := handleOutcome[packagedOutcome](t, catalog, pkgCmd)
	if packaged.Outcome != wire.OutcomeSucceeded || packaged.PackageSHA256 != byName["report"].PackageSHA256 {
		t.Fatalf("package report failed: %+v", packaged)
	}
}

func TestInspectSkillBoundsLargeDirectoryRead(t *testing.T) {
	root := t.TempDir()
	skillDir := filepath.Join(root, "huge-skill")
	writeSkillFile(t, filepath.Join(skillDir, "SKILL.md"),
		"---\nname: huge-skill\ndescription: Huge skill dir\n---\n", 0o600)
	refsDir := filepath.Join(skillDir, "references")
	if err := os.MkdirAll(refsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < maxLocalSkillScanEntries+4; i++ {
		if err := os.WriteFile(filepath.Join(refsDir, fmt.Sprintf("doc-%04d.md", i)), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	_, err := inspectSkill(skillDir, os.Getuid())
	typed := asCatalogError(err)
	if typed == nil || typed.Code != "LOCAL_SKILL_LIMIT_EXCEEDED" {
		t.Fatalf("inspectSkill on 4100-file dir = %v, want LOCAL_SKILL_LIMIT_EXCEEDED", err)
	}
}

func TestCatalogScanClassifiesAndSanitizesPermissionErrorsWithoutPathLeak(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX chmod 000 does not block owner reads on Windows")
	}
	if os.Geteuid() == 0 {
		t.Skip("root bypasses POSIX 000 file permissions")
	}

	now := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)

	assertSanitizedFailure := func(t *testing.T, catalog *Catalog, home, runtimeType, wantCode string) {
		t.Helper()
		scan := testCommand(now)
		scan.RuntimeType = runtimeType
		encoded, err := json.Marshal(scan)
		if err != nil {
			t.Fatal(err)
		}
		rawOutcome, err := catalog.Handle(context.Background(), encoded)
		if err != nil {
			t.Fatal(err)
		}
		rawJSON := string(rawOutcome)
		if strings.Contains(rawJSON, home) || strings.Contains(rawJSON, filepath.Base(home)) {
			t.Fatalf("error JSON leaked host HOME path %q: %s", home, rawJSON)
		}
		var failed failedOutcome
		if err := json.Unmarshal(rawOutcome, &failed); err != nil {
			t.Fatalf("unmarshal failed outcome: %v (%s)", err, rawJSON)
		}
		if failed.Outcome != wire.OutcomeFailed || failed.Error.Code != wantCode {
			t.Fatalf("runtime %s error = %+v, want failed %s", runtimeType, failed, wantCode)
		}
	}

	t.Run("unreadable_codex_config_toml", func(t *testing.T) {
		home := t.TempDir()
		cfgPath := filepath.Join(home, ".codex", "config.toml")
		writeSkillFile(t, cfgPath, "[[skills.config]]\nname = \"x\"\nenabled = false\n", 0o600)
		if err := os.Chmod(cfgPath, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(cfgPath, 0o600) })
		assertSanitizedFailure(t, openTestCatalog(t, home, now), home, "codex", "LOCAL_SKILL_CONFIG_UNREADABLE")
	})

	t.Run("malformed_codex_config_toml", func(t *testing.T) {
		home := t.TempDir()
		cfgPath := filepath.Join(home, ".codex", "config.toml")
		writeSkillFile(t, cfgPath, "[[skills.config]\nbroken = [", 0o600)
		assertSanitizedFailure(t, openTestCatalog(t, home, now), home, "codex", "LOCAL_SKILL_CONFIG_UNREADABLE")
	})

	t.Run("unreadable_agents_skills_dir", func(t *testing.T) {
		home := t.TempDir()
		agentsDir := filepath.Join(home, ".agents", "skills")
		if err := os.MkdirAll(agentsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(agentsDir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(agentsDir, 0o700) })
		assertSanitizedFailure(t, openTestCatalog(t, home, now), home, "codex", "LOCAL_SKILL_DIRECTORY_UNREADABLE")
	})

	t.Run("unreadable_codex_skills_dir", func(t *testing.T) {
		home := t.TempDir()
		codexDir := filepath.Join(home, ".codex", "skills")
		if err := os.MkdirAll(codexDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(codexDir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(codexDir, 0o700) })
		assertSanitizedFailure(t, openTestCatalog(t, home, now), home, "codex", "LOCAL_SKILL_DIRECTORY_UNREADABLE")
	})

	t.Run("unreadable_claude_skills_dir", func(t *testing.T) {
		home := t.TempDir()
		claudeDir := filepath.Join(home, ".claude", "skills")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(claudeDir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(claudeDir, 0o700) })
		assertSanitizedFailure(t, openTestCatalog(t, home, now), home, "claude", "LOCAL_SKILL_DIRECTORY_UNREADABLE")
	})

	t.Run("unreadable_claude_child_skill_dir", func(t *testing.T) {
		home := t.TempDir()
		childDir := filepath.Join(home, ".claude", "skills", "child")
		writeSkillFile(t, filepath.Join(childDir, "SKILL.md"), "---\nname: child\ndescription: Child skill\n---\n", 0o600)
		if err := os.Chmod(childDir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(childDir, 0o700) })
		assertSanitizedFailure(t, openTestCatalog(t, home, now), home, "claude", "LOCAL_SKILL_DIRECTORY_UNREADABLE")
	})

	t.Run("unreadable_codex_plugin_cache_org_dir", func(t *testing.T) {
		home := t.TempDir()
		orgDir := filepath.Join(home, ".codex", "plugins", "cache", "company")
		writeSkillFile(t, filepath.Join(orgDir, "addon", "v1", "skills", "plug-skill", "SKILL.md"),
			"---\nname: plug-skill\ndescription: Plugin skill\n---\n", 0o600)
		writeSkillFile(t, filepath.Join(home, ".codex", "config.toml"),
			"[plugins.\"addon@company\"]\nenabled = true\n", 0o600)
		if err := os.Chmod(orgDir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(orgDir, 0o700) })
		assertSanitizedFailure(t, openTestCatalog(t, home, now), home, "codex", "LOCAL_SKILL_DIRECTORY_UNREADABLE")
	})

	t.Run("unreadable_cursor_child_skill_dir", func(t *testing.T) {
		home := t.TempDir()
		childDir := filepath.Join(home, ".cursor", "skills", "child")
		writeSkillFile(t, filepath.Join(childDir, "SKILL.md"), "---\nname: child\ndescription: Child skill\n---\n", 0o600)
		if err := os.Chmod(childDir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(childDir, 0o700) })
		assertSanitizedFailure(t, openTestCatalog(t, home, now), home, "cursor", "LOCAL_SKILL_DIRECTORY_UNREADABLE")
	})
}

func TestCatalogCodexScanSucceedsWithAssetHeavySkillsAndCrossRootSymlinks(t *testing.T) {
	home := t.TempDir()
	agentsRoot := filepath.Join(home, ".agents", "skills")
	codexRoot := filepath.Join(home, ".codex", "skills")

	writeSkillFile(t, filepath.Join(agentsRoot, "off-skill", "SKILL.md"),
		"---\nname: off-skill\ndescription: Disabled skill\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(agentsRoot, "clean-skill", "SKILL.md"),
		"---\nname: clean-skill\ndescription: Clean importable skill\n---\n", 0o600)
	// Heavy skill with >4,500 companion files across nested assets + depth-12 fixtures.
	heavyDir := filepath.Join(agentsRoot, "asset-heavy")
	writeSkillFile(t, filepath.Join(heavyDir, "SKILL.md"),
		"---\nname: asset-heavy\ndescription: Asset-heavy skill\n---\n", 0o600)
	for g := 0; g < 10; g++ {
		sub := filepath.Join(heavyDir, "assets", fmt.Sprintf("pack-%02d", g))
		if err := os.MkdirAll(sub, 0o700); err != nil {
			t.Fatal(err)
		}
		for f := 0; f < 460; f++ {
			if err := os.WriteFile(filepath.Join(sub, fmt.Sprintf("f-%03d.svg", f)), []byte("<svg/>"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	deepFixture := filepath.Join(heavyDir, "modules", "a", "b", "c", "d", "e", "f", "g", "h", "i")
	if err := os.MkdirAll(deepFixture, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deepFixture, "App.java"), []byte("class App {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Cross-root symlink in ~/.codex/skills pointing back to asset-heavy in ~/.agents/skills.
	if err := os.MkdirAll(codexRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := createTestDirectoryLink(heavyDir, filepath.Join(codexRoot, "asset-heavy")); err != nil {
		t.Fatal(err)
	}
	writeSkillFile(t, filepath.Join(home, ".codex", "config.toml"),
		"[[skills.config]]\nname = \"off-skill\"\nenabled = false\n", 0o600)

	now := time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)
	cmd := testCommand(now)
	cmd.RuntimeType = "codex"
	out := handleOutcome[scannedOutcome](t, catalog, cmd)
	if out.Outcome != wire.OutcomeSucceeded {
		t.Fatalf("expected codex scan to succeed on asset-heavy skill tree, got %+v", out)
	}
	byName := make(map[string]Candidate, len(out.Items))
	for _, item := range out.Items {
		byName[item.Name] = item
	}
	if clean, ok := byName["clean-skill"]; !ok || clean.Importability != "ready" || clean.NativeEnabled == nil || !*clean.NativeEnabled {
		t.Fatalf("clean-skill = %+v, want ready with native_enabled=true", clean)
	}
	if off, ok := byName["off-skill"]; !ok || off.NativeEnabled == nil || *off.NativeEnabled {
		t.Fatalf("off-skill = %+v, want native_enabled=false", off)
	}
	if heavy, ok := byName["asset-heavy"]; !ok || heavy.Importability != "unsupported" || heavy.ErrorCode != "LOCAL_SKILL_LIMIT_EXCEEDED" || heavy.NativeEnabled == nil || !*heavy.NativeEnabled {
		t.Fatalf("asset-heavy = %+v, want unsupported/LOCAL_SKILL_LIMIT_EXCEEDED with native_enabled=true", heavy)
	}
}

func TestCatalogScanCodexAlignsPerRootLimitAcrossAgentsAndCodexRoots(t *testing.T) {
	t.Parallel()

	home := t.TempDir()
	agentsRoot := filepath.Join(home, ".agents", "skills")
	codexRoot := filepath.Join(home, ".codex", "skills")
	target := filepath.Join(home, "context")

	writeSkillFile(t, filepath.Join(agentsRoot, "alpha", "SKILL.md"),
		"---\nname: alpha\ndescription: Agents root skill\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(codexRoot, "beta", "SKILL.md"),
		"---\nname: beta\ndescription: Codex root skill\n---\n", 0o600)

	// 2,048 hidden entries + 1 skill in EACH root = 2,049 per root (<= 4,096),
	// 4,098 combined (> 4,096). Both PrepareCodexHome and Catalog.scan(codex)
	// must succeed consistently while a single root exceeding 4,096 still fails.
	for _, root := range []string{agentsRoot, codexRoot} {
		for i := 0; i < maxLocalSkillScanEntries/2; i++ {
			if err := os.WriteFile(filepath.Join(root, fmt.Sprintf(".hidden-%04d", i)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}

	if _, err := workspace.PrepareCodexHome(target, workspace.CodexHomeOptions{
		SharedHome: filepath.Join(home, ".codex"),
		UserHome:   home,
	}, nil); err != nil {
		t.Fatalf("PrepareCodexHome(2049 entries per Codex root) failed: %v", err)
	}

	now := time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)
	cmd := testCommand(now)
	cmd.RuntimeType = "codex"
	out := handleOutcome[scannedOutcome](t, catalog, cmd)
	if out.Outcome != wire.OutcomeSucceeded {
		t.Fatalf("Catalog.scan(codex, 2049 entries per root) failed: %+v", out)
	}
	byName := make(map[string]Candidate, len(out.Items))
	for _, item := range out.Items {
		byName[item.Name] = item
	}
	if _, ok := byName["alpha"]; !ok {
		t.Fatalf("missing alpha from scan outcome: %+v", out.Items)
	}
	if _, ok := byName["beta"]; !ok {
		t.Fatalf("missing beta from scan outcome: %+v", out.Items)
	}

	// Pushing a single root past 4,096 entries still fails with LOCAL_SKILL_LIMIT_EXCEEDED.
	for i := maxLocalSkillScanEntries / 2; i < maxLocalSkillScanEntries+2; i++ {
		if err := os.WriteFile(filepath.Join(agentsRoot, fmt.Sprintf(".hidden-%04d", i)), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	cmdOver := testCommand(now)
	cmdOver.CommandID = "cmd-codex-single-root-over"
	cmdOver.ScanID = "scan-codex-single-root-over"
	cmdOver.RuntimeType = "codex"
	failed := handleOutcome[failedOutcome](t, catalog, cmdOver)
	if failed.Outcome != wire.OutcomeFailed || failed.Error.Code != "LOCAL_SKILL_LIMIT_EXCEEDED" {
		t.Fatalf("expected LOCAL_SKILL_LIMIT_EXCEEDED for >4096 single codex root, got %+v", failed)
	}
}
