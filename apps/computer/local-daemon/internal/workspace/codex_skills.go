package workspace

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/pelletier/go-toml/v2"
)

const (
	// maxCodexSkillCatalogEntries caps how many enabled Codex Skills are
	// projected into an isolated CODEX_HOME and returned as enabled native
	// entries, aligned with the local-skills wire contract (maxItems: 256).
	maxCodexSkillCatalogEntries = 256
	// maxCodexSkillScanEntries caps the total raw directory entries inspected
	// across all Codex Skill roots and plugin cache directories so a huge or
	// adversarial tree cannot exhaust memory, CPU, or file descriptors.
	maxCodexSkillScanEntries = 4096
	maxCodexConfigBytes      = 4 * 1024 * 1024

	codexSourcePriorityUser   = 1
	codexSourcePriorityCodex  = 2
	codexSourcePriorityPlugin = 3
)

// CodexSkill is local discovery metadata. Path never crosses the wire.
type CodexSkill struct {
	Name, Description, Path, Source string
	Enabled                         bool
	// contentSHA is the SKILL.md content the Skill was discovered with.
	contentSHA string
}

type codexSkillConfigEntry struct {
	Path, Name string
	Enabled    *bool
}

type compiledCodexSkillRule struct {
	configuredPath string
	canonicalPath  string
	name           string
	enabled        bool
}

type codexSkillRoot struct {
	dir            string
	source         string
	sourcePriority int
}

type codexDiscoveredSkill struct {
	skill             CodexSkill
	sourcePriority    int
	explicitlyEnabled bool
}

type codexSkillCatalog struct {
	ProjectedEnabled    []CodexSkill
	Disabled            []CodexSkill
	TotalEnabledCount   int
	OmittedCount        int
	DuplicateCount      int
	SkippedInvalidCount int
	Truncated           bool
}

// DiscoverCodexSkills reads user-owned Skill trees, without importing their files
// or starting plugins/MCP servers. Context state is deliberately not a source.
// Hidden entries, non-skill files, invalid manifests, escaping symlinks,
// duplicate sources, and disabled Skills do not consume the 256 enabled-Skill
// budget. When more than 256 unique enabled Skills exist, the top 256 are
// returned in deterministic priority order alongside all disabled Skills.
func DiscoverCodexSkills(sharedHome, userHome string) ([]CodexSkill, error) {
	catalog, err := discoverCodexSkillCatalog(sharedHome, userHome)
	if err != nil {
		return nil, err
	}
	result := make([]CodexSkill, 0, len(catalog.ProjectedEnabled)+len(catalog.Disabled))
	result = append(result, catalog.ProjectedEnabled...)
	result = append(result, catalog.Disabled...)
	return result, nil
}

func discoverCodexSkillCatalog(sharedHome, userHome string) (codexSkillCatalog, error) {
	var config struct {
		Skills struct {
			Config []codexSkillConfigEntry
		}
		Plugins map[string]struct{ Enabled bool }
	}
	if sharedHome != "" {
		raw, err := readBoundedRegularFile(filepath.Join(sharedHome, "config.toml"), maxCodexConfigBytes, "Codex config exceeds discovery limit")
		if err != nil {
			return codexSkillCatalog{}, err
		}
		if len(raw) > 0 {
			if err := toml.Unmarshal(raw, &config); err != nil {
				return codexSkillCatalog{}, fmt.Errorf("read Codex Skill settings: %w", err)
			}
		}
	}

	rules := compileCodexSkillRules(config.Skills.Config, sharedHome, userHome)

	var roots []codexSkillRoot
	if userHome != "" {
		roots = append(roots, codexSkillRoot{
			dir:            filepath.Join(userHome, ".agents", "skills"),
			source:         "user",
			sourcePriority: codexSourcePriorityUser,
		})
	}
	if sharedHome != "" {
		roots = append(roots, codexSkillRoot{
			dir:            filepath.Join(sharedHome, "skills"),
			source:         "codex",
			sourcePriority: codexSourcePriorityCodex,
		})
	}

	scannedEntries := 0
	pluginNames := make([]string, 0, len(config.Plugins))
	for name, p := range config.Plugins {
		if p.Enabled {
			pluginNames = append(pluginNames, name)
		}
	}
	sort.Strings(pluginNames)

	var canonicalPluginsCache string
	if sharedHome != "" {
		if resolved, err := filepath.EvalSymlinks(filepath.Join(sharedHome, "plugins", "cache")); err == nil {
			canonicalPluginsCache = filepath.Clean(resolved)
		}
	}
	for _, name := range pluginNames {
		parts := strings.Split(name, "@")
		if len(parts) != 2 || !safeSkillComponent(parts[0]) || !safeSkillComponent(parts[1]) {
			continue
		}
		pluginDir := filepath.Join(sharedHome, "plugins", "cache", parts[1], parts[0])
		if canonicalPluginsCache != "" {
			resolvedPluginDir, resolveErr := filepath.EvalSymlinks(pluginDir)
			if resolveErr != nil {
				continue
			}
			if !isWithinAnyCanonicalRoot([]string{canonicalPluginsCache}, filepath.Clean(resolvedPluginDir)) {
				continue
			}
		}
		versions, exceeded, err := readBoundedDirEntries(pluginDir, maxCodexSkillScanEntries-scannedEntries)
		if err != nil {
			return codexSkillCatalog{}, err
		}
		if exceeded {
			return codexSkillCatalog{}, fmt.Errorf("Codex Skill directory scan exceeds %d entries", maxCodexSkillScanEntries)
		}
		scannedEntries += len(versions)
		// An installed cache normally contains one revision. If there are several,
		// use the newest installed revision rather than loading stale duplicates.
		sort.SliceStable(versions, func(i, j int) bool {
			a, ea := versions[i].Info()
			b, eb := versions[j].Info()
			if ea != nil || eb != nil {
				return versions[i].Name() < versions[j].Name()
			}
			if a.ModTime().Equal(b.ModTime()) {
				return versions[i].Name() < versions[j].Name()
			}
			return a.ModTime().After(b.ModTime())
		})
		for _, version := range versions {
			if strings.HasPrefix(version.Name(), ".") || !version.IsDir() || version.Type()&os.ModeSymlink != 0 {
				continue
			}
			candidateSkillsDir := filepath.Join(pluginDir, version.Name(), "skills")
			if canonicalPluginsCache != "" {
				resolvedSkillsDir, err := filepath.EvalSymlinks(candidateSkillsDir)
				if err != nil {
					break
				}
				resolvedSkillsDir = filepath.Clean(resolvedSkillsDir)
				if !isWithinAnyCanonicalRoot([]string{canonicalPluginsCache}, resolvedSkillsDir) {
					break
				}
			}
			roots = append(roots, codexSkillRoot{
				dir:            candidateSkillsDir,
				source:         parts[0],
				sourcePriority: codexSourcePriorityPlugin,
			})
			break
		}
	}

	allowedCanonicalRoots := make([]string, 0, len(roots))
	seenAllowedRoot := make(map[string]bool, len(roots))
	for _, root := range roots {
		resolved, err := filepath.EvalSymlinks(root.dir)
		if err != nil {
			continue
		}
		resolved = filepath.Clean(resolved)
		info, err := os.Stat(resolved)
		if err != nil || !info.IsDir() {
			continue
		}
		if !seenAllowedRoot[resolved] {
			seenAllowedRoot[resolved] = true
			allowedCanonicalRoots = append(allowedCanonicalRoots, resolved)
		}
	}

	var (
		enabledEntries      []codexDiscoveredSkill
		disabledEntries     []CodexSkill
		duplicateCount      int
		skippedInvalidCount int
	)
	seenCanonical := make(map[string]bool)
	type enabledCopyKey struct {
		name       string
		contentSHA string
	}
	seenEnabledCopy := make(map[enabledCopyKey]int)

	// Hidden directories are skipped, .system included: Codex unpacks its
	// bundled Skills there, and they describe Codex itself (image generation,
	// OpenAI docs, Skill authoring) rather than the Agent.
	for _, root := range roots {
		entries, exceeded, err := readBoundedDirEntries(root.dir, maxCodexSkillScanEntries-scannedEntries)
		if err != nil {
			return codexSkillCatalog{}, err
		}
		if exceeded {
			return codexSkillCatalog{}, fmt.Errorf("Codex Skill directory scan exceeds %d entries", maxCodexSkillScanEntries)
		}
		scannedEntries += len(entries)
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), ".") {
				continue
			}
			entryType := entry.Type()
			if entryType.IsRegular() || entryType&os.ModeIrregular != 0 {
				skippedInvalidCount++
				continue
			}
			if !entry.IsDir() && entryType&os.ModeSymlink == 0 && entryType != 0 {
				skippedInvalidCount++
				continue
			}
			entryPath := filepath.Join(root.dir, entry.Name())
			entryInfo, lstatErr := os.Lstat(entryPath)
			if lstatErr != nil || entryInfo.Mode()&os.ModeIrregular != 0 || entryInfo.Mode().IsRegular() {
				skippedInvalidCount++
				continue
			}
			canonicalDir, err := filepath.EvalSymlinks(entryPath)
			if err != nil {
				skippedInvalidCount++
				continue
			}
			canonicalDir = filepath.Clean(canonicalDir)
			if !isWithinAnyCanonicalRoot(allowedCanonicalRoots, canonicalDir) {
				skippedInvalidCount++
				continue
			}
			dirInfo, err := os.Stat(canonicalDir)
			if err != nil || !dirInfo.IsDir() {
				skippedInvalidCount++
				continue
			}
			canonicalManifest := filepath.Join(canonicalDir, "SKILL.md")
			if seenCanonical[canonicalManifest] {
				duplicateCount++
				continue
			}
			raw, ok := readConfinedSkillManifest(canonicalDir)
			if !ok {
				skippedInvalidCount++
				continue
			}
			meta, ok := parseSkillFrontmatter(raw)
			if !ok {
				skippedInvalidCount++
				continue
			}
			seenCanonical[canonicalManifest] = true
			enabled, explicitlyEnabled := resolveCodexSkillEnabled(rules, canonicalManifest, canonicalDir, meta.Name, root.source)
			content := sha256.Sum256(raw)
			contentHex := hex.EncodeToString(content[:])
			skill := CodexSkill{
				Name:        meta.Name,
				Description: meta.Description,
				Path:        canonicalManifest,
				Source:      root.source,
				Enabled:     enabled,
				contentSHA:  contentHex,
			}
			if !enabled {
				disabledEntries = append(disabledEntries, skill)
				continue
			}
			copyKey := enabledCopyKey{name: skill.Name, contentSHA: contentHex}
			if existingIdx, exists := seenEnabledCopy[copyKey]; exists {
				if explicitlyEnabled {
					enabledEntries[existingIdx].explicitlyEnabled = true
				}
				duplicateCount++
				continue
			}
			seenEnabledCopy[copyKey] = len(enabledEntries)
			enabledEntries = append(enabledEntries, codexDiscoveredSkill{
				skill:             skill,
				sourcePriority:    root.sourcePriority,
				explicitlyEnabled: explicitlyEnabled,
			})
		}
	}

	slices.SortFunc(disabledEntries, func(a, b CodexSkill) int {
		if c := strings.Compare(a.Path, b.Path); c != 0 {
			return c
		}
		if c := strings.Compare(a.Name, b.Name); c != 0 {
			return c
		}
		return strings.Compare(a.Source, b.Source)
	})
	slices.SortFunc(enabledEntries, func(a, b codexDiscoveredSkill) int {
		if a.explicitlyEnabled != b.explicitlyEnabled {
			if a.explicitlyEnabled {
				return -1
			}
			return 1
		}
		if a.sourcePriority != b.sourcePriority {
			if a.sourcePriority < b.sourcePriority {
				return -1
			}
			return 1
		}
		if c := strings.Compare(a.skill.Name, b.skill.Name); c != 0 {
			return c
		}
		if c := strings.Compare(a.skill.Source, b.skill.Source); c != 0 {
			return c
		}
		return strings.Compare(a.skill.Path, b.skill.Path)
	})

	totalEnabled := len(enabledEntries)
	truncated := totalEnabled > maxCodexSkillCatalogEntries
	selectedCount := min(totalEnabled, maxCodexSkillCatalogEntries)
	projectedEnabled := make([]CodexSkill, selectedCount)
	for i := range selectedCount {
		projectedEnabled[i] = enabledEntries[i].skill
	}

	return codexSkillCatalog{
		ProjectedEnabled:    projectedEnabled,
		Disabled:            disabledEntries,
		TotalEnabledCount:   totalEnabled,
		OmittedCount:        totalEnabled - selectedCount,
		DuplicateCount:      duplicateCount,
		SkippedInvalidCount: skippedInvalidCount,
		Truncated:           truncated,
	}, nil
}

func compileCodexSkillRules(entries []codexSkillConfigEntry, sharedHome, userHome string) []compiledCodexSkillRule {
	if len(entries) == 0 {
		return nil
	}
	homeDir := userHome
	if homeDir == "" && sharedHome != "" {
		homeDir = filepath.Dir(sharedHome)
	}
	rules := make([]compiledCodexSkillRule, 0, len(entries))
	for _, entry := range entries {
		if entry.Enabled == nil {
			continue
		}
		var configured, canonical string
		rawPath := strings.TrimSpace(entry.Path)
		if rawPath != "" {
			switch {
			case strings.HasPrefix(rawPath, "~/") || strings.HasPrefix(rawPath, `~\`):
				if homeDir != "" {
					configured = filepath.Join(homeDir, rawPath[2:])
				} else {
					configured = rawPath
				}
			case filepath.IsAbs(rawPath):
				configured = rawPath
			default:
				configured = filepath.Join(sharedHome, rawPath)
			}
			configured = filepath.Clean(configured)
			if resolved, err := filepath.EvalSymlinks(configured); err == nil {
				canonical = filepath.Clean(resolved)
			}
		}
		rules = append(rules, compiledCodexSkillRule{
			configuredPath: configured,
			canonicalPath:  canonical,
			name:           strings.TrimSpace(entry.Name),
			enabled:        *entry.Enabled,
		})
	}
	return rules
}

func resolveCodexSkillEnabled(rules []compiledCodexSkillRule, canonicalManifest, canonicalDir, name, source string) (enabled, explicitlyEnabled bool) {
	enabled = true
	for _, rule := range rules {
		matched := false
		if rule.canonicalPath != "" && (rule.canonicalPath == canonicalManifest || rule.canonicalPath == canonicalDir) {
			matched = true
		} else if rule.configuredPath != "" && (rule.configuredPath == canonicalManifest || rule.configuredPath == canonicalDir) {
			matched = true
		} else if rule.name != "" && (rule.name == name || rule.name == source+":"+name) {
			matched = true
		}
		if matched {
			enabled = rule.enabled
			explicitlyEnabled = rule.enabled
		}
	}
	return enabled, explicitlyEnabled
}

func readBoundedRegularFile(path string, maxBytes int64, limitErr string) ([]byte, error) {
	file, err := os.OpenFile(path, antigravitySeedReadFlags, 0)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("Codex config must be a regular file")
	}
	if info.Size() > maxBytes {
		return nil, errors.New(limitErr)
	}
	raw, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > maxBytes {
		return nil, errors.New(limitErr)
	}
	return raw, nil
}

// readBoundedDirEntries reads at most maxEntries directory entries from dir
// using a confined os.Root handle and returns them sorted by name.
// The bool result reports whether dir exceeded maxEntries.
func readBoundedDirEntries(dir string, maxEntries int) ([]os.DirEntry, bool, error) {
	dirRoot, err := os.OpenRoot(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	defer dirRoot.Close()
	f, err := dirRoot.Open(".")
	if err != nil {
		return nil, false, err
	}
	defer f.Close()
	if maxEntries < 0 {
		return nil, true, nil
	}
	var entries []os.DirEntry
	for len(entries) <= maxEntries {
		chunk, readErr := f.ReadDir(maxEntries + 1 - len(entries))
		entries = append(entries, chunk...)
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return nil, false, readErr
		}
		if len(chunk) == 0 {
			break
		}
	}
	if len(entries) > maxEntries {
		return nil, true, nil
	}
	slices.SortFunc(entries, func(a, b os.DirEntry) int {
		return strings.Compare(a.Name(), b.Name())
	})
	return entries, false, nil
}

func readAllRootDirEntries(dirRoot *os.Root) ([]os.DirEntry, error) {
	f, err := dirRoot.Open(".")
	if err != nil {
		return nil, err
	}
	defer f.Close()
	entries, err := f.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	slices.SortFunc(entries, func(a, b os.DirEntry) int {
		return strings.Compare(a.Name(), b.Name())
	})
	return entries, nil
}

func safeSkillComponent(value string) bool {
	return value != "" && value != "." && value != ".." && !strings.ContainsAny(value, "/\\")
}

// cleanupProjectedCodexSkills removes all daemon-owned linger-local-* entries
// under <root>/skills while leaving Codex-owned entries (such as .system) intact.
func cleanupProjectedCodexSkills(root *os.Root) error {
	skillsRoot, err := root.OpenRoot("skills")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer skillsRoot.Close()
	entries, err := readAllRootDirEntries(skillsRoot)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, "linger-local-") {
			continue
		}
		if _, linkErr := skillsRoot.Readlink(name); linkErr == nil {
			if err := skillsRoot.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			continue
		}
		if err := skillsRoot.RemoveAll(name); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("remove stale inherited Skill entry %s: %w", name, err)
		}
	}
	return nil
}

// syncCodexSkills projects only Skill directories; sessions, plugin
// executors, hooks and credentials remain outside this projection. It returns
// the digest of what it projected: each link and its source, each linked
// Skill's content, and the disable rules. Entries outside the Daemon's
// linger-local-* namespace, such as Skills Codex installs itself, are not
// projected and do not count. On any error, daemon-owned linger-local-* links
// are cleared so stale projections never survive a failed sync.
func syncCodexSkills(root *os.Root, target, sharedHome, userHome string, projectedConfig []byte, logger *slog.Logger) (digest string, retErr error) {
	defer func() {
		if retErr != nil {
			if cleanErr := cleanupProjectedCodexSkills(root); cleanErr != nil && logger != nil {
				logger.Warn("Codex Skill stale projection cleanup failed", "error", cleanErr)
			}
		}
	}()

	catalog, err := discoverCodexSkillCatalog(sharedHome, userHome)
	if err != nil {
		return "", err
	}
	skillsRoot, err := root.OpenRoot("skills")
	if err != nil {
		return "", err
	}
	defer skillsRoot.Close()

	expected := make(map[string]string, len(catalog.ProjectedEnabled))
	for _, skill := range catalog.ProjectedEnabled {
		sum := sha256.Sum256([]byte(skill.Path))
		expected["linger-local-"+hex.EncodeToString(sum[:12])] = filepath.Dir(skill.Path)
	}
	entries, err := readAllRootDirEntries(skillsRoot)
	if err != nil {
		return "", err
	}
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, "linger-local-") {
			continue
		}
		linked, err := skillsRoot.Readlink(name)
		if err != nil {
			// The linger-local-* namespace is daemon-owned; anything that is no
			// longer a link there is stale state to replace, not a Run failure.
			if err := skillsRoot.RemoveAll(name); err != nil {
				return "", fmt.Errorf("replace stale inherited Skill entry %s: %w", name, err)
			}
			continue
		}
		if expected[name] != linked {
			if err := skillsRoot.Remove(name); err != nil {
				return "", err
			}
		}
	}
	names := make([]string, 0, len(expected))
	for name := range expected {
		names = append(names, name)
	}
	sort.Strings(names)
	skillsDirPath := filepath.Join(target, "skills")
	for _, name := range names {
		if err := ensureSymlink(expected[name], filepath.Join(skillsDirPath, name)); err != nil {
			return "", err
		}
	}
	// Preserve disable rules for native discovery through the real HOME too.
	var disabled strings.Builder
	for _, skill := range catalog.Disabled {
		fmt.Fprintf(&disabled, "\n[[skills.config]]\npath = %q\nenabled = false\n", skill.Path)
	}
	if disabled.Len() > 0 {
		combined := make([]byte, 0, len(projectedConfig)+disabled.Len())
		combined = append(combined, projectedConfig...)
		combined = append(combined, disabled.String()...)
		if err := replaceProjectionFile(root, "config.toml", combined); err != nil {
			return "", err
		}
	}
	if catalog.Truncated && logger != nil {
		logger.Warn(
			"Codex Skill projection truncated to catalog limit",
			"limit", maxCodexSkillCatalogEntries,
			"projected_count", len(catalog.ProjectedEnabled),
			"total_enabled_count", catalog.TotalEnabledCount,
			"omitted_count", catalog.OmittedCount,
			"disabled_count", len(catalog.Disabled),
			"duplicate_count", catalog.DuplicateCount,
			"skipped_invalid_count", catalog.SkippedInvalidCount,
			"impact", "top 256 enabled skills remain projected in deterministic priority order; omitted enabled skills are not projected into CODEX_HOME; disable rules and workspace skills remain enforced",
			"remediation", "disable unused skills via [[skills.config]] (enabled = false) or reduce enabled skills across ~/.agents/skills, ~/.codex/skills, and enabled plugins to at most 256; projection recovers automatically on the next run",
		)
	}
	return codexSkillDigest(catalog.ProjectedEnabled, expected, disabled.String()), nil
}

// codexSkillDigest identifies a Skill projection in a stable order.
func codexSkillDigest(skills []CodexSkill, links map[string]string, disabled string) string {
	var records []string
	for name, source := range links {
		records = append(records, "link\x00"+name+"\x00"+source)
	}
	for _, skill := range skills {
		if skill.Enabled {
			records = append(records, "skill\x00"+skill.Path+"\x00"+skill.contentSHA)
		}
	}
	sort.Strings(records)
	sum := sha256.New()
	for _, record := range records {
		_, _ = fmt.Fprintf(sum, "%d:%s\n", len(record), record)
	}
	_, _ = fmt.Fprintf(sum, "disabled %d:%s\n", len(disabled), disabled)
	return hex.EncodeToString(sum.Sum(nil))
}
