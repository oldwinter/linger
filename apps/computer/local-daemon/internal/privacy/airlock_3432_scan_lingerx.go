package privacy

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
	scanUnifiedDelimitedRuns3464(raw, stop, func(full []string, fullLen int) bool {
		flushWithTrim(full, fullLen)
		return false
	})
}

func scanUnifiedDelimitedRuns3464(raw string, stop *bool, flushWithTrim func([]string, int) bool) {
	if *stop || !containsAnyASCIIByteSIMD3432(raw, ",;|.':\\=&!@#$?^<>") {
		return
	}
	var spanBuf [64]uint64
	spanLen := 0
	var extraSpans []uint64
	var outScratch []string
	var dStream *prose4Stream3464
	var benignCache benignRunCache3464
	mixedBytes := 0
	var mixedMask uint64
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
	lineStart := 0
	lineDirty := false
	noOpStart := -1
	noOpToks := 0

	n := len(raw)
	for i := 0; i < n && !stopped; {
		if dStream != nil && dStream.active {
			if nextPos, repeated := dStream.tryFastRepeat(raw, i, false); repeated {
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
						if !flushWithTrim(outScratch, wLen) {
							lineDirty = true
						}
						stopped = *stop
					}
				}
				dStream.reset()
			}
			var e1, e2 bool
			if !stopped && mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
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
			if e1 || e2 {
				lineDirty = true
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
			noOpStart = -1
			noOpToks = 0
			i++
			if c == '\n' {
				if !stopped && !lineDirty {
					if nextI := skipRepeatedNoOpUnit3464(raw, lineStart, i); nextI > i {
						i = nextI
						chunkStart, chunkEnd = 0, 0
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
		if tokEnd > start+1 && i < n &&
			((tokEnd-1 >= chunkStart && tokEnd-1 < chunkEnd && chunk[tokEnd-1-chunkStart] == '-') ||
				((tokEnd-1 < chunkStart || tokEnd-1 >= chunkEnd) && raw[tokEnd-1] == '-')) &&
			raw[i] == '>' {
			tokEnd--
			i--
		}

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
				if eqEnd-i <= 2 && !(eqEnd-i == 1 && eqEnd < n && raw[eqEnd] == '>') {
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
						_ = flushWithTrim(outScratch, wLen)
						stopped = *stop
					}
				}
				dStream.reset()
			}
			if !stopped && mixedBytes >= 12 && mixedMask&(mixedMask-1) != 0 {
				if extraSpans != nil {
					outScratch, _ = emitUnifiedDelimSpans3432(raw, extraSpans, mixedBytes, mixedAllProse, mixedAllProse4, outScratch, &benignCache, flushWithTrim)
				} else {
					outScratch, _ = emitUnifiedDelimSpans3432(raw, spanBuf[:spanLen], mixedBytes, mixedAllProse, mixedAllProse4, outScratch, &benignCache, flushWithTrim)
				}
				stopped = *stop
			}
			if !stopped && sameBytes >= 12 {
				if extraSpans != nil {
					outScratch, _ = emitUnifiedDelimSpans3432(raw, extraSpans[sameStart:], sameBytes, sameAllProse, sameAllProse4, outScratch, &benignCache, flushWithTrim)
				} else {
					outScratch, _ = emitUnifiedDelimSpans3432(raw, spanBuf[sameStart:spanLen], sameBytes, sameAllProse, sameAllProse4, outScratch, &benignCache, flushWithTrim)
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
			} else if cDelim != ' ' && cDelim != '\t' && cDelim != '-' && cDelim != '<' && cDelim != '>' {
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
				emitted := false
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
			endedNL := i < n && raw[i] == '\n'
			hadSpan := groupStart > 0 || !skipSlowDelim
			i = nextPos
			if endedNL {
				if !stopped && !lineDirty {
					if nextI := skipRepeatedNoOpUnit3464(raw, lineStart, i); nextI > i {
						i = nextI
						chunkStart, chunkEnd = 0, 0
					}
				}
				lineStart = i
				lineDirty = false
				noOpStart = -1
				noOpToks = 0
			} else if canRepeatSkip {
				if nextI := skipRepeatedNoOpUnit3464(raw, groupStart, nextPos); nextI > nextPos {
					i = nextI
					chunkStart, chunkEnd = 0, 0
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
							chunkStart, chunkEnd = 0, 0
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
		} else if spanLen < len(spanBuf) {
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
				var eSame bool
				if extraSpans != nil {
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
