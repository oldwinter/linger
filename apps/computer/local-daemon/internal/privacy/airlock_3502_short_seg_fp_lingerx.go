package privacy

import (
	"encoding/base64"
	"strings"
)

const (
	maxShortSegPrefixSkip3502 = 4
	maxShortSegStripStack3502 = 512
)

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
// racefuncexit / raceread under -race) that proves in O(1) per separator when
// a pure lowercase/digit token cannot decode to valid UTF-8 or file magic at
// the whole-token or bounded prefix-skip positions.
func needsShortSegProbe3502(tok string, slashCnt, dashCnt, underCnt int, hasUpper, hasPlus, hasEq bool) bool {
	n := len(tok)
	if n < 14 || n > 4096 {
		return false
	}
	if hasUpper || hasPlus || hasEq {
		return true
	}
	if slashCnt < 2 && dashCnt < 2 && underCnt < 2 {
		return false
	}
	// Inline check for up to 3 candidate separators without non-inlined calls.
	var seps [3]byte
	var cnts [3]int
	nSeps := 0
	if slashCnt >= 2 {
		seps[nSeps] = '/'
		cnts[nSeps] = slashCnt
		nSeps++
	}
	if dashCnt >= 2 {
		seps[nSeps] = '-'
		cnts[nSeps] = dashCnt
		nSeps++
	}
	if underCnt >= 2 {
		seps[nSeps] = '_'
		cnts[nSeps] = underCnt
		nSeps++
	}
	for sIdx := 0; sIdx < nSeps; sIdx++ {
		sep := seps[sIdx]
		limit := cnts[sIdx] - 1
		if limit > maxShortSegPrefixSkip3502 {
			limit = maxShortSegPrefixSkip3502
		}
		// Check start=0, then after the first `limit` occurrences of sep.
		pos := 0
		for attempt := 0; attempt <= limit; attempt++ {
			if attempt > 0 {
				found := false
				for pos < n {
					if tok[pos] == sep {
						pos++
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
			for p < n && tok[p] == sep {
				p++
			}
			if p >= n {
				break
			}
			c0 := tok[p]
			if c0 >= 'g' && c0 <= 'v' && c0 != 'i' {
				continue
			}
			if c0 == '/' && p+1 < n && tok[p+1] != sep && tok[p+1] != '9' && tok[p+1] != '6' && tok[p+1] != '3' {
				continue
			}
			if c0 >= '0' && c0 <= '9' && p+1 < n && tok[p+1] != sep {
				c1 := tok[p+1]
				if !((c1 >= 'o' && c1 <= 'r') || (c1 >= '4' && c1 <= '7')) {
					continue
				}
			}
			var q0, q1, q2, q3 byte
			got := 0
			badChar := false
			for j := p; j < n && got < 4; j++ {
				ch := tok[j]
				if ch == sep {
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
				case 1:
					q1 = v
				case 2:
					q2 = v
				default:
					q3 = v
				}
				got++
			}
			if badChar || got < 4 {
				continue
			}
			b0 := (q0 << 2) | (q1 >> 4)
			b1 := ((q1 & 0x0f) << 4) | (q2 >> 2)
			b2 := ((q2 & 0x03) << 6) | q3
			if (b0 == 0x89 && b1 == 'P') || (b0 == 0xff && b1 == 0xd8) ||
				(b0 == 0xfe && b1 == 0xed) || (b0 == 0xfd && b1 == '7') ||
				(b0 == 0xca && b1 == 0xfe) || ((b0 == 0xce || b0 == 0xcf) && b1 == 0xfa) ||
				(b0 == 0x7f && b1 == 'E') {
				return true
			}
			if (b0 >= 0x80 && b0 <= 0xc1) || b0 >= 0xf5 {
				continue
			}
			if b0 < 0x80 {
				if (b1 >= 0x80 && b1 <= 0xc1) || b1 >= 0xf5 {
					continue
				}
				if b1 < 0x80 && ((b2 >= 0x80 && b2 <= 0xc1) || b2 >= 0xf5) {
					continue
				}
				if b1 >= 0xc2 && b1 <= 0xdf && (b2 < 0x80 || b2 > 0xbf) {
					continue
				}
				return true
			}
			if b0 <= 0xdf {
				if b1 < 0x80 || b1 > 0xbf {
					continue
				}
				return true
			}
			if b1 < 0x80 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf {
				continue
			}
			return true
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

// probeDelimitedShortSegSecretsFast3502 closes P0-6 by stripping uniform '-',
// '_', or '/' delimiters from >=3-segment Base64 tokens directly on immutable
// string bytes (zero copies, zero closures, zero TSAN raceread calls on benign
// tokens), decoding and inspecting for known secrets and binary magic BEFORE
// path/identifier whitelists can exempt the token.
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
	if slashCnt < 2 && dashCnt < 2 && underCnt < 2 {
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
