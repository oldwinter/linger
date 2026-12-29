package privacy

import (
	"bytes"
	"encoding/base64"
	"net/url"
	"strings"
	"unicode/utf8"
)

const (
	maxBase64DecodeDepth        = 4
	maxEmbeddedBase64Candidates = 64
)

type inspectionDataURICandidate struct {
	raw               string
	strictWrapperKind byte
}

// appendStringEncodedInspectionSlots inspects all data: URI headers/bodies
// (standalone, embedded, multi-URI, or separator-prefixed), standalone base64
// strings, and embedded base64 runs on any prompt text slot.
func appendStringEncodedInspectionSlots(raw string, trusted opaqueTokenChecker, slots *[]textSlot) {
	appendStringEncodedInspectionSlotsDepth(raw, 0, trusted, slots)
}

func appendStringEncodedInspectionSlotsDepth(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if raw == "" {
		return
	}
	if containsDataSchemeASCII(raw) {
		for _, cand := range findInspectionDataURICandidates(raw) {
			inspectSingleDataURISlotDepth(cand, depth, trusted, slots)
		}
	}
	if looksLikeStandaloneBase64(raw) {
		appendStandaloneBase64InspectionSlotsDepth(raw, depth, trusted, slots)
		return
	}
	appendEmbeddedBase64InspectionSlots(raw, depth, trusted, slots)
}

func inspectSingleDataURISlotDepth(cand inspectionDataURICandidate, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	raw := cand.raw
	collectDataURIParameterSlots(raw, trusted, slots)
	if payload, verbatim := verbatimPlainDataURIPayload(raw); verbatim {
		appendStandaloneBase64InspectionSlotsDepth(payload, depth+1, trusted, slots)
		appendEmbeddedBase64InspectionSlots(payload, depth+1, trusted, slots)
		return
	}
	if _, dec, ok := decodeDataURI(raw); ok {
		if depth >= maxBase64DecodeDepth {
			if isValidAuditableTextBytes(dec) && trusted != nil {
				trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
			}
			return
		}
		text := string(dec)
		appendReadOnlyTextSlot(text, false, slots)
		appendDecodedTextInspectionSlots(text, depth+1, trusted, slots)
		return
	}
	// Fallback inspection for malformed headers (e.g. duplicate ;base64 or
	// non-standard params) so secrets inside the payload still get decoded.
	if !isDataURI(raw) {
		return
	}
	header, payload, found := strings.Cut(strings.TrimSpace(raw)[5:], ",")
	if !found || payload == "" {
		return
	}
	if headerHasBase64Token(header) {
		if cand.strictWrapperKind == 0 {
			payload = strings.TrimRight(payload, ".!?;,:")
		}
		unescaped := decodePercentBestEffort(payload)
		appendStandaloneBase64InspectionSlotsDepth(unescaped, depth+1, trusted, slots)
		return
	}
	unescaped := decodePercentBestEffort(payload)
	if unescaped != payload {
		appendReadOnlyTextSlot(unescaped, false, slots)
		appendDecodedTextInspectionSlots(unescaped, depth+1, trusted, slots)
	}
	appendStandaloneBase64InspectionSlotsDepth(unescaped, depth+1, trusted, slots)
}

func headerHasBase64Token(header string) bool {
	for _, part := range strings.Split(header, ";") {
		if equalFoldASCII(strings.TrimSpace(part), "base64") {
			return true
		}
	}
	return false
}

func decodePercentBestEffort(s string) string {
	if strings.IndexByte(s, '%') < 0 {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '%' {
			if dec, ok := decodePercentOctet(s, i); ok {
				b.WriteByte(dec)
				i += 2
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func appendDecodedTextInspectionSlots(decodedText string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if decodedText == "" {
		return
	}
	if trusted != nil {
		if reason, opaque := findStrictOpaqueStringTree(decodedText, 0, 0); opaque {
			recordStrictOpaqueReason(trusted, reason)
		}
	}
	if unescaped, changed := unescapeJSONUnicodeEscapes(decodedText); changed {
		appendReadOnlyTextSlot(unescaped, false, slots)
		appendStringEncodedInspectionSlotsDepth(unescaped, depth, trusted, slots)
	}
	appendStringEncodedInspectionSlotsDepth(decodedText, depth, trusted, slots)
	appendNestedJSONReadOnlySlots(decodedText, 0, trusted, slots)
}

func recordStrictOpaqueReason(trusted opaqueTokenChecker, reason string) {
	if trusted == nil {
		return
	}
	switch reason {
	case "oversized_base64":
		trusted(strictOversizedBase64RecordKind, reason)
	case "nested_json_depth_exceeded":
		trusted(strictNestedDepthRecordKind, reason)
	case "encoding_depth_exceeded":
		trusted(strictEncodingDepthRecordKind, reason)
	default:
		trusted(strictDataURIRecordKind, reason)
	}
}

func appendStandaloneBase64InspectionSlots(raw string, trusted opaqueTokenChecker, slots *[]textSlot) {
	appendStandaloneBase64InspectionSlotsDepth(raw, 0, trusted, slots)
}

func appendStandaloneBase64InspectionSlotsDepth(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if !looksLikeStandaloneBase64(raw) {
		return
	}
	if exceedsStandaloneBase64InspectBudget(raw) {
		if trusted != nil {
			trusted(strictOversizedBase64RecordKind, "oversized_base64")
		}
		return
	}
	decoded, ok := decodeBoundedBase64(raw)
	if !ok {
		return
	}
	if depth >= maxBase64DecodeDepth {
		if trusted != nil {
			trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
		}
		return
	}
	if isValidAuditableTextBytes(decoded) {
		text := string(decoded)
		appendReadOnlyTextSlot(text, false, slots)
		appendDecodedTextInspectionSlots(text, depth+1, trusted, slots)
		return
	}
	if bytes.IndexByte(decoded, 0) < 0 && utf8.Valid(decoded) {
		appendReadOnlyTextSlot(string(decoded), true, slots)
	}
}

func isEmbeddedBase64Byte(c byte) bool {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
		c == '+' || c == '/' || c == '=' || c == '-' || c == '_'
}

// appendEmbeddedBase64InspectionSlots scans raw in a single O(N) pass for
// embedded base64 runs (including runs containing '/' or longer than 256 chars)
// bounded by maxMultimodalBase64InspectBytes total decoded bytes.
func appendEmbeddedBase64InspectionSlots(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	totalDecoded := 0
	candidates := 0
	for i := 0; i < len(raw); {
		if !isEmbeddedBase64Byte(raw[i]) {
			i++
			continue
		}
		start := i
		for i < len(raw) && isEmbeddedBase64Byte(raw[i]) {
			i++
		}
		tok := raw[start:i]
		if len(tok) < 12 || len(tok) == len(raw) {
			continue
		}
		if start >= 3 && raw[start-3:start] == "://" {
			continue
		}
		if len(tok) > maxEncoded {
			if trusted != nil {
				trusted(strictOversizedBase64RecordKind, "oversized_base64")
			}
			continue
		}
		candidates++
		if candidates > maxEmbeddedBase64Candidates {
			break
		}
		decoded, ok := decodeBoundedBase64(tok)
		if !ok {
			continue
		}
		totalDecoded += len(decoded)
		if totalDecoded > maxMultimodalBase64InspectBytes {
			break
		}
		if isValidAuditableTextBytes(decoded) {
			if depth >= maxBase64DecodeDepth {
				if trusted != nil {
					trusted(strictEncodingDepthRecordKind, "encoding_depth_exceeded")
				}
				continue
			}
			text := string(decoded)
			appendReadOnlyTextSlot(text, false, slots)
			appendDecodedTextInspectionSlots(text, depth+1, trusted, slots)
			continue
		}
		if bytes.IndexByte(decoded, 0) < 0 && utf8.Valid(decoded) {
			appendReadOnlyTextSlot(string(decoded), true, slots)
		}
	}
}

func findStrictOpaqueStringTree(v any, structDepth, encodedJSONDepth int) (string, bool) {
	if structDepth > maxStrictJSONDepth || v == nil {
		return "", false
	}
	switch typed := v.(type) {
	case string:
		if stringHasStrictOpaqueDataURI(typed) {
			return "data_uri", true
		}
		if exceedsStandaloneBase64InspectBudget(typed) {
			return "oversized_base64", true
		}
		if looksLikeJSONContainerOrString(typed) {
			if stream, ok := decodeNestedJSONForStrict(typed, encodedJSONDepth); ok {
				if encodedJSONDepth >= maxNestedJSONStringDepth {
					return "nested_json_depth_exceeded", true
				}
				for _, seg := range stream.segments {
					if reason, opaque := findStrictOpaqueStringTree(seg.value, structDepth+1, encodedJSONDepth+1); opaque {
						return reason, true
					}
				}
			}
		}
	case map[string]any:
		for _, val := range typed {
			if reason, opaque := findStrictOpaqueStringTree(val, structDepth+1, encodedJSONDepth); opaque {
				return reason, true
			}
		}
	case []any:
		for _, item := range typed {
			if reason, opaque := findStrictOpaqueStringTree(item, structDepth+1, encodedJSONDepth); opaque {
				return reason, true
			}
		}
	}
	return "", false
}

func decodeNestedJSONForStrict(raw string, encodedJSONDepth int) (strictJSONStream, bool) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) < 2 {
		return strictJSONStream{}, false
	}
	first := trimmed[0]
	if first != '{' && first != '[' && first != '"' {
		return strictJSONStream{}, false
	}
	stream := decodeStrictJSONStream(trimmed)
	if len(stream.segments) == 0 {
		return strictJSONStream{}, false
	}
	if first == '"' {
		if _, isStr := stream.segments[0].value.(string); !isStr {
			return strictJSONStream{}, false
		}
		if encodedJSONDepth == 0 && (len(stream.segments) != 1 || stream.hasTrailing || stream.tail != "") {
			return strictJSONStream{}, false
		}
		return stream, true
	}
	for _, seg := range stream.segments {
		switch seg.value.(type) {
		case map[string]any, []any:
			return stream, true
		}
	}
	return strictJSONStream{}, false
}

// findInspectionDataURICandidates extracts every data: URI occurrence for
// security inspection (handling separator prefixes like '=' or '[', multiple
// URIs in one string, and trailing single quotes) without affecting RFC 2397
// wire rewriting.
func findInspectionDataURICandidates(s string) []inspectionDataURICandidate {
	var out []inspectionDataURICandidate
	n := len(s)
	for i := 0; i+5 < n; {
		if (s[i] != 'd' && s[i] != 'D') || !equalFoldASCII(s[i:i+5], "data:") {
			i++
			continue
		}
		if i > 0 && isAlphaNum(s[i-1]) {
			i++
			continue
		}
		var prev byte
		if i > 0 {
			prev = s[i-1]
		}
		closeDelim := matchingClosingWrapper(prev)
		if prev == '[' {
			closeDelim = ']'
		}
		j := i + 5
		strictWrap := byte(0)
		if closeDelim != 0 {
			seenComma := false
			parenDepth := 0
			for j < n && !isASCIIWhitespace(s[j]) {
				if s[j] == ',' {
					seenComma = true
				}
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
					if closeDelim == '\'' && !canCloseSingleQuotedCandidate(s, j, seenComma) {
						j++
						continue
					}
					if prev == '[' {
						strictWrap = '['
					}
					break
				}
				j++
			}
			cand := strings.TrimRight(s[i:j], `'"<>)]}`)
			if len(cand) > 5 {
				out = append(out, inspectionDataURICandidate{raw: cand, strictWrapperKind: strictWrap})
			}
			i = j
			if i < n && s[i] == closeDelim {
				i++
			}
			continue
		}
		for j < n && !isASCIIWhitespace(s[j]) {
			if prev == '=' && (s[j] == ']' || s[j] == ')' || s[j] == '>' || s[j] == '}' || s[j] == '"' || s[j] == '\'') {
				break
			}
			j++
		}
		cand := s[i:j]
		if prev == '=' {
			strictWrap = '='
		} else {
			cand = strings.TrimRight(cand, `'"<>)]}`)
		}
		if len(cand) > 5 {
			out = append(out, inspectionDataURICandidate{raw: cand, strictWrapperKind: strictWrap})
		}
		i = j
	}
	return out
}

func stringHasStrictOpaqueDataURI(s string) bool {
	if rawStrictOpaqueDataURI(s) {
		return true
	}
	if unescaped, changed := unescapeJSONUnicodeEscapes(s); changed {
		return rawStrictOpaqueDataURI(unescaped)
	}
	return false
}

func rawStrictOpaqueDataURI(s string) bool {
	if !containsDataSchemeASCII(s) {
		return false
	}
	for _, cand := range findDataURICandidates(s) {
		parsed, ok := parseRFC2397DataURI(s[cand.start:cand.end], nil)
		if ok && isStrictOpaqueParsedDataURI(parsed) {
			return true
		}
	}
	for _, cand := range findInspectionDataURICandidates(s) {
		if isStrictOpaqueInspectionDataURI(cand) {
			return true
		}
	}
	return false
}

func isStrictOpaqueInspectionDataURI(cand inspectionDataURICandidate) bool {
	header, payload, found := strings.Cut(cand.raw[5:], ",")
	if !found {
		return false
	}
	parts := strings.Split(header, ";")
	base := strings.TrimSpace(parts[0])
	hasBase64 := equalFoldASCII(base, "base64")
	if hasBase64 {
		base = ""
	}
	for _, part := range parts[1:] {
		if equalFoldASCII(strings.TrimSpace(part), "base64") {
			hasBase64 = true
		}
	}
	if base != "" && isMediaTypeShape(base) && !isAuditableTextMediaType(base) {
		return true
	}
	if hasBase64 {
		b64Payload := payload
		if cand.strictWrapperKind == 0 {
			b64Payload = strings.TrimRight(b64Payload, ".!?;,:")
		}
		unescaped, err := url.PathUnescape(b64Payload)
		if err != nil {
			return true
		}
		decoded, ok := decodeBoundedBase64(unescaped)
		if !ok || !isValidAuditableTextBytes(decoded) {
			return true
		}
	}
	if cand.strictWrapperKind == '=' || cand.strictWrapperKind == '[' {
		if parsed, ok := parseRFC2397DataURI(cand.raw, nil); ok && isStrictOpaqueParsedDataURI(parsed) {
			return true
		}
	}
	return false
}

func isMediaTypeShape(s string) bool {
	major, minor, ok := strings.Cut(s, "/")
	if !ok || major == "" || minor == "" || strings.ContainsRune(minor, '/') {
		return false
	}
	for i := 0; i < len(major); i++ {
		if !isRFC2045TokenByte(major[i]) {
			return false
		}
	}
	for i := 0; i < len(minor); i++ {
		if !isRFC2045TokenByte(minor[i]) {
			return false
		}
	}
	return true
}

func isStdBase64TokenByte(c byte) bool {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
		c == '+' || c == '/' || c == '='
}

func isURLOrFilePathSpan(input string, start, end int) bool {
	wStart := start
	for wStart > 0 && !isASCIIWhitespace(input[wStart-1]) {
		wStart--
	}
	wEnd := end
	for wEnd < len(input) && !isASCIIWhitespace(input[wEnd]) {
		wEnd++
	}
	word := strings.Trim(input[wStart:wEnd], `"'<>()[],;`)
	if word == "" {
		return false
	}
	if strings.Contains(word, "://") {
		return true
	}
	if strings.HasPrefix(word, "/") || strings.HasPrefix(word, "./") ||
		strings.HasPrefix(word, "../") || strings.HasPrefix(word, "~/") {
		return true
	}
	if slashIdx := strings.IndexByte(word, '/'); slashIdx > 0 && strings.IndexByte(word[:slashIdx], '.') >= 0 {
		return true
	}
	if dotIdx := strings.LastIndexByte(word, '.'); dotIdx > 0 && dotIdx < len(word)-1 {
		ext := strings.ToLower(word[dotIdx+1:])
		switch ext {
		case "go", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "java", "kt", "swift",
			"md", "json", "yaml", "yml", "toml", "txt", "html", "css", "xml", "csv", "sql",
			"png", "jpg", "jpeg", "gif", "webp", "svg", "pdf", "zip", "tar", "gz", "sh", "env":
			return true
		}
	}
	return false
}

func detectSlashBase64HighEntropy(input string, minLen int, minEntropy float64) []Finding {
	var findings []Finding
	for i := 0; i < len(input); {
		if !isStdBase64TokenByte(input[i]) {
			i++
			continue
		}
		start := i
		hasSlash := false
		for i < len(input) && isStdBase64TokenByte(input[i]) {
			if input[i] == '/' {
				hasSlash = true
			}
			i++
		}
		if !hasSlash {
			continue
		}
		raw := input[start:i]
		trimmed := strings.TrimRight(raw, "=")
		if len(raw)-len(trimmed) > 2 || strings.ContainsRune(trimmed, '=') {
			continue
		}
		if len(trimmed) < minLen || len(trimmed) > maxHighEntropyTokenLen {
			continue
		}
		if isURLOrFilePathSpan(input, start, i) {
			continue
		}
		if hasHighEntropyShape(trimmed, minEntropy) {
			findings = append(findings, Finding{
				Start:      start,
				End:        start + len(trimmed),
				Category:   CategorySecret,
				Label:      "HIGH_ENTROPY_SECRET",
				Value:      trimmed,
				Risk:       RiskHigh,
				Confidence: 0.85,
				Source:     SourceDeterministic,
			})
		}
	}
	return findings
}
