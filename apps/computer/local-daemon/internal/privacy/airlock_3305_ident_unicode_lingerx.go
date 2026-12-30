package privacy

import (
	"bytes"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	minSnakeCaseIdentifierLen3305 = 8
	maxSnakeCaseIdentifierLen3305 = 128
)

// findEmbeddedCamelCaseKnownSecret3305 matches embedded cloud API keys
// (AKIA/ASIA, AKID, AIza, LTAI) even when preceded by an uppercase letter
// (XAKIA..., XASIA...) or followed by an acronym/version suffix (...9999V2Handler,
// ...9999HTTPHandler), requiring mixed digit+uppercase characters inside the
// 16-char AWS key body so benign English/acronym identifiers never false-positive.
func findEmbeddedCamelCaseKnownSecret3305(atom string) (relStart, relEnd int, cat EntityCategory, label string, risk RiskLevel, ok bool) {
	n := len(atom)
	if n < 16 || (strings.IndexByte(atom, 'A') < 0 && strings.IndexByte(atom, 'L') < 0) {
		return 0, 0, "", "", "", false
	}
	for i := 0; i <= n-16; i++ {
		tail := atom[i:]
		switch atom[i] {
		case 'A':
			if (strings.HasPrefix(tail, "AKIA") || strings.HasPrefix(tail, "ASIA")) && len(tail) >= 20 && isUpperAlphaNum(tail[:20]) {
				body := tail[4:20]
				if hasDigit3290(body) && hasUpperAlpha3305(body) && isCamelSecretBoundaryRight3305(atom, i+20) {
					return i, i + 20, CategoryAPIKey, "AWS_ACCESS_KEY", RiskHigh, true
				}
			}
			if strings.HasPrefix(tail, "AKID") && len(tail) >= 36 && isAlphaNumStr(tail[:36]) {
				if hasDigit3290(tail[4:36]) && isCamelSecretBoundaryRight3305(atom, i+36) {
					return i, i + 36, CategoryAPIKey, "TENCENT_SECRET_ID", RiskHigh, true
				}
			}
			if strings.HasPrefix(tail, "AIza") && len(tail) >= 39 && isBase64URLStr3290(tail[:39]) {
				if isCamelSecretBoundaryRight3305(atom, i+39) {
					return i, i + 39, CategoryAPIKey, "GOOGLE_API_KEY", RiskHigh, true
				}
			}
		case 'L':
			if strings.HasPrefix(tail, "LTAI") && len(tail) >= 16 {
				end := i + 4
				limit := min(n, i+28)
				for end < limit && isAlphaNum(atom[end]) {
					if end-i >= 16 && isCamelSecretBoundaryRight3305(atom, end) {
						break
					}
					end++
				}
				if end-i >= 16 && end-i <= 28 && hasDigit3290(atom[i+4:end]) && isCamelSecretBoundaryRight3305(atom, end) {
					return i, end, CategoryAPIKey, "ALIBABA_ACCESS_KEY", RiskHigh, true
				}
			}
		}
	}
	return 0, 0, "", "", "", false
}

func hasUpperAlpha3305(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 'A' && s[i] <= 'Z' {
			return true
		}
	}
	return false
}

// isCamelSecretBoundaryRight3305 recognizes end-of-atom, non-alnum, lowercase,
// TitleCase ([A-Z][a-z]), version tags ([A-Z][0-9], e.g. V2Handler), and
// acronym-to-TitleCase boundaries ([A-Z]{2,}[a-z], e.g. HTTPHandler).
func isCamelSecretBoundaryRight3305(s string, pos int) bool {
	if pos >= len(s) {
		return true
	}
	c := s[pos]
	if !isAlphaNum(c) || (c >= 'a' && c <= 'z') {
		return true
	}
	if c >= 'A' && c <= 'Z' && pos+1 < len(s) {
		next := s[pos+1]
		if (next >= 'a' && next <= 'z') || (next >= '0' && next <= '9') {
			return true
		}
		if next >= 'A' && next <= 'Z' {
			// Uppercase acronym (2..8 chars) followed by a lowercase letter or digit
			// (e.g. HTTPHandler, TLS13Handler).
			k := pos + 2
			limit := min(len(s), pos+10)
			for k < limit && s[k] >= 'A' && s[k] <= 'Z' {
				k++
			}
			if k < len(s) && ((s[k] >= 'a' && s[k] <= 'z') || (s[k] >= '0' && s[k] <= '9')) {
				return true
			}
		}
	}
	return false
}

// decodeStackBase643305 decodes a compact Base64/RawURL string of length <= 256
// directly into the caller's stack buffer with zero heap allocations.
func decodeStackBase643305(s string, dst *[192]byte) ([]byte, bool) {
	n := len(s)
	if n < 4 || n > 256 || n%4 == 1 {
		return nil, false
	}
	outLen := 0
	for i := 0; i < n; {
		rem := n - i
		if rem >= 4 {
			v0 := base64ValTable3305[s[i]]
			v1 := base64ValTable3305[s[i+1]]
			v2 := base64ValTable3305[s[i+2]]
			v3 := base64ValTable3305[s[i+3]]
			if v0 < 0 || v1 < 0 || v2 == -1 || v3 == -1 {
				return nil, false
			}
			if v2 == -2 || v3 == -2 {
				if i+4 != n {
					return nil, false
				}
				dst[outLen] = byte((v0 << 2) | (v1 >> 4))
				outLen++
				if v2 >= 0 {
					dst[outLen] = byte(((v1 & 0x0F) << 4) | (v2 >> 2))
					outLen++
				} else if v3 != -2 {
					return nil, false
				}
				return dst[:outLen], outLen > 0
			}
			dst[outLen] = byte((v0 << 2) | (v1 >> 4))
			dst[outLen+1] = byte(((v1 & 0x0F) << 4) | (v2 >> 2))
			dst[outLen+2] = byte(((v2 & 0x03) << 6) | v3)
			outLen += 3
			i += 4
			continue
		}
		v0 := base64ValTable3305[s[i]]
		v1 := base64ValTable3305[s[i+1]]
		if v0 < 0 || v1 < 0 {
			return nil, false
		}
		dst[outLen] = byte((v0 << 2) | (v1 >> 4))
		outLen++
		if rem == 3 {
			v2 := base64ValTable3305[s[i+2]]
			if v2 < 0 {
				return nil, false
			}
			dst[outLen] = byte(((v1 & 0x0F) << 4) | (v2 >> 2))
			outLen++
		}
		break
	}
	return dst[:outLen], outLen > 0
}

// hasCamelCaseBase64BinaryDisguise3305 performs a zero-allocation stack Base64
// decode on CamelCase identifiers of length >= 32 (closing the <64-char
// HandleOrder1AAaeiaeo...Services gap) and flags file magic, NUL-heavy, or
// control-heavy binary payloads.
func hasCamelCaseBase64BinaryDisguise3305(s string) bool {
	if len(s) < 32 || len(s) > maxCamelCaseCodeIdentifierLen {
		return false
	}
	var stackBuf [192]byte
	dec, ok := decodeStackBase643305(s, &stackBuf)
	if !ok {
		return false
	}
	if hasBinaryFileMagic(dec) || hasExplicitControlHeavyBinary3265(dec) {
		return true
	}
	nulCount := 0
	ctrlCount := 0
	for _, c := range dec {
		if c == 0 {
			nulCount++
			ctrlCount++
		} else if (c < 0x20 && c != '\t' && c != '\n' && c != '\r') || c == 0x7f {
			ctrlCount++
		}
	}
	if nulCount >= 3 && nulCount*20 >= len(dec) {
		return true
	}
	if ctrlCount*3 >= len(dec) && !utf8.Valid(dec) {
		return true
	}
	return false
}

// isNarrowUniformBase64Stack3305 detects vertical width-1 (>=12 lines) and
// width-2 (>=8 lines) uniform Base64 stacks so allOrdinaryProse never suppresses
// decoding on "Y\nW\nR..." or "Gy\nKd\n"*20.
func isNarrowUniformBase64Stack3305(lines []string) bool {
	if len(lines) < 8 {
		return false
	}
	firstLen := len(lines[0])
	if firstLen != 1 && firstLen != 2 {
		return false
	}
	if firstLen == 1 && len(lines) < 12 {
		return false
	}
	for idx, ln := range lines {
		if idx < len(lines)-1 && len(ln) != firstLen {
			return false
		}
		if idx == len(lines)-1 && len(ln) > firstLen {
			return false
		}
	}
	return true
}

// shouldTrustMultilineWrappedBinary3305 extends wrapped-binary multiline
// Base64 detection to width-1 (>=16 decoded bytes) and TitleCase/mixed width-2
// (>=8 lines, >=16 decoded bytes) vertical stacks while keeping benign lists of
// uppercase state codes or stacked code identifiers free of false positives.
func shouldTrustMultilineWrappedBinary3305(
	lines []string,
	decoded []byte,
	hasPadOrStdSym bool,
	allWordOrSnake bool,
	allOrdinaryProse bool,
) bool {
	if hasPadOrStdSym || hasBinaryFileMagic(decoded) || hasExplicitControlHeavyBinary3265(decoded) {
		return true
	}
	if len(lines) < 2 {
		return false
	}
	firstLen := len(lines[0])
	uniformAll := firstLen >= 1
	for idx, ln := range lines {
		if idx < len(lines)-1 && len(ln) != firstLen {
			uniformAll = false
			break
		}
		if idx == len(lines)-1 && len(ln) > firstLen {
			uniformAll = false
			break
		}
	}
	if uniformAll && firstLen <= 3 && len(lines) >= 8 && len(decoded) >= minShortRawURLBinaryAutoBlockBytes {
		if firstLen == 1 {
			var hasUpper, hasLower, hasDigitOrSym bool
			for _, ln := range lines {
				for i := 0; i < len(ln); i++ {
					c := ln[i]
					switch {
					case c >= 'A' && c <= 'Z':
						hasUpper = true
					case c >= 'a' && c <= 'z':
						hasLower = true
					default:
						hasDigitOrSym = true
					}
				}
			}
			if (hasUpper && hasLower) || hasDigitOrSym || len(decoded) >= midShortRawURLBinaryAutoBlockBytes {
				return true
			}
		}
		if firstLen == 2 {
			allUpperOnly := true
			allLowerOnly := true
			for _, ln := range lines {
				for i := 0; i < len(ln); i++ {
					c := ln[i]
					if c < 'A' || c > 'Z' {
						allUpperOnly = false
					}
					if c < 'a' || c > 'z' {
						allLowerOnly = false
					}
				}
			}
			if !allUpperOnly && (!allLowerOnly || len(decoded) >= midShortRawURLBinaryAutoBlockBytes) {
				return true
			}
		}
		if firstLen == 3 && !allOrdinaryProse {
			return true
		}
	}
	if allWordOrSnake {
		return false
	}
	if len(decoded) >= midShortRawURLBinaryAutoBlockBytes {
		return true
	}
	uniformShort := uniformAll && ((firstLen >= 16 && len(lines) >= 2) ||
		(firstLen >= 8 && len(lines) >= 3) ||
		(firstLen >= 2 && len(lines) >= 4))
	return uniformShort && len(decoded) >= minShortRawURLBinaryAutoBlockBytes
}

// hasProviderIDExplicitBinarySuffix3305 closes the 16..23 B dense invalid-UTF-8
// gap on call_/resp_/msg_ provider IDs (requiring >=90% invalid UTF-8 and
// >=95% non-printable ASCII below 24 B so real random base62 IDs stay allowed).
func hasProviderIDExplicitBinarySuffix3305(compact string) bool {
	if !isKnownProviderIDPrefixToken(compact) {
		return false
	}
	sep := strings.IndexAny(compact, "_-")
	if sep < 0 || sep+12 > len(compact) {
		return false
	}
	suffix := compact[sep+1:]
	if len(suffix) < 12 || isPureHexString(suffix) || isPureHexOrHyphenHex(suffix) {
		return false
	}
	dec, ok := decodeBoundedBase64(suffix)
	if !ok {
		return false
	}
	if hasBinaryFileMagic(dec) || hasExplicitControlHeavyBinary3265(dec) {
		return true
	}
	if len(dec) < minShortRawURLBinaryAutoBlockBytes || utf8.Valid(dec) {
		return false
	}
	nonPrintable := 0
	for _, c := range dec {
		if c == '\t' || c == '\n' || c == '\r' || (c >= 0x20 && c <= 0x7e) {
			continue
		}
		nonPrintable++
	}
	invalidUTF8 := countInvalidUTF8Bytes3265(dec)
	if len(dec) >= 32 {
		return invalidUTF8*3 >= len(dec)*2 && nonPrintable*4 >= len(dec)*3
	}
	if len(dec) >= 24 {
		return invalidUTF8*4 >= len(dec)*3 && nonPrintable*5 >= len(dec)*4
	}
	return invalidUTF8*10 >= len(dec)*9 && nonPrintable*20 >= len(dec)*19
}

// isZeroWidthFormatRune3305 fast-paths the hottest combining-mark blocks
// (U+0300..U+036F, U+0483..U+0489) before falling back to unicode.Is tables so
// 225 KiB combining-mark inputs run in well under 50ms even under -race.
func isZeroWidthFormatRune3305(r rune) bool {
	if r < 0x80 {
		return false
	}
	if (r >= 0x0300 && r <= 0x036F) || (r >= 0x0483 && r <= 0x0489) {
		return true
	}
	if r == 0x00AD ||
		r == 0x115F ||
		r == 0x1160 ||
		r == 0x17B4 ||
		r == 0x17B5 ||
		(r >= 0x180B && r <= 0x180F) ||
		r == 0x3164 ||
		r == 0xFFA0 ||
		(r >= 0xFE00 && r <= 0xFE0F) ||
		(r >= 0xE0000 && r <= 0xE007F) ||
		(r >= 0xE0100 && r <= 0xE01EF) {
		return true
	}
	return unicode.Is(unicode.Mn, r) ||
		unicode.Is(unicode.Me, r) ||
		unicode.Is(unicode.Cf, r)
}

func isUnicodeLineSeparatorRune3305(r rune) bool {
	return r == 0x0085 || r == 0x2028 || r == 0x2029
}

// normalizeConfusableASCIIRune3305 normalizes fullwidth ASCII, Zs spaces,
// Braille Pattern Blank (U+2800), Unicode Dash_Punctuation / minus sign, AND
// Unicode line/paragraph separators Zl (U+2028), Zp (U+2029), and NEL (U+0085).
func normalizeConfusableASCIIRune3305(r rune) (rune, bool) {
	if r < 0x80 {
		return r, false
	}
	if r >= 0xFF01 && r <= 0xFF5E {
		return r - 0xFEE0, true
	}
	if r == 0x0085 || r == 0x2028 || r == 0x2029 || r == 0x2800 {
		return ' ', true
	}
	if r == 0x2212 || unicode.Is(unicode.Pd, r) {
		return '-', true
	}
	if unicode.Is(unicode.Zs, r) {
		return ' ', true
	}
	return r, false
}

func isNonSpacePrintableASCII3305(b byte) bool {
	return b >= 0x21 && b <= 0x7e
}

func isSpacingCombiningMarkRune3305(r rune) bool {
	return r >= 0x0900 && unicode.Is(unicode.Mc, r)
}

// needsInvisibleOrFullwidthNormalizeSlow3305 scans non-ASCII bytes from start
// and also detects unicode.Mc (Spacing Combining Marks such as U+0903) runs
// adjacent to printable non-space ASCII so AKIA\u09030000... is caught while
// pure Indic/Devanagari prose incurs zero normalization passes.
func needsInvisibleOrFullwidthNormalizeSlow3305(full string, start int) bool {
	n := len(full)
	for i := start; i < n; {
		if full[i] < 0x80 {
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(full[i:])
		if isZeroWidthFormatRune3305(r) {
			return true
		}
		if _, ok := normalizeConfusableASCIIRune3305(r); ok {
			return true
		}
		if isSpacingCombiningMarkRune3305(r) {
			runStart := i
			runEnd := i + size
			for runEnd < n && full[runEnd] >= 0x80 {
				nr, nsize := utf8.DecodeRuneInString(full[runEnd:])
				if !isSpacingCombiningMarkRune3305(nr) {
					break
				}
				runEnd += nsize
			}
			prevASCII := runStart > 0 && isNonSpacePrintableASCII3305(full[runStart-1])
			nextASCII := runEnd < n && isNonSpacePrintableASCII3305(full[runEnd])
			if prevASCII || nextASCII {
				return true
			}
			i = runEnd
			continue
		}
		i += size
	}
	return false
}

// normalizeInvisibleAndFullwidth3305 bulk-copies contiguous ASCII spans and
// strips invisible/combining runes plus ASCII-adjacent unicode.Mc runs in one
// fast linear pass without allocating position-mapping slices.
func normalizeInvisibleAndFullwidth3305(s string) string {
	firstNonASCII := -1
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			firstNonASCII = i
			break
		}
	}
	if firstNonASCII < 0 || !needsInvisibleOrFullwidthNormalizeSlow3305(s, firstNonASCII) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	n := len(s)
	b.WriteString(s[:firstNonASCII])
	for i := firstNonASCII; i < n; {
		if s[i] < 0x80 {
			asciiStart := i
			i++
			for i < n && s[i] < 0x80 {
				i++
			}
			b.WriteString(s[asciiStart:i])
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if isZeroWidthFormatRune3305(r) {
			i += size
			continue
		}
		if mapped, ok := normalizeConfusableASCIIRune3305(r); ok {
			b.WriteByte(byte(mapped))
			i += size
			continue
		}
		if isSpacingCombiningMarkRune3305(r) {
			runStart := i
			runEnd := i + size
			for runEnd < n && s[runEnd] >= 0x80 {
				nr, nsize := utf8.DecodeRuneInString(s[runEnd:])
				if !isSpacingCombiningMarkRune3305(nr) {
					break
				}
				runEnd += nsize
			}
			prevASCII := runStart > 0 && isNonSpacePrintableASCII3305(s[runStart-1])
			nextASCII := runEnd < n && isNonSpacePrintableASCII3305(s[runEnd])
			if prevASCII || nextASCII {
				i = runEnd
				continue
			}
			b.WriteString(s[runStart:runEnd])
			i = runEnd
			continue
		}
		b.WriteString(s[i : i+size])
		i += size
	}
	return b.String()
}

// normalizeInvisibleAndFullwidthWithMap3305 mirrors
// normalizeInvisibleAndFullwidth3305 and builds exact byte-span maps back to s.
// Called lazily only when a secret/PII finding is actually detected.
func normalizeInvisibleAndFullwidthWithMap3305(s string) (normalized string, origStart []int, origEnd []int) {
	var b strings.Builder
	b.Grow(len(s))
	origStart = make([]int, 0, len(s))
	origEnd = make([]int, 0, len(s))
	n := len(s)
	for i := 0; i < n; {
		if s[i] < 0x80 {
			b.WriteByte(s[i])
			origStart = append(origStart, i)
			origEnd = append(origEnd, i+1)
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if isZeroWidthFormatRune3305(r) {
			i += size
			continue
		}
		if mapped, ok := normalizeConfusableASCIIRune3305(r); ok {
			b.WriteByte(byte(mapped))
			origStart = append(origStart, i)
			origEnd = append(origEnd, i+size)
			i += size
			continue
		}
		if isSpacingCombiningMarkRune3305(r) {
			runStart := i
			runEnd := i + size
			for runEnd < n && s[runEnd] >= 0x80 {
				nr, nsize := utf8.DecodeRuneInString(s[runEnd:])
				if !isSpacingCombiningMarkRune3305(nr) {
					break
				}
				runEnd += nsize
			}
			prevASCII := runStart > 0 && isNonSpacePrintableASCII3305(s[runStart-1])
			nextASCII := runEnd < n && isNonSpacePrintableASCII3305(s[runEnd])
			if prevASCII || nextASCII {
				i = runEnd
				continue
			}
			for k := runStart; k < runEnd; k++ {
				b.WriteByte(s[k])
				origStart = append(origStart, k)
				origEnd = append(origEnd, k+1)
			}
			i = runEnd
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

// normalizeUnicodeLineSeparatorsToNewline3305 converts Zl (U+2028), Zp
// (U+2029), and NEL (U+0085) into '\n' (and strips invisible/combining marks)
// so Base64 payloads split across Unicode line/paragraph separators (e.g.
// "QUtJQTAwMDBU\u2028RVNURkFLRTk5\u2028OTk=") are reassembled cleanly by
// standalone and multiline Base64 scanners.
func normalizeUnicodeLineSeparatorsToNewline3305(s string) (string, bool) {
	hasLineSep := false
	for i := 0; i < len(s); i++ {
		if s[i] < 0x80 {
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if isUnicodeLineSeparatorRune3305(r) {
			hasLineSep = true
			break
		}
		i += size - 1
	}
	if !hasLineSep {
		return "", false
	}
	var b strings.Builder
	b.Grow(len(s))
	n := len(s)
	for i := 0; i < n; {
		if s[i] < 0x80 {
			asciiStart := i
			i++
			for i < n && s[i] < 0x80 {
				i++
			}
			b.WriteString(s[asciiStart:i])
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if isUnicodeLineSeparatorRune3305(r) {
			b.WriteByte('\n')
			i += size
			continue
		}
		if isZeroWidthFormatRune3305(r) {
			i += size
			continue
		}
		if mapped, ok := normalizeConfusableASCIIRune3305(r); ok {
			b.WriteByte(byte(mapped))
			i += size
			continue
		}
		if isSpacingCombiningMarkRune3305(r) {
			runStart := i
			runEnd := i + size
			for runEnd < n && s[runEnd] >= 0x80 {
				nr, nsize := utf8.DecodeRuneInString(s[runEnd:])
				if !isSpacingCombiningMarkRune3305(nr) {
					break
				}
				runEnd += nsize
			}
			if (runStart > 0 && isNonSpacePrintableASCII3305(s[runStart-1])) ||
				(runEnd < n && isNonSpacePrintableASCII3305(s[runEnd])) {
				i = runEnd
				continue
			}
			b.WriteString(s[runStart:runEnd])
			i = runEnd
			continue
		}
		b.WriteString(s[i : i+size])
		i += size
	}
	return b.String(), true
}

// isSafeSnakeCaseCodeIdentifier3305 structurally recognizes benign single-case
// snake_case (handle_user_order_item_001) and UPPER_SNAKE_CASE
// (ERR_INVALID_ORDER_ITEM_001) code identifiers without word lists so >256-line
// code reviews never exhaust maxEmbeddedBase64Candidates while preserving full
// blocking on known secrets, provider IDs, mixed-case RawURL Base64, auditable
// decoded Base64 text, file magic, and NUL/control-heavy binary payloads.
func isSafeSnakeCaseCodeIdentifier3305(cand string) bool {
	n := len(cand)
	if n < minSnakeCaseIdentifierLen3305 || n > maxSnakeCaseIdentifierLen3305 {
		return false
	}
	if strings.IndexByte(cand, '_') < 0 || cand[0] == '_' || cand[n-1] == '_' {
		return false
	}
	c0 := cand[0]
	var isUpper bool
	switch {
	case c0 >= 'a' && c0 <= 'z':
		isUpper = false
	case c0 >= 'A' && c0 <= 'Z':
		isUpper = true
	default:
		return false
	}
	if hasEmbeddedKnownSecretPrefix3290(cand) {
		return false
	}
	if cat, _, _ := classifyKnownToken(cand); cat != "" {
		return false
	}

	var (
		segCount      int
		alphaSegsGE3  int
		vowelSegsGE3  int
		digitCount    int
		alphaNumCount int
		segStart      int
		curDigitRun   int
		maxDigitRun   int
	)
	for i := 0; i <= n; i++ {
		if i < n {
			c := cand[i]
			if c != '_' {
				if isUpper {
					if c >= 'A' && c <= 'Z' {
						alphaNumCount++
						curDigitRun = 0
						continue
					}
				} else {
					if c >= 'a' && c <= 'z' {
						alphaNumCount++
						curDigitRun = 0
						continue
					}
				}
				if c >= '0' && c <= '9' {
					alphaNumCount++
					digitCount++
					curDigitRun++
					if curDigitRun > maxDigitRun {
						maxDigitRun = curDigitRun
					}
					continue
				}
				return false
			}
			if i == segStart {
				return false
			}
		}
		seg := cand[segStart:i]
		segCount++
		var segHasAlpha, segHasDigit, segHasVowel bool
		for j := 0; j < len(seg); j++ {
			ch := seg[j]
			if ch >= '0' && ch <= '9' {
				segHasDigit = true
			} else {
				segHasAlpha = true
				if isASCIIVowelOrY3290(ch) {
					segHasVowel = true
				}
			}
		}
		if len(seg) >= 16 && segHasAlpha && segHasDigit {
			return false
		}
		if segHasAlpha && len(seg) >= 3 {
			alphaSegsGE3++
			if segHasVowel {
				vowelSegsGE3++
			}
		}
		segStart = i + 1
		curDigitRun = 0
	}

	if segCount < 2 || alphaSegsGE3 == 0 || vowelSegsGE3*2 < alphaSegsGE3 {
		return false
	}
	if maxDigitRun > 6 || digitCount*20 > alphaNumCount*7 {
		return false
	}
	if segCount == 2 && isKnownProviderIDPrefixToken(cand) {
		return false
	}
	if n >= 12 {
		var stackBuf [192]byte
		if dec, ok := decodeStackBase643305(cand, &stackBuf); ok {
			if hasBinaryFileMagic(dec) || isValidAuditableTextBytes(dec) || hasExplicitControlHeavyBinary3265(dec) {
				return false
			}
			if nulCount := bytes.Count(dec, []byte{0}); nulCount >= 3 && nulCount*20 >= len(dec) {
				return false
			}
		}
	}
	return true
}
