package workspace

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"math/bits"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/pelletier/go-toml/v2"
	"gopkg.in/yaml.v3"
)

const (
	// maxCodexSkillCatalogEntries caps how many enabled Codex Skills are
	// projected into an isolated CODEX_HOME and returned as enabled native
	// entries, aligned with the local-skills wire contract (maxItems: 256).
	maxCodexSkillCatalogEntries = 256
	// MaxCodexSkillScanEntries caps immediate directory entries for shallow
	// skill-root scans (Claude, Harness, plugin version directories, and
	// depth-0 Codex skill roots) so a flat adversarial directory cannot
	// exhaust memory, CPU, or file descriptors.
	MaxCodexSkillScanEntries = 4096
	// maxCodexSkillNestedDirEntries caps raw directory entries streamed from
	// any single nested subdirectory (depth >= 1) during recursive Codex
	// discovery. Regular companion files (assets, scripts, references,
	// fixtures) are discarded immediately per batch instead of buffered.
	maxCodexSkillNestedDirEntries = 16384
	// MaxCodexSkillScanDirs caps total unique physical directories inspected
	// across recursive Codex skill roots and projected-subtree verification
	// (Phase 2 reuses cached directory reads rather than double-counting) so a
	// wide directory tree cannot exhaust file descriptors or CPU.
	MaxCodexSkillScanDirs = 8192
	// MaxCodexSkillTotalScanEntries caps total raw directory entries streamed
	// across recursive Codex skill roots and projected-subtree verification so
	// an asset-heavy skill collection (256+ skills with companion files)
	// succeeds cleanly while adversarial trees remain strictly bounded.
	MaxCodexSkillTotalScanEntries = 65536
	// maxCodexSkillWalkDepth matches Codex CLI 0.179.0's MAX_SCAN_DEPTH (6):
	// depth 0 is the skill root itself and depths 1..6 are discovered.
	// Subdirectories deeper than depth 6 are not scanned natively by Codex CLI.
	maxCodexSkillWalkDepth = 6
	// Codex CLI (0.171.0 / 0.179.0) sorted-BFS per-root discovery limits.
	// Projected CODEX_HOME/skills must keep every selected manifest reachable
	// within these limits so Codex CLI never silently drops a projected Skill.
	codexCLIMaxEntriesPerRoot       = 20000
	codexCLIMaxDirsPerRoot          = 2000
	codexCLIMaxResponseBytesPerRoot = 4 * 1024 * 1024
	// codexCLIEntryOverheadBytes matches Codex CLI's local_file_system
	// per-entry response accounting: len(percent_encoded_file_uri) + 64 bytes.
	codexCLIEntryOverheadBytes = 64
	// maxCodexProjectedSkillRules bounds emitted [[skills.config]] entries in
	// projected config.toml so adversarial symlink fan-in cannot bloat config.
	maxCodexProjectedSkillRules = 4096
	skillDirReadBatchSize       = 256
	maxCodexConfigBytes         = 4 * 1024 * 1024
	maxStandaloneYAMLDepth      = 128
	maxStandaloneYAMLNodes      = 4096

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
	// ErrCodexConfigUnreadable reports that Codex config.toml exists but could
	// not be read or parsed (e.g., EACCES or malformed TOML).
	ErrCodexConfigUnreadable = errors.New("Codex config could not be read")
	// ErrSkillDirectoryUnreadable reports that a local Skill directory exists
	// but could not be opened or read (e.g., EACCES).
	ErrSkillDirectoryUnreadable = errors.New("Skill directory could not be read")
	// ErrCodexNativeVisibilityUnsafe reports that a native-discoverable Skill
	// tree (~/.agents/skills) or projected Skill subtree contains a symlink
	// escaping security boundaries or exceeds the bounded walk depth, so native
	// CLI visibility cannot be safely verified.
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
	dir                     string
	label                   string
	source                  string
	sourcePriority          int
	isNativeRoot            bool
	suppressOnlyNative      bool
	pinnedInfo              os.FileInfo
	requiredContainmentRoot string
}

type codexDiscoveredSkill struct {
	skill               CodexSkill
	graphDir            string
	rootDir             string
	rootLabel           string
	sourcePriority      int
	explicitlyEnabled   bool
	nativeDiscoverable  bool
	directOnDisk        bool
	nameFromDir         bool
	nativeEntryOverflow bool
	nativeEntryPaths    []string
	nativeEntryPathSet  map[string]struct{}
	manifestInfo        os.FileInfo
	dirInfo             os.FileInfo
}

func (s *codexDiscoveredSkill) addNativeEntryPath(candidate string, track bool) {
	if !track || candidate == "" {
		return
	}
	if s.nativeEntryPathSet == nil {
		s.nativeEntryPathSet = make(map[string]struct{}, 1)
	}
	if _, exists := s.nativeEntryPathSet[candidate]; exists {
		return
	}
	if len(s.nativeEntryPaths) >= maxCodexProjectedSkillRules {
		s.nativeEntryOverflow = true
		return
	}
	s.nativeEntryPathSet[candidate] = struct{}{}
	s.nativeEntryPaths = append(s.nativeEntryPaths, candidate)
}

type codexUnprojectedManifest struct {
	canonicalPath       string
	graphDir            string
	nativeEntryOverflow bool
	nativeEntryPaths    []string
	nativeEntryPathSet  map[string]struct{}
	manifestInfo        os.FileInfo
	dirInfo             os.FileInfo
	source              string
	dirName             string
	size                int64
	headSHA             string
	nativeVisible       bool
	directOnDisk        bool
}

func (u *codexUnprojectedManifest) addNativeEntryPath(candidate string, track bool) (added bool) {
	if !track || candidate == "" {
		return false
	}
	if u.nativeEntryPathSet == nil {
		u.nativeEntryPathSet = make(map[string]struct{}, 1)
	}
	if _, exists := u.nativeEntryPathSet[candidate]; exists {
		return false
	}
	if len(u.nativeEntryPaths) >= maxCodexProjectedSkillRules {
		u.nativeEntryOverflow = true
		return true
	}
	u.nativeEntryPathSet[candidate] = struct{}{}
	u.nativeEntryPaths = append(u.nativeEntryPaths, candidate)
	return true
}

type codexSkillCatalog struct {
	ProjectedEnabled      []CodexSkill
	ProjectedRecords      []*codexDiscoveredSkill
	Disabled              []CodexSkill
	Omitted               []CodexSkill
	SuppressedDuplicates  []CodexSkill
	UnprojectedSuppressed []codexUnprojectedManifest
	SuppressedPaths       []string
	AllowedCanonicalRoots []string
	UserRules             []compiledCodexSkillRule
	NativeVisibilityErr   error
	TotalEnabledCount     int
	OmittedCount          int
	DuplicateCount        int
	SkippedInvalidCount   int
	Truncated             bool
}

type codexSkillSyncResult struct {
	SkillDigest      string
	DisableConfigs   []map[string]any
	CreatedLinks     []string
	PinnedSkillsInfo os.FileInfo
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
			if errors.Is(err, ErrCodexConfigLimitExceeded) {
				return nil, err
			}
			return nil, ErrCodexConfigUnreadable
		}
	}
	catalog, err := discoverCodexSkillCatalogFromConfig(sharedHome, userHome, "", nil, false, rawConfig, nil)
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
	dirInfo        os.FileInfo
	walkedDirectly bool
	minDepth       int
}

type skillScanLimitKind uint8

const (
	skillScanLimitNone skillScanLimitKind = iota
	skillScanLimitDirEntries
	skillScanLimitTotalEntries
)

type skillDirScanResult struct {
	dirInfo            os.FileInfo
	entriesRead        int
	nonManifestRegular int
	hasExactManifest   bool
	subdirs            []os.DirEntry
	limitKind          skillScanLimitKind
}

type cachedDirScan struct {
	dirInfo            os.FileInfo
	entriesRead        int
	nonManifestRegular int
	hasExactManifest   bool
	subdirsLoaded      bool
	subdirs            []os.DirEntry
}

type manifestCheckState int

const (
	manifestMissing manifestCheckState = iota
	manifestRegularValid
	manifestUnprojectedRegular
	manifestSymlink
	manifestUnreadable
	manifestInvalid
)

type confinedManifestInspection struct {
	state           manifestCheckState
	info            os.FileInfo
	size            int64
	headSHA         string
	contentSHA      string
	frontmatterOK   bool
	frontmatterName string
	frontmatterDesc string
	nameFromDir     bool
	symlinkStatErr  error
}

// parseCodexSkillFrontmatter validates a Codex SKILL.md manifest using the
// exact structural rules empirically aligned with Codex CLI 0.179.0:
//   - The entire file (frontmatter and body) must be valid UTF-8.
//   - Frontmatter must be delimited by standalone "---" lines (no leading blank
//     line or BOM; inline "---" values and non-delimiter lines like "---end"
//     never close frontmatter).
//   - Frontmatter must decode as a single YAML mapping. When initial decoding
//     or scalar validation fails due to unquoted single-line scalar or flow
//     syntax accepted by Codex CLI (such as unquoted ":" followed by
//     whitespace, flow values like `{a: b}` / `[a: b]`, or invalid values
//     starting with "[", "{", "@", or "`"), a single bounded line-by-line
//     single-quote repair pass aligned with openai/codex's
//     repair_frontmatter_scalar_fields is attempted followed by the full
//     structural validation pipeline.
//   - Both root and metadata mappings reject empty/nil and compound keys
//     (sequence or mapping keys such as "[one, two]: legacy" or "{a: b}: c"),
//     while matching known fields by scalar key Value regardless of YAML tags
//     (e.g. `!custom name`, `!custom description`, `!custom short-description`)
//     and ignoring unknown scalar keys.
//   - Duplicate-key contract (aligned with Codex CLI 0.179.0): duplicate known
//     fields ("name", "description", "metadata", "metadata.short-description")
//     are rejected, whereas duplicate unknown extension fields (e.g. "license",
//     "metadata.version") are ignored and permitted.
//   - Scalar values honor yaml.Node.Style: quoted/block scalars always resolve
//     as strings (even with explicit `!!null "blocked"`), while plain `!!null`
//     values resolve as null only for untagged blanks or standard YAML null
//     literals ("~", "null", "Null", "NULL"), rejecting `!!null invalid`.
//   - "description" must be a non-empty scalar (not null, sequence, or map).
//   - "name" must be a scalar or omitted/null/empty (falling back to the parent
//     directory name), normalized to a single line of 1..64 runes.
//   - Optional "metadata" must be a YAML mapping (or empty plain "metadata:\n");
//     scalars ("metadata: old-format", explicit null/"~"), sequences, and
//     non-scalar "metadata.short-description" values are rejected so invalid
//     manifests cannot displace valid Skills from the 256-entry catalog cap.
func parseCodexSkillFrontmatter(raw []byte, fallbackDirName string) (meta skillFrontmatter, nameFromDir bool, ok bool) {
	name, desc, fromDir, parsedOK := parseCodexSkillFrontmatterContent(raw)
	if !parsedOK {
		return skillFrontmatter{}, false, false
	}
	if fromDir {
		name = collapseSkillWhitespace(fallbackDirName)
		if name == "" || len([]rune(name)) > 64 {
			return skillFrontmatter{}, false, false
		}
	}
	return skillFrontmatter{Name: name, Description: desc}, fromDir, true
}

// parseCodexSkillFrontmatterContent validates and parses SKILL.md frontmatter
// independent of parent directory name so callers can cache parse success and
// failure per physical file without retaining raw manifest bytes in memory.
func parseCodexSkillFrontmatterContent(raw []byte) (name, description string, nameFromDir, ok bool) {
	if !utf8.Valid(raw) {
		return "", "", false, false
	}
	block, ok := extractSkillFrontmatterBlock(raw, false)
	if !ok {
		return "", "", false, false
	}
	if name, desc, fromDir, ok := parseCodexSkillFrontmatterBlockContent(block); ok {
		return name, desc, fromDir, true
	}
	retried, changed := repairCodexFrontmatterScalarFields(block)
	if !changed {
		return "", "", false, false
	}
	return parseCodexSkillFrontmatterBlockContent(retried)
}

func parseCodexSkillFrontmatterBlockContent(block string) (name, description string, nameFromDir, ok bool) {
	mapping, ok := decodeSingleYAMLMapping(block)
	if !ok {
		return "", "", false, false
	}
	lines := splitYAMLLines(block)

	var (
		nameNode        *yaml.Node
		descriptionNode *yaml.Node
		metadataNode    *yaml.Node
		seenName        bool
		seenDescription bool
		seenMetadata    bool
	)
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		keyNode := derefYAMLAlias(mapping.Content[i])
		// Reject empty/nil and compound keys (sequences/mappings) at the root
		// level so invalid manifests fail just like Codex CLI's
		// "expected field identifier" error instead of consuming the 256 cap.
		// Match known fields by scalar Value regardless of custom YAML tags.
		if keyNode == nil || keyNode.Kind != yaml.ScalarNode {
			return "", "", false, false
		}
		valNode := derefYAMLAlias(mapping.Content[i+1])
		switch keyNode.Value {
		case "name":
			if seenName {
				return "", "", false, false
			}
			seenName = true
			nameNode = valNode
		case "description":
			if seenDescription {
				return "", "", false, false
			}
			seenDescription = true
			descriptionNode = valNode
		case "metadata":
			if seenMetadata {
				return "", "", false, false
			}
			seenMetadata = true
			metadataNode = valNode
		}
	}

	if seenMetadata && !validCodexSkillMetadataNode(metadataNode, lines) {
		return "", "", false, false
	}

	description, descOK := codexScalarFieldValue(descriptionNode, lines)
	if !descOK {
		return "", "", false, false
	}
	description = collapseSkillWhitespace(description)
	if description == "" {
		return "", "", false, false
	}
	if runes := []rune(description); len(runes) > 1024 {
		description = string(runes[:1024])
	}

	if seenName {
		parsedName, nameOK := codexOptionalScalarFieldValue(nameNode, lines)
		if !nameOK {
			return "", "", false, false
		}
		name = collapseSkillWhitespace(parsedName)
	}
	if name == "" {
		return "", description, true, true
	}
	if len([]rune(name)) > 64 {
		return "", "", false, false
	}
	return name, description, false, true
}

func resolveCodexManifestFrontmatter(insp confinedManifestInspection, fallbackDirName string) (meta skillFrontmatter, nameFromDir bool, ok bool) {
	if !insp.frontmatterOK {
		return skillFrontmatter{}, false, false
	}
	name := insp.frontmatterName
	fromDir := insp.nameFromDir
	if fromDir {
		name = collapseSkillWhitespace(fallbackDirName)
		if name == "" || len([]rune(name)) > 64 {
			return skillFrontmatter{}, false, false
		}
	}
	return skillFrontmatter{
		Name:        name,
		Description: insp.frontmatterDesc,
	}, fromDir, true
}

// repairCodexFrontmatterScalarFields faithfully mirrors openai/codex's
// repair_frontmatter_scalar_fields single-quote line repairer
// (codex-rs/skills/src/parser.rs): it walks frontmatter lines, tracks raw `|`
// and `>` block scalar indentation, splits on the first `:` followed by
// whitespace, preserves any trailing `#` comment suffix verbatim, and
// single-quotes unquoted scalars containing `:` followed by whitespace or
// invalid flow/indicator-prefixed values ("[", "{", "@", or "`"). Callers
// re-run the complete structural validation pipeline afterward so invalid
// metadata, compound keys, duplicate known fields, valid non-colon flow
// containers, and control characters remain rejected.
func repairCodexFrontmatterScalarFields(frontmatter string) (string, bool) {
	lines := strings.Split(frontmatter, "\n")
	repairedLines := make([]string, 0, len(lines))
	changed := false
	hasBlockScalar := false
	blockScalarIndent := 0

	for _, rawLine := range lines {
		line := strings.TrimSuffix(rawLine, "\r")
		indent := countLeadingSpaces(line)

		if hasBlockScalar {
			if strings.TrimSpace(line) == "" || indent > blockScalarIndent {
				repairedLines = append(repairedLines, line)
				continue
			}
			hasBlockScalar = false
		}

		key, value, ok := strings.Cut(line, ":")
		if !ok || strings.TrimSpace(key) == "" {
			repairedLines = append(repairedLines, line)
			continue
		}
		if value != "" {
			firstValRune, _ := utf8.DecodeRuneInString(value)
			if !unicode.IsSpace(firstValRune) {
				repairedLines = append(repairedLines, line)
				continue
			}
		}

		trimmedStart := strings.TrimLeftFunc(value, unicode.IsSpace)
		leadingWhitespace := value[:len(value)-len(trimmedStart)]
		scalar, comment := splitFrontmatterInlineComment(trimmedStart)
		scalar = strings.TrimRightFunc(scalar, unicode.IsSpace)
		if scalar == "" {
			repairedLines = append(repairedLines, line)
			continue
		}

		firstRune, _ := utf8.DecodeRuneInString(scalar)
		if firstRune == '|' || firstRune == '>' {
			hasBlockScalar = true
			blockScalarIndent = indent
			repairedLines = append(repairedLines, line)
			continue
		}
		if firstRune == '\'' || firstRune == '"' {
			repairedLines = append(repairedLines, line)
			continue
		}

		hasColonSeparator := hasColonFollowedBySpace(scalar)
		invalidFlowLikeScalar := isFlowOrIndicatorStart(firstRune) && !isValidStandaloneYAMLValue(scalar)
		if !hasColonSeparator && !invalidFlowLikeScalar {
			repairedLines = append(repairedLines, line)
			continue
		}

		quotedScalar := "'" + strings.ReplaceAll(scalar, "'", "''") + "'"
		repairedLines = append(repairedLines, key+":"+leadingWhitespace+quotedScalar+comment)
		changed = true
	}

	if !changed {
		return "", false
	}
	return strings.Join(repairedLines, "\n"), true
}

func countLeadingSpaces(line string) int {
	n := 0
	for n < len(line) && line[n] == ' ' {
		n++
	}
	return n
}

func splitFrontmatterInlineComment(trimmedStart string) (scalar, comment string) {
	var prev rune
	hasPrev := false
	for i, r := range trimmedStart {
		if r == '#' && (!hasPrev || unicode.IsSpace(prev)) {
			beforeComment := strings.TrimRightFunc(trimmedStart[:i], unicode.IsSpace)
			return beforeComment, trimmedStart[len(beforeComment):]
		}
		prev = r
		hasPrev = true
	}
	return trimmedStart, ""
}

func hasColonFollowedBySpace(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] == ':' && i+1 < len(s) {
			nextRune, _ := utf8.DecodeRuneInString(s[i+1:])
			if unicode.IsSpace(nextRune) {
				return true
			}
		}
	}
	return false
}

func isFlowOrIndicatorStart(r rune) bool {
	return r == '[' || r == '{' || r == '@' || r == '`'
}

func isValidStandaloneYAMLValue(scalar string) bool {
	dec := yaml.NewDecoder(strings.NewReader(scalar))
	var doc yaml.Node
	if err := dec.Decode(&doc); err != nil {
		return false
	}
	var extra yaml.Node
	if !errors.Is(dec.Decode(&extra), io.EOF) {
		return false
	}
	validator := standaloneYAMLValidator{
		lines:  splitYAMLLines(scalar),
		active: make(map[*yaml.Node]bool),
	}
	_, ok := validator.canonicalKey(&doc, 0)
	return ok
}

type standaloneYAMLValidator struct {
	lines   []string
	visited int
	active  map[*yaml.Node]bool
}

func (v *standaloneYAMLValidator) canonicalKey(node *yaml.Node, depth int) (string, bool) {
	if node == nil || depth > maxStandaloneYAMLDepth {
		return "", false
	}
	v.visited++
	if v.visited > maxStandaloneYAMLNodes {
		return "", false
	}
	switch node.Kind {
	case yaml.AliasNode:
		if node.Alias == nil || v.active[node.Alias] {
			return "", false
		}
		v.active[node.Alias] = true
		key, ok := v.canonicalKey(node.Alias, depth+1)
		delete(v.active, node.Alias)
		return key, ok
	case yaml.DocumentNode:
		if len(node.Content) != 1 {
			return "", false
		}
		return v.canonicalKey(node.Content[0], depth+1)
	case yaml.ScalarNode:
		return v.canonicalScalarKey(node)
	case yaml.SequenceNode:
		parts := make([]string, 0, len(node.Content))
		for _, child := range node.Content {
			part, ok := v.canonicalKey(child, depth+1)
			if !ok {
				return "", false
			}
			parts = append(parts, encodeCanonicalLen(part))
		}
		seqKey := "seq:[" + strings.Join(parts, ",") + "]"
		return v.wrapNodeTag(node, seqKey), true
	case yaml.MappingNode:
		if len(node.Content)%2 != 0 {
			return "", false
		}
		seenKeys := make(map[string]struct{}, len(node.Content)/2)
		entries := make([]string, 0, len(node.Content)/2)
		for i := 0; i+1 < len(node.Content); i += 2 {
			k, ok := v.canonicalKey(node.Content[i], depth+1)
			if !ok {
				return "", false
			}
			if _, dup := seenKeys[k]; dup {
				return "", false
			}
			seenKeys[k] = struct{}{}
			val, ok := v.canonicalKey(node.Content[i+1], depth+1)
			if !ok {
				return "", false
			}
			entries = append(entries, encodeCanonicalLen(k)+encodeCanonicalLen(val))
		}
		sort.Strings(entries)
		mapKey := "map:{" + strings.Join(entries, ",") + "}"
		return v.wrapNodeTag(node, mapKey), true
	default:
		return "", false
	}
}

func isLocalYAMLTag(tag string) bool {
	return strings.HasPrefix(tag, "!") && !strings.HasPrefix(tag, "!!")
}

func (v *standaloneYAMLValidator) wrapNodeTag(node *yaml.Node, inner string) string {
	if node.Style&yaml.TaggedStyle != 0 {
		if isLocalYAMLTag(node.ShortTag()) {
			return wrapCanonicalTag(node.ShortTag(), inner)
		}
		return inner
	}
	if hasYAMLNonSpecificBangTag(node, v.lines) {
		return wrapCanonicalTag("!", inner)
	}
	return inner
}

func (v *standaloneYAMLValidator) canonicalScalarKey(node *yaml.Node) (string, bool) {
	if node.Style&yaml.TaggedStyle != 0 {
		tag := node.ShortTag()
		switch tag {
		case "!!null":
			if !isYAMLPlainNullLiteral(node.Value) {
				return "", false
			}
			return "null", true
		case "!!bool":
			b, ok := parseYAML12Bool(node.Value)
			if !ok {
				return "", false
			}
			return canonicalBoolKey(b), true
		case "!!int":
			key, kind, _ := classifyYAML12Int(node.Value)
			if kind != yamlIntFits64 {
				return "", false
			}
			return key, true
		case "!!float":
			return parseYAML12FloatCanonical(node.Value)
		case "!!str":
			return canonicalStringKey(node.Value), true
		default:
			if isLocalYAMLTag(tag) {
				inner, ok := canonicalUntaggedScalarKey(node)
				if !ok {
					return "", false
				}
				return wrapCanonicalTag(tag, inner), true
			}
			// Non-Core-Schema global tags (e.g. !!binary, !!timestamp, !!map,
			// !!seq, !<custom:uri>) deserialize as plain Value::String in
			// serde_yaml::Value.
			return canonicalStringKey(node.Value), true
		}
	}
	inner, ok := canonicalUntaggedScalarKey(node)
	if !ok {
		return "", false
	}
	if hasYAMLNonSpecificBangTag(node, v.lines) {
		return wrapCanonicalTag("!", inner), true
	}
	return inner, true
}

func canonicalUntaggedScalarKey(node *yaml.Node) (string, bool) {
	if isQuotedOrBlockScalarStyle(node.Style) {
		return canonicalStringKey(node.Value), true
	}
	if node.Value == "" || isYAMLPlainNullLiteral(node.Value) {
		return "null", true
	}
	if b, ok := parseYAML12Bool(node.Value); ok {
		return canonicalBoolKey(b), true
	}
	intKey, intKind, intBase := classifyYAML12Int(node.Value)
	switch intKind {
	case yamlIntFits64:
		return intKey, true
	case yamlIntFits128Only:
		// serde_yaml parses integers in (u64::MAX, u128::MAX] and
		// [i128::MIN, i64::MIN) via visit_u128/visit_i128, which
		// serde_yaml::Value rejects.
		return "", false
	case yamlIntOverflows128:
		if intBase == 10 {
			if floatKey, ok := parseYAML12FloatCanonical(node.Value); ok {
				return floatKey, true
			}
		}
		return canonicalStringKey(node.Value), true
	}
	if isPlainYAML12FloatCandidate(node.Value) {
		if floatKey, ok := parseYAML12FloatCanonical(node.Value); ok {
			return floatKey, true
		}
	}
	return canonicalStringKey(node.Value), true
}

func isPlainYAML12FloatCandidate(s string) bool {
	return strings.ContainsAny(s, ".eE")
}

func encodeCanonicalLen(s string) string {
	return strconv.Itoa(len(s)) + ":" + s
}

func canonicalStringKey(s string) string {
	return "str:" + encodeCanonicalLen(s)
}

func canonicalBoolKey(b bool) string {
	if b {
		return "bool:true"
	}
	return "bool:false"
}

func wrapCanonicalTag(tag, inner string) string {
	return "tag:" + encodeCanonicalLen(tag) + ":" + inner
}

func parseYAML12Bool(s string) (bool, bool) {
	switch s {
	case "true", "True", "TRUE":
		return true, true
	case "false", "False", "FALSE":
		return false, true
	default:
		return false, false
	}
}

type yamlIntClassification uint8

const (
	yamlIntNone yamlIntClassification = iota
	yamlIntFits64
	yamlIntFits128Only
	yamlIntOverflows128
)

func classifyYAML12Int(s string) (key string, kind yamlIntClassification, base int) {
	if s == "" {
		return "", yamlIntNone, 0
	}
	neg := false
	rest := s
	switch rest[0] {
	case '+':
		rest = rest[1:]
	case '-':
		neg = true
		rest = rest[1:]
	}
	if rest == "" {
		return "", yamlIntNone, 0
	}
	base = 10
	digits := rest
	switch {
	case strings.HasPrefix(rest, "0x"):
		base = 16
		digits = rest[2:]
	case strings.HasPrefix(rest, "0o"):
		base = 8
		digits = rest[2:]
	case strings.HasPrefix(rest, "0b"):
		base = 2
		digits = rest[2:]
	default:
		if len(rest) > 1 && rest[0] == '0' {
			return "", yamlIntNone, 0
		}
	}
	if digits == "" {
		return "", yamlIntNone, 0
	}
	for i := 0; i < len(digits); i++ {
		if _, valid := asciiBaseDigitValue(digits[i], base); !valid {
			return "", yamlIntNone, 0
		}
	}
	hi, lo, fitsU128 := parseUnsigned128(digits, uint64(base))
	if !fitsU128 {
		return "", yamlIntOverflows128, base
	}
	if neg {
		if hi == 0 && lo == 0 {
			return "int:pos:0", yamlIntFits64, base
		}
		const maxInt64Abs = uint64(1) << 63
		if hi == 0 && lo <= maxInt64Abs {
			if lo == maxInt64Abs {
				return "int:neg:-9223372036854775808", yamlIntFits64, base
			}
			return "int:neg:" + strconv.FormatInt(-int64(lo), 10), yamlIntFits64, base
		}
		const maxInt128Hi = uint64(1) << 63
		if hi < maxInt128Hi || (hi == maxInt128Hi && lo == 0) {
			return "", yamlIntFits128Only, base
		}
		return "", yamlIntOverflows128, base
	}
	if hi == 0 {
		return "int:pos:" + strconv.FormatUint(lo, 10), yamlIntFits64, base
	}
	return "", yamlIntFits128Only, base
}

func parseUnsigned128(digits string, base uint64) (hi, lo uint64, ok bool) {
	for i := 0; i < len(digits); i++ {
		d, valid := asciiBaseDigitValue(digits[i], int(base))
		if !valid {
			return 0, 0, false
		}
		mHi1, mLo := bits.Mul64(lo, base)
		mHi2, hiProd := bits.Mul64(hi, base)
		if mHi2 != 0 {
			return 0, 0, false
		}
		newLo, carry1 := bits.Add64(mLo, uint64(d), 0)
		newHi, carry2 := bits.Add64(hiProd, mHi1, carry1)
		if carry2 != 0 {
			return 0, 0, false
		}
		hi, lo = newHi, newLo
	}
	return hi, lo, true
}

func asciiBaseDigitValue(ch byte, base int) (byte, bool) {
	var v byte
	switch {
	case ch >= '0' && ch <= '9':
		v = ch - '0'
	case ch >= 'a' && ch <= 'f':
		v = ch - 'a' + 10
	case ch >= 'A' && ch <= 'F':
		v = ch - 'A' + 10
	default:
		return 0, false
	}
	if int(v) >= base {
		return 0, false
	}
	return v, true
}

func parseYAML12FloatCanonical(s string) (string, bool) {
	switch s {
	case ".inf", "+.inf", ".Inf", "+.Inf", ".INF", "+.INF":
		return "float:+inf", true
	case "-.inf", "-.Inf", "-.INF":
		return "float:-inf", true
	case ".nan", ".NaN", ".NAN":
		return "float:nan", true
	}
	if !isStrictASCIIDecimalFloat(s) {
		return "", false
	}
	f, err := strconv.ParseFloat(s, 64)
	if (err != nil && !(errors.Is(err, strconv.ErrRange) && f == 0)) || math.IsNaN(f) || math.IsInf(f, 0) {
		return "", false
	}
	if f == 0 {
		return "float:0", true
	}
	return "float:" + strconv.FormatUint(math.Float64bits(f), 16), true
}

func isStrictASCIIDecimalFloat(s string) bool {
	if s == "" {
		return false
	}
	i := 0
	if s[i] == '+' || s[i] == '-' {
		i++
	}
	intStart := i
	for i < len(s) && s[i] >= '0' && s[i] <= '9' {
		i++
	}
	hasInt := i > intStart
	hasFrac := false
	if i < len(s) && s[i] == '.' {
		i++
		fracStart := i
		for i < len(s) && s[i] >= '0' && s[i] <= '9' {
			i++
		}
		hasFrac = i > fracStart
	}
	if !hasInt && !hasFrac {
		return false
	}
	if i < len(s) && (s[i] == 'e' || s[i] == 'E') {
		i++
		if i < len(s) && (s[i] == '+' || s[i] == '-') {
			i++
		}
		expStart := i
		for i < len(s) && s[i] >= '0' && s[i] <= '9' {
			i++
		}
		if i == expStart {
			return false
		}
	}
	return i == len(s)
}

// splitYAMLLines splits YAML text into 0-indexed lines matching gopkg.in/yaml.v3's
// lexical line-break accounting (CRLF as a single break, LF, bare CR, NEL
// U+0085, LS U+2028, and PS U+2029) while preserving all empty lines so
// yaml.Node (Line, Column) coordinates map accurately to source slices.
func splitYAMLLines(s string) []string {
	var lines []string
	start := 0
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		switch r {
		case '\r':
			lines = append(lines, s[start:i])
			i += size
			if i < len(s) && s[i] == '\n' {
				i++
			}
			start = i
		case '\n', '\u0085', '\u2028', '\u2029':
			lines = append(lines, s[start:i])
			i += size
			start = i
		default:
			i += size
		}
	}
	lines = append(lines, s[start:])
	return lines
}

// stripUnquotedYAMLComment strips an inline YAML comment from an unquoted plain
// scalar or node prefix line; only '#' at index 0 or immediately following
// space/tab starts a YAML comment.
func stripUnquotedYAMLComment(raw string) string {
	for i := 0; i < len(raw); i++ {
		if raw[i] == '#' && (i == 0 || raw[i-1] == ' ' || raw[i-1] == '\t') {
			return strings.TrimRight(raw[:i], " \t")
		}
	}
	return strings.TrimRight(raw, " \t")
}

func decodeSingleYAMLMapping(block string) (*yaml.Node, bool) {
	dec := yaml.NewDecoder(strings.NewReader(block))
	var doc yaml.Node
	if err := dec.Decode(&doc); err != nil {
		return nil, false
	}
	var extra yaml.Node
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return nil, false
	}
	if doc.Kind != yaml.DocumentNode || len(doc.Content) != 1 {
		return nil, false
	}
	root := derefYAMLAlias(doc.Content[0])
	if root == nil || root.Kind != yaml.MappingNode {
		return nil, false
	}
	return root, true
}

func derefYAMLAlias(node *yaml.Node) *yaml.Node {
	for range 16 {
		if node == nil || node.Kind != yaml.AliasNode {
			return node
		}
		node = node.Alias
	}
	return nil
}

func isQuotedOrBlockScalarStyle(style yaml.Style) bool {
	return style&(yaml.DoubleQuotedStyle|yaml.SingleQuotedStyle|yaml.LiteralStyle|yaml.FoldedStyle) != 0
}

func isYAMLPlainNullLiteral(value string) bool {
	return value == "~" || value == "null" || value == "Null" || value == "NULL"
}

// hasYAMLNonSpecificBangTag reports whether node starts with a standalone YAML
// non-specific tag "!" (forcing literal string resolution for plain scalars
// like `! null` or `! ~`, including across anchors/aliases and arbitrary blank
// or comment lines such as `ref: &a\n  # one\n  # two\n  ! null`), which
// gopkg.in/yaml.v3 drops into Tag == "!!null" with Style == 0.
func hasYAMLNonSpecificBangTag(node *yaml.Node, lines []string) bool {
	if node == nil || node.Line <= 0 || node.Column <= 0 || node.Line > len(lines) {
		return false
	}
	lineIdx := node.Line - 1
	runes := []rune(lines[lineIdx])
	colIdx := node.Column - 1
	if colIdx < 0 || colIdx >= len(runes) {
		return false
	}
	allowNextLine := node.Kind != yaml.ScalarNode || node.Value != ""
	rest := stripUnquotedYAMLComment(string(runes[colIdx:]))
	seenAnchor := false
	for {
		rest = strings.TrimLeft(rest, " \t")
		if rest == "" {
			if !allowNextLine {
				return false
			}
			lineIdx++
			if lineIdx >= len(lines) {
				return false
			}
			rest = stripUnquotedYAMLComment(lines[lineIdx])
			continue
		}
		if rest[0] == '!' {
			return len(rest) == 1 || rest[1] == ' ' || rest[1] == '\t'
		}
		if rest[0] == '&' && !seenAnchor {
			seenAnchor = true
			end := 1
			for end < len(rest) && !isYAMLAnchorDelimiter(rest[end]) {
				end++
			}
			if end == 1 {
				return false
			}
			rest = rest[end:]
			continue
		}
		return false
	}
}

func isYAMLAnchorDelimiter(ch byte) bool {
	switch ch {
	case ' ', '\t', ',', '[', ']', '{', '}':
		return true
	default:
		return false
	}
}

// classifyCodexScalarNode evaluates a YAML scalar value using Codex CLI
// (serde_yaml) semantics: quoted and block scalars always resolve as strings
// even when tagged `!!null` (e.g. `!!null "blocked"` -> "blocked"); standalone
// non-specific `!` forces literal string resolution (e.g. `! null` -> "null",
// `! ~` -> "~", including via YAML aliases); plain `!!null` scalars without `!`
// resolve as null only for an untagged blank value or standard YAML plain null
// literal ("~", "null", "Null", "NULL"), rejecting `!!null invalid` or explicit
// blank `!!null`.
func classifyCodexScalarNode(node *yaml.Node, lines []string) (value string, isNull bool, ok bool) {
	if node == nil || node.Kind != yaml.ScalarNode {
		return "", false, false
	}
	if isQuotedOrBlockScalarStyle(node.Style) {
		return node.Value, false, true
	}
	if node.ShortTag() == "!!null" {
		if node.Style&yaml.TaggedStyle == 0 && node.Value != "" && hasYAMLNonSpecificBangTag(node, lines) {
			return node.Value, false, true
		}
		if node.Style&yaml.TaggedStyle == 0 && node.Value == "" {
			return "", true, true
		}
		if isYAMLPlainNullLiteral(node.Value) {
			return "", true, true
		}
		return "", false, false
	}
	return node.Value, false, true
}

func codexScalarFieldValue(node *yaml.Node, lines []string) (string, bool) {
	value, isNull, ok := classifyCodexScalarNode(node, lines)
	if !ok || isNull {
		return "", false
	}
	return value, true
}

func codexOptionalScalarFieldValue(node *yaml.Node, lines []string) (string, bool) {
	value, isNull, ok := classifyCodexScalarNode(node, lines)
	if !ok {
		return "", false
	}
	if isNull {
		return "", true
	}
	return value, true
}

// validCodexSkillMetadataNode validates the optional frontmatter "metadata"
// mapping using Codex CLI 0.179.0's struct rules: empty plain scalars (with any
// tag, e.g. `metadata:`, `metadata: !custom`, `metadata: !!str`, `metadata: !!null`,
// `metadata: !`) default to empty metadata, while quoted/block empty strings,
// explicit null/`~`, non-empty scalars, and sequences are rejected. Mapping
// keys reject empty/nil and compound keys, reject duplicate `short-description`
// keys (matched by scalar Value regardless of custom tags), and ignore unknown
// extension metadata keys (including duplicates).
func validCodexSkillMetadataNode(node *yaml.Node, lines []string) bool {
	if node == nil {
		return false
	}
	if node.Kind == yaml.ScalarNode && !isQuotedOrBlockScalarStyle(node.Style) && node.Value == "" {
		return true
	}
	if node.Kind != yaml.MappingNode {
		return false
	}
	seenShortDesc := false
	for i := 0; i+1 < len(node.Content); i += 2 {
		keyNode := derefYAMLAlias(node.Content[i])
		if keyNode == nil || keyNode.Kind != yaml.ScalarNode {
			return false
		}
		if keyNode.Value != "short-description" {
			continue
		}
		if seenShortDesc {
			return false
		}
		seenShortDesc = true
		valNode := derefYAMLAlias(node.Content[i+1])
		if _, ok := codexOptionalScalarFieldValue(valNode, lines); !ok {
			return false
		}
	}
	return true
}

type codexSkillTestHooks struct {
	resolveDirEntryLinkTarget func(entryPath string, info os.FileInfo) (string, error)
	resolveRealDirPath        func(path string) (string, error)
	onAfterPhase1             func()
	onAfterPluginResolve      func()
	onBeforePreservedAudit    func()
	onBeforePublishConfig     func()
	onManifestParse           func()
	injectManifestReadErr     func(canonicalDir string) error
}

// inspectConfinedManifestCached reads and parses a regular SKILL.md inside
// canonicalDir using a single non-blocking pinned directory FD and relative
// O_NOFOLLOW|O_NONBLOCK open (openat on Unix). Parsed metadata (both valid and
// invalid) is cached by physical file identity validated against the opened
// file's fstat metadata (SameFile, ModTime, Size, Mode), without retaining raw
// manifest bytes or invalid long names in memory. Any non-ENOENT low-level I/O
// or permission error returns manifestUnreadable so callers fail closed.
func inspectConfinedManifestCached(canonicalDir string, cache map[fileIdentityKey][]confinedManifestInspection, hooks *codexSkillTestHooks) confinedManifestInspection {
	dir, err := openPinnedDir(canonicalDir, nil)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || isNotDirError(err) {
			return confinedManifestInspection{state: manifestMissing}
		}
		return confinedManifestInspection{state: manifestUnreadable}
	}
	defer dir.Close()

	if hooks != nil && hooks.injectManifestReadErr != nil {
		if injected := hooks.injectManifestReadErr(canonicalDir); injected != nil {
			if errors.Is(injected, os.ErrNotExist) {
				return confinedManifestInspection{state: manifestMissing}
			}
			return confinedManifestInspection{state: manifestUnreadable}
		}
	}

	file, statInfo, isSymlink, openErr := dir.openChildRegularNoFollow("SKILL.md")
	if isSymlink {
		_, targetErr := os.Stat(filepath.Join(canonicalDir, "SKILL.md"))
		return confinedManifestInspection{
			state:          manifestSymlink,
			info:           statInfo,
			symlinkStatErr: targetErr,
		}
	}
	if openErr != nil {
		if errors.Is(openErr, os.ErrNotExist) {
			return confinedManifestInspection{state: manifestMissing}
		}
		return confinedManifestInspection{state: manifestUnreadable}
	}
	if file == nil {
		return confinedManifestInspection{state: manifestInvalid, info: statInfo}
	}
	defer file.Close()

	manifestPath := filepath.Join(canonicalDir, "SKILL.md")
	fileKey := fileIdentityKeyOf(statInfo, manifestPath)
	if cache != nil {
		for _, prior := range cache[fileKey] {
			if sameFileCacheState(prior.info, statInfo) {
				return prior
			}
		}
	}

	raw, err := io.ReadAll(io.LimitReader(file, 64*1024+1))
	if err != nil {
		return confinedManifestInspection{state: manifestUnreadable}
	}
	head := raw
	if len(head) > 64*1024 {
		head = head[:64*1024]
	}
	headSum := sha256.Sum256(head)
	headSHA := hex.EncodeToString(headSum[:])

	var result confinedManifestInspection
	if statInfo.Size() > 64*1024 || len(raw) > 64*1024 {
		result = confinedManifestInspection{
			state:   manifestUnprojectedRegular,
			info:    statInfo,
			size:    statInfo.Size(),
			headSHA: headSHA,
		}
	} else {
		if hooks != nil && hooks.onManifestParse != nil {
			hooks.onManifestParse()
		}
		fmName, fmDesc, fromDir, fmOK := parseCodexSkillFrontmatterContent(raw)
		result = confinedManifestInspection{
			state:           manifestRegularValid,
			info:            statInfo,
			size:            statInfo.Size(),
			headSHA:         headSHA,
			contentSHA:      headSHA,
			frontmatterOK:   fmOK,
			frontmatterName: fmName,
			frontmatterDesc: fmDesc,
			nameFromDir:     fromDir,
		}
	}
	if cache != nil {
		cache[fileKey] = append(cache[fileKey], result)
	}
	return result
}

// hasProjectRootMarker reports whether dir contains any valid marker listed in
// markers. When requireGitHead is true (matching .codex config root detection
// in codex-rs/config/src/loader/mod.rs), a ".git" directory must contain
// stat-able HEAD metadata while a ".git" regular file (or symlink to one) is
// valid. When requireGitHead is false (matching .agents/skills repo root
// discovery in codex-rs/ext/skills/src/host_roots.rs), any stat-able ".git"
// entry suffices (including an empty ".git" directory).
func hasProjectRootMarker(dir string, markers []string, requireGitHead bool) (found, permErr bool) {
	for _, marker := range markers {
		marker = strings.TrimSpace(marker)
		if marker == "" {
			continue
		}
		candidate := filepath.Join(dir, marker)
		if marker == ".git" && requireGitHead {
			info, err := os.Stat(candidate)
			if isPermissionError(err) {
				return false, true
			}
			if err != nil {
				continue
			}
			if info.Mode().IsRegular() {
				return true, false
			}
			if info.IsDir() {
				if _, headErr := os.Stat(filepath.Join(candidate, "HEAD")); headErr == nil {
					return true, false
				} else if isPermissionError(headErr) {
					return false, true
				}
			}
			continue
		}
		if _, err := os.Stat(candidate); err == nil {
			return true, false
		} else if isPermissionError(err) {
			return false, true
		}
	}
	return false, false
}

// collectProjectRootAncestors walks upward from cleanCwd using markers and
// returns ancestor directories strictly above cleanCwd up to and including the
// enclosing project root (empty if no enclosing marker exists).
func collectProjectRootAncestors(cleanCwd string, markers []string, requireGitHead bool) ([]string, error) {
	if cleanCwd == "" || len(markers) == 0 {
		return nil, nil
	}
	var candidates []string
	cur := cleanCwd
	for {
		found, permErr := hasProjectRootMarker(cur, markers, requireGitHead)
		if permErr {
			return nil, ErrSkillDirectoryUnreadable
		}
		if cur != cleanCwd {
			candidates = append(candidates, cur)
		}
		if found {
			return candidates, nil
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return nil, nil
		}
		cur = parent
	}
}

// isAnchorRepoSkillsVisible reports whether Codex CLI will scan
// <anchorDir>/.codex/skills as a scope=repo root for workingDir under the
// effective project_root_markers list. When markers is empty (matching
// production CodexAppServerArgs --config project_root_markers=[]), only
// workingDir itself is checked.
func isAnchorRepoSkillsVisible(anchorDir, workingDir string, markers []string) bool {
	workingDir = strings.TrimSpace(workingDir)
	anchorDir = strings.TrimSpace(anchorDir)
	if workingDir == "" || anchorDir == "" {
		return false
	}
	cleanAnchor := filepath.Clean(anchorDir)
	if resolved, err := resolveRealDirPath(anchorDir); err == nil && resolved != "" {
		cleanAnchor = filepath.Clean(resolved)
	}
	cleanCwd := filepath.Clean(workingDir)
	if resolved, err := resolveRealDirPath(workingDir); err == nil && resolved != "" {
		cleanCwd = filepath.Clean(resolved)
	}
	anchorInfo, anchorErr := os.Stat(cleanAnchor)
	cwdInfo, cwdErr := os.Stat(cleanCwd)
	if (anchorErr == nil && cwdErr == nil && os.SameFile(anchorInfo, cwdInfo)) || cleanCwd == cleanAnchor {
		return true
	}
	if len(markers) == 0 {
		return false
	}
	if !isWithinOrEqualCanonicalRoot(cleanAnchor, cleanCwd) {
		return false
	}

	// Walk upward from workingDir to cleanAnchor. A closer valid project root
	// marker strictly below cleanAnchor stops Codex CLI before cleanAnchor.
	cur := cleanCwd
	for {
		if curInfo, statErr := os.Stat(cur); (statErr == nil && anchorErr == nil && os.SameFile(curInfo, anchorInfo)) || cur == cleanAnchor {
			break
		}
		found, permErr := hasProjectRootMarker(cur, markers, true)
		if permErr {
			return true
		}
		if found {
			return false
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}

	// At cleanAnchor and any ancestor above it: if cleanAnchor or an enclosing
	// ancestor has a valid project root marker, Codex CLI walks through
	// cleanAnchor and scans cleanAnchor/.codex/skills as scope=repo.
	cur = cleanAnchor
	for {
		found, permErr := hasProjectRootMarker(cur, markers, true)
		if found || permErr {
			return true
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}
}

func resolveCodexAnchorForSharedHome(sharedHome, userHome string) string {
	sharedHome = strings.TrimSpace(sharedHome)
	if sharedHome == "" {
		return ""
	}
	cleanShared := filepath.Clean(sharedHome)
	if userHome != "" {
		defaultCodexHome := filepath.Join(filepath.Clean(userHome), ".codex")
		if cleanShared == defaultCodexHome {
			return filepath.Clean(userHome)
		}
		if sharedInfo, err1 := os.Stat(cleanShared); err1 == nil {
			if defaultInfo, err2 := os.Stat(defaultCodexHome); err2 == nil && os.SameFile(sharedInfo, defaultInfo) {
				return filepath.Clean(userHome)
			}
		}
	}
	if filepath.Base(cleanShared) == ".codex" {
		return filepath.Dir(cleanShared)
	}
	return ""
}

func discoverCodexSkillCatalogFromConfig(
	sharedHome, userHome, workingDir string,
	projectRootMarkersOverride []string,
	forProjection bool,
	rawConfig []byte,
	hooks *codexSkillTestHooks,
) (codexSkillCatalog, error) {
	if int64(len(rawConfig)) > maxCodexConfigBytes {
		return codexSkillCatalog{}, ErrCodexConfigLimitExceeded
	}
	var config struct {
		ProjectRootMarkers *[]string `toml:"project_root_markers"`
		Skills             struct {
			Config []codexSkillConfigEntry
		}
		Plugins map[string]struct{ Enabled bool }
	}
	if len(rawConfig) > 0 {
		if err := toml.Unmarshal(rawConfig, &config); err != nil {
			return codexSkillCatalog{}, ErrCodexConfigUnreadable
		}
	}

	effectiveProjectRootMarkers := []string{".git"}
	if projectRootMarkersOverride != nil {
		effectiveProjectRootMarkers = projectRootMarkersOverride
	} else if config.ProjectRootMarkers != nil {
		effectiveProjectRootMarkers = *config.ProjectRootMarkers
	}

	resolveEntryLink := resolveDirEntryLinkTarget
	if hooks != nil && hooks.resolveDirEntryLinkTarget != nil {
		resolveEntryLink = hooks.resolveDirEntryLinkTarget
	}
	resolveRealDir := resolveRealDirPath
	if hooks != nil && hooks.resolveRealDirPath != nil {
		resolveRealDir = hooks.resolveRealDirPath
	}

	rules, rulesErr := compileCodexSkillRules(config.Skills.Config, sharedHome, userHome)
	if rulesErr != nil {
		return codexSkillCatalog{}, rulesErr
	}

	var (
		roots                    []codexSkillRoot
		canonicalUserSkills      string
		canonicalHomeCodexSkills string
		homeCodexSkillsDir       string
	)
	if userHome != "" {
		userSkillsDir := filepath.Join(userHome, ".agents", "skills")
		if resolved, err := resolveRealDir(userSkillsDir); err == nil {
			canonicalUserSkills = filepath.Clean(resolved)
		}
		homeCodexSkillsDir = filepath.Join(userHome, ".codex", "skills")
		roots = append(roots, codexSkillRoot{
			dir:            userSkillsDir,
			label:          "~/.agents/skills",
			source:         "user",
			sourcePriority: codexSourcePriorityUser,
			isNativeRoot:   true,
		})
	}
	if sharedHome != "" {
		codexRootLabel := "$CODEX_HOME/skills"
		if userHome != "" && filepath.Clean(sharedHome) == filepath.Clean(filepath.Join(userHome, ".codex")) {
			codexRootLabel = "~/.codex/skills"
		}
		anchor := resolveCodexAnchorForSharedHome(sharedHome, userHome)
		roots = append(roots, codexSkillRoot{
			dir:            filepath.Join(sharedHome, "skills"),
			label:          codexRootLabel,
			source:         "codex",
			sourcePriority: codexSourcePriorityCodex,
			isNativeRoot:   isAnchorRepoSkillsVisible(anchor, workingDir, effectiveProjectRootMarkers),
		})
	}

	scannedDirs := 0
	totalScannedEntries := 0
	pluginNames := make([]string, 0, len(config.Plugins))
	for name, p := range config.Plugins {
		if p.Enabled {
			pluginNames = append(pluginNames, name)
		}
	}
	sort.Strings(pluginNames)

	// Strictly resolve plugins/cache before scanning any enabled plugin (P1-1):
	// skip only when plugins/cache is confirmed absent (os.ErrNotExist); any
	// other final-path failure fails closed instead of bypassing containment.
	var canonicalPluginsCache string
	if sharedHome != "" && len(pluginNames) > 0 {
		pluginsCacheDir := filepath.Join(sharedHome, "plugins", "cache")
		resolved, err := resolveRealDir(pluginsCacheDir)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				if _, statErr := os.Stat(pluginsCacheDir); statErr == nil || !errors.Is(statErr, os.ErrNotExist) {
					return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
				}
			} else {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
		} else if resolved == "" {
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		} else {
			canonicalPluginsCache = filepath.Clean(resolved)
		}
	}
	if canonicalPluginsCache != "" {
		for _, name := range pluginNames {
			parts := strings.Split(name, "@")
			if len(parts) != 2 || !safeSkillComponent(parts[0]) || !safeSkillComponent(parts[1]) {
				continue
			}
			pluginDir := filepath.Join(sharedHome, "plugins", "cache", parts[1], parts[0])
			resolvedPluginDir, resolveErr := resolveRealDir(pluginDir)
			if resolveErr != nil {
				if errors.Is(resolveErr, os.ErrNotExist) {
					if _, statErr := os.Stat(pluginDir); statErr == nil || !errors.Is(statErr, os.ErrNotExist) {
						return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
					}
					continue
				}
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
			resolvedPluginDir = filepath.Clean(resolvedPluginDir)
			if !isWithinAnyCanonicalRoot([]string{canonicalPluginsCache}, resolvedPluginDir) {
				continue
			}
			scannedDirs++
			if scannedDirs > MaxCodexSkillScanDirs {
				return codexSkillCatalog{}, formatSkillScanDirLimitErr("Codex plugin cache")
			}
			remainingTotal := MaxCodexSkillTotalScanEntries - totalScannedEntries
			versionCap := min(MaxCodexSkillScanEntries, remainingTotal)
			versions, exceeded, err := readBoundedDirEntries(resolvedPluginDir, versionCap)
			if err != nil {
				return codexSkillCatalog{}, err
			}
			if exceeded {
				if remainingTotal < MaxCodexSkillScanEntries {
					return codexSkillCatalog{}, formatSkillScanTotalEntriesLimitErr("Codex plugin cache")
				}
				return codexSkillCatalog{}, formatSkillScanEntriesLimitErr(MaxCodexSkillScanEntries, "Codex plugin cache")
			}
			totalScannedEntries += len(versions)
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
				if strings.HasPrefix(version.Name(), ".") || !version.IsDir() || version.Type()&os.ModeSymlink != 0 || version.Type()&os.ModeIrregular != 0 {
					continue
				}
				candidateSkillsDir := filepath.Join(resolvedPluginDir, version.Name(), "skills")
				resolvedSkillsDir, err := resolveRealDir(candidateSkillsDir)
				if err != nil {
					if errors.Is(err, os.ErrNotExist) {
						if _, statErr := os.Stat(candidateSkillsDir); statErr == nil || !errors.Is(statErr, os.ErrNotExist) {
							return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
						}
						break
					}
					return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
				}
				resolvedSkillsDir = filepath.Clean(resolvedSkillsDir)
				if !isWithinAnyCanonicalRoot([]string{canonicalPluginsCache}, resolvedSkillsDir) {
					break
				}
				skillsInfo, statErr := os.Stat(resolvedSkillsDir)
				if statErr != nil || !skillsInfo.IsDir() {
					return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
				}
				roots = append(roots, codexSkillRoot{
					dir:                     resolvedSkillsDir,
					label:                   "Codex plugin skills",
					source:                  parts[0],
					sourcePriority:          codexSourcePriorityPlugin,
					pinnedInfo:              skillsInfo,
					requiredContainmentRoot: canonicalPluginsCache,
				})
				break
			}
		}
	}
	if hooks != nil && hooks.onAfterPluginResolve != nil {
		hooks.onAfterPluginResolve()
	}

	// Unify canonical directory paths by physical identity (dev+ino on Unix,
	// normalized path on Windows, always verified by os.SameFile) so APFS
	// NFC/NFD equivalents and case-insensitive aliases always map to one
	// representative node across directory walks, alias edges, and reachability.
	type canonicalDirIdentity struct {
		dirInfo os.FileInfo
		repPath string
	}
	canonicalDirByKey := make(map[fileIdentityKey][]canonicalDirIdentity)
	lookupCanonicalDirByIdentity := func(info os.FileInfo, path string) (string, bool) {
		if info == nil {
			return "", false
		}
		key := fileIdentityKeyOf(info, path)
		for _, entry := range canonicalDirByKey[key] {
			if os.SameFile(entry.dirInfo, info) {
				return entry.repPath, true
			}
		}
		return "", false
	}
	canonicalDirByIdentity := func(info os.FileInfo, path string) string {
		path = filepath.Clean(path)
		if info == nil {
			return path
		}
		if rep, ok := lookupCanonicalDirByIdentity(info, path); ok {
			return rep
		}
		type pendingDirLevel struct {
			info os.FileInfo
			base string
		}
		pending := []pendingDirLevel{{info: info, base: filepath.Base(path)}}
		child := path
		var baseRep string
		foundAncestor := false
		for cur := filepath.Dir(child); cur != "" && cur != child; cur = filepath.Dir(cur) {
			curInfo, statErr := os.Stat(cur)
			if statErr != nil || !curInfo.IsDir() {
				break
			}
			if curRep, ok := lookupCanonicalDirByIdentity(curInfo, cur); ok {
				baseRep = curRep
				foundAncestor = true
				break
			}
			pending = append(pending, pendingDirLevel{info: curInfo, base: filepath.Base(cur)})
			child = cur
		}
		if foundAncestor {
			rep := baseRep
			for i := len(pending) - 1; i >= 0; i-- {
				rep = filepath.Join(rep, pending[i].base)
				if existingRep, ok := lookupCanonicalDirByIdentity(pending[i].info, rep); ok {
					rep = existingRep
					continue
				}
				key := fileIdentityKeyOf(pending[i].info, rep)
				canonicalDirByKey[key] = append(canonicalDirByKey[key], canonicalDirIdentity{
					dirInfo: pending[i].info,
					repPath: rep,
				})
			}
			return rep
		}
		key := fileIdentityKeyOf(info, path)
		canonicalDirByKey[key] = append(canonicalDirByKey[key], canonicalDirIdentity{
			dirInfo: info,
			repPath: path,
		})
		return path
	}

	type parentDirChildEntry struct {
		name string
		id   childEntryIdentity
	}
	type parentDirEntryIndex struct {
		parentInfo     os.FileInfo
		includesHidden bool
		byKey          map[fileIdentityKey][]parentDirChildEntry
	}

	var (
		allDiscovered          []*codexDiscoveredSkill
		unprojectedByGraph     = make(map[string]*codexUnprojectedManifest)
		exactManifestByGraph   = make(map[string]bool)
		directDirByKey         = make(map[fileIdentityKey][]canonicalDirIdentity)
		dirAliasEdges          = make(map[string][]string)
		dirAliasEdgeSet        = make(map[string]map[string]struct{})
		unsafeSubtreeDirs      []string
		unsafeSubtreeSet       = make(map[string]struct{})
		inspectedManifestCache = make(map[fileIdentityKey][]confinedManifestInspection)
		scannedDirCache        = make(map[string]*cachedDirScan)
		countedPhysicalDirs    = make(map[fileIdentityKey][]struct {
			dirInfo os.FileInfo
			entries int
		})
		parentDiskIndexCache         = make(map[string]*parentDirEntryIndex)
		unprojectedNativeRuleEntries int
		duplicateCount               int
		skippedInvalidCount          int
		nativeVisibilityErr          error
	)
	recordCountedPhysicalDir := func(dirInfo os.FileInfo, path string, entries int) (alreadyCounted bool, deltaEntries int) {
		if dirInfo == nil {
			return false, entries
		}
		key := fileIdentityKeyOf(dirInfo, path)
		list := countedPhysicalDirs[key]
		for i := range list {
			if os.SameFile(list[i].dirInfo, dirInfo) {
				if entries > list[i].entries {
					delta := entries - list[i].entries
					list[i].entries = entries
					return true, delta
				}
				return true, 0
			}
		}
		countedPhysicalDirs[key] = append(list, struct {
			dirInfo os.FileInfo
			entries int
		}{dirInfo: dirInfo, entries: entries})
		return false, entries
	}
	// resolveOnDiskLeafDir resolves the exact on-disk basename of resolvedDir
	// (strictly from its parent directory) and best-effort on-disk ancestor
	// basenames using single pinned non-blocking directory FDs and physical
	// identity matches (P1-2), so symlinks pointing to NFC 64-rune dirs via NFD
	// 65-rune text (or case/NFC-NFD parent variants) always carry true on-disk
	// spelling before length/name evaluation and digest computation.
	resolveOnDiskSegment := func(curPath string, curInfo os.FileInfo, maxEntries int, strict bool) (string, error) {
		parent := filepath.Dir(curPath)
		if parent == "" || parent == curPath || curInfo == nil {
			return filepath.Base(curPath), nil
		}
		pdir, openErr := openPinnedDir(parent, nil)
		if openErr != nil {
			if !strict || errors.Is(openErr, os.ErrNotExist) || isNotDirError(openErr) {
				return filepath.Base(curPath), nil
			}
			return "", ErrSkillDirectoryUnreadable
		}
		defer pdir.Close()
		readCount := 0
		for readCount <= maxEntries {
			batch := min(maxEntries+1-readCount, skillDirReadBatchSize)
			chunk, readErr := pdir.ReadDir(batch)
			for _, entry := range chunk {
				readCount++
				if readCount > maxEntries {
					if strict {
						return "", ErrSkillDirectoryUnreadable
					}
					return filepath.Base(curPath), nil
				}
				if !isCandidateDirEntryType(entry.Type()) {
					continue
				}
				cid, ok, idErr := pdir.lstatChildIdentity(entry.Name())
				if idErr != nil {
					if strict {
						return "", ErrSkillDirectoryUnreadable
					}
					return filepath.Base(curPath), nil
				}
				if ok && cid.matches(curInfo, curPath) {
					return entry.Name(), nil
				}
			}
			if errors.Is(readErr, io.EOF) {
				break
			}
			if readErr != nil {
				if strict {
					return "", ErrSkillDirectoryUnreadable
				}
				return filepath.Base(curPath), nil
			}
			if len(chunk) == 0 {
				break
			}
		}
		return filepath.Base(curPath), nil
	}
	resolveOnDiskLeafDir := func(resolvedDir string, dirInfo os.FileInfo) (string, error) {
		clean := filepath.Clean(resolvedDir)
		parent := filepath.Dir(clean)
		if parent == "" || parent == clean || dirInfo == nil {
			return clean, nil
		}
		leafName, leafErr := resolveOnDiskSegment(clean, dirInfo, maxCodexSkillNestedDirEntries, true)
		if leafErr != nil {
			return "", leafErr
		}
		// Best-effort resolve ancestor directory components so symlink targets
		// differing only in NFC/NFD or case in an ancestor produce identical
		// canonical paths and SkillDigests.
		var revParts []string
		revParts = append(revParts, leafName)
		cur := parent
		for depth := 0; depth < 64; depth++ {
			nextParent := filepath.Dir(cur)
			if nextParent == "" || nextParent == cur {
				break
			}
			curInfo, stErr := os.Stat(cur)
			if stErr != nil || !curInfo.IsDir() {
				break
			}
			segName, _ := resolveOnDiskSegment(cur, curInfo, MaxCodexSkillScanEntries, false)
			revParts = append(revParts, segName)
			cur = nextParent
		}
		result := cur
		for i := len(revParts) - 1; i >= 0; i-- {
			result = filepath.Join(result, revParts[i])
		}
		return filepath.Clean(result), nil
	}
	recordDirectDir := func(info os.FileInfo, directDir string) {
		if info == nil || directDir == "" {
			return
		}
		directDir = filepath.Clean(directDir)
		key := fileIdentityKeyOf(info, directDir)
		for _, prior := range directDirByKey[key] {
			if os.SameFile(prior.dirInfo, info) {
				return
			}
		}
		directDirByKey[key] = append(directDirByKey[key], canonicalDirIdentity{
			dirInfo: info,
			repPath: directDir,
		})
	}
	lookupDirectDirByIdentity := func(info os.FileInfo, path string) (string, bool) {
		if info == nil || path == "" {
			return "", false
		}
		key := fileIdentityKeyOf(info, path)
		for _, prior := range directDirByKey[key] {
			if os.SameFile(prior.dirInfo, info) {
				return prior.repPath, true
			}
		}
		return "", false
	}

	allowedCanonicalRoots := make([]string, 0, len(roots))
	seenAllowedRoot := make(map[string]bool, len(roots))
	rootCanonicalByIndex := make([]string, len(roots))
	for i := range roots {
		root := &roots[i]
		resolved, err := resolveRealDir(root.dir)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				if _, statErr := os.Stat(root.dir); statErr == nil || !errors.Is(statErr, os.ErrNotExist) {
					return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
				}
				if root.pinnedInfo != nil {
					return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
				}
				continue
			}
			if isNotDirError(err) {
				if root.pinnedInfo != nil {
					return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
				}
				continue
			}
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		}
		resolved = filepath.Clean(resolved)
		if root.requiredContainmentRoot != "" && !isWithinAnyCanonicalRoot([]string{root.requiredContainmentRoot}, resolved) {
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		}
		info, err := os.Stat(resolved)
		if err != nil {
			if isPermissionError(err) || root.pinnedInfo != nil {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
			continue
		}
		if !info.IsDir() {
			if root.pinnedInfo != nil {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
			continue
		}
		if root.pinnedInfo != nil && !os.SameFile(root.pinnedInfo, info) {
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		}
		onDiskRoot, leafErr := resolveOnDiskLeafDir(resolved, info)
		if leafErr != nil {
			return codexSkillCatalog{}, leafErr
		}
		resolved = canonicalDirByIdentity(info, onDiskRoot)
		recordDirectDir(info, resolved)
		root.pinnedInfo = info
		rootCanonicalByIndex[i] = resolved
		if root.source == "user" {
			canonicalUserSkills = resolved
		}
		if !seenAllowedRoot[resolved] {
			seenAllowedRoot[resolved] = true
			allowedCanonicalRoots = append(allowedCanonicalRoots, resolved)
		}
	}

	// Merge repo-visible native flags by physical directory identity BEFORE
	// deduplicating roots (P1-5). If $HOME/.codex/skills, <cwd>/.codex/skills,
	// or <cwd>/.agents/skills is visible to Codex CLI as scope=repo and
	// resolves (e.g. via symlink) to the same physical directory as a custom
	// CODEX_HOME/skills root, that root must be treated as native so escaping
	// links fail closed.
	mergeRepoVisibleSkillsRoot := func(skillsDir string) error {
		if skillsDir == "" {
			return nil
		}
		lstatInfo, lstatErr := os.Lstat(skillsDir)
		if lstatErr != nil {
			if isPermissionError(lstatErr) {
				return ErrSkillDirectoryUnreadable
			}
			return nil
		}
		resolved, resolveErr := resolveEntryLink(skillsDir, lstatInfo)
		if resolveErr != nil {
			if isPermissionError(resolveErr) {
				return ErrSkillDirectoryUnreadable
			}
			if !errors.Is(resolveErr, os.ErrNotExist) {
				nativeVisibilityErr = fmt.Errorf("%w: unresolvable repo-visible Codex Skill tree", ErrCodexNativeVisibilityUnsafe)
			} else if _, statErr := os.Stat(skillsDir); isPermissionError(statErr) {
				return ErrSkillDirectoryUnreadable
			} else if !errors.Is(statErr, os.ErrNotExist) {
				nativeVisibilityErr = fmt.Errorf("%w: unresolvable repo-visible Codex Skill tree", ErrCodexNativeVisibilityUnsafe)
			}
			return nil
		}
		resolved = filepath.Clean(resolved)
		info, statErr := os.Stat(resolved)
		if statErr != nil {
			if isPermissionError(statErr) {
				return ErrSkillDirectoryUnreadable
			}
			return nil
		}
		if !info.IsDir() {
			return nil
		}
		canonical := canonicalDirByIdentity(info, resolved)
		for i := range roots {
			if rootCanonicalByIndex[i] == canonical {
				roots[i].isNativeRoot = true
			}
		}
		return nil
	}
	if workingDir != "" {
		cleanCwd := filepath.Clean(workingDir)
		if resolved, err := resolveRealDir(workingDir); err == nil && resolved != "" {
			cleanCwd = filepath.Clean(resolved)
		}
		// Codex CLI scans BOTH .codex/skills and .agents/skills under cwd; for
		// enclosing ancestors when markers include ".git", .codex/skills
		// requires a valid git repo (HEAD or gitdir file) while .agents/skills
		// only requires .git metadata to exist (codex-rs host_roots.rs, P2-1).
		if err := mergeRepoVisibleSkillsRoot(filepath.Join(cleanCwd, ".codex", "skills")); err != nil {
			return codexSkillCatalog{}, err
		}
		if err := mergeRepoVisibleSkillsRoot(filepath.Join(cleanCwd, ".agents", "skills")); err != nil {
			return codexSkillCatalog{}, err
		}
		if len(effectiveProjectRootMarkers) > 0 {
			codexAncestors, err := collectProjectRootAncestors(cleanCwd, effectiveProjectRootMarkers, true)
			if err != nil {
				return codexSkillCatalog{}, err
			}
			for _, ancestor := range codexAncestors {
				if err := mergeRepoVisibleSkillsRoot(filepath.Join(ancestor, ".codex", "skills")); err != nil {
					return codexSkillCatalog{}, err
				}
			}
			agentsAncestors, err := collectProjectRootAncestors(cleanCwd, effectiveProjectRootMarkers, false)
			if err != nil {
				return codexSkillCatalog{}, err
			}
			for _, ancestor := range agentsAncestors {
				if err := mergeRepoVisibleSkillsRoot(filepath.Join(ancestor, ".agents", "skills")); err != nil {
					return codexSkillCatalog{}, err
				}
			}
		}
	}

	// When a custom CODEX_HOME is used alongside $HOME/.codex/skills:
	// - If $HOME/.codex/skills resolves to the same physical directory as an
	//   already-registered root and is repo-visible for workingDir, merge
	//   isNativeRoot = true onto that root (P1-5).
	// - If $HOME/.codex/skills is a distinct physical directory, walk it under
	//   the same shared budgets as a suppress-only native root so its manifests
	//   receive exact-path disable rules and SkillDigest coverage.
	homeCodexRepoVisible := userHome != "" && isAnchorRepoSkillsVisible(userHome, workingDir, effectiveProjectRootMarkers)
	if homeCodexSkillsDir != "" {
		if lstatInfo, lstatErr := os.Lstat(homeCodexSkillsDir); lstatErr != nil {
			if isPermissionError(lstatErr) {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
		} else if resolved, resolveErr := resolveEntryLink(homeCodexSkillsDir, lstatInfo); resolveErr != nil {
			if isPermissionError(resolveErr) {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
			if !errors.Is(resolveErr, os.ErrNotExist) {
				nativeVisibilityErr = fmt.Errorf("%w: unresolvable default Codex Skill tree", ErrCodexNativeVisibilityUnsafe)
			} else if _, statErr := os.Stat(homeCodexSkillsDir); isPermissionError(statErr) {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			} else if !errors.Is(statErr, os.ErrNotExist) {
				nativeVisibilityErr = fmt.Errorf("%w: unresolvable default Codex Skill tree", ErrCodexNativeVisibilityUnsafe)
			}
		} else {
			resolved = filepath.Clean(resolved)
			info, statErr := os.Stat(resolved)
			if statErr != nil {
				if isPermissionError(statErr) {
					return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
				}
			} else if info.IsDir() {
				onDiskHomeCodex, leafErr := resolveOnDiskLeafDir(resolved, info)
				if leafErr != nil {
					return codexSkillCatalog{}, leafErr
				}
				canonicalHomeCodexSkills = canonicalDirByIdentity(info, onDiskHomeCodex)
				recordDirectDir(info, canonicalHomeCodexSkills)
				if seenAllowedRoot[canonicalHomeCodexSkills] {
					if homeCodexRepoVisible {
						for i := range roots {
							if rootCanonicalByIndex[i] == canonicalHomeCodexSkills {
								roots[i].isNativeRoot = true
							}
						}
					}
				} else {
					roots = append(roots, codexSkillRoot{
						dir:                homeCodexSkillsDir,
						label:              "~/.codex/skills",
						source:             "codex",
						sourcePriority:     codexSourcePriorityCodex,
						isNativeRoot:       true,
						suppressOnlyNative: true,
						pinnedInfo:         info,
					})
					rootCanonicalByIndex = append(rootCanonicalByIndex, canonicalHomeCodexSkills)
				}
			}
		}
	}

	seenCanonical := make(map[string]*codexDiscoveredSkill)
	seenByDirKey := make(map[fileIdentityKey][]seenSkillIdentity)
	recordUnsafeDir := func(ownerDir string, isNative bool, reason string) {
		if isNative {
			if nativeVisibilityErr == nil {
				nativeVisibilityErr = fmt.Errorf("%w: %s", ErrCodexNativeVisibilityUnsafe, reason)
			}
			return
		}
		if ownerDir == "" {
			return
		}
		if _, exists := unsafeSubtreeSet[ownerDir]; exists {
			return
		}
		unsafeSubtreeSet[ownerDir] = struct{}{}
		unsafeSubtreeDirs = append(unsafeSubtreeDirs, ownerDir)
	}
	addDirAliasEdge := func(parentDir, targetDir string) {
		if parentDir == "" || targetDir == "" {
			return
		}
		edges := dirAliasEdgeSet[parentDir]
		if edges == nil {
			edges = make(map[string]struct{}, 1)
			dirAliasEdgeSet[parentDir] = edges
		}
		if _, exists := edges[targetDir]; exists {
			return
		}
		edges[targetDir] = struct{}{}
		dirAliasEdges[parentDir] = append(dirAliasEdges[parentDir], targetDir)
	}
	handleManifestSymlink := func(graphDir string, isNative bool, insp confinedManifestInspection, context string) error {
		targetErr := insp.symlinkStatErr
		switch {
		case targetErr == nil:
			recordUnsafeDir(graphDir, isNative, "SKILL.md manifest is a symlink inside "+context)
			return nil
		case errors.Is(targetErr, os.ErrNotExist):
			return nil
		case isPermissionError(targetErr):
			return ErrSkillDirectoryUnreadable
		default:
			recordUnsafeDir(graphDir, isNative, "SKILL.md manifest symlink could not be verified inside "+context)
			return nil
		}
	}
	scanOrReuseDir := func(canonicalDir, rootLabel string, currentDirInfo os.FileInfo, perDirLimit int, collectSubdirs bool) (*cachedDirScan, error) {
		if cached := scannedDirCache[canonicalDir]; cached != nil {
			if sameDirCacheState(cached.dirInfo, currentDirInfo) {
				if cached.entriesRead > perDirLimit {
					return nil, formatSkillScanEntriesLimitErr(perDirLimit, rootLabel)
				}
				if !collectSubdirs || cached.subdirsLoaded {
					return cached, nil
				}
				// Previously scanned at depth 6 without collecting subdirs;
				// reload subdirs via pinned FD and verify SameFile identity (P1-8).
				remainingTotal := MaxCodexSkillTotalScanEntries - totalScannedEntries + cached.entriesRead
				scanRes, err := scanBoundedSkillDir(canonicalDir, perDirLimit, remainingTotal, true)
				if err != nil {
					return nil, err
				}
				if scanRes.dirInfo == nil ||
					(currentDirInfo != nil && !os.SameFile(currentDirInfo, scanRes.dirInfo)) ||
					(cached.dirInfo != nil && !os.SameFile(cached.dirInfo, scanRes.dirInfo)) {
					return nil, ErrSkillDirectoryUnreadable
				}
				_, delta := recordCountedPhysicalDir(scanRes.dirInfo, canonicalDir, scanRes.entriesRead)
				totalScannedEntries += delta
				if scanRes.limitKind == skillScanLimitDirEntries {
					return nil, formatSkillScanEntriesLimitErr(perDirLimit, rootLabel)
				}
				if scanRes.limitKind == skillScanLimitTotalEntries || totalScannedEntries > MaxCodexSkillTotalScanEntries {
					return nil, formatSkillScanTotalEntriesLimitErr(rootLabel)
				}
				cached.dirInfo = scanRes.dirInfo
				cached.entriesRead = scanRes.entriesRead
				cached.nonManifestRegular = scanRes.nonManifestRegular
				cached.hasExactManifest = scanRes.hasExactManifest
				cached.subdirs = scanRes.subdirs
				cached.subdirsLoaded = true
				return cached, nil
			}
			// Directory identity or modification state changed: drop stale
			// cache entry and rescan fresh from disk.
			delete(scannedDirCache, canonicalDir)
			delete(parentDiskIndexCache, canonicalDir)
		}
		scanRes, err := scanBoundedSkillDir(canonicalDir, perDirLimit, MaxCodexSkillTotalScanEntries-totalScannedEntries, collectSubdirs)
		if err != nil {
			return nil, err
		}
		if currentDirInfo != nil && scanRes.dirInfo != nil && !os.SameFile(currentDirInfo, scanRes.dirInfo) {
			return nil, ErrSkillDirectoryUnreadable
		}
		alreadyCounted, delta := recordCountedPhysicalDir(scanRes.dirInfo, canonicalDir, scanRes.entriesRead)
		if !alreadyCounted {
			scannedDirs++
			if scannedDirs > MaxCodexSkillScanDirs {
				return nil, formatSkillScanDirLimitErr(rootLabel)
			}
		}
		totalScannedEntries += delta
		if scanRes.limitKind == skillScanLimitDirEntries {
			return nil, formatSkillScanEntriesLimitErr(perDirLimit, rootLabel)
		}
		if scanRes.limitKind == skillScanLimitTotalEntries || totalScannedEntries > MaxCodexSkillTotalScanEntries {
			return nil, formatSkillScanTotalEntriesLimitErr(rootLabel)
		}
		entry := &cachedDirScan{
			dirInfo:            scanRes.dirInfo,
			entriesRead:        scanRes.entriesRead,
			nonManifestRegular: scanRes.nonManifestRegular,
			hasExactManifest:   scanRes.hasExactManifest,
			subdirsLoaded:      collectSubdirs,
			subdirs:            scanRes.subdirs,
		}
		scannedDirCache[canonicalDir] = entry
		return entry, nil
	}
	// scanDirFreshInPhase2 always re-enumerates canonicalDir from a fresh
	// non-blocking directory FD and verifies os.SameFile(currentDirInfo, fdInfo)
	// so equal-mtime/equal-size directory swaps between Phase 1 and Phase 2
	// cannot reuse stale Phase 1 directory listings (P1-8). Physical directories
	// already counted in Phase 1 are not double-counted toward MaxCodexSkillScanDirs.
	scanDirFreshInPhase2 := func(canonicalDir, rootLabel string, currentDirInfo os.FileInfo, perDirLimit int, collectSubdirs bool) (*cachedDirScan, error) {
		prevEntries := 0
		if currentDirInfo != nil {
			key := fileIdentityKeyOf(currentDirInfo, canonicalDir)
			for _, c := range countedPhysicalDirs[key] {
				if os.SameFile(c.dirInfo, currentDirInfo) {
					prevEntries = c.entries
					break
				}
			}
		}
		remainingTotal := MaxCodexSkillTotalScanEntries - totalScannedEntries + prevEntries
		scanRes, err := scanBoundedSkillDir(canonicalDir, perDirLimit, remainingTotal, collectSubdirs)
		if err != nil {
			return nil, err
		}
		if scanRes.dirInfo == nil {
			return nil, ErrSkillDirectoryUnreadable
		}
		if currentDirInfo != nil && !os.SameFile(currentDirInfo, scanRes.dirInfo) {
			return nil, ErrSkillDirectoryUnreadable
		}
		alreadyCounted, delta := recordCountedPhysicalDir(scanRes.dirInfo, canonicalDir, scanRes.entriesRead)
		if !alreadyCounted {
			scannedDirs++
			if scannedDirs > MaxCodexSkillScanDirs {
				return nil, formatSkillScanDirLimitErr(rootLabel)
			}
		}
		totalScannedEntries += delta
		if scanRes.limitKind == skillScanLimitDirEntries {
			return nil, formatSkillScanEntriesLimitErr(perDirLimit, rootLabel)
		}
		if scanRes.limitKind == skillScanLimitTotalEntries || totalScannedEntries > MaxCodexSkillTotalScanEntries {
			return nil, formatSkillScanTotalEntriesLimitErr(rootLabel)
		}
		entry := &cachedDirScan{
			dirInfo:            scanRes.dirInfo,
			entriesRead:        scanRes.entriesRead,
			nonManifestRegular: scanRes.nonManifestRegular,
			hasExactManifest:   scanRes.hasExactManifest,
			subdirsLoaded:      collectSubdirs,
			subdirs:            scanRes.subdirs,
		}
		scannedDirCache[canonicalDir] = entry
		return entry, nil
	}
	getOrBuildParentIndex := func(parentOnDisk, parentGraphDir, rootLabel string, needHidden bool) (*parentDirEntryIndex, error) {
		pdir, openErr := openPinnedDir(parentOnDisk, nil)
		if errors.Is(openErr, os.ErrNotExist) || isNotDirError(openErr) {
			return nil, nil
		}
		if openErr != nil {
			return nil, ErrSkillDirectoryUnreadable
		}
		defer pdir.Close()
		fdInfo := pdir.Info()
		if cached := parentDiskIndexCache[parentGraphDir]; cached != nil && (!needHidden || cached.includesHidden) && sameDirCacheState(cached.parentInfo, fdInfo) {
			return cached, nil
		}

		idx := &parentDirEntryIndex{
			parentInfo: fdInfo,
			byKey:      make(map[fileIdentityKey][]parentDirChildEntry),
		}
		addChild := func(name string) error {
			cid, found, lstatErr := pdir.lstatChildIdentity(name)
			if lstatErr != nil {
				return ErrSkillDirectoryUnreadable
			}
			if !found {
				return nil
			}
			idx.byKey[cid.key] = append(idx.byKey[cid.key], parentDirChildEntry{name: name, id: cid})
			return nil
		}

		// Reuse cached subdirs when Phase 1 already enumerated parentOnDisk
		// and its opened fd state matches the cached fd state.
		if !needHidden {
			if cachedScan := scannedDirCache[parentGraphDir]; cachedScan != nil && cachedScan.subdirsLoaded && sameDirCacheState(cachedScan.dirInfo, fdInfo) {
				for _, entry := range cachedScan.subdirs {
					if err := addChild(entry.Name()); err != nil {
						return nil, err
					}
				}
				parentDiskIndexCache[parentGraphDir] = idx
				return idx, nil
			}
		}

		readCount := 0
		for readCount <= maxCodexSkillNestedDirEntries {
			remainingDir := maxCodexSkillNestedDirEntries + 1 - readCount
			remainingTotal := MaxCodexSkillTotalScanEntries + 1 - totalScannedEntries
			if remainingTotal <= 0 {
				return nil, formatSkillScanTotalEntriesLimitErr(rootLabel)
			}
			batch := min(min(remainingDir, remainingTotal), skillDirReadBatchSize)
			chunk, readErr := pdir.ReadDir(batch)
			for _, entry := range chunk {
				readCount++
				totalScannedEntries++
				if readCount > maxCodexSkillNestedDirEntries {
					return nil, formatSkillScanEntriesLimitErr(maxCodexSkillNestedDirEntries, rootLabel)
				}
				if totalScannedEntries > MaxCodexSkillTotalScanEntries {
					return nil, formatSkillScanTotalEntriesLimitErr(rootLabel)
				}
				if isCandidateDirEntryType(entry.Type()) {
					if err := addChild(entry.Name()); err != nil {
						return nil, err
					}
				}
			}
			if errors.Is(readErr, io.EOF) {
				break
			}
			if readErr != nil {
				return nil, ErrSkillDirectoryUnreadable
			}
			if len(chunk) == 0 {
				break
			}
		}
		idx.includesHidden = true
		parentDiskIndexCache[parentGraphDir] = idx
		return idx, nil
	}
	resolveExactChildEntryName := func(parentOnDisk, parentGraphDir, targetSeg string, targetInfo os.FileInfo, rootLabel string) (string, bool, error) {
		if parentOnDisk == "" || targetSeg == "" || targetInfo == nil {
			return "", false, nil
		}
		idx, err := getOrBuildParentIndex(parentOnDisk, parentGraphDir, rootLabel, strings.HasPrefix(targetSeg, "."))
		if err != nil || idx == nil {
			return "", false, err
		}
		targetPath := filepath.Join(parentOnDisk, targetSeg)
		key := fileIdentityKeyOf(targetInfo, targetPath)
		for _, child := range idx.byKey[key] {
			if child.id.matches(targetInfo, targetPath) {
				return child.name, true, nil
			}
		}
		return "", false, nil
	}
	resolveOnDiskCanonicalDir := func(graphDir string, dirInfo os.FileInfo, rootLabel string) (string, bool, error) {
		if graphDir == "" || dirInfo == nil {
			return "", false, nil
		}
		if direct, ok := lookupDirectDirByIdentity(dirInfo, graphDir); ok {
			return direct, true, nil
		}
		baseRoot := ""
		for _, cand := range allowedCanonicalRoots {
			if isWithinOrEqualCanonicalRoot(cand, graphDir) && len(cand) > len(baseRoot) {
				baseRoot = cand
			}
		}
		if canonicalHomeCodexSkills != "" && isWithinOrEqualCanonicalRoot(canonicalHomeCodexSkills, graphDir) && len(canonicalHomeCodexSkills) > len(baseRoot) {
			baseRoot = canonicalHomeCodexSkills
		}
		if baseRoot == "" {
			return "", false, nil
		}
		rel, ok := relativePathWithinCanonicalRoot(baseRoot, graphDir)
		if !ok {
			return "", false, nil
		}
		if rel == "." {
			return baseRoot, true, nil
		}
		segments := strings.Split(rel, string(filepath.Separator))
		curOnDisk := baseRoot
		curGraph := baseRoot
		for _, seg := range segments {
			if seg == "" || seg == "." {
				continue
			}
			candidatePath := filepath.Join(curOnDisk, seg)
			segInfo, lstatErr := os.Lstat(candidatePath)
			if lstatErr != nil {
				if isPermissionError(lstatErr) {
					return "", false, ErrSkillDirectoryUnreadable
				}
				return "", false, nil
			}
			nextGraph := canonicalDirByIdentity(segInfo, filepath.Join(curGraph, seg))
			if cachedDirect, ok := lookupDirectDirByIdentity(segInfo, candidatePath); ok {
				curOnDisk = cachedDirect
				curGraph = nextGraph
				continue
			}
			exactName, found, resolveErr := resolveExactChildEntryName(curOnDisk, curGraph, seg, segInfo, rootLabel)
			if resolveErr != nil {
				return "", false, resolveErr
			}
			if !found {
				return "", false, nil
			}
			curOnDisk = filepath.Join(curOnDisk, exactName)
			curGraph = nextGraph
			recordDirectDir(segInfo, curOnDisk)
		}
		return curOnDisk, true, nil
	}

	recordUnprojected := func(root codexSkillRoot, graphDir, directDir string, isDirect bool, dirInfo os.FileInfo, insp confinedManifestInspection, nativeEntryManifest string) error {
		manifestPath := filepath.Join(graphDir, "SKILL.md")
		dirName := filepath.Base(graphDir)
		if isDirect && directDir != "" {
			manifestPath = filepath.Join(directDir, "SKILL.md")
			dirName = filepath.Base(directDir)
		}
		nativeVisible := root.isNativeRoot ||
			(canonicalUserSkills != "" && isWithinOrEqualCanonicalRoot(canonicalUserSkills, graphDir)) ||
			(canonicalHomeCodexSkills != "" && isWithinOrEqualCanonicalRoot(canonicalHomeCodexSkills, graphDir))
		if existing := unprojectedByGraph[graphDir]; existing != nil {
			if nativeVisible {
				existing.nativeVisible = true
			}
			if isDirect && !existing.directOnDisk {
				existing.canonicalPath = manifestPath
				existing.dirName = dirName
				existing.directOnDisk = true
			}
			if existing.addNativeEntryPath(nativeEntryManifest, forProjection) {
				unprojectedNativeRuleEntries++
				if existing.nativeEntryOverflow || unprojectedNativeRuleEntries > maxCodexProjectedSkillRules {
					return fmt.Errorf("%w: projected Skill rule count exceeds %d", ErrCodexConfigLimitExceeded, maxCodexProjectedSkillRules)
				}
			}
			return nil
		}
		item := &codexUnprojectedManifest{
			canonicalPath: manifestPath,
			graphDir:      graphDir,
			manifestInfo:  insp.info,
			dirInfo:       dirInfo,
			source:        root.source,
			dirName:       dirName,
			size:          insp.size,
			headSHA:       insp.headSHA,
			nativeVisible: nativeVisible,
			directOnDisk:  isDirect,
		}
		if item.addNativeEntryPath(nativeEntryManifest, forProjection) {
			unprojectedNativeRuleEntries++
			if item.nativeEntryOverflow || unprojectedNativeRuleEntries > maxCodexProjectedSkillRules {
				return fmt.Errorf("%w: projected Skill rule count exceeds %d", ErrCodexConfigLimitExceeded, maxCodexProjectedSkillRules)
			}
		}
		unprojectedByGraph[graphDir] = item
		return nil
	}
	inspectDirectoryManifest := func(root codexSkillRoot, graphDir, directDir string, isDirect bool, dirInfo os.FileInfo, nativeEntryManifest string) error {
		graphManifestKey := filepath.Join(graphDir, "SKILL.md")
		canonicalManifest := graphManifestKey
		if isDirect && directDir != "" {
			canonicalManifest = filepath.Join(directDir, "SKILL.md")
		}
		// Fast path: physical directory already discovered as a valid Skill.
		if existing := seenCanonical[graphManifestKey]; existing != nil {
			if !root.suppressOnlyNative {
				duplicateCount++
			}
			if isDirect && !existing.directOnDisk {
				existing.skill.Path = canonicalManifest
				if existing.nameFromDir && directDir != "" {
					if upgraded := collapseSkillWhitespace(filepath.Base(directDir)); upgraded != "" && len([]rune(upgraded)) <= 64 {
						existing.skill.Name = upgraded
					}
				}
				existing.directOnDisk = true
			}
			if root.isNativeRoot && nativeEntryManifest != "" {
				existing.nativeDiscoverable = true
				existing.addNativeEntryPath(nativeEntryManifest, forProjection)
				if existing.nativeEntryOverflow && forProjection {
					return fmt.Errorf("%w: projected Skill rule count exceeds %d", ErrCodexConfigLimitExceeded, maxCodexProjectedSkillRules)
				}
			}
			return nil
		}
		// Fast path: physical directory already recorded as an unprojected/invalid
		// manifest (already validated against its true on-disk directory name).
		if existingUnproj := unprojectedByGraph[graphDir]; existingUnproj != nil {
			return recordUnprojected(root, graphDir, directDir, isDirect, dirInfo, confinedManifestInspection{
				info:    existingUnproj.manifestInfo,
				size:    existingUnproj.size,
				headSHA: existingUnproj.headSHA,
			}, nativeEntryManifest)
		}

		insp := inspectConfinedManifestCached(graphDir, inspectedManifestCache, hooks)
		switch insp.state {
		case manifestMissing:
			return nil
		case manifestUnreadable:
			return ErrSkillDirectoryUnreadable
		case manifestSymlink:
			skippedInvalidCount++
			return handleManifestSymlink(graphDir, root.isNativeRoot, insp, "native Skill tree")
		case manifestInvalid:
			skippedInvalidCount++
			return nil
		case manifestUnprojectedRegular:
			if unprojectedByGraph[graphDir] == nil {
				skippedInvalidCount++
			}
			return recordUnprojected(root, graphDir, directDir, isDirect, dirInfo, insp, nativeEntryManifest)
		case manifestRegularValid:
		}

		dirKey := fileIdentityKeyOf(dirInfo, graphDir)
		var existingSameFile *codexDiscoveredSkill
		for _, prior := range seenByDirKey[dirKey] {
			// Require BOTH manifest and parent directory identity so two
			// distinct directories hard-linking the same SKILL.md remain
			// separate entries while APFS NFC/NFD and case aliases unify.
			if os.SameFile(prior.manifestInfo, insp.info) && os.SameFile(prior.dirInfo, dirInfo) {
				existingSameFile = prior.entryPtr
				break
			}
		}
		if existingSameFile != nil {
			if !root.suppressOnlyNative {
				duplicateCount++
			}
			if isDirect && !existingSameFile.directOnDisk {
				existingSameFile.skill.Path = canonicalManifest
				if existingSameFile.nameFromDir && directDir != "" {
					if upgraded := collapseSkillWhitespace(filepath.Base(directDir)); upgraded != "" && len([]rune(upgraded)) <= 64 {
						existingSameFile.skill.Name = upgraded
					}
				}
				existingSameFile.directOnDisk = true
			}
			if root.isNativeRoot && nativeEntryManifest != "" {
				existingSameFile.nativeDiscoverable = true
				existingSameFile.addNativeEntryPath(nativeEntryManifest, forProjection)
				if existingSameFile.nativeEntryOverflow && forProjection {
					return fmt.Errorf("%w: projected Skill rule count exceeds %d", ErrCodexConfigLimitExceeded, maxCodexProjectedSkillRules)
				}
			}
			return nil
		}

		// Always resolve the true on-disk directory spelling BEFORE evaluating
		// fallback directory-basename length/validity so NFC 64-rune dirs
		// reached via NFD 65-rune aliases (and vice versa on APFS) are judged
		// strictly by their canonical on-disk name (P1-2).
		if !isDirect {
			trueDir, ok, resolveErr := resolveOnDiskCanonicalDir(graphDir, dirInfo, root.label)
			if resolveErr != nil {
				return resolveErr
			}
			if !ok {
				return ErrSkillDirectoryUnreadable
			}
			directDir = trueDir
			isDirect = true
			canonicalManifest = filepath.Join(trueDir, "SKILL.md")
		}

		if root.suppressOnlyNative {
			return recordUnprojected(root, graphDir, directDir, isDirect, dirInfo, insp, nativeEntryManifest)
		}

		fallbackDirName := filepath.Base(graphDir)
		if directDir != "" {
			fallbackDirName = filepath.Base(directDir)
		}
		meta, nameFromDir, ok := resolveCodexManifestFrontmatter(insp, fallbackDirName)
		if !ok {
			if unprojectedByGraph[graphDir] == nil {
				skippedInvalidCount++
			}
			return recordUnprojected(root, graphDir, directDir, isDirect, dirInfo, insp, nativeEntryManifest)
		}
		nativeDiscoverable := root.isNativeRoot ||
			(canonicalUserSkills != "" && isWithinOrEqualCanonicalRoot(canonicalUserSkills, graphDir)) ||
			(canonicalHomeCodexSkills != "" && isWithinOrEqualCanonicalRoot(canonicalHomeCodexSkills, graphDir))
		rec := &codexDiscoveredSkill{
			skill: CodexSkill{
				Name:        meta.Name,
				Description: meta.Description,
				Path:        canonicalManifest,
				Source:      root.source,
				contentSHA:  insp.contentSHA,
			},
			graphDir:           graphDir,
			rootDir:            root.dir,
			rootLabel:          root.label,
			sourcePriority:     root.sourcePriority,
			nativeDiscoverable: nativeDiscoverable,
			directOnDisk:       isDirect,
			nameFromDir:        nameFromDir,
			manifestInfo:       insp.info,
			dirInfo:            dirInfo,
		}
		rec.addNativeEntryPath(nativeEntryManifest, forProjection)
		seenCanonical[graphManifestKey] = rec
		seenByDirKey[dirKey] = append(seenByDirKey[dirKey], seenSkillIdentity{
			manifestInfo: insp.info,
			dirInfo:      dirInfo,
			entryPtr:     rec,
		})
		allDiscovered = append(allDiscovered, rec)
		return nil
	}

	hasVisitedDir := func(table map[fileIdentityKey][]seenWalkDirIdentity, dirKey fileIdentityKey, info os.FileInfo) bool {
		for _, prior := range table[dirKey] {
			if os.SameFile(prior.dirInfo, info) {
				return true
			}
		}
		return false
	}

	globalWalkedDirs := make(map[fileIdentityKey][]seenWalkDirIdentity)
	recordGlobalWalkedDir := func(dirKey fileIdentityKey, info os.FileInfo, walkedDirectly bool, depth int) {
		if info == nil {
			return
		}
		for i := range globalWalkedDirs[dirKey] {
			if os.SameFile(globalWalkedDirs[dirKey][i].dirInfo, info) {
				if walkedDirectly {
					globalWalkedDirs[dirKey][i].walkedDirectly = true
				}
				if depth < globalWalkedDirs[dirKey][i].minDepth {
					globalWalkedDirs[dirKey][i].minDepth = depth
				}
				return
			}
		}
		globalWalkedDirs[dirKey] = append(globalWalkedDirs[dirKey], seenWalkDirIdentity{
			dirInfo:        info,
			walkedDirectly: walkedDirectly,
			minDepth:       depth,
		})
	}

	var walkDir func(root codexSkillRoot, rootCanonicalDir, currentDir, currentCanonicalDir, currentDirectDir string, directFromRoot bool, currentDirInfo os.FileInfo, currentNativeManifest string, depth int, activeAncestors, walkedDirs map[fileIdentityKey][]seenWalkDirIdentity) error
	walkDir = func(root codexSkillRoot, rootCanonicalDir, currentDir, currentCanonicalDir, currentDirectDir string, directFromRoot bool, currentDirInfo os.FileInfo, currentNativeManifest string, depth int, activeAncestors, walkedDirs map[fileIdentityKey][]seenWalkDirIdentity) error {
		perDirLimit := maxCodexSkillNestedDirEntries
		if depth == 0 {
			perDirLimit = MaxCodexSkillScanEntries
		}
		scanRes, err := scanOrReuseDir(currentCanonicalDir, root.label, currentDirInfo, perDirLimit, depth < maxCodexSkillWalkDepth)
		if err != nil {
			return err
		}
		if depth == 0 {
			skippedInvalidCount += scanRes.nonManifestRegular
		}
		if directFromRoot && currentDirectDir != "" {
			recordDirectDir(currentDirInfo, currentDirectDir)
		}
		exactManifestByGraph[currentCanonicalDir] = scanRes.hasExactManifest
		if scanRes.hasExactManifest {
			if err := inspectDirectoryManifest(root, currentCanonicalDir, currentDirectDir, directFromRoot, currentDirInfo, currentNativeManifest); err != nil {
				return err
			}
		}
		if !root.suppressOnlyNative {
			recordGlobalWalkedDir(fileIdentityKeyOf(currentDirInfo, currentCanonicalDir), currentDirInfo, directFromRoot, depth)
		}
		if depth >= maxCodexSkillWalkDepth {
			return nil
		}
		for _, entry := range scanRes.subdirs {
			entryPath := filepath.Join(currentDir, entry.Name())
			entryInfo, lstatErr := os.Lstat(entryPath)
			if lstatErr != nil {
				if isPermissionError(lstatErr) {
					return ErrSkillDirectoryUnreadable
				}
				if !errors.Is(lstatErr, os.ErrNotExist) {
					recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "directory entry could not be verified inside Skill tree")
				}
				if depth == 0 {
					skippedInvalidCount++
				}
				continue
			}
			if entryInfo.Mode().IsRegular() {
				if depth == 0 {
					skippedInvalidCount++
				}
				continue
			}
			isLink := isLinkFileInfo(entryInfo)
			if entryInfo.Mode()&os.ModeIrregular != 0 && !isLink {
				if depth == 0 {
					skippedInvalidCount++
				}
				continue
			}
			canonicalDir, err := resolveEntryLink(entryPath, entryInfo)
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				if !errors.Is(err, os.ErrNotExist) {
					recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "unresolvable directory link inside Skill tree")
				} else if _, statErr := os.Stat(entryPath); isPermissionError(statErr) {
					return ErrSkillDirectoryUnreadable
				} else if !errors.Is(statErr, os.ErrNotExist) {
					recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "unresolvable directory link inside Skill tree")
				}
				skippedInvalidCount++
				continue
			}
			canonicalDir = filepath.Clean(canonicalDir)
			dirInfo, err := os.Stat(canonicalDir)
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				if isLink && !errors.Is(err, os.ErrNotExist) {
					recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "directory link target could not be verified inside Skill tree")
				}
				skippedInvalidCount++
				continue
			}
			if !dirInfo.IsDir() {
				skippedInvalidCount++
				continue
			}
			rawCanonicalDir := filepath.Clean(canonicalDir)
			canonicalDir = canonicalDirByIdentity(dirInfo, rawCanonicalDir)
			dirKey := fileIdentityKeyOf(dirInfo, canonicalDir)
			withinAllowed := isWithinAnyCanonicalRoot(allowedCanonicalRoots, canonicalDir) || seenAllowedRoot[canonicalDir]
			if !withinAllowed && root.suppressOnlyNative {
				withinAllowed = isWithinOrEqualCanonicalRoot(rootCanonicalDir, canonicalDir)
			}
			if !withinAllowed {
				skippedInvalidCount++
				recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "symlink resolves outside allowed Skill roots")
				continue
			}
			if isLink {
				addDirAliasEdge(currentCanonicalDir, canonicalDir)
			}
			if hasVisitedDir(activeAncestors, dirKey, dirInfo) {
				skippedInvalidCount++
				recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "symlink cycle back to ancestor directory")
				continue
			}
			if !root.isNativeRoot && seenAllowedRoot[canonicalDir] {
				skippedInvalidCount++
				continue
			}

			var nativeEntryManifest string
			if root.isNativeRoot && rootCanonicalDir != "" {
				if relEntry, relErr := filepath.Rel(root.dir, entryPath); relErr == nil && relEntry != "." && relEntry != ".." && !strings.HasPrefix(relEntry, ".."+string(filepath.Separator)) {
					nativeEntryManifest = filepath.Join(rootCanonicalDir, relEntry, "SKILL.md")
				}
			}

			childDirectFromRoot := directFromRoot && !isLink
			childDirectDir := ""
			if childDirectFromRoot && currentDirectDir != "" {
				childDirectDir = filepath.Join(currentDirectDir, entry.Name())
				recordDirectDir(dirInfo, childDirectDir)
			}

			childDepth := depth + 1
			skipWalk := false
			var matchedWalked *seenWalkDirIdentity
			for i := range walkedDirs[dirKey] {
				if os.SameFile(walkedDirs[dirKey][i].dirInfo, dirInfo) {
					matchedWalked = &walkedDirs[dirKey][i]
					break
				}
			}
			if matchedWalked != nil {
				needDirectUpgrade := childDirectFromRoot && !matchedWalked.walkedDirectly
				needDeeperWalk := childDepth < matchedWalked.minDepth
				if needDirectUpgrade {
					matchedWalked.walkedDirectly = true
				}
				if needDeeperWalk {
					matchedWalked.minDepth = childDepth
				}
				if !needDirectUpgrade && !needDeeperWalk {
					skipWalk = true
				}
			}
			if !skipWalk && !root.isNativeRoot {
				for i := range globalWalkedDirs[dirKey] {
					if os.SameFile(globalWalkedDirs[dirKey][i].dirInfo, dirInfo) {
						prior := &globalWalkedDirs[dirKey][i]
						if (!childDirectFromRoot || prior.walkedDirectly) && prior.minDepth <= childDepth {
							skipWalk = true
						}
						break
					}
				}
			}
			if skipWalk {
				if exactManifestByGraph[canonicalDir] {
					if err := inspectDirectoryManifest(root, canonicalDir, childDirectDir, childDirectFromRoot, dirInfo, nativeEntryManifest); err != nil {
						return err
					}
				}
				continue
			}
			if matchedWalked == nil {
				walkedDirs[dirKey] = append(walkedDirs[dirKey], seenWalkDirIdentity{
					dirInfo:        dirInfo,
					walkedDirectly: childDirectFromRoot,
					minDepth:       childDepth,
				})
			}
			activeAncestors[dirKey] = append(activeAncestors[dirKey], seenWalkDirIdentity{dirInfo: dirInfo})
			walkErr := walkDir(root, rootCanonicalDir, entryPath, canonicalDir, childDirectDir, childDirectFromRoot, dirInfo, nativeEntryManifest, childDepth, activeAncestors, walkedDirs)
			activeAncestors[dirKey] = activeAncestors[dirKey][:len(activeAncestors[dirKey])-1]
			if walkErr != nil {
				return walkErr
			}
		}
		return nil
	}

	for i, root := range roots {
		cleanRoot := rootCanonicalByIndex[i]
		if cleanRoot == "" {
			continue
		}
		resolvedRoot, resolveErr := resolveRealDir(root.dir)
		if resolveErr != nil {
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		}
		resolvedRoot = filepath.Clean(resolvedRoot)
		if root.requiredContainmentRoot != "" && !isWithinAnyCanonicalRoot([]string{root.requiredContainmentRoot}, resolvedRoot) {
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		}
		rootInfo, statErr := os.Stat(resolvedRoot)
		if statErr != nil || !rootInfo.IsDir() {
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		}
		if root.pinnedInfo != nil && !os.SameFile(root.pinnedInfo, rootInfo) {
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		}
		recordDirectDir(rootInfo, cleanRoot)
		rootKey := fileIdentityKeyOf(rootInfo, cleanRoot)
		activeAncestors := map[fileIdentityKey][]seenWalkDirIdentity{
			rootKey: {{dirInfo: rootInfo}},
		}
		walkedDirs := map[fileIdentityKey][]seenWalkDirIdentity{
			rootKey: {{dirInfo: rootInfo, walkedDirectly: true, minDepth: 0}},
		}
		var rootNativeManifest string
		if root.isNativeRoot && cleanRoot != "" {
			rootNativeManifest = filepath.Join(cleanRoot, "SKILL.md")
		}
		if err := walkDir(root, cleanRoot, root.dir, cleanRoot, cleanRoot, true, rootInfo, rootNativeManifest, 0, activeAncestors, walkedDirs); err != nil {
			return codexSkillCatalog{}, err
		}
	}

	// Upgrade any symlink-discovered records to exact on-disk directory casing
	// BEFORE rule evaluation, failing closed if true disk spelling cannot be
	// confirmed (P1-2, P2-3).
	upgradeOnDiskPaths := func() error {
		for _, rec := range allDiscovered {
			if rec.directOnDisk {
				continue
			}
			trueDir, ok, err := resolveOnDiskCanonicalDir(rec.graphDir, rec.dirInfo, rec.rootLabel)
			if err != nil {
				return err
			}
			if !ok {
				return ErrSkillDirectoryUnreadable
			}
			rec.skill.Path = filepath.Join(trueDir, "SKILL.md")
			if rec.nameFromDir {
				if upgraded := collapseSkillWhitespace(filepath.Base(trueDir)); upgraded != "" && len([]rune(upgraded)) <= 64 {
					rec.skill.Name = upgraded
				}
			}
			rec.directOnDisk = true
		}
		for _, unproj := range unprojectedByGraph {
			if unproj.directOnDisk {
				continue
			}
			trueDir, ok, err := resolveOnDiskCanonicalDir(unproj.graphDir, unproj.dirInfo, "Codex skills")
			if err != nil {
				return err
			}
			if !ok {
				return ErrSkillDirectoryUnreadable
			}
			unproj.canonicalPath = filepath.Join(trueDir, "SKILL.md")
			unproj.dirName = filepath.Base(trueDir)
			unproj.directOnDisk = true
		}
		return nil
	}
	// Deduplicate allDiscovered by physical (manifestInfo, dirInfo) identity
	// after on-disk path upgrade so normalization-equivalent paths (e.g. APFS
	// NFC vs NFD) can never split into a winner and a self-disabling loser (P1-2).
	dedupeDiscoveredByPhysicalIdentity := func() {
		if len(allDiscovered) <= 1 {
			return
		}
		byKey := make(map[fileIdentityKey][]*codexDiscoveredSkill, len(allDiscovered))
		unique := make([]*codexDiscoveredSkill, 0, len(allDiscovered))
		for _, rec := range allDiscovered {
			key := fileIdentityKeyOf(rec.dirInfo, rec.graphDir)
			var existing *codexDiscoveredSkill
			for _, prior := range byKey[key] {
				if rec.manifestInfo != nil && prior.manifestInfo != nil && rec.dirInfo != nil && prior.dirInfo != nil &&
					os.SameFile(prior.manifestInfo, rec.manifestInfo) && os.SameFile(prior.dirInfo, rec.dirInfo) {
					existing = prior
					break
				}
			}
			if existing != nil {
				duplicateCount++
				if rec.nativeDiscoverable {
					existing.nativeDiscoverable = true
				}
				if rec.nativeEntryOverflow {
					existing.nativeEntryOverflow = true
				}
				for _, ep := range rec.nativeEntryPaths {
					existing.addNativeEntryPath(ep, forProjection)
				}
				if rec.sourcePriority < existing.sourcePriority {
					existing.sourcePriority = rec.sourcePriority
					existing.skill.Source = rec.skill.Source
				}
				continue
			}
			byKey[key] = append(byKey[key], rec)
			unique = append(unique, rec)
		}
		allDiscovered = unique
	}
	unifyUserRulesToOnDiskPaths := func() error {
		for i := range rules {
			rule := &rules[i]
			if rule.fileInfo == nil {
				continue
			}
			if rule.fileInfo.IsDir() {
				if directDir, ok := lookupDirectDirByIdentity(rule.fileInfo, rule.canonicalPath); ok {
					rule.canonicalPath = directDir
				} else if directDir, ok := lookupDirectDirByIdentity(rule.fileInfo, rule.configuredPath); ok {
					rule.canonicalPath = directDir
				} else if rule.canonicalPath != "" {
					if trueDir, ok, err := resolveOnDiskCanonicalDir(canonicalDirByIdentity(rule.fileInfo, rule.canonicalPath), rule.fileInfo, "Codex skills"); err != nil {
						return err
					} else if ok {
						rule.canonicalPath = trueDir
					}
				}
				continue
			}
			matched := false
			for _, rec := range allDiscovered {
				if rec.manifestInfo != nil && rec.dirInfo != nil &&
					os.SameFile(rule.fileInfo, rec.manifestInfo) &&
					(rule.parentDirInfo == nil || os.SameFile(rule.parentDirInfo, rec.dirInfo)) {
					rule.canonicalPath = rec.skill.Path
					matched = true
					break
				}
			}
			if matched {
				continue
			}
			for _, unproj := range unprojectedByGraph {
				if unproj.manifestInfo != nil && unproj.dirInfo != nil &&
					os.SameFile(rule.fileInfo, unproj.manifestInfo) &&
					(rule.parentDirInfo == nil || os.SameFile(rule.parentDirInfo, unproj.dirInfo)) {
					rule.canonicalPath = unproj.canonicalPath
					matched = true
					break
				}
			}
			if matched || rule.parentDirInfo == nil || rule.canonicalPath == "" {
				continue
			}
			parentDir := filepath.Dir(rule.canonicalPath)
			if directDir, ok := lookupDirectDirByIdentity(rule.parentDirInfo, parentDir); ok {
				rule.canonicalPath = filepath.Join(directDir, filepath.Base(rule.canonicalPath))
			} else if trueDir, ok, err := resolveOnDiskCanonicalDir(canonicalDirByIdentity(rule.parentDirInfo, parentDir), rule.parentDirInfo, "Codex skills"); err != nil {
				return err
			} else if ok {
				rule.canonicalPath = filepath.Join(trueDir, filepath.Base(rule.canonicalPath))
			}
		}
		return nil
	}

	if err := upgradeOnDiskPaths(); err != nil {
		return codexSkillCatalog{}, err
	}
	dedupeDiscoveredByPhysicalIdentity()
	if err := unifyUserRulesToOnDiskPaths(); err != nil {
		return codexSkillCatalog{}, err
	}

	var (
		enabledEntries  []*codexDiscoveredSkill
		disabledEntries []*codexDiscoveredSkill
	)
	for _, rec := range allDiscovered {
		enabled, explicitlyEnabled := resolveCodexSkillEnabled(
			rules,
			rec.skill.Path,
			filepath.Dir(rec.skill.Path),
			rec.manifestInfo,
			rec.dirInfo,
			rec.skill.Name,
			rec.skill.Source,
		)
		rec.skill.Enabled = enabled
		rec.explicitlyEnabled = explicitlyEnabled
		if enabled {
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
			suppressedDuplicateRecs = append(suppressedDuplicateRecs, entry)
			continue
		}
		seenEnabledCopy[key] = true
		dedupedEnabled = append(dedupedEnabled, entry)
	}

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
	projectedDirs := make([]string, 0, selectedCount)
	for i := range selectedCount {
		projectedEnabled[i] = orderedEnabled[i].skill
		projectedDirs = append(projectedDirs, orderedEnabled[i].graphDir)
	}

	if hooks != nil && hooks.onAfterPhase1 != nil {
		hooks.onAfterPhase1()
	}

	// Phase 2: Projecting a skill discovered at depth >= 2 into
	// CODEX_HOME/skills/linger-local-<24hex> mounts its directory at depth 1,
	// shifting descendants up to 5 levels below it into Codex CLI's 6-level
	// scan horizon. Re-stat every directory before cache reuse so concurrent
	// directory replacements invalidate stale Phase 1 caches (P1-7).
	isAlreadyDiscoveredManifest := func(graphDir string, manifestInfo, dirInfo os.FileInfo) bool {
		manifestKey := filepath.Join(graphDir, "SKILL.md")
		if seenCanonical[manifestKey] != nil {
			return true
		}
		if manifestInfo == nil || dirInfo == nil {
			return false
		}
		dirKey := fileIdentityKeyOf(dirInfo, graphDir)
		for _, prior := range seenByDirKey[dirKey] {
			if os.SameFile(prior.manifestInfo, manifestInfo) && os.SameFile(prior.dirInfo, dirInfo) {
				return true
			}
		}
		return false
	}
	var walkProjectedSubtree func(rec *codexDiscoveredSkill, currentDir, currentCanonicalDir, currentDirectDir string, directFromRoot bool, currentDirInfo os.FileInfo, projectedDepth int, activeAncestors, walked map[fileIdentityKey][]seenWalkDirIdentity) error
	walkProjectedSubtree = func(rec *codexDiscoveredSkill, currentDir, currentCanonicalDir, currentDirectDir string, directFromRoot bool, currentDirInfo os.FileInfo, projectedDepth int, activeAncestors, walked map[fileIdentityKey][]seenWalkDirIdentity) error {
		freshInfo, freshErr := os.Stat(currentCanonicalDir)
		if freshErr != nil {
			if isPermissionError(freshErr) {
				return ErrSkillDirectoryUnreadable
			}
			if errors.Is(freshErr, os.ErrNotExist) {
				return nil
			}
			return ErrSkillDirectoryUnreadable
		}
		if !freshInfo.IsDir() {
			return nil
		}
		if currentDirInfo != nil && !os.SameFile(currentDirInfo, freshInfo) {
			return ErrSkillDirectoryUnreadable
		}
		currentDirInfo = freshInfo
		scanRes, err := scanDirFreshInPhase2(currentCanonicalDir, rec.rootLabel, currentDirInfo, maxCodexSkillNestedDirEntries, projectedDepth < maxCodexSkillWalkDepth)
		if err != nil {
			return err
		}
		if directFromRoot && currentDirectDir != "" {
			recordDirectDir(currentDirInfo, currentDirectDir)
		}
		if projectedDepth > 1 && scanRes.hasExactManifest {
			insp := inspectConfinedManifestCached(currentCanonicalDir, inspectedManifestCache, hooks)
			switch insp.state {
			case manifestUnreadable:
				return ErrSkillDirectoryUnreadable
			case manifestSymlink:
				if err := handleManifestSymlink(currentCanonicalDir, false, insp, "projected Skill subtree"); err != nil {
					return err
				}
			case manifestRegularValid, manifestUnprojectedRegular:
				if !isAlreadyDiscoveredManifest(currentCanonicalDir, insp.info, currentDirInfo) {
					if err := recordUnprojected(codexSkillRoot{source: rec.skill.Source}, currentCanonicalDir, currentDirectDir, directFromRoot, currentDirInfo, insp, ""); err != nil {
						return err
					}
				}
			}
		}
		if projectedDepth >= maxCodexSkillWalkDepth {
			return nil
		}
		for _, entry := range scanRes.subdirs {
			entryPath := filepath.Join(currentDir, entry.Name())
			entryInfo, lstatErr := os.Lstat(entryPath)
			if lstatErr != nil {
				if isPermissionError(lstatErr) {
					return ErrSkillDirectoryUnreadable
				}
				if !errors.Is(lstatErr, os.ErrNotExist) {
					recordUnsafeDir(currentCanonicalDir, false, "directory entry could not be verified inside projected Skill subtree")
				}
				continue
			}
			if entryInfo.Mode().IsRegular() {
				continue
			}
			isLink := isLinkFileInfo(entryInfo)
			if entryInfo.Mode()&os.ModeIrregular != 0 && !isLink {
				continue
			}
			canonicalDir, err := resolveEntryLink(entryPath, entryInfo)
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				if !errors.Is(err, os.ErrNotExist) {
					recordUnsafeDir(currentCanonicalDir, false, "unresolvable directory link inside projected Skill subtree")
				} else if _, statErr := os.Stat(entryPath); isPermissionError(statErr) {
					return ErrSkillDirectoryUnreadable
				} else if !errors.Is(statErr, os.ErrNotExist) {
					recordUnsafeDir(currentCanonicalDir, false, "unresolvable directory link inside projected Skill subtree")
				}
				continue
			}
			canonicalDir = filepath.Clean(canonicalDir)
			dirInfo, err := os.Stat(canonicalDir)
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				if isLink && !errors.Is(err, os.ErrNotExist) {
					recordUnsafeDir(currentCanonicalDir, false, "directory link target could not be verified inside projected Skill subtree")
				}
				continue
			}
			if !dirInfo.IsDir() {
				continue
			}
			canonicalDir = canonicalDirByIdentity(dirInfo, canonicalDir)
			dirKey := fileIdentityKeyOf(dirInfo, canonicalDir)
			if !isWithinAnyCanonicalRoot(allowedCanonicalRoots, canonicalDir) && !seenAllowedRoot[canonicalDir] {
				recordUnsafeDir(currentCanonicalDir, false, "symlink resolves outside allowed Skill roots")
				continue
			}
			if isLink {
				addDirAliasEdge(currentCanonicalDir, canonicalDir)
			}
			if hasVisitedDir(activeAncestors, dirKey, dirInfo) {
				recordUnsafeDir(currentCanonicalDir, false, "symlink cycle back to ancestor directory")
				continue
			}
			childProjectedDepth := projectedDepth + 1
			childDirectFromRoot := directFromRoot && !isLink
			// Invalidate stale cached child scan if its state changed since Phase 1.
			if cachedChild := scannedDirCache[canonicalDir]; cachedChild != nil && !sameDirCacheState(cachedChild.dirInfo, dirInfo) {
				delete(scannedDirCache, canonicalDir)
				delete(parentDiskIndexCache, canonicalDir)
			}
			childDirectDir := ""
			if childDirectFromRoot && currentDirectDir != "" {
				childDirectDir = filepath.Join(currentDirectDir, entry.Name())
				recordDirectDir(dirInfo, childDirectDir)
			}
			var matched *seenWalkDirIdentity
			for i := range walked[dirKey] {
				if os.SameFile(walked[dirKey][i].dirInfo, dirInfo) {
					matched = &walked[dirKey][i]
					break
				}
			}
			if matched != nil {
				needDirectUpgrade := childDirectFromRoot && !matched.walkedDirectly
				needDeeperWalk := childProjectedDepth < matched.minDepth
				if needDirectUpgrade {
					matched.walkedDirectly = true
				}
				if needDeeperWalk {
					matched.minDepth = childProjectedDepth
				}
				if !needDirectUpgrade && !needDeeperWalk {
					continue
				}
			} else {
				walked[dirKey] = append(walked[dirKey], seenWalkDirIdentity{
					dirInfo:        dirInfo,
					walkedDirectly: childDirectFromRoot,
					minDepth:       childProjectedDepth,
				})
			}
			activeAncestors[dirKey] = append(activeAncestors[dirKey], seenWalkDirIdentity{dirInfo: dirInfo})
			walkErr := walkProjectedSubtree(rec, entryPath, canonicalDir, childDirectDir, childDirectFromRoot, dirInfo, childProjectedDepth, activeAncestors, walked)
			activeAncestors[dirKey] = activeAncestors[dirKey][:len(activeAncestors[dirKey])-1]
			if walkErr != nil {
				return walkErr
			}
		}
		return nil
	}
	// Phase 2 uses a fresh phase-local walked table (never skipping based on
	// Phase 1 globalWalkedDirs) and re-enumerates directories from a fresh
	// non-blocking FD via scanDirFreshInPhase2 so equal-mtime/equal-size swaps
	// between Phase 1 and Phase 2 are always caught while unchanged physical
	// directories are not double-counted toward MaxCodexSkillScanDirs (P1-8).
	phase2Walked := make(map[fileIdentityKey][]seenWalkDirIdentity, selectedCount)
	for i := range selectedCount {
		rec := orderedEnabled[i]
		projDir := projectedDirs[i]
		startDir := filepath.Dir(rec.skill.Path)
		startInfo, statErr := os.Stat(startDir)
		if statErr != nil {
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		}
		projKey := fileIdentityKeyOf(startInfo, projDir)
		var matched *seenWalkDirIdentity
		for j := range phase2Walked[projKey] {
			if os.SameFile(phase2Walked[projKey][j].dirInfo, startInfo) {
				matched = &phase2Walked[projKey][j]
				break
			}
		}
		if matched != nil {
			needDirectUpgrade := rec.directOnDisk && !matched.walkedDirectly
			needDeeperWalk := 1 < matched.minDepth
			if needDirectUpgrade {
				matched.walkedDirectly = true
			}
			if needDeeperWalk {
				matched.minDepth = 1
			}
			if !needDirectUpgrade && !needDeeperWalk {
				continue
			}
		} else {
			phase2Walked[projKey] = append(phase2Walked[projKey], seenWalkDirIdentity{
				dirInfo:        startInfo,
				walkedDirectly: rec.directOnDisk,
				minDepth:       1,
			})
		}
		activeAncestors := map[fileIdentityKey][]seenWalkDirIdentity{
			projKey: {{dirInfo: startInfo}},
		}
		if err := walkProjectedSubtree(rec, startDir, projDir, startDir, rec.directOnDisk, startInfo, 1, activeAncestors, phase2Walked); err != nil {
			return codexSkillCatalog{}, err
		}
	}

	if err := upgradeOnDiskPaths(); err != nil {
		return codexSkillCatalog{}, err
	}
	if err := unifyUserRulesToOnDiskPaths(); err != nil {
		return codexSkillCatalog{}, err
	}

	reachableProjectedRoots := computeReachableDirRoots(projectedDirs, dirAliasEdges)
	if nativeVisibilityErr == nil && hasReachableAliasCycle(projectedDirs, dirAliasEdges) {
		nativeVisibilityErr = fmt.Errorf("%w: projected Skill subtree contains symlink directory cycle", ErrCodexNativeVisibilityUnsafe)
	}
	if nativeVisibilityErr == nil && len(unsafeSubtreeDirs) > 0 {
		for _, unsafeDir := range unsafeSubtreeDirs {
			if isReachableFromDirRoots(reachableProjectedRoots, unsafeDir) {
				nativeVisibilityErr = fmt.Errorf("%w: projected Skill subtree contains unsafe symlink", ErrCodexNativeVisibilityUnsafe)
				break
			}
		}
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

	var unprojectedSuppressed []codexUnprojectedManifest
	for _, unproj := range unprojectedByGraph {
		if !unproj.nativeVisible && !isReachableFromDirRoots(reachableProjectedRoots, unproj.graphDir) {
			continue
		}
		unprojectedSuppressed = append(unprojectedSuppressed, *unproj)
	}
	slices.SortFunc(unprojectedSuppressed, func(a, b codexUnprojectedManifest) int {
		return strings.Compare(a.canonicalPath, b.canonicalPath)
	})

	// Build suppressedPaths with early bounded enforcement (P1-6) while
	// ensuring no rule ever suppresses a selected winning physical manifest (P1-2).
	var suppressedPaths []string
	if forProjection {
		projectedWinnerByKey := make(map[fileIdentityKey][]*codexDiscoveredSkill, selectedCount)
		for i := range selectedCount {
			rec := orderedEnabled[i]
			if rec.dirInfo != nil {
				k := fileIdentityKeyOf(rec.dirInfo, rec.graphDir)
				projectedWinnerByKey[k] = append(projectedWinnerByKey[k], rec)
			}
		}
		matchesProjectedWinner := func(manifestInfo, dirInfo os.FileInfo, graphDir string) bool {
			if manifestInfo == nil || dirInfo == nil {
				return false
			}
			k := fileIdentityKeyOf(dirInfo, graphDir)
			for _, w := range projectedWinnerByKey[k] {
				if w.manifestInfo != nil && w.dirInfo != nil &&
					os.SameFile(w.manifestInfo, manifestInfo) && os.SameFile(w.dirInfo, dirInfo) {
					return true
				}
			}
			return false
		}
		suppressedPathSet := make(map[string]struct{})
		addSuppressed := func(p string) error {
			if p == "" {
				return nil
			}
			if _, exists := suppressedPathSet[p]; exists {
				return nil
			}
			if len(suppressedPaths) >= maxCodexProjectedSkillRules {
				return fmt.Errorf("%w: projected Skill rule count exceeds %d", ErrCodexConfigLimitExceeded, maxCodexProjectedSkillRules)
			}
			suppressedPathSet[p] = struct{}{}
			suppressedPaths = append(suppressedPaths, p)
			return nil
		}
		for _, list := range [][]*codexDiscoveredSkill{disabledEntries, omittedRecs, suppressedDuplicateRecs} {
			for _, rec := range list {
				if matchesProjectedWinner(rec.manifestInfo, rec.dirInfo, rec.graphDir) {
					continue
				}
				if rec.nativeEntryOverflow {
					return codexSkillCatalog{}, fmt.Errorf("%w: projected Skill rule count exceeds %d", ErrCodexConfigLimitExceeded, maxCodexProjectedSkillRules)
				}
				if err := addSuppressed(rec.skill.Path); err != nil {
					return codexSkillCatalog{}, err
				}
				for _, entryPath := range rec.nativeEntryPaths {
					if err := addSuppressed(entryPath); err != nil {
						return codexSkillCatalog{}, err
					}
				}
			}
		}
		for _, unproj := range unprojectedSuppressed {
			if matchesProjectedWinner(unproj.manifestInfo, unproj.dirInfo, unproj.graphDir) {
				continue
			}
			if unproj.nativeEntryOverflow {
				return codexSkillCatalog{}, fmt.Errorf("%w: projected Skill rule count exceeds %d", ErrCodexConfigLimitExceeded, maxCodexProjectedSkillRules)
			}
			if err := addSuppressed(unproj.canonicalPath); err != nil {
				return codexSkillCatalog{}, err
			}
			for _, entryPath := range unproj.nativeEntryPaths {
				if err := addSuppressed(entryPath); err != nil {
					return codexSkillCatalog{}, err
				}
			}
		}
		sort.Strings(suppressedPaths)
	}

	return codexSkillCatalog{
		ProjectedEnabled:      projectedEnabled,
		ProjectedRecords:      orderedEnabled[:selectedCount],
		Disabled:              disabled,
		Omitted:               omitted,
		SuppressedDuplicates:  suppressedDuplicates,
		UnprojectedSuppressed: unprojectedSuppressed,
		SuppressedPaths:       suppressedPaths,
		AllowedCanonicalRoots: allowedCanonicalRoots,
		UserRules:             rules,
		NativeVisibilityErr:   nativeVisibilityErr,
		TotalEnabledCount:     totalEnabled,
		OmittedCount:          len(omitted),
		DuplicateCount:        duplicateCount,
		SkippedInvalidCount:   skippedInvalidCount,
		Truncated:             truncated,
	}, nil
}

func isWithinOrEqualCanonicalRoot(root, target string) bool {
	_, ok := relativePathWithinCanonicalRoot(root, target)
	return ok
}

func relativePathWithinCanonicalRoot(root, target string) (string, bool) {
	if root == "" || target == "" {
		return "", false
	}
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return "", false
	}
	if rel == ".." || filepath.IsAbs(rel) || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return rel, true
}

func isPermissionError(err error) bool {
	return err != nil && (errors.Is(err, os.ErrPermission) || os.IsPermission(err))
}

// stripPathError recursively removes host filesystem paths from *os.LinkError
// and *os.PathError across arbitrarily nested single-unwrap and multi-unwrap
// (errors.Join) error trees while preserving every branch for errors.Is.
func stripPathError(err error) error {
	sanitized, _ := stripPathErrorWalk(err)
	return sanitized
}

func stripPathErrorWalk(err error) (error, bool) {
	if err == nil {
		return nil, false
	}
	if linkErr, ok := err.(*os.LinkError); ok { //nolint:errorlint // intentionally inspect direct concrete wrapper before recursing through Unwrap
		inner, _ := stripPathErrorWalk(linkErr.Err)
		if inner == nil {
			return errors.New(linkErr.Op), true
		}
		return fmt.Errorf("%s: %w", linkErr.Op, inner), true
	}
	if pathErr, ok := err.(*os.PathError); ok { //nolint:errorlint // intentionally inspect direct concrete wrapper before recursing through Unwrap
		inner, _ := stripPathErrorWalk(pathErr.Err)
		if inner == nil {
			return errors.New(pathErr.Op), true
		}
		return fmt.Errorf("%s: %w", pathErr.Op, inner), true
	}
	if multi, ok := err.(interface{ Unwrap() []error }); ok {
		parts := multi.Unwrap()
		sanitized := make([]error, 0, len(parts))
		changed := false
		for _, part := range parts {
			if part == nil {
				continue
			}
			sp, partChanged := stripPathErrorWalk(part)
			if partChanged {
				changed = true
			}
			sanitized = append(sanitized, sp)
		}
		if !changed {
			return err, false
		}
		return errors.Join(sanitized...), true
	}
	if single, ok := err.(interface{ Unwrap() error }); ok {
		inner := single.Unwrap()
		if inner == nil {
			return err, false
		}
		sanitizedInner, changed := stripPathErrorWalk(inner)
		if !changed {
			return err, false
		}
		// Never copy untrusted outer wrapper prefix text (e.g.
		// fmt.Errorf("scan %s: %w", secretPath, pathErr)) which could embed
		// host paths (P2-3); returning sanitizedInner preserves the entire
		// errors.Is chain safely.
		return sanitizedInner, true
	}
	return err, false
}

// computeReachableDirRoots expands startDirs across normal directory containment
// and recorded safe symlink alias edges using cycle-safe BFS.
func computeReachableDirRoots(startDirs []string, aliasEdges map[string][]string) []string {
	if len(startDirs) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(startDirs))
	queue := make([]string, 0, len(startDirs))
	for _, dir := range startDirs {
		if dir == "" || seen[dir] {
			continue
		}
		seen[dir] = true
		queue = append(queue, dir)
	}
	for head := 0; head < len(queue); head++ {
		current := queue[head]
		for edgeParent, targets := range aliasEdges {
			if !isWithinOrEqualCanonicalRoot(current, edgeParent) {
				continue
			}
			for _, target := range targets {
				if target == "" || seen[target] {
					continue
				}
				seen[target] = true
				queue = append(queue, target)
			}
		}
	}
	return queue
}

func isReachableFromDirRoots(roots []string, targetDir string) bool {
	for _, root := range roots {
		if isWithinOrEqualCanonicalRoot(root, targetDir) {
			return true
		}
	}
	return false
}

// hasReachableAliasCycle reports whether any directory reachable from startDirs
// via containment plus aliasEdges can reach an active ancestor or revisit an
// in-progress node (distinguishing true cycles from acyclic DAG shared aliases).
func hasReachableAliasCycle(startDirs []string, aliasEdges map[string][]string) bool {
	if len(startDirs) == 0 || len(aliasEdges) == 0 {
		return false
	}
	const (
		stateUnvisited = 0
		stateVisiting  = 1
		stateVisited   = 2
	)
	state := make(map[string]int, len(startDirs))
	var stack []string
	var dfs func(node string) bool
	dfs = func(node string) bool {
		state[node] = stateVisiting
		stack = append(stack, node)
		for edgeParent, targets := range aliasEdges {
			if !isWithinOrEqualCanonicalRoot(node, edgeParent) {
				continue
			}
			for _, target := range targets {
				if target == "" {
					continue
				}
				// Back-edge to any active ancestor (equal to or containing an
				// active node on the current DFS stack) forms a directory cycle.
				for _, ancestor := range stack {
					if isWithinOrEqualCanonicalRoot(target, ancestor) {
						return true
					}
				}
				if state[target] == stateVisiting {
					return true
				}
				if state[target] == stateUnvisited {
					if dfs(target) {
						return true
					}
				}
			}
		}
		stack = stack[:len(stack)-1]
		state[node] = stateVisited
		return false
	}
	for _, dir := range startDirs {
		if dir == "" || state[dir] != stateUnvisited {
			continue
		}
		if dfs(dir) {
			return true
		}
	}
	return false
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

func compileCodexSkillRules(entries []codexSkillConfigEntry, sharedHome, userHome string) ([]compiledCodexSkillRule, error) {
	if len(entries) == 0 {
		return nil, nil
	}
	// Reject oversized [[skills.config]] tables immediately before running
	// symlink resolution, Stat, or O(N*M) rule matching (P2-3).
	if len(entries) > maxCodexProjectedSkillRules {
		return nil, fmt.Errorf("%w: Skill rule count exceeds %d", ErrCodexConfigLimitExceeded, maxCodexProjectedSkillRules)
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
		rawPath := entry.Path
		trimmedName := strings.TrimSpace(entry.Name)
		if rawPath == "" && trimmedName == "" {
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
			if resolved, err := resolveRealFilePath(configured); err == nil && resolved != "" {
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
			name:           trimmedName,
			enabled:        *entry.Enabled,
		})
	}
	return rules, nil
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

// isCodexPathURIPercentEncodedByte matches Rust url 2.5.9's PATH percent-encode
// set (CONTROLS + FRAGMENT + QUERY + PATH in url/src/parser.rs) plus segment
// delimiters ('%', '/', '\\') used by Url::from_file_path and PathUri::join.
func isCodexPathURIPercentEncodedByte(b byte) bool {
	if b <= 0x1f || b >= 0x7f {
		return true
	}
	switch b {
	case ' ', '"', '#', '%', '/', '<', '>', '?', '\\', '^', '`', '{', '}':
		return true
	default:
		return false
	}
}

func stripCodexURLTabNewline(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '\t' || s[i] == '\n' || s[i] == '\r' {
			continue
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// codexTransformURLJoinName mirrors Rust local_file_system.rs's UTF-8 lossy
// conversion (OsStr::to_string_lossy) followed by WHATWG Url::join stripping
// ASCII tab/LF/CR (0x09, 0x0A, 0x0D).
func codexTransformURLJoinName(rawName string) string {
	return stripCodexURLTabNewline(strings.ToValidUTF8(rawName, "\ufffd"))
}

// codexPathURISegmentEncodedLen returns the exact byte length of a single path
// segment after WHATWG / Rust url 2.5.9 percent-encoding.
func codexPathURISegmentEncodedLen(seg string) int {
	n := 0
	for i := 0; i < len(seg); i++ {
		if isCodexPathURIPercentEncodedByte(seg[i]) {
			n += 3
		} else {
			n++
		}
	}
	return n
}

func codexCLIStatErrBytes(err error) int {
	if err == nil || errors.Is(err, os.ErrNotExist) {
		return codexCLINOENTErrorBytes
	}
	// Rust std::io::Error formats OS errors as "<description> (os error N)".
	return max(len(err.Error())+14, codexCLINOENTErrorBytes)
}

type codexBFSEntryKind uint8

const (
	codexBFSSkip codexBFSEntryKind = iota
	codexBFSEntryOnly
	codexBFSRegular
	codexBFSDir
	codexBFSError
)

// codexBFSClassifyRawEntry executes the single unified Rust
// codex-rs/exec-server/src/local_file_system.rs pipeline for one sorted
// directory entry:
//  1. Pre-filter dangling symlinks (Lstat is symlink && Stat is ENOENT -> skip).
//  2. Apply Rust OsStr::to_string_lossy + WHATWG Url::join control stripping.
//  3. Classify and Stat at the transformed joinedPath (never the pre-join raw
//     path) so "\tzz" pointing onto sibling dir "zz" classifies as a directory
//     and non-UTF-8 Linux names incur ENOENT error-message bytes (P1-3).
func codexBFSClassifyRawEntry(dir, rawName string, entryType os.FileMode) (kind codexBFSEntryKind, joinedName, joinedPath string, encodedJoinedLen, errBytes int, joinedStat os.FileInfo) {
	// Step 1: Pre-filter dangling symlinks on the raw entry.
	rawPath := filepath.Join(dir, rawName)
	rawIsSymlink := entryType&os.ModeSymlink != 0
	if entryType == 0 {
		if li, lerr := os.Lstat(rawPath); lerr == nil {
			rawIsSymlink = li.Mode()&os.ModeSymlink != 0
		}
	}
	if rawIsSymlink {
		if _, stErr := os.Stat(rawPath); errors.Is(stErr, os.ErrNotExist) {
			return codexBFSSkip, "", "", 0, 0, nil
		}
	}

	// Step 2: Lossy UTF-8 + Url::join tab/LF/CR transform.
	joinedName = codexTransformURLJoinName(rawName)
	joinedPath = filepath.Join(dir, joinedName)
	encodedJoinedLen = codexPathURISegmentEncodedLen(joinedName)

	// Step 3: Fast path when name is unchanged and d_type is unambiguous.
	if joinedName == rawName && !rawIsSymlink {
		switch {
		case entryType.IsRegular():
			return codexBFSRegular, joinedName, joinedPath, encodedJoinedLen, 0, nil
		case entryType.IsDir():
			return codexBFSDir, joinedName, joinedPath, encodedJoinedLen, 0, nil
		case entryType&(os.ModeNamedPipe|os.ModeSocket|os.ModeDevice) != 0:
			return codexBFSEntryOnly, joinedName, joinedPath, 0, 0, nil
		}
	}

	// Step 4: Stat & classify at the transformed joinedPath.
	st, statErr := os.Stat(joinedPath)
	if statErr != nil {
		if joinedName == rawName && errors.Is(statErr, os.ErrNotExist) {
			return codexBFSSkip, "", "", 0, 0, nil
		}
		return codexBFSError, joinedName, joinedPath, encodedJoinedLen, codexCLIStatErrBytes(statErr), nil
	}
	if st.IsDir() {
		return codexBFSDir, joinedName, joinedPath, encodedJoinedLen, 0, st
	}
	linfo, lerr := os.Lstat(joinedPath)
	if lerr == nil && linfo.Mode().IsRegular() {
		return codexBFSRegular, joinedName, joinedPath, encodedJoinedLen, 0, st
	}
	return codexBFSEntryOnly, joinedName, joinedPath, 0, 0, st
}

// codexPathURIDirPrefixLen returns the exact byte length of the percent-encoded
// file:// PathUri for absDir (without trailing slash), aligned with Codex
// CLI's local_file_system response byte accounting.
func codexPathURIDirPrefixLen(absDir string) int {
	slashed := filepath.ToSlash(filepath.Clean(absDir))
	switch {
	case strings.HasPrefix(slashed, "//"):
		// UNC path //server/share/... -> file://server/share/...
		rest := strings.TrimPrefix(slashed, "//")
		parts := strings.Split(rest, "/")
		n := len("file://")
		for i, part := range parts {
			if i > 0 {
				n++
			}
			n += codexPathURISegmentEncodedLen(part)
		}
		return n
	case len(slashed) >= 2 && isASCIILetter(slashed[0]) && slashed[1] == ':':
		// Windows drive path C:/foo/bar -> file:///C:/foo/bar
		n := len("file:///") + 2
		rest := strings.TrimPrefix(slashed[2:], "/")
		if rest == "" {
			return n
		}
		for _, part := range strings.Split(rest, "/") {
			n += 1 + codexPathURISegmentEncodedLen(part)
		}
		return n
	default:
		// POSIX absolute path /foo/bar -> file:///foo/bar
		n := len("file://")
		rest := strings.TrimPrefix(slashed, "/")
		if rest == "" {
			return n + 1
		}
		for _, part := range strings.Split(rest, "/") {
			n += 1 + codexPathURISegmentEncodedLen(part)
		}
		return n
	}
}

func readBoundedSkillDirEntries(f *os.File, perDirLimit, remainingTotal int, collectSubdirs bool) (skillDirScanResult, error) {
	dirInfo, statErr := f.Stat()
	if statErr != nil || !dirInfo.IsDir() {
		return skillDirScanResult{}, ErrSkillDirectoryUnreadable
	}
	effectiveLimit := perDirLimit
	exceedKind := skillScanLimitDirEntries
	if remainingTotal < effectiveLimit {
		effectiveLimit = remainingTotal
		exceedKind = skillScanLimitTotalEntries
	}
	if effectiveLimit < 0 {
		return skillDirScanResult{dirInfo: dirInfo, limitKind: exceedKind}, nil
	}

	res := skillDirScanResult{dirInfo: dirInfo}
	for res.entriesRead <= effectiveLimit {
		remaining := effectiveLimit + 1 - res.entriesRead
		batch := min(remaining, skillDirReadBatchSize)
		chunk, readErr := f.ReadDir(batch)
		for _, entry := range chunk {
			res.entriesRead++
			if res.entriesRead > effectiveLimit {
				res.limitKind = exceedKind
				return res, nil
			}
			name := entry.Name()
			entryType := entry.Type()
			if name == "SKILL.md" {
				res.hasExactManifest = true
			}
			if strings.HasPrefix(name, ".") {
				continue
			}
			if !isCandidateDirEntryType(entryType) {
				if name != "SKILL.md" {
					res.nonManifestRegular++
				}
				continue
			}
			if collectSubdirs {
				res.subdirs = append(res.subdirs, entry)
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return skillDirScanResult{}, ErrSkillDirectoryUnreadable
		}
		if len(chunk) == 0 {
			break
		}
	}
	if len(res.subdirs) > 1 {
		slices.SortFunc(res.subdirs, func(a, b os.DirEntry) int {
			return strings.Compare(a.Name(), b.Name())
		})
	}
	return res, nil
}

// scanBoundedSkillDir streams entries of dir in fixed-size batches using a
// pinned non-blocking directory handle (O_DIRECTORY|O_NONBLOCK on Unix) so
// FIFOs never block. Regular non-SKILL.md files and hidden entries are
// discarded immediately per batch.
func scanBoundedSkillDir(dir string, perDirLimit, remainingTotal int, collectSubdirs bool) (skillDirScanResult, error) {
	f, err := openDirNonBlocking(dir)
	if errors.Is(err, os.ErrNotExist) || isNotDirError(err) {
		return skillDirScanResult{}, nil
	}
	if err != nil {
		return skillDirScanResult{}, ErrSkillDirectoryUnreadable
	}
	defer f.Close()
	return readBoundedSkillDirEntries(f, perDirLimit, remainingTotal, collectSubdirs)
}

// normalizeSkillScanScopeLabel maps rootLabel to a fixed symbolic scope label
// so limit errors and logs never expose host paths, user subdirectory names,
// or raw plugin names.
func normalizeSkillScanScopeLabel(rootLabel string) string {
	switch rootLabel {
	case "~/.agents/skills", "~/.codex/skills", "$CODEX_HOME/skills", "Codex plugin cache", "Codex plugin skills", "projected Codex skills":
		return rootLabel
	default:
		return "Codex skills"
	}
}

func formatSkillScanEntriesLimitErr(limit int, rootLabel string) error {
	return fmt.Errorf("%w (%d entries in %s)", ErrSkillScanLimitExceeded, limit, normalizeSkillScanScopeLabel(rootLabel))
}

func formatSkillScanTotalEntriesLimitErr(rootLabel string) error {
	return fmt.Errorf("%w (%d total entries in %s)", ErrSkillScanLimitExceeded, MaxCodexSkillTotalScanEntries, normalizeSkillScanScopeLabel(rootLabel))
}

func formatSkillScanDirLimitErr(rootLabel string) error {
	return fmt.Errorf("%w (%d directories in %s)", ErrSkillScanLimitExceeded, MaxCodexSkillScanDirs, normalizeSkillScanScopeLabel(rootLabel))
}

func formatSkillScanProjectedReachabilityErr(detail string) error {
	return fmt.Errorf("%w (%s in projected Codex skills)", ErrSkillScanLimitExceeded, detail)
}

// readBoundedDirEntries reads at most maxEntries directory entries from dir in
// fixed-size batches using a pinned non-blocking directory handle
// (O_DIRECTORY|O_NONBLOCK on Unix) and returns them sorted by name. The bool
// result reports whether dir exceeded maxEntries.
func readBoundedDirEntries(dir string, maxEntries int) ([]os.DirEntry, bool, error) {
	f, err := openDirNonBlocking(dir)
	if errors.Is(err, os.ErrNotExist) || isNotDirError(err) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, ErrSkillDirectoryUnreadable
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
			return nil, false, ErrSkillDirectoryUnreadable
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
	if value == "" || value == "." || value == ".." || !utf8.ValidString(value) {
		return false
	}
	for _, r := range value {
		if r == '/' || r == '\\' || unicode.IsControl(r) {
			return false
		}
	}
	return true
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
// symbolic links inside the pinned skillsRoot handle in bounded batches while
// preserving Codex-owned entries (such as .system) and any unknown non-symlink
// files or directories. Removal continues past individual failures and returns
// all errors via errors.Join.
func cleanupProjectedCodexSkills(skillsRoot *os.Root, logger *slog.Logger) error {
	if skillsRoot == nil {
		return nil
	}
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
			errs = append(errs, fmt.Errorf("remove stale inherited Skill link %s: %w", name, stripPathError(err)))
		}
		return nil
	})
	if readErr != nil {
		errs = append(errs, stripPathError(readErr))
	}
	return errors.Join(errs...)
}

// rollbackCreatedCodexSkillLinks removes only the managed links created during
// the current PrepareCodexHome attempt using the same pinned skillsRoot handle
// so a concurrent directory rename cannot orphan links in the moved directory.
func rollbackCreatedCodexSkillLinks(skillsRoot *os.Root, createdLinks []string) error {
	if skillsRoot == nil || len(createdLinks) == 0 {
		return nil
	}
	var errs []error
	for _, name := range createdLinks {
		if !isManagedCodexSkillLinkName(name) {
			continue
		}
		if _, linkErr := skillsRoot.Readlink(name); linkErr != nil {
			continue
		}
		if err := skillsRoot.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, fmt.Errorf("rollback Skill link %s: %w", name, stripPathError(err)))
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
// appends run-scoped path suppression rules for disabled, omitted, preserved
// unmanaged, and losing native-discoverable duplicate skills (P2-1). Enforces
// maxCodexProjectedSkillRules on every append (P2-3).
func buildCodexSkillRules(catalog codexSkillCatalog, target string, linkNameByCanonical map[string]string) ([]projectedSkillRuleEntry, error) {
	var out []projectedSkillRuleEntry
	appendRule := func(entry projectedSkillRuleEntry) error {
		if len(out) >= maxCodexProjectedSkillRules {
			return fmt.Errorf("%w: projected Skill rule count exceeds %d", ErrCodexConfigLimitExceeded, maxCodexProjectedSkillRules)
		}
		out = append(out, entry)
		return nil
	}
	hasNameDisable := false

	// Part 1: Preserve user rules in their exact authored order while
	// deduplicating redundant consecutive/trailing identical path disables once
	// alias paths have been unified to on-disk spelling.
	lastTrailingDisable := make(map[string]bool)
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
		entry := projectedSkillRuleEntry{
			Path:    rulePath,
			Name:    rule.name,
			Enabled: rule.enabled,
		}
		if !entry.Enabled && entry.Path != "" && entry.Name == "" {
			if lastTrailingDisable[entry.Path] {
				continue
			}
			lastTrailingDisable[entry.Path] = true
		} else if entry.Enabled {
			if len(out) > 0 && out[len(out)-1] == entry {
				continue
			}
			clear(lastTrailingDisable)
		}
		if err := appendRule(entry); err != nil {
			return nil, err
		}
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
						if err := appendRule(projectedSkillRuleEntry{
							Path:    rec.skill.Path,
							Enabled: true,
						}); err != nil {
							return nil, err
						}
					}
					projectedManifest := filepath.Join(target, "skills", linkName, "SKILL.md")
					if projectedManifest != rulePath && projectedManifest != rec.skill.Path {
						if err := appendRule(projectedSkillRuleEntry{
							Path:    projectedManifest,
							Enabled: true,
						}); err != nil {
							return nil, err
						}
					}
				}
			}
		}
	}

	// Part 2: Append run-scoped suppression rules (enabled = false) in
	// deterministic order so disabled, omitted, preserved unmanaged, and losing
	// native duplicates remain suppressed even if earlier rules had enabled=true.
	for _, p := range catalog.SuppressedPaths {
		if lastTrailingDisable[p] {
			continue
		}
		if err := appendRule(projectedSkillRuleEntry{
			Path:    p,
			Enabled: false,
		}); err != nil {
			return nil, err
		}
		lastTrailingDisable[p] = true
	}
	return out, nil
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

// verifyPinnedSkillsDirUnchanged confirms that skillsDirPath on disk still
// refers to the exact non-symlink directory pinned by pinnedInfo (P1-7) and
// returns its verified canonical final path.
func verifyPinnedSkillsDirUnchanged(skillsDirPath string, pinnedInfo os.FileInfo, hooks *codexSkillTestHooks) (string, error) {
	if pinnedInfo == nil {
		return "", ErrSkillDirectoryUnreadable
	}
	resolveRealDir := resolveRealDirPath
	if hooks != nil && hooks.resolveRealDirPath != nil {
		resolveRealDir = hooks.resolveRealDirPath
	}
	linfo, lerr := os.Lstat(skillsDirPath)
	if lerr != nil {
		return "", fmt.Errorf("%w: Codex skills directory could not be verified", ErrCodexNativeVisibilityUnsafe)
	}
	if !linfo.IsDir() || isLinkFileInfo(linfo) || !os.SameFile(pinnedInfo, linfo) {
		return "", fmt.Errorf("%w: Codex skills directory changed during preparation", ErrCodexNativeVisibilityUnsafe)
	}
	resolved, rErr := resolveRealDir(skillsDirPath)
	if rErr != nil || resolved == "" {
		return "", ErrSkillDirectoryUnreadable
	}
	resolved = filepath.Clean(resolved)
	st, stErr := os.Stat(resolved)
	if stErr != nil || !st.IsDir() || !os.SameFile(pinnedInfo, st) {
		return "", fmt.Errorf("%w: Codex skills directory changed during preparation", ErrCodexNativeVisibilityUnsafe)
	}
	return resolved, nil
}

// auditPreservedSkillsRootEntries audits every preserved non-managed entry in
// CODEX_HOME/skills up to Codex CLI's 6-level scan horizon using strict
// breadth-first search (depth 1..6, P1-5) without deleting user files. Because
// BFS visits every directory at its shallowest depth first, a deep alias
// (e.g. a/b/c/d/e/link -> zz at depth 6) can never shadow a top-level zz visit
// at depth 1. Directories named "SKILL.md" are audited as directories rather
// than skipped as invalid manifests. Escaping symlinks, cycles, and unreadable
// or unconfirmed ENOENT link targets fail closed (P1-6); unmanaged SKILL.md
// files not matching an already-selected enabled managed Skill are returned
// for exact-path suppression and SkillDigest coverage.
func auditPreservedSkillsRootEntries(
	resolvedSkillsDir string,
	allowedCanonicalRoots []string,
	expectedRecordByLink map[string]*codexDiscoveredSkill,
	preservedNonManaged []preservedSkillsRootEntry,
	hooks *codexSkillTestHooks,
) (extraSuppressedPaths []string, extraUnprojected []codexUnprojectedManifest, err error) {
	if len(preservedNonManaged) == 0 {
		return nil, nil, nil
	}
	resolveEntryLink := resolveDirEntryLinkTarget
	if hooks != nil && hooks.resolveDirEntryLinkTarget != nil {
		resolveEntryLink = hooks.resolveDirEntryLinkTarget
	}

	preservedAllowedRoots := make([]string, 0, len(allowedCanonicalRoots)+1)
	seenAllowed := make(map[string]bool, len(allowedCanonicalRoots)+1)
	addAllowed := func(r string) {
		r = filepath.Clean(r)
		if r == "" || seenAllowed[r] {
			return
		}
		seenAllowed[r] = true
		preservedAllowedRoots = append(preservedAllowedRoots, r)
	}
	addAllowed(resolvedSkillsDir)
	for _, r := range allowedCanonicalRoots {
		addAllowed(r)
	}

	projectedWinnerByKey := make(map[fileIdentityKey][]*codexDiscoveredSkill, len(expectedRecordByLink))
	for _, rec := range expectedRecordByLink {
		if rec != nil && rec.dirInfo != nil {
			k := fileIdentityKeyOf(rec.dirInfo, rec.graphDir)
			projectedWinnerByKey[k] = append(projectedWinnerByKey[k], rec)
		}
	}
	matchesProjectedWinner := func(manifestInfo, dirInfo os.FileInfo, dirPath string) bool {
		if manifestInfo == nil || dirInfo == nil {
			return false
		}
		k := fileIdentityKeyOf(dirInfo, dirPath)
		for _, w := range projectedWinnerByKey[k] {
			if w.manifestInfo != nil && w.dirInfo != nil &&
				os.SameFile(w.manifestInfo, manifestInfo) && os.SameFile(w.dirInfo, dirInfo) {
				return true
			}
		}
		return false
	}

	suppressedSet := make(map[string]struct{})
	addSuppressed := func(p string) error {
		if p == "" {
			return nil
		}
		if _, exists := suppressedSet[p]; exists {
			return nil
		}
		if len(extraSuppressedPaths) >= maxCodexProjectedSkillRules {
			return fmt.Errorf("%w: projected Skill rule count exceeds %d", ErrCodexConfigLimitExceeded, maxCodexProjectedSkillRules)
		}
		suppressedSet[p] = struct{}{}
		extraSuppressedPaths = append(extraSuppressedPaths, p)
		return nil
	}
	unprojectedByKey := make(map[string]bool)
	recordPreservedManifest := func(canonicalDir, entryDir string, dirInfo os.FileInfo, insp confinedManifestInspection) error {
		if matchesProjectedWinner(insp.info, dirInfo, canonicalDir) {
			return nil
		}
		canonicalManifest := filepath.Join(canonicalDir, "SKILL.md")
		entryManifest := filepath.Join(entryDir, "SKILL.md")
		if err := addSuppressed(canonicalManifest); err != nil {
			return err
		}
		if entryManifest != canonicalManifest {
			if err := addSuppressed(entryManifest); err != nil {
				return err
			}
		}
		if !unprojectedByKey[canonicalManifest] {
			unprojectedByKey[canonicalManifest] = true
			extraUnprojected = append(extraUnprojected, codexUnprojectedManifest{
				canonicalPath: canonicalManifest,
				graphDir:      canonicalDir,
				manifestInfo:  insp.info,
				dirInfo:       dirInfo,
				source:        "codex",
				dirName:       filepath.Base(canonicalDir),
				size:          insp.size,
				headSHA:       insp.headSHA,
				nativeVisible: true,
				directOnDisk:  true,
			})
		}
		return nil
	}

	resolvePreservedTarget := func(entryPath string, entryInfo os.FileInfo) (canonicalDir string, dirInfo os.FileInfo, ok bool, err error) {
		resolved, resolveErr := resolveEntryLink(entryPath, entryInfo)
		if resolveErr != nil {
			if isPermissionError(resolveErr) {
				return "", nil, false, ErrSkillDirectoryUnreadable
			}
			// Only treat ENOENT from final-path resolution as genuinely absent
			// when Stat also confirms os.ErrNotExist (P1-6).
			if errors.Is(resolveErr, os.ErrNotExist) {
				_, stErr := os.Stat(entryPath)
				if errors.Is(stErr, os.ErrNotExist) {
					return "", nil, false, nil
				}
				if isPermissionError(stErr) {
					return "", nil, false, ErrSkillDirectoryUnreadable
				}
				return "", nil, false, fmt.Errorf("%w: unresolvable preserved link in projected Codex skills", ErrCodexNativeVisibilityUnsafe)
			}
			return "", nil, false, fmt.Errorf("%w: unresolvable preserved link in projected Codex skills", ErrCodexNativeVisibilityUnsafe)
		}
		resolved = filepath.Clean(resolved)
		st, statErr := os.Stat(resolved)
		if errors.Is(statErr, os.ErrNotExist) {
			return "", nil, false, nil
		}
		if statErr != nil {
			return "", nil, false, ErrSkillDirectoryUnreadable
		}
		if !st.IsDir() {
			return "", nil, false, nil
		}
		return resolved, st, true, nil
	}

	type preservedAuditNode struct {
		entryDir     string
		canonicalDir string
		dirInfo      os.FileInfo
		depth        int
		ancestors    []os.FileInfo
	}
	var queue []preservedAuditNode
	walked := make(map[fileIdentityKey][]os.FileInfo)
	markWalked := func(dirKey fileIdentityKey, dirInfo os.FileInfo) bool {
		for _, prior := range walked[dirKey] {
			if os.SameFile(prior, dirInfo) {
				return false
			}
		}
		walked[dirKey] = append(walked[dirKey], dirInfo)
		return true
	}

	manifestCache := make(map[fileIdentityKey][]confinedManifestInspection)
	sortedPreserved := append([]preservedSkillsRootEntry(nil), preservedNonManaged...)
	slices.SortFunc(sortedPreserved, func(a, b preservedSkillsRootEntry) int {
		return strings.Compare(a.name, b.name)
	})

	skillsRootInfo, rootStatErr := os.Stat(resolvedSkillsDir)
	if rootStatErr != nil || !skillsRootInfo.IsDir() {
		return nil, nil, ErrSkillDirectoryUnreadable
	}

	// Seed BFS queue with all depth-1 preserved directories/links first.
	for _, p := range sortedPreserved {
		// WHATWG Url::join resolves "\t.." / "..\n" etc. to the parent of
		// target/skills, allowing Codex CLI to climb out of the skills root.
		if codexTransformURLJoinName(p.name) == ".." {
			return nil, nil, fmt.Errorf("%w: preserved entry climbs out of projected Codex skills root via URL join", ErrCodexNativeVisibilityUnsafe)
		}
		if p.name == "SKILL.md" {
			insp := inspectConfinedManifestCached(resolvedSkillsDir, manifestCache, hooks)
			switch insp.state {
			case manifestUnreadable:
				return nil, nil, ErrSkillDirectoryUnreadable
			case manifestSymlink:
				if insp.symlinkStatErr == nil {
					return nil, nil, fmt.Errorf("%w: preserved SKILL.md manifest is a symlink in projected Codex skills", ErrCodexNativeVisibilityUnsafe)
				}
				if isPermissionError(insp.symlinkStatErr) {
					return nil, nil, ErrSkillDirectoryUnreadable
				}
				if !errors.Is(insp.symlinkStatErr, os.ErrNotExist) {
					return nil, nil, fmt.Errorf("%w: preserved SKILL.md symlink could not be verified in projected Codex skills", ErrCodexNativeVisibilityUnsafe)
				}
			case manifestRegularValid, manifestUnprojectedRegular:
				if err := recordPreservedManifest(resolvedSkillsDir, resolvedSkillsDir, skillsRootInfo, insp); err != nil {
					return nil, nil, err
				}
			}
			// Do NOT continue: if "SKILL.md" is a directory (e.g.
			// skills/SKILL.md/child/SKILL.md), fall through to enqueue it as a
			// depth-1 directory (P1-5).
		}
		if strings.HasPrefix(p.name, ".") {
			continue
		}
		entryPath := filepath.Join(resolvedSkillsDir, p.name)
		entryInfo, lstatErr := os.Lstat(entryPath)
		if errors.Is(lstatErr, os.ErrNotExist) {
			continue
		}
		if lstatErr != nil {
			if isPermissionError(lstatErr) {
				return nil, nil, ErrSkillDirectoryUnreadable
			}
			return nil, nil, fmt.Errorf("%w: preserved entry could not be verified in projected Codex skills", ErrCodexNativeVisibilityUnsafe)
		}
		isLink := isLinkFileInfo(entryInfo)
		if !entryInfo.IsDir() && !isLink {
			continue
		}
		canonicalDir, dirInfo, ok, resolveErr := resolvePreservedTarget(entryPath, entryInfo)
		if resolveErr != nil {
			return nil, nil, resolveErr
		}
		if !ok {
			continue
		}
		if os.SameFile(skillsRootInfo, dirInfo) {
			return nil, nil, fmt.Errorf("%w: preserved directory link forms cycle in projected Codex skills", ErrCodexNativeVisibilityUnsafe)
		}
		if isLink && !isWithinAnyCanonicalRoot(preservedAllowedRoots, canonicalDir) && !seenAllowed[canonicalDir] {
			return nil, nil, fmt.Errorf("%w: preserved directory link in projected Codex skills resolves outside allowed Skill roots", ErrCodexNativeVisibilityUnsafe)
		}
		dirKey := fileIdentityKeyOf(dirInfo, canonicalDir)
		if !markWalked(dirKey, dirInfo) {
			continue
		}
		queue = append(queue, preservedAuditNode{
			entryDir:     entryPath,
			canonicalDir: canonicalDir,
			dirInfo:      dirInfo,
			depth:        1,
			ancestors:    []os.FileInfo{skillsRootInfo, dirInfo},
		})
	}

	auditScannedDirs := 0
	auditTotalEntries := 0
	for head := 0; head < len(queue); head++ {
		node := queue[head]
		auditScannedDirs++
		if auditScannedDirs > MaxCodexSkillScanDirs {
			return nil, nil, formatSkillScanDirLimitErr("projected Codex skills")
		}
		remaining := MaxCodexSkillTotalScanEntries - auditTotalEntries
		scanRes, scanErr := scanBoundedSkillDir(node.canonicalDir, remaining, remaining, node.depth < maxCodexSkillWalkDepth)
		if scanErr != nil {
			return nil, nil, scanErr
		}
		if scanRes.dirInfo == nil || !os.SameFile(node.dirInfo, scanRes.dirInfo) {
			return nil, nil, ErrSkillDirectoryUnreadable
		}
		auditTotalEntries += scanRes.entriesRead
		if scanRes.limitKind != skillScanLimitNone {
			return nil, nil, formatSkillScanTotalEntriesLimitErr("projected Codex skills")
		}
		if scanRes.hasExactManifest {
			insp := inspectConfinedManifestCached(node.canonicalDir, manifestCache, hooks)
			switch insp.state {
			case manifestUnreadable:
				return nil, nil, ErrSkillDirectoryUnreadable
			case manifestSymlink:
				if insp.symlinkStatErr == nil {
					return nil, nil, fmt.Errorf("%w: preserved SKILL.md manifest is a symlink in projected Codex skills", ErrCodexNativeVisibilityUnsafe)
				}
				if isPermissionError(insp.symlinkStatErr) {
					return nil, nil, ErrSkillDirectoryUnreadable
				}
				if !errors.Is(insp.symlinkStatErr, os.ErrNotExist) {
					return nil, nil, fmt.Errorf("%w: preserved SKILL.md symlink could not be verified in projected Codex skills", ErrCodexNativeVisibilityUnsafe)
				}
			case manifestRegularValid, manifestUnprojectedRegular:
				if err := recordPreservedManifest(node.canonicalDir, node.entryDir, scanRes.dirInfo, insp); err != nil {
					return nil, nil, err
				}
			}
		}
		if node.depth >= maxCodexSkillWalkDepth {
			continue
		}
		for _, child := range scanRes.subdirs {
			childEntryPath := filepath.Join(node.entryDir, child.Name())
			childInfo, lstatErr := os.Lstat(childEntryPath)
			if errors.Is(lstatErr, os.ErrNotExist) {
				continue
			}
			if lstatErr != nil {
				if isPermissionError(lstatErr) {
					return nil, nil, ErrSkillDirectoryUnreadable
				}
				return nil, nil, fmt.Errorf("%w: preserved directory entry could not be verified in projected Codex skills", ErrCodexNativeVisibilityUnsafe)
			}
			isLink := isLinkFileInfo(childInfo)
			if !childInfo.IsDir() && !isLink {
				continue
			}
			childCanonical, childDirInfo, ok, resolveErr := resolvePreservedTarget(childEntryPath, childInfo)
			if resolveErr != nil {
				return nil, nil, resolveErr
			}
			if !ok {
				continue
			}
			if !isWithinAnyCanonicalRoot(preservedAllowedRoots, childCanonical) && !seenAllowed[childCanonical] {
				return nil, nil, fmt.Errorf("%w: preserved directory link in projected Codex skills resolves outside allowed Skill roots", ErrCodexNativeVisibilityUnsafe)
			}
			for _, anc := range node.ancestors {
				if os.SameFile(anc, childDirInfo) {
					return nil, nil, fmt.Errorf("%w: preserved directory link forms cycle in projected Codex skills", ErrCodexNativeVisibilityUnsafe)
				}
			}
			childKey := fileIdentityKeyOf(childDirInfo, childCanonical)
			if !markWalked(childKey, childDirInfo) {
				continue
			}
			nextAncestors := make([]os.FileInfo, len(node.ancestors)+1)
			copy(nextAncestors, node.ancestors)
			nextAncestors[len(node.ancestors)] = childDirInfo
			queue = append(queue, preservedAuditNode{
				entryDir:     childEntryPath,
				canonicalDir: childCanonical,
				dirInfo:      childDirInfo,
				depth:        node.depth + 1,
				ancestors:    nextAncestors,
			})
		}
	}
	return extraSuppressedPaths, extraUnprojected, nil
}

// verifyCodexProjectedBFSReachability mirrors Codex CLI's sorted-BFS per-root
// budgets (20,000 entries, 2,000 directories, 4 MiB response bytes) using the
// single unified local_file_system.rs pipeline (raw-name sort -> dangling
// symlink pre-filter -> lossy UTF-8 + Url::join transform -> Stat at joined
// path -> physical dedup enqueue -> entry/byte/error charging, P1-3). Raw
// directory reading uses an independent local read cap separated from the
// post-filter 20,000 CLI entry budget (P2-2).
func verifyCodexProjectedBFSReachability(
	resolvedSkillsDir string,
	expected map[string]string,
	expectedRecordByLink map[string]*codexDiscoveredSkill,
	preservedNonManaged []preservedSkillsRootEntry,
	hooks *codexSkillTestHooks,
) error {
	if len(expected) == 0 {
		return nil
	}
	resolveRealDir := resolveRealDirPath
	if hooks != nil && hooks.resolveRealDirPath != nil {
		resolveRealDir = hooks.resolveRealDirPath
	}

	type depth0Entry struct {
		name      string
		entryType os.FileMode
		isManaged bool
		isSynth   bool
	}
	entries := make([]depth0Entry, 0, len(expected)+len(preservedNonManaged)+1)
	hasSystem := false
	for _, p := range preservedNonManaged {
		if p.name == ".system" {
			hasSystem = true
		}
		entries = append(entries, depth0Entry{
			name:      p.name,
			entryType: p.entryType,
		})
	}
	// Reserve one hidden entry for .system in case bundled skills exist on disk.
	if !hasSystem {
		entries = append(entries, depth0Entry{name: ".system", entryType: os.ModeDir, isSynth: true})
	}
	for name := range expected {
		entries = append(entries, depth0Entry{name: name, entryType: os.ModeDir, isManaged: true})
	}
	slices.SortFunc(entries, func(a, b depth0Entry) int {
		return strings.Compare(a.name, b.name)
	})

	rootPrefixFixed := codexPathURIDirPrefixLen(resolvedSkillsDir) + 1 + codexCLIEntryOverheadBytes
	visitedDirs := 1
	visitedEntries := 0
	visitedBytes := 0
	bfsRawEntriesRead := len(entries)

	type queuedBFSDir struct {
		name         string
		dirPath      string
		targetPath   string
		isManaged    bool
		managedLinks []string
	}
	managedLinksByKey := make(map[fileIdentityKey][]struct {
		linkName string
		dirInfo  os.FileInfo
	}, len(expected))
	for linkName, rec := range expectedRecordByLink {
		if rec != nil && rec.dirInfo != nil {
			k := fileIdentityKeyOf(rec.dirInfo, rec.graphDir)
			managedLinksByKey[k] = append(managedLinksByKey[k], struct {
				linkName string
				dirInfo  os.FileInfo
			}{linkName: linkName, dirInfo: rec.dirInfo})
		}
	}
	type queuedIdentity struct {
		dirInfo  os.FileInfo
		queueIdx int
	}
	queuedByKey := make(map[fileIdentityKey][]queuedIdentity, len(expected)+1)
	if rootInfo, rootStatErr := os.Stat(resolvedSkillsDir); rootStatErr == nil && rootInfo.IsDir() {
		rk := fileIdentityKeyOf(rootInfo, resolvedSkillsDir)
		queuedByKey[rk] = append(queuedByKey[rk], queuedIdentity{dirInfo: rootInfo, queueIdx: -1})
	}
	queue := make([]queuedBFSDir, 0, len(expected))
	reachedLink := make(map[string]bool, len(expected))

	for _, e := range entries {
		if e.isManaged {
			visitedEntries++
			visitedBytes += rootPrefixFixed + codexPathURISegmentEncodedLen(e.name)
			if visitedEntries > codexCLIMaxEntriesPerRoot {
				return formatSkillScanProjectedReachabilityErr(fmt.Sprintf("exceeds %d Codex CLI entries", codexCLIMaxEntriesPerRoot))
			}
			if visitedBytes > codexCLIMaxResponseBytesPerRoot {
				return formatSkillScanProjectedReachabilityErr("exceeds Codex CLI response byte budget")
			}
			rec := expectedRecordByLink[e.name]
			var dirInfo os.FileInfo
			var keyPath string
			if rec != nil {
				dirInfo = rec.dirInfo
				keyPath = rec.graphDir
			}
			if dirInfo == nil {
				var err error
				dirInfo, err = os.Stat(expected[e.name])
				if err != nil {
					return ErrSkillDirectoryUnreadable
				}
				keyPath = expected[e.name]
			}
			key := fileIdentityKeyOf(dirInfo, keyPath)
			dupIdx := -1
			for _, prior := range queuedByKey[key] {
				if prior.queueIdx >= 0 && os.SameFile(prior.dirInfo, dirInfo) {
					dupIdx = prior.queueIdx
					break
				}
			}
			if dupIdx >= 0 {
				if !slices.Contains(queue[dupIdx].managedLinks, e.name) {
					queue[dupIdx].managedLinks = append(queue[dupIdx].managedLinks, e.name)
				}
				continue
			}
			idx := len(queue)
			queue = append(queue, queuedBFSDir{
				name:         e.name,
				dirPath:      filepath.Join(resolvedSkillsDir, e.name),
				targetPath:   expected[e.name],
				isManaged:    true,
				managedLinks: []string{e.name},
			})
			queuedByKey[key] = append(queuedByKey[key], queuedIdentity{dirInfo: dirInfo, queueIdx: idx})
			continue
		}
		if e.isSynth {
			visitedEntries++
			visitedBytes += rootPrefixFixed + codexPathURISegmentEncodedLen(e.name)
			if visitedEntries > codexCLIMaxEntriesPerRoot {
				return formatSkillScanProjectedReachabilityErr(fmt.Sprintf("exceeds %d Codex CLI entries", codexCLIMaxEntriesPerRoot))
			}
			if visitedBytes > codexCLIMaxResponseBytesPerRoot {
				return formatSkillScanProjectedReachabilityErr("exceeds Codex CLI response byte budget")
			}
			continue
		}

		// Preserved non-managed entry: run exact Rust single pipeline.
		kind, joinedName, joinedPath, encodedJoinedLen, errBytes, joinedStat := codexBFSClassifyRawEntry(resolvedSkillsDir, e.name, e.entryType)
		switch kind {
		case codexBFSSkip:
			continue
		case codexBFSEntryOnly:
			visitedEntries++
		case codexBFSRegular, codexBFSDir:
			visitedEntries++
			visitedBytes += rootPrefixFixed + encodedJoinedLen
		case codexBFSError:
			visitedEntries++
			visitedBytes += rootPrefixFixed + encodedJoinedLen + errBytes
		}
		if visitedEntries > codexCLIMaxEntriesPerRoot {
			return formatSkillScanProjectedReachabilityErr(fmt.Sprintf("exceeds %d Codex CLI entries", codexCLIMaxEntriesPerRoot))
		}
		if visitedBytes > codexCLIMaxResponseBytesPerRoot {
			return formatSkillScanProjectedReachabilityErr("exceeds Codex CLI response byte budget")
		}
		if kind != codexBFSDir || strings.HasPrefix(joinedName, ".") {
			continue
		}
		info := joinedStat
		if info == nil {
			var statErr error
			info, statErr = os.Stat(joinedPath)
			if statErr != nil {
				if isPermissionError(statErr) {
					return ErrSkillDirectoryUnreadable
				}
				continue
			}
		}
		if !info.IsDir() {
			continue
		}
		resolvedTarget, resolveErr := resolveRealDir(joinedPath)
		if resolveErr != nil {
			if errors.Is(resolveErr, os.ErrNotExist) {
				if _, stErr := os.Stat(joinedPath); errors.Is(stErr, os.ErrNotExist) {
					continue
				}
				return ErrSkillDirectoryUnreadable
			}
			return ErrSkillDirectoryUnreadable
		}
		if resolvedTarget == "" {
			return ErrSkillDirectoryUnreadable
		}
		canonicalTarget := filepath.Clean(resolvedTarget)
		key := fileIdentityKeyOf(info, canonicalTarget)
		alreadyQueued := false
		for _, prior := range queuedByKey[key] {
			if os.SameFile(prior.dirInfo, info) {
				alreadyQueued = true
				break
			}
		}
		if alreadyQueued {
			continue
		}
		var matchingManaged []string
		for _, ml := range managedLinksByKey[key] {
			if os.SameFile(ml.dirInfo, info) {
				matchingManaged = append(matchingManaged, ml.linkName)
			}
		}
		idx := len(queue)
		queue = append(queue, queuedBFSDir{
			name:         joinedName,
			dirPath:      joinedPath,
			targetPath:   canonicalTarget,
			isManaged:    false,
			managedLinks: matchingManaged,
		})
		queuedByKey[key] = append(queuedByKey[key], queuedIdentity{dirInfo: info, queueIdx: idx})
	}

	for _, item := range queue {
		if len(reachedLink) == len(expected) {
			return nil
		}
		visitedDirs++
		if visitedDirs > codexCLIMaxDirsPerRoot {
			break
		}
		readDirPath := item.dirPath
		if item.isManaged {
			readDirPath = item.targetPath
		}
		// Independent local raw read cap (separated from the post-filter 20,000
		// CLI entry budget, P2-2) so 5,000 FIFOs + 15,000 broken symlinks do
		// not exhaust the read cap before broken symlinks are filtered out.
		rawCap := MaxCodexSkillTotalScanEntries - bfsRawEntriesRead
		rawEntries, exceeded, readErr := readBoundedDirEntries(readDirPath, rawCap)
		if readErr != nil {
			return readErr
		}
		if exceeded {
			return formatSkillScanTotalEntriesLimitErr("projected Codex skills")
		}
		bfsRawEntriesRead += len(rawEntries)

		entryParentPath := filepath.Join(resolvedSkillsDir, item.name)
		perEntryFixed := codexPathURIDirPrefixLen(entryParentPath) + 1 + codexCLIEntryOverheadBytes
		budgetExhausted := false
		for _, rawEntry := range rawEntries {
			kind, joinedName, _, encodedJoinedLen, errBytes, _ := codexBFSClassifyRawEntry(readDirPath, rawEntry.Name(), rawEntry.Type())
			switch kind {
			case codexBFSSkip:
				continue
			case codexBFSEntryOnly:
				visitedEntries++
			case codexBFSRegular, codexBFSDir:
				visitedEntries++
				visitedBytes += perEntryFixed + encodedJoinedLen
			case codexBFSError:
				visitedEntries++
				visitedBytes += perEntryFixed + encodedJoinedLen + errBytes
			}
			if visitedEntries > codexCLIMaxEntriesPerRoot || visitedBytes > codexCLIMaxResponseBytesPerRoot {
				budgetExhausted = true
				break
			}
			if len(item.managedLinks) > 0 && kind == codexBFSRegular && joinedName == "SKILL.md" {
				for _, ln := range item.managedLinks {
					reachedLink[ln] = true
				}
				if len(reachedLink) == len(expected) {
					return nil
				}
			}
		}
		if budgetExhausted {
			break
		}
	}
	if len(reachedLink) < len(expected) {
		if visitedDirs > codexCLIMaxDirsPerRoot {
			return formatSkillScanProjectedReachabilityErr(fmt.Sprintf("exceeds %d Codex CLI directories", codexCLIMaxDirsPerRoot))
		}
		if visitedBytes > codexCLIMaxResponseBytesPerRoot {
			return formatSkillScanProjectedReachabilityErr("exceeds Codex CLI response byte budget")
		}
		return formatSkillScanProjectedReachabilityErr(fmt.Sprintf("exceeds %d Codex CLI entries", codexCLIMaxEntriesPerRoot))
	}
	return nil
}

type preservedSkillsRootEntry struct {
	name           string
	entryType      os.FileMode
	isCandidateDir bool
}

// syncCodexSkills projects only Skill directories; sessions, plugin
// executors, hooks and credentials remain outside this projection. It returns
// the digest, merged skills.config rules to serialize atomically into
// config.toml, newly created link names for rollback, and the pinned skills
// directory FileInfo for final pre-publish verification (P1-7). Entries
// outside the Daemon's exact linger-local-<24hex> symlink namespace are never
// removed. Managed links are written first and then audited on the FINAL link
// graph (P1-6); on any error, all daemon-owned links are cleaned up atomically
// and all errors are joined so callers fail closed.
func syncCodexSkills(
	skillsRoot *os.Root,
	target, sharedHome, userHome, workingDir string,
	projectRootMarkers []string,
	rawConfig []byte,
	logger *slog.Logger,
	hooks *codexSkillTestHooks,
) (result codexSkillSyncResult, retErr error) {
	defer func() {
		if retErr != nil {
			if cleanErr := cleanupProjectedCodexSkills(skillsRoot, logger); cleanErr != nil {
				retErr = errors.Join(retErr, fmt.Errorf("cleanup stale Codex Skill projections: %w", stripPathError(cleanErr)))
			}
		}
	}()

	pinnedSkillsInfo, pinErr := skillsRoot.Stat(".")
	if pinErr != nil || !pinnedSkillsInfo.IsDir() {
		return codexSkillSyncResult{}, ErrSkillDirectoryUnreadable
	}
	skillsDirPath := filepath.Join(target, "skills")

	catalog, err := discoverCodexSkillCatalogFromConfig(sharedHome, userHome, workingDir, projectRootMarkers, true, rawConfig, hooks)
	if err != nil {
		return codexSkillSyncResult{}, err
	}
	if catalog.NativeVisibilityErr != nil {
		return codexSkillSyncResult{}, catalog.NativeVisibilityErr
	}

	expected := make(map[string]string, len(catalog.ProjectedEnabled))
	expectedByFold := make(map[string]string, len(catalog.ProjectedEnabled))
	expectedRecordByLink := make(map[string]*codexDiscoveredSkill, len(catalog.ProjectedEnabled))
	linkNameByCanonical := make(map[string]string, len(catalog.ProjectedEnabled))
	for i, skill := range catalog.ProjectedEnabled {
		sum := sha256.Sum256([]byte(skill.Path))
		linkName := codexManagedSkillLinkPrefix + hex.EncodeToString(sum[:12])
		expected[linkName] = filepath.Dir(skill.Path)
		expectedByFold[strings.ToLower(linkName)] = linkName
		expectedRecordByLink[linkName] = catalog.ProjectedRecords[i]
		linkNameByCanonical[skill.Path] = linkName
	}

	alreadyLinked := make(map[string]bool, len(expected))
	var removeErrs []error
	preservedCount := 0
	readErr := forEachRootDirEntryBatched(skillsRoot, skillDirReadBatchSize, func(entry os.DirEntry) error {
		name := entry.Name()
		// Catch case-insensitive slot collisions (e.g. LINGER-LOCAL-<24HEX>)
		// without ever deleting the existing non-managed entry.
		if expectedName, collides := expectedByFold[strings.ToLower(name)]; collides && name != expectedName {
			if logger != nil {
				logger.Warn("Preserving colliding entry in Codex skills directory", "entry", name, "slot", expectedName)
			}
			removeErrs = append(removeErrs, fmt.Errorf("projected Skill slot %s collides with existing entry %s", expectedName, name))
			return nil
		}
		if !isManagedCodexSkillLinkName(name) {
			preservedCount++
			if preservedCount > MaxCodexSkillTotalScanEntries {
				return formatSkillScanTotalEntriesLimitErr("projected Codex skills")
			}
			return nil
		}
		linked, linkErr := skillsRoot.Readlink(name)
		if linkErr != nil {
			if logger != nil {
				logger.Warn("Preserving non-symlink entry in Codex skills directory", "entry", name)
			}
			if _, needed := expected[name]; needed {
				removeErrs = append(removeErrs, fmt.Errorf("projected Skill slot %s is occupied by a non-symlink entry", name))
			} else {
				preservedCount++
				if preservedCount > MaxCodexSkillTotalScanEntries {
					return formatSkillScanTotalEntriesLimitErr("projected Codex skills")
				}
			}
			return nil
		}
		if targetDir, needed := expected[name]; needed && linked == targetDir {
			alreadyLinked[name] = true
			return nil
		}
		if err := skillsRoot.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
			removeErrs = append(removeErrs, fmt.Errorf("remove stale inherited Skill link %s: %w", name, stripPathError(err)))
		}
		return nil
	})
	if readErr != nil {
		removeErrs = append(removeErrs, stripPathError(readErr))
	}
	if len(removeErrs) > 0 {
		return codexSkillSyncResult{}, errors.Join(removeErrs...)
	}

	// Verify target/skills is still the exact pinned directory and re-verify
	// source directory & manifest identities before writing managed links (P1-7).
	if _, verifyErr := verifyPinnedSkillsDirUnchanged(skillsDirPath, pinnedSkillsInfo, hooks); verifyErr != nil {
		return codexSkillSyncResult{}, verifyErr
	}
	names := make([]string, 0, len(expected))
	for name := range expected {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		rec := expectedRecordByLink[name]
		if rec == nil {
			continue
		}
		curDirInfo, statErr := os.Stat(expected[name])
		if statErr != nil || !curDirInfo.IsDir() || (rec.dirInfo != nil && !os.SameFile(curDirInfo, rec.dirInfo)) {
			return codexSkillSyncResult{}, fmt.Errorf("%w: projected Skill source directory changed during preparation", ErrCodexNativeVisibilityUnsafe)
		}
		curManifestInfo, lstatErr := os.Lstat(rec.skill.Path)
		if lstatErr != nil || isLinkFileInfo(curManifestInfo) || !curManifestInfo.Mode().IsRegular() || (rec.manifestInfo != nil && !sameFileCacheState(curManifestInfo, rec.manifestInfo)) {
			return codexSkillSyncResult{}, fmt.Errorf("%w: projected Skill manifest changed during preparation", ErrCodexNativeVisibilityUnsafe)
		}
	}

	// Materialize managed links first so preserved-entry auditing and BFS
	// reachability inspect the FINAL link graph (P1-6); any subsequent error
	// rolls back all daemon-owned links via defer.
	var createdLinks []string
	for _, name := range names {
		if alreadyLinked[name] {
			continue
		}
		if _, statErr := skillsRoot.Lstat(name); statErr == nil {
			return codexSkillSyncResult{}, fmt.Errorf("projected Skill slot %s already occupied by non-managed entry", name)
		} else if !errors.Is(statErr, os.ErrNotExist) {
			return codexSkillSyncResult{}, fmt.Errorf("inspect projected Skill slot %s: %w", name, stripPathError(statErr))
		}
		if err := createExclusiveDirectoryLinkInRoot(skillsRoot, name, expected[name], skillsDirPath); err != nil {
			return codexSkillSyncResult{}, fmt.Errorf("create projected Skill link %s: %w", name, stripPathError(err))
		}
		createdLinks = append(createdLinks, name)
	}

	// Collect the final preserved non-managed entries from the pinned handle
	// after managed links are in place.
	var preservedNonManaged []preservedSkillsRootEntry
	if finalReadErr := forEachRootDirEntryBatched(skillsRoot, skillDirReadBatchSize, func(entry os.DirEntry) error {
		name := entry.Name()
		if isManagedCodexSkillLinkName(name) {
			if _, needed := expected[name]; needed {
				return nil
			}
			if _, linkErr := skillsRoot.Readlink(name); linkErr == nil {
				return nil
			}
		}
		if len(preservedNonManaged) >= MaxCodexSkillTotalScanEntries {
			return formatSkillScanTotalEntriesLimitErr("projected Codex skills")
		}
		preservedNonManaged = append(preservedNonManaged, preservedSkillsRootEntry{
			name:           name,
			entryType:      entry.Type(),
			isCandidateDir: isCandidateDirEntryType(entry.Type()),
		})
		return nil
	}); finalReadErr != nil {
		return codexSkillSyncResult{}, stripPathError(finalReadErr)
	}

	if hooks != nil && hooks.onBeforePreservedAudit != nil {
		hooks.onBeforePreservedAudit()
	}
	resolvedSkillsDir, verifyErr := verifyPinnedSkillsDirUnchanged(skillsDirPath, pinnedSkillsInfo, hooks)
	if verifyErr != nil {
		return codexSkillSyncResult{}, verifyErr
	}

	// Audit ALL preserved non-managed entries on the FINAL link graph (P1-5, P1-6).
	extraSuppressed, extraUnprojected, auditErr := auditPreservedSkillsRootEntries(
		resolvedSkillsDir,
		catalog.AllowedCanonicalRoots,
		expectedRecordByLink,
		preservedNonManaged,
		hooks,
	)
	if auditErr != nil {
		return codexSkillSyncResult{}, auditErr
	}
	if len(extraSuppressed) > 0 {
		seenSup := make(map[string]struct{}, len(catalog.SuppressedPaths)+len(extraSuppressed))
		for _, p := range catalog.SuppressedPaths {
			seenSup[p] = struct{}{}
		}
		for _, p := range extraSuppressed {
			if _, exists := seenSup[p]; exists {
				continue
			}
			if len(catalog.SuppressedPaths) >= maxCodexProjectedSkillRules {
				return codexSkillSyncResult{}, fmt.Errorf("%w: projected Skill rule count exceeds %d", ErrCodexConfigLimitExceeded, maxCodexProjectedSkillRules)
			}
			seenSup[p] = struct{}{}
			catalog.SuppressedPaths = append(catalog.SuppressedPaths, p)
		}
		sort.Strings(catalog.SuppressedPaths)
	}
	if len(extraUnprojected) > 0 {
		catalog.UnprojectedSuppressed = append(catalog.UnprojectedSuppressed, extraUnprojected...)
		slices.SortFunc(catalog.UnprojectedSuppressed, func(a, b codexUnprojectedManifest) int {
			return strings.Compare(a.canonicalPath, b.canonicalPath)
		})
	}

	ruleEntries, ruleErr := buildCodexSkillRules(catalog, target, linkNameByCanonical)
	if ruleErr != nil {
		return codexSkillSyncResult{}, ruleErr
	}

	if err := verifyCodexProjectedBFSReachability(resolvedSkillsDir, expected, expectedRecordByLink, preservedNonManaged, hooks); err != nil {
		return codexSkillSyncResult{}, err
	}

	if _, verifyErr := verifyPinnedSkillsDirUnchanged(skillsDirPath, pinnedSkillsInfo, hooks); verifyErr != nil {
		return codexSkillSyncResult{}, verifyErr
	}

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
		SkillDigest:      codexSkillDigest(catalog.ProjectedEnabled, expected, catalog.UnprojectedSuppressed, rulesDigest),
		DisableConfigs:   disableConfigs,
		CreatedLinks:     createdLinks,
		PinnedSkillsInfo: pinnedSkillsInfo,
	}, nil
}

// codexSkillDigest identifies a Skill projection in a stable order.
func codexSkillDigest(skills []CodexSkill, links map[string]string, unprojected []codexUnprojectedManifest, disabled string) string {
	var records []string
	for name, source := range links {
		records = append(records, "link\x00"+name+"\x00"+source)
	}
	for _, skill := range skills {
		if skill.Enabled {
			records = append(records, "skill\x00"+skill.Path+"\x00"+skill.contentSHA)
		}
	}
	for _, item := range unprojected {
		records = append(records, "unprojected\x00"+item.canonicalPath+"\x00"+strconv.FormatInt(item.size, 10)+"\x00"+item.headSHA)
	}
	sort.Strings(records)
	sum := sha256.New()
	for _, record := range records {
		_, _ = fmt.Fprintf(sum, "%d:%s\n", len(record), record)
	}
	_, _ = fmt.Fprintf(sum, "disabled %d:%s\n", len(disabled), disabled)
	return hex.EncodeToString(sum.Sum(nil))
}
