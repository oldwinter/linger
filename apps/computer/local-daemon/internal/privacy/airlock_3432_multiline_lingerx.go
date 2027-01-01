package privacy

import (
	"strings"
	"unicode/utf8"
)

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
	return isFastBenignProse4Stack3445(sub)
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
		case c0 == ';':
			lo++
			for lo < hi && rawLine[lo] == ';' {
				lo++
			}
			for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
				lo++
			}
			hasPrefix = true
			activeKind = multilinePrefixComment3386
		case c0 == '%':
			j := lo + 1
			for j < hi && rawLine[j] == '%' {
				j++
			}
			if j < hi && (rawLine[j] == ' ' || rawLine[j] == '\t') {
				for j < hi && (rawLine[j] == ' ' || rawLine[j] == '\t') {
					j++
				}
				lo = j
				hasPrefix = true
				activeKind = multilinePrefixComment3386
			} else if j == hi && activeKind == multilinePrefixComment3386 {
				return "", true
			} else {
				return rawLine[lo:hi], hasPrefix
			}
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
		case c0 == '"' || c0 == '\'':
			if nextLo, ok := matchQuotedYAMLKeyPrefix3464(rawLine, lo, hi); ok {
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
	return matchYAMLKeyPrefix3464(s, lo, hi)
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

func isPlainShortAlnumLine3502(line string, allowBlankLines bool) bool {
	n := len(line)
	maxLen := 15
	if allowBlankLines {
		maxLen = 7
	}
	if n == 0 || n > maxLen {
		return false
	}
	for i := 0; i < n; i++ {
		if mixedChunkByteClass3502[line[i]] != mcAlnum3502 {
			return false
		}
	}
	return true
}

// isFastRepeatedYAMLKVLine3502 matches lines of the form "<unquoted_key> = <rhs>"
// or "<unquoted_key>: <rhs>" where <rhs> equals wantRHS and <unquoted_key> is a
// valid 1..128-byte YAML/INI key, accelerating long homogeneous config streams
// (such as multiline_kv_500k) without invoking stripMultilinePrefix3432.
func isFastRepeatedYAMLKVLine3502(line, wantRHS string, lastKeyPfx *string, lastKeyLen *int) bool {
	n := len(line)
	rn := len(wantRHS)
	if rn == 0 || n < rn+3 || line[n-rn:] != wantRHS {
		return false
	}
	sep := n - rn - 1
	for sep > 0 && (line[sep] == ' ' || line[sep] == '\t') {
		sep--
	}
	sc := line[sep]
	if sc != '=' && sc != ':' {
		return false
	}
	if sc == '=' && sep > 0 && line[sep-1] == '=' {
		return false
	}
	keyEnd := sep
	for keyEnd > 0 && (line[keyEnd-1] == ' ' || line[keyEnd-1] == '\t') {
		keyEnd--
	}
	if keyEnd == 0 || keyEnd > maxMultilineKeyLen3464 {
		return false
	}
	key := line[:keyEnd]
	if *lastKeyLen > 0 && matchesSafeSnakeDigitSuffix3502(key, *lastKeyPfx, *lastKeyLen) {
		return true
	}
	c0 := key[0]
	if !((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || (c0 >= '0' && c0 <= '9') || c0 == '_') {
		return false
	}
	for i := 0; i < keyEnd; i++ {
		c := key[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.') {
			return false
		}
	}
	// Reject numeric/alpha list prefixes like "1. foo = bar" or "a) foo = bar"
	// where stripMultilinePrefix3432 would strip a different prefix layer.
	if keyEnd >= 2 && (key[1] == '.' || (keyEnd >= 3 && key[2] == '.')) {
		return false
	}
	if pfx, tl, ok := splitSafeSnakeDigitSuffix3502(key); ok {
		*lastKeyPfx, *lastKeyLen = pfx, tl
	}
	return true
}
