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
	return findGluedKnownSecret3386(atom)
}

func hasUpperAlpha3305(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 'A' && s[i] <= 'Z' {
			return true
		}
	}
	return false
}

// isCamelSecretBoundaryRight3305 delegates to the 3338 boundary check covering
// end-of-atom uppercase acronyms and digit-to-TitleCase transitions.
func isCamelSecretBoundaryRight3305(s string, pos int) bool {
	return isCamelSecretBoundaryRight3338(s, pos)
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

// shouldTrustMultilineWrappedBinary3305 extends wrapped-binary multiline
// Base64 detection to narrow width 1..3 (uniform or mixed) vertical stacks
// while keeping benign lists of numbers, state codes, months, or code
// identifiers free of false positives.
func shouldTrustMultilineWrappedBinary3305(
	lines []string,
	decoded []byte,
	hasPadOrStdSym bool,
	allWordOrSnake bool,
	allOrdinaryProse bool,
) bool {
	if hasPadOrStdSym || hasBinaryFileMagic(decoded) {
		return true
	}
	if len(lines) < 2 {
		return hasExplicitControlHeavyBinary3265(decoded)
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
	benignList := allWordOrSnake || (!uniformAll && !hasPadOrStdSym && len(lines) >= 4 && isBenignMixedAlphaIdentList3595(lines))
	if hasExplicitControlHeavyBinary3265(decoded) {
		if !(benignList && !hasPadOrStdSym && !isNarrowBase64Stack3386(lines, sumTokenLens3432(lines)) &&
			isBenignAllWordOrIdentControlExemption3502(lines, decoded)) {
			return true
		}
	}
	if shouldTrustNarrowMultilineBinary3338(lines, decoded) {
		return true
	}
	if benignList || allOrdinaryProse {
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

// hasProviderIDExplicitBinarySuffix3305 delegates to the 3338 multi-delimiter
// provider-ID checker covering all '_'/'-' suffixes and segments.
func hasProviderIDExplicitBinarySuffix3305(compact string) bool {
	return hasProviderIDExplicitBinarySuffix3338(compact)
}

// isZeroWidthFormatRune3305 fast-paths the hottest combining-mark blocks
// (U+0300..U+036F, U+0483..U+0489) before falling back to unicode.Is tables so
// 225 KiB combining-mark inputs run in well under 50ms even under -race.
func isZeroWidthFormatRune3305(r rune) bool {
	if r < 0x80 {
		return false
	}
	if (r >= 0x200B && r <= 0x200F) ||
		(r >= 0x202A && r <= 0x202E) ||
		(r >= 0x2060 && r <= 0x206F) ||
		r == 0xFEFF {
		return true
	}
	if isInvisibleC1ControlRune3338(r) {
		return true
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
		r == 0x2065 ||
		r == 0x2800 ||
		r == 0x3164 ||
		r == 0xFFA0 ||
		(r >= 0xFE00 && r <= 0xFE0F) ||
		(r >= 0xFFF0 && r <= 0xFFF8) ||
		r == 0xFFFC ||
		(r >= 0xE0000 && r <= 0xE0FFF) {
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
// Unicode Dash_Punctuation / minus sign, AND Unicode line/paragraph separators
// Zl (U+2028), Zp (U+2029), and NEL (U+0085).
func normalizeConfusableASCIIRune3305(r rune) (rune, bool) {
	if r < 0x80 {
		return r, false
	}
	if r >= 0xFF01 && r <= 0xFF5E {
		return r - 0xFEE0, true
	}
	if r == 0x0085 || r == 0x2028 || r == 0x2029 {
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
			if isNonWhitespaceASCIICtrl3338(full[i]) {
				return true
			}
			i++
			continue
		}
		if full[i] == 0xe2 && i+2 < n && full[i+1] == 0x80 &&
			((full[i+2] >= 0x8b && full[i+2] <= 0x8f) || (full[i+2] >= 0xaa && full[i+2] <= 0xae)) {
			return true
		}
		if full[i] == 0xef && i+2 < n && full[i+1] == 0xbb && full[i+2] == 0xbf {
			return true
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
	out, _ := normalizeInvisibleAndFullwidthTracked3595(s)
	return out
}

// normalizeInvisibleAndFullwidthTracked3595 performs the exact same single-pass
// bulk-copy normalization as normalizeInvisibleAndFullwidth3305 while also
// reporting whether every stripped rune was a pure zero-width format rune
// adjacent to ASCII whitespace (or string boundaries), in which case raw and
// stripped have identical ASCII token boundaries for encoded-payload scanners.
func normalizeInvisibleAndFullwidthTracked3595(s string) (string, bool) {
	firstSpecial := -1
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 || isNonWhitespaceASCIICtrl3338(s[i]) {
			firstSpecial = i
			break
		}
	}
	if firstSpecial < 0 {
		return s, false
	}
	if s[firstSpecial] >= 0x80 && !needsInvisibleOrFullwidthNormalizeSlow3305(s, firstSpecial) {
		return s, false
	}
	var b strings.Builder
	b.Grow(len(s))
	n := len(s)
	b.WriteString(s[:firstSpecial])
	var outBuf [4096]byte
	outLen := 0
	allZWAdjacentWS := true
	for i := firstSpecial; i < n; {
		if outLen >= len(outBuf)-8 {
			b.Write(outBuf[:outLen])
			outLen = 0
		}
		if s[i] < 0x80 {
			if isNonWhitespaceASCIICtrl3338(s[i]) {
				allZWAdjacentWS = false
				i++
				continue
			}
			maxOut := len(outBuf) - 8
			for i < n && outLen < maxOut {
				ch := s[i]
				if ch >= 0x20 && ch < 0x7f {
					outBuf[outLen] = ch
					outLen++
					i++
					continue
				}
				if ch == '\t' || ch == '\n' || ch == '\r' {
					outBuf[outLen] = ch
					outLen++
					i++
					continue
				}
				if ch == 0xe2 && i+2 < n && s[i+1] == 0x80 &&
					((s[i+2] >= 0x8b && s[i+2] <= 0x8f) || (s[i+2] >= 0xaa && s[i+2] <= 0xae)) {
					if allZWAdjacentWS {
						prevWS := i == 0 || isASCIIWhitespace(s[i-1])
						nextWS := i+3 >= n || isASCIIWhitespace(s[i+3])
						if !prevWS && !nextWS {
							allZWAdjacentWS = false
						}
					}
					i += 3
					continue
				}
				break
			}
			continue
		}
		if s[i] == 0xe2 && i+2 < n && s[i+1] == 0x80 &&
			((s[i+2] >= 0x8b && s[i+2] <= 0x8f) || (s[i+2] >= 0xaa && s[i+2] <= 0xae)) {
			if allZWAdjacentWS {
				prevWS := i == 0 || isASCIIWhitespace(s[i-1])
				nextWS := i+3 >= n || isASCIIWhitespace(s[i+3])
				if !prevWS && !nextWS {
					allZWAdjacentWS = false
				}
			}
			i += 3
			continue
		}
		if s[i] == 0xef && i+2 < n && s[i+1] == 0xbb && s[i+2] == 0xbf {
			if allZWAdjacentWS {
				prevWS := i == 0 || isASCIIWhitespace(s[i-1])
				nextWS := i+3 >= n || isASCIIWhitespace(s[i+3])
				if !prevWS && !nextWS {
					allZWAdjacentWS = false
				}
			}
			i += 3
			continue
		}
		if outLen > 0 {
			b.Write(outBuf[:outLen])
			outLen = 0
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if isZeroWidthFormatRune3305(r) {
			if allZWAdjacentWS {
				prevWS := i == 0 || isASCIIWhitespace(s[i-1])
				nextWS := i+size >= n || isASCIIWhitespace(s[i+size])
				if !prevWS && !nextWS {
					allZWAdjacentWS = false
				}
			}
			i += size
			continue
		}
		allZWAdjacentWS = false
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
	if outLen > 0 {
		b.Write(outBuf[:outLen])
	}
	return b.String(), allZWAdjacentWS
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
			if isNonWhitespaceASCIICtrl3338(s[i]) {
				i++
				continue
			}
			b.WriteByte(s[i])
			origStart = append(origStart, i)
			origEnd = append(origEnd, i+1)
			i++
			continue
		}
		if s[i] == 0xe2 && i+2 < n && s[i+1] == 0x80 &&
			((s[i+2] >= 0x8b && s[i+2] <= 0x8f) || (s[i+2] >= 0xaa && s[i+2] <= 0xae)) {
			i += 3
			continue
		}
		if s[i] == 0xef && i+2 < n && s[i+1] == 0xbb && s[i+2] == 0xbf {
			i += 3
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
	if !strings.Contains(s, "\xc2\x85") && !strings.Contains(s, "\xe2\x80\xa8") && !strings.Contains(s, "\xe2\x80\xa9") {
		return "", false
	}
	var b strings.Builder
	b.Grow(len(s))
	n := len(s)
	for i := 0; i < n; {
		if s[i] < 0x80 {
			if isNonWhitespaceASCIICtrl3338(s[i]) {
				i++
				continue
			}
			asciiStart := i
			i++
			for i < n && s[i] < 0x80 && !isNonWhitespaceASCIICtrl3338(s[i]) {
				i++
			}
			b.WriteString(s[asciiStart:i])
			continue
		}
		if s[i] == 0xe2 && i+2 < n && s[i+1] == 0x80 &&
			((s[i+2] >= 0x8b && s[i+2] <= 0x8f) || (s[i+2] >= 0xaa && s[i+2] <= 0xae)) {
			i += 3
			continue
		}
		if s[i] == 0xef && i+2 < n && s[i+1] == 0xbb && s[i+2] == 0xbf {
			i += 3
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
// isSafeLowerSnakeCaseFast3502 is a zero-raceread leaf fast path for >=3-part
// pure lowercase snake_case identifiers (e.g. config_section_key_00001) that
// cannot be 2-part provider IDs or known lowercase secret prefixes and prove
// invalid UTF-8/no-magic on their first Base64 quantum without calling any
// non-inlined function (0 racefuncenter/racefuncexit/raceread under -race).
func isSafeLowerSnakeCaseFast3502(cand string) bool {
	n := len(cand)
	if n < minSnakeCaseIdentifierLen3305 || n > maxSnakeCaseIdentifierLen3305 {
		return false
	}
	c0 := cand[0]
	if c0 < 'a' || c0 > 'z' || c0 == 'g' || c0 == 's' || c0 == 'r' || cand[n-1] == '_' {
		return false
	}
	// Check the first-quantum UTF-8/no-magic proof upfront via const table (0 raceread)
	// before scanning all bytes of cand.
	if n >= 12 && n%4 != 1 {
		q0 := b64ValConst3502[c0]
		q1 := b64ValConst3502[cand[1]]
		q2 := b64ValConst3502[cand[2]]
		q3 := b64ValConst3502[cand[3]]
		if (q0 | q1 | q2 | q3) >= 64 {
			return false
		}
		b0 := (q0 << 2) | (q1 >> 4)
		b1 := ((q1 & 0x0f) << 4) | (q2 >> 2)
		b2 := ((q2 & 0x03) << 6) | q3
		if (b0 == 0x89 && b1 == 'P') || (b0 == 0xff && b1 == 0xd8) ||
			(b0 == 0xfe && b1 == 0xed) || (b0 == 0xfd && b1 == '7') ||
			(b0 == 0xca && b1 == 0xfe) || ((b0 == 0xce || b0 == 0xcf) && b1 == 0xfa) ||
			(b0 == 0x7f && b1 == 'E') {
			return false
		}
		var badUTF8 bool
		if (b0 >= 0x80 && b0 <= 0xc1) || b0 >= 0xf5 {
			badUTF8 = true
		} else if b0 < 0x80 {
			if (b1 >= 0x80 && b1 <= 0xc1) || b1 >= 0xf5 {
				badUTF8 = true
			} else if b1 < 0x80 && ((b2 >= 0x80 && b2 <= 0xc1) || b2 >= 0xf5) {
				badUTF8 = true
			} else if b1 >= 0xc2 && b1 <= 0xdf && (b2 < 0x80 || b2 > 0xbf) {
				badUTF8 = true
			}
		} else if b0 <= 0xdf {
			badUTF8 = b1 < 0x80 || b1 > 0xbf
		} else {
			badUTF8 = b1 < 0x80 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf
		}
		if !badUTF8 {
			return false
		}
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
		segHasAlpha   bool
		segHasDigit   bool
		segHasVowel   bool
	)
	for i := 0; i < n; i++ {
		cls := lowerSnakeClass3502[cand[i]]
		switch cls {
		case lsCons3502:
			alphaNumCount++
			curDigitRun = 0
			segHasAlpha = true
		case lsVowel3502:
			alphaNumCount++
			curDigitRun = 0
			segHasAlpha = true
			segHasVowel = true
		case lsDigit3502:
			alphaNumCount++
			digitCount++
			curDigitRun++
			segHasDigit = true
			if curDigitRun > maxDigitRun {
				maxDigitRun = curDigitRun
			}
		case lsUnder3502:
			segLen := i - segStart
			if segLen == 0 || (segLen >= 16 && segHasAlpha && segHasDigit) {
				return false
			}
			segCount++
			if segHasAlpha && segLen >= 3 {
				alphaSegsGE3++
				if segHasVowel {
					vowelSegsGE3++
				}
			}
			segStart = i + 1
			curDigitRun = 0
			segHasAlpha = false
			segHasDigit = false
			segHasVowel = false
		default:
			return false
		}
	}
	segLen := n - segStart
	if segLen >= 16 && segHasAlpha && segHasDigit {
		return false
	}
	segCount++
	if segHasAlpha && segLen >= 3 {
		alphaSegsGE3++
		if segHasVowel {
			vowelSegsGE3++
		}
	}
	if segCount < 3 || alphaSegsGE3 == 0 || vowelSegsGE3*2 < alphaSegsGE3 {
		return false
	}
	return maxDigitRun <= 6 && digitCount*20 <= alphaNumCount*7
}

func isSafeSnakeCaseCodeIdentifier3305(cand string) bool {
	n := len(cand)
	if n < minSnakeCaseIdentifierLen3305 || n > maxSnakeCaseIdentifierLen3305 {
		return false
	}
	lead := 0
	for lead < n && lead < 3 && cand[lead] == '_' {
		lead++
	}
	if lead > 2 {
		return false
	}
	trail := 0
	for trail < n-lead && trail < 3 && cand[n-1-trail] == '_' {
		trail++
	}
	if trail > 2 || (trail > 0 && trail != lead) {
		return false
	}
	core := cand[lead : n-trail]
	cn := len(core)
	if cn < 3 || core[cn-1] == '_' {
		return false
	}
	c0 := core[0]
	var isUpper bool
	switch {
	case c0 >= 'a' && c0 <= 'z':
		isUpper = false
	case c0 >= 'A' && c0 <= 'Z':
		isUpper = true
	default:
		return false
	}
	if isUpper && hasEmbeddedKnownSecretPrefix3290(core) {
		return false
	}
	if !isUpper && lead == 0 && (c0 == 'g' || c0 == 's' || c0 == 'r') {
		if cat, _, _ := classifyKnownToken(cand); cat != "" {
			return false
		}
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
		segHasAlpha   bool
		segHasDigit   bool
		segHasVowel   bool
	)
	for i := 0; i <= cn; i++ {
		if i < cn {
			c := core[i]
			if c != '_' {
				if isUpper {
					if c >= 'A' && c <= 'Z' {
						alphaNumCount++
						curDigitRun = 0
						segHasAlpha = true
						if !segHasVowel && isASCIIVowelOrY3290(c) {
							segHasVowel = true
						}
						continue
					}
				} else {
					if c >= 'a' && c <= 'z' {
						alphaNumCount++
						curDigitRun = 0
						segHasAlpha = true
						if !segHasVowel && isASCIIVowelOrY3290(c) {
							segHasVowel = true
						}
						continue
					}
				}
				if c >= '0' && c <= '9' {
					alphaNumCount++
					digitCount++
					curDigitRun++
					segHasDigit = true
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
		segLen := i - segStart
		segCount++
		if segLen >= 16 && segHasAlpha && segHasDigit {
			return false
		}
		if segHasAlpha && segLen >= 3 {
			alphaSegsGE3++
			if segHasVowel {
				vowelSegsGE3++
			}
		}
		segStart = i + 1
		curDigitRun = 0
		segHasAlpha = false
		segHasDigit = false
		segHasVowel = false
	}

	if segCount < 2 || alphaSegsGE3 == 0 || vowelSegsGE3*2 < alphaSegsGE3 {
		return false
	}
	if maxDigitRun > 6 || digitCount*20 > alphaNumCount*7 {
		return false
	}
	if segCount == 2 && lead == 0 && isKnownProviderIDPrefixToken(cand) {
		return false
	}
	if n >= 12 && (isUpper || lead > 0 || !isLowerStringBase64DecodeSkip3502(cand)) {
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
