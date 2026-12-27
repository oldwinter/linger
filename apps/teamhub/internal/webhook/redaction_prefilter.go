package webhook

import (
	"regexp"
	"strings"
	"sync/atomic"
	"unicode"
	"unicode/utf8"
)

// redactionRegexInvocations counts actual regex executions in the webhook
// redaction path so CI-safe anti-regression tests can verify zero regex
// invocations on benign prose without relying on fragile wall-clock bounds.
var redactionRegexInvocations atomic.Int64

func matchSecretRegex(re *regexp.Regexp, s string) bool {
	redactionRegexInvocations.Add(1)
	return re.MatchString(s)
}

func matchSecretRegexFrom(re *regexp.Regexp, s string, fromPos int, hasNonASCIIFold bool) bool {
	if !hasNonASCIIFold && fromPos > 0 && fromPos < len(s) {
		_, prevSize := utf8.DecodeLastRuneInString(s[:fromPos])
		s = s[fromPos-prevSize:]
	}
	return matchSecretRegex(re, s)
}

// invisibleFormatPrefixMask stores, for each UTF-8 lead byte b0, a 64-bit mask
// of valid continuation bytes b1 in [0x80..0xBF] (bit b1&0x3f) that can start
// any rune matched by isInvisibleFormatRune. Built automatically from Go's
// unicode.Cf and unicode.Variation_Selector tables plus the explicit invisible
// rune list so ASCII, CJK ideographs, CJK punctuation, and emoji skip UTF-8
// decoding in O(1) without losing coverage across Unicode upgrades.
var invisibleFormatPrefixMask [256]uint64

func init() {
	markRune := func(r rune) {
		var buf [utf8.UTFMax]byte
		n := utf8.EncodeRune(buf[:], r)
		if n >= 2 {
			invisibleFormatPrefixMask[buf[0]] |= uint64(1) << (buf[1] & 0x3f)
		}
	}
	for _, tbl := range []*unicode.RangeTable{unicode.Cf, unicode.Variation_Selector} {
		for _, r16 := range tbl.R16 {
			stride := rune(r16.Stride)
			if stride <= 0 {
				stride = 1
			}
			for r := rune(r16.Lo); r <= rune(r16.Hi); r += stride {
				markRune(r)
			}
		}
		for _, r32 := range tbl.R32 {
			stride := rune(r32.Stride)
			if stride <= 0 {
				stride = 1
			}
			for r := rune(r32.Lo); r <= rune(r32.Hi); r += stride {
				markRune(r)
			}
		}
	}
	for _, r := range []rune{
		'\u034f',
		'\u115f',
		'\u1160',
		'\u17b4',
		'\u17b5',
		'\u180e',
		'\u2800',
		'\u3164',
		'\uffa0',
	} {
		markRune(r)
	}
}

// foldASCIILowerForPrefilter lowercases ASCII A-Z and folds the only two
// non-ASCII Unicode runes whose RE2 (?i) simple case-folding reaches ASCII
// letters: U+017F (LATIN SMALL LETTER LONG S -> 's', UTF-8 0xC5 0xBF) and
// U+212A (KELVIN SIGN -> 'k', UTF-8 0xE2 0x84 0xAA). All other bytes pass
// through verbatim without UTF-8 decoding, returning s with zero allocations
// when no folding is needed.
func foldASCIILowerForPrefilter(s string) string {
	folded, _, _, _ := foldForPrefilter(s)
	return folded
}

func foldForPrefilter(s string) (folded string, hasLongS, hasKelvin, hasDottedI bool) {
	firstFold := -1
	for i := 0; i < len(s); i++ {
		b := s[i]
		if b >= 'A' && b <= 'Z' {
			firstFold = i
			break
		}
		if b < 0x80 {
			continue
		}
		switch b {
		case 0xc5:
			if i+1 < len(s) && s[i+1] == 0xbf {
				firstFold = i
			}
		case 0xe2:
			if i+2 < len(s) && s[i+1] == 0x84 && s[i+2] == 0xaa {
				firstFold = i
			}
		case 0xc4:
			if i+1 < len(s) && s[i+1] == 0xb0 {
				hasDottedI = true
				i++
			}
		}
		if firstFold >= 0 {
			break
		}
	}
	if firstFold < 0 {
		return s, false, false, hasDottedI
	}
	var out strings.Builder
	out.Grow(len(s))
	out.WriteString(s[:firstFold])
	for i := firstFold; i < len(s); i++ {
		b := s[i]
		if b >= 'A' && b <= 'Z' {
			out.WriteByte(b + ('a' - 'A'))
			continue
		}
		if b < 0x80 {
			out.WriteByte(b)
			continue
		}
		switch b {
		case 0xc5:
			if i+1 < len(s) && s[i+1] == 0xbf {
				hasLongS = true
				out.WriteByte('s')
				i++
				continue
			}
		case 0xe2:
			if i+2 < len(s) && s[i+1] == 0x84 && s[i+2] == 0xaa {
				hasKelvin = true
				out.WriteByte('k')
				i += 2
				continue
			}
		case 0xc4:
			if i+1 < len(s) && s[i+1] == 0xb0 {
				hasDottedI = true
			}
		}
		out.WriteByte(b)
	}
	return out.String(), hasLongS, hasKelvin, hasDottedI
}

func isASCIIHexByte(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F')
}

func isASCIILowerAlnumUnderscore(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '_'
}

func isASCIILowerAlnumUnderscoreHyphen(b byte) bool {
	return isASCIILowerAlnumUnderscore(b) || b == '-'
}

func isBase64BodyByte(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '+' || b == '/'
}

func isBase64BodyOrEqByte(b byte) bool {
	return isBase64BodyByte(b) || b == '='
}

func isRE2Space(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\f' || b == '\r'
}

func isRE2SpaceOrURLSep(b byte) bool {
	return isRE2Space(b) || b == '/' || b == '@'
}

func isASCIISpaceOrControl(b byte) bool {
	return b <= 0x20 || b == 0x7f
}

// hasPrefixLowerASCII reports whether strings.HasPrefix(strings.ToLower(s), lowerPrefix)
// without allocating a lowercased copy of s. lowerPrefix must be lowercase ASCII.
func hasPrefixLowerASCII(s, lowerPrefix string) bool {
	pos := 0
	for i := 0; i < len(lowerPrefix); i++ {
		if pos >= len(s) {
			return false
		}
		b := s[pos]
		if b < 0x80 {
			if b >= 'A' && b <= 'Z' {
				b += 'a' - 'A'
			}
			if b != lowerPrefix[i] {
				return false
			}
			pos++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[pos:])
		if unicode.ToLower(r) != rune(lowerPrefix[i]) {
			return false
		}
		pos += size
	}
	return true
}

func firstIndexAny(s string, needles ...string) int {
	best := -1
	for _, needle := range needles {
		if idx := strings.Index(s, needle); idx >= 0 && (best < 0 || idx < best) {
			best = idx
		}
	}
	return best
}

func findOpenAIKeyCandidate(folded string) int {
	for offset := 0; offset < len(folded); {
		idx := strings.Index(folded[offset:], "sk-")
		if idx < 0 {
			return -1
		}
		pos := offset + idx
		if pos == 0 || !isASCIILowerAlnumUnderscoreHyphen(folded[pos-1]) {
			after := pos + 3
			if after+8 <= len(folded) {
				ok := true
				for k := after; k < after+8; k++ {
					if !isASCIILowerAlnumUnderscoreHyphen(folded[k]) {
						ok = false
						break
					}
				}
				if ok {
					return pos
				}
			}
		}
		offset = pos + 3
	}
	return -1
}

func findURLCredentialsCandidate(s string) int {
	if strings.IndexByte(s, '@') < 0 {
		return -1
	}
	for offset := 0; offset < len(s); {
		idx := strings.Index(s[offset:], "://")
		if idx < 0 {
			return -1
		}
		pos := offset + idx
		i := pos + 3
		seg1Start := i
		for i < len(s) && !isRE2SpaceOrURLSep(s[i]) && s[i] != ':' {
			i++
		}
		if i > seg1Start && i < len(s) && s[i] == ':' {
			i++
			seg2Start := i
			for i < len(s) && !isRE2SpaceOrURLSep(s[i]) {
				i++
			}
			if i > seg2Start && i < len(s) && s[i] == '@' {
				i++
				if i < len(s) && !isRE2Space(s[i]) && s[i] != '/' {
					return pos
				}
			}
		}
		offset = pos + 3
	}
	return -1
}

func findWebhookIDPrefixCandidate(folded string) int {
	for offset := 0; offset < len(folded); {
		idx := strings.Index(folded[offset:], "wh_")
		if idx < 0 {
			return -1
		}
		pos := offset + idx
		if pos+3+16 <= len(folded) && isASCIIHexByte(folded[pos+3]) {
			return pos
		}
		offset = pos + 3
	}
	return -1
}

func containsWebhookIDDirectFolded(s, folded string, hasNonASCIIFold bool) bool {
	if strings.IndexByte(folded, '_') < 0 {
		return false
	}
	pos := findWebhookIDPrefixCandidate(folded)
	if pos < 0 {
		return false
	}
	return matchSecretRegexFrom(secretWebhookIDPattern, s, pos, hasNonASCIIFold) ||
		matchSecretRegexFrom(secretWebhookIDLoosePattern, s, pos, hasNonASCIIFold)
}

func skipSpaceControlBackward(s string, j int) int {
	for j >= 0 {
		if b := s[j]; b < 0x80 {
			if isASCIISpaceOrControl(b) {
				j--
				continue
			}
			break
		}
		r, size := utf8.DecodeLastRuneInString(s[:j+1])
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			j -= size
			continue
		}
		break
	}
	return j
}

func skipSpaceControlForward(s string, k int) int {
	for k < len(s) {
		if b := s[k]; b < 0x80 {
			if isASCIISpaceOrControl(b) {
				k++
				continue
			}
			break
		}
		r, size := utf8.DecodeRuneInString(s[k:])
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			k += size
			continue
		}
		break
	}
	return k
}

// matchesWebhookIDSplit matches secretWebhookIDSplitPattern on
// normalizeWhitespaceToSpace(normalized) in strict O(n) time without allocating
// a normalized copy of the full string. Every character class in
// secretWebhookIDSplitPattern (w, h, _, space, 0-9a-f) is ASCII-closed under
// Unicode SimpleFold.
func matchesWebhookIDSplit(normalized string) bool {
	for offset := 0; offset < len(normalized); {
		idx := strings.IndexByte(normalized[offset:], '_')
		if idx < 0 {
			return false
		}
		u := offset + idx
		offset = u + 1

		j := skipSpaceControlBackward(normalized, u-1)
		if j < 0 || (normalized[j] != 'h' && normalized[j] != 'H') {
			continue
		}
		j = skipSpaceControlBackward(normalized, j-1)
		if j < 0 || (normalized[j] != 'w' && normalized[j] != 'W') {
			continue
		}
		wPos := j
		if wPos > 0 && isASCIIHexByte(normalized[wPos-1]) {
			continue
		}

		k := skipSpaceControlForward(normalized, u+1)
		hexCount := 0
		for k < len(normalized) && hexCount < 32 {
			if !isASCIIHexByte(normalized[k]) {
				break
			}
			hexCount++
			k++
			if hexCount >= 16 && (k == len(normalized) || !isASCIIHexByte(normalized[k])) {
				winStart := 0
				if wPos > 0 {
					_, prevSize := utf8.DecodeLastRuneInString(normalized[:wPos])
					winStart = wPos - prevSize
				}
				winEnd := len(normalized)
				if k < len(normalized) {
					_, nextSize := utf8.DecodeRuneInString(normalized[k:])
					winEnd = k + nextSize
				}
				candidate := normalizeWhitespaceToSpace(normalized[winStart:winEnd])
				if matchSecretRegex(secretWebhookIDSplitPattern, candidate) {
					return true
				}
				break
			}
			k = skipSpaceControlForward(normalized, k)
		}
	}
	return false
}

func containsBasicAuthMaterialFolded(trimmed, folded string, hasNonASCIIFold bool) (matched, hasBasic, hasNormalizableSpace bool) {
	firstBasic := strings.Index(folded, "basic")
	if firstBasic < 0 {
		return false, false, false
	}
	if hasNonASCIIFold {
		hasNormSpace := hasBasicFollowedByNormalizableSpaceFrom(folded, firstBasic)
		if !strings.Contains(folded[firstBasic:], "basic ") && !strings.Contains(folded[firstBasic:], "basic\t") {
			return false, true, hasNormSpace
		}
		hasBasicPrefix := hasPrefixLowerASCII(trimmed, "basic ")
		redactionRegexInvocations.Add(1)
		matches := secretBasicAuthPattern.FindAllStringSubmatch(trimmed, -1)
		for _, m := range matches {
			if len(m) < 2 {
				continue
			}
			if matchesBasicAuthToken(trimmed, m[1], hasBasicPrefix) {
				return true, true, hasNormSpace
			}
		}
		return false, true, hasNormSpace
	}

	// Without U+017F or U+212A, folded and trimmed have 1:1 byte indices and
	// every character class in secretBasicAuthPattern is ASCII-closed under (?i).
	hasBasicPrefix := hasPrefixLowerASCII(trimmed, "basic ")
	minStart := 0
	for offset := firstBasic; offset < len(folded); {
		var pos int
		if offset == firstBasic {
			pos = firstBasic
		} else {
			idx := strings.Index(folded[offset:], "basic")
			if idx < 0 {
				return false, true, hasNormalizableSpace
			}
			pos = offset + idx
		}
		offset = pos + 5

		wsEnd := pos + 5
		for wsEnd < len(trimmed) && (trimmed[wsEnd] == ' ' || trimmed[wsEnd] == '\t') {
			wsEnd++
		}
		if !hasNormalizableSpace && wsEnd < len(trimmed) {
			ch := trimmed[wsEnd]
			if ch < 0x80 {
				if isASCIISpaceOrControl(ch) {
					hasNormalizableSpace = true
				}
			} else {
				r, _ := utf8.DecodeRuneInString(trimmed[wsEnd:])
				if unicode.IsSpace(r) || unicode.IsControl(r) {
					hasNormalizableSpace = true
				}
			}
		}

		if wsEnd == pos+5 {
			continue
		}
		if pos > 0 {
			if pos <= minStart || isASCIILowerAlnumUnderscore(folded[pos-1]) {
				continue
			}
		} else if minStart > 0 {
			continue
		}

		bodyEnd := wsEnd
		for bodyEnd < len(trimmed) && isBase64BodyByte(trimmed[bodyEnd]) {
			bodyEnd++
		}
		if bodyEnd-wsEnd < 4 {
			continue
		}
		tokEnd := bodyEnd
		for eq := 0; eq < 2 && tokEnd < len(trimmed) && trimmed[tokEnd] == '='; eq++ {
			tokEnd++
		}
		if tokEnd < len(trimmed) && isBase64BodyOrEqByte(trimmed[tokEnd]) {
			continue
		}

		token := trimmed[wsEnd:tokEnd]
		if matchesBasicAuthToken(trimmed, token, hasBasicPrefix) {
			return true, true, hasNormalizableSpace
		}

		// Advance minStart identically to regexp.FindAllStringSubmatch, which
		// consumes the trailing (?:$|[^A-Za-z0-9+/=]) rune as part of the match.
		if tokEnd < len(trimmed) {
			_, trailSize := utf8.DecodeRuneInString(trimmed[tokEnd:])
			minStart = tokEnd + trailSize
		} else {
			minStart = len(trimmed)
		}
		if offset < minStart {
			// Check whether any skipped "basic" between pos+5 and minStart had
			// normalizable space so spaced-form detection remains sound.
			if !hasNormalizableSpace && pos+5 < minStart && hasBasicFollowedByNormalizableSpaceFrom(folded[:min(minStart+8, len(folded))], pos+5) {
				hasNormalizableSpace = true
			}
			offset = minStart
		}
	}
	return false, true, hasNormalizableSpace
}

func matchesBasicAuthToken(trimmed, token string, hasBasicPrefix bool) bool {
	if decodesToBasicCredentials(token) {
		return true
	}
	if len(token) >= 16 && isLikelyOpaqueBasicToken(token) {
		return true
	}
	if hasBasicPrefix &&
		strings.TrimSpace(trimmed[len("basic "):]) == token &&
		isLikelyOpaqueBasicToken(token) {
		return true
	}
	return false
}

func matchIngestPathCandidateFolded(s, folded string, hasLongS, hasDottedI bool) bool {
	if s == "" || strings.IndexByte(s, '/') < 0 {
		return false
	}
	if strings.Contains(folded, "/hooks/v1/") {
		if !hasLongS {
			return true
		}
		if matchSecretRegex(secretIngestPathPattern, s) {
			return true
		}
		if strings.Contains(strings.ToLower(s), "/hooks/v1/") {
			return true
		}
	}
	if strings.Contains(folded, "/v0/webhooks/ingest/") {
		if !hasLongS {
			return true
		}
		if strings.Contains(strings.ToLower(s), "/v0/webhooks/ingest/") {
			return true
		}
	} else if hasDottedI && strings.Contains(strings.ToLower(s), "/v0/webhooks/ingest/") {
		return true
	}
	return false
}

func nextNonStrippableRune(s string, pos int) (r rune, runeStart, nextPos int, ok bool) {
	for pos < len(s) {
		b := s[pos]
		if b < 0x80 {
			if isASCIISpaceOrControl(b) {
				pos++
				continue
			}
			return rune(b), pos, pos + 1, true
		}
		dec, size := utf8.DecodeRuneInString(s[pos:])
		if unicode.IsSpace(dec) || unicode.IsControl(dec) || isInvisibleFormatRune(dec) {
			pos += size
			continue
		}
		return dec, pos, pos + size, true
	}
	return 0, len(s), len(s), false
}

func runeMatchesIngestASCII(r rune, want byte) bool {
	if r < 0x80 {
		b := byte(r)
		if b >= 'A' && b <= 'Z' {
			b += 'a' - 'A'
		}
		return b == want
	}
	switch want {
	case 's':
		return r == '\u017f'
	case 'k':
		return r == '\u212a'
	case 'i':
		return r == '\u0130'
	default:
		return false
	}
}

// containsIngestPathCompact checks matchIngestPathCandidate(stripWhitespaceAndControls(normalized))
// in O(n) time with zero heap allocations on benign text by anchoring on '/'.
func containsIngestPathCompact(normalized string) bool {
	if strings.IndexByte(normalized, '/') < 0 {
		return false
	}
	const hooksTail = "ooks/v1/"
	const v0Tail = "0/webhooks/ingest/"

	for offset := 0; offset < len(normalized); {
		idx := strings.IndexByte(normalized[offset:], '/')
		if idx < 0 {
			return false
		}
		pos := offset + idx
		r1, r1Start, p1, ok := nextNonStrippableRune(normalized, pos+1)
		if !ok {
			return false
		}
		switch r1 {
		case '/':
			offset = r1Start
			continue
		case 'h', 'H':
			var buf [64]byte
			b := append(buf[:0], '/', byte(r1))
			cur := p1
			matched := true
			for ti := 0; ti < len(hooksTail); ti++ {
				rn, _, np, has := nextNonStrippableRune(normalized, cur)
				if !has || !runeMatchesIngestASCII(rn, hooksTail[ti]) {
					matched = false
					break
				}
				b = utf8.AppendRune(b, rn)
				cur = np
			}
			if matched {
				if rn, _, _, has := nextNonStrippableRune(normalized, cur); has {
					b = utf8.AppendRune(b, rn)
				}
				if matchIngestPathCandidate(string(b)) {
					return true
				}
			}
			offset = p1
		case 'v', 'V':
			var buf [128]byte
			b := append(buf[:0], '/', byte(r1))
			cur := p1
			matched := true
			for ti := 0; ti < len(v0Tail); ti++ {
				rn, _, np, has := nextNonStrippableRune(normalized, cur)
				if !has || !runeMatchesIngestASCII(rn, v0Tail[ti]) {
					matched = false
					break
				}
				b = utf8.AppendRune(b, rn)
				cur = np
			}
			if matched && matchIngestPathCandidate(string(b)) {
				return true
			}
			offset = p1
		default:
			offset = p1
		}
	}
	return false
}

func hasValidPercentEscape(s string) bool {
	for offset := 0; offset < len(s); {
		idx := strings.IndexByte(s[offset:], '%')
		if idx < 0 {
			return false
		}
		pos := offset + idx
		if pos+2 < len(s) {
			if _, okHi := fromHexByte(s[pos+1]); okHi {
				if _, okLo := fromHexByte(s[pos+2]); okLo {
					return true
				}
			}
		}
		offset = pos + 1
	}
	return false
}

func hasBasicFollowedByNormalizableSpaceFrom(folded string, start int) bool {
	for offset := start; offset < len(folded); {
		idx := strings.Index(folded[offset:], "basic")
		if idx < 0 {
			return false
		}
		pos := offset + idx + 5
		for pos < len(folded) && (folded[pos] == ' ' || folded[pos] == '\t') {
			pos++
		}
		if pos < len(folded) {
			b := folded[pos]
			if b < 0x80 {
				if isASCIISpaceOrControl(b) {
					return true
				}
			} else {
				r, _ := utf8.DecodeRuneInString(folded[pos:])
				if unicode.IsSpace(r) || unicode.IsControl(r) {
					return true
				}
			}
		}
		offset = offset + idx + 5
	}
	return false
}

func hasLeadingControlRune(s string) bool {
	if s == "" {
		return false
	}
	if b := s[0]; b < 0x80 {
		return b < 0x20 || b == 0x7f
	}
	r, _ := utf8.DecodeRuneInString(s)
	return unicode.IsControl(r)
}

func hasTrailingControlRune(s string) bool {
	if s == "" {
		return false
	}
	if b := s[len(s)-1]; b < 0x80 {
		return b < 0x20 || b == 0x7f
	}
	r, _ := utf8.DecodeLastRuneInString(s)
	return unicode.IsControl(r)
}

type candidateHints struct {
	hasBearer               bool
	hasBegin                bool
	basicHasNormalizableSpc bool
	hasBasic                bool
}

func needsSpacedCandidateCheckFromHints(base string, hints candidateHints) bool {
	if hasValidPercentEscape(base) {
		return true
	}
	if hints.hasBegin || hints.hasBearer || hints.basicHasNormalizableSpc {
		return true
	}
	if hints.hasBasic {
		if hasPrefixLowerASCII(base, "basic\t") {
			return true
		}
		if hasTrailingControlRune(base) && hasPrefixLowerASCII(base, "basic ") {
			return true
		}
		if hasLeadingControlRune(base) {
			return true
		}
	}
	return false
}

func containsSecretMaterialCandidateWithFolded(
	trimmed, folded string,
	hasLongS, hasKelvin, hasDottedI bool,
	checkIngestObfuscated bool,
) (bool, candidateHints) {
	var hints candidateHints
	if strings.HasPrefix(folded, "bearer ") || strings.HasPrefix(folded, "bearer-") {
		return true, hints
	}
	hasNonASCIIFold := hasLongS || hasKelvin
	hasUnderscore := strings.IndexByte(folded, '_') >= 0
	if hasUnderscore {
		if strings.Contains(folded, "whsec_") {
			if !hasLongS || strings.Contains(strings.ToLower(trimmed), "whsec_") {
				return true, hints
			}
		}
		if strings.Contains(folded, "github_pat_") {
			return true, hints
		}
		if hasDottedI && strings.Contains(strings.ToLower(trimmed), "github_pat_") {
			return true, hints
		}
	}
	if checkIngestObfuscated {
		if containsIngestPathMaterial(trimmed) {
			return true, hints
		}
	} else if matchIngestPathCandidateFolded(trimmed, folded, hasLongS, hasDottedI) {
		return true, hints
	}

	hasHyphen := strings.IndexByte(folded, '-') >= 0

	bearerPos := strings.Index(folded, "bearer")
	if bearerPos >= 0 {
		hints.hasBearer = true
		if pos := firstIndexAny(folded[bearerPos:], "bearer ", "bearer\t"); pos >= 0 &&
			matchSecretRegexFrom(secretBearerInlinePattern, trimmed, bearerPos+pos, hasNonASCIIFold) {
			return true, hints
		}
	}
	if pos := strings.Index(folded, "akia"); pos >= 0 &&
		matchSecretRegexFrom(secretAWSAKIAPattern, trimmed, pos, hasNonASCIIFold) {
		return true, hints
	}
	if pos := firstIndexAny(trimmed, "ASIA", "ABIA", "ACCA"); pos >= 0 &&
		matchSecretRegexFrom(secretAWSTempKeyPattern, trimmed, pos, false) {
		return true, hints
	}
	if hasUnderscore {
		if pos := firstIndexAny(folded, "ghp_", "gho_", "ghu_", "ghs_", "ghr_"); pos >= 0 &&
			matchSecretRegexFrom(secretGitHubTokenPattern, trimmed, pos, hasNonASCIIFold) {
			return true, hints
		}
	}
	if hasHyphen {
		if pos := findOpenAIKeyCandidate(folded); pos >= 0 &&
			matchSecretRegexFrom(secretOpenAIKeyPattern, trimmed, pos, hasNonASCIIFold) {
			return true, hints
		}
	}
	if hasUnderscore {
		if pos := firstIndexAny(folded, "k_live_", "k_test_"); pos >= 0 {
			// Prefix is (?:sk|rk)_(?:live|test)_ so back up 1 byte before 'k'.
			start := max(pos-1, 0)
			if matchSecretRegexFrom(secretStripeKeyPattern, trimmed, start, hasNonASCIIFold) {
				return true, hints
			}
		}
	}
	if hasHyphen {
		if beginPos := strings.Index(folded, "-----begin"); beginPos >= 0 {
			hints.hasBegin = true
			if strings.Contains(folded[beginPos:], "-----begin ") &&
				strings.Contains(folded[beginPos:], "private key") &&
				matchSecretRegexFrom(secretPEMPrivatePattern, trimmed, beginPos, hasNonASCIIFold) {
				return true, hints
			}
		}
	}
	basicMatched, hasBasic, basicNormSpace := containsBasicAuthMaterialFolded(trimmed, folded, hasNonASCIIFold)
	if basicMatched {
		return true, hints
	}
	hints.hasBasic = hasBasic
	hints.basicHasNormalizableSpc = basicNormSpace
	if containsExtendedSecretPatternsFolded(trimmed, folded, hasUnderscore, hasHyphen, bearerPos, hasNonASCIIFold) {
		return true, hints
	}
	return false, hints
}

func containsExtendedSecretPatternsFolded(
	cleaned, folded string,
	hasUnderscore, hasHyphen bool,
	bearerPos int,
	hasNonASCIIFold bool,
) bool {
	if hasUnderscore {
		if pos := firstIndexAny(folded, "lin_api_", "lin_oauth_"); pos >= 0 &&
			matchSecretRegexFrom(secretLinearTokenPattern, cleaned, pos, hasNonASCIIFold) {
			return true
		}
	}
	if hasHyphen {
		if xoxPos := strings.Index(folded, "xox"); xoxPos >= 0 {
			if pos := firstIndexAny(folded[xoxPos:], "xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-"); pos >= 0 &&
				matchSecretRegexFrom(secretSlackTokenPattern, cleaned, xoxPos+pos, hasNonASCIIFold) {
				return true
			}
		}
		if pos := strings.Index(folded, "glpat-"); pos >= 0 &&
			matchSecretRegexFrom(secretGitLabPATPattern, cleaned, pos, hasNonASCIIFold) {
			return true
		}
	}
	if pos := findURLCredentialsCandidate(cleaned); pos >= 0 &&
		matchSecretRegexFrom(secretURLCredentialsPattern, cleaned, pos, false) {
		return true
	}
	if bearerPos >= 0 {
		if pos := firstIndexAny(folded[bearerPos:], "bearer ", "bearer\t", "bearer\r", "bearer\n"); pos >= 0 &&
			matchSecretRegexFrom(secretBearerMultilinePattern, cleaned, bearerPos+pos, hasNonASCIIFold) {
			return true
		}
	}
	return false
}

// containsAnyRedactedMaterial evaluates containsSecretMaterial(cleaned),
// containsWebhookIDMaterial(cleaned), and (when includeDirectIngestAndSec is
// true) untrimmed containsIngestPathMaterial(cleaned) and
// secretWebhookSecPattern.MatchString(cleaned) in a single unified
// normalization pass. cleaned must already be sanitized (valid UTF-8, no NUL).
func containsAnyRedactedMaterial(cleaned string, includeDirectIngestAndSec bool) bool {
	return containsAnyRedactedMaterialWithNorm(cleaned, "", false, includeDirectIngestAndSec)
}

func containsAnyRedactedMaterialWithNorm(
	cleaned, precomputedNormCleaned string,
	hasPrecomputedNorm bool,
	includeDirectIngestAndSec bool,
) bool {
	trimmed := strings.TrimSpace(cleaned)
	if trimmed == "" {
		return false
	}

	foldedTrimmed, hasLongS, hasKelvin, hasDottedI := foldForPrefilter(trimmed)
	hasNonASCIIFold := hasLongS || hasKelvin
	matched, hints := containsSecretMaterialCandidateWithFolded(trimmed, foldedTrimmed, hasLongS, hasKelvin, hasDottedI, false)
	if matched {
		return true
	}
	// Go RE2 \s only matches ASCII whitespace [\t\n\f\r ], whereas strings.TrimSpace
	// also strips Unicode spaces (e.g. U+00A0). When callers also invoke untrimmed
	// containsIngestPathMaterial(cleaned) and U+017F is present, check
	// secretIngestPathPattern against cleaned so trailing Unicode whitespace after
	// "/hook\u017f/v1/" matches identically to un-trimmed checks.
	if includeDirectIngestAndSec && hasLongS && len(trimmed) != len(cleaned) &&
		strings.Contains(foldedTrimmed, "/hooks/v1/") &&
		matchSecretRegex(secretIngestPathPattern, cleaned) {
		return true
	}
	if includeDirectIngestAndSec && strings.IndexByte(foldedTrimmed, '_') >= 0 {
		if pos := strings.Index(foldedTrimmed, "whsec_"); pos >= 0 &&
			matchSecretRegexFrom(secretWebhookSecPattern, trimmed, pos, hasNonASCIIFold) {
			return true
		}
	}
	if containsWebhookIDDirectFolded(trimmed, foldedTrimmed, hasNonASCIIFold) {
		return true
	}

	var normCleaned string
	var normRaw string
	if len(trimmed) == len(cleaned) {
		if hasPrecomputedNorm {
			normRaw = precomputedNormCleaned
		} else {
			normRaw = normalizeObfuscatedMaterialPreSanitized(trimmed)
		}
		normCleaned = normRaw
	} else {
		if hasPrecomputedNorm {
			normCleaned = precomputedNormCleaned
		} else {
			normCleaned = normalizeObfuscatedMaterialPreSanitized(cleaned)
		}
		normRaw = normalizeObfuscatedMaterialPreSanitized(trimmed)
	}

	if containsIngestPathCompact(normCleaned) {
		return true
	}
	if normRaw != normCleaned && containsIngestPathCompact(normRaw) {
		return true
	}
	if matchesWebhookIDSplit(normCleaned) {
		return true
	}

	normTrimmed := strings.TrimSpace(normRaw)
	base := trimmed
	baseHints := hints
	if normTrimmed != "" && normTrimmed != trimmed {
		foldedNorm, normLongS, normKelvin, normDottedI := foldForPrefilter(normTrimmed)
		normMatched, normHints := containsSecretMaterialCandidateWithFolded(normTrimmed, foldedNorm, normLongS, normKelvin, normDottedI, false)
		if normMatched {
			return true
		}
		if hasValidPercentEscape(normTrimmed) && containsIngestPathMaterial(normTrimmed) {
			return true
		}
		if containsWebhookIDDirectFolded(normTrimmed, foldedNorm, normLongS || normKelvin) {
			return true
		}
		base = normTrimmed
		baseHints = normHints
	}

	if normCleaned != cleaned && normCleaned != normTrimmed {
		foldedNormCleaned, ncLongS, ncKelvin, _ := foldForPrefilter(normCleaned)
		if containsWebhookIDDirectFolded(normCleaned, foldedNormCleaned, ncLongS || ncKelvin) {
			return true
		}
		if includeDirectIngestAndSec && ncLongS && strings.Contains(foldedNormCleaned, "/hooks/v1/") &&
			matchSecretRegex(secretIngestPathPattern, normCleaned) {
			return true
		}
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

type preparedSecretToken struct {
	rawLower     string
	cleanedToken string
	compactToken string
	anchorIdx    int
	anchorByte   byte
	asciiOnly    bool
	anchorCaseEq bool
}

func prepareSecretToken(secretToken string) preparedSecretToken {
	rawLower := strings.ToLower(strings.TrimSpace(secretToken))
	cleanedToken := strings.ToLower(strings.TrimSpace(stripInvisibleFormatRunes(sanitizeWebhookString(secretToken))))
	if cleanedToken == "" {
		return preparedSecretToken{rawLower: rawLower}
	}
	compactToken := stripWhitespaceAndControls(cleanedToken)
	tok := preparedSecretToken{
		rawLower:     rawLower,
		cleanedToken: cleanedToken,
		compactToken: compactToken,
	}
	if compactToken == "" {
		return tok
	}
	asciiOnly := true
	anchorIdx := 0
	bestScore := -1
	for i := 0; i < len(compactToken); i++ {
		b := compactToken[i]
		if b >= 0x80 {
			asciiOnly = false
			break
		}
		var score int
		switch {
		case b < '0' || (b > '9' && b < 'a') || b > 'z':
			score = 2 // punctuation such as '_' or '-': rare and case-invariant
		case b >= '0' && b <= '9':
			score = 1 // digit: case-invariant
		default:
			score = 0
		}
		if score > bestScore {
			bestScore = score
			anchorIdx = i
		}
	}
	tok.asciiOnly = asciiOnly
	if asciiOnly {
		tok.anchorIdx = anchorIdx
		tok.anchorByte = compactToken[anchorIdx]
		tok.anchorCaseEq = tok.anchorByte < 'a' || tok.anchorByte > 'z'
	}
	return tok
}

func matchCompactForward(s string, start int, wantASCII string) bool {
	pos := start
	for wi := 0; wi < len(wantASCII); wi++ {
		for pos < len(s) {
			b := s[pos]
			if b < 0x80 {
				if isASCIISpaceOrControl(b) {
					pos++
					continue
				}
				break
			}
			r, size := utf8.DecodeRuneInString(s[pos:])
			if unicode.IsSpace(r) || unicode.IsControl(r) || isInvisibleFormatRune(r) {
				pos += size
				continue
			}
			break
		}
		if pos >= len(s) {
			return false
		}
		b := s[pos]
		if b < 0x80 {
			if b >= 'A' && b <= 'Z' {
				b += 'a' - 'A'
			}
			if b != wantASCII[wi] {
				return false
			}
			pos++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[pos:])
		if unicode.ToLower(r) != rune(wantASCII[wi]) {
			return false
		}
		pos += size
	}
	return true
}

func matchCompactBackward(s string, end int, wantASCII string) bool {
	pos := end
	for wi := len(wantASCII) - 1; wi >= 0; wi-- {
		for pos > 0 {
			b := s[pos-1]
			if b < 0x80 {
				if isASCIISpaceOrControl(b) {
					pos--
					continue
				}
				break
			}
			r, size := utf8.DecodeLastRuneInString(s[:pos])
			if unicode.IsSpace(r) || unicode.IsControl(r) || isInvisibleFormatRune(r) {
				pos -= size
				continue
			}
			break
		}
		if pos <= 0 {
			return false
		}
		b := s[pos-1]
		if b < 0x80 {
			if b >= 'A' && b <= 'Z' {
				b += 'a' - 'A'
			}
			if b != wantASCII[wi] {
				return false
			}
			pos--
			continue
		}
		r, size := utf8.DecodeLastRuneInString(s[:pos])
		if unicode.ToLower(r) != rune(wantASCII[wi]) {
			return false
		}
		pos -= size
	}
	return true
}

func containsCompactLower(s string, tok preparedSecretToken) bool {
	if !tok.asciiOnly {
		return strings.Contains(strings.ToLower(stripWhitespaceAndControls(s)), tok.compactToken)
	}
	if tok.anchorCaseEq {
		for offset := 0; offset < len(s); {
			idx := strings.IndexByte(s[offset:], tok.anchorByte)
			if idx < 0 {
				return false
			}
			pos := offset + idx
			if matchCompactBackward(s, pos, tok.compactToken[:tok.anchorIdx]) &&
				matchCompactForward(s, pos+1, tok.compactToken[tok.anchorIdx+1:]) {
				return true
			}
			offset = pos + 1
		}
		return false
	}

	c0 := tok.compactToken[0]
	u0 := c0 - ('a' - 'A')
	rest := tok.compactToken[1:]
	for i := 0; i < len(s); {
		b := s[i]
		if b < 0x80 {
			if b == c0 || b == u0 {
				if matchCompactForward(s, i+1, rest) {
					return true
				}
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if unicode.ToLower(r) == rune(c0) && matchCompactForward(s, i+size, rest) {
			return true
		}
		i += size
	}
	return false
}

func containsNormalizedTokenWithNorm(cleanedVal, normalizedVal string, tok preparedSecretToken) bool {
	if tok.cleanedToken == "" || cleanedVal == "" {
		return false
	}
	if tok.compactToken == "" {
		if strings.Contains(strings.ToLower(cleanedVal), tok.cleanedToken) {
			return true
		}
		return normalizedVal != cleanedVal && strings.Contains(strings.ToLower(normalizedVal), tok.cleanedToken)
	}
	if normalizedVal != cleanedVal && strings.Contains(strings.ToLower(cleanedVal), tok.cleanedToken) {
		return true
	}
	return containsCompactLower(normalizedVal, tok)
}

func containsNormalizedTokenPrepared(cleanedVal string, tok preparedSecretToken) bool {
	if tok.cleanedToken == "" || cleanedVal == "" {
		return false
	}
	normalizedVal := normalizeObfuscatedMaterialPreSanitized(cleanedVal)
	return containsNormalizedTokenWithNorm(cleanedVal, normalizedVal, tok)
}

func redactAgentTextPrepared(value string, tok preparedSecretToken) string {
	if value == "" {
		return ""
	}
	if value == RedactedPreviewValue {
		return RedactedPreviewValue
	}
	cleaned := strings.ToValidUTF8(value, "")
	cleaned = strings.ReplaceAll(cleaned, "\x00", "")
	if tok.cleanedToken == "" && tok.rawLower != "" && strings.Contains(strings.ToLower(value), tok.rawLower) {
		return RedactedPreviewValue
	}
	var normCleaned string
	hasNorm := false
	if tok.cleanedToken != "" {
		normCleaned = normalizeObfuscatedMaterialPreSanitized(cleaned)
		hasNorm = true
		if containsNormalizedTokenWithNorm(cleaned, normCleaned, tok) {
			return RedactedPreviewValue
		}
	}
	if containsAnyRedactedMaterialWithNorm(cleaned, normCleaned, hasNorm, true) {
		return RedactedPreviewValue
	}
	return cleaned
}

// redactPreviewMapWithToken performs the exact combined semantics of
// RedactSensitiveTokenInMap(RedactPreviewMap(m), secretToken) in a single pass.
func redactPreviewMapWithToken(m map[string]any, secretToken string) map[string]any {
	if len(m) == 0 {
		return map[string]any{}
	}
	tok := prepareSecretToken(secretToken)
	return redactPreviewMapWithPreparedToken(m, tok)
}

func redactPreviewMapWithPreparedToken(m map[string]any, tok preparedSecretToken) map[string]any {
	if len(m) == 0 {
		return map[string]any{}
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		safeKey := redactAgentTextPrepared(k, tok)
		if isSensitivePreviewKey(k) || safeKey != k {
			out[safeKey] = RedactedPreviewValue
			continue
		}
		redactedVal := redactPreviewValueWithPreparedToken(v, tok)
		if existing, exists := out[safeKey]; exists && existing == RedactedPreviewValue {
			continue
		}
		out[safeKey] = redactedVal
	}
	return out
}

func redactPreviewValueWithPreparedToken(v any, tok preparedSecretToken) any {
	switch x := v.(type) {
	case map[string]any:
		return redactPreviewMapWithPreparedToken(x, tok)
	case []any:
		out := make([]any, len(x))
		for i, elem := range x {
			out[i] = redactPreviewValueWithPreparedToken(elem, tok)
		}
		return out
	case string:
		return redactAgentTextPrepared(x, tok)
	default:
		return v
	}
}
