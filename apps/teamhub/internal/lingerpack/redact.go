package lingerpack

import (
	"bytes"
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

var windowsHostPathPattern = regexp.MustCompile(`(?i)(?:file://(?:\[[0-9a-f:.]+\]|[^/\s"'` + "`" + `<>)\],;|{}\[\]?#]*)/*)?[a-z]:[\\/]+users[\\/]+[a-z0-9._-]+(?:[\\/]+[^\s"'` + "`" + `<>)\],;|{}\[\]?#\\/]+)*[\\/]*`)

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
		match := text[start:end]
		if !hasFileSchemePrefix(match) && start > 0 && isURLSchemeChar(text[start-1]) && strings.HasPrefix(match[2:], "//") {
			// Skip non-file URL schemes whose authority is "users" (e.g.
			// https://users/alice or ssh://users/alice) where "s://users/..."
			// would otherwise resemble a drive letter followed by "//".
			continue
		}
		spans = append(spans, [2]int{start, end})
	}
	return spans
}

func findUnixHostPathSpans(text string) [][2]int {
	var webSpans [][2]int
	webSpansComputed := false
	webIdx := 0
	var spans [][2]int

	for i := 0; i < len(text); {
		rel := strings.IndexByte(text[i:], '/')
		if rel < 0 {
			break
		}
		slashStart := i + rel
		rootStart := slashStart
		for rootStart < len(text) && text[rootStart] == '/' {
			rootStart++
		}
		var rootLen int
		switch {
		case hasASCIIFoldPrefix(text[rootStart:], "users/"):
			rootLen = len("users")
		case hasASCIIFoldPrefix(text[rootStart:], "home/"):
			rootLen = len("home")
		default:
			i = rootStart
			continue
		}
		userStart := rootStart + rootLen
		for userStart < len(text) && text[userStart] == '/' {
			userStart++
		}
		userEnd := userStart
		for userEnd < len(text) && isUsernameByte(text[userEnd]) {
			userEnd++
		}
		if userEnd == userStart {
			i = userStart
			continue
		}
		end := scanUnixPathTail(text, userEnd)

		start := slashStart
		fileURI := false
		if fileStart, ok := matchFileURIPrefixBefore(text, slashStart, rootStart); ok {
			if len(spans) == 0 || fileStart >= spans[len(spans)-1][1] {
				start = fileStart
				fileURI = true
			}
		}

		match := text[start:end]
		if fileURI {
			// Defer file://C:/users/... to host_path_windows so ScanPack and
			// ScanPackJSON emit a single finding without a unix duplicate.
			if isWindowsDriveFileURI(match) {
				i = end
				continue
			}
			spans = append(spans, [2]int{start, end})
			i = end
			continue
		}

		if !webSpansComputed {
			webSpans = findWebURLSpans(text)
			webSpansComputed = true
		}
		for webIdx < len(webSpans) && webSpans[webIdx][1] <= start {
			webIdx++
		}
		if webIdx < len(webSpans) && start >= webSpans[webIdx][0] && start < webSpans[webIdx][1] {
			i = end
			continue
		}

		if start > 0 {
			prev := text[start-1]
			// Skip non-file URL authorities like ssh://users/alice or redis://home/0
			// where "users"/"home" is the host rather than a rooted filesystem path.
			if prev == ':' && strings.HasPrefix(match, "//") && !strings.HasPrefix(match, "///") {
				i = end
				continue
			}
			// Defer Windows drive paths like c:/users/... and file:///C:/users/...
			// to host_path_windows so ScanPack does not emit a duplicate finding.
			if prev == ':' && hasUsersPathPrefix(match) && isWindowsDriveMatchPrefix(text, start, match) {
				i = end
				continue
			}
			if !isUnixPathStartAllowed(text, start) {
				i = end
				continue
			}
		}

		spans = append(spans, [2]int{start, end})
		i = end
	}
	return spans
}

// findWebURLSpans locates ordinary web URL spans (scheme + authority including
// IPv6 literals + path), stopping strictly before query/fragment/delimiter
// characters so smuggled host paths like ?next=/Users/... or #/Users/... are
// never exempt from redaction.
func findWebURLSpans(text string) [][2]int {
	var spans [][2]int
	for pos := 0; pos < len(text); {
		rel := strings.Index(text[pos:], "://")
		if rel < 0 {
			break
		}
		sep := pos + rel
		schemeStart, ok := matchWebURLSchemeBefore(text, sep)
		if !ok {
			pos = sep + 3
			continue
		}
		authStart := sep + 3
		end, ok := scanWebURLAuthorityAndPath(text, authStart)
		if !ok {
			pos = authStart
			continue
		}
		spans = append(spans, [2]int{schemeStart, end})
		pos = end
	}
	return spans
}

func matchWebURLSchemeBefore(text string, sep int) (int, bool) {
	for _, scheme := range []string{"https", "http", "wss", "ws"} {
		n := len(scheme)
		if sep < n {
			continue
		}
		start := sep - n
		if !strings.EqualFold(text[start:sep], scheme) {
			continue
		}
		if start > 0 && isWordByte(text[start-1]) {
			return 0, false
		}
		return start, true
	}
	return 0, false
}

func scanWebURLAuthorityAndPath(text string, i int) (int, bool) {
	if i >= len(text) {
		return 0, false
	}
	if text[i] == '[' {
		j := i + 1
		for j < len(text) && isIPv6LiteralByte(text[j]) {
			j++
		}
		if j == i+1 || j >= len(text) || text[j] != ']' {
			return 0, false
		}
		i = j + 1
	} else {
		hostStart := i
		for i < len(text) && text[i] != '/' && text[i] != ':' && !isPathEndDelimiter(text[i]) {
			i++
		}
		if i == hostStart {
			return 0, false
		}
	}
	if i < len(text) && text[i] == ':' {
		p := i + 1
		for p < len(text) && text[p] >= '0' && text[p] <= '9' {
			p++
		}
		if p > i+1 {
			i = p
		}
	}
	if i < len(text) && text[i] == '/' {
		i++
		for i < len(text) && !isPathEndDelimiter(text[i]) {
			i++
		}
	}
	return i, true
}

func scanUnixPathTail(text string, pos int) int {
	for pos < len(text) && text[pos] == '/' {
		pos++
		for pos < len(text) && text[pos] != '/' && !isPathEndDelimiter(text[pos]) {
			pos++
		}
	}
	return pos
}

func matchFileURIPrefixBefore(text string, slashStart, rootStart int) (int, bool) {
	// Empty-authority file:///users/... has >=3 slashes starting at slashStart.
	if rootStart-slashStart >= 3 && slashStart >= len("file:") && strings.EqualFold(text[slashStart-len("file:"):slashStart], "file:") {
		return slashStart - len("file:"), true
	}
	// Named or IPv6 authority file://<host>/users/... precedes slashStart.
	authStart := slashStart
	if authStart > 0 && text[authStart-1] == ']' {
		j := authStart - 2
		for j >= 0 && isIPv6LiteralByte(text[j]) {
			j--
		}
		if j >= 0 && text[j] == '[' && j < authStart-2 {
			authStart = j
		}
	} else {
		for authStart > 0 && text[authStart-1] != '/' && !isPathEndDelimiter(text[authStart-1]) {
			authStart--
		}
	}
	if authStart >= len("file://") && strings.EqualFold(text[authStart-len("file://"):authStart], "file://") {
		return authStart - len("file://"), true
	}
	return 0, false
}

func hasASCIIFoldPrefix(s, lowerPrefix string) bool {
	if len(s) < len(lowerPrefix) {
		return false
	}
	for i := range len(lowerPrefix) {
		c := s[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != lowerPrefix[i] {
			return false
		}
	}
	return true
}

func hasFileSchemePrefix(s string) bool {
	return hasASCIIFoldPrefix(s, "file://")
}

func hasUsersPathPrefix(s string) bool {
	return hasASCIIFoldPrefix(strings.TrimLeft(s, "/"), "users/")
}

func isWindowsDriveFileURI(match string) bool {
	rest := match[len("file://"):]
	slash := strings.IndexByte(rest, '/')
	if slash != 2 || !isASCIILetter(rest[0]) || rest[1] != ':' {
		return false
	}
	return hasUsersPathPrefix(rest[slash:])
}

func isWindowsDriveMatchPrefix(text string, slashIdx int, match string) bool {
	if slashIdx < 2 || text[slashIdx-1] != ':' || !isASCIILetter(text[slashIdx-2]) {
		return false
	}
	if slashIdx > 2 && isURLSchemeChar(text[slashIdx-3]) && strings.HasPrefix(match, "//") {
		return false
	}
	return true
}

func isUnixPathStartAllowed(text string, start int) bool {
	tokenStart := start
	for tokenStart > 0 {
		b := text[tokenStart-1]
		if isUnixTokenDelimiter(b) {
			break
		}
		if b == ':' && !(tokenStart+1 < len(text) && text[tokenStart] == '/' && text[tokenStart+1] == '/') {
			break
		}
		tokenStart--
	}
	if tokenStart == start {
		return true
	}
	prefix := text[tokenStart:start]
	if prefix[0] == '/' {
		return true
	}
	// Literal escape sequences like \n/users/... or \t/home/... in plain text
	// are line/tab delimiters, not relative directory names.
	if tokenStart > 0 && text[tokenStart-1] == '\\' && len(prefix) == 1 && (prefix[0] == 'n' || prefix[0] == 'r' || prefix[0] == 't') {
		return true
	}
	return strings.Contains(prefix, "://")
}

func isASCIILetter(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func isASCIILetterOrDigit(b byte) bool {
	return isASCIILetter(b) || (b >= '0' && b <= '9')
}

func isWordByte(b byte) bool {
	return isASCIILetterOrDigit(b) || b == '_'
}

func isUsernameByte(b byte) bool {
	return isASCIILetterOrDigit(b) || b == '.' || b == '_' || b == '-'
}

func isIPv6LiteralByte(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F') || b == ':' || b == '.'
}

func isURLSchemeChar(b byte) bool {
	return isASCIILetterOrDigit(b) || b == '+' || b == '.' || b == '-'
}

func isPathEndDelimiter(b byte) bool {
	switch b {
	case ' ', '\t', '\n', '\r', '\v', '\f',
		'"', '\'', '`',
		'<', '>', ')', ']', ',', ';', '|', '{', '}', '[', '?', '#':
		return true
	default:
		return false
	}
}

func isUnixTokenDelimiter(b byte) bool {
	return isPathEndDelimiter(b) || b == '(' || b == '=' || b == '\\'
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

// ScanPackJSON audits raw serialized .lingerpack.json bytes (plus decoded JSON
// string tokens when valid JSON is present) using both agentpackage.ScanContent
// and LingerPack's PII/path/token rules.
func ScanPackJSON(raw []byte) []ResidualFinding {
	text := string(raw)
	findings := make([]ResidualFinding, 0)
	seenRules := make(map[string]struct{})

	scanText := func(candidate string) {
		if candidate == "" {
			return
		}
		for _, f := range agentpackage.ScanContent("pack.lingerpack.json", candidate) {
			if _, dup := seenRules[f.Rule]; dup {
				continue
			}
			seenRules[f.Rule] = struct{}{}
			findings = append(findings, ResidualFinding{
				FieldPath: f.File,
				Rule:      f.Rule,
				Line:      f.Line,
			})
		}
		for _, rule := range lingerPackPIIRules {
			if _, dup := seenRules[rule.name]; dup {
				continue
			}
			if len(rule.matchSpans(candidate)) > 0 {
				seenRules[rule.name] = struct{}{}
				findings = append(findings, ResidualFinding{
					FieldPath: "pack.lingerpack.json",
					Rule:      rule.name,
				})
			}
		}
	}

	scanText(text)
	if decoded := extractJSONStringText(raw); decoded != "" && decoded != text {
		scanText(decoded)
	}
	return findings
}

func extractJSONStringText(raw []byte) string {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var sb strings.Builder
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		s, ok := tok.(string)
		if !ok || s == "" {
			continue
		}
		if sb.Len() > 0 {
			sb.WriteString("\n\n")
		}
		sb.WriteString(s)
	}
	return sb.String()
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
