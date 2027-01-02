package main

import (
	"context"
	"log/slog"
	"slices"
	"time"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// runtimeSupportsCatalogReconciliation reports whether a Runtime's live
// discovery probe fetches an authoritative, non-cached per-account model
// catalog rather than a static or disk-cached list that may still advertise
// tier-restricted models refused at turn time.
func runtimeSupportsCatalogReconciliation(runtimeType string) bool {
	return runtimeType == "antigravity"
}

func collectDiagnosticRuntimeTypes(diagnostics []provider.RuntimeDiagnostic) []string {
	types := make([]string, 0, len(diagnostics)+1)
	seen := make(map[string]struct{}, len(diagnostics)+1)
	for _, d := range diagnostics {
		if d.Type == "" {
			continue
		}
		if _, dup := seen[d.Type]; dup {
			continue
		}
		seen[d.Type] = struct{}{}
		types = append(types, d.Type)
	}
	if _, ok := seen["antigravity"]; !ok {
		types = append(types, "antigravity")
	}
	return types
}

func (i *runtimeInventory) setController(ctrl *controlController) {
	if i == nil {
		return
	}
	i.mu.Lock()
	i.controller = ctrl
	i.mu.Unlock()
}

func (i *runtimeInventory) attachLocalTargets(
	lkgCache *provider.AntigravityLKGCache,
	catalog *lingercontext.ProviderCatalog,
	ctrl *controlController,
	initialProviders map[string]lingercontext.ProviderInstallation,
) {
	if i == nil {
		return
	}
	i.mu.Lock()
	if lkgCache != nil {
		i.lkgCache = lkgCache
	}
	if catalog != nil {
		i.providerCatalog = catalog
	}
	if ctrl != nil {
		i.controller = ctrl
	}
	if initialProviders != nil {
		i.providers = cloneProviderInstallations(initialProviders)
	}
	i.mu.Unlock()
}

func (i *runtimeInventory) visibleDiagnosticsLocked(diagnostics []provider.RuntimeDiagnostic) []provider.RuntimeDiagnostic {
	return i.visibleDiagnosticsWithSnapshotLocked(diagnostics, nil)
}

func (i *runtimeInventory) visibleDiagnosticsWithSnapshotLocked(
	diagnostics []provider.RuntimeDiagnostic,
	observed map[string]provider.ObservedRuntimeFingerprint,
) []provider.RuntimeDiagnostic {
	gateway := provider.GatewayDiagnostics(diagnostics)
	if i.rejected == nil {
		return gateway
	}
	return i.rejected.FilterWithObservedSnapshot(gateway, observed)
}

func (i *runtimeInventory) publishHealth(ctx context.Context, diagnostics []provider.RuntimeDiagnostic) ([]provider.RuntimeDiagnostic, bool, error) {
	var observedFPs map[string]provider.ObservedRuntimeFingerprint
	if i.rejected != nil {
		observedFPs = i.rejected.ObserveFingerprintsUnlocked(collectDiagnosticRuntimeTypes(i.diagnosticsSnapshot()), false)
	}

	i.mu.Lock()
	merged := slices.Clone(i.diagnostics)
	changed := false
	for _, incoming := range diagnostics {
		if incoming.Health == nil {
			continue
		}
		key := diagnosticIdentity(incoming)
		for index := range merged {
			if diagnosticIdentity(merged[index]) != key {
				continue
			}
			health := *incoming.Health
			if merged[index].Health == nil || *merged[index].Health != health {
				merged[index].Health = &health
				changed = true
			}
			break
		}
	}
	if !changed {
		i.mu.Unlock()
		return nil, false, nil
	}
	visible := i.visibleDiagnosticsWithSnapshotLocked(merged, observedFPs)
	gatewayPayload, err := gatewayDiagnosticsPayload(visible)
	if err != nil {
		i.mu.Unlock()
		return nil, false, err
	}
	encoded, err := provider.DiagnosticsJSON(visible)
	if err != nil {
		i.mu.Unlock()
		return nil, false, err
	}
	previousDiagnostics := slices.Clone(i.publishedDiagnostics)
	i.diagnostics = merged
	i.revision++
	i.publishGen++
	pending := pendingInventoryPublish{
		ownerGen:               i.antigravityOwnerGen,
		publishGen:             i.publishGen,
		revision:               i.revision,
		runtimes:               slices.Clone(i.runtimes),
		encoded:                encoded,
		gatewayPayload:         gatewayPayload,
		observations:           runtimeObservations(i.computer, visible, i.revision),
		plugins:                i.plugins,
		diagnostics:            slices.Clone(merged),
		nextAntigravityKeyHash: antigravityAccountKeyHashFromDiagnostics(merged),
		antigravityFresh:       !antigravityObservationCached(merged),
	}
	i.mu.Unlock()

	if err := i.executeFencedPublish(ctx, pending, true); err != nil {
		return nil, false, err
	}
	return previousDiagnostics, true, nil
}

func (i *runtimeInventory) publishIfChanged(ctx context.Context, runtimes []string, next provider.DiscoveryResult) (bool, error) {
	_, published, err := i.publishIfChangedWithPrevious(ctx, runtimes, next)
	return published, err
}

func (i *runtimeInventory) publishIfChangedWithPrevious(ctx context.Context, runtimes []string, next provider.DiscoveryResult) ([]provider.RuntimeDiagnostic, bool, error) {
	return i.commitAndPublish(ctx, nil, runtimes, next, nil, nil, false)
}

func (i *runtimeInventory) captureRejectionSnapshot(runtimeType string) provider.RejectionSnapshot {
	if i == nil || i.rejected == nil {
		return provider.RejectionSnapshot{}
	}
	return i.rejected.Snapshot(runtimeType)
}

// reject runs on the Operation terminal path, so it publishes asynchronously.
func (i *runtimeInventory) reject(runtimeType, modelID string) {
	i.rejected.Reject(runtimeType, modelID)
	i.afterModelRejected(runtimeType, modelID)
}

// rejectWithSnapshot records a model refusal only when the Runtime's
// credential generation and fingerprint still match the operation start
// snapshot, ignoring late refusals after an account switch.
func (i *runtimeInventory) rejectWithSnapshot(runtimeType, modelID string, start provider.RejectionSnapshot) {
	if i == nil || i.rejected == nil {
		return
	}
	if !i.rejected.RejectIfCurrent(runtimeType, modelID, start) {
		slog.Info("runner.runtime_model.rejection_ignored_stale", "runtime_type", runtimeType, "model", modelID)
		return
	}
	i.afterModelRejected(runtimeType, modelID)
}

func (i *runtimeInventory) afterModelRejected(runtimeType, modelID string) {
	slog.Info("runner.runtime_model.rejected", "runtime_type", runtimeType, "model", modelID)
	ownerGen := i.CurrentAntigravityOwnerGen()
	if i.onRejected != nil && runtimeSupportsCatalogReconciliation(runtimeType) && i.hasCachedModel(runtimeType, modelID) {
		i.onRejected(runtimeType)
	}
	go i.republishIfOwnerGen(ownerGen)
}

func (i *runtimeInventory) hasCachedModel(runtimeType, modelID string) bool {
	i.mu.Lock()
	defer i.mu.Unlock()
	for _, diagnostic := range i.diagnostics {
		if diagnostic.Type != runtimeType {
			continue
		}
		for _, model := range diagnostic.Models {
			if model.ID == modelID {
				return true
			}
		}
	}
	return false
}

// reconcileOffered clears previously rejected models for runtimeType when a
// real, non-cached ready probe started strictly after rejection reports them
// available again. Never call this from visibleDiagnosticsWithSnapshotLocked
// or cached snapshot broadcasts.
func (i *runtimeInventory) reconcileOffered(runtimeType string, observedAt time.Time, offered []provider.RuntimeModel) bool {
	if i == nil || i.rejected == nil || !runtimeSupportsCatalogReconciliation(runtimeType) {
		return false
	}
	reconciled := i.rejected.ReconcileOffered(runtimeType, observedAt, offered)
	for _, modelID := range reconciled {
		slog.Info("runner.runtime_model.reconciled", "runtime_type", runtimeType, "model", modelID)
	}
	return len(reconciled) > 0
}

func (i *runtimeInventory) reconcileDiscovery(observedAt time.Time, diagnostics []provider.RuntimeDiagnostic) bool {
	return i.reconcileDiscoveryWithOwnerGen(observedAt, diagnostics, 0, false)
}

func (i *runtimeInventory) reconcileDiscoveryWithOwnerGen(
	observedAt time.Time,
	diagnostics []provider.RuntimeDiagnostic,
	sourceOwnerGen uint64,
	hasSourceOwnerGen bool,
) bool {
	if i == nil || i.rejected == nil || observedAt.IsZero() {
		return false
	}
	skipAntigravity := false
	if hasSourceOwnerGen && i.CurrentAntigravityOwnerGen() != sourceOwnerGen {
		skipAntigravity = true
	}
	if !skipAntigravity {
		if agy, ok := findAntigravityDiagnostic(diagnostics); ok && agy.Status == "ready" &&
			!agy.AccountObservationCached && !agy.AccountIdentityInconclusive {
			if _, execValid := provider.InspectAntigravityDiagnosticExecutable(agy); !execValid {
				skipAntigravity = true
			}
		}
	}
	reconciled := false
	for _, diagnostic := range diagnostics {
		if diagnostic.Type == "antigravity" && skipAntigravity {
			continue
		}
		if diagnostic.Status != "ready" || diagnostic.AccountIdentityInconclusive || diagnostic.AccountObservationCached || diagnostic.ModelCatalogError != "" || len(diagnostic.Models) == 0 {
			continue
		}
		if i.reconcileOffered(diagnostic.Type, observedAt, diagnostic.Models) {
			reconciled = true
		}
	}
	return reconciled
}

func (i *runtimeInventory) expireAndRepublish() {
	if i == nil || i.rejected == nil {
		return
	}
	for range 2 {
		i.mu.Lock()
		ownerGenBefore := i.antigravityOwnerGen
		hasReadyAgy := hasReadyAntigravityDiagnostic(i.diagnostics)
		frameFP, hasFrameFP := i.antigravityCredFP, i.hasAntigravityCredFP
		withdrawn := i.antigravityWithdrawn
		i.mu.Unlock()

		ttlExpired, credChanged, observed := i.rejected.ExpireSnapshotWithRevisions()
		if !slices.Contains(credChanged, "antigravity") {
			if len(ttlExpired) > 0 || len(credChanged) > 0 {
				i.republishIfOwnerGen(ownerGenBefore)
			}
			return
		}
		agyObs := observed["antigravity"]
		if hasReadyAgy && !withdrawn && hasFrameFP && agyObs.Fingerprint != "" && frameFP == agyObs.Fingerprint {
			i.mu.Lock()
			sameGen := i.antigravityOwnerGen == ownerGenBefore
			var removed bool
			if sameGen {
				removed = i.rejected.InvalidateRuntimeMismatchedFingerprintIfRev("antigravity", agyObs.Fingerprint, agyObs.GenBefore, agyObs.RevBefore)
			}
			i.mu.Unlock()
			if removed {
				i.republishIfOwnerGen(ownerGenBefore)
			}
			return
		}
		i.mu.Lock()
		if i.antigravityOwnerGen != ownerGenBefore {
			i.mu.Unlock()
			continue
		}
		pending, staged := i.stageAntigravityWithdrawalLocked("", false, observed)
		if !agyObs.Inconclusive {
			i.rejected.InvalidateRuntimeMismatchedFingerprintIfRev("antigravity", agyObs.Fingerprint, agyObs.GenBefore, agyObs.RevBefore)
		}
		pending.notifyCredentialsChanged = true
		ctx := i.ctx
		onRej := i.onRejected
		if !staged {
			i.antigravityOwnerGen++
			i.antigravityWithdrawn = true
			i.publishGen++
			pending.ownerGen = i.antigravityOwnerGen
			pending.publishGen = i.publishGen
		}
		i.mu.Unlock()

		if ctx == nil {
			ctx = context.Background()
		}
		_ = i.executeFencedPublish(ctx, pending, staged)
		if onRej != nil {
			onRej("antigravity")
		}
		if !staged && (len(ttlExpired) > 0 || len(credChanged) > 1) {
			i.republishIfOwnerGen(pending.ownerGen)
		}
		return
	}
}

func (i *runtimeInventory) republish() {
	i.republishIfOwnerGen(i.CurrentAntigravityOwnerGen())
}

func (i *runtimeInventory) republishIfOwnerGen(expectedOwnerGen uint64) {
	if i == nil {
		return
	}
	i.mu.Lock()
	if i.ctx == nil || i.antigravityOwnerGen != expectedOwnerGen {
		i.mu.Unlock()
		return
	}
	diagsSnap := slices.Clone(i.diagnostics)
	ctx := i.ctx
	i.mu.Unlock()

	var observedFPs map[string]provider.ObservedRuntimeFingerprint
	if i.rejected != nil {
		observedFPs = i.rejected.ObserveFingerprintsUnlocked(collectDiagnosticRuntimeTypes(diagsSnap), true)
	}
	agyDiag, hasAgy := findAntigravityDiagnostic(diagsSnap)
	var (
		inspectedExec localworkspace.AntigravityExecutableInspection
		execValid     = true
	)
	if hasAgy && agyDiag.Status == "ready" {
		inspectedExec, execValid = provider.InspectAntigravityDiagnosticExecutable(agyDiag)
	}

	i.mu.Lock()
	if i.ctx == nil || i.antigravityOwnerGen != expectedOwnerGen {
		i.mu.Unlock()
		return
	}
	agyFP := observedFPs["antigravity"]
	liveAgy, hasLiveAgy := findAntigravityDiagnostic(i.diagnostics)
	if hasLiveAgy && liveAgy.Status == "ready" && !i.antigravityWithdrawn {
		ownerMismatch := agyFP.Configured && i.hasAntigravityCredFP && !agyFP.Inconclusive &&
			agyFP.Fingerprint != "" && agyFP.Fingerprint != i.antigravityCredFP
		execInvalid := !execValid || !provider.FastVerifyAntigravityExecutableUnchanged(liveAgy, inspectedExec)
		if ownerMismatch || execInvalid {
			rejGen, rejRev, hasCutoff := i.sampleAntigravityRefusalCutoffLocked()
			pending, staged := i.stageAntigravityWithdrawalLocked("", execInvalid, observedFPs)
			i.invalidateAntigravityRefusalsAtCutoffLocked(rejGen, rejRev, hasCutoff)
			pending.notifyCredentialsChanged = true
			onRej := i.onRejected
			i.mu.Unlock()
			_ = i.executeFencedPublish(ctx, pending, staged)
			if onRej != nil {
				onRej("antigravity")
			}
			return
		}
	}

	visible := i.visibleDiagnosticsWithSnapshotLocked(i.diagnostics, observedFPs)
	gatewayPayload, err := gatewayDiagnosticsPayload(visible)
	if err != nil {
		i.mu.Unlock()
		slog.Warn("Runtime model catalog refresh failed", "error", err)
		return
	}
	encoded, err := provider.DiagnosticsJSON(visible)
	if err != nil {
		i.mu.Unlock()
		slog.Warn("Runtime model catalog refresh failed", "error", err)
		return
	}
	i.revision++
	i.publishGen++
	pending := pendingInventoryPublish{
		ownerGen:               i.antigravityOwnerGen,
		publishGen:             i.publishGen,
		revision:               i.revision,
		runtimes:               slices.Clone(i.runtimes),
		encoded:                encoded,
		gatewayPayload:         gatewayPayload,
		observations:           runtimeObservations(i.computer, visible, i.revision),
		plugins:                i.plugins,
		diagnostics:            slices.Clone(i.diagnostics),
		nextAntigravityKeyHash: antigravityAccountKeyHashFromDiagnostics(i.diagnostics),
		antigravityFresh:       false,
		execCheckDiag:          liveAgy,
		execCheckInfo:          inspectedExec,
		hasExecCheck:           hasLiveAgy && liveAgy.Status == "ready" && execValid,
	}
	i.mu.Unlock()

	if err := i.executeFencedPublish(ctx, pending, true); err != nil {
		slog.Warn("Runtime model catalog refresh failed", "error", err)
	}
}
