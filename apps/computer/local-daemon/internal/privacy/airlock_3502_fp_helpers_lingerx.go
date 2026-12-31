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
	if upperCount == 0 {
		return false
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
	if len(run) < 3 {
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
			isSimpleStructuredIdentToken3378(tok) {
			benignCount++
		}
	}
	return standalonePlus > 0 && benignCount*2 >= len(run)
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
	return isIdent(lhs) && isIdent(rhs)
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
	if isCanonicalCleanMediaType(tok) || isMediaTypeShape(tok) {
		return true
	}
	trimmed := tok[lo:hi]
	if strings.IndexByte(trimmed, '/') < 0 {
		return false
	}
	parts := 0
	segStart := 0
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
	return parts >= 2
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
	var stackBuf [512]byte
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
// len<=3 lowercase word+digit tokens (e.g. v0..v99, c01..c64, r1..r99) is a
// structurally benign table/index column (no uppercase, no symbols, no
// binary magic, no NUL/control-heavy bytes).
func isBenignShortLowerWordDigitStack3502(lines []string, decoded []byte) bool {
	if len(lines) < 8 || hasBinaryFileMagic(decoded) || hasExplicitControlHeavyBinary3265(decoded) {
		return false
	}
	for _, ln := range lines {
		if !isSimpleLowerWordDigitToken3378(ln) {
			return false
		}
	}
	return true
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
		for start > pos && isStdBase64TokenByte(input[start-1]) {
			start--
		}
		end := slash + 1
		for end < n && isStdBase64TokenByte(input[end]) {
			end++
		}
		pos = end
		raw := input[start:end]
		trimmed := strings.TrimRight(raw, "=")
		if len(raw)-len(trimmed) > 2 || strings.ContainsRune(trimmed, '=') {
			continue
		}
		candidate := trimmed
		candStart := start
		if strings.HasPrefix(candidate, "/") {
			noLead := strings.TrimLeft(candidate, "/")
			candStart += len(candidate) - len(noLead)
			candidate = noLead
		}
		if len(candidate) < minLen {
			continue
		}
		if isFastLowerSlashPath3502(raw) && !strings.ContainsAny(raw, "+=") && (start == 0 || input[start] == '/') {
			continue
		}
		if isBenignSlashPath(input, start, end, raw) {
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
