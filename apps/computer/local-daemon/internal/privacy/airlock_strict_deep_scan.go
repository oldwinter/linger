package privacy

import (
	"bytes"
	"encoding/json"
	"mime"
	"slices"
	"strings"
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
					trusted,
					slots,
					nil,
				)
			} else {
				collectDeepPromptStrings(val, 0, trusted, slots)
			}
		}
		if !isKnownTopLevelProtocolKeyName(origKey) {
			registerMapKeyRenameSlot(doc, &currentKey, 0, trusted, slots, nil)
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
			collectCompactTopLevelIDValue(raw, false, trusted, slots)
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
	collectCompactTopLevelIDValue(raw, allowSlash, trusted, slots)
}

func collectCompactTopLevelIDValue(raw string, allowSlash bool, trusted opaqueTokenChecker, slots *[]textSlot) {
	if raw == "" {
		return
	}
	if !isCompactTopLevelIDToken(raw, allowSlash) {
		if len(raw) <= 4096 {
			appendCompactTokenSubScans(raw, trusted, slots)
		}
		appendCompactShiftedBase64Slots3378(raw, trusted, slots)
		appendScalarInspectionSlots(raw, 0, trusted, slots)
		return
	}
	appendReadOnlyTextSlot(raw, true, slots)
	appendCompactTokenSubScans(raw, trusted, slots)
	appendCompactShiftedBase64Slots3378(raw, trusted, slots)
	appendStandaloneBase64InspectionSlots(raw, trusted, slots)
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

// appendCompactTokenSubScans inspects separator-delimited sub-segments,
// bounded adjacent multi-segment slices, and base64-encoded segments inside
// compact ID tokens (e.g. "v1.AKIA...", "cache_ghp_...", "AKIA...-prod",
// "v1.<b64>", "x_sk_live_..._20250919", "toolu-123-45-6789") in strictly O(N)
// linear time and slot bytes while preserving underscore- and hyphen-prefixed
// secret patterns intact.
func appendCompactTokenSubScans(raw string, trusted opaqueTokenChecker, slots *[]textSlot) {
	if needsInvisibleOrFullwidthNormalize(raw) {
		if norm := normalizeInvisibleAndFullwidth(raw); norm != "" && norm != raw {
			appendCompactTokenSubScans(norm, trusted, slots)
		}
	}
	seen := map[string]struct{}{raw: {}}
	seenB64 := map[string]struct{}{raw: {}}
	emitStructured := func(s string) {
		if len(s) < 8 {
			return
		}
		if _, dup := seen[s]; dup {
			return
		}
		seen[s] = struct{}{}
		appendReadOnlyTextSlot(s, true, slots)
	}
	subB64Trusted := compactSubScanBase64Tracker(raw, trusted)
	emitBase64 := func(s string) {
		if len(s) < 12 {
			return
		}
		if _, dup := seenB64[s]; dup {
			return
		}
		seenB64[s] = struct{}{}
		appendStandaloneBase64InspectionSlots(s, subB64Trusted, slots)
	}

	if strings.ContainsAny(raw, "./:") {
		emitStructured(strings.NewReplacer(".", " ", "/", " ", ":", " ").Replace(raw))
	}
	if strings.ContainsAny(raw, "_/.:") {
		emitStructured(strings.NewReplacer("_", " ", "/", " ", ":", " ", ".", " ").Replace(raw))
	}
	if strings.ContainsAny(raw, "-/.:") {
		emitStructured(strings.NewReplacer("-", " ", "/", " ", ":", " ", ".", " ").Replace(raw))
	}

	type segRange struct{ start, end int }
	var segs []segRange
	segStart := 0
	for i := 0; i <= len(raw); i++ {
		if i == len(raw) || raw[i] == '_' || raw[i] == '-' || raw[i] == '.' || raw[i] == '/' || raw[i] == ':' {
			if i > segStart {
				segs = append(segs, segRange{start: segStart, end: i})
			}
			segStart = i + 1
		}
	}
	if len(segs) <= 1 {
		return
	}

	// Emit fixed-window contiguous slices (1..4 segments) so total emitted
	// bytes remain bounded by O(N) even on inputs with dozens of delimiters,
	// while still isolating multi-segment secrets (ghp_..., sk_live_...,
	// github_pat_..., sk-proj-..., sk-ant-api03-..., xoxb-..., 123-45-6789,
	// JWTs, and delimited base64 payloads).
	const maxCompactSubScanWindow = 4
	for w := 1; w <= maxCompactSubScanWindow && w <= len(segs); w++ {
		for i := 0; i+w <= len(segs); i++ {
			span := raw[segs[i].start:segs[i+w-1].end]
			if len(span) >= 8 {
				emitStructured(span)
			}
			if len(span) >= 12 {
				emitBase64(span)
			}
		}
	}

	// Also test hard-delimiter segments (keeping URL-safe base64 '-' and '_').
	start := 0
	for i := 0; i <= len(raw); i++ {
		if i == len(raw) || raw[i] == '.' || raw[i] == '/' || raw[i] == ':' {
			if i-start >= 12 {
				emitBase64(raw[start:i])
			}
			start = i + 1
		}
	}

	// Scan from known secret prefixes across the remaining tail so 5+ segment
	// keys (e.g. call-sk-ant-api03-a1b2-c3d4-e5f6-g7h8) are never truncated.
	segStarts := make([]int, len(segs))
	segEnds := make([]int, len(segs))
	for i, s := range segs {
		segStarts[i] = s.start
		segEnds[i] = s.end
	}
	appendCompactSecretPrefixTailScans(raw, segStarts, segEnds, emitStructured)

	// For provider-ID tokens (call_*, resp_*, toolu_*, msg_*, etc.), also
	// probe 1..3-byte modulo-4 shifts after every '_'/'-' delimiter so shifted
	// Base64 secrets or dense invalid-UTF-8 binary cannot hide in call_id or
	// previous_response_id fields.
	if isKnownProviderIDPrefixToken(raw) && !isKnownPureHexProviderID3290(raw) {
		overflow := visitProviderIDShiftedCandidates3366(raw, func(cand string, _ int) {
			emitBase64(cand)
		})
		if overflow && trusted != nil {
			trusted(strictOversizedBase64RecordKind, "oversized_base64")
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

func appendJSONNumberInspectionSlotWithTracker(num json.Number, trusted opaqueTokenChecker, slots *[]textSlot) {
	overflow := emitJSONNumberInspectionStringsWithOverflow3378(num.String(), func(s string) {
		appendReadOnlyTextSlot(s, true, slots)
	})
	if overflow && trusted != nil {
		trusted(strictOversizedBase64RecordKind, "oversized_base64")
	}
}

// collectDeepPromptStrings recursively collects text slots across arbitrary
// request subtrees while honoring opaque-token provenance, media-type
// parameter decoding, Gemini inlineData/thoughtSignature fields, bare
// json.Number literals, and MIME/CRLF-wrapped standalone base64 payloads.
func collectDeepPromptStrings(v any, depth int, trusted opaqueTokenChecker, slots *[]textSlot) {
	if depth > maxStrictJSONDepth || v == nil {
		return
	}
	switch typed := v.(type) {
	case string:
		appendScalarInspectionSlots(typed, 0, trusted, slots)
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
			collectDeepMapEntry(typed, &currentKey, depth, trusted, slots)
		}
	case []any:
		inspectJSONContentSlice3595(typed, trusted, slots)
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
					trusted,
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
	normKey := normalizeFieldKey(origKey)

	switch {
	case isMediaTypeFieldKey(origKey):
		collectMediaTypeFieldSlots(m, origKey, trusted, slots)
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
		collectStringOrNestedSlots(m, origKey, true, trusted, slots)
		return
	case normKey == "inlinedata":
		collectInlineDataSlots(m, origKey, trusted, slots)
		return
	case normKey == "filedata" || normKey == "b64json":
		collectStringOrNestedSlots(m, origKey, true, trusted, slots)
		return
	case origKey == "result" && normalizeFieldKey(blockType) == "imagegenerationcall":
		collectStringOrNestedSlots(m, origKey, true, trusted, slots)
		return
	case origKey == "type":
		if raw, isStr := val.(string); isStr && isDatedProtocolTag(raw) {
			appendReadOnlyTextSlot(raw, true, slots)
			appendCompactTokenSubScans(raw, trusted, slots)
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
			trusted,
			slots,
			nil,
		)
	} else {
		collectDeepPromptStrings(val, depth+1, trusted, slots)
	}
	registerMapKeyRenameSlot(m, currentKey, 0, trusted, slots, nil)
}

func collectInlineDataSlots(m map[string]any, key string, trusted opaqueTokenChecker, slots *[]textSlot) {
	val, exists := m[key]
	if !exists || val == nil {
		return
	}
	obj, ok := val.(map[string]any)
	if !ok {
		collectStringOrNestedSlots(m, key, true, trusted, slots)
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
			collectStringOrNestedSlots(obj, "data", true, trusted, slots)
		case isMediaTypeFieldKey(k):
			collectMediaTypeFieldSlots(obj, k, trusted, slots)
		default:
			appendScalarInspectionSlots(k, 0, trusted, slots)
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

func looksLikeStandaloneBase64(raw string) bool {
	return looksLikeStandaloneBase643236(raw)
}

// collectMediaTypeParametersResilient extracts inspection slots for every
// non-charset MIME parameter even when the MIME header is malformed.
func collectMediaTypeParametersResilient(raw string, trusted opaqueTokenChecker, slots *[]textSlot) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return
	}
	seen := make(map[string]struct{})
	emitParam := func(k, v string) {
		keyNorm := strings.TrimSpace(k)
		valNorm := unquoteMIMEParamValue(v)
		if equalFoldASCII(keyNorm, "charset") && isAllowedTextCharset(valNorm) {
			return
		}
		sig := keyNorm + "=" + valNorm
		if _, dup := seen[sig]; dup {
			return
		}
		seen[sig] = struct{}{}
		appendReadOnlyTextSlot(keyNorm, false, slots)
		appendReadOnlyTextSlot(valNorm, false, slots)
		appendDecodedInspectionSlot(valNorm, true, trusted, slots)
		if unescaped, pctChanged, _ := lenientPercentDecode(valNorm, false); pctChanged && unescaped != valNorm {
			appendReadOnlyTextSlot(unescaped, false, slots)
			appendDecodedInspectionSlot(unescaped, true, trusted, slots)
		}
		emitInvalidPercentBreakVariants3290(valNorm, false, func(broken string) {
			if broken != valNorm {
				appendReadOnlyTextSlot(broken, false, slots)
				appendDecodedInspectionSlot(broken, true, trusted, slots)
			}
		})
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
			appendDecodedInspectionSlot(tok, true, trusted, slots)
		}
	}
}

// collectDataURIParameterSlots inspects the media type and every non-charset
// parameter of a data: URI header so secret-bearing parameters (including
// base64- or percent-encoded payloads such as x-exfil=MTIzLTQ1LTY3ODk) are
// caught in Strict, Standard, and Permissive modes alike.
func collectDataURIParameterSlots(raw string, trusted opaqueTokenChecker, slots *[]textSlot) {
	if !isDataURI(raw) {
		return
	}
	header, _, found := strings.Cut(strings.TrimSpace(raw)[5:], ",")
	if !found || strings.TrimSpace(header) == "" {
		return
	}
	parts := strings.Split(header, ";")
	baseMT := strings.TrimSpace(parts[0])
	if baseMT != "" && !equalFoldASCII(baseMT, "base64") && !isCanonicalCleanMediaType(baseMT) {
		appendReadOnlyTextSlot(baseMT, false, slots)
		if unescaped, pctChanged, _ := lenientPercentDecode(baseMT, false); pctChanged && unescaped != baseMT {
			appendReadOnlyTextSlot(unescaped, false, slots)
			appendDecodedInspectionSlot(unescaped, true, trusted, slots)
		}
	}
	for _, part := range parts[1:] {
		tok := strings.TrimSpace(part)
		if tok == "" || equalFoldASCII(tok, "base64") {
			continue
		}
		if k, v, hasEq := strings.Cut(tok, "="); hasEq {
			valNorm := unquoteMIMEParamValue(v)
			if equalFoldASCII(strings.TrimSpace(k), "charset") && isAllowedTextCharset(valNorm) {
				continue
			}
			appendReadOnlyTextSlot(tok, false, slots)
			appendReadOnlyTextSlot(strings.TrimSpace(k), false, slots)
			appendReadOnlyTextSlot(valNorm, false, slots)
			appendDecodedInspectionSlot(valNorm, true, trusted, slots)
			if unescaped, pctChanged, _ := lenientPercentDecode(valNorm, false); pctChanged && unescaped != valNorm {
				appendReadOnlyTextSlot(unescaped, false, slots)
				appendDecodedInspectionSlot(unescaped, true, trusted, slots)
			}
			emitInvalidPercentBreakVariants3290(valNorm, false, func(broken string) {
				if broken != valNorm {
					appendReadOnlyTextSlot(broken, false, slots)
					appendDecodedInspectionSlot(broken, true, trusted, slots)
				}
			})
		} else {
			appendReadOnlyTextSlot(tok, false, slots)
			appendDecodedInspectionSlot(tok, true, trusted, slots)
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
