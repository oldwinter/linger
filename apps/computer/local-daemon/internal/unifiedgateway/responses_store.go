package unifiedgateway

import (
	"container/list"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"
)

const (
	defaultResponsesMaxEntries    = 64
	defaultResponsesMaxEntryBytes = 256 << 10 // 256 KiB per cached response chain
	defaultResponsesMaxTotalBytes = 16 << 20  // 16 MiB total RAM budget
	defaultResponsesTTL           = 15 * time.Minute
	defaultResponsesMaxChainDepth = 64
	defaultResponsesMaxMessages   = 256
	maxPreviousResponseIDLen      = 128
)

var (
	errInvalidPreviousResponseID = errors.New("invalid or expired previous_response_id")
	errResponsesChainTooDeep     = errors.New("conversation continuation chain exceeded maximum depth")
)

type responsesStoreOptions struct {
	maxEntries    int
	maxEntryBytes int
	maxTotalBytes int
	ttl           time.Duration
	maxChainDepth int
	maxMessages   int
}

type responseCacheEntry struct {
	id               string
	keyVersion       uint64
	boundary         string
	authenticated    bool
	canonicalModelID string
	messages         []map[string]any
	hasImages        bool
	depth            int
	sizeBytes        int
	createdAt        time.Time
	lastUsedAt       time.Time
	elem             *list.Element
}

// responseCacheSnapshot is an isolated deep copy returned to a request handler
// so concurrent readers/writers never share mutable map or slice memory.
type responseCacheSnapshot struct {
	ID               string
	KeyVersion       uint64
	Boundary         string
	Authenticated    bool
	CanonicalModelID string
	Messages         []map[string]any
	HasImages        bool
	Depth            int
}

type responseCacheEpoch struct {
	global   uint64
	boundary uint64
}

type responseCacheEpochs struct {
	global uint64
	local  uint64
	lan    uint64
}

func (e responseCacheEpochs) forBoundary(boundary string) responseCacheEpoch {
	switch strings.TrimSpace(boundary) {
	case listenerBoundaryLocal:
		return responseCacheEpoch{global: e.global, boundary: e.local}
	case listenerBoundaryLAN:
		return responseCacheEpoch{global: e.global, boundary: e.lan}
	default:
		return responseCacheEpoch{global: e.global}
	}
}

// responsesStore is a pure in-memory, strictly bounded LRU + TTL cache for
// OpenAI Responses API `previous_response_id` multi-turn continuations.
//
// Security and privacy invariants:
//   - Never writes prompt, tool output, or reply content to disk, logs, or diagnostics.
//   - Strictly isolates entries by (keyVersion, boundary, authenticated, canonicalModelID).
//   - Immediately purged on API key rotation, auth-mode changes, Service Stop/Close, or Airgap/LAN revocation.
//   - Enforces hard caps on entry count, per-entry bytes, total bytes, TTL, and chain depth.
type responsesStore struct {
	mu            sync.Mutex
	gen           uint64
	boundaryGen   map[string]uint64
	maxEntries    int
	maxEntryBytes int
	maxTotalBytes int
	ttl           time.Duration
	maxChainDepth int
	maxMessages   int
	totalBytes    int
	entries       map[string]*responseCacheEntry
	lru           *list.List
}

func newResponsesStore(opts responsesStoreOptions) *responsesStore {
	if opts.maxEntries <= 0 {
		opts.maxEntries = defaultResponsesMaxEntries
	}
	if opts.maxEntryBytes <= 0 {
		opts.maxEntryBytes = defaultResponsesMaxEntryBytes
	}
	if opts.maxTotalBytes <= 0 {
		opts.maxTotalBytes = defaultResponsesMaxTotalBytes
	}
	if opts.ttl <= 0 {
		opts.ttl = defaultResponsesTTL
	}
	if opts.maxChainDepth <= 0 {
		opts.maxChainDepth = defaultResponsesMaxChainDepth
	}
	if opts.maxMessages <= 0 {
		opts.maxMessages = defaultResponsesMaxMessages
	}
	return &responsesStore{
		boundaryGen:   make(map[string]uint64),
		maxEntries:    opts.maxEntries,
		maxEntryBytes: opts.maxEntryBytes,
		maxTotalBytes: opts.maxTotalBytes,
		ttl:           opts.ttl,
		maxChainDepth: opts.maxChainDepth,
		maxMessages:   opts.maxMessages,
		entries:       make(map[string]*responseCacheEntry, opts.maxEntries),
		lru:           list.New(),
	}
}

func isValidResponseCacheID(id string) bool {
	if id == "" || len(id) > maxPreviousResponseIDLen || !strings.HasPrefix(id, "resp_") {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

func cloneMessagesWithSize(messages []map[string]any) ([]map[string]any, int, error) {
	encoded, err := json.Marshal(messages)
	if err != nil {
		return nil, 0, err
	}
	var cloned []map[string]any
	if err := json.Unmarshal(encoded, &cloned); err != nil {
		return nil, 0, err
	}
	return cloned, len(encoded), nil
}

// Lookup retrieves a cached conversation state ONLY when id exists, is unexpired,
// and matches keyVersion, network boundary, authentication state, and canonical
// model ID. Any mismatch fails closed identically to a missing ID to prevent
// cross-boundary, cross-auth, or cross-model existence disclosure.
func (s *responsesStore) Lookup(
	id string,
	keyVersion uint64,
	boundary string,
	authenticated bool,
	canonicalModelID string,
	now time.Time,
) (responseCacheSnapshot, error) {
	if s == nil {
		return responseCacheSnapshot{}, errInvalidPreviousResponseID
	}
	trimmedID := strings.TrimSpace(id)
	if !isValidResponseCacheID(trimmedID) {
		return responseCacheSnapshot{}, errInvalidPreviousResponseID
	}
	normBoundary := strings.TrimSpace(boundary)
	normModel := strings.TrimSpace(canonicalModelID)
	if normBoundary == "" || normModel == "" {
		return responseCacheSnapshot{}, errInvalidPreviousResponseID
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	s.evictExpiredLocked(now)
	entry, ok := s.entries[trimmedID]
	if !ok {
		return responseCacheSnapshot{}, errInvalidPreviousResponseID
	}
	if entry.keyVersion != keyVersion ||
		entry.boundary != normBoundary ||
		entry.authenticated != authenticated ||
		entry.canonicalModelID != normModel {
		return responseCacheSnapshot{}, errInvalidPreviousResponseID
	}
	if entry.depth >= s.maxChainDepth {
		return responseCacheSnapshot{}, errResponsesChainTooDeep
	}
	clonedMsgs, _, err := cloneMessagesWithSize(entry.messages)
	if err != nil {
		return responseCacheSnapshot{}, errInvalidPreviousResponseID
	}
	entry.lastUsedAt = now
	s.lru.MoveToFront(entry.elem)
	return responseCacheSnapshot{
		ID:               entry.id,
		KeyVersion:       entry.keyVersion,
		Boundary:         entry.boundary,
		Authenticated:    entry.authenticated,
		CanonicalModelID: entry.canonicalModelID,
		Messages:         clonedMsgs,
		HasImages:        entry.hasImages,
		Depth:            entry.depth,
	}, nil
}

// Epochs returns the monotonic global and per-boundary cache epochs so request
// handlers can capture them atomically at request entry and pass them to
// PutIfEpoch to block stale in-flight writebacks after Clear or DeleteByBoundary.
func (s *responsesStore) Epochs() responseCacheEpochs {
	if s == nil {
		return responseCacheEpochs{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return responseCacheEpochs{
		global: s.gen,
		local:  s.boundaryGen[listenerBoundaryLocal],
		lan:    s.boundaryGen[listenerBoundaryLAN],
	}
}

// Put stores one completed conversation snapshot in bounded RAM. Entries that
// exceed per-entry byte, total byte, message count, or chain depth limits are
// safely skipped without failing the user's response.
func (s *responsesStore) Put(
	id string,
	keyVersion uint64,
	boundary string,
	authenticated bool,
	canonicalModelID string,
	messages []map[string]any,
	hasImages bool,
	depth int,
	now time.Time,
) bool {
	return s.putInternal(false, responseCacheEpoch{}, id, keyVersion, boundary, authenticated, canonicalModelID, messages, hasImages, depth, now)
}

// PutIfEpoch stores one completed conversation snapshot ONLY if neither Clear()
// nor DeleteByBoundary(boundary) has occurred since expected was observed.
func (s *responsesStore) PutIfEpoch(
	expected responseCacheEpoch,
	id string,
	keyVersion uint64,
	boundary string,
	authenticated bool,
	canonicalModelID string,
	messages []map[string]any,
	hasImages bool,
	depth int,
	now time.Time,
) bool {
	return s.putInternal(true, expected, id, keyVersion, boundary, authenticated, canonicalModelID, messages, hasImages, depth, now)
}

func (s *responsesStore) putInternal(
	checkEpoch bool,
	expected responseCacheEpoch,
	id string,
	keyVersion uint64,
	boundary string,
	authenticated bool,
	canonicalModelID string,
	messages []map[string]any,
	hasImages bool,
	depth int,
	now time.Time,
) bool {
	if s == nil {
		return false
	}
	trimmedID := strings.TrimSpace(id)
	if !isValidResponseCacheID(trimmedID) || len(messages) == 0 || len(messages) > s.maxMessages {
		return false
	}
	if depth <= 0 {
		depth = 1
	}
	if depth > s.maxChainDepth {
		return false
	}
	normBoundary := strings.TrimSpace(boundary)
	normModel := strings.TrimSpace(canonicalModelID)
	if normBoundary == "" || normModel == "" {
		return false
	}
	clonedMsgs, sizeBytes, err := cloneMessagesWithSize(messages)
	if err != nil || sizeBytes <= 0 || sizeBytes > s.maxEntryBytes || sizeBytes > s.maxTotalBytes {
		return false
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if checkEpoch && (s.gen != expected.global || s.boundaryGen[normBoundary] != expected.boundary) {
		return false
	}
	s.evictExpiredLocked(now)
	if existing, exists := s.entries[trimmedID]; exists {
		s.removeEntryLocked(existing)
	}
	for len(s.entries) >= s.maxEntries || s.totalBytes+sizeBytes > s.maxTotalBytes {
		tail := s.lru.Back()
		if tail == nil {
			break
		}
		evicted, _ := tail.Value.(*responseCacheEntry)
		if evicted == nil {
			s.lru.Remove(tail)
			continue
		}
		s.removeEntryLocked(evicted)
	}
	if len(s.entries) >= s.maxEntries || s.totalBytes+sizeBytes > s.maxTotalBytes {
		return false
	}
	entry := &responseCacheEntry{
		id:               trimmedID,
		keyVersion:       keyVersion,
		boundary:         normBoundary,
		authenticated:    authenticated,
		canonicalModelID: normModel,
		messages:         clonedMsgs,
		hasImages:        hasImages,
		depth:            depth,
		sizeBytes:        sizeBytes,
		createdAt:        now,
		lastUsedAt:       now,
	}
	entry.elem = s.lru.PushFront(entry)
	s.entries[trimmedID] = entry
	s.totalBytes += sizeBytes
	return true
}

// DeleteByBoundary immediately removes every cached response belonging to
// boundary and advances that boundary's generation counter so concurrent
// in-flight requests for the revoked boundary cannot repopulate the cache.
func (s *responsesStore) DeleteByBoundary(boundary string) int {
	if s == nil {
		return 0
	}
	normBoundary := strings.TrimSpace(boundary)
	if normBoundary == "" {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.boundaryGen[normBoundary]++
	removed := 0
	for _, entry := range s.entries {
		if entry.boundary == normBoundary {
			s.removeEntryLocked(entry)
			removed++
		}
	}
	return removed
}

// Clear immediately wipes every cached response from memory and advances the
// monotonic generation counter to block any stale in-flight writebacks.
func (s *responsesStore) Clear() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.gen++
	for k, e := range s.entries {
		e.messages = nil
		delete(s.entries, k)
	}
	s.lru.Init()
	s.totalBytes = 0
}

// Len returns the current number of cached responses (used in diagnostics/tests).
func (s *responsesStore) Len() int {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.entries)
}

// TotalBytes returns the current measured RAM footprint of cached responses.
func (s *responsesStore) TotalBytes() int {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.totalBytes
}

func (s *responsesStore) evictExpiredLocked(now time.Time) {
	if s.ttl <= 0 {
		return
	}
	for el := s.lru.Back(); el != nil; {
		prev := el.Prev()
		entry, _ := el.Value.(*responseCacheEntry)
		if entry == nil {
			s.lru.Remove(el)
			el = prev
			continue
		}
		if now.Sub(entry.createdAt) > s.ttl || now.Sub(entry.lastUsedAt) > s.ttl {
			s.removeEntryLocked(entry)
		}
		el = prev
	}
}

func (s *responsesStore) removeEntryLocked(entry *responseCacheEntry) {
	if entry == nil {
		return
	}
	if entry.elem != nil {
		s.lru.Remove(entry.elem)
		entry.elem = nil
	}
	delete(s.entries, entry.id)
	s.totalBytes -= entry.sizeBytes
	if s.totalBytes < 0 {
		s.totalBytes = 0
	}
	entry.messages = nil
}
