package webhook

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"math/big"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxSignatureHeaderBytes    = 4096
	maxLinearExtractedLabels   = 64
	maxPercentDecodeRounds     = 3
	maxExactDecimalNumberBytes = 64
	maxExactDecimalExponent    = 308
	minInt64AsFloat64          = -0x1p63 // -9223372036854775808, exact in IEEE-754 float64
	maxInt64BoundF64           = 0x1p63  // +9223372036854775808, strictly greater than math.MaxInt64
	maxUint64BoundF64          = 0x1p64  // +18446744073709551616, strictly greater than math.MaxUint64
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

func isInvisibleFormatRune(r rune) bool {
	return unicode.Is(unicode.Cf, r) || r == '\u034f' || r == '\u180e'
}

func stripInvisibleFormatRunes(s string) string {
	if s == "" {
		return ""
	}
	hasInvisible := false
	for _, r := range s {
		if isInvisibleFormatRune(r) {
			hasInvisible = true
			break
		}
	}
	if !hasInvisible {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if isInvisibleFormatRune(r) {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

// normalizeObfuscatedMaterial strips invisible Unicode format/zero-width runes
// before and after bounded lenient percent-decoding so raw zero-width runes,
// percent-encoded UTF-8 zero-width bytes (e.g. %E2%80%8B), and zero-width
// characters splitting %XX hex escapes cannot evade secret or ID detection.
func normalizeObfuscatedMaterial(raw string) string {
	cleaned := sanitizeWebhookString(raw)
	stripped := stripInvisibleFormatRunes(cleaned)
	decoded := decodePercentBounded(stripped)
	return stripInvisibleFormatRunes(decoded)
}

func stripWhitespaceAndControls(s string) string {
	if s == "" {
		return ""
	}
	hasStrippable := false
	for _, r := range s {
		if unicode.IsSpace(r) || unicode.IsControl(r) || isInvisibleFormatRune(r) {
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
		if unicode.IsSpace(r) || unicode.IsControl(r) || isInvisibleFormatRune(r) {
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
	normalized := normalizeObfuscatedMaterial(cleaned)
	if normalized != cleaned && (secretWebhookIDPattern.MatchString(normalized) || secretWebhookIDLoosePattern.MatchString(normalized)) {
		return true
	}
	spaced := normalizeWhitespaceToSpace(normalized)
	return secretWebhookIDSplitPattern.MatchString(spaced)
}

func containsIngestPathMaterial(raw string) bool {
	cleaned := sanitizeWebhookString(raw)
	if matchIngestPathCandidate(cleaned) {
		return true
	}
	normalized := normalizeObfuscatedMaterial(cleaned)
	if normalized != cleaned && matchIngestPathCandidate(normalized) {
		return true
	}
	compact := stripWhitespaceAndControls(normalized)
	if compact != normalized && matchIngestPathCandidate(compact) {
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
	cleanedToken := strings.ToLower(strings.TrimSpace(stripInvisibleFormatRunes(sanitizeWebhookString(secretToken))))
	if cleanedToken == "" || value == "" {
		return false
	}
	cleanedVal := sanitizeWebhookString(value)
	if strings.Contains(strings.ToLower(cleanedVal), cleanedToken) {
		return true
	}
	normalizedVal := normalizeObfuscatedMaterial(cleanedVal)
	if normalizedVal != cleanedVal && strings.Contains(strings.ToLower(normalizedVal), cleanedToken) {
		return true
	}
	compactToken := stripWhitespaceAndControls(cleanedToken)
	if compactToken == "" {
		return false
	}
	compactVal := strings.ToLower(stripWhitespaceAndControls(normalizedVal))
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

func decodeJSONWithUseNumber(raw []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return ErrPayloadInvalid
	}
	return nil
}

func asExactInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case int:
		return int64(n), true
	case int8:
		return int64(n), true
	case int16:
		return int64(n), true
	case int32:
		return int64(n), true
	case int64:
		return n, true
	case uint8:
		return int64(n), true
	case uint16:
		return int64(n), true
	case uint32:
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

func asExactUint64(v any) (uint64, bool) {
	switch n := v.(type) {
	case uint:
		return uint64(n), true
	case uint64:
		return n, true
	case json.Number:
		u, err := strconv.ParseUint(string(n), 10, 64)
		if err != nil {
			return 0, false
		}
		return u, true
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

func uint64EqualsFloat64(u uint64, f float64) bool {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return false
	}
	if math.Trunc(f) != f {
		return false
	}
	if f < 0 || f >= maxUint64BoundF64 {
		return false
	}
	return uint64(f) == u
}

func parseBoundedDecimalRat(raw string) (*big.Rat, bool) {
	if raw == "" || len(raw) > maxExactDecimalNumberBytes || strings.ContainsRune(raw, '/') {
		return nil, false
	}
	if idx := strings.IndexAny(raw, "eE"); idx >= 0 {
		exp, err := strconv.Atoi(raw[idx+1:])
		if err != nil || exp < -maxExactDecimalExponent || exp > maxExactDecimalExponent {
			return nil, false
		}
	}
	r, ok := new(big.Rat).SetString(raw)
	if !ok {
		return nil, false
	}
	return r, true
}

func asBoundedExactRat(v any) (*big.Rat, bool) {
	switch n := v.(type) {
	case int:
		return new(big.Rat).SetInt64(int64(n)), true
	case int8:
		return new(big.Rat).SetInt64(int64(n)), true
	case int16:
		return new(big.Rat).SetInt64(int64(n)), true
	case int32:
		return new(big.Rat).SetInt64(int64(n)), true
	case int64:
		return new(big.Rat).SetInt64(n), true
	case uint:
		return new(big.Rat).SetInt(new(big.Int).SetUint64(uint64(n))), true
	case uint8:
		return new(big.Rat).SetInt64(int64(n)), true
	case uint16:
		return new(big.Rat).SetInt64(int64(n)), true
	case uint32:
		return new(big.Rat).SetInt64(int64(n)), true
	case uint64:
		return new(big.Rat).SetInt(new(big.Int).SetUint64(n)), true
	case json.Number:
		return parseBoundedDecimalRat(string(n))
	default:
		return nil, false
	}
}

func exactIntRatEqualsFloat64(r *big.Rat, f float64) bool {
	if math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f {
		return false
	}
	rf := new(big.Rat).SetFloat64(f)
	if rf == nil {
		return false
	}
	return r.Cmp(rf) == 0
}

func scalarEqualNumeric(a, b any) (equal bool, handled bool) {
	ai, aInt := asExactInt64(a)
	bi, bInt := asExactInt64(b)
	if aInt && bInt {
		return ai == bi, true
	}
	au, aUint := asExactUint64(a)
	bu, bUint := asExactUint64(b)
	if aUint && bUint {
		return au == bu, true
	}
	if aInt && bUint {
		return ai >= 0 && uint64(ai) == bu, true
	}
	if aUint && bInt {
		return bi >= 0 && au == uint64(bi), true
	}
	ra, aRat := asBoundedExactRat(a)
	rb, bRat := asBoundedExactRat(b)
	if aRat && bRat {
		return ra.Cmp(rb) == 0, true
	}
	if aInt {
		if bf, bok := asFloat(b); bok {
			return int64EqualsFloat64(ai, bf), true
		}
		return false, true
	}
	if bInt {
		if af, aok := asFloat(a); aok {
			return int64EqualsFloat64(bi, af), true
		}
		return false, true
	}
	if aUint {
		if bf, bok := asFloat(b); bok {
			return uint64EqualsFloat64(au, bf), true
		}
		return false, true
	}
	if bUint {
		if af, aok := asFloat(a); aok {
			return uint64EqualsFloat64(bu, af), true
		}
		return false, true
	}
	if aRat && ra.IsInt() {
		if bf, bok := asFloat(b); bok {
			return exactIntRatEqualsFloat64(ra, bf), true
		}
		return false, true
	}
	if bRat && rb.IsInt() {
		if af, aok := asFloat(a); aok {
			return exactIntRatEqualsFloat64(rb, af), true
		}
		return false, true
	}
	if af, aok := asFloat(a); aok {
		if bf, bok := asFloat(b); bok {
			return math.Abs(af-bf) < 1e-9, true
		}
		return false, true
	}
	if _, bok := asFloat(b); bok {
		return false, true
	}
	return false, false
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

var reservedNonPublicTLDs = map[string]struct{}{
	"local":       {},
	"localhost":   {},
	"internal":    {},
	"localdomain": {},
	"lan":         {},
	"home":        {},
	"corp":        {},
	"intranet":    {},
	"private":     {},
	"arpa":        {},
}

func validatePublicWebhookHostname(parsed *url.URL, host string) error {
	if strings.HasPrefix(parsed.Host, "[") {
		addr, err := netip.ParseAddr(host)
		if err != nil || !addr.Is6() {
			return errors.New("public webhook callback URL has invalid bracketed host")
		}
		return nil
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return nil
	}
	if len(host) > 253 {
		return errors.New("public webhook callback hostname is too long")
	}
	labels := strings.Split(host, ".")
	if len(labels) < 2 {
		return errors.New("public webhook callback host must be a fully qualified domain name")
	}
	for _, label := range labels {
		if len(label) < 1 || len(label) > 63 {
			return errors.New("public webhook callback hostname has invalid label length")
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return errors.New("public webhook callback hostname label must not start or end with hyphen")
		}
		for i := 0; i < len(label); i++ {
			b := label[i]
			if (b < 'a' || b > 'z') && (b < '0' || b > '9') && b != '-' {
				return errors.New("public webhook callback hostname contains invalid character")
			}
		}
	}
	tld := labels[len(labels)-1]
	if len(tld) < 2 {
		return errors.New("public webhook callback hostname has invalid top-level domain")
	}
	allDigits := true
	for i := 0; i < len(tld); i++ {
		if tld[i] < '0' || tld[i] > '9' {
			allDigits = false
			break
		}
	}
	if allDigits {
		return errors.New("public webhook callback hostname must not use an all-numeric top-level domain")
	}
	if _, reserved := reservedNonPublicTLDs[tld]; reserved {
		return errors.New("public webhook callback hostname uses a reserved non-public top-level domain")
	}
	return nil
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
