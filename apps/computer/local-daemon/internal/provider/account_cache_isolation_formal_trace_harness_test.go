//go:build formal_trace

package provider

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	formalTraceEnvVar = "ACCOUNT_CACHE_ISOLATION_FORMAL_TRACE_DIR"

	formalCredC1 = "cred-rev-c1"
	formalCredC2 = "cred-rev-c2"

	formalAcctHashA1 = "acct-hash-a1"
	formalAcctHashA2 = "acct-hash-a2"

	formalEmailA1 = "alpha@example.com"
	formalEmailA2 = "beta@example.com"

	formalSubjectA1 = "subj-a1"
	formalSubjectA2 = "subj-a2"

	formalLKGVersion = "1.6.4"
)

type formalTraceStep map[string]any

type accountCacheTraceHarness struct {
	t        *testing.T
	clock    *formalClock
	stateDir string
	execE1   string
	execE2   string
	tracker  *QuotaCooldownTracker
	lkg      *AntigravityLKGCache

	keyToScope map[string]string
	scopeToKey map[string]string

	// In-flight operation slot capturing real tracker.Generation("antigravity").
	opActive bool
	opKey    string
	opGen    uint64

	// Pending async quota refresh slot capturing real antigravityQuotaRead.
	hasRefresh     bool
	refreshKey     string
	refreshRead    antigravityQuotaRead
	refreshClosure func(AntigravityStatusSnapshot)

	opCount int
	seq     int
	steps   []formalTraceStep

	lastSurface, lastActionResult, lastRefreshQuality string
	lastQueryAcct, lastServedAcct                     string
	lastQueryExec, lastServedExec, lastMutatedKey     string
}

func newAccountCacheTraceHarness(t *testing.T) *accountCacheTraceHarness {
	t.Helper()
	clock := newFormalClock()
	stateDir := t.TempDir()
	execE1 := filepath.Clean(filepath.Join(stateDir, "bin-e1", "agy"))
	execE2 := filepath.Clean(filepath.Join(stateDir, "bin-e2", "agy"))

	tracker := NewQuotaCooldownTracker(clock.Now)
	t.Cleanup(func() {
		tracker.Close()
	})
	lkg := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, clock.Now)

	h := &accountCacheTraceHarness{
		t:                  t,
		clock:              clock,
		stateDir:           stateDir,
		execE1:             execE1,
		execE2:             execE2,
		tracker:            tracker,
		lkg:                lkg,
		keyToScope:         make(map[string]string, 5),
		scopeToKey:         make(map[string]string, 5),
		lastSurface:        "none",
		lastActionResult:   "none",
		lastRefreshQuality: "none",
		lastQueryAcct:      "none",
		lastServedAcct:     "none",
		lastQueryExec:      "none",
		lastServedExec:     "none",
		lastMutatedKey:     "none",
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
	formalAcctHashes = map[string]string{"a1": formalAcctHashA1, "a2": formalAcctHashA2}
	formalAcctEmails = map[string]string{"a1": formalEmailA1, "a2": formalEmailA2}
	formalSubjects   = map[string]string{"a1": formalSubjectA1, "a2": formalSubjectA2}
	formalKeyAuths   = map[string]string{"leg_c1_a1": "c1", "leg_c1_a2": "c1", "leg_c2_a2": "c2"}
	formalKeyAccts   = map[string]string{"leg_c1_a1": "a1", "login_a1": "a1", "leg_c1_a2": "a2", "leg_c2_a2": "a2", "login_a2": "a2"}
)

func formalCredValue(c string) string { return formalCredValues[c] }
func formalAcctHash(a string) string  { return formalAcctHashes[a] }
func formalAcctEmail(a string) string { return formalAcctEmails[a] }
func formalSubject(a string) string   { return formalSubjects[a] }

func formalOtherAcct(a string) string {
	if a == "a1" {
		return "a2"
	}
	return "a1"
}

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

func decodeFormalAcct(hash string) string {
	switch strings.TrimSpace(hash) {
	case formalAcctHashA1:
		return "a1"
	case formalAcctHashA2:
		return "a2"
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

func formalBaseScope(cred string) string {
	return quotaCooldownBaseScopeKey(OperationSpec{Provider: "antigravity"}, formalCredValue(cred))
}

func (h *accountCacheTraceHarness) make429Event(key string, ttl time.Duration) QuotaLimitEvent {
	acct := formalKeyAcct(key)
	h.seq++
	return QuotaLimitEvent{
		Runtime:              "antigravity",
		ModelBucket:          AntigravityQuotaBucketGemini,
		AccountEmail:         formalAcctEmail(acct),
		AccountIdentityKnown: true,
		ResetsAt:             h.clock.Now().Add(ttl),
		ParsedResetTime:      true,
		antigravitySubject:   formalSubject(acct),
	}
}

func (h *accountCacheTraceHarness) snapshotLiveState(
	action string,
	args map[string]any,
	surface, result, quality, qAcct, sAcct, qExec, sExec, mutKey string,
) {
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
	cdLegC1A1 := cdOf("leg_c1_a1")
	cdLegC1A2 := cdOf("leg_c1_a2")
	cdLegC2A2 := cdOf("leg_c2_a2")
	cdLoginA1 := cdOf("login_a1")
	cdLoginA2 := cdOf("login_a2")

	obsAcct, obsBaseCred, obsExec := "none", "none", "none"
	obsConfirmed, obsWrapper := false, false
	obsFromGen, obsToGen := 0, 0
	if obs, ok := h.tracker.observedIdentities["antigravity"]; ok && obs.accountKeyHash != "" {
		obsAcct = decodeFormalAcct(obs.accountKeyHash)
		obsBaseCred = decodeFormalCredFromScope(obs.baseScope)
		obsExec = h.decodeExec(obs.executablePath)
		obsConfirmed = obs.confirmed
		obsWrapper = obs.wrapper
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

	refreshKey := "none"
	refreshGen := 0
	refreshPtrMatch := false
	refreshVerStale := false
	if h.hasRefresh {
		refreshKey = h.refreshKey
		refreshGen = int(h.refreshRead.generation)
		liveEntry := h.tracker.entries[h.refreshRead.key]
		if liveEntry != nil && liveEntry == h.refreshRead.entry {
			refreshPtrMatch = true
			refreshVerStale = liveEntry.version != h.refreshRead.version
		}
	}
	h.tracker.mu.Unlock()

	lkgMemAcct, lkgMemExec := "none", "none"
	lkgMemExpired := false
	if entry, ok := h.lkg.Snapshot("antigravity"); ok && len(entry.Models) > 0 {
		lkgMemAcct = decodeFormalAcct(entry.Key.AccountKeyHash)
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
			lkgDiskAcct = decodeFormalAcct(entry.Key.AccountKeyHash)
			lkgDiskExec = h.decodeExec(entry.Key.CanonicalExecutable)
			lkgDiskExpired = !entry.ExpiresAt.IsZero() && now.After(entry.ExpiresAt)
		}
	} else if !os.IsNotExist(err) {
		h.t.Fatalf("failed to read live runtime-catalog-lkg.json: %v", err)
	}

	opKey := "none"
	opGen := 0
	if h.opActive {
		opKey = h.opKey
		opGen = int(h.opGen)
	}

	step := formalTraceStep{
		"action":             action,
		"gen":                gen,
		"lastClearGen":       lastClearGen,
		"cdLegC1A1":          cdLegC1A1,
		"cdLegC1A2":          cdLegC1A2,
		"cdLegC2A2":          cdLegC2A2,
		"cdLoginA1":          cdLoginA1,
		"cdLoginA2":          cdLoginA2,
		"obsAcct":            obsAcct,
		"obsBaseCred":        obsBaseCred,
		"obsExec":            obsExec,
		"obsConfirmed":       obsConfirmed,
		"obsWrapper":         obsWrapper,
		"obsFromGen":         obsFromGen,
		"obsToGen":           obsToGen,
		"linKind":            linKind,
		"linTarget":          linTarget,
		"linFromGen":         linFromGen,
		"linToGen":           linToGen,
		"opActive":           h.opActive,
		"opKey":              opKey,
		"opGen":              opGen,
		"refreshKey":         refreshKey,
		"refreshGen":         refreshGen,
		"refreshPtrMatch":    refreshPtrMatch,
		"refreshVerStale":    refreshVerStale,
		"lkgMemAcct":         lkgMemAcct,
		"lkgMemExec":         lkgMemExec,
		"lkgMemExpired":      lkgMemExpired,
		"lkgDiskAcct":        lkgDiskAcct,
		"lkgDiskExec":        lkgDiskExec,
		"lkgDiskExpired":     lkgDiskExpired,
		"opCount":            h.opCount,
		"lastSurface":        surface,
		"lastActionResult":   result,
		"lastRefreshQuality": quality,
		"lastQueryAcct":      qAcct,
		"lastServedAcct":     sAcct,
		"lastQueryExec":      qExec,
		"lastServedExec":     sExec,
		"lastMutatedKey":     mutKey,
	}
	h.lastSurface = surface
	h.lastActionResult = result
	h.lastRefreshQuality = quality
	h.lastQueryAcct = qAcct
	h.lastServedAcct = sAcct
	h.lastQueryExec = qExec
	h.lastServedExec = sExec
	h.lastMutatedKey = mutKey
	for k, v := range args {
		step[k] = v
	}
	h.steps = append(h.steps, step)
}

func (h *accountCacheTraceHarness) OpStart(key string) {
	h.t.Helper()
	if h.opActive {
		h.t.Fatalf("OpStart called while opActive=true")
	}
	h.opGen = h.tracker.Generation("antigravity")
	h.opKey = key
	h.opActive = true
	h.opCount++
	h.snapshotLiveState("OpStart", map[string]any{"key": key}, "none", "none", "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) OpFinishRecord429(ttl time.Duration) {
	h.t.Helper()
	if !h.opActive {
		h.t.Fatalf("OpFinishRecord429 called while opActive=false")
	}
	key := h.opKey
	opGen := h.opGen
	_, _, applied := h.tracker.RecordIfGeneration(h.keyToScope[key], h.make429Event(key, ttl), "antigravity", opGen)
	h.opActive = false
	h.opKey = ""
	h.opGen = 0
	qAcct := formalKeyAcct(key)
	if applied {
		h.snapshotLiveState("OpFinishRecord429", nil, "cooldown", "applied", "none", qAcct, qAcct, "none", "none", key)
	} else {
		h.snapshotLiveState("OpFinishRecord429", nil, "cooldown", "rejected", "none", qAcct, "none", "none", "none", "none")
	}
}

func (h *accountCacheTraceHarness) OpFinishClear() {
	h.t.Helper()
	if !h.opActive {
		h.t.Fatalf("OpFinishClear called while opActive=false")
	}
	key := h.opKey
	opGen := h.opGen
	cleared := h.tracker.ClearIfGeneration(h.keyToScope[key], "antigravity", opGen)
	h.opActive = false
	h.opKey = ""
	h.opGen = 0
	qAcct := formalKeyAcct(key)
	if cleared {
		h.snapshotLiveState("OpFinishClear", nil, "cooldown", "cleared", "none", qAcct, "none", "none", "none", key)
	} else {
		h.snapshotLiveState("OpFinishClear", nil, "cooldown", "rejected", "none", qAcct, "none", "none", "none", "none")
	}
}

func (h *accountCacheTraceHarness) OpFinishAdoptOnly(exec string, wrapper bool) {
	h.t.Helper()
	if !h.opActive {
		h.t.Fatalf("OpFinishAdoptOnly called while opActive=false")
	}
	key := h.opKey
	opGen := h.opGen
	acct := formalKeyAcct(key)
	cred := formalKeyAuth(key)
	applied := h.tracker.adoptObservedIdentityForExecutableWithWrapperIfGeneration(
		"antigravity",
		formalBaseScope(cred),
		h.execPath(exec),
		formalAcctHash(formalOtherAcct(acct)),
		formalAcctHash(acct),
		formalAcctEmail(acct),
		true,
		wrapper,
		opGen,
	)
	h.opActive = false
	h.opKey = ""
	h.opGen = 0
	args := map[string]any{"exec": exec, "wrapper": wrapper}
	if applied {
		h.snapshotLiveState("OpFinishAdoptOnly", args, "observed", "applied", "none", acct, acct, exec, exec, "none")
	} else {
		h.snapshotLiveState("OpFinishAdoptOnly", args, "observed", "rejected", "none", acct, "none", exec, "none", "none")
	}
}

func (h *accountCacheTraceHarness) OpFinishAdoptAndRecord(exec string, wrapper bool, ttl time.Duration) {
	h.t.Helper()
	if !h.opActive {
		h.t.Fatalf("OpFinishAdoptAndRecord called while opActive=false")
	}
	key := h.opKey
	opGen := h.opGen
	acct := formalKeyAcct(key)
	cred := formalKeyAuth(key)
	baseScope := antigravityLoginScope
	if cred != "none" {
		baseScope = formalBaseScope(cred)
	}
	genBefore := h.tracker.Generation("antigravity")
	_, _, applied := h.tracker.adoptObservedAndRecordForExecutableWithWrapperIfGeneration(
		"antigravity",
		baseScope,
		h.execPath(exec),
		formalAcctHash(formalOtherAcct(acct)),
		formalAcctHash(acct),
		formalAcctEmail(acct),
		true,
		wrapper,
		h.keyToScope[key],
		h.make429Event(key, ttl),
		opGen,
	)
	genAfter := h.tracker.Generation("antigravity")
	h.opActive = false
	h.opKey = ""
	h.opGen = 0
	args := map[string]any{"exec": exec, "wrapper": wrapper}
	if !applied {
		h.snapshotLiveState("OpFinishAdoptAndRecord", args, "cooldown", "rejected", "none", acct, "none", exec, "none", "none")
		return
	}
	servedExec := "none"
	if genAfter > genBefore {
		servedExec = exec
	}
	h.snapshotLiveState("OpFinishAdoptAndRecord", args, "cooldown", "applied", "none", acct, acct, exec, servedExec, key)
}

func (h *accountCacheTraceHarness) DirectRecord429(key string, ttl time.Duration) {
	h.t.Helper()
	h.tracker.Record(h.keyToScope[key], h.make429Event(key, ttl))
	h.opCount++
	acct := formalKeyAcct(key)
	h.snapshotLiveState("DirectRecord429", map[string]any{"key": key}, "cooldown", "applied", "none", acct, acct, "none", "none", key)
}

func (h *accountCacheTraceHarness) DirectClear(key string) {
	h.t.Helper()
	cleared := h.tracker.Clear(h.keyToScope[key])
	if !cleared {
		h.t.Fatalf("DirectClear(%s) expected live/expired entry to be cleared", key)
	}
	h.opCount++
	acct := formalKeyAcct(key)
	h.snapshotLiveState("DirectClear", map[string]any{"key": key}, "cooldown", "cleared", "none", acct, "none", "none", "none", key)
}

func (h *accountCacheTraceHarness) DirectAdopt(key, exec string, wrapper bool) {
	h.t.Helper()
	acct := formalKeyAcct(key)
	cred := formalKeyAuth(key)
	curGen := h.tracker.Generation("antigravity")
	applied := h.tracker.adoptObservedIdentityForExecutableWithWrapperIfGeneration(
		"antigravity",
		formalBaseScope(cred),
		h.execPath(exec),
		formalAcctHash(formalOtherAcct(acct)),
		formalAcctHash(acct),
		formalAcctEmail(acct),
		true,
		wrapper,
		curGen,
	)
	if !applied {
		h.t.Fatalf("DirectAdopt(%s, %s, %v) failed at current gen %d", key, exec, wrapper, curGen)
	}
	h.opCount++
	args := map[string]any{"key": key, "exec": exec, "wrapper": wrapper}
	h.snapshotLiveState("DirectAdopt", args, "observed", "applied", "none", acct, acct, exec, exec, "none")
}

func (h *accountCacheTraceHarness) ClearRuntime() {
	h.t.Helper()
	h.tracker.ClearRuntime("antigravity")
	h.opCount++
	h.snapshotLiveState("ClearRuntime", nil, "cooldown", "cleared", "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) InvalidateOAuth() {
	h.t.Helper()
	h.tracker.InvalidateAntigravityOAuth()
	h.opCount++
	h.snapshotLiveState("InvalidateOAuth", nil, "cooldown", "cleared", "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) CredSwitch(prevCred, currCred string) {
	h.t.Helper()
	h.tracker.ClearRuntimeForCredentialSwitch("antigravity", formalCredValue(prevCred), formalCredValue(currCred))
	h.opCount++
	args := map[string]any{"prevCred": prevCred, "currCred": currCred}
	h.snapshotLiveState("CredSwitch", args, "cooldown", "cleared", "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) ClearExceptAccount(currAcct string) {
	h.t.Helper()
	h.tracker.ClearRuntimeExceptAccount("antigravity", formalAcctHash(currAcct))
	h.opCount++
	args := map[string]any{"currAcct": currAcct}
	h.snapshotLiveState("ClearExceptAccount", args, "cooldown", "cleared", "none", currAcct, "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) ExpireCooldown(key string) {
	h.t.Helper()
	scope := h.keyToScope[key]
	h.tracker.mu.Lock()
	target, ok := h.tracker.entries[scope]
	if !ok || target == nil || !target.resetsAt.After(h.clock.Now().UTC()) {
		h.tracker.mu.Unlock()
		h.t.Fatalf("ExpireCooldown(%s) requires live entry", key)
	}
	targetReset := target.resetsAt
	for otherScope, otherEntry := range h.tracker.entries {
		if otherScope == scope || otherEntry == nil {
			continue
		}
		if otherEntry.resetsAt.After(h.clock.Now().UTC()) && !otherEntry.resetsAt.After(targetReset) {
			h.tracker.mu.Unlock()
			h.t.Fatalf("ExpireCooldown(%s) would expire %s simultaneously", key, h.scopeToKey[otherScope])
		}
	}
	h.tracker.mu.Unlock()

	h.clock.AdvanceTo(targetReset)
	h.opCount++
	h.snapshotLiveState("ExpireCooldown", map[string]any{"key": key}, "none", "none", "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) CheckActive(key string) {
	h.t.Helper()
	_, active := h.tracker.Active(h.keyToScope[key])
	h.opCount++
	qAcct := formalKeyAcct(key)
	if active {
		h.snapshotLiveState("CheckActive", map[string]any{"key": key}, "cooldown", "hit", "none", qAcct, qAcct, "none", "none", key)
		return
	}
	h.snapshotLiveState("CheckActive", map[string]any{"key": key}, "cooldown", "miss", "none", qAcct, "none", "none", "none", key)
}

func (h *accountCacheTraceHarness) ConfirmObserved(discAcct string) {
	h.t.Helper()
	hash := formalAcctHash(discAcct)
	confirmed := h.tracker.ConfirmObservedAccount("antigravity", hash)
	conflict := h.tracker.HasConflictingObservedAccount("antigravity", hash)
	if confirmed == conflict {
		h.t.Fatalf("ConfirmObserved(%s) expected confirmed(%v) != conflict(%v)", discAcct, confirmed, conflict)
	}
	h.tracker.mu.Lock()
	obs := h.tracker.observedIdentities["antigravity"]
	h.tracker.mu.Unlock()
	sAcct := decodeFormalAcct(obs.accountKeyHash)
	sExec := h.decodeExec(obs.executablePath)
	h.opCount++
	res := "conflict"
	if confirmed {
		res = "confirmed"
	}
	h.snapshotLiveState("ConfirmObserved", map[string]any{"discAcct": discAcct}, "observed", res, "none", discAcct, sAcct, "none", sExec, "none")
}

func (h *accountCacheTraceHarness) ResolveObserved(baseCred, exec, discAcct string, fileWrapper bool) {
	h.t.Helper()
	resolved, adopted, _ := h.tracker.resolveObservedIdentityForExecutable(
		"antigravity",
		formalBaseScope(baseCred),
		h.execPath(exec),
		formalAcctHash(discAcct),
		fileWrapper,
	)
	h.opCount++
	args := map[string]any{
		"baseCred":    baseCred,
		"exec":        exec,
		"discAcct":    discAcct,
		"fileWrapper": fileWrapper,
	}
	sAcct := decodeFormalAcct(resolved.accountKeyHash)
	if adopted {
		sExec := h.decodeExec(resolved.executablePath)
		h.snapshotLiveState("ResolveObserved", args, "observed", "hit", "none", discAcct, sAcct, exec, sExec, "none")
	} else {
		h.snapshotLiveState("ResolveObserved", args, "observed", "miss", "none", discAcct, sAcct, exec, "none", "none")
	}
}

func (h *accountCacheTraceHarness) BeginRefresh(key string) {
	h.t.Helper()
	if h.hasRefresh {
		h.t.Fatalf("BeginRefresh(%s) while another refresh is active", key)
	}
	scope := h.keyToScope[key]
	now := h.clock.Now().UTC()
	h.tracker.mu.Lock()
	entry, ok := h.tracker.entries[scope]
	if !ok || entry == nil || !entry.resetsAt.After(now) {
		h.tracker.mu.Unlock()
		h.t.Fatalf("BeginRefresh(%s) requires live entry", key)
	}
	read := h.tracker.quotaReadLocked(scope, entry)
	liveCount := 0
	for _, e := range h.tracker.entries {
		if e != nil && e.antigravitySubject != "" && e.resetsAt.After(now) {
			liveCount++
		}
	}
	h.tracker.mu.Unlock()

	h.hasRefresh = true
	h.refreshKey = key
	h.refreshRead = read
	if liveCount == 1 {
		h.refreshClosure = h.tracker.BeginAntigravityQuotaRefresh()
	} else {
		h.refreshClosure = nil
	}
	h.snapshotLiveState("BeginRefresh", map[string]any{"key": key}, "none", "none", "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) CompleteRefreshQuota(snapAcct string, inconclusive, snapFresh, clearLimit bool) {
	h.t.Helper()
	if !h.hasRefresh {
		h.t.Fatalf("CompleteRefreshQuota called with no active refresh")
	}
	h.clock.Advance(2 * time.Second)
	now := h.clock.Now().UTC()

	h.tracker.mu.Lock()
	liveBefore := h.tracker.entries[h.refreshRead.key]
	var verBefore uint64
	var limitedAt time.Time
	if liveBefore != nil {
		verBefore = liveBefore.version
		limitedAt = liveBefore.limitedAt
	}
	h.tracker.mu.Unlock()

	updatedAt := now.Add(-1 * time.Second)
	if !snapFresh {
		if !limitedAt.IsZero() {
			updatedAt = limitedAt.Add(-10 * time.Second)
		} else {
			updatedAt = now.Add(-10 * time.Minute)
		}
	}

	snapshot := AntigravityStatusSnapshot{
		IdentityInconclusive: inconclusive,
		quotaBySubject:       map[string]*orcaRateLimitSnapshot{},
	}
	if snapAcct != "none" {
		snapshot.quotaBySubject[formalSubject(snapAcct)] = makeQuotaSnapshotReading(now, updatedAt, clearLimit, true)
	}

	read := h.refreshRead
	rKey := h.refreshKey
	closure := h.refreshClosure
	h.hasRefresh = false
	h.refreshKey = ""
	h.refreshRead = antigravityQuotaRead{}
	h.refreshClosure = nil

	var applied bool
	if closure != nil {
		closure(snapshot)
		h.tracker.mu.Lock()
		liveAfter := h.tracker.entries[read.key]
		h.tracker.mu.Unlock()
		applied = (liveBefore != nil && liveAfter == nil) || (liveBefore != nil && liveAfter == liveBefore && liveAfter.version != verBefore)
	} else {
		applied = h.tracker.applyAntigravityQuota(read, snapshot)
	}

	h.tracker.mu.Lock()
	_, stillExists := h.tracker.entries[read.key]
	h.tracker.mu.Unlock()

	quality := "valid"
	if inconclusive {
		quality = "inconclusive"
	} else if !snapFresh {
		quality = "stale_or_invalid"
	}
	args := map[string]any{
		"snapAcct":     snapAcct,
		"inconclusive": inconclusive,
		"snapFresh":    snapFresh,
		"clearLimit":   clearLimit,
	}
	if !applied {
		h.snapshotLiveState("CompleteRefreshQuota", args, "refresh", "rejected", quality, snapAcct, "none", "none", "none", "none")
		return
	}
	res := "updated"
	if !stillExists {
		res = "cleared"
	}
	h.snapshotLiveState("CompleteRefreshQuota", args, "refresh", res, quality, snapAcct, formalKeyAcct(rKey), "none", "none", rKey)
}

func (h *accountCacheTraceHarness) CompleteRefreshLive(readingValid, clearLimit bool) {
	h.t.Helper()
	if !h.hasRefresh {
		h.t.Fatalf("CompleteRefreshLive called with no active refresh")
	}
	h.clock.Advance(2 * time.Second)
	now := h.clock.Now().UTC()

	read := h.refreshRead
	rKey := h.refreshKey
	h.hasRefresh = false
	h.refreshKey = ""
	h.refreshRead = antigravityQuotaRead{}
	h.refreshClosure = nil

	reading := makeQuotaSnapshotReading(now, now.Add(-1*time.Second), clearLimit, readingValid)
	applied := h.tracker.applyAntigravityLiveReading(read, reading)

	h.tracker.mu.Lock()
	_, stillExists := h.tracker.entries[read.key]
	h.tracker.mu.Unlock()

	quality := "valid"
	if !readingValid {
		quality = "stale_or_invalid"
	}
	args := map[string]any{
		"readingValid": readingValid,
		"clearLimit":   clearLimit,
	}
	if !applied {
		h.snapshotLiveState("CompleteRefreshLive", args, "refresh", "rejected", quality, "none", "none", "none", "none", "none")
		return
	}
	res := "updated"
	if !stillExists {
		res = "cleared"
	}
	h.snapshotLiveState("CompleteRefreshLive", args, "refresh", res, quality, "none", formalKeyAcct(rKey), "none", "none", rKey)
}

func (h *accountCacheTraceHarness) LkgSaveReady(acct, exec string) {
	h.t.Helper()
	diag := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		ExecutablePath: h.execPath(exec),
		Version:        formalLKGVersion,
		AccountKeyHash: formalAcctHash(acct),
		Models: []RuntimeModel{
			{ID: "gemini-3-pro", Label: "Gemini 3 Pro"},
		},
	}
	if !h.lkg.SaveFromDiagnostic(diag) {
		h.t.Fatalf("LkgSaveReady(%s, %s) expected SaveFromDiagnostic=true", acct, exec)
	}
	h.opCount++
	args := map[string]any{"acct": acct, "exec": exec}
	h.snapshotLiveState("LkgSaveReady", args, "lkg", "saved", "none", acct, acct, exec, exec, "none")
}

func (h *accountCacheTraceHarness) LkgSaveRejected(kind string) {
	h.t.Helper()
	diag := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		ExecutablePath: h.execE1,
		Version:        formalLKGVersion,
		AccountKeyHash: formalAcctHashA1,
		Models:         []RuntimeModel{{ID: "gemini-3-pro", Label: "Gemini 3 Pro"}},
	}
	switch kind {
	case "degraded":
		diag.authProbeDegraded = true
	case "inconclusive":
		diag.AccountIdentityInconclusive = true
	case "empty":
		diag.Models = nil
	case "stale":
		diag.Error = &DiagnosticError{Code: RuntimeErrorCodeCatalogStale, Message: "stale"}
	default:
		diag.Status = "error"
		diag.Models = nil
	}
	if h.lkg.SaveFromDiagnostic(diag) {
		h.t.Fatalf("LkgSaveRejected(%s) expected SaveFromDiagnostic=false", kind)
	}
	h.opCount++
	h.snapshotLiveState("LkgSaveRejected", nil, "lkg", "ignored", "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) LkgExpire() {
	h.t.Helper()
	h.clock.Advance(DefaultRuntimeCatalogLKGTTL + time.Hour)
	h.opCount++
	h.snapshotLiveState("LkgExpire", nil, "none", "none", "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) LkgInvalidate(viaAuthRequired bool) {
	h.t.Helper()
	if viaAuthRequired {
		_, used := h.lkg.ApplyFallback(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "authentication_required",
			ExecutablePath: h.execE1,
			Version:        formalLKGVersion,
		}, formalAcctHashA1)
		if used {
			h.t.Fatalf("authentication_required must never fall back to LKG")
		}
	} else {
		h.lkg.Invalidate("antigravity")
	}
	h.opCount++
	h.snapshotLiveState("LkgInvalidate", nil, "lkg", "cleared", "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) LkgLookupFallback(queryAcct, queryExec string) {
	h.t.Helper()
	diag := RuntimeDiagnostic{
		Type:              "antigravity",
		Status:            "error",
		ExecutablePath:    h.execPath(queryExec),
		Version:           formalLKGVersion,
		authProbeTimedOut: true,
		Error: &DiagnosticError{
			Code:    RuntimeErrorCodeCatalogTimeout,
			Message: "antigravity probe timed out",
		},
	}
	fallback, used := h.lkg.ApplyFallback(diag, formalAcctHash(queryAcct))
	h.opCount++
	args := map[string]any{"queryAcct": queryAcct, "queryExec": queryExec}
	if used {
		sAcct := decodeFormalAcct(fallback.AccountKeyHash)
		sExec := h.decodeExec(fallback.ExecutablePath)
		h.snapshotLiveState("LkgLookupFallback", args, "lkg", "hit", "none", queryAcct, sAcct, queryExec, sExec, "none")
	} else {
		h.snapshotLiveState("LkgLookupFallback", args, "lkg", "miss", "none", queryAcct, "none", queryExec, "none", "none")
	}
}

func (h *accountCacheTraceHarness) LkgRestartReload() {
	h.t.Helper()
	h.lkg = NewAntigravityLKGCacheWithClock(h.stateDir, DefaultRuntimeCatalogLKGTTL, h.clock.Now)
	h.opCount++
	sAcct, sExec := "none", "none"
	if entry, ok := h.lkg.Snapshot("antigravity"); ok && len(entry.Models) > 0 {
		sAcct = decodeFormalAcct(entry.Key.AccountKeyHash)
		sExec = h.decodeExec(entry.Key.CanonicalExecutable)
	}
	h.snapshotLiveState("LkgRestartReload", nil, "lkg", "reloaded", "none", "none", sAcct, "none", sExec, "none")
}

func (h *accountCacheTraceHarness) Quiescent() {
	h.t.Helper()
	if h.opActive || h.hasRefresh {
		h.t.Fatalf("Quiescent called while active (opActive=%v hasRefresh=%v)", h.opActive, h.hasRefresh)
	}
	h.snapshotLiveState(
		"Quiescent", nil,
		h.lastSurface, h.lastActionResult, h.lastRefreshQuality,
		h.lastQueryAcct, h.lastServedAcct,
		h.lastQueryExec, h.lastServedExec, h.lastMutatedKey,
	)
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
