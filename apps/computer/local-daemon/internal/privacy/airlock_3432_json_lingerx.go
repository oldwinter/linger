package privacy

import (
	"bytes"
	"errors"
	"unicode/utf8"
)

const jsonHexLower3432 = "0123456789abcdef"

// parseEscapedASCIIJSONString3432 accelerates large (>=4 KiB) escaped JSON
// strings containing only printable ASCII bytes and simple escapes (\n, \\,
// \", \/, \r, \t, \b, \f) by staging through non-escaping 4 KiB stack buffers,
// eliminating per-escape slicecopy TSAN range checks under Go -race. Non-ASCII,
// raw controls, or \u escapes return handled=false to fall back identically.
func parseEscapedASCIIJSONString3432(raw []byte, start int) (val string, endPos int, handled bool, err error) {
	if len(raw)-start < fastStrictJSONMinBytes3338 {
		return "", 0, false, nil
	}
	closeQuote := -1
	for i := start; i < len(raw); {
		relQ := bytes.IndexByte(raw[i:], '"')
		if relQ < 0 {
			return "", 0, false, nil
		}
		qPos := i + relQ
		bs := 0
		for qPos-1-bs >= start && raw[qPos-1-bs] == '\\' {
			bs++
		}
		if bs%2 == 0 {
			closeQuote = qPos
			break
		}
		i = qPos + 1
	}
	if closeQuote < 0 || closeQuote-start < fastStrictJSONMinBytes3338 {
		return "", 0, false, nil
	}
	span := raw[start:closeQuote]
	var inBuf [4096]byte
	var outBuf [4096]byte
	out := make([]byte, len(span))
	dst := 0
	outLen := 0
	pendingEsc := false

	for off := 0; off < len(span); {
		m := copy(inBuf[:], span[off:])
		off += m
		for j := 0; j < m; j++ {
			c := inBuf[j]
			if c < 0x20 || c >= 0x7f {
				return "", 0, false, nil
			}
			if pendingEsc {
				pendingEsc = false
				var rep byte
				switch c {
				case '"', '\\', '/':
					rep = c
				case 'b':
					rep = '\b'
				case 'f':
					rep = '\f'
				case 'n':
					rep = '\n'
				case 'r':
					rep = '\r'
				case 't':
					rep = '\t'
				case 'u':
					return "", 0, false, nil
				default:
					return "", 0, true, errors.New("invalid JSON string escape")
				}
				outBuf[outLen] = rep
				outLen++
				if outLen == len(outBuf) {
					dst += copy(out[dst:], outBuf[:])
					outLen = 0
				}
				continue
			}
			if c == '\\' {
				pendingEsc = true
				continue
			}
			outBuf[outLen] = c
			outLen++
			if outLen == len(outBuf) {
				dst += copy(out[dst:], outBuf[:])
				outLen = 0
			}
		}
	}
	if pendingEsc {
		return "", 0, true, errors.New("unterminated JSON string escape")
	}
	if outLen > 0 {
		dst += copy(out[dst:], outBuf[:outLen])
	}
	return string(out[:dst]), closeQuote + 1, true, nil
}

// writeCanonicalJSONStringEscapedFast3432 accelerates large (>=2 KiB) JSON
// string escaping by staging output in a non-escaping 4 KiB stack buffer and
// pre-growing buf, eliminating tens of thousands of instrumented WriteString /
// slicecopy calls under Go -race while emitting byte-identical canonical JSON.
func writeCanonicalJSONStringEscapedFast3432(buf *bytes.Buffer, s string) bool {
	if len(s) < simdNormalizeCheckMinBytes3338 {
		return false
	}
	buf.Grow(len(s) + len(s)/8 + 16)
	var outBuf [4096]byte
	outLen := 0
	n := len(s)

	for i := 0; i < n; {
		if outLen >= len(outBuf)-8 {
			buf.Write(outBuf[:outLen])
			outLen = 0
		}
		c := s[i]
		if c < utf8.RuneSelf {
			if c >= 0x20 && c != '"' && c != '\\' {
				outBuf[outLen] = c
				outLen++
				i++
				continue
			}
			outBuf[outLen] = '\\'
			switch c {
			case '"', '\\':
				outBuf[outLen+1] = c
				outLen += 2
			case '\b':
				outBuf[outLen+1] = 'b'
				outLen += 2
			case '\f':
				outBuf[outLen+1] = 'f'
				outLen += 2
			case '\n':
				outBuf[outLen+1] = 'n'
				outLen += 2
			case '\r':
				outBuf[outLen+1] = 'r'
				outLen += 2
			case '\t':
				outBuf[outLen+1] = 't'
				outLen += 2
			default:
				outBuf[outLen+1] = 'u'
				outBuf[outLen+2] = '0'
				outBuf[outLen+3] = '0'
				outBuf[outLen+4] = jsonHexLower3432[c>>4]
				outBuf[outLen+5] = jsonHexLower3432[c&0x0f]
				outLen += 6
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			if outLen > 0 {
				buf.Write(outBuf[:outLen])
				outLen = 0
			}
			buf.WriteString(`\ufffd`)
			i++
			continue
		}
		if r == '\u2028' || r == '\u2029' {
			if outLen > 0 {
				buf.Write(outBuf[:outLen])
				outLen = 0
			}
			if r == '\u2028' {
				buf.WriteString(`\u2028`)
			} else {
				buf.WriteString(`\u2029`)
			}
			i += size
			continue
		}
		outLen += copy(outBuf[outLen:], s[i:i+size])
		i += size
	}
	if outLen > 0 {
		buf.Write(outBuf[:outLen])
	}
	return true
}
