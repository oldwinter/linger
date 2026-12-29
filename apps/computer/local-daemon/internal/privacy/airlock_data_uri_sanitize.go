package privacy

import (
	"net/url"
	"strings"
)

type byteSpan struct {
	start int
	end   int
}

type mintedReplacement struct {
	origStart   int
	origEnd     int
	maskedStart int
	maskedEnd   int
}

type dataURICandidate struct {
	start int
	end   int
}

type parsedDataURI struct {
	base         string
	payload      string
	cleaned      string
	hasBase64    bool
	droppedParam bool
}

func pseudonymizeFilteredSlots(
	vault *Vault,
	sessionID string,
	slots []textSlot,
	filteredPerSlot [][]Finding,
) (int, []func()) {
	totalMasked := 0
	var postStrictSanitizers []func()
	for i, filtered := range filteredPerSlot {
		if len(filtered) == 0 {
			continue
		}
		orig := slots[i].get()
		masked, count, replacements := pseudonymizeWithMintedSpans(vault, sessionID, orig, filtered)
		if count > 0 {
			slots[i].set(masked)
			totalMasked += count
			if cleaned, changed := sanitizePseudonymizedDataURIs(orig, masked, replacements); changed {
				slot := slots[i]
				finalVal := cleaned
				postStrictSanitizers = append(postStrictSanitizers, func() {
					slot.set(finalVal)
				})
			}
		}
	}
	return totalMasked, postStrictSanitizers
}

func pseudonymizeWithMintedSpans(
	v *Vault,
	sessionID, text string,
	findings []Finding,
) (string, int, []mintedReplacement) {
	if text == "" || len(findings) == 0 {
		return text, 0, nil
	}
	normalized := normalizeSpans(findings, len(text))
	if len(normalized) == 0 {
		return text, 0, nil
	}
	var out strings.Builder
	out.Grow(len(text))
	replacements := make([]mintedReplacement, 0, len(normalized))
	prev := 0
	replaced := 0
	for _, f := range normalized {
		if f.Start < prev || f.End > len(text) || f.Start >= f.End {
			continue
		}
		placeholder := v.GetOrCreatePlaceholder(sessionID, f.Category, text[f.Start:f.End])
		out.WriteString(text[prev:f.Start])
		start := out.Len()
		out.WriteString(placeholder)
		replacements = append(replacements, mintedReplacement{
			origStart:   f.Start,
			origEnd:     f.End,
			maskedStart: start,
			maskedEnd:   out.Len(),
		})
		prev = f.End
		replaced++
	}
	out.WriteString(text[prev:])
	return out.String(), replaced, replacements
}

// recordStrictOpaqueDataURIs checks original pre-pseudonymization writable slot
// strings for valid RFC 2397 data: URIs carrying covert parameters or
// non-auditable media types and records the finding on the per-request checker
// so PolicyModeStrict fails closed even when the payload also contained PII.
func recordStrictOpaqueDataURIs(slots []textSlot, trusted opaqueTokenChecker) {
	if trusted == nil {
		return
	}
	for _, slot := range slots {
		if slot.set == nil {
			continue
		}
		if stringHasStrictOpaqueDataURI(slot.get()) {
			trusted(strictDataURIRecordKind, "data_uri")
			return
		}
	}
}

func findStrictOpaqueDataURI(doc map[string]any, trusted opaqueTokenChecker) (string, bool) {
	if trusted != nil && trusted(strictDataURIQueryKind, "") {
		return "data_uri", true
	}
	if valueHasStrictOpaqueDataURI(doc, 0) {
		return "data_uri", true
	}
	return "", false
}

func valueHasStrictOpaqueDataURI(v any, depth int) bool {
	if depth > maxStrictJSONDepth || v == nil {
		return false
	}
	switch typed := v.(type) {
	case string:
		if stringHasStrictOpaqueDataURI(typed) {
			return true
		}
		if depth < maxNestedJSONStringDepth && looksLikeJSONContainerString(typed) && containsDataSchemeASCII(typed) {
			stream := decodeStrictJSONStream(typed)
			for _, seg := range stream.segments {
				if valueHasStrictOpaqueDataURI(seg.value, depth+1) {
					return true
				}
			}
		}
	case map[string]any:
		for _, val := range typed {
			if valueHasStrictOpaqueDataURI(val, depth+1) {
				return true
			}
		}
	case []any:
		for _, item := range typed {
			if valueHasStrictOpaqueDataURI(item, depth+1) {
				return true
			}
		}
	}
	return false
}

func stringHasStrictOpaqueDataURI(s string) bool {
	if !containsDataSchemeASCII(s) {
		return false
	}
	for _, cand := range findDataURICandidates(s) {
		parsed, ok := parseRFC2397DataURI(s[cand.start:cand.end], nil)
		if ok && isStrictOpaqueParsedDataURI(parsed) {
			return true
		}
	}
	return false
}

func isStrictOpaqueParsedDataURI(parsed parsedDataURI) bool {
	if parsed.droppedParam {
		return true
	}
	if parsed.base != "" && !isAuditableTextMediaType(parsed.base) {
		return true
	}
	if parsed.hasBase64 {
		unescaped, err := url.PathUnescape(parsed.payload)
		if err != nil {
			return true
		}
		decoded, ok := decodeBoundedBase64(unescaped)
		if !ok || !isValidAuditableTextBytes(decoded) {
			return true
		}
	}
	return false
}

// sanitizeNonStrictDataURIs strips non-standard data: URI parameters (keeping
// only the base media type, validated charset= parameter, and ;base64 flag)
// before canonical serialization so covert parameters such as x-exfil never
// leave the host even in non-Strict modes.
func sanitizeNonStrictDataURIs(doc map[string]any, postStrictSanitizers []func()) {
	for _, apply := range postStrictSanitizers {
		apply()
	}
	sanitizeDataURIsValue(doc, 0)
}

func sanitizeDataURIsValue(v any, depth int) bool {
	if depth > maxStrictJSONDepth || v == nil {
		return false
	}
	changedAny := false
	switch typed := v.(type) {
	case map[string]any:
		for k, val := range typed {
			if s, ok := val.(string); ok {
				if cleaned, changed := sanitizeStringOrJSONDataURIs(s, depth); changed {
					typed[k] = cleaned
					changedAny = true
				}
			} else if sanitizeDataURIsValue(val, depth+1) {
				changedAny = true
			}
		}
	case []any:
		for i, item := range typed {
			if s, ok := item.(string); ok {
				if cleaned, changed := sanitizeStringOrJSONDataURIs(s, depth); changed {
					typed[i] = cleaned
					changedAny = true
				}
			} else if sanitizeDataURIsValue(item, depth+1) {
				changedAny = true
			}
		}
	}
	return changedAny
}

func sanitizeStringOrJSONDataURIs(raw string, depth int) (string, bool) {
	if !containsDataSchemeASCII(raw) {
		return raw, false
	}
	if depth < maxNestedJSONStringDepth && looksLikeJSONContainerString(raw) {
		stream := decodeStrictJSONStream(raw)
		if len(stream.segments) == 1 && !stream.hasTrailing && stream.tail == "" {
			if sanitizeDataURIsValue(stream.segments[0].value, depth+1) {
				if encoded, err := encodeCanonicalJSON(stream.segments[0].value); err == nil {
					return string(encoded), true
				}
			}
			return raw, false
		}
	}
	return sanitizeDataURIsInString(raw)
}

func looksLikeJSONContainerString(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) < 2 {
		return false
	}
	return (trimmed[0] == '{' && trimmed[len(trimmed)-1] == '}') ||
		(trimmed[0] == '[' && trimmed[len(trimmed)-1] == ']')
}

// sanitizePseudonymizedDataURIs normalizes valid RFC 2397 data: URIs (both
// standalone and cleanly delimited embedded URIs) inside a pseudonymized string
// by validating each candidate against orig with zero placeholder exemptions
// and rebasing only the freshly minted placeholder intervals into masked.
func sanitizePseudonymizedDataURIs(orig, masked string, replacements []mintedReplacement) (string, bool) {
	if len(replacements) == 0 || !containsDataSchemeASCII(orig) {
		return masked, false
	}
	candidates := findDataURICandidates(orig)
	if len(candidates) == 0 {
		return masked, false
	}
	var out strings.Builder
	prevMasked := 0
	changed := false
	for _, cand := range candidates {
		parsedOrig, ok := parseRFC2397DataURI(orig[cand.start:cand.end], nil)
		if !ok || !parsedOrig.droppedParam {
			continue
		}
		mStart, mEnd, localMinted, mapped := mapCandidateToMasked(cand, replacements, len(masked))
		if !mapped || mStart < prevMasked {
			continue
		}
		parsedMasked, ok := parseRFC2397DataURI(masked[mStart:mEnd], localMinted)
		if !ok || !parsedMasked.droppedParam {
			continue
		}
		if !changed {
			out.Grow(len(masked))
			changed = true
		}
		out.WriteString(masked[prevMasked:mStart])
		out.WriteString(parsedMasked.cleaned)
		prevMasked = mEnd
	}
	if !changed {
		return masked, false
	}
	out.WriteString(masked[prevMasked:])
	return out.String(), true
}

func mapCandidateToMasked(
	cand dataURICandidate,
	replacements []mintedReplacement,
	maskedLen int,
) (int, int, []byteSpan, bool) {
	deltaBefore := 0
	deltaInside := 0
	var localMinted []byteSpan
	for _, r := range replacements {
		if r.origEnd <= cand.start {
			deltaBefore += (r.maskedEnd - r.maskedStart) - (r.origEnd - r.origStart)
			continue
		}
		if r.origStart >= cand.end {
			break
		}
		// Never slice across a minted placeholder straddling the candidate edge.
		if r.origStart < cand.start || r.origEnd > cand.end {
			return 0, 0, nil, false
		}
		deltaInside += (r.maskedEnd - r.maskedStart) - (r.origEnd - r.origStart)
		localMinted = append(localMinted, byteSpan{
			start: r.maskedStart,
			end:   r.maskedEnd,
		})
	}
	mStart := cand.start + deltaBefore
	mEnd := cand.end + deltaBefore + deltaInside
	if mStart < 0 || mEnd < mStart || mEnd > maskedLen {
		return 0, 0, nil, false
	}
	for i := range localMinted {
		localMinted[i].start -= mStart
		localMinted[i].end -= mStart
	}
	return mStart, mEnd, localMinted, true
}

func sanitizeDataURIsInString(raw string) (string, bool) {
	if !containsDataSchemeASCII(raw) {
		return raw, false
	}
	candidates := findDataURICandidates(raw)
	if len(candidates) == 0 {
		return raw, false
	}
	var out strings.Builder
	prev := 0
	changed := false
	for _, cand := range candidates {
		parsed, ok := parseRFC2397DataURI(raw[cand.start:cand.end], nil)
		if !ok || !parsed.droppedParam {
			continue
		}
		if !changed {
			out.Grow(len(raw))
			changed = true
		}
		out.WriteString(raw[prev:cand.start])
		out.WriteString(parsed.cleaned)
		prev = cand.end
	}
	if !changed {
		return raw, false
	}
	out.WriteString(raw[prev:])
	return out.String(), true
}

func containsDataSchemeASCII(s string) bool {
	for i := 0; i+5 < len(s); i++ {
		if (s[i] == 'd' || s[i] == 'D') && equalFoldASCII(s[i:i+5], "data:") {
			return true
		}
	}
	return false
}

func matchingClosingWrapper(open byte) byte {
	switch open {
	case '<':
		return '>'
	case '"':
		return '"'
	case '\'':
		return '\''
	case '(':
		return ')'
	default:
		return 0
	}
}

func isASCIIWhitespace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r'
}

func isValidPostWrapperByte(c byte) bool {
	if isASCIIWhitespace(c) {
		return true
	}
	switch c {
	case '<', '>', '"', '\'', ')', ']', '}', ',', '.', ';', ':', '!', '?':
		return true
	default:
		return false
	}
}

// findDataURICandidates extracts standalone or cleanly delimited embedded data:
// URI candidates. Wrapped candidates (<...>, "...", '...', (...)) only end at
// the matching closing delimiter when the corresponding opening delimiter
// immediately preceded data:, so unmatched trailing delimiters in free text
// (such as data:text/plain;note=one,hello>) stay attached and fail validation.
func findDataURICandidates(s string) []dataURICandidate {
	var out []dataURICandidate
	n := len(s)
	for i := 0; i+5 < n; {
		if (s[i] != 'd' && s[i] != 'D') || !equalFoldASCII(s[i:i+5], "data:") {
			i++
			continue
		}
		var closeDelim byte
		if i > 0 {
			prev := s[i-1]
			if !isASCIIWhitespace(prev) {
				closeDelim = matchingClosingWrapper(prev)
				if closeDelim == 0 {
					i++
					continue
				}
			}
		}
		j := i + 5
		if closeDelim != 0 {
			parenDepth := 0
			for j < n && !isASCIIWhitespace(s[j]) {
				if closeDelim == ')' {
					if s[j] == '(' {
						parenDepth++
						j++
						continue
					}
					if s[j] == ')' && parenDepth > 0 {
						parenDepth--
						j++
						continue
					}
				}
				if s[j] == closeDelim {
					break
				}
				j++
			}
			if j >= n || s[j] != closeDelim {
				i = j
				continue
			}
			if j+1 < n && !isValidPostWrapperByte(s[j+1]) {
				i = j + 1
				continue
			}
			out = append(out, dataURICandidate{start: i, end: j})
			i = j + 1
			continue
		}
		for j < n && !isASCIIWhitespace(s[j]) {
			j++
		}
		out = append(out, dataURICandidate{start: i, end: j})
		i = j
	}
	return out
}

// parseRFC2397DataURI validates raw strictly against RFC 2397 Section 3,
// RFC 2045 Section 5.1, and RFC 2396 uric (*urlchar), skipping only freshly
// minted Vault spans in parameter values and <data> payload.
func parseRFC2397DataURI(raw string, minted []byteSpan) (parsedDataURI, bool) {
	if len(raw) < 6 || !equalFoldASCII(raw[:5], "data:") {
		return parsedDataURI{}, false
	}
	commaRel := strings.IndexByte(raw[5:], ',')
	if commaRel < 0 {
		return parsedDataURI{}, false
	}
	commaIdx := 5 + commaRel
	header := raw[5:commaIdx]
	payload := raw[commaIdx+1:]
	if !isValidRFC2396UricWithMinted(payload, commaIdx+1, minted) {
		return parsedDataURI{}, false
	}

	parts := strings.Split(header, ";")
	base := parts[0]
	if base != "" && !isValidRFC2397BaseMediaType(base) {
		return parsedDataURI{}, false
	}
	if spansOverlapRange(minted, 0, 5+len(base)) {
		return parsedDataURI{}, false
	}

	paramParts := parts[1:]
	hasBase64 := false
	if len(paramParts) > 0 && equalFoldASCII(paramParts[len(paramParts)-1], "base64") {
		base64Start := commaIdx - len(paramParts[len(paramParts)-1])
		if spansOverlapRange(minted, base64Start-1, commaIdx+1) {
			return parsedDataURI{}, false
		}
		hasBase64 = true
		paramParts = paramParts[:len(paramParts)-1]
	} else if spansOverlapRange(minted, commaIdx, commaIdx+1) {
		return parsedDataURI{}, false
	}

	kept := make([]string, 0, len(parts))
	kept = append(kept, base)
	dropped := false
	offset := 5 + len(base)
	for _, tok := range paramParts {
		if spansOverlapRange(minted, offset, offset+1) {
			return parsedDataURI{}, false
		}
		tokStart := offset + 1
		eqRel := strings.IndexByte(tok, '=')
		if eqRel <= 0 {
			return parsedDataURI{}, false
		}
		k, v := tok[:eqRel], tok[eqRel+1:]
		valStart := tokStart + eqRel + 1
		if spansOverlapRange(minted, tokStart, valStart) ||
			!isValidRFC2397MIMEToken(k) || v == "" ||
			!isValidRFC2397ParamValueWithMinted(v, valStart, minted) {
			return parsedDataURI{}, false
		}
		if equalFoldASCII(k, "charset") && !spansOverlapRange(minted, valStart, valStart+len(v)) && isAllowedTextCharset(v) {
			kept = append(kept, "charset="+v)
		} else {
			dropped = true
		}
		offset = tokStart + len(tok)
	}
	cleaned := raw
	if dropped {
		if hasBase64 {
			kept = append(kept, "base64")
		}
		cleaned = "data:" + strings.Join(kept, ";") + "," + payload
	}
	return parsedDataURI{
		base:         base,
		payload:      payload,
		cleaned:      cleaned,
		hasBase64:    hasBase64,
		droppedParam: dropped,
	}, true
}

func equalFoldASCII(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := 0; i < len(a); i++ {
		ca, cb := a[i], b[i]
		if ca >= 0x80 || cb >= 0x80 {
			return false
		}
		if ca >= 'A' && ca <= 'Z' {
			ca += 'a' - 'A'
		}
		if cb >= 'A' && cb <= 'Z' {
			cb += 'a' - 'A'
		}
		if ca != cb {
			return false
		}
	}
	return true
}

func isValidRFC2397BaseMediaType(base string) bool {
	major, minor, ok := strings.Cut(base, "/")
	return ok && !strings.ContainsRune(minor, '/') && isValidRFC2397MIMEToken(major) && isValidRFC2397MIMEToken(minor)
}

// isRFC2045TokenByte reports whether c is a valid RFC 2045 Section 5.1 token
// octet (0x21..0x7E excluding tspecials).
func isRFC2045TokenByte(c byte) bool {
	if c <= 0x20 || c >= 0x7f {
		return false
	}
	switch c {
	case '(', ')', '<', '>', '@', ',', ';', ':', '\\', '"', '/', '[', ']', '?', '=':
		return false
	default:
		return true
	}
}

// isRFC2045UricTokenByte matches the strict raw intersection of RFC 2045
// Section 5.1 token and unescaped RFC 2396 uric: [A-Za-z0-9!$&'*+\-.~_].
func isRFC2045UricTokenByte(c byte) bool {
	if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
		return true
	}
	switch c {
	case '!', '$', '&', '\'', '*', '+', '-', '.', '_', '~':
		return true
	default:
		return false
	}
}

// isValidRFC2397MIMEToken validates RFC 2397 Section 3 MIME tokens (type,
// subtype, and parameter attribute): raw bytes must lie in RFC 2045 token and
// RFC 2396 uric, and %HH escapes must decode to a valid RFC 2045 token byte.
func isValidRFC2397MIMEToken(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '%' {
			decoded, ok := decodePercentOctet(s, i)
			if !ok || !isRFC2045TokenByte(decoded) {
				return false
			}
			i += 2
			continue
		}
		if !isRFC2045UricTokenByte(c) {
			return false
		}
	}
	return true
}

// isValidRFC2397ParamValueWithMinted validates RFC 2397 Section 3 parameter
// values: RFC 2045 Section 5.1 token intersected with RFC 2396 uric plus
// complete %HH percent-escapes, skipping only freshly minted Vault spans.
func isValidRFC2397ParamValueWithMinted(s string, baseOffset int, minted []byteSpan) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if next, ok := matchMintedSpan(minted, baseOffset, i, len(s)); ok {
			i = next - 1
			continue
		}
		c := s[i]
		if c == '%' {
			if _, ok := decodePercentOctet(s, i); !ok {
				return false
			}
			i += 2
			continue
		}
		if !isRFC2045UricTokenByte(c) {
			return false
		}
	}
	return true
}

// isValidRFC2396UricWithMinted validates RFC 2396 uric (unreserved | reserved |
// escaped) used by RFC 2397 Section 3 *urlchar, skipping only freshly minted
// Vault spans and rejecting every un-minted non-uric byte.
func isValidRFC2396UricWithMinted(s string, baseOffset int, minted []byteSpan) bool {
	for i := 0; i < len(s); i++ {
		if next, ok := matchMintedSpan(minted, baseOffset, i, len(s)); ok {
			i = next - 1
			continue
		}
		c := s[i]
		if c == '%' {
			if _, ok := decodePercentOctet(s, i); !ok {
				return false
			}
			i += 2
			continue
		}
		if isRFC2045UricTokenByte(c) {
			continue
		}
		switch c {
		case '(', ')', ';', '/', '?', ':', '@', '=', ',':
			continue
		default:
			return false
		}
	}
	return true
}

func spansOverlapRange(spans []byteSpan, start, end int) bool {
	for _, sp := range spans {
		if sp.end <= start {
			continue
		}
		return sp.start < end
	}
	return false
}

func matchMintedSpan(spans []byteSpan, baseOffset, relPos, limit int) (int, bool) {
	absPos := baseOffset + relPos
	absLimit := baseOffset + limit
	for _, sp := range spans {
		if sp.start < absPos {
			continue
		}
		if sp.start > absPos || sp.end <= sp.start || sp.end > absLimit {
			return 0, false
		}
		return sp.end - baseOffset, true
	}
	return 0, false
}

func verbatimPlainDataURIPayload(raw string) (string, bool) {
	if !isDataURI(raw) {
		return "", false
	}
	header, payload, found := strings.Cut(strings.TrimSpace(raw)[5:], ",")
	if !found || strings.ContainsRune(payload, '%') {
		return "", false
	}
	for _, part := range strings.Split(header, ";") {
		if equalFoldASCII(strings.TrimSpace(part), "base64") {
			return "", false
		}
	}
	return payload, true
}

func decodePercentOctet(s string, idx int) (byte, bool) {
	if idx+2 >= len(s) {
		return 0, false
	}
	hi, ok1 := fromASCIIHexDigit(s[idx+1])
	lo, ok2 := fromASCIIHexDigit(s[idx+2])
	if !ok1 || !ok2 {
		return 0, false
	}
	return (hi << 4) | lo, true
}

func fromASCIIHexDigit(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	default:
		return 0, false
	}
}
