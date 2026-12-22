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
	// MaxCodexSkillScanEntries caps the total raw directory entries inspected
	// across all Codex Skill roots and plugin cache directories so a huge or
	// adversarial tree cannot exhaust memory, CPU, or file descriptors.
	MaxCodexSkillScanEntries = 4096
	maxCodexConfigBytes      = 4 * 1024 * 1024

	codexSourcePriorityUser   = 1
	codexSourcePriorityCodex  = 2
	codexSourcePriorityPlugin = 3

	codexManagedSkillLinkPrefix = "linger-local-"
	codexManagedSkillHashLen    = 24
)

var (
	// ErrCodexSkillScanLimitExceeded reports that scanning Codex Skill roots
	// exceeded MaxCodexSkillScanEntries and stopped before completing.
	ErrCodexSkillScanLimitExceeded = errors.New("Codex Skill directory scan exceeds limit")
	// ErrCodexConfigLimitExceeded reports that Codex config.toml exceeds the
	// bounded discovery size limit.
	ErrCodexConfigLimitExceeded = errors.New("Codex config exceeds discovery limit")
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
	fileInfo       os.FileInfo
	name           string
	enabled        bool
	matched        bool
}

type codexSkillDisableEntry struct {
	Path string
	Name string
}

type codexSkillRoot struct {
	dir            string
	source         string
	sourcePriority int
}

type codexDiscoveredSkill struct {
	skill              CodexSkill
	sourcePriority     int
	explicitlyEnabled  bool
	nativeDiscoverable bool
}

type codexSkillCatalog struct {
	ProjectedEnabled     []CodexSkill
	Disabled             []CodexSkill
	Omitted              []CodexSkill
	SuppressedDuplicates []CodexSkill
	UnmatchedDisabled    []codexSkillDisableEntry
	TotalEnabledCount    int
	OmittedCount         int
	DuplicateCount       int
	SkippedInvalidCount  int
	Truncated            bool
}

type codexSkillSyncResult struct {
	SkillDigest    string
	DisableConfigs []map[string]any
}

// DiscoverCodexSkills reads user-owned Skill trees, without importing their files
// or starting plugins/MCP servers. Context state is deliberately not a source.
// Hidden entries, non-skill files, invalid manifests, escaping symlinks,
// duplicate sources, and disabled Skills do not consume the 256 enabled-Skill
// budget. When more than 256 unique enabled Skills exist, the top 256 are
// returned in deterministic priority order alongside all disabled Skills.
func DiscoverCodexSkills(sharedHome, userHome string) ([]CodexSkill, error) {
	var rawConfig []byte
	if sharedHome != "" {
		var err error
		rawConfig, err = readBoundedRegularFile(filepath.Join(sharedHome, "config.toml"), maxCodexConfigBytes, ErrCodexConfigLimitExceeded)
		if err != nil {
			return nil, err
		}
	}
	catalog, err := discoverCodexSkillCatalogFromConfig(sharedHome, userHome, rawConfig)
	if err != nil {
		return nil, err
	}
	result := make([]CodexSkill, 0, len(catalog.ProjectedEnabled)+len(catalog.Disabled))
	result = append(result, catalog.ProjectedEnabled...)
	result = append(result, catalog.Disabled...)
	return result, nil
}

func discoverCodexSkillCatalogFromConfig(sharedHome, userHome string, rawConfig []byte) (codexSkillCatalog, error) {
	if int64(len(rawConfig)) > maxCodexConfigBytes {
		return codexSkillCatalog{}, ErrCodexConfigLimitExceeded
	}
	var config struct {
		Skills struct {
			Config []codexSkillConfigEntry
		}
		Plugins map[string]struct{ Enabled bool }
	}
	if len(rawConfig) > 0 {
		if err := toml.Unmarshal(rawConfig, &config); err != nil {
			return codexSkillCatalog{}, fmt.Errorf("read Codex Skill settings: %w", err)
		}
	}

	rules := compileCodexSkillRules(config.Skills.Config, sharedHome, userHome)

	var (
		roots               []codexSkillRoot
		canonicalUserSkills string
	)
	if userHome != "" {
		userSkillsDir := filepath.Join(userHome, ".agents", "skills")
		if resolved, err := filepath.EvalSymlinks(userSkillsDir); err == nil {
			canonicalUserSkills = filepath.Clean(resolved)
		}
		roots = append(roots, codexSkillRoot{
			dir:            userSkillsDir,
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
		versions, exceeded, err := readBoundedDirEntries(pluginDir, MaxCodexSkillScanEntries-scannedEntries)
		if err != nil {
			return codexSkillCatalog{}, err
		}
		if exceeded {
			return codexSkillCatalog{}, fmt.Errorf("%w (%d entries)", ErrCodexSkillScanLimitExceeded, MaxCodexSkillScanEntries)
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
	seenManifestsByFold := make(map[string][]os.FileInfo)

	// Hidden directories are skipped, .system included: Codex unpacks its
	// bundled Skills there, and they describe Codex itself (image generation,
	// OpenAI docs, Skill authoring) rather than the Agent.
	for _, root := range roots {
		entries, exceeded, err := readBoundedDirEntries(root.dir, MaxCodexSkillScanEntries-scannedEntries)
		if err != nil {
			return codexSkillCatalog{}, err
		}
		if exceeded {
			return codexSkillCatalog{}, fmt.Errorf("%w (%d entries)", ErrCodexSkillScanLimitExceeded, MaxCodexSkillScanEntries)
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
			raw, manifestInfo, ok := readConfinedSkillManifestWithInfo(canonicalDir)
			if !ok {
				skippedInvalidCount++
				continue
			}
			foldKey := strings.ToLower(canonicalManifest)
			alreadySeen := false
			for _, prior := range seenManifestsByFold[foldKey] {
				if os.SameFile(prior, manifestInfo) {
					alreadySeen = true
					break
				}
			}
			if alreadySeen {
				duplicateCount++
				continue
			}
			meta, ok := parseSkillFrontmatter(raw)
			if !ok {
				skippedInvalidCount++
				continue
			}
			seenCanonical[canonicalManifest] = true
			seenManifestsByFold[foldKey] = append(seenManifestsByFold[foldKey], manifestInfo)
			enabled, explicitlyEnabled := resolveCodexSkillEnabled(rules, canonicalManifest, canonicalDir, manifestInfo, dirInfo, meta.Name, root.source)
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
			nativeDiscoverable := canonicalUserSkills != "" && isWithinAnyCanonicalRoot([]string{canonicalUserSkills}, canonicalDir)
			enabledEntries = append(enabledEntries, codexDiscoveredSkill{
				skill:              skill,
				sourcePriority:     root.sourcePriority,
				explicitlyEnabled:  explicitlyEnabled,
				nativeDiscoverable: nativeDiscoverable,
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
	// Sort enabled skills by complete priority BEFORE deduplicating copies so
	// an explicitly enabled copy in a lower-priority root keeps its exact
	// directory and companion files rather than transferring priority to a
	// different directory.
	slices.SortFunc(enabledEntries, compareCodexDiscoveredSkill)

	type enabledCopyKey struct {
		name       string
		contentSHA string
	}
	seenEnabledCopy := make(map[enabledCopyKey]bool, len(enabledEntries))
	dedupedEnabled := make([]codexDiscoveredSkill, 0, len(enabledEntries))
	var suppressedDuplicates []CodexSkill
	for _, entry := range enabledEntries {
		key := enabledCopyKey{name: entry.skill.Name, contentSHA: entry.skill.contentSHA}
		if seenEnabledCopy[key] {
			duplicateCount++
			if entry.nativeDiscoverable {
				suppressedDuplicates = append(suppressedDuplicates, entry.skill)
			}
			continue
		}
		seenEnabledCopy[key] = true
		dedupedEnabled = append(dedupedEnabled, entry)
	}

	// Prefer distinct invocable Skill names within the 256-entry cap so
	// multiple manifests sharing a name never displace another unique Skill.
	seenNames := make(map[string]bool, len(dedupedEnabled))
	primaryByName := make([]codexDiscoveredSkill, 0, len(dedupedEnabled))
	var sameNameOverflow []codexDiscoveredSkill
	for _, entry := range dedupedEnabled {
		if !seenNames[entry.skill.Name] {
			seenNames[entry.skill.Name] = true
			primaryByName = append(primaryByName, entry)
		} else {
			sameNameOverflow = append(sameNameOverflow, entry)
		}
	}
	orderedEnabled := make([]codexDiscoveredSkill, 0, len(dedupedEnabled))
	orderedEnabled = append(orderedEnabled, primaryByName...)
	orderedEnabled = append(orderedEnabled, sameNameOverflow...)

	totalEnabled := len(orderedEnabled)
	truncated := totalEnabled > maxCodexSkillCatalogEntries
	selectedCount := min(totalEnabled, maxCodexSkillCatalogEntries)
	projectedEnabled := make([]CodexSkill, selectedCount)
	for i := range selectedCount {
		projectedEnabled[i] = orderedEnabled[i].skill
	}
	var omitted []CodexSkill
	if totalEnabled > selectedCount {
		omitted = make([]CodexSkill, totalEnabled-selectedCount)
		for i := selectedCount; i < totalEnabled; i++ {
			omitted[i-selectedCount] = orderedEnabled[i].skill
		}
	}

	return codexSkillCatalog{
		ProjectedEnabled:     projectedEnabled,
		Disabled:             disabledEntries,
		Omitted:              omitted,
		SuppressedDuplicates: suppressedDuplicates,
		UnmatchedDisabled:    unmatchedCodexDisableRules(rules),
		TotalEnabledCount:    totalEnabled,
		OmittedCount:         len(omitted),
		DuplicateCount:       duplicateCount,
		SkippedInvalidCount:  skippedInvalidCount,
		Truncated:            truncated,
	}, nil
}

func compareCodexDiscoveredSkill(a, b codexDiscoveredSkill) int {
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
		var (
			configured string
			canonical  string
			fileInfo   os.FileInfo
		)
		rawPath := strings.TrimSpace(entry.Path)
		if rawPath != "" {
			switch {
			case strings.HasPrefix(rawPath, "~/") || strings.HasPrefix(rawPath, `~\`):
				if homeDir != "" {
					configured = filepath.Join(homeDir, rawPath[2:])
				} else {
					configured = rawPath
				}
			case filepath.IsAbs(rawPath) || isWindowsDrivePath(rawPath):
				configured = rawPath
			default:
				configured = filepath.Join(sharedHome, rawPath)
			}
			configured = filepath.Clean(configured)
			if resolved, err := filepath.EvalSymlinks(configured); err == nil {
				canonical = filepath.Clean(resolved)
				if info, statErr := os.Stat(canonical); statErr == nil {
					fileInfo = info
				}
			} else if info, statErr := os.Stat(configured); statErr == nil {
				fileInfo = info
			}
		}
		rules = append(rules, compiledCodexSkillRule{
			configuredPath: configured,
			canonicalPath:  canonical,
			fileInfo:       fileInfo,
			name:           strings.TrimSpace(entry.Name),
			enabled:        *entry.Enabled,
		})
	}
	return rules
}

func resolveCodexSkillEnabled(rules []compiledCodexSkillRule, canonicalManifest, canonicalDir string, manifestInfo, dirInfo os.FileInfo, name, source string) (enabled, explicitlyEnabled bool) {
	enabled = true
	for i := range rules {
		rule := &rules[i]
		matched := false
		if rule.fileInfo != nil && ((manifestInfo != nil && os.SameFile(rule.fileInfo, manifestInfo)) || (dirInfo != nil && os.SameFile(rule.fileInfo, dirInfo))) {
			matched = true
		} else if rule.canonicalPath != "" && (rule.canonicalPath == canonicalManifest || rule.canonicalPath == canonicalDir) {
			matched = true
		} else if rule.configuredPath != "" && (rule.configuredPath == canonicalManifest || rule.configuredPath == canonicalDir) {
			matched = true
		} else if rule.name != "" && (rule.name == name || rule.name == source+":"+name) {
			matched = true
		}
		if matched {
			rule.matched = true
			enabled = rule.enabled
			explicitlyEnabled = rule.enabled
		}
	}
	return enabled, explicitlyEnabled
}

func unmatchedCodexDisableRules(rules []compiledCodexSkillRule) []codexSkillDisableEntry {
	if len(rules) == 0 {
		return nil
	}
	type ruleState struct {
		entry   codexSkillDisableEntry
		enabled bool
	}
	effective := make(map[string]ruleState)
	for _, rule := range rules {
		if rule.matched {
			continue
		}
		var (
			key   string
			entry codexSkillDisableEntry
		)
		switch {
		case rule.canonicalPath != "":
			key = "path\x00" + rule.canonicalPath
			entry.Path = rule.canonicalPath
		case rule.configuredPath != "":
			key = "path\x00" + rule.configuredPath
			entry.Path = rule.configuredPath
		case rule.name != "":
			key = "name\x00" + rule.name
			entry.Name = rule.name
		default:
			continue
		}
		effective[key] = ruleState{entry: entry, enabled: rule.enabled}
	}
	var disabled []codexSkillDisableEntry
	for _, state := range effective {
		if !state.enabled {
			disabled = append(disabled, state.entry)
		}
	}
	slices.SortFunc(disabled, compareCodexDisableEntry)
	return disabled
}

func compareCodexDisableEntry(a, b codexSkillDisableEntry) int {
	if c := strings.Compare(a.Path, b.Path); c != 0 {
		return c
	}
	return strings.Compare(a.Name, b.Name)
}

func readBoundedRegularFile(path string, maxBytes int64, limitErr error) ([]byte, error) {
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
		return nil, limitErr
	}
	raw, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > maxBytes {
		return nil, limitErr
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

func isWindowsDrivePath(value string) bool {
	if len(value) < 3 {
		return false
	}
	drive := value[0]
	isLetter := (drive >= 'a' && drive <= 'z') || (drive >= 'A' && drive <= 'Z')
	return isLetter && value[1] == ':' && (value[2] == '\\' || value[2] == '/')
}

// isManagedCodexSkillLinkName reports whether name matches the exact
// daemon-managed `linger-local-<24 lowercase hex>` projection link format.
func isManagedCodexSkillLinkName(name string) bool {
	if !strings.HasPrefix(name, codexManagedSkillLinkPrefix) {
		return false
	}
	suffix := name[len(codexManagedSkillLinkPrefix):]
	if len(suffix) != codexManagedSkillHashLen {
		return false
	}
	for i := range len(suffix) {
		ch := suffix[i]
		if (ch < '0' || ch > '9') && (ch < 'a' || ch > 'f') {
			return false
		}
	}
	return true
}

// cleanupProjectedCodexSkills removes all daemon-owned `linger-local-<24hex>`
// symbolic links under <root>/skills while preserving Codex-owned entries
// (such as .system) and any unknown non-symlink files or directories.
// Removal continues past individual failures and returns all errors via errors.Join.
func cleanupProjectedCodexSkills(root *os.Root, logger *slog.Logger) error {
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
	var errs []error
	for _, entry := range entries {
		name := entry.Name()
		if !isManagedCodexSkillLinkName(name) {
			continue
		}
		if _, linkErr := skillsRoot.Readlink(name); linkErr != nil {
			if logger != nil {
				logger.Warn("Preserving non-symlink entry in Codex skills directory", "entry", name)
			}
			continue
		}
		if err := skillsRoot.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, fmt.Errorf("remove stale inherited Skill link %s: %w", name, err))
		}
	}
	return errors.Join(errs...)
}

func collectCodexDisableEntries(catalog codexSkillCatalog) []codexSkillDisableEntry {
	seen := make(map[codexSkillDisableEntry]bool)
	var entries []codexSkillDisableEntry
	add := func(entry codexSkillDisableEntry) {
		if entry.Path == "" && entry.Name == "" {
			return
		}
		if seen[entry] {
			return
		}
		seen[entry] = true
		entries = append(entries, entry)
	}
	for _, skill := range catalog.Disabled {
		add(codexSkillDisableEntry{Path: skill.Path})
	}
	for _, skill := range catalog.Omitted {
		add(codexSkillDisableEntry{Path: skill.Path})
	}
	for _, skill := range catalog.SuppressedDuplicates {
		add(codexSkillDisableEntry{Path: skill.Path})
	}
	for _, rule := range catalog.UnmatchedDisabled {
		add(rule)
	}
	slices.SortFunc(entries, compareCodexDisableEntry)
	return entries
}

func buildCodexSkillDisableConfigs(entries []codexSkillDisableEntry) []map[string]any {
	if len(entries) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(entries))
	for _, entry := range entries {
		item := map[string]any{"enabled": false}
		if entry.Path != "" {
			item["path"] = entry.Path
		}
		if entry.Name != "" {
			item["name"] = entry.Name
		}
		out = append(out, item)
	}
	return out
}

func formatCodexDisableDigest(entries []codexSkillDisableEntry) string {
	var b strings.Builder
	for _, entry := range entries {
		b.WriteString("disable\x00")
		if entry.Path != "" {
			b.WriteString("path=")
			b.WriteString(tomlString(entry.Path))
		}
		if entry.Name != "" {
			b.WriteString("name=")
			b.WriteString(tomlString(entry.Name))
		}
		b.WriteByte('\n')
	}
	return b.String()
}

// syncCodexSkills projects only Skill directories; sessions, plugin
// executors, hooks and credentials remain outside this projection. It returns
// the digest and the merged disable rules to serialize atomically into
// config.toml. Entries outside the Daemon's exact linger-local-<24hex> symlink
// namespace, such as Skills Codex installs itself or ordinary directories, are
// never removed. On any error, daemon-owned links are cleaned up and all errors
// (including cleanup errors) are joined and returned so callers fail closed.
func syncCodexSkills(root *os.Root, target, sharedHome, userHome string, rawConfig []byte, logger *slog.Logger) (result codexSkillSyncResult, retErr error) {
	defer func() {
		if retErr != nil {
			if cleanErr := cleanupProjectedCodexSkills(root, logger); cleanErr != nil {
				retErr = errors.Join(retErr, fmt.Errorf("cleanup stale Codex Skill projections: %w", cleanErr))
			}
		}
	}()

	catalog, err := discoverCodexSkillCatalogFromConfig(sharedHome, userHome, rawConfig)
	if err != nil {
		return codexSkillSyncResult{}, err
	}
	skillsRoot, err := root.OpenRoot("skills")
	if err != nil {
		return codexSkillSyncResult{}, err
	}
	defer skillsRoot.Close()

	expected := make(map[string]string, len(catalog.ProjectedEnabled))
	for _, skill := range catalog.ProjectedEnabled {
		sum := sha256.Sum256([]byte(skill.Path))
		expected[codexManagedSkillLinkPrefix+hex.EncodeToString(sum[:12])] = filepath.Dir(skill.Path)
	}
	entries, err := readAllRootDirEntries(skillsRoot)
	if err != nil {
		return codexSkillSyncResult{}, err
	}
	var removeErrs []error
	for _, entry := range entries {
		name := entry.Name()
		if !isManagedCodexSkillLinkName(name) {
			continue
		}
		linked, linkErr := skillsRoot.Readlink(name)
		if linkErr != nil {
			if logger != nil {
				logger.Warn("Preserving non-symlink entry in Codex skills directory", "entry", name)
			}
			if _, needed := expected[name]; needed {
				removeErrs = append(removeErrs, fmt.Errorf("projected Skill slot %s is occupied by a non-symlink entry", name))
			}
			continue
		}
		if expected[name] != linked {
			if err := skillsRoot.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
				removeErrs = append(removeErrs, fmt.Errorf("remove stale inherited Skill link %s: %w", name, err))
			}
		}
	}
	if len(removeErrs) > 0 {
		return codexSkillSyncResult{}, errors.Join(removeErrs...)
	}

	names := make([]string, 0, len(expected))
	for name := range expected {
		names = append(names, name)
	}
	sort.Strings(names)
	skillsDirPath := filepath.Join(target, "skills")
	for _, name := range names {
		if err := ensureSymlink(expected[name], filepath.Join(skillsDirPath, name)); err != nil {
			return codexSkillSyncResult{}, err
		}
	}

	disableEntries := collectCodexDisableEntries(catalog)
	disableConfigs := buildCodexSkillDisableConfigs(disableEntries)
	disableDigest := formatCodexDisableDigest(disableEntries)

	if catalog.Truncated && logger != nil {
		logger.Warn(
			"Codex Skill projection truncated to catalog limit",
			"limit", maxCodexSkillCatalogEntries,
			"projected_count", len(catalog.ProjectedEnabled),
			"total_enabled_count", catalog.TotalEnabledCount,
			"omitted_count", catalog.OmittedCount,
			"disabled_count", len(catalog.Disabled),
			"suppressed_omitted_count", len(catalog.Omitted),
			"duplicate_count", catalog.DuplicateCount,
			"skipped_invalid_count", catalog.SkippedInvalidCount,
			"impact", "top 256 enabled skills remain projected in deterministic priority order; omitted enabled skills are suppressed for this run via CODEX_HOME config.toml so native discovery honors the 256 cap; user disable rules and workspace skills remain enforced",
			"remediation", "disable unused skills via [[skills.config]] (enabled = false) or reduce enabled skills across ~/.agents/skills, ~/.codex/skills, and enabled plugins to at most 256; projection recovers automatically on the next run",
		)
	}
	return codexSkillSyncResult{
		SkillDigest:    codexSkillDigest(catalog.ProjectedEnabled, expected, disableDigest),
		DisableConfigs: disableConfigs,
	}, nil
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
