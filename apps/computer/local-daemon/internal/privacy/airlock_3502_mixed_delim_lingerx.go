package privacy

import "strings"

// Byte classes for the unified single-pass mixed-delimiter short-chunk Base64
// scanner. Stored in a compile-time 256-byte const string so O(1) lookup incurs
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

// Compile-time 256-byte bitflag lookup table for detectTokenAndAssignmentSecretsLarge3464:
// 0=non-word, 1=lower/digit, 2=upper, 4='.', 8='-', 16='_'.
const (
	twLowerDigit3502 byte = 1
	twUpper3502      byte = 2
	twDot3502        byte = 4
	twDash3502       byte = 8
	twUnder3502      byte = 16
)

const tokenWordClass3502 = "" +
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x00..0x0f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x10..0x1f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x08\x04\x00" + // 0x20..0x2f ('-':8, '.':4)
	"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00\x00\x00\x00\x00\x00" + // 0x30..0x3f ('0'..'9':1)
	"\x00\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02" + // 0x40..0x4f ('A'..'O':2)
	"\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x00\x00\x00\x00\x10" + // 0x50..0x5f ('P'..'Z':2, '_':16)
	"\x00\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x60..0x6f ('a'..'o':1)
	"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00\x00\x00\x00\x00" + // 0x70..0x7f ('p'..'z':1)
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x80..0x8f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x90..0x9f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xa0..0xaf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xb0..0xbf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xc0..0xcf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xd0..0xdf
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xe0..0xef
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" // 0xf0..0xff

// Compile-time 256-byte class table for appendEmbeddedBase64InspectionSlots:
// 0=non-b64, 1=lower/digit, 2=upper, 3='/', 4='-', 5='_', 6='+', 7='='.
const (
	ebOther3502      byte = 0
	ebLowerDigit3502 byte = 1
	ebUpper3502      byte = 2
	ebSlash3502      byte = 3
	ebDash3502       byte = 4
	ebUnder3502      byte = 5
	ebPlus3502       byte = 6
	ebEq3502         byte = 7
)

const embB64Class3502 = "" +
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x00..0x0f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x10..0x1f
	"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x06\x00\x04\x00\x03" + // 0x20..0x2f ('+':6, '-':4, '/':3)
	"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00\x00\x00\x07\x00\x00" + // 0x30..0x3f ('0'..'9':1, '=':7)
	"\x00\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02" + // 0x40..0x4f ('A'..'O':2)
	"\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x02\x00\x00\x00\x00\x05" + // 0x50..0x5f ('P'..'Z':2, '_':5)
	"\x00\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x60..0x6f ('a'..'o':1)
	"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00\x00\x00\x00\x00" + // 0x70..0x7f ('p'..'z':1)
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
	maxMixedDelimRunBytes3502     = 4096
	maxMixedDelimProbes3502       = 64
	maxMixedDelimBenignProbes3502 = 32
	maxMixedDelimDecodedBytes3502 = maxMultimodalBase64InspectBytes
	maxMixedDelimSepRunBytes3502  = 24
	maxMixedDelimLineBreaks3502   = 4
)

type mixedDelimRunState3502 struct {
	nonBenignProbes int
	benignProbes    int
	totalDecoded    int
	stopped         bool
	benignCache     benignRunCache3464
}

func mixedSepKindBit3502(c byte) uint32 {
	switch c {
	case ' ':
		return 1 << 0
	case '\t':
		return 1 << 1
	case '\n', '\r', '\v', '\f':
		return 1 << 2
	case '-':
		return 1 << 3
	case '/':
		return 1 << 4
	case '_':
		return 1 << 5
	case '+':
		return 1 << 6
	case '.':
		return 1 << 7
	case ':':
		return 1 << 8
	case ';':
		return 1 << 9
	case '|':
		return 1 << 10
	case ',':
		return 1 << 11
	case '<':
		return 1 << 12
	case '>':
		return 1 << 13
	case '=':
		return 1 << 14
	default:
		return 1 << 15
	}
}

// mixedLowerRunCanDecodeFast3502 is a zero-raceread leaf prefilter operating
// directly on raw[runStart:runEnd] (pure lowercase+digit chunks with mixed
// separators, zero uppercase, zero '='). It checks start=0 plus up to 3 chunk
// boundary skips, validating up to 4 Base64 quanta for binary file magic or
// strict UTF-8 validity in stack registers (0 raceread, 0 allocations).
func mixedLowerRunCanDecodeFast3502(raw string, runStart, runEnd int) bool {
	pos := runStart
	for attempt := 0; attempt <= 3 && pos < runEnd; attempt++ {
		if attempt > 0 {
			for pos < runEnd && mixedChunkByteClass3502[raw[pos]] == mcAlnum3502 {
				pos++
			}
			for pos < runEnd && mixedChunkByteClass3502[raw[pos]] != mcAlnum3502 {
				pos++
			}
			if runEnd-pos < 12 {
				break
			}
		}
		c0 := raw[pos]
		if c0 >= 'g' && c0 <= 'v' {
			continue
		}
		var q0, q1, q2, q3 byte
		got := 0
		quanta := 0
		needCont := 0
		validUTF8 := true
		for j := pos; j < runEnd && quanta < 4; j++ {
			ch := raw[j]
			if mixedChunkByteClass3502[ch] != mcAlnum3502 {
				continue
			}
			var v byte
			if ch >= 'a' && ch <= 'z' {
				v = ch - 'a' + 26
			} else if ch >= '0' && ch <= '9' {
				v = ch - '0' + 52
			} else {
				validUTF8 = false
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
		if validUTF8 && quanta > 0 {
			return true
		}
	}
	return false
}

func inspectMixedAlnumRange3502(
	raw string,
	spans []uint64,
	startIdx, endIdx int,
	allLowerNoEq bool,
	isBenignStructured bool,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
	st *mixedDelimRunState3502,
	chargedBenign *bool,
	chargedNonBenign *bool,
) bool {
	if st.stopped || endIdx-startIdx < 2 {
		return false
	}
	candBytes := 0
	for k := startIdx; k < endIdx; k++ {
		sp := spans[k]
		candBytes += int(uint32(sp)) - int(sp>>32)
	}
	if candBytes < 12 || candBytes > maxMixedDelimRunBytes3502 || candBytes%4 == 1 {
		return false
	}
	var stripStack [maxShortSegStripStack3502]byte
	var decStack [maxShortSegStripStack3502]byte
	var dst []byte
	if candBytes <= len(stripStack) {
		dst = stripStack[:0]
	} else {
		dst = make([]byte, 0, candBytes)
	}
	for k := startIdx; k < endIdx; k++ {
		sp := spans[k]
		dst = append(dst, raw[int(sp>>32):int(uint32(sp))]...)
	}
	// If a '==' padded Base64 payload was chunked between the two '=' bytes,
	// drop the lone split trailing '=' so RawStdEncoding decodes the full body.
	if len(dst) > 12 && len(dst)%4 == 3 && dst[len(dst)-1] == '=' && dst[len(dst)-2] != '=' {
		dst = dst[:len(dst)-1]
	}
	if !isSyntacticallyDecodableBase64Bytes3502(dst) {
		return false
	}
	if allLowerNoEq && isLowerBytesBase64DecodeSkip3502(dst) {
		return false
	}
	if isBenignStructured {
		if !*chargedBenign {
			if st.benignProbes >= maxMixedDelimBenignProbes3502 {
				return false
			}
			st.benignProbes++
			*chargedBenign = true
		}
	} else if !*chargedNonBenign {
		st.nonBenignProbes++
		*chargedNonBenign = true
		if st.nonBenignProbes > maxMixedDelimProbes3502 {
			recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
			st.stopped = true
			return false
		}
	}
	dec, ok := decodeStackBase64Bytes3502(dst, decStack[:])
	if !ok || len(dec) == 0 {
		return false
	}
	if !isBenignStructured {
		st.totalDecoded += len(dec)
		if st.totalDecoded > maxMixedDelimDecodedBytes3502 {
			recordStrictFastAbort3464(trusted, strictOversizedBase64RecordKind, "oversized_base64", len(raw))
			st.stopped = true
			return false
		}
	}
	if isValidAuditableTextBytes(dec) {
		inspectDecodedBase64Bytes(string(dst), dec, depth, trusted, slots)
		return true
	}
	if !allLowerNoEq {
		if _, ok16 := decodeUTF16TextIfLikely(dec); ok16 {
			inspectDecodedBase64Bytes(string(dst), dec, depth, trusted, slots)
			return true
		}
		if _, ok32 := decodeUTF32TextIfLikely(dec); ok32 {
			inspectDecodedBase64Bytes(string(dst), dec, depth, trusted, slots)
			return true
		}
	}
	if hasBinaryFileMagic(dec) {
		if trusted != nil {
			recordStrictFastAbort3464(trusted, strictBinaryBase64RecordKind, "opaque_binary_base64", len(raw))
		}
		inspectDecodedBase64Bytes(string(dst), dec, depth, trusted, slots)
		return true
	}
	if !allLowerNoEq {
		appendStrippedPrintableDirectOnly3502(dec, slots)
	}
	return false
}

// mixedRunAllBenignFast3502 checks in zero-array stack registers whether every
// alphanumeric token in raw[runStart:runEnd] is benign so runs arriving after
// benignProbes exhaustion skip flushMixedAlnumSubstr3502's 1 KiB span buffer.
func mixedRunAllBenignFast3502(raw string, runStart, runEnd int) bool {
	for i := runStart; i < runEnd; {
		if mixedChunkByteClass3502[raw[i]] != mcAlnum3502 {
			i++
			continue
		}
		s := i
		for i < runEnd && mixedChunkByteClass3502[raw[i]] == mcAlnum3502 {
			i++
		}
		if !isMixedChunkBenignToken3502(raw[s:i]) {
			return false
		}
	}
	return true
}

// probeMixedKeepB64Sep3502 is kept out of flushMixedAlnumSubstr3502 so its
// 1 KiB span array is only allocated on stack when a non-lowercase run has
// both literal Base64 separators ('+'/'/'/'-'/'_') and delimiter punctuation.
func probeMixedKeepB64Sep3502(
	raw string,
	runStart, runEnd int,
	hasEq, isBenignStructured bool,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
	st *mixedDelimRunState3502,
	chargedBenign, chargedNonBenign *bool,
) bool {
	var b64Spans [maxMixedDelimRunSpans3502]uint64
	nb := 0
	for i := runStart; i < runEnd && nb < len(b64Spans); {
		cls := mixedChunkByteClass3502[raw[i]]
		if cls != mcAlnum3502 && cls != mcB64Sep3502 {
			i++
			continue
		}
		s := i
		for i < runEnd {
			c2 := mixedChunkByteClass3502[raw[i]]
			if c2 != mcAlnum3502 && c2 != mcB64Sep3502 {
				break
			}
			i++
		}
		if i < runEnd && raw[i] == '=' {
			eqEnd := i
			for eqEnd < runEnd && raw[eqEnd] == '=' {
				eqEnd++
			}
			if eqEnd-i <= 2 && eqEnd == runEnd {
				i = eqEnd
			}
		}
		b64Spans[nb] = (uint64(s) << 32) | uint64(i)
		nb++
	}
	if nb < 2 {
		return false
	}
	bTrimEnd := nb
	if !hasEq {
		for bTrimEnd > 2 {
			sp := b64Spans[bTrimEnd-1]
			tok := raw[int(sp>>32):int(uint32(sp))]
			if len(tok) >= 2 && tok[0] >= 'a' && tok[0] <= 'z' && isOrdinaryProseWord(tok) {
				bTrimEnd--
				continue
			}
			break
		}
	}
	bTrimStart := 0
	for bTrimStart < bTrimEnd-1 {
		sp := b64Spans[bTrimStart]
		tok := raw[int(sp>>32):int(uint32(sp))]
		if len(tok) >= 2 && tok[0] >= 'a' && tok[0] <= 'z' && isOrdinaryProseWord(tok) {
			bTrimStart++
			continue
		}
		break
	}
	return inspectMixedAlnumRange3502(
		raw, b64Spans[:nb], 0, nb, false, isBenignStructured, depth, trusted, slots, st, chargedBenign, chargedNonBenign,
	) || ((bTrimStart > 0 || bTrimEnd < nb) && inspectMixedAlnumRange3502(
		raw, b64Spans[:nb], bTrimStart, bTrimEnd, false, false, depth, trusted, slots, st, chargedBenign, chargedNonBenign,
	))
}

func flushMixedAlnumSubstr3502(
	raw string,
	runStart, runEnd int,
	hasUpper, hasEq bool,
	firstNS int,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
	st *mixedDelimRunState3502,
) (bool, int) {
	if st.stopped || runEnd-runStart < 12 {
		return false, -1
	}
	rawSpan := raw[runStart:runEnd]
	if st.benignCache.contains(rawSpan, 0) {
		return false, -1
	}
	// Re-extract alphanumeric (+ optional trailing '=') token spans strictly
	// within the already-bounded [runStart:runEnd] slice.
	var spanBuf [maxMixedDelimRunSpans3502]uint64
	nSpans := 0
	benignCount := 0
	firstNonBenign := -1
	lastNonBenign := -1
	hasB64SepInRun := false
	hasPunctSepInRun := false
	for i := runStart; i < runEnd && nSpans < len(spanBuf); {
		cls := mixedChunkByteClass3502[raw[i]]
		if cls != mcAlnum3502 {
			if cls == mcB64Sep3502 {
				hasB64SepInRun = true
			} else if cls == mcPunctSep3502 || cls == mcEq3502 {
				hasPunctSepInRun = true
			}
			i++
			continue
		}
		s := i
		for i < runEnd && mixedChunkByteClass3502[raw[i]] == mcAlnum3502 {
			i++
		}
		if i < runEnd && raw[i] == '=' {
			eqEnd := i
			for eqEnd < runEnd && raw[eqEnd] == '=' {
				eqEnd++
			}
			if eqEnd-i <= 2 && eqEnd == runEnd {
				i = eqEnd
			}
		}
		spanBuf[nSpans] = (uint64(s) << 32) | uint64(i)
		if isMixedChunkBenignToken3502(raw[s:i]) {
			benignCount++
		} else {
			if firstNonBenign < 0 {
				firstNonBenign = nSpans
			}
			lastNonBenign = nSpans
		}
		nSpans++
	}
	if nSpans < 2 {
		return false, -1
	}
	// Fast skip for 100% benign unpadded runs once the benign decode probe
	// budget is exhausted (any run containing non-benign secret tokens still
	// proceeds via firstNonBenign..lastNonBenign below).
	if firstNonBenign < 0 && !hasEq && st.benignProbes >= maxMixedDelimBenignProbes3502 {
		return false, -1
	}
	spans := spanBuf[:nSpans]
	allLowerNoEq := !hasUpper && !hasEq
	isBenignStructured := !hasEq && benignCount*4 >= nSpans*3

	// Trim trailing/leading multi-char lowercase English prose words (never
	// trim a 1-char final Base64 chunk such as "...OD.k ok").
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
	chargedBenign := false
	chargedNonBenign := false
	var tried [20]uint64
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

	hit := false
	if tryRange(0, nSpans) {
		hit = true
	}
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
	nonBenignCount := nSpans - benignCount
	if !hit && nonBenignCount >= 2 && (firstNonBenign > 0 || lastNonBenign < nSpans-1) {
		nbEnd := lastNonBenign + 1
		tryNB := func(sIdx, eIdx int) bool {
			subBenign := isBenignStructured && nonBenignCount*2 < (eIdx-sIdx)
			return tryRangeBenign(sIdx, eIdx, subBenign)
		}
		if tryNB(firstNonBenign, nbEnd) ||
			(firstNonBenign > 0 && tryNB(firstNonBenign-1, nbEnd)) ||
			(nbEnd < nSpans && tryNB(firstNonBenign, nbEnd+1)) ||
			(firstNonBenign > 1 && tryNB(firstNonBenign-2, nbEnd)) ||
			(firstNonBenign > 0 && nbEnd < nSpans && tryNB(firstNonBenign-1, nbEnd+1)) {
			hit = true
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
	// Fallback for Base64 chunks that legitimately contain literal '+'/'/' or
	// '-'/'_' inside the payload while being separated by non-Base64
	// punctuation/newline runs (e.g. "YWI+\n.\nY2Q/\n.\n...").
	if !hit && !st.stopped && hasB64SepInRun && hasPunctSepInRun && !allLowerNoEq {
		if probeMixedKeepB64Sep3502(
			raw, runStart, runEnd, hasEq, isBenignStructured, depth, trusted, slots, st, &chargedBenign, &chargedNonBenign,
		) {
			hit = true
		}
	}
	if !hit && !st.stopped && len(*slots) == slotsBefore && st.nonBenignProbes == nonBenignBefore {
		st.benignCache.record(rawSpan, 0)
	}
	tailReanchor := -1
	if !st.stopped && nSpans >= 64 && nonBenignCount >= 2 && lastNonBenign >= nSpans-16 {
		// Walk backward across the trailing non-benign suffix (capped at 32
		// tokens so capacity flushes always advance by >= 96 tokens in O(N)).
		// Re-anchor even if a partial prefix decoded before the 128-token
		// boundary so secrets crossing token 128 are rescanned intact.
		tailIdx := lastNonBenign
		minTail := nSpans - 32
		for tailIdx > minTail && tailIdx > firstNonBenign {
			sp := spans[tailIdx-1]
			if isMixedChunkBenignToken3502(raw[int(sp>>32):int(uint32(sp))]) {
				break
			}
			tailIdx--
		}
		tailIdx = max(tailIdx-2, minTail)
		tailReanchor = int(spans[tailIdx] >> 32)
	}
	return hit || len(*slots) != slotsBefore || st.stopped, tailReanchor
}

// skipRepeatedMixedRun3502 accelerates large single-line repeating benign
// mixed-delimiter streams (such as 500 KiB of repeating "a+b+c " chains) after
// a clean capacity flush by locating the exact repeating unit via LastIndex on
// a 16-byte anchor and skipping consecutive copies via uninstrumented SIMD
// string equality while preserving the final copy for any trailing secret.
func skipRepeatedMixedRun3502(raw string, runStart, pos int) int {
	n := len(raw)
	if pos-runStart < 32 || pos+16 > n {
		return pos
	}
	anchor := raw[pos : pos+16]
	idx := strings.LastIndex(raw[runStart:pos], anchor)
	if idx < 0 {
		return pos
	}
	patStart := runStart + idx
	patLen := pos - patStart
	if patLen < 2 || pos+patLen > n {
		return pos
	}
	pat := raw[patStart:pos]
	if raw[pos:pos+patLen] != pat {
		return pos
	}
	next := pos + patLen
	reps := 1
	for next+patLen <= n && raw[next:next+patLen] == pat {
		next += patLen
		reps++
	}
	if reps < 4 {
		return pos
	}
	// Preserve one full copy before the tail so any secret attached after the
	// repeating prefix still aligns and triggers inspection.
	return next - patLen
}

// scanMixedAlnumShortChunkRuns3502 is a zero-closure, zero-array hot-loop O(N)
// linear structural scanner using a 256-byte const lookup table (0 raceread
// and 0 allocations on benign streams) that catches Base64 secrets split into
// short alphanumeric chunks across arbitrary mixed/alternating bounded
// separator runs from ASCII whitespace (including CRLF/LF before and after
// punctuation) + delimiter punctuation + Base64 separators (e.g. " -.", ".- ",
// "./ ", " /.", "- .", " ._-", ":/.", "|.", "; .", " -/ ", "\n.\n", "\n:\n",
// "\n|\n", "\r\n.\r\n", "\n. \n", "\n .\n", "\n-\n", "\n/\n", "\n_\n",
// "\n-.\n", "\n/:\n", "\n\t.\t\n", and alternating single-line/multiline
// combinations).
func scanMixedAlnumShortChunkRuns3502(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if len(raw) < 14 || !containsAnyASCIIByteSIMD3432(raw, mixedDelimPrefilter3502) {
		return
	}
	if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
		return
	}

	var state *mixedDelimRunState3502
	runStart := -1
	runEnd := 0
	runTokens := 0
	runBytes := 0
	runHasUpper := false
	runHasEq := false
	var sepKindMask uint32
	hasMultiByteMixedSep := false
	firstNonSpaceSepTok := -1
	stopped := false
	lineStart := 0
	lineDirty := false
	lastReanchorPos := -1
	n := len(raw)

	for i := 0; i < n && !stopped; {
		c := raw[i]
		if mixedChunkByteClass3502[c] != mcAlnum3502 {
			if runTokens >= 2 && runBytes >= 12 && (hasMultiByteMixedSep || (sepKindMask&(sepKindMask-1)) != 0) {
				if runHasUpper || runHasEq || mixedLowerRunCanDecodeFast3502(raw, runStart, runEnd) {
					if state == nil {
						state = &mixedDelimRunState3502{}
					}
					if hit, _ := flushMixedAlnumSubstr3502(raw, runStart, runEnd, runHasUpper, runHasEq, firstNonSpaceSepTok, depth, trusted, slots, state); hit {
						lineDirty = true
					}
					stopped = state.stopped
				}
			}
			runStart = -1
			runEnd = 0
			runTokens = 0
			runBytes = 0
			runHasUpper = false
			runHasEq = false
			sepKindMask = 0
			hasMultiByteMixedSep = false
			firstNonSpaceSepTok = -1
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
		tokHasUpper := c >= 'A' && c <= 'Z'
		i++
		for i < n {
			ch := raw[i]
			if mixedChunkByteClass3502[ch] != mcAlnum3502 {
				break
			}
			if ch >= 'A' && ch <= 'Z' {
				tokHasUpper = true
			}
			i++
		}
		tokEnd := i
		tokHasPad := false
		if i < n && raw[i] == '=' {
			eqEnd := i
			for eqEnd < n && raw[eqEnd] == '=' {
				eqEnd++
			}
			eqSepNext := eqEnd < n && (raw[eqEnd] == '\n' || raw[eqEnd] == '\r')
			if eqEnd-i <= 2 && (eqEnd >= n || mixedChunkByteClass3502[raw[eqEnd]] != mcAlnum3502) &&
				!(eqSepNext && (runTokens == 0 || (sepKindMask&(1<<14)) != 0)) {
				tokEnd = eqEnd
				i = eqEnd
				tokHasPad = true
			}
		}

		tokLen := tokEnd - start
		if tokLen > 64 {
			if runTokens >= 2 && runBytes >= 12 && (hasMultiByteMixedSep || (sepKindMask&(sepKindMask-1)) != 0) {
				if runHasUpper || runHasEq || mixedLowerRunCanDecodeFast3502(raw, runStart, runEnd) {
					if state == nil {
						state = &mixedDelimRunState3502{}
					}
					if hit, _ := flushMixedAlnumSubstr3502(raw, runStart, runEnd, runHasUpper, runHasEq, firstNonSpaceSepTok, depth, trusted, slots, state); hit {
						lineDirty = true
					}
					stopped = state.stopped
				}
			}
			runStart = -1
			runEnd = 0
			runTokens = 0
			runBytes = 0
			runHasUpper = false
			runHasEq = false
			sepKindMask = 0
			hasMultiByteMixedSep = false
			firstNonSpaceSepTok = -1
			continue
		}
		if runTokens >= maxMixedDelimRunSpans3502 || runBytes+tokLen > maxMixedDelimRunBytes3502 {
			flushedHit := false
			tailReanchor := -1
			if runTokens >= 2 && runBytes >= 12 && (hasMultiByteMixedSep || (sepKindMask&(sepKindMask-1)) != 0) {
				if (runHasUpper || runHasEq || mixedLowerRunCanDecodeFast3502(raw, runStart, runEnd)) &&
					!(state != nil && state.benignProbes >= maxMixedDelimBenignProbes3502 && !runHasEq && mixedRunAllBenignFast3502(raw, runStart, runEnd)) {
					if state == nil {
						state = &mixedDelimRunState3502{}
					}
					if hit, reanchor := flushMixedAlnumSubstr3502(raw, runStart, runEnd, runHasUpper, runHasEq, firstNonSpaceSepTok, depth, trusted, slots, state); hit {
						lineDirty = true
						flushedHit = true
						tailReanchor = reanchor
					} else {
						tailReanchor = reanchor
					}
					stopped = state.stopped
				}
			}
			savedStart := runStart
			runStart = -1
			runEnd = 0
			runTokens = 0
			runBytes = 0
			runHasUpper = false
			runHasEq = false
			sepKindMask = 0
			hasMultiByteMixedSep = false
			firstNonSpaceSepTok = -1
			if stopped {
				break
			}
			if tailReanchor > savedStart && tailReanchor < start && tailReanchor > lastReanchorPos {
				lastReanchorPos = tailReanchor
				i = tailReanchor
				continue
			}
			if !flushedHit && savedStart >= 0 {
				if nextSkip := skipRepeatedMixedRun3502(raw, savedStart, start); nextSkip > start {
					i = nextSkip
					continue
				}
			}
		}
		if runTokens == 0 {
			runStart = start
		}
		runEnd = tokEnd
		runTokens++
		runBytes += tokLen
		if tokHasUpper {
			runHasUpper = true
		}
		if tokHasPad {
			runHasEq = true
			if runTokens >= 2 && runBytes >= 12 && (hasMultiByteMixedSep || (sepKindMask&(sepKindMask-1)) != 0) {
				if state == nil {
					state = &mixedDelimRunState3502{}
				}
				if hit, _ := flushMixedAlnumSubstr3502(raw, runStart, runEnd, runHasUpper, runHasEq, firstNonSpaceSepTok, depth, trusted, slots, state); hit {
					lineDirty = true
				}
				stopped = state.stopped
			}
			runStart = -1
			runEnd = 0
			runTokens = 0
			runBytes = 0
			runHasUpper = false
			runHasEq = false
			sepKindMask = 0
			hasMultiByteMixedSep = false
			firstNonSpaceSepTok = -1
			continue
		}

		// Scan a short bounded separator run drawn from ASCII whitespace
		// (including CRLF/LF before and after punctuation), delimiter
		// punctuation, and Base64 separator symbols.
		sepStart := i
		sepEnd := i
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
				localKindMask |= mixedSepKindBit3502(sc)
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
			localKindMask |= mixedSepKindBit3502(sc)
			sepEnd++
		}
		sepLen := sepEnd - sepStart
		if !sepValid || sepLen == 0 || sepEnd >= n || mixedChunkByteClass3502[raw[sepEnd]] != mcAlnum3502 ||
			(lineBreaks > 0 && (localClassMask&((1<<mcB64Sep3502)|(1<<mcPunctSep3502))) == 0) {
			if runTokens >= 2 && runBytes >= 12 && (hasMultiByteMixedSep || (sepKindMask&(sepKindMask-1)) != 0) {
				if runHasUpper || runHasEq || mixedLowerRunCanDecodeFast3502(raw, runStart, runEnd) {
					if state == nil {
						state = &mixedDelimRunState3502{}
					}
					if hit, _ := flushMixedAlnumSubstr3502(raw, runStart, runEnd, runHasUpper, runHasEq, firstNonSpaceSepTok, depth, trusted, slots, state); hit {
						lineDirty = true
					}
					stopped = state.stopped
				}
			}
			runStart = -1
			runEnd = 0
			runTokens = 0
			runBytes = 0
			runHasUpper = false
			runHasEq = false
			sepKindMask = 0
			hasMultiByteMixedSep = false
			firstNonSpaceSepTok = -1
			continue
		}

		sepKindMask |= localKindMask
		if sepLen >= 2 && (localClassMask&(localClassMask-1)) != 0 {
			hasMultiByteMixedSep = true
		}
		if firstNonSpaceSepTok < 0 && (localClassMask&((1<<mcB64Sep3502)|(1<<mcPunctSep3502))) != 0 {
			firstNonSpaceSepTok = runTokens - 1
		}
		i = sepEnd
	}
	if !stopped && runTokens >= 2 && runBytes >= 12 && (hasMultiByteMixedSep || (sepKindMask&(sepKindMask-1)) != 0) {
		if runHasUpper || runHasEq || mixedLowerRunCanDecodeFast3502(raw, runStart, runEnd) {
			if state == nil {
				state = &mixedDelimRunState3502{}
			}
			_, _ = flushMixedAlnumSubstr3502(raw, runStart, runEnd, runHasUpper, runHasEq, firstNonSpaceSepTok, depth, trusted, slots, state)
		}
	}
}
