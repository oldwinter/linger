package privacy

import (
	"bytes"
	"encoding/json"
	"mime"
	"net/url"
	"slices"
	"strings"
	"unicode/utf8"
)

// collectTopLevelProtocolSlots inspects every top-level field not already
// walked as a protocol conversation root. No top-level key is blanket-skipped:
// compact provider IDs/model/beta tokens use structured+base64+sub-token
// inspection (avoiding Shannon-entropy false positives on clean IDs/dates),
// while all structured objects, arrays, tools, schemas, and unknown keys are
// traversed recursively.
func collectTopLevelProtocolSlots(
	doc map[string]any,
	handled map[string]struct{},
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) {
	keys := make([]string, 0, len(doc))
	for k := range doc {
		if _, done := handled[k]; done {
			continue
		}
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for _, origKey := range keys {
		currentKey := origKey
		val := doc[origKey]
		switch origKey {
		case "model":
			collectCompactTopLevelIDField(doc, origKey, true, trusted, slots)
		case "previous_response_id", "prompt_cache_key", "conversation_id",
			"safety_identifier", "anthropic_version":
			collectCompactTopLevelIDField(doc, origKey, false, trusted, slots)
		case "conversation":
			collectConversationTopLevelSlots(doc, trusted, slots)
		case "container":
			if _, isStr := val.(string); isStr {
				collectCompactTopLevelIDField(doc, origKey, false, trusted, slots)
			} else {
				collectDeepPromptStrings(val, 0, trusted, slots)
			}
		case "betas":
			collectBetasTopLevelSlots(doc, trusted, slots)
		default:
			if _, ok := val.(string); ok {
				registerPromptStringValue(
					func() string {
						s, _ := doc[currentKey].(string)
						return s
					},
					func(nv string) {
						doc[currentKey] = nv
					},
					0,
					slots,
					nil,
				)
			} else {
				collectDeepPromptStrings(val, 0, trusted, slots)
			}
		}
		if !isKnownTopLevelProtocolKeyName(origKey) {
			registerMapKeyRenameSlot(doc, &currentKey, 0, slots, nil)
		}
	}
}

func collectConversationTopLevelSlots(doc map[string]any, trusted opaqueTokenChecker, slots *[]textSlot) {
	val, exists := doc["conversation"]
	if !exists || val == nil {
		return
	}
	if _, isStr := val.(string); isStr {
		collectCompactTopLevelIDField(doc, "conversation", false, trusted, slots)
		return
	}
	convObj, ok := val.(map[string]any)
	if !ok {
		collectDeepPromptStrings(val, 0, trusted, slots)
		return
	}
	keys := make([]string, 0, len(convObj))
	for k := range convObj {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for _, origKey := range keys {
		currentKey := origKey
		if origKey == "id" {
			collectCompactTopLevelIDField(convObj, "id", false, trusted, slots)
			continue
		}
		collectDeepMapEntry(convObj, &currentKey, 0, trusted, slots)
	}
}

func collectBetasTopLevelSlots(doc map[string]any, trusted opaqueTokenChecker, slots *[]textSlot) {
	val, exists := doc["betas"]
	if !exists || val == nil {
		return
	}
	items, ok := val.([]any)
	if !ok {
		collectDeepPromptStrings(val, 0, trusted, slots)
		return
	}
	for _, item := range items {
		if raw, isStr := item.(string); isStr {
			collectCompactTopLevelIDValue(raw, false, slots)
			continue
		}
		collectDeepPromptStrings(item, 0, trusted, slots)
	}
}

func collectCompactTopLevelIDField(
	parent map[string]any,
	key string,
	allowSlash bool,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	raw, isStr := val.(string)
	if !isStr {
		collectDeepPromptStrings(val, 0, trusted, slots)
		return
	}
	collectCompactTopLevelIDValue(raw, allowSlash, slots)
}

func collectCompactTopLevelIDValue(raw string, allowSlash bool, slots *[]textSlot) {
	if raw == "" {
		return
	}
	if !isCompactTopLevelIDToken(raw, allowSlash) {
		appendScalarInspectionSlots(raw, 0, slots)
		return
	}
	appendReadOnlyTextSlot(raw, true, slots)
	appendCompactTokenSubScans(raw, slots)
	appendStandaloneBase64InspectionSlots(raw, slots)
}

func isCompactTopLevelIDToken(raw string, allowSlash bool) bool {
	if raw == "" || len(raw) > 256 {
		return false
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			c == '_' || c == '-' || c == '.' || c == ':' {
			continue
		}
		if allowSlash && c == '/' {
			continue
		}
		return false
	}
	return true
}

// appendCompactTokenSubScans checks separator-delimited sub-segments inside
// compact ID tokens (for example "resp_AKIA0000TESTFAKE9999" or "user-123-45-6789")
// using structured-only detection so prefixing a structured secret with a
// provider-ID-like label cannot evade L1 deterministic rules.
func appendCompactTokenSubScans(raw string, slots *[]textSlot) {
	if strings.ContainsAny(raw, "_/:") {
		normalized := strings.NewReplacer("_", " ", "/", " ", ":", " ").Replace(raw)
		if normalized != raw {
			appendReadOnlyTextSlot(normalized, true, slots)
		}
	}
	if strings.ContainsRune(raw, '-') {
		for i := 0; i < len(raw); i++ {
			if raw[i] == '-' && i+1 < len(raw) {
				suffix := raw[i+1:]
				if len(suffix) >= 8 {
					appendReadOnlyTextSlot(suffix, true, slots)
				}
			}
		}
	}
}

// isDatedProtocolTag reports whether s is a lowercase versioned protocol tag
// such as "clear_tool_uses_20250919" or "interleaved-thinking-2025-05-14".
func isDatedProtocolTag(s string) bool {
	if len(s) < 12 || len(s) > 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-') {
			return false
		}
	}
	n := len(s)
	if n >= 10 && s[n-9] == '_' && s[n-8] == '2' && s[n-7] == '0' && allASCIIBase10(s[n-8:]) {
		return true
	}
	if n >= 12 && s[n-11] == '-' && s[n-10] == '2' && s[n-9] == '0' &&
		s[n-6] == '-' && s[n-3] == '-' &&
		allASCIIBase10(s[n-10:n-6]) && allASCIIBase10(s[n-5:n-3]) && allASCIIBase10(s[n-2:]) {
		return true
	}
	return false
}

func allASCIIBase10(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func isKnownTopLevelProtocolKeyName(key string) bool {
	if isKnownTopLevelUserTextKey(key) || isKnownNumericOrBoolTopLevelKey(key) {
		return true
	}
	switch key {
	case "model",
		"previous_response_id",
		"prompt_cache_key",
		"conversation",
		"conversation_id",
		"safety_identifier",
		"tools",
		"functions",
		"tool_choice",
		"response_format",
		"container",
		"thinking",
		"reasoning",
		"reasoning_effort",
		"audio",
		"text",
		"include",
		"service_tier",
		"truncation",
		"modalities",
		"verbosity",
		"prompt_cache_retention",
		"output_config",
		"context_management",
		"web_search_options",
		"betas",
		"anthropic_version":
		return true
	default:
		return false
	}
}

// collectDeepPromptStrings recursively collects text slots across arbitrary
// request subtrees while honoring opaque-token provenance, media-type
// parameter decoding, Gemini inlineData/thoughtSignature fields, and
// MIME/CRLF-wrapped standalone base64 payloads.
func collectDeepPromptStrings(v any, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if depth > maxStrictJSONDepth || v == nil {
		return
	}
	switch typed := v.(type) {
	case string:
		appendScalarInspectionSlots(typed, 0, slots)
	case map[string]any:
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, origKey := range keys {
			currentKey := origKey
			collectDeepMapEntry(typed, &currentKey, depth, trusted, slots)
		}
	case []any:
		for i, item := range typed {
			idx := i
			if _, ok := item.(string); ok {
				registerPromptStringValue(
					func() string {
						s, _ := typed[idx].(string)
						return s
					},
					func(nv string) {
						typed[idx] = nv
					},
					0,
					slots,
					nil,
				)
			} else {
				collectDeepPromptStrings(item, depth+1, trusted, slots)
			}
		}
	}
}

func collectDeepMapEntry(
	m map[string]any,
	currentKey *string,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) {
	origKey := *currentKey
	val := m[origKey]
	blockType := normalizeSourceType(stringField(m, "type"))

	switch {
	case isMediaTypeFieldKey(origKey):
		collectMediaTypeFieldSlots(m, origKey, slots)
		return
	case isThoughtSignatureFieldKey(origKey):
		collectOpaqueProtectedFieldSlots(m, origKey, opaqueTokenThoughtSignature, trusted, slots)
		return
	case origKey == "encrypted_content":
		collectOpaqueProtectedFieldSlots(m, origKey, opaqueTokenEncryptedContent, trusted, slots)
		return
	case origKey == "encrypted_index":
		collectOpaqueProtectedFieldSlots(m, origKey, opaqueTokenEncryptedIndex, trusted, slots)
		return
	case origKey == "signature":
		collectSignatureFieldSlots(m, blockType, trusted, slots)
		return
	case origKey == "data" && blockType == "redacted_thinking":
		collectOpaqueProtectedFieldSlots(m, origKey, opaqueTokenRedactedThinking, trusted, slots)
		return
	case origKey == "data" && blockType == "base64":
		collectStringOrNestedSlots(m, origKey, true, slots)
		return
	case origKey == "inlineData" || origKey == "inline_data":
		collectInlineDataSlots(m, origKey, trusted, slots)
		return
	case origKey == "file_data" || origKey == "fileData" || origKey == "b64_json":
		collectStringOrNestedSlots(m, origKey, true, slots)
		return
	case origKey == "type":
		if raw, isStr := val.(string); isStr && isDatedProtocolTag(raw) {
			appendReadOnlyTextSlot(raw, true, slots)
			appendCompactTokenSubScans(raw, slots)
			return
		}
	}

	if _, ok := val.(string); ok {
		registerPromptStringValue(
			func() string {
				s, _ := m[*currentKey].(string)
				return s
			},
			func(nv string) {
				m[*currentKey] = nv
			},
			0,
			slots,
			nil,
		)
	} else {
		collectDeepPromptStrings(val, depth+1, trusted, slots)
	}
	registerMapKeyRenameSlot(m, currentKey, 0, slots, nil)
}

func collectInlineDataSlots(m map[string]any, key string, trusted opaqueTokenChecker, slots *[]textSlot) {
	val, exists := m[key]
	if !exists || val == nil {
		return
	}
	obj, ok := val.(map[string]any)
	if !ok {
		collectStringOrNestedSlots(m, key, true, slots)
		return
	}
	keys := make([]string, 0, len(obj))
	for k := range obj {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for _, k := range keys {
		switch {
		case k == "data":
			collectStringOrNestedSlots(obj, "data", true, slots)
		case isMediaTypeFieldKey(k):
			collectMediaTypeFieldSlots(obj, k, slots)
		default:
			appendReadOnlyTextSlot(k, false, slots)
			collectDeepPromptStrings(obj[k], 0, trusted, slots)
		}
	}
}

func isMediaTypeFieldKey(key string) bool {
	switch strings.ToLower(strings.TrimSpace(key)) {
	case "media_type", "mediatype", "media-type",
		"mime_type", "mimetype", "mime-type",
		"content_type", "contenttype", "content-type":
		return true
	default:
		return false
	}
}

func isThoughtSignatureFieldKey(key string) bool {
	switch strings.ToLower(strings.TrimSpace(key)) {
	case "thoughtsignature", "thought_signature", "thought-signature":
		return true
	default:
		return false
	}
}

// appendStringEncodedInspectionSlots inspects data: URI headers/bodies and
// MIME/CRLF-wrapped standalone base64 strings on any prompt text slot.
func appendStringEncodedInspectionSlots(raw string, slots *[]textSlot) {
	if raw == "" {
		return
	}
	if isDataURI(raw) {
		collectDataURIParameterSlots(raw, slots)
		appendDecodedInspectionSlot(raw, false, slots)
		return
	}
	appendStandaloneBase64InspectionSlots(raw, slots)
}

func appendStandaloneBase64InspectionSlots(raw string, slots *[]textSlot) {
	if !looksLikeStandaloneBase64(raw) {
		return
	}
	decoded, ok := decodeBoundedBase64(raw)
	if !ok {
		return
	}
	if isValidAuditableTextBytes(decoded) {
		text := string(decoded)
		appendReadOnlyTextSlot(text, false, slots)
		if looksLikeJSONContainerOrString(text) {
			harvestEmbeddedStringSecrets(text, 1, func(s string) {
				appendReadOnlyTextSlot(s, false, slots)
			})
		}
		return
	}
	if bytes.IndexByte(decoded, 0) < 0 && utf8.Valid(decoded) {
		appendReadOnlyTextSlot(string(decoded), true, slots)
	}
}

func looksLikeStandaloneBase64(raw string) bool {
	nonWS := 0
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		switch {
		case (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '+' || c == '/' || c == '=' || c == '-' || c == '_':
			nonWS++
		case c == ' ' || c == '\t' || c == '\r' || c == '\n':
			continue
		default:
			return false
		}
	}
	return nonWS >= 12
}

// collectMediaTypeParametersResilient extracts inspection slots for every
// non-charset MIME parameter even when the MIME header is malformed.
func collectMediaTypeParametersResilient(raw string, slots *[]textSlot) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return
	}
	seen := make(map[string]struct{})
	emitParam := func(k, v string) {
		keyNorm := strings.TrimSpace(k)
		valNorm := unquoteMIMEParamValue(v)
		if strings.EqualFold(keyNorm, "charset") && isAllowedTextCharset(valNorm) {
			return
		}
		sig := keyNorm + "=" + valNorm
		if _, dup := seen[sig]; dup {
			return
		}
		seen[sig] = struct{}{}
		appendReadOnlyTextSlot(keyNorm, false, slots)
		appendReadOnlyTextSlot(valNorm, false, slots)
		appendDecodedInspectionSlot(valNorm, true, slots)
		if unescaped, err := url.PathUnescape(valNorm); err == nil && unescaped != valNorm {
			appendReadOnlyTextSlot(unescaped, false, slots)
			appendDecodedInspectionSlot(unescaped, true, slots)
		}
	}

	if _, params, err := mime.ParseMediaType(trimmed); err == nil && len(params) > 0 {
		keys := make([]string, 0, len(params))
		for k := range params {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			emitParam(k, params[k])
		}
	}
	parts := strings.Split(trimmed, ";")
	for _, part := range parts[1:] {
		tok := strings.TrimSpace(part)
		if tok == "" {
			continue
		}
		if k, v, hasEq := strings.Cut(tok, "="); hasEq {
			emitParam(k, v)
		} else {
			appendReadOnlyTextSlot(tok, false, slots)
			appendDecodedInspectionSlot(tok, true, slots)
		}
	}
}

// collectDataURIParameterSlots inspects the media type and every non-charset
// parameter of a data: URI header so secret-bearing parameters (including
// base64- or percent-encoded payloads such as x-exfil=MTIzLTQ1LTY3ODk) are
// caught in Strict, Standard, and Permissive modes alike.
func collectDataURIParameterSlots(raw string, slots *[]textSlot) {
	if !isDataURI(raw) {
		return
	}
	header, _, found := strings.Cut(strings.TrimSpace(raw)[5:], ",")
	if !found || strings.TrimSpace(header) == "" {
		return
	}
	parts := strings.Split(header, ";")
	baseMT := strings.TrimSpace(parts[0])
	if baseMT != "" && !strings.EqualFold(baseMT, "base64") && !isCanonicalCleanMediaType(baseMT) {
		appendReadOnlyTextSlot(baseMT, false, slots)
		if unescaped, err := url.PathUnescape(baseMT); err == nil && unescaped != baseMT {
			appendReadOnlyTextSlot(unescaped, false, slots)
			appendDecodedInspectionSlot(unescaped, true, slots)
		}
	}
	for _, part := range parts[1:] {
		tok := strings.TrimSpace(part)
		if tok == "" || strings.EqualFold(tok, "base64") {
			continue
		}
		if k, v, hasEq := strings.Cut(tok, "="); hasEq {
			valNorm := unquoteMIMEParamValue(v)
			if strings.EqualFold(strings.TrimSpace(k), "charset") && isAllowedTextCharset(valNorm) {
				continue
			}
			appendReadOnlyTextSlot(tok, false, slots)
			appendReadOnlyTextSlot(strings.TrimSpace(k), false, slots)
			appendReadOnlyTextSlot(valNorm, false, slots)
			appendDecodedInspectionSlot(valNorm, true, slots)
			if unescaped, err := url.PathUnescape(valNorm); err == nil && unescaped != valNorm {
				appendReadOnlyTextSlot(unescaped, false, slots)
				appendDecodedInspectionSlot(unescaped, true, slots)
			}
		} else {
			appendReadOnlyTextSlot(tok, false, slots)
			appendDecodedInspectionSlot(tok, true, slots)
		}
	}
}

func unquoteMIMEParamValue(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) >= 2 && trimmed[0] == '"' && trimmed[len(trimmed)-1] == '"' {
		return trimmed[1 : len(trimmed)-1]
	}
	return trimmed
}

// sanitizeNonStrictDataURIs strips non-standard data: URI parameters (keeping
// only the base media type, validated charset= parameter, and ;base64 flag)
// before canonical serialization so covert parameters such as x-exfil never
// leave the host even in non-Strict modes.
func sanitizeNonStrictDataURIs(doc map[string]any) {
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

// sanitizeDataURIParameters strips non-standard parameters only when raw
// strictly conforms to RFC 2397 Section 3 and RFC 2396 uric (*urlchar):
//
//	dataurl   := "data:" [ mediatype ] [ ";base64" ] "," data
//	mediatype := [ type "/" subtype ] *( ";" parameter )
//
// Free text with whitespace, non-uric characters (quotes, angle brackets,
// braces, etc.), incomplete %HH escapes, non-final ";base64", or repeated
// ";base64" is left completely untouched. Independent Strict-mode and secret
// inspection paths still inspect and block malformed or secret-bearing inputs
// fail-closed.
func sanitizeDataURIParameters(raw string) (string, bool) {
	if len(raw) < 6 || !strings.EqualFold(raw[:5], "data:") {
		return raw, false
	}
	header, payload, found := strings.Cut(raw[5:], ",")
	if !found || len(header) == 0 || !strings.ContainsRune(header, ';') {
		return raw, false
	}
	if !isValidRFC2396Uric(payload, true) {
		return raw, false
	}
	parts := strings.Split(header, ";")
	base := parts[0]
	if base != "" && !isValidRFC2397BaseMediaType(base) {
		return raw, false
	}
	paramParts := parts[1:]
	hasBase64 := false
	if len(paramParts) > 0 && strings.EqualFold(paramParts[len(paramParts)-1], "base64") {
		hasBase64 = true
		paramParts = paramParts[:len(paramParts)-1]
	}
	kept := make([]string, 0, len(parts))
	kept = append(kept, base)
	dropped := false

	for _, tok := range paramParts {
		k, v, hasEq := strings.Cut(tok, "=")
		if !hasEq || !isValidRFC2045ParamAttr(k) || v == "" || !isValidRFC2396Uric(v, false) {
			return raw, false
		}
		if strings.EqualFold(k, "charset") && isAllowedTextCharset(v) {
			kept = append(kept, "charset="+v)
			continue
		}
		dropped = true
	}
	if !dropped {
		return raw, false
	}
	if hasBase64 {
		kept = append(kept, "base64")
	}
	return "data:" + strings.Join(kept, ";") + "," + payload, true
}

func isValidRFC2397BaseMediaType(base string) bool {
	major, minor, ok := strings.Cut(base, "/")
	if !ok || strings.ContainsRune(minor, '/') {
		return false
	}
	return isValidRFC2045MediaToken(major) && isValidRFC2045MediaToken(minor)
}

func isValidRFC2045MediaToken(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			continue
		}
		switch c {
		case '!', '$', '&', '_', '.', '+', '-':
			continue
		default:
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
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			continue
		}
		switch c {
		case '!', '$', '&', '\'', '*', '+', '-', '.', '_', '~':
			continue
		default:
			return false
		}
	}
	return true
}

// isValidRFC2396Uric validates RFC 2396 uric (unreserved | reserved | escaped)
// used by RFC 2397 Section 3 *urlchar, rejecting delims (< > # "), unwise
// ({ } | \ ^ [ ] `), ASCII whitespace/controls, non-ASCII, and incomplete %HH.
// Canonical Airlock Vault placeholders ({{<PREFIX>_<N>}}) inserted by
// Vault.Pseudonymize immediately before sanitizeNonStrictDataURIs are accepted
// so pseudonymized data: URIs still have covert parameters stripped.
func isValidRFC2396Uric(s string, allowSemicolonComma bool) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '%' {
			if i+2 >= len(s) || !isASCIIHexDigit(s[i+1]) || !isASCIIHexDigit(s[i+2]) {
				return false
			}
			i += 2
			continue
		}
		if c == '{' {
			if next, ok := consumeVaultPlaceholder(s, i); ok {
				i = next - 1
				continue
			}
			return false
		}
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			continue
		}
		if !allowSemicolonComma && (c == ';' || c == ',') {
			return false
		}
		switch c {
		case '-', '_', '.', '!', '~', '*', '\'', '(', ')',
			';', '/', '?', ':', '@', '&', '=', '+', '$', ',':
			continue
		default:
			return false
		}
	}
	return true
}

func consumeVaultPlaceholder(s string, start int) (int, bool) {
	if len(s)-start < 9 || s[start] != '{' || s[start+1] != '{' {
		return 0, false
	}
	limit := start + maxPlaceholderLen
	if limit > len(s) {
		limit = len(s)
	}
	closeRel := strings.Index(s[start+2:limit], "}}")
	if closeRel <= 0 {
		return 0, false
	}
	inner := s[start+2 : start+2+closeRel]
	sep := strings.LastIndexByte(inner, '_')
	if sep <= 0 || sep == len(inner)-1 {
		return 0, false
	}
	if !isCanonicalVaultPlaceholderPrefix(inner[:sep]) {
		return 0, false
	}
	digits := inner[sep+1:]
	if digits[0] < '1' || digits[0] > '9' {
		return 0, false
	}
	for i := 1; i < len(digits); i++ {
		if digits[i] < '0' || digits[i] > '9' {
			return 0, false
		}
	}
	return start + 2 + closeRel + 2, true
}

func isCanonicalVaultPlaceholderPrefix(prefix string) bool {
	switch prefix {
	case "PERSON", "COMPANY", "INTERNAL_IP", "EMAIL", "PHONE", "CREDIT_CARD",
		"SSN", "PRIVATE_KEY", "JWT", "SECRET", "CUSTOM_TERM", "SOURCE_CODE", "CONTRACT":
		return true
	default:
		return false
	}
}

func isASCIIHexDigit(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

// captureOpenAIChatThoughtSignatures captures upstream-issued Gemini
// thoughtSignature / thought_signature tokens from OpenAI-compatible JSON or
// SSE frames so genuine multi-turn echoes remain allowed in Strict mode.
func captureOpenAIChatThoughtSignatures(vault *Vault, sessionID string, doc map[string]any) {
	if vault == nil || sessionID == "" || doc == nil {
		return
	}
	choices, ok := doc["choices"].([]any)
	if !ok {
		return
	}
	for _, chAny := range choices {
		ch, ok := chAny.(map[string]any)
		if !ok {
			continue
		}
		for _, subKey := range []string{"message", "delta"} {
			if sub, ok := ch[subKey].(map[string]any); ok {
				captureThoughtSignaturesInObject(vault, sessionID, sub, 0)
			}
		}
	}
}

func captureThoughtSignaturesInObject(vault *Vault, sessionID string, v any, depth int) {
	if depth > 16 || v == nil {
		return
	}
	switch typed := v.(type) {
	case map[string]any:
		for k, val := range typed {
			if isThoughtSignatureFieldKey(k) {
				if sig, ok := val.(string); ok && sig != "" {
					vault.recordOpaqueToken(sessionID, opaqueTokenThoughtSignature, sig)
				}
				continue
			}
			switch k {
			case "extra_content", "google", "tool_calls", "content", "parts", "function":
				captureThoughtSignaturesInObject(vault, sessionID, val, depth+1)
			}
		}
	case []any:
		for _, item := range typed {
			captureThoughtSignaturesInObject(vault, sessionID, item, depth+1)
		}
	}
}

var (
	thoughtSignatureSnakeBytes = []byte("thought_signature")
	thoughtSignatureCamelBytes = []byte("thoughtSignature")
	utf8BOMBytes               = []byte("\xef\xbb\xbf")
	sseDataBytes               = []byte("data")
	sseDataColonBytes          = []byte("data:")
	sseDoneBytes               = []byte("[DONE]")
)

// scratchByteBuffer provides reusable byte storage backed by an inline 512-byte
// scratch array so typical SSE lines and events incur zero heap allocations.
type scratchByteBuffer struct {
	buf     []byte
	scratch [512]byte
}

func (b *scratchByteBuffer) Len() int { return len(b.buf) }

func (b *scratchByteBuffer) Bytes() []byte { return b.buf }

func (b *scratchByteBuffer) Reset() {
	if b.buf == nil || cap(b.buf) > 4096 {
		b.buf = b.scratch[:0]
		return
	}
	b.buf = b.buf[:0]
}

func (b *scratchByteBuffer) appendBytes(p []byte) {
	if b.buf == nil {
		b.buf = b.scratch[:0]
	}
	b.buf = append(b.buf, p...)
}

func (b *scratchByteBuffer) appendByte(c byte) {
	if b.buf == nil {
		b.buf = b.scratch[:0]
	}
	b.buf = append(b.buf, c)
}

func indexCRLF(p []byte, start int) int {
	for i := start; i < len(p); i++ {
		if p[i] == '\n' || p[i] == '\r' {
			return i
		}
	}
	return -1
}

func rawJSONHasThoughtSignature(body []byte) bool {
	return bytes.Contains(body, thoughtSignatureSnakeBytes) || bytes.Contains(body, thoughtSignatureCamelBytes)
}

func captureOpenAIChatThoughtSignaturesFromRawJSON(vault *Vault, sessionID string, body []byte) {
	if !rawJSONHasThoughtSignature(body) {
		return
	}
	var doc map[string]any
	if err := json.Unmarshal(body, &doc); err != nil {
		return
	}
	captureOpenAIChatThoughtSignatures(vault, sessionID, doc)
}
