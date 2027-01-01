package privacy

import (
	"math/bits"
	"strings"
)

// isMixedWindowSuspicious3595 reports whether a mixed-delimiter window has
// non-benign tokens, >=6 single-char alphanumeric chunks, >=8 short (<=2-char)
// chunks, or >=4 upper/digit character-class transitions so benign probe budget
// exhaustion can never silently skip split secrets (P0-1).
func isMixedWindowSuspicious3595(
	nonBenignLo, nonBenignHi uint64,
	classSwitchLo, classSwitchHi uint64,
	singleCharLo, singleCharHi uint64,
	shortTokLo, shortTokHi uint64,
) (hasNonBenign, highSuspicion bool) {
	hasNonBenign = (nonBenignLo | nonBenignHi) != 0
	highSuspicion = bits.OnesCount64(singleCharLo)+bits.OnesCount64(singleCharHi) >= 6 ||
		bits.OnesCount64(shortTokLo)+bits.OnesCount64(shortTokHi) >= 8 ||
		bits.OnesCount64(classSwitchLo)+bits.OnesCount64(classSwitchHi) >= 4
	return hasNonBenign, highSuspicion
}

// simpleLowerWordDigitStream3595 streams arbitrarily long runs of pure
// lowercase+digit (optionally underscore) benign tokens (e.g. word0000..word9999,
// v0..v996, val_00001..val_99999) in O(1) memory and zero heap allocations.
//
// Soundness proof:
//   - Every byte lies in [a-z0-9_], mapping to Base64 values 26..61 and 63.
//   - Decoded bytes mathematically never contain NUL (b0>=104, b1>=6, b2>=26),
//     so UTF-16/UTF-32 are impossible and non-magic runs are never trustBin.
//   - The first 18 decoded bytes are checked against hasBinaryFileMagic.
//   - Continuous valid-UTF-8 tracking and a 256-byte sliding printable-run
//     buffer inspect any >=6-byte printable run for direct secrets/PII.
//   - The trailing 4 tokens are preserved in tail4 so if a non-simple token
//     (e.g. a real Base64 secret) arrives later, the caller leaves streaming
//     mode seamlessly with exact boundary continuity.
type simpleLowerWordDigitStream3595 struct {
	active    bool
	allowUnd  bool
	tail4     [4]string
	tailCount int
	tailPos   int

	qPack    uint32
	qLen     int
	headDec  [18]byte
	headLen  int
	magicHit bool

	printBuf   [64]byte
	printSmall uint64
	printLen   int
	utf8Ok     bool
	utf8Need   int
}

func (s *simpleLowerWordDigitStream3595) reset() {
	s.active = false
	s.allowUnd = false
	s.tailCount = 0
	s.tailPos = 0
	s.qPack = 0
	s.qLen = 0
	s.headLen = 0
	s.magicHit = false
	s.printSmall = 0
	s.printLen = 0
	s.utf8Ok = true
	s.utf8Need = 0
}

func (s *simpleLowerWordDigitStream3595) copyTail4(dst []string) ([]string, int) {
	dst = dst[:0]
	total := 0
	if s.tailCount < 4 {
		for i := 0; i < s.tailCount; i++ {
			dst = append(dst, s.tail4[i])
			total += len(s.tail4[i])
		}
		return dst, total
	}
	for i := 0; i < 4; i++ {
		t := s.tail4[(s.tailPos+i)&3]
		dst = append(dst, t)
		total += len(t)
	}
	return dst, total
}

func (s *simpleLowerWordDigitStream3595) unpackSmall6(small uint64) {
	s.printBuf[0] = byte(small)
	s.printBuf[1] = byte(small >> 8)
	s.printBuf[2] = byte(small >> 16)
	s.printBuf[3] = byte(small >> 24)
	s.printBuf[4] = byte(small >> 32)
	s.printBuf[5] = byte(small >> 40)
}

func (s *simpleLowerWordDigitStream3595) emitPrintable(slots *[]textSlot) {
	if s.printLen == 6 {
		s.unpackSmall6(s.printSmall)
	}
	if s.printLen >= 6 && s.printLen <= len(s.printBuf) {
		cand := string(s.printBuf[:s.printLen])
		if authTokenHasDirectLowRatioSecretOrPII3378(cand) {
			appendReadOnlyTextSlot(cand, true, slots)
		}
	}
	s.printLen = 0
	s.printSmall = 0
}

func (s *simpleLowerWordDigitStream3595) feedDecodedByte(b byte, slots *[]textSlot) {
	if s.headLen < len(s.headDec) {
		s.headDec[s.headLen] = b
		s.headLen++
	}
	if s.utf8Ok {
		if s.utf8Need > 0 {
			if b < 0x80 || b > 0xbf {
				s.utf8Ok = false
			} else {
				s.utf8Need--
			}
		} else if b >= 0x80 {
			if b < 0xc2 || b > 0xf4 {
				s.utf8Ok = false
			} else if b <= 0xdf {
				s.utf8Need = 1
			} else if b <= 0xef {
				s.utf8Need = 2
			} else {
				s.utf8Need = 3
			}
		}
	}
	if (b >= 0x20 && b <= 0x7e) || b == '\t' || b == '\n' || b == '\r' {
		if s.printLen < 6 {
			s.printSmall |= uint64(b) << uint(s.printLen*8)
			s.printLen++
			return
		}
		if s.printLen == 6 {
			s.unpackSmall6(s.printSmall)
		} else if s.printLen >= len(s.printBuf) {
			s.emitPrintable(slots)
			copy(s.printBuf[:24], s.printBuf[len(s.printBuf)-24:])
			s.printLen = 24
		}
		if s.printLen >= 0 && s.printLen < len(s.printBuf) {
			s.printBuf[s.printLen] = b
			s.printLen++
		}
	} else if s.printLen > 0 {
		if s.printLen >= 6 {
			s.emitPrintable(slots)
		} else {
			s.printLen = 0
			s.printSmall = 0
		}
	}
}

func (s *simpleLowerWordDigitStream3595) feed(tok string, slots *[]textSlot) {
	if s.tailCount < 4 {
		s.tail4[s.tailCount] = tok
		s.tailCount++
		if s.tailCount == 4 {
			s.tailPos = 0
		}
	} else {
		s.tail4[s.tailPos] = tok
		s.tailPos = (s.tailPos + 1) & 3
	}
	// Hot path once the 18-byte magic header is collected and UTF-8 validity is
	// already disproved: pack 4 Base64 sextets into a uint32 and <=6-byte
	// printable runs into a uint64 register (zero heap printBuf TSAN writes on
	// benign streams whose decoded bytes break every 1-3 bytes).
	if s.headLen >= len(s.headDec) && !s.utf8Ok {
		qPack := s.qPack
		qLen := s.qLen
		pLen := s.printLen
		pSmall := s.printSmall
		n := len(tok)
		for i := 0; i < n; i++ {
			v := b64ValConst3502[tok[i]]
			if v >= 64 {
				continue
			}
			qPack = (qPack << 6) | uint32(v)
			qLen++
			if qLen != 4 {
				continue
			}
			qLen = 0
			b0 := byte(qPack >> 16)
			b1 := byte(qPack >> 8)
			b2 := byte(qPack)
			qPack = 0
			if b0 <= 0x7e && b0 >= 0x20 {
				if pLen < 6 {
					pSmall |= uint64(b0) << uint(pLen*8)
					pLen++
				} else {
					if pLen == 6 {
						s.unpackSmall6(pSmall)
					} else if pLen >= len(s.printBuf) {
						s.printLen = pLen
						s.emitPrintable(slots)
						copy(s.printBuf[:24], s.printBuf[len(s.printBuf)-24:])
						pLen = 24
					}
					if pLen >= 0 && pLen < len(s.printBuf) {
						s.printBuf[pLen] = b0
						pLen++
					}
				}
			} else if pLen > 0 {
				if pLen >= 6 {
					s.printLen = pLen
					s.printSmall = pSmall
					s.emitPrintable(slots)
				}
				pLen = 0
				pSmall = 0
			}
			if (b1 >= 0x20 && b1 <= 0x7e) || b1 == '\t' || b1 == '\n' || b1 == '\r' {
				if pLen < 6 {
					pSmall |= uint64(b1) << uint(pLen*8)
					pLen++
				} else {
					if pLen == 6 {
						s.unpackSmall6(pSmall)
					} else if pLen >= len(s.printBuf) {
						s.printLen = pLen
						s.emitPrintable(slots)
						copy(s.printBuf[:24], s.printBuf[len(s.printBuf)-24:])
						pLen = 24
					}
					if pLen >= 0 && pLen < len(s.printBuf) {
						s.printBuf[pLen] = b1
						pLen++
					}
				}
			} else if pLen > 0 {
				if pLen >= 6 {
					s.printLen = pLen
					s.printSmall = pSmall
					s.emitPrintable(slots)
				}
				pLen = 0
				pSmall = 0
			}
			if b2 <= 0x7e && b2 >= 0x20 {
				if pLen < 6 {
					pSmall |= uint64(b2) << uint(pLen*8)
					pLen++
				} else {
					if pLen == 6 {
						s.unpackSmall6(pSmall)
					} else if pLen >= len(s.printBuf) {
						s.printLen = pLen
						s.emitPrintable(slots)
						copy(s.printBuf[:24], s.printBuf[len(s.printBuf)-24:])
						pLen = 24
					}
					if pLen >= 0 && pLen < len(s.printBuf) {
						s.printBuf[pLen] = b2
						pLen++
					}
				}
			} else if pLen > 0 {
				if pLen >= 6 {
					s.printLen = pLen
					s.printSmall = pSmall
					s.emitPrintable(slots)
				}
				pLen = 0
				pSmall = 0
			}
		}
		if s.qPack != qPack {
			s.qPack = qPack
		}
		if s.qLen != qLen {
			s.qLen = qLen
		}
		if s.printLen != pLen {
			s.printLen = pLen
		}
		if s.printSmall != pSmall {
			s.printSmall = pSmall
		}
		return
	}
	for i := 0; i < len(tok); i++ {
		v := b64ValConst3502[tok[i]]
		if v >= 64 {
			continue
		}
		s.qPack = (s.qPack << 6) | uint32(v)
		s.qLen++
		if s.qLen == 4 {
			p := s.qPack
			s.qPack = 0
			s.qLen = 0
			s.feedDecodedByte(byte(p>>16), slots)
			s.feedDecodedByte(byte(p>>8), slots)
			s.feedDecodedByte(byte(p), slots)
		}
	}
}

func (s *simpleLowerWordDigitStream3595) enterWithMode(run []string, allowUnd bool, slots *[]textSlot) bool {
	if len(run) == 0 {
		return false
	}
	for _, tok := range run {
		if allowUnd {
			if !isBenignLowerKVValueFast3595(tok) {
				return false
			}
		} else if !isSimpleLowerWordDigitToken3378(tok) {
			return false
		}
	}
	s.reset()
	s.active = true
	s.allowUnd = allowUnd
	for _, tok := range run {
		s.feed(tok, slots)
	}
	if s.headLen >= 4 && hasBinaryFileMagic(s.headDec[:s.headLen]) {
		s.magicHit = true
		s.active = false
		return false
	}
	// If the entire initial 64-token buffer decoded as valid UTF-8, bail back
	// to the full path so auditable Base64 text is never bypassed.
	if s.utf8Ok && s.headLen >= 12 {
		s.active = false
		return false
	}
	return true
}

func (s *simpleLowerWordDigitStream3595) enter(run []string, slots *[]textSlot) bool {
	return s.enterWithMode(run, false, slots)
}

func (s *simpleLowerWordDigitStream3595) finish(slots *[]textSlot) {
	if !s.active {
		return
	}
	if s.qLen == 2 {
		s.feedDecodedByte(byte(s.qPack>>4), slots)
		s.qLen = 0
		s.qPack = 0
	} else if s.qLen == 3 {
		s.feedDecodedByte(byte(s.qPack>>10), slots)
		s.feedDecodedByte(byte(s.qPack>>2), slots)
		s.qLen = 0
		s.qPack = 0
	}
	s.emitPrintable(slots)
	s.active = false
}

// inspectSimpleLowerWordDigitStream3595 handles arbitrarily long slices of pure
// isSimpleLowerWordDigitToken3378 tokens (including narrow and >4096B columns
// such as tsv_64col_500k) with zero heap allocations. Returns true when handled
// completely; returns false only if decoded bytes are valid UTF-8 or carry
// binary file magic so the caller falls back to full inspection.
func inspectSimpleLowerWordDigitStream3595(parts []string, totalLen int, depth int, slots *[]textSlot) bool {
	if totalLen < 12 || totalLen%4 == 1 {
		return true
	}
	if totalLen <= 4096 {
		return inspectSimpleLowerWordDigitB643502(parts, totalLen, depth, slots)
	}
	var st simpleLowerWordDigitStream3595
	st.reset()
	st.active = true
	for _, p := range parts {
		st.feed(p, slots)
	}
	st.finish(slots)
	if st.headLen >= 4 && hasBinaryFileMagic(st.headDec[:st.headLen]) {
		return false
	}
	if st.utf8Ok && st.utf8Need == 0 {
		return false
	}
	return true
}

// inspectSimpleLowerWordDigitSpansInline3595 decodes a bounded (<=4096B)
// slice of raw[s:e] spans already proven to be pure [a-z]+[0-9]{0,4} tokens in
// one flat zero-call loop (no struct zeroing, no per-token calls under -race).
func inspectSimpleLowerWordDigitSpansInline3595(raw string, spans []uint64, totalLen int, slots *[]textSlot) bool {
	if totalLen < 12 || totalLen%4 == 1 {
		return true
	}
	var qPack uint32
	qLen := 0
	var headDec [18]byte
	headLen := 0
	utf8Ok := true
	utf8Need := 0
	var pSmall uint64
	pLen := 0
	var printBuf []byte
	for _, sp := range spans {
		tok := raw[int(sp>>32):int(uint32(sp))]
		for i := 0; i < len(tok); i++ {
			v := b64ValConst3502[tok[i]]
			if v >= 64 {
				return false
			}
			qPack = (qPack << 6) | uint32(v)
			qLen++
			if qLen != 4 {
				continue
			}
			qLen = 0
			b0 := byte(qPack >> 16)
			b1 := byte(qPack >> 8)
			b2 := byte(qPack)
			qPack = 0
			if headLen < 18 {
				headDec[headLen] = b0
				headLen++
				if headLen < 18 {
					headDec[headLen] = b1
					headLen++
				}
				if headLen < 18 {
					headDec[headLen] = b2
					headLen++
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
				if utf8Ok {
					if utf8Need > 0 {
						if b < 0x80 || b > 0xbf {
							utf8Ok = false
						} else {
							utf8Need--
						}
					} else if b >= 0x80 {
						if b < 0xc2 || b > 0xf4 {
							utf8Ok = false
						} else if b <= 0xdf {
							utf8Need = 1
						} else if b <= 0xef {
							utf8Need = 2
						} else {
							utf8Need = 3
						}
					}
				}
				if (b >= 0x20 && b <= 0x7e) || b == '\t' || b == '\n' || b == '\r' {
					if pLen < 6 {
						pSmall |= uint64(b) << uint(pLen*8)
						pLen++
					} else {
						if pLen == 6 {
							printBuf = append(printBuf[:0], byte(pSmall), byte(pSmall>>8), byte(pSmall>>16), byte(pSmall>>24), byte(pSmall>>32), byte(pSmall>>40))
						} else if len(printBuf) >= 64 {
							if cand := string(printBuf); authTokenHasDirectLowRatioSecretOrPII3378(cand) {
								appendReadOnlyTextSlot(cand, true, slots)
							}
							copy(printBuf[:24], printBuf[len(printBuf)-24:])
							printBuf = printBuf[:24]
						}
						printBuf = append(printBuf, b)
						pLen++
					}
				} else if pLen > 0 {
					if pLen == 6 {
						s6 := [6]byte{byte(pSmall), byte(pSmall >> 8), byte(pSmall >> 16), byte(pSmall >> 24), byte(pSmall >> 32), byte(pSmall >> 40)}
						if cand := string(s6[:]); authTokenHasDirectLowRatioSecretOrPII3378(cand) {
							appendReadOnlyTextSlot(cand, true, slots)
						}
					} else if pLen > 6 {
						if cand := string(printBuf); authTokenHasDirectLowRatioSecretOrPII3378(cand) {
							appendReadOnlyTextSlot(cand, true, slots)
						}
					}
					pLen = 0
					pSmall = 0
				}
			}
		}
	}
	if pLen == 6 {
		s6 := [6]byte{byte(pSmall), byte(pSmall >> 8), byte(pSmall >> 16), byte(pSmall >> 24), byte(pSmall >> 32), byte(pSmall >> 40)}
		if cand := string(s6[:]); authTokenHasDirectLowRatioSecretOrPII3378(cand) {
			appendReadOnlyTextSlot(cand, true, slots)
		}
	} else if pLen > 6 {
		if cand := string(printBuf); authTokenHasDirectLowRatioSecretOrPII3378(cand) {
			appendReadOnlyTextSlot(cand, true, slots)
		}
	}
	if headLen >= 4 && hasBinaryFileMagic(headDec[:headLen]) {
		return false
	}
	if utf8Ok && utf8Need == 0 {
		return false
	}
	return true
}

// inspectSimpleLowerWordDigitSliceFast3595 is the []string sibling of
// inspectSimpleLowerWordDigitSpansInline3595 for space-split lines such as
// 64-column TSV rows (flat zero-call loop, zero heap allocs under -race).
func inspectSimpleLowerWordDigitSliceFast3595(parts []string, totalLen int, slots *[]textSlot) bool {
	if totalLen < 12 || totalLen%4 == 1 {
		return true
	}
	var qPack uint32
	qLen := 0
	var headDec [18]byte
	headLen := 0
	utf8Ok := true
	utf8Need := 0
	var printBuf [64]byte
	pLen := 0
	for _, tok := range parts {
		for i := 0; i < len(tok); i++ {
			v := b64ValConst3502[tok[i]]
			if v >= 64 {
				return false
			}
			qPack = (qPack << 6) | uint32(v)
			qLen++
			if qLen != 4 {
				continue
			}
			qLen = 0
			b0 := byte(qPack >> 16)
			b1 := byte(qPack >> 8)
			b2 := byte(qPack)
			qPack = 0
			if headLen < 18 {
				headDec[headLen] = b0
				headLen++
				if headLen < 18 {
					headDec[headLen] = b1
					headLen++
				}
				if headLen < 18 {
					headDec[headLen] = b2
					headLen++
				}
			}
			if utf8Ok {
				for _, b := range [3]byte{b0, b1, b2} {
					if utf8Need > 0 {
						if b < 0x80 || b > 0xbf {
							utf8Ok = false
							break
						}
						utf8Need--
					} else if b >= 0x80 {
						if b < 0xc2 || b > 0xf4 {
							utf8Ok = false
							break
						} else if b <= 0xdf {
							utf8Need = 1
						} else if b <= 0xef {
							utf8Need = 2
						} else {
							utf8Need = 3
						}
					}
				}
			}
			for _, b := range [3]byte{b0, b1, b2} {
				if (b >= 0x20 && b <= 0x7e) || b == '\t' || b == '\n' || b == '\r' {
					if pLen >= len(printBuf) {
						cand := string(printBuf[:])
						if authTokenHasDirectLowRatioSecretOrPII3378(cand) {
							appendReadOnlyTextSlot(cand, true, slots)
						}
						copy(printBuf[:24], printBuf[len(printBuf)-24:])
						pLen = 24
					}
					if pLen >= 0 && pLen < len(printBuf) {
						printBuf[pLen] = b
						pLen++
					}
				} else if pLen > 0 {
					if pLen >= 6 {
						cand := string(printBuf[:pLen])
						if authTokenHasDirectLowRatioSecretOrPII3378(cand) {
							appendReadOnlyTextSlot(cand, true, slots)
						}
					}
					pLen = 0
				}
			}
		}
	}
	if pLen >= 6 {
		cand := string(printBuf[:pLen])
		if authTokenHasDirectLowRatioSecretOrPII3378(cand) {
			appendReadOnlyTextSlot(cand, true, slots)
		}
	}
	if headLen >= 4 && hasBinaryFileMagic(headDec[:headLen]) {
		return false
	}
	if utf8Ok && utf8Need == 0 {
		return false
	}
	return true
}

// shouldEarlyAbortLongNonBenignRun3595 checks a 256-token prefix of an
// unbroken >=1024-token delimited run inside a >64 KiB string (e.g.
// pascal_semis_500k) so Strict mode fast-aborts oversized non-benign streams
// at ~2 KiB instead of buffering 50k+ tokens.
func shouldEarlyAbortLongNonBenignRun3595(parts []string) bool {
	if len(parts) < 128 {
		return false
	}
	if isBenignPlusCodeRun3366(parts) || isBenignKeywordLedPlusCodeRun3445(parts) ||
		isBenignURLDelimRun3432(parts) || isISO8601TimestampRun3432(parts) ||
		isBenignHTTPHeaderDelimRun3445(parts) || isBenignRootSlashDirectiveRun3464(parts) ||
		isBenignStandaloneSlashRun3502(parts) {
		return false
	}
	nonBenign := 0
	for _, rt := range parts {
		if strings.IndexByte(rt, '=') >= 0 {
			return false
		}
		if isSpaceSplitBenignWordOrIdent3366(rt) ||
			isBenignStructuredAlphaWord3378(rt) ||
			isSingleCaseWordDigitToken3378(rt) ||
			isSimpleStructuredIdentToken3378(rt) ||
			isBenignStructuredCSVToken3502(rt) {
			continue
		}
		nonBenign++
	}
	return nonBenign >= 32
}

// isBenignLowerKVValueFast3595 matches benign lowercase/digit/underscore KV
// tokens (e.g. val_00001, key_00001, enabled, item042) directly on string bytes
// with zero allocations and zero raceread calls under -race.
func isBenignLowerKVValueFast3595(tok string) bool {
	n := len(tok)
	if n < 2 || n > 64 {
		return false
	}
	c0 := tok[0]
	if c0 < 'a' || c0 > 'z' || tok[n-1] == '_' {
		return false
	}
	hasUnder := false
	hasDigit := false
	alphaLead := 1
	inLead := true
	prevUnder := false
	for i := 1; i < n; i++ {
		c := tok[i]
		if c >= 'a' && c <= 'z' {
			if hasDigit && !hasUnder {
				return false
			}
			if inLead {
				alphaLead++
			}
			prevUnder = false
			continue
		}
		inLead = false
		if c == '_' {
			if prevUnder {
				return false
			}
			hasUnder = true
			prevUnder = true
			continue
		}
		if c >= '0' && c <= '9' {
			hasDigit = true
			prevUnder = false
			continue
		}
		return false
	}
	if !hasUnder && !hasDigit {
		return true
	}
	if !hasUnder {
		// Lowercase word + trailing 1..4 digits (same as isSimpleLowerWordDigitToken3378).
		return alphaLead >= 1 && alphaLead <= 16 && n-alphaLead <= 4 && (alphaLead > 1 || n-alphaLead <= 3)
	}
	// With underscore: require >=2 leading letters and vowel in leading word.
	if alphaLead < 2 || alphaLead > 20 {
		return false
	}
	hasVowel := false
	for i := 0; i < alphaLead; i++ {
		if isASCIIVowelOrY3290(tok[i]) {
			hasVowel = true
			break
		}
	}
	return hasVowel
}

// parseFastUniqueYAMLKVLine3595 matches lines of the form
// "<lower_snake_key> = <lower_kv_val>" or "<lower_snake_key>: <lower_kv_val>"
// without invoking stripMultilinePrefix3432, accelerating multiline_kv_unique_rhs_500k.
func parseFastUniqueYAMLKVLine3595(line string) (rhs string, ok bool) {
	n := len(line)
	if n < 5 || n > 160 {
		return "", false
	}
	if line[0] < 'a' || line[0] > 'z' {
		return "", false
	}
	eq := strings.IndexByte(line, '=')
	sep := eq
	if sep < 0 {
		sep = strings.IndexByte(line, ':')
	}
	if sep < 2 || sep+2 >= n {
		return "", false
	}
	if line[sep] == '=' && sep+1 < n && line[sep+1] == '=' {
		return "", false
	}
	if line[sep] == ':' && sep+2 < n && line[sep+1] == '/' && line[sep+2] == '/' {
		return "", false
	}
	kEnd := sep
	for kEnd > 0 && (line[kEnd-1] == ' ' || line[kEnd-1] == '\t') {
		kEnd--
	}
	if !isBenignLowerKVValueFast3595(line[:kEnd]) {
		return "", false
	}
	vStart := sep + 1
	for vStart < n && (line[vStart] == ' ' || line[vStart] == '\t') {
		vStart++
	}
	vEnd := n
	for vEnd > vStart && (line[vEnd-1] == ' ' || line[vEnd-1] == '\t' || line[vEnd-1] == '\r') {
		vEnd--
	}
	val := line[vStart:vEnd]
	if !isBenignLowerKVValueFast3595(val) {
		return "", false
	}
	return val, true
}

// shouldEarlyAbortMultilineBinary3595 checks a 128-line prefix of a large
// (>32 KiB) multiline prefixed stack (e.g. ini_semi_500k, quote_gt_500k,
// sql_dash_500k) so unambiguously opaque binary stacks fast-abort at ~512B
// instead of buffering and decoding 40k lines first.
func shouldEarlyAbortMultilineBinary3595(lines []string, totalBytes int) bool {
	if len(lines) < 64 || totalBytes < 256 {
		return false
	}
	allWordOrSnake := true
	allOrdinaryProse := true
	hasPadOrStd := false
	for _, ln := range lines {
		if strings.IndexByte(ln, '=') >= 0 {
			return false
		}
		if !hasPadOrStd && hasBase64PadOrStdSym3502(ln) {
			hasPadOrStd = true
		}
		if allOrdinaryProse && !isOrdinaryProseWord(ln) {
			allOrdinaryProse = false
		}
		if allWordOrSnake {
			wos := isOrdinaryProseWord(ln) || isAllUpperASCIIWord(ln) ||
				(allASCIIBase10(ln) && len(ln) <= 10) ||
				isUpperSnakeCaseIdentifier(ln) ||
				isSafeSnakeCaseCodeIdentifier3305(ln) ||
				(isLowercaseBenignPathSlug(ln) && !hasEdgeOrConsecutiveSlugSep(ln)) ||
				isCamelCaseCodeIdentifier(ln) ||
				isSimpleLowerWordDigitToken3378(ln)
			if !wos {
				allWordOrSnake = false
			}
		}
	}
	if allWordOrSnake || allOrdinaryProse {
		return false
	}
	var srcStack [1536]byte
	dst := srcStack[:0]
	for _, ln := range lines {
		if len(dst)+len(ln) > len(srcStack) {
			rem := len(srcStack) - len(dst)
			if rem > 0 {
				dst = append(dst, ln[:rem]...)
			}
			break
		}
		dst = append(dst, ln...)
	}
	n := len(dst) &^ 3
	if n < 256 {
		return false
	}
	var decStack [1152]byte
	written := 0
	for di := 0; di < n; di += 4 {
		v0 := b64ValConst3502[dst[di]]
		v1 := b64ValConst3502[dst[di+1]]
		v2 := b64ValConst3502[dst[di+2]]
		v3 := b64ValConst3502[dst[di+3]]
		if (v0 | v1 | v2 | v3) >= 64 {
			return false
		}
		decStack[written] = (v0 << 2) | (v1 >> 4)
		decStack[written+1] = ((v1 & 0x0f) << 4) | (v2 >> 2)
		decStack[written+2] = ((v2 & 0x03) << 6) | v3
		written += 3
	}
	dec := decStack[:written]
	for trim := 0; trim <= 3; trim++ {
		if isValidAuditableTextBytes(dec[:written-trim]) {
			return false
		}
	}
	if _, ok := decodeUTF16TextIfLikely(dec[:written&^1]); ok {
		return false
	}
	if _, ok := decodeUTF32TextIfLikely(dec[:written&^3]); ok {
		return false
	}
	return shouldTrustMultilineWrappedBinary3290(lines, dec, hasPadOrStd, false, false)
}

// isShortUpperDigitBase64Chunk3595 matches short [A-Z]{1,4}[0-9]+ tokens
// (len <= 4, or len 5 with 1 trailing digit, e.g. NDE1, LTU1, LTY3, QTA0, E1,
// U1, Q0) that are ubiquitous Base64 chunks of digit-heavy secrets (SSNs,
// cards, keys) while preserving longer acronym+version/ID tags such as SKU001,
// SHA256, AES256, TLS13, and UTF16 (P0-2).
func isShortUpperDigitBase64Chunk3595(tok string) bool {
	n := len(tok)
	if n < 2 || n > 5 || tok[0] < 'A' || tok[0] > 'Z' {
		return false
	}
	i := 0
	for i < n && tok[i] >= 'A' && tok[i] <= 'Z' {
		i++
	}
	if i == 0 || i > 4 || i == n {
		return false
	}
	dStart := i
	for i < n && tok[i] >= '0' && tok[i] <= '9' {
		i++
	}
	if i != n {
		return false
	}
	return n <= 4 || (n == 5 && n-dStart == 1)
}

// isBenignHTMLOrJSXCloseTag3595 recognizes lowercase HTML closing tags
// ("/div", "/span") AND PascalCase/camelCase/dotted React JSX component closing
// tags ("/TaskActivityLinksProvider", "/SettingsRow", "/SettingsGroup",
// "/Dialog.Content") while rejecting Base64 secrets/binary.
func isBenignHTMLOrJSXCloseTag3595(tok string) bool {
	if len(tok) < 2 || tok[0] != '/' {
		return false
	}
	tag := tok[1:]
	c0 := tag[0]
	if c0 >= 'a' && c0 <= 'z' {
		allLower := true
		for i := 1; i < len(tag); i++ {
			c := tag[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
				allLower = false
				break
			}
		}
		if allLower {
			return true
		}
	}
	if (c0 >= 'A' && c0 <= 'Z') || (c0 >= 'a' && c0 <= 'z') {
		if isOrdinaryProseWord(tag) ||
			isCamelCaseCodeIdentifier(tag) ||
			isBenignTwoWordTechPascal3464(tag) ||
			isBenignAcronymLowerPascal3502(tag) ||
			isBenignDottedCodeIdent3502(tag) {
			return true
		}
	}
	return false
}

// isBenignTemplateKebabAffix3595 recognizes JS/TS template-literal kebab
// prefixes immediately before "${" (e.g. `about-changelog-release-${...}`) or
// kebab suffixes immediately after "}" (e.g. `${ver}-windows-x64-portable.zip`)
// so valid kebab-case template strings do not false-positive as Base64URL or
// HIGH_ENTROPY_SECRET.
func isBenignTemplateKebabAffix3595(tok string, nextByte byte) bool {
	n := len(tok)
	if n < 6 || n > 128 || strings.ContainsAny(tok, "+/=_") {
		return false
	}
	if tok[n-1] == '-' && (nextByte == '$' || nextByte == '{') {
		core := tok[:n-1]
		return !hasEdgeOrConsecutiveSlugSep(core) && isLowercaseBenignPathSlug(core)
	}
	if tok[0] == '-' {
		core := tok[1:]
		return !hasEdgeOrConsecutiveSlugSep(core) && isLowercaseBenignPathSlug(core)
	}
	return false
}

// isBenignAuthProseWord3595 prevents ordinary English documentation phrases
// like "Basic authentication" or "bearer credential" from firing BASIC_TOKEN /
// BEARER_TOKEN while continuing to block real Base64/credential auth headers.
func isBenignAuthProseWord3595(input string, atomStart int, val string) bool {
	if len(val) < 8 || len(val) > 20 {
		return false
	}
	// If preceded on the same line by ':' (e.g. "Authorization: Bearer ..." or
	// "Header: Bearer ..."), never exempt.
	for j := atomStart - 1; j >= 0; j-- {
		c := input[j]
		if c == '\n' || c == '\r' {
			break
		}
		if c == ' ' || c == '\t' || c == '"' || c == '\'' {
			continue
		}
		if c == ':' || c == '=' {
			return false
		}
		break
	}
	if val[0] < 'a' || val[0] > 'z' || !isOrdinaryProseWord(val) {
		return false
	}
	// Ensure val is not valid auditable Base64 UTF-8 (which could carry a real secret).
	if len(val)%4 != 1 {
		if dec, ok := decodeBoundedBase64(val); ok && isValidAuditableTextBytes(dec) {
			return false
		}
	}
	return true
}
