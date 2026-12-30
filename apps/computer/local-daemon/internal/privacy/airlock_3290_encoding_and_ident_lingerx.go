package privacy

import (
	"bytes"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxLenientUnwrappedLookaheadTokens3290 = 64
	maxLenientUnwrappedLookaheadBytes3290  = 512
)

// lenientPercentDecodeBreakWidth3290 decodes every valid %HH octet and
// replaces each malformed % prefix (consuming at most maxInvalidConsume bytes
// in {1, 2, 3}, counting the '%' itself) with a single ASCII space separator.
// Returns sawInvalid=true when at least one non-%HH percent sign was present.
func lenientPercentDecodeBreakWidth3290(s string, plusAsSpace bool, maxInvalidConsume int) (decoded string, changed bool, sawInvalid bool) {
	if strings.IndexByte(s, '%') < 0 && (!plusAsSpace || strings.IndexByte(s, '+') < 0) {
		return s, false, false
	}
	var b strings.Builder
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
			sawInvalid = true
			if !changed {
				b.Grow(len(s))
				b.WriteString(s[:i])
				changed = true
			}
			b.WriteByte(' ')
			consume := 1
			if maxInvalidConsume >= 2 && i+1 < len(s) && isAlphaNum(s[i+1]) {
				consume = 2
				if maxInvalidConsume >= 3 && i+2 < len(s) && isAlphaNum(s[i+2]) {
					consume = 3
				}
			}
			i += consume
			continue
		}
		if changed {
			b.WriteByte(c)
		}
		i++
	}
	if !changed {
		return s, false, sawInvalid
	}
	return b.String(), true, sawInvalid
}

// emitInvalidPercentBreakVariants3290 emits up to three bounded O(N) variants
// when s contains malformed percent escapes (% / %Z / %ZZ) so neither a bare
// '%', a single-char '%Z' prefix, nor a two-char '%ZZ'/'%Z0' prefix can glue
// onto or swallow the leading byte of an adjacent secret, PII, or Base64 token.
func emitInvalidPercentBreakVariants3290(s string, plusAsSpace bool, emit func(string)) {
	if strings.IndexByte(s, '%') < 0 {
		return
	}
	v1, ch1, sawInvalid := lenientPercentDecodeBreakWidth3290(s, plusAsSpace, 1)
	if ch1 && v1 != s {
		emit(v1)
	}
	if !sawInvalid {
		return
	}
	v2, ch2, _ := lenientPercentDecodeBreakWidth3290(s, plusAsSpace, 2)
	if ch2 && v2 != s && v2 != v1 {
		emit(v2)
	}
	v3, ch3, _ := lenientPercentDecodeBreakWidth3290(s, plusAsSpace, 3)
	if ch3 && v3 != s && v3 != v1 && v3 != v2 {
		emit(v3)
	}
}

// findEmbeddedCamelCaseKnownSecret3290 scans an alphanumeric token for known
// fixed-format API key prefixes (AWS AKIA/ASIA, Tencent AKID, Alibaba LTAI,
// Google AIza) starting at a CamelCase boundary so attackers cannot disguise
// real cloud keys inside CamelCase identifiers such as
// PrefixTestAKIA0000TESTFAKE9999Suffix.
func findEmbeddedCamelCaseKnownSecret3290(atom string) (relStart, relEnd int, cat EntityCategory, label string, risk RiskLevel, ok bool) {
	n := len(atom)
	if n < 16 || (strings.IndexByte(atom, 'A') < 0 && strings.IndexByte(atom, 'L') < 0) {
		return 0, 0, "", "", "", false
	}
	for i := 0; i <= n-16; i++ {
		if i > 0 {
			prev := atom[i-1]
			if !((prev >= 'a' && prev <= 'z') || (prev >= '0' && prev <= '9') || prev == '_' || prev == '-' || prev == '.') {
				continue
			}
		}
		tail := atom[i:]
		switch atom[i] {
		case 'A':
			if (strings.HasPrefix(tail, "AKIA") || strings.HasPrefix(tail, "ASIA")) && len(tail) >= 20 && isUpperAlphaNum(tail[:20]) {
				end := i + 20
				if isCamelBoundaryRight3290(atom, end) {
					return i, end, CategoryAPIKey, "AWS_ACCESS_KEY", RiskHigh, true
				}
			}
			if strings.HasPrefix(tail, "AKID") && len(tail) >= 36 && isAlphaNumStr(tail[:36]) {
				end := i + 36
				if isCamelBoundaryRight3290(atom, end) {
					return i, end, CategoryAPIKey, "TENCENT_SECRET_ID", RiskHigh, true
				}
			}
			if strings.HasPrefix(tail, "AIza") && len(tail) >= 39 && isBase64URLStr3290(tail[:39]) {
				end := i + 39
				if isCamelBoundaryRight3290(atom, end) {
					return i, end, CategoryAPIKey, "GOOGLE_API_KEY", RiskHigh, true
				}
			}
		case 'L':
			if strings.HasPrefix(tail, "LTAI") && len(tail) >= 16 {
				end := i + 4
				limit := min(n, i+28)
				for end < limit && isAlphaNum(atom[end]) {
					if end-i >= 16 && isCamelBoundaryRight3290(atom, end) {
						break
					}
					end++
				}
				if end-i >= 16 && end-i <= 28 && hasDigit3290(atom[i+4:end]) && isCamelBoundaryRight3290(atom, end) {
					return i, end, CategoryAPIKey, "ALIBABA_ACCESS_KEY", RiskHigh, true
				}
			}
		}
	}
	return 0, 0, "", "", "", false
}

func isCamelBoundaryRight3290(s string, pos int) bool {
	if pos >= len(s) {
		return true
	}
	c := s[pos]
	if !isAlphaNum(c) {
		return true
	}
	if c >= 'a' && c <= 'z' {
		return true
	}
	// A TitleCase word immediately following an all-caps key (e.g. "...9999Suffix").
	return c >= 'A' && c <= 'Z' && pos+1 < len(s) && s[pos+1] >= 'a' && s[pos+1] <= 'z'
}

func isBase64URLStr3290(s string) bool {
	for i := 0; i < len(s); i++ {
		if !isBase64URLByte(s[i]) {
			return false
		}
	}
	return true
}

func hasDigit3290(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			return true
		}
	}
	return false
}

func hasEmbeddedKnownSecretPrefix3290(s string) bool {
	_, _, _, _, _, ok := findEmbeddedCamelCaseKnownSecret3290(s)
	return ok
}

func detectEmbeddedCamelCaseKnownSecret3290(input string, start, end int) []Finding {
	atom := strings.TrimRight(input[start:end], ".")
	relStart, relEnd, cat, label, risk, ok := findEmbeddedCamelCaseKnownSecret3290(atom)
	if !ok {
		return nil
	}
	return []Finding{{
		Start:      start + relStart,
		End:        start + relEnd,
		Category:   cat,
		Label:      label,
		Value:      atom[relStart:relEnd],
		Risk:       risk,
		Confidence: 1.0,
		Source:     SourceDeterministic,
	}}
}

func isASCIIVowelOrY3290(c byte) bool {
	switch c {
	case 'a', 'e', 'i', 'o', 'u', 'y', 'A', 'E', 'I', 'O', 'U', 'Y':
		return true
	default:
		return false
	}
}

func hasTripleLowerRepeat3290(s string) bool {
	if len(s) < 3 {
		return false
	}
	for i := 2; i < len(s); i++ {
		c := s[i]
		if c >= 'a' && c <= 'z' && s[i-1] == c && s[i-2] == c {
			return true
		}
	}
	return false
}

type identRunSpan3290 struct {
	kind  byte // 'U', 'L', or 'D'
	start int
	n     int
}

// isCamelCaseCodeIdentifier3290 structurally recognizes legitimate ASCII
// camelCase, PascalCase, duration-unit (e.g. 30s, 500ms, 64bit), and
// acronym-heavy (e.g. HTTP2TLS13AES256GCMHandlerV2) developer identifiers
// without word lists, while rejecting embedded cloud keys, high-entropy
// consonant-cluster pseudo-CamelCase keys, uniform 4-char Base64 blocks, and
// NUL-bearing/repetitive binary Base64 disguises.
func isCamelCaseCodeIdentifier3290(s string) bool {
	n := len(s)
	if n < 8 || n > maxCamelCaseCodeIdentifierLen {
		return false
	}
	c0 := s[0]
	if !((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z')) {
		return false
	}
	if hasEmbeddedKnownSecretPrefix3290(s) {
		return false
	}
	if n >= 40 && hasTripleLowerRepeat3290(s) {
		return false
	}

	var runsBuf [64]identRunSpan3290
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
		runs = append(runs, identRunSpan3290{kind: kind, start: i, n: j - i})
		i = j
	}

	var (
		hasUpper, hasLower     bool
		lowerTotal             int
		lowerRunCount          int
		digitTotal             int
		maxDigitRun            int
		word3Count, word3Chars int
		word2Count, word2Chars int
		maxLowerRun            int
		short1Lower            int
		consecShort1Lower      int
		maxConsecShort1Lower   int
		upperMultiToShortLower int
		upperMultiCount        int
		singleUpperBeforeDigit int
		lowerToDigit           int
		digitUnitCount         int
		wordsChecked           int
		wordsWithVowel         int
		wordsWithLowerVowel    int
		wordsLen4Exact         int
		wordsLenGE5            int
		lowerCharsInWords      int
		lowerVowelsInWords     int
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
			if prevKind == 'D' {
				// Allow structured short unit/ordinal suffixes right after a
				// bounded digit run (e.g. 30s, 500ms, 24h, 64bit, 128kb, 2fa,
				// 3d, 1st) terminating at a CamelCase boundary or end-of-token.
				if run.n > 3 || prevLen > 4 || (nextKind != 0 && nextKind != 'U') {
					return false
				}
				digitUnitCount++
				if digitUnitCount > 2 {
					return false
				}
				lowerTotal += run.n
				consecShort1Lower = 0
				continue
			}

			lowerTotal += run.n
			lowerRunCount++
			if run.n > maxLowerRun {
				maxLowerRun = run.n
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
			if wlen >= 3 {
				wordsChecked++
				if wlen == 4 {
					wordsLen4Exact++
				} else if wlen >= 5 {
					wordsLenGE5++
				}
				lowerHasV := false
				lowerCharsInWords += run.n
				for k := run.start; k < run.start+run.n; k++ {
					if isASCIIVowelOrY3290(s[k]) {
						lowerHasV = true
						lowerVowelsInWords++
					}
				}
				wordHasV := lowerHasV
				if !wordHasV && prevKind == 'U' && isASCIIVowelOrY3290(s[run.start-1]) {
					wordHasV = true
				}
				if wordHasV {
					wordsWithVowel++
				}
				if lowerHasV {
					wordsWithLowerVowel++
				}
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
			} else if nextKind == 'D' {
				singleUpperBeforeDigit++
			}
		case 'D':
			digitTotal += run.n
			if run.n > maxDigitRun {
				maxDigitRun = run.n
			}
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
	if maxConsecShort1Lower >= 3 || short1Lower > 2 || short1Lower > word2Count {
		return false
	}
	if upperMultiToShortLower > 2 || digitTotal*10 > n*3 {
		return false
	}

	// Phonotactic vowel/block structure guards (zero word lists): reject
	// consonant-heavy random pseudo-CamelCase keys and uniform 4-char Base64
	// disguises while preserving real technical identifiers (including occasional
	// vowelless tech abbreviations like Http/Grpc/Sync).
	if wordsChecked >= 2 && wordsWithVowel*4 < wordsChecked*3 {
		return false
	}
	if wordsChecked >= 4 && wordsWithLowerVowel*2 < wordsChecked {
		return false
	}
	if lowerCharsInWords >= 12 && lowerVowelsInWords*4 < lowerCharsInWords {
		return false
	}
	if n >= 24 && wordsChecked >= 6 && wordsLenGE5 == 0 && wordsLen4Exact*5 >= wordsChecked*4 {
		return false
	}
	if n >= 64 {
		if wordsLenGE5 < 2 {
			return false
		}
		if dec, ok := decodeBoundedBase64(s); ok {
			if hasBinaryFileMagic(dec) || hasExplicitControlHeavyBinary3265(dec) {
				return false
			}
			if nulCount := bytes.Count(dec, []byte{0}); nulCount >= 3 && nulCount*20 >= len(dec) {
				return false
			}
		}
	}
	if n >= 24 && (wordsLenGE5 == 0 || wordsWithVowel < wordsChecked || lowerVowelsInWords*10 < lowerCharsInWords*3) &&
		shannonEntropy(s) >= 4.6 {
		return false
	}

	// Acronym-heavy developer identifiers (e.g. HTTP2TLS13AES256GCMHandlerV2):
	// structured multi-letter all-caps acronyms + bounded digits + 1..2 genuine
	// vowel-bearing words of length >= 5.
	acronymIdentOK := word3Count >= 1 &&
		maxLowerRun >= 4 &&
		lowerRunCount <= 2 &&
		upperMultiCount >= 2 &&
		singleUpperBeforeDigit <= 1 &&
		short1Lower == 0 &&
		upperMultiToShortLower == 0 &&
		lowerToDigit == 0 &&
		digitUnitCount <= 1 &&
		maxDigitRun <= 4 &&
		n <= 48 &&
		wordsChecked >= 1 &&
		wordsWithLowerVowel == wordsChecked &&
		shannonEntropy(s) < 4.55
	if acronymIdentOK {
		return true
	}

	if lowerRunCount > 0 && lowerTotal < lowerRunCount*3 {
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
		return lowerRunCount > 0 && lowerTotal*2 >= lowerRunCount*7
	}
	if upperMultiCount >= 3 && digitTotal > 0 && word3Chars*5 < n*3 {
		return false
	}
	return true
}

// hasProviderIDExplicitBinarySuffix3290 reports whether a provider-ID-prefixed
// token (call_, resp_, chatcmpl-, etc.) carries a binary Base64 suffix:
// file magic, explicit NUL/control-heavy binary, or dense non-NUL invalid-UTF-8
// binary (>=24 B with >=75% invalid UTF-8 & >=80% non-printable, or >=32 B
// with >=66% invalid UTF-8 & >=75% non-printable), while preserving real
// short alphanumeric call_/chatcmpl- IDs and pure-hex resp_/file_ IDs.
func hasProviderIDExplicitBinarySuffix3290(compact string) bool {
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
	if len(dec) < 24 || utf8.Valid(dec) {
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
	return invalidUTF8*4 >= len(dec)*3 && nonPrintable*5 >= len(dec)*4
}

func isKnownPureHexProviderID3290(compact string) bool {
	if len(compact) > 96 || !isKnownProviderIDPrefixToken(compact) {
		return false
	}
	sep := strings.IndexAny(compact, "_-")
	if sep < 0 || sep+16 > len(compact) {
		return false
	}
	suffix := compact[sep+1:]
	return isPureHexString(suffix) || isPureHexOrHyphenHex(suffix)
}

// shouldTrustMultilineWrappedBinary3290 decides whether a decoded non-text
// multi-line Base64 run should arm Strict opaque_binary_base64 blocking. It
// covers narrow uniform line widths (2, 3, 4, 6, 8+) and uneven wraps >= 40 B
// while keeping stacked benign identifiers and prose free of false positives.
func shouldTrustMultilineWrappedBinary3290(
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
	uniformAll := firstLen >= 2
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
	// Very narrow uniform chunks (2..3 chars across >=8 lines) never occur as
	// ordinary identifier lists.
	if uniformAll && firstLen <= 3 && len(lines) >= 8 && !allOrdinaryProse && len(decoded) >= minShortRawURLBinaryAutoBlockBytes {
		return true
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

// isStrictDataURIDelimiterPrefixRune3290 reports whether r is any ASCII or
// Unicode punctuation/symbol delimiter immediately preceding "data:" (such as
// ',', ';', '|', '/', '=', ':', U+00AB, U+300C, U+300E, U+3010, U+300A,
// U+201C, or U+2018).
func isStrictDataURIDelimiterPrefixRune3290(r rune) bool {
	if r == 0 || unicode.IsSpace(r) || unicode.IsLetter(r) || unicode.IsDigit(r) {
		return false
	}
	return unicode.IsPunct(r) || unicode.IsSymbol(r)
}

func matchingClosingUnicodeWrapper3290(open rune) rune {
	switch open {
	case '\u00ab': // left-pointing double angle quotation mark
		return '\u00bb'
	case '\u300c': // left corner bracket
		return '\u300d'
	case '\u300e': // left white corner bracket
		return '\u300f'
	case '\u3010': // left black lenticular bracket
		return '\u3011'
	case '\u300a': // left double angle bracket
		return '\u300b'
	case '\u3008': // left angle bracket
		return '\u3009'
	case '\u201c': // left double quotation mark
		return '\u201d'
	case '\u2018': // left single quotation mark
		return '\u2019'
	case '\uff08': // fullwidth left parenthesis
		return '\uff09'
	case '\uff3b': // fullwidth left square bracket
		return '\uff3d'
	case '\uff5b': // fullwidth left curly bracket
		return '\uff5d'
	default:
		return 0
	}
}

// trimRightDataURIWrapperRunes3290 trims ASCII wrapper/pipe punctuation and
// trailing non-ASCII Unicode punctuation/symbols (such as '|', U+00BB, U+300D,
// U+300F, U+3011, U+300B, U+201D, U+2019) from an extracted data: URI
// inspection candidate without touching legal RFC 2396 ASCII uric bytes.
func trimRightDataURIWrapperRunes3290(s string, trimSentencePunct bool) string {
	for len(s) > 0 {
		last := s[len(s)-1]
		if last < 0x80 {
			switch last {
			case '\'', '"', '<', '>', ')', ']', '}', '`', '|':
				s = s[:len(s)-1]
				continue
			case '.', '!', '?', ';', ',', ':':
				if trimSentencePunct {
					s = s[:len(s)-1]
					continue
				}
			}
			break
		}
		r, size := utf8.DecodeLastRuneInString(s)
		if r == utf8.RuneError && size == 1 {
			break
		}
		if unicode.IsPunct(r) || unicode.IsSymbol(r) {
			s = s[:len(s)-size]
			continue
		}
		break
	}
	return s
}

// isValidUnwrappedBase64RunContinuation3290 extends unwrapped data:;base64,
// lookahead to prevent 1-char, 2-char, and TitleCase Base64-decodable chunks
// (e.g. 16+ "Im lm" pairs before an encoded secret) from exhausting the
// lookahead window via isOrdinaryProseWord, while still stopping cleanly on
// ordinary trailing English prose ("is a greeting.", "JSON is the output format.").
func isValidUnwrappedBase64RunContinuation3290(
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
	shortChunkCount := 0
	titleCaseCount := 0
	if len(firstUnesc) == 1 {
		singleCharCount = 1
	}
	if len(firstUnesc) <= 2 {
		shortChunkCount = 1
	}
	if len(firstUnesc) >= 2 && firstUnesc[0] >= 'A' && firstUnesc[0] <= 'Z' {
		titleCaseCount = 1
	}
	pos := tokEnd

	for step := 1; step < maxLenientUnwrappedLookaheadTokens3290; step++ {
		tok, nextPos, trimmedRight, ok := peekUnwrappedBase64RunToken(s, pos, limit, prev)
		if !ok {
			return false
		}
		unesc := unescapePercentIfNeeded(tok)
		if unesc == "" || joined.Len()+len(unesc) > maxLenientUnwrappedLookaheadBytes3290 {
			return false
		}
		if len(unesc) == 1 {
			singleCharCount++
			if singleCharCount >= 4 {
				hasNonProse = true
			}
		}
		if len(unesc) <= 2 {
			shortChunkCount++
		}
		if len(unesc) >= 2 && unesc[0] >= 'A' && unesc[0] <= 'Z' {
			titleCaseCount++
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
		if len(cand)%4 == 0 {
			if hasNonProse || (len(cand) >= 8 && (shortChunkCount >= 4 || titleCaseCount >= 4)) {
				if dec, decOK := decodeBoundedBase64(cand); decOK {
					if isValidAuditableTextBytes(dec) {
						return true
					}
					if singleCharCount >= 4 && isShortLineBinaryContinuation(cand, dec) {
						return true
					}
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
