package workspace

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"
)

type capturedLogRecord struct {
	Level   slog.Level
	Message string
	Attrs   map[string]any
}

type captureLogHandler struct {
	mu      sync.Mutex
	records []capturedLogRecord
}

func (h *captureLogHandler) Enabled(context.Context, slog.Level) bool { return true }

func (h *captureLogHandler) Handle(_ context.Context, r slog.Record) error {
	attrs := make(map[string]any, r.NumAttrs())
	r.Attrs(func(a slog.Attr) bool {
		attrs[a.Key] = a.Value.Any()
		return true
	})
	h.mu.Lock()
	h.records = append(h.records, capturedLogRecord{
		Level:   r.Level,
		Message: r.Message,
		Attrs:   attrs,
	})
	h.mu.Unlock()
	return nil
}

func (h *captureLogHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *captureLogHandler) WithGroup(string) slog.Handler      { return h }

func (h *captureLogHandler) warnings() []capturedLogRecord {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []capturedLogRecord
	for _, r := range h.records {
		if r.Level >= slog.LevelWarn {
			out = append(out, r)
		}
	}
	return out
}

func (h *captureLogHandler) reset() {
	h.mu.Lock()
	h.records = nil
	h.mu.Unlock()
}

func writeSyntheticCodexSkill(t *testing.T, dir, name, description string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	body := fmt.Sprintf("---\nname: %s\ndescription: %s\n---\nSynthetic fixture for %s.\n", name, description, name)
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir
}

func projectedCodexSkillTargets(t *testing.T, targetHome string) map[string]string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(targetHome, "skills"))
	if err != nil {
		t.Fatalf("read projected skills dir: %v", err)
	}
	projected := make(map[string]string)
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), "linger-local-") {
			continue
		}
		linkPath := filepath.Join(targetHome, "skills", entry.Name())
		dest, err := os.Readlink(linkPath)
		if err != nil {
			t.Fatalf("projected entry %s is not a link: %v", entry.Name(), err)
		}
		// Resolve the skill name from its SKILL.md if readable; otherwise mark dangling.
		raw, readErr := os.ReadFile(filepath.Join(linkPath, "SKILL.md"))
		if readErr != nil {
			projected["<dangling:"+entry.Name()+">"] = dest
			continue
		}
		meta, ok := parseSkillFrontmatter(raw)
		if !ok {
			projected["<invalid:"+entry.Name()+">"] = dest
			continue
		}
		projected[meta.Name] = dest
	}
	return projected
}

func TestCodexSkillCatalogBoundary255_256_257AndShrinkRecovery(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")

	// Mirror real Codex homes where bundled skills live under ~/.codex/skills/.system.
	writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", ".system", "imagegen"), "imagegen", "Bundled Codex skill")
	for i := 1; i <= 255; i++ {
		name := fmt.Sprintf("skill-%03d", i)
		writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, name), name, fmt.Sprintf("Synthetic skill %03d", i))
	}

	logs := &captureLogHandler{}
	logger := slog.New(logs)
	opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

	// 1) 255 valid skills: all projected, zero warnings.
	discovered255, err := DiscoverCodexSkills(shared, user)
	if err != nil {
		t.Fatalf("DiscoverCodexSkills(255) failed: %v", err)
	}
	if len(discovered255) != 255 {
		t.Fatalf("DiscoverCodexSkills(255) len = %d, want 255", len(discovered255))
	}
	proj255, err := PrepareCodexHome(target, opts, logger)
	if err != nil {
		t.Fatalf("PrepareCodexHome(255) failed: %v", err)
	}
	if proj255.SkillDigest == "" || proj255.SkillDigest == "unavailable" {
		t.Fatalf("PrepareCodexHome(255) SkillDigest = %q, want valid digest", proj255.SkillDigest)
	}
	if warns := logs.warnings(); len(warns) != 0 {
		t.Fatalf("PrepareCodexHome(255) emitted unexpected warnings: %+v", warns)
	}
	if got := projectedCodexSkillTargets(t, target); len(got) != 255 {
		t.Fatalf("PrepareCodexHome(255) projected %d links, want 255", len(got))
	}

	// Plant a Codex-owned non-linger-local entry inside target/skills to confirm it is never deleted.
	writeSyntheticCodexSkill(t, filepath.Join(target, "skills", ".system", "codex-owned"), "codex-owned", "Codex-owned bundled skill")

	// 2) 256 valid skills (+ ~/.codex/skills/.system): all 256 projected, zero warnings.
	logs.reset()
	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "skill-256"), "skill-256", "Synthetic skill 256")
	discovered256, err := DiscoverCodexSkills(shared, user)
	if err != nil {
		t.Fatalf("DiscoverCodexSkills(256) failed: %v", err)
	}
	if len(discovered256) != 256 {
		t.Fatalf("DiscoverCodexSkills(256) len = %d, want 256", len(discovered256))
	}
	proj256, err := PrepareCodexHome(target, opts, logger)
	if err != nil {
		t.Fatalf("PrepareCodexHome(256) failed: %v", err)
	}
	if proj256.SkillDigest == "" || proj256.SkillDigest == "unavailable" || proj256.SkillDigest == proj255.SkillDigest {
		t.Fatalf("PrepareCodexHome(256) SkillDigest = %q (255 was %q)", proj256.SkillDigest, proj255.SkillDigest)
	}
	if warns := logs.warnings(); len(warns) != 0 {
		t.Fatalf("PrepareCodexHome(256) emitted unexpected warnings: %+v", warns)
	}
	if got := projectedCodexSkillTargets(t, target); len(got) != 256 {
		t.Fatalf("PrepareCodexHome(256) projected %d links, want 256", len(got))
	}

	// 3) 257 valid skills: deterministic bounded selection of 256 + structured warning.
	logs.reset()
	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "skill-257"), "skill-257", "Synthetic skill 257")
	discovered257, err := DiscoverCodexSkills(shared, user)
	if err != nil {
		t.Fatalf("DiscoverCodexSkills(257) failed: %v", err)
	}
	if len(discovered257) != 256 {
		t.Fatalf("DiscoverCodexSkills(257) len = %d, want 256", len(discovered257))
	}
	proj257, err := PrepareCodexHome(target, opts, logger)
	if err != nil {
		t.Fatalf("PrepareCodexHome(257) failed: %v", err)
	}
	if proj257.SkillDigest == "" || proj257.SkillDigest == "unavailable" {
		t.Fatalf("PrepareCodexHome(257) SkillDigest = %q, want valid bounded digest", proj257.SkillDigest)
	}
	warns257 := logs.warnings()
	if len(warns257) != 1 || warns257[0].Message != "Codex Skill projection truncated to catalog limit" {
		t.Fatalf("PrepareCodexHome(257) warnings = %+v, want 1 truncation warning", warns257)
	}
	if warns257[0].Attrs["limit"] != int64(256) ||
		warns257[0].Attrs["projected_count"] != int64(256) ||
		warns257[0].Attrs["total_enabled_count"] != int64(257) ||
		warns257[0].Attrs["omitted_count"] != int64(1) {
		t.Fatalf("PrepareCodexHome(257) warning attrs = %+v", warns257[0].Attrs)
	}
	if impact, _ := warns257[0].Attrs["impact"].(string); strings.TrimSpace(impact) == "" {
		t.Fatalf("PrepareCodexHome(257) missing impact attribute: %+v", warns257[0].Attrs)
	}
	if remediation, _ := warns257[0].Attrs["remediation"].(string); strings.TrimSpace(remediation) == "" {
		t.Fatalf("PrepareCodexHome(257) missing remediation attribute: %+v", warns257[0].Attrs)
	}
	projected257 := projectedCodexSkillTargets(t, target)
	if len(projected257) != 256 {
		t.Fatalf("PrepareCodexHome(257) projected %d links, want 256", len(projected257))
	}
	if _, ok := projected257["skill-001"]; !ok {
		t.Fatalf("PrepareCodexHome(257) missing skill-001")
	}
	if _, ok := projected257["skill-256"]; !ok {
		t.Fatalf("PrepareCodexHome(257) missing skill-256")
	}
	if _, ok := projected257["skill-257"]; ok {
		t.Fatalf("PrepareCodexHome(257) unexpectedly projected omitted skill-257")
	}
	// Repeat prepare at 257 to confirm deterministic digest and idempotent projection.
	proj257Again, err := PrepareCodexHome(target, opts, logger)
	if err != nil {
		t.Fatalf("PrepareCodexHome(257 repeat) failed: %v", err)
	}
	if proj257Again.SkillDigest != proj257.SkillDigest {
		t.Fatalf("PrepareCodexHome(257) SkillDigest is not deterministic: %q != %q", proj257Again.SkillDigest, proj257.SkillDigest)
	}

	// 4) Shrink back from 257 -> 255 by deleting skill-001 and skill-002:
	// automatic recovery with zero warnings, stale links removed, skill-257 now projected.
	logs.reset()
	if err := os.RemoveAll(filepath.Join(agentsRoot, "skill-001")); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(agentsRoot, "skill-002")); err != nil {
		t.Fatal(err)
	}
	projRecovered, err := PrepareCodexHome(target, opts, logger)
	if err != nil {
		t.Fatalf("PrepareCodexHome(recovered 255) failed: %v", err)
	}
	if warns := logs.warnings(); len(warns) != 0 {
		t.Fatalf("PrepareCodexHome(recovered 255) emitted unexpected warnings: %+v", warns)
	}
	if projRecovered.SkillDigest == "" || projRecovered.SkillDigest == "unavailable" || projRecovered.SkillDigest == proj257.SkillDigest {
		t.Fatalf("PrepareCodexHome(recovered 255) SkillDigest = %q (257 was %q)", projRecovered.SkillDigest, proj257.SkillDigest)
	}
	projectedRecovered := projectedCodexSkillTargets(t, target)
	if len(projectedRecovered) != 255 {
		t.Fatalf("PrepareCodexHome(recovered 255) projected %d links, want 255", len(projectedRecovered))
	}
	if _, ok := projectedRecovered["skill-001"]; ok {
		t.Fatalf("stale link for removed skill-001 survived recovery")
	}
	if _, ok := projectedRecovered["skill-002"]; ok {
		t.Fatalf("stale link for removed skill-002 survived recovery")
	}
	if _, ok := projectedRecovered["skill-257"]; !ok {
		t.Fatalf("previously omitted skill-257 was not projected after recovery")
	}
	for name := range projectedRecovered {
		if strings.HasPrefix(name, "<dangling:") {
			t.Fatalf("dangling projected link survived recovery: %s", name)
		}
	}
	// Codex-owned .system entry must remain untouched.
	if _, err := os.Stat(filepath.Join(target, "skills", ".system", "codex-owned", "SKILL.md")); err != nil {
		t.Fatalf("Codex-owned .system skill was disturbed: %v", err)
	}
}

func TestCodexSkillCatalogExcludesDuplicatesDisabledInvalidAndMiscFromLimit(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")
	codexRoot := filepath.Join(shared, "skills")

	if err := os.MkdirAll(agentsRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(codexRoot, 0o700); err != nil {
		t.Fatal(err)
	}

	// 256 valid enabled skills in ~/.agents/skills.
	for i := 1; i <= 256; i++ {
		name := fmt.Sprintf("skill-%03d", i)
		writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, name), name, fmt.Sprintf("Valid skill %03d", i))
	}

	// Duplicate symlinks in ~/.codex/skills pointing to ~/.agents/skills/skill-001..010.
	for i := 1; i <= 10; i++ {
		name := fmt.Sprintf("skill-%03d", i)
		if err := createTestDirectoryLink(filepath.Join(agentsRoot, name), filepath.Join(codexRoot, "dup-link-"+name)); err != nil {
			t.Fatal(err)
		}
	}
	// Duplicate identical copies in ~/.codex/skills for skill-011..020.
	for i := 11; i <= 20; i++ {
		name := fmt.Sprintf("skill-%03d", i)
		writeSyntheticCodexSkill(t, filepath.Join(codexRoot, "dup-copy-"+name), name, fmt.Sprintf("Valid skill %03d", i))
	}

	// 6 disabled valid skills across user and codex roots using multiple selector styles.
	disabledSpecs := []struct {
		dir  string
		name string
	}{
		{filepath.Join(agentsRoot, "disabled-by-name"), "disabled-by-name"},
		{filepath.Join(agentsRoot, "disabled-by-source-name"), "disabled-by-source-name"},
		{filepath.Join(agentsRoot, "disabled-by-tilde"), "disabled-by-tilde"},
		{filepath.Join(codexRoot, "disabled-by-rel"), "disabled-by-rel"},
		{filepath.Join(codexRoot, "disabled-by-abs-dir"), "disabled-by-abs-dir"},
		{filepath.Join(codexRoot, "disabled-by-abs-file"), "disabled-by-abs-file"},
	}
	for _, spec := range disabledSpecs {
		writeSyntheticCodexSkill(t, spec.dir, spec.name, "Disabled skill")
	}

	cfg := strings.Join([]string{
		`[[skills.config]]`,
		`name = "disabled-by-name"`,
		`enabled = false`,
		`[[skills.config]]`,
		`name = "user:disabled-by-source-name"`,
		`enabled = false`,
		`[[skills.config]]`,
		`path = "~/.agents/skills/disabled-by-tilde/SKILL.md"`,
		`enabled = false`,
		`[[skills.config]]`,
		`path = "skills/disabled-by-rel/SKILL.md"`,
		`enabled = false`,
		`[[skills.config]]`,
		fmt.Sprintf(`path = %q`, filepath.Join(codexRoot, "disabled-by-abs-dir")),
		`enabled = false`,
		`[[skills.config]]`,
		fmt.Sprintf(`path = %q`, filepath.Join(codexRoot, "disabled-by-abs-file", "SKILL.md")),
		`enabled = false`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}

	// Hidden entries, regular non-skill files (must not fail with ENOTDIR), empty dirs, invalid manifests, dangling link.
	writeSyntheticCodexSkill(t, filepath.Join(codexRoot, ".system", "imagegen"), "imagegen", "Hidden bundled skill")
	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, ".hidden-skill"), "hidden-skill", "Hidden user skill")
	for _, miscFile := range []string{
		filepath.Join(agentsRoot, ".DS_Store"),
		filepath.Join(agentsRoot, "README.md"),
		filepath.Join(agentsRoot, "zz-index.json"),
		filepath.Join(codexRoot, "NOTES.txt"),
	} {
		if err := os.WriteFile(miscFile, []byte("misc content\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, emptyDir := range []string{
		filepath.Join(agentsRoot, "empty-dir"),
		filepath.Join(codexRoot, "zz-no-manifest"),
	} {
		if err := os.MkdirAll(emptyDir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	badManifests := map[string][]byte{
		"bad-yaml":       []byte("---\nname: [unterminated\n---\n"),
		"no-frontmatter": []byte("# Plain markdown without frontmatter\n"),
		"missing-desc":   []byte("---\nname: missing-desc\n---\n"),
		"long-name":      []byte("---\nname: " + strings.Repeat("a", 65) + "\ndescription: Too long\n---\n"),
		"oversized":      append([]byte("---\nname: oversized\ndescription: Huge\n---\n"), make([]byte, 64*1024)...),
	}
	for dirName, content := range badManifests {
		dir := filepath.Join(agentsRoot, dirName)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), content, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if runtime.GOOS != "windows" {
		if err := os.Symlink(filepath.Join(user, "does-not-exist"), filepath.Join(agentsRoot, "zz-dangling-link")); err != nil {
			t.Fatal(err)
		}
	}

	discovered, err := DiscoverCodexSkills(shared, user)
	if err != nil {
		t.Fatalf("DiscoverCodexSkills failed with non-skill/duplicate/disabled extras: %v", err)
	}
	var enabledCount, disabledCount int
	for _, s := range discovered {
		if s.Enabled {
			enabledCount++
		} else {
			disabledCount++
		}
	}
	if enabledCount != 256 || disabledCount != len(disabledSpecs) {
		t.Fatalf("discovered enabled=%d disabled=%d, want enabled=256 disabled=%d", enabledCount, disabledCount, len(disabledSpecs))
	}

	logs := &captureLogHandler{}
	opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
	proj1, err := PrepareCodexHome(target, opts, slog.New(logs))
	if err != nil {
		t.Fatalf("PrepareCodexHome failed: %v", err)
	}
	if warns := logs.warnings(); len(warns) != 0 {
		t.Fatalf("expected zero warnings when only 256 enabled skills exist, got %+v", warns)
	}
	projected := projectedCodexSkillTargets(t, target)
	if len(projected) != 256 {
		t.Fatalf("projected %d links, want 256", len(projected))
	}
	for _, spec := range disabledSpecs {
		if _, ok := projected[spec.name]; ok {
			t.Fatalf("disabled skill %s was unexpectedly projected", spec.name)
		}
	}
	projectedConfigRaw, err := os.ReadFile(filepath.Join(target, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	projectedConfig := string(projectedConfigRaw)
	if gotRules := strings.Count(projectedConfig, "[[skills.config]]"); gotRules != len(disabledSpecs) {
		t.Fatalf("projected config.toml has %d disable rules, want %d:\n%s", gotRules, len(disabledSpecs), projectedConfig)
	}
	// Repeat prepare to confirm idempotency and no duplicate [[skills.config]] accumulation.
	proj2, err := PrepareCodexHome(target, opts, slog.New(logs))
	if err != nil {
		t.Fatalf("second PrepareCodexHome failed: %v", err)
	}
	if proj2.SkillDigest != proj1.SkillDigest {
		t.Fatalf("SkillDigest changed across idempotent prepares: %q != %q", proj2.SkillDigest, proj1.SkillDigest)
	}
	projectedConfigRaw2, err := os.ReadFile(filepath.Join(target, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if gotRules := strings.Count(string(projectedConfigRaw2), "[[skills.config]]"); gotRules != len(disabledSpecs) {
		t.Fatalf("second PrepareCodexHome accumulated [[skills.config]] rules: got %d, want %d", gotRules, len(disabledSpecs))
	}
}

func TestCodexSkillBoundedSelectionRespectsExplicitPriorityAndCleansStaleProjections(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")
	codexRoot := filepath.Join(shared, "skills")

	// Start with 256 enabled user skills.
	for i := 1; i <= 256; i++ {
		name := fmt.Sprintf("skill-%03d", i)
		writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, name), name, "User skill")
	}
	opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
	if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("initial PrepareCodexHome failed: %v", err)
	}

	// Mutate source:
	// - Disable skill-001 (must drop stale link and emit disable rule)
	// - Delete skill-002 (must drop stale link)
	// - Add explicitly enabled codex skill zz-codex-explicit (Tier 0 -> must win)
	// - Add explicitly enabled plugin skill zz-plugin-explicit (Tier 0 -> must win)
	// - Add default-enabled codex skill aa-codex-default (Tier 2 -> omitted behind Tier 0 & Tier 1 user skills)
	if err := os.RemoveAll(filepath.Join(agentsRoot, "skill-002")); err != nil {
		t.Fatal(err)
	}
	writeSyntheticCodexSkill(t, filepath.Join(codexRoot, "zz-codex-explicit"), "zz-codex-explicit", "Explicitly enabled codex skill")
	writeSyntheticCodexSkill(t, filepath.Join(codexRoot, "aa-codex-default"), "aa-codex-default", "Default codex skill")
	writeSyntheticCodexSkill(t, filepath.Join(shared, "plugins", "cache", "market", "acme", "v1", "skills", "zz-plugin-explicit"), "zz-plugin-explicit", "Explicitly enabled plugin skill")

	cfg := strings.Join([]string{
		`[plugins."acme@market"]`,
		`enabled = true`,
		`[[skills.config]]`,
		`name = "skill-001"`,
		`enabled = false`,
		`[[skills.config]]`,
		`path = "skills/zz-codex-explicit/SKILL.md"`,
		`enabled = true`,
		`[[skills.config]]`,
		`name = "acme:zz-plugin-explicit"`,
		`enabled = true`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}

	logs := &captureLogHandler{}
	proj, err := PrepareCodexHome(target, opts, slog.New(logs))
	if err != nil {
		t.Fatalf("PrepareCodexHome(257 prioritized) failed: %v", err)
	}
	if proj.SkillDigest == "" || proj.SkillDigest == "unavailable" {
		t.Fatalf("unexpected SkillDigest: %q", proj.SkillDigest)
	}
	warns := logs.warnings()
	if len(warns) != 1 || warns[0].Attrs["omitted_count"] != int64(1) || warns[0].Attrs["disabled_count"] != int64(1) {
		t.Fatalf("unexpected warnings: %+v", warns)
	}

	projected := projectedCodexSkillTargets(t, target)
	if len(projected) != 256 {
		t.Fatalf("projected count = %d, want 256", len(projected))
	}
	for _, mustKeep := range []string{"zz-codex-explicit", "zz-plugin-explicit", "skill-003", "skill-256"} {
		if _, ok := projected[mustKeep]; !ok {
			t.Fatalf("high-priority skill %q was dropped from bounded projection", mustKeep)
		}
	}
	for _, mustAbsent := range []string{"skill-001", "skill-002", "aa-codex-default"} {
		if _, ok := projected[mustAbsent]; ok {
			t.Fatalf("skill %q must not be projected", mustAbsent)
		}
	}
	for name := range projected {
		if strings.HasPrefix(name, "<dangling:") {
			t.Fatalf("stale dangling link remained: %s", name)
		}
	}
	rawCfg, err := os.ReadFile(filepath.Join(target, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawCfg), "skill-001") || !strings.Contains(string(rawCfg), "enabled = false") {
		t.Fatalf("disable rule for skill-001 missing from projected config.toml:\n%s", rawCfg)
	}
}

func TestCodexSkillDiscoveryEnforcesSymlinkAndManifestSecurityBoundaries(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	outside := t.TempDir()

	agentsRoot := filepath.Join(user, ".agents", "skills")
	codexRoot := filepath.Join(shared, "skills")
	for _, dir := range []string{agentsRoot, codexRoot} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	// Legitimate skill inside ~/.agents/skills, plus valid cross-root symlink in ~/.codex/skills.
	safeDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "safe-skill"), "safe-skill", "Allowed skill")
	if err := createTestDirectoryLink(safeDir, filepath.Join(codexRoot, "safe-skill-alias")); err != nil {
		t.Fatal(err)
	}

	// Escaping directory symlinks pointing outside allowed roots.
	outsideSkill := writeSyntheticCodexSkill(t, filepath.Join(outside, "escaped"), "escaped-skill", "Outside skill")
	if err := createTestDirectoryLink(outsideSkill, filepath.Join(agentsRoot, "escaped-user")); err != nil {
		t.Fatal(err)
	}
	if err := createTestDirectoryLink(outsideSkill, filepath.Join(codexRoot, "escaped-codex")); err != nil {
		t.Fatal(err)
	}

	// Self-referential symlink pointing to the root directory itself.
	if err := createTestDirectoryLink(codexRoot, filepath.Join(codexRoot, "self-root")); err != nil {
		t.Fatal(err)
	}

	// Plugin cache skills symlink escaping plugins/cache, plus symlinked plugin root escaping plugins/cache.
	evilPluginVer := filepath.Join(shared, "plugins", "cache", "market", "evil", "v1")
	if err := os.MkdirAll(evilPluginVer, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := createTestDirectoryLink(outside, filepath.Join(evilPluginVer, "skills")); err != nil {
		t.Fatal(err)
	}
	outsidePluginTree := filepath.Join(outside, "evil-plugin-tree")
	writeSyntheticCodexSkill(t, filepath.Join(outsidePluginTree, "v1", "skills", "outside-plugin-skill"), "outside-plugin-skill", "Escaped plugin root skill")
	if err := createTestDirectoryLink(outsidePluginTree, filepath.Join(shared, "plugins", "cache", "market", "evilroot")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("[plugins.\"evil@market\"]\nenabled = true\n[plugins.\"evilroot@market\"]\nenabled = true\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Symlinked SKILL.md manifests (both outside and intra-directory) must be rejected.
	if runtime.GOOS != "windows" {
		outsideManifestDir := filepath.Join(agentsRoot, "manifest-outside-link")
		if err := os.MkdirAll(outsideManifestDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join(outsideSkill, "SKILL.md"), filepath.Join(outsideManifestDir, "SKILL.md")); err != nil {
			t.Fatal(err)
		}

		internalManifestDir := filepath.Join(agentsRoot, "manifest-internal-link")
		if err := os.MkdirAll(internalManifestDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(internalManifestDir, "real.md"), []byte("---\nname: internal-link\ndescription: Symlinked manifest\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("real.md", filepath.Join(internalManifestDir, "SKILL.md")); err != nil {
			t.Fatal(err)
		}
	}

	discovered, err := DiscoverCodexSkills(shared, user)
	if err != nil {
		t.Fatalf("DiscoverCodexSkills failed: %v", err)
	}
	if len(discovered) != 1 || discovered[0].Name != "safe-skill" {
		t.Fatalf("DiscoverCodexSkills = %+v, want only safe-skill", discovered)
	}

	logs := &captureLogHandler{}
	if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(logs)); err != nil {
		t.Fatalf("PrepareCodexHome failed: %v", err)
	}
	projected := projectedCodexSkillTargets(t, target)
	if len(projected) != 1 {
		t.Fatalf("projected = %+v, want only safe-skill", projected)
	}
	if _, ok := projected["safe-skill"]; !ok {
		t.Fatalf("projected missing safe-skill: %+v", projected)
	}
}

func TestCodexSkillProjectionCleansStaleLinksOnHardFailureAndRecovers(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")

	for i := 1; i <= 3; i++ {
		name := fmt.Sprintf("skill-%03d", i)
		writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, name), name, "Good skill")
	}
	opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

	// Initial prepare projects 3 skills cleanly.
	projInitial, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
	if err != nil {
		t.Fatalf("initial PrepareCodexHome failed: %v", err)
	}
	if len(projectedCodexSkillTargets(t, target)) != 3 {
		t.Fatalf("expected 3 initial projected skills")
	}
	// Plant a Codex-owned non-linger-local entry that must survive failure cleanup,
	// and a stale non-symlink directory under linger-local-* that must also be removed.
	writeSyntheticCodexSkill(t, filepath.Join(target, "skills", ".system", "bundled"), "bundled", "Bundled")
	writeSyntheticCodexSkill(t, filepath.Join(target, "skills", "linger-local-stale-dir"), "stale-dir", "Stale directory")

	// Trigger a hard discovery error: config.toml > 4 MiB discovery cap (still valid TOML < 32 MiB projection cap).
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	oversizedConfig := "# " + strings.Repeat("a", 4*1024*1024+16) + "\n"
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(oversizedConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	logs := &captureLogHandler{}
	projFailed, err := PrepareCodexHome(target, opts, slog.New(logs))
	if err != nil {
		t.Fatalf("PrepareCodexHome should degrade gracefully on skill discovery failure, got err: %v", err)
	}
	if projFailed.SkillDigest != "unavailable" {
		t.Fatalf("SkillDigest on hard failure = %q, want unavailable", projFailed.SkillDigest)
	}
	if got := projectedCodexSkillTargets(t, target); len(got) != 0 {
		t.Fatalf("stale linger-local-* links survived hard failure: %+v", got)
	}
	if _, err := os.Stat(filepath.Join(target, "skills", ".system", "bundled", "SKILL.md")); err != nil {
		t.Fatalf("Codex-owned .system entry was removed during failure cleanup: %v", err)
	}
	warns := logs.warnings()
	if len(warns) != 1 || warns[0].Message != "Codex Skill projection unavailable" {
		t.Fatalf("warnings on hard failure = %+v", warns)
	}
	if impact, _ := warns[0].Attrs["impact"].(string); strings.TrimSpace(impact) == "" {
		t.Fatalf("missing impact attr on unavailable warning: %+v", warns[0].Attrs)
	}
	if remediation, _ := warns[0].Attrs["remediation"].(string); strings.TrimSpace(remediation) == "" {
		t.Fatalf("missing remediation attr on unavailable warning: %+v", warns[0].Attrs)
	}

	// Fix config.toml -> automatic full recovery with zero warnings and restored digest.
	logs.reset()
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	projRecovered, err := PrepareCodexHome(target, opts, slog.New(logs))
	if err != nil {
		t.Fatalf("PrepareCodexHome recovery failed: %v", err)
	}
	if warns := logs.warnings(); len(warns) != 0 {
		t.Fatalf("unexpected warnings after recovery: %+v", warns)
	}
	if projRecovered.SkillDigest != projInitial.SkillDigest {
		t.Fatalf("recovered SkillDigest = %q, want %q", projRecovered.SkillDigest, projInitial.SkillDigest)
	}
	if got := projectedCodexSkillTargets(t, target); len(got) != 3 {
		t.Fatalf("recovered projected count = %d, want 3", len(got))
	}
}

func TestCodexSkillDiscoveryRejectsUnboundedRawDirectoryScan(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")

	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "good-skill"), "good-skill", "Valid skill")
	opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
	if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
		t.Fatal(err)
	}

	// Populate > 4096 raw entries to verify hard bounded scan cap stops early and cleans stale projections.
	for i := 0; i < 4100; i++ {
		if err := os.WriteFile(filepath.Join(agentsRoot, fmt.Sprintf("junk-%04d", i)), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	if _, err := DiscoverCodexSkills(shared, user); err == nil {
		t.Fatalf("DiscoverCodexSkills unexpectedly succeeded past hard raw scan cap")
	}
	logs := &captureLogHandler{}
	proj, err := PrepareCodexHome(target, opts, slog.New(logs))
	if err != nil {
		t.Fatalf("PrepareCodexHome failed: %v", err)
	}
	if proj.SkillDigest != "unavailable" {
		t.Fatalf("SkillDigest = %q, want unavailable", proj.SkillDigest)
	}
	if got := projectedCodexSkillTargets(t, target); len(got) != 0 {
		t.Fatalf("stale links survived raw scan cap error: %+v", got)
	}
}

func TestCodexSkillCatalogConcurrentPrepareDeterministic(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	agentsRoot := filepath.Join(user, ".agents", "skills")
	for i := 1; i <= 257; i++ {
		name := fmt.Sprintf("skill-%03d", i)
		writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, name), name, "Concurrent skill")
	}
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}

	const workers = 6
	digests := make([]string, workers)
	errs := make([]error, workers)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			home := filepath.Join(user, fmt.Sprintf("context-%d", idx))
			proj, err := PrepareCodexHome(home, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{}))
			digests[idx] = proj.SkillDigest
			errs[idx] = err
			if err == nil {
				if skills, derr := DiscoverCodexSkills(shared, user); derr != nil {
					errs[idx] = derr
				} else if len(skills) != 256 {
					errs[idx] = fmt.Errorf("got %d skills, want 256", len(skills))
				}
			}
		}(i)
	}
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("worker %d failed: %v", i, err)
		}
	}
	sort.Strings(digests)
	if digests[0] == "" || digests[0] == "unavailable" || digests[0] != digests[len(digests)-1] {
		t.Fatalf("concurrent SkillDigests diverged: %v", digests)
	}
}
