package privacy

import (
	"bytes"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	fastStrictJSONMinBytes3338      = 4096
	simdASCIIProveMinBytes3338      = 256
	simdNormalizeCheckMinBytes3338  = 2048
	simdDigitCountMinBytes3338      = 2048
	simdASCIIAlphabetSampleCap3338  = 512
	fastJSONNumberLinearScanCap3338 = 128
)

var (
	allBytesTable3338 = func() [256]byte {
		var t [256]byte
		for i := range t {
			t[i] = byte(i)
		}
		return t
	}()
	allBytesString3338 = string(allBytesTable3338[:])
	jsonHexLower3338   = "0123456789abcdef"
)

// isAllCleanJSONStringASCII3338 proves via uninstrumented SIMD bytes.Count
// that every byte in b lies in [0x20..0x7E] \ {'"', '\\'}. Because each byte
// matches at most one distinct value, sum(count(c)) == len(b) is a 100% exact
// proof of zero escapes, zero control characters, and zero non-ASCII bytes.
func isAllCleanJSONStringASCII3338(b []byte) bool {
	n := len(b)
	if n < simdASCIIProveMinBytes3338 {
		return false
	}
	var seen [128]bool
	var alphabet [96]byte
	alphaLen := 0
	sampleSpan := func(start, end int) bool {
		for i := start; i < end; i++ {
			c := b[i]
			if c < 0x20 || c >= 0x7f || c == '"' || c == '\\' {
				return false
			}
			if !seen[c] {
				seen[c] = true
				alphabet[alphaLen] = c
				alphaLen++
			}
		}
		return true
	}
	if n <= simdASCIIAlphabetSampleCap3338 {
		if !sampleSpan(0, n) {
			return false
		}
	} else {
		if !sampleSpan(0, 256) || !sampleSpan(n/2-64, n/2+64) || !sampleSpan(n-128, n) {
			return false
		}
	}
	covered := 0
	for i := 0; i < alphaLen; i++ {
		c := alphabet[i]
		covered += bytes.Count(b, allBytesTable3338[c:c+1])
		if covered == n {
			return true
		}
	}
	if n < fastStrictJSONMinBytes3338 {
		return false
	}
	for c := byte(0x20); c < 0x7f; c++ {
		if seen[c] || c == '"' || c == '\\' {
			continue
		}
		covered += bytes.Count(b, allBytesTable3338[c:c+1])
		if covered == n {
			return true
		}
	}
	return false
}

// isAllCleanJSONStringASCIIString3338 is the string-typed counterpart of
// isAllCleanJSONStringASCII3338 using uninstrumented SIMD strings.Count.
func isAllCleanJSONStringASCIIString3338(s string) bool {
	n := len(s)
	if n < simdASCIIProveMinBytes3338 {
		return false
	}
	var seen [128]bool
	var alphabet [96]byte
	alphaLen := 0
	sampleSpan := func(start, end int) bool {
		for i := start; i < end; i++ {
			c := s[i]
			if c < 0x20 || c >= 0x7f || c == '"' || c == '\\' {
				return false
			}
			if !seen[c] {
				seen[c] = true
				alphabet[alphaLen] = c
				alphaLen++
			}
		}
		return true
	}
	if n <= simdASCIIAlphabetSampleCap3338 {
		if !sampleSpan(0, n) {
			return false
		}
	} else {
		if !sampleSpan(0, 256) || !sampleSpan(n/2-64, n/2+64) || !sampleSpan(n-128, n) {
			return false
		}
	}
	covered := 0
	for i := 0; i < alphaLen; i++ {
		c := alphabet[i]
		covered += strings.Count(s, allBytesString3338[c:c+1])
		if covered == n {
			return true
		}
	}
	if n < fastStrictJSONMinBytes3338 {
		return false
	}
	for c := byte(0x20); c < 0x7f; c++ {
		if seen[c] || c == '"' || c == '\\' {
			continue
		}
		covered += strings.Count(s, allBytesString3338[c:c+1])
		if covered == n {
			return true
		}
	}
	return false
}

// isAllCleanASCIIAndWS3338 proves via SIMD strings.Count that every byte in s
// is printable ASCII (0x20..0x7E) or standard ASCII whitespace (\t, \n, \r),
// proving zero non-whitespace C0/DEL controls and zero non-ASCII runes in
// sub-millisecond time even under Go -race.
func isAllCleanASCIIAndWS3338(s string) bool {
	n := len(s)
	if n < simdNormalizeCheckMinBytes3338 {
		return false
	}
	var seen [128]bool
	var alphabet [98]byte
	alphaLen := 0
	sampleSpan := func(start, end int) bool {
		for i := start; i < end; i++ {
			c := s[i]
			if c >= 0x7f || (c < 0x20 && c != '\t' && c != '\n' && c != '\r') {
				return false
			}
			if !seen[c] {
				seen[c] = true
				alphabet[alphaLen] = c
				alphaLen++
			}
		}
		return true
	}
	if !sampleSpan(0, 256) || !sampleSpan(n/2-64, n/2+64) || !sampleSpan(n-128, n) {
		return false
	}
	covered := 0
	for i := 0; i < alphaLen; i++ {
		c := alphabet[i]
		covered += strings.Count(s, allBytesString3338[c:c+1])
		if covered == n {
			return true
		}
	}
	for _, ws := range []byte{'\t', '\n', '\r'} {
		if seen[ws] {
			continue
		}
		covered += strings.Count(s, allBytesString3338[ws:ws+1])
		if covered == n {
			return true
		}
	}
	for c := byte(0x20); c < 0x7f; c++ {
		if seen[c] {
			continue
		}
		covered += strings.Count(s, allBytesString3338[c:c+1])
		if covered == n {
			return true
		}
	}
	return false
}

// isAllASCIIDigitsSIMD3338 verifies every byte in b is in '0'..'9', using
// SIMD bytes.Count on large numeric tokens (such as 1 MiB json.Number values).
func isAllASCIIDigitsSIMD3338(b []byte) bool {
	n := len(b)
	if n == 0 {
		return false
	}
	if n < simdASCIIProveMinBytes3338 {
		for i := 0; i < n; i++ {
			if b[i] < '0' || b[i] > '9' {
				return false
			}
		}
		return true
	}
	covered := bytes.Count(b, allBytesTable3338['0':'0'+1])
	if covered == n {
		return true
	}
	for d := byte('1'); d <= '9'; d++ {
		covered += bytes.Count(b, allBytesTable3338[d:d+1])
		if covered == n {
			return true
		}
	}
	return false
}

// isAllASCIIDigitsStringSIMD3338 verifies every byte in s is in '0'..'9'.
func isAllASCIIDigitsStringSIMD3338(s string) bool {
	n := len(s)
	if n == 0 {
		return false
	}
	if n < simdASCIIProveMinBytes3338 {
		for i := 0; i < n; i++ {
			if s[i] < '0' || s[i] > '9' {
				return false
			}
		}
		return true
	}
	covered := strings.Count(s, allBytesString3338['0':'0'+1])
	if covered == n {
		return true
	}
	for d := byte('1'); d <= '9'; d++ {
		covered += strings.Count(s, allBytesString3338[d:d+1])
		if covered == n {
			return true
		}
	}
	return false
}

// hasAtLeastASCIIDigitsSIMD3338 returns whether s contains at least minNeeded
// ASCII digits using SIMD strings.Count, avoiding million-byte per-byte loops
// under -race on digit-free payloads.
func hasAtLeastASCIIDigitsSIMD3338(s string, minNeeded int) bool {
	total := 0
	for d := byte('0'); d <= '9'; d++ {
		total += strings.Count(s, allBytesString3338[d:d+1])
		if total >= minNeeded {
			return true
		}
	}
	return false
}

// findNextDataSchemeASCII3338 locates the next case-insensitive "data:" scheme
// starting at or after from using SIMD strings.IndexByte on ':'.
func findNextDataSchemeASCII3338(s string, from int) int {
	n := len(s)
	if from < 0 {
		from = 0
	}
	pos := from + 4
	for pos < n {
		rel := strings.IndexByte(s[pos:], ':')
		if rel < 0 {
			return -1
		}
		colon := pos + rel
		start := colon - 4
		if start >= from &&
			(s[colon-1]|0x20) == 'a' &&
			(s[colon-2]|0x20) == 't' &&
			(s[colon-3]|0x20) == 'a' &&
			(s[colon-4]|0x20) == 'd' {
			return start
		}
		pos = colon + 1
	}
	return -1
}

// findFirstASCIIWhitespaceSIMD3338 returns the earliest index >= from holding
// ' ', '\t', '\n', or '\r' (or len(s) if none) using 4 SIMD IndexByte calls.
func findFirstASCIIWhitespaceSIMD3338(s string, from int) int {
	best := len(s)
	for _, ws := range []byte{' ', '\t', '\n', '\r'} {
		if rel := strings.IndexByte(s[from:best], ws); rel >= 0 {
			best = from + rel
			if best == from {
				return from
			}
		}
	}
	return best
}

type fastStrictJSONParser3338 struct {
	raw  []byte
	pos  int
	meta strictJSONMeta
}

// decodeStrictJSONObjectFast3338 parses a top-level RFC 8259 JSON object
// directly from raw []byte without json.Decoder refill reallocations or
// per-byte -race instrumentation on clean ASCII strings and large json.Numbers.
// It enforces identical security semantics to decodeStrictJSONObject: single
// top-level object, trailing-data rejection, maxStrictJSONDepth enforcement,
// exact json.Number preservation, and duplicate-key shadowed string recording.
func decodeStrictJSONObjectFast3338(raw []byte) (map[string]any, strictJSONMeta, error) {
	p := fastStrictJSONParser3338{raw: raw}
	p.skipWS()
	if p.pos >= len(p.raw) || p.raw[p.pos] != '{' {
		return nil, strictJSONMeta{}, errors.New("top-level JSON payload must be an object")
	}
	p.pos++
	doc, err := p.parseObjectBody(1)
	if err != nil {
		return nil, strictJSONMeta{}, err
	}
	p.skipWS()
	if p.pos != len(p.raw) {
		return nil, strictJSONMeta{}, errors.New("trailing data after top-level JSON object")
	}
	return doc, p.meta, nil
}

func (p *fastStrictJSONParser3338) skipWS() {
	for p.pos < len(p.raw) {
		switch p.raw[p.pos] {
		case ' ', '\t', '\n', '\r':
			p.pos++
		default:
			return
		}
	}
}

func (p *fastStrictJSONParser3338) parseObjectBody(depth int) (map[string]any, error) {
	if depth > maxStrictJSONDepth {
		return nil, errors.New("JSON nesting depth limit exceeded")
	}
	obj := make(map[string]any)
	var dupKeys map[string]struct{}
	p.skipWS()
	if p.pos < len(p.raw) && p.raw[p.pos] == '}' {
		p.pos++
		return obj, nil
	}
	for {
		p.skipWS()
		if p.pos >= len(p.raw) || p.raw[p.pos] != '"' {
			return nil, errors.New("expected JSON object key string")
		}
		key, err := p.parseString()
		if err != nil {
			return nil, err
		}
		p.skipWS()
		if p.pos >= len(p.raw) || p.raw[p.pos] != ':' {
			return nil, errors.New("expected ':' after JSON object key")
		}
		p.pos++
		val, err := p.parseValue(depth + 1)
		if err != nil {
			return nil, err
		}
		if prev, exists := obj[key]; exists {
			if dupKeys == nil {
				dupKeys = make(map[string]struct{})
			}
			_, alreadyDup := dupKeys[key]
			dupKeys[key] = struct{}{}
			p.meta.recordDuplicateEntry(key, !alreadyDup, prev, val)
		}
		obj[key] = val
		p.skipWS()
		if p.pos >= len(p.raw) {
			return nil, errors.New("unexpected end of JSON object")
		}
		switch p.raw[p.pos] {
		case ',':
			p.pos++
		case '}':
			p.pos++
			return obj, nil
		default:
			return nil, errors.New("expected ',' or '}' in JSON object")
		}
	}
}

func (p *fastStrictJSONParser3338) parseArrayBody(depth int) ([]any, error) {
	if depth > maxStrictJSONDepth {
		return nil, errors.New("JSON nesting depth limit exceeded")
	}
	items := make([]any, 0)
	p.skipWS()
	if p.pos < len(p.raw) && p.raw[p.pos] == ']' {
		p.pos++
		return items, nil
	}
	for {
		val, err := p.parseValue(depth + 1)
		if err != nil {
			return nil, err
		}
		items = append(items, val)
		p.skipWS()
		if p.pos >= len(p.raw) {
			return nil, errors.New("unexpected end of JSON array")
		}
		switch p.raw[p.pos] {
		case ',':
			p.pos++
		case ']':
			p.pos++
			return items, nil
		default:
			return nil, errors.New("expected ',' or ']' in JSON array")
		}
	}
}

func (p *fastStrictJSONParser3338) parseValue(depth int) (any, error) {
	p.skipWS()
	if p.pos >= len(p.raw) {
		return nil, errors.New("unexpected end of JSON input")
	}
	switch p.raw[p.pos] {
	case '{':
		p.pos++
		return p.parseObjectBody(depth)
	case '[':
		p.pos++
		return p.parseArrayBody(depth)
	case '"':
		return p.parseString()
	case 't':
		if bytes.HasPrefix(p.raw[p.pos:], []byte("true")) {
			p.pos += 4
			return true, nil
		}
		return nil, errors.New("invalid JSON literal")
	case 'f':
		if bytes.HasPrefix(p.raw[p.pos:], []byte("false")) {
			p.pos += 5
			return false, nil
		}
		return nil, errors.New("invalid JSON literal")
	case 'n':
		if bytes.HasPrefix(p.raw[p.pos:], []byte("null")) {
			p.pos += 4
			return nil, nil
		}
		return nil, errors.New("invalid JSON literal")
	case '-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9':
		return p.parseNumber()
	default:
		return nil, errors.New("unexpected JSON token")
	}
}

func (p *fastStrictJSONParser3338) parseString() (string, error) {
	p.pos++ // skip opening '"'
	start := p.pos
	qRel := bytes.IndexByte(p.raw[start:], '"')
	if qRel < 0 {
		return "", errors.New("unterminated JSON string")
	}
	rawSpan := p.raw[start : start+qRel]
	if bytes.IndexByte(rawSpan, '\\') < 0 {
		p.pos = start + qRel + 1
		if qRel == 0 {
			return "", nil
		}
		if qRel >= simdASCIIProveMinBytes3338 && isAllCleanJSONStringASCII3338(rawSpan) {
			return string(rawSpan), nil
		}
		return validateUnescapedJSONString3338(rawSpan)
	}
	return p.parseEscapedString(start)
}

func validateUnescapedJSONString3338(rawSpan []byte) (string, error) {
	if s, ok, err := validateUnescapedJSONStringFast3595(rawSpan); ok {
		return s, err
	}
	var b bytes.Buffer
	copied := 0
	for i := 0; i < len(rawSpan); {
		c := rawSpan[i]
		if c < 0x20 {
			return "", errors.New("invalid control character in JSON string")
		}
		if c < utf8.RuneSelf {
			i++
			continue
		}
		r, size := utf8.DecodeRune(rawSpan[i:])
		if r == utf8.RuneError && size == 1 {
			if b.Len() == 0 {
				b.Grow(len(rawSpan) + 3)
			}
			b.Write(rawSpan[copied:i])
			b.WriteRune(utf8.RuneError)
			i++
			copied = i
			continue
		}
		i += size
	}
	if copied == 0 {
		return string(rawSpan), nil
	}
	b.Write(rawSpan[copied:])
	return b.String(), nil
}

func (p *fastStrictJSONParser3338) parseEscapedString(start int) (string, error) {
	if val, endPos, handled, err := parseEscapedASCIIJSONString3432(p.raw, start); handled {
		if err != nil {
			return "", err
		}
		p.pos = endPos
		return val, nil
	}
	raw := p.raw
	n := len(raw)
	i := start
	initCap := 64
	if rem := n - start; rem > initCap {
		initCap = min(rem, 65536)
	}
	out := make([]byte, 0, initCap)
	chunkStart := i
	for i < n {
		c := raw[i]
		if c == '"' {
			out = append(out, raw[chunkStart:i]...)
			p.pos = i + 1
			return string(out), nil
		}
		if c < 0x20 {
			return "", errors.New("invalid control character in JSON string")
		}
		if c == '\\' {
			out = append(out, raw[chunkStart:i]...)
			i++
			if i >= n {
				return "", errors.New("unterminated JSON string escape")
			}
			switch raw[i] {
			case '"', '\\', '/':
				out = append(out, raw[i])
				i++
			case 'b':
				out = append(out, '\b')
				i++
			case 'f':
				out = append(out, '\f')
				i++
			case 'n':
				out = append(out, '\n')
				i++
			case 'r':
				out = append(out, '\r')
				i++
			case 't':
				out = append(out, '\t')
				i++
			case 'u':
				if i+5 > n {
					return "", errors.New("truncated \\u escape in JSON string")
				}
				r1, ok := parseHex4Bytes3338(raw[i+1 : i+5])
				if !ok {
					return "", errors.New("invalid \\u escape in JSON string")
				}
				i += 5
				if utf16.IsSurrogate(r1) {
					if r1 >= 0xD800 && r1 <= 0xDBFF && i+6 <= n && raw[i] == '\\' && raw[i+1] == 'u' {
						if r2, ok2 := parseHex4Bytes3338(raw[i+2 : i+6]); ok2 && r2 >= 0xDC00 && r2 <= 0xDFFF {
							out = utf8.AppendRune(out, utf16.DecodeRune(r1, r2))
							i += 6
							chunkStart = i
							continue
						}
					}
					out = utf8.AppendRune(out, utf8.RuneError)
				} else {
					out = utf8.AppendRune(out, r1)
				}
			default:
				return "", errors.New("invalid JSON string escape")
			}
			chunkStart = i
			continue
		}
		if c < utf8.RuneSelf {
			i++
			continue
		}
		r, size := utf8.DecodeRune(raw[i:])
		if r == utf8.RuneError && size == 1 {
			out = append(out, raw[chunkStart:i]...)
			out = utf8.AppendRune(out, utf8.RuneError)
			i++
			chunkStart = i
			continue
		}
		i += size
	}
	return "", errors.New("unterminated JSON string")
}

func parseHex4Bytes3338(b []byte) (rune, bool) {
	if len(b) != 4 {
		return 0, false
	}
	var v rune
	for i := 0; i < 4; i++ {
		c := b[i]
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

func (p *fastStrictJSONParser3338) parseNumber() (json.Number, error) {
	start := p.pos
	end := findJSONNumberEnd3338(p.raw, start)
	numBytes := p.raw[start:end]
	if !isValidRFC8259NumberBytes3338(numBytes) {
		return "", errors.New("invalid JSON number")
	}
	p.pos = end
	return json.Number(string(numBytes)), nil
}

func findJSONNumberEnd3338(raw []byte, start int) int {
	n := len(raw)
	limit := min(n, start+fastJSONNumberLinearScanCap3338)
	i := start
	for i < limit {
		switch raw[i] {
		case ' ', '\t', '\n', '\r', ',', '}', ']':
			return i
		}
		i++
	}
	if i == n {
		return n
	}
	best := n
	for _, delim := range []byte{',', '}', ']', ' ', '\t', '\n', '\r'} {
		if rel := bytes.IndexByte(raw[i:best], delim); rel >= 0 {
			best = i + rel
			if best == i {
				return i
			}
		}
	}
	return best
}

func isValidRFC8259NumberBytes3338(b []byte) bool {
	if len(b) == 0 {
		return false
	}
	if b[0] == '-' {
		b = b[1:]
		if len(b) == 0 {
			return false
		}
	}
	expIdx := bytes.IndexByte(b, 'e')
	if eUpper := bytes.IndexByte(b, 'E'); eUpper >= 0 && (expIdx < 0 || eUpper < expIdx) {
		expIdx = eUpper
	}
	mantissa := b
	if expIdx >= 0 {
		mantissa = b[:expIdx]
		exp := b[expIdx+1:]
		if len(exp) > 0 && (exp[0] == '+' || exp[0] == '-') {
			exp = exp[1:]
		}
		if !isAllASCIIDigitsSIMD3338(exp) {
			return false
		}
	}
	dotIdx := bytes.IndexByte(mantissa, '.')
	intPart := mantissa
	if dotIdx >= 0 {
		intPart = mantissa[:dotIdx]
		fracPart := mantissa[dotIdx+1:]
		if !isAllASCIIDigitsSIMD3338(fracPart) {
			return false
		}
	}
	if len(intPart) == 0 {
		return false
	}
	if intPart[0] == '0' {
		return len(intPart) == 1
	}
	return isAllASCIIDigitsSIMD3338(intPart)
}

func isValidRFC8259NumberString3338(s string) bool {
	if s == "" {
		return false
	}
	if s[0] == '-' {
		s = s[1:]
		if s == "" {
			return false
		}
	}
	expIdx := strings.IndexByte(s, 'e')
	if eUpper := strings.IndexByte(s, 'E'); eUpper >= 0 && (expIdx < 0 || eUpper < expIdx) {
		expIdx = eUpper
	}
	mantissa := s
	if expIdx >= 0 {
		mantissa = s[:expIdx]
		exp := s[expIdx+1:]
		if len(exp) > 0 && (exp[0] == '+' || exp[0] == '-') {
			exp = exp[1:]
		}
		if !isAllASCIIDigitsStringSIMD3338(exp) {
			return false
		}
	}
	dotIdx := strings.IndexByte(mantissa, '.')
	intPart := mantissa
	if dotIdx >= 0 {
		intPart = mantissa[:dotIdx]
		fracPart := mantissa[dotIdx+1:]
		if !isAllASCIIDigitsStringSIMD3338(fracPart) {
			return false
		}
	}
	if len(intPart) == 0 {
		return false
	}
	if intPart[0] == '0' {
		return len(intPart) == 1
	}
	return isAllASCIIDigitsStringSIMD3338(intPart)
}

// encodeCanonicalJSONFast3338 serializes canonical JSON values produced by
// decodeStrictJSONObject (map[string]any, []any, string, json.Number, bool,
// nil) identically to json.Encoder with SetEscapeHTML(false) and sorted keys,
// avoiding byte-by-byte -race instrumentation on large clean strings/numbers.
func encodeCanonicalJSONFast3338(v any) ([]byte, bool, error) {
	var buf bytes.Buffer
	if est := estimateCanonicalJSONSize3338(v, 0); est > 0 {
		buf.Grow(est)
	}
	ok, err := writeCanonicalJSONValueFast3338(&buf, v)
	if err != nil {
		return nil, true, err
	}
	if !ok {
		return nil, false, nil
	}
	return buf.Bytes(), true, nil
}

func estimateCanonicalJSONSize3338(v any, depth int) int {
	if depth > 16 || v == nil {
		return 4
	}
	switch typed := v.(type) {
	case string:
		if len(typed) >= simdNormalizeCheckMinBytes3338 && !isAllCleanJSONStringASCIIString3338(typed) {
			return len(typed) + len(typed)/2 + 16
		}
		return len(typed) + 2
	case json.Number:
		return len(typed) + 1
	case bool:
		return 5
	case []any:
		n := 2 + len(typed)
		for _, item := range typed {
			n += estimateCanonicalJSONSize3338(item, depth+1)
		}
		return n
	case map[string]any:
		n := 2 + len(typed)*2
		for k, val := range typed {
			n += len(k) + 3 + estimateCanonicalJSONSize3338(val, depth+1)
		}
		return n
	default:
		return 0
	}
}

func writeCanonicalJSONValueFast3338(buf *bytes.Buffer, v any) (bool, error) {
	switch typed := v.(type) {
	case nil:
		buf.WriteString("null")
		return true, nil
	case bool:
		if typed {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
		return true, nil
	case string:
		writeCanonicalJSONStringFast3338(buf, typed)
		return true, nil
	case json.Number:
		s := string(typed)
		if s == "" {
			buf.WriteByte('0')
			return true, nil
		}
		if !isValidRFC8259NumberString3338(s) {
			return false, nil
		}
		buf.WriteString(s)
		return true, nil
	case []any:
		if typed == nil {
			buf.WriteString("null")
			return true, nil
		}
		buf.WriteByte('[')
		for i, item := range typed {
			if i > 0 {
				buf.WriteByte(',')
			}
			ok, err := writeCanonicalJSONValueFast3338(buf, item)
			if err != nil || !ok {
				return ok, err
			}
		}
		buf.WriteByte(']')
		return true, nil
	case map[string]any:
		if typed == nil {
			buf.WriteString("null")
			return true, nil
		}
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeCanonicalJSONStringFast3338(buf, k)
			buf.WriteByte(':')
			ok, err := writeCanonicalJSONValueFast3338(buf, typed[k])
			if err != nil || !ok {
				return ok, err
			}
		}
		buf.WriteByte('}')
		return true, nil
	default:
		return false, nil
	}
}

func writeCanonicalJSONStringFast3338(buf *bytes.Buffer, s string) {
	buf.WriteByte('"')
	if len(s) >= simdASCIIProveMinBytes3338 && isAllCleanJSONStringASCIIString3338(s) {
		buf.WriteString(s)
		buf.WriteByte('"')
		return
	}
	if writeCanonicalJSONStringEscapedFast3432(buf, s) {
		buf.WriteByte('"')
		return
	}
	start := 0
	for i := 0; i < len(s); {
		c := s[i]
		if c < utf8.RuneSelf {
			if c >= 0x20 && c != '"' && c != '\\' {
				i++
				continue
			}
			if start < i {
				buf.WriteString(s[start:i])
			}
			switch c {
			case '"':
				buf.WriteString(`\"`)
			case '\\':
				buf.WriteString(`\\`)
			case '\b':
				buf.WriteString(`\b`)
			case '\f':
				buf.WriteString(`\f`)
			case '\n':
				buf.WriteString(`\n`)
			case '\r':
				buf.WriteString(`\r`)
			case '\t':
				buf.WriteString(`\t`)
			default:
				buf.WriteString(`\u00`)
				buf.WriteByte(jsonHexLower3338[c>>4])
				buf.WriteByte(jsonHexLower3338[c&0x0f])
			}
			i++
			start = i
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			if start < i {
				buf.WriteString(s[start:i])
			}
			buf.WriteString(`\ufffd`)
			i++
			start = i
			continue
		}
		if r == '\u2028' || r == '\u2029' {
			if start < i {
				buf.WriteString(s[start:i])
			}
			if r == '\u2028' {
				buf.WriteString(`\u2028`)
			} else {
				buf.WriteString(`\u2029`)
			}
			i += size
			start = i
			continue
		}
		i += size
	}
	if start < len(s) {
		buf.WriteString(s[start:])
	}
	buf.WriteByte('"')
}
