package localtools

import (
	"cmp"
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	defaultToolOutputMaxBytes       = 16 * 1024
	defaultToolOutputTightMaxBytes  = 4 * 1024
	defaultToolOutputCumulativeCap  = 96 * 1024
	smallCtxToolOutputCumulativeCap = 48 * 1024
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
	marshalFn       func(any) ([]byte, error)
	spillScope      string
	ownedSpills     map[string]struct{}
}

func newToolOutputGuard(spec provider.OperationSpec, fallbackDir string) *toolOutputGuard {
	return newToolOutputGuardWithScope(spec, fallbackDir, spec.ExecutionRunRef+"\x00"+spec.TaskID)
}

func newToolOutputGuardWithScope(spec provider.OperationSpec, fallbackDir, scope string) *toolOutputGuard {
	cumLimit := defaultToolOutputCumulativeCap
	if spec.ContextWindow > 0 && spec.ContextWindow <= 64*1024 {
		cumLimit = smallCtxToolOutputCumulativeCap
	}
	maxBytes := native.ToolOutputByteLimit(spec.ContextWindow)
	tightMax := max(defaultToolOutputTightMaxBytes, maxBytes/2)
	spillDir := resolveToolOutputSpillDir(spec, fallbackDir)
	return &toolOutputGuard{
		maxBytes:        maxBytes,
		tightMaxBytes:   tightMax,
		cumulativeLimit: cumLimit,
		spillDir:        spillDir,
		spillScope:      scope,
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
	owned := make([]string, 0, len(g.ownedSpills))
	for path := range g.ownedSpills {
		owned = append(owned, path)
	}
	g.ownedSpills = nil
	g.spillCreated = false
	g.mu.Unlock()
	if created && dir != "" {
		_ = mcpproxy.RemoveSpillDirConfined(dir)
	}
	for _, path := range owned {
		mcpproxy.UnregisterSpillOwner(path)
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
	marshal := g.marshalFn
	g.mu.Unlock()
	if effectiveLimit < 0 {
		effectiveLimit = 0
	}
	if marshal == nil {
		marshal = json.Marshal
	}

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

	fullText := collectFullOutputText(contentItems, structured, contentTextBytes, structuredTextBytes)
	spillPath := g.writeSpillFile(toolName, fullText)
	modified := false
	spillReferenced := false

	if hasContent && contentTextBytes > effectiveLimit {
		maskedItems, keptBytes, changed := maskContentItems(contentItems, effectiveLimit, contentTextBytes, spillPath)
		if changed {
			payload["content"] = maskedItems
			modified = true
			contentTextBytes = keptBytes
			if spillPath != "" {
				spillReferenced = true
			}
		}
	}
	if hasStructured && structuredTextBytes > effectiveLimit {
		maskedStructured, keptBytes, changed := maskStructuredContent(structured, effectiveLimit, spillPath)
		if changed {
			payload["structuredContent"] = maskedStructured
			modified = true
			structuredTextBytes = keptBytes
			if spillPath != "" {
				spillReferenced = true
			}
		}
	}

	if !modified {
		discardSpillFile(spillPath)
		g.mu.Lock()
		g.cumulativeBytes += peakBytes
		g.mu.Unlock()
		return raw
	}

	encoded, err := marshal(payload)
	if err != nil {
		discardSpillFile(spillPath)
		g.mu.Lock()
		g.cumulativeBytes += peakBytes
		g.mu.Unlock()
		return raw
	}
	if spillPath != "" && !spillReferenced {
		discardSpillFile(spillPath)
	}
	g.mu.Lock()
	g.cumulativeBytes += max(contentTextBytes, structuredTextBytes)
	g.maskedCount++
	g.mu.Unlock()
	return encoded
}

func discardSpillFile(spillPath string) {
	if spillPath != "" {
		_ = mcpproxy.RemoveSpillFileConfined(spillPath)
		mcpproxy.UnregisterSpillOwner(spillPath)
	}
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
		mcpproxy.RegisterSpillOwner(filePath, g.spillScope)
		g.mu.Lock()
		g.spillCreated = true
		if g.ownedSpills == nil {
			g.ownedSpills = make(map[string]struct{})
		}
		g.ownedSpills[filePath] = struct{}{}
		g.mu.Unlock()
	}
	return filePath
}

// ReadSpill reads one bounded continuation slice from this operation's spill.
func (g *toolOutputGuard) ReadSpill(spillID string, offset, maxBytes int) (mcpproxy.SpillChunk, error) {
	if g == nil {
		return mcpproxy.SpillChunk{}, mcpproxy.ErrSpillUnavailable
	}
	return mcpproxy.ReadSpillChunk(g.spillDir, g.spillScope, spillID, offset, maxBytes, g.maxBytes)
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

var structuredTextKeyOrder = []string{
	"output",
	"text",
	"stdout",
	"stderr",
	"snapshot",
	"tree",
	"html",
	"dom",
	"body",
	"content",
	"result",
}

func measureStructuredTextBytes(obj map[string]any) int {
	if len(obj) == 0 {
		return 0
	}
	total := 0
	for _, key := range structuredTextKeyOrder {
		if text, ok := obj[key].(string); ok {
			total += len(text)
		}
	}
	return total
}

func collectFullOutputText(items []any, structured map[string]any, contentTextBytes, structuredTextBytes int) string {
	var contentParts []string
	for _, item := range items {
		obj, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if kind, _ := obj["type"].(string); kind != "text" {
			continue
		}
		if text, ok := obj["text"].(string); ok && text != "" {
			contentParts = append(contentParts, text)
		}
	}
	var structuredParts []string
	for _, key := range structuredTextKeyOrder {
		if text, ok := structured[key].(string); ok && text != "" {
			structuredParts = append(structuredParts, text)
		}
	}
	if len(contentParts) > 0 && (contentTextBytes >= structuredTextBytes || len(structuredParts) == 0) {
		return strings.Join(contentParts, "\n\n")
	}
	if len(structuredParts) > 0 {
		return strings.Join(structuredParts, "\n\n")
	}
	return strings.Join(contentParts, "\n\n")
}

// allocateTextBudgets distributes limitBytes across text segments using
// deterministic water-filling so short segments remain intact while oversized
// segments share the remaining budget fairly and sum(budgets) <= limitBytes.
func allocateTextBudgets(lengths []int, limitBytes int) []int {
	n := len(lengths)
	budgets := make([]int, n)
	if n == 0 || limitBytes <= 0 {
		return budgets
	}
	order := make([]int, n)
	for i := range order {
		order[i] = i
	}
	slices.SortStableFunc(order, func(a, b int) int {
		return cmp.Compare(lengths[a], lengths[b])
	})
	remaining := limitBytes
	for pos, idx := range order {
		remCount := n - pos
		share := remaining / remCount
		if lengths[idx] <= share {
			budgets[idx] = lengths[idx]
			remaining -= lengths[idx]
			continue
		}
		extra := remaining % remCount
		for j := pos; j < n; j++ {
			alloc := share
			if j-pos < extra {
				alloc++
			}
			budgets[order[j]] = alloc
		}
		break
	}
	return budgets
}

func maskContentItems(items []any, limitBytes, originalTotal int, spillPath string) ([]any, int, bool) {
	textIndices := make([]int, 0, len(items))
	lengths := make([]int, 0, len(items))
	measuredTotal := 0
	for i, item := range items {
		obj, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if kind, _ := obj["type"].(string); kind == "text" {
			if text, hasText := obj["text"].(string); hasText {
				textIndices = append(textIndices, i)
				lengths = append(lengths, len(text))
				measuredTotal += len(text)
			}
		}
	}
	if len(textIndices) == 0 || measuredTotal <= limitBytes {
		return items, measuredTotal, false
	}
	if originalTotal < measuredTotal {
		originalTotal = measuredTotal
	}
	budgets := allocateTextBudgets(lengths, limitBytes)
	out := make([]any, len(items))
	copy(out, items)
	keptTotal := 0
	headTotal := 0
	seenTruncation := false
	changed := false
	lastTextIdx := textIndices[len(textIndices)-1]

	for idxPos, itemIdx := range textIndices {
		origObj := items[itemIdx].(map[string]any)
		cloned := make(map[string]any, len(origObj))
		for k, v := range origObj {
			cloned[k] = v
		}
		text := origObj["text"].(string)
		if !seenTruncation && idxPos > 0 {
			headTotal += 2
		}
		budget := budgets[idxPos]
		kept := text
		if len(text) > budget {
			var headBytes int
			kept, headBytes = mcpproxy.HeadTailExcerptWithHeadBytes(text, budget)
			if !seenTruncation {
				headTotal += headBytes
				seenTruncation = true
			}
			changed = true
		} else if !seenTruncation {
			headTotal += len(kept)
		}
		keptTotal += len(kept)
		cloned["text"] = kept
		out[itemIdx] = cloned
	}
	if !changed {
		return items, keptTotal, false
	}
	lastCloned := out[lastTextIdx].(map[string]any)
	lastText := lastCloned["text"].(string)
	lastCloned["text"] = lastText + mcpproxy.FormatMaskedOutputNoticeWithCursor(keptTotal, headTotal, originalTotal, spillPath, guardSpillFileBytes(spillPath, originalTotal), "Narrow your query or snapshot selector.")
	return out, keptTotal, true
}

func maskStructuredContent(obj map[string]any, limitBytes int, spillPath string) (map[string]any, int, bool) {
	presentKeys := make([]string, 0, len(structuredTextKeyOrder))
	lengths := make([]int, 0, len(structuredTextKeyOrder))
	originalTotal := 0
	for _, key := range structuredTextKeyOrder {
		text, ok := obj[key].(string)
		if !ok {
			continue
		}
		presentKeys = append(presentKeys, key)
		lengths = append(lengths, len(text))
		originalTotal += len(text)
	}
	if len(presentKeys) == 0 || originalTotal <= limitBytes {
		return obj, originalTotal, false
	}
	budgets := allocateTextBudgets(lengths, limitBytes)
	cloned := make(map[string]any, len(obj)+2)
	for k, v := range obj {
		cloned[k] = v
	}
	changed := false
	keptTotal := 0
	headTotal := 0
	seenTruncation := false
	lastTruncatedKey := ""
	for i, key := range presentKeys {
		text := obj[key].(string)
		budget := budgets[i]
		if len(text) <= budget {
			keptTotal += len(text)
			if !seenTruncation {
				if i > 0 {
					headTotal += 2
				}
				headTotal += len(text)
			}
			continue
		}
		excerpt, headBytes := mcpproxy.HeadTailExcerptWithHeadBytes(text, budget)
		if !seenTruncation {
			if i > 0 {
				headTotal += 2
			}
			headTotal += headBytes
			seenTruncation = true
		}
		cloned[key] = excerpt
		keptTotal += len(excerpt)
		changed = true
		lastTruncatedKey = key
	}
	if !changed {
		return obj, keptTotal, false
	}
	cloned[lastTruncatedKey] = cloned[lastTruncatedKey].(string) + mcpproxy.FormatMaskedOutputNoticeWithCursor(keptTotal, headTotal, originalTotal, spillPath, guardSpillFileBytes(spillPath, originalTotal), "Narrow your query or snapshot selector.")
	cloned["output_masked"] = true
	if spillPath != "" {
		cloned["full_output_path"] = spillPath
	}
	return cloned, keptTotal, true
}
