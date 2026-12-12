package localtools

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

const (
	defaultToolOutputMaxBytes       = 16 * 1024
	defaultToolOutputTightMaxBytes  = 4 * 1024
	defaultToolOutputCumulativeCap  = 96 * 1024
	smallCtxToolOutputMaxBytes      = 8 * 1024
	smallCtxToolOutputTightMaxBytes = 3 * 1024
	smallCtxToolOutputCumulativeCap = 48 * 1024
	smallContextWindowThreshold     = 64 * 1024
	toolOutputSpillMaxFileBytes     = 4 * 1024 * 1024
)

// toolOutputGuard bounds oversized built-in computer/browser/ui_exec tool
// results across ALL native runtimes (Claude, Codex, Antigravity, and Pi) so
// large AX/DOM snapshots and multi-call sessions never snowball prompt tokens.
type toolOutputGuard struct {
	mu              sync.Mutex
	maxBytes        int
	tightMaxBytes   int
	cumulativeLimit int
	spillDir        string
	spillCreated    bool
	cumulativeBytes int
	spillSeq        int
	maskedCount     int
}

func newToolOutputGuard(spec provider.OperationSpec, fallbackDir string) *toolOutputGuard {
	maxBytes := defaultToolOutputMaxBytes
	tightMax := defaultToolOutputTightMaxBytes
	cumLimit := defaultToolOutputCumulativeCap
	if spec.ContextWindow > 0 && spec.ContextWindow <= smallContextWindowThreshold {
		maxBytes = smallCtxToolOutputMaxBytes
		tightMax = smallCtxToolOutputTightMaxBytes
		cumLimit = smallCtxToolOutputCumulativeCap
	}
	spillDir := resolveToolOutputSpillDir(spec, fallbackDir)
	return &toolOutputGuard{
		maxBytes:        maxBytes,
		tightMaxBytes:   tightMax,
		cumulativeLimit: cumLimit,
		spillDir:        spillDir,
	}
}

func resolveToolOutputSpillDir(spec provider.OperationSpec, fallbackDir string) string {
	key := spec.ExecutionRunRef
	if key == "" {
		key = spec.TaskID
	}
	if key == "" {
		key = fallbackDir
	}
	if dir := guardOperationSpillDir(spec.ContextWorkspaceDir(), ".tool-outputs", key); dir != "" {
		return dir
	}
	if strings.TrimSpace(fallbackDir) != "" {
		return filepath.Join(fallbackDir, "tool-outputs")
	}
	return ""
}

// Close cleans up any spilled tool output files created during this Operation.
func (g *toolOutputGuard) Close() {
	if g == nil {
		return
	}
	g.mu.Lock()
	dir := g.spillDir
	created := g.spillCreated
	g.spillCreated = false
	g.mu.Unlock()
	if created && dir != "" {
		_ = os.RemoveAll(dir)
	}
}

// MaskResult inspects an MCP CallToolResult JSON payload and caps oversized
// text content and structuredContent text fields with a deterministic notice
// and spilled full-output file pointer. Small payloads within budget are
// returned byte-for-byte unchanged.
func (g *toolOutputGuard) MaskResult(toolName string, raw json.RawMessage) json.RawMessage {
	if g == nil || len(raw) == 0 {
		return raw
	}
	g.mu.Lock()
	effectiveLimit := g.maxBytes
	if g.cumulativeBytes >= g.cumulativeLimit {
		effectiveLimit = g.tightMaxBytes
	}
	g.mu.Unlock()

	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil || payload == nil {
		return raw
	}

	contentItems, hasContent := payload["content"].([]any)
	structured, hasStructured := payload["structuredContent"].(map[string]any)

	contentTextBytes := measureContentTextBytes(contentItems)
	structuredTextBytes := measureStructuredTextBytes(structured)
	peakBytes := max(contentTextBytes, structuredTextBytes)

	if peakBytes <= effectiveLimit {
		g.mu.Lock()
		g.cumulativeBytes += peakBytes
		g.mu.Unlock()
		return raw
	}

	fullText := collectFullOutputText(contentItems, structured)
	spillPath := g.writeSpillFile(toolName, fullText)
	modified := false

	if hasContent && contentTextBytes > effectiveLimit {
		maskedItems, keptBytes, changed := maskContentItems(contentItems, effectiveLimit, contentTextBytes, spillPath)
		if changed {
			payload["content"] = maskedItems
			modified = true
			contentTextBytes = keptBytes
		}
	}
	if hasStructured && structuredTextBytes > effectiveLimit {
		maskedStructured, keptBytes, changed := maskStructuredContent(structured, effectiveLimit, spillPath)
		if changed {
			payload["structuredContent"] = maskedStructured
			modified = true
			structuredTextBytes = keptBytes
		}
	}

	if !modified {
		g.mu.Lock()
		g.cumulativeBytes += peakBytes
		g.mu.Unlock()
		return raw
	}

	encoded, err := json.Marshal(payload)
	if err != nil {
		return raw
	}
	g.mu.Lock()
	g.cumulativeBytes += max(contentTextBytes, structuredTextBytes)
	g.maskedCount++
	g.mu.Unlock()
	return encoded
}

func (g *toolOutputGuard) writeSpillFile(toolName, content string) string {
	g.mu.Lock()
	dir := g.spillDir
	if dir == "" {
		g.mu.Unlock()
		return ""
	}
	g.spillSeq++
	seq := g.spillSeq
	g.mu.Unlock()

	filePath := guardWriteSpillFile(dir, "tool", toolName, seq, content, toolOutputSpillMaxFileBytes)
	if filePath != "" {
		g.mu.Lock()
		g.spillCreated = true
		g.mu.Unlock()
	}
	return filePath
}

func measureContentTextBytes(items []any) int {
	total := 0
	for _, item := range items {
		obj, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if kind, _ := obj["type"].(string); kind != "text" {
			continue
		}
		if text, ok := obj["text"].(string); ok {
			total += len(text)
		}
	}
	return total
}

var structuredTextKeys = map[string]bool{
	"text":     true,
	"output":   true,
	"stdout":   true,
	"stderr":   true,
	"snapshot": true,
	"tree":     true,
	"html":     true,
	"dom":      true,
	"body":     true,
	"content":  true,
	"result":   true,
}

func measureStructuredTextBytes(obj map[string]any) int {
	if len(obj) == 0 {
		return 0
	}
	total := 0
	for key, value := range obj {
		if !structuredTextKeys[key] {
			continue
		}
		if text, ok := value.(string); ok {
			total += len(text)
		}
	}
	return total
}

func collectFullOutputText(items []any, structured map[string]any) string {
	var parts []string
	for _, item := range items {
		obj, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if kind, _ := obj["type"].(string); kind != "text" {
			continue
		}
		if text, ok := obj["text"].(string); ok && text != "" {
			parts = append(parts, text)
		}
	}
	if len(parts) > 0 {
		return strings.Join(parts, "\n\n")
	}
	for _, key := range []string{"output", "text", "stdout", "snapshot", "tree", "html", "dom", "body", "content", "result"} {
		if text, ok := structured[key].(string); ok && text != "" {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, "\n\n")
}

func maskContentItems(items []any, limitBytes, originalTotal int, spillPath string) ([]any, int, bool) {
	textIndices := make([]int, 0, len(items))
	for i, item := range items {
		obj, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if kind, _ := obj["type"].(string); kind == "text" {
			if _, hasText := obj["text"].(string); hasText {
				textIndices = append(textIndices, i)
			}
		}
	}
	if len(textIndices) == 0 {
		return items, originalTotal, false
	}
	out := make([]any, len(items))
	copy(out, items)
	remaining := limitBytes
	keptTotal := 0
	lastTextIdx := textIndices[len(textIndices)-1]

	for idxPos, itemIdx := range textIndices {
		origObj := items[itemIdx].(map[string]any)
		cloned := make(map[string]any, len(origObj))
		for k, v := range origObj {
			cloned[k] = v
		}
		text := origObj["text"].(string)
		remainingItems := len(textIndices) - idxPos
		share := remaining / remainingItems
		if share < 256 && remaining > 0 {
			share = remaining
		}
		var kept string
		if len(text) <= share {
			kept = text
		} else {
			kept = guardHeadTailExcerpt(text, share)
		}
		remaining -= len(kept)
		if remaining < 0 {
			remaining = 0
		}
		keptTotal += len(kept)
		if itemIdx == lastTextIdx {
			kept += guardFormatMaskedNotice(keptTotal, originalTotal, spillPath, "Narrow your query or snapshot selector.")
		}
		cloned["text"] = kept
		out[itemIdx] = cloned
	}
	return out, keptTotal, true
}

func maskStructuredContent(obj map[string]any, limitBytes int, spillPath string) (map[string]any, int, bool) {
	cloned := make(map[string]any, len(obj))
	for k, v := range obj {
		cloned[k] = v
	}
	changed := false
	keptTotal := 0
	for key, value := range obj {
		if !structuredTextKeys[key] {
			continue
		}
		text, ok := value.(string)
		if !ok {
			continue
		}
		if len(text) <= limitBytes {
			keptTotal += len(text)
			continue
		}
		excerpt := guardHeadTailExcerpt(text, limitBytes)
		keptTotal += len(excerpt)
		cloned[key] = excerpt + guardFormatMaskedNotice(len(excerpt), len(text), spillPath, "Narrow your query or snapshot selector.")
		changed = true
	}
	if changed && spillPath != "" {
		cloned["output_masked"] = true
		cloned["full_output_path"] = spillPath
	}
	return cloned, keptTotal, changed
}
