package privacy

import (
	"bytes"
	"strings"
)

// isBenignAllWordOrIdentControlExemption3502 prevents ordinary ALL-CAPS English
// phrases such as SQL DDL ("CREATE TABLE IF NOT EXISTS users") from triggering
// hasExplicitControlHeavyBinary3265 purely because Base64 maps 'A'..'G' to
// low control bytes, while continuing to block repetitive uppercase binary
// ("AAAA", "AAAB"), uniform-width uppercase stacks, NUL-heavy UTF-16/32 blobs,
// and binary file magic.
func isBenignAllWordOrIdentControlExemption3502(sub []string, decoded []byte) bool {
	if len(sub) < 2 || len(decoded) == 0 || hasBinaryFileMagic(decoded) {
		return false
	}
	nulCount := bytes.Count(decoded, []byte{0})
	if nulCount >= 3 && nulCount*5 >= len(decoded) {
		return false
	}
	upperCount := 0
	allUpperSameLen := true
	firstUpperLen := 0
	for _, tok := range sub {
		if tok == "" || strings.ContainsAny(tok, "+/=") {
			return false
		}
		if isAllUpperASCIIWord(tok) {
			if !isBenignAllUpperPathSeg3445(tok) {
				return false
			}
			upperCount++
			if firstUpperLen == 0 {
				firstUpperLen = len(tok)
			} else if len(tok) != firstUpperLen {
				allUpperSameLen = false
			}
		}
	}
	// Allow non-empty CamelCase / UPPER_SNAKE / mixed-word chains (e.g.
	// "ExpiresAt: sess.lastAccessed.Add(v.ttl)," or UPPER_SNAKE import lists)
	// that are already proven allWordOrIdent && !hasPadOrStdSym && !narrow,
	// while still blocking uniform/repetitive short A..G binary disguises.
	if upperCount == 0 {
		distinct := false
		hasLen5 := false
		allShortLowLead := true
		for i, tok := range sub {
			if i > 0 && tok != sub[0] {
				distinct = true
			}
			if len(tok) >= 5 {
				hasLen5 = true
			}
			if len(tok) > 4 || tok[0] < 'A' || tok[0] > 'G' {
				allShortLowLead = false
			}
		}
		return (distinct || (len(sub[0]) >= 6 && sub[0][0] >= 'a' && sub[0][0] <= 'z')) && hasLen5 && !allShortLowLead
	}
	if upperCount == len(sub) && allUpperSameLen && firstUpperLen <= 8 {
		return false
	}
	return true
}

// isBenignStandaloneSlashRun3502 generalizes isBenignRootSlashDirectiveRun3464
// to a standalone "/" token (or JS/TS regex close flag token like "/iu", "/u")
// surrounded solely by benign code identifiers or words (e.g. JS/TS regex
// assignments such as "const directionPrefixPattern = /^Direction:\\s*/iu;"
// emitting ["directionPrefixPattern", "/", "Direction", "s", "/iu"]).
func isBenignStandaloneSlashRun3502(sub []string) bool {
	if len(sub) < 2 {
		return false
	}
	slashCount := 0
	otherCount := 0
	otherBytes := 0
	for _, tok := range sub {
		if tok == "/" {
			slashCount++
			continue
		}
		if len(tok) >= 2 && len(tok) <= 5 && tok[0] == '/' && isOrdinaryProseWord(tok[1:]) && tok[1] >= 'a' && tok[1] <= 'z' {
			slashCount++
			continue
		}
		if tok == "" || strings.ContainsAny(tok, "+/=") {
			return false
		}
		if len(tok) == 1 {
			if !isAlphaNum(tok[0]) {
				return false
			}
			otherCount++
			otherBytes++
			continue
		}
		if len(tok) <= 3 && !isOrdinaryProseWord(tok) && !isAllUpperASCIIWord(tok) && !allASCIIBase10(tok) && !isSimpleLowerWordDigitToken3378(tok) {
			return false
		}
		if !isSpaceSplitBenignWordOrIdent3366(tok) &&
			!isBenignStructuredAlphaWord3386(tok) &&
			!isSimpleStructuredIdentToken3378(tok) &&
			!isBenignTwoWordTechPascal3464(tok) &&
			!isBenignAcronymLowerPascal3502(tok) {
			return false
		}
		otherCount++
		otherBytes += len(tok)
	}
	if slashCount == 0 || otherCount == 0 || slashCount > otherCount {
		return false
	}
	if otherCount >= 8 && otherBytes >= 32 {
		return false
	}
	return true
}

// isBenignStandalonePlusProseRun3502 reports whether a space-split run with
// hasPadOrStdSym=true carries ONLY standalone "+" operator tokens (no "=", no
// "/", and no glued "+" inside multi-char tokens) and consists predominantly
// of benign prose/number/word-digit tokens (such as "// covers up to 16 MiB
// base64 reference image + prompt"), avoiding false opaque_binary_base64 blocks
// while still decoding for secrets and binary magic.
func isBenignStandalonePlusProseRun3502(run []string) bool {
	if len(run) < 2 {
		return false
	}
	standalonePlus := 0
	benignCount := 0
	for _, tok := range run {
		if tok == "+" {
			standalonePlus++
			continue
		}
		if strings.ContainsAny(tok, "+/=") {
			return false
		}
		if isSpaceSplitBenignWordOrIdent3366(tok) ||
			isBenignStructuredAlphaWord3386(tok) ||
			isSimpleStructuredIdentToken3378(tok) ||
			isBenignTwoWordTechPascal3464(tok) ||
			isBenignAcronymLowerPascal3502(tok) {
			benignCount++
		}
	}
	return standalonePlus > 0 && benignCount > 0 && benignCount*2 >= len(run)
}

// isBenignAcronymLowerPascal3502 structurally matches short acronym-prefixed
// PascalCase identifiers such as STHeiti, IPAddr, HTMLDoc, TLSKey, UTFChar
// ([A-Z]{2,4}[a-z]{3,12} with at least one vowel in the lowercase tail and
// distinct uppercase letters when 3+ uppercase chars precede the tail).
func isBenignAcronymLowerPascal3502(tok string) bool {
	n := len(tok)
	if n < 5 || n > 16 || tok[0] < 'A' || tok[0] > 'Z' {
		return false
	}
	u := 0
	for u < n && tok[u] >= 'A' && tok[u] <= 'Z' {
		u++
	}
	if u < 2 || u > 4 || n-u < 3 {
		return false
	}
	if u >= 3 {
		allSame := true
		for i := 1; i < u; i++ {
			if tok[i] != tok[0] {
				allSame = false
				break
			}
		}
		if allSame {
			return false
		}
	}
	hasVowel := false
	for i := u; i < n; i++ {
		c := tok[i]
		if c < 'a' || c > 'z' {
			return false
		}
		if isASCIIVowelOrY3290(c) {
			hasVowel = true
		}
	}
	return hasVowel
}

// isBenignLowerKebabBEMSlug3502 structurally recognizes CSS BEM lowercase
// kebab-case modifier identifiers (e.g. "knowledge-direction-heading--first",
// "knowledge-items-tab--active") with at most one "--" modifier divider, no
// leading/trailing "-", no "---", no uppercase/underscore/base64 symbols, and
// >=2 vowel-bearing lowercase word segments.
func isBenignLowerKebabBEMSlug3502(s string) bool {
	n := len(s)
	if n < 6 || n > 128 || s[0] == '-' || s[n-1] == '-' {
		return false
	}
	doubleDash := 0
	segStart := 0
	segCount := 0
	vowelSegs := 0
	for i := 0; i <= n; i++ {
		if i < n {
			c := s[i]
			if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') {
				continue
			}
			if c != '-' {
				return false
			}
			if i == segStart {
				doubleDash++
				if doubleDash > 1 || (i+1 < n && s[i+1] == '-') {
					return false
				}
				segStart = i + 1
				continue
			}
		}
		seg := s[segStart:i]
		if len(seg) == 0 || len(seg) >= 20 {
			return false
		}
		segCount++
		hasVowel := false
		hasAlpha := false
		for j := 0; j < len(seg); j++ {
			if seg[j] >= 'a' && seg[j] <= 'z' {
				hasAlpha = true
				if isASCIIVowelOrY3290(seg[j]) {
					hasVowel = true
				}
			}
		}
		if hasAlpha && hasVowel && len(seg) >= 2 {
			vowelSegs++
		}
		segStart = i + 1
	}
	return doubleDash == 1 && segCount >= 2 && vowelSegs*2 >= segCount
}

// isBenignDottedCodeIdent3502 recognizes single-dot code member access tokens
// (such as "body.ReferenceImageBase64") so structured receiver.Field references
// are not misclassified as HIGH_ENTROPY_SECRET.
func isBenignDottedCodeIdent3502(token string) bool {
	dot := strings.IndexByte(token, '.')
	if dot <= 0 || dot >= len(token)-1 {
		return false
	}
	if strings.IndexByte(token[dot+1:], '.') >= 0 {
		return false
	}
	if hasEmbeddedKnownSecretPrefix3290(token) {
		return false
	}
	lhs, rhs := token[:dot], token[dot+1:]
	if cat, _, _ := classifyKnownToken(lhs); cat != "" {
		return false
	}
	if cat, _, _ := classifyKnownToken(rhs); cat != "" {
		return false
	}
	isIdent := func(s string) bool {
		return isOrdinaryProseWord(s) ||
			isCamelCaseCodeIdentifier(s) ||
			isSafeSnakeCaseCodeIdentifier3305(s) ||
			isUpperSnakeCaseIdentifier(s) ||
			isBenignStructuredAlphaWord3386(s) ||
			isSimpleStructuredIdentToken3378(s) ||
			isBenignTwoWordTechPascal3464(s) ||
			isBenignAcronymLowerPascal3502(s)
	}
	return (isIdent(lhs) || isBenignNumeronym3595(lhs)) && isIdent(rhs)
}

// isBenignStructuredCSVToken3502 matches structured developer/CSV cell tokens
// (hyphenated IDs like PRD-01-001, ISO-8601 date/time chunks, 2-word PascalCase
// tokens, and BEM CSS slugs) so benign multi-row CSVs stay on precheckBenign.
func isBenignStructuredCSVToken3502(tok string) bool {
	return isBenignHyphenUnderscoreToken3432(tok) ||
		isISO8601DateHourPrefix3432(tok) ||
		isISO8601SecOrFracToken3432(tok) ||
		isBenignTwoWordTechPascal3464(tok) ||
		isBenignAcronymLowerPascal3502(tok) ||
		isBenignLowerKebabBEMSlug3502(tok)
}

// isBenignSlashMediaType3502 matches canonical MIME media types and RFC 6838
// top-level lowercase media types (e.g. text/x-typescript, application/vnd.foo)
// without falsely exempting arbitrary mixed-case Base64 chunk pairs such as
// "QUtJ/QTAw" or "NDE1/LTU1" that match the permissive data: header shape check.
func isBenignSlashMediaType3502(s string) bool {
	if len(s) < 6 || s[0] == '/' || s[len(s)-1] == '/' {
		return false
	}
	slash := strings.IndexByte(s, '/')
	if slash <= 0 || slash >= len(s)-1 || strings.IndexByte(s[slash+1:], '/') >= 0 {
		return false
	}
	major := s[:slash]
	minor := s[slash+1:]
	switch major {
	case "text", "image", "audio", "video", "application", "multipart",
		"font", "model", "message", "example", "chemical":
	default:
		if len(major) < 3 || major[0] != 'x' || major[1] != '-' {
			return false
		}
		for i := 2; i < len(major); i++ {
			c := major[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
				return false
			}
		}
	}
	for i := 0; i < len(minor); i++ {
		if !isRFC2045TokenByte(minor[i]) {
			return false
		}
	}
	return true
}

// looksLikeBenignSlashToken3502 is a zero-allocation, zero-raceread replacement
// for looksLikeBenignSlashToken operating directly on immutable string bytes.
func looksLikeBenignSlashToken3502(tok string) bool {
	n := len(tok)
	if n < 3 {
		return false
	}
	lo := 0
	hi := n
	for lo < hi && tok[lo] == '/' {
		lo++
	}
	for hi > lo && tok[hi-1] == '/' {
		hi--
	}
	if lo >= hi {
		return false
	}
	if n <= 256 {
		allLowerPath := true
		segCount := 0
		segStart := lo
		for i := lo; i <= hi; i++ {
			if i < hi && tok[i] != '/' {
				c := tok[i]
				if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.') {
					allLowerPath = false
					break
				}
				continue
			}
			if i-segStart >= 20 {
				allLowerPath = false
				break
			}
			segCount++
			segStart = i + 1
		}
		if allLowerPath && segCount >= 2 {
			return true
		}
	}
	if isAllUpperMultiSegExplicitBinary3445(tok) {
		return false
	}
	if isBenignSlashMediaType3502(tok) {
		return true
	}
	trimmed := tok[lo:hi]
	if strings.IndexByte(trimmed, '/') < 0 {
		// FP-9 & FP-10: recognize single-segment Unix roots ("/home", "/users",
		// "/tmp", "/opt") and trailing-slash directory names ("knowledge/",
		// "timeline/", "session_summaries/") with a single slash on one edge
		// only, strictly pure lowercase/snake_case without monotone repeats.
		singleEdgeSlash := (lo == 1 && hi == n) || (lo == 0 && hi == n-1)
		if !singleEdgeSlash || len(trimmed) < 3 || len(trimmed) > 32 {
			return false
		}
		c0 := trimmed[0]
		if c0 < 'a' || c0 > 'z' {
			return false
		}
		allSame := true
		hasVowel := isASCIIVowelOrY3290(c0)
		hasUnder := false
		for i := 1; i < len(trimmed); i++ {
			c := trimmed[i]
			if c != c0 {
				allSame = false
			}
			if c >= 'a' && c <= 'z' {
				if isASCIIVowelOrY3290(c) {
					hasVowel = true
				}
				continue
			}
			if c == '_' {
				hasUnder = true
				continue
			}
			if c >= '0' && c <= '9' && hasUnder {
				continue
			}
			return false
		}
		if allSame || (len(trimmed) >= 4 && !hasVowel) {
			return false
		}
		if hasUnder {
			return isSafeSnakeCaseCodeIdentifier3305(trimmed) || isBenignLowerKVValueFast3595(trimmed)
		}
		return true
	}
	parts := 0
	strongWordParts := 0
	shortTagParts := 0
	segStart := 0
	for i := 0; i <= len(trimmed); i++ {
		if i < len(trimmed) && trimmed[i] != '/' {
			continue
		}
		seg := trimmed[segStart:i]
		parts++
		if isBenignPathSegmentFast3502(seg) {
			if len(seg) >= 5 && (isOrdinaryProseWord(seg) || isTitleCasePlusAcronym3338(seg) || isCamelCaseCodeIdentifier(seg)) {
				strongWordParts++
			}
		} else if len(seg) == 2 && seg[0] >= 'A' && seg[0] <= 'Z' && seg[1] >= '0' && seg[1] <= '9' {
			shortTagParts++
		} else {
			return false
		}
		segStart = i + 1
	}
	return parts >= 2 && (shortTagParts == 0 || strongWordParts >= 1)
}

// isBenignPathSegmentFast3502 fast-paths simple lowercase/digit path segments
// directly on immutable string bytes (zero raceread calls under -race).
func isBenignPathSegmentFast3502(seg string) bool {
	n := len(seg)
	if n == 0 {
		return true
	}
	if n <= 32 {
		c0 := seg[0]
		if c0 >= 'a' && c0 <= 'z' {
			simple := true
			hasSep := false
			hasDigit := false
			for i := 1; i < n; i++ {
				c := seg[i]
				if c >= 'a' && c <= 'z' {
					continue
				}
				if c >= '0' && c <= '9' {
					hasDigit = true
					hasSep = true
					continue
				}
				if c == '_' || c == '-' || c == '.' {
					hasSep = true
					continue
				}
				simple = false
				break
			}
			if simple {
				if !hasSep {
					return true
				}
				if (!hasDigit || n < 16) && seg[n-1] != '-' && seg[n-1] != '_' && seg[n-1] != '.' {
					return true
				}
				if isLowercaseBenignPathSlug(seg) {
					return true
				}
			}
		}
	}
	return isBenignPathSegmentToken3386(seg)
}

// appendStrippedPrintableDirectOnly3502 runs deterministic direct secret/PII
// checks on stripped printable ASCII bytes from low-printable pure lower+digit
// structured table runs without allocating fixpoint maps or recursively
// re-decoding random binary punctuation noise.
func appendStrippedPrintableDirectOnly3502(decoded []byte, slots *[]textSlot) {
	if len(decoded) < 6 || len(decoded) > maxPrintableRunTotalBytes {
		return
	}
	var stackBuf [1024]byte
	var buf []byte
	if len(decoded) <= len(stackBuf) {
		buf = stackBuf[:0]
	} else {
		buf = make([]byte, 0, len(decoded)/2)
	}
	for _, c := range decoded {
		if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
			buf = append(buf, c)
		}
	}
	if len(buf) == len(decoded) || !allowStrippedPrintableCount3386(decoded, len(buf)) {
		return
	}
	stripped := string(buf)
	if authTokenHasDirectLowRatioSecretOrPII3378(stripped) {
		appendReadOnlyTextSlot(stripped, true, slots)
	}
}

// isBenignSlashPath3502 is a zero-allocation replacement for isBenignSlashPath.
func isBenignSlashPath3502(input string, start, end int, raw string) bool {
	if strings.ContainsAny(raw, "+=") {
		return false
	}
	wStart := start
	for wStart > 0 && !isASCIIWhitespace(input[wStart-1]) {
		wStart--
	}
	wEnd := end
	for wEnd < len(input) && !isASCIIWhitespace(input[wEnd]) {
		wEnd++
	}
	word := strings.Trim(input[wStart:wEnd], `"'<>()[],;`)
	if word == "" {
		return false
	}
	lo := 0
	hi := len(raw)
	for lo < hi && raw[lo] == '/' {
		lo++
	}
	for hi > lo && raw[hi-1] == '/' {
		hi--
	}
	if lo >= hi {
		return false
	}
	trimmed := raw[lo:hi]
	firstSlash := strings.IndexByte(trimmed, '/')
	if firstSlash < 0 {
		return false
	}
	firstSeg := trimmed[:firstSlash]
	segStart := 0
	parts := 0
	for i := 0; i <= len(trimmed); i++ {
		if i < len(trimmed) && trimmed[i] != '/' {
			continue
		}
		parts++
		if !isBenignPathSegmentFast3502(trimmed[segStart:i]) {
			return false
		}
		segStart = i + 1
	}
	if parts < 2 {
		return false
	}
	if strings.Contains(word, "://") {
		if start >= 3 && input[start-3:start] == "://" && strings.IndexByte(firstSeg, '.') < 0 {
			return false
		}
		return true
	}
	if strings.HasPrefix(word, "/") || strings.HasPrefix(word, "./") ||
		strings.HasPrefix(word, "../") || strings.HasPrefix(word, "~/") {
		return true
	}
	if isKnownBenignFileExt(word) {
		return true
	}
	return slashIdxHasDomainPrefix(word)
}

// hasStandaloneDigitsOnlyInNarrow3502 checks whether a narrow stack's digit
// tokens are strictly standalone base-10 integers mixed with majority ordinary
// prose words (e.g. "up to 31 days in the past per") rather than mixed-alnum
// or symbol-bearing Base64 chunks.
func hasStandaloneDigitsOnlyInNarrow3502(lines []string) bool {
	proseCount := 0
	digitCount := 0
	for _, ln := range lines {
		if isOrdinaryProseWord(ln) {
			proseCount++
			continue
		}
		if allASCIIBase10(ln) && len(ln) <= 4 {
			digitCount++
			continue
		}
		return false
	}
	return digitCount > 0 && proseCount*2 >= len(lines)
}

// isBenignShortLowerWordDigitStack3502 checks whether a narrow stack of
// len<=3 lowercase word+digit tokens (e.g. v0..v99, c01..c64, r1..r99) or
// variable-width short lowercase-variable + decimal-number arithmetic tokens
// (e.g. cx - r * 1.0, cy - r * 0.62) is structurally benign (no uppercase,
// no symbols, no binary magic, no NUL/control-heavy bytes).
func isBenignShortLowerWordDigitStack3502(lines []string, decoded []byte) bool {
	if len(lines) < 8 || hasBinaryFileMagic(decoded) || hasExplicitControlHeavyBinary3265(decoded) {
		return false
	}
	allWordDigit := true
	allLowerOrDigit := true
	alphaOnlyCount := 0
	digitOnlyCount := 0
	minLen := len(lines[0])
	maxLen := minLen
	for _, ln := range lines {
		if !isSimpleLowerWordDigitToken3378(ln) {
			allWordDigit = false
		}
		n := len(ln)
		if n == 0 || n > 3 {
			allLowerOrDigit = false
			continue
		}
		if n < minLen {
			minLen = n
		}
		if n > maxLen {
			maxLen = n
		}
		hasAlpha, hasDigit := false, false
		for i := 0; i < n; i++ {
			c := ln[i]
			if c >= 'a' && c <= 'z' {
				hasAlpha = true
			} else if c >= '0' && c <= '9' {
				hasDigit = true
			} else {
				allLowerOrDigit = false
				break
			}
		}
		if allLowerOrDigit {
			if hasAlpha && !hasDigit {
				alphaOnlyCount++
			} else if hasDigit && !hasAlpha {
				digitOnlyCount++
			}
		}
	}
	if allWordDigit {
		return true
	}
	return allLowerOrDigit && minLen < maxLen && alphaOnlyCount >= 2 && digitOnlyCount >= 2
}

func isStdBase64TokenByte(c byte) bool {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
		c == '+' || c == '/' || c == '='
}

func detectSlashBase64HighEntropy(input string, minLen int, minEntropy float64) []Finding {
	if len(input) < minLen || strings.IndexByte(input, '/') < 0 {
		return nil
	}
	var findings []Finding
	n := len(input)
	for pos := 0; pos < n; {
		rel := strings.IndexByte(input[pos:], '/')
		if rel < 0 {
			break
		}
		slash := pos + rel
		start := slash
		hasDigit := false
		hasPlusEq := false
		for start > pos {
			ch := input[start-1]
			if !isStdBase64TokenByte(ch) {
				break
			}
			if ch >= '0' && ch <= '9' {
				hasDigit = true
			} else if ch == '+' || ch == '=' {
				hasPlusEq = true
			}
			start--
		}
		end := slash + 1
		for end < n {
			ch := input[end]
			if !isStdBase64TokenByte(ch) {
				break
			}
			if ch >= '0' && ch <= '9' {
				hasDigit = true
			} else if ch == '+' || ch == '=' {
				hasPlusEq = true
			}
			end++
		}
		pos = end
		// hasHighEntropyShapeSampled requires at least one ASCII digit when
		// '/' is present (cannot be allHex), so digit-less or short spans
		// skip immediately without allocation or path classification.
		if !hasDigit || end-start < minLen {
			continue
		}
		raw := input[start:end]
		trimmed := raw
		if hasPlusEq {
			trimmed = strings.TrimRight(raw, "=")
			if len(raw)-len(trimmed) > 2 || strings.IndexByte(trimmed, '=') >= 0 {
				continue
			}
		}
		candidate := trimmed
		candStart := start
		if len(candidate) > 0 && candidate[0] == '/' {
			noLead := strings.TrimLeft(candidate, "/")
			candStart += len(candidate) - len(noLead)
			candidate = noLead
		}
		if len(candidate) < minLen {
			continue
		}
		if !hasPlusEq && (start == 0 || input[start] == '/') && isFastLowerSlashPath3502(raw) {
			continue
		}
		if isBenignSlashPath(input, start, end, raw) || isBenignSRISpanInInput3595(input, start, end) {
			continue
		}
		if hasHighEntropyShapeSampled(candidate, minEntropy) {
			findings = append(findings, Finding{
				Start:      candStart,
				End:        candStart + len(candidate),
				Category:   CategorySecret,
				Label:      "HIGH_ENTROPY_SECRET",
				Value:      candidate,
				Risk:       RiskHigh,
				Confidence: 0.85,
				Source:     SourceDeterministic,
			})
		}
	}
	return findings
}

// probeDelimRunMixedB64Seps3502 inspects a delimited or space-split token run
// whose tokens carry boundary or interior '-', '/', or '_' separators (such as
// "/:", ":/", "-.", ".-", "/.", "./", or alternating c0-c1.c2/c3.c4_c5) BEFORE
// benign exemptions can waive them.
func probeDelimRunMixedB64Seps3502(
	full []string,
	fullLen int,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) bool {
	if len(full) < 2 || fullLen < 12 || fullLen > 4096 {
		return false
	}
	slashCnt, dashCnt, underCnt := 0, 0, 0
	hasUpper, hasPlus, hasEq := false, false, false
	leadSlash, leadDash, leadUnder := 0, 0, 0
	trailSlash, trailDash, trailUnder := 0, 0, 0
	for _, tok := range full {
		tn := len(tok)
		if tn == 0 {
			continue
		}
		switch tok[0] {
		case '/':
			leadSlash++
		case '-':
			leadDash++
		case '_':
			leadUnder++
		}
		switch tok[tn-1] {
		case '/':
			trailSlash++
		case '-':
			trailDash++
		case '_':
			trailUnder++
		}
		for i := 0; i < tn; i++ {
			switch c := tok[i]; {
			case c >= 'A' && c <= 'Z':
				hasUpper = true
			case c == '/':
				slashCnt++
			case c == '-':
				dashCnt++
			case c == '_':
				underCnt++
			case c == '+':
				hasPlus = true
			case c == '=':
				hasEq = true
			}
		}
	}
	if slashCnt+dashCnt+underCnt < 2 {
		return false
	}
	var joinStack [maxShortSegStripStack3502]byte
	var joinBuf []byte
	if fullLen <= len(joinStack) {
		joinBuf = joinStack[:0]
	} else {
		joinBuf = make([]byte, 0, fullLen)
	}
	for _, tok := range full {
		joinBuf = append(joinBuf, tok...)
	}
	joined := string(joinBuf)
	allLowerNoEqPlus := !hasUpper && !hasPlus && !hasEq
	inspected := false

	// Probe uniform single-byte edge stripping (preserves real interior '/' or
	// '+' inside StdEncoding chunks when delimited by "/:", ":/", "-.", etc.).
	tryEdgeStrip := func(edgeByte byte, isLead bool) {
		var stripStack [maxShortSegStripStack3502]byte
		var decStack [maxShortSegStripStack3502]byte
		maxStart := min(len(full)-2, maxShortSegPrefixSkip3502)
		for startTok := 0; startTok <= maxStart; startTok++ {
			var dst []byte
			if fullLen <= len(stripStack) {
				dst = stripStack[:0]
			} else {
				dst = make([]byte, 0, fullLen)
			}
			for k := startTok; k < len(full); k++ {
				t := full[k]
				if isLead {
					if len(t) > 0 && t[0] == edgeByte {
						t = t[1:]
					}
				} else {
					if len(t) > 0 && t[len(t)-1] == edgeByte {
						t = t[:len(t)-1]
					}
				}
				dst = append(dst, t...)
			}
			if inspectStrippedShortSegCand3502(joined, dst, allLowerNoEqPlus, depth, trusted, slots, decStack[:]) {
				inspected = true
				return
			}
		}
	}
	if trailSlash >= 2 {
		tryEdgeStrip('/', false)
	}
	if leadSlash >= 2 {
		tryEdgeStrip('/', true)
	}
	if trailDash >= 2 {
		tryEdgeStrip('-', false)
	}
	if leadDash >= 2 {
		tryEdgeStrip('-', true)
	}
	if trailUnder >= 2 {
		tryEdgeStrip('_', false)
	}
	if leadUnder >= 2 {
		tryEdgeStrip('_', true)
	}
	if needsShortSegProbe3502(joined, slashCnt, dashCnt, underCnt, hasUpper, hasPlus, hasEq) {
		if probeDelimitedShortSegSecretsFast3502(joined, slashCnt, dashCnt, underCnt, hasUpper, hasPlus, hasEq, depth, trusted, slots) {
			inspected = true
		}
	}
	return inspected
}

// isMixedChunkBenignToken3502 classifies pure alphanumeric tokens extracted by
// flushMixedAlnumSubstr3502 with a zero-raceread leaf fast path for ordinary
// lowercase/TitleCase/ALL-UPPER words, base-10 numbers, and Word+Digits
// identifiers (e.g. Ready, Item0000, East00, Node000, SELECT, v1) before
// delegating complex shapes (CamelCase, acronyms, unit tags) to full helpers.
func isMixedChunkBenignToken3502(tok string) bool {
	n := len(tok)
	if n <= 1 {
		return false
	}
	if n <= 64 {
		c0 := tok[0]
		if c0 >= 'a' && c0 <= 'z' {
			i := 1
			for i < n && tok[i] >= 'a' && tok[i] <= 'z' {
				i++
			}
			if i == n {
				return true
			}
			if i <= 16 && n-i <= 4 && (i > 1 || n-i <= 3) {
				allDig := true
				for j := i; j < n; j++ {
					if tok[j] < '0' || tok[j] > '9' {
						allDig = false
						break
					}
				}
				if allDig {
					return true
				}
			}
		} else if c0 >= 'A' && c0 <= 'Z' {
			if tok[1] >= 'a' && tok[1] <= 'z' {
				i := 2
				for i < n && tok[i] >= 'a' && tok[i] <= 'z' {
					i++
				}
				if i == n {
					return true
				}
				if i <= 16 && n-i <= 4 {
					allDig := true
					for j := i; j < n; j++ {
						if tok[j] < '0' || tok[j] > '9' {
							allDig = false
							break
						}
					}
					if allDig {
						return true
					}
				}
			} else if n <= 16 && tok[1] >= 'A' && tok[1] <= 'Z' {
				allUp := true
				hasDigit := false
				hasLower := false
				for i := 2; i < n; i++ {
					ch := tok[i]
					if ch >= 'A' && ch <= 'Z' {
						continue
					}
					allUp = false
					if ch >= '0' && ch <= '9' {
						hasDigit = true
					} else {
						hasLower = true
					}
				}
				if allUp {
					return true
				}
				// Short ALL-UPPER+digits tokens (e.g. "NDE1", "LTU1", "LTY3",
				// "QTA0") are ubiquitous Base64 chunks of digit/uppercase secrets;
				// never classify them as benign prefix tokens.
				if n <= 6 && hasDigit && !hasLower {
					return false
				}
			} else if n <= 3 && tok[1] >= '0' && tok[1] <= '9' {
				// Short 2-3 char "[A-Z][0-9]+" tokens (e.g. "E1", "U1", "Y3", "Q0")
				// are frequent width-2/3 Base64 chunks of digit-heavy secrets (SSNs,
				// cards, keys); never classify them as benign prefix tokens.
				return false
			}
		} else if c0 >= '0' && c0 <= '9' {
			// Match pure base-10 integers and ISO-8601 day-hour chunks ("30T10")
			// produced when splitting timestamps on '-' and ':'.
			if n == 5 && tok[2] == 'T' &&
				c0 <= '3' && tok[1] >= '0' && tok[1] <= '9' &&
				tok[3] >= '0' && tok[3] <= '2' && tok[4] >= '0' && tok[4] <= '9' {
				return true
			}
			allDig := true
			for i := 1; i < n; i++ {
				if tok[i] < '0' || tok[i] > '9' {
					allDig = false
					break
				}
			}
			if allDig {
				return true
			}
		}
	}
	return isSpaceSplitBenignWordOrIdent3366(tok) ||
		isBenignStructuredAlphaWord3386(tok) ||
		isSimpleStructuredIdentToken3378(tok) ||
		isBenignStructuredCSVToken3502(tok) ||
		isBenignAcronymLowerPascal3502(tok)
}
