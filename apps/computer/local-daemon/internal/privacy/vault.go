package privacy

import (
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultSessionTTL is the idle lifetime before a session's vault entries expire.
	DefaultSessionTTL = 30 * time.Minute
	maxPlaceholderLen = 48
)

// VaultConfig configures the volatile in-memory pseudonymization vault.
type VaultConfig struct {
	// SessionTTL specifies how long an idle session stays in RAM before eviction.
	// Zero uses DefaultSessionTTL.
	SessionTTL time.Duration
	// Clock overrides time.Now for deterministic unit tests.
	Clock func() time.Time
}

// VaultSessionStats reports safe counts for a session without ever returning raw values.
type VaultSessionStats struct {
	SessionID      string         `json:"session_id"`
	TotalEntries   int            `json:"total_entries"`
	CategoryCounts map[string]int `json:"category_counts"`
	CreatedAt      time.Time      `json:"created_at"`
	LastAccessed   time.Time      `json:"last_accessed"`
	ExpiresAt      time.Time      `json:"expires_at"`
}

type vaultSession struct {
	rawToPlaceholder map[string]string
	placeholderToRaw map[string]string
	prefixCounters   map[string]int
	createdAt        time.Time
	lastAccessed     time.Time
}

// Vault holds volatile, thread-safe, session-scoped reversible mappings between
// sensitive raw strings and deterministic placeholders such as {{COMPANY_1}}.
// Mappings are kept strictly in RAM and are never persisted to disk.
type Vault struct {
	mu       sync.RWMutex
	ttl      time.Duration
	now      func() time.Time
	sessions map[string]*vaultSession
}

// NewVault creates a new in-memory Vault with the supplied configuration.
func NewVault(cfg VaultConfig) *Vault {
	ttl := cfg.SessionTTL
	if ttl <= 0 {
		ttl = DefaultSessionTTL
	}
	clock := cfg.Clock
	if clock == nil {
		clock = time.Now
	}
	return &Vault{
		ttl:      ttl,
		now:      clock,
		sessions: make(map[string]*vaultSession),
	}
}

// GetOrCreatePlaceholder returns the deterministic session-scoped placeholder
// for raw under category, creating one on first observation.
func (v *Vault) GetOrCreatePlaceholder(sessionID string, category EntityCategory, raw string) string {
	if raw == "" {
		return ""
	}
	now := v.now()
	prefix := category.PlaceholderPrefix()

	v.mu.Lock()
	defer v.mu.Unlock()
	v.sweepExpiredLocked(now)

	sess := v.sessions[sessionID]
	if sess == nil {
		sess = &vaultSession{
			rawToPlaceholder: make(map[string]string),
			placeholderToRaw: make(map[string]string),
			prefixCounters:   make(map[string]int),
			createdAt:        now,
			lastAccessed:     now,
		}
		v.sessions[sessionID] = sess
	} else {
		sess.lastAccessed = now
	}

	if existing, ok := sess.rawToPlaceholder[raw]; ok {
		return existing
	}

	sess.prefixCounters[prefix]++
	placeholder := fmt.Sprintf("{{%s_%d}}", prefix, sess.prefixCounters[prefix])
	sess.rawToPlaceholder[raw] = placeholder
	sess.placeholderToRaw[placeholder] = raw
	return placeholder
}

// Pseudonymize replaces the supplied non-overlapping findings in text with
// session-scoped reversible placeholders and returns the masked text plus the
// number of replaced spans.
func (v *Vault) Pseudonymize(sessionID string, text string, findings []Finding) (string, int) {
	if text == "" || len(findings) == 0 {
		return text, 0
	}
	normalized := normalizeSpans(findings, len(text))
	if len(normalized) == 0 {
		return text, 0
	}

	var out strings.Builder
	out.Grow(len(text))
	prev := 0
	replaced := 0
	for _, f := range normalized {
		if f.Start < prev || f.End > len(text) || f.Start >= f.End {
			continue
		}
		raw := text[f.Start:f.End]
		placeholder := v.GetOrCreatePlaceholder(sessionID, f.Category, raw)
		out.WriteString(text[prev:f.Start])
		out.WriteString(placeholder)
		prev = f.End
		replaced++
	}
	out.WriteString(text[prev:])
	return out.String(), replaced
}

// Lookup returns the original value for placeholder in sessionID, if present and unexpired.
func (v *Vault) Lookup(sessionID, placeholder string) (string, bool) {
	now := v.now()
	v.mu.Lock()
	defer v.mu.Unlock()

	sess := v.sessions[sessionID]
	if sess == nil {
		return "", false
	}
	if v.isExpired(sess, now) {
		clearSession(sess)
		delete(v.sessions, sessionID)
		return "", false
	}
	sess.lastAccessed = now
	raw, ok := sess.placeholderToRaw[placeholder]
	return raw, ok
}

// HasSession reports whether sessionID currently holds any unexpired mappings.
func (v *Vault) HasSession(sessionID string) bool {
	now := v.now()
	v.mu.RLock()
	sess := v.sessions[sessionID]
	if sess == nil || v.isExpired(sess, now) {
		v.mu.RUnlock()
		return false
	}
	hasEntries := len(sess.placeholderToRaw) > 0
	v.mu.RUnlock()
	return hasEntries
}

// RehydrateText restores every known placeholder for sessionID in text and
// returns the restored text and the count of restored placeholder occurrences.
func (v *Vault) RehydrateText(sessionID, text string) (string, int) {
	if text == "" || !v.HasSession(sessionID) {
		return text, 0
	}
	rehydrator := NewStreamRehydrator(v, sessionID)
	out := rehydrator.Process(text) + rehydrator.Flush()
	return out, rehydrator.RehydratedCount()
}

// Purge immediately removes and clears all mappings for sessionID from memory.
func (v *Vault) Purge(sessionID string) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if sess, ok := v.sessions[sessionID]; ok {
		clearSession(sess)
		delete(v.sessions, sessionID)
	}
}

// PurgeAll clears every active session from memory.
func (v *Vault) PurgeAll() {
	v.mu.Lock()
	defer v.mu.Unlock()
	for id, sess := range v.sessions {
		clearSession(sess)
		delete(v.sessions, id)
	}
}

// SweepExpired evicts every session whose idle duration exceeds SessionTTL
// and returns the count of evicted sessions.
func (v *Vault) SweepExpired() int {
	now := v.now()
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.sweepExpiredLocked(now)
}

// SessionStats returns secret-free metadata for sessionID.
func (v *Vault) SessionStats(sessionID string) (VaultSessionStats, bool) {
	now := v.now()
	v.mu.RLock()
	defer v.mu.RUnlock()
	sess := v.sessions[sessionID]
	if sess == nil || v.isExpired(sess, now) {
		return VaultSessionStats{}, false
	}
	counts := make(map[string]int, len(sess.prefixCounters))
	for prefix, count := range sess.prefixCounters {
		counts[prefix] = count
	}
	return VaultSessionStats{
		SessionID:      sessionID,
		TotalEntries:   len(sess.placeholderToRaw),
		CategoryCounts: counts,
		CreatedAt:      sess.createdAt,
		LastAccessed:   sess.lastAccessed,
		ExpiresAt:      sess.lastAccessed.Add(v.ttl),
	}, true
}

func (v *Vault) isExpired(sess *vaultSession, now time.Time) bool {
	return now.Sub(sess.lastAccessed) >= v.ttl
}

func (v *Vault) sweepExpiredLocked(now time.Time) int {
	evicted := 0
	for id, sess := range v.sessions {
		if v.isExpired(sess, now) {
			clearSession(sess)
			delete(v.sessions, id)
			evicted++
		}
	}
	return evicted
}

func clearSession(sess *vaultSession) {
	clear(sess.rawToPlaceholder)
	clear(sess.placeholderToRaw)
	clear(sess.prefixCounters)
}

// normalizeSpans sorts and deduplicates overlapping findings so replacements
// apply cleanly in left-to-right byte order.
func normalizeSpans(findings []Finding, textLen int) []Finding {
	valid := make([]Finding, 0, len(findings))
	for _, f := range findings {
		if f.Start < 0 || f.End > textLen || f.Start >= f.End {
			continue
		}
		valid = append(valid, f)
	}
	if len(valid) <= 1 {
		return valid
	}
	sort.Slice(valid, func(i, j int) bool {
		if valid[i].Start != valid[j].Start {
			return valid[i].Start < valid[j].Start
		}
		// Prefer deterministic/glossary matches over probabilistic classifier on exact ties,
		// then longer span, then higher risk.
		if valid[i].End != valid[j].End {
			return valid[i].End > valid[j].End
		}
		if riskRank(valid[i].Risk) != riskRank(valid[j].Risk) {
			return riskRank(valid[i].Risk) > riskRank(valid[j].Risk)
		}
		return sourcePriority(valid[i].Source) > sourcePriority(valid[j].Source)
	})
	merged := make([]Finding, 0, len(valid))
	for _, candidate := range valid {
		if len(merged) == 0 {
			merged = append(merged, candidate)
			continue
		}
		last := merged[len(merged)-1]
		if candidate.Start < last.End {
			// Overlap: keep the higher-priority finding (longer/higher risk/deterministic).
			if shouldReplaceOverlap(last, candidate) {
				merged[len(merged)-1] = candidate
			}
			continue
		}
		merged = append(merged, candidate)
	}
	return merged
}

func sourcePriority(src DetectionSource) int {
	switch src {
	case SourceDeterministic:
		return 3
	case SourceGlossary:
		return 2
	case SourceLocalClassifier:
		return 1
	default:
		return 0
	}
}

func shouldReplaceOverlap(current, candidate Finding) bool {
	if riskRank(candidate.Risk) != riskRank(current.Risk) {
		return riskRank(candidate.Risk) > riskRank(current.Risk)
	}
	if (candidate.End - candidate.Start) != (current.End - current.Start) {
		return (candidate.End - candidate.Start) > (current.End - current.Start)
	}
	return sourcePriority(candidate.Source) > sourcePriority(current.Source)
}
