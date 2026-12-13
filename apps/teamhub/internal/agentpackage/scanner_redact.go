package agentpackage

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strconv"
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

func isLikelyJSONDocument(file, trimmed string) bool {
	if trimmed == "" {
		return false
	}
	if strings.HasSuffix(strings.ToLower(file), ".json") {
		return true
	}
	return strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[")
}

func decodeSingleJSONValue(trimmed string) (any, bool) {
	dec := json.NewDecoder(strings.NewReader(trimmed))
	dec.UseNumber()
	var parsed any
	if err := dec.Decode(&parsed); err != nil {
		return nil, false
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return nil, false
	}
	return parsed, true
}

func redactContent(file, content string) (string, []RedactionItem) {
	// Route valid JSON documents directly through AST string-value redaction
	// before any line-based replacement so inline escapes (\/, \uXXXX, \u0026)
	// or multiline secrets can never corrupt JSON structure.
	trimmed := strings.TrimSpace(strings.TrimPrefix(content, "\uFEFF"))
	if isLikelyJSONDocument(file, trimmed) {
		if parsed, ok := decodeSingleJSONValue(trimmed); ok {
			counts := make(map[string]*RedactionItem)
			order := make([]string, 0)
			addRedaction := func(lineNo int, rule string, count int) {
				if count <= 0 {
					count = 1
				}
				key := fmt.Sprintf("%d:%s", lineNo, rule)
				if existing, exists := counts[key]; exists {
					existing.Count += count
					return
				}
				counts[key] = &RedactionItem{File: file, Line: lineNo, Rule: rule, Count: count}
				order = append(order, key)
			}
			redactedVal, changed := redactJSONValue(parsed, func(rule string, count int) {
				addRedaction(1, rule, count)
			})
			if !changed {
				return content, nil
			}
			if encoded, err := marshalPrettyJSON(redactedVal); err == nil {
				items := make([]RedactionItem, 0, len(order))
				for _, key := range order {
					items = append(items, *counts[key])
				}
				return string(encoded), items
			}
		}
	}
	return redactTextContent(file, content)
}

func redactTextContent(file, content string) (string, []RedactionItem) {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	counts := make(map[string]*RedactionItem)
	order := make([]string, 0)
	addRedaction := func(lineNo int, rule string, count int) {
		if count <= 0 {
			count = 1
		}
		key := fmt.Sprintf("%d:%s", lineNo, rule)
		if existing, ok := counts[key]; ok {
			existing.Count += count
			return
		}
		counts[key] = &RedactionItem{File: file, Line: lineNo, Rule: rule, Count: count}
		order = append(order, key)
	}

	replacedLines := make(map[int]bool)

	// 1. Replace full PEM / PuTTY private key blocks (BEGIN through END,
	//    including short tail lines) before line-level and Base64 passes.
	for range 32 {
		pemBlocks := findPEMPrivateKeyBlocks(lines)
		if len(pemBlocks) == 0 {
			break
		}
		for _, blk := range pemBlocks {
			if blk.startLine == blk.endLine {
				line := lines[blk.startLine]
				lines[blk.startLine] = line[:blk.startCol] + "[REDACTED:pem_private_key]" + line[blk.endCol:]
			} else {
				lines[blk.startLine] = lines[blk.startLine][:blk.startCol] + "[REDACTED:pem_private_key]"
				for ln := blk.startLine + 1; ln < blk.endLine; ln++ {
					lines[ln] = ""
					replacedLines[ln+1] = true
				}
				lines[blk.endLine] = lines[blk.endLine][min(blk.endCol, len(lines[blk.endLine])):]
				if lines[blk.endLine] == "" {
					replacedLines[blk.endLine+1] = true
				}
			}
			addRedaction(blk.startLine+1, "pem_private_key", 1)
		}
	}

	// 2. Replace multiline wrapped Base64 blocks containing concrete secrets.
	b64Blocks := findMultilineBase64SecretBlocks(lines)
	for _, block := range b64Blocks {
		for ln := block.startLine; ln <= block.endLine; ln++ {
			replacedLines[ln] = true
			if ln == block.startLine {
				lines[ln-1] = "[REDACTED:encoded_secret]"
			} else {
				lines[ln-1] = ""
			}
		}
		addRedaction(block.startLine, "encoded_secret", 1)
	}

	// 3. Replace line-level secret spans.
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
			addRedaction(lineNo, sp.rule, 1)
			cursor = sp.end
		}
		if cursor < len(lineText) {
			sb.WriteString(lineText[cursor:])
		}
		lines[idx] = sb.String()
	}

	result := strings.Join(lines, "\n")

	items := make([]RedactionItem, 0, len(order))
	for _, key := range order {
		items = append(items, *counts[key])
	}
	return result, items
}

func redactJSONValue(value any, onRedacted func(rule string, count int)) (any, bool) {
	switch node := value.(type) {
	case map[string]any:
		changed := false
		out := make(map[string]any, len(node))
		keys := make([]string, 0, len(node))
		for k := range node {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			child := node[k]
			outKey := k
			if keyRedacted, keyItems := redactTextContent("json-key", k); len(keyItems) > 0 {
				for _, it := range keyItems {
					onRedacted(it.Rule, it.Count)
				}
				outKey = keyRedacted
				changed = true
			}
			if strVal, ok := child.(string); ok {
				redacted, items := redactTextContent("json-string", strVal)
				if len(items) > 0 {
					for _, it := range items {
						onRedacted(it.Rule, it.Count)
					}
					out[outKey] = redacted
					changed = true
					continue
				}
				if !strings.ContainsAny(strVal, "\r\n") && strings.TrimSpace(k) != "" {
					kvMatches := scanLineMatches(k+": "+strconv.Quote(strVal), true, true, false)
					if len(kvMatches) > 0 {
						out[outKey] = "[REDACTED:" + kvMatches[0].rule + "]"
						onRedacted(kvMatches[0].rule, 1)
						changed = true
						continue
					}
				}
				out[outKey] = strVal
				continue
			}
			next, c := redactJSONValue(child, onRedacted)
			if c {
				changed = true
			}
			out[outKey] = next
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
		redacted, items := redactTextContent("json-string", node)
		if len(items) > 0 {
			for _, it := range items {
				onRedacted(it.Rule, it.Count)
			}
			return redacted, true
		}
		return node, false
	default:
		return value, false
	}
}
