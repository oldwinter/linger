package privacy

import "strings"

const (
	maxMultilineTableCols3445 = 8
	maxWrappedNestDepth3445   = 16
)

// classifyProse4Tok3445 extends classifyLower4Tok3432 to both pure-lowercase
// ([a-z]{4}) and TitleCase ([A-Z][a-z]{3}) 4-char tokens. Neither alphabet
// class can decode to a NUL byte, and rejecting all valid multi-byte UTF-8
// starters guarantees exact invalid-UTF-8, non-printable, and strict-vowel
// parity with shouldTrustNarrowMultilineBinary3366.
func classifyProse4Tok3445(tok string) (inv, nonP, vowel int, midNonPrint, ok bool) {
	if len(tok) != 4 {
		return 0, 0, 0, false, false
	}
	c0, c1, c2, c3 := tok[0], tok[1], tok[2], tok[3]
	if c1 < 'a' || c1 > 'z' || c2 < 'a' || c2 > 'z' || c3 < 'a' || c3 > 'z' {
		return 0, 0, 0, false, false
	}
	var v0 int
	if c0 >= 'a' && c0 <= 'z' {
		v0 = int(c0-'a') + 26
	} else if c0 >= 'A' && c0 <= 'Z' {
		v0 = int(c0 - 'A')
	} else {
		return 0, 0, 0, false, false
	}
	v1 := int(c1-'a') + 26
	v2 := int(c2-'a') + 26
	v3 := int(c3-'a') + 26
	b0 := byte((v0 << 2) | (v1 >> 4))
	b1 := byte(((v1 & 0x0f) << 4) | (v2 >> 2))
	b2 := byte(((v2 & 0x03) << 6) | v3)
	if (b0 >= 0xC2 && b0 <= 0xCF && b1 >= 0x80 && b1 <= 0xBF) ||
		(b1 >= 0xC2 && b1 <= 0xDF && b2 >= 0x80 && b2 <= 0xBF) ||
		(b1 >= 0xE0 && b1 <= 0xF4) || b2 >= 0xC2 {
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
		c0 == 'A' || c0 == 'E' || c0 == 'I' || c0 == 'O' || c0 == 'U' ||
		c1 == 'a' || c1 == 'e' || c1 == 'i' || c1 == 'o' || c1 == 'u' ||
		c2 == 'a' || c2 == 'e' || c2 == 'i' || c2 == 'o' || c2 == 'u' ||
		c3 == 'a' || c3 == 'e' || c3 == 'i' || c3 == 'o' || c3 == 'u' {
		vowel = 1
	}
	// Having at least one non-printable byte in every 3-byte decoded quantum
	// guarantees no contiguous printable run can exceed 4 bytes (< 8-byte
	// hasPrintableTextRun3366 floor).
	return inv, nonP, vowel, nonP > 0, true
}

func decodeProse4Token3Bytes3445(tok string, dst []byte) {
	c0 := tok[0]
	var v0 int
	if c0 >= 'a' && c0 <= 'z' {
		v0 = int(c0-'a') + 26
	} else {
		v0 = int(c0 - 'A')
	}
	v1 := int(tok[1]-'a') + 26
	v2 := int(tok[2]-'a') + 26
	v3 := int(tok[3]-'a') + 26
	dst[0] = byte((v0 << 2) | (v1 >> 4))
	dst[1] = byte(((v1 & 0x0f) << 4) | (v2 >> 2))
	dst[2] = byte(((v2 & 0x03) << 6) | v3)
}

func prose4PrefixHasMagic3445(tokens []string) bool {
	k := min(6, len(tokens))
	var head [18]byte
	for i := 0; i < k; i++ {
		decodeProse4Token3Bytes3445(tokens[i], head[i*3:i*3+3])
	}
	return hasBinaryFileMagic(head[:k*3])
}

func prose4SpansPrefixHasMagic3445(raw string, spans []uint64) bool {
	k := min(6, len(spans))
	var head [18]byte
	for i := 0; i < k; i++ {
		sp := spans[i]
		tok := raw[int(sp>>32):int(uint32(sp))]
		decodeProse4Token3Bytes3445(tok, head[i*3:i*3+3])
	}
	return hasBinaryFileMagic(head[:k*3])
}

// isFastBenignProse4Stack3445 mathematically proves in a single zero-allocation
// pass whether a >=8-token lowercase/TitleCase 4-char stack decodes strictly
// to non-auditable, non-magic, non-printable-run, non-binary-threshold bytes.
func isFastBenignProse4Stack3445(sub []string) bool {
	n := len(sub)
	if n < 8 {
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
		inv, nonP, vw, midNonPrint, ok := classifyProse4Tok3445(tok)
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
	if !isLower4StatsBenign3432(n, invalidUTF8, nonPrintable, strictVowelLines) {
		return false
	}
	return !prose4PrefixHasMagic3445(sub)
}

// isFastBenignProse4Spans3445 is the zero-allocation span-slice counterpart of
// isFastBenignProse4Stack3445 used directly inside scanUnifiedDelimitedRuns3432
// before materializing []string slices.
func isFastBenignProse4Spans3445(raw string, spans []uint64) bool {
	n := len(spans)
	if n < 8 {
		return false
	}
	var (
		invalidUTF8      int
		nonPrintable     int
		strictVowelLines int
		cacheKey         [8]uint32
		cacheInv         [8]uint8
		cacheNonP        [8]uint8
		cacheVw          [8]uint8
		cacheLen         int
		cacheNext        int
	)
	for _, sp := range spans {
		s := int(sp >> 32)
		e := int(uint32(sp))
		if e-s != 4 {
			return false
		}
		key := uint32(raw[s]) | uint32(raw[s+1])<<8 | uint32(raw[s+2])<<16 | uint32(raw[s+3])<<24
		hit := false
		for k := 0; k < cacheLen; k++ {
			if cacheKey[k] == key {
				invalidUTF8 += int(cacheInv[k])
				nonPrintable += int(cacheNonP[k])
				strictVowelLines += int(cacheVw[k])
				hit = true
				break
			}
		}
		if hit {
			continue
		}
		inv, nonP, vw, midNonPrint, ok := classifyProse4Tok3445(raw[s:e])
		if !ok || !midNonPrint {
			return false
		}
		slot := cacheNext
		if cacheLen < len(cacheKey) {
			slot = cacheLen
			cacheLen++
		} else {
			cacheNext = (cacheNext + 1) & 7
		}
		cacheKey[slot] = key
		cacheInv[slot] = uint8(inv)
		cacheNonP[slot] = uint8(nonP)
		cacheVw[slot] = uint8(vw)
		invalidUTF8 += inv
		nonPrintable += nonP
		strictVowelLines += vw
	}
	if !isLower4StatsBenign3432(n, invalidUTF8, nonPrintable, strictVowelLines) {
		return false
	}
	return !prose4SpansPrefixHasMagic3445(raw, spans)
}

// wrappedProse4Stream3445 maintains bounded stack-allocated streaming state for
// large 4-char lowercase/TitleCase wrapped Base64 runs. It eliminates stale
// benign-prefix flushes (by retaining a 64-token chronological ring and
// capturing the first non-benign 64-token witness snapshot) and accelerates
// repeating 1..4-token periods (such as "(abcd) ", "(abcd) (Abcd) ", and
// "(abcd) [efgh] {ijkl} <mnop> ") with zero heap allocations.
type wrappedProse4Stream3445 struct {
	active bool
	count  int
	inv    int
	nonP   int
	vowels int

	ring     [64]string
	ringInv  [64]uint8
	ringNonP [64]uint8
	ringVw   [64]uint8
	ringPos  int
	ringLen  int
	winInv   int
	winNonP  int
	winVw    int

	capturedBad    [64]string
	capturedBadLen int

	cacheWrap [8]string
	cacheTok  [8]string
	cacheInv  [8]uint8
	cacheNonP [8]uint8
	cacheVw   [8]uint8
	cacheLen  int
	cacheNext int

	histStart [8]int
	histTok   [8]string
	histInv   [8]uint8
	histNonP  [8]uint8
	histVw    [8]uint8
	histLen   int
}

func (s *wrappedProse4Stream3445) reset() {
	s.active = false
	s.count = 0
	s.inv = 0
	s.nonP = 0
	s.vowels = 0
	s.ringPos = 0
	s.ringLen = 0
	s.winInv = 0
	s.winNonP = 0
	s.winVw = 0
	s.capturedBadLen = 0
	s.cacheLen = 0
	s.cacheNext = 0
	s.histLen = 0
}

func (s *wrappedProse4Stream3445) pushRing(tok string, inv, nonP, vw int) {
	if s.ringLen < len(s.ring) {
		idx := s.ringLen
		s.ring[idx] = tok
		s.ringInv[idx] = uint8(inv)
		s.ringNonP[idx] = uint8(nonP)
		s.ringVw[idx] = uint8(vw)
		s.winInv += inv
		s.winNonP += nonP
		s.winVw += vw
		s.ringLen++
		if s.ringLen == len(s.ring) {
			s.ringPos = 0
		}
	} else {
		idx := s.ringPos
		s.winInv += inv - int(s.ringInv[idx])
		s.winNonP += nonP - int(s.ringNonP[idx])
		s.winVw += vw - int(s.ringVw[idx])
		s.ring[idx] = tok
		s.ringInv[idx] = uint8(inv)
		s.ringNonP[idx] = uint8(nonP)
		s.ringVw[idx] = uint8(vw)
		s.ringPos = (idx + 1) & 63
	}
	if s.ringLen == len(s.ring) && s.capturedBadLen == 0 &&
		!isLower4StatsBenign3432(s.ringLen, s.winInv, s.winNonP, s.winVw) {
		s.snapshotRingToCapturedBad()
	}
}

func (s *wrappedProse4Stream3445) snapshotRingToCapturedBad() {
	n := s.ringLen
	if n == len(s.ring) && s.ringPos > 0 {
		first := copy(s.capturedBad[:], s.ring[s.ringPos:])
		copy(s.capturedBad[first:], s.ring[:s.ringPos])
	} else {
		copy(s.capturedBad[:n], s.ring[:n])
	}
	s.capturedBadLen = n
}

func (s *wrappedProse4Stream3445) enter(run []string) bool {
	if len(run) != len(s.ring) {
		return false
	}
	var invArr, nonPArr, vwArr [64]uint8
	var invSum, nonPSum, vSum int
	var pTok string
	var pInv, pNonP, pV int
	for idx, t := range run {
		if idx > 0 && t == pTok {
			invArr[idx] = uint8(pInv)
			nonPArr[idx] = uint8(pNonP)
			vwArr[idx] = uint8(pV)
			invSum += pInv
			nonPSum += pNonP
			vSum += pV
			continue
		}
		iv, np, vw, midNP, ok := classifyProse4Tok3445(t)
		if !ok || !midNP {
			return false
		}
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
	if !isLower4StatsBenign3432(s.ringLen, s.winInv, s.winNonP, s.winVw) {
		s.snapshotRingToCapturedBad()
	}
	return true
}

func (s *wrappedProse4Stream3445) lookupCache(wrapSlice string) (tok string, inv, nonP, vw int, ok bool) {
	for i := 0; i < s.cacheLen; i++ {
		if s.cacheWrap[i] == wrapSlice {
			return s.cacheTok[i], int(s.cacheInv[i]), int(s.cacheNonP[i]), int(s.cacheVw[i]), true
		}
	}
	return "", 0, 0, 0, false
}

func (s *wrappedProse4Stream3445) recordCache(wrapSlice, tok string, inv, nonP, vw int) {
	if wrapSlice == "" {
		return
	}
	for i := 0; i < s.cacheLen; i++ {
		if s.cacheWrap[i] == wrapSlice {
			return
		}
	}
	slot := s.cacheNext
	if s.cacheLen < len(s.cacheWrap) {
		slot = s.cacheLen
		s.cacheLen++
	} else {
		s.cacheNext = (s.cacheNext + 1) & 7
	}
	s.cacheWrap[slot] = wrapSlice
	s.cacheTok[slot] = tok
	s.cacheInv[slot] = uint8(inv)
	s.cacheNonP[slot] = uint8(nonP)
	s.cacheVw[slot] = uint8(vw)
}

func (s *wrappedProse4Stream3445) recordToken(startPos int, wrapSlice, tok string, inv, nonP, vw int) {
	s.count++
	s.inv += inv
	s.nonP += nonP
	s.vowels += vw
	s.pushRing(tok, inv, nonP, vw)
	s.recordCache(wrapSlice, tok, inv, nonP, vw)
	if s.histLen < len(s.histTok) {
		s.histStart[s.histLen] = startPos
		s.histTok[s.histLen] = tok
		s.histInv[s.histLen] = uint8(inv)
		s.histNonP[s.histLen] = uint8(nonP)
		s.histVw[s.histLen] = uint8(vw)
		s.histLen++
	} else {
		last := len(s.histTok) - 1
		copy(s.histStart[:last], s.histStart[1:])
		copy(s.histTok[:last], s.histTok[1:])
		copy(s.histInv[:last], s.histInv[1:])
		copy(s.histNonP[:last], s.histNonP[1:])
		copy(s.histVw[:last], s.histVw[1:])
		s.histStart[last] = startPos
		s.histTok[last] = tok
		s.histInv[last] = uint8(inv)
		s.histNonP[last] = uint8(nonP)
		s.histVw[last] = uint8(vw)
	}
}

// tryFastRepeat accelerates contiguous repeating 1..4-token wrapped patterns
// (e.g. "(abcd) ", "(abcd) (Abcd) ", "(abcd) [efgh] {ijkl} <mnop> ") using
// uninstrumented SIMD string equality, then materializes up to 64 tokens into
// the ring so any binary threshold crossing is captured cleanly.
func (s *wrappedProse4Stream3445) tryFastRepeat(raw string, pos int) (int, bool) {
	if s.histLen == 0 {
		return pos, false
	}
	n := len(raw)
	for p := 1; p <= s.histLen; p++ {
		idx := s.histLen - p
		chunkStart := s.histStart[idx]
		chunkLen := pos - chunkStart
		if chunkLen <= 0 || pos+chunkLen > n {
			continue
		}
		chunk := raw[chunkStart:pos]
		if raw[pos:pos+chunkLen] != chunk {
			continue
		}
		reps := 1
		nextPos := pos + chunkLen
		for nextPos+chunkLen <= n && raw[nextPos:nextPos+chunkLen] == chunk {
			reps++
			nextPos += chunkLen
		}
		pInv, pNonP, pVw := 0, 0, 0
		for k := idx; k < s.histLen; k++ {
			pInv += int(s.histInv[k])
			pNonP += int(s.histNonP[k])
			pVw += int(s.histVw[k])
		}
		s.count += reps * p
		s.inv += reps * pInv
		s.nonP += reps * pNonP
		s.vowels += reps * pVw

		matReps := min(reps, (len(s.ring)+p-1)/p)
		for r := 0; r < matReps; r++ {
			for k := idx; k < s.histLen; k++ {
				s.pushRing(s.histTok[k], int(s.histInv[k]), int(s.histNonP[k]), int(s.histVw[k]))
			}
		}
		s.histLen = 0
		return nextPos, true
	}
	return pos, false
}

func (s *wrappedProse4Stream3445) hasViolation() bool {
	return s.capturedBadLen > 0 || !isLower4StatsBenign3432(s.count, s.inv, s.nonP, s.vowels)
}

func (s *wrappedProse4Stream3445) copyWitness(dst []string) ([]string, int) {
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

func (s *wrappedProse4Stream3445) copyTail4(dst []string) ([]string, int) {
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

// matchQuotedYAMLKeyPrefix3445 matches single- or double-quoted YAML/JSON
// object keys followed by ": " or ":\t" (e.g. `"a": QUtJ` or `'a': QUtJ`).
func matchQuotedYAMLKeyPrefix3445(s string, lo, hi int) (int, bool) {
	if lo >= hi {
		return lo, false
	}
	q := s[lo]
	if q != '"' && q != '\'' {
		return lo, false
	}
	limit := min(hi, lo+34)
	j := lo + 1
	for j < limit {
		c := s[j]
		if c == '\\' && q == '"' && j+1 < limit {
			j += 2
			continue
		}
		if c == q {
			if j > lo+1 && j+2 < hi && s[j+1] == ':' && (s[j+2] == ' ' || s[j+2] == '\t') {
				next := j + 3
				for next < hi && (s[next] == ' ' || s[next] == '\t') {
					next++
				}
				return next, true
			}
			return lo, false
		}
		j++
	}
	return lo, false
}

// splitMultilineTableCells3445 extracts up to 8 pipe-delimited cells from a
// Markdown table row (after outer quote/indent stripping) so every column is
// tracked independently rather than only the rightmost column.
func splitMultilineTableCells3445(rawLine string) (cells [maxMultilineTableCols3445]string, count int, isTable bool) {
	hi := len(rawLine)
	for hi > 0 && (rawLine[hi-1] == '\r' || rawLine[hi-1] == ' ' || rawLine[hi-1] == '\t') {
		hi--
	}
	lo := 0
	for lo < hi && (rawLine[lo] == ' ' || rawLine[lo] == '\t') {
		lo++
	}
	for lo < hi && rawLine[lo] == '>' {
		lo++
		for lo < hi && (rawLine[lo] == '>' || rawLine[lo] == ' ' || rawLine[lo] == '\t') {
			lo++
		}
	}
	if lo >= hi || rawLine[lo] != '|' {
		return cells, 0, false
	}
	lo++
	if hi > lo && rawLine[hi-1] == '|' {
		hi--
	}
	if strings.IndexByte(rawLine[lo:hi], '|') < 0 {
		return cells, 0, false
	}
	segStart := lo
	for i := lo; i <= hi; i++ {
		if i < hi && rawLine[i] != '|' {
			continue
		}
		cell := strings.Trim(rawLine[segStart:i], " \t")
		if count < maxMultilineTableCols3445 {
			cells[count] = cell
			count++
		} else {
			// Retain the rightmost cell in slot 7 when a row exceeds 8 columns.
			cells[maxMultilineTableCols3445-1] = cell
		}
		segStart = i + 1
	}
	return cells, count, count >= 2
}

// isTableAlignmentCell3445 matches Markdown table alignment cells (e.g. ---,
// :---, ---:, :---:) so header separators flush column runs cleanly.
func isTableAlignmentCell3445(s string) bool {
	if len(s) < 3 {
		return false
	}
	dashes := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '-':
			dashes++
		case ':':
			if i != 0 && i != len(s)-1 {
				return false
			}
		default:
			return false
		}
	}
	return dashes >= 2
}

type multilineTableTracker3445 struct {
	cols     [maxMultilineTableCols3445][]string
	colBytes [maxMultilineTableCols3445]int
	active   bool
}

func (t *multilineTableTracker3445) flushCol(idx int, flushFn func([]string, int)) {
	if len(t.cols[idx]) >= 2 && t.colBytes[idx] >= 12 {
		lines := t.cols[idx]
		total := t.colBytes[idx]
		t.cols[idx] = lines[:0]
		t.colBytes[idx] = 0
		flushFn(lines, total)
		return
	}
	t.cols[idx] = t.cols[idx][:0]
	t.colBytes[idx] = 0
}

func (t *multilineTableTracker3445) flushAll(flushFn func([]string, int)) {
	if !t.active {
		return
	}
	for c := 0; c < maxMultilineTableCols3445; c++ {
		if len(t.cols[c]) > 0 {
			t.flushCol(c, flushFn)
		}
	}
	t.active = false
}

func (t *multilineTableTracker3445) feedRow(
	cells [maxMultilineTableCols3445]string,
	nCells int,
	allowBlankLines bool,
	skipToken func(string) bool,
	flushFn func([]string, int),
) {
	t.active = true
	for c := nCells; c < maxMultilineTableCols3445; c++ {
		if len(t.cols[c]) > 0 {
			t.flushCol(c, flushFn)
		}
	}
	for c := 0; c < nCells; c++ {
		cell := cells[c]
		if cell == "" {
			if !allowBlankLines {
				t.flushCol(c, flushFn)
			}
			continue
		}
		if isTableAlignmentCell3445(cell) {
			t.flushCol(c, flushFn)
			continue
		}
		unwrapped := stripMultilineLineWrapperFast3432(cell)
		if isMultilineRuleSeparator3366(unwrapped) || !isCompactBase64Token(unwrapped) ||
			(strings.ContainsRune(unwrapped, '/') && (isMediaTypeShape(unwrapped) || looksLikeBenignSlashToken(unwrapped))) ||
			(skipToken != nil && skipToken(unwrapped)) {
			t.flushCol(c, flushFn)
			continue
		}
		t.cols[c] = append(t.cols[c], unwrapped)
		t.colBytes[c] += len(unwrapped)
		if strings.HasSuffix(unwrapped, "=") {
			t.flushCol(c, flushFn)
		}
	}
}

// scanDataURIHeaderOWSClosedBefore3445 scans a data: URI header span
// [headerStart, hdrComma) tracking RFC 2045 quoted-string parameters and
// balanced bracket depth for (), [], and {} so a closing delimiter inside a
// quoted parameter (e.g. name=")" or charset="utf-8) ") never prematurely
// truncates the URI.
func scanDataURIHeaderOWSClosedBefore3445(s string, headerStart, hdrComma int, openDelim, closeDelim byte) (closedBefore bool, nestedDepth int) {
	inQuote := false
	escaped := false
	trackBracket := openDelim == '(' || openDelim == '[' || openDelim == '{'
	for k := headerStart; k < hdrComma; k++ {
		c := s[k]
		if inQuote {
			if escaped {
				escaped = false
				continue
			}
			if c == '\\' {
				escaped = true
				continue
			}
			if c == '"' {
				inQuote = false
			}
			continue
		}
		if c == '"' && closeDelim != '"' {
			inQuote = true
			continue
		}
		if trackBracket {
			if c == openDelim {
				nestedDepth++
				continue
			}
			if c == closeDelim && nestedDepth > 0 {
				nestedDepth--
				continue
			}
		}
		if c == closeDelim {
			if closeDelim == '\'' && !canCloseSingleQuotedCandidate(s, k, false) {
				continue
			}
			return true, nestedDepth
		}
	}
	return false, nestedDepth
}

// needsInvisibleOrFullwidthNormalizeFast3445 stages large strings through a
// non-escaping 4 KiB stack buffer so sparse/trailing UTF-8 (e.g. 480 KiB
// ASCII + trailing non-ASCII rune) avoids hundreds of thousands of per-byte
// TSAN race-detector reads while preserving exact semantics.
func needsInvisibleOrFullwidthNormalizeFast3445(s string) bool {
	var buf [4096]byte
	for off := 0; off < len(s); {
		m := copy(buf[:], s[off:])
		for j := 0; j < m; j++ {
			c := buf[j]
			if c >= 0x80 {
				return needsInvisibleOrFullwidthNormalizeSlow3305(s, off+j)
			}
			if isNonWhitespaceASCIICtrl3338(c) {
				return true
			}
		}
		off += m
	}
	return false
}

// isPlainShortAlnumLine3445 fast-paths 1..4-char ASCII alphanumeric lines
// without leading/trailing whitespace or punctuation so scanMultilineWrappedBase64Pass3338
// skips prefix/wrapper/UUID/hex/tag helpers on large narrow multiline inputs.
func isPlainShortAlnumLine3445(line string) bool {
	n := len(line)
	if n == 0 || n > 4 {
		return false
	}
	for i := 0; i < n; i++ {
		if !isAlphaNum(line[i]) {
			return false
		}
	}
	return true
}

// countRepeatingShortLine3445 counts consecutive byte-identical repetitions of
// pat (starting at start in raw) using uninstrumented SIMD string equality so
// massive homogeneous narrow stacks (e.g. 160,000x "a\n") collapse in O(N)
// without allocating a 160k-element []string slice while preserving exact
// mod-4 length parity and oversized_base64 byte counts.
func countRepeatingShortLine3445(raw, pat string, start int) (reps int, nextStart int) {
	pl := len(pat)
	if pl == 0 || pl > 8 || start+pl > len(raw) {
		return 0, start
	}
	n := len(raw)
	pos := start
	for pos+pl <= n && raw[pos:pos+pl] == pat {
		reps++
		pos += pl
	}
	return reps, pos
}

// skipRepeatedNoOpUnit3445 skips consecutive byte-identical copies of a proven
// non-emitting delimited group unit raw[groupStart:afterGroup] (terminated by
// an ASCII space directly before a delimiter-token byte) while keeping the
// final copy for full loop boundary evaluation.
func skipRepeatedNoOpUnit3445(raw string, groupStart, afterGroup int) int {
	unitLen := afterGroup - groupStart
	if unitLen < 2 || unitLen > 64 || afterGroup+unitLen >= len(raw) {
		return afterGroup
	}
	unit := raw[groupStart:afterGroup]
	first := unit[0]
	pos := afterGroup
	n := len(raw)
	for pos+unitLen < n && raw[pos+unitLen] == first && raw[pos:pos+unitLen] == unit {
		pos += unitLen
	}
	return pos
}
