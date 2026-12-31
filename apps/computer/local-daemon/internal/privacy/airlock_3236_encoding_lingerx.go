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
	minShortRawURLBinaryAutoBlockBytes = 16
	midShortRawURLBinaryAutoBlockBytes = 40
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

	emitInvalidPercentBreakVariants3290(raw, false, emitDecoded)
	emitInvalidPercentBreakVariants3290(raw, true, emitDecoded)

	curPath := raw
	curQuery := raw
	for range maxPercentDecodeLayers {
		advanced := false
		if curPath != "" && strings.IndexByte(curPath, '%') >= 0 {
			emitInvalidPercentBreakVariants3290(curPath, false, emitDecoded)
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
			emitInvalidPercentBreakVariants3290(curQuery, true, emitDecoded)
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

	if curPath != "" && strings.IndexByte(curPath, '%') >= 0 {
		emitInvalidPercentBreakVariants3290(curPath, false, emitDecoded)
	}
	if curQuery != "" && strings.IndexByte(curQuery, '%') >= 0 {
		emitInvalidPercentBreakVariants3290(curQuery, true, emitDecoded)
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
	emitInvalidPercentBreakVariants3290(s, false, emit)
	emitInvalidPercentBreakVariants3290(s, true, emit)
	curPath := s
	curQuery := s
	for range 2 {
		advanced := false
		if curPath != "" && strings.IndexByte(curPath, '%') >= 0 {
			emitInvalidPercentBreakVariants3290(curPath, false, emit)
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
			emitInvalidPercentBreakVariants3290(curQuery, true, emit)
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
		emitInvalidPercentBreakVariants3290(curPath, false, emit)
		if _, pctChanged, _ := lenientPercentDecode(curPath, false); pctChanged {
			*depthExceeded = true
			return
		}
	}
	if curQuery != "" && strings.IndexByte(curQuery, '%') >= 0 {
		emitInvalidPercentBreakVariants3290(curQuery, true, emit)
		if _, pctChanged, _ := lenientPercentDecode(curQuery, true); pctChanged {
			*depthExceeded = true
		}
	}
}

func appendNestedPathPercentDecodes(s string, emit func(string), depthExceeded *bool) {
	emitInvalidPercentBreakVariants3290(s, false, emit)
	cur := s
	for range 2 {
		if strings.IndexByte(cur, '%') < 0 {
			return
		}
		emitInvalidPercentBreakVariants3290(cur, false, emit)
		next, pctChanged, _ := lenientPercentDecode(cur, false)
		if !pctChanged || next == cur {
			return
		}
		emit(next)
		cur = next
	}
	if strings.IndexByte(cur, '%') >= 0 {
		emitInvalidPercentBreakVariants3290(cur, false, emit)
		if _, pctChanged, _ := lenientPercentDecode(cur, false); pctChanged {
			*depthExceeded = true
		}
	}
}

// needsInvisibleOrFullwidthNormalize returns false with zero allocations for
// all clean ASCII strings and for non-ASCII strings without invisible format/C1
// runes, confusables, or ASCII-adjacent spacing combining marks.
func needsInvisibleOrFullwidthNormalize(s string) bool {
	if len(s) >= simdNormalizeCheckMinBytes3338 && isAllCleanASCIIAndWS3338(s) {
		return false
	}
	if len(s) >= fastStrictJSONMinBytes3338 {
		return needsInvisibleOrFullwidthNormalizeFast3445(s)
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 0x80 {
			return needsInvisibleOrFullwidthNormalizeSlow3305(s, i)
		}
		if isNonWhitespaceASCIICtrl3338(c) {
			return true
		}
	}
	return false
}

func normalizeInvisibleAndFullwidth(s string) string {
	return normalizeInvisibleAndFullwidth3305(s)
}

func normalizeInvisibleAndFullwidthWithMap(s string) (normalized string, origStart []int, origEnd []int) {
	return normalizeInvisibleAndFullwidthWithMap3305(s)
}

func isRFCSanitizePrefixBeforeDataURI(prev byte) bool {
	switch prev {
	case ':', ',', ';', '|', '/':
		return true
	default:
		return false
	}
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

// isPureHexString reports whether s (or s after an optional 0x/0X prefix) is a
// single-case hexadecimal string of length >= 16 containing both digits and
// hex letters (covering MD5 32, SHA-1 40, SHA-224 56, SHA-256 64, SHA-384 96,
// SHA-512 128, git SHAs, and truncated hex digests).
func isPureHexString(s string) bool {
	if len(s) >= 18 && s[0] == '0' && (s[1] == 'x' || s[1] == 'X') {
		s = s[2:]
	}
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
		default:
			return false
		}
	}
	return hasDigit && (hasLower != hasUpper)
}

// isCamelCaseCodeIdentifier structurally recognizes ordinary ASCII camelCase /
// PascalCase code and test identifiers without word lists while rejecting
// random high-entropy secrets and opaque base64 blobs.
func isCamelCaseCodeIdentifier(s string) bool {
	return isCamelCaseCodeIdentifier3265(s)
}

// isPureHexOrHyphenHex reports whether s is a single-case hexadecimal string
// (or hyphen-separated single-case hex segments such as W3C traceparent or
// OpenAI resp_ hex IDs) of length >= 16 containing both digits and hex letters.
func isPureHexOrHyphenHex(s string) bool {
	if isPureHexString(s) {
		return true
	}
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

// isLowercasePrefixHexID recognizes benign hyphen/underscore-delimited IDs
// whose long alphanumeric segment is pure single-case hex (for example
// X-Magpie-Session "lingerx-<24hex>", "commit-<40hex>", or "SHA256-<64hex>"),
// while rejecting URL-safe base64 blobs containing edge or consecutive
// separators such as "-_".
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
			if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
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
			if !isPureHexString(seg) {
				return false
			}
			hasHexSeg = true
		}
		segStart = i + 1
	}
	return hasHexSeg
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
// camelCase/PascalCase identifiers, words, UUIDs, hex digests, provider IDs,
// and benign slugs.
func isStrictOpaqueShortRawURLBinary(compact string, decoded []byte) bool {
	return isStrictOpaqueShortRawURLBinary3265(compact, decoded)
}

func compactSubScanBase64Tracker(raw string, trusted opaqueTokenChecker) opaqueTokenChecker {
	if trusted == nil || len(raw) > 56 || !isKnownProviderIDPrefixToken(raw) {
		return trusted
	}
	if strings.ContainsAny(raw, "+/=") || hasProviderIDExplicitBinarySuffix3290(raw) {
		return trusted
	}
	return func(kind opaqueTokenKind, value string) bool {
		if kind == strictBinaryBase64RecordKind && value != strictBinaryBase64ExplicitReason {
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
	maxLineLen := 0
	allOrdinaryProse := true
	allWordOrIdent := true
	hasPadOrStdSym := false
	hasMixedSignal := false
	sawPad := false

	hasCR := strings.IndexByte(trimmed, '\r') >= 0
	start := 0
	for start < len(trimmed) {
		lineStart := start
		var line string
		line, start = nextLineBreak3432(trimmed, start, hasCR)
		if len(line) > 0 && (line[0] == ' ' || line[0] == '\t' || line[len(line)-1] == ' ' || line[len(line)-1] == '\t' || line[len(line)-1] == '\r') {
			line = strings.Trim(line, " \t\r")
		}
		if line == "" {
			if lineCount > 0 && start < len(trimmed) {
				return false
			}
			continue
		}
		if sawPad {
			return false
		}
		if len(line) > maxLineLen {
			maxLineLen = len(line)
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
		if !isOrdinaryProseWord(line) && !isAllUpperASCIIWord(line) &&
			!isUpperSnakeCaseIdentifier(line) &&
			!isSafeSnakeCaseCodeIdentifier3305(line) &&
			!(isLowercaseBenignPathSlug(line) && !hasEdgeOrConsecutiveSlugSep(line)) &&
			!isCamelCaseCodeIdentifier(line) {
			allWordOrIdent = false
		}
		lineCount++
		if !sawPad && len(line) <= 4 && start <= len(trimmed) && start-lineStart <= 8 {
			if reps, nextPos := countRepeatingShortLine3445(trimmed, trimmed[lineStart:start], start); reps > 0 {
				nonWS += reps * len(line)
				lineCount += reps
				start = nextPos
			}
		}
	}
	if nonWS < 12 {
		return false
	}
	narrowStack := maxLineLen <= 3 && lineCount >= 8 && nonWS >= 12
	if lineCount > 1 && !narrowStack && (!hasMixedSignal || allOrdinaryProse || (allWordOrIdent && !hasPadOrStdSym)) {
		return false
	}
	return true
}

// appendMultilineWrappedBase64Slots scans multi-line strings (including
// prose-prefixed, space/tab-indented, Markdown/code-prefixed, and
// blank-line-separated wrapped base64 blocks) for runs of >=2 base64 lines,
// joining and decoding each run with fail-closed bounded budgets.
func appendMultilineWrappedBase64Slots(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if strings.IndexByte(raw, '\n') < 0 && strings.IndexByte(raw, '\r') < 0 {
		return
	}
	if sawBlank := scanMultilineWrappedBase64Pass3338(raw, false, depth, trusted, slots); sawBlank {
		if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
			return
		}
		scanMultilineWrappedBase64Pass3338(raw, true, depth, trusted, slots)
	}
}

func scanMultilineWrappedBase64Pass3338(raw string, allowBlankLines bool, depth int, trusted opaqueTokenChecker, slots *[]textSlot) bool {
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	var run []string
	runBytes := 0
	runsChecked := 0
	bridgedBlank := false
	sawBlank := false
	runHasPrefix := false
	stopped := false

	inspectLines := func(lines []string, totalLen int, hadBlank bool) {
		if stopped || len(lines) < 2 || totalLen < 12 {
			return
		}
		allOrdinaryProse := true
		allWordOrSnake := true
		allBenignStructured := true
		hasPadOrStdSym := false
		for _, ln := range lines {
			if !isOrdinaryProseWord(ln) {
				allOrdinaryProse = false
			}
			wordOrSnake := isOrdinaryProseWord(ln) || isAllUpperASCIIWord(ln) ||
				(allASCIIBase10(ln) && len(ln) <= 10) ||
				isUpperSnakeCaseIdentifier(ln) ||
				isSafeSnakeCaseCodeIdentifier3305(ln) ||
				(isLowercaseBenignPathSlug(ln) && !hasEdgeOrConsecutiveSlugSep(ln)) ||
				isCamelCaseCodeIdentifier(ln)
			if !wordOrSnake {
				allWordOrSnake = false
				if !isBenignStructuredAlphaWord3386(ln) && !isSimpleStructuredIdentToken3378(ln) {
					allBenignStructured = false
				}
			}
			if strings.ContainsAny(ln, "+/=") {
				hasPadOrStdSym = true
			}
		}
		narrow := isNarrowBase64Stack3386(lines, totalLen)
		if allOrdinaryProse && !narrow {
			return
		}
		if totalLen > maxEncoded {
			if !allWordOrSnake {
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
				stopped = true
			}
			return
		}
		if !isDecodableBase64Slices3366(lines, totalLen) {
			return
		}
		precheckBenign := (allWordOrSnake || allBenignStructured) && !hasPadOrStdSym && !narrow
		if !precheckBenign {
			if runsChecked >= 64 {
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
				stopped = true
				return
			}
			runsChecked++
		}
		joined := strings.Join(lines, "")
		decoded, ok := decodeBoundedBase64(joined)
		if !ok {
			return
		}
		isAuditable := isValidAuditableTextBytes(decoded)
		isUTF16 := false
		if !isAuditable {
			_, isUTF16 = decodeUTF16TextIfLikely(decoded)
		}
		isUTF32 := false
		if !isAuditable && !isUTF16 {
			_, isUTF32 = decodeUTF32TextIfLikely(decoded)
		}
		trustBin := !isAuditable && !isUTF16 && !isUTF32 &&
			!(hadBlank && len(lines) == 2 && !hasPadOrStdSym && isOrdinaryProseWord(lines[1])) &&
			shouldTrustMultilineWrappedBinary3290(lines, decoded, hasPadOrStdSym, allWordOrSnake || allBenignStructured, allOrdinaryProse)

		if precheckBenign {
			if !isAuditable && !isUTF16 && !isUTF32 && !trustBin && !hasPrintableTextRun3366(decoded) {
				appendStrippedPrintableBase64Slot3378(decoded, depth, slots)
				return
			}
			if runsChecked >= 64 {
				recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
				stopped = true
				return
			}
			runsChecked++
		}
		if isAuditable || isUTF16 || isUTF32 {
			inspectDecodedBase64Bytes(joined, decoded, depth, trusted, slots)
			if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
				stopped = true
			}
			return
		}
		if hadBlank && len(lines) == 2 && !hasPadOrStdSym && isOrdinaryProseWord(lines[1]) {
			return
		}
		if trustBin && trusted != nil {
			recordStrictFastAbort3464(trusted, strictBinaryBase64RecordKind, "opaque_binary_base64", len(raw))
			if trusted(strictDoSAbortedQueryKind, "") {
				stopped = true
			}
		}
		inspectDecodedBase64Bytes(joined, decoded, depth, nil, slots)
	}

	flushLines := func(lines []string, totalLen int, hadBlank bool) {
		if len(lines) < 2 || totalLen < 12 {
			return
		}
		if isFastBenignLowercaseNarrowStack3432(lines) {
			return
		}
		inspectLines(lines, totalLen, hadBlank)
		// If a prefixed run started with leading prose heading lines (e.g. "# Note\n> QUtJ\n- QTAw..."),
		// also inspect the sub-slice after stripping leading prose lines.
		trimStart := 0
		trimmedLen := totalLen
		for trimStart < len(lines) && isOrdinaryProseWord(lines[trimStart]) && !strings.ContainsAny(lines[trimStart], "+/=") {
			trimmedLen -= len(lines[trimStart])
			trimStart++
		}
		if trimStart > 0 && len(lines)-trimStart >= 2 && trimmedLen >= 12 {
			inspectLines(lines[trimStart:], trimmedLen, hadBlank)
		}
		if pSpans, pCount := findPrefixAdvanceSpans3445(lines, totalLen, trimStart, trimStart, len(lines), 0); pCount > 0 {
			for idx := 0; idx < pCount; idx++ {
				sub := lines[pSpans[idx].start:pSpans[idx].end]
				inspectLines(sub, sumTokenLens3432(sub), hadBlank)
			}
		}
	}

	flushRun := func() {
		if len(run) < 2 {
			run = run[:0]
			runBytes = 0
			bridgedBlank = false
			return
		}
		lines := run
		totalLen := runBytes
		hadBlank := bridgedBlank
		run = run[:0]
		runBytes = 0
		bridgedBlank = false
		flushLines(lines, totalLen, hadBlank)
	}

	var tableTracker multilineTableTracker3464
	var tableCells [maxMultilineTableCols3464]string
	flushTableCol := func(col []string, colLen int) {
		flushLines(col, colLen, false)
	}
	onTableOverflow := func() {
		recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
		stopped = true
	}
	skipTableTok := func(tok string) bool {
		return isUUIDShapeStrict(tok) || isGitSHAShape(tok) || isPureHexString(tok) || isDatedProtocolTag(tok) ||
			(allowBlankLines && (isKnownProviderIDPrefixToken(tok) || isSafeSnakeCaseCodeIdentifier3305(tok) || isCamelCaseCodeIdentifier(tok)))
	}

	hasCR := strings.IndexByte(raw, '\r') >= 0
	hasPipe := strings.IndexByte(raw, '|') >= 0
	start := 0
	for start < len(raw) && !stopped {
		lineStart := start
		var line string
		line, start = nextLineBreak3432(raw, start, hasCR)
		if !tableTracker.active && isPlainShortAlnumLine3445(line) {
			if len(run) > 0 && runHasPrefix {
				flushRun()
			}
			if len(run) == 0 {
				runHasPrefix = false
			}
			run = append(run, line)
			runBytes += len(line)
			if len(run) == 16 && start <= len(raw) && raw[lineStart:start] != "" {
				pat := raw[lineStart:start]
				if reps, nextPos := countRepeatingShortLine3445(raw, pat, start); reps >= 64 {
					logicalTotal := runBytes + reps*len(line)
					if logicalTotal > maxEncoded {
						recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
						stopped = true
						run = run[:0]
						runBytes = 0
						start = nextPos
						continue
					}
					keep := 48 + (reps % 4)
					for k := 0; k < keep; k++ {
						run = append(run, line)
					}
					runBytes += keep * len(line)
					start = nextPos
				}
			}
			continue
		}
		if hasPipe {
			if nCells, isTable, ovfB64 := splitMultilineTableCells3464(line, &tableCells); isTable {
				flushRun()
				tableTracker.feedRow(&tableCells, nCells, ovfB64, allowBlankLines, maxEncoded, &stopped, skipTableTok, flushTableCol, onTableOverflow)
				if !stopped && start <= len(raw) {
					rowPat := raw[lineStart:start]
					if rowPat == tableTracker.lastRow {
						tableTracker.sameRowStreak++
						if tableTracker.sameRowStreak == 16 {
							start = tableTracker.collapseRepeatingTableRow3464(raw, rowPat, start, maxEncoded, &stopped, onTableOverflow)
						}
					} else {
						tableTracker.lastRow = rowPat
						tableTracker.sameRowStreak = 1
					}
				}
				continue
			}
		}
		if tableTracker.active {
			if strings.Trim(line, " \t\r") == "" {
				sawBlank = true
				if allowBlankLines {
					continue
				}
			}
			tableTracker.flushAll(&stopped, flushTableCol)
		}
		trimmed, lineHasPrefix := stripMultilinePrefix3432(line, len(run) > 0 && runHasPrefix)
		if trimmed == "" {
			sawBlank = true
			if allowBlankLines && len(run) > 0 && (!lineHasPrefix || runHasPrefix) {
				bridgedBlank = true
				continue
			}
			flushRun()
			continue
		}
		if len(run) > 0 && lineHasPrefix != runHasPrefix {
			flushRun()
		}
		unwrapped := stripMultilineLineWrapperFast3432(trimmed)
		if isMultilineRuleSeparator3366(unwrapped) || !isCompactBase64Token(unwrapped) {
			flushRun()
			if !stopped && start <= len(raw) {
				start = skipRepeatedNoOpUnit3464(raw, lineStart, start)
			}
			continue
		}
		if strings.ContainsRune(unwrapped, '/') && (isMediaTypeShape(unwrapped) || looksLikeBenignSlashToken(unwrapped)) {
			flushRun()
			continue
		}
		if isUUIDShapeStrict(unwrapped) || isGitSHAShape(unwrapped) || isPureHexString(unwrapped) || isDatedProtocolTag(unwrapped) ||
			(allowBlankLines && (isKnownProviderIDPrefixToken(unwrapped) || isSafeSnakeCaseCodeIdentifier3305(unwrapped) || isCamelCaseCodeIdentifier(unwrapped))) {
			flushRun()
			continue
		}
		if len(run) == 0 {
			runHasPrefix = lineHasPrefix
		}
		run = append(run, unwrapped)
		runBytes += len(unwrapped)
		if strings.HasSuffix(unwrapped, "=") {
			flushRun()
		}
	}
	if !stopped {
		tableTracker.flushAll(&stopped, flushTableCol)
		flushRun()
	}
	return sawBlank
}
