package ux

import (
	"bufio"
	"bytes"
	"container/list"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const (
	// MaxPastSessionsPerEngine bounds filesystem discovery per external agent.
	MaxPastSessionsPerEngine = 80
	// MaxPastSessionCacheEntries bounds the single-entry LRU metadata cache.
	MaxPastSessionCacheEntries = 256
	// MaxPastSessionProbeBytes caps the head bytes inspected per external file.
	MaxPastSessionProbeBytes = 32 * 1024
)

// PastSessionsOptions configures read-only discovery of external agent sessions.
type PastSessionsOptions struct {
	HomeDir    string
	AgyHomeDir string
	Now        func() time.Time
}

type pastSessionCacheEntry struct {
	path      string
	modTimeNS int64
	size      int64
	entry     ArchiveEntry
}

// PastSessionsScanner performs strictly 100% read-only, O_NOFOLLOW, rooted
// regular-file discovery across external agent session directories (claude,
// codex, pi, agy) using a single-entry LRU cache (never cliff-cleared).
type PastSessionsScanner struct {
	homeDir    string
	agyHomeDir string
	now        func() time.Time

	mu     sync.Mutex
	ll     *list.List
	byPath map[string]*list.Element
	byID   map[string]ArchiveEntry
}

// NewPastSessionsScanner creates a read-only PastSessionsScanner.
func NewPastSessionsScanner(opts PastSessionsOptions) *PastSessionsScanner {
	clock := opts.Now
	if clock == nil {
		clock = time.Now
	}
	agyHome := strings.TrimSpace(opts.AgyHomeDir)
	if agyHome == "" && strings.TrimSpace(opts.HomeDir) != "" {
		agyHome = filepath.Join(opts.HomeDir, ".gemini", "antigravity")
	}
	return &PastSessionsScanner{
		homeDir:    strings.TrimSpace(opts.HomeDir),
		agyHomeDir: agyHome,
		now:        clock,
		ll:         list.New(),
		byPath:     make(map[string]*list.Element, MaxPastSessionCacheEntries),
		byID:       make(map[string]ArchiveEntry, MaxPastSessionCacheEntries),
	}
}

// Scan discovers recent external sessions read-only across claude, codex, pi,
// and agy without ever writing, creating, or deleting external files.
func (p *PastSessionsScanner) Scan(ctx context.Context) []ArchiveEntry {
	if p == nil || p.homeDir == "" {
		return []ArchiveEntry{}
	}
	var out []ArchiveEntry
	out = append(out, p.scanClaude(ctx)...)
	out = append(out, p.scanCodex(ctx)...)
	out = append(out, p.scanPi(ctx)...)
	out = append(out, p.scanAgy(ctx)...)

	p.mu.Lock()
	for _, entry := range out {
		p.byID[entry.ID] = entry
	}
	// Trim byID smoothly without cliff-clearing.
	for len(p.byID) > MaxPastSessionCacheEntries*2 {
		for k := range p.byID {
			delete(p.byID, k)
			break
		}
	}
	p.mu.Unlock()
	return out
}

// Lookup finds one discovered read-only past session by its deterministic ID.
func (p *PastSessionsScanner) Lookup(ctx context.Context, id string) (ArchiveEntry, bool) {
	if p == nil {
		return ArchiveEntry{}, false
	}
	p.mu.Lock()
	if entry, ok := p.byID[id]; ok {
		p.mu.Unlock()
		return entry, true
	}
	p.mu.Unlock()
	for _, entry := range p.Scan(ctx) {
		if entry.ID == id {
			return entry, true
		}
	}
	return ArchiveEntry{}, false
}

func (p *PastSessionsScanner) scanClaude(ctx context.Context) []ArchiveEntry {
	rootDir := filepath.Join(p.homeDir, ".claude", "projects")
	return p.scanTwoLevelJSONL(ctx, rootDir, "claude")
}

func (p *PastSessionsScanner) scanPi(ctx context.Context) []ArchiveEntry {
	rootDir := filepath.Join(p.homeDir, ".pi", "agent", "sessions")
	return p.scanTwoLevelJSONL(ctx, rootDir, "pi")
}

func (p *PastSessionsScanner) scanTwoLevelJSONL(ctx context.Context, rootDir, agent string) []ArchiveEntry {
	projEntries, err := os.ReadDir(rootDir)
	if err != nil {
		return nil
	}
	type candidate struct {
		relPath string
		modTime time.Time
		size    int64
	}
	var cands []candidate
	for _, proj := range projEntries {
		if ctx.Err() != nil {
			break
		}
		if !proj.IsDir() || proj.Type()&os.ModeSymlink != 0 {
			continue
		}
		subDir := filepath.Join(rootDir, proj.Name())
		files, err := os.ReadDir(subDir)
		if err != nil {
			continue
		}
		for _, f := range files {
			if f.IsDir() || f.Type()&os.ModeSymlink != 0 || !strings.HasSuffix(f.Name(), ".jsonl") {
				continue
			}
			info, err := f.Info()
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			cands = append(cands, candidate{
				relPath: filepath.Join(proj.Name(), f.Name()),
				modTime: info.ModTime(),
				size:    info.Size(),
			})
			if len(cands) >= MaxPastSessionsPerEngine*2 {
				break
			}
		}
		if len(cands) >= MaxPastSessionsPerEngine*2 {
			break
		}
	}
	sort.Slice(cands, func(i, j int) bool {
		return cands[i].modTime.After(cands[j].modTime)
	})
	if len(cands) > MaxPastSessionsPerEngine {
		cands = cands[:MaxPastSessionsPerEngine]
	}
	out := make([]ArchiveEntry, 0, len(cands))
	for _, c := range cands {
		if ctx.Err() != nil {
			break
		}
		if entry, ok := p.inspectCandidate(rootDir, c.relPath, agent, c.modTime, c.size); ok {
			out = append(out, entry)
		}
	}
	return out
}

func (p *PastSessionsScanner) scanCodex(ctx context.Context) []ArchiveEntry {
	rootDir := filepath.Join(p.homeDir, ".codex", "sessions")
	type candidate struct {
		relPath string
		modTime time.Time
		size    int64
	}
	var cands []candidate
	years, err := os.ReadDir(rootDir)
	if err != nil {
		return nil
	}
	for _, y := range years {
		if ctx.Err() != nil || !y.IsDir() || y.Type()&os.ModeSymlink != 0 {
			continue
		}
		months, err := os.ReadDir(filepath.Join(rootDir, y.Name()))
		if err != nil {
			continue
		}
		for _, m := range months {
			if !m.IsDir() || m.Type()&os.ModeSymlink != 0 {
				continue
			}
			days, err := os.ReadDir(filepath.Join(rootDir, y.Name(), m.Name()))
			if err != nil {
				continue
			}
			for _, d := range days {
				if !d.IsDir() || d.Type()&os.ModeSymlink != 0 {
					continue
				}
				files, err := os.ReadDir(filepath.Join(rootDir, y.Name(), m.Name(), d.Name()))
				if err != nil {
					continue
				}
				for _, f := range files {
					if f.IsDir() || f.Type()&os.ModeSymlink != 0 || !strings.HasSuffix(f.Name(), ".jsonl") {
						continue
					}
					info, err := f.Info()
					if err != nil || !info.Mode().IsRegular() {
						continue
					}
					cands = append(cands, candidate{
						relPath: filepath.Join(y.Name(), m.Name(), d.Name(), f.Name()),
						modTime: info.ModTime(),
						size:    info.Size(),
					})
					if len(cands) >= MaxPastSessionsPerEngine*2 {
						break
					}
				}
			}
		}
	}
	sort.Slice(cands, func(i, j int) bool {
		return cands[i].modTime.After(cands[j].modTime)
	})
	if len(cands) > MaxPastSessionsPerEngine {
		cands = cands[:MaxPastSessionsPerEngine]
	}
	out := make([]ArchiveEntry, 0, len(cands))
	for _, c := range cands {
		if ctx.Err() != nil {
			break
		}
		if entry, ok := p.inspectCandidate(rootDir, c.relPath, "codex", c.modTime, c.size); ok {
			out = append(out, entry)
		}
	}
	return out
}

func (p *PastSessionsScanner) scanAgy(ctx context.Context) []ArchiveEntry {
	if p.agyHomeDir == "" {
		return nil
	}
	rootDir := filepath.Join(p.agyHomeDir, "brain")
	dirs, err := os.ReadDir(rootDir)
	if err != nil {
		return nil
	}
	type candidate struct {
		relPath string
		modTime time.Time
		size    int64
	}
	var cands []candidate
	for _, d := range dirs {
		if ctx.Err() != nil || !d.IsDir() || d.Type()&os.ModeSymlink != 0 {
			continue
		}
		rel := filepath.Join(d.Name(), ".system_generated", "logs", "transcript.jsonl")
		info, err := os.Lstat(filepath.Join(rootDir, rel))
		if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		cands = append(cands, candidate{
			relPath: rel,
			modTime: info.ModTime(),
			size:    info.Size(),
		})
		if len(cands) >= MaxPastSessionsPerEngine*2 {
			break
		}
	}
	sort.Slice(cands, func(i, j int) bool {
		return cands[i].modTime.After(cands[j].modTime)
	})
	if len(cands) > MaxPastSessionsPerEngine {
		cands = cands[:MaxPastSessionsPerEngine]
	}
	out := make([]ArchiveEntry, 0, len(cands))
	for _, c := range cands {
		if ctx.Err() != nil {
			break
		}
		if entry, ok := p.inspectCandidate(rootDir, c.relPath, "agy", c.modTime, c.size); ok {
			out = append(out, entry)
		}
	}
	return out
}

func (p *PastSessionsScanner) inspectCandidate(
	rootDir, relPath, agent string,
	modTime time.Time,
	size int64,
) (ArchiveEntry, bool) {
	fullPath := filepath.Join(rootDir, relPath)
	modNS := modTime.UnixNano()

	p.mu.Lock()
	if elem, ok := p.byPath[fullPath]; ok {
		cached := elem.Value.(pastSessionCacheEntry)
		if cached.modTimeNS == modNS && cached.size == size {
			p.ll.MoveToFront(elem)
			p.mu.Unlock()
			return cached.entry, true
		}
	}
	p.mu.Unlock()

	// Strictly read-only, O_NOFOLLOW + rooted Lstat + SameFile regular-file validation.
	f, info, err := transcript.OpenRegularUnderRoot(rootDir, relPath)
	if err != nil {
		return ArchiveEntry{}, false
	}
	headBytes, readErr := io.ReadAll(io.LimitReader(f, MaxPastSessionProbeBytes))
	_ = f.Close()
	if readErr != nil {
		return ArchiveEntry{}, false
	}

	cwd, sessionID, preview := extractSessionMetadata(agent, relPath, headBytes)
	sum := sha256.Sum256([]byte(agent + "|" + fullPath))
	id := "ps-" + hex.EncodeToString(sum[:8])
	title := deriveSessionTitle(preview, cwd, sessionID)

	entry := ArchiveEntry{
		ID:            id,
		Source:        "past_session",
		Name:          redact.Text(title),
		Title:         redact.Text(title),
		Preview:       clipRunes(redact.Text(preview), 240),
		Agent:         agent,
		SessionID:     sessionID,
		Cwd:           cwd,
		ResumeCmd:     buildResumeCommand(agent, sessionID),
		ArchivedAt:    info.ModTime().UTC().Format(time.RFC3339),
		UpdatedAt:     info.ModTime().UTC().Format(time.RFC3339),
		ReadOnly:      true,
		SourcePath:    fullPath,
		SourceRootDir: rootDir,
		SourceRelPath: relPath,
	}

	p.mu.Lock()
	if elem, ok := p.byPath[fullPath]; ok {
		elem.Value = pastSessionCacheEntry{
			path:      fullPath,
			modTimeNS: info.ModTime().UnixNano(),
			size:      info.Size(),
			entry:     entry,
		}
		p.ll.MoveToFront(elem)
	} else {
		elem := p.ll.PushFront(pastSessionCacheEntry{
			path:      fullPath,
			modTimeNS: info.ModTime().UnixNano(),
			size:      info.Size(),
			entry:     entry,
		})
		p.byPath[fullPath] = elem
		for p.ll.Len() > MaxPastSessionCacheEntries {
			oldest := p.ll.Back()
			if oldest == nil {
				break
			}
			oldItem := oldest.Value.(pastSessionCacheEntry)
			delete(p.byPath, oldItem.path)
			p.ll.Remove(oldest)
		}
	}
	p.mu.Unlock()
	return entry, true
}

func extractSessionMetadata(agent, relPath string, head []byte) (cwd, sessionID, preview string) {
	base := strings.TrimSuffix(filepath.Base(relPath), ".jsonl")
	switch agent {
	case "agy":
		parts := strings.Split(filepath.ToSlash(relPath), "/")
		if len(parts) > 0 && IsValidSafeSessionID(parts[0]) {
			sessionID = parts[0]
		}
	default:
		if IsValidSafeSessionID(base) {
			sessionID = base
		}
	}

	scanner := bufio.NewScanner(bytes.NewReader(head))
	scanner.Buffer(make([]byte, 4096), MaxPastSessionProbeBytes)
	lines := 0
	for scanner.Scan() && lines < 30 {
		lines++
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 || line[0] != '{' {
			continue
		}
		var obj map[string]any
		if json.Unmarshal(line, &obj) != nil {
			continue
		}
		if cwd == "" {
			if c, ok := obj["cwd"].(string); ok && strings.TrimSpace(c) != "" {
				cwd = strings.TrimSpace(c)
			} else if payload, ok := obj["payload"].(map[string]any); ok {
				if c, ok := payload["cwd"].(string); ok && strings.TrimSpace(c) != "" {
					cwd = strings.TrimSpace(c)
				}
			}
		}
		if sid, ok := obj["sessionId"].(string); ok {
			if trimmed := strings.TrimSpace(sid); IsValidSafeSessionID(trimmed) {
				sessionID = trimmed
			} else if trimmed != "" {
				// Untrusted JSONL carried a non-allowlisted sessionId; clear so reopen cannot run it.
				sessionID = ""
			}
		} else if sid, ok := obj["session_id"].(string); ok {
			if trimmed := strings.TrimSpace(sid); IsValidSafeSessionID(trimmed) {
				sessionID = trimmed
			} else if trimmed != "" {
				sessionID = ""
			}
		}
		if preview == "" {
			preview = extractLinePreview(obj)
		}
		if cwd != "" && preview != "" {
			break
		}
	}
	return cwd, sessionID, preview
}

func extractLinePreview(obj map[string]any) string {
	for _, key := range []string{"text", "prompt", "content"} {
		if s, ok := obj[key].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	if msg, ok := obj["message"].(map[string]any); ok {
		if s, ok := msg["content"].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
		if arr, ok := msg["content"].([]any); ok {
			for _, part := range arr {
				if m, ok := part.(map[string]any); ok {
					if t, ok := m["text"].(string); ok && strings.TrimSpace(t) != "" {
						return strings.TrimSpace(t)
					}
				}
			}
		}
	}
	if payload, ok := obj["payload"].(map[string]any); ok {
		if s, ok := payload["message"].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	return ""
}

func deriveSessionTitle(preview, cwd, sessionID string) string {
	if p := strings.TrimSpace(preview); p != "" {
		firstLine, _, _ := strings.Cut(p, "\n")
		return clipRunes(strings.TrimSpace(firstLine), 80)
	}
	if cwd != "" {
		return filepath.Base(cwd)
	}
	return sessionID
}

func buildResumeCommand(agent, sessionID string) string {
	argv, ok := BuildResumeArgv(agent, sessionID)
	if !ok {
		return ""
	}
	return FormatSafeResumeCommand(argv)
}
