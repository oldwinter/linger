package provider

import (
	"context"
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

// Limits on identified logins are independent of the current OAuth revision.
// A catalog refresh retires observations, not the login's outstanding 429.
const antigravityLoginScope = "antigravity:login"

func antigravityLoginQuota(key string) bool {
	return strings.HasPrefix(key, antigravityLoginScope+":")
}

// A late 429 can extend its own login's deadline without restoring the old
// observation. A late success cannot revoke a newer limit.
func (t *QuotaCooldownTracker) acceptsLoginLimitLocked(target, key string, generation uint64) bool {
	return target == "antigravity" && antigravityLoginQuota(key) && generation >= t.lastAntigravityClear
}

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
	wrapper                 bool
	hasAdoptionLineage      bool
	adoptedFromGen          uint64
	adoptedToGen            uint64
}

type credentialSwitchLineage struct {
	fromGen uint64
	toGen   uint64
	authTag string
	acctTag string
}

type quotaCooldownEntry struct {
	version              uint64
	limitedAt            time.Time
	antigravitySubject   string
	verifiedAt           time.Time
	probeDone            chan struct{}
	probeAfter           time.Time
	probeBackoff         time.Duration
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
// run.start operations sharing the same credential scope stop before sending
// a prompt until expiry, explicit clearing or verified quota recovery. A fallback credential
// can require an ACP handshake to identify the scope.
type QuotaCooldownTracker struct {
	mu                   sync.Mutex
	now                  func() time.Time
	entries              map[string]*quotaCooldownEntry
	generations          map[string]uint64
	observedIdentities   map[string]observedAccountIdentity
	switchLineages       map[string]credentialSwitchLineage
	lastAntigravityClear uint64
	closed               bool
	nextProbeID          uint64
	activeProbes         map[uint64]context.CancelFunc
	probeWG              sync.WaitGroup
}

// Close cancels any in-flight detached quota refresh probes and waits for
// their goroutines to exit so daemon shutdown never leaks subprocesses.
func (t *QuotaCooldownTracker) Close() {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.closed = true
	cancels := make([]context.CancelFunc, 0, len(t.activeProbes))
	for _, cancel := range t.activeProbes {
		cancels = append(cancels, cancel)
	}
	t.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
	t.probeWG.Wait()
}

// NewQuotaCooldownTracker creates an empty tracker using optional clock `now`.
func NewQuotaCooldownTracker(now func() time.Time) *QuotaCooldownTracker {
	return &QuotaCooldownTracker{
		now:                now,
		entries:            make(map[string]*quotaCooldownEntry),
		generations:        make(map[string]uint64),
		observedIdentities: make(map[string]observedAccountIdentity),
		switchLineages:     make(map[string]credentialSwitchLineage),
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

// RecordIfGeneration accepts a matching generation or a login that survived
// the intervening credential changes. Explicit runtime clears fence both.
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
		if !t.acceptsLoginLimitLocked(expectedTarget, key, expectedGeneration) &&
			!t.matchesAdoptionLineageKeyLocked(expectedTarget, key, expectedGeneration) &&
			!t.matchesSwitchLineageKeyLocked(expectedTarget, key, expectedGeneration) {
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
			version:              1,
			limitedAt:            now,
			antigravitySubject:   event.antigravitySubject,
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
	// Every accepted 429 fences pending reads and invalidates prior quota
	// verification, even if the deadline stays put.
	existing.version++
	existing.verifiedAt = time.Time{}
	if now.After(existing.limitedAt) {
		existing.limitedAt = now
	}
	if existing.antigravitySubject != event.antigravitySubject {
		// A shared scope also hit by a wrapper or uncertain login must expire normally.
		existing.antigravitySubject = ""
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
		if !t.matchesSwitchLineageKeyLocked(expectedTarget, key, expectedGeneration) {
			return false
		}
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
	return t.clearRuntime(runtime, false)
}

// InvalidateAntigravityOAuth retires login observations on an account refresh.
func (t *QuotaCooldownTracker) InvalidateAntigravityOAuth() {
	t.clearRuntime("antigravity", true)
}

func (t *QuotaCooldownTracker) clearRuntime(runtime string, preserveLogins bool) int {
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
	if !preserveLogins && target == "antigravity" {
		t.lastAntigravityClear = t.generations[target]
	}
	delete(t.observedIdentities, target)
	delete(t.switchLineages, target)
	return t.clearRuntimeEntriesLocked(target, preserveLogins)
}

func antigravityAuthTag(credFingerprint string) string {
	trimmed := strings.TrimSpace(credFingerprint)
	if trimmed == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(trimmed))
	return ":auth:" + hex.EncodeToString(sum[:6])
}

func antigravityAcctTag(accountKeyHash string) string {
	trimmed := strings.TrimSpace(accountKeyHash)
	if trimmed == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(trimmed))
	return ":acct:" + hex.EncodeToString(sum[:6])
}

func scopeKeyHasSegment(scopeKey, segment string) bool {
	if segment == "" || scopeKey == "" {
		return false
	}
	return strings.Contains(scopeKey, segment+":") || strings.HasSuffix(scopeKey, segment)
}

// ClearRuntimeForCredentialSwitch evicts active cooldown entries belonging to
// retired credentials while preserving cooldown entries and in-flight
// completions that already belong to currentCredFingerprint. This prevents a
// lagged host credential watcher from wiping Account B's cooldown or dropping
// an in-flight Account B 429 after an A -> B switch.
func (t *QuotaCooldownTracker) ClearRuntimeForCredentialSwitch(runtime, previousCredFingerprint, currentCredFingerprint string) int {
	if t == nil {
		return 0
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	if target == "" {
		return 0
	}
	prevTag, nextTag := antigravityAuthTag(previousCredFingerprint), antigravityAuthTag(currentCredFingerprint)
	if prevTag == "" || nextTag == "" || prevTag == nextTag {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.generations == nil {
		t.generations = make(map[string]uint64)
	}
	prevGen := t.generations[target]
	nextGen := prevGen + 1
	t.generations[target] = nextGen

	if obs, ok := t.observedIdentities[target]; ok {
		switch {
		case scopeKeyHasSegment(obs.baseScope, nextTag):
			obs.adoptedToGen = nextGen
			t.observedIdentities[target] = obs
		case !scopeKeyHasSegment(obs.baseScope, prevTag):
			// A later credential may already be active.
		case obs.wrapper && obs.executablePath != "":
			// Keep an explicit wrapper's adopted identity intact across host
			// credential rotations so isolated home protection still recognizes
			// wrapper B until discovery confirms a conflict or executable change.
		default:
			delete(t.observedIdentities, target)
		}
	}

	if t.switchLineages == nil {
		t.switchLineages = make(map[string]credentialSwitchLineage)
	}
	fromGen := prevGen
	if existing, ok := t.switchLineages[target]; ok && existing.toGen == prevGen && existing.authTag == nextTag {
		fromGen = existing.fromGen
	}
	t.switchLineages[target] = credentialSwitchLineage{
		fromGen: fromGen,
		toGen:   nextGen,
		authTag: nextTag,
	}

	prefix := target + ":"
	removed := 0
	for key, entry := range t.entries {
		if entry.runtime == target || key == target || strings.HasPrefix(key, prefix) {
			if !scopeKeyHasSegment(key, prevTag) {
				continue
			}
			delete(t.entries, key)
			removed++
		}
	}
	return removed
}

// ClearRuntimeExceptAccount retires legacy scopes for other accounts while
// preserving independent login limits and in-flight work for the new account.
func (t *QuotaCooldownTracker) ClearRuntimeExceptAccount(runtime, currentAccountKeyHash string) int {
	if t == nil {
		return 0
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	if target == "" {
		return 0
	}
	nextAcct := strings.TrimSpace(currentAccountKeyHash)
	nextAcctTag := antigravityAcctTag(nextAcct)
	if nextAcctTag == "" {
		return t.clearRuntime(runtime, true)
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.generations == nil {
		t.generations = make(map[string]uint64)
	}
	prevGen := t.generations[target]
	nextGen := prevGen + 1
	t.generations[target] = nextGen

	if obs, ok := t.observedIdentities[target]; ok {
		if obs.accountKeyHash == nextAcct {
			obs.adoptedToGen = nextGen
			t.observedIdentities[target] = obs
		} else {
			delete(t.observedIdentities, target)
		}
	}

	if t.switchLineages == nil {
		t.switchLineages = make(map[string]credentialSwitchLineage)
	}
	fromGen := prevGen
	if existing, ok := t.switchLineages[target]; ok && existing.toGen == prevGen && existing.acctTag == nextAcctTag {
		fromGen = existing.fromGen
	}
	t.switchLineages[target] = credentialSwitchLineage{
		fromGen: fromGen,
		toGen:   nextGen,
		acctTag: nextAcctTag,
	}

	prefix := target + ":"
	removed := 0
	for key, entry := range t.entries {
		if entry.runtime == target || key == target || strings.HasPrefix(key, prefix) {
			if scopeKeyHasSegment(key, nextAcctTag) || antigravityLoginQuota(key) {
				continue
			}
			delete(t.entries, key)
			removed++
		}
	}
	return removed
}

// A wrapper can start out on the discovered account. Record ownership without
// advancing the cooldown generation or losing an existing adoption lineage.
func (t *QuotaCooldownTracker) confirmWrapperIdentity(executable string, pinned pinnedOperationIdentity, hash, email string) {
	executable = strings.TrimSpace(executable)
	if executable == "" || hash == "" || hash != pinned.accountKeyHash {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	const runtime = "antigravity"
	if t.generations[runtime] != pinned.quotaGeneration {
		return
	}
	obs := t.observedIdentities[runtime]
	if obs.executablePath != executable || obs.accountKeyHash != hash {
		obs = observedAccountIdentity{executablePath: executable, accountKeyHash: hash, baseScope: pinned.baseScope, accountEmail: email, accountIdentityKnown: true}
	}
	obs.wrapper, obs.confirmed = true, true
	if t.observedIdentities == nil {
		t.observedIdentities = make(map[string]observedAccountIdentity)
	}
	t.observedIdentities[runtime] = obs
}

// AdoptedAccountKeyHashForExecutable returns the currently adopted observed
// account key hash bound to `executablePath` for `runtime`, or "" when none is
// adopted for that executable.
func (t *QuotaCooldownTracker) AdoptedAccountKeyHashForExecutable(runtime, executablePath string) string {
	if t == nil {
		return ""
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	execPath := strings.TrimSpace(executablePath)
	if target == "" || execPath == "" {
		return ""
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	obs, ok := t.observedIdentities[target]
	if !ok || obs.accountKeyHash == "" || obs.executablePath == "" || obs.executablePath != execPath {
		return ""
	}
	return obs.accountKeyHash
}

func (t *QuotaCooldownTracker) clearRuntimeEntriesLocked(target string, preserveLogins bool) int {
	prefix := target + ":"
	removed := 0
	for key, entry := range t.entries {
		if preserveLogins && antigravityLoginQuota(key) {
			continue
		}
		if entry.runtime == target || key == target || strings.HasPrefix(key, prefix) {
			delete(t.entries, key)
			removed++
		}
	}
	return removed
}

func (t *QuotaCooldownTracker) setObservedIdentityLocked(
	target, baseScope, executablePath, supersededDiscoveryHash, accountKeyHash, accountEmail string,
	accountIdentityKnown, wrapper bool,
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
		wrapper:                 wrapper,
		hasAdoptionLineage:      true,
		adoptedFromGen:          adoptedFromGen,
		adoptedToGen:            adoptedToGen,
	}
}

func (t *QuotaCooldownTracker) matchesSwitchLineageKeyLocked(target, scopeKey string, expectedGeneration uint64) bool {
	lin, ok := t.switchLineages[target]
	if !ok {
		return false
	}
	if t.generations[target] != lin.toGen || expectedGeneration < lin.fromGen || expectedGeneration >= lin.toGen {
		return false
	}
	if lin.authTag != "" {
		return scopeKeyHasSegment(scopeKey, lin.authTag)
	}
	if lin.acctTag != "" {
		return scopeKeyHasSegment(scopeKey, lin.acctTag)
	}
	return false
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
	obs, adopted, generation := t.resolveObservedIdentityForExecutable(runtime, baseScope, "", discoveryAccountKeyHash, false)
	return obs.accountKeyHash, obs.accountEmail, obs.accountIdentityKnown, adopted, generation
}

func (t *QuotaCooldownTracker) resolveObservedIdentityForExecutable(
	runtime, baseScope, executablePath, discoveryAccountKeyHash string, fileWrapper bool,
) (observedAccountIdentity, bool, uint64) {
	discHash := strings.TrimSpace(discoveryAccountKeyHash)
	discovered := observedAccountIdentity{accountKeyHash: discHash}
	target := strings.ToLower(strings.TrimSpace(runtime))
	if t == nil || target == "" {
		return discovered, false, 0
	}
	scope := strings.TrimSpace(baseScope)
	execPath := strings.TrimSpace(executablePath)
	t.mu.Lock()
	defer t.mu.Unlock()
	gen := t.generations[target]
	if obs, ok := t.observedIdentities[target]; ok && obs.accountKeyHash != "" {
		// A credential switch retains independent wrapper evidence, not the
		// previous generation's authority to write. Require the same executable,
		// home and matching discovery lineage even in a newly created Context.
		oldHome, _, _ := strings.Cut(obs.baseScope, ":auth:")
		home, _, _ := strings.Cut(scope, ":auth:")
		independent := fileWrapper && obs.wrapper && obs.hasAdoptionLineage && execPath != "" && obs.executablePath == execPath && home == oldHome
		sameExecutable := obs.executablePath == "" || execPath == "" || obs.executablePath == execPath
		if independent || obs.baseScope == scope && sameExecutable && (!obs.hasAdoptionLineage || gen == obs.adoptedToGen) {
			if discHash == obs.supersededDiscoveryHash || discHash == obs.accountKeyHash {
				return obs, true, gen
			}
		}
	}
	return discovered, false, gen
}

func (t *QuotaCooldownTracker) adoptObservedIdentityForExecutableWithWrapperIfGeneration(
	runtime, baseScope, executablePath, supersededDiscoveryHash, accountKeyHash, accountEmail string,
	accountIdentityKnown, wrapper bool,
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
	currGen := t.generations[target]
	if currGen != expectedGeneration {
		probeKey := quotaCooldownIdentityScopePrefix(baseScope, acctHash) + "all"
		if !t.matchesSwitchLineageKeyLocked(target, probeKey, expectedGeneration) {
			return false
		}
	}
	if t.generations == nil {
		t.generations = make(map[string]uint64)
	}
	nextGen := currGen + 1
	t.generations[target] = nextGen
	t.clearRuntimeEntriesLocked(target, true)
	t.setObservedIdentityLocked(target, baseScope, executablePath, supersededDiscoveryHash, acctHash, accountEmail, accountIdentityKnown, wrapper, expectedGeneration, nextGen)
	return true
}

func (t *QuotaCooldownTracker) adoptObservedAndRecordIfGeneration(
	runtime, baseScope, supersededDiscoveryHash, accountKeyHash, accountEmail string,
	accountIdentityKnown bool,
	scopeKey string,
	event QuotaLimitEvent,
	expectedGeneration uint64,
) (entered bool, active QuotaCooldown, applied bool) {
	return t.adoptObservedAndRecordForExecutableWithWrapperIfGeneration(
		runtime, baseScope, "", supersededDiscoveryHash, accountKeyHash, accountEmail, accountIdentityKnown, false, scopeKey, event, expectedGeneration,
	)
}

func (t *QuotaCooldownTracker) adoptObservedAndRecordForExecutableWithWrapperIfGeneration(
	runtime, baseScope, executablePath, supersededDiscoveryHash, accountKeyHash, accountEmail string,
	accountIdentityKnown, wrapper bool,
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
	currGen := t.generations[target]
	if currGen != expectedGeneration {
		if t.acceptsLoginLimitLocked(target, key, expectedGeneration) ||
			t.matchesAdoptionLineageLocked(target, scope, acctHash, key, expectedGeneration) {
			entered, active = t.recordEntryLocked(key, event, now)
			return entered, active, true
		}
		if !t.matchesSwitchLineageKeyLocked(target, key, expectedGeneration) {
			return false, QuotaCooldown{}, false
		}
	}
	if t.generations == nil {
		t.generations = make(map[string]uint64)
	}
	nextGen := currGen + 1
	t.generations[target] = nextGen
	t.clearRuntimeEntriesLocked(target, true)
	t.setObservedIdentityLocked(target, scope, execPath, supersededDiscoveryHash, acctHash, accountEmail, accountIdentityKnown, wrapper, expectedGeneration, nextGen)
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
	case "dsh":
		homeOverride = localworkspace.EnvLookup(spec.Environment, "DSH_HOME")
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
	if runtime == "antigravity" && spec.AntigravityLoginSource == localworkspace.AntigravityStorageAPIKey {
		return antigravityLoginScope + ":api-key:" + native.AntigravityAPIKeyScope(spec.Environment) + ":bucket:" + normalizeQuotaBucket(runtime, bucket)
	}
	base := quotaCooldownBaseScopeKey(spec, credFingerprint)
	if runtime != "antigravity" {
		return base
	}
	normBucket := normalizeQuotaBucket(runtime, bucket)
	if acctHash := strings.TrimSpace(accountKeyHash); acctHash != "" {
		if spec.AntigravityLoginSource != "" {
			base = antigravityLoginScope
		}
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
	primary, secondary, diagnostics := strings.TrimSpace(result.Error), strings.TrimSpace(result.PublicDetail), effectiveQuotaDiagnostics(result)
	if primary != "" {
		if event, ok := ClassifyQuotaLimit(runtime, profileID, primary, diagnostics, now); ok {
			return event, true
		}
	}
	if secondary != "" && secondary != primary {
		if event, ok := ClassifyQuotaLimit(runtime, profileID, secondary, diagnostics, now); ok {
			return event, true
		}
	}
	if primary == "" && secondary == "" {
		return ClassifyQuotaLimit(runtime, profileID, "", diagnostics, now)
	}
	return QuotaLimitEvent{}, false
}
