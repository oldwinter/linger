package provider

import (
	"crypto/sha256"
	"encoding/hex"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const quotaCooldownLogThrottle = 1 * time.Minute

// QuotaCooldown holds the active rate-limit / quota cooldown window for a
// single-account subscription runtime scope (and model bucket for Antigravity).
type QuotaCooldown struct {
	Runtime         string
	ModelBucket     string
	AccountEmail    string
	ResetsAt        time.Time
	ParsedResetTime bool
	BlockedCount    int
}

type quotaCooldownEntry struct {
	runtime         string
	modelBucket     string
	accountEmail    string
	resetsAt        time.Time
	parsedResetTime bool
	blockedCount    int
	lastBlockedLog  time.Time
}

// QuotaCooldownTracker tracks in-memory account-level quota cooldowns for
// subscription runtimes. Once a runtime exhausts quota, subsequent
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
		ModelBucket:     entry.modelBucket,
		AccountEmail:    entry.accountEmail,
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
	modelBucket := strings.ToLower(strings.TrimSpace(event.ModelBucket))
	accountEmail := SanitizePublicAccountEmail(event.AccountEmail)

	t.mu.Lock()
	defer t.mu.Unlock()
	existing, exists := t.entries[key]
	if !exists || !existing.resetsAt.After(now) {
		entry := &quotaCooldownEntry{
			runtime:         runtime,
			modelBucket:     modelBucket,
			accountEmail:    accountEmail,
			resetsAt:        resetsAt,
			parsedResetTime: event.ParsedResetTime,
		}
		t.entries[key] = entry
		return true, QuotaCooldown{
			Runtime:         entry.runtime,
			ModelBucket:     entry.modelBucket,
			AccountEmail:    entry.accountEmail,
			ResetsAt:        entry.resetsAt,
			ParsedResetTime: entry.parsedResetTime,
		}
	}
	if resetsAt.After(existing.resetsAt) {
		existing.resetsAt = resetsAt
		existing.parsedResetTime = existing.parsedResetTime || event.ParsedResetTime
		entered = true
	}
	if existing.modelBucket == "" && modelBucket != "" {
		existing.modelBucket = modelBucket
	}
	if accountEmail != "" {
		existing.accountEmail = accountEmail
	}
	return entered, QuotaCooldown{
		Runtime:         existing.runtime,
		ModelBucket:     existing.modelBucket,
		AccountEmail:    existing.accountEmail,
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

// ClearRuntime removes all active cooldown entries belonging to `runtime`
// (across all account fingerprints, isolated homes, and model buckets) and
// returns how many entries were cleared.
func (t *QuotaCooldownTracker) ClearRuntime(runtime string) int {
	if t == nil {
		return 0
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	if target == "" {
		return 0
	}
	prefix := target + ":"
	t.mu.Lock()
	defer t.mu.Unlock()
	removed := 0
	for key, entry := range t.entries {
		if entry.runtime == target || key == target || strings.HasPrefix(key, prefix) {
			delete(t.entries, key)
			removed++
		}
	}
	return removed
}

func effectiveQuotaModel(spec OperationSpec) string {
	model := strings.TrimSpace(spec.Model)
	if model == "" || strings.EqualFold(model, "default") || strings.EqualFold(model, antigravityDefaultModelID) {
		model = strings.TrimSpace(spec.DefaultModel)
	}
	return model
}

func effectiveQuotaFailureModel(spec OperationSpec, result Result) string {
	if model := effectiveQuotaModel(spec); model != "" {
		return model
	}
	if !strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") {
		return ""
	}
	inferredBucket := ""
	inferredModel := ""
	for _, usageMap := range []map[string]native.TokenCount{result.LastUsage, result.Usage} {
		for modelID := range usageMap {
			trimmed := strings.TrimSpace(modelID)
			if trimmed == "" || strings.EqualFold(trimmed, "default") || strings.EqualFold(trimmed, antigravityDefaultModelID) {
				continue
			}
			bucket := AntigravityModelBucket(trimmed)
			if bucket == AntigravityQuotaBucketAll {
				continue
			}
			if inferredBucket == "" {
				inferredBucket = bucket
				inferredModel = trimmed
			} else if inferredBucket != bucket {
				return ""
			}
		}
	}
	return inferredModel
}

func quotaCooldownBucketForSpec(spec OperationSpec) string {
	return QuotaModelBucket(spec.Provider, effectiveQuotaModel(spec))
}

func quotaCooldownBucketForFailure(spec OperationSpec, result Result) string {
	return QuotaModelBucket(spec.Provider, effectiveQuotaFailureModel(spec, result))
}

func quotaCooldownScopeKey(spec OperationSpec) string {
	return quotaCooldownScopeKeyFor(spec, localworkspace.AntigravityAccountIdentityFingerprint, quotaCooldownBucketForSpec(spec))
}

func quotaCooldownScopeKeyFor(
	spec OperationSpec,
	antigravityCredFingerprint func(map[string]string) string,
	bucket string,
) string {
	runtime := strings.ToLower(strings.TrimSpace(spec.Provider))
	if runtime == "" {
		return ""
	}
	var homeOverride string
	switch runtime {
	case "antigravity":
		homeOverride = localworkspace.EnvLookup(spec.Environment, "ANTIGRAVITY_APP_DATA_DIR")
		if homeOverride == "" {
			homeOverride = localworkspace.EnvLookup(spec.Environment, "ANTIGRAVITY_HOME")
		}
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
	base := runtime
	if homeOverride != "" {
		sum := sha256.Sum256([]byte(filepath.Clean(homeOverride)))
		base += ":home:" + hex.EncodeToString(sum[:6])
	}
	if runtime != "antigravity" {
		return base
	}
	if antigravityCredFingerprint == nil {
		antigravityCredFingerprint = localworkspace.AntigravityAccountIdentityFingerprint
	}
	if credRev := strings.TrimSpace(antigravityCredFingerprint(spec.Environment)); credRev != "" {
		sum := sha256.Sum256([]byte(credRev))
		base += ":auth:" + hex.EncodeToString(sum[:6])
	}
	normBucket := normalizeQuotaBucket(runtime, bucket)
	return base + ":bucket:" + normBucket
}

func activeQuotaCooldownForSpec(
	tracker *QuotaCooldownTracker,
	spec OperationSpec,
	antigravityCredFingerprint func(map[string]string) string,
) (scopeKey string, active QuotaCooldown, cooling bool) {
	if tracker == nil {
		return "", QuotaCooldown{}, false
	}
	bucket := quotaCooldownBucketForSpec(spec)
	primaryKey := quotaCooldownScopeKeyFor(spec, antigravityCredFingerprint, bucket)
	if cd, ok := tracker.Active(primaryKey); ok {
		return primaryKey, cd, true
	}
	if strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") && bucket != AntigravityQuotaBucketAll {
		allKey := quotaCooldownScopeKeyFor(spec, antigravityCredFingerprint, AntigravityQuotaBucketAll)
		if cd, ok := tracker.Active(allKey); ok {
			return allKey, cd, true
		}
	}
	return primaryKey, QuotaCooldown{}, false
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
