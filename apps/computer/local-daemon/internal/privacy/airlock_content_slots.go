package privacy

import (
	"slices"
)

// contentObjectNestedKeys lists every recursive content-object child key
// walked by collectPromptSlots so Strict opaque/provenance traversal stays
// identically aligned with slot extraction.
var contentObjectNestedKeys = []string{
	"content",
	"output",
	"thinking",
	"reasoning",
	"reasoning_content",
	"summary",
	"refusal",
	"citations",
	"annotations",
}

// collectPromptSlots extracts mutable references to every user/system/assistant/tool
// text string inside OpenAI Chat, OpenAI Responses, or Anthropic Messages request JSON,
// staying strictly symmetric with response re-hydration fields (including thinking,
// reasoning_content, summary, legacy function_call.arguments, and array-form output).
func collectPromptSlots(doc map[string]any, proto WireProtocol, trusted opaqueTokenChecker) []textSlot {
	var slots []textSlot
	addMapKey := func(m map[string]any, key string) {
		if raw, ok := m[key].(string); ok {
			slots = append(slots, textSlot{
				get: func() string { return m[key].(string) },
				set: func(v string) { m[key] = v },
			})
			if unescaped, changed := unescapeJSONUnicodeEscapes(raw); changed {
				appendReadOnlyTextSlot(unescaped, false, &slots)
				appendStringEncodedInspectionSlots(unescaped, &slots)
			}
			appendStringEncodedInspectionSlots(raw, &slots)
		}
	}
	addJSONEncodedStringKey := func(m map[string]any, key string) {
		registerJSONEncodedStringKey(m, key, &slots)
	}

	var walkContent func(parent map[string]any, key string)
	var walkContentObject func(m map[string]any)
	var walkContentSlice func(items []any)

	walkContentObject = func(m map[string]any) {
		collectTextFieldSlots(m, walkContent, &slots)
		for _, textKey := range []string{"name", "input_text", "output_text", "summary_text", "transcript"} {
			collectMutableStringOrNested(m, textKey, &slots)
		}
		collectJSONStringOrNested(m, "partial_json", &slots)
		collectJSONStringOrNested(m, "arguments", &slots)

		for _, nestedKey := range contentObjectNestedKeys {
			if _, exists := m[nestedKey]; exists {
				walkContent(m, nestedKey)
			}
		}
		collectFunctionCallSlots(m, "function_call", trusted, &slots)
		collectFunctionCallSlots(m, "function", trusted, &slots)
		collectToolCallsSlots(m, trusted, &slots)
		if inputVal, hasInput := m["input"]; hasInput {
			switch inputVal.(type) {
			case map[string]any:
				collectDeepPromptStrings(inputVal, 0, trusted, &slots)
			case string:
				addJSONEncodedStringKey(m, "input")
			default:
				walkContent(m, "input")
			}
		}
		if metaVal, hasMeta := m["metadata"]; hasMeta {
			if _, ok := metaVal.(string); ok {
				addJSONEncodedStringKey(m, "metadata")
			} else {
				collectDeepPromptStrings(metaVal, 0, trusted, &slots)
			}
		}
		collectContentMultimodalSlots(m, walkContent, trusted, &slots)
		collectContentMetadataSlots(m, &slots)
		collectExtraContentObjectSlots(m, trusted, &slots)
	}

	walkContentSlice = func(items []any) {
		for i, elem := range items {
			idx := i
			switch typed := elem.(type) {
			case string:
				slots = append(slots, textSlot{
					get: func() string { return items[idx].(string) },
					set: func(v string) { items[idx] = v },
				})
				if unescaped, changed := unescapeJSONUnicodeEscapes(typed); changed {
					appendReadOnlyTextSlot(unescaped, false, &slots)
					appendStringEncodedInspectionSlots(unescaped, &slots)
				}
				appendStringEncodedInspectionSlots(typed, &slots)
			case map[string]any:
				walkContentObject(typed)
			case []any:
				walkContentSlice(typed)
			}
		}
	}

	walkContent = func(parent map[string]any, key string) {
		switch val := parent[key].(type) {
		case string:
			addMapKey(parent, key)
		case map[string]any:
			walkContentObject(val)
		case []any:
			walkContentSlice(val)
		}
	}

	handledTopLevel := map[string]struct{}{
		"metadata": {},
	}
	if metaVal, hasMeta := doc["metadata"]; hasMeta {
		if _, ok := metaVal.(string); ok {
			addJSONEncodedStringKey(doc, "metadata")
		} else {
			collectDeepPromptStrings(metaVal, 0, trusted, &slots)
		}
	}

	switch proto {
	case ProtocolOpenAIChat:
		handledTopLevel["messages"] = struct{}{}
		walkContent(doc, "messages")
	case ProtocolOpenAIResponses:
		handledTopLevel["instructions"] = struct{}{}
		handledTopLevel["input"] = struct{}{}
		walkContent(doc, "instructions")
		walkContent(doc, "input")
	case ProtocolAnthropicMessages:
		handledTopLevel["system"] = struct{}{}
		handledTopLevel["messages"] = struct{}{}
		walkContent(doc, "system")
		walkContent(doc, "messages")
	}
	collectTopLevelProtocolSlots(doc, handledTopLevel, trusted, &slots)
	recordStrictOpaqueDataURIs(slots, trusted)
	return slots
}

func collectTextFieldSlots(
	m map[string]any,
	walkContent func(parent map[string]any, key string),
	slots *[]textSlot,
) {
	val, exists := m["text"]
	if !exists || val == nil {
		return
	}
	switch typed := val.(type) {
	case string:
		*slots = append(*slots, textSlot{
			get: func() string { return m["text"].(string) },
			set: func(v string) { m["text"] = v },
		})
		if unescaped, changed := unescapeJSONUnicodeEscapes(typed); changed {
			appendReadOnlyTextSlot(unescaped, false, slots)
			appendStringEncodedInspectionSlots(unescaped, slots)
		}
		appendStringEncodedInspectionSlots(typed, slots)
	case map[string]any:
		collectMutableStringOrNested(typed, "value", slots)
		if _, hasAnn := typed["annotations"]; hasAnn {
			walkContent(typed, "annotations")
		}
		if _, hasCit := typed["citations"]; hasCit {
			walkContent(typed, "citations")
		}
		extraKeys := make([]string, 0, len(typed))
		for k := range typed {
			if k == "value" || k == "annotations" || k == "citations" {
				continue
			}
			extraKeys = append(extraKeys, k)
		}
		slices.Sort(extraKeys)
		for _, k := range extraKeys {
			appendReadOnlyTextSlot(k, false, slots)
			collectStringOrNestedSlots(typed, k, false, slots)
		}
	default:
		collectPromptAllStrings(val, 0, slots, nil)
	}
}

func collectMutableStringOrNested(parent map[string]any, key string, slots *[]textSlot) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	if raw, ok := val.(string); ok {
		*slots = append(*slots, textSlot{
			get: func() string { return parent[key].(string) },
			set: func(v string) { parent[key] = v },
		})
		if unescaped, changed := unescapeJSONUnicodeEscapes(raw); changed {
			u := unescaped
			*slots = append(*slots, textSlot{
				get: func() string { return u },
			})
			appendStringEncodedInspectionSlots(u, slots)
		}
		appendStringEncodedInspectionSlots(raw, slots)
		return
	}
	collectPromptAllStrings(val, 0, slots, nil)
}

func collectJSONStringOrNested(parent map[string]any, key string, slots *[]textSlot) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	if _, ok := val.(string); ok {
		registerJSONEncodedStringKey(parent, key, slots)
		return
	}
	collectPromptAllStrings(val, 0, slots, nil)
}

func collectFunctionCallSlots(parent map[string]any, key string, trusted opaqueTokenChecker, slots *[]textSlot) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	fc, ok := val.(map[string]any)
	if !ok {
		collectStringOrNestedSlots(parent, key, false, slots)
		return
	}
	collectJSONStringOrNested(fc, "arguments", slots)
	collectMutableStringOrNested(fc, "name", slots)
	extraKeys := make([]string, 0, len(fc))
	for k := range fc {
		if k == "arguments" || k == "name" {
			continue
		}
		extraKeys = append(extraKeys, k)
	}
	slices.Sort(extraKeys)
	for _, k := range extraKeys {
		currentKey := k
		collectDeepMapEntry(fc, &currentKey, 0, trusted, slots)
	}
}

func collectToolCallsSlots(parent map[string]any, trusted opaqueTokenChecker, slots *[]textSlot) {
	val, exists := parent["tool_calls"]
	if !exists || val == nil {
		return
	}
	tcs, ok := val.([]any)
	if !ok {
		collectStringOrNestedSlots(parent, "tool_calls", false, slots)
		return
	}
	for i, tcAny := range tcs {
		tc, ok := tcAny.(map[string]any)
		if !ok {
			collectSliceStringOrNestedSlots(tcs, i, false, slots)
			continue
		}
		collectFunctionCallSlots(tc, "function", trusted, slots)
		collectJSONStringOrNested(tc, "arguments", slots)
		collectMutableStringOrNested(tc, "name", slots)
		collectProviderIDFieldSlots(tc, "id", slots)
		collectKnownEnumFieldSlots(tc, "type", isKnownContentBlockType, slots)
		extraKeys := make([]string, 0, len(tc))
		for k := range tc {
			switch k {
			case "function", "arguments", "name", "id", "type":
				continue
			case "index":
				if idxVal, hasIdx := tc[k]; hasIdx && idxVal != nil {
					collectReadOnlyNestedSlots(idxVal, slots)
				}
			default:
				extraKeys = append(extraKeys, k)
			}
		}
		slices.Sort(extraKeys)
		for _, k := range extraKeys {
			currentKey := k
			collectDeepMapEntry(tc, &currentKey, 0, trusted, slots)
		}
	}
}

// collectContentMetadataSlots inspects every remaining known metadata key on a
// content object so no key in isKnownContentObjectMetadataKey can carry an
// unscanned secret or type-confused container.
func collectContentMetadataSlots(m map[string]any, slots *[]textSlot) {
	for _, idKey := range []string{
		"id", "call_id", "tool_use_id", "tool_call_id", "item_id", "file_id", "container_id",
	} {
		collectProviderIDFieldSlots(m, idKey, slots)
	}
	collectKnownEnumFieldSlots(m, "role", isKnownMessageRole, slots)
	collectKnownEnumFieldSlots(m, "type", isKnownContentBlockType, slots)
	collectKnownEnumFieldSlots(m, "status", isKnownItemStatus, slots)
	collectKnownEnumFieldSlots(m, "format", isKnownAudioFormat, slots)
	collectKnownEnumFieldSlots(m, "detail", isKnownImageDetail, slots)
	collectKnownEnumFieldSlots(m, "finish_reason", isKnownFinishReason, slots)
	collectKnownEnumFieldSlots(m, "stop_reason", isKnownStopReason, slots)
	collectCacheControlSlots(m, slots)
	for _, metaKey := range []string{
		"is_error", "index", "output_index", "content_index", "usage", "logprobs",
	} {
		if val, exists := m[metaKey]; exists && val != nil {
			collectReadOnlyNestedSlots(val, slots)
		}
	}
}

func collectCacheControlSlots(m map[string]any, slots *[]textSlot) {
	val, exists := m["cache_control"]
	if !exists || val == nil {
		return
	}
	cc, ok := val.(map[string]any)
	if !ok {
		collectReadOnlyNestedSlots(val, slots)
		return
	}
	extraKeys := make([]string, 0, len(cc))
	for k := range cc {
		switch k {
		case "type":
			if s, isStr := cc[k].(string); isStr && s == "ephemeral" {
				continue
			}
			collectReadOnlyNestedSlots(cc[k], slots)
		case "ttl":
			if s, isStr := cc[k].(string); isStr && (s == "5m" || s == "1h") {
				continue
			}
			collectReadOnlyNestedSlots(cc[k], slots)
		default:
			extraKeys = append(extraKeys, k)
		}
	}
	slices.Sort(extraKeys)
	for _, k := range extraKeys {
		appendReadOnlyTextSlot(k, false, slots)
		collectReadOnlyNestedSlots(cc[k], slots)
	}
}

func collectProviderIDFieldSlots(parent map[string]any, key string, slots *[]textSlot) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	raw, isStr := val.(string)
	if !isStr {
		collectReadOnlyNestedSlots(val, slots)
		return
	}
	if raw == "" {
		return
	}
	if isCompactProviderIDToken(raw) {
		appendReadOnlyTextSlot(raw, true, slots)
		return
	}
	appendScalarInspectionSlots(raw, 0, slots)
}

func collectKnownEnumFieldSlots(
	parent map[string]any,
	key string,
	isAllowed func(string) bool,
	slots *[]textSlot,
) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	raw, isStr := val.(string)
	if !isStr {
		collectReadOnlyNestedSlots(val, slots)
		return
	}
	if raw == "" || isAllowed(raw) {
		return
	}
	appendScalarInspectionSlots(raw, 0, slots)
}

func appendReadOnlyTextSlot(raw string, structuredOnly bool, slots *[]textSlot) {
	if raw == "" {
		return
	}
	text := raw
	*slots = append(*slots, textSlot{
		get:            func() string { return text },
		structuredOnly: structuredOnly,
	})
	if unescaped, changed := unescapeJSONUnicodeEscapes(raw); changed {
		u := unescaped
		*slots = append(*slots, textSlot{
			get:            func() string { return u },
			structuredOnly: structuredOnly,
		})
	}
}

func collectReadOnlyNestedSlots(v any, slots *[]textSlot) {
	switch typed := v.(type) {
	case string:
		appendScalarInspectionSlots(typed, 0, slots)
	case map[string]any:
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			appendReadOnlyTextSlot(k, false, slots)
			collectReadOnlyNestedSlots(typed[k], slots)
		}
	case []any:
		for _, item := range typed {
			collectReadOnlyNestedSlots(item, slots)
		}
	}
}

func isCompactProviderIDToken(raw string) bool {
	if raw == "" || len(raw) > 256 {
		return false
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.' || c == ':') {
			return false
		}
	}
	return true
}

func isKnownSourceType(raw string) bool {
	switch raw {
	case "text", "base64", "url", "content", "file":
		return true
	default:
		return false
	}
}

func isKnownMessageRole(raw string) bool {
	switch raw {
	case "user", "assistant", "system", "developer", "tool", "function":
		return true
	default:
		return false
	}
}

func isKnownContentBlockType(raw string) bool {
	switch raw {
	case "text",
		"thinking",
		"redacted_thinking",
		"tool_use",
		"tool_result",
		"document",
		"image",
		"image_url",
		"input_text",
		"output_text",
		"input_image",
		"input_file",
		"function",
		"function_call",
		"function_call_output",
		"reasoning",
		"summary_text",
		"input_audio",
		"input_json_delta",
		"message",
		"file",
		"refusal",
		"char_location",
		"page_location",
		"content_block_location",
		"web_search_result_location",
		"url_citation",
		"file_citation",
		"file_path",
		"container_file_citation":
		return true
	default:
		return false
	}
}

func isKnownItemStatus(raw string) bool {
	switch raw {
	case "completed", "in_progress", "incomplete", "failed", "queued", "cancelled":
		return true
	default:
		return false
	}
}

func isKnownAudioFormat(raw string) bool {
	switch raw {
	case "wav", "mp3", "pcm16", "flac", "opus", "aac":
		return true
	default:
		return false
	}
}

func isKnownImageDetail(raw string) bool {
	switch raw {
	case "auto", "low", "high":
		return true
	default:
		return false
	}
}

func isKnownFinishReason(raw string) bool {
	switch raw {
	case "stop", "length", "tool_calls", "content_filter", "function_call":
		return true
	default:
		return false
	}
}

func isKnownStopReason(raw string) bool {
	switch raw {
	case "end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal":
		return true
	default:
		return false
	}
}
