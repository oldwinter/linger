package privacy

import (
	"strings"
	"unicode/utf8"
)

func classifyLower4Tok3432(tok string) (inv, nonP, vowel int, midNonPrint, ok bool) {
	if len(tok) != 4 {
		return 0, 0, 0, false, false
	}
	c0, c1, c2, c3 := tok[0], tok[1], tok[2], tok[3]
	if c0 < 'a' || c0 > 'z' || c1 < 'a' || c1 > 'z' || c2 < 'a' || c2 > 'z' || c3 < 'a' || c3 > 'z' {
		return 0, 0, 0, false, false
	}
	v0 := int(c0-'a') + 26
	v1 := int(c1-'a') + 26
	v2 := int(c2-'a') + 26
	v3 := int(c3-'a') + 26
	b0 := byte((v0 << 2) | (v1 >> 4))
	b1 := byte(((v1 & 0x0f) << 4) | (v2 >> 2))
	b2 := byte(((v2 & 0x03) << 6) | v3)
	if (b0 >= 0xC2 && b0 <= 0xCF && b1 >= 0x80 && b1 <= 0xBF) ||
		(b1 >= 0xC2 && b1 <= 0xDF && b2 >= 0x80 && b2 <= 0xBF) ||
		(b1 >= 0xE0 && b1 <= 0xEF) || b2 >= 0xC2 {
		return 0, 0, 0, false, false
	}
	if b0 >= 0x80 {
		inv++
	}
	if b1 >= 0x80 {
		inv++
	}
	if b2 >= 0x80 {
		inv++
	}
	p0 := (b0 >= 0x20 && b0 <= 0x7e) || b0 == '\t' || b0 == '\n' || b0 == '\r'
	p1 := (b1 >= 0x20 && b1 <= 0x7e) || b1 == '\t' || b1 == '\n' || b1 == '\r'
	p2 := (b2 >= 0x20 && b2 <= 0x7e) || b2 == '\t' || b2 == '\n' || b2 == '\r'
	if !p0 {
		nonP++
	}
	if !p1 {
		nonP++
	}
	if !p2 {
		nonP++
	}
	if c0 == 'a' || c0 == 'e' || c0 == 'i' || c0 == 'o' || c0 == 'u' ||
		c1 == 'a' || c1 == 'e' || c1 == 'i' || c1 == 'o' || c1 == 'u' ||
		c2 == 'a' || c2 == 'e' || c2 == 'i' || c2 == 'o' || c2 == 'u' ||
		c3 == 'a' || c3 == 'e' || c3 == 'i' || c3 == 'o' || c3 == 'u' {
		vowel = 1
	}
	return inv, nonP, vowel, !p1, true
}

func isLower4StatsBenign3432(count, invalidUTF8, nonPrintable, strictVowelLines int) bool {
	totalDec := count * 3
	if invalidUTF8 == 0 && nonPrintable == 0 {
		return false
	}
	if invalidUTF8*50 >= totalDec*31 && nonPrintable*20 >= totalDec*17 {
		return false
	}
	if totalDec >= midShortRawURLBinaryAutoBlockBytes &&
		invalidUTF8*5 >= totalDec*3 && nonPrintable*5 >= totalDec*4 {
		return false
	}
	if strictVowelLines*2 < count && invalidUTF8*2 >= totalDec {
		return false
	}
	return true
}

// isFastBenignLowercaseNarrowStack3432 mathematically proves in a single
// zero-allocation pass whether a large (>=64 tokens) pure-lowercase 4-char
// Base64 stack decodes strictly to non-auditable, non-magic, non-printable-run,
// non-binary-threshold bytes so precheckBenign skips 240 KiB buffer copies.
func isFastBenignLowercaseNarrowStack3432(sub []string) bool {
	n := len(sub)
	if n < 64 {
		return false
	}
	var (
		invalidUTF8      int
		nonPrintable     int
		strictVowelLines int
		prevTok          string
		prevInv          int
		prevNonP         int
		prevVowel        int
		sameCount        int
	)
	for idx, tok := range sub {
		if idx > 0 && tok == prevTok {
			sameCount++
			continue
		}
		if sameCount > 0 {
			invalidUTF8 += sameCount * prevInv
			nonPrintable += sameCount * prevNonP
			strictVowelLines += sameCount * prevVowel
			sameCount = 0
		}
		inv, nonP, vw, midNonPrint, ok := classifyLower4Tok3432(tok)
		if !ok || !midNonPrint {
			return false
		}
		prevTok = tok
		prevInv = inv
		prevNonP = nonP
		prevVowel = vw
		invalidUTF8 += inv
		nonPrintable += nonP
		strictVowelLines += vw
	}
	if sameCount > 0 {
		invalidUTF8 += sameCount * prevInv
		nonPrintable += sameCount * prevNonP
		strictVowelLines += sameCount * prevVowel
	}
	return isLower4StatsBenign3432(n, invalidUTF8, nonPrintable, strictVowelLines)
}

// stripMultilinePrefix3432 strips up to maxMultilinePrefixRounds3386 layered
// prefixes (Markdown quote/list/checkbox/heading/table including multi-column
// "| 1 | QUtJ |", SQL/C comments, Unicode bullets, numeric/alphabetic lists,
// and YAML "key: <chunk>" prefixes) in a single zero-allocation index pass.
func stripMultilinePrefix3432(rawLine string, activeHasPrefix bool) (rest string, hasPrefix bool) {
	hi := len(rawLine)
	for hi > 0 && (rawLine[hi-1] == '\r' || rawLine[hi-1] == ' ' || rawLine[hi-1] == '\t') {
		hi--
	}
	lo := 0
	for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
		lo++
	}
	if lo >= hi {
		return "", false
	}
	activeKind := multilinePrefixNone3378
	if activeHasPrefix {
		activeKind = multilinePrefixList3378
	}

	for round := 0; round < maxMultilinePrefixRounds3386 && lo < hi; round++ {
		c0 := rawLine[lo]
		switch {
		case c0 == '>':
			lo++
			for lo < hi && (rawLine[lo] == '>' || rawLine[lo] == ' ' || rawLine[lo] == '\t') {
				lo++
			}
			hasPrefix = true
			activeKind = multilinePrefixQuote3378
		case c0 == '-':
			if lo+1 < hi && (rawLine[lo+1] == ' ' || rawLine[lo+1] == '\t') {
				lo += 2
				for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
					lo++
				}
				hasPrefix = true
				activeKind = multilinePrefixList3378
			} else if lo+1 < hi && rawLine[lo+1] == '-' {
				j := lo + 2
				for j < hi && rawLine[j] == '-' {
					j++
				}
				if j < hi && (rawLine[j] == ' ' || rawLine[j] == '\t') {
					for j < hi && (rawLine[j] == ' ' || rawLine[j] == '\t') {
						j++
					}
					lo = j
					hasPrefix = true
					activeKind = multilinePrefixComment3386
				} else {
					return rawLine[lo:hi], hasPrefix
				}
			} else if lo+1 == hi && activeKind == multilinePrefixList3378 {
				return "", true
			} else {
				return rawLine[lo:hi], hasPrefix
			}
		case c0 == '+':
			if lo+1 < hi && (rawLine[lo+1] == ' ' || rawLine[lo+1] == '\t') {
				lo += 2
				for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
					lo++
				}
				hasPrefix = true
				activeKind = multilinePrefixList3378
			} else if lo+1 == hi && activeKind == multilinePrefixList3378 {
				return "", true
			} else {
				return rawLine[lo:hi], hasPrefix
			}
		case c0 == '*':
			j := lo + 1
			for j < hi && rawLine[j] == '*' {
				j++
			}
			if j < hi && (rawLine[j] == ' ' || rawLine[j] == '\t') {
				for j < hi && (rawLine[j] == ' ' || rawLine[j] == '\t') {
					j++
				}
				lo = j
				hasPrefix = true
				activeKind = multilinePrefixList3378
			} else if j == hi && j-lo <= 3 {
				return "", true
			} else {
				return rawLine[lo:hi], hasPrefix
			}
		case c0 == '[':
			if lo+3 < hi && rawLine[lo+2] == ']' &&
				(rawLine[lo+1] == ' ' || rawLine[lo+1] == 'x' || rawLine[lo+1] == 'X') &&
				(rawLine[lo+3] == ' ' || rawLine[lo+3] == '\t') {
				lo += 4
				for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
					lo++
				}
				hasPrefix = true
				activeKind = multilinePrefixList3378
			} else {
				return rawLine[lo:hi], hasPrefix
			}
		case c0 == '/':
			if lo+1 < hi && rawLine[lo+1] == '/' {
				j := lo + 2
				for j < hi && rawLine[j] == '/' {
					j++
				}
				if j < hi && (rawLine[j] == ' ' || rawLine[j] == '\t') {
					for j < hi && (rawLine[j] == ' ' || rawLine[j] == '\t') {
						j++
					}
					lo = j
					hasPrefix = true
					activeKind = multilinePrefixSlash3378
				} else if j == hi && activeKind == multilinePrefixSlash3378 {
					return "", true
				} else {
					return rawLine[lo:hi], hasPrefix
				}
			} else {
				return rawLine[lo:hi], hasPrefix
			}
		case c0 == '#':
			lo++
			for lo < hi && rawLine[lo] == '#' {
				lo++
			}
			for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
				lo++
			}
			hasPrefix = true
			activeKind = multilinePrefixHash3378
		case c0 == '|':
			lo++
			for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
				lo++
			}
			if hi > lo && rawLine[hi-1] == '|' {
				hi--
				for hi > lo && (rawLine[hi-1] == ' ' || rawLine[hi-1] == '\t') {
					hi--
				}
			}
			if lastPipe := strings.LastIndexByte(rawLine[lo:hi], '|'); lastPipe >= 0 {
				cellLo := lo + lastPipe + 1
				for cellLo < hi && (rawLine[cellLo] == ' ' || rawLine[cellLo] == '\t') {
					cellLo++
				}
				if cellLo < hi {
					lo = cellLo
				}
			}
			hasPrefix = true
			activeKind = multilinePrefixPipe3378
		case c0 >= '0' && c0 <= '9':
			j := lo + 1
			for j < hi && j-lo < 6 && rawLine[j] >= '0' && rawLine[j] <= '9' {
				j++
			}
			if j < hi && (rawLine[j] == '.' || rawLine[j] == ')') {
				if j+1 < hi && (rawLine[j+1] == ' ' || rawLine[j+1] == '\t') {
					lo = j + 2
					for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
						lo++
					}
					hasPrefix = true
					activeKind = multilinePrefixList3378
					continue
				}
				if j+1 == hi && activeKind == multilinePrefixList3378 {
					return "", true
				}
			}
			if nextLo, ok := matchYAMLKeyPrefix3432(rawLine, lo, hi); ok {
				lo = nextLo
				hasPrefix = true
				activeKind = multilinePrefixList3378
				continue
			}
			return rawLine[lo:hi], hasPrefix
		case (c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || c0 == '_':
			if c0 != '_' {
				j := lo + 1
				for j < hi && j-lo < 3 && ((rawLine[j] >= 'a' && rawLine[j] <= 'z') || (rawLine[j] >= 'A' && rawLine[j] <= 'Z')) {
					j++
				}
				if j < hi && (rawLine[j] == ')' || rawLine[j] == '.') &&
					j+1 < hi && (rawLine[j+1] == ' ' || rawLine[j+1] == '\t') {
					lo = j + 2
					for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
						lo++
					}
					hasPrefix = true
					activeKind = multilinePrefixList3378
					continue
				}
			}
			if nextLo, ok := matchYAMLKeyPrefix3432(rawLine, lo, hi); ok {
				lo = nextLo
				hasPrefix = true
				activeKind = multilinePrefixList3378
				continue
			}
			return rawLine[lo:hi], hasPrefix
		case c0 >= 0x80:
			r, size := utf8.DecodeRuneInString(rawLine[lo:hi])
			if r == '\u2022' || r == '\u25e6' || r == '\u25aa' || r == '\u25b8' ||
				r == '\u2023' || r == '\u2013' || r == '\u2014' {
				if lo+size < hi && (rawLine[lo+size] == ' ' || rawLine[lo+size] == '\t') {
					lo += size + 1
					for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
						lo++
					}
					hasPrefix = true
					activeKind = multilinePrefixList3378
					continue
				}
				if lo+size == hi && activeKind == multilinePrefixList3378 {
					return "", true
				}
			}
			return rawLine[lo:hi], hasPrefix
		default:
			return rawLine[lo:hi], hasPrefix
		}
	}
	return rawLine[lo:hi], hasPrefix
}

func matchYAMLKeyPrefix3432(s string, lo, hi int) (int, bool) {
	limit := min(hi, lo+32)
	j := lo
	for j < limit {
		c := s[j]
		if c == ':' {
			if j > lo && j+1 < hi && (s[j+1] == ' ' || s[j+1] == '\t') {
				next := j + 2
				for next < hi && (s[next] == ' ' || s[next] == '\t') {
					next++
				}
				return next, true
			}
			return lo, false
		}
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.') {
			return lo, false
		}
		j++
	}
	return lo, false
}

// stripMultilineLineWrapperFast3432 fast-paths plain alphanumeric tokens in O(1)
// before delegating wrapped or comma/semicolon-terminated lines to
// stripMultilineLineWrapper3386.
func stripMultilineLineWrapperFast3432(trimmed string) string {
	n := len(trimmed)
	if n == 0 {
		return trimmed
	}
	c0 := trimmed[0]
	cl := trimmed[n-1]
	if isAlphaNum(c0) && cl != ',' && cl != ';' {
		return trimmed
	}
	return stripMultilineLineWrapper3386(trimmed)
}
