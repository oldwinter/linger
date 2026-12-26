package ux

import (
	"container/list"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	"golang.org/x/text/unicode/norm"
)

const (
	// MaxIndexedSessions bounds ChatTextIndex to 256 sessions with single-entry LRU eviction.
	MaxIndexedSessions = 256
	// SnippetMaxRunes centers each search match inside a 90-rune redacted window.
	SnippetMaxRunes = 90
	// DefaultSearchLimit is the default maximum number of search hits returned.
	DefaultSearchLimit = 30
	// MaxSearchLimit caps cross-session search hits per request.
	MaxSearchLimit = 100
)

// SearchDocument is one redacted message entry stored inside an indexed session.
type SearchDocument struct {
	MessageID string
	Kind      string
	Time      string
	RawText   string
	Folded    string
}

// IndexedSession holds the in-memory searchable text for one pane or archived session.
type IndexedSession struct {
	Revision   string
	SessionKey string
	Address    string
	ArchiveID  string
	Title      string
	Agent      string
	Cwd        string
	UpdatedAt  time.Time
	Docs       []SearchDocument
}

// SearchHit represents one cross-session search match with a centered 90-char
// strictly redacted snippet.
type SearchHit struct {
	SessionKey string `json:"session_key"`
	Address    string `json:"address,omitempty"`
	ArchiveID  string `json:"archive_id,omitempty"`
	MessageID  string `json:"message_id,omitempty"`
	Title      string `json:"title,omitempty"`
	Agent      string `json:"agent,omitempty"`
	Cwd        string `json:"cwd,omitempty"`
	Snippet    string `json:"snippet"`
	UpdatedAt  string `json:"updated_at,omitempty"`
	Score      int    `json:"score"`
}

// ChatTextIndex provides zero-extra-disk-I/O cross-session full-text search
// backed by a 256-entry single-eviction LRU cache with NFD accent folding and
// strict secret redaction on every stored and returned snippet.
type ChatTextIndex struct {
	mu      sync.Mutex
	cap     int
	now     func() time.Time
	ll      *list.List
	entries map[string]*list.Element
}

// NewChatTextIndex constructs a ChatTextIndex (default capacity 256).
func NewChatTextIndex(capacity int, now func() time.Time) *ChatTextIndex {
	if capacity <= 0 {
		capacity = MaxIndexedSessions
	}
	if now == nil {
		now = time.Now
	}
	return &ChatTextIndex{
		cap:     capacity,
		now:     now,
		ll:      list.New(),
		entries: make(map[string]*list.Element, capacity),
	}
}

// Upsert stores or updates an indexed session, redacting all message text and
// pre-computing NFD accent-folded representations. Evicts at most one LRU
// entry when full (never cliff-clears).
func (idx *ChatTextIndex) Upsert(session IndexedSession) {
	if idx == nil {
		return
	}
	key := strings.TrimSpace(session.SessionKey)
	if key == "" {
		return
	}
	cleanDocs := make([]SearchDocument, 0, len(session.Docs))
	for _, doc := range session.Docs {
		cleanText := strings.TrimSpace(redact.Text(doc.RawText))
		if cleanText == "" {
			continue
		}
		cleanDocs = append(cleanDocs, SearchDocument{
			MessageID: doc.MessageID,
			Kind:      doc.Kind,
			Time:      doc.Time,
			RawText:   cleanText,
			Folded:    FoldAccentNFD(cleanText),
		})
	}
	session.SessionKey = key
	session.Title = redact.Text(strings.TrimSpace(session.Title))
	if session.UpdatedAt.IsZero() {
		session.UpdatedAt = idx.now().UTC()
	}
	session.Docs = cleanDocs

	idx.mu.Lock()
	defer idx.mu.Unlock()
	if elem, ok := idx.entries[key]; ok {
		elem.Value = session
		idx.ll.MoveToFront(elem)
		return
	}
	elem := idx.ll.PushFront(session)
	idx.entries[key] = elem
	for idx.ll.Len() > idx.cap {
		oldest := idx.ll.Back()
		if oldest == nil {
			break
		}
		oldSess := oldest.Value.(IndexedSession)
		delete(idx.entries, oldSess.SessionKey)
		idx.ll.Remove(oldest)
	}
}

// Has reports whether sessionKey is currently indexed in memory.
func (idx *ChatTextIndex) Has(sessionKey string) bool {
	if idx == nil {
		return false
	}
	idx.mu.Lock()
	defer idx.mu.Unlock()
	_, ok := idx.entries[strings.TrimSpace(sessionKey)]
	return ok
}

// HasRevision checks the current launch and transcript progress before reusing a live index.
func (idx *ChatTextIndex) HasRevision(key, revision string) bool {
	idx.mu.Lock()
	defer idx.mu.Unlock()
	elem := idx.entries[key]
	return elem != nil && elem.Value.(IndexedSession).Revision == revision
}

// Prune removes stale results from one authoritative collection only.
func (idx *ChatTextIndex) Prune(prefix string, keep map[string]bool) {
	idx.mu.Lock()
	defer idx.mu.Unlock()
	for key, elem := range idx.entries {
		if strings.HasPrefix(key, prefix) && !keep[key] {
			idx.ll.Remove(elem)
			delete(idx.entries, key)
		}
	}
}

// Len returns the number of indexed sessions currently in memory.
func (idx *ChatTextIndex) Len() int {
	if idx == nil {
		return 0
	}
	idx.mu.Lock()
	defer idx.mu.Unlock()
	return idx.ll.Len()
}

// Search queries all indexed sessions in memory with zero extra disk I/O,
// using NFD accent-folded matching and returning centered 90-rune redacted snippets.
func (idx *ChatTextIndex) Search(query string, limit int) []SearchHit {
	if idx == nil {
		return []SearchHit{}
	}
	foldedQuery := FoldAccentNFD(strings.TrimSpace(query))
	if foldedQuery == "" {
		return []SearchHit{}
	}
	if limit <= 0 {
		limit = DefaultSearchLimit
	}
	if limit > MaxSearchLimit {
		limit = MaxSearchLimit
	}
	tokens := strings.Fields(foldedQuery)
	if len(tokens) == 0 {
		return []SearchHit{}
	}

	idx.mu.Lock()
	sessions := make([]IndexedSession, 0, idx.ll.Len())
	for elem := idx.ll.Front(); elem != nil; elem = elem.Next() {
		sessions = append(sessions, elem.Value.(IndexedSession))
	}
	idx.mu.Unlock()

	var hits []SearchHit
	for _, sess := range sessions {
		titleFolded := FoldAccentNFD(sess.Title)
		matched := false
		for i := len(sess.Docs) - 1; i >= 0; i-- {
			doc := sess.Docs[i]
			pos := matchAllTokens(doc.Folded, tokens)
			if pos < 0 {
				continue
			}
			score := 10
			if strings.Contains(doc.Folded, foldedQuery) {
				score += 10
			}
			if titleFolded != "" && strings.Contains(titleFolded, tokens[0]) {
				score += 5
			}
			snippet := buildCenteredSnippet(doc.RawText, tokens[0], SnippetMaxRunes)
			hits = append(hits, SearchHit{
				SessionKey: sess.SessionKey,
				Address:    sess.Address,
				ArchiveID:  sess.ArchiveID,
				MessageID:  doc.MessageID,
				Title:      redact.Text(sess.Title),
				Agent:      sess.Agent,
				Cwd:        sess.Cwd,
				Snippet:    redact.Text(snippet),
				UpdatedAt:  sess.UpdatedAt.UTC().Format(time.RFC3339),
				Score:      score,
			})
			matched = true
			break
		}
		if !matched && titleFolded != "" && matchAllTokens(titleFolded, tokens) >= 0 {
			hits = append(hits, SearchHit{
				SessionKey: sess.SessionKey,
				Address:    sess.Address,
				ArchiveID:  sess.ArchiveID,
				Title:      redact.Text(sess.Title),
				Agent:      sess.Agent,
				Cwd:        sess.Cwd,
				Snippet:    redact.Text(buildCenteredSnippet(sess.Title, tokens[0], SnippetMaxRunes)),
				UpdatedAt:  sess.UpdatedAt.UTC().Format(time.RFC3339),
				Score:      5,
			})
		}
	}

	sort.Slice(hits, func(i, j int) bool {
		if hits[i].Score != hits[j].Score {
			return hits[i].Score > hits[j].Score
		}
		if hits[i].UpdatedAt != hits[j].UpdatedAt {
			return hits[i].UpdatedAt > hits[j].UpdatedAt
		}
		return hits[i].SessionKey < hits[j].SessionKey
	})
	if len(hits) > limit {
		hits = hits[:limit]
	}
	if hits == nil {
		return []SearchHit{}
	}
	return hits
}

// FoldAccentNFD applies Unicode NFD decomposition, strips combining marks
// (unicode.Mn), and lowercases text for accent-insensitive search matching.
func FoldAccentNFD(raw string) string {
	if raw == "" {
		return ""
	}
	decomposed := norm.NFD.String(raw)
	var b strings.Builder
	b.Grow(len(decomposed))
	for _, r := range decomposed {
		if unicode.Is(unicode.Mn, r) {
			continue
		}
		b.WriteRune(unicode.ToLower(r))
	}
	return b.String()
}

func matchAllTokens(folded string, tokens []string) int {
	first := -1
	for _, tok := range tokens {
		pos := strings.Index(folded, tok)
		if pos < 0 {
			return -1
		}
		if first < 0 || pos < first {
			first = pos
		}
	}
	return first
}

func buildCenteredSnippet(raw, firstFoldedToken string, maxRunes int) string {
	collapsed := strings.Join(strings.Fields(raw), " ")
	runes := []rune(collapsed)
	if len(runes) <= maxRunes {
		return collapsed
	}
	// Map folded rune index back onto original runes for centered slicing.
	matchRuneIdx := findFoldedRuneIndex(runes, firstFoldedToken)
	if matchRuneIdx < 0 {
		matchRuneIdx = 0
	}
	half := maxRunes / 2
	start := matchRuneIdx - half
	if start < 0 {
		start = 0
	}
	end := start + maxRunes
	if end > len(runes) {
		end = len(runes)
		start = max(0, end-maxRunes)
	}
	window := string(runes[start:end])
	if start > 0 {
		window = "..." + strings.TrimLeft(window, " ")
	}
	if end < len(runes) {
		window = strings.TrimRight(window, " ") + "..."
	}
	return clipRunes(window, maxRunes)
}

func findFoldedRuneIndex(runes []rune, foldedNeedle string) int {
	if foldedNeedle == "" {
		return 0
	}
	needleRunes := []rune(foldedNeedle)
	if len(needleRunes) == 0 {
		return 0
	}
	foldedPerOrig := make([]string, len(runes))
	for i, r := range runes {
		foldedPerOrig[i] = FoldAccentNFD(string(r))
	}
	var flat strings.Builder
	origPos := make([]int, 0, len(runes))
	for i, piece := range foldedPerOrig {
		for _, fr := range piece {
			flat.WriteRune(fr)
			origPos = append(origPos, i)
		}
	}
	flatStr := flat.String()
	byteIdx := strings.Index(flatStr, foldedNeedle)
	if byteIdx < 0 {
		return 0
	}
	runeOffset := len([]rune(flatStr[:byteIdx]))
	if runeOffset < len(origPos) {
		return origPos[runeOffset]
	}
	return 0
}
