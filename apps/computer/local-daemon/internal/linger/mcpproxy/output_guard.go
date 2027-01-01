package mcpproxy

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	maxSpillLabelLen  = 36
	maxSpillPrefixLen = 24
)

// OperationSpillDir computes a deterministic private spill directory under a
// Context View workspace's playground folder for masked tool outputs.
func OperationSpillDir(contextWorkspaceDir, subdir, key string) string {
	ctxDir := strings.TrimSpace(contextWorkspaceDir)
	if ctxDir == "" || !filepath.IsAbs(ctxDir) || hasRawTraversalOrNul(ctxDir) {
		return ""
	}
	cleanSubdir := strings.TrimSpace(subdir)
	if !isSafeSinglePathSegment(cleanSubdir) {
		return ""
	}
	sum := sha256.Sum256([]byte(key))
	return filepath.Join(filepath.Clean(ctxDir), "playground", cleanSubdir, hex.EncodeToString(sum[:6]))
}

func sanitizeSpillSegment(raw string, maxLen int) string {
	var b strings.Builder
	prevUnderscore := false
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if b.Len() >= maxLen {
			break
		}
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteByte(byte(r))
			prevUnderscore = r == '_'
		} else if b.Len() > 0 && !prevUnderscore {
			b.WriteByte('_')
			prevUnderscore = true
		}
	}
	return strings.Trim(b.String(), "_")
}

// WriteSpillFile writes bounded raw tool output to a private spill directory
// confined via os.Root and returns the saved file path (or empty string on failure).
func WriteSpillFile(dir, prefix, label string, seq int, content string, maxBytes int) string {
	leafRoot, err := openSpillDirRoot(dir, true)
	if err != nil {
		return ""
	}
	defer leafRoot.Close()

	safePrefix := sanitizeSpillSegment(prefix, maxSpillPrefixLen)
	if safePrefix == "" {
		safePrefix = "spill"
	}
	safeLabel := sanitizeSpillSegment(label, maxSpillLabelLen)
	if safeLabel == "" {
		safeLabel = safePrefix
	}
	filename := fmt.Sprintf("%s-%03d-%s.txt", safePrefix, seq, safeLabel)
	if !validSpillID(filename) {
		return ""
	}
	capped := content
	if maxBytes > 0 && len(capped) > maxBytes {
		capped = proxyTruncateHead(capped, maxBytes)
	}
	file, err := leafRoot.OpenFile(filename, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return ""
	}
	ident, _, preIdentErr := captureSpillFileIdentity(file)
	var (
		writeErr     error
		postIdent    spillFileIdentity
		postIdentErr error
	)
	if preIdentErr == nil {
		_, writeErr = file.Write([]byte(capped))
		if writeErr == nil {
			postIdent, _, postIdentErr = captureSpillFileIdentity(file)
		}
	}
	closeErr := file.Close()
	if preIdentErr != nil || writeErr != nil || postIdentErr != nil || closeErr != nil || postIdent != ident {
		_ = leafRoot.Remove(filename)
		return ""
	}
	cleanPath := filepath.Join(filepath.Clean(strings.TrimSpace(dir)), filename)
	spillOwners.Delete(cleanPath)
	recordPendingSpillIdentity(cleanPath, ident)
	return cleanPath
}

// FormatMaskedOutputNotice produces a deterministic masking notice appended to
// bounded tool responses across all native runtimes.
func FormatMaskedOutputNotice(keptBytes, originalBytes int, spillPath, fallbackHint string) string {
	return FormatMaskedOutputNoticeWithSpill(keptBytes, originalBytes, spillPath, originalBytes, fallbackHint)
}

// FormatMaskedOutputNoticeWithSpill includes the bounded continuation cursor
// while retaining the legacy human-readable spill path for existing clients.
func FormatMaskedOutputNoticeWithSpill(keptBytes, originalBytes int, spillPath string, spillBytes int, fallbackHint string) string {
	return FormatMaskedOutputNoticeWithCursor(keptBytes, keptBytes, originalBytes, spillPath, spillBytes, fallbackHint)
}

// FormatMaskedOutputNoticeWithCursor formats a bounded output notice with a continuation offset.
func FormatMaskedOutputNoticeWithCursor(keptBytes, headBytes, originalBytes int, spillPath string, spillBytes int, fallbackHint string) string {
	savedTokens := max(1, max(0, originalBytes-keptBytes)/4)
	if spillPath != "" {
		if spillBytes < 0 {
			spillBytes = 0
		}
		spillID := spillIDFromPath(spillPath)
		headBytes = max(0, min(headBytes, spillBytes))
		return fmt.Sprintf(
			"\n\n[Output masked by Linger guard: kept %d of %d bytes (~%d tokens saved). Full output saved to: %s. Continuation spill_id=%s total_bytes=%d shown_bytes=%d next_offset=%d. Use tools/read_spill with this spill_id and offset to continue.]",
			keptBytes, originalBytes, savedTokens, spillPath, spillID, spillBytes, keptBytes, headBytes,
		)
	}
	return fmt.Sprintf(
		"\n\n[Output masked by Linger guard: kept %d of %d bytes (~%d tokens saved). %s]",
		keptBytes, originalBytes, savedTokens, fallbackHint,
	)
}

// SpillFileBytes returns the actual persisted size, which may be lower than
// the source size when the 4 MiB spill ceiling protects disk usage.
func SpillFileBytes(path string, fallback int) int {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" || hasRawTraversalOrNul(trimmed) {
		return fallback
	}
	cleanPath := filepath.Clean(trimmed)
	base := filepath.Base(cleanPath)
	if !isSafeSinglePathSegment(base) {
		return fallback
	}
	dirRoot, err := openSpillDirRoot(filepath.Dir(cleanPath), false)
	if err != nil {
		return fallback
	}
	defer dirRoot.Close()
	if info, err := dirRoot.Lstat(base); err == nil && info.Mode()&os.ModeSymlink == 0 && info.Mode().IsRegular() && info.Size() >= 0 {
		return int(info.Size())
	}
	return fallback
}

// RemoveSpillDirConfined removes a spill directory strictly inside an os.Root
// boundary without traversing symlink or junction ancestors or following
// symlinks inside the target directory.
func RemoveSpillDirConfined(dir string) error {
	err := removeSpillDirConfined(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

// RemoveSpillFileConfined removes a single regular spill file strictly inside
// an os.Root boundary without traversing symlink or junction ancestors or
// removing symlinks, directories, FIFOs, or device nodes.
func RemoveSpillFileConfined(path string) error {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" || !filepath.IsAbs(trimmed) || hasRawTraversalOrNul(trimmed) {
		return errors.New("spill file path is invalid")
	}
	if strings.HasSuffix(trimmed, "/") || strings.HasSuffix(trimmed, `\`) ||
		strings.HasSuffix(trimmed, "/.") || strings.HasSuffix(trimmed, `\.`) {
		return errors.New("spill file path is invalid")
	}
	cleanPath := filepath.Clean(trimmed)
	parentDir := filepath.Dir(cleanPath)
	base := filepath.Base(cleanPath)
	if parentDir == cleanPath || !isSafeSinglePathSegment(base) {
		return errors.New("spill file path is invalid")
	}

	dirRoot, err := openSpillDirRoot(parentDir, false)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer func() { _ = dirRoot.Close() }()

	info, err := dirRoot.Lstat(base)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return errors.New("spill file target is not a regular file")
	}
	if err := dirRoot.Remove(base); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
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
	contextWindow   int
	spillScope      string
	ownedSpills     map[string]struct{}
}

func newProxyOutputGuard(spillDir string) *proxyOutputGuard {
	return newProxyOutputGuardForContext(spillDir, 0, "")
}

func newProxyOutputGuardForContext(spillDir string, contextWindow int, scope string) *proxyOutputGuard {
	return &proxyOutputGuard{
		maxBytes:        native.ToolOutputByteLimit(contextWindow),
		tightMaxBytes:   max(proxyToolOutputTightMaxBytes, native.ToolOutputByteLimit(contextWindow)/2),
		cumulativeLimit: proxyToolOutputCumulativeCap,
		spillDir:        strings.TrimSpace(spillDir),
		contextWindow:   contextWindow,
		spillScope:      scope,
	}
}

func (g *proxyOutputGuard) close() {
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
		_ = RemoveSpillDirConfined(dir)
	}
	for _, path := range owned {
		UnregisterSpillOwner(path)
	}
}

// maskRPCResponse inspects a JSON-RPC 2.0 tools/call response body (single
// object or batch response array) and masks oversized text content with a
// head+tail excerpt, deterministic notice, and optional spill file pointer.
// Normal-sized responses are returned untouched.
func (g *proxyOutputGuard) maskRPCResponse(serverName string, body []byte) ([]byte, bool) {
	if g == nil || len(body) == 0 {
		return body, false
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return body, false
	}
	if trimmed[0] == '[' {
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.UseNumber()
		var batch []any
		if err := dec.Decode(&batch); err != nil || len(batch) == 0 {
			return body, false
		}
		changedAny := false
		for i, rawItem := range batch {
			envelope, ok := rawItem.(map[string]any)
			if !ok || envelope == nil {
				continue
			}
			if g.maskRPCEnvelope(serverName, envelope) {
				batch[i] = envelope
				changedAny = true
			}
		}
		if !changedAny {
			return body, false
		}
		encoded, err := json.Marshal(batch)
		if err != nil {
			return body, false
		}
		return encoded, true
	}

	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var envelope map[string]any
	if err := dec.Decode(&envelope); err != nil || envelope == nil {
		return body, false
	}
	if !g.maskRPCEnvelope(serverName, envelope) {
		return body, false
	}
	encoded, err := json.Marshal(envelope)
	if err != nil {
		return body, false
	}
	return encoded, true
}

func (g *proxyOutputGuard) maskRPCEnvelope(serverName string, envelope map[string]any) bool {
	g.mu.Lock()
	limit := g.maxBytes
	if g.cumulativeBytes >= g.cumulativeLimit {
		limit = g.tightMaxBytes
	}
	g.mu.Unlock()

	resultObj, ok := envelope["result"].(map[string]any)
	if !ok || resultObj == nil {
		return false
	}
	items, ok := resultObj["content"].([]any)
	if !ok || len(items) == 0 {
		return false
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
		return false
	}

	spillPath := g.writeSpill(serverName, strings.Join(fullParts, "\n\n"))
	maskedItems := make([]any, len(items))
	copy(maskedItems, items)
	remaining := limit
	keptTotal := 0
	headTotal := 0
	seenTruncation := false
	lastIdx := textIndices[len(textIndices)-1]
	for pos, idx := range textIndices {
		orig := items[idx].(map[string]any)
		cloned := make(map[string]any, len(orig))
		for k, v := range orig {
			cloned[k] = v
		}
		text := orig["text"].(string)
		if !seenTruncation && pos > 0 {
			headTotal += 2
		}
		share := remaining / (len(textIndices) - pos)
		if share < 256 && remaining > 0 {
			share = remaining
		}
		kept := text
		if len(text) > share {
			var headBytes int
			kept, headBytes = HeadTailExcerptWithHeadBytes(text, share)
			if !seenTruncation {
				headTotal += headBytes
				seenTruncation = true
			}
		} else if !seenTruncation {
			headTotal += len(kept)
		}
		remaining -= len(kept)
		if remaining < 0 {
			remaining = 0
		}
		keptTotal += len(kept)
		if idx == lastIdx {
			kept += FormatMaskedOutputNoticeWithCursor(keptTotal, headTotal, totalTextBytes, spillPath, SpillFileBytes(spillPath, totalTextBytes), "Narrow your tool query.")
		}
		cloned["text"] = kept
		maskedItems[idx] = cloned
	}
	resultObj["content"] = maskedItems
	envelope["result"] = resultObj
	g.mu.Lock()
	g.cumulativeBytes += keptTotal
	g.mu.Unlock()
	return true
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
		RegisterSpillOwner(path, g.spillScope)
		g.mu.Lock()
		g.spillCreated = true
		if g.ownedSpills == nil {
			g.ownedSpills = make(map[string]struct{})
		}
		g.ownedSpills[path] = struct{}{}
		g.mu.Unlock()
	}
	return path
}

func (g *proxyOutputGuard) currentLimit() int {
	if g == nil {
		return proxyToolOutputMaxBytes
	}
	g.mu.Lock()
	limit := g.maxBytes
	if g.cumulativeBytes >= g.cumulativeLimit {
		limit = g.tightMaxBytes
	}
	g.mu.Unlock()
	return limit
}

func (g *proxyOutputGuard) maskRawTextResponse(serverName string, body []byte) ([]byte, bool) {
	if g == nil || len(body) == 0 {
		return body, false
	}
	limit := g.currentLimit()
	if len(body) <= limit {
		g.mu.Lock()
		g.cumulativeBytes += len(body)
		g.mu.Unlock()
		return body, false
	}
	rawText := string(body)
	spillPath := g.writeSpill(serverName, rawText)
	kept, headBytes := HeadTailExcerptWithHeadBytes(rawText, limit)
	notice := FormatMaskedOutputNoticeWithCursor(
		len(kept),
		headBytes,
		len(rawText),
		spillPath,
		SpillFileBytes(spillPath, len(rawText)),
		"Narrow your tool query.",
	)
	g.mu.Lock()
	g.cumulativeBytes += len(kept)
	g.mu.Unlock()
	return []byte(kept + notice), true
}

// ReadSpill reads one bounded continuation slice from this operation's spill.
// The operation-scoped directory and scope token prevent cross-operation reads.
func (g *proxyOutputGuard) ReadSpill(spillID string, offset, maxBytes int) (SpillChunk, error) {
	if g == nil {
		return SpillChunk{}, ErrSpillUnavailable
	}
	return ReadSpillChunk(g.spillDir, g.spillScope, spillID, offset, maxBytes, g.maxBytes)
}

func proxyHeadTailExcerpt(text string, limit int) string {
	excerpt, _ := HeadTailExcerptWithHeadBytes(text, limit)
	return excerpt
}

// HeadTailExcerptWithHeadBytes returns the excerpt and the exact contiguous
// head bytes represented before the omitted middle.
func HeadTailExcerptWithHeadBytes(text string, limit int) (string, int) {
	if limit <= 0 {
		return "", 0
	}
	if len(text) <= limit {
		return text, len(text)
	}
	const sep = "\n... [middle omitted] ...\n"
	if limit <= len(sep)+32 {
		head := proxyTruncateHead(text, limit)
		return head, len(head)
	}
	usable := limit - len(sep)
	headLimit := usable * 7 / 10
	tailLimit := usable - headLimit
	head := proxyTruncateHead(text, headLimit)
	return head + sep + proxyTruncateTail(text, tailLimit), len(head)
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
