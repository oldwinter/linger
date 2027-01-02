package privacy

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	// maxStrictJSONDepth caps JSON container nesting to prevent stack overflow
	// on adversarially nested request payloads.
	maxStrictJSONDepth = 512
	// maxNestedJSONStringDepth caps recursive decoding of JSON-encoded string
	// fields (such as nested or double-encoded tool arguments).
	maxNestedJSONStringDepth = 4
)

type strictJSONMeta struct {
	hasDuplicateKeys bool
	shadowedStrings  []string
	seenShadowed     map[string]struct{}
}

func (m *strictJSONMeta) addShadowedString(s string) {
	if s == "" {
		return
	}
	if m.seenShadowed == nil {
		m.seenShadowed = make(map[string]struct{})
	}
	if _, exists := m.seenShadowed[s]; exists {
		return
	}
	m.seenShadowed[s] = struct{}{}
	m.shadowedStrings = append(m.shadowedStrings, s)
}

func (m *strictJSONMeta) recordDuplicateEntry(key string, firstDup bool, prev, current any) {
	m.hasDuplicateKeys = true
	if firstDup {
		m.addShadowedString(key)
		harvestAllJSONStrings(prev, 0, m.addShadowedString)
	}
	harvestAllJSONStrings(current, 0, m.addShadowedString)
}

// decodeStrictJSONObject parses raw as a single top-level JSON object using a
// token-stream decoder. It rejects trailing tokens/bytes after the object,
// preserves exact numbers via json.Number, and records every string inside
// duplicate-key entries so shadowed secrets can never evade Airlock inspection.
func decodeStrictJSONObject(raw []byte) (map[string]any, strictJSONMeta, error) {
	if len(raw) >= fastStrictJSONMinBytes3338 {
		return decodeStrictJSONObjectFast3338(raw)
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()

	tok, err := dec.Token()
	if err != nil {
		return nil, strictJSONMeta{}, err
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return nil, strictJSONMeta{}, errors.New("top-level JSON payload must be an object")
	}

	var meta strictJSONMeta
	doc, err := decodeStrictJSONObjectBody(dec, 1, &meta)
	if err != nil {
		return nil, strictJSONMeta{}, err
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, strictJSONMeta{}, errors.New("trailing data after top-level JSON object")
	}
	return doc, meta, nil
}

func decodeStrictJSONObjectBody(dec *json.Decoder, depth int, meta *strictJSONMeta) (map[string]any, error) {
	if depth > maxStrictJSONDepth {
		return nil, errors.New("JSON nesting depth limit exceeded")
	}
	obj := make(map[string]any)
	var dupKeys map[string]struct{}
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return nil, err
		}
		key, ok := keyTok.(string)
		if !ok {
			return nil, errors.New("expected JSON object key string")
		}
		val, err := decodeStrictJSONValue(dec, depth+1, meta)
		if err != nil {
			return nil, err
		}
		if prev, exists := obj[key]; exists {
			if dupKeys == nil {
				dupKeys = make(map[string]struct{})
			}
			_, alreadyDup := dupKeys[key]
			dupKeys[key] = struct{}{}
			meta.recordDuplicateEntry(key, !alreadyDup, prev, val)
		}
		obj[key] = val
	}
	endTok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	if delim, ok := endTok.(json.Delim); !ok || delim != '}' {
		return nil, errors.New("expected closing JSON object brace")
	}
	return obj, nil
}

func decodeStrictJSONArrayBody(dec *json.Decoder, depth int, meta *strictJSONMeta) ([]any, error) {
	if depth > maxStrictJSONDepth {
		return nil, errors.New("JSON nesting depth limit exceeded")
	}
	items := make([]any, 0)
	for dec.More() {
		val, err := decodeStrictJSONValue(dec, depth+1, meta)
		if err != nil {
			return nil, err
		}
		items = append(items, val)
	}
	endTok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	if delim, ok := endTok.(json.Delim); !ok || delim != ']' {
		return nil, errors.New("expected closing JSON array bracket")
	}
	return items, nil
}

func decodeStrictJSONValue(dec *json.Decoder, depth int, meta *strictJSONMeta) (any, error) {
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	return finishStrictJSONValue(dec, tok, depth, meta)
}

func finishStrictJSONValue(dec *json.Decoder, tok json.Token, depth int, meta *strictJSONMeta) (any, error) {
	if delim, ok := tok.(json.Delim); ok {
		switch delim {
		case '{':
			return decodeStrictJSONObjectBody(dec, depth, meta)
		case '[':
			return decodeStrictJSONArrayBody(dec, depth, meta)
		default:
			return nil, errors.New("unexpected JSON delimiter")
		}
	}
	return tok, nil
}

type strictJSONSegment struct {
	value any
	meta  strictJSONMeta
}

type strictJSONStream struct {
	segments      []strictJSONSegment
	tail          string
	hasDuplicate  bool
	hasTrailing   bool
	malformedOnly bool
}

// decodeStrictJSONStream decodes all consecutive JSON values from raw along
// with any unconsumed non-whitespace trailing text and duplicate-key metadata.
func decodeStrictJSONStream(raw string) strictJSONStream {
	var stream strictJSONStream
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.UseNumber()

	for {
		offsetBefore := int(dec.InputOffset())
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			stream.tail = extractNonBlankTail(raw, offsetBefore)
			break
		}
		var segMeta strictJSONMeta
		val, valErr := finishStrictJSONValue(dec, tok, 1, &segMeta)
		if valErr != nil {
			stream.tail = extractNonBlankTail(raw, offsetBefore)
			break
		}
		if segMeta.hasDuplicateKeys {
			stream.hasDuplicate = true
		}
		stream.segments = append(stream.segments, strictJSONSegment{
			value: val,
			meta:  segMeta,
		})
	}

	stream.malformedOnly = len(stream.segments) == 0
	stream.hasTrailing = len(stream.segments) > 1 || (len(stream.segments) >= 1 && stream.tail != "")
	return stream
}

func extractNonBlankTail(raw string, offset int) string {
	if offset < 0 {
		offset = 0
	}
	if offset > len(raw) {
		return ""
	}
	tail := raw[offset:]
	if strings.TrimSpace(tail) == "" {
		return ""
	}
	return tail
}

func encodeCanonicalJSON(v any) ([]byte, error) {
	if encoded, ok, err := encodeCanonicalJSONFast3338(v); ok || err != nil {
		return encoded, err
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte{'\n'}), nil
}

func harvestAllJSONStrings(v any, jsonDepth int, emit func(string)) {
	switch typed := v.(type) {
	case string:
		emit(typed)
		if jsonDepth < maxNestedJSONStringDepth {
			harvestEmbeddedStringSecrets(typed, jsonDepth+1, emit)
		}
	case json.Number:
		if emitJSONNumberInspectionStringsWithOverflow3378(typed.String(), emit) {
			emit(strictJSONNumberCapOverflowMarker3386)
		}
	case map[string]any:
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			emit(k)
			if jsonDepth < maxNestedJSONStringDepth {
				harvestEmbeddedStringSecrets(k, jsonDepth+1, emit)
			}
			harvestAllJSONStrings(typed[k], jsonDepth, emit)
		}
	case []any:
		for _, item := range typed {
			harvestAllJSONStrings(item, jsonDepth, emit)
		}
	}
}

func harvestEmbeddedStringSecrets(s string, jsonDepth int, emit func(string)) {
	if unescaped, changed := unescapeJSONUnicodeEscapes(s); changed {
		emit(unescaped)
	}
	if !looksLikeJSONContainerOrString(s) {
		return
	}
	stream := decodeStrictJSONStream(s)
	for _, seg := range stream.segments {
		for _, shadowed := range seg.meta.shadowedStrings {
			emit(shadowed)
		}
		harvestAllJSONStrings(seg.value, jsonDepth, emit)
	}
	if stream.tail != "" && !(len(stream.segments) == 0 && stream.tail == s) {
		emit(stream.tail)
		if unescaped, changed := unescapeJSONUnicodeEscapes(stream.tail); changed {
			emit(unescaped)
		}
	}
}

func looksLikeJSONContainerOrString(s string) bool {
	n := len(s)
	i := 0
	for i < n {
		c := s[i]
		if c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f' {
			i++
			continue
		}
		break
	}
	if n-i < 2 {
		return false
	}
	first := s[i]
	if first < 0x80 {
		switch first {
		case '{', '[':
			end := n
			for end > i && (s[end-1] == ' ' || s[end-1] == '\t' || s[end-1] == '\n' || s[end-1] == '\r' || s[end-1] == '\v' || s[end-1] == '\f') {
				end--
			}
			return end-i >= 2
		case '"':
			trimmed := strings.TrimSpace(s[i:])
			if len(trimmed) < 2 {
				return false
			}
			// Large (>4 KiB) unescaped multi-quote prose/wrapped-token streams
			// without JSON escapes or containers (e.g. `"word" "word" ...`) reveal
			// no hidden JSON structure beyond what raw/wrapped scanners inspect,
			// whereas running json.NewDecoder on 70k string literals amplifies CPU.
			if len(trimmed) > 4096 &&
				strings.IndexByte(trimmed, '\\') < 0 &&
				strings.IndexByte(trimmed, '{') < 0 &&
				strings.IndexByte(trimmed, '[') < 0 &&
				strings.IndexByte(trimmed[1:len(trimmed)-1], '"') >= 0 {
				return false
			}
			return true
		default:
			return false
		}
	}
	trimmed := strings.TrimSpace(s[i:])
	if len(trimmed) < 2 {
		return false
	}
	switch trimmed[0] {
	case '{', '[':
		return true
	case '"':
		if len(trimmed) > 4096 &&
			strings.IndexByte(trimmed, '\\') < 0 &&
			strings.IndexByte(trimmed, '{') < 0 &&
			strings.IndexByte(trimmed, '[') < 0 &&
			strings.IndexByte(trimmed[1:len(trimmed)-1], '"') >= 0 {
			return false
		}
		return true
	default:
		return false
	}
}

func registerJSONEncodedStringKey(m map[string]any, key string, trusted opaqueTokenChecker, slots *[]textSlot) {
	raw, ok := m[key].(string)
	if !ok || raw == "" {
		return
	}
	registerJSONEncodedStringSlots(
		func() string {
			cur, _ := m[key].(string)
			return cur
		},
		func(v string) {
			m[key] = v
		},
		0,
		trusted,
		slots,
		nil,
	)
}

func registerJSONEncodedStringSlots(
	getRaw func() string,
	setRaw func(string),
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
	onCanonicalize func(),
) {
	raw := getRaw()
	if raw == "" {
		return
	}
	// Fast path for large (>4 KiB) flat JSON arrays of short pure [a-z]+[0-9]{1,4}
	// strings in Strict mode (e.g. nested_json_short_strings_500k): avoids
	// allocating 55k JSON nodes and 55k textSlots while still auditing every
	// element and cross-element concatenation for P0-3 secrets.
	if isStrictMode3595(trusted) && len(raw) > 4096 {
		if handled, fullySimple := scanFlatJSONStringArray3595(raw, depth, trusted, slots); handled && fullySimple {
			*slots = append(*slots, textSlot{
				get: getRaw,
				set: setRaw,
			})
			return
		}
	}
	stream := decodeStrictJSONStream(raw)
	if stream.malformedOnly {
		registerRawOrUnescapedSlot(getRaw, setRaw, trusted, slots)
		return
	}

	segValues := make([]any, len(stream.segments))
	for i, seg := range stream.segments {
		segValues[i] = seg.value
	}
	tailVal := stream.tail

	reencodeAll := func() {
		var buf bytes.Buffer
		for i, val := range segValues {
			encoded, err := encodeCanonicalJSON(val)
			if err != nil {
				return
			}
			if i > 0 {
				buf.WriteByte('\n')
			}
			buf.Write(encoded)
		}
		if tailVal != "" {
			buf.WriteString(tailVal)
		}
		setRaw(buf.String())
	}

	propagateCanonical := func() {
		reencodeAll()
		if onCanonicalize != nil {
			onCanonicalize()
		}
	}

	// Canonicalize immediately whenever duplicate JSON keys appeared inside the
	// embedded payload so shadowed values cannot survive into forwarded output.
	if stream.hasDuplicate {
		propagateCanonical()
	}

	for _, seg := range stream.segments {
		appendReadOnlyInspectionSlots(seg.meta.shadowedStrings, slots, trusted)
	}

	for i := range segValues {
		idx := i
		switch segVal := segValues[idx].(type) {
		case string:
			registerPromptStringValue(
				func() string {
					cur, _ := segValues[idx].(string)
					return cur
				},
				func(nv string) {
					segValues[idx] = nv
					reencodeAll()
				},
				depth+1,
				trusted,
				slots,
				propagateCanonical,
			)
		case json.Number:
			appendJSONNumberInspectionSlotWithTracker(segVal, trusted, slots)
		case map[string]any, []any:
			var subSlots []textSlot
			collectPromptAllStrings(segVal, depth+1, &subSlots, propagateCanonical, trusted)
			for _, sub := range subSlots {
				s := sub
				var setFn func(string)
				if s.set != nil {
					setFn = func(nv string) {
						s.set(nv)
						reencodeAll()
					}
				}
				*slots = append(*slots, textSlot{
					get:            s.get,
					set:            setFn,
					structuredOnly: s.structuredOnly,
				})
			}
		}
	}

	if tailVal != "" {
		registerRawOrUnescapedSlot(
			func() string { return tailVal },
			func(nv string) {
				tailVal = nv
				reencodeAll()
			},
			trusted,
			slots,
		)
	}
}

func registerRawOrUnescapedSlot(getRaw func() string, setRaw func(string), trusted opaqueTokenChecker, slots *[]textSlot) {
	raw := getRaw()
	if raw == "" {
		return
	}
	if unescaped, changed := unescapeJSONUnicodeEscapes(raw); changed {
		*slots = append(*slots, textSlot{
			get: func() string { return unescaped },
			set: func(nv string) { setRaw(nv) },
		})
		appendStringEncodedInspectionSlots(unescaped, trusted, slots)
		return
	}
	*slots = append(*slots, textSlot{
		get: getRaw,
		set: setRaw,
	})
	appendStringEncodedInspectionSlots(raw, trusted, slots)
}

func registerPromptStringValue(
	getVal func() string,
	setVal func(string),
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
	onCanonicalize func(),
) {
	val := getVal()
	if val == "" {
		return
	}
	if looksLikeJSONContainerOrString(val) {
		if depth < maxNestedJSONStringDepth {
			registerJSONEncodedStringSlots(getVal, setVal, depth, trusted, slots, onCanonicalize)
			return
		}
		if _, ok := decodeNestedJSONForStrict(val, depth); ok && trusted != nil {
			trusted(strictNestedDepthRecordKind, "nested_json_depth_exceeded")
		}
	}
	*slots = append(*slots, textSlot{
		get: getVal,
		set: setVal,
	})
	if unescaped, changed := unescapeJSONUnicodeEscapes(val); changed {
		appendReadOnlyTextSlot(unescaped, false, slots)
		appendStringEncodedInspectionSlots(unescaped, trusted, slots)
	}
	appendStringEncodedInspectionSlots(val, trusted, slots)
}

func appendScalarInspectionSlots(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if raw == "" {
		return
	}
	appendReadOnlyTextSlot(raw, false, slots)
	if len(raw) > 4096 && looksLikeJSONContainerOrString(raw) && depth < maxNestedJSONStringDepth {
		if handled, fullySimple := scanFlatJSONStringArray3595(raw, depth, trusted, slots); handled {
			if !fullySimple {
				appendStringEncodedInspectionSlots(raw, trusted, slots)
			}
			return
		}
	}
	appendStringEncodedInspectionSlots(raw, trusted, slots)
	appendNestedJSONReadOnlySlots(raw, depth, trusted, slots)
}

func appendNestedJSONReadOnlySlots(raw string, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if !looksLikeJSONContainerOrString(raw) || (trusted != nil && trusted(strictDoSAbortedQueryKind, "")) {
		return
	}
	if depth >= maxNestedJSONStringDepth {
		if _, ok := decodeNestedJSONForStrict(raw, depth); ok && trusted != nil {
			trusted(strictNestedDepthRecordKind, "nested_json_depth_exceeded")
		}
		return
	}
	if handled, _ := scanFlatJSONStringArray3595(raw, depth, trusted, slots); handled {
		return
	}
	harvestEmbeddedStringSecrets(raw, depth+1, func(s string) {
		if s == strictJSONNumberCapOverflowMarker3386 {
			if trusted != nil {
				trusted(strictOversizedBase64RecordKind, "oversized_base64")
			}
			return
		}
		appendReadOnlyTextSlot(s, false, slots)
		appendStringEncodedInspectionSlots(s, trusted, slots)
	})
}

func collectPromptAllStrings(v any, depth int, slots *[]textSlot, onCanonicalize func(), trustedOpt ...opaqueTokenChecker) {
	var trusted opaqueTokenChecker
	if len(trustedOpt) > 0 {
		trusted = trustedOpt[0]
	}
	switch typed := v.(type) {
	case string:
		appendScalarInspectionSlots(typed, depth, trusted, slots)
	case json.Number:
		appendJSONNumberInspectionSlotWithTracker(typed, trusted, slots)
	case map[string]any:
		inspectJSONStringMap3595(typed, trusted, slots)
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, origKey := range keys {
			currentKey := origKey
			val := typed[origKey]
			if _, ok := val.(string); ok {
				registerPromptStringValue(
					func() string {
						s, _ := typed[currentKey].(string)
						return s
					},
					func(nv string) {
						typed[currentKey] = nv
					},
					depth,
					trusted,
					slots,
					onCanonicalize,
				)
			} else {
				collectPromptAllStrings(val, depth, slots, onCanonicalize, trusted)
			}
			registerMapKeyRenameSlot(typed, &currentKey, depth, trusted, slots, onCanonicalize)
		}
	case []any:
		inspectJSONStringSlice3595(typed, trusted, slots)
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
					depth,
					trusted,
					slots,
					onCanonicalize,
				)
			} else {
				collectPromptAllStrings(item, depth, slots, onCanonicalize, trusted)
			}
		}
	}
}

func registerMapKeyRenameSlot(
	m map[string]any,
	currentKey *string,
	depth int,
	trusted opaqueTokenChecker,
	slots *[]textSlot,
	onCanonicalize func(),
) {
	getKey := func() string { return *currentKey }
	setKey := func(nv string) {
		if nv == *currentKey {
			return
		}
		entryVal := m[*currentKey]
		delete(m, *currentKey)
		targetKey := nv
		if _, exists := m[targetKey]; exists {
			for suffix := 2; ; suffix++ {
				candidate := fmt.Sprintf("%s_%d", nv, suffix)
				if _, taken := m[candidate]; !taken {
					targetKey = candidate
					break
				}
			}
		}
		m[targetKey] = entryVal
		*currentKey = targetKey
	}
	registerPromptStringValue(getKey, setKey, depth, trusted, slots, onCanonicalize)
}

func appendReadOnlyInspectionSlots(values []string, slots *[]textSlot, trustedOpt ...opaqueTokenChecker) {
	var trusted opaqueTokenChecker
	if len(trustedOpt) > 0 {
		trusted = trustedOpt[0]
	}
	var shadowedSet func(string)
	if trusted == nil || !trusted(strictModeQueryKind3386, "") {
		shadowedSet = func(string) {}
	}
	startIdx := len(*slots)
	for _, s := range values {
		if s == "" {
			continue
		}
		if s == strictJSONNumberCapOverflowMarker3386 {
			if trusted != nil {
				trusted(strictOversizedBase64RecordKind, "oversized_base64")
			}
			continue
		}
		text := s
		*slots = append(*slots, textSlot{
			get: func() string { return text },
			set: shadowedSet,
		})
		if unescaped, changed := unescapeJSONUnicodeEscapes(text); changed {
			u := unescaped
			*slots = append(*slots, textSlot{
				get: func() string { return u },
				set: shadowedSet,
			})
			appendStringEncodedInspectionSlots(u, trusted, slots)
		}
		appendStringEncodedInspectionSlots(text, trusted, slots)
		appendNestedJSONReadOnlySlots(text, 0, trusted, slots)
		if trusted != nil && stringHasStrictOpaqueDataURI(text) {
			trusted(strictDataURIRecordKind, "data_uri")
		}
	}
	if trusted != nil && startIdx < len(*slots) {
		recordStrictOpaqueDataURIs((*slots)[startIdx:], trusted)
	}
}

func isKnownTopLevelUserTextKey(key string) bool {
	switch key {
	case "user", "stop", "stop_sequences", "extra_body", "prediction", "developer", "prompt":
		return true
	default:
		return false
	}
}

func isKnownNumericOrBoolTopLevelKey(key string) bool {
	switch key {
	case "temperature",
		"top_p",
		"top_k",
		"n",
		"max_tokens",
		"max_completion_tokens",
		"max_output_tokens",
		"max_tool_calls",
		"presence_penalty",
		"frequency_penalty",
		"seed",
		"stream",
		"store",
		"background",
		"parallel_tool_calls",
		"logprobs",
		"top_logprobs",
		"logit_bias",
		"stream_options":
		return true
	default:
		return false
	}
}

// isKnownContentObjectMetadataKey lists protocol keys whose values are
// explicitly inspected by walkContentObject, collectContentMultimodalSlots, or
// collectContentMetadataSlots so collectExtraContentObjectSlots does not
// double-scan or rename schema key names. Every key listed here must have its
// value scanned by one of those collectors.
func isKnownContentObjectMetadataKey(key string) bool {
	switch key {
	case "text",
		"input_text",
		"output_text",
		"summary_text",
		"partial_json",
		"transcript",
		"arguments",
		"content",
		"output",
		"thinking",
		"reasoning",
		"reasoning_content",
		"summary",
		"refusal",
		"function_call",
		"function",
		"tool_calls",
		"audio",
		"input_audio",
		"input",
		"metadata",
		"role",
		"type",
		"id",
		"call_id",
		"tool_use_id",
		"tool_call_id",
		"item_id",
		"file_id",
		"container_id",
		"name",
		"status",
		"signature",
		"data",
		"encrypted_content",
		"encrypted_index",
		"source",
		"image_url",
		"file",
		"file_data",
		"file_url",
		"fileUrl",
		"audio_url",
		"audioUrl",
		"url",
		"cache_control",
		"citations",
		"annotations",
		"is_error",
		"index",
		"format",
		"detail",
		"media_type",
		"mime_type",
		"mimeType",
		"mediaType",
		"content_type",
		"contentType",
		"inlineData",
		"inline_data",
		"fileData",
		"b64_json",
		"b64Json",
		"thoughtSignature",
		"thought_signature",
		"output_index",
		"content_index",
		"finish_reason",
		"stop_reason",
		"usage",
		"logprobs":
		return true
	default:
		return false
	}
}

func collectExtraContentObjectSlots(m map[string]any, trusted opaqueTokenChecker, slots *[]textSlot) {
	keys := make([]string, 0, len(m))
	for k := range m {
		if isKnownContentObjectMetadataKey(k) || isMediaTypeFieldKey(k) || isThoughtSignatureFieldKey(k) {
			continue
		}
		keys = append(keys, k)
	}
	if len(keys) == 0 {
		return
	}
	slices.Sort(keys)
	for _, origKey := range keys {
		currentKey := origKey
		val := m[origKey]
		if _, ok := val.(string); ok {
			registerPromptStringValue(
				func() string {
					s, _ := m[currentKey].(string)
					return s
				},
				func(nv string) {
					m[currentKey] = nv
				},
				0,
				trusted,
				slots,
				nil,
			)
		} else {
			collectDeepPromptStrings(val, 0, trusted, slots)
		}
		registerMapKeyRenameSlot(m, &currentKey, 0, trusted, slots, nil)
	}
}

// unescapeJSONUnicodeEscapes decodes \uXXXX sequences (including UTF-16
// surrogate pairs) in malformed or non-JSON text so unicode-escaped secrets
// cannot evade deterministic detection.
func unescapeJSONUnicodeEscapes(s string) (string, bool) {
	first := strings.Index(s, `\u`)
	if first < 0 {
		return s, false
	}
	var b strings.Builder
	changed := false
	written := 0
	for i := first; i+5 < len(s); {
		rel := strings.Index(s[i:], `\u`)
		if rel < 0 {
			break
		}
		pos := i + rel
		if pos+5 >= len(s) {
			break
		}
		r1, ok := parseHex4(s[pos+2 : pos+6])
		if !ok {
			i = pos + 2
			continue
		}
		if !changed {
			b.Grow(len(s))
			changed = true
		}
		b.WriteString(s[written:pos])
		if utf16.IsSurrogate(r1) && r1 >= 0xD800 && r1 <= 0xDBFF &&
			pos+11 < len(s) && s[pos+6] == '\\' && s[pos+7] == 'u' {
			if r2, ok2 := parseHex4(s[pos+8 : pos+12]); ok2 && r2 >= 0xDC00 && r2 <= 0xDFFF {
				b.WriteRune(utf16.DecodeRune(r1, r2))
				written = pos + 12
				i = written
				continue
			}
		}
		if utf16.IsSurrogate(r1) {
			b.WriteRune(utf8.RuneError)
		} else {
			b.WriteRune(r1)
		}
		written = pos + 6
		i = written
	}
	if !changed {
		return s, false
	}
	b.WriteString(s[written:])
	return b.String(), true
}

func parseHex4(s string) (rune, bool) {
	if len(s) != 4 {
		return 0, false
	}
	var val rune
	for i := 0; i < 4; i++ {
		c := s[i]
		var digit rune
		switch {
		case c >= '0' && c <= '9':
			digit = rune(c - '0')
		case c >= 'a' && c <= 'f':
			digit = rune(c-'a') + 10
		case c >= 'A' && c <= 'F':
			digit = rune(c-'A') + 10
		default:
			return 0, false
		}
		val = (val << 4) | digit
	}
	return val, true
}
