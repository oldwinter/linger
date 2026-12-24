package workspace

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

// ClaudeSkill is local discovery metadata. Path never crosses the wire.
type ClaudeSkill struct {
	Name, Description, Path, Source string
	Enabled                         bool
}

// DiscoverClaudeSkills reads the Computer user's own Claude Skill trees without
// importing their files. Two sources qualify, and only two:
//
//   - personal Skills the user wrote or installed under `<configHome>/skills`;
//   - Skills carried by a plugin the user actually installed, as recorded in
//     `plugins/installed_plugins.json`.
//
// `<configHome>/skills/synced` and `plugins/marketplaces` are deliberately not
// sources. The first holds claude.ai account-synced Skills, which the Runtime
// disables through syncClaudeAiSkills/syncClaudeAiPlugins; inheriting them by
// another route would quietly reverse that decision. The second is a
// marketplace checkout, so a Skill living there has been fetched, not
// installed.
func DiscoverClaudeSkills(configHome string) ([]ClaudeSkill, error) {
	if strings.TrimSpace(configHome) == "" {
		return nil, nil
	}
	cleanConfigHome := filepath.Clean(configHome)
	plugins := installedClaudePlugins(cleanConfigHome)
	var excludedRoots []string
	for _, dir := range []string{filepath.Join(cleanConfigHome, "skills", "synced"), filepath.Join(cleanConfigHome, "plugins", "marketplaces")} {
		if resolved, err := resolveDirectoryLinkPath(dir); err == nil {
			excludedRoots = append(excludedRoots, resolved)
		} else if isPermissionError(err) {
			return nil, ErrSkillDirectoryUnreadable
		}
	}
	isExcluded := func(canonical string) bool {
		return slices.ContainsFunc(excludedRoots, func(ex string) bool { return isWithinOrEqualCanonicalRoot(ex, canonical) })
	}
	// Allowed roots: ~/.claude/skills, installed plugin caches, and explicit
	// user-owned shared skill libraries (~/.agents/skills and Magpie's
	// ~/.config/magpie/library/skills). Arbitrary external dirs, skills/synced,
	// and plugins/marketplaces are rejected.
	allowedCandidates := []string{filepath.Join(cleanConfigHome, "skills")}
	if userHome := filepath.Dir(cleanConfigHome); userHome != "" && userHome != cleanConfigHome {
		allowedCandidates = append(allowedCandidates,
			filepath.Join(userHome, ".agents", "skills"),
			filepath.Join(userHome, ".config", "magpie", "library", "skills"),
		)
	}
	for _, plugin := range plugins {
		allowedCandidates = append(allowedCandidates, filepath.Join(plugin.installPath, "skills"))
	}
	allowedCanonicalRoots := make([]string, 0, len(allowedCandidates))
	for _, dir := range allowedCandidates {
		if resolved, err := resolveDirectoryLinkPath(dir); err == nil {
			if !isExcluded(resolved) {
				allowedCanonicalRoots = append(allowedCanonicalRoots, resolved)
			}
		} else if isPermissionError(err) {
			return nil, ErrSkillDirectoryUnreadable
		}
	}
	var result []ClaudeSkill
	seen := map[string]bool{}
	scannedEntries := 0
	// Boundary note vs Codex: unlike codex_skills.go (which fails closed on
	// individual ELOOP/manifest errors because Codex CLI scans native roots
	// directly), Claude discovery only returns verified skills to project and
	// SyncClaudeSkills drops all inherited skills on discovery error. Individual
	// bad links, ELOOP, invalid reparse points, and symlinked/self-loop SKILL.md
	// manifests are therefore rejected per entry to preserve valid sibling
	// skills, while root EACCES, scan limits, and symlinked .claude/skills fail
	// closed.
	scan := func(root, source, scopeLabel string) error {
		if resolvedRoot, err := resolveDirectoryLinkPath(root); err == nil && isExcluded(resolvedRoot) {
			return nil
		}
		entries, exceeded, err := readBoundedDirEntries(root, MaxCodexSkillScanEntries-scannedEntries)
		if err != nil {
			return err
		}
		if exceeded {
			return skillScanLimitError(scopeLabel)
		}
		scannedEntries += len(entries)
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), ".") || entry.Type().IsRegular() || (source == "user" && entry.Name() == "synced") {
				continue
			}
			entryPath := filepath.Join(root, entry.Name())
			entryInfo, err := os.Lstat(entryPath)
			if isPermissionError(err) {
				return ErrSkillDirectoryUnreadable
			}
			isLink := err == nil && isDirectoryLinkMode(entryInfo.Mode())
			if err != nil || entryInfo.Mode().IsRegular() || (!entryInfo.IsDir() && !isLink) {
				continue
			}
			canonicalDir, err := resolveDirectoryLinkPath(entryPath)
			var dirInfo os.FileInfo
			if err == nil {
				dirInfo, err = os.Stat(canonicalDir)
			}
			if isPermissionError(err) {
				return ErrSkillDirectoryUnreadable
			}
			if err != nil || !dirInfo.IsDir() || isExcluded(canonicalDir) || !isWithinAnyCanonicalRoot(allowedCanonicalRoots, canonicalDir) {
				continue
			}
			raw, ok, permErr := readConfinedSkillManifestChecked(canonicalDir)
			if permErr != nil {
				return ErrSkillDirectoryUnreadable
			}
			if !ok {
				continue
			}
			meta, ok := parseSkillFrontmatter(raw)
			if !ok {
				continue
			}
			canonical := filepath.Join(canonicalDir, "SKILL.md")
			if seen[canonical] {
				continue
			}
			if len(result) >= 256 {
				return errors.New("Claude Skill catalog exceeds 256 entries")
			}
			seen[canonical] = true
			result = append(result, ClaudeSkill{
				Name: meta.Name, Description: meta.Description,
				Path: canonical, Source: source, Enabled: true,
			})
		}
		return nil
	}
	if err := scan(filepath.Join(cleanConfigHome, "skills"), "user", "~/.claude/skills"); err != nil {
		return nil, err
	}
	for _, plugin := range plugins {
		if err := scan(filepath.Join(plugin.installPath, "skills"), plugin.name, "claude plugin skills"); err != nil {
			return nil, err
		}
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	return result, nil
}

type installedClaudePlugin struct {
	name        string
	installPath string
}

// installedClaudePlugins reads the installed-plugin record. A missing,
// unreadable or malformed record means no plugin Skills are inherited; it never
// fails discovery, because personal Skills are still perfectly inheritable.
func installedClaudePlugins(configHome string) []installedClaudePlugin {
	raw, err := readBoundedRegularFile(filepath.Join(configHome, "plugins", "installed_plugins.json"), 4*1024*1024, ErrCodexConfigLimitExceeded)
	if err != nil || len(raw) == 0 {
		return nil
	}
	var record struct {
		Plugins map[string][]struct {
			InstallPath string `json:"installPath"`
		} `json:"plugins"`
	}
	if json.Unmarshal(raw, &record) != nil {
		return nil
	}
	keys := make([]string, 0, len(record.Plugins))
	for key := range record.Plugins {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	var plugins []installedClaudePlugin
	for _, key := range keys {
		name := key
		if at := strings.Index(key, "@"); at > 0 {
			name = key[:at]
		}
		if !safeSkillComponent(name) {
			continue
		}
		for _, installation := range record.Plugins[key] {
			if installation.InstallPath == "" || !filepath.IsAbs(installation.InstallPath) {
				continue
			}
			plugins = append(plugins, installedClaudePlugin{name: name, installPath: installation.InstallPath})
		}
	}
	return plugins
}

type skillFrontmatter struct {
	Name, Description string
}

// extractSkillFrontmatterBlock extracts YAML frontmatter delimited by
// standalone "---" lines (supporting LF and CRLF line endings while ignoring
// surrounding whitespace on delimiter lines). Inline "---" inside field values
// (e.g. `description: "Split text at --- markers"`) and non-delimiter lines
// like "---end" are never treated as closing fences.
func extractSkillFrontmatterBlock(raw []byte, allowLeadingBlankLines bool) (string, bool) {
	lines := strings.Split(string(raw), "\n")
	start := 0
	if allowLeadingBlankLines {
		for start < len(lines) && strings.TrimSpace(strings.TrimSuffix(lines[start], "\r")) == "" {
			start++
		}
	}
	if len(lines)-start < 3 {
		return "", false
	}
	if strings.TrimSpace(strings.TrimSuffix(lines[start], "\r")) != "---" {
		return "", false
	}
	var fmLines []string
	foundClose := false
	for _, rawLine := range lines[start+1:] {
		line := strings.TrimSuffix(rawLine, "\r")
		if strings.TrimSpace(line) == "---" {
			foundClose = true
			break
		}
		fmLines = append(fmLines, line)
	}
	if !foundClose || len(fmLines) == 0 {
		return "", false
	}
	return strings.Join(fmLines, "\n"), true
}

func collapseSkillWhitespace(value string) string {
	return strings.Join(strings.Fields(value), " ")
}

func parseSkillFrontmatter(raw []byte) (skillFrontmatter, bool) {
	block, ok := extractSkillFrontmatterBlock(raw, true)
	if !ok {
		return skillFrontmatter{}, false
	}
	var meta skillFrontmatter
	if yaml.Unmarshal([]byte(block), &meta) != nil {
		return skillFrontmatter{}, false
	}
	meta.Name = strings.TrimSpace(meta.Name)
	meta.Description = strings.TrimSpace(meta.Description)
	if meta.Name == "" || meta.Description == "" || len([]rune(meta.Name)) > 64 {
		return skillFrontmatter{}, false
	}
	if description := []rune(meta.Description); len(description) > 1024 {
		meta.Description = string(description[:1024])
	}
	return meta, true
}

// parseSkillFrontmatterName extracts a trimmed frontmatter name from a bounded
// prefix even when the manifest is oversized or missing a valid description.
func parseSkillFrontmatterName(raw []byte) string {
	block, ok := extractSkillFrontmatterBlock(raw, false)
	if !ok || !utf8.ValidString(block) {
		return ""
	}
	var meta struct {
		Name string
	}
	if yaml.Unmarshal([]byte(block), &meta) != nil {
		return ""
	}
	return collapseSkillWhitespace(meta.Name)
}

// SyncClaudeSkills links inherited Skills into the isolated Claude
// configuration directory, which the Runtime loads as its `user` setting
// source. Claude Code identifies a Skill by its directory name, not by the
// `name` in its frontmatter, so the link name is the invocable name and must be
// the real one — the opaque `linger-local-<hash>` naming the Codex projection
// uses would make every inherited Skill uncallable.
//
// The Skill's own bytes stay on the Computer. Only a link is created, so a
// Skill that ships a large binary costs nothing per Operation.
//
// platformSkillRoot names the Context's authorized Skill Snapshot. Those
// Skills already reach the Runtime through the project setting source, and a
// host Skill that shares a name with one is skipped rather than renamed: two
// entries answering to one name would let the model reach the wrong one.
// Returned names are exactly the Skills that were linked.
func SyncClaudeSkills(configRoot, configHome, platformSkillRoot string) ([]string, error) {
	root := filepath.Join(configRoot, "skills")
	if info, err := os.Lstat(root); err == nil {
		if isDirectoryLinkMode(info.Mode()) || !info.IsDir() {
			return nil, errors.New("Claude skills directory must be a real directory")
		}
	} else if !errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err) {
		return nil, stripPathError(err)
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, stripPathError(err)
	}
	skills, err := DiscoverClaudeSkills(configHome)
	if err != nil {
		// Inheritance is additive. An unreadable host tree leaves the Context's
		// own authorized Skills intact rather than failing the Operation.
		skills = nil
	}
	platform := map[string]bool{}
	if platformSkillRoot != "" {
		entries, exceeded, err := readBoundedDirEntries(platformSkillRoot, MaxCodexSkillScanEntries)
		if exceeded {
			return nil, skillScanLimitError("platform skills")
		}
		if err == nil {
			for _, entry := range entries {
				platform[entry.Name()] = true
			}
		}
	}
	expected := map[string]string{}
	for _, skill := range skills {
		if !skill.Enabled || !safeSkillComponent(skill.Name) || platform[skill.Name] {
			continue
		}
		expected[skill.Name] = filepath.Dir(skill.Path)
	}
	skillsRoot, err := openExistingProjectionRoot(root)
	if err != nil {
		return nil, stripPathError(err)
	}
	defer skillsRoot.Close()
	if err := forEachRootDirEntryBatched(skillsRoot, skillDirReadBatchSize, func(entry os.DirEntry) error {
		name := entry.Name()
		linked, linkErr := skillsRoot.Readlink(name)
		if linkErr != nil {
			if info, lstatErr := skillsRoot.Lstat(name); lstatErr == nil && isDirectoryLinkMode(info.Mode()) {
				if removeErr := skillsRoot.Remove(name); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
					return stripPathError(removeErr)
				}
				return nil
			}
			// This directory is daemon-owned. Anything in it that is no longer a
			// link is stale state to replace, not an Operation failure.
			return stripPathError(os.RemoveAll(filepath.Join(root, name)))
		}
		if expected[name] != linked {
			if removeErr := skillsRoot.Remove(name); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
				return stripPathError(removeErr)
			}
		}
		return nil
	}); err != nil {
		return nil, stripPathError(err)
	}
	names := make([]string, 0, len(expected))
	for name, source := range expected {
		if err := ensureSymlink(source, filepath.Join(root, name)); err != nil {
			return nil, stripPathError(err)
		}
		names = append(names, name)
	}
	sort.Strings(names)
	return names, nil
}
