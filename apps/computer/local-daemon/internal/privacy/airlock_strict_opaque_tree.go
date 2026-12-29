package privacy

import (
	"slices"
	"strings"
)

type opaqueScanState uint8

const (
	scanStateNormal opaqueScanState = iota
	scanStateTools
	scanStateToolItem
	scanStateToolFunction
	scanStateFunctions
	scanStateFunctionItem
	scanStateResponseFormat
	scanStateTextConfig
	scanStateOutputConfig
	scanStateSchemaWrapper
	scanStateJSONSchema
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
	return scanOpaqueTreeValue(doc, trusted, 0, scanStateNormal)
}

func scanOpaqueTreeValue(v any, trusted opaqueTokenChecker, depth int, state opaqueScanState) (string, bool) {
	if depth > maxStrictJSONDepth {
		return "nesting_depth_exceeded", true
	}
	switch typed := v.(type) {
	case []any:
		elemState := nextOpaqueArrayElementState(state)
		for _, item := range typed {
			if field, opaque := scanOpaqueTreeValue(item, trusted, depth+1, elemState); opaque {
				return field, true
			}
		}
	case map[string]any:
		if field, opaque := checkObjectOpaqueMultimodalDeep(typed, trusted, depth); opaque {
			return field, true
		}
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			sub := typed[k]
			if state == scanStateJSONSchema && isJSONSchemaDictKey(k) {
				if dictMap, isMap := sub.(map[string]any); isMap {
					if field, opaque := scanJSONSchemaPropertyDict(dictMap, trusted, depth+1); opaque {
						return field, true
					}
					continue
				}
			}
			nextState := nextOpaqueMapChildState(depth, state, k)
			if field, opaque := scanOpaqueTreeValue(sub, trusted, depth+1, nextState); opaque {
				return field, true
			}
		}
	}
	return "", false
}

func nextOpaqueArrayElementState(state opaqueScanState) opaqueScanState {
	switch state {
	case scanStateTools:
		return scanStateToolItem
	case scanStateFunctions:
		return scanStateFunctionItem
	case scanStateJSONSchema:
		return scanStateJSONSchema
	default:
		return scanStateNormal
	}
}

func nextOpaqueMapChildState(depth int, state opaqueScanState, key string) opaqueScanState {
	if depth == 0 {
		switch key {
		case "tools":
			return scanStateTools
		case "functions":
			return scanStateFunctions
		case "response_format":
			return scanStateResponseFormat
		case "text":
			return scanStateTextConfig
		case "output_config":
			return scanStateOutputConfig
		default:
			return scanStateNormal
		}
	}
	switch state {
	case scanStateToolItem:
		switch key {
		case "function":
			return scanStateToolFunction
		case "parameters", "input_schema":
			return scanStateJSONSchema
		}
	case scanStateToolFunction, scanStateFunctionItem:
		if key == "parameters" {
			return scanStateJSONSchema
		}
	case scanStateResponseFormat:
		switch key {
		case "json_schema":
			return scanStateSchemaWrapper
		case "schema":
			return scanStateJSONSchema
		}
	case scanStateTextConfig, scanStateOutputConfig:
		if key == "format" {
			return scanStateSchemaWrapper
		}
	case scanStateSchemaWrapper:
		if key == "schema" {
			return scanStateJSONSchema
		}
	case scanStateJSONSchema:
		if isJSONSchemaRecursiveChildKey(key) {
			return scanStateJSONSchema
		}
	}
	return scanStateNormal
}

func isJSONSchemaDictKey(key string) bool {
	switch key {
	case "properties", "patternProperties", "$defs", "definitions", "dependentSchemas":
		return true
	default:
		return false
	}
}

func isJSONSchemaRecursiveChildKey(key string) bool {
	switch key {
	case "items", "prefixItems", "additionalProperties", "additionalItems",
		"contains", "not", "if", "then", "else", "anyOf", "oneOf", "allOf":
		return true
	default:
		return false
	}
}

// scanJSONSchemaPropertyDict inspects a genuine JSON Schema properties/$defs
// map without misinterpreting benign parameter names (such as a tool parameter
// named "image_url", "file_id", "mime_type", "signature", or "source") as
// multimodal containers, while still failing closed if any entry is not a
// schema object or contains a nested opaque multimodal/token payload.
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
			if field, opaque := checkObjectOpaqueMultimodalDeep(map[string]any{k: val}, trusted, depth); opaque {
				return field, true
			}
		}
		if field, opaque := scanOpaqueTreeValue(val, trusted, depth+1, scanStateJSONSchema); opaque {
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
	for k := range obj {
		if hasForbiddenSchemaPayloadKey(k) {
			return false
		}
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
	if len(obj) == 0 {
		return true
	}
	for k := range obj {
		if isJSONSchemaKeyword(k) {
			return true
		}
	}
	return false
}

// normalizeFieldKey canonicalizes snake_case, camelCase, and kebab-case JSON
// keys into lowercase ASCII without separators so Strict multimodal checks
// cannot be bypassed by key-casing variants (e.g. fileUrl vs file_url).
func normalizeFieldKey(key string) string {
	trimmed := strings.TrimSpace(key)
	var b strings.Builder
	b.Grow(len(trimmed))
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		if c == '_' || c == '-' {
			continue
		}
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		b.WriteByte(c)
	}
	return b.String()
}

func hasForbiddenSchemaPayloadKey(key string) bool {
	if isMediaTypeFieldKey(key) || isThoughtSignatureFieldKey(key) {
		return true
	}
	switch normalizeFieldKey(key) {
	case "url", "fileurl", "audiourl", "fileuri", "fileid",
		"filedata", "inlinedata", "imageurl", "imagefile", "source",
		"file", "data", "b64json", "inputaudio", "signature", "encryptedcontent",
		"encryptedindex":
		return true
	default:
		return false
	}
}

func isJSONSchemaKeyword(key string) bool {
	switch key {
	case "$ref", "$schema", "$id", "$defs", "definitions", "anyOf", "oneOf", "allOf",
		"not", "if", "then", "else", "properties", "patternProperties", "additionalProperties",
		"additionalItems", "dependentSchemas", "items", "prefixItems", "contains",
		"enum", "const", "required", "description", "title", "default", "examples",
		"format", "pattern", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
		"minLength", "maxLength", "minItems", "maxItems", "uniqueItems", "nullable",
		"readOnly", "writeOnly", "deprecated":
		return true
	default:
		return false
	}
}

func isJSONSchemaPrimitiveType(t string) bool {
	switch strings.ToLower(strings.TrimSpace(t)) {
	case "string", "number", "integer", "boolean", "array", "object", "null":
		return true
	default:
		return false
	}
}

func isMultimodalBlockType(lowerType string) bool {
	switch normalizeFieldKey(lowerType) {
	case "document", "image", "inputimage", "imageurl", "imagefile", "imagegenerationcall",
		"computerscreenshot", "computercalloutput",
		"file", "inputfile", "audio", "inputaudio", "video", "inputvideo":
		return true
	default:
		return false
	}
}

func checkObjectOpaqueMultimodalDeep(
	m map[string]any,
	trusted opaqueTokenChecker,
	depth int,
) (string, bool) {
	lowerType := normalizeSourceType(stringField(m, "type"))
	normType := normalizeFieldKey(lowerType)

	if field, opaque := checkAllMediaTypeFields(m, ""); opaque {
		return field, true
	}
	if field, opaque := checkOpaqueTokensOnMap(m, lowerType, trusted); opaque {
		return field, true
	}

	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)

	hasImageURL := false
	for _, k := range keys {
		val := m[k]
		if val == nil {
			continue
		}
		switch normalizeFieldKey(k) {
		case "imageurl":
			hasImageURL = true
			if field, opaque := checkOpaqueImageURLDeep(val); opaque {
				return field, true
			}
		case "imagefile":
			if isPresentNonEmptyOrNonString(m, k) {
				return k, true
			}
		case "fileurl", "audiourl", "fileuri":
			if isPresentNonEmptyOrNonString(m, k) {
				return k, true
			}
		case "source":
			if field, opaque := checkSourceFieldDeep(val, lowerType, trusted, depth+1); opaque {
				return field, true
			}
		case "inlinedata":
			if field, opaque := checkOpaqueInlineData(val, k); opaque {
				return field, true
			}
		case "filedata", "b64json":
			if isOpaqueFileDataValue(val) {
				return k, true
			}
		case "url":
			if s, ok := val.(string); ok && isDataURI(s) && isOpaqueFileDataValue(s) {
				return k, true
			}
		case "file":
			if field, opaque := checkOpaqueFileObjectDeep(val); opaque {
				return field, true
			}
		case "fileid":
			if _, isStr := val.(string); !isStr {
				return k, true
			}
		case "inputaudio":
			return "input_audio", true
		case "audio":
			if field, opaque := checkOpaqueAudioObject(val); opaque {
				return field, true
			}
		}
	}

	if !hasImageURL && (normType == "imageurl" || normType == "inputimage") {
		if field, opaque := checkOpaqueImageURLDeep(nil); opaque {
			return field, true
		}
	}
	if normType == "inputaudio" {
		return "input_audio", true
	}
	if normType == "imagefile" {
		return "image_file", true
	}
	if field, opaque := checkMultimodalBlockByType(m, lowerType); opaque {
		return field, true
	}
	return "", false
}

// checkSourceFieldDeep distinguishes plain non-media string metadata fields
// (such as metadata.source="web", which are still scanned for secrets/PII as
// text slots) from structured multimodal source objects and malformed source
// fields on media blocks.
func checkSourceFieldDeep(v any, parentBlockType string, trusted opaqueTokenChecker, depth int) (string, bool) {
	if _, isMap := v.(map[string]any); isMap {
		return checkOpaqueSourceDeep(v, trusted, depth)
	}
	if isMultimodalBlockType(parentBlockType) {
		return "document.source", true
	}
	if s, isStr := v.(string); isStr {
		if isDataURI(s) && isOpaqueFileDataValue(s) {
			return "document.source", true
		}
		return "", false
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
	normType := normalizeFieldKey(lowerType)
	if !isMultimodalBlockType(lowerType) {
		return "", false
	}
	if field, opaque := checkComputerCallOutputOpaque(m, lowerType); opaque {
		return field, true
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)

	for _, k := range keys {
		val := m[k]
		if val == nil {
			continue
		}
		nk := normalizeFieldKey(k)
		switch normType {
		case "inputfile", "file":
			switch nk {
			case "fileid", "fileurl", "audiourl", "fileuri", "url":
				if isPresentNonEmptyOrNonString(m, k) {
					return lowerType + "." + k, true
				}
			case "filedata", "data", "b64json":
				if isOpaqueFileDataValue(val) {
					return lowerType + "." + k, true
				}
			}
		case "image", "inputimage", "imageurl", "imagefile":
			switch nk {
			case "data", "b64json", "filedata", "url", "fileurl", "audiourl", "fileuri", "fileid", "imagefile":
				if isPresentNonEmptyOrNonString(m, k) {
					return lowerType + "." + k, true
				}
			}
		case "imagegenerationcall":
			switch nk {
			case "result", "data", "b64json", "filedata", "url", "fileurl", "audiourl", "fileuri", "fileid", "imagefile":
				if isPresentNonEmptyOrNonString(m, k) {
					return lowerType + "." + k, true
				}
			}
		case "audio", "inputaudio", "video", "inputvideo":
			switch nk {
			case "data", "url", "b64json", "fileurl", "audiourl", "fileuri", "filedata", "fileid":
				if isPresentNonEmptyOrNonString(m, k) {
					return lowerType + "." + k, true
				}
			}
		case "document":
			switch nk {
			case "url", "fileurl", "audiourl", "fileuri", "fileid", "imagefile":
				if isPresentNonEmptyOrNonString(m, k) {
					return "document." + k, true
				}
			case "data", "filedata", "b64json":
				if isOpaqueFileDataValue(val) {
					return "document." + k, true
				}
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
	keys := make([]string, 0, len(audioObj))
	for k := range audioObj {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for _, k := range keys {
		switch normalizeFieldKey(k) {
		case "data", "url", "b64json", "fileurl", "audiourl", "fileuri", "filedata", "fileid":
			if isPresentNonEmptyOrNonString(audioObj, k) {
				return "audio." + k, true
			}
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

func checkOpaqueSourceDeep(v any, trusted opaqueTokenChecker, depth int) (string, bool) {
	src, ok := v.(map[string]any)
	if !ok {
		return "document.source", true
	}
	if field, opaque := checkAllMediaTypeFields(src, "document.source."); opaque {
		return field, true
	}
	keys := make([]string, 0, len(src))
	for k := range src {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for _, k := range keys {
		switch normalizeFieldKey(k) {
		case "url", "fileurl", "audiourl", "fileuri", "fileid", "imagefile":
			if isPresentNonEmptyOrNonString(src, k) {
				return "document.source." + k, true
			}
		case "filedata", "b64json":
			if val := src[k]; val != nil && isOpaqueFileDataValue(val) {
				return "document.source." + k, true
			}
		case "inlinedata":
			if val := src[k]; val != nil {
				if field, opaque := checkOpaqueInlineData(val, "document.source."+k); opaque {
					return field, true
				}
			}
		}
	}
	if contentVal, hasContent := src["content"]; hasContent {
		if field, opaque := scanOpaqueTreeValue(contentVal, trusted, depth+1, scanStateNormal); opaque {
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
		if !decOK || !isValidAuditableTextBytes(decoded) || stringHasStrictOpaqueDataURI(string(decoded)) {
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
	keys := make([]string, 0, len(fileObj))
	for k := range fileObj {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for _, k := range keys {
		switch normalizeFieldKey(k) {
		case "fileid", "fileurl", "audiourl", "fileuri", "url":
			if isPresentNonEmptyOrNonString(fileObj, k) {
				return "file." + k, true
			}
		case "filedata", "data", "b64json":
			if val := fileObj[k]; val != nil && isOpaqueFileDataValue(val) {
				return "file." + k, true
			}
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
	if !decOK || !isValidAuditableTextBytes(decoded) || stringHasStrictOpaqueDataURI(string(decoded)) {
		return key + ".data", true
	}
	return "", false
}
