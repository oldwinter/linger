package main

import (
	"bytes"
	"context"
	"reflect"
	"slices"
	"strings"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type antigravityCommitInputs struct {
	diagnostics            []provider.RuntimeDiagnostic
	entryOwnerGen          uint64
	observedFPs            map[string]provider.ObservedRuntimeFingerprint
	agyFP                  provider.ObservedRuntimeFingerprint
	inAgy                  provider.RuntimeDiagnostic
	hasInAgy               bool
	freshAgy               bool
	inspectedExec          localworkspace.AntigravityExecutableInspection
	execValid              bool
	verifiedOwnerFP        string
	hasVerifiedOwnerFP     bool
	earlyOwnershipRejected bool
}

type antigravityCommitDecision struct {
	diagnostics       []provider.RuntimeDiagnostic
	nextProviders     map[string]lingercontext.ProviderInstallation
	nextRuntimes      []string
	freshAgy          bool
	preservedLive     bool
	notifyCredChanged bool
	scheduleUrgentAgy bool
	hasExecCheck      bool
	execCheckDiag     provider.RuntimeDiagnostic
	execCheckInfo     localworkspace.AntigravityExecutableInspection
}

func (i *runtimeInventory) prepareAntigravityCommitInputs(next provider.DiscoveryResult) antigravityCommitInputs {
	in := antigravityCommitInputs{
		diagnostics:   slices.Clone(next.Diagnostics),
		entryOwnerGen: next.AntigravitySourceOwnerGen,
		execValid:     true,
	}
	if !next.HasAntigravitySourceOwnerGen {
		in.entryOwnerGen = i.CurrentAntigravityOwnerGen()
	}
	if i.rejected != nil {
		in.observedFPs = i.rejected.ObserveFingerprintsUnlocked(collectDiagnosticRuntimeTypes(in.diagnostics), true)
	}
	in.agyFP = in.observedFPs["antigravity"]
	in.inAgy, in.hasInAgy = findAntigravityDiagnostic(in.diagnostics)
	in.freshAgy = !antigravityObservationCached(in.diagnostics)
	if !in.hasInAgy || in.inAgy.Status != "ready" {
		return in
	}
	in.inspectedExec, in.execValid = provider.InspectAntigravityDiagnosticExecutable(in.inAgy)
	if !in.freshAgy || !in.agyFP.Configured {
		return in
	}
	probeFP := strings.TrimSpace(in.inAgy.AntigravityObservedFingerprint)
	if probeFP != "" {
		if in.agyFP.Inconclusive || in.agyFP.Fingerprint == "" || probeFP != in.agyFP.Fingerprint {
			in.earlyOwnershipRejected = true
		} else {
			in.verifiedOwnerFP = probeFP
			in.hasVerifiedOwnerFP = true
		}
	} else if !in.agyFP.Inconclusive && in.agyFP.Fingerprint != "" {
		in.verifiedOwnerFP = in.agyFP.Fingerprint
		in.hasVerifiedOwnerFP = true
	}
	return in
}

func (i *runtimeInventory) reconcileAntigravityCommitLocked(
	in antigravityCommitInputs,
	nextProviders map[string]lingercontext.ProviderInstallation,
	nextRuntimes []string,
	catalog *lingercontext.ProviderCatalog,
) antigravityCommitDecision {
	dec := antigravityCommitDecision{
		diagnostics:   in.diagnostics,
		nextProviders: nextProviders,
		nextRuntimes:  nextRuntimes,
		freshAgy:      in.freshAgy,
	}
	carriedReady := isCarriedReadyAntigravity(dec.diagnostics)
	liveAgy, hasLiveAgy := findAntigravityDiagnostic(i.diagnostics)
	staleOwner := i.antigravityOwnerGen != in.entryOwnerGen
	staleCarried := carriedReady && (i.antigravityWithdrawn ||
		!hasLiveAgy || liveAgy.Status != "ready" ||
		(in.hasInAgy && provider.AntigravityCarriedLacksContinuity(liveAgy, in.inAgy)))
	if staleOwner || staleCarried {
		dec.diagnostics, dec.nextProviders, dec.nextRuntimes = preserveLiveAntigravityOverStale(
			dec.diagnostics, dec.nextProviders, dec.nextRuntimes, i.diagnostics, i.providers, catalog,
		)
		dec.freshAgy = false
		dec.preservedLive = true
		return dec
	}
	if !in.hasInAgy {
		return dec
	}
	i.applyAntigravityCommitStateLocked(in, liveAgy, hasLiveAgy, carriedReady, &dec)
	return dec
}

func (i *runtimeInventory) applyAntigravityCommitStateLocked(
	in antigravityCommitInputs,
	liveAgy provider.RuntimeDiagnostic,
	hasLiveAgy, carriedReady bool,
	dec *antigravityCommitDecision,
) {
	inAgy := in.inAgy
	execStillValid := in.execValid && !inAgy.AntigravityExecutableWithdrawn
	if inAgy.Status == "ready" && execStillValid {
		execStillValid = provider.FastVerifyAntigravityExecutableUnchanged(inAgy, in.inspectedExec)
	}
	carriedOwnerMismatch := carriedReady && inAgy.Status == "ready" &&
		in.agyFP.Configured && i.hasAntigravityCredFP &&
		!in.agyFP.Inconclusive && in.agyFP.Fingerprint != "" && in.agyFP.Fingerprint != i.antigravityCredFP
	if (inAgy.Status == "ready" && (in.earlyOwnershipRejected || carriedOwnerMismatch || !execStillValid)) ||
		inAgy.AntigravityExecutableWithdrawn {
		execWithdrawn := !execStillValid || inAgy.AntigravityExecutableWithdrawn
		placeholder := provider.QuarantinedAntigravityDiagnostic(inAgy, execWithdrawn)
		dec.diagnostics, dec.nextProviders, dec.nextRuntimes = quarantineReadyAntigravityForCommit(
			dec.diagnostics, dec.nextProviders, dec.nextRuntimes, placeholder,
		)
		if i.lkgCache != nil {
			i.lkgCache.Invalidate("antigravity")
		}
		i.markAntigravityWithdrawnLocked()
		if hasLiveAgy && liveAgy.Status == "ready" {
			rejGen, rejRev, hasCutoff := i.sampleAntigravityRefusalCutoffLocked()
			i.invalidateAntigravityRefusalsAtCutoffLocked(rejGen, rejRev, hasCutoff)
			dec.notifyCredChanged = true
			i.hasDirtyDaemonInventory = true
		}
		dec.scheduleUrgentAgy = true
		dec.freshAgy = false
		return
	}
	if inAgy.Status == "ready" {
		i.applyReadyAntigravityCommitLocked(in, liveAgy, hasLiveAgy, dec)
		return
	}
	i.applyNonReadyAntigravityCommitLocked(inAgy, liveAgy, hasLiveAgy, dec)
}

func (i *runtimeInventory) applyReadyAntigravityCommitLocked(
	in antigravityCommitInputs,
	liveAgy provider.RuntimeDiagnostic,
	hasLiveAgy bool,
	dec *antigravityCommitDecision,
) {
	inAgy := in.inAgy
	if !dec.freshAgy || inAgy.AccountIdentityInconclusive {
		if in.execValid {
			dec.hasExecCheck = true
			dec.execCheckDiag = inAgy
			dec.execCheckInfo = in.inspectedExec
		}
		return
	}
	switched := antigravityReadyAccountChanged(i.diagnostics, dec.diagnostics)
	nextHash := strings.TrimSpace(inAgy.AccountKeyHash)
	if switched {
		if i.lkgCache != nil {
			if nextHash != "" {
				i.lkgCache.InvalidateIfAccountNot("antigravity", nextHash)
			} else {
				i.lkgCache.Invalidate("antigravity")
			}
		}
		rejGen, rejRev, hasCutoff := i.sampleAntigravityRefusalCutoffLocked()
		i.invalidateAntigravityRefusalsAtCutoffLocked(rejGen, rejRev, hasCutoff)
		i.antigravityOwnerGen++
	} else if i.antigravityWithdrawn || !hasLiveAgy || liveAgy.Status != "ready" {
		i.antigravityOwnerGen++
	}
	if i.lkgCache != nil && len(inAgy.Models) > 0 && nextHash != "" {
		i.lkgCache.SaveFromDiagnostic(inAgy)
	}
	i.antigravityWithdrawn = false
	if in.hasVerifiedOwnerFP {
		i.antigravityCredFP = in.verifiedOwnerFP
		i.hasAntigravityCredFP = true
	}
	i.antigravityExecInfo = in.inspectedExec
	i.hasAntigravityExecInfo = true
	dec.hasExecCheck = true
	dec.execCheckDiag = inAgy
	dec.execCheckInfo = in.inspectedExec
}

func (i *runtimeInventory) applyNonReadyAntigravityCommitLocked(
	inAgy, liveAgy provider.RuntimeDiagnostic,
	hasLiveAgy bool,
	dec *antigravityCommitDecision,
) {
	if inAgy.Status == "authentication_required" || inAgy.Status == "not_installed" || inAgy.Status == "incompatible" {
		if i.lkgCache != nil {
			i.lkgCache.Invalidate("antigravity")
		}
		if hasLiveAgy && liveAgy.Status == "ready" {
			rejGen, rejRev, hasCutoff := i.sampleAntigravityRefusalCutoffLocked()
			i.invalidateAntigravityRefusalsAtCutoffLocked(rejGen, rejRev, hasCutoff)
			i.antigravityOwnerGen++
		}
		i.antigravityWithdrawn = true
		i.antigravityCredFP = ""
		i.hasAntigravityCredFP = false
		i.hasAntigravityExecInfo = false
		return
	}
	if inAgy.Status != "error" || inAgy.AccountObservationCached {
		return
	}
	nextHash := strings.TrimSpace(inAgy.AccountKeyHash)
	if i.lkgCache != nil {
		if nextHash != "" {
			i.lkgCache.InvalidateIfAccountNot("antigravity", nextHash)
		} else if inAgy.AccountIdentityKnown || inAgy.AntigravityLoginSource != "" || inAgy.AccountIdentityInconclusive {
			i.lkgCache.Invalidate("antigravity")
		}
	}
	pubAgy, hasPubAgy := findAntigravityDiagnostic(i.publishedDiagnostics)
	conflict := (hasLiveAgy && provider.AntigravityIdentityConflictsWithPrevious(liveAgy, inAgy)) ||
		(hasPubAgy && provider.AntigravityIdentityConflictsWithPrevious(pubAgy, inAgy))
	if conflict {
		if agyIdx := slices.IndexFunc(dec.diagnostics, func(d provider.RuntimeDiagnostic) bool {
			return d.Type == "antigravity"
		}); agyIdx >= 0 {
			dec.diagnostics[agyIdx].Models = nil
			dec.diagnostics[agyIdx].AvailableCommands = nil
			dec.diagnostics[agyIdx].ModelCatalogError = ""
		}
		dec.notifyCredChanged = true
	}
	if (hasLiveAgy && liveAgy.Status == "ready") || conflict {
		rejGen, rejRev, hasCutoff := i.sampleAntigravityRefusalCutoffLocked()
		i.invalidateAntigravityRefusalsAtCutoffLocked(rejGen, rejRev, hasCutoff)
		i.markAntigravityWithdrawnLocked()
	}
}

func (i *runtimeInventory) stageUnchangedPublishLocked(
	dec antigravityCommitDecision,
	next provider.DiscoveryResult,
	catalog *lingercontext.ProviderCatalog,
	ctrl *controlController,
	runDaemonIdentityHooks bool,
	clonedRuntimes []string,
	clonedDiagnostics []provider.RuntimeDiagnostic,
	nextKeyHash string,
) (pendingInventoryPublish, bool) {
	i.runtimes = clonedRuntimes
	i.diagnostics = clonedDiagnostics
	i.plugins = next.PluginInventory
	syncKeyHash := !antigravityObservationCached(clonedDiagnostics) && i.publishedAntigravityKeyHash != nextKeyHash
	needsSync := syncKeyHash ||
		dec.nextProviders != nil ||
		ctrl != nil ||
		(runDaemonIdentityHooks && !dec.preservedLive && !antigravityObservationCached(clonedDiagnostics)) ||
		dec.notifyCredChanged
	if !needsSync {
		return pendingInventoryPublish{}, false
	}
	i.publishGen++
	return pendingInventoryPublish{
		ownerGen:                  i.antigravityOwnerGen,
		publishGen:                i.publishGen,
		diagnostics:               slices.Clone(clonedDiagnostics),
		nextAntigravityKeyHash:    nextKeyHash,
		antigravityFresh:          dec.freshAgy,
		runDaemonIdentityHooks:    runDaemonIdentityHooks,
		preservedLive:             dec.preservedLive,
		syncUnchangedKeyHashOnly:  true,
		notifyCredentialsChanged:  dec.notifyCredChanged,
		targetCatalog:             catalog,
		targetController:          ctrl,
		targetProviders:           cloneProviderInstallations(dec.nextProviders),
		scheduleUrgentAntigravity: dec.scheduleUrgentAgy,
	}, true
}

// commitAndPublish executes the single-snapshot, single-owner commit path:
//  1. Off-lock: captures ONE coherent fingerprint + executable inspection snapshot.
//  2. Under inventory.mu: validates sourceOwnerGen CAS fence, verifies O(1)
//     executable unchanged, filters rejected models from the single snapshot,
//     dedupes, commits local targets + LKG cache + ownerGen + publishGen.
//  3. Under publishMu: re-verifies (ownerGen, publishGen) and O(1) executable
//     validity, then dispatches monotonically to localDaemon without holding
//     inventory.mu across network/stream sends.
func (i *runtimeInventory) commitAndPublish(
	publishCtx context.Context,
	nextProviders map[string]lingercontext.ProviderInstallation,
	nextRuntimes []string,
	next provider.DiscoveryResult,
	providerCatalog *lingercontext.ProviderCatalog,
	controller *controlController,
	runDaemonIdentityHooks bool,
) ([]provider.RuntimeDiagnostic, bool, error) {
	in := i.prepareAntigravityCommitInputs(next)

	i.mu.Lock()
	catalog := providerCatalog
	if catalog == nil {
		catalog = i.providerCatalog
	}
	ctrl := controller
	if ctrl == nil {
		ctrl = i.controller
	}
	dec := i.reconcileAntigravityCommitLocked(in, nextProviders, nextRuntimes, catalog)

	visible := i.visibleDiagnosticsWithSnapshotLocked(dec.diagnostics, in.observedFPs)
	nextGateway, err := gatewayDiagnosticsPayload(visible)
	if err != nil {
		i.mu.Unlock()
		return nil, false, err
	}
	encoded, err := provider.DiagnosticsJSON(visible)
	if err != nil {
		i.mu.Unlock()
		return nil, false, err
	}

	clonedRuntimes := slices.Clone(dec.nextRuntimes)
	clonedDiagnostics := slices.Clone(dec.diagnostics)
	nextKeyHash := antigravityAccountKeyHashFromDiagnostics(clonedDiagnostics)
	if dec.nextProviders != nil {
		i.providers = cloneProviderInstallations(dec.nextProviders)
	}
	onRej := i.onRejected

	if !i.hasDirtyDaemonInventory && i.hasPublished &&
		slices.Equal(i.publishedRuntimes, clonedRuntimes) &&
		bytes.Equal(i.publishedGateway, nextGateway) &&
		reflect.DeepEqual(i.publishedPlugins, next.PluginInventory) {
		pending, needsSync := i.stageUnchangedPublishLocked(
			dec, next, catalog, ctrl, runDaemonIdentityHooks,
			clonedRuntimes, clonedDiagnostics, nextKeyHash,
		)
		i.mu.Unlock()
		if needsSync {
			_ = i.executeFencedPublish(publishCtx, pending, false)
		}
		if dec.scheduleUrgentAgy && onRej != nil {
			onRej("antigravity")
		}
		return nil, false, nil
	}

	previousDiagnostics := slices.Clone(i.publishedDiagnostics)
	i.runtimes = clonedRuntimes
	i.diagnostics = clonedDiagnostics
	i.plugins = next.PluginInventory
	i.revision++
	i.publishGen++
	pending := pendingInventoryPublish{
		ownerGen:                  i.antigravityOwnerGen,
		publishGen:                i.publishGen,
		revision:                  i.revision,
		runtimes:                  slices.Clone(clonedRuntimes),
		encoded:                   encoded,
		gatewayPayload:            nextGateway,
		observations:              runtimeObservations(i.computer, visible, i.revision),
		plugins:                   next.PluginInventory,
		diagnostics:               slices.Clone(clonedDiagnostics),
		nextAntigravityKeyHash:    nextKeyHash,
		antigravityFresh:          dec.freshAgy,
		runDaemonIdentityHooks:    runDaemonIdentityHooks,
		preservedLive:             dec.preservedLive,
		notifyCredentialsChanged:  dec.notifyCredChanged,
		targetCatalog:             catalog,
		targetController:          ctrl,
		targetProviders:           cloneProviderInstallations(dec.nextProviders),
		execCheckDiag:             dec.execCheckDiag,
		execCheckInfo:             dec.execCheckInfo,
		hasExecCheck:              dec.hasExecCheck,
		scheduleUrgentAntigravity: dec.scheduleUrgentAgy,
	}
	i.mu.Unlock()

	pubErr := i.executeFencedPublish(publishCtx, pending, true)
	if dec.scheduleUrgentAgy && onRej != nil {
		onRej("antigravity")
	}
	if pubErr != nil {
		return nil, false, pubErr
	}
	return previousDiagnostics, true, nil
}
