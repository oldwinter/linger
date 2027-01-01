//go:build formal_trace

package provider

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	formalTraceEnvVar = "ACCOUNT_CACHE_ISOLATION_FORMAL_TRACE_DIR"

	formalCredC1     = "cred-rev-c1"
	formalCredC2     = "cred-rev-c2"
	formalAcctHashA1 = "acct-hash-a1"
	formalAcctHashA2 = "acct-hash-a2"
	formalAcctHashA3 = "acct-hash-a3"
	formalEmailA1    = "alpha@example.com"
	formalEmailA2    = "beta@example.com"
	formalSubjectA1  = "subj-a1"
	formalSubjectA2  = "subj-a2"
	formalLKGVersion = "1.6.4"
)

type formalTraceStep map[string]any

// formalInFlightOp holds the real production OperationSpec and
// pinnedOperationIdentity captured at operation start (no shadow fields).
type formalInFlightOp struct {
	modelKey string
	spec     OperationSpec
	pinned   pinnedOperationIdentity
}

// formalPendingRefresh holds the real BeginAntigravityQuotaRefresh closure (or
// single-entry quotaReadLocked handle for live CLI usage refresh) plus the
// captured antigravityQuotaRead snapshots used strictly to observe real pointer
// and entry.version identity under tracker.mu.
type formalPendingRefresh struct {
	mode    string // "quota" or "live"
	reads   map[string]antigravityQuotaRead
	closure func(AntigravityStatusSnapshot)
}

type formalPendingLkgResult struct {
	fb   RuntimeDiagnostic
	used bool
}

type formalPendingLkgHookSnap struct {
	builtFallback RuntimeDiagnostic
	lookupEntry   RuntimeCatalogLKGEntry
	liveMemEntry  RuntimeCatalogLKGEntry
}

// formalPendingLkgLookup holds a live AntigravityLKGCache.ApplyFallback call
// paused inside testAfterLookupLockedHook while c.mu is still held right after
// buildAntigravityLKGFallbackDiagnostic has constructed the fallback diagnostic
// and before c.mu.Unlock(). builtFallback is the constructed diagnostic about
// to be returned; lookupEntry is the copy returned by lookupLocked; liveMemEntry
// is an independent clone read directly from c.entries under c.mu.
type formalPendingLkgLookup struct {
	builtFallback RuntimeDiagnostic
	lookupEntry   RuntimeCatalogLKGEntry
	liveMemEntry  RuntimeCatalogLKGEntry
	releaseCh     chan struct{}
	doneCh        <-chan formalPendingLkgResult
}

// trackerEntrySnap is a point-in-time read of one live quotaCooldownEntry under
// tracker.mu, used to prove exact entry additions, deletions, pointer swaps,
// and version bumps across each production call.
type trackerEntrySnap struct {
	ptr        *quotaCooldownEntry
	version    uint64
	email      string
	subject    string
	resetsAt   time.Time
	limitedAt  time.Time
	verifiedAt time.Time
	live       bool
}

// trackerLiveSnap captures live QuotaCooldownTracker internal state under mu.
type trackerLiveSnap struct {
	gen          uint64
	lastClearGen uint64
	entries      map[string]trackerEntrySnap
	obs          observedAccountIdentity
	hasObs       bool
	lin          credentialSwitchLineage
	hasLin       bool
}

// lkgLiveSnap captures live AntigravityLKGCache memory Snapshot plus the real
// on-disk runtime-catalog-lkg.json file contents.
type lkgLiveSnap struct {
	mem         RuntimeCatalogLKGEntry
	hasMem      bool
	memExpired  bool
	disk        RuntimeCatalogLKGEntry
	hasDisk     bool
	diskExpired bool
}

type accountCacheTraceHarness struct {
	t        *testing.T
	clock    *formalClock
	stateDir string
	homeH2   string
	homeH2ID string
	execE1   string
	execE2   string
	tracker  *QuotaCooldownTracker
	lkg      *AntigravityLKGCache

	keyToScope map[string]string
	scopeToKey map[string]string

	inFlight       *formalInFlightOp
	pendingRefresh *formalPendingRefresh
	pendingLkg     *formalPendingLkgLookup
	steps          []formalTraceStep
}

func newAccountCacheTraceHarness(t *testing.T) *accountCacheTraceHarness {
	t.Helper()
	clock := newFormalClock()
	stateDir := t.TempDir()
	homeH2 := filepath.Clean(filepath.Join(stateDir, "home-h2"))
	h2Sum := sha256.Sum256([]byte(homeH2))
	execE1 := filepath.Clean(filepath.Join(stateDir, "bin-e1", "agy"))
	execE2 := filepath.Clean(filepath.Join(stateDir, "bin-e2", "agy"))

	tracker := NewQuotaCooldownTracker(clock.Now)
	lkg := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, clock.Now)

	h := &accountCacheTraceHarness{
		t:          t,
		clock:      clock,
		stateDir:   stateDir,
		homeH2:     homeH2,
		homeH2ID:   ":home:" + hex.EncodeToString(h2Sum[:6]),
		execE1:     execE1,
		execE2:     execE2,
		tracker:    tracker,
		lkg:        lkg,
		keyToScope: make(map[string]string, 5),
		scopeToKey: make(map[string]string, 5),
	}
	t.Cleanup(func() {
		if h.pendingLkg != nil {
			close(h.pendingLkg.releaseCh)
			<-h.pendingLkg.doneCh
			h.pendingLkg = nil
		}
		h.lkg.setTestAfterLookupLockedHook(nil)
		tracker.Close()
	})

	legacySpec := OperationSpec{Provider: "antigravity", Model: "gemini-3-pro"}
	loginSpec := OperationSpec{
		Provider:               "antigravity",
		Model:                  "gemini-3-pro",
		AntigravityLoginSource: localworkspace.AntigravityStorageKeychain,
	}
	pairs := [][2]string{
		{"leg_c1_a1", quotaCooldownScopeKeyWithIdentity(legacySpec, formalCredC1, formalAcctHashA1, AntigravityQuotaBucketGemini)},
		{"leg_c1_a2", quotaCooldownScopeKeyWithIdentity(legacySpec, formalCredC1, formalAcctHashA2, AntigravityQuotaBucketGemini)},
		{"leg_c2_a2", quotaCooldownScopeKeyWithIdentity(legacySpec, formalCredC2, formalAcctHashA2, AntigravityQuotaBucketGemini)},
		{"login_a1", quotaCooldownScopeKeyWithIdentity(loginSpec, "", formalAcctHashA1, AntigravityQuotaBucketGemini)},
		{"login_a2", quotaCooldownScopeKeyWithIdentity(loginSpec, "", formalAcctHashA2, AntigravityQuotaBucketGemini)},
	}
	for _, pair := range pairs {
		h.keyToScope[pair[0]] = pair[1]
		h.scopeToKey[pair[1]] = pair[0]
	}
	return h
}

var (
	formalCredValues = map[string]string{"c1": formalCredC1, "c2": formalCredC2}
	formalAcctHashes = map[string]string{"a1": formalAcctHashA1, "a2": formalAcctHashA2, "a3": formalAcctHashA3}
	formalAcctEmails = map[string]string{"a1": formalEmailA1, "a2": formalEmailA2}
	formalLoginKeys  = []string{"login_a1", "login_a2"}
)

func formalCredValue(c string) string { return formalCredValues[c] }
func formalAcctHash(a string) string  { return formalAcctHashes[a] }
func formalAcctEmail(a string) string { return formalAcctEmails[a] }
func formalIsLoginKey(k string) bool  { return k == "login_a1" || k == "login_a2" }

// adoptObservedCall captures the exact production parameters passed to
// adoptObservedIdentityForExecutableWithWrapperIfGeneration or
// adoptObservedAndRecordForExecutableWithWrapperIfGeneration so live trace
// verification inspects the exact same inputs passed into production.
type adoptObservedCall struct {
	runtime                 string
	baseScope               string
	executablePath          string
	supersededDiscoveryHash string
	accountKeyHash          string
	accountEmail            string
	accountIdentityKnown    bool
	wrapper                 bool
	scopeKey                string
	expectedGen             uint64
}

func (h *accountCacheTraceHarness) mustScopeForKey(key string) string {
	h.t.Helper()
	scope, ok := h.keyToScope[key]
	if !ok || strings.TrimSpace(scope) == "" {
		h.t.Fatalf("unknown formal cooldown key %q", key)
	}
	return scope
}

func (h *accountCacheTraceHarness) identityFromScope(scope string) (acctHash, acctEmail, subject string) {
	h.t.Helper()
	switch {
	case scopeKeyHasSegment(scope, antigravityAcctTag(formalAcctHashA1)):
		return formalAcctHashA1, formalEmailA1, formalSubjectA1
	case scopeKeyHasSegment(scope, antigravityAcctTag(formalAcctHashA2)):
		return formalAcctHashA2, formalEmailA2, formalSubjectA2
	default:
		h.t.Fatalf("scope %q does not contain a known provider account tag", scope)
		return "", "", ""
	}
}

func (h *accountCacheTraceHarness) credFromScope(scope string) string {
	h.t.Helper()
	switch {
	case scopeKeyHasSegment(scope, antigravityAuthTag(formalCredC1)):
		return formalCredC1
	case scopeKeyHasSegment(scope, antigravityAuthTag(formalCredC2)):
		return formalCredC2
	case antigravityLoginQuota(scope):
		return ""
	default:
		h.t.Fatalf("legacy scope %q does not contain a known provider auth tag", scope)
		return ""
	}
}

func (h *accountCacheTraceHarness) baseScopeForCred(credFingerprint, home string) string {
	spec := OperationSpec{Provider: "antigravity"}
	if home == "h2" {
		spec.Environment = map[string]string{"ANTIGRAVITY_HOME": h.homeH2}
	}
	return quotaCooldownBaseScopeKey(spec, credFingerprint)
}

func (h *accountCacheTraceHarness) execPath(e string) string {
	if e == "e1" {
		return h.execE1
	}
	if e == "e2" {
		return h.execE2
	}
	return ""
}

func (h *accountCacheTraceHarness) decodeExec(path string) string {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return "none"
	}
	switch filepath.Clean(trimmed) {
	case h.execE1:
		return "e1"
	case h.execE2:
		return "e2"
	default:
		h.t.Fatalf("unexpected live executable path %q", path)
		return "none"
	}
}

func (h *accountCacheTraceHarness) decodeEmail(email string) string {
	switch strings.TrimSpace(email) {
	case formalEmailA1:
		return "a1"
	case formalEmailA2:
		return "a2"
	case "":
		return "none"
	default:
		h.t.Fatalf("unexpected live account email %q", email)
		return "none"
	}
}

func (h *accountCacheTraceHarness) decodeScopeAcct(scope string) string {
	if scopeKeyHasSegment(scope, antigravityAcctTag(formalAcctHashA1)) {
		return "a1"
	}
	if scopeKeyHasSegment(scope, antigravityAcctTag(formalAcctHashA2)) {
		return "a2"
	}
	h.t.Fatalf("scope %q does not encode a known account tag", scope)
	return "none"
}

func (h *accountCacheTraceHarness) decodeAcctTag(tag string) string {
	switch tag {
	case antigravityAcctTag(formalAcctHashA1):
		return "a1"
	case antigravityAcctTag(formalAcctHashA2):
		return "a2"
	default:
		h.t.Fatalf("unexpected live lineage account tag %q", tag)
		return "none"
	}
}

func (h *accountCacheTraceHarness) mustKeyForScope(scope string) string {
	key, ok := h.scopeToKey[scope]
	if !ok {
		h.t.Fatalf("observed live mutation on unmapped cooldown scope %q", scope)
	}
	return key
}

func decodeFormalDiscHash(hash string) string {
	switch strings.TrimSpace(hash) {
	case formalAcctHashA1:
		return "a1"
	case formalAcctHashA2:
		return "a2"
	case formalAcctHashA3:
		return "a3"
	default:
		return "none"
	}
}

func decodeFormalCredFromScope(baseScope string) string {
	if scopeKeyHasSegment(baseScope, antigravityAuthTag(formalCredC1)) {
		return "c1"
	}
	if scopeKeyHasSegment(baseScope, antigravityAuthTag(formalCredC2)) {
		return "c2"
	}
	return "none"
}

func (h *accountCacheTraceHarness) decodeHomeFromScope(baseScope string) string {
	if strings.TrimSpace(baseScope) == "" {
		return "none"
	}
	if strings.Contains(baseScope, h.homeH2ID) {
		return "h2"
	}
	return "h1"
}

func (h *accountCacheTraceHarness) baseScope(cred, home string) string {
	spec := OperationSpec{Provider: "antigravity"}
	if home == "h2" {
		spec.Environment = map[string]string{"ANTIGRAVITY_HOME": h.homeH2}
	}
	return quotaCooldownBaseScopeKey(spec, formalCredValue(cred))
}

// buildSpecAndPinned constructs the genuine production OperationSpec and
// pinnedOperationIdentity directly from the real production cooldown scope key
// (verifying round-trip scope equality and deriving antigravitySubject strictly
// via real pinned.quotaSubject(spec)).
func (h *accountCacheTraceHarness) buildSpecAndPinned(key string, gen uint64) (OperationSpec, pinnedOperationIdentity) {
	h.t.Helper()
	scope := h.mustScopeForKey(key)
	isLogin := antigravityLoginQuota(scope)
	acctHash, acctEmail, subject := h.identityFromScope(scope)
	credFingerprint := h.credFromScope(scope)

	spec := OperationSpec{
		Provider:             "antigravity",
		Model:                "gemini-3-pro",
		AccountKeyHash:       acctHash,
		AccountEmail:         acctEmail,
		AccountIdentityKnown: true,
	}
	pinned := pinnedOperationIdentity{
		credFingerprint:         credFingerprint,
		discoveryAccountKeyHash: acctHash,
		accountKeyHash:          acctHash,
		quotaGeneration:         gen,
	}
	if isLogin {
		spec.AntigravityLoginSource = localworkspace.AntigravityStorageKeychain
		pinned.hasHostActiveIdentity = true
		pinned.hostKeychainActive = true
		pinned.hostActiveIdentity = localworkspace.AntigravityPublicIdentity{
			AccountKeyHash: acctHash,
			Email:          acctEmail,
			Subject:        subject,
		}
		pinned.baseScope = h.baseScopeForCred(formalCredC1, "h1")
	} else {
		pinned.baseScope = h.baseScopeForCred(credFingerprint, "h1")
	}
	rebuilt := quotaCooldownScopeKeyWithIdentity(spec, pinned.credFingerprint, pinned.accountKeyHash, AntigravityQuotaBucketGemini)
	if rebuilt != scope {
		h.t.Fatalf("buildSpecAndPinned(%s) rebuilt scope %q != mapped scope %q", key, rebuilt, scope)
	}
	return spec, pinned
}

// make429Event mirrors antigravity_identity.go:658-660: event.antigravitySubject
// comes strictly from real pinned.quotaSubject(spec) when !shouldAdoptObserved
// and !isWrapperObserved; legacy, wrapper, and adopted events ALWAYS get "".
func (h *accountCacheTraceHarness) make429Event(
	spec OperationSpec,
	pinned pinnedOperationIdentity,
	shouldAdoptObserved bool,
	isWrapperObserved bool,
	ttl time.Duration,
) QuotaLimitEvent {
	h.t.Helper()
	subject := ""
	if !isWrapperObserved && !shouldAdoptObserved {
		subject = pinned.quotaSubject(spec)
	}
	if spec.AntigravityLoginSource == "" && subject != "" {
		h.t.Fatalf("legacy spec must never receive non-empty quotaSubject, got %q", subject)
	}
	if (shouldAdoptObserved || isWrapperObserved) && subject != "" {
		h.t.Fatalf("adopted/wrapper event must never receive non-empty quotaSubject, got %q", subject)
	}
	if spec.AccountEmail == "" || h.decodeEmail(spec.AccountEmail) != decodeFormalDiscHash(pinned.accountKeyHash) {
		h.t.Fatalf("spec.AccountEmail=%q disagrees with pinned.accountKeyHash=%q", spec.AccountEmail, pinned.accountKeyHash)
	}
	return QuotaLimitEvent{
		Runtime:              "antigravity",
		ModelBucket:          AntigravityQuotaBucketGemini,
		AccountEmail:         spec.AccountEmail,
		AccountIdentityKnown: true,
		ResetsAt:             h.clock.Now().Add(ttl),
		ParsedResetTime:      true,
		antigravitySubject:   subject,
	}
}

func (h *accountCacheTraceHarness) captureTrackerSnap() trackerLiveSnap {
	h.t.Helper()
	now := h.clock.Now().UTC()
	h.tracker.mu.Lock()
	defer h.tracker.mu.Unlock()

	snap := trackerLiveSnap{
		gen:          h.tracker.generations["antigravity"],
		lastClearGen: h.tracker.lastAntigravityClear,
		entries:      make(map[string]trackerEntrySnap, len(h.tracker.entries)),
	}
	for scope, e := range h.tracker.entries {
		if e == nil {
			continue
		}
		snap.entries[scope] = trackerEntrySnap{
			ptr:        e,
			version:    e.version,
			email:      e.accountEmail,
			subject:    e.antigravitySubject,
			resetsAt:   e.resetsAt,
			limitedAt:  e.limitedAt,
			verifiedAt: e.verifiedAt,
			live:       e.resetsAt.After(now),
		}
	}
	if obs, ok := h.tracker.observedIdentities["antigravity"]; ok && obs.accountKeyHash != "" {
		snap.obs = obs
		snap.hasObs = true
	}
	if lin, ok := h.tracker.switchLineages["antigravity"]; ok && (lin.authTag != "" || lin.acctTag != "") {
		snap.lin = lin
		snap.hasLin = true
	}
	return snap
}

func formalLkgModelID(acct, exec string) string {
	return fmt.Sprintf("gemini-3-pro-%s-%s", acct, exec)
}

func (h *accountCacheTraceHarness) captureLKGSnap() lkgLiveSnap {
	h.t.Helper()
	now := h.clock.Now().UTC()
	var snap lkgLiveSnap
	if h.pendingLkg != nil {
		// ApplyFallback currently holds h.lkg.mu; liveMemEntry was cloned
		// directly from c.entries under c.mu independently of lookupLocked's
		// returned copy so paused-memory cross-checks are non-circular.
		snap.mem = cloneRuntimeCatalogLKGEntry(h.pendingLkg.liveMemEntry)
		snap.hasMem = len(snap.mem.Models) > 0
		snap.memExpired = snap.hasMem && !snap.mem.ExpiresAt.IsZero() && now.After(snap.mem.ExpiresAt)
	} else if entry, ok := h.lkg.Snapshot("antigravity"); ok && len(entry.Models) > 0 {
		snap.mem = entry
		snap.hasMem = true
		snap.memExpired = !entry.ExpiresAt.IsZero() && now.After(entry.ExpiresAt)
	}
	if raw, err := os.ReadFile(h.lkg.Path()); err == nil {
		var diskFile runtimeCatalogLKGFile
		if uerr := json.Unmarshal(raw, &diskFile); uerr != nil {
			h.t.Fatalf("failed to parse live runtime-catalog-lkg.json: %v", uerr)
		}
		if entry, ok := diskFile.Entries["antigravity"]; ok && len(entry.Models) > 0 {
			snap.disk = entry
			snap.hasDisk = true
			snap.diskExpired = !entry.ExpiresAt.IsZero() && now.After(entry.ExpiresAt)
		}
	} else if !os.IsNotExist(err) {
		h.t.Fatalf("failed to read live runtime-catalog-lkg.json: %v", err)
	}
	return snap
}

func diffTrackerEntries(before, after trackerLiveSnap) (mutated []string, removed []string) {
	for scope := range before.entries {
		if _, ok := after.entries[scope]; !ok {
			removed = append(removed, scope)
		}
	}
	for scope, ae := range after.entries {
		be, existed := before.entries[scope]
		if !existed || ae.ptr != be.ptr || ae.version != be.version {
			mutated = append(mutated, scope)
		}
	}
	slices.Sort(mutated)
	slices.Sort(removed)
	return mutated, removed
}

func lkgEntryEqual(a, b RuntimeCatalogLKGEntry) bool {
	return a.Key == b.Key &&
		a.ObservedAt.Equal(b.ObservedAt) &&
		a.ExpiresAt.Equal(b.ExpiresAt) &&
		reflect.DeepEqual(a.Models, b.Models)
}

func lkgSnapEqual(a, b lkgLiveSnap) bool {
	if a.hasMem != b.hasMem || a.memExpired != b.memExpired || a.hasDisk != b.hasDisk || a.diskExpired != b.diskExpired {
		return false
	}
	if a.hasMem && !lkgEntryEqual(a.mem, b.mem) {
		return false
	}
	if a.hasDisk && !lkgEntryEqual(a.disk, b.disk) {
		return false
	}
	return true
}

func (h *accountCacheTraceHarness) emitStep(
	action string,
	args map[string]any,
	surface, result, quality string,
	qAcct, sAcct, qCred, qHome, qExec, sExec, mutKey string,
) {
	h.t.Helper()
	snap := h.captureTrackerSnap()
	lkgSnap := h.captureLKGSnap()

	cdOf := func(modelKey string) string {
		e, ok := snap.entries[h.keyToScope[modelKey]]
		if !ok {
			return "empty"
		}
		if e.live {
			return "live"
		}
		return "expired"
	}
	subjOf := func(loginKey string) bool {
		e, ok := snap.entries[h.keyToScope[loginKey]]
		return ok && e.subject != ""
	}

	obsAcct, obsBaseCred, obsHome, obsExec, obsSuperseded := "none", "none", "none", "none", "none"
	obsConfirmed, obsWrapper, obsHasLineage := false, false, false
	obsFromGen, obsToGen := 0, 0
	if snap.hasObs {
		obsAcct = decodeFormalDiscHash(snap.obs.accountKeyHash)
		obsBaseCred = decodeFormalCredFromScope(snap.obs.baseScope)
		obsHome = h.decodeHomeFromScope(snap.obs.baseScope)
		obsExec = h.decodeExec(snap.obs.executablePath)
		obsSuperseded = decodeFormalDiscHash(snap.obs.supersededDiscoveryHash)
		obsConfirmed = snap.obs.confirmed
		obsWrapper = snap.obs.wrapper
		obsHasLineage = snap.obs.hasAdoptionLineage
		obsFromGen = int(snap.obs.adoptedFromGen)
		obsToGen = int(snap.obs.adoptedToGen)
	}

	linKind, linTarget := "none", "none"
	linFromGen, linToGen := 0, 0
	if snap.hasLin {
		switch {
		case snap.lin.authTag == antigravityAuthTag(formalCredC1):
			linKind, linTarget = "auth", "c1"
		case snap.lin.authTag == antigravityAuthTag(formalCredC2):
			linKind, linTarget = "auth", "c2"
		case snap.lin.acctTag == antigravityAcctTag(formalAcctHashA1):
			linKind, linTarget = "acct", "a1"
		case snap.lin.acctTag == antigravityAcctTag(formalAcctHashA2):
			linKind, linTarget = "acct", "a2"
		default:
			h.t.Fatalf("unexpected live switchLineage: %+v", snap.lin)
		}
		linFromGen = int(snap.lin.fromGen)
		linToGen = int(snap.lin.toGen)
	}

	refreshMode := "none"
	refreshReads := []string{}
	refreshGen := 0
	refreshPtrLoginA1, refreshPtrLoginA2 := false, false
	refreshVerStaleLoginA1, refreshVerStaleLoginA2 := false, false
	if h.pendingRefresh != nil {
		refreshMode = h.pendingRefresh.mode
		for _, lk := range formalLoginKeys {
			read, ok := h.pendingRefresh.reads[lk]
			if !ok {
				continue
			}
			refreshReads = append(refreshReads, lk)
			refreshGen = int(read.generation)
			liveSnap, hasLive := snap.entries[read.key]
			ptrMatch := hasLive && liveSnap.ptr == read.entry
			verStale := ptrMatch && liveSnap.version != read.version
			if lk == "login_a1" {
				refreshPtrLoginA1 = ptrMatch
				refreshVerStaleLoginA1 = verStale
			} else {
				refreshPtrLoginA2 = ptrMatch
				refreshVerStaleLoginA2 = verStale
			}
		}
		slices.Sort(refreshReads)
	}

	lkgMemAcct, lkgMemExec := "none", "none"
	if lkgSnap.hasMem {
		lkgMemAcct = decodeFormalDiscHash(lkgSnap.mem.Key.AccountKeyHash)
		lkgMemExec = h.decodeExec(lkgSnap.mem.Key.CanonicalExecutable)
	}
	lkgDiskAcct, lkgDiskExec := "none", "none"
	if lkgSnap.hasDisk {
		lkgDiskAcct = decodeFormalDiscHash(lkgSnap.disk.Key.AccountKeyHash)
		lkgDiskExec = h.decodeExec(lkgSnap.disk.Key.CanonicalExecutable)
	}
	lkgFbAcct, lkgFbExec := "none", "none"
	if h.pendingLkg != nil {
		lkgFbAcct = decodeFormalDiscHash(h.pendingLkg.builtFallback.AccountKeyHash)
		lkgFbExec = h.decodeExec(h.pendingLkg.builtFallback.ExecutablePath)
	}

	opActive := h.inFlight != nil
	opKey := "none"
	opGen := 0
	if h.inFlight != nil {
		opKey = h.inFlight.modelKey
		opGen = int(h.inFlight.pinned.quotaGeneration)
	}

	step := formalTraceStep{
		"action":                 action,
		"gen":                    int(snap.gen),
		"lastClearGen":           int(snap.lastClearGen),
		"cdLegC1A1":              cdOf("leg_c1_a1"),
		"cdLegC1A2":              cdOf("leg_c1_a2"),
		"cdLegC2A2":              cdOf("leg_c2_a2"),
		"cdLoginA1":              cdOf("login_a1"),
		"cdLoginA2":              cdOf("login_a2"),
		"cdSubjLoginA1":          subjOf("login_a1"),
		"cdSubjLoginA2":          subjOf("login_a2"),
		"obsAcct":                obsAcct,
		"obsBaseCred":            obsBaseCred,
		"obsHome":                obsHome,
		"obsExec":                obsExec,
		"obsSuperseded":          obsSuperseded,
		"obsConfirmed":           obsConfirmed,
		"obsWrapper":             obsWrapper,
		"obsHasLineage":          obsHasLineage,
		"obsFromGen":             obsFromGen,
		"obsToGen":               obsToGen,
		"linKind":                linKind,
		"linTarget":              linTarget,
		"linFromGen":             linFromGen,
		"linToGen":               linToGen,
		"opActive":               opActive,
		"opKey":                  opKey,
		"opGen":                  opGen,
		"refreshMode":            refreshMode,
		"refreshReads":           refreshReads,
		"refreshGen":             refreshGen,
		"refreshPtrLoginA1":      refreshPtrLoginA1,
		"refreshPtrLoginA2":      refreshPtrLoginA2,
		"refreshVerStaleLoginA1": refreshVerStaleLoginA1,
		"refreshVerStaleLoginA2": refreshVerStaleLoginA2,
		"lkgMemAcct":             lkgMemAcct,
		"lkgMemExec":             lkgMemExec,
		"lkgMemExpired":          lkgSnap.memExpired,
		"lkgDiskAcct":            lkgDiskAcct,
		"lkgDiskExec":            lkgDiskExec,
		"lkgDiskExpired":         lkgSnap.diskExpired,
		"lkgFbAcct":              lkgFbAcct,
		"lkgFbExec":              lkgFbExec,
		"lastSurface":            surface,
		"lastActionResult":       result,
		"lastRefreshQuality":     quality,
		"lastQueryAcct":          qAcct,
		"lastServedAcct":         sAcct,
		"lastQueryCred":          qCred,
		"lastQueryHome":          qHome,
		"lastQueryExec":          qExec,
		"lastServedExec":         sExec,
		"lastMutatedKey":         mutKey,
	}
	for k, v := range args {
		step[k] = v
	}
	h.steps = append(h.steps, step)
}

func (h *accountCacheTraceHarness) recordNeutralStep(action string, args map[string]any) {
	h.t.Helper()
	h.emitStep(action, args, "none", "none", "none", "none", "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) recordCooldownWrite(
	action string,
	args map[string]any,
	scope string,
	active QuotaCooldown,
	applied bool,
	before, after trackerLiveSnap,
) {
	h.t.Helper()
	qAcct := h.decodeScopeAcct(scope)
	mutated, removed := diffTrackerEntries(before, after)
	if applied {
		if len(removed) != 0 || len(mutated) != 1 || mutated[0] != scope {
			h.t.Fatalf("%s applied=true but live diff mutated=%v removed=%v want scope=%s", action, mutated, removed, scope)
		}
		if active.AccountEmail == "" {
			h.t.Fatalf("%s applied=true but returned QuotaCooldown has empty AccountEmail", action)
		}
		sAcct := h.decodeEmail(active.AccountEmail)
		if sAcct != qAcct {
			h.t.Fatalf("%s returned AccountEmail=%q (%s) mismatches scope acct %s", action, active.AccountEmail, sAcct, qAcct)
		}
		liveCD, isActiveNow := h.tracker.Active(scope)
		if !isActiveNow || liveCD.AccountEmail != active.AccountEmail {
			h.t.Fatalf("%s applied=true but Active(%s) returned active=%v email=%q want %q", action, scope, isActiveNow, liveCD.AccountEmail, active.AccountEmail)
		}
		mutKey := h.mustKeyForScope(mutated[0])
		h.emitStep(action, args, "cooldown", "applied", "none", qAcct, sAcct, "none", "none", "none", "none", mutKey)
		return
	}
	if len(mutated) != 0 || len(removed) != 0 || active != (QuotaCooldown{}) {
		h.t.Fatalf("%s applied=false but mutated=%v removed=%v active=%+v", action, mutated, removed, active)
	}
	h.emitStep(action, args, "cooldown", "rejected", "none", qAcct, "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) recordCooldownClear(
	action string,
	args map[string]any,
	scope string,
	cleared bool,
	before, after trackerLiveSnap,
) {
	h.t.Helper()
	qAcct := h.decodeScopeAcct(scope)
	mutated, removed := diffTrackerEntries(before, after)
	if cleared {
		if len(mutated) != 0 || len(removed) != 1 || removed[0] != scope {
			h.t.Fatalf("%s cleared=true but live diff mutated=%v removed=%v want scope=%s", action, mutated, removed, scope)
		}
		mutKey := h.mustKeyForScope(removed[0])
		h.emitStep(action, args, "cooldown", "cleared", "none", qAcct, "none", "none", "none", "none", "none", mutKey)
		return
	}
	if len(mutated) != 0 || len(removed) != 0 {
		h.t.Fatalf("%s cleared=false but live diff mutated=%v removed=%v", action, mutated, removed)
	}
	h.emitStep(action, args, "cooldown", "rejected", "none", qAcct, "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) recordCooldownActiveCheck(
	action string,
	args map[string]any,
	scope string,
	cd QuotaCooldown,
	active bool,
	before, after trackerLiveSnap,
) {
	h.t.Helper()
	qAcct := h.decodeScopeAcct(scope)
	mutKey := h.mustKeyForScope(scope)
	mutated, removed := diffTrackerEntries(before, after)
	if len(mutated) != 0 {
		h.t.Fatalf("%s unexpectedly mutated scopes %v", action, mutated)
	}
	if active {
		if len(removed) != 0 || !before.entries[scope].live || !after.entries[scope].live {
			h.t.Fatalf("%s active=true contradicts live entry state removed=%v", action, removed)
		}
		if cd.AccountEmail == "" {
			h.t.Fatalf("%s active=true returned empty AccountEmail", action)
		}
		sAcct := h.decodeEmail(cd.AccountEmail)
		if sAcct != qAcct {
			h.t.Fatalf("%s returned AccountEmail=%q (%s) mismatches scope acct %s", action, cd.AccountEmail, sAcct, qAcct)
		}
		h.emitStep(action, args, "cooldown", "hit", "none", qAcct, sAcct, "none", "none", "none", "none", mutKey)
		return
	}
	if cd != (QuotaCooldown{}) {
		h.t.Fatalf("%s active=false returned non-zero QuotaCooldown %+v", action, cd)
	}
	if _, still := after.entries[scope]; still {
		h.t.Fatalf("%s active=false left entry %s unpruned in tracker", action, scope)
	}
	if _, hadBefore := before.entries[scope]; hadBefore {
		if len(removed) != 1 || removed[0] != scope {
			h.t.Fatalf("%s expected expired prune of %s, got removed=%v", action, scope, removed)
		}
	} else if len(removed) != 0 {
		h.t.Fatalf("%s unexpectedly removed scopes %v", action, removed)
	}
	h.emitStep(action, args, "cooldown", "miss", "none", qAcct, "none", "none", "none", "none", "none", mutKey)
}

func (h *accountCacheTraceHarness) verifyAdoptedObservedIdentity(
	action string,
	call adoptObservedCall,
	before, after trackerLiveSnap,
) {
	h.t.Helper()
	if after.gen != before.gen+1 || !after.hasObs {
		h.t.Fatalf("%s expected gen=%d and live obs, got gen=%d hasObs=%v", action, before.gen+1, after.gen, after.hasObs)
	}
	wantSup := call.supersededDiscoveryHash
	if before.hasObs && before.obs.confirmed && before.obs.baseScope == call.baseScope &&
		(before.obs.executablePath == "" || call.executablePath == "" || before.obs.executablePath == call.executablePath) &&
		call.supersededDiscoveryHash == before.obs.supersededDiscoveryHash {
		wantSup = before.obs.accountKeyHash
	}
	if after.obs.accountKeyHash != call.accountKeyHash ||
		after.obs.accountEmail != call.accountEmail ||
		after.obs.baseScope != call.baseScope ||
		after.obs.executablePath != call.executablePath ||
		after.obs.supersededDiscoveryHash != wantSup ||
		after.obs.wrapper != call.wrapper ||
		after.obs.confirmed ||
		!after.obs.hasAdoptionLineage ||
		after.obs.adoptedFromGen != call.expectedGen ||
		after.obs.adoptedToGen != after.gen {
		h.t.Fatalf("%s live obs %+v mismatches call %+v (wantSup=%q)", action, after.obs, call, wantSup)
	}
}

func (h *accountCacheTraceHarness) recordObservedAdoptOnly(
	action string,
	args map[string]any,
	call adoptObservedCall,
	applied bool,
	before, after trackerLiveSnap,
) {
	h.t.Helper()
	if call.executablePath == "" || call.accountKeyHash == "" || call.baseScope == "" {
		h.t.Fatalf("%s missing required production call inputs: %+v", action, call)
	}
	if h.decodeEmail(call.accountEmail) != decodeFormalDiscHash(call.accountKeyHash) {
		h.t.Fatalf("%s call email %q disagrees with accountKeyHash %q", action, call.accountEmail, call.accountKeyHash)
	}
	qAcct := decodeFormalDiscHash(call.supersededDiscoveryHash)
	qExec := h.decodeExec(call.executablePath)
	mutated, removed := diffTrackerEntries(before, after)
	if applied {
		h.verifyAdoptedObservedIdentity(action, call, before, after)
		sAcct := decodeFormalDiscHash(after.obs.accountKeyHash)
		if h.decodeEmail(after.obs.accountEmail) != sAcct {
			h.t.Fatalf("%s live obs email %q disagrees with accountKeyHash %q", action, after.obs.accountEmail, after.obs.accountKeyHash)
		}
		for scope := range after.entries {
			if !antigravityLoginQuota(scope) {
				h.t.Fatalf("%s left legacy cooldown scope %s after adoption", action, scope)
			}
		}
		if len(mutated) != 0 {
			h.t.Fatalf("%s unexpectedly mutated cooldown entries %v", action, mutated)
		}
		sExec := h.decodeExec(after.obs.executablePath)
		if sExec != qExec {
			h.t.Fatalf("%s live obs exec %s != call exec %s", action, sExec, qExec)
		}
		h.emitStep(action, args, "observed", "applied", "none", qAcct, sAcct, "none", "none", qExec, sExec, "none")
		return
	}
	if after.gen != before.gen || after.obs != before.obs || len(mutated) != 0 || len(removed) != 0 {
		h.t.Fatalf("%s applied=false but tracker state changed", action)
	}
	h.emitStep(action, args, "observed", "rejected", "none", qAcct, "none", "none", "none", qExec, "none", "none")
}

func (h *accountCacheTraceHarness) recordObservedAdoptAndRecord(
	action string,
	args map[string]any,
	call adoptObservedCall,
	active QuotaCooldown,
	applied bool,
	before, after trackerLiveSnap,
) {
	h.t.Helper()
	if call.scopeKey == "" || call.executablePath == "" || call.accountKeyHash == "" || call.baseScope == "" {
		h.t.Fatalf("%s missing required production call inputs: %+v", action, call)
	}
	qAcct := h.decodeScopeAcct(call.scopeKey)
	if decodeFormalDiscHash(call.accountKeyHash) != qAcct || h.decodeEmail(call.accountEmail) != qAcct {
		h.t.Fatalf("%s call account %q / email %q disagrees with scope acct %s", action, call.accountKeyHash, call.accountEmail, qAcct)
	}
	qExec := h.decodeExec(call.executablePath)
	mutated, removed := diffTrackerEntries(before, after)
	if applied {
		if len(mutated) != 1 || mutated[0] != call.scopeKey {
			h.t.Fatalf("%s applied=true but mutated=%v want [%s]", action, mutated, call.scopeKey)
		}
		if active.AccountEmail == "" {
			h.t.Fatalf("%s applied=true returned empty QuotaCooldown.AccountEmail", action)
		}
		sAcct := h.decodeEmail(active.AccountEmail)
		if sAcct != qAcct {
			h.t.Fatalf("%s returned AccountEmail=%q (%s) mismatches scope acct %s", action, active.AccountEmail, sAcct, qAcct)
		}
		liveCD, isActiveNow := h.tracker.Active(call.scopeKey)
		if !isActiveNow || liveCD.AccountEmail != active.AccountEmail {
			h.t.Fatalf("%s applied=true but Active(%s) returned active=%v email=%q", action, call.scopeKey, isActiveNow, liveCD.AccountEmail)
		}
		if after.entries[call.scopeKey].subject != "" {
			h.t.Fatalf("%s adopted entry %s must not carry antigravitySubject %q", action, call.scopeKey, after.entries[call.scopeKey].subject)
		}
		mutKey := h.mustKeyForScope(mutated[0])
		sExec := "none"
		if after.gen > before.gen {
			h.verifyAdoptedObservedIdentity(action, call, before, after)
			if decodeFormalDiscHash(after.obs.accountKeyHash) != sAcct {
				h.t.Fatalf("%s live obs acct %q mismatches recorded acct %s", action, after.obs.accountKeyHash, sAcct)
			}
			for liveScope := range after.entries {
				if liveScope != call.scopeKey && !antigravityLoginQuota(liveScope) {
					h.t.Fatalf("%s left stale legacy scope %s after adoption", action, liveScope)
				}
			}
			sExec = h.decodeExec(after.obs.executablePath)
			if sExec != qExec {
				h.t.Fatalf("%s live obs exec %s != call exec %s", action, sExec, qExec)
			}
		} else if after.obs != before.obs || len(removed) != 0 {
			h.t.Fatalf("%s merge-only branch unexpectedly changed obs or removed %v", action, removed)
		}
		h.emitStep(action, args, "cooldown", "applied", "none", qAcct, sAcct, "none", "none", qExec, sExec, mutKey)
		return
	}
	if after.gen != before.gen || after.obs != before.obs || len(mutated) != 0 || len(removed) != 0 || active != (QuotaCooldown{}) {
		h.t.Fatalf("%s applied=false but tracker state changed or returned active=%+v", action, active)
	}
	h.emitStep(action, args, "cooldown", "rejected", "none", qAcct, "none", "none", "none", qExec, "none", "none")
}

func (h *accountCacheTraceHarness) writeTrace(dir, name string) {
	h.t.Helper()
	if dir == "" {
		return
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		h.t.Fatalf("create trace dir: %v", err)
	}
	var b strings.Builder
	for _, step := range h.steps {
		encoded, err := json.Marshal(step)
		if err != nil {
			h.t.Fatalf("marshal trace step for %s: %v", name, err)
		}
		b.Write(encoded)
		b.WriteByte('\n')
	}
	outPath := filepath.Join(dir, fmt.Sprintf("%s.jsonl", name))
	if err := os.WriteFile(outPath, []byte(b.String()), 0o600); err != nil {
		h.t.Fatalf("write trace %s: %v", outPath, err)
	}
}
