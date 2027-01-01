package privacy

const (
	maxWrappedNestDepth3445 = 16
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
	// Reject cross-boundary UTF-8 starters (bytes that could combine with the
	// next 3-byte quantum) so invalid-UTF-8 counts remain strictly additive.
	if b2 >= 0xC2 || (b1 >= 0xE0 && b1 <= 0xF4 && b2 >= 0x80 && b2 <= 0xBF) {
		return 0, 0, 0, false, false
	}
	p0 := (b0 >= 0x20 && b0 <= 0x7e) || b0 == '\t' || b0 == '\n' || b0 == '\r'
	p1 := (b1 >= 0x20 && b1 <= 0x7e) || b1 == '\t' || b1 == '\n' || b1 == '\r'
	p2 := (b2 >= 0x20 && b2 <= 0x7e) || b2 == '\t' || b2 == '\n' || b2 == '\r'
	if b0 >= 0xC2 && b0 <= 0xCF && b1 >= 0x80 && b1 <= 0xBF {
		// Self-contained 2-byte UTF-8 (b0, b1): require non-printable b2 so no
		// printable UTF-8 sequence spans across all 3 bytes.
		if p2 {
			return 0, 0, 0, false, false
		}
		if b2 >= 0x80 {
			inv++
		}
	} else {
		if b0 >= 0x80 {
			inv++
		}
		if b1 >= 0xC2 && b1 <= 0xDF && b2 >= 0x80 && b2 <= 0xBF {
			// Self-contained 2-byte UTF-8 (b1, b2): permit only for pure-lowercase
			// tokens (b0 is 'h'..'z' or non-printable; never uppercase/digit/symbol).
			if c0 < 'a' || c0 > 'z' {
				return 0, 0, 0, false, false
			}
		} else {
			if b1 >= 0x80 {
				inv++
			}
			if b2 >= 0x80 {
				inv++
			}
		}
	}
	if !p0 {
		nonP++
	}
	if !p1 {
		nonP++
	}
	if !p2 {
		nonP++
	}
	if c0 >= 'A' && c0 <= 'Z' && nonP < 3 {
		return 0, 0, 0, false, false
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
	return isFastBenignProse4Stack3464(sub)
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

// scanDataURIHeaderOWSClosedBefore3445 scans a data: URI header span
// [headerStart, hdrComma) tracking RFC 2045 quoted-string parameters and
// balanced bracket depth for (), [], and {} so a closing delimiter inside a
// quoted parameter (e.g. name=")" or charset="utf-8) ") never prematurely
// truncates the URI.
func scanDataURIHeaderOWSClosedBefore3445(s string, headerStart, hdrComma int, openDelim, closeDelim byte) (closedBefore bool, nestedDepth int) {
	inQuote := false
	escaped := false
	trackBracket := openDelim == '(' || openDelim == '[' || openDelim == '{' || openDelim == '<'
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
