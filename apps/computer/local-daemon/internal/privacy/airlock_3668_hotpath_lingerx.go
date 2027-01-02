package privacy

import (
	"errors"
	"io"
	"math"
	"strings"
)

const (
	byteMaskMinBytes3668        = 2048
	initialBoundedReadCap3668   = 8 * 1024
	defaultUnknownLengthCap3668 = 512

	cleanASCIIInvLo3668 uint64 = ((uint64(1) << 32) - 1) &^ ((uint64(1) << '\t') | (uint64(1) << '\n') | (uint64(1) << '\r'))
	cleanASCIIInvHi3668 uint64 = uint64(1) << 63

	cleanJSONInvLo3668 uint64 = ((uint64(1) << 32) - 1) | (uint64(1) << '"')
	cleanJSONInvHi3668 uint64 = (uint64(1) << ('\\' - 64)) | (uint64(1) << 63)

	digitMaskLo3668 uint64 = ((uint64(1) << 10) - 1) << '0'

	dataDMaskHi3668 uint64 = (uint64(1) << ('d' - 64)) | (uint64(1) << ('D' - 64))
	dataAMaskHi3668 uint64 = (uint64(1) << ('a' - 64)) | (uint64(1) << ('A' - 64))
	dataTMaskHi3668 uint64 = (uint64(1) << ('t' - 64)) | (uint64(1) << ('T' - 64))

	wrapPrefilterLo3668 uint64 = (uint64(1) << '(') | (uint64(1) << '<') |
		(uint64(1) << '"') | (uint64(1) << '\'') | (uint64(1) << '*')
	wrapPrefilterHi3668 uint64 = (uint64(1) << ('[' - 64)) | (uint64(1) << ('{' - 64)) |
		(uint64(1) << ('`' - 64)) | (uint64(1) << ('~' - 64))

	unifiedDelimPrefilterLo3668 uint64 = (uint64(1) << ',') | (uint64(1) << ';') | (uint64(1) << '.') |
		(uint64(1) << '\'') | (uint64(1) << ':') | (uint64(1) << '=') | (uint64(1) << '&') |
		(uint64(1) << '!') | (uint64(1) << '#') | (uint64(1) << '$') | (uint64(1) << '?') |
		(uint64(1) << '<') | (uint64(1) << '>') | (uint64(1) << '*') | (uint64(1) << '%')
	unifiedDelimPrefilterHi3668 uint64 = (uint64(1) << ('|' - 64)) | (uint64(1) << ('\\' - 64)) |
		(uint64(1) << ('@' - 64)) | (uint64(1) << ('^' - 64)) | (uint64(1) << ('~' - 64))

	delimOrWrapPrefilterLo3668 uint64 = unifiedDelimPrefilterLo3668 | wrapPrefilterLo3668 | (uint64(1) << '\t')
	delimOrWrapPrefilterHi3668 uint64 = unifiedDelimPrefilterHi3668 | wrapPrefilterHi3668

	mixedDelimPrefilterLo3668 uint64 = (uint64(1) << '!') | (uint64(1) << '#') | (uint64(1) << '$') |
		(uint64(1) << '%') | (uint64(1) << '&') | (uint64(1) << '*') | (uint64(1) << '+') |
		(uint64(1) << ',') | (uint64(1) << '-') | (uint64(1) << '.') | (uint64(1) << '/') |
		(uint64(1) << ':') | (uint64(1) << ';') | (uint64(1) << '<') | (uint64(1) << '=') |
		(uint64(1) << '>') | (uint64(1) << '?')
	mixedDelimPrefilterHi3668 uint64 = (uint64(1) << ('@' - 64)) | (uint64(1) << ('\\' - 64)) |
		(uint64(1) << ('^' - 64)) | (uint64(1) << ('_' - 64)) | (uint64(1) << ('|' - 64)) |
		(uint64(1) << ('~' - 64))

	nonASCIIWrapMask3_3668 uint64 = (uint64(1) << (0xc2 - 192)) |
		(uint64(1) << (0xc3 - 192)) |
		(uint64(1) << (0xe2 - 192)) |
		(uint64(1) << (0xe3 - 192)) |
		(uint64(1) << (0xef - 192))

	// Compile-time 256-byte table: 1 for clean JSON string ASCII (0x20..0x7E \ {'"', '\\'}), 0 otherwise.
	cleanJSONASCIIClass3668 = "" +
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x00..0x0f
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x10..0x1f
		"\x01\x01\x00\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x20..0x2f ('"':0)
		"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x30..0x3f
		"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x40..0x4f
		"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00\x01\x01\x01" + // 0x50..0x5f ('\\':0)
		"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x60..0x6f
		"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00" + // 0x70..0x7f (DEL:0)
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x80..0x8f
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x90..0x9f
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xa0..0xaf
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xb0..0xbf
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xc0..0xcf
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xd0..0xdf
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xe0..0xef
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" // 0xf0..0xff

	// Compile-time 256-byte table: 1 for plain ASCII inside already-delimited JSON string content (0x20..0x7E \ {'\\'}).
	cleanJSONUnescPlainClass3668 = "" +
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x00..0x0f
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x10..0x1f
		"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x20..0x2f
		"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x30..0x3f
		"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x40..0x4f
		"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00\x01\x01\x01" + // 0x50..0x5f ('\\':0)
		"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01" + // 0x60..0x6f
		"\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x01\x00" + // 0x70..0x7f (DEL:0)
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x80..0x8f
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0x90..0x9f
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xa0..0xaf
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xb0..0xbf
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xc0..0xcf
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xd0..0xdf
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" + // 0xe0..0xef
		"\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00" // 0xf0..0xff
)

// bytePresenceMask3668 records the exact set of byte values present in a string
// in a single zero-allocation, zero-raceread leaf pass so downstream Airlock
// scanners and detectors answer presence prefilters in O(1).
type bytePresenceMask3668 [4]uint64

func computeBytePresenceMask3668(s string) bytePresenceMask3668 {
	var seen [256]byte
	n := len(s)
	i := 0
	for ; i+8 <= n; i += 8 {
		seen[s[i]] = 1
		seen[s[i+1]] = 1
		seen[s[i+2]] = 1
		seen[s[i+3]] = 1
		seen[s[i+4]] = 1
		seen[s[i+5]] = 1
		seen[s[i+6]] = 1
		seen[s[i+7]] = 1
	}
	for ; i < n; i++ {
		seen[s[i]] = 1
	}
	var m bytePresenceMask3668
	for w := 0; w < 4; w++ {
		base := w * 64
		var bits uint64
		for b := 0; b < 64; b++ {
			if seen[base+b] != 0 {
				bits |= uint64(1) << uint(b)
			}
		}
		m[w] = bits
	}
	return m
}

func (m *bytePresenceMask3668) hasByte(b byte) bool {
	return (m[b>>6] & (uint64(1) << (b & 63))) != 0
}

func (m *bytePresenceMask3668) isAllCleanASCIIAndWS() bool {
	return (m[2]|m[3]) == 0 && (m[0]&cleanASCIIInvLo3668) == 0 && (m[1]&cleanASCIIInvHi3668) == 0
}

func (m *bytePresenceMask3668) isAllCleanJSONASCII() bool {
	return (m[2]|m[3]) == 0 && (m[0]&cleanJSONInvLo3668) == 0 && (m[1]&cleanJSONInvHi3668) == 0
}

func (m *bytePresenceMask3668) hasDigit() bool {
	return (m[0] & digitMaskLo3668) != 0
}

func (m *bytePresenceMask3668) hasDataSchemeChars() bool {
	return m.hasByte(':') &&
		(m[1]&dataDMaskHi3668) != 0 &&
		(m[1]&dataAMaskHi3668) != 0 &&
		(m[1]&dataTMaskHi3668) != 0
}

func (m *bytePresenceMask3668) hasNewline() bool {
	return (m[0] & ((uint64(1) << '\n') | (uint64(1) << '\r'))) != 0
}

func (m *bytePresenceMask3668) hasSpaceOrTab() bool {
	return (m[0] & ((uint64(1) << ' ') | (uint64(1) << '\t'))) != 0
}

func (m *bytePresenceMask3668) hasNonASCIIWrapOrPunct() bool {
	return (m[3] & nonASCIIWrapMask3_3668) != 0
}

func (m *bytePresenceMask3668) hasAnyWrap() bool {
	return (m[0]&wrapPrefilterLo3668) != 0 || (m[1]&wrapPrefilterHi3668) != 0
}

func (m *bytePresenceMask3668) hasAnyUnifiedDelim() bool {
	return (m[0]&unifiedDelimPrefilterLo3668) != 0 || (m[1]&unifiedDelimPrefilterHi3668) != 0
}

func (m *bytePresenceMask3668) hasAnyDelimOrWrap() bool {
	return (m[0]&delimOrWrapPrefilterLo3668) != 0 || (m[1]&delimOrWrapPrefilterHi3668) != 0
}

func (m *bytePresenceMask3668) hasAnyMixedDelim() bool {
	return (m[0]&mixedDelimPrefilterLo3668) != 0 || (m[1]&mixedDelimPrefilterHi3668) != 0
}

// boundedPayloadReadLimit3668 computes the overflow-safe io.LimitReader bound
// required to detect payloads exceeding maxPayloadBytes without signed int64 wrap.
func boundedPayloadReadLimit3668(maxPayloadBytes int64) int64 {
	if maxPayloadBytes < 0 {
		return 0
	}
	if maxPayloadBytes == math.MaxInt64 {
		return math.MaxInt64
	}
	return maxPayloadBytes + 1
}

// readBoundedRequestBody3668 reads at most maxPayloadBytes+1 bytes from body
// (clamped to math.MaxInt64) using bounded progressive buffer growth so neither
// signed int64 overflow nor spoofed large Content-Length headers can panic or
// trigger eager heap amplification before real bytes arrive.
func readBoundedRequestBody3668(body io.Reader, contentLength, maxPayloadBytes int64) ([]byte, error) {
	limit := boundedPayloadReadLimit3668(maxPayloadBytes)
	if limit == 0 || body == nil {
		return []byte{}, nil
	}
	const maxSliceCap = int64(math.MaxInt)
	maxAllowedCap := min(limit, maxSliceCap)

	var (
		initCap   int64
		targetCap int64
	)
	if contentLength <= 0 {
		initCap = min(int64(defaultUnknownLengthCap3668), maxAllowedCap)
	} else {
		clPlusOne := int64(math.MaxInt64)
		if contentLength < math.MaxInt64 {
			clPlusOne = contentLength + 1
		}
		initCap = min(clPlusOne, int64(initialBoundedReadCap3668), maxAllowedCap)
		if clPlusOne <= maxAllowedCap {
			targetCap = clPlusOne
		}
	}

	lr := io.LimitedReader{R: body, N: limit}
	buf := make([]byte, 0, int(initCap))
	for {
		if len(buf) == cap(buf) {
			if int64(len(buf)) >= maxSliceCap {
				return buf, io.ErrShortBuffer
			}
			// Probe 1 byte on the stack before growing so streams ending or
			// failing at an exact buffer boundary never trigger an extra allocation.
			var probe [1]byte
			pn, perr := lr.Read(probe[:])
			if pn == 0 {
				if errors.Is(perr, io.EOF) {
					return buf, nil
				}
				if perr != nil {
					return buf, perr
				}
				continue
			}
			if perr != nil || int64(len(buf))+1 >= limit {
				grown := make([]byte, len(buf)+1)
				copy(grown, buf)
				grown[len(buf)] = probe[0]
				if errors.Is(perr, io.EOF) {
					return grown, nil
				}
				return grown, perr
			}
			curCap := int64(cap(buf))
			var nextCap int64
			if curCap > maxAllowedCap/2 {
				nextCap = maxAllowedCap
			} else {
				nextCap = curCap * 2
			}
			if targetCap > curCap && nextCap > targetCap {
				nextCap = targetCap
			}
			if nextCap <= curCap {
				return buf, io.ErrShortBuffer
			}
			grown := make([]byte, len(buf)+1, int(nextCap))
			copy(grown, buf)
			grown[len(buf)] = probe[0]
			buf = grown
		}
		n, err := lr.Read(buf[len(buf):cap(buf)])
		buf = buf[:len(buf)+n]
		if errors.Is(err, io.EOF) {
			return buf, nil
		}
		if err != nil {
			return buf, err
		}
		if int64(len(buf)) >= limit {
			return buf, nil
		}
	}
}

// isAllCleanJSONStringASCIIString3668 proves in a single 8-byte-unrolled leaf
// pass (zero raceread instrumentation under -race) that every byte in s lies in
// [0x20..0x7E] \ {'"', '\\'}, replacing up to 93 strings.Count full scans.
func isAllCleanJSONStringASCIIString3668(s string) bool {
	n := len(s)
	i := 0
	for ; i+8 <= n; i += 8 {
		if (cleanJSONASCIIClass3668[s[i]] & cleanJSONASCIIClass3668[s[i+1]] &
			cleanJSONASCIIClass3668[s[i+2]] & cleanJSONASCIIClass3668[s[i+3]] &
			cleanJSONASCIIClass3668[s[i+4]] & cleanJSONASCIIClass3668[s[i+5]] &
			cleanJSONASCIIClass3668[s[i+6]] & cleanJSONASCIIClass3668[s[i+7]]) == 0 {
			return false
		}
	}
	for ; i < n; i++ {
		if cleanJSONASCIIClass3668[s[i]] == 0 {
			return false
		}
	}
	return true
}

// isAllCleanJSONStringASCIIBytes3668 stages b through a non-escaping 4 KiB
// stack buffer to prove every byte lies in [0x20..0x7E] \ {'"', '\\'} in one
// pass with one TSAN range check per 4 KiB instead of up to 93 bytes.Count scans.
func isAllCleanJSONStringASCIIBytes3668(b []byte) bool {
	var buf [4096]byte
	for off := 0; off < len(b); {
		m := copy(buf[:], b[off:])
		j := 0
		for ; j+8 <= m; j += 8 {
			if (cleanJSONASCIIClass3668[buf[j]] & cleanJSONASCIIClass3668[buf[j+1]] &
				cleanJSONASCIIClass3668[buf[j+2]] & cleanJSONASCIIClass3668[buf[j+3]] &
				cleanJSONASCIIClass3668[buf[j+4]] & cleanJSONASCIIClass3668[buf[j+5]] &
				cleanJSONASCIIClass3668[buf[j+6]] & cleanJSONASCIIClass3668[buf[j+7]]) == 0 {
				return false
			}
		}
		for ; j < m; j++ {
			if cleanJSONASCIIClass3668[buf[j]] == 0 {
				return false
			}
		}
		off += m
	}
	return true
}

// skipBenignLowerKVLinesDelim3668 batch-skips consecutive
// "<benign_lower_snake> = <benign_lower_kv>\n" lines for scanUnifiedDelimitedRuns3464
// after an initial fastKV line match, preserving exact per-line benign proofs.
func skipBenignLowerKVLinesDelim3668(raw string, start int, lastPfx *string, lastLen *int) int {
	n := len(raw)
	pos := start
	for pos+6 < n {
		c0 := raw[pos]
		if c0 < 'a' || c0 > 'z' {
			break
		}
		j := pos + 1
		for j < n && j-pos <= 64 {
			ch := raw[j]
			if (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '_' {
				j++
				continue
			}
			break
		}
		lhsLen := j - pos
		if lhsLen < 2 || lhsLen > 64 || j+5 >= n || raw[j] != ' ' || raw[j+1] != '=' || raw[j+2] != ' ' {
			break
		}
		rhsStart := j + 3
		if raw[rhsStart] < 'a' || raw[rhsStart] > 'z' {
			break
		}
		k := rhsStart + 1
		for k < n && k-rhsStart <= 64 {
			ch := raw[k]
			if (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '_' {
				k++
				continue
			}
			break
		}
		rhsLen := k - rhsStart
		if rhsLen < 2 || rhsLen > 64 || k >= n || (raw[k] != '\n' && raw[k] != '\r') {
			break
		}
		if !isBenignLowerKVValueFast3595(raw[rhsStart:k]) {
			break
		}
		lhs := raw[pos:j]
		if !matchesSafeSnakeDigitSuffix3502(lhs, *lastPfx, *lastLen) {
			if isBenignLowerKVValueFast3595(lhs) || isSafeLowerSnakeCaseFast3502(lhs) {
				if pfx, tl, ok := splitSafeSnakeDigitSuffix3502(lhs); ok {
					*lastPfx, *lastLen = pfx, tl
				}
			} else if !isOrdinaryProseWord(lhs) {
				break
			}
		}
		if raw[k] == '\r' && k+1 < n && raw[k+1] == '\n' {
			pos = k + 2
		} else {
			pos = k + 1
		}
	}
	return pos
}

// skipSingleSepSnakeKVLinesMixed3668 batch-skips lines of the exact form
// `<alnum_snake> = <alnum_snake>\n` followed by an ASCII alnum byte or EOF.
// Soundness proof for scanMixedAlnumShortChunkRuns3502:
//   - Each side uses at most one separator kind ('_', never consecutive '__'),
//     so multiMixed == 0 and sepMask has <= 1 bit set; maybeFlushMixedChecked3595
//     provably returns false on every such run regardless of length or casing.
//   - " = " and "\n" (followed by alnum/EOF) unconditionally terminate runs.
func skipSingleSepSnakeKVLinesMixed3668(raw string, start int) int {
	n := len(raw)
	pos := start
	for pos+5 < n {
		c0 := raw[pos]
		if mixedChunkByteClass3502[c0] != mcAlnum3502 {
			break
		}
		j := pos
		tokLen := 0
		prevUnder := false
		ok := true
		for j < n && j-pos <= 128 {
			ch := raw[j]
			if mixedChunkByteClass3502[ch] == mcAlnum3502 {
				tokLen++
				if tokLen > 64 {
					ok = false
					break
				}
				prevUnder = false
				j++
				continue
			}
			if ch == '_' && !prevUnder && j+1 < n && mixedChunkByteClass3502[raw[j+1]] == mcAlnum3502 {
				tokLen = 0
				prevUnder = true
				j++
				continue
			}
			break
		}
		if !ok || prevUnder || j+4 >= n || raw[j] != ' ' || raw[j+1] != '=' || raw[j+2] != ' ' {
			break
		}
		rhsStart := j + 3
		if mixedChunkByteClass3502[raw[rhsStart]] != mcAlnum3502 {
			break
		}
		k := rhsStart
		tokLen = 0
		prevUnder = false
		for k < n && k-rhsStart <= 128 {
			ch := raw[k]
			if mixedChunkByteClass3502[ch] == mcAlnum3502 {
				tokLen++
				if tokLen > 64 {
					ok = false
					break
				}
				prevUnder = false
				k++
				continue
			}
			if ch == '_' && !prevUnder && k+1 < n && mixedChunkByteClass3502[raw[k+1]] == mcAlnum3502 {
				tokLen = 0
				prevUnder = true
				k++
				continue
			}
			break
		}
		if !ok || prevUnder || k >= n || raw[k] != '\n' {
			break
		}
		next := k + 1
		if next < n && mixedChunkByteClass3502[raw[next]] != mcAlnum3502 {
			break
		}
		pos = next
	}
	return pos
}

// isBenignAllLowerMixedNoHitFast3668 proves in O(1) that an all-lowercase,
// zero-padding, zero-suspicion benign mixed window whose leading token is
// >=4 bytes and not an ordinary lowercase prose word (so trimStart == 0 in
// flushMixedAlnumWindow3502) cannot match either utf8.Valid(dec)&&zeroCnt==0
// or hasBinaryFileMagic across its first two Base64 quanta (8 bytes spanning
// span0 and span1).
func isBenignAllLowerMixedNoHitFast3668(raw string, span0, span1 uint64) bool {
	s0, e0 := int(span0>>32), int(uint32(span0))
	if e0-s0 < 4 || s0 < 0 || e0 > len(raw) {
		return false
	}
	tok0 := raw[s0:e0]
	hasNonLower := false
	for i := 0; i < len(tok0); i++ {
		if tok0[i] < 'a' || tok0[i] > 'z' {
			hasNonLower = true
			break
		}
	}
	if !hasNonLower {
		return false
	}
	v0, v1, v2, v3 := base64ValNoRace3502(tok0[0]), base64ValNoRace3502(tok0[1]), base64ValNoRace3502(tok0[2]), base64ValNoRace3502(tok0[3])
	if firstQuantumInvalidUTF8AndNoMagic3502(v0, v1, v2, v3) {
		return true
	}
	if v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0 {
		return false
	}
	b0 := byte((v0 << 2) | (v1 >> 4))
	switch b0 {
	case '%', 0x89, 0xff, 'G', 'P', 0x1f, 0x7f, 'M', 0xfe, 0xce, 0xcf, 0xca, 'S', 0xfd, '(', '7', 'R', 'B':
		return false
	}
	b1 := byte(((v1 & 0x0f) << 4) | (v2 >> 2))
	b2 := byte(((v2 & 0x03) << 6) | v3)
	needCont := 0
	for _, b := range [3]byte{b0, b1, b2} {
		if b == 0 {
			return true
		}
		if needCont > 0 {
			if b < 0x80 || b > 0xbf {
				return true
			}
			needCont--
		} else if b >= 0x80 {
			if b < 0xc2 || b > 0xf4 {
				return true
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
	s1, e1 := int(span1>>32), int(uint32(span1))
	if s1 < 0 || e1 > len(raw) || e1 <= s1 {
		return false
	}
	rem0 := len(tok0) - 4
	if rem0+(e1-s1) < 4 {
		return false
	}
	var q1 [4]byte
	qi := 0
	for k := 4; k < len(tok0) && qi < 4; k++ {
		q1[qi] = tok0[k]
		qi++
	}
	for k := s1; k < e1 && qi < 4; k++ {
		q1[qi] = raw[k]
		qi++
	}
	u0, u1, u2, u3 := b64ValConst3502[q1[0]], b64ValConst3502[q1[1]], b64ValConst3502[q1[2]], b64ValConst3502[q1[3]]
	if (u0 | u1 | u2 | u3) >= 64 {
		return false
	}
	d0 := (u0 << 2) | (u1 >> 4)
	d1 := ((u1 & 0x0f) << 4) | (u2 >> 2)
	d2 := ((u2 & 0x03) << 6) | u3
	for _, b := range [3]byte{d0, d1, d2} {
		if b == 0 {
			return true
		}
		if needCont > 0 {
			if b < 0x80 || b > 0xbf {
				return true
			}
			needCont--
		} else if b >= 0x80 {
			if b < 0xc2 || b > 0xf4 {
				return true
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
	return false
}

// fastAdvanceIdleSpaceSplit3668 jumps straight to the next candidate 2-token
// horizontal-space boundary via SIMD strings.IndexByte when appendSpaceSplitBase64Slots3464
// has no active run, preserving 100% exact token boundaries.
func fastAdvanceIdleSpaceSplit3668(raw string, i int, sepCh byte) (nextI int, found bool) {
	n := len(raw)
	for i < n {
		rel := strings.IndexByte(raw[i:], sepCh)
		if rel < 0 {
			return n, false
		}
		sp := i + rel
		spEnd := sp + 1
		for spEnd < n && raw[spEnd] == sepCh {
			spEnd++
		}
		if sp > i && spEnd < n {
			prev := raw[sp-1]
			next := raw[spEnd]
			if embB64Class3502[prev] != ebOther3502 && prev != '=' &&
				embB64Class3502[next] != ebOther3502 && next != '=' {
				s := sp - 1
				for s > i && embB64Class3502[raw[s-1]] != ebOther3502 {
					s--
				}
				return s, true
			}
		}
		i = spEnd
	}
	return n, false
}

func firstByteMask3668(masks []*bytePresenceMask3668) *bytePresenceMask3668 {
	if len(masks) > 0 {
		return masks[0]
	}
	return nil
}

func resolveByteMask3668(raw string, masks []*bytePresenceMask3668, buf *bytePresenceMask3668) *bytePresenceMask3668 {
	if len(masks) > 0 && masks[0] != nil {
		return masks[0]
	}
	if len(raw) >= byteMaskMinBytes3668 {
		*buf = computeBytePresenceMask3668(raw)
		return buf
	}
	return nil
}

func hasDataSchemeWithMask3668(raw string, mask *bytePresenceMask3668) bool {
	if mask != nil {
		if !mask.hasDataSchemeChars() {
			return false
		}
		if !mask.hasByte('D') && !mask.hasByte('A') && !mask.hasByte('T') {
			return strings.Contains(raw, "data:")
		}
	}
	return findNextDataSchemeASCII3338(raw, 0) >= 0
}

func trySkipRepeatedLongLine3668(raw string, start, tokEnd, prevEnd int) int {
	ls := start
	for ls > prevEnd && start-ls < 256 && raw[ls-1] != '\n' {
		ls--
	}
	if ls == 0 || raw[ls-1] == '\n' {
		return skipRepeatedNoOpUnit3464(raw, ls, tokEnd+1)
	}
	return tokEnd + 1
}

func hasUnifiedDelimOrNonASCII3668(raw string, mask *bytePresenceMask3668) bool {
	if mask != nil {
		return mask.hasAnyUnifiedDelim() || mask.hasNonASCIIWrapOrPunct()
	}
	return containsAnyASCIIByteSIMD3432(raw, unifiedDelimPrefilter3502) || hasNonASCIIWrapOrPunctByte3595(raw)
}

func hasLtAndSlash3668(raw string, mask *bytePresenceMask3668) (hasLt, hasSlash bool) {
	if mask != nil {
		hasLt = mask.hasByte('<')
		return hasLt, hasLt && mask.hasByte('/')
	}
	hasLt = strings.IndexByte(raw, '<') >= 0
	return hasLt, hasLt && strings.IndexByte(raw, '/') >= 0
}

func advanceUnifiedDelimNoOp3668(raw string, start, nextPos, noOpStart, noOpToks int) (int, int, int) {
	n := len(raw)
	end := nextPos
	for end < n && raw[end] == ' ' {
		end++
	}
	if noOpStart < 0 {
		return nextPos, start, 1
	}
	noOpToks++
	if end-noOpStart <= 256 && end < n && raw[noOpStart] == raw[end] {
		if nextI := skipRepeatedNoOpUnit3464(raw, noOpStart, end); nextI > end {
			return nextI, -1, 0
		}
		if noOpToks >= 8 {
			return nextPos, -1, 0
		}
		return nextPos, noOpStart, noOpToks
	}
	if noOpToks >= 8 || end-noOpStart > 256 {
		return nextPos, -1, 0
	}
	return nextPos, noOpStart, noOpToks
}

func inspectFilteredTokenRun3668(
	input string,
	start, i int,
	flags byte,
	enableHighEntropy bool,
	minEntropyLen int,
	minEntropy float64,
	lastSafeSnakePfx *string,
	lastSafeSnakeLen *int,
	findings []Finding,
) []Finding {
	n := len(input)
	tokLen := i - start
	if tokLen >= 5 && tokLen < 12 && (!enableHighEntropy || tokLen < minEntropyLen) && !(i+2 < n && input[i] == ':') {
		c0 := input[start] | 0x20
		last := input[i-1] | 0x20
		maybeBearer := (tokLen == 5 || tokLen == 6) && c0 == 'b'
		maybeCredField := tokLen >= 6 && (last == 'd' || last == 't' || last == 'y' || last == 'n' || last == 'l') &&
			!(i < n && (input[i] == '\n' || input[i] == '\r'))
		if !maybeBearer && !maybeCredField {
			return findings
		}
	}
	if flags&(twUpper3502|twDash3502) == 0 && tokLen >= 5 && !(i+2 < n && input[i] == ':') {
		c0 := input[start]
		last := input[i-1] | 0x20
		maybeKnown := tokLen >= 15 && (c0 == 's' || c0 == 'p' || c0 == 'r' || c0 == 'g' || c0 == 'x')
		maybeBearer := (tokLen == 5 || tokLen == 6) && c0 == 'b'
		maybeCredField := tokLen >= 6 && tokLen <= 64 && (last == 'd' || last == 't' || last == 'y' || last == 'n' || last == 'l') &&
			!(i < n && (input[i] == '\n' || input[i] == '\r'))
		if !maybeKnown && !maybeBearer && !maybeCredField {
			if tokLen < 15 {
				return findings
			}
			if flags&twDot3502 == 0 {
				if !enableHighEntropy || tokLen < minEntropyLen {
					return findings
				}
				if flags&twUnder3502 != 0 {
					tok := input[start:i]
					if matchesSafeSnakeDigitSuffix3502(tok, *lastSafeSnakePfx, *lastSafeSnakeLen) {
						return findings
					}
					if isSafeLowerSnakeCaseFast3502(tok) {
						if pfx, tl, ok := splitSafeSnakeDigitSuffix3502(tok); ok {
							*lastSafeSnakePfx, *lastSafeSnakeLen = pfx, tl
						}
						return findings
					}
					if isSafeSnakeCaseCodeIdentifier3305(tok) {
						return findings
					}
				}
			}
		}
	}
	return inspectTokenAndAssignmentAtom3464(input, start, i, enableHighEntropy, minEntropyLen, minEntropy, findings)
}

func inspectSimpleLowerWordDigitSliceFast3668(parts []string, totalLen int, slots *[]textSlot) bool {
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
	flushPrint := func() {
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
			if b0 > 0x7e {
				if pLen >= 6 {
					flushPrint()
				} else {
					pLen, pSmall = 0, 0
				}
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
			for _, b := range [3]byte{b0, b1, b2} {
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
					if pLen >= 6 {
						flushPrint()
					} else {
						pLen, pSmall = 0, 0
					}
				}
			}
		}
	}
	if pLen >= 6 {
		flushPrint()
	}
	if headLen >= 4 && hasBinaryFileMagic(headDec[:headLen]) {
		return false
	}
	if utf8Ok && utf8Need == 0 {
		return false
	}
	return true
}
