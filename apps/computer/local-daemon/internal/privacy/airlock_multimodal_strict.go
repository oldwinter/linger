package privacy

import (
	"bytes"
	"encoding/base64"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	maxMultimodalBase64InspectBytes = 2 << 20
	maxStrictMediaTypeLen           = 128
)

// normalizeSourceType canonicalizes content and source type discriminators so
// slot extraction and Strict-mode opaque checks never diverge on casing or
// surrounding whitespace.
func normalizeSourceType(raw string) string {
	return strings.ToLower(strings.TrimSpace(raw))
}

// collectContentMultimodalSlots extracts inspectable text slots (and decoded
// base64 inspection views) from multimodal content fields, media types,
// provider-opaque reasoning fields, and signatures.
func collectContentMultimodalSlots(
	m map[string]any,
	walkContent func(parent map[string]any, key string),
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) {
	if _, hasSource := m["source"]; hasSource {
		collectSourceSlots(m, walkContent, trusted, slots)
	}
	if _, hasImageURL := m["image_url"]; hasImageURL {
		collectImageURLSlots(m, trusted, slots)
	}
	for _, fdKey := range []string{"file_data", "fileData", "b64_json", "b64Json"} {
		if _, exists := m[fdKey]; exists {
			collectStringOrNestedSlots(m, fdKey, true, trusted, slots)
		}
	}
	for _, inlineKey := range []string{"inlineData", "inline_data"} {
		if _, exists := m[inlineKey]; exists {
			collectInlineDataSlots(m, inlineKey, trusted, slots)
		}
	}
	if _, hasFile := m["file"]; hasFile {
		collectFileObjectSlots(m, trusted, slots)
	}
	for _, urlKey := range []string{"url", "file_url", "fileUrl", "audio_url", "audioUrl"} {
		if _, exists := m[urlKey]; exists {
			collectStringOrNestedSlots(m, urlKey, false, trusted, slots)
		}
	}
	if _, hasAudio := m["audio"]; hasAudio {
		collectAudioObjectSlots(m, "audio", trusted, slots)
	}
	if _, hasInputAudio := m["input_audio"]; hasInputAudio {
		collectAudioObjectSlots(m, "input_audio", trusted, slots)
	}
	mediaKeys := make([]string, 0, 2)
	thoughtKeys := make([]string, 0, 2)
	for k := range m {
		if isMediaTypeFieldKey(k) {
			mediaKeys = append(mediaKeys, k)
		} else if isThoughtSignatureFieldKey(k) {
			thoughtKeys = append(thoughtKeys, k)
		}
	}
	slices.Sort(mediaKeys)
	for _, k := range mediaKeys {
		collectMediaTypeFieldSlots(m, k, trusted, slots)
	}
	slices.Sort(thoughtKeys)
	for _, k := range thoughtKeys {
		collectOpaqueProtectedFieldSlots(m, k, opaqueTokenThoughtSignature, trusted, slots)
	}

	blockType := normalizeSourceType(stringField(m, "type"))
	if _, hasData := m["data"]; hasData {
		if blockType == "redacted_thinking" {
			collectOpaqueProtectedFieldSlots(m, "data", opaqueTokenRedactedThinking, trusted, slots)
		} else {
			collectStringOrNestedSlots(m, "data", true, trusted, slots)
		}
	}
	if normalizeFieldKey(blockType) == "imagegenerationcall" {
		if _, hasResult := m["result"]; hasResult {
			collectStringOrNestedSlots(m, "result", true, trusted, slots)
		}
	}
	if _, hasEnc := m["encrypted_content"]; hasEnc {
		collectOpaqueProtectedFieldSlots(m, "encrypted_content", opaqueTokenEncryptedContent, trusted, slots)
	}
	if _, hasEncIdx := m["encrypted_index"]; hasEncIdx {
		collectOpaqueProtectedFieldSlots(m, "encrypted_index", opaqueTokenEncryptedIndex, trusted, slots)
	}
	if _, hasSig := m["signature"]; hasSig {
		collectSignatureFieldSlots(m, blockType, trusted, slots)
	}
}

func collectSourceSlots(
	m map[string]any,
	walkContent func(parent map[string]any, key string),
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) {
	src, ok := m["source"].(map[string]any)
	if !ok {
		collectStringOrNestedSlots(m, "source", false, trusted, slots)
		return
	}
	srcType := normalizeSourceType(stringField(src, "type"))
	allowStandaloneBase64 := srcType != "text" && srcType != "url" && srcType != "content"
	if _, hasData := src["data"]; hasData {
		collectStringOrNestedSlots(src, "data", allowStandaloneBase64, trusted, slots)
	}
	if _, hasURL := src["url"]; hasURL {
		collectStringOrNestedSlots(src, "url", false, trusted, slots)
	}
	if _, hasContent := src["content"]; hasContent {
		walkContent(src, "content")
	}
	collectKnownEnumFieldSlots(src, "type", isKnownSourceType, trusted, slots)

	extraKeys := make([]string, 0, len(src))
	for k := range src {
		switch {
		case k == "type" || k == "data" || k == "url" || k == "content":
			continue
		case isMediaTypeFieldKey(k):
			collectMediaTypeFieldSlots(src, k, trusted, slots)
		default:
			extraKeys = append(extraKeys, k)
		}
	}
	slices.Sort(extraKeys)
	for _, k := range extraKeys {
		currentKey := k
		collectDeepMapEntry(src, &currentKey, 0, trusted, slots)
	}
}

func collectImageURLSlots(m map[string]any, trusted opaqueTokenChecker, slots *[]textSlot) {
	imgObj, ok := m["image_url"].(map[string]any)
	if !ok {
		collectStringOrNestedSlots(m, "image_url", false, trusted, slots)
		return
	}
	if _, hasURL := imgObj["url"]; hasURL {
		collectStringOrNestedSlots(imgObj, "url", false, trusted, slots)
	}
	collectKnownEnumFieldSlots(imgObj, "detail", isKnownImageDetail, trusted, slots)
	extraKeys := make([]string, 0, len(imgObj))
	for k := range imgObj {
		switch {
		case k == "url" || k == "detail":
			continue
		case isMediaTypeFieldKey(k):
			collectMediaTypeFieldSlots(imgObj, k, trusted, slots)
		default:
			extraKeys = append(extraKeys, k)
		}
	}
	slices.Sort(extraKeys)
	for _, k := range extraKeys {
		currentKey := k
		collectDeepMapEntry(imgObj, &currentKey, 0, trusted, slots)
	}
}

func collectFileObjectSlots(m map[string]any, trusted opaqueTokenChecker, slots *[]textSlot) {
	fileObj, ok := m["file"].(map[string]any)
	if !ok {
		collectStringOrNestedSlots(m, "file", false, trusted, slots)
		return
	}
	for _, fdKey := range []string{"file_data", "fileData", "data", "b64_json", "b64Json"} {
		if _, exists := fileObj[fdKey]; exists {
			collectStringOrNestedSlots(fileObj, fdKey, true, trusted, slots)
		}
	}
	for _, idKey := range []string{"file_id", "fileId"} {
		collectProviderIDFieldSlots(fileObj, idKey, trusted, slots)
	}
	extraKeys := make([]string, 0, len(fileObj))
	for k := range fileObj {
		switch {
		case k == "file_data" || k == "fileData" || k == "data" || k == "b64_json" || k == "b64Json" || k == "file_id" || k == "fileId":
			continue
		case isMediaTypeFieldKey(k):
			collectMediaTypeFieldSlots(fileObj, k, trusted, slots)
		default:
			extraKeys = append(extraKeys, k)
		}
	}
	slices.Sort(extraKeys)
	for _, k := range extraKeys {
		currentKey := k
		collectDeepMapEntry(fileObj, &currentKey, 0, trusted, slots)
	}
}

func collectAudioObjectSlots(m map[string]any, key string, trusted opaqueTokenChecker, slots *[]textSlot) {
	audioObj, ok := m[key].(map[string]any)
	if !ok {
		collectStringOrNestedSlots(m, key, false, trusted, slots)
		return
	}
	if _, hasData := audioObj["data"]; hasData {
		collectStringOrNestedSlots(audioObj, "data", true, trusted, slots)
	}
	if _, hasTranscript := audioObj["transcript"]; hasTranscript {
		collectStringOrNestedSlots(audioObj, "transcript", false, trusted, slots)
	}
	collectProviderIDFieldSlots(audioObj, "id", trusted, slots)
	collectKnownEnumFieldSlots(audioObj, "format", isKnownAudioFormat, trusted, slots)
	extraKeys := make([]string, 0, len(audioObj))
	for k := range audioObj {
		switch k {
		case "data", "transcript", "id", "format":
			continue
		case "expires_at":
			if val, exists := audioObj[k]; exists && val != nil {
				collectReadOnlyNestedSlots(val, trusted, slots)
			}
		default:
			extraKeys = append(extraKeys, k)
		}
	}
	slices.Sort(extraKeys)
	for _, k := range extraKeys {
		appendReadOnlyTextSlot(k, false, slots)
		collectStringOrNestedSlots(audioObj, k, false, trusted, slots)
	}
}

func collectMediaTypeFieldSlots(parent map[string]any, key string, trusted opaqueTokenChecker, slots *[]textSlot) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	raw, isStr := val.(string)
	if !isStr {
		collectReadOnlyNestedSlots(val, trusted, slots)
		return
	}
	if raw == "" || isCanonicalCleanMediaType(raw) {
		return
	}
	appendReadOnlyTextSlot(raw, false, slots)
	if isDataURI(raw) {
		collectDataURIParameterSlots(raw, trusted, slots)
		appendDecodedInspectionSlot(raw, false, trusted, slots)
	}
	// Decode any non-charset MIME parameter values (including malformed headers)
	// so encoded secrets smuggled in media_type/mimeType/content_type parameters
	// are caught in Strict, Standard, and Permissive modes alike.
	collectMediaTypeParametersResilient(raw, trusted, slots)
}

func collectOpaqueProtectedFieldSlots(
	m map[string]any,
	key string,
	kind opaqueTokenKind,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) {
	val, exists := m[key]
	if !exists || val == nil {
		return
	}
	raw, isStr := val.(string)
	if !isStr {
		collectReadOnlyNestedSlots(val, trusted, slots)
		return
	}
	if raw == "" || (trusted != nil && trusted(kind, raw)) {
		return
	}
	appendReadOnlyTextSlot(raw, false, slots)
	appendDecodedInspectionSlot(raw, true, trusted, slots)
}

func collectSignatureFieldSlots(
	m map[string]any,
	blockType string,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) {
	val, exists := m["signature"]
	if !exists || val == nil {
		return
	}
	raw, isStr := val.(string)
	if !isStr {
		collectReadOnlyNestedSlots(val, trusted, slots)
		return
	}
	if raw == "" || (trusted != nil && trusted(opaqueTokenSignature, raw)) {
		return
	}
	if blockType == "thinking" && isCompactBase64Token(raw) {
		appendReadOnlyTextSlot(raw, true, slots)
		if decoded, decOK := decodeBoundedBase64(raw); decOK {
			decodedText := string(decoded)
			structuredOnly := !isValidAuditableTextBytes(decoded)
			appendReadOnlyTextSlot(decodedText, structuredOnly, slots)
		}
		return
	}
	appendReadOnlyTextSlot(raw, false, slots)
	appendDecodedInspectionSlot(raw, true, trusted, slots)
}

func collectStringOrNestedSlots(parent map[string]any, key string, allowStandaloneBase64 bool, trusted opaqueTokenChecker, slots *[]textSlot) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	if _, isStr := val.(string); !isStr {
		collectPromptAllStrings(val, 0, slots, nil, trusted)
		return
	}
	collectStringValueSlots(
		func() string {
			s, _ := parent[key].(string)
			return s
		},
		func(v string) {
			parent[key] = v
		},
		allowStandaloneBase64,
		trusted,
		slots,
	)
}

func collectSliceStringOrNestedSlots(items []any, idx int, allowStandaloneBase64 bool, trusted opaqueTokenChecker, slots *[]textSlot) {
	if idx < 0 || idx >= len(items) || items[idx] == nil {
		return
	}
	if _, isStr := items[idx].(string); !isStr {
		collectPromptAllStrings(items[idx], 0, slots, nil, trusted)
		return
	}
	collectStringValueSlots(
		func() string {
			s, _ := items[idx].(string)
			return s
		},
		func(v string) {
			items[idx] = v
		},
		allowStandaloneBase64,
		trusted,
		slots,
	)
}

func collectStringValueSlots(
	getVal func() string,
	setVal func(string),
	allowStandaloneBase64 bool,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) {
	raw := getVal()
	if raw == "" {
		return
	}
	if payload, verbatim := verbatimPlainDataURIPayload(raw); verbatim {
		*slots = append(*slots, textSlot{
			get: getVal,
			set: setVal,
		})
		collectDataURIParameterSlots(raw, trusted, slots)
		appendStringEncodedInspectionSlotsDepth(payload, 1, trusted, slots)
		if unescaped, changed := unescapeJSONUnicodeEscapes(raw); changed {
			appendReadOnlyTextSlot(unescaped, false, slots)
			appendStringEncodedInspectionSlotsDepth(unescaped, 0, trusted, slots)
		}
		appendNestedJSONReadOnlySlots(payload, 0, trusted, slots)
		return
	}
	decodedText, decodedAuditable, ok := decodeInspectableSlotPayload(raw, allowStandaloneBase64)
	// When raw is a valid base64 or canonical text data-URI payload whose
	// decoded bytes are auditable UTF-8 text, scan the decoded text with full
	// detection (including recursive data: URI, base64, and nested JSON checks)
	// and scan the raw base64 container with structured detectors only so clean
	// base64 text documents do not false-positive on Shannon entropy.
	*slots = append(*slots, textSlot{
		get:            getVal,
		set:            setVal,
		structuredOnly: decodedAuditable,
	})
	if isDataURI(raw) {
		collectDataURIParameterSlots(raw, trusted, slots)
	}
	if ok {
		appendReadOnlyTextSlot(decodedText, false, slots)
		appendDecodedTextInspectionSlots(decodedText, 1, trusted, slots)
		return
	}
	if allowStandaloneBase64 && exceedsStandaloneBase64InspectBudget(raw) && trusted != nil {
		trusted(strictOversizedBase64RecordKind, "oversized_base64")
	}
	if unescaped, changed := unescapeJSONUnicodeEscapes(raw); changed {
		appendReadOnlyTextSlot(unescaped, false, slots)
		appendStringEncodedInspectionSlotsDepth(unescaped, 0, trusted, slots)
	}
	appendStringEncodedInspectionSlotsDepth(raw, 0, trusted, slots)
	appendNestedJSONReadOnlySlots(raw, 0, trusted, slots)
}

func decodeInspectableSlotPayload(raw string, allowStandaloneBase64 bool) (decodedText string, decodedAuditable bool, ok bool) {
	var decoded []byte
	if isDataURI(raw) {
		mt, dec, decOK := decodeDataURI(raw)
		if !decOK {
			return "", false, false
		}
		return string(dec), isAuditableTextMediaType(mt) && isValidAuditableTextBytes(dec), true
	}
	if allowStandaloneBase64 {
		decoded, ok = decodeBoundedBase64(raw)
		if !ok {
			return "", false, false
		}
		return string(decoded), isValidAuditableTextBytes(decoded), true
	}
	return "", false, false
}

func appendDecodedInspectionSlot(raw string, allowStandaloneBase64 bool, trusted opaqueTokenChecker, slots *[]textSlot) {
	if text, _, ok := decodeInspectableSlotPayload(raw, allowStandaloneBase64); ok {
		// This view remains in the outgoing parent field. Unlike discarded
		// duplicate JSON keys it cannot safely use a no-op setter.
		appendReadOnlyTextSlot(text, false, slots)
		appendDecodedTextInspectionSlots(text, 1, trusted, slots)
	}
}

func isDataURI(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	return len(trimmed) >= 5 && equalFoldASCII(trimmed[:5], "data:")
}

// Decode the exact bytes inspected by both the detector and the Strict gate.
// PathUnescape preserves literal '+' characters in RFC 2397 payloads.
func decodeDataURI(raw string) (string, []byte, bool) {
	if !isDataURI(raw) {
		return "", nil, false
	}
	header, payload, found := strings.Cut(strings.TrimSpace(raw)[5:], ",")
	if !found {
		return "", nil, false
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
				return "", nil, false
			}
			encoded = true
		} else {
			if token == "" || !strings.Contains(token, "=") {
				return "", nil, false
			}
			params = append(params, token)
		}
	}
	fullMediaType := mediaType
	if mediaType != "" {
		fullMediaType = strings.Join(params, ";")
		if _, _, err := mime.ParseMediaType(fullMediaType); err != nil {
			return "", nil, false
		}
	}
	unescaped, err := url.PathUnescape(payload)
	if err != nil {
		return "", nil, false
	}
	if encoded {
		decoded, ok := decodeBoundedBase64(unescaped)
		return fullMediaType, decoded, ok
	}
	if len(unescaped) > maxMultimodalBase64InspectBytes {
		return "", nil, false
	}
	return fullMediaType, []byte(unescaped), true
}

func exceedsStandaloneBase64InspectBudget(raw string) bool {
	maxEncoded := base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes)
	if len(raw) <= maxEncoded {
		return false
	}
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
	return nonWS > maxEncoded
}

func decodeBoundedBase64(raw string) ([]byte, bool) {
	compact := strings.Map(func(r rune) rune {
		switch r {
		case ' ', '\t', '\r', '\n':
			return -1
		default:
			return r
		}
	}, raw)
	if len(compact) < 2 || len(compact) > base64.StdEncoding.EncodedLen(maxMultimodalBase64InspectBytes) {
		return nil, false
	}
	for _, enc := range []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	} {
		decoded, err := enc.DecodeString(compact)
		if err == nil && len(decoded) > 0 && len(decoded) <= maxMultimodalBase64InspectBytes {
			return decoded, true
		}
	}
	return nil, false
}

func parseStrictMediaType(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxStrictMediaTypeLen {
		return "", false
	}
	mt, params, err := mime.ParseMediaType(trimmed)
	if err != nil {
		return "", false
	}
	// Reject trailing or empty parameter segments such as "text/plain;".
	if strings.Count(trimmed, ";") != len(params) {
		return "", false
	}
	for k, v := range params {
		if !strings.EqualFold(k, "charset") || !isAllowedTextCharset(v) {
			return "", false
		}
	}
	return strings.ToLower(mt), true
}

func isAuditableTextMediaType(raw string) bool {
	mt, ok := parseStrictMediaType(raw)
	if !ok {
		return false
	}
	return isAllowedAuditableTextBaseType(mt)
}

func isCanonicalCleanMediaType(raw string) bool {
	mt, ok := parseStrictMediaType(raw)
	if !ok {
		return false
	}
	return isAllowedAuditableTextBaseType(mt) || isKnownCanonicalBinaryBaseType(mt)
}

func isAllowedAuditableTextBaseType(mt string) bool {
	switch mt {
	case "text/plain",
		"text/markdown",
		"text/x-markdown",
		"text/csv",
		"text/tab-separated-values",
		"text/html",
		"text/xml",
		"text/css",
		"text/javascript",
		"text/yaml",
		"text/x-yaml",
		"text/x-python",
		"text/x-go",
		"text/x-c",
		"text/x-java",
		"text/x-sh",
		"text/x-shellscript",
		"text/x-diff",
		"text/x-patch",
		"text/x-log",
		"text/calendar",
		"text/vcard",
		"text/rtf",
		"text/vtt",
		"application/json",
		"application/xml",
		"application/yaml",
		"application/x-yaml",
		"application/csv":
		return true
	default:
		return false
	}
}

func isKnownCanonicalBinaryBaseType(mt string) bool {
	switch mt {
	case "application/pdf",
		"application/octet-stream",
		"image/png",
		"image/jpeg",
		"image/gif",
		"image/webp",
		"image/bmp",
		"image/tiff",
		"audio/wav",
		"audio/mpeg",
		"audio/mp3",
		"audio/ogg",
		"audio/webm",
		"audio/mp4",
		"audio/flac":
		return true
	default:
		return false
	}
}

func isAllowedTextCharset(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "utf-8", "utf8", "us-ascii", "ascii",
		"utf-16", "utf-16be", "utf-16le",
		"utf-32", "utf-32be", "utf-32le",
		"iso-8859-1", "iso-8859-2", "iso-8859-3", "iso-8859-4",
		"iso-8859-5", "iso-8859-6", "iso-8859-7", "iso-8859-8",
		"iso-8859-9", "iso-8859-10", "iso-8859-13", "iso-8859-14",
		"iso-8859-15", "iso-8859-16", "latin1", "latin-1",
		"windows-1250", "windows-1251", "windows-1252", "windows-1253",
		"windows-1254", "windows-1255", "windows-1256", "windows-1257", "windows-1258",
		"cp1250", "cp1251", "cp1252", "cp1253", "cp1254", "cp1255", "cp1256", "cp1257", "cp1258",
		"gbk", "gb2312", "gb18030", "big5",
		"shift_jis", "shift-jis", "euc-jp", "euc-kr", "koi8-r", "koi8-u":
		return true
	default:
		return false
	}
}

func isCompactBase64Token(raw string) bool {
	if raw == "" {
		return false
	}
	padCount := 0
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c == '=' {
			padCount++
			if padCount > 2 {
				return false
			}
			continue
		}
		if padCount > 0 {
			return false
		}
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '+' || c == '/' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

func isValidAuditableTextBytes(b []byte) bool {
	return bytes.IndexByte(b, 0) < 0 && utf8.Valid(b) && strings.HasPrefix(http.DetectContentType(b), "text/")
}

// findOpaqueMultimodalField checks whether doc contains an opaque multimodal or
// untrusted provider-opaque reasoning payload that cannot be statically audited
// as text in Strict privacy mode.
func findOpaqueMultimodalField(doc map[string]any, _ WireProtocol, trusted opaqueTokenChecker) (string, bool) {
	if field, opaque := findOpaqueMultimodalFieldDeep(doc, trusted); opaque {
		return field, true
	}
	return findStrictOpaqueDataURI(doc, trusted)
}

func isOpaqueImageURLValue(v any) bool {
	var rawURL string
	switch typed := v.(type) {
	case string:
		rawURL = typed
	case map[string]any:
		rawURL, _ = typed["url"].(string)
	default:
		return true
	}
	mt, decoded, ok := decodeDataURI(rawURL)
	return !ok || !isAuditableTextMediaType(mt) || !isValidAuditableTextBytes(decoded) || stringHasStrictOpaqueDataURI(string(decoded))
}

func isOpaqueFileDataValue(v any) bool {
	raw, ok := v.(string)
	if !ok {
		return true
	}
	if isDataURI(raw) {
		mt, decoded, ok := decodeDataURI(raw)
		return !ok || !isAuditableTextMediaType(mt) || !isValidAuditableTextBytes(decoded) || stringHasStrictOpaqueDataURI(string(decoded))
	}
	// Bare file_data must decode completely within the inspection budget.
	decoded, ok := decodeBoundedBase64(raw)
	return !ok || !isValidAuditableTextBytes(decoded) || stringHasStrictOpaqueDataURI(string(decoded))
}

func stringField(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return s
}
