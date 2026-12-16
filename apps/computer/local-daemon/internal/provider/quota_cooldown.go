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
	Runtime              string
	ModelBucket          string
	AccountEmail         string
	AccountIdentityKnown bool `json:"-"`
	ResetsAt             time.Time
	ParsedResetTime      bool
	BlockedCount         int
}

type observedAccountIdentity struct {
	baseScope               string
	executablePath          string
	accountKeyHash          string
	accountEmail            string
	accountIdentityKnown    bool
	supersededDiscoveryHash string
	confirmed               bool
	hasAdoptionLineage      bool
	adoptedFromGen          uint64
	adoptedToGen            uint64
}

type quotaCooldownEntry struct {
	runtime              string
	modelBucket          string
	accountEmail         string
	accountIdentityKnown bool
	resetsAt             time.Time
	parsedResetTime      bool
	blockedCount         int
	lastBlockedLog       time.Time
}

// QuotaCooldownTracker tracks in-memory account-level quota cooldowns for
// subscription runtimes. Once a runtime exhausts quota, subsequent
// run.start operations sharing the same credential scope fail fast without
// spawning provider subprocesses until ResetsAt elapses or Clear is called.
type QuotaCooldownTracker struct {
	mu                 sync.Mutex
	now                func() time.Time
	entries            map[string]*quotaCooldownEntry
	generations        map[string]uint64
	observedIdentities map[string]observedAccountIdentity
}

// NewQuotaCooldownTracker creates an empty tracker using optional clock `now`.
func NewQuotaCooldownTracker(now func() time.Time) *QuotaCooldownTracker {
	return &QuotaCooldownTracker{
		now:                now,
		entries:            make(map[string]*quotaCooldownEntry),
		generations:        make(map[string]uint64),
		observedIdentities: make(map[string]observedAccountIdentity),
	}
}

// Generation returns the monotonic invalidation generation for `runtime`.
// Operations capture this at start and skip stale completion cooldown updates
// if ClearRuntime advances the generation while they are in flight.
func (t *QuotaCooldownTracker) Generation(runtime string) uint64 {
	if t == nil {
		return 0
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	if target == "" {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.generations[target]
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
		Runtime:              entry.runtime,
		ModelBucket:          entry.modelBucket,
		AccountEmail:         entry.accountEmail,
		AccountIdentityKnown: entry.accountIdentityKnown,
		ResetsAt:             entry.resetsAt,
		ParsedResetTime:      entry.parsedResetTime,
		BlockedCount:         entry.blockedCount,
	}, true
}

// Record enters or extends a cooldown window for `scopeKey`. `entered` is true
// when the scope newly entered cooldown or extended its reset deadline.
func (t *QuotaCooldownTracker) Record(scopeKey string, event QuotaLimitEvent) (entered bool, active QuotaCooldown) {
	entered, active, _ = t.recordWithGenerationCheck(scopeKey, event, "", 0, false)
	return entered, active
}

// RecordIfGeneration enters or extends a cooldown window for `scopeKey` only if
// `expectedRuntime`'s generation still matches `expectedGeneration`.
func (t *QuotaCooldownTracker) RecordIfGeneration(scopeKey string, event QuotaLimitEvent, expectedRuntime string, expectedGeneration uint64) (entered bool, active QuotaCooldown, applied bool) {
	return t.recordWithGenerationCheck(scopeKey, event, expectedRuntime, expectedGeneration, true)
}

func (t *QuotaCooldownTracker) recordWithGenerationCheck(scopeKey string, event QuotaLimitEvent, expectedRuntime string, expectedGeneration uint64, checkGeneration bool) (entered bool, active QuotaCooldown, applied bool) {
	if t == nil {
		return false, QuotaCooldown{}, false
	}
	key := strings.TrimSpace(scopeKey)
	if key == "" {
		return false, QuotaCooldown{}, false
	}
	now := t.currentTime()
	expectedTarget := strings.ToLower(strings.TrimSpace(expectedRuntime))

	t.mu.Lock()
	defer t.mu.Unlock()
	if checkGeneration && expectedTarget != "" && t.generations[expectedTarget] != expectedGeneration {
		if !t.matchesAdoptionLineageKeyLocked(expectedTarget, key, expectedGeneration) {
			return false, QuotaCooldown{}, false
		}
	}
	entered, active = t.recordEntryLocked(key, event, now)
	return entered, active, true
}

func (t *QuotaCooldownTracker) recordEntryLocked(key string, event QuotaLimitEvent, now time.Time) (entered bool, active QuotaCooldown) {
	if t.entries == nil {
		t.entries = make(map[string]*quotaCooldownEntry)
	}
	resetsAt := clampQuotaReset(event.ResetsAt, now)
	runtime := strings.ToLower(strings.TrimSpace(event.Runtime))
	modelBucket := strings.ToLower(strings.TrimSpace(event.ModelBucket))
	accountEmail := SanitizePublicAccountEmail(event.AccountEmail)
	accountIdentityKnown := event.AccountIdentityKnown || accountEmail != ""

	existing, exists := t.entries[key]
	if !exists || !existing.resetsAt.After(now) {
		entry := &quotaCooldownEntry{
			runtime:              runtime,
			modelBucket:          modelBucket,
			accountEmail:         accountEmail,
			accountIdentityKnown: accountIdentityKnown,
			resetsAt:             resetsAt,
			parsedResetTime:      event.ParsedResetTime,
		}
		t.entries[key] = entry
		return true, QuotaCooldown{
			Runtime:              entry.runtime,
			ModelBucket:          entry.modelBucket,
			AccountEmail:         entry.accountEmail,
			AccountIdentityKnown: entry.accountIdentityKnown,
			ResetsAt:             entry.resetsAt,
			ParsedResetTime:      entry.parsedResetTime,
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
		existing.accountIdentityKnown = true
	} else if event.AccountIdentityKnown {
		existing.accountEmail = ""
		existing.accountIdentityKnown = true
	}
	return entered, QuotaCooldown{
		Runtime:              existing.runtime,
		ModelBucket:          existing.modelBucket,
		AccountEmail:         existing.accountEmail,
		AccountIdentityKnown: existing.accountIdentityKnown,
		ResetsAt:             existing.resetsAt,
		ParsedResetTime:      existing.parsedResetTime,
		BlockedCount:         existing.blockedCount,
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
	return t.clearWithGenerationCheck(scopeKey, "", 0, false)
}

// ClearIfGeneration removes any active cooldown for `scopeKey` only if
// `expectedRuntime`'s generation still matches `expectedGeneration`.
func (t *QuotaCooldownTracker) ClearIfGeneration(scopeKey string, expectedRuntime string, expectedGeneration uint64) bool {
	return t.clearWithGenerationCheck(scopeKey, expectedRuntime, expectedGeneration, true)
}

func (t *QuotaCooldownTracker) clearWithGenerationCheck(scopeKey string, expectedRuntime string, expectedGeneration uint64, checkGeneration bool) bool {
	if t == nil {
		return false
	}
	key := strings.TrimSpace(scopeKey)
	if key == "" {
		return false
	}
	expectedTarget := strings.ToLower(strings.TrimSpace(expectedRuntime))
	t.mu.Lock()
	defer t.mu.Unlock()
	if checkGeneration && expectedTarget != "" && t.generations[expectedTarget] != expectedGeneration {
		return false
	}
	if _, ok := t.entries[key]; !ok {
		return false
	}
	delete(t.entries, key)
	return true
}

// ClearRuntime removes all active cooldown entries belonging to `runtime`
// (across all account fingerprints, isolated homes, and model buckets), clears
// any adopted pre-refresh observed identity for `runtime`, advances the
// runtime's generation so stale in-flight completions are ignored, and returns
// how many entries were cleared.
func (t *QuotaCooldownTracker) ClearRuntime(runtime string) int {
	if t == nil {
		return 0
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	if target == "" {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.generations == nil {
		t.generations = make(map[string]uint64)
	}
	t.generations[target]++
	delete(t.observedIdentities, target)
	return t.clearRuntimeEntriesLocked(target)
}

func (t *QuotaCooldownTracker) clearRuntimeEntriesLocked(target string) int {
	prefix := target + ":"
	removed := 0
	for key, entry := range t.entries {
		if entry.runtime == target || key == target || strings.HasPrefix(key, prefix) {
			delete(t.entries, key)
			removed++
		}
	}
	return removed
}

func (t *QuotaCooldownTracker) setObservedIdentityLocked(
	target, baseScope, executablePath, supersededDiscoveryHash, accountKeyHash, accountEmail string,
	accountIdentityKnown bool,
	adoptedFromGen, adoptedToGen uint64,
) {
	if t.observedIdentities == nil {
		t.observedIdentities = make(map[string]observedAccountIdentity)
	}
	scope := strings.TrimSpace(baseScope)
	execPath := strings.TrimSpace(executablePath)
	superseded := strings.TrimSpace(supersededDiscoveryHash)
	if prev, ok := t.observedIdentities[target]; ok && prev.confirmed &&
		prev.baseScope == scope &&
		(prev.executablePath == "" || execPath == "" || prev.executablePath == execPath) &&
		prev.accountKeyHash != "" &&
		superseded == prev.supersededDiscoveryHash {
		superseded = prev.accountKeyHash
	}
	email := SanitizePublicAccountEmail(accountEmail)
	t.observedIdentities[target] = observedAccountIdentity{
		baseScope:               scope,
		executablePath:          execPath,
		accountKeyHash:          strings.TrimSpace(accountKeyHash),
		accountEmail:            email,
		accountIdentityKnown:    accountIdentityKnown || email != "",
		supersededDiscoveryHash: superseded,
		confirmed:               false,
		hasAdoptionLineage:      true,
		adoptedFromGen:          adoptedFromGen,
		adoptedToGen:            adoptedToGen,
	}
}

func (t *QuotaCooldownTracker) matchesAdoptionLineageKeyLocked(target, scopeKey string, expectedGeneration uint64) bool {
	obs, ok := t.observedIdentities[target]
	if !ok || !obs.hasAdoptionLineage || obs.accountKeyHash == "" {
		return false
	}
	if t.generations[target] != obs.adoptedToGen || expectedGeneration != obs.adoptedFromGen {
		return false
	}
	prefix := quotaCooldownIdentityScopePrefix(obs.baseScope, obs.accountKeyHash)
	return prefix != "" && strings.HasPrefix(scopeKey, prefix) && len(scopeKey) > len(prefix)
}

func (t *QuotaCooldownTracker) matchesAdoptionLineageLocked(target, baseScope, accountKeyHash, scopeKey string, expectedGeneration uint64) bool {
	obs, ok := t.observedIdentities[target]
	if !ok || !obs.hasAdoptionLineage || obs.accountKeyHash == "" {
		return false
	}
	if t.generations[target] != obs.adoptedToGen || expectedGeneration != obs.adoptedFromGen {
		return false
	}
	if obs.baseScope != baseScope || obs.accountKeyHash != accountKeyHash {
		return false
	}
	prefix := quotaCooldownIdentityScopePrefix(obs.baseScope, obs.accountKeyHash)
	return prefix != "" && strings.HasPrefix(scopeKey, prefix) && len(scopeKey) > len(prefix)
}

func (t *QuotaCooldownTracker) resolveObservedIdentity(
	runtime, baseScope, discoveryAccountKeyHash string,
) (accountKeyHash, accountEmail string, accountIdentityKnown, adopted bool, generation uint64) {
	return t.resolveObservedIdentityForExecutable(runtime, baseScope, "", discoveryAccountKeyHash)
}

func (t *QuotaCooldownTracker) resolveObservedIdentityForExecutable(
	runtime, baseScope, executablePath, discoveryAccountKeyHash string,
) (accountKeyHash, accountEmail string, accountIdentityKnown, adopted bool, generation uint64) {
	discHash := strings.TrimSpace(discoveryAccountKeyHash)
	if t == nil {
		return discHash, "", false, false, 0
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	if target == "" {
		return discHash, "", false, false, 0
	}
	scope := strings.TrimSpace(baseScope)
	execPath := strings.TrimSpace(executablePath)
	t.mu.Lock()
	defer t.mu.Unlock()
	gen := t.generations[target]
	if obs, ok := t.observedIdentities[target]; ok && obs.accountKeyHash != "" && obs.baseScope == scope {
		sameExecutable := obs.executablePath == "" || execPath == "" || obs.executablePath == execPath
		if sameExecutable && (!obs.hasAdoptionLineage || gen == obs.adoptedToGen) {
			if discHash == obs.supersededDiscoveryHash || discHash == obs.accountKeyHash {
				return obs.accountKeyHash, obs.accountEmail, obs.accountIdentityKnown, true, gen
			}
		}
	}
	return discHash, "", false, false, gen
}

func (t *QuotaCooldownTracker) adoptObservedIdentityForExecutableIfGeneration(
	runtime, baseScope, executablePath, supersededDiscoveryHash, accountKeyHash, accountEmail string,
	accountIdentityKnown bool,
	expectedGeneration uint64,
) bool {
	if t == nil {
		return false
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	acctHash := strings.TrimSpace(accountKeyHash)
	if target == "" || acctHash == "" {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.generations[target] != expectedGeneration {
		return false
	}
	if t.generations == nil {
		t.generations = make(map[string]uint64)
	}
	nextGen := expectedGeneration + 1
	t.generations[target] = nextGen
	t.clearRuntimeEntriesLocked(target)
	t.setObservedIdentityLocked(target, baseScope, executablePath, supersededDiscoveryHash, acctHash, accountEmail, accountIdentityKnown, expectedGeneration, nextGen)
	return true
}

func (t *QuotaCooldownTracker) adoptObservedAndRecordIfGeneration(
	runtime, baseScope, supersededDiscoveryHash, accountKeyHash, accountEmail string,
	accountIdentityKnown bool,
	scopeKey string,
	event QuotaLimitEvent,
	expectedGeneration uint64,
) (entered bool, active QuotaCooldown, applied bool) {
	return t.adoptObservedAndRecordForExecutableIfGeneration(
		runtime, baseScope, "", supersededDiscoveryHash, accountKeyHash, accountEmail, accountIdentityKnown, scopeKey, event, expectedGeneration,
	)
}

func (t *QuotaCooldownTracker) adoptObservedAndRecordForExecutableIfGeneration(
	runtime, baseScope, executablePath, supersededDiscoveryHash, accountKeyHash, accountEmail string,
	accountIdentityKnown bool,
	scopeKey string,
	event QuotaLimitEvent,
	expectedGeneration uint64,
) (entered bool, active QuotaCooldown, applied bool) {
	if t == nil {
		return false, QuotaCooldown{}, false
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	acctHash := strings.TrimSpace(accountKeyHash)
	key := strings.TrimSpace(scopeKey)
	scope := strings.TrimSpace(baseScope)
	execPath := strings.TrimSpace(executablePath)
	if target == "" || acctHash == "" || key == "" {
		return false, QuotaCooldown{}, false
	}
	now := t.currentTime()
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.generations[target] != expectedGeneration {
		if !t.matchesAdoptionLineageLocked(target, scope, acctHash, key, expectedGeneration) {
			return false, QuotaCooldown{}, false
		}
		entered, active = t.recordEntryLocked(key, event, now)
		return entered, active, true
	}
	if t.generations == nil {
		t.generations = make(map[string]uint64)
	}
	nextGen := expectedGeneration + 1
	t.generations[target] = nextGen
	t.clearRuntimeEntriesLocked(target)
	t.setObservedIdentityLocked(target, scope, execPath, supersededDiscoveryHash, acctHash, accountEmail, accountIdentityKnown, expectedGeneration, nextGen)
	entered, active = t.recordEntryLocked(key, event, now)
	return entered, active, true
}

// MatchesObservedAccount reports whether `discoveredAccountKeyHash` confirms an
// effective account identity already observed and adopted by a live execution
// for `runtime`.
func (t *QuotaCooldownTracker) MatchesObservedAccount(runtime, discoveredAccountKeyHash string) bool {
	if t == nil {
		return false
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	discHash := strings.TrimSpace(discoveredAccountKeyHash)
	if target == "" || discHash == "" {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	obs, ok := t.observedIdentities[target]
	return ok && obs.accountKeyHash != "" && obs.accountKeyHash == discHash
}

// HasConflictingObservedAccount reports whether the tracker holds an active
// observed effective account identity (unconfirmed or confirmed) for `runtime`
// that differs from the nonempty `discoveredAccountKeyHash` reported by a later
// fresh discovery refresh.
func (t *QuotaCooldownTracker) HasConflictingObservedAccount(runtime, discoveredAccountKeyHash string) bool {
	if t == nil {
		return false
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	discHash := strings.TrimSpace(discoveredAccountKeyHash)
	if target == "" || discHash == "" {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	obs, ok := t.observedIdentities[target]
	return ok && obs.accountKeyHash != "" && obs.accountKeyHash != discHash
}

// ConfirmObservedAccount marks a matching pre-refresh observed identity for
// `runtime` as confirmed once discovery and the provider catalog have caught up
// to `discoveredAccountKeyHash`, preserving active cooldown entries, generation
// counter, pre-adoption merge lineage, and the superseded-hash lookup alias
// until ClearRuntime or a subsequent account adoption replaces it.
func (t *QuotaCooldownTracker) ConfirmObservedAccount(runtime, discoveredAccountKeyHash string) bool {
	if t == nil {
		return false
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	discHash := strings.TrimSpace(discoveredAccountKeyHash)
	if target == "" || discHash == "" {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	obs, ok := t.observedIdentities[target]
	if !ok || obs.accountKeyHash == "" || obs.accountKeyHash != discHash {
		return false
	}
	obs.confirmed = true
	t.observedIdentities[target] = obs
	return true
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
	credFingerprint := ""
	if strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") {
		if antigravityCredFingerprint == nil {
			antigravityCredFingerprint = localworkspace.AntigravityAccountIdentityFingerprint
		}
		credFingerprint = strings.TrimSpace(antigravityCredFingerprint(spec.Environment))
	}
	return quotaCooldownScopeKeyWithFingerprint(spec, credFingerprint, bucket)
}

func quotaCooldownScopeKeyWithFingerprint(
	spec OperationSpec,
	credFingerprint string,
	bucket string,
) string {
	return quotaCooldownScopeKeyWithIdentity(spec, credFingerprint, spec.AccountKeyHash, bucket)
}

func quotaCooldownBaseScopeKey(spec OperationSpec, credFingerprint string) string {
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
	if credRev := strings.TrimSpace(credFingerprint); credRev != "" {
		sum := sha256.Sum256([]byte(credRev))
		base += ":auth:" + hex.EncodeToString(sum[:6])
	}
	return base
}

func quotaCooldownIdentityScopePrefix(baseScope, accountKeyHash string) string {
	base := strings.TrimSpace(baseScope)
	acctHash := strings.TrimSpace(accountKeyHash)
	if base == "" || acctHash == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(acctHash))
	return base + ":acct:" + hex.EncodeToString(sum[:6]) + ":bucket:"
}

func quotaCooldownScopeKeyWithIdentity(
	spec OperationSpec,
	credFingerprint string,
	accountKeyHash string,
	bucket string,
) string {
	runtime := strings.ToLower(strings.TrimSpace(spec.Provider))
	if runtime == "" {
		return ""
	}
	base := quotaCooldownBaseScopeKey(spec, credFingerprint)
	if runtime != "antigravity" {
		return base
	}
	normBucket := normalizeQuotaBucket(runtime, bucket)
	if acctHash := strings.TrimSpace(accountKeyHash); acctHash != "" {
		return quotaCooldownIdentityScopePrefix(base, acctHash) + normBucket
	}
	return base + ":bucket:" + normBucket
}

func activeQuotaCooldownForSpecWithIdentity(
	tracker *QuotaCooldownTracker,
	spec OperationSpec,
	credFingerprint string,
	accountKeyHash string,
) (scopeKey string, active QuotaCooldown, cooling bool) {
	if tracker == nil {
		return "", QuotaCooldown{}, false
	}
	bucket := quotaCooldownBucketForSpec(spec)
	primaryKey := quotaCooldownScopeKeyWithIdentity(spec, credFingerprint, accountKeyHash, bucket)
	if cd, ok := tracker.Active(primaryKey); ok {
		return primaryKey, cd, true
	}
	if strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") && bucket != AntigravityQuotaBucketAll {
		allKey := quotaCooldownScopeKeyWithIdentity(spec, credFingerprint, accountKeyHash, AntigravityQuotaBucketAll)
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
