package workspace

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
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

type claudeDirRoot struct {
	path string
	fold string
	info os.FileInfo
}

func matchesClaudeRoot(roots []claudeDirRoot, targetPath string, targetInfo os.FileInfo, strictChild, matchFold bool) bool {
	cleanTarget := filepath.Clean(targetPath)
	targetFold := ""
	if matchFold {
		targetFold = foldSkillPathKey(cleanTarget)
	}
	for _, r := range roots {
		if r.path != "" && isWithinOrEqualCanonicalRoot(r.path, cleanTarget) && (!strictChild || cleanTarget != r.path) {
			return true
		}
		if matchFold && r.fold != "" && isWithinOrEqualCanonicalRoot(r.fold, targetFold) && (!strictChild || targetFold != r.fold) {
			return true
		}
	}
	// Walk physical ancestors with os.SameFile so case-insensitive APFS/NTFS
	// spelling variants (e.g. SYNCED/, MARKETPLACES/) or NFC/NFD aliases
	// match by physical directory identity.
	cur := cleanTarget
	if strictChild {
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}
	for {
		var curInfo os.FileInfo
		if cur == cleanTarget && targetInfo != nil {
			curInfo = targetInfo
		} else if info, err := statSkillPath(cur); err == nil {
			curInfo = info
		}
		if curInfo != nil {
			for _, r := range roots {
				if r.info != nil && os.SameFile(curInfo, r.info) {
					return true
				}
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return false
}

// DiscoverClaudeSkills reads the Computer user's own Claude Skill trees without
// importing their files. The sources are:
//
//   - active Linger plugin Skills under the Computer user home;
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
func DiscoverClaudeSkills(configHome string, pluginRoots ...string) ([]ClaudeSkill, error) {
	pluginRoot := ""
	if len(pluginRoots) > 0 {
		pluginRoot = pluginRoots[0]
	}
	if strings.TrimSpace(configHome) == "" {
		return nil, nil
	}
	cleanConfigHome := filepath.Clean(configHome)
	userSkillsRoot := filepath.Join(cleanConfigHome, "skills")
	plugins := installedClaudePlugins(cleanConfigHome)
	resolvedConfigHome, cfgResolveErr := resolveDirectoryLinkPath(cleanConfigHome)
	if isPermissionError(cfgResolveErr) {
		return nil, ErrSkillDirectoryUnreadable
	}
	if cfgResolveErr != nil {
		resolvedConfigHome = cleanConfigHome
	}
	var excludedRoots []claudeDirRoot
	for _, rel := range [][]string{{"skills", "synced"}, {"plugins", "marketplaces"}} {
		logical := filepath.Join(append([]string{resolvedConfigHome}, rel...)...)
		excludedRoots = append(excludedRoots, claudeDirRoot{path: logical, fold: foldSkillPathKey(logical)})
		raw := filepath.Join(append([]string{cleanConfigHome}, rel...)...)
		if resolved, err := resolveDirectoryLinkPath(raw); err == nil {
			if info, statErr := statSkillPath(resolved); statErr == nil && info.IsDir() {
				excludedRoots = append(excludedRoots, claudeDirRoot{path: resolved, fold: foldSkillPathKey(resolved), info: info})
			} else if isPermissionError(statErr) {
				return nil, ErrSkillDirectoryUnreadable
			}
		} else if isPermissionError(err) {
			return nil, ErrSkillDirectoryUnreadable
		}
	}
	isExcluded := func(canonical string, info os.FileInfo) bool {
		return matchesClaudeRoot(excludedRoots, canonical, info, false, true)
	}
	// Resolve real user-owned shared skill libraries (~/.agents/skills and
	// Magpie's ~/.config/magpie/library/skills) first; each library root itself
	// must be a real directory (not a symlink/junction escaping outside).
	var userLibraryRoots []claudeDirRoot
	if userHome := filepath.Dir(cleanConfigHome); userHome != "" && userHome != cleanConfigHome {
		for _, libDir := range []string{
			filepath.Join(userHome, ".agents", "skills"),
			filepath.Join(userHome, ".config", "magpie", "library", "skills"),
		} {
			info, lstatErr := lstatSkillPath(libDir)
			if isPermissionError(lstatErr) {
				return nil, ErrSkillDirectoryUnreadable
			}
			if lstatErr != nil || isDirectoryLinkMode(info.Mode()) || !info.IsDir() {
				continue
			}
			resolved, resErr := resolveDirectoryLinkPath(libDir)
			if isPermissionError(resErr) {
				return nil, ErrSkillDirectoryUnreadable
			}
			if resErr != nil {
				continue
			}
			if statInfo, statErr := statSkillPath(resolved); statErr == nil && statInfo.IsDir() && !isExcluded(resolved, statInfo) {
				userLibraryRoots = append(userLibraryRoots, claudeDirRoot{path: resolved, fold: foldSkillPathKey(resolved), info: statInfo})
			} else if isPermissionError(statErr) {
				return nil, ErrSkillDirectoryUnreadable
			}
		}
	}
	// Validate the leaf configHome/skills root: accept a real directory, ENOENT,
	// or a link targeting one of the real user-owned shared skill libraries
	// (such as ../.agents/skills created by ConfigureClaudeContextHome when
	// workspace == HOME). Reject arbitrary external links/junctions and non-dirs.
	if info, err := lstatSkillPath(userSkillsRoot); err == nil {
		if isDirectoryLinkMode(info.Mode()) {
			resolved, resErr := resolveDirectoryLinkPath(userSkillsRoot)
			var targetInfo os.FileInfo
			if resErr == nil {
				targetInfo, resErr = statSkillPath(resolved)
			}
			if isPermissionError(resErr) {
				return nil, ErrSkillDirectoryUnreadable
			}
			allowedLinkTarget := false
			if resErr == nil && targetInfo.IsDir() && !isExcluded(resolved, targetInfo) {
				for _, lib := range userLibraryRoots {
					if lib.info != nil && os.SameFile(targetInfo, lib.info) {
						allowedLinkTarget = true
						break
					}
				}
			}
			if !allowedLinkTarget {
				return nil, errors.New("Claude skills root must be a real directory")
			}
		} else if !info.IsDir() {
			return nil, errors.New("Claude skills root must be a real directory")
		}
	} else if isPermissionError(err) {
		return nil, ErrSkillDirectoryUnreadable
	} else if !errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err) {
		return nil, stripPathError(err)
	}
	// Allowed roots: ~/.claude/skills, active plugin skills, installed plugin
	// caches, and the explicit user-owned shared skill libraries resolved above.
	// Arbitrary external dirs, skills/synced, and plugins/marketplaces are rejected.
	allowedCanonicalRoots := make([]claudeDirRoot, 0, 2+len(userLibraryRoots)+len(plugins))
	allowedCanonicalRoots = append(allowedCanonicalRoots, userLibraryRoots...)
	if filepath.IsAbs(pluginRoot) {
		if resolved, err := resolveDirectoryLinkPath(pluginRoot); err == nil {
			info, statErr := statSkillPath(resolved)
			if isPermissionError(statErr) {
				return nil, ErrSkillDirectoryUnreadable
			}
			if statErr == nil && info.IsDir() && !isExcluded(resolved, info) {
				allowedCanonicalRoots = append(allowedCanonicalRoots, claudeDirRoot{path: resolved, fold: foldSkillPathKey(resolved), info: info})
			}
		} else if isPermissionError(err) {
			return nil, ErrSkillDirectoryUnreadable
		}
	}
	if resolved, err := resolveDirectoryLinkPath(userSkillsRoot); err == nil {
		info, statErr := statSkillPath(resolved)
		if isPermissionError(statErr) {
			return nil, ErrSkillDirectoryUnreadable
		}
		if statErr == nil && info.IsDir() && !isExcluded(resolved, info) {
			allowedCanonicalRoots = append(allowedCanonicalRoots, claudeDirRoot{path: resolved, fold: foldSkillPathKey(resolved), info: info})
		}
	} else if isPermissionError(err) {
		return nil, ErrSkillDirectoryUnreadable
	}
	validPlugins := make([]installedClaudePlugin, 0, len(plugins))
	for _, plugin := range plugins {
		pluginSkills := filepath.Join(plugin.installPath, "skills")
		if info, err := lstatSkillPath(plugin.installPath); err != nil || isDirectoryLinkMode(info.Mode()) || !info.IsDir() {
			if isPermissionError(err) {
				return nil, ErrSkillDirectoryUnreadable
			}
			continue
		}
		if info, err := lstatSkillPath(pluginSkills); err != nil || isDirectoryLinkMode(info.Mode()) || !info.IsDir() {
			if isPermissionError(err) {
				return nil, ErrSkillDirectoryUnreadable
			}
			continue
		}
		resolved, resErr := resolveDirectoryLinkPath(pluginSkills)
		if isPermissionError(resErr) {
			return nil, ErrSkillDirectoryUnreadable
		}
		if resErr != nil {
			continue
		}
		info, statErr := statSkillPath(resolved)
		if isPermissionError(statErr) {
			return nil, ErrSkillDirectoryUnreadable
		}
		if statErr != nil || !info.IsDir() || isExcluded(resolved, info) {
			continue
		}
		validPlugins = append(validPlugins, plugin)
		allowedCanonicalRoots = append(allowedCanonicalRoots, claudeDirRoot{path: resolved, fold: foldSkillPathKey(resolved), info: info})
	}
	var result []ClaudeSkill
	seenByFold := map[string][]os.FileInfo{}
	scannedEntries := 0
	// Boundary note (Policy A vs Codex): unlike codex_skills.go (which fails
	// closed on individual ELOOP/manifest errors because Codex CLI scans native
	// roots directly), Claude discovery rejects individual bad links, ELOOP,
	// invalid reparse points, outside/excluded targets, and symlinked/self-loop
	// SKILL.md manifests per entry so valid sibling skills are preserved.
	// Permission errors (EACCES), scan-limit breaches, untrusted root
	// symlinks/junctions, and symlink/junction destination directories fail
	// closed and are propagated by SyncClaudeSkills before mutating configRoot.
	scan := func(root, source, scopeLabel string) error {
		if resolvedRoot, err := resolveDirectoryLinkPath(root); err == nil {
			rootInfo, _ := statSkillPath(resolvedRoot)
			if isExcluded(resolvedRoot, rootInfo) {
				return nil
			}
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
			if strings.HasPrefix(entry.Name(), ".") || entry.Type().IsRegular() || (source == "user" && strings.EqualFold(entry.Name(), "synced")) || !safeSkillDiscoveryComponent(entry.Name()) {
				continue
			}
			entryPath := filepath.Join(root, entry.Name())
			entryInfo, err := lstatSkillPath(entryPath)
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
				dirInfo, err = statSkillPath(canonicalDir)
			}
			if isPermissionError(err) {
				return ErrSkillDirectoryUnreadable
			}
			if err != nil || !dirInfo.IsDir() || isExcluded(canonicalDir, dirInfo) || !matchesClaudeRoot(allowedCanonicalRoots, canonicalDir, dirInfo, true, false) || !safeSkillDiscoveryComponent(filepath.Base(canonicalDir)) {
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
			if !ok || !safeSkillDiscoveryComponent(meta.Name) {
				continue
			}
			foldKey := foldSkillPathKey(canonicalDir)
			duplicate := false
			for _, prior := range seenByFold[foldKey] {
				if os.SameFile(prior, dirInfo) {
					duplicate = true
					break
				}
			}
			if duplicate {
				continue
			}
			if len(result) >= 256 {
				return errors.New("Claude Skill catalog exceeds 256 entries")
			}
			seenByFold[foldKey] = append(seenByFold[foldKey], dirInfo)
			result = append(result, ClaudeSkill{
				Name: meta.Name, Description: meta.Description,
				Path: filepath.Join(canonicalDir, "SKILL.md"), Source: source, Enabled: true,
			})
		}
		return nil
	}
	if err := scan(userSkillsRoot, "user", "~/.claude/skills"); err != nil {
		return nil, err
	}
	if filepath.IsAbs(pluginRoot) {
		if err := scan(pluginRoot, "plugin", "plugin skills"); err != nil {
			return nil, err
		}
	}
	for _, plugin := range validPlugins {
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
		if !safeSkillDiscoveryComponent(name) {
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
	return strings.Join(fmLines, "\n") + "\n", true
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
	// Preserve exact quoted/block scalar values (yaml.v3 already strips YAML
	// delimiter whitespace around unquoted plain scalars) so trailing spaces,
	// tabs, or leading whitespace inside quoted names are rejected rather than
	// silently coerced into a sibling Skill name before safeSkillComponent.
	meta.Description = strings.TrimSpace(meta.Description)
	if meta.Name == "" || meta.Name != strings.TrimSpace(meta.Name) || meta.Description == "" || len([]rune(meta.Name)) > 64 {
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
func SyncClaudeSkills(configRoot, configHome, pluginRoot, platformSkillRoot string) ([]string, error) {
	root := filepath.Join(configRoot, "skills")
	if info, err := lstatSkillPath(root); err == nil {
		if isDirectoryLinkMode(info.Mode()) || !info.IsDir() {
			return nil, errors.New("Claude skills directory must be a real directory")
		}
	} else if !errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err) {
		return nil, stripPathError(err)
	}
	skills, err := DiscoverClaudeSkills(configHome, pluginRoot)
	if err != nil {
		return nil, stripPathError(err)
	}
	return syncDiscoveredClaudeSkills(configRoot, platformSkillRoot, skills)
}

func syncDiscoveredClaudeSkills(configRoot, platformSkillRoot string, skills []ClaudeSkill) ([]string, error) {
	root := filepath.Join(configRoot, "skills")
	platform := map[string]bool{}
	if platformSkillRoot != "" {
		entries, exceeded, err := readBoundedDirEntries(platformSkillRoot, MaxCodexSkillScanEntries)
		if exceeded {
			return nil, skillScanLimitError("platform skills")
		}
		if err != nil {
			return nil, stripPathError(err)
		}
		for _, entry := range entries {
			platform[foldSkillNameKey(entry.Name())] = true
		}
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, stripPathError(err)
	}
	isPlatformSkill := func(name, folded string) bool {
		if platform[folded] {
			return true
		}
		if platformSkillRoot == "" {
			return false
		}
		_, statErr := lstatSkillPath(filepath.Join(platformSkillRoot, name))
		return statErr == nil
	}
	expected := map[string]string{}
	seenFold := map[string]bool{}
	for _, skill := range skills {
		folded := foldSkillNameKey(skill.Name)
		if !skill.Enabled || !safeSkillDiscoveryComponent(skill.Name) || isPlatformSkill(skill.Name, folded) {
			continue
		}
		if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
			if seenFold[folded] {
				continue
			}
			seenFold[folded] = true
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
		if !safeSkillDiscoveryComponent(name) {
			// Unsafe entry names (such as trailing spaces/dots or Windows DOS
			// device names) are never valid projected Skill links and may alias
			// siblings or fail os.Root lexical checks on Windows. Remove them
			// via literal extended paths without descending into reparse targets.
			return stripPathError(removeAllSkillPath(filepath.Join(root, name)))
		}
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
			return stripPathError(removeAllSkillPath(filepath.Join(root, name)))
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
	for name := range expected {
		names = append(names, name)
	}
	sort.Strings(names)
	linkedNames := make([]string, 0, len(names))
	linkedInfos := make([]os.FileInfo, 0, len(names))
	for _, name := range names {
		dest := filepath.Join(root, name)
		if existingInfo, statErr := lstatSkillPath(dest); statErr == nil {
			collides := false
			for _, prior := range linkedInfos {
				if os.SameFile(prior, existingInfo) {
					collides = true
					break
				}
			}
			if collides {
				continue
			}
		}
		if err := ensureSymlink(expected[name], dest); err != nil {
			return nil, stripPathError(err)
		}
		info, statErr := lstatSkillPath(dest)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) || os.IsNotExist(statErr) {
				continue
			}
			return nil, stripPathError(statErr)
		}
		if !isDirectoryLinkMode(info.Mode()) {
			continue
		}
		linkedInfos = append(linkedInfos, info)
		linkedNames = append(linkedNames, name)
	}
	return linkedNames, nil
}
