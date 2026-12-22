package workspace

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"

	"github.com/pelletier/go-toml/v2"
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

type projectedCodexLink struct {
	LinkName  string
	TargetDir string
	SkillName string
	Dangling  bool
	Invalid   bool
}

type projectedCodexSkillSummary struct {
	LinkCount     int
	Links         []projectedCodexLink
	Targets       map[string]bool
	NameCounts    map[string]int
	DistinctNames int
}

// inspectProjectedCodexSkills inspects every managed linger-local-<24hex> link
// without collapsing duplicate skill names so tests verify exact link counts,
// target sets, and distinct invocable name counts independently.
func inspectProjectedCodexSkills(t *testing.T, targetHome string) projectedCodexSkillSummary {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(targetHome, "skills"))
	if err != nil {
		t.Fatalf("read projected skills dir: %v", err)
	}
	summary := projectedCodexSkillSummary{
		Targets:    make(map[string]bool),
		NameCounts: make(map[string]int),
	}
	for _, entry := range entries {
		if !isManagedCodexSkillLinkName(entry.Name()) {
			continue
		}
		linkPath := filepath.Join(targetHome, "skills", entry.Name())
		dest, err := os.Readlink(linkPath)
		if err != nil {
			t.Fatalf("managed entry %s is not a link: %v", entry.Name(), err)
		}
		link := projectedCodexLink{LinkName: entry.Name(), TargetDir: dest}
		summary.LinkCount++
		summary.Targets[filepath.Clean(dest)] = true
		raw, readErr := os.ReadFile(filepath.Join(linkPath, "SKILL.md"))
		if readErr != nil {
			link.Dangling = true
			summary.Links = append(summary.Links, link)
			continue
		}
		meta, ok := parseSkillFrontmatter(raw)
		if !ok {
			link.Invalid = true
			summary.Links = append(summary.Links, link)
			continue
		}
		link.SkillName = meta.Name
		summary.NameCounts[meta.Name]++
		summary.Links = append(summary.Links, link)
	}
	summary.DistinctNames = len(summary.NameCounts)
	return summary
}

func decodeProjectedSkillConfigs(t *testing.T, targetHome string) []codexSkillConfigEntry {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(targetHome, "config.toml"))
	if err != nil {
		t.Fatalf("read projected config.toml: %v", err)
	}
	var decoded struct {
		Skills struct {
			Config []codexSkillConfigEntry `toml:"config"`
		} `toml:"skills"`
	}
	if err := toml.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("projected config.toml is not valid TOML: %v\n%s", err, raw)
	}
	return decoded.Skills.Config
}

func hasDisabledPathRule(rules []codexSkillConfigEntry, manifestPath string) bool {
	canonical, err := filepath.EvalSymlinks(manifestPath)
	if err == nil {
		manifestPath = filepath.Clean(canonical)
	} else {
		manifestPath = filepath.Clean(manifestPath)
	}
	for _, rule := range rules {
		if rule.Enabled != nil && !*rule.Enabled && filepath.Clean(rule.Path) == manifestPath {
			return true
		}
	}
	return false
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

	// 1) 255 valid skills: all projected, zero warnings, zero disable rules.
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
	sum255 := inspectProjectedCodexSkills(t, target)
	if sum255.LinkCount != 255 || sum255.DistinctNames != 255 {
		t.Fatalf("PrepareCodexHome(255) links=%d distinct=%d, want 255/255", sum255.LinkCount, sum255.DistinctNames)
	}
	if rules := decodeProjectedSkillConfigs(t, target); len(rules) != 0 {
		t.Fatalf("PrepareCodexHome(255) unexpected disable rules: %+v", rules)
	}

	// Plant a Codex-owned non-linger-local entry inside target/skills to confirm it is never deleted.
	writeSyntheticCodexSkill(t, filepath.Join(target, "skills", ".system", "codex-owned"), "codex-owned", "Codex-owned bundled skill")

	// 2) 256 valid skills (+ ~/.codex/skills/.system): all 256 projected, zero warnings, zero disable rules.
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
	sum256 := inspectProjectedCodexSkills(t, target)
	if sum256.LinkCount != 256 || sum256.DistinctNames != 256 {
		t.Fatalf("PrepareCodexHome(256) links=%d distinct=%d, want 256/256", sum256.LinkCount, sum256.DistinctNames)
	}
	if rules := decodeProjectedSkillConfigs(t, target); len(rules) != 0 {
		t.Fatalf("PrepareCodexHome(256) unexpected disable rules: %+v", rules)
	}

	// 3) 257 valid skills: deterministic bounded selection of 256, omitted skill-257
	// suppressed in config.toml so native HOME discovery honors the 256 cap (P2-1),
	// distinct SkillDigest from 256, and structured warning.
	logs.reset()
	skill257Dir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "skill-257"), "skill-257", "Synthetic skill 257")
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
	if proj257.SkillDigest == "" || proj257.SkillDigest == "unavailable" || proj257.SkillDigest == proj256.SkillDigest {
		t.Fatalf("PrepareCodexHome(257) SkillDigest = %q (256 was %q), want distinct bounded digest", proj257.SkillDigest, proj256.SkillDigest)
	}
	warns257 := logs.warnings()
	if len(warns257) != 1 || warns257[0].Message != "Codex Skill projection truncated to catalog limit" {
		t.Fatalf("PrepareCodexHome(257) warnings = %+v, want 1 truncation warning", warns257)
	}
	if warns257[0].Attrs["limit"] != int64(256) ||
		warns257[0].Attrs["projected_count"] != int64(256) ||
		warns257[0].Attrs["total_enabled_count"] != int64(257) ||
		warns257[0].Attrs["omitted_count"] != int64(1) ||
		warns257[0].Attrs["suppressed_omitted_count"] != int64(1) {
		t.Fatalf("PrepareCodexHome(257) warning attrs = %+v", warns257[0].Attrs)
	}
	if impact, _ := warns257[0].Attrs["impact"].(string); strings.TrimSpace(impact) == "" {
		t.Fatalf("PrepareCodexHome(257) missing impact attribute: %+v", warns257[0].Attrs)
	}
	if remediation, _ := warns257[0].Attrs["remediation"].(string); strings.TrimSpace(remediation) == "" {
		t.Fatalf("PrepareCodexHome(257) missing remediation attribute: %+v", warns257[0].Attrs)
	}
	sum257 := inspectProjectedCodexSkills(t, target)
	if sum257.LinkCount != 256 || sum257.DistinctNames != 256 {
		t.Fatalf("PrepareCodexHome(257) links=%d distinct=%d, want 256/256", sum257.LinkCount, sum257.DistinctNames)
	}
	if sum257.NameCounts["skill-001"] != 1 || sum257.NameCounts["skill-256"] != 1 || sum257.NameCounts["skill-257"] != 0 {
		t.Fatalf("PrepareCodexHome(257) unexpected projected set: 001=%d 256=%d 257=%d",
			sum257.NameCounts["skill-001"], sum257.NameCounts["skill-256"], sum257.NameCounts["skill-257"])
	}
	rules257 := decodeProjectedSkillConfigs(t, target)
	if len(rules257) != 1 || !hasDisabledPathRule(rules257, filepath.Join(skill257Dir, "SKILL.md")) {
		t.Fatalf("PrepareCodexHome(257) did not suppress omitted native skill-257 in config.toml: %+v", rules257)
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
	// automatic recovery with zero warnings, stale links removed, omission suppression
	// cleared, and skill-257 now projected.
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
	sumRecovered := inspectProjectedCodexSkills(t, target)
	if sumRecovered.LinkCount != 255 || sumRecovered.DistinctNames != 255 {
		t.Fatalf("PrepareCodexHome(recovered 255) links=%d distinct=%d, want 255/255", sumRecovered.LinkCount, sumRecovered.DistinctNames)
	}
	if sumRecovered.NameCounts["skill-001"] != 0 || sumRecovered.NameCounts["skill-002"] != 0 || sumRecovered.NameCounts["skill-257"] != 1 {
		t.Fatalf("unexpected recovered names: 001=%d 002=%d 257=%d",
			sumRecovered.NameCounts["skill-001"], sumRecovered.NameCounts["skill-002"], sumRecovered.NameCounts["skill-257"])
	}
	for _, link := range sumRecovered.Links {
		if link.Dangling {
			t.Fatalf("dangling projected link survived recovery: %+v", link)
		}
	}
	if rules := decodeProjectedSkillConfigs(t, target); len(rules) != 0 {
		t.Fatalf("omission suppression rule was not cleared after shrinking <= 256: %+v", rules)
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
		fmt.Sprintf(`path = %s`, tomlString(filepath.Join(codexRoot, "disabled-by-abs-dir"))),
		`enabled = false`,
		`[[skills.config]]`,
		fmt.Sprintf(`path = %s`, tomlString(filepath.Join(codexRoot, "disabled-by-abs-file", "SKILL.md"))),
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
	sum := inspectProjectedCodexSkills(t, target)
	if sum.LinkCount != 256 || sum.DistinctNames != 256 {
		t.Fatalf("projected links=%d distinct=%d, want 256/256", sum.LinkCount, sum.DistinctNames)
	}
	for _, spec := range disabledSpecs {
		if sum.NameCounts[spec.name] != 0 {
			t.Fatalf("disabled skill %s was unexpectedly projected", spec.name)
		}
	}
	rules1 := decodeProjectedSkillConfigs(t, target)
	if len(rules1) != len(disabledSpecs) {
		t.Fatalf("projected config.toml has %d disable rules, want %d: %+v", len(rules1), len(disabledSpecs), rules1)
	}
	for _, spec := range disabledSpecs {
		if !hasDisabledPathRule(rules1, filepath.Join(spec.dir, "SKILL.md")) {
			t.Fatalf("projected config.toml missing disable rule for %s: %+v", spec.name, rules1)
		}
	}
	// Repeat prepare to confirm idempotency and no duplicate [[skills.config]] accumulation.
	proj2, err := PrepareCodexHome(target, opts, slog.New(logs))
	if err != nil {
		t.Fatalf("second PrepareCodexHome failed: %v", err)
	}
	if proj2.SkillDigest != proj1.SkillDigest {
		t.Fatalf("SkillDigest changed across idempotent prepares: %q != %q", proj2.SkillDigest, proj1.SkillDigest)
	}
	if rules2 := decodeProjectedSkillConfigs(t, target); len(rules2) != len(disabledSpecs) {
		t.Fatalf("second PrepareCodexHome accumulated [[skills.config]] rules: got %d, want %d", len(rules2), len(disabledSpecs))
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
	omittedCodexDir := writeSyntheticCodexSkill(t, filepath.Join(codexRoot, "aa-codex-default"), "aa-codex-default", "Default codex skill")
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

	sum := inspectProjectedCodexSkills(t, target)
	if sum.LinkCount != 256 || sum.DistinctNames != 256 {
		t.Fatalf("projected links=%d distinct=%d, want 256/256", sum.LinkCount, sum.DistinctNames)
	}
	for _, mustKeep := range []string{"zz-codex-explicit", "zz-plugin-explicit", "skill-003", "skill-256"} {
		if sum.NameCounts[mustKeep] != 1 {
			t.Fatalf("high-priority skill %q was dropped from bounded projection", mustKeep)
		}
	}
	for _, mustAbsent := range []string{"skill-001", "skill-002", "aa-codex-default"} {
		if sum.NameCounts[mustAbsent] != 0 {
			t.Fatalf("skill %q must not be projected", mustAbsent)
		}
	}
	for _, link := range sum.Links {
		if link.Dangling {
			t.Fatalf("stale dangling link remained: %+v", link)
		}
	}
	rules := decodeProjectedSkillConfigs(t, target)
	if !hasDisabledPathRule(rules, filepath.Join(agentsRoot, "skill-001", "SKILL.md")) {
		t.Fatalf("disable rule for skill-001 missing from projected config.toml: %+v", rules)
	}
	if !hasDisabledPathRule(rules, filepath.Join(omittedCodexDir, "SKILL.md")) {
		t.Fatalf("omission suppression rule for aa-codex-default missing from projected config.toml: %+v", rules)
	}
}

func TestCodexSkillExplicitEnableOnLowerPriorityCopyKeepsWinnerDirectory(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")
	codexRoot := filepath.Join(shared, "skills")

	// Identical SKILL.md content in user and codex roots, but distinct companion
	// templates in each directory. Explicitly enabling the codex copy by path
	// must link the codex directory (not transfer explicit priority onto user).
	userCopy := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "report-helper"), "report-helper", "Shared report helper")
	codexCopy := writeSyntheticCodexSkill(t, filepath.Join(codexRoot, "report-helper"), "report-helper", "Shared report helper")
	if err := os.WriteFile(filepath.Join(userCopy, "template.txt"), []byte("USER_TEMPLATE"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(codexCopy, "template.txt"), []byte("CODEX_TEMPLATE"), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := "[[skills.config]]\npath = \"skills/report-helper/SKILL.md\"\nenabled = true\n"
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("PrepareCodexHome failed: %v", err)
	}
	sum := inspectProjectedCodexSkills(t, target)
	if sum.LinkCount != 1 || sum.DistinctNames != 1 {
		t.Fatalf("projected links=%d distinct=%d, want 1/1", sum.LinkCount, sum.DistinctNames)
	}
	canonicalCodexCopy, err := filepath.EvalSymlinks(codexCopy)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Clean(sum.Links[0].TargetDir) != filepath.Clean(canonicalCodexCopy) {
		t.Fatalf("projected link target = %q, want explicitly enabled codex copy %q", sum.Links[0].TargetDir, canonicalCodexCopy)
	}
	templateBytes, err := os.ReadFile(filepath.Join(target, "skills", sum.Links[0].LinkName, "template.txt"))
	if err != nil || string(templateBytes) != "CODEX_TEMPLATE" {
		t.Fatalf("projected template = %q (%v), want CODEX_TEMPLATE", templateBytes, err)
	}
	// Losing native-discoverable user copy must be suppressed in config.toml so
	// Codex does not also load USER_TEMPLATE through HOME/.agents/skills.
	rules := decodeProjectedSkillConfigs(t, target)
	if !hasDisabledPathRule(rules, filepath.Join(userCopy, "SKILL.md")) {
		t.Fatalf("losing user duplicate copy was not suppressed in config.toml: %+v", rules)
	}
}

func TestCodexSkillDisableMatchingUsesFileIdentityAcrossCaseVariants(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")

	lowerDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "myreport"), "myreport", "Case test skill")
	lowerManifest := filepath.Join(lowerDir, "SKILL.md")
	mixedManifest := filepath.Join(agentsRoot, "MyReport", "SKILL.md")

	lowerInfo, err := os.Stat(lowerManifest)
	if err != nil {
		t.Fatal(err)
	}
	mixedInfo, mixedErr := os.Stat(mixedManifest)
	caseInsensitiveVolume := mixedErr == nil && os.SameFile(lowerInfo, mixedInfo)

	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := fmt.Sprintf("[[skills.config]]\npath = %s\nenabled = false\n", tomlString(mixedManifest))
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("PrepareCodexHome failed: %v", err)
	}
	sum := inspectProjectedCodexSkills(t, target)
	rules := decodeProjectedSkillConfigs(t, target)

	if caseInsensitiveVolume {
		// On case-insensitive volumes (macOS APFS / Windows NTFS), MyReport and
		// myreport are the same file (os.SameFile == true), so myreport must be
		// disabled with 0 projected links.
		if sum.LinkCount != 0 {
			t.Fatalf("case-insensitive disable rule failed: projected %d links, want 0 (%+v)", sum.LinkCount, sum.Links)
		}
		if !hasDisabledPathRule(rules, lowerManifest) {
			t.Fatalf("case-insensitive disable rule missing from config.toml: %+v", rules)
		}
		return
	}

	// On case-sensitive volumes (Linux ext4), MyReport does not match myreport,
	// so myreport stays enabled; creating a distinct MyReport directory disables
	// only MyReport while keeping myreport projected.
	if sum.LinkCount != 1 || sum.NameCounts["myreport"] != 1 {
		t.Fatalf("case-sensitive volume unexpectedly disabled myreport: %+v", sum)
	}
	upperDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "MyReport"), "myreport-upper", "Distinct uppercase skill")
	if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("second PrepareCodexHome failed: %v", err)
	}
	sum2 := inspectProjectedCodexSkills(t, target)
	if sum2.LinkCount != 1 || sum2.NameCounts["myreport"] != 1 || sum2.NameCounts["myreport-upper"] != 0 {
		t.Fatalf("case-sensitive volume mixed MyReport and myreport: %+v", sum2)
	}
	rules2 := decodeProjectedSkillConfigs(t, target)
	if !hasDisabledPathRule(rules2, filepath.Join(upperDir, "SKILL.md")) {
		t.Fatalf("case-sensitive disable rule for MyReport missing: %+v", rules2)
	}
}

func TestCodexSkillBoundedSelectionPrefersDistinctInvocableNames(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")
	codexRoot := filepath.Join(shared, "skills")

	// 256 distinct invocable skill names in ~/.agents/skills.
	for i := 1; i <= 256; i++ {
		name := fmt.Sprintf("skill-%03d", i)
		writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, name), name, fmt.Sprintf("User skill %03d", i))
	}
	// A second manifest with the same invocable name "skill-001" but different
	// content in ~/.codex/skills must not occupy a second slot and displace skill-256.
	sameNameAlt := writeSyntheticCodexSkill(t, filepath.Join(codexRoot, "skill-001-alt"), "skill-001", "Alternate description for skill-001")

	logs := &captureLogHandler{}
	if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(logs)); err != nil {
		t.Fatalf("PrepareCodexHome failed: %v", err)
	}
	sum := inspectProjectedCodexSkills(t, target)
	if sum.LinkCount != 256 {
		t.Fatalf("LinkCount = %d, want 256", sum.LinkCount)
	}
	if sum.DistinctNames != 256 {
		t.Fatalf("DistinctNames = %d, want 256 (same-name alternate displaced a distinct skill)", sum.DistinctNames)
	}
	if sum.NameCounts["skill-001"] != 1 || sum.NameCounts["skill-256"] != 1 {
		t.Fatalf("expected 1 copy of skill-001 and skill-256 kept, got 001=%d 256=%d",
			sum.NameCounts["skill-001"], sum.NameCounts["skill-256"])
	}
	canonicalAlt, err := filepath.EvalSymlinks(sameNameAlt)
	if err != nil {
		t.Fatal(err)
	}
	if sum.Targets[filepath.Clean(canonicalAlt)] {
		t.Fatalf("lower-priority same-name alternate %q was unexpectedly projected", canonicalAlt)
	}
	rules := decodeProjectedSkillConfigs(t, target)
	if !hasDisabledPathRule(rules, filepath.Join(sameNameAlt, "SKILL.md")) {
		t.Fatalf("omitted same-name alternate was not suppressed in config.toml: %+v", rules)
	}
}

func TestCodexSkillConfigTOMLEscapingRoundTrip(t *testing.T) {
	t.Parallel()

	// Verify tomlString produces valid TOML for control chars (\v), quotes,
	// backslashes, newlines, Unicode, and Windows drive paths.
	specialPaths := []string{
		"/tmp/has\vvertical-tab/SKILL.md",
		`/tmp/quote"and\backslash/SKILL.md`,
		"/tmp/line1\nline2\t\u6280\u80fd-\u6d4b\u8bd5/SKILL.md",
		`C:\Users\dev\.agents\skills\win-skill\SKILL.md`,
	}
	for _, sample := range specialPaths {
		encoded := tomlString(sample)
		if strings.Contains(encoded, `\v`) {
			t.Fatalf("tomlString(%q) emitted invalid TOML escape \\v: %s", sample, encoded)
		}
		var parsed struct {
			Path string `toml:"path"`
		}
		if err := toml.Unmarshal([]byte("path = "+encoded+"\n"), &parsed); err != nil {
			t.Fatalf("tomlString(%q) failed TOML round-trip: %v (encoded=%s)", sample, err, encoded)
		}
		if parsed.Path != sample {
			t.Fatalf("tomlString round-trip mismatch: got %q, want %q", parsed.Path, sample)
		}
	}

	// Verify full PrepareCodexHome serialization round-trips special unmatched
	// disable rules (including \v, quotes, backslashes, Unicode, Windows paths)
	// and real filesystem skills containing \v on Unix.
	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}

	var rulesTOML strings.Builder
	var expectedDisabled []string
	preparePaths := []string{
		filepath.Join(user, "has\vvertical-tab", "SKILL.md"),
		filepath.Join(user, `quote"and\backslash`, "SKILL.md"),
		filepath.Join(user, "line1\nline2\t\u6280\u80fd-\u6d4b\u8bd5", "SKILL.md"),
		`C:\Users\dev\.agents\skills\win-skill\SKILL.md`,
	}
	for _, p := range preparePaths {
		fmt.Fprintf(&rulesTOML, "[[skills.config]]\npath = %s\nenabled = false\n", tomlString(p))
		expectedDisabled = append(expectedDisabled, filepath.Clean(p))
	}
	if runtime.GOOS != "windows" {
		vtabDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "tab\vskill"), "tab-skill", "Skill in directory with vertical tab")
		vtabManifest := filepath.Join(vtabDir, "SKILL.md")
		fmt.Fprintf(&rulesTOML, "[[skills.config]]\npath = %s\nenabled = false\n", tomlString(vtabManifest))
		canonicalVtab, err := filepath.EvalSymlinks(vtabManifest)
		if err != nil {
			t.Fatal(err)
		}
		expectedDisabled = append(expectedDisabled, filepath.Clean(canonicalVtab))
	}
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(rulesTOML.String()), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("PrepareCodexHome with special TOML paths failed: %v", err)
	}
	rawProjected, err := os.ReadFile(filepath.Join(target, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawProjected), `\v`) {
		t.Fatalf("projected config.toml contains illegal TOML \\v escape:\n%s", rawProjected)
	}
	decoded := decodeProjectedSkillConfigs(t, target)
	gotPaths := make(map[string]bool, len(decoded))
	for _, rule := range decoded {
		if rule.Enabled != nil && !*rule.Enabled && rule.Path != "" {
			gotPaths[filepath.Clean(rule.Path)] = true
		}
	}
	for _, want := range expectedDisabled {
		if !gotPaths[want] {
			t.Fatalf("round-tripped projected config.toml missing %q (got %+v)", want, decoded)
		}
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
	sum := inspectProjectedCodexSkills(t, target)
	if sum.LinkCount != 1 || sum.NameCounts["safe-skill"] != 1 {
		t.Fatalf("projected = %+v, want only safe-skill", sum)
	}
}

func TestCodexSkillProjectionFailsClosedOn4096To4097To4096PreservingDisableRules(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")

	disabledDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "off-skill"), "off-skill", "Must remain disabled")
	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "on-skill"), "on-skill", "Enabled skill")
	// Fill up to exactly MaxCodexSkillScanEntries (4096) with hidden entries.
	for i := 0; i < MaxCodexSkillScanEntries-2; i++ {
		if err := os.WriteFile(filepath.Join(agentsRoot, fmt.Sprintf(".hidden-%04d", i)), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := "[[skills.config]]\nname = \"off-skill\"\nenabled = false\n"
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

	// 1) At 4096 entries: PrepareCodexHome succeeds, projects on-skill, disables off-skill.
	proj4096, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
	if err != nil {
		t.Fatalf("PrepareCodexHome(4096) failed: %v", err)
	}
	if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 || sum.NameCounts["on-skill"] != 1 {
		t.Fatalf("PrepareCodexHome(4096) projected = %+v, want 1 link (on-skill)", sum)
	}
	if rules := decodeProjectedSkillConfigs(t, target); !hasDisabledPathRule(rules, filepath.Join(disabledDir, "SKILL.md")) {
		t.Fatalf("PrepareCodexHome(4096) missing off-skill disable rule: %+v", rules)
	}

	// Plant an ordinary directory named linger-local-notes and Codex .system to
	// confirm failure cleanup NEVER deletes non-managed ordinary directories (P2-2).
	userNotesDir := filepath.Join(target, "skills", "linger-local-notes")
	if err := os.MkdirAll(userNotesDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userNotesDir, "keep.txt"), []byte("user data"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeSyntheticCodexSkill(t, filepath.Join(target, "skills", ".system", "bundled"), "bundled", "Bundled")

	// 2) Cross 4096 -> 4097 (adding 1 hidden file): PrepareCodexHome MUST fail closed,
	// clean managed linger-local-<24hex> links, preserve linger-local-notes & .system,
	// and NEVER overwrite config.toml with a stripped disable-less config (P1-1).
	extraHidden := filepath.Join(agentsRoot, ".hidden-overflow")
	if err := os.WriteFile(extraHidden, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	logs := &captureLogHandler{}
	if _, err := PrepareCodexHome(target, opts, slog.New(logs)); !errors.Is(err, ErrCodexSkillScanLimitExceeded) {
		t.Fatalf("PrepareCodexHome(4097) err = %v, want ErrCodexSkillScanLimitExceeded (fail-closed)", err)
	}
	if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
		t.Fatalf("managed links survived 4097 failure cleanup: %+v", sum.Links)
	}
	if rules := decodeProjectedSkillConfigs(t, target); !hasDisabledPathRule(rules, filepath.Join(disabledDir, "SKILL.md")) {
		t.Fatalf("4097 failure stripped off-skill disable rule from config.toml: %+v", rules)
	}
	if got, err := os.ReadFile(filepath.Join(userNotesDir, "keep.txt")); err != nil || string(got) != "user data" {
		t.Fatalf("ordinary directory linger-local-notes was damaged during failure cleanup: %q (%v)", got, err)
	}
	if _, err := os.Stat(filepath.Join(target, "skills", ".system", "bundled", "SKILL.md")); err != nil {
		t.Fatalf("Codex-owned .system entry was removed during failure cleanup: %v", err)
	}

	// 3) Return 4097 -> 4096: automatic clean recovery, off-skill stays disabled throughout.
	if err := os.Remove(extraHidden); err != nil {
		t.Fatal(err)
	}
	logs.reset()
	projRecovered, err := PrepareCodexHome(target, opts, slog.New(logs))
	if err != nil {
		t.Fatalf("PrepareCodexHome(recovered 4096) failed: %v", err)
	}
	if projRecovered.SkillDigest != proj4096.SkillDigest {
		t.Fatalf("recovered SkillDigest = %q, want %q", projRecovered.SkillDigest, proj4096.SkillDigest)
	}
	if warns := logs.warnings(); len(warns) != 0 {
		t.Fatalf("unexpected warnings after recovery: %+v", warns)
	}
	if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 || sum.NameCounts["on-skill"] != 1 {
		t.Fatalf("recovered projection = %+v, want 1 link (on-skill)", sum)
	}
	if rules := decodeProjectedSkillConfigs(t, target); !hasDisabledPathRule(rules, filepath.Join(disabledDir, "SKILL.md")) {
		t.Fatalf("recovered config.toml lost off-skill disable rule: %+v", rules)
	}
}

func TestCodexSkillProjectionHardFailureOversizedConfigFailsClosedAndPreservesNonManagedDirs(t *testing.T) {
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

	projInitial, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
	if err != nil {
		t.Fatalf("initial PrepareCodexHome failed: %v", err)
	}
	if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 3 {
		t.Fatalf("expected 3 initial projected skills, got %d", sum.LinkCount)
	}

	// Plant: (a) Codex .system, (b) ordinary dir linger-local-notes, and
	// (c) an ordinary non-symlink dir whose name matches the 24-hex hash pattern.
	// None of these ordinary directories may ever be RemoveAll'd (P2-2).
	writeSyntheticCodexSkill(t, filepath.Join(target, "skills", ".system", "bundled"), "bundled", "Bundled")
	notesDir := filepath.Join(target, "skills", "linger-local-notes")
	hexDir := filepath.Join(target, "skills", "linger-local-0123456789abcdef01234567")
	for _, dir := range []string{notesDir, hexDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "precious.txt"), []byte("keep"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// Trigger a hard discovery error: config.toml > 4 MiB discovery cap.
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	oversizedConfig := "# " + strings.Repeat("a", 4*1024*1024+16) + "\n"
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(oversizedConfig), 0o600); err != nil {
		t.Fatal(err)
	}

	logs := &captureLogHandler{}
	if _, err := PrepareCodexHome(target, opts, slog.New(logs)); !errors.Is(err, ErrCodexConfigLimitExceeded) {
		t.Fatalf("PrepareCodexHome(oversized config) err = %v, want ErrCodexConfigLimitExceeded", err)
	}
	// All 3 managed symlinks cleaned, while both ordinary dirs and .system survive intact.
	entries, err := os.ReadDir(filepath.Join(target, "skills"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if isManagedCodexSkillLinkName(entry.Name()) && entry.Name() != filepath.Base(hexDir) {
			t.Fatalf("stale managed link survived hard failure: %s", entry.Name())
		}
	}
	for _, kept := range []string{
		filepath.Join(notesDir, "precious.txt"),
		filepath.Join(hexDir, "precious.txt"),
		filepath.Join(target, "skills", ".system", "bundled", "SKILL.md"),
	} {
		if _, err := os.Stat(kept); err != nil {
			t.Fatalf("non-symlink entry %s was deleted during cleanup: %v", kept, err)
		}
	}
	// Expect both preservation warning for hexDir and unavailable warning.
	var sawPreserveWarn, sawUnavailableWarn bool
	for _, w := range logs.warnings() {
		if w.Message == "Preserving non-symlink entry in Codex skills directory" {
			sawPreserveWarn = true
		}
		if w.Message == "Codex Skill projection unavailable" {
			sawUnavailableWarn = true
		}
	}
	if !sawPreserveWarn || !sawUnavailableWarn {
		t.Fatalf("expected preserve and unavailable warnings, got %+v", logs.warnings())
	}

	// Fix config.toml -> automatic recovery back to exact initial digest.
	if err := os.RemoveAll(hexDir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	logs.reset()
	projRecovered, err := PrepareCodexHome(target, opts, slog.New(logs))
	if err != nil {
		t.Fatalf("PrepareCodexHome recovery failed: %v", err)
	}
	if projRecovered.SkillDigest != projInitial.SkillDigest {
		t.Fatalf("recovered SkillDigest = %q, want %q", projRecovered.SkillDigest, projInitial.SkillDigest)
	}
	if warns := logs.warnings(); len(warns) != 0 {
		t.Fatalf("unexpected warnings after recovery: %+v", warns)
	}
	if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 3 {
		t.Fatalf("recovered LinkCount = %d, want 3", sum.LinkCount)
	}
	if _, err := os.Stat(filepath.Join(notesDir, "precious.txt")); err != nil {
		t.Fatalf("linger-local-notes did not survive recovery: %v", err)
	}
}

func TestCodexSkillProjectionCleanupFailureFailsClosedAndJoinsAllErrors(t *testing.T) {
	t.Parallel()

	if runtime.GOOS == "windows" {
		t.Skip("POSIX directory chmod 0500 does not block unlink on Windows")
	}
	if os.Geteuid() == 0 {
		t.Skip("root bypasses POSIX 0500 directory permissions")
	}

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")

	skillADir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "skill-a"), "skill-a", "Skill A")
	skillBDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "skill-b"), "skill-b", "Skill B")
	opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

	if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("initial PrepareCodexHome failed: %v", err)
	}
	if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 2 {
		t.Fatalf("expected 2 initial links, got %d", sum.LinkCount)
	}

	canonicalA, err := filepath.EvalSymlinks(filepath.Join(skillADir, "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	canonicalB, err := filepath.EvalSymlinks(filepath.Join(skillBDir, "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	sumA := sha256.Sum256([]byte(canonicalA))
	sumB := sha256.Sum256([]byte(canonicalB))
	linkNameA := codexManagedSkillLinkPrefix + hex.EncodeToString(sumA[:12])
	linkNameB := codexManagedSkillLinkPrefix + hex.EncodeToString(sumB[:12])

	// Make target/skills read-only so stale link removal fails with EACCES.
	skillsDir := filepath.Join(target, "skills")
	if err := os.Chmod(skillsDir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.Chmod(skillsDir, 0o700)
	})

	// Disable both skills -> PrepareCodexHome MUST fail closed with a joined
	// error naming BOTH stale links rather than silently returning nil (P1-2).
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := "[[skills.config]]\nname = \"skill-a\"\nenabled = false\n[[skills.config]]\nname = \"skill-b\"\nenabled = false\n"
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}

	_, err = PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
	if err == nil {
		t.Fatal("PrepareCodexHome returned nil despite stale link cleanup failure on read-only skills directory")
	}
	errMsg := err.Error()
	if !strings.Contains(errMsg, linkNameA) || !strings.Contains(errMsg, linkNameB) {
		t.Fatalf("cleanup error did not aggregate both failed removals (%s, %s): %v", linkNameA, linkNameB, err)
	}

	// Restore permissions -> next PrepareCodexHome cleans both stale links and succeeds.
	if err := os.Chmod(skillsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("PrepareCodexHome after restoring skills dir permissions failed: %v", err)
	}
	if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
		t.Fatalf("stale links remained after restoring permissions: %+v", sum.Links)
	}

	// Partial cleanup: when one managed slot collides with a non-symlink directory
	// (which must be preserved, never RemoveAll'd) while another stale managed
	// symlink is cleanable, sync continues removing the cleanable link and still
	// fails closed with a clear error.
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("re-seed PrepareCodexHome failed: %v", err)
	}
	if err := os.Remove(filepath.Join(skillsDir, linkNameA)); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(skillsDir, linkNameA), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillsDir, linkNameA, "keep.txt"), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Disable skill-b while keeping skill-a enabled (so linkNameA collides and linkNameB is stale).
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("[[skills.config]]\nname = \"skill-b\"\nenabled = false\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err == nil || !strings.Contains(err.Error(), linkNameA) {
		t.Fatalf("expected fail-closed slot collision error for %s, got %v", linkNameA, err)
	}
	if _, err := os.Lstat(filepath.Join(skillsDir, linkNameB)); !os.IsNotExist(err) {
		t.Fatalf("cleanable stale link %s was not removed when sibling slot failed: %v", linkNameB, err)
	}
	if _, err := os.Stat(filepath.Join(skillsDir, linkNameA, "keep.txt")); err != nil {
		t.Fatalf("non-symlink directory %s was unexpectedly deleted: %v", linkNameA, err)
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
