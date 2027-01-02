package privacy

import (
	"bytes"
	"errors"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const jsonHexLower3432 = "0123456789abcdef"

func parseHex4Inline3445(b0, b1, b2, b3 byte) (rune, bool) {
	var v rune
	for _, c := range [4]byte{b0, b1, b2, b3} {
		v <<= 4
		switch {
		case c >= '0' && c <= '9':
			v |= rune(c - '0')
		case c >= 'a' && c <= 'f':
			v |= rune(c - 'a' + 10)
		case c >= 'A' && c <= 'F':
			v |= rune(c - 'A' + 10)
		default:
			return 0, false
		}
	}
	return v, true
}

// parseEscapedASCIIJSONString3432 accelerates large (>=4 KiB) escaped JSON
// strings (including inline \uXXXX escapes, UTF-16 surrogate pairs, multi-byte
// UTF-8, and invalid-UTF-8 U+FFFD replacement with exact encoding/json parity)
// by staging through non-escaping 4 KiB stack buffers, eliminating per-escape
// slicecopy TSAN range checks under Go -race.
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
	var out strings.Builder
	out.Grow(len(span))
	outLen := 0
	off := 0
	inLen := 0

	for {
		if off < len(span) && inLen < len(inBuf) {
			copied := copy(inBuf[inLen:], span[off:])
			inLen += copied
			off += copied
		}
		if inLen == 0 {
			break
		}
		limit := inLen
		if off < len(span) {
			// Reserve 12 bytes so a full \uXXXX\uYYYY surrogate pair or 4-byte
			// UTF-8 sequence never splits across a buffer refill boundary.
			limit = inLen - 12
		}
		j := 0
		for j < limit {
			if outLen >= len(outBuf)-8 {
				out.Write(outBuf[:outLen])
				outLen = 0
			}
			c := inBuf[j]
			if cleanJSONUnescPlainClass3668[c] != 0 {
				maxCopy := len(outBuf) - 8 - outLen
				runLim := limit
				if j+maxCopy < runLim {
					runLim = j + maxCopy
				}
				for j+4 <= runLim {
					c0, c1, c2, c3 := inBuf[j], inBuf[j+1], inBuf[j+2], inBuf[j+3]
					if (cleanJSONUnescPlainClass3668[c0] & cleanJSONUnescPlainClass3668[c1] &
						cleanJSONUnescPlainClass3668[c2] & cleanJSONUnescPlainClass3668[c3]) == 0 {
						break
					}
					outBuf[outLen] = c0
					outBuf[outLen+1] = c1
					outBuf[outLen+2] = c2
					outBuf[outLen+3] = c3
					outLen += 4
					j += 4
				}
				for j < runLim {
					ch := inBuf[j]
					if cleanJSONUnescPlainClass3668[ch] == 0 {
						break
					}
					outBuf[outLen] = ch
					outLen++
					j++
				}
				if j < limit && outLen < len(outBuf)-8 && inBuf[j] == 0xe2 && j+2 < inLen {
					b1, b2 := inBuf[j+1], inBuf[j+2]
					if b1 >= 0x80 && b1 <= 0xbf && b2 >= 0x80 && b2 <= 0xbf {
						outBuf[outLen] = 0xe2
						outBuf[outLen+1] = b1
						outBuf[outLen+2] = b2
						outLen += 3
						j += 3
					}
				}
				continue
			}
			if c < 0x20 {
				return "", 0, true, errors.New("invalid control character in JSON string")
			}
			if c == '\\' {
				if j+1 >= inLen {
					return "", 0, true, errors.New("unterminated JSON string escape")
				}
				switch inBuf[j+1] {
				case '"', '\\', '/':
					outBuf[outLen] = inBuf[j+1]
					outLen++
					j += 2
				case 'b':
					outBuf[outLen] = '\b'
					outLen++
					j += 2
				case 'f':
					outBuf[outLen] = '\f'
					outLen++
					j += 2
				case 'n':
					outBuf[outLen] = '\n'
					outLen++
					j += 2
				case 'r':
					outBuf[outLen] = '\r'
					outLen++
					j += 2
				case 't':
					outBuf[outLen] = '\t'
					outLen++
					j += 2
				case 'u':
					if j+6 > inLen {
						return "", 0, true, errors.New("truncated \\u escape in JSON string")
					}
					r1, ok := parseHex4Inline3445(inBuf[j+2], inBuf[j+3], inBuf[j+4], inBuf[j+5])
					if !ok {
						return "", 0, true, errors.New("invalid \\u escape in JSON string")
					}
					j += 6
					r := r1
					if utf16.IsSurrogate(r1) {
						if r1 >= 0xD800 && r1 <= 0xDBFF && j+6 <= inLen && inBuf[j] == '\\' && inBuf[j+1] == 'u' {
							if r2, ok2 := parseHex4Inline3445(inBuf[j+2], inBuf[j+3], inBuf[j+4], inBuf[j+5]); ok2 && r2 >= 0xDC00 && r2 <= 0xDFFF {
								r = utf16.DecodeRune(r1, r2)
								j += 6
							} else {
								r = utf8.RuneError
							}
						} else {
							r = utf8.RuneError
						}
					}
					outLen += utf8.EncodeRune(outBuf[outLen:], r)
				default:
					return "", 0, true, errors.New("invalid JSON string escape")
				}
				continue
			}
			r, size := utf8.DecodeRune(inBuf[j:inLen])
			if r == utf8.RuneError && size == 1 {
				outLen += utf8.EncodeRune(outBuf[outLen:], utf8.RuneError)
				j++
				continue
			}
			outLen += copy(outBuf[outLen:], inBuf[j:j+size])
			j += size
		}
		rem := inLen - j
		if rem > 0 {
			copy(inBuf[:rem], inBuf[j:inLen])
		}
		inLen = rem
		if off >= len(span) && inLen == 0 {
			break
		}
	}
	if outLen > 0 {
		out.Write(outBuf[:outLen])
	}
	return out.String(), closeQuote + 1, true, nil
}

// writeCanonicalJSONStringEscapedFast3432 accelerates large (>=2 KiB) JSON
// string escaping by staging output in a non-escaping 4 KiB stack buffer and
// pre-growing buf, eliminating tens of thousands of instrumented WriteString /
// slicecopy calls under Go -race while emitting byte-identical canonical JSON.
func writeCanonicalJSONStringEscapedFast3432(buf *bytes.Buffer, s string) bool {
	if len(s) < simdNormalizeCheckMinBytes3338 {
		return false
	}
	if buf.Cap()-buf.Len() < len(s)+2 {
		buf.Grow(len(s) + len(s)/4 + 16)
	}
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
			if cleanJSONASCIIClass3668[c] != 0 {
				maxCopy := len(outBuf) - 8 - outLen
				runLim := n
				if i+maxCopy < runLim {
					runLim = i + maxCopy
				}
				for i+4 <= runLim {
					c0, c1, c2, c3 := s[i], s[i+1], s[i+2], s[i+3]
					if (cleanJSONASCIIClass3668[c0] & cleanJSONASCIIClass3668[c1] &
						cleanJSONASCIIClass3668[c2] & cleanJSONASCIIClass3668[c3]) == 0 {
						break
					}
					outBuf[outLen] = c0
					outBuf[outLen+1] = c1
					outBuf[outLen+2] = c2
					outBuf[outLen+3] = c3
					outLen += 4
					i += 4
				}
				for i < runLim {
					ch := s[i]
					if cleanJSONASCIIClass3668[ch] == 0 {
						break
					}
					outBuf[outLen] = ch
					outLen++
					i++
				}
				if i < n && outLen < len(outBuf)-8 && s[i] == 0xe2 && i+2 < n {
					b1, b2 := s[i+1], s[i+2]
					if b1 >= 0x80 && b1 <= 0xbf && b2 >= 0x80 && b2 <= 0xbf &&
						!(b1 == 0x80 && (b2 == 0xa8 || b2 == 0xa9)) {
						outBuf[outLen] = 0xe2
						outBuf[outLen+1] = b1
						outBuf[outLen+2] = b2
						outLen += 3
						i += 3
					}
				}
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
		if c == 0xe2 && i+2 < n {
			b1, b2 := s[i+1], s[i+2]
			if b1 >= 0x80 && b1 <= 0xbf && b2 >= 0x80 && b2 <= 0xbf &&
				!(b1 == 0x80 && (b2 == 0xa8 || b2 == 0xa9)) {
				outBuf[outLen] = c
				outBuf[outLen+1] = b1
				outBuf[outLen+2] = b2
				outLen += 3
				i += 3
				continue
			}
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			outLen += copy(outBuf[outLen:], `\ufffd`)
			i++
			continue
		}
		if r == '\u2028' || r == '\u2029' {
			if r == '\u2028' {
				outLen += copy(outBuf[outLen:], `\u2028`)
			} else {
				outLen += copy(outBuf[outLen:], `\u2029`)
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

// validateUnescapedJSONStringFast3595 validates large (>=4 KiB) unescaped
// non-ASCII JSON string bytes through a 4 KiB stack buffer with an inline
// 3-byte U+2000..U+2FFF (0xe2 0x80..0xbf 0x80..0xbf) fast path, avoiding
// per-byte heap raceread instrumentation under Go -race.
func validateUnescapedJSONStringFast3595(rawSpan []byte) (string, bool, error) {
	if len(rawSpan) < fastStrictJSONMinBytes3338 {
		return "", false, nil
	}
	var inBuf [4096]byte
	off := 0
	inLen := 0
	for {
		if off < len(rawSpan) && inLen < len(inBuf) {
			cp := copy(inBuf[inLen:], rawSpan[off:])
			inLen += cp
			off += cp
		}
		if inLen == 0 {
			return string(rawSpan), true, nil
		}
		lim := inLen
		if off < len(rawSpan) {
			lim = inLen - 4
		}
		j := 0
		for j < lim {
			c := inBuf[j]
			if c >= 0x20 && c < utf8.RuneSelf {
				j++
				continue
			}
			if c < 0x20 {
				return "", true, errors.New("invalid control character in JSON string")
			}
			if c == 0xe2 && j+2 < inLen && inBuf[j+1] >= 0x80 && inBuf[j+1] <= 0xbf && inBuf[j+2] >= 0x80 && inBuf[j+2] <= 0xbf {
				j += 3
				continue
			}
			r, size := utf8.DecodeRune(inBuf[j:inLen])
			if r == utf8.RuneError && size == 1 {
				return "", false, nil
			}
			j += size
		}
		rem := inLen - j
		if rem > 0 {
			copy(inBuf[:rem], inBuf[j:inLen])
		}
		inLen = rem
	}
}
