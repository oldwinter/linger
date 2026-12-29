package privacy

import (
	"context"
	"encoding/base64"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

type airlock3187ContextKey int

const (
	contextKeyInboundTrailerCheck airlock3187ContextKey = iota + 1

	maxPercentDecodeLayers        = 3
	maxCompactPrefixTailHits      = 16
	maxCompactPrefixTailBytes     = 512
	maxNormalizedNumberExponent   = 64
	maxNormalizedNumberDigitCount = 64
)

func withInboundTrailerCheck(ctx context.Context, check func() bool) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	if check == nil {
		return ctx
	}
	return context.WithValue(ctx, contextKeyInboundTrailerCheck, check)
}

func hasInboundTrailers(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	check, ok := ctx.Value(contextKeyInboundTrailerCheck).(func() bool)
	return ok && check != nil && check()
}

func hasRequestTrailers(r *http.Request) bool {
	return r != nil && (len(r.Header.Values("Trailer")) > 0 || len(r.Trailer) > 0)
}

func newStrictOpaqueTracker(flag *bool) opaqueTokenChecker {
	if flag == nil {
		return nil
	}
	return func(kind opaqueTokenKind, _ string) bool {
		switch kind {
		case strictDataURIRecordKind,
			strictOversizedBase64RecordKind,
			strictNestedDepthRecordKind,
			strictEncodingDepthRecordKind,
			strictBinaryBase64RecordKind:
			*flag = true
			return true
		default:
			return false
		}
	}
}

func isAllowedRequestJSONContentType(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	mediaType, params, err := mime.ParseMediaType(trimmed)
	if err != nil {
		return false
	}
	lower := strings.ToLower(mediaType)
	if lower != "application/json" && !strings.HasSuffix(lower, "+json") {
		return false
	}
	if strings.Count(trimmed, ";") != len(params) {
		return false
	}
	for k, v := range params {
		if !strings.EqualFold(k, "charset") {
			return false
		}
		if !strings.EqualFold(v, "utf-8") && !strings.EqualFold(v, "utf8") {
			return false
		}
	}
	return true
}

func hasDisallowedJSONContentTypeParams(raw string) bool {
	return !isAllowedRequestJSONContentType(raw)
}

func hasDisallowedHeaderContentTypeParams(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if !strings.Contains(trimmed, ";") {
		return false
	}
	_, params, err := mime.ParseMediaType(trimmed)
	if err != nil || strings.Count(trimmed, ";") != len(params) {
		return true
	}
	for k, v := range params {
		if !strings.EqualFold(k, "charset") {
			return true
		}
		if !strings.EqualFold(v, "utf-8") && !strings.EqualFold(v, "utf8") {
			return true
		}
	}
	return false
}

func isBenignETagValue(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	if trimmed == "*" {
		return true
	}
	parts := strings.Split(trimmed, ",")
	for _, part := range parts {
		item := strings.TrimSpace(part)
		if item == "" {
			return false
		}
		item = strings.TrimPrefix(item, "W/")
		if len(item) < 2 || item[0] != '"' || item[len(item)-1] != '"' {
			return false
		}
		inner := item[1 : len(item)-1]
		if inner == "" {
			continue
		}
		if len(inner) <= 23 && isSimpleETagInner(inner) {
			continue
		}
		if len(inner) <= 64 && isAllASCIIHex(inner) {
			continue
		}
		return false
	}
	return true
}

func isSimpleETagInner(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == ':') {
			return false
		}
	}
	return true
}

func isAllASCIIHex(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func appendBoundedPercentDecodedSlots(raw string, structuredOnly bool, strictTracker opaqueTokenChecker, slots *[]textSlot) {
	if strings.IndexByte(raw, '%') < 0 {
		return
	}
	seen := map[string]struct{}{raw: {}}
	emitDecoded := func(s string) {
		if s == "" {
			return
		}
		if _, dup := seen[s]; dup {
			return
		}
		seen[s] = struct{}{}
		appendReadOnlyTextSlot(s, structuredOnly, slots)
		appendCompactTokenSubScans(s, strictTracker, slots)
		appendStringEncodedInspectionSlots(s, strictTracker, slots)
	}
	if pathDec, err := url.PathUnescape(raw); err == nil && pathDec != raw {
		emitDecoded(pathDec)
	}
	cur := raw
	for range maxPercentDecodeLayers {
		if strings.IndexByte(cur, '%') < 0 {
			return
		}
		next, err := url.QueryUnescape(cur)
		if err != nil {
			next, err = url.PathUnescape(cur)
		}
		if err != nil || next == cur {
			return
		}
		emitDecoded(next)
		cur = next
	}
	if strictTracker != nil && strings.IndexByte(cur, '%') >= 0 {
		if next, err := url.QueryUnescape(cur); err == nil && next != cur {
			strictTracker(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
			return
		}
		if next, err := url.PathUnescape(cur); err == nil && next != cur {
			strictTracker(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
		}
	}
}

func appendProtocolHeaderValueSlotsWithTracker(trimmed string, strictTracker opaqueTokenChecker, slots *[]textSlot) {
	appendReadOnlyTextSlot(trimmed, true, slots)
	if strings.IndexByte(trimmed, '%') >= 0 {
		appendBoundedPercentDecodedSlots(trimmed, true, strictTracker, slots)
	}
	inspectFragment := func(frag string, alreadyEmitted bool) {
		if frag == "" {
			return
		}
		if !alreadyEmitted {
			appendReadOnlyTextSlot(frag, true, slots)
		}
		if strings.IndexByte(frag, '%') >= 0 && frag != trimmed {
			appendBoundedPercentDecodedSlots(frag, true, strictTracker, slots)
		}
		appendCompactTokenSubScans(frag, strictTracker, slots)
		appendStringEncodedInspectionSlots(frag, strictTracker, slots)
		if strings.ContainsAny(frag, "; \t") {
			for _, piece := range strings.FieldsFunc(frag, func(r rune) bool {
				return r == ';' || r == ' ' || r == '\t'
			}) {
				if piece == "" || piece == frag {
					continue
				}
				appendReadOnlyTextSlot(piece, true, slots)
				appendCompactTokenSubScans(piece, strictTracker, slots)
				appendStringEncodedInspectionSlots(piece, strictTracker, slots)
				if strings.IndexByte(piece, '%') >= 0 {
					appendBoundedPercentDecodedSlots(piece, true, strictTracker, slots)
				}
			}
		}
	}
	if !strings.Contains(trimmed, ",") {
		inspectFragment(trimmed, true)
		return
	}
	if containsDataSchemeASCII(trimmed) {
		appendStringEncodedInspectionSlots(trimmed, strictTracker, slots)
	}
	for _, part := range strings.Split(trimmed, ",") {
		item := strings.TrimSpace(part)
		if item == "" || item == trimmed {
			continue
		}
		inspectFragment(item, false)
	}
}

// normalizeJSONNumberForInspection converts exact integer JSON numbers in
// scientific notation (e.g. 4.532015112830366e+15), trailing-zero decimals
// (e.g. 13812345678.0), or negative form (e.g. -13812345678) into canonical
// unsigned decimal digits without float64 precision loss or large-exponent OOM.
func normalizeJSONNumberForInspection(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	if s[0] == '-' || s[0] == '+' {
		s = s[1:]
	}
	if s == "" {
		return "", false
	}
	mantissa := s
	exp := 0
	if eIdx := strings.IndexAny(s, "eE"); eIdx >= 0 {
		mantissa = s[:eIdx]
		parsedExp, err := strconv.Atoi(s[eIdx+1:])
		if err != nil || parsedExp < -maxNormalizedNumberExponent || parsedExp > maxNormalizedNumberExponent {
			return "", false
		}
		exp = parsedExp
	}
	intPart, fracPart, hasDot := strings.Cut(mantissa, ".")
	if intPart == "" || !allASCIIBase10(intPart) {
		return "", false
	}
	if hasDot && (fracPart == "" || !allASCIIBase10(fracPart)) {
		return "", false
	}
	digits := intPart + fracPart
	point := len(intPart) + exp
	if point <= 0 || point > maxNormalizedNumberDigitCount {
		return "", false
	}
	var intDigits string
	if point < len(digits) {
		for i := point; i < len(digits); i++ {
			if digits[i] != '0' {
				return "", false
			}
		}
		intDigits = digits[:point]
	} else {
		zeros := point - len(digits)
		if zeros > maxNormalizedNumberDigitCount {
			return "", false
		}
		intDigits = digits + strings.Repeat("0", zeros)
	}
	intDigits = strings.TrimLeft(intDigits, "0")
	if len(intDigits) < 8 || intDigits == raw {
		return "", false
	}
	return intDigits, true
}

func scanBase64DataURIPayloadEnd(s string, payloadStart, limit int, closeDelim, prev byte) int {
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	j := payloadStart
	lineStart := payloadStart
	lineContiguous := true
	accB64Len := 0
	sawPad := false
	prefixNonText := false
	for j < limit {
		if closeDelim != 0 && s[j] == closeDelim {
			break
		}
		if prev == '=' && (s[j] == ']' || s[j] == ')' || s[j] == '>' || s[j] == '}' || s[j] == '"' || s[j] == '\'') {
			break
		}
		if !isASCIIWhitespace(s[j]) {
			if isEmbeddedBase64Byte(s[j]) {
				accB64Len++
				if s[j] == '=' {
					sawPad = true
				}
			}
			j++
			continue
		}
		if sawPad || accB64Len >= maxEncoded {
			break
		}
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
		if closeDelim != 0 && s[wsEnd] == closeDelim {
			break
		}
		tokEnd := wsEnd
		for tokEnd < limit && !isASCIIWhitespace(s[tokEnd]) {
			if closeDelim != 0 && s[tokEnd] == closeDelim {
				break
			}
			if prev == '=' && (s[tokEnd] == ']' || s[tokEnd] == ')' || s[tokEnd] == '>' || s[tokEnd] == '}' || s[tokEnd] == '"' || s[tokEnd] == '\'') {
				break
			}
			tokEnd++
		}
		rawNextTok := s[wsEnd:tokEnd]
		nextTok := rawNextTok
		if closeDelim == 0 {
			nextTok = strings.TrimRight(nextTok, `'"<>)]}.!?;,:`)
		}
		if nextTok == "" || !isBase64OrPercentToken(nextTok) {
			break
		}
		if closeDelim == 0 && accB64Len > 0 && accB64Len%4 == 0 {
			if isOrdinaryProseWord(nextTok) {
				break
			}
			if shouldStopUnwrappedBase64Continuation(
				s, payloadStart, lineStart, j, wsEnd, tokEnd, limit, prev,
				lineContiguous, rawNextTok, nextTok, hasLineBreak, &prefixNonText,
			) {
				break
			}
		}
		if closeDelim == 0 && len(nextTok) < len(rawNextTok) {
			return wsEnd + len(nextTok)
		}
		if hasLineBreak {
			lineStart = wsEnd
			lineContiguous = true
		} else {
			lineContiguous = false
		}
		j = wsEnd
	}
	return j
}

type mimeLineTermination uint8

const (
	mimeTermInvalid mimeLineTermination = iota
	mimeTermFinal
	mimeTermLineBreak
)

func isMIMEClosingStructuralDelim(c byte) bool {
	switch c {
	case '"', '\'', ')', ']', '}', '>', ',', ';':
		return true
	default:
		return false
	}
}

func classifyMIMELineTermination(s string, nextEnd, limit int) (mimeLineTermination, int) {
	if nextEnd >= limit {
		return mimeTermFinal, limit
	}
	c := s[nextEnd]
	if isMIMEClosingStructuralDelim(c) {
		return mimeTermFinal, nextEnd
	}
	if c == '\r' || c == '\n' {
		return mimeTermLineBreak, nextEnd
	}
	if c == ' ' || c == '\t' {
		p := nextEnd + 1
		for p < limit && (s[p] == ' ' || s[p] == '\t') {
			p++
		}
		if p >= limit {
			return mimeTermFinal, limit
		}
		if s[p] == '\r' || s[p] == '\n' {
			return mimeTermLineBreak, p
		}
		return mimeTermInvalid, nextEnd
	}
	return mimeTermInvalid, nextEnd
}

func hasValidTrailingBase64Pad(tok string) bool {
	if len(tok) < 4 || len(tok)%4 != 0 || !strings.HasSuffix(tok, "=") {
		return false
	}
	trimmed := strings.TrimRight(tok, "=")
	padCount := len(tok) - len(trimmed)
	if padCount < 1 || padCount > 2 || trimmed == "" {
		return false
	}
	return isCompactBase64Token(tok)
}

func peekFollowingMIMELine(s string, lineBreakPos, limit int, prev byte, maxLineLen int) bool {
	p := lineBreakPos
	newlines := 0
	for p < limit && isASCIIWhitespace(s[p]) {
		if s[p] == '\n' || (s[p] == '\r' && (p+1 >= limit || s[p+1] != '\n')) {
			newlines++
		}
		p++
	}
	if newlines >= 2 || p >= limit {
		return false
	}
	tokEnd := p
	for tokEnd < limit && !isASCIIWhitespace(s[tokEnd]) {
		if prev == '=' && (s[tokEnd] == ']' || s[tokEnd] == ')' || s[tokEnd] == '>' || s[tokEnd] == '}' || s[tokEnd] == '"' || s[tokEnd] == '\'') {
			break
		}
		tokEnd++
	}
	rawTok := s[p:tokEnd]
	tok := strings.TrimRight(rawTok, `'"<>)]}.!?;,:`)
	if tok == "" || !isBase64OrPercentToken(tok) || isOrdinaryProseWord(tok) {
		return false
	}
	term, _ := classifyMIMELineTermination(s, p+len(tok), limit)
	if term == mimeTermInvalid {
		return false
	}
	unesc := unescapePercentIfNeeded(tok)
	if unesc == "" || !isCompactBase64Token(unesc) || len(unesc) > maxLineLen {
		return false
	}
	if strings.ContainsRune(unesc, '=') {
		return hasValidTrailingBase64Pad(unesc)
	}
	if len(unesc) <= 12 && isPureASCIIWord(unesc) {
		return false
	}
	return len(unesc)%4 == 0
}

func isStructuralMIMEWrappedContinuation(
	s string,
	lineStart, j, wsEnd, limit int,
	prev byte,
	lineContiguous bool,
	nextTok, nextUnesc string,
	nextDecOK bool,
) bool {
	if !lineContiguous || !nextDecOK || !isCompactBase64Token(nextUnesc) {
		return false
	}
	if !isBase64OrPercentToken(s[lineStart:j]) {
		return false
	}
	prevLineLen := len(unescapePercentIfNeeded(s[lineStart:j]))
	if prevLineLen == 0 || prevLineLen%4 != 0 {
		return false
	}

	nextEnd := wsEnd + len(nextTok)
	term, nextBreakPos := classifyMIMELineTermination(s, nextEnd, limit)
	if term == mimeTermInvalid {
		return false
	}

	if strings.ContainsRune(nextUnesc, '=') {
		return hasValidTrailingBase64Pad(nextUnesc)
	}
	if len(nextUnesc)%4 != 0 {
		return false
	}

	if prevLineLen >= 60 {
		if len(nextUnesc) <= 12 && isPureASCIIWord(nextUnesc) {
			return false
		}
		return len(nextUnesc) <= prevLineLen
	}

	return prevLineLen >= 32 &&
		len(nextUnesc) == prevLineLen &&
		term == mimeTermLineBreak &&
		peekFollowingMIMELine(s, nextBreakPos, limit, prev, prevLineLen)
}

func unescapePercentIfNeeded(raw string) string {
	if !strings.ContainsRune(raw, '%') {
		return raw
	}
	u, err := url.PathUnescape(raw)
	if err != nil {
		return ""
	}
	return u
}

func decodeDataURIBase64Chunk(raw string) ([]byte, bool) {
	unescaped := unescapePercentIfNeeded(raw)
	if unescaped == "" {
		return nil, false
	}
	return decodeBoundedBase64(unescaped)
}

func peekNextUnwrappedBase64Token(s string, pos, limit int, prev byte) (string, bool) {
	wsEnd := pos
	newlines := 0
	for wsEnd < limit && isASCIIWhitespace(s[wsEnd]) {
		if s[wsEnd] == '\n' {
			newlines++
		}
		wsEnd++
	}
	if wsEnd == pos || newlines >= 2 || wsEnd >= limit {
		return "", false
	}
	tokEnd := wsEnd
	for tokEnd < limit && !isASCIIWhitespace(s[tokEnd]) {
		if prev == '=' && (s[tokEnd] == ']' || s[tokEnd] == ')' || s[tokEnd] == '>' || s[tokEnd] == '}' || s[tokEnd] == '"' || s[tokEnd] == '\'') {
			break
		}
		tokEnd++
	}
	tok := strings.TrimRight(s[wsEnd:tokEnd], `'"<>)]}.!?;,:`)
	if tok == "" || !isBase64OrPercentToken(tok) || isOrdinaryProseWord(tok) {
		return "", false
	}
	return tok, true
}

func isValidUnwrappedBase64PairContinuation(
	s string,
	tokEnd, limit int,
	prev byte,
	nextUnesc string,
) bool {
	afterTok, ok := peekNextUnwrappedBase64Token(s, tokEnd, limit, prev)
	if !ok {
		return false
	}
	afterUnesc := unescapePercentIfNeeded(afterTok)
	if afterUnesc == "" || (len(nextUnesc)+len(afterUnesc))%4 != 0 {
		return false
	}
	pairDec, decOK := decodeBoundedBase64(nextUnesc + afterUnesc)
	return decOK && isValidAuditableTextBytes(pairDec)
}

func shouldStopUnwrappedBase64Continuation(
	s string,
	payloadStart, lineStart, j, wsEnd, tokEnd, limit int,
	prev byte,
	lineContiguous bool,
	rawNextTok, nextTok string,
	hasLineBreak bool,
	prefixNonText *bool,
) bool {
	if *prefixNonText || j-payloadStart > 4096 {
		return false
	}
	nextUnesc := unescapePercentIfNeeded(nextTok)
	if nextUnesc == "" {
		return false
	}
	allUpper := isAllUpperASCIIWord(nextUnesc)
	hasPad := strings.ContainsRune(nextUnesc, '=')
	nextDec, nextDecOK := decodeBoundedBase64(nextUnesc)
	nextAuditable := nextDecOK && isValidAuditableTextBytes(nextDec)

	if nextAuditable && (len(nextUnesc)%4 == 0 || hasPad || !allUpper) {
		return false
	}
	if len(nextTok) == len(rawNextTok) &&
		isValidUnwrappedBase64PairContinuation(s, tokEnd, limit, prev, nextUnesc) {
		return false
	}
	if hasLineBreak && isStructuralMIMEWrappedContinuation(
		s, lineStart, j, wsEnd, limit, prev, lineContiguous,
		nextTok, nextUnesc, nextDecOK,
	) {
		return false
	}

	prefixDec, prefixOK := decodeDataURIBase64Chunk(s[payloadStart:j])
	if !prefixOK || !isValidAuditableTextBytes(prefixDec) {
		if prefixOK && hasIrreversibleNonTextByte(prefixDec) {
			*prefixNonText = true
		}
		return false
	}
	return true
}

func isBase64OrPercentToken(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if isEmbeddedBase64Byte(s[i]) {
			continue
		}
		if s[i] == '%' {
			if _, ok := decodePercentOctet(s, i); ok {
				i += 2
				continue
			}
		}
		return false
	}
	return true
}

func hasStrictMalformedQueryDataURI(raw string) bool {
	if !containsDataSchemeASCII(raw) {
		return false
	}
	for _, cand := range findInspectionDataURICandidates(raw) {
		header, _, found := strings.Cut(cand.raw[5:], ",")
		if !found {
			continue
		}
		base64Tokens := 0
		for _, part := range strings.Split(header, ";") {
			if equalFoldASCII(strings.TrimSpace(part), "base64") {
				base64Tokens++
			}
		}
		if base64Tokens > 1 {
			return true
		}
		if base64Tokens == 1 {
			if _, _, ok := decodeDataURI(cand.raw); !ok {
				return true
			}
		}
	}
	return false
}

func hasKnownSecretTokenPrefix(tail string) bool {
	for _, prefix := range []string{
		"sk-", "pk-", "rk-",
		"sk_live_", "rk_live_",
		"AKIA", "ASIA", "LTAI", "AKID", "AIza",
		"ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_",
		"glpat-",
		"xoxb-", "xoxp-", "xoxo-", "xoxr-", "xoxa-", "xoxs-", "xoxe-", "xapp-",
		"eyJ",
	} {
		if strings.HasPrefix(tail, prefix) {
			return true
		}
	}
	return false
}

func appendCompactSecretPrefixTailScans(raw string, segStarts, segEnds []int, emitStructured func(string)) {
	hits := 0
	nSegs := len(segStarts)
	for i := 0; i < nSegs && hits < maxCompactPrefixTailHits; i++ {
		tail := raw[segStarts[i]:]
		if !hasKnownSecretTokenPrefix(tail) {
			continue
		}
		hits++
		maxEnd := min(len(raw), segStarts[i]+maxCompactPrefixTailBytes)
		emitStructured(raw[segStarts[i]:maxEnd])
		for trim := 1; trim <= 3 && nSegs-1-trim >= i; trim++ {
			endPos := segEnds[nSegs-1-trim]
			if endPos > maxEnd {
				continue
			}
			if endPos-segStarts[i] >= 16 {
				emitStructured(raw[segStarts[i]:endPos])
			}
		}
	}
}
