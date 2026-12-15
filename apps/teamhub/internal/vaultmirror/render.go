package vaultmirror

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"gopkg.in/yaml.v3"
)

var (
	macOSBundleExtensions = map[string]bool{
		".action": true, ".app": true, ".appex": true, ".bundle": true,
		".component": true, ".framework": true, ".kext": true, ".mdimporter": true,
		".mpkg": true, ".pkg": true, ".plugin": true, ".prefpane": true,
		".qlgenerator": true, ".saver": true, ".scptd": true, ".service": true,
		".slidesaver": true, ".systemextension": true, ".workflow": true, ".xpc": true,
	}
	ruleLinePattern = regexp.MustCompile(`^\s*-\s*\[([ xX])\]\s+(.+?)\s*(?:<!--\s*rule:([^>]+?)\s*-->)?\s*$`)
	alnumOnly       = regexp.MustCompile(`[^a-zA-Z0-9]+`)
	headingPattern  = regexp.MustCompile(`^#{1,6}\s+(.+?)\s*#*$`)
	neverHeadingPat = regexp.MustCompile(`(?i)^(?:never(?:\s+do)?|hard\s+redlines?|boundaries)$`)
	bulletPrefixPat = regexp.MustCompile(`^(?:[-*+]\s*(?:\[[ xX]\]\s*)?|\d+[.)]\s+)`)
)

// AgentMirrorInput supplies the authoritative identity fields for one Agent.
type AgentMirrorInput struct {
	ActorID               string
	AgentManagementID     string
	DisplayName           string
	Description           string
	Instructions          string
	AgentType             string
	Status                string
	HelperPurpose         string
	HelperRule            string
	AvatarKey             string
	ConfigurationRevision int64
	InheritSharedMCPs     bool
	UpdatedAt             time.Time
}

// AgentSoulFrontmatter is the YAML header of agents/<dir>/SOUL.md.
type AgentSoulFrontmatter struct {
	ActorID               string   `yaml:"actor_id"`
	Name                  string   `yaml:"name"`
	Description           string   `yaml:"description"`
	AgentType             string   `yaml:"agent_type"`
	Status                string   `yaml:"status"`
	HelperPurpose         string   `yaml:"helper_purpose,omitempty"`
	HelperRule            string   `yaml:"helper_rule"`
	NeverRules            []string `yaml:"never_rules,omitempty"`
	AvatarKey             string   `yaml:"avatar_key,omitempty"`
	ConfigurationRevision int64    `yaml:"configuration_revision"`
	Editable              bool     `yaml:"editable"`
	ReadOnlyReason        string   `yaml:"readonly_reason,omitempty"`
	UpdatedAt             string   `yaml:"updated_at,omitempty"`
}

// ParsedAgentSoul holds editable fields parsed from an externally edited SOUL.md.
type ParsedAgentSoul struct {
	HasName          bool
	Name             string
	HasDescription   bool
	Description      string
	HasHelperPurpose bool
	HelperPurpose    string
	HasHelperRule    bool
	HelperRule       string
	Instructions     string
}

// AgentMemoryFrontmatter is the YAML header of agents/<dir>/MEMORY.md.
type AgentMemoryFrontmatter struct {
	ActorID   string `yaml:"actor_id"`
	Revision  int    `yaml:"revision"`
	Summary   string `yaml:"summary"`
	Editable  bool   `yaml:"editable"`
	UpdatedAt string `yaml:"updated_at,omitempty"`
}

// ParsedAgentMemory holds editable fields parsed from an externally edited MEMORY.md.
type ParsedAgentMemory struct {
	HasSummary bool
	Summary    string
	Memory     string
}

// UserProfileFrontmatter is the YAML header of profile/USER_PROFILE.md.
type UserProfileFrontmatter struct {
	OwnerActorID string `yaml:"owner_actor_id"`
	RevisionID   string `yaml:"revision_id,omitempty"`
	Editable     bool   `yaml:"editable"`
	UpdatedAt    string `yaml:"updated_at,omitempty"`
}

// StyleProfileFrontmatter is the YAML header of profile/style-profile.md.
type StyleProfileFrontmatter struct {
	OwnerActorID   string `yaml:"owner_actor_id"`
	ProfileKind    string `yaml:"profile_kind"`
	ProcessingMode string `yaml:"processing_mode"`
	Editable       bool   `yaml:"editable"`
	UpdatedAt      string `yaml:"updated_at,omitempty"`
}

// RulesFrontmatter is the YAML header of profile/RULES.md.
type RulesFrontmatter struct {
	OwnerActorID     string `yaml:"owner_actor_id"`
	GuidelineVersion int    `yaml:"guideline_version"`
	Editable         bool   `yaml:"editable"`
	Format           string `yaml:"rules_format"`
}

// RoutineMirrorItem is one sanitized Routine entry in routines.yaml and recovery blobs.
type RoutineMirrorItem struct {
	ID              string   `yaml:"id" json:"id"`
	RoomID          string   `yaml:"room_id" json:"room_id"`
	Name            string   `yaml:"name" json:"name"`
	CadenceKind     string   `yaml:"cadence_kind" json:"cadence_kind"`
	Timezone        string   `yaml:"timezone" json:"timezone"`
	CronExpression  string   `yaml:"cron_expression,omitempty" json:"cron_expression,omitempty"`
	Hour            *int32   `yaml:"hour,omitempty" json:"hour,omitempty"`
	Minute          *int32   `yaml:"minute,omitempty" json:"minute,omitempty"`
	Weekdays        []string `yaml:"weekdays,omitempty" json:"weekdays,omitempty"`
	IntervalMinutes *int32   `yaml:"interval_minutes,omitempty" json:"interval_minutes,omitempty"`
	Instruction     string   `yaml:"instruction" json:"instruction"`
	ModelOverride   string   `yaml:"model_override,omitempty" json:"model_override,omitempty"`
	Enabled         bool     `yaml:"enabled" json:"enabled"`
	HasPrecheck     bool     `yaml:"has_precheck,omitempty" json:"has_precheck,omitempty"`
}

// LookAroundMirrorDoc is the declarative look_around.yaml payload (excluding
// volatile runtime timestamps/fingerprints so the mirror stays calm).
type LookAroundMirrorDoc struct {
	Enabled                  bool     `yaml:"enabled" json:"enabled"`
	CadencePreset            string   `yaml:"cadence_preset" json:"cadence_preset"`
	IntervalHours            int      `yaml:"interval_hours" json:"interval_hours"`
	WeekdaysOnly             bool     `yaml:"weekdays_only" json:"weekdays_only"`
	ActiveHoursStart         int      `yaml:"active_hours_start" json:"active_hours_start"`
	ActiveHoursEnd           int      `yaml:"active_hours_end" json:"active_hours_end"`
	Timezone                 string   `yaml:"timezone" json:"timezone"`
	MaxDurationSec           int      `yaml:"max_duration_sec" json:"max_duration_sec"`
	MaxActiveSuggestions     int      `yaml:"max_active_suggestions" json:"max_active_suggestions"`
	FeaturedSuggestionsLimit int      `yaml:"featured_suggestions_limit" json:"featured_suggestions_limit"`
	ScopeRepos               []string `yaml:"scope_repos,omitempty" json:"scope_repos,omitempty"`
	ScopeChannels            []string `yaml:"scope_channels,omitempty" json:"scope_channels,omitempty"`
}

// MCPMirrorServer is one strictly redacted MCP server declaration (zero secrets).
type MCPMirrorServer struct {
	ID               string   `yaml:"id" json:"id"`
	Scope            string   `yaml:"scope" json:"scope"`
	Name             string   `yaml:"name" json:"name"`
	Transport        string   `yaml:"transport" json:"transport"`
	URL              string   `yaml:"url,omitempty" json:"url,omitempty"`
	Command          string   `yaml:"command,omitempty" json:"command,omitempty"`
	Args             []string `yaml:"args,omitempty" json:"args,omitempty"`
	Enabled          bool     `yaml:"enabled" json:"enabled"`
	AuthConfigured   bool     `yaml:"auth_configured" json:"auth_configured"`
	AllowedTools     []string `yaml:"allowed_tools,omitempty" json:"allowed_tools,omitempty"`
	SecretHeaderKeys []string `yaml:"secret_header_keys,omitempty" json:"secret_header_keys,omitempty"`
	SecretEnvKeys    []string `yaml:"secret_env_keys,omitempty" json:"secret_env_keys,omitempty"`
}

// MCPsMirrorDoc is the agents/<dir>/mcps.yaml document.
type MCPsMirrorDoc struct {
	InheritSharedMCPs bool              `yaml:"inherit_shared_mcps" json:"inherit_shared_mcps"`
	Servers           []MCPMirrorServer `yaml:"servers" json:"servers"`
	SharedServers     []MCPMirrorServer `yaml:"shared_servers,omitempty" json:"shared_servers,omitempty"`
}

// ConnectorsMirrorDoc is the strictly redacted agents/<dir>/connectors.yaml document.
type ConnectorsMirrorDoc struct {
	ConnectedApps []string `yaml:"connected_apps" json:"connected_apps"`
	Webhooks      []string `yaml:"webhooks" json:"webhooks"`
	Note          string   `yaml:"note" json:"note"`
}

// RulesSnapshotPayload preserves exact proactive.Rule metadata (including
// herdr_core conditions and deleted_rules) for lossless rollback.
type RulesSnapshotPayload struct {
	Version      int                     `json:"version"`
	Rules        []proactive.Rule        `json:"rules"`
	DeletedRules []proactive.DeletedRule `json:"deleted_rules"`
}

// SkillBindingSnapshotItem records one sealed bound Skill for recovery.
type SkillBindingSnapshotItem struct {
	SkillID         string `json:"skill_id"`
	SkillName       string `json:"skill_name"`
	ManifestVersion string `json:"manifest_version"`
	Enabled         bool   `json:"enabled"`
}

// SafeAgentDirName builds a human-readable, collision-free, path-safe directory
// name under agents/ (e.g. "writer--a1b2c3" or "release-writer--a1b2c3").
func SafeAgentDirName(displayName, actorID string) string {
	var b strings.Builder
	lastDash := false
	runeCount := 0
	for _, r := range strings.TrimSpace(displayName) {
		if runeCount >= 40 {
			break
		}
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
			lastDash = false
			runeCount++
		} else if r == '-' || r == '_' || unicode.IsSpace(r) {
			if b.Len() > 0 && !lastDash {
				b.WriteByte('-')
				lastDash = true
				runeCount++
			}
		}
	}
	slug := strings.Trim(b.String(), "-_.")
	if slug == "" || slug == "." || slug == ".." {
		slug = "agent"
	}
	ext := strings.ToLower(path.Ext(slug))
	if macOSBundleExtensions[ext] {
		slug = strings.TrimSuffix(slug, path.Ext(slug))
		if slug == "" {
			slug = "agent"
		}
	}

	cleanID := strings.ToLower(alnumOnly.ReplaceAllString(actorID, ""))
	short := cleanID
	if len(short) > 6 {
		short = short[len(short)-6:]
	}
	if short == "" {
		sum := sha256.Sum256([]byte(actorID))
		short = hex.EncodeToString(sum[:3])
	}
	return slug + "--" + short
}

// SplitFrontmatter splits an optional leading YAML frontmatter block (`---\n...\n---\n`)
// from the Markdown body.
func SplitFrontmatter(raw string) (string, string, bool) {
	normalized := strings.ReplaceAll(strings.TrimPrefix(raw, "\uFEFF"), "\r\n", "\n")
	if !strings.HasPrefix(normalized, "---\n") {
		return "", normalized, false
	}
	rest := normalized[len("---\n"):]
	idx := strings.Index(rest, "\n---\n")
	if idx >= 0 {
		fm := rest[:idx]
		body := strings.TrimPrefix(rest[idx+len("\n---\n"):], "\n")
		return fm, body, true
	}
	if strings.HasSuffix(rest, "\n---") {
		fm := rest[:len(rest)-len("\n---")]
		return fm, "", true
	}
	return "", normalized, false
}

// RenderFrontmatterDocument renders a YAML frontmatter struct followed by Markdown body.
func RenderFrontmatterDocument(frontmatter any, body string) (string, error) {
	encoded, err := yaml.Marshal(frontmatter)
	if err != nil {
		return "", err
	}
	var b strings.Builder
	b.WriteString("---\n")
	b.Write(encoded)
	if !strings.HasSuffix(string(encoded), "\n") {
		b.WriteByte('\n')
	}
	b.WriteString("---\n")
	trimmed := strings.TrimRight(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	if trimmed != "" {
		b.WriteByte('\n')
		b.WriteString(trimmed)
		b.WriteByte('\n')
	}
	return b.String(), nil
}

// RenderAgentSoul renders agents/<dir>/SOUL.md with Obsidian-compatible YAML frontmatter.
func RenderAgentSoul(agent AgentMirrorInput) (string, bool, string, error) {
	editable := true
	readonlyReason := ""
	if agent.AgentType == "anotherme" {
		editable = false
		readonlyReason = "anotherme_system_managed"
	} else if agent.Status != "active" {
		editable = false
		readonlyReason = "agent_archived"
	}
	neverRules := ExtractNeverRedlines(agent.Instructions)
	fm := AgentSoulFrontmatter{
		ActorID:               agent.ActorID,
		Name:                  agent.DisplayName,
		Description:           agent.Description,
		AgentType:             agent.AgentType,
		Status:                agent.Status,
		HelperPurpose:         agent.HelperPurpose,
		HelperRule:            agent.HelperRule,
		NeverRules:            neverRules,
		AvatarKey:             agent.AvatarKey,
		ConfigurationRevision: agent.ConfigurationRevision,
		Editable:              editable,
		ReadOnlyReason:        readonlyReason,
	}
	if !agent.UpdatedAt.IsZero() {
		fm.UpdatedAt = agent.UpdatedAt.UTC().Format(time.RFC3339)
	}
	doc, err := RenderFrontmatterDocument(fm, agent.Instructions)
	return doc, editable, readonlyReason, err
}

// ParseAgentSoul parses an externally edited SOUL.md back into editable Agent fields.
func ParseAgentSoul(raw string) (ParsedAgentSoul, error) {
	if !utf8.ValidString(raw) {
		return ParsedAgentSoul{}, fmt.Errorf("%w: SOUL.md must be valid UTF-8", ErrInvalid)
	}
	fmRaw, body, hasFM := SplitFrontmatter(raw)
	instructions := strings.TrimSpace(body)
	if instructions == "" {
		return ParsedAgentSoul{}, fmt.Errorf("%w: SOUL.md instructions must not be empty", ErrInvalid)
	}
	parsed := ParsedAgentSoul{Instructions: instructions}
	if !hasFM {
		return parsed, nil
	}
	var rawMap map[string]any
	if err := yaml.Unmarshal([]byte(fmRaw), &rawMap); err != nil {
		return ParsedAgentSoul{}, fmt.Errorf("%w: invalid SOUL.md YAML frontmatter: %w", ErrInvalid, err)
	}
	var fm AgentSoulFrontmatter
	if err := yaml.Unmarshal([]byte(fmRaw), &fm); err != nil {
		return ParsedAgentSoul{}, fmt.Errorf("%w: invalid SOUL.md YAML frontmatter: %w", ErrInvalid, err)
	}
	if _, ok := rawMap["name"]; ok && strings.TrimSpace(fm.Name) != "" {
		parsed.HasName = true
		parsed.Name = strings.TrimSpace(fm.Name)
	}
	if _, ok := rawMap["description"]; ok {
		parsed.HasDescription = true
		parsed.Description = strings.TrimSpace(fm.Description)
	}
	if _, ok := rawMap["helper_purpose"]; ok && strings.TrimSpace(fm.HelperPurpose) != "" {
		parsed.HasHelperPurpose = true
		parsed.HelperPurpose = strings.TrimSpace(fm.HelperPurpose)
	}
	if _, ok := rawMap["helper_rule"]; ok {
		parsed.HasHelperRule = true
		parsed.HelperRule = strings.TrimSpace(fm.HelperRule)
	}
	if len(ExtractNeverRedlines(parsed.Instructions)) == 0 && len(fm.NeverRules) > 0 {
		parsed.Instructions = AppendNeverRedlinesSection(parsed.Instructions, fm.NeverRules)
	}
	return parsed, nil
}

func matchMarkdownFenceOpening(trimmed string) (byte, int, bool) {
	if len(trimmed) < 3 {
		return 0, 0, false
	}
	ch := trimmed[0]
	if ch != '`' && ch != '~' {
		return 0, 0, false
	}
	n := 0
	for n < len(trimmed) && trimmed[n] == ch {
		n++
	}
	if n < 3 {
		return 0, 0, false
	}
	// CommonMark: backtick fence info strings cannot contain backticks.
	if ch == '`' && strings.ContainsRune(trimmed[n:], '`') {
		return 0, 0, false
	}
	return ch, n, true
}

func isMarkdownFenceClosing(trimmed string, fenceChar byte, fenceLen int) bool {
	if len(trimmed) < fenceLen {
		return false
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] != fenceChar {
			return false
		}
	}
	return true
}

// ExtractNeverRedlines extracts structured hard redlines from a `## Never`
// Markdown section inside Helper instructions so SOUL.md frontmatter and
// runtime prompts stay aligned.
func ExtractNeverRedlines(instructions string) []string {
	normalized := strings.ReplaceAll(instructions, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	lines := strings.Split(normalized, "\n")
	inNever := false
	var fenceChar byte
	fenceLen := 0
	seen := make(map[string]struct{})
	out := make([]string, 0)
	for _, rawLine := range lines {
		trimmed := strings.TrimSpace(rawLine)
		if fenceChar != 0 {
			if isMarkdownFenceClosing(trimmed, fenceChar, fenceLen) {
				fenceChar = 0
				fenceLen = 0
			}
			continue
		}
		if ch, n, ok := matchMarkdownFenceOpening(trimmed); ok {
			fenceChar = ch
			fenceLen = n
			continue
		}
		if m := headingPattern.FindStringSubmatch(trimmed); m != nil {
			inNever = neverHeadingPat.MatchString(strings.TrimSpace(m[1]))
			continue
		}
		if !inNever || trimmed == "" {
			continue
		}
		if strings.HasPrefix(trimmed, "<!--") && strings.HasSuffix(trimmed, "-->") {
			continue
		}
		item := strings.TrimSpace(bulletPrefixPat.ReplaceAllString(trimmed, ""))
		if item == "" {
			continue
		}
		key := strings.ToLower(item)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, item)
		if len(out) >= 20 {
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// AppendNeverRedlinesSection appends a canonical `## Never` section when
// external frontmatter edits supply never_rules without a body section.
func AppendNeverRedlinesSection(instructions string, neverRules []string) string {
	clean := make([]string, 0, len(neverRules))
	seen := make(map[string]struct{})
	for _, raw := range neverRules {
		item := strings.TrimSpace(raw)
		if item == "" {
			continue
		}
		key := strings.ToLower(item)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		clean = append(clean, item)
	}
	if len(clean) == 0 {
		return instructions
	}
	var b strings.Builder
	b.WriteString(strings.TrimRight(instructions, "\n"))
	b.WriteString("\n\n## Never\n")
	for _, item := range clean {
		b.WriteString("- ")
		b.WriteString(item)
		b.WriteByte('\n')
	}
	return strings.TrimRight(b.String(), "\n")
}

// RenderAgentMemory renders agents/<dir>/MEMORY.md with YAML frontmatter.
func RenderAgentMemory(agent AgentMirrorInput, state httpapi.AgentMemoryState) (string, bool, string, error) {
	editable := agent.Status == "active"
	readonlyReason := ""
	if !editable {
		readonlyReason = "agent_archived"
	}
	fm := AgentMemoryFrontmatter{
		ActorID:  agent.ActorID,
		Revision: state.Revision,
		Summary:  state.Summary,
		Editable: editable,
	}
	if state.UpdatedAt != nil && !state.UpdatedAt.IsZero() {
		fm.UpdatedAt = state.UpdatedAt.UTC().Format(time.RFC3339)
	}
	doc, err := RenderFrontmatterDocument(fm, state.Memory)
	return doc, editable, readonlyReason, err
}

// ParseAgentMemory parses an externally edited MEMORY.md.
func ParseAgentMemory(raw string) (ParsedAgentMemory, error) {
	if !utf8.ValidString(raw) {
		return ParsedAgentMemory{}, fmt.Errorf("%w: MEMORY.md must be valid UTF-8", ErrInvalid)
	}
	fmRaw, body, hasFM := SplitFrontmatter(raw)
	parsed := ParsedAgentMemory{
		Memory: strings.TrimRight(strings.ReplaceAll(body, "\r\n", "\n"), "\n"),
	}
	if !hasFM {
		return parsed, nil
	}
	var rawMap map[string]any
	if err := yaml.Unmarshal([]byte(fmRaw), &rawMap); err != nil {
		return ParsedAgentMemory{}, fmt.Errorf("%w: invalid MEMORY.md YAML frontmatter: %w", ErrInvalid, err)
	}
	var fm AgentMemoryFrontmatter
	if err := yaml.Unmarshal([]byte(fmRaw), &fm); err != nil {
		return ParsedAgentMemory{}, fmt.Errorf("%w: invalid MEMORY.md YAML frontmatter: %w", ErrInvalid, err)
	}
	if _, ok := rawMap["summary"]; ok {
		parsed.HasSummary = true
		parsed.Summary = strings.TrimSpace(fm.Summary)
	}
	return parsed, nil
}

// RenderUserProfile renders profile/USER_PROFILE.md preserving full round-trip
// compatibility with personalprofile.ParseProfileMarkdown.
func RenderUserProfile(ownerActorID, revisionID, markdown string, updatedAt time.Time) (string, error) {
	fm := UserProfileFrontmatter{
		OwnerActorID: ownerActorID,
		RevisionID:   revisionID,
		Editable:     true,
	}
	if !updatedAt.IsZero() {
		fm.UpdatedAt = updatedAt.UTC().Format(time.RFC3339)
	}
	return RenderFrontmatterDocument(fm, markdown)
}

// ParseUserProfile strips managed YAML frontmatter so the body can be passed
// straight into personalprofile.ReplaceRevision.
func ParseUserProfile(raw string) (string, error) {
	if !utf8.ValidString(raw) {
		return "", fmt.Errorf("%w: USER_PROFILE.md must be valid UTF-8", ErrInvalid)
	}
	_, body, _ := SplitFrontmatter(raw)
	trimmed := strings.TrimSpace(body)
	if trimmed == "" {
		return "", fmt.Errorf("%w: USER_PROFILE.md must not be empty", ErrInvalid)
	}
	return trimmed, nil
}

// RenderStyleProfile renders profile/style-profile.md with Obsidian-compatible
// YAML frontmatter while keeping the human-editable body clean.
func RenderStyleProfile(ownerActorID, markdown string, updatedAt time.Time) (string, error) {
	_, body, _ := SplitFrontmatter(markdown)
	fm := StyleProfileFrontmatter{
		OwnerActorID:   ownerActorID,
		ProfileKind:    "writing_style",
		ProcessingMode: "local_only",
		Editable:       true,
	}
	if !updatedAt.IsZero() {
		fm.UpdatedAt = updatedAt.UTC().Format(time.RFC3339)
	}
	return RenderFrontmatterDocument(fm, strings.TrimSpace(body))
}

// ParseStyleProfile validates UTF-8 and strips managed YAML frontmatter from
// profile/style-profile.md.
func ParseStyleProfile(raw string) (string, error) {
	if !utf8.ValidString(raw) || strings.ContainsRune(raw, 0) {
		return "", fmt.Errorf("%w: style-profile.md must be valid UTF-8 without NUL bytes", ErrInvalid)
	}
	if len(raw) > MaxStyleProfileBytes {
		return "", fmt.Errorf("%w: style-profile.md exceeds %d bytes", ErrInvalid, MaxStyleProfileBytes)
	}
	_, body, _ := SplitFrontmatter(raw)
	return strings.TrimSpace(body), nil
}

// RenderRulesMarkdown renders profile/RULES.md as a clean, Obsidian-friendly
// checkbox list whose hidden HTML comments preserve stable rule IDs, pins, and mandates.
func RenderRulesMarkdown(ownerActorID string, version int, rules []proactive.Rule) (string, error) {
	fm := RulesFrontmatter{
		OwnerActorID:     ownerActorID,
		GuidelineVersion: version,
		Editable:         true,
		Format:           "v1",
	}
	var body strings.Builder
	body.WriteString("# My Rules\n\n")
	body.WriteString("Check `- [x]` for active rules and `- [ ]` for shadow rules. Keep the trailing HTML comment when editing an existing rule to preserve its ID and pin.\n\n")

	var activeRules, shadowRules []proactive.Rule
	for _, r := range rules {
		if r.Status == proactive.RuleShadow {
			shadowRules = append(shadowRules, r)
		} else {
			activeRules = append(activeRules, r)
		}
	}
	body.WriteString("## Active Rules\n")
	if len(activeRules) == 0 {
		body.WriteString("_No active rules yet._\n")
	} else {
		for _, r := range activeRules {
			fmt.Fprintf(&body, "- [x] %s <!-- rule:id=%s;pinned=%t;mandate=%s -->\n",
				strings.TrimSpace(r.Text), r.ID, r.Pinned, normalizeMandate(r.Mandate))
		}
	}
	body.WriteString("\n## Shadow Rules\n")
	if len(shadowRules) == 0 {
		body.WriteString("_No shadow rules._\n")
	} else {
		for _, r := range shadowRules {
			fmt.Fprintf(&body, "- [ ] %s <!-- rule:id=%s;pinned=%t;mandate=none -->\n",
				strings.TrimSpace(r.Text), r.ID, r.Pinned)
		}
	}
	return RenderFrontmatterDocument(fm, body.String())
}

// ParseRulesMarkdown parses an externally edited profile/RULES.md back into
// proactive.Rule records, merging immutable metadata (created_at, herdr_core)
// from existing rules by ID.
func ParseRulesMarkdown(raw string, existing []proactive.Rule) ([]proactive.Rule, error) {
	if !utf8.ValidString(raw) {
		return nil, fmt.Errorf("%w: RULES.md must be valid UTF-8", ErrInvalid)
	}
	_, body, _ := SplitFrontmatter(raw)
	byID := make(map[string]proactive.Rule, len(existing))
	for _, r := range existing {
		byID[r.ID] = r
	}
	now := time.Now().UTC()
	out := make([]proactive.Rule, 0)
	for _, line := range strings.Split(body, "\n") {
		matches := ruleLinePattern.FindStringSubmatch(line)
		if matches == nil {
			continue
		}
		checked := strings.EqualFold(matches[1], "x")
		text := strings.TrimSpace(matches[2])
		if text == "" {
			continue
		}
		meta := parseRuleMeta(matches[3])
		status := proactive.RuleShadow
		if checked {
			status = proactive.RuleActive
		}
		rule := proactive.Rule{
			ID:      meta["id"],
			Text:    text,
			Status:  status,
			Pinned:  meta["pinned"] == "true",
			Source:  proactive.RuleByHuman,
			Mandate: proactive.MandateNone,
		}
		if status == proactive.RuleActive {
			if m := meta["mandate"]; m != "" {
				rule.Mandate = m
			}
		}
		if prev, ok := byID[rule.ID]; ok {
			rule.CreatedAt = prev.CreatedAt
			rule.PromotedAt = prev.PromotedAt
			rule.HerdrCore = prev.HerdrCore
			if prev.Text == rule.Text && prev.Source != "" {
				rule.Source = prev.Source
			}
			if prev.Status == proactive.RuleShadow && status == proactive.RuleActive {
				ts := now
				rule.PromotedAt = &ts
			}
			if status == proactive.RuleShadow {
				rule.PromotedAt = nil
				rule.Mandate = proactive.MandateNone
			}
		} else {
			rule.CreatedAt = now
			if status == proactive.RuleActive {
				ts := now
				rule.PromotedAt = &ts
			}
		}
		out = append(out, rule)
	}
	return out, nil
}

func parseRuleMeta(raw string) map[string]string {
	out := map[string]string{}
	for _, pair := range strings.Split(raw, ";") {
		k, v, ok := strings.Cut(strings.TrimSpace(pair), "=")
		if !ok {
			continue
		}
		out[strings.ToLower(strings.TrimSpace(k))] = strings.TrimSpace(v)
	}
	return out
}

func normalizeMandate(m string) string {
	trimmed := strings.TrimSpace(m)
	if trimmed == "" {
		return proactive.MandateNone
	}
	return trimmed
}

// RenderMCPsYAML builds a strictly redacted mcps.yaml document from public MCP views.
func RenderMCPsYAML(inheritShared bool, owned, shared []httpapi.AgentMcpServer) (string, []byte, error) {
	doc := MCPsMirrorDoc{
		InheritSharedMCPs: inheritShared,
		Servers:           convertMCPServers(owned),
		SharedServers:     convertMCPServers(shared),
	}
	yamlBytes, err := yaml.Marshal(doc)
	if err != nil {
		return "", nil, err
	}
	jsonBytes, err := json.Marshal(doc)
	if err != nil {
		return "", nil, err
	}
	return "# Redacted MCP server declarations (secrets are stored encrypted in TeamHub and never mirrored here).\n" + string(yamlBytes), jsonBytes, nil
}

func convertMCPServers(in []httpapi.AgentMcpServer) []MCPMirrorServer {
	out := make([]MCPMirrorServer, 0, len(in))
	for _, srv := range in {
		item := MCPMirrorServer{
			ID:             srv.McpServerId,
			Scope:          string(srv.Scope),
			Name:           srv.Name,
			Transport:      string(srv.Transport),
			Enabled:        srv.Enabled,
			AuthConfigured: srv.AuthConfigured,
			AllowedTools:   slices.Clone(srv.AllowedTools),
		}
		if srv.Url != nil && strings.TrimSpace(*srv.Url) != "" {
			cleanURL, _ := SanitizeURL(*srv.Url)
			item.URL = cleanURL
		}
		if srv.Command != nil && strings.TrimSpace(*srv.Command) != "" {
			item.Command = strings.TrimSpace(*srv.Command)
		}
		if len(srv.Args) > 0 {
			item.Args = SanitizeCommandArgs(srv.Args)
		}
		for _, preview := range srv.SecretPreviews {
			key := strings.TrimSpace(preview.Key)
			if key == "" {
				continue
			}
			switch string(preview.Kind) {
			case "header":
				item.SecretHeaderKeys = append(item.SecretHeaderKeys, key)
			case "env":
				item.SecretEnvKeys = append(item.SecretEnvKeys, key)
			}
		}
		slices.Sort(item.SecretHeaderKeys)
		item.SecretHeaderKeys = slices.Compact(item.SecretHeaderKeys)
		slices.Sort(item.SecretEnvKeys)
		item.SecretEnvKeys = slices.Compact(item.SecretEnvKeys)
		out = append(out, item)
	}
	slices.SortFunc(out, func(a, b MCPMirrorServer) int {
		if c := strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)); c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	})
	return out
}

// RenderRoutinesYAML renders agents/<dir>/routines.yaml and structured JSON.
func RenderRoutinesYAML(items []RoutineMirrorItem) (string, []byte, error) {
	sorted := slices.Clone(items)
	slices.SortFunc(sorted, func(a, b RoutineMirrorItem) int {
		if c := strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)); c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	})
	yamlBytes, err := yaml.Marshal(sorted)
	if err != nil {
		return "", nil, err
	}
	jsonBytes, err := json.Marshal(sorted)
	if err != nil {
		return "", nil, err
	}
	return "# Declarative Routine schedules (local shell precheck commands are never mirrored in plaintext).\n" + string(yamlBytes), jsonBytes, nil
}

// RenderLookAroundYAML renders agents/<dir>/look_around.yaml and structured JSON.
func RenderLookAroundYAML(doc LookAroundMirrorDoc) (string, []byte, error) {
	yamlBytes, err := yaml.Marshal(doc)
	if err != nil {
		return "", nil, err
	}
	jsonBytes, err := json.Marshal(doc)
	if err != nil {
		return "", nil, err
	}
	return "# Declarative Look Around schedule and scope configuration.\n" + string(yamlBytes), jsonBytes, nil
}

// RenderConnectorsYAML renders agents/<dir>/connectors.yaml (names/slugs only).
func RenderConnectorsYAML(connectors, webhooks []string) (string, error) {
	conn := slices.Clone(connectors)
	slices.Sort(conn)
	conn = slices.Compact(conn)
	hooks := slices.Clone(webhooks)
	slices.Sort(hooks)
	hooks = slices.Compact(hooks)
	doc := ConnectorsMirrorDoc{
		ConnectedApps: conn,
		Webhooks:      hooks,
		Note:          "OAuth tokens, webhook signing secrets, and ingest URLs are never mirrored to disk.",
	}
	yamlBytes, err := yaml.Marshal(doc)
	if err != nil {
		return "", err
	}
	return string(yamlBytes), nil
}

// RenderReadmeMarkdown explains the readable vault mirror layout to human readers.
func RenderReadmeMarkdown() string {
	return strings.TrimLeft(`
# LingerX Local Vault Mirror

This folder is a human-readable Markdown and YAML mirror of your LingerX Helpers, working memory, profile, and rules. You can open it directly in Finder, Explorer, VS Code, or Obsidian.

## Editable Files
You can safely edit these files in any external editor, then review the diff and click **Apply Local Changes** inside LingerX (**Settings -> Local Mirror & Recovery**):
- `+"`profile/USER_PROFILE.md`"+` — Your personal L1 profile
- `+"`profile/style-profile.md`"+` — Your local personal writing style profile
- `+"`profile/RULES.md`"+` — Your proactive rules
- `+"`agents/<helper>/SOUL.md`"+` — Active Helper identity and instructions (Another Me and archived Helpers are read-only)
- `+"`agents/<helper>/MEMORY.md`"+` — Active Helper working memory

LingerX never silently overwrites a file you edited externally.

## Security Guarantee
API keys, OAuth tokens, MCP secret headers/env values, and webhook signing secrets are never written to this folder. Local Time Machine snapshots are stored separately outside this folder so editing or deleting files here never harms your recovery history.
`, "\n")
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
