package mcpproxy

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"
)

// OperationSpillDir computes a deterministic private spill directory under a
// Context View workspace's playground folder for masked tool outputs.
func OperationSpillDir(contextWorkspaceDir, subdir, key string) string {
	ctxDir := strings.TrimSpace(contextWorkspaceDir)
	if ctxDir == "" || !filepath.IsAbs(ctxDir) {
		return ""
	}
	sum := sha256.Sum256([]byte(key))
	return filepath.Join(ctxDir, "playground", subdir, hex.EncodeToString(sum[:6]))
}

// WriteSpillFile writes bounded raw tool output to a private spill directory
// and returns the saved file path (or empty string on failure).
func WriteSpillFile(dir, prefix, label string, seq int, content string, maxBytes int) string {
	if strings.TrimSpace(dir) == "" {
		return ""
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return ""
	}
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(label)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
			if b.Len() >= 36 {
				break
			}
		} else if b.Len() > 0 {
			b.WriteByte('_')
		}
	}
	safeLabel := b.String()
	if safeLabel == "" {
		safeLabel = prefix
	}
	path := filepath.Join(dir, fmt.Sprintf("%s-%03d-%s.txt", prefix, seq, safeLabel))
	capped := content
	if maxBytes > 0 && len(capped) > maxBytes {
		capped = proxyTruncateHead(capped, maxBytes)
	}
	if err := os.WriteFile(path, []byte(capped), 0o600); err != nil {
		return ""
	}
	return path
}

// FormatMaskedOutputNotice produces a deterministic masking notice appended to
// bounded tool responses across all native runtimes.
func FormatMaskedOutputNotice(keptBytes, originalBytes int, spillPath, fallbackHint string) string {
	savedTokens := max(1, max(0, originalBytes-keptBytes)/4)
	if spillPath != "" {
		return fmt.Sprintf(
			"\n\n[Output masked by Linger guard: kept %d of %d bytes (~%d tokens saved). Full output saved to: %s]",
			keptBytes, originalBytes, savedTokens, spillPath,
		)
	}
	return fmt.Sprintf(
		"\n\n[Output masked by Linger guard: kept %d of %d bytes (~%d tokens saved). %s]",
		keptBytes, originalBytes, savedTokens, fallbackHint,
	)
}

// HeadTailExcerpt preserves a 70/30 UTF-8-safe head and tail excerpt bounded
// to limit bytes.
func HeadTailExcerpt(text string, limit int) string {
	return proxyHeadTailExcerpt(text, limit)
}

const (
	proxyToolOutputMaxBytes       = 32 * 1024
	proxyToolOutputTightMaxBytes  = 8 * 1024
	proxyToolOutputCumulativeCap  = 128 * 1024
	proxyToolOutputSpillMaxBytes  = 4 * 1024 * 1024
	proxyToolOutputBufferCapBytes = 4 * 1024 * 1024
)

// proxyOutputGuard bounds oversized non-streaming JSON tools/call results from
// proxied external MCP servers across all native runtimes (Claude, Codex,
// Antigravity, and Pi).
type proxyOutputGuard struct {
	mu              sync.Mutex
	maxBytes        int
	tightMaxBytes   int
	cumulativeLimit int
	spillDir        string
	spillCreated    bool
	cumulativeBytes int
	spillSeq        int
}

func newProxyOutputGuard(spillDir string) *proxyOutputGuard {
	return &proxyOutputGuard{
		maxBytes:        proxyToolOutputMaxBytes,
		tightMaxBytes:   proxyToolOutputTightMaxBytes,
		cumulativeLimit: proxyToolOutputCumulativeCap,
		spillDir:        strings.TrimSpace(spillDir),
	}
}

func (g *proxyOutputGuard) close() {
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

// maskRPCResponse inspects a JSON-RPC 2.0 tools/call response body and masks
// oversized text content with a head+tail excerpt, deterministic notice, and
// optional spill file pointer. Normal-sized responses are returned untouched.
func (g *proxyOutputGuard) maskRPCResponse(serverName string, body []byte) ([]byte, bool) {
	if g == nil || len(body) == 0 {
		return body, false
	}
	g.mu.Lock()
	limit := g.maxBytes
	if g.cumulativeBytes >= g.cumulativeLimit {
		limit = g.tightMaxBytes
	}
	g.mu.Unlock()

	var envelope map[string]any
	if err := json.Unmarshal(body, &envelope); err != nil || envelope == nil {
		return body, false
	}
	resultObj, ok := envelope["result"].(map[string]any)
	if !ok || resultObj == nil {
		return body, false
	}
	items, ok := resultObj["content"].([]any)
	if !ok || len(items) == 0 {
		return body, false
	}

	totalTextBytes := 0
	var fullParts []string
	var textIndices []int
	for i, rawItem := range items {
		item, ok := rawItem.(map[string]any)
		if !ok {
			continue
		}
		if kind, _ := item["type"].(string); kind != "text" {
			continue
		}
		text, ok := item["text"].(string)
		if !ok {
			continue
		}
		totalTextBytes += len(text)
		fullParts = append(fullParts, text)
		textIndices = append(textIndices, i)
	}
	if totalTextBytes <= limit || len(textIndices) == 0 {
		g.mu.Lock()
		g.cumulativeBytes += totalTextBytes
		g.mu.Unlock()
		return body, false
	}

	spillPath := g.writeSpill(serverName, strings.Join(fullParts, "\n\n"))
	maskedItems := make([]any, len(items))
	copy(maskedItems, items)
	remaining := limit
	keptTotal := 0
	lastIdx := textIndices[len(textIndices)-1]
	for pos, idx := range textIndices {
		orig := items[idx].(map[string]any)
		cloned := make(map[string]any, len(orig))
		for k, v := range orig {
			cloned[k] = v
		}
		text := orig["text"].(string)
		share := remaining / (len(textIndices) - pos)
		if share < 256 && remaining > 0 {
			share = remaining
		}
		kept := text
		if len(text) > share {
			kept = HeadTailExcerpt(text, share)
		}
		remaining -= len(kept)
		if remaining < 0 {
			remaining = 0
		}
		keptTotal += len(kept)
		if idx == lastIdx {
			kept += FormatMaskedOutputNotice(keptTotal, totalTextBytes, spillPath, "Narrow your tool query.")
		}
		cloned["text"] = kept
		maskedItems[idx] = cloned
	}
	resultObj["content"] = maskedItems
	envelope["result"] = resultObj
	encoded, err := json.Marshal(envelope)
	if err != nil {
		return body, false
	}
	g.mu.Lock()
	g.cumulativeBytes += keptTotal
	g.mu.Unlock()
	return encoded, true
}

func (g *proxyOutputGuard) writeSpill(serverName, content string) string {
	g.mu.Lock()
	dir := g.spillDir
	if dir == "" {
		g.mu.Unlock()
		return ""
	}
	g.spillSeq++
	seq := g.spillSeq
	g.mu.Unlock()

	path := WriteSpillFile(dir, "mcp", serverName, seq, content, proxyToolOutputSpillMaxBytes)
	if path != "" {
		g.mu.Lock()
		g.spillCreated = true
		g.mu.Unlock()
	}
	return path
}

func proxyHeadTailExcerpt(text string, limit int) string {
	if limit <= 0 {
		return ""
	}
	if len(text) <= limit {
		return text
	}
	const sep = "\n... [middle omitted] ...\n"
	if limit <= len(sep)+32 {
		return proxyTruncateHead(text, limit)
	}
	usable := limit - len(sep)
	headLimit := usable * 7 / 10
	tailLimit := usable - headLimit
	return proxyTruncateHead(text, headLimit) + sep + proxyTruncateTail(text, tailLimit)
}

func proxyTruncateHead(input string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(input) <= maxBytes {
		return input
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(input[end]) {
		end--
	}
	return input[:end]
}

func proxyTruncateTail(input string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(input) <= maxBytes {
		return input
	}
	start := len(input) - maxBytes
	for start < len(input) && !utf8.RuneStart(input[start]) {
		start++
	}
	return input[start:]
}
