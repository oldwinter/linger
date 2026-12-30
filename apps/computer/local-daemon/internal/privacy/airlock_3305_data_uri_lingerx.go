package privacy

import (
	"encoding/base64"
	"strings"
)

const (
	// maxUnwrappedHorizSpaceB64Tokens3305 caps horizontal-space-separated
	// tokens inside a single unwrapped data:...;base64, URI. Legitimate MIME
	// line-wrapped text uses newlines (0 horizontal-space tokens); adversarial
	// 160,000+ space-chunked payloads fail closed as oversized_base64 in O(N)
	// well under 20ms.
	maxUnwrappedHorizSpaceB64Tokens3305 = 65536
	maxSpeculativeInvalidB64Tokens3305  = 8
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

// scanBase64DataURIPayloadEnd3305 locates the end of a data:...;base64,
// payload in a single O(N) linear pass with zero per-token allocations or
// http.DetectContentType calls. It closes both the 64-token lowercase prose
// lookahead cutoff (P0-4) and the 5.87s multi-pass CPU amplification (P1-10)
// while preserving clean termination before ordinary trailing English prose
// ("is a greeting.", "JSON is the output format.").
func scanBase64DataURIPayloadEnd3305(s string, payloadStart, limit int, closeDelim, prev byte) (int, bool) {
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	if closeDelim != 0 {
		j := payloadStart
		accB64Len := 0
		sawPad := false
		for j < limit {
			if s[j] == closeDelim {
				break
			}
			if !isASCIIWhitespace(s[j]) {
				if isEmbeddedBase64Byte(s[j]) {
					accB64Len++
					if accB64Len > maxEncoded {
						return j, true
					}
					if s[j] == '=' {
						sawPad = true
					}
				}
				j++
				continue
			}
			if sawPad {
				break
			}
			wsEnd := j
			newlines := 0
			for wsEnd < limit && isASCIIWhitespace(s[wsEnd]) {
				if s[wsEnd] == '\n' || (s[wsEnd] == '\r' && (wsEnd+1 >= limit || s[wsEnd+1] != '\n')) {
					newlines++
				}
				wsEnd++
			}
			if newlines >= 2 || wsEnd >= limit || s[wsEnd] == closeDelim {
				break
			}
			j = wsEnd
		}
		return j, false
	}

	// Unwrapped single-pass linear streaming state machine.
	j := payloadStart
	for j < limit && !isUnwrappedDataURITokenStop3305(s[j], 0, prev) {
		j++
	}
	rawFirst := s[payloadStart:j]
	firstTok := trimRightDataURIWrapperRunes3290(rawFirst, true)
	if firstTok == "" {
		return j, false
	}
	var accepted streamingBase643305
	accB64Len := accepted.feedToken(firstTok)
	if accB64Len > maxEncoded {
		return payloadStart + len(firstTok), true
	}
	lastAcceptedEnd := payloadStart + len(firstTok)
	if len(firstTok) < len(rawFirst) || accepted.padSeen {
		return lastAcceptedEnd, false
	}

	lineStart := payloadStart
	lineContiguous := true
	prefixNonText := accepted.utf8.invalid
	committedProseRun := false
	horizSpaceTokens := 0

	specActive := false
	specState := accepted
	specTokens := 0
	specInvalidTokens := 0
	specHasNonProse := false
	specSingleCharCount := 0
	specQuantaBase := accepted.quanta
	specB64Added := 0

	commitSpec := func(endPos int, hasLineBreak bool, tokStart int) {
		lastAcceptedEnd = endPos
		accepted = specState
		accB64Len += specB64Added
		if accepted.utf8.invalid {
			prefixNonText = true
		}
		specActive = false
		specTokens = 0
		specInvalidTokens = 0
		specHasNonProse = false
		specSingleCharCount = 0
		specQuantaBase = accepted.quanta
		specB64Added = 0
		if hasLineBreak {
			lineStart = tokStart
			lineContiguous = true
		} else {
			lineContiguous = false
		}
	}

	for j < limit {
		wsEnd := j
		newlines := 0
		hasLineBreak := false
		for wsEnd < limit && isASCIIWhitespace(s[wsEnd]) {
			if s[wsEnd] == '\n' {
				newlines++
				hasLineBreak = true
			} else if s[wsEnd] == '\r' {
				if wsEnd+1 >= limit || s[wsEnd+1] != '\n' {
					newlines++
				}
				hasLineBreak = true
			}
			wsEnd++
		}
		if newlines >= 2 || wsEnd >= limit {
			break
		}
		if prev == '=' && isUnwrappedDataURITokenStop3305(s[wsEnd], 0, prev) {
			break
		}
		tokEnd := wsEnd
		for tokEnd < limit && !isUnwrappedDataURITokenStop3305(s[tokEnd], 0, prev) {
			tokEnd++
		}
		rawNextTok := s[wsEnd:tokEnd]
		nextTok := trimRightDataURIWrapperRunes3290(rawNextTok, true)
		trimmedRight := len(nextTok) < len(rawNextTok)
		if nextTok == "" || !isBase64OrPercentToken(nextTok) {
			break
		}

		if !hasLineBreak {
			horizSpaceTokens++
			if horizSpaceTokens > maxUnwrappedHorizSpaceB64Tokens3305 {
				return wsEnd, true
			}
		}

		if !specActive {
			specState = accepted
			specQuantaBase = accepted.quanta
			specB64Added = 0
			specTokens = 0
			specInvalidTokens = 0
			specHasNonProse = false
			specSingleCharCount = 0
			specActive = true
		}

		added := specState.feedToken(nextTok)
		specB64Added += added
		if accB64Len+specB64Added > maxEncoded {
			return wsEnd, true
		}
		specTokens++
		nextEndPos := wsEnd + len(nextTok)

		isProse := isOrdinaryProseWord(nextTok)
		isAllUpper := isAllUpperASCIIWord(nextTok)
		if !isProse && !isAllUpper {
			specHasNonProse = true
		}
		if len(nextTok) == 1 {
			specSingleCharCount++
			if specSingleCharCount >= 4 {
				specHasNonProse = true
			}
		}

		// Completed padded Base64 terminator: always commit and finish.
		if specState.padSeen && !specState.badB64 && specState.qLen == 0 {
			commitSpec(nextEndPos, hasLineBreak, wsEnd)
			break
		}

		// If the accepted prefix had an incomplete quantum (len%4 != 0) or was
		// already confirmed binary, keep accepting until prose or padding.
		if accepted.qLen != 0 && !specState.badB64 {
			commitSpec(nextEndPos, hasLineBreak, wsEnd)
			if trimmedRight || accepted.padSeen {
				break
			}
			j = tokEnd
			continue
		}
		if prefixNonText {
			if !isProse || strings.ContainsRune(nextTok, '=') || hasLineBreak {
				commitSpec(nextEndPos, hasLineBreak, wsEnd)
				if trimmedRight || accepted.padSeen {
					break
				}
				j = tokEnd
				continue
			}
			specInvalidTokens++
			if trimmedRight || specInvalidTokens >= maxSpeculativeInvalidB64Tokens3305 {
				break
			}
			j = tokEnd
			continue
		}

		// Prefix is clean complete auditable text. If speculative tokens also
		// decode to clean auditable UTF-8 text, commit linearly in O(1).
		if !specState.badB64 && !specState.utf8.invalid {
			quantaDelta := specState.quanta - specQuantaBase
			if specState.qLen == 0 && specState.utf8.utf8Rem == 0 {
				if specHasNonProse || quantaDelta >= 2 || (committedProseRun && quantaDelta >= 1) {
					if !specHasNonProse {
						committedProseRun = true
					}
					commitSpec(nextEndPos, hasLineBreak, wsEnd)
				}
			}
			if trimmedRight {
				break
			}
			j = tokEnd
			continue
		}

		// Speculative token introduced non-text binary after a valid text
		// prefix. Check structural MIME wrapped continuation once at the
		// transition boundary (e.g. "SGVsbG8gd29ybGQh\n/wAA/wAA" or 64-char
		// binary MIME lines), otherwise allow a small bounded window only to
		// catch a nearby '=' terminator.
		if specTokens == 1 && hasLineBreak && !specState.badB64 {
			nextUnesc := unescapePercentIfNeeded(nextTok)
			if nextUnesc != "" {
				nextDec, nextDecOK := decodeBoundedBase64(nextUnesc)
				if isStructuralMIMEWrappedContinuation(
					s, lineStart, lastAcceptedEnd, wsEnd, limit, prev,
					lineContiguous, nextTok, nextUnesc, nextDec, nextDecOK,
				) {
					prefixNonText = true
					commitSpec(nextEndPos, hasLineBreak, wsEnd)
					if trimmedRight || accepted.padSeen {
						break
					}
					j = tokEnd
					continue
				}
			}
		}

		// Detect vertical/spaced 1-char binary continuation (e.g. "g Y K D ...").
		if specSingleCharCount >= 4 && specState.qLen == 0 && !specState.badB64 && specTokens <= maxSpeculativeInvalidB64Tokens3305 {
			prefixNonText = true
			commitSpec(nextEndPos, hasLineBreak, wsEnd)
			if trimmedRight || accepted.padSeen {
				break
			}
			j = tokEnd
			continue
		}

		specInvalidTokens++
		if trimmedRight || specInvalidTokens >= maxSpeculativeInvalidB64Tokens3305 {
			break
		}
		j = tokEnd
	}

	return lastAcceptedEnd, false
}

// hasStrictDisallowedDataURIHeaderParams3305 inspects EVERY semicolon-delimited
// header segment of a data: URI in ANY order (before or after ;base64, and even
// when parseRFC2397DataURI returns false due to ^ wrappers or #frag suffixes).
// Strict mode allows only a single optional ;base64 flag and validated
// charset=<allowed> parameters.
func hasStrictDisallowedDataURIHeaderParams3305(header string) bool {
	parts := strings.Split(header, ";")
	base := strings.TrimSpace(parts[0])
	if base != "" && !equalFoldASCII(base, "base64") && !isMediaTypeShape(base) {
		return false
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

// appendDecodedPercentSlotsDepth3305 runs depth-bounded iterative percent
// decoding and invalid-percent break variants on decoded data:text/plain,
// text so double-encoded payloads (%2531%2532%2533-45-6789, %25Z123-45-6789)
// are always decoded and inspected in Strict mode.
func appendDecodedPercentSlotsDepth3305(decodedText string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if strings.IndexByte(decodedText, '%') < 0 {
		return
	}
	if depth >= maxBase64DecodeDepth {
		if _, pctChanged, _ := lenientPercentDecode(decodedText, false); pctChanged && trusted != nil {
			trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
		}
		return
	}
	seen := map[string]struct{}{decodedText: {}}
	emitVariant := func(s string) {
		if s == "" {
			return
		}
		if _, dup := seen[s]; dup {
			return
		}
		seen[s] = struct{}{}
		appendReadOnlyTextSlot(s, false, slots)
		appendStringEncodedInspectionSlotsDepth(s, depth+1, trusted, slots)
		appendNestedJSONReadOnlySlots(s, depth+1, trusted, slots)
	}

	emitInvalidPercentBreakVariants3290(decodedText, false, emitVariant)
	cur := decodedText
	for range maxPercentDecodeLayers {
		if strings.IndexByte(cur, '%') < 0 {
			return
		}
		emitInvalidPercentBreakVariants3290(cur, false, emitVariant)
		next, pctChanged, _ := lenientPercentDecode(cur, false)
		if !pctChanged || next == cur {
			return
		}
		emitVariant(next)
		cur = next
	}
	if strings.IndexByte(cur, '%') >= 0 {
		emitInvalidPercentBreakVariants3290(cur, false, emitVariant)
		if _, pctChanged, _ := lenientPercentDecode(cur, false); pctChanged && trusted != nil {
			trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
		}
	}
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
	for i := 1; i+1 < len(s); i++ {
		if s[i] == '.' && s[i-1] >= '0' && s[i-1] <= '9' && s[i+1] >= '0' && s[i+1] <= '9' {
			dots++
			if dots >= 3 {
				return true
			}
		}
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
