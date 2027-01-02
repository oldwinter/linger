package privacy

import "strings"

const (
	maxPlusSeps3445          = 24
	maxPrefixAdvance3445     = 4
	maxHTTPHeaderParts3445   = 8
	maxHTTPHeaderNameLen3445 = 64
)

// isBenignAllUpperPathSeg3445 structurally validates an all-uppercase path
// segment or filename sub-part, requiring character diversity, no >=3-char
// identical run (rejecting "AAAA..." and "AAAB"), and a vowel with >=3
// distinct letters for segments longer than 4 chars.
func isBenignAllUpperPathSeg3445(seg string) bool {
	if !isAllUpperASCIIWord(seg) {
		return false
	}
	var mask uint32
	distinct := 0
	hasVowel := false
	curRun := 1
	maxRun := 1
	for i := 0; i < len(seg); i++ {
		c := seg[i]
		bit := uint32(1) << (c - 'A')
		if mask&bit == 0 {
			mask |= bit
			distinct++
		}
		if isASCIIVowelOrY3290(c) {
			hasVowel = true
		}
		if i > 0 {
			if c == seg[i-1] {
				curRun++
				if curRun > maxRun {
					maxRun = curRun
				}
			} else {
				curRun = 1
			}
		}
	}
	if distinct < 2 || maxRun >= 3 {
		return false
	}
	return len(seg) <= 4 || (hasVowel && distinct >= 3)
}

// isAllUpperMultiSegExplicitBinary3445 checks whether a >=16-char all-uppercase
// multi-segment token delimited by '-', '_', or '/' decodes as RFC 4648 Base64
// into explicit NUL/control-heavy binary or a binary file magic header.
func isAllUpperMultiSegExplicitBinary3445(seg string) bool {
	if len(seg) < 16 {
		return false
	}
	hasSep := false
	hasLowBase64 := false
	for i := 0; i < len(seg); i++ {
		c := seg[i]
		if c >= 'A' && c <= 'Z' {
			if c <= 'G' {
				hasLowBase64 = true
			}
			continue
		}
		if c == '-' || c == '_' || c == '/' {
			hasSep = true
			continue
		}
		return false
	}
	if !hasSep || (!hasLowBase64 && len(seg) < 86) || !isSyntacticallyDecodableBase643378(seg) {
		return false
	}
	dec, ok := decodeBoundedBase64(seg)
	if !ok {
		return false
	}
	if isAllUpperEqualShortSegBinary3464(seg, dec) {
		return true
	}
	if isUpperSnakeCaseIdentifier(seg) {
		return hasUpperSnakeExplicitBinary3338(dec)
	}
	return hasExplicitControlHeavyBinary3265(dec) || hasBinaryFileMagic(dec)
}

// isBenignPlusGluedToken3445 reports whether a '+'-containing token consists
// solely of benign unpadded prose words, code identifiers, or numeric operands
// (such as "a+b" or "orderID+userID+itemID") rather than a glued Base64
// payload (such as "a+MTIzLTQ1LTY3ODk=" or "a+iVBORw0KGgoAAAANSUhEUg==").
func isBenignPlusGluedToken3445(tok string) bool {
	return isBenignPlusGluedTokenFast3464(tok)
}

// isHyphenatedTitleCaseHeaderName3445 structurally recognizes standard
// hyphenated TitleCase HTTP header names (e.g. Content-Security-Policy,
// Access-Control-Allow-Origin, Access-Control-Allow-Methods,
// X-Content-Type-Options, X-XSS-Protection, Content-MD5) without any hardcoded
// header list while rejecting repetitive or all-upper binary disguises.
func isHyphenatedTitleCaseHeaderName3445(tok string) bool {
	n := len(tok)
	if n < 5 || n > maxHTTPHeaderNameLen3445 || strings.IndexByte(tok, '-') < 0 ||
		strings.ContainsAny(tok, "+/=_") || hasEdgeOrConsecutiveSlugSep(tok) {
		return false
	}
	var seenParts [maxHTTPHeaderParts3445]string
	parts := 0
	titleWords := 0
	longestTitle := 0
	singleUpper := 0
	upperAcronyms := 0
	repeatedAcronymPrefix := false
	dupParts := 0
	partStart := 0

	for i := 0; i <= n; i++ {
		if i < n && tok[i] != '-' {
			continue
		}
		part := tok[partStart:i]
		if part == "" || parts >= maxHTTPHeaderParts3445 {
			return false
		}
		for k := 0; k < parts; k++ {
			if seenParts[k] == part {
				dupParts++
				break
			}
		}
		seenParts[parts] = part
		parts++

		pLen := len(part)
		c0 := part[0]
		if c0 < 'A' || c0 > 'Z' {
			return false
		}
		if pLen == 1 {
			if parts != 1 || singleUpper > 0 {
				return false
			}
			singleUpper++
		} else if part[1] >= 'a' && part[1] <= 'z' {
			if pLen > 20 {
				return false
			}
			hasVowel := isASCIIVowelOrY3290(c0)
			for j := 1; j < pLen; j++ {
				ch := part[j]
				if ch < 'a' || ch > 'z' {
					return false
				}
				if isASCIIVowelOrY3290(ch) {
					hasVowel = true
				}
			}
			if pLen >= 4 && !hasVowel {
				return false
			}
			titleWords++
			if pLen > longestTitle {
				longestTitle = pLen
			}
		} else if pLen <= 5 && (isBenignAllUpperPathSeg3445(part) || isBenignAcronymVersionTag3338(part) || isShortUpperDigitBase64Chunk3595(part)) {
			upperAcronyms++
		} else if parts == 1 && pLen == 3 && isAllUpperASCIIWord(part) && part[0] > 'G' {
			upperAcronyms++
			repeatedAcronymPrefix = true
		} else {
			return false
		}
		partStart = i + 1
	}

	if parts < 2 || titleWords == 0 {
		return false
	}
	if parts >= 3 && dupParts > 0 {
		return false
	}
	if repeatedAcronymPrefix {
		return longestTitle >= 4
	}
	if titleWords >= 2 {
		return true
	}
	return (parts == 2 && longestTitle >= 3) || (upperAcronyms >= 1 && longestTitle >= 4)
}

// isBenignHTTPHeaderDelimRun3445 structurally recognizes a delimited run led
// by a hyphenated TitleCase HTTP header name followed by benign directive,
// method, MIME, or URL values so standard HTTP security and CORS headers stay
// on precheckBenign while Base64/secret/binary header values still fail closed.
func isBenignHTTPHeaderDelimRun3445(sub []string) bool {
	if len(sub) < 2 || !isHyphenatedTitleCaseHeaderName3445(sub[0]) {
		return false
	}
	if isBenignURLDelimRun3432(sub[1:]) {
		return true
	}
	for _, tok := range sub[1:] {
		if tok == "" || strings.ContainsAny(tok, "+=") {
			return false
		}
		if tok == "/" {
			continue
		}
		if isAllUpperASCIIWord(tok) {
			if !isBenignAllUpperPathSeg3445(tok) {
				return false
			}
			continue
		}
		if isSpaceSplitBenignWordOrIdent3366(tok) ||
			isBenignStructuredAlphaWord3386(tok) ||
			isSimpleStructuredIdentToken3378(tok) ||
			isBenignTwoWordTechPascal3464(tok) ||
			isHyphenatedTitleCaseHeaderName3445(tok) ||
			isBenignURLPart3432(tok) ||
			(strings.IndexByte(tok, '/') >= 0 && looksLikeBenignSlashToken(tok)) {
			continue
		}
		return false
	}
	return true
}

// isBenignKeywordLedPlusCodeRun3445 structurally matches benign keyword-led
// '+' concatenation expressions (e.g. "return requestID + sessionID + meta",
// "echo orderID + userID + itemID + apiURL") with 1..3 leading benign words or
// identifiers preceding a benign '+' chain.
func isBenignKeywordLedPlusCodeRun3445(run []string) bool {
	if len(run) < 4 || strings.HasSuffix(run[len(run)-1], "=") {
		return false
	}
	limit := min(3, len(run)-3)
	for k := 1; k <= limit; k++ {
		tok := run[k-1]
		if strings.ContainsAny(tok, "+/=") {
			return false
		}
		if !isSpaceSplitBenignWordOrIdent3366(tok) &&
			!isBenignStructuredAlphaWord3386(tok) &&
			!isSimpleStructuredIdentToken3378(tok) {
			return false
		}
		if isBenignPlusCodeRun3366(run[k:]) {
			return true
		}
	}
	return false
}

// isBenignSpaceSplitTrailingEqRunShape3445 performs the structural shape check
// of isBenignSpaceSplitTrailingEqRun3432 before decoding so >=65 lines of
// benign assignments and '==' comparisons use precheckBenign without burning
// runsChecked while still decoding for secrets and severe binary payloads.
func isBenignSpaceSplitTrailingEqRunShape3445(run []string, nextByte byte) bool {
	if len(run) < 2 {
		return false
	}
	last := run[len(run)-1]
	if len(last) < 2 || !strings.HasSuffix(last, "=") {
		return false
	}
	core := strings.TrimRight(last, "=")
	eqCount := len(last) - len(core)
	if core == "" || eqCount < 1 || eqCount > 2 {
		return false
	}
	hasRHS := isAssignmentRHSStartByte3386(nextByte)
	if eqCount == 2 && !hasRHS {
		return false
	}
	if len(core) == 1 {
		if !hasRHS {
			return false
		}
		c := core[0]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
			return false
		}
	} else if !isBenignTrailingEqLHS3432(core, hasRHS) {
		return false
	}
	for _, tok := range run[:len(run)-1] {
		if strings.ContainsAny(tok, "+/=") {
			return false
		}
		if !isSpaceSplitBenignWordOrIdent3366(tok) &&
			!isBenignStructuredAlphaWord3386(tok) &&
			!isSimpleStructuredIdentToken3378(tok) {
			return false
		}
	}
	return true
}

func skipURLPrefixTokens3445(full []string) (afterBenign, afterHost int) {
	n := len(full)
	if n < 3 {
		return 0, 0
	}
	i := 0
	if !strings.HasPrefix(full[0], "//") {
		if isLowercaseDNSScheme3432(full[0]) && strings.HasPrefix(full[1], "//") {
			i = 1
		} else if n >= 4 && !strings.ContainsAny(full[0], "+/=") &&
			(isBenignAssignmentLHS3386(full[0]) || isHyphenatedTitleCaseHeaderName3445(full[0])) {
			if strings.HasPrefix(full[1], "//") {
				i = 1
			} else if isLowercaseDNSScheme3432(full[1]) && strings.HasPrefix(full[2], "//") {
				i = 2
			} else {
				return 0, 0
			}
		} else {
			return 0, 0
		}
	}
	hostTok := full[i][2:]
	if hostTok == "" || strings.ContainsAny(hostTok, "+=") {
		return 0, 0
	}
	if slash := strings.IndexByte(hostTok, '/'); slash >= 0 {
		if !isLowercaseDNSLabel3432(hostTok[:slash]) {
			return 0, 0
		}
	} else if !isLowercaseDNSLabel3432(hostTok) {
		return 0, 0
	}
	afterHost = i + 1
	j := afterHost
	for j < n-2 && isBenignURLPart3432(full[j]) {
		j++
	}
	return j, afterHost
}

func skipISO8601PrefixTokens3445(full []string) int {
	n := len(full)
	if n < 4 {
		return 0
	}
	i := 0
	if !isISO8601DateHourPrefix3432(full[0]) {
		if n >= 5 && !strings.ContainsAny(full[0], "+/=") &&
			isBenignAssignmentLHS3386(full[0]) && isISO8601DateHourPrefix3432(full[1]) {
			i = 1
		} else {
			return 0
		}
	}
	minTok := full[i+1]
	if len(minTok) != 2 || minTok[0] < '0' || minTok[0] > '5' || minTok[1] < '0' || minTok[1] > '9' {
		return 0
	}
	j := i + 2
	maxEnd := min(n-2, j+3)
	for j < maxEnd && isISO8601SecOrFracToken3432(full[j]) {
		j++
	}
	return j
}

func hasPrefixPoisonToken3445(tok string) bool {
	return strings.ContainsAny(tok, "+/-_=") ||
		isHyphenatedTitleCaseHeaderName3445(tok) ||
		isISO8601DateHourPrefix3432(tok)
}

// findPrefixAdvanceSpans3445 computes bounded stack-allocated tail spans for
// split Base64 runs poisoned by leading URLs, ISO-8601 timestamps, HTTP header
// names, or non-alphanumeric tokens (such as "a+b" or "Hi+") while skipping
// already-benign URL, ISO-8601, '+'-concat, assignment, and header runs.
func findPrefixAdvanceSpans3445(
	full []string,
	fullLen int,
	trimStart, trimStartExt, trimEnd int,
	nextByte byte,
) (spans [20]sliceSpan3386, count int) {
	return findPrefixAdvanceSpans3464(full, fullLen, trimStart, trimStartExt, trimEnd, nextByte)
}

// skipBenignSlashOrHTMLDelim3595 accelerates scanUnifiedDelimitedRuns3432 when
// spanLen==0 and no stream is active by fast-skipping two proven zero-flush
// shapes in a single leaf pass:
//  1. Pure lowercase Unix path lines ("/var/lib/.../item_0000.json\n").
//  2. Simple HTML single-token tags ("<b>word0000</b>" or "<span class=x0000>word0000").
func skipBenignSlashOrHTMLDelim3595(raw string, i int) (nextI int, isNewLine bool) {
	n := len(raw)
	c := raw[i]
	if c == '/' {
		pos := i
		for pos+3 < n && raw[pos] == '/' && raw[pos+1] >= 'a' && raw[pos+1] <= 'z' {
			lim := min(n, pos+256)
			j := pos + 1
			segStart := j
			segCount := 0
			dotPos := -1
			ok := true
			for j < lim {
				ch := raw[j]
				if ch == '\n' || ch == '\r' {
					break
				}
				if dotPos < 0 {
					if ch == '/' {
						if j-segStart >= 20 {
							ok = false
							break
						}
						segCount++
						segStart = j + 1
					} else if ch == '.' {
						if j-segStart >= 20 {
							ok = false
							break
						}
						segCount++
						dotPos = j
					} else if !((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-') {
						ok = false
						break
					}
				} else if !((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) || j-dotPos > 8 {
					ok = false
					break
				}
				j++
			}
			if !ok || j >= n || (raw[j] != '\n' && raw[j] != '\r') {
				break
			}
			if dotPos < 0 {
				if j-segStart >= 20 {
					break
				}
				segCount++
			} else if j == dotPos+1 {
				break
			}
			if segCount < 2 {
				break
			}
			if raw[j] == '\r' {
				if j+1 < n && raw[j+1] == '\n' {
					pos = j + 2
					isNewLine = true
				} else {
					pos = j + 1
				}
			} else {
				pos = j + 1
				isNewLine = true
			}
		}
		return pos, isNewLine
	}
	// c == '<': batch-skip consecutive "<tag>alnum</tag> " or "<tag attr=val>alnum ".
	pos := i
	for pos+6 < n {
		p := pos
		for p < n && raw[p] == ' ' {
			p++
		}
		if p+6 >= n || raw[p] != '<' || raw[p+1] < 'a' || raw[p+1] > 'z' {
			break
		}
		j := p + 2
		for j < n && j-(p+1) <= 6 && raw[j] >= 'a' && raw[j] <= 'z' {
			j++
		}
		tagLen := j - (p + 1)
		if j >= n || tagLen > 6 {
			break
		}
		if raw[j] == '>' {
			tagName := raw[p+1 : j]
			tStart := j + 1
			tEnd := tStart
			for tEnd < n && tEnd-tStart <= 16 {
				ch := raw[tEnd]
				if !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) {
					break
				}
				tEnd++
			}
			closeEnd := tEnd + 2 + tagLen + 1
			if tEnd > tStart && tEnd-tStart <= 16 && closeEnd <= n &&
				raw[tEnd] == '<' && raw[tEnd+1] == '/' &&
				raw[tEnd+2:tEnd+2+tagLen] == tagName && raw[closeEnd-1] == '>' {
				pos = closeEnd
				continue
			}
			break
		}
		if raw[j] == ' ' {
			aStart := j + 1
			aEnd := aStart
			for aEnd < n && aEnd-aStart <= 6 && raw[aEnd] >= 'a' && raw[aEnd] <= 'z' {
				aEnd++
			}
			if aEnd == aStart || tagLen+(aEnd-aStart) >= 12 || aEnd+2 >= n || raw[aEnd] != '=' {
				break
			}
			vStart := aEnd + 1
			vEnd := vStart
			for vEnd < n && vEnd-vStart <= 16 {
				ch := raw[vEnd]
				if !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) {
					break
				}
				vEnd++
			}
			if vEnd == vStart || vEnd >= n || raw[vEnd] != '>' {
				break
			}
			wStart := vEnd + 1
			wEnd := wStart
			for wEnd < n && wEnd-wStart <= 16 {
				ch := raw[wEnd]
				if !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) {
					break
				}
				wEnd++
			}
			if wEnd > wStart && wEnd < n && raw[wEnd] == ' ' && wEnd+1 < n && raw[wEnd+1] == '<' {
				pos = wEnd + 1
				continue
			}
		}
		break
	}
	return pos, false
}

// skipBenignLowerSlashLineMixed3595 proves in one tight batch loop that
// consecutive '/'-led lowercase Unix path lines produce zero suspicious tokens
// (nonBenign=0, classSwitch=0, singleChar=0, shortTok=0, hasPad=false), fail
// valid-UTF8/magic decode at both tok[0] and the first non-prose-word token
// (the only probe starts flushMixedAlnumWindow3502 evaluates for allLowerNoEq
// benign runs), and terminate cleanly at '\n'.
func skipBenignLowerSlashLineMixed3595(raw string, i int) int {
	n := len(raw)
	pos := i
	for pos+3 < n && raw[pos] == '/' && raw[pos+1] >= 'g' && raw[pos+1] <= 'v' {
		lim := min(n, pos+256)
		j := pos + 1
		tokCount := 0
		tokKind := 0 // 0=sep, 1=lower, 2=digit, 3=lower+digit
		tokLen := 0
		digLen := 0
		firstNonWord := -1
		lineEnd := -1
		for j < lim {
			ch := raw[j]
			if ch >= 'a' && ch <= 'z' {
				if tokKind == 1 {
					tokLen++
					if tokLen > 16 {
						break
					}
				} else if tokKind == 0 {
					tokKind, tokLen = 1, 1
				} else {
					break
				}
				j++
				continue
			}
			if ch >= '0' && ch <= '9' {
				switch tokKind {
				case 2:
					tokLen++
					if tokLen > 16 {
						j = lim
					}
				case 0:
					if firstNonWord < 0 {
						firstNonWord = j
					}
					tokKind, tokLen = 2, 1
				case 1:
					if tokLen < 3 {
						j = lim
						break
					}
					if firstNonWord < 0 {
						firstNonWord = j - tokLen
					}
					tokKind, digLen = 3, 1
				default:
					digLen++
					if digLen > 4 {
						j = lim
					}
				}
				j++
				continue
			}
			if ch == '/' || ch == '_' || ch == '-' || ch == '.' {
				if tokKind != 0 {
					if (tokKind == 1 && tokLen < 3) || (tokKind == 2 && tokLen < 2) {
						break
					}
					tokCount++
					tokKind = 0
				}
				j++
				continue
			}
			if ch == '\n' {
				if tokKind != 0 {
					if (tokKind == 1 && tokLen < 3) || (tokKind == 2 && tokLen < 2) {
						break
					}
					tokCount++
				}
				if tokCount >= 2 && tokCount <= 64 {
					if j+1 >= n {
						lineEnd = j + 1
					} else {
						nx := raw[j+1]
						if nx == '/' || nx == '\n' || (nx >= 'a' && nx <= 'z') || (nx >= 'A' && nx <= 'Z') || (nx >= '0' && nx <= '9') {
							lineEnd = j + 1
						}
					}
				}
				break
			}
			break
		}
		if lineEnd < 0 {
			break
		}
		if firstNonWord >= 0 {
			c0 := raw[firstNonWord]
			if !(c0 >= 'g' && c0 <= 'v') {
				c1 := raw[firstNonWord+1]
				fastRej := c0 >= '0' && c0 <= '9' && c1 >= '0' && c1 <= '9' && !(c1 >= '4' && c1 <= '7')
				if !fastRej {
					var qPack uint32
					got, quanta, needCont := 0, 0, 0
					mayDecode := true
					for k := firstNonWord; k < lineEnd-1 && quanta < 8; k++ {
						ch := raw[k]
						if ch == '/' || ch == '_' || ch == '-' || ch == '.' {
							continue
						}
						v := b64ValConst3502[ch]
						if v >= 64 {
							mayDecode = false
							break
						}
						qPack = (qPack << 6) | uint32(v)
						got++
						if got != 4 {
							continue
						}
						got = 0
						b0, b1, b2 := byte(qPack>>16), byte(qPack>>8), byte(qPack)
						qPack = 0
						if quanta == 0 && ((b0 == 0x89 && b1 == 'P') || (b0 == 0xff && b1 == 0xd8) ||
							(b0 == 0xfe && b1 == 0xed) || (b0 == 0xfd && b1 == '7') ||
							(b0 == 0xca && b1 == 0xfe) || ((b0 == 0xce || b0 == 0xcf) && b1 == 0xfa) ||
							(b0 == 0x7f && b1 == 'E')) {
							break
						}
						for bi := 0; bi < 3; bi++ {
							var b byte
							if bi == 0 {
								b = b0
							} else if bi == 1 {
								b = b1
							} else {
								b = b2
							}
							if needCont > 0 {
								if b < 0x80 || b > 0xbf {
									mayDecode = false
									break
								}
								needCont--
							} else if b >= 0x80 {
								if b < 0xc2 || b > 0xf4 {
									mayDecode = false
									break
								}
								if b <= 0xdf {
									needCont = 1
								} else if b <= 0xef {
									needCont = 2
								} else {
									needCont = 3
								}
							}
						}
						if !mayDecode {
							break
						}
						quanta++
					}
					if mayDecode {
						break
					}
				}
			}
		}
		pos = lineEnd
	}
	return pos
}

// checkEarlyAbortDelimRun3595 checks bounded 128-token and 1024-token prefixes
// of long non-benign delimited runs for Strict fast-abort eligibility.
func checkEarlyAbortDelimRun3595(
	raw string,
	extraSpans []uint64,
	sameBytes int,
	sameAllSimple bool,
	trusted opaqueTokenChecker,
	outScratch []string,
) ([]string, bool) {
	if len(extraSpans) == 128 && sameBytes >= 512 && len(raw) > 32768 {
		outScratch = outScratch[:0]
		for _, sp := range extraSpans {
			outScratch = append(outScratch, raw[int(sp>>32):int(uint32(sp))])
		}
		if shouldEarlyAbortNonBenignBinary3502(outScratch, sameBytes, false) &&
			recordStrictFastAbort3464(trusted, strictBinaryBase64RecordKind, "opaque_binary_base64", len(raw)) {
			return outScratch, true
		}
	} else if len(extraSpans) == 1024 && sameBytes >= 4096 && len(raw) > 65536 && !sameAllSimple {
		outScratch = outScratch[:0]
		for _, sp := range extraSpans[:256] {
			outScratch = append(outScratch, raw[int(sp>>32):int(uint32(sp))])
		}
		if shouldEarlyAbortLongNonBenignRun3595(outScratch) &&
			recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw)) {
			return outScratch, true
		}
	}
	return outScratch, false
}
