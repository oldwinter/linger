package localmodels

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"strings"
	"sync"
	"time"

	lmredact "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// ManagedPiDefaultModel returns the configured default provider/model pair from
// the managed Pi profile's settings.json, or "" when unset.
func ManagedPiDefaultModel(stateDir string) string {
	if strings.TrimSpace(stateDir) == "" {
		return ""
	}
	settings := readManagedPiSettings(ManagedPiDir(stateDir))
	providerID := strings.TrimSpace(settings.DefaultProvider)
	modelID := strings.TrimSpace(settings.DefaultModel)
	if providerID == "" || modelID == "" {
		return ""
	}
	return providerID + "/" + modelID
}

// IdleModelUnloadFailure records why one target model could not be unloaded.
type IdleModelUnloadFailure struct {
	ModelID string
	Code    string
	Reason  string
}

// IdleModelUnloadReport summarizes a safe lock-checked idle model unload pass.
type IdleModelUnloadReport struct {
	Requested      int
	Confirmed      int
	SkippedBusy    int
	Failed         int
	ReclaimedBytes int64
	Failures       []IdleModelUnloadFailure
}

func (l *Library) rowByIDLocked(modelID string) *wire.LocalModel {
	return l.rowLocked(func(item wire.LocalModel) bool { return item.ID == modelID })
}

func (l *Library) rowByPiModelLocked(piModel string) *wire.LocalModel {
	return l.rowLocked(func(item wire.LocalModel) bool {
		return sameLocalPiModel(item.PiModel, piModel)
	})
}

// ErrModelInUse reports that a local model cannot be unloaded or reset because
// it has active inference use leases or another unload reservation is already
// in progress for the same model.
var ErrModelInUse = errors.New("model has active inference requests or an unload in progress")

func (l *Library) markUnloadingLocked(id string) {
	if l.unloading == nil {
		l.unloading = make(map[string]int)
	}
	l.unloading[id]++
	if l.unloadEpoch == nil {
		l.unloadEpoch = make(map[string]uint64)
	}
	l.unloadEpoch[id]++
}

type memoryArbiterUnloadBarrier interface {
	BeginModelUnloadForContext(ctx context.Context, keys []string, force bool) (func(), error)
	BeginCorrectiveModelUnload(keys []string) func()
	HasActiveModelUnload(keys ...string) bool
}

func (l *Library) pushArbiterUnloadReleaseLocked(ids []string, releaseArb func()) {
	if releaseArb == nil || len(ids) == 0 {
		return
	}
	if l.unloadingArb == nil {
		l.unloadingArb = make(map[string][]func(), len(ids))
	}
	remaining := len(ids)
	releaseOne := func() {
		remaining--
		if remaining == 0 {
			releaseArb()
		}
	}
	for _, id := range ids {
		l.unloadingArb[id] = append(l.unloadingArb[id], releaseOne)
	}
}

func (l *Library) isArbiterUnloadingLocked(modelID string) bool {
	if modelID == "" {
		return false
	}
	if arb := l.memoryArbiter(); arb != nil {
		if checker, ok := arb.(interface{ HasActiveModelUnload(keys ...string) bool }); ok {
			if checker.HasActiveModelUnload(modelID, NormalizeOMLXModelID(modelID)) {
				return true
			}
		}
	}
	return false
}

// reserveCorrectiveUnloadLocked increments the reference-counted unload barrier
// and unload epoch for id without rejecting concurrent unload reservations,
// cancels background prefetch and probes, detaches prefix warm-ups, and
// returns an idempotent release callback, any invalidated PiModel selectors,
// and warm-up cancellation callbacks to invoke AFTER releasing l.mu.
// Caller holds l.mu.
func (l *Library) reserveCorrectiveUnloadLocked(id string) (func(), []string, []context.CancelFunc) {
	id = strings.TrimSpace(id)
	if id == "" {
		return func() {}, nil, nil
	}
	if arb := l.memoryArbiter(); arb != nil {
		if barrier, ok := arb.(memoryArbiterUnloadBarrier); ok {
			releaseArb := barrier.BeginCorrectiveModelUnload([]string{id})
			l.pushArbiterUnloadReleaseLocked([]string{id}, releaseArb)
		}
	}
	l.markUnloadingLocked(id)
	l.cancelBackgroundPrefetchLocked()
	var cancels []context.CancelFunc
	if probeCancel := l.detachProbeCancelLocked(id); probeCancel != nil {
		cancels = append(cancels, probeCancel)
	}
	invalidated, warmupCancels := l.cancelPrefixWarmupLocked(id)
	cancels = append(cancels, warmupCancels...)
	var once sync.Once
	release := func() {
		once.Do(func() {
			l.mu.Lock()
			l.clearUnloadingLocked(id)
			l.mu.Unlock()
		})
	}
	return release, invalidated, cancels
}

func (l *Library) notifyLifecycleWaitersLocked() {
	if l.unloadWaitCh != nil {
		close(l.unloadWaitCh)
		l.unloadWaitCh = nil
	}
}

func (l *Library) hasPendingLifecycleTransitionLocked() bool {
	if len(l.unloading) > 0 {
		return true
	}
	for _, overlay := range l.engineUpgrades {
		if overlay != nil && overlay.restarting {
			return true
		}
	}
	return false
}

func (l *Library) clearUnloadingLocked(id string) {
	if stack := l.unloadingArb[id]; len(stack) > 0 {
		fn := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if len(stack) == 0 {
			delete(l.unloadingArb, id)
		} else {
			l.unloadingArb[id] = stack
		}
		fn()
	}
	if l.unloading == nil {
		return
	}
	if count := l.unloading[id]; count > 1 {
		l.unloading[id] = count - 1
		return
	}
	delete(l.unloading, id)
	l.notifyLifecycleWaitersLocked()
}

// tryReserveUnloadLocked atomically verifies active use leases, load
// reservations, and single-flight unload exclusivity under l.mu for all
// modelIDs together. When force is false, any active lease rejects the
// reservation with ErrModelInUse. Any already in-flight unload or load
// reservation for the same model is also rejected so concurrent lifecycles
// never collide or prematurely clear each other's barrier.
func (l *Library) tryReserveUnloadLocked(modelIDs []string, force bool) (func(), error) {
	return l.tryReserveUnloadContextWithOwnedReservationLocked(context.Background(), modelIDs, force, nil)
}

func (l *Library) tryReserveUnloadContextLocked(ctx context.Context, modelIDs []string, force bool) (func(), error) {
	return l.tryReserveUnloadContextWithOwnedReservationLocked(ctx, modelIDs, force, nil)
}

// tryReserveUnloadWithOwnedReservationLocked enforces the same exclusivity as
// tryReserveUnloadLocked while permitting the caller's own ownedReservation
// (such as a load or reload resetting its own model) and still rejecting any
// peer model's active load reservation.
func (l *Library) tryReserveUnloadWithOwnedReservationLocked(modelIDs []string, force bool, ownedReservation *loadReservation) (func(), error) {
	return l.tryReserveUnloadContextWithOwnedReservationLocked(context.Background(), modelIDs, force, ownedReservation)
}

func (l *Library) tryReserveUnloadContextWithOwnedReservationLocked(ctx context.Context, modelIDs []string, force bool, ownedReservation *loadReservation) (func(), error) {
	unique := make([]string, 0, len(modelIDs))
	seen := make(map[string]struct{}, len(modelIDs))
	for _, raw := range modelIDs {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	if len(unique) == 0 {
		return func() {}, nil
	}
	for _, id := range unique {
		if !force && l.hasActiveLeasesLocked(id) {
			return nil, ErrModelInUse
		}
		if l.unloading[id] > 0 {
			return nil, ErrModelInUse
		}
		if res := l.loadReservations[id]; res != nil && res != ownedReservation {
			return nil, ErrModelInUse
		}
	}
	if arb := l.memoryArbiter(); arb != nil {
		if barrier, ok := arb.(memoryArbiterUnloadBarrier); ok {
			releaseArb, busyErr := barrier.BeginModelUnloadForContext(ctx, unique, force)
			if busyErr != nil {
				return nil, ErrModelInUse
			}
			l.pushArbiterUnloadReleaseLocked(unique, releaseArb)
		}
	}
	if l.unloading == nil {
		l.unloading = make(map[string]int, len(unique))
	}
	if l.unloadEpoch == nil {
		l.unloadEpoch = make(map[string]uint64, len(unique))
	}
	for _, id := range unique {
		l.unloading[id]++
		l.unloadEpoch[id]++
	}
	l.cancelBackgroundPrefetchLocked()
	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			for _, id := range unique {
				l.clearUnloadingLocked(id)
			}
			l.mu.Unlock()
		})
	}, nil
}

// HasPendingUnload reports whether any local model is currently reserved for
// unloading or engine restart so callers never race into a shutting-down or
// restarting model server.
func (l *Library) HasPendingUnload() bool {
	if l == nil {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.hasPendingLifecycleTransitionLocked()
}

// WaitPendingUnloads blocks until all currently reserved model unloads and
// engine restarts have finished updating state and syncing pi-profile, or ctx
// is canceled.
func (l *Library) WaitPendingUnloads(ctx context.Context) error {
	if l == nil {
		return nil
	}
	for {
		l.mu.Lock()
		if l.closed || !l.hasPendingLifecycleTransitionLocked() {
			l.mu.Unlock()
			return nil
		}
		if l.unloadWaitCh == nil {
			l.unloadWaitCh = make(chan struct{})
		}
		waitCh := l.unloadWaitCh
		l.mu.Unlock()
		select {
		case <-waitCh:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func isDefaultPiSelector(piModel string) bool {
	trimmed := strings.TrimSpace(piModel)
	return trimmed == "" || trimmed == "pi-default" || trimmed == "default"
}

// ResolveDefaultLocalPiModel resolves the concrete local library Pi model
// selector for an empty or "pi-default" Pi request using the managed Pi
// default, configured local model-source overlay, active loaded model, or
// catalog-eligible idle local model (e.g. right after the last model unloaded).
// Returns "" when explicitly configured for a non-local mode (BYOK/subscription)
// or when no local model is available.
func (l *Library) ResolveDefaultLocalPiModel() string {
	if l == nil {
		return ""
	}
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return ""
	}
	stateDir := l.effectiveStateDir()
	var loadedModel, fallbackLoaded, catalogModel string
	if l.current != nil {
		for _, m := range l.current.Models {
			if m.PiModel == "" {
				continue
			}
			if m.State == "loaded" {
				if !l.isUnloadingLocked(m.ID) && !l.isEngineRestartingLocked(m.ID) && loadedModel == "" {
					loadedModel = NormalizeLocalPiModel(m.PiModel)
				} else if fallbackLoaded == "" {
					fallbackLoaded = NormalizeLocalPiModel(m.PiModel)
				}
			} else if catalogModel == "" && InPiCatalog(m) {
				catalogModel = NormalizeLocalPiModel(m.PiModel)
			}
		}
	}
	l.mu.Unlock()

	if stateDir != "" {
		piDefault := ManagedPiDefaultModel(stateDir)
		if IsLocalRuntimeModel(piDefault) {
			return NormalizeLocalPiModel(piDefault)
		}
		overlay := ReadOverlay(stateDir)
		if overlay != nil {
			if overlay.Mode == "local" {
				if IsLocalRuntimeModel(overlay.RuntimeModel) {
					return NormalizeLocalPiModel(overlay.RuntimeModel)
				}
			} else if overlay.Mode != "" {
				return ""
			}
		}
		if piDefault != "" {
			return ""
		}
	}
	if loadedModel != "" {
		return loadedModel
	}
	if fallbackLoaded != "" {
		return fallbackLoaded
	}
	return catalogModel
}

// RequiresUseLease reports whether piModel targets a known local library model
// (or, when piModel is empty / "pi-default" / "default", whether any local
// model is configured, loaded, catalog-eligible after unload, or undergoing an
// unload/restart transition) so callers must hold an active use lease before
// invoking the model.
func (l *Library) RequiresUseLease(piModel string) bool {
	if l == nil {
		return false
	}
	trimmed := strings.TrimSpace(piModel)
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return false
	}
	if IsRemoteKitModel(trimmed) {
		l.mu.Unlock()
		return true
	}
	if isDefaultPiSelector(trimmed) {
		pending := l.hasPendingLifecycleTransitionLocked()
		hasLoaded := false
		hasCatalogLocal := false
		if l.current != nil {
			for _, model := range l.current.Models {
				if model.State == "loaded" {
					hasLoaded = true
					break
				}
				if InPiCatalog(model) {
					hasCatalogLocal = true
				}
			}
		}
		stateDir := l.effectiveStateDir()
		l.mu.Unlock()
		if stateDir != "" {
			piDefault := ManagedPiDefaultModel(stateDir)
			if IsLocalRuntimeModel(piDefault) {
				return true
			}
			if overlay := ReadOverlay(stateDir); overlay != nil {
				if overlay.Mode == "local" {
					return true
				}
				if overlay.Mode != "" {
					return false
				}
			}
			if piDefault != "" {
				return false
			}
		}
		return pending || hasLoaded || hasCatalogLocal
	}
	if l.rowByPiModelLocked(trimmed) != nil {
		l.mu.Unlock()
		return true
	}
	knownSnapshot := l.current != nil && l.current.Available
	tool := l.currentTool()
	l.mu.Unlock()
	if IsLocalRuntimeModel(trimmed) {
		return true
	}
	if knownSnapshot {
		return false
	}
	if tool != nil && tool.StateDirectory != "" {
		if _, _, found := findDiskModelByPiModel(tool.StateDirectory, trimmed); found {
			return true
		}
	}
	return false
}

func (l *Library) hasActiveLeasesLocked(modelID string) bool {
	if modelID == "" {
		return false
	}
	act := l.activity[modelID]
	if act != nil && act.activeLeases > 0 {
		return true
	}
	if arb := l.memoryArbiter(); arb != nil {
		if checker, ok := arb.(interface{ HasActiveModelUseLease(keys ...string) bool }); ok {
			if checker.HasActiveModelUseLease(modelID, NormalizeOMLXModelID(modelID)) {
				return true
			}
		}
	}
	return false
}

func (l *Library) remoteOriginAllowedLocked(norm string) (loaded bool, configured bool, allowed bool) {
	if load := l.remote[norm]; load != nil {
		return true, true, load.spec.kit != nil && isRemoteKitOriginAllowedByAirgap(load.spec.kit.origin)
	}
	conn, err := readRemoteConnection(l.stateDirectory, norm)
	if err != nil {
		return false, false, false
	}
	return false, true, isRemoteKitOriginAllowedByAirgap(conn.Origin)
}

// CanWakeModel reports whether piModel refers to a local library model that is
// already loaded or can be loaded on demand (via the localmodels tool or a
// pluggable LoadableBackend).
func (l *Library) CanWakeModel(piModel string) bool {
	if l == nil {
		return false
	}
	trimmed := strings.TrimSpace(piModel)
	if trimmed == "" || isDefaultPiSelector(trimmed) {
		return false
	}
	tool := l.currentTool()
	hasLegacyTool := tool != nil && tool.installed()

	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return false
	}
	if IsRemoteKitModel(trimmed) {
		_, configured, allowed := l.remoteOriginAllowedLocked(NormalizeLocalPiModel(trimmed))
		return configured && allowed
	}
	if row := l.rowByPiModelLocked(trimmed); row != nil {
		if row.State == "loaded" {
			return true
		}
		return InPiCatalog(*row) && (hasLegacyTool || l.loadBackendFor(*row) != nil)
	}
	if l.current == nil {
		return hasLegacyTool || l.hasLoadableBackend()
	}
	return false
}

func (l *Library) acquirePrefetchPreemptionLocked() {
	l.prefetchUserPreempt++
	l.cancelBackgroundPrefetchLocked()
}

func (l *Library) releasePrefetchPreemptionLocked() {
	if l.prefetchUserPreempt > 0 {
		l.prefetchUserPreempt--
	}
}

type deferredUpgradeReservationWait struct {
	modelID   string
	token     uint64
	done      <-chan struct{}
	launchCtx context.Context
	stopGen   uint64
}

type leaseIdleHandoff struct {
	deferred        []deferredEngineUpgradeLaunch
	deferredWaits   []deferredUpgradeReservationWait
	retryTargets    map[string]prefixWarmupFingerprint
	retryStopGen    uint64
	retryWGAdded    bool
	publishSnapshot bool
}

// releaseLeasesLocked decrements active leases for leased models, releases the
// matching prefetch-preemption hold, and prepares last-lease-zero handoffs
// (deferred engine upgrades and idle-deferred prefix warmup retries) for every
// model transitioning 1 -> 0 while still holding l.mu.
// Caller holds l.mu.
func (l *Library) releaseLeasesLocked(leased []string, updateLastUsed bool) (handoff leaseIdleHandoff) {
	committed := false
	defer func() {
		if committed {
			return
		}
		if handoff.retryWGAdded {
			handoff.retryWGAdded = false
			l.wg.Done()
		}
		for _, wait := range handoff.deferredWaits {
			if l.deferredUpgradeWaiters[wait.modelID] == wait.token {
				delete(l.deferredUpgradeWaiters, wait.modelID)
			}
			l.wg.Done()
		}
		for _, item := range handoff.deferred {
			if item.releaseSwapUnload != nil {
				l.clearUnloadingLocked(item.action.Model)
			}
			if item.overlayID != 0 {
				l.clearEngineUpgradeOverlayLocked(item.action.Model, item.overlayID)
				if item.jobPtr != nil && l.jobs[item.action.Model] == item.jobPtr {
					delete(l.jobs, item.action.Model)
				}
				if l.jobEnded != nil {
					l.jobEnded[item.action.Model] = l.commits
				}
			}
			if item.holdsModelSlot {
				l.releaseUpgradeModelLocked(item.action.Model)
			}
			if item.preLaunched {
				l.leavePreLaunchLocked()
				l.wg.Done()
			}
		}
		handoff = leaseIdleHandoff{}
	}()

	// Release every active lease and the prefetch-preemption hold before
	// invoking l.now() or post-idle follow-ups so a panic cannot leave
	// remaining models' leases or counters leaked.
	becameIdle := make([]string, 0, len(leased))
	for _, id := range leased {
		current := l.activity[id]
		if current == nil {
			continue
		}
		if current.activeLeases > 0 {
			current.activeLeases--
			if current.activeLeases == 0 {
				becameIdle = append(becameIdle, id)
			}
		}
	}
	l.releasePrefetchPreemptionLocked()
	if len(becameIdle) == 0 {
		committed = true
		return handoff
	}
	l.broadcastLeaseIdleLocked()

	nowFn := time.Now
	if l.now != nil {
		nowFn = l.now
	}
	releasedAt := nowFn()
	for _, id := range becameIdle {
		if current := l.activity[id]; current != nil {
			if updateLastUsed || current.lastUsedAt.IsZero() {
				current.lastUsedAt = releasedAt
			}
		}
		if pending, ok := l.pendingEngineUpgrades[id]; ok && !l.closed && l.stoppingCount == 0 {
			if l.shouldDeferUpgradeForLoadReservationLocked(id) {
				if wait, waitOK := l.takeDeferredUpgradeLoadWaitLocked(id); waitOK {
					handoff.deferredWaits = append(handoff.deferredWaits, wait)
				}
			} else {
				delete(l.pendingEngineUpgrades, id)
				if launch := l.prepareDeferredEngineUpgradeLocked(id, pending); launch != nil {
					handoff.deferred = append(handoff.deferred, *launch)
				} else {
					handoff.publishSnapshot = true
				}
			}
		} else if fp, ok := l.takeIdleDeferredPrefixWarmupRetryLocked(id, releasedAt); ok {
			if handoff.retryTargets == nil {
				handoff.retryTargets = make(map[string]prefixWarmupFingerprint, len(becameIdle))
				handoff.retryStopGen = l.stopGen
			}
			handoff.retryTargets[id] = fp
		}
	}
	if len(handoff.retryTargets) > 0 {
		l.wg.Add(1)
		handoff.retryWGAdded = true
	}
	committed = true
	return handoff
}

// dispatchIdleHandoff launches post-idle follow-ups prepared by
// releaseLeasesLocked after l.mu has been released, rolling back any unstarted
// reservations if snapshot publication or cancellation callbacks panic.
func (l *Library) dispatchIdleHandoff(handoff leaseIdleHandoff) {
	if !handoff.retryWGAdded && !handoff.publishSnapshot && len(handoff.deferred) == 0 && len(handoff.deferredWaits) == 0 {
		return
	}
	retryStarted := false
	var deferredStarted []bool
	var waitStarted []bool
	defer func() {
		if handoff.retryWGAdded && !retryStarted {
			l.wg.Done()
		}
		for i, wait := range handoff.deferredWaits {
			if i < len(waitStarted) && waitStarted[i] {
				continue
			}
			l.mu.Lock()
			if l.deferredUpgradeWaiters[wait.modelID] == wait.token {
				delete(l.deferredUpgradeWaiters, wait.modelID)
			}
			l.mu.Unlock()
			l.wg.Done()
		}
		for i, item := range handoff.deferred {
			if i < len(deferredStarted) && deferredStarted[i] {
				continue
			}
			if item.releaseSwapUnload != nil {
				item.releaseSwapUnload()
			}
			if item.overlayID != 0 {
				l.releasePreclaimedEngineUpgrade(item.action.Model, item.overlayID, item.jobPtr)
			}
			if item.holdsModelSlot {
				l.releaseUpgradeModel(item.action.Model)
			}
			if item.preLaunched {
				l.leavePreLaunch()
				l.wg.Done()
			}
		}
	}()

	// Invoke all detached warm-up cancellations before starting any deferred
	// upgrade goroutines so a panicking cancellation rolls back the entire
	// batch cleanly without leaving l.mu locked or half-started upgrades.
	var batchCancels []context.CancelFunc
	for _, item := range handoff.deferred {
		batchCancels = append(batchCancels, item.cancels...)
	}
	invokeCancelFuncs(batchCancels)

	if len(handoff.retryTargets) > 0 {
		retryStarted = true
		go func(targets map[string]prefixWarmupFingerprint, stopGen uint64) {
			defer l.wg.Done()
			l.reconcileIdleDeferredPrefixWarmupRetries(targets, stopGen)
		}(handoff.retryTargets, handoff.retryStopGen)
	}
	if len(handoff.deferredWaits) > 0 {
		waitStarted = make([]bool, len(handoff.deferredWaits))
		for i, wait := range handoff.deferredWaits {
			waitStarted[i] = true
			go l.waitDeferredEngineUpgradeForLoadReservation(wait)
		}
	}
	if handoff.publishSnapshot {
		l.publishEngineUpgradeSnapshot(true)
	}
	deferredStarted = make([]bool, len(handoff.deferred))
	for i, item := range handoff.deferred {
		if item.notifyTeardown || item.overlayID != 0 {
			l.notifyBeforeModelTeardown()
			l.notifyPrefixWarmupInvalidatedModels(item.invalidated)
			if item.overlayID != 0 {
				l.publishEngineUpgradeSnapshot(true)
			}
		}
		deferredStarted[i] = true
		l.launchPreparedDeferredEngineUpgrade(item)
	}
}

func (l *Library) waitDeferredEngineUpgradeForLoadReservation(wait deferredUpgradeReservationWait) {
	defer l.wg.Done()
	defer func() {
		if r := recover(); r != nil {
			slog.Error("local_models.engine_upgrade_deferred_wait_panic", "model", wait.modelID, "panic", lmredact.Text(fmt.Sprint(r)))
		}
	}()
	defer func() {
		l.mu.Lock()
		if l.deferredUpgradeWaiters[wait.modelID] == wait.token {
			delete(l.deferredUpgradeWaiters, wait.modelID)
		}
		l.mu.Unlock()
	}()

	done := wait.done
	refreshedOnce := false
	for {
		if done != nil {
			var launchDone <-chan struct{}
			if wait.launchCtx != nil {
				launchDone = wait.launchCtx.Done()
			}
			select {
			case <-done:
			case <-launchDone:
				return
			case <-l.ctx.Done():
				return
			}
			done = nil
			refreshedOnce = false
		}

		var (
			handoff     leaseIdleHandoff
			nextDone    <-chan struct{}
			needRefresh bool
		)
		l.mu.Lock()
		if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != wait.stopGen {
			if l.deferredUpgradeWaiters[wait.modelID] == wait.token {
				delete(l.deferredUpgradeWaiters, wait.modelID)
			}
			l.mu.Unlock()
			return
		}
		pending, ok := l.pendingEngineUpgrades[wait.modelID]
		if !ok {
			if l.deferredUpgradeWaiters[wait.modelID] == wait.token {
				delete(l.deferredUpgradeWaiters, wait.modelID)
			}
			l.mu.Unlock()
			return
		}
		// Keep the deferred upgrade pending if a new inference lease arrived
		// while waiting on the load reservation; its 1 -> 0 release will
		// dispatch it.
		if l.hasActiveLeasesLocked(wait.modelID) {
			if l.deferredUpgradeWaiters[wait.modelID] == wait.token {
				delete(l.deferredUpgradeWaiters, wait.modelID)
			}
			l.mu.Unlock()
			return
		}
		if nextDone = l.deferredUpgradeWaitChannelLocked(wait.modelID); nextDone != nil {
			l.mu.Unlock()
			done = nextDone
			continue
		}
		if !refreshedOnce && l.jobs[wait.modelID] == nil && !l.isUnloadingLocked(wait.modelID) && l.current != nil && l.current.Available {
			if row := l.rowByIDLocked(wait.modelID); row != nil && (row.State == "loading" || row.State == "downloading") {
				needRefresh = true
			}
		}
		if needRefresh {
			l.mu.Unlock()
			refreshedOnce = true
			refreshCtx := wait.launchCtx
			if refreshCtx == nil {
				refreshCtx = l.ctx
			}
			invokeHookSafely("local_models.engine_upgrade_deferred_wait_refresh_panic", wait.modelID, func() {
				l.Refresh(refreshCtx)
			})
			continue
		}
		delete(l.pendingEngineUpgrades, wait.modelID)
		if launch := l.prepareDeferredEngineUpgradeLocked(wait.modelID, pending); launch != nil {
			handoff.deferred = append(handoff.deferred, *launch)
		} else {
			handoff.publishSnapshot = true
		}
		if l.deferredUpgradeWaiters[wait.modelID] == wait.token {
			delete(l.deferredUpgradeWaiters, wait.modelID)
		}
		l.mu.Unlock()

		l.dispatchIdleHandoff(handoff)
		return
	}
}

// AcquireUse holds an active use lease for the local library model whose
// pi_model is piModel, preventing idle auto-unload while a Run or model_invoke
// uses it. An empty piModel leases every loaded library model once no unload
// or engine restart transition is active, because a Pi call that names no
// model answers with whichever one is loaded.
// The returned release function is idempotent and updates lastUsedAt when the
// final active lease for a model is released.
func (l *Library) AcquireUse(piModel string) func() {
	_, release, _ := l.AcquireUseChecked(piModel)
	return release
}

// AcquireUseChecked acquires an active use lease for a currently loaded,
// non-unloading, non-restarting local model and returns the concrete pinned
// local Pi model ID together with its idempotent release function. It never
// grants an active lease to an idle or otherwise non-loaded model row.
func (l *Library) AcquireUseChecked(piModel string) (string, func(), bool) {
	leased, rel, err := l.AcquireUseCheckedWithError(piModel)
	return leased, rel, err == nil
}

// AcquireUseCheckedWithError behaves identically to AcquireUseChecked while
// returning any typed MemoryArbiter execution refusal error so callers can
// distinguish arbiter denials from unload/restart contention.
func (l *Library) AcquireUseCheckedWithError(piModel string) (string, func(), error) {
	if l == nil {
		return "", func() {}, errors.New("local model library is unavailable")
	}
	trimmed := strings.TrimSpace(piModel)
	if auxID, hasAuxPrefix := strings.CutPrefix(trimmed, "omlx-embed:"); hasAuxPrefix {
		rel, err := l.AcquireAuxiliaryUseLiteralWithError(auxID)
		if err != nil {
			return "", func() {}, err
		}
		return trimmed, rel, nil
	}
	l.mu.Lock()
	if l.closed || l.stoppingCount > 0 {
		l.mu.Unlock()
		return "", func() {}, errors.New("local model library is closing")
	}
	startStopGen := l.stopGen
	l.acquirePrefetchPreemptionLocked()
	committed := false
	muLocked := true
	unlock := func() {
		if muLocked {
			muLocked = false
			l.mu.Unlock()
		}
	}
	lock := func() {
		if !muLocked {
			l.mu.Lock()
			muLocked = true
		}
	}
	var leased []string
	defer func() {
		var handoff leaseIdleHandoff
		defer unlock()
		if !committed {
			lock()
			if len(leased) > 0 {
				handoff = l.releaseLeasesLocked(leased, false)
			} else {
				l.releasePrefetchPreemptionLocked()
			}
		}
		unlock()
		l.dispatchIdleHandoff(handoff)
	}()

	var ids []string
	leasedPiModel := ""
	if IsRemoteKitModel(trimmed) {
		norm := NormalizeLocalPiModel(trimmed)
		if loaded, _, allowed := l.remoteOriginAllowedLocked(norm); loaded && allowed {
			ids = []string{norm}
			leasedPiModel = norm
		}
	} else if isDefaultPiSelector(trimmed) {
		// Never grant a partial default-model lease while any local model is
		// reserved for unloading or engine restart; callers wait for the
		// transition to settle and reselect under l.mu.
		if l.hasPendingLifecycleTransitionLocked() {
			return "", func() {}, errors.New("local model transition is in progress")
		}
		if l.current != nil && l.current.Available {
			for _, model := range l.current.Models {
				if model.State == "loaded" && !l.isUnloadingLocked(model.ID) && !l.isArbiterUnloadingLocked(model.ID) && !l.isEngineRestartingLocked(model.ID) {
					ids = append(ids, model.ID)
					if leasedPiModel == "" && strings.TrimSpace(model.PiModel) != "" {
						leasedPiModel = NormalizeLocalPiModel(model.PiModel)
					}
				}
			}
		}
	} else if l.current != nil {
		// When a snapshot exists, strictly require it to be Available and carry
		// a loaded, non-unloading, non-restarting row.
		if l.current.Available {
			if row := l.rowByPiModelLocked(trimmed); row != nil {
				if row.State == "loaded" && !l.isUnloadingLocked(row.ID) && !l.isArbiterUnloadingLocked(row.ID) && !l.isEngineRestartingLocked(row.ID) {
					ids = []string{row.ID}
					if strings.TrimSpace(row.PiModel) != "" {
						leasedPiModel = NormalizeLocalPiModel(row.PiModel)
					} else {
						leasedPiModel = NormalizeLocalPiModel(trimmed)
					}
				}
			}
		}
	} else {
		if tool := l.currentTool(); tool != nil && tool.StateDirectory != "" {
			// Release mu around disk I/O; on-disk lookup is fast, and we re-lock
			// below. Only loaded disk records are eligible for an active lease.
			stateDir := tool.StateDirectory
			afterDiskLookup := l.testAfterDiskLookup
			unlock()
			_, rec, found := findDiskModelByPiModel(stateDir, trimmed)
			if afterDiskLookup != nil {
				afterDiskLookup()
			}
			lock()
			if l.closed || l.stoppingCount > 0 || l.stopGen != startStopGen {
				return "", func() {}, errors.New("local model library is closing")
			}
			if found && rec.State == "loaded" {
				// Re-check against l.current in case a Refresh completed while unlocked.
				stillLoaded := true
				if l.current != nil {
					if !l.current.Available {
						stillLoaded = false
					} else if row := l.rowByIDLocked(rec.ID); row == nil || row.State != "loaded" {
						stillLoaded = false
					}
				}
				if stillLoaded && !l.isUnloadingLocked(rec.ID) && !l.isArbiterUnloadingLocked(rec.ID) && !l.isEngineRestartingLocked(rec.ID) {
					ids = []string{rec.ID}
					if strings.TrimSpace(rec.PiModel) != "" {
						leasedPiModel = NormalizeLocalPiModel(rec.PiModel)
					} else {
						leasedPiModel = NormalizeLocalPiModel(trimmed)
					}
				}
			}
		}
	}
	if l.closed || l.stoppingCount > 0 || l.stopGen != startStopGen {
		return "", func() {}, errors.New("local model library is closing")
	}
	var preemptCancels []context.CancelFunc
	var arbiterErr error
	arb := l.memoryArbiter()
	leased = make([]string, 0, len(ids))
	for _, id := range ids {
		// Never grant a use lease to a model that is not loaded or is reserved
		// for unloading/restarting under the same l.mu mutex.
		if l.isUnloadingLocked(id) || l.isArbiterUnloadingLocked(id) || l.isEngineRestartingLocked(id) {
			continue
		}
		if IsRemoteKitModel(id) {
			if loaded, _, allowed := l.remoteOriginAllowedLocked(id); !loaded || !allowed {
				continue
			}
		} else {
			if arb != nil {
				if err := arb.AllowModelExecution(id, l.isModelPinnedByBackend(id)); err != nil {
					if arbiterErr == nil {
						arbiterErr = wrapArbiterLoadError(id, err)
					}
					continue
				}
			}
			if l.current != nil {
				if !l.current.Available {
					continue
				}
				if row := l.rowByIDLocked(id); row == nil || row.State != "loaded" {
					continue
				}
			}
		}
		if l.activity == nil {
			l.activity = make(map[string]*modelActivity)
		}
		act := l.activity[id]
		if act == nil {
			act = &modelActivity{}
			l.activity[id] = act
		}
		act.activeLeases++
		leased = append(leased, id)
		// Preempt any in-flight oMLX background prefill so a live user Run or
		// model_invoke never queues behind speculative warmup on a 24 GB Mac.
		if active, ok := l.prefixWarmups[id]; ok && active.fp.WarmupMode == PrefixWarmupModeOMLXPrefill {
			if active.cancel != nil {
				preemptCancels = append(preemptCancels, active.cancel)
			}
			delete(l.prefixWarmups, id)
			l.deferOMLXPrefixWarmupUntilIdleLocked(id, active.fp, l.stopGen, time.Time{}, false)
		}
		preemptCancels = append(preemptCancels, l.takeIdlePreemptLocked(id)...)
	}
	if len(leased) == 0 {
		if arbiterErr != nil {
			return "", func() {}, arbiterErr
		}
		return "", func() {}, errors.New("local model is not loaded or is unloading")
	}
	preemptCancels = append(preemptCancels, l.preemptOMLXBenchReservationsLocked()...)
	if len(preemptCancels) > 0 {
		hadSnapshot := l.current != nil
		expectedInstances := make(map[string]*PiModelInstance, len(leased))
		expectedEndpoints := make(map[string]string, len(leased))
		expectedRemotes := make(map[string]*remoteLoad, len(leased))
		for _, id := range leased {
			if IsRemoteKitModel(id) {
				if load := l.remote[id]; load != nil {
					expectedRemotes[id] = load
				}
				continue
			}
			if inst := l.piInstances[id]; inst != nil {
				expectedInstances[id] = inst
			}
			if l.current != nil {
				if row := l.rowByIDLocked(id); row != nil && row.Endpoint != nil {
					expectedEndpoints[id] = row.Endpoint.BaseURL
				}
			}
		}
		unlock()
		for _, cancel := range preemptCancels {
			cancel()
		}
		lock()
		if !l.verifyLeasedModelsLocked(trimmed, startStopGen, hadSnapshot, leased, expectedInstances, expectedEndpoints, expectedRemotes) {
			return "", func() {}, errors.New("local model state changed during lease acquisition")
		}
	}

	var once sync.Once
	release := func() {
		once.Do(func() {
			l.mu.Lock()
			handoff := func() leaseIdleHandoff {
				defer l.mu.Unlock()
				return l.releaseLeasesLocked(leased, true)
			}()
			l.dispatchIdleHandoff(handoff)
		})
	}
	committed = true
	return leasedPiModel, release, nil
}

func (l *Library) verifyLeasedModelsLocked(
	trimmedSelector string,
	startStopGen uint64,
	hadSnapshot bool,
	leased []string,
	expectedInstances map[string]*PiModelInstance,
	expectedEndpoints map[string]string,
	expectedRemotes map[string]*remoteLoad,
) bool {
	if l.closed || l.stoppingCount > 0 || l.stopGen != startStopGen {
		return false
	}
	if isDefaultPiSelector(trimmedSelector) && l.hasPendingLifecycleTransitionLocked() {
		return false
	}
	hasLocalLeased := false
	for _, id := range leased {
		if !IsRemoteKitModel(id) {
			hasLocalLeased = true
			break
		}
	}
	if hasLocalLeased && hadSnapshot && (l.current == nil || !l.current.Available) {
		return false
	}
	arb := l.memoryArbiter()
	for _, id := range leased {
		if l.isUnloadingLocked(id) || l.isArbiterUnloadingLocked(id) || l.isEngineRestartingLocked(id) {
			return false
		}
		if IsRemoteKitModel(id) {
			expectedRemote := expectedRemotes[id]
			currentRemote := l.remote[id]
			if expectedRemote == nil || currentRemote == nil || currentRemote != expectedRemote {
				return false
			}
			if currentRemote.spec.kit == nil ||
				currentRemote.spec.kit != expectedRemote.spec.kit ||
				currentRemote.instance != expectedRemote.instance ||
				!isRemoteKitOriginAllowedByAirgap(currentRemote.spec.kit.origin) {
				return false
			}
			continue
		}
		if arb != nil && arb.AllowModelExecution(id, l.isModelPinnedByBackend(id)) != nil {
			return false
		}
		if expectedInst := expectedInstances[id]; expectedInst != nil && l.piInstances[id] != expectedInst {
			return false
		}
		if l.current != nil {
			if !l.current.Available {
				return false
			}
			row := l.rowByIDLocked(id)
			if row == nil || row.State != "loaded" {
				return false
			}
			if wantEndpoint := expectedEndpoints[id]; wantEndpoint != "" {
				if row.Endpoint == nil || row.Endpoint.BaseURL != wantEndpoint {
					return false
				}
			}
		}
	}
	return true
}

// IsStandbyModel reports whether piModel names a catalog-eligible local
// library model that is not currently loaded (for example idle on standby,
// loading, or retryably failed). Models outside the catalog return false.
func (l *Library) IsStandbyModel(piModel string) bool {
	if l == nil || piModel == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil || !l.current.Available {
		return false
	}
	row := l.rowByPiModelLocked(piModel)
	return row != nil && InPiCatalog(*row) && (row.State != "loaded" || l.isUnloadingLocked(row.ID) || l.isEngineRestartingLocked(row.ID))
}

// IsModelLoadedReady positively verifies that the local model identified by
// piModelOrID (matching either PiModel or internal model ID) currently exists
// in an available library snapshot with State == "loaded" and is neither
// reserved for unloading nor undergoing an engine restart. Missing rows,
// unavailable snapshots, and any non-loaded state return false. When no
// in-memory snapshot has been populated yet (cold-start disk fast path), it
// accepts only a loaded disk record with a verified cached health URL.
func (l *Library) IsModelLoadedReady(piModelOrID string) bool {
	trimmed := strings.TrimSpace(piModelOrID)
	if l == nil || trimmed == "" || isDefaultPiSelector(trimmed) {
		return false
	}
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return false
	}
	if IsRemoteKitModel(trimmed) {
		loaded, _, allowed := l.remoteOriginAllowedLocked(NormalizeLocalPiModel(trimmed))
		l.mu.Unlock()
		return loaded && allowed
	}
	if l.current != nil {
		if !l.current.Available {
			l.mu.Unlock()
			return false
		}
		row := l.rowByPiModelLocked(trimmed)
		if row == nil {
			row = l.rowByIDLocked(trimmed)
		}
		ready := row != nil && row.State == "loaded" && !l.isUnloadingLocked(row.ID) && !l.isEngineRestartingLocked(row.ID)
		l.mu.Unlock()
		return ready
	}
	tool := l.currentTool()
	l.mu.Unlock()
	if tool == nil || tool.StateDirectory == "" {
		return false
	}
	_, rec, found := findDiskModelByPiModel(tool.StateDirectory, trimmed)
	if !found {
		_, rec, found = findDiskModelByID(tool.StateDirectory, trimmed)
	}
	if !found || rec.State != "loaded" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return false
	}
	if l.current != nil {
		if !l.current.Available {
			return false
		}
		row := l.rowByIDLocked(rec.ID)
		return row != nil && row.State == "loaded" && !l.isUnloadingLocked(row.ID) && !l.isEngineRestartingLocked(row.ID)
	}
	return strings.TrimSpace(l.healthURLs[rec.ID].healthURL) != "" && !l.isUnloadingLocked(rec.ID) && !l.isEngineRestartingLocked(rec.ID)
}

func isUnloadTimeoutError(ctx context.Context, err error) bool {
	return errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded)
}

// CanUnloadIdle reports whether modelID is currently loaded, unpinned, and free
// of active use leases or in-flight lifecycle work.
func (l *Library) CanUnloadIdle(modelID string) bool {
	if l == nil || strings.TrimSpace(modelID) == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.current == nil {
		return false
	}
	row := l.rowByIDLocked(modelID)
	if row == nil || row.State != "loaded" {
		return false
	}
	return l.idleUnloadBlockReasonLocked(modelID) == ""
}

func (l *Library) idleUnloadBlockReasonLocked(id string) string {
	if l.isModelPinnedByBackend(id) {
		return "model_pinned"
	}
	if _, running := l.jobs[id]; running {
		return "model_busy"
	}
	if l.loadReservationHeldLocked(id) {
		return "model_busy"
	}
	if _, probing := l.probes[id]; probing {
		return "model_busy"
	}
	if _, warming := l.prefixWarmups[id]; warming {
		return "model_busy"
	}
	if l.isUnloadingLocked(id) || l.isArbiterUnloadingLocked(id) {
		return "model_busy"
	}
	if l.hasPendingOrActiveEngineUpgradeLocked(id) {
		return "model_busy"
	}
	if l.hasActiveLeasesLocked(id) {
		return "model_busy"
	}
	return ""
}

// UnloadIdleModels unloads either one exact targetModelID (when non-empty) or
// every currently loaded idle model under lock protection, strictly skipping
// pinned models and models with active use leases (including standalone
// model_invoke leases) or in-flight load/probe/warmup/upgrade work.
func (l *Library) UnloadIdleModels(ctx context.Context, targetModelID string) IdleModelUnloadReport {
	var report IdleModelUnloadReport
	if l == nil {
		return report
	}
	targetModelID = strings.TrimSpace(targetModelID)
	// Invalidate pending/in-flight automatic restarts BEFORE loaded-only
	// candidate selection (and before any early return): a crashed (failed)
	// row evades loaded filtering, and idle reclamation must never let its
	// pending timer reload it afterwards.
	{
		var disarmLogs []crashLogEntry
		var settleChans []chan struct{}
		l.mu.Lock()
		if l.crashRestart != nil {
			l.crashRestart.generation++
			if targetModelID != "" {
				settleChans = append(settleChans, l.crashSettleChansLocked(targetModelID)...)
				disarmLogs = append(disarmLogs, l.crashAutoRestartDisarmModelLocked(targetModelID, "idle_unload")...)
			} else {
				for id, st := range l.crashRestart.models {
					if st.pending != nil {
						settleChans = append(settleChans, l.crashSettleChansLocked(id)...)
						disarmLogs = append(disarmLogs, l.crashAutoRestartDisarmModelLocked(id, "idle_unload")...)
					}
				}
			}
		}
		l.mu.Unlock()
		emitCrashLogEntries(disarmLogs)
		waitCrashSettleChans(settleChans, crashTeardownSettleTimeout)
	}
	tool := l.currentTool()
	hasLegacyTool := tool != nil && tool.installed()
	if !hasLegacyTool && !l.hasIdleUnloadableBackend() {
		if targetModelID != "" {
			report.Requested = 1
			report.Failed = 1
			report.Failures = append(report.Failures, IdleModelUnloadFailure{
				ModelID: targetModelID,
				Code:    "backend_unavailable",
				Reason:  "No local model unload backend available",
			})
		}
		return report
	}

	l.mu.Lock()
	if l.closed || l.current == nil {
		l.mu.Unlock()
		return report
	}
	var candidateIDs []string
	for _, m := range l.current.Models {
		if targetModelID != "" {
			if m.ID == targetModelID {
				candidateIDs = append(candidateIDs, m.ID)
				break
			}
			continue
		}
		if m.State == "loaded" {
			candidateIDs = append(candidateIDs, m.ID)
		}
	}
	l.mu.Unlock()

	if targetModelID != "" && len(candidateIDs) == 0 {
		report.Requested = 1
		report.Failed = 1
		report.Failures = append(report.Failures, IdleModelUnloadFailure{
			ModelID: targetModelID,
			Code:    "model_not_found",
			Reason:  "Target local model is not loaded",
		})
		return report
	}
	if len(candidateIDs) == 0 {
		return report
	}

	unloadedIDs := make(map[string]struct{}, len(candidateIDs))
	for _, modelID := range candidateIDs {
		report.Requested++

		l.mu.Lock()
		if l.closed {
			l.mu.Unlock()
			break
		}
		ensure := l.ensures[modelID]
		if ensure == nil {
			ensure = &ensureLoad{turn: make(chan struct{}, 1)}
			l.ensures[modelID] = ensure
		}
		l.mu.Unlock()

		// Never block behind or tear down an incoming EnsureLoaded turn.
		select {
		case ensure.turn <- struct{}{}:
		default:
			report.SkippedBusy++
			if targetModelID != "" {
				report.Failed++
				report.Failures = append(report.Failures, IdleModelUnloadFailure{
					ModelID: modelID,
					Code:    "model_busy",
					Reason:  "Model is currently loading or in active use",
				})
			}
			continue
		}

		if stop := func() bool {
			defer func() { <-ensure.turn }()

			l.mu.Lock()
			if l.closed || l.current == nil {
				l.mu.Unlock()
				return true
			}
			row := l.rowByIDLocked(modelID)
			if row == nil || row.State != "loaded" {
				l.mu.Unlock()
				if targetModelID != "" {
					report.Failed++
					report.Failures = append(report.Failures, IdleModelUnloadFailure{
						ModelID: modelID,
						Code:    "model_not_loaded",
						Reason:  "Model is not currently loaded",
					})
				}
				return false
			}
			if blockCode := l.idleUnloadBlockReasonLocked(modelID); blockCode != "" {
				l.mu.Unlock()
				report.SkippedBusy++
				if targetModelID != "" {
					report.Failed++
					reason := "Model is currently in active use"
					if blockCode == "model_pinned" {
						reason = "Model is pinned and cannot be unloaded as idle"
					}
					report.Failures = append(report.Failures, IdleModelUnloadFailure{
						ModelID: modelID,
						Code:    blockCode,
						Reason:  reason,
					})
				}
				return false
			}
			targetRow := *row
			releaseUnload, reserveErr := l.tryReserveUnloadContextLocked(ctx, []string{modelID}, false)
			if reserveErr != nil {
				l.mu.Unlock()
				report.SkippedBusy++
				if targetModelID != "" {
					report.Failed++
					report.Failures = append(report.Failures, IdleModelUnloadFailure{
						ModelID: modelID,
						Code:    "model_busy",
						Reason:  "Model is currently in active use",
					})
				}
				return false
			}
			unloadLoadEpoch := l.loadCommitEpoch[modelID]
			l.mu.Unlock()
			defer releaseUnload()

			backend := l.idleUnloadBackendFor(targetRow)
			if backend == nil && !hasLegacyTool {
				report.Failed++
				report.Failures = append(report.Failures, IdleModelUnloadFailure{
					ModelID: modelID,
					Code:    "backend_unavailable",
					Reason:  "No unload backend for model",
				})
				return false
			}

			l.mu.Lock()
			invalidated, warmupCancels := l.cancelPrefixWarmupLocked(modelID)
			l.mu.Unlock()
			invokeCancelFuncs(warmupCancels)
			l.notifyBeforeModelTeardown()
			l.notifyPrefixWarmupInvalidatedModels(invalidated)

			unloadCtx, cancel := context.WithTimeout(ctx, l.actionTimeout)
			var (
				stdout   []byte
				exitCode int
				err      error
			)
			if backend != nil {
				err = backend.UnloadModel(unloadCtx, modelID)
			} else {
				snapTool, gen := l.toolHandle.Snapshot()
				if snapTool == nil {
					snapTool = tool
				}
				stdout, exitCode, err = l.runOnceWithTool(unloadCtx, snapTool, gen, Action{Name: ActionUnload, Model: modelID})
			}
			cancel()

			var refusal *wire.LocalModelActionRefusal
			if backend == nil {
				refusal = documentRefusal(stdout, exitCode, err)
			}
			if err == nil && exitCode == 0 && refusal == nil {
				// Retain l.unloading[modelID] AND ensure.turn across final state
				// writeback and pi-profile sync so a concurrent EnsureLoaded cannot
				// reload modelID and then be overwritten by stale unloaded state.
				l.finalizeUnloadedModelsWithLoadEpoch(map[string]uint64{modelID: unloadLoadEpoch})
				unloadedIDs[modelID] = struct{}{}
				report.Confirmed++
				if targetRow.MemoryBytes <= math.MaxInt64 {
					report.ReclaimedBytes += int64(targetRow.MemoryBytes)
				}
			} else {
				report.Failed++
				code := "model_unload_failed"
				reason := "Failed to unload local model"
				if isUnloadTimeoutError(ctx, err) {
					code = "model_unload_timeout"
					reason = "Timed out waiting for local model unload"
				} else if refusal != nil {
					if refusal.Code != "" {
						code = refusal.Code
					}
					if strings.TrimSpace(refusal.Detail) != "" {
						reason = clip(lmredact.Text(strings.TrimSpace(refusal.Detail)), 200)
					}
				} else if err != nil {
					reason = clip(lmredact.Text(err.Error()), 200)
				}
				report.Failures = append(report.Failures, IdleModelUnloadFailure{
					ModelID: modelID,
					Code:    code,
					Reason:  reason,
				})
				slog.Warn("local_models.idle_unload_action_failed", "model", modelID, "code", code, "exit_code", exitCode, "error", err)
			}
			return false
		}(); stop {
			break
		}
	}

	if len(unloadedIDs) > 0 {
		l.scheduleBackgroundRefresh()
	}
	return report
}

// SidecarIdleUnloadResult summarizes an atomic idle unload attempt against the
// local Speech (STT) or TTS library.
type SidecarIdleUnloadResult struct {
	ActiveModel    string
	Requested      int
	Confirmed      int
	SkippedBusy    int
	Failed         int
	ReclaimedBytes int64
	FailureCode    string
	FailureReason  string
}

func clampedUint64Bytes(v uint64) int64 {
	if v > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(v)
}

func (s *SpeechLibrary) activeJobCountLocked() int {
	count := 0
	for _, active := range s.jobs {
		if active > 0 {
			count += active
		}
	}
	if s.activeLoad != nil && s.jobs[s.activeLoad.model] == 0 {
		count++
	}
	if s.current != nil && s.current.Available {
		for _, model := range s.current.Models {
			if model.State != "downloading" && model.State != "loading" {
				continue
			}
			if s.jobs[model.ID] == 0 {
				count++
			}
		}
	}
	return count
}

func (s *SpeechLibrary) isBusyLocked() bool {
	return s.activeJobCountLocked() > 0 || s.activeTranscribes > 0 || s.unloading
}

// ActiveJobCount reports the number of active speech CLI download, load, or
// adopted jobs. Active loopback transcription requests are intentionally
// excluded.
func (s *SpeechLibrary) ActiveJobCount() int {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.activeJobCountLocked()
}

// IsBusy reports whether local speech has any active download/load job,
// in-flight transcription request, or unload in progress.
func (s *SpeechLibrary) IsBusy() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.isBusyLocked()
}

// UnloadIdleByID atomically verifies exact model identity and idle state under
// the speech library's locks before executing the unload so concurrent loads,
// transcriptions, or unloads cannot race between check and act.
func (s *SpeechLibrary) UnloadIdleByID(ctx context.Context, exactModelID string, requireExact bool, deadline time.Time) SidecarIdleUnloadResult {
	exactModelID = strings.TrimSpace(exactModelID)
	if requireExact && exactModelID == "" {
		return SidecarIdleUnloadResult{
			Requested:     1,
			Failed:        1,
			FailureCode:   "invalid_model_id",
			FailureReason: "Target local speech model ID is required",
		}
	}
	if s == nil {
		if requireExact {
			return SidecarIdleUnloadResult{
				ActiveModel:   exactModelID,
				Requested:     1,
				Failed:        1,
				FailureCode:   "model_not_found",
				FailureReason: "Local speech runtime is unavailable",
			}
		}
		return SidecarIdleUnloadResult{}
	}

	s.startMu.Lock()
	defer s.startMu.Unlock()

	s.mu.Lock()
	if s.closed || s.current == nil || s.current.Runtime == nil || strings.TrimSpace(s.current.Runtime.ActiveModel) == "" {
		s.mu.Unlock()
		if requireExact {
			return SidecarIdleUnloadResult{
				ActiveModel:   exactModelID,
				Requested:     1,
				Failed:        1,
				FailureCode:   "model_not_found",
				FailureReason: "Target local speech model is not loaded",
			}
		}
		return SidecarIdleUnloadResult{}
	}
	activeModel := strings.TrimSpace(s.current.Runtime.ActiveModel)
	if requireExact && activeModel != exactModelID {
		s.mu.Unlock()
		return SidecarIdleUnloadResult{
			ActiveModel:   exactModelID,
			Requested:     1,
			Failed:        1,
			FailureCode:   "model_not_found",
			FailureReason: "Target local speech model does not match active model",
		}
	}
	if s.isBusyLocked() {
		s.mu.Unlock()
		res := SidecarIdleUnloadResult{
			ActiveModel: activeModel,
			Requested:   1,
			SkippedBusy: 1,
		}
		if requireExact {
			res.Failed = 1
			res.FailureCode = "model_busy"
			res.FailureReason = "Local speech model is currently busy"
		}
		return res
	}
	memBytes := clampedUint64Bytes(s.current.Runtime.VramUsedBytes + s.current.Runtime.RamUsedBytes)
	s.unloading = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.unloading = false
		s.mu.Unlock()
	}()

	refusal, answered := s.unloadWhileHoldingStartMu(ctx, deadline)
	if !answered || refusal != nil {
		code := "model_unload_failed"
		reason := "Local speech unload failed or timed out"
		if refusal != nil {
			if refusal.Code != "" {
				code = refusal.Code
			}
			if strings.TrimSpace(refusal.Detail) != "" {
				reason = strings.TrimSpace(refusal.Detail)
			}
		}
		return SidecarIdleUnloadResult{
			ActiveModel:   activeModel,
			Requested:     1,
			Failed:        1,
			FailureCode:   code,
			FailureReason: reason,
		}
	}
	return SidecarIdleUnloadResult{
		ActiveModel:    activeModel,
		Requested:      1,
		Confirmed:      1,
		ReclaimedBytes: memBytes,
	}
}

func (s *SpeechLibrary) trackActiveTranscribe() func() {
	s.mu.Lock()
	s.activeTranscribes++
	s.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			s.mu.Lock()
			if s.activeTranscribes > 0 {
				s.activeTranscribes--
			}
			s.mu.Unlock()
		})
	}
}

func (t *TtsLibrary) activeJobCountLocked() int {
	count := 0
	for _, active := range t.jobs {
		if active > 0 {
			count += active
		}
	}
	if t.activeLoad != nil && t.jobs[t.activeLoad.model] == 0 {
		count++
	}
	if t.current != nil && t.current.Available {
		for _, model := range t.current.Models {
			if model.State != "downloading" && model.State != "loading" {
				continue
			}
			if t.jobs[model.ID] == 0 {
				count++
			}
		}
	}
	return count
}

func (t *TtsLibrary) isBusyLocked() bool {
	return t.activeJobCountLocked() > 0 || t.activeSynthesizes > 0 || t.unloading
}

// ActiveJobCount reports the number of active TTS CLI download, load, or
// adopted jobs. Active loopback synthesis requests are intentionally excluded.
func (t *TtsLibrary) ActiveJobCount() int {
	if t == nil {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.activeJobCountLocked()
}

// IsBusy reports whether local TTS has any active download/load job,
// in-flight synthesis request, or unload in progress.
func (t *TtsLibrary) IsBusy() bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.isBusyLocked()
}

// UnloadIdleByID atomically verifies exact model identity and idle state under
// the TTS library's locks before executing the unload so concurrent loads,
// syntheses, or unloads cannot race between check and act.
func (t *TtsLibrary) UnloadIdleByID(ctx context.Context, exactModelID string, requireExact bool, deadline time.Time) SidecarIdleUnloadResult {
	exactModelID = strings.TrimSpace(exactModelID)
	if requireExact && exactModelID == "" {
		return SidecarIdleUnloadResult{
			Requested:     1,
			Failed:        1,
			FailureCode:   "invalid_model_id",
			FailureReason: "Target local TTS model ID is required",
		}
	}
	if t == nil {
		if requireExact {
			return SidecarIdleUnloadResult{
				ActiveModel:   exactModelID,
				Requested:     1,
				Failed:        1,
				FailureCode:   "model_not_found",
				FailureReason: "Local TTS runtime is unavailable",
			}
		}
		return SidecarIdleUnloadResult{}
	}

	t.startMu.Lock()
	defer t.startMu.Unlock()

	t.mu.Lock()
	if t.closed || t.current == nil || t.current.Runtime == nil || strings.TrimSpace(t.current.Runtime.ActiveModel) == "" {
		t.mu.Unlock()
		if requireExact {
			return SidecarIdleUnloadResult{
				ActiveModel:   exactModelID,
				Requested:     1,
				Failed:        1,
				FailureCode:   "model_not_found",
				FailureReason: "Target local TTS model is not loaded",
			}
		}
		return SidecarIdleUnloadResult{}
	}
	activeModel := strings.TrimSpace(t.current.Runtime.ActiveModel)
	if requireExact && activeModel != exactModelID {
		t.mu.Unlock()
		return SidecarIdleUnloadResult{
			ActiveModel:   exactModelID,
			Requested:     1,
			Failed:        1,
			FailureCode:   "model_not_found",
			FailureReason: "Target local TTS model does not match active model",
		}
	}
	if t.isBusyLocked() {
		t.mu.Unlock()
		res := SidecarIdleUnloadResult{
			ActiveModel: activeModel,
			Requested:   1,
			SkippedBusy: 1,
		}
		if requireExact {
			res.Failed = 1
			res.FailureCode = "model_busy"
			res.FailureReason = "Local TTS model is currently busy"
		}
		return res
	}
	memBytes := clampedUint64Bytes(t.current.Runtime.VramUsedBytes + t.current.Runtime.RamUsedBytes)
	t.unloading = true
	t.mu.Unlock()
	defer func() {
		t.mu.Lock()
		t.unloading = false
		t.mu.Unlock()
	}()

	refusal, answered := t.unloadWhileHoldingStartMu(ctx, deadline)
	if !answered || refusal != nil {
		code := "model_unload_failed"
		reason := "Local TTS unload failed or timed out"
		if refusal != nil {
			if refusal.Code != "" {
				code = refusal.Code
			}
			if strings.TrimSpace(refusal.Detail) != "" {
				reason = strings.TrimSpace(refusal.Detail)
			}
		}
		return SidecarIdleUnloadResult{
			ActiveModel:   activeModel,
			Requested:     1,
			Failed:        1,
			FailureCode:   code,
			FailureReason: reason,
		}
	}
	return SidecarIdleUnloadResult{
		ActiveModel:    activeModel,
		Requested:      1,
		Confirmed:      1,
		ReclaimedBytes: memBytes,
	}
}

func (t *TtsLibrary) trackActiveSynthesize() func() {
	t.mu.Lock()
	t.activeSynthesizes++
	t.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			t.mu.Lock()
			if t.activeSynthesizes > 0 {
				t.activeSynthesizes--
			}
			t.mu.Unlock()
		})
	}
}
