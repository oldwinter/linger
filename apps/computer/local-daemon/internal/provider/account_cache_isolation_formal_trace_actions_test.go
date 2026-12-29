//go:build formal_trace

package provider

import "time"

func (h *accountCacheTraceHarness) OpStart(key string) {
	h.t.Helper()
	if h.inFlight != nil {
		h.t.Fatalf("OpStart called while inFlight != nil")
	}
	// Real production generation capture at operation start.
	gen := h.tracker.Generation("antigravity")
	spec, pinned := h.buildSpecAndPinned(key, gen)
	h.inFlight = &formalInFlightOp{modelKey: key, spec: spec, pinned: pinned}
	h.snapshotLiveState("OpStart", map[string]any{"key": key}, emptyWitness())
}

func (h *accountCacheTraceHarness) OpFinishRecord429(ttl time.Duration) {
	h.t.Helper()
	if h.inFlight == nil {
		h.t.Fatalf("OpFinishRecord429 called with nil inFlight")
	}
	op := h.inFlight
	scope := h.keyToScope[op.modelKey]
	ev := h.make429Event(op.spec, op.pinned, false, false, ttl)
	_, active, applied := h.tracker.RecordIfGeneration(scope, ev, "antigravity", op.pinned.quotaGeneration)
	h.inFlight = nil

	// Verify return value matches live tracker state (fail on any divergence).
	_, isActiveNow := h.tracker.Active(scope)
	if applied && !isActiveNow {
		h.t.Fatalf("RecordIfGeneration(%s) returned applied=true but Active=false", op.modelKey)
	}
	if applied && active.AccountEmail != ev.AccountEmail {
		h.t.Fatalf("RecordIfGeneration(%s) email mismatch: got %q want %q", op.modelKey, active.AccountEmail, ev.AccountEmail)
	}
	w := emptyWitness()
	w.surface = "cooldown"
	w.qAcct = formalKeyAcct(op.modelKey)
	if applied {
		w.result = "applied"
		w.sAcct = w.qAcct
		w.mutKey = op.modelKey
	} else {
		w.result = "rejected"
	}
	h.snapshotLiveState("OpFinishRecord429", nil, w)
}

func (h *accountCacheTraceHarness) OpFinishClear() {
	h.t.Helper()
	if h.inFlight == nil {
		h.t.Fatalf("OpFinishClear called with nil inFlight")
	}
	op := h.inFlight
	scope := h.keyToScope[op.modelKey]
	cleared := h.tracker.ClearIfGeneration(scope, "antigravity", op.pinned.quotaGeneration)
	h.inFlight = nil

	h.tracker.mu.Lock()
	_, stillPresent := h.tracker.entries[scope]
	h.tracker.mu.Unlock()
	if cleared && stillPresent {
		h.t.Fatalf("ClearIfGeneration(%s) returned true but entry still present", op.modelKey)
	}
	w := emptyWitness()
	w.surface = "cooldown"
	w.qAcct = formalKeyAcct(op.modelKey)
	if cleared {
		w.result = "cleared"
		w.mutKey = op.modelKey
	} else {
		w.result = "rejected"
	}
	h.snapshotLiveState("OpFinishClear", nil, w)
}

func (h *accountCacheTraceHarness) OpFinishAdoptOnly(baseCred, home, exec string, wrapper bool, superseded string) {
	h.t.Helper()
	if h.inFlight == nil {
		h.t.Fatalf("OpFinishAdoptOnly called with nil inFlight")
	}
	op := h.inFlight
	acct := formalKeyAcct(op.modelKey)
	applied := h.tracker.adoptObservedIdentityForExecutableWithWrapperIfGeneration(
		"antigravity",
		h.baseScope(baseCred, home),
		h.execPath(exec),
		formalAcctHash(superseded),
		formalAcctHash(acct),
		formalAcctEmail(acct),
		true,
		wrapper,
		op.pinned.quotaGeneration,
	)
	h.inFlight = nil

	h.tracker.mu.Lock()
	obs, hasObs := h.tracker.observedIdentities["antigravity"]
	h.tracker.mu.Unlock()
	if applied && (!hasObs || obs.accountKeyHash != formalAcctHash(acct)) {
		h.t.Fatalf("adoptObservedIdentity returned true but live obs=%+v", obs)
	}
	w := emptyWitness()
	w.surface = "observed"
	w.qAcct = superseded
	w.qExec = exec
	if applied {
		w.result = "applied"
		w.sAcct = decodeFormalDiscHash(obs.accountKeyHash)
		w.sExec = h.decodeExec(obs.executablePath)
	} else {
		w.result = "rejected"
	}
	args := map[string]any{"baseCred": baseCred, "home": home, "exec": exec, "wrapper": wrapper, "superseded": superseded}
	h.snapshotLiveState("OpFinishAdoptOnly", args, w)
}

func (h *accountCacheTraceHarness) OpFinishAdoptAndRecord(baseCred, home, exec string, wrapper bool, superseded string, ttl time.Duration) {
	h.t.Helper()
	if h.inFlight == nil {
		h.t.Fatalf("OpFinishAdoptAndRecord called with nil inFlight")
	}
	op := h.inFlight
	acct := formalKeyAcct(op.modelKey)
	scope := h.keyToScope[op.modelKey]
	genBefore := h.tracker.Generation("antigravity")
	// Production antigravity_identity.go:658 sets shouldAdoptObserved=true -> quotaSubject="".
	ev := h.make429Event(op.spec, op.pinned, true, wrapper, ttl)
	_, _, applied := h.tracker.adoptObservedAndRecordForExecutableWithWrapperIfGeneration(
		"antigravity",
		h.baseScope(baseCred, home),
		h.execPath(exec),
		formalAcctHash(superseded),
		formalAcctHash(acct),
		formalAcctEmail(acct),
		true,
		wrapper,
		scope,
		ev,
		op.pinned.quotaGeneration,
	)
	genAfter := h.tracker.Generation("antigravity")
	h.inFlight = nil

	_, isActiveNow := h.tracker.Active(scope)
	if applied && !isActiveNow {
		h.t.Fatalf("adoptObservedAndRecord(%s) returned applied=true but Active=false", op.modelKey)
	}
	w := emptyWitness()
	w.surface = "cooldown"
	w.qAcct = acct
	w.qExec = exec
	if applied {
		w.result = "applied"
		w.sAcct = acct
		w.mutKey = op.modelKey
		if genAfter > genBefore {
			h.tracker.mu.Lock()
			obs := h.tracker.observedIdentities["antigravity"]
			h.tracker.mu.Unlock()
			w.sExec = h.decodeExec(obs.executablePath)
		}
	} else {
		w.result = "rejected"
	}
	args := map[string]any{"baseCred": baseCred, "home": home, "exec": exec, "wrapper": wrapper, "superseded": superseded}
	h.snapshotLiveState("OpFinishAdoptAndRecord", args, w)
}

func (h *accountCacheTraceHarness) DirectRecord429(key string, ttl time.Duration) {
	h.t.Helper()
	gen := h.tracker.Generation("antigravity")
	spec, pinned := h.buildSpecAndPinned(key, gen)
	ev := h.make429Event(spec, pinned, false, false, ttl)
	scope := h.keyToScope[key]
	h.tracker.Record(scope, ev)
	if _, active := h.tracker.Active(scope); !active {
		h.t.Fatalf("Record(%s) did not activate live cooldown", key)
	}
	w := emptyWitness()
	w.surface = "cooldown"
	w.result = "applied"
	w.qAcct = formalKeyAcct(key)
	w.sAcct = w.qAcct
	w.mutKey = key
	h.snapshotLiveState("DirectRecord429", map[string]any{"key": key}, w)
}

func (h *accountCacheTraceHarness) DirectClear(key string) {
	h.t.Helper()
	scope := h.keyToScope[key]
	cleared := h.tracker.Clear(scope)
	if !cleared {
		h.t.Fatalf("DirectClear(%s) expected entry to be cleared", key)
	}
	w := emptyWitness()
	w.surface = "cooldown"
	w.result = "cleared"
	w.qAcct = formalKeyAcct(key)
	w.mutKey = key
	h.snapshotLiveState("DirectClear", map[string]any{"key": key}, w)
}

func (h *accountCacheTraceHarness) DirectAdopt(key, home, exec string, wrapper bool, superseded string) {
	h.t.Helper()
	acct := formalKeyAcct(key)
	cred := formalKeyAuth(key)
	curGen := h.tracker.Generation("antigravity")
	applied := h.tracker.adoptObservedIdentityForExecutableWithWrapperIfGeneration(
		"antigravity",
		h.baseScope(cred, home),
		h.execPath(exec),
		formalAcctHash(superseded),
		formalAcctHash(acct),
		formalAcctEmail(acct),
		true,
		wrapper,
		curGen,
	)
	if !applied {
		h.t.Fatalf("DirectAdopt(%s) failed at gen %d", key, curGen)
	}
	h.tracker.mu.Lock()
	obs := h.tracker.observedIdentities["antigravity"]
	h.tracker.mu.Unlock()
	w := emptyWitness()
	w.surface = "observed"
	w.result = "applied"
	w.qAcct = superseded
	w.sAcct = decodeFormalDiscHash(obs.accountKeyHash)
	w.qExec = exec
	w.sExec = h.decodeExec(obs.executablePath)
	args := map[string]any{"key": key, "home": home, "exec": exec, "wrapper": wrapper, "superseded": superseded}
	h.snapshotLiveState("DirectAdopt", args, w)
}

func (h *accountCacheTraceHarness) ConfirmWrapper(baseCred, home, exec, acct string) {
	h.t.Helper()
	pinned := pinnedOperationIdentity{
		baseScope:       h.baseScope(baseCred, home),
		accountKeyHash:  formalAcctHash(acct),
		quotaGeneration: h.tracker.Generation("antigravity"),
	}
	h.tracker.confirmWrapperIdentity(h.execPath(exec), pinned, formalAcctHash(acct), formalAcctEmail(acct))
	h.tracker.mu.Lock()
	obs, ok := h.tracker.observedIdentities["antigravity"]
	h.tracker.mu.Unlock()
	if !ok || !obs.confirmed || !obs.wrapper || obs.accountKeyHash != formalAcctHash(acct) {
		h.t.Fatalf("confirmWrapperIdentity did not persist confirmed wrapper obs=%+v", obs)
	}
	w := emptyWitness()
	w.surface = "observed"
	w.result = "confirmed"
	w.qAcct = acct
	w.sAcct = decodeFormalDiscHash(obs.accountKeyHash)
	w.qExec = exec
	w.sExec = h.decodeExec(obs.executablePath)
	args := map[string]any{"baseCred": baseCred, "home": home, "exec": exec, "acct": acct}
	h.snapshotLiveState("ConfirmWrapper", args, w)
}

func (h *accountCacheTraceHarness) ClearRuntime() {
	h.t.Helper()
	genBefore := h.tracker.Generation("antigravity")
	h.tracker.ClearRuntime("antigravity")
	if h.tracker.Generation("antigravity") != genBefore+1 {
		h.t.Fatalf("ClearRuntime did not advance generation")
	}
	w := emptyWitness()
	w.surface = "cooldown"
	w.result = "cleared"
	h.snapshotLiveState("ClearRuntime", nil, w)
}

func (h *accountCacheTraceHarness) InvalidateOAuth() {
	h.t.Helper()
	genBefore := h.tracker.Generation("antigravity")
	h.tracker.InvalidateAntigravityOAuth()
	if h.tracker.Generation("antigravity") != genBefore+1 {
		h.t.Fatalf("InvalidateAntigravityOAuth did not advance generation")
	}
	w := emptyWitness()
	w.surface = "cooldown"
	w.result = "cleared"
	h.snapshotLiveState("InvalidateOAuth", nil, w)
}

func (h *accountCacheTraceHarness) CredSwitch(prevCred, currCred string) {
	h.t.Helper()
	genBefore := h.tracker.Generation("antigravity")
	h.tracker.ClearRuntimeForCredentialSwitch("antigravity", formalCredValue(prevCred), formalCredValue(currCred))
	if h.tracker.Generation("antigravity") != genBefore+1 {
		h.t.Fatalf("ClearRuntimeForCredentialSwitch did not advance generation")
	}
	w := emptyWitness()
	w.surface = "cooldown"
	w.result = "cleared"
	h.snapshotLiveState("CredSwitch", map[string]any{"prevCred": prevCred, "currCred": currCred}, w)
}

func (h *accountCacheTraceHarness) ClearExceptAccount(currAcct string) {
	h.t.Helper()
	genBefore := h.tracker.Generation("antigravity")
	h.tracker.ClearRuntimeExceptAccount("antigravity", formalAcctHash(currAcct))
	if h.tracker.Generation("antigravity") != genBefore+1 {
		h.t.Fatalf("ClearRuntimeExceptAccount did not advance generation")
	}
	w := emptyWitness()
	w.surface = "cooldown"
	w.result = "cleared"
	w.qAcct = currAcct
	h.snapshotLiveState("ClearExceptAccount", map[string]any{"currAcct": currAcct}, w)
}

func (h *accountCacheTraceHarness) ExpireCooldown(key string) {
	h.t.Helper()
	scope := h.keyToScope[key]
	now := h.clock.Now().UTC()
	h.tracker.mu.Lock()
	target, ok := h.tracker.entries[scope]
	if !ok || target == nil || !target.resetsAt.After(now) {
		h.tracker.mu.Unlock()
		h.t.Fatalf("ExpireCooldown(%s) requires live entry", key)
	}
	targetReset := target.resetsAt
	for otherScope, otherEntry := range h.tracker.entries {
		if otherScope == scope || otherEntry == nil {
			continue
		}
		if otherEntry.resetsAt.After(now) && !otherEntry.resetsAt.After(targetReset) {
			h.tracker.mu.Unlock()
			h.t.Fatalf("ExpireCooldown(%s) would also expire %s", key, h.scopeToKey[otherScope])
		}
	}
	h.tracker.mu.Unlock()

	h.clock.AdvanceTo(targetReset)
	h.snapshotLiveState("ExpireCooldown", map[string]any{"key": key}, emptyWitness())
}

func (h *accountCacheTraceHarness) CheckActive(key string) {
	h.t.Helper()
	_, active := h.tracker.Active(h.keyToScope[key])
	w := emptyWitness()
	w.surface = "cooldown"
	w.qAcct = formalKeyAcct(key)
	w.mutKey = key
	if active {
		w.result = "hit"
		w.sAcct = w.qAcct
	} else {
		w.result = "miss"
	}
	h.snapshotLiveState("CheckActive", map[string]any{"key": key}, w)
}

func (h *accountCacheTraceHarness) ConfirmObserved(discAcct string) {
	h.t.Helper()
	hash := formalAcctHash(discAcct)
	confirmed := h.tracker.ConfirmObservedAccount("antigravity", hash)
	conflict := h.tracker.HasConflictingObservedAccount("antigravity", hash)
	if confirmed == conflict {
		h.t.Fatalf("ConfirmObserved(%s) invariant broken: confirmed=%v conflict=%v", discAcct, confirmed, conflict)
	}
	h.tracker.mu.Lock()
	obs := h.tracker.observedIdentities["antigravity"]
	h.tracker.mu.Unlock()
	w := emptyWitness()
	w.surface = "observed"
	w.qAcct = discAcct
	w.sAcct = decodeFormalDiscHash(obs.accountKeyHash)
	w.sExec = h.decodeExec(obs.executablePath)
	if confirmed {
		w.result = "confirmed"
	} else {
		w.result = "conflict"
	}
	h.snapshotLiveState("ConfirmObserved", map[string]any{"discAcct": discAcct}, w)
}

func (h *accountCacheTraceHarness) ResolveObserved(baseCred, home, exec, discAcct string, fileWrapper bool) {
	h.t.Helper()
	resolved, adopted, _ := h.tracker.resolveObservedIdentityForExecutable(
		"antigravity",
		h.baseScope(baseCred, home),
		h.execPath(exec),
		formalAcctHash(discAcct),
		fileWrapper,
	)
	w := emptyWitness()
	w.surface = "observed"
	w.qAcct = discAcct
	w.sAcct = decodeFormalDiscHash(resolved.accountKeyHash)
	w.qCred = baseCred
	w.qHome = home
	w.qExec = exec
	if adopted {
		w.result = "hit"
		w.sExec = h.decodeExec(resolved.executablePath)
	} else {
		w.result = "miss"
	}
	args := map[string]any{
		"baseCred":    baseCred,
		"home":        home,
		"exec":        exec,
		"discAcct":    discAcct,
		"fileWrapper": fileWrapper,
	}
	h.snapshotLiveState("ResolveObserved", args, w)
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
	h.snapshotLiveState("BeginRefreshQuota", nil, emptyWitness())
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
	h.snapshotLiveState("BeginRefreshLive", map[string]any{"key": key}, emptyWitness())
}

func (h *accountCacheTraceHarness) CompleteRefreshQuota(snapAccts string, inconclusive, snapFresh, clearLimit bool) {
	h.t.Helper()
	if h.pendingRefresh == nil || h.pendingRefresh.mode != "quota" {
		h.t.Fatalf("CompleteRefreshQuota called without pending quota refresh")
	}
	h.clock.Advance(2 * time.Second)
	now := h.clock.Now().UTC()

	type preEntry struct {
		ptr       *quotaCooldownEntry
		ver       uint64
		limitedAt time.Time
	}
	pre := make(map[string]preEntry, 2)
	var earliestLimited time.Time
	h.tracker.mu.Lock()
	for _, lk := range formalLoginKeys {
		if e := h.tracker.entries[h.keyToScope[lk]]; e != nil {
			pre[lk] = preEntry{ptr: e, ver: e.version, limitedAt: e.limitedAt}
			if earliestLimited.IsZero() || e.limitedAt.Before(earliestLimited) {
				earliestLimited = e.limitedAt
			}
		}
	}
	h.tracker.mu.Unlock()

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

	var clearedKeys, updatedKeys []string
	h.tracker.mu.Lock()
	for _, lk := range formalLoginKeys {
		before := pre[lk]
		after := h.tracker.entries[h.keyToScope[lk]]
		if before.ptr != nil && after == nil {
			clearedKeys = append(clearedKeys, lk)
		} else if before.ptr != nil && after == before.ptr && after.version != before.ver {
			updatedKeys = append(updatedKeys, lk)
		}
	}
	h.tracker.mu.Unlock()

	quality := "valid"
	if inconclusive {
		quality = "inconclusive"
	} else if !snapFresh {
		quality = "stale_or_invalid"
	}
	w := emptyWitness()
	w.surface = "refresh"
	w.quality = quality
	if snapAccts == "a1" || snapAccts == "a2" {
		w.qAcct = snapAccts
	}
	appliedKeys := append(clearedKeys, updatedKeys...)
	switch {
	case len(clearedKeys) > 0:
		w.result = "cleared"
	case len(updatedKeys) > 0:
		w.result = "updated"
	default:
		w.result = "rejected"
	}
	if len(appliedKeys) == 1 {
		w.mutKey = appliedKeys[0]
		w.sAcct = formalKeyAcct(appliedKeys[0])
	}
	args := map[string]any{
		"snapAccts":    snapAccts,
		"inconclusive": inconclusive,
		"snapFresh":    snapFresh,
		"clearLimit":   clearLimit,
	}
	h.snapshotLiveState("CompleteRefreshQuota", args, w)
}

func (h *accountCacheTraceHarness) CompleteRefreshLive(readingValid, clearLimit bool) {
	h.t.Helper()
	if h.pendingRefresh == nil || h.pendingRefresh.mode != "live" || len(h.pendingRefresh.reads) != 1 {
		h.t.Fatalf("CompleteRefreshLive called without pending live refresh")
	}
	h.clock.Advance(2 * time.Second)
	now := h.clock.Now().UTC()

	var rKey string
	var read antigravityQuotaRead
	for k, r := range h.pendingRefresh.reads {
		rKey, read = k, r
	}
	h.pendingRefresh = nil

	// Drive real parseAntigravityCLIUsage + applyAntigravityLiveReading.
	raw := makeCLIUsageJSON(now, clearLimit, readingValid)
	reading, parsedOK := parseAntigravityCLIUsage(raw, now)
	if !parsedOK {
		reading = makeQuotaSnapshotReading(now, now.Add(-1*time.Second), clearLimit, false)
	}
	applied := h.tracker.applyAntigravityLiveReading(read, reading)

	h.tracker.mu.Lock()
	_, stillExists := h.tracker.entries[read.key]
	h.tracker.mu.Unlock()

	w := emptyWitness()
	w.surface = "refresh"
	w.quality = "valid"
	if !readingValid {
		w.quality = "stale_or_invalid"
	}
	if !applied {
		w.result = "rejected"
	} else {
		w.mutKey = rKey
		w.sAcct = formalKeyAcct(rKey)
		if !stillExists {
			w.result = "cleared"
		} else {
			w.result = "updated"
		}
	}
	args := map[string]any{"readingValid": readingValid, "clearLimit": clearLimit}
	h.snapshotLiveState("CompleteRefreshLive", args, w)
}

func (h *accountCacheTraceHarness) LkgSaveReady(acct, exec string) {
	h.t.Helper()
	diag := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		ExecutablePath: h.execPath(exec),
		Version:        formalLKGVersion,
		AccountKeyHash: formalAcctHash(acct),
		Models:         []RuntimeModel{{ID: "gemini-3-pro", Label: "Gemini 3 Pro"}},
	}
	if !h.lkg.SaveFromDiagnostic(diag) {
		h.t.Fatalf("LkgSaveReady(%s, %s) expected SaveFromDiagnostic=true", acct, exec)
	}
	entry, ok := h.lkg.Snapshot("antigravity")
	if !ok {
		h.t.Fatalf("LkgSaveReady(%s, %s) not visible in live Snapshot", acct, exec)
	}
	w := emptyWitness()
	w.surface = "lkg"
	w.result = "saved"
	w.qAcct = acct
	w.sAcct = decodeFormalDiscHash(entry.Key.AccountKeyHash)
	w.qExec = exec
	w.sExec = h.decodeExec(entry.Key.CanonicalExecutable)
	h.snapshotLiveState("LkgSaveReady", map[string]any{"acct": acct, "exec": exec}, w)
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
	w := emptyWitness()
	w.surface = "lkg"
	w.result = "ignored"
	h.snapshotLiveState("LkgSaveRejected", nil, w)
}

func (h *accountCacheTraceHarness) LkgExpire() {
	h.t.Helper()
	h.clock.Advance(DefaultRuntimeCatalogLKGTTL + time.Hour)
	h.snapshotLiveState("LkgExpire", nil, emptyWitness())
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
	if _, still := h.lkg.Snapshot("antigravity"); still {
		h.t.Fatalf("LkgInvalidate left live entry in memory")
	}
	w := emptyWitness()
	w.surface = "lkg"
	w.result = "cleared"
	h.snapshotLiveState("LkgInvalidate", nil, w)
}

// LkgLookupBegin drives real lock-held AntigravityLKGCache.Lookup (step 1 of
// ApplyFallback at antigravity_lkg_cache.go:237) and holds the returned copy
// while c.mu is released.
func (h *accountCacheTraceHarness) LkgLookupBegin(queryAcct, queryExec string) {
	h.t.Helper()
	if h.pendingLkg != nil {
		h.t.Fatalf("LkgLookupBegin called while pendingLkg != nil")
	}
	entry, ok := h.lkg.Lookup("antigravity", h.execPath(queryExec), formalLKGVersion, formalAcctHash(queryAcct))
	w := emptyWitness()
	w.surface = "lkg"
	w.qAcct = queryAcct
	w.qExec = queryExec
	if ok {
		h.pendingLkg = &formalPendingLkgLookup{entry: entry}
		w.result = "hit"
		w.sAcct = decodeFormalDiscHash(entry.Key.AccountKeyHash)
		w.sExec = h.decodeExec(entry.Key.CanonicalExecutable)
	} else {
		w.result = "miss"
	}
	h.snapshotLiveState("LkgLookupBegin", map[string]any{"queryAcct": queryAcct, "queryExec": queryExec}, w)
}

// LkgApplyFallbackComplete models step 2 of ApplyFallback (lines 241-256) after
// c.mu was released, observing live LKG state to distinguish served_current
// from served_post_invalidation.
func (h *accountCacheTraceHarness) LkgApplyFallbackComplete() {
	h.t.Helper()
	if h.pendingLkg == nil {
		h.t.Fatalf("LkgApplyFallbackComplete called with nil pendingLkg")
	}
	copied := h.pendingLkg.entry
	h.pendingLkg = nil

	copiedAcct := decodeFormalDiscHash(copied.Key.AccountKeyHash)
	copiedExec := h.decodeExec(copied.Key.CanonicalExecutable)
	now := h.clock.Now().UTC()

	curEntry, hasCur := h.lkg.Snapshot("antigravity")
	stillCurrent := hasCur &&
		curEntry.Key.AccountKeyHash == copied.Key.AccountKeyHash &&
		curEntry.Key.CanonicalExecutable == copied.Key.CanonicalExecutable &&
		(curEntry.ExpiresAt.IsZero() || !now.After(curEntry.ExpiresAt))

	if stillCurrent {
		diag := RuntimeDiagnostic{
			Type:              "antigravity",
			Status:            "error",
			ExecutablePath:    copied.Key.CanonicalExecutable,
			Version:           formalLKGVersion,
			authProbeTimedOut: true,
			Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
		}
		fb, used := h.lkg.ApplyFallback(diag, copied.Key.AccountKeyHash)
		if !used || fb.Status != "ready" || fb.AccountKeyHash != copied.Key.AccountKeyHash || fb.Error == nil || fb.Error.Code != RuntimeErrorCodeCatalogStale {
			h.t.Fatalf("ApplyFallback live cross-check mismatch: used=%v fb=%+v", used, fb)
		}
	}

	w := emptyWitness()
	w.surface = "lkg"
	w.qAcct = copiedAcct
	w.sAcct = copiedAcct
	w.qExec = copiedExec
	w.sExec = copiedExec
	if stillCurrent {
		w.result = "served_current"
	} else {
		w.result = "served_post_invalidation"
	}
	h.snapshotLiveState("LkgApplyFallbackComplete", nil, w)
}

func (h *accountCacheTraceHarness) LkgRestartReload() {
	h.t.Helper()
	h.lkg = NewAntigravityLKGCacheWithClock(h.stateDir, DefaultRuntimeCatalogLKGTTL, h.clock.Now)
	w := emptyWitness()
	w.surface = "lkg"
	w.result = "reloaded"
	if entry, ok := h.lkg.Snapshot("antigravity"); ok && len(entry.Models) > 0 {
		w.sAcct = decodeFormalDiscHash(entry.Key.AccountKeyHash)
		w.sExec = h.decodeExec(entry.Key.CanonicalExecutable)
	}
	h.snapshotLiveState("LkgRestartReload", nil, w)
}

func (h *accountCacheTraceHarness) Quiescent() {
	h.t.Helper()
	if h.inFlight != nil || h.pendingRefresh != nil || h.pendingLkg != nil {
		h.t.Fatalf("Quiescent called while active")
	}
	h.snapshotLiveState("Quiescent", nil, emptyWitness())
}
