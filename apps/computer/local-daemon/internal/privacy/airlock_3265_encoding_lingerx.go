package privacy

import (
	"encoding/binary"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	strictBinaryBase64ExplicitReason = "opaque_binary_base64_explicit"
	maxCamelCaseCodeIdentifierLen    = 256
)

// isZeroWidthFormatRune3265 matches every Unicode non-spacing combining mark
// (unicode.Mn), Unicode format control (unicode.Cf), Hangul invisible fillers
// (U+115F, U+1160, U+3164, U+FFA0), Khmer inherent vowels (U+17B4, U+17B5),
// Mongolian variation selectors/vowel separator (U+180B..U+180F), variation
// selectors, and the Unicode Tag block with a zero-allocation ASCII fast path.
func isZeroWidthFormatRune3265(r rune) bool {
	if r < 0x80 {
		return false
	}
	return r == 0x00AD ||
		r == 0x115F ||
		r == 0x1160 ||
		r == 0x17B4 ||
		r == 0x17B5 ||
		(r >= 0x180B && r <= 0x180F) ||
		r == 0x3164 ||
		r == 0xFFA0 ||
		(r >= 0xFE00 && r <= 0xFE0F) ||
		(r >= 0xE0000 && r <= 0xE007F) ||
		(r >= 0xE0100 && r <= 0xE01EF) ||
		unicode.Is(unicode.Mn, r) ||
		unicode.Is(unicode.Me, r) ||
		unicode.Is(unicode.Cf, r)
}

// normalizeConfusableASCIIRune3265 maps fullwidth ASCII (U+FF01..U+FF5E),
// every non-ASCII Unicode Zs space separator plus Braille Pattern Blank
// (U+2800), and every Unicode Dash_Punctuation (unicode.Pd, including U+058A,
// U+2010..U+2015, U+FE58, U+FE63) plus minus sign (U+2212) to their canonical
// ASCII equivalents while leaving benign CJK punctuation outside those ranges
// intact.
func normalizeConfusableASCIIRune3265(r rune) (rune, bool) {
	if r < 0x80 {
		return r, false
	}
	if r >= 0xFF01 && r <= 0xFF5E {
		return r - 0xFEE0, true
	}
	if r == 0x2212 || unicode.Is(unicode.Pd, r) {
		return '-', true
	}
	if r == 0x2800 || unicode.Is(unicode.Zs, r) {
		return ' ', true
	}
	return r, false
}

// decodeUTF32TextIfLikely decodes UTF-32LE or UTF-32BE byte payloads (with or
// without BOM, minimum 16 bytes / 4 scalar values) into UTF-8 text when at
// least 75% of 4-byte code units carry zero high 16-bit halves and every
// decoded scalar value is printable auditable text.
func decodeUTF32TextIfLikely(b []byte) (string, bool) {
	if len(b) < 16 {
		return "", false
	}
	var littleEndian bool
	payload := b
	hasBOM := false
	if len(b) >= 20 && b[0] == 0xFF && b[1] == 0xFE && b[2] == 0x00 && b[3] == 0x00 {
		littleEndian = true
		payload = b[4:]
		hasBOM = true
	} else if len(b) >= 20 && b[0] == 0x00 && b[1] == 0x00 && b[2] == 0xFE && b[3] == 0xFF {
		littleEndian = false
		payload = b[4:]
		hasBOM = true
	}
	if len(payload) < 16 || len(payload)%4 != 0 {
		return "", false
	}
	count := len(payload) / 4
	if !hasBOM {
		leHighZero, beHighZero := 0, 0
		for i := 0; i < len(payload); i += 4 {
			if payload[i+2] == 0 && payload[i+3] == 0 && (payload[i] != 0 || payload[i+1] != 0) {
				leHighZero++
			}
			if payload[i] == 0 && payload[i+1] == 0 && (payload[i+2] != 0 || payload[i+3] != 0) {
				beHighZero++
			}
		}
		leLikely := leHighZero*4 >= count*3 && beHighZero*2 < count
		beLikely := beHighZero*4 >= count*3 && leHighZero*2 < count
		if leLikely == beLikely {
			return "", false
		}
		littleEndian = leLikely
	}
	var out strings.Builder
	out.Grow(count)
	printable := 0
	for i := 0; i < len(payload); i += 4 {
		var cp uint32
		if littleEndian {
			cp = binary.LittleEndian.Uint32(payload[i : i+4])
		} else {
			cp = binary.BigEndian.Uint32(payload[i : i+4])
		}
		if cp == 0 || cp > unicode.MaxRune || (cp >= 0xD800 && cp <= 0xDFFF) {
			return "", false
		}
		r := rune(cp)
		if (r < 0x20 && r != '\t' && r != '\n' && r != '\r') || r == 0x7f {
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

func countInvalidUTF8Bytes3265(b []byte) int {
	invalid := 0
	for i := 0; i < len(b); {
		if b[i] < 0x80 {
			i++
			continue
		}
		r, size := utf8.DecodeRune(b[i:])
		if r == utf8.RuneError && size == 1 {
			invalid++
			i++
			continue
		}
		i += size
	}
	return invalid
}

// isStrictOpaqueShortRawURLBinary3265 closes all four P0-5 RawURLEncoding
// gaps: 40..63 B NUL-heavy/control binary (including UTF-32LE/BE), 16..39 B
// pure-alphanumeric high-density invalid-UTF-8 binary without NUL, and
// consistent preservation of benign hex digests, camelCase/PascalCase code
// identifiers, and slugs.
func isStrictOpaqueShortRawURLBinary3265(compact string, decoded []byte) bool {
	if len(decoded) < minShortRawURLBinaryAutoBlockBytes {
		return false
	}
	if isPureHexString(compact) || isPureHexOrHyphenHex(compact) || isLowercasePrefixHexID(compact) ||
		isAllUpperASCIIWord(compact) ||
		(isLowercaseBenignPathSlug(compact) && !hasEdgeOrConsecutiveSlugSep(compact)) ||
		isUpperSnakeCaseIdentifier(compact) || allASCIIBase10(compact) ||
		isCamelCaseCodeIdentifier(compact) {
		return false
	}
	var (
		hasNul               bool
		controlNonWhitespace int
		nonPrintable         int
	)
	for _, c := range decoded {
		if c == 0 {
			hasNul = true
			controlNonWhitespace++
			nonPrintable++
			continue
		}
		if c == '\t' || c == '\n' || c == '\r' || (c >= 0x20 && c <= 0x7e) {
			continue
		}
		nonPrintable++
		if c < 0x20 || c == 0x7f {
			controlNonWhitespace++
		}
	}
	utf8Valid := utf8.Valid(decoded)
	if !hasNul && utf8Valid && controlNonWhitespace == 0 {
		return false
	}
	explicitControlBinary := hasNul && controlNonWhitespace*3 >= len(decoded)
	if len(decoded) < midShortRawURLBinaryAutoBlockBytes {
		if explicitControlBinary {
			return true
		}
		if !strings.ContainsAny(compact, "+/=-_") {
			if utf8Valid {
				return false
			}
			invalidUTF8 := countInvalidUTF8Bytes3265(decoded)
			return invalidUTF8*3 >= len(decoded)*2 && nonPrintable*4 >= len(decoded)*3
		}
		return !utf8Valid && (hasNul || controlNonWhitespace >= 2 || nonPrintable*5 >= len(decoded)*2)
	}
	// Medium (40..63 decoded bytes): block both explicit NUL-heavy/control
	// binary (e.g. 44 B UTF-32LE/BE) and invalid-UTF-8 binary blobs, relying
	// on isOrdinaryProseWord / isAllUpperASCIIWord / isCamelCaseCodeIdentifier
	// rather than blanket isPureASCIIWord exemption.
	return explicitControlBinary ||
		(!utf8Valid && (hasNul || controlNonWhitespace >= 2 || nonPrintable*5 >= len(decoded)*2))
}

func isCamelCaseCodeIdentifier3265(s string) bool {
	return isCamelCaseCodeIdentifier3290(s)
}

func isValidUnwrappedBase64RunContinuation3265(
	s string,
	tokEnd, limit int,
	prev byte,
	firstUnesc string,
	firstWasOrdinaryProse bool,
) bool {
	return isValidUnwrappedBase64RunContinuation3290(s, tokEnd, limit, prev, firstUnesc, firstWasOrdinaryProse)
}
