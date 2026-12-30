package privacy

import (
	"bytes"
	"strings"
	"unicode/utf8"
)

const maxProviderIDDelimChecks3338 = 16

// isNonWhitespaceASCIICtrl3338 reports whether c is a non-whitespace ASCII C0
// control byte (0x00..0x08, 0x0B, 0x0C, 0x0E..0x1F) or DEL (0x7F), preserving
// standard whitespace (\t, \n, \r) with zero heap allocations.
func isNonWhitespaceASCIICtrl3338(c byte) bool {
	if c < 0x20 {
		return c != '\t' && c != '\n' && c != '\r'
	}
	return c == 0x7f
}

// isInvisibleC1ControlRune3338 reports whether r is a C1 control character
// (U+0080..U+009F) other than NEL (U+0085), which acts as a line separator.
func isInvisibleC1ControlRune3338(r rune) bool {
	return r >= 0x0080 && r <= 0x009F && r != 0x0085
}

// isCamelSecretBoundaryRight3338 extends isCamelSecretBoundaryRight3305 to
// accept end-of-atom uppercase acronyms (2..6 ASCII letters such as ID, API,
// URL, SDK, CLI, JWT, HTTP, HTTPS) AND digit-to-TitleCase/Acronym boundaries
// ([0-9]{1,4}[A-Z][a-z] or [0-9]{1,4}[A-Z]{2,6}([a-z]|EOF), e.g. 2Handler).
func isCamelSecretBoundaryRight3338(s string, pos int) bool {
	if pos >= len(s) {
		return true
	}
	c := s[pos]
	if !isAlphaNum(c) || (c >= 'a' && c <= 'z') {
		return true
	}
	if c >= '0' && c <= '9' {
		d := pos
		limit := min(len(s), pos+4)
		for d < limit && s[d] >= '0' && s[d] <= '9' {
			d++
		}
		if d < len(s) && s[d] >= 'A' && s[d] <= 'Z' {
			return isCamelUpperRightBoundary3338(s, d)
		}
		return false
	}
	if c >= 'A' && c <= 'Z' {
		return isCamelUpperRightBoundary3338(s, pos)
	}
	return false
}

func isCamelUpperRightBoundary3338(s string, pos int) bool {
	if pos+1 >= len(s) {
		return false
	}
	next := s[pos+1]
	if (next >= 'a' && next <= 'z') || (next >= '0' && next <= '9') {
		return true
	}
	if next >= 'A' && next <= 'Z' {
		k := pos + 2
		limit := min(len(s), pos+10)
		for k < limit && s[k] >= 'A' && s[k] <= 'Z' {
			k++
		}
		// Uppercase acronym at end of atom (e.g. ...9999ID, ...9999API).
		if k == len(s) && k-pos >= 2 && k-pos <= 6 {
			return true
		}
		if k < len(s) && ((s[k] >= 'a' && s[k] <= 'z') || (s[k] >= '0' && s[k] <= '9')) {
			return true
		}
	}
	return false
}

// hasUpperSnakeExplicitBinary3338 reports whether an UPPER_SNAKE_CASE-shaped
// token decodes to explicit binary file magic or NUL/0xFF-heavy binary (e.g.
// AAA_AAA_... with 68% NUL bytes), while preserving real UPPER_SNAKE_CASE
// constants whose uppercase letters naturally yield low-rate <0x20 bytes.
func hasUpperSnakeExplicitBinary3338(decoded []byte) bool {
	if len(decoded) < minShortRawURLBinaryAutoBlockBytes {
		return false
	}
	if hasBinaryFileMagic(decoded) {
		return true
	}
	nulCount := bytes.Count(decoded, []byte{0})
	if nulCount >= 4 && nulCount*5 >= len(decoded) {
		return true
	}
	ffCount := bytes.Count(decoded, []byte{0xff})
	if ffCount >= 4 && ffCount*2 >= len(decoded) {
		return true
	}
	return false
}

// isNarrowBase64Stack3338 detects narrow vertical Base64 stacks of width 1..3
// (either uniform or mixed width 1+2 / 1..3, with >=8 lines and >=12 Base64
// chars total) so allOrdinaryProse never skips decoding mixed 1+2 stacks
// ("Y\nW\n...\nQu\n...") or width-3 TitleCase stacks ("Gyk\nDgy\nKdg\nYkd\n").
func isNarrowBase64Stack3338(lines []string, totalLen int) bool {
	if len(lines) < 8 || totalLen < 12 {
		return false
	}
	for _, ln := range lines {
		if len(ln) == 0 || len(ln) > 3 {
			return false
		}
	}
	return true
}

// shouldTrustNarrowMultilineBinary3338 decides whether a narrow width 1..3
// (uniform or mixed) vertical Base64 stack decoding to non-UTF-8 binary should
// arm Strict opaque binary auto-blocking while preserving benign vertical lists
// of numbers, US state codes, lowercase short words, or month/day abbreviations.
func shouldTrustNarrowMultilineBinary3338(lines []string, decoded []byte) bool {
	if len(lines) < 8 || len(decoded) < minShortRawURLBinaryAutoBlockBytes {
		return false
	}
	maxLen := 0
	var hasUpper, hasLower, hasDigitOrSym bool
	allUpperOnly := true
	allLowerOnly := true
	allDigitsOnly := true
	len3Lines := 0
	len3StrictVowelLines := 0

	for _, ln := range lines {
		if len(ln) == 0 || len(ln) > 3 {
			return false
		}
		if len(ln) > maxLen {
			maxLen = len(ln)
		}
		hasStrictVowel := false
		for i := 0; i < len(ln); i++ {
			c := ln[i]
			switch {
			case c >= 'A' && c <= 'Z':
				hasUpper = true
				allLowerOnly = false
				allDigitsOnly = false
			case c >= 'a' && c <= 'z':
				hasLower = true
				allUpperOnly = false
				allDigitsOnly = false
			case c >= '0' && c <= '9':
				hasDigitOrSym = true
				allUpperOnly = false
				allLowerOnly = false
			default:
				hasDigitOrSym = true
				allUpperOnly = false
				allLowerOnly = false
				allDigitsOnly = false
			}
			switch c {
			case 'a', 'e', 'i', 'o', 'u', 'A', 'E', 'I', 'O', 'U':
				hasStrictVowel = true
			}
		}
		if len(ln) == 3 {
			len3Lines++
			if hasStrictVowel {
				len3StrictVowelLines++
			}
		}
	}
	if allDigitsOnly || allUpperOnly {
		return false
	}
	if maxLen <= 2 {
		if hasUpper && hasLower {
			return true
		}
		if hasDigitOrSym {
			return true
		}
		return !allLowerOnly || len(decoded) >= midShortRawURLBinaryAutoBlockBytes
	}
	// Width 1..3 (including uniform width-3 TitleCase stacks such as
	// "Gyk\nDgy\nKdg\nYkd\n"): allow real short-word lists like 12 months
	// ("Jan..Dec": 27 B decoded, 100% strict vowels) while blocking consonant-
	// heavy or >=40 B binary stacks.
	if hasDigitOrSym {
		return true
	}
	if allLowerOnly {
		return len(decoded) >= midShortRawURLBinaryAutoBlockBytes
	}
	if len(decoded) >= midShortRawURLBinaryAutoBlockBytes {
		return true
	}
	if len3Lines > 0 && len3StrictVowelLines*2 < len3Lines {
		return true
	}
	invalidUTF8 := countInvalidUTF8Bytes3265(decoded)
	return invalidUTF8*3 >= len(decoded)*2
}

// stripMarkdownQuotePrefix3338 removes leading Markdown blockquote prefixes
// (">" / "> " / ">> ") from a line and reports whether a quote prefix was seen.
func stripMarkdownQuotePrefix3338(trimmed string) (rest string, quoted bool) {
	if trimmed == "" || trimmed[0] != '>' {
		return trimmed, false
	}
	i := 0
	for i < len(trimmed) && (trimmed[i] == '>' || trimmed[i] == ' ' || trimmed[i] == '\t') {
		i++
	}
	return strings.TrimRight(trimmed[i:], " \t\r"), true
}

// hasProviderIDExplicitBinarySuffix3338 iterates over EVERY '_' and '-'
// delimiter boundary in a provider-ID-shaped token (not just the first
// delimiter) and checks both every trailing suffix and every delimited segment
// so multi-delimiter phase shifts (call_a_<7x..14x gYKD>, resp_a_<12x gYKD>)
// cannot hide dense invalid-UTF-8 binary behind a 1..2-char segment.
func hasProviderIDExplicitBinarySuffix3338(compact string) bool {
	if !isKnownProviderIDPrefixToken(compact) {
		return false
	}
	n := len(compact)
	checks := 0
	segStart := 0
	for i := 0; i <= n && checks < maxProviderIDDelimChecks3338; i++ {
		if i < n && compact[i] != '_' && compact[i] != '-' {
			continue
		}
		if segStart > 0 && i-segStart >= 12 {
			checks++
			if isExplicitBinaryProviderSegment3338(compact[segStart:i]) {
				return true
			}
		}
		if i < n && n-(i+1) >= 12 {
			checks++
			if isExplicitBinaryProviderSegment3338(compact[i+1:]) {
				return true
			}
		}
		segStart = i + 1
	}
	return false
}

func isExplicitBinaryProviderSegment3338(cand string) bool {
	if len(cand) < 12 || isPureHexString(cand) || isPureHexOrHyphenHex(cand) ||
		isUUIDShape(cand) ||
		(isLowercaseBenignPathSlug(cand) && !hasEdgeOrConsecutiveSlugSep(cand)) {
		return false
	}
	dec, ok := decodeBoundedBase64(cand)
	if !ok {
		return false
	}
	if isUpperSnakeCaseIdentifier(cand) && !hasUpperSnakeExplicitBinary3338(dec) {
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

// hasCNResidentIDDigitCandidate3338 reports whether s contains a bounded 18-char
// digit run ([0-9]{17}[0-9Xx]) not embedded in a longer alphanumeric run,
// avoiding RE2 scans over 200 KiB uninterrupted digit runs.
func hasCNResidentIDDigitCandidate3338(s string) bool {
	if len(s) >= simdDigitCountMinBytes3338 && !hasAtLeastASCIIDigitsSIMD3338(s, 17) {
		return false
	}
	n := len(s)
	for i := 0; i < n; {
		if s[i] < '0' || s[i] > '9' {
			i++
			continue
		}
		start := i
		for i < n && s[i] >= '0' && s[i] <= '9' {
			i++
		}
		runLen := i - start
		end := i
		if runLen == 17 && i < n && (s[i] == 'X' || s[i] == 'x') {
			runLen = 18
			end = i + 1
		}
		if runLen == 18 {
			prevBad := start > 0 && (isAlphaNum(s[start-1]) || s[start-1] == '-')
			nextBad := end < n && (isAlphaNum(s[end]) || s[end] == '-')
			if !prevBad && !nextBad {
				return true
			}
		}
	}
	return false
}
