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
	return delimKindByte3502(c)
}

// scanUnifiedWrappedRuns3432 replaces the 15 separate quote and wrapper passes
// with a single linear byte pass covering homogeneous, spaced ("( QUtJ )"),
// mixed ("(QUtJ) [QTAw] {MDBU}"), and nested (`("QUtJ")`, up to 16 layers)
// wrappers. Large 4-char lowercase/TitleCase wrapped runs stream on
// stack-backed state with a 64-token non-benign witness buffer so non-benign
// binary tails never flush a stale benign prefix.
func scanUnifiedWrappedRuns3432(raw string, stop *bool, flushWithTrim func([]string, int), onDepthExceeded func()) {
	scanUnifiedWrappedRuns3464(raw, stop, func(full []string, fullLen int) bool {
		flushWithTrim(full, fullLen)
		return false
	}, onDepthExceeded)
}

func matchUnifiedDelim3432(raw string, pos int) (kind uint8, nextPos int, ok bool) {
	return matchUnifiedDelim3464(raw, pos)
}

func emitUnifiedDelimSpans3432(
	raw string,
	spans []uint64,
	totalBytes int,
	allProse, allProse4 bool,
	outScratch []string,
	benignCache *benignRunCache3464,
	flushWithTrim func([]string, int) bool,
) ([]string, bool) {
	return emitUnifiedDelimSpans3464(raw, spans, totalBytes, allProse, allProse4, outScratch, benignCache, flushWithTrim)
}

// scanUnifiedDelimitedRuns3432 replaces the 9 separate single-delimiter and
// mixed-delimiter passes with a single linear pass tracking both the active
// homogeneous delimiter suffix (by start index) and mixed-delimiter run in one
// non-escaping stack span buffer, avoiding closures so hot loop variables stay
// off the heap and incur zero TSAN instrumentation under Go -race.
func scanUnifiedDelimitedRuns3432(raw string, stop *bool, flushWithTrim func([]string, int)) {
	scanUnifiedDelimitedRuns3464(raw, stop, nil, func(full []string, fullLen int) bool {
		flushWithTrim(full, fullLen)
		return false
	}, nil)
}

func scanUnifiedDelimitedRuns3464(raw string, stop *bool, trusted opaqueTokenChecker, flushWithTrim func([]string, int) bool, outSlots *[]textSlot) {
	if *stop || (!containsAnyASCIIByteSIMD3432(raw, unifiedDelimPrefilter3502) && !hasNonASCIIWrapOrPunctByte3595(raw)) {
		return
	}
	var spanBuf [64]uint64
	spanLen := 0
	var extraSpans []uint64
	var outScratch []string
	var dStream *prose4Stream3464
	var pCollapse *periodicCollapse3502
	var benignCache benignRunCache3464
	var firstSpan uint64
	mixedBytes := 0
	var mixedMask uint64
	mixedAllProse := true
	mixedAllProse4 := true
	mixedAllSimple := true
	sameStart := 0
	sameBytes := 0
	sameDelim := delimNone3432
	sameAllProse := true
	sameAllProse4 := true
	sameAllSimple := true
	stopped := false

	lineStart := 0
	lineDirty := false
	noOpStart := -1
	noOpToks := 0
	lastSafeSnakePfx := ""
	lastSafeSnakeLen := 0
	hasLt := strings.IndexByte(raw, '<') >= 0
	hasSlashByte := hasLt && strings.IndexByte(raw, '/') >= 0
	n := len(raw)
	for i := 0; i < n && !stopped; {
		if dStream != nil && dStream.active {
			if nextPos, repeated := dStream.tryFastRepeat(raw, i, false); repeated {
				i = nextPos
				continue
			}
		}
		c := raw[i]
		if embB64Class3502[c]-1 >= 6 {
			if spanLen == 0 && (dStream == nil || !dStream.active) {
				noOpStart = -1
				noOpToks = 0
				i++
				if c == '\n' {
					if !lineDirty && i < n && raw[lineStart] == raw[i] {
						if nextI := skipRepeatedNoOpUnit3464(raw, lineStart, i); nextI > i {
							i = nextI
						}
					}
					lineStart = i
					lineDirty = false
				}
				continue
			}
			if dStream != nil && dStream.active {
				if dStream.hasViolation() {
					var wLen int
					outScratch, wLen = dStream.copyWitness(outScratch[:0])
					if len(outScratch) >= 2 && wLen >= 12 {
						if !flushWithTrim(outScratch, wLen) {
							lineDirty = true
						}
						stopped = *stop
					}
				}
				dStream.reset()
			}
			var e1, e2 bool
			if !stopped && spanLen >= 2 && mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
				if extraSpans != nil {
					outScratch, e1 = emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, mixedAllProse, mixedAllProse4, outScratch, &benignCache, flushWithTrim)
				} else {
					outScratch, e1 = emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, mixedAllProse, mixedAllProse4, outScratch, &benignCache, flushWithTrim)
				}
				stopped = *stop
			}
			if !stopped && spanLen-sameStart >= 2 && sameBytes >= 12 {
				if extraSpans != nil {
					outScratch, e2 = emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, sameAllProse, sameAllProse4, outScratch, &benignCache, flushWithTrim)
				} else {
					outScratch, e2 = emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, sameAllProse, sameAllProse4, outScratch, &benignCache, flushWithTrim)
				}
				stopped = *stop
			}
			if e1 || e2 {
				lineDirty = true
			}
			spanLen, extraSpans, mixedBytes, mixedMask = 0, nil, 0, 0
			mixedAllProse, mixedAllProse4, mixedAllSimple = true, true, true
			sameStart, sameBytes, sameDelim = 0, 0, delimNone3432
			sameAllProse, sameAllProse4, sameAllSimple = true, true, true
			if pCollapse != nil {
				pCollapse.reset()
			}
			noOpStart = -1
			noOpToks = 0
			i++
			if c == '\n' {
				if !stopped && !lineDirty {
					if nextI := skipRepeatedNoOpUnit3464(raw, lineStart, i); nextI > i {
						i = nextI
					}
				}
				lineStart = i
				lineDirty = false
			}
			continue
		}

		start := i
		hasSlash := c == '/'
		tokAllProse := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		tokSimple := c >= 'a' && c <= 'z'
		tokSimpleDigits := 0
		i++
		for i < n {
			ch := raw[i]
			cls := embB64Class3502[ch]
			if cls-1 >= 6 {
				break
			}
			if cls == ebSlash3502 {
				hasSlash = true
			}
			if tokAllProse && (ch < 'a' || ch > 'z') {
				tokAllProse = false
			}
			if tokSimple {
				if ch >= 'a' && ch <= 'z' {
					if tokSimpleDigits > 0 {
						tokSimple = false
					}
				} else if ch >= '0' && ch <= '9' {
					tokSimpleDigits++
				} else {
					tokSimple = false
				}
			}
			i++
		}
		tokEnd := i
		tokSimple = tokSimple && tokSimpleDigits <= 4 && (tokEnd-start)-tokSimpleDigits >= 1 && (tokEnd-start)-tokSimpleDigits <= 16 && (tokEnd-start) >= 2
		if tokEnd > start+1 && i < n && raw[tokEnd-1] == '-' && raw[i] == '>' {
			tokEnd--
			i--
		}
		// Skip compound assignment operators (+=, -=, /=) as run-terminating
		// code operators rather than splitting '+' and '=' into a delimited run.
		if tokEnd == start+1 && (c == '+' || c == '-' || c == '/') && i < n && raw[i] == '=' {
			i++
			tokEnd = i
		}

		hasTrailPad := false
		if i < n && raw[i] == '=' && !(i+1 < n && isDelimTokByte3432(raw[i+1])) {
			eqEnd := i
			for eqEnd < n && raw[eqEnd] == '=' {
				eqEnd++
			}
			if eqEnd-i <= 2 && !(eqEnd < n && isUnifiedDelimPunct3502(raw[eqEnd])) {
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

		tokLen := tokEnd - start
		if tokLen > 64 {
			tokAllProse = false
		}
		// Ultra-fast skip for single-token lines (e.g. multiline_punct_500k:
		// "Item0000\n.\nReady\n...") when no delimited run or stream is active.
		if spanLen == 0 && !hasTrailPad && (dStream == nil || !dStream.active) && i < n && (raw[i] == '\n' || raw[i] == '\r') {
			cEnd := raw[i]
			i++
			if cEnd == '\r' && i < n && raw[i] == '\n' {
				i++
				cEnd = '\n'
			}
			if cEnd == '\n' {
				if !lineDirty && i < n && raw[lineStart] == raw[i] {
					if nextI := skipRepeatedNoOpUnit3464(raw, lineStart, i); nextI > i {
						i = nextI
					}
				}
				lineStart = i
				lineDirty = false
			}
			noOpStart = -1
			noOpToks = 0
			continue
		}
		tokProse4 := tokAllProse && tokLen == 4
		if (tokLen > 1 && !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) &&
			(isMultilineRuleSeparator3366(raw[start:tokEnd]) || isCodeCommentOrOperatorToken3366(raw[start:tokEnd]))) ||
			(c == '/' && start > 0 && raw[start-1] == '<' && tokEnd < n && raw[tokEnd] == '>' && isAllLowerHTMLCloseTag3386(raw[start:tokEnd])) ||
			(hasSlash && (isFastLowerSlashPath3502(raw[start:tokEnd]) || isBenignSlashMediaType3502(raw[start:tokEnd]) || looksLikeBenignSlashToken3502(raw[start:tokEnd]))) {
			if dStream != nil && dStream.active {
				if dStream.hasViolation() {
					var wLen int
					outScratch, wLen = dStream.copyWitness(outScratch[:0])
					if len(outScratch) >= 2 && wLen >= 12 {
						_ = flushWithTrim(outScratch, wLen)
						stopped = *stop
					}
				}
				dStream.reset()
			}
			if !stopped && spanLen >= 2 && mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
				if extraSpans != nil {
					outScratch, _ = emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, mixedAllProse, mixedAllProse4, outScratch, &benignCache, flushWithTrim)
				} else {
					outScratch, _ = emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, mixedAllProse, mixedAllProse4, outScratch, &benignCache, flushWithTrim)
				}
				stopped = *stop
			}
			if !stopped && spanLen-sameStart >= 2 && sameBytes >= 12 {
				if extraSpans != nil {
					outScratch, _ = emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, sameAllProse, sameAllProse4, outScratch, &benignCache, flushWithTrim)
				} else {
					outScratch, _ = emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, sameAllProse, sameAllProse4, outScratch, &benignCache, flushWithTrim)
				}
				stopped = *stop
			}
			spanLen, extraSpans, mixedBytes, mixedMask = 0, nil, 0, 0
			mixedAllProse, mixedAllProse4, mixedAllSimple = true, true, true
			sameStart, sameBytes, sameDelim = 0, 0, delimNone3432
			sameAllProse, sameAllProse4, sameAllSimple = true, true, true
			if pCollapse != nil {
				pCollapse.reset()
			}
			continue
		}

		packed := (uint64(start) << 32) | uint64(tokEnd)
		if hasTrailPad {
			if dStream != nil && dStream.active {
				if dStream.hasViolation() {
					var wLen int
					outScratch, wLen = dStream.copyWitness(outScratch[:0])
					if len(outScratch) >= 2 && wLen >= 12 {
						_ = flushWithTrim(outScratch, wLen)
						stopped = *stop
					}
				}
				if !stopped {
					var tLen int
					outScratch, tLen = dStream.copyTail4(outScratch[:0])
					outScratch = append(outScratch, raw[start:tokEnd])
					_ = flushWithTrim(outScratch, tLen+tokLen)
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
					if spanLen == 1 {
						spanBuf[0] = firstSpan
					}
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
						outScratch, _ = emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, false, false, outScratch, &benignCache, flushWithTrim)
					} else {
						outScratch, _ = emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, false, false, outScratch, &benignCache, flushWithTrim)
					}
					stopped = *stop
				}
				if !stopped && sameBytes >= 12 {
					if extraSpans != nil {
						outScratch, _ = emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, false, false, outScratch, &benignCache, flushWithTrim)
					} else {
						outScratch, _ = emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, false, false, outScratch, &benignCache, flushWithTrim)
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
			cDelim := raw[i]
			cNext := raw[i+1]
			if dk := delimKindByte3432(cDelim); dk != delimNone3432 && (dk != delimLt3502 || !(i+3 < n && cNext != '/' && raw[i+2] != '>' && (hasSlashByte || cNext == 'b' || cNext == 'B' || cNext == 'h' || cNext == 'H' || cNext == 'w' || cNext == 'W'))) {
				if isASCIIAlnum3502(cNext) {
					delimKind = dk
					nextPos = i + 1
					hasDelim = true
				} else if cNext == ' ' && dk != delimSQuote3432 && dk != delimEq3432 &&
					i+2 < n && isASCIIAlnum3502(raw[i+2]) {
					if dk == delimDot3432 {
						delimKind = delimDotSpaced3502
					} else {
						delimKind = dk
					}
					nextPos = i + 2
					hasDelim = true
				}
			} else if cDelim == ' ' && cNext == '<' && i+2 < n && isASCIIAlnum3502(raw[i+2]) &&
				!(i+4 < n && raw[i+3] != '>' && (hasSlashByte || raw[i+2] == 'b' || raw[i+2] == 'B' || raw[i+2] == 'h' || raw[i+2] == 'H' || raw[i+2] == 'w' || raw[i+2] == 'W')) {
				delimKind = delimLt3502
				nextPos = i + 2
				hasDelim = true
			} else if cDelim == '<' && cNext == '/' && i+3 < n &&
				((raw[i+2] >= 'a' && raw[i+2] <= 'z') || (raw[i+2] >= 'A' && raw[i+2] <= 'Z')) {
				k := i + 3
				for k < n && k-(i+2) < maxHTMLTagNameLen3502 && isASCIIAlnum3502(raw[k]) {
					k++
				}
				if k < n && raw[k] == '>' {
					nextPos = k + 1
					skipSlowDelim = true
				}
			} else if cDelim == '\t' && isASCIIAlnum3502(cNext) {
				delimKind = delimTab3502
				nextPos = i + 1
				hasDelim = true
			} else if cDelim == ' ' && isASCIIAlnum3502(cNext) {
				nextPos = i + 1
				skipSlowDelim = true
			} else if cDelim == ' ' && cNext == '=' && i+3 < n && raw[i+2] == ' ' && isASCIIAlnum3502(raw[i+3]) {
				if spanLen == 0 && (dStream == nil || !dStream.active) && tokLen >= 2 && c >= 'a' && c <= 'z' && !hasSlash &&
					raw[i+3] >= 'a' && raw[i+3] <= 'z' {
					rhsStart := i + 3
					rhsEnd := rhsStart + 1
					for rhsEnd < n {
						rc := raw[rhsEnd]
						if !((rc >= 'a' && rc <= 'z') || (rc >= '0' && rc <= '9') || rc == '_') {
							break
						}
						rhsEnd++
					}
					if rhsLen := rhsEnd - rhsStart; rhsLen >= 2 && rhsLen <= 64 && rhsEnd < n && (raw[rhsEnd] == '\n' || raw[rhsEnd] == '\r') &&
						isBenignLowerKVValueFast3595(raw[rhsStart:rhsEnd]) {
						lhs := raw[start:tokEnd]
						fastKV := matchesSafeSnakeDigitSuffix3502(lhs, lastSafeSnakePfx, lastSafeSnakeLen)
						if !fastKV && (isBenignLowerKVValueFast3595(lhs) || isSafeLowerSnakeCaseFast3502(lhs)) {
							fastKV = true
							if pfx, tl, ok := splitSafeSnakeDigitSuffix3502(lhs); ok {
								lastSafeSnakePfx, lastSafeSnakeLen = pfx, tl
							}
						}
						if !fastKV && isOrdinaryProseWord(lhs) {
							fastKV = true
						}
						if fastKV {
							cEnd := raw[rhsEnd]
							i = rhsEnd + 1
							if cEnd == '\r' && i < n && raw[i] == '\n' {
								i++
								cEnd = '\n'
							}
							if cEnd == '\n' {
								if !lineDirty && i < n && raw[lineStart] == raw[i] {
									if nextI := skipRepeatedNoOpUnit3464(raw, lineStart, i); nextI > i {
										i = nextI
									}
								}
								lineStart = i
								lineDirty = false
							}
							noOpStart = -1
							noOpToks = 0
							continue
						}
					}
				}
				delimKind = delimEq3432
				nextPos = i + 3
				hasDelim = true
			} else if cDelim < 0x80 && cDelim != ' ' && cDelim != '\t' && cDelim != '-' && cDelim != '<' {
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
				if iv, np, vw, hit := dStream.lookupTokCache(tok); hit && !(iv == 0 && dStream.prevZeroInv) {
					dStream.recordToken(start, "", tok, iv, np, vw)
					if hasDelim {
						i = nextPos
						continue
					}
					if dStream.hasViolation() {
						var wLen int
						outScratch, wLen = dStream.copyWitness(outScratch[:0])
						if len(outScratch) >= 2 && wLen >= 12 {
							if !flushWithTrim(outScratch, wLen) {
								lineDirty = true
							}
							stopped = *stop
						}
					}
					dStream.reset()
					i = nextPos
					if !skipSlowDelim && i < n && !isDelimTokByte3432(raw[i]) {
						i++
					}
					continue
				}
				if iv, np, vw, midNP, ok := classifyProse4Tok3445(tok); ok && midNP && !(iv == 0 && dStream.prevZeroInv) {
					dStream.recordToken(start, "", tok, iv, np, vw)
					if hasDelim {
						i = nextPos
						continue
					}
					if dStream.hasViolation() {
						var wLen int
						outScratch, wLen = dStream.copyWitness(outScratch[:0])
						if len(outScratch) >= 2 && wLen >= 12 {
							if !flushWithTrim(outScratch, wLen) {
								lineDirty = true
							}
							stopped = *stop
						}
					}
					dStream.reset()
					i = nextPos
					if !skipSlowDelim && i < n && !isDelimTokByte3432(raw[i]) {
						i++
					}
					continue
				}
			}
			if dStream.hasViolation() {
				var wLen int
				outScratch, wLen = dStream.copyWitness(outScratch[:0])
				if len(outScratch) >= 2 && wLen >= 12 {
					_ = flushWithTrim(outScratch, wLen)
					stopped = *stop
				}
			}
			if !stopped {
				var tLen int
				outScratch, tLen = dStream.copyTail4(outScratch[:0])
				if !hasDelim {
					outScratch = append(outScratch, raw[start:tokEnd])
					_ = flushWithTrim(outScratch, tLen+tokLen)
					stopped = *stop
					dStream.reset()
					i = nextPos
					if i < n && !isDelimTokByte3432(raw[i]) {
						i++
					}
					continue
				}
				if len(outScratch) >= 2 && tLen >= 12 {
					_ = flushWithTrim(outScratch, tLen)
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
				if !tokSimple {
					mixedAllSimple = false
					sameAllSimple = false
				}
				if mixedAllSimple && outSlots != nil && extraSpans == nil && mixedBytes <= 4096 && spanLen < len(spanBuf) {
					if spanLen == 1 {
						spanBuf[0] = firstSpan
					}
					spanBuf[spanLen] = packed
					handled := inspectSimpleLowerWordDigitSpansInline3595(raw, spanBuf[:spanLen+1], mixedBytes, outSlots)
					if handled && sameStart > 0 && sameBytes >= 12 {
						handled = inspectSimpleLowerWordDigitSpansInline3595(raw, spanBuf[sameStart:spanLen+1], sameBytes, outSlots)
					}
					if handled {
						spanLen, mixedBytes, mixedMask = 0, 0, 0
						mixedAllProse, mixedAllProse4, mixedAllSimple = true, true, true
						sameStart, sameBytes, sameDelim = 0, 0, delimNone3432
						sameAllProse, sameAllProse4, sameAllSimple = true, true, true
						i = nextPos
						if i > 0 && i <= n && raw[i-1] == '\n' {
							lineStart = i
							lineDirty = false
						}
						continue
					}
				}
				emitted := false
				fastLowerPair := false
				if spanLen == 1 && sameStart == 0 && extraSpans == nil && tokAllProse && tokLen >= 3 && raw[start] >= 'a' && raw[start] <= 'z' {
					s0, e0 := int(firstSpan>>32), int(uint32(firstSpan))
					if e0-s0 >= 3 && raw[s0] >= 'a' && raw[s0] <= 'z' {
						lhs := raw[s0:e0]
						if matchesSafeSnakeDigitSuffix3502(lhs, lastSafeSnakePfx, lastSafeSnakeLen) {
							fastLowerPair = true
						} else if isSafeLowerSnakeCaseFast3502(lhs) {
							fastLowerPair = true
							if pfx, tl, ok := splitSafeSnakeDigitSuffix3502(lhs); ok {
								lastSafeSnakePfx, lastSafeSnakeLen = pfx, tl
							}
						} else if isOrdinaryProseWord(lhs) {
							fastLowerPair = true
						}
					}
				}
				if (mixedBytes >= 12 || sameBytes >= 12) && !fastLowerPair {
					if extraSpans != nil {
						extraSpans = append(extraSpans, packed)
					} else if spanLen < len(spanBuf) {
						if spanLen == 1 {
							spanBuf[0] = firstSpan
						}
						spanBuf[spanLen] = packed
					} else {
						extraSpans = make([]uint64, len(spanBuf)+1, len(spanBuf)*2)
						copy(extraSpans, spanBuf[:])
						extraSpans[len(spanBuf)] = packed
					}
					spanLen++
					var e1, e2 bool
					if mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
						if extraSpans != nil {
							outScratch, e1 = emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, mixedAllProse, mixedAllProse4, outScratch, &benignCache, flushWithTrim)
						} else {
							outScratch, e1 = emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, mixedAllProse, mixedAllProse4, outScratch, &benignCache, flushWithTrim)
						}
						stopped = *stop
					}
					if !stopped && sameBytes >= 12 {
						if extraSpans != nil {
							outScratch, e2 = emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, sameAllProse, sameAllProse4, outScratch, &benignCache, flushWithTrim)
						} else {
							outScratch, e2 = emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, sameAllProse, sameAllProse4, outScratch, &benignCache, flushWithTrim)
						}
						stopped = *stop
					}
					emitted = e1 || e2
					if emitted {
						lineDirty = true
					}
				}
				if !emitted && !stopped && skipSlowDelim && extraSpans == nil && i < n && raw[i] == ' ' {
					canRepeatSkip = true
					groupStart = int(firstSpan >> 32)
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
			endedNL := i < n && raw[i] == '\n'
			hadSpan := groupStart > 0 || !skipSlowDelim
			i = nextPos
			if endedNL {
				if !stopped && !lineDirty && i < n && raw[lineStart] == raw[i] {
					if nextI := skipRepeatedNoOpUnit3464(raw, lineStart, i); nextI > i {
						i = nextI
					}
				}
				lineStart = i
				lineDirty = false
				noOpStart = -1
				noOpToks = 0
			} else if canRepeatSkip {
				if nextI := skipRepeatedNoOpUnit3464(raw, groupStart, nextPos); nextI > nextPos {
					i = nextI
				}
				noOpStart = -1
				noOpToks = 0
			} else if !hadSpan && !stopped && nextPos <= n && start > 0 && !isDelimTokByte3432(raw[start-1]) && raw[nextPos-1] != ' ' {
				if noOpStart < 0 {
					noOpStart = start
					noOpToks = 1
				} else {
					noOpToks++
					if noOpToks == 2 && nextPos-noOpStart <= 64 {
						if nextI := skipRepeatedNoOpUnit3464(raw, noOpStart, nextPos); nextI > nextPos {
							i = nextI
							noOpStart = -1
							noOpToks = 0
						} else {
							noOpStart = start
							noOpToks = 1
						}
					} else if noOpToks > 2 {
						noOpStart = start
						noOpToks = 1
					}
				}
			} else {
				noOpStart = -1
				noOpToks = 0
				if !skipSlowDelim && i < n && !isDelimTokByte3432(raw[i]) {
					i++
				}
			}
			continue
		}

		noOpStart = -1
		noOpToks = 0
		if extraSpans != nil {
			extraSpans = append(extraSpans, packed)
		} else if spanLen == 0 {
			firstSpan = packed
		} else if spanLen < len(spanBuf) {
			if spanLen == 1 {
				spanBuf[0] = firstSpan
			}
			spanBuf[spanLen] = packed
		} else {
			extraSpans = make([]uint64, len(spanBuf)+1, len(spanBuf)*2)
			copy(extraSpans, spanBuf[:])
			extraSpans[len(spanBuf)] = packed
		}
		spanLen++
		mixedBytes += tokLen
		mixedMask |= uint64(1) << delimKind
		if !tokAllProse {
			mixedAllProse = false
		}
		if !tokProse4 {
			mixedAllProse4 = false
		}
		if !tokSimple {
			mixedAllSimple = false
		}

		if sameDelim == delimNone3432 {
			sameDelim = delimKind
			sameStart = spanLen - 1
			sameBytes = tokLen
			sameAllProse = tokAllProse
			sameAllProse4 = tokProse4
			sameAllSimple = tokSimple
		} else if sameDelim == delimKind {
			sameBytes += tokLen
			if !tokAllProse {
				sameAllProse = false
			}
			if !tokProse4 {
				sameAllProse4 = false
			}
			if !tokSimple {
				sameAllSimple = false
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
				var eSame bool
				if sameAllSimple && outSlots != nil && extraSpans == nil && sameBytes <= 4096 &&
					inspectSimpleLowerWordDigitSpansInline3595(raw, spanBuf[sameStart:spanLen], sameBytes, outSlots) {
					eSame = false
				} else if extraSpans != nil {
					outScratch, eSame = emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, sameAllProse, sameAllProse4, outScratch, &benignCache, flushWithTrim)
				} else {
					outScratch, eSame = emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, sameAllProse, sameAllProse4, outScratch, &benignCache, flushWithTrim)
				}
				if eSame {
					lineDirty = true
				}
				stopped = *stop
			}
			sameDelim = delimKind
			sameStart = spanLen - 1
			sameBytes = tokLen
			sameAllProse = tokAllProse
			sameAllProse4 = tokProse4
			sameAllSimple = tokSimple
		}

		if !stopped && extraSpans == nil && spanLen == len(spanBuf) && mixedAllProse4 {
			var tmp [64]string
			for k := 0; k < 64; k++ {
				sp := spanBuf[k]
				tmp[k] = raw[int(sp>>32):int(uint32(sp))]
			}
			if dStream == nil {
				dStream = &prose4Stream3464{}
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
		if !stopped && extraSpans != nil && (dStream == nil || !dStream.active) {
			// Early peek at 128 tokens for large (>32 KiB) heavily non-benign
			// delimited runs (e.g. random_b64ish_words_64k_semi) so Strict
			// opaque_binary_base64 fast-aborts at ~1 KiB instead of buffering
			// and decoding 64 KiB first.
			if len(extraSpans) == 128 && sameStart == 0 && sameBytes >= 512 && n > 32768 && !sameAllProse &&
				trusted != nil && trusted(strictFastAbortEligibleQueryKind, "") {
				outScratch = outScratch[:0]
				for _, sp := range extraSpans {
					outScratch = append(outScratch, raw[int(sp>>32):int(uint32(sp))])
				}
				if shouldEarlyAbortNonBenignBinary3502(outScratch, sameBytes, false) &&
					recordStrictFastAbort3464(trusted, strictBinaryBase64RecordKind, "opaque_binary_base64", n) {
					*stop = true
					stopped = true
					break
				}
			}
			if len(extraSpans) == 1024 && sameStart == 0 && sameBytes >= 4096 && n > 65536 && !sameAllProse && !sameAllSimple &&
				trusted != nil && trusted(strictFastAbortEligibleQueryKind, "") {
				outScratch = outScratch[:0]
				for _, sp := range extraSpans[:256] {
					outScratch = append(outScratch, raw[int(sp>>32):int(uint32(sp))])
				}
				if shouldEarlyAbortLongNonBenignRun3595(outScratch) &&
					recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", n) {
					*stop = true
					stopped = true
					break
				}
			}
			if sameAllSimple || len(extraSpans) > 4096 {
				i = nextPos
				continue
			}
			tok := raw[start:tokEnd]
			if pCollapse == nil {
				pCollapse = &periodicCollapse3502{}
				for k := 0; k < len(extraSpans)-1; k++ {
					sp := extraSpans[k]
					sPos := int(sp >> 32)
					ePos := int(uint32(sp))
					pCollapse.record(sPos, raw[sPos:ePos])
				}
			}
			if nextSkip, pStart, pLen, keepReps, skippedBytes, collapsed := pCollapse.tryCollapse(raw, start, tok); collapsed {
				if mixedBytes+skippedBytes <= maxMultimodalBase64InspectBytes*2 || pCollapse.periodAllBenignWordOrIdent(pStart, pLen) {
					extraSpans = extraSpans[:len(extraSpans)-1]
					spanLen--
					mixedBytes -= tokLen
					sameBytes -= tokLen
					for r := 0; r < keepReps; r++ {
						for k := 0; k < pLen; k++ {
							hi := (pStart + k) & (periodicHistCap3502 - 1)
							sPos := pCollapse.histStart[hi]
							ePos := sPos + len(pCollapse.histTok[hi])
							pk := (uint64(sPos) << 32) | uint64(ePos)
							extraSpans = append(extraSpans, pk)
							spanLen++
							mixedBytes += ePos - sPos
							sameBytes += ePos - sPos
						}
					}
					pCollapse.reset()
					i = nextSkip
					continue
				}
			}
			pCollapse.record(start, tok)
		}
		i = nextPos
	}
	if !stopped && dStream != nil && dStream.active {
		if dStream.hasViolation() {
			var wLen int
			outScratch, wLen = dStream.copyWitness(outScratch[:0])
			if len(outScratch) >= 2 && wLen >= 12 {
				_ = flushWithTrim(outScratch, wLen)
			}
		}
		dStream.reset()
		return
	}
	if !stopped && spanLen > 0 {
		if mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
			if extraSpans != nil {
				outScratch, _ = emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, mixedAllProse, mixedAllProse4, outScratch, &benignCache, flushWithTrim)
			} else {
				outScratch, _ = emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, mixedAllProse, mixedAllProse4, outScratch, &benignCache, flushWithTrim)
			}
			stopped = *stop
		}
		if !stopped && sameBytes >= 12 {
			if extraSpans != nil {
				_, _ = emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, sameAllProse, sameAllProse4, outScratch, &benignCache, flushWithTrim)
			} else {
				_, _ = emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, sameAllProse, sameAllProse4, outScratch, &benignCache, flushWithTrim)
			}
		}
	}
}
