//go:build formal_trace

package provider

import (
	"reflect"
	"time"
)

func (h *accountCacheTraceHarness) OpStart(key string) {
	h.t.Helper()
	if h.inFlight != nil {
		h.t.Fatalf("OpStart called while inFlight != nil")
	}
	// Real production generation capture at operation start.
	gen := h.tracker.Generation("antigravity")
	spec, pinned := h.buildSpecAndPinned(key, gen)
	h.inFlight = &formalInFlightOp{modelKey: key, spec: spec, pinned: pinned}
	h.recordNeutralStep("OpStart", map[string]any{"key": key})
}

func (h *accountCacheTraceHarness) OpFinishRecord429(ttl time.Duration) {
	h.t.Helper()
	if h.inFlight == nil {
		h.t.Fatalf("OpFinishRecord429 called with nil inFlight")
	}
	op := h.inFlight
	scope := h.keyToScope[op.modelKey]
	ev := h.make429Event(op.spec, op.pinned, false, false, ttl)
	before := h.captureTrackerSnap()
	_, active, applied := h.tracker.RecordIfGeneration(scope, ev, "antigravity", op.pinned.quotaGeneration)
	h.inFlight = nil
	after := h.captureTrackerSnap()
	h.recordCooldownWrite("OpFinishRecord429", nil, scope, active, applied, before, after)
}

func (h *accountCacheTraceHarness) OpFinishClear() {
	h.t.Helper()
	if h.inFlight == nil {
		h.t.Fatalf("OpFinishClear called with nil inFlight")
	}
	op := h.inFlight
	scope := h.keyToScope[op.modelKey]
	before := h.captureTrackerSnap()
	cleared := h.tracker.ClearIfGeneration(scope, "antigravity", op.pinned.quotaGeneration)
	h.inFlight = nil
	after := h.captureTrackerSnap()
	h.recordCooldownClear("OpFinishClear", nil, scope, cleared, before, after)
}

func (h *accountCacheTraceHarness) OpFinishAdoptOnly(baseCred, home, exec string, wrapper bool, superseded string) {
	h.t.Helper()
	if h.inFlight == nil {
		h.t.Fatalf("OpFinishAdoptOnly called with nil inFlight")
	}
	op := h.inFlight
	call := adoptObservedCall{
		runtime:                 "antigravity",
		baseScope:               h.baseScope(baseCred, home),
		executablePath:          h.execPath(exec),
		supersededDiscoveryHash: formalAcctHash(superseded),
		accountKeyHash:          op.pinned.accountKeyHash,
		accountEmail:            op.spec.AccountEmail,
		accountIdentityKnown:    true,
		wrapper:                 wrapper,
		expectedGen:             op.pinned.quotaGeneration,
	}
	if call.supersededDiscoveryHash == call.accountKeyHash {
		h.t.Fatalf("OpFinishAdoptOnly requires supersededDiscoveryHash != accountKeyHash (%q)", call.accountKeyHash)
	}

	before := h.captureTrackerSnap()
	applied := h.tracker.adoptObservedIdentityForExecutableWithWrapperIfGeneration(
		call.runtime,
		call.baseScope,
		call.executablePath,
		call.supersededDiscoveryHash,
		call.accountKeyHash,
		call.accountEmail,
		call.accountIdentityKnown,
		call.wrapper,
		call.expectedGen,
	)
	h.inFlight = nil
	after := h.captureTrackerSnap()
	args := map[string]any{"baseCred": baseCred, "home": home, "exec": exec, "wrapper": wrapper, "superseded": superseded}
	h.recordObservedAdoptOnly("OpFinishAdoptOnly", args, call, applied, before, after)
}

func (h *accountCacheTraceHarness) OpFinishAdoptAndRecord(baseCred, home, exec string, wrapper bool, superseded string, ttl time.Duration) {
	h.t.Helper()
	if h.inFlight == nil {
		h.t.Fatalf("OpFinishAdoptAndRecord called with nil inFlight")
	}
	op := h.inFlight
	call := adoptObservedCall{
		runtime:                 "antigravity",
		baseScope:               h.baseScope(baseCred, home),
		executablePath:          h.execPath(exec),
		supersededDiscoveryHash: formalAcctHash(superseded),
		accountKeyHash:          op.pinned.accountKeyHash,
		accountEmail:            op.spec.AccountEmail,
		accountIdentityKnown:    true,
		wrapper:                 wrapper,
		scopeKey:                h.mustScopeForKey(op.modelKey),
		expectedGen:             op.pinned.quotaGeneration,
	}
	if call.supersededDiscoveryHash == call.accountKeyHash {
		h.t.Fatalf("OpFinishAdoptAndRecord requires supersededDiscoveryHash != accountKeyHash (%q)", call.accountKeyHash)
	}

	// Production antigravity_identity.go:658 sets shouldAdoptObserved=true -> quotaSubject="".
	ev := h.make429Event(op.spec, op.pinned, true, wrapper, ttl)
	before := h.captureTrackerSnap()
	_, active, applied := h.tracker.adoptObservedAndRecordForExecutableWithWrapperIfGeneration(
		call.runtime,
		call.baseScope,
		call.executablePath,
		call.supersededDiscoveryHash,
		call.accountKeyHash,
		call.accountEmail,
		call.accountIdentityKnown,
		call.wrapper,
		call.scopeKey,
		ev,
		call.expectedGen,
	)
	h.inFlight = nil
	after := h.captureTrackerSnap()
	args := map[string]any{"baseCred": baseCred, "home": home, "exec": exec, "wrapper": wrapper, "superseded": superseded}
	h.recordObservedAdoptAndRecord("OpFinishAdoptAndRecord", args, call, active, applied, before, after)
}

func (h *accountCacheTraceHarness) DirectRecord429(key string, ttl time.Duration) {
	h.t.Helper()
	gen := h.tracker.Generation("antigravity")
	spec, pinned := h.buildSpecAndPinned(key, gen)
	ev := h.make429Event(spec, pinned, false, false, ttl)
	scope := h.keyToScope[key]
	before := h.captureTrackerSnap()
	_, active := h.tracker.Record(scope, ev)
	after := h.captureTrackerSnap()
	h.recordCooldownWrite("DirectRecord429", map[string]any{"key": key}, scope, active, true, before, after)
}

func (h *accountCacheTraceHarness) DirectClear(key string) {
	h.t.Helper()
	scope := h.keyToScope[key]
	before := h.captureTrackerSnap()
	cleared := h.tracker.Clear(scope)
	after := h.captureTrackerSnap()
	if !cleared {
		h.t.Fatalf("DirectClear(%s) expected entry to be cleared", key)
	}
	h.recordCooldownClear("DirectClear", map[string]any{"key": key}, scope, cleared, before, after)
}

func (h *accountCacheTraceHarness) DirectAdopt(key, home, exec string, wrapper bool, superseded string) {
	h.t.Helper()
	curGen := h.tracker.Generation("antigravity")
	spec, pinned := h.buildSpecAndPinned(key, curGen)
	call := adoptObservedCall{
		runtime:                 "antigravity",
		baseScope:               h.baseScopeForCred(pinned.credFingerprint, home),
		executablePath:          h.execPath(exec),
		supersededDiscoveryHash: formalAcctHash(superseded),
		accountKeyHash:          pinned.accountKeyHash,
		accountEmail:            spec.AccountEmail,
		accountIdentityKnown:    true,
		wrapper:                 wrapper,
		expectedGen:             curGen,
	}
	if call.supersededDiscoveryHash == call.accountKeyHash {
		h.t.Fatalf("DirectAdopt(%s) requires supersededDiscoveryHash != accountKeyHash (%q)", key, call.accountKeyHash)
	}

	before := h.captureTrackerSnap()
	applied := h.tracker.adoptObservedIdentityForExecutableWithWrapperIfGeneration(
		call.runtime,
		call.baseScope,
		call.executablePath,
		call.supersededDiscoveryHash,
		call.accountKeyHash,
		call.accountEmail,
		call.accountIdentityKnown,
		call.wrapper,
		call.expectedGen,
	)
	after := h.captureTrackerSnap()
	if !applied {
		h.t.Fatalf("DirectAdopt(%s) failed at gen %d", key, curGen)
	}
	args := map[string]any{"key": key, "home": home, "exec": exec, "wrapper": wrapper, "superseded": superseded}
	h.recordObservedAdoptOnly("DirectAdopt", args, call, applied, before, after)
}

func (h *accountCacheTraceHarness) ConfirmWrapper(baseCred, home, exec, acct string) {
	h.t.Helper()
	acctHash := formalAcctHash(acct)
	acctEmail := formalAcctEmail(acct)
	execPath := h.execPath(exec)
	pinned := pinnedOperationIdentity{
		baseScope:       h.baseScope(baseCred, home),
		accountKeyHash:  acctHash,
		quotaGeneration: h.tracker.Generation("antigravity"),
	}
	before := h.captureTrackerSnap()
	h.tracker.confirmWrapperIdentity(execPath, pinned, acctHash, acctEmail)
	after := h.captureTrackerSnap()
	args := map[string]any{"baseCred": baseCred, "home": home, "exec": exec, "acct": acct}
	h.recordConfirmWrapper(args, acctHash, execPath, before, after)
}

func (h *accountCacheTraceHarness) ClearRuntime() {
	h.t.Helper()
	before := h.captureTrackerSnap()
	h.tracker.ClearRuntime("antigravity")
	after := h.captureTrackerSnap()
	h.recordRuntimeInvalidation("ClearRuntime", nil, true, "none", "", before, after)
}

func (h *accountCacheTraceHarness) InvalidateOAuth() {
	h.t.Helper()
	before := h.captureTrackerSnap()
	h.tracker.InvalidateAntigravityOAuth()
	after := h.captureTrackerSnap()
	h.recordRuntimeInvalidation("InvalidateOAuth", nil, false, "none", "", before, after)
}

func (h *accountCacheTraceHarness) CredSwitch(prevCred, currCred string) {
	h.t.Helper()
	before := h.captureTrackerSnap()
	h.tracker.ClearRuntimeForCredentialSwitch("antigravity", formalCredValue(prevCred), formalCredValue(currCred))
	after := h.captureTrackerSnap()
	h.recordRuntimeInvalidation("CredSwitch", map[string]any{"prevCred": prevCred, "currCred": currCred}, false, "auth", currCred, before, after)
}

func (h *accountCacheTraceHarness) ClearExceptAccount(currAcct string) {
	h.t.Helper()
	before := h.captureTrackerSnap()
	h.tracker.ClearRuntimeExceptAccount("antigravity", formalAcctHash(currAcct))
	after := h.captureTrackerSnap()
	h.recordRuntimeInvalidation("ClearExceptAccount", map[string]any{"currAcct": currAcct}, false, "acct", currAcct, before, after)
}

func (h *accountCacheTraceHarness) ExpireCooldown(key string) {
	h.t.Helper()
	scope := h.keyToScope[key]
	before := h.captureTrackerSnap()
	target, ok := before.entries[scope]
	if !ok || !target.live {
		h.t.Fatalf("ExpireCooldown(%s) requires live entry", key)
	}
	for otherScope, otherEntry := range before.entries {
		if otherScope == scope {
			continue
		}
		if otherEntry.live && !otherEntry.resetsAt.After(target.resetsAt) {
			h.t.Fatalf("ExpireCooldown(%s) would also expire %s", key, h.scopeToKey[otherScope])
		}
	}

	h.clock.AdvanceTo(target.resetsAt)
	after := h.captureTrackerSnap()
	if after.entries[scope].live {
		h.t.Fatalf("ExpireCooldown(%s) did not transition entry to expired", key)
	}
	h.recordNeutralStep("ExpireCooldown", map[string]any{"key": key})
}

func (h *accountCacheTraceHarness) CheckActive(key string) {
	h.t.Helper()
	scope := h.keyToScope[key]
	before := h.captureTrackerSnap()
	cd, active := h.tracker.Active(scope)
	after := h.captureTrackerSnap()
	h.recordCooldownActiveCheck("CheckActive", map[string]any{"key": key}, scope, cd, active, before, after)
}

func (h *accountCacheTraceHarness) ConfirmObserved(discAcct string) {
	h.t.Helper()
	hash := formalAcctHash(discAcct)
	before := h.captureTrackerSnap()
	confirmed := h.tracker.ConfirmObservedAccount("antigravity", hash)
	conflict := h.tracker.HasConflictingObservedAccount("antigravity", hash)
	after := h.captureTrackerSnap()
	h.recordConfirmObserved(map[string]any{"discAcct": discAcct}, hash, confirmed, conflict, before, after)
}

func (h *accountCacheTraceHarness) ResolveObserved(baseCred, home, exec, discAcct string, fileWrapper bool) {
	h.t.Helper()
	baseScope := h.baseScope(baseCred, home)
	execPath := h.execPath(exec)
	discHash := formalAcctHash(discAcct)
	resolved, adopted, returnedGen := h.tracker.resolveObservedIdentityForExecutable(
		"antigravity",
		baseScope,
		execPath,
		discHash,
		fileWrapper,
	)
	after := h.captureTrackerSnap()
	args := map[string]any{
		"baseCred":    baseCred,
		"home":        home,
		"exec":        exec,
		"discAcct":    discAcct,
		"fileWrapper": fileWrapper,
	}
	h.recordResolveObserved(args, baseScope, execPath, discHash, resolved, adopted, returnedGen, after)
}

// BeginRefreshQuota ALWAYS invokes the real production
// BeginAntigravityQuotaRefresh() capturing the full multi-entry eligible set.
func (h *accountCacheTraceHarness) BeginRefreshQuota() {
	h.t.Helper()
	if h.pendingRefresh != nil {
		h.t.Fatalf("BeginRefreshQuota called while refresh already pending")
	}
	now := h.clock.Now().UTC()
	reads := make(map[string]antigravityQuotaRead, 2)
	h.tracker.mu.Lock()
	for _, lk := range formalLoginKeys {
		scope := h.keyToScope[lk]
		entry := h.tracker.entries[scope]
		if entry != nil && entry.antigravitySubject != "" && entry.resetsAt.After(now) {
			reads[lk] = h.tracker.quotaReadLocked(scope, entry)
		}
	}
	h.tracker.mu.Unlock()
	if len(reads) == 0 {
		h.t.Fatalf("BeginRefreshQuota requires at least one live subject-eligible login entry")
	}
	closure := h.tracker.BeginAntigravityQuotaRefresh()
	h.pendingRefresh = &formalPendingRefresh{mode: "quota", reads: reads, closure: closure}
	h.recordNeutralStep("BeginRefreshQuota", nil)
}

func (h *accountCacheTraceHarness) BeginRefreshLive(key string) {
	h.t.Helper()
	if h.pendingRefresh != nil {
		h.t.Fatalf("BeginRefreshLive(%s) called while refresh already pending", key)
	}
	if !formalIsLoginKey(key) {
		h.t.Fatalf("BeginRefreshLive requires login key, got %s", key)
	}
	scope := h.keyToScope[key]
	now := h.clock.Now().UTC()
	h.tracker.mu.Lock()
	entry := h.tracker.entries[scope]
	if entry == nil || !entry.resetsAt.After(now) {
		h.tracker.mu.Unlock()
		h.t.Fatalf("BeginRefreshLive(%s) requires live entry", key)
	}
	read := h.tracker.quotaReadLocked(scope, entry)
	h.tracker.mu.Unlock()
	h.pendingRefresh = &formalPendingRefresh{mode: "live", reads: map[string]antigravityQuotaRead{key: read}}
	h.recordNeutralStep("BeginRefreshLive", map[string]any{"key": key})
}

func (h *accountCacheTraceHarness) CompleteRefreshQuota(snapAccts string, inconclusive, snapFresh, clearLimit bool) {
	h.t.Helper()
	if h.pendingRefresh == nil || h.pendingRefresh.mode != "quota" {
		h.t.Fatalf("CompleteRefreshQuota called without pending quota refresh")
	}
	h.clock.Advance(2 * time.Second)
	now := h.clock.Now().UTC()
	before := h.captureTrackerSnap()

	var earliestLimited time.Time
	for _, lk := range formalLoginKeys {
		if be, ok := before.entries[h.keyToScope[lk]]; ok {
			if earliestLimited.IsZero() || be.limitedAt.Before(earliestLimited) {
				earliestLimited = be.limitedAt
			}
		}
	}

	updatedAt := now.Add(-1 * time.Second)
	if !snapFresh {
		if !earliestLimited.IsZero() {
			updatedAt = earliestLimited.Add(-10 * time.Second)
		} else {
			updatedAt = now.Add(-10 * time.Minute)
		}
	}
	snapshot := AntigravityStatusSnapshot{
		IdentityInconclusive: inconclusive,
		quotaBySubject:       map[string]*orcaRateLimitSnapshot{},
	}
	if snapAccts == "a1" || snapAccts == "both" {
		snapshot.quotaBySubject[formalSubjectA1] = makeQuotaSnapshotReading(now, updatedAt, clearLimit, true)
	}
	if snapAccts == "a2" || snapAccts == "both" {
		snapshot.quotaBySubject[formalSubjectA2] = makeQuotaSnapshotReading(now, updatedAt, clearLimit, true)
	}

	closure := h.pendingRefresh.closure
	h.pendingRefresh = nil
	closure(snapshot)

	after := h.captureTrackerSnap()
	args := map[string]any{
		"snapAccts":    snapAccts,
		"inconclusive": inconclusive,
		"snapFresh":    snapFresh,
		"clearLimit":   clearLimit,
	}
	h.recordQuotaRefreshComplete(args, snapshot, updatedAt, now, before, after)
}

func (h *accountCacheTraceHarness) CompleteRefreshLive(readingValid, clearLimit bool) {
	h.t.Helper()
	if h.pendingRefresh == nil || h.pendingRefresh.mode != "live" || len(h.pendingRefresh.reads) != 1 {
		h.t.Fatalf("CompleteRefreshLive called without pending live refresh")
	}
	h.clock.Advance(2 * time.Second)
	now := h.clock.Now().UTC()

	var read antigravityQuotaRead
	for _, r := range h.pendingRefresh.reads {
		read = r
	}
	h.pendingRefresh = nil

	before := h.captureTrackerSnap()
	// Drive real parseAntigravityCLIUsage + quotaDeadline + applyAntigravityLiveReading.
	raw := makeCLIUsageJSON(now, clearLimit, readingValid)
	reading, parsedOK := parseAntigravityCLIUsage(raw, now)
	deadlineOK := false
	if parsedOK && reading != nil {
		_, deadlineOK = reading.quotaDeadline(AntigravityQuotaBucketGemini, now)
	}
	if !parsedOK {
		reading = makeQuotaSnapshotReading(now, now.Add(-1*time.Second), clearLimit, false)
	}
	applied := h.tracker.applyAntigravityLiveReading(read, reading)
	after := h.captureTrackerSnap()

	args := map[string]any{"readingValid": readingValid, "clearLimit": clearLimit}
	h.recordLiveRefreshComplete(args, read, parsedOK && deadlineOK, applied, before, after)
}

func (h *accountCacheTraceHarness) LkgSaveReady(acct, exec string) {
	h.t.Helper()
	if h.pendingLkg != nil {
		h.t.Fatalf("LkgSaveReady called while ApplyFallback holds c.mu (pendingLkg != nil)")
	}
	modelID := formalLkgModelID(acct, exec)
	diag := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		ExecutablePath: h.execPath(exec),
		Version:        formalLKGVersion,
		AccountKeyHash: formalAcctHash(acct),
		Models: []RuntimeModel{{
			ID:                     modelID,
			Label:                  modelID,
			AllowedReasoningEffort: []string{"low", "high"},
		}},
	}
	saved := h.lkg.SaveFromDiagnostic(diag)
	after := h.captureLKGSnap()
	h.recordLkgSaveReady(map[string]any{"acct": acct, "exec": exec}, diag, saved, after)
}

func (h *accountCacheTraceHarness) LkgSaveRejected(kind string) {
	h.t.Helper()
	diag := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		ExecutablePath: h.execE1,
		Version:        formalLKGVersion,
		AccountKeyHash: formalAcctHashA1,
		Models:         []RuntimeModel{{ID: formalLkgModelID("a1", "e1"), Label: formalLkgModelID("a1", "e1")}},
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
	before := h.captureLKGSnap()
	saved := h.lkg.SaveFromDiagnostic(diag)
	after := h.captureLKGSnap()
	h.recordLkgSaveRejected(saved, before, after)
}

func (h *accountCacheTraceHarness) LkgExpire() {
	h.t.Helper()
	if h.pendingLkg != nil {
		h.t.Fatalf("LkgExpire called while ApplyFallback holds c.mu (pendingLkg != nil)")
	}
	h.clock.Advance(DefaultRuntimeCatalogLKGTTL + time.Hour)
	h.recordNeutralStep("LkgExpire", nil)
}

func (h *accountCacheTraceHarness) LkgInvalidate(viaAuthRequired bool) {
	h.t.Helper()
	if h.pendingLkg != nil {
		h.t.Fatalf("LkgInvalidate called while ApplyFallback holds c.mu (pendingLkg != nil)")
	}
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
	after := h.captureLKGSnap()
	h.recordLkgInvalidate(after)
}

// LkgLookupBegin drives real AntigravityLKGCache.ApplyFallback (step 1:
// acquires c.mu, executes lookupLocked, and builds the fallback diagnostic).
// On hit, ApplyFallback stays paused inside testAfterLookupLockedHook while
// still holding c.mu until LkgApplyFallbackComplete releases it; on miss,
// lookupLocked purges conflicts or expiry and releases c.mu immediately.
func (h *accountCacheTraceHarness) LkgLookupBegin(queryAcct, queryExec string) {
	h.t.Helper()
	if h.pendingLkg != nil {
		h.t.Fatalf("LkgLookupBegin called while pendingLkg != nil")
	}
	queryAcctHash := formalAcctHash(queryAcct)
	queryExecPath := h.execPath(queryExec)
	before := h.captureLKGSnap()

	enteredCh := make(chan formalPendingLkgHookSnap, 1)
	releaseCh := make(chan struct{})
	doneCh := make(chan formalPendingLkgResult, 1)
	h.lkg.setTestAfterLookupLockedHook(func(fallback RuntimeDiagnostic, lookupEntry, liveEntry RuntimeCatalogLKGEntry) {
		enteredCh <- formalPendingLkgHookSnap{
			builtFallback: fallback,
			lookupEntry:   cloneRuntimeCatalogLKGEntry(lookupEntry),
			liveMemEntry:  cloneRuntimeCatalogLKGEntry(liveEntry),
		}
		<-releaseCh
	})

	diag := RuntimeDiagnostic{
		Type:              "antigravity",
		Status:            "error",
		ExecutablePath:    queryExecPath,
		Version:           formalLKGVersion,
		authProbeTimedOut: true,
		Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
	}
	go func() {
		fb, used := h.lkg.ApplyFallback(diag, queryAcctHash)
		doneCh <- formalPendingLkgResult{fb: fb, used: used}
	}()

	args := map[string]any{"queryAcct": queryAcct, "queryExec": queryExec}
	select {
	case snap := <-enteredCh:
		if h.lkg.mu.TryLock() {
			h.lkg.mu.Unlock()
			h.t.Fatalf("LkgLookupBegin observed c.mu unlocked while paused after buildAntigravityLKGFallbackDiagnostic")
		}
		h.pendingLkg = &formalPendingLkgLookup{
			builtFallback: snap.builtFallback,
			lookupEntry:   snap.lookupEntry,
			liveMemEntry:  snap.liveMemEntry,
			releaseCh:     releaseCh,
			doneCh:        doneCh,
		}
		after := h.captureLKGSnap()
		h.recordLkgLookupBegin(args, queryAcctHash, queryExecPath, snap.builtFallback, snap.lookupEntry, true, before, after)
	case res := <-doneCh:
		h.lkg.setTestAfterLookupLockedHook(nil)
		if res.used {
			h.t.Fatalf("LkgLookupBegin received ApplyFallback used=true without hitting locked hook")
		}
		after := h.captureLKGSnap()
		h.recordLkgLookupBegin(args, queryAcctHash, queryExecPath, RuntimeDiagnostic{}, RuntimeCatalogLKGEntry{}, false, before, after)
	}
}

// LkgApplyFallbackComplete unblocks the live ApplyFallback goroutine so it
// releases c.mu and returns the stale-ready fallback diagnostic constructed
// under c.mu.
func (h *accountCacheTraceHarness) LkgApplyFallbackComplete() {
	h.t.Helper()
	if h.pendingLkg == nil {
		h.t.Fatalf("LkgApplyFallbackComplete called with nil pendingLkg")
	}
	pending := h.pendingLkg
	h.pendingLkg = nil
	close(pending.releaseCh)
	res := <-pending.doneCh
	h.lkg.setTestAfterLookupLockedHook(nil)

	after := h.captureLKGSnap()
	h.recordLkgApplyFallbackComplete(pending.builtFallback, pending.lookupEntry, res.fb, res.used, after)
}

func (h *accountCacheTraceHarness) LkgRestartReload() {
	h.t.Helper()
	if h.pendingLkg != nil {
		h.t.Fatalf("LkgRestartReload called while ApplyFallback holds c.mu (pendingLkg != nil)")
	}
	h.lkg = NewAntigravityLKGCacheWithClock(h.stateDir, DefaultRuntimeCatalogLKGTTL, h.clock.Now)
	after := h.captureLKGSnap()
	h.recordLkgRestartReload(after)
}

func (h *accountCacheTraceHarness) Quiescent() {
	h.t.Helper()
	if h.inFlight != nil || h.pendingRefresh != nil || h.pendingLkg != nil {
		h.t.Fatalf("Quiescent called while active")
	}
	h.recordNeutralStep("Quiescent", nil)
}

func (h *accountCacheTraceHarness) recordRuntimeInvalidation(
	action string,
	args map[string]any,
	expectClearGenBump bool,
	expectLinKind, expectLinTarget string,
	before, after trackerLiveSnap,
) {
	h.t.Helper()
	if after.gen != before.gen+1 {
		h.t.Fatalf("%s expected gen=%d got %d", action, before.gen+1, after.gen)
	}
	qAcct := "none"
	if expectClearGenBump {
		if after.lastClearGen != after.gen || len(after.entries) != 0 || after.hasObs || after.hasLin {
			h.t.Fatalf("%s did not fully clear runtime state", action)
		}
	} else {
		if after.lastClearGen != before.lastClearGen {
			h.t.Fatalf("%s unexpectedly changed lastClearGen from %d to %d", action, before.lastClearGen, after.lastClearGen)
		}
	}
	switch expectLinKind {
	case "none":
		if after.hasObs || after.hasLin {
			h.t.Fatalf("%s left obs=%v or lin=%v", action, after.hasObs, after.hasLin)
		}
		for scope := range after.entries {
			if !antigravityLoginQuota(scope) {
				h.t.Fatalf("%s left legacy cooldown scope %s", action, scope)
			}
		}
	case "auth":
		wantTag := antigravityAuthTag(formalCredValue(expectLinTarget))
		if !after.hasLin || after.lin.authTag != wantTag || after.lin.toGen != after.gen {
			h.t.Fatalf("%s switch lineage mismatch: got %+v want authTag=%s toGen=%d", action, after.lin, wantTag, after.gen)
		}
	case "acct":
		wantTag := antigravityAcctTag(formalAcctHash(expectLinTarget))
		if !after.hasLin || after.lin.acctTag != wantTag || after.lin.toGen != after.gen {
			h.t.Fatalf("%s switch lineage mismatch: got %+v want acctTag=%s toGen=%d", action, after.lin, wantTag, after.gen)
		}
		// Derive lastQueryAcct strictly from live tracker.switchLineages["antigravity"].acctTag.
		qAcct = h.decodeAcctTag(after.lin.acctTag)
	}
	h.emitStep(action, args, "cooldown", "cleared", "none", qAcct, "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) recordConfirmWrapper(
	args map[string]any,
	acctHash, execPath string,
	before, after trackerLiveSnap,
) {
	h.t.Helper()
	if acctHash == "" || execPath == "" {
		h.t.Fatalf("ConfirmWrapper missing required production call inputs acctHash=%q execPath=%q", acctHash, execPath)
	}
	if after.gen != before.gen || !after.hasObs || !after.obs.confirmed || !after.obs.wrapper {
		h.t.Fatalf("ConfirmWrapper did not persist confirmed wrapper obs=%+v", after.obs)
	}
	if after.obs.accountKeyHash != acctHash || after.obs.executablePath != execPath {
		h.t.Fatalf("ConfirmWrapper live obs mismatch: %+v", after.obs)
	}
	sAcct := decodeFormalDiscHash(after.obs.accountKeyHash)
	if h.decodeEmail(after.obs.accountEmail) != sAcct {
		h.t.Fatalf("ConfirmWrapper live obs email %q disagrees with accountKeyHash %q", after.obs.accountEmail, after.obs.accountKeyHash)
	}
	qAcct := decodeFormalDiscHash(acctHash)
	qExec := h.decodeExec(execPath)
	sExec := h.decodeExec(after.obs.executablePath)
	if qAcct != sAcct || qExec != sExec {
		h.t.Fatalf("ConfirmWrapper query (%s,%s) disagrees with live obs (%s,%s)", qAcct, qExec, sAcct, sExec)
	}
	h.emitStep("ConfirmWrapper", args, "observed", "confirmed", "none", qAcct, sAcct, "none", "none", qExec, sExec, "none")
}

func (h *accountCacheTraceHarness) recordConfirmObserved(
	args map[string]any,
	discHash string,
	confirmed, conflict bool,
	before, after trackerLiveSnap,
) {
	h.t.Helper()
	if discHash == "" {
		h.t.Fatalf("ConfirmObserved requires non-empty discHash")
	}
	if confirmed == conflict || !after.hasObs {
		h.t.Fatalf("ConfirmObserved invariant broken: confirmed=%v conflict=%v hasObs=%v", confirmed, conflict, after.hasObs)
	}
	if after.obs.confirmed != (confirmed || before.obs.confirmed) {
		h.t.Fatalf("ConfirmObserved live obs.confirmed=%v contradicts confirmed=%v before=%v", after.obs.confirmed, confirmed, before.obs.confirmed)
	}
	qAcct := decodeFormalDiscHash(discHash)
	if qAcct == "none" {
		h.t.Fatalf("ConfirmObserved unrecognized discHash %q", discHash)
	}
	sAcct := decodeFormalDiscHash(after.obs.accountKeyHash)
	sExec := h.decodeExec(after.obs.executablePath)
	result := "conflict"
	if confirmed {
		if sAcct != qAcct {
			h.t.Fatalf("ConfirmObserved confirmed=true but obs acct %s != query %s", sAcct, qAcct)
		}
		result = "confirmed"
	} else if sAcct == qAcct {
		h.t.Fatalf("ConfirmObserved conflict=true but obs acct %s == query %s", sAcct, qAcct)
	}
	h.emitStep("ConfirmObserved", args, "observed", result, "none", qAcct, sAcct, "none", "none", "none", sExec, "none")
}

func (h *accountCacheTraceHarness) recordResolveObserved(
	args map[string]any,
	baseScope, execPath, discHash string,
	resolved observedAccountIdentity,
	adopted bool,
	returnedGen uint64,
	after trackerLiveSnap,
) {
	h.t.Helper()
	if baseScope == "" || execPath == "" {
		h.t.Fatalf("ResolveObserved requires non-empty baseScope and execPath")
	}
	if returnedGen != after.gen {
		h.t.Fatalf("ResolveObserved returned gen=%d live gen=%d", returnedGen, after.gen)
	}
	qCred := decodeFormalCredFromScope(baseScope)
	qHome := h.decodeHomeFromScope(baseScope)
	qExec := h.decodeExec(execPath)
	qAcct := decodeFormalDiscHash(discHash)
	if qCred == "none" || qHome == "none" || qExec == "none" {
		h.t.Fatalf("ResolveObserved failed to decode live query inputs cred=%s home=%s exec=%s", qCred, qHome, qExec)
	}
	sAcct := decodeFormalDiscHash(resolved.accountKeyHash)
	if adopted {
		if !after.hasObs || resolved.accountKeyHash != after.obs.accountKeyHash || resolved.executablePath != after.obs.executablePath {
			h.t.Fatalf("ResolveObserved adopted=true returned %+v mismatches live obs %+v", resolved, after.obs)
		}
		sExec := h.decodeExec(resolved.executablePath)
		h.emitStep("ResolveObserved", args, "observed", "hit", "none", qAcct, sAcct, qCred, qHome, qExec, sExec, "none")
		return
	}
	if resolved.accountKeyHash != discHash || resolved.executablePath != "" {
		h.t.Fatalf("ResolveObserved adopted=false returned unexpected %+v", resolved)
	}
	h.emitStep("ResolveObserved", args, "observed", "miss", "none", qAcct, sAcct, qCred, qHome, qExec, "none", "none")
}

func (h *accountCacheTraceHarness) recordQuotaRefreshComplete(
	args map[string]any,
	snapshot AntigravityStatusSnapshot,
	snapshotUpdatedAt, now time.Time,
	before, after trackerLiveSnap,
) {
	h.t.Helper()
	var earliestLimited time.Time
	for _, lk := range formalLoginKeys {
		if be, ok := before.entries[h.keyToScope[lk]]; ok {
			if earliestLimited.IsZero() || be.limitedAt.Before(earliestLimited) {
				earliestLimited = be.limitedAt
			}
		}
	}
	for subj, reading := range snapshot.quotaBySubject {
		if reading == nil || reading.UpdatedAt != snapshotUpdatedAt.UTC().UnixMilli() {
			h.t.Fatalf("CompleteRefreshQuota snapshot[%s] UpdatedAt mismatch", subj)
		}
	}
	isFresh := !snapshotUpdatedAt.After(now) &&
		now.Sub(snapshotUpdatedAt) < antigravityQuotaFreshness &&
		(earliestLimited.IsZero() || snapshotUpdatedAt.After(earliestLimited))
	quality := "valid"
	if snapshot.IdentityInconclusive {
		quality = "inconclusive"
	} else if !isFresh {
		quality = "stale_or_invalid"
	}

	_, hasA1 := snapshot.quotaBySubject[formalSubjectA1]
	_, hasA2 := snapshot.quotaBySubject[formalSubjectA2]
	qAcct := "none"
	if hasA1 && !hasA2 {
		qAcct = "a1"
	} else if hasA2 && !hasA1 {
		qAcct = "a2"
	}

	mutated, removed := diffTrackerEntries(before, after)
	for _, s := range removed {
		if !antigravityLoginQuota(s) {
			h.t.Fatalf("CompleteRefreshQuota unexpectedly removed legacy scope %s", s)
		}
	}
	for _, s := range mutated {
		if !antigravityLoginQuota(s) {
			h.t.Fatalf("CompleteRefreshQuota unexpectedly mutated legacy scope %s", s)
		}
		be, existed := before.entries[s]
		ae := after.entries[s]
		if !existed || ae.ptr != be.ptr || ae.version != be.version+1 || ae.verifiedAt.IsZero() {
			h.t.Fatalf("CompleteRefreshQuota mutated %s without valid version/verifiedAt update", s)
		}
	}
	if len(removed) > 0 && len(mutated) > 0 {
		h.t.Fatalf("CompleteRefreshQuota produced mixed cleared=%v and updated=%v", removed, mutated)
	}

	result := "rejected"
	var appliedScopes []string
	switch {
	case len(removed) > 0:
		result = "cleared"
		appliedScopes = removed
	case len(mutated) > 0:
		result = "updated"
		appliedScopes = mutated
	}
	mutKey, sAcct := "none", "none"
	if len(appliedScopes) == 1 {
		scope := appliedScopes[0]
		mutKey = h.mustKeyForScope(scope)
		sAcct = h.decodeEmail(before.entries[scope].email)
		if sAcct != h.decodeScopeAcct(scope) {
			h.t.Fatalf("CompleteRefreshQuota live entry email %s mismatches scope acct %s", sAcct, h.decodeScopeAcct(scope))
		}
	}
	h.emitStep("CompleteRefreshQuota", args, "refresh", result, quality, qAcct, sAcct, "none", "none", "none", "none", mutKey)
}

func (h *accountCacheTraceHarness) recordLiveRefreshComplete(
	args map[string]any,
	read antigravityQuotaRead,
	readingValid, applied bool,
	before, after trackerLiveSnap,
) {
	h.t.Helper()
	quality := "valid"
	if !readingValid {
		quality = "stale_or_invalid"
	}
	mutated, removed := diffTrackerEntries(before, after)
	if !applied {
		if len(mutated) != 0 || len(removed) != 0 {
			h.t.Fatalf("CompleteRefreshLive applied=false but live diff mutated=%v removed=%v", mutated, removed)
		}
		h.emitStep("CompleteRefreshLive", args, "refresh", "rejected", quality, "none", "none", "none", "none", "none", "none", "none")
		return
	}
	if !readingValid {
		h.t.Fatalf("CompleteRefreshLive applied=true despite readingValid=false")
	}
	var result string
	switch {
	case len(removed) == 1 && removed[0] == read.key && len(mutated) == 0:
		result = "cleared"
	case len(mutated) == 1 && mutated[0] == read.key && len(removed) == 0:
		be := before.entries[read.key]
		ae := after.entries[read.key]
		if ae.ptr != be.ptr || ae.version != be.version+1 || ae.verifiedAt.IsZero() {
			h.t.Fatalf("CompleteRefreshLive updated %s without expected version/verifiedAt bump", read.key)
		}
		result = "updated"
	default:
		h.t.Fatalf("CompleteRefreshLive applied=true live diff mismatch mutated=%v removed=%v want %s", mutated, removed, read.key)
	}
	mutKey := h.mustKeyForScope(read.key)
	sAcct := h.decodeEmail(before.entries[read.key].email)
	if sAcct != h.decodeScopeAcct(read.key) {
		h.t.Fatalf("CompleteRefreshLive entry email %s mismatches scope acct %s", sAcct, h.decodeScopeAcct(read.key))
	}
	h.emitStep("CompleteRefreshLive", args, "refresh", result, quality, "none", sAcct, "none", "none", "none", "none", mutKey)
}

func (h *accountCacheTraceHarness) recordLkgSaveReady(args map[string]any, diag RuntimeDiagnostic, saved bool, after lkgLiveSnap) {
	h.t.Helper()
	if !saved || !after.hasMem || !after.hasDisk {
		h.t.Fatalf("LkgSaveReady expected saved=true with mem+disk entry, got saved=%v hasMem=%v hasDisk=%v", saved, after.hasMem, after.hasDisk)
	}
	if !lkgEntryEqual(after.mem, after.disk) || after.mem.Key.AccountKeyHash != diag.AccountKeyHash || after.mem.Key.CanonicalExecutable != diag.ExecutablePath {
		h.t.Fatalf("LkgSaveReady mem/disk mismatch: mem=%+v disk=%+v diag=%+v", after.mem.Key, after.disk.Key, diag)
	}
	qAcct := decodeFormalDiscHash(diag.AccountKeyHash)
	qExec := h.decodeExec(diag.ExecutablePath)
	sAcct := decodeFormalDiscHash(after.mem.Key.AccountKeyHash)
	sExec := h.decodeExec(after.mem.Key.CanonicalExecutable)
	wantModel := formalLkgModelID(sAcct, sExec)
	if len(after.mem.Models) != 1 || after.mem.Models[0].ID != wantModel {
		h.t.Fatalf("LkgSaveReady persisted models=%+v want model=%q", after.mem.Models, wantModel)
	}
	h.emitStep("LkgSaveReady", args, "lkg", "saved", "none", qAcct, sAcct, "none", "none", qExec, sExec, "none")
}

func (h *accountCacheTraceHarness) recordLkgSaveRejected(saved bool, before, after lkgLiveSnap) {
	h.t.Helper()
	if saved || !lkgSnapEqual(before, after) {
		h.t.Fatalf("LkgSaveRejected expected saved=false and unchanged LKG state")
	}
	h.emitStep("LkgSaveRejected", nil, "lkg", "ignored", "none", "none", "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) recordLkgInvalidate(after lkgLiveSnap) {
	h.t.Helper()
	if after.hasMem || after.hasDisk {
		h.t.Fatalf("LkgInvalidate left live entry hasMem=%v hasDisk=%v", after.hasMem, after.hasDisk)
	}
	h.emitStep("LkgInvalidate", nil, "lkg", "cleared", "none", "none", "none", "none", "none", "none", "none", "none")
}

func (h *accountCacheTraceHarness) recordLkgLookupBegin(
	args map[string]any,
	queryAcctHash, queryExecPath string,
	builtFallback RuntimeDiagnostic,
	entry RuntimeCatalogLKGEntry,
	ok bool,
	before, after lkgLiveSnap,
) {
	h.t.Helper()
	qAcct := decodeFormalDiscHash(queryAcctHash)
	qExec := h.decodeExec(queryExecPath)
	if ok {
		if !after.hasMem || !lkgEntryEqual(entry, after.mem) {
			h.t.Fatalf("LkgLookupBegin ok=true returned entry %+v mismatches independent live mem %+v", entry, after.mem)
		}
		if builtFallback.Status != "ready" || builtFallback.AccountKeyHash != after.mem.Key.AccountKeyHash ||
			!builtFallback.AccountObservationCached || !builtFallback.authProbeDegraded ||
			builtFallback.Error == nil || builtFallback.Error.Code != RuntimeErrorCodeCatalogStale ||
			!reflect.DeepEqual(builtFallback.Models, after.mem.Models) {
			h.t.Fatalf("LkgLookupBegin hook observed unbuilt or mismatched fallback under c.mu: %+v vs mem %+v", builtFallback, after.mem)
		}
		sAcct := decodeFormalDiscHash(builtFallback.AccountKeyHash)
		sExec := h.decodeExec(builtFallback.ExecutablePath)
		wantModel := formalLkgModelID(sAcct, sExec)
		if len(builtFallback.Models) != 1 || builtFallback.Models[0].ID != wantModel {
			h.t.Fatalf("LkgLookupBegin ok=true built fallback models=%+v want model=%q", builtFallback.Models, wantModel)
		}
		h.emitStep("LkgLookupBegin", args, "lkg", "hit", "none", qAcct, sAcct, "none", "none", qExec, sExec, "none")
		return
	}
	if entry.Key != (RuntimeCatalogLKGKey{}) || after.hasMem {
		h.t.Fatalf("LkgLookupBegin ok=false returned key=%+v or left mem=%v", entry.Key, after.hasMem)
	}
	if before.hasMem && after.hasDisk {
		h.t.Fatalf("LkgLookupBegin conflict/expiry failed to purge disk entry")
	}
	if !before.hasMem && !lkgSnapEqual(before, after) {
		h.t.Fatalf("LkgLookupBegin empty-mem miss unexpectedly changed disk state")
	}
	h.emitStep("LkgLookupBegin", args, "lkg", "miss", "none", qAcct, "none", "none", "none", qExec, "none", "none")
}

func (h *accountCacheTraceHarness) recordLkgApplyFallbackComplete(
	builtFallback RuntimeDiagnostic,
	copied RuntimeCatalogLKGEntry,
	fb RuntimeDiagnostic,
	used bool,
	after lkgLiveSnap,
) {
	h.t.Helper()
	if !used || fb.Status != "ready" || fb.AccountKeyHash != copied.Key.AccountKeyHash ||
		!fb.AccountObservationCached || !fb.authProbeDegraded ||
		fb.Error == nil || fb.Error.Code != RuntimeErrorCodeCatalogStale ||
		!reflect.DeepEqual(fb, builtFallback) {
		h.t.Fatalf("ApplyFallback live cross-check mismatch: used=%v fb=%+v built=%+v", used, fb, builtFallback)
	}
	if !after.hasMem || after.memExpired || !lkgEntryEqual(after.mem, copied) {
		h.t.Fatalf("LkgApplyFallbackComplete expected live matching LKG entry %+v, got hasMem=%v expired=%v entry=%+v",
			copied, after.hasMem, after.memExpired, after.mem)
	}
	servedAcct := decodeFormalDiscHash(fb.AccountKeyHash)
	servedExec := h.decodeExec(fb.ExecutablePath)
	wantModel := formalLkgModelID(servedAcct, servedExec)
	if !reflect.DeepEqual(fb.Models, copied.Models) || !reflect.DeepEqual(fb.Models, after.mem.Models) ||
		len(fb.Models) != 1 || fb.Models[0].ID != wantModel {
		h.t.Fatalf("LkgApplyFallbackComplete served models=%+v mismatch copied=%+v live=%+v want=%q",
			fb.Models, copied.Models, after.mem.Models, wantModel)
	}
	h.emitStep("LkgApplyFallbackComplete", nil, "lkg", "served_current", "none", servedAcct, servedAcct, "none", "none", servedExec, servedExec, "none")
}

func (h *accountCacheTraceHarness) recordLkgRestartReload(after lkgLiveSnap) {
	h.t.Helper()
	wantMem := after.hasDisk && !after.diskExpired
	if after.hasMem != wantMem {
		h.t.Fatalf("LkgRestartReload hasMem=%v want %v (hasDisk=%v diskExpired=%v)", after.hasMem, wantMem, after.hasDisk, after.diskExpired)
	}
	sAcct, sExec := "none", "none"
	if after.hasMem {
		if !lkgEntryEqual(after.mem, after.disk) {
			h.t.Fatalf("LkgRestartReload mem entry %+v mismatches disk entry %+v", after.mem, after.disk)
		}
		sAcct = decodeFormalDiscHash(after.mem.Key.AccountKeyHash)
		sExec = h.decodeExec(after.mem.Key.CanonicalExecutable)
		wantModel := formalLkgModelID(sAcct, sExec)
		if len(after.mem.Models) != 1 || after.mem.Models[0].ID != wantModel {
			h.t.Fatalf("LkgRestartReload reloaded models=%+v want=%q", after.mem.Models, wantModel)
		}
	}
	h.emitStep("LkgRestartReload", nil, "lkg", "reloaded", "none", "none", sAcct, "none", "none", "none", sExec, "none")
}
