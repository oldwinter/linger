package privacy

import (
	"encoding/base64"
	"strings"
)

const (
	maxShortSegPrefixSkip3502 = 4
	maxShortSegStripStack3502 = 512

	shortSegMaskSlash3502 uint8 = 1 << iota
	shortSegMaskDash3502
	shortSegMaskUnder3502
	shortSegMaskPlus3502
)

func isSepInMask3502(c byte, mask uint8) bool {
	switch c {
	case '/':
		return mask&shortSegMaskSlash3502 != 0
	case '-':
		return mask&shortSegMaskDash3502 != 0
	case '_':
		return mask&shortSegMaskUnder3502 != 0
	case '+':
		return mask&shortSegMaskPlus3502 != 0
	default:
		return false
	}
}

// isSyntacticallyDecodableBase64Bytes3502 is the []byte zero-allocation
// counterpart to isSyntacticallyDecodableBase643378.
func isSyntacticallyDecodableBase64Bytes3502(b []byte) bool {
	n := len(b)
	if n < 4 || n%4 == 1 {
		return false
	}
	var hasStdSym, hasURLSym, sawPad bool
	padCount := 0
	for i := 0; i < n; i++ {
		c := b[i]
		if c == '=' {
			sawPad = true
			padCount++
			if padCount > 2 {
				return false
			}
			continue
		}
		if sawPad || base64ValTable3305[c] == -1 {
			return false
		}
		switch c {
		case '+', '/':
			hasStdSym = true
		case '-', '_':
			hasURLSym = true
		}
	}
	if hasStdSym && hasURLSym {
		return false
	}
	if sawPad && n%4 != 0 {
		return false
	}
	return true
}

func decodeStackBase64Bytes3502(src []byte, dst []byte) ([]byte, bool) {
	n := len(src)
	if n < 4 || n%4 == 1 {
		return nil, false
	}
	var hasStdSym, hasURLSym, hasPad bool
	for i := 0; i < n; i++ {
		switch src[i] {
		case '+', '/':
			hasStdSym = true
		case '-', '_':
			hasURLSym = true
		case '=':
			hasPad = true
		}
	}
	if hasStdSym && hasURLSym {
		return nil, false
	}
	var enc *base64.Encoding
	switch {
	case hasURLSym && hasPad:
		enc = base64.URLEncoding
	case hasURLSym:
		enc = base64.RawURLEncoding
	case hasPad:
		enc = base64.StdEncoding
	default:
		enc = base64.RawStdEncoding
	}
	decLen := enc.DecodedLen(n)
	if decLen > cap(dst) {
		dst = make([]byte, decLen)
	} else {
		dst = dst[:decLen]
	}
	written, err := enc.Decode(dst, src)
	if err != nil || written == 0 {
		return nil, false
	}
	return dst[:written], true
}

func inspectStrippedShortSegCand3502(
	origTok string,
	stripped []byte,
	allLowerNoEqPlus bool,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
	decBuf []byte,
) bool {
	if len(stripped) < 12 {
		return false
	}
	if allLowerNoEqPlus && isLowerBytesBase64DecodeSkip3502(stripped) {
		return false
	}
	if !isSyntacticallyDecodableBase64Bytes3502(stripped) {
		return false
	}
	dec, ok := decodeStackBase64Bytes3502(stripped, decBuf)
	if !ok || len(dec) == 0 {
		return false
	}
	if isValidAuditableTextBytes(dec) {
		inspectDecodedBase64Bytes(string(stripped), dec, depth, trusted, slots)
		return true
	}
	if !allLowerNoEqPlus {
		if _, ok16 := decodeUTF16TextIfLikely(dec); ok16 {
			inspectDecodedBase64Bytes(string(stripped), dec, depth, trusted, slots)
			return true
		}
		if _, ok32 := decodeUTF32TextIfLikely(dec); ok32 {
			inspectDecodedBase64Bytes(string(stripped), dec, depth, trusted, slots)
			return true
		}
	}
	if hasBinaryFileMagic(dec) || (!allLowerNoEqPlus && isAllUpperEqualShortSegBinary3464(origTok, dec)) {
		if trusted != nil {
			recordStrictFastAbort3464(trusted, strictBinaryBase64RecordKind, "opaque_binary_base64", len(origTok))
		}
		inspectDecodedBase64Bytes(string(stripped), dec, depth, trusted, slots)
		return true
	}
	if allLowerNoEqPlus {
		return false
	}
	// Check stripped-printable deterministic secrets (zero FP because
	// appendStrippedPrintableBase64Slot3378 requires a deterministic entity hit
	// when printable ratio < 75%, and only runs when >=11 printable bytes exist).
	printableCount := 0
	for _, c := range dec {
		if (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r' {
			printableCount++
		}
	}
	if printableCount >= 11 && printableCount < len(dec) {
		appendStrippedPrintableBase64Slot3378(dec, depth, slots)
	}
	return false
}

// first4NonSepInvalidUTF8AndNoMagic3502 inspects the first 4 non-separator
// bytes of tok[start:] directly on immutable string bytes with zero raceread
// calls, rejecting pure lowercase/digit candidates whose first decoded quantum
// cannot start valid UTF-8 or file magic.
func first4NonSepInvalidUTF8AndNoMagic3502(tok string, start int, sep byte) bool {
	var q0, q1, q2, q3 int8
	got := 0
	for i := start; i < len(tok); i++ {
		c := tok[i]
		if c == sep {
			continue
		}
		v := base64ValNoRace3502(c)
		if v < 0 {
			return true
		}
		switch got {
		case 0:
			q0 = v
		case 1:
			q1 = v
		case 2:
			q2 = v
		default:
			q3 = v
			return firstQuantumInvalidUTF8AndNoMagic3502(q0, q1, q2, q3)
		}
		got++
	}
	return true
}

// stripAndInspectShortSeg3502 strips sep from tok[start:] into a non-escaping
// stack buffer and invokes inspectStrippedShortSegCand3502. Kept as a separate
// non-closure helper so the 1 KiB stack buffers are never zero-initialized when
// first4NonSepInvalidUTF8AndNoMagic3502 rejects pure lowercase tokens in O(1).
func stripAndInspectShortSeg3502(
	origTok string,
	tok string,
	start int,
	sep byte,
	allLowerNoEqPlus bool,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) bool {
	var stripStack [maxShortSegStripStack3502]byte
	var decStack [maxShortSegStripStack3502]byte
	rem := len(tok) - start
	var dst []byte
	if rem <= len(stripStack) {
		dst = stripStack[:0]
	} else {
		dst = make([]byte, 0, rem)
	}
	for i := start; i < len(tok); i++ {
		if tok[i] != sep {
			dst = append(dst, tok[i])
		}
	}
	return inspectStrippedShortSegCand3502(origTok, dst, allLowerNoEqPlus, depth, trusted, slots, decStack[:])
}

func probeDelimitedSep3502(
	tok string,
	sep byte,
	sepCount int,
	allLowerNoEqPlus bool,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) bool {
	if sepCount < 2 {
		return false
	}
	n := len(tok)
	firstNonSep := 0
	for firstNonSep < n && tok[firstNonSep] == sep {
		firstNonSep++
	}
	if firstNonSep < n {
		c0 := tok[firstNonSep]
		skip0 := allLowerNoEqPlus && ((c0 >= 'g' && c0 <= 'v' && c0 != 'i') || first4NonSepInvalidUTF8AndNoMagic3502(tok, firstNonSep, sep))
		if !skip0 {
			if stripAndInspectShortSeg3502(tok, tok, 0, sep, allLowerNoEqPlus, depth, trusted, slots) {
				return true
			}
		}
	}
	// Also probe bounded suffixes after leading benign path/prefix segments
	// (e.g. "/api/NDE1/LTU1/LTY3/ODk" or "prefix-NDE1-LTU1-LTY3-ODk").
	limit := min(sepCount-1, maxShortSegPrefixSkip3502)
	skipped := 0
	for i := 0; i < n && skipped < limit; i++ {
		if tok[i] != sep {
			continue
		}
		skipped++
		sPos := i + 1
		if sPos >= n || n-sPos < 14 {
			break
		}
		if allLowerNoEqPlus {
			c0 := tok[sPos]
			if (c0 >= 'g' && c0 <= 'v' && c0 != 'i') || first4NonSepInvalidUTF8AndNoMagic3502(tok, sPos, sep) {
				continue
			}
		}
		if stripAndInspectShortSeg3502(tok[sPos:], tok, sPos, sep, allLowerNoEqPlus, depth, trusted, slots) {
			return true
		}
	}
	return false
}

// needsShortSegProbe3502 is a zero-raceread leaf prefilter (0 racefuncenter /
// racefuncexit / raceread under -race) that proves in O(1) per separator mask
// when a pure lowercase/digit token cannot decode to valid UTF-8 or file magic
// at the whole-token or bounded prefix-skip positions.
func needsShortSegProbe3502(tok string, slashCnt, dashCnt, underCnt int, hasUpper, hasPlus, hasEq bool) bool {
	n := len(tok)
	if n < 14 || n > 4096 {
		return false
	}
	if hasUpper || hasPlus || hasEq {
		return true
	}
	totalSeps := slashCnt + dashCnt + underCnt
	if totalSeps < 2 {
		return false
	}
	if slashCnt == totalSeps {
		return needsSingleSepShortSegProbe3502(tok, '/', slashCnt-1)
	}
	if dashCnt == totalSeps {
		return needsSingleSepShortSegProbe3502(tok, '-', dashCnt-1)
	}
	if underCnt == totalSeps {
		return needsSingleSepShortSegProbe3502(tok, '_', underCnt-1)
	}
	// Build up to 4 separator bitmasks (each single present sep with cnt>=2,
	// plus the combined mask when >=2 distinct separator kinds appear) without
	// dynamic array indexing or non-inlined calls.
	var m0, m1, m2, m3 uint8
	var c0Lim, c1Lim, c2Lim, c3Lim int
	nMasks := 0
	if slashCnt >= 2 {
		m0 = shortSegMaskSlash3502
		c0Lim = slashCnt - 1
		nMasks = 1
	}
	if dashCnt >= 2 {
		switch nMasks {
		case 0:
			m0 = shortSegMaskDash3502
			c0Lim = dashCnt - 1
		default:
			m1 = shortSegMaskDash3502
			c1Lim = dashCnt - 1
		}
		nMasks++
	}
	if underCnt >= 2 {
		switch nMasks {
		case 0:
			m0 = shortSegMaskUnder3502
			c0Lim = underCnt - 1
		case 1:
			m1 = shortSegMaskUnder3502
			c1Lim = underCnt - 1
		default:
			m2 = shortSegMaskUnder3502
			c2Lim = underCnt - 1
		}
		nMasks++
	}
	distinct := 0
	var allMask uint8
	if slashCnt > 0 {
		distinct++
		allMask |= shortSegMaskSlash3502
	}
	if dashCnt > 0 {
		distinct++
		allMask |= shortSegMaskDash3502
	}
	if underCnt > 0 {
		distinct++
		allMask |= shortSegMaskUnder3502
	}
	if distinct >= 2 {
		switch nMasks {
		case 0:
			m0 = allMask
			c0Lim = totalSeps - 1
		case 1:
			m1 = allMask
			c1Lim = totalSeps - 1
		case 2:
			m2 = allMask
			c2Lim = totalSeps - 1
		default:
			m3 = allMask
			c3Lim = totalSeps - 1
		}
		nMasks++
	}
	for sIdx := 0; sIdx < nMasks; sIdx++ {
		var mask uint8
		var limit int
		switch sIdx {
		case 0:
			mask, limit = m0, c0Lim
		case 1:
			mask, limit = m1, c1Lim
		case 2:
			mask, limit = m2, c2Lim
		default:
			mask, limit = m3, c3Lim
		}
		if limit > maxShortSegPrefixSkip3502 {
			limit = maxShortSegPrefixSkip3502
		}
		// Check start=0, then after the first `limit` separator-run boundaries.
		pos := 0
		for attempt := 0; attempt <= limit; attempt++ {
			if attempt > 0 {
				found := false
				for pos < n {
					ch := tok[pos]
					isSep := (ch == '/' && mask&shortSegMaskSlash3502 != 0) ||
						(ch == '-' && mask&shortSegMaskDash3502 != 0) ||
						(ch == '_' && mask&shortSegMaskUnder3502 != 0)
					if isSep {
						for pos < n {
							ch2 := tok[pos]
							if !((ch2 == '/' && mask&shortSegMaskSlash3502 != 0) ||
								(ch2 == '-' && mask&shortSegMaskDash3502 != 0) ||
								(ch2 == '_' && mask&shortSegMaskUnder3502 != 0)) {
								break
							}
							pos++
						}
						found = true
						break
					}
					pos++
				}
				if !found || n-pos < 14 {
					break
				}
			}
			// Find first 4 non-sep bytes starting at pos.
			p := pos
			for p < n {
				ch := tok[p]
				if !((ch == '/' && mask&shortSegMaskSlash3502 != 0) ||
					(ch == '-' && mask&shortSegMaskDash3502 != 0) ||
					(ch == '_' && mask&shortSegMaskUnder3502 != 0)) {
					break
				}
				p++
			}
			if p >= n {
				break
			}
			c0 := tok[p]
			if c0 >= 'g' && c0 <= 'v' {
				continue
			}
			if p+1 < n {
				c1 := tok[p+1]
				c1Sep := (c1 == '/' && mask&shortSegMaskSlash3502 != 0) ||
					(c1 == '-' && mask&shortSegMaskDash3502 != 0) ||
					(c1 == '_' && mask&shortSegMaskUnder3502 != 0)
				if !c1Sep {
					if c0 == '/' && c1 != '9' && c1 != '6' && c1 != '3' {
						continue
					}
					if c0 >= '0' && c0 <= '9' && !((c1 >= 'o' && c1 <= 'r') || (c1 >= '4' && c1 <= '7')) {
						continue
					}
				}
			}
			var q0, q1, q2, q3 byte
			got := 0
			quanta := 0
			needCont := 0
			badChar := false
			validUTF8 := true
			for j := p; j < n && quanta < 4; j++ {
				ch := tok[j]
				if (ch == '/' && mask&shortSegMaskSlash3502 != 0) ||
					(ch == '-' && mask&shortSegMaskDash3502 != 0) ||
					(ch == '_' && mask&shortSegMaskUnder3502 != 0) {
					continue
				}
				var v byte
				switch {
				case ch >= 'a' && ch <= 'z':
					v = ch - 'a' + 26
				case ch >= '0' && ch <= '9':
					v = ch - '0' + 52
				case ch == '-':
					v = 62
				case ch == '/' || ch == '_':
					v = 63
				default:
					badChar = true
				}
				if badChar {
					break
				}
				switch got {
				case 0:
					q0 = v
					got = 1
					continue
				case 1:
					q1 = v
					got = 2
					continue
				case 2:
					q2 = v
					got = 3
					continue
				default:
					q3 = v
					got = 0
				}
				b0 := (q0 << 2) | (q1 >> 4)
				b1 := ((q1 & 0x0f) << 4) | (q2 >> 2)
				b2 := ((q2 & 0x03) << 6) | q3
				if quanta == 0 {
					if (b0 == 0x89 && b1 == 'P') || (b0 == 0xff && b1 == 0xd8) ||
						(b0 == 0xfe && b1 == 0xed) || (b0 == 0xfd && b1 == '7') ||
						(b0 == 0xca && b1 == 0xfe) || ((b0 == 0xce || b0 == 0xcf) && b1 == 0xfa) ||
						(b0 == 0x7f && b1 == 'E') {
						return true
					}
				}
				for k := 0; k < 3; k++ {
					var b byte
					switch k {
					case 0:
						b = b0
					case 1:
						b = b1
					default:
						b = b2
					}
					if needCont > 0 {
						if b < 0x80 || b > 0xbf {
							validUTF8 = false
							break
						}
						needCont--
					} else if b >= 0x80 {
						if b < 0xc2 || b > 0xf4 {
							validUTF8 = false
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
				if !validUTF8 {
					break
				}
				quanta++
			}
			if !badChar && validUTF8 && quanta > 0 {
				return true
			}
		}
	}
	return false
}

// isFastLowerSlashPath3502 is a zero-raceread leaf fast path for ordinary
// lowercase/digit/underscore/hyphen/dot slash paths with >=2 segments and
// every segment <20 bytes (0 racefuncenter/racefuncexit/raceread under -race).
func isFastLowerSlashPath3502(tok string) bool {
	n := len(tok)
	if n < 3 || n > 256 {
		return false
	}
	lo := 0
	hi := n
	for lo < hi && tok[lo] == '/' {
		lo++
	}
	for hi > lo && tok[hi-1] == '/' {
		hi--
	}
	if lo >= hi {
		return false
	}
	segCount := 0
	segStart := lo
	for i := lo; i <= hi; i++ {
		if i < hi && tok[i] != '/' {
			c := tok[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.') {
				return false
			}
			continue
		}
		if i-segStart >= 20 {
			return false
		}
		segCount++
		segStart = i + 1
	}
	return segCount >= 2
}

func first4NonMaskInvalidUTF8AndNoMagic3502(tok string, start int, mask uint8) bool {
	var q0, q1, q2, q3 int8
	got := 0
	for i := start; i < len(tok); i++ {
		c := tok[i]
		if isSepInMask3502(c, mask) {
			continue
		}
		v := base64ValNoRace3502(c)
		if v < 0 {
			return true
		}
		switch got {
		case 0:
			q0 = v
		case 1:
			q1 = v
		case 2:
			q2 = v
		default:
			q3 = v
			return firstQuantumInvalidUTF8AndNoMagic3502(q0, q1, q2, q3)
		}
		got++
	}
	return true
}

func stripMaskAndInspectShortSeg3502(
	origTok string,
	tok string,
	start int,
	mask uint8,
	allLowerNoEqPlus bool,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) bool {
	var stripStack [maxShortSegStripStack3502]byte
	var decStack [maxShortSegStripStack3502]byte
	rem := len(tok) - start
	var dst []byte
	if rem <= len(stripStack) {
		dst = stripStack[:0]
	} else {
		dst = make([]byte, 0, rem)
	}
	for i := start; i < len(tok); i++ {
		if !isSepInMask3502(tok[i], mask) {
			dst = append(dst, tok[i])
		}
	}
	return inspectStrippedShortSegCand3502(origTok, dst, allLowerNoEqPlus, depth, trusted, slots, decStack[:])
}

func probeDelimitedSepMask3502(
	tok string,
	mask uint8,
	totalSeps int,
	allLowerNoEqPlus bool,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) bool {
	if totalSeps < 2 {
		return false
	}
	n := len(tok)
	firstNonSep := 0
	for firstNonSep < n && isSepInMask3502(tok[firstNonSep], mask) {
		firstNonSep++
	}
	if firstNonSep < n {
		c0 := tok[firstNonSep]
		skip0 := allLowerNoEqPlus && ((c0 >= 'g' && c0 <= 'v' && c0 != 'i') || first4NonMaskInvalidUTF8AndNoMagic3502(tok, firstNonSep, mask))
		if !skip0 {
			if stripMaskAndInspectShortSeg3502(tok, tok, firstNonSep, mask, allLowerNoEqPlus, depth, trusted, slots) {
				return true
			}
		}
	}
	limit := min(totalSeps-1, maxShortSegPrefixSkip3502)
	skipped := 0
	for i := firstNonSep; i < n && skipped < limit; i++ {
		if !isSepInMask3502(tok[i], mask) {
			continue
		}
		for i+1 < n && isSepInMask3502(tok[i+1], mask) {
			i++
		}
		skipped++
		sPos := i + 1
		if sPos >= n || n-sPos < 14 {
			break
		}
		if allLowerNoEqPlus {
			c0 := tok[sPos]
			if (c0 >= 'g' && c0 <= 'v' && c0 != 'i') || first4NonMaskInvalidUTF8AndNoMagic3502(tok, sPos, mask) {
				continue
			}
		}
		if stripMaskAndInspectShortSeg3502(tok[sPos:], tok, sPos, mask, allLowerNoEqPlus, depth, trusted, slots) {
			return true
		}
	}
	return false
}

func stripPairLitAndInspectShortSeg3502(
	origTok string,
	tok string,
	start int,
	sep0, sep1 byte,
	allLowerNoEqPlus bool,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) bool {
	var stripStack [maxShortSegStripStack3502]byte
	var decStack [maxShortSegStripStack3502]byte
	rem := len(tok) - start
	var dst []byte
	if rem <= len(stripStack) {
		dst = stripStack[:0]
	} else {
		dst = make([]byte, 0, rem)
	}
	n := len(tok)
	for i := start; i < n; {
		if i+1 < n && tok[i] == sep0 && tok[i+1] == sep1 {
			i += 2
			continue
		}
		dst = append(dst, tok[i])
		i++
	}
	return inspectStrippedShortSegCand3502(origTok, dst, allLowerNoEqPlus, depth, trusted, slots, decStack[:])
}

func probeDelimitedPairLit3502(
	tok string,
	sep0, sep1 byte,
	allLowerNoEqPlus bool,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) bool {
	n := len(tok)
	count := 0
	for i := 0; i+1 < n; {
		if tok[i] == sep0 && tok[i+1] == sep1 {
			count++
			i += 2
			continue
		}
		i++
	}
	if count < 2 {
		return false
	}
	if stripPairLitAndInspectShortSeg3502(tok, tok, 0, sep0, sep1, allLowerNoEqPlus, depth, trusted, slots) {
		return true
	}
	limit := min(count-1, maxShortSegPrefixSkip3502)
	skipped := 0
	for i := 0; i+1 < n && skipped < limit; {
		if tok[i] == sep0 && tok[i+1] == sep1 {
			skipped++
			sPos := i + 2
			if sPos >= n || n-sPos < 14 {
				break
			}
			if stripPairLitAndInspectShortSeg3502(tok[sPos:], tok, sPos, sep0, sep1, allLowerNoEqPlus, depth, trusted, slots) {
				return true
			}
			i += 2
			continue
		}
		i++
	}
	return false
}

// probeDelimitedShortSegSecretsFast3502 closes P0-6 by stripping uniform,
// multi-char (e.g. "-/", "/-", "_-", "_/"), and mixed/alternating '-', '_',
// '/' (and '+') delimiters from >=3-segment Base64 tokens directly on
// immutable string bytes, decoding and inspecting for known secrets and binary
// magic BEFORE path/identifier whitelists can exempt the token.
func probeDelimitedShortSegSecretsFast3502(
	tok string,
	slashCnt, dashCnt, underCnt int,
	hasUpper, hasPlus, hasEq bool,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) bool {
	n := len(tok)
	if n < 14 || n > 4096 {
		return false
	}
	inspected := false
	// If tok has an assignment prefix (e.g. "key=NDE1-LTU1-LTY3-ODk"), also
	// probe the RHS after the first interior '='.
	if hasEq {
		firstEq := strings.IndexByte(tok, '=')
		if firstEq > 0 && firstEq < n-2 {
			rhsStart := firstEq + 1
			for rhsStart < n && tok[rhsStart] == '=' {
				rhsStart++
			}
			if n-rhsStart >= 14 {
				if probeDelimitedShortSegSecrets3502(tok[rhsStart:], depth, trusted, slots) {
					inspected = true
				}
			}
		}
	}
	totalSeps := slashCnt + dashCnt + underCnt
	if totalSeps < 2 {
		return inspected
	}
	allLowerNoEqPlus := !hasUpper && !hasPlus && !hasEq
	if slashCnt >= 2 && probeDelimitedSep3502(tok, '/', slashCnt, allLowerNoEqPlus, depth, trusted, slots) {
		inspected = true
	}
	if dashCnt >= 2 && probeDelimitedSep3502(tok, '-', dashCnt, allLowerNoEqPlus, depth, trusted, slots) {
		inspected = true
	}
	if underCnt >= 2 && probeDelimitedSep3502(tok, '_', underCnt, allLowerNoEqPlus, depth, trusted, slots) {
		inspected = true
	}
	if slashCnt > 0 && dashCnt > 0 {
		if probeDelimitedPairLit3502(tok, '-', '/', allLowerNoEqPlus, depth, trusted, slots) ||
			probeDelimitedPairLit3502(tok, '/', '-', allLowerNoEqPlus, depth, trusted, slots) ||
			probeDelimitedSepMask3502(tok, shortSegMaskSlash3502|shortSegMaskDash3502, slashCnt+dashCnt, allLowerNoEqPlus, depth, trusted, slots) {
			inspected = true
		}
	}
	if slashCnt > 0 && underCnt > 0 {
		if probeDelimitedPairLit3502(tok, '_', '/', allLowerNoEqPlus, depth, trusted, slots) ||
			probeDelimitedPairLit3502(tok, '/', '_', allLowerNoEqPlus, depth, trusted, slots) ||
			probeDelimitedSepMask3502(tok, shortSegMaskSlash3502|shortSegMaskUnder3502, slashCnt+underCnt, allLowerNoEqPlus, depth, trusted, slots) {
			inspected = true
		}
	}
	if dashCnt > 0 && underCnt > 0 {
		if probeDelimitedPairLit3502(tok, '-', '_', allLowerNoEqPlus, depth, trusted, slots) ||
			probeDelimitedPairLit3502(tok, '_', '-', allLowerNoEqPlus, depth, trusted, slots) ||
			probeDelimitedSepMask3502(tok, shortSegMaskDash3502|shortSegMaskUnder3502, dashCnt+underCnt, allLowerNoEqPlus, depth, trusted, slots) {
			inspected = true
		}
	}
	if slashCnt > 0 && dashCnt > 0 && underCnt > 0 {
		if probeDelimitedSepMask3502(tok, shortSegMaskSlash3502|shortSegMaskDash3502|shortSegMaskUnder3502, totalSeps, allLowerNoEqPlus, depth, trusted, slots) {
			inspected = true
		}
	}
	if hasPlus && totalSeps >= 1 {
		plusMask := shortSegMaskPlus3502
		if slashCnt > 0 {
			plusMask |= shortSegMaskSlash3502
			if probeDelimitedPairLit3502(tok, '+', '/', false, depth, trusted, slots) ||
				probeDelimitedPairLit3502(tok, '/', '+', false, depth, trusted, slots) {
				inspected = true
			}
		}
		if dashCnt > 0 {
			plusMask |= shortSegMaskDash3502
			if probeDelimitedPairLit3502(tok, '+', '-', false, depth, trusted, slots) ||
				probeDelimitedPairLit3502(tok, '-', '+', false, depth, trusted, slots) {
				inspected = true
			}
		}
		if underCnt > 0 {
			plusMask |= shortSegMaskUnder3502
			if probeDelimitedPairLit3502(tok, '+', '_', false, depth, trusted, slots) ||
				probeDelimitedPairLit3502(tok, '_', '+', false, depth, trusted, slots) {
				inspected = true
			}
		}
		if probeDelimitedSepMask3502(tok, plusMask, totalSeps+1, false, depth, trusted, slots) {
			inspected = true
		}
	}
	return inspected
}

func probeDelimitedShortSegSecrets3502(tok string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) bool {
	n := len(tok)
	if n < 14 || n > 4096 {
		return false
	}
	hasUpper, hasPlus, hasEq := false, false, false
	slashCnt, dashCnt, underCnt := 0, 0, 0
	for i := 0; i < n; i++ {
		switch c := tok[i]; {
		case c >= 'A' && c <= 'Z':
			hasUpper = true
		case c == '/':
			slashCnt++
		case c == '-':
			dashCnt++
		case c == '_':
			underCnt++
		case c == '+':
			hasPlus = true
		case c == '=':
			hasEq = true
		}
	}
	return probeDelimitedShortSegSecretsFast3502(tok, slashCnt, dashCnt, underCnt, hasUpper, hasPlus, hasEq, depth, trusted, slots)
}
