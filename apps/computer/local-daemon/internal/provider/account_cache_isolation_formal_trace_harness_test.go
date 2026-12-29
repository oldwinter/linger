//go:build formal_trace

package provider

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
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

// formalPendingLkgLookup holds the real RuntimeCatalogLKGEntry returned by
// AntigravityLKGCache.Lookup after c.mu is released in ApplyFallback.
type formalPendingLkgLookup struct {
	entry RuntimeCatalogLKGEntry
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
	t.Cleanup(func() {
		tracker.Close()
	})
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
	formalSubjects   = map[string]string{"a1": formalSubjectA1, "a2": formalSubjectA2}
	formalKeyAuths   = map[string]string{"leg_c1_a1": "c1", "leg_c1_a2": "c1", "leg_c2_a2": "c2"}
	formalKeyAccts   = map[string]string{"leg_c1_a1": "a1", "login_a1": "a1", "leg_c1_a2": "a2", "leg_c2_a2": "a2", "login_a2": "a2"}
	formalLoginKeys  = []string{"login_a1", "login_a2"}
)

func formalCredValue(c string) string { return formalCredValues[c] }
func formalAcctHash(a string) string  { return formalAcctHashes[a] }
func formalAcctEmail(a string) string { return formalAcctEmails[a] }
func formalSubject(a string) string   { return formalSubjects[a] }
func formalIsLoginKey(k string) bool  { return k == "login_a1" || k == "login_a2" }

func formalKeyAuth(k string) string {
	if v, ok := formalKeyAuths[k]; ok {
		return v
	}
	return "none"
}

func formalKeyAcct(k string) string {
	if v, ok := formalKeyAccts[k]; ok {
		return v
	}
	return "none"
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
	switch filepath.Clean(strings.TrimSpace(path)) {
	case h.execE1:
		return "e1"
	case h.execE2:
		return "e2"
	default:
		return "none"
	}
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
// pinnedOperationIdentity for key so antigravitySubject is ALWAYS derived via
// real pinned.quotaSubject(spec) (never synthesized for legacy/wrapper/adopted).
func (h *accountCacheTraceHarness) buildSpecAndPinned(key string, gen uint64) (OperationSpec, pinnedOperationIdentity) {
	acct := formalKeyAcct(key)
	cred := formalKeyAuth(key)
	spec := OperationSpec{
		Provider:             "antigravity",
		Model:                "gemini-3-pro",
		AccountKeyHash:       formalAcctHash(acct),
		AccountEmail:         formalAcctEmail(acct),
		AccountIdentityKnown: true,
	}
	pinned := pinnedOperationIdentity{
		credFingerprint:         formalCredValue(cred),
		discoveryAccountKeyHash: formalAcctHash(acct),
		accountKeyHash:          formalAcctHash(acct),
		quotaGeneration:         gen,
	}
	if formalIsLoginKey(key) {
		spec.AntigravityLoginSource = localworkspace.AntigravityStorageKeychain
		pinned.hasHostActiveIdentity = true
		pinned.hostKeychainActive = true
		pinned.hostActiveIdentity = localworkspace.AntigravityPublicIdentity{
			AccountKeyHash: formalAcctHash(acct),
			Email:          formalAcctEmail(acct),
			Subject:        formalSubject(acct),
		}
		pinned.baseScope = h.baseScope("c1", "h1")
	} else {
		pinned.baseScope = h.baseScope(cred, "h1")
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
	acct := decodeFormalDiscHash(pinned.accountKeyHash)
	return QuotaLimitEvent{
		Runtime:              "antigravity",
		ModelBucket:          AntigravityQuotaBucketGemini,
		AccountEmail:         formalAcctEmail(acct),
		AccountIdentityKnown: true,
		ResetsAt:             h.clock.Now().Add(ttl),
		ParsedResetTime:      true,
		antigravitySubject:   subject,
	}
}

type formalWitness struct {
	surface, result, quality   string
	qAcct, sAcct, qCred, qHome string
	qExec, sExec, mutKey       string
}

func emptyWitness() formalWitness {
	return formalWitness{
		surface: "none", result: "none", quality: "none",
		qAcct: "none", sAcct: "none", qCred: "none", qHome: "none",
		qExec: "none", sExec: "none", mutKey: "none",
	}
}

func (h *accountCacheTraceHarness) snapshotLiveState(action string, args map[string]any, w formalWitness) {
	h.t.Helper()
	now := h.clock.Now().UTC()

	h.tracker.mu.Lock()
	gen := int(h.tracker.generations["antigravity"])
	lastClearGen := int(h.tracker.lastAntigravityClear)

	cdOf := func(modelKey string) string {
		entry, ok := h.tracker.entries[h.keyToScope[modelKey]]
		if !ok || entry == nil {
			return "empty"
		}
		if entry.resetsAt.After(now) {
			return "live"
		}
		return "expired"
	}
	subjOf := func(loginKey string) bool {
		entry, ok := h.tracker.entries[h.keyToScope[loginKey]]
		return ok && entry != nil && entry.antigravitySubject != ""
	}
	cdLegC1A1 := cdOf("leg_c1_a1")
	cdLegC1A2 := cdOf("leg_c1_a2")
	cdLegC2A2 := cdOf("leg_c2_a2")
	cdLoginA1 := cdOf("login_a1")
	cdLoginA2 := cdOf("login_a2")
	cdSubjLoginA1 := subjOf("login_a1")
	cdSubjLoginA2 := subjOf("login_a2")

	obsAcct, obsBaseCred, obsHome, obsExec, obsSuperseded := "none", "none", "none", "none", "none"
	obsConfirmed, obsWrapper, obsHasLineage := false, false, false
	obsFromGen, obsToGen := 0, 0
	if obs, ok := h.tracker.observedIdentities["antigravity"]; ok && obs.accountKeyHash != "" {
		obsAcct = decodeFormalDiscHash(obs.accountKeyHash)
		obsBaseCred = decodeFormalCredFromScope(obs.baseScope)
		obsHome = h.decodeHomeFromScope(obs.baseScope)
		obsExec = h.decodeExec(obs.executablePath)
		obsSuperseded = decodeFormalDiscHash(obs.supersededDiscoveryHash)
		obsConfirmed = obs.confirmed
		obsWrapper = obs.wrapper
		obsHasLineage = obs.hasAdoptionLineage
		obsFromGen = int(obs.adoptedFromGen)
		obsToGen = int(obs.adoptedToGen)
	}

	linKind, linTarget := "none", "none"
	linFromGen, linToGen := 0, 0
	if lin, ok := h.tracker.switchLineages["antigravity"]; ok {
		switch {
		case lin.authTag == antigravityAuthTag(formalCredC1):
			linKind, linTarget = "auth", "c1"
		case lin.authTag == antigravityAuthTag(formalCredC2):
			linKind, linTarget = "auth", "c2"
		case lin.acctTag == antigravityAcctTag(formalAcctHashA1):
			linKind, linTarget = "acct", "a1"
		case lin.acctTag == antigravityAcctTag(formalAcctHashA2):
			linKind, linTarget = "acct", "a2"
		}
		if linKind != "none" {
			linFromGen = int(lin.fromGen)
			linToGen = int(lin.toGen)
		}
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
			liveEntry := h.tracker.entries[read.key]
			ptrMatch := liveEntry != nil && liveEntry == read.entry
			verStale := ptrMatch && liveEntry.version != read.version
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
	h.tracker.mu.Unlock()

	lkgMemAcct, lkgMemExec := "none", "none"
	lkgMemExpired := false
	if entry, ok := h.lkg.Snapshot("antigravity"); ok && len(entry.Models) > 0 {
		lkgMemAcct = decodeFormalDiscHash(entry.Key.AccountKeyHash)
		lkgMemExec = h.decodeExec(entry.Key.CanonicalExecutable)
		lkgMemExpired = !entry.ExpiresAt.IsZero() && now.After(entry.ExpiresAt)
	}

	lkgDiskAcct, lkgDiskExec := "none", "none"
	lkgDiskExpired := false
	if raw, err := os.ReadFile(h.lkg.Path()); err == nil {
		var diskFile runtimeCatalogLKGFile
		if uerr := json.Unmarshal(raw, &diskFile); uerr != nil {
			h.t.Fatalf("failed to parse live runtime-catalog-lkg.json: %v", uerr)
		}
		if entry, ok := diskFile.Entries["antigravity"]; ok && len(entry.Models) > 0 {
			lkgDiskAcct = decodeFormalDiscHash(entry.Key.AccountKeyHash)
			lkgDiskExec = h.decodeExec(entry.Key.CanonicalExecutable)
			lkgDiskExpired = !entry.ExpiresAt.IsZero() && now.After(entry.ExpiresAt)
		}
	} else if !os.IsNotExist(err) {
		h.t.Fatalf("failed to read live runtime-catalog-lkg.json: %v", err)
	}

	lkgFbAcct, lkgFbExec := "none", "none"
	if h.pendingLkg != nil {
		lkgFbAcct = decodeFormalDiscHash(h.pendingLkg.entry.Key.AccountKeyHash)
		lkgFbExec = h.decodeExec(h.pendingLkg.entry.Key.CanonicalExecutable)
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
		"gen":                    gen,
		"lastClearGen":           lastClearGen,
		"cdLegC1A1":              cdLegC1A1,
		"cdLegC1A2":              cdLegC1A2,
		"cdLegC2A2":              cdLegC2A2,
		"cdLoginA1":              cdLoginA1,
		"cdLoginA2":              cdLoginA2,
		"cdSubjLoginA1":          cdSubjLoginA1,
		"cdSubjLoginA2":          cdSubjLoginA2,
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
		"lkgMemExpired":          lkgMemExpired,
		"lkgDiskAcct":            lkgDiskAcct,
		"lkgDiskExec":            lkgDiskExec,
		"lkgDiskExpired":         lkgDiskExpired,
		"lkgFbAcct":              lkgFbAcct,
		"lkgFbExec":              lkgFbExec,
		"lastSurface":            w.surface,
		"lastActionResult":       w.result,
		"lastRefreshQuality":     w.quality,
		"lastQueryAcct":          w.qAcct,
		"lastServedAcct":         w.sAcct,
		"lastQueryCred":          w.qCred,
		"lastQueryHome":          w.qHome,
		"lastQueryExec":          w.qExec,
		"lastServedExec":         w.sExec,
		"lastMutatedKey":         w.mutKey,
	}
	for k, v := range args {
		step[k] = v
	}
	h.steps = append(h.steps, step)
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
