package webhook

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxWhereRules         = 32
	maxPickPaths          = 64
	maxPathDepth          = 8
	maxPathLength         = 128
	maxSubjectRunes       = 256
	maxWhereValuesLen     = 64
	maxWhereValueRunes    = 512
	maxPayloadJSONDepth   = 64
	maxSummaryStringRunes = 512
	maxSummaryArrayItems  = 16
)

var (
	pathSegmentPattern        = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	secretBearerInlinePattern = regexp.MustCompile(`(?i)(?:^|[^a-z0-9_])bearer[ \t]+[a-z0-9._~+/=-]{8,}`)
	secretBasicAuthPattern    = regexp.MustCompile(`(?i)(?:^|[^a-z0-9_])basic[ \t]+([A-Za-z0-9+/]{4,}={0,2})(?:$|[^A-Za-z0-9+/=])`)
	secretAWSAKIAPattern      = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])akia[a-z0-9_-]{8,}`)
	secretAWSTempKeyPattern   = regexp.MustCompile(`(?:^|[^A-Za-z0-9])(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}(?:$|[^A-Za-z0-9])`)
	secretGitHubTokenPattern  = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[a-z0-9_]{6,}`)
	secretOpenAIKeyPattern    = regexp.MustCompile(`(?i)(?:^|[^a-z0-9_-])sk-(?:proj-|ant-|live-|test-)?[a-z0-9_-]{8,}`)
	secretStripeKeyPattern    = regexp.MustCompile(`(?i)(?:^|[^a-z0-9_])(?:sk|rk)_(?:live|test)_[a-z0-9_]{6,}`)
	secretPEMPrivatePattern   = regexp.MustCompile(`(?i)-----begin [a-z0-9 -]*private key(?: block)?-----`)
	secretWebhookIDPattern    = regexp.MustCompile(`(?i)\bwh_[0-9a-f]{16,32}\b`)
	secretIngestPathPattern   = regexp.MustCompile(`(?i)/hooks/v1/[^\s"'<>)}\]]+`)
	secretWebhookSecPattern   = regexp.MustCompile(`(?i)\bwhsec_[A-Za-z0-9+/=_-]{6,}`)
)

// NormalizeFilterConfig validates and canonicalizes a webhook endpoint's
// declarative where/pick/subject_from configuration.
func NormalizeFilterConfig(cfg FilterConfig) (FilterConfig, error) {
	if len(cfg.Where) > maxWhereRules || len(cfg.Pick) > maxPickPaths {
		return FilterConfig{}, ErrInvalid
	}
	out := FilterConfig{}
	if len(cfg.Where) > 0 {
		out.Where = make([]WhereRule, 0, len(cfg.Where))
		for _, rule := range cfg.Where {
			path, err := normalizeFilterPath(rule.Path)
			if err != nil {
				return FilterConfig{}, err
			}
			if headerName, isHeader := parseHeaderFilterPath(path); isHeader {
				if headerName == "" || strings.Contains(headerName, ".") {
					return FilterConfig{}, ErrInvalid
				}
				path = "headers." + headerName
			}
			op, err := normalizeWhereOp(rule.Op)
			if err != nil {
				return FilterConfig{}, err
			}
			normalized := WhereRule{Path: path, Op: op}
			switch op {
			case "exists", "not_exists":
				if rule.Value != nil || len(rule.Values) > 0 {
					return FilterConfig{}, ErrInvalid
				}
			case "in":
				if rule.Value != nil || len(rule.Values) == 0 || len(rule.Values) > maxWhereValuesLen {
					return FilterConfig{}, ErrInvalid
				}
				vals := make([]any, 0, len(rule.Values))
				for _, item := range rule.Values {
					if !validWhereScalar(item) {
						return FilterConfig{}, ErrInvalid
					}
					vals = append(vals, item)
				}
				normalized.Values = vals
			case "eq", "neq", "contains":
				if rule.Value == nil || len(rule.Values) > 0 || !validWhereScalar(rule.Value) {
					return FilterConfig{}, ErrInvalid
				}
				normalized.Value = rule.Value
			}
			out.Where = append(out.Where, normalized)
		}
	}
	if trimmedContains := strings.TrimSpace(cfg.Contains); trimmedContains != "" {
		if !utf8.ValidString(trimmedContains) || strings.ContainsRune(trimmedContains, '\x00') ||
			utf8.RuneCountInString(trimmedContains) > MaxContainsRunes {
			return FilterConfig{}, ErrInvalid
		}
		out.Contains = trimmedContains
	}
	if len(cfg.Pick) > 0 {
		out.Pick = make([]string, 0, len(cfg.Pick))
		for _, rawPath := range cfg.Pick {
			path, err := normalizeFilterPath(rawPath)
			if err != nil {
				return FilterConfig{}, err
			}
			if !slices.Contains(out.Pick, path) {
				out.Pick = append(out.Pick, path)
			}
		}
	}
	if strings.TrimSpace(cfg.SubjectFrom) != "" {
		path, err := normalizeFilterPath(cfg.SubjectFrom)
		if err != nil {
			return FilterConfig{}, err
		}
		out.SubjectFrom = path
	}
	return out, nil
}

func normalizeFilterPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxPathLength {
		return "", ErrInvalid
	}
	segments := strings.Split(trimmed, ".")
	if len(segments) == 0 || len(segments) > maxPathDepth {
		return "", ErrInvalid
	}
	for _, seg := range segments {
		if !pathSegmentPattern.MatchString(seg) {
			return "", ErrInvalid
		}
	}
	return strings.Join(segments, "."), nil
}

func normalizeWhereOp(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "eq", "=":
		return "eq", nil
	case "neq", "!=":
		return "neq", nil
	case "in":
		return "in", nil
	case "contains":
		return "contains", nil
	case "exists":
		return "exists", nil
	case "not_exists", "!exists":
		return "not_exists", nil
	default:
		return "", ErrInvalid
	}
}

// LookupPath traverses a decoded JSON object using a dot-separated path.
// Numeric path segments also index into JSON arrays.
func LookupPath(doc map[string]any, path string) (any, bool) {
	if doc == nil || path == "" || len(path) > maxPathLength {
		return nil, false
	}
	segments := strings.Split(path, ".")
	if len(segments) > maxPathDepth {
		return nil, false
	}
	var current any = doc
	for _, segment := range segments {
		if segment == "" {
			return nil, false
		}
		switch node := current.(type) {
		case map[string]any:
			next, ok := node[segment]
			if !ok {
				return nil, false
			}
			current = next
		case []any:
			idx, err := strconv.Atoi(segment)
			if err != nil || idx < 0 || idx >= len(node) {
				return nil, false
			}
			current = node[idx]
		default:
			return nil, false
		}
	}
	return current, true
}

var strippedExactWebhookHeaders = map[string]bool{
	"authorization":       true,
	"proxy-authorization": true,
	"cookie":              true,
	"set-cookie":          true,
	"x-api-key":           true,
	"x-auth-token":        true,
	"forwarded":           true,
	"via":                 true,
	"true-client-ip":      true,
	"x-real-ip":           true,
}

var strippedWebhookHeaderPrefixes = []string{
	"x-hub-signature",
	"x-signature",
	"x-webhook-secret",
	"x-forwarded-",
	"cf-",
}

// IsStrippedWebhookHeader reports whether an HTTP header name must be hard-stripped
// before exposing headers.* to declarative webhook where filters or dry-run previews.
func IsStrippedWebhookHeader(rawName string) bool {
	name := strings.ToLower(strings.TrimSpace(rawName))
	if name == "" {
		return true
	}
	if strippedExactWebhookHeaders[name] {
		return true
	}
	for _, prefix := range strippedWebhookHeaderPrefixes {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return isSensitivePreviewSegment(name)
}

// SanitizeWebhookHeaders normalizes HTTP header keys to lowercase, hard-strips
// all credential/signature/proxy headers and secret-bearing values, and bounds
// both count and value length.
func SanitizeWebhookHeaders(headers http.Header) map[string]string {
	return sanitizeWebhookHeadersDeterministic(headers)
}

// SanitizeWebhookHeaderMap normalizes and hard-strips a string header map
// (used for inbound requests, stored delivery metadata, and sample headers).
func SanitizeWebhookHeaderMap(raw map[string]string) map[string]string {
	return sanitizeWebhookHeaderMapDeterministic(raw)
}

func sanitizeHeaderValue(raw string) string {
	raw = strings.ToValidUTF8(strings.TrimSpace(raw), "")
	cleaned := strings.Map(func(r rune) rune {
		if r == 0 || r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, raw)
	cleaned = strings.TrimSpace(cleaned)
	if utf8.RuneCountInString(cleaned) > MaxSanitizedHeaderValueRunes {
		cleaned = string([]rune(cleaned)[:MaxSanitizedHeaderValueRunes])
	}
	return cleaned
}

func parseHeaderFilterPath(path string) (string, bool) {
	lower := strings.ToLower(strings.TrimSpace(path))
	if !strings.HasPrefix(lower, "headers.") {
		return "", false
	}
	return strings.TrimPrefix(lower, "headers."), true
}

// MatchContains reports whether the webhook payload (raw body when available,
// otherwise JSON-encoded doc) contains needle case-insensitively.
func MatchContains(rawBody []byte, doc map[string]any, needle string) bool {
	trimmed := strings.TrimSpace(needle)
	if trimmed == "" {
		return true
	}
	lowerNeedle := strings.ToLower(trimmed)
	if len(rawBody) > 0 {
		return strings.Contains(strings.ToLower(string(rawBody)), lowerNeedle)
	}
	if doc == nil {
		return false
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(string(encoded)), lowerNeedle)
}

// MatchWhere reports whether doc satisfies every rule in rules (logical AND).
func MatchWhere(doc map[string]any, rules []WhereRule) bool {
	return MatchWhereWithHeaders(doc, nil, rules)
}

// MatchWhereWithHeaders reports whether (doc, sanitizedHeaders) satisfies every
// rule in rules (logical AND). Rules targeting headers.<name> are evaluated
// strictly against sanitizedHeaders and never fall back to JSON body fields.
func MatchWhereWithHeaders(doc map[string]any, sanitizedHeaders map[string]string, rules []WhereRule) bool {
	safeHeaders := normalizeWhereHeaders(sanitizedHeaders, rules)
	for _, rule := range rules {
		if ok, _ := evalWhereRuleWithHeaders(doc, safeHeaders, rule); !ok {
			return false
		}
	}
	return true
}

// MatchFilters evaluates both declarative where rules (including sanitized
// headers.*) and optional full-text case-insensitive body contains matching.
func MatchFilters(doc map[string]any, rawBody []byte, sanitizedHeaders map[string]string, filters FilterConfig) bool {
	if !MatchWhereWithHeaders(doc, sanitizedHeaders, filters.Where) {
		return false
	}
	return MatchContains(rawBody, doc, filters.Contains)
}

// EvaluateWhere evaluates every rule in rules against doc using the exact same
// semantics as MatchWhere and returns the full list of failing rules with safe,
// concise explanations.
func EvaluateWhere(doc map[string]any, rules []WhereRule) (bool, []WhereRuleFailure) {
	return EvaluateWhereWithHeaders(doc, nil, rules)
}

// EvaluateWhereWithHeaders evaluates every rule in rules against (doc, sanitizedHeaders).
func EvaluateWhereWithHeaders(doc map[string]any, sanitizedHeaders map[string]string, rules []WhereRule) (bool, []WhereRuleFailure) {
	safeHeaders := normalizeWhereHeaders(sanitizedHeaders, rules)
	failures := make([]WhereRuleFailure, 0)
	for index, rule := range rules {
		if ok, reason := evalWhereRuleWithHeaders(doc, safeHeaders, rule); !ok {
			failures = append(failures, WhereRuleFailure{
				RuleIndex: index,
				Path:      rule.Path,
				Op:        rule.Op,
				Reason:    reason,
			})
		}
	}
	return len(failures) == 0, failures
}

func evalWhereRuleWithHeaders(doc map[string]any, sanitizedHeaders map[string]string, rule WhereRule) (bool, string) {
	var (
		val   any
		found bool
	)
	if headerKey, isHeader := parseHeaderFilterPath(rule.Path); isHeader {
		if sanitizedHeaders != nil && !IsStrippedWebhookHeader(headerKey) {
			if hv, ok := sanitizedHeaders[headerKey]; ok {
				val = hv
				found = true
			}
		}
	} else {
		val, found = LookupPath(doc, rule.Path)
	}
	switch rule.Op {
	case "exists":
		if !found {
			return false, "path not found"
		}
		if val == nil {
			return false, "value is null"
		}
		return true, ""
	case "not_exists":
		if found && val != nil {
			return false, "path exists with non-null value"
		}
		return true, ""
	case "eq":
		if !found {
			return false, "path not found"
		}
		if !scalarEqual(val, rule.Value) {
			return false, "value did not equal expected rule value"
		}
		return true, ""
	case "neq":
		if found && scalarEqual(val, rule.Value) {
			return false, "value matched excluded rule value"
		}
		return true, ""
	case "in":
		if !found {
			return false, "path not found"
		}
		if !slices.ContainsFunc(rule.Values, func(candidate any) bool {
			return scalarEqual(val, candidate)
		}) {
			return false, "value not in allowed set"
		}
		return true, ""
	case "contains":
		if !found {
			return false, "path not found"
		}
		if !valueContains(val, rule.Value) {
			return false, "value did not contain expected substring or element"
		}
		return true, ""
	default:
		return false, "unsupported operator"
	}
}

// DecodeCheckPayload decodes a dry-run sample JSON object after enforcing the
// strict size cap and JSON nesting depth guard.
func DecodeCheckPayload(raw []byte) (map[string]any, error) {
	if len(raw) > MaxCheckPayloadBytes {
		return nil, ErrPayloadTooLarge
	}
	return decodeWebhookObject(raw)
}

// ExpandPickedSummary reconstructs nested object paths from flattened dot-path
// keys produced by ApplyPick so stored delivery payload_summary maps can be
// replayed faithfully through LookupPath, EvaluateWhere, ApplyPick, and
// ExtractSubject.
func ExpandPickedSummary(summary map[string]any) map[string]any {
	return expandPickedSummarySafe(summary)
}

// RedactedPreviewValue replaces sensitive fields in dry-run webhook check previews.
const RedactedPreviewValue = "[redacted]"

// EvaluateFilterCheck dry-runs filters against doc using the real where, pick,
// and subject_from evaluation engine without side effects. Both subject_key and
// preview are always redacted regardless of whether pick is configured.
func EvaluateFilterCheck(doc map[string]any, filters FilterConfig) (bool, []WhereRuleFailure, string, map[string]any) {
	return EvaluateFilterCheckWithContext(doc, nil, nil, filters)
}

// EvaluateFilterCheckWithContext dry-runs filters (including headers.* and
// full-text contains) against (doc, rawBody, sanitizedHeaders) without side
// effects. Both subject_key and preview are always recursively redacted.
func EvaluateFilterCheckWithContext(
	doc map[string]any,
	rawBody []byte,
	sanitizedHeaders map[string]string,
	filters FilterConfig,
) (bool, []WhereRuleFailure, string, map[string]any) {
	safeHeaders := SanitizeWebhookHeaderMap(sanitizedHeaders)
	matched, failures := EvaluateWhereWithHeaders(doc, safeHeaders, filters.Where)
	if strings.TrimSpace(filters.Contains) != "" && !MatchContains(rawBody, doc, filters.Contains) {
		matched = false
		failures = append(failures, WhereRuleFailure{
			RuleIndex: len(filters.Where),
			Path:      "$body",
			Op:        "contains",
			Reason:    "payload body did not contain expected substring",
		})
	}
	var subject string
	if strings.TrimSpace(filters.SubjectFrom) != "" && doc != nil {
		if isSensitivePreviewKey(filters.SubjectFrom) {
			if ExtractSubject(doc, filters.SubjectFrom) != "" {
				subject = RedactedPreviewValue
			}
		} else {
			subject = extractRedactedSubject(doc, RedactPreviewMap(doc), filters.SubjectFrom)
		}
	}
	preview := RedactPreviewMap(ApplyPick(doc, filters.Pick))
	return matched, failures, subject, preview
}

// RedactSubjectKey redacts a dry-run subject_key whenever any source path
// targets a sensitive key segment or the value itself carries secret or
// webhook ID material.
func RedactSubjectKey(subject string, subjectFromPaths ...string) string {
	if subject == RedactedPreviewValue {
		return RedactedPreviewValue
	}
	if strings.TrimSpace(subject) == "" {
		return ""
	}
	for _, path := range subjectFromPaths {
		if strings.TrimSpace(path) != "" && isSensitivePreviewKey(path) {
			return RedactedPreviewValue
		}
	}
	if containsAnyRedactedMaterial(sanitizeWebhookString(subject), false) {
		return RedactedPreviewValue
	}
	return subject
}

func extractRedactedSubject(doc, redactedDoc map[string]any, subjectFrom string) string {
	if strings.TrimSpace(subjectFrom) == "" || doc == nil {
		return ""
	}
	if isSensitivePreviewKey(subjectFrom) {
		if ExtractSubject(doc, subjectFrom) == "" {
			return ""
		}
		return RedactedPreviewValue
	}
	subject := ExtractSubject(redactedDoc, subjectFrom)
	return RedactSubjectKey(subject, subjectFrom)
}

// IsSensitivePreviewKey reports whether a dot-separated field path or header
// name references sensitive secret or credential material.
func IsSensitivePreviewKey(key string) bool {
	return isSensitivePreviewKey(key)
}

// extractSafeSubject extracts subject_from for inbound webhook routing and
// summaries while stripping sensitive paths (such as auth/token/secret/password/
// cookie/authorization/api_key) and any secret-bearing or real webhook ID values.
func extractSafeSubject(doc map[string]any, subjectFrom, realHookID string) string {
	if strings.TrimSpace(subjectFrom) == "" || doc == nil {
		return ""
	}
	if isSensitivePreviewKey(subjectFrom) {
		return ""
	}
	subject := ExtractSubject(doc, subjectFrom)
	if subject == "" {
		return ""
	}
	if RedactAgentText(subject, realHookID) == RedactedPreviewValue {
		return ""
	}
	return subject
}

// RedactPreviewMap recursively redacts sensitive keys, secret-bearing map key
// names (at any nesting depth or flattened dot-path segment), and secret-like
// string values before returning a preview or summary to an Agent caller.
func RedactPreviewMap(m map[string]any) map[string]any {
	if len(m) == 0 {
		return map[string]any{}
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		safeKey := RedactAgentText(k)
		if isSensitivePreviewKey(k) || safeKey != k {
			out[safeKey] = RedactedPreviewValue
			continue
		}
		redactedVal := redactPreviewValue(v)
		if existing, exists := out[safeKey]; exists && existing == RedactedPreviewValue {
			continue
		}
		out[safeKey] = redactedVal
	}
	return out
}

func redactPreviewValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		return RedactPreviewMap(x)
	case []any:
		out := make([]any, len(x))
		for i, elem := range x {
			out[i] = redactPreviewValue(elem)
		}
		return out
	case string:
		if x == RedactedPreviewValue {
			return RedactedPreviewValue
		}
		cleaned := sanitizeWebhookString(x)
		if containsAnyRedactedMaterial(cleaned, true) {
			return RedactedPreviewValue
		}
		return x
	default:
		return v
	}
}

func containsSecretMaterial(raw string) bool {
	trimmed := strings.TrimSpace(sanitizeWebhookString(raw))
	if trimmed == "" {
		return false
	}
	foldedTrimmed, hasLongS, hasKelvin, hasDottedI := foldForPrefilter(trimmed)
	matched, hints := containsSecretMaterialCandidateWithFolded(trimmed, foldedTrimmed, hasLongS, hasKelvin, hasDottedI, false)
	if matched {
		return true
	}
	normRaw := normalizeObfuscatedMaterialPreSanitized(trimmed)
	if containsIngestPathCompact(normRaw) {
		return true
	}
	normalized := strings.TrimSpace(normRaw)
	base := trimmed
	baseHints := hints
	if normalized != "" && normalized != trimmed {
		foldedNorm, normLongS, normKelvin, normDottedI := foldForPrefilter(normalized)
		normMatched, normHints := containsSecretMaterialCandidateWithFolded(normalized, foldedNorm, normLongS, normKelvin, normDottedI, false)
		if normMatched {
			return true
		}
		if hasValidPercentEscape(normalized) && containsIngestPathMaterial(normalized) {
			return true
		}
		base = normalized
		baseHints = normHints
	}
	if base != "" && needsSpacedCandidateCheckFromHints(base, baseHints) {
		spaced := strings.TrimSpace(normalizeWhitespaceToSpace(base))
		if spaced != "" && spaced != base && spaced != trimmed {
			foldedSpaced, spLongS, spKelvin, spDottedI := foldForPrefilter(spaced)
			if spMatched, _ := containsSecretMaterialCandidateWithFolded(spaced, foldedSpaced, spLongS, spKelvin, spDottedI, false); spMatched {
				return true
			}
			if hasValidPercentEscape(spaced) && containsIngestPathMaterial(spaced) {
				return true
			}
		}
	}
	return false
}

func containsSecretMaterialCandidate(trimmed string) bool {
	folded, hasLongS, hasKelvin, hasDottedI := foldForPrefilter(trimmed)
	matched, _ := containsSecretMaterialCandidateWithFolded(trimmed, folded, hasLongS, hasKelvin, hasDottedI, true)
	return matched
}

func containsBasicAuthMaterial(trimmed string) bool {
	folded, hasLongS, hasKelvin, _ := foldForPrefilter(trimmed)
	matched, _, _ := containsBasicAuthMaterialFolded(trimmed, folded, hasLongS || hasKelvin)
	return matched
}

func decodesToBasicCredentials(token string) bool {
	if len(token) < 4 {
		return false
	}
	var enc *base64.Encoding
	if strings.IndexByte(token, '=') >= 0 || len(token)%4 == 0 {
		enc = base64.StdEncoding
	} else {
		enc = base64.RawStdEncoding
	}
	var decoded []byte
	var err error
	if len(token) <= 128 {
		var srcBuf [128]byte
		var dstBuf [128]byte
		copy(srcBuf[:len(token)], token)
		n, decErr := enc.Decode(dstBuf[:], srcBuf[:len(token)])
		decoded, err = dstBuf[:n], decErr
	} else {
		decoded, err = enc.DecodeString(token)
	}
	if err != nil || len(decoded) < 3 || bytes.IndexByte(decoded, ':') < 0 || !utf8.Valid(decoded) {
		return false
	}
	for _, b := range decoded {
		if b < 0x20 || b == 0x7f {
			return false
		}
	}
	return true
}

func isLikelyOpaqueBasicToken(token string) bool {
	if len(token) < 8 {
		return false
	}
	if strings.ContainsAny(token, "+/=") {
		return true
	}
	hasLower, hasUpper, hasDigit := false, false, false
	for _, r := range token {
		switch {
		case r >= 'a' && r <= 'z':
			hasLower = true
		case r >= 'A' && r <= 'Z':
			hasUpper = true
		case r >= '0' && r <= '9':
			hasDigit = true
		}
	}
	return (hasDigit && (hasLower || hasUpper)) || (hasLower && hasUpper)
}

// RedactSensitiveToken replaces value with RedactedPreviewValue whenever it
// contains the non-empty secretToken (such as a real inbound webhook ID).
func RedactSensitiveToken(value, secretToken string) string {
	if value == RedactedPreviewValue {
		return RedactedPreviewValue
	}
	if containsNormalizedToken(value, secretToken) {
		return RedactedPreviewValue
	}
	return value
}

// RedactAgentText redacts any secret material, ingest path, webhook signing
// secret, or real webhook endpoint ID from arbitrary Agent-visible string
// fields (such as webhook check notes, failed rule paths, and endpoint names).
func RedactAgentText(value string, extraSecretTokens ...string) string {
	if value == "" {
		return ""
	}
	if value == RedactedPreviewValue {
		return RedactedPreviewValue
	}
	cleaned := strings.ToValidUTF8(value, "")
	cleaned = strings.ReplaceAll(cleaned, "\x00", "")
	for _, token := range extraSecretTokens {
		if containsNormalizedToken(cleaned, token) {
			return RedactedPreviewValue
		}
	}
	if containsAnyRedactedMaterial(cleaned, true) {
		return RedactedPreviewValue
	}
	return cleaned
}

// RedactSensitiveTokenInMap recursively replaces any map key name or string
// value inside m that contains secretToken (case-insensitively) or secret
// material with RedactedPreviewValue.
func RedactSensitiveTokenInMap(m map[string]any, secretToken string) map[string]any {
	if len(m) == 0 {
		return m
	}
	tok := prepareSecretToken(secretToken)
	return redactSensitiveTokenMapPrepared(m, tok)
}

func redactSensitiveTokenMapPrepared(m map[string]any, tok preparedSecretToken) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		safeKey := redactAgentTextPrepared(k, tok)
		if safeKey != k {
			out[safeKey] = RedactedPreviewValue
			continue
		}
		redactedVal := redactSensitiveTokenValuePrepared(v, tok)
		if existing, exists := out[safeKey]; exists && existing == RedactedPreviewValue {
			continue
		}
		out[safeKey] = redactedVal
	}
	return out
}

func redactSensitiveTokenValuePrepared(v any, tok preparedSecretToken) any {
	switch x := v.(type) {
	case map[string]any:
		return redactSensitiveTokenMapPrepared(x, tok)
	case []any:
		out := make([]any, len(x))
		for i, elem := range x {
			out[i] = redactSensitiveTokenValuePrepared(elem, tok)
		}
		return out
	case string:
		return redactAgentTextPrepared(x, tok)
	default:
		return v
	}
}

func isSensitivePreviewKey(key string) bool {
	for _, rawSegment := range strings.Split(key, ".") {
		if isSensitivePreviewSegment(rawSegment) {
			return true
		}
	}
	return false
}

func isSensitivePreviewSegment(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	lower := strings.ToLower(trimmed)
	for _, substr := range []string{
		"secret",
		"password",
		"passwd",
		"passphrase",
		"authorization",
		"cookie",
		"signature",
		"apikey",
		"api_key",
		"api-key",
		"ingest_path",
		"ingest_url",
		"callback_url",
		"webhook_url",
		"private_key",
		"private-key",
		"access_key",
		"access-key",
		"credential",
		"x-hub-sig",
	} {
		if strings.Contains(lower, substr) {
			return true
		}
	}
	words := splitIdentifierWords(trimmed)
	for i, w := range words {
		switch w {
		case "secret", "secrets", "password", "passwd", "passphrase", "pwd",
			"authorization", "auth", "cookie", "cookies",
			"token", "tokens", "signature", "signatures",
			"credential", "credentials", "bearer", "jwt":
			return true
		}
		if i+1 < len(words) {
			next := words[i+1]
			if (w == "api" || w == "private" || w == "access" || w == "signing" || w == "encryption") && next == "key" {
				return true
			}
			if (w == "ingest" && (next == "path" || next == "url")) ||
				((w == "callback" || w == "webhook") && next == "url") {
				return true
			}
		}
	}
	return false
}

func splitIdentifierWords(s string) []string {
	var words []string
	var cur []rune
	flush := func() {
		if len(cur) > 0 {
			words = append(words, strings.ToLower(string(cur)))
			cur = cur[:0]
		}
	}
	runes := []rune(s)
	for i, r := range runes {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			flush()
			continue
		}
		if len(cur) > 0 && unicode.IsUpper(r) {
			prev := runes[i-1]
			nextLower := i+1 < len(runes) && unicode.IsLower(runes[i+1])
			if unicode.IsLower(prev) || unicode.IsDigit(prev) || (unicode.IsUpper(prev) && nextLower) {
				flush()
			}
		}
		cur = append(cur, r)
	}
	flush()
	return words
}

func isTruncatedSummaryString(s string) bool {
	return strings.HasSuffix(s, "...") && utf8.RuneCountInString(s) == maxSummaryStringRunes+3
}

func isTruncatedArrayPlaceholder(arr []any) bool {
	if len(arr) != 1 {
		return false
	}
	s, ok := arr[0].(string)
	return ok && s == "[truncated]"
}

func isRuleIndeterminateInSummary(expanded map[string]any, sanitizedHeaders map[string]string, rule WhereRule) bool {
	if _, isHeader := parseHeaderFilterPath(rule.Path); isHeader {
		return isHeaderRuleIndeterminateInSummary(sanitizedHeaders, rule)
	}
	val, found := LookupPath(expanded, rule.Path)
	if !found {
		// Stored webhook_deliveries.payload_summary is always a bounded, potentially
		// pick-projected or array/depth/byte-truncated summary. Absence of a path in
		// the stored summary can never prove the path was absent in the raw payload.
		return true
	}
	switch rule.Op {
	case "exists", "not_exists":
		return false
	case "contains":
		switch v := val.(type) {
		case []any:
			if isTruncatedArrayPlaceholder(v) {
				return true
			}
			if !valueContains(v, rule.Value) && len(v) >= maxSummaryArrayItems {
				return true
			}
		case string:
			if isTruncatedSummaryString(v) {
				prefix := strings.TrimSuffix(v, "...")
				if !valueContains(prefix, rule.Value) {
					return true
				}
			}
		}
	case "eq", "neq", "in":
		if s, ok := val.(string); ok && isTruncatedSummaryString(s) {
			return true
		}
	}
	return false
}

func indeterminateWherePaths(expanded map[string]any, sanitizedHeaders map[string]string, rules []WhereRule) []string {
	if len(rules) == 0 {
		return nil
	}
	paths := make([]string, 0)
	for _, rule := range rules {
		if isRuleIndeterminateInSummary(expanded, sanitizedHeaders, rule) && !slices.Contains(paths, rule.Path) {
			paths = append(paths, rule.Path)
		}
	}
	return paths
}

// ApplyPick projects doc to the requested dot-separated paths when paths is
// non-empty, or returns a bounded copy of doc otherwise. The returned map's
// JSON encoding is bounded to MaxPayloadSummaryBytes.
func ApplyPick(doc map[string]any, paths []string) map[string]any {
	if doc == nil {
		return map[string]any{}
	}
	var result map[string]any
	if len(paths) > 0 {
		result = make(map[string]any, len(paths))
		for _, path := range paths {
			if val, ok := LookupPath(doc, path); ok {
				result[path] = trimValue(val, 0)
			}
		}
	} else {
		result = trimMap(doc, 0)
	}
	return boundSummaryMap(result, MaxPayloadSummaryBytes)
}

// ExtractSubject reads subjectFrom from doc and returns a canonical folding
// subject token, or empty string when absent or non-scalar.
func ExtractSubject(doc map[string]any, subjectFrom string) string {
	if strings.TrimSpace(subjectFrom) == "" || doc == nil {
		return ""
	}
	val, ok := LookupPath(doc, subjectFrom)
	if !ok || val == nil {
		return ""
	}
	raw := scalarToString(val)
	if raw == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(raw))
	count := 0
	for _, r := range strings.TrimSpace(raw) {
		if unicode.IsControl(r) {
			continue
		}
		if unicode.IsSpace(r) {
			b.WriteByte('-')
		} else {
			b.WriteRune(r)
		}
		count++
		if count >= maxSubjectRunes {
			break
		}
	}
	return strings.Trim(b.String(), "-")
}

func scalarEqual(a, b any) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	if equal, handled := scalarEqualNumeric(a, b); handled {
		return equal
	}
	if ab, aok := a.(bool); aok {
		bb, bok := b.(bool)
		return bok && ab == bb
	}
	if as, aok := a.(string); aok {
		bs, bok := b.(string)
		return bok && as == bs
	}
	// Fail closed for non-scalar objects/arrays to avoid expensive fmt.Sprint
	// formatting DoS and string-collision type confusion.
	return false
}

func validWhereScalar(v any) bool {
	switch x := v.(type) {
	case string:
		return utf8.ValidString(x) && !strings.ContainsRune(x, '\x00') && utf8.RuneCountInString(x) <= maxWhereValueRunes
	case bool:
		return true
	case json.Number:
		return isSafeWebhookJSONNumber(x)
	default:
		_, ok := asFloat(v)
		return ok
	}
}

func valueContains(target, needle any) bool {
	if needle == nil || target == nil {
		return false
	}
	switch v := target.(type) {
	case string:
		ns, ok := needle.(string)
		return ok && strings.Contains(v, ns)
	case []any:
		for _, elem := range v {
			if scalarEqual(elem, needle) {
				return true
			}
		}
		return false
	default:
		return false
	}
}

func asFloat(v any) (float64, bool) {
	var f float64
	switch n := v.(type) {
	case float64:
		f = n
	case float32:
		f = float64(n)
	case int:
		f = float64(n)
	case int64:
		f = float64(n)
	case int32:
		f = float64(n)
	case json.Number:
		parsed, err := n.Float64()
		if err != nil {
			return 0, false
		}
		f = parsed
	default:
		return 0, false
	}
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

func scalarToString(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case bool:
		return strconv.FormatBool(x)
	case float64:
		return formatFloatScalarSafe(x)
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case json.Number:
		return formatJSONNumberScalar(x)
	default:
		return ""
	}
}

func trimMap(m map[string]any, depth int) map[string]any {
	return trimMapDeterministic(m, depth)
}

func trimValue(v any, depth int) any {
	switch x := v.(type) {
	case string:
		cleaned := sanitizeWebhookString(x)
		runes := []rune(cleaned)
		if len(runes) > maxSummaryStringRunes {
			return string(runes[:maxSummaryStringRunes]) + "..."
		}
		return cleaned
	case map[string]any:
		return trimMap(x, depth)
	case []any:
		if depth >= 4 {
			return []any{"[truncated]"}
		}
		limit := min(len(x), maxSummaryArrayItems)
		arr := make([]any, 0, limit)
		for i := 0; i < limit; i++ {
			arr = append(arr, trimValue(x[i], depth+1))
		}
		return arr
	default:
		return v
	}
}

func boundSummaryMap(m map[string]any, maxBytes int) map[string]any {
	if maxBytes <= 0 {
		return map[string]any{}
	}
	if encoded, err := json.Marshal(m); err == nil && len(encoded) <= maxBytes {
		return m
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	budget := max(maxBytes-64, 0)
	bounded := make(map[string]any, len(keys))
	for _, k := range keys {
		bounded[k] = m[k]
		encoded, err := json.Marshal(bounded)
		if err != nil || len(encoded) > budget {
			delete(bounded, k)
			bounded["_truncated"] = true
			break
		}
	}
	if encoded, err := json.Marshal(bounded); err != nil || len(encoded) > maxBytes {
		return map[string]any{}
	}
	return bounded
}

func sanitizeWebhookString(raw string) string {
	if !strings.ContainsRune(raw, 0) && utf8.ValidString(raw) {
		return raw
	}
	return strings.ToValidUTF8(strings.ReplaceAll(raw, "\x00", ""), "")
}

func sanitizeWebhookJSONValue(v any) any {
	switch x := v.(type) {
	case string:
		return sanitizeWebhookString(x)
	case json.Number:
		if !isSafeWebhookJSONNumber(x) {
			return nil
		}
		return x
	case map[string]any:
		return sanitizeWebhookJSONMap(x)
	case []any:
		out := make([]any, len(x))
		for i, elem := range x {
			out[i] = sanitizeWebhookJSONValue(elem)
		}
		return out
	default:
		return v
	}
}

func sanitizeWebhookJSONMap(doc map[string]any) map[string]any {
	return sanitizeWebhookJSONMapDeterministic(doc)
}

// decodeWebhookObject decodes a top-level JSON object after enforcing a strict
// maximum nesting depth in O(n) to prevent deeply nested JSON stack/CPU DoS.
// Any NUL bytes or invalid UTF-8 sequences inside decoded JSON strings/keys are
// stripped after signature verification so PostgreSQL text/jsonb writes never
// fail with SQLSTATE 22021 / 22P05.
func decodeWebhookObject(raw []byte) (map[string]any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, ErrPayloadInvalid
	}
	if !withinJSONDepth(trimmed, maxPayloadJSONDepth) {
		return nil, ErrPayloadInvalid
	}
	var doc map[string]any
	if err := decodeJSONWithUseNumber(trimmed, &doc); err != nil || doc == nil {
		return nil, ErrPayloadInvalid
	}
	if !validateWebhookJSONNumbers(doc) {
		return nil, ErrPayloadInvalid
	}
	return sanitizeWebhookJSONMap(doc), nil
}

func withinJSONDepth(raw []byte, maxDepth int) bool {
	depth := 0
	inString := false
	escaped := false
	for _, b := range raw {
		if inString {
			if escaped {
				escaped = false
				continue
			}
			if b == '\\' {
				escaped = true
			} else if b == '"' {
				inString = false
			}
			continue
		}
		switch b {
		case '"':
			inString = true
		case '{', '[':
			depth++
			if depth > maxDepth {
				return false
			}
		case '}', ']':
			depth--
			if depth < 0 {
				return false
			}
		}
	}
	return !inString && depth == 0
}
