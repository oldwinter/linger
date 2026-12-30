package privacy

import (
	"encoding/json"
	"slices"
	"strings"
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
				appendStringEncodedInspectionSlots(unescaped, trusted, &slots)
			}
			appendStringEncodedInspectionSlots(raw, trusted, &slots)
			appendNestedJSONReadOnlySlots(raw, 0, trusted, &slots)
		}
	}
	addJSONEncodedStringKey := func(m map[string]any, key string) {
		registerJSONEncodedStringKey(m, key, trusted, &slots)
	}

	var walkContent func(parent map[string]any, key string)
	var walkContentObject func(m map[string]any)
	var walkContentSlice func(items []any)

	walkContentObject = func(m map[string]any) {
		collectTextFieldSlots(m, walkContent, trusted, &slots)
		for _, textKey := range []string{"name", "input_text", "output_text", "summary_text", "transcript"} {
			collectMutableStringOrNested(m, textKey, trusted, &slots)
		}
		collectJSONStringOrNested(m, "partial_json", trusted, &slots)
		collectJSONStringOrNested(m, "arguments", trusted, &slots)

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
		collectContentMetadataSlots(m, trusted, &slots)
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
					appendStringEncodedInspectionSlots(unescaped, trusted, &slots)
				}
				appendStringEncodedInspectionSlots(typed, trusted, &slots)
				appendNestedJSONReadOnlySlots(typed, 0, trusted, &slots)
			case json.Number:
				appendJSONNumberInspectionSlotWithTracker(typed, trusted, &slots)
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
		case json.Number:
			appendJSONNumberInspectionSlotWithTracker(val, trusted, &slots)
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
	if trusted != nil && trusted(strictDoSAbortedQueryKind, "") {
		return nil
	}
	recordStrictOpaqueDataURIs(slots, trusted)
	return slots
}

func collectTextFieldSlots(
	m map[string]any,
	walkContent func(parent map[string]any, key string),
	trusted opaqueTokenChecker,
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
			appendStringEncodedInspectionSlots(unescaped, trusted, slots)
		}
		appendStringEncodedInspectionSlots(typed, trusted, slots)
		appendNestedJSONReadOnlySlots(typed, 0, trusted, slots)
	case map[string]any:
		collectMutableStringOrNested(typed, "value", trusted, slots)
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
			appendScalarInspectionSlots(k, 0, trusted, slots)
			collectStringOrNestedSlots(typed, k, false, trusted, slots)
		}
	default:
		collectPromptAllStrings(val, 0, slots, nil, trusted)
	}
}

func collectMutableStringOrNested(parent map[string]any, key string, trusted opaqueTokenChecker, slots *[]textSlot) {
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
			appendStringEncodedInspectionSlots(u, trusted, slots)
		}
		appendStringEncodedInspectionSlots(raw, trusted, slots)
		appendNestedJSONReadOnlySlots(raw, 0, trusted, slots)
		return
	}
	collectPromptAllStrings(val, 0, slots, nil, trusted)
}

func collectJSONStringOrNested(parent map[string]any, key string, trusted opaqueTokenChecker, slots *[]textSlot) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	if _, ok := val.(string); ok {
		registerJSONEncodedStringKey(parent, key, trusted, slots)
		return
	}
	collectPromptAllStrings(val, 0, slots, nil, trusted)
}

func collectFunctionCallSlots(parent map[string]any, key string, trusted opaqueTokenChecker, slots *[]textSlot) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	fc, ok := val.(map[string]any)
	if !ok {
		collectStringOrNestedSlots(parent, key, false, trusted, slots)
		return
	}
	collectJSONStringOrNested(fc, "arguments", trusted, slots)
	collectMutableStringOrNested(fc, "name", trusted, slots)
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
		collectStringOrNestedSlots(parent, "tool_calls", false, trusted, slots)
		return
	}
	for i, tcAny := range tcs {
		tc, ok := tcAny.(map[string]any)
		if !ok {
			collectSliceStringOrNestedSlots(tcs, i, false, trusted, slots)
			continue
		}
		collectFunctionCallSlots(tc, "function", trusted, slots)
		collectJSONStringOrNested(tc, "arguments", trusted, slots)
		collectMutableStringOrNested(tc, "name", trusted, slots)
		collectProviderIDFieldSlots(tc, "id", trusted, slots)
		collectKnownEnumFieldSlots(tc, "type", isKnownContentBlockType, trusted, slots)
		extraKeys := make([]string, 0, len(tc))
		for k := range tc {
			switch k {
			case "function", "arguments", "name", "id", "type":
				continue
			case "index":
				if idxVal, hasIdx := tc[k]; hasIdx && idxVal != nil {
					collectReadOnlyNestedSlots(idxVal, trusted, slots)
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
func collectContentMetadataSlots(m map[string]any, trusted opaqueTokenChecker, slots *[]textSlot) {
	for _, idKey := range []string{
		"id", "call_id", "tool_use_id", "tool_call_id", "item_id", "file_id", "container_id",
	} {
		collectProviderIDFieldSlots(m, idKey, trusted, slots)
	}
	collectKnownEnumFieldSlots(m, "role", isKnownMessageRole, trusted, slots)
	collectKnownEnumFieldSlots(m, "type", isKnownContentBlockType, trusted, slots)
	collectKnownEnumFieldSlots(m, "status", isKnownItemStatus, trusted, slots)
	collectKnownEnumFieldSlots(m, "format", isKnownAudioFormat, trusted, slots)
	collectKnownEnumFieldSlots(m, "detail", isKnownImageDetail, trusted, slots)
	collectKnownEnumFieldSlots(m, "finish_reason", isKnownFinishReason, trusted, slots)
	collectKnownEnumFieldSlots(m, "stop_reason", isKnownStopReason, trusted, slots)
	collectCacheControlSlots(m, trusted, slots)
	for _, metaKey := range []string{
		"is_error", "index", "output_index", "content_index", "usage", "logprobs",
	} {
		if val, exists := m[metaKey]; exists && val != nil {
			collectReadOnlyNestedSlots(val, trusted, slots)
		}
	}
}

func collectCacheControlSlots(m map[string]any, trusted opaqueTokenChecker, slots *[]textSlot) {
	val, exists := m["cache_control"]
	if !exists || val == nil {
		return
	}
	cc, ok := val.(map[string]any)
	if !ok {
		collectReadOnlyNestedSlots(val, trusted, slots)
		return
	}
	extraKeys := make([]string, 0, len(cc))
	for k := range cc {
		switch k {
		case "type":
			if s, isStr := cc[k].(string); isStr && s == "ephemeral" {
				continue
			}
			collectReadOnlyNestedSlots(cc[k], trusted, slots)
		case "ttl":
			if s, isStr := cc[k].(string); isStr && (s == "5m" || s == "1h") {
				continue
			}
			collectReadOnlyNestedSlots(cc[k], trusted, slots)
		default:
			extraKeys = append(extraKeys, k)
		}
	}
	slices.Sort(extraKeys)
	for _, k := range extraKeys {
		appendScalarInspectionSlots(k, 0, trusted, slots)
		collectReadOnlyNestedSlots(cc[k], trusted, slots)
	}
}

func collectProviderIDFieldSlots(parent map[string]any, key string, trusted opaqueTokenChecker, slots *[]textSlot) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	raw, isStr := val.(string)
	if !isStr {
		collectReadOnlyNestedSlots(val, trusted, slots)
		return
	}
	if raw == "" {
		return
	}
	if isCompactProviderIDToken(raw) {
		structuredOnly := isKnownProviderIDPrefixToken(raw) || isUUIDShape(raw)
		appendReadOnlyTextSlot(raw, structuredOnly, slots)
		appendCompactTokenSubScans(raw, trusted, slots)
		appendCompactShiftedBase64Slots3378(raw, trusted, slots)
		appendStandaloneBase64InspectionSlots(raw, trusted, slots)
		return
	}
	if len(raw) <= 4096 {
		appendCompactTokenSubScans(raw, trusted, slots)
		appendCompactShiftedBase64Slots3378(raw, trusted, slots)
	}
	appendScalarInspectionSlots(raw, 0, trusted, slots)
}

func isKnownProviderIDPrefixToken(raw string) bool {
	lower := strings.ToLower(raw)
	for _, prefix := range []string{
		"call_", "call-",
		"toolu_", "toolu-", "srvtoolu_", "srvtoolu-",
		"msg_", "msg-",
		"resp_", "resp-",
		"fc_", "fc-",
		"rs_", "rs-",
		"item_", "item-",
		"file_", "file-",
		"audio_", "audio-",
		"conv_", "conv-",
		"cntr_", "cntr-", "container_", "container-",
		"chatcmpl_", "chatcmpl-", "cmpl_", "cmpl-",
		"run_", "run-", "step_", "step-",
		"thread_", "thread-", "asst_", "asst-",
		"vs_", "vs-", "batch_", "batch-",
		"tc_", "tc-", "req_", "req-",
		"org_", "org-", "proj_", "proj-",
	} {
		if strings.HasPrefix(lower, prefix) && len(raw) > len(prefix) {
			return true
		}
	}
	return false
}

func collectKnownEnumFieldSlots(
	parent map[string]any,
	key string,
	isAllowed func(string) bool,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
) {
	val, exists := parent[key]
	if !exists || val == nil {
		return
	}
	raw, isStr := val.(string)
	if !isStr {
		collectReadOnlyNestedSlots(val, trusted, slots)
		return
	}
	if raw == "" || isAllowed(raw) {
		return
	}
	appendScalarInspectionSlots(raw, 0, trusted, slots)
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

func collectReadOnlyNestedSlots(v any, trusted opaqueTokenChecker, slots *[]textSlot) {
	switch typed := v.(type) {
	case string:
		appendScalarInspectionSlots(typed, 0, trusted, slots)
	case json.Number:
		appendJSONNumberInspectionSlotWithTracker(typed, trusted, slots)
	case map[string]any:
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			appendScalarInspectionSlots(k, 0, trusted, slots)
			collectReadOnlyNestedSlots(typed[k], trusted, slots)
		}
	case []any:
		for _, item := range typed {
			collectReadOnlyNestedSlots(item, trusted, slots)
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
