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
		collectSourceSlots(m, walkContent, slots)
	}
	if _, hasImageURL := m["image_url"]; hasImageURL {
		collectImageURLSlots(m, slots)
	}
	if _, hasFileData := m["file_data"]; hasFileData {
		collectStringOrNestedSlots(m, "file_data", true, slots)
	}
	if _, hasFile := m["file"]; hasFile {
		collectFileObjectSlots(m, slots)
	}
	if _, hasURL := m["url"]; hasURL {
		collectStringOrNestedSlots(m, "url", false, slots)
	}
	if _, hasFileURL := m["file_url"]; hasFileURL {
		collectStringOrNestedSlots(m, "file_url", false, slots)
	}
	if _, hasAudio := m["audio"]; hasAudio {
		collectAudioObjectSlots(m, "audio", slots)
	}
	if _, hasInputAudio := m["input_audio"]; hasInputAudio {
		collectAudioObjectSlots(m, "input_audio", slots)
	}
	collectMediaTypeFieldSlots(m, "media_type", slots)
	collectMediaTypeFieldSlots(m, "mime_type", slots)

	blockType := normalizeSourceType(stringField(m, "type"))
	if _, hasData := m["data"]; hasData {
		if blockType == "redacted_thinking" {
			collectOpaqueProtectedFieldSlots(m, "data", opaqueTokenRedactedThinking, trusted, slots)
		} else {
			collectStringOrNestedSlots(m, "data", true, slots)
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
	slots *[]textSlot,
) {
	src, ok := m["source"].(map[string]any)
	if !ok {
		collectStringOrNestedSlots(m, "source", false, slots)
		return
	}
	srcType := normalizeSourceType(stringField(src, "type"))
	allowStandaloneBase64 := srcType != "text" && srcType != "url" && srcType != "content"
	if _, hasData := src["data"]; hasData {
		collectStringOrNestedSlots(src, "data", allowStandaloneBase64, slots)
	}
	if _, hasURL := src["url"]; hasURL {
		collectStringOrNestedSlots(src, "url", false, slots)
	}
	if _, hasContent := src["content"]; hasContent {
		walkContent(src, "content")
	}
	collectKnownEnumFieldSlots(src, "type", isKnownSourceType, slots)
	collectMediaTypeFieldSlots(src, "media_type", slots)
	collectMediaTypeFieldSlots(src, "mime_type", slots)

	extraKeys := make([]string, 0, len(src))
	for k := range src {
		switch k {
		case "type", "media_type", "mime_type", "data", "url", "content":
			continue
		default:
			extraKeys = append(extraKeys, k)
		}
	}
	slices.Sort(extraKeys)
	for _, k := range extraKeys {
		appendReadOnlyTextSlot(k, false, slots)
		collectStringOrNestedSlots(src, k, false, slots)
	}
}

func collectImageURLSlots(m map[string]any, slots *[]textSlot) {
	imgObj, ok := m["image_url"].(map[string]any)
	if !ok {
		collectStringOrNestedSlots(m, "image_url", false, slots)
		return
	}
	if _, hasURL := imgObj["url"]; hasURL {
		collectStringOrNestedSlots(imgObj, "url", false, slots)
	}
	collectKnownEnumFieldSlots(imgObj, "detail", isKnownImageDetail, slots)
	extraKeys := make([]string, 0, len(imgObj))
	for k := range imgObj {
		if k == "url" || k == "detail" {
			continue
		}
		extraKeys = append(extraKeys, k)
	}
	slices.Sort(extraKeys)
	for _, k := range extraKeys {
		appendReadOnlyTextSlot(k, false, slots)
		collectStringOrNestedSlots(imgObj, k, false, slots)
	}
}

func collectFileObjectSlots(m map[string]any, slots *[]textSlot) {
	fileObj, ok := m["file"].(map[string]any)
	if !ok {
		collectStringOrNestedSlots(m, "file", false, slots)
		return
	}
	if _, hasData := fileObj["file_data"]; hasData {
		collectStringOrNestedSlots(fileObj, "file_data", true, slots)
	}
	collectProviderIDFieldSlots(fileObj, "file_id", slots)
	extraKeys := make([]string, 0, len(fileObj))
	for k := range fileObj {
		if k == "file_data" || k == "file_id" {
			continue
		}
		extraKeys = append(extraKeys, k)
	}
	slices.Sort(extraKeys)
	for _, k := range extraKeys {
		appendReadOnlyTextSlot(k, false, slots)
		collectStringOrNestedSlots(fileObj, k, false, slots)
	}
}

func collectAudioObjectSlots(m map[string]any, key string, slots *[]textSlot) {
	audioObj, ok := m[key].(map[string]any)
	if !ok {
		collectStringOrNestedSlots(m, key, false, slots)
		return
	}
	if _, hasData := audioObj["data"]; hasData {
		collectStringOrNestedSlots(audioObj, "data", true, slots)
	}
	if _, hasTranscript := audioObj["transcript"]; hasTranscript {
		collectStringOrNestedSlots(audioObj, "transcript", false, slots)
	}
	collectProviderIDFieldSlots(audioObj, "id", slots)
	collectKnownEnumFieldSlots(audioObj, "format", isKnownAudioFormat, slots)
	extraKeys := make([]string, 0, len(audioObj))
	for k := range audioObj {
		switch k {
		case "data", "transcript", "id", "format":
			continue
		case "expires_at":
			if val, exists := audioObj[k]; exists && val != nil {
				collectReadOnlyNestedSlots(val, slots)
			}
		default:
			extraKeys = append(extraKeys, k)
		}
	}
	slices.Sort(extraKeys)
	for _, k := range extraKeys {
		appendReadOnlyTextSlot(k, false, slots)
		collectStringOrNestedSlots(audioObj, k, false, slots)
	}
}

func collectMediaTypeFieldSlots(parent map[string]any, key string, slots *[]textSlot) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	raw, isStr := val.(string)
	if !isStr {
		collectReadOnlyNestedSlots(val, slots)
		return
	}
	if raw == "" || isCanonicalCleanMediaType(raw) {
		return
	}
	appendReadOnlyTextSlot(raw, false, slots)
	if isDataURI(raw) {
		appendDecodedInspectionSlot(raw, false, slots)
	}
	// Decode any non-charset MIME parameter values as standalone base64 so
	// encoded secrets smuggled in media_type/mime_type parameters are caught in
	// non-strict modes as well.
	if _, params, err := mime.ParseMediaType(strings.TrimSpace(raw)); err == nil && len(params) > 0 {
		keys := make([]string, 0, len(params))
		for k := range params {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			if strings.EqualFold(k, "charset") && isAllowedTextCharset(params[k]) {
				continue
			}
			appendReadOnlyTextSlot(k, false, slots)
			appendReadOnlyTextSlot(params[k], false, slots)
			appendDecodedInspectionSlot(params[k], true, slots)
		}
	}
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
		collectReadOnlyNestedSlots(val, slots)
		return
	}
	if raw == "" || (trusted != nil && trusted(kind, raw)) {
		return
	}
	appendReadOnlyTextSlot(raw, false, slots)
	appendDecodedInspectionSlot(raw, true, slots)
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
		collectReadOnlyNestedSlots(val, slots)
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
	appendDecodedInspectionSlot(raw, true, slots)
}

func collectStringOrNestedSlots(parent map[string]any, key string, allowStandaloneBase64 bool, slots *[]textSlot) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	if _, isStr := val.(string); !isStr {
		collectPromptAllStrings(val, 0, slots, nil)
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
		slots,
	)
}

func collectSliceStringOrNestedSlots(items []any, idx int, allowStandaloneBase64 bool, slots *[]textSlot) {
	if idx < 0 || idx >= len(items) || items[idx] == nil {
		return
	}
	if _, isStr := items[idx].(string); !isStr {
		collectPromptAllStrings(items[idx], 0, slots, nil)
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
		slots,
	)
}

func collectStringValueSlots(
	getVal func() string,
	setVal func(string),
	allowStandaloneBase64 bool,
	slots *[]textSlot,
) {
	raw := getVal()
	if raw == "" {
		return
	}
	decodedText, decodedAuditable, ok := decodeInspectableSlotPayload(raw, allowStandaloneBase64)
	// When raw is a valid base64 or canonical text data-URI payload whose
	// decoded bytes are auditable UTF-8 text, scan the decoded text with full
	// detection and scan the raw base64 container with structured detectors
	// only so clean base64 text documents do not false-positive on Shannon
	// entropy.
	*slots = append(*slots, textSlot{
		get:            getVal,
		set:            setVal,
		structuredOnly: decodedAuditable,
	})
	if ok {
		appendReadOnlyTextSlot(decodedText, false, slots)
		return
	}
	if unescaped, changed := unescapeJSONUnicodeEscapes(raw); changed {
		appendReadOnlyTextSlot(unescaped, false, slots)
	}
	if looksLikeJSONContainerOrString(raw) {
		harvestEmbeddedStringSecrets(raw, 1, func(s string) {
			appendReadOnlyTextSlot(s, false, slots)
		})
	}
}

// collectTopLevelMCPToolSlots inspects OpenAI Responses-style top-level MCP
// tool entries (tools[i].type == "mcp") and any schema-mismatched non-object
// tools entries without disturbing ordinary function tool JSON schemas.
func collectTopLevelMCPToolSlots(doc map[string]any, slots *[]textSlot) {
	toolsVal, hasTools := doc["tools"]
	if !hasTools || toolsVal == nil {
		return
	}
	tools, ok := toolsVal.([]any)
	if !ok {
		collectStringOrNestedSlots(doc, "tools", false, slots)
		return
	}
	for i, item := range tools {
		toolObj, ok := item.(map[string]any)
		if !ok {
			collectSliceStringOrNestedSlots(tools, i, false, slots)
			continue
		}
		if normalizeSourceType(stringField(toolObj, "type")) != "mcp" {
			continue
		}
		collectPromptAllStrings(toolObj, 0, slots, nil)
	}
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

func appendDecodedInspectionSlot(raw string, allowStandaloneBase64 bool, slots *[]textSlot) {
	if text, _, ok := decodeInspectableSlotPayload(raw, allowStandaloneBase64); ok {
		// This view remains in the outgoing parent field. Unlike discarded
		// duplicate JSON keys it cannot safely use a no-op setter.
		appendReadOnlyTextSlot(text, false, slots)
	}
}

func isDataURI(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	return len(trimmed) >= 5 && strings.EqualFold(trimmed[:5], "data:")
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
	encoded := strings.EqualFold(mediaType, "base64")
	if encoded {
		mediaType = ""
	}
	params := []string{mediaType}
	for _, part := range parts[1:] {
		token := strings.TrimSpace(part)
		if strings.EqualFold(token, "base64") {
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
func findOpaqueMultimodalField(doc map[string]any, proto WireProtocol, trusted opaqueTokenChecker) (string, bool) {
	switch proto {
	case ProtocolOpenAIChat, ProtocolAnthropicMessages:
		if field, opaque := scanOpaqueMultimodalValue(doc["messages"], trusted); opaque {
			return field, true
		}
		if proto == ProtocolAnthropicMessages {
			if field, opaque := scanOpaqueMultimodalValue(doc["system"], trusted); opaque {
				return field, true
			}
		}
	case ProtocolOpenAIResponses:
		if field, opaque := scanOpaqueMultimodalValue(doc["input"], trusted); opaque {
			return field, true
		}
		if field, opaque := scanOpaqueMultimodalValue(doc["instructions"], trusted); opaque {
			return field, true
		}
	}
	return "", false
}

func scanOpaqueMultimodalValue(v any, trusted opaqueTokenChecker) (string, bool) {
	switch typed := v.(type) {
	case []any:
		for _, item := range typed {
			if field, opaque := scanOpaqueMultimodalValue(item, trusted); opaque {
				return field, true
			}
		}
	case map[string]any:
		if field, opaque := checkContentObjectOpaqueMultimodal(typed, trusted); opaque {
			return field, true
		}
		for _, key := range contentObjectNestedKeys {
			if sub, exists := typed[key]; exists {
				if field, opaque := scanOpaqueMultimodalValue(sub, trusted); opaque {
					return field, true
				}
			}
		}
		for _, key := range []string{"input", "text"} {
			if sub, exists := typed[key]; exists {
				if field, opaque := scanOpaqueMultimodalValue(sub, trusted); opaque {
					return field, true
				}
			}
		}
	}
	return "", false
}

func checkContentObjectOpaqueMultimodal(m map[string]any, trusted opaqueTokenChecker) (string, bool) {
	lowerType := normalizeSourceType(stringField(m, "type"))

	if field, opaque := checkOptionalMediaTypes(m, ""); opaque {
		return field, true
	}
	if lowerType == "redacted_thinking" {
		if dataVal, hasData := m["data"]; hasData && dataVal != nil {
			dataStr, isStr := dataVal.(string)
			if !isStr || (strings.TrimSpace(dataStr) != "" && (trusted == nil || !trusted(opaqueTokenRedactedThinking, dataStr))) {
				return "redacted_thinking.data", true
			}
		}
	}
	if encVal, hasEnc := m["encrypted_content"]; hasEnc && encVal != nil {
		encStr, isStr := encVal.(string)
		if !isStr || (strings.TrimSpace(encStr) != "" && (trusted == nil || !trusted(opaqueTokenEncryptedContent, encStr))) {
			return "encrypted_content", true
		}
	}
	if encIdxVal, hasEncIdx := m["encrypted_index"]; hasEncIdx && encIdxVal != nil {
		encIdxStr, isStr := encIdxVal.(string)
		if !isStr || (strings.TrimSpace(encIdxStr) != "" && (trusted == nil || !trusted(opaqueTokenEncryptedIndex, encIdxStr))) {
			return "encrypted_index", true
		}
	}
	if sigVal, hasSig := m["signature"]; hasSig && sigVal != nil {
		sigStr, isStr := sigVal.(string)
		if !isStr || (strings.TrimSpace(sigStr) != "" && (trusted == nil || !trusted(opaqueTokenSignature, sigStr))) {
			return "signature", true
		}
	}
	if imgVal, hasImg := m["image_url"]; hasImg || lowerType == "image_url" || lowerType == "input_image" {
		if isOpaqueImageURLValue(imgVal) {
			return "image_url", true
		}
	}
	if srcVal, hasSrc := m["source"]; hasSrc {
		if field, opaque := checkOpaqueSource(srcVal, trusted); opaque {
			return field, true
		}
	}
	if fdVal, hasFD := m["file_data"]; hasFD {
		if isOpaqueFileDataValue(fdVal) {
			return "input_file.file_data", true
		}
	}
	if fileVal, hasFile := m["file"]; hasFile {
		if field, opaque := checkOpaqueFileObject(fileVal); opaque {
			return field, true
		}
	}
	if lowerType == "input_file" || lowerType == "file" {
		if fid, _ := m["file_id"].(string); strings.TrimSpace(fid) != "" {
			return "input_file.file_id", true
		}
		if furl, _ := m["file_url"].(string); strings.TrimSpace(furl) != "" {
			return "input_file.file_url", true
		}
	}
	if _, hasInputAudio := m["input_audio"]; hasInputAudio || lowerType == "input_audio" {
		return "input_audio", true
	}
	if audioObj, ok := m["audio"].(map[string]any); ok {
		if dataVal, hasData := audioObj["data"]; hasData && dataVal != nil {
			dataStr, isStr := dataVal.(string)
			if !isStr || strings.TrimSpace(dataStr) != "" {
				return "audio.data", true
			}
		}
	}
	return "", false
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
	return !ok || !isAuditableTextMediaType(mt) || !isValidAuditableTextBytes(decoded)
}

func checkOptionalMediaTypes(obj map[string]any, prefix string) (string, bool) {
	for _, key := range []string{"media_type", "mime_type"} {
		val, exists := obj[key]
		if !exists || val == nil {
			continue
		}
		mt, isStr := val.(string)
		if !isStr || (strings.TrimSpace(mt) != "" && !isAuditableTextMediaType(mt)) {
			return prefix + key, true
		}
	}
	return "", false
}

func checkRequiredBase64SourceMediaTypes(src map[string]any) (string, bool) {
	hasAny := false
	for _, key := range []string{"media_type", "mime_type"} {
		val, exists := src[key]
		if !exists || val == nil {
			continue
		}
		mt, isStr := val.(string)
		if !isStr {
			return "document.source." + key, true
		}
		if strings.TrimSpace(mt) != "" {
			hasAny = true
			if !isAuditableTextMediaType(mt) {
				return "document.source." + key, true
			}
		}
	}
	if !hasAny {
		return "document.source", true
	}
	return "", false
}

func checkOpaqueSource(v any, trusted opaqueTokenChecker) (string, bool) {
	src, ok := v.(map[string]any)
	if !ok {
		return "document.source", true
	}
	srcType := normalizeSourceType(stringField(src, "type"))
	switch srcType {
	case "text":
		if field, opaque := checkOptionalMediaTypes(src, "document.source."); opaque {
			return field, true
		}
		return "", false
	case "content":
		if field, opaque := checkOptionalMediaTypes(src, "document.source."); opaque {
			return field, true
		}
		return scanOpaqueMultimodalValue(src["content"], trusted)
	case "base64":
		if field, opaque := checkRequiredBase64SourceMediaTypes(src); opaque {
			return field, true
		}
		dataStr := stringField(src, "data")
		decoded, decOK := decodeBoundedBase64(dataStr)
		if !decOK || !isValidAuditableTextBytes(decoded) {
			return "document.source", true
		}
		return "", false
	default:
		return "document.source", true
	}
}

func checkOpaqueFileObject(v any) (string, bool) {
	fileObj, ok := v.(map[string]any)
	if !ok {
		return "file", true
	}
	if fid := strings.TrimSpace(stringField(fileObj, "file_id")); fid != "" {
		return "file.file_id", true
	}
	if furl := strings.TrimSpace(stringField(fileObj, "file_url")); furl != "" {
		return "file.file_url", true
	}
	if fdVal, hasFD := fileObj["file_data"]; hasFD && isOpaqueFileDataValue(fdVal) {
		return "file.file_data", true
	}
	return "", false
}

func isOpaqueFileDataValue(v any) bool {
	raw, ok := v.(string)
	if !ok {
		return true
	}
	if isDataURI(raw) {
		mt, decoded, ok := decodeDataURI(raw)
		return !ok || !isAuditableTextMediaType(mt) || !isValidAuditableTextBytes(decoded)
	}
	// Bare file_data must decode completely within the inspection budget.
	decoded, ok := decodeBoundedBase64(raw)
	return !ok || !isValidAuditableTextBytes(decoded)
}

func stringField(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return s
}
