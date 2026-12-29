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

// lenientPercentDecodeBreakInvalid decodes every valid %HH octet while
// replacing malformed percent sequences (such as %ZZ, %Z0, %2G, or %Z before
// another %) with an ASCII space separator so invalid prefixes cannot glue
// alphanumeric characters onto an adjacent secret/PII token and destroy word
// boundaries.
func lenientPercentDecodeBreakInvalid(s string, plusAsSpace bool) (string, bool) {
	if strings.IndexByte(s, '%') < 0 {
		return s, false
	}
	var b strings.Builder
	changed := false
	for i := 0; i < len(s); {
		c := s[i]
		if plusAsSpace && c == '+' {
			if !changed {
				b.Grow(len(s))
				b.WriteString(s[:i])
				changed = true
			}
			b.WriteByte(' ')
			i++
			continue
		}
		if c == '%' {
			if oct, ok := decodePercentOctet(s, i); ok {
				if !changed {
					b.Grow(len(s))
					b.WriteString(s[:i])
					changed = true
				}
				b.WriteByte(oct)
				i += 3
				continue
			}
			if i+1 < len(s) && isAlphaNum(s[i+1]) {
				if !changed {
					b.Grow(len(s))
					b.WriteString(s[:i])
					changed = true
				}
				b.WriteByte(' ')
				if i+2 < len(s) && isAlphaNum(s[i+2]) {
					i += 3
				} else {
					i += 2
				}
				continue
			}
		}
		if changed {
			b.WriteByte(c)
		}
		i++
	}
	if !changed {
		return s, false
	}
	return b.String(), true
}

// isZeroWidthFormatRune3265 extends zero-width/invisible format detection to
// include Hangul invisible fillers (U+115F, U+1160, U+3164, U+FFA0) and
// Unicode combining diacritical marks (U+0300..U+036F) with a zero-allocation
// ASCII fast path.
func isZeroWidthFormatRune3265(r rune) bool {
	if r < 0x80 {
		return false
	}
	return r == 0x00AD ||
		(r >= 0x0300 && r <= 0x036F) ||
		r == 0x115F ||
		r == 0x1160 ||
		r == 0x180E ||
		r == 0x3164 ||
		r == 0xFFA0 ||
		(r >= 0xFE00 && r <= 0xFE0F) ||
		(r >= 0xE0000 && r <= 0xE007F) ||
		(r >= 0xE0100 && r <= 0xE01EF) ||
		unicode.Is(unicode.Cf, r)
}

// normalizeConfusableASCIIRune3265 maps fullwidth ASCII (U+FF01..U+FF5E),
// every non-ASCII Unicode Zs space separator (U+00A0, U+1680, U+2000..U+200A,
// U+202F, U+205F, U+3000, etc.), and Unicode hyphens/dashes (U+2010..U+2015,
// U+2212) to their canonical ASCII equivalents while leaving benign CJK
// punctuation outside those ranges intact.
func normalizeConfusableASCIIRune3265(r rune) (rune, bool) {
	if r < 0x80 {
		return r, false
	}
	if r >= 0xFF01 && r <= 0xFF5E {
		return r - 0xFEE0, true
	}
	if (r >= 0x2010 && r <= 0x2015) || r == 0x2212 {
		return '-', true
	}
	if unicode.Is(unicode.Zs, r) {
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

// hasProviderIDExplicitBinarySuffix3265 reports whether compact starts with a
// known provider ID prefix (e.g. call_, resp_, chatcmpl-) whose suffix decodes
// directly to explicit NUL-heavy/control binary (such as call_AAECAwQFBgcICQoLDA0ODw),
// while returning false for real random alphanumeric provider IDs.
func hasProviderIDExplicitBinarySuffix3265(compact string) bool {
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
	return hasBinaryFileMagic(dec) || hasExplicitControlHeavyBinary3265(dec)
}

type identCharRun3265 struct {
	kind byte // 'U', 'L', or 'D'
	n    int
}

// isCamelCaseCodeIdentifier3265 structurally recognizes ASCII camelCase and
// PascalCase code/test identifiers (including multi-digit test names like
// TestAirlockIssue3236P01PercentZZTailPoisoning, acronym+digit identifiers
// like HTTP2TLS13CipherSuiteAES256GCM, and >=86-char pure-letter PascalCase
// class names up to 256 bytes) with zero word lists, while rejecting random
// high-entropy secrets and opaque base64 blobs.
func isCamelCaseCodeIdentifier3265(s string) bool {
	n := len(s)
	if n < 8 || n > maxCamelCaseCodeIdentifierLen {
		return false
	}
	c0 := s[0]
	if !((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z')) {
		return false
	}

	var runsBuf [64]identCharRun3265
	runs := runsBuf[:0]
	for i := 0; i < n; {
		c := s[i]
		var kind byte
		j := i + 1
		switch {
		case c >= 'a' && c <= 'z':
			kind = 'L'
			for j < n && s[j] >= 'a' && s[j] <= 'z' {
				j++
			}
		case c >= 'A' && c <= 'Z':
			kind = 'U'
			for j < n && s[j] >= 'A' && s[j] <= 'Z' {
				j++
			}
		case c >= '0' && c <= '9':
			kind = 'D'
			for j < n && s[j] >= '0' && s[j] <= '9' {
				j++
			}
		default:
			return false
		}
		runs = append(runs, identCharRun3265{kind: kind, n: j - i})
		i = j
	}

	var (
		hasUpper, hasLower     bool
		lowerTotal             int
		lowerRunCount          int
		digitTotal             int
		word3Count, word3Chars int
		word2Count, word2Chars int
		maxLowerRun            int
		short1Lower            int
		consecShort1Lower      int
		maxConsecShort1Lower   int
		upperMultiToShortLower int
		upperMultiCount        int
		lowerToDigit           int
	)

	for idx, run := range runs {
		var prevKind, nextKind byte
		var prevLen, nextLen int
		if idx > 0 {
			prevKind, prevLen = runs[idx-1].kind, runs[idx-1].n
		}
		if idx+1 < len(runs) {
			nextKind, nextLen = runs[idx+1].kind, runs[idx+1].n
		}

		switch run.kind {
		case 'L':
			hasLower = true
			lowerTotal += run.n
			lowerRunCount++
			if run.n > maxLowerRun {
				maxLowerRun = run.n
			}
			if prevKind == 'D' {
				return false
			}
			if prevKind == 'U' && prevLen >= 2 && run.n <= 2 {
				upperMultiToShortLower++
				if run.n == 2 && nextKind == 'D' {
					return false
				}
			}
			wlen := run.n
			if prevKind == 'U' {
				wlen++
			}
			if run.n >= 3 {
				word3Count++
				word3Chars += wlen
				word2Count++
				word2Chars += wlen
				consecShort1Lower = 0
			} else if run.n == 2 {
				word2Count++
				word2Chars += wlen
				consecShort1Lower = 0
			} else {
				short1Lower++
				consecShort1Lower++
				if consecShort1Lower > maxConsecShort1Lower {
					maxConsecShort1Lower = consecShort1Lower
				}
				if idx == 0 && (nextKind == 'D' || (nextKind == 'U' && nextLen >= 2)) {
					return false
				}
				if idx == len(runs)-1 && prevKind == 'U' && prevLen >= 2 {
					return false
				}
			}
		case 'U':
			hasUpper = true
			if run.n >= 2 {
				upperMultiCount++
				if run.n > 9 {
					return false
				}
			}
		case 'D':
			digitTotal += run.n
			if run.n > 6 {
				return false
			}
			if prevKind == 'L' {
				lowerToDigit++
				allowIPVersion := prevLen == 1 && idx >= 2 && runs[idx-2].kind == 'U' && runs[idx-2].n >= 2 && run.n == 1
				if prevLen < 3 && !allowIPVersion {
					return false
				}
			}
		}
	}

	if !hasUpper || !hasLower {
		return false
	}
	if maxConsecShort1Lower >= 3 {
		return false
	}
	if short1Lower > 2 || short1Lower > word2Count {
		return false
	}
	if upperMultiToShortLower > 2 {
		return false
	}
	if digitTotal*10 > n*3 {
		return false
	}
	if lowerTotal < lowerRunCount*3 {
		if !((word3Count >= 3 && lowerTotal*2 >= lowerRunCount*5) || (n <= 12 && word2Count >= 2)) {
			return false
		}
	}
	if word3Count < 2 {
		shortSingleWordOK := word3Count == 1 &&
			((maxLowerRun >= 4 && word2Count >= 2) || maxLowerRun >= 7 || (n <= 12 && word2Count >= 3)) &&
			n <= 24 && word2Chars*2 >= n
		if !shortSingleWordOK {
			return false
		}
	}
	if digitTotal == 0 && n >= 40 {
		return lowerTotal*5 >= n*3 && word3Chars*5 >= n*3 && upperMultiCount <= 3
	}
	if n >= 40 {
		return lowerTotal*2 >= n && word3Chars*2 >= n
	}
	if lowerTotal*2 < n {
		if word3Chars*20 < n*7 || short1Lower > 1 || upperMultiToShortLower > 1 || lowerToDigit > 1 {
			return false
		}
		return lowerTotal*2 >= lowerRunCount*7
	}
	if upperMultiCount >= 3 && digitTotal > 0 && word3Chars*5 < n*3 {
		return false
	}
	return true
}

// isValidUnwrappedBase64RunContinuation3265 extends unwrapped data:;base64,
// lookahead so 1-character split Base64 runs (e.g. "QUtJ Q T A w M D B ...")
// are recognized structurally as non-prose once 4+ single-char tokens appear,
// preventing 1-char tokens from exhausting lookahead via isOrdinaryProseWord
// while preserving trailing prose such as "is a greeting" or "JSON is...".
func isValidUnwrappedBase64RunContinuation3265(
	s string,
	tokEnd, limit int,
	prev byte,
	firstUnesc string,
	firstWasOrdinaryProse bool,
) bool {
	var joined strings.Builder
	joined.WriteString(firstUnesc)
	hasNonProse := !firstWasOrdinaryProse
	singleCharCount := 0
	if len(firstUnesc) == 1 {
		singleCharCount = 1
	}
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
		if len(unesc) == 1 {
			singleCharCount++
			if singleCharCount >= 4 {
				hasNonProse = true
			}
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
			if unesc == "=" && len(cand)%4 == 3 && !trimmedRight {
				pos = nextPos
				continue
			}
			return false
		}
		if len(cand)%4 == 0 && hasNonProse {
			if dec, decOK := decodeBoundedBase64(cand); decOK {
				if isValidAuditableTextBytes(dec) {
					return true
				}
				if singleCharCount >= 4 && isShortLineBinaryContinuation(cand, dec) {
					return true
				}
			}
		}
		if trimmedRight {
			return false
		}
		pos = nextPos
	}
	return false
}
