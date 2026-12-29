package privacy

import (
	"bytes"
	"encoding/base64"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	maxLenientUnwrappedLookaheadTokens = 16
	maxLenientUnwrappedLookaheadBytes  = 256
	minShortRawURLBinaryAutoBlockBytes = 16
	midShortRawURLBinaryAutoBlockBytes = 32
)

// lenientPercentDecode performs a single-pass, best-effort percent decode that
// decodes every valid %HH octet while preserving malformed percent sequences
// (such as %ZZ, %2, or a trailing %) verbatim. pctChanged reports whether at
// least one %HH escape was decoded; anyChanged also includes '+' -> ' ' when
// plusAsSpace is true.
func lenientPercentDecode(s string, plusAsSpace bool) (decoded string, pctChanged bool, anyChanged bool) {
	if strings.IndexByte(s, '%') < 0 && (!plusAsSpace || strings.IndexByte(s, '+') < 0) {
		return s, false, false
	}
	var b strings.Builder
	for i := 0; i < len(s); {
		c := s[i]
		if plusAsSpace && c == '+' {
			if !anyChanged {
				b.Grow(len(s))
				b.WriteString(s[:i])
			}
			b.WriteByte(' ')
			anyChanged = true
			i++
			continue
		}
		if c == '%' {
			if oct, ok := decodePercentOctet(s, i); ok {
				if !anyChanged {
					b.Grow(len(s))
					b.WriteString(s[:i])
				}
				b.WriteByte(oct)
				pctChanged = true
				anyChanged = true
				i += 3
				continue
			}
		}
		if anyChanged {
			b.WriteByte(c)
		}
		i++
	}
	if !anyChanged {
		return s, false, false
	}
	return b.String(), pctChanged, true
}

func appendBoundedPercentDecodedSlotsLenient(
	raw string,
	structuredOnly bool,
	strictTracker opaqueTokenChecker,
	slots *[]textSlot,
) {
	if strings.IndexByte(raw, '%') < 0 {
		return
	}
	seen := map[string]struct{}{raw: {}}
	emitDecoded := func(s string) {
		if s == "" {
			return
		}
		if _, dup := seen[s]; dup {
			return
		}
		seen[s] = struct{}{}
		appendReadOnlyTextSlot(s, structuredOnly, slots)
		appendCompactTokenSubScans(s, strictTracker, slots)
		appendStringEncodedInspectionSlots(s, strictTracker, slots)
	}

	curPath := raw
	curQuery := raw
	for range maxPercentDecodeLayers {
		advanced := false
		if curPath != "" && strings.IndexByte(curPath, '%') >= 0 {
			if nextPath, pctChanged, _ := lenientPercentDecode(curPath, false); pctChanged && nextPath != curPath {
				emitDecoded(nextPath)
				curPath = nextPath
				advanced = true
			} else {
				curPath = ""
			}
		} else {
			curPath = ""
		}
		if curQuery != "" && strings.IndexByte(curQuery, '%') >= 0 {
			if nextQuery, pctChanged, anyChanged := lenientPercentDecode(curQuery, true); anyChanged && nextQuery != curQuery {
				emitDecoded(nextQuery)
				if pctChanged {
					curQuery = nextQuery
					advanced = true
				} else {
					curQuery = ""
				}
			} else {
				curQuery = ""
			}
		} else {
			curQuery = ""
		}
		if !advanced {
			return
		}
	}

	if strictTracker == nil {
		return
	}
	if curPath != "" && strings.IndexByte(curPath, '%') >= 0 {
		if _, pctChanged, _ := lenientPercentDecode(curPath, false); pctChanged {
			strictTracker(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
			return
		}
	}
	if curQuery != "" && strings.IndexByte(curQuery, '%') >= 0 {
		if _, pctChanged, _ := lenientPercentDecode(curQuery, true); pctChanged {
			strictTracker(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
		}
	}
}

func appendNestedQueryPercentDecodes(s string, emit func(string), depthExceeded *bool) {
	curPath := s
	curQuery := s
	for range 2 {
		advanced := false
		if curPath != "" && strings.IndexByte(curPath, '%') >= 0 {
			if nextPath, pctChanged, _ := lenientPercentDecode(curPath, false); pctChanged && nextPath != curPath {
				emit(nextPath)
				curPath = nextPath
				advanced = true
			} else {
				curPath = ""
			}
		} else {
			curPath = ""
		}
		if curQuery != "" && strings.IndexByte(curQuery, '%') >= 0 {
			if nextQuery, pctChanged, anyChanged := lenientPercentDecode(curQuery, true); anyChanged && nextQuery != curQuery {
				emit(nextQuery)
				if pctChanged {
					curQuery = nextQuery
					advanced = true
				} else {
					curQuery = ""
				}
			} else {
				curQuery = ""
			}
		} else {
			curQuery = ""
		}
		if !advanced {
			return
		}
	}
	if curPath != "" && strings.IndexByte(curPath, '%') >= 0 {
		if _, pctChanged, _ := lenientPercentDecode(curPath, false); pctChanged {
			*depthExceeded = true
			return
		}
	}
	if curQuery != "" && strings.IndexByte(curQuery, '%') >= 0 {
		if _, pctChanged, _ := lenientPercentDecode(curQuery, true); pctChanged {
			*depthExceeded = true
		}
	}
}

func appendNestedPathPercentDecodes(s string, emit func(string), depthExceeded *bool) {
	cur := s
	for range 2 {
		if strings.IndexByte(cur, '%') < 0 {
			return
		}
		next, pctChanged, _ := lenientPercentDecode(cur, false)
		if !pctChanged || next == cur {
			return
		}
		emit(next)
		cur = next
	}
	if strings.IndexByte(cur, '%') >= 0 {
		if _, pctChanged, _ := lenientPercentDecode(cur, false); pctChanged {
			*depthExceeded = true
		}
	}
}

// isZeroWidthFormatRuneExpanded matches every Unicode format control (Cf:
// ZWSP/ZWNJ/ZWJ/BOM/WJ/BiDi marks & isolates/invisible math/Tag characters),
// soft hyphen, CGJ, MVS, variation selectors (BMP + supplemental), and the
// full Unicode Tag block with a zero-allocation ASCII fast path.
func isZeroWidthFormatRuneExpanded(r rune) bool {
	if r < 0x80 {
		return false
	}
	return r == 0x00AD ||
		r == 0x034F ||
		r == 0x180E ||
		(r >= 0xFE00 && r <= 0xFE0F) ||
		(r >= 0xE0000 && r <= 0xE007F) ||
		(r >= 0xE0100 && r <= 0xE01EF) ||
		unicode.Is(unicode.Cf, r)
}

func normalizeFullwidthASCIIRune(r rune) (rune, bool) {
	if r >= 0xFF01 && r <= 0xFF5E {
		return r - 0xFEE0, true
	}
	if r == 0x3000 {
		return ' ', true
	}
	return r, false
}

// needsInvisibleOrFullwidthNormalize returns false with zero allocations for
// all pure-ASCII strings and for non-ASCII strings without invisible format
// runes or fullwidth ASCII characters.
func needsInvisibleOrFullwidthNormalize(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return needsInvisibleOrFullwidthNormalizeSlow(s[i:])
		}
	}
	return false
}

func needsInvisibleOrFullwidthNormalizeSlow(s string) bool {
	for _, r := range s {
		if r < 0x80 {
			continue
		}
		if isZeroWidthFormatRuneExpanded(r) {
			return true
		}
		if _, ok := normalizeFullwidthASCIIRune(r); ok {
			return true
		}
	}
	return false
}

func normalizeInvisibleAndFullwidth(s string) string {
	if !needsInvisibleOrFullwidthNormalize(s) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if isZeroWidthFormatRuneExpanded(r) {
			continue
		}
		if mapped, ok := normalizeFullwidthASCIIRune(r); ok {
			b.WriteByte(byte(mapped))
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func normalizeInvisibleAndFullwidthWithMap(s string) (normalized string, origStart []int, origEnd []int) {
	var b strings.Builder
	b.Grow(len(s))
	origStart = make([]int, 0, len(s))
	origEnd = make([]int, 0, len(s))
	for i := 0; i < len(s); {
		if s[i] < 0x80 {
			b.WriteByte(s[i])
			origStart = append(origStart, i)
			origEnd = append(origEnd, i+1)
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if isZeroWidthFormatRuneExpanded(r) {
			i += size
			continue
		}
		if mapped, ok := normalizeFullwidthASCIIRune(r); ok {
			b.WriteByte(byte(mapped))
			origStart = append(origStart, i)
			origEnd = append(origEnd, i+size)
			i += size
			continue
		}
		for k := 0; k < size; k++ {
			b.WriteByte(s[i+k])
			origStart = append(origStart, i+k)
			origEnd = append(origEnd, i+k+1)
		}
		i += size
	}
	return b.String(), origStart, origEnd
}

// isStrictDataURIDelimiterPrefix reports whether prev is a non-alphanumeric
// ASCII separator prefix immediately before "data:" whose covert parameters
// must still be inspected in Strict mode (including ',', ';', '|', '/', '=', ':').
func isStrictDataURIDelimiterPrefix(prev byte) bool {
	if prev == 0 || isASCIIWhitespace(prev) || isAlphaNum(prev) {
		return false
	}
	return prev < 0x80
}

func isRFCSanitizePrefixBeforeDataURI(prev byte) bool {
	switch prev {
	case ':', ',', ';', '|', '/':
		return true
	default:
		return false
	}
}

func peekUnwrappedBase64RunToken(s string, pos, limit int, prev byte) (tok string, nextPos int, trimmedRight bool, ok bool) {
	wsEnd := pos
	newlines := 0
	for wsEnd < limit && isASCIIWhitespace(s[wsEnd]) {
		if s[wsEnd] == '\n' {
			newlines++
		} else if s[wsEnd] == '\r' && (wsEnd+1 >= limit || s[wsEnd+1] != '\n') {
			newlines++
		}
		wsEnd++
	}
	if wsEnd == pos || newlines >= 2 || wsEnd >= limit {
		return "", pos, false, false
	}
	tokEnd := wsEnd
	for tokEnd < limit && !isASCIIWhitespace(s[tokEnd]) {
		if prev == '=' && (s[tokEnd] == ']' || s[tokEnd] == ')' || s[tokEnd] == '>' || s[tokEnd] == '}' || s[tokEnd] == '"' || s[tokEnd] == '\'') {
			break
		}
		tokEnd++
	}
	rawTok := s[wsEnd:tokEnd]
	clean := strings.TrimRight(rawTok, `'"<>)]}.!?;,:`)
	if clean == "" || !isBase64OrPercentToken(clean) {
		return "", pos, false, false
	}
	return clean, tokEnd, len(clean) < len(rawTok), true
}

// isValidUnwrappedBase64RunContinuation looks ahead across a small bounded run
// of consecutive whitespace-separated base64 chunks (such as 3-char chunks
// "MTIz LTQ 1LT Y3O Dk=") and reports whether joining 2..K chunks yields either
// explicitly padded base64 ending in '=' / '==' (length % 4 == 0) or aligned
// base64 that decodes cleanly to valid auditable UTF-8 text.
func isValidUnwrappedBase64RunContinuation(
	s string,
	tokEnd, limit int,
	prev byte,
	firstUnesc string,
	firstWasOrdinaryProse bool,
) bool {
	var joined strings.Builder
	joined.WriteString(firstUnesc)
	hasNonProse := !firstWasOrdinaryProse
	pos := tokEnd

	for step := 1; step < maxLenientUnwrappedLookaheadTokens; step++ {
		tok, nextPos, trimmedRight, ok := peekUnwrappedBase64RunToken(s, pos, limit, prev)
		if !ok {
			return false
		}
		unesc := unescapePercentIfNeeded(tok)
		if unesc == "" || joined.Len()+len(unesc) > maxLenientUnwrappedLookaheadBytes {
			return false
		}
		if !isOrdinaryProseWord(unesc) {
			hasNonProse = true
		}
		joined.WriteString(unesc)
		cand := joined.String()

		if strings.ContainsRune(unesc, '=') {
			if hasValidTrailingBase64Pad(cand) {
				if _, decOK := decodeBoundedBase64(cand); decOK {
					return true
				}
			}
			return false
		}
		if len(cand)%4 == 0 && hasNonProse {
			if dec, decOK := decodeBoundedBase64(cand); decOK && isValidAuditableTextBytes(dec) {
				return true
			}
		}
		if trimmedRight {
			return false
		}
		pos = nextPos
	}
	return false
}

// isShortLineBinaryContinuation detects short-line (<32 char) unpadded binary
// base64 tails following a line break inside an unwrapped data:;base64, URI
// (e.g. "data:text/plain;base64,SGVsbG8gd29ybGQh\n/wAA/wAA") while rejecting
// benign acronyms, prose lines, and clean media types such as application/json.
func isShortLineBinaryContinuation(nextUnesc string, nextDec []byte) bool {
	if len(nextUnesc) < 4 || len(nextUnesc)%4 != 0 || !isCompactBase64Token(nextUnesc) {
		return false
	}
	if isOrdinaryProseWord(nextUnesc) || isAllUpperASCIIWord(nextUnesc) ||
		isUUIDShapeStrict(nextUnesc) || isGitSHAShape(nextUnesc) ||
		isHexDigestToken(nextUnesc) || isBenignModelPathSegment(nextUnesc) ||
		isDatedProtocolTag(nextUnesc) || isLowercaseBenignPathSlug(nextUnesc) ||
		isUpperSnakeCaseIdentifier(nextUnesc) || allASCIIBase10(nextUnesc) {
		return false
	}
	if strings.ContainsAny(nextUnesc, "+/") {
		if isMediaTypeShape(nextUnesc) {
			return false
		}
		if strings.ContainsRune(nextUnesc, '/') && !strings.ContainsRune(nextUnesc, '+') && isAllLowerSlashPath(nextUnesc) {
			return false
		}
		return true
	}
	if len(nextUnesc) >= 8 && (hasBinaryFileMagic(nextDec) || bytes.IndexByte(nextDec, 0) >= 0) {
		return true
	}
	return false
}

func isAllLowerSlashPath(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '/' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

// decodeUTF16TextIfLikely decodes UTF-16LE or UTF-16BE byte payloads (with or
// without BOM, minimum 8 bytes / 4 code units) into UTF-8 text when at least
// 75% of high bytes are 0x00 and decoded runes are printable auditable text.
func decodeUTF16TextIfLikely(b []byte) (string, bool) {
	if len(b) < 8 {
		return "", false
	}
	var littleEndian bool
	payload := b
	hasBOM := false
	if len(b) >= 10 && b[0] == 0xFF && b[1] == 0xFE {
		littleEndian = true
		payload = b[2:]
		hasBOM = true
	} else if len(b) >= 10 && b[0] == 0xFE && b[1] == 0xFF {
		littleEndian = false
		payload = b[2:]
		hasBOM = true
	}
	if len(payload) < 8 || len(payload)%2 != 0 {
		return "", false
	}
	pairs := len(payload) / 2
	if !hasBOM {
		evenZero, oddZero := 0, 0
		for i := 0; i < len(payload); i += 2 {
			if payload[i] == 0 {
				evenZero++
			}
			if payload[i+1] == 0 {
				oddZero++
			}
		}
		leLikely := oddZero*4 >= pairs*3 && evenZero*2 < pairs
		beLikely := evenZero*4 >= pairs*3 && oddZero*2 < pairs
		if leLikely == beLikely {
			return "", false
		}
		littleEndian = leLikely
	}
	units := make([]uint16, pairs)
	for i := 0; i < pairs; i++ {
		if littleEndian {
			units[i] = uint16(payload[2*i]) | (uint16(payload[2*i+1]) << 8)
		} else {
			units[i] = (uint16(payload[2*i]) << 8) | uint16(payload[2*i+1])
		}
	}
	runes := utf16.Decode(units)
	var out strings.Builder
	out.Grow(len(runes))
	printable := 0
	for _, r := range runes {
		if r == 0 || r == utf8.RuneError || (r < 0x20 && r != '\t' && r != '\n' && r != '\r') || r == 0x7f {
			return "", false
		}
		if unicode.IsPrint(r) {
			printable++
		}
		out.WriteRune(r)
	}
	if printable < 4 {
		return "", false
	}
	return out.String(), true
}

func hasDisallowedControlByte(b []byte) bool {
	for _, c := range b {
		if c == 0 || (c < 0x20 && c != '\t' && c != '\n' && c != '\r') || c == 0x7f {
			return true
		}
	}
	return false
}

// isPureHexOrHyphenHex reports whether s is a single-case hexadecimal string
// (or hyphen-separated single-case hex segments such as W3C traceparent or
// OpenAI resp_ hex IDs) of length >= 16 containing both digits and hex letters.
func isPureHexOrHyphenHex(s string) bool {
	if len(s) < 16 {
		return false
	}
	var hasDigit, hasLower, hasUpper bool
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= '0' && c <= '9':
			hasDigit = true
		case c >= 'a' && c <= 'f':
			hasLower = true
		case c >= 'A' && c <= 'F':
			hasUpper = true
		case c == '-':
		default:
			return false
		}
	}
	return hasDigit && (hasLower != hasUpper)
}

// isLowercasePrefixHexID recognizes benign lowercase hyphen/underscore-delimited
// IDs whose long alphanumeric segment is pure lowercase hex (for example
// X-Magpie-Session "lingerx-<24hex>" or "commit-<40hex>"), while rejecting
// URL-safe base64 blobs containing edge or consecutive separators such as "-_".
func isLowercasePrefixHexID(s string) bool {
	if len(s) < 16 || len(s) > 128 {
		return false
	}
	if s[0] == '-' || s[0] == '_' || s[len(s)-1] == '-' || s[len(s)-1] == '_' {
		return false
	}
	hasHexSeg := false
	segStart := 0
	for i := 0; i <= len(s); i++ {
		if i < len(s) {
			c := s[i]
			if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') {
				continue
			}
			if c != '-' && c != '_' {
				return false
			}
			if i == segStart {
				return false
			}
		}
		seg := s[segStart:i]
		if len(seg) >= 16 {
			if !isAllLowerASCIIHex(seg) {
				return false
			}
			hasHexSeg = true
		}
		segStart = i + 1
	}
	return hasHexSeg
}

func isAllLowerASCIIHex(s string) bool {
	if s == "" {
		return false
	}
	var hasDigit, hasHexAlpha bool
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= '0' && c <= '9':
			hasDigit = true
		case c >= 'a' && c <= 'f':
			hasHexAlpha = true
		default:
			return false
		}
	}
	return hasDigit && hasHexAlpha
}

func hasEdgeOrConsecutiveSlugSep(s string) bool {
	if s == "" {
		return false
	}
	isSep := func(c byte) bool { return c == '-' || c == '_' || c == '.' }
	if isSep(s[0]) || isSep(s[len(s)-1]) {
		return true
	}
	for i := 1; i < len(s); i++ {
		if isSep(s[i]) && isSep(s[i-1]) {
			return true
		}
	}
	return false
}

// isStrictOpaqueShortRawURLBinary detects <64-byte RawURLEncoding opaque binary
// blobs (>=16 decoded bytes / >=22 encoded chars) while preserving ordinary
// identifiers, words, UUIDs, hashes, provider IDs, and benign slugs.
func isStrictOpaqueShortRawURLBinary(compact string, decoded []byte) bool {
	if len(decoded) < minShortRawURLBinaryAutoBlockBytes {
		return false
	}
	if isAllUpperASCIIWord(compact) ||
		(isLowercaseBenignPathSlug(compact) && !hasEdgeOrConsecutiveSlugSep(compact)) ||
		isUpperSnakeCaseIdentifier(compact) || allASCIIBase10(compact) ||
		isPureHexOrHyphenHex(compact) || isLowercasePrefixHexID(compact) {
		return false
	}
	hasNul := bytes.IndexByte(decoded, 0) >= 0
	hasBadBinary := hasNul || !utf8.Valid(decoded) || hasDisallowedControlByte(decoded)
	if !hasBadBinary {
		return false
	}
	if isPureASCIIWord(compact) {
		return hasNul
	}
	if len(decoded) >= midShortRawURLBinaryAutoBlockBytes {
		return true
	}
	if hasNul || strings.ContainsAny(compact, "-_") {
		return true
	}
	return shannonEntropy(compact) >= 3.5
}

func compactSubScanBase64Tracker(raw string, trusted opaqueTokenChecker) opaqueTokenChecker {
	if trusted == nil || len(raw) > 56 || !isKnownProviderIDPrefixToken(raw) {
		return trusted
	}
	if strings.ContainsAny(raw, "+/=") {
		return trusted
	}
	return func(kind opaqueTokenKind, value string) bool {
		if kind == strictBinaryBase64RecordKind {
			return false
		}
		return trusted(kind, value)
	}
}

// looksLikeStandaloneBase643236 allows leading/trailing horizontal indentation
// per line, shorter lines (>=4 chars), and unequal line lengths when every
// non-empty line is strictly base64 alphabet without internal horizontal spaces.
func looksLikeStandaloneBase643236(raw string) bool {
	trimmed := strings.Trim(raw, " \t\r\n")
	if len(trimmed) < 12 {
		return false
	}
	nonWS := 0
	lineCount := 0
	allOrdinaryProse := true
	allWordOrIdent := true
	hasPadOrStdSym := false
	hasMixedSignal := false
	sawPad := false

	start := 0
	for start <= len(trimmed) {
		nl := strings.IndexByte(trimmed[start:], '\n')
		var line string
		if nl < 0 {
			line = trimmed[start:]
			start = len(trimmed) + 1
		} else {
			line = trimmed[start : start+nl]
			start += nl + 1
		}
		line = strings.Trim(line, " \t\r")
		if line == "" {
			if lineCount > 0 && start <= len(trimmed) {
				return false
			}
			continue
		}
		if sawPad {
			return false
		}
		padInLine := 0
		for i := 0; i < len(line); i++ {
			c := line[i]
			switch {
			case c == '=':
				padInLine++
				if padInLine > 2 {
					return false
				}
				sawPad = true
				hasPadOrStdSym = true
				hasMixedSignal = true
				nonWS++
			case (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
				c == '+' || c == '/' || c == '-' || c == '_':
				if padInLine > 0 {
					return false
				}
				if c == '+' || c == '/' {
					hasPadOrStdSym = true
				}
				if (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '+' || c == '/' || c == '-' || c == '_' {
					hasMixedSignal = true
				}
				nonWS++
			default:
				return false
			}
		}
		if !isOrdinaryProseWord(line) {
			allOrdinaryProse = false
		}
		if !isPureASCIIWord(line) && !isUpperSnakeCaseIdentifier(line) && !isLowercaseBenignPathSlug(line) {
			allWordOrIdent = false
		}
		lineCount++
	}
	if nonWS < 12 {
		return false
	}
	if lineCount > 1 && (!hasMixedSignal || allOrdinaryProse || (allWordOrIdent && !hasPadOrStdSym)) {
		return false
	}
	return true
}

// appendMultilineWrappedBase64Slots scans multi-line strings (including
// prose-prefixed or space/tab-indented wrapped base64 blocks) for contiguous
// runs of >=2 base64 lines, joining and decoding each run with bounded budgets.
func appendMultilineWrappedBase64Slots(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if !strings.ContainsAny(raw, "\r\n") {
		return
	}
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	var run []string
	runBytes := 0
	runsChecked := 0

	flushRun := func() {
		if len(run) < 2 {
			run = run[:0]
			runBytes = 0
			return
		}
		lines := run
		totalLen := runBytes
		run = run[:0]
		runBytes = 0

		allOrdinaryProse := true
		allWordOrSnake := true
		hasPadOrStdSym := false
		uniformWrap := len(lines[0]) >= 16 && len(lines[0])%4 == 0
		for idx, ln := range lines {
			if !isOrdinaryProseWord(ln) {
				allOrdinaryProse = false
			}
			if !isPureASCIIWord(ln) && !isUpperSnakeCaseIdentifier(ln) && !isLowercaseBenignPathSlug(ln) {
				allWordOrSnake = false
			}
			if strings.ContainsAny(ln, "+/=") {
				hasPadOrStdSym = true
			}
			if idx < len(lines)-1 && len(ln) != len(lines[0]) {
				uniformWrap = false
			}
		}
		if allOrdinaryProse {
			return
		}
		if totalLen > maxEncoded {
			if trusted != nil && !allWordOrSnake {
				trusted(strictOversizedBase64RecordKind, "oversized_base64")
			}
			return
		}
		if totalLen < 12 || runsChecked >= 64 {
			return
		}
		runsChecked++
		joined := strings.Join(lines, "")
		decoded, ok := decodeBoundedBase64(joined)
		if !ok {
			return
		}
		if isValidAuditableTextBytes(decoded) {
			inspectDecodedBase64Bytes(joined, decoded, depth, trusted, slots)
			return
		}
		if _, isUTF16 := decodeUTF16TextIfLikely(decoded); isUTF16 {
			inspectDecodedBase64Bytes(joined, decoded, depth, trusted, slots)
			return
		}
		// For non-text binary decoded from a multi-line run, only pass the
		// Strict auto-block tracker when the run has genuine wrapped-base64
		// structure, preventing false positives on stacked code identifiers.
		runTrusted := opaqueTokenChecker(nil)
		if hasPadOrStdSym || hasBinaryFileMagic(decoded) || (uniformWrap && !allWordOrSnake) ||
			(len(decoded) >= minBinaryBase64AutoBlockBytes && !allWordOrSnake) {
			runTrusted = trusted
		}
		inspectDecodedBase64Bytes(joined, decoded, depth, runTrusted, slots)
	}

	start := 0
	for start <= len(raw) {
		nl := strings.IndexByte(raw[start:], '\n')
		var line string
		if nl < 0 {
			line = raw[start:]
			start = len(raw) + 1
		} else {
			line = raw[start : start+nl]
			start += nl + 1
		}
		trimmed := strings.Trim(line, " \t\r")
		if trimmed == "" || !isCompactBase64Token(trimmed) {
			flushRun()
			continue
		}
		if strings.ContainsRune(trimmed, '/') && (isMediaTypeShape(trimmed) || looksLikeBenignSlashToken(trimmed)) {
			flushRun()
			continue
		}
		if isUUIDShapeStrict(trimmed) || isGitSHAShape(trimmed) || isDatedProtocolTag(trimmed) {
			flushRun()
			continue
		}
		run = append(run, trimmed)
		runBytes += len(trimmed)
		if strings.HasSuffix(trimmed, "=") {
			flushRun()
		}
	}
	flushRun()
}
