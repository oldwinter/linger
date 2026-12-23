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
	// codexCLIEntryPathOverhead is a conservative per-entry serialization
	// overhead margin above len(fullPath) in Codex CLI's local_file_system
	// read_directory responses (empirically ~73 bytes on 0.179.0).
	codexCLIEntryPathOverhead = 128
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
	dir                string
	label              string
	source             string
	sourcePriority     int
	isNativeRoot       bool
	suppressOnlyNative bool
}

type codexDiscoveredSkill struct {
	skill              CodexSkill
	graphDir           string
	rootDir            string
	rootLabel          string
	sourcePriority     int
	explicitlyEnabled  bool
	nativeDiscoverable bool
	directOnDisk       bool
	nameFromDir        bool
	nativeEntryPaths   []string
	nativeEntryPathSet map[string]struct{}
	manifestInfo       os.FileInfo
	dirInfo            os.FileInfo
}

func (s *codexDiscoveredSkill) addNativeEntryPath(candidate string) {
	if candidate == "" {
		return
	}
	if s.nativeEntryPathSet == nil {
		s.nativeEntryPathSet = make(map[string]struct{}, 1)
	}
	if _, exists := s.nativeEntryPathSet[candidate]; exists {
		return
	}
	s.nativeEntryPathSet[candidate] = struct{}{}
	s.nativeEntryPaths = append(s.nativeEntryPaths, candidate)
}

type codexUnprojectedManifest struct {
	canonicalPath      string
	graphDir           string
	nativeEntryPaths   []string
	nativeEntryPathSet map[string]struct{}
	manifestInfo       os.FileInfo
	dirInfo            os.FileInfo
	source             string
	parsedName         string
	dirName            string
	size               int64
	headSHA            string
	nativeVisible      bool
	directOnDisk       bool
}

func (u *codexUnprojectedManifest) addNativeEntryPath(candidate string) {
	if candidate == "" {
		return
	}
	if u.nativeEntryPathSet == nil {
		u.nativeEntryPathSet = make(map[string]struct{}, 1)
	}
	if _, exists := u.nativeEntryPathSet[candidate]; exists {
		return
	}
	u.nativeEntryPathSet[candidate] = struct{}{}
	u.nativeEntryPaths = append(u.nativeEntryPaths, candidate)
}

type codexSkillCatalog struct {
	ProjectedEnabled      []CodexSkill
	ProjectedRecords      []*codexDiscoveredSkill
	Disabled              []CodexSkill
	Omitted               []CodexSkill
	SuppressedDuplicates  []CodexSkill
	UnprojectedSuppressed []codexUnprojectedManifest
	SuppressedPaths       []string
	UserRules             []compiledCodexSkillRule
	ScannedDirs           map[string]*cachedDirScan
	NativeVisibilityErr   error
	TotalEnabledCount     int
	OmittedCount          int
	DuplicateCount        int
	SkippedInvalidCount   int
	Truncated             bool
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
			if errors.Is(err, ErrCodexConfigLimitExceeded) {
				return nil, err
			}
			return nil, ErrCodexConfigUnreadable
		}
	}
	catalog, err := discoverCodexSkillCatalogFromConfig(sharedHome, userHome, "", rawConfig)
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
	entriesRead          int
	entriesBeforeSkill   int
	nameBytesSum         int
	nameBytesBeforeSkill int
	nonManifestRegular   int
	hasExactManifest     bool
	subdirs              []os.DirEntry
	limitKind            skillScanLimitKind
}

type cachedDirScan struct {
	entriesRead          int
	entriesBeforeSkill   int
	nameBytesSum         int
	nameBytesBeforeSkill int
	nonManifestRegular   int
	hasExactManifest     bool
	subdirsLoaded        bool
	subdirs              []os.DirEntry
}

type manifestCheckState int

const (
	manifestMissing manifestCheckState = iota
	manifestRegularValid
	manifestUnprojectedRegular
	manifestSymlink
	manifestPermissionErr
	manifestInvalid
)

type confinedManifestInspection struct {
	state          manifestCheckState
	raw            []byte
	info           os.FileInfo
	size           int64
	headSHA        string
	parsedName     string
	symlinkStatErr error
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
	if !utf8.Valid(raw) {
		return skillFrontmatter{}, false, false
	}
	block, ok := extractSkillFrontmatterBlock(raw, false)
	if !ok {
		return skillFrontmatter{}, false, false
	}
	if meta, nameFromDir, ok := parseCodexSkillFrontmatterBlock(block, fallbackDirName); ok {
		return meta, nameFromDir, true
	}
	retried, changed := repairCodexFrontmatterScalarFields(block)
	if !changed {
		return skillFrontmatter{}, false, false
	}
	return parseCodexSkillFrontmatterBlock(retried, fallbackDirName)
}

func parseCodexSkillFrontmatterBlock(block, fallbackDirName string) (meta skillFrontmatter, nameFromDir bool, ok bool) {
	mapping, ok := decodeSingleYAMLMapping(block)
	if !ok {
		return skillFrontmatter{}, false, false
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
			return skillFrontmatter{}, false, false
		}
		valNode := derefYAMLAlias(mapping.Content[i+1])
		switch keyNode.Value {
		case "name":
			if seenName {
				return skillFrontmatter{}, false, false
			}
			seenName = true
			nameNode = valNode
		case "description":
			if seenDescription {
				return skillFrontmatter{}, false, false
			}
			seenDescription = true
			descriptionNode = valNode
		case "metadata":
			if seenMetadata {
				return skillFrontmatter{}, false, false
			}
			seenMetadata = true
			metadataNode = valNode
		}
	}

	if seenMetadata && !validCodexSkillMetadataNode(metadataNode, lines) {
		return skillFrontmatter{}, false, false
	}

	description, descOK := codexScalarFieldValue(descriptionNode, lines)
	if !descOK {
		return skillFrontmatter{}, false, false
	}
	description = collapseSkillWhitespace(description)
	if description == "" {
		return skillFrontmatter{}, false, false
	}
	if runes := []rune(description); len(runes) > 1024 {
		description = string(runes[:1024])
	}

	var name string
	if seenName {
		parsedName, nameOK := codexOptionalScalarFieldValue(nameNode, lines)
		if !nameOK {
			return skillFrontmatter{}, false, false
		}
		name = collapseSkillWhitespace(parsedName)
	}
	if name == "" {
		name = collapseSkillWhitespace(fallbackDirName)
		nameFromDir = true
	}
	if name == "" || len([]rune(name)) > 64 {
		return skillFrontmatter{}, false, false
	}

	return skillFrontmatter{
		Name:        name,
		Description: description,
	}, nameFromDir, true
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

// inspectConfinedManifestState reads a regular SKILL.md inside canonicalDir
// after the caller has already verified an exact case-sensitive "SKILL.md"
// entry via bounded ReadDir (so case-insensitive volumes never treat skill.md
// or SKILL.MD as a Codex Skill manifest).
func inspectConfinedManifestState(canonicalDir string) confinedManifestInspection {
	dirRoot, err := os.OpenRoot(canonicalDir)
	if err != nil {
		if isPermissionError(err) {
			return confinedManifestInspection{state: manifestPermissionErr}
		}
		if errors.Is(err, os.ErrNotExist) {
			return confinedManifestInspection{state: manifestMissing}
		}
		return confinedManifestInspection{state: manifestInvalid}
	}
	defer dirRoot.Close()
	info, err := dirRoot.Lstat("SKILL.md")
	if errors.Is(err, os.ErrNotExist) {
		return confinedManifestInspection{state: manifestMissing}
	}
	if err != nil {
		if isPermissionError(err) {
			return confinedManifestInspection{state: manifestPermissionErr}
		}
		return confinedManifestInspection{state: manifestInvalid}
	}
	if isLinkFileInfo(info) {
		_, targetErr := os.Stat(filepath.Join(canonicalDir, "SKILL.md"))
		return confinedManifestInspection{
			state:          manifestSymlink,
			symlinkStatErr: targetErr,
		}
	}
	if !info.Mode().IsRegular() {
		return confinedManifestInspection{state: manifestInvalid}
	}
	file, err := dirRoot.OpenFile("SKILL.md", antigravitySeedReadFlags, 0)
	if err != nil {
		if isPermissionError(err) {
			return confinedManifestInspection{state: manifestPermissionErr}
		}
		return confinedManifestInspection{state: manifestInvalid}
	}
	defer file.Close()
	statInfo, err := file.Stat()
	if err != nil {
		if isPermissionError(err) {
			return confinedManifestInspection{state: manifestPermissionErr}
		}
		return confinedManifestInspection{state: manifestInvalid}
	}
	if !statInfo.Mode().IsRegular() || !os.SameFile(info, statInfo) {
		return confinedManifestInspection{state: manifestInvalid}
	}
	raw, err := io.ReadAll(io.LimitReader(file, 64*1024+1))
	if err != nil {
		if isPermissionError(err) {
			return confinedManifestInspection{state: manifestPermissionErr}
		}
		return confinedManifestInspection{state: manifestInvalid}
	}
	head := raw
	if len(head) > 64*1024 {
		head = head[:64*1024]
	}
	headSum := sha256.Sum256(head)
	headSHA := hex.EncodeToString(headSum[:])
	if statInfo.Size() > 64*1024 || len(raw) > 64*1024 {
		return confinedManifestInspection{
			state:      manifestUnprojectedRegular,
			info:       statInfo,
			size:       statInfo.Size(),
			headSHA:    headSHA,
			parsedName: parseSkillFrontmatterName(head),
		}
	}
	return confinedManifestInspection{
		state:   manifestRegularValid,
		raw:     raw,
		info:    statInfo,
		size:    statInfo.Size(),
		headSHA: headSHA,
	}
}

// isCodexRepoSkillsVisible reports whether Codex CLI will scan
// <anchor>/.codex/skills as a scope=repo root for workingDir. Codex CLI scans
// .codex/skills in workingDir itself and in ancestor directories up to (and
// including) the enclosing Git repository root.
func isCodexRepoSkillsVisible(sharedHome, userHome, workingDir string) bool {
	workingDir = strings.TrimSpace(workingDir)
	sharedHome = strings.TrimSpace(sharedHome)
	if workingDir == "" || sharedHome == "" {
		return false
	}
	cleanShared := filepath.Clean(sharedHome)
	anchorDir := ""
	if userHome != "" {
		defaultCodexHome := filepath.Join(filepath.Clean(userHome), ".codex")
		if cleanShared == defaultCodexHome {
			anchorDir = filepath.Clean(userHome)
		} else if sharedInfo, err1 := os.Stat(cleanShared); err1 == nil {
			if defaultInfo, err2 := os.Stat(defaultCodexHome); err2 == nil && os.SameFile(sharedInfo, defaultInfo) {
				anchorDir = filepath.Clean(userHome)
			}
		}
	}
	if anchorDir == "" && filepath.Base(cleanShared) == ".codex" {
		anchorDir = filepath.Dir(cleanShared)
	}
	if anchorDir == "" {
		return false
	}

	cleanAnchor := anchorDir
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
	if !isWithinOrEqualCanonicalRoot(cleanAnchor, cleanCwd) {
		return false
	}

	// Walk upward from workingDir to cleanAnchor. A Git root strictly below
	// cleanAnchor stops Codex CLI before it reaches cleanAnchor/.codex/skills.
	cur := cleanCwd
	for {
		if curInfo, statErr := os.Stat(cur); (statErr == nil && anchorErr == nil && os.SameFile(curInfo, anchorInfo)) || cur == cleanAnchor {
			break
		}
		if _, gitErr := os.Lstat(filepath.Join(cur, ".git")); gitErr == nil {
			return false
		} else if isPermissionError(gitErr) {
			return true
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}

	// At cleanAnchor and any ancestor above it: if cleanAnchor itself or an
	// enclosing ancestor is a Git repository root, Codex CLI traverses through
	// cleanAnchor and scans cleanAnchor/.codex/skills as scope=repo.
	cur = cleanAnchor
	for {
		if _, gitErr := os.Lstat(filepath.Join(cur, ".git")); gitErr == nil || isPermissionError(gitErr) {
			return true
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}
}

func discoverCodexSkillCatalogFromConfig(sharedHome, userHome, workingDir string, rawConfig []byte) (codexSkillCatalog, error) {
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
			return codexSkillCatalog{}, ErrCodexConfigUnreadable
		}
	}

	rules := compileCodexSkillRules(config.Skills.Config, sharedHome, userHome)

	var (
		roots                    []codexSkillRoot
		canonicalUserSkills      string
		canonicalHomeCodexSkills string
		homeCodexSkillsDir       string
	)
	if userHome != "" {
		userSkillsDir := filepath.Join(userHome, ".agents", "skills")
		if resolved, err := resolveRealDirPath(userSkillsDir); err == nil {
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
		roots = append(roots, codexSkillRoot{
			dir:            filepath.Join(sharedHome, "skills"),
			label:          codexRootLabel,
			source:         "codex",
			sourcePriority: codexSourcePriorityCodex,
			isNativeRoot:   isCodexRepoSkillsVisible(sharedHome, userHome, workingDir),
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

	var canonicalPluginsCache string
	if sharedHome != "" {
		resolved, err := resolveRealDirPath(filepath.Join(sharedHome, "plugins", "cache"))
		if err != nil {
			if isPermissionError(err) {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
		} else {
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
			resolvedPluginDir, resolveErr := resolveRealDirPath(pluginDir)
			if resolveErr != nil {
				if isPermissionError(resolveErr) {
					return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
				}
				continue
			}
			if !isWithinAnyCanonicalRoot([]string{canonicalPluginsCache}, filepath.Clean(resolvedPluginDir)) {
				continue
			}
		}
		scannedDirs++
		if scannedDirs > MaxCodexSkillScanDirs {
			return codexSkillCatalog{}, formatSkillScanDirLimitErr("Codex plugin cache")
		}
		remainingTotal := MaxCodexSkillTotalScanEntries - totalScannedEntries
		versionCap := min(MaxCodexSkillScanEntries, remainingTotal)
		versions, exceeded, err := readBoundedDirEntries(pluginDir, versionCap)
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
			candidateSkillsDir := filepath.Join(pluginDir, version.Name(), "skills")
			if canonicalPluginsCache != "" {
				resolvedSkillsDir, err := resolveRealDirPath(candidateSkillsDir)
				if err != nil {
					if isPermissionError(err) {
						return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
					}
					break
				}
				resolvedSkillsDir = filepath.Clean(resolvedSkillsDir)
				if !isWithinAnyCanonicalRoot([]string{canonicalPluginsCache}, resolvedSkillsDir) {
					break
				}
			}
			roots = append(roots, codexSkillRoot{
				dir:            candidateSkillsDir,
				label:          "Codex plugin skills",
				source:         parts[0],
				sourcePriority: codexSourcePriorityPlugin,
			})
			break
		}
	}

	// Unify canonical directory paths by os.SameFile identity so case-insensitive
	// symlink targets (e.g. ../Collection vs collection on macOS APFS / Windows
	// NTFS) map to one representative node across directory walks, alias edges,
	// and BFS reachability checks.
	type canonicalDirIdentity struct {
		dirInfo os.FileInfo
		repPath string
	}
	canonicalDirByFold := make(map[string][]canonicalDirIdentity)
	lookupCanonicalDirByIdentity := func(info os.FileInfo, path string) (string, bool) {
		if info == nil {
			return "", false
		}
		fold := strings.ToLower(path)
		for _, entry := range canonicalDirByFold[fold] {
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
		// Walk upward until an already-registered ancestor root is found, then
		// register every missing ancestor TOP-DOWN by os.SameFile identity so
		// child and parent visits always produce a strictly prefix-consistent
		// representative tree regardless of traversal order or case spelling.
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
				fold := strings.ToLower(rep)
				canonicalDirByFold[fold] = append(canonicalDirByFold[fold], canonicalDirIdentity{
					dirInfo: pending[i].info,
					repPath: rep,
				})
			}
			return rep
		}
		fold := strings.ToLower(path)
		canonicalDirByFold[fold] = append(canonicalDirByFold[fold], canonicalDirIdentity{
			dirInfo: info,
			repPath: path,
		})
		return path
	}

	var (
		allDiscovered            []*codexDiscoveredSkill
		unprojectedByGraph       = make(map[string]*codexUnprojectedManifest)
		exactManifestByGraph     = make(map[string]bool)
		directDirByFold          = make(map[string][]canonicalDirIdentity)
		dirAliasEdges            = make(map[string][]string)
		dirAliasEdgeSet          = make(map[string]map[string]struct{})
		unsafeSubtreeDirs        []string
		unsafeSubtreeSet         = make(map[string]struct{})
		inspectedManifestByGraph = make(map[string]confinedManifestInspection)
		scannedDirCache          = make(map[string]*cachedDirScan)
		duplicateCount           int
		skippedInvalidCount      int
		nativeVisibilityErr      error
	)
	recordDirectDir := func(info os.FileInfo, directDir string) {
		if info == nil || directDir == "" {
			return
		}
		directDir = filepath.Clean(directDir)
		fold := strings.ToLower(directDir)
		for _, prior := range directDirByFold[fold] {
			if os.SameFile(prior.dirInfo, info) {
				return
			}
		}
		directDirByFold[fold] = append(directDirByFold[fold], canonicalDirIdentity{
			dirInfo: info,
			repPath: directDir,
		})
	}
	lookupDirectDirByIdentity := func(info os.FileInfo, path string) (string, bool) {
		if info == nil || path == "" {
			return "", false
		}
		fold := strings.ToLower(filepath.Clean(path))
		for _, prior := range directDirByFold[fold] {
			if os.SameFile(prior.dirInfo, info) {
				return prior.repPath, true
			}
		}
		return "", false
	}

	allowedCanonicalRoots := make([]string, 0, len(roots))
	seenAllowedRoot := make(map[string]bool, len(roots))
	for _, root := range roots {
		resolved, err := resolveRealDirPath(root.dir)
		if err != nil {
			if isPermissionError(err) {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
			continue
		}
		resolved = filepath.Clean(resolved)
		info, err := os.Stat(resolved)
		if err != nil {
			if isPermissionError(err) {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
			continue
		}
		if !info.IsDir() {
			continue
		}
		resolved = canonicalDirByIdentity(info, resolved)
		recordDirectDir(info, resolved)
		if root.source == "user" {
			canonicalUserSkills = resolved
		}
		if !seenAllowedRoot[resolved] {
			seenAllowedRoot[resolved] = true
			allowedCanonicalRoots = append(allowedCanonicalRoots, resolved)
		}
	}

	// When a custom CODEX_HOME is used alongside a separate default
	// $HOME/.codex/skills directory (distinct by os.SameFile), Codex CLI still
	// discovers $HOME/.codex/skills as scope=repo whenever cwd == HOME. Walk it
	// under the same shared budgets strictly as a suppress-only native root so
	// its manifests receive exact-path disable rules and SkillDigest coverage
	// without polluting custom CODEX_HOME's discovered source catalog.
	if homeCodexSkillsDir != "" {
		if lstatInfo, lstatErr := os.Lstat(homeCodexSkillsDir); lstatErr != nil {
			if isPermissionError(lstatErr) {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
		} else if resolved, resolveErr := resolveDirEntryLinkTarget(homeCodexSkillsDir, lstatInfo); resolveErr != nil {
			if isPermissionError(resolveErr) {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
			if !errors.Is(resolveErr, os.ErrNotExist) {
				nativeVisibilityErr = fmt.Errorf("%w: unresolvable default Codex Skill tree", ErrCodexNativeVisibilityUnsafe)
			} else if isLinkFileInfo(lstatInfo) {
				if _, statErr := os.Stat(homeCodexSkillsDir); isPermissionError(statErr) {
					return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
				} else if !errors.Is(statErr, os.ErrNotExist) {
					nativeVisibilityErr = fmt.Errorf("%w: unresolvable default Codex Skill tree", ErrCodexNativeVisibilityUnsafe)
				}
			}
		} else {
			resolved = filepath.Clean(resolved)
			info, statErr := os.Stat(resolved)
			if statErr != nil {
				if isPermissionError(statErr) {
					return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
				}
			} else if info.IsDir() {
				canonicalHomeCodexSkills = canonicalDirByIdentity(info, resolved)
				recordDirectDir(info, canonicalHomeCodexSkills)
				if !seenAllowedRoot[canonicalHomeCodexSkills] {
					roots = append(roots, codexSkillRoot{
						dir:                homeCodexSkillsDir,
						label:              "~/.codex/skills",
						source:             "codex",
						sourcePriority:     codexSourcePriorityCodex,
						isNativeRoot:       true,
						suppressOnlyNative: true,
					})
				}
			}
		}
	}

	seenCanonical := make(map[string]*codexDiscoveredSkill)
	seenByFold := make(map[string][]seenSkillIdentity)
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
	cachedInspectConfinedManifest := func(graphDir string) confinedManifestInspection {
		if insp, ok := inspectedManifestByGraph[graphDir]; ok {
			return insp
		}
		insp := inspectConfinedManifestState(graphDir)
		inspectedManifestByGraph[graphDir] = insp
		return insp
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
	scanOrReuseDir := func(canonicalDir, rootLabel string, perDirLimit int, collectSubdirs bool) (*cachedDirScan, error) {
		if cached := scannedDirCache[canonicalDir]; cached != nil {
			if cached.entriesRead > perDirLimit {
				return nil, formatSkillScanEntriesLimitErr(perDirLimit, rootLabel)
			}
			if !collectSubdirs || cached.subdirsLoaded {
				return cached, nil
			}
			// Previously scanned at depth 6 without collecting subdirs; reload
			// subdirs without double-counting this directory in scannedDirs or
			// totalScannedEntries.
			remainingTotal := MaxCodexSkillTotalScanEntries - totalScannedEntries + cached.entriesRead
			scanRes, err := scanBoundedSkillDir(canonicalDir, perDirLimit, remainingTotal, true)
			if err != nil {
				return nil, err
			}
			if scanRes.entriesRead > cached.entriesRead {
				totalScannedEntries += scanRes.entriesRead - cached.entriesRead
			}
			if scanRes.limitKind == skillScanLimitDirEntries {
				return nil, formatSkillScanEntriesLimitErr(perDirLimit, rootLabel)
			}
			if scanRes.limitKind == skillScanLimitTotalEntries {
				return nil, formatSkillScanTotalEntriesLimitErr(rootLabel)
			}
			cached.entriesRead = scanRes.entriesRead
			cached.entriesBeforeSkill = scanRes.entriesBeforeSkill
			cached.nameBytesSum = scanRes.nameBytesSum
			cached.nameBytesBeforeSkill = scanRes.nameBytesBeforeSkill
			cached.nonManifestRegular = scanRes.nonManifestRegular
			cached.hasExactManifest = scanRes.hasExactManifest
			cached.subdirs = scanRes.subdirs
			cached.subdirsLoaded = true
			return cached, nil
		}
		scannedDirs++
		if scannedDirs > MaxCodexSkillScanDirs {
			return nil, formatSkillScanDirLimitErr(rootLabel)
		}
		scanRes, err := scanBoundedSkillDir(canonicalDir, perDirLimit, MaxCodexSkillTotalScanEntries-totalScannedEntries, collectSubdirs)
		if err != nil {
			return nil, err
		}
		totalScannedEntries += scanRes.entriesRead
		if scanRes.limitKind == skillScanLimitDirEntries {
			return nil, formatSkillScanEntriesLimitErr(perDirLimit, rootLabel)
		}
		if scanRes.limitKind == skillScanLimitTotalEntries {
			return nil, formatSkillScanTotalEntriesLimitErr(rootLabel)
		}
		entry := &cachedDirScan{
			entriesRead:          scanRes.entriesRead,
			entriesBeforeSkill:   scanRes.entriesBeforeSkill,
			nameBytesSum:         scanRes.nameBytesSum,
			nameBytesBeforeSkill: scanRes.nameBytesBeforeSkill,
			nonManifestRegular:   scanRes.nonManifestRegular,
			hasExactManifest:     scanRes.hasExactManifest,
			subdirsLoaded:        collectSubdirs,
			subdirs:              scanRes.subdirs,
		}
		scannedDirCache[canonicalDir] = entry
		return entry, nil
	}
	resolveExactChildEntryName := func(parentOnDisk, parentGraphDir, targetSeg string, targetInfo os.FileInfo, rootLabel string) (string, bool, error) {
		if parentOnDisk == "" || targetSeg == "" || targetInfo == nil {
			return "", false, nil
		}
		// Fast path: check cached subdirs from Phase 1/2 before reading disk.
		if cached := scannedDirCache[parentGraphDir]; cached != nil && cached.subdirsLoaded {
			var fallback []string
			for _, entry := range cached.subdirs {
				name := entry.Name()
				if name == targetSeg || strings.EqualFold(name, targetSeg) {
					if info, err := os.Lstat(filepath.Join(parentOnDisk, name)); err == nil && os.SameFile(info, targetInfo) {
						return name, true, nil
					}
				} else {
					fallback = append(fallback, name)
				}
			}
			for _, name := range fallback {
				if info, err := os.Lstat(filepath.Join(parentOnDisk, name)); err == nil && os.SameFile(info, targetInfo) {
					return name, true, nil
				}
			}
		}
		dirRoot, err := os.OpenRoot(parentOnDisk)
		if errors.Is(err, os.ErrNotExist) {
			return "", false, nil
		}
		if err != nil {
			if isPermissionError(err) {
				return "", false, ErrSkillDirectoryUnreadable
			}
			return "", false, nil
		}
		defer dirRoot.Close()
		f, err := dirRoot.Open(".")
		if err != nil {
			if isPermissionError(err) {
				return "", false, ErrSkillDirectoryUnreadable
			}
			return "", false, nil
		}
		defer f.Close()
		readCount := 0
		var nonFoldCandidates []string
		for readCount <= maxCodexSkillNestedDirEntries {
			remaining := maxCodexSkillNestedDirEntries + 1 - readCount
			batch := min(remaining, skillDirReadBatchSize)
			chunk, readErr := f.ReadDir(batch)
			for _, entry := range chunk {
				readCount++
				if readCount > maxCodexSkillNestedDirEntries {
					return "", false, formatSkillScanEntriesLimitErr(maxCodexSkillNestedDirEntries, rootLabel)
				}
				name := entry.Name()
				if name == targetSeg || strings.EqualFold(name, targetSeg) {
					if info, lstatErr := dirRoot.Lstat(name); lstatErr == nil && os.SameFile(info, targetInfo) {
						return name, true, nil
					}
					continue
				}
				if isCandidateDirEntryType(entry.Type()) {
					nonFoldCandidates = append(nonFoldCandidates, name)
				}
			}
			if errors.Is(readErr, io.EOF) || len(chunk) == 0 {
				break
			}
			if readErr != nil {
				return "", false, ErrSkillDirectoryUnreadable
			}
		}
		for _, name := range nonFoldCandidates {
			if info, lstatErr := dirRoot.Lstat(name); lstatErr == nil && os.SameFile(info, targetInfo) {
				return name, true, nil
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

	recordUnprojected := func(root codexSkillRoot, graphDir, directDir string, isDirect bool, dirInfo os.FileInfo, insp confinedManifestInspection, parsedName, nativeEntryManifest string) {
		manifestPath := filepath.Join(graphDir, "SKILL.md")
		dirName := filepath.Base(graphDir)
		if isDirect && directDir != "" {
			manifestPath = filepath.Join(directDir, "SKILL.md")
			dirName = filepath.Base(directDir)
		}
		// Treat both $HOME/.agents/skills and $HOME/.codex/skills (which Codex
		// CLI discovers as scope=repo whenever cwd == HOME) as natively visible
		// so unprojected manifests there always receive exact-path suppression
		// and contribute to SkillDigest.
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
			existing.addNativeEntryPath(nativeEntryManifest)
			return
		}
		item := &codexUnprojectedManifest{
			canonicalPath: manifestPath,
			graphDir:      graphDir,
			manifestInfo:  insp.info,
			dirInfo:       dirInfo,
			source:        root.source,
			parsedName:    parsedName,
			dirName:       dirName,
			size:          insp.size,
			headSHA:       insp.headSHA,
			nativeVisible: nativeVisible,
			directOnDisk:  isDirect,
		}
		item.addNativeEntryPath(nativeEntryManifest)
		unprojectedByGraph[graphDir] = item
	}
	inspectDirectoryManifest := func(root codexSkillRoot, graphDir, directDir string, isDirect bool, dirInfo os.FileInfo, nativeEntryManifest string) error {
		graphManifestKey := filepath.Join(graphDir, "SKILL.md")
		canonicalManifest := graphManifestKey
		if isDirect && directDir != "" {
			canonicalManifest = filepath.Join(directDir, "SKILL.md")
		}
		// Fast path: physical directory already discovered as a valid Skill.
		// Reuse cached record without re-reading or re-hashing SKILL.md (P1-5).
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
				existing.addNativeEntryPath(nativeEntryManifest)
			}
			return nil
		}

		insp := cachedInspectConfinedManifest(graphDir)
		switch insp.state {
		case manifestMissing:
			return nil
		case manifestPermissionErr:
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
			recordUnprojected(root, graphDir, directDir, isDirect, dirInfo, insp, insp.parsedName, nativeEntryManifest)
			return nil
		case manifestRegularValid:
		}

		foldKey := strings.ToLower(graphManifestKey)
		var existingSameFile *codexDiscoveredSkill
		for _, prior := range seenByFold[foldKey] {
			// Require BOTH manifest and parent directory identity so two
			// distinct directories hard-linking the same SKILL.md remain
			// separate entries.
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
				existingSameFile.addNativeEntryPath(nativeEntryManifest)
			}
			return nil
		}

		// Suppress-only native roots (separate default $HOME/.codex/skills when
		// running with a custom CODEX_HOME) never enter the discovered source
		// catalog; record every regular manifest strictly for exact-path
		// suppression and SkillDigest accounting.
		if root.suppressOnlyNative {
			recordUnprojected(root, graphDir, directDir, isDirect, dirInfo, insp, parseSkillFrontmatterName(insp.raw), nativeEntryManifest)
			return nil
		}

		fallbackDirName := filepath.Base(graphDir)
		if isDirect && directDir != "" {
			fallbackDirName = filepath.Base(directDir)
		}
		meta, nameFromDir, ok := parseCodexSkillFrontmatter(insp.raw, fallbackDirName)
		if !ok {
			if unprojectedByGraph[graphDir] == nil {
				skippedInvalidCount++
			}
			recordUnprojected(root, graphDir, directDir, isDirect, dirInfo, insp, parseSkillFrontmatterName(insp.raw), nativeEntryManifest)
			return nil
		}
		// Defer resolveCodexSkillEnabled until all directory walks complete so
		// exact on-disk paths and directory-fallback names are finalized before
		// computing Enabled / explicitlyEnabled (P1-2).
		content := sha256.Sum256(insp.raw)
		contentHex := hex.EncodeToString(content[:])
		nativeDiscoverable := root.isNativeRoot ||
			(canonicalUserSkills != "" && isWithinOrEqualCanonicalRoot(canonicalUserSkills, graphDir)) ||
			(canonicalHomeCodexSkills != "" && isWithinOrEqualCanonicalRoot(canonicalHomeCodexSkills, graphDir))
		rec := &codexDiscoveredSkill{
			skill: CodexSkill{
				Name:        meta.Name,
				Description: meta.Description,
				Path:        canonicalManifest,
				Source:      root.source,
				contentSHA:  contentHex,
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
		rec.addNativeEntryPath(nativeEntryManifest)
		seenCanonical[graphManifestKey] = rec
		seenByFold[foldKey] = append(seenByFold[foldKey], seenSkillIdentity{
			manifestInfo: insp.info,
			dirInfo:      dirInfo,
			entryPtr:     rec,
		})
		allDiscovered = append(allDiscovered, rec)
		return nil
	}

	hasVisitedDir := func(table map[string][]seenWalkDirIdentity, dirFold string, info os.FileInfo) bool {
		for _, prior := range table[dirFold] {
			if os.SameFile(prior.dirInfo, info) {
				return true
			}
		}
		return false
	}

	globalWalkedDirs := make(map[string][]seenWalkDirIdentity)
	recordGlobalWalkedDir := func(dirFold string, info os.FileInfo, walkedDirectly bool, depth int) {
		if info == nil {
			return
		}
		for i := range globalWalkedDirs[dirFold] {
			if os.SameFile(globalWalkedDirs[dirFold][i].dirInfo, info) {
				if walkedDirectly {
					globalWalkedDirs[dirFold][i].walkedDirectly = true
				}
				if depth < globalWalkedDirs[dirFold][i].minDepth {
					globalWalkedDirs[dirFold][i].minDepth = depth
				}
				return
			}
		}
		globalWalkedDirs[dirFold] = append(globalWalkedDirs[dirFold], seenWalkDirIdentity{
			dirInfo:        info,
			walkedDirectly: walkedDirectly,
			minDepth:       depth,
		})
	}
	hasGlobalWalkedAtOrBelowDepth := func(canonicalDir string, info os.FileInfo, maxDepth int, requireDirect bool) bool {
		if info == nil {
			return false
		}
		dirFold := strings.ToLower(canonicalDir)
		for _, prior := range globalWalkedDirs[dirFold] {
			if os.SameFile(prior.dirInfo, info) {
				return prior.minDepth <= maxDepth && (!requireDirect || prior.walkedDirectly)
			}
		}
		return false
	}

	var walkDir func(root codexSkillRoot, rootCanonicalDir, currentDir, currentCanonicalDir, currentDirectDir string, directFromRoot bool, currentDirInfo os.FileInfo, currentNativeManifest string, depth int, activeAncestors, walkedDirs map[string][]seenWalkDirIdentity) error
	walkDir = func(root codexSkillRoot, rootCanonicalDir, currentDir, currentCanonicalDir, currentDirectDir string, directFromRoot bool, currentDirInfo os.FileInfo, currentNativeManifest string, depth int, activeAncestors, walkedDirs map[string][]seenWalkDirIdentity) error {
		perDirLimit := maxCodexSkillNestedDirEntries
		if depth == 0 {
			perDirLimit = MaxCodexSkillScanEntries
		}
		scanRes, err := scanOrReuseDir(currentCanonicalDir, root.label, perDirLimit, depth < maxCodexSkillWalkDepth)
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
			recordGlobalWalkedDir(strings.ToLower(currentCanonicalDir), currentDirInfo, directFromRoot, depth)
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
			canonicalDir, err := resolveDirEntryLinkTarget(entryPath, entryInfo)
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				if isLink {
					if !errors.Is(err, os.ErrNotExist) {
						recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "unresolvable directory link inside Skill tree")
					} else {
						if _, statErr := os.Stat(entryPath); isPermissionError(statErr) {
							return ErrSkillDirectoryUnreadable
						} else if !errors.Is(statErr, os.ErrNotExist) {
							recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "unresolvable directory link inside Skill tree")
						}
					}
				} else if !errors.Is(err, os.ErrNotExist) {
					recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "directory entry could not be resolved inside Skill tree")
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
			// Unify representative path by os.SameFile identity before boundary
			// checks, alias-edge recording, and BFS reachability.
			canonicalDir = canonicalDirByIdentity(dirInfo, rawCanonicalDir)
			dirFold := strings.ToLower(canonicalDir)
			withinAllowed := isWithinAnyCanonicalRoot(allowedCanonicalRoots, canonicalDir) || seenAllowedRoot[canonicalDir]
			if !withinAllowed && root.suppressOnlyNative {
				withinAllowed = isWithinOrEqualCanonicalRoot(rootCanonicalDir, canonicalDir)
			}
			if !withinAllowed {
				skippedInvalidCount++
				recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "symlink resolves outside allowed Skill roots")
				continue
			}
			// Preserve every safe directory link edge in the projection
			// reachability graph BEFORE cycle/visited skips so already-visited
			// sibling subtrees reachable through a projected directory link
			// remain tracked for suppression, unsafe-subtree fail-closed checks,
			// and SkillDigest accounting.
			if isLink {
				addDirAliasEdge(currentCanonicalDir, canonicalDir)
			}
			if hasVisitedDir(activeAncestors, dirFold, dirInfo) {
				// Self-loop or ancestor symlink cycle back to an active
				// directory: record as unsafe so any home where this cycle is
				// reachable fails closed instead of silently skipping.
				skippedInvalidCount++
				recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "symlink cycle back to ancestor directory")
				continue
			}
			if !root.isNativeRoot && seenAllowedRoot[canonicalDir] {
				// Non-native root pointing back to another already-scanned Skill root.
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
			for i := range walkedDirs[dirFold] {
				if os.SameFile(walkedDirs[dirFold][i].dirInfo, dirInfo) {
					matchedWalked = &walkedDirs[dirFold][i]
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
				for i := range globalWalkedDirs[dirFold] {
					if os.SameFile(globalWalkedDirs[dirFold][i].dirInfo, dirInfo) {
						prior := &globalWalkedDirs[dirFold][i]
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
				walkedDirs[dirFold] = append(walkedDirs[dirFold], seenWalkDirIdentity{
					dirInfo:        dirInfo,
					walkedDirectly: childDirectFromRoot,
					minDepth:       childDepth,
				})
			}
			activeAncestors[dirFold] = append(activeAncestors[dirFold], seenWalkDirIdentity{dirInfo: dirInfo})
			walkErr := walkDir(root, rootCanonicalDir, entryPath, canonicalDir, childDirectDir, childDirectFromRoot, dirInfo, nativeEntryManifest, childDepth, activeAncestors, walkedDirs)
			activeAncestors[dirFold] = activeAncestors[dirFold][:len(activeAncestors[dirFold])-1]
			if walkErr != nil {
				return walkErr
			}
		}
		return nil
	}

	for _, root := range roots {
		rootInfo, statErr := os.Stat(root.dir)
		if errors.Is(statErr, os.ErrNotExist) {
			continue
		}
		if statErr != nil {
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		}
		if !rootInfo.IsDir() {
			continue
		}
		resolvedRoot, resolveErr := resolveRealDirPath(root.dir)
		if resolveErr != nil {
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		}
		cleanRoot := canonicalDirByIdentity(rootInfo, filepath.Clean(resolvedRoot))
		recordDirectDir(rootInfo, cleanRoot)
		activeAncestors := map[string][]seenWalkDirIdentity{
			strings.ToLower(cleanRoot): {{dirInfo: rootInfo}},
		}
		walkedDirs := map[string][]seenWalkDirIdentity{
			strings.ToLower(cleanRoot): {{dirInfo: rootInfo, walkedDirectly: true, minDepth: 0}},
		}
		var rootNativeManifest string
		if root.isNativeRoot && cleanRoot != "" {
			rootNativeManifest = filepath.Join(cleanRoot, "SKILL.md")
		}
		if err := walkDir(root, cleanRoot, root.dir, cleanRoot, cleanRoot, true, rootInfo, rootNativeManifest, 0, activeAncestors, walkedDirs); err != nil {
			return codexSkillCatalog{}, err
		}
	}

	// Upgrade any symlink-discovered records (e.g. a depth-7+ target reached
	// through a case-variant alias on APFS/NTFS that the direct depth-6 walk
	// never reached) to exact on-disk directory casing BEFORE rule evaluation
	// so directory-fallback Skill names and path rules always match true disk
	// spelling (P1-2).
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
				continue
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
				continue
			}
			unproj.canonicalPath = filepath.Join(trueDir, "SKILL.md")
			unproj.dirName = filepath.Base(trueDir)
			unproj.directOnDisk = true
		}
		return nil
	}
	// Unify user path rules to exact on-disk paths (matching both manifest file
	// and parent directory identity via os.SameFile) so toggling a symlink
	// alias's case (e.g. DirCase <-> dircase) never drifts emitted rule count
	// or SkillDigest, both before rule evaluation and after Phase 2 additions.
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
	if err := unifyUserRulesToOnDiskPaths(); err != nil {
		return codexSkillCatalog{}, err
	}

	// Evaluate enable/disable rules once for every discovered Skill AFTER all
	// directory walks have upgraded paths and directory-fallback names to exact
	// on-disk casing and user path rules have been unified (P1-2).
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
			suppressedDuplicateRecs = append(suppressedDuplicateRecs, entry)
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
	projectedDirs := make([]string, 0, selectedCount)
	for i := range selectedCount {
		projectedEnabled[i] = orderedEnabled[i].skill
		projectedDirs = append(projectedDirs, orderedEnabled[i].graphDir)
	}

	// Phase 2: Projecting a skill discovered at depth >= 2 into
	// CODEX_HOME/skills/linger-local-<24hex> mounts its directory at depth 1,
	// shifting descendants up to 5 levels below it into Codex CLI's 6-level
	// scan horizon. Verify any projected skill whose subtree was not already
	// walked from depth <= 1 so depth-shifted nested manifests are suppressed
	// and depth-shifted symlink/junction escapes, cycles, ELOOP, or EACCES
	// still fail closed, reusing cached directory reads without double-counting.
	isAlreadyDiscoveredManifest := func(graphDir string, manifestInfo, dirInfo os.FileInfo) bool {
		manifestKey := filepath.Join(graphDir, "SKILL.md")
		if seenCanonical[manifestKey] != nil {
			return true
		}
		if manifestInfo == nil || dirInfo == nil {
			return false
		}
		for _, prior := range seenByFold[strings.ToLower(manifestKey)] {
			if os.SameFile(prior.manifestInfo, manifestInfo) && os.SameFile(prior.dirInfo, dirInfo) {
				return true
			}
		}
		return false
	}
	var walkProjectedSubtree func(rec *codexDiscoveredSkill, currentDir, currentCanonicalDir, currentDirectDir string, directFromRoot bool, currentDirInfo os.FileInfo, projectedDepth int, activeAncestors, walked map[string][]seenWalkDirIdentity) error
	walkProjectedSubtree = func(rec *codexDiscoveredSkill, currentDir, currentCanonicalDir, currentDirectDir string, directFromRoot bool, currentDirInfo os.FileInfo, projectedDepth int, activeAncestors, walked map[string][]seenWalkDirIdentity) error {
		scanRes, err := scanOrReuseDir(currentCanonicalDir, rec.rootLabel, maxCodexSkillNestedDirEntries, projectedDepth < maxCodexSkillWalkDepth)
		if err != nil {
			return err
		}
		if directFromRoot && currentDirectDir != "" {
			recordDirectDir(currentDirInfo, currentDirectDir)
		}
		if projectedDepth > 1 && scanRes.hasExactManifest {
			insp := cachedInspectConfinedManifest(currentCanonicalDir)
			switch insp.state {
			case manifestPermissionErr:
				return ErrSkillDirectoryUnreadable
			case manifestSymlink:
				if err := handleManifestSymlink(currentCanonicalDir, false, insp, "projected Skill subtree"); err != nil {
					return err
				}
			case manifestRegularValid, manifestUnprojectedRegular:
				if !isAlreadyDiscoveredManifest(currentCanonicalDir, insp.info, currentDirInfo) {
					parsedName := insp.parsedName
					if insp.state == manifestRegularValid {
						parsedName = parseSkillFrontmatterName(insp.raw)
					}
					recordUnprojected(codexSkillRoot{source: rec.skill.Source}, currentCanonicalDir, currentDirectDir, directFromRoot, currentDirInfo, insp, parsedName, "")
				}
			}
		}
		recordGlobalWalkedDir(strings.ToLower(currentCanonicalDir), currentDirInfo, directFromRoot, projectedDepth)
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
			canonicalDir, err := resolveDirEntryLinkTarget(entryPath, entryInfo)
			if err != nil {
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				if isLink {
					if !errors.Is(err, os.ErrNotExist) {
						recordUnsafeDir(currentCanonicalDir, false, "unresolvable directory link inside projected Skill subtree")
					} else {
						if _, statErr := os.Stat(entryPath); isPermissionError(statErr) {
							return ErrSkillDirectoryUnreadable
						} else if !errors.Is(statErr, os.ErrNotExist) {
							recordUnsafeDir(currentCanonicalDir, false, "unresolvable directory link inside projected Skill subtree")
						}
					}
				} else if !errors.Is(err, os.ErrNotExist) {
					recordUnsafeDir(currentCanonicalDir, false, "directory entry could not be resolved inside projected Skill subtree")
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
			dirFold := strings.ToLower(canonicalDir)
			if !isWithinAnyCanonicalRoot(allowedCanonicalRoots, canonicalDir) && !seenAllowedRoot[canonicalDir] {
				recordUnsafeDir(currentCanonicalDir, false, "symlink resolves outside allowed Skill roots")
				continue
			}
			if isLink {
				addDirAliasEdge(currentCanonicalDir, canonicalDir)
			}
			if hasVisitedDir(activeAncestors, dirFold, dirInfo) {
				recordUnsafeDir(currentCanonicalDir, false, "symlink cycle back to ancestor directory")
				continue
			}
			childProjectedDepth := projectedDepth + 1
			childDirectFromRoot := directFromRoot && !isLink
			if hasGlobalWalkedAtOrBelowDepth(canonicalDir, dirInfo, childProjectedDepth, childDirectFromRoot) {
				continue
			}
			childDirectDir := ""
			if childDirectFromRoot && currentDirectDir != "" {
				childDirectDir = filepath.Join(currentDirectDir, entry.Name())
				recordDirectDir(dirInfo, childDirectDir)
			}
			var matched *seenWalkDirIdentity
			for i := range walked[dirFold] {
				if os.SameFile(walked[dirFold][i].dirInfo, dirInfo) {
					matched = &walked[dirFold][i]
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
				walked[dirFold] = append(walked[dirFold], seenWalkDirIdentity{
					dirInfo:        dirInfo,
					walkedDirectly: childDirectFromRoot,
					minDepth:       childProjectedDepth,
				})
			}
			activeAncestors[dirFold] = append(activeAncestors[dirFold], seenWalkDirIdentity{dirInfo: dirInfo})
			walkErr := walkProjectedSubtree(rec, entryPath, canonicalDir, childDirectDir, childDirectFromRoot, dirInfo, childProjectedDepth, activeAncestors, walked)
			activeAncestors[dirFold] = activeAncestors[dirFold][:len(activeAncestors[dirFold])-1]
			if walkErr != nil {
				return walkErr
			}
		}
		return nil
	}
	for i := range selectedCount {
		rec := orderedEnabled[i]
		projDir := projectedDirs[i]
		if hasGlobalWalkedAtOrBelowDepth(projDir, rec.dirInfo, 1, rec.directOnDisk) {
			continue
		}
		startDir := filepath.Dir(rec.skill.Path)
		activeAncestors := map[string][]seenWalkDirIdentity{
			strings.ToLower(projDir): {{dirInfo: rec.dirInfo}},
		}
		walked := map[string][]seenWalkDirIdentity{
			strings.ToLower(projDir): {{dirInfo: rec.dirInfo, walkedDirectly: rec.directOnDisk, minDepth: 1}},
		}
		if err := walkProjectedSubtree(rec, startDir, projDir, startDir, rec.directOnDisk, rec.dirInfo, 1, activeAncestors, walked); err != nil {
			return codexSkillCatalog{}, err
		}
	}

	// Re-run on-disk path upgrade and user-rule unification AFTER Phase 2 so
	// depth-shifted manifests discovered in Phase 2 (and any user path rules
	// referencing them through case-variant aliases) unify to identical on-disk
	// paths and produce a case-invariant SkillDigest (P2-1).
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

	// Collect all native-visible or projected-reachable unprojected manifests
	// (including $HOME/.codex/skills discovered when cwd == HOME and any
	// subtrees reachable via same-root directory symlink alias edges) so they
	// receive exact path disable rules in config.toml and contribute to
	// SkillDigest.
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

	// Collect all canonical and native entry paths that must be suppressed in
	// projected config.toml (disabled, omitted, losing duplicates, and
	// native-visible unprojected manifests).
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
	for _, unproj := range unprojectedSuppressed {
		addSuppressed(unproj.canonicalPath)
		for _, entryPath := range unproj.nativeEntryPaths {
			addSuppressed(entryPath)
		}
	}
	sort.Strings(suppressedPaths)

	return codexSkillCatalog{
		ProjectedEnabled:      projectedEnabled,
		ProjectedRecords:      orderedEnabled[:selectedCount],
		Disabled:              disabled,
		Omitted:               omitted,
		SuppressedDuplicates:  suppressedDuplicates,
		UnprojectedSuppressed: unprojectedSuppressed,
		SuppressedPaths:       suppressedPaths,
		UserRules:             rules,
		ScannedDirs:           scannedDirCache,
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

// stripPathError removes host filesystem paths from *os.LinkError and
// *os.PathError while retaining the operation name and underlying errno so
// callers preserve errors.Is without leaking absolute host paths.
func stripPathError(err error) error {
	if err == nil {
		return nil
	}
	var linkErr *os.LinkError
	if errors.As(err, &linkErr) {
		return fmt.Errorf("%s: %w", linkErr.Op, linkErr.Err)
	}
	var pathErr *os.PathError
	if errors.As(err, &pathErr) {
		return fmt.Errorf("%s: %w", pathErr.Op, pathErr.Err)
	}
	return err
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

// scanBoundedSkillDir streams entries of dir in fixed-size batches using a
// confined os.Root handle. Regular non-SKILL.md files and hidden entries are
// discarded immediately per batch while accumulating exact sorted-BFS entry
// and byte statistics needed to verify Codex CLI reachability.
func scanBoundedSkillDir(dir string, perDirLimit, remainingTotal int, collectSubdirs bool) (skillDirScanResult, error) {
	dirRoot, err := os.OpenRoot(dir)
	if errors.Is(err, os.ErrNotExist) {
		return skillDirScanResult{}, nil
	}
	if err != nil {
		return skillDirScanResult{}, ErrSkillDirectoryUnreadable
	}
	defer dirRoot.Close()
	f, err := dirRoot.Open(".")
	if err != nil {
		return skillDirScanResult{}, ErrSkillDirectoryUnreadable
	}
	defer f.Close()

	effectiveLimit := perDirLimit
	exceedKind := skillScanLimitDirEntries
	if remainingTotal < effectiveLimit {
		effectiveLimit = remainingTotal
		exceedKind = skillScanLimitTotalEntries
	}
	if effectiveLimit < 0 {
		return skillDirScanResult{limitKind: exceedKind}, nil
	}

	var res skillDirScanResult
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
			res.nameBytesSum += len(name)
			if name < "SKILL.md" {
				res.entriesBeforeSkill++
				res.nameBytesBeforeSkill += len(name)
			}
			if name == "SKILL.md" {
				res.hasExactManifest = true
			}
			if strings.HasPrefix(name, ".") {
				continue
			}
			entryType := entry.Type()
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
// fixed-size batches using a confined os.Root handle and returns them sorted by
// name. The bool result reports whether dir exceeded maxEntries.
func readBoundedDirEntries(dir string, maxEntries int) ([]os.DirEntry, bool, error) {
	dirRoot, err := os.OpenRoot(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, ErrSkillDirectoryUnreadable
	}
	defer dirRoot.Close()
	f, err := dirRoot.Open(".")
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
		if r == '/' || r == '\\' || r < 0x20 || r == 0x7f {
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
		errs = append(errs, readErr)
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
// appends run-scoped path suppression rules for disabled, omitted, and losing
// native-discoverable duplicate skills (P2-1).
func buildCodexSkillRules(catalog codexSkillCatalog, target string, linkNameByCanonical map[string]string) []projectedSkillRuleEntry {
	var out []projectedSkillRuleEntry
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
		out = append(out, entry)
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

// verifyCodexProjectedBFSReachability verifies that every selected enabled
// Skill mounted in CODEX_HOME/skills is reachable under Codex CLI's sorted-BFS
// per-root budgets (20,000 entries, 2,000 directories, 4 MiB response bytes).
// If Codex CLI would truncate before reaching any projected manifest, fail
// closed with ErrSkillScanLimitExceeded rather than silently dropping Skills.
func verifyCodexProjectedBFSReachability(
	skillsDirPath string,
	expected map[string]string,
	expectedRecordByLink map[string]*codexDiscoveredSkill,
	preservedNonManaged []preservedSkillsRootEntry,
	scannedDirs map[string]*cachedDirScan,
) error {
	if len(expected) == 0 {
		return nil
	}
	type depth0Entry struct {
		name      string
		isManaged bool
		isCandDir bool
	}
	entries := make([]depth0Entry, 0, len(expected)+len(preservedNonManaged)+1)
	hasSystem := false
	for _, p := range preservedNonManaged {
		if p.name == ".system" {
			hasSystem = true
		}
		entries = append(entries, depth0Entry{
			name:      p.name,
			isCandDir: p.isCandidateDir,
		})
	}
	// Reserve one hidden entry for .system because Codex CLI unpacks .system
	// into CODEX_HOME/skills before running its BFS discovery pass.
	if !hasSystem {
		entries = append(entries, depth0Entry{name: ".system"})
	}
	for name := range expected {
		entries = append(entries, depth0Entry{name: name, isManaged: true, isCandDir: true})
	}
	slices.SortFunc(entries, func(a, b depth0Entry) int {
		return strings.Compare(a.name, b.name)
	})

	if resolvedSkillsDir, err := resolveRealDirPath(skillsDirPath); err == nil && resolvedSkillsDir != "" {
		skillsDirPath = filepath.Clean(resolvedSkillsDir)
	}
	visitedDirs := 1
	visitedEntries := 0
	visitedBytes := 0
	queue := make([]depth0Entry, 0, len(expected))
	rootFixed := len(skillsDirPath) + 1 + codexCLIEntryPathOverhead
	for _, e := range entries {
		visitedEntries++
		visitedBytes += rootFixed + len(e.name)
		if visitedEntries > codexCLIMaxEntriesPerRoot {
			return formatSkillScanProjectedReachabilityErr(fmt.Sprintf("exceeds %d Codex CLI entries", codexCLIMaxEntriesPerRoot))
		}
		if visitedBytes > codexCLIMaxResponseBytesPerRoot {
			return formatSkillScanProjectedReachabilityErr("exceeds Codex CLI response byte budget")
		}
		if strings.HasPrefix(e.name, ".") || !e.isCandDir {
			continue
		}
		queue = append(queue, e)
	}

	reachedManaged := 0
	for _, item := range queue {
		visitedDirs++
		if visitedDirs > codexCLIMaxDirsPerRoot {
			break
		}
		entryParentPath := filepath.Join(skillsDirPath, item.name)
		perEntryFixed := len(entryParentPath) + 1 + codexCLIEntryPathOverhead
		if item.isManaged {
			rec := expectedRecordByLink[item.name]
			var scan *cachedDirScan
			if rec != nil {
				scan = scannedDirs[rec.graphDir]
			}
			if scan == nil {
				res, err := scanBoundedSkillDir(expected[item.name], maxCodexSkillNestedDirEntries, codexCLIMaxEntriesPerRoot, false)
				if err != nil {
					return err
				}
				if res.limitKind != skillScanLimitNone {
					return formatSkillScanProjectedReachabilityErr(fmt.Sprintf("exceeds %d Codex CLI entries", codexCLIMaxEntriesPerRoot))
				}
				scan = &cachedDirScan{
					entriesRead:          res.entriesRead,
					entriesBeforeSkill:   res.entriesBeforeSkill,
					nameBytesSum:         res.nameBytesSum,
					nameBytesBeforeSkill: res.nameBytesBeforeSkill,
					hasExactManifest:     res.hasExactManifest,
				}
			}
			entriesThroughSkill := visitedEntries + scan.entriesBeforeSkill + 1
			bytesThroughSkill := scan.nameBytesBeforeSkill + len("SKILL.md") + (scan.entriesBeforeSkill+1)*perEntryFixed
			if !scan.hasExactManifest || entriesThroughSkill > codexCLIMaxEntriesPerRoot {
				return formatSkillScanProjectedReachabilityErr(fmt.Sprintf("exceeds %d Codex CLI entries", codexCLIMaxEntriesPerRoot))
			}
			if visitedBytes+bytesThroughSkill > codexCLIMaxResponseBytesPerRoot {
				return formatSkillScanProjectedReachabilityErr("exceeds Codex CLI response byte budget")
			}
			reachedManaged++
			visitedEntries += scan.entriesRead
			visitedBytes += scan.nameBytesSum + scan.entriesRead*perEntryFixed
			if visitedEntries > codexCLIMaxEntriesPerRoot || visitedBytes > codexCLIMaxResponseBytesPerRoot {
				break
			}
			continue
		}
		// Account for preserved non-managed subdirectories in CODEX_HOME/skills
		// that sort ahead of or alongside managed projection links.
		res, err := scanBoundedSkillDir(entryParentPath, maxCodexSkillNestedDirEntries, codexCLIMaxEntriesPerRoot-visitedEntries, false)
		if err != nil {
			return err
		}
		if res.limitKind != skillScanLimitNone {
			break
		}
		visitedEntries += res.entriesRead
		visitedBytes += res.nameBytesSum + res.entriesRead*perEntryFixed
		if visitedEntries > codexCLIMaxEntriesPerRoot || visitedBytes > codexCLIMaxResponseBytesPerRoot {
			break
		}
	}
	if reachedManaged < len(expected) {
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
	isCandidateDir bool
}

// syncCodexSkills projects only Skill directories; sessions, plugin
// executors, hooks and credentials remain outside this projection. It returns
// the digest, merged skills.config rules to serialize atomically into
// config.toml, and newly created link names for rollback. Entries outside the
// Daemon's exact linger-local-<24hex> symlink namespace (including uppercase
// collisions and ordinary files/directories) are never removed. On any error,
// daemon-owned links are cleaned up and all errors (including cleanup errors)
// are joined and returned so callers fail closed.
func syncCodexSkills(skillsRoot *os.Root, target, sharedHome, userHome, workingDir string, rawConfig []byte, logger *slog.Logger) (result codexSkillSyncResult, retErr error) {
	defer func() {
		if retErr != nil {
			if cleanErr := cleanupProjectedCodexSkills(skillsRoot, logger); cleanErr != nil {
				retErr = errors.Join(retErr, fmt.Errorf("cleanup stale Codex Skill projections: %w", cleanErr))
			}
		}
	}()

	catalog, err := discoverCodexSkillCatalogFromConfig(sharedHome, userHome, workingDir, rawConfig)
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

	ruleEntries := buildCodexSkillRules(catalog, target, linkNameByCanonical)
	if len(catalog.SuppressedPaths) > maxCodexProjectedSkillRules || len(ruleEntries) > maxCodexProjectedSkillRules {
		return codexSkillSyncResult{}, fmt.Errorf("%w: projected Skill rule count exceeds %d", ErrCodexConfigLimitExceeded, maxCodexProjectedSkillRules)
	}

	alreadyLinked := make(map[string]bool, len(expected))
	var preservedNonManaged []preservedSkillsRootEntry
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
			preservedNonManaged = append(preservedNonManaged, preservedSkillsRootEntry{
				name:           name,
				isCandidateDir: isCandidateDirEntryType(entry.Type()),
			})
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
				preservedNonManaged = append(preservedNonManaged, preservedSkillsRootEntry{
					name:           name,
					isCandidateDir: isCandidateDirEntryType(entry.Type()),
				})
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

	skillsDirPath := filepath.Join(target, "skills")
	if err := verifyCodexProjectedBFSReachability(skillsDirPath, expected, expectedRecordByLink, preservedNonManaged, catalog.ScannedDirs); err != nil {
		return codexSkillSyncResult{}, err
	}

	names := make([]string, 0, len(expected))
	for name := range expected {
		names = append(names, name)
	}
	sort.Strings(names)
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
			return codexSkillSyncResult{}, fmt.Errorf("inspect projected Skill slot %s: %w", name, stripPathError(statErr))
		}
		if err := createExclusiveDirectoryLinkInRoot(skillsRoot, name, expected[name], skillsDirPath); err != nil {
			return codexSkillSyncResult{}, fmt.Errorf("create projected Skill link %s: %w", name, stripPathError(err))
		}
		createdLinks = append(createdLinks, name)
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
		SkillDigest:    codexSkillDigest(catalog.ProjectedEnabled, expected, catalog.UnprojectedSuppressed, rulesDigest),
		DisableConfigs: disableConfigs,
		CreatedLinks:   createdLinks,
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
