package provider

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"sync"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const quotaCooldownLogThrottle = 1 * time.Minute

// QuotaCooldown holds the active rate-limit / quota cooldown window for a
// single-account subscription runtime scope.
type QuotaCooldown struct {
	Runtime         string
	ResetsAt        time.Time
	ParsedResetTime bool
	BlockedCount    int
}

type quotaCooldownEntry struct {
	runtime         string
	resetsAt        time.Time
	parsedResetTime bool
	blockedCount    int
	lastBlockedLog  time.Time
}

// QuotaCooldownTracker tracks in-memory account-level quota cooldowns for
// single-account subscription runtimes (when SubscriptionPool has no profiles
// configured for that runtime). Once a runtime exhausts quota, subsequent
// run.start operations sharing the same credential scope fail fast without
// spawning provider subprocesses until ResetsAt elapses or Clear is called.
type QuotaCooldownTracker struct {
	mu      sync.Mutex
	now     func() time.Time
	entries map[string]*quotaCooldownEntry
}

// NewQuotaCooldownTracker creates an empty tracker using optional clock `now`.
func NewQuotaCooldownTracker(now func() time.Time) *QuotaCooldownTracker {
	return &QuotaCooldownTracker{
		now:     now,
		entries: make(map[string]*quotaCooldownEntry),
	}
}

func (t *QuotaCooldownTracker) currentTime() time.Time {
	if t != nil && t.now != nil {
		return t.now().UTC()
	}
	return time.Now().UTC()
}

// Active reports whether `scopeKey` is currently cooling down. Expired entries
// are automatically pruned so normal dispatch resumes once ResetsAt passes.
func (t *QuotaCooldownTracker) Active(scopeKey string) (QuotaCooldown, bool) {
	if t == nil {
		return QuotaCooldown{}, false
	}
	key := strings.TrimSpace(scopeKey)
	if key == "" {
		return QuotaCooldown{}, false
	}
	now := t.currentTime()
	t.mu.Lock()
	defer t.mu.Unlock()
	entry, ok := t.entries[key]
	if !ok {
		return QuotaCooldown{}, false
	}
	if !entry.resetsAt.After(now) {
		delete(t.entries, key)
		return QuotaCooldown{}, false
	}
	return QuotaCooldown{
		Runtime:         entry.runtime,
		ResetsAt:        entry.resetsAt,
		ParsedResetTime: entry.parsedResetTime,
		BlockedCount:    entry.blockedCount,
	}, true
}

// Record enters or extends a cooldown window for `scopeKey`. `entered` is true
// when the scope newly entered cooldown or extended its reset deadline.
func (t *QuotaCooldownTracker) Record(scopeKey string, event QuotaLimitEvent) (entered bool, active QuotaCooldown) {
	if t == nil {
		return false, QuotaCooldown{}
	}
	key := strings.TrimSpace(scopeKey)
	if key == "" {
		return false, QuotaCooldown{}
	}
	now := t.currentTime()
	resetsAt := clampQuotaReset(event.ResetsAt, now)
	runtime := strings.ToLower(strings.TrimSpace(event.Runtime))

	t.mu.Lock()
	defer t.mu.Unlock()
	existing, exists := t.entries[key]
	if !exists || !existing.resetsAt.After(now) {
		entry := &quotaCooldownEntry{
			runtime:         runtime,
			resetsAt:        resetsAt,
			parsedResetTime: event.ParsedResetTime,
		}
		t.entries[key] = entry
		return true, QuotaCooldown{
			Runtime:         entry.runtime,
			ResetsAt:        entry.resetsAt,
			ParsedResetTime: entry.parsedResetTime,
		}
	}
	if resetsAt.After(existing.resetsAt) {
		existing.resetsAt = resetsAt
		existing.parsedResetTime = existing.parsedResetTime || event.ParsedResetTime
		entered = true
	}
	return entered, QuotaCooldown{
		Runtime:         existing.runtime,
		ResetsAt:        existing.resetsAt,
		ParsedResetTime: existing.parsedResetTime,
		BlockedCount:    existing.blockedCount,
	}
}

// NoteBlocked increments the suppressed fast-fail counter for an active
// cooldown and reports whether a throttled summary log should be emitted.
func (t *QuotaCooldownTracker) NoteBlocked(scopeKey string) (blockedCount int, shouldLog bool) {
	if t == nil {
		return 0, false
	}
	key := strings.TrimSpace(scopeKey)
	if key == "" {
		return 0, false
	}
	now := t.currentTime()
	t.mu.Lock()
	defer t.mu.Unlock()
	entry, ok := t.entries[key]
	if !ok || !entry.resetsAt.After(now) {
		return 0, false
	}
	entry.blockedCount++
	if entry.lastBlockedLog.IsZero() || now.Sub(entry.lastBlockedLog) >= quotaCooldownLogThrottle {
		entry.lastBlockedLog = now
		shouldLog = true
	}
	return entry.blockedCount, shouldLog
}

// Clear removes any active cooldown for `scopeKey` (for example after a run
// completes successfully or credentials change).
func (t *QuotaCooldownTracker) Clear(scopeKey string) bool {
	if t == nil {
		return false
	}
	key := strings.TrimSpace(scopeKey)
	if key == "" {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, ok := t.entries[key]; !ok {
		return false
	}
	delete(t.entries, key)
	return true
}

func quotaCooldownScopeKey(spec OperationSpec) string {
	runtime := strings.ToLower(strings.TrimSpace(spec.Provider))
	if runtime == "" {
		return ""
	}
	var homeOverride string
	switch runtime {
	case "antigravity":
		homeOverride = localworkspace.EnvLookup(spec.Environment, "ANTIGRAVITY_HOME")
	case "claude":
		homeOverride = localworkspace.EnvLookup(spec.Environment, "CLAUDE_CONFIG_DIR")
	case "codex":
		homeOverride = localworkspace.EnvLookup(spec.Environment, "CODEX_HOME")
	case "gemini":
		homeOverride = localworkspace.EnvLookup(spec.Environment, "GEMINI_CLI_HOME")
	case "cursor":
		homeOverride = localworkspace.EnvLookup(spec.Environment, "CURSOR_CONFIG_DIR")
	case "opencode":
		homeOverride = localworkspace.EnvLookup(spec.Environment, "OPENCODE_CONFIG_DIR")
	case "hermes":
		homeOverride = localworkspace.EnvLookup(spec.Environment, "HERMES_HOME")
	}
	homeOverride = strings.TrimSpace(homeOverride)
	if homeOverride == "" {
		return runtime
	}
	sum := sha256.Sum256([]byte(homeOverride))
	return runtime + ":home:" + hex.EncodeToString(sum[:6])
}

// classifyQuotaFailure inspects both Error and PublicDetail alongside
// structured diagnostics so a generic PublicDetail fallback never hides a
// provider quota message carried in Error (or vice versa).
func classifyQuotaFailure(runtime, profileID string, result Result, now time.Time) (QuotaLimitEvent, bool) {
	primary := strings.TrimSpace(result.Error)
	secondary := strings.TrimSpace(result.PublicDetail)
	if primary != "" {
		if event, ok := ClassifyQuotaLimit(runtime, profileID, primary, result.Diagnostics, now); ok {
			return event, true
		}
	}
	if secondary != "" && secondary != primary {
		if event, ok := ClassifyQuotaLimit(runtime, profileID, secondary, result.Diagnostics, now); ok {
			return event, true
		}
	}
	if primary == "" && secondary == "" {
		return ClassifyQuotaLimit(runtime, profileID, "", result.Diagnostics, now)
	}
	return QuotaLimitEvent{}, false
}
