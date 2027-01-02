package main

import (
	"context"
	"encoding/json"
	"slices"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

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

func (i *runtimeInventory) recheckMidPublishExecutable(
	pending pendingInventoryPublish,
) (nextPending pendingInventoryPublish, d *daemon.Daemon, onRej func(string), proceed bool) {
	if provider.FastVerifyAntigravityExecutableUnchanged(pending.execCheckDiag, pending.execCheckInfo) {
		return pending, nil, nil, true
	}
	var observedFPs map[string]provider.ObservedRuntimeFingerprint
	if i.rejected != nil {
		observedFPs = i.rejected.ObserveFingerprintsUnlocked(collectDiagnosticRuntimeTypes(pending.diagnostics), false)
	}
	i.mu.Lock()
	if i.antigravityOwnerGen != pending.ownerGen || i.publishGen != pending.publishGen {
		i.mu.Unlock()
		return pendingInventoryPublish{}, nil, nil, false
	}
	rejGen, rejRev, hasCutoff := i.sampleAntigravityRefusalCutoffLocked()
	withdrawn, staged := i.stageAntigravityWithdrawalLocked("", true, observedFPs)
	i.invalidateAntigravityRefusalsAtCutoffLocked(rejGen, rejRev, hasCutoff)
	onRej = i.onRejected
	if !staged {
		i.mu.Unlock()
		if onRej != nil {
			onRej("antigravity")
		}
		return pendingInventoryPublish{}, nil, nil, false
	}
	withdrawn.notifyCredentialsChanged = true
	if withdrawn.overrideDaemon == nil {
		d = i.daemon
	}
	i.mu.Unlock()
	return withdrawn, d, onRej, true
}

func (i *runtimeInventory) syncPublishTargets(d *daemon.Daemon, pending pendingInventoryPublish) bool {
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
			return false
		}
	}
	if shouldReconcileDaemon && d != nil && !antigravityObservationCached(pending.diagnostics) && pending.nextAntigravityKeyHash != "" {
		d.ConfirmAntigravityObservedAccount(pending.nextAntigravityKeyHash)
	}
	return true
}

func (i *runtimeInventory) finishUnchangedKeyHashPublish(d *daemon.Daemon, pending pendingInventoryPublish) {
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
}

func (i *runtimeInventory) sendFencedInventoryToDaemon(
	ctx context.Context,
	d *daemon.Daemon,
	pending pendingInventoryPublish,
) (stillCurrent bool, err error) {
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
			return false, err
		}
	}
	i.mu.Lock()
	stillCurrent = i.antigravityOwnerGen == pending.ownerGen && i.publishGen == pending.publishGen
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
	return stillCurrent, nil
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

	if sendInventory && pending.hasExecCheck {
		var (
			nextDaemon *daemon.Daemon
			onRej      func(string)
			proceed    bool
		)
		pending, nextDaemon, onRej, proceed = i.recheckMidPublishExecutable(pending)
		if !proceed {
			return nil
		}
		if nextDaemon != nil {
			d = nextDaemon
		}
		if onRej != nil {
			defer onRej("antigravity")
		}
	}

	i.mu.Lock()
	if i.antigravityOwnerGen != pending.ownerGen || i.publishGen != pending.publishGen {
		i.mu.Unlock()
		return nil
	}
	if d == nil {
		d = i.daemon
	}
	i.mu.Unlock()

	if !i.syncPublishTargets(d, pending) {
		return nil
	}
	if pending.syncUnchangedKeyHashOnly {
		i.finishUnchangedKeyHashPublish(d, pending)
		return nil
	}
	if sendInventory {
		stillCurrent, err := i.sendFencedInventoryToDaemon(ctx, d, pending)
		if err != nil || !stillCurrent {
			return err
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
