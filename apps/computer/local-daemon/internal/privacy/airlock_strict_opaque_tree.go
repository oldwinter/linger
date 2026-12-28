package privacy

import (
	"slices"
	"strings"
)

// findOpaqueMultimodalFieldDeep traverses the entire JSON request document
// recursively in Strict mode so opaque multimodal blocks, non-canonical media
// types, Gemini inlineData/thoughtSignature fields, malformed file_id/url
// shapes, and unverified provider-opaque tokens cannot hide in any top-level
// or nested field.
func findOpaqueMultimodalFieldDeep(doc map[string]any, trusted opaqueTokenChecker) (string, bool) {
	if doc == nil {
		return "", false
	}
	return scanOpaqueTreeValue(doc, trusted, 0, false)
}

func scanOpaqueTreeValue(v any, trusted opaqueTokenChecker, depth int, inSchemaBranch bool) (string, bool) {
	if depth > maxStrictJSONDepth {
		return "nesting_depth_exceeded", true
	}
	switch typed := v.(type) {
	case []any:
		for _, item := range typed {
			if field, opaque := scanOpaqueTreeValue(item, trusted, depth+1, inSchemaBranch); opaque {
				return field, true
			}
		}
	case map[string]any:
		if field, opaque := checkObjectOpaqueMultimodalDeep(typed, trusted, depth, inSchemaBranch); opaque {
			return field, true
		}
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			sub := typed[k]
			nextSchemaBranch := inSchemaBranch || (depth == 0 && isTopLevelSchemaContainerKey(k))
			if nextSchemaBranch && isJSONSchemaDictKey(k) {
				if dictMap, isMap := sub.(map[string]any); isMap {
					if field, opaque := scanJSONSchemaPropertyDict(dictMap, trusted, depth+1); opaque {
						return field, true
					}
					continue
				}
			}
			if field, opaque := scanOpaqueTreeValue(sub, trusted, depth+1, nextSchemaBranch); opaque {
				return field, true
			}
		}
	}
	return "", false
}

func isTopLevelSchemaContainerKey(key string) bool {
	switch key {
	case "tools", "functions", "response_format", "text", "output_config":
		return true
	default:
		return false
	}
}

func isJSONSchemaDictKey(key string) bool {
	switch key {
	case "properties", "$defs", "definitions", "patternProperties":
		return true
	default:
		return false
	}
}

// scanJSONSchemaPropertyDict inspects a JSON Schema properties/$defs map
// without misinterpreting benign parameter names (such as a tool parameter
// named "image_url", "file_id", "mime_type", or "signature") as multimodal
// containers, while still failing closed if any entry is not a schema object
// or contains a nested opaque multimodal/token payload.
func scanJSONSchemaPropertyDict(dict map[string]any, trusted opaqueTokenChecker, depth int) (string, bool) {
	if depth > maxStrictJSONDepth {
		return "nesting_depth_exceeded", true
	}
	keys := make([]string, 0, len(dict))
	for k := range dict {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for _, k := range keys {
		val := dict[k]
		if !isLikelyJSONSchemaNode(val) {
			if field, opaque := checkObjectOpaqueMultimodalDeep(map[string]any{k: val}, trusted, depth, false); opaque {
				return field, true
			}
		}
		if field, opaque := scanOpaqueTreeValue(val, trusted, depth+1, true); opaque {
			return field, true
		}
	}
	return "", false
}

func isLikelyJSONSchemaNode(v any) bool {
	obj, ok := v.(map[string]any)
	if !ok {
		return false
	}
	if t, hasType := obj["type"]; hasType {
		switch typed := t.(type) {
		case string:
			return isJSONSchemaPrimitiveType(typed)
		case []any:
			if len(typed) == 0 {
				return false
			}
			for _, elem := range typed {
				s, isStr := elem.(string)
				if !isStr || !isJSONSchemaPrimitiveType(s) {
					return false
				}
			}
			return true
		default:
			return false
		}
	}
	for _, kw := range []string{"$ref", "anyOf", "oneOf", "allOf", "enum", "const", "not", "properties"} {
		if _, exists := obj[kw]; exists {
			return true
		}
	}
	return false
}

func isJSONSchemaPrimitiveType(t string) bool {
	switch strings.ToLower(strings.TrimSpace(t)) {
	case "string", "number", "integer", "boolean", "array", "object", "null":
		return true
	default:
		return false
	}
}

func checkObjectOpaqueMultimodalDeep(
	m map[string]any,
	trusted opaqueTokenChecker,
	depth int,
	inSchemaBranch bool,
) (string, bool) {
	lowerType := normalizeSourceType(stringField(m, "type"))

	if field, opaque := checkAllMediaTypeFields(m, ""); opaque {
		return field, true
	}
	if field, opaque := checkOpaqueTokensOnMap(m, lowerType, trusted); opaque {
		return field, true
	}
	if imgVal, hasImg := m["image_url"]; hasImg || lowerType == "image_url" || lowerType == "input_image" {
		if field, opaque := checkOpaqueImageURLDeep(imgVal); opaque {
			return field, true
		}
	}
	if srcVal, hasSrc := m["source"]; hasSrc {
		if field, opaque := checkOpaqueSourceDeep(srcVal, trusted, depth+1, inSchemaBranch); opaque {
			return field, true
		}
	}
	for _, inlineKey := range []string{"inlineData", "inline_data"} {
		if val, exists := m[inlineKey]; exists && val != nil {
			if field, opaque := checkOpaqueInlineData(val, inlineKey); opaque {
				return field, true
			}
		}
	}
	for _, fdKey := range []string{"file_data", "fileData", "b64_json"} {
		if val, exists := m[fdKey]; exists && val != nil {
			if isOpaqueFileDataValue(val) {
				return fdKey, true
			}
		}
	}
	for _, urlKey := range []string{"url", "file_url", "fileUrl"} {
		if s, ok := m[urlKey].(string); ok && isDataURI(s) && isOpaqueFileDataValue(s) {
			return urlKey, true
		}
	}
	for _, uriKey := range []string{"file_uri", "fileUri"} {
		if isPresentNonEmptyOrNonString(m, uriKey) {
			return uriKey, true
		}
	}
	if fileVal, hasFile := m["file"]; hasFile && fileVal != nil {
		if field, opaque := checkOpaqueFileObjectDeep(fileVal); opaque {
			return field, true
		}
	}
	for _, fidKey := range []string{"file_id", "fileId"} {
		if fidVal, hasFID := m[fidKey]; hasFID && fidVal != nil {
			if _, isStr := fidVal.(string); !isStr {
				return fidKey, true
			}
		}
	}
	if field, opaque := checkMultimodalBlockByType(m, lowerType); opaque {
		return field, true
	}
	if _, hasInputAudio := m["input_audio"]; hasInputAudio || lowerType == "input_audio" {
		return "input_audio", true
	}
	if audioVal, hasAudio := m["audio"]; hasAudio && audioVal != nil {
		if field, opaque := checkOpaqueAudioObject(audioVal); opaque {
			return field, true
		}
	}
	return "", false
}

func checkOpaqueTokensOnMap(m map[string]any, lowerType string, trusted opaqueTokenChecker) (string, bool) {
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
	for k, val := range m {
		if !isThoughtSignatureFieldKey(k) || val == nil {
			continue
		}
		sigStr, isStr := val.(string)
		if !isStr || (strings.TrimSpace(sigStr) != "" && (trusted == nil || !trusted(opaqueTokenThoughtSignature, sigStr))) {
			return "thought_signature", true
		}
	}
	return "", false
}

func checkMultimodalBlockByType(m map[string]any, lowerType string) (string, bool) {
	switch lowerType {
	case "input_file", "file":
		for _, k := range []string{"file_id", "fileId", "file_url", "fileUrl", "url"} {
			if isPresentNonEmptyOrNonString(m, k) {
				return lowerType + "." + k, true
			}
		}
		for _, k := range []string{"file_data", "data", "b64_json"} {
			if val, exists := m[k]; exists && val != nil && isOpaqueFileDataValue(val) {
				return lowerType + "." + k, true
			}
		}
	case "image", "input_image", "image_url":
		for _, k := range []string{"data", "b64_json", "file_data"} {
			if isPresentNonEmptyOrNonString(m, k) {
				return lowerType + "." + k, true
			}
		}
		for _, k := range []string{"url", "file_url", "file_id"} {
			if isPresentNonEmptyOrNonString(m, k) {
				return lowerType + "." + k, true
			}
		}
	case "audio", "video", "input_video":
		for _, k := range []string{"data", "url", "b64_json", "file_url", "file_data", "file_id"} {
			if isPresentNonEmptyOrNonString(m, k) {
				return lowerType + "." + k, true
			}
		}
	case "document":
		for _, k := range []string{"url", "file_url", "file_id"} {
			if isPresentNonEmptyOrNonString(m, k) {
				return "document." + k, true
			}
		}
		for _, k := range []string{"data", "file_data", "b64_json"} {
			if val, exists := m[k]; exists && val != nil && isOpaqueFileDataValue(val) {
				return "document." + k, true
			}
		}
	}
	return "", false
}

func isPresentNonEmptyOrNonString(m map[string]any, key string) bool {
	val, exists := m[key]
	if !exists || val == nil {
		return false
	}
	s, isStr := val.(string)
	return !isStr || strings.TrimSpace(s) != ""
}

func checkOpaqueImageURLDeep(v any) (string, bool) {
	if imgObj, ok := v.(map[string]any); ok {
		if field, opaque := checkAllMediaTypeFields(imgObj, "image_url."); opaque {
			return field, true
		}
	}
	if isOpaqueImageURLValue(v) {
		return "image_url", true
	}
	return "", false
}

func checkOpaqueAudioObject(v any) (string, bool) {
	audioObj, ok := v.(map[string]any)
	if !ok {
		return "", false
	}
	if field, opaque := checkAllMediaTypeFields(audioObj, "audio."); opaque {
		return field, true
	}
	for _, k := range []string{"data", "url", "b64_json", "file_url", "file_data", "file_id"} {
		if isPresentNonEmptyOrNonString(audioObj, k) {
			return "audio." + k, true
		}
	}
	return "", false
}

func checkAllMediaTypeFields(obj map[string]any, prefix string) (string, bool) {
	keys := make([]string, 0, len(obj))
	for k := range obj {
		if isMediaTypeFieldKey(k) {
			keys = append(keys, k)
		}
	}
	slices.Sort(keys)
	for _, key := range keys {
		val := obj[key]
		if val == nil {
			continue
		}
		mt, isStr := val.(string)
		if !isStr || (strings.TrimSpace(mt) != "" && !isAuditableTextMediaType(mt)) {
			return prefix + key, true
		}
	}
	return "", false
}

func checkRequiredAuditableMediaTypes(obj map[string]any, prefix string) (string, bool) {
	keys := make([]string, 0, len(obj))
	for k := range obj {
		if isMediaTypeFieldKey(k) {
			keys = append(keys, k)
		}
	}
	slices.Sort(keys)
	hasAny := false
	for _, key := range keys {
		val := obj[key]
		if val == nil {
			continue
		}
		mt, isStr := val.(string)
		if !isStr {
			return prefix + key, true
		}
		if strings.TrimSpace(mt) != "" {
			hasAny = true
			if !isAuditableTextMediaType(mt) {
				return prefix + key, true
			}
		}
	}
	if !hasAny {
		return strings.TrimSuffix(prefix, "."), true
	}
	return "", false
}

func checkOpaqueSourceDeep(v any, trusted opaqueTokenChecker, depth int, inSchemaBranch bool) (string, bool) {
	src, ok := v.(map[string]any)
	if !ok {
		return "document.source", true
	}
	if field, opaque := checkAllMediaTypeFields(src, "document.source."); opaque {
		return field, true
	}
	for _, k := range []string{"url", "file_url", "file_id"} {
		if isPresentNonEmptyOrNonString(src, k) {
			return "document.source." + k, true
		}
	}
	if contentVal, hasContent := src["content"]; hasContent {
		if field, opaque := scanOpaqueTreeValue(contentVal, trusted, depth+1, inSchemaBranch); opaque {
			return field, true
		}
	}
	srcType := normalizeSourceType(stringField(src, "type"))
	switch srcType {
	case "text":
		if dataVal, hasData := src["data"]; hasData && dataVal != nil {
			dataStr, isStr := dataVal.(string)
			if !isStr || (isDataURI(dataStr) && isOpaqueFileDataValue(dataStr)) {
				return "document.source.data", true
			}
		}
		return "", false
	case "content":
		if dataVal, hasData := src["data"]; hasData && dataVal != nil && isOpaqueFileDataValue(dataVal) {
			return "document.source.data", true
		}
		return "", false
	case "base64":
		if field, opaque := checkRequiredAuditableMediaTypes(src, "document.source."); opaque {
			return field, true
		}
		dataStr, isStr := src["data"].(string)
		if !isStr {
			return "document.source", true
		}
		decoded, decOK := decodeBoundedBase64(dataStr)
		if !decOK || !isValidAuditableTextBytes(decoded) {
			return "document.source", true
		}
		return "", false
	default:
		return "document.source", true
	}
}

func checkOpaqueFileObjectDeep(v any) (string, bool) {
	fileObj, ok := v.(map[string]any)
	if !ok {
		return "file", true
	}
	if field, opaque := checkAllMediaTypeFields(fileObj, "file."); opaque {
		return field, true
	}
	for _, k := range []string{"file_id", "fileId", "file_url", "fileUrl", "url"} {
		if isPresentNonEmptyOrNonString(fileObj, k) {
			return "file." + k, true
		}
	}
	for _, k := range []string{"file_data", "data", "b64_json"} {
		if val, exists := fileObj[k]; exists && val != nil && isOpaqueFileDataValue(val) {
			return "file." + k, true
		}
	}
	return "", false
}

func checkOpaqueInlineData(v any, key string) (string, bool) {
	obj, ok := v.(map[string]any)
	if !ok {
		return key, true
	}
	if field, opaque := checkRequiredAuditableMediaTypes(obj, key+"."); opaque {
		return field, true
	}
	dataStr, isStr := obj["data"].(string)
	if !isStr {
		return key + ".data", true
	}
	decoded, decOK := decodeBoundedBase64(dataStr)
	if !decOK || !isValidAuditableTextBytes(decoded) {
		return key + ".data", true
	}
	return "", false
}
