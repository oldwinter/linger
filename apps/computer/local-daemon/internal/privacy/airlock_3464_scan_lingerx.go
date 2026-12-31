package privacy

const (
	delimRepeatComma3464 uint8 = 24 + iota
	delimRepeatSemi3464
	delimRepeatPipe3464
	delimRepeatDot3464
	delimRepeatColon3464
	delimRepeatBackslash3464
	delimRepeatEq3464
	delimRepeatAmp3464
	delimRepeatBang3464
	delimRepeatAt3464
	delimRepeatHash3464
	delimRepeatDollar3464
	delimRepeatQuest3464
	delimRepeatCaret3464
	delimArrow3464
	delimFatArrow3464
	delimColonEq3464
	delimShl3464
	delimShr3464
	delimLtEq3464
	delimGtEq3464
	delimLtGt3464
)

func prose4TokKey3464(tok string) uint64 {
	return uint64(tok[0]) | uint64(tok[1])<<8 | uint64(tok[2])<<16 | uint64(tok[3])<<24
}

func prose4WrapKey3464(wrapSlice string) uint64 {
	return uint64(wrapSlice[0]) | uint64(wrapSlice[1])<<8 | uint64(wrapSlice[2])<<16 |
		uint64(wrapSlice[3])<<24 | uint64(wrapSlice[4])<<32 | uint64(wrapSlice[5])<<40
}

func prose4CacheSlot3464(key uint64) int {
	h := key * 11400714819323198485
	return int((h >> 58) & (prose4CacheCap3464 - 1))
}

// isFastBenignProse4Stack3464 extends isFastBenignProse4Stack3445 with a
// 16-token (48 B) sliding sub-window so embedded binary bursts (such as
// 24x "gpmp" diluted inside 64x "abcd") never skip decoding.
func isFastBenignProse4Stack3464(sub []string) bool {
	n := len(sub)
	if n < 8 {
		return false
	}
	var (
		invalidUTF8      int
		nonPrintable     int
		strictVowelLines int
		ring16Inv        [16]uint8
		ring16NonP       [16]uint8
		ring16Vw         [16]uint8
		win16Inv         int
		win16NonP        int
		win16Vw          int
		prevTok          string
		prevInv          int
		prevNonP         int
		prevVowel        int
		sameRun          int
		sameExtra        int
		ringIdx          int
		prevZeroInv      bool
	)
	for idx, tok := range sub {
		var inv, nonP, vw int
		if idx > 0 && tok == prevTok {
			if prevInv == 0 {
				return false
			}
			sameRun++
			if sameRun > 16 {
				sameExtra++
				continue
			}
			inv, nonP, vw = prevInv, prevNonP, prevVowel
		} else {
			if sameExtra > 0 {
				invalidUTF8 += sameExtra * prevInv
				nonPrintable += sameExtra * prevNonP
				strictVowelLines += sameExtra * prevVowel
				sameExtra = 0
			}
			var midNonPrint, ok bool
			inv, nonP, vw, midNonPrint, ok = classifyProse4Tok3445(tok)
			if !ok || !midNonPrint {
				return false
			}
			if inv == 0 && prevZeroInv {
				return false
			}
			prevTok, prevInv, prevNonP, prevVowel = tok, inv, nonP, vw
			sameRun = 1
		}
		prevZeroInv = (inv == 0)
		invalidUTF8 += inv
		nonPrintable += nonP
		strictVowelLines += vw

		slot := ringIdx & 15
		if ringIdx < 16 {
			ring16Inv[slot] = uint8(inv)
			ring16NonP[slot] = uint8(nonP)
			ring16Vw[slot] = uint8(vw)
			win16Inv += inv
			win16NonP += nonP
			win16Vw += vw
		} else {
			win16Inv += inv - int(ring16Inv[slot])
			win16NonP += nonP - int(ring16NonP[slot])
			win16Vw += vw - int(ring16Vw[slot])
			ring16Inv[slot] = uint8(inv)
			ring16NonP[slot] = uint8(nonP)
			ring16Vw[slot] = uint8(vw)
		}
		ringIdx++
		if ringIdx >= 16 && !isLower4StatsBenign3432(16, win16Inv, win16NonP, win16Vw) {
			return false
		}
	}
	if sameExtra > 0 {
		invalidUTF8 += sameExtra * prevInv
		nonPrintable += sameExtra * prevNonP
		strictVowelLines += sameExtra * prevVowel
	}
	if !isLower4StatsBenign3432(n, invalidUTF8, nonPrintable, strictVowelLines) {
		return false
	}
	return !prose4PrefixHasMagic3445(sub)
}

// isFastBenignProse4Spans3464 extends isFastBenignProse4Spans3445 with an O(1)
// 64-slot direct-mapped token cache and a 16-token sliding sub-window.
func isFastBenignProse4Spans3464(raw string, spans []uint64) bool {
	n := len(spans)
	if n < 8 {
		return false
	}
	var (
		invalidUTF8      int
		nonPrintable     int
		strictVowelLines int
		cacheKey         [prose4CacheCap3464]uint32
		cacheInv         [prose4CacheCap3464]uint8
		cacheNonP        [prose4CacheCap3464]uint8
		cacheVw          [prose4CacheCap3464]uint8
		ring16Inv        [16]uint8
		ring16NonP       [16]uint8
		ring16Vw         [16]uint8
		win16Inv         int
		win16NonP        int
		win16Vw          int
		prevZeroInv      bool
	)
	for idx, sp := range spans {
		s := int(sp >> 32)
		e := int(uint32(sp))
		if e-s != 4 {
			return false
		}
		key := uint32(raw[s]) | uint32(raw[s+1])<<8 | uint32(raw[s+2])<<16 | uint32(raw[s+3])<<24
		cSlot := int(((key * 2654435761) >> 26) & (prose4CacheCap3464 - 1))
		var inv, nonP, vw int
		if cacheKey[cSlot] == key {
			inv = int(cacheInv[cSlot])
			nonP = int(cacheNonP[cSlot])
			vw = int(cacheVw[cSlot])
		} else {
			var midNonPrint, ok bool
			inv, nonP, vw, midNonPrint, ok = classifyProse4Tok3445(raw[s:e])
			if !ok || !midNonPrint {
				return false
			}
			cacheKey[cSlot] = key
			cacheInv[cSlot] = uint8(inv)
			cacheNonP[cSlot] = uint8(nonP)
			cacheVw[cSlot] = uint8(vw)
		}
		if inv == 0 && prevZeroInv {
			return false
		}
		prevZeroInv = (inv == 0)
		invalidUTF8 += inv
		nonPrintable += nonP
		strictVowelLines += vw

		rSlot := idx & 15
		if idx < 16 {
			ring16Inv[rSlot] = uint8(inv)
			ring16NonP[rSlot] = uint8(nonP)
			ring16Vw[rSlot] = uint8(vw)
			win16Inv += inv
			win16NonP += nonP
			win16Vw += vw
		} else {
			win16Inv += inv - int(ring16Inv[rSlot])
			win16NonP += nonP - int(ring16NonP[rSlot])
			win16Vw += vw - int(ring16Vw[rSlot])
			ring16Inv[rSlot] = uint8(inv)
			ring16NonP[rSlot] = uint8(nonP)
			ring16Vw[rSlot] = uint8(vw)
		}
		if idx >= 15 && !isLower4StatsBenign3432(16, win16Inv, win16NonP, win16Vw) {
			return false
		}
	}
	if !isLower4StatsBenign3432(n, invalidUTF8, nonPrintable, strictVowelLines) {
		return false
	}
	return !prose4SpansPrefixHasMagic3445(raw, spans)
}

// hasWidth4BinaryWindow163464 detects a 16-token (48 B) binary burst diluted
// inside a larger width-4 lowercase/TitleCase stack (e.g. 64x "abcd" +
// 24x "gpmp" + 64x "abcd") in space-split or multiline contexts.
func hasWidth4BinaryWindow163464(lines []string) bool {
	if len(lines) < 16 {
		return false
	}
	var ringInv, ringNonP, ringVw [16]uint8
	var winInv, winNonP, winVw int
	for idx, ln := range lines {
		if len(ln) != 4 {
			return false
		}
		v0 := base64ValTable3305[ln[0]]
		v1 := base64ValTable3305[ln[1]]
		v2 := base64ValTable3305[ln[2]]
		v3 := base64ValTable3305[ln[3]]
		if v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0 {
			return false
		}
		b0 := byte((v0 << 2) | (v1 >> 4))
		b1 := byte(((v1 & 0x0f) << 4) | (v2 >> 2))
		b2 := byte(((v2 & 0x03) << 6) | v3)
		var inv, nonP, vw int
		if b0 >= 0x80 {
			inv++
		}
		if b1 >= 0x80 {
			inv++
		}
		if b2 >= 0x80 {
			inv++
		}
		if !((b0 >= 0x20 && b0 <= 0x7e) || b0 == '\t' || b0 == '\n' || b0 == '\r') {
			nonP++
		}
		if !((b1 >= 0x20 && b1 <= 0x7e) || b1 == '\t' || b1 == '\n' || b1 == '\r') {
			nonP++
		}
		if !((b2 >= 0x20 && b2 <= 0x7e) || b2 == '\t' || b2 == '\n' || b2 == '\r') {
			nonP++
		}
		for i := 0; i < 4; i++ {
			switch ln[i] {
			case 'a', 'e', 'i', 'o', 'u', 'A', 'E', 'I', 'O', 'U':
				vw = 1
			}
		}
		slot := idx & 15
		if idx < 16 {
			ringInv[slot] = uint8(inv)
			ringNonP[slot] = uint8(nonP)
			ringVw[slot] = uint8(vw)
			winInv += inv
			winNonP += nonP
			winVw += vw
		} else {
			winInv += inv - int(ringInv[slot])
			winNonP += nonP - int(ringNonP[slot])
			winVw += vw - int(ringVw[slot])
			ringInv[slot] = uint8(inv)
			ringNonP[slot] = uint8(nonP)
			ringVw[slot] = uint8(vw)
		}
		if idx >= 15 && !isLower4StatsBenign3432(16, winInv, winNonP, winVw) {
			return true
		}
	}
	return false
}

// prose4Stream3464 upgrades wrappedProse4Stream3445 with:
//  1. A 16-token (48 B) O(1) sliding sub-window alongside the 64-token ring so
//     binary bursts diluted by benign tokens always capture a failing witness.
//  2. A 32-entry O(1) circular history ring (zero slice shifts) plus a 64-slot
//     O(1) direct-mapped period detector accelerating periods 1..32 via SIMD.
//  3. A 64-slot O(1) direct-mapped token/wrapper cache preventing period >8 thrash.
type prose4Stream3464 struct {
	active      bool
	prevZeroInv bool
	count       int
	inv         int
	nonP        int
	vowels      int

	ring      [64]string
	ringInv   [64]uint8
	ringNonP  [64]uint8
	ringVw    [64]uint8
	ringPos   int
	ringLen   int
	winInv    int
	winNonP   int
	winVw     int
	win16Inv  int
	win16NonP int
	win16Vw   int

	capturedBad    [64]string
	capturedBadLen int

	cacheKey  [prose4CacheCap3464]uint64
	cacheWrap [prose4CacheCap3464]string
	cacheTok  [prose4CacheCap3464]string
	cacheInv  [prose4CacheCap3464]uint8
	cacheNonP [prose4CacheCap3464]uint8
	cacheVw   [prose4CacheCap3464]uint8

	histStart [prose4HistCap3464]int
	histTok   [prose4HistCap3464]string
	histInv   [prose4HistCap3464]uint8
	histNonP  [prose4HistCap3464]uint8
	histVw    [prose4HistCap3464]uint8
	histPos   int
	histLen   int

	lastKey   [prose4CacheCap3464]uint64
	lastCount [prose4CacheCap3464]int
}

func (s *prose4Stream3464) reset() {
	s.active = false
	s.prevZeroInv = false
	s.count = 0
	s.inv = 0
	s.nonP = 0
	s.vowels = 0
	s.ringPos = 0
	s.ringLen = 0
	s.winInv = 0
	s.winNonP = 0
	s.winVw = 0
	s.win16Inv = 0
	s.win16NonP = 0
	s.win16Vw = 0
	s.capturedBadLen = 0
	s.histPos = 0
	s.histLen = 0
	s.cacheKey = [prose4CacheCap3464]uint64{}
	s.lastKey = [prose4CacheCap3464]uint64{}
}

func (s *prose4Stream3464) snapshotWindowToCapturedBad(endIdx, winLen int) {
	start := (endIdx - winLen + 1) & 63
	for i := 0; i < winLen; i++ {
		s.capturedBad[i] = s.ring[(start+i)&63]
	}
	s.capturedBadLen = winLen
}

func (s *prose4Stream3464) pushRing(tok string, inv, nonP, vw int) {
	var writeIdx int
	if s.ringLen < len(s.ring) {
		writeIdx = s.ringLen
		if s.ringLen < 16 {
			s.win16Inv += inv
			s.win16NonP += nonP
			s.win16Vw += vw
		} else {
			evict16 := (writeIdx - 16) & 63
			s.win16Inv += inv - int(s.ringInv[evict16])
			s.win16NonP += nonP - int(s.ringNonP[evict16])
			s.win16Vw += vw - int(s.ringVw[evict16])
		}
		s.ring[writeIdx] = tok
		s.ringInv[writeIdx] = uint8(inv)
		s.ringNonP[writeIdx] = uint8(nonP)
		s.ringVw[writeIdx] = uint8(vw)
		s.winInv += inv
		s.winNonP += nonP
		s.winVw += vw
		s.ringLen++
		if s.ringLen == len(s.ring) {
			s.ringPos = 0
		}
	} else {
		writeIdx = s.ringPos
		evict16 := (writeIdx - 16) & 63
		s.win16Inv += inv - int(s.ringInv[evict16])
		s.win16NonP += nonP - int(s.ringNonP[evict16])
		s.win16Vw += vw - int(s.ringVw[evict16])
		s.winInv += inv - int(s.ringInv[writeIdx])
		s.winNonP += nonP - int(s.ringNonP[writeIdx])
		s.winVw += vw - int(s.ringVw[writeIdx])
		s.ring[writeIdx] = tok
		s.ringInv[writeIdx] = uint8(inv)
		s.ringNonP[writeIdx] = uint8(nonP)
		s.ringVw[writeIdx] = uint8(vw)
		s.ringPos = (writeIdx + 1) & 63
	}
	if s.capturedBadLen == 0 {
		if s.ringLen >= 16 && !isLower4StatsBenign3432(16, s.win16Inv, s.win16NonP, s.win16Vw) {
			s.snapshotWindowToCapturedBad(writeIdx, 16)
		} else if s.ringLen == len(s.ring) && !isLower4StatsBenign3432(s.ringLen, s.winInv, s.winNonP, s.winVw) {
			s.snapshotWindowToCapturedBad(writeIdx, len(s.ring))
		}
	}
}

func (s *prose4Stream3464) enter(run []string) bool {
	if len(run) != len(s.ring) {
		return false
	}
	var invArr, nonPArr, vwArr [64]uint8
	var invSum, nonPSum, vSum int
	var pTok string
	var pInv, pNonP, pV int
	prevZeroInv := false
	for idx, t := range run {
		if idx > 0 && t == pTok {
			if pInv == 0 {
				return false
			}
			invArr[idx] = uint8(pInv)
			nonPArr[idx] = uint8(pNonP)
			vwArr[idx] = uint8(pV)
			invSum += pInv
			nonPSum += pNonP
			vSum += pV
			prevZeroInv = false
			continue
		}
		iv, np, vw, midNP, ok := classifyProse4Tok3445(t)
		if !ok || !midNP || (iv == 0 && prevZeroInv) {
			return false
		}
		prevZeroInv = (iv == 0)
		pTok, pInv, pNonP, pV = t, iv, np, vw
		invArr[idx] = uint8(iv)
		nonPArr[idx] = uint8(np)
		vwArr[idx] = uint8(vw)
		invSum += iv
		nonPSum += np
		vSum += vw
	}
	if prose4PrefixHasMagic3445(run) {
		return false
	}
	s.reset()
	s.active = true
	s.prevZeroInv = prevZeroInv
	s.count = len(run)
	s.inv = invSum
	s.nonP = nonPSum
	s.vowels = vSum
	copy(s.ring[:], run)
	s.ringInv = invArr
	s.ringNonP = nonPArr
	s.ringVw = vwArr
	s.ringPos = 0
	s.ringLen = len(run)
	s.winInv = invSum
	s.winNonP = nonPSum
	s.winVw = vSum

	// Scan 16-token windows across the initial 64-token buffer and initialize win16.
	var w16Inv, w16NonP, w16Vw int
	for i := 0; i < 64; i++ {
		w16Inv += int(invArr[i])
		w16NonP += int(nonPArr[i])
		w16Vw += int(vwArr[i])
		if i >= 16 {
			w16Inv -= int(invArr[i-16])
			w16NonP -= int(nonPArr[i-16])
			w16Vw -= int(vwArr[i-16])
		}
		if i >= 15 && s.capturedBadLen == 0 && !isLower4StatsBenign3432(16, w16Inv, w16NonP, w16Vw) {
			s.snapshotWindowToCapturedBad(i, 16)
		}
	}
	s.win16Inv = w16Inv
	s.win16NonP = w16NonP
	s.win16Vw = w16Vw
	if s.capturedBadLen == 0 && !isLower4StatsBenign3432(s.ringLen, s.winInv, s.winNonP, s.winVw) {
		s.snapshotWindowToCapturedBad(63, 64)
	}
	return true
}

func (s *prose4Stream3464) lookupWrapCache(wrapSlice string) (tok string, inv, nonP, vw int, ok bool) {
	key := prose4WrapKey3464(wrapSlice)
	slot := prose4CacheSlot3464(key)
	if s.cacheKey[slot] == key && s.cacheWrap[slot] == wrapSlice {
		return s.cacheTok[slot], int(s.cacheInv[slot]), int(s.cacheNonP[slot]), int(s.cacheVw[slot]), true
	}
	return "", 0, 0, 0, false
}

func (s *prose4Stream3464) lookupTokCache(tok string) (inv, nonP, vw int, ok bool) {
	key := prose4TokKey3464(tok)
	slot := prose4CacheSlot3464(key)
	if s.cacheKey[slot] == key && s.cacheTok[slot] == tok {
		return int(s.cacheInv[slot]), int(s.cacheNonP[slot]), int(s.cacheVw[slot]), true
	}
	return 0, 0, 0, false
}

func (s *prose4Stream3464) recordToken(startPos int, wrapSlice, tok string, inv, nonP, vw int) {
	var key uint64
	if len(wrapSlice) == 6 {
		key = prose4WrapKey3464(wrapSlice)
	} else {
		key = prose4TokKey3464(tok)
	}
	cSlot := prose4CacheSlot3464(key)
	s.cacheKey[cSlot] = key
	s.cacheWrap[cSlot] = wrapSlice
	s.cacheTok[cSlot] = tok
	s.cacheInv[cSlot] = uint8(inv)
	s.cacheNonP[cSlot] = uint8(nonP)
	s.cacheVw[cSlot] = uint8(vw)

	s.lastKey[cSlot] = key
	s.lastCount[cSlot] = s.count

	s.count++
	s.inv += inv
	s.nonP += nonP
	s.vowels += vw
	s.prevZeroInv = (inv == 0)
	s.pushRing(tok, inv, nonP, vw)

	hIdx := s.histPos
	s.histStart[hIdx] = startPos
	s.histTok[hIdx] = tok
	s.histInv[hIdx] = uint8(inv)
	s.histNonP[hIdx] = uint8(nonP)
	s.histVw[hIdx] = uint8(vw)
	s.histPos = (hIdx + 1) & (prose4HistCap3464 - 1)
	if s.histLen < prose4HistCap3464 {
		s.histLen++
	}
}

func (s *prose4Stream3464) applyRepeatPeriod(raw string, pos, p int) (int, bool) {
	if p < 1 || p > s.histLen {
		return pos, false
	}
	n := len(raw)
	startHist := (s.histPos - p) & (prose4HistCap3464 - 1)
	if s.histInv[startHist] == 0 && (p == 1 || s.prevZeroInv) {
		return pos, false
	}
	chunkStart := s.histStart[startHist]
	chunkLen := pos - chunkStart
	if chunkLen <= 0 || pos+chunkLen > n {
		return pos, false
	}
	chunk := raw[chunkStart:pos]
	if raw[pos:pos+chunkLen] != chunk {
		return pos, false
	}
	reps := 1
	nextPos := pos + chunkLen
	for nextPos+chunkLen <= n && raw[nextPos:nextPos+chunkLen] == chunk {
		reps++
		nextPos += chunkLen
	}
	pInv, pNonP, pVw := 0, 0, 0
	for step := 0; step < p; step++ {
		hi := (startHist + step) & (prose4HistCap3464 - 1)
		pInv += int(s.histInv[hi])
		pNonP += int(s.histNonP[hi])
		pVw += int(s.histVw[hi])
	}
	s.count += reps * p
	s.inv += reps * pInv
	s.nonP += reps * pNonP
	s.vowels += reps * pVw

	matReps := min(reps, (len(s.ring)+p-1)/p)
	for r := 0; r < matReps; r++ {
		for step := 0; step < p; step++ {
			hi := (startHist + step) & (prose4HistCap3464 - 1)
			s.pushRing(s.histTok[hi], int(s.histInv[hi]), int(s.histNonP[hi]), int(s.histVw[hi]))
		}
	}
	s.histLen = 0
	s.histPos = 0
	s.lastKey = [prose4CacheCap3464]uint64{}
	lastHist := (startHist + p - 1) & (prose4HistCap3464 - 1)
	s.prevZeroInv = (s.histInv[lastHist] == 0)
	return nextPos, true
}

func emitUnifiedDelimSpans3464(
	raw string,
	spans []uint64,
	totalBytes int,
	allProse, allProse4 bool,
	outScratch []string,
	benignCache *benignRunCache3464,
	flushWithTrim func([]string, int) bool,
) ([]string, bool) {
	if len(spans) < 2 || totalBytes < 12 {
		return outScratch, false
	}
	if allProse && len(spans) < 8 && !(allProse4 && len(spans) >= 4 && hasTitle4Span3464(raw, spans)) {
		return outScratch, false
	}
	if allProse4 && len(spans) >= 8 && isFastBenignProse4Spans3464(raw, spans) {
		return outScratch, false
	}
	spanStart := int(spans[0] >> 32)
	spanEnd := int(uint32(spans[len(spans)-1]))
	rawSpan := raw[spanStart:spanEnd]
	if benignCache != nil && benignCache.contains(rawSpan, 0) {
		return outScratch, false
	}
	if cap(outScratch) < len(spans) {
		outScratch = make([]string, 0, max(len(spans), 32))
	} else {
		outScratch = outScratch[:0]
	}
	for _, sp := range spans {
		outScratch = append(outScratch, raw[int(sp>>32):int(uint32(sp))])
	}
	wasNoOp := flushWithTrim(outScratch, totalBytes)
	if wasNoOp && benignCache != nil {
		benignCache.record(rawSpan, 0)
	}
	return outScratch, !wasNoOp
}

// tryFastRepeat detects repeating periods 1..32 in O(1) per token by checking
// period 1 plus the direct-mapped lastSeen slot for the token/wrapper at pos,
// then skips all consecutive copies via uninstrumented SIMD string equality.
func (s *prose4Stream3464) tryFastRepeat(raw string, pos int, wrapped bool) (int, bool) {
	if s.histLen == 0 {
		return pos, false
	}
	if nextPos, ok := s.applyRepeatPeriod(raw, pos, 1); ok {
		return nextPos, true
	}
	var key uint64
	if wrapped {
		if pos+6 > len(raw) {
			return pos, false
		}
		key = prose4WrapKey3464(raw[pos : pos+6])
	} else {
		if pos+4 > len(raw) {
			return pos, false
		}
		key = prose4TokKey3464(raw[pos : pos+4])
	}
	slot := prose4CacheSlot3464(key)
	if s.lastKey[slot] == key {
		p := s.count - s.lastCount[slot]
		if p >= 2 && p <= s.histLen {
			if nextPos, ok := s.applyRepeatPeriod(raw, pos, p); ok {
				return nextPos, true
			}
		}
	}
	return pos, false
}

func (s *prose4Stream3464) hasViolation() bool {
	return s.capturedBadLen > 0 || !isLower4StatsBenign3432(s.count, s.inv, s.nonP, s.vowels)
}

func (s *prose4Stream3464) copyWitness(dst []string) ([]string, int) {
	dst = dst[:0]
	if s.capturedBadLen > 0 {
		dst = append(dst, s.capturedBad[:s.capturedBadLen]...)
		return dst, len(dst) * 4
	}
	n := s.ringLen
	if n == len(s.ring) && s.ringPos > 0 {
		dst = append(dst, s.ring[s.ringPos:]...)
		dst = append(dst, s.ring[:s.ringPos]...)
	} else {
		dst = append(dst, s.ring[:n]...)
	}
	return dst, len(dst) * 4
}

func (s *prose4Stream3464) copyTail4(dst []string) ([]string, int) {
	dst = dst[:0]
	k := min(4, s.ringLen)
	if k == 0 {
		return dst, 0
	}
	if s.ringLen < len(s.ring) {
		start := s.ringLen - k
		for i := start; i < s.ringLen; i++ {
			dst = append(dst, s.ring[i])
		}
	} else {
		start := (s.ringPos - k) & 63
		for i := 0; i < k; i++ {
			dst = append(dst, s.ring[(start+i)&63])
		}
	}
	return dst, len(dst) * 4
}

// matchUnifiedDelim3464 extends matchUnifiedDelim3432 to 1..4 repeated
// non-base64 delimiter chars (:::, ===, ..., &&&, ??, etc.) and 2-char
// non-base64 operators (->, =>, :=, <<, >>, <=, >=, <>, !=, !==).
func matchUnifiedDelim3464(raw string, pos int) (kind uint8, nextPos int, ok bool) {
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
	hadLeadWS := look > pos

	skipAfter := func(after int) (int, bool) {
		next := after
		for next < n && (raw[next] == ' ' || raw[next] == '\t') {
			next++
		}
		if next >= n || !isDelimTokByte3432(raw[next]) {
			return look, false
		}
		return next, true
	}

	// 2-char (and !==) non-base64 operators.
	if look+1 < n {
		c1 := raw[look+1]
		switch {
		case d == '-' && c1 == '>':
			if next, valid := skipAfter(look + 2); valid {
				return delimArrow3464, next, true
			}
			return delimNone3432, look, false
		case d == '=' && c1 == '>':
			if next, valid := skipAfter(look + 2); valid {
				return delimFatArrow3464, next, true
			}
			return delimNone3432, look, false
		case d == ':' && c1 == '=':
			if next, valid := skipAfter(look + 2); valid {
				return delimColonEq3464, next, true
			}
			return delimNone3432, look, false
		case d == '<' && c1 == '<':
			if next, valid := skipAfter(look + 2); valid {
				return delimShl3464, next, true
			}
			return delimNone3432, look, false
		case d == '>' && c1 == '>':
			if next, valid := skipAfter(look + 2); valid {
				return delimShr3464, next, true
			}
			return delimNone3432, look, false
		case d == '<' && c1 == '=':
			if next, valid := skipAfter(look + 2); valid {
				return delimLtEq3464, next, true
			}
			return delimNone3432, look, false
		case d == '>' && c1 == '=':
			if next, valid := skipAfter(look + 2); valid {
				return delimGtEq3464, next, true
			}
			return delimNone3432, look, false
		case d == '<' && c1 == '>':
			if next, valid := skipAfter(look + 2); valid {
				return delimLtGt3464, next, true
			}
			return delimNone3432, look, false
		case d == '!' && c1 == '=':
			end := look + 2
			if end < n && raw[end] == '=' {
				end++
			}
			if end < n && raw[end] == '=' {
				return delimNone3432, look, false
			}
			if next, valid := skipAfter(end); valid {
				return delimBangEq3445, next, true
			}
			return delimNone3432, look, false
		}
	}

	k := delimKindByte3432(d)
	if k == delimNone3432 {
		return delimNone3432, look, false
	}
	if k == delimSQuote3432 {
		if !hadLeadWS {
			if look+1 < n && isDelimTokByte3432(raw[look+1]) {
				return delimSQuote3432, look + 1, true
			}
			return delimNone3432, look, false
		}
		if look+1 < n && (raw[look+1] == ' ' || raw[look+1] == '\t') {
			if next, valid := skipAfter(look + 1); valid {
				return delimSQuote3432, next, true
			}
		}
		return delimNone3432, look, false
	}

	repEnd := look + 1
	for repEnd < n && raw[repEnd] == d && repEnd-look < 5 {
		repEnd++
	}
	repLen := repEnd - look
	if repLen > 4 {
		return delimNone3432, look, false
	}
	if k == delimDot3432 {
		if repLen == 1 {
			if hadLeadWS || look+1 >= n || !isDelimTokByte3432(raw[look+1]) {
				return delimNone3432, look, false
			}
			return delimDot3432, look + 1, true
		}
		if next, valid := skipAfter(repEnd); valid {
			if repLen == 2 {
				return delimDotDot3445, next, true
			}
			return delimRepeatDot3464, next, true
		}
		return delimNone3432, look, false
	}
	next, valid := skipAfter(repEnd)
	if !valid {
		return delimNone3432, look, false
	}
	if repLen == 1 {
		return k, next, true
	}
	switch k {
	case delimComma3432:
		return delimRepeatComma3464, next, true
	case delimSemi3432:
		return delimRepeatSemi3464, next, true
	case delimPipe3432:
		return delimRepeatPipe3464, next, true
	case delimColon3432:
		return delimRepeatColon3464, next, true
	case delimBackslash3432:
		return delimRepeatBackslash3464, next, true
	case delimEq3432:
		if repLen == 2 {
			return delimEqEq3432, next, true
		}
		return delimRepeatEq3464, next, true
	case delimAmp3432:
		return delimRepeatAmp3464, next, true
	case delimBang3432:
		return delimRepeatBang3464, next, true
	case delimAt3432:
		return delimRepeatAt3464, next, true
	case delimHash3432:
		return delimRepeatHash3464, next, true
	case delimDollar3432:
		return delimRepeatDollar3464, next, true
	case delimQuest3432:
		return delimRepeatQuest3464, next, true
	case delimCaret3432:
		return delimRepeatCaret3464, next, true
	default:
		return k, next, true
	}
}
