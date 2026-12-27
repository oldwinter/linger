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

const maxMultimodalBase64InspectBytes = 2 << 20

// collectContentMultimodalSlots extracts inspectable text slots (and decoded
// base64 inspection views) from multimodal content fields such as Anthropic
// document.source, OpenAI image_url, input_file.file_data, file, url, and audio.
func collectContentMultimodalSlots(
	m map[string]any,
	walkContent func(parent map[string]any, key string),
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
	if audioObj, ok := m["audio"].(map[string]any); ok {
		if _, hasData := audioObj["data"]; hasData {
			collectStringOrNestedSlots(audioObj, "data", true, slots)
		}
	}
	if inputAudioObj, ok := m["input_audio"].(map[string]any); ok {
		collectStringOrNestedSlots(inputAudioObj, "data", true, slots)
		collectStringOrNestedSlots(inputAudioObj, "transcript", false, slots)
	}
	if _, hasData := m["data"]; hasData {
		blockType, _ := m["type"].(string)
		if blockType != "redacted_thinking" {
			collectStringOrNestedSlots(m, "data", true, slots)
		}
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
	srcType, _ := src["type"].(string)
	if _, hasData := src["data"]; hasData {
		collectStringOrNestedSlots(src, "data", srcType == "base64", slots)
	}
	if _, hasURL := src["url"]; hasURL {
		collectStringOrNestedSlots(src, "url", false, slots)
	}
	if _, hasContent := src["content"]; hasContent {
		walkContent(src, "content")
	}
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
	extraKeys := make([]string, 0, len(imgObj))
	for k := range imgObj {
		if k == "url" || k == "detail" {
			continue
		}
		extraKeys = append(extraKeys, k)
	}
	slices.Sort(extraKeys)
	for _, k := range extraKeys {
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
	extraKeys := make([]string, 0, len(fileObj))
	for k := range fileObj {
		if k == "file_data" {
			continue
		}
		extraKeys = append(extraKeys, k)
	}
	slices.Sort(extraKeys)
	for _, k := range extraKeys {
		collectStringOrNestedSlots(fileObj, k, false, slots)
	}
}

func collectStringOrNestedSlots(parent map[string]any, key string, allowStandaloneBase64 bool, slots *[]textSlot) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	raw, isStr := val.(string)
	if !isStr {
		collectPromptAllStrings(val, 0, slots, nil)
		return
	}
	if raw == "" {
		return
	}
	*slots = append(*slots, textSlot{
		get: func() string {
			s, _ := parent[key].(string)
			return s
		},
		set: func(v string) {
			parent[key] = v
		},
	})
	appendDecodedInspectionSlot(raw, allowStandaloneBase64, slots)
}

// collectTopLevelMCPToolSlots inspects OpenAI Responses-style top-level MCP
// tool entries (tools[i].type == "mcp") without disturbing ordinary function
// tool JSON schemas.
func collectTopLevelMCPToolSlots(doc map[string]any, slots *[]textSlot) {
	tools, ok := doc["tools"].([]any)
	if !ok {
		return
	}
	for _, item := range tools {
		toolObj, ok := item.(map[string]any)
		if !ok {
			continue
		}
		toolType, _ := toolObj["type"].(string)
		if !strings.EqualFold(strings.TrimSpace(toolType), "mcp") {
			continue
		}
		collectPromptAllStrings(toolObj, 0, slots, nil)
	}
}

func appendDecodedInspectionSlot(raw string, allowStandaloneBase64 bool, slots *[]textSlot) {
	var decoded []byte
	var ok bool
	if isDataURI(raw) {
		_, decoded, ok = decodeDataURI(raw)
	} else if allowStandaloneBase64 {
		decoded, ok = decodeBoundedBase64(raw)
	}
	if ok {
		// This view remains in the outgoing parent field. Unlike discarded
		// duplicate JSON keys it cannot safely use a no-op setter.
		text := string(decoded)
		*slots = append(*slots, textSlot{get: func() string { return text }})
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
	if mediaType != "" {
		if _, _, err := mime.ParseMediaType(strings.Join(params, ";")); err != nil {
			return "", nil, false
		}
	}
	unescaped, err := url.PathUnescape(payload)
	if err != nil {
		return "", nil, false
	}
	if encoded {
		decoded, ok := decodeBoundedBase64(unescaped)
		return mediaType, decoded, ok
	}
	if len(unescaped) > maxMultimodalBase64InspectBytes {
		return "", nil, false
	}
	return mediaType, []byte(unescaped), true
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

func isAuditableTextMediaType(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	mt, _, err := mime.ParseMediaType(trimmed)
	if err != nil {
		mt = strings.ToLower(trimmed)
	} else {
		mt = strings.ToLower(mt)
	}
	if strings.HasPrefix(mt, "text/") {
		return true
	}
	switch mt {
	case "application/json", "application/xml", "application/yaml", "application/x-yaml", "application/csv":
		return true
	default:
		return false
	}
}

func isValidAuditableTextBytes(b []byte) bool {
	return bytes.IndexByte(b, 0) < 0 && utf8.Valid(b) && strings.HasPrefix(http.DetectContentType(b), "text/")
}

// findOpaqueMultimodalField checks whether doc contains an opaque multimodal
// payload (binary image/PDF/audio, remote image/file reference, or file_id)
// that cannot be statically audited as text in Strict privacy mode.
func findOpaqueMultimodalField(doc map[string]any, proto WireProtocol) (string, bool) {
	switch proto {
	case ProtocolOpenAIChat, ProtocolAnthropicMessages:
		if field, opaque := scanOpaqueMultimodalValue(doc["messages"]); opaque {
			return field, true
		}
		if proto == ProtocolAnthropicMessages {
			if field, opaque := scanOpaqueMultimodalValue(doc["system"]); opaque {
				return field, true
			}
		}
	case ProtocolOpenAIResponses:
		if field, opaque := scanOpaqueMultimodalValue(doc["input"]); opaque {
			return field, true
		}
	}
	return "", false
}

func scanOpaqueMultimodalValue(v any) (string, bool) {
	switch typed := v.(type) {
	case []any:
		for _, item := range typed {
			if field, opaque := scanOpaqueMultimodalValue(item); opaque {
				return field, true
			}
		}
	case map[string]any:
		if field, opaque := checkContentObjectOpaqueMultimodal(typed); opaque {
			return field, true
		}
		for _, key := range []string{"content", "output", "input"} {
			if sub, exists := typed[key]; exists {
				if field, opaque := scanOpaqueMultimodalValue(sub); opaque {
					return field, true
				}
			}
		}
	}
	return "", false
}

func checkContentObjectOpaqueMultimodal(m map[string]any) (string, bool) {
	blockType, _ := m["type"].(string)
	lowerType := strings.ToLower(strings.TrimSpace(blockType))

	if imgVal, hasImg := m["image_url"]; hasImg || lowerType == "image_url" || lowerType == "input_image" {
		if isOpaqueImageURLValue(imgVal) {
			return "image_url", true
		}
	}
	if srcVal, hasSrc := m["source"]; hasSrc {
		if field, opaque := checkOpaqueSource(srcVal); opaque {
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
		if data, _ := audioObj["data"].(string); strings.TrimSpace(data) != "" {
			return "audio.data", true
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

func checkOpaqueSource(v any) (string, bool) {
	src, ok := v.(map[string]any)
	if !ok {
		return "document.source", true
	}
	srcType := strings.ToLower(strings.TrimSpace(stringField(src, "type")))
	switch srcType {
	case "text":
		return "", false
	case "content":
		return scanOpaqueMultimodalValue(src["content"])
	case "base64":
		mt := stringField(src, "media_type")
		if mt == "" {
			mt = stringField(src, "mime_type")
		}
		if !isAuditableTextMediaType(mt) {
			return "document.source", true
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
