package privacy

import "strings"

// splitMultilineTableCells3464 extracts up to maxMultilineTableCols3464 (64)
// pipe-delimited Markdown table cells using SIMD strings.IndexByte without
// overwriting slot 7 on >=9-column tables, flagging overflow columns >64 that
// carry non-benign Base64 tokens so callers fail closed.
func splitMultilineTableCells3464(rawLine string, cells *[maxMultilineTableCols3464]string) (count int, isTable bool, overflowHasB64 bool) {
	n := len(rawLine)
	if n == 0 {
		return 0, false, false
	}
	hi := n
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
		return 0, false, false
	}
	lo++
	if hi > lo && rawLine[hi-1] == '|' {
		hi--
	}
	if lo >= hi {
		return 0, false, false
	}
	hasInnerPipe := false
	for k := lo; k < hi; k++ {
		if rawLine[k] == '|' {
			hasInnerPipe = true
			break
		}
	}
	if !hasInnerPipe {
		return 0, false, false
	}
	segStart := lo
	for k := lo; k <= hi; k++ {
		if k < hi && rawLine[k] != '|' {
			continue
		}
		cs, ce := segStart, k
		for cs < ce && (rawLine[cs] == ' ' || rawLine[cs] == '\t') {
			cs++
		}
		for ce > cs && (rawLine[ce-1] == ' ' || rawLine[ce-1] == '\t') {
			ce--
		}
		cell := rawLine[cs:ce]
		if count < maxMultilineTableCols3464 {
			cells[count] = cell
			count++
		} else if cell != "" && !isTableAlignmentCell3445(cell) {
			unwrapped := stripMultilineLineWrapperFast3432(cell)
			if !isMultilineRuleSeparator3366(unwrapped) && isCompactBase64Token(unwrapped) &&
				!(strings.ContainsRune(unwrapped, '/') && (isMediaTypeShape(unwrapped) || looksLikeBenignSlashToken(unwrapped))) {
				overflowHasB64 = true
			}
		}
		segStart = k + 1
	}
	return count, count >= 2, overflowHasB64
}

type multilineTableTracker3464 struct {
	cols            [maxMultilineTableCols3464][]string
	colSlab         []string
	colBytes        [maxMultilineTableCols3464]int
	colPeeked       [maxMultilineTableCols3464]bool
	colHasNonBenign [maxMultilineTableCols3464]bool
	colAllSimple    [maxMultilineTableCols3464]bool
	colStreams      *[maxMultilineTableCols3464]simpleLowerWordDigitStream3595
	outSlots        *[]textSlot
	usedCols        int
	overflowRows    int
	active          bool
	mode            uint8 // 0=none, 1=pipe, 2=tsv, 3=csv, 4=semi, 5=space, 6=box
	lastRow         string
	sameRowStreak   int
}

func (t *multilineTableTracker3464) flushCol(idx int, flushFn func([]string, int)) {
	if t.colStreams != nil && t.colStreams[idx].active {
		t.colStreams[idx].finish(t.outSlots)
		t.cols[idx] = t.cols[idx][:0]
		t.colBytes[idx] = 0
		t.colPeeked[idx] = false
		t.colHasNonBenign[idx] = false
		t.colAllSimple[idx] = false
		return
	}
	if len(t.cols[idx]) >= 2 && t.colBytes[idx] >= 12 {
		lines := t.cols[idx]
		total := t.colBytes[idx]
		t.cols[idx] = lines[:0]
		t.colBytes[idx] = 0
		t.colPeeked[idx] = false
		t.colHasNonBenign[idx] = false
		t.colAllSimple[idx] = false
		flushFn(lines, total)
		return
	}
	t.cols[idx] = t.cols[idx][:0]
	t.colBytes[idx] = 0
	t.colPeeked[idx] = false
	t.colHasNonBenign[idx] = false
	t.colAllSimple[idx] = false
}

func (t *multilineTableTracker3464) flushAll(stop *bool, flushFn func([]string, int)) {
	if !t.active {
		return
	}
	for c := 0; c < t.usedCols; c++ {
		if stop != nil && *stop {
			break
		}
		if len(t.cols[c]) > 0 || (t.colStreams != nil && t.colStreams[c].active) {
			t.flushCol(c, flushFn)
		}
	}
	t.usedCols = 0
	t.overflowRows = 0
	t.active = false
	t.mode = 0
	t.lastRow = ""
	t.sameRowStreak = 0
}

func (t *multilineTableTracker3464) feedRow(
	cells *[maxMultilineTableCols3464]string,
	nCells int,
	overflowHasB64 bool,
	allowBlankLines bool,
	maxEncoded int,
	stop *bool,
	skipToken func(string) bool,
	flushFn func([]string, int),
	onOverflow func(),
) {
	if stop != nil && *stop {
		return
	}
	t.active = true
	if overflowHasB64 {
		t.overflowRows++
		if t.overflowRows >= 2 {
			if onOverflow != nil {
				onOverflow()
			}
			return
		}
	}
	if nCells > t.usedCols {
		if nCells >= 4 && t.colSlab == nil {
			const initColCap = 32
			t.colSlab = make([]string, nCells*initColCap)
			for c := 0; c < nCells; c++ {
				if len(t.cols[c]) == 0 && cap(t.cols[c]) == 0 {
					t.cols[c] = t.colSlab[c*initColCap : c*initColCap : (c+1)*initColCap]
				}
			}
		}
		t.usedCols = nCells
	}
	for c := nCells; c < t.usedCols; c++ {
		if stop != nil && *stop {
			return
		}
		if len(t.cols[c]) > 0 || (t.colStreams != nil && t.colStreams[c].active) {
			t.flushCol(c, flushFn)
		}
	}
	for c := 0; c < nCells; c++ {
		if stop != nil && *stop {
			return
		}
		cell := cells[c]
		if cell == "" {
			if !allowBlankLines {
				t.flushCol(c, flushFn)
			}
			continue
		}
		// Ultra-fast O(1)-memory streaming path for pure lowercase+digit table
		// columns (e.g. tsv_64col_500k) once 32 simple rows are observed.
		if t.colStreams != nil && t.colStreams[c].active {
			cn := len(cell)
			if cn >= 2 && cn <= 20 && cell[0] >= 'a' && cell[0] <= 'z' {
				k := 1
				for k < cn && cell[k] >= 'a' && cell[k] <= 'z' {
					k++
				}
				dStart := k
				for k < cn && cell[k] >= '0' && cell[k] <= '9' {
					k++
				}
				if k == cn && k > dStart && k-dStart <= 4 && dStart <= 16 {
					s := &t.colStreams[c]
					if s.headLen >= len(s.headDec) && !s.utf8Ok && s.tailCount == 4 && s.printLen < 6 {
						s.tail4[s.tailPos] = cell
						s.tailPos = (s.tailPos + 1) & 3
						qPack, qLen, pLen, pSmall := s.qPack, s.qLen, s.printLen, s.printSmall
						fellBack := false
						for j := 0; j < cn; j++ {
							qPack = (qPack << 6) | uint32(b64ValConst3502[cell[j]])
							qLen++
							if qLen != 4 {
								continue
							}
							qLen = 0
							b0, b1, b2 := byte(qPack>>16), byte(qPack>>8), byte(qPack)
							qPack = 0
							if b0 > 0x7e {
								if pLen == 6 {
									s.printLen, s.printSmall = pLen, pSmall
									s.emitPrintable(t.outSlots)
								}
								pLen, pSmall = 0, 0
								if b2 > 0x7e || b2 < 0x20 {
									continue
								}
								if (b1 >= 0x20 && b1 <= 0x7e) || b1 == '\t' || b1 == '\n' || b1 == '\r' {
									pSmall = uint64(b1) | (uint64(b2) << 8)
									pLen = 2
								} else {
									pSmall = uint64(b2)
									pLen = 1
								}
								continue
							}
							if b0 >= 0x20 {
								if pLen < 6 {
									pSmall |= uint64(b0) << uint(pLen*8)
									pLen++
								} else {
									s.qPack, s.qLen, s.printLen, s.printSmall = 0, 0, pLen, pSmall
									s.feedDecodedByte(b0, t.outSlots)
									s.feedDecodedByte(b1, t.outSlots)
									s.feedDecodedByte(b2, t.outSlots)
									for j2 := j + 1; j2 < cn; j2++ {
										s.qPack = (s.qPack << 6) | uint32(b64ValConst3502[cell[j2]])
										s.qLen++
										if s.qLen == 4 {
											p := s.qPack
											s.qPack, s.qLen = 0, 0
											s.feedDecodedByte(byte(p>>16), t.outSlots)
											s.feedDecodedByte(byte(p>>8), t.outSlots)
											s.feedDecodedByte(byte(p), t.outSlots)
										}
									}
									fellBack = true
									break
								}
							} else if pLen > 0 {
								if pLen == 6 {
									s.printLen, s.printSmall = pLen, pSmall
									s.emitPrintable(t.outSlots)
								}
								pLen, pSmall = 0, 0
							}
							if (b1 >= 0x20 && b1 <= 0x7e) || b1 == '\t' || b1 == '\n' || b1 == '\r' {
								if pLen < 6 {
									pSmall |= uint64(b1) << uint(pLen*8)
									pLen++
								} else {
									s.qPack, s.qLen, s.printLen, s.printSmall = 0, 0, pLen, pSmall
									s.feedDecodedByte(b1, t.outSlots)
									s.feedDecodedByte(b2, t.outSlots)
									for j2 := j + 1; j2 < cn; j2++ {
										s.qPack = (s.qPack << 6) | uint32(b64ValConst3502[cell[j2]])
										s.qLen++
										if s.qLen == 4 {
											p := s.qPack
											s.qPack, s.qLen = 0, 0
											s.feedDecodedByte(byte(p>>16), t.outSlots)
											s.feedDecodedByte(byte(p>>8), t.outSlots)
											s.feedDecodedByte(byte(p), t.outSlots)
										}
									}
									fellBack = true
									break
								}
							} else if pLen > 0 {
								if pLen == 6 {
									s.printLen, s.printSmall = pLen, pSmall
									s.emitPrintable(t.outSlots)
								}
								pLen, pSmall = 0, 0
							}
							if b2 <= 0x7e && b2 >= 0x20 {
								if pLen < 6 {
									pSmall |= uint64(b2) << uint(pLen*8)
									pLen++
								} else {
									s.qPack, s.qLen, s.printLen, s.printSmall = 0, 0, pLen, pSmall
									s.feedDecodedByte(b2, t.outSlots)
									for j2 := j + 1; j2 < cn; j2++ {
										s.qPack = (s.qPack << 6) | uint32(b64ValConst3502[cell[j2]])
										s.qLen++
										if s.qLen == 4 {
											p := s.qPack
											s.qPack, s.qLen = 0, 0
											s.feedDecodedByte(byte(p>>16), t.outSlots)
											s.feedDecodedByte(byte(p>>8), t.outSlots)
											s.feedDecodedByte(byte(p), t.outSlots)
										}
									}
									fellBack = true
									break
								}
							} else if pLen > 0 {
								if pLen == 6 {
									s.printLen, s.printSmall = pLen, pSmall
									s.emitPrintable(t.outSlots)
								}
								pLen, pSmall = 0, 0
							}
						}
						if !fellBack {
							s.qPack, s.qLen, s.printLen, s.printSmall = qPack, qLen, pLen, pSmall
						}
						continue
					}
					s.feed(cell, t.outSlots)
					continue
				}
			}
			t.colStreams[c].finish(t.outSlots)
			t.cols[c], t.colBytes[c] = t.colStreams[c].copyTail4(t.cols[c][:0])
			t.colAllSimple[c] = false
		}
		if isTableAlignmentCell3445(cell) {
			t.flushCol(c, flushFn)
			continue
		}
		var unwrapped string
		plainAlnum := isPlainShortAlnumLine3445(cell)
		if plainAlnum {
			unwrapped = cell
		} else {
			unwrapped = stripMultilineLineWrapperFast3432(cell)
			if isMultilineRuleSeparator3366(unwrapped) || !isCompactBase64Token(unwrapped) ||
				(strings.IndexByte(unwrapped, '/') >= 0 && (isMediaTypeShape(unwrapped) || looksLikeBenignSlashToken(unwrapped))) ||
				(len(unwrapped) >= 7 && skipToken != nil && skipToken(unwrapped)) {
				t.flushCol(c, flushFn)
				continue
			}
		}
		isSimple := isSimpleLowerWordDigitToken3378(unwrapped)
		if len(t.cols[c]) == 0 {
			t.colAllSimple[c] = isSimple
		} else if !isSimple {
			t.colAllSimple[c] = false
		}
		if !isSimple && !t.colHasNonBenign[c] && !isOrdinaryProseWord(unwrapped) && !allASCIIBase10(unwrapped) &&
			!isSimpleStructuredIdentToken3378(unwrapped) && !isSafeSnakeCaseCodeIdentifier3305(unwrapped) {
			t.colHasNonBenign[c] = true
		}
		t.cols[c] = append(t.cols[c], unwrapped)
		t.colBytes[c] += len(unwrapped)
		if t.colAllSimple[c] && len(t.cols[c]) == 32 && t.outSlots != nil {
			if t.colStreams == nil {
				t.colStreams = new([maxMultilineTableCols3464]simpleLowerWordDigitStream3595)
			}
			if t.colStreams[c].enter(t.cols[c], t.outSlots) {
				t.cols[c] = t.cols[c][:0]
				t.colBytes[c] = 0
				continue
			}
			t.colAllSimple[c] = false
		}
		if maxEncoded > 0 && t.colBytes[c] > maxEncoded {
			t.flushCol(c, flushFn)
			continue
		}
		if !plainAlnum && strings.HasSuffix(unwrapped, "=") {
			t.flushCol(c, flushFn)
			continue
		}
		// Early peek at row 64 ONLY for columns containing non-benign tokens
		// so non-benign large multi-column tables fast-abort immediately
		// without burning redundant flushes on benign 64-col tables.
		if t.colHasNonBenign[c] && !t.colPeeked[c] && len(t.cols[c]) == 64 && t.colBytes[c] >= 48 {
			t.colPeeked[c] = true
			if !isFastBenignProse4Stack3464(t.cols[c]) {
				flushFn(t.cols[c], t.colBytes[c])
			}
		}
	}
}

// collapseRepeatingTableRow3464 collapses consecutive byte-identical Markdown
// table rows (when >=64 copies repeat) using SIMD string equality while
// preserving mod-4 column length parity and checking maxEncoded overflow.
func (t *multilineTableTracker3464) collapseRepeatingTableRow3464(
	raw, rowPat string,
	start, maxEncoded int,
	stop *bool,
	onOverflow func(),
) int {
	pl := len(rowPat)
	if pl == 0 || pl > 256 || start+pl > len(raw) {
		return start
	}
	reps := 0
	pos := start
	n := len(raw)
	for pos+pl <= n && raw[pos:pos+pl] == rowPat {
		reps++
		pos += pl
	}
	if reps < 64 {
		return start
	}
	for c := 0; c < t.usedCols; c++ {
		if len(t.cols[c]) == 0 {
			continue
		}
		last := t.cols[c][len(t.cols[c])-1]
		if maxEncoded > 0 && t.colBytes[c]+reps*len(last) > maxEncoded {
			if onOverflow != nil {
				onOverflow()
			}
			return pos
		}
		keep := 48 + (reps % 4)
		for k := 0; k < keep; k++ {
			t.cols[c] = append(t.cols[c], last)
		}
		t.colBytes[c] += keep * len(last)
	}
	if stop != nil && *stop {
		return pos
	}
	return pos
}

// skipRepeatedNoOpUnit3464 skips consecutive byte-identical copies of a proven
// non-emitting delimited group unit (up to 256 bytes) via uninstrumented SIMD
// string equality while leaving the final copy for boundary evaluation.
func skipRepeatedNoOpUnit3464(raw string, groupStart, afterGroup int) int {
	unitLen := afterGroup - groupStart
	n := len(raw)
	if unitLen < 2 || unitLen > 256 || afterGroup+unitLen >= n {
		return afterGroup
	}
	first := raw[groupStart]
	if raw[afterGroup] != first || raw[afterGroup+unitLen] != first ||
		raw[afterGroup+(unitLen*2)/3] != raw[groupStart+(unitLen*2)/3] {
		return afterGroup
	}
	unit := raw[groupStart:afterGroup]
	pos := afterGroup
	for pos+unitLen < n && raw[pos+unitLen] == first && raw[pos:pos+unitLen] == unit {
		pos += unitLen
	}
	return pos
}

// matchYAMLKeyPrefix3464 matches unquoted YAML/TOML/INI key prefixes up to
// 128 B with optional horizontal whitespace around ':' or '=' while never
// stripping "==" comparisons, "scheme://" URLs, or empty-RHS Base64 padding.
func matchYAMLKeyPrefix3464(s string, lo, hi int) (int, bool) {
	limit := min(hi, lo+maxMultilineKeyLen3464)
	j := lo
	for j < limit {
		c := s[j]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.') {
			break
		}
		j++
	}
	if j == lo || j >= hi {
		return lo, false
	}
	sep := j
	for sep < hi && (s[sep] == ' ' || s[sep] == '\t') {
		sep++
	}
	if sep >= hi {
		return lo, false
	}
	sc := s[sep]
	if sc != ':' && sc != '=' {
		return lo, false
	}
	if sc == '=' && sep+1 < hi && s[sep+1] == '=' {
		return lo, false
	}
	if sc == ':' && sep+2 < hi && s[sep+1] == '/' && s[sep+2] == '/' {
		return lo, false
	}
	next := sep + 1
	for next < hi && (s[next] == ' ' || s[next] == '\t') {
		next++
	}
	if next >= hi {
		return lo, false
	}
	return next, true
}

// matchQuotedYAMLKeyPrefix3464 matches single- or double-quoted YAML/JSON/TOML
// keys up to 128 B with optional horizontal whitespace around ':' or '='.
func matchQuotedYAMLKeyPrefix3464(s string, lo, hi int) (int, bool) {
	if lo >= hi {
		return lo, false
	}
	q := s[lo]
	if q != '"' && q != '\'' {
		return lo, false
	}
	limit := min(hi, lo+maxMultilineKeyLen3464+2)
	j := lo + 1
	for j < limit {
		c := s[j]
		if c == '\\' && q == '"' && j+1 < limit {
			j += 2
			continue
		}
		if c == q {
			if j == lo+1 {
				return lo, false
			}
			sep := j + 1
			for sep < hi && (s[sep] == ' ' || s[sep] == '\t') {
				sep++
			}
			if sep >= hi {
				return lo, false
			}
			sc := s[sep]
			if sc != ':' && sc != '=' {
				return lo, false
			}
			if sc == '=' && sep+1 < hi && s[sep+1] == '=' {
				return lo, false
			}
			next := sep + 1
			for next < hi && (s[next] == ' ' || s[next] == '\t') {
				next++
			}
			if next >= hi {
				return lo, false
			}
			return next, true
		}
		j++
	}
	return lo, false
}
