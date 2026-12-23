package workspace

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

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
	var result []ClaudeSkill
	seen := map[string]bool{}
	scannedEntries := 0
	scan := func(root, source, rootLabel string) error {
		resolvedRoot, resolveErr := resolveRealDirPath(root)
		if errors.Is(resolveErr, os.ErrNotExist) {
			return nil
		}
		if resolveErr != nil {
			if isPermissionError(resolveErr) {
				return ErrSkillDirectoryUnreadable
			}
			return stripPathError(resolveErr)
		}
		resolvedRoot = filepath.Clean(resolvedRoot)
		entries, exceeded, err := readBoundedDirEntries(resolvedRoot, MaxCodexSkillScanEntries-scannedEntries)
		if err != nil {
			return err
		}
		if exceeded {
			return fmt.Errorf("%w (%d entries in %s)", ErrSkillScanLimitExceeded, MaxCodexSkillScanEntries, rootLabel)
		}
		scannedEntries += len(entries)
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), ".") {
				continue
			}
			entryType := entry.Type()
			if !isCandidateDirEntryType(entryType) {
				continue
			}
			entryPath := filepath.Join(resolvedRoot, entry.Name())
			entryInfo, lstatErr := os.Lstat(entryPath)
			if errors.Is(lstatErr, os.ErrNotExist) {
				continue
			}
			if lstatErr != nil {
				if isPermissionError(lstatErr) {
					return ErrSkillDirectoryUnreadable
				}
				return stripPathError(lstatErr)
			}
			if entryInfo.Mode().IsRegular() || (entryInfo.Mode()&os.ModeIrregular != 0 && !isLinkFileInfo(entryInfo)) {
				continue
			}
			canonicalDir, err := resolveDirEntryLinkTarget(entryPath, entryInfo)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				return stripPathError(err)
			}
			canonicalDir = filepath.Clean(canonicalDir)
			dirInfo, err := os.Stat(canonicalDir)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				return stripPathError(err)
			}
			if !dirInfo.IsDir() {
				continue
			}
			path := filepath.Join(canonicalDir, "SKILL.md")
			info, err := os.Stat(path)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				return stripPathError(err)
			}
			if !info.Mode().IsRegular() || info.Size() > 64*1024 {
				continue
			}
			canonical, err := resolveRealFilePath(path)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				return stripPathError(err)
			}
			canonical = filepath.Clean(canonical)
			raw, regularAndBounded, err := readRegularFileNonBlocking(canonical, 64*1024)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				return stripPathError(err)
			}
			if !regularAndBounded {
				continue
			}
			meta, ok := parseSkillFrontmatter(raw)
			if !ok {
				continue
			}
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
	if err := scan(filepath.Join(configHome, "skills"), "user", "~/.claude/skills"); err != nil {
		return nil, err
	}
	for _, plugin := range installedClaudePlugins(configHome) {
		if err := scan(filepath.Join(plugin.installPath, "skills"), plugin.name, "Claude plugin skills"); err != nil {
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
	raw, ok, err := readRegularFileNonBlocking(filepath.Join(configHome, "plugins", "installed_plugins.json"), 4*1024*1024)
	if err != nil || !ok {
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
	if err := os.MkdirAll(configRoot, 0o700); err != nil {
		return nil, stripPathError(err)
	}
	cfgDir, err := openPinnedDirNoFollow(configRoot)
	if err != nil {
		return nil, stripPathError(err)
	}
	defer cfgDir.Close()
	// Open or create <configRoot>/skills strictly as a real non-symlink
	// directory without blocking on FIFOs so a symlinked .claude/skills can
	// never have its target recursively removed (P1-6, P1-7).
	skillsDir, err := cfgDir.ensureChildDirNoFollow("skills", 0o700)
	if err != nil {
		return nil, stripPathError(err)
	}
	defer skillsDir.Close()

	skills, err := DiscoverClaudeSkills(configHome)
	if err != nil {
		// Inheritance is additive. An unreadable host tree leaves the Context's
		// own authorized Skills intact rather than failing the Operation.
		skills = nil
	}
	platform := map[string]bool{}
	if platformSkillRoot != "" {
		resolvedPlatformRoot, resolveErr := resolveRealDirPath(platformSkillRoot)
		if resolveErr == nil {
			entries, exceeded, err := readBoundedDirEntries(filepath.Clean(resolvedPlatformRoot), MaxCodexSkillScanEntries)
			if exceeded {
				return nil, fmt.Errorf("%w (%d entries in platform skills)", ErrSkillScanLimitExceeded, MaxCodexSkillScanEntries)
			}
			if err == nil {
				for _, entry := range entries {
					platform[entry.Name()] = true
				}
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
	alreadyLinked := make(map[string]bool, len(expected))
	if err := skillsDir.forEachEntryBatched(skillDirReadBatchSize, func(entry os.DirEntry) error {
		name := entry.Name()
		info, lstatErr := skillsDir.lstatChild(name)
		if errors.Is(lstatErr, os.ErrNotExist) {
			return nil
		}
		if lstatErr != nil {
			return stripPathError(lstatErr)
		}
		if !isLinkFileInfo(info) {
			// This directory is daemon-owned and verified non-symlink. Remove
			// stale non-link state strictly relative to skillsDir without
			// following symlinks (P1-7).
			return stripPathError(skillsDir.removeChildTree(name))
		}
		linked, linkErr := skillsDir.readlinkChild(name)
		if linkErr != nil {
			// On Windows an NTFS directory junction may fail Readlink; treat
			// unreadable links as stale and replace strictly via removeChild.
			if removeErr := skillsDir.removeChild(name); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
				return stripPathError(removeErr)
			}
			return nil
		}
		if target, ok := expected[name]; ok && linked == target {
			alreadyLinked[name] = true
			return nil
		}
		if removeErr := skillsDir.removeChild(name); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
			return stripPathError(removeErr)
		}
		return nil
	}); err != nil {
		return nil, stripPathError(err)
	}
	names := make([]string, 0, len(expected))
	for name, source := range expected {
		if !alreadyLinked[name] {
			if err := createExclusiveDirectoryLinkInDir(skillsDir, name, source); err != nil {
				return nil, stripPathError(err)
			}
		}
		names = append(names, name)
	}
	sort.Strings(names)
	return names, nil
}
