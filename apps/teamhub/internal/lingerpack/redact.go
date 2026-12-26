package lingerpack

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
)

type piiRule struct {
	name        string
	pattern     *regexp.Regexp
	findSpans   func(text string) [][2]int
	replacement string
}

var (
	webURLPattern          = regexp.MustCompile(`(?i)\b(?:https?|wss?|ftps?)://[^\s"'` + "`" + `<>)\],;]+`)
	windowsHostPathPattern = regexp.MustCompile(`(?i)(?:file://[^/\s"'` + "`" + `<>)\],;]*/*)?[a-z]:[\\/]+users[\\/]+[a-z0-9._-]+(?:[\\/]+[^\s"'` + "`" + `<>)\],;\\/]+)*[\\/]*`)
	unixHostPathPattern    = regexp.MustCompile(`(?i)(?:file://[^/\s"'` + "`" + `<>)\],;]*)?(?:/+(?:users|home))/+[a-z0-9._-]+(?:/+[^\s"'` + "`" + `<>)\],;/]+)*/*`)
)

// Extra LingerPack-specific redaction rules layered cleanly on top of
// agentpackage.RedactFiles / agentpackage.ScanContent to strip host paths,
// personal emails, private corporate hosts/IPs, and internal context tokens.
var lingerPackPIIRules = []piiRule{
	{
		name:        "linger_internal_token",
		pattern:     regexp.MustCompile(`\b(?:mcp_ctx_|cli_ctx_|lmc_|lx_gitcap_|lx_rcomm_)[A-Za-z0-9._-]{8,}\b`),
		replacement: "[REDACTED:linger_internal_token]",
	},
	{
		// Evaluate Windows paths before Unix paths so slash-normalized drive
		// paths like c:/users/alice/.env redact the drive prefix too.
		name:        "host_path_windows",
		findSpans:   findWindowsHostPathSpans,
		replacement: "[REDACTED:host_path]",
	},
	{
		name:        "host_path_unix",
		findSpans:   findUnixHostPathSpans,
		replacement: "[REDACTED:host_path]",
	},
	{
		name:        "email_address",
		pattern:     regexp.MustCompile(`\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b`),
		replacement: "[REDACTED:email]",
	},
	{
		name:        "private_domain",
		pattern:     regexp.MustCompile(`(?i)\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:internal|corp|local|lan|intranet|home\.arpa)\b`),
		replacement: "[REDACTED:private_host]",
	},
	{
		name:        "private_ipv4",
		pattern:     regexp.MustCompile(`\b(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})\b`),
		replacement: "[REDACTED:private_ip]",
	},
}

func (r piiRule) matchSpans(text string) [][2]int {
	if r.findSpans != nil {
		return r.findSpans(text)
	}
	raw := r.pattern.FindAllStringIndex(text, -1)
	if len(raw) == 0 {
		return nil
	}
	spans := make([][2]int, len(raw))
	for i, loc := range raw {
		spans[i] = [2]int{loc[0], loc[1]}
	}
	return spans
}

func replaceSpans(text string, spans [][2]int, replacement string) string {
	var sb strings.Builder
	sb.Grow(len(text))
	cursor := 0
	for _, sp := range spans {
		if sp[0] < cursor {
			continue
		}
		sb.WriteString(text[cursor:sp[0]])
		sb.WriteString(replacement)
		cursor = sp[1]
	}
	sb.WriteString(text[cursor:])
	return sb.String()
}

func findWindowsHostPathSpans(text string) [][2]int {
	raw := windowsHostPathPattern.FindAllStringIndex(text, -1)
	if len(raw) == 0 {
		return nil
	}
	spans := make([][2]int, 0, len(raw))
	for _, loc := range raw {
		start, end := loc[0], loc[1]
		if hasFileSchemePrefix(text[start:end]) {
			if start > 0 && isASCIILetterOrDigit(text[start-1]) {
				continue
			}
			spans = append(spans, [2]int{start, end})
			continue
		}
		if start > 0 && isWindowsDriveBoundaryBlocker(text[start-1]) {
			continue
		}
		spans = append(spans, [2]int{start, end})
	}
	return spans
}

func findUnixHostPathSpans(text string) [][2]int {
	raw := unixHostPathPattern.FindAllStringIndex(text, -1)
	if len(raw) == 0 {
		return nil
	}
	var webSpans [][]int
	webSpansComputed := false
	spans := make([][2]int, 0, len(raw))
	for _, loc := range raw {
		start, end := loc[0], loc[1]
		match := text[start:end]
		if hasFileSchemePrefix(match) {
			if start > 0 && isASCIILetterOrDigit(text[start-1]) {
				continue
			}
			spans = append(spans, [2]int{start, end})
			continue
		}
		if !webSpansComputed {
			webSpans = webURLPattern.FindAllStringIndex(text, -1)
			webSpansComputed = true
		}
		if offsetInSpans(start, webSpans) {
			continue
		}
		if start > 0 {
			prev := text[start-1]
			if isUnixPathContinuationByte(prev) {
				continue
			}
			// Skip non-file URL authorities like ssh://users/alice or redis://home/0
			// where "users"/"home" is the host rather than a local filesystem path.
			if prev == ':' && strings.HasPrefix(match, "//") {
				continue
			}
			// Defer c:/users/... to host_path_windows so ScanPack does not emit a
			// duplicate host_path_unix finding for Windows drive paths.
			if prev == ':' && hasUsersPathPrefix(match) && isWindowsDrivePrefix(text, start) {
				continue
			}
		}
		spans = append(spans, [2]int{start, end})
	}
	return spans
}

func hasFileSchemePrefix(s string) bool {
	return len(s) >= len("file://") && strings.EqualFold(s[:len("file://")], "file://")
}

func hasUsersPathPrefix(s string) bool {
	trimmed := strings.TrimLeft(s, "/")
	return len(trimmed) >= len("users/") && strings.EqualFold(trimmed[:len("users/")], "users/")
}

func offsetInSpans(offset int, spans [][]int) bool {
	for _, sp := range spans {
		if offset >= sp[0] && offset < sp[1] {
			return true
		}
	}
	return false
}

func isASCIILetter(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func isASCIILetterOrDigit(b byte) bool {
	return isASCIILetter(b) || (b >= '0' && b <= '9')
}

func isWindowsDriveBoundaryBlocker(b byte) bool {
	return isASCIILetterOrDigit(b) || b == '.' || b == '_' || b == '-'
}

func isUnixPathContinuationByte(b byte) bool {
	return isWindowsDriveBoundaryBlocker(b) || b == '/' || b == '\\'
}

func isWindowsDrivePrefix(text string, slashIdx int) bool {
	if slashIdx < 2 || text[slashIdx-1] != ':' || !isASCIILetter(text[slashIdx-2]) {
		return false
	}
	return slashIdx == 2 || !isWindowsDriveBoundaryBlocker(text[slashIdx-3])
}

// RedactionEntry summarizes sanitized spans in one declarative field without
// ever echoing raw secrets or private values.
type RedactionEntry struct {
	FieldPath string   `json:"field_path"`
	Rules     []string `json:"rules"`
	Count     int      `json:"count"`
}

// RedactionSummary provides a transparent export diff preview showing how many
// sensitive spans were stripped across which fields.
type RedactionSummary struct {
	RedactedFieldsCount int              `json:"redacted_fields_count"`
	TotalRedactions     int              `json:"total_redactions"`
	Entries             []RedactionEntry `json:"entries"`
}

// ResidualFinding describes a secret or private identifier detected during
// verification or inspection without echoing the raw secret text.
type ResidualFinding struct {
	FieldPath string `json:"field_path"`
	Rule      string `json:"rule"`
	Line      int    `json:"line,omitempty"`
}

// SanitizePack runs mandatory offline redaction over every human-authored text
// field in pack (reusing agentpackage.RedactFiles plus LingerPack PII/path
// rules) and then executes a fail-closed second-pass zero-secret verification
// across the serialized document.
func SanitizePack(in Pack) (Pack, RedactionSummary, error) {
	out := clonePack(in)
	summary := RedactionSummary{Entries: []RedactionEntry{}}

	apply := func(fieldPath string, target *string) {
		if target == nil || *target == "" {
			return
		}
		sanitized, entry := redactFieldString(fieldPath, *target)
		*target = sanitized
		if entry.Count > 0 {
			summary.Entries = append(summary.Entries, entry)
			summary.TotalRedactions += entry.Count
		}
	}

	apply("name", &out.Name)
	apply("description", &out.Description)
	apply("author_label", &out.AuthorLabel)
	apply("persona.display_name", &out.Persona.DisplayName)
	apply("persona.role_summary", &out.Persona.RoleSummary)
	apply("persona.system_prompt", &out.Persona.SystemPrompt)
	apply("persona.model_hint", &out.Persona.ModelHint)

	for i := range out.FillInTemplates {
		apply(fmt.Sprintf("fill_in_templates[%d].title", i), &out.FillInTemplates[i].Title)
		apply(fmt.Sprintf("fill_in_templates[%d].body", i), &out.FillInTemplates[i].Body)
	}
	if out.RulesTemplate != nil {
		out.RulesTemplate.Enabled = false
		apply("rules_template.instructions", &out.RulesTemplate.Instructions)
	}
	for i := range out.SampleChecks {
		apply(fmt.Sprintf("sample_checks[%d].name", i), &out.SampleChecks[i].Name)
		apply(fmt.Sprintf("sample_checks[%d].input", i), &out.SampleChecks[i].Input)
		for j := range out.SampleChecks[i].ExpectedContains {
			apply(fmt.Sprintf("sample_checks[%d].expected_contains[%d]", i, j), &out.SampleChecks[i].ExpectedContains[j])
		}
		for j := range out.SampleChecks[i].ForbiddenContains {
			apply(fmt.Sprintf("sample_checks[%d].forbidden_contains[%d]", i, j), &out.SampleChecks[i].ForbiddenContains[j])
		}
	}

	summary.RedactedFieldsCount = len(summary.Entries)
	out.VerificationSeal.RedactedFieldsCount = summary.RedactedFieldsCount
	out.VerificationSeal.ZeroSecretsVerified = false

	// Mandatory second-pass verification across the full serialized JSON.
	findings, err := VerifyZeroSecrets(out)
	if err != nil {
		return Pack{}, summary, err
	}
	if len(findings) > 0 {
		return Pack{}, summary, fmt.Errorf("%w: %d residual findings (first: %s/%s)", ErrResidualSecretDetected, len(findings), findings[0].FieldPath, findings[0].Rule)
	}
	out.VerificationSeal.ZeroSecretsVerified = true
	return out, summary, nil
}

func redactFieldString(fieldPath, value string) (string, RedactionEntry) {
	ruleSet := make(map[string]struct{})
	totalCount := 0

	// Stage 1: reuse TeamHub's shared agentpackage secret redactor (handles
	// PEM keys, vendor API keys, JWTs, URL credentials, th_* tokens, Base64 &
	// percent-encoded evasions).
	redactedMap, items := agentpackage.RedactFiles(map[string][]byte{fieldPath + ".txt": []byte(value)})
	cur := string(redactedMap[fieldPath+".txt"])
	for _, it := range items {
		ruleSet[it.Rule] = struct{}{}
		totalCount += it.Count
	}

	// Stage 2: LingerPack-specific host paths, emails, private hosts/IPs, and
	// internal daemon/gateway context tokens.
	for _, rule := range lingerPackPIIRules {
		spans := rule.matchSpans(cur)
		if len(spans) == 0 {
			continue
		}
		cur = replaceSpans(cur, spans, rule.replacement)
		ruleSet[rule.name] = struct{}{}
		totalCount += len(spans)
	}

	rules := make([]string, 0, len(ruleSet))
	for r := range ruleSet {
		rules = append(rules, r)
	}
	slices.Sort(rules)

	return cur, RedactionEntry{
		FieldPath: fieldPath,
		Rules:     rules,
		Count:     totalCount,
	}
}

// ScanPack audits every decoded string field inside pack using both
// agentpackage.ScanContent and LingerPack's PII/path/token rules. Scanning
// decoded fields defeats JSON escape evasions (such as \\ in Windows paths,
// \uXXXX Unicode escapes, and \n-escaped multiline PEM private keys).
func ScanPack(pack Pack) []ResidualFinding {
	findings := make([]ResidualFinding, 0)
	scanField := func(fieldPath, value string) {
		if value == "" {
			return
		}
		for _, f := range agentpackage.ScanContent(fieldPath, value) {
			findings = append(findings, ResidualFinding{
				FieldPath: fieldPath,
				Rule:      f.Rule,
				Line:      f.Line,
			})
		}
		for _, rule := range lingerPackPIIRules {
			if len(rule.matchSpans(value)) > 0 {
				findings = append(findings, ResidualFinding{
					FieldPath: fieldPath,
					Rule:      rule.name,
				})
			}
		}
	}

	scanField("pack_id", pack.PackID)
	scanField("name", pack.Name)
	scanField("description", pack.Description)
	scanField("author_label", pack.AuthorLabel)
	scanField("persona.display_name", pack.Persona.DisplayName)
	scanField("persona.role_summary", pack.Persona.RoleSummary)
	scanField("persona.system_prompt", pack.Persona.SystemPrompt)
	scanField("persona.avatar_key", pack.Persona.AvatarKey)
	scanField("persona.model_hint", pack.Persona.ModelHint)
	for i, tpl := range pack.FillInTemplates {
		scanField(fmt.Sprintf("fill_in_templates[%d].id", i), tpl.ID)
		scanField(fmt.Sprintf("fill_in_templates[%d].title", i), tpl.Title)
		scanField(fmt.Sprintf("fill_in_templates[%d].body", i), tpl.Body)
	}
	for i, ref := range pack.SkillRefs {
		scanField(fmt.Sprintf("skill_refs[%d].skill_slug", i), ref.SkillSlug)
		scanField(fmt.Sprintf("skill_refs[%d].semver_range", i), ref.SemverRange)
	}
	if pack.RulesTemplate != nil {
		scanField("rules_template.instructions", pack.RulesTemplate.Instructions)
	}
	for i, chk := range pack.SampleChecks {
		scanField(fmt.Sprintf("sample_checks[%d].name", i), chk.Name)
		scanField(fmt.Sprintf("sample_checks[%d].input", i), chk.Input)
		for j, term := range chk.ExpectedContains {
			scanField(fmt.Sprintf("sample_checks[%d].expected_contains[%d]", i, j), term)
		}
		for j, term := range chk.ForbiddenContains {
			scanField(fmt.Sprintf("sample_checks[%d].forbidden_contains[%d]", i, j), term)
		}
	}
	return findings
}

// VerifyZeroSecrets runs a full secret and PII audit over pack (both decoded
// field-by-field and over its canonical JSON serialization) and returns any
// residual findings.
func VerifyZeroSecrets(pack Pack) ([]ResidualFinding, error) {
	findings := ScanPack(pack)
	encoded, err := json.MarshalIndent(pack, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("marshal lingerpack for secret scan: %w", err)
	}
	findings = append(findings, ScanPackJSON(encoded)...)
	return findings, nil
}

// ScanPackJSON audits raw serialized .lingerpack.json bytes using both
// agentpackage.ScanContent and LingerPack's PII/path/token rules.
func ScanPackJSON(raw []byte) []ResidualFinding {
	text := string(raw)
	findings := make([]ResidualFinding, 0)

	for _, f := range agentpackage.ScanContent("pack.lingerpack.json", text) {
		findings = append(findings, ResidualFinding{
			FieldPath: f.File,
			Rule:      f.Rule,
			Line:      f.Line,
		})
	}
	for _, rule := range lingerPackPIIRules {
		if len(rule.matchSpans(text)) > 0 {
			findings = append(findings, ResidualFinding{
				FieldPath: "pack.lingerpack.json",
				Rule:      rule.name,
			})
		}
	}
	return findings
}

func clonePack(in Pack) Pack {
	out := in
	out.FillInTemplates = slices.Clone(in.FillInTemplates)
	out.SkillRefs = slices.Clone(in.SkillRefs)
	if in.RulesTemplate != nil {
		cp := *in.RulesTemplate
		if in.RulesTemplate.MoveToProcessed != nil {
			v := *in.RulesTemplate.MoveToProcessed
			cp.MoveToProcessed = &v
		}
		if in.RulesTemplate.AirgapOnly != nil {
			v := *in.RulesTemplate.AirgapOnly
			cp.AirgapOnly = &v
		}
		out.RulesTemplate = &cp
	}
	if in.SampleChecks != nil {
		out.SampleChecks = make([]SampleCheck, len(in.SampleChecks))
		for i, chk := range in.SampleChecks {
			cp := chk
			cp.ExpectedContains = slices.Clone(chk.ExpectedContains)
			cp.ForbiddenContains = slices.Clone(chk.ForbiddenContains)
			out.SampleChecks[i] = cp
		}
	}
	return out
}
