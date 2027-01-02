package main

import (
	"context"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const runtimeMonitorCredentialWatchInterval = 1 * time.Second

func startAntigravityCredentialCheckChannel(
	ctx context.Context,
	resolveEnv func() map[string]string,
) <-chan struct{} {
	ch := make(chan struct{}, 1)
	provider.StartAntigravityCredentialWatcher(ctx, resolveEnv, runtimeMonitorCredentialWatchInterval, func() {
		select {
		case ch <- struct{}{}:
		default:
		}
	})
	return ch
}

func antigravityRefreshRequester(target chan<- string) func() {
	return func() {
		select {
		case target <- "antigravity":
		default:
		}
	}
}

func antigravityCredentialsChangedHandler(localDaemon *daemon.Daemon, inventory *runtimeInventory) func(string) {
	return func(runtimeType string) {
		if runtimeType != "antigravity" {
			return
		}
		if inventory != nil {
			sourceGen := inventory.CurrentAntigravityOwnerGen()
			inventory.withdrawAntigravityAndNotify(sourceGen, "", "", false, localDaemon)
			return
		}
		if localDaemon != nil {
			localDaemon.NotifyAntigravityCredentialsChanged()
		}
	}
}

func antigravityCredentialSwitchHandler(localDaemon *daemon.Daemon, inventory *runtimeInventory) func(previousFingerprint, currentFingerprint string) {
	return func(previousFingerprint, currentFingerprint string) {
		if inventory != nil {
			sourceGen := inventory.CurrentAntigravityOwnerGen()
			inventory.withdrawAntigravityAndNotify(sourceGen, previousFingerprint, currentFingerprint, true, localDaemon)
			return
		}
		if localDaemon != nil {
			localDaemon.NotifyAntigravityCredentialSwitch(previousFingerprint, currentFingerprint)
		}
	}
}

func cloneProviderInstallations(src map[string]lingercontext.ProviderInstallation) map[string]lingercontext.ProviderInstallation {
	if src == nil {
		return nil
	}
	return maps.Clone(src)
}

func findAntigravityDiagnostic(diagnostics []provider.RuntimeDiagnostic) (provider.RuntimeDiagnostic, bool) {
	for _, d := range diagnostics {
		if d.Type == "antigravity" {
			return d, true
		}
	}
	return provider.RuntimeDiagnostic{}, false
}

func hasReadyAntigravityDiagnostic(diagnostics []provider.RuntimeDiagnostic) bool {
	d, ok := findAntigravityDiagnostic(diagnostics)
	return ok && d.Status == "ready"
}

func isCarriedReadyAntigravity(diagnostics []provider.RuntimeDiagnostic) bool {
	d, ok := findAntigravityDiagnostic(diagnostics)
	return ok && d.Status == "ready" && (d.AccountObservationCached || d.AccountIdentityInconclusive)
}

func antigravityReadyAccountChanged(previous, next []provider.RuntimeDiagnostic) bool {
	prevDiag, prevOK := findAntigravityDiagnostic(previous)
	nextDiag, nextOK := findAntigravityDiagnostic(next)
	if !prevOK || !nextOK || prevDiag.Status != "ready" || nextDiag.Status != "ready" {
		return false
	}
	return provider.AntigravityAccountIdentityChanged(prevDiag.AccountEmail, prevDiag.AccountKeyHash, nextDiag.AccountEmail, nextDiag.AccountKeyHash)
}

// CurrentAntigravityOwnerGen returns the current monotonic Antigravity owner
// generation under i.mu.
func (i *runtimeInventory) CurrentAntigravityOwnerGen() uint64 {
	if i == nil {
		return 0
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.antigravityOwnerGen
}

// ReconcileAntigravityLKG enforces the single strict lock order
// (inventory.mu -> lkgCache.mu) and monotonic ownerGen CAS fencing for all
// monitor-driven Antigravity LKG reads, saves, and purges.
func (i *runtimeInventory) ReconcileAntigravityLKG(
	sourceOwnerGen uint64,
	previous provider.RuntimeDiagnostic,
	hasPrevious bool,
	next provider.RuntimeDiagnostic,
	env map[string]string,
	fallbackAllowed bool,
) (provider.RuntimeDiagnostic, bool) {
	if i == nil || next.Type != "antigravity" {
		return next, false
	}
	var (
		inspected localworkspace.AntigravityExecutableInspection
		execValid = true
	)
	if next.Status == "ready" || next.Status == "error" {
		inspected, execValid = provider.InspectAntigravityDiagnosticExecutable(next)
	}

	i.mu.Lock()
	defer i.mu.Unlock()
	if i.lkgCache == nil || sourceOwnerGen != i.antigravityOwnerGen {
		return next, false
	}
	if next.AccountObservationCached {
		return next, false
	}
	execChanged := !execValid || next.AntigravityExecutableWithdrawn ||
		(hasPrevious && ((previous.ExecutablePath != "" && next.ExecutablePath != "" && previous.ExecutablePath != next.ExecutablePath) ||
			(previous.Version != "" && next.Version != "" && previous.Version != next.Version)))
	if execChanged {
		i.lkgCache.Invalidate("antigravity")
		if !execValid || next.AntigravityExecutableWithdrawn {
			i.antigravityOwnerGen++
			i.antigravityWithdrawn = true
			i.antigravityCredFP = ""
			i.hasAntigravityCredFP = false
			i.hasAntigravityExecInfo = false
			return provider.QuarantinedAntigravityDiagnostic(next, true), false
		}
	} else if (next.Status == "ready" || next.Status == "error") &&
		!provider.FastVerifyAntigravityExecutableUnchanged(next, inspected) {
		i.lkgCache.Invalidate("antigravity")
		i.antigravityOwnerGen++
		i.antigravityWithdrawn = true
		i.antigravityCredFP = ""
		i.hasAntigravityCredFP = false
		i.hasAntigravityExecInfo = false
		return provider.QuarantinedAntigravityDiagnostic(next, true), false
	}

	prevHash := ""
	if hasPrevious && fallbackAllowed && !i.antigravityWithdrawn &&
		!provider.AntigravityIdentityConflictsWithPrevious(previous, next) &&
		(previous.ExecutablePath == "" || next.ExecutablePath == "" || previous.ExecutablePath == next.ExecutablePath) &&
		(previous.Version == "" || next.Version == "" || previous.Version == next.Version) {
		prevHash = strings.TrimSpace(previous.AccountKeyHash)
	}
	updated, applied := i.lkgCache.ReconcileAntigravityDiagnostic(next, env, prevHash)
	if !applied {
		return next, false
	}
	if hasPrevious && !provider.AntigravityIdentityConflictsWithPrevious(previous, next) &&
		updated.AccountEmail == "" && previous.AccountEmail != "" &&
		previous.AccountKeyHash != "" && previous.AccountKeyHash == updated.AccountKeyHash {
		updated.AccountEmail = previous.AccountEmail
		updated.AccountIdentityKnown = previous.AccountIdentityKnown
		updated.AntigravityLoginSource = previous.AntigravityLoginSource
		updated.AntigravityFileLogin = previous.AntigravityFileLogin
		updated.AntigravityFileRetry = previous.AntigravityFileRetry
	}
	return updated, true
}

// WithdrawAntigravityForCredentialChange atomically withdraws local Antigravity
// state, purges LKG strictly under inventory.mu -> lkgCache.mu, clears stale
// refusals, advances ownerGen, and then publishes + notifies localDaemon under
// publishMu only if no verified successor owner committed in the meantime.
func (i *runtimeInventory) WithdrawAntigravityForCredentialChange(
	sourceOwnerGen uint64,
	previousFP, currentFP string,
	isSwitch bool,
) uint64 {
	return i.withdrawAntigravityAndNotify(sourceOwnerGen, previousFP, currentFP, isSwitch, nil)
}

func (i *runtimeInventory) withdrawAntigravityAndNotify(
	sourceOwnerGen uint64,
	previousFP, currentFP string,
	isSwitch bool,
	explicitDaemon *daemon.Daemon,
) uint64 {
	if i == nil {
		return sourceOwnerGen
	}
	prevFP := strings.TrimSpace(previousFP)
	currFP := strings.TrimSpace(currentFP)

	var observedFPs map[string]provider.ObservedRuntimeFingerprint
	if i.rejected != nil {
		observedFPs = i.rejected.ObserveFingerprintsUnlocked(collectDiagnosticRuntimeTypes(i.diagnosticsSnapshot()), false)
	}

	i.mu.Lock()
	if isSwitch && i.hasAntigravityCredFP && currFP != "" && i.antigravityCredFP == currFP && !i.antigravityWithdrawn {
		gen := i.antigravityOwnerGen
		i.mu.Unlock()
		return gen
	}
	if sourceOwnerGen != 0 && i.antigravityOwnerGen != sourceOwnerGen {
		gen := i.antigravityOwnerGen
		i.mu.Unlock()
		return gen
	}
	rejGen, rejRev, hasCutoff := i.sampleAntigravityRefusalCutoffLocked()
	pending, staged := i.stageAntigravityWithdrawalLocked("", false, observedFPs)
	if isSwitch && prevFP != "" && currFP != "" {
		if i.rejected != nil {
			i.rejected.InvalidateRuntimeForCredentialSwitch("antigravity", prevFP, currFP)
		}
		pending.notifyCredentialSwitch = true
		pending.switchPrevFP = prevFP
		pending.switchCurrFP = currFP
	} else {
		i.invalidateAntigravityRefusalsAtCutoffLocked(rejGen, rejRev, hasCutoff)
		pending.notifyCredentialsChanged = true
	}
	if !staged {
		i.antigravityOwnerGen++
		i.antigravityWithdrawn = true
		i.antigravityCredFP = ""
		i.hasAntigravityCredFP = false
		i.hasAntigravityExecInfo = false
		i.publishGen++
		pending.ownerGen = i.antigravityOwnerGen
		pending.publishGen = i.publishGen
	}
	pending.overrideDaemon = explicitDaemon
	commitOwnerGen := pending.ownerGen
	ctx := i.ctx
	i.mu.Unlock()

	if ctx == nil {
		ctx = context.Background()
	}
	_ = i.executeFencedPublish(ctx, pending, staged)
	return commitOwnerGen
}

// ObserveAntigravityIdentityTransition atomically commits incompatible
// Antigravity identity transitions (A -> B, explicit logout, refusal, or
// executable withdrawal) under inventory.mu -> lkgCache.mu using conditional
// InvalidateIfAccountNot when B is verified, or unconditional Invalidate
// otherwise, before dispatching serialized fenced downstream notifications.
func (i *runtimeInventory) ObserveAntigravityIdentityTransition(
	sourceOwnerGen uint64,
	next provider.RuntimeDiagnostic,
	notifyCredentialsChanged bool,
) provider.AntigravityIdentityTransitionOutcome {
	if i == nil {
		return provider.AntigravityIdentityTransitionOutcome{NextOwnerGen: sourceOwnerGen}
	}
	var (
		inspected localworkspace.AntigravityExecutableInspection
		execValid bool
	)
	if next.Status == "ready" && !next.AccountObservationCached && !next.AccountIdentityInconclusive && !next.AntigravityExecutableWithdrawn {
		inspected, execValid = provider.InspectAntigravityDiagnosticExecutable(next)
	}
	var observedFPs map[string]provider.ObservedRuntimeFingerprint
	if i.rejected != nil {
		observedFPs = i.rejected.ObserveFingerprintsUnlocked(collectDiagnosticRuntimeTypes(i.diagnosticsSnapshot()), false)
	}

	i.mu.Lock()
	if i.antigravityOwnerGen != sourceOwnerGen {
		gen := i.antigravityOwnerGen
		i.mu.Unlock()
		return provider.AntigravityIdentityTransitionOutcome{NextOwnerGen: gen, Stale: true}
	}
	incoming := []provider.RuntimeDiagnostic{next}
	liveAgy, hasLiveAgy := findAntigravityDiagnostic(i.diagnostics)
	pubAgy, hasPubAgy := findAntigravityDiagnostic(i.publishedDiagnostics)
	liveReady := hasLiveAgy && liveAgy.Status == "ready"
	pubReady := hasPubAgy && pubAgy.Status == "ready"
	identityConflict := (hasLiveAgy && provider.AntigravityIdentityConflictsWithPrevious(liveAgy, next)) ||
		(hasPubAgy && provider.AntigravityIdentityConflictsWithPrevious(pubAgy, next))
	differs := antigravityReadyAccountChanged(i.diagnostics, incoming) ||
		antigravityReadyAccountChanged(i.publishedDiagnostics, incoming) ||
		identityConflict ||
		(next.Status != "ready" && (liveReady || pubReady)) ||
		next.AntigravityExecutableWithdrawn
	if !differs {
		needsRestore := next.Status == "ready" && !next.AccountIdentityInconclusive &&
			(i.antigravityWithdrawn || !liveReady || !pubReady)
		nextGen := i.antigravityOwnerGen
		pubGen := i.publishGen
		d := i.daemon
		i.mu.Unlock()
		if notifyCredentialsChanged && d != nil {
			if qc := d.QuotaCooldown(); qc != nil && qc.HasConflictingObservedAccount("antigravity", next.AccountKeyHash) {
				i.dispatchFencedDaemonNotify(nextGen, pubGen, d, true, false, "", "")
			}
		}
		return provider.AntigravityIdentityTransitionOutcome{
			NextOwnerGen: nextGen,
			ForcePublish: needsRestore,
		}
	}

	rejGen, rejRev, hasCutoff := i.sampleAntigravityRefusalCutoffLocked()
	keepHash := ""
	if next.Status == "ready" && !next.AccountIdentityInconclusive && !next.AccountObservationCached &&
		!next.AntigravityExecutableWithdrawn && execValid &&
		provider.FastVerifyAntigravityExecutableUnchanged(next, inspected) {
		keepHash = strings.TrimSpace(next.AccountKeyHash)
	}
	pending, staged := i.stageAntigravityWithdrawalLocked(keepHash, next.AntigravityExecutableWithdrawn, observedFPs)
	i.invalidateAntigravityRefusalsAtCutoffLocked(rejGen, rejRev, hasCutoff)
	if !staged {
		i.antigravityOwnerGen++
		i.antigravityWithdrawn = true
		i.antigravityCredFP = ""
		i.hasAntigravityCredFP = false
		i.hasAntigravityExecInfo = false
		i.publishGen++
		pending.ownerGen = i.antigravityOwnerGen
		pending.publishGen = i.publishGen
	}
	pending.notifyCredentialsChanged = notifyCredentialsChanged
	commitOwnerGen := pending.ownerGen
	ctx := i.ctx
	i.mu.Unlock()

	if ctx == nil {
		ctx = context.Background()
	}
	_ = i.executeFencedPublish(ctx, pending, staged)
	return provider.AntigravityIdentityTransitionOutcome{
		NextOwnerGen: commitOwnerGen,
		ForcePublish: staged || (next.Status == "ready" && !next.AccountIdentityInconclusive),
	}
}

func (i *runtimeInventory) sampleAntigravityRefusalCutoffLocked() (uint64, uint64, bool) {
	if i == nil || i.rejected == nil {
		return 0, 0, false
	}
	rejGen, rejRev := i.rejected.RevisionState("antigravity")
	return rejGen, rejRev, true
}

func (i *runtimeInventory) invalidateAntigravityRefusalsAtCutoffLocked(rejGen, rejRev uint64, hasCutoff bool) {
	if !hasCutoff || i == nil || i.rejected == nil {
		return
	}
	i.rejected.InvalidateRuntimeIfGenAndRev("antigravity", rejGen, rejRev)
}

func (i *runtimeInventory) removeAntigravityFromCatalogLocked(catalog *lingercontext.ProviderCatalog) {
	if i.providers != nil {
		nextProviders := cloneProviderInstallations(i.providers)
		delete(nextProviders, "antigravity")
		i.providers = nextProviders
		if catalog != nil {
			catalog.Replace(nextProviders)
		}
		return
	}
	if catalog == nil {
		return
	}
	kept := make(map[string]lingercontext.ProviderInstallation, len(i.runtimes))
	for _, rt := range i.runtimes {
		if rt == "antigravity" {
			continue
		}
		if inst, ok, err := catalog.Lookup(context.Background(), rt); err == nil && ok {
			kept[rt] = inst
		}
	}
	catalog.Replace(kept)
}

// stageAntigravityWithdrawalLocked atomically purges Antigravity from local
// inventory, ProviderCatalog, controller, and LKG cache strictly under
// i.mu -> {lkgCache.mu, providerCatalog.mu, controller.mu}, advances
// antigravityOwnerGen and publishGen, and builds one coherent pending publish
// snapshot.
func (i *runtimeInventory) stageAntigravityWithdrawalLocked(
	keepLKGAccountKeyHash string,
	execWithdrawn bool,
	observedFPs map[string]provider.ObservedRuntimeFingerprint,
) (pendingInventoryPublish, bool) {
	if i.lkgCache != nil {
		if strings.TrimSpace(keepLKGAccountKeyHash) != "" {
			i.lkgCache.InvalidateIfAccountNot("antigravity", keepLKGAccountKeyHash)
		} else {
			i.lkgCache.Invalidate("antigravity")
		}
	}
	idx := slices.IndexFunc(i.diagnostics, func(d provider.RuntimeDiagnostic) bool {
		return d.Type == "antigravity"
	})
	hasReadyAgy := idx >= 0 && i.diagnostics[idx].Status == "ready"
	if !hasReadyAgy {
		i.removeAntigravityFromCatalogLocked(i.providerCatalog)
		return pendingInventoryPublish{}, false
	}

	nextDiagnostics := slices.Clone(i.diagnostics)
	nextDiagnostics[idx] = provider.QuarantinedAntigravityDiagnostic(nextDiagnostics[idx], execWithdrawn)
	nextRuntimes := make([]string, 0, len(i.runtimes))
	for _, rt := range i.runtimes {
		if rt != "antigravity" {
			nextRuntimes = append(nextRuntimes, rt)
		}
	}

	i.removeAntigravityFromCatalogLocked(i.providerCatalog)
	if i.controller != nil {
		i.controller.UpdateDiagnostics(nextDiagnostics)
	}

	visible := i.visibleDiagnosticsWithSnapshotLocked(nextDiagnostics, observedFPs)
	gatewayPayload, _ := gatewayDiagnosticsPayload(visible)
	encoded, _ := provider.DiagnosticsJSON(visible)

	i.diagnostics = nextDiagnostics
	i.runtimes = nextRuntimes
	i.antigravityOwnerGen++
	i.antigravityWithdrawn = true
	i.antigravityCredFP = ""
	i.hasAntigravityCredFP = false
	i.hasAntigravityExecInfo = false
	i.revision++
	i.publishGen++

	pending := pendingInventoryPublish{
		ownerGen:               i.antigravityOwnerGen,
		publishGen:             i.publishGen,
		revision:               i.revision,
		runtimes:               slices.Clone(nextRuntimes),
		encoded:                encoded,
		gatewayPayload:         gatewayPayload,
		observations:           runtimeObservations(i.computer, visible, i.revision),
		plugins:                i.plugins,
		diagnostics:            slices.Clone(nextDiagnostics),
		nextAntigravityKeyHash: "",
		antigravityFresh:       false,
	}
	return pending, true
}

func quarantineReadyAntigravityForCommit(
	diagnostics []provider.RuntimeDiagnostic,
	nextProviders map[string]lingercontext.ProviderInstallation,
	nextRuntimes []string,
	placeholder provider.RuntimeDiagnostic,
) ([]provider.RuntimeDiagnostic, map[string]lingercontext.ProviderInstallation, []string) {
	patchedDiags := slices.Clone(diagnostics)
	for idx := range patchedDiags {
		if patchedDiags[idx].Type == "antigravity" {
			patchedDiags[idx] = placeholder
			break
		}
	}
	patchedRuntimes := make([]string, 0, len(nextRuntimes))
	for _, rt := range nextRuntimes {
		if rt != "antigravity" {
			patchedRuntimes = append(patchedRuntimes, rt)
		}
	}
	var patchedProviders map[string]lingercontext.ProviderInstallation
	if nextProviders != nil {
		patchedProviders = make(map[string]lingercontext.ProviderInstallation, len(nextProviders))
		for k, v := range nextProviders {
			if k != "antigravity" {
				patchedProviders[k] = v
			}
		}
	}
	return patchedDiags, patchedProviders, patchedRuntimes
}

func preserveLiveAntigravityOverStale(
	diagnostics []provider.RuntimeDiagnostic,
	nextProviders map[string]lingercontext.ProviderInstallation,
	nextRuntimes []string,
	liveDiagnostics []provider.RuntimeDiagnostic,
	liveProviders map[string]lingercontext.ProviderInstallation,
	liveCatalog *lingercontext.ProviderCatalog,
) ([]provider.RuntimeDiagnostic, map[string]lingercontext.ProviderInstallation, []string) {
	patchedDiags := slices.Clone(diagnostics)
	liveAgy, hasLiveAgy := findAntigravityDiagnostic(liveDiagnostics)
	idx := slices.IndexFunc(patchedDiags, func(d provider.RuntimeDiagnostic) bool {
		return d.Type == "antigravity"
	})
	if idx >= 0 {
		if hasLiveAgy {
			patchedDiags[idx] = liveAgy
		} else {
			patchedDiags = slices.Delete(patchedDiags, idx, idx+1)
		}
	} else if hasLiveAgy {
		patchedDiags = append(patchedDiags, liveAgy)
	}
	liveInstalled := hasLiveAgy && (liveAgy.Status == "ready" || liveAgy.Status == "authentication_required") && liveAgy.ExecutablePath != ""
	patchedRuntimes := make([]string, 0, len(nextRuntimes)+1)
	for _, rt := range nextRuntimes {
		if rt == "antigravity" && !liveInstalled {
			continue
		}
		patchedRuntimes = append(patchedRuntimes, rt)
	}
	if liveInstalled && !slices.Contains(patchedRuntimes, "antigravity") {
		patchedRuntimes = append(patchedRuntimes, "antigravity")
		slices.Sort(patchedRuntimes)
	}
	var patchedProviders map[string]lingercontext.ProviderInstallation
	if nextProviders != nil {
		patchedProviders = cloneProviderInstallations(nextProviders)
		delete(patchedProviders, "antigravity")
		if liveInstalled {
			if liveInst, ok := liveProviders["antigravity"]; ok {
				patchedProviders["antigravity"] = liveInst
			} else if liveCatalog != nil {
				if liveInst, ok, err := liveCatalog.Lookup(context.Background(), "antigravity"); err == nil && ok {
					patchedProviders["antigravity"] = liveInst
				}
			}
		}
	}
	return patchedDiags, patchedProviders, patchedRuntimes
}

func (i *runtimeInventory) dispatchFencedDaemonNotify(
	expectedOwnerGen, expectedPublishGen uint64,
	d *daemon.Daemon,
	notifyChanged, notifySwitch bool,
	prevFP, currFP string,
) {
	if d == nil {
		return
	}
	i.publishMu.Lock()
	defer i.publishMu.Unlock()
	i.mu.Lock()
	current := i.antigravityOwnerGen == expectedOwnerGen && i.publishGen == expectedPublishGen
	i.mu.Unlock()
	if !current {
		return
	}
	if notifySwitch && prevFP != "" && currFP != "" {
		d.NotifyAntigravityCredentialSwitch(prevFP, currFP)
	} else if notifyChanged {
		d.NotifyAntigravityCredentialsChanged()
	}
}
