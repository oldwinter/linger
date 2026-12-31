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
	delimAmpAmp3445
	delimColonColon3445
	delimCommaComma3445
	delimSemiSemi3445
	delimPipePipe3445
	delimBangEq3445
	delimDotDot3445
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

// scanUnifiedWrappedRuns3432 replaces the 15 separate quote and wrapper passes
// with a single linear byte pass covering homogeneous, spaced ("( QUtJ )"),
// mixed ("(QUtJ) [QTAw] {MDBU}"), and nested (`("QUtJ")`, up to 16 layers)
// wrappers. Large 4-char lowercase/TitleCase wrapped runs stream on
// stack-backed state with a 64-token non-benign witness buffer so non-benign
// binary tails never flush a stale benign prefix.
func scanUnifiedWrappedRuns3432(raw string, stop *bool, flushWithTrim func([]string, int), onDepthExceeded func()) {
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
	var stream *wrappedProse4Stream3445

	flushRun := func() {
		if stream != nil && stream.active {
			if stream.hasViolation() {
				var witnessLen int
				run, witnessLen = stream.copyWitness(run[:0])
				if len(run) >= 2 && witnessLen >= 12 {
					flushWithTrim(run, witnessLen)
				}
			}
			stream.reset()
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
		if stream == nil || !stream.active {
			return
		}
		if stream.hasViolation() {
			var witnessLen int
			run, witnessLen = stream.copyWitness(run[:0])
			if len(run) >= 2 && witnessLen >= 12 {
				flushWithTrim(run, witnessLen)
			}
		}
		run, runBytes = stream.copyTail4(run[:0])
		stream.reset()
	}

	n := len(raw)
	for i := 0; i < n && !*stop; {
		c := raw[i]
		if c == ' ' || c == '\t' || c == ',' || c == ';' || c == '|' {
			i++
			continue
		}
		if c == '\n' || c == '\r' {
			if len(run) > 0 || (stream != nil && stream.active) {
				flushRun()
			}
			i++
			continue
		}
		if stream != nil && stream.active {
			if nextPos, repeated := stream.tryFastRepeat(raw, i); repeated {
				i = nextPos
				continue
			}
		}
		if closeCh := simpleWrapClose3432(c); closeCh != 0 && i+2 < n && isDelimTokByte3432(raw[i+1]) {
			if stream != nil && stream.active && i+5 < n && raw[i+5] == closeCh {
				wrapSlice := raw[i : i+6]
				if cTok, cInv, cNonP, cVw, hit := stream.lookupCache(wrapSlice); hit {
					stream.recordToken(i, wrapSlice, cTok, cInv, cNonP, cVw)
					i += 6
					continue
				}
			}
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
					tokStartPos := i
					wrapSlice := raw[i : j+1]
					i = j + 1
					if stream != nil && stream.active {
						if eqCount == 0 {
							if iv, np, vw, midNP, ok := classifyProse4Tok3445(tok); ok && midNP {
								stream.recordToken(tokStartPos, wrapSlice, tok, iv, np, vw)
								continue
							}
						}
						leaveStreamWithTail()
					}
					run = append(run, tok)
					runBytes += len(tok)
					if eqCount > 0 {
						flushRun()
					} else if len(run) == 64 {
						if stream == nil {
							stream = &wrappedProse4Stream3445{}
						}
						stream.enter(run)
					}
					continue
				}
				if len(run) > 0 || (stream != nil && stream.active) {
					flushRun()
				}
				i++
				continue
			}
		}
		kind, openSz := matchWrapOpen3432(raw, i)
		if kind != wrapNone3432 {
			tok, nextPos, hasSlash, hadAngle, depthExceeded, ok := parseWrappedBase64Token3432(raw, i)
			if depthExceeded {
				if onDepthExceeded != nil {
					onDepthExceeded()
				}
				return
			}
			if ok && (isAlphaNum(tok[0]) || (!isMultilineRuleSeparator3366(tok) && !isCodeCommentOrOperatorToken3366(tok))) &&
				!(hadAngle && isAllLowerHTMLCloseTag3386(tok)) &&
				!(hasSlash && (isMediaTypeShape(tok) || looksLikeBenignSlashToken(tok))) {
				i = nextPos
				if stream != nil && stream.active {
					leaveStreamWithTail()
				}
				run = append(run, tok)
				runBytes += len(tok)
				if tok[len(tok)-1] == '=' {
					flushRun()
				}
				continue
			}
			if len(run) > 0 || (stream != nil && stream.active) {
				flushRun()
			}
			i += openSz
			continue
		}
		if len(run) > 0 || (stream != nil && stream.active) {
			flushRun()
		}
		i++
	}
	if (len(run) > 0 || (stream != nil && stream.active)) && !*stop {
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
		if hadLeadWS {
			return delimNone3432, look, false
		}
		if look+1 < n && raw[look+1] == '.' {
			if look+2 >= n || raw[look+2] == '.' || !isDelimTokByte3432(raw[look+2]) {
				return delimNone3432, look, false
			}
			return delimDotDot3445, look + 2, true
		}
		if look+1 >= n || !isDelimTokByte3432(raw[look+1]) {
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
		if look+1 < n && raw[look+1] == d {
			var dblKind uint8
			switch k {
			case delimAmp3432:
				dblKind = delimAmpAmp3445
			case delimColon3432:
				dblKind = delimColonColon3445
			case delimComma3432:
				dblKind = delimCommaComma3445
			case delimSemi3432:
				dblKind = delimSemiSemi3445
			case delimPipe3432:
				dblKind = delimPipePipe3445
			default:
				return delimNone3432, look, false
			}
			if look+2 < n && raw[look+2] == d {
				return delimNone3432, look, false
			}
			next := look + 2
			for next < n && (raw[next] == ' ' || raw[next] == '\t') {
				next++
			}
			if next >= n || !isDelimTokByte3432(raw[next]) {
				return delimNone3432, look, false
			}
			return dblKind, next, true
		}
		if d == '!' && look+1 < n && raw[look+1] == '=' {
			if look+2 < n && raw[look+2] == '=' {
				return delimNone3432, look, false
			}
			next := look + 2
			for next < n && (raw[next] == ' ' || raw[next] == '\t') {
				next++
			}
			if next >= n || !isDelimTokByte3432(raw[next]) {
				return delimNone3432, look, false
			}
			return delimBangEq3445, next, true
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

func emitUnifiedDelimSpans3432(
	raw string,
	spans []uint64,
	totalBytes int,
	allProse, allProse4 bool,
	outScratch []string,
	flushWithTrim func([]string, int),
) []string {
	if len(spans) < 2 || totalBytes < 12 {
		return outScratch
	}
	if allProse && len(spans) < 8 {
		return outScratch
	}
	if allProse4 && len(spans) >= 8 && isFastBenignProse4Spans3445(raw, spans) {
		return outScratch
	}
	if cap(outScratch) < len(spans) {
		outScratch = make([]string, 0, max(len(spans), 32))
	} else {
		outScratch = outScratch[:0]
	}
	for _, sp := range spans {
		outScratch = append(outScratch, raw[int(sp>>32):int(uint32(sp))])
	}
	flushWithTrim(outScratch, totalBytes)
	return outScratch
}

// scanUnifiedDelimitedRuns3432 replaces the 9 separate single-delimiter and
// mixed-delimiter passes with a single linear pass tracking both the active
// homogeneous delimiter suffix (by start index) and mixed-delimiter run in one
// non-escaping stack span buffer, avoiding closures so hot loop variables stay
// off the heap and incur zero TSAN instrumentation under Go -race.
func scanUnifiedDelimitedRuns3432(raw string, stop *bool, flushWithTrim func([]string, int)) {
	if *stop || !containsAnyASCIIByteSIMD3432(raw, ",;|.':\\=&!@#$?^") {
		return
	}
	var spanBuf [64]uint64
	spanLen := 0
	var extraSpans []uint64
	var outScratch []string
	var dStream *wrappedProse4Stream3445
	mixedBytes := 0
	var mixedMask uint32
	mixedAllProse := true
	mixedAllProse4 := true
	sameStart := 0
	sameBytes := 0
	sameDelim := delimNone3432
	sameAllProse := true
	sameAllProse4 := true
	stopped := false

	var chunk [4096]byte
	chunkStart := 0
	chunkEnd := 0

	n := len(raw)
	for i := 0; i < n && !stopped; {
		if dStream != nil && dStream.active {
			if nextPos, repeated := dStream.tryFastRepeat(raw, i); repeated {
				i = nextPos
				chunkStart = 0
				chunkEnd = 0
				continue
			}
		}
		if i < chunkStart || i >= chunkEnd {
			chunkStart = i
			chunkEnd = i + copy(chunk[:], raw[i:])
		}
		c := chunk[i-chunkStart]
		if !isDelimTokByte3432(c) {
			if dStream != nil && dStream.active {
				if dStream.hasViolation() {
					var wLen int
					outScratch, wLen = dStream.copyWitness(outScratch[:0])
					if len(outScratch) >= 2 && wLen >= 12 {
						flushWithTrim(outScratch, wLen)
						stopped = *stop
					}
				}
				dStream.reset()
			}
			if !stopped && mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
				if extraSpans != nil {
					outScratch = emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, mixedAllProse, mixedAllProse4, outScratch, flushWithTrim)
				} else {
					outScratch = emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, mixedAllProse, mixedAllProse4, outScratch, flushWithTrim)
				}
				stopped = *stop
			}
			if !stopped && sameBytes >= 12 {
				if extraSpans != nil {
					outScratch = emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, sameAllProse, sameAllProse4, outScratch, flushWithTrim)
				} else {
					outScratch = emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, sameAllProse, sameAllProse4, outScratch, flushWithTrim)
				}
				stopped = *stop
			}
			spanLen = 0
			extraSpans = nil
			mixedBytes = 0
			mixedMask = 0
			mixedAllProse = true
			mixedAllProse4 = true
			sameStart = 0
			sameBytes = 0
			sameDelim = delimNone3432
			sameAllProse = true
			sameAllProse4 = true
			i++
			continue
		}

		start := i
		hasSlash := c == '/'
		tokAllProse := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		i++
		for i < n {
			if i >= chunkEnd {
				chunkStart = i
				chunkEnd = i + copy(chunk[:], raw[i:])
			}
			ch := chunk[i-chunkStart]
			if !isDelimTokByte3432(ch) {
				break
			}
			if ch == '/' {
				hasSlash = true
			}
			if tokAllProse && (ch < 'a' || ch > 'z') {
				tokAllProse = false
			}
			i++
		}
		tokEnd := i

		hasTrailPad := false
		if i < n {
			if i >= chunkEnd {
				chunkStart = i
				chunkEnd = i + copy(chunk[:], raw[i:])
			}
			if chunk[i-chunkStart] == '=' && !(i+1 < chunkEnd && isDelimTokByte3432(chunk[i+1-chunkStart])) {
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
						tokAllProse = false
					}
				}
			}
		}

		tokLen := tokEnd - start
		if tokLen > 64 {
			tokAllProse = false
		}
		tokProse4 := tokAllProse && tokLen == 4
		if (tokLen > 1 && !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) &&
			(isMultilineRuleSeparator3366(raw[start:tokEnd]) || isCodeCommentOrOperatorToken3366(raw[start:tokEnd]))) ||
			(hasSlash && (isMediaTypeShape(raw[start:tokEnd]) || looksLikeBenignSlashToken(raw[start:tokEnd]))) {
			if dStream != nil && dStream.active {
				if dStream.hasViolation() {
					var wLen int
					outScratch, wLen = dStream.copyWitness(outScratch[:0])
					if len(outScratch) >= 2 && wLen >= 12 {
						flushWithTrim(outScratch, wLen)
						stopped = *stop
					}
				}
				dStream.reset()
			}
			if !stopped && mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
				if extraSpans != nil {
					outScratch = emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, mixedAllProse, mixedAllProse4, outScratch, flushWithTrim)
				} else {
					outScratch = emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, mixedAllProse, mixedAllProse4, outScratch, flushWithTrim)
				}
				stopped = *stop
			}
			if !stopped && sameBytes >= 12 {
				if extraSpans != nil {
					outScratch = emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, sameAllProse, sameAllProse4, outScratch, flushWithTrim)
				} else {
					outScratch = emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, sameAllProse, sameAllProse4, outScratch, flushWithTrim)
				}
				stopped = *stop
			}
			spanLen = 0
			extraSpans = nil
			mixedBytes = 0
			mixedMask = 0
			mixedAllProse = true
			mixedAllProse4 = true
			sameStart = 0
			sameBytes = 0
			sameDelim = delimNone3432
			sameAllProse = true
			sameAllProse4 = true
			continue
		}

		packed := (uint64(start) << 32) | uint64(tokEnd)
		if hasTrailPad {
			if dStream != nil && dStream.active {
				if dStream.hasViolation() {
					var wLen int
					outScratch, wLen = dStream.copyWitness(outScratch[:0])
					if len(outScratch) >= 2 && wLen >= 12 {
						flushWithTrim(outScratch, wLen)
						stopped = *stop
					}
				}
				if !stopped {
					var tLen int
					outScratch, tLen = dStream.copyTail4(outScratch[:0])
					outScratch = append(outScratch, raw[start:tokEnd])
					flushWithTrim(outScratch, tLen+tokLen)
					stopped = *stop
				}
				dStream.reset()
				spanLen = 0
				extraSpans = nil
				mixedBytes = 0
				mixedMask = 0
				mixedAllProse = true
				mixedAllProse4 = true
				sameStart = 0
				sameBytes = 0
				sameDelim = delimNone3432
				sameAllProse = true
				sameAllProse4 = true
				continue
			}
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
						outScratch = emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, false, false, outScratch, flushWithTrim)
					} else {
						outScratch = emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, false, false, outScratch, flushWithTrim)
					}
					stopped = *stop
				}
				if !stopped && sameBytes >= 12 {
					if extraSpans != nil {
						outScratch = emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, false, false, outScratch, flushWithTrim)
					} else {
						outScratch = emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, false, false, outScratch, flushWithTrim)
					}
					stopped = *stop
				}
				spanLen = 0
				extraSpans = nil
				mixedBytes = 0
				mixedMask = 0
				mixedAllProse = true
				mixedAllProse4 = true
				sameStart = 0
				sameBytes = 0
				sameDelim = delimNone3432
				sameAllProse = true
				sameAllProse4 = true
			}
			continue
		}

		var delimKind uint8
		var nextPos int
		var hasDelim bool
		skipSlowDelim := false
		if i+1 < n {
			if i+2 >= chunkEnd && i+2 < n {
				chunkStart = i
				chunkEnd = i + copy(chunk[:], raw[i:])
			} else if i+1 >= chunkEnd {
				chunkStart = i
				chunkEnd = i + copy(chunk[:], raw[i:])
			}
			cDelim := chunk[i-chunkStart]
			cNext := chunk[i+1-chunkStart]
			if dk := delimKindByte3432(cDelim); dk != delimNone3432 {
				if isDelimTokByte3432(cNext) {
					delimKind = dk
					nextPos = i + 1
					hasDelim = true
				} else if cNext == ' ' && dk != delimDot3432 && dk != delimSQuote3432 && dk != delimEq3432 &&
					i+2 < chunkEnd && isDelimTokByte3432(chunk[i+2-chunkStart]) {
					delimKind = dk
					nextPos = i + 2
					hasDelim = true
				}
			} else if cDelim == ' ' && isDelimTokByte3432(cNext) {
				nextPos = i + 1
				skipSlowDelim = true
			}
		}
		if !hasDelim && !skipSlowDelim {
			delimKind, nextPos, hasDelim = matchUnifiedDelim3432(raw, i)
		}
		if dStream != nil && dStream.active {
			if tokProse4 {
				tok := raw[start:tokEnd]
				if iv, np, vw, midNP, ok := classifyProse4Tok3445(tok); ok && midNP {
					dStream.recordToken(start, "", tok, iv, np, vw)
					if hasDelim {
						i = nextPos
						continue
					}
					if dStream.hasViolation() {
						var wLen int
						outScratch, wLen = dStream.copyWitness(outScratch[:0])
						if len(outScratch) >= 2 && wLen >= 12 {
							flushWithTrim(outScratch, wLen)
							stopped = *stop
						}
					}
					dStream.reset()
					i = nextPos
					if i < n && !isDelimTokByte3432(raw[i]) {
						i++
					}
					continue
				}
			}
			if dStream.hasViolation() {
				var wLen int
				outScratch, wLen = dStream.copyWitness(outScratch[:0])
				if len(outScratch) >= 2 && wLen >= 12 {
					flushWithTrim(outScratch, wLen)
					stopped = *stop
				}
			}
			if !stopped {
				var tLen int
				outScratch, tLen = dStream.copyTail4(outScratch[:0])
				if !hasDelim {
					outScratch = append(outScratch, raw[start:tokEnd])
					flushWithTrim(outScratch, tLen+tokLen)
					stopped = *stop
					dStream.reset()
					i = nextPos
					if i < n && !isDelimTokByte3432(raw[i]) {
						i++
					}
					continue
				}
				// Re-seed normal span buffer from the non-prose4 token after tail flush.
				if len(outScratch) >= 2 && tLen >= 12 {
					flushWithTrim(outScratch, tLen)
					stopped = *stop
				}
			}
			dStream.reset()
			if stopped {
				break
			}
		}
		if !hasDelim {
			canRepeatSkip := false
			groupStart := 0
			if spanLen > 0 {
				mixedBytes += tokLen
				sameBytes += tokLen
				if !tokAllProse {
					mixedAllProse = false
					sameAllProse = false
				}
				if !tokProse4 {
					mixedAllProse4 = false
					sameAllProse4 = false
				}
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
							outScratch = emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, mixedAllProse, mixedAllProse4, outScratch, flushWithTrim)
						} else {
							outScratch = emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, mixedAllProse, mixedAllProse4, outScratch, flushWithTrim)
						}
						stopped = *stop
					}
					if !stopped && sameBytes >= 12 {
						if extraSpans != nil {
							outScratch = emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, sameAllProse, sameAllProse4, outScratch, flushWithTrim)
						} else {
							outScratch = emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, sameAllProse, sameAllProse4, outScratch, flushWithTrim)
						}
						stopped = *stop
					}
				} else if skipSlowDelim && extraSpans == nil {
					canRepeatSkip = true
					groupStart = int(spanBuf[0] >> 32)
				}
				spanLen = 0
				extraSpans = nil
				mixedBytes = 0
				mixedMask = 0
				mixedAllProse = true
				mixedAllProse4 = true
				sameStart = 0
				sameBytes = 0
				sameDelim = delimNone3432
				sameAllProse = true
				sameAllProse4 = true
			}
			i = nextPos
			if canRepeatSkip {
				if nextI := skipRepeatedNoOpUnit3445(raw, groupStart, nextPos); nextI > nextPos {
					i = nextI
					chunkStart, chunkEnd = 0, 0
				}
			} else if !skipSlowDelim && i < n && !isDelimTokByte3432(raw[i]) {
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
		if !tokAllProse {
			mixedAllProse = false
		}
		if !tokProse4 {
			mixedAllProse4 = false
		}

		if sameDelim == delimNone3432 {
			sameDelim = delimKind
			sameStart = spanLen - 1
			sameBytes = tokLen
			sameAllProse = tokAllProse
			sameAllProse4 = tokProse4
		} else if sameDelim == delimKind {
			sameBytes += tokLen
			if !tokAllProse {
				sameAllProse = false
			}
			if !tokProse4 {
				sameAllProse4 = false
			}
		} else {
			sameBytes += tokLen
			if !tokAllProse {
				sameAllProse = false
			}
			if !tokProse4 {
				sameAllProse4 = false
			}
			if sameBytes >= 12 {
				if extraSpans != nil {
					outScratch = emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, sameAllProse, sameAllProse4, outScratch, flushWithTrim)
				} else {
					outScratch = emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, sameAllProse, sameAllProse4, outScratch, flushWithTrim)
				}
				stopped = *stop
			}
			sameDelim = delimKind
			sameStart = spanLen - 1
			sameBytes = tokLen
			sameAllProse = tokAllProse
			sameAllProse4 = tokProse4
		}

		if !stopped && extraSpans == nil && spanLen == len(spanBuf) && mixedAllProse4 {
			var tmp [64]string
			for k := 0; k < 64; k++ {
				sp := spanBuf[k]
				tmp[k] = raw[int(sp>>32):int(uint32(sp))]
			}
			if dStream == nil {
				dStream = &wrappedProse4Stream3445{}
			}
			if dStream.enter(tmp[:]) {
				spanLen = 0
				mixedBytes = 0
				mixedMask = 0
				mixedAllProse = true
				mixedAllProse4 = true
				sameStart = 0
				sameBytes = 0
				sameDelim = delimNone3432
				sameAllProse = true
				sameAllProse4 = true
			}
		}
		i = nextPos
	}
	if !stopped && dStream != nil && dStream.active {
		if dStream.hasViolation() {
			var wLen int
			outScratch, wLen = dStream.copyWitness(outScratch[:0])
			if len(outScratch) >= 2 && wLen >= 12 {
				flushWithTrim(outScratch, wLen)
			}
		}
		dStream.reset()
		return
	}
	if !stopped && spanLen > 0 {
		if mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
			if extraSpans != nil {
				outScratch = emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, mixedAllProse, mixedAllProse4, outScratch, flushWithTrim)
			} else {
				outScratch = emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, mixedAllProse, mixedAllProse4, outScratch, flushWithTrim)
			}
			stopped = *stop
		}
		if !stopped && sameBytes >= 12 {
			if extraSpans != nil {
				_ = emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, sameAllProse, sameAllProse4, outScratch, flushWithTrim)
			} else {
				_ = emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, sameAllProse, sameAllProse4, outScratch, flushWithTrim)
			}
		}
	}
}
