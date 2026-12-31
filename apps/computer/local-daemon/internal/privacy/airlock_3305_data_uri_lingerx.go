package privacy

import (
	"encoding/base64"
	"strings"
)

const (
	maxSpeculativeInvalidB64Tokens3305 = 8
)

var base64ValTable3305 = func() [256]int8 {
	var t [256]int8
	for i := range t {
		t[i] = -1
	}
	for c := 'A'; c <= 'Z'; c++ {
		t[c] = int8(c - 'A')
	}
	for c := 'a'; c <= 'z'; c++ {
		t[c] = int8(c - 'a' + 26)
	}
	for c := '0'; c <= '9'; c++ {
		t[c] = int8(c - '0' + 52)
	}
	t['+'] = 62
	t['-'] = 62
	t['/'] = 63
	t['_'] = 63
	t['='] = -2
	return t
}()

// streamingAuditableUTF83305 validates UTF-8 and rejects NUL/control binary
// bytes incrementally in O(1) per byte with zero heap allocations. Because it
// is a plain value type, speculative lookahead snapshots it by simple copy.
type streamingAuditableUTF83305 struct {
	utf8Cur rune
	utf8Min rune
	utf8Rem uint8
	invalid bool
}

func (u *streamingAuditableUTF83305) feedByte(c byte) {
	if u.invalid {
		return
	}
	if u.utf8Rem == 0 {
		if c < 0x80 {
			if c == 0 || (c < 0x20 && c != '\t' && c != '\n' && c != '\r' && c != '\f') || c == 0x7f {
				u.invalid = true
			}
			return
		}
		switch {
		case c >= 0xC2 && c <= 0xDF:
			u.utf8Rem = 1
			u.utf8Cur = rune(c & 0x1F)
			u.utf8Min = 0x80
		case c >= 0xE0 && c <= 0xEF:
			u.utf8Rem = 2
			u.utf8Cur = rune(c & 0x0F)
			u.utf8Min = 0x800
		case c >= 0xF0 && c <= 0xF4:
			u.utf8Rem = 3
			u.utf8Cur = rune(c & 0x07)
			u.utf8Min = 0x10000
		default:
			u.invalid = true
		}
		return
	}
	if c&0xC0 != 0x80 {
		u.invalid = true
		return
	}
	u.utf8Cur = (u.utf8Cur << 6) | rune(c&0x3F)
	u.utf8Rem--
	if u.utf8Rem == 0 {
		if u.utf8Cur < u.utf8Min || u.utf8Cur > 0x10FFFF || (u.utf8Cur >= 0xD800 && u.utf8Cur <= 0xDFFF) {
			u.invalid = true
		}
	}
}

type streamingBase643305 struct {
	qBuf    [4]int8
	qLen    uint8
	padCnt  uint8
	padSeen bool
	badB64  bool
	utf8    streamingAuditableUTF83305
	quanta  int
}

func (b *streamingBase643305) feedChar(c byte) {
	if b.badB64 {
		return
	}
	v := base64ValTable3305[c]
	if v == -1 {
		b.badB64 = true
		return
	}
	if v == -2 {
		if b.qLen < 2 {
			b.badB64 = true
			return
		}
		b.padSeen = true
		b.padCnt++
		b.qBuf[b.qLen] = -2
		b.qLen++
		if b.qLen == 4 {
			b.flushQuantum()
		}
		return
	}
	if b.padSeen {
		b.badB64 = true
		return
	}
	b.qBuf[b.qLen] = v
	b.qLen++
	if b.qLen == 4 {
		b.flushQuantum()
	}
}

func (b *streamingBase643305) flushQuantum() {
	v0, v1, v2, v3 := b.qBuf[0], b.qBuf[1], b.qBuf[2], b.qBuf[3]
	b.qLen = 0
	b.quanta++
	b.utf8.feedByte(byte((v0 << 2) | (v1 >> 4)))
	if v2 >= 0 {
		b.utf8.feedByte(byte(((v1 & 0x0F) << 4) | (v2 >> 2)))
		if v3 >= 0 {
			b.utf8.feedByte(byte(((v2 & 0x03) << 6) | v3))
		}
	}
}

func (b *streamingBase643305) feedToken(tok string) int {
	added := 0
	for i := 0; i < len(tok); i++ {
		c := tok[i]
		if c == '%' {
			if dec, ok := decodePercentOctet(tok, i); ok {
				b.feedChar(dec)
				added++
				i += 2
				continue
			}
			b.badB64 = true
			return added
		}
		b.feedChar(c)
		added++
	}
	return added
}

func isUnwrappedDataURITokenStop3305(c, closeDelim, prev byte) bool {
	if isASCIIWhitespace(c) {
		return true
	}
	if closeDelim != 0 && c == closeDelim {
		return true
	}
	return prev == '=' && (c == ']' || c == ')' || c == '>' || c == '}' || c == '"' || c == '\'')
}

// scanBase64DataURIPayloadEnd3305 delegates to the 3338 single-pass scanner.
func scanBase64DataURIPayloadEnd3305(s string, payloadStart, limit int, closeDelim, prev byte) (int, bool) {
	return scanBase64DataURIPayloadEnd3338(s, payloadStart, limit, closeDelim, prev)
}

// hasStrictDisallowedDataURIHeaderParams3305 inspects EVERY semicolon-delimited
// header segment of a data: URI in ANY order (before or after ;base64, and even
// when parseRFC2397DataURI returns false due to ^ wrappers or #frag suffixes).
// Strict mode allows only a single optional ;base64 flag and validated
// charset=<allowed> parameters.
func hasStrictDisallowedDataURIHeaderParams3305(header string) bool {
	cleaned, sawComment, unclosed := stripRFC2045Comments3464(header)
	if unclosed {
		return true
	}
	parts := strings.Split(cleaned, ";")
	base := strings.TrimSpace(parts[0])
	if base != "" && !equalFoldASCII(base, "base64") && !isMediaTypeShape(base) {
		return false
	}
	if sawComment {
		return true
	}
	base64Count := 0
	for i, part := range parts {
		tok := strings.TrimSpace(part)
		if i == 0 {
			if equalFoldASCII(tok, "base64") {
				base64Count++
			}
			continue
		}
		if tok == "" {
			return true
		}
		if equalFoldASCII(tok, "base64") {
			base64Count++
			if base64Count > 1 {
				return true
			}
			continue
		}
		k, v, hasEq := strings.Cut(tok, "=")
		if !hasEq || v == "" {
			return true
		}
		kDecoded, okKey := decodeRFC2397MIMEToken(strings.TrimSpace(k))
		if !okKey || !equalFoldASCII(kDecoded, "charset") {
			return true
		}
		if _, okCharset := isValidAllowedCharsetValue(unquoteMIMEParamValue(v)); !okCharset {
			return true
		}
	}
	return false
}

// mayContainDataSchemeAfterNormalize3305 is a fast O(N) guard for
// stringHasStrictOpaqueDataURI: normalization can only synthesize "data:" when
// s already contains ASCII ':', fullwidth ':' (U+FF1A), or a JSON \u escape.
func mayContainDataSchemeAfterNormalize3305(s string) bool {
	return strings.IndexByte(s, ':') >= 0 ||
		strings.Contains(s, "\xef\xbc\x9a") ||
		strings.Contains(s, `\u`)
}

// hasIPv4DotTriple reports whether s contains at least three ASCII digit-dot-
// digit triples (required by every IPv4 literal), avoiding regexp NFA scans on
// large dot-bearing payloads that have no dotted numeric quad.
func hasIPv4DotTriple(s string) bool {
	dots := 0
	for i := 1; i+1 < len(s); {
		rel := strings.IndexByte(s[i:len(s)-1], '.')
		if rel < 0 {
			return false
		}
		i += rel
		if s[i-1] >= '0' && s[i-1] <= '9' && s[i+1] >= '0' && s[i+1] <= '9' {
			dots++
			if dots >= 3 {
				return true
			}
		}
		i++
	}
	return false
}

// decodeBoundedBase64Fast3305 compacts ASCII whitespace in one pass (zero-copy
// when compact) and selects the exact RFC 4648 encoding instead of probing up
// to four failing encodings on every call.
func decodeBoundedBase64Fast3305(raw string) ([]byte, bool) {
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	hasWS := false
	hasStdSym := false
	hasURLSym := false
	hasPad := false
	nonWS := 0
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' {
			hasWS = true
			continue
		}
		v := base64ValTable3305[c]
		if v == -1 {
			return nil, false
		}
		nonWS++
		if nonWS > maxEncoded {
			return nil, false
		}
		switch c {
		case '+', '/':
			hasStdSym = true
		case '-', '_':
			hasURLSym = true
		case '=':
			hasPad = true
		}
	}
	if nonWS < 2 || nonWS%4 == 1 || (hasStdSym && hasURLSym) {
		return nil, false
	}
	compact := raw
	if hasWS {
		buf := make([]byte, 0, nonWS)
		for i := 0; i < len(raw); i++ {
			c := raw[i]
			if c == ' ' || c == '\t' || c == '\r' || c == '\n' {
				continue
			}
			buf = append(buf, c)
		}
		compact = string(buf)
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
	decoded, err := enc.DecodeString(compact)
	if err != nil || len(decoded) == 0 || len(decoded) > maxMultimodalBase64InspectBytes {
		return nil, false
	}
	return decoded, true
}
