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
	// across all local Skill roots and plugin cache directories so a huge or
	// adversarial tree cannot exhaust memory, CPU, or file descriptors.
	MaxCodexSkillScanEntries = 4096
	maxCodexSkillWalkDepth   = 8
	skillDirReadBatchSize    = 256
	maxCodexConfigBytes      = 4 * 1024 * 1024

	codexSourcePriorityUser   = 1
	codexSourcePriorityCodex  = 2
	codexSourcePriorityPlugin = 3

	codexManagedSkillLinkPrefix = "linger-local-"
	codexManagedSkillHashLen    = 24
)

var (
	// ErrSkillScanLimitExceeded reports that scanning local Skill roots
	// exceeded MaxCodexSkillScanEntries and stopped before completing.
	ErrSkillScanLimitExceeded = errors.New("Skill directory scan exceeds limit")
	// ErrCodexSkillScanLimitExceeded is an alias for ErrSkillScanLimitExceeded
	// retained for Codex-specific callers and tests.
	ErrCodexSkillScanLimitExceeded = ErrSkillScanLimitExceeded
	// ErrCodexConfigLimitExceeded reports that Codex config.toml exceeds the
	// bounded discovery size limit.
	ErrCodexConfigLimitExceeded = errors.New("Codex config exceeds discovery limit")
	// ErrCodexNativeVisibilityUnsafe reports that a native-discoverable Skill
	// tree (~/.agents/skills) contains a symlink escaping security boundaries
	// or exceeds the bounded walk depth, so native CLI visibility cannot be
	// safely verified.
	ErrCodexNativeVisibilityUnsafe = errors.New("Codex native Skill directory escapes security boundary")
)

// CodexSkill is local discovery metadata. Path never crosses the wire.
type CodexSkill struct {
	Name, Description, Path, Source string
	Enabled                         bool
	// contentSHA is the SKILL.md content the Skill was discovered with.
	contentSHA string
}

type codexSkillConfigEntry struct {
	Path    string `toml:"path,omitempty"`
	Name    string `toml:"name,omitempty"`
	Enabled *bool  `toml:"enabled,omitempty"`
}

type compiledCodexSkillRule struct {
	configuredPath string
	canonicalPath  string
	fileInfo       os.FileInfo
	parentDirInfo  os.FileInfo
	name           string
	enabled        bool
}

type codexSkillRoot struct {
	dir            string
	source         string
	sourcePriority int
	isNativeRoot   bool
}

type codexDiscoveredSkill struct {
	skill              CodexSkill
	sourcePriority     int
	explicitlyEnabled  bool
	nativeDiscoverable bool
	nativeEntryPaths   []string
	manifestInfo       os.FileInfo
	dirInfo            os.FileInfo
}

type codexSkillCatalog struct {
	ProjectedEnabled     []CodexSkill
	ProjectedRecords     []*codexDiscoveredSkill
	Disabled             []CodexSkill
	Omitted              []CodexSkill
	SuppressedDuplicates []CodexSkill
	SuppressedPaths      []string
	UserRules            []compiledCodexSkillRule
	NativeVisibilityErr  error
	TotalEnabledCount    int
	OmittedCount         int
	DuplicateCount       int
	SkippedInvalidCount  int
	Truncated            bool
}

type codexSkillSyncResult struct {
	SkillDigest    string
	DisableConfigs []map[string]any
	CreatedLinks   []string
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

type seenSkillIdentity struct {
	manifestInfo os.FileInfo
	dirInfo      os.FileInfo
	entryPtr     *codexDiscoveredSkill
}

type seenWalkDirIdentity struct {
	dirInfo os.FileInfo
}

type manifestCheckState int

const (
	manifestMissing manifestCheckState = iota
	manifestRegularValid
	manifestSymlink
	manifestInvalid
)

func inspectConfinedManifestState(canonicalDir string) (manifestCheckState, []byte, os.FileInfo) {
	dirRoot, err := os.OpenRoot(canonicalDir)
	if err != nil {
		return manifestInvalid, nil, nil
	}
	defer dirRoot.Close()
	info, err := dirRoot.Lstat("SKILL.md")
	if errors.Is(err, os.ErrNotExist) {
		return manifestMissing, nil, nil
	}
	if err != nil {
		return manifestInvalid, nil, nil
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return manifestSymlink, nil, nil
	}
	if !info.Mode().IsRegular() || info.Size() > 64*1024 {
		return manifestInvalid, nil, nil
	}
	file, err := dirRoot.OpenFile("SKILL.md", antigravitySeedReadFlags, 0)
	if err != nil {
		return manifestInvalid, nil, nil
	}
	defer file.Close()
	statInfo, err := file.Stat()
	if err != nil || !statInfo.Mode().IsRegular() || statInfo.Size() > 64*1024 || !os.SameFile(info, statInfo) {
		return manifestInvalid, nil, nil
	}
	raw, err := io.ReadAll(io.LimitReader(file, 64*1024+1))
	if err != nil || len(raw) > 64*1024 {
		return manifestInvalid, nil, nil
	}
	return manifestRegularValid, raw, statInfo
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
			isNativeRoot:   true,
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
			return codexSkillCatalog{}, fmt.Errorf("%w (%d entries)", ErrSkillScanLimitExceeded, MaxCodexSkillScanEntries)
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
		allDiscovered       []*codexDiscoveredSkill
		duplicateCount      int
		skippedInvalidCount int
		nativeVisibilityErr error
	)
	seenCanonical := make(map[string]*codexDiscoveredSkill)
	seenByFold := make(map[string][]seenSkillIdentity)
	recordNativeUnsafe := func(reason string) {
		if nativeVisibilityErr == nil {
			nativeVisibilityErr = fmt.Errorf("%w: %s", ErrCodexNativeVisibilityUnsafe, reason)
		}
	}
	appendUniquePath := func(paths []string, candidate string) []string {
		if candidate == "" || slices.Contains(paths, candidate) {
			return paths
		}
		return append(paths, candidate)
	}

	// Hidden directories are skipped, .system included: Codex unpacks its
	// bundled Skills there, and they describe Codex itself (image generation,
	// OpenAI docs, Skill authoring) rather than the Agent.
	var walkDir func(root codexSkillRoot, currentDir string, depth int, visitedDirs map[string][]seenWalkDirIdentity) error
	walkDir = func(root codexSkillRoot, currentDir string, depth int, visitedDirs map[string][]seenWalkDirIdentity) error {
		entries, exceeded, err := readBoundedDirEntries(currentDir, MaxCodexSkillScanEntries-scannedEntries)
		if err != nil {
			return err
		}
		if exceeded {
			return fmt.Errorf("%w (%d entries)", ErrSkillScanLimitExceeded, MaxCodexSkillScanEntries)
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
			entryPath := filepath.Join(currentDir, entry.Name())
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
			dirInfo, err := os.Stat(canonicalDir)
			if err != nil || !dirInfo.IsDir() {
				skippedInvalidCount++
				continue
			}
			dirFold := strings.ToLower(canonicalDir)
			alreadyVisitedRoot := false
			for _, prior := range visitedDirs[dirFold] {
				if os.SameFile(prior.dirInfo, dirInfo) {
					alreadyVisitedRoot = true
					break
				}
			}
			if alreadyVisitedRoot {
				// Self-root or ancestor symlink cycle back to an already-walked directory.
				skippedInvalidCount++
				continue
			}
			if !root.isNativeRoot && seenAllowedRoot[canonicalDir] {
				// Non-native root pointing back to another already-scanned Skill root.
				skippedInvalidCount++
				continue
			}
			withinAllowed := isWithinAnyCanonicalRoot(allowedCanonicalRoots, canonicalDir) || (root.isNativeRoot && seenAllowedRoot[canonicalDir])
			if !withinAllowed {
				skippedInvalidCount++
				if root.isNativeRoot {
					recordNativeUnsafe("symlink resolves outside allowed Skill roots")
				}
				continue
			}

			var nativeEntryManifest string
			if root.isNativeRoot && canonicalUserSkills != "" {
				if relEntry, relErr := filepath.Rel(root.dir, entryPath); relErr == nil && relEntry != "." && relEntry != ".." && !strings.HasPrefix(relEntry, ".."+string(filepath.Separator)) {
					nativeEntryManifest = filepath.Join(canonicalUserSkills, relEntry, "SKILL.md")
				}
			}

			state, raw, manifestInfo := inspectConfinedManifestState(canonicalDir)
			switch state {
			case manifestMissing:
				// Container/group directory without its own SKILL.md: recurse
				// within bounded depth & total scan budget to cover nested
				// Skills that Codex CLI natively discovers (e.g. group/child).
				visitedDirs[dirFold] = append(visitedDirs[dirFold], seenWalkDirIdentity{dirInfo: dirInfo})
				if depth+1 >= maxCodexSkillWalkDepth {
					if root.isNativeRoot {
						childEntries, childExceeded, childErr := readBoundedDirEntries(entryPath, 0)
						if childErr != nil {
							return childErr
						}
						if childExceeded || len(childEntries) > 0 {
							recordNativeUnsafe("nested Skill directory exceeds bounded walk depth")
						}
					}
					continue
				}
				if err := walkDir(root, entryPath, depth+1, visitedDirs); err != nil {
					return err
				}
				continue
			case manifestSymlink:
				skippedInvalidCount++
				if root.isNativeRoot {
					if _, targetErr := os.Stat(filepath.Join(canonicalDir, "SKILL.md")); targetErr == nil {
						recordNativeUnsafe("SKILL.md manifest is a symlink inside native Skill tree")
					}
				}
				continue
			case manifestInvalid:
				skippedInvalidCount++
				continue
			case manifestRegularValid:
			}

			canonicalManifest := filepath.Join(canonicalDir, "SKILL.md")
			if existing := seenCanonical[canonicalManifest]; existing != nil {
				duplicateCount++
				if root.isNativeRoot && nativeEntryManifest != "" {
					existing.nativeDiscoverable = true
					existing.nativeEntryPaths = appendUniquePath(existing.nativeEntryPaths, nativeEntryManifest)
				}
				continue
			}
			foldKey := strings.ToLower(canonicalManifest)
			var existingSameFile *codexDiscoveredSkill
			for _, prior := range seenByFold[foldKey] {
				// Require BOTH manifest and parent directory identity so two
				// distinct directories hardlinking the same SKILL.md remain
				// separate entries (P1-2).
				if os.SameFile(prior.manifestInfo, manifestInfo) && os.SameFile(prior.dirInfo, dirInfo) {
					existingSameFile = prior.entryPtr
					break
				}
			}
			if existingSameFile != nil {
				duplicateCount++
				if root.isNativeRoot && nativeEntryManifest != "" {
					existingSameFile.nativeDiscoverable = true
					existingSameFile.nativeEntryPaths = appendUniquePath(existingSameFile.nativeEntryPaths, nativeEntryManifest)
				}
				continue
			}

			meta, ok := parseSkillFrontmatter(raw)
			if !ok {
				skippedInvalidCount++
				continue
			}
			enabled, explicitlyEnabled := resolveCodexSkillEnabled(rules, canonicalManifest, canonicalDir, manifestInfo, dirInfo, meta.Name, root.source)
			content := sha256.Sum256(raw)
			contentHex := hex.EncodeToString(content[:])
			nativeDiscoverable := root.isNativeRoot || (canonicalUserSkills != "" && isWithinAnyCanonicalRoot([]string{canonicalUserSkills}, canonicalDir))
			var nativeEntryPaths []string
			if nativeEntryManifest != "" {
				nativeEntryPaths = append(nativeEntryPaths, nativeEntryManifest)
			}
			rec := &codexDiscoveredSkill{
				skill: CodexSkill{
					Name:        meta.Name,
					Description: meta.Description,
					Path:        canonicalManifest,
					Source:      root.source,
					Enabled:     enabled,
					contentSHA:  contentHex,
				},
				sourcePriority:     root.sourcePriority,
				explicitlyEnabled:  explicitlyEnabled,
				nativeDiscoverable: nativeDiscoverable,
				nativeEntryPaths:   nativeEntryPaths,
				manifestInfo:       manifestInfo,
				dirInfo:            dirInfo,
			}
			seenCanonical[canonicalManifest] = rec
			seenByFold[foldKey] = append(seenByFold[foldKey], seenSkillIdentity{
				manifestInfo: manifestInfo,
				dirInfo:      dirInfo,
				entryPtr:     rec,
			})
			allDiscovered = append(allDiscovered, rec)
		}
		return nil
	}

	for _, root := range roots {
		visitedDirs := make(map[string][]seenWalkDirIdentity)
		if resolvedRoot, err := filepath.EvalSymlinks(root.dir); err == nil {
			if info, statErr := os.Stat(resolvedRoot); statErr == nil && info.IsDir() {
				cleanRoot := filepath.Clean(resolvedRoot)
				visitedDirs[strings.ToLower(cleanRoot)] = append(visitedDirs[strings.ToLower(cleanRoot)], seenWalkDirIdentity{dirInfo: info})
			}
		}
		if err := walkDir(root, root.dir, 0, visitedDirs); err != nil {
			return codexSkillCatalog{}, err
		}
	}

	var (
		enabledEntries  []*codexDiscoveredSkill
		disabledEntries []*codexDiscoveredSkill
	)
	for _, rec := range allDiscovered {
		if rec.skill.Enabled {
			enabledEntries = append(enabledEntries, rec)
		} else {
			disabledEntries = append(disabledEntries, rec)
		}
	}

	slices.SortFunc(disabledEntries, func(a, b *codexDiscoveredSkill) int {
		if c := strings.Compare(a.skill.Path, b.skill.Path); c != 0 {
			return c
		}
		if c := strings.Compare(a.skill.Name, b.skill.Name); c != 0 {
			return c
		}
		return strings.Compare(a.skill.Source, b.skill.Source)
	})
	// Sort enabled skills by complete priority BEFORE deduplicating copies so
	// an explicitly enabled copy in a lower-priority root keeps its exact
	// directory and companion files rather than transferring priority to a
	// different directory.
	slices.SortFunc(enabledEntries, func(a, b *codexDiscoveredSkill) int {
		return compareCodexDiscoveredSkill(*a, *b)
	})

	type enabledCopyKey struct {
		name       string
		contentSHA string
	}
	seenEnabledCopy := make(map[enabledCopyKey]bool, len(enabledEntries))
	dedupedEnabled := make([]*codexDiscoveredSkill, 0, len(enabledEntries))
	var suppressedDuplicateRecs []*codexDiscoveredSkill
	for _, entry := range enabledEntries {
		key := enabledCopyKey{name: entry.skill.Name, contentSHA: entry.skill.contentSHA}
		if seenEnabledCopy[key] {
			duplicateCount++
			if entry.nativeDiscoverable {
				suppressedDuplicateRecs = append(suppressedDuplicateRecs, entry)
			}
			continue
		}
		seenEnabledCopy[key] = true
		dedupedEnabled = append(dedupedEnabled, entry)
	}

	// Prefer distinct invocable Skill names within the 256-entry cap so
	// multiple manifests sharing a name never displace another unique Skill.
	seenNames := make(map[string]bool, len(dedupedEnabled))
	primaryByName := make([]*codexDiscoveredSkill, 0, len(dedupedEnabled))
	var sameNameOverflow []*codexDiscoveredSkill
	for _, entry := range dedupedEnabled {
		if !seenNames[entry.skill.Name] {
			seenNames[entry.skill.Name] = true
			primaryByName = append(primaryByName, entry)
		} else {
			sameNameOverflow = append(sameNameOverflow, entry)
		}
	}
	orderedEnabled := make([]*codexDiscoveredSkill, 0, len(dedupedEnabled))
	orderedEnabled = append(orderedEnabled, primaryByName...)
	orderedEnabled = append(orderedEnabled, sameNameOverflow...)

	totalEnabled := len(orderedEnabled)
	truncated := totalEnabled > maxCodexSkillCatalogEntries
	selectedCount := min(totalEnabled, maxCodexSkillCatalogEntries)
	projectedEnabled := make([]CodexSkill, selectedCount)
	for i := range selectedCount {
		projectedEnabled[i] = orderedEnabled[i].skill
	}
	var (
		omitted     []CodexSkill
		omittedRecs []*codexDiscoveredSkill
	)
	if totalEnabled > selectedCount {
		omitted = make([]CodexSkill, totalEnabled-selectedCount)
		omittedRecs = orderedEnabled[selectedCount:]
		for i, rec := range omittedRecs {
			omitted[i] = rec.skill
		}
	}
	disabled := make([]CodexSkill, len(disabledEntries))
	for i, rec := range disabledEntries {
		disabled[i] = rec.skill
	}
	suppressedDuplicates := make([]CodexSkill, len(suppressedDuplicateRecs))
	for i, rec := range suppressedDuplicateRecs {
		suppressedDuplicates[i] = rec.skill
	}

	// Collect all canonical and native entry paths that must be suppressed in
	// projected config.toml (disabled, omitted, and losing native duplicates).
	suppressedPathSet := make(map[string]bool)
	var suppressedPaths []string
	addSuppressed := func(p string) {
		if p == "" || suppressedPathSet[p] {
			return
		}
		suppressedPathSet[p] = true
		suppressedPaths = append(suppressedPaths, p)
	}
	for _, list := range [][]*codexDiscoveredSkill{disabledEntries, omittedRecs, suppressedDuplicateRecs} {
		for _, rec := range list {
			addSuppressed(rec.skill.Path)
			for _, entryPath := range rec.nativeEntryPaths {
				addSuppressed(entryPath)
			}
		}
	}
	sort.Strings(suppressedPaths)

	return codexSkillCatalog{
		ProjectedEnabled:     projectedEnabled,
		ProjectedRecords:     orderedEnabled[:selectedCount],
		Disabled:             disabled,
		Omitted:              omitted,
		SuppressedDuplicates: suppressedDuplicates,
		SuppressedPaths:      suppressedPaths,
		UserRules:            rules,
		NativeVisibilityErr:  nativeVisibilityErr,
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
			configured    string
			canonical     string
			fileInfo      os.FileInfo
			parentDirInfo os.FileInfo
		)
		// Preserve raw path whitespace (do not TrimSpace) so valid directory
		// names with leading/trailing spaces match accurately (P2-3).
		rawPath := entry.Path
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
			statTarget := configured
			if resolved, err := filepath.EvalSymlinks(configured); err == nil {
				canonical = filepath.Clean(resolved)
				statTarget = canonical
			}
			if info, statErr := os.Stat(statTarget); statErr == nil {
				fileInfo = info
				if !info.IsDir() {
					if parentInfo, parentErr := os.Stat(filepath.Dir(statTarget)); parentErr == nil && parentInfo.IsDir() {
						parentDirInfo = parentInfo
					}
				}
			}
		}
		rules = append(rules, compiledCodexSkillRule{
			configuredPath: configured,
			canonicalPath:  canonical,
			fileInfo:       fileInfo,
			parentDirInfo:  parentDirInfo,
			name:           strings.TrimSpace(entry.Name),
			enabled:        *entry.Enabled,
		})
	}
	return rules
}

func codexRuleMatchesSkill(rule compiledCodexSkillRule, canonicalManifest, canonicalDir string, manifestInfo, dirInfo os.FileInfo, name, source string) bool {
	if rule.fileInfo != nil {
		if rule.fileInfo.IsDir() {
			if dirInfo != nil && os.SameFile(rule.fileInfo, dirInfo) {
				return true
			}
		} else {
			// Require BOTH manifest and parent directory identity so two
			// distinct directories hardlinking the same SKILL.md never
			// cross-match, while case-insensitive aliases in the same directory
			// still match accurately (P1-2, P1-5).
			if manifestInfo != nil && os.SameFile(rule.fileInfo, manifestInfo) {
				if rule.parentDirInfo == nil || (dirInfo != nil && os.SameFile(rule.parentDirInfo, dirInfo)) {
					return true
				}
			}
		}
	}
	if rule.canonicalPath != "" && (rule.canonicalPath == canonicalManifest || rule.canonicalPath == canonicalDir) {
		return true
	}
	if rule.configuredPath != "" && (rule.configuredPath == canonicalManifest || rule.configuredPath == canonicalDir) {
		return true
	}
	if rule.name != "" && (rule.name == name || rule.name == source+":"+name) {
		return true
	}
	return false
}

func resolveCodexSkillEnabled(rules []compiledCodexSkillRule, canonicalManifest, canonicalDir string, manifestInfo, dirInfo os.FileInfo, name, source string) (enabled, explicitlyEnabled bool) {
	enabled = true
	for _, rule := range rules {
		if codexRuleMatchesSkill(rule, canonicalManifest, canonicalDir, manifestInfo, dirInfo, name, source) {
			enabled = rule.enabled
			explicitlyEnabled = rule.enabled
		}
	}
	return enabled, explicitlyEnabled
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

// readBoundedDirEntries reads at most maxEntries directory entries from dir in
// fixed-size batches using a confined os.Root handle and returns them sorted by
// name. The bool result reports whether dir exceeded maxEntries.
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
		remaining := maxEntries + 1 - len(entries)
		batch := min(remaining, skillDirReadBatchSize)
		chunk, readErr := f.ReadDir(batch)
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

// forEachRootDirEntryBatched streams entries of dirRoot in bounded batches so
// cleanup and reconciliation never read an unbounded directory into memory at
// once (P2-4).
func forEachRootDirEntryBatched(dirRoot *os.Root, batchSize int, visit func(os.DirEntry) error) error {
	f, err := dirRoot.Open(".")
	if err != nil {
		return err
	}
	defer f.Close()
	if batchSize <= 0 {
		batchSize = skillDirReadBatchSize
	}
	for {
		chunk, readErr := f.ReadDir(batchSize)
		for _, entry := range chunk {
			if err := visit(entry); err != nil {
				return err
			}
		}
		if errors.Is(readErr, io.EOF) {
			return nil
		}
		if readErr != nil {
			return readErr
		}
		if len(chunk) == 0 {
			return nil
		}
	}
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
// symbolic links under <root>/skills in bounded batches while preserving
// Codex-owned entries (such as .system) and any unknown non-symlink files or
// directories. Removal continues past individual failures and returns all
// errors via errors.Join.
func cleanupProjectedCodexSkills(root *os.Root, logger *slog.Logger) error {
	skillsRoot, err := root.OpenRoot("skills")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer skillsRoot.Close()
	var errs []error
	readErr := forEachRootDirEntryBatched(skillsRoot, skillDirReadBatchSize, func(entry os.DirEntry) error {
		name := entry.Name()
		if !isManagedCodexSkillLinkName(name) {
			return nil
		}
		if _, linkErr := skillsRoot.Readlink(name); linkErr != nil {
			if logger != nil {
				logger.Warn("Preserving non-symlink entry in Codex skills directory", "entry", name)
			}
			return nil
		}
		if err := skillsRoot.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, fmt.Errorf("remove stale inherited Skill link %s: %w", name, err))
		}
		return nil
	})
	if readErr != nil {
		errs = append(errs, readErr)
	}
	return errors.Join(errs...)
}

// rollbackCreatedCodexSkillLinks removes only the managed links created during
// the current PrepareCodexHome attempt if a later publish step fails (P2-6).
func rollbackCreatedCodexSkillLinks(root *os.Root, createdLinks []string) error {
	if len(createdLinks) == 0 {
		return nil
	}
	skillsRoot, err := root.OpenRoot("skills")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer skillsRoot.Close()
	var errs []error
	for _, name := range createdLinks {
		if !isManagedCodexSkillLinkName(name) {
			continue
		}
		if _, linkErr := skillsRoot.Readlink(name); linkErr != nil {
			continue
		}
		if err := skillsRoot.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, fmt.Errorf("rollback Skill link %s: %w", name, err))
		}
	}
	return errors.Join(errs...)
}

type projectedSkillRuleEntry struct {
	Path    string
	Name    string
	Enabled bool
}

// buildCodexSkillRules preserves the user's ordered [[skills.config]] rules
// (including name rules and path exceptions, P1-1) with normalized paths, then
// appends run-scoped path suppression rules for disabled, omitted, and losing
// native-discoverable duplicate skills (P2-1).
func buildCodexSkillRules(catalog codexSkillCatalog, target string, linkNameByCanonical map[string]string) []projectedSkillRuleEntry {
	var out []projectedSkillRuleEntry
	hasNameDisable := false

	// Part 1: Preserve user rules in their exact authored order.
	for _, rule := range catalog.UserRules {
		rulePath := rule.canonicalPath
		if rulePath == "" {
			rulePath = rule.configuredPath
		}
		if rulePath == "" && rule.name == "" {
			continue
		}
		if rule.name != "" && !rule.enabled {
			hasNameDisable = true
		}
		out = append(out, projectedSkillRuleEntry{
			Path:    rulePath,
			Name:    rule.name,
			Enabled: rule.enabled,
		})
		// When an explicit path exception re-enables a projected skill after an
		// earlier name disable rule, mirror the exception onto the projected
		// symlink path inside CODEX_HOME/skills so symlink-path rule matching
		// also preserves the user's exception.
		if hasNameDisable && rule.enabled && rulePath != "" {
			for _, rec := range catalog.ProjectedRecords {
				linkName := linkNameByCanonical[rec.skill.Path]
				if linkName == "" {
					continue
				}
				if codexRuleMatchesSkill(rule, rec.skill.Path, filepath.Dir(rec.skill.Path), rec.manifestInfo, rec.dirInfo, "", "") {
					if rulePath != rec.skill.Path {
						out = append(out, projectedSkillRuleEntry{
							Path:    rec.skill.Path,
							Enabled: true,
						})
					}
					projectedManifest := filepath.Join(target, "skills", linkName, "SKILL.md")
					if projectedManifest != rulePath && projectedManifest != rec.skill.Path {
						out = append(out, projectedSkillRuleEntry{
							Path:    projectedManifest,
							Enabled: true,
						})
					}
				}
			}
		}
	}

	// Track whether any path already ends with an unambiguous trailing disable
	// (no subsequent enabled=true rule after it) to avoid redundant duplicates.
	lastTrailingDisable := make(map[string]bool)
	for _, entry := range out {
		if entry.Enabled {
			clear(lastTrailingDisable)
			continue
		}
		if entry.Path != "" && entry.Name == "" {
			lastTrailingDisable[entry.Path] = true
		}
	}

	// Part 2: Append run-scoped suppression rules (enabled = false) in
	// deterministic order so disabled, omitted, and losing native duplicates
	// remain suppressed even if earlier rules had enabled=true.
	for _, p := range catalog.SuppressedPaths {
		if lastTrailingDisable[p] {
			continue
		}
		out = append(out, projectedSkillRuleEntry{
			Path:    p,
			Enabled: false,
		})
		lastTrailingDisable[p] = true
	}
	return out
}

func buildCodexSkillDisableConfigs(entries []projectedSkillRuleEntry) []map[string]any {
	if len(entries) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(entries))
	for _, entry := range entries {
		item := map[string]any{"enabled": entry.Enabled}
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

func formatCodexRulesDigest(entries []projectedSkillRuleEntry) string {
	var b strings.Builder
	for _, entry := range entries {
		if entry.Enabled {
			b.WriteString("enable\x00")
		} else {
			b.WriteString("disable\x00")
		}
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
// the digest, merged skills.config rules to serialize atomically into
// config.toml, and newly created link names for rollback. Entries outside the
// Daemon's exact linger-local-<24hex> symlink namespace (including uppercase
// collisions and ordinary files/directories) are never removed. On any error,
// daemon-owned links are cleaned up and all errors (including cleanup errors)
// are joined and returned so callers fail closed.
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
	if catalog.NativeVisibilityErr != nil {
		return codexSkillSyncResult{}, catalog.NativeVisibilityErr
	}
	skillsRoot, err := root.OpenRoot("skills")
	if err != nil {
		return codexSkillSyncResult{}, err
	}
	defer skillsRoot.Close()

	expected := make(map[string]string, len(catalog.ProjectedEnabled))
	expectedByFold := make(map[string]string, len(catalog.ProjectedEnabled))
	linkNameByCanonical := make(map[string]string, len(catalog.ProjectedEnabled))
	for _, skill := range catalog.ProjectedEnabled {
		sum := sha256.Sum256([]byte(skill.Path))
		linkName := codexManagedSkillLinkPrefix + hex.EncodeToString(sum[:12])
		expected[linkName] = filepath.Dir(skill.Path)
		expectedByFold[strings.ToLower(linkName)] = linkName
		linkNameByCanonical[skill.Path] = linkName
	}

	alreadyLinked := make(map[string]bool, len(expected))
	var removeErrs []error
	readErr := forEachRootDirEntryBatched(skillsRoot, skillDirReadBatchSize, func(entry os.DirEntry) error {
		name := entry.Name()
		// Catch case-insensitive slot collisions (e.g. LINGER-LOCAL-<24HEX>)
		// without ever deleting the existing non-managed entry (P1-3).
		if expectedName, collides := expectedByFold[strings.ToLower(name)]; collides && name != expectedName {
			if logger != nil {
				logger.Warn("Preserving colliding entry in Codex skills directory", "entry", name, "slot", expectedName)
			}
			removeErrs = append(removeErrs, fmt.Errorf("projected Skill slot %s collides with existing entry %s", expectedName, name))
			return nil
		}
		if !isManagedCodexSkillLinkName(name) {
			return nil
		}
		linked, linkErr := skillsRoot.Readlink(name)
		if linkErr != nil {
			if logger != nil {
				logger.Warn("Preserving non-symlink entry in Codex skills directory", "entry", name)
			}
			if _, needed := expected[name]; needed {
				removeErrs = append(removeErrs, fmt.Errorf("projected Skill slot %s is occupied by a non-symlink entry", name))
			}
			return nil
		}
		if targetDir, needed := expected[name]; needed && linked == targetDir {
			alreadyLinked[name] = true
			return nil
		}
		if err := skillsRoot.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
			removeErrs = append(removeErrs, fmt.Errorf("remove stale inherited Skill link %s: %w", name, err))
		}
		return nil
	})
	if readErr != nil {
		removeErrs = append(removeErrs, readErr)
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
	var createdLinks []string
	for _, name := range names {
		if alreadyLinked[name] {
			continue
		}
		// Double-check via pinned os.Root before exclusive creation so a
		// case-insensitive alias or concurrent non-symlink entry is never removed.
		if _, statErr := skillsRoot.Lstat(name); statErr == nil {
			return codexSkillSyncResult{}, fmt.Errorf("projected Skill slot %s already occupied by non-managed entry", name)
		} else if !errors.Is(statErr, os.ErrNotExist) {
			return codexSkillSyncResult{}, fmt.Errorf("inspect projected Skill slot %s: %w", name, statErr)
		}
		if err := createExclusiveDirectoryLink(expected[name], filepath.Join(skillsDirPath, name)); err != nil {
			return codexSkillSyncResult{}, fmt.Errorf("create projected Skill link %s: %w", name, err)
		}
		createdLinks = append(createdLinks, name)
	}

	ruleEntries := buildCodexSkillRules(catalog, target, linkNameByCanonical)
	disableConfigs := buildCodexSkillDisableConfigs(ruleEntries)
	rulesDigest := formatCodexRulesDigest(ruleEntries)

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
		SkillDigest:    codexSkillDigest(catalog.ProjectedEnabled, expected, rulesDigest),
		DisableConfigs: disableConfigs,
		CreatedLinks:   createdLinks,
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
