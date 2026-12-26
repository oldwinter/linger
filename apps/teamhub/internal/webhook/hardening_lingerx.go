package webhook

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxSignatureHeaderBytes  = 4096
	maxLinearExtractedLabels = 64
	maxPercentDecodeRounds   = 3
	minInt64AsFloat64        = -0x1p63 // -9223372036854775808, exact in IEEE-754 float64
	maxInt64BoundF64         = 0x1p63  // +9223372036854775808, strictly greater than math.MaxInt64
)

var (
	secretLinearTokenPattern     = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])lin_(?:api|oauth)_[a-z0-9_-]{8,}`)
	secretSlackTokenPattern      = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])xox[baprs]-[a-z0-9-]{10,}`)
	secretGitLabPATPattern       = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])glpat-[a-z0-9_-]{12,}`)
	secretURLCredentialsPattern  = regexp.MustCompile(`(?i)://[^\s/@:]+:[^\s/@]+@[^\s/]+`)
	secretBearerMultilinePattern = regexp.MustCompile(`(?i)(?:^|[^a-z0-9_])bearer[ \t\r\n]+[a-z0-9._~+/=-]{8,}`)
	secretWebhookIDLoosePattern  = regexp.MustCompile(`(?i)(?:^|[^0-9a-f])wh_[0-9a-f]{16,32}(?:$|[^0-9a-f])`)
	secretWebhookIDSplitPattern  = regexp.MustCompile(`(?i)(?:^|[^0-9a-f])w *h *_ *(?:[0-9a-f] *){16,32}(?:$|[^0-9a-f])`)
)

// hasOversizedSignatureHeader fails closed in O(1) before cryptographic header
// tokenization or base64 decoding when any adapter security header exceeds
// maxSignatureHeaderBytes.
func hasOversizedSignatureHeader(adapter Adapter, headers http.Header) bool {
	if len(headers) == 0 {
		return false
	}
	var names []string
	switch adapter {
	case AdapterStandard:
		names = []string{
			"Webhook-Signature",
			"Webhook-Id",
			"Webhook-Timestamp",
			"X-Webhook-Signature",
			"X-Webhook-Timestamp",
		}
	case AdapterGitHub:
		names = []string{"X-Hub-Signature-256"}
	case AdapterSentry:
		names = []string{"Sentry-Hook-Signature"}
	case AdapterLinear:
		names = []string{"Linear-Signature"}
	case AdapterPagerDuty:
		names = []string{"X-Pagerduty-Signature"}
	case AdapterStripe:
		names = []string{"Stripe-Signature"}
	default:
		return false
	}
	for _, name := range names {
		for _, v := range headers.Values(name) {
			if len(v) > maxSignatureHeaderBytes {
				return true
			}
		}
	}
	return false
}

// cloneExpandedValue deep-clones nested maps and slices up to maxPayloadJSONDepth
// so read-only dry-run expansion never aliases or mutates caller-owned summaries.
// Beyond maxPayloadJSONDepth, composite containers are replaced with fresh
// truncation sentinels (matching trimMap/trimValue) rather than returning an alias.
func cloneExpandedValue(v any, depth int) any {
	if depth > maxPayloadJSONDepth {
		switch v.(type) {
		case nil, string, bool,
			int, int8, int16, int32, int64,
			uint, uint8, uint16, uint32, uint64,
			float32, float64, json.Number:
			return v
		case map[string]any:
			return map[string]any{"_truncated": true}
		case []any:
			return []any{"[truncated]"}
		default:
			return "[truncated]"
		}
	}
	switch x := v.(type) {
	case map[string]any:
		cp := make(map[string]any, len(x))
		for k, elem := range x {
			cp[k] = cloneExpandedValue(elem, depth+1)
		}
		return cp
	case []any:
		cp := make([]any, len(x))
		for i, elem := range x {
			cp[i] = cloneExpandedValue(elem, depth+1)
		}
		return cp
	default:
		return v
	}
}

func expandPickedSummarySafe(summary map[string]any) map[string]any {
	if len(summary) == 0 {
		return map[string]any{}
	}
	expanded := make(map[string]any, len(summary))
	dotKeys := make([]string, 0)
	for k, v := range summary {
		if !strings.Contains(k, ".") {
			expanded[k] = cloneExpandedValue(v, 0)
			continue
		}
		dotKeys = append(dotKeys, k)
	}
	// Expand dot-separated paths in deterministic depth-then-lexicographical
	// order so overlapping keys never vary with Go map iteration order.
	slices.SortFunc(dotKeys, func(a, b string) int {
		da := strings.Count(a, ".")
		db := strings.Count(b, ".")
		if da != db {
			return da - db
		}
		return strings.Compare(a, b)
	})
	for _, k := range dotKeys {
		segments := strings.Split(k, ".")
		if len(segments) > maxPathDepth {
			continue
		}
		valid := true
		for _, seg := range segments {
			if !pathSegmentPattern.MatchString(seg) {
				valid = false
				break
			}
		}
		if !valid {
			continue
		}
		cursor := expanded
		for i := 0; i < len(segments)-1; i++ {
			seg := segments[i]
			existing, ok := cursor[seg]
			if ok {
				nested, isMap := existing.(map[string]any)
				if !isMap {
					cursor = nil
					break
				}
				cursor = nested
				continue
			}
			child := make(map[string]any)
			cursor[seg] = child
			cursor = child
		}
		if cursor != nil {
			cursor[segments[len(segments)-1]] = cloneExpandedValue(summary[k], 0)
		}
	}
	return expanded
}

func sanitizeWebhookJSONMapDeterministic(doc map[string]any) map[string]any {
	if len(doc) == 0 {
		return doc
	}
	keys := make([]string, 0, len(doc))
	for k := range doc {
		keys = append(keys, k)
	}
	slices.Sort(keys)

	out := make(map[string]any, len(doc))
	// Preserve clean keys first so NUL- or invalid-UTF-8-smuggled colliding
	// keys can never overwrite an authentic clean key.
	for _, k := range keys {
		cleanKey := sanitizeWebhookString(k)
		if cleanKey == k {
			out[cleanKey] = sanitizeWebhookJSONValue(doc[k])
		}
	}
	for _, k := range keys {
		cleanKey := sanitizeWebhookString(k)
		if cleanKey == k {
			continue
		}
		if _, exists := out[cleanKey]; exists {
			continue
		}
		out[cleanKey] = sanitizeWebhookJSONValue(doc[k])
	}
	return out
}

func trimMapDeterministic(m map[string]any, depth int) map[string]any {
	if depth >= 4 {
		return map[string]any{"_truncated": true}
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)

	ordered := make([]string, 0, len(keys))
	cleanSet := make(map[string]struct{}, len(keys))
	for _, k := range keys {
		if sanitizeWebhookString(k) == k {
			ordered = append(ordered, k)
			cleanSet[k] = struct{}{}
		}
	}
	for _, k := range keys {
		cleanKey := sanitizeWebhookString(k)
		if cleanKey == k {
			continue
		}
		if _, shadowed := cleanSet[cleanKey]; shadowed {
			continue
		}
		cleanSet[cleanKey] = struct{}{}
		ordered = append(ordered, k)
	}

	out := make(map[string]any, min(len(ordered), 32))
	for i, k := range ordered {
		if i >= 32 {
			out["_omitted_keys"] = len(ordered) - i
			break
		}
		cleanKey := sanitizeWebhookString(k)
		out[cleanKey] = trimValue(m[k], depth+1)
	}
	return out
}

func containsExtendedSecretPatterns(cleaned string) bool {
	return secretLinearTokenPattern.MatchString(cleaned) ||
		secretSlackTokenPattern.MatchString(cleaned) ||
		secretGitLabPATPattern.MatchString(cleaned) ||
		secretURLCredentialsPattern.MatchString(cleaned) ||
		secretBearerMultilinePattern.MatchString(cleaned)
}

func fromHexByte(b byte) (byte, bool) {
	switch {
	case b >= '0' && b <= '9':
		return b - '0', true
	case b >= 'a' && b <= 'f':
		return b - 'a' + 10, true
	case b >= 'A' && b <= 'F':
		return b - 'A' + 10, true
	default:
		return 0, false
	}
}

// decodePercentBounded performs at most maxPercentDecodeRounds lenient
// percent-decoding passes without failing on malformed '%' sequences. Each
// decoded '%XX' replaces 3 bytes with at most 1 byte so output never expands.
func decodePercentBounded(raw string) string {
	cur := sanitizeWebhookString(raw)
	for range maxPercentDecodeRounds {
		if !strings.ContainsRune(cur, '%') {
			break
		}
		var b strings.Builder
		b.Grow(len(cur))
		changed := false
		for i := 0; i < len(cur); {
			if cur[i] == '%' && i+2 < len(cur) {
				if hi, okHi := fromHexByte(cur[i+1]); okHi {
					if lo, okLo := fromHexByte(cur[i+2]); okLo {
						decoded := (hi << 4) | lo
						if decoded != 0 {
							b.WriteByte(decoded)
						}
						i += 3
						changed = true
						continue
					}
				}
			}
			b.WriteByte(cur[i])
			i++
		}
		if !changed {
			break
		}
		cur = sanitizeWebhookString(b.String())
	}
	return cur
}

func normalizeWhitespaceToSpace(s string) string {
	if s == "" {
		return ""
	}
	needsMap := false
	for _, r := range s {
		if r != ' ' && (unicode.IsSpace(r) || unicode.IsControl(r)) {
			needsMap = true
			break
		}
	}
	if !needsMap {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			b.WriteByte(' ')
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func stripWhitespaceAndControls(s string) string {
	if s == "" {
		return ""
	}
	hasStrippable := false
	for _, r := range s {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			hasStrippable = true
			break
		}
	}
	if !hasStrippable {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func containsWebhookIDMaterial(raw string) bool {
	cleaned := sanitizeWebhookString(raw)
	if secretWebhookIDPattern.MatchString(cleaned) || secretWebhookIDLoosePattern.MatchString(cleaned) {
		return true
	}
	decoded := decodePercentBounded(cleaned)
	if decoded != cleaned && (secretWebhookIDPattern.MatchString(decoded) || secretWebhookIDLoosePattern.MatchString(decoded)) {
		return true
	}
	spaced := normalizeWhitespaceToSpace(decoded)
	return secretWebhookIDSplitPattern.MatchString(spaced)
}

func containsIngestPathMaterial(raw string) bool {
	cleaned := sanitizeWebhookString(raw)
	if matchIngestPathCandidate(cleaned) {
		return true
	}
	decoded := decodePercentBounded(cleaned)
	if decoded != cleaned && matchIngestPathCandidate(decoded) {
		return true
	}
	compact := stripWhitespaceAndControls(decoded)
	if compact != decoded && matchIngestPathCandidate(compact) {
		return true
	}
	return false
}

func matchIngestPathCandidate(s string) bool {
	if s == "" {
		return false
	}
	if secretIngestPathPattern.MatchString(s) {
		return true
	}
	lower := strings.ToLower(s)
	return strings.Contains(lower, "/hooks/v1/") || strings.Contains(lower, "/v0/webhooks/ingest/")
}

func containsNormalizedToken(value, secretToken string) bool {
	cleanedToken := strings.ToLower(strings.TrimSpace(sanitizeWebhookString(secretToken)))
	if cleanedToken == "" || value == "" {
		return false
	}
	cleanedVal := sanitizeWebhookString(value)
	if strings.Contains(strings.ToLower(cleanedVal), cleanedToken) {
		return true
	}
	decodedVal := decodePercentBounded(cleanedVal)
	if decodedVal != cleanedVal && strings.Contains(strings.ToLower(decodedVal), cleanedToken) {
		return true
	}
	compactToken := stripWhitespaceAndControls(cleanedToken)
	if compactToken == "" {
		return false
	}
	compactVal := strings.ToLower(stripWhitespaceAndControls(decodedVal))
	return strings.Contains(compactVal, compactToken)
}

func sanitizeWebhookHeadersDeterministic(headers http.Header) map[string]string {
	if len(headers) == 0 {
		return nil
	}
	origKeys := make([]string, 0, len(headers))
	for k := range headers {
		origKeys = append(origKeys, k)
	}
	slices.Sort(origKeys)

	grouped := make(map[string][]string, len(origKeys))
	poisoned := make(map[string]bool)
	for _, k := range origKeys {
		vals := headers[k]
		if len(vals) == 0 {
			continue
		}
		lower := strings.ToLower(strings.TrimSpace(k))
		if !pathSegmentPattern.MatchString(lower) || IsStrippedWebhookHeader(lower) {
			continue
		}
		for _, v := range vals {
			cleaned := sanitizeHeaderValue(v)
			if cleaned == "" {
				continue
			}
			if containsSecretMaterial(cleaned) || containsWebhookIDMaterial(cleaned) || containsIngestPathMaterial(cleaned) {
				poisoned[lower] = true
				delete(grouped, lower)
				break
			}
			if !poisoned[lower] {
				grouped[lower] = append(grouped[lower], cleaned)
			}
		}
	}
	if len(grouped) == 0 {
		return nil
	}
	raw := make(map[string]string, len(grouped))
	for lower, vals := range grouped {
		if poisoned[lower] || len(vals) == 0 {
			continue
		}
		raw[lower] = strings.Join(vals, ", ")
	}
	return SanitizeWebhookHeaderMap(raw)
}

func sanitizeWebhookHeaderMapDeterministic(raw map[string]string) map[string]string {
	if len(raw) == 0 {
		return nil
	}
	origKeys := make([]string, 0, len(raw))
	for k := range raw {
		origKeys = append(origKeys, k)
	}
	slices.Sort(origKeys)

	normalized := make(map[string]string, len(origKeys))
	poisoned := make(map[string]bool)
	for _, k := range origKeys {
		lower := strings.ToLower(strings.TrimSpace(k))
		if !pathSegmentPattern.MatchString(lower) || IsStrippedWebhookHeader(lower) {
			continue
		}
		cleanedVal := sanitizeHeaderValue(raw[k])
		if cleanedVal == "" {
			continue
		}
		if containsSecretMaterial(cleanedVal) || containsWebhookIDMaterial(cleanedVal) || containsIngestPathMaterial(cleanedVal) {
			poisoned[lower] = true
			delete(normalized, lower)
			continue
		}
		if poisoned[lower] {
			continue
		}
		if existing, exists := normalized[lower]; exists {
			if existing != cleanedVal {
				combined := sanitizeHeaderValue(existing + ", " + cleanedVal)
				if combined == "" || containsSecretMaterial(combined) || containsWebhookIDMaterial(combined) || containsIngestPathMaterial(combined) {
					poisoned[lower] = true
					delete(normalized, lower)
					continue
				}
				normalized[lower] = combined
			}
			continue
		}
		normalized[lower] = cleanedVal
	}
	if len(normalized) == 0 {
		return nil
	}
	keys := make([]string, 0, len(normalized))
	for k := range normalized {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	if len(keys) > MaxSanitizedHeaders {
		keys = keys[:MaxSanitizedHeaders]
	}
	out := make(map[string]string, len(keys))
	for _, k := range keys {
		out[k] = normalized[k]
	}
	return out
}

func normalizeWhereHeaders(sanitizedHeaders map[string]string, rules []WhereRule) map[string]string {
	if len(sanitizedHeaders) == 0 {
		return nil
	}
	for _, rule := range rules {
		if _, isHeader := parseHeaderFilterPath(rule.Path); isHeader {
			return SanitizeWebhookHeaderMap(sanitizedHeaders)
		}
	}
	return sanitizedHeaders
}

func asExactInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case int:
		return int64(n), true
	case int64:
		return n, true
	case int32:
		return int64(n), true
	case json.Number:
		i, err := n.Int64()
		if err != nil {
			return 0, false
		}
		return i, true
	default:
		return 0, false
	}
}

func int64EqualsFloat64(i int64, f float64) bool {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return false
	}
	if math.Trunc(f) != f {
		return false
	}
	if f < minInt64AsFloat64 || f >= maxInt64BoundF64 {
		return false
	}
	return int64(f) == i
}

func formatFloatScalarSafe(x float64) string {
	if math.IsNaN(x) || math.IsInf(x, 0) {
		return ""
	}
	if math.Trunc(x) == x && x >= -maxSafeJSONInt && x <= maxSafeJSONInt {
		return strconv.FormatInt(int64(x), 10)
	}
	return strconv.FormatFloat(x, 'g', -1, 64)
}

func isHeaderRuleIndeterminateInSummary(sanitizedHeaders map[string]string, rule WhereRule) bool {
	if len(sanitizedHeaders) == 0 {
		return true
	}
	headerKey, _ := parseHeaderFilterPath(rule.Path)
	if IsStrippedWebhookHeader(headerKey) {
		return false
	}
	hv, found := sanitizedHeaders[headerKey]
	if !found {
		return len(sanitizedHeaders) >= MaxSanitizedHeaders
	}
	if utf8.RuneCountInString(hv) >= MaxSanitizedHeaderValueRunes {
		switch rule.Op {
		case "eq", "neq", "in":
			return true
		case "contains":
			return !valueContains(hv, rule.Value)
		}
	}
	return false
}

func validateOriginHostAndPort(parsed *url.URL) error {
	if parsed.User != nil {
		return errors.New("public webhook callback URL must not include credentials")
	}
	if strings.HasSuffix(parsed.Host, ":") {
		return errors.New("public webhook callback URL has empty port")
	}
	if portStr := parsed.Port(); portStr != "" {
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 || strconv.Itoa(port) != portStr {
			return errors.New("public webhook callback URL has invalid port")
		}
	}
	return nil
}

func normalizeSettlementHookIDs(hookIDs []string) []string {
	if len(hookIDs) == 0 {
		return nil
	}
	out := make([]string, 0, len(hookIDs))
	for _, raw := range hookIDs {
		if trimmed := strings.TrimSpace(raw); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	if len(out) == 0 {
		return nil
	}
	slices.Sort(out)
	return slices.Compact(out)
}
