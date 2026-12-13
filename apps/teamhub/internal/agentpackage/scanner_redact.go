package agentpackage

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"
)

func closesFence(lineText, marker string, fenceChar byte, fenceLen, matchLen int) bool {
	return marker[0] == fenceChar && len(marker) >= fenceLen && strings.TrimSpace(lineText[matchLen:]) == ""
}

func buildRedactedSnippet(lineText string, matches []lineSecretMatch, targetIdx int) string {
	if targetIdx < 0 || targetIdx >= len(matches) {
		return "[REDACTED]"
	}
	type span struct {
		start int
		end   int
	}
	spans := make([]span, 0, len(matches))
	for _, m := range matches {
		s := max(0, min(m.redactStart, len(lineText)))
		e := max(s, min(m.redactEnd, len(lineText)))
		if e == s {
			s = max(0, min(m.start, len(lineText)))
			e = max(s, min(m.end, len(lineText)))
		}
		spans = append(spans, span{start: s, end: e})
	}
	slices.SortFunc(spans, func(a, b span) int {
		if a.start != b.start {
			return a.start - b.start
		}
		return a.end - b.end
	})
	merged := make([]span, 0, len(spans))
	for _, sp := range spans {
		if len(merged) == 0 || sp.start > merged[len(merged)-1].end {
			merged = append(merged, sp)
			continue
		}
		if sp.end > merged[len(merged)-1].end {
			merged[len(merged)-1].end = sp.end
		}
	}

	targetStart := matches[targetIdx].redactStart
	var sb strings.Builder
	cursor := 0
	focusOffset := 0
	for _, sp := range merged {
		if sp.start > cursor {
			sb.WriteString(lineText[cursor:sp.start])
		}
		if targetStart >= sp.start && targetStart <= sp.end {
			focusOffset = sb.Len()
		}
		sb.WriteString("[REDACTED]")
		cursor = sp.end
	}
	if cursor < len(lineText) {
		sb.WriteString(lineText[cursor:])
	}

	redactedLine := strings.TrimSpace(sb.String())
	if redactedLine == "" {
		return "[REDACTED]"
	}
	runes := []rune(redactedLine)
	if len(runes) <= 140 {
		return redactedLine
	}
	focusRune := utf8.RuneCountInString(sb.String()[:min(focusOffset, sb.Len())])
	winStart := max(0, focusRune-48)
	winEnd := min(len(runes), winStart+140)
	if winEnd-winStart < 140 {
		winStart = max(0, winEnd-140)
	}
	prefix := ""
	suffix := ""
	if winStart > 0 {
		prefix = "..."
	}
	if winEnd < len(runes) {
		suffix = "..."
	}
	return prefix + strings.TrimSpace(string(runes[winStart:winEnd])) + suffix
}

func redactContent(file, content string) (string, []RedactionItem) {
	// Handle JSON files with potential Unicode-escaped secrets first by walking
	// decoded JSON values if needed; for standard line-based content we replace
	// spans directly so formatting and comments stay intact.
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	counts := make(map[string]*RedactionItem)
	order := make([]string, 0)
	addRedaction := func(lineNo int, rule string) {
		key := fmt.Sprintf("%d:%s", lineNo, rule)
		if existing, ok := counts[key]; ok {
			existing.Count++
			return
		}
		counts[key] = &RedactionItem{File: file, Line: lineNo, Rule: rule, Count: 1}
		order = append(order, key)
	}

	// 1. Replace multiline wrapped Base64 blocks containing concrete secrets.
	b64Blocks := findMultilineBase64SecretBlocks(lines)
	replacedLines := make(map[int]bool)
	for _, block := range b64Blocks {
		for ln := block.startLine; ln <= block.endLine; ln++ {
			replacedLines[ln] = true
			if ln == block.startLine {
				lines[ln-1] = "[REDACTED:encoded_secret]"
			} else {
				lines[ln-1] = ""
			}
		}
		addRedaction(block.startLine, "encoded_secret")
	}

	// 2. Replace line-level secret spans.
	inFence := false
	fenceChar := byte(0)
	fenceLen := 0
	for idx, lineText := range lines {
		lineNo := idx + 1
		if replacedLines[lineNo] {
			continue
		}
		if m := markdownFencePattern.FindStringSubmatch(lineText); len(m) == 2 {
			marker := m[1]
			if !inFence {
				inFence = true
				fenceChar = marker[0]
				fenceLen = len(marker)
			} else if closesFence(lineText, marker, fenceChar, fenceLen, len(m[0])) {
				inFence = false
				fenceChar = 0
				fenceLen = 0
			}
		}
		matches := scanLineMatches(lineText, true, true, inFence)
		if len(matches) == 0 {
			continue
		}
		type rSpan struct {
			start int
			end   int
			rule  string
		}
		spans := make([]rSpan, 0, len(matches))
		for _, m := range matches {
			s := max(0, min(m.redactStart, len(lineText)))
			e := max(s, min(m.redactEnd, len(lineText)))
			if e == s {
				s = max(0, min(m.start, len(lineText)))
				e = max(s, min(m.end, len(lineText)))
			}
			spans = append(spans, rSpan{start: s, end: e, rule: m.rule})
		}
		slices.SortFunc(spans, func(a, b rSpan) int {
			if a.start != b.start {
				return a.start - b.start
			}
			return b.end - a.end
		})
		merged := make([]rSpan, 0, len(spans))
		for _, sp := range spans {
			if len(merged) == 0 || sp.start >= merged[len(merged)-1].end {
				merged = append(merged, sp)
				continue
			}
			if sp.end > merged[len(merged)-1].end {
				merged[len(merged)-1].end = sp.end
			}
		}
		var sb strings.Builder
		cursor := 0
		for _, sp := range merged {
			if sp.start > cursor {
				sb.WriteString(lineText[cursor:sp.start])
			}
			sb.WriteString("[REDACTED:")
			sb.WriteString(sp.rule)
			sb.WriteString("]")
			addRedaction(lineNo, sp.rule)
			cursor = sp.end
		}
		if cursor < len(lineText) {
			sb.WriteString(lineText[cursor:])
		}
		lines[idx] = sb.String()
	}

	result := strings.Join(lines, "\n")

	// 3. If the file is JSON and still has findings (e.g. Unicode-escaped strings),
	//    recursively redact string leaf values inside the parsed JSON structure.
	trimmed := strings.TrimSpace(strings.TrimPrefix(result, "\uFEFF"))
	if (strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[")) && len(ScanContent(file, result)) > 0 {
		var parsed any
		if json.Unmarshal([]byte(trimmed), &parsed) == nil {
			redactedVal, changed := redactJSONValue(parsed, func(rule string) {
				addRedaction(1, rule)
			})
			if changed {
				if encoded, err := marshalPrettyJSON(redactedVal); err == nil {
					result = string(encoded)
				}
			}
		}
	}

	items := make([]RedactionItem, 0, len(order))
	for _, key := range order {
		items = append(items, *counts[key])
	}
	return result, items
}

func redactJSONValue(value any, onRedacted func(rule string)) (any, bool) {
	switch node := value.(type) {
	case map[string]any:
		changed := false
		out := make(map[string]any, len(node))
		for k, child := range node {
			if strVal, ok := child.(string); ok {
				matches := scanLineMatches(strVal, true, true, false)
				if len(matches) == 0 && !strings.ContainsAny(strVal, "\r\n") && strings.TrimSpace(k) != "" {
					kvMatches := scanLineMatches(k+"="+strVal, true, true, false)
					if len(kvMatches) > 0 {
						out[k] = "[REDACTED:" + kvMatches[0].rule + "]"
						onRedacted(kvMatches[0].rule)
						changed = true
						continue
					}
				}
				if len(matches) > 0 {
					redacted, items := redactContent("json", strVal)
					for _, it := range items {
						onRedacted(it.Rule)
					}
					out[k] = redacted
					changed = true
					continue
				}
				out[k] = strVal
				continue
			}
			next, c := redactJSONValue(child, onRedacted)
			if c {
				changed = true
			}
			out[k] = next
		}
		return out, changed
	case []any:
		changed := false
		out := make([]any, len(node))
		for i, child := range node {
			next, c := redactJSONValue(child, onRedacted)
			if c {
				changed = true
			}
			out[i] = next
		}
		return out, changed
	case string:
		matches := scanLineMatches(node, true, true, false)
		if len(matches) > 0 {
			redacted, items := redactContent("json", node)
			for _, it := range items {
				onRedacted(it.Rule)
			}
			return redacted, true
		}
		return node, false
	default:
		return value, false
	}
}
