package privacy

import "math/bits"

// Byte classes for the unified single-pass mixed-delimiter short-chunk Base64
// scanner. Stored in compile-time 256-byte const strings so O(1) lookup incurs
// zero allocations and zero runtime.raceread instrumentation under Go -race.
const (
	mcOther3502    byte = 0
	mcAlnum3502    byte = 1 // A-Z, a-z, 0-9
	mcEq3502       byte = 2 // =
	mcB64Sep3502   byte = 3 // +, -, /, _
	mcPunctSep3502 byte = 4 // . : ; | , ! # $ % & * ? @ \ ^ ~ < >
	mcHSpace3502   byte = 5 // ' ', '\t'
	mcNewline3502  byte = 6 // '\r', '\n', '\v', '\f'
)

const mixedChunkByteClass3502 = "" +
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x05\x06\x06\x06\x06\x00\x00" + // 0x00..0x0f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x10..0x1f
	"\x05\x04\x00\x04\x04\x04\x04\x00\x00\x00\x04\x03\x04\x03\x04\x03" + // 0x20..0x2f
	"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x04\x04\x04\x02\x04\x04" + // 0x30..0x3f
	"\x04\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x40..0x4f
	"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00\x04\x00\x04\x03" + // 0x50..0x5f
	"\x00\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x60..0x6f
	"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00\x04\x00\x04\x00" + // 0x70..0x7f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x80..0x8f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x90..0x9f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xa0..0xaf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xb0..0xbf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xc0..0xcf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xd0..0xdf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xe0..0xef
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" // 0xf0..0xff

const (
	mixedDelimPrefilter3502       = "-/_+.:;|,!#$%&*?@\\^~<>="
	maxMixedDelimRunSpans3502     = 128
	mixedDelimCarryoverSpans3502  = 64
	maxMixedDelimRunBytes3502     = 4096
	maxMixedDelimProbes3502       = 128
	maxMixedDelimBenignProbes3502 = 32
	maxMixedDelimDecodedBytes3502 = maxMultimodalBase64InspectBytes
	maxMixedDelimSepRunBytes3502  = 24
	maxMixedDelimLineBreaks3502   = 4

	mixedB64SepKindMask3502   uint32 = (1 << 3) | (1 << 4) | (1 << 5) | (1 << 6)
	mixedPunctSepKindMask3502 uint32 = ^uint32(0x7f)
	mixedNonSpaceKindMask3502 uint32 = mixedB64SepKindMask3502 | mixedPunctSepKindMask3502
)

type mixedDelimRunState3502 struct {
	nonBenignProbes int
	benignProbes    int
	totalDecoded    int
	stopped         bool
	benignCache     benignRunCache3464
	linSpans        [maxMixedDelimRunSpans3502]uint64
	decBuf          [maxMixedDelimRunBytes3502]byte
}

func flushMixedAlnumWindow3502(
	raw string,
	spans []uint64,
	nonBenignLo, nonBenignHi uint64,
	highSuspicion bool,
	hasUpper, hasEq bool,
	hasB64Sep, hasPunctSep bool,
	firstNS int,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
	st *mixedDelimRunState3502,
) bool {
	nSpans := len(spans)
	if st.stopped || nSpans < 2 {
		return false
	}
	runStart := int(spans[0] >> 32)
	runEnd := int(uint32(spans[nSpans-1]))
	if runEnd-runStart < 12 {
		return false
	}
	rawSpan := raw[runStart:runEnd]
	if st.benignCache.contains(rawSpan, 0) {
		return false
	}
	nonBenignCount := bits.OnesCount64(nonBenignLo) + bits.OnesCount64(nonBenignHi)
	firstNonBenign, lastNonBenign := -1, -1
	if nonBenignLo != 0 {
		firstNonBenign = bits.TrailingZeros64(nonBenignLo)
	} else if nonBenignHi != 0 {
		firstNonBenign = 64 + bits.TrailingZeros64(nonBenignHi)
	}
	if nonBenignHi != 0 {
		lastNonBenign = 64 + (63 - bits.LeadingZeros64(nonBenignHi))
	} else if nonBenignLo != 0 {
		lastNonBenign = 63 - bits.LeadingZeros64(nonBenignLo)
	}
	if firstNonBenign < 0 && !hasEq && !highSuspicion && st.benignProbes >= maxMixedDelimBenignProbes3502 {
		return false
	}
	benignCount := nSpans - nonBenignCount
	allLowerNoEq := !hasUpper && !hasEq
	isBenignStructured := !hasEq && !highSuspicion && benignCount*4 >= nSpans*3

	trimEnd := nSpans
	if !hasEq {
		for trimEnd > 2 {
			sp := spans[trimEnd-1]
			tok := raw[int(sp>>32):int(uint32(sp))]
			if len(tok) >= 2 && tok[0] >= 'a' && tok[0] <= 'z' && isOrdinaryProseWord(tok) {
				trimEnd--
				continue
			}
			break
		}
	}
	trimStart := 0
	for trimStart < trimEnd-1 {
		sp := spans[trimStart]
		tok := raw[int(sp>>32):int(uint32(sp))]
		if len(tok) >= 2 && tok[0] >= 'a' && tok[0] <= 'z' && isOrdinaryProseWord(tok) {
			trimStart++
			continue
		}
		break
	}

	slotsBefore := len(*slots)
	nonBenignBefore := st.nonBenignProbes
	chargedBenign, chargedNonBenign := false, false
	var tried [28]uint64
	triedN := 0
	tryRangeBenign := func(sIdx, eIdx int, benign bool) bool {
		if sIdx < 0 || eIdx > nSpans || eIdx-sIdx < 2 || st.stopped {
			return false
		}
		key := (uint64(sIdx) << 32) | uint64(eIdx)
		for t := 0; t < triedN; t++ {
			if tried[t] == key {
				return false
			}
		}
		if triedN < len(tried) {
			tried[triedN] = key
			triedN++
		}
		return inspectMixedAlnumRange3502(
			raw, spans, sIdx, eIdx, allLowerNoEq, benign, depth, trusted, slots, st, &chargedBenign, &chargedNonBenign,
		)
	}
	tryRange := func(sIdx, eIdx int) bool {
		return tryRangeBenign(sIdx, eIdx, isBenignStructured)
	}

	hit := tryRange(0, nSpans)
	if !hit && trimEnd < nSpans && tryRange(0, trimEnd) {
		hit = true
	}
	if !hit && trimStart > 0 {
		if tryRange(trimStart, trimEnd) ||
			(trimEnd < nSpans && tryRange(trimStart, nSpans)) ||
			(!isBenignStructured && trimStart > 1 && tryRange(trimStart-1, trimEnd)) {
			hit = true
		}
	}
	// Tight non-benign subranges ALWAYS probe with benign=false so benign
	// prefix tokens (Item000..ItemNNN) never throttle or exhaust budgets for
	// trailing or boundary-straddling non-benign secrets. Probe the widest
	// matching-width short-chunk bounds (sStart..sEnd) FIRST so trailing benign
	// Base64 tail chunks (e.g. "OD"+"k" on raw width-2 SSN) are never truncated
	// by an earlier shorter valid-UTF-8 subrange match.
	if !hit && firstNonBenign >= 0 && !st.stopped {
		nbEnd := lastNonBenign + 1
		w := int(uint32(spans[firstNonBenign])) - int(spans[firstNonBenign]>>32)
		if firstNonBenign == lastNonBenign && firstNonBenign > 0 {
			if prevW := int(uint32(spans[firstNonBenign-1])) - int(spans[firstNonBenign-1]>>32); prevW > w && prevW <= 6 {
				w = prevW
			}
		}
		if w >= 2 && w <= 6 {
			sStart := firstNonBenign
			for sStart > 0 && firstNonBenign-sStart < 16 {
				prevLen := int(uint32(spans[sStart-1])) - int(spans[sStart-1]>>32)
				if prevLen != w {
					break
				}
				sStart--
			}
			sEnd := nbEnd
			lastLen := int(uint32(spans[nbEnd-1])) - int(spans[nbEnd-1]>>32)
			if lastLen == w {
				for sEnd < nSpans && sEnd-nbEnd < 32 {
					nextLen := int(uint32(spans[sEnd])) - int(spans[sEnd]>>32)
					if nextLen != w {
						if nextLen >= 1 && nextLen < w {
							sEnd++
						}
						break
					}
					sEnd++
				}
			}
			if sEnd-sStart >= 2 && (sStart < firstNonBenign || sEnd > nbEnd) {
				if tryRangeBenign(sStart, sEnd, false) ||
					(sStart > 0 && tryRangeBenign(sStart-1, sEnd, false)) ||
					(sEnd > nbEnd && tryRangeBenign(firstNonBenign, sEnd, false)) ||
					(sEnd > nbEnd && firstNonBenign > 0 && tryRangeBenign(firstNonBenign-1, sEnd, false)) ||
					(sEnd > nbEnd && firstNonBenign > 1 && tryRangeBenign(firstNonBenign-2, sEnd, false)) ||
					(sEnd < trimEnd && tryRangeBenign(sStart, trimEnd, false)) {
					hit = true
				}
			}
		}
		if !hit && !st.stopped && nonBenignCount >= 2 && (firstNonBenign > 0 || lastNonBenign < nSpans-1) {
			if tryRangeBenign(firstNonBenign, nbEnd, false) ||
				(firstNonBenign > 0 && tryRangeBenign(firstNonBenign-1, nbEnd, false)) ||
				(nbEnd < nSpans && tryRangeBenign(firstNonBenign, nbEnd+1, false)) ||
				(firstNonBenign > 1 && tryRangeBenign(firstNonBenign-2, nbEnd, false)) ||
				(firstNonBenign > 0 && nbEnd < nSpans && tryRangeBenign(firstNonBenign-1, nbEnd+1, false)) {
				hit = true
			}
		}
		if !hit && !st.stopped && firstNonBenign > 0 && trimEnd-firstNonBenign >= 2 {
			if tryRangeBenign(firstNonBenign, trimEnd, false) ||
				tryRangeBenign(firstNonBenign-1, trimEnd, false) ||
				(firstNonBenign > 1 && tryRangeBenign(firstNonBenign-2, trimEnd, false)) {
				hit = true
			}
		}
	}
	if !hit && !isBenignStructured && firstNS >= 0 {
		if tryRange(firstNS, trimEnd) ||
			(trimEnd < nSpans && tryRange(firstNS, nSpans)) ||
			(firstNS+1 < trimEnd-1 && tryRange(firstNS+1, trimEnd)) {
			hit = true
		}
	}
	if !hit && !isBenignStructured && !allLowerNoEq && !st.stopped {
		lim := min(nSpans-2, 4)
		for k := 1; k <= lim; k++ {
			if tryRange(k, trimEnd) {
				hit = true
				break
			}
		}
	}
	if !hit && !st.stopped && hasB64Sep && hasPunctSep && !allLowerNoEq {
		if probeMixedKeepB64Sep3502(
			raw, runStart, runEnd, hasEq, isBenignStructured, depth, trusted, slots, st, &chargedBenign, &chargedNonBenign,
		) {
			hit = true
		}
	}
	if !hit && !st.stopped && len(*slots) == slotsBefore && st.nonBenignProbes == nonBenignBefore {
		st.benignCache.record(rawSpan, 0)
	}
	return hit || len(*slots) != slotsBefore || st.stopped
}

func maybeFlushMixedChecked3595(
	raw string, spanBuf *[maxMixedDelimRunSpans3502]uint64, s0, s1, s2, s3 uint64, halfBase, count, totalBytes int,
	nonBenignLo, nonBenignHi, classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi uint64,
	upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi uint64, sepMaskLo, sepMaskHi uint32,
	hasEq, benignBudgetDone bool, depth int, trusted opaqueTokenChecker, slots *[]textSlot, state **mixedDelimRunState3502,
) (hit, stopped, budgetDone bool) {
	budgetDone = benignBudgetDone
	if count < 2 || totalBytes < 12 {
		return false, false, budgetDone
	}
	sepMask := sepMaskLo | sepMaskHi
	if (multiMixedLo|multiMixedHi) == 0 && (sepMask&(sepMask-1)) == 0 {
		return false, false, budgetDone
	}
	hasNB, highSusp := isMixedWindowSuspicious3595(nonBenignLo, nonBenignHi, classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi)
	if !hasEq && !hasNB && !highSusp {
		if benignBudgetDone {
			return false, false, budgetDone
		}
		if (upperLo | upperHi) == 0 {
			firstSpan, secondSpan := s0, s1
			if halfBase != 0 || count > 4 {
				firstSpan = spanBuf[halfBase]
				secondSpan = spanBuf[(halfBase+1)&(maxMixedDelimRunSpans3502-1)]
			}
			if isBenignAllLowerMixedNoHitFast3668(raw, firstSpan, secondSpan) {
				return false, false, budgetDone
			}
		}
	}
	hit, stopped = maybeFlushMixedWindow3502(raw, spanBuf, s0, s1, s2, s3, halfBase, count, totalBytes,
		nonBenignLo, nonBenignHi, highSusp, upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi,
		sepMaskLo, sepMaskHi, hasEq, depth, trusted, slots, state)
	if *state != nil && (*state).benignProbes >= maxMixedDelimBenignProbes3502 {
		budgetDone = true
	}
	return hit, stopped, budgetDone
}

func scanMixedAlnumShortChunkRuns3502(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if len(raw) < 14 || (len(raw) < byteMaskMinBytes3668 && !containsAnyASCIIByteSIMD3432(raw, mixedDelimPrefilter3502)) {
		return
	}
	if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
		return
	}

	var state *mixedDelimRunState3502
	var spanBuf [maxMixedDelimRunSpans3502]uint64
	var s0, s1, s2, s3 uint64
	halfBase := 0
	count, bytesLo, bytesHi := 0, 0, 0
	var nonBenignLo, nonBenignHi uint64
	var upperLo, upperHi uint64
	var nonSpaceSepLo, nonSpaceSepHi uint64
	var multiMixedLo, multiMixedHi uint64
	var classSwitchLo, classSwitchHi uint64
	var singleCharLo, singleCharHi uint64
	var shortTokLo, shortTokHi uint64
	var prevTokClass uint8
	var sepMaskLo, sepMaskHi uint32
	hasPendingSep := false
	var pendingKindMask uint32
	pendingMultiMixed := false
	stopped := false
	benignBudgetDone := false
	capFlushes := 0
	lineStart := 0
	lineDirty := false
	noOpUnitStart := -1
	noOpResets := 0
	n := len(raw)

	for i := 0; i < n && !stopped; {
		c := raw[i]
		if count == 0 {
			if c == '/' {
				if nextI := skipBenignLowerSlashLineMixed3595(raw, i); nextI > i {
					i, lineStart, lineDirty, noOpUnitStart, noOpResets = nextI, nextI, false, -1, 0
					continue
				}
			} else if i == lineStart && c >= 'a' && c <= 'z' {
				if nextI := skipSingleSepSnakeKVLinesMixed3668(raw, i); nextI > i {
					i, lineStart, lineDirty, noOpUnitStart, noOpResets = nextI, nextI, false, -1, 0
					continue
				}
			}
		}
		if mixedChunkByteClass3502[c] != mcAlnum3502 {
			if count > 0 {
				if count >= 2 && bytesLo+bytesHi >= 12 &&
					(!benignBudgetDone || (nonBenignLo|nonBenignHi|classSwitchLo|classSwitchHi|singleCharLo|singleCharHi|shortTokLo|shortTokHi) != 0) {
					var hit bool
					hit, stopped, benignBudgetDone = maybeFlushMixedChecked3595(
						raw, &spanBuf, s0, s1, s2, s3, halfBase, count, bytesLo+bytesHi,
						nonBenignLo, nonBenignHi, classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi,
						upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi, sepMaskLo, sepMaskHi,
						false, benignBudgetDone, depth, trusted, slots, &state,
					)
					if hit {
						lineDirty = true
					}
				}
				halfBase, count, bytesLo, bytesHi, nonBenignLo, nonBenignHi = 0, 0, 0, 0, 0, 0
				upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi = 0, 0, 0, 0, 0, 0
				classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi = 0, 0, 0, 0, 0, 0
				prevTokClass, sepMaskLo, sepMaskHi, hasPendingSep = 0, 0, 0, false
			}
			i++
			if c == '\n' {
				if !stopped && !lineDirty && i < n && raw[lineStart] == raw[i] {
					if nextI := skipRepeatedNoOpUnit3464(raw, lineStart, i); nextI > i {
						i = nextI
					}
				}
				lineStart = i
				lineDirty = false
				noOpUnitStart, noOpResets = -1, 0
			}
			continue
		}

		// Scan alphanumeric token via tight sequential byte loops (zero
		// table lookups and zero switch dispatch inside ordinary words and
		// Word+Digits identifiers) while computing benign status inline.
		start := i
		tokHasUpper := false
		tokBenign := false
		var tokClass uint8
		if c >= 'a' && c <= 'z' {
			i++
			for i < n && raw[i] >= 'a' && raw[i] <= 'z' {
				i++
			}
			if i >= n || mixedChunkByteClass3502[raw[i]] != mcAlnum3502 {
				tokBenign = i-start <= 64
				tokClass = 1
			} else if raw[i] >= '0' && raw[i] <= '9' {
				alphaLen := i - start
				dStart := i
				for i < n && raw[i] >= '0' && raw[i] <= '9' {
					i++
				}
				if i >= n || mixedChunkByteClass3502[raw[i]] != mcAlnum3502 {
					digLen := i - dStart
					tokBenign = alphaLen <= 16 && digLen <= 4
					tokClass = 6
				} else {
					tokClass = 5
					for i < n && mixedChunkByteClass3502[raw[i]] == mcAlnum3502 {
						if raw[i] >= 'A' && raw[i] <= 'Z' {
							tokHasUpper = true
						}
						i++
					}
				}
			} else {
				tokClass = 5
				for i < n && mixedChunkByteClass3502[raw[i]] == mcAlnum3502 {
					if raw[i] >= 'A' && raw[i] <= 'Z' {
						tokHasUpper = true
					}
					i++
				}
			}
		} else if c >= 'A' && c <= 'Z' {
			tokHasUpper = true
			i++
			if i < n && raw[i] >= 'a' && raw[i] <= 'z' {
				i++
				for i < n && raw[i] >= 'a' && raw[i] <= 'z' {
					i++
				}
				if i >= n || mixedChunkByteClass3502[raw[i]] != mcAlnum3502 {
					tokBenign = i-start <= 64
					tokClass = 2
				} else if raw[i] >= '0' && raw[i] <= '9' {
					alphaLen := i - start
					dStart := i
					for i < n && raw[i] >= '0' && raw[i] <= '9' {
						i++
					}
					if i >= n || mixedChunkByteClass3502[raw[i]] != mcAlnum3502 {
						tokBenign = alphaLen <= 16 && i-dStart <= 4
						tokClass = 7
					} else {
						tokClass = 5
						for i < n && mixedChunkByteClass3502[raw[i]] == mcAlnum3502 {
							i++
						}
					}
				} else {
					tokClass = 5
					for i < n && mixedChunkByteClass3502[raw[i]] == mcAlnum3502 {
						i++
					}
				}
			} else if i < n && raw[i] >= 'A' && raw[i] <= 'Z' {
				i++
				for i < n && raw[i] >= 'A' && raw[i] <= 'Z' {
					i++
				}
				if i >= n || mixedChunkByteClass3502[raw[i]] != mcAlnum3502 {
					tokBenign = i-start <= 16
					tokClass = 3
				} else {
					tokClass = 5
					for i < n && mixedChunkByteClass3502[raw[i]] == mcAlnum3502 {
						i++
					}
				}
			} else if i >= n || mixedChunkByteClass3502[raw[i]] != mcAlnum3502 {
				tokBenign = true
				tokClass = 3
			} else {
				tokClass = 5
				for i < n && mixedChunkByteClass3502[raw[i]] == mcAlnum3502 {
					i++
				}
			}
		} else {
			i++
			for i < n && raw[i] >= '0' && raw[i] <= '9' {
				i++
			}
			if i >= n || mixedChunkByteClass3502[raw[i]] != mcAlnum3502 {
				tokBenign = i-start <= 64
				tokClass = 4
			} else {
				tokClass = 5
				for i < n && mixedChunkByteClass3502[raw[i]] == mcAlnum3502 {
					if raw[i] >= 'A' && raw[i] <= 'Z' {
						tokHasUpper = true
					}
					i++
				}
				// ISO-8601 day-hour ("30T10") and sec-Z ("00Z") stay in class 4
				// so timestamped logs do not look like char-class-split Base64.
				if tLen := i - start; (tLen == 5 && raw[start+2] == 'T' &&
					raw[start] <= '3' && raw[start+1] >= '0' && raw[start+1] <= '9' &&
					raw[start+3] >= '0' && raw[start+3] <= '2' && raw[start+4] >= '0' && raw[start+4] <= '9') ||
					(tLen == 3 && (raw[start+2] == 'Z' || raw[start+2] == 'z') &&
						raw[start] >= '0' && raw[start] <= '5' && raw[start+1] >= '0' && raw[start+1] <= '9') {
					tokClass = 4
					tokBenign = true
				}
			}
		}

		tokEnd := i
		tokHasPad := false
		if i < n && raw[i] == '=' {
			eqEnd := i
			for eqEnd < n && raw[eqEnd] == '=' {
				eqEnd++
			}
			eqSepNext := eqEnd < n && (raw[eqEnd] == '\n' || raw[eqEnd] == '\r')
			curSepMask := sepMaskLo | sepMaskHi
			if hasPendingSep {
				curSepMask |= pendingKindMask
			}
			if eqEnd-i <= 2 && (eqEnd >= n || mixedChunkByteClass3502[raw[eqEnd]] != mcAlnum3502) &&
				!(eqSepNext && (count == 0 || (curSepMask&(1<<14)) != 0)) {
				tokEnd, i, tokHasPad = eqEnd, eqEnd, true
				tokBenign = false
			}
		}

		tokLen := tokEnd - start
		if tokLen > 64 {
			if count >= 2 && bytesLo+bytesHi >= 12 &&
				(!benignBudgetDone || (nonBenignLo|nonBenignHi|classSwitchLo|classSwitchHi|singleCharLo|singleCharHi|shortTokLo|shortTokHi) != 0) {
				var hit bool
				hit, stopped, benignBudgetDone = maybeFlushMixedChecked3595(
					raw, &spanBuf, s0, s1, s2, s3, halfBase, count, bytesLo+bytesHi,
					nonBenignLo, nonBenignHi, classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi,
					upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi, sepMaskLo, sepMaskHi,
					false, benignBudgetDone, depth, trusted, slots, &state,
				)
				if hit {
					lineDirty = true
				}
			}
			halfBase, count, bytesLo, bytesHi, nonBenignLo, nonBenignHi = 0, 0, 0, 0, 0, 0
			upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi = 0, 0, 0, 0, 0, 0
			classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi = 0, 0, 0, 0, 0, 0
			prevTokClass, sepMaskLo, sepMaskHi, hasPendingSep = 0, 0, 0, false
			continue
		}

		// Capacity flush: flush the full window (skipping 100%-benign flushes
		// in O(1) after benignProbes exhaustion) and carry over the trailing
		// 64 tokens via zero-copy half toggle.
		if count >= maxMixedDelimRunSpans3502 || bytesLo+bytesHi+tokLen > maxMixedDelimRunBytes3502 {
			hasNB, highSusp := isMixedWindowSuspicious3595(nonBenignLo, nonBenignHi, classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi)
			var flushedHit bool
			flushedHit, stopped, benignBudgetDone = maybeFlushMixedChecked3595(
				raw, &spanBuf, s0, s1, s2, s3, halfBase, count, bytesLo+bytesHi,
				nonBenignLo, nonBenignHi, classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi,
				upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi, sepMaskLo, sepMaskHi,
				false, benignBudgetDone, depth, trusted, slots, &state,
			)
			if flushedHit {
				lineDirty = true
			}
			if stopped {
				break
			}
			if !flushedHit && !hasNB && !highSusp {
				capFlushes++
				if capFlushes <= 64 && (capFlushes&(capFlushes-1)) == 0 {
					savedStart := int(s0 >> 32)
					if halfBase != 0 || count > 4 {
						savedStart = int(spanBuf[halfBase] >> 32)
					}
					if nextSkip := skipRepeatedMixedRun3502(raw, savedStart, start); nextSkip > start {
						halfBase, count, bytesLo, bytesHi = 0, 0, 0, 0
						nonBenignLo, nonBenignHi, upperLo, upperHi = 0, 0, 0, 0
						nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi = 0, 0, 0, 0
						classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi = 0, 0, 0, 0, 0, 0
						prevTokClass, sepMaskLo, sepMaskHi, hasPendingSep = 0, 0, 0, false
						i = nextSkip
						continue
					}
				}
			}
			if count == maxMixedDelimRunSpans3502 && bytesHi+tokLen <= maxMixedDelimRunBytes3502 {
				halfBase ^= mixedDelimCarryoverSpans3502
				count = mixedDelimCarryoverSpans3502
				bytesLo, bytesHi = bytesHi, 0
				nonBenignLo, nonBenignHi = nonBenignHi, 0
				upperLo, upperHi = upperHi, 0
				nonSpaceSepLo, nonSpaceSepHi = nonSpaceSepHi, 0
				multiMixedLo, multiMixedHi = multiMixedHi, 0
				classSwitchLo, classSwitchHi = classSwitchHi, 0
				singleCharLo, singleCharHi = singleCharHi, 0
				shortTokLo, shortTokHi = shortTokHi, 0
				sepMaskLo, sepMaskHi = sepMaskHi, 0
			} else {
				if halfBase == 0 && count <= 4 {
					spanBuf[0], spanBuf[1], spanBuf[2], spanBuf[3] = s0, s1, s2, s3
				}
				if halfBase != 0 {
					var tmp [maxMixedDelimRunSpans3502]uint64
					n0 := min(count, mixedDelimCarryoverSpans3502)
					copy(tmp[:n0], spanBuf[halfBase:halfBase+n0])
					if count > mixedDelimCarryoverSpans3502 {
						copy(tmp[mixedDelimCarryoverSpans3502:count], spanBuf[:count-mixedDelimCarryoverSpans3502])
					}
					copy(spanBuf[:count], tmp[:count])
					halfBase = 0
				}
				active := spanBuf[:min(count, len(spanBuf))]
				drop := min(max(1, len(active)-mixedDelimCarryoverSpans3502), len(active))
				remBytes := 0
				for _, sp := range active[drop:] {
					remBytes += int(uint32(sp)) - int(sp>>32)
				}
				for _, sp := range active[drop:] {
					if remBytes <= maxMixedDelimRunBytes3502/2 && remBytes+tokLen <= maxMixedDelimRunBytes3502 {
						break
					}
					remBytes -= int(uint32(sp)) - int(sp>>32)
					drop++
				}
				keep := len(active) - drop
				if keep <= 0 {
					halfBase, count, bytesLo, bytesHi = 0, 0, 0, 0
					nonBenignLo, nonBenignHi, upperLo, upperHi = 0, 0, 0, 0
					nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi = 0, 0, 0, 0
					classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi = 0, 0, 0, 0, 0, 0
					prevTokClass, sepMaskLo, sepMaskHi, hasPendingSep = 0, 0, 0, false
				} else {
					copy(spanBuf[:keep], spanBuf[drop:count])
					if keep <= 4 {
						s0, s1, s2, s3 = spanBuf[0], spanBuf[1], spanBuf[2], spanBuf[3]
					}
					d := uint(drop)
					nonBenignLo, nonBenignHi = shiftRight128(nonBenignLo, nonBenignHi, d)
					upperLo, upperHi = shiftRight128(upperLo, upperHi, d)
					nonSpaceSepLo, nonSpaceSepHi = shiftRight128(nonSpaceSepLo, nonSpaceSepHi, d)
					multiMixedLo, multiMixedHi = shiftRight128(multiMixedLo, multiMixedHi, d)
					classSwitchLo, classSwitchHi = shiftRight128(classSwitchLo, classSwitchHi, d)
					singleCharLo, singleCharHi = shiftRight128(singleCharLo, singleCharHi, d)
					shortTokLo, shortTokHi = shiftRight128(shortTokLo, shortTokHi, d)
					count = keep
					bytesLo, bytesHi = remBytes, 0
					sepMaskLo, sepMaskHi = recomputeMixedSepKindMask3502(raw, spanBuf[:keep]), 0
				}
			}
		}

		// Commit the pending separator connecting token count-1 to this token.
		if count > 0 && hasPendingSep {
			prevIdx := count - 1
			hasNS := (pendingKindMask & mixedNonSpaceKindMask3502) != 0
			if prevIdx < 64 {
				bit := uint64(1) << uint(prevIdx)
				sepMaskLo |= pendingKindMask
				if hasNS {
					nonSpaceSepLo |= bit
				}
				if pendingMultiMixed {
					multiMixedLo |= bit
				}
			} else {
				bit := uint64(1) << uint(prevIdx-64)
				sepMaskHi |= pendingKindMask
				if hasNS {
					nonSpaceSepHi |= bit
				}
				if pendingMultiMixed {
					multiMixedHi |= bit
				}
			}
		}

		if !tokBenign && !tokHasPad {
			tokBenign = isMixedChunkBenignToken3502(raw[start:tokEnd])
		}

		packed := (uint64(start) << 32) | uint64(tokEnd)
		if halfBase == 0 && count <= 4 {
			switch count {
			case 0:
				s0 = packed
			case 1:
				s1 = packed
			case 2:
				s2 = packed
			case 3:
				s3 = packed
			default:
				spanBuf[0], spanBuf[1], spanBuf[2], spanBuf[3] = s0, s1, s2, s3
				spanBuf[4] = packed
			}
		} else {
			spanBuf[(halfBase+count)&(maxMixedDelimRunSpans3502-1)] = packed
		}
		isClassSwitch := count > 0 && tokClass != prevTokClass &&
			tokClass >= 1 && tokClass <= 4 && prevTokClass >= 1 && prevTokClass <= 4 &&
			(tokClass == 3 || prevTokClass == 3)
		prevTokClass = tokClass
		isSingleChar := tokLen == 1
		isShortTok := tokLen <= 2 && tokClass != 4
		if count < 64 {
			bit := uint64(1) << uint(count)
			bytesLo += tokLen
			if !tokBenign {
				nonBenignLo |= bit
			}
			if tokHasUpper {
				upperLo |= bit
			}
			if isClassSwitch {
				classSwitchLo |= bit
			}
			if isSingleChar {
				singleCharLo |= bit
			}
			if isShortTok {
				shortTokLo |= bit
			}
		} else {
			bit := uint64(1) << uint(count-64)
			bytesHi += tokLen
			if !tokBenign {
				nonBenignHi |= bit
			}
			if tokHasUpper {
				upperHi |= bit
			}
			if isClassSwitch {
				classSwitchHi |= bit
			}
			if isSingleChar {
				singleCharHi |= bit
			}
			if isShortTok {
				shortTokHi |= bit
			}
		}
		count++

		if tokHasPad {
			var hit bool
			hit, stopped, benignBudgetDone = maybeFlushMixedChecked3595(
				raw, &spanBuf, s0, s1, s2, s3, halfBase, count, bytesLo+bytesHi,
				nonBenignLo, nonBenignHi, classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi,
				upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi, sepMaskLo, sepMaskHi,
				true, benignBudgetDone, depth, trusted, slots, &state,
			)
			if hit {
				lineDirty = true
				noOpUnitStart, noOpResets = -1, 0
			}
			halfBase, count, bytesLo, bytesHi, nonBenignLo, nonBenignHi = 0, 0, 0, 0, 0, 0
			upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi = 0, 0, 0, 0, 0, 0
			classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi = 0, 0, 0, 0, 0, 0
			prevTokClass, sepMaskLo, sepMaskHi, hasPendingSep = 0, 0, 0, false
			continue
		}

		// Fast paths for common 1-byte ('_', '/', '-', '.', ' '), newline-
		// wrapped punctuation separators ("\n.\n", "\n:\n", "\n|\n", "\r\n.\r\n"),
		// and guaranteed run-terminating bare "\n" / " = " boundaries.
		if i+1 < n {
			sc0 := raw[i]
			if sc0 == '\n' {
				if i+3 < n && raw[i+2] == '\n' && mixedChunkByteClass3502[raw[i+3]] == mcAlnum3502 {
					pCls := mixedChunkByteClass3502[raw[i+1]]
					if pCls == mcPunctSep3502 || pCls == mcB64Sep3502 {
						hasPendingSep = true
						pendingKindMask = (1 << 2) | (uint32(1) << mixedSepBitIdx3502[raw[i+1]])
						pendingMultiMixed = true
						i += 3
						continue
					}
				} else if mixedChunkByteClass3502[raw[i+1]] == mcAlnum3502 {
					if count >= 2 && bytesLo+bytesHi >= 12 &&
						(!benignBudgetDone || (nonBenignLo|nonBenignHi|classSwitchLo|classSwitchHi|singleCharLo|singleCharHi|shortTokLo|shortTokHi) != 0) {
						var hit bool
						hit, stopped, benignBudgetDone = maybeFlushMixedChecked3595(
							raw, &spanBuf, s0, s1, s2, s3, halfBase, count, bytesLo+bytesHi,
							nonBenignLo, nonBenignHi, classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi,
							upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi, sepMaskLo, sepMaskHi,
							false, benignBudgetDone, depth, trusted, slots, &state,
						)
						if hit {
							lineDirty = true
						}
					}
					halfBase, count, bytesLo, bytesHi, nonBenignLo, nonBenignHi = 0, 0, 0, 0, 0, 0
					upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi = 0, 0, 0, 0, 0, 0
					classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi = 0, 0, 0, 0, 0, 0
					prevTokClass, sepMaskLo, sepMaskHi, hasPendingSep = 0, 0, 0, false
					i++
					if !stopped && !lineDirty && raw[lineStart] == raw[i] {
						if nextI := skipRepeatedNoOpUnit3464(raw, lineStart, i); nextI > i {
							i = nextI
						}
					}
					lineStart = i
					lineDirty = false
					continue
				}
			} else if sc0 == '\r' {
				if i+5 < n && raw[i+1] == '\n' && raw[i+3] == '\r' && raw[i+4] == '\n' &&
					mixedChunkByteClass3502[raw[i+5]] == mcAlnum3502 {
					pCls := mixedChunkByteClass3502[raw[i+2]]
					if pCls == mcPunctSep3502 || pCls == mcB64Sep3502 {
						hasPendingSep = true
						pendingKindMask = (1 << 2) | (uint32(1) << mixedSepBitIdx3502[raw[i+2]])
						pendingMultiMixed = true
						i += 5
						continue
					}
				}
			} else if sc0 == ' ' && i+3 < n && raw[i+1] == '=' && raw[i+2] == ' ' &&
				mixedChunkByteClass3502[raw[i+3]] == mcAlnum3502 {
				if count >= 2 && bytesLo+bytesHi >= 12 &&
					(!benignBudgetDone || (nonBenignLo|nonBenignHi|classSwitchLo|classSwitchHi|singleCharLo|singleCharHi|shortTokLo|shortTokHi) != 0) {
					var hit bool
					hit, stopped, benignBudgetDone = maybeFlushMixedChecked3595(
						raw, &spanBuf, s0, s1, s2, s3, halfBase, count, bytesLo+bytesHi,
						nonBenignLo, nonBenignHi, classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi,
						upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi, sepMaskLo, sepMaskHi,
						false, benignBudgetDone, depth, trusted, slots, &state,
					)
					if hit {
						lineDirty = true
					}
				}
				halfBase, count, bytesLo, bytesHi, nonBenignLo, nonBenignHi = 0, 0, 0, 0, 0, 0
				upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi = 0, 0, 0, 0, 0, 0
				classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi = 0, 0, 0, 0, 0, 0
				prevTokClass, sepMaskLo, sepMaskHi, hasPendingSep = 0, 0, 0, false
				i += 3
				continue
			} else {
				cls0 := mixedChunkByteClass3502[sc0]
				if (cls0 == mcB64Sep3502 || cls0 == mcPunctSep3502 || cls0 == mcHSpace3502) &&
					mixedChunkByteClass3502[raw[i+1]] == mcAlnum3502 {
					hasPendingSep = true
					pendingKindMask = uint32(1) << mixedSepBitIdx3502[sc0]
					pendingMultiMixed = false
					i++
					continue
				}
				if cls0 == mcOther3502 {
					flushedHit := false
					if count >= 2 && bytesLo+bytesHi >= 12 &&
						(!benignBudgetDone || (nonBenignLo|nonBenignHi|classSwitchLo|classSwitchHi|singleCharLo|singleCharHi|shortTokLo|shortTokHi) != 0) {
						flushedHit, stopped, benignBudgetDone = maybeFlushMixedChecked3595(
							raw, &spanBuf, s0, s1, s2, s3, halfBase, count, bytesLo+bytesHi,
							nonBenignLo, nonBenignHi, classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi,
							upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi, sepMaskLo, sepMaskHi,
							false, benignBudgetDone, depth, trusted, slots, &state,
						)
						if flushedHit {
							lineDirty = true
						}
					}
					halfBase, count, bytesLo, bytesHi, nonBenignLo, nonBenignHi = 0, 0, 0, 0, 0, 0
					upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi = 0, 0, 0, 0, 0, 0
					classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi = 0, 0, 0, 0, 0, 0
					prevTokClass, sepMaskLo, sepMaskHi, hasPendingSep = 0, 0, 0, false
					i++
					if flushedHit || stopped {
						noOpUnitStart, noOpResets = -1, 0
					} else if noOpUnitStart >= 0 && i-noOpUnitStart <= 256 && i < n && raw[noOpUnitStart] == raw[i] {
						if nextI := skipRepeatedNoOpUnit3464(raw, noOpUnitStart, i); nextI > i {
							i = nextI
							noOpUnitStart, noOpResets = i, 0
						} else if noOpResets++; noOpResets >= 8 {
							noOpUnitStart, noOpResets = i, 0
						}
					} else if noOpUnitStart < 0 || noOpResets >= 8 || i-noOpUnitStart > 256 {
						noOpUnitStart, noOpResets = i, 0
					} else {
						noOpResets++
					}
					continue
				}
			}
		}

		// Scan a short bounded separator run drawn from ASCII whitespace
		// (including CRLF/LF before and after punctuation), delimiter
		// punctuation, and Base64 separator symbols.
		sepStart, sepEnd := i, i
		var localClassMask uint8
		var localKindMask uint32
		lineBreaks := 0
		sepValid := true
		for sepEnd < n && sepEnd-sepStart < maxMixedDelimSepRunBytes3502 {
			sc := raw[sepEnd]
			sCls := mixedChunkByteClass3502[sc]
			if sCls == mcAlnum3502 {
				break
			}
			if sCls == mcOther3502 {
				sepValid = false
				break
			}
			if sCls == mcEq3502 {
				hasCtx := (localClassMask & ((1 << mcNewline3502) | (1 << mcPunctSep3502))) != 0
				if !hasCtx {
					k := sepEnd + 1
					for k < n && k-sepEnd < 4 && raw[k] == '=' {
						k++
					}
					if k < n {
						nextCls := mixedChunkByteClass3502[raw[k]]
						hasCtx = nextCls == mcNewline3502 || nextCls == mcPunctSep3502
					}
				}
				if !hasCtx {
					sepValid = false
					break
				}
				localClassMask |= 1 << mcPunctSep3502
				localKindMask |= uint32(1) << mixedSepBitIdx3502[sc]
				sepEnd++
				continue
			}
			if sCls == mcNewline3502 {
				if sc != '\r' || sepEnd+1 >= n || raw[sepEnd+1] != '\n' {
					lineBreaks++
					if lineBreaks > maxMixedDelimLineBreaks3502 {
						sepValid = false
						break
					}
				}
			}
			localClassMask |= 1 << sCls
			localKindMask |= uint32(1) << mixedSepBitIdx3502[sc]
			sepEnd++
		}
		sepLen := sepEnd - sepStart
		if !sepValid || sepLen == 0 || sepEnd >= n || mixedChunkByteClass3502[raw[sepEnd]] != mcAlnum3502 ||
			(lineBreaks > 0 && (localClassMask&((1<<mcB64Sep3502)|(1<<mcPunctSep3502))) == 0) {
			flushedHit := false
			if count >= 2 && bytesLo+bytesHi >= 12 &&
				(!benignBudgetDone || (nonBenignLo|nonBenignHi|classSwitchLo|classSwitchHi|singleCharLo|singleCharHi|shortTokLo|shortTokHi) != 0) {
				flushedHit, stopped, benignBudgetDone = maybeFlushMixedChecked3595(
					raw, &spanBuf, s0, s1, s2, s3, halfBase, count, bytesLo+bytesHi,
					nonBenignLo, nonBenignHi, classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi,
					upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi, sepMaskLo, sepMaskHi,
					false, benignBudgetDone, depth, trusted, slots, &state,
				)
				if flushedHit {
					lineDirty = true
				}
			}
			halfBase, count, bytesLo, bytesHi, nonBenignLo, nonBenignHi = 0, 0, 0, 0, 0, 0
			upperLo, upperHi, nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi = 0, 0, 0, 0, 0, 0
			classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi = 0, 0, 0, 0, 0, 0
			prevTokClass, sepMaskLo, sepMaskHi, hasPendingSep = 0, 0, 0, false
			if i < n && raw[i] != '\n' {
				i++
				if flushedHit || stopped {
					noOpUnitStart, noOpResets = -1, 0
				} else if noOpUnitStart >= 0 && i-noOpUnitStart <= 256 && i < n && raw[noOpUnitStart] == raw[i] {
					if nextI := skipRepeatedNoOpUnit3464(raw, noOpUnitStart, i); nextI > i {
						i = nextI
						noOpUnitStart, noOpResets = i, 0
					} else if noOpResets++; noOpResets >= 8 {
						noOpUnitStart, noOpResets = i, 0
					}
				} else if noOpUnitStart < 0 || noOpResets >= 8 || i-noOpUnitStart > 256 {
					noOpUnitStart, noOpResets = i, 0
				} else {
					noOpResets++
				}
			}
			continue
		}

		if lineBreaks > 0 {
			noOpUnitStart, noOpResets = -1, 0
		}
		hasPendingSep = true
		pendingKindMask = localKindMask
		pendingMultiMixed = sepLen >= 2 && (localClassMask&(localClassMask-1)) != 0
		i = sepEnd
	}
	if !stopped && count >= 2 {
		_, highSusp := isMixedWindowSuspicious3595(nonBenignLo, nonBenignHi, classSwitchLo, classSwitchHi, singleCharLo, singleCharHi, shortTokLo, shortTokHi)
		_, _ = maybeFlushMixedWindow3502(
			raw, &spanBuf, s0, s1, s2, s3, halfBase, count, bytesLo+bytesHi,
			nonBenignLo, nonBenignHi, highSusp, upperLo, upperHi,
			nonSpaceSepLo, nonSpaceSepHi, multiMixedLo, multiMixedHi,
			sepMaskLo, sepMaskHi, false, depth, trusted, slots, &state,
		)
	}
}
