package privacy

import (
	"mime"
	"strings"
)

const (
	maxMultilinePrefixRounds3386 = 16
	multilinePrefixComment3386   = uint16(6)
)

func hasPercentAlnum3386(s string) bool {
	for i := 0; i+1 < len(s); {
		rel := strings.IndexByte(s[i:], '%')
		if rel < 0 {
			return false
		}
		pos := i + rel
		if pos+1 < len(s) && isAlphaNum(s[pos+1]) {
			return true
		}
		i = pos + 1
	}
	return false
}

func hasMalformedPercentAlnum3386(s string) bool {
	for i := 0; i+1 < len(s); {
		rel := strings.IndexByte(s[i:], '%')
		if rel < 0 {
			return false
		}
		pos := i + rel
		if _, ok := decodePercentOctet(s, pos); ok {
			i = pos + 3
			continue
		}
		if pos+1 < len(s) && isAlphaNum(s[pos+1]) {
			return true
		}
		i = pos + 1
	}
	return false
}

func findDoubleNewline3386(s string, start int) int {
	n := len(s)
	for i := start; i < n; i++ {
		if s[i] == '\n' {
			if i+1 < n && s[i+1] == '\n' {
				return i
			}
			if i+2 < n && s[i+1] == '\r' && s[i+2] == '\n' {
				return i
			}
		} else if s[i] == '\r' {
			if i+1 < n && s[i+1] == '\r' {
				return i
			}
			if i+3 < n && s[i+1] == '\n' && s[i+2] == '\r' && s[i+3] == '\n' {
				return i
			}
		}
	}
	return n
}

// inspectSpacedPlainDataURICandidates3386 inspects non-base64 data: URIs that
// contain internal spaces even when preceded by text or followed by another
// data: URI (e.g. "Note: data:text/plain,hello %41..." or "data:...,a %41... data:...,ok").
func inspectSpacedPlainDataURICandidates3386(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	n := len(raw)
	checked := 0
	for i := 0; i+5 < n && checked < maxDataURICandidatesPerString3338; {
		next := findNextDataSchemeASCII3338(raw, i)
		if next < 0 || next+5 >= n {
			break
		}
		i = next
		if i > 0 && isAlphaNum(raw[i-1]) {
			i++
			continue
		}
		commaIdx, hasComma := findDataURIHeaderComma3432(raw, i+5)
		if !hasComma {
			wsPos := findFirstASCIIWhitespaceSIMD3338(raw, i+5)
			if wsPos >= n {
				break
			}
			i = wsPos + 1
			continue
		}
		payloadWS := findFirstASCIIWhitespaceSIMD3338(raw, commaIdx+1)
		if payloadWS >= n {
			break
		}
		hdr := raw[i+5 : commaIdx]
		if headerHasBase64Token(hdr) {
			i = payloadWS + 1
			continue
		}
		spanEnd := findDoubleNewline3386(raw, payloadWS)
		searchPos := payloadWS
		for searchPos < spanEnd {
			nextURI := findNextDataSchemeASCII3338(raw, searchPos)
			if nextURI < 0 || nextURI >= spanEnd {
				break
			}
			if nextURI == 0 || !isAlphaNum(raw[nextURI-1]) {
				spanEnd = nextURI
				break
			}
			searchPos = nextURI + 1
		}
		if i > 0 {
			openDelim := raw[i-1]
			closeDelim := matchingClosingWrapper(openDelim)
			if closeDelim == 0 {
				switch openDelim {
				case '[':
					closeDelim = ']'
				case '{':
					closeDelim = '}'
				}
			}
			if closeDelim != 0 {
				nestedDepth := 0
				for k := i + 5; k < spanEnd; k++ {
					if openDelim == '(' || openDelim == '[' || openDelim == '{' {
						if raw[k] == openDelim {
							nestedDepth++
							continue
						}
						if raw[k] == closeDelim {
							if nestedDepth > 0 {
								nestedDepth--
								continue
							}
							spanEnd = k
							break
						}
					} else if raw[k] == closeDelim {
						if closeDelim == '\'' && !canCloseSingleQuotedCandidate(raw, k, k > commaIdx) {
							continue
						}
						spanEnd = k
						break
					}
				}
			}
		}
		if spanEnd <= payloadWS {
			i = max(spanEnd, payloadWS)
			continue
		}
		tail := raw[payloadWS:spanEnd]
		if !hasPercentAlnum3386(tail) {
			i = spanEnd
			continue
		}
		span := strings.TrimRight(raw[i:spanEnd], " \t\r\n")
		if len(span) <= payloadWS-i {
			i = spanEnd
			continue
		}
		checked++
		fullCand := inspectionDataURICandidate{raw: span}
		if trusted != nil && exceedsDoublePercentAmplification3338(fullCand.raw) {
			trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
			if trusted(strictFastAbortEligibleQueryKind, "") {
				trusted(strictDoSAbortedRecordKind, "encoding_depth_exceeded")
			}
			return
		}
		inspectSingleDataURISlotDepth(fullCand, depth, trusted, slots)
		if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
			return
		}
		i = spanEnd
	}
}

// decodeLargeBase64DataURI3386 accelerates >8 KiB base64 data: URI decoding
// using SIMD pathUnescapeFast3338 and returns handled=true when the header
// contains a base64 token, avoiding slow byte-by-byte stdlib url.PathUnescape
// and multi-copy invalid-percent variant expansion under -race.
func decodeLargeBase64DataURI3386(raw string) (decoded []byte, ok bool, handled bool) {
	if !isDataURI(raw) {
		return nil, false, false
	}
	trimmed := strings.TrimSpace(raw)
	header, payload, found := strings.Cut(trimmed[5:], ",")
	if !found || !headerHasBase64Token(header) {
		return nil, false, false
	}
	parts := strings.Split(header, ";")
	mediaType := strings.TrimSpace(parts[0])
	encoded := equalFoldASCII(mediaType, "base64")
	if encoded {
		mediaType = ""
	}
	params := []string{mediaType}
	for _, part := range parts[1:] {
		token := strings.TrimSpace(part)
		if equalFoldASCII(token, "base64") {
			if encoded {
				return nil, false, true
			}
			encoded = true
			continue
		}
		if token == "" || strings.IndexByte(token, '=') < 0 {
			return nil, false, true
		}
		params = append(params, token)
	}
	if !encoded {
		return nil, false, false
	}
	if mediaType != "" {
		if _, _, err := mime.ParseMediaType(strings.Join(params, ";")); err != nil {
			return nil, false, true
		}
	}
	unescaped, validPct := pathUnescapeFast3338(payload)
	if !validPct {
		return nil, false, true
	}
	dec, decOK := decodeBoundedBase64(unescaped)
	return dec, decOK, true
}

// fastAbortLargeMalformedDataURI3386 short-circuits >8 KiB malformed data:
// URIs (invalid %ZZ escapes or invalid/non-auditable Base64) in Strict mode
// when fast-abort is eligible, keeping non-Strict, DecisionResolver, and
// LocalClassifier paths intact.
func fastAbortLargeMalformedDataURI3386(raw string, trusted opaqueTokenChecker) bool {
	if len(raw) <= largeDecodedPercentFixpointThresh3338 || trusted == nil {
		return false
	}
	if !trusted(strictFastAbortEligibleQueryKind, "") {
		return false
	}
	trusted(strictDataURIRecordKind, "data_uri")
	trusted(strictDoSAbortedRecordKind, "data_uri")
	return true
}

// stripMultilineLineWrapper3386 unwraps per-line trailing comma/semicolon and
// matching quote/bracket/markdown wrappers (e.g. "QUtJ",\n"QTAw",\n or
// QUtJ,\nQTAw,\n) when the unwrapped token is compact Base64.
func stripMultilineLineWrapper3386(trimmed string) string {
	s := trimmed
	if len(s) >= 2 && (s[len(s)-1] == ',' || s[len(s)-1] == ';') {
		cand := strings.TrimRight(s[:len(s)-1], " \t")
		if cand != "" {
			s = cand
		}
	}
	if len(s) >= 4 && strings.HasPrefix(s, `\"`) && strings.HasSuffix(s, `\"`) {
		if inner := s[2 : len(s)-2]; inner != "" && isCompactBase64Token(inner) {
			return inner
		}
	}
	if len(s) >= 4 && ((strings.HasPrefix(s, "**") && strings.HasSuffix(s, "**")) ||
		(strings.HasPrefix(s, "~~") && strings.HasSuffix(s, "~~"))) {
		if inner := s[2 : len(s)-2]; inner != "" && isCompactBase64Token(inner) {
			return inner
		}
	}
	if len(s) >= 7 && ((strings.HasPrefix(s, "\u201c") && strings.HasSuffix(s, "\u201d")) ||
		(strings.HasPrefix(s, "\u2018") && strings.HasSuffix(s, "\u2019"))) {
		if inner := s[3 : len(s)-3]; inner != "" && isCompactBase64Token(inner) {
			return inner
		}
	}
	if len(s) >= 3 {
		open, closeB := s[0], s[len(s)-1]
		paired := (open == '"' && closeB == '"') ||
			(open == '\'' && closeB == '\'') ||
			(open == '`' && closeB == '`') ||
			(open == '(' && closeB == ')') ||
			(open == '[' && closeB == ']') ||
			(open == '{' && closeB == '}') ||
			(open == '<' && closeB == '>') ||
			(open == '*' && closeB == '*') ||
			(open == '~' && closeB == '~')
		if paired {
			if inner := s[1 : len(s)-1]; inner != "" && isCompactBase64Token(inner) {
				if !(open == '<' && isAllLowerHTMLCloseTag3386(inner)) {
					return inner
				}
			}
		}
	}
	return s
}

func isAllLowerHTMLCloseTag3386(tok string) bool {
	if len(tok) < 2 || tok[0] != '/' {
		return false
	}
	for i := 1; i < len(tok); i++ {
		c := tok[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
			return false
		}
	}
	return tok[1] >= 'a' && tok[1] <= 'z'
}
