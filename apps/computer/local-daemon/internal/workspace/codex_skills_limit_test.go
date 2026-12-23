package workspace

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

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
		meta, _, ok := parseCodexSkillFrontmatter(raw, filepath.Base(dest))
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
	var sawNameRule, sawSourceNameRule bool
	for _, rule := range rules1 {
		if rule.Enabled != nil && !*rule.Enabled && rule.Path == "" {
			if rule.Name == "disabled-by-name" {
				sawNameRule = true
			}
			if rule.Name == "user:disabled-by-source-name" {
				sawSourceNameRule = true
			}
		}
	}
	if !sawNameRule || !sawSourceNameRule {
		t.Fatalf("projected config.toml dropped user name disable rules: %+v", rules1)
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
	if rules2 := decodeProjectedSkillConfigs(t, target); len(rules2) != len(rules1) {
		t.Fatalf("second PrepareCodexHome accumulated [[skills.config]] rules: got %d, want %d", len(rules2), len(rules1))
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
	opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
	// Native-discoverable ~/.agents/skills contains escaping directory symlink
	// and symlinked SKILL.md manifests, so PrepareCodexHome must fail closed
	// rather than reusing a home where native CLI discovery could bypass caps.
	if _, err := PrepareCodexHome(target, opts, slog.New(logs)); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
		t.Fatalf("PrepareCodexHome with escaping native symlink err = %v, want ErrCodexNativeVisibilityUnsafe", err)
	}

	// Remove the escaping directory symlink in ~/.agents/skills. On Unix, the
	// symlinked SKILL.md inside ~/.agents/skills still triggers fail-closed.
	if err := os.Remove(filepath.Join(agentsRoot, "escaped-user")); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		if _, err := PrepareCodexHome(target, opts, slog.New(logs)); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome with symlinked native SKILL.md err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if err := os.RemoveAll(filepath.Join(agentsRoot, "manifest-outside-link")); err != nil {
			t.Fatal(err)
		}
		if err := os.RemoveAll(filepath.Join(agentsRoot, "manifest-internal-link")); err != nil {
			t.Fatal(err)
		}
	}

	// Escaping symlinks in non-native roots (~/.codex/skills and plugins/cache)
	// remain safely skipped while PrepareCodexHome succeeds with only safe-skill.
	if _, err := PrepareCodexHome(target, opts, slog.New(logs)); err != nil {
		t.Fatalf("PrepareCodexHome after clearing native escaping links failed: %v", err)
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
	// Fill up to exactly MaxCodexSkillScanEntries (4096) immediate entries in
	// ~/.agents/skills: 4094 hidden files + 2 skill dirs. Companion files inside
	// child skill directories are bounded separately from the depth-0 root cap.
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
	_, err4097 := PrepareCodexHome(target, opts, slog.New(logs))
	if !errors.Is(err4097, ErrCodexSkillScanLimitExceeded) {
		t.Fatalf("PrepareCodexHome(4097) err = %v, want ErrCodexSkillScanLimitExceeded (fail-closed)", err4097)
	}
	if !strings.Contains(err4097.Error(), "~/.agents/skills") {
		t.Fatalf("PrepareCodexHome(4097) err = %q, want symbolic root ~/.agents/skills", err4097)
	}
	if strings.Contains(err4097.Error(), user) || strings.Contains(err4097.Error(), filepath.Base(user)) {
		t.Fatalf("PrepareCodexHome(4097) leaked host path %q: %v", user, err4097)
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

func TestCodexSkillNameDisableRulesPreservedWithNestedAndOversizedCopiesAndExceptions(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")
	codexRoot := filepath.Join(shared, "skills")

	topDup := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "top-dup"), "dup-skill", "Top-level dup")
	nestedDup := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "group", "nested-dup"), "dup-skill", "Nested dup")
	bigDupDir := filepath.Join(agentsRoot, "big-dup")
	if err := os.MkdirAll(bigDupDir, 0o700); err != nil {
		t.Fatal(err)
	}
	bigManifest := "---\nname: dup-skill\ndescription: Oversized dup\n---\n" + strings.Repeat("x", 70*1024) + "\n"
	if err := os.WriteFile(filepath.Join(bigDupDir, "SKILL.md"), []byte(bigManifest), 0o600); err != nil {
		t.Fatal(err)
	}
	codexDup := writeSyntheticCodexSkill(t, filepath.Join(codexRoot, "codex-dup"), "dup-skill", "Codex dup")
	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "other-skill"), "other-skill", "Unaffected skill")

	opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

	// 1) Pure name disable rule must be preserved in config.toml so nested and
	// >64 KiB same-name copies never leak enabled after top-level match (P1-1).
	cfgDisableAll := "[[skills.config]]\nname = \"dup-skill\"\nenabled = false\n"
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfgDisableAll), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("PrepareCodexHome(name disable) failed: %v", err)
	}
	sum := inspectProjectedCodexSkills(t, target)
	if sum.LinkCount != 1 || sum.NameCounts["other-skill"] != 1 || sum.NameCounts["dup-skill"] != 0 {
		t.Fatalf("unexpected projected skills under name disable: %+v", sum)
	}
	rules := decodeProjectedSkillConfigs(t, target)
	nameDisableIdx := -1
	for i, rule := range rules {
		if rule.Name == "dup-skill" && rule.Enabled != nil && !*rule.Enabled {
			nameDisableIdx = i
			break
		}
	}
	if nameDisableIdx < 0 {
		t.Fatalf("projected config.toml dropped name disable rule for dup-skill: %+v", rules)
	}
	for _, dir := range []string{topDup, nestedDup, codexDup} {
		if !hasDisabledPathRule(rules, filepath.Join(dir, "SKILL.md")) {
			t.Fatalf("missing canonical suppression rule for %s: %+v", dir, rules)
		}
	}

	// 2) Ordered name disable + path exception re-enabling codex-dup must
	// preserve the name disable rule BEFORE the path exception and mirror the
	// projected symlink path, keeping top-dup, nested-dup, and >64 KiB big-dup
	// disabled.
	cfgWithException := strings.Join([]string{
		`[[skills.config]]`,
		`name = "dup-skill"`,
		`enabled = false`,
		`[[skills.config]]`,
		`path = "skills/codex-dup/SKILL.md"`,
		`enabled = true`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfgWithException), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("PrepareCodexHome(name disable + path exception) failed: %v", err)
	}
	sumExc := inspectProjectedCodexSkills(t, target)
	if sumExc.LinkCount != 2 || sumExc.NameCounts["dup-skill"] != 1 || sumExc.NameCounts["other-skill"] != 1 {
		t.Fatalf("unexpected projected skills under path exception: %+v", sumExc)
	}
	canonicalCodexDup, err := filepath.EvalSymlinks(filepath.Join(codexDup, "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	rulesExc := decodeProjectedSkillConfigs(t, target)
	nameIdx, enableIdx := -1, -1
	for i, rule := range rulesExc {
		if rule.Name == "dup-skill" && rule.Enabled != nil && !*rule.Enabled && nameIdx < 0 {
			nameIdx = i
		}
		if rule.Enabled != nil && *rule.Enabled && filepath.Clean(rule.Path) == filepath.Clean(canonicalCodexDup) {
			enableIdx = i
		}
	}
	if nameIdx < 0 || enableIdx <= nameIdx {
		t.Fatalf("ordered name disable + path exception was not preserved (nameIdx=%d enableIdx=%d): %+v", nameIdx, enableIdx, rulesExc)
	}
	if hasDisabledPathRule(rulesExc, filepath.Join(codexDup, "SKILL.md")) {
		t.Fatalf("explicitly re-enabled codex-dup was erroneously suppressed: %+v", rulesExc)
	}
	for _, dir := range []string{topDup, nestedDup} {
		if !hasDisabledPathRule(rulesExc, filepath.Join(dir, "SKILL.md")) {
			t.Fatalf("non-exception copy %s missing suppression rule: %+v", dir, rulesExc)
		}
	}

	// 3) Reversed order (path enabled=true BEFORE name enabled=false) must keep
	// codex-dup disabled because later rules override earlier rules.
	cfgReversed := strings.Join([]string{
		`[[skills.config]]`,
		`path = "skills/codex-dup/SKILL.md"`,
		`enabled = true`,
		`[[skills.config]]`,
		`name = "dup-skill"`,
		`enabled = false`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfgReversed), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("PrepareCodexHome(reversed rules) failed: %v", err)
	}
	sumRev := inspectProjectedCodexSkills(t, target)
	if sumRev.LinkCount != 1 || sumRev.NameCounts["dup-skill"] != 0 {
		t.Fatalf("later name disable did not override earlier path enable: %+v", sumRev)
	}
}

func TestCodexSkillHardlinkedManifestIsolatesDirectoriesByParentIdentity(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	userDir := filepath.Join(user, ".agents", "skills", "dup")
	codexDir := filepath.Join(shared, "skills", "dup")
	if err := os.MkdirAll(userDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(codexDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// Hardlink the exact same SKILL.md inode into both directories while
	// keeping distinct companion templates in each directory (P1-2).
	userManifest := filepath.Join(userDir, "SKILL.md")
	codexManifest := filepath.Join(codexDir, "SKILL.md")
	if err := os.WriteFile(userManifest, []byte("---\nname: dup\ndescription: Hard-linked skill\n---\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(userManifest, codexManifest); err != nil {
		t.Skipf("hardlinks unavailable on this filesystem: %v", err)
	}
	if err := os.WriteFile(filepath.Join(userDir, "template.txt"), []byte("USER"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(codexDir, "template.txt"), []byte("CODEX"), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := strings.Join([]string{
		`[[skills.config]]`,
		`path = "~/.agents/skills/dup/SKILL.md"`,
		`enabled = false`,
		`[[skills.config]]`,
		`path = "skills/dup/SKILL.md"`,
		`enabled = true`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("PrepareCodexHome(hard-linked) failed: %v", err)
	}
	sum := inspectProjectedCodexSkills(t, target)
	if sum.LinkCount != 1 || sum.NameCounts["dup"] != 1 {
		t.Fatalf("projected links = %+v, want exactly 1 link for codex/dup", sum)
	}
	canonicalCodexDir, err := filepath.EvalSymlinks(codexDir)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Clean(sum.Links[0].TargetDir) != filepath.Clean(canonicalCodexDir) {
		t.Fatalf("projected link target = %q, want %q (user/dup leaked across hardlink)", sum.Links[0].TargetDir, canonicalCodexDir)
	}
	tmpl, err := os.ReadFile(filepath.Join(target, "skills", sum.Links[0].LinkName, "template.txt"))
	if err != nil || string(tmpl) != "CODEX" {
		t.Fatalf("projected template.txt = %q (%v), want CODEX", tmpl, err)
	}
	rules := decodeProjectedSkillConfigs(t, target)
	if !hasDisabledPathRule(rules, userManifest) {
		t.Fatalf("disabled user/dup missing suppression rule: %+v", rules)
	}
	if hasDisabledPathRule(rules, codexManifest) {
		t.Fatalf("enabled codex/dup was erroneously suppressed: %+v", rules)
	}
}

func TestCodexSkillSlotCollisionNeverDeletesRegularFileOrEmptyDirAcrossCaseVariants(t *testing.T) {
	t.Parallel()

	computeSlot := func(t *testing.T, skillDir string) string {
		t.Helper()
		canonical, err := filepath.EvalSymlinks(filepath.Join(skillDir, "SKILL.md"))
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256([]byte(canonical))
		return codexManagedSkillLinkPrefix + hex.EncodeToString(sum[:12])
	}

	cases := []struct {
		name      string
		uppercase bool
		isDir     bool
	}{
		{name: "exact_lowercase_regular_file", uppercase: false, isDir: false},
		{name: "exact_lowercase_empty_dir", uppercase: false, isDir: true},
		{name: "uppercase_variant_regular_file", uppercase: true, isDir: false},
		{name: "uppercase_variant_empty_dir", uppercase: true, isDir: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			user := t.TempDir()
			shared := filepath.Join(user, ".codex")
			target := filepath.Join(user, "context")
			agentsRoot := filepath.Join(user, ".agents", "skills")
			skillDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "guarded-skill"), "guarded-skill", "Guarded skill")
			if err := os.MkdirAll(shared, 0o700); err != nil {
				t.Fatal(err)
			}
			skillsDir := filepath.Join(target, "skills")
			if err := os.MkdirAll(skillsDir, 0o700); err != nil {
				t.Fatal(err)
			}

			slotName := computeSlot(t, skillDir)
			entryName := slotName
			if tc.uppercase {
				entryName = strings.ToUpper(slotName)
			}
			collidingPath := filepath.Join(skillsDir, entryName)
			if tc.isDir {
				if err := os.Mkdir(collidingPath, 0o700); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := os.WriteFile(collidingPath, []byte("DO_NOT_DELETE"), 0o600); err != nil {
					t.Fatal(err)
				}
			}

			opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
			_, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
			if err == nil {
				t.Fatalf("PrepareCodexHome unexpectedly succeeded despite colliding %s (%s)", tc.name, entryName)
			}

			info, statErr := os.Lstat(collidingPath)
			if statErr != nil {
				t.Fatalf("colliding entry %s was deleted: %v", entryName, statErr)
			}
			if info.Mode()&os.ModeSymlink != 0 {
				t.Fatalf("colliding entry %s was replaced with a symlink", entryName)
			}
			if tc.isDir {
				if !info.IsDir() {
					t.Fatalf("colliding empty dir %s is no longer a directory", entryName)
				}
			} else {
				got, readErr := os.ReadFile(collidingPath)
				if readErr != nil || string(got) != "DO_NOT_DELETE" {
					t.Fatalf("colliding regular file %s content = %q (%v), want DO_NOT_DELETE", entryName, got, readErr)
				}
			}
		})
	}
}

func TestCodexSkillNativeRecursiveVisibilityAliasAndBudgetSuppression(t *testing.T) {
	t.Parallel()

	t.Run("nested_group_child_256_plus_1_budget_and_recovery", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		for i := 1; i <= 256; i++ {
			name := fmt.Sprintf("skill-%03d", i)
			writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, name), name, "Top-level skill")
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
		proj256, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(256) failed: %v", err)
		}

		// Add 257th skill nested inside group/child under ~/.agents/skills.
		nestedDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "group", "zz-child"), "zz-child", "Nested child skill")
		logs := &captureLogHandler{}
		proj257, err := PrepareCodexHome(target, opts, slog.New(logs))
		if err != nil {
			t.Fatalf("PrepareCodexHome(256+1 nested) failed: %v", err)
		}
		if proj257.SkillDigest == proj256.SkillDigest {
			t.Fatalf("SkillDigest did not change when nested 257th skill was added: %q", proj257.SkillDigest)
		}
		if warns := logs.warnings(); len(warns) != 1 || warns[0].Attrs["omitted_count"] != int64(1) {
			t.Fatalf("expected 1 truncation warning for nested 257th skill, got %+v", warns)
		}
		sum := inspectProjectedCodexSkills(t, target)
		if sum.LinkCount != 256 || sum.NameCounts["zz-child"] != 0 {
			t.Fatalf("projected links=%d zz-child=%d, want 256/0", sum.LinkCount, sum.NameCounts["zz-child"])
		}
		rules := decodeProjectedSkillConfigs(t, target)
		if !hasDisabledPathRule(rules, filepath.Join(nestedDir, "SKILL.md")) {
			t.Fatalf("nested 257th skill was not suppressed in config.toml: %+v", rules)
		}

		// Removing skill-001 promotes nested zz-child into the 256 cap and clears suppression.
		if err := os.RemoveAll(filepath.Join(agentsRoot, "skill-001")); err != nil {
			t.Fatal(err)
		}
		logs.reset()
		if _, err := PrepareCodexHome(target, opts, slog.New(logs)); err != nil {
			t.Fatalf("PrepareCodexHome(recovered nested) failed: %v", err)
		}
		if warns := logs.warnings(); len(warns) != 0 {
			t.Fatalf("unexpected warnings after shrinking with nested skill: %+v", warns)
		}
		sumRec := inspectProjectedCodexSkills(t, target)
		if sumRec.LinkCount != 256 || sumRec.NameCounts["zz-child"] != 1 {
			t.Fatalf("nested zz-child was not promoted after shrink: links=%d zz-child=%d", sumRec.LinkCount, sumRec.NameCounts["zz-child"])
		}
		if rulesRec := decodeProjectedSkillConfigs(t, target); len(rulesRec) != 0 {
			t.Fatalf("nested suppression rule was not cleared after shrink: %+v", rulesRec)
		}
	})

	t.Run("agents_alias_to_codex_losing_copy_suppresses_both_canonical_and_entry_paths", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")
		codexRoot := filepath.Join(shared, "skills")

		if err := os.MkdirAll(agentsRoot, 0o700); err != nil {
			t.Fatal(err)
		}
		// Identical SKILL.md in codex/winner and codex/loser; winner is explicitly
		// enabled while ~/.agents/skills/alias-to-codex symlinks to codex/loser.
		winnerDir := writeSyntheticCodexSkill(t, filepath.Join(codexRoot, "winner-copy"), "shared-skill", "Same manifest")
		loserDir := writeSyntheticCodexSkill(t, filepath.Join(codexRoot, "loser-copy"), "shared-skill", "Same manifest")
		if err := os.WriteFile(filepath.Join(winnerDir, "marker.txt"), []byte("WINNER"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(loserDir, "marker.txt"), []byte("LOSER"), 0o600); err != nil {
			t.Fatal(err)
		}
		aliasDir := filepath.Join(agentsRoot, "alias-to-codex")
		if err := createTestDirectoryLink(loserDir, aliasDir); err != nil {
			t.Fatal(err)
		}
		cfg := "[[skills.config]]\npath = \"skills/winner-copy/SKILL.md\"\nenabled = true\n"
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}

		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(alias) failed: %v", err)
		}
		sum := inspectProjectedCodexSkills(t, target)
		if sum.LinkCount != 1 || sum.NameCounts["shared-skill"] != 1 {
			t.Fatalf("projected = %+v, want 1 link for winner-copy", sum)
		}
		canonicalWinner, err := filepath.EvalSymlinks(winnerDir)
		if err != nil {
			t.Fatal(err)
		}
		if filepath.Clean(sum.Links[0].TargetDir) != filepath.Clean(canonicalWinner) {
			t.Fatalf("projected target = %q, want %q", sum.Links[0].TargetDir, canonicalWinner)
		}
		canonicalAgentsRoot, err := filepath.EvalSymlinks(agentsRoot)
		if err != nil {
			t.Fatal(err)
		}
		canonicalLoserManifest, err := filepath.EvalSymlinks(filepath.Join(loserDir, "SKILL.md"))
		if err != nil {
			t.Fatal(err)
		}
		entryAliasManifest := filepath.Join(canonicalAgentsRoot, "alias-to-codex", "SKILL.md")
		rules := decodeProjectedSkillConfigs(t, target)
		var sawCanonicalLoser, sawEntryAlias bool
		for _, rule := range rules {
			if rule.Enabled != nil && !*rule.Enabled {
				if filepath.Clean(rule.Path) == filepath.Clean(canonicalLoserManifest) {
					sawCanonicalLoser = true
				}
				if filepath.Clean(rule.Path) == filepath.Clean(entryAliasManifest) {
					sawEntryAlias = true
				}
			}
		}
		if !sawCanonicalLoser || !sawEntryAlias {
			t.Fatalf("losing .agents alias missing canonical (%v) or entry (%v) suppression rule: %+v", sawCanonicalLoser, sawEntryAlias, rules)
		}
	})

	t.Run("deep_companion_fixtures_beyond_codex_depth_6_succeed_and_projected_depth_shift_is_suppressed", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		// Real-world skill with deeply nested non-skill test fixtures (depth 12,
		// mirroring skills like archify's Java/TS/Python fixture suites).
		archifyDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "archify"), "archify", "Architecture diagrams")
		deepFixture := filepath.Join(archifyDir, "modules", "code-analysis", "test", "fixtures", "java-basic", "src", "main", "java", "com", "example", "owner")
		if err := os.MkdirAll(deepFixture, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(deepFixture, "App.java"), []byte("class App {}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		// Unreachable depth-7 SKILL.md (beyond Codex CLI 0.179.0's MAX_SCAN_DEPTH=6).
		tooDeep := agentsRoot
		for i := 0; i < maxCodexSkillWalkDepth+1; i++ {
			tooDeep = filepath.Join(tooDeep, fmt.Sprintf("lvl-%d", i))
		}
		writeSyntheticCodexSkill(t, tooDeep, "too-deep", "Beyond Codex CLI scan depth")
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(deep fixtures + depth-7 manifest) failed unexpectedly: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 || sum.NameCounts["archify"] != 1 {
			t.Fatalf("projected = %+v, want only archify", sum)
		}
		if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
			for _, s := range cliSkills {
				if s.Name == "too-deep" {
					t.Fatalf("real Codex CLI unexpectedly discovered depth-7 skill: %+v", s)
				}
			}
		}

		// A nested skill discovered at depth 3 is projected at depth 1 inside
		// CODEX_HOME/skills/linger-local-<24hex>, shifting descendants up to
		// relative depth 5 (depth 8 in ~/.agents/skills, depth 6 in CODEX_HOME)
		// into Codex CLI's visibility window. Phase 2 must suppress that
		// depth-shifted child manifest and track its edits in SkillDigest.
		nestedParent := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "g1", "g2", "nested-parent"), "nested-parent", "Nested parent skill")
		depthShiftedChild := writeSyntheticCodexSkill(t, filepath.Join(nestedParent, "s1", "s2", "s3", "s4", "s5"), "depth-shifted-child", "Depth shifted child")

		projBeforeEdit, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(projected depth-shifted child) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 2 || sum.NameCounts["nested-parent"] != 1 || sum.NameCounts["depth-shifted-child"] != 0 {
			t.Fatalf("projected = %+v, want archify + nested-parent without depth-shifted-child", sum)
		}
		if rules := decodeProjectedSkillConfigs(t, target); !hasDisabledPathRule(rules, filepath.Join(depthShiftedChild, "SKILL.md")) {
			t.Fatalf("depth-shifted child manifest was not suppressed in config.toml: %+v", rules)
		}
		if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
			foundParentEnabled := false
			foundChildDisabled := false
			wantChildManifest := filepath.Join(depthShiftedChild, "SKILL.md")
			wantChildInfo, statErr := os.Stat(wantChildManifest)
			if statErr != nil {
				t.Fatalf("stat depth-shifted child manifest: %v", statErr)
			}
			for _, s := range cliSkills {
				if s.Name == "nested-parent" && s.Enabled {
					foundParentEnabled = true
				}
				if s.Name == "depth-shifted-child" {
					if s.Enabled {
						t.Fatalf("real Codex CLI left depth-shifted child enabled: %+v", s)
					}
					if sInfo, err := os.Stat(s.Path); err == nil && os.SameFile(sInfo, wantChildInfo) {
						foundChildDisabled = true
					}
				}
			}
			if !foundParentEnabled {
				t.Fatalf("real Codex CLI did not enable nested-parent: %+v", cliSkills)
			}
			if !foundChildDisabled {
				t.Fatalf("real Codex CLI did not report depth-shifted-child as disabled at %q: %+v", wantChildManifest, cliSkills)
			}
		}
		// Editing the depth-shifted child manifest updates SkillDigest.
		writeSyntheticCodexSkill(t, depthShiftedChild, "depth-shifted-child", "Depth shifted child v2")
		projAfterEdit, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(edited depth-shifted child) failed: %v", err)
		}
		if projAfterEdit.SkillDigest == projBeforeEdit.SkillDigest {
			t.Fatalf("SkillDigest did not change when depth-shifted child changed: %q", projAfterEdit.SkillDigest)
		}

		// An escaping symlink at relative depth 5 inside the projected nested
		// parent (depth 8 in ~/.agents/skills, depth 6 in CODEX_HOME) must
		// still fail closed with ErrCodexNativeVisibilityUnsafe.
		outside := t.TempDir()
		outsideSkill := writeSyntheticCodexSkill(t, filepath.Join(outside, "evil"), "evil", "Escaping depth-shifted skill")
		escapeLink := filepath.Join(nestedParent, "s1", "s2", "s3", "s4", "escape")
		if err := createTestDirectoryLink(outsideSkill, escapeLink); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(depth-shifted escaping symlink) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("depth-shifted escaping symlink left projected links behind: %+v", sum.Links)
		}
		if err := os.Remove(escapeLink); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome recovery after removing depth-shifted escape failed: %v", err)
		}
	})
}

func TestCodexSkillPathRulesPreserveTrailingWhitespace(t *testing.T) {
	t.Parallel()

	if runtime.GOOS == "windows" {
		t.Skip("Windows path normalization strips trailing spaces from directory names")
	}

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")

	plainDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "report"), "report", "Plain report skill")
	spaceDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "report "), "report-space", "Trailing-space report skill")
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := "[[skills.config]]\npath = \"~/.agents/skills/report /SKILL.md\"\nenabled = false\n"
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("PrepareCodexHome(trailing space) failed: %v", err)
	}
	sum := inspectProjectedCodexSkills(t, target)
	if sum.LinkCount != 1 || sum.NameCounts["report"] != 1 || sum.NameCounts["report-space"] != 0 {
		t.Fatalf("trailing space rule mismatched: %+v", sum)
	}
	canonicalPlain, err := filepath.EvalSymlinks(plainDir)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Clean(sum.Links[0].TargetDir) != filepath.Clean(canonicalPlain) {
		t.Fatalf("projected target = %q, want plain %q", sum.Links[0].TargetDir, canonicalPlain)
	}
	rules := decodeProjectedSkillConfigs(t, target)
	if !hasDisabledPathRule(rules, filepath.Join(spaceDir, "SKILL.md")) {
		t.Fatalf("trailing-space disable rule missing from config.toml: %+v", rules)
	}
	if hasDisabledPathRule(rules, filepath.Join(plainDir, "SKILL.md")) {
		t.Fatalf("plain report skill was erroneously disabled by trailing-space rule: %+v", rules)
	}
}

func TestOtherRuntimeSkillScansAndCleanupEnforceBoundedEnumeration(t *testing.T) {
	t.Parallel()

	t.Run("claude_and_harness_stop_at_4096_with_hidden_entries", func(t *testing.T) {
		t.Parallel()

		home := t.TempDir()
		roots := []struct {
			runtime string
			dir     string
		}{
			{runtime: "claude", dir: filepath.Join(home, ".claude", "skills")},
			{runtime: "cursor", dir: filepath.Join(home, ".cursor", "skills")},
			{runtime: "pi", dir: filepath.Join(home, ".pi", "agent", "skills")},
			{runtime: "dsh", dir: filepath.Join(home, ".dsh", "skills")},
		}
		for _, spec := range roots {
			if err := os.MkdirAll(spec.dir, 0o700); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < MaxCodexSkillScanEntries+4; i++ {
				if err := os.WriteFile(filepath.Join(spec.dir, fmt.Sprintf(".hidden-%04d", i)), nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}

		if _, err := DiscoverClaudeSkills(filepath.Join(home, ".claude")); !errors.Is(err, ErrSkillScanLimitExceeded) {
			t.Fatalf("DiscoverClaudeSkills(4100 hidden) err = %v, want ErrSkillScanLimitExceeded", err)
		}
		for _, rt := range []string{"cursor", "pi", "dsh"} {
			if _, err := DiscoverHarnessSkills(rt, home, ""); !errors.Is(err, ErrSkillScanLimitExceeded) {
				t.Fatalf("DiscoverHarnessSkills(%s, 4100 hidden) err = %v, want ErrSkillScanLimitExceeded", rt, err)
			}
		}
	})

	t.Run("batched_cleanup_handles_4100_non_managed_entries_without_deleting_them", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		for i := 1; i <= 3; i++ {
			name := fmt.Sprintf("batch-skill-%d", i)
			writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, name), name, "Batch skill")
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("initial PrepareCodexHome failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 3 {
			t.Fatalf("initial LinkCount = %d, want 3", sum.LinkCount)
		}

		// Populate target/skills with 4100 non-managed entries spanning many 256-entry batches.
		targetSkillsDir := filepath.Join(target, "skills")
		const nonManagedCount = 4100
		for i := 0; i < nonManagedCount; i++ {
			if err := os.WriteFile(filepath.Join(targetSkillsDir, fmt.Sprintf("keep-entry-%04d", i)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}

		// Disable all 3 skills -> batched cleanup removes all 3 managed links
		// while preserving all 4100 non-managed entries.
		cfg := strings.Join([]string{
			`[[skills.config]]`, `name = "batch-skill-1"`, `enabled = false`,
			`[[skills.config]]`, `name = "batch-skill-2"`, `enabled = false`,
			`[[skills.config]]`, `name = "batch-skill-3"`, `enabled = false`,
		}, "\n") + "\n"
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(batched cleanup) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("stale links survived batched cleanup: %+v", sum.Links)
		}
		entries, err := os.ReadDir(targetSkillsDir)
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != nonManagedCount {
			t.Fatalf("non-managed entries after batched cleanup = %d, want %d", len(entries), nonManagedCount)
		}
	})
}

func TestCodexProjectionValidatesStateBeforeSyncAndRollsBackCreatedLinksOnFailure(t *testing.T) {
	t.Parallel()

	t.Run("corrupt_projection_state_rejected_before_creating_links", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		writeSyntheticCodexSkill(t, filepath.Join(user, ".agents", "skills", "skill-one"), "skill-one", "Skill one")
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(target, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(target, projectionState), []byte("{corrupt json"), 0o600); err != nil {
			t.Fatal(err)
		}

		_, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{}))
		if err == nil {
			t.Fatal("PrepareCodexHome succeeded despite corrupt projectionState")
		}
		if entries, readErr := os.ReadDir(filepath.Join(target, "skills")); readErr == nil && len(entries) > 0 {
			t.Fatalf("PrepareCodexHome created skill links before validating corrupt projectionState: %+v", entries)
		}
	})

	t.Run("invalid_projection_asset_rejected_before_creating_links", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		writeSyntheticCodexSkill(t, filepath.Join(user, ".agents", "skills", "skill-one"), "skill-one", "Skill one")
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(target, 0o700); err != nil {
			t.Fatal(err)
		}
		validDigest := strings.Repeat("a", 64)
		if err := os.WriteFile(filepath.Join(target, projectionState), []byte(`{"configuration":"`+validDigest+`","assets":["../escape"]}`), 0o600); err != nil {
			t.Fatal(err)
		}

		_, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{}))
		if err == nil {
			t.Fatal("PrepareCodexHome succeeded despite invalid projection asset path")
		}
		if entries, readErr := os.ReadDir(filepath.Join(target, "skills")); readErr == nil && len(entries) > 0 {
			t.Fatalf("PrepareCodexHome created skill links before validating invalid projection asset: %+v", entries)
		}
	})

	for _, tc := range []struct {
		name    string
		payload string
	}{
		{name: "empty_file_rejected_before_creating_links", payload: ""},
		{name: "json_null_rejected_before_creating_links", payload: "null\n"},
		{name: "empty_json_object_rejected_before_creating_links", payload: "{}\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			user := t.TempDir()
			shared := filepath.Join(user, ".codex")
			target := filepath.Join(user, "context")
			writeSyntheticCodexSkill(t, filepath.Join(user, ".agents", "skills", "skill-one"), "skill-one", "Skill one")
			if err := os.MkdirAll(shared, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(target, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(target, projectionState), []byte(tc.payload), 0o600); err != nil {
				t.Fatal(err)
			}

			_, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{}))
			if err == nil {
				t.Fatalf("PrepareCodexHome unexpectedly accepted invalid projectionState %q", tc.payload)
			}
			if entries, readErr := os.ReadDir(filepath.Join(target, "skills")); readErr == nil && len(entries) > 0 {
				t.Fatalf("PrepareCodexHome created skill links before rejecting invalid projectionState %q: %+v", tc.payload, entries)
			}
		})
	}

	t.Run("publish_failure_after_sync_rolls_back_newly_created_links", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "existing-skill"), "existing-skill", "Existing skill")
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("initial PrepareCodexHome failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 || sum.NameCounts["existing-skill"] != 1 {
			t.Fatalf("initial projection = %+v, want 1 link (existing-skill)", sum)
		}
		origConfigBytes, err := os.ReadFile(filepath.Join(target, "config.toml"))
		if err != nil {
			t.Fatalf("ReadFile initial config.toml: %v", err)
		}
		origStateBytes, err := os.ReadFile(filepath.Join(target, projectionState))
		if err != nil {
			t.Fatalf("ReadFile initial %s: %v", projectionState, err)
		}

		// Add a second skill and cause downstream publish to fail at auth copy
		// (shared/auth.json is a directory instead of a regular file).
		writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "new-skill"), "new-skill", "Newly added skill")
		if err := os.Mkdir(filepath.Join(shared, "auth.json"), 0o700); err != nil {
			t.Fatal(err)
		}

		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err == nil {
			t.Fatal("PrepareCodexHome unexpectedly succeeded when auth.json publish failed")
		}
		// Newly created link for new-skill must be rolled back, while the
		// pre-existing link, config.toml, and projection state stay intact (P1-4).
		sumAfter := inspectProjectedCodexSkills(t, target)
		if sumAfter.LinkCount != 1 || sumAfter.NameCounts["existing-skill"] != 1 || sumAfter.NameCounts["new-skill"] != 0 {
			t.Fatalf("newly created link was not rolled back cleanly on publish failure: %+v", sumAfter)
		}
		afterConfigBytes, err := os.ReadFile(filepath.Join(target, "config.toml"))
		if err != nil {
			t.Fatalf("ReadFile after-failure config.toml: %v", err)
		}
		if !bytes.Equal(origConfigBytes, afterConfigBytes) {
			t.Fatalf("config.toml changed despite publish failure:\nwant: %q\ngot:  %q", origConfigBytes, afterConfigBytes)
		}
		afterStateBytes, err := os.ReadFile(filepath.Join(target, projectionState))
		if err != nil {
			t.Fatalf("ReadFile after-failure %s: %v", projectionState, err)
		}
		if !bytes.Equal(origStateBytes, afterStateBytes) {
			t.Fatalf("%s changed despite publish failure", projectionState)
		}
		for _, pending := range []string{"config.toml.pending", projectionState + ".pending"} {
			if _, statErr := os.Lstat(filepath.Join(target, pending)); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("leftover staged temp file %s after rollback: %v", pending, statErr)
			}
		}
	})
}

type realCodexCLISkill struct {
	Name    string `json:"name"`
	Enabled bool   `json:"enabled"`
	Path    string `json:"path"`
	Scope   string `json:"scope"`
}

// queryRealCodexSkillsIfConfigured queries a real Codex CLI executable when
// LINGER_CODEX_SKILL_PROBE is set, returning (skills, true). Otherwise it
// returns (nil, false) so unit CI runs without an external Codex binary.
func queryRealCodexSkillsIfConfigured(t *testing.T, userHome, targetHome string) ([]realCodexCLISkill, bool) {
	t.Helper()
	return queryRealCodexSkillsWithCwdIfConfigured(t, userHome, targetHome, userHome)
}

func queryRealCodexSkillsWithCwdIfConfigured(t *testing.T, userHome, targetHome, cwd string) ([]realCodexCLISkill, bool) {
	t.Helper()
	return queryRealCodexSkillsWithArgsIfConfigured(t, userHome, targetHome, cwd, "--config", "project_root_markers=[]")
}

func queryRealCodexSkillsWithArgsIfConfigured(t *testing.T, userHome, targetHome, cwd string, extraArgs ...string) ([]realCodexCLISkill, bool) {
	t.Helper()
	binary := os.Getenv("LINGER_CODEX_SKILL_PROBE")
	if binary == "" {
		return nil, false
	}
	if cwd == "" {
		cwd = userHome
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	args := []string{"app-server", "--disable", "plugins", "--config", "skills.bundled.enabled=false"}
	args = append(args, extraArgs...)
	args = append(args, "--listen", "stdio://")
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Dir = cwd
	cmd.Env = append(os.Environ(), "CODEX_HOME="+targetHome, "HOME="+userHome)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { cancel(); _ = cmd.Wait() }()
	_, _ = fmt.Fprintln(stdin, `{"id":1,"method":"initialize","params":{"clientInfo":{"name":"linger-skill-regression","version":"1"},"capabilities":{"experimentalApi":true}}}`)
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 65536), 8*1024*1024)
	for scanner.Scan() {
		var msg struct {
			ID     int             `json:"id"`
			Result json.RawMessage `json:"result"`
		}
		if json.Unmarshal(scanner.Bytes(), &msg) != nil {
			continue
		}
		if msg.ID == 1 {
			_, _ = fmt.Fprintln(stdin, `{"method":"initialized"}`)
			req, _ := json.Marshal(map[string]any{"id": 2, "method": "skills/list", "params": map[string]any{"cwds": []string{cwd}, "forceReload": true}})
			_, _ = fmt.Fprintln(stdin, string(req))
		}
		if msg.ID == 2 {
			var res struct {
				Data []struct {
					Skills []realCodexCLISkill `json:"skills"`
				} `json:"data"`
			}
			if err := json.Unmarshal(msg.Result, &res); err != nil {
				t.Fatal(err)
			}
			var out []realCodexCLISkill
			for _, d := range res.Data {
				for _, s := range d.Skills {
					if s.Scope != "system" {
						out = append(out, s)
					}
				}
			}
			return out, true
		}
	}
	t.Fatalf("real Codex skills/list did not complete: %v", scanner.Err())
	return nil, false
}

func TestCodexSkillOversizedNativeManifestStaysDisabledAndUpdatesDigest(t *testing.T) {
	t.Parallel()

	t.Run("source_scoped_name_disable_survives_200B_to_70000B_to_200B", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		dupDir := filepath.Join(agentsRoot, "dup")
		if err := os.MkdirAll(dupDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		// Source-scoped name rule user:dup disables dup in Linger, while native
		// Codex CLI does not understand source-qualified names on its own and
		// relies on the exact path disable rule even when SKILL.md exceeds 64 KiB.
		cfg := "[[skills.config]]\nname = \"user:dup\"\nenabled = false\n"
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		dupManifest := filepath.Join(dupDir, "SKILL.md")
		smallBody := "---\nname: dup\ndescription: Small manifest\n---\n" + strings.Repeat("a", 160) + "\n"
		largeBody := "---\nname: dup\ndescription: Oversized manifest\n---\n" + strings.Repeat("b", 70000) + "\n"
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		checkDisabled := func(stage string) CodexProjection {
			t.Helper()
			proj, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
			if err != nil {
				t.Fatalf("PrepareCodexHome(%s) failed: %v", stage, err)
			}
			if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
				t.Fatalf("stage %s projected unexpected links: %+v", stage, sum)
			}
			rules := decodeProjectedSkillConfigs(t, target)
			if !hasDisabledPathRule(rules, dupManifest) {
				t.Fatalf("stage %s missing exact path disable rule for %s: %+v", stage, dupManifest, rules)
			}
			if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
				sawDup := false
				for _, s := range cliSkills {
					if s.Name == "dup" {
						sawDup = true
						if s.Enabled {
							t.Fatalf("stage %s: real Codex CLI leaked dup as enabled: %+v", stage, s)
						}
					}
				}
				if !sawDup {
					t.Fatalf("stage %s: real Codex CLI did not list dup: %+v", stage, cliSkills)
				}
			}
			return proj
		}

		// 1) 200 B: valid disabled manifest.
		if err := os.WriteFile(dupManifest, []byte(smallBody), 0o600); err != nil {
			t.Fatal(err)
		}
		projSmall1 := checkDisabled("200B_initial")

		// 2) 70000 B (>64 KiB): must remain disabled by exact path AND change SkillDigest.
		if err := os.WriteFile(dupManifest, []byte(largeBody), 0o600); err != nil {
			t.Fatal(err)
		}
		projLarge := checkDisabled("70000B_oversized")
		if projLarge.SkillDigest == projSmall1.SkillDigest {
			t.Fatalf("SkillDigest did not change when dup/SKILL.md grew to 70000B: %q", projLarge.SkillDigest)
		}

		// 3) Shrink back to 200 B: remains disabled and restores exact initial SkillDigest.
		if err := os.WriteFile(dupManifest, []byte(smallBody), 0o600); err != nil {
			t.Fatal(err)
		}
		projSmall2 := checkDisabled("200B_recovered")
		if projSmall2.SkillDigest != projSmall1.SkillDigest {
			t.Fatalf("SkillDigest after shrinking back to 200B = %q, want %q", projSmall2.SkillDigest, projSmall1.SkillDigest)
		}
	})

	t.Run("256_valid_plus_oversized_native_manifest_stays_capped_at_256", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		for i := 1; i <= 256; i++ {
			name := fmt.Sprintf("skill-%03d", i)
			writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, name), name, "Valid skill")
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
		proj256, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(256) failed: %v", err)
		}

		overDir := filepath.Join(agentsRoot, "oversized-extra")
		if err := os.MkdirAll(overDir, 0o700); err != nil {
			t.Fatal(err)
		}
		overManifest := filepath.Join(overDir, "SKILL.md")
		if err := os.WriteFile(overManifest, []byte("---\nname: oversized-extra\ndescription: Oversized\n---\n"+strings.Repeat("z", 70000)), 0o600); err != nil {
			t.Fatal(err)
		}
		projWithOver, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(256+oversized) failed: %v", err)
		}
		if projWithOver.SkillDigest == proj256.SkillDigest {
			t.Fatalf("SkillDigest ignored added oversized native manifest: %q", projWithOver.SkillDigest)
		}
		rules := decodeProjectedSkillConfigs(t, target)
		if !hasDisabledPathRule(rules, overManifest) {
			t.Fatalf("oversized native manifest missing exact path disable rule: %+v", rules)
		}
		if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
			enabled := 0
			for _, s := range cliSkills {
				if s.Enabled {
					enabled++
					if s.Name == "oversized-extra" {
						t.Fatalf("real Codex CLI enabled oversized-extra beyond 256 cap: %+v", s)
					}
				}
			}
			if enabled != 256 {
				t.Fatalf("real Codex CLI enabled count = %d, want 256", enabled)
			}
		}
	})
}

func TestCodexSkillRecursiveWalkCoversRootManifestAndNestedChildrenInsideSkillDirs(t *testing.T) {
	t.Parallel()

	t.Run("256_plus_child_inside_existing_skill_dir_stays_bounded_at_256", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		for i := 1; i <= 256; i++ {
			name := fmt.Sprintf("skill-%03d", i)
			writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, name), name, "Parent skill")
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
		proj256, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(256) failed: %v", err)
		}

		// Add a nested child skill inside skill-001 (which ALREADY has SKILL.md).
		childDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "skill-001", "zz-nested-child"), "zz-nested-child", "Nested inside parent skill")
		logs := &captureLogHandler{}
		proj257, err := PrepareCodexHome(target, opts, slog.New(logs))
		if err != nil {
			t.Fatalf("PrepareCodexHome(256+nested child) failed: %v", err)
		}
		if proj257.SkillDigest == proj256.SkillDigest {
			t.Fatalf("SkillDigest did not change after adding nested child under skill-001: %q", proj257.SkillDigest)
		}
		if warns := logs.warnings(); len(warns) != 1 || warns[0].Attrs["omitted_count"] != int64(1) {
			t.Fatalf("expected 1 truncation warning for nested child 257th skill, got %+v", warns)
		}
		sum := inspectProjectedCodexSkills(t, target)
		if sum.LinkCount != 256 || sum.NameCounts["zz-nested-child"] != 0 {
			t.Fatalf("projected links=%d zz-nested-child=%d, want 256/0", sum.LinkCount, sum.NameCounts["zz-nested-child"])
		}
		rules := decodeProjectedSkillConfigs(t, target)
		if !hasDisabledPathRule(rules, filepath.Join(childDir, "SKILL.md")) {
			t.Fatalf("omitted nested child missing exact path suppression in config.toml: %+v", rules)
		}
		if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
			enabled := 0
			for _, s := range cliSkills {
				if s.Enabled {
					enabled++
					if s.Name == "zz-nested-child" {
						t.Fatalf("real Codex CLI enabled 257th nested child: %+v", s)
					}
				}
			}
			if enabled != 256 {
				t.Fatalf("real Codex CLI enabled count = %d, want 256", enabled)
			}
		}
	})

	t.Run("root_manifest_in_agents_skills_respects_256_cap_and_digest", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		for i := 1; i <= 256; i++ {
			name := fmt.Sprintf("skill-%03d", i)
			writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, name), name, "Top-level skill")
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
		proj256, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(256) failed: %v", err)
		}

		// Place a SKILL.md directly in ~/.agents/skills/SKILL.md (257th skill).
		rootManifest := filepath.Join(agentsRoot, "SKILL.md")
		writeSyntheticCodexSkill(t, agentsRoot, "zz-root-skill", "Root-level skill")
		projWithRoot, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(256+zz-root) failed: %v", err)
		}
		if projWithRoot.SkillDigest == proj256.SkillDigest {
			t.Fatalf("SkillDigest did not change when root ~/.agents/skills/SKILL.md was added: %q", projWithRoot.SkillDigest)
		}
		rules := decodeProjectedSkillConfigs(t, target)
		if !hasDisabledPathRule(rules, rootManifest) {
			t.Fatalf("omitted root SKILL.md missing suppression rule in config.toml: %+v", rules)
		}
		if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
			enabled := 0
			for _, s := range cliSkills {
				if s.Enabled {
					enabled++
					if s.Name == "zz-root-skill" {
						t.Fatalf("real Codex CLI enabled 257th zz-root-skill: %+v", s)
					}
				}
			}
			if enabled != 256 {
				t.Fatalf("real Codex CLI enabled count with zz-root-skill = %d, want 256", enabled)
			}
		}

		// Rename root skill to aa-root-skill so it enters the top 256 and displaces skill-256.
		writeSyntheticCodexSkill(t, agentsRoot, "aa-root-skill", "High-priority root skill")
		projWithTopRoot, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(256+aa-root) failed: %v", err)
		}
		if projWithTopRoot.SkillDigest == projWithRoot.SkillDigest {
			t.Fatalf("SkillDigest did not change when root skill priority changed: %q", projWithTopRoot.SkillDigest)
		}
		rulesTop := decodeProjectedSkillConfigs(t, target)
		if !hasDisabledPathRule(rulesTop, filepath.Join(agentsRoot, "skill-256", "SKILL.md")) {
			t.Fatalf("displaced skill-256 missing suppression rule: %+v", rulesTop)
		}
		if hasDisabledPathRule(rulesTop, rootManifest) {
			t.Fatalf("selected aa-root-skill was erroneously suppressed: %+v", rulesTop)
		}
		if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
			enabled := 0
			sawRootEnabled := false
			for _, s := range cliSkills {
				if s.Enabled {
					enabled++
					if s.Name == "aa-root-skill" {
						sawRootEnabled = true
					}
					if s.Name == "skill-256" {
						t.Fatalf("real Codex CLI enabled displaced skill-256: %+v", s)
					}
				}
			}
			if enabled != 256 || !sawRootEnabled {
				t.Fatalf("real Codex CLI enabled=%d sawRootEnabled=%v, want 256/true", enabled, sawRootEnabled)
			}
		}
	})

	t.Run("adding_parent_manifest_preserves_directory_disabled_child", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		groupDir := filepath.Join(agentsRoot, "group")
		childDir := writeSyntheticCodexSkill(t, filepath.Join(groupDir, "child"), "group-child", "Child skill")
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		// Disable group/child by directory path (without /SKILL.md).
		cfg := fmt.Sprintf("[[skills.config]]\npath = %s\nenabled = false\n", tomlString(childDir))
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		projBefore, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(before parent SKILL.md) failed: %v", err)
		}
		if rules := decodeProjectedSkillConfigs(t, target); !hasDisabledPathRule(rules, filepath.Join(childDir, "SKILL.md")) {
			t.Fatalf("group/child missing disable rule before parent SKILL.md: %+v", rules)
		}

		// Add group/SKILL.md: group-parent is projected while group/child MUST stay disabled!
		writeSyntheticCodexSkill(t, groupDir, "group-parent", "Parent skill")
		projAfter, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(after parent SKILL.md) failed: %v", err)
		}
		if projAfter.SkillDigest == projBefore.SkillDigest {
			t.Fatalf("SkillDigest did not change after adding group/SKILL.md: %q", projAfter.SkillDigest)
		}
		sum := inspectProjectedCodexSkills(t, target)
		if sum.LinkCount != 1 || sum.NameCounts["group-parent"] != 1 || sum.NameCounts["group-child"] != 0 {
			t.Fatalf("unexpected projection after adding parent SKILL.md: %+v", sum)
		}
		rulesAfter := decodeProjectedSkillConfigs(t, target)
		if !hasDisabledPathRule(rulesAfter, filepath.Join(childDir, "SKILL.md")) {
			t.Fatalf("adding group/SKILL.md dropped disable rule for group/child: %+v", rulesAfter)
		}
		if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
			var sawParentEnabled, sawChildDisabled bool
			for _, s := range cliSkills {
				if s.Name == "group-parent" && s.Enabled {
					sawParentEnabled = true
				}
				if s.Name == "group-child" {
					if s.Enabled {
						t.Fatalf("real Codex CLI re-enabled directory-disabled group/child after adding group/SKILL.md: %+v", s)
					}
					sawChildDisabled = true
				}
			}
			if !sawParentEnabled || !sawChildDisabled {
				t.Fatalf("real Codex CLI mismatch: parentEnabled=%v childDisabled=%v (%+v)", sawParentEnabled, sawChildDisabled, cliSkills)
			}
		}
	})

	t.Run("escaping_symlink_inside_projected_codex_skill_subtree_fails_closed", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		outside := t.TempDir()

		parentDir := writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "parent"), "codex-parent", "Codex parent skill")
		outsideSkill := writeSyntheticCodexSkill(t, filepath.Join(outside, "evil"), "evil-skill", "Outside skill")
		if err := createTestDirectoryLink(outsideSkill, filepath.Join(parentDir, "escaped-child")); err != nil {
			t.Fatal(err)
		}

		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome with escaping child inside projected codex skill err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
	})
}

func TestCodexSkillSyncAndRollbackStayPinnedAcrossDirectoryRename(t *testing.T) {
	t.Parallel()

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")

	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "pinned-skill"), "pinned-skill", "Pinned skill")
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	origSkillsDir := filepath.Join(target, "skills")
	if err := os.MkdirAll(origSkillsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	skillsDir, err := openPinnedDirNoFollow(origSkillsDir)
	if err != nil {
		t.Fatal(err)
	}
	defer skillsDir.Close()

	movedSkillsDir := filepath.Join(target, "skills-moved")
	renameErr := os.Rename(origSkillsDir, movedSkillsDir)
	if runtime.GOOS == "windows" {
		// On Windows, openPinnedDirNoFollow holds a no-FILE_SHARE_DELETE handle
		// that blocks external directory renames for the transaction lifetime (P1-10, P2-4).
		if renameErr == nil {
			t.Fatal("expected Windows no-FILE_SHARE_DELETE lock to block renaming open skills directory")
		}
		var winErrno syscall.Errno
		if !errors.As(renameErr, &winErrno) || (winErrno != 32 && winErrno != 5 && winErrno != 33) {
			t.Fatalf("Windows blocked rename errno = %v (err=%v), want ERROR_SHARING_VIOLATION(32), ERROR_ACCESS_DENIED(5), or ERROR_LOCK_VIOLATION(33)", winErrno, renameErr)
		}
		syncRes, syncErr := syncCodexSkills(skillsDir, target, shared, user, "", []string{}, nil, slog.New(&captureLogHandler{}), nil)
		if syncErr != nil {
			t.Fatalf("syncCodexSkills under Windows transaction lock failed: %v", syncErr)
		}
		if len(syncRes.CreatedLinks) != 1 {
			t.Fatalf("CreatedLinks = %v, want 1 link", syncRes.CreatedLinks)
		}
		if rbErr := rollbackCreatedCodexSkillLinks(skillsDir, syncRes.CreatedLinks); rbErr != nil {
			t.Fatalf("rollbackCreatedCodexSkillLinks failed: %v", rbErr)
		}
		after, rErr := os.ReadDir(origSkillsDir)
		if rErr != nil {
			t.Fatal(rErr)
		}
		if len(after) != 0 {
			t.Fatalf("rollback left orphaned links on Windows: %+v", after)
		}
		// Once the transaction lock handle is closed, renaming must succeed (P2-4).
		if closeErr := skillsDir.Close(); closeErr != nil {
			t.Fatalf("close skillsDir: %v", closeErr)
		}
		if afterCloseRenameErr := os.Rename(origSkillsDir, movedSkillsDir); afterCloseRenameErr != nil {
			t.Fatalf("expected rename to succeed after closing Windows lock handle, got: %v", afterCloseRenameErr)
		}
		return
	}
	if renameErr != nil {
		t.Fatal(renameErr)
	}
	if err := os.Mkdir(origSkillsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Plant an unverified skill inside the decoy directory.
	writeSyntheticCodexSkill(t, filepath.Join(origSkillsDir, "decoy-skill"), "decoy-skill", "Decoy skill")

	// syncCodexSkills MUST detect that target/skills no longer matches the
	// pinned handle (SameFile), fail closed, and leave ZERO managed links in
	// either the moved inode or the decoy directory.
	_, err = syncCodexSkills(skillsDir, target, shared, user, "", []string{}, nil, slog.New(&captureLogHandler{}), nil)
	if !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
		t.Fatalf("syncCodexSkills across renamed skills dir err = %v, want ErrCodexNativeVisibilityUnsafe", err)
	}
	decoyEntries, err := os.ReadDir(origSkillsDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(decoyEntries) != 1 || decoyEntries[0].Name() != "decoy-skill" {
		t.Fatalf("unexpected mutation in decoy directory: %+v", decoyEntries)
	}
	movedEntries, err := os.ReadDir(movedSkillsDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(movedEntries) != 0 {
		t.Fatalf("expected zero links left in moved pinned directory after fail-closed abort, got %+v", movedEntries)
	}

	// Verify rollbackCreatedCodexSkillLinks itself stays strictly pinned to
	// skillsDir (movedSkillsDir) and never touches the decoy directory.
	if err := createExclusiveDirectoryLinkInDir(skillsDir, codexManagedSkillLinkPrefix+"0123456789abcdef01234567", filepath.Join(agentsRoot, "pinned-skill")); err != nil {
		t.Fatal(err)
	}
	if err := rollbackCreatedCodexSkillLinks(skillsDir, []string{codexManagedSkillLinkPrefix + "0123456789abcdef01234567"}); err != nil {
		t.Fatalf("rollbackCreatedCodexSkillLinks failed: %v", err)
	}
	movedAfter, err := os.ReadDir(movedSkillsDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(movedAfter) != 0 {
		t.Fatalf("rollback left orphaned links in moved directory: %+v", movedAfter)
	}
}

func TestSyncClaudeSkillsEnforcesBoundedPlatformAndBatchedCleanup(t *testing.T) {
	t.Parallel()

	t.Run("platform_root_exceeding_4096_fails_fast", func(t *testing.T) {
		t.Parallel()

		root := t.TempDir()
		configRoot := filepath.Join(root, "config-root")
		configHome := filepath.Join(root, "claude-home")
		platformRoot := filepath.Join(root, "platform-skills")
		if err := os.MkdirAll(platformRoot, 0o700); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < MaxCodexSkillScanEntries+4; i++ {
			if err := os.WriteFile(filepath.Join(platformRoot, fmt.Sprintf("plat-%04d", i)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := SyncClaudeSkills(configRoot, configHome, platformRoot); !errors.Is(err, ErrSkillScanLimitExceeded) {
			t.Fatalf("SyncClaudeSkills(4100 platform entries) err = %v, want ErrSkillScanLimitExceeded", err)
		}
	})

	t.Run("batched_cleanup_removes_large_stale_dir_and_links_active_skill", func(t *testing.T) {
		t.Parallel()

		root := t.TempDir()
		configRoot := filepath.Join(root, "config-root")
		configHome := filepath.Join(root, "claude-home")
		writeSyntheticCodexSkill(t, filepath.Join(configHome, "skills", "active-skill"), "active-skill", "Active Claude skill")

		staleDir := filepath.Join(configRoot, "skills")
		if err := os.MkdirAll(staleDir, 0o700); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 600; i++ {
			if err := os.WriteFile(filepath.Join(staleDir, fmt.Sprintf("stale-%04d", i)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		linked, err := SyncClaudeSkills(configRoot, configHome, "")
		if err != nil {
			t.Fatalf("SyncClaudeSkills batched cleanup failed: %v", err)
		}
		if len(linked) != 1 || linked[0] != "active-skill" {
			t.Fatalf("SyncClaudeSkills linked = %v, want [active-skill]", linked)
		}
		entries, err := os.ReadDir(staleDir)
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != 1 || entries[0].Name() != "active-skill" {
			t.Fatalf("stale entries survived SyncClaudeSkills cleanup: %d entries", len(entries))
		}
	})
}

func TestCodexSkillProjectedAliasReachabilitySuppressesOversizedAndTracksDigest(t *testing.T) {
	t.Parallel()

	runSiblingAliasCase := func(t *testing.T, linkTargetName string, requireCaseInsensitive bool) {
		t.Helper()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		codexSkills := filepath.Join(shared, "skills")

		// 255 regular skills + parent (256th projected) + sibling collection/dup
		// reached via parent/collection -> ../<linkTargetName>. Because
		// "collection" sorts before "parent", walkDir visits collection first;
		// the alias edge parent -> collection MUST unify by os.SameFile identity
		// even when the symlink target differs in case (../Collection).
		for i := 1; i <= 255; i++ {
			name := fmt.Sprintf("skill-%03d", i)
			writeSyntheticCodexSkill(t, filepath.Join(codexSkills, name), name, "Codex skill")
		}
		parentDir := writeSyntheticCodexSkill(t, filepath.Join(codexSkills, "parent"), "parent", "Parent skill with alias")
		collectionDir := filepath.Join(codexSkills, "collection")
		dupDir := filepath.Join(collectionDir, "dup")
		if err := os.MkdirAll(dupDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if requireCaseInsensitive {
			colInfo, colErr := os.Stat(collectionDir)
			altInfo, altErr := os.Stat(filepath.Join(codexSkills, linkTargetName))
			if colErr != nil || altErr != nil || !os.SameFile(colInfo, altInfo) {
				t.Skipf("filesystem is case-sensitive (%s != collection)", linkTargetName)
			}
		}
		if runtime.GOOS == "windows" {
			if err := createTestDirectoryLink(filepath.Join(codexSkills, linkTargetName), filepath.Join(parentDir, "collection")); err != nil {
				t.Fatal(err)
			}
		} else {
			if err := os.Symlink(filepath.Join("..", linkTargetName), filepath.Join(parentDir, "collection")); err != nil {
				t.Fatal(err)
			}
		}

		cfg := "[[skills.config]]\nname = \"codex:dup\"\nenabled = false\n"
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		dupManifest := filepath.Join(dupDir, "SKILL.md")
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		// Stage 0: dup/SKILL.md absent.
		projMissing, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(missing) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 256 {
			t.Fatalf("stage missing links = %d, want 256", sum.LinkCount)
		}
		if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
			enabled := 0
			for _, s := range cliSkills {
				if s.Enabled {
					enabled++
				}
			}
			if enabled != 256 {
				t.Fatalf("stage missing real Codex enabled = %d, want 256", enabled)
			}
		}

		verifyDupDisabled := func(stage string) CodexProjection {
			t.Helper()
			proj, prepErr := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
			if prepErr != nil {
				t.Fatalf("PrepareCodexHome(%s) failed: %v", stage, prepErr)
			}
			if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 256 {
				t.Fatalf("stage %s links = %d, want 256", stage, sum.LinkCount)
			}
			rules := decodeProjectedSkillConfigs(t, target)
			if !hasDisabledPathRule(rules, dupManifest) {
				t.Fatalf("stage %s missing exact path disable rule for %s: %+v", stage, dupManifest, rules)
			}
			if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
				enabled := 0
				sawDup := false
				for _, s := range cliSkills {
					if s.Name == "dup" {
						sawDup = true
						if s.Enabled {
							t.Fatalf("stage %s: real Codex CLI leaked dup as enabled via alias: %+v", stage, s)
						}
					}
					if s.Enabled {
						enabled++
					}
				}
				if !sawDup || enabled != 256 {
					t.Fatalf("stage %s: real Codex CLI sawDup=%v enabled=%d, want true/256", stage, sawDup, enabled)
				}
			}
			return proj
		}

		smallHeader := "---\nname: dup\ndescription: Small alias dup\n---\n"
		smallBody := smallHeader + strings.Repeat("a", 200-len(smallHeader)-1) + "\n"
		if len(smallBody) != 200 {
			t.Fatalf("smallBody len = %d, want exact 200", len(smallBody))
		}
		largeHeader := "---\nname: dup\ndescription: Oversized alias dup\n---\n"
		large70000 := largeHeader + strings.Repeat("b", 70000-len(largeHeader)-1) + "\n"
		if len(large70000) != 70000 {
			t.Fatalf("large70000 len = %d, want exact 70000", len(large70000))
		}
		large70001 := large70000 + "c"

		// Stage 1: exact 200 B.
		if err := os.WriteFile(dupManifest, []byte(smallBody), 0o600); err != nil {
			t.Fatal(err)
		}
		proj200 := verifyDupDisabled("200B_initial")
		if proj200.SkillDigest == projMissing.SkillDigest {
			t.Fatalf("SkillDigest at 200B equaled missing state: %q", proj200.SkillDigest)
		}

		// Stage 2: exact 70000 B (>64 KiB).
		if err := os.WriteFile(dupManifest, []byte(large70000), 0o600); err != nil {
			t.Fatal(err)
		}
		proj70000 := verifyDupDisabled("70000B")
		if proj70000.SkillDigest == projMissing.SkillDigest || proj70000.SkillDigest == proj200.SkillDigest {
			t.Fatalf("SkillDigest at 70000B collided with missing/200B: 70000=%q missing=%q 200=%q",
				proj70000.SkillDigest, projMissing.SkillDigest, proj200.SkillDigest)
		}

		// Stage 3: exact 70001 B (>64 KiB with identical first 64 KiB, +1 byte).
		if err := os.WriteFile(dupManifest, []byte(large70001), 0o600); err != nil {
			t.Fatal(err)
		}
		proj70001 := verifyDupDisabled("70001B")
		if proj70001.SkillDigest == projMissing.SkillDigest ||
			proj70001.SkillDigest == proj200.SkillDigest ||
			proj70001.SkillDigest == proj70000.SkillDigest {
			t.Fatalf("SkillDigest at 70001B collided: 70001=%q 70000=%q 200=%q missing=%q",
				proj70001.SkillDigest, proj70000.SkillDigest, proj200.SkillDigest, projMissing.SkillDigest)
		}

		// Stage 4: Shrink back to exact 200 B -> exact recovery of SkillDigest.
		if err := os.WriteFile(dupManifest, []byte(smallBody), 0o600); err != nil {
			t.Fatal(err)
		}
		proj200Recovered := verifyDupDisabled("200B_recovered")
		if proj200Recovered.SkillDigest != proj200.SkillDigest {
			t.Fatalf("SkillDigest after shrinking back to 200B = %q, want %q", proj200Recovered.SkillDigest, proj200.SkillDigest)
		}
	}

	t.Run("same_root_sibling_alias_200_70000_70001_200_and_missing", func(t *testing.T) {
		t.Parallel()
		runSiblingAliasCase(t, "collection", false)
	})

	t.Run("case_variant_sibling_alias_Collection_200_70000_70001_200_and_missing", func(t *testing.T) {
		t.Parallel()
		runSiblingAliasCase(t, "Collection", true)
	})

	t.Run("alias_to_sibling_containing_escaping_symlink_fails_closed", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		outside := t.TempDir()
		codexSkills := filepath.Join(shared, "skills")

		parentDir := writeSyntheticCodexSkill(t, filepath.Join(codexSkills, "parent"), "parent", "Parent skill")
		collectionDir := filepath.Join(codexSkills, "collection")
		if err := os.MkdirAll(collectionDir, 0o700); err != nil {
			t.Fatal(err)
		}
		outsideSkill := writeSyntheticCodexSkill(t, filepath.Join(outside, "evil"), "evil", "Escaped skill")
		if err := createTestDirectoryLink(outsideSkill, filepath.Join(collectionDir, "escaped")); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(collectionDir, filepath.Join(parentDir, "collection")); err != nil {
			t.Fatal(err)
		}

		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome with escaping symlink reachable via sibling alias err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
	})
}

func TestCodexSkillSymlinkCyclesFailClosedWhileAcyclicSharedAliasesSucceed(t *testing.T) {
	t.Parallel()

	t.Run("mutual_cycle_parent_and_collection_fails_closed", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		codexSkills := filepath.Join(shared, "skills")

		parentDir := writeSyntheticCodexSkill(t, filepath.Join(codexSkills, "parent"), "parent", "Parent skill")
		collectionDir := filepath.Join(codexSkills, "collection")
		if err := os.MkdirAll(collectionDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(collectionDir, filepath.Join(parentDir, "collection")); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(parentDir, filepath.Join(collectionDir, "back")); err != nil {
			t.Fatal(err)
		}

		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(mutual cycle) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("mutual cycle left projected links behind: %+v", sum.Links)
		}
	})

	t.Run("direct_self_loop_in_projected_skill_fails_closed", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		codexSkills := filepath.Join(shared, "skills")

		parentDir := writeSyntheticCodexSkill(t, filepath.Join(codexSkills, "parent"), "parent", "Parent skill")
		if err := createTestDirectoryLink(parentDir, filepath.Join(parentDir, "self")); err != nil {
			t.Fatal(err)
		}

		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(self loop) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("self loop left projected links behind: %+v", sum.Links)
		}
	})

	t.Run("three_node_cycle_fails_closed", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		codexSkills := filepath.Join(shared, "skills")

		parentDir := writeSyntheticCodexSkill(t, filepath.Join(codexSkills, "parent"), "parent", "Parent skill")
		dirA := filepath.Join(codexSkills, "cycle-a")
		dirB := filepath.Join(codexSkills, "cycle-b")
		for _, d := range []string{dirA, dirB} {
			if err := os.MkdirAll(d, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		if err := createTestDirectoryLink(dirA, filepath.Join(parentDir, "to-a")); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(dirB, filepath.Join(dirA, "to-b")); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(parentDir, filepath.Join(dirB, "to-parent")); err != nil {
			t.Fatal(err)
		}

		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(3-node cycle) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("3-node cycle left projected links behind: %+v", sum.Links)
		}
	})

	t.Run("symlink_resolution_eloop_fails_closed", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX relative symlink ELOOP fixture")
		}

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		parentDir := writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "parent"), "parent", "Parent skill")

		if err := os.Symlink("loop-b", filepath.Join(parentDir, "loop-a")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("loop-a", filepath.Join(parentDir, "loop-b")); err != nil {
			t.Fatal(err)
		}

		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(ELOOP symlink loop) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("ELOOP left projected links behind: %+v", sum.Links)
		}
	})

	t.Run("native_root_mutual_cycle_fails_closed", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		dirA := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "dir-a"), "dir-a", "Skill A")
		dirB := filepath.Join(agentsRoot, "dir-b")
		if err := os.MkdirAll(dirB, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(dirB, filepath.Join(dirA, "to-b")); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(dirA, filepath.Join(dirB, "to-a")); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}

		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(native root mutual cycle) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("native root mutual cycle left projected links behind: %+v", sum.Links)
		}
	})

	t.Run("acyclic_diamond_shared_alias_dag_succeeds", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		codexSkills := filepath.Join(shared, "skills")

		parentDir := writeSyntheticCodexSkill(t, filepath.Join(codexSkills, "parent"), "parent", "Parent skill")
		sharedDir := filepath.Join(codexSkills, "shared")
		leafDir := filepath.Join(sharedDir, "oversized-leaf")
		if err := os.MkdirAll(leafDir, 0o700); err != nil {
			t.Fatal(err)
		}
		leafManifest := filepath.Join(leafDir, "SKILL.md")
		if err := os.WriteFile(leafManifest, []byte("---\nname: oversized-leaf\ndescription: Oversized\n---\n"+strings.Repeat("x", 70000)), 0o600); err != nil {
			t.Fatal(err)
		}
		// Diamond DAG: two sibling symlinks inside parent pointing to the same
		// acyclic shared directory must succeed and keep oversized-leaf suppressed.
		if err := createTestDirectoryLink(sharedDir, filepath.Join(parentDir, "left")); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(sharedDir, filepath.Join(parentDir, "right")); err != nil {
			t.Fatal(err)
		}

		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(acyclic diamond DAG) failed unexpectedly: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 || sum.NameCounts["parent"] != 1 {
			t.Fatalf("diamond DAG projection = %+v, want 1 link (parent)", sum)
		}
		if rules := decodeProjectedSkillConfigs(t, target); !hasDisabledPathRule(rules, leafManifest) {
			t.Fatalf("diamond DAG did not suppress oversized-leaf: %+v", rules)
		}
	})

	t.Run("depth_boundary_6_symlink_eloop_and_eacces_fail_closed_and_recover", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX relative symlink ELOOP and chmod 000 fixture")
		}
		if os.Geteuid() == 0 {
			t.Skip("root bypasses POSIX 000 directory permissions")
		}

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		parentDir := writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "parent"), "parent", "Parent skill")
		writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "sibling"), "sibling", "Sibling skill")

		// Nest 4 subdirectories (d1..d4) under parent: parent is depth 1,
		// d4 is depth 5, so children inside d4 are resolved at exact depth 6
		// (maxCodexSkillWalkDepth, matching Codex CLI 0.179.0's MAX_SCAN_DEPTH).
		deepDir := parentDir
		for i := 1; i < maxCodexSkillWalkDepth-1; i++ {
			deepDir = filepath.Join(deepDir, fmt.Sprintf("d%d", i))
		}
		if err := os.MkdirAll(deepDir, 0o700); err != nil {
			t.Fatal(err)
		}

		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
		// Pre-populate 2 managed links before injecting depth-6 boundary failures.
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("initial PrepareCodexHome failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 2 {
			t.Fatalf("initial links = %d, want 2", sum.LinkCount)
		}

		// Case 1: depth-6 child symlink ELOOP fails closed and cleans 2 -> 0.
		loopA := filepath.Join(deepDir, "loop-a")
		loopB := filepath.Join(deepDir, "loop-b")
		if err := os.Symlink("loop-b", loopA); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("loop-a", loopB); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(depth 6 ELOOP) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("depth 6 ELOOP left projected links behind: %+v", sum.Links)
		}
		if err := os.Remove(loopA); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(loopB); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome recovery after ELOOP failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 2 {
			t.Fatalf("recovered links after ELOOP = %d, want 2", sum.LinkCount)
		}

		// Case 2: depth-6 child EvalSymlinks EACCES (symlink into chmod 000 dir)
		// fails closed with ErrSkillDirectoryUnreadable and cleans 2 -> 0.
		lockedDir := filepath.Join(user, "locked-depth6-target")
		if err := os.MkdirAll(filepath.Join(lockedDir, "child"), 0o700); err != nil {
			t.Fatal(err)
		}
		eaccesLink := filepath.Join(deepDir, "eacces-link")
		if err := os.Symlink(filepath.Join(lockedDir, "child"), eaccesLink); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(lockedDir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(lockedDir, 0o700) })

		logs := &captureLogHandler{}
		_, err := PrepareCodexHome(target, opts, slog.New(logs))
		if !errors.Is(err, ErrSkillDirectoryUnreadable) {
			t.Fatalf("PrepareCodexHome(depth 6 EACCES) err = %v, want ErrSkillDirectoryUnreadable", err)
		}
		if strings.Contains(err.Error(), user) || strings.Contains(err.Error(), filepath.Base(user)) {
			t.Fatalf("depth 6 EACCES error leaked host path %q: %v", user, err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("depth 6 EACCES left projected links behind: %+v", sum.Links)
		}
		if err := os.Chmod(lockedDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(eaccesLink); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome recovery after EACCES failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 2 {
			t.Fatalf("recovered links after EACCES = %d, want 2", sum.LinkCount)
		}
	})
}

func TestCodexSkillUnreadablePluginCacheOrgDirReturnsUnreadableError(t *testing.T) {
	t.Parallel()

	if runtime.GOOS == "windows" {
		t.Skip("POSIX chmod 000 does not block owner reads on Windows")
	}
	if os.Geteuid() == 0 {
		t.Skip("root bypasses POSIX 000 directory permissions")
	}

	assertNoHostPathLeak := func(t *testing.T, label, home, raw string) {
		t.Helper()
		if strings.Contains(raw, home) || strings.Contains(raw, filepath.Base(home)) {
			t.Fatalf("%s leaked host path %q: %s", label, home, raw)
		}
	}

	t.Run("unreadable_plugin_cache_org_dir", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		orgDir := filepath.Join(shared, "plugins", "cache", "company")
		writeSyntheticCodexSkill(t, filepath.Join(orgDir, "addon", "v1", "skills", "plug-skill"), "plug-skill", "Plugin skill")
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("[plugins.\"addon@company\"]\nenabled = true\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(orgDir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(orgDir, 0o700)
		})

		_, discoverErr := DiscoverCodexSkills(shared, user)
		if !errors.Is(discoverErr, ErrSkillDirectoryUnreadable) {
			t.Fatalf("DiscoverCodexSkills(chmod 000 plugins/cache/company) err = %v, want ErrSkillDirectoryUnreadable", discoverErr)
		}
		assertNoHostPathLeak(t, "DiscoverCodexSkills error", user, discoverErr.Error())

		logs := &captureLogHandler{}
		_, prepErr := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(logs))
		if !errors.Is(prepErr, ErrSkillDirectoryUnreadable) {
			t.Fatalf("PrepareCodexHome(chmod 000 plugins/cache/company) err = %v, want ErrSkillDirectoryUnreadable", prepErr)
		}
		assertNoHostPathLeak(t, "PrepareCodexHome error", user, prepErr.Error())
		warns := logs.warnings()
		if len(warns) == 0 {
			t.Fatal("expected warning log for unreadable plugin cache directory")
		}
		for _, w := range warns {
			assertNoHostPathLeak(t, "warning message", user, w.Message)
			assertNoHostPathLeak(t, "warning error attr", user, fmt.Sprint(w.Attrs["error"]))
		}
	})

	t.Run("unreadable_agents_skills_dir", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsDir := filepath.Join(user, ".agents", "skills")
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(agentsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(agentsDir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(agentsDir, 0o700)
		})

		logs := &captureLogHandler{}
		_, prepErr := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(logs))
		if !errors.Is(prepErr, ErrSkillDirectoryUnreadable) {
			t.Fatalf("PrepareCodexHome(chmod 000 .agents/skills) err = %v, want ErrSkillDirectoryUnreadable", prepErr)
		}
		assertNoHostPathLeak(t, "PrepareCodexHome error", user, prepErr.Error())
		for _, w := range logs.warnings() {
			assertNoHostPathLeak(t, "warning error attr", user, fmt.Sprint(w.Attrs["error"]))
		}
	})
}

func TestCodexSkillLeadingCaseVariantAliasAndHomeCodexCwdHomeSuppression(t *testing.T) {
	t.Parallel()

	runLeadingAliasCase := func(t *testing.T, customSharedHome bool) {
		t.Helper()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		if customSharedHome {
			shared = filepath.Join(user, "custom-codex")
		}
		target := filepath.Join(user, "context")
		codexSkills := filepath.Join(shared, "skills")

		for i := 1; i <= 255; i++ {
			name := fmt.Sprintf("skill-%03d", i)
			writeSyntheticCodexSkill(t, filepath.Join(codexSkills, name), name, "Codex skill")
		}
		parentDir := writeSyntheticCodexSkill(t, filepath.Join(codexSkills, "parent"), "parent", "Parent skill")
		collectionDir := filepath.Join(codexSkills, "collection")
		dupDir := filepath.Join(collectionDir, "dup")
		if err := os.MkdirAll(dupDir, 0o700); err != nil {
			t.Fatal(err)
		}
		// Require case-insensitive filesystem where Collection/dup is os.SameFile as collection/dup.
		colInfo, colErr := os.Stat(collectionDir)
		altInfo, altErr := os.Stat(filepath.Join(codexSkills, "Collection"))
		if colErr != nil || altErr != nil || !os.SameFile(colInfo, altInfo) {
			t.Skip("filesystem is case-sensitive (Collection != collection)")
		}

		// Plant leading skills/00-alias -> Collection/dup so the child is visited
		// with uppercase Collection/ BEFORE collection/ and parent/collection -> ../collection!
		if runtime.GOOS == "windows" {
			if err := createTestDirectoryLink(filepath.Join(codexSkills, "Collection", "dup"), filepath.Join(codexSkills, "00-alias")); err != nil {
				t.Fatal(err)
			}
			if err := createTestDirectoryLink(collectionDir, filepath.Join(parentDir, "collection")); err != nil {
				t.Fatal(err)
			}
		} else {
			if err := os.Symlink(filepath.Join("Collection", "dup"), filepath.Join(codexSkills, "00-alias")); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(filepath.Join("..", "collection"), filepath.Join(parentDir, "collection")); err != nil {
				t.Fatal(err)
			}
		}

		cfg := "[[skills.config]]\nname = \"codex:dup\"\nenabled = false\n"
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		dupManifest := filepath.Join(dupDir, "SKILL.md")
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		projMissing, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(missing) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 256 {
			t.Fatalf("missing links = %d, want 256", sum.LinkCount)
		}

		verifyStage := func(stage string) CodexProjection {
			t.Helper()
			proj, prepErr := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
			if prepErr != nil {
				t.Fatalf("PrepareCodexHome(%s) failed: %v", stage, prepErr)
			}
			if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 256 {
				t.Fatalf("stage %s links = %d, want 256", stage, sum.LinkCount)
			}
			rules := decodeProjectedSkillConfigs(t, target)
			if !hasDisabledPathRule(rules, dupManifest) {
				t.Fatalf("stage %s missing exact path disable rule for %s: %+v", stage, dupManifest, rules)
			}
			if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
				enabled := 0
				sawDup := false
				for _, s := range cliSkills {
					if s.Name == "dup" {
						sawDup = true
						if s.Enabled {
							t.Fatalf("stage %s: real Codex CLI leaked dup as enabled: %+v", stage, s)
						}
					}
					if s.Enabled {
						enabled++
					}
				}
				if !sawDup || enabled != 256 {
					t.Fatalf("stage %s: real Codex CLI sawDup=%v enabled=%d, want true/256", stage, sawDup, enabled)
				}
			}
			return proj
		}

		smallHeader := "---\nname: dup\ndescription: Small leading alias\n---\n"
		smallBody := smallHeader + strings.Repeat("a", 200-len(smallHeader)-1) + "\n"
		if len(smallBody) != 200 {
			t.Fatalf("smallBody len = %d, want 200", len(smallBody))
		}
		largeHeader := "---\nname: dup\ndescription: Oversized leading alias\n---\n"
		large70000 := largeHeader + strings.Repeat("b", 70000-len(largeHeader)-1) + "\n"
		large70001 := large70000 + "c"

		if err := os.WriteFile(dupManifest, []byte(smallBody), 0o600); err != nil {
			t.Fatal(err)
		}
		proj200 := verifyStage("200B_initial")
		if proj200.SkillDigest == projMissing.SkillDigest {
			t.Fatalf("200B digest collided with missing: %q", proj200.SkillDigest)
		}

		if err := os.WriteFile(dupManifest, []byte(large70000), 0o600); err != nil {
			t.Fatal(err)
		}
		proj70000 := verifyStage("70000B")
		if proj70000.SkillDigest == projMissing.SkillDigest || proj70000.SkillDigest == proj200.SkillDigest {
			t.Fatalf("70000B digest collided with missing/200B: %q", proj70000.SkillDigest)
		}

		if err := os.WriteFile(dupManifest, []byte(large70001), 0o600); err != nil {
			t.Fatal(err)
		}
		proj70001 := verifyStage("70001B")
		if proj70001.SkillDigest == projMissing.SkillDigest ||
			proj70001.SkillDigest == proj200.SkillDigest ||
			proj70001.SkillDigest == proj70000.SkillDigest {
			t.Fatalf("70001B digest collided with prior states: %q", proj70001.SkillDigest)
		}

		if err := os.WriteFile(dupManifest, []byte(smallBody), 0o600); err != nil {
			t.Fatal(err)
		}
		proj200Again := verifyStage("200B_recovered")
		if proj200Again.SkillDigest != proj200.SkillDigest {
			t.Fatalf("recovered 200B digest = %q, want %q", proj200Again.SkillDigest, proj200.SkillDigest)
		}
	}

	// Custom non-HOME shared home isolates top-down canonicalDirByIdentity + BFS
	// independently of HOME/.codex/skills native visibility (P1-1).
	t.Run("leading_00_alias_to_Collection_dup_custom_shared_home", func(t *testing.T) {
		t.Parallel()
		runLeadingAliasCase(t, true)
	})

	t.Run("leading_00_alias_to_Collection_dup_home_codex", func(t *testing.T) {
		t.Parallel()
		runLeadingAliasCase(t, false)
	})

	// P1-2: When cwd == HOME and there are NO aliases at all, Codex CLI still
	// discovers ~/.codex/skills/... as scope=repo, so oversized unprojected
	// manifests under ~/.codex/skills MUST be suppressed in config.toml and
	// tracked in SkillDigest.
	t.Run("home_codex_oversized_unprojected_suppressed_with_no_aliases_when_cwd_is_home", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		codexSkills := filepath.Join(shared, "skills")

		for i := 1; i <= 256; i++ {
			name := fmt.Sprintf("skill-%03d", i)
			writeSyntheticCodexSkill(t, filepath.Join(codexSkills, name), name, "Codex skill")
		}
		dupDir := filepath.Join(codexSkills, "collection", "dup")
		if err := os.MkdirAll(dupDir, 0o700); err != nil {
			t.Fatal(err)
		}
		cfg := "[[skills.config]]\nname = \"codex:dup\"\nenabled = false\n"
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		dupManifest := filepath.Join(dupDir, "SKILL.md")
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		projMissing, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(missing) failed: %v", err)
		}

		largeHeader := "---\nname: dup\ndescription: Oversized home codex skill\n---\n"
		large70000 := largeHeader + strings.Repeat("b", 70000-len(largeHeader)-1) + "\n"
		if err := os.WriteFile(dupManifest, []byte(large70000), 0o600); err != nil {
			t.Fatal(err)
		}
		proj70000, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(70000B) failed: %v", err)
		}
		if proj70000.SkillDigest == projMissing.SkillDigest {
			t.Fatalf("SkillDigest ignored oversized ~/.codex/skills/collection/dup: %q", proj70000.SkillDigest)
		}
		rules := decodeProjectedSkillConfigs(t, target)
		if !hasDisabledPathRule(rules, dupManifest) {
			t.Fatalf("missing exact path disable rule for ~/.codex/skills/collection/dup: %+v", rules)
		}
		// queryRealCodexSkillsIfConfigured runs codex with cmd.Dir = user (cwd == HOME).
		if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
			enabled := 0
			sawDup := false
			for _, s := range cliSkills {
				if s.Name == "dup" {
					sawDup = true
					if s.Enabled {
						t.Fatalf("real Codex CLI (cwd == HOME) leaked ~/.codex/skills/collection/dup as enabled: %+v", s)
					}
				}
				if s.Enabled {
					enabled++
				}
			}
			if !sawDup || enabled != 256 {
				t.Fatalf("real Codex CLI (cwd == HOME) sawDup=%v enabled=%d, want true/256", sawDup, enabled)
			}
		}
	})
}

func TestCodexProjectionConfigTomlUnreadableAndMalformedReturnSanitizedError(t *testing.T) {
	t.Parallel()

	assertNoPathLeak := func(t *testing.T, label, home, text string) {
		t.Helper()
		if strings.Contains(text, home) || strings.Contains(text, filepath.Base(home)) {
			t.Fatalf("%s leaked host path %q: %s", label, home, text)
		}
	}

	t.Run("chmod_000_config_toml_returns_ErrCodexConfigUnreadable_without_path", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX chmod 000 does not block owner reads on Windows")
		}
		if os.Geteuid() == 0 {
			t.Skip("root bypasses POSIX 000 file permissions")
		}

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		cfgPath := filepath.Join(shared, "config.toml")
		if err := os.WriteFile(cfgPath, []byte("model = \"gpt-5\"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(cfgPath, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(cfgPath, 0o600) })

		logs := &captureLogHandler{}
		_, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(logs))
		if !errors.Is(err, ErrCodexConfigUnreadable) {
			t.Fatalf("PrepareCodexHome(chmod 000 config.toml) err = %v, want ErrCodexConfigUnreadable", err)
		}
		assertNoPathLeak(t, "PrepareCodexHome error", user, err.Error())
		for _, w := range logs.warnings() {
			assertNoPathLeak(t, "warning attr", user, fmt.Sprint(w.Attrs["error"]))
		}
	})

	t.Run("malformed_config_toml_returns_ErrCodexConfigUnreadable_without_path", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("[[skills.config]\nbroken = ["), 0o600); err != nil {
			t.Fatal(err)
		}

		logs := &captureLogHandler{}
		_, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(logs))
		if !errors.Is(err, ErrCodexConfigUnreadable) {
			t.Fatalf("PrepareCodexHome(malformed config.toml) err = %v, want ErrCodexConfigUnreadable", err)
		}
		assertNoPathLeak(t, "PrepareCodexHome error", user, err.Error())
		for _, w := range logs.warnings() {
			assertNoPathLeak(t, "warning attr", user, fmt.Sprint(w.Attrs["error"]))
		}
	})

	// P2-2: 4 MiB+1 malformed TOML and 32 MiB+1 valid TOML must both classify
	// as ErrCodexConfigLimitExceeded (before TOML parsing), leak no paths, and
	// clean pre-existing managed links 1 -> 0 after validating projectionState.
	t.Run("oversized_4MiB_malformed_and_32MiB_valid_config_toml_classify_limit_and_clean_links", func(t *testing.T) {
		t.Parallel()

		cases := []struct {
			name    string
			payload func() []byte
		}{
			{
				name: "4MiB_plus_1_malformed_toml",
				payload: func() []byte {
					prefix := []byte("[[skills.config]\nbroken = [")
					buf := make([]byte, maxCodexConfigBytes+1)
					copy(buf, prefix)
					for i := len(prefix); i < len(buf); i++ {
						buf[i] = 'a'
					}
					return buf
				},
			},
			{
				name: "32MiB_plus_1_valid_toml",
				payload: func() []byte {
					const size = 32*1024*1024 + 1
					buf := make([]byte, size)
					buf[0] = '#'
					buf[1] = ' '
					for i := 2; i < size-1; i++ {
						buf[i] = 'a'
					}
					buf[size-1] = '\n'
					return buf
				},
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, ".codex")
				target := filepath.Join(user, "context")
				writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "solo"), "solo", "Solo skill")
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("initial PrepareCodexHome failed: %v", err)
				}
				if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 {
					t.Fatalf("initial links = %d, want 1", sum.LinkCount)
				}

				if err := os.WriteFile(filepath.Join(shared, "config.toml"), tc.payload(), 0o600); err != nil {
					t.Fatal(err)
				}
				logs := &captureLogHandler{}
				_, err := PrepareCodexHome(target, opts, slog.New(logs))
				if !errors.Is(err, ErrCodexConfigLimitExceeded) {
					t.Fatalf("PrepareCodexHome(%s) err = %v, want ErrCodexConfigLimitExceeded", tc.name, err)
				}
				assertNoPathLeak(t, tc.name+" error", user, err.Error())
				for _, w := range logs.warnings() {
					assertNoPathLeak(t, tc.name+" warning", user, fmt.Sprint(w.Attrs["error"]))
				}
				if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
					t.Fatalf("%s left stale managed link behind: %+v", tc.name, sum.Links)
				}

				// Recovering config.toml restores the 1 projected link.
				if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(""), 0o600); err != nil {
					t.Fatal(err)
				}
				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("recovery PrepareCodexHome(%s) failed: %v", tc.name, err)
				}
				if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 {
					t.Fatalf("recovered links (%s) = %d, want 1", tc.name, sum.LinkCount)
				}
			})
		}

		// Corrupt projectionState must still be rejected BEFORE mutating links
		// even when config.toml exceeds the 4 MiB cap.
		t.Run("corrupt_projection_state_blocks_cleanup_on_oversized_config", func(t *testing.T) {
			t.Parallel()

			user := t.TempDir()
			shared := filepath.Join(user, ".codex")
			target := filepath.Join(user, "context")
			writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "solo"), "solo", "Solo skill")
			opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

			if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
				t.Fatalf("initial PrepareCodexHome failed: %v", err)
			}
			if err := os.WriteFile(filepath.Join(target, projectionState), []byte("{}"), 0o600); err != nil {
				t.Fatal(err)
			}
			oversized := "# " + strings.Repeat("a", maxCodexConfigBytes+1) + "\n"
			if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(oversized), 0o600); err != nil {
				t.Fatal(err)
			}
			_, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
			if err == nil || errors.Is(err, ErrCodexConfigLimitExceeded) {
				t.Fatalf("expected projectionState validation error before cleanup, got %v", err)
			}
			if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 {
				t.Fatalf("corrupt projectionState mutated pre-existing links: got %d, want 1", sum.LinkCount)
			}
		})

		// Round 8 P2-2: Config-error fail-closed cleanup must verify real
		// directory identity (non-creating Lstat + IsDir + os.SameFile) for
		// both home and skills so renaming skills -> skills-backup with a
		// relative symlink skills -> skills-backup never deletes backup links.
		t.Run("symlinked_skills_and_home_preserve_backup_links_on_oversized_config", func(t *testing.T) {
			t.Parallel()
			if runtime.GOOS == "windows" {
				t.Skip("POSIX relative symlink fixture")
			}

			t.Run("skills_symlink_to_skills_backup", func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, ".codex")
				target := filepath.Join(user, "context")
				writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "solo"), "solo", "Solo skill")
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("initial PrepareCodexHome failed: %v", err)
				}
				skillsDir := filepath.Join(target, "skills")
				backupDir := filepath.Join(target, "skills-backup")
				if err := os.Rename(skillsDir, backupDir); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink("skills-backup", skillsDir); err != nil {
					t.Fatal(err)
				}
				oversized := "# " + strings.Repeat("a", maxCodexConfigBytes+1) + "\n"
				if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(oversized), 0o600); err != nil {
					t.Fatal(err)
				}

				logs := &captureLogHandler{}
				_, err := PrepareCodexHome(target, opts, slog.New(logs))
				if !errors.Is(err, ErrCodexConfigLimitExceeded) {
					t.Fatalf("PrepareCodexHome(skills->skills-backup + oversized config) err = %v, want ErrCodexConfigLimitExceeded", err)
				}
				assertNoPathLeak(t, "skills symlink error", user, err.Error())
				if strings.Contains(err.Error(), "skills-backup") {
					t.Fatalf("skills symlink error leaked backup dir name: %v", err)
				}
				for _, w := range logs.warnings() {
					assertNoPathLeak(t, "skills symlink warning", user, fmt.Sprint(w.Attrs["error"]))
				}
				// Verify skills-backup still contains the 1 managed link intact (1 -> 1).
				entries, readErr := os.ReadDir(backupDir)
				if readErr != nil {
					t.Fatal(readErr)
				}
				managed := 0
				for _, entry := range entries {
					if isManagedCodexSkillLinkName(entry.Name()) {
						managed++
					}
				}
				if managed != 1 {
					t.Fatalf("skills-backup managed links = %d, want 1 (must not delete through symlink)", managed)
				}
			})

			t.Run("home_symlink_to_home_backup", func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, ".codex")
				target := filepath.Join(user, "context")
				backupHome := filepath.Join(user, "context-backup")
				writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "solo"), "solo", "Solo skill")
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("initial PrepareCodexHome failed: %v", err)
				}
				if err := os.Rename(target, backupHome); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink("context-backup", target); err != nil {
					t.Fatal(err)
				}
				oversized := "# " + strings.Repeat("a", maxCodexConfigBytes+1) + "\n"
				if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(oversized), 0o600); err != nil {
					t.Fatal(err)
				}

				logs := &captureLogHandler{}
				_, err := PrepareCodexHome(target, opts, slog.New(logs))
				if !errors.Is(err, ErrCodexConfigLimitExceeded) {
					t.Fatalf("PrepareCodexHome(home->context-backup + oversized config) err = %v, want ErrCodexConfigLimitExceeded", err)
				}
				assertNoPathLeak(t, "home symlink error", user, err.Error())
				if strings.Contains(err.Error(), "context-backup") {
					t.Fatalf("home symlink error leaked backup dir name: %v", err)
				}
				for _, w := range logs.warnings() {
					assertNoPathLeak(t, "home symlink warning", user, fmt.Sprint(w.Attrs["error"]))
				}
				if sum := inspectProjectedCodexSkills(t, backupHome); sum.LinkCount != 1 {
					t.Fatalf("context-backup managed links = %d, want 1 (must not delete through home symlink)", sum.LinkCount)
				}
			})
		})
	})
}

func TestCodexSkillCustomCodexHomeWithSeparateDefaultHomeCodexSkillsAndAncestorAliasCaseInvariance(t *testing.T) {
	t.Parallel()

	// Round 7 P1: Custom CODEX_HOME (256 skills + disabled codex:dup) alongside
	// a separate default ~/.codex/skills/collection/dup (cwd == HOME, no aliases).
	t.Run("custom_codex_home_suppresses_separate_default_home_codex_skills_across_five_states", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		customShared := filepath.Join(user, "custom-codex")
		customSkills := filepath.Join(customShared, "skills")
		defaultCodexSkills := filepath.Join(user, ".codex", "skills")
		target := filepath.Join(user, "context")

		for i := 1; i <= 256; i++ {
			name := fmt.Sprintf("skill-%03d", i)
			writeSyntheticCodexSkill(t, filepath.Join(customSkills, name), name, "Custom CODEX_HOME skill")
		}
		dupDir := filepath.Join(defaultCodexSkills, "collection", "dup")
		if err := os.MkdirAll(dupDir, 0o700); err != nil {
			t.Fatal(err)
		}
		cfg := "[[skills.config]]\nname = \"codex:dup\"\nenabled = false\n"
		if err := os.WriteFile(filepath.Join(customShared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		dupManifest := filepath.Join(dupDir, "SKILL.md")
		opts := CodexHomeOptions{SharedHome: customShared, UserHome: user}

		projMissing, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(missing) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 256 {
			t.Fatalf("missing links = %d, want 256", sum.LinkCount)
		}

		verifyStage := func(stage string) CodexProjection {
			t.Helper()
			// Separate default ~/.codex/skills must NEVER pollute custom CODEX_HOME's
			// discovered source catalog.
			discovered, discErr := DiscoverCodexSkills(customShared, user)
			if discErr != nil {
				t.Fatalf("stage %s DiscoverCodexSkills failed: %v", stage, discErr)
			}
			if len(discovered) != 256 {
				t.Fatalf("stage %s DiscoverCodexSkills returned %d entries, want strictly 256 from custom CODEX_HOME", stage, len(discovered))
			}
			for _, sk := range discovered {
				if sk.Name == "dup" || strings.HasPrefix(sk.Path, defaultCodexSkills) {
					t.Fatalf("stage %s separate ~/.codex/skills polluted custom CODEX_HOME catalog: %+v", stage, sk)
				}
			}

			proj, prepErr := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
			if prepErr != nil {
				t.Fatalf("PrepareCodexHome(%s) failed: %v", stage, prepErr)
			}
			if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 256 {
				t.Fatalf("stage %s links = %d, want 256", stage, sum.LinkCount)
			}
			rules := decodeProjectedSkillConfigs(t, target)
			if !hasDisabledPathRule(rules, dupManifest) {
				t.Fatalf("stage %s missing exact path disable rule for %s: %+v", stage, dupManifest, rules)
			}
			if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
				enabled := 0
				sawDup := false
				for _, s := range cliSkills {
					if s.Name == "dup" {
						sawDup = true
						if s.Enabled {
							t.Fatalf("stage %s: real Codex CLI (cwd == HOME) leaked separate ~/.codex/skills dup as enabled: %+v", stage, s)
						}
					}
					if s.Enabled {
						enabled++
					}
				}
				if !sawDup || enabled != 256 {
					t.Fatalf("stage %s: real Codex CLI sawDup=%v enabled=%d, want true/256", stage, sawDup, enabled)
				}
			}
			return proj
		}

		smallHeader := "---\nname: dup\ndescription: Separate default codex skill\n---\n"
		smallBody := smallHeader + strings.Repeat("a", 200-len(smallHeader)-1) + "\n"
		if len(smallBody) != 200 {
			t.Fatalf("smallBody len = %d, want 200", len(smallBody))
		}
		largeHeader := "---\nname: dup\ndescription: Oversized separate default codex skill\n---\n"
		large70000 := largeHeader + strings.Repeat("b", 70000-len(largeHeader)-1) + "\n"
		large70001 := large70000 + "c"

		if err := os.WriteFile(dupManifest, []byte(smallBody), 0o600); err != nil {
			t.Fatal(err)
		}
		proj200 := verifyStage("200B_initial")
		if proj200.SkillDigest == projMissing.SkillDigest {
			t.Fatalf("200B digest collided with missing: %q", proj200.SkillDigest)
		}

		if err := os.WriteFile(dupManifest, []byte(large70000), 0o600); err != nil {
			t.Fatal(err)
		}
		proj70000 := verifyStage("70000B")
		if proj70000.SkillDigest == projMissing.SkillDigest || proj70000.SkillDigest == proj200.SkillDigest {
			t.Fatalf("70000B digest collided with missing/200B: %q", proj70000.SkillDigest)
		}

		if err := os.WriteFile(dupManifest, []byte(large70001), 0o600); err != nil {
			t.Fatal(err)
		}
		proj70001 := verifyStage("70001B")
		if proj70001.SkillDigest == projMissing.SkillDigest ||
			proj70001.SkillDigest == proj200.SkillDigest ||
			proj70001.SkillDigest == proj70000.SkillDigest {
			t.Fatalf("70001B digest collided with prior states: %q", proj70001.SkillDigest)
		}

		if err := os.WriteFile(dupManifest, []byte(smallBody), 0o600); err != nil {
			t.Fatal(err)
		}
		proj200Again := verifyStage("200B_recovered")
		if proj200Again.SkillDigest != proj200.SkillDigest {
			t.Fatalf("recovered 200B digest = %q, want %q", proj200Again.SkillDigest, proj200.SkillDigest)
		}
	})

	// Round 7 P1 fail-closed check: separate ~/.codex/skills shares the 4096
	// scan budget and fails closed when unreadable.
	t.Run("separate_default_home_codex_skills_unreadable_fails_closed", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX chmod 000 does not block owner reads on Windows")
		}
		if os.Geteuid() == 0 {
			t.Skip("root bypasses POSIX 000 directory permissions")
		}

		user := t.TempDir()
		customShared := filepath.Join(user, "custom-codex")
		defaultCodexSkills := filepath.Join(user, ".codex", "skills")
		target := filepath.Join(user, "context")
		writeSyntheticCodexSkill(t, filepath.Join(customShared, "skills", "custom-a"), "custom-a", "Custom skill")
		if err := os.MkdirAll(defaultCodexSkills, 0o700); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: customShared, UserHome: user}

		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("initial PrepareCodexHome failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 {
			t.Fatalf("initial links = %d, want 1", sum.LinkCount)
		}
		if err := os.Chmod(defaultCodexSkills, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(defaultCodexSkills, 0o700) })

		_, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if !errors.Is(err, ErrSkillDirectoryUnreadable) {
			t.Fatalf("PrepareCodexHome(unreadable separate ~/.codex/skills) err = %v, want ErrSkillDirectoryUnreadable", err)
		}
		if strings.Contains(err.Error(), user) || strings.Contains(err.Error(), filepath.Base(user)) {
			t.Fatalf("unreadable separate ~/.codex/skills leaked host path %q: %v", user, err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("unreadable separate ~/.codex/skills left projected links behind: %+v", sum.Links)
		}
	})

	// Round 7 P2-1: Leading ancestor alias pointing to uppercase Collection vs
	// lowercase collection must preserve exact on-disk path spelling and
	// produce bit-for-bit identical SkillDigest and config.toml rules for both
	// valid and oversized descendant skills.
	t.Run("leading_ancestor_alias_case_toggle_preserves_on_disk_path_and_digest", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX relative symlink case-toggle fixture")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		codexSkills := filepath.Join(shared, "skills")
		target := filepath.Join(user, "context")

		parentDir := writeSyntheticCodexSkill(t, filepath.Join(codexSkills, "parent"), "parent", "Parent skill")
		collectionDir := filepath.Join(codexSkills, "collection")
		dupDir := filepath.Join(collectionDir, "dup")
		liveDir := writeSyntheticCodexSkill(t, filepath.Join(collectionDir, "live"), "live", "Live skill under collection")
		wantLiveDir, err := filepath.EvalSymlinks(liveDir)
		if err != nil {
			t.Fatal(err)
		}
		wantLiveDir = filepath.Clean(wantLiveDir)
		if err := os.MkdirAll(dupDir, 0o700); err != nil {
			t.Fatal(err)
		}
		colInfo, colErr := os.Stat(collectionDir)
		altInfo, altErr := os.Stat(filepath.Join(codexSkills, "Collection"))
		if colErr != nil || altErr != nil || !os.SameFile(colInfo, altInfo) {
			t.Skip("filesystem is case-sensitive (Collection != collection)")
		}

		aliasPath := filepath.Join(codexSkills, "00-alias")
		if err := os.Symlink("Collection", aliasPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join("..", "collection"), filepath.Join(parentDir, "collection")); err != nil {
			t.Fatal(err)
		}
		cfg := "[[skills.config]]\nname = \"codex:dup\"\nenabled = false\n"
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		dupManifest := filepath.Join(dupDir, "SKILL.md")
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		smallHeader := "---\nname: dup\ndescription: Small ancestor alias target\n---\n"
		smallBody := smallHeader + strings.Repeat("a", 200-len(smallHeader)-1) + "\n"
		largeHeader := "---\nname: dup\ndescription: Oversized ancestor alias target\n---\n"
		large70000 := largeHeader + strings.Repeat("b", 70000-len(largeHeader)-1) + "\n"

		for _, sample := range []struct {
			name string
			body string
		}{
			{name: "200B_valid", body: smallBody},
			{name: "70000B_oversized", body: large70000},
		} {
			if err := os.WriteFile(dupManifest, []byte(sample.body), 0o600); err != nil {
				t.Fatal(err)
			}

			// Run 1: 00-alias -> Collection (uppercase ancestor).
			_ = os.Remove(aliasPath)
			if err := os.Symlink("Collection", aliasPath); err != nil {
				t.Fatal(err)
			}
			projUpper, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
			if err != nil {
				t.Fatalf("%s PrepareCodexHome(Collection) failed: %v", sample.name, err)
			}
			rulesUpper := decodeProjectedSkillConfigs(t, target)
			linksUpper := inspectProjectedCodexSkills(t, target)
			// Exact on-disk lowercase path must be emitted (not Collection/dup).
			if !hasDisabledPathRule(rulesUpper, dupManifest) {
				t.Fatalf("%s (Collection) missing exact on-disk path rule %s: %+v", sample.name, dupManifest, rulesUpper)
			}
			for _, r := range rulesUpper {
				if strings.Contains(r.Path, string(filepath.Separator)+"Collection"+string(filepath.Separator)) {
					t.Fatalf("%s (Collection) leaked case-variant alias path into config.toml: %+v", sample.name, r)
				}
			}
			// Projected live skill symlink must point to exact on-disk collection/live.
			foundLive := false
			for _, link := range linksUpper.Links {
				if link.TargetDir == wantLiveDir {
					foundLive = true
				}
				if strings.Contains(link.TargetDir, string(filepath.Separator)+"Collection"+string(filepath.Separator)) {
					t.Fatalf("%s (Collection) projected link pointed through alias casing: %s", sample.name, link.TargetDir)
				}
			}
			if !foundLive {
				t.Fatalf("%s (Collection) did not project exact on-disk live dir %s: %+v", sample.name, wantLiveDir, linksUpper.Links)
			}

			// Run 2: 00-alias -> collection (lowercase ancestor).
			_ = os.Remove(aliasPath)
			if err := os.Symlink("collection", aliasPath); err != nil {
				t.Fatal(err)
			}
			projLower, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
			if err != nil {
				t.Fatalf("%s PrepareCodexHome(collection) failed: %v", sample.name, err)
			}
			if projUpper.SkillDigest != projLower.SkillDigest {
				t.Fatalf("%s toggling ancestor alias case changed SkillDigest: upper=%q lower=%q", sample.name, projUpper.SkillDigest, projLower.SkillDigest)
			}
		}
	})

	// Round 8 P2-1: When user config.toml fixes a path disable rule through a
	// symlink alias (skills/00-alias/dup/SKILL.md), toggling the alias between
	// Collection and collection must emit the exact same rule count (1) and
	// bit-for-bit identical SkillDigest for both 200 B and 70000 B manifests.
	t.Run("user_path_rule_through_alias_case_toggle_preserves_rule_count_and_digest", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX relative symlink case-toggle fixture")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		codexSkills := filepath.Join(shared, "skills")
		target := filepath.Join(user, "context")

		parentDir := writeSyntheticCodexSkill(t, filepath.Join(codexSkills, "parent"), "parent", "Parent skill")
		collectionDir := filepath.Join(codexSkills, "collection")
		dupDir := filepath.Join(collectionDir, "dup")
		if err := os.MkdirAll(dupDir, 0o700); err != nil {
			t.Fatal(err)
		}
		colInfo, colErr := os.Stat(collectionDir)
		altInfo, altErr := os.Stat(filepath.Join(codexSkills, "Collection"))
		if colErr != nil || altErr != nil || !os.SameFile(colInfo, altInfo) {
			t.Skip("filesystem is case-sensitive (Collection != collection)")
		}

		aliasPath := filepath.Join(codexSkills, "00-alias")
		if err := os.Symlink("Collection", aliasPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join("..", "collection"), filepath.Join(parentDir, "collection")); err != nil {
			t.Fatal(err)
		}
		cfg := "[[skills.config]]\npath = \"skills/00-alias/dup/SKILL.md\"\nenabled = false\n"
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		dupManifest := filepath.Join(dupDir, "SKILL.md")
		wantDupManifest, err := filepath.EvalSymlinks(dupDir)
		if err != nil {
			t.Fatal(err)
		}
		wantDupManifest = filepath.Join(filepath.Clean(wantDupManifest), "SKILL.md")
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		smallHeader := "---\nname: dup\ndescription: Small path-rule alias target\n---\n"
		smallBody := smallHeader + strings.Repeat("a", 200-len(smallHeader)-1) + "\n"
		largeHeader := "---\nname: dup\ndescription: Oversized path-rule alias target\n---\n"
		large70000 := largeHeader + strings.Repeat("b", 70000-len(largeHeader)-1) + "\n"

		for _, sample := range []struct {
			name string
			body string
		}{
			{name: "200B_valid", body: smallBody},
			{name: "70000B_oversized", body: large70000},
		} {
			if err := os.WriteFile(dupManifest, []byte(sample.body), 0o600); err != nil {
				t.Fatal(err)
			}

			_ = os.Remove(aliasPath)
			if err := os.Symlink("Collection", aliasPath); err != nil {
				t.Fatal(err)
			}
			projUpper, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
			if err != nil {
				t.Fatalf("%s PrepareCodexHome(Collection) failed: %v", sample.name, err)
			}
			rulesUpper := decodeProjectedSkillConfigs(t, target)

			_ = os.Remove(aliasPath)
			if err := os.Symlink("collection", aliasPath); err != nil {
				t.Fatal(err)
			}
			projLower, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
			if err != nil {
				t.Fatalf("%s PrepareCodexHome(collection) failed: %v", sample.name, err)
			}
			rulesLower := decodeProjectedSkillConfigs(t, target)

			if len(rulesUpper) != 1 || len(rulesLower) != 1 {
				t.Fatalf("%s rule count drifted across alias case toggle: upper=%+v lower=%+v", sample.name, rulesUpper, rulesLower)
			}
			if rulesUpper[0].Path != wantDupManifest || rulesLower[0].Path != wantDupManifest {
				t.Fatalf("%s rule paths did not unify to exact on-disk path %q: upper=%+v lower=%+v", sample.name, wantDupManifest, rulesUpper, rulesLower)
			}
			if projUpper.SkillDigest != projLower.SkillDigest {
				t.Fatalf("%s SkillDigest drifted across alias case toggle: upper=%q lower=%q", sample.name, projUpper.SkillDigest, projLower.SkillDigest)
			}
		}
	})
}

// Round 8 P1: On case-insensitive filesystems, non-exact manifest filenames
// (skill.md, SKILL.MD) are ignored by real Codex CLI and must NEVER consume the
// 256-skill catalog cap or displace real SKILL.md entries (including at scan
// roots and depth-8 boundaries).
func TestCodexSkillExactCaseManifestFilenamePreventsCaseVariantDisplacement(t *testing.T) {
	t.Parallel()

	runDisplacementMatrix := func(t *testing.T, useAgentsRoot bool) {
		t.Helper()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		skillsRoot := filepath.Join(shared, "skills")
		if useAgentsRoot {
			skillsRoot = filepath.Join(user, ".agents", "skills")
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(skillsRoot, 0o700); err != nil {
			t.Fatal(err)
		}

		for i := 1; i <= 256; i++ {
			name := fmt.Sprintf("valid-%03d", i)
			writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, name), name, "Valid exact-case skill")
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		writeCaseVariant := func(dir, filename, name string) {
			t.Helper()
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			content := fmt.Sprintf("---\nname: %s\ndescription: Wrong-case manifest\n---\nBody\n", name)
			if err := os.WriteFile(filepath.Join(dir, filename), []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
		}

		verifyAll256Valid := func(stage string) CodexProjection {
			t.Helper()
			discovered, err := DiscoverCodexSkills(shared, user)
			if err != nil {
				t.Fatalf("stage %s DiscoverCodexSkills failed: %v", stage, err)
			}
			if len(discovered) != 256 {
				t.Fatalf("stage %s DiscoverCodexSkills len = %d, want 256", stage, len(discovered))
			}
			for _, sk := range discovered {
				if !strings.HasPrefix(sk.Name, "valid-") {
					t.Fatalf("stage %s wrong-case manifest entered catalog: %+v", stage, sk)
				}
			}
			proj, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
			if err != nil {
				t.Fatalf("stage %s PrepareCodexHome failed: %v", stage, err)
			}
			sum := inspectProjectedCodexSkills(t, target)
			if sum.LinkCount != 256 {
				t.Fatalf("stage %s projected LinkCount = %d, want 256", stage, sum.LinkCount)
			}
			for _, link := range sum.Links {
				if !strings.HasPrefix(link.SkillName, "valid-") {
					t.Fatalf("stage %s projected wrong-case link: %+v", stage, link)
				}
			}
			if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
				enabled := 0
				for _, s := range cliSkills {
					if s.Enabled {
						enabled++
						if !strings.HasPrefix(s.Name, "valid-") {
							t.Fatalf("stage %s real Codex CLI enabled unexpected non-valid skill: %+v", stage, s)
						}
					}
				}
				if enabled != 256 {
					t.Fatalf("stage %s real Codex CLI enabled = %d, want 256", stage, enabled)
				}
			}
			return proj
		}

		// Stage 0: clean 256 valid-* skills.
		projBaseline := verifyAll256Valid("0_variants")

		// Stage 1: 1 leading aaa-001/skill.md + 1 bbb-001/SKILL.MD.
		writeCaseVariant(filepath.Join(skillsRoot, "aaa-001"), "skill.md", "aaa-001")
		writeCaseVariant(filepath.Join(skillsRoot, "bbb-001"), "SKILL.MD", "bbb-001")
		verifyAll256Valid("1_variant")

		// Stage 256: 256 leading aaa-*/skill.md + 10 bbb-*/SKILL.MD.
		for i := 2; i <= 256; i++ {
			name := fmt.Sprintf("aaa-%03d", i)
			writeCaseVariant(filepath.Join(skillsRoot, name), "skill.md", name)
		}
		for i := 2; i <= 10; i++ {
			name := fmt.Sprintf("bbb-%03d", i)
			writeCaseVariant(filepath.Join(skillsRoot, name), "SKILL.MD", name)
		}
		verifyAll256Valid("256_variants")

		// Stage 0 recovered: remove all wrong-case directories.
		for i := 1; i <= 256; i++ {
			if err := os.RemoveAll(filepath.Join(skillsRoot, fmt.Sprintf("aaa-%03d", i))); err != nil {
				t.Fatal(err)
			}
		}
		for i := 1; i <= 10; i++ {
			if err := os.RemoveAll(filepath.Join(skillsRoot, fmt.Sprintf("bbb-%03d", i))); err != nil {
				t.Fatal(err)
			}
		}
		projRecovered := verifyAll256Valid("0_recovered")
		if projRecovered.SkillDigest != projBaseline.SkillDigest {
			t.Fatalf("recovered SkillDigest = %q, want baseline %q", projRecovered.SkillDigest, projBaseline.SkillDigest)
		}
	}

	t.Run("custom_codex_source_exact_SKILL_md_ignores_case_variants_across_0_1_256_0", func(t *testing.T) {
		t.Parallel()
		runDisplacementMatrix(t, false)
	})

	t.Run("agents_native_source_exact_SKILL_md_ignores_case_variants_across_0_1_256_0", func(t *testing.T) {
		t.Parallel()
		runDisplacementMatrix(t, true)
	})

	t.Run("root_and_depth_6_boundary_filter_lowercase_skill_md", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		codexSkills := filepath.Join(shared, "skills")
		parentDir := writeSyntheticCodexSkill(t, filepath.Join(codexSkills, "parent"), "parent", "Parent skill")

		// Wrong-case skill.md directly inside scan root.
		if err := os.WriteFile(filepath.Join(codexSkills, "skill.md"), []byte("---\nname: root-lower\ndescription: Lowercase root\n---\nBody\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		// Wrong-case skill.md at exact depth-6 boundary (d1..d5 under parent).
		deepDir := parentDir
		for i := 1; i < maxCodexSkillWalkDepth; i++ {
			deepDir = filepath.Join(deepDir, fmt.Sprintf("d%d", i))
		}
		if err := os.MkdirAll(deepDir, 0o700); err != nil {
			t.Fatal(err)
		}
		deepLower := filepath.Join(deepDir, "skill.md")
		if err := os.WriteFile(deepLower, []byte("---\nname: deep-lower\ndescription: Lowercase depth 6\n---\nBody\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
		discovered, err := DiscoverCodexSkills(shared, user)
		if err != nil {
			t.Fatalf("DiscoverCodexSkills failed: %v", err)
		}
		if len(discovered) != 1 || discovered[0].Name != "parent" {
			t.Fatalf("DiscoverCodexSkills = %+v, want only [parent]", discovered)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 {
			t.Fatalf("projected links = %d, want 1 (lowercase root & depth-6 skill.md ignored)", sum.LinkCount)
		}

		// Replace depth-6 lowercase skill.md with exact-case SKILL.md -> now discovered!
		if err := os.Remove(deepLower); err != nil {
			t.Fatal(err)
		}
		writeSyntheticCodexSkill(t, deepDir, "deep-exact", "Exact-case depth 6 skill")
		discovered, err = DiscoverCodexSkills(shared, user)
		if err != nil {
			t.Fatalf("DiscoverCodexSkills(exact depth 6) failed: %v", err)
		}
		if len(discovered) != 2 {
			t.Fatalf("DiscoverCodexSkills(exact depth 8) len = %d, want 2: %+v", len(discovered), discovered)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(exact depth 8) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 2 {
			t.Fatalf("projected links(exact depth 8) = %d, want 2", sum.LinkCount)
		}
	})
}

func TestCodexSkillLinkCreationPermissionErrorStripsHostPathsAndPreservesErrPermission(t *testing.T) {
	t.Parallel()

	if runtime.GOOS == "windows" {
		t.Skip("POSIX chmod 0500 does not block directory writes on Windows")
	}
	if os.Geteuid() == 0 {
		t.Skip("root bypasses POSIX 0500 directory permissions")
	}

	user := t.TempDir()
	shared := filepath.Join(user, ".codex")
	target := filepath.Join(user, "context")
	agentsRoot := filepath.Join(user, ".agents", "skills")

	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "skill-a"), "skill-a", "Skill A")
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
	if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
		t.Fatalf("initial PrepareCodexHome failed: %v", err)
	}

	// Lock target/skills to 0500 and add skill-b so symlinkat fails with EACCES.
	skillsDir := filepath.Join(target, "skills")
	if err := os.Chmod(skillsDir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(skillsDir, 0o700) })
	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "skill-b"), "skill-b", "Skill B")

	logs := &captureLogHandler{}
	_, err := PrepareCodexHome(target, opts, slog.New(logs))
	if err == nil {
		t.Fatal("PrepareCodexHome succeeded despite read-only target/skills directory")
	}
	if !errors.Is(err, os.ErrPermission) {
		t.Fatalf("PrepareCodexHome error %v does not satisfy errors.Is(err, os.ErrPermission)", err)
	}
	assertNoLeak := func(label, text string) {
		t.Helper()
		for _, sensitive := range []string{user, shared, target, filepath.Base(user)} {
			if strings.Contains(text, sensitive) {
				t.Fatalf("%s leaked host path fragment %q: %s", label, sensitive, text)
			}
		}
	}
	assertNoLeak("PrepareCodexHome error", err.Error())
	warns := logs.warnings()
	if len(warns) == 0 {
		t.Fatal("expected warning log on link creation failure")
	}
	for _, w := range warns {
		assertNoLeak("warning message", w.Message)
		assertNoLeak("warning error attr", fmt.Sprint(w.Attrs["error"]))
	}
}

func TestParseCodexSkillFrontmatterStrictAlignment(t *testing.T) {
	t.Parallel()

	validCases := []struct {
		name        string
		raw         []byte
		fallbackDir string
		wantName    string
		wantDesc    string
	}{
		{
			name:        "basic_lf",
			raw:         []byte("---\nname: basic\ndescription: Basic skill\n---\nBody\n"),
			fallbackDir: "basic",
			wantName:    "basic",
			wantDesc:    "Basic skill",
		},
		{
			name:        "inline_triple_dashes_in_description",
			raw:         []byte("---\nname: inline-dash\ndescription: \"Split text at --- markers\"\n---\nBody\n"),
			fallbackDir: "inline-dash",
			wantName:    "inline-dash",
			wantDesc:    "Split text at --- markers",
		},
		{
			name:        "crlf_and_eof_close",
			raw:         []byte("---\r\nname: crlf-eof\r\ndescription: CRLF skill\r\n---"),
			fallbackDir: "crlf-eof",
			wantName:    "crlf-eof",
			wantDesc:    "CRLF skill",
		},
		{
			name:        "whitespace_around_standalone_fences",
			raw:         []byte("  ---  \nname: spaced\ndescription: Spaced fence\n\t---\t\nBody\n"),
			fallbackDir: "spaced",
			wantName:    "spaced",
			wantDesc:    "Spaced fence",
		},
		{
			name:        "metadata_valid_mapping_with_short_desc_and_extra",
			raw:         []byte("---\nname: meta-ok\ndescription: Meta mapping\nmetadata:\n  short-description: Short\n  version: 2\n  nested:\n    k: v\n---\n"),
			fallbackDir: "meta-ok",
			wantName:    "meta-ok",
			wantDesc:    "Meta mapping",
		},
		{
			name:        "metadata_blank_plain_value",
			raw:         []byte("---\nname: meta-blank\ndescription: Blank metadata\nmetadata:\n---\n"),
			fallbackDir: "meta-blank",
			wantName:    "meta-blank",
			wantDesc:    "Blank metadata",
		},
		{
			name:        "metadata_empty_mapping",
			raw:         []byte("---\nname: meta-empty\ndescription: Empty metadata\nmetadata: {}\n---\n"),
			fallbackDir: "meta-empty",
			wantName:    "meta-empty",
			wantDesc:    "Empty metadata",
		},
		{
			name:        "missing_name_falls_back_to_dir",
			raw:         []byte("---\ndescription: Fallback name\n---\n"),
			fallbackDir: "fallback-dir",
			wantName:    "fallback-dir",
			wantDesc:    "Fallback name",
		},
		{
			name:        "whitespace_collapsed_to_64_runes",
			raw:         []byte("---\nname: \"a          b" + strings.Repeat("c", 61) + "\"\ndescription: ok\n---\n"),
			fallbackDir: "collapsed",
			wantName:    "a b" + strings.Repeat("c", 61),
			wantDesc:    "ok",
		},
		{
			name:        "yaml_anchor_and_alias",
			raw:         []byte("---\nname: &n anchored\ndescription: *n\n---\n"),
			fallbackDir: "anchored",
			wantName:    "anchored",
			wantDesc:    "anchored",
		},
		{
			name:        "description_over_1024_runes_accepted_and_capped",
			raw:         []byte("---\nname: long-desc\ndescription: " + strings.Repeat("d", 2048) + "\n---\n"),
			fallbackDir: "long-desc",
			wantName:    "long-desc",
			wantDesc:    strings.Repeat("d", 1024),
		},
		{
			name:        "unquoted_description_with_inline_colon",
			raw:         []byte("---\nname: colon-desc\ndescription: Use this skill for: a, b or c\n---\n"),
			fallbackDir: "colon-desc",
			wantName:    "colon-desc",
			wantDesc:    "Use this skill for: a, b or c",
		},
		{
			name:        "unquoted_description_with_leading_at",
			raw:         []byte("---\nname: at-desc\ndescription: @agent example\n---\n"),
			fallbackDir: "at-desc",
			wantName:    "at-desc",
			wantDesc:    "@agent example",
		},
		{
			name:        "unquoted_description_with_backtick_and_brackets",
			raw:         []byte("---\nname: bt-desc\ndescription: `code` and [tag]: ok\n---\n"),
			fallbackDir: "bt-desc",
			wantName:    "bt-desc",
			wantDesc:    "`code` and [tag]: ok",
		},
		{
			name:        "unquoted_description_with_colon_and_comment",
			raw:         []byte("---\nname: colon-comment\ndescription: Use for: C# and F# # trailing comment\n---\n"),
			fallbackDir: "colon-comment",
			wantName:    "colon-comment",
			wantDesc:    "Use for: C# and F#",
		},
		{
			name:        "unquoted_description_with_colon_and_backslash",
			raw:         []byte("---\nname: colon-bs\ndescription: Use for: C:\\path\\\n---\n"),
			fallbackDir: "colon-bs",
			wantName:    "colon-bs",
			wantDesc:    `Use for: C:\path\`,
		},
		{
			name:        "duplicate_unknown_extension_keys_allowed_like_codex_cli",
			raw:         []byte("---\nname: dup-ext\ndescription: ok\nlicense: MIT\nlicense: Apache-2.0\nmetadata:\n  version: \"1\"\n  version: \"2\"\n---\n"),
			fallbackDir: "dup-ext",
			wantName:    "dup-ext",
			wantDesc:    "ok",
		},
		{
			name:        "scalar_unknown_keys_allowed_like_codex_cli",
			raw:         []byte("---\nname: scalar-keys\ndescription: ok\n123: numeric\ntrue: boolean\nnull: unit\nmetadata:\n  456: numeric\n---\n"),
			fallbackDir: "scalar-keys",
			wantName:    "scalar-keys",
			wantDesc:    "ok",
		},
		{
			name:        "custom_tag_on_known_name_key_matches_field",
			raw:         []byte("---\n!custom name: blocked\ndescription: ok\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "blocked",
			wantDesc:    "ok",
		},
		{
			name:        "explicit_null_tag_double_quoted_scalar_keeps_string",
			raw:         []byte("---\nname: !!null \"blocked\"\ndescription: !!null \"kept\"\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "blocked",
			wantDesc:    "kept",
		},
		{
			name:        "explicit_null_tag_single_quoted_and_block_scalars_keep_string",
			raw:         []byte("---\nname: !!null 'blocked'\ndescription: !!null |\n  block kept\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "blocked",
			wantDesc:    "block kept",
		},
		{
			name:        "explicit_null_tag_plain_tilde_falls_back_to_dir",
			raw:         []byte("---\nname: !!null ~\ndescription: ok\nmetadata:\n  short-description: !!null null\n---\n"),
			fallbackDir: "fallback-null",
			wantName:    "fallback-null",
			wantDesc:    "ok",
		},
		{
			name:        "explicit_str_tag_null_word_stays_string",
			raw:         []byte("---\nname: !!str null\ndescription: !!str null\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "null",
			wantDesc:    "null",
		},
		{
			name:        "metadata_explicit_null_tag_blank_or_empty_map_accepted",
			raw:         []byte("---\nname: meta-null-blank\ndescription: ok\nmetadata: !!null\n---\n"),
			fallbackDir: "meta-null-blank",
			wantName:    "meta-null-blank",
			wantDesc:    "ok",
		},
		{
			name:        "unquoted_at_with_apostrophe_strips_inline_comment",
			raw:         []byte("---\nname: @agent's tool # version\ndescription: Build @dotnet C# tools # note\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "@agent's tool",
			wantDesc:    "Build @dotnet C# tools",
		},
		{
			name:        "flow_map_with_inline_colon_retried_as_scalar",
			raw:         []byte("---\nname: {k: v}\ndescription: {a: b} # note\nmetadata:\n  short-description: [x: y]\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "{k: v}",
			wantDesc:    "{a: b}",
		},
		{
			name:        "flow_seq_with_inline_colon_retried_as_scalar",
			raw:         []byte("---\nname: flow-seq\ndescription: [a: b]\n---\n"),
			fallbackDir: "flow-seq",
			wantName:    "flow-seq",
			wantDesc:    "[a: b]",
		},
		{
			name:        "non_specific_bang_tag_forces_literal_null_and_tilde",
			raw:         []byte("---\nname: ! null\ndescription: ! ~\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "null",
			wantDesc:    "~",
		},
		{
			name:        "non_specific_bang_tag_through_anchor_and_alias",
			raw:         []byte("---\n\u952e: &a ! null\nname: *a\ndescription: ! &b ~\nmetadata:\n  short-description: *b\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "null",
			wantDesc:    "~",
		},
		{
			name:        "non_specific_bang_tag_multiline_null",
			raw:         []byte("---\nname: !\n  null\ndescription: ok\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "null",
			wantDesc:    "ok",
		},
		{
			name:        "block_scalar_body_with_colon_at_and_hash_skipped_during_retry",
			raw:         []byte("---\nname: |-\n  # heading: @agent\n  tool: @agent\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "# heading: @agent tool: @agent",
			wantDesc:    "{a: b}",
		},
		{
			name:        "folded_block_scalar_with_blank_line_skipped_during_retry",
			raw:         []byte("---\nname: >-\n  first: @a\n\n  second: @b\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "first: @a second: @b",
			wantDesc:    "{a: b}",
		},
		{
			name:        "quoted_and_tagged_keys_rewrite_only_value_during_retry",
			raw:         []byte("---\n\"name\": !!null \"team: tool\"\n!custom \"description\": {a: b}\nmetadata:\n  'short-description': [a: b]\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "!!null \"team: tool\"",
			wantDesc:    "{a: b}",
		},
		{
			name:        "metadata_empty_plain_scalar_with_custom_and_str_tags",
			raw:         []byte("---\nname: meta-custom-blank\ndescription: ok\nmetadata: !custom # comment\n---\n"),
			fallbackDir: "meta-custom-blank",
			wantName:    "meta-custom-blank",
			wantDesc:    "ok",
		},
		{
			name:        "metadata_empty_plain_scalar_with_str_tag",
			raw:         []byte("---\nname: meta-str-blank\ndescription: ok\nmetadata: !!str\n---\n"),
			fallbackDir: "meta-str-blank",
			wantName:    "meta-str-blank",
			wantDesc:    "ok",
		},
		{
			name:        "non_specific_bang_tag_after_two_comment_lines",
			raw:         []byte("---\nref: &a\n  # one\n  # two\n  ! null\nname: *a\ndescription: ok\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "null",
			wantDesc:    "ok",
		},
		{
			name:        "non_specific_bang_tag_after_six_comment_and_blank_lines",
			raw:         []byte("---\nref: &a\n  # 1\n\n  # 2\n  # 3\n\n  # 4\n  # 5\n  # 6\n  ! null\nref2: &b\n  # 1\n\n  # 2\n  # 3\n  # 4\n  # 5\n  # 6\n  ! ~\nname: *a\ndescription: *b\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "null",
			wantDesc:    "~",
		},
		{
			name:        "non_specific_bang_tag_multiline_with_comments_before_and_after_bang",
			raw:         []byte("---\nref: &a\n  # one\n  # two\n  !\n  # three\n  null\nname: *a\ndescription: ok\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "null",
			wantDesc:    "ok",
		},
		{
			name:        "flow_seq_anchor_comma_does_not_bleed_into_following_bang_null",
			raw:         []byte("---\nitems: [&a, ! null]\nname: *a\ndescription: ok\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "other-dir",
			wantDesc:    "ok",
		},
		{
			name:        "tagged_literal_block_scalar_rewritten_with_single_quotes_and_comment_kept",
			raw:         []byte("---\nname: !!str |-\n  tool: @agent's # keep\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "tool: '@agent''s' # keep",
			wantDesc:    "{a: b}",
		},
		{
			name:        "anchored_folded_block_scalar_rewritten_with_single_quotes",
			raw:         []byte("---\nname: &a >-\n  tool: @agent\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "tool: '@agent'",
			wantDesc:    "{a: b}",
		},
		{
			name:        "direct_block_scalar_preserves_inline_comment_verbatim_during_retry",
			raw:         []byte("---\nname: |-\n  hello: @world # keep\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "hello: @world # keep",
			wantDesc:    "{a: b}",
		},
		{
			name:        "colon_in_key_tag_preserved_verbatim_during_retry",
			raw:         []byte("---\n!foo:bar name: !!null \"team: tool\"\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "team: tool",
			wantDesc:    "{a: b}",
		},
		{
			name:        "multiline_double_quoted_scalar_with_retry_single_quotes_middle_line",
			raw:         []byte("---\nname: \"foo\n  tool: @agent\n  bar\"\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "foo tool: '@agent' bar",
			wantDesc:    "{a: b}",
		},
		{
			name:        "multiline_single_quoted_scalar_without_retry_stays_valid",
			raw:         []byte("---\nname: 'foo\n  tool: @agent\n  bar'\ndescription: ok\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "foo tool: @agent bar",
			wantDesc:    "ok",
		},
		{
			name:        "argument_hint_colon_and_tags_with_at_repaired",
			raw:         []byte("---\nname: next-supa\ndescription: ok\nargument-hint: <duration: e.g. 7d>\ntags: [next,@supabase/ssr]\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "next-supa",
			wantDesc:    "ok",
		},
		{
			name:        "flow_value_with_trailing_tokens_or_undefined_alias_repaired",
			raw:         []byte("---\nname: [a] [b]\ndescription: [*undef]\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "[a] [b]",
			wantDesc:    "[*undef]",
		},
		{
			name:        "non_specific_bang_tag_with_bare_cr_line_breaks",
			raw:         []byte("---\nref: &a\r  # one\r  # two\r  ! null\nref2: &b\r\r  # one\r  ! ~\nname: *a\ndescription: *b\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "null",
			wantDesc:    "~",
		},
		{
			name:        "non_specific_bang_tag_with_nel_ls_ps_line_breaks",
			raw:         []byte("---\nfoo: bar\u0085ref: &a\u2028  # one\u2029  # two\u0085  ! null\nname: *a\ndescription: ok\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "null",
			wantDesc:    "ok",
		},
		{
			name:        "tagged_literal_block_duplicate_flow_map_rewritten_with_single_quotes",
			raw:         []byte("---\nname: !!str |-\n  tool: {foo, foo}\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "tool: '{foo, foo}'",
			wantDesc:    "{a: b}",
		},
		{
			name:        "anchored_folded_block_invalid_int_tag_rewritten_with_single_quotes",
			raw:         []byte("---\nname: &a >-\n  tool: [!!int hi]\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "tool: '[!!int hi]'",
			wantDesc:    "{a: b}",
		},
		{
			name:        "tagged_literal_block_valid_int_tag_preserved_unquoted",
			raw:         []byte("---\nname: !!str |-\n  tool: [!!int 42]\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "tool: [!!int 42]",
			wantDesc:    "{a: b}",
		},
		{
			name:        "multiline_double_quoted_duplicate_flow_map_single_quoted",
			raw:         []byte("---\nname: \"foo\n  tool: {foo, foo}\n  bar\"\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "foo tool: '{foo, foo}' bar",
			wantDesc:    "{a: b}",
		},
		{
			name:        "flow_duplicate_keys_and_invalid_explicit_tags_repaired_as_scalars",
			raw:         []byte("---\nname: {null, ~}\ndescription: [!!bool maybe]\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "{null, ~}",
			wantDesc:    "[!!bool maybe]",
		},
		{
			name:        "flow_nested_map_order_dup_and_invalid_float_tag_repaired",
			raw:         []byte("---\nname: {{a, b}, {b, a}}\ndescription: [!!float nope]\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "{{a, b}, {b, a}}",
			wantDesc:    "[!!float nope]",
		},
		{
			name:        "flow_alias_dup_and_invalid_null_tag_repaired",
			raw:         []byte("---\nname: {&k a, *k}\ndescription: [!!null invalid]\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "{&k a, *k}",
			wantDesc:    "[!!null invalid]",
		},
		{
			name:        "flow_self_alias_cycle_and_hex_int_dup_repaired",
			raw:         []byte("---\nname: {16, 0x10}\ndescription: [&a [*a]]\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "{16, 0x10}",
			wantDesc:    "[&a [*a]]",
		},
		{
			name:        "r15_std_container_tags_binary_bang_and_int_overflow_repaired",
			raw:         []byte("---\nname: !!str |-\n  tool: {!!seq [], []}\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "tool: '{!!seq [], []}'",
			wantDesc:    "{a: b}",
		},
		{
			name:        "r15_std_map_tag_dup_repaired",
			raw:         []byte("---\nname: !!str |-\n  tool: {!!map {}, {}}\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "tool: '{!!map {}, {}}'",
			wantDesc:    "{a: b}",
		},
		{
			name:        "r15_binary_scalar_tag_equals_string_repaired",
			raw:         []byte("---\nname: !!str |-\n  tool: {!!binary 1, '1'}\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "tool: '{!!binary 1, ''1''}'",
			wantDesc:    "{a: b}",
		},
		{
			name:        "r15_bare_bang_null_equals_tilde_in_flow_repaired",
			raw:         []byte("---\nname: !!str |-\n  tool: {! null, ! ~}\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "tool: '{! null, ! ~}'",
			wantDesc:    "{a: b}",
		},
		{
			name:        "r15_u128_overflow_int_and_f64_fallback_dup_repaired",
			raw:         []byte("---\nname: {100000000000000000000, 1e20}\ndescription: {1000000000000000000000000000000000000000, 1e39}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "{100000000000000000000, 1e20}",
			wantDesc:    "{1000000000000000000000000000000000000000, 1e39}",
		},
		{
			name:        "r15_float_underflow_equals_zero_repaired",
			raw:         []byte("---\nname: {1e-400, 0.0}\ndescription: {!<custom:uri> 1, \"1\"}\n---\n"),
			fallbackDir: "other-dir",
			wantName:    "{1e-400, 0.0}",
			wantDesc:    "{!<custom:uri> 1, \"1\"}",
		},
	}

	for _, tc := range validCases {
		t.Run("valid/"+tc.name, func(t *testing.T) {
			t.Parallel()
			meta, _, ok := parseCodexSkillFrontmatter(tc.raw, tc.fallbackDir)
			if !ok {
				t.Fatalf("parseCodexSkillFrontmatter(%s) rejected valid manifest", tc.name)
			}
			if meta.Name != tc.wantName || meta.Description != tc.wantDesc {
				t.Fatalf("parseCodexSkillFrontmatter(%s) = (%q, %q), want (%q, %q)", tc.name, meta.Name, meta.Description, tc.wantName, tc.wantDesc)
			}
		})
	}

	invalidCases := []struct {
		name        string
		raw         []byte
		fallbackDir string
	}{
		{
			name:        "invalid_utf8_in_body",
			raw:         []byte("---\nname: bad-utf8\ndescription: Valid fm\n---\nBody \xff\xfe\n"),
			fallbackDir: "bad-utf8",
		},
		{
			name:        "invalid_utf8_in_frontmatter",
			raw:         []byte("---\nname: bad-utf8-fm\ndescription: Bad \xff\xfe\n---\nBody\n"),
			fallbackDir: "bad-utf8-fm",
		},
		{
			name:        "utf8_bom_before_fence",
			raw:         []byte("\xef\xbb\xbf---\nname: bom\ndescription: BOM\n---\nBody\n"),
			fallbackDir: "bom",
		},
		{
			name:        "leading_blank_line",
			raw:         []byte("\n---\nname: leading-blank\ndescription: Leading blank\n---\nBody\n"),
			fallbackDir: "leading-blank",
		},
		{
			name:        "closing_fence_dash_end",
			raw:         []byte("---\nname: bad-close\ndescription: Bad close\n---end\nBody\n"),
			fallbackDir: "bad-close",
		},
		{
			name:        "closing_fence_four_dashes",
			raw:         []byte("---\nname: four-dashes\ndescription: Four dashes\n----\nBody\n"),
			fallbackDir: "four-dashes",
		},
		{
			name:        "empty_frontmatter",
			raw:         []byte("---\n---\nBody\n"),
			fallbackDir: "empty-fm",
		},
		{
			name:        "metadata_scalar_old_format",
			raw:         []byte("---\nname: meta-scalar\ndescription: Scalar metadata\nmetadata: old-format\n---\nBody\n"),
			fallbackDir: "meta-scalar",
		},
		{
			name:        "metadata_list",
			raw:         []byte("---\nname: meta-list\ndescription: List metadata\nmetadata:\n  - a\n  - b\n---\nBody\n"),
			fallbackDir: "meta-list",
		},
		{
			name:        "metadata_explicit_null",
			raw:         []byte("---\nname: meta-null\ndescription: Null metadata\nmetadata: null\n---\nBody\n"),
			fallbackDir: "meta-null",
		},
		{
			name:        "metadata_explicit_tilde",
			raw:         []byte("---\nname: meta-tilde\ndescription: Tilde metadata\nmetadata: ~\n---\nBody\n"),
			fallbackDir: "meta-tilde",
		},
		{
			name:        "metadata_quoted_empty_string",
			raw:         []byte("---\nname: meta-empty-str\ndescription: Empty string metadata\nmetadata: \"\"\n---\nBody\n"),
			fallbackDir: "meta-empty-str",
		},
		{
			name:        "metadata_short_description_sequence",
			raw:         []byte("---\nname: meta-short-seq\ndescription: Bad short-desc\nmetadata:\n  short-description: [a, b]\n---\nBody\n"),
			fallbackDir: "meta-short-seq",
		},
		{
			name:        "metadata_duplicate_short_description",
			raw:         []byte("---\nname: meta-dup-short\ndescription: Dup short-desc\nmetadata:\n  short-description: a\n  short-description: b\n---\nBody\n"),
			fallbackDir: "meta-dup-short",
		},
		{
			name:        "duplicate_name_key",
			raw:         []byte("---\nname: a\nname: b\ndescription: Dup name\n---\n"),
			fallbackDir: "dup-name",
		},
		{
			name:        "duplicate_description_key",
			raw:         []byte("---\nname: dup-desc\ndescription: a\ndescription: b\n---\n"),
			fallbackDir: "dup-desc",
		},
		{
			name:        "duplicate_metadata_key",
			raw:         []byte("---\nname: dup-meta\ndescription: ok\nmetadata: {}\nmetadata: {}\n---\n"),
			fallbackDir: "dup-meta",
		},
		{
			name:        "multi_document_yaml",
			raw:         []byte("---\nname: multi\ndescription: ok\n...\nextra: 1\n---\n"),
			fallbackDir: "multi",
		},
		{
			name:        "name_sequence",
			raw:         []byte("---\nname: [a, b]\ndescription: ok\n---\n"),
			fallbackDir: "name-seq",
		},
		{
			name:        "description_mapping",
			raw:         []byte("---\nname: desc-map\ndescription:\n  a: b\n---\n"),
			fallbackDir: "desc-map",
		},
		{
			name:        "missing_description",
			raw:         []byte("---\nname: no-desc\n---\n"),
			fallbackDir: "no-desc",
		},
		{
			name:        "name_exceeds_64_runes",
			raw:         []byte("---\nname: " + strings.Repeat("a", 65) + "\ndescription: ok\n---\n"),
			fallbackDir: "long-name",
		},
		{
			name:        "fallback_dir_exceeds_64_runes",
			raw:         []byte("---\ndescription: ok\n---\n"),
			fallbackDir: strings.Repeat("z", 65),
		},
		{
			name:        "control_char_in_frontmatter",
			raw:         []byte("---\nname: ctrl\ndescription: ok\x07bell\n---\n"),
			fallbackDir: "ctrl",
		},
		{
			name:        "root_sequence_compound_key",
			raw:         []byte("---\nname: root-seq-key\ndescription: ok\n[one, two]: legacy\n---\n"),
			fallbackDir: "root-seq-key",
		},
		{
			name:        "root_mapping_compound_key",
			raw:         []byte("---\nname: root-map-key\ndescription: ok\n{a: b}: legacy\n---\n"),
			fallbackDir: "root-map-key",
		},
		{
			name:        "root_alias_sequence_compound_key",
			raw:         []byte("---\nname: root-alias-key\ndescription: ok\nref: &seq [one, two]\n*seq: legacy\n---\n"),
			fallbackDir: "root-alias-key",
		},
		{
			name:        "metadata_sequence_compound_key",
			raw:         []byte("---\nname: meta-seq-key\ndescription: ok\nmetadata:\n  [one, two]: legacy\n---\n"),
			fallbackDir: "meta-seq-key",
		},
		{
			name:        "metadata_mapping_compound_key",
			raw:         []byte("---\nname: meta-map-key\ndescription: ok\nmetadata:\n  {a: b}: legacy\n---\n"),
			fallbackDir: "meta-map-key",
		},
		{
			name:        "unquoted_colon_with_bad_metadata_still_rejected",
			raw:         []byte("---\nname: colon-bad-meta\ndescription: Use for: a, b\nmetadata: old-format\n---\n"),
			fallbackDir: "colon-bad-meta",
		},
		{
			name:        "unquoted_at_with_bad_metadata_still_rejected",
			raw:         []byte("---\nname: at-bad-meta\ndescription: @agent example\nmetadata: old-format\n---\n"),
			fallbackDir: "at-bad-meta",
		},
		{
			name:        "unquoted_colon_does_not_mask_sequence_name",
			raw:         []byte("---\nname: [a, b]\ndescription: Use for: a, b\n---\n"),
			fallbackDir: "seq-name-colon",
		},
		{
			name:        "unquoted_colon_with_compound_key_still_rejected",
			raw:         []byte("---\nname: colon-compound\ndescription: Use for: a\n[one, two]: legacy\n---\n"),
			fallbackDir: "colon-compound",
		},
		{
			name:        "unquoted_colon_with_control_char_still_rejected",
			raw:         []byte("---\nname: colon-ctrl\ndescription: Use for: a\x07b\n---\n"),
			fallbackDir: "colon-ctrl",
		},
		{
			name:        "unquoted_percent_rejected_like_codex_cli",
			raw:         []byte("---\nname: percent\ndescription: %percent example\n---\n"),
			fallbackDir: "percent",
		},
		{
			name:        "unquoted_star_rejected_like_codex_cli",
			raw:         []byte("---\nname: star\ndescription: *star example\n---\n"),
			fallbackDir: "star",
		},
		{
			name:        "unclosed_double_quote_not_requoted",
			raw:         []byte("---\nname: unclosed\ndescription: \"broken: unclosed\n---\n"),
			fallbackDir: "unclosed",
		},
		{
			name:        "custom_tag_duplicate_description_key_rejected",
			raw:         []byte("---\nname: dup-tag-desc\ndescription: first\n!custom description: Extra\n---\n"),
			fallbackDir: "dup-tag-desc",
		},
		{
			name:        "custom_tag_duplicate_short_description_key_rejected",
			raw:         []byte("---\nname: dup-tag-short\ndescription: ok\nmetadata:\n  short-description: A\n  !custom short-description: B\n---\n"),
			fallbackDir: "dup-tag-short",
		},
		{
			name:        "custom_tag_metadata_scalar_rejected",
			raw:         []byte("---\nname: custom-tag-meta\ndescription: ok\n!custom metadata: old-format\n---\n"),
			fallbackDir: "custom-tag-meta",
		},
		{
			name:        "name_explicit_null_tag_invalid_plain_scalar_rejected",
			raw:         []byte("---\nname: !!null invalid\ndescription: ok\n---\n"),
			fallbackDir: "null-invalid",
		},
		{
			name:        "name_explicit_null_tag_blank_rejected",
			raw:         []byte("---\nname: !!null\ndescription: ok\n---\n"),
			fallbackDir: "null-blank",
		},
		{
			name:        "description_explicit_null_tag_invalid_rejected",
			raw:         []byte("---\nname: desc-null-invalid\ndescription: !!null invalid\n---\n"),
			fallbackDir: "desc-null-invalid",
		},
		{
			name:        "short_description_explicit_null_tag_invalid_rejected",
			raw:         []byte("---\nname: short-null-invalid\ndescription: ok\nmetadata:\n  short-description: !!null invalid\n---\n"),
			fallbackDir: "short-null-invalid",
		},
		{
			name:        "metadata_explicit_null_tag_quoted_empty_rejected",
			raw:         []byte("---\nname: meta-null-qempty\ndescription: ok\nmetadata: !!null \"\"\n---\n"),
			fallbackDir: "meta-null-qempty",
		},
		{
			name:        "description_flow_seq_without_colon_still_rejected",
			raw:         []byte("---\nname: flow-seq-no-colon\ndescription: [one, two]\n---\n"),
			fallbackDir: "flow-seq-no-colon",
		},
		{
			name:        "description_empty_flow_map_and_seq_still_rejected",
			raw:         []byte("---\nname: empty-flow\ndescription: {}\n---\n"),
			fallbackDir: "empty-flow",
		},
		{
			name:        "description_flow_map_with_bad_metadata_still_rejected",
			raw:         []byte("---\nname: flow-bad-meta\ndescription: {a: b}\nmetadata: old-format\n---\n"),
			fallbackDir: "flow-bad-meta",
		},
		{
			name:        "description_flow_map_with_flow_metadata_still_rejected",
			raw:         []byte("---\nname: flow-flow-meta\ndescription: {a: b}\nmetadata: {short-description: ok}\n---\n"),
			fallbackDir: "flow-flow-meta",
		},
		{
			name:        "description_flow_map_with_compound_key_still_rejected",
			raw:         []byte("---\nname: flow-compound\ndescription: {a: b}\n[one, two]: legacy\n---\n"),
			fallbackDir: "flow-compound",
		},
		{
			name:        "description_flow_map_with_duplicate_description_still_rejected",
			raw:         []byte("---\nname: flow-dup-desc\ndescription: {a: b}\ndescription: ok\n---\n"),
			fallbackDir: "flow-dup-desc",
		},
		{
			name:        "description_non_specific_bang_blank_rejected",
			raw:         []byte("---\nname: desc-bang-blank\ndescription: !\n---\n"),
			fallbackDir: "desc-bang-blank",
		},
		{
			name:        "metadata_non_specific_bang_null_rejected",
			raw:         []byte("---\nname: meta-bang-null\ndescription: ok\nmetadata: ! null\n---\n"),
			fallbackDir: "meta-bang-null",
		},
		{
			name:        "metadata_empty_block_scalar_rejected",
			raw:         []byte("---\nname: meta-empty-block\ndescription: ok\nmetadata: |-\n---\n"),
			fallbackDir: "meta-empty-block",
		},
		{
			name:        "metadata_str_tag_quoted_empty_rejected",
			raw:         []byte("---\nname: meta-str-qempty\ndescription: ok\nmetadata: !!str \"\"\n---\n"),
			fallbackDir: "meta-str-qempty",
		},
		{
			name:        "multiline_single_quoted_scalar_with_retry_rejected",
			raw:         []byte("---\nname: 'foo\n  tool: @agent\n  bar'\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
		},
		{
			name:        "colon_in_description_key_tag_not_rewritten_rejected",
			raw:         []byte("---\nname: ok\n!a:b description: {a: b}\n---\n"),
			fallbackDir: "other-dir",
		},
		{
			name:        "comment_pipe_before_indented_mapping_sets_block_state_rejected",
			raw:         []byte("---\n# note: |\n  name: ok\n  description: {a: b}\n---\n"),
			fallbackDir: "other-dir",
		},
		{
			name:        "multiline_single_quoted_duplicate_flow_map_rejected",
			raw:         []byte("---\nname: 'foo\n  tool: {foo, foo}\n  bar'\ndescription: {a: b}\n---\n"),
			fallbackDir: "other-dir",
		},
		{
			name:        "flow_valid_explicit_int_tag_not_rewritten_rejected",
			raw:         []byte("---\nname: ok\ndescription: [!!int 42]\n---\n"),
			fallbackDir: "other-dir",
		},
		{
			name:        "flow_valid_explicit_bool_tag_not_rewritten_rejected",
			raw:         []byte("---\nname: ok\ndescription: [!!bool true]\n---\n"),
			fallbackDir: "other-dir",
		},
		{
			name:        "flow_valid_explicit_float_tag_not_rewritten_rejected",
			raw:         []byte("---\nname: ok\ndescription: [!!float 1.5]\n---\n"),
			fallbackDir: "other-dir",
		},
		{
			name:        "flow_valid_unique_map_int_and_str_not_rewritten_rejected",
			raw:         []byte("---\nname: ok\ndescription: {1, \"1\"}\n---\n"),
			fallbackDir: "other-dir",
		},
		{
			name:        "r15_local_container_tag_distinct_from_plain_not_rewritten_rejected",
			raw:         []byte("---\nname: ok\ndescription: {!custom [], []}\n---\n"),
			fallbackDir: "other-dir",
		},
		{
			name:        "r15_binary_tag_distinct_from_int_not_rewritten_rejected",
			raw:         []byte("---\nname: ok\ndescription: {!!binary 1, 1}\n---\n"),
			fallbackDir: "other-dir",
		},
		{
			name:        "r15_bare_bang_null_distinct_from_quoted_null_not_rewritten_rejected",
			raw:         []byte("---\nname: ok\ndescription: {! null, \"null\"}\n---\n"),
			fallbackDir: "other-dir",
		},
		{
			name:        "r15_leading_zero_large_int_stays_string_distinct_from_float_rejected",
			raw:         []byte("---\nname: ok\ndescription: {01000000000000000000000, 1e21}\n---\n"),
			fallbackDir: "other-dir",
		},
		{
			name:        "r15_over_f64_decimal_stays_string_distinct_from_inf_rejected",
			raw:         []byte("---\nname: ok\ndescription: {1" + strings.Repeat("0", 400) + ", .inf}\n---\n"),
			fallbackDir: "other-dir",
		},
		{
			name:        "r15_over_u128_decimal_finite_float_valid_seq_not_rewritten_rejected",
			raw:         []byte("---\nname: ok\ndescription: [1000000000000000000000000000000000000000]\n---\n"),
			fallbackDir: "other-dir",
		},
	}

	for _, tc := range invalidCases {
		t.Run("invalid/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if meta, _, ok := parseCodexSkillFrontmatter(tc.raw, tc.fallbackDir); ok {
				t.Fatalf("parseCodexSkillFrontmatter(%s) accepted invalid manifest as %+v", tc.name, meta)
			}
		})
	}

	// Verify shared line-based delimiter extraction also fixes Claude/Harness
	// inline "---" parsing and rejects "---end" closing lines.
	t.Run("claude_parseSkillFrontmatter_inline_dashes_and_bad_close", func(t *testing.T) {
		t.Parallel()
		meta, ok := parseSkillFrontmatter([]byte("---\nname: claude-dash\ndescription: \"Split text at --- markers\"\n---\nBody\n"))
		if !ok || meta.Name != "claude-dash" || meta.Description != "Split text at --- markers" {
			t.Fatalf("parseSkillFrontmatter(inline ---) = (%+v, %v), want valid claude-dash", meta, ok)
		}
		if _, badOK := parseSkillFrontmatter([]byte("---\nname: claude-bad\ndescription: Bad close\n---end\nBody\n")); badOK {
			t.Fatal("parseSkillFrontmatter accepted ---end closing fence")
		}
	})
}

// Round 9 P1 + P2: Strict Codex SKILL.md validation (UTF-8, standalone "---"
// fences, and metadata mapping structure) prevents invalid manifests from
// displacing 256 valid-* skills in either custom CODEX_HOME or .agents, and
// preserves valid skills containing inline "---" markers in frontmatter values.
func TestCodexSkillStrictFrontmatterPreventsInvalidDisplacementAndAllowsInlineDashes(t *testing.T) {
	t.Parallel()

	invalidKinds := []struct {
		name    string
		content func(skillName string, idx int) []byte
	}{
		{
			name: "metadata_non_mapping",
			content: func(skillName string, idx int) []byte {
				switch idx % 3 {
				case 1:
					return []byte(fmt.Sprintf("---\nname: %s\ndescription: Bad list metadata\nmetadata:\n  - old\n---\nBody\n", skillName))
				case 2:
					return []byte(fmt.Sprintf("---\nname: %s\ndescription: Bad null metadata\nmetadata: null\n---\nBody\n", skillName))
				default:
					return []byte(fmt.Sprintf("---\nname: %s\ndescription: Bad scalar metadata\nmetadata: old-format\n---\nBody\n", skillName))
				}
			},
		},
		{
			name: "closing_fence_dash_end",
			content: func(skillName string, _ int) []byte {
				return []byte(fmt.Sprintf("---\nname: %s\ndescription: Bad closing fence\n---end\nBody\n", skillName))
			},
		},
		{
			name: "invalid_utf8_body",
			content: func(skillName string, _ int) []byte {
				return append([]byte(fmt.Sprintf("---\nname: %s\ndescription: Invalid UTF-8 body\n---\nBody ", skillName)), 0xff, 0xfe, '\n')
			},
		},
	}

	sources := []struct {
		name          string
		useAgentsRoot bool
	}{
		{name: "custom_codex_source", useAgentsRoot: false},
		{name: "agents_native_source", useAgentsRoot: true},
	}

	for _, kind := range invalidKinds {
		for _, src := range sources {
			t.Run("P1/"+kind.name+"/"+src.name, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(skillsRoot, 0o700); err != nil {
					t.Fatal(err)
				}

				for i := 1; i <= 256; i++ {
					name := fmt.Sprintf("valid-%03d", i)
					writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, name), name, "Valid skill")
				}
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

				writeInvalid := func(idx int) {
					t.Helper()
					name := fmt.Sprintf("aaa-%03d", idx)
					dir := filepath.Join(skillsRoot, name)
					if err := os.MkdirAll(dir, 0o700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), kind.content(name, idx), 0o600); err != nil {
						t.Fatal(err)
					}
				}

				verifyAll256Valid := func(stage string) CodexProjection {
					t.Helper()
					discovered, err := DiscoverCodexSkills(shared, user)
					if err != nil {
						t.Fatalf("stage %s DiscoverCodexSkills failed: %v", stage, err)
					}
					if len(discovered) != 256 {
						t.Fatalf("stage %s DiscoverCodexSkills len = %d, want 256", stage, len(discovered))
					}
					for _, sk := range discovered {
						if !strings.HasPrefix(sk.Name, "valid-") {
							t.Fatalf("stage %s invalid manifest entered catalog: %+v", stage, sk)
						}
					}
					proj, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
					if err != nil {
						t.Fatalf("stage %s PrepareCodexHome failed: %v", stage, err)
					}
					sum := inspectProjectedCodexSkills(t, target)
					if sum.LinkCount != 256 {
						t.Fatalf("stage %s projected LinkCount = %d, want 256", stage, sum.LinkCount)
					}
					for _, link := range sum.Links {
						if !strings.HasPrefix(link.SkillName, "valid-") {
							t.Fatalf("stage %s projected invalid link: %+v", stage, link)
						}
					}
					// No valid-* skill may ever be written as disabled in config.toml.
					rules := decodeProjectedSkillConfigs(t, target)
					for _, r := range rules {
						if strings.Contains(r.Path, "valid-") || strings.Contains(r.Name, "valid-") {
							t.Fatalf("stage %s valid skill was displaced into disable rules: %+v", stage, r)
						}
					}
					if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
						enabledNames := make(map[string]bool, 256)
						for _, s := range cliSkills {
							if s.Enabled {
								if !strings.HasPrefix(s.Name, "valid-") {
									t.Fatalf("stage %s real Codex CLI enabled unexpected skill: %+v", stage, s)
								}
								enabledNames[s.Name] = true
							}
						}
						if len(enabledNames) != 256 {
							t.Fatalf("stage %s real Codex CLI enabled = %d, want 256", stage, len(enabledNames))
						}
					}
					return proj
				}

				// Stage 0: 256 valid-* baseline.
				projBaseline := verifyAll256Valid("0_invalid")

				// Stage 1: add 1 leading invalid aaa-001/SKILL.md.
				writeInvalid(1)
				verifyAll256Valid("1_invalid")

				// Stage 256: add 256 leading invalid aaa-*/SKILL.md.
				for i := 2; i <= 256; i++ {
					writeInvalid(i)
				}
				verifyAll256Valid("256_invalid")

				// Stage 0 recovered: remove all invalid aaa-* directories.
				for i := 1; i <= 256; i++ {
					if err := os.RemoveAll(filepath.Join(skillsRoot, fmt.Sprintf("aaa-%03d", i))); err != nil {
						t.Fatal(err)
					}
				}
				projRecovered := verifyAll256Valid("0_recovered")
				if projRecovered.SkillDigest != projBaseline.SkillDigest {
					t.Fatalf("recovered SkillDigest = %q, want baseline %q", projRecovered.SkillDigest, projBaseline.SkillDigest)
				}
			})
		}
	}

	// P2: Inline "---" inside a frontmatter value (`description: "Split text at --- markers"`)
	// must stay valid and enabled in both single-skill and full-256 catalogs across
	// custom CODEX_HOME and .agents sources (and in Claude skill discovery).
	const inlineDashDesc = "Split text at --- markers"
	inlineDashManifest := []byte("---\nname: inline-dash\ndescription: \"Split text at --- markers\"\n---\nBody text.\n")

	for _, src := range sources {
		for _, totalCount := range []int{1, 256} {
			t.Run(fmt.Sprintf("P2/inline_dashes/%s/total_%d", src.name, totalCount), func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				inlineDir := filepath.Join(skillsRoot, "inline-dash")
				if err := os.MkdirAll(inlineDir, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(inlineDir, "SKILL.md"), inlineDashManifest, 0o600); err != nil {
					t.Fatal(err)
				}
				for i := 1; i < totalCount; i++ {
					name := fmt.Sprintf("valid-%03d", i)
					writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, name), name, "Valid companion skill")
				}

				discovered, err := DiscoverCodexSkills(shared, user)
				if err != nil {
					t.Fatalf("DiscoverCodexSkills failed: %v", err)
				}
				if len(discovered) != totalCount {
					t.Fatalf("DiscoverCodexSkills len = %d, want %d", len(discovered), totalCount)
				}
				foundInline := false
				for _, sk := range discovered {
					if sk.Name == "inline-dash" {
						foundInline = true
						if sk.Description != inlineDashDesc || !sk.Enabled {
							t.Fatalf("inline-dash discovered metadata = %+v, want description %q enabled=true", sk, inlineDashDesc)
						}
					}
				}
				if !foundInline {
					t.Fatalf("DiscoverCodexSkills missed inline-dash skill")
				}

				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("PrepareCodexHome failed: %v", err)
				}
				sum := inspectProjectedCodexSkills(t, target)
				if sum.LinkCount != totalCount {
					t.Fatalf("projected LinkCount = %d, want %d", sum.LinkCount, totalCount)
				}
				if rules := decodeProjectedSkillConfigs(t, target); len(rules) != 0 {
					t.Fatalf("inline-dash skill unexpectedly generated disable rules: %+v", rules)
				}
				if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
					enabled := 0
					inlineEnabled := false
					for _, s := range cliSkills {
						if s.Enabled {
							enabled++
							if s.Name == "inline-dash" {
								inlineEnabled = true
							}
						}
					}
					if !inlineEnabled || enabled != totalCount {
						t.Fatalf("real Codex CLI inlineEnabled=%v enabled=%d, want true/%d", inlineEnabled, enabled, totalCount)
					}
				}
			})
		}
	}

	t.Run("P2/claude_discover_allows_inline_dashes", func(t *testing.T) {
		t.Parallel()
		claudeHome := t.TempDir()
		skillDir := filepath.Join(claudeHome, "skills", "inline-dash")
		if err := os.MkdirAll(skillDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), inlineDashManifest, 0o600); err != nil {
			t.Fatal(err)
		}
		skills, err := DiscoverClaudeSkills(claudeHome)
		if err != nil {
			t.Fatalf("DiscoverClaudeSkills failed: %v", err)
		}
		if len(skills) != 1 || skills[0].Name != "inline-dash" || skills[0].Description != inlineDashDesc {
			t.Fatalf("DiscoverClaudeSkills(inline ---) = %+v, want single inline-dash skill", skills)
		}
	})
}

// Round 10 P1-1, P1-2, P2-1, P2-2: End-to-end and real Codex CLI 0.179.0
// regression tests for compound-key rejection, post-normalization rule
// evaluation for omitted-name directory case aliases, unquoted scalar syntax
// retry, and duplicate-key alignment.
func TestCodexSkillRound10CompoundKeysFallbackNameAndUnquotedScalars(t *testing.T) {
	t.Parallel()

	sources := []struct {
		name          string
		useAgentsRoot bool
	}{
		{name: "custom_codex_source", useAgentsRoot: false},
		{name: "agents_native_source", useAgentsRoot: true},
	}

	// P1-1: Root and metadata compound keys ([one, two]: legacy, {a: b}: c)
	// must be rejected before the 256 cap in both custom CODEX_HOME and .agents
	// across 0 -> 1 -> 256 -> 0 leading aaa-* entries.
	compoundKinds := []struct {
		name    string
		content func(skillName string, idx int) []byte
	}{
		{
			name: "root_compound_keys",
			content: func(skillName string, idx int) []byte {
				if idx%2 == 0 {
					return []byte(fmt.Sprintf("---\nname: %s\ndescription: Root map key\n{a: b}: legacy\n---\nBody\n", skillName))
				}
				return []byte(fmt.Sprintf("---\nname: %s\ndescription: Root seq key\n[one, two]: legacy\n---\nBody\n", skillName))
			},
		},
		{
			name: "metadata_compound_keys",
			content: func(skillName string, idx int) []byte {
				if idx%2 == 0 {
					return []byte(fmt.Sprintf("---\nname: %s\ndescription: Meta map key\nmetadata:\n  {a: b}: legacy\n---\nBody\n", skillName))
				}
				return []byte(fmt.Sprintf("---\nname: %s\ndescription: Meta seq key\nmetadata:\n  [one, two]: legacy\n---\nBody\n", skillName))
			},
		},
	}

	for _, kind := range compoundKinds {
		for _, src := range sources {
			t.Run("P1_1/"+kind.name+"/"+src.name, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(skillsRoot, 0o700); err != nil {
					t.Fatal(err)
				}

				for i := 1; i <= 256; i++ {
					name := fmt.Sprintf("valid-%03d", i)
					writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, name), name, "Valid skill")
				}
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

				writeCompound := func(idx int) {
					t.Helper()
					name := fmt.Sprintf("aaa-%03d", idx)
					dir := filepath.Join(skillsRoot, name)
					if err := os.MkdirAll(dir, 0o700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), kind.content(name, idx), 0o600); err != nil {
						t.Fatal(err)
					}
				}

				verifyAll256Valid := func(stage string) CodexProjection {
					t.Helper()
					discovered, err := DiscoverCodexSkills(shared, user)
					if err != nil {
						t.Fatalf("stage %s DiscoverCodexSkills failed: %v", stage, err)
					}
					if len(discovered) != 256 {
						t.Fatalf("stage %s DiscoverCodexSkills len = %d, want 256", stage, len(discovered))
					}
					for _, sk := range discovered {
						if !strings.HasPrefix(sk.Name, "valid-") {
							t.Fatalf("stage %s compound-key manifest entered catalog: %+v", stage, sk)
						}
					}
					proj, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
					if err != nil {
						t.Fatalf("stage %s PrepareCodexHome failed: %v", stage, err)
					}
					sum := inspectProjectedCodexSkills(t, target)
					if sum.LinkCount != 256 {
						t.Fatalf("stage %s projected LinkCount = %d, want 256", stage, sum.LinkCount)
					}
					rules := decodeProjectedSkillConfigs(t, target)
					for _, r := range rules {
						if strings.Contains(r.Path, "valid-") || strings.Contains(r.Name, "valid-") {
							t.Fatalf("stage %s valid skill was displaced into disable rules: %+v", stage, r)
						}
					}
					if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
						enabledNames := make(map[string]bool, 256)
						for _, s := range cliSkills {
							if s.Enabled {
								if !strings.HasPrefix(s.Name, "valid-") {
									t.Fatalf("stage %s real Codex CLI enabled unexpected skill: %+v", stage, s)
								}
								enabledNames[s.Name] = true
							}
						}
						if len(enabledNames) != 256 {
							t.Fatalf("stage %s real Codex CLI enabled = %d, want 256", stage, len(enabledNames))
						}
					}
					return proj
				}

				projBaseline := verifyAll256Valid("0_compound")
				writeCompound(1)
				verifyAll256Valid("1_compound")
				for i := 2; i <= 256; i++ {
					writeCompound(i)
				}
				verifyAll256Valid("256_compound")
				for i := 1; i <= 256; i++ {
					if err := os.RemoveAll(filepath.Join(skillsRoot, fmt.Sprintf("aaa-%03d", i))); err != nil {
						t.Fatal(err)
					}
				}
				projRecovered := verifyAll256Valid("0_recovered")
				if projRecovered.SkillDigest != projBaseline.SkillDigest {
					t.Fatalf("recovered SkillDigest = %q, want baseline %q", projRecovered.SkillDigest, projBaseline.SkillDigest)
				}
			})
		}
	}

	// P1-2: Omitted-name skill DirCase/SKILL.md disabled by codex:DirCase or
	// user:DirCase must stay disabled across no-alias -> AAA->DirCase ->
	// AAA->dircase -> remove-alias on case-insensitive volumes because
	// resolveCodexSkillEnabled runs after exact on-disk name normalization.
	for _, src := range sources {
		t.Run("P1_2/omitted_name_dir_case_alias_disable/"+src.name, func(t *testing.T) {
			t.Parallel()
			if runtime.GOOS == "windows" {
				t.Skip("POSIX relative symlink case-alias fixture")
			}

			user := t.TempDir()
			shared := filepath.Join(user, "custom-codex")
			target := filepath.Join(user, "context")
			skillsRoot := filepath.Join(shared, "skills")
			ruleName := "codex:DirCase"
			if src.useAgentsRoot {
				skillsRoot = filepath.Join(user, ".agents", "skills")
				ruleName = "user:DirCase"
			}
			if err := os.MkdirAll(shared, 0o700); err != nil {
				t.Fatal(err)
			}
			dirCase := filepath.Join(skillsRoot, "DirCase")
			if err := os.MkdirAll(dirCase, 0o700); err != nil {
				t.Fatal(err)
			}
			infoUpper, errUpper := os.Stat(dirCase)
			infoLower, errLower := os.Stat(filepath.Join(skillsRoot, "dircase"))
			if errUpper != nil || errLower != nil || !os.SameFile(infoUpper, infoLower) {
				t.Skip("filesystem is case-sensitive (DirCase != dircase)")
			}
			if err := os.WriteFile(filepath.Join(dirCase, "SKILL.md"), []byte("---\ndescription: Omitted name DirCase skill\n---\nBody\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			cfg := fmt.Sprintf("[[skills.config]]\nname = %q\nenabled = false\n", ruleName)
			if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
				t.Fatal(err)
			}
			aliasPath := filepath.Join(skillsRoot, "AAA")
			opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

			verifyDisabled := func(stage string) {
				t.Helper()
				discovered, err := DiscoverCodexSkills(shared, user)
				if err != nil {
					t.Fatalf("stage %s DiscoverCodexSkills failed: %v", stage, err)
				}
				if len(discovered) != 1 || discovered[0].Name != "DirCase" || discovered[0].Enabled {
					t.Fatalf("stage %s DiscoverCodexSkills = %+v, want single disabled DirCase", stage, discovered)
				}
				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("stage %s PrepareCodexHome failed: %v", stage, err)
				}
				if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
					t.Fatalf("stage %s projected LinkCount = %d, want 0", stage, sum.LinkCount)
				}
				if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
					enabled := 0
					for _, s := range cliSkills {
						if s.Enabled {
							enabled++
						}
					}
					if enabled != 0 {
						t.Fatalf("stage %s real Codex CLI leaked DirCase as enabled: %+v", stage, cliSkills)
					}
				}
			}

			// State 1: no alias.
			verifyDisabled("no_alias")

			// State 2: AAA -> DirCase.
			if err := os.Symlink("DirCase", aliasPath); err != nil {
				t.Fatal(err)
			}
			verifyDisabled("alias_DirCase")

			// State 3: AAA -> dircase (case-variant symlink visited before DirCase).
			if err := os.Remove(aliasPath); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("dircase", aliasPath); err != nil {
				t.Fatal(err)
			}
			verifyDisabled("alias_dircase")

			// State 4: remove alias.
			if err := os.Remove(aliasPath); err != nil {
				t.Fatal(err)
			}
			verifyDisabled("alias_removed")
		})
	}

	// P2-1: Unquoted single-line description containing ": " or leading "@"
	// must stay enabled (1 -> 1 and 256 -> 256, 0 disable rules) across both
	// custom CODEX_HOME and .agents sources in real Codex CLI 0.179.0.
	unquotedCases := []struct {
		name      string
		skillName string
		wantDesc  string
		manifest  []byte
	}{
		{
			name:      "unquoted_inline_colon",
			skillName: "unquoted-colon",
			wantDesc:  "Use this skill for: a, b or c",
			manifest:  []byte("---\nname: unquoted-colon\ndescription: Use this skill for: a, b or c\n---\nBody\n"),
		},
		{
			name:      "unquoted_leading_at",
			skillName: "unquoted-at",
			wantDesc:  "@agent example",
			manifest:  []byte("---\nname: unquoted-at\ndescription: @agent example\n---\nBody\n"),
		},
	}

	for _, uc := range unquotedCases {
		for _, src := range sources {
			for _, totalCount := range []int{1, 256} {
				t.Run(fmt.Sprintf("P2_1/%s/%s/total_%d", uc.name, src.name, totalCount), func(t *testing.T) {
					t.Parallel()

					user := t.TempDir()
					shared := filepath.Join(user, "custom-codex")
					target := filepath.Join(user, "context")
					skillsRoot := filepath.Join(shared, "skills")
					if src.useAgentsRoot {
						skillsRoot = filepath.Join(user, ".agents", "skills")
					}
					if err := os.MkdirAll(shared, 0o700); err != nil {
						t.Fatal(err)
					}
					skillDir := filepath.Join(skillsRoot, uc.skillName)
					if err := os.MkdirAll(skillDir, 0o700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), uc.manifest, 0o600); err != nil {
						t.Fatal(err)
					}
					for i := 1; i < totalCount; i++ {
						name := fmt.Sprintf("valid-%03d", i)
						writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, name), name, "Valid companion skill")
					}

					discovered, err := DiscoverCodexSkills(shared, user)
					if err != nil {
						t.Fatalf("DiscoverCodexSkills failed: %v", err)
					}
					if len(discovered) != totalCount {
						t.Fatalf("DiscoverCodexSkills len = %d, want %d", len(discovered), totalCount)
					}
					found := false
					for _, sk := range discovered {
						if sk.Name == uc.skillName {
							found = true
							if sk.Description != uc.wantDesc || !sk.Enabled {
								t.Fatalf("%s discovered = %+v, want desc %q enabled=true", uc.skillName, sk, uc.wantDesc)
							}
						}
					}
					if !found {
						t.Fatalf("DiscoverCodexSkills missed %s", uc.skillName)
					}

					opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
					if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
						t.Fatalf("PrepareCodexHome failed: %v", err)
					}
					if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != totalCount {
						t.Fatalf("projected LinkCount = %d, want %d", sum.LinkCount, totalCount)
					}
					if rules := decodeProjectedSkillConfigs(t, target); len(rules) != 0 {
						t.Fatalf("%s unexpectedly generated disable rules: %+v", uc.skillName, rules)
					}
					if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
						enabled := 0
						targetEnabled := false
						for _, s := range cliSkills {
							if s.Enabled {
								enabled++
								if s.Name == uc.skillName {
									targetEnabled = true
								}
							}
						}
						if !targetEnabled || enabled != totalCount {
							t.Fatalf("real Codex CLI targetEnabled=%v enabled=%d, want true/%d", targetEnabled, enabled, totalCount)
						}
					}
				})
			}
		}
	}

	// P2-2: Duplicate-key alignment with real Codex CLI 0.179.0: duplicate
	// unknown extension keys (license, metadata.version) stay enabled, while
	// duplicate known keys (name, description, metadata, metadata.short-description)
	// are rejected and excluded from the catalog.
	for _, src := range sources {
		t.Run("P2_2/duplicate_keys_alignment/"+src.name, func(t *testing.T) {
			t.Parallel()

			user := t.TempDir()
			shared := filepath.Join(user, "custom-codex")
			target := filepath.Join(user, "context")
			skillsRoot := filepath.Join(shared, "skills")
			if src.useAgentsRoot {
				skillsRoot = filepath.Join(user, ".agents", "skills")
			}
			if err := os.MkdirAll(shared, 0o700); err != nil {
				t.Fatal(err)
			}

			// Valid skill with duplicate unknown extension keys.
			extDir := filepath.Join(skillsRoot, "dup-ext-ok")
			if err := os.MkdirAll(extDir, 0o700); err != nil {
				t.Fatal(err)
			}
			extManifest := []byte("---\nname: dup-ext-ok\ndescription: Duplicate unknown keys\nlicense: MIT\nlicense: Apache-2.0\nmetadata:\n  version: \"1\"\n  version: \"2\"\n---\nBody\n")
			if err := os.WriteFile(filepath.Join(extDir, "SKILL.md"), extManifest, 0o600); err != nil {
				t.Fatal(err)
			}

			// Invalid skills with duplicate known keys.
			badDupKnown := map[string][]byte{
				"dup-name":  []byte("---\nname: a\nname: b\ndescription: ok\n---\n"),
				"dup-desc":  []byte("---\nname: dup-desc\ndescription: a\ndescription: b\n---\n"),
				"dup-meta":  []byte("---\nname: dup-meta\ndescription: ok\nmetadata: {}\nmetadata: {}\n---\n"),
				"dup-short": []byte("---\nname: dup-short\ndescription: ok\nmetadata:\n  short-description: a\n  short-description: b\n---\n"),
			}
			for dirName, content := range badDupKnown {
				dir := filepath.Join(skillsRoot, dirName)
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), content, 0o600); err != nil {
					t.Fatal(err)
				}
			}

			discovered, err := DiscoverCodexSkills(shared, user)
			if err != nil {
				t.Fatalf("DiscoverCodexSkills failed: %v", err)
			}
			if len(discovered) != 1 || discovered[0].Name != "dup-ext-ok" || !discovered[0].Enabled {
				t.Fatalf("DiscoverCodexSkills = %+v, want only enabled dup-ext-ok", discovered)
			}
			opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
			if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
				t.Fatalf("PrepareCodexHome failed: %v", err)
			}
			if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 {
				t.Fatalf("projected LinkCount = %d, want 1", sum.LinkCount)
			}
			for _, r := range decodeProjectedSkillConfigs(t, target) {
				if strings.Contains(r.Path, "dup-ext-ok") || strings.Contains(r.Name, "dup-ext-ok") {
					t.Fatalf("dup-ext-ok was wrongly written to disable rules: %+v", r)
				}
			}
			if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
				enabled := 0
				extEnabled := false
				for _, s := range cliSkills {
					if s.Enabled {
						enabled++
						if s.Name == "dup-ext-ok" {
							extEnabled = true
						}
					}
				}
				if !extEnabled || enabled != 1 {
					t.Fatalf("real Codex CLI extEnabled=%v enabled=%d, want true/1", extEnabled, enabled)
				}
			}
		})
	}
}

// Round 11 P1-1, P1-2, P1-3, P2: End-to-end and real Codex CLI 0.179.0
// regression tests for custom-tagged known keys, !!null style semantics,
// apostrophe/C# inline comments during unquoted retry, and inline-colon flow
// values ({a: b}, [a: b]) vs non-colon sequences and block mappings.
func TestCodexSkillRound11YamlTagsNullStyleCommentsAndFlowValues(t *testing.T) {
	t.Parallel()

	sources := []struct {
		name          string
		useAgentsRoot bool
	}{
		{name: "custom_codex_source", useAgentsRoot: false},
		{name: "agents_native_source", useAgentsRoot: true},
	}

	// P1-1 & P1-2 displacement matrices: invalid custom-tagged duplicates and
	// plain `!!null invalid` manifests must never displace 256 valid-* skills
	// across 0 -> 1 -> 256 -> 0 in either custom CODEX_HOME or .agents.
	invalidDisplacementCases := []struct {
		name    string
		content func(skillName string, idx int) []byte
	}{
		{
			name: "P1_1_custom_tag_duplicate_description_and_short_desc",
			content: func(skillName string, idx int) []byte {
				if idx%2 == 0 {
					return []byte(fmt.Sprintf("---\nname: %s\ndescription: ok\nmetadata:\n  short-description: A\n  !custom short-description: B\n---\nBody\n", skillName))
				}
				return []byte(fmt.Sprintf("---\nname: %s\ndescription: First\n!custom description: Extra\n---\nBody\n", skillName))
			},
		},
		{
			name: "P1_2_explicit_null_tag_invalid_plain_scalar",
			content: func(skillName string, idx int) []byte {
				if idx%2 == 0 {
					return []byte(fmt.Sprintf("---\nname: %s\ndescription: ok\nmetadata:\n  short-description: !!null invalid\n---\nBody\n", skillName))
				}
				return []byte("---\nname: !!null invalid\ndescription: Bad null name\n---\nBody\n")
			},
		},
	}

	for _, tc := range invalidDisplacementCases {
		for _, src := range sources {
			t.Run(tc.name+"/"+src.name, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(skillsRoot, 0o700); err != nil {
					t.Fatal(err)
				}

				for i := 1; i <= 256; i++ {
					name := fmt.Sprintf("valid-%03d", i)
					writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, name), name, "Valid skill")
				}
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

				writeInvalid := func(idx int) {
					t.Helper()
					name := fmt.Sprintf("aaa-%03d", idx)
					dir := filepath.Join(skillsRoot, name)
					if err := os.MkdirAll(dir, 0o700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), tc.content(name, idx), 0o600); err != nil {
						t.Fatal(err)
					}
				}

				verifyAll256Valid := func(stage string) CodexProjection {
					t.Helper()
					discovered, err := DiscoverCodexSkills(shared, user)
					if err != nil {
						t.Fatalf("stage %s DiscoverCodexSkills failed: %v", stage, err)
					}
					if len(discovered) != 256 {
						t.Fatalf("stage %s DiscoverCodexSkills len = %d, want 256", stage, len(discovered))
					}
					for _, sk := range discovered {
						if !strings.HasPrefix(sk.Name, "valid-") {
							t.Fatalf("stage %s invalid manifest entered catalog: %+v", stage, sk)
						}
					}
					proj, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
					if err != nil {
						t.Fatalf("stage %s PrepareCodexHome failed: %v", stage, err)
					}
					if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 256 {
						t.Fatalf("stage %s projected LinkCount = %d, want 256", stage, sum.LinkCount)
					}
					for _, r := range decodeProjectedSkillConfigs(t, target) {
						if strings.Contains(r.Path, "valid-") || strings.Contains(r.Name, "valid-") {
							t.Fatalf("stage %s valid skill was displaced into disable rules: %+v", stage, r)
						}
					}
					if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
						enabledNames := make(map[string]bool, 256)
						for _, s := range cliSkills {
							if s.Enabled {
								if !strings.HasPrefix(s.Name, "valid-") {
									t.Fatalf("stage %s real Codex CLI enabled unexpected skill: %+v", stage, s)
								}
								enabledNames[s.Name] = true
							}
						}
						if len(enabledNames) != 256 {
							t.Fatalf("stage %s real Codex CLI enabled = %d, want 256", stage, len(enabledNames))
						}
					}
					return proj
				}

				projBaseline := verifyAll256Valid("0_invalid")
				writeInvalid(1)
				verifyAll256Valid("1_invalid")
				for i := 2; i <= 256; i++ {
					writeInvalid(i)
				}
				verifyAll256Valid("256_invalid")
				for i := 1; i <= 256; i++ {
					if err := os.RemoveAll(filepath.Join(skillsRoot, fmt.Sprintf("aaa-%03d", i))); err != nil {
						t.Fatal(err)
					}
				}
				projRecovered := verifyAll256Valid("0_recovered")
				if projRecovered.SkillDigest != projBaseline.SkillDigest {
					t.Fatalf("recovered SkillDigest = %q, want baseline %q", projRecovered.SkillDigest, projBaseline.SkillDigest)
				}
			})
		}
	}

	// P1-1 & P1-2 disable-rule accuracy: `!custom name: blocked` and
	// `name: !!null "blocked"` (inside an unrelated directory `other-dir`) must
	// resolve as name="blocked" so codex:blocked / user:blocked keeps them disabled.
	taggedBlockedCases := []struct {
		name     string
		manifest []byte
	}{
		{
			name:     "P1_1_custom_tag_name_blocked",
			manifest: []byte("---\n!custom name: blocked\ndescription: Custom tagged name\n---\nBody\n"),
		},
		{
			name:     "P1_2_null_tag_quoted_name_blocked",
			manifest: []byte("---\nname: !!null \"blocked\"\ndescription: Quoted null-tagged name\n---\nBody\n"),
		},
	}

	for _, tc := range taggedBlockedCases {
		for _, src := range sources {
			t.Run(tc.name+"/"+src.name, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				ruleName := "codex:blocked"
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
					ruleName = "user:blocked"
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				skillDir := filepath.Join(skillsRoot, "other-dir")
				if err := os.MkdirAll(skillDir, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), tc.manifest, 0o600); err != nil {
					t.Fatal(err)
				}
				cfg := fmt.Sprintf("[[skills.config]]\nname = %q\nenabled = false\n", ruleName)
				if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
					t.Fatal(err)
				}

				discovered, err := DiscoverCodexSkills(shared, user)
				if err != nil {
					t.Fatalf("DiscoverCodexSkills failed: %v", err)
				}
				if len(discovered) != 1 || discovered[0].Name != "blocked" || discovered[0].Enabled {
					t.Fatalf("DiscoverCodexSkills = %+v, want single disabled blocked", discovered)
				}
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("PrepareCodexHome failed: %v", err)
				}
				if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
					t.Fatalf("projected LinkCount = %d, want 0", sum.LinkCount)
				}
				if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
					enabled := 0
					for _, s := range cliSkills {
						if s.Enabled {
							enabled++
						}
					}
					if enabled != 0 {
						t.Fatalf("real Codex CLI leaked blocked skill as enabled: %+v", cliSkills)
					}
				}
			})
		}
	}

	// P1-3: Unquoted retry must not treat embedded apostrophes as quote openers;
	// adding/removing `# version` on `name: @agent's tool` must keep it disabled
	// (0 -> 0 -> 0), and `Build @dotnet C# tools # note` must preserve `C#`.
	for _, src := range sources {
		t.Run("P1_3/apostrophe_comment_disable_and_csharp_preservation/"+src.name, func(t *testing.T) {
			t.Parallel()

			user := t.TempDir()
			shared := filepath.Join(user, "custom-codex")
			target := filepath.Join(user, "context")
			skillsRoot := filepath.Join(shared, "skills")
			ruleName := "codex:@agent's tool"
			if src.useAgentsRoot {
				skillsRoot = filepath.Join(user, ".agents", "skills")
				ruleName = "user:@agent's tool"
			}
			if err := os.MkdirAll(shared, 0o700); err != nil {
				t.Fatal(err)
			}
			toolDir := filepath.Join(skillsRoot, "agent-tool")
			if err := os.MkdirAll(toolDir, 0o700); err != nil {
				t.Fatal(err)
			}
			csharpDir := filepath.Join(skillsRoot, "csharp-tool")
			if err := os.MkdirAll(csharpDir, 0o700); err != nil {
				t.Fatal(err)
			}
			csharpManifest := []byte("---\nname: csharp-tool\ndescription: Build @dotnet C# tools # note\n---\nBody\n")
			if err := os.WriteFile(filepath.Join(csharpDir, "SKILL.md"), csharpManifest, 0o600); err != nil {
				t.Fatal(err)
			}
			cfg := fmt.Sprintf("[[skills.config]]\nname = %q\nenabled = false\n", ruleName)
			if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
				t.Fatal(err)
			}
			opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

			stages := []struct {
				label    string
				manifest []byte
			}{
				{label: "no_comment", manifest: []byte("---\nname: @agent's tool\ndescription: Tool without comment\n---\nBody\n")},
				{label: "with_comment", manifest: []byte("---\nname: @agent's tool # version\ndescription: Tool with comment\n---\nBody\n")},
				{label: "comment_removed", manifest: []byte("---\nname: @agent's tool\ndescription: Tool without comment\n---\nBody\n")},
			}
			for _, st := range stages {
				if err := os.WriteFile(filepath.Join(toolDir, "SKILL.md"), st.manifest, 0o600); err != nil {
					t.Fatal(err)
				}
				discovered, err := DiscoverCodexSkills(shared, user)
				if err != nil {
					t.Fatalf("stage %s DiscoverCodexSkills failed: %v", st.label, err)
				}
				if len(discovered) != 2 {
					t.Fatalf("stage %s DiscoverCodexSkills len = %d, want 2: %+v", st.label, len(discovered), discovered)
				}
				var sawToolDisabled, sawCSharpEnabled bool
				for _, sk := range discovered {
					switch sk.Name {
					case "@agent's tool":
						if sk.Enabled {
							t.Fatalf("stage %s @agent's tool was enabled despite disable rule: %+v", st.label, sk)
						}
						sawToolDisabled = true
					case "csharp-tool":
						if !sk.Enabled || sk.Description != "Build @dotnet C# tools" {
							t.Fatalf("stage %s csharp-tool = %+v, want enabled desc %q", st.label, sk, "Build @dotnet C# tools")
						}
						sawCSharpEnabled = true
					}
				}
				if !sawToolDisabled || !sawCSharpEnabled {
					t.Fatalf("stage %s sawToolDisabled=%v sawCSharpEnabled=%v, discovered=%+v", st.label, sawToolDisabled, sawCSharpEnabled, discovered)
				}
				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("stage %s PrepareCodexHome failed: %v", st.label, err)
				}
				if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 {
					t.Fatalf("stage %s projected LinkCount = %d, want 1 (only csharp-tool)", st.label, sum.LinkCount)
				}
				if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
					enabled := 0
					csharpOK := false
					for _, s := range cliSkills {
						if s.Name == "@agent's tool" && s.Enabled {
							t.Fatalf("stage %s real Codex CLI leaked @agent's tool as enabled: %+v", st.label, s)
						}
						if s.Enabled {
							enabled++
							if s.Name == "csharp-tool" {
								csharpOK = true
							}
						}
					}
					if !csharpOK || enabled != 1 {
						t.Fatalf("stage %s real Codex CLI csharpOK=%v enabled=%d, want true/1", st.label, csharpOK, enabled)
					}
				}
			}
		})
	}

	// P2: Single-line flow values containing ": " (`description: {a: b}` and
	// `description: [a: b]`) succeed at 1 -> 1 and 256 -> 256 with 0 disable
	// rules, while non-colon flow sequences (`[one, two]`) and multiline block
	// mappings (`description:\n  a: b`) remain rejected.
	flowCases := []struct {
		name      string
		skillName string
		wantDesc  string
		manifest  []byte
	}{
		{
			name:      "flow_map_with_colon",
			skillName: "flow-map",
			wantDesc:  "{a: b}",
			manifest:  []byte("---\nname: flow-map\ndescription: {a: b}\n---\nBody\n"),
		},
		{
			name:      "flow_seq_with_colon",
			skillName: "flow-seq",
			wantDesc:  "[a: b]",
			manifest:  []byte("---\nname: flow-seq\ndescription: [a: b]\n---\nBody\n"),
		},
	}

	for _, fc := range flowCases {
		for _, src := range sources {
			for _, totalCount := range []int{1, 256} {
				t.Run(fmt.Sprintf("P2/%s/%s/total_%d", fc.name, src.name, totalCount), func(t *testing.T) {
					t.Parallel()

					user := t.TempDir()
					shared := filepath.Join(user, "custom-codex")
					target := filepath.Join(user, "context")
					skillsRoot := filepath.Join(shared, "skills")
					if src.useAgentsRoot {
						skillsRoot = filepath.Join(user, ".agents", "skills")
					}
					if err := os.MkdirAll(shared, 0o700); err != nil {
						t.Fatal(err)
					}
					skillDir := filepath.Join(skillsRoot, fc.skillName)
					if err := os.MkdirAll(skillDir, 0o700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), fc.manifest, 0o600); err != nil {
						t.Fatal(err)
					}
					for i := 1; i < totalCount; i++ {
						name := fmt.Sprintf("valid-%03d", i)
						writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, name), name, "Valid companion skill")
					}

					discovered, err := DiscoverCodexSkills(shared, user)
					if err != nil {
						t.Fatalf("DiscoverCodexSkills failed: %v", err)
					}
					if len(discovered) != totalCount {
						t.Fatalf("DiscoverCodexSkills len = %d, want %d", len(discovered), totalCount)
					}
					found := false
					for _, sk := range discovered {
						if sk.Name == fc.skillName {
							found = true
							if sk.Description != fc.wantDesc || !sk.Enabled {
								t.Fatalf("%s discovered = %+v, want desc %q enabled=true", fc.skillName, sk, fc.wantDesc)
							}
						}
					}
					if !found {
						t.Fatalf("DiscoverCodexSkills missed %s", fc.skillName)
					}

					opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
					if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
						t.Fatalf("PrepareCodexHome failed: %v", err)
					}
					if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != totalCount {
						t.Fatalf("projected LinkCount = %d, want %d", sum.LinkCount, totalCount)
					}
					if rules := decodeProjectedSkillConfigs(t, target); len(rules) != 0 {
						t.Fatalf("%s unexpectedly generated disable rules: %+v", fc.skillName, rules)
					}
					if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
						enabled := 0
						targetEnabled := false
						for _, s := range cliSkills {
							if s.Enabled {
								enabled++
								if s.Name == fc.skillName {
									targetEnabled = true
								}
							}
						}
						if !targetEnabled || enabled != totalCount {
							t.Fatalf("real Codex CLI targetEnabled=%v enabled=%d, want true/%d", targetEnabled, enabled, totalCount)
						}
					}
				})
			}
		}
	}

	for _, src := range sources {
		t.Run("P2/non_colon_flow_seq_and_block_map_remain_rejected/"+src.name, func(t *testing.T) {
			t.Parallel()

			user := t.TempDir()
			shared := filepath.Join(user, "custom-codex")
			target := filepath.Join(user, "context")
			skillsRoot := filepath.Join(shared, "skills")
			if src.useAgentsRoot {
				skillsRoot = filepath.Join(user, ".agents", "skills")
			}
			if err := os.MkdirAll(shared, 0o700); err != nil {
				t.Fatal(err)
			}
			for dirName, content := range map[string][]byte{
				"seq-no-colon": []byte("---\nname: seq-no-colon\ndescription: [one, two]\n---\nBody\n"),
				"block-map":    []byte("---\nname: block-map\ndescription:\n  a: b\n---\nBody\n"),
			} {
				dir := filepath.Join(skillsRoot, dirName)
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), content, 0o600); err != nil {
					t.Fatal(err)
				}
			}

			discovered, err := DiscoverCodexSkills(shared, user)
			if err != nil {
				t.Fatalf("DiscoverCodexSkills failed: %v", err)
			}
			if len(discovered) != 0 {
				t.Fatalf("DiscoverCodexSkills accepted invalid flow/block descriptions: %+v", discovered)
			}
			opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
			if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
				t.Fatalf("PrepareCodexHome failed: %v", err)
			}
			if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
				t.Fatalf("projected LinkCount = %d, want 0", sum.LinkCount)
			}
			if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
				for _, s := range cliSkills {
					if s.Enabled {
						t.Fatalf("real Codex CLI unexpectedly enabled invalid flow/block skill: %+v", s)
					}
				}
			}
		})
	}
}

// Round 12 P1-1, P1-2, P1-3, P2: End-to-end and real Codex CLI 0.179.0
// regression tests for standalone non-specific `!` tags (including anchors and
// aliases), block scalar body preservation during retry, quoted/tagged key
// boundary rewriting, and empty plain tagged `metadata`.
func TestCodexSkillRound12NonSpecificBangBlockBodyQuotedKeysAndEmptyTaggedMetadata(t *testing.T) {
	t.Parallel()

	sources := []struct {
		name          string
		useAgentsRoot bool
	}{
		{name: "custom_codex_source", useAgentsRoot: false},
		{name: "agents_native_source", useAgentsRoot: true},
	}

	// P1-1: Standalone non-specific `!` forces literal "null" / "~" (including
	// across YAML anchors/aliases), keeping disabled skills at 0 -> 0 -> 0 -> 0.
	for _, targetName := range []struct {
		label  string
		name   string
		stages []struct {
			stage    string
			manifest []byte
		}
	}{
		{
			label: "bang_null_and_alias",
			name:  "null",
			stages: []struct {
				stage    string
				manifest []byte
			}{
				{stage: "str_null_initial", manifest: []byte("---\nname: !!str null\ndescription: Literal null\n---\nBody\n")},
				{stage: "bang_null", manifest: []byte("---\nname: ! null\ndescription: Literal null\n---\nBody\n")},
				{stage: "anchor_bang_null_alias", manifest: []byte("---\nref: &a ! null\nname: *a\ndescription: Literal null\n---\nBody\n")},
				{stage: "bang_anchor_null_alias", manifest: []byte("---\nref: ! &a null\nname: *a\ndescription: Literal null\n---\nBody\n")},
				{stage: "str_null_restored", manifest: []byte("---\nname: !!str null\ndescription: Literal null\n---\nBody\n")},
			},
		},
		{
			label: "bang_tilde_and_alias",
			name:  "~",
			stages: []struct {
				stage    string
				manifest []byte
			}{
				{stage: "bang_tilde", manifest: []byte("---\nname: ! ~\ndescription: Literal tilde\n---\nBody\n")},
				{stage: "anchor_bang_tilde_alias", manifest: []byte("---\nref: &a ! ~\nname: *a\ndescription: Literal tilde\n---\nBody\n")},
			},
		},
	} {
		for _, src := range sources {
			t.Run("P1_1/"+targetName.label+"/"+src.name, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				rulePrefix := "codex:"
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
					rulePrefix = "user:"
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				skillDir := filepath.Join(skillsRoot, "other-dir")
				if err := os.MkdirAll(skillDir, 0o700); err != nil {
					t.Fatal(err)
				}
				cfg := fmt.Sprintf("[[skills.config]]\nname = %q\nenabled = false\n", rulePrefix+targetName.name)
				if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
					t.Fatal(err)
				}
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

				for _, st := range targetName.stages {
					if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), st.manifest, 0o600); err != nil {
						t.Fatal(err)
					}
					discovered, err := DiscoverCodexSkills(shared, user)
					if err != nil {
						t.Fatalf("stage %s DiscoverCodexSkills failed: %v", st.stage, err)
					}
					if len(discovered) != 1 || discovered[0].Name != targetName.name || discovered[0].Enabled {
						t.Fatalf("stage %s DiscoverCodexSkills = %+v, want disabled %q", st.stage, discovered, targetName.name)
					}
					if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
						t.Fatalf("stage %s PrepareCodexHome failed: %v", st.stage, err)
					}
					if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
						t.Fatalf("stage %s projected LinkCount = %d, want 0", st.stage, sum.LinkCount)
					}
					if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
						for _, s := range cliSkills {
							if s.Enabled {
								t.Fatalf("stage %s real Codex CLI leaked %q as enabled: %+v", st.stage, targetName.name, s)
							}
						}
					}
				}
			})
		}
	}

	// P1-2: Block scalar bodies (`tool: @agent` and `# heading: @agent`) must be
	// skipped verbatim during retry when description toggles ok <-> {a: b} <-> ok.
	for _, blockCase := range []struct {
		label    string
		wantName string
		nameYAML string
	}{
		{
			label:    "literal_tool_at_agent",
			wantName: "tool: @agent",
			nameYAML: "name: |-\n  tool: @agent\n",
		},
		{
			label:    "literal_hash_heading_and_tool_at_agent",
			wantName: "# heading: @agent tool: @agent",
			nameYAML: "name: |-\n  # heading: @agent\n  tool: @agent\n",
		},
	} {
		for _, src := range sources {
			t.Run("P1_2/"+blockCase.label+"/"+src.name, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				rulePrefix := "codex:"
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
					rulePrefix = "user:"
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				skillDir := filepath.Join(skillsRoot, "block-skill")
				if err := os.MkdirAll(skillDir, 0o700); err != nil {
					t.Fatal(err)
				}
				cfg := fmt.Sprintf("[[skills.config]]\nname = %q\nenabled = false\n", rulePrefix+blockCase.wantName)
				if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
					t.Fatal(err)
				}
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

				for _, descLine := range []string{"description: ok\n", "description: {a: b}\n", "description: ok\n"} {
					manifest := []byte("---\n" + blockCase.nameYAML + descLine + "---\nBody\n")
					if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), manifest, 0o600); err != nil {
						t.Fatal(err)
					}
					discovered, err := DiscoverCodexSkills(shared, user)
					if err != nil {
						t.Fatalf("desc=%q DiscoverCodexSkills failed: %v", descLine, err)
					}
					if len(discovered) != 1 || discovered[0].Name != blockCase.wantName || discovered[0].Enabled {
						t.Fatalf("desc=%q DiscoverCodexSkills = %+v, want disabled %q", descLine, discovered, blockCase.wantName)
					}
					if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
						t.Fatalf("desc=%q PrepareCodexHome failed: %v", descLine, err)
					}
					if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
						t.Fatalf("desc=%q projected LinkCount = %d, want 0", descLine, sum.LinkCount)
					}
					if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
						for _, s := range cliSkills {
							if s.Enabled {
								t.Fatalf("desc=%q real Codex CLI leaked block-name skill as enabled: %+v", descLine, s)
							}
						}
					}
				}
			})
		}
	}

	// P1-3a: Toggling unquoted/double-quoted/single-quoted `name` key with value
	// `!!null "team: tool"` alongside `description: {a: b}` keeps the exact
	// literal name `!!null "team: tool"` disabled across 0 -> 0 -> 0 -> 0.
	for _, src := range sources {
		t.Run("P1_3/quoted_name_key_with_retry_stays_disabled/"+src.name, func(t *testing.T) {
			t.Parallel()

			user := t.TempDir()
			shared := filepath.Join(user, "custom-codex")
			target := filepath.Join(user, "context")
			skillsRoot := filepath.Join(shared, "skills")
			rulePrefix := "codex:"
			if src.useAgentsRoot {
				skillsRoot = filepath.Join(user, ".agents", "skills")
				rulePrefix = "user:"
			}
			if err := os.MkdirAll(shared, 0o700); err != nil {
				t.Fatal(err)
			}
			skillDir := filepath.Join(skillsRoot, "quoted-key-skill")
			if err := os.MkdirAll(skillDir, 0o700); err != nil {
				t.Fatal(err)
			}
			const wantLiteralName = `!!null "team: tool"`
			cfg := fmt.Sprintf("[[skills.config]]\nname = %s\nenabled = false\n", tomlString(rulePrefix+wantLiteralName))
			if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
				t.Fatal(err)
			}
			opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

			for _, keyForm := range []string{"name", `"name"`, "'name'", "name"} {
				manifest := []byte(fmt.Sprintf("---\n%s: !!null \"team: tool\"\ndescription: {a: b}\n---\nBody\n", keyForm))
				if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), manifest, 0o600); err != nil {
					t.Fatal(err)
				}
				discovered, err := DiscoverCodexSkills(shared, user)
				if err != nil {
					t.Fatalf("key=%s DiscoverCodexSkills failed: %v", keyForm, err)
				}
				if len(discovered) != 1 || discovered[0].Name != wantLiteralName || discovered[0].Enabled {
					t.Fatalf("key=%s DiscoverCodexSkills = %+v, want disabled %q", keyForm, discovered, wantLiteralName)
				}
				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("key=%s PrepareCodexHome failed: %v", keyForm, err)
				}
				if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
					t.Fatalf("key=%s projected LinkCount = %d, want 0", keyForm, sum.LinkCount)
				}
				if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
					for _, s := range cliSkills {
						if s.Enabled {
							t.Fatalf("key=%s real Codex CLI leaked %q as enabled: %+v", keyForm, wantLiteralName, s)
						}
					}
				}
			}
		})
	}

	// P1-3b & P2: Quoted description keys (`"description": {a: b}`,
	// `'description': [a: b]`) and empty plain tagged `metadata` (`!custom`,
	// `!!str`) stay enabled at 1 -> 1 and 256 -> 256 with 0 disable rules.
	positiveCases := []struct {
		name      string
		skillName string
		wantDesc  string
		manifest  []byte
	}{
		{
			name:      "P1_3_dquote_description_flow_map",
			skillName: "dquote-desc",
			wantDesc:  "{a: b}",
			manifest:  []byte("---\nname: dquote-desc\n\"description\": {a: b}\n---\nBody\n"),
		},
		{
			name:      "P1_3_squote_description_flow_seq",
			skillName: "squote-desc",
			wantDesc:  "[a: b]",
			manifest:  []byte("---\nname: squote-desc\n'description': [a: b]\n---\nBody\n"),
		},
		{
			name:      "P2_metadata_custom_tag_empty_plain",
			skillName: "meta-custom-empty",
			wantDesc:  "Custom empty metadata",
			manifest:  []byte("---\nname: meta-custom-empty\ndescription: Custom empty metadata\nmetadata: !custom\n---\nBody\n"),
		},
		{
			name:      "P2_metadata_str_tag_empty_plain",
			skillName: "meta-str-empty",
			wantDesc:  "Str empty metadata",
			manifest:  []byte("---\nname: meta-str-empty\ndescription: Str empty metadata\nmetadata: !!str\n---\nBody\n"),
		},
	}

	for _, pc := range positiveCases {
		for _, src := range sources {
			for _, totalCount := range []int{1, 256} {
				t.Run(fmt.Sprintf("%s/%s/total_%d", pc.name, src.name, totalCount), func(t *testing.T) {
					t.Parallel()

					user := t.TempDir()
					shared := filepath.Join(user, "custom-codex")
					target := filepath.Join(user, "context")
					skillsRoot := filepath.Join(shared, "skills")
					if src.useAgentsRoot {
						skillsRoot = filepath.Join(user, ".agents", "skills")
					}
					if err := os.MkdirAll(shared, 0o700); err != nil {
						t.Fatal(err)
					}
					skillDir := filepath.Join(skillsRoot, pc.skillName)
					if err := os.MkdirAll(skillDir, 0o700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), pc.manifest, 0o600); err != nil {
						t.Fatal(err)
					}
					for i := 1; i < totalCount; i++ {
						name := fmt.Sprintf("valid-%03d", i)
						writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, name), name, "Valid companion skill")
					}

					discovered, err := DiscoverCodexSkills(shared, user)
					if err != nil {
						t.Fatalf("DiscoverCodexSkills failed: %v", err)
					}
					if len(discovered) != totalCount {
						t.Fatalf("DiscoverCodexSkills len = %d, want %d", len(discovered), totalCount)
					}
					found := false
					for _, sk := range discovered {
						if sk.Name == pc.skillName {
							found = true
							if sk.Description != pc.wantDesc || !sk.Enabled {
								t.Fatalf("%s discovered = %+v, want desc %q enabled=true", pc.skillName, sk, pc.wantDesc)
							}
						}
					}
					if !found {
						t.Fatalf("DiscoverCodexSkills missed %s", pc.skillName)
					}

					opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
					if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
						t.Fatalf("PrepareCodexHome failed: %v", err)
					}
					if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != totalCount {
						t.Fatalf("projected LinkCount = %d, want %d", sum.LinkCount, totalCount)
					}
					if rules := decodeProjectedSkillConfigs(t, target); len(rules) != 0 {
						t.Fatalf("%s unexpectedly generated disable rules: %+v", pc.skillName, rules)
					}
					if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
						enabled := 0
						targetEnabled := false
						for _, s := range cliSkills {
							if s.Enabled {
								enabled++
								if s.Name == pc.skillName {
									targetEnabled = true
								}
							}
						}
						if !targetEnabled || enabled != totalCount {
							t.Fatalf("real Codex CLI targetEnabled=%v enabled=%d, want true/%d", targetEnabled, enabled, totalCount)
						}
					}
				})
			}
		}
	}

	// P2 negative check: quoted empty metadata (`""`), empty block scalar (`|-`),
	// explicit `null`, and `! null` remain rejected across both sources.
	for _, src := range sources {
		t.Run("P2/invalid_empty_quoted_block_and_null_metadata_rejected/"+src.name, func(t *testing.T) {
			t.Parallel()

			user := t.TempDir()
			shared := filepath.Join(user, "custom-codex")
			target := filepath.Join(user, "context")
			skillsRoot := filepath.Join(shared, "skills")
			if src.useAgentsRoot {
				skillsRoot = filepath.Join(user, ".agents", "skills")
			}
			if err := os.MkdirAll(shared, 0o700); err != nil {
				t.Fatal(err)
			}
			for dirName, content := range map[string][]byte{
				"meta-quoted-empty": []byte("---\nname: meta-quoted-empty\ndescription: ok\nmetadata: \"\"\n---\nBody\n"),
				"meta-block-empty":  []byte("---\nname: meta-block-empty\ndescription: ok\nmetadata: |-\n---\nBody\n"),
				"meta-null-word":    []byte("---\nname: meta-null-word\ndescription: ok\nmetadata: null\n---\nBody\n"),
				"meta-bang-null":    []byte("---\nname: meta-bang-null\ndescription: ok\nmetadata: ! null\n---\nBody\n"),
			} {
				dir := filepath.Join(skillsRoot, dirName)
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), content, 0o600); err != nil {
					t.Fatal(err)
				}
			}

			discovered, err := DiscoverCodexSkills(shared, user)
			if err != nil {
				t.Fatalf("DiscoverCodexSkills failed: %v", err)
			}
			if len(discovered) != 0 {
				t.Fatalf("DiscoverCodexSkills accepted invalid metadata forms: %+v", discovered)
			}
			opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
			if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
				t.Fatalf("PrepareCodexHome failed: %v", err)
			}
			if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
				t.Fatalf("projected LinkCount = %d, want 0", sum.LinkCount)
			}
			if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
				for _, s := range cliSkills {
					if s.Enabled {
						t.Fatalf("real Codex CLI unexpectedly enabled invalid metadata skill: %+v", s)
					}
				}
			}
		})
	}
}

// Round 13 P1-1, P1-2, P1-3, P2: End-to-end and real Codex CLI 0.179.0
// regression tests for unbounded-comment non-specific `!` tags and faithful
// alignment with openai/codex's repair_frontmatter_scalar_fields single-quote
// retry algorithm.
func TestCodexSkillRound13RepairAlignmentAndMultilineBangTag(t *testing.T) {
	t.Parallel()

	sources := []struct {
		name          string
		useAgentsRoot bool
	}{
		{name: "custom_codex_source", useAgentsRoot: false},
		{name: "agents_native_source", useAgentsRoot: true},
	}

	// P1-1: Anchored non-specific `! null` and `! ~` preceded by 2 or 6+
	// comment and blank lines stay literal "null"/"~" and remain disabled
	// across 0 -> 0 -> 0 -> 0 -> 0 in both Go and real Codex CLI 0.179.0.
	for _, tc := range []struct {
		label  string
		name   string
		stages []struct {
			stage    string
			manifest []byte
		}
	}{
		{
			label: "bang_null_multiline_comments",
			name:  "null",
			stages: []struct {
				stage    string
				manifest []byte
			}{
				{
					stage:    "str_null_initial",
					manifest: []byte("---\nname: !!str null\ndescription: ok\n---\nBody\n"),
				},
				{
					stage:    "anchor_2_comments_bang_null",
					manifest: []byte("---\nref: &a\n  # one\n  # two\n  ! null\nname: *a\ndescription: ok\n---\nBody\n"),
				},
				{
					stage:    "anchor_6_comments_blanks_bang_null",
					manifest: []byte("---\nref: &a\n  # 1\n\n  # 2\n  # 3\n\n  # 4\n  # 5\n  # 6\n  ! null\nname: *a\ndescription: ok\n---\nBody\n"),
				},
				{
					stage:    "anchor_comments_bang_newline_comments_null_with_retry",
					manifest: []byte("---\nref: &a\n  # step 1: init\n  # step 2: check\n  # step 3: wait\n  !\n  # step 4: value\n  null\nname: *a\ndescription: {a: b}\n---\nBody\n"),
				},
				{
					stage:    "str_null_restored",
					manifest: []byte("---\nname: !!str null\ndescription: ok\n---\nBody\n"),
				},
			},
		},
		{
			label: "bang_tilde_multiline_comments",
			name:  "~",
			stages: []struct {
				stage    string
				manifest []byte
			}{
				{
					stage:    "anchor_2_comments_bang_tilde",
					manifest: []byte("---\nref: &a\n  # one\n  # two\n  ! ~\nname: *a\ndescription: ok\n---\nBody\n"),
				},
				{
					stage:    "anchor_6_comments_blanks_bang_tilde",
					manifest: []byte("---\nref: &a\n  # 1\n\n  # 2\n  # 3\n\n  # 4\n  # 5\n  # 6\n  ! ~\nname: *a\ndescription: ok\n---\nBody\n"),
				},
				{
					stage:    "bang_tilde_restored",
					manifest: []byte("---\nname: ! ~\ndescription: ok\n---\nBody\n"),
				},
			},
		},
	} {
		for _, src := range sources {
			t.Run("P1_1/"+tc.label+"/"+src.name, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				rulePrefix := "codex:"
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
					rulePrefix = "user:"
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				skillDir := filepath.Join(skillsRoot, "other-dir")
				if err := os.MkdirAll(skillDir, 0o700); err != nil {
					t.Fatal(err)
				}
				cfg := fmt.Sprintf("[[skills.config]]\nname = %q\nenabled = false\n", rulePrefix+tc.name)
				if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
					t.Fatal(err)
				}
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

				for _, st := range tc.stages {
					if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), st.manifest, 0o600); err != nil {
						t.Fatal(err)
					}
					discovered, err := DiscoverCodexSkills(shared, user)
					if err != nil {
						t.Fatalf("stage %s DiscoverCodexSkills failed: %v", st.stage, err)
					}
					if len(discovered) != 1 || discovered[0].Name != tc.name || discovered[0].Enabled {
						t.Fatalf("stage %s DiscoverCodexSkills = %+v, want disabled %q", st.stage, discovered, tc.name)
					}
					if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
						t.Fatalf("stage %s PrepareCodexHome failed: %v", st.stage, err)
					}
					if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
						t.Fatalf("stage %s projected LinkCount = %d, want 0", st.stage, sum.LinkCount)
					}
					if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
						for _, s := range cliSkills {
							if s.Enabled {
								t.Fatalf("stage %s real Codex CLI leaked %q as enabled: %+v", st.stage, tc.name, s)
							}
						}
					}
				}
			})
		}
	}

	// P1-2: Tagged/anchored block scalars (`!!str |-`, `&a >-`) do NOT start
	// block-scalar skip mode during retry (rewriting `tool: @agent` with single
	// quotes and preserving inline comments), while direct `|-` / `>-` keep
	// their body verbatim.
	for _, blockCase := range []struct {
		label    string
		wantName string
		manifest []byte
	}{
		{
			label:    "tagged_literal_block_single_quoted",
			wantName: "tool: '@agent'",
			manifest: []byte("---\nname: !!str |-\n  tool: @agent\ndescription: {a: b}\n---\nBody\n"),
		},
		{
			label:    "tagged_literal_block_apostrophe_and_comment_preserved",
			wantName: "tool: '@agent''s' # keep",
			manifest: []byte("---\nname: !!str |-\n  tool: @agent's # keep\ndescription: {a: b}\n---\nBody\n"),
		},
		{
			label:    "anchored_folded_block_single_quoted",
			wantName: "tool: '@agent'",
			manifest: []byte("---\nname: &a >-\n  tool: @agent\ndescription: {a: b}\n---\nBody\n"),
		},
		{
			label:    "direct_literal_block_with_comment_skipped_verbatim",
			wantName: "tool: @agent # keep",
			manifest: []byte("---\nname: |-\n  tool: @agent # keep\ndescription: {a: b}\n---\nBody\n"),
		},
		{
			label:    "direct_folded_block_skipped_verbatim",
			wantName: "tool: @agent",
			manifest: []byte("---\nname: >-\n  tool: @agent\ndescription: {a: b}\n---\nBody\n"),
		},
	} {
		for _, src := range sources {
			t.Run("P1_2/disabled/"+blockCase.label+"/"+src.name, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				rulePrefix := "codex:"
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
					rulePrefix = "user:"
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				skillDir := filepath.Join(skillsRoot, "block-case")
				if err := os.MkdirAll(skillDir, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), blockCase.manifest, 0o600); err != nil {
					t.Fatal(err)
				}
				cfg := fmt.Sprintf("[[skills.config]]\nname = %s\nenabled = false\n", tomlString(rulePrefix+blockCase.wantName))
				if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
					t.Fatal(err)
				}

				discovered, err := DiscoverCodexSkills(shared, user)
				if err != nil {
					t.Fatalf("DiscoverCodexSkills failed: %v", err)
				}
				if len(discovered) != 1 || discovered[0].Name != blockCase.wantName || discovered[0].Enabled {
					t.Fatalf("DiscoverCodexSkills = %+v, want disabled %q", discovered, blockCase.wantName)
				}
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("PrepareCodexHome failed: %v", err)
				}
				if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
					t.Fatalf("projected LinkCount = %d, want 0", sum.LinkCount)
				}
				if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
					for _, s := range cliSkills {
						if s.Enabled {
							t.Fatalf("real Codex CLI leaked %q as enabled: %+v", blockCase.wantName, s)
						}
					}
				}
			})
		}
	}

	// P1-3: Tag containing a colon before key (`!foo:bar name: !!null "team: tool"`)
	// is skipped verbatim by first-colon split, so toggling description
	// ok -> {a: b} -> ok keeps the skill disabled as "team: tool" (0 -> 0 -> 0).
	for _, src := range sources {
		t.Run("P1_3/colon_tag_key_stays_disabled/"+src.name, func(t *testing.T) {
			t.Parallel()

			user := t.TempDir()
			shared := filepath.Join(user, "custom-codex")
			target := filepath.Join(user, "context")
			skillsRoot := filepath.Join(shared, "skills")
			rulePrefix := "codex:"
			if src.useAgentsRoot {
				skillsRoot = filepath.Join(user, ".agents", "skills")
				rulePrefix = "user:"
			}
			if err := os.MkdirAll(shared, 0o700); err != nil {
				t.Fatal(err)
			}
			skillDir := filepath.Join(skillsRoot, "colon-tag-key")
			if err := os.MkdirAll(skillDir, 0o700); err != nil {
				t.Fatal(err)
			}
			const wantName = "team: tool"
			cfg := fmt.Sprintf("[[skills.config]]\nname = %s\nenabled = false\n", tomlString(rulePrefix+wantName))
			if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
				t.Fatal(err)
			}
			opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

			for _, descLine := range []string{"description: ok\n", "description: {a: b}\n", "description: ok\n"} {
				manifest := []byte("---\n!foo:bar name: !!null \"team: tool\"\n" + descLine + "---\nBody\n")
				if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), manifest, 0o600); err != nil {
					t.Fatal(err)
				}
				discovered, err := DiscoverCodexSkills(shared, user)
				if err != nil {
					t.Fatalf("desc=%q DiscoverCodexSkills failed: %v", descLine, err)
				}
				if len(discovered) != 1 || discovered[0].Name != wantName || discovered[0].Enabled {
					t.Fatalf("desc=%q DiscoverCodexSkills = %+v, want disabled %q", descLine, discovered, wantName)
				}
				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("desc=%q PrepareCodexHome failed: %v", descLine, err)
				}
				if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
					t.Fatalf("desc=%q projected LinkCount = %d, want 0", descLine, sum.LinkCount)
				}
				if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
					for _, s := range cliSkills {
						if s.Enabled {
							t.Fatalf("desc=%q real Codex CLI leaked %q as enabled: %+v", descLine, wantName, s)
						}
					}
				}
			}
		})
	}

	// P2: Single-quote retry keeps multiline double-quoted scalars valid
	// (256 -> 256 with exact name `"foo tool: '@agent' bar"` and 0 disable
	// rules) and rejects multiline single-quoted scalars without displacing
	// 256 valid companion skills (256 -> 256).
	for _, src := range sources {
		t.Run("P2/multiline_dquote_256_enabled_and_squote_256_no_displacement/"+src.name, func(t *testing.T) {
			t.Parallel()

			// Case A: 1 multiline double-quoted skill + 255 valid skills = 256 enabled.
			{
				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				dquoteDir := filepath.Join(skillsRoot, "aaa-dquote-multiline")
				if err := os.MkdirAll(dquoteDir, 0o700); err != nil {
					t.Fatal(err)
				}
				dquoteManifest := []byte("---\nname: \"foo\n  tool: @agent\n  bar\"\ndescription: {a: b}\n---\nBody\n")
				if err := os.WriteFile(filepath.Join(dquoteDir, "SKILL.md"), dquoteManifest, 0o600); err != nil {
					t.Fatal(err)
				}
				for i := 1; i < maxCodexSkillCatalogEntries; i++ {
					name := fmt.Sprintf("valid-%03d", i)
					writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, name), name, "Valid companion")
				}

				const wantDquoteName = "foo tool: '@agent' bar"
				discovered, err := DiscoverCodexSkills(shared, user)
				if err != nil {
					t.Fatalf("dquote DiscoverCodexSkills failed: %v", err)
				}
				if len(discovered) != maxCodexSkillCatalogEntries {
					t.Fatalf("dquote DiscoverCodexSkills len = %d, want %d", len(discovered), maxCodexSkillCatalogEntries)
				}
				found := false
				for _, sk := range discovered {
					if sk.Name == wantDquoteName && sk.Description == "{a: b}" && sk.Enabled {
						found = true
					}
				}
				if !found {
					t.Fatalf("dquote DiscoverCodexSkills missed enabled %q", wantDquoteName)
				}
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("dquote PrepareCodexHome failed: %v", err)
				}
				if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != maxCodexSkillCatalogEntries {
					t.Fatalf("dquote projected LinkCount = %d, want %d", sum.LinkCount, maxCodexSkillCatalogEntries)
				}
				if rules := decodeProjectedSkillConfigs(t, target); len(rules) != 0 {
					t.Fatalf("dquote unexpectedly emitted disable rules: %+v", rules)
				}
				if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
					enabled := 0
					foundCLI := false
					for _, s := range cliSkills {
						if s.Enabled {
							enabled++
							if s.Name == wantDquoteName {
								foundCLI = true
							}
						}
					}
					if !foundCLI || enabled != maxCodexSkillCatalogEntries {
						t.Fatalf("dquote real Codex CLI found=%v enabled=%d, want true/%d", foundCLI, enabled, maxCodexSkillCatalogEntries)
					}
				}
			}

			// Case B: 1 multiline single-quoted skill (invalid after single-quote retry)
			// ahead of 256 valid skills must be rejected and never displace the 256.
			{
				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				squoteDir := filepath.Join(skillsRoot, "aaa-squote-multiline")
				if err := os.MkdirAll(squoteDir, 0o700); err != nil {
					t.Fatal(err)
				}
				squoteManifest := []byte("---\nname: 'foo\n  tool: @agent\n  bar'\ndescription: {a: b}\n---\nBody\n")
				if err := os.WriteFile(filepath.Join(squoteDir, "SKILL.md"), squoteManifest, 0o600); err != nil {
					t.Fatal(err)
				}
				for i := 1; i <= maxCodexSkillCatalogEntries; i++ {
					name := fmt.Sprintf("valid-%03d", i)
					writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, name), name, "Valid companion")
				}

				discovered, err := DiscoverCodexSkills(shared, user)
				if err != nil {
					t.Fatalf("squote DiscoverCodexSkills failed: %v", err)
				}
				if len(discovered) != maxCodexSkillCatalogEntries {
					t.Fatalf("squote DiscoverCodexSkills len = %d, want %d", len(discovered), maxCodexSkillCatalogEntries)
				}
				for _, sk := range discovered {
					if !strings.HasPrefix(sk.Name, "valid-") {
						t.Fatalf("squote unexpectedly accepted non-valid skill: %+v", sk)
					}
				}
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("squote PrepareCodexHome failed: %v", err)
				}
				if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != maxCodexSkillCatalogEntries {
					t.Fatalf("squote projected LinkCount = %d, want %d", sum.LinkCount, maxCodexSkillCatalogEntries)
				}
				if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
					enabled := 0
					for _, s := range cliSkills {
						if s.Enabled {
							enabled++
							if !strings.HasPrefix(s.Name, "valid-") {
								t.Fatalf("squote real Codex CLI unexpectedly enabled: %+v", s)
							}
						}
					}
					if enabled != maxCodexSkillCatalogEntries {
						t.Fatalf("squote real Codex CLI enabled=%d, want %d", enabled, maxCodexSkillCatalogEntries)
					}
				}
			}
		})
	}
}

// Round 14 P1-1, P1-2, P2: End-to-end and real Codex CLI 0.179.0 regression
// tests for YAML lexical line-break node indexing (CR / NEL / LS / PS) and
// bounded serde_yaml::Value flow-candidate validation (duplicate keys, explicit
// scalar tags, alias cycles, and recursion/node limits).
func TestCodexSkillRound14YAMLLineBreaksAndStandaloneFlowValidation(t *testing.T) {
	t.Parallel()

	t.Run("standalone_flow_validator_bounds_alias_bomb_and_deep_nesting", func(t *testing.T) {
		t.Parallel()

		// Exponential alias expansion bomb (2^14 = 16384 leaves > 4096 cap).
		bomb := "[&a [1,1],&b [*a,*a],&c [*b,*b],&d [*c,*c],&e [*d,*d],&f [*e,*e],&g [*f,*f],&h [*g,*g],&i [*h,*h],&j [*i,*i],&k [*j,*j],&l [*k,*k],&m [*l,*l],&n [*m,*m]]"
		if isValidStandaloneYAMLValue(bomb) {
			t.Fatal("isValidStandaloneYAMLValue accepted exponential alias bomb exceeding node cap")
		}
		deep := strings.Repeat("[", maxStandaloneYAMLDepth+5) + strings.Repeat("]", maxStandaloneYAMLDepth+5)
		if isValidStandaloneYAMLValue(deep) {
			t.Fatal("isValidStandaloneYAMLValue accepted flow sequence exceeding depth cap")
		}
		if isValidStandaloneYAMLValue("[&a [*a]]") {
			t.Fatal("isValidStandaloneYAMLValue accepted self-referential alias cycle")
		}
	})

	sources := []struct {
		name          string
		useAgentsRoot bool
	}{
		{name: "custom_codex_source", useAgentsRoot: false},
		{name: "agents_native_source", useAgentsRoot: true},
	}

	// P1-1: Anchored `! null` and `! ~` separated by bare CR, NEL, LS, or PS
	// line breaks (including empty lines) resolve as literal "null"/"~" and
	// stay disabled 0 -> 0 -> ... -> 0 across both sources and real Codex CLI.
	for _, tc := range []struct {
		label  string
		name   string
		stages []struct {
			stage    string
			manifest []byte
		}
	}{
		{
			label: "bang_null_yaml_line_breaks",
			name:  "null",
			stages: []struct {
				stage    string
				manifest []byte
			}{
				{stage: "str_null_initial", manifest: []byte("---\nname: !!str null\ndescription: ok\n---\nBody\n")},
				{stage: "bare_cr_comments", manifest: []byte("---\nref: &a\r  # one\r  # two\r  ! null\nname: *a\ndescription: ok\n---\nBody\n")},
				{stage: "bare_cr_empty_lines", manifest: []byte("---\nfoo: bar\rref: &a\r\r  # one\r\r  ! null\nname: *a\ndescription: ok\n---\nBody\n")},
				{stage: "nel_line_breaks", manifest: []byte("---\nfoo: bar\u0085ref: &a\u0085  # one\u0085  # two\u0085  ! null\nname: *a\ndescription: ok\n---\nBody\n")},
				{stage: "ls_line_breaks", manifest: []byte("---\nfoo: bar\u2028ref: &a\u2028  # one\u2028  # two\u2028  ! null\nname: *a\ndescription: ok\n---\nBody\n")},
				{stage: "ps_line_breaks", manifest: []byte("---\nfoo: bar\u2029ref: &a\u2029  # one\u2029  # two\u2029  ! null\nname: *a\ndescription: ok\n---\nBody\n")},
				{stage: "str_null_restored", manifest: []byte("---\nname: !!str null\ndescription: ok\n---\nBody\n")},
			},
		},
		{
			label: "bang_tilde_yaml_line_breaks",
			name:  "~",
			stages: []struct {
				stage    string
				manifest []byte
			}{
				{stage: "bang_tilde_initial", manifest: []byte("---\nname: ! ~\ndescription: ok\n---\nBody\n")},
				{stage: "bare_cr_tilde", manifest: []byte("---\nref: &a\r  # one\r  # two\r  ! ~\nname: *a\ndescription: ok\n---\nBody\n")},
				{stage: "nel_ls_ps_tilde", manifest: []byte("---\nfoo: bar\u0085ref: &a\u2028  # one\u2029  ! ~\nname: *a\ndescription: ok\n---\nBody\n")},
				{stage: "bang_tilde_restored", manifest: []byte("---\nname: ! ~\ndescription: ok\n---\nBody\n")},
			},
		},
	} {
		for _, src := range sources {
			t.Run("P1_1/"+tc.label+"/"+src.name, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				rulePrefix := "codex:"
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
					rulePrefix = "user:"
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				skillDir := filepath.Join(skillsRoot, "other-dir")
				if err := os.MkdirAll(skillDir, 0o700); err != nil {
					t.Fatal(err)
				}
				cfg := fmt.Sprintf("[[skills.config]]\nname = %q\nenabled = false\n", rulePrefix+tc.name)
				if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
					t.Fatal(err)
				}
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

				for _, st := range tc.stages {
					if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), st.manifest, 0o600); err != nil {
						t.Fatal(err)
					}
					discovered, err := DiscoverCodexSkills(shared, user)
					if err != nil {
						t.Fatalf("stage %s DiscoverCodexSkills failed: %v", st.stage, err)
					}
					if len(discovered) != 1 || discovered[0].Name != tc.name || discovered[0].Enabled {
						t.Fatalf("stage %s DiscoverCodexSkills = %+v, want disabled %q", st.stage, discovered, tc.name)
					}
					if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
						t.Fatalf("stage %s PrepareCodexHome failed: %v", st.stage, err)
					}
					if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
						t.Fatalf("stage %s projected LinkCount = %d, want 0", st.stage, sum.LinkCount)
					}
					if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
						for _, s := range cliSkills {
							if s.Enabled {
								t.Fatalf("stage %s real Codex CLI leaked %q as enabled: %+v", st.stage, tc.name, s)
							}
						}
					}
				}
			})
		}
	}

	// P1-2: Duplicate flow-map keys (`{foo, foo}`) and invalid explicit scalar
	// tags (`[!!int hi]`) trigger single-quote rewriting inside tagged/anchored
	// block scalars during retry while valid explicit tags (`[!!int 42]`) stay
	// unquoted, staying disabled 0 -> 0 -> 0 under exact CLI source names.
	for _, flowCase := range []struct {
		label    string
		wantName string
		stages   []struct {
			stage    string
			manifest []byte
		}
	}{
		{
			label:    "tagged_block_duplicate_flow_map",
			wantName: "tool: '{foo, foo}'",
			stages: []struct {
				stage    string
				manifest []byte
			}{
				{stage: "literal_initial", manifest: []byte("---\nname: \"tool: '{foo, foo}'\"\ndescription: ok\n---\nBody\n")},
				{stage: "tagged_block_retry", manifest: []byte("---\nname: !!str |-\n  tool: {foo, foo}\ndescription: {a: b}\n---\nBody\n")},
				{stage: "literal_restored", manifest: []byte("---\nname: \"tool: '{foo, foo}'\"\ndescription: ok\n---\nBody\n")},
			},
		},
		{
			label:    "anchored_block_invalid_int_tag",
			wantName: "tool: '[!!int hi]'",
			stages: []struct {
				stage    string
				manifest []byte
			}{
				{stage: "literal_initial", manifest: []byte("---\nname: \"tool: '[!!int hi]'\"\ndescription: ok\n---\nBody\n")},
				{stage: "anchored_block_retry", manifest: []byte("---\nname: &a >-\n  tool: [!!int hi]\ndescription: {a: b}\n---\nBody\n")},
				{stage: "literal_restored", manifest: []byte("---\nname: \"tool: '[!!int hi]'\"\ndescription: ok\n---\nBody\n")},
			},
		},
		{
			label:    "tagged_block_valid_int_tag_unquoted",
			wantName: "tool: [!!int 42]",
			stages: []struct {
				stage    string
				manifest []byte
			}{
				{stage: "literal_initial", manifest: []byte("---\nname: \"tool: [!!int 42]\"\ndescription: ok\n---\nBody\n")},
				{stage: "tagged_block_retry", manifest: []byte("---\nname: !!str |-\n  tool: [!!int 42]\ndescription: {a: b}\n---\nBody\n")},
				{stage: "literal_restored", manifest: []byte("---\nname: \"tool: [!!int 42]\"\ndescription: ok\n---\nBody\n")},
			},
		},
	} {
		for _, src := range sources {
			t.Run("P1_2/"+flowCase.label+"/"+src.name, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				rulePrefix := "codex:"
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
					rulePrefix = "user:"
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				skillDir := filepath.Join(skillsRoot, "flow-block-skill")
				if err := os.MkdirAll(skillDir, 0o700); err != nil {
					t.Fatal(err)
				}
				cfg := fmt.Sprintf("[[skills.config]]\nname = %s\nenabled = false\n", tomlString(rulePrefix+flowCase.wantName))
				if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
					t.Fatal(err)
				}
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

				for _, st := range flowCase.stages {
					if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), st.manifest, 0o600); err != nil {
						t.Fatal(err)
					}
					discovered, err := DiscoverCodexSkills(shared, user)
					if err != nil {
						t.Fatalf("stage %s DiscoverCodexSkills failed: %v", st.stage, err)
					}
					if len(discovered) != 1 || discovered[0].Name != flowCase.wantName || discovered[0].Enabled {
						t.Fatalf("stage %s DiscoverCodexSkills = %+v, want disabled %q", st.stage, discovered, flowCase.wantName)
					}
					if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
						t.Fatalf("stage %s PrepareCodexHome failed: %v", st.stage, err)
					}
					if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
						t.Fatalf("stage %s projected LinkCount = %d, want 0", st.stage, sum.LinkCount)
					}
					if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
						for _, s := range cliSkills {
							if s.Enabled {
								t.Fatalf("stage %s real Codex CLI leaked %q as enabled: %+v", st.stage, flowCase.wantName, s)
							}
						}
					}
				}
			})
		}
	}

	// P2: Single-quoted multiline `name: 'foo\n  tool: {foo, foo}\n  bar'` with
	// `description: {a: b}` placed ahead of 256 `zz-valid-001..256` skills must
	// be rejected (never displacing `zz-valid-256`) across 256 -> 256 -> 256 in
	// both sources and real Codex CLI 0.179.0.
	for _, src := range sources {
		t.Run("P2/squote_dup_flow_map_never_displaces_zz_valid_256/"+src.name, func(t *testing.T) {
			t.Parallel()

			user := t.TempDir()
			shared := filepath.Join(user, "custom-codex")
			target := filepath.Join(user, "context")
			skillsRoot := filepath.Join(shared, "skills")
			if src.useAgentsRoot {
				skillsRoot = filepath.Join(user, ".agents", "skills")
			}
			if err := os.MkdirAll(shared, 0o700); err != nil {
				t.Fatal(err)
			}

			wantNames := make(map[string]bool, maxCodexSkillCatalogEntries)
			for i := 1; i <= maxCodexSkillCatalogEntries; i++ {
				name := fmt.Sprintf("zz-valid-%03d", i)
				wantNames[name] = true
				writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, name), name, "Valid companion skill")
			}

			opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
			badDir := filepath.Join(skillsRoot, "aaa-squote-dup-flow")
			badManifest := []byte("---\nname: 'foo\n  tool: {foo, foo}\n  bar'\ndescription: {a: b}\n---\nBody\n")

			assertExact256 := func(stage string) {
				t.Helper()
				discovered, err := DiscoverCodexSkills(shared, user)
				if err != nil {
					t.Fatalf("stage %s DiscoverCodexSkills failed: %v", stage, err)
				}
				if len(discovered) != maxCodexSkillCatalogEntries {
					t.Fatalf("stage %s DiscoverCodexSkills len = %d, want %d", stage, len(discovered), maxCodexSkillCatalogEntries)
				}
				gotGo := make(map[string]bool, len(discovered))
				for _, sk := range discovered {
					if !wantNames[sk.Name] || !sk.Enabled {
						t.Fatalf("stage %s DiscoverCodexSkills unexpected skill: %+v", stage, sk)
					}
					gotGo[sk.Name] = true
				}
				if len(gotGo) != maxCodexSkillCatalogEntries {
					t.Fatalf("stage %s DiscoverCodexSkills distinct names = %d, want %d", stage, len(gotGo), maxCodexSkillCatalogEntries)
				}
				if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
					t.Fatalf("stage %s PrepareCodexHome failed: %v", stage, err)
				}
				if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != maxCodexSkillCatalogEntries {
					t.Fatalf("stage %s projected LinkCount = %d, want %d", stage, sum.LinkCount, maxCodexSkillCatalogEntries)
				}
				if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
					gotCLI := make(map[string]bool, maxCodexSkillCatalogEntries)
					for _, s := range cliSkills {
						if !s.Enabled {
							continue
						}
						if !wantNames[s.Name] {
							t.Fatalf("stage %s real Codex CLI enabled unexpected skill: %+v", stage, s)
						}
						gotCLI[s.Name] = true
					}
					if len(gotCLI) != maxCodexSkillCatalogEntries {
						t.Fatalf("stage %s real Codex CLI enabled = %d (zz-valid-256=%v), want %d", stage, len(gotCLI), gotCLI["zz-valid-256"], maxCodexSkillCatalogEntries)
					}
				}
			}

			assertExact256("baseline_256")

			if err := os.MkdirAll(badDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(badDir, "SKILL.md"), badManifest, 0o600); err != nil {
				t.Fatal(err)
			}
			assertExact256("with_invalid_squote_dup_flow")

			if err := os.RemoveAll(badDir); err != nil {
				t.Fatal(err)
			}
			assertExact256("after_removing_invalid_squote_dup_flow")
		})
	}
}

// Round 15 P1-1, P1-2, P2: End-to-end and real Codex CLI 0.179.0 regression
// tests for serde_yaml::Value standalone flow tag equivalence (`!!seq`/`!!map`,
// non-Core-Schema `!!binary` scalar stringification, bare `!` style-parsed
// wrapping) and overflowing integer classification (`u128`/`i128` rejection and
// finite `float64` fallback beyond `u128`/`i128`).
func TestCodexSkillRound15StandaloneValueTagsAndIntOverflow(t *testing.T) {
	t.Parallel()

	sources := []struct {
		name          string
		useAgentsRoot bool
	}{
		{name: "custom_codex_source", useAgentsRoot: false},
		{name: "agents_native_source", useAgentsRoot: true},
	}

	r15Cases := []struct {
		label         string
		expr          string
		wantBlockName string
	}{
		{
			label:         "std_seq_tag_dup",
			expr:          `{!!seq [], []}`,
			wantBlockName: `tool: '{!!seq [], []}'`,
		},
		{
			label:         "std_map_tag_dup",
			expr:          `{!!map {}, {}}`,
			wantBlockName: `tool: '{!!map {}, {}}'`,
		},
		{
			label:         "binary_tag_equals_squote_str",
			expr:          `{!!binary 1, '1'}`,
			wantBlockName: `tool: '{!!binary 1, ''1''}'`,
		},
		{
			label:         "binary_tag_equals_dquote_str",
			expr:          `{!!binary 1, "1"}`,
			wantBlockName: `tool: '{!!binary 1, "1"}'`,
		},
		{
			label:         "bare_bang_null_equals_tilde",
			expr:          `{! null, ! ~}`,
			wantBlockName: `tool: '{! null, ! ~}'`,
		},
		{
			label:         "u128_overflow_int_vs_1e20",
			expr:          `{100000000000000000000, 1e20}`,
			wantBlockName: `tool: '{100000000000000000000, 1e20}'`,
		},
		{
			label:         "over_u128_decimal_equals_1e39",
			expr:          `{1000000000000000000000000000000000000000, 1e39}`,
			wantBlockName: `tool: '{1000000000000000000000000000000000000000, 1e39}'`,
		},
	}

	// P1-1 & P1-2: Tagged block scalar `name: !!str |-\n  tool: X` with
	// `description: {a: b}` single-quotes X identically to Codex CLI 0.179.0,
	// keeping disabled count 0 -> 0 -> 0 across both sources.
	for _, rc := range r15Cases {
		for _, src := range sources {
			t.Run("P1/block_disabled/"+rc.label+"/"+src.name, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				rulePrefix := "codex:"
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
					rulePrefix = "user:"
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				skillDir := filepath.Join(skillsRoot, "r15-block-skill")
				if err := os.MkdirAll(skillDir, 0o700); err != nil {
					t.Fatal(err)
				}
				cfg := fmt.Sprintf("[[skills.config]]\nname = %s\nenabled = false\n", tomlString(rulePrefix+rc.wantBlockName))
				if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
					t.Fatal(err)
				}
				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

				literalManifest := []byte(fmt.Sprintf("---\nname: %q\ndescription: ok\n---\nBody\n", rc.wantBlockName))
				retryManifest := []byte(fmt.Sprintf("---\nname: !!str |-\n  tool: %s\ndescription: {a: b}\n---\nBody\n", rc.expr))
				stages := []struct {
					stage    string
					manifest []byte
				}{
					{stage: "literal_initial", manifest: literalManifest},
					{stage: "tagged_block_retry", manifest: retryManifest},
					{stage: "literal_restored", manifest: literalManifest},
				}

				for _, st := range stages {
					if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), st.manifest, 0o600); err != nil {
						t.Fatal(err)
					}
					discovered, err := DiscoverCodexSkills(shared, user)
					if err != nil {
						t.Fatalf("stage %s DiscoverCodexSkills failed: %v", st.stage, err)
					}
					if len(discovered) != 1 || discovered[0].Name != rc.wantBlockName || discovered[0].Enabled {
						t.Fatalf("stage %s DiscoverCodexSkills = %+v, want disabled %q", st.stage, discovered, rc.wantBlockName)
					}
					if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
						t.Fatalf("stage %s PrepareCodexHome failed: %v", st.stage, err)
					}
					if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
						t.Fatalf("stage %s projected LinkCount = %d, want 0", st.stage, sum.LinkCount)
					}
					if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
						for _, s := range cliSkills {
							if s.Enabled {
								t.Fatalf("stage %s real Codex CLI leaked %q as enabled: %+v", st.stage, rc.wantBlockName, s)
							}
						}
					}
				}
			})
		}
	}

	// P2: Single-quoted multiline `name: 'foo\n  tool: X\n  bar'` with
	// `description: {a: b}` placed ahead of 256 `zz-valid-001..256` skills must
	// be rejected (never displacing `zz-valid-256`) across 256 -> 256 -> 256 in
	// both sources and real Codex CLI 0.179.0 for every Round 15 expression.
	for _, rc := range r15Cases {
		for _, src := range sources {
			t.Run("P2/squote_256_no_displacement/"+rc.label+"/"+src.name, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				skillsRoot := filepath.Join(shared, "skills")
				if src.useAgentsRoot {
					skillsRoot = filepath.Join(user, ".agents", "skills")
				}
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}

				wantNames := make(map[string]bool, maxCodexSkillCatalogEntries)
				for i := 1; i <= maxCodexSkillCatalogEntries; i++ {
					name := fmt.Sprintf("zz-valid-%03d", i)
					wantNames[name] = true
					writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, name), name, "Valid companion skill")
				}

				opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
				badDir := filepath.Join(skillsRoot, "aaa-r15-"+rc.label)
				badManifest := []byte(fmt.Sprintf("---\nname: 'foo\n  tool: %s\n  bar'\ndescription: {a: b}\n---\nBody\n", rc.expr))

				assertExact256 := func(stage string) {
					t.Helper()
					discovered, err := DiscoverCodexSkills(shared, user)
					if err != nil {
						t.Fatalf("stage %s DiscoverCodexSkills failed: %v", stage, err)
					}
					if len(discovered) != maxCodexSkillCatalogEntries {
						t.Fatalf("stage %s DiscoverCodexSkills len = %d, want %d", stage, len(discovered), maxCodexSkillCatalogEntries)
					}
					gotGo := make(map[string]bool, len(discovered))
					for _, sk := range discovered {
						if !wantNames[sk.Name] || !sk.Enabled {
							t.Fatalf("stage %s DiscoverCodexSkills unexpected skill: %+v", stage, sk)
						}
						gotGo[sk.Name] = true
					}
					if len(gotGo) != maxCodexSkillCatalogEntries {
						t.Fatalf("stage %s DiscoverCodexSkills distinct names = %d, want %d", stage, len(gotGo), maxCodexSkillCatalogEntries)
					}
					if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
						t.Fatalf("stage %s PrepareCodexHome failed: %v", stage, err)
					}
					if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != maxCodexSkillCatalogEntries {
						t.Fatalf("stage %s projected LinkCount = %d, want %d", stage, sum.LinkCount, maxCodexSkillCatalogEntries)
					}
					if cliSkills, ran := queryRealCodexSkillsIfConfigured(t, user, target); ran {
						gotCLI := make(map[string]bool, maxCodexSkillCatalogEntries)
						for _, s := range cliSkills {
							if !s.Enabled {
								continue
							}
							if !wantNames[s.Name] {
								t.Fatalf("stage %s real Codex CLI enabled unexpected skill: %+v", stage, s)
							}
							gotCLI[s.Name] = true
						}
						if len(gotCLI) != maxCodexSkillCatalogEntries {
							t.Fatalf("stage %s real Codex CLI enabled = %d (zz-valid-256=%v), want %d", stage, len(gotCLI), gotCLI["zz-valid-256"], maxCodexSkillCatalogEntries)
						}
					}
				}

				assertExact256("baseline_256")

				if err := os.MkdirAll(badDir, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(badDir, "SKILL.md"), badManifest, 0o600); err != nil {
					t.Fatal(err)
				}
				assertExact256("with_invalid_r15_squote")

				if err := os.RemoveAll(badDir); err != nil {
					t.Fatal(err)
				}
				assertExact256("after_removing_invalid_r15_squote")
			})
		}
	}
}

func TestCodexSkillScanRealisticAssetHeavyTreesCrossRootDedupAndBounds(t *testing.T) {
	t.Parallel()

	assertNoHostPathLeak := func(t *testing.T, label, home, raw string) {
		t.Helper()
		if strings.Contains(raw, home) || strings.Contains(raw, filepath.Base(home)) {
			t.Fatalf("%s leaked host path %q: %s", label, home, raw)
		}
	}

	t.Run("realistic_asset_heavy_multi_root_and_cross_root_symlinks_succeeds", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")
		codexSkills := filepath.Join(shared, "skills")
		externalLib := filepath.Join(user, ".config", "magpie", "library", "skills")

		// 1) Asset-heavy skill (~1,700 regular files including a 950-file demo icon folder).
		designDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "design-taste-frontend"), "design-taste-frontend", "Design system skill")
		iconsDir := filepath.Join(designDir, "assets", "icons", "demo")
		if err := os.MkdirAll(iconsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 950; i++ {
			if err := os.WriteFile(filepath.Join(iconsDir, fmt.Sprintf("icon-%04d.svg", i)), []byte("<svg/>"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		for g := 0; g < 15; g++ {
			fragDir := filepath.Join(designDir, "assets", "ui", fmt.Sprintf("widget-%02d", g))
			if err := os.MkdirAll(fragDir, 0o700); err != nil {
				t.Fatal(err)
			}
			for f := 0; f < 50; f++ {
				if err := os.WriteFile(filepath.Join(fragDir, fmt.Sprintf("part-%02d.html", f)), []byte("<div/>"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}

		// 2) Skill with deep fixture tree (depth 12) + 700 companion files.
		archifyDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "archify"), "archify", "Architecture atlas")
		javaDeep := filepath.Join(archifyDir, "modules", "code-analysis", "test", "fixtures", "java-basic", "src", "main", "java", "com", "example", "owner")
		if err := os.MkdirAll(javaDeep, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(javaDeep, "App.java"), []byte("class App {}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		testDir := filepath.Join(archifyDir, "modules", "code-analysis", "test")
		for i := 0; i < 700; i++ {
			if err := os.WriteFile(filepath.Join(testDir, fmt.Sprintf("spec-%04d.mjs", i)), []byte("export {};\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}

		// 3) Skill with 600 script corpus files.
		statechartDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "statechart"), "statechart", "Statechart verifier")
		corpusDir := filepath.Join(statechartDir, "scripts", "test", "corpus")
		if err := os.MkdirAll(corpusDir, 0o700); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 600; i++ {
			if err := os.WriteFile(filepath.Join(corpusDir, fmt.Sprintf("case-%04d.ts", i)), []byte("export const ok = true;\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}

		// 4) 185 ordinary skills with hidden .magpie-library + companion references
		// pushing ~/.agents/skills well past the old 4,096 raw-entry limit (~5,000+ entries).
		for i := 1; i <= 185; i++ {
			name := fmt.Sprintf("skill-%03d", i)
			sDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, name), name, "Companion skill "+name)
			if err := os.WriteFile(filepath.Join(sDir, ".magpie-library"), []byte("{}\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			refDir := filepath.Join(sDir, "references")
			if err := os.MkdirAll(refDir, 0o700); err != nil {
				t.Fatal(err)
			}
			for j := 0; j < 10; j++ {
				if err := os.WriteFile(filepath.Join(refDir, fmt.Sprintf("doc-%02d.md", j)), []byte("# ref\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}

		// 5) ~/.codex/skills with 120 cross-root symlinks pointing to ~/.agents/skills/*
		// (including asset-heavy design-taste-frontend and archify), a recovery backup
		// folder with 100 depth-2 skills, and 10 external library symlinks.
		if err := os.MkdirAll(codexSkills, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, heavy := range []string{"design-taste-frontend", "archify", "statechart"} {
			if err := createTestDirectoryLink(filepath.Join(agentsRoot, heavy), filepath.Join(codexSkills, heavy)); err != nil {
				t.Fatal(err)
			}
		}
		for i := 1; i <= 117; i++ {
			name := fmt.Sprintf("skill-%03d", i)
			if err := createTestDirectoryLink(filepath.Join(agentsRoot, name), filepath.Join(codexSkills, name)); err != nil {
				t.Fatal(err)
			}
		}
		recoveryRoot := filepath.Join(codexSkills, "zz-magpie-recovery")
		for i := 1; i <= 100; i++ {
			name := fmt.Sprintf("backup-skill-%03d", i)
			writeSyntheticCodexSkill(t, filepath.Join(recoveryRoot, name), name, "Recovered backup "+name)
		}
		backupDeep := filepath.Join(recoveryRoot, "archify-old", "modules", "code-analysis", "test", "fixtures", "java-basic", "src", "main", "java", "com")
		if err := os.MkdirAll(backupDeep, 0o700); err != nil {
			t.Fatal(err)
		}
		for i := 1; i <= 10; i++ {
			extName := fmt.Sprintf("ext-lib-%02d", i)
			extDir := writeSyntheticCodexSkill(t, filepath.Join(externalLib, extName), extName, "External library skill")
			if err := createTestDirectoryLink(extDir, filepath.Join(codexSkills, extName)); err != nil {
				t.Fatal(err)
			}
		}

		// 6) Enabled plugin skill in ~/.codex/plugins/cache.
		writeSyntheticCodexSkill(t, filepath.Join(shared, "plugins", "cache", "market", "addon", "v1", "skills", "plug-skill"), "plug-skill", "Plugin skill")
		cfg := "[plugins.\"addon@market\"]\nenabled = true\n[[skills.config]]\nname = \"skill-001\"\nenabled = false\n"
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}

		discovered, err := DiscoverCodexSkills(shared, user)
		if err != nil {
			t.Fatalf("DiscoverCodexSkills(realistic asset-heavy tree) failed: %v", err)
		}
		enabledCount := 0
		disabledCount := 0
		for _, s := range discovered {
			if s.Enabled {
				enabledCount++
			} else {
				disabledCount++
			}
		}
		if enabledCount != maxCodexSkillCatalogEntries || disabledCount != 1 {
			t.Fatalf("DiscoverCodexSkills counts = enabled:%d disabled:%d, want %d/1", enabledCount, disabledCount, maxCodexSkillCatalogEntries)
		}

		// Neutral working directory: $HOME/.codex/skills is NOT scanned as a
		// repo root by Codex CLI, so external symlinks there are safely skipped
		// and all enabled skills strictly honor the 256 cap with zero exemptions.
		neutralCwd := t.TempDir()
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user, WorkingDirectory: neutralCwd}
		logs := &captureLogHandler{}
		proj1, err := PrepareCodexHome(target, opts, slog.New(logs))
		if err != nil {
			t.Fatalf("PrepareCodexHome(realistic asset-heavy tree, neutral cwd) failed: %v", err)
		}
		if proj1.SkillDigest == "" {
			t.Fatal("PrepareCodexHome returned empty SkillDigest")
		}
		sum := inspectProjectedCodexSkills(t, target)
		if sum.LinkCount != maxCodexSkillCatalogEntries {
			t.Fatalf("projected LinkCount = %d, want %d", sum.LinkCount, maxCodexSkillCatalogEntries)
		}
		if sum.NameCounts["design-taste-frontend"] != 1 || sum.NameCounts["archify"] != 1 || sum.NameCounts["statechart"] != 1 {
			t.Fatalf("missing expected asset-heavy skills in projection: design=%d archify=%d statechart=%d",
				sum.NameCounts["design-taste-frontend"], sum.NameCounts["archify"], sum.NameCounts["statechart"])
		}
		if sum.NameCounts["skill-001"] != 0 {
			t.Fatal("disabled skill-001 was erroneously projected")
		}
		proj2, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("second PrepareCodexHome failed: %v", err)
		}
		if proj2.SkillDigest != proj1.SkillDigest {
			t.Fatalf("SkillDigest drifted across identical calls: %q != %q", proj2.SkillDigest, proj1.SkillDigest)
		}

		if cliSkills, ran := queryRealCodexSkillsWithCwdIfConfigured(t, user, target, neutralCwd); ran {
			cliEnabled := 0
			for _, s := range cliSkills {
				if s.Name == "skill-001" && s.Enabled {
					t.Fatalf("real Codex CLI enabled disabled skill-001: %+v", s)
				}
				if strings.HasPrefix(s.Name, "ext-lib-") && s.Enabled {
					t.Fatalf("real Codex CLI enabled external symlink under neutral cwd: %+v", s)
				}
				if s.Enabled {
					cliEnabled++
				}
			}
			if cliEnabled != maxCodexSkillCatalogEntries {
				t.Fatalf("real Codex CLI enabled (neutral cwd) = %d, want %d", cliEnabled, maxCodexSkillCatalogEntries)
			}
		}

		// When WorkingDirectory == HOME (or HOME is an enclosing Git repo root),
		// Codex CLI scans $HOME/.codex/skills as scope=repo. Escaping symlinks
		// in ~/.codex/skills MUST fail closed with ErrCodexNativeVisibilityUnsafe.
		homeCwdOpts := CodexHomeOptions{SharedHome: shared, UserHome: user, WorkingDirectory: user}
		if _, err := PrepareCodexHome(target, homeCwdOpts, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(cwd == HOME with external links in ~/.codex/skills) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("cwd == HOME fail-closed left projected links behind: %+v", sum.Links)
		}

		// An empty HOME/.git directory (without HEAD) is NOT a valid Git repo
		// and must not falsely reject ordinary descendant working directories.
		homeGit := filepath.Join(user, ".git")
		homeSubWork := filepath.Join(user, "workspace", "sub")
		if err := os.MkdirAll(homeGit, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(homeSubWork, 0o700); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user, WorkingDirectory: homeSubWork, ProjectRootMarkers: []string{".git"}}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(empty HOME/.git without HEAD) unexpectedly failed: %v", err)
		}

		// Adding HEAD makes HOME/.git a valid Git repository: with .git marker
		// enabled it exposes HOME/.codex/skills and must fail closed, whereas
		// production project_root_markers=[] keeps descendant cwd isolated.
		if err := os.WriteFile(filepath.Join(homeGit, "HEAD"), []byte("ref: refs/heads/main\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user, WorkingDirectory: homeSubWork, ProjectRootMarkers: []string{".git"}}, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(valid HOME/.git enclosing cwd with .git marker) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		// Production mode (project_root_markers=[]) does not walk up to HOME/.git.
		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user, WorkingDirectory: homeSubWork, ProjectRootMarkers: []string{}}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(valid HOME/.git with production project_root_markers=[]) failed: %v", err)
		}
		if cliSkills, ran := queryRealCodexSkillsWithCwdIfConfigured(t, user, target, homeSubWork); ran {
			cliEnabled := 0
			for _, s := range cliSkills {
				if strings.HasPrefix(s.Name, "ext-lib-") && s.Enabled {
					t.Fatalf("real Codex CLI enabled external symlink under project_root_markers=[]: %+v", s)
				}
				if s.Enabled {
					cliEnabled++
				}
			}
			if cliEnabled != maxCodexSkillCatalogEntries {
				t.Fatalf("real Codex CLI enabled (valid HOME/.git, project_root_markers=[]) = %d, want %d", cliEnabled, maxCodexSkillCatalogEntries)
			}
		}
		// A closer valid Git repository boundary under workspace/sub shields HOME/.codex/skills even when .git marker is enabled.
		subGit := filepath.Join(homeSubWork, ".git")
		if err := os.MkdirAll(subGit, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(subGit, "HEAD"), []byte("ref: refs/heads/main\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user, WorkingDirectory: homeSubWork, ProjectRootMarkers: []string{".git"}}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(closer nested valid .git boundary) failed: %v", err)
		}
		if err := os.RemoveAll(subGit); err != nil {
			t.Fatal(err)
		}
		if err := os.RemoveAll(homeGit); err != nil {
			t.Fatal(err)
		}

		// Removing the 10 external symlinks from ~/.codex/skills restores safe
		// cwd == HOME execution with exact 256 enabled skills and zero exemptions.
		for i := 1; i <= 10; i++ {
			if err := os.Remove(filepath.Join(codexSkills, fmt.Sprintf("ext-lib-%02d", i))); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := PrepareCodexHome(target, homeCwdOpts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(cwd == HOME after removing external links) failed: %v", err)
		}
		if cliSkills, ran := queryRealCodexSkillsWithCwdIfConfigured(t, user, target, user); ran {
			cliEnabled := 0
			for _, s := range cliSkills {
				if s.Name == "skill-001" && s.Enabled {
					t.Fatalf("real Codex CLI enabled disabled skill-001 under cwd == HOME: %+v", s)
				}
				if s.Enabled {
					cliEnabled++
				}
			}
			if cliEnabled != maxCodexSkillCatalogEntries {
				t.Fatalf("real Codex CLI enabled (cwd == HOME, zero exemptions) = %d, want %d", cliEnabled, maxCodexSkillCatalogEntries)
			}
		}
	})

	t.Run("nested_single_dir_exceeding_16384_fails_closed_with_sanitized_scope_and_recovers", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		disabledDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "off-skill"), "off-skill", "Disabled")
		hugeDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "huge-skill"), "huge-skill", "Huge nested dir")
		dumpDir := filepath.Join(hugeDir, "assets", "dump")
		if err := os.MkdirAll(dumpDir, 0o700); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < maxCodexSkillNestedDirEntries; i++ {
			if err := os.WriteFile(filepath.Join(dumpDir, fmt.Sprintf("f-%05d.txt", i)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("[[skills.config]]\nname = \"off-skill\"\nenabled = false\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		// Exactly 16,384 files in nested dir succeeds.
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(16384 nested files) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 {
			t.Fatalf("initial LinkCount = %d, want 1", sum.LinkCount)
		}

		// 16,385 files in nested dir fails closed with symbolic scope label and cleans managed links.
		overflowFile := filepath.Join(dumpDir, "overflow.txt")
		if err := os.WriteFile(overflowFile, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		errLogs := &captureLogHandler{}
		_, err := PrepareCodexHome(target, opts, slog.New(errLogs))
		if !errors.Is(err, ErrSkillScanLimitExceeded) {
			t.Fatalf("PrepareCodexHome(16385 nested files) err = %v, want ErrSkillScanLimitExceeded", err)
		}
		if !strings.Contains(err.Error(), fmt.Sprintf("%d entries in ~/.agents/skills", maxCodexSkillNestedDirEntries)) {
			t.Fatalf("nested dir limit error missing static symbolic scope: %v", err)
		}
		for _, forbidden := range []string{"huge-skill", "dump"} {
			if strings.Contains(err.Error(), forbidden) {
				t.Fatalf("nested dir limit error leaked subdir name %q: %v", forbidden, err)
			}
			for _, rec := range errLogs.records {
				if strings.Contains(fmt.Sprint(rec), forbidden) {
					t.Fatalf("nested dir limit log leaked subdir name %q: %+v", forbidden, rec)
				}
			}
		}
		assertNoHostPathLeak(t, "nested dir limit error", user, err.Error())
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("stale links survived nested dir limit failure: %+v", sum.Links)
		}
		if rules := decodeProjectedSkillConfigs(t, target); !hasDisabledPathRule(rules, filepath.Join(disabledDir, "SKILL.md")) {
			t.Fatalf("nested dir limit failure stripped disable rule: %+v", rules)
		}

		// Removing overflow file recovers cleanly.
		if err := os.Remove(overflowFile); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome recovery after nested dir overflow failed: %v", err)
		}
	})

	t.Run("total_dirs_exceeding_8192_fails_closed_with_sanitized_scope_and_recovers", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "good-skill"), "good-skill", "Good")
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("initial PrepareCodexHome failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 {
			t.Fatalf("initial LinkCount = %d, want 1", sum.LinkCount)
		}

		// Create 4 buckets x 2,050 empty subdirs = 8,200 dirs (> MaxCodexSkillScanDirs 8192),
		// staying far below per-dir entry limits and total entry limits.
		wideRoot := filepath.Join(agentsRoot, "wide-tree")
		for b := 0; b < 4; b++ {
			bucket := filepath.Join(wideRoot, fmt.Sprintf("b%d", b))
			if err := os.MkdirAll(bucket, 0o700); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 2050; i++ {
				if err := os.Mkdir(filepath.Join(bucket, fmt.Sprintf("d%04d", i)), 0o700); err != nil {
					t.Fatal(err)
				}
			}
		}

		errLogs := &captureLogHandler{}
		_, err := PrepareCodexHome(target, opts, slog.New(errLogs))
		if !errors.Is(err, ErrSkillScanLimitExceeded) {
			t.Fatalf("PrepareCodexHome(>8192 dirs) err = %v, want ErrSkillScanLimitExceeded", err)
		}
		if !strings.Contains(err.Error(), fmt.Sprintf("%d directories in ~/.agents/skills", MaxCodexSkillScanDirs)) {
			t.Fatalf("dir limit error = %q, want directory cap and static symbolic scope", err)
		}
		if strings.Contains(err.Error(), "wide-tree") {
			t.Fatalf("dir limit error leaked subdir name: %v", err)
		}
		assertNoHostPathLeak(t, "dir limit error", user, err.Error())
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("stale links survived dir limit failure: %+v", sum.Links)
		}

		// Removing one bucket brings dirs back below 8,192 and recovers.
		if err := os.RemoveAll(filepath.Join(wideRoot, "b3")); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome recovery after pruning dirs failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 {
			t.Fatalf("recovered LinkCount = %d, want 1", sum.LinkCount)
		}
	})

	t.Run("total_entries_exceeding_65536_fails_closed_with_sanitized_scope_and_recovers", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "good-skill"), "good-skill", "Good")
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("initial PrepareCodexHome failed: %v", err)
		}

		// 5 nested buckets x 13,200 files = 66,000 total entries (> 65,536),
		// with each individual bucket below maxCodexSkillNestedDirEntries (16,384)
		// and only 8 total directories.
		manyRoot := filepath.Join(agentsRoot, "many-files")
		for b := 0; b < 5; b++ {
			bucket := filepath.Join(manyRoot, fmt.Sprintf("b%d", b))
			if err := os.MkdirAll(bucket, 0o700); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 13200; i++ {
				if err := os.WriteFile(filepath.Join(bucket, fmt.Sprintf("f%05d", i)), nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}

		errLogs := &captureLogHandler{}
		_, err := PrepareCodexHome(target, opts, slog.New(errLogs))
		if !errors.Is(err, ErrSkillScanLimitExceeded) {
			t.Fatalf("PrepareCodexHome(>65536 total entries) err = %v, want ErrSkillScanLimitExceeded", err)
		}
		if !strings.Contains(err.Error(), fmt.Sprintf("%d total entries in ~/.agents/skills", MaxCodexSkillTotalScanEntries)) {
			t.Fatalf("total entries limit error = %q, want total-entry cap and static symbolic scope", err)
		}
		if strings.Contains(err.Error(), "many-files") {
			t.Fatalf("total entries limit error leaked subdir name: %v", err)
		}
		assertNoHostPathLeak(t, "total entries limit error", user, err.Error())
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("stale links survived total entries failure: %+v", sum.Links)
		}

		if err := os.RemoveAll(filepath.Join(manyRoot, "b4")); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome recovery after pruning entries failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 {
			t.Fatalf("recovered LinkCount = %d, want 1", sum.LinkCount)
		}
	})

	t.Run("projected_nested_skill_depth_shift_eloop_fails_closed_and_recovers", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX relative symlink ELOOP fixture")
		}

		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		nestedParent := writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "g1", "g2", "nested-parent"), "nested-parent", "Nested parent")
		s4 := filepath.Join(nestedParent, "s1", "s2", "s3", "s4")
		if err := os.MkdirAll(s4, 0o700); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("initial PrepareCodexHome failed: %v", err)
		}
		loopA := filepath.Join(s4, "loop-a")
		loopB := filepath.Join(s4, "loop-b")
		if err := os.Symlink("loop-b", loopA); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("loop-a", loopB); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(depth-shifted ELOOP) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("depth-shifted ELOOP left projected links behind: %+v", sum.Links)
		}
		if err := os.Remove(loopA); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(loopB); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome recovery after depth-shifted ELOOP failed: %v", err)
		}
	})

	t.Run("claude_and_harness_limit_errors_include_symbolic_root_without_host_path_leak", func(t *testing.T) {
		t.Parallel()

		home := t.TempDir()
		claudeSkills := filepath.Join(home, ".claude", "skills")
		cursorSkills := filepath.Join(home, ".cursor", "skills")
		platformSkills := filepath.Join(home, "platform-skills")
		for _, dir := range []string{claudeSkills, cursorSkills, platformSkills} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < MaxCodexSkillScanEntries+2; i++ {
				if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf(".h-%04d", i)), nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}

		_, claudeErr := DiscoverClaudeSkills(filepath.Join(home, ".claude"))
		if !errors.Is(claudeErr, ErrSkillScanLimitExceeded) || !strings.Contains(claudeErr.Error(), "~/.claude/skills") {
			t.Fatalf("DiscoverClaudeSkills err = %v, want ErrSkillScanLimitExceeded with ~/.claude/skills", claudeErr)
		}
		assertNoHostPathLeak(t, "DiscoverClaudeSkills", home, claudeErr.Error())

		_, syncErr := SyncClaudeSkills(filepath.Join(home, "claude-runtime"), filepath.Join(home, ".claude"), platformSkills)
		if !errors.Is(syncErr, ErrSkillScanLimitExceeded) || !strings.Contains(syncErr.Error(), "platform skills") {
			t.Fatalf("SyncClaudeSkills err = %v, want ErrSkillScanLimitExceeded with platform skills", syncErr)
		}
		assertNoHostPathLeak(t, "SyncClaudeSkills", home, syncErr.Error())

		_, cursorErr := DiscoverHarnessSkills("cursor", home, "")
		if !errors.Is(cursorErr, ErrSkillScanLimitExceeded) || !strings.Contains(cursorErr.Error(), "~/.cursor/skills") {
			t.Fatalf("DiscoverHarnessSkills(cursor) err = %v, want ErrSkillScanLimitExceeded with ~/.cursor/skills", cursorErr)
		}
		assertNoHostPathLeak(t, "DiscoverHarnessSkills", home, cursorErr.Error())
	})
}

func TestCodexSkillRound2BlindReviewRegressions(t *testing.T) {
	t.Parallel()

	// P1-1: Windows NTFS junctions (ModeIrregular / IO_REPARSE_TAG_MOUNT_POINT)
	// and POSIX directory symlinks at both Phase 1 (native root) and Phase 2
	// (depth-3 skill P containing s1/s2/s3/s4/J at projected depth 6) must be
	// resolved and boundary-checked instead of skipped.
	t.Run("P1_1/directory_links_and_windows_junctions_validated_in_phase1_and_phase2", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")
		outside := t.TempDir()
		outsideSkill := writeSyntheticCodexSkill(t, filepath.Join(outside, "ext-evil"), "ext-evil", "External skill")
		internalHidden := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "internal-off"), "internal-off", "Internal disabled")

		parentP := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "g1", "g2", "P"), "parent-p", "Depth-3 parent")
		s4 := filepath.Join(parentP, "s1", "s2", "s3", "s4")
		if err := os.MkdirAll(s4, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("[[skills.config]]\nname = \"internal-off\"\nenabled = false\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		// Phase 2: junction/link J at projected depth 6 pointing outside fails closed.
		linkJ := filepath.Join(s4, "J")
		if err := createTestDirectoryLink(outsideSkill, linkJ); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(projected depth-6 external link/junction) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("projected depth-6 external link left links behind: %+v", sum.Links)
		}

		// Replace J with a link to an internal disabled skill -> succeeds and suppresses it.
		if err := os.Remove(linkJ); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(internalHidden, linkJ); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(projected depth-6 internal link) failed: %v", err)
		}
		if rules := decodeProjectedSkillConfigs(t, target); !hasDisabledPathRule(rules, filepath.Join(internalHidden, "SKILL.md")) {
			t.Fatalf("internal disabled skill linked at projected depth 6 was not suppressed: %+v", rules)
		}
		if err := os.Remove(linkJ); err != nil {
			t.Fatal(err)
		}

		// Phase 1: direct external link/junction inside ~/.agents/skills fails closed.
		directLink := filepath.Join(agentsRoot, "direct-ext")
		if err := createTestDirectoryLink(outsideSkill, directLink); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(Phase 1 direct external link/junction) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if err := os.Remove(directLink); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome recovery after removing external link failed: %v", err)
		}
	})

	// P1-2: On case-insensitive filesystems (APFS/NTFS), depth-6 skill f
	// containing depth-7 DirCase/SKILL.md (omitting name) reached via depth-1
	// lowercase alias 00-alias -> a/b/c/d/e/f/dircase must upgrade to true disk
	// name "DirCase" BEFORE rule evaluation so user:DirCase disables it.
	t.Run("P1_2/depth7_case_alias_upgrades_true_disk_name_before_rule_evaluation", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX relative symlink case-alias fixture")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		depth6Dir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "a", "b", "c", "d", "e", "f"), "depth6-f", "Depth 6 parent")
		dirCase := filepath.Join(depth6Dir, "DirCase")
		if err := os.MkdirAll(dirCase, 0o700); err != nil {
			t.Fatal(err)
		}
		infoUpper, errU := os.Stat(dirCase)
		infoLower, errL := os.Stat(filepath.Join(depth6Dir, "dircase"))
		if errU != nil || errL != nil || !os.SameFile(infoUpper, infoLower) {
			t.Skip("filesystem is case-sensitive")
		}
		if err := os.WriteFile(filepath.Join(dirCase, "SKILL.md"), []byte("---\ndescription: Depth 7 omitted name DirCase\n---\nBody\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join("a", "b", "c", "d", "e", "f", "dircase"), filepath.Join(agentsRoot, "00-alias")); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("[[skills.config]]\nname = \"user:DirCase\"\nenabled = false\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		discovered, err := DiscoverCodexSkills(shared, user)
		if err != nil {
			t.Fatalf("DiscoverCodexSkills failed: %v", err)
		}
		foundDirCase := false
		for _, s := range discovered {
			if strings.EqualFold(s.Name, "DirCase") {
				foundDirCase = true
				if s.Name != "DirCase" || s.Enabled {
					t.Fatalf("depth-7 alias skill = %+v, want Name=DirCase Enabled=false", s)
				}
			}
		}
		if !foundDirCase {
			t.Fatalf("DirCase not found in DiscoverCodexSkills: %+v", discovered)
		}

		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome failed: %v", err)
		}
		sum := inspectProjectedCodexSkills(t, target)
		if sum.LinkCount != 1 || sum.NameCounts["depth6-f"] != 1 || sum.NameCounts["DirCase"] != 0 || sum.NameCounts["dircase"] != 0 {
			t.Fatalf("projected = %+v, want only depth6-f", sum)
		}
		rules := decodeProjectedSkillConfigs(t, target)
		agentsCanonical, evalErr := filepath.EvalSymlinks(agentsRoot)
		if evalErr != nil {
			t.Fatal(evalErr)
		}
		wantTrueDisk := filepath.Clean(filepath.Join(agentsCanonical, "a", "b", "c", "d", "e", "f", "DirCase", "SKILL.md"))
		wantAlias := filepath.Clean(filepath.Join(agentsCanonical, "00-alias", "SKILL.md"))
		sawTrueDisk, sawAlias := false, false
		for _, rule := range rules {
			if rule.Enabled != nil && !*rule.Enabled {
				if filepath.Clean(rule.Path) == wantTrueDisk {
					sawTrueDisk = true
				}
				if filepath.Clean(rule.Path) == wantAlias {
					sawAlias = true
				}
			}
		}
		if !sawTrueDisk || !sawAlias {
			t.Fatalf("expected both true disk path (%q=%v) and alias path (%q=%v) suppressed: %+v", wantTrueDisk, sawTrueDisk, wantAlias, sawAlias, rules)
		}
		if cliSkills, ran := queryRealCodexSkillsWithCwdIfConfigured(t, user, target, t.TempDir()); ran {
			foundF := false
			for _, s := range cliSkills {
				if s.Name == "depth6-f" && s.Enabled {
					foundF = true
				}
				if strings.EqualFold(s.Name, "DirCase") && s.Enabled {
					t.Fatalf("real Codex CLI left depth-7 alias DirCase enabled: %+v", s)
				}
			}
			if !foundF {
				t.Fatalf("real Codex CLI missing depth6-f: %+v", cliSkills)
			}
		}
	})

	// P1-3: Codex CLI sorted BFS caps each root at 20,000 entries, 2,000 dirs,
	// and ~4 MiB response bytes. PrepareCodexHome must fail closed when
	// projected skills would be silently truncated, and pass with exact real
	// Codex CLI set match when heavy files sit below depth 1.
	t.Run("P1_3/codex_cli_sorted_bfs_reachability_fail_closed_and_positive_control", func(t *testing.T) {
		t.Parallel()

		// Subcase A: 2 depth-1 skills each with 12,000 0-* files before SKILL.md
		// (24,004 total entries <= 65,536, each dir <= 16,384, short base path
		// so 20,000 entries < 4 MiB and genuinely hits Codex CLI's 20,000
		// per-root sorted-BFS entry cap before the 2nd skill).
		user, mkErr := os.MkdirTemp("", "e-")
		if mkErr != nil {
			t.Fatal(mkErr)
		}
		t.Cleanup(func() { _ = os.RemoveAll(user) })
		shared := filepath.Join(user, "s")
		target := filepath.Join(user, "c")
		skillsRoot := filepath.Join(shared, "skills")
		skillA := writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, "skill-a"), "skill-a", "First heavy skill")
		skillB := writeSyntheticCodexSkill(t, filepath.Join(skillsRoot, "skill-b"), "skill-b", "Second heavy skill")
		for i := 0; i < 12000; i++ {
			name := fmt.Sprintf("0-%05d.dat", i)
			if err := os.WriteFile(filepath.Join(skillA, name), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(skillB, name), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
		_, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if !errors.Is(err, ErrSkillScanLimitExceeded) || !strings.Contains(err.Error(), fmt.Sprintf("exceeds %d Codex CLI entries", codexCLIMaxEntriesPerRoot)) {
			t.Fatalf("PrepareCodexHome(2x12000 0-* depth-1 files) err = %v, want entry-limit ErrSkillScanLimitExceeded", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("BFS truncation fail-closed left projected links behind: %+v", sum.Links)
		}

		// Subcase B (percent-encoded UTF-8 PathUri byte cap): 2 depth-1 skills
		// each with 3,500 files carrying 60 CJK chars (7,000 entries << 20,000,
		// raw UTF-8 < 4 MiB, but percent-encoded file:// PathUri + 64 exceeds
		// 4 MiB and truncates in Codex CLI).
		userZH := t.TempDir()
		sharedZH := filepath.Join(userZH, "custom-codex")
		targetZH := filepath.Join(userZH, "context")
		zhA := writeSyntheticCodexSkill(t, filepath.Join(sharedZH, "skills", "skill-a"), "skill-a", "Wide UTF-8 A")
		zhB := writeSyntheticCodexSkill(t, filepath.Join(sharedZH, "skills", "skill-b"), "skill-b", "Wide UTF-8 B")
		zhPad := strings.Repeat("\u4e2d", 60)
		for i := 0; i < 3500; i++ {
			name := fmt.Sprintf("0-%04d-%s", i, zhPad)
			if err := os.WriteFile(filepath.Join(zhA, name), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(zhB, name), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		_, zhErr := PrepareCodexHome(targetZH, CodexHomeOptions{SharedHome: sharedZH, UserHome: userZH}, slog.New(&captureLogHandler{}))
		if !errors.Is(zhErr, ErrSkillScanLimitExceeded) || !strings.Contains(zhErr.Error(), "exceeds Codex CLI response byte budget") {
			t.Fatalf("PrepareCodexHome(2x3500 60-CJK filenames >4MiB PathUri) err = %v, want response-byte-budget ErrSkillScanLimitExceeded", zhErr)
		}

		// Subcase C (ASCII no-false-reject): 2 depth-1 skills each with 6,500
		// 100-byte ASCII filenames (13,000 entries < 20,000). Use a compact
		// temp root normalized to a realistic ~78-byte home path so the real
		// PathUri + 64 total stays ~3.63 MiB (< 4 MiB) while the legacy
		// raw-path + 128 formula would have falsely rejected at ~4.34 MiB.
		userASCII, err := os.MkdirTemp("", "cs-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(userASCII) })
		sharedASCII := filepath.Join(userASCII, "s")
		targetName := "c"
		if resolvedBase, rErr := resolveRealDirPath(userASCII); rErr == nil && len(resolvedBase)+2 < 78 {
			targetName = strings.Repeat("c", 78-len(resolvedBase)-1)
		}
		targetASCII := filepath.Join(userASCII, targetName)
		ascA := writeSyntheticCodexSkill(t, filepath.Join(sharedASCII, "skills", "skill-a"), "skill-a", "ASCII 100B A")
		ascB := writeSyntheticCodexSkill(t, filepath.Join(sharedASCII, "skills", "skill-b"), "skill-b", "ASCII 100B B")
		ascPad := strings.Repeat("a", 92)
		for i := 0; i < 6500; i++ {
			name := fmt.Sprintf("0-%05d-%s", i, ascPad)
			if err := os.WriteFile(filepath.Join(ascA, name), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(ascB, name), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if _, ascErr := PrepareCodexHome(targetASCII, CodexHomeOptions{SharedHome: sharedASCII, UserHome: userASCII}, slog.New(&captureLogHandler{})); ascErr != nil {
			t.Fatalf("PrepareCodexHome(13000 100B ASCII filenames <4MiB PathUri) falsely rejected: %v", ascErr)
		}
		if cliSkills, ran := queryRealCodexSkillsWithCwdIfConfigured(t, userASCII, targetASCII, t.TempDir()); ran {
			var enabledNames []string
			for _, s := range cliSkills {
				if s.Enabled {
					enabledNames = append(enabledNames, s.Name)
				}
			}
			slices.Sort(enabledNames)
			want := []string{"skill-a", "skill-b"}
			if !slices.Equal(enabledNames, want) {
				t.Fatalf("real Codex CLI (13000 100B ASCII) exact enabled set = %v, want %v", enabledNames, want)
			}
		}

		// Subcase D (2,000 directories cap): 2,000 distinct empty preserved
		// subdirs in CODEX_HOME/skills sorting before linger-local-* (entries
		// ~2,003 << 20,000, bytes << 4 MiB) MUST hit the 2,000 dir limit.
		userDirs := t.TempDir()
		sharedDirs := filepath.Join(userDirs, "custom-codex")
		targetDirs := filepath.Join(userDirs, "context")
		writeSyntheticCodexSkill(t, filepath.Join(sharedDirs, "skills", "skill-a"), "skill-a", "Blocked by 2000 dirs")
		for i := 0; i < codexCLIMaxDirsPerRoot; i++ {
			if err := os.MkdirAll(filepath.Join(targetDirs, "skills", fmt.Sprintf("00-dir-%04d", i)), 0o700); err != nil {
				t.Fatal(err)
			}
		}
		_, dirsErr := PrepareCodexHome(targetDirs, CodexHomeOptions{SharedHome: sharedDirs, UserHome: userDirs}, slog.New(&captureLogHandler{}))
		if !errors.Is(dirsErr, ErrSkillScanLimitExceeded) || !strings.Contains(dirsErr.Error(), fmt.Sprintf("exceeds %d Codex CLI directories", codexCLIMaxDirsPerRoot)) {
			t.Fatalf("PrepareCodexHome(2000 preserved dirs ahead of managed link) err = %v, want dir-limit ErrSkillScanLimitExceeded", dirsErr)
		}

		// Subcase C (positive control): placing the same 2x12,000 0-* files
		// inside depth-2 assets/ subdirs keeps both depth-1 SKILL.md manifests
		// reachable early in sorted BFS and real Codex CLI loads the exact set.
		userOK := t.TempDir()
		sharedOK := filepath.Join(userOK, "custom-codex")
		targetOK := filepath.Join(userOK, "context")
		okA := writeSyntheticCodexSkill(t, filepath.Join(sharedOK, "skills", "skill-a"), "skill-a", "Nested assets A")
		okB := writeSyntheticCodexSkill(t, filepath.Join(sharedOK, "skills", "skill-b"), "skill-b", "Nested assets B")
		assetsA := filepath.Join(okA, "assets")
		assetsB := filepath.Join(okB, "assets")
		if err := os.MkdirAll(assetsA, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(assetsB, 0o700); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 12000; i++ {
			name := fmt.Sprintf("0-%05d.dat", i)
			if err := os.WriteFile(filepath.Join(assetsA, name), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(assetsB, name), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := PrepareCodexHome(targetOK, CodexHomeOptions{SharedHome: sharedOK, UserHome: userOK}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(2x12000 depth-2 assets positive control) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, targetOK); sum.LinkCount != 2 || sum.NameCounts["skill-a"] != 1 || sum.NameCounts["skill-b"] != 1 {
			t.Fatalf("positive control projected = %+v, want skill-a and skill-b", sum)
		}
		if cliSkills, ran := queryRealCodexSkillsWithCwdIfConfigured(t, userOK, targetOK, t.TempDir()); ran {
			var enabledNames []string
			for _, s := range cliSkills {
				if s.Enabled {
					enabledNames = append(enabledNames, s.Name)
				}
			}
			slices.Sort(enabledNames)
			want := []string{"skill-a", "skill-b"}
			if !slices.Equal(enabledNames, want) {
				t.Fatalf("real Codex CLI exact enabled set = %v, want %v", enabledNames, want)
			}
		}
	})

	// P1-5: Many symlinks pointing to one 64 KiB disabled skill must reuse the
	// cached physical manifest read and O(1) dedup without I/O or O(N^2) DoS,
	// and fail closed when emitted suppression rules exceed maxCodexProjectedSkillRules.
	t.Run("P1_5/multi_symlink_fanin_cached_dedup_and_bounded_config_rules", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "good-ok"), "good-ok", "Enabled skill")
		heavyOffDir := filepath.Join(agentsRoot, "heavy-off")
		if err := os.MkdirAll(heavyOffDir, 0o700); err != nil {
			t.Fatal(err)
		}
		manifest64K := "---\nname: heavy-off\ndescription: Large disabled skill\n---\n" + strings.Repeat("a", 63*1024)
		if err := os.WriteFile(filepath.Join(heavyOffDir, "SKILL.md"), []byte(manifest64K), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("[[skills.config]]\nname = \"heavy-off\"\nenabled = false\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		// 1,000 symlinks across 4 buckets -> succeeds fast with O(1) dedup.
		for b := 0; b < 4; b++ {
			bucket := filepath.Join(agentsRoot, fmt.Sprintf("fan-%d", b))
			if err := os.MkdirAll(bucket, 0o700); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 250; i++ {
				if err := createTestDirectoryLink(heavyOffDir, filepath.Join(bucket, fmt.Sprintf("l-%04d", i))); err != nil {
					t.Fatal(err)
				}
			}
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(1000 fan-in symlinks) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 || sum.NameCounts["good-ok"] != 1 {
			t.Fatalf("projected(1000 fan-in) = %+v, want only good-ok", sum)
		}

		// Expand past maxCodexProjectedSkillRules (4096) -> DiscoverCodexSkills
		// stays fast (cached manifest + O(1) dedup), while PrepareCodexHome
		// fails closed with ErrCodexConfigLimitExceeded and cleans up links.
		for b := 0; b < 4; b++ {
			bucket := filepath.Join(agentsRoot, fmt.Sprintf("fan-%d", b))
			for i := 250; i < 1050; i++ {
				if err := createTestDirectoryLink(heavyOffDir, filepath.Join(bucket, fmt.Sprintf("l-%04d", i))); err != nil {
					t.Fatal(err)
				}
			}
		}
		discovered, err := DiscoverCodexSkills(shared, user)
		if err != nil {
			t.Fatalf("DiscoverCodexSkills(4200 fan-in symlinks) failed: %v", err)
		}
		if len(discovered) != 2 {
			t.Fatalf("DiscoverCodexSkills count = %d, want 2 (good-ok + disabled heavy-off)", len(discovered))
		}
		_, err = PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if !errors.Is(err, ErrCodexConfigLimitExceeded) {
			t.Fatalf("PrepareCodexHome(4200 suppressed fan-in rules) err = %v, want ErrCodexConfigLimitExceeded", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("config rule limit failure left projected links behind: %+v", sum.Links)
		}
	})

	// P2-1: Unifying user path rules AFTER Phase 2 keeps rule count and
	// SkillDigest completely invariant across alias casing flips inside a
	// depth-6 projected skill.
	t.Run("P2_1/phase2_depth7_alias_case_flip_keeps_identical_rules_and_skill_digest", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX relative symlink case-alias fixture")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")

		depth6F := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "a", "b", "c", "d", "e", "f"), "depth6-f", "Depth 6 parent")
		dirCase := writeSyntheticCodexSkill(t, filepath.Join(depth6F, "DirCase"), "dir-case", "Depth 7 child")
		infoUpper, errU := os.Stat(dirCase)
		infoLower, errL := os.Stat(filepath.Join(depth6F, "dircase"))
		if errU != nil || errL != nil || !os.SameFile(infoUpper, infoLower) {
			t.Skip("filesystem is case-sensitive")
		}
		alias := filepath.Join(depth6F, "00-alias")
		if err := os.Symlink("dircase", alias); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		cfg := "[[skills.config]]\npath = \"~/.agents/skills/a/b/c/d/e/f/00-alias/SKILL.md\"\nenabled = false\n"
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		projLower, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(00-alias -> dircase) failed: %v", err)
		}
		rulesLower := decodeProjectedSkillConfigs(t, target)

		if err := os.Remove(alias); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("DirCase", alias); err != nil {
			t.Fatal(err)
		}
		projUpper, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(00-alias -> DirCase) failed: %v", err)
		}
		rulesUpper := decodeProjectedSkillConfigs(t, target)

		if len(rulesLower) != len(rulesUpper) || len(rulesLower) != 1 {
			t.Fatalf("rule counts drifted across alias case flip: lower=%+v upper=%+v, want 1 unified rule", rulesLower, rulesUpper)
		}
		agentsCanonical, evalErr := filepath.EvalSymlinks(agentsRoot)
		if evalErr != nil {
			t.Fatal(evalErr)
		}
		wantRulePath := filepath.Clean(filepath.Join(agentsCanonical, "a", "b", "c", "d", "e", "f", "DirCase", "SKILL.md"))
		for label, rules := range map[string][]codexSkillConfigEntry{"lower": rulesLower, "upper": rulesUpper} {
			r := rules[0]
			if filepath.Clean(r.Path) != wantRulePath || r.Name != "" || r.Enabled == nil || *r.Enabled {
				t.Fatalf("%s unified rule = %+v, want exact path=%q name=\"\" enabled=false", label, r, wantRulePath)
			}
		}
		if projLower.SkillDigest != projUpper.SkillDigest {
			t.Fatalf("SkillDigest drifted across Phase-2 alias case flip: lower=%q upper=%q", projLower.SkillDigest, projUpper.SkillDigest)
		}
	})

	// P2-2: Projected depth-6 SKILL.md self-loop (ELOOP), symlink to unreadable
	// target (EACCES), and regular chmod-000 SKILL.md must fail closed while
	// genuinely dangling ENOENT symlinks are skipped cleanly.
	t.Run("P2_2/projected_depth6_skill_md_eloop_and_eacces_fail_closed", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX symlink/chmod ELOOP and EACCES fixture")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		parentP := writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "a", "P"), "parent-p", "Depth-2 parent")
		s5 := filepath.Join(parentP, "s1", "s2", "s3", "s4", "s5")
		if err := os.MkdirAll(s5, 0o700); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		// 1) Self-loop SKILL.md -> SKILL.md (ELOOP) at projected depth 6 fails closed.
		manifest := filepath.Join(s5, "SKILL.md")
		if err := os.Symlink("SKILL.md", manifest); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(depth-6 SKILL.md self-loop) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if err := os.Remove(manifest); err != nil {
			t.Fatal(err)
		}

		// 2) Dangling SKILL.md -> nonexistent (ENOENT) succeeds cleanly.
		if err := os.Symlink("nonexistent-target.md", manifest); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(depth-6 dangling SKILL.md) failed: %v", err)
		}
		if err := os.Remove(manifest); err != nil {
			t.Fatal(err)
		}

		// 3) Permission-denied symlink target and chmod-000 regular SKILL.md fail closed.
		if os.Geteuid() != 0 {
			secretDir := filepath.Join(user, "secret-dir")
			if err := os.MkdirAll(secretDir, 0o700); err != nil {
				t.Fatal(err)
			}
			secretTarget := filepath.Join(secretDir, "target.md")
			if err := os.WriteFile(secretTarget, []byte("---\nname: s\ndescription: d\n---\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(secretTarget, manifest); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(secretDir, 0o000); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(secretDir, 0o700) })

			_, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
			if !errors.Is(err, ErrSkillDirectoryUnreadable) {
				t.Fatalf("PrepareCodexHome(depth-6 SKILL.md symlink EACCES) err = %v, want ErrSkillDirectoryUnreadable", err)
			}
			if strings.Contains(err.Error(), user) {
				t.Fatalf("EACCES error leaked host path: %v", err)
			}
			if err := os.Chmod(secretDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(manifest); err != nil {
				t.Fatal(err)
			}

			// Regular chmod-000 SKILL.md at projected depth 6.
			if err := os.WriteFile(manifest, []byte("---\nname: r\ndescription: d\n---\n"), 0o000); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(manifest, 0o600) })
			_, regErr := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
			if !errors.Is(regErr, ErrSkillDirectoryUnreadable) {
				t.Fatalf("PrepareCodexHome(depth-6 regular chmod-000 SKILL.md) err = %v, want ErrSkillDirectoryUnreadable", regErr)
			}
			if strings.Contains(regErr.Error(), user) {
				t.Fatalf("regular EACCES error leaked host path: %v", regErr)
			}
		}
	})

	// P2-3: Depth-2 skill P containing 4,095 empty subdirectories (4,098 unique
	// physical directories total) must succeed without Phase 2 double-counting
	// the cached directories to 8,194 > 8,192.
	t.Run("P2_3/phase2_reuses_scanned_dirs_without_double_counting_4095_subdirs", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		parentP := writeSyntheticCodexSkill(t, filepath.Join(user, ".agents", "skills", "a", "P"), "parent-p", "Depth-2 skill with 4095 empty subdirs")
		for i := 0; i < 4095; i++ {
			if err := os.Mkdir(filepath.Join(parentP, fmt.Sprintf("d-%04d", i)), 0o700); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		if _, err := DiscoverCodexSkills(shared, user); err != nil {
			t.Fatalf("DiscoverCodexSkills(depth-2 skill with 4095 empty subdirs) failed: %v", err)
		}
		if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(depth-2 skill with 4095 empty subdirs) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 || sum.NameCounts["parent-p"] != 1 {
			t.Fatalf("projected = %+v, want parent-p", sum)
		}
	})

	// P2-4: Errors and logs must never expose raw user subdir names, control-char
	// plugin names, or absolute host paths in Claude non-permission PathErrors.
	t.Run("P2_4/error_and_log_sanitization_for_subdirs_plugins_and_claude_patherror", func(t *testing.T) {
		t.Parallel()

		home := t.TempDir()
		shared := filepath.Join(home, ".codex")
		target := filepath.Join(home, "context")

		// 1) Plugin name with ASCII/Unicode C1 control chars rejected by safeSkillComponent;
		// legitimate plugin cache overflow uses static "Codex plugin cache" without plugin name.
		if safeSkillComponent("bad\nplugin") || safeSkillComponent("bad\rplugin") || safeSkillComponent("bad\x00plugin") ||
			safeSkillComponent("bad\u0085plugin") || safeSkillComponent("bad\u009bplugin") {
			t.Fatal("safeSkillComponent accepted control characters")
		}
		pluginDir := filepath.Join(shared, "plugins", "cache", "secret-mkt", "secret-plug")
		if err := os.MkdirAll(pluginDir, 0o700); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < MaxCodexSkillScanEntries+2; i++ {
			if err := os.WriteFile(filepath.Join(pluginDir, fmt.Sprintf(".v-%04d", i)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		cfg := "[plugins.\"secret-plug@secret-mkt\"]\nenabled = true\n[plugins.\"evil\\nplug@mkt\"]\nenabled = true\n"
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
		logs := &captureLogHandler{}
		_, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: home}, slog.New(logs))
		if !errors.Is(err, ErrSkillScanLimitExceeded) || !strings.Contains(err.Error(), "Codex plugin cache") {
			t.Fatalf("plugin cache overflow err = %v, want ErrSkillScanLimitExceeded with static 'Codex plugin cache'", err)
		}
		if len(logs.records) == 0 {
			t.Fatal("expected warning log record on plugin cache overflow")
		}
		for _, forbidden := range []string{"secret-plug", "secret-mkt", "evil", home} {
			if strings.Contains(err.Error(), forbidden) {
				t.Fatalf("plugin cache overflow error leaked %q: %v", forbidden, err)
			}
			for _, rec := range logs.records {
				if strings.Contains(fmt.Sprint(rec), forbidden) {
					t.Fatalf("plugin cache overflow log leaked %q: %+v", forbidden, rec)
				}
			}
		}

		// 2) Claude plugin skills overflow uses static "Claude plugin skills".
		claudeHome := filepath.Join(home, ".claude")
		plugInstall := filepath.Join(home, "plug-install-secret")
		plugSkills := filepath.Join(plugInstall, "skills")
		if err := os.MkdirAll(plugSkills, 0o700); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < MaxCodexSkillScanEntries+2; i++ {
			if err := os.WriteFile(filepath.Join(plugSkills, fmt.Sprintf(".h-%04d", i)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		installedJSON, _ := json.Marshal(map[string]any{
			"plugins": map[string]any{
				"secret-claude-plugin@mkt": []map[string]string{{"installPath": plugInstall}},
			},
		})
		if err := os.MkdirAll(filepath.Join(claudeHome, "plugins"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(claudeHome, "plugins", "installed_plugins.json"), installedJSON, 0o600); err != nil {
			t.Fatal(err)
		}
		_, claudePlugErr := DiscoverClaudeSkills(claudeHome)
		if !errors.Is(claudePlugErr, ErrSkillScanLimitExceeded) || !strings.Contains(claudePlugErr.Error(), "Claude plugin skills") {
			t.Fatalf("DiscoverClaudeSkills(plugin overflow) err = %v, want static 'Claude plugin skills'", claudePlugErr)
		}
		if strings.Contains(claudePlugErr.Error(), "secret-claude-plugin") || strings.Contains(claudePlugErr.Error(), home) {
			t.Fatalf("DiscoverClaudeSkills(plugin overflow) leaked secret or host path: %v", claudePlugErr)
		}

		// 3) Claude non-permission PathError (ELOOP SKILL.md) strips absolute host path.
		if runtime.GOOS != "windows" {
			claudeLoopHome := filepath.Join(home, "claude-loop")
			loopSkillDir := filepath.Join(claudeLoopHome, "skills", "loop-skill")
			if err := os.MkdirAll(loopSkillDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("SKILL.md", filepath.Join(loopSkillDir, "SKILL.md")); err != nil {
				t.Fatal(err)
			}
			_, loopErr := DiscoverClaudeSkills(claudeLoopHome)
			if loopErr == nil {
				t.Fatal("DiscoverClaudeSkills(ELOOP SKILL.md) unexpectedly succeeded")
			}
			if strings.Contains(loopErr.Error(), home) || strings.Contains(loopErr.Error(), "loop-skill") {
				t.Fatalf("DiscoverClaudeSkills(ELOOP) leaked host path: %v", loopErr)
			}
		}
	})

	// P2-5: Depth-5-first in ~/.agents/skills then cross-root depth-1 in
	// ~/.codex/skills must still discover nested child manifests and reject
	// escaping links; cross-root deduplication must prevent double-counting
	// trees that would exceed 65,536 entries and 8,192 dirs if counted twice.
	t.Run("P2_5/depth5_then_cross_root_depth1_and_strict_cross_root_dedup", func(t *testing.T) {
		t.Parallel()

		// Part A: depth-5-first in ~/.agents/skills, then cross-root depth-1 in ~/.codex/skills.
		user := t.TempDir()
		shared := filepath.Join(user, ".codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")
		codexSkills := filepath.Join(shared, "skills")

		targetSkill := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "a", "b", "c", "d", "target-skill"), "target-skill", "Depth 5 skill")
		childB := writeSyntheticCodexSkill(t, filepath.Join(targetSkill, "child-a", "child-b"), "child-b", "Depth 7 in agents, depth 3 via codex link")
		if err := os.MkdirAll(codexSkills, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(targetSkill, filepath.Join(codexSkills, "shallow-link")); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user, WorkingDirectory: user}
		// Positive control: before disabling child-b, depth-5-first in agents +
		// depth-1 cross-root link in codex MUST discover and project BOTH
		// target-skill and child-b (proving child-b is truly discovered, not
		// merely auto-suppressed by Phase 2).
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(depth5-first + cross-root depth1, child-b enabled) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 2 || sum.NameCounts["target-skill"] != 1 || sum.NameCounts["child-b"] != 1 {
			t.Fatalf("projected(child-b enabled) = %+v, want both target-skill and child-b", sum)
		}

		// Disabling child-b suppresses it by exact path while keeping target-skill projected.
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("[[skills.config]]\nname = \"child-b\"\nenabled = false\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(depth5-first + cross-root depth1, child-b disabled) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 || sum.NameCounts["target-skill"] != 1 || sum.NameCounts["child-b"] != 0 {
			t.Fatalf("projected(child-b disabled) = %+v, want only target-skill", sum)
		}
		if rules := decodeProjectedSkillConfigs(t, target); !hasDisabledPathRule(rules, filepath.Join(childB, "SKILL.md")) {
			t.Fatalf("child-b (depth 7 in agents, depth 3 via codex link) was not suppressed: %+v", rules)
		}

		// Adding an escaping link at child-a/escape (depth 7 in agents, depth 3
		// via cross-root depth-1 link) must fail closed.
		outside := t.TempDir()
		outsideSkill := writeSyntheticCodexSkill(t, filepath.Join(outside, "evil"), "evil", "Escaping")
		escapeLink := filepath.Join(targetSkill, "child-a", "escape")
		if err := createTestDirectoryLink(outsideSkill, escapeLink); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(depth5-first + cross-root depth1 escaping link) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if err := os.Remove(escapeLink); err != nil {
			t.Fatal(err)
		}

		// Part B: Strict cross-root dedup proof -- 40,000 files (~80,000 if
		// double-counted > 65,536) and 4,500 dirs (~9,000 if double-counted >
		// 8,192) symlinked across ~/.agents/skills and ~/.codex/skills MUST pass.
		userDedup := t.TempDir()
		sharedDedup := filepath.Join(userDedup, ".codex")
		targetDedup := filepath.Join(userDedup, "context")
		agentsDedup := filepath.Join(userDedup, ".agents", "skills")
		codexDedup := filepath.Join(sharedDedup, "skills")

		heavyShared := writeSyntheticCodexSkill(t, filepath.Join(agentsDedup, "shared-heavy"), "shared-heavy", "Cross-root dedup proof")
		for b := 0; b < 4; b++ {
			bucket := filepath.Join(heavyShared, "files", fmt.Sprintf("b%d", b))
			if err := os.MkdirAll(bucket, 0o700); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 10000; i++ {
				if err := os.WriteFile(filepath.Join(bucket, fmt.Sprintf("f-%05d", i)), nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}
		for b := 0; b < 2; b++ {
			bucket := filepath.Join(heavyShared, "dirs", fmt.Sprintf("b%d", b))
			if err := os.MkdirAll(bucket, 0o700); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 2250; i++ {
				if err := os.Mkdir(filepath.Join(bucket, fmt.Sprintf("d-%04d", i)), 0o700); err != nil {
					t.Fatal(err)
				}
			}
		}
		if err := os.MkdirAll(codexDedup, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(heavyShared, filepath.Join(codexDedup, "shared-heavy")); err != nil {
			t.Fatal(err)
		}

		if _, err := DiscoverCodexSkills(sharedDedup, userDedup); err != nil {
			t.Fatalf("DiscoverCodexSkills(strict cross-root dedup 40k files + 4.5k dirs) failed: %v", err)
		}
		if _, err := PrepareCodexHome(targetDedup, CodexHomeOptions{SharedHome: sharedDedup, UserHome: userDedup}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(strict cross-root dedup 40k files + 4.5k dirs) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, targetDedup); sum.LinkCount != 1 || sum.NameCounts["shared-heavy"] != 1 {
			t.Fatalf("projected(cross-root dedup) = %+v, want shared-heavy", sum)
		}
	})
}

func TestCodexSkillRound3BlindReviewRegressions(t *testing.T) {
	t.Parallel()

	// P1-1: normalizeWindowsFinalPath strictly accepts only canonical DOS drive
	// and UNC paths while rejecting unknown device prefixes; injected final-path
	// resolution failures (where Stat still succeeds, e.g. unmapped volume mount)
	// must fail closed in both Phase 1 and Phase 2 without falling back to EvalSymlinks.
	t.Run("P1_1/normalize_windows_final_path_and_final_path_failure_injection", func(t *testing.T) {
		t.Parallel()

		validCases := map[string]string{
			`\\?\C:\Users\alice\skills`:        `C:\Users\alice\skills`,
			`\\?\d:\`:                          `d:\`,
			`\\?\UNC\server\share\skills`:      `\\server\share\skills`,
			`\\?\UNC\filesrv\team\sub\SKILL.m`: `\\filesrv\team\sub\SKILL.m`,
		}
		for in, want := range validCases {
			got, err := normalizeWindowsFinalPath(in)
			if err != nil || got != want {
				t.Fatalf("normalizeWindowsFinalPath(%q) = (%q, %v), want (%q, nil)", in, got, err, want)
			}
		}
		invalidCases := []string{
			"",
			`C:\Users\alice\skills`,
			`\\server\share\skills`,
			`\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\skills`,
			`\\?\GLOBALROOT\Device\HarddiskVolume1\skills`,
			`\\?\Device\HarddiskVolume1\skills`,
			`\\.\C:\Users\alice\skills`,
			`\??\C:\Users\alice\skills`,
			`\\?\`,
			`\\?\C:relative`,
			`\\?\UNC\onlyhost`,
			`\\?\UNC\host\`,
			`\\?\UNC\..\share\dir`,
		}
		for _, bad := range invalidCases {
			if got, err := normalizeWindowsFinalPath(bad); err == nil {
				t.Fatalf("normalizeWindowsFinalPath(%q) unexpectedly accepted %q", bad, got)
			}
		}

		// Inject final-path failure (os.ErrNotExist, simulating ERROR_PATH_NOT_FOUND
		// from GetFinalPathNameByHandle on a mounted volume without DOS drive letter
		// while os.Stat still follows it) in Phase 1 and Phase 2 -> must fail closed.
		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")
		phase1Target := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "phase1-mount"), "phase1-mount", "Phase 1 mount")
		parentP := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "g1", "g2", "P"), "parent-p", "Depth 3 parent")
		phase2Mount := filepath.Join(parentP, "s1", "s2", "s3", "s4", "mount-vol")
		if err := os.MkdirAll(phase2Mount, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}

		// Phase 1 injected failure on phase1-mount.
		opts1 := CodexHomeOptions{
			SharedHome: shared,
			UserHome:   user,
			testHooks: &codexSkillTestHooks{
				resolveDirEntryLinkTarget: func(entryPath string, info os.FileInfo) (string, error) {
					if filepath.Base(entryPath) == "phase1-mount" {
						return "", os.ErrNotExist
					}
					return resolveDirEntryLinkTarget(entryPath, info)
				},
			},
		}
		if _, err := PrepareCodexHome(target, opts1, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(Phase 1 unmapped volume failure) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if err := os.RemoveAll(phase1Target); err != nil {
			t.Fatal(err)
		}

		// Phase 2 injected failure on depth-6 mount-vol inside depth-3 skill P.
		opts2 := CodexHomeOptions{
			SharedHome: shared,
			UserHome:   user,
			testHooks: &codexSkillTestHooks{
				resolveDirEntryLinkTarget: func(entryPath string, info os.FileInfo) (string, error) {
					if filepath.Base(entryPath) == "mount-vol" {
						return "", errors.New("GetFinalPathNameByHandle failed on volume mount")
					}
					return resolveDirEntryLinkTarget(entryPath, info)
				},
			},
		}
		if _, err := PrepareCodexHome(target, opts2, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(Phase 2 unmapped volume failure) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
	})

	// P1-2: On normalization-insensitive APFS, real NFC "Caf\u00e9" + alias
	// targeting NFD "Cafe\u0301" share os.SameFile identity despite distinct
	// strings.ToLower bytes. They must unify into a single enabled Skill with
	// zero self-disabling rules and an identical SkillDigest across NFC/NFD flips.
	t.Run("P1_2/apfs_nfc_nfd_equivalent_dirs_no_self_disable_and_stable_digest", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX relative symlink NFC/NFD fixture")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")
		nfcName := "Caf\u00e9"
		nfdName := "Cafe\u0301"

		nfcDir := filepath.Join(agentsRoot, nfcName)
		if err := os.MkdirAll(nfcDir, 0o700); err != nil {
			t.Fatal(err)
		}
		infoNFC, errNFC := os.Stat(nfcDir)
		infoNFD, errNFD := os.Stat(filepath.Join(agentsRoot, nfdName))
		if errNFC != nil || errNFD != nil || !os.SameFile(infoNFC, infoNFD) {
			t.Skip("filesystem is Unicode normalization sensitive (NFC != NFD)")
		}
		if err := os.WriteFile(filepath.Join(nfcDir, "SKILL.md"), []byte("---\ndescription: Cafe skill with omitted name\n---\nBody\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		alias := filepath.Join(agentsRoot, "00-alias")
		if err := os.Symlink(nfdName, alias); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user}

		projNFD, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(NFD alias -> NFC dir) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 {
			t.Fatalf("projected(NFD alias) = %+v, want 1 link", sum)
		}
		if rules := decodeProjectedSkillConfigs(t, target); len(rules) != 0 {
			t.Fatalf("NFC/NFD alias emitted self-disabling rules: %+v", rules)
		}
		if cliSkills, ran := queryRealCodexSkillsWithCwdIfConfigured(t, user, target, t.TempDir()); ran {
			enabledCount := 0
			for _, s := range cliSkills {
				if s.Enabled {
					enabledCount++
				}
			}
			if enabledCount != 1 {
				t.Fatalf("real Codex CLI enabled count (NFC/NFD) = %d, want 1 (%+v)", enabledCount, cliSkills)
			}
		}

		// Flip alias from NFD to NFC -> SkillDigest must remain identical.
		if err := os.Remove(alias); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(nfcName, alias); err != nil {
			t.Fatal(err)
		}
		projNFC, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(NFC alias -> NFC dir) failed: %v", err)
		}
		if projNFC.SkillDigest != projNFD.SkillDigest {
			t.Fatalf("SkillDigest drifted between NFD (%q) and NFC (%q) aliases", projNFD.SkillDigest, projNFC.SkillDigest)
		}
	})

	// P1-4: Preserved non-managed entries in CODEX_HOME/skills must skip file
	// symlinks without ENOTDIR, never block on a write-less FIFO symlink,
	// deduplicate multi-aliases pointing to the same dir before consuming the
	// 2,000-dir budget, and stop early once all required managed links are reached.
	t.Run("P1_4/preserved_file_symlink_fifo_nonblocking_dedup_and_early_stop", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "good-skill"), "good-skill", "Good skill")

		skillsDir := filepath.Join(target, "skills")
		if err := os.MkdirAll(skillsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		// 1) Preserved symlink pointing to a regular file (sorts ahead of linger-local-*).
		regularTarget := filepath.Join(user, "note.txt")
		if err := os.WriteFile(regularTarget, []byte("hello"), 0o600); err != nil {
			t.Fatal(err)
		}
		if runtime.GOOS != "windows" {
			if err := os.Symlink(regularTarget, filepath.Join(skillsDir, "00-file-link")); err != nil {
				t.Fatal(err)
			}
			// 2) Preserved symlink pointing to a write-less FIFO (must NEVER block!).
			fifoTarget := filepath.Join(user, "blocked.fifo")
			if err := createTestFIFO(fifoTarget); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(fifoTarget, filepath.Join(skillsDir, "00-fifo-link")); err != nil {
				t.Fatal(err)
			}
		}

		// 3) 1,999 preserved symlinks pointing to ONE in-root shared empty dir
		// (deduped to 1 BFS dir before consuming the 2,000-dir budget).
		sharedEmpty := filepath.Join(skillsDir, "00-shared-empty")
		if err := os.MkdirAll(sharedEmpty, 0o700); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 1999; i++ {
			if err := createTestDirectoryLink(sharedEmpty, filepath.Join(skillsDir, fmt.Sprintf("00-alias-%04d", i))); err != nil {
				t.Fatal(err)
			}
		}

		// 4) Safe trailing preserved dir sorting AFTER linger-local-* holding
		// 12,000 regular files alongside 10,000 files in good-skill (22,000 >
		// 20,000): security audit inspects it, while reachability BFS stops
		// once good-skill is reached so safe trailing assets do not false-fail.
		goodDir := filepath.Join(shared, "skills", "good-skill")
		for i := 0; i < 10000; i++ {
			if err := os.WriteFile(filepath.Join(goodDir, fmt.Sprintf("z-%05d", i)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		trailingSafe := filepath.Join(skillsDir, "zz-trailing-safe")
		if err := os.MkdirAll(trailingSafe, 0o700); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 12000; i++ {
			if err := os.WriteFile(filepath.Join(trailingSafe, fmt.Sprintf("f-%05d", i)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}

		done := make(chan error, 1)
		go func() {
			_, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{}))
			done <- err
		}()
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("PrepareCodexHome(preserved file/FIFO/dedup/early-stop) failed: %v", err)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("PrepareCodexHome blocked on write-less FIFO in CODEX_HOME/skills")
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 || sum.NameCounts["good-skill"] != 1 {
			t.Fatalf("projected = %+v, want good-skill", sum)
		}
	})

	// P1-5: When cwd == HOME and separate $HOME/.codex/skills is a symlink to
	// custom CODEX_HOME/skills, native visibility must merge by physical skill
	// directory identity BEFORE deduplicating roots so escaping links fail closed.
	t.Run("P1_5/cwd_home_separate_home_codex_skills_symlinked_to_custom_codex_home", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		customShared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		customSkills := filepath.Join(customShared, "skills")
		writeSyntheticCodexSkill(t, filepath.Join(customSkills, "ok-skill"), "ok-skill", "Safe skill")

		outside := t.TempDir()
		outsideSkill := writeSyntheticCodexSkill(t, filepath.Join(outside, "evil"), "evil", "Escaping external skill")
		escapeLink := filepath.Join(customSkills, "evil-escape")
		if err := createTestDirectoryLink(outsideSkill, escapeLink); err != nil {
			t.Fatal(err)
		}

		// Separate ~/.codex directory where ONLY skills is linked to customShared/skills.
		if err := os.MkdirAll(filepath.Join(user, ".codex"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(customSkills, filepath.Join(user, ".codex", "skills")); err != nil {
			t.Fatal(err)
		}

		// Under cwd == HOME (even with production project_root_markers=[]),
		// Codex CLI scans ~/.codex/skills as scope=repo -> MUST fail closed.
		if _, err := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         customShared,
			UserHome:           user,
			WorkingDirectory:   user,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(cwd == HOME, ~/.codex/skills -> custom/skills with escape) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}

		// Under neutral cwd, ~/.codex/skills is NOT scanned as repo -> succeeds cleanly.
		neutral := t.TempDir()
		if _, err := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         customShared,
			UserHome:           user,
			WorkingDirectory:   neutral,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(neutral cwd, ~/.codex/skills -> custom/skills) failed: %v", err)
		}

		// Removing escape restores cwd == HOME.
		if err := os.Remove(escapeLink); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         customShared,
			UserHome:           user,
			WorkingDirectory:   user,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(cwd == HOME after removing escape) failed: %v", err)
		}
	})

	// P1-6: Hard-linked manifests and fan-in aliases to invalid YAML must parse
	// once per physical file without retaining raw bytes, and hit the 4,096 rule
	// cap early during collection.
	t.Run("P1_6/hard_linked_manifests_and_invalid_yaml_fanin_parsed_once_and_early_cap", func(t *testing.T) {
		t.Parallel()

		// 1) 200 distinct directories hard-linking ONE 60 KiB valid SKILL.md -> 1 parse.
		userHL := t.TempDir()
		sharedHL := filepath.Join(userHL, "custom-codex")
		targetHL := filepath.Join(userHL, "context")
		agentsHL := filepath.Join(userHL, ".agents", "skills")
		baseDir := filepath.Join(agentsHL, "hl-000")
		if err := os.MkdirAll(baseDir, 0o700); err != nil {
			t.Fatal(err)
		}
		valid60K := "---\ndescription: Hard-linked 60 KiB manifest\n---\n" + strings.Repeat("b", 60*1024)
		baseManifest := filepath.Join(baseDir, "SKILL.md")
		if err := os.WriteFile(baseManifest, []byte(valid60K), 0o600); err != nil {
			t.Fatal(err)
		}
		for i := 1; i < 200; i++ {
			dir := filepath.Join(agentsHL, fmt.Sprintf("hl-%03d", i))
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Link(baseManifest, filepath.Join(dir, "SKILL.md")); err != nil {
				t.Skipf("os.Link unsupported: %v", err)
			}
		}
		if err := os.MkdirAll(sharedHL, 0o700); err != nil {
			t.Fatal(err)
		}
		var hlParses atomic.Int64
		if _, err := PrepareCodexHome(targetHL, CodexHomeOptions{
			SharedHome: sharedHL,
			UserHome:   userHL,
			testHooks:  &codexSkillTestHooks{onManifestParse: func() { hlParses.Add(1) }},
		}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(200 hard-linked manifests) failed: %v", err)
		}
		if got := hlParses.Load(); got != 1 {
			t.Fatalf("hard-linked manifest parse count = %d, want 1", got)
		}

		// 2) 4 buckets x 1,100 aliases (4,400 > 4,096) pointing to ONE invalid
		// 60 KiB YAML (missing description) -> parses ONCE and fails fast with
		// ErrCodexConfigLimitExceeded during walk.
		userInv := t.TempDir()
		sharedInv := filepath.Join(userInv, "custom-codex")
		targetInv := filepath.Join(userInv, "context")
		agentsInv := filepath.Join(userInv, ".agents", "skills")
		badDir := filepath.Join(agentsInv, "bad-yaml")
		if err := os.MkdirAll(badDir, 0o700); err != nil {
			t.Fatal(err)
		}
		invalid60K := "---\nname: missing-desc\n---\n" + strings.Repeat("c", 60*1024)
		if err := os.WriteFile(filepath.Join(badDir, "SKILL.md"), []byte(invalid60K), 0o600); err != nil {
			t.Fatal(err)
		}
		for b := 0; b < 4; b++ {
			bucket := filepath.Join(agentsInv, fmt.Sprintf("b%d", b))
			if err := os.MkdirAll(bucket, 0o700); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 1100; i++ {
				if err := createTestDirectoryLink(badDir, filepath.Join(bucket, fmt.Sprintf("a-%04d", i))); err != nil {
					t.Fatal(err)
				}
			}
		}
		if err := os.MkdirAll(sharedInv, 0o700); err != nil {
			t.Fatal(err)
		}
		var invParses atomic.Int64
		_, invErr := PrepareCodexHome(targetInv, CodexHomeOptions{
			SharedHome: sharedInv,
			UserHome:   userInv,
			testHooks:  &codexSkillTestHooks{onManifestParse: func() { invParses.Add(1) }},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(invErr, ErrCodexConfigLimitExceeded) {
			t.Fatalf("PrepareCodexHome(4400 aliases to invalid YAML) err = %v, want ErrCodexConfigLimitExceeded", invErr)
		}
		if got := invParses.Load(); got != 1 {
			t.Fatalf("invalid YAML fan-in parse count = %d, want 1", got)
		}
	})

	// P1-7: Replacing a Phase-1-scanned subdirectory with a new directory inode
	// containing an escaping link between Phase 1 and Phase 2 must invalidate
	// scannedDirCache and fail closed with ErrCodexNativeVisibilityUnsafe.
	t.Run("P1_7/phase1_to_phase2_dir_swap_invalidates_cache_and_fails_closed", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		parentP := writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "g1", "g2", "P"), "parent-p", "Depth 3 parent")
		subS1 := filepath.Join(parentP, "s1")
		if err := os.MkdirAll(filepath.Join(subS1, "clean"), 0o700); err != nil {
			t.Fatal(err)
		}
		outside := t.TempDir()
		outsideSkill := writeSyntheticCodexSkill(t, filepath.Join(outside, "evil"), "evil", "Escaping")

		swapped := false
		opts := CodexHomeOptions{
			SharedHome: shared,
			UserHome:   user,
			testHooks: &codexSkillTestHooks{
				onAfterPhase1: func() {
					if swapped {
						return
					}
					swapped = true
					backup := filepath.Join(user, "s1-old")
					if err := os.Rename(subS1, backup); err != nil {
						t.Errorf("rename s1: %v", err)
						return
					}
					if err := os.MkdirAll(subS1, 0o700); err != nil {
						t.Errorf("mkdir new s1: %v", err)
						return
					}
					if err := createTestDirectoryLink(outsideSkill, filepath.Join(subS1, "escape")); err != nil {
						t.Errorf("create escape link: %v", err)
					}
				},
			},
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(Phase 1->2 dir swap with escape) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
	})

	// P2-1: Claude and Harness skill discovery resolve directory links (NTFS
	// junctions on Windows, symlinks on Unix) consistently for both roots and
	// skill entries without failing ENOTDIR on junction/SKILL.md.
	t.Run("P2_1/claude_and_harness_discover_through_directory_links_and_root_links", func(t *testing.T) {
		t.Parallel()

		home := t.TempDir()
		realClaudeStore := filepath.Join(home, "real-claude-store")
		writeSyntheticCodexSkill(t, filepath.Join(realClaudeStore, "direct-skill"), "direct-skill", "Direct Claude skill")
		linkedTarget := writeSyntheticCodexSkill(t, filepath.Join(home, "claude-linked-target"), "linked-skill", "Linked Claude skill")
		if err := createTestDirectoryLink(linkedTarget, filepath.Join(realClaudeStore, "linked-entry")); err != nil {
			t.Fatal(err)
		}
		claudeHome := filepath.Join(home, ".claude")
		if err := os.MkdirAll(claudeHome, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(realClaudeStore, filepath.Join(claudeHome, "skills")); err != nil {
			t.Fatal(err)
		}
		claudeSkills, err := DiscoverClaudeSkills(claudeHome)
		if err != nil {
			t.Fatalf("DiscoverClaudeSkills(root + entry directory links) failed: %v", err)
		}
		if len(claudeSkills) != 2 || claudeSkills[0].Name != "direct-skill" || claudeSkills[1].Name != "linked-skill" {
			t.Fatalf("DiscoverClaudeSkills = %+v, want [direct-skill linked-skill]", claudeSkills)
		}

		// Harness (cursor): root itself is a directory link AND contains a valid in-root directory link.
		realCursorStore := filepath.Join(home, "real-cursor-store")
		realCursorSkill := writeSyntheticCodexSkill(t, filepath.Join(realCursorStore, "sub", "inner-skill"), "inner-skill", "Inner cursor skill")
		if err := createTestDirectoryLink(realCursorSkill, filepath.Join(realCursorStore, "alias-skill")); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(home, ".cursor"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(realCursorStore, filepath.Join(home, ".cursor", "skills")); err != nil {
			t.Fatal(err)
		}
		cursorSkills, err := DiscoverHarnessSkills("cursor", home, "")
		if err != nil {
			t.Fatalf("DiscoverHarnessSkills(cursor root + entry links) failed: %v", err)
		}
		if len(cursorSkills) != 1 || cursorSkills[0].Name != "inner-skill" {
			t.Fatalf("DiscoverHarnessSkills = %+v, want [inner-skill]", cursorSkills)
		}
	})

	// P2-4: Final encoded config.toml must enforce the 4 MiB limit even when
	// zero skill rules are added (e.g. compact input TOML expanding on re-encode).
	t.Run("P2_4/zero_rule_config_reencode_enforces_4mib_cap_and_cleans_links", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "Enabled skill")
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		// Craft compact inline TOML (< 4 MiB) whose pretty-printed toml.Marshal
		// output expands past 4 MiB with zero [[skills.config]] rules.
		var b strings.Builder
		b.WriteString("a=[")
		for i := 0; i < 420000; i++ {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(`{k=1}`)
		}
		b.WriteString("]\n")
		if int64(b.Len()) >= maxCodexConfigBytes {
			t.Fatalf("test fixture raw config already >= 4 MiB: %d", b.Len())
		}
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(b.String()), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{}))
		if !errors.Is(err, ErrCodexConfigLimitExceeded) {
			t.Fatalf("PrepareCodexHome(zero-rule TOML expansion > 4 MiB) err = %v, want ErrCodexConfigLimitExceeded", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("zero-rule 4 MiB failure left projected links behind: %+v", sum.Links)
		}
	})

	// P2-5: Non-ENOENT low-level I/O errors (e.g. EIO) when inspecting regular
	// SKILL.md manifests must fail closed with ErrSkillDirectoryUnreadable in
	// both Phase 1 and Phase 2 instead of silently classifying as manifestInvalid.
	t.Run("P2_5/non_enoent_manifest_io_error_fails_closed_in_phase1_and_phase2", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		agentsRoot := filepath.Join(user, ".agents", "skills")
		s1 := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "io-skill"), "io-skill", "Phase 1 skill")
		parentP := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "a", "P"), "parent-p", "Depth 2 parent")
		depth6Child := writeSyntheticCodexSkill(t, filepath.Join(parentP, "s1", "s2", "s3", "s4", "s5"), "depth6-child", "Projected depth 6 child")
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}

		// Phase 1 EIO.
		_, err1 := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome: shared,
			UserHome:   user,
			testHooks: &codexSkillTestHooks{
				injectManifestReadErr: func(canonicalDir string) error {
					if filepath.Base(canonicalDir) == filepath.Base(s1) {
						return syscall.EIO
					}
					return nil
				},
			},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(err1, ErrSkillDirectoryUnreadable) {
			t.Fatalf("PrepareCodexHome(Phase 1 EIO on SKILL.md) err = %v, want ErrSkillDirectoryUnreadable", err1)
		}

		// Phase 2 EIO at projected depth 6.
		_, err2 := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome: shared,
			UserHome:   user,
			testHooks: &codexSkillTestHooks{
				injectManifestReadErr: func(canonicalDir string) error {
					if filepath.Base(canonicalDir) == filepath.Base(depth6Child) {
						return syscall.EIO
					}
					return nil
				},
			},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(err2, ErrSkillDirectoryUnreadable) {
			t.Fatalf("PrepareCodexHome(Phase 2 depth-6 EIO on SKILL.md) err = %v, want ErrSkillDirectoryUnreadable", err2)
		}
	})

	// P2-6: stripPathError recursively sanitizes joined multi-error trees.
	t.Run("P2_6/strip_path_error_recursively_sanitizes_joined_errors", func(t *testing.T) {
		t.Parallel()

		secretPath := "/Users/alice/private-secret/skills/foo"
		joined := errors.Join(
			&os.PathError{Op: "readdir", Path: secretPath, Err: syscall.EIO},
			&os.LinkError{Op: "remove", Old: secretPath, New: secretPath + "-new", Err: os.ErrPermission},
		)
		sanitized := stripPathError(joined)
		if strings.Contains(sanitized.Error(), "alice") || strings.Contains(sanitized.Error(), "private-secret") {
			t.Fatalf("stripPathError(joined) leaked host path: %v", sanitized)
		}
		if !errors.Is(sanitized, syscall.EIO) || !errors.Is(sanitized, os.ErrPermission) {
			t.Fatalf("stripPathError(joined) lost underlying errors.Is chain: %v", sanitized)
		}
	})
}

func TestCodexSkillRound4BlindReviewRegressions(t *testing.T) {
	t.Parallel()

	// P1-1: plugins/cache final-path failure must fail closed rather than
	// leaving canonicalPluginsCache empty and skipping containment checks;
	// BFS skillsDirPath final-path failure must also fail closed.
	t.Run("P1_1/plugins_cache_and_bfs_final_path_failure_fail_closed", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		pluginsCache := filepath.Join(shared, "plugins", "cache")
		writeSyntheticCodexSkill(t, filepath.Join(pluginsCache, "mkt", "plug", "v1", "skills", "plug-skill"), "plug-skill", "Plugin skill")
		cfg := "[plugins.\"plug@mkt\"]\nenabled = true\n"
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}

		// 1) Inject final-path failure specifically on plugins/cache -> MUST fail closed.
		_, errCache := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome: shared,
			UserHome:   user,
			testHooks: &codexSkillTestHooks{
				resolveRealDirPath: func(p string) (string, error) {
					if filepath.Clean(p) == filepath.Clean(pluginsCache) {
						return "", errors.New("simulated final-path failure on plugins/cache")
					}
					return resolveRealDirPath(p)
				},
			},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(errCache, ErrSkillDirectoryUnreadable) {
			t.Fatalf("PrepareCodexHome(plugins/cache final-path failure) err = %v, want ErrSkillDirectoryUnreadable", errCache)
		}

		// 2) Inject final-path failure on target/skills during BFS -> MUST fail closed.
		targetSkills := filepath.Join(target, "skills")
		_, errBFS := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome: shared,
			UserHome:   user,
			testHooks: &codexSkillTestHooks{
				resolveRealDirPath: func(p string) (string, error) {
					if filepath.Clean(p) == filepath.Clean(targetSkills) {
						return "", errors.New("simulated final-path failure on target/skills")
					}
					return resolveRealDirPath(p)
				},
			},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(errBFS, ErrSkillDirectoryUnreadable) {
			t.Fatalf("PrepareCodexHome(target/skills final-path failure) err = %v, want ErrSkillDirectoryUnreadable", errBFS)
		}
	})

	// P1-2: APFS NFC 64-rune dir vs NFD 65-rune alias (omitted name:) must
	// resolve true on-disk directory spelling BEFORE fallback name length check
	// so valid 64-rune NFC dir is discovered regardless of alias normalization,
	// and invalid 65-rune NFC dir is rejected regardless of alias spelling.
	t.Run("P1_2/apfs_nfc_64_rune_vs_nfd_65_rune_alias_resolved_before_length_check", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX normalization-insensitive symlink test")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		agents := filepath.Join(user, ".agents", "skills")

		// 63 'a' + U+00E9 = 64 runes (NFC) vs 63 'a' + 'e' + U+0301 = 65 runes (NFD).
		nfc64 := strings.Repeat("a", 63) + "\u00e9"
		nfd65 := strings.Repeat("a", 63) + "e\u0301"
		realDir := filepath.Join(agents, nfc64)
		if err := os.MkdirAll(realDir, 0o700); err != nil {
			t.Fatal(err)
		}
		infoNFC, err1 := os.Stat(realDir)
		infoNFD, err2 := os.Stat(filepath.Join(agents, nfd65))
		if err1 != nil || err2 != nil || !os.SameFile(infoNFC, infoNFD) {
			t.Skip("filesystem is not normalization-insensitive")
		}
		if err := os.WriteFile(filepath.Join(realDir, "SKILL.md"), []byte("---\ndescription: NFC 64-rune fallback\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}

		// Alias sorting BEFORE realDir spelled in NFD (65 runes).
		alias := filepath.Join(agents, "00-alias")
		if err := os.Symlink(nfd65, alias); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user, ProjectRootMarkers: []string{}}
		projNFD, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(NFD-65 alias -> NFC-64 dir) failed: %v", err)
		}
		sumNFD := inspectProjectedCodexSkills(t, target)
		if sumNFD.LinkCount != 1 {
			t.Fatalf("expected 64-rune NFC skill to be projected despite NFD-65 alias, got %+v", sumNFD)
		}

		// Switch alias to NFC spelling -> identical SkillDigest and projection.
		if err := os.Remove(alias); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(nfc64, alias); err != nil {
			t.Fatal(err)
		}
		projNFC, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(NFC-64 alias -> NFC-64 dir) failed: %v", err)
		}
		if projNFC.SkillDigest != projNFD.SkillDigest {
			t.Fatalf("SkillDigest drifted between NFD-65 (%q) and NFC-64 (%q) alias", projNFD.SkillDigest, projNFC.SkillDigest)
		}

		// Reverse direction: true on-disk directory name is NFD (65 runes > 64)
		// while alias spells it in NFC (64 runes <= 64). Must stay unprojected
		// (rejected) regardless of alias normalization spelling.
		userRev := t.TempDir()
		sharedRev := filepath.Join(userRev, "custom-codex")
		targetRev := filepath.Join(userRev, "context")
		agentsRev := filepath.Join(userRev, ".agents", "skills")
		realNFDDir := filepath.Join(agentsRev, nfd65)
		if err := os.MkdirAll(realNFDDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(realNFDDir, "SKILL.md"), []byte("---\ndescription: NFD 65-rune on disk\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(sharedRev, 0o700); err != nil {
			t.Fatal(err)
		}
		// Check whether the filesystem preserved NFD (65 runes) on disk;
		// HFS+ normalizes filenames to NFD while APFS preserves bytes verbatim.
		entriesRev, err := os.ReadDir(agentsRev)
		if err != nil {
			t.Fatal(err)
		}
		if len(entriesRev) == 1 && len([]rune(entriesRev[0].Name())) == 65 {
			aliasRev := filepath.Join(agentsRev, "00-alias")
			if err := os.Symlink(nfc64, aliasRev); err != nil {
				t.Fatal(err)
			}
			optsRev := CodexHomeOptions{SharedHome: sharedRev, UserHome: userRev, ProjectRootMarkers: []string{}}
			projRevNFC, err := PrepareCodexHome(targetRev, optsRev, slog.New(&captureLogHandler{}))
			if err != nil {
				t.Fatalf("PrepareCodexHome(NFC-64 alias -> NFD-65 on-disk dir) failed: %v", err)
			}
			if sum := inspectProjectedCodexSkills(t, targetRev); sum.LinkCount != 0 {
				t.Fatalf("expected 65-rune NFD on-disk skill to stay unprojected despite NFC-64 alias, got %+v", sum)
			}
			if err := os.Remove(aliasRev); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(nfd65, aliasRev); err != nil {
				t.Fatal(err)
			}
			projRevNFD, err := PrepareCodexHome(targetRev, optsRev, slog.New(&captureLogHandler{}))
			if err != nil {
				t.Fatalf("PrepareCodexHome(NFD-65 alias -> NFD-65 on-disk dir) failed: %v", err)
			}
			if projRevNFD.SkillDigest != projRevNFC.SkillDigest {
				t.Fatalf("reverse SkillDigest drifted between NFC-64 (%q) and NFD-65 (%q) alias", projRevNFC.SkillDigest, projRevNFD.SkillDigest)
			}
		}
	})

	// P1-3: Exact url 2.5.9 encoding (^ -> %5E), WHATWG Url::join tab error
	// byte accounting, zero-byte entry-only file symlinks & FIFOs, and skipped
	// broken symlinks aligned with Codex CLI local_file_system.rs.
	t.Run("P1_3/url_2_5_9_caret_tab_file_symlink_fifo_broken_symlink_accounting", func(t *testing.T) {
		t.Parallel()

		// 1) Caret ('^') percent-encoding: 2 skills x 5,000 files with 92 '^'
		// chars -> raw bytes < 3 MiB, encoded PathUri > 4 MiB -> MUST fail closed.
		userCaret := t.TempDir()
		sharedCaret := filepath.Join(userCaret, "s")
		targetCaret := filepath.Join(userCaret, "c")
		cA := writeSyntheticCodexSkill(t, filepath.Join(sharedCaret, "skills", "skill-a"), "skill-a", "Caret A")
		cB := writeSyntheticCodexSkill(t, filepath.Join(sharedCaret, "skills", "skill-b"), "skill-b", "Caret B")
		caretPad := strings.Repeat("^", 92)
		for i := 0; i < 5000; i++ {
			name := fmt.Sprintf("0-%04d-%s", i, caretPad)
			if err := os.WriteFile(filepath.Join(cA, name), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(cB, name), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		_, caretErr := PrepareCodexHome(targetCaret, CodexHomeOptions{SharedHome: sharedCaret, UserHome: userCaret}, slog.New(&captureLogHandler{}))
		if !errors.Is(caretErr, ErrSkillScanLimitExceeded) || !strings.Contains(caretErr.Error(), "exceeds Codex CLI response byte budget") {
			t.Fatalf("PrepareCodexHome(caret overflow) err = %v, want response-byte-budget ErrSkillScanLimitExceeded", caretErr)
		}

		if runtime.GOOS != "windows" {
			// 2) Tab ('\t') Url::join mismatch error byte accounting:
			// Normalize targetTab to ~78 bytes so 10,500 tab files with 180 'a's
			// total ~3.84 MiB (< 4 MiB) WITHOUT the 38-byte ENOENT error message,
			// but ~4.22 MiB (> 4 MiB) WITH it -- proving error bytes are charged
			// on both Linux (/tmp) and macOS (/private/var/folders).
			userTab, mkErr := os.MkdirTemp("", "tb-")
			if mkErr != nil {
				t.Fatal(mkErr)
			}
			t.Cleanup(func() { _ = os.RemoveAll(userTab) })
			sharedTab := filepath.Join(userTab, "s")
			targetTabName := "c"
			if resolvedBase, rErr := resolveRealDirPath(userTab); rErr == nil && len(resolvedBase)+2 < 78 {
				targetTabName = strings.Repeat("c", 78-len(resolvedBase)-1)
			}
			targetTab := filepath.Join(userTab, targetTabName)
			tA := writeSyntheticCodexSkill(t, filepath.Join(sharedTab, "skills", "skill-a"), "skill-a", "Tab A")
			writeSyntheticCodexSkill(t, filepath.Join(sharedTab, "skills", "skill-b"), "skill-b", "Tab B")
			tabPad := strings.Repeat("a", 180)
			for i := 0; i < 10500; i++ {
				if err := os.WriteFile(filepath.Join(tA, fmt.Sprintf("0-\t-%s-%05d", tabPad, i)), nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			_, tabErr := PrepareCodexHome(targetTab, CodexHomeOptions{SharedHome: sharedTab, UserHome: userTab}, slog.New(&captureLogHandler{}))
			if !errors.Is(tabErr, ErrSkillScanLimitExceeded) || !strings.Contains(tabErr.Error(), "exceeds Codex CLI response byte budget") {
				t.Fatalf("PrepareCodexHome(tab error-message byte overflow) err = %v, want response-byte-budget ErrSkillScanLimitExceeded", tabErr)
			}

			// 3) 10,000 file symlinks with 150 '^' chars: entry-only (0 response bytes)
			// -> MUST pass and match real Codex CLI exact set.
			userFS, mkErr := os.MkdirTemp("", "fs-")
			if mkErr != nil {
				t.Fatal(mkErr)
			}
			t.Cleanup(func() { _ = os.RemoveAll(userFS) })
			sharedFS := filepath.Join(userFS, "s")
			targetFS := filepath.Join(userFS, "c")
			realFile := filepath.Join(userFS, "real.txt")
			if err := os.WriteFile(realFile, []byte("x"), 0o600); err != nil {
				t.Fatal(err)
			}
			fsA := writeSyntheticCodexSkill(t, filepath.Join(sharedFS, "skills", "skill-a"), "skill-a", "FileSymlink A")
			writeSyntheticCodexSkill(t, filepath.Join(sharedFS, "skills", "skill-b"), "skill-b", "FileSymlink B")
			caret150 := strings.Repeat("^", 150)
			for i := 0; i < 10000; i++ {
				if err := os.Symlink(realFile, filepath.Join(fsA, fmt.Sprintf("0-%05d-%s", i, caret150))); err != nil {
					t.Fatal(err)
				}
			}
			if _, fsErr := PrepareCodexHome(targetFS, CodexHomeOptions{SharedHome: sharedFS, UserHome: userFS, ProjectRootMarkers: []string{}}, slog.New(&captureLogHandler{})); fsErr != nil {
				t.Fatalf("PrepareCodexHome(10k file symlinks with 150 carets -> 0 response bytes) falsely rejected: %v", fsErr)
			}
			if cliSkills, ran := queryRealCodexSkillsWithCwdIfConfigured(t, userFS, targetFS, t.TempDir()); ran {
				var names []string
				for _, s := range cliSkills {
					if s.Enabled {
						names = append(names, s.Name)
					}
				}
				slices.Sort(names)
				if !slices.Equal(names, []string{"skill-a", "skill-b"}) {
					t.Fatalf("real Codex CLI (10k file symlinks) enabled = %v, want [skill-a skill-b]", names)
				}
			}

			// 4) 10,000 FIFOs with 150 '^' chars: entry-only (0 response bytes) -> MUST pass.
			userFIFO, mkErr := os.MkdirTemp("", "ff-")
			if mkErr != nil {
				t.Fatal(mkErr)
			}
			t.Cleanup(func() { _ = os.RemoveAll(userFIFO) })
			sharedFIFO := filepath.Join(userFIFO, "s")
			targetFIFO := filepath.Join(userFIFO, "c")
			ffA := writeSyntheticCodexSkill(t, filepath.Join(sharedFIFO, "skills", "skill-a"), "skill-a", "FIFO A")
			writeSyntheticCodexSkill(t, filepath.Join(sharedFIFO, "skills", "skill-b"), "skill-b", "FIFO B")
			for i := 0; i < 10000; i++ {
				if err := createTestFIFO(filepath.Join(ffA, fmt.Sprintf("0-%05d-%s", i, caret150))); err != nil {
					t.Fatal(err)
				}
			}
			if _, ffErr := PrepareCodexHome(targetFIFO, CodexHomeOptions{SharedHome: sharedFIFO, UserHome: userFIFO, ProjectRootMarkers: []string{}}, slog.New(&captureLogHandler{})); ffErr != nil {
				t.Fatalf("PrepareCodexHome(10k FIFOs with 150 carets -> 0 response bytes) falsely rejected: %v", ffErr)
			}

			// 5) 15,000 broken symlinks in skill-a + 6,000 regular files in skill-b:
			// broken symlinks are skipped by Codex CLI (0 entries, 0 bytes) -> MUST pass
			// and match real Codex CLI exact set.
			userBrk, mkErr := os.MkdirTemp("", "bk-")
			if mkErr != nil {
				t.Fatal(mkErr)
			}
			t.Cleanup(func() { _ = os.RemoveAll(userBrk) })
			sharedBrk := filepath.Join(userBrk, "s")
			targetBrk := filepath.Join(userBrk, "c")
			bkA := writeSyntheticCodexSkill(t, filepath.Join(sharedBrk, "skills", "skill-a"), "skill-a", "Broken A")
			bkB := writeSyntheticCodexSkill(t, filepath.Join(sharedBrk, "skills", "skill-b"), "skill-b", "Broken B")
			for i := 0; i < 15000; i++ {
				if err := os.Symlink("/nonexistent/broken-target", filepath.Join(bkA, fmt.Sprintf("0-b-%05d", i))); err != nil {
					t.Fatal(err)
				}
			}
			for i := 0; i < 6000; i++ {
				if err := os.WriteFile(filepath.Join(bkB, fmt.Sprintf("0-r-%05d", i)), nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if _, bkErr := PrepareCodexHome(targetBrk, CodexHomeOptions{SharedHome: sharedBrk, UserHome: userBrk, ProjectRootMarkers: []string{}}, slog.New(&captureLogHandler{})); bkErr != nil {
				t.Fatalf("PrepareCodexHome(15k broken symlinks + 6k reg files) falsely rejected: %v", bkErr)
			}
			if cliSkills, ran := queryRealCodexSkillsWithCwdIfConfigured(t, userBrk, targetBrk, t.TempDir()); ran {
				var names []string
				for _, s := range cliSkills {
					if s.Enabled {
						names = append(names, s.Name)
					}
				}
				slices.Sort(names)
				if !slices.Equal(names, []string{"skill-a", "skill-b"}) {
					t.Fatalf("real Codex CLI (15k broken + 6k reg) enabled = %v, want [skill-a skill-b]", names)
				}
			}
		}
	})

	// P1-4: Write-less FIFOs actually reaching directory open paths in Codex
	// plugins/cache/org/example, Claude ~/.claude/skills, and Harness
	// ~/.agents/skills must return promptly via O_DIRECTORY|O_NONBLOCK without
	// blocking on os.OpenRoot.
	t.Run("P1_4/write_less_fifo_on_plugin_claude_and_harness_dir_open_never_blocks", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("Unix FIFO test")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		// 1) Codex enabled plugin plugins/cache/org/example is a write-less FIFO.
		orgDir := filepath.Join(shared, "plugins", "cache", "org")
		if err := os.MkdirAll(orgDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestFIFO(filepath.Join(orgDir, "example")); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("[plugins.\"example@org\"]\nenabled = true\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "Valid skill")

		// 2) Claude ~/.claude/skills is a write-less FIFO.
		claudeHome := filepath.Join(user, ".claude")
		if err := os.MkdirAll(claudeHome, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestFIFO(filepath.Join(claudeHome, "skills")); err != nil {
			t.Fatal(err)
		}

		// 3) Harness ~/.agents/skills is a write-less FIFO.
		agentsParent := filepath.Join(user, ".agents")
		if err := os.MkdirAll(agentsParent, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestFIFO(filepath.Join(agentsParent, "skills")); err != nil {
			t.Fatal(err)
		}

		done := make(chan error, 1)
		go func() {
			if _, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user, ProjectRootMarkers: []string{}}, slog.New(&captureLogHandler{})); err != nil {
				done <- fmt.Errorf("PrepareCodexHome: %w", err)
				return
			}
			if _, err := DiscoverClaudeSkills(claudeHome); err != nil {
				done <- fmt.Errorf("DiscoverClaudeSkills: %w", err)
				return
			}
			if _, err := DiscoverHarnessSkills("pi", user, filepath.Join(user, ".pi", "agent")); err != nil {
				done <- fmt.Errorf("DiscoverHarnessSkills: %w", err)
				return
			}
			done <- nil
		}()
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("FIFO non-blocking dir open failed: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("directory open blocked on write-less FIFO (plugins/cache, Claude, or Harness)")
		}
	})

	// P1-5: When cwd != HOME and ProjectRootMarkers == [], a repo-local
	// cwd/.agents/skills symlink pointing to custom shared/skills is scanned
	// by Codex CLI as scope=repo, so isNativeRoot must merge by physical
	// directory identity and reject escaping sibling links fail-closed.
	t.Run("P1_5/cwd_agents_skills_symlinked_to_custom_shared_skills_merges_native", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		cwd := filepath.Join(user, "project-work")
		outside := filepath.Join(user, "outside-secret")
		writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "safe-skill"), "safe-skill", "Safe skill")
		writeSyntheticCodexSkill(t, outside, "escaped-skill", "Outside secret skill")
		if err := createTestDirectoryLink(outside, filepath.Join(shared, "skills", "escape-link")); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(cwd, ".agents"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(filepath.Join(shared, "skills"), filepath.Join(cwd, ".agents", "skills")); err != nil {
			t.Fatal(err)
		}

		// With cwd pointing to project-work (markers=[]), cwd/.agents/skills
		// is repo-visible -> MUST fail closed with ErrCodexNativeVisibilityUnsafe.
		_, errVisible := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			WorkingDirectory:   cwd,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(errVisible, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(cwd/.agents/skills -> shared/skills with escaping link) err = %v, want ErrCodexNativeVisibilityUnsafe", errVisible)
		}

		// With neutral cwd, custom shared/skills is NOT repo-visible -> succeeds
		// projecting only safe-skill.
		neutralCwd := t.TempDir()
		if _, errNeutral := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			WorkingDirectory:   neutralCwd,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{})); errNeutral != nil {
			t.Fatalf("PrepareCodexHome(neutral cwd) failed: %v", errNeutral)
		}
	})

	// P1-6: Preserved non-managed entries sorting after managed links (such as
	// skills/zz-local/SKILL.md alongside 256 managed skills, or escaping /
	// unreadable preserved links) must NEVER be bypassed by early BFS stop.
	t.Run("P1_6/preserved_zz_local_257th_skill_suppressed_and_escape_rejected", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		agents := filepath.Join(user, ".agents", "skills")
		for i := 0; i < 256; i++ {
			name := fmt.Sprintf("managed-%03d", i)
			writeSyntheticCodexSkill(t, filepath.Join(agents, name), name, "Managed skill "+name)
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}

		// Pre-populate preserved non-managed skills/zz-local/SKILL.md sorting
		// AFTER all linger-local-* links.
		zzLocal := writeSyntheticCodexSkill(t, filepath.Join(target, "skills", "zz-local"), "zz-local", "Unmanaged 257th skill")

		opts := CodexHomeOptions{SharedHome: shared, UserHome: user, ProjectRootMarkers: []string{}}
		proj1, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(256 managed + zz-local) failed: %v", err)
		}
		// User's zz-local file MUST remain preserved on disk.
		if _, statErr := os.Stat(filepath.Join(zzLocal, "SKILL.md")); statErr != nil {
			t.Fatalf("preserved zz-local/SKILL.md was removed: %v", statErr)
		}
		// zz-local/SKILL.md MUST be explicitly disabled in config.toml.
		rules := decodeProjectedSkillConfigs(t, target)
		if !hasDisabledPathRule(rules, filepath.Join(zzLocal, "SKILL.md")) {
			t.Fatalf("expected enabled=false rule for preserved %q, got rules=%+v", filepath.Join(zzLocal, "SKILL.md"), rules)
		}
		// Modifying zz-local/SKILL.md MUST update SkillDigest.
		if err := os.WriteFile(filepath.Join(zzLocal, "SKILL.md"), []byte("---\nname: zz-local\ndescription: Modified unmanaged 257th skill\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		proj2, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(modified zz-local) failed: %v", err)
		}
		if proj2.SkillDigest == proj1.SkillDigest {
			t.Fatalf("SkillDigest did not track preserved zz-local/SKILL.md modification (%q)", proj1.SkillDigest)
		}
		// Real Codex CLI must see EXACTLY 256 enabled skills (zz-local disabled).
		if cliSkills, ran := queryRealCodexSkillsWithCwdIfConfigured(t, user, target, t.TempDir()); ran {
			enabledCount := 0
			for _, s := range cliSkills {
				if s.Name == "zz-local" && s.Enabled {
					t.Fatalf("real Codex CLI enabled unmanaged 257th skill zz-local: %+v", s)
				}
				if s.Enabled {
					enabledCount++
				}
			}
			if enabledCount != 256 {
				t.Fatalf("real Codex CLI enabled count = %d, want 256", enabledCount)
			}
		}

		// Preserved escaping symlink sorting after managed links MUST fail closed.
		outside := filepath.Join(user, "outside-preserved")
		writeSyntheticCodexSkill(t, outside, "outside-preserved", "Outside preserved")
		zzEscape := filepath.Join(target, "skills", "zz-escape")
		if err := createTestDirectoryLink(outside, zzEscape); err != nil {
			t.Fatal(err)
		}
		if _, escErr := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); !errors.Is(escErr, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(preserved zz-escape link) err = %v, want ErrCodexNativeVisibilityUnsafe", escErr)
		}
		_ = os.Remove(zzEscape)

		// Unreadable trailing preserved dir MUST fail closed.
		if runtime.GOOS != "windows" && os.Geteuid() != 0 {
			zzUnreadable := filepath.Join(target, "skills", "zz-unreadable")
			if err := os.MkdirAll(zzUnreadable, 0o000); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(zzUnreadable, 0o700) })
			if _, unErr := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); !errors.Is(unErr, ErrSkillDirectoryUnreadable) {
				t.Fatalf("PrepareCodexHome(preserved zz-unreadable) err = %v, want ErrSkillDirectoryUnreadable", unErr)
			}
		}
	})

	// P1-7: Grandchild TOCTOU -- if onAfterPhase1 creates P/assets/new-child/SKILL.md
	// without touching P or P/SKILL.md, Phase 2 must re-stat assets/, invalidate
	// its cache, discover the new grandchild skill, and suppress it (or fail
	// closed if an escaping link is added inside the grandchild).
	t.Run("P1_7/grandchild_addition_after_phase1_caught_by_phase2", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		parentP := writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "parent-p"), "parent-p", "Depth 1 parent")
		assetsDir := filepath.Join(parentP, "assets")
		if err := os.MkdirAll(assetsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		// Record assetsDir's exact mtime and restore it after mutating inside
		// onAfterPhase1 (no artificial mtime backdating) so Phase 2 proves it
		// re-enumerates from a fresh pinned FD regardless of identical mtime.
		origAssetsInfo, statErr := os.Stat(assetsDir)
		if statErr != nil {
			t.Fatal(statErr)
		}
		origMtime := origAssetsInfo.ModTime()

		newChildDir := filepath.Join(assetsDir, "new-child")
		swapped := false
		var hookErr error
		opts := CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			ProjectRootMarkers: []string{},
			testHooks: &codexSkillTestHooks{
				onAfterPhase1: func() {
					if swapped {
						return
					}
					swapped = true
					if err := os.MkdirAll(newChildDir, 0o700); err != nil {
						hookErr = err
						return
					}
					if err := os.WriteFile(filepath.Join(newChildDir, "SKILL.md"), []byte("---\nname: new-child\ndescription: Added after Phase 1\n---\n"), 0o600); err != nil {
						hookErr = err
						return
					}
					if err := os.Chtimes(assetsDir, origMtime, origMtime); err != nil {
						hookErr = err
					}
				},
			},
		}
		if _, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(grandchild added after Phase 1) failed: %v", err)
		}
		if !swapped || hookErr != nil {
			t.Fatalf("onAfterPhase1 add-child hook swapped=%v err=%v", swapped, hookErr)
		}
		rules := decodeProjectedSkillConfigs(t, target)
		if !hasDisabledPathRule(rules, filepath.Join(newChildDir, "SKILL.md")) {
			t.Fatalf("Phase 2 missed grandchild P/assets/new-child/SKILL.md added after Phase 1; rules=%+v", rules)
		}

		// Now test grandchild escaping link added after Phase 1 with preserved mtime -> MUST fail closed.
		outside := filepath.Join(user, "outside-grandchild")
		writeSyntheticCodexSkill(t, outside, "outside-gc", "Outside grandchild")
		if err := os.RemoveAll(newChildDir); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(assetsDir, origMtime, origMtime); err != nil {
			t.Fatal(err)
		}
		swapped = false
		hookErr = nil
		optsEscape := CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			ProjectRootMarkers: []string{},
			testHooks: &codexSkillTestHooks{
				onAfterPhase1: func() {
					if swapped {
						return
					}
					swapped = true
					if err := createTestDirectoryLink(outside, filepath.Join(assetsDir, "escape-gc")); err != nil {
						hookErr = err
						return
					}
					if err := os.Chtimes(assetsDir, origMtime, origMtime); err != nil {
						hookErr = err
					}
				},
			},
		}
		if _, escErr := PrepareCodexHome(target, optsEscape, slog.New(&captureLogHandler{})); !errors.Is(escErr, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(grandchild escaping link added after Phase 1) err = %v, want ErrCodexNativeVisibilityUnsafe", escErr)
		}
		if !swapped || hookErr != nil {
			t.Fatalf("onAfterPhase1 escape hook swapped=%v err=%v", swapped, hookErr)
		}
	})

	// P2-2: Oversized invalid name: field in frontmatter is never retained in cache.
	t.Run("P2_2/invalid_long_name_not_retained_in_manifest_cache", func(t *testing.T) {
		t.Parallel()

		dir := t.TempDir()
		longName := strings.Repeat("n", 60*1024)
		raw := "---\nname: " + longName + "\ndescription: valid desc\n---\n"
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		resolvedDir, dirID, statErr := resolveRealDirPathWithIdentity(dir)
		if statErr != nil {
			t.Fatal(statErr)
		}
		cache := make(map[fileIdentityKey][]confinedManifestInspection)
		insp := inspectConfinedManifestCached(resolvedDir, dirID, cache, nil)
		if insp.frontmatterOK || insp.frontmatterName != "" || insp.frontmatterDesc != "" {
			t.Fatalf("expected invalid long-name manifest to retain empty strings, got ok=%v nameLen=%d descLen=%d",
				insp.frontmatterOK, len(insp.frontmatterName), len(insp.frontmatterDesc))
		}
	})

	// P2-3: Oversized [[skills.config]] (> 4,096 rules) in config.toml fails
	// immediately at rule compilation without O(N*M) matching.
	t.Run("P2_3/oversized_config_rules_fail_fast_at_compilation", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "OK")
		var b strings.Builder
		for i := 0; i < maxCodexProjectedSkillRules+500; i++ {
			fmt.Fprintf(&b, "[[skills.config]]\nname = \"bogus-%05d\"\nenabled = false\n", i)
		}
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(b.String()), 0o600); err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		_, err := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: user}, slog.New(&captureLogHandler{}))
		if !errors.Is(err, ErrCodexConfigLimitExceeded) {
			t.Fatalf("PrepareCodexHome(4596 [[skills.config]] rules) err = %v, want ErrCodexConfigLimitExceeded", err)
		}
		if elapsed := time.Since(start); elapsed > 5*time.Second {
			t.Fatalf("oversized rule rejection took %v, expected immediate fail-fast", elapsed)
		}
	})

	// P2-4: Explicit .git marker follows symlinks via os.Stat (symlink to
	// regular gitdir file is valid; empty .git dir remains invalid).
	t.Run("P2_4/git_marker_follows_symlink_to_gitdir_file", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX file symlink test")
		}

		root := t.TempDir()
		gitdirFile := filepath.Join(root, "real-gitdir-file")
		if err := os.WriteFile(gitdirFile, []byte("gitdir: /tmp/example\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		repoWithLink := filepath.Join(root, "repo-link")
		if err := os.MkdirAll(repoWithLink, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(gitdirFile, filepath.Join(repoWithLink, ".git")); err != nil {
			t.Fatal(err)
		}
		found, permErr := hasProjectRootMarker(repoWithLink, []string{".git"}, true)
		if permErr || !found {
			t.Fatalf("hasProjectRootMarker(.git symlink -> regular gitdir file) = (%v, %v), want (true, false)", found, permErr)
		}

		emptyGitRepo := filepath.Join(root, "empty-git-dir")
		if err := os.MkdirAll(filepath.Join(emptyGitRepo, ".git"), 0o700); err != nil {
			t.Fatal(err)
		}
		foundEmpty, permErrEmpty := hasProjectRootMarker(emptyGitRepo, []string{".git"}, true)
		if permErrEmpty || foundEmpty {
			t.Fatalf("hasProjectRootMarker(empty .git dir, requireGitHead=true) = (%v, %v), want (false, false)", foundEmpty, permErrEmpty)
		}
		foundEmptyAgents, permErrEmptyAgents := hasProjectRootMarker(emptyGitRepo, []string{".git"}, false)
		if permErrEmptyAgents || !foundEmptyAgents {
			t.Fatalf("hasProjectRootMarker(empty .git dir, requireGitHead=false) = (%v, %v), want (true, false)", foundEmptyAgents, permErrEmptyAgents)
		}
	})

	// P2-5: stripPathError recursively sanitizes nested *os.PathError inside
	// *os.PathError and wrapped errors.Join while preserving all errors.Is branches.
	t.Run("P2_5/strip_path_error_nested_path_error_and_wrapped_join", func(t *testing.T) {
		t.Parallel()

		errA := errors.New("sentinel-branch-a")
		errB := errors.New("sentinel-branch-b")
		secret1 := "/Users/alice/top-secret-1/skills"
		secret2 := "/Users/bob/top-secret-2/skills"

		// 1) Nested *os.PathError inside *os.PathError.
		nested := fmt.Errorf("outer context: %w", &os.PathError{
			Op:   "open",
			Path: secret1,
			Err: &os.PathError{
				Op:   "stat",
				Path: secret2,
				Err:  errA,
			},
		})
		gotNested := stripPathError(nested)
		if strings.Contains(gotNested.Error(), "alice") || strings.Contains(gotNested.Error(), "bob") ||
			strings.Contains(gotNested.Error(), "top-secret") {
			t.Fatalf("stripPathError(nested PathError) leaked host path: %v", gotNested)
		}
		if !errors.Is(gotNested, errA) {
			t.Fatalf("stripPathError(nested PathError) lost errors.Is(errA): %v", gotNested)
		}

		// 2) Wrapped errors.Join containing two *os.PathError branches.
		wrappedJoin := fmt.Errorf("cleanup failed: %w", errors.Join(
			&os.PathError{Op: "remove", Path: secret1, Err: errA},
			&os.LinkError{Op: "symlink", Old: secret1, New: secret2, Err: errB},
		))
		gotJoin := stripPathError(wrappedJoin)
		if strings.Contains(gotJoin.Error(), "alice") || strings.Contains(gotJoin.Error(), "bob") ||
			strings.Contains(gotJoin.Error(), "top-secret") {
			t.Fatalf("stripPathError(wrapped Join) leaked host path: %v", gotJoin)
		}
		if !errors.Is(gotJoin, errA) || !errors.Is(gotJoin, errB) {
			t.Fatalf("stripPathError(wrapped Join) lost errors.Is branches (errA=%v, errB=%v): %v",
				errors.Is(gotJoin, errA), errors.Is(gotJoin, errB), gotJoin)
		}
	})
}

func TestCodexSkillRound5BlindReviewRegressions(t *testing.T) {
	t.Parallel()

	// P1-1: Plugin version's skills symlink retargeted outside plugins/cache
	// after initial resolution must fail closed (never reuse unpinned path or
	// admit an out-of-cache directory as an allowed root).
	t.Run("P1_1/plugin_skills_symlink_retargeted_outside_cache_fails_closed", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX symlink swap test")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		inCacheReal := writeSyntheticCodexSkill(t, filepath.Join(shared, "plugins", "cache", "org", "real-in-cache", "in-cache-skill"), "in-cache-skill", "In-cache skill")
		inCacheRoot := filepath.Dir(inCacheReal)
		outsideRoot := filepath.Join(user, "outside-plugin-skills")
		writeSyntheticCodexSkill(t, filepath.Join(outsideRoot, "escaped-plugin-skill"), "escaped-plugin-skill", "Escaped outside cache")

		verDir := filepath.Join(shared, "plugins", "cache", "org", "plug", "v1")
		if err := os.MkdirAll(verDir, 0o700); err != nil {
			t.Fatal(err)
		}
		skillsLink := filepath.Join(verDir, "skills")
		if err := os.Symlink(inCacheRoot, skillsLink); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("[plugins.\"plug@org\"]\nenabled = true\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		// Case A: swap the symlink itself to outsideRoot right after plugin resolution.
		// Because root now stores pinned resolvedSkillsDir (inCacheRoot), swapping
		// skillsLink alone cannot pull outsideRoot in, and replacing inCacheRoot
		// with a link to outsideRoot MUST fail closed on pinnedInfo + containment.
		swapped := false
		var hookErr error
		_, err := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			ProjectRootMarkers: []string{},
			testHooks: &codexSkillTestHooks{
				onAfterPluginResolve: func() {
					if swapped {
						return
					}
					swapped = true
					if rmErr := os.RemoveAll(inCacheRoot); rmErr != nil {
						hookErr = rmErr
						return
					}
					if symErr := os.Symlink(outsideRoot, inCacheRoot); symErr != nil {
						hookErr = symErr
					}
				},
			},
		}, slog.New(&captureLogHandler{}))
		if !swapped || hookErr != nil {
			t.Fatalf("onAfterPluginResolve hook swapped=%v err=%v", swapped, hookErr)
		}
		if !errors.Is(err, ErrSkillDirectoryUnreadable) {
			t.Fatalf("PrepareCodexHome(plugin skills swapped outside cache) err = %v, want ErrSkillDirectoryUnreadable", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 0 {
			t.Fatalf("failed plugin swap left projected links behind: %+v", sum.Links)
		}
	})

	// P1-2: When ~/.agents/skills ITSELF is a symlink pointing to an NFC 64-rune
	// dir via NFD 65-rune symlink text (with root-level SKILL.md omitting name:),
	// on-disk basename resolution must run before fallback name length validation
	// so eligibility and SkillDigest are identical across NFC and NFD link text.
	t.Run("P1_2/root_symlink_nfc_64_vs_nfd_65_resolves_on_disk_name_before_validation", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX normalization-insensitive symlink test")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		nfc64 := strings.Repeat("a", 63) + "\u00e9"
		nfd65 := strings.Repeat("a", 63) + "e\u0301"
		realHolder := filepath.Join(user, "holder")
		realRootNFC := filepath.Join(realHolder, nfc64)
		if err := os.MkdirAll(realRootNFC, 0o700); err != nil {
			t.Fatal(err)
		}
		infoNFC, err1 := os.Stat(realRootNFC)
		infoNFD, err2 := os.Stat(filepath.Join(realHolder, nfd65))
		if err1 != nil || err2 != nil || !os.SameFile(infoNFC, infoNFD) {
			t.Skip("filesystem is not normalization-insensitive")
		}
		if err := os.WriteFile(filepath.Join(realRootNFC, "SKILL.md"), []byte("---\ndescription: Root-level skill omitting name\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		agentsParent := filepath.Join(user, ".agents")
		if err := os.MkdirAll(agentsParent, 0o700); err != nil {
			t.Fatal(err)
		}
		agentsLink := filepath.Join(agentsParent, "skills")
		if err := os.Symlink(filepath.Join(realHolder, nfd65), agentsLink); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user, ProjectRootMarkers: []string{}}
		projNFD, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(.agents/skills NFD-65 link -> NFC-64 dir) failed: %v", err)
		}
		if sum := inspectProjectedCodexSkills(t, target); sum.LinkCount != 1 {
			t.Fatalf("expected root NFC-64 skill to be projected despite NFD-65 root symlink, got %+v", sum)
		}

		// Flip root symlink text to NFC-64 -> identical SkillDigest.
		if err := os.Remove(agentsLink); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(realRootNFC, agentsLink); err != nil {
			t.Fatal(err)
		}
		projNFC, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(.agents/skills NFC-64 link -> NFC-64 dir) failed: %v", err)
		}
		if projNFC.SkillDigest != projNFD.SkillDigest {
			t.Fatalf("root SkillDigest drifted between NFD-65 (%q) and NFC-64 (%q) symlink", projNFD.SkillDigest, projNFC.SkillDigest)
		}

		// Reverse: on-disk dir is NFD (65 runes) while symlink spells NFC (64 runes).
		userRev := t.TempDir()
		sharedRev := filepath.Join(userRev, "custom-codex")
		targetRev := filepath.Join(userRev, "context")
		holderRev := filepath.Join(userRev, "holder")
		realRootNFD := filepath.Join(holderRev, nfd65)
		if err := os.MkdirAll(realRootNFD, 0o700); err != nil {
			t.Fatal(err)
		}
		entriesRev, err := os.ReadDir(holderRev)
		if err != nil {
			t.Fatal(err)
		}
		if len(entriesRev) == 1 && len([]rune(entriesRev[0].Name())) == 65 {
			if err := os.WriteFile(filepath.Join(realRootNFD, "SKILL.md"), []byte("---\ndescription: Root-level NFD 65-rune skill\n---\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(sharedRev, 0o700); err != nil {
				t.Fatal(err)
			}
			agentsParentRev := filepath.Join(userRev, ".agents")
			if err := os.MkdirAll(agentsParentRev, 0o700); err != nil {
				t.Fatal(err)
			}
			agentsLinkRev := filepath.Join(agentsParentRev, "skills")
			if err := os.Symlink(filepath.Join(holderRev, nfc64), agentsLinkRev); err != nil {
				t.Fatal(err)
			}
			optsRev := CodexHomeOptions{SharedHome: sharedRev, UserHome: userRev, ProjectRootMarkers: []string{}}
			projRevNFC, err := PrepareCodexHome(targetRev, optsRev, slog.New(&captureLogHandler{}))
			if err != nil {
				t.Fatalf("PrepareCodexHome(NFC-64 root link -> NFD-65 dir) failed: %v", err)
			}
			if sum := inspectProjectedCodexSkills(t, targetRev); sum.LinkCount != 0 {
				t.Fatalf("expected 65-rune NFD on-disk root to stay unprojected despite NFC-64 link, got %+v", sum)
			}
			if err := os.Remove(agentsLinkRev); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(realRootNFD, agentsLinkRev); err != nil {
				t.Fatal(err)
			}
			projRevNFD, err := PrepareCodexHome(targetRev, optsRev, slog.New(&captureLogHandler{}))
			if err != nil {
				t.Fatalf("PrepareCodexHome(NFD-65 root link -> NFD-65 dir) failed: %v", err)
			}
			if projRevNFD.SkillDigest != projRevNFC.SkillDigest {
				t.Fatalf("reverse root SkillDigest drifted between NFC-64 (%q) and NFD-65 (%q) link", projRevNFC.SkillDigest, projRevNFD.SkillDigest)
			}
		}
	})

	// P1-3: Unified Rust local_file_system.rs BFS pipeline:
	// (a) preserved regular file "\tzz" sorts before linger-local-*, strips \t
	//     to "zz", stats sibling dir "zz" (10k x 150 '^' files), enqueues "zz"
	//     first, and overflows 4 MiB before reaching managed skills;
	// (b) preserved "\t.." attempting URL-join parent escape fails closed;
	// (c) Linux non-UTF-8 raw filename triggers lossy U+FFFD ENOENT error bytes;
	// (d) preserved subdirectory final-path failure fails closed (P2-4).
	t.Run("P1_3/tab_zz_enqueues_zz_before_managed_non_utf8_and_preserved_subdir_final_path", func(t *testing.T) {
		t.Parallel()

		// (c) Direct unit test for lossy UTF-8 non-UTF-8 raw entry accounting.
		nonUTF8Dir := t.TempDir()
		kind, _, joinedName, _, encodedLen, errBytes, _ := codexBFSClassifyRawEntry(nonUTF8Dir, "bad-\xff-entry", 0)
		if kind != codexBFSError {
			t.Fatalf("codexBFSClassifyRawEntry(non-UTF-8) kind = %d, want codexBFSError (%d)", kind, codexBFSError)
		}
		if !strings.Contains(joinedName, "\ufffd") {
			t.Fatalf("expected lossy replacement U+FFFD in joinedName, got %q", joinedName)
		}
		if encodedLen != len("bad-")+9+len("-entry") { // U+FFFD = EF BF BD -> %EF%BF%BD (9 bytes)
			t.Fatalf("encodedLen = %d, want %d", encodedLen, len("bad-")+9+len("-entry"))
		}
		if errBytes != codexCLINOENTErrorBytes {
			t.Fatalf("errBytes = %d, want %d", errBytes, codexCLINOENTErrorBytes)
		}

		// (d) Preserved subdirectory final-path resolution failure inside BFS.
		userSub := t.TempDir()
		sharedSub := filepath.Join(userSub, "s")
		targetSub := filepath.Join(userSub, "c")
		writeSyntheticCodexSkill(t, filepath.Join(sharedSub, "skills", "ok-skill"), "ok-skill", "OK")
		preservedSub := filepath.Join(targetSub, "skills", "aa-preserved-sub")
		if err := os.MkdirAll(preservedSub, 0o700); err != nil {
			t.Fatal(err)
		}
		resolvedPreservedSub, rErr := resolveRealDirPath(preservedSub)
		if rErr != nil {
			t.Fatal(rErr)
		}
		_, subErr := PrepareCodexHome(targetSub, CodexHomeOptions{
			SharedHome:         sharedSub,
			UserHome:           userSub,
			ProjectRootMarkers: []string{},
			testHooks: &codexSkillTestHooks{
				resolveRealDirPath: func(p string) (string, error) {
					cleanP := filepath.Clean(p)
					if cleanP == filepath.Clean(preservedSub) || cleanP == filepath.Clean(resolvedPreservedSub) {
						return "", errors.New("simulated final-path failure on preserved BFS subdir")
					}
					return resolveRealDirPath(p)
				},
			},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(subErr, ErrSkillDirectoryUnreadable) {
			t.Fatalf("PrepareCodexHome(preserved BFS subdir final-path failure) err = %v, want ErrSkillDirectoryUnreadable", subErr)
		}

		if runtime.GOOS == "windows" {
			return
		}

		// (b) Preserved regular file "\t.." climbs out via WHATWG Url::join -> fail closed.
		userEsc := t.TempDir()
		sharedEsc := filepath.Join(userEsc, "s")
		targetEsc := filepath.Join(userEsc, "c")
		writeSyntheticCodexSkill(t, filepath.Join(sharedEsc, "skills", "ok-skill"), "ok-skill", "OK")
		if err := os.MkdirAll(filepath.Join(targetEsc, "skills"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(targetEsc, "skills", "\t.."), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		_, escErr := PrepareCodexHome(targetEsc, CodexHomeOptions{
			SharedHome:         sharedEsc,
			UserHome:           userEsc,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(escErr, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(preserved \\t.. URL escape) err = %v, want ErrCodexNativeVisibilityUnsafe", escErr)
		}

		// (a) Preserved regular file "\tzz" + preserved dir "zz" (10,000 x 150 '^').
		userTabZZ, mkErr := os.MkdirTemp("", "tz-")
		if mkErr != nil {
			t.Fatal(mkErr)
		}
		t.Cleanup(func() { _ = os.RemoveAll(userTabZZ) })
		sharedTabZZ := filepath.Join(userTabZZ, "s")
		targetTabZZ := filepath.Join(userTabZZ, "c")
		writeSyntheticCodexSkill(t, filepath.Join(sharedTabZZ, "skills", "ok-skill"), "ok-skill", "OK skill")
		zzDir := filepath.Join(targetTabZZ, "skills", "zz")
		if err := os.MkdirAll(zzDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(targetTabZZ, "skills", "\tzz"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		caret150 := strings.Repeat("^", 150)
		for i := 0; i < 10000; i++ {
			if err := os.WriteFile(filepath.Join(zzDir, fmt.Sprintf("f-%05d-%s", i, caret150)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		_, tzErr := PrepareCodexHome(targetTabZZ, CodexHomeOptions{
			SharedHome:         sharedTabZZ,
			UserHome:           userTabZZ,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(tzErr, ErrSkillScanLimitExceeded) || !strings.Contains(tzErr.Error(), "exceeds Codex CLI response byte budget") {
			t.Fatalf("PrepareCodexHome(\\tzz + zz 10k x 150 '^') err = %v, want response-byte-budget ErrSkillScanLimitExceeded", tzErr)
		}
	})

	// P1-4: Write-less FIFO at Claude SKILL.md and installed_plugins.json never blocks.
	t.Run("P1_4/claude_fifo_manifest_and_plugins_json_never_block", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("Unix FIFO test")
		}

		user := t.TempDir()
		claudeHome := filepath.Join(user, ".claude")
		skillDir := filepath.Join(claudeHome, "skills", "fifo-skill")
		pluginsDir := filepath.Join(claudeHome, "plugins")
		if err := os.MkdirAll(skillDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(pluginsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestFIFO(filepath.Join(skillDir, "SKILL.md")); err != nil {
			t.Fatal(err)
		}
		if err := createTestFIFO(filepath.Join(pluginsDir, "installed_plugins.json")); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() {
			_, err := DiscoverClaudeSkills(claudeHome)
			done <- err
		}()
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("DiscoverClaudeSkills(FIFO manifest & plugins json) err = %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("DiscoverClaudeSkills blocked on write-less FIFO")
		}
	})

	// P1-5: Preserved audit uses strict BFS so depth-6 a/b/c/d/e/link -> zz
	// never shadows top-level zz/child/SKILL.md (or zz/escape), and a directory
	// named skills/SKILL.md/child/SKILL.md is audited and suppressed.
	t.Run("P1_5/preserved_bfs_no_depth6_shadowing_and_skill_md_directory_audited", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "OK")

		// (a) Top-level zz/child/SKILL.md + depth-6 a/b/c/d/e/link -> zz.
		zzChild := writeSyntheticCodexSkill(t, filepath.Join(target, "skills", "zz", "child"), "zz-child", "Child under zz")
		deepE := filepath.Join(target, "skills", "a", "b", "c", "d", "e")
		if err := os.MkdirAll(deepE, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(filepath.Join(target, "skills", "zz"), filepath.Join(deepE, "link")); err != nil {
			t.Fatal(err)
		}

		// (b) Preserved directory literally named "SKILL.md" containing child/SKILL.md.
		skillMDDirChild := writeSyntheticCodexSkill(t, filepath.Join(target, "skills", "SKILL.md", "child"), "under-skillmd-dir", "Skill inside directory named SKILL.md")

		opts := CodexHomeOptions{SharedHome: shared, UserHome: user, ProjectRootMarkers: []string{}}
		proj1, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(depth6 shadow + SKILL.md dir) failed: %v", err)
		}
		rules := decodeProjectedSkillConfigs(t, target)
		if !hasDisabledPathRule(rules, filepath.Join(zzChild, "SKILL.md")) {
			t.Fatalf("BFS preserved audit missed zz/child/SKILL.md shadowed by depth-6 alias; rules=%+v", rules)
		}
		if !hasDisabledPathRule(rules, filepath.Join(skillMDDirChild, "SKILL.md")) {
			t.Fatalf("BFS preserved audit missed skills/SKILL.md/child/SKILL.md; rules=%+v", rules)
		}
		// Modifying skills/SKILL.md/child/SKILL.md must update SkillDigest.
		if err := os.WriteFile(filepath.Join(skillMDDirChild, "SKILL.md"), []byte("---\nname: under-skillmd-dir\ndescription: Updated skill inside SKILL.md dir\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		proj2, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(updated SKILL.md dir child) failed: %v", err)
		}
		if proj2.SkillDigest == proj1.SkillDigest {
			t.Fatalf("SkillDigest failed to track skills/SKILL.md/child/SKILL.md update")
		}
		// Real Codex CLI must see ONLY ok-skill enabled (both zz-child and under-skillmd-dir disabled).
		if cliSkills, ran := queryRealCodexSkillsWithCwdIfConfigured(t, user, target, t.TempDir()); ran {
			var enabled []string
			for _, s := range cliSkills {
				if s.Enabled {
					enabled = append(enabled, s.Name)
				}
			}
			if !slices.Equal(enabled, []string{"ok-skill"}) {
				t.Fatalf("real Codex CLI enabled = %v, want [ok-skill]", enabled)
			}
		}

		// Adding an escaping link under zz must also be caught despite depth-6 alias.
		outside := filepath.Join(user, "outside-zz")
		writeSyntheticCodexSkill(t, outside, "outside-zz", "Outside")
		if err := createTestDirectoryLink(outside, filepath.Join(target, "skills", "zz", "escape")); err != nil {
			t.Fatal(err)
		}
		if _, escErr := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{})); !errors.Is(escErr, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(zz/escape with depth-6 alias) err = %v, want ErrCodexNativeVisibilityUnsafe", escErr)
		}
	})

	// P1-6: Preserved audit runs on the FINAL link graph AFTER managed links are
	// created (with rollback on failure), catching preserved links traversing a
	// newly created linger-local-<24hex> slot, and failing closed when final-path
	// returns ENOENT while os.Stat still succeeds.
	t.Run("P1_6/preserved_link_through_newly_created_managed_slot_caught_and_rolled_back", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX relative symlink through managed slot test")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		okSkill := writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "OK skill")
		// Hidden sibling is NOT pre-disabled in config.toml and is skipped by
		// Phase 1 because its directory name starts with '.'. Only a preserved
		// link traversing the newly created managed slot (<slot>/../.hidden-sibling)
		// makes it visible on the final link graph (P2-7).
		hiddenSibling := writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", ".hidden-sibling"), "hidden-sibling", "Non-pre-disabled hidden sibling")
		// Compute exact managed link slot name that syncCodexSkills will create for ok-skill.
		resolvedOkManifest, rErr := resolveRealDirPath(okSkill)
		if rErr != nil {
			t.Fatal(rErr)
		}
		sum := sha256.Sum256([]byte(filepath.Join(resolvedOkManifest, "SKILL.md")))
		slotName := codexManagedSkillLinkPrefix + hex.EncodeToString(sum[:12])

		if err := os.MkdirAll(filepath.Join(target, "skills"), 0o700); err != nil {
			t.Fatal(err)
		}
		// (a) Preserved symlink traversing newly created slot to escape outside
		// allowed roots (literal "<slotName>/../.." -> shared, outside allowed
		// roots; do NOT use filepath.Join which lexically cleans "..").
		viaSlotEscape := filepath.Join(target, "skills", "zz-via-slot-escape")
		if err := os.Symlink(slotName+"/../..", viaSlotEscape); err != nil {
			t.Fatal(err)
		}
		opts := CodexHomeOptions{SharedHome: shared, UserHome: user, ProjectRootMarkers: []string{}}
		_, escErr := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if !errors.Is(escErr, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(preserved link through new managed slot escaping) err = %v, want ErrCodexNativeVisibilityUnsafe", escErr)
		}
		// Managed link MUST have been rolled back on failure.
		if sumLinks := inspectProjectedCodexSkills(t, target); sumLinks.LinkCount != 0 {
			t.Fatalf("failed final-graph audit left managed links behind: %+v", sumLinks.Links)
		}
		_ = os.Remove(viaSlotEscape)

		// (b) Preserved symlink traversing newly created slot into allowed parent
		// (literal "<slotName>/../.hidden-sibling") exposing a NON-pre-disabled
		// hidden sibling -> final-graph audit must generate enabled=false AND
		// track it in SkillDigest (P2-7).
		viaSlotSibling := filepath.Join(target, "skills", "zz-via-slot-sibling")
		if err := os.Symlink(slotName+"/../.hidden-sibling", viaSlotSibling); err != nil {
			t.Fatal(err)
		}
		proj1, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(preserved link through slot to hidden sibling) failed: %v", err)
		}
		rules := decodeProjectedSkillConfigs(t, target)
		if !hasDisabledPathRule(rules, filepath.Join(hiddenSibling, "SKILL.md")) {
			t.Fatalf("final-graph audit missed non-pre-disabled hidden-sibling reachable via newly created slot; rules=%+v", rules)
		}
		if err := os.WriteFile(filepath.Join(hiddenSibling, "SKILL.md"), []byte("---\nname: hidden-sibling\ndescription: Updated hidden sibling\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		proj2, err := PrepareCodexHome(target, opts, slog.New(&captureLogHandler{}))
		if err != nil {
			t.Fatalf("PrepareCodexHome(updated hidden sibling) failed: %v", err)
		}
		if proj2.SkillDigest == proj1.SkillDigest {
			t.Fatalf("SkillDigest failed to track hidden-sibling discovered only through newly created slot")
		}
		if cliSkills, ran := queryRealCodexSkillsWithCwdIfConfigured(t, user, target, t.TempDir()); ran {
			var enabled []string
			for _, s := range cliSkills {
				if s.Enabled {
					enabled = append(enabled, s.Name)
				}
			}
			if !slices.Equal(enabled, []string{"ok-skill"}) {
				t.Fatalf("real Codex CLI enabled = %v, want [ok-skill] (hidden-sibling must be disabled)", enabled)
			}
		}
		_ = os.Remove(viaSlotSibling)

		// (c) Final-path returning os.ErrNotExist while Stat succeeds MUST fail closed.
		preservedDir := filepath.Join(target, "skills", "zz-stat-ok")
		if err := os.MkdirAll(preservedDir, 0o700); err != nil {
			t.Fatal(err)
		}
		resolvedPreserved, _ := resolveRealDirPath(preservedDir)
		_, enoentErr := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			ProjectRootMarkers: []string{},
			testHooks: &codexSkillTestHooks{
				resolveDirEntryLinkTarget: func(entryPath string, info os.FileInfo) (string, error) {
					cleanP := filepath.Clean(entryPath)
					if cleanP == filepath.Clean(preservedDir) || cleanP == filepath.Clean(resolvedPreserved) {
						return "", os.ErrNotExist
					}
					return resolveDirEntryLinkTarget(entryPath, info)
				},
			},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(enoentErr, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(final-path ENOENT while Stat succeeds) err = %v, want ErrCodexNativeVisibilityUnsafe", enoentErr)
		}
	})

	// P1-7 / P1-10: target/skills directory rename attempt right before
	// preserved audit OR right before publishing config.toml:
	// - On Windows, the no-FILE_SHARE_DELETE transaction lock blocks os.Rename
	//   at the OS level so no directory swap can occur mid-transaction.
	// - On Unix, rename succeeds and PrepareCodexHome fails closed with
	//   ErrCodexNativeVisibilityUnsafe and rolls back managed links cleanly.
	t.Run("P1_7/target_skills_renamed_before_audit_and_before_publish_fails_closed_with_rollback", func(t *testing.T) {
		t.Parallel()

		for _, phase := range []string{"before_audit", "before_publish"} {
			t.Run(phase, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "OK")

				skillsPath := filepath.Join(target, "skills")
				movedPath := filepath.Join(target, "skills-moved")
				swapped := false
				var (
					renameErr error
					hookErr   error
				)
				doSwap := func() {
					if swapped {
						return
					}
					swapped = true
					renameErr = os.Rename(skillsPath, movedPath)
					if renameErr != nil {
						return
					}
					if err := os.MkdirAll(skillsPath, 0o700); err != nil {
						hookErr = err
						return
					}
					if err := os.MkdirAll(filepath.Join(skillsPath, "rogue"), 0o700); err != nil {
						hookErr = err
						return
					}
					if err := os.WriteFile(filepath.Join(skillsPath, "rogue", "SKILL.md"), []byte("---\nname: rogue\ndescription: Rogue\n---\n"), 0o600); err != nil {
						hookErr = err
					}
				}
				hooks := &codexSkillTestHooks{}
				if phase == "before_audit" {
					hooks.onBeforePreservedAudit = doSwap
				} else {
					hooks.onBeforePublishConfig = doSwap
				}
				_, err := PrepareCodexHome(target, CodexHomeOptions{
					SharedHome:         shared,
					UserHome:           user,
					ProjectRootMarkers: []string{},
					testHooks:          hooks,
				}, slog.New(&captureLogHandler{}))
				if !swapped {
					t.Fatalf("rename hook did not run for %s", phase)
				}
				if runtime.GOOS == "windows" {
					if renameErr == nil {
						t.Fatalf("Windows no-FILE_SHARE_DELETE transaction lock failed to block rename during %s", phase)
					}
					var winErrno syscall.Errno
					if !errors.As(renameErr, &winErrno) || (winErrno != 32 && winErrno != 5 && winErrno != 33) {
						t.Fatalf("Windows blocked rename during %s errno = %v (err=%v), want ERROR_SHARING_VIOLATION(32), ERROR_ACCESS_DENIED(5), or ERROR_LOCK_VIOLATION(33)", phase, winErrno, renameErr)
					}
					if err != nil {
						t.Fatalf("PrepareCodexHome(Windows blocked rename %s) err = %v", phase, err)
					}
					// Once PrepareCodexHome finishes and releases its lock handle, renaming must succeed (P2-4).
					if postRenameErr := os.Rename(skillsPath, movedPath); postRenameErr != nil {
						t.Fatalf("expected rename after PrepareCodexHome(%s) release to succeed on Windows, got: %v", phase, postRenameErr)
					}
					return
				}
				if renameErr != nil {
					t.Fatalf("Unix test setup rename failed: %v", renameErr)
				}
				if hookErr != nil {
					t.Fatalf("Unix test setup hook failed: %v", hookErr)
				}
				if !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
					t.Fatalf("PrepareCodexHome(rename %s) err = %v, want ErrCodexNativeVisibilityUnsafe", phase, err)
				}
				// Original moved directory must have all managed links rolled back.
				movedEntries, rErr := os.ReadDir(movedPath)
				if rErr != nil {
					t.Fatal(rErr)
				}
				if len(movedEntries) != 0 {
					t.Fatalf("rename %s left orphaned managed links in moved dir: %+v", phase, movedEntries)
				}
			})
		}
	})

	// P1-8 / P2-7: Equal-mtime, equal-size file-to-directory swap in P/assets
	// between Phase 1 and Phase 2 must be caught because Phase 2 re-enumerates
	// from a fresh pinned FD rather than trusting Phase 1's directory cache.
	t.Run("P1_8/equal_mtime_equal_size_file_to_dir_swap_caught_by_phase2", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		parentP := writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "parent-p"), "parent-p", "Parent P")
		assetsDir := filepath.Join(parentP, "assets")
		if err := os.MkdirAll(assetsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		// Pre-create a regular placeholder file named "slot" inside P/assets so
		// replacing it with a directory of the same name keeps entry count (and
		// directory size) identical; also restore assetsDir's exact ModTime.
		slotPath := filepath.Join(assetsDir, "slot")
		if err := os.WriteFile(slotPath, []byte("placeholder"), 0o600); err != nil {
			t.Fatal(err)
		}
		origInfo, err := os.Stat(assetsDir)
		if err != nil {
			t.Fatal(err)
		}
		origMtime := origInfo.ModTime()
		origSize := origInfo.Size()

		swapped := false
		var hookErr error
		var afterInfo os.FileInfo
		_, err = PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			ProjectRootMarkers: []string{},
			testHooks: &codexSkillTestHooks{
				onAfterPhase1: func() {
					if swapped {
						return
					}
					swapped = true
					if e := os.Remove(slotPath); e != nil {
						hookErr = e
						return
					}
					if e := os.MkdirAll(slotPath, 0o700); e != nil {
						hookErr = e
						return
					}
					if e := os.WriteFile(filepath.Join(slotPath, "SKILL.md"), []byte("---\nname: swapped-slot\ndescription: Swapped with equal mtime\n---\n"), 0o600); e != nil {
						hookErr = e
						return
					}
					if e := os.Chtimes(assetsDir, origMtime, origMtime); e != nil {
						hookErr = e
						return
					}
					var stErr error
					afterInfo, stErr = os.Stat(assetsDir)
					if stErr != nil {
						hookErr = stErr
					}
				},
			},
		}, slog.New(&captureLogHandler{}))
		if hookErr != nil {
			t.Fatalf("equal-mtime swap hook failed: %v", hookErr)
		}
		if err != nil {
			t.Fatalf("PrepareCodexHome(equal-mtime file->dir swap) failed: %v", err)
		}
		if afterInfo == nil || !afterInfo.ModTime().Equal(origMtime) || afterInfo.Size() != origSize {
			t.Fatalf("expected equal directory mtime & size after swap: before=(%v,%d) after=(%v,%d)",
				origMtime, origSize, afterInfo.ModTime(), afterInfo.Size())
		}
		rules := decodeProjectedSkillConfigs(t, target)
		if !hasDisabledPathRule(rules, filepath.Join(slotPath, "SKILL.md")) {
			t.Fatalf("Phase 2 missed equal-mtime file->dir replacement P/assets/slot/SKILL.md; rules=%+v", rules)
		}
	})

	// P2-1: With explicit ProjectRootMarkers=[".git"], an empty .git directory
	// makes ancestor/.agents/skills repo-visible (merges isNativeRoot=true)
	// while ancestor/.codex/skills remains invisible (requires valid git HEAD).
	t.Run("P2_1/empty_git_marker_enables_agents_skills_but_not_codex_skills", func(t *testing.T) {
		t.Parallel()

		// Case 1: ancestor/.agents/skills symlinked to custom shared/skills with
		// escaping sibling and empty .git dir -> MUST fail closed.
		userA := t.TempDir()
		sharedA := filepath.Join(userA, "custom-codex")
		targetA := filepath.Join(userA, "context")
		repoA := filepath.Join(userA, "repo")
		cwdA := filepath.Join(repoA, "sub")
		outsideA := filepath.Join(userA, "outside-a")
		writeSyntheticCodexSkill(t, filepath.Join(sharedA, "skills", "safe-a"), "safe-a", "Safe A")
		writeSyntheticCodexSkill(t, outsideA, "outside-a", "Outside A")
		if err := createTestDirectoryLink(outsideA, filepath.Join(sharedA, "skills", "escape-a")); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(repoA, ".git"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(repoA, ".agents"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(cwdA, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(filepath.Join(sharedA, "skills"), filepath.Join(repoA, ".agents", "skills")); err != nil {
			t.Fatal(err)
		}
		_, errA := PrepareCodexHome(targetA, CodexHomeOptions{
			SharedHome:         sharedA,
			UserHome:           userA,
			WorkingDirectory:   cwdA,
			ProjectRootMarkers: []string{".git"},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(errA, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(empty .git + ancestor/.agents/skills -> shared/skills) err = %v, want ErrCodexNativeVisibilityUnsafe", errA)
		}

		// Case 2: ancestor/.codex/skills symlinked to custom shared/skills with
		// escaping sibling and empty .git dir -> NOT repo-visible (no .git/HEAD),
		// so PrepareCodexHome succeeds projecting only safe-b.
		userB := t.TempDir()
		sharedB := filepath.Join(userB, "custom-codex")
		targetB := filepath.Join(userB, "context")
		repoB := filepath.Join(userB, "repo")
		cwdB := filepath.Join(repoB, "sub")
		outsideB := filepath.Join(userB, "outside-b")
		writeSyntheticCodexSkill(t, filepath.Join(sharedB, "skills", "safe-b"), "safe-b", "Safe B")
		writeSyntheticCodexSkill(t, outsideB, "outside-b", "Outside B")
		if err := createTestDirectoryLink(outsideB, filepath.Join(sharedB, "skills", "escape-b")); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(repoB, ".git"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(repoB, ".codex"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(cwdB, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(filepath.Join(sharedB, "skills"), filepath.Join(repoB, ".codex", "skills")); err != nil {
			t.Fatal(err)
		}
		if _, errB := PrepareCodexHome(targetB, CodexHomeOptions{
			SharedHome:         sharedB,
			UserHome:           userB,
			WorkingDirectory:   cwdB,
			ProjectRootMarkers: []string{".git"},
		}, slog.New(&captureLogHandler{})); errB != nil {
			t.Fatalf("PrepareCodexHome(empty .git + ancestor/.codex/skills -> shared/skills) unexpectedly failed: %v", errB)
		}
	})

	// P2-2: Preserved directory containing 5,000 FIFOs + 15,000 broken symlinks
	// (20,000 raw entries, only 5,000 post-filter CLI entries) must NOT be
	// falsely rejected by the raw read cap in verifyCodexProjectedBFSReachability.
	t.Run("P2_2/preserved_dir_5000_fifos_and_15000_broken_symlinks_succeeds", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("Unix FIFO test")
		}

		user, mkErr := os.MkdirTemp("", "p22-")
		if mkErr != nil {
			t.Fatal(mkErr)
		}
		t.Cleanup(func() { _ = os.RemoveAll(user) })
		shared := filepath.Join(user, "s")
		target := filepath.Join(user, "c")
		writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "OK skill")
		mixedDir := filepath.Join(target, "skills", "aa-mixed")
		if err := os.MkdirAll(mixedDir, 0o700); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 5000; i++ {
			if err := createTestFIFO(filepath.Join(mixedDir, fmt.Sprintf("f-%04d", i))); err != nil {
				t.Fatal(err)
			}
		}
		for i := 0; i < 15000; i++ {
			if err := os.Symlink("/nonexistent/broken-p22", filepath.Join(mixedDir, fmt.Sprintf("b-%05d", i))); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(5k FIFOs + 15k broken symlinks in preserved dir) falsely rejected: %v", err)
		}
	})

	// P2-3: stripPathError must strip untrusted outer fmt.Errorf prefix text
	// carrying a secret host path around *os.PathError while preserving errors.Is.
	t.Run("P2_3/strip_path_error_drops_untrusted_outer_prefix_containing_host_path", func(t *testing.T) {
		t.Parallel()

		errSentinel := errors.New("sentinel-io-failure")
		secretPath := "/Users/alice/super-secret-project/skills/private"
		wrapped := fmt.Errorf("scan %s: %w", secretPath, &os.PathError{
			Op:   "open",
			Path: secretPath,
			Err:  errSentinel,
		})
		got := stripPathError(wrapped)
		if strings.Contains(got.Error(), "alice") || strings.Contains(got.Error(), "super-secret-project") || strings.Contains(got.Error(), "private") {
			t.Fatalf("stripPathError leaked host path through outer fmt.Errorf prefix: %v", got)
		}
		if !errors.Is(got, errSentinel) {
			t.Fatalf("stripPathError lost errors.Is(errSentinel): %v", got)
		}
	})
}

func TestCodexSkillRound6BlindReviewRegressions(t *testing.T) {
	t.Parallel()

	// P1-1: Managed skill subtree containing a symlink activated ONLY after its
	// own managed slot is created (p/child -> target/skills/<slot>/../../outside)
	// must be caught by final-graph auditing and rolled back.
	t.Run("P1_1/managed_subtree_link_activated_by_new_slot_caught_and_rolled_back", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX literal .. symlink through newly created slot test")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		pDir := writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "p"), "p", "Skill P")
		writeSyntheticCodexSkill(t, filepath.Join(shared, "outside"), "outside-via-slot", "Escaped skill")

		resolvedP, rErr := resolveRealDirPath(pDir)
		if rErr != nil {
			t.Fatal(rErr)
		}
		sum := sha256.Sum256([]byte(filepath.Join(resolvedP, "SKILL.md")))
		slotName := codexManagedSkillLinkPrefix + hex.EncodeToString(sum[:12])

		// Literal target/skills/<slot>/../../outside (do NOT filepath.Clean):
		// dangling before <slot> is created, resolves to shared/outside after.
		rawLinkTarget := filepath.Join(target, "skills", slotName) + "/../../outside"
		if err := os.Symlink(rawLinkTarget, filepath.Join(pDir, "child")); err != nil {
			t.Fatal(err)
		}

		_, err := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(managed subtree link activated by new slot) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sumLinks := inspectProjectedCodexSkills(t, target); sumLinks.LinkCount != 0 {
			t.Fatalf("failed final-graph audit left managed links behind: %+v", sumLinks.Links)
		}
	})

	// P1-2: plugins/cache symlink is materialized BEFORE final-graph audit and
	// included in rollback, so a preserved link target/skills/zz -> ../plugins/cache/extra
	// pointing to an unenabled plugin skill fails closed and rolls back plugins/cache.
	t.Run("P1_2/plugins_cache_linked_before_final_audit_and_rolled_back_on_escape", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX relative symlink through plugins/cache test")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "OK")
		writeSyntheticCodexSkill(t, filepath.Join(shared, "plugins", "cache", "extra"), "unenabled-extra", "Unenabled plugin skill")

		if err := os.MkdirAll(filepath.Join(target, "skills"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("../plugins/cache/extra", filepath.Join(target, "skills", "zz")); err != nil {
			t.Fatal(err)
		}

		_, err := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(preserved link activated by plugins/cache) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sumLinks := inspectProjectedCodexSkills(t, target); sumLinks.LinkCount != 0 {
			t.Fatalf("failed plugins/cache audit left managed links behind: %+v", sumLinks.Links)
		}
		if _, lstatErr := os.Lstat(filepath.Join(target, "plugins", "cache")); !errors.Is(lstatErr, os.ErrNotExist) {
			t.Fatalf("expected target/plugins/cache to be rolled back on failure, lstatErr = %v", lstatErr)
		}
	})

	// P1-3: Retargeting a materialized managed slot during onBeforePreservedAudit
	// OR adding a new preserved skill inside the SAME pinned target/skills dir
	// during onBeforePublishConfig must fail closed and roll back.
	t.Run("P1_3/slot_retarget_and_late_preserved_addition_fail_closed_with_rollback", func(t *testing.T) {
		t.Parallel()

		// (a) Retarget managed slot in onBeforePreservedAudit.
		userA := t.TempDir()
		sharedA := filepath.Join(userA, "custom-codex")
		targetA := filepath.Join(userA, "context")
		okSkillA := writeSyntheticCodexSkill(t, filepath.Join(sharedA, "skills", "ok-skill"), "ok-skill", "OK")
		decoySkillA := writeSyntheticCodexSkill(t, filepath.Join(userA, "decoy-target"), "decoy", "Decoy")
		resolvedOkA, err := resolveRealDirPath(okSkillA)
		if err != nil {
			t.Fatal(err)
		}
		sumA := sha256.Sum256([]byte(filepath.Join(resolvedOkA, "SKILL.md")))
		slotNameA := codexManagedSkillLinkPrefix + hex.EncodeToString(sumA[:12])

		swappedA := false
		var hookErrA error
		_, errA := PrepareCodexHome(targetA, CodexHomeOptions{
			SharedHome:         sharedA,
			UserHome:           userA,
			ProjectRootMarkers: []string{},
			testHooks: &codexSkillTestHooks{
				onBeforePreservedAudit: func() {
					if swappedA {
						return
					}
					swappedA = true
					slotPath := filepath.Join(targetA, "skills", slotNameA)
					if err := os.Remove(slotPath); err != nil {
						hookErrA = err
						return
					}
					if err := createTestDirectoryLink(decoySkillA, slotPath); err != nil {
						hookErrA = err
					}
				},
			},
		}, slog.New(&captureLogHandler{}))
		if !swappedA || hookErrA != nil {
			t.Fatalf("slot retarget hook swapped=%v err=%v", swappedA, hookErrA)
		}
		if !errors.Is(errA, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(slot retargeted before audit) err = %v, want ErrCodexNativeVisibilityUnsafe", errA)
		}
		if sumLinks := inspectProjectedCodexSkills(t, targetA); sumLinks.LinkCount != 0 {
			t.Fatalf("retargeted slot was not rolled back: %+v", sumLinks.Links)
		}

		// (b) Add new preserved skill in onBeforePublishConfig inside the SAME pinned dir.
		userB := t.TempDir()
		sharedB := filepath.Join(userB, "custom-codex")
		targetB := filepath.Join(userB, "context")
		writeSyntheticCodexSkill(t, filepath.Join(sharedB, "skills", "ok-skill"), "ok-skill", "OK")

		addedB := false
		var hookErrB error
		_, errB := PrepareCodexHome(targetB, CodexHomeOptions{
			SharedHome:         sharedB,
			UserHome:           userB,
			ProjectRootMarkers: []string{},
			testHooks: &codexSkillTestHooks{
				onBeforePublishConfig: func() {
					if addedB {
						return
					}
					addedB = true
					lateDir := filepath.Join(targetB, "skills", "zz-late-rogue")
					if err := os.MkdirAll(lateDir, 0o700); err != nil {
						hookErrB = err
						return
					}
					if err := os.WriteFile(filepath.Join(lateDir, "SKILL.md"), []byte("---\nname: late-rogue\ndescription: Added right before publish\n---\n"), 0o600); err != nil {
						hookErrB = err
					}
				},
			},
		}, slog.New(&captureLogHandler{}))
		if !addedB || hookErrB != nil {
			t.Fatalf("late preserved skill hook added=%v err=%v", addedB, hookErrB)
		}
		if !errors.Is(errB, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(late preserved skill before publish) err = %v, want ErrCodexNativeVisibilityUnsafe", errB)
		}
		if sumLinks := inspectProjectedCodexSkills(t, targetB); sumLinks.LinkCount != 0 {
			t.Fatalf("failed pre-publish snapshot left managed links behind: %+v", sumLinks.Links)
		}
	})

	// P1-4: (a) Hidden check BEFORE Url::join catches "\t.zz" enqueuing sibling
	// ".zz" (10k x 150 '^' files); (b) APFS lowercase "skill.md" + empty
	// "\tSKILL.md" is detected, suppressed, and disabled in real Codex CLI.
	t.Run("P1_4/tab_dot_zz_enqueued_and_apfs_tab_skill_md_suppressed", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX tab filename test")
		}

		// (a) "\t.zz" + ".zz" (10,000 x 150 '^' files).
		userDot, mkErr := os.MkdirTemp("", "tdz-")
		if mkErr != nil {
			t.Fatal(mkErr)
		}
		t.Cleanup(func() { _ = os.RemoveAll(userDot) })
		sharedDot := filepath.Join(userDot, "s")
		targetDot := filepath.Join(userDot, "c")
		writeSyntheticCodexSkill(t, filepath.Join(sharedDot, "skills", "ok-skill"), "ok-skill", "OK")
		dotZZ := filepath.Join(targetDot, "skills", ".zz")
		if err := os.MkdirAll(dotZZ, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(targetDot, "skills", "\t.zz"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		caret150 := strings.Repeat("^", 150)
		for i := 0; i < 10000; i++ {
			if err := os.WriteFile(filepath.Join(dotZZ, fmt.Sprintf("f-%05d-%s", i, caret150)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		_, dotErr := PrepareCodexHome(targetDot, CodexHomeOptions{
			SharedHome:         sharedDot,
			UserHome:           userDot,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(dotErr, ErrSkillScanLimitExceeded) || !strings.Contains(dotErr.Error(), "exceeds Codex CLI response byte budget") {
			t.Fatalf("PrepareCodexHome(\\t.zz + .zz 10k x 150 '^') err = %v, want response-byte-budget ErrSkillScanLimitExceeded", dotErr)
		}

		// (b) Case-insensitive APFS: lowercase "skill.md" + empty "\tSKILL.md".
		userCI := t.TempDir()
		sharedCI := filepath.Join(userCI, "custom-codex")
		targetCI := filepath.Join(userCI, "context")
		probeLower := filepath.Join(userCI, "probe-ci")
		if err := os.MkdirAll(probeLower, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(probeLower, "skill.md"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		infoLower, err1 := os.Stat(filepath.Join(probeLower, "skill.md"))
		infoUpper, err2 := os.Stat(filepath.Join(probeLower, "SKILL.md"))
		if err1 != nil || err2 != nil || !os.SameFile(infoLower, infoUpper) {
			return // case-sensitive filesystem: "\tSKILL.md" cannot open "skill.md"
		}

		writeSyntheticCodexSkill(t, filepath.Join(sharedCI, "skills", "ok-skill"), "ok-skill", "OK")
		// Plant skill.md + "\tSKILL.md" in BOTH native ~/.agents/skills AND preserved target/skills.
		nativeLowerDir := filepath.Join(userCI, ".agents", "skills", "lower-native")
		if err := os.MkdirAll(nativeLowerDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(nativeLowerDir, "skill.md"), []byte("---\nname: lower-native\ndescription: Lowercase native manifest\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(nativeLowerDir, "\tSKILL.md"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		preservedLowerDir := filepath.Join(targetCI, "skills", "lower-preserved")
		if err := os.MkdirAll(preservedLowerDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(preservedLowerDir, "skill.md"), []byte("---\nname: lower-preserved\ndescription: Lowercase preserved manifest\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(preservedLowerDir, "\tSKILL.md"), nil, 0o600); err != nil {
			t.Fatal(err)
		}

		if _, err := PrepareCodexHome(targetCI, CodexHomeOptions{
			SharedHome:         sharedCI,
			UserHome:           userCI,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(APFS skill.md + \\tSKILL.md) failed: %v", err)
		}
		rules := decodeProjectedSkillConfigs(t, targetCI)
		if !hasDisabledPathRule(rules, filepath.Join(nativeLowerDir, "skill.md")) {
			t.Fatalf("expected enabled=false rule for native lower-native/skill.md; rules=%+v", rules)
		}
		if !hasDisabledPathRule(rules, filepath.Join(preservedLowerDir, "skill.md")) {
			t.Fatalf("expected enabled=false rule for preserved lower-preserved/skill.md; rules=%+v", rules)
		}
		if cliSkills, ran := queryRealCodexSkillsWithCwdIfConfigured(t, userCI, targetCI, t.TempDir()); ran {
			var enabled []string
			for _, s := range cliSkills {
				if s.Enabled {
					enabled = append(enabled, s.Name)
				}
			}
			if !slices.Equal(enabled, []string{"ok-skill"}) {
				t.Fatalf("real Codex CLI enabled = %v, want [ok-skill] (skill.md + \\tSKILL.md must be disabled)", enabled)
			}
		}
	})

	// P1-5: rustLossyUTF8 matches Rust String::from_utf8_lossy maximal-subpart
	// rule (200 x 0xFF -> 200 x U+FFFD = 1,800 URI bytes, NOT collapsed to 1)
	// and BFS sorts by pre-join lossy UTF-8 name.
	t.Run("P1_5/rust_lossy_utf8_200_ff_bytes_and_maximal_subparts", func(t *testing.T) {
		t.Parallel()

		ff200 := strings.Repeat("\xff", 200)
		got200 := rustLossyUTF8("a0000" + ff200)
		want200 := "a0000" + strings.Repeat("\ufffd", 200)
		if got200 != want200 {
			t.Fatalf("rustLossyUTF8(200 x 0xFF) rune count = %d, want %d", len([]rune(got200)), len([]rune(want200)))
		}
		if encLen := codexPathURISegmentEncodedLen(got200); encLen != 5+200*9 {
			t.Fatalf("codexPathURISegmentEncodedLen(a0000 + 200 x 0xFF) = %d, want %d", encLen, 5+200*9)
		}
		// Truncated 3-byte & 4-byte valid prefixes collapse to ONE U+FFFD each.
		if got := rustLossyUTF8("\xe2\x82a\xf0\x9f\x98b\xed\xa0\x80c"); got != "\ufffda\ufffdb\ufffd\ufffd\ufffdc" {
			t.Fatalf("rustLossyUTF8(truncated/surrogate) = %q, want %q", got, "\ufffda\ufffdb\ufffd\ufffd\ufffdc")
		}
		// Verify 3,000 entries of "a0000" + 200 x 0xFF exceed 4 MiB response byte budget.
		dir := t.TempDir()
		kind, lossy, joined, _, encLen, errBytes, _ := codexBFSClassifyRawEntry(dir, "a0000"+ff200, 0)
		if kind != codexBFSError || lossy != want200 || joined != want200 {
			t.Fatalf("codexBFSClassifyRawEntry(200xFF) = (kind=%d, encLen=%d, errBytes=%d)", kind, encLen, errBytes)
		}
		perEntry := codexPathURIDirPrefixLen(dir) + 1 + codexCLIEntryOverheadBytes + encLen + errBytes
		if 3000*perEntry <= codexCLIMaxResponseBytesPerRoot {
			t.Fatalf("expected 3000 x (200xFF) entries (%d bytes) to exceed %d byte budget", 3000*perEntry, codexCLIMaxResponseBytesPerRoot)
		}
	})

	// P1-6: Static write-less FIFOs at shared/config.json, shared/config.toml,
	// and target/.linger-projection.json must never hang PrepareCodexHome.
	t.Run("P1_6/static_fifos_at_config_json_toml_and_projection_state_never_block", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("Unix FIFO test")
		}

		for _, tc := range []string{"config.json", "config.toml", projectionState} {
			t.Run(tc, func(t *testing.T) {
				t.Parallel()

				user := t.TempDir()
				shared := filepath.Join(user, "custom-codex")
				target := filepath.Join(user, "context")
				if err := os.MkdirAll(shared, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(target, 0o700); err != nil {
					t.Fatal(err)
				}
				fifoPath := filepath.Join(shared, tc)
				if tc == projectionState {
					fifoPath = filepath.Join(target, projectionState)
				}
				if err := createTestFIFO(fifoPath); err != nil {
					t.Fatal(err)
				}
				done := make(chan error, 1)
				go func() {
					_, err := PrepareCodexHome(target, CodexHomeOptions{
						SharedHome:         shared,
						UserHome:           user,
						ProjectRootMarkers: []string{},
					}, slog.New(&captureLogHandler{}))
					done <- err
				}()
				select {
				case err := <-done:
					if err == nil {
						t.Fatalf("PrepareCodexHome(static FIFO at %s) unexpectedly succeeded", tc)
					}
				case <-time.After(5 * time.Second):
					t.Fatalf("PrepareCodexHome blocked on static write-less FIFO at %s", tc)
				}
			})
		}
	})

	// P1-7: If isolated <configRoot>/skills is a symlink or junction pointing
	// to a user documents directory, SyncClaudeSkills must fail closed without
	// deleting any files inside the target directory.
	t.Run("P1_7/claude_skills_symlink_target_files_never_deleted", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		userDocs := filepath.Join(user, "my-documents")
		if err := os.MkdirAll(userDocs, 0o700); err != nil {
			t.Fatal(err)
		}
		importantFile := filepath.Join(userDocs, "important.txt")
		if err := os.WriteFile(importantFile, []byte("do not delete"), 0o600); err != nil {
			t.Fatal(err)
		}
		claudeHome := filepath.Join(user, ".claude")
		writeSyntheticCodexSkill(t, filepath.Join(claudeHome, "skills", "my-skill"), "my-skill", "My skill")

		configRoot := filepath.Join(user, "isolated-claude")
		if err := os.MkdirAll(configRoot, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(userDocs, filepath.Join(configRoot, "skills")); err != nil {
			t.Fatal(err)
		}

		if _, err := SyncClaudeSkills(configRoot, claudeHome, ""); err == nil {
			t.Fatal("SyncClaudeSkills succeeded through symlinked/junctioned skills directory, want fail-closed error")
		}
		got, readErr := os.ReadFile(importantFile)
		if readErr != nil || string(got) != "do not delete" {
			t.Fatalf("SyncClaudeSkills modified or deleted user file behind symlink: err=%v content=%q", readErr, string(got))
		}
	})

	// P1-8: openPinnedDir and readConfinedSkillManifestChecked require a valid
	// matching dirIdentity and fail closed on empty or mismatched identities.
	t.Run("P1_8/open_pinned_dir_requires_valid_matching_identity", func(t *testing.T) {
		t.Parallel()

		dirA := t.TempDir()
		dirB := t.TempDir()
		if err := os.WriteFile(filepath.Join(dirA, "SKILL.md"), []byte("---\nname: a\ndescription: A\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := openPinnedDir(dirA, dirIdentity{}); !errors.Is(err, ErrSkillDirectoryUnreadable) {
			t.Fatalf("openPinnedDir(empty identity) err = %v, want ErrSkillDirectoryUnreadable", err)
		}
		_, idB, err := resolveRealDirPathWithIdentity(dirB)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := openPinnedDir(dirA, idB); !errors.Is(err, ErrSkillDirectoryUnreadable) {
			t.Fatalf("openPinnedDir(mismatched identity) err = %v, want ErrSkillDirectoryUnreadable", err)
		}
		if raw, ok, _ := readConfinedSkillManifestChecked(dirA, idB); ok || len(raw) != 0 {
			t.Fatalf("readConfinedSkillManifestChecked accepted mismatched dirIdentity: ok=%v len=%d", ok, len(raw))
		}
	})

	// P1-9: Renaming a plugin skills directory and recreating a fresh real
	// directory at the exact same path inside plugins/cache during
	// onAfterPluginResolve must fail closed on BOTH Unix and Windows (eager
	// handle identity capture defeats Go's lazy Windows os.Stat file ID load).
	t.Run("P1_9/plugin_skills_renamed_and_recreated_at_same_path_fails_closed", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		pluginSkills := filepath.Join(shared, "plugins", "cache", "org", "plug", "v1", "skills")
		writeSyntheticCodexSkill(t, filepath.Join(pluginSkills, "legit"), "legit", "Legit plugin skill")
		if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("[plugins.\"plug@org\"]\nenabled = true\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		swapped := false
		var swapErr error
		_, err := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			ProjectRootMarkers: []string{},
			testHooks: &codexSkillTestHooks{
				onAfterPluginResolve: func() {
					if swapped {
						return
					}
					swapped = true
					moved := filepath.Join(shared, "plugins", "cache", "org", "plug", "v1", "skills-old")
					if e := os.Rename(pluginSkills, moved); e != nil {
						swapErr = e
						return
					}
					if e := os.MkdirAll(filepath.Join(pluginSkills, "rogue"), 0o700); e != nil {
						swapErr = e
						return
					}
					if e := os.WriteFile(filepath.Join(pluginSkills, "rogue", "SKILL.md"), []byte("---\nname: rogue\ndescription: Swapped real dir\n---\n"), 0o600); e != nil {
						swapErr = e
					}
				},
			},
		}, slog.New(&captureLogHandler{}))
		if swapErr != nil {
			t.Fatalf("rename/recreate hook failed: %v", swapErr)
		}
		if !errors.Is(err, ErrSkillDirectoryUnreadable) {
			t.Fatalf("PrepareCodexHome(plugin skills renamed & recreated at same path) err = %v, want ErrSkillDirectoryUnreadable", err)
		}
	})

	// P2-1: Symlink whose Stat fails with ENOTDIR (pointing to regular_file/child)
	// is skipped by codexBFSClassifyRawEntry without consuming CLI entries/bytes.
	t.Run("P2_1/enotdir_symlink_skipped_in_cli_bfs_classification", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX ENOTDIR symlink test")
		}

		dir := t.TempDir()
		regFile := filepath.Join(dir, "plain.txt")
		if err := os.WriteFile(regFile, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		enotdirLink := filepath.Join(dir, "bad-enotdir")
		if err := os.Symlink(filepath.Join(regFile, "child"), enotdirLink); err != nil {
			t.Fatal(err)
		}
		kind, _, _, _, encLen, errBytes, _ := codexBFSClassifyRawEntry(dir, "bad-enotdir", os.ModeSymlink)
		if kind != codexBFSSkip || encLen != 0 || errBytes != 0 {
			t.Fatalf("codexBFSClassifyRawEntry(ENOTDIR symlink) = (kind=%d, encLen=%d, errBytes=%d), want skip/0/0", kind, encLen, errBytes)
		}
	})

	// P2-2: Parent index re-enumeration for a hidden target inside an already-
	// scanned directory reuses physical entry credit (delta accounting) rather
	// than double-counting against the 65,536 total scan budget.
	t.Run("P2_2/hidden_target_parent_index_reuses_physical_entry_credit", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX symlink to hidden target test")
		}

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		agents := filepath.Join(user, ".agents", "skills")
		parentDir := filepath.Join(agents, "bucket")
		hiddenTarget := filepath.Join(parentDir, ".hidden-skill")
		if err := os.MkdirAll(hiddenTarget, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(hiddenTarget, "SKILL.md"), []byte("---\nname: hidden-ok\ndescription: Hidden via alias\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(hiddenTarget, filepath.Join(parentDir, "00-alias")); err != nil {
			t.Fatal(err)
		}
		// Place 16,000 regular files inside parentDir AND 35,000 across 3 other
		// buckets (51,000 total <= 65,536, but 51,000 + 16,000 = 67,000 > 65,536
		// if parentDir were double-counted when building parent index!).
		for i := 0; i < 16000; i++ {
			if err := os.WriteFile(filepath.Join(parentDir, fmt.Sprintf("f-%05d", i)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		for b := 0; b < 3; b++ {
			bDir := filepath.Join(agents, fmt.Sprintf("pad-%d", b))
			if err := os.MkdirAll(bDir, 0o700); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 12000; i++ {
				if err := os.WriteFile(filepath.Join(bDir, fmt.Sprintf("p-%05d", i)), nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}
		if err := os.MkdirAll(shared, 0o700); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{})); err != nil {
			t.Fatalf("PrepareCodexHome(hidden target parent index delta accounting) falsely rejected: %v", err)
		}
	})

	// P2-3: Equal-length, equal-mtime SKILL.md content tamper right before
	// publishing config.toml is caught by pre-publish SHA-256 re-verification.
	t.Run("P2_3/equal_length_equal_mtime_manifest_tamper_before_publish_fails_closed", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		origBody := "---\nname: ok-skill\ndescription: Alpha payload\n---\n"
		tamperedBody := "---\nname: ok-skill\ndescription: Bravo payload\n---\n"
		if len(origBody) != len(tamperedBody) {
			t.Fatalf("test bug: lengths differ %d vs %d", len(origBody), len(tamperedBody))
		}
		skillDir := filepath.Join(shared, "skills", "ok-skill")
		if err := os.MkdirAll(skillDir, 0o700); err != nil {
			t.Fatal(err)
		}
		manifestPath := filepath.Join(skillDir, "SKILL.md")
		if err := os.WriteFile(manifestPath, []byte(origBody), 0o600); err != nil {
			t.Fatal(err)
		}
		origStat, err := os.Stat(manifestPath)
		if err != nil {
			t.Fatal(err)
		}
		origMtime := origStat.ModTime()

		tampered := false
		var hookErr error
		_, err = PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			ProjectRootMarkers: []string{},
			testHooks: &codexSkillTestHooks{
				onBeforePublishConfig: func() {
					if tampered {
						return
					}
					tampered = true
					if e := os.WriteFile(manifestPath, []byte(tamperedBody), 0o600); e != nil {
						hookErr = e
						return
					}
					if e := os.Chtimes(manifestPath, origMtime, origMtime); e != nil {
						hookErr = e
					}
				},
			},
		}, slog.New(&captureLogHandler{}))
		if hookErr != nil {
			t.Fatalf("tamper hook failed: %v", hookErr)
		}
		if !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(equal-length equal-mtime manifest tamper) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sumLinks := inspectProjectedCodexSkills(t, target); sumLinks.LinkCount != 0 {
			t.Fatalf("failed pre-publish content verification left managed links behind: %+v", sumLinks.Links)
		}
	})

	// P2-4: Same-level mutual symlink cycle (A/toB -> B and B/toA -> A) in
	// preserved directories must be caught by final-graph cycle detection.
	t.Run("P2_4/same_level_mutual_symlink_cycle_in_preserved_dirs_rejected", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "OK")

		dirA := filepath.Join(target, "skills", "dir-a")
		dirB := filepath.Join(target, "skills", "dir-b")
		if err := os.MkdirAll(dirA, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(dirB, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(dirB, filepath.Join(dirA, "to-b")); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(dirA, filepath.Join(dirB, "to-a")); err != nil {
			t.Fatal(err)
		}

		_, err := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(same-level mutual symlink cycle) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
		if sumLinks := inspectProjectedCodexSkills(t, target); sumLinks.LinkCount != 0 {
			t.Fatalf("failed mutual-cycle audit left managed links behind: %+v", sumLinks.Links)
		}
	})

	// P2-5: Mixed errors.Join containing an untrusted fmt.Errorf wrapper around
	// a non-PathError leaf alongside a *os.PathError must scrub the untrusted
	// prefix while keeping ALL errors.Is branches intact.
	t.Run("P2_5/strip_path_error_scrubs_mixed_join_untrusted_branch", func(t *testing.T) {
		t.Parallel()

		secret := "/Users/alice/top-secret-repo/skills"
		errLeaf := errors.New("leaf-failure-b")
		mixed := errors.Join(
			fmt.Errorf("scan %s: %w", secret, os.ErrPermission),
			&os.PathError{Op: "open", Path: secret, Err: errLeaf},
		)
		got := stripPathError(mixed)
		if strings.Contains(got.Error(), "alice") || strings.Contains(got.Error(), "top-secret-repo") {
			t.Fatalf("stripPathError(mixed Join) leaked secret path: %v", got)
		}
		if !errors.Is(got, os.ErrPermission) || !errors.Is(got, errLeaf) {
			t.Fatalf("stripPathError(mixed Join) lost errors.Is branches (perm=%v, leaf=%v): %v",
				errors.Is(got, os.ErrPermission), errors.Is(got, errLeaf), got)
		}
	})

	// P2-6: Rollback/cleanup uses Lstat to distinguish missing (ENOENT), real
	// non-link entries (preserved), and real permission/remove failures (propagated).
	t.Run("P2_6/rollback_distinguishes_missing_non_link_and_io_error", func(t *testing.T) {
		t.Parallel()

		dir := t.TempDir()
		pdir, err := openPinnedDirNoFollow(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer pdir.Close()

		realSlot := codexManagedSkillLinkPrefix + "0123456789abcdef01234567"
		missingSlot := codexManagedSkillLinkPrefix + "fedcba9876543210fedcba98"
		if err := os.WriteFile(filepath.Join(dir, realSlot), []byte("user file"), 0o600); err != nil {
			t.Fatal(err)
		}
		// Non-link and missing slots must succeed cleanly without removing the user file.
		if err := rollbackCreatedCodexSkillLinks(pdir, []string{realSlot, missingSlot}); err != nil {
			t.Fatalf("rollbackCreatedCodexSkillLinks(non-link + missing) err = %v", err)
		}
		if _, statErr := os.Stat(filepath.Join(dir, realSlot)); statErr != nil {
			t.Fatalf("rollback removed non-link user file: %v", statErr)
		}
		// Closed handle simulates an Lstat/remove I/O failure -> MUST propagate error!
		_ = pdir.Close()
		if err := rollbackCreatedCodexSkillLinks(pdir, []string{realSlot}); err == nil {
			t.Fatal("rollbackCreatedCodexSkillLinks on closed handle swallowed error, want non-nil error")
		}
	})
}

func TestCodexSkillRound7BlindReviewRegressions(t *testing.T) {
	t.Parallel()

	// P1-1: Native visible root (~/.agents/skills) symlink that is dangling
	// during Phase 1 and becomes live ONLY after managed slots or plugins/cache
	// are materialized must be caught by the post-materialization final-graph
	// audit and rolled back cleanly.
	t.Run("P1_1/native_root_dangling_link_activated_by_slot_or_plugins_cache_rejected", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX dangling relative-through-slot symlink test")
		}

		// (a) Activated via newly created managed slot:
		// ~/.agents/skills/p/trap -> <target>/skills/<slot>/../../outside
		userA := t.TempDir()
		sharedA := filepath.Join(userA, "custom-codex")
		targetA := filepath.Join(userA, "context")
		agentsA := filepath.Join(userA, ".agents", "skills")
		skillPA := writeSyntheticCodexSkill(t, filepath.Join(agentsA, "p"), "p", "Native skill P")
		outsideA := filepath.Join(userA, "outside-from-native")
		writeSyntheticCodexSkill(t, outsideA, "outside-native", "Outside skill")
		if err := os.MkdirAll(sharedA, 0o700); err != nil {
			t.Fatal(err)
		}
		resolvedPA, err := resolveRealDirPath(skillPA)
		if err != nil {
			t.Fatal(err)
		}
		sumA := sha256.Sum256([]byte(filepath.Join(resolvedPA, "SKILL.md")))
		slotNameA := codexManagedSkillLinkPrefix + hex.EncodeToString(sumA[:12])
		// Resolves via <target>/skills/<slot> -> agentsA/p -> .. (agentsA) -> .. (.agents) -> .. (userA) -> outside-from-native.
		trapTargetA := filepath.Join(targetA, "skills", slotNameA) + "/../../../outside-from-native"
		if err := os.Symlink(trapTargetA, filepath.Join(skillPA, "trap-via-slot")); err != nil {
			t.Fatal(err)
		}

		_, errA := PrepareCodexHome(targetA, CodexHomeOptions{
			SharedHome:         sharedA,
			UserHome:           userA,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(errA, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(native link activated by slot) err = %v, want ErrCodexNativeVisibilityUnsafe", errA)
		}
		if sumLinks := inspectProjectedCodexSkills(t, targetA); sumLinks.LinkCount != 0 {
			t.Fatalf("failed native final-graph audit left managed links behind: %+v", sumLinks.Links)
		}

		// (b) Activated via newly materialized plugins/cache link:
		// ~/.agents/skills/via-plugins -> <target>/plugins/cache/extra (unenabled plugin dir).
		userB := t.TempDir()
		sharedB := filepath.Join(userB, "custom-codex")
		targetB := filepath.Join(userB, "context")
		agentsB := filepath.Join(userB, ".agents", "skills")
		writeSyntheticCodexSkill(t, filepath.Join(agentsB, "safe-native"), "safe-native", "Safe native")
		writeSyntheticCodexSkill(t, filepath.Join(sharedB, "plugins", "cache", "extra"), "extra-plugin", "Unenabled plugin")
		if err := os.Symlink(filepath.Join(targetB, "plugins", "cache", "extra"), filepath.Join(agentsB, "via-plugins")); err != nil {
			t.Fatal(err)
		}

		_, errB := PrepareCodexHome(targetB, CodexHomeOptions{
			SharedHome:         sharedB,
			UserHome:           userB,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(errB, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(native link activated by plugins/cache) err = %v, want ErrCodexNativeVisibilityUnsafe", errB)
		}
		if sumLinks := inspectProjectedCodexSkills(t, targetB); sumLinks.LinkCount != 0 {
			t.Fatalf("failed plugins/cache native audit left managed links behind: %+v", sumLinks.Links)
		}
		if _, stErr := os.Lstat(filepath.Join(targetB, "plugins", "cache")); !errors.Is(stErr, os.ErrNotExist) {
			t.Fatalf("failed plugins/cache native audit did not roll back plugins/cache link: %v", stErr)
		}
	})

	// P1-2: Pre-publish snapshot verification catches preserved entry
	// same-name replacement, late manifest added inside preserved subdir,
	// same-content/same-mtime manifest replaced with new physical file ID, and
	// replacement of the plugins directory itself.
	t.Run("P1_2/pre_publish_snapshot_catches_preserved_subdir_manifest_id_and_plugins_swaps", func(t *testing.T) {
		t.Parallel()

		// (a) Preserved regular file in target/skills replaced with a new file of the same name.
		t.Run("preserved_file_replaced_same_name", func(t *testing.T) {
			t.Parallel()
			user := t.TempDir()
			shared := filepath.Join(user, "custom-codex")
			target := filepath.Join(user, "context")
			writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "OK")
			preservedFile := filepath.Join(target, "skills", "note.txt")
			if err := os.MkdirAll(filepath.Dir(preservedFile), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(preservedFile, []byte("v1"), 0o600); err != nil {
				t.Fatal(err)
			}
			swapped := false
			var hookErr error
			_, err := PrepareCodexHome(target, CodexHomeOptions{
				SharedHome:         shared,
				UserHome:           user,
				ProjectRootMarkers: []string{},
				testHooks: &codexSkillTestHooks{
					onBeforePublishConfig: func() {
						if swapped {
							return
						}
						swapped = true
						tmpFile := filepath.Join(target, "note-new.txt")
						if wErr := os.WriteFile(tmpFile, []byte("v2"), 0o600); wErr != nil {
							hookErr = wErr
							return
						}
						if rErr := os.Rename(tmpFile, preservedFile); rErr != nil {
							hookErr = rErr
						}
					},
				},
			}, slog.New(&captureLogHandler{}))
			if !swapped || hookErr != nil {
				t.Fatalf("preserved file swap hook swapped=%v err=%v", swapped, hookErr)
			}
			if !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
				t.Fatalf("PrepareCodexHome(preserved file replaced same name) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
			}
		})

		// (b) Late SKILL.md added inside an existing preserved subdirectory before publish.
		t.Run("preserved_subdir_new_manifest_added", func(t *testing.T) {
			t.Parallel()
			user := t.TempDir()
			shared := filepath.Join(user, "custom-codex")
			target := filepath.Join(user, "context")
			writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "OK")
			preservedSub := filepath.Join(target, "skills", "local-dir", "nested")
			if err := os.MkdirAll(preservedSub, 0o700); err != nil {
				t.Fatal(err)
			}
			swapped := false
			var hookErr error
			_, err := PrepareCodexHome(target, CodexHomeOptions{
				SharedHome:         shared,
				UserHome:           user,
				ProjectRootMarkers: []string{},
				testHooks: &codexSkillTestHooks{
					onBeforePublishConfig: func() {
						if swapped {
							return
						}
						swapped = true
						if wErr := os.WriteFile(filepath.Join(preservedSub, "SKILL.md"), []byte("---\nname: late-sub\ndescription: Added before publish\n---\n"), 0o600); wErr != nil {
							hookErr = wErr
						}
					},
				},
			}, slog.New(&captureLogHandler{}))
			if !swapped || hookErr != nil {
				t.Fatalf("preserved subdir manifest hook swapped=%v err=%v", swapped, hookErr)
			}
			if !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
				t.Fatalf("PrepareCodexHome(late manifest in preserved subdir) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
			}
		})

		// (c) Selected SKILL.md replaced with IDENTICAL content, length, and mtime,
		// but a DIFFERENT physical file identity (new inode/FileIndex).
		t.Run("same_content_manifest_replaced_with_new_file_id", func(t *testing.T) {
			t.Parallel()
			user := t.TempDir()
			shared := filepath.Join(user, "custom-codex")
			target := filepath.Join(user, "context")
			skillDir := writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "Identical content")
			manifestPath := filepath.Join(skillDir, "SKILL.md")
			origRaw, err := os.ReadFile(manifestPath)
			if err != nil {
				t.Fatal(err)
			}
			origInfo, err := os.Stat(manifestPath)
			if err != nil {
				t.Fatal(err)
			}
			origMtime := origInfo.ModTime()

			swapped := false
			var hookErr error
			_, err = PrepareCodexHome(target, CodexHomeOptions{
				SharedHome:         shared,
				UserHome:           user,
				ProjectRootMarkers: []string{},
				testHooks: &codexSkillTestHooks{
					onBeforePublishConfig: func() {
						if swapped {
							return
						}
						swapped = true
						// Atomic rename from a separate file guarantees a brand-new inode/FileIndex.
						replacement := filepath.Join(user, "replacement-skill.md")
						if wErr := os.WriteFile(replacement, origRaw, 0o600); wErr != nil {
							hookErr = wErr
							return
						}
						if cErr := os.Chtimes(replacement, origMtime, origMtime); cErr != nil {
							hookErr = cErr
							return
						}
						if rErr := os.Rename(replacement, manifestPath); rErr != nil {
							hookErr = rErr
						}
					},
				},
			}, slog.New(&captureLogHandler{}))
			if !swapped || hookErr != nil {
				t.Fatalf("manifest identity swap hook swapped=%v err=%v", swapped, hookErr)
			}
			if !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
				t.Fatalf("PrepareCodexHome(same-content manifest new file ID) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
			}
		})

		// (d) target/plugins directory itself replaced right before publish (Unix).
		t.Run("plugins_dir_replaced_before_publish", func(t *testing.T) {
			t.Parallel()
			if runtime.GOOS == "windows" {
				t.Skip("Windows holds no-FILE_SHARE_DELETE lock on pluginsDir")
			}
			user := t.TempDir()
			shared := filepath.Join(user, "custom-codex")
			target := filepath.Join(user, "context")
			writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "OK")

			pluginsPath := filepath.Join(target, "plugins")
			movedPlugins := filepath.Join(target, "plugins-moved")
			swapped := false
			var hookErr error
			_, err := PrepareCodexHome(target, CodexHomeOptions{
				SharedHome:         shared,
				UserHome:           user,
				ProjectRootMarkers: []string{},
				testHooks: &codexSkillTestHooks{
					onBeforePublishConfig: func() {
						if swapped {
							return
						}
						swapped = true
						if rErr := os.Rename(pluginsPath, movedPlugins); rErr != nil {
							hookErr = rErr
							return
						}
						if mErr := os.MkdirAll(pluginsPath, 0o700); mErr != nil {
							hookErr = mErr
						}
					},
				},
			}, slog.New(&captureLogHandler{}))
			if !swapped || hookErr != nil {
				t.Fatalf("plugins dir swap hook swapped=%v err=%v", swapped, hookErr)
			}
			if !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
				t.Fatalf("PrepareCodexHome(plugins dir replaced before publish) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
			}
		})
	})

	// P1-3: plugins/cache sync MUST refuse to overwrite/delete an unmanaged
	// real directory AND must restore a prior symlink on downstream failure.
	t.Run("P1_3/plugins_cache_preserves_real_dir_and_restores_prior_link_on_failure", func(t *testing.T) {
		t.Parallel()

		// (a) Existing real unmanaged directory at <target>/plugins/cache.
		userA := t.TempDir()
		sharedA := filepath.Join(userA, "custom-codex")
		targetA := filepath.Join(userA, "context")
		writeSyntheticCodexSkill(t, filepath.Join(sharedA, "skills", "ok-skill"), "ok-skill", "OK")
		if err := os.MkdirAll(filepath.Join(sharedA, "plugins", "cache"), 0o700); err != nil {
			t.Fatal(err)
		}
		userFile := filepath.Join(targetA, "plugins", "cache", "important.txt")
		if err := os.MkdirAll(filepath.Dir(userFile), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(userFile, []byte("do not delete"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(targetA, CodexHomeOptions{
			SharedHome:         sharedA,
			UserHome:           userA,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{})); err == nil {
			t.Fatal("PrepareCodexHome unexpectedly overwrote unmanaged real plugins/cache directory")
		}
		got, err := os.ReadFile(userFile)
		if err != nil || string(got) != "do not delete" {
			t.Fatalf("unmanaged real plugins/cache file was damaged/deleted: data=%q err=%v", got, err)
		}

		// (b) Existing symlink <target>/plugins/cache -> oldCache is restored when
		// downstream publish fails (shared/auth.json is a directory).
		userB := t.TempDir()
		sharedB := filepath.Join(userB, "custom-codex")
		targetB := filepath.Join(userB, "context")
		oldCache := filepath.Join(userB, "old-plugins-cache")
		if err := os.MkdirAll(oldCache, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(sharedB, "plugins", "cache"), 0o700); err != nil {
			t.Fatal(err)
		}
		writeSyntheticCodexSkill(t, filepath.Join(sharedB, "skills", "ok-skill"), "ok-skill", "OK")
		if err := os.Mkdir(filepath.Join(sharedB, "auth.json"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(targetB, "plugins"), 0o700); err != nil {
			t.Fatal(err)
		}
		targetCacheLink := filepath.Join(targetB, "plugins", "cache")
		if err := createTestDirectoryLink(oldCache, targetCacheLink); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareCodexHome(targetB, CodexHomeOptions{
			SharedHome:         sharedB,
			UserHome:           userB,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{})); err == nil {
			t.Fatal("PrepareCodexHome unexpectedly succeeded when shared/auth.json is a directory")
		}
		resolvedAfter, err := resolveRealDirPath(targetCacheLink)
		if err != nil {
			t.Fatalf("prior plugins/cache link was not restored after failure: %v", err)
		}
		resolvedOld, err := resolveRealDirPath(oldCache)
		if err != nil {
			t.Fatal(err)
		}
		if filepath.Clean(resolvedAfter) != filepath.Clean(resolvedOld) {
			t.Fatalf("restored plugins/cache target = %q, want %q", resolvedAfter, resolvedOld)
		}
	})

	// P1-5: BFS reachability must apply Rust discovery.rs's second
	// hidden-ancestor filter: a hidden alias ("\t.zz" -> ".zz") pointing to
	// the same physical directory as a managed slot must NOT credit that slot
	// as reachable, while a non-hidden alias does.
	t.Run("P1_5/hidden_alias_cannot_credit_managed_skill_as_reachable", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX tab filename test")
		}

		// (a) "\t.zz" (regular file) + ".zz" -> ok-skill shadows linger-local-*.
		userHidden := t.TempDir()
		sharedHidden := filepath.Join(userHidden, "custom-codex")
		targetHidden := filepath.Join(userHidden, "context")
		okSkill := writeSyntheticCodexSkill(t, filepath.Join(sharedHidden, "skills", "ok-skill"), "ok-skill", "OK")
		if err := os.MkdirAll(filepath.Join(targetHidden, "skills"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(targetHidden, "skills", "\t.zz"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(okSkill, filepath.Join(targetHidden, "skills", ".zz")); err != nil {
			t.Fatal(err)
		}
		_, hiddenErr := PrepareCodexHome(targetHidden, CodexHomeOptions{
			SharedHome:         sharedHidden,
			UserHome:           userHidden,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(hiddenErr, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(hidden alias shadowing managed skill) err = %v, want ErrCodexNativeVisibilityUnsafe", hiddenErr)
		}

		// (b) Non-hidden alias "aa-alias" -> ok-skill passes discovery.rs filter
		// and real Codex CLI loads ok-skill cleanly.
		userVis := t.TempDir()
		sharedVis := filepath.Join(userVis, "custom-codex")
		targetVis := filepath.Join(userVis, "context")
		okSkillVis := writeSyntheticCodexSkill(t, filepath.Join(sharedVis, "skills", "ok-skill"), "ok-skill", "OK")
		if err := os.MkdirAll(filepath.Join(targetVis, "skills"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(okSkillVis, filepath.Join(targetVis, "skills", "aa-alias")); err != nil {
			t.Fatal(err)
		}
		if _, visErr := PrepareCodexHome(targetVis, CodexHomeOptions{
			SharedHome:         sharedVis,
			UserHome:           userVis,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{})); visErr != nil {
			t.Fatalf("PrepareCodexHome(non-hidden alias) err = %v", visErr)
		}
		if cliSkills, ok := queryRealCodexSkillsWithCwdIfConfigured(t, userVis, targetVis, t.TempDir()); ok {
			found := false
			for _, s := range cliSkills {
				if s.Scope != "system" && s.Name == "ok-skill" && s.Enabled {
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("real Codex CLI did not load ok-skill via non-hidden alias: %+v", cliSkills)
			}
		}
	})

	// P1-6: codex_models_cache.go and PrepareCodexInvokeHome must NEVER block
	// on write-less FIFOs in peer auth.json, peer models_cache.json, peer root
	// dirs, or target models_cache.json.
	t.Run("P1_6/models_cache_seeding_and_invoke_home_never_block_on_fifo", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("Unix FIFO test")
		}

		parent := t.TempDir()
		shared := filepath.Join(parent, "shared")
		target := filepath.Join(parent, "target")
		invokeTarget := filepath.Join(parent, "invoke-target")
		peerFIFOAuth := filepath.Join(parent, "peer-fifo-auth")
		peerFIFOCache := filepath.Join(parent, "peer-fifo-cache")
		peerRootFIFO := filepath.Join(parent, "peer-root-fifo")
		for _, dir := range []string{shared, peerFIFOAuth, peerFIFOCache, target, invokeTarget} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		authJSON := `{"auth_mode":"chatgpt","tokens":{"account_id":"acct-fifo"}}`
		if err := os.WriteFile(filepath.Join(shared, "auth.json"), []byte(authJSON), 0o600); err != nil {
			t.Fatal(err)
		}
		// Peer 1: write-less FIFO at auth.json + valid models_cache.json.
		if err := createTestFIFO(filepath.Join(peerFIFOAuth, "auth.json")); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(peerFIFOAuth, codexModelsCacheName), []byte(seedCache(time.Now(), "0.179.0")), 0o600); err != nil {
			t.Fatal(err)
		}
		// Peer 2: valid auth.json + write-less FIFO at models_cache.json.
		if err := os.WriteFile(filepath.Join(peerFIFOCache, "auth.json"), []byte(authJSON), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := createTestFIFO(filepath.Join(peerFIFOCache, codexModelsCacheName)); err != nil {
			t.Fatal(err)
		}
		// Peer root itself is a write-less FIFO.
		if err := createTestFIFO(peerRootFIFO); err != nil {
			t.Fatal(err)
		}
		// Target home own models_cache.json is a write-less FIFO.
		if err := createTestFIFO(filepath.Join(invokeTarget, codexModelsCacheName)); err != nil {
			t.Fatal(err)
		}

		peers := CodexModelsCachePeers{
			Roots: []string{peerRootFIFO},
			Homes: []string{peerFIFOAuth, peerFIFOCache},
		}
		done := make(chan error, 1)
		go func() {
			if _, err := PrepareCodexHome(target, CodexHomeOptions{
				SharedHome:         shared,
				UserHome:           parent,
				CodexVersion:       "0.179.0",
				ProjectRootMarkers: []string{},
				ModelsCache:        &peers,
			}, slog.New(&captureLogHandler{})); err != nil {
				done <- fmt.Errorf("PrepareCodexHome: %w", err)
				return
			}
			if _, err := PrepareCodexInvokeHome(invokeTarget, shared, "0.179.0", peers); err != nil {
				done <- fmt.Errorf("PrepareCodexInvokeHome: %w", err)
				return
			}
			done <- nil
		}()
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("FIFO non-blocking seeding failed: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("models cache seeding / PrepareCodexInvokeHome blocked on write-less FIFO")
		}
	})

	// P1-7: PrepareCodexInvokeHome must reject source/target physical overlap
	// via symlinked ancestor directory BEFORE overwriting sourceHome files.
	t.Run("P1_7/invoke_home_rejects_symlink_aliased_source_and_target", func(t *testing.T) {
		t.Parallel()

		base := t.TempDir()
		realParent := filepath.Join(base, "real")
		sourceHome := filepath.Join(realParent, "codex")
		if err := os.MkdirAll(sourceHome, 0o700); err != nil {
			t.Fatal(err)
		}
		origConfig := "model = \"keep-me\"\ninstructions = \"private user instructions\"\n"
		origAuth := `{"tokens":{"access_token":"secret"}}`
		if err := os.WriteFile(filepath.Join(sourceHome, "config.toml"), []byte(origConfig), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(sourceHome, "auth.json"), []byte(origAuth), 0o600); err != nil {
			t.Fatal(err)
		}
		aliasParent := filepath.Join(base, "alias")
		if err := createTestDirectoryLink(realParent, aliasParent); err != nil {
			t.Fatal(err)
		}
		aliasedTarget := filepath.Join(aliasParent, "codex")

		if _, err := PrepareCodexInvokeHome(aliasedTarget, sourceHome, "", CodexModelsCachePeers{}); err == nil {
			t.Fatal("PrepareCodexInvokeHome accepted symlink-aliased sourceHome as target")
		}
		gotCfg, err := os.ReadFile(filepath.Join(sourceHome, "config.toml"))
		if err != nil || string(gotCfg) != origConfig {
			t.Fatalf("sourceHome/config.toml was mutated: got=%q err=%v", gotCfg, err)
		}
		gotAuth, err := os.ReadFile(filepath.Join(sourceHome, "auth.json"))
		if err != nil || string(gotAuth) != origAuth {
			t.Fatalf("sourceHome/auth.json was mutated: got=%q err=%v", gotAuth, err)
		}
	})

	// P1-8: platformFileIdentityKey must NEVER re-open fallbackPath from disk
	// when passed an unverified FileInfo, while resolveDirEntryLinkTargetWithIdentity
	// returns a handle-backed dirIdentity with valid (dev, ino) / (vol, FileIndex).
	t.Run("P1_8/handle_backed_identity_never_reopens_path", func(t *testing.T) {
		t.Parallel()

		dir := t.TempDir()
		resolved, id, err := resolveDirEntryLinkTargetWithIdentity(dir, nil)
		if err != nil {
			t.Fatalf("resolveDirEntryLinkTargetWithIdentity: %v", err)
		}
		if resolved == "" || !id.valid() || !id.useDevIno || id.info == nil {
			t.Fatalf("expected handle-backed dev/ino dirIdentity, got resolved=%q id=%+v", resolved, id)
		}
		if dev, ino, ok := platformFileIdentityKey(id.info, ""); !ok || dev != id.dev || ino != id.ino {
			t.Fatalf("platformFileIdentityKey(handle info) = (%d,%d,%v), want (%d,%d,true)", dev, ino, ok, id.dev, id.ino)
		}
		// Unverified synthetic FileInfo must NEVER re-open dir from fallbackPath.
		if _, _, ok := platformFileIdentityKey(fakeUnverifiedFileInfo{}, dir); ok {
			t.Fatal("platformFileIdentityKey unexpectedly re-opened path for unverified FileInfo")
		}
	})

	// P2-1: Case-insensitive mutual symlink cycle using mixed-case spelling
	// variants (DirA/toB -> ../dirb and DirB/toA -> ../dira) must be caught by
	// physicalDirGraph keyed by physical directory ID.
	t.Run("P2_1/case_variant_mutual_symlink_cycle_caught_by_physical_id", func(t *testing.T) {
		t.Parallel()

		user := t.TempDir()
		shared := filepath.Join(user, "custom-codex")
		target := filepath.Join(user, "context")
		writeSyntheticCodexSkill(t, filepath.Join(shared, "skills", "ok-skill"), "ok-skill", "OK")

		dirA := filepath.Join(target, "skills", "DirA")
		dirB := filepath.Join(target, "skills", "DirB")
		if err := os.MkdirAll(dirA, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(dirB, 0o700); err != nil {
			t.Fatal(err)
		}
		// Probe whether filesystem is case-insensitive.
		infoA1, err1 := os.Stat(dirA)
		infoA2, err2 := os.Stat(filepath.Join(target, "skills", "dira"))
		if err1 != nil || err2 != nil || !os.SameFile(infoA1, infoA2) {
			t.Skip("case-sensitive filesystem")
		}
		// Link using opposite-case spellings to defeat string-keyed edge maps.
		if err := createTestDirectoryLink(filepath.Join(target, "skills", "dirb"), filepath.Join(dirA, "to-b")); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(filepath.Join(target, "skills", "dira"), filepath.Join(dirB, "to-a")); err != nil {
			t.Fatal(err)
		}

		_, err := PrepareCodexHome(target, CodexHomeOptions{
			SharedHome:         shared,
			UserHome:           user,
			ProjectRootMarkers: []string{},
		}, slog.New(&captureLogHandler{}))
		if !errors.Is(err, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("PrepareCodexHome(case-variant mutual cycle) err = %v, want ErrCodexNativeVisibilityUnsafe", err)
		}
	})

	// P2-2: Non-ENOENT error response bytes must use platform syscall.Errno
	// message length without Go's host path prefix from *os.PathError.Error().
	t.Run("P2_2/non_enoent_stat_err_bytes_excludes_host_path", func(t *testing.T) {
		t.Parallel()

		longPath := "/" + strings.Repeat("segment/", 80) + "target"
		pathErr := &os.PathError{Op: "stat", Path: longPath, Err: syscall.EACCES}
		got := codexCLIStatErrBytes(pathErr)
		want := len(syscall.EACCES.Error()) + len(fmt.Sprintf(" (os error %d)", uint64(syscall.EACCES)))
		if got != want {
			t.Fatalf("codexCLIStatErrBytes(EACCES with 640-byte path) = %d, want exact errno length %d", got, want)
		}
		if got >= len(longPath) {
			t.Fatalf("codexCLIStatErrBytes leaked Go path length (%d >= %d)", got, len(longPath))
		}
	})

	// P2-3: sanitizeCodexSkillSyncError must recursively unwrap single-wrapped
	// errors containing errors.Join without collapsing sibling errors.Is branches.
	t.Run("P2_3/sanitize_codex_skill_sync_error_preserves_wrapped_join_branches", func(t *testing.T) {
		t.Parallel()

		secret := "/Users/alice/private-workspace/skills"
		wrapped := fmt.Errorf("outer %s: %w", secret, errors.Join(
			&os.PathError{Op: "open", Path: secret, Err: ErrSkillDirectoryUnreadable},
			fmt.Errorf("inner %s: %w", secret, ErrCodexConfigLimitExceeded),
		))
		got := sanitizeCodexSkillSyncError(wrapped)
		if strings.Contains(got.Error(), "alice") || strings.Contains(got.Error(), "private-workspace") {
			t.Fatalf("sanitizeCodexSkillSyncError leaked secret path: %v", got)
		}
		if !errors.Is(got, ErrSkillDirectoryUnreadable) || !errors.Is(got, ErrCodexConfigLimitExceeded) {
			t.Fatalf("sanitizeCodexSkillSyncError collapsed wrapped Join branches (unreadable=%v, limit=%v): %v",
				errors.Is(got, ErrSkillDirectoryUnreadable), errors.Is(got, ErrCodexConfigLimitExceeded), got)
		}
	})
}

type fakeUnverifiedFileInfo struct{}

func (fakeUnverifiedFileInfo) Name() string       { return "fake" }
func (fakeUnverifiedFileInfo) Size() int64        { return 0 }
func (fakeUnverifiedFileInfo) Mode() os.FileMode  { return os.ModeDir | 0o700 }
func (fakeUnverifiedFileInfo) ModTime() time.Time { return time.Time{} }
func (fakeUnverifiedFileInfo) IsDir() bool        { return true }
func (fakeUnverifiedFileInfo) Sys() any           { return nil }
