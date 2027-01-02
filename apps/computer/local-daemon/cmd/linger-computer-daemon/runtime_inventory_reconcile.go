package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

var _ provider.AntigravityOwnerCoordinator = (*runtimeInventory)(nil)

// pendingInventoryPublish captures one immutable, coherent locked snapshot
// committed under inventory.mu and dispatched strictly monotonically under
// publishMu (publishMu -> inventory.mu -> lkgCache.mu / rejected.mu).
type pendingInventoryPublish struct {
	ownerGen                  uint64
	publishGen                uint64
	revision                  uint64
	runtimes                  []string
	encoded                   json.RawMessage
	gatewayPayload            []byte
	observations              []transport.RegistrationObservation
	plugins                   *wire.PluginInventory
	diagnostics               []provider.RuntimeDiagnostic
	nextAntigravityKeyHash    string
	antigravityFresh          bool
	runDaemonIdentityHooks    bool
	preservedLive             bool
	syncUnchangedKeyHashOnly  bool
	notifyCredentialsChanged  bool
	notifyCredentialSwitch    bool
	switchPrevFP              string
	switchCurrFP              string
	overrideDaemon            *daemon.Daemon
	targetCatalog             *lingercontext.ProviderCatalog
	targetController          *controlController
	targetProviders           map[string]lingercontext.ProviderInstallation
	execCheckDiag             provider.RuntimeDiagnostic
	execCheckInfo             localworkspace.AntigravityExecutableInspection
	hasExecCheck              bool
	scheduleUrgentAntigravity bool
}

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
	diagnostics := slices.Clone(next.Diagnostics)
	entryOwnerGen := next.AntigravitySourceOwnerGen
	if !next.HasAntigravitySourceOwnerGen {
		entryOwnerGen = i.CurrentAntigravityOwnerGen()
	}

	var observedFPs map[string]provider.ObservedRuntimeFingerprint
	if i.rejected != nil {
		observedFPs = i.rejected.ObserveFingerprintsUnlocked(collectDiagnosticRuntimeTypes(diagnostics), true)
	}
	agyFP := observedFPs["antigravity"]

	inAgy, hasInAgy := findAntigravityDiagnostic(diagnostics)
	freshAgy := !antigravityObservationCached(diagnostics)
	var (
		inspectedExec          localworkspace.AntigravityExecutableInspection
		execValid              = true
		verifiedOwnerFP        string
		hasVerifiedOwnerFP     bool
		earlyOwnershipRejected bool
	)
	if hasInAgy && inAgy.Status == "ready" {
		inspectedExec, execValid = provider.InspectAntigravityDiagnosticExecutable(inAgy)
		if freshAgy && agyFP.Configured {
			probeFP := strings.TrimSpace(inAgy.AntigravityObservedFingerprint)
			if probeFP != "" {
				if agyFP.Inconclusive || agyFP.Fingerprint == "" || probeFP != agyFP.Fingerprint {
					earlyOwnershipRejected = true
				} else {
					verifiedOwnerFP = probeFP
					hasVerifiedOwnerFP = true
				}
			} else if !agyFP.Inconclusive && agyFP.Fingerprint != "" {
				verifiedOwnerFP = agyFP.Fingerprint
				hasVerifiedOwnerFP = true
			}
		}
	}

	i.mu.Lock()
	catalog := providerCatalog
	if catalog == nil {
		catalog = i.providerCatalog
	}
	ctrl := controller
	if ctrl == nil {
		ctrl = i.controller
	}
	carriedReady := isCarriedReadyAntigravity(diagnostics)
	liveAgy, hasLiveAgy := findAntigravityDiagnostic(i.diagnostics)
	staleOwner := i.antigravityOwnerGen != entryOwnerGen
	staleCarried := carriedReady && (i.antigravityWithdrawn ||
		!hasLiveAgy || liveAgy.Status != "ready" ||
		(hasInAgy && provider.AntigravityCarriedLacksContinuity(liveAgy, inAgy)))
	preservedLive := false
	if staleOwner || staleCarried {
		diagnostics, nextProviders, nextRuntimes = preserveLiveAntigravityOverStale(
			diagnostics, nextProviders, nextRuntimes, i.diagnostics, i.providers, catalog,
		)
		inAgy, hasInAgy = findAntigravityDiagnostic(diagnostics)
		freshAgy = false
		earlyOwnershipRejected = false
		verifiedOwnerFP, hasVerifiedOwnerFP = "", false
		preservedLive = true
	}

	var (
		notifyCredChanged bool
		scheduleUrgentAgy bool
		hasExecCheck      bool
		execCheckDiag     provider.RuntimeDiagnostic
		execCheckInfo     localworkspace.AntigravityExecutableInspection
	)
	if !preservedLive && hasInAgy {
		execStillValid := execValid && !inAgy.AntigravityExecutableWithdrawn
		if inAgy.Status == "ready" && execStillValid {
			execStillValid = provider.FastVerifyAntigravityExecutableUnchanged(inAgy, inspectedExec)
		}
		carriedOwnerMismatch := carriedReady && inAgy.Status == "ready" &&
			agyFP.Configured && i.hasAntigravityCredFP &&
			!agyFP.Inconclusive && agyFP.Fingerprint != "" && agyFP.Fingerprint != i.antigravityCredFP
		if (inAgy.Status == "ready" && (earlyOwnershipRejected || carriedOwnerMismatch || !execStillValid)) ||
			inAgy.AntigravityExecutableWithdrawn {
			execWithdrawn := !execStillValid || inAgy.AntigravityExecutableWithdrawn
			placeholder := provider.QuarantinedAntigravityDiagnostic(inAgy, execWithdrawn)
			diagnostics, nextProviders, nextRuntimes = quarantineReadyAntigravityForCommit(
				diagnostics, nextProviders, nextRuntimes, placeholder,
			)
			if i.lkgCache != nil {
				i.lkgCache.Invalidate("antigravity")
			}
			i.antigravityOwnerGen++
			i.antigravityWithdrawn = true
			i.antigravityCredFP = ""
			i.hasAntigravityCredFP = false
			i.hasAntigravityExecInfo = false
			if hasLiveAgy && liveAgy.Status == "ready" {
				rejGen, rejRev, hasCutoff := i.sampleAntigravityRefusalCutoffLocked()
				i.invalidateAntigravityRefusalsAtCutoffLocked(rejGen, rejRev, hasCutoff)
				notifyCredChanged = true
				i.hasDirtyDaemonInventory = true
			}
			scheduleUrgentAgy = true
			freshAgy = false
		} else if freshAgy && inAgy.Status == "ready" && !inAgy.AccountIdentityInconclusive {
			switched := antigravityReadyAccountChanged(i.diagnostics, diagnostics)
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
			if hasVerifiedOwnerFP {
				i.antigravityCredFP = verifiedOwnerFP
				i.hasAntigravityCredFP = true
			}
			i.antigravityExecInfo = inspectedExec
			i.hasAntigravityExecInfo = true
			hasExecCheck = true
			execCheckDiag = inAgy
			execCheckInfo = inspectedExec
		} else if inAgy.Status == "ready" {
			if execValid {
				hasExecCheck = true
				execCheckDiag = inAgy
				execCheckInfo = inspectedExec
			}
		} else if inAgy.Status == "authentication_required" || inAgy.Status == "not_installed" || inAgy.Status == "incompatible" {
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
		} else if inAgy.Status == "error" && !inAgy.AccountObservationCached {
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
				if agyIdx := slices.IndexFunc(diagnostics, func(d provider.RuntimeDiagnostic) bool {
					return d.Type == "antigravity"
				}); agyIdx >= 0 {
					diagnostics[agyIdx].Models = nil
					diagnostics[agyIdx].AvailableCommands = nil
					diagnostics[agyIdx].ModelCatalogError = ""
				}
				notifyCredChanged = true
			}
			if (hasLiveAgy && liveAgy.Status == "ready") || conflict {
				rejGen, rejRev, hasCutoff := i.sampleAntigravityRefusalCutoffLocked()
				i.invalidateAntigravityRefusalsAtCutoffLocked(rejGen, rejRev, hasCutoff)
				i.antigravityOwnerGen++
				i.antigravityWithdrawn = true
				i.antigravityCredFP = ""
				i.hasAntigravityCredFP = false
				i.hasAntigravityExecInfo = false
			}
		}
	}

	// Single coherent locked snapshot: filter, encode, and dedupe once.
	visible := i.visibleDiagnosticsWithSnapshotLocked(diagnostics, observedFPs)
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

	clonedRuntimes := slices.Clone(nextRuntimes)
	clonedDiagnostics := slices.Clone(diagnostics)
	nextKeyHash := antigravityAccountKeyHashFromDiagnostics(clonedDiagnostics)
	if nextProviders != nil {
		i.providers = cloneProviderInstallations(nextProviders)
	}
	onRej := i.onRejected

	if !i.hasDirtyDaemonInventory && i.hasPublished &&
		slices.Equal(i.publishedRuntimes, clonedRuntimes) &&
		bytes.Equal(i.publishedGateway, nextGateway) &&
		reflect.DeepEqual(i.publishedPlugins, next.PluginInventory) {
		i.runtimes = clonedRuntimes
		i.diagnostics = clonedDiagnostics
		i.plugins = next.PluginInventory
		syncKeyHash := !antigravityObservationCached(clonedDiagnostics) && i.publishedAntigravityKeyHash != nextKeyHash
		needsTargetOrDaemonSync := syncKeyHash ||
			nextProviders != nil ||
			ctrl != nil ||
			(runDaemonIdentityHooks && !preservedLive && !antigravityObservationCached(clonedDiagnostics)) ||
			notifyCredChanged
		var pending pendingInventoryPublish
		if needsTargetOrDaemonSync {
			i.publishGen++
			pending = pendingInventoryPublish{
				ownerGen:                  i.antigravityOwnerGen,
				publishGen:                i.publishGen,
				diagnostics:               slices.Clone(clonedDiagnostics),
				nextAntigravityKeyHash:    nextKeyHash,
				antigravityFresh:          freshAgy,
				runDaemonIdentityHooks:    runDaemonIdentityHooks,
				preservedLive:             preservedLive,
				syncUnchangedKeyHashOnly:  true,
				notifyCredentialsChanged:  notifyCredChanged,
				targetCatalog:             catalog,
				targetController:          ctrl,
				targetProviders:           cloneProviderInstallations(nextProviders),
				scheduleUrgentAntigravity: scheduleUrgentAgy,
			}
		}
		i.mu.Unlock()
		if needsTargetOrDaemonSync {
			_ = i.executeFencedPublish(publishCtx, pending, false)
		}
		if scheduleUrgentAgy && onRej != nil {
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
		antigravityFresh:          freshAgy,
		runDaemonIdentityHooks:    runDaemonIdentityHooks,
		preservedLive:             preservedLive,
		notifyCredentialsChanged:  notifyCredChanged,
		targetCatalog:             catalog,
		targetController:          ctrl,
		targetProviders:           cloneProviderInstallations(nextProviders),
		execCheckDiag:             execCheckDiag,
		execCheckInfo:             execCheckInfo,
		hasExecCheck:              hasExecCheck,
		scheduleUrgentAntigravity: scheduleUrgentAgy,
	}
	i.mu.Unlock()

	pubErr := i.executeFencedPublish(publishCtx, pending, true)
	if scheduleUrgentAgy && onRej != nil {
		onRej("antigravity")
	}
	if pubErr != nil {
		return nil, false, pubErr
	}
	return previousDiagnostics, true, nil
}

// executeFencedPublish serializes all downstream localDaemon updates under
// publishMu (strictly outer to inventory.mu) and verifies (ownerGen, publishGen)
// before every mutation so delayed withdrawals or stale commits never clobber
// a newer verified owner in localDaemon.
func (i *runtimeInventory) executeFencedPublish(ctx context.Context, pending pendingInventoryPublish, sendInventory bool) error {
	if ctx == nil {
		ctx = context.Background()
	}
	i.publishMu.Lock()
	defer i.publishMu.Unlock()

	i.mu.Lock()
	if i.antigravityOwnerGen != pending.ownerGen || i.publishGen != pending.publishGen {
		i.mu.Unlock()
		return nil
	}
	d := pending.overrideDaemon
	if d == nil {
		d = i.daemon
	}
	testHook := i.testBeforePublishSend
	i.mu.Unlock()

	if testHook != nil {
		testHook(pending.ownerGen, pending.publishGen)
	}

	// Re-check mid-publish executable validity right before sending to Gateway.
	if sendInventory && pending.hasExecCheck &&
		!provider.FastVerifyAntigravityExecutableUnchanged(pending.execCheckDiag, pending.execCheckInfo) {
		var observedFPs map[string]provider.ObservedRuntimeFingerprint
		if i.rejected != nil {
			observedFPs = i.rejected.ObserveFingerprintsUnlocked(collectDiagnosticRuntimeTypes(pending.diagnostics), false)
		}
		i.mu.Lock()
		if i.antigravityOwnerGen != pending.ownerGen || i.publishGen != pending.publishGen {
			i.mu.Unlock()
			return nil
		}
		rejGen, rejRev, hasCutoff := i.sampleAntigravityRefusalCutoffLocked()
		withdrawn, staged := i.stageAntigravityWithdrawalLocked("", true, observedFPs)
		i.invalidateAntigravityRefusalsAtCutoffLocked(rejGen, rejRev, hasCutoff)
		onRej := i.onRejected
		if !staged {
			i.mu.Unlock()
			if onRej != nil {
				onRej("antigravity")
			}
			return nil
		}
		withdrawn.notifyCredentialsChanged = true
		pending = withdrawn
		if pending.overrideDaemon == nil {
			d = i.daemon
		}
		i.mu.Unlock()
		if onRej != nil {
			defer onRej("antigravity")
		}
	}

	// Final CAS re-check after test hook / executable check before touching daemon.
	i.mu.Lock()
	if i.antigravityOwnerGen != pending.ownerGen || i.publishGen != pending.publishGen {
		i.mu.Unlock()
		return nil
	}
	if d == nil {
		d = i.daemon
	}
	i.mu.Unlock()

	// Serialized under publishMu: reconcile Daemon BEFORE replacing ProviderCatalog,
	// apply catalog + controller targets only while still current under i.mu,
	// then confirm observed account before Gateway send so even a transient
	// Gateway publish error keeps local targets and QuotaCooldown coherent.
	shouldReconcileDaemon := pending.runDaemonIdentityHooks && !pending.preservedLive &&
		!pending.notifyCredentialsChanged && !pending.notifyCredentialSwitch
	if shouldReconcileDaemon && d != nil {
		d.ReconcileAntigravityDiscoveryBeforeCatalog(pending.diagnostics)
	}
	if pending.targetCatalog != nil && pending.targetProviders != nil || pending.targetController != nil {
		i.mu.Lock()
		stillCurrent := i.antigravityOwnerGen == pending.ownerGen && i.publishGen == pending.publishGen
		if stillCurrent {
			if pending.targetCatalog != nil && pending.targetProviders != nil {
				pending.targetCatalog.Replace(pending.targetProviders)
			}
			if pending.targetController != nil {
				pending.targetController.UpdateDiagnostics(pending.diagnostics)
			}
		}
		i.mu.Unlock()
		if !stillCurrent {
			return nil
		}
	}
	if shouldReconcileDaemon && d != nil && !antigravityObservationCached(pending.diagnostics) && pending.nextAntigravityKeyHash != "" {
		d.ConfirmAntigravityObservedAccount(pending.nextAntigravityKeyHash)
	}

	if pending.syncUnchangedKeyHashOnly {
		if d != nil {
			if !antigravityObservationCached(pending.diagnostics) {
				d.SyncAntigravityAccountKeyHash(pending.nextAntigravityKeyHash)
			}
			if pending.notifyCredentialsChanged {
				d.NotifyAntigravityCredentialsChanged()
			}
		}
		i.mu.Lock()
		if i.antigravityOwnerGen == pending.ownerGen && i.publishGen == pending.publishGen {
			if !antigravityObservationCached(pending.diagnostics) {
				i.publishedAntigravityKeyHash = pending.nextAntigravityKeyHash
				i.publishedDiagnostics = slices.Clone(pending.diagnostics)
			}
		}
		i.mu.Unlock()
		return nil
	}

	if sendInventory {
		if d != nil {
			if err := d.UpdateRuntimeInventoryWithAntigravityObservation(
				ctx,
				pending.runtimes,
				pending.encoded,
				pending.observations,
				pending.nextAntigravityKeyHash,
				pending.antigravityFresh,
				pending.plugins,
			); err != nil {
				i.mu.Lock()
				if i.publishGen == pending.publishGen {
					i.hasDirtyDaemonInventory = true
				}
				i.mu.Unlock()
				return err
			}
		}

		i.mu.Lock()
		stillCurrent := i.antigravityOwnerGen == pending.ownerGen && i.publishGen == pending.publishGen
		if stillCurrent {
			i.hasDirtyDaemonInventory = false
			i.hasPublished = true
			i.publishedRuntimes = slices.Clone(pending.runtimes)
			i.publishedGateway = slices.Clone(pending.gatewayPayload)
			i.publishedDiagnostics = slices.Clone(pending.diagnostics)
			i.publishedAntigravityKeyHash = pending.nextAntigravityKeyHash
			i.publishedPlugins = pending.plugins
		}
		i.mu.Unlock()

		if !stillCurrent {
			return nil
		}
	}

	if d != nil {
		if pending.notifyCredentialSwitch && pending.switchPrevFP != "" && pending.switchCurrFP != "" {
			d.NotifyAntigravityCredentialSwitch(pending.switchPrevFP, pending.switchCurrFP)
		} else if pending.notifyCredentialsChanged {
			d.NotifyAntigravityCredentialsChanged()
		}
	}
	return nil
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
