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
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/pelletier/go-toml/v2"
	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
	"gopkg.in/yaml.v3"
)

// Pragmatic security boundary:
//   - In scope: streaming bounded ReadDir (depth-0/plugin 4096, nested dir 16384,
//     visited physical dirs 8192, total entries 65536, config rules 4096),
//     cross-root globalWalkedDirs dedup with shallow-first re-walk, codex-cli
//     depth-6 + depth-shift (rel 1..5), APFS/NTFS true disk names, fail-closed
//     non-ENOENT SKILL.md stat errors, Windows GetFinalPathNameByHandle junctions,
//     Unix O_DIRECTORY|O_NONBLOCK FIFO guard, symbolic scope errors, cwd visibility.
//   - Out of scope: same-OS-user concurrent TOCTOU races and Rust byte simulation.
const (
	// maxCodexSkillCatalogEntries caps how many enabled Codex Skills are
	// projected into an isolated CODEX_HOME and returned as enabled native
	// entries, aligned with the local-skills wire contract (maxItems: 256).
	maxCodexSkillCatalogEntries = 256
	// MaxCodexSkillScanEntries caps the total raw directory entries inspected
	// across all local Skill roots and plugin cache directories so a huge or
	// adversarial tree cannot exhaust memory, CPU, or file descriptors.
	MaxCodexSkillScanEntries = 4096
	maxCodexSkillWalkDepth   = 6
	skillDirReadBatchSize    = 256
	maxCodexConfigBytes      = 4 * 1024 * 1024
	maxStandaloneYAMLDepth   = 128
	maxStandaloneYAMLNodes   = 4096

	maxCodexNestedDirScanEntries  = 16384
	maxCodexSkillScanDirs         = 8192
	MaxCodexSkillTotalScanEntries = 65536
	maxCodexSkillConfigRules      = 4096
	codexUnwalkedDepth            = maxCodexSkillWalkDepth + 2

	codexSourcePriorityUser         = 1
	codexSourcePriorityLingerPlugin = 2
	codexSourcePriorityCodex        = 3
	codexSourcePriorityPlugin       = 4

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
	dir                   string
	source                string
	scopeLabel            string
	canonicalPath         string
	canonicalInfo         os.FileInfo
	sourcePriority        int
	isNativeRoot          bool
	suppressOnlyNative    bool
	repoOnlyNative        bool
	trackNativeEntryPaths bool
}

type codexDiscoveredSkill struct {
	skill              CodexSkill
	sourcePriority     int
	explicitlyEnabled  bool
	nativeDiscoverable bool
	directOnDisk       bool
	nameFromDir        bool
	nativeEntryPaths   []string
	manifestInfo       os.FileInfo
	dirInfo            os.FileInfo
}

type codexUnprojectedManifest struct {
	canonicalPath    string
	graphDir         string
	nativeEntryPaths []string
	manifestInfo     os.FileInfo
	dirInfo          os.FileInfo
	source           string
	parsedName       string
	dirName          string
	size             int64
	headSHA          string
	nativeVisible    bool
	directOnDisk     bool
}

type codexSkillCatalog struct {
	ProjectedEnabled      []CodexSkill
	ProjectedRecords      []*codexDiscoveredSkill
	Disabled              []CodexSkill
	Omitted               []CodexSkill
	SuppressedDuplicates  []CodexSkill
	RepoSkills            []CodexSkill
	UnprojectedSuppressed []codexUnprojectedManifest
	SuppressedPaths       []string
	UserRules             []compiledCodexSkillRule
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
func DiscoverCodexSkills(sharedHome, userHome string, pluginRoots ...string) ([]CodexSkill, error) {
	pluginRoot := ""
	if len(pluginRoots) > 0 {
		pluginRoot = pluginRoots[0]
	}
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
	catalog, err := discoverCodexSkillCatalogFromConfig(sharedHome, userHome, "", pluginRoot, rawConfig)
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
	dirInfo                                                               os.FileInfo
	minDepth, minNativeDepth, minEntryDepth, minNormalDepth, minRepoDepth int
	minDirectDepth, entryCount                                            int
	scannedFull, hasExact                                                 bool
	candidateNames                                                        []string
}

type trueDiskNameCache struct {
	seg          map[string]string
	dirIndex     map[string]map[string][]string
	totalEntries *int
}

type manifestCheckState int

const (
	manifestMissing manifestCheckState = iota
	manifestRegularValid
	manifestUnprojectedRegular
	manifestSymlink
	manifestInvalid
)

type confinedManifestInspection struct {
	state      manifestCheckState
	info       os.FileInfo
	size       int64
	headSHA    string
	parsedName string
	contentSHA string
	meta       skillFrontmatter
	dirNamed   bool
	valid      bool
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

func skillScanLimitError(scopeLabel string) error {
	if scopeLabel == "" {
		return ErrSkillScanLimitExceeded
	}
	return fmt.Errorf("%w (%s)", ErrSkillScanLimitExceeded, scopeLabel)
}

// normalizeWindowsFinalPath accepts only canonical DOS (`\\?\C:\...`) or UNC
// (`\\?\UNC\server\share...`) prefixes from GetFinalPathNameByHandle.
func normalizeWindowsFinalPath(raw string) (string, error) {
	if raw == "" || strings.IndexByte(raw, 0) >= 0 {
		return "", errors.New("invalid Windows final path")
	}
	if rest, ok := strings.CutPrefix(raw, `\\?\UNC\`); ok {
		server, after, hasSlash := strings.Cut(rest, `\`)
		share, _, _ := strings.Cut(after, `\`)
		if hasSlash && server != "" && server != "." && server != ".." && !strings.ContainsAny(server, `/?*:`) && share != "" && share != "." && share != ".." && !strings.ContainsAny(share, `/?*:`) && !strings.Contains(after, ":") {
			return `\\` + rest, nil
		}
	} else if rest, ok := strings.CutPrefix(raw, `\\?\`); ok && len(rest) >= 3 && hasWin32DrivePrefix(rest) && rest[2] == '\\' && !strings.Contains(rest[2:], ":") {
		return rest, nil
	}
	return "", errors.New("unsupported Windows final path prefix")
}

func foldSkillPathKey(p string) string { return strings.ToLower(norm.NFC.String(filepath.Clean(p))) }

func foldSkillNameKey(name string) string {
	return norm.NFC.String(cases.Fold().String(norm.NFC.String(name)))
}

// streamSkillDir streams dir in 256-entry batches via a non-blocking open,
// enforcing perDirLimit and MaxCodexSkillTotalScanEntries.
func streamSkillDir(dir string, perDirLimit int, totalEntries *int, scopeLabel string) (hasExactManifest bool, candidateNames []string, skippedRegular, dirEntries int, err error) {
	f, err := OpenSkillDirectoryNonBlocking(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || os.IsNotExist(err) {
			return false, nil, 0, 0, os.ErrNotExist
		}
		return false, nil, 0, 0, ErrSkillDirectoryUnreadable
	}
	defer f.Close()
	for {
		batch := min(skillDirReadBatchSize, perDirLimit+1-dirEntries, MaxCodexSkillTotalScanEntries+1-*totalEntries)
		if batch <= 0 {
			return false, nil, 0, dirEntries, skillScanLimitError(scopeLabel)
		}
		chunk, readErr := f.ReadDir(batch)
		for _, entry := range chunk {
			if dirEntries++; dirEntries > perDirLimit || *totalEntries >= MaxCodexSkillTotalScanEntries {
				return false, nil, 0, dirEntries, skillScanLimitError(scopeLabel)
			}
			*totalEntries++
			if name := entry.Name(); name == "SKILL.md" {
				hasExactManifest = true
			} else if !strings.HasPrefix(name, ".") {
				if et := entry.Type(); et.IsRegular() || (!entry.IsDir() && !isDirectoryLinkMode(et)) {
					skippedRegular++
				} else {
					candidateNames = append(candidateNames, name)
				}
			}
		}
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return false, nil, 0, dirEntries, ErrSkillDirectoryUnreadable
		}
		if errors.Is(readErr, io.EOF) || len(chunk) == 0 {
			slices.Sort(candidateNames)
			return hasExactManifest, candidateNames, skippedRegular, dirEntries, nil
		}
	}
}

func resolveTrueDiskPathUnderRoot(rootDir, targetPath string, cache *trueDiskNameCache, scopeLabel string, onSegment func(os.FileInfo, string)) (string, error) {
	rel, _ := filepath.Rel(rootDir, targetPath)
	if rel == "" || rel == "." || rel == ".." || filepath.IsAbs(rel) || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return targetPath, nil
	}
	cur := rootDir
	for _, seg := range strings.Split(rel, string(filepath.Separator)) {
		if seg == "" || seg == "." {
			continue
		}
		info, lstatErr := lstatSkillPath(filepath.Join(cur, seg))
		if lstatErr != nil {
			if isPermissionError(lstatErr) {
				return "", ErrSkillDirectoryUnreadable
			}
			cur = targetPath
			break
		}
		key := cur + "\x00" + seg
		trueSeg, ok := cache.seg[key]
		if !ok {
			idx, dirCached := cache.dirIndex[cur]
			if !dirCached {
				idx = make(map[string][]string)
				if f, openErr := OpenSkillDirectoryNonBlocking(cur); openErr == nil {
					for scanned := 0; scanned < maxCodexNestedDirScanEntries; {
						batch := min(skillDirReadBatchSize, maxCodexNestedDirScanEntries-scanned, MaxCodexSkillTotalScanEntries+1-*cache.totalEntries)
						if batch <= 0 {
							_ = f.Close()
							return "", skillScanLimitError(scopeLabel)
						}
						chunk, readErr := f.ReadDir(batch)
						for _, e := range chunk {
							scanned++
							if *cache.totalEntries >= MaxCodexSkillTotalScanEntries {
								_ = f.Close()
								return "", skillScanLimitError(scopeLabel)
							}
							*cache.totalEntries++
							if !e.Type().IsRegular() {
								fk := foldSkillPathKey(e.Name())
								idx[fk] = append(idx[fk], e.Name())
							}
						}
						if readErr != nil && !errors.Is(readErr, io.EOF) {
							_ = f.Close()
							return "", ErrSkillDirectoryUnreadable
						}
						if errors.Is(readErr, io.EOF) || len(chunk) == 0 {
							break
						}
					}
					_ = f.Close()
				}
				cache.dirIndex[cur] = idx
			}
			trueSeg = seg
			for _, n := range idx[foldSkillPathKey(seg)] {
				if ei, eErr := lstatSkillPath(filepath.Join(cur, n)); eErr == nil && os.SameFile(ei, info) {
					trueSeg = n
					break
				}
			}
			cache.seg[key] = trueSeg
		}
		cur = filepath.Join(cur, trueSeg)
		if onSegment != nil {
			onSegment(info, cur)
		}
	}
	return cur, nil
}

func classifyManifestIOErr(err error) (confinedManifestInspection, error) {
	switch {
	case errors.Is(err, os.ErrNotExist) || os.IsNotExist(err):
		return confinedManifestInspection{state: manifestMissing}, nil
	case isPermissionError(err):
		return confinedManifestInspection{}, ErrSkillDirectoryUnreadable
	default:
		return confinedManifestInspection{}, stripPathError(err)
	}
}

// inspectConfinedManifestState reads and parses a regular SKILL.md inside
// canonicalDir, discarding raw bytes immediately and failing closed on
// non-ENOENT stat/open errors.
func inspectConfinedManifestState(canonicalDir, fallbackDirName string) (confinedManifestInspection, error) {
	dirRoot, err := openSkillRoot(canonicalDir)
	if err != nil {
		return classifyManifestIOErr(err)
	}
	defer dirRoot.Close()
	info, err := dirRoot.Lstat("SKILL.md")
	if err != nil {
		return classifyManifestIOErr(err)
	}
	if isDirectoryLinkMode(info.Mode()) {
		return confinedManifestInspection{state: manifestSymlink}, nil
	}
	if !info.Mode().IsRegular() {
		return confinedManifestInspection{state: manifestInvalid}, nil
	}
	file, err := dirRoot.OpenFile("SKILL.md", antigravitySeedReadFlags, 0)
	if err != nil {
		return classifyManifestIOErr(err)
	}
	defer file.Close()
	statInfo, err := file.Stat()
	if err != nil {
		return classifyManifestIOErr(err)
	}
	if !statInfo.Mode().IsRegular() || !os.SameFile(info, statInfo) {
		return confinedManifestInspection{state: manifestInvalid}, nil
	}
	raw, err := io.ReadAll(io.LimitReader(file, 64*1024+1))
	if err != nil {
		return classifyManifestIOErr(err)
	}
	head := raw[:min(len(raw), 64*1024)]
	headSum := sha256.Sum256(head)
	headSHA := hex.EncodeToString(headSum[:])
	if statInfo.Size() > 64*1024 || len(raw) > 64*1024 {
		return confinedManifestInspection{state: manifestUnprojectedRegular, info: statInfo, size: statInfo.Size(), headSHA: headSHA, parsedName: parseSkillFrontmatterName(head)}, nil
	}
	contentSum := sha256.Sum256(raw)
	meta, nameFromDir, valid := parseCodexSkillFrontmatter(raw, fallbackDirName)
	parsedName := ""
	if !valid {
		parsedName = parseSkillFrontmatterName(raw)
	}
	return confinedManifestInspection{state: manifestRegularValid, info: statInfo, size: statInfo.Size(), headSHA: headSHA, parsedName: parsedName, contentSHA: hex.EncodeToString(contentSum[:]), meta: meta, dirNamed: nameFromDir, valid: valid}, nil
}

func discoverCodexSkillCatalogFromConfig(sharedHome, userHome, workingDir, pluginRoot string, rawConfig []byte) (codexSkillCatalog, error) {
	return discoverCodexSkillCatalogFromConfigForOS(sharedHome, userHome, workingDir, pluginRoot, rawConfig, runtime.GOOS)
}

func discoverCodexSkillCatalogFromConfigForOS(sharedHome, userHome, workingDir, pluginRoot string, rawConfig []byte, targetOS string) (codexSkillCatalog, error) {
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
		roots              []codexSkillRoot
		homeCodexSkillsDir string
		nativeVisibleRoots []string
	)
	if userHome != "" {
		userSkillsDir := filepath.Join(userHome, ".agents", "skills")
		homeCodexSkillsDir = filepath.Join(userHome, ".codex", "skills")
		roots = append(roots, codexSkillRoot{
			dir:            userSkillsDir,
			source:         "user",
			scopeLabel:     "~/.agents/skills",
			sourcePriority: codexSourcePriorityUser,
			isNativeRoot:   true,
		})
	}
	if filepath.IsAbs(pluginRoot) {
		roots = append(roots, codexSkillRoot{
			dir:            pluginRoot,
			source:         "plugin",
			scopeLabel:     "plugin skills",
			sourcePriority: codexSourcePriorityLingerPlugin,
		})
	}
	if sharedHome != "" {
		roots = append(roots, codexSkillRoot{
			dir:            filepath.Join(sharedHome, "skills"),
			source:         "codex",
			scopeLabel:     "~/.codex/skills",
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
		resolved, err := resolveDirectoryLinkPath(filepath.Join(sharedHome, "plugins", "cache"))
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
			resolvedPluginDir, resolveErr := resolveDirectoryLinkPath(pluginDir)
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
		versions, exceeded, err := readBoundedDirEntries(pluginDir, min(MaxCodexSkillScanEntries, MaxCodexSkillTotalScanEntries-scannedEntries))
		if err != nil {
			return codexSkillCatalog{}, err
		}
		if exceeded {
			return codexSkillCatalog{}, skillScanLimitError("codex plugin skills")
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
			if strings.HasPrefix(version.Name(), ".") || !version.IsDir() || isDirectoryLinkMode(version.Type()) {
				continue
			}
			candidateSkillsDir := filepath.Join(pluginDir, version.Name(), "skills")
			if canonicalPluginsCache != "" {
				resolvedSkillsDir, err := resolveDirectoryLinkPath(candidateSkillsDir)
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
				source:         parts[0],
				scopeLabel:     "codex plugin skills",
				sourcePriority: codexSourcePriorityPlugin,
			})
			break
		}
	}

	// Unify canonical directory paths by os.SameFile identity so case-insensitive
	// and NFC/NFD symlink targets map to one representative node across walks,
	// alias edges, and BFS reachability checks.
	type canonicalDirIdentity struct {
		dirInfo os.FileInfo
		repPath string
	}
	canonicalDirByFold := make(map[string][]canonicalDirIdentity)
	lookupCanonicalDirByIdentity := func(info os.FileInfo, path string) (string, bool) {
		if info == nil {
			return "", false
		}
		fold := foldSkillPathKey(path)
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
		type pendingDirLevel struct {
			info os.FileInfo
			base string
		}
		pending := []pendingDirLevel{{info: info, base: filepath.Base(path)}}
		child := path
		var baseRep string
		foundAncestor := false
		for cur := filepath.Dir(child); cur != "" && cur != child; cur = filepath.Dir(cur) {
			curInfo, statErr := statSkillPath(cur)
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
				fold := foldSkillPathKey(rep)
				canonicalDirByFold[fold] = append(canonicalDirByFold[fold], canonicalDirIdentity{
					dirInfo: pending[i].info,
					repPath: rep,
				})
			}
			return rep
		}
		fold := foldSkillPathKey(path)
		canonicalDirByFold[fold] = append(canonicalDirByFold[fold], canonicalDirIdentity{
			dirInfo: info,
			repPath: path,
		})
		return path
	}

	allowedCanonicalRoots := make([]string, 0, len(roots))
	seenAllowedRoot := make(map[string]bool, len(roots))
	for i, root := range roots {
		resolved, err := resolveDirectoryLinkPath(root.dir)
		if err != nil {
			if isPermissionError(err) {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
			continue
		}
		resolved = filepath.Clean(resolved)
		info, err := statSkillPath(resolved)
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
		roots[i].canonicalInfo, roots[i].canonicalPath = info, resolved
		if root.isNativeRoot {
			nativeVisibleRoots = append(nativeVisibleRoots, resolved)
		}
		if !seenAllowedRoot[resolved] {
			seenAllowedRoot[resolved] = true
			allowedCanonicalRoots = append(allowedCanonicalRoots, resolved)
		}
	}

	var (
		allDiscovered        []*codexDiscoveredSkill
		repoDiscovered       []*codexDiscoveredSkill
		repoByGraph          = make(map[string]*codexDiscoveredSkill)
		repoByFold           = make(map[string][]seenSkillIdentity)
		unprojectedByGraph   = make(map[string]*codexUnprojectedManifest)
		exactManifestByGraph = make(map[string]bool)
		directDirByFold      = make(map[string][]canonicalDirIdentity)
		dirAliasEdges        = make(map[string][]string)
		dirAliasEdgeSet      = make(map[string]map[string]struct{})
		unsafeSubtreeDirs    []string
		unsafeSubtreeSet     = make(map[string]struct{})
		trueDiskNameCache    = &trueDiskNameCache{seg: make(map[string]string), dirIndex: make(map[string]map[string][]string), totalEntries: &scannedEntries}
		manifestSummaryCache = make(map[string]confinedManifestInspection)
		duplicateCount       int
		skippedInvalidCount  int
		nativeVisibilityErr  error
		manifestFatalErr     error
	)

	var repoVisibleInfos []os.FileInfo
	for _, sub := range []string{".agents", ".codex"} {
		if strings.TrimSpace(workingDir) == "" {
			break
		}
		repoDir := filepath.Join(workingDir, sub, "skills")
		if _, lstatErr := lstatSkillPath(repoDir); lstatErr != nil {
			if errors.Is(lstatErr, os.ErrNotExist) || os.IsNotExist(lstatErr) {
				continue
			}
			if isPermissionError(lstatErr) {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
			return codexSkillCatalog{}, stripPathError(lstatErr)
		}
		resolvedRepo, err := resolveDirectoryLinkPath(repoDir)
		var repoInfo os.FileInfo
		if err == nil {
			repoInfo, err = statSkillPath(resolvedRepo)
		}
		if isPermissionError(err) {
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		}
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err) && nativeVisibilityErr == nil {
				nativeVisibilityErr = fmt.Errorf("%w: workspace Skill root could not be resolved", ErrCodexNativeVisibilityUnsafe)
			}
			continue
		}
		if !repoInfo.IsDir() {
			continue
		}
		canonicalRepo := canonicalDirByIdentity(repoInfo, resolvedRepo)
		repoVisibleInfos = append(repoVisibleInfos, repoInfo)
		matchedExisting := false
		for i := range roots {
			if roots[i].canonicalInfo != nil && os.SameFile(roots[i].canonicalInfo, repoInfo) {
				roots[i].isNativeRoot, roots[i].trackNativeEntryPaths = true, true
				nativeVisibleRoots = append(nativeVisibleRoots, roots[i].canonicalPath)
				matchedExisting = true
			}
		}
		if !matchedExisting {
			nativeVisibleRoots = append(nativeVisibleRoots, canonicalRepo)
			if !seenAllowedRoot[canonicalRepo] {
				seenAllowedRoot[canonicalRepo] = true
				allowedCanonicalRoots = append(allowedCanonicalRoots, canonicalRepo)
			}
			roots = append(roots, codexSkillRoot{
				dir:                   repoDir,
				source:                "repo",
				scopeLabel:            "workspace skills",
				canonicalPath:         canonicalRepo,
				canonicalInfo:         repoInfo,
				isNativeRoot:          true,
				repoOnlyNative:        true,
				trackNativeEntryPaths: true,
			})
		}
	}
	recordDirectDir := func(info os.FileInfo, directDir string) {
		if info == nil || directDir == "" {
			return
		}
		directDir = filepath.Clean(directDir)
		fold := foldSkillPathKey(directDir)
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
		fold := foldSkillPathKey(path)
		for _, prior := range directDirByFold[fold] {
			if os.SameFile(prior.dirInfo, info) {
				return prior.repPath, true
			}
		}
		return "", false
	}
	findOwningRoot := func(canonicalPath, extraRoot string) string {
		if isWithinOrEqualCanonicalRoot(extraRoot, canonicalPath) {
			return extraRoot
		}
		for _, r := range allowedCanonicalRoots {
			if isWithinOrEqualCanonicalRoot(r, canonicalPath) {
				return r
			}
		}
		return ""
	}

	// When a custom CODEX_HOME is used alongside a separate default
	// $HOME/.codex/skills directory (distinct by os.SameFile), Codex CLI still
	// discovers $HOME/.codex/skills as scope=repo whenever cwd == HOME (or
	// when WorkingDirectory is unspecified). Walk it strictly as a
	// suppress-only native root so its manifests receive exact-path disable
	// rules and SkillDigest coverage without polluting custom CODEX_HOME's
	// discovered source catalog.
	if homeCodexSkillsDir != "" {
		if _, lstatErr := lstatSkillPath(homeCodexSkillsDir); lstatErr != nil {
			if isPermissionError(lstatErr) {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
		} else if resolved, resolveErr := resolveDirectoryLinkPath(homeCodexSkillsDir); resolveErr != nil {
			if isPermissionError(resolveErr) {
				return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
			}
			if !errors.Is(resolveErr, os.ErrNotExist) && !os.IsNotExist(resolveErr) {
				_, statErr := statSkillPath(homeCodexSkillsDir)
				if isSymlinkLoopError(resolveErr) || isSymlinkLoopError(statErr) || strings.Contains(resolveErr.Error(), "too many links") {
					nativeVisibilityErr = fmt.Errorf("%w: symlink resolution loop in default Codex Skill tree", ErrCodexNativeVisibilityUnsafe)
				}
			}
		} else {
			info, statErr := statSkillPath(resolved)
			if statErr != nil {
				if isPermissionError(statErr) {
					return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
				}
			} else if info.IsDir() && (strings.TrimSpace(workingDir) == "" || slices.ContainsFunc(repoVisibleInfos, func(ri os.FileInfo) bool { return os.SameFile(ri, info) })) {
				canonicalHomeCodex := canonicalDirByIdentity(info, resolved)
				nativeVisibleRoots = append(nativeVisibleRoots, canonicalHomeCodex)
				// When cwd is unspecified and sharedHome == ~/.codex, track
				// alias native entry paths for suppression without turning
				// non-native ~/.codex/skills escapes into startup failures.
				for i := range roots {
					if roots[i].canonicalInfo != nil && os.SameFile(roots[i].canonicalInfo, info) {
						roots[i].trackNativeEntryPaths = true
					}
				}
				if !seenAllowedRoot[canonicalHomeCodex] {
					roots = append(roots, codexSkillRoot{
						dir:                   homeCodexSkillsDir,
						source:                "codex",
						scopeLabel:            "~/.codex/skills",
						sourcePriority:        codexSourcePriorityCodex,
						isNativeRoot:          true,
						suppressOnlyNative:    true,
						trackNativeEntryPaths: true,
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
		if ownerDir != "" {
			if _, exists := unsafeSubtreeSet[ownerDir]; !exists {
				unsafeSubtreeSet[ownerDir] = struct{}{}
				unsafeSubtreeDirs = append(unsafeSubtreeDirs, ownerDir)
			}
		}
	}
	appendUniquePath := func(paths []string, candidate string) []string {
		if candidate == "" || slices.Contains(paths, candidate) {
			return paths
		}
		return append(paths, candidate)
	}
	recordUnprojected := func(root codexSkillRoot, graphDir, directDir string, isDirect bool, dirInfo os.FileInfo, insp confinedManifestInspection, parsedName, nativeEntryManifest string) {
		manifestPath := filepath.Join(graphDir, "SKILL.md")
		dirName := filepath.Base(graphDir)
		if isDirect && directDir != "" {
			manifestPath = filepath.Join(directDir, "SKILL.md")
			dirName = filepath.Base(directDir)
		}
		nativeVisible := root.isNativeRoot || isReachableFromDirRoots(nativeVisibleRoots, graphDir)
		if existing := unprojectedByGraph[graphDir]; existing != nil {
			if nativeVisible {
				existing.nativeVisible = true
			}
			if isDirect && !existing.directOnDisk {
				existing.canonicalPath = manifestPath
				existing.dirName = dirName
				existing.directOnDisk = true
			}
			if nativeEntryManifest != "" {
				existing.nativeEntryPaths = appendUniquePath(existing.nativeEntryPaths, nativeEntryManifest)
			}
			return
		}
		var entryPaths []string
		if nativeEntryManifest != "" {
			entryPaths = append(entryPaths, nativeEntryManifest)
		}
		unprojectedByGraph[graphDir] = &codexUnprojectedManifest{
			canonicalPath:    manifestPath,
			graphDir:         graphDir,
			nativeEntryPaths: entryPaths,
			manifestInfo:     insp.info,
			dirInfo:          dirInfo,
			source:           root.source,
			parsedName:       parsedName,
			dirName:          dirName,
			size:             insp.size,
			headSHA:          insp.headSHA,
			nativeVisible:    nativeVisible,
			directOnDisk:     isDirect,
		}
	}
	inspectDirectoryManifest := func(root codexSkillRoot, graphDir, directDir string, isDirect bool, dirInfo os.FileInfo, nativeEntryManifest string) {
		fallbackDirName := filepath.Base(graphDir)
		if isDirect && directDir != "" {
			fallbackDirName = filepath.Base(directDir)
		}
		cacheKey := graphDir + "\x00" + fallbackDirName
		insp, cached := manifestSummaryCache[cacheKey]
		if !cached {
			var inspErr error
			if insp, inspErr = inspectConfinedManifestState(graphDir, fallbackDirName); inspErr != nil {
				if manifestFatalErr == nil {
					manifestFatalErr = inspErr
				}
				return
			}
			manifestSummaryCache[cacheKey] = insp
		}
		switch insp.state {
		case manifestMissing:
			return
		case manifestSymlink:
			skippedInvalidCount++
			_, targetErr := statSkillPath(filepath.Join(graphDir, "SKILL.md"))
			switch {
			case targetErr == nil:
				recordUnsafeDir(graphDir, root.isNativeRoot, "SKILL.md manifest is a symlink inside native Skill tree")
			case errors.Is(targetErr, os.ErrNotExist) || os.IsNotExist(targetErr):
			case isPermissionError(targetErr):
				if manifestFatalErr == nil {
					manifestFatalErr = ErrSkillDirectoryUnreadable
				}
			default:
				recordUnsafeDir(graphDir, root.isNativeRoot, "SKILL.md manifest symlink could not be resolved")
			}
			return
		case manifestInvalid:
			skippedInvalidCount++
			return
		case manifestUnprojectedRegular:
			if unprojectedByGraph[graphDir] == nil {
				skippedInvalidCount++
			}
			recordUnprojected(root, graphDir, directDir, isDirect, dirInfo, insp, insp.parsedName, nativeEntryManifest)
			return
		case manifestRegularValid:
		}

		canonicalManifest := filepath.Join(graphDir, "SKILL.md")
		if isDirect && directDir != "" {
			canonicalManifest = filepath.Join(directDir, "SKILL.md")
		}
		upgradeExisting := func(existing *codexDiscoveredSkill, countDup bool) {
			if countDup && !root.suppressOnlyNative && !root.repoOnlyNative {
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
			if (root.isNativeRoot || root.trackNativeEntryPaths) && nativeEntryManifest != "" {
				existing.nativeDiscoverable = true
				existing.nativeEntryPaths = appendUniquePath(existing.nativeEntryPaths, nativeEntryManifest)
			}
		}
		if existing := seenCanonical[filepath.Join(graphDir, "SKILL.md")]; existing != nil {
			upgradeExisting(existing, true)
			return
		}
		foldKey := foldSkillPathKey(filepath.Join(graphDir, "SKILL.md"))
		for _, prior := range seenByFold[foldKey] {
			if os.SameFile(prior.manifestInfo, insp.info) && os.SameFile(prior.dirInfo, dirInfo) {
				upgradeExisting(prior.entryPtr, true)
				return
			}
		}

		if root.suppressOnlyNative {
			if parsed := insp.parsedName; insp.valid {
				recordUnprojected(root, graphDir, directDir, isDirect, dirInfo, insp, insp.meta.Name, nativeEntryManifest)
			} else {
				recordUnprojected(root, graphDir, directDir, isDirect, dirInfo, insp, parsed, nativeEntryManifest)
			}
			return
		}

		if !insp.valid {
			if unprojectedByGraph[graphDir] == nil {
				skippedInvalidCount++
			}
			recordUnprojected(root, graphDir, directDir, isDirect, dirInfo, insp, insp.parsedName, nativeEntryManifest)
			return
		}
		if root.repoOnlyNative {
			if existingRepo := repoByGraph[graphDir]; existingRepo != nil {
				upgradeExisting(existingRepo, false)
				return
			}
			for _, prior := range repoByFold[foldKey] {
				if os.SameFile(prior.manifestInfo, insp.info) && os.SameFile(prior.dirInfo, dirInfo) {
					upgradeExisting(prior.entryPtr, false)
					return
				}
			}
			var entryPaths []string
			if nativeEntryManifest != "" {
				entryPaths = append(entryPaths, nativeEntryManifest)
			}
			rec := &codexDiscoveredSkill{
				skill:              CodexSkill{Name: insp.meta.Name, Description: insp.meta.Description, Path: canonicalManifest, Source: root.source, contentSHA: insp.contentSHA},
				nativeDiscoverable: true, directOnDisk: isDirect, nameFromDir: insp.dirNamed,
				nativeEntryPaths: entryPaths, manifestInfo: insp.info, dirInfo: dirInfo,
			}
			repoByGraph[graphDir] = rec
			repoByFold[foldKey] = append(repoByFold[foldKey], seenSkillIdentity{manifestInfo: insp.info, dirInfo: dirInfo, entryPtr: rec})
			repoDiscovered = append(repoDiscovered, rec)
			return
		}
		nativeDiscoverable := root.isNativeRoot || isReachableFromDirRoots(nativeVisibleRoots, graphDir)
		var nativeEntryPaths []string
		if nativeEntryManifest != "" {
			nativeEntryPaths = append(nativeEntryPaths, nativeEntryManifest)
		}
		rec := &codexDiscoveredSkill{
			skill: CodexSkill{
				Name:        insp.meta.Name,
				Description: insp.meta.Description,
				Path:        canonicalManifest,
				Source:      root.source,
				contentSHA:  insp.contentSHA,
			},
			sourcePriority:     root.sourcePriority,
			nativeDiscoverable: nativeDiscoverable,
			directOnDisk:       isDirect,
			nameFromDir:        insp.dirNamed,
			nativeEntryPaths:   nativeEntryPaths,
			manifestInfo:       insp.info,
			dirInfo:            dirInfo,
		}
		seenCanonical[filepath.Join(graphDir, "SKILL.md")] = rec
		seenByFold[foldKey] = append(seenByFold[foldKey], seenSkillIdentity{
			manifestInfo: insp.info,
			dirInfo:      dirInfo,
			entryPtr:     rec,
		})
		allDiscovered = append(allDiscovered, rec)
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
	scannedDirs := 0
	findGlobalWalkedDir := func(dirFold string, info os.FileInfo) *seenWalkDirIdentity {
		for i, entries := 0, globalWalkedDirs[dirFold]; i < len(entries); i++ {
			if os.SameFile(entries[i].dirInfo, info) {
				return &entries[i]
			}
		}
		return nil
	}
	enterGlobalWalkedDir := func(dirFold string, info os.FileInfo, depth int, direct bool, root codexSkillRoot) (bool, error) {
		apply := func(e *seenWalkDirIdentity) bool {
			normal, trackEntry := !root.suppressOnlyNative && !root.repoOnlyNative, root.isNativeRoot || root.trackNativeEntryPaths
			updated := false
			for _, pair := range []struct {
				active bool
				slot   *int
			}{
				{true, &e.minDepth}, {root.isNativeRoot, &e.minNativeDepth}, {trackEntry, &e.minEntryDepth},
				{normal, &e.minNormalDepth}, {root.repoOnlyNative, &e.minRepoDepth}, {direct, &e.minDirectDepth},
			} {
				if pair.active && depth < *pair.slot {
					*pair.slot, updated = depth, true
				}
			}
			return updated
		}
		if prior := findGlobalWalkedDir(dirFold, info); prior != nil {
			return apply(prior), nil
		}
		if scannedDirs++; scannedDirs > maxCodexSkillScanDirs {
			return false, skillScanLimitError(root.scopeLabel)
		}
		entry := seenWalkDirIdentity{
			dirInfo: info, minDepth: codexUnwalkedDepth, minNativeDepth: codexUnwalkedDepth, minEntryDepth: codexUnwalkedDepth,
			minNormalDepth: codexUnwalkedDepth, minRepoDepth: codexUnwalkedDepth, minDirectDepth: codexUnwalkedDepth,
		}
		apply(&entry)
		globalWalkedDirs[dirFold] = append(globalWalkedDirs[dirFold], entry)
		return true, nil
	}

	// Hidden directories are skipped, .system included.
	var walkDir func(root codexSkillRoot, rootCanonicalDir, currentDir, currentCanonicalDir, currentDirectDir string, directFromRoot bool, currentDirInfo os.FileInfo, currentNativeManifest string, depth int, activeAncestors map[string][]seenWalkDirIdentity) error
	walkDir = func(root codexSkillRoot, rootCanonicalDir, currentDir, currentCanonicalDir, currentDirectDir string, directFromRoot bool, currentDirInfo os.FileInfo, currentNativeManifest string, depth int, activeAncestors map[string][]seenWalkDirIdentity) error {
		perDirLimit := maxCodexNestedDirScanEntries
		if depth == 0 {
			perDirLimit = MaxCodexSkillScanEntries
		}
		var hasExactManifest bool
		var candidateNames []string
		if priorDir := findGlobalWalkedDir(foldSkillPathKey(currentCanonicalDir), currentDirInfo); priorDir != nil && priorDir.scannedFull {
			if priorDir.entryCount > perDirLimit {
				return skillScanLimitError(root.scopeLabel)
			}
			hasExactManifest, candidateNames = priorDir.hasExact, priorDir.candidateNames
		} else {
			var skippedReg, entryCount int
			var err error
			if hasExactManifest, candidateNames, skippedReg, entryCount, err = streamSkillDir(currentDir, perDirLimit, &scannedEntries, root.scopeLabel); err != nil {
				if errors.Is(err, os.ErrNotExist) {
					return nil
				}
				return err
			}
			if depth == 0 {
				skippedInvalidCount += skippedReg
			}
			if priorDir != nil {
				priorDir.scannedFull, priorDir.hasExact, priorDir.entryCount, priorDir.candidateNames = true, hasExactManifest, entryCount, candidateNames
			}
		}
		if directFromRoot && currentDirectDir != "" {
			recordDirectDir(currentDirInfo, currentDirectDir)
		}
		exactManifestByGraph[currentCanonicalDir] = hasExactManifest
		if hasExactManifest {
			inspectDirectoryManifest(root, currentCanonicalDir, currentDirectDir, directFromRoot, currentDirInfo, currentNativeManifest)
			if manifestFatalErr != nil {
				return manifestFatalErr
			}
		}
		if depth >= maxCodexSkillWalkDepth {
			return nil
		}
		for _, entryName := range candidateNames {
			if isUnsafeSkillEntryNameForOS(targetOS, entryName) {
				skippedInvalidCount++
				recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "unsafe Windows directory entry name inside Skill tree")
				continue
			}
			entryPath := filepath.Join(currentDir, entryName)
			entryInfo, err := lstatSkillPath(entryPath)
			if isPermissionError(err) {
				return ErrSkillDirectoryUnreadable
			}
			isLinkEntry := err == nil && isDirectoryLinkMode(entryInfo.Mode())
			if err != nil || entryInfo.Mode().IsRegular() || (!entryInfo.IsDir() && !isLinkEntry) {
				if depth == 0 {
					skippedInvalidCount++
				}
				continue
			}
			rawCanonicalDir, dirInfo := filepath.Join(currentCanonicalDir, entryName), entryInfo
			if isLinkEntry {
				rawCanonicalDir, err = resolveDirectoryLinkPath(entryPath)
				if err == nil {
					dirInfo, err = statSkillPath(rawCanonicalDir)
				}
				if isPermissionError(err) {
					return ErrSkillDirectoryUnreadable
				}
				if err != nil || !dirInfo.IsDir() {
					skippedInvalidCount++
					if err != nil && !errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err) {
						recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "symlink or junction could not be resolved inside Skill tree")
					}
					continue
				}
			}
			canonicalDir := canonicalDirByIdentity(dirInfo, rawCanonicalDir)
			extraRoot := ""
			if root.suppressOnlyNative {
				extraRoot = rootCanonicalDir
			}
			owningRoot := findOwningRoot(canonicalDir, extraRoot)
			if owningRoot == "" {
				skippedInvalidCount++
				recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "symlink resolves outside allowed Skill roots")
				continue
			}
			if isLinkEntry {
				var resolveTrueErr error
				canonicalDir, resolveTrueErr = resolveTrueDiskPathUnderRoot(owningRoot, canonicalDir, trueDiskNameCache, root.scopeLabel, func(info os.FileInfo, rep string) {
					for i, entries := 0, canonicalDirByFold[foldSkillPathKey(rep)]; i < len(entries); i++ {
						if os.SameFile(entries[i].dirInfo, info) {
							entries[i].repPath = rep
							break
						}
					}
				})
				if resolveTrueErr != nil {
					return resolveTrueErr
				}
				if dirAliasEdgeSet[currentCanonicalDir] == nil {
					dirAliasEdgeSet[currentCanonicalDir] = make(map[string]struct{})
				}
				if _, dup := dirAliasEdgeSet[currentCanonicalDir][canonicalDir]; !dup {
					dirAliasEdgeSet[currentCanonicalDir][canonicalDir] = struct{}{}
					dirAliasEdges[currentCanonicalDir] = append(dirAliasEdges[currentCanonicalDir], canonicalDir)
				}
			}
			dirFold := foldSkillPathKey(canonicalDir)
			if hasVisitedDir(activeAncestors, dirFold, dirInfo) {
				skippedInvalidCount++
				recordUnsafeDir(currentCanonicalDir, root.isNativeRoot, "symlink cycle back to ancestor directory")
				continue
			}
			if !root.isNativeRoot && seenAllowedRoot[canonicalDir] {
				skippedInvalidCount++
				continue
			}

			var nativeEntryManifest string
			if (root.isNativeRoot || root.trackNativeEntryPaths) && rootCanonicalDir != "" {
				if relEntry, relErr := filepath.Rel(root.dir, entryPath); relErr == nil && relEntry != "." && relEntry != ".." && !strings.HasPrefix(relEntry, ".."+string(filepath.Separator)) {
					nativeEntryManifest = filepath.Join(rootCanonicalDir, relEntry, "SKILL.md")
				}
			}

			childDirectFromRoot := directFromRoot && !isLinkEntry
			childDirectDir := ""
			if childDirectFromRoot && currentDirectDir != "" {
				childDirectDir = filepath.Join(currentDirectDir, entryName)
				recordDirectDir(dirInfo, childDirectDir)
			}

			childDepth := depth + 1
			shouldWalk, visitErr := enterGlobalWalkedDir(dirFold, dirInfo, childDepth, childDirectFromRoot, root)
			if visitErr != nil {
				return visitErr
			}
			if !shouldWalk {
				if exactManifestByGraph[canonicalDir] {
					inspectDirectoryManifest(root, canonicalDir, childDirectDir, childDirectFromRoot, dirInfo, nativeEntryManifest)
					if manifestFatalErr != nil {
						return manifestFatalErr
					}
				}
				continue
			}

			activeAncestors[dirFold] = append(activeAncestors[dirFold], seenWalkDirIdentity{dirInfo: dirInfo})
			walkErr := walkDir(root, rootCanonicalDir, entryPath, canonicalDir, childDirectDir, childDirectFromRoot, dirInfo, nativeEntryManifest, childDepth, activeAncestors)
			activeAncestors[dirFold] = activeAncestors[dirFold][:len(activeAncestors[dirFold])-1]
			if walkErr != nil {
				return walkErr
			}
		}
		return nil
	}

	for _, root := range roots {
		rootInfo, statErr := statSkillPath(root.dir)
		if errors.Is(statErr, os.ErrNotExist) || os.IsNotExist(statErr) {
			continue
		}
		if statErr != nil {
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		}
		if !rootInfo.IsDir() {
			continue
		}
		resolvedRoot, resolveErr := resolveDirectoryLinkPath(root.dir)
		if resolveErr != nil {
			return codexSkillCatalog{}, ErrSkillDirectoryUnreadable
		}
		cleanRoot := canonicalDirByIdentity(rootInfo, filepath.Clean(resolvedRoot))
		rootFold := foldSkillPathKey(cleanRoot)
		if shouldWalk, visitErr := enterGlobalWalkedDir(rootFold, rootInfo, 0, true, root); visitErr != nil {
			return codexSkillCatalog{}, visitErr
		} else if !shouldWalk {
			continue
		}
		activeAncestors := map[string][]seenWalkDirIdentity{rootFold: {{dirInfo: rootInfo}}}
		var rootNativeManifest string
		if (root.isNativeRoot || root.trackNativeEntryPaths) && cleanRoot != "" {
			rootNativeManifest = filepath.Join(cleanRoot, "SKILL.md")
		}
		if err := walkDir(root, cleanRoot, root.dir, cleanRoot, cleanRoot, true, rootInfo, rootNativeManifest, 0, activeAncestors); err != nil {
			return codexSkillCatalog{}, err
		}
	}

	// Build O(1) lookup tables by folded path for rule canonicalization.
	unprojectedByFold := make(map[string][]*codexUnprojectedManifest, len(unprojectedByGraph))
	for _, unproj := range unprojectedByGraph {
		unprojectedByFold[foldSkillPathKey(unproj.canonicalPath)] = append(unprojectedByFold[foldSkillPathKey(unproj.canonicalPath)], unproj)
	}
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
			} else if canon := canonicalDirByIdentity(rule.fileInfo, rule.canonicalPath); findOwningRoot(canon, "") != "" {
				resolvedRule, err := resolveTrueDiskPathUnderRoot(findOwningRoot(canon, ""), canon, trueDiskNameCache, "config rules", nil)
				if err != nil {
					return codexSkillCatalog{}, err
				}
				rule.canonicalPath = resolvedRule
			}
			continue
		}
		matched := false
		for _, key := range []string{rule.canonicalPath, rule.configuredPath} {
			if key == "" || matched {
				continue
			}
			fk := foldSkillPathKey(key)
			for _, prior := range seenByFold[fk] {
				if rec := prior.entryPtr; rec.manifestInfo != nil && rec.dirInfo != nil && os.SameFile(rule.fileInfo, rec.manifestInfo) && (rule.parentDirInfo == nil || os.SameFile(rule.parentDirInfo, rec.dirInfo)) {
					rule.canonicalPath, matched = rec.skill.Path, true
					break
				}
			}
			for _, prior := range repoByFold[fk] {
				if rec := prior.entryPtr; !matched && rec.manifestInfo != nil && rec.dirInfo != nil && os.SameFile(rule.fileInfo, rec.manifestInfo) && (rule.parentDirInfo == nil || os.SameFile(rule.parentDirInfo, rec.dirInfo)) {
					rule.canonicalPath, matched = rec.skill.Path, true
					break
				}
			}
			for _, unproj := range unprojectedByFold[fk] {
				if !matched && unproj.manifestInfo != nil && unproj.dirInfo != nil && os.SameFile(rule.fileInfo, unproj.manifestInfo) && (rule.parentDirInfo == nil || os.SameFile(rule.parentDirInfo, unproj.dirInfo)) {
					rule.canonicalPath, matched = unproj.canonicalPath, true
					break
				}
			}
		}
		if matched || rule.parentDirInfo == nil || rule.canonicalPath == "" {
			continue
		}
		parentDir := filepath.Dir(rule.canonicalPath)
		if directDir, ok := lookupDirectDirByIdentity(rule.parentDirInfo, parentDir); ok {
			rule.canonicalPath = filepath.Join(directDir, filepath.Base(rule.canonicalPath))
		} else if canon := canonicalDirByIdentity(rule.parentDirInfo, parentDir); findOwningRoot(canon, "") != "" {
			resolvedParent, err := resolveTrueDiskPathUnderRoot(findOwningRoot(canon, ""), canon, trueDiskNameCache, "config rules", nil)
			if err != nil {
				return codexSkillCatalog{}, err
			}
			rule.canonicalPath = filepath.Join(resolvedParent, filepath.Base(rule.canonicalPath))
		}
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
		projectedDirs = append(projectedDirs, canonicalDirByIdentity(orderedEnabled[i].dirInfo, filepath.Dir(orderedEnabled[i].skill.Path)))
	}
	// Audit projected Skills discovered at depth >= 2 (rel depth 1..5 -> projected 2..6).
	depthShiftRoot := codexSkillRoot{source: "projected", scopeLabel: "projected skills", isNativeRoot: true, suppressOnlyNative: true}
	for i := range selectedCount {
		recDir, recFold := projectedDirs[i], foldSkillPathKey(projectedDirs[i])
		if prior := findGlobalWalkedDir(recFold, orderedEnabled[i].dirInfo); prior != nil && prior.minDepth >= 2 {
			prior.minDepth, prior.minNativeDepth = 1, min(prior.minNativeDepth, 1)
			if err := walkDir(depthShiftRoot, "", recDir, recDir, recDir, true, orderedEnabled[i].dirInfo, "", 1, map[string][]seenWalkDirIdentity{recFold: {{dirInfo: orderedEnabled[i].dirInfo}}}); err != nil {
				return codexSkillCatalog{}, err
			}
		}
	}
	reachableProjectedRoots := computeReachableDirRoots(projectedDirs, dirAliasEdges)
	if nativeVisibilityErr == nil && hasReachableAliasCycle(projectedDirs, dirAliasEdges) {
		nativeVisibilityErr = fmt.Errorf("%w: projected Skill subtree contains symlink directory cycle", ErrCodexNativeVisibilityUnsafe)
	}
	if nativeVisibilityErr == nil && len(unsafeSubtreeDirs) > 0 {
		for _, unsafeDir := range unsafeSubtreeDirs {
			if isReachableFromDirRoots(reachableProjectedRoots, unsafeDir) {
				nativeVisibilityErr = fmt.Errorf("%w: projected Skill subtree contains unsafe symlink or exceeds walk depth", ErrCodexNativeVisibilityUnsafe)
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

	var (
		repoSkills       []CodexSkill
		disabledRepoRecs []*codexDiscoveredSkill
	)
	for _, rec := range repoDiscovered {
		enabled, _ := resolveCodexSkillEnabled(rules, rec.skill.Path, filepath.Dir(rec.skill.Path), rec.manifestInfo, rec.dirInfo, rec.skill.Name, rec.skill.Source)
		rec.skill.Enabled = enabled
		repoSkills = append(repoSkills, rec.skill)
		if !enabled {
			disabledRepoRecs = append(disabledRepoRecs, rec)
		}
	}
	slices.SortFunc(repoSkills, func(a, b CodexSkill) int { return strings.Compare(a.Path, b.Path) })

	// Collect all canonical and native entry paths that must be suppressed in
	// projected config.toml (disabled, omitted, losing duplicates, disabled
	// workspace skills, and native-visible unprojected manifests).
	suppressedPathSet := make(map[string]bool)
	var suppressedPaths []string
	addSuppressed := func(p string) {
		if p == "" || suppressedPathSet[p] {
			return
		}
		suppressedPathSet[p] = true
		suppressedPaths = append(suppressedPaths, p)
	}
	for _, list := range [][]*codexDiscoveredSkill{disabledEntries, omittedRecs, suppressedDuplicateRecs, disabledRepoRecs} {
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
		RepoSkills:            repoSkills,
		UnprojectedSuppressed: unprojectedSuppressed,
		SuppressedPaths:       suppressedPaths,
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
	if root == "" || target == "" {
		return false
	}
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel != ".." && !filepath.IsAbs(rel) && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func isPermissionError(err error) bool {
	return err != nil && (errors.Is(err, os.ErrPermission) || os.IsPermission(err))
}

// stripPathError removes host paths from *os.LinkError / *os.PathError across
// nested Unwrap and errors.Join chains while preserving errors.Is.
func stripPathError(err error) error {
	if err == nil {
		return nil
	}
	var multi interface{ Unwrap() []error }
	if errors.As(err, &multi) {
		var sanitized []error
		for _, part := range multi.Unwrap() {
			sanitized = append(sanitized, stripPathError(part))
		}
		return errors.Join(sanitized...)
	}
	var linkErr *os.LinkError
	if errors.As(err, &linkErr) {
		return fmt.Errorf("%s: %w", linkErr.Op, stripPathError(linkErr.Err))
	}
	var pathErr *os.PathError
	if errors.As(err, &pathErr) {
		return fmt.Errorf("%s: %w", pathErr.Op, stripPathError(pathErr.Err))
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
	if len(aliasEdges) == 0 {
		return queue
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
			if resolved, err := resolveDirectoryLinkPath(configured); err == nil {
				canonical = filepath.Clean(resolved)
				statTarget = canonical
			}
			if info, statErr := statSkillPath(statTarget); statErr == nil {
				fileInfo = info
				if !info.IsDir() {
					if parentInfo, parentErr := statSkillPath(filepath.Dir(statTarget)); parentErr == nil && parentInfo.IsDir() {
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
// fixed-size batches using a non-blocking directory open and returns them
// sorted by name. The bool result reports whether dir exceeded maxEntries.
func readBoundedDirEntries(dir string, maxEntries int) ([]os.DirEntry, bool, error) {
	f, err := OpenSkillDirectoryNonBlocking(dir)
	if errors.Is(err, os.ErrNotExist) || os.IsNotExist(err) {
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
	if value == "" || value == "." || value == ".." {
		return false
	}
	if strings.ContainsAny(value, `/\:`) || strings.IndexFunc(value, unicode.IsControl) >= 0 {
		return false
	}
	return !hasWin32TrailingSpaceOrDotSegment(value) && !isWindowsReservedDeviceName(value)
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
func buildCodexSkillRules(catalog codexSkillCatalog, target string, linkNameByCanonical map[string]string) ([]projectedSkillRuleEntry, int) {
	var out []projectedSkillRuleEntry
	hasNameDisable := false
	generatedCount := 0

	// Part 1: Preserve user rules in their exact authored order while
	// deduplicating redundant consecutive/trailing identical path disables once
	// alias paths have been unified to on-disk spelling. User-authored rules are
	// bounded by maxCodexConfigBytes and are not counted against the daemon's
	// generated suppression cap.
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
						generatedCount++
					}
					projectedManifest := filepath.Join(target, "skills", linkName, "SKILL.md")
					if projectedManifest != rulePath && projectedManifest != rec.skill.Path {
						out = append(out, projectedSkillRuleEntry{
							Path:    projectedManifest,
							Enabled: true,
						})
						generatedCount++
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
		generatedCount++
	}
	return out, generatedCount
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
func syncCodexSkills(skillsRoot *os.Root, target, sharedHome, userHome, workingDir, pluginRoot string, rawConfig []byte, logger *slog.Logger) (result codexSkillSyncResult, retErr error) {
	defer func() {
		if retErr != nil {
			if cleanErr := cleanupProjectedCodexSkills(skillsRoot, logger); cleanErr != nil {
				retErr = errors.Join(retErr, fmt.Errorf("cleanup stale Codex Skill projections: %w", cleanErr))
			}
		}
	}()

	catalog, err := discoverCodexSkillCatalogFromConfig(sharedHome, userHome, workingDir, pluginRoot, rawConfig)
	if err != nil {
		return codexSkillSyncResult{}, err
	}
	if catalog.NativeVisibilityErr != nil {
		return codexSkillSyncResult{}, catalog.NativeVisibilityErr
	}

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

	// Validate daemon-generated suppression rule count before modifying any
	// links in skillsRoot so an over-limit catalog fails closed cleanly.
	ruleEntries, generatedRuleCount := buildCodexSkillRules(catalog, target, linkNameByCanonical)
	if generatedRuleCount > maxCodexSkillConfigRules {
		return codexSkillSyncResult{}, skillScanLimitError("config rules")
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
		SkillDigest:    codexSkillDigest(catalog.ProjectedEnabled, expected, catalog.UnprojectedSuppressed, catalog.RepoSkills, rulesDigest),
		DisableConfigs: disableConfigs,
		CreatedLinks:   createdLinks,
	}, nil
}

// codexSkillDigest identifies a Skill projection in a stable order.
func codexSkillDigest(skills []CodexSkill, links map[string]string, unprojected []codexUnprojectedManifest, repoSkills []CodexSkill, disabled string) string {
	var records []string
	for name, source := range links {
		records = append(records, "link\x00"+name+"\x00"+source)
	}
	for _, skill := range skills {
		if skill.Enabled {
			records = append(records, "skill\x00"+skill.Path+"\x00"+skill.contentSHA)
		}
	}
	for _, skill := range repoSkills {
		records = append(records, fmt.Sprintf("repo\x00%t\x00%s\x00%s", skill.Enabled, skill.Path, skill.contentSHA))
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
