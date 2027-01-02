package privacy

import (
	"math/bits"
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

// scanClosedDelimDataURILarge3502 scans large (>4 KiB) wrapper-enclosed data:
// URIs directly over immutable string bytes without copying into a stack buffer
// (avoiding per-4KiB TSAN range copies under Go -race) while preserving exact
// bracket-depth, quoted-header, and single-quote semantics.
func scanClosedDelimDataURILarge3502(
	s string,
	start, n int,
	prev, closeDelim byte,
) (end, commaIdx int, seenComma bool, strictWrap byte) {
	commaIdx = -1
	nestedDepth := 0
	inQuote := false
	escaped := false
	trackBracket := prev == '(' || prev == '[' || prev == '{' || prev == '<'
	j := start
	for j < n && !seenComma {
		c := s[j]
		if c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v' {
			return j, commaIdx, seenComma, strictWrap
		}
		if inQuote {
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				inQuote = false
			}
			j++
			continue
		}
		if c == '"' && closeDelim != '"' {
			inQuote = true
			j++
			continue
		}
		if c == ',' {
			commaIdx = j
			seenComma = true
			j++
			break
		}
		if trackBracket {
			if c == prev {
				nestedDepth++
				j++
				continue
			}
			if c == closeDelim && nestedDepth > 0 {
				nestedDepth--
				j++
				continue
			}
		}
		if c == closeDelim {
			if closeDelim == '\'' && !canCloseSingleQuotedCandidate(s, j, false) {
				j++
				continue
			}
			if prev == '[' || prev == '{' || prev == '`' || prev == '|' || prev == '^' {
				strictWrap = prev
			}
			return j, commaIdx, seenComma, strictWrap
		}
		j++
	}
	if trackBracket {
		for j < n {
			c := s[j]
			if c > ' ' && c != closeDelim && c != prev {
				j++
				continue
			}
			if c == prev {
				nestedDepth++
				j++
				continue
			}
			if c == closeDelim {
				if nestedDepth > 0 {
					nestedDepth--
					j++
					continue
				}
				if prev == '[' || prev == '{' {
					strictWrap = prev
				}
				return j, commaIdx, seenComma, strictWrap
			}
			if c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v' {
				return j, commaIdx, seenComma, strictWrap
			}
			j++
		}
		return n, commaIdx, seenComma, strictWrap
	}
	for j < n {
		c := s[j]
		if c > ' ' && c != closeDelim {
			j++
			continue
		}
		if c == closeDelim {
			if closeDelim == '\'' && !canCloseSingleQuotedCandidate(s, j, true) {
				j++
				continue
			}
			if prev == '`' || prev == '|' || prev == '^' {
				strictWrap = prev
			}
			return j, commaIdx, seenComma, strictWrap
		}
		if c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v' {
			return j, commaIdx, seenComma, strictWrap
		}
		j++
	}
	return n, commaIdx, seenComma, strictWrap
}

// inspectSimpleLowerWordDigitB643502 decodes a pure lowercase+digit Base64 run
// (<= 4096 bytes, e.g. table64_64k cells v0..v996) on stack-local arrays using
// compile-time b64ValConst3502, avoiding heap copies and TSAN instrumentation.
// Returns handled=true when the run was non-auditable/non-magic and handled
// completely on the stack (caller returns without touching runsChecked).
func inspectSimpleLowerWordDigitB643502(
	parts []string,
	totalLen int,
	depth int,
	slots *[]textSlot,
) bool {
	if totalLen < 12 || totalLen > 4096 || totalLen%4 == 1 {
		return false
	}
	var srcStack [4096]byte
	dst := srcStack[:0]
	for _, p := range parts {
		dst = append(dst, p...)
	}
	n := len(dst)
	if n < 12 || n%4 == 1 {
		return false
	}
	var decStack [3076]byte
	var printStack [3076]byte
	written := 0
	zeroCnt := 0
	printCnt := 0
	hasAt := false
	dotCnt := 0
	printRun := 0
	hasPrintRun := false
	di := 0
	for ; di+4 <= n; di += 4 {
		v0 := b64ValConst3502[dst[di]]
		v1 := b64ValConst3502[dst[di+1]]
		v2 := b64ValConst3502[dst[di+2]]
		v3 := b64ValConst3502[dst[di+3]]
		if (v0 | v1 | v2 | v3) >= 64 {
			return true
		}
		b0 := (v0 << 2) | (v1 >> 4)
		b1 := ((v1 & 0x0f) << 4) | (v2 >> 2)
		b2 := ((v2 & 0x03) << 6) | v3
		decStack[written] = b0
		decStack[written+1] = b1
		decStack[written+2] = b2
		written += 3
		for k := 0; k < 3; k++ {
			b := b2
			if k == 0 {
				b = b0
			} else if k == 1 {
				b = b1
			}
			if b == 0 {
				zeroCnt++
				printRun = 0
			} else if (b >= 0x20 && b <= 0x7e) || b == '\t' || b == '\n' || b == '\r' {
				printStack[printCnt] = b
				printCnt++
				if b == '@' {
					hasAt = true
				} else if b == '.' {
					dotCnt++
				}
				printRun++
				if printRun >= 6 {
					hasPrintRun = true
				}
			} else {
				printRun = 0
			}
		}
	}
	if rem := n - di; rem >= 2 {
		v0, v1 := b64ValConst3502[dst[di]], b64ValConst3502[dst[di+1]]
		if (v0 | v1) >= 64 {
			return true
		}
		b0 := (v0 << 2) | (v1 >> 4)
		decStack[written] = b0
		written++
		if b0 == 0 {
			zeroCnt++
			printRun = 0
		} else if (b0 >= 0x20 && b0 <= 0x7e) || b0 == '\t' || b0 == '\n' || b0 == '\r' {
			printStack[printCnt] = b0
			printCnt++
			if b0 == '@' {
				hasAt = true
			} else if b0 == '.' {
				dotCnt++
			}
			printRun++
			if printRun >= 6 {
				hasPrintRun = true
			}
		} else {
			printRun = 0
		}
		if rem == 3 {
			v2 := b64ValConst3502[dst[di+2]]
			if v2 >= 64 {
				return true
			}
			b1 := ((v1 & 0x0f) << 4) | (v2 >> 2)
			decStack[written] = b1
			written++
			if b1 == 0 {
				zeroCnt++
			} else if (b1 >= 0x20 && b1 <= 0x7e) || b1 == '\t' || b1 == '\n' || b1 == '\r' {
				printStack[printCnt] = b1
				printCnt++
				if b1 == '@' {
					hasAt = true
				} else if b1 == '.' {
					dotCnt++
				}
				printRun++
				if printRun >= 6 {
					hasPrintRun = true
				}
			}
		}
	}
	if written == 0 {
		return true
	}
	dec := decStack[:written]
	// Fall back to the full path if decoded bytes could be valid auditable
	// UTF-8 or start with a known binary file magic lead byte.
	if zeroCnt == 0 && utf8.Valid(dec) {
		return false
	}
	switch dec[0] {
	case '%', 0x89, 0xff, 'G', 'P', 0x1f, 0x7f, 'M', 0xfe, 0xce, 0xcf, 0xca, 'S', 0xfd, 0x28, '7', 'R', 'B':
		return false
	}
	if hasPrintRun {
		decCopy := append([]byte(nil), dec...)
		inspectDecodedBase64Bytes(string(dst), decCopy, depth, nil, slots)
		return true
	}
	if written >= 6 && written <= maxPrintableRunTotalBytes && printCnt < written &&
		(printCnt >= 11 || (printCnt >= 6 && hasAt) || (printCnt >= 8 && (printCnt*4 >= written*3 || dotCnt >= 3))) {
		stripped := string(printStack[:printCnt])
		if authTokenHasDirectLowRatioSecretOrPII3378(stripped) {
			appendReadOnlyTextSlot(stripped, true, slots)
		}
	}
	return true
}

func maybeFlushMixedWindow3502(
	raw string,
	spanBuf *[maxMixedDelimRunSpans3502]uint64,
	s0, s1, s2, s3 uint64,
	halfBase, count, totalBytes int,
	nonBenignLo, nonBenignHi uint64,
	highSuspicion bool,
	upperLo, upperHi uint64,
	nonSpaceSepLo, nonSpaceSepHi uint64,
	multiMixedLo, multiMixedHi uint64,
	sepMaskLo, sepMaskHi uint32,
	hasEq bool,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
	state **mixedDelimRunState3502,
) (hit bool, stopped bool) {
	if count < 2 || totalBytes < 12 {
		return false, false
	}
	sepMask := sepMaskLo | sepMaskHi
	if (multiMixedLo|multiMixedHi) == 0 && (sepMask&(sepMask-1)) == 0 {
		return false, false
	}
	hasNonBenign := (nonBenignLo | nonBenignHi) != 0
	if !hasNonBenign && !highSuspicion && !hasEq && *state != nil && (*state).benignProbes >= maxMixedDelimBenignProbes3502 {
		return false, false
	}
	if halfBase == 0 && count <= 4 {
		spanBuf[0], spanBuf[1], spanBuf[2], spanBuf[3] = s0, s1, s2, s3
	}
	runStart := int(spanBuf[halfBase] >> 32)
	runEnd := int(uint32(spanBuf[(halfBase+count-1)&(maxMixedDelimRunSpans3502-1)]))
	hasUpper := (upperLo | upperHi) != 0
	if !hasUpper && !hasEq && !mixedLowerRunCanDecodeFast3502(raw, runStart, runEnd) {
		return false, false
	}
	if *state == nil {
		*state = &mixedDelimRunState3502{}
	}
	st := *state
	var spans []uint64
	if halfBase == 0 {
		spans = spanBuf[:count]
	} else {
		n0 := min(count, mixedDelimCarryoverSpans3502)
		copy(st.linSpans[:n0], spanBuf[halfBase:halfBase+n0])
		if count > mixedDelimCarryoverSpans3502 {
			copy(st.linSpans[mixedDelimCarryoverSpans3502:count], spanBuf[:count-mixedDelimCarryoverSpans3502])
		}
		spans = st.linSpans[:count]
	}
	firstNS := -1
	if nonSpaceSepLo != 0 {
		firstNS = bits.TrailingZeros64(nonSpaceSepLo)
	} else if nonSpaceSepHi != 0 {
		firstNS = 64 + bits.TrailingZeros64(nonSpaceSepHi)
	}
	hit = flushMixedAlnumWindow3502(
		raw, spans, nonBenignLo, nonBenignHi, highSuspicion, hasUpper, hasEq,
		(sepMask&mixedB64SepKindMask3502) != 0, (sepMask&mixedPunctSepKindMask3502) != 0,
		firstNS, depth, trusted, slots, st,
	)
	return hit, st.stopped
}

// shouldEarlyAbortNonBenignBinary3502 checks whether a 128-token prefix of a
// large (>32 KiB) unbroken space- or delimiter-separated Base64-like run is
// unambiguously opaque binary in Strict mode so the caller can fast-abort at
// ~1 KiB instead of buffering and decoding 64 KiB first.
//
// Soundness guards:
//   - Caller verifies strictFastAbortEligibleQueryKind before calling.
//   - Rejects runs with benign URL/HTTP/slash/plus/ISO prefixes or embedded `=`.
//   - Requires >= 75% of prefix tokens to fail all benign word/ident/structured/CSV
//     classifiers.
//   - Decodes an exact multiple-of-4 prefix (up to 1536 Base64 chars = 1152 bytes)
//     onto stack-local storage and checks UTF-8 audibility across written..written-3
//     plus UTF-16/UTF-32 heuristics so a valid multibyte rune straddling the cut
//     never triggers a false positive.
func shouldEarlyAbortNonBenignBinary3502(
	parts []string,
	totalBytes int,
	spaceSplit bool,
) bool {
	if len(parts) < 32 || totalBytes < 512 {
		return false
	}
	if isBenignPlusCodeRun3366(parts) || isBenignKeywordLedPlusCodeRun3445(parts) ||
		isBenignURLDelimRun3432(parts) || isISO8601TimestampRun3432(parts) ||
		isBenignHTTPHeaderDelimRun3445(parts) || isBenignRootSlashDirectiveRun3464(parts) ||
		isBenignStandaloneSlashRun3502(parts) {
		return false
	}
	nonBenign := 0
	wordOrIdentCount := 0
	allSingleCaseOrBenign := true
	hasPadOrStd := false
	for _, rt := range parts {
		if strings.IndexByte(rt, '=') >= 0 {
			return false
		}
		if !hasPadOrStd && hasBase64PadOrStdSym3502(rt) {
			hasPadOrStd = true
		}
		if isSpaceSplitBenignWordOrIdent3366(rt) {
			wordOrIdentCount++
			continue
		}
		if spaceSplit {
			if isBenignStructuredAlphaWord3386(rt) {
				wordOrIdentCount++
				continue
			}
		} else if isBenignStructuredAlphaWord3378(rt) {
			wordOrIdentCount++
			continue
		}
		if isSingleCaseWordDigitToken3378(rt) {
			continue
		}
		allSingleCaseOrBenign = false
		if isSimpleStructuredIdentToken3378(rt) || isBenignStructuredCSVToken3502(rt) {
			continue
		}
		nonBenign++
	}
	// For >=128-token unbroken runs in >32 KiB payloads, >=8 non-benign tokens
	// (e.g. pascal_semis_500k mixing PascalCase words with non-benign chunks)
	// already guarantee allWordOrSnake=false on the full run; also allow
	// 0-non-benign runs whose decoded prefix fails benign-word trust checks
	// (e.g. unexempted binary/narrow stacks) to early-abort at 128 tokens.
	if len(parts) < 128 {
		if nonBenign*4 < len(parts)*3 && (allSingleCaseOrBenign || wordOrIdentCount > 0) {
			return false
		}
	} else if nonBenign > 0 && nonBenign < 8 && (allSingleCaseOrBenign || wordOrIdentCount > 0) {
		return false
	}
	var srcStack [1536]byte
	dst := srcStack[:0]
	for _, rt := range parts {
		if len(dst)+len(rt) > len(srcStack) {
			rem := len(srcStack) - len(dst)
			if rem > 0 {
				dst = append(dst, rt[:rem]...)
			}
			break
		}
		dst = append(dst, rt...)
	}
	n := len(dst) &^ 3
	if n < 512 {
		return false
	}
	var decStack [1152]byte
	written := 0
	for di := 0; di < n; di += 4 {
		v0 := b64ValConst3502[dst[di]]
		v1 := b64ValConst3502[dst[di+1]]
		v2 := b64ValConst3502[dst[di+2]]
		v3 := b64ValConst3502[dst[di+3]]
		if (v0 | v1 | v2 | v3) >= 64 {
			return false
		}
		decStack[written] = (v0 << 2) | (v1 >> 4)
		decStack[written+1] = ((v1 & 0x0f) << 4) | (v2 >> 2)
		decStack[written+2] = ((v2 & 0x03) << 6) | v3
		written += 3
	}
	dec := decStack[:written]
	for trim := 0; trim <= 3; trim++ {
		if isValidAuditableTextBytes(dec[:written-trim]) {
			return false
		}
	}
	if _, ok := decodeUTF16TextIfLikely(dec[:written&^1]); ok {
		return false
	}
	if _, ok := decodeUTF32TextIfLikely(dec[:written&^3]); ok {
		return false
	}
	return shouldTrustSpaceSplitBinary3366(parts, 0, dec, hasPadOrStd, nonBenign == 0 && allSingleCaseOrBenign, false)
}
