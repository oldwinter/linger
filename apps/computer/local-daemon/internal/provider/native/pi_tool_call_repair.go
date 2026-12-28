package native

import (
	"encoding/json"
	"strings"
)

const (
	piRawToolCallMaxScanBytes  = 256 * 1024
	piRawToolCallMaxBlockBytes = 32 * 1024
	piRawToolCallMaxCalls      = 8
	piRawToolCallMaxDepth      = 16
	piRawToolCallMaxNameBytes  = 128

	piRawToolCallOpenTag        = "<tool_call>"
	piRawToolCallCloseTag       = "</tool_call>"
	piRawSpecialToolCallOpenTag = "<|tool_call|>"
	piRawSpecialToolCallClose   = "<|/tool_call|>"
)

var piRawToolCallForbiddenKeys = map[string]bool{
	"__proto__":   true,
	"constructor": true,
	"prototype":   true,
}

var piNonLocalCloudProviders = map[string]bool{
	"anthropic":  true,
	"openai":     true,
	"google":     true,
	"gemini":     true,
	"xai":        true,
	"openrouter": true,
	"bedrock":    true,
	"vertex":     true,
	"deepseek":   true,
	"mistral":    true,
	"groq":       true,
	"together":   true,
	"fireworks":  true,
	"azure":      true,
	"cohere":     true,
}

type piRawToolCallBlock struct {
	Kind  string
	Start int
	End   int
	Raw   string
}

type piRepairedToolCall struct {
	Name      string
	Arguments map[string]any
}

type piRawToolCallScan struct {
	Blocks            []piRawToolCallBlock
	Malformed         bool
	ExceededBounds    bool
	UnclosedJSONLike  bool
	OversizedJSONLike bool
}

func piIsExplicitNonLocalProviderOrModel(provider, model string) bool {
	p := strings.ToLower(strings.TrimSpace(provider))
	m := strings.ToLower(strings.TrimSpace(model))
	if p != "" {
		if IsByokPiProvider(p) || p == "extgw-magpie" || piNonLocalCloudProviders[p] {
			return true
		}
	}
	if m != "" {
		if m == "localmodels-byok" || strings.HasPrefix(m, "localmodels-byok/") || strings.HasSuffix(m, "/localmodels-byok") {
			return true
		}
		if mp, _, ok := strings.Cut(m, "/"); ok {
			mp = strings.TrimSpace(mp)
			if IsByokPiProvider(mp) || mp == "extgw-magpie" || piNonLocalCloudProviders[mp] {
				return true
			}
		}
	}
	return false
}

// piIsLocalRawToolCallModel reports whether raw textual <tool_call> recovery
// applies to the turn's model. Only local managed and oMLX/MLX models qualify;
// cloud providers, BYOK endpoints, and external gateways always return false.
func piIsLocalRawToolCallModel(localEngine, pinnedModel, provider, model string) bool {
	if piIsExplicitNonLocalProviderOrModel(provider, model) || piIsExplicitNonLocalProviderOrModel("", pinnedModel) {
		return false
	}
	if IsLocalManagedPiProvider(provider) || IsLocalManagedPiModel(pinnedModel) {
		return true
	}
	qualified := piQualifiedModel(provider, model)
	if IsLocalManagedPiModel(qualified) || IsOMLXPiModel(qualified) || IsOMLXPiModel(pinnedModel) {
		return true
	}
	return normalizePiLocalEngine(localEngine) != ""
}

func piAsciiLowerByte(b byte) byte {
	if b >= 'A' && b <= 'Z' {
		return b + ('a' - 'A')
	}
	return b
}

func piMatchesASCIICaseInsensitiveAt(text string, pos int, lowerTarget string) bool {
	n := len(lowerTarget)
	if pos < 0 || pos+n > len(text) {
		return false
	}
	for i := 0; i < n; i++ {
		if piAsciiLowerByte(text[pos+i]) != lowerTarget[i] {
			return false
		}
	}
	return true
}

func piFindLineEnd(text string, pos int) int {
	if idx := strings.IndexByte(text[pos:], '\n'); idx >= 0 {
		return pos + idx
	}
	return len(text)
}

type piFenceOpen struct {
	fenceChar    byte
	fenceLen     int
	info         string
	contentStart int
}

func piMatchFenceOpenAtLineStart(text string, lineStart int) (piFenceOpen, bool) {
	n := len(text)
	i := lineStart
	spaces := 0
	for i < n && text[i] == ' ' && spaces < 3 {
		i++
		spaces++
	}
	if i >= n {
		return piFenceOpen{}, false
	}
	ch := text[i]
	if ch != '`' && ch != '~' {
		return piFenceOpen{}, false
	}
	count := 0
	for i+count < n && text[i+count] == ch {
		count++
	}
	if count < 3 {
		return piFenceOpen{}, false
	}
	lineEnd := piFindLineEnd(text, i+count)
	infoRaw := strings.TrimSuffix(text[i+count:lineEnd], "\r")
	if ch == '`' && strings.IndexByte(infoRaw, '`') >= 0 {
		return piFenceOpen{}, false
	}
	contentStart := lineEnd
	if lineEnd < n {
		contentStart = lineEnd + 1
	}
	return piFenceOpen{
		fenceChar:    ch,
		fenceLen:     count,
		info:         strings.ToLower(strings.TrimSpace(infoRaw)),
		contentStart: contentStart,
	}, true
}

func piMatchFenceCloseAtLineStart(text string, lineStart int, fenceChar byte, fenceLen int) int {
	n := len(text)
	i := lineStart
	spaces := 0
	for i < n && text[i] == ' ' && spaces < 3 {
		i++
		spaces++
	}
	count := 0
	for i+count < n && text[i+count] == fenceChar {
		count++
	}
	if count < fenceLen {
		return -1
	}
	j := i + count
	for j < n {
		switch text[j] {
		case ' ', '\t', '\r':
			j++
		case '\n':
			return j + 1
		default:
			return -1
		}
	}
	return n
}

func piIsBlockquoteAtLineStart(text string, lineStart int) bool {
	n := len(text)
	i := lineStart
	spaces := 0
	for i < n && text[i] == ' ' && spaces < 3 {
		i++
		spaces++
	}
	return i < n && text[i] == '>'
}

func piFindInlineCodeSpanEnd(text string, start int) int {
	n := len(text)
	tickLen := 0
	for start+tickLen < n && text[start+tickLen] == '`' {
		tickLen++
	}
	i := start + tickLen
	for i < n {
		if text[i] == '\n' {
			j := i + 1
			for j < n && (text[j] == ' ' || text[j] == '\t' || text[j] == '\r') {
				j++
			}
			if j < n && text[j] == '\n' {
				return -1
			}
			i++
			continue
		}
		if text[i] == '`' {
			run := 0
			for i+run < n && text[i+run] == '`' {
				run++
			}
			if run == tickLen {
				return i + run
			}
			i += run
			continue
		}
		i++
	}
	return -1
}

func piFindTagBlockClose(text string, contentStart int, openLower, closeLower string, maxBlockBytes int) (closePos int, nested bool) {
	limit := min(len(text), contentStart+maxBlockBytes+len(closeLower))
	inString := false
	escaped := false
	fallbackClose := -1
	for i := contentStart; i < limit; i++ {
		ch := text[i]
		if inString {
			if escaped {
				escaped = false
			} else if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inString = false
			} else if fallbackClose == -1 && ch == '<' && piMatchesASCIICaseInsensitiveAt(text, i, closeLower) {
				fallbackClose = i
			}
			continue
		}
		if ch == '"' {
			inString = true
			continue
		}
		if ch == '<' {
			if piMatchesASCIICaseInsensitiveAt(text, i, closeLower) {
				return i, false
			}
			if piMatchesASCIICaseInsensitiveAt(text, i, openLower) {
				return -1, true
			}
		}
	}
	if fallbackClose != -1 {
		return fallbackClose, false
	}
	return -1, false
}

func piPayloadLooksJSONLike(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	trimmed = piUnwrapSingleInnerJSONFence(trimmed)
	if trimmed == "" {
		return false
	}
	return trimmed[0] == '{' || trimmed[0] == '['
}

// piExtractRawToolCallBlocks scans text in linear O(N) time for top-level raw
// <tool_call>, <|tool_call|>, and fenced ```tool_call blocks while skipping
// opaque markdown code fences, inline backtick spans, and blockquote lines.
func piExtractRawToolCallBlocks(text string) piRawToolCallScan {
	if len(text) == 0 {
		return piRawToolCallScan{}
	}
	if len(text) > piRawToolCallMaxScanBytes {
		return piRawToolCallScan{ExceededBounds: true}
	}
	var res piRawToolCallScan
	n := len(text)
	i := 0
	atLineStart := true
	for i < n {
		if atLineStart {
			if piIsBlockquoteAtLineStart(text, i) {
				lineEnd := piFindLineEnd(text, i)
				if lineEnd < n {
					i = lineEnd + 1
				} else {
					i = n
				}
				atLineStart = true
				continue
			}
			if fence, ok := piMatchFenceOpenAtLineStart(text, i); ok {
				blockStart := i
				lineCursor := fence.contentStart
				closeEnd := -1
				closeLineStart := -1
				for lineCursor < n {
					if matchedEnd := piMatchFenceCloseAtLineStart(text, lineCursor, fence.fenceChar, fence.fenceLen); matchedEnd != -1 {
						closeLineStart = lineCursor
						closeEnd = matchedEnd
						break
					}
					nextEnd := piFindLineEnd(text, lineCursor)
					if nextEnd < n {
						lineCursor = nextEnd + 1
					} else {
						lineCursor = n
					}
				}
				if fence.info == "tool_call" {
					if closeEnd == -1 {
						res.Malformed = true
						sampleEnd := min(n, fence.contentStart+256)
						if piPayloadLooksJSONLike(text[fence.contentStart:sampleEnd]) {
							res.UnclosedJSONLike = true
						}
						break
					}
					raw := text[fence.contentStart:closeLineStart]
					if len(raw) > piRawToolCallMaxBlockBytes {
						res.ExceededBounds = true
						if piPayloadLooksJSONLike(raw[:min(len(raw), 256)]) {
							res.OversizedJSONLike = true
						}
						break
					}
					res.Blocks = append(res.Blocks, piRawToolCallBlock{
						Kind:  "fenced_tool_call",
						Start: blockStart,
						End:   closeEnd,
						Raw:   raw,
					})
					i = closeEnd
					atLineStart = true
					continue
				}
				if closeEnd == -1 {
					i = n
				} else {
					i = closeEnd
				}
				atLineStart = true
				continue
			}
		}

		ch := text[i]
		if ch == '`' {
			if spanEnd := piFindInlineCodeSpanEnd(text, i); spanEnd != -1 {
				i = spanEnd
				atLineStart = i > 0 && text[i-1] == '\n'
				continue
			}
			for i < n && text[i] == '`' {
				i++
			}
			atLineStart = false
			continue
		}

		if ch == '<' {
			openLower, closeLower, kind := "", "", ""
			if piMatchesASCIICaseInsensitiveAt(text, i, piRawToolCallOpenTag) {
				openLower = piRawToolCallOpenTag
				closeLower = piRawToolCallCloseTag
				kind = "xml_tool_call"
			} else if piMatchesASCIICaseInsensitiveAt(text, i, piRawSpecialToolCallOpenTag) {
				openLower = piRawSpecialToolCallOpenTag
				closeLower = piRawSpecialToolCallClose
				kind = "special_tool_call"
			}
			if kind != "" {
				contentStart := i + len(openLower)
				closePos, nested := piFindTagBlockClose(text, contentStart, openLower, closeLower, piRawToolCallMaxBlockBytes)
				if nested || closePos == -1 {
					sampleEnd := min(n, contentStart+256)
					jsonLike := piPayloadLooksJSONLike(text[contentStart:sampleEnd])
					if !nested && n-contentStart > piRawToolCallMaxBlockBytes {
						res.ExceededBounds = true
						res.OversizedJSONLike = jsonLike
					} else {
						res.Malformed = true
						res.UnclosedJSONLike = jsonLike
					}
					break
				}
				raw := text[contentStart:closePos]
				if len(raw) > piRawToolCallMaxBlockBytes {
					res.ExceededBounds = true
					res.OversizedJSONLike = piPayloadLooksJSONLike(raw[:min(len(raw), 256)])
					break
				}
				blockEnd := closePos + len(closeLower)
				res.Blocks = append(res.Blocks, piRawToolCallBlock{
					Kind:  kind,
					Start: i,
					End:   blockEnd,
					Raw:   raw,
				})
				i = blockEnd
				atLineStart = false
				continue
			}
		}

		atLineStart = ch == '\n'
		i++
	}
	return res
}

func piUnwrapSingleInnerJSONFence(body string) string {
	if !strings.HasPrefix(body, "```") || !strings.HasSuffix(body, "```") || len(body) < 7 {
		return body
	}
	firstNL := strings.IndexByte(body, '\n')
	if firstNL < 0 {
		return body
	}
	header := strings.ToLower(strings.TrimSpace(strings.TrimSuffix(body[3:firstNL], "\r")))
	if header != "" && header != "json" {
		return body
	}
	closeIdx := strings.LastIndex(body, "\n```")
	if closeIdx < 0 || closeIdx+4 != len(body) {
		return body
	}
	return strings.TrimSpace(body[firstNL+1 : closeIdx])
}

func piNormalizeAndBoundJSONText(body string, maxDepth int) (string, bool) {
	var out strings.Builder
	out.Grow(len(body))
	inString := false
	escaped := false
	depth := 0
	n := len(body)

	for i := 0; i < n; i++ {
		ch := body[i]
		if inString {
			if escaped {
				out.WriteByte(ch)
				escaped = false
				continue
			}
			if ch == '\\' {
				out.WriteByte(ch)
				escaped = true
				continue
			}
			if ch == '"' {
				out.WriteByte(ch)
				inString = false
				continue
			}
			switch ch {
			case '\n':
				out.WriteString(`\n`)
			case '\r':
				out.WriteString(`\r`)
			case '\t':
				out.WriteString(`\t`)
			default:
				if ch < 0x20 {
					return "", false
				}
				out.WriteByte(ch)
			}
			continue
		}

		if ch == '"' {
			inString = true
			out.WriteByte(ch)
			continue
		}
		if ch == '{' || ch == '[' {
			depth++
			if depth > maxDepth {
				return "", false
			}
			out.WriteByte(ch)
			continue
		}
		if ch == '}' || ch == ']' {
			depth--
			if depth < 0 {
				return "", false
			}
			out.WriteByte(ch)
			continue
		}
		if ch == ',' {
			nextIdx := i + 1
			for nextIdx < n {
				ws := body[nextIdx]
				if ws == ' ' || ws == '\t' || ws == '\n' || ws == '\r' {
					nextIdx++
					continue
				}
				break
			}
			if nextIdx < n && (body[nextIdx] == '}' || body[nextIdx] == ']') {
				continue
			}
		}
		out.WriteByte(ch)
	}
	if inString || depth != 0 {
		return "", false
	}
	return out.String(), true
}

func piHasForbiddenJSONKeys(value any, maxDepth int) bool {
	type frame struct {
		val   any
		depth int
	}
	stack := []frame{{val: value, depth: 0}}
	for len(stack) > 0 {
		cur := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if cur.depth > maxDepth {
			return true
		}
		switch typed := cur.val.(type) {
		case map[string]any:
			for k, v := range typed {
				if piRawToolCallForbiddenKeys[k] {
					return true
				}
				stack = append(stack, frame{val: v, depth: cur.depth + 1})
			}
		case []any:
			for _, v := range typed {
				stack = append(stack, frame{val: v, depth: cur.depth + 1})
			}
		}
	}
	return false
}

func piParseSafeJSONContainer(raw string, maxDepth int) (any, bool) {
	body := strings.TrimSpace(raw)
	if len(body) == 0 || len(body) > piRawToolCallMaxBlockBytes {
		return nil, false
	}
	body = piUnwrapSingleInnerJSONFence(body)
	if len(body) == 0 || len(body) > piRawToolCallMaxBlockBytes {
		return nil, false
	}
	if body[0] != '{' && body[0] != '[' {
		return nil, false
	}
	normalized, ok := piNormalizeAndBoundJSONText(body, maxDepth)
	if !ok {
		return nil, false
	}
	var parsed any
	if err := json.Unmarshal([]byte(normalized), &parsed); err != nil {
		return nil, false
	}
	switch parsed.(type) {
	case map[string]any, []any:
	default:
		return nil, false
	}
	if piHasForbiddenJSONKeys(parsed, maxDepth) {
		return nil, false
	}
	return parsed, true
}

func piNormalizeToolCallObject(obj map[string]any, maxDepth int) (piRepairedToolCall, bool) {
	target := obj
	if fn, ok := obj["function"].(map[string]any); ok {
		if _, hasTopName := obj["name"].(string); !hasTopName {
			target = fn
		}
	}
	rawName, ok := target["name"].(string)
	if !ok {
		return piRepairedToolCall{}, false
	}
	name := strings.TrimSpace(rawName)
	if name == "" || len(name) > piRawToolCallMaxNameBytes || strings.ContainsAny(name, " \t\r\n") {
		return piRepairedToolCall{}, false
	}
	var rawArgs any
	hasArgs := false
	for _, key := range []string{"arguments", "args", "parameters"} {
		if v, exists := target[key]; exists {
			rawArgs = v
			hasArgs = true
			break
		}
	}
	args := map[string]any{}
	if hasArgs && rawArgs != nil {
		switch typed := rawArgs.(type) {
		case map[string]any:
			args = typed
		case string:
			trimmed := strings.TrimSpace(typed)
			if trimmed != "" {
				parsed, ok := piParseSafeJSONContainer(trimmed, max(1, maxDepth-1))
				if !ok {
					return piRepairedToolCall{}, false
				}
				parsedMap, ok := parsed.(map[string]any)
				if !ok {
					return piRepairedToolCall{}, false
				}
				args = parsedMap
			}
		default:
			return piRepairedToolCall{}, false
		}
	}
	return piRepairedToolCall{Name: name, Arguments: args}, true
}

// piRepairRawToolCallJSON validates and minimally repairs a JSON tool-call
// payload extracted from a raw <tool_call> block.
func piRepairRawToolCallJSON(raw string) ([]piRepairedToolCall, bool) {
	parsed, ok := piParseSafeJSONContainer(raw, piRawToolCallMaxDepth)
	if !ok {
		return nil, false
	}
	var entries []map[string]any
	switch typed := parsed.(type) {
	case map[string]any:
		entries = []map[string]any{typed}
	case []any:
		if len(typed) == 0 || len(typed) > piRawToolCallMaxCalls {
			return nil, false
		}
		entries = make([]map[string]any, 0, len(typed))
		for _, item := range typed {
			m, ok := item.(map[string]any)
			if !ok {
				return nil, false
			}
			entries = append(entries, m)
		}
	default:
		return nil, false
	}
	calls := make([]piRepairedToolCall, 0, len(entries))
	for _, entry := range entries {
		call, ok := piNormalizeToolCallObject(entry, piRawToolCallMaxDepth)
		if !ok {
			return nil, false
		}
		calls = append(calls, call)
	}
	return calls, true
}

// piParseAllowedRawToolCalls extracts, repairs, and allowlist-validates raw
// <tool_call> payloads from text. Fails closed if any extracted block is
// malformed, oversized, exceeds call bounds, or names an unallowed tool.
func piParseAllowedRawToolCalls(text string, allowed map[string]bool) ([]piRepairedToolCall, bool) {
	if len(allowed) == 0 {
		return nil, false
	}
	scan := piExtractRawToolCallBlocks(text)
	if scan.Malformed || scan.ExceededBounds || len(scan.Blocks) == 0 {
		return nil, false
	}
	var out []piRepairedToolCall
	for _, blk := range scan.Blocks {
		calls, ok := piRepairRawToolCallJSON(blk.Raw)
		if !ok || len(calls) == 0 {
			return nil, false
		}
		for _, call := range calls {
			if call.Name == "invalid_tool_call" || !allowed[call.Name] {
				return nil, false
			}
			out = append(out, call)
			if len(out) > piRawToolCallMaxCalls {
				return nil, false
			}
		}
	}
	if len(out) == 0 {
		return nil, false
	}
	return out, true
}

// piHasUnrecoveredRawToolCall reports whether raw assistant text contains a
// top-level JSON-like raw <tool_call>, <|tool_call|>, or ```tool_call block
// outside markdown code fences, inline backticks, and blockquotes.
func piHasUnrecoveredRawToolCall(text string) bool {
	scan := piExtractRawToolCallBlocks(text)
	if scan.UnclosedJSONLike || scan.OversizedJSONLike {
		return true
	}
	for _, blk := range scan.Blocks {
		if piPayloadLooksJSONLike(blk.Raw) {
			return true
		}
	}
	return false
}
