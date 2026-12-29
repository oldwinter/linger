package privacy

import "strings"

type byteSpan struct {
	start int
	end   int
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
		masked, count, minted := pseudonymizeWithMintedSpans(vault, sessionID, orig, filtered)
		if count > 0 {
			slots[i].set(masked)
			totalMasked += count
			if cleaned, changed := sanitizePseudonymizedDataURI(orig, masked, minted); changed {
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

func pseudonymizeWithMintedSpans(v *Vault, sessionID, text string, findings []Finding) (string, int, []byteSpan) {
	if text == "" || len(findings) == 0 {
		return text, 0, nil
	}
	normalized := normalizeSpans(findings, len(text))
	if len(normalized) == 0 {
		return text, 0, nil
	}
	var out strings.Builder
	out.Grow(len(text))
	minted := make([]byteSpan, 0, len(normalized))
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
		minted = append(minted, byteSpan{start: start, end: out.Len()})
		prev = f.End
		replaced++
	}
	out.WriteString(text[prev:])
	return out.String(), replaced, minted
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

func sanitizeDataURIsValue(v any, depth int) {
	if depth > maxStrictJSONDepth || v == nil {
		return
	}
	switch typed := v.(type) {
	case map[string]any:
		for k, val := range typed {
			if s, ok := val.(string); ok {
				if cleaned, changed := sanitizeDataURIParameters(s); changed {
					typed[k] = cleaned
				}
			} else {
				sanitizeDataURIsValue(val, depth+1)
			}
		}
	case []any:
		for i, item := range typed {
			if s, ok := item.(string); ok {
				if cleaned, changed := sanitizeDataURIParameters(s); changed {
					typed[i] = cleaned
				}
			} else {
				sanitizeDataURIsValue(item, depth+1)
			}
		}
	}
}

func sanitizePseudonymizedDataURI(orig, masked string, minted []byteSpan) (string, bool) {
	if len(minted) == 0 {
		return masked, false
	}
	// Require the original un-pseudonymized caller input to strictly conform to
	// RFC 2397 Section 3 with zero placeholder exemptions before allowing the
	// freshly minted placeholder intervals to pass wire parameter stripping.
	if _, validOrig := sanitizeDataURIParameters(orig); !validOrig {
		return masked, false
	}
	return sanitizeDataURIParametersWithMinted(masked, minted)
}

// sanitizeDataURIParameters strips non-standard parameters only when raw
// strictly conforms to RFC 2397 Section 3, RFC 2045 Section 5.1, and RFC 2396
// uric (*urlchar) with zero placeholder exemptions.
func sanitizeDataURIParameters(raw string) (string, bool) {
	return sanitizeDataURIParametersWithMinted(raw, nil)
}

func sanitizeDataURIParametersWithMinted(raw string, minted []byteSpan) (string, bool) {
	if len(raw) < 6 || !equalFoldASCII(raw[:5], "data:") {
		return raw, false
	}
	commaRel := strings.IndexByte(raw[5:], ',')
	if commaRel <= 0 {
		return raw, false
	}
	commaIdx := 5 + commaRel
	header := raw[5:commaIdx]
	payload := raw[commaIdx+1:]
	if !strings.ContainsRune(header, ';') || !isValidRFC2396UricWithMinted(payload, commaIdx+1, minted) {
		return raw, false
	}

	parts := strings.Split(header, ";")
	base := parts[0]
	if base != "" && !isValidRFC2397BaseMediaType(base) {
		return raw, false
	}
	if spansOverlapRange(minted, 0, 5+len(base)) {
		return raw, false
	}

	paramParts := parts[1:]
	hasBase64 := false
	if len(paramParts) > 0 && equalFoldASCII(paramParts[len(paramParts)-1], "base64") {
		base64Start := commaIdx - len(paramParts[len(paramParts)-1])
		if spansOverlapRange(minted, base64Start-1, commaIdx+1) {
			return raw, false
		}
		hasBase64 = true
		paramParts = paramParts[:len(paramParts)-1]
	} else if spansOverlapRange(minted, commaIdx, commaIdx+1) {
		return raw, false
	}

	kept := make([]string, 0, len(parts))
	kept = append(kept, base)
	dropped := false
	offset := 5 + len(base)
	for _, tok := range paramParts {
		if spansOverlapRange(minted, offset, offset+1) {
			return raw, false
		}
		tokStart := offset + 1
		eqRel := strings.IndexByte(tok, '=')
		if eqRel <= 0 {
			return raw, false
		}
		k, v := tok[:eqRel], tok[eqRel+1:]
		valStart := tokStart + eqRel + 1
		if spansOverlapRange(minted, tokStart, valStart) ||
			!isValidRFC2045ParamAttr(k) || v == "" ||
			!isValidRFC2397ParamValueWithMinted(v, valStart, minted) {
			return raw, false
		}
		if equalFoldASCII(k, "charset") && !spansOverlapRange(minted, valStart, valStart+len(v)) && isAllowedTextCharset(v) {
			kept = append(kept, "charset="+v)
		} else {
			dropped = true
		}
		offset = tokStart + len(tok)
	}
	if !dropped {
		return raw, false
	}
	if hasBase64 {
		kept = append(kept, "base64")
	}
	return "data:" + strings.Join(kept, ";") + "," + payload, true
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
	return ok && !strings.ContainsRune(minor, '/') && isValidRFC2045MediaToken(major) && isValidRFC2045MediaToken(minor)
}

func isValidRFC2045MediaToken(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !isRFC2045UricTokenByte(c) || c == '\'' || c == '*' || c == '~' {
			return false
		}
	}
	return true
}

func isValidRFC2045ParamAttr(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isRFC2045UricTokenByte(s[i]) {
			return false
		}
	}
	return true
}

// isRFC2045UricTokenByte matches the strict intersection of RFC 2045 Section 5.1
// token and unescaped RFC 2396 uric: [A-Za-z0-9!$&'*+\-.~_].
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
			if i+2 >= len(s) || !isASCIIHexDigit(s[i+1]) || !isASCIIHexDigit(s[i+2]) {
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
			if i+2 >= len(s) || !isASCIIHexDigit(s[i+1]) || !isASCIIHexDigit(s[i+2]) {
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

func isASCIIHexDigit(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}
