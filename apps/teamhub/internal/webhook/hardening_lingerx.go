package webhook

import (
	"encoding/json"
	"errors"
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
	maxSignatureHeaderBytes   = 4096
	maxLinearExtractedLabels  = 64
	maxPercentDecodeRounds    = 16
	maxPercentDecodeWorkBytes = 1 << 20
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
	folded, hasLongS, hasKelvin, _ := foldForPrefilter(cleaned)
	return containsExtendedSecretPatternsFolded(
		cleaned,
		folded,
		strings.IndexByte(folded, '_') >= 0,
		strings.IndexByte(folded, '-') >= 0,
		strings.Index(folded, "bearer"),
		hasLongS || hasKelvin,
	)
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

// decodePercentOnce performs a single lenient percent-decoding pass without
// failing on malformed '%' sequences. Each decoded '%XX' replaces 3 bytes with
// at most 1 byte so output never expands.
func decodePercentOnce(cur string) (string, bool) {
	firstValid := -1
	for offset := 0; offset < len(cur); {
		idx := strings.IndexByte(cur[offset:], '%')
		if idx < 0 {
			return cur, false
		}
		pos := offset + idx
		if pos+2 < len(cur) {
			if _, okHi := fromHexByte(cur[pos+1]); okHi {
				if _, okLo := fromHexByte(cur[pos+2]); okLo {
					firstValid = pos
					break
				}
			}
		}
		offset = pos + 1
	}
	if firstValid < 0 {
		return cur, false
	}
	var b strings.Builder
	b.Grow(len(cur))
	b.WriteString(cur[:firstValid])
	for i := firstValid; i < len(cur); {
		if cur[i] == '%' && i+2 < len(cur) {
			if hi, okHi := fromHexByte(cur[i+1]); okHi {
				if lo, okLo := fromHexByte(cur[i+2]); okLo {
					decoded := (hi << 4) | lo
					if decoded != 0 {
						b.WriteByte(decoded)
					}
					i += 3
					continue
				}
			}
		}
		b.WriteByte(cur[i])
		i++
	}
	return sanitizeWebhookString(b.String()), true
}

func normalizeWhitespaceToSpace(s string) string {
	if s == "" {
		return ""
	}
	first := -1
	for i := 0; i < len(s); {
		b := s[i]
		if b < 0x80 {
			if b != ' ' && isASCIISpaceOrControl(b) {
				first = i
				break
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			first = i
			break
		}
		i += size
	}
	if first < 0 {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	b.WriteString(s[:first])
	for i := first; i < len(s); {
		ch := s[i]
		if ch < 0x80 {
			if isASCIISpaceOrControl(ch) {
				b.WriteByte(' ')
			} else {
				b.WriteByte(ch)
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			b.WriteByte(' ')
		} else {
			b.WriteString(s[i : i+size])
		}
		i += size
	}
	return b.String()
}

func isInvisibleFormatRune(r rune) bool {
	if unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Variation_Selector, r) {
		return true
	}
	switch r {
	case '\u034f', // Combining Grapheme Joiner
		'\u115f', // Hangul Choseong Filler
		'\u1160', // Hangul Jungseong Filler
		'\u17b4', // Khmer Vowel Inherent Aq
		'\u17b5', // Khmer Vowel Inherent Aa
		'\u180e', // Mongolian Vowel Separator
		'\u2800', // Braille Pattern Blank
		'\u3164', // Hangul Filler
		'\uffa0': // Halfwidth Hangul Filler
		return true
	default:
		return false
	}
}

func stripInvisibleFormatRunes(s string) string {
	if s == "" {
		return ""
	}
	first := -1
	for i := 0; i < len(s); {
		mask := invisibleFormatPrefixMask[s[i]]
		if mask == 0 || i+1 >= len(s) || (mask&(uint64(1)<<(s[i+1]&0x3f))) == 0 {
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if isInvisibleFormatRune(r) {
			first = i
			break
		}
		i += size
	}
	if first < 0 {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	b.WriteString(s[:first])
	for i := first; i < len(s); {
		mask := invisibleFormatPrefixMask[s[i]]
		if mask == 0 || i+1 >= len(s) || (mask&(uint64(1)<<(s[i+1]&0x3f))) == 0 {
			b.WriteByte(s[i])
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if !isInvisibleFormatRune(r) {
			b.WriteString(s[i : i+size])
		}
		i += size
	}
	return b.String()
}

// normalizeObfuscatedMaterial alternates invisible-rune stripping and lenient
// percent-decoding until a fixed point within strict round and byte-work
// budgets so multi-layer percent-encoding, variation selectors, Hangul fillers,
// and interleaved invisible characters cannot evade secret or ID detection.
func normalizeObfuscatedMaterial(raw string) string {
	return normalizeObfuscatedMaterialPreSanitized(sanitizeWebhookString(raw))
}

func normalizeObfuscatedMaterialPreSanitized(cleaned string) string {
	cur := stripInvisibleFormatRunes(cleaned)
	workBytes := 0
	for range maxPercentDecodeRounds {
		if strings.IndexByte(cur, '%') < 0 || workBytes >= maxPercentDecodeWorkBytes {
			break
		}
		workBytes += len(cur)
		decoded, changed := decodePercentOnce(cur)
		if !changed {
			break
		}
		cur = stripInvisibleFormatRunes(decoded)
	}
	return cur
}

func stripWhitespaceAndControls(s string) string {
	if s == "" {
		return ""
	}
	first := -1
	for i := 0; i < len(s); {
		b := s[i]
		if b < 0x80 {
			if isASCIISpaceOrControl(b) {
				first = i
				break
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if unicode.IsSpace(r) || unicode.IsControl(r) || isInvisibleFormatRune(r) {
			first = i
			break
		}
		i += size
	}
	if first < 0 {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	b.WriteString(s[:first])
	for i := first; i < len(s); {
		ch := s[i]
		if ch < 0x80 {
			if !isASCIISpaceOrControl(ch) {
				b.WriteByte(ch)
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if !unicode.IsSpace(r) && !unicode.IsControl(r) && !isInvisibleFormatRune(r) {
			b.WriteString(s[i : i+size])
		}
		i += size
	}
	return b.String()
}

func containsWebhookIDMaterial(raw string) bool {
	cleaned := sanitizeWebhookString(raw)
	if strings.IndexByte(cleaned, '_') >= 0 {
		folded, hasLongS, hasKelvin, _ := foldForPrefilter(cleaned)
		if containsWebhookIDDirectFolded(cleaned, folded, hasLongS || hasKelvin) {
			return true
		}
	}
	normalized := normalizeObfuscatedMaterialPreSanitized(cleaned)
	if strings.IndexByte(normalized, '_') < 0 {
		return false
	}
	if normalized != cleaned {
		foldedNorm, normLongS, normKelvin, _ := foldForPrefilter(normalized)
		if containsWebhookIDDirectFolded(normalized, foldedNorm, normLongS || normKelvin) {
			return true
		}
	}
	return matchesWebhookIDSplit(normalized)
}

func containsIngestPathMaterial(raw string) bool {
	cleaned := sanitizeWebhookString(raw)
	if matchIngestPathCandidate(cleaned) {
		return true
	}
	normalized := normalizeObfuscatedMaterialPreSanitized(cleaned)
	if normalized != cleaned && matchIngestPathCandidate(normalized) {
		return true
	}
	return containsIngestPathCompact(normalized)
}

func matchIngestPathCandidate(s string) bool {
	if s == "" || strings.IndexByte(s, '/') < 0 {
		return false
	}
	folded, hasLongS, _, hasDottedI := foldForPrefilter(s)
	return matchIngestPathCandidateFolded(s, folded, hasLongS, hasDottedI)
}

func containsNormalizedToken(value, secretToken string) bool {
	if value == "" || secretToken == "" {
		return false
	}
	tok := prepareSecretToken(secretToken)
	if tok.cleanedToken == "" {
		return false
	}
	return containsNormalizedTokenPrepared(sanitizeWebhookString(value), tok)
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
			if containsAnyRedactedMaterial(cleaned, false) {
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
		if containsAnyRedactedMaterial(cleanedVal, false) {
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
				if combined == "" || containsAnyRedactedMaterial(combined, false) {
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
	"alt":         {}, // RFC 9476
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
