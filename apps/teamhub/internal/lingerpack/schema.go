// Package lingerpack implements the pure declarative LingerPack v1 playbook
// blueprint format (.lingerpack.json), strict fail-closed schema validation,
// mandatory offline secret/PII redaction with zero-leak verification,
// transparent trust inspection, and idempotent import planning.
//
// LingerPack v1 is intentionally distinct from encrypted backup archives
// (agentpackage .linger-agent.zip / .linger-bundle.zip): it carries zero
// credentials, zero chat history, zero personal memory, and zero executable
// code or scripts.
package lingerpack

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// SchemaVersionV1 is the only supported schema version tag for LingerPack v1.
	SchemaVersionV1 = "lingerpack/v1"
	// FileExtension is the canonical filename suffix for declarative playbook packs.
	FileExtension = ".lingerpack.json"
)

// Hard fail-closed size and cardinality caps protecting against prompt bombs
// and oversized untrusted blueprints.
const (
	MaxPackBytes               = 256 * 1024 // 256 KiB total serialized JSON
	MaxSystemPromptBytes       = 64 * 1024  // 64 KiB hard system_prompt cap
	MaxNameRunes               = 120
	MaxDescriptionRunes        = 1000
	MaxAuthorLabelRunes        = 80
	MaxRoleSummaryRunes        = 500
	MaxModelHintRunes          = 120
	MaxFillInTemplates         = 20
	MaxFillInTemplateTitle     = 80
	MaxFillInTemplateBodyBytes = 4096
	MaxSkillRefs               = 20
	MaxRulesInstructionsBytes  = 16 * 1024
	MaxSampleChecks            = 10
	MaxSampleCheckNameRunes    = 80
	MaxSampleCheckInputBytes   = 2048
	MaxSampleCheckTerms        = 8
	MaxSampleCheckTermRunes    = 200
)

var (
	// ErrPackTooLarge rejects payloads exceeding MaxPackBytes.
	ErrPackTooLarge = errors.New("lingerpack exceeds 256 KiB safety limit")
	// ErrInvalidPack reports malformed JSON or violated declarative schema rules.
	ErrInvalidPack = errors.New("lingerpack failed schema validation")
	// ErrForbiddenExecutableField rejects any executable script, hook, command,
	// download URL, auto-send flag, or secret-bearing field fail-closed.
	ErrForbiddenExecutableField = errors.New("lingerpack contains a forbidden executable or unsafe field")
	// ErrPromptTooLarge rejects system_prompt values exceeding 64 KiB.
	ErrPromptTooLarge = errors.New("lingerpack persona.system_prompt exceeds 64 KiB limit")
	// ErrUnsafeSkillRef rejects skill references containing path traversal,
	// separators, URLs, or shell metacharacters.
	ErrUnsafeSkillRef = errors.New("lingerpack skill_ref contains an unsafe slug or specifier")
	// ErrInvalidFillInTemplate rejects slash templates lacking a bracketed slot
	// placeholder or violating size/identifier rules.
	ErrInvalidFillInTemplate = errors.New("lingerpack fill_in_template is invalid")
	// ErrUnsafeDefaultEnabled rejects rules_template payloads with enabled=true.
	ErrUnsafeDefaultEnabled = errors.New("lingerpack rules_template.enabled must default to false")
	// ErrResidualSecretDetected fails closed when second-pass scanning detects
	// any unredacted secret, token, host path, email, or private host.
	ErrResidualSecretDetected = errors.New("lingerpack contains unredacted secrets or private identifiers")
	// ErrImportConfirmationRequired blocks import without explicit user approval
	// and an idempotency operation_id.
	ErrImportConfirmationRequired = errors.New("lingerpack import requires explicit confirmation and operation_id")
	// ErrImportApplyAborted reports that an in-flight import leader terminated
	// unexpectedly (for example due to a panic or runtime.Goexit) before
	// completing.
	ErrImportApplyAborted = errors.New("lingerpack import aborted unexpectedly")
)

var (
	packIDPattern      = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,63}$`)
	templateIDPattern  = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)
	skillSlugPattern   = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	avatarKeyPattern   = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	semverRangePattern = regexp.MustCompile(`^[0-9A-Za-z.^~>=< -]{1,32}$`)
	sha256HexPattern   = regexp.MustCompile(`^[a-f0-9]{64}$`)
	// Matches the exact Unicode slot placeholder expected by template-picker.tsx.
	fillInSlotPattern = regexp.MustCompile("\u3010[^\u3011]+\u3011")
	urlSchemePattern  = regexp.MustCompile(`(?i)\b(?:https?|ftp|ssh|file|javascript|data):`)
)

var allowedTemplateIcons = map[string]bool{
	"":          true,
	"mail":      true,
	"checklist": true,
	"compare":   true,
	"spark":     true,
	"doc":       true,
	"code":      true,
	"folder":    true,
}

var forbiddenFieldNames = map[string]bool{
	"script":              true,
	"scripts":             true,
	"post_install":        true,
	"post_install_script": true,
	"pre_install":         true,
	"pre_install_script":  true,
	"hook":                true,
	"hooks":               true,
	"command":             true,
	"commands":            true,
	"shell":               true,
	"shell_command":       true,
	"exec":                true,
	"eval":                true,
	"code":                true,
	"binary":              true,
	"download_url":        true,
	"install_url":         true,
	"remote_url":          true,
	"auto_send":           true,
	"autosend":            true,
	"env":                 true,
	"environment":         true,
	"secrets":             true,
	"credentials":         true,
	"token":               true,
	"api_key":             true,
	"password":            true,
}

// Pack is the root declarative document serialized as .lingerpack.json.
type Pack struct {
	SchemaVersion    string           `json:"schema_version"`
	PackID           string           `json:"pack_id"`
	Name             string           `json:"name"`
	Description      string           `json:"description"`
	AuthorLabel      string           `json:"author_label"`
	ExportedAt       string           `json:"exported_at"`
	VerificationSeal VerificationSeal `json:"verification_seal"`
	Persona          Persona          `json:"persona"`
	FillInTemplates  []FillInTemplate `json:"fill_in_templates"`
	SkillRefs        []SkillRef       `json:"skill_refs"`
	RulesTemplate    *RulesTemplate   `json:"rules_template,omitempty"`
	SampleChecks     []SampleCheck    `json:"sample_checks"`
}

// VerificationSeal records offline redaction and dry-run rehearsal evidence.
type VerificationSeal struct {
	Passed              int  `json:"passed"`
	Total               int  `json:"total"`
	RedactedFieldsCount int  `json:"redacted_fields_count"`
	ZeroSecretsVerified bool `json:"zero_secrets_verified"`
}

// Persona defines the pure declarative assistant prompt and presentation hints.
type Persona struct {
	DisplayName  string `json:"display_name"`
	RoleSummary  string `json:"role_summary"`
	SystemPrompt string `json:"system_prompt"`
	AvatarKey    string `json:"avatar_key,omitempty"`
	ModelHint    string `json:"model_hint,omitempty"`
}

// FillInTemplate defines one custom slash composer fill-in template.
// Templates are strictly draft-only and never auto-send messages.
type FillInTemplate struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Icon  string `json:"icon,omitempty"`
	Body  string `json:"body"`
}

// SkillRef declares a standalone skill dependency to be reviewed and confirmed
// explicitly by the importing user.
type SkillRef struct {
	SkillSlug   string `json:"skill_slug"`
	SemverRange string `json:"semver_range,omitempty"`
	SHA256      string `json:"sha256,omitempty"`
	Required    bool   `json:"required"`
}

// RulesTemplate defines an optional declarative Inbox/_RULES.md template
// compatible with Living Drop-Folder Autopilot. Enabled must always be false.
type RulesTemplate struct {
	Enabled         bool   `json:"enabled"`
	DebounceSec     int    `json:"debounce_sec,omitempty"`
	MoveToProcessed *bool  `json:"move_to_processed,omitempty"`
	AirgapOnly      *bool  `json:"airgap_only,omitempty"`
	Instructions    string `json:"instructions"`
}

// SampleCheck defines one synthetic offline dry-run rehearsal assertion.
type SampleCheck struct {
	Name              string   `json:"name"`
	Input             string   `json:"input"`
	ExpectedContains  []string `json:"expected_contains"`
	ForbiddenContains []string `json:"forbidden_contains,omitempty"`
}

// ParseAndValidate decodes raw JSON bytes into a Pack using strict fail-closed
// decoding (no unknown fields, no executable keys, no trailing tokens) and
// validates every schema invariant.
func ParseAndValidate(raw []byte) (Pack, error) {
	if len(raw) == 0 {
		return Pack{}, fmt.Errorf("%w: empty payload", ErrInvalidPack)
	}
	if len(raw) > MaxPackBytes {
		return Pack{}, fmt.Errorf("%w (%d > %d bytes)", ErrPackTooLarge, len(raw), MaxPackBytes)
	}
	if !utf8.Valid(raw) {
		return Pack{}, fmt.Errorf("%w: payload is not valid UTF-8", ErrInvalidPack)
	}

	// Pass 1: inspect raw JSON object tree for explicitly forbidden executable
	// or unsafe field names so callers get a deterministic security error.
	var generic any
	genericDec := json.NewDecoder(bytes.NewReader(raw))
	genericDec.UseNumber()
	if err := genericDec.Decode(&generic); err != nil {
		return Pack{}, fmt.Errorf("%w: %w", ErrInvalidPack, err)
	}
	var trailing any
	if err := genericDec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return Pack{}, fmt.Errorf("%w: unexpected trailing data after JSON object", ErrInvalidPack)
	}
	rootObj, ok := generic.(map[string]any)
	if !ok {
		return Pack{}, fmt.Errorf("%w: root must be a JSON object", ErrInvalidPack)
	}
	if err := rejectJSONNulls(rootObj, "$"); err != nil {
		return Pack{}, err
	}
	if err := scanForbiddenJSONKeys(rootObj, "$"); err != nil {
		return Pack{}, err
	}
	if err := validateJSONStructure(rootObj); err != nil {
		return Pack{}, err
	}

	// Pass 2: strict typed decode rejecting any unknown field anywhere in tree.
	var pack Pack
	strictDec := json.NewDecoder(bytes.NewReader(raw))
	strictDec.DisallowUnknownFields()
	if err := strictDec.Decode(&pack); err != nil {
		return Pack{}, fmt.Errorf("%w: %w", ErrInvalidPack, err)
	}

	if err := ValidatePack(pack); err != nil {
		return Pack{}, err
	}
	return pack, nil
}

func rejectJSONNulls(node any, path string) error {
	switch typed := node.(type) {
	case nil:
		return fmt.Errorf("%w: %s must not be null", ErrInvalidPack, path)
	case map[string]any:
		for _, key := range sortedJSONKeys(typed) {
			value := typed[key]
			if err := rejectJSONNulls(value, path+"."+key); err != nil {
				return err
			}
		}
	case []any:
		for i, value := range typed {
			if err := rejectJSONNulls(value, fmt.Sprintf("%s[%d]", path, i)); err != nil {
				return err
			}
		}
	}
	return nil
}

func sortedJSONKeys(object map[string]any) []string {
	keys := make([]string, 0, len(object))
	for key := range object {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

// Check names before struct decoding, which otherwise matches keys case-insensitively.
func checkJSONFields(obj map[string]any, path string, kind error, required []string, optional ...string) error {
	for _, key := range required {
		if _, exists := obj[key]; !exists {
			return fmt.Errorf("%w: %s missing required field %q", kind, path, key)
		}
	}
	for _, key := range sortedJSONKeys(obj) {
		if !slices.Contains(required, key) && !slices.Contains(optional, key) {
			return fmt.Errorf("%w: %s unknown field %q", ErrInvalidPack, path, key)
		}
	}
	return nil
}

func validateJSONStructure(rootObj map[string]any) error {
	if err := checkJSONFields(rootObj, "$", ErrInvalidPack, []string{
		"schema_version", "pack_id", "name", "description", "author_label",
		"exported_at", "verification_seal", "persona", "fill_in_templates",
		"skill_refs", "sample_checks",
	}, "rules_template"); err != nil {
		return err
	}
	if seal, ok := rootObj["verification_seal"].(map[string]any); ok {
		if err := checkJSONFields(seal, "verification_seal", ErrInvalidPack,
			[]string{"passed", "total", "redacted_fields_count", "zero_secrets_verified"}); err != nil {
			return err
		}
	}
	if persona, ok := rootObj["persona"].(map[string]any); ok {
		if err := checkJSONFields(persona, "persona", ErrInvalidPack,
			[]string{"display_name", "role_summary", "system_prompt"}, "avatar_key", "model_hint"); err != nil {
			return err
		}
		if persona["avatar_key"] == "" {
			return fmt.Errorf("%w: persona.avatar_key must be omitted or non-empty", ErrInvalidPack)
		}
	}
	if tpls, ok := rootObj["fill_in_templates"].([]any); ok {
		for i, item := range tpls {
			m, ok := item.(map[string]any)
			if !ok {
				return fmt.Errorf("%w: fill_in_templates[%d] must be an object", ErrInvalidFillInTemplate, i)
			}
			if err := checkJSONFields(m, fmt.Sprintf("fill_in_templates[%d]", i), ErrInvalidFillInTemplate,
				[]string{"id", "title", "body"}, "icon"); err != nil {
				return err
			}
			if m["icon"] == "" {
				return fmt.Errorf("%w: fill_in_templates[%d].icon must be omitted or non-empty", ErrInvalidFillInTemplate, i)
			}
		}
	}
	if refs, ok := rootObj["skill_refs"].([]any); ok {
		for i, item := range refs {
			m, ok := item.(map[string]any)
			if !ok {
				return fmt.Errorf("%w: skill_refs[%d] must be an object", ErrUnsafeSkillRef, i)
			}
			if err := checkJSONFields(m, fmt.Sprintf("skill_refs[%d]", i), ErrUnsafeSkillRef,
				[]string{"skill_slug", "required"}, "semver_range", "sha256"); err != nil {
				return err
			}
			for _, key := range []string{"semver_range", "sha256"} {
				if m[key] == "" {
					return fmt.Errorf("%w: skill_refs[%d].%s must be omitted or non-empty", ErrUnsafeSkillRef, i, key)
				}
			}
		}
	}
	if m, ok := rootObj["rules_template"].(map[string]any); ok {
		if err := checkJSONFields(m, "rules_template", ErrInvalidPack,
			[]string{"enabled", "instructions"}, "debounce_sec", "move_to_processed", "airgap_only"); err != nil {
			return err
		}
		if n, present := m["debounce_sec"].(json.Number); present {
			seconds, err := n.Int64()
			if err != nil || seconds < 1 || seconds > 300 {
				return fmt.Errorf("%w: rules_template.debounce_sec must be 1..300", ErrInvalidPack)
			}
		}
	}
	if checks, ok := rootObj["sample_checks"].([]any); ok {
		for i, item := range checks {
			m, ok := item.(map[string]any)
			if !ok {
				return fmt.Errorf("%w: sample_checks[%d] must be an object", ErrInvalidPack, i)
			}
			if err := checkJSONFields(m, fmt.Sprintf("sample_checks[%d]", i), ErrInvalidPack,
				[]string{"name", "input", "expected_contains"}, "forbidden_contains"); err != nil {
				return err
			}
		}
	}
	return nil
}

func scanForbiddenJSONKeys(node any, path string) error {
	switch typed := node.(type) {
	case map[string]any:
		for _, k := range sortedJSONKeys(typed) {
			v := typed[k]
			lower := strings.ToLower(strings.TrimSpace(k))
			if forbiddenFieldNames[lower] {
				return fmt.Errorf("%w: %s.%s", ErrForbiddenExecutableField, path, k)
			}
			if err := scanForbiddenJSONKeys(v, path+"."+k); err != nil {
				return err
			}
		}
	case []any:
		for i, item := range typed {
			if err := scanForbiddenJSONKeys(item, fmt.Sprintf("%s[%d]", path, i)); err != nil {
				return err
			}
		}
	}
	return nil
}

// ValidatePack verifies every declarative schema invariant on an in-memory Pack.
func ValidatePack(pack Pack) error {
	if pack.SchemaVersion != SchemaVersionV1 {
		return fmt.Errorf("%w: unsupported schema_version %q", ErrInvalidPack, pack.SchemaVersion)
	}
	if !packIDPattern.MatchString(pack.PackID) {
		return fmt.Errorf("%w: invalid pack_id %q", ErrInvalidPack, pack.PackID)
	}
	if err := validateTextBounds("name", pack.Name, 1, MaxNameRunes); err != nil {
		return err
	}
	if err := validateTextBounds("description", pack.Description, 0, MaxDescriptionRunes); err != nil {
		return err
	}
	if err := validateTextBounds("author_label", pack.AuthorLabel, 0, MaxAuthorLabelRunes); err != nil {
		return err
	}
	if urlSchemePattern.MatchString(pack.AuthorLabel) {
		return fmt.Errorf("%w: author_label must not contain URLs", ErrInvalidPack)
	}
	if _, err := time.Parse(time.RFC3339, pack.ExportedAt); err != nil {
		return fmt.Errorf("%w: exported_at must be RFC3339: %w", ErrInvalidPack, err)
	}

	// VerificationSeal bounds.
	if pack.VerificationSeal.Passed < 0 || pack.VerificationSeal.Total != len(pack.SampleChecks) ||
		pack.VerificationSeal.Passed > pack.VerificationSeal.Total ||
		pack.VerificationSeal.Total > MaxSampleChecks ||
		pack.VerificationSeal.RedactedFieldsCount < 0 {
		return fmt.Errorf("%w: invalid verification_seal bounds", ErrInvalidPack)
	}

	// Persona bounds.
	if err := validateTextBounds("persona.display_name", pack.Persona.DisplayName, 1, MaxNameRunes); err != nil {
		return err
	}
	if err := validateTextBounds("persona.role_summary", pack.Persona.RoleSummary, 0, MaxRoleSummaryRunes); err != nil {
		return err
	}
	if strings.TrimSpace(pack.Persona.SystemPrompt) == "" {
		return fmt.Errorf("%w: persona.system_prompt is required", ErrInvalidPack)
	}
	if !utf8.ValidString(pack.Persona.SystemPrompt) {
		return fmt.Errorf("%w: persona.system_prompt must be valid UTF-8", ErrInvalidPack)
	}
	if len(pack.Persona.SystemPrompt) > MaxSystemPromptBytes {
		return fmt.Errorf("%w (%d > %d bytes)", ErrPromptTooLarge, len(pack.Persona.SystemPrompt), MaxSystemPromptBytes)
	}
	if pack.Persona.AvatarKey != "" && !avatarKeyPattern.MatchString(pack.Persona.AvatarKey) {
		return fmt.Errorf("%w: invalid persona.avatar_key %q", ErrInvalidPack, pack.Persona.AvatarKey)
	}
	if err := validateTextBounds("persona.model_hint", pack.Persona.ModelHint, 0, MaxModelHintRunes); err != nil {
		return err
	}
	if urlSchemePattern.MatchString(pack.Persona.ModelHint) {
		return fmt.Errorf("%w: persona.model_hint must not contain URLs", ErrForbiddenExecutableField)
	}

	// Fill-in templates (#2055 compatible, strictly draft-only).
	if pack.FillInTemplates == nil {
		return fmt.Errorf("%w: fill_in_templates must be a JSON array", ErrInvalidPack)
	}
	if len(pack.FillInTemplates) > MaxFillInTemplates {
		return fmt.Errorf("%w: fill_in_templates exceeds %d items", ErrInvalidFillInTemplate, MaxFillInTemplates)
	}
	seenTemplateIDs := make(map[string]struct{}, len(pack.FillInTemplates))
	for i, tpl := range pack.FillInTemplates {
		if !templateIDPattern.MatchString(tpl.ID) {
			return fmt.Errorf("%w: fill_in_templates[%d].id %q is invalid", ErrInvalidFillInTemplate, i, tpl.ID)
		}
		if _, dup := seenTemplateIDs[tpl.ID]; dup {
			return fmt.Errorf("%w: duplicate template id %q", ErrInvalidFillInTemplate, tpl.ID)
		}
		seenTemplateIDs[tpl.ID] = struct{}{}
		if err := validateTextBounds(fmt.Sprintf("fill_in_templates[%d].title", i), tpl.Title, 1, MaxFillInTemplateTitle); err != nil {
			return fmt.Errorf("%w: %w", ErrInvalidFillInTemplate, err)
		}
		if !allowedTemplateIcons[tpl.Icon] {
			return fmt.Errorf("%w: unsupported icon %q", ErrInvalidFillInTemplate, tpl.Icon)
		}
		if len(tpl.Body) < 3 || len(tpl.Body) > MaxFillInTemplateBodyBytes || !utf8.ValidString(tpl.Body) {
			return fmt.Errorf("%w: fill_in_templates[%d].body length out of bounds", ErrInvalidFillInTemplate, i)
		}
		if !fillInSlotPattern.MatchString(tpl.Body) {
			return fmt.Errorf("%w: fill_in_templates[%d].body must include at least one bracketed slot placeholder", ErrInvalidFillInTemplate, i)
		}
	}

	// Skill references (strictly safe slugs, zero path traversal or URLs).
	if pack.SkillRefs == nil {
		return fmt.Errorf("%w: skill_refs must be a JSON array", ErrInvalidPack)
	}
	if len(pack.SkillRefs) > MaxSkillRefs {
		return fmt.Errorf("%w: skill_refs exceeds %d items", ErrUnsafeSkillRef, MaxSkillRefs)
	}
	seenSlugs := make(map[string]struct{}, len(pack.SkillRefs))
	for i, ref := range pack.SkillRefs {
		if !skillSlugPattern.MatchString(ref.SkillSlug) {
			return fmt.Errorf("%w: skill_refs[%d].skill_slug %q rejected", ErrUnsafeSkillRef, i, ref.SkillSlug)
		}
		if _, dup := seenSlugs[ref.SkillSlug]; dup {
			return fmt.Errorf("%w: duplicate skill_slug %q", ErrUnsafeSkillRef, ref.SkillSlug)
		}
		seenSlugs[ref.SkillSlug] = struct{}{}
		if ref.SemverRange != "" && !semverRangePattern.MatchString(ref.SemverRange) {
			return fmt.Errorf("%w: invalid semver_range %q", ErrUnsafeSkillRef, ref.SemverRange)
		}
		if ref.SHA256 != "" && !sha256HexPattern.MatchString(ref.SHA256) {
			return fmt.Errorf("%w: invalid sha256 digest %q", ErrUnsafeSkillRef, ref.SHA256)
		}
	}

	// Optional Living Drop-Folder _RULES.md template (must default enabled=false).
	if pack.RulesTemplate != nil {
		if pack.RulesTemplate.Enabled {
			return ErrUnsafeDefaultEnabled
		}
		if pack.RulesTemplate.DebounceSec != 0 && (pack.RulesTemplate.DebounceSec < 1 || pack.RulesTemplate.DebounceSec > 300) {
			return fmt.Errorf("%w: rules_template.debounce_sec must be 1..300", ErrInvalidPack)
		}
		if strings.TrimSpace(pack.RulesTemplate.Instructions) == "" ||
			!utf8.ValidString(pack.RulesTemplate.Instructions) ||
			len(pack.RulesTemplate.Instructions) > MaxRulesInstructionsBytes {
			return fmt.Errorf("%w: rules_template.instructions out of bounds", ErrInvalidPack)
		}
	}

	// Synthetic dry-run rehearsal checks.
	if pack.SampleChecks == nil {
		return fmt.Errorf("%w: sample_checks must be a JSON array", ErrInvalidPack)
	}
	if len(pack.SampleChecks) > MaxSampleChecks {
		return fmt.Errorf("%w: sample_checks exceeds %d items", ErrInvalidPack, MaxSampleChecks)
	}
	seenCheckNames := make(map[string]struct{}, len(pack.SampleChecks))
	for i, chk := range pack.SampleChecks {
		if err := validateTextBounds(fmt.Sprintf("sample_checks[%d].name", i), chk.Name, 1, MaxSampleCheckNameRunes); err != nil {
			return err
		}
		if _, dup := seenCheckNames[chk.Name]; dup {
			return fmt.Errorf("%w: duplicate sample_check name %q", ErrInvalidPack, chk.Name)
		}
		seenCheckNames[chk.Name] = struct{}{}
		if strings.TrimSpace(chk.Input) == "" || !utf8.ValidString(chk.Input) || len(chk.Input) > MaxSampleCheckInputBytes {
			return fmt.Errorf("%w: sample_checks[%d].input out of bounds", ErrInvalidPack, i)
		}
		if chk.ExpectedContains == nil {
			return fmt.Errorf("%w: sample_checks[%d].expected_contains must be a JSON array", ErrInvalidPack, i)
		}
		if len(chk.ExpectedContains) > MaxSampleCheckTerms {
			return fmt.Errorf("%w: sample_checks[%d].expected_contains exceeds %d", ErrInvalidPack, i, MaxSampleCheckTerms)
		}
		for _, term := range chk.ExpectedContains {
			if err := validateTextBounds("sample_checks.expected_contains", term, 1, MaxSampleCheckTermRunes); err != nil {
				return err
			}
		}
		if len(chk.ForbiddenContains) > MaxSampleCheckTerms {
			return fmt.Errorf("%w: sample_checks[%d].forbidden_contains exceeds %d", ErrInvalidPack, i, MaxSampleCheckTerms)
		}
		for _, term := range chk.ForbiddenContains {
			if err := validateTextBounds("sample_checks.forbidden_contains", term, 1, MaxSampleCheckTermRunes); err != nil {
				return err
			}
		}
	}

	return nil
}

func validateTextBounds(field, value string, minRunes, maxRunes int) error {
	if !utf8.ValidString(value) {
		return fmt.Errorf("%w: %s is not valid UTF-8", ErrInvalidPack, field)
	}
	count := utf8.RuneCountInString(strings.TrimSpace(value))
	if minRunes > 0 && count < minRunes {
		return fmt.Errorf("%w: %s is required", ErrInvalidPack, field)
	}
	if utf8.RuneCountInString(value) > maxRunes {
		return fmt.Errorf("%w: %s exceeds %d characters", ErrInvalidPack, field, maxRunes)
	}
	return nil
}

// FirstFillInSlot extracts the first bracketed placeholder from a fill-in
// template body, matching template-picker.tsx slot selection semantics.
func FirstFillInSlot(body string) (string, bool) {
	match := fillInSlotPattern.FindString(body)
	if match == "" {
		return "", false
	}
	return match, true
}
