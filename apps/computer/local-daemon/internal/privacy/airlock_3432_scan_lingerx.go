package privacy

import "strings"

const (
	wrapNone3432 uint8 = iota
	wrapParen3432
	wrapBracket3432
	wrapBrace3432
	wrapAngle3432
	wrapBacktick3432
	wrapDQuote3432
	wrapSQuote3432
	wrapStar3432
	wrapStar23432
	wrapTilde3432
	wrapTilde23432
	wrapEscDQuote3432
	wrapEscSQuote3432
	wrapCurlyDQuote3432
	wrapCurlySQuote3432
)

const (
	delimNone3432 uint8 = iota
	delimComma3432
	delimSemi3432
	delimPipe3432
	delimDot3432
	delimSQuote3432
	delimColon3432
	delimBackslash3432
	delimEq3432
	delimEqEq3432
	delimAmp3432
	delimBang3432
	delimAt3432
	delimHash3432
	delimDollar3432
	delimQuest3432
	delimCaret3432
)

// Compile-time bitmasks avoid mutable package-level tables so hot loops incur
// zero runtime.raceread instrumentation under Go -race.
const (
	delimTokLoMask3432 uint64 = (uint64(1) << '+') | (uint64(1) << '-') | (uint64(1) << '/') |
		((uint64(1)<<10 - 1) << '0')
	delimTokHiMask3432 uint64 = ((uint64(1)<<26 - 1) << ('A' - 64)) |
		(uint64(1) << ('_' - 64)) |
		((uint64(1)<<26 - 1) << ('a' - 64))
)

func isDelimTokByte3432(c byte) bool {
	if c < 64 {
		return (delimTokLoMask3432 & (uint64(1) << c)) != 0
	}
	if c < 128 {
		return (delimTokHiMask3432 & (uint64(1) << (c - 64))) != 0
	}
	return false
}

func simpleWrapClose3432(c byte) byte {
	switch c {
	case '(':
		return ')'
	case '[':
		return ']'
	case '{':
		return '}'
	case '<':
		return '>'
	case '`':
		return '`'
	case '"':
		return '"'
	case '\'':
		return '\''
	default:
		return 0
	}
}

func delimKindByte3432(c byte) uint8 {
	switch c {
	case ',':
		return delimComma3432
	case ';':
		return delimSemi3432
	case '|':
		return delimPipe3432
	case '.':
		return delimDot3432
	case '\'':
		return delimSQuote3432
	case ':':
		return delimColon3432
	case '\\':
		return delimBackslash3432
	case '=':
		return delimEq3432
	case '&':
		return delimAmp3432
	case '!':
		return delimBang3432
	case '@':
		return delimAt3432
	case '#':
		return delimHash3432
	case '$':
		return delimDollar3432
	case '?':
		return delimQuest3432
	case '^':
		return delimCaret3432
	default:
		return delimNone3432
	}
}

func matchWrapOpen3432(s string, pos int) (kind uint8, size int) {
	n := len(s)
	if pos >= n {
		return wrapNone3432, 0
	}
	switch s[pos] {
	case '(':
		return wrapParen3432, 1
	case '[':
		return wrapBracket3432, 1
	case '{':
		return wrapBrace3432, 1
	case '<':
		return wrapAngle3432, 1
	case '`':
		return wrapBacktick3432, 1
	case '"':
		return wrapDQuote3432, 1
	case '\'':
		return wrapSQuote3432, 1
	case '*':
		if pos+1 < n && s[pos+1] == '*' {
			return wrapStar23432, 2
		}
		return wrapStar3432, 1
	case '~':
		if pos+1 < n && s[pos+1] == '~' {
			return wrapTilde23432, 2
		}
		return wrapTilde3432, 1
	case '\\':
		if pos+1 < n {
			if s[pos+1] == '"' {
				return wrapEscDQuote3432, 2
			}
			if s[pos+1] == '\'' {
				return wrapEscSQuote3432, 2
			}
		}
	case 0xe2:
		if pos+2 < n && s[pos+1] == 0x80 {
			if s[pos+2] == 0x9c {
				return wrapCurlyDQuote3432, 3
			}
			if s[pos+2] == 0x98 {
				return wrapCurlySQuote3432, 3
			}
		}
	}
	return wrapNone3432, 0
}

func matchWrapClose3432(s string, pos int, kind uint8) (size int, ok bool) {
	n := len(s)
	if pos >= n {
		return 0, false
	}
	switch kind {
	case wrapParen3432:
		return 1, s[pos] == ')'
	case wrapBracket3432:
		return 1, s[pos] == ']'
	case wrapBrace3432:
		return 1, s[pos] == '}'
	case wrapAngle3432:
		return 1, s[pos] == '>'
	case wrapBacktick3432:
		return 1, s[pos] == '`'
	case wrapDQuote3432:
		return 1, s[pos] == '"'
	case wrapSQuote3432:
		return 1, s[pos] == '\''
	case wrapStar3432:
		return 1, s[pos] == '*' && (pos+1 >= n || s[pos+1] != '*')
	case wrapStar23432:
		return 2, pos+1 < n && s[pos] == '*' && s[pos+1] == '*'
	case wrapTilde3432:
		return 1, s[pos] == '~' && (pos+1 >= n || s[pos+1] != '~')
	case wrapTilde23432:
		return 2, pos+1 < n && s[pos] == '~' && s[pos+1] == '~'
	case wrapEscDQuote3432:
		return 2, pos+1 < n && s[pos] == '\\' && s[pos+1] == '"'
	case wrapEscSQuote3432:
		return 2, pos+1 < n && s[pos] == '\\' && s[pos+1] == '\''
	case wrapCurlyDQuote3432:
		return 3, pos+2 < n && s[pos] == 0xe2 && s[pos+1] == 0x80 && s[pos+2] == 0x9d
	case wrapCurlySQuote3432:
		return 3, pos+2 < n && s[pos] == 0xe2 && s[pos+1] == 0x80 && s[pos+2] == 0x99
	default:
		return 0, false
	}
}

// parseWrappedBase64Token3432 parses one single- or nested-wrapped Base64
// token starting at pos in strictly O(token_len) time with zero allocations,
// permitting horizontal whitespace inside wrappers ("( QUtJ )") and up to 4
// nested wrapper layers (`("QUtJ")`).
func parseWrappedBase64Token3432(s string, pos int) (tok string, nextPos int, hasSlash, hadAngle, ok bool) {
	n := len(s)
	var stackBuf [4]uint8
	stack := stackBuf[:0]
	i := pos
	for len(stack) < cap(stack) && i < n {
		kind, sz := matchWrapOpen3432(s, i)
		if kind == wrapNone3432 {
			break
		}
		if kind == wrapAngle3432 {
			hadAngle = true
		}
		stack = append(stack, kind)
		i += sz
		for i < n && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
	}
	if len(stack) == 0 || i >= n {
		return "", pos, false, false, false
	}
	tokStart := i
	eqCount := 0
	sawEq := false
	for i < n && isEmbeddedBase64Byte(s[i]) {
		c := s[i]
		if c == '=' {
			sawEq = true
			eqCount++
			if eqCount > 2 {
				return "", pos, false, false, false
			}
		} else {
			if sawEq {
				return "", pos, false, false, false
			}
			if c == '/' {
				hasSlash = true
			}
		}
		i++
	}
	tokEnd := i
	if tokEnd == tokStart || eqCount == tokEnd-tokStart {
		return "", pos, false, false, false
	}
	for d := len(stack) - 1; d >= 0; d-- {
		for i < n && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		closeSz, matched := matchWrapClose3432(s, i, stack[d])
		if !matched {
			return "", pos, false, false, false
		}
		i += closeSz
	}
	return s[tokStart:tokEnd], i, hasSlash, hadAngle, true
}

// scanUnifiedWrappedRuns3432 replaces the 15 separate quote and wrapper passes
// with a single linear byte pass covering homogeneous, spaced ("( QUtJ )"),
// mixed ("(QUtJ) [QTAw] {MDBU}"), and nested (`("QUtJ")`) wrappers. Large
// pure-lowercase 4-char wrapped runs stream on stack-backed state with zero
// heap growth while preserving full detection for binary thresholds and any
// trailing non-lowercase payloads.
func scanUnifiedWrappedRuns3432(raw string, stop *bool, flushWithTrim func([]string, int)) {
	if *stop {
		return
	}
	if !containsAnyASCIIByteSIMD3432(raw, "([<{`\"'*~") &&
		!strings.Contains(raw, `\"`) && !strings.Contains(raw, `\'`) &&
		!strings.Contains(raw, "\u201c") && !strings.Contains(raw, "\u2018") {
		return
	}
	var runBacking [64]string
	run := runBacking[:0]
	runBytes := 0
	var (
		streamActive bool
		streamCount  int
		streamInv    int
		streamNonP   int
		streamVowels int
		streamPrev   string
		streamPInv   int
		streamPNonP  int
		streamPVowel int
		streamWrap   string
		tailRing     [4]string
	)
	flushRun := func() {
		if streamActive {
			if !isLower4StatsBenign3432(streamCount, streamInv, streamNonP, streamVowels) {
				flushWithTrim(run, runBytes)
			}
			streamActive = false
			streamCount = 0
			streamInv = 0
			streamNonP = 0
			streamVowels = 0
			streamPrev = ""
			streamWrap = ""
			run = run[:0]
			runBytes = 0
			return
		}
		if len(run) >= 2 && runBytes >= 12 {
			flushWithTrim(run, runBytes)
		}
		run = run[:0]
		runBytes = 0
	}
	leaveStreamWithTail := func() {
		if !streamActive {
			return
		}
		streamActive = false
		streamCount = 0
		streamInv = 0
		streamNonP = 0
		streamVowels = 0
		streamPrev = ""
		streamWrap = ""
		run = run[:0]
		runBytes = 0
		for _, t := range tailRing {
			if t != "" {
				run = append(run, t)
				runBytes += len(t)
			}
		}
	}
	tryEnterLower4Stream := func(wrapSlice string) {
		if len(run) != 64 {
			return
		}
		var invSum, nonPSum, vSum int
		var pTok string
		var pInv, pNonP, pV int
		for idx, t := range run {
			if idx > 0 && t == pTok {
				invSum += pInv
				nonPSum += pNonP
				vSum += pV
				continue
			}
			iv, np, vw, midNP, ok := classifyLower4Tok3432(t)
			if !ok || !midNP {
				return
			}
			pTok, pInv, pNonP, pV = t, iv, np, vw
			invSum += iv
			nonPSum += np
			vSum += vw
		}
		streamActive = true
		streamCount = 64
		streamInv = invSum
		streamNonP = nonPSum
		streamVowels = vSum
		streamPrev = pTok
		streamPInv = pInv
		streamPNonP = pNonP
		streamPVowel = pV
		streamWrap = wrapSlice
		copy(tailRing[:], run[60:64])
	}

	n := len(raw)
	for i := 0; i < n && !*stop; {
		if streamActive && streamWrap != "" {
			wl := len(streamWrap)
			for i+wl <= n && raw[i:i+wl] == streamWrap {
				streamCount++
				streamInv += streamPInv
				streamNonP += streamPNonP
				streamVowels += streamPVowel
				i += wl
				for i < n && (raw[i] == ' ' || raw[i] == '\t') {
					i++
				}
			}
			if i >= n {
				break
			}
		}
		c := raw[i]
		if c == ' ' || c == '\t' || c == ',' || c == ';' || c == '|' {
			i++
			continue
		}
		if c == '\n' || c == '\r' {
			if len(run) > 0 || streamActive {
				flushRun()
			}
			i++
			continue
		}
		if closeCh := simpleWrapClose3432(c); closeCh != 0 && i+2 < n && isDelimTokByte3432(raw[i+1]) {
			j := i + 1
			hasSlash := false
			for j < n && isDelimTokByte3432(raw[j]) {
				if raw[j] == '/' {
					hasSlash = true
				}
				j++
			}
			eqCount := 0
			for j < n && raw[j] == '=' && eqCount < 2 {
				j++
				eqCount++
			}
			if j < n && raw[j] == closeCh {
				tok := raw[i+1 : j]
				c0 := tok[0]
				alnum0 := (c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || (c0 >= '0' && c0 <= '9')
				valid := true
				if !alnum0 && (isMultilineRuleSeparator3366(tok) || isCodeCommentOrOperatorToken3366(tok)) {
					valid = false
				}
				if valid && c == '<' && isAllLowerHTMLCloseTag3386(tok) {
					valid = false
				}
				if valid && hasSlash && (isMediaTypeShape(tok) || looksLikeBenignSlashToken(tok)) {
					valid = false
				}
				if valid {
					wrapSlice := raw[i : j+1]
					i = j + 1
					if streamActive {
						if tok == streamPrev && eqCount == 0 {
							streamCount++
							streamInv += streamPInv
							streamNonP += streamPNonP
							streamVowels += streamPVowel
							streamWrap = wrapSlice
							continue
						}
						if iv, np, vw, midNP, ok := classifyLower4Tok3432(tok); ok && midNP && eqCount == 0 {
							streamCount++
							streamInv += iv
							streamNonP += np
							streamVowels += vw
							streamPrev = tok
							streamPInv, streamPNonP, streamPVowel = iv, np, vw
							streamWrap = wrapSlice
							tailRing[0], tailRing[1], tailRing[2], tailRing[3] = tailRing[1], tailRing[2], tailRing[3], tok
							continue
						}
						leaveStreamWithTail()
					}
					run = append(run, tok)
					runBytes += len(tok)
					if eqCount > 0 {
						flushRun()
					} else if len(run) == 64 {
						tryEnterLower4Stream(wrapSlice)
					}
					continue
				}
				if len(run) > 0 || streamActive {
					flushRun()
				}
				i++
				continue
			}
		}
		kind, openSz := matchWrapOpen3432(raw, i)
		if kind != wrapNone3432 {
			tok, nextPos, hasSlash, hadAngle, ok := parseWrappedBase64Token3432(raw, i)
			if ok && (isAlphaNum(tok[0]) || (!isMultilineRuleSeparator3366(tok) && !isCodeCommentOrOperatorToken3366(tok))) &&
				!(hadAngle && isAllLowerHTMLCloseTag3386(tok)) &&
				!(hasSlash && (isMediaTypeShape(tok) || looksLikeBenignSlashToken(tok))) {
				i = nextPos
				if streamActive {
					leaveStreamWithTail()
				}
				run = append(run, tok)
				runBytes += len(tok)
				if tok[len(tok)-1] == '=' {
					flushRun()
				}
				continue
			}
			if len(run) > 0 || streamActive {
				flushRun()
			}
			i += openSz
			continue
		}
		if len(run) > 0 || streamActive {
			flushRun()
		}
		i++
	}
	if (len(run) > 0 || streamActive) && !*stop {
		flushRun()
	}
}

func matchUnifiedDelim3432(raw string, pos int) (kind uint8, nextPos int, ok bool) {
	n := len(raw)
	if pos >= n {
		return delimNone3432, pos, false
	}
	look := pos
	for look < n && (raw[look] == ' ' || raw[look] == '\t') {
		look++
	}
	if look >= n {
		return delimNone3432, look, false
	}
	d := raw[look]
	k := delimKindByte3432(d)
	if k == delimNone3432 {
		return delimNone3432, look, false
	}
	hadLeadWS := look > pos
	switch k {
	case delimDot3432:
		if hadLeadWS || look+1 >= n || !isDelimTokByte3432(raw[look+1]) {
			return delimNone3432, look, false
		}
		return delimDot3432, look + 1, true
	case delimSQuote3432:
		if !hadLeadWS {
			if look+1 < n && isDelimTokByte3432(raw[look+1]) {
				return delimSQuote3432, look + 1, true
			}
			return delimNone3432, look, false
		}
		if look+1 < n && (raw[look+1] == ' ' || raw[look+1] == '\t') {
			next := look + 1
			for next < n && (raw[next] == ' ' || raw[next] == '\t') {
				next++
			}
			if next < n && isDelimTokByte3432(raw[next]) {
				return delimSQuote3432, next, true
			}
		}
		return delimNone3432, look, false
	case delimEq3432:
		eqEnd := look + 1
		for eqEnd < n && raw[eqEnd] == '=' {
			eqEnd++
		}
		eqLen := eqEnd - look
		if eqLen > 2 {
			return delimNone3432, look, false
		}
		next := eqEnd
		for next < n && (raw[next] == ' ' || raw[next] == '\t') {
			next++
		}
		if next >= n || !isDelimTokByte3432(raw[next]) {
			return delimNone3432, look, false
		}
		if eqLen == 2 {
			return delimEqEq3432, next, true
		}
		return delimEq3432, next, true
	default:
		if look+1 < n && (raw[look+1] == d || (d == '!' && raw[look+1] == '=')) {
			return delimNone3432, look, false
		}
		next := look + 1
		for next < n && (raw[next] == ' ' || raw[next] == '\t') {
			next++
		}
		if next >= n || !isDelimTokByte3432(raw[next]) {
			return delimNone3432, look, false
		}
		return k, next, true
	}
}

func emitUnifiedDelimSpans3432(raw string, spans []uint64, totalBytes int, flushWithTrim func([]string, int)) {
	if len(spans) < 2 || totalBytes < 12 {
		return
	}
	var strBacking [32]string
	var out []string
	if len(spans) <= len(strBacking) {
		out = strBacking[:0]
	} else {
		out = make([]string, 0, len(spans))
	}
	for _, sp := range spans {
		out = append(out, raw[int(sp>>32):int(uint32(sp))])
	}
	flushWithTrim(out, totalBytes)
}

// scanUnifiedDelimitedRuns3432 replaces the 9 separate single-delimiter and
// mixed-delimiter passes with a single linear pass tracking both the active
// homogeneous delimiter suffix (by start index) and mixed-delimiter run in one
// non-escaping stack span buffer, avoiding global table reads and string slice
// materialization until total bytes reach the >=12 Base64 floor.
func scanUnifiedDelimitedRuns3432(raw string, stop *bool, flushWithTrim func([]string, int)) {
	if *stop || !containsAnyASCIIByteSIMD3432(raw, ",;|.':\\=&!@#$?^") {
		return
	}
	var spanBuf [32]uint64
	spanLen := 0
	var extraSpans []uint64
	mixedBytes := 0
	var mixedMask uint32
	sameStart := 0
	sameBytes := 0
	sameDelim := delimNone3432
	stopped := false

	n := len(raw)
	for i := 0; i < n && !stopped; {
		c := raw[i]
		if !isDelimTokByte3432(c) {
			if mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
				if extraSpans != nil {
					emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, flushWithTrim)
				} else {
					emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, flushWithTrim)
				}
				stopped = *stop
			}
			if !stopped && sameBytes >= 12 {
				if extraSpans != nil {
					emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, flushWithTrim)
				} else {
					emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, flushWithTrim)
				}
				stopped = *stop
			}
			spanLen = 0
			extraSpans = nil
			mixedBytes = 0
			mixedMask = 0
			sameStart = 0
			sameBytes = 0
			sameDelim = delimNone3432
			i++
			continue
		}

		start := i
		hasSlash := c == '/'
		i++
		for i < n && isDelimTokByte3432(raw[i]) {
			if raw[i] == '/' {
				hasSlash = true
			}
			i++
		}
		tokEnd := i

		hasTrailPad := false
		if i < n && raw[i] == '=' {
			eqEnd := i
			for eqEnd < n && raw[eqEnd] == '=' {
				eqEnd++
			}
			if eqEnd-i <= 2 {
				afterEq := eqEnd
				for afterEq < n && (raw[afterEq] == ' ' || raw[afterEq] == '\t') {
					afterEq++
				}
				if afterEq >= n || !isDelimTokByte3432(raw[afterEq]) {
					tokEnd = eqEnd
					i = eqEnd
					hasTrailPad = true
				}
			}
		}

		tokLen := tokEnd - start
		if (tokLen > 1 && !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) &&
			(isMultilineRuleSeparator3366(raw[start:tokEnd]) || isCodeCommentOrOperatorToken3366(raw[start:tokEnd]))) ||
			(hasSlash && (isMediaTypeShape(raw[start:tokEnd]) || looksLikeBenignSlashToken(raw[start:tokEnd]))) {
			if mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
				if extraSpans != nil {
					emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, flushWithTrim)
				} else {
					emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, flushWithTrim)
				}
				stopped = *stop
			}
			if !stopped && sameBytes >= 12 {
				if extraSpans != nil {
					emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, flushWithTrim)
				} else {
					emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, flushWithTrim)
				}
				stopped = *stop
			}
			spanLen = 0
			extraSpans = nil
			mixedBytes = 0
			mixedMask = 0
			sameStart = 0
			sameBytes = 0
			sameDelim = delimNone3432
			continue
		}

		packed := (uint64(start) << 32) | uint64(tokEnd)
		if hasTrailPad {
			if spanLen > 0 {
				if extraSpans != nil {
					extraSpans = append(extraSpans, packed)
				} else if spanLen < len(spanBuf) {
					spanBuf[spanLen] = packed
				} else {
					extraSpans = make([]uint64, len(spanBuf)+1, len(spanBuf)*2)
					copy(extraSpans, spanBuf[:])
					extraSpans[len(spanBuf)] = packed
				}
				spanLen++
				mixedBytes += tokLen
				sameBytes += tokLen
				if mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
					if extraSpans != nil {
						emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, flushWithTrim)
					} else {
						emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, flushWithTrim)
					}
					stopped = *stop
				}
				if !stopped && sameBytes >= 12 {
					if extraSpans != nil {
						emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, flushWithTrim)
					} else {
						emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, flushWithTrim)
					}
					stopped = *stop
				}
				spanLen = 0
				extraSpans = nil
				mixedBytes = 0
				mixedMask = 0
				sameStart = 0
				sameBytes = 0
				sameDelim = delimNone3432
			}
			continue
		}

		var delimKind uint8
		var nextPos int
		var hasDelim bool
		if i+1 < n {
			if dk := delimKindByte3432(raw[i]); dk != delimNone3432 && isDelimTokByte3432(raw[i+1]) {
				delimKind = dk
				nextPos = i + 1
				hasDelim = true
			}
		}
		if !hasDelim {
			delimKind, nextPos, hasDelim = matchUnifiedDelim3432(raw, i)
		}
		if !hasDelim {
			if spanLen > 0 {
				mixedBytes += tokLen
				sameBytes += tokLen
				if mixedBytes >= 12 || sameBytes >= 12 {
					if extraSpans != nil {
						extraSpans = append(extraSpans, packed)
					} else if spanLen < len(spanBuf) {
						spanBuf[spanLen] = packed
					} else {
						extraSpans = make([]uint64, len(spanBuf)+1, len(spanBuf)*2)
						copy(extraSpans, spanBuf[:])
						extraSpans[len(spanBuf)] = packed
					}
					spanLen++
					if mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
						if extraSpans != nil {
							emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, flushWithTrim)
						} else {
							emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, flushWithTrim)
						}
						stopped = *stop
					}
					if !stopped && sameBytes >= 12 {
						if extraSpans != nil {
							emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, flushWithTrim)
						} else {
							emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, flushWithTrim)
						}
						stopped = *stop
					}
				}
				spanLen = 0
				extraSpans = nil
				mixedBytes = 0
				mixedMask = 0
				sameStart = 0
				sameBytes = 0
				sameDelim = delimNone3432
			}
			i = nextPos
			if i < n && !isDelimTokByte3432(raw[i]) {
				i++
			}
			continue
		}

		if extraSpans != nil {
			extraSpans = append(extraSpans, packed)
		} else if spanLen < len(spanBuf) {
			spanBuf[spanLen] = packed
		} else {
			extraSpans = make([]uint64, len(spanBuf)+1, len(spanBuf)*2)
			copy(extraSpans, spanBuf[:])
			extraSpans[len(spanBuf)] = packed
		}
		spanLen++
		mixedBytes += tokLen
		mixedMask |= 1 << delimKind

		if sameDelim == delimNone3432 {
			sameDelim = delimKind
			sameStart = spanLen - 1
			sameBytes = tokLen
		} else if sameDelim == delimKind {
			sameBytes += tokLen
		} else {
			sameBytes += tokLen
			if sameBytes >= 12 {
				if extraSpans != nil {
					emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, flushWithTrim)
				} else {
					emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, flushWithTrim)
				}
				stopped = *stop
			}
			sameDelim = delimKind
			sameStart = spanLen - 1
			sameBytes = tokLen
		}
		i = nextPos
	}
	if !stopped && spanLen > 0 {
		if mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
			if extraSpans != nil {
				emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, flushWithTrim)
			} else {
				emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, flushWithTrim)
			}
			stopped = *stop
		}
		if !stopped && sameBytes >= 12 {
			if extraSpans != nil {
				emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, flushWithTrim)
			} else {
				emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, flushWithTrim)
			}
		}
	}
}
