package localmodels

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	engineUpgradeStateStaging        = "staging"
	engineUpgradeStateWaitingForIdle = "waiting_for_idle"
	engineUpgradeStateRestarting     = "restarting"
	engineUpgradeStateRolledBack     = "rolled_back"
	engineUpgradeStateFailed         = "failed"
)

type engineUpgradeOverlay struct {
	id         uint64
	state      string
	restarting bool
	progress   *wire.LocalModelDownloadProgress
}

type engineUpgradeNotice struct {
	state string
	err   *wire.LocalModelError
}

type pendingEngineUpgrade struct {
	action Action
	staged bool
}

type deferredEngineUpgradeLaunch struct {
	action            Action
	overlayID         uint64
	jobPtr            *job
	invalidated       []string
	cancels           []context.CancelFunc
	notifyTeardown    bool
	launchCtx         context.Context
	launchGen         uint64
	preLaunched       bool
	holdsModelSlot    bool
	releaseSwapUnload func()
}

type engineUpgradeLaunchOpts struct {
	fromDeferred        bool
	preclaimedOverlayID uint64
	preclaimedJob       *job
	holdsModelSlot      bool
	holdsLaunchSlot     bool
	releaseSwapUnload   func()
}

func (l *Library) claimUpgradeModelLocked(modelID string) {
	if l.activeUpgradeModels == nil {
		l.activeUpgradeModels = make(map[string]int)
	}
	l.activeUpgradeModels[modelID]++
}

func (l *Library) releaseUpgradeModelLocked(modelID string) {
	if count := l.activeUpgradeModels[modelID]; count > 1 {
		l.activeUpgradeModels[modelID] = count - 1
	} else {
		delete(l.activeUpgradeModels, modelID)
	}
}

func (l *Library) releaseUpgradeModel(modelID string) {
	l.mu.Lock()
	l.releaseUpgradeModelLocked(modelID)
	l.mu.Unlock()
}

func (l *Library) releaseUpgradeLaunchLocked() {
	if l.activeUpgradeLaunches > 0 {
		l.activeUpgradeLaunches--
	}
}

// advanceObservedAtLocked stamps l.current.ObservedAt with a strictly newer
// UTC timestamp so overlay-only publications always advance observed_at.
// Caller holds l.mu.
func (l *Library) advanceObservedAtLocked() {
	if l.current == nil {
		return
	}
	now := l.now().UTC()
	if prev, err := time.Parse(time.RFC3339Nano, l.current.ObservedAt); err == nil && !now.After(prev) {
		now = prev.Add(time.Nanosecond)
	}
	l.current.ObservedAt = now.Format(time.RFC3339Nano)
}

func cloneDownloadProgress(progress *wire.LocalModelDownloadProgress) *wire.LocalModelDownloadProgress {
	if progress == nil {
		return nil
	}
	copied := *progress
	if progress.BytesPerSecond != nil {
		rate := *progress.BytesPerSecond
		copied.BytesPerSecond = &rate
	}
	return &copied
}

func cloneLocalModelError(modelErr *wire.LocalModelError) *wire.LocalModelError {
	if modelErr == nil {
		return nil
	}
	copied := *modelErr
	if modelErr.NeedBytes != nil {
		v := *modelErr.NeedBytes
		copied.NeedBytes = &v
	}
	if modelErr.FreeBytes != nil {
		v := *modelErr.FreeBytes
		copied.FreeBytes = &v
	}
	if modelErr.ShortfallBytes != nil {
		v := *modelErr.ShortfallBytes
		copied.ShortfallBytes = &v
	}
	if modelErr.CanForce != nil {
		v := *modelErr.CanForce
		copied.CanForce = &v
	}
	return &copied
}

func cloneEngineUpdate(update *wire.LocalModelEngineUpdate) *wire.LocalModelEngineUpdate {
	if update == nil {
		return nil
	}
	copied := *update
	if update.DownloadBytes != nil {
		v := *update.DownloadBytes
		copied.DownloadBytes = &v
	}
	if update.DiskDeltaBytes != nil {
		v := *update.DiskDeltaBytes
		copied.DiskDeltaBytes = &v
	}
	if update.ReusesWeights != nil {
		v := *update.ReusesWeights
		copied.ReusesWeights = &v
	}
	if update.RequiresRestart != nil {
		v := *update.RequiresRestart
		copied.RequiresRestart = &v
	}
	if update.Deferred != nil {
		v := *update.Deferred
		copied.Deferred = &v
	}
	copied.Progress = cloneDownloadProgress(update.Progress)
	copied.Error = cloneLocalModelError(update.Error)
	return &copied
}

func (l *Library) isEngineRestartingLocked(id string) bool {
	overlay := l.engineUpgrades[id]
	return overlay != nil && overlay.restarting
}

func (l *Library) clearEngineUpgradeOverlayLocked(modelID string, overlayID uint64) {
	cur := l.engineUpgrades[modelID]
	if cur == nil || (overlayID != 0 && cur.id != overlayID) {
		return
	}
	wasRestarting := cur.restarting
	delete(l.engineUpgrades, modelID)
	if wasRestarting {
		l.notifyLifecycleWaitersLocked()
	}
}

func (l *Library) hasPendingOrActiveEngineUpgradeLocked(id string) bool {
	if _, active := l.engineUpgrades[id]; active {
		return true
	}
	if l.activeUpgradeModels[id] > 0 {
		return true
	}
	_, pending := l.pendingEngineUpgrades[id]
	return pending
}

// isConcurrencyProbingLocked reports whether id has an active post-load
// concurrency probe or its snapshot row still carries the probing overlay
// (which can briefly outlive l.probes[id] until the probe's trailing Refresh
// commits). Caller holds l.mu.
func (l *Library) isConcurrencyProbingLocked(id string, row *wire.LocalModel) bool {
	if id == "" {
		return false
	}
	if _, probing := l.probes[id]; probing {
		return true
	}
	if row == nil && l.current != nil && l.current.Available {
		row = l.rowByIDLocked(id)
	}
	return row != nil && row.ConcurrencyProbing != nil && *row.ConcurrencyProbing
}

// applyEngineUpgradeOverlaysLocked overlays active, deferred, and terminal
// rollback/failure engine-upgrade states onto snapshot.Models without mutating
// model.State (so loaded models remain visibly loaded during staging, deferral,
// and rollback). Caller holds l.mu.
func (l *Library) applyEngineUpgradeOverlaysLocked(snapshot *wire.LocalModelsSnapshot) {
	if snapshot == nil || !snapshot.Available {
		return
	}
	present := make(map[string]wire.LocalModel, len(snapshot.Models))
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		present[model.ID] = *model

		active := l.engineUpgrades[model.ID]
		_, pending := l.pendingEngineUpgrades[model.ID]
		notice := l.engineUpgradeNotices[model.ID]

		if model.State == "absent" {
			delete(l.engineUpgradeNotices, model.ID)
			delete(l.pendingEngineUpgrades, model.ID)
			continue
		}
		if pending && model.State != "loaded" {
			if !l.loadReservationHeldLocked(model.ID) && !l.isConcurrencyProbingLocked(model.ID, model) {
				// Deferred upgrades only apply while the model stays loaded (or
				// transiently loading under an active load reservation or
				// post-load concurrency probe); prune before stamping
				// waiting_for_idle so idle/failed rows never wedge.
				delete(l.pendingEngineUpgrades, model.ID)
			}
			pending = false
		}
		if notice != nil && active == nil && !pending {
			// Clear rolled_back/failed notices once the kit no longer reports
			// an available engine update (upgraded, up to date, or rolled back
			// to a kit that does not emit engine_update).
			if model.EngineUpdate == nil || !model.EngineUpdate.Available {
				delete(l.engineUpgradeNotices, model.ID)
				notice = nil
			}
		}

		if active == nil && !pending && notice == nil {
			if model.EngineUpdate != nil {
				cleaned := cloneEngineUpdate(model.EngineUpdate)
				// Terminal rolled_back/failed states are kit-reported facts
				// (and crash auto-restart vetoes rely on them); only
				// transient overlay states are cleared here.
				if cleaned.UpgradeState != engineUpgradeStateRolledBack && cleaned.UpgradeState != engineUpgradeStateFailed {
					cleaned.UpgradeState = ""
				}
				cleaned.Progress = nil
				cleaned.Error = nil
				cleaned.Deferred = nil
				model.EngineUpdate = cleaned
			}
			continue
		}

		update := cloneEngineUpdate(model.EngineUpdate)
		if update == nil {
			update = &wire.LocalModelEngineUpdate{Available: true, Upgradeable: true}
		}
		update.UpgradeState = ""
		update.Progress = nil
		update.Error = nil
		update.Deferred = nil

		switch {
		case active != nil:
			update.UpgradeState = active.state
			update.Progress = cloneDownloadProgress(active.progress)
		case pending:
			update.UpgradeState = engineUpgradeStateWaitingForIdle
			deferred := true
			update.Deferred = &deferred
		case notice != nil:
			update.UpgradeState = notice.state
			update.Error = cloneLocalModelError(notice.err)
		}
		model.EngineUpdate = update
	}
	for id := range l.engineUpgradeNotices {
		if _, exists := present[id]; !exists {
			delete(l.engineUpgradeNotices, id)
		}
	}
	for id := range l.pendingEngineUpgrades {
		row, exists := present[id]
		if !exists || row.State == "absent" {
			delete(l.pendingEngineUpgrades, id)
			continue
		}
		if row.State != "loaded" && !l.loadReservationHeldLocked(id) && !l.isConcurrencyProbingLocked(id, &row) {
			delete(l.pendingEngineUpgrades, id)
		}
	}
	l.applyTuningOverlaysLocked(snapshot)
}

// publishEngineUpgradeSnapshot re-applies live engine upgrade overlays onto
// l.current and publishes the snapshot either immediately or throttled.
func (l *Library) publishEngineUpgradeSnapshot(immediate bool) {
	l.publishMu.Lock()
	defer l.publishMu.Unlock()
	var published *wire.LocalModelsSnapshot
	func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		if l.closed || l.closing.Load() || l.current == nil || !l.current.Available {
			return
		}
		l.advanceObservedAtLocked()
		l.applyEngineUpgradeOverlaysLocked(l.current)
		l.signalLocked()
		if immediate {
			if l.progressTimer != nil {
				l.progressTimer.Stop()
				l.progressTimer = nil
			}
			l.lastProgress = l.now()
			copied := cloneSnapshot(*l.current)
			published = &copied
			return
		}
		published = l.prepareThrottledPublishLocked()
	}()
	if published != nil {
		l.publishSafely(*published)
	}
}

func blockedReasonRefusal(reason string) *wire.LocalModelActionRefusal {
	switch reason {
	case "cuda_driver_update_required":
		return &wire.LocalModelActionRefusal{Code: "DRIVER_UPDATE_REQUIRED", Detail: "update the NVIDIA driver before upgrading this engine"}
	case "insufficient_disk":
		return &wire.LocalModelActionRefusal{Code: "DISK_INSUFFICIENT", Detail: "not enough free disk space to stage the engine upgrade"}
	case "unsupported_platform":
		return &wire.LocalModelActionRefusal{Code: "PLATFORM_UNSUPPORTED", Detail: "the target engine is not supported on this host"}
	case "glibc_too_old", "missing_host_library":
		return &wire.LocalModelActionRefusal{Code: "RUNTIME_DEPENDENCY_MISSING", Detail: "missing required system runtime libraries for the target engine"}
	default:
		return &wire.LocalModelActionRefusal{Code: "INVALID_STATE", Detail: "this model's engine upgrade is blocked on this host"}
	}
}

func engineUpgradeBlockedRefusal(row *wire.LocalModel) *wire.LocalModelActionRefusal {
	if row != nil && row.EngineUpdate != nil && row.EngineUpdate.Available && !row.EngineUpdate.Upgradeable {
		return blockedReasonRefusal(row.EngineUpdate.BlockedReason)
	}
	return nil
}

func (l *Library) startEngineUpgrade(ctx context.Context, action Action, deadline time.Time) (*wire.LocalModelActionRefusal, bool) {
	tool := l.currentTool()
	if tool == nil || !tool.installed() {
		return &wire.LocalModelActionRefusal{Code: CodeToolNotInstalled}, true
	}
	if !tool.SupportsEngineUpgrade() {
		return &wire.LocalModelActionRefusal{
			Code:   CodeEngineUpgradeUnsupported,
			Detail: "the installed localmodels kit does not support in-place engine upgrades",
		}, true
	}

	l.mu.Lock()
	known := l.current != nil
	l.mu.Unlock()
	if !known {
		l.Refresh(ctx)
	}

	l.publishMu.Lock()
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		l.publishMu.Unlock()
		refusal := closedRefusal
		return &refusal, true
	}
	if l.stoppingCount > 0 {
		l.mu.Unlock()
		l.publishMu.Unlock()
		refusal := stoppingRefusal
		return &refusal, true
	}
	if l.current == nil || !l.current.Available {
		l.mu.Unlock()
		l.publishMu.Unlock()
		return &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "localmodels library is not available"}, true
	}
	row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == action.Model })
	if row == nil {
		l.mu.Unlock()
		l.publishMu.Unlock()
		return &wire.LocalModelActionRefusal{Code: "MODEL_UNKNOWN", Detail: "the Computer does not know this model"}, true
	}
	if row.State != "idle" && row.State != "loaded" {
		l.mu.Unlock()
		l.publishMu.Unlock()
		return &wire.LocalModelActionRefusal{Code: "INVALID_STATE", Detail: "only installed models can upgrade their engine"}, true
	}
	if _, running := l.jobs[action.Model]; running || l.loadReservationHeldLocked(action.Model) || l.engineUpgrades[action.Model] != nil || l.activeUpgradeModels[action.Model] > 0 || l.isUnloadingLocked(action.Model) {
		l.mu.Unlock()
		l.publishMu.Unlock()
		return &wire.LocalModelActionRefusal{Code: "JOB_RUNNING", Detail: "another operation is already running on this model"}, true
	}
	if _, alreadyPending := l.pendingEngineUpgrades[action.Model]; alreadyPending {
		if action.DeferUntilIdle {
			l.mu.Unlock()
			l.publishMu.Unlock()
			return nil, true
		}
		if !action.ForceTerminate {
			l.mu.Unlock()
			l.publishMu.Unlock()
			return &wire.LocalModelActionRefusal{Code: "JOB_RUNNING", Detail: "an engine upgrade is already queued for this model"}, true
		}
		delete(l.pendingEngineUpgrades, action.Model)
	}
	if refusal := engineUpgradeBlockedRefusal(row); refusal != nil {
		l.mu.Unlock()
		l.publishMu.Unlock()
		return refusal, true
	}
	delete(l.engineUpgradeNotices, action.Model)

	action.StageOnly = false
	if row.State == "loaded" {
		activeLeases := 0
		if act := l.activity[action.Model]; act != nil {
			activeLeases = act.activeLeases
		}
		if activeLeases > 0 && !action.ForceTerminate {
			if action.DeferUntilIdle {
				l.pendingEngineUpgrades[action.Model] = pendingEngineUpgrade{action: action}
				l.advanceObservedAtLocked()
				l.applyEngineUpgradeOverlaysLocked(l.current)
				l.signalLocked()
				if l.progressTimer != nil {
					l.progressTimer.Stop()
					l.progressTimer = nil
				}
				l.lastProgress = l.now()
				published := cloneSnapshot(*l.current)
				l.mu.Unlock()
				func() {
					defer l.publishMu.Unlock()
					l.publishSafely(published)
				}()
				slog.Info("local_models.engine_upgrade_deferred", "model", action.Model, "active_leases", activeLeases)
				return nil, true
			}
			l.mu.Unlock()
			l.publishMu.Unlock()
			return &wire.LocalModelActionRefusal{
				Code:   CodeModelBusy,
				Detail: "model has active inference requests in flight",
			}, true
		}
		if !action.ForceTerminate {
			// Stage engine binaries first while the loaded model keeps serving,
			// then re-verify activeLeases atomically before swapping.
			action.StageOnly = true
		}
	}
	reserveSwapBarrier := !action.StageOnly
	launchCtx, gen, refusal := l.enterPreLaunchLocked()
	if refusal != nil {
		l.mu.Unlock()
		l.publishMu.Unlock()
		return refusal, true
	}
	var releaseSwapUnload func()
	var swapInvalidated []string
	var swapCancels []context.CancelFunc
	if reserveSwapBarrier {
		var reserveErr error
		releaseSwapUnload, reserveErr = l.tryReserveUnloadLocked([]string{action.Model}, action.ForceTerminate)
		if reserveErr != nil {
			refusalCode := "JOB_RUNNING"
			refusalDetail := "another operation is already running on this model"
			if !action.ForceTerminate && l.hasActiveLeasesLocked(action.Model) {
				refusalCode = CodeModelBusy
				refusalDetail = "model has active inference requests in flight"
			}
			l.leavePreLaunchLocked()
			l.mu.Unlock()
			l.publishMu.Unlock()
			l.wg.Done()
			return &wire.LocalModelActionRefusal{
				Code:   refusalCode,
				Detail: refusalDetail,
			}, true
		}
		if probeCancel := l.detachProbeCancelLocked(action.Model); probeCancel != nil {
			swapCancels = append(swapCancels, probeCancel)
		}
		var warmupCancels []context.CancelFunc
		swapInvalidated, warmupCancels = l.cancelPrefixWarmupLocked(action.Model)
		swapCancels = append(swapCancels, warmupCancels...)
	}
	l.claimUpgradeModelLocked(action.Model)
	l.mu.Unlock()
	l.publishMu.Unlock()

	handedOff := false
	defer func() {
		if handedOff {
			return
		}
		if releaseSwapUnload != nil {
			releaseSwapUnload()
		}
		l.mu.Lock()
		l.releaseUpgradeModelLocked(action.Model)
		l.leavePreLaunchLocked()
		l.mu.Unlock()
		l.wg.Done()
	}()
	if reserveSwapBarrier {
		invokeCancelFuncs(swapCancels)
		l.notifyBeforeModelTeardown()
		l.notifyPrefixWarmupInvalidatedModels(swapInvalidated)
	}
	handedOff = true
	return l.startPreLaunchedEngineUpgradeJob(ctx, launchCtx, gen, action, deadline, releaseSwapUnload)
}

func (l *Library) cancelDeferredEngineUpgrade(modelID string) bool {
	l.publishMu.Lock()
	defer l.publishMu.Unlock()
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return false
	}
	if _, active := l.engineUpgrades[modelID]; active || l.activeUpgradeModels[modelID] > 0 {
		l.mu.Unlock()
		return false
	}
	if _, running := l.jobs[modelID]; running {
		l.mu.Unlock()
		return false
	}
	if _, pending := l.pendingEngineUpgrades[modelID]; !pending {
		l.mu.Unlock()
		return false
	}
	delete(l.pendingEngineUpgrades, modelID)
	var published *wire.LocalModelsSnapshot
	if l.current != nil && l.current.Available {
		l.advanceObservedAtLocked()
		l.applyEngineUpgradeOverlaysLocked(l.current)
		l.signalLocked()
		if l.progressTimer != nil {
			l.progressTimer.Stop()
			l.progressTimer = nil
		}
		l.lastProgress = l.now()
		copied := cloneSnapshot(*l.current)
		published = &copied
	}
	l.mu.Unlock()
	if published != nil {
		l.publishSafely(*published)
	}
	slog.Info("local_models.engine_upgrade_deferred_cancelled", "model", modelID)
	return true
}

// deferredUpgradeWaitChannelLocked returns the channel to wait on when an
// accepted pending deferred engine upgrade is transiently blocked by an active
// load reservation or post-load concurrency probe. Returning nil means no
// transient load/probe wait applies. Caller holds l.mu.
func (l *Library) deferredUpgradeWaitChannelLocked(id string) <-chan struct{} {
	if l.closed || l.stoppingCount > 0 {
		return nil
	}
	if l.engineUpgrades[id] != nil || l.activeUpgradeModels[id] > 0 || l.isUnloadingLocked(id) {
		return nil
	}
	var row *wire.LocalModel
	if l.current != nil {
		if !l.current.Available {
			return nil
		}
		row = l.rowLocked(func(model wire.LocalModel) bool { return model.ID == id })
		if row == nil || row.State == "absent" {
			return nil
		}
	}
	if res := l.loadReservations[id]; res != nil && res.done != nil {
		return res.done
	}
	if l.isConcurrencyProbingLocked(id, row) {
		if l.changed == nil {
			l.changed = make(chan struct{})
		}
		return l.changed
	}
	return nil
}

// shouldDeferUpgradeForLoadReservationLocked reports whether an accepted
// pending deferred engine upgrade is transiently blocked by an active load
// reservation or post-load concurrency probe and should stay pending until
// it completes. Caller holds l.mu.
func (l *Library) shouldDeferUpgradeForLoadReservationLocked(id string) bool {
	return l.deferredUpgradeWaitChannelLocked(id) != nil
}

// takeDeferredUpgradeLoadWaitLocked registers at most one tracked waiter per
// model to re-attempt an accepted deferred engine upgrade once the blocking
// load reservation or post-load concurrency probe completes. Caller holds l.mu.
func (l *Library) takeDeferredUpgradeLoadWaitLocked(id string) (deferredUpgradeReservationWait, bool) {
	if l.closed || l.stoppingCount > 0 {
		return deferredUpgradeReservationWait{}, false
	}
	done := l.deferredUpgradeWaitChannelLocked(id)
	if done == nil {
		return deferredUpgradeReservationWait{}, false
	}
	if l.deferredUpgradeWaiters == nil {
		l.deferredUpgradeWaiters = make(map[string]uint64)
	}
	if l.deferredUpgradeWaiters[id] != 0 {
		return deferredUpgradeReservationWait{}, false
	}
	l.deferredUpgradeWaiterSeq++
	token := l.deferredUpgradeWaiterSeq
	l.deferredUpgradeWaiters[id] = token
	l.wg.Add(1)
	return deferredUpgradeReservationWait{
		modelID:   id,
		token:     token,
		done:      done,
		launchCtx: l.launchCtx,
		stopGen:   l.stopGen,
	}, true
}

// prepareDeferredEngineUpgradeLocked converts a pending deferred upgrade into
// a launch descriptor when activeLeases reaches zero. It atomically enters
// pre-launch under l.mu (cancelling any in-flight background engine prefetch
// and preserving continuous occupancy across the handoff), and when binaries
// were already staged it also pre-claims the restarting overlay and job slot
// under l.mu so no new EnsureLoaded fast path can race ahead of the swap.
// Caller holds l.mu.
func (l *Library) prepareDeferredEngineUpgradeLocked(id string, pending pendingEngineUpgrade) *deferredEngineUpgradeLaunch {
	if l.engineUpgrades[id] != nil || l.jobs[id] != nil || l.loadReservationHeldLocked(id) || l.activeUpgradeModels[id] > 0 || l.isUnloadingLocked(id) {
		return nil
	}
	var row *wire.LocalModel
	if l.current != nil {
		if !l.current.Available {
			return nil
		}
		row = l.rowLocked(func(model wire.LocalModel) bool { return model.ID == id })
		if row == nil || (row.State != "loaded" && row.State != "idle") {
			return nil
		}
		if refusal := engineUpgradeBlockedRefusal(row); refusal != nil {
			l.recordEngineUpgradeFailureLocked(id, refusal.Code, refusal.Detail)
			slog.Warn("local_models.engine_upgrade_deferred_blocked", "model", id, "code", refusal.Code, "reason", row.EngineUpdate.BlockedReason, "staged", pending.staged)
			return nil
		}
	}
	launchCtx, launchGen, refusal := l.enterPreLaunchLocked()
	if refusal != nil {
		return nil
	}
	committed := false
	var overlayID uint64
	var jobPtr *job
	claimedModelSlot := false
	reservedSwapUnload := false
	defer func() {
		if committed {
			return
		}
		if reservedSwapUnload {
			l.clearUnloadingLocked(id)
		}
		if overlayID != 0 {
			l.clearEngineUpgradeOverlayLocked(id, overlayID)
			if jobPtr != nil && l.jobs[id] == jobPtr {
				delete(l.jobs, id)
			}
			if l.jobEnded != nil {
				l.jobEnded[id] = l.commits
			}
		}
		if claimedModelSlot {
			l.releaseUpgradeModelLocked(id)
		}
		l.leavePreLaunchLocked()
		l.wg.Done()
	}()
	action := pending.action
	if action.Model == "" {
		action.Model = id
	}
	if pending.staged {
		action.StageOnly = false
		releaseSwapUnload, reserveErr := l.tryReserveUnloadLocked([]string{id}, action.ForceTerminate)
		if reserveErr != nil {
			return nil
		}
		reservedSwapUnload = true
		l.engineUpgradeSeq++
		overlayID = l.engineUpgradeSeq
		l.engineUpgrades[id] = &engineUpgradeOverlay{
			id:         overlayID,
			state:      engineUpgradeStateRestarting,
			restarting: true,
		}
		jobPtr = &job{action: action}
		l.jobs[id] = jobPtr
		var cancels []context.CancelFunc
		if probeCancel := l.detachProbeCancelLocked(id); probeCancel != nil {
			cancels = append(cancels, probeCancel)
		}
		invalidated, warmupCancels := l.cancelPrefixWarmupLocked(id)
		cancels = append(cancels, warmupCancels...)
		delete(l.engineUpgradeNotices, id)
		delete(l.causes, id)
		launch := &deferredEngineUpgradeLaunch{
			action:            action,
			overlayID:         overlayID,
			jobPtr:            jobPtr,
			invalidated:       invalidated,
			cancels:           cancels,
			notifyTeardown:    true,
			launchCtx:         launchCtx,
			launchGen:         launchGen,
			preLaunched:       true,
			releaseSwapUnload: releaseSwapUnload,
		}
		committed = true
		return launch
	}
	action.StageOnly = row == nil || row.State == "loaded"
	var releaseSwapUnload func()
	var invalidated []string
	var cancels []context.CancelFunc
	notifyTeardown := false
	if !action.StageOnly {
		var reserveErr error
		releaseSwapUnload, reserveErr = l.tryReserveUnloadLocked([]string{id}, action.ForceTerminate)
		if reserveErr != nil {
			return nil
		}
		reservedSwapUnload = true
		if probeCancel := l.detachProbeCancelLocked(id); probeCancel != nil {
			cancels = append(cancels, probeCancel)
		}
		var warmupCancels []context.CancelFunc
		invalidated, warmupCancels = l.cancelPrefixWarmupLocked(id)
		cancels = append(cancels, warmupCancels...)
		notifyTeardown = true
	}
	l.claimUpgradeModelLocked(id)
	claimedModelSlot = true
	launch := &deferredEngineUpgradeLaunch{
		action:            action,
		invalidated:       invalidated,
		cancels:           cancels,
		notifyTeardown:    notifyTeardown,
		launchCtx:         launchCtx,
		launchGen:         launchGen,
		preLaunched:       true,
		holdsModelSlot:    true,
		releaseSwapUnload: releaseSwapUnload,
	}
	committed = true
	return launch
}

func (l *Library) releasePreclaimedEngineUpgradeLocked(modelID string, overlayID uint64, jobPtr *job) {
	if overlayID == 0 {
		return
	}
	l.clearEngineUpgradeOverlayLocked(modelID, overlayID)
	if jobPtr == nil || l.jobs[modelID] == jobPtr {
		delete(l.jobs, modelID)
	}
	if l.jobEnded != nil {
		l.jobEnded[modelID] = l.commits
	}
}

func (l *Library) releasePreclaimedEngineUpgrade(modelID string, overlayID uint64, jobPtr *job) {
	if overlayID == 0 {
		return
	}
	l.mu.Lock()
	l.releasePreclaimedEngineUpgradeLocked(modelID, overlayID, jobPtr)
	l.mu.Unlock()
}

func (l *Library) launchPreparedDeferredEngineUpgrade(item deferredEngineUpgradeLaunch) {
	if !item.preLaunched {
		l.launchDeferredEngineUpgradeWithBarrier(item.action, item.overlayID, item.jobPtr, item.releaseSwapUnload)
		return
	}
	answer := newPendingAnswer()
	go func() {
		defer l.wg.Done()
		defer func() {
			if r := recover(); r != nil {
				slog.Error("local_models.engine_upgrade_deferred_panic", "model", item.action.Model, "panic", redact.Text(fmt.Sprint(r)))
			}
		}()
		defer l.leavePreLaunch()
		slog.Info("local_models.engine_upgrade_deferred_starting", "model", item.action.Model, "stage_only", item.action.StageOnly)
		l.launchEngineUpgradeJob(item.launchCtx, item.action, answer, item.launchGen, engineUpgradeLaunchOpts{
			fromDeferred:        true,
			preclaimedOverlayID: item.overlayID,
			preclaimedJob:       item.jobPtr,
			holdsModelSlot:      item.holdsModelSlot,
			releaseSwapUnload:   item.releaseSwapUnload,
		})
	}()
}

// engineUpgradeAfterCmdPrepareHooks lets package tests synchronously run a
// callback after exec.Cmd preparation and before the atomic final eligibility
// check + cmd.Start() critical section, keyed by *Library so parallel tests
// stay isolated.
var engineUpgradeAfterCmdPrepareHooks sync.Map

func (l *Library) invokeEngineUpgradeAfterCmdPrepareHook(action Action) {
	if raw, ok := engineUpgradeAfterCmdPrepareHooks.Load(l); ok {
		if hook, ok := raw.(func(Action)); ok && hook != nil {
			hook(action)
		}
	}
}

// engineUpgradeAfterFinalScanHooks lets package tests synchronously run a
// callback while launchEngineUpgradeJob holds l.mu right after its final
// pre-start row scan and immediately before the final closing/context check
// and cmd.Start(). Callbacks must not acquire l.mu.
var engineUpgradeAfterFinalScanHooks sync.Map

func (l *Library) invokeEngineUpgradeAfterFinalScanHook(action Action) {
	if raw, ok := engineUpgradeAfterFinalScanHooks.Load(l); ok {
		if hook, ok := raw.(func(Action)); ok && hook != nil {
			hook(action)
		}
	}
}

// engineUpgradeChildStartedHooks lets package tests synchronously observe when
// a legacy engine upgrade child process actually started (and receive its exit
// completion channel) before launchEngineUpgradeJob releases Library.wg.
var engineUpgradeChildStartedHooks sync.Map

func (l *Library) invokeEngineUpgradeChildStartedHook(action Action, done <-chan struct{}) {
	if raw, ok := engineUpgradeChildStartedHooks.Load(l); ok {
		if hook, ok := raw.(func(Action, <-chan struct{})); ok && hook != nil {
			hook(action, done)
		}
	}
}

func (l *Library) engineUpgradePreStartRefusalLocked(launchCtx context.Context, modelID string, gen uint64) (refusal *wire.LocalModelActionRefusal, blockedReason string, blocked bool) {
	if l.closed || l.closing.Load() {
		r := closedRefusal
		return &r, "", false
	}
	if r := l.launchRefusalLocked(gen); r != nil {
		return r, "", false
	}
	if l.ctx != nil && l.ctx.Err() != nil {
		r := closedRefusal
		return &r, "", false
	}
	if launchCtx != nil && launchCtx.Err() != nil {
		r := stoppingRefusal
		return &r, "", false
	}
	if l.current != nil && l.current.Available {
		if row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == modelID }); row != nil {
			if l.closed || l.closing.Load() || (l.ctx != nil && l.ctx.Err() != nil) {
				r := closedRefusal
				return &r, "", false
			}
			if r := engineUpgradeBlockedRefusal(row); r != nil {
				return r, row.EngineUpdate.BlockedReason, true
			}
		}
	}
	if l.closed || l.closing.Load() || (l.ctx != nil && l.ctx.Err() != nil) {
		r := closedRefusal
		return &r, "", false
	}
	if launchCtx != nil && launchCtx.Err() != nil {
		r := stoppingRefusal
		return &r, "", false
	}
	return nil, "", false
}

func (l *Library) launchDeferredEngineUpgradeWithBarrier(action Action, preclaimedOverlayID uint64, preclaimedJob *job, releaseSwapUnload func()) {
	l.mu.Lock()
	if preclaimedOverlayID == 0 {
		if l.engineUpgrades[action.Model] != nil || l.jobs[action.Model] != nil || l.loadReservationHeldLocked(action.Model) || l.activeUpgradeModels[action.Model] > 0 || (releaseSwapUnload == nil && l.isUnloadingLocked(action.Model)) {
			if releaseSwapUnload != nil {
				l.clearUnloadingLocked(action.Model)
			}
			l.mu.Unlock()
			return
		}
	}
	if l.current != nil && l.current.Available {
		if row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == action.Model }); row != nil {
			if refusal := engineUpgradeBlockedRefusal(row); refusal != nil {
				blockedReason := row.EngineUpdate.BlockedReason
				l.recordEngineUpgradeFailureLocked(action.Model, refusal.Code, refusal.Detail)
				if preclaimedOverlayID != 0 {
					l.releasePreclaimedEngineUpgradeLocked(action.Model, preclaimedOverlayID, preclaimedJob)
				}
				if releaseSwapUnload != nil {
					l.clearUnloadingLocked(action.Model)
				}
				if !l.closed {
					l.applyEngineUpgradeOverlaysLocked(l.current)
					l.signalLocked()
				}
				l.mu.Unlock()
				l.publishEngineUpgradeSnapshot(true)
				slog.Warn("local_models.engine_upgrade_deferred_blocked", "model", action.Model, "code", refusal.Code, "reason", blockedReason)
				return
			}
		}
	}
	launchCtx, gen, refusal := l.enterPreLaunchLocked()
	holdsModelSlot := false
	if refusal == nil && preclaimedOverlayID == 0 {
		l.claimUpgradeModelLocked(action.Model)
		holdsModelSlot = true
	}
	if refusal != nil {
		if preclaimedOverlayID != 0 {
			l.releasePreclaimedEngineUpgradeLocked(action.Model, preclaimedOverlayID, preclaimedJob)
		}
		if releaseSwapUnload != nil {
			l.clearUnloadingLocked(action.Model)
		}
		if !l.closed && l.current != nil && l.current.Available {
			l.applyEngineUpgradeOverlaysLocked(l.current)
			l.signalLocked()
		}
		l.mu.Unlock()
		if preclaimedOverlayID != 0 {
			l.publishEngineUpgradeSnapshot(true)
		}
		return
	}
	l.mu.Unlock()
	answer := newPendingAnswer()
	go func() {
		defer l.wg.Done()
		defer func() {
			if r := recover(); r != nil {
				slog.Error("local_models.engine_upgrade_deferred_panic", "model", action.Model, "panic", redact.Text(fmt.Sprint(r)))
			}
		}()
		defer l.leavePreLaunch()
		slog.Info("local_models.engine_upgrade_deferred_starting", "model", action.Model, "stage_only", action.StageOnly)
		l.launchEngineUpgradeJob(launchCtx, action, answer, gen, engineUpgradeLaunchOpts{
			fromDeferred:        true,
			preclaimedOverlayID: preclaimedOverlayID,
			preclaimedJob:       preclaimedJob,
			holdsModelSlot:      holdsModelSlot,
			releaseSwapUnload:   releaseSwapUnload,
		})
	}()
}

func (l *Library) startPreLaunchedEngineUpgradeJob(
	ctx context.Context,
	launchCtx context.Context,
	gen uint64,
	action Action,
	deadline time.Time,
	releaseSwapUnload func(),
) (*wire.LocalModelActionRefusal, bool) {
	answer := newPendingAnswer()
	go func() {
		defer l.wg.Done()
		defer func() {
			if r := recover(); r != nil {
				slog.Error("local_models.engine_upgrade_worker_panic", "model", action.Model, "panic", redact.Text(fmt.Sprint(r)))
				answer.giveNonBlocking(&wire.LocalModelActionRefusal{
					Code:   CodeToolFailed,
					Detail: "engine upgrade worker panicked",
				})
			}
		}()
		defer l.leavePreLaunch()
		l.launchEngineUpgradeJob(launchCtx, action, answer, gen, engineUpgradeLaunchOpts{
			holdsModelSlot:    true,
			releaseSwapUnload: releaseSwapUnload,
		})
	}()
	return answer.await(ctx, deadline)
}

func (l *Library) launchEngineUpgradeJob(launchCtx context.Context, action Action, answer *pendingAnswer, gen uint64, opts engineUpgradeLaunchOpts) {
	handedOff := false
	wgReserved := false
	var (
		output     *os.File
		outputPath string
	)
	releaseOwnedLocked := func() {
		if opts.preclaimedOverlayID != 0 {
			overlayID := opts.preclaimedOverlayID
			jobPtr := opts.preclaimedJob
			opts.preclaimedOverlayID = 0
			opts.preclaimedJob = nil
			l.releasePreclaimedEngineUpgradeLocked(action.Model, overlayID, jobPtr)
		}
		if opts.holdsLaunchSlot {
			l.releaseUpgradeLaunchLocked()
			opts.holdsLaunchSlot = false
		}
		if opts.holdsModelSlot {
			l.releaseUpgradeModelLocked(action.Model)
			opts.holdsModelSlot = false
		}
		if opts.releaseSwapUnload != nil {
			opts.releaseSwapUnload = nil
			l.clearUnloadingLocked(action.Model)
		}
	}
	releaseOwned := func() {
		if opts.preclaimedOverlayID == 0 && !opts.holdsLaunchSlot && !opts.holdsModelSlot && opts.releaseSwapUnload == nil {
			return
		}
		l.mu.Lock()
		releaseOwnedLocked()
		l.mu.Unlock()
	}
	cleanupOutput := func() {
		if output != nil {
			_ = output.Close()
			output = nil
		}
		if outputPath != "" {
			_ = os.Remove(outputPath)
			outputPath = ""
		}
	}
	defer func() {
		if handedOff {
			return
		}
		if wgReserved {
			wgReserved = false
			l.wg.Add(-2)
		}
		releaseOwned()
		cleanupOutput()
	}()

	// Fast early check under l.mu before allocating temp files, opening a Kit
	// management call, or building the subprocess command and environment.
	l.mu.Lock()
	earlyRefusal, earlyBlockedReason, earlyBlocked := l.engineUpgradePreStartRefusalLocked(launchCtx, action.Model, gen)
	if earlyRefusal != nil {
		if earlyBlocked && opts.fromDeferred && !l.closed && !l.closing.Load() {
			l.recordEngineUpgradeFailureLocked(action.Model, earlyRefusal.Code, earlyRefusal.Detail)
		}
		releaseOwnedLocked()
		if opts.fromDeferred && !l.closed && !l.closing.Load() && l.current != nil && l.current.Available {
			l.applyEngineUpgradeOverlaysLocked(l.current)
			l.signalLocked()
		}
	}
	l.mu.Unlock()
	if earlyRefusal != nil {
		if opts.fromDeferred && !l.closing.Load() {
			l.publishEngineUpgradeSnapshot(true)
		}
		answer.give(earlyRefusal)
		if earlyBlocked {
			slog.Warn("local_models.engine_upgrade_blocked_before_launch",
				"model", action.Model,
				"code", earlyRefusal.Code,
				"reason", earlyBlockedReason,
				"deferred", opts.fromDeferred,
				"stage_only", action.StageOnly,
			)
		}
		return
	}

	// Prepare tool snapshot outside l.mu so the lock is never held across
	// temp-file creation, Kit RPC setup, or environment/command construction.
	tool, toolGen := l.toolHandle.Snapshot()
	if tool == nil || !tool.installed() {
		l.mu.Lock()
		releaseOwnedLocked()
		if opts.fromDeferred && !l.closed && !l.closing.Load() && l.current != nil && l.current.Available {
			l.applyEngineUpgradeOverlaysLocked(l.current)
			l.signalLocked()
		}
		l.mu.Unlock()
		if opts.fromDeferred && !l.closing.Load() {
			l.publishEngineUpgradeSnapshot(true)
		}
		answer.give(&wire.LocalModelActionRefusal{Code: CodeToolNotInstalled})
		return
	}

	var follow func(func([]byte) bool) jobTailResult
	if tool.hasManagement() {
		var (
			finalRefusal       *wire.LocalModelActionRefusal
			finalBlockedReason string
			finalBlocked       bool
		)
		l.mu.Lock()
		finalRefusal, finalBlockedReason, finalBlocked = l.engineUpgradePreStartRefusalLocked(launchCtx, action.Model, gen)
		if finalRefusal == nil {
			l.wg.Add(2)
			wgReserved = true
		} else {
			if finalBlocked && opts.fromDeferred && !l.closed && !l.closing.Load() {
				l.recordEngineUpgradeFailureLocked(action.Model, finalRefusal.Code, finalRefusal.Detail)
			}
			releaseOwnedLocked()
			if opts.fromDeferred && !l.closed && !l.closing.Load() && l.current != nil && l.current.Available {
				l.applyEngineUpgradeOverlaysLocked(l.current)
				l.signalLocked()
			}
		}
		l.mu.Unlock()
		if finalRefusal != nil {
			if opts.fromDeferred && !l.closing.Load() {
				l.publishEngineUpgradeSnapshot(true)
			}
			answer.give(finalRefusal)
			if finalBlocked {
				slog.Warn("local_models.engine_upgrade_blocked_before_launch",
					"model", action.Model,
					"code", finalRefusal.Code,
					"reason", finalBlockedReason,
					"deferred", opts.fromDeferred,
					"stage_only", action.StageOnly,
				)
			}
			return
		}
		releaseKit := l.holdKit()
		kitHandedOff := false
		defer func() {
			if !kitHandedOff {
				releaseKit()
			}
		}()
		client, err := l.modelClient(launchCtx, tool, toolGen)
		var startedJob *kitJob
		if err == nil {
			startedJob, err = client.startJob(launchCtx, libraryActions, action)
		}
		if err != nil {
			refusal := &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "the Computer could not start localmodels"}
			l.mu.Lock()
			if opts.fromDeferred && !l.closed && !l.closing.Load() {
				l.recordEngineUpgradeFailureLocked(action.Model, "UNKNOWN_ERROR", refusal.Detail)
			}
			releaseOwnedLocked()
			if opts.fromDeferred && !l.closed && !l.closing.Load() && l.current != nil && l.current.Available {
				l.applyEngineUpgradeOverlaysLocked(l.current)
				l.signalLocked()
			}
			l.mu.Unlock()
			slog.Warn("local_models.engine_upgrade_start_failed", "model", action.Model, "error", err)
			if opts.fromDeferred && !l.closing.Load() {
				l.publishEngineUpgradeSnapshot(true)
			}
			answer.give(refusal)
			return
		}
		l.mu.Lock()
		finalRefusal, finalBlockedReason, finalBlocked = l.engineUpgradePreStartRefusalLocked(launchCtx, action.Model, gen)
		if finalRefusal != nil {
			if finalBlocked && opts.fromDeferred && !l.closed && !l.closing.Load() {
				l.recordEngineUpgradeFailureLocked(action.Model, finalRefusal.Code, finalRefusal.Detail)
			}
			releaseOwnedLocked()
			if opts.fromDeferred && !l.closed && !l.closing.Load() && l.current != nil && l.current.Available {
				l.applyEngineUpgradeOverlaysLocked(l.current)
				l.signalLocked()
			}
		} else if opts.preclaimedOverlayID == 0 {
			l.activeUpgradeLaunches++
			opts.holdsLaunchSlot = true
			if !opts.holdsModelSlot {
				l.claimUpgradeModelLocked(action.Model)
				opts.holdsModelSlot = true
			}
		}
		l.mu.Unlock()
		if finalRefusal != nil {
			startedJob.cancel(context.Background())
			if opts.fromDeferred && !l.closing.Load() {
				l.publishEngineUpgradeSnapshot(true)
			}
			answer.give(finalRefusal)
			if finalBlocked {
				slog.Warn("local_models.engine_upgrade_blocked_before_launch",
					"model", action.Model,
					"code", finalRefusal.Code,
					"reason", finalBlockedReason,
					"deferred", opts.fromDeferred,
					"stage_only", action.StageOnly,
				)
			}
			return
		}
		kitHandedOff = true
		follow = func(consume func([]byte) bool) jobTailResult {
			defer releaseKit()
			code, err := startedJob.follow(l.ctx, func(raw []byte) { consume(raw) })
			if err != nil && l.ctx.Err() == nil {
				l.scheduleBackgroundRefresh()
			}
			return jobTailResult{exitCode: code}
		}
	} else {
		jobFile, err := legacyOutput(l.jobDirectory)
		if err != nil {
			refusal := &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "the Computer could not start localmodels"}
			l.mu.Lock()
			if opts.fromDeferred && !l.closed && !l.closing.Load() {
				l.recordEngineUpgradeFailureLocked(action.Model, "UNKNOWN_ERROR", refusal.Detail)
			}
			releaseOwnedLocked()
			if opts.fromDeferred && !l.closed && !l.closing.Load() && l.current != nil && l.current.Available {
				l.applyEngineUpgradeOverlaysLocked(l.current)
				l.signalLocked()
			}
			l.mu.Unlock()
			slog.Warn("local_models.engine_upgrade_output_failed", "model", action.Model, "error", err)
			if opts.fromDeferred && !l.closing.Load() {
				l.publishEngineUpgradeSnapshot(true)
			}
			answer.give(refusal)
			return
		}
		output = jobFile
		outputPath = jobFile.Name()
		cmd := tool.command(l.environment, action)
		cmd.Stdout, cmd.Stderr = output, output
		process.Prepare(cmd)
		l.invokeEngineUpgradeAfterCmdPrepareHook(action)

		// Serialize the final eligibility/fence check through non-blocking
		// cmd.Start() and slot/waitgroup accounting under a single l.mu hold so no
		// concurrent Refresh commit or StopAll/Close can interleave before process
		// start, then unlock before temp-file cleanup and snapshot publication.
		var (
			finalRefusal       *wire.LocalModelActionRefusal
			finalBlockedReason string
			finalBlocked       bool
			startErr           error
		)
		l.mu.Lock()
		finalRefusal, finalBlockedReason, finalBlocked = l.engineUpgradePreStartRefusalLocked(launchCtx, action.Model, gen)
		l.invokeEngineUpgradeAfterFinalScanHook(action)
		if finalRefusal == nil {
			// Re-check atomic closing and cancellation right after the row scan and
			// immediately before cmd.Start() so a Close() already blocked on l.mu
			// never lets this launch spawn a subprocess.
			switch {
			case l.closing.Load() || l.closed || (l.ctx != nil && l.ctx.Err() != nil):
				r := closedRefusal
				finalRefusal = &r
			case launchCtx != nil && launchCtx.Err() != nil:
				r := stoppingRefusal
				finalRefusal = &r
			}
		}
		if finalRefusal != nil {
			if finalBlocked && opts.fromDeferred && !l.closed && !l.closing.Load() {
				l.recordEngineUpgradeFailureLocked(action.Model, finalRefusal.Code, finalRefusal.Detail)
			}
			releaseOwnedLocked()
			if opts.fromDeferred && !l.closed && !l.closing.Load() && l.current != nil && l.current.Available {
				l.applyEngineUpgradeOverlaysLocked(l.current)
				l.signalLocked()
			}
		} else {
			startErr = cmd.Start()
			if startErr != nil {
				if opts.fromDeferred && !l.closed && !l.closing.Load() {
					l.recordEngineUpgradeFailureLocked(action.Model, "UNKNOWN_ERROR", "the Computer could not start localmodels")
				}
				releaseOwnedLocked()
				if opts.fromDeferred && !l.closed && !l.closing.Load() && l.current != nil && l.current.Available {
					l.applyEngineUpgradeOverlaysLocked(l.current)
					l.signalLocked()
				}
			} else {
				l.wg.Add(2)
				wgReserved = true
				if opts.preclaimedOverlayID == 0 {
					l.activeUpgradeLaunches++
					opts.holdsLaunchSlot = true
					if !opts.holdsModelSlot {
						l.claimUpgradeModelLocked(action.Model)
						opts.holdsModelSlot = true
					}
				}
			}
		}
		l.mu.Unlock()

		if finalRefusal != nil {
			cleanupOutput()
			if opts.fromDeferred && !l.closing.Load() {
				l.publishEngineUpgradeSnapshot(true)
			}
			answer.give(finalRefusal)
			if finalBlocked {
				slog.Warn("local_models.engine_upgrade_blocked_before_launch",
					"model", action.Model,
					"code", finalRefusal.Code,
					"reason", finalBlockedReason,
					"deferred", opts.fromDeferred,
					"stage_only", action.StageOnly,
				)
			}
			return
		}
		if startErr != nil {
			cleanupOutput()
			slog.Warn("local_models.engine_upgrade_start_failed", "model", action.Model, "error", startErr)
			refusal := &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "the Computer could not start localmodels"}
			if opts.fromDeferred && !l.closing.Load() {
				l.publishEngineUpgradeSnapshot(true)
			}
			answer.give(refusal)
			return
		}
		_ = output.Close()
		output = nil

		slog.Info("local_models.engine_upgrade_started", "model", action.Model, "pid", cmd.Process.Pid, "deferred", opts.fromDeferred, "stage_only", action.StageOnly)
		exited, done := legacyExitWithDone(cmd)
		l.invokeEngineUpgradeChildStartedHook(action, done)
		follow = func(consume func([]byte) bool) jobTailResult {
			return l.tailLegacyWithDone(action, outputPath, exited, done, consume)
		}
	}

	handedOff = true
	readKitEvents(l, follow, parseUpgradeEvent, func(events <-chan upgradeEvent, ended <-chan jobTailResult) {
		defer func() {
			if r := recover(); r != nil {
				slog.Error("local_models.engine_upgrade_supervisor_panic", "model", action.Model, "panic", redact.Text(fmt.Sprint(r)))
				answer.giveNonBlocking(&wire.LocalModelActionRefusal{
					Code:   CodeToolFailed,
					Detail: "engine upgrade supervisor panicked",
				})
			}
		}()
		l.superviseEngineUpgrade(action, events, ended, answer, opts)
	})
}

func (l *Library) superviseEngineUpgrade(action Action, events <-chan upgradeEvent, ended <-chan jobTailResult, answer *pendingAnswer, opts engineUpgradeLaunchOpts) {
	answered := opts.preclaimedOverlayID != 0
	accepted := opts.preclaimedOverlayID != 0
	overlayID := opts.preclaimedOverlayID
	ownedJob := opts.preclaimedJob
	launchSlotHeld := opts.holdsLaunchSlot
	modelSlotHeld := opts.holdsModelSlot
	releaseSwapUnload := opts.releaseSwapUnload
	stageHandoff := false
	reaped := false
	hookPanicked := false
	var panicRefusal *wire.LocalModelActionRefusal
	ensureSwapBarrier := func() {
		if releaseSwapUnload != nil {
			return
		}
		l.mu.Lock()
		l.markUnloadingLocked(action.Model)
		l.mu.Unlock()
		modelID := action.Model
		var once sync.Once
		releaseSwapUnload = func() {
			once.Do(func() {
				l.mu.Lock()
				l.clearUnloadingLocked(modelID)
				l.mu.Unlock()
			})
		}
	}
	clearSwapUnloadLocked := func() {
		if releaseSwapUnload != nil {
			releaseSwapUnload = nil
			l.clearUnloadingLocked(action.Model)
		}
	}
	clearSwapUnload := func() {
		if releaseSwapUnload != nil {
			l.mu.Lock()
			clearSwapUnloadLocked()
			l.mu.Unlock()
		}
	}
	clearOwnedJobLocked := func() {
		if ownedJob == nil {
			return
		}
		if l.jobs[action.Model] == ownedJob {
			delete(l.jobs, action.Model)
		}
		ownedJob = nil
	}
	releaseLaunchSlotLocked := func() {
		if launchSlotHeld {
			launchSlotHeld = false
			l.releaseUpgradeLaunchLocked()
		}
		if modelSlotHeld {
			modelSlotHeld = false
			l.releaseUpgradeModelLocked(action.Model)
		}
	}
	// Defer #1 (runs LAST): release overlay, owned job, swap lease barrier,
	// launch/model slots, and any recovered panic refusal ONLY AFTER Defer #2
	// has drained child events, reaped the child, and committed final Refresh.
	defer func() {
		if !stageHandoff {
			if overlayID != 0 || ownedJob != nil {
				l.mu.Lock()
				if overlayID != 0 {
					if cur := l.engineUpgrades[action.Model]; cur != nil && cur.id == overlayID {
						l.clearEngineUpgradeOverlayLocked(action.Model, overlayID)
					}
					overlayID = 0
				}
				clearOwnedJobLocked()
				l.jobEnded[action.Model] = l.commits
				l.mu.Unlock()
			}
		}
		clearSwapUnload()
		if launchSlotHeld || modelSlotHeld {
			l.mu.Lock()
			releaseLaunchSlotLocked()
			l.mu.Unlock()
		}
		if panicRefusal != nil {
			answer.giveNonBlocking(panicRefusal)
		}
	}()
	// Defer #2 (runs FIRST on any unexpected panic): keep the swap lease
	// barrier held across child drain, child reap, overlay clear, and final
	// post-reap Refresh so leases never reopen while the child is still alive
	// or against stale cached state.
	defer func() {
		r := recover()
		if r == nil {
			return
		}
		slog.Error("local_models.engine_upgrade_supervisor_panic", "model", action.Model, "panic", redact.Text(fmt.Sprint(r)))
		stageHandoff = false
		if !action.StageOnly {
			ensureSwapBarrier()
		}
		if !reaped {
			for range events {
			}
			<-ended
			reaped = true
		}
		l.mu.Lock()
		if overlayID != 0 {
			if cur := l.engineUpgrades[action.Model]; cur != nil && cur.id == overlayID {
				l.clearEngineUpgradeOverlayLocked(action.Model, overlayID)
			}
			overlayID = 0
		}
		clearOwnedJobLocked()
		l.jobEnded[action.Model] = l.commits
		l.engineUpgradeNotices[action.Model] = &engineUpgradeNotice{
			state: engineUpgradeStateFailed,
			err: &wire.LocalModelError{
				Code:   CodeToolFailed,
				Detail: "engine upgrade supervisor panicked",
			},
		}
		l.mu.Unlock()
		if l.ctx.Err() == nil {
			_, _ = l.commitAfterModelTransitionWithReleaseLocked(l.ctx, action.Model, "local_models.engine_upgrade_panic_refresh_panic", clearSwapUnloadLocked)
		}
		panicRefusal = &wire.LocalModelActionRefusal{
			Code:   CodeToolFailed,
			Detail: "engine upgrade supervisor panicked",
		}
	}()

	reply := func(refusal *wire.LocalModelActionRefusal) {
		if answered {
			return
		}
		answered, accepted = true, refusal == nil
		if accepted {
			l.mu.Lock()
			l.engineUpgradeSeq++
			overlayID = l.engineUpgradeSeq
			l.engineUpgrades[action.Model] = &engineUpgradeOverlay{
				id:    overlayID,
				state: engineUpgradeStateStaging,
			}
			delete(l.engineUpgradeNotices, action.Model)
			delete(l.causes, action.Model)
			releaseLaunchSlotLocked()
			l.mu.Unlock()
		}
		// Retain launchSlotHeld on refusal until child exit is reaped via <-ended
		// so no second --stage-only process starts while this child is exiting.
		answer.give(refusal)
	}

	var (
		modelDone     *upgradeEvent
		finalResult   *upgradeEvent
		lastError     *upgradeEvent
		rollbackStart *upgradeEvent
		stageTotal    uint64
	)

	for event := range events {
		switch event.Event {
		case "plan":
			// localmodels emits plan before claiming library upgrade locks, so
			// wait for the first post-lock event (stage_start, model_swap_start,
			// result, or error) before confirming acceptance.
		case "stage_start":
			reply(nil)
			stageTotal = event.totalValue()
			changed := false
			l.mu.Lock()
			if cur := l.engineUpgrades[action.Model]; cur != nil && cur.id == overlayID && !cur.restarting {
				cur.state = engineUpgradeStateStaging
				merged := mergeModelDownloadProgress(cur.progress, &wire.LocalModelDownloadProgress{
					Step:       "download",
					DoneBytes:  0,
					TotalBytes: stageTotal,
				})
				if !modelDownloadProgressEqual(cur.progress, merged) {
					cur.progress = merged
					changed = true
				}
			}
			l.mu.Unlock()
			if changed {
				if invokeHookSafely("local_models.engine_upgrade_publish_panic", action.Model, func() {
					l.publishEngineUpgradeSnapshot(true)
				}) {
					hookPanicked = true
				}
			}
		case "stage_progress":
			reply(nil)
			total := event.totalValue()
			if total == 0 {
				total = stageTotal
			}
			incoming := &wire.LocalModelDownloadProgress{
				Step:           "download",
				DoneBytes:      event.doneValue(),
				TotalBytes:     total,
				BytesPerSecond: event.speedValue(),
				Source:         clip(strings.TrimSpace(event.Source), 200),
			}
			changed := false
			l.mu.Lock()
			if cur := l.engineUpgrades[action.Model]; cur != nil && cur.id == overlayID && !cur.restarting {
				cur.state = engineUpgradeStateStaging
				merged := mergeModelDownloadProgress(cur.progress, incoming)
				if !modelDownloadProgressEqual(cur.progress, merged) {
					cur.progress = merged
					changed = true
				}
			}
			l.mu.Unlock()
			if changed {
				if invokeHookSafely("local_models.engine_upgrade_publish_panic", action.Model, func() {
					l.publishEngineUpgradeSnapshot(false)
				}) {
					hookPanicked = true
				}
			}
		case "stage_done":
			reply(nil)
			if event.OK != nil && !*event.OK {
				copied := event
				lastError = &copied
			}
		case "model_swap_start", "model_step":
			if event.ModelID != "" && event.ModelID != action.Model {
				continue
			}
			reply(nil)
			ensureSwapBarrier()
			changedPhase := false
			l.mu.Lock()
			if cur := l.engineUpgrades[action.Model]; cur != nil && cur.id == overlayID {
				if !cur.restarting || cur.state != engineUpgradeStateRestarting {
					changedPhase = true
				}
				cur.state = engineUpgradeStateRestarting
				cur.restarting = true
				cur.progress = nil
			}
			if _, exists := l.jobs[action.Model]; !exists {
				ownedJob = &job{action: action}
				l.jobs[action.Model] = ownedJob
			}
			var warmupCancels []context.CancelFunc
			if probeCancel := l.detachProbeCancelLocked(action.Model); probeCancel != nil {
				warmupCancels = append(warmupCancels, probeCancel)
			}
			invalidated, prefixCancels := l.cancelPrefixWarmupLocked(action.Model)
			warmupCancels = append(warmupCancels, prefixCancels...)
			l.mu.Unlock()
			if invokeHookSafely("local_models.engine_upgrade_cancel_panic", action.Model, func() {
				invokeCancelFuncs(warmupCancels)
			}) {
				hookPanicked = true
			}
			if invokeHookSafely("local_models.engine_upgrade_teardown_hook_panic", action.Model, l.notifyBeforeModelTeardown) {
				hookPanicked = true
			}
			if invokeHookSafely("local_models.engine_upgrade_invalidation_hook_panic", action.Model, func() {
				l.notifyPrefixWarmupInvalidatedModels(invalidated)
			}) {
				hookPanicked = true
			}
			if changedPhase {
				if invokeHookSafely("local_models.engine_upgrade_publish_panic", action.Model, func() {
					l.publishEngineUpgradeSnapshot(true)
				}) {
					hookPanicked = true
				}
			}
		case "model_rollback_start":
			if event.ModelID != "" && event.ModelID != action.Model {
				continue
			}
			reply(nil)
			copied := event
			rollbackStart = &copied
		case "model_done":
			if event.ModelID != "" && event.ModelID != action.Model {
				continue
			}
			reply(nil)
			copied := event
			modelDone = &copied
		case "result":
			reply(nil)
			copied := event
			finalResult = &copied
		case "error":
			copied := event
			lastError = &copied
			reply(event.refusal())
		}
	}

	exitCode := (<-ended).exitCode
	reaped = true
	if l.ctx.Err() != nil {
		return
	}
	if !accepted && (launchSlotHeld || modelSlotHeld) {
		l.mu.Lock()
		releaseLaunchSlotLocked()
		l.mu.Unlock()
	}
	if !answered {
		slog.Warn("local_models.engine_upgrade_without_events", "model", action.Model, "exit_code", exitCode)
		reply(&wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "localmodels exited without a result"})
	}
	if !accepted {
		if opts.fromDeferred {
			code := "UNKNOWN_ERROR"
			detail := "the engine upgrade could not start"
			if lastError != nil {
				errVal := lastError.modelError()
				code, detail = errVal.Code, errVal.Detail
			}
			invokeHookSafely("local_models.engine_upgrade_publish_panic", action.Model, func() {
				l.recordEngineUpgradeFailure(action.Model, code, detail)
			})
		} else if answer.missed() {
			_, _ = l.commitAfterModelTransitionWithReleaseLocked(l.ctx, action.Model, "local_models.engine_upgrade_refresh_panic", clearSwapUnloadLocked)
		}
		clearSwapUnload()
		return
	}

	rolledBackOK := false
	upgradeFailed := false
	var noticeErr *wire.LocalModelError

	switch {
	case modelDone != nil && modelDone.RolledBack && (modelDone.RollbackOK == nil || *modelDone.RollbackOK):
		rolledBackOK = true
		noticeErr = modelDone.modelError()
		if noticeErr.Detail == "" && rollbackStart != nil {
			noticeErr.Detail = rollbackStart.effectiveDetail()
		}
	case modelDone != nil && modelDone.OK != nil && !*modelDone.OK:
		upgradeFailed = true
		noticeErr = modelDone.modelError()
	case finalResult != nil && slices.Contains(finalResult.RolledBackIDs, action.Model):
		rolledBackOK = true
		if rollbackStart != nil {
			noticeErr = rollbackStart.modelError()
		} else if lastError != nil {
			noticeErr = lastError.modelError()
		} else {
			noticeErr = &wire.LocalModelError{Code: "ENGINE_START_FAILED"}
		}
	case finalResult != nil && finalResult.OK != nil && !*finalResult.OK:
		upgradeFailed = true
		if lastError != nil {
			noticeErr = lastError.modelError()
		} else if rollbackStart != nil {
			noticeErr = rollbackStart.modelError()
		} else {
			noticeErr = &wire.LocalModelError{Code: "ENGINE_START_FAILED"}
		}
	case lastError != nil || exitCode != 0:
		upgradeFailed = true
		if lastError != nil {
			noticeErr = lastError.modelError()
		} else {
			noticeErr = &wire.LocalModelError{Code: "ENGINE_START_FAILED", Detail: "engine upgrade exited with an error"}
		}
	}

	if action.StageOnly {
		if !upgradeFailed && !rolledBackOK {
			stageHandoff = true
			l.completeEngineUpgradeStage(action, overlayID)
			return
		}
		code := ""
		if lastError != nil {
			code = strings.ToUpper(strings.TrimSpace(lastError.effectiveCode()))
		}
		canceled := code == "CANCELLED" || code == "CANCELED"
		slog.Info("local_models.engine_upgrade_stage_stopped", "model", action.Model, "exit_code", exitCode, "canceled", canceled)
		l.mu.Lock()
		l.clearEngineUpgradeOverlayLocked(action.Model, overlayID)
		overlayID = 0
		if canceled {
			delete(l.engineUpgradeNotices, action.Model)
		} else {
			l.engineUpgradeNotices[action.Model] = &engineUpgradeNotice{
				state: engineUpgradeStateFailed,
				err:   noticeErr,
			}
		}
		l.mu.Unlock()
		invokeHookSafely("local_models.engine_upgrade_refresh_panic", action.Model, func() {
			l.Refresh(l.ctx)
		})
		return
	}

	outcome := "succeeded"
	if rolledBackOK {
		outcome = "rolled_back"
	} else if upgradeFailed {
		outcome = "failed"
	}
	attrs := []any{"model", action.Model, "exit_code", exitCode, "outcome", outcome}
	if noticeErr != nil && noticeErr.Detail != "" {
		attrs = append(attrs, "detail", redact.Text(clip(noticeErr.Detail, 500)))
	}
	slog.Info("local_models.engine_upgrade_finished", attrs...)

	// Retain the lease barrier across overlay clear, cache invalidation, and
	// final post-swap Refresh commit on ALL outcomes (success, rollback, and
	// failure) so no lease can enter against stale pre-refresh state or stale
	// slot counts before the committed post-swap snapshot is visible.
	ensureSwapBarrier()
	l.mu.Lock()
	l.clearEngineUpgradeOverlayLocked(action.Model, overlayID)
	overlayID = 0
	clearOwnedJobLocked()
	l.jobEnded[action.Model] = l.commits
	switch {
	case rolledBackOK:
		l.engineUpgradeNotices[action.Model] = &engineUpgradeNotice{
			state: engineUpgradeStateRolledBack,
			err:   noticeErr,
		}
	case upgradeFailed:
		l.engineUpgradeNotices[action.Model] = &engineUpgradeNotice{
			state: engineUpgradeStateFailed,
			err:   noticeErr,
		}
	case hookPanicked:
		l.engineUpgradeNotices[action.Model] = &engineUpgradeNotice{
			state: engineUpgradeStateFailed,
			err: &wire.LocalModelError{
				Code:   CodeToolFailed,
				Detail: "engine upgrade hook panicked",
			},
		}
		l.touchActivityLocked(action.Model)
		l.bumpLoadCommitEpochLocked(action.Model)
	default:
		delete(l.engineUpgradeNotices, action.Model)
		l.touchActivityLocked(action.Model)
		l.bumpLoadCommitEpochLocked(action.Model)
	}
	l.mu.Unlock()

	// Invalidate stale concurrency-probe and prefix-warmup caches before
	// Refresh so the new engine binary is probed and warmed immediately.
	l.invalidateEngineUpgradeCaches(action.Model)

	// Unconditionally refresh and verify live serving slots while holding the
	// swap lease barrier, releasing it atomically under l.mu right before
	// publishing the committed post-swap snapshot so subscribers and
	// ActiveJobCount observe zero pending swap barrier as soon as completion is
	// visible. Then notify runtimeChanged because loadedKey tracks model ID +
	// context tokens and does not detect an in-place engine binary swap on the
	// same loaded model.
	snap, _ := l.commitAfterModelTransitionWithReleaseLocked(l.ctx, action.Model, "local_models.engine_upgrade_refresh_panic", clearSwapUnloadLocked)
	clearSwapUnload()
	if snap.Available {
		invokeHookSafely("local_models.engine_upgrade_warmup_panic", action.Model, func() {
			l.reconcilePostTransitionPrefixWarmup(action.Model)
		})
	}
	invokeHookSafely("local_models.engine_upgrade_runtime_changed_panic", action.Model, l.runtimeChanged)
}

// completeEngineUpgradeStage runs after a non-disruptive --stage-only pass
// completes. It re-checks activeLeases under l.mu: if a Run started while
// staging, it defers the swap to waiting_for_idle (marked staged so the next
// lease release skips re-staging); otherwise it atomically claims restarting,
// the swap lease barrier, and l.jobs before launching the swap subprocess.
func (l *Library) completeEngineUpgradeStage(action Action, overlayID uint64) {
	swapAction := action
	swapAction.StageOnly = false

	l.publishMu.Lock()
	l.mu.Lock()
	if l.closed || l.stoppingCount > 0 {
		l.clearEngineUpgradeOverlayLocked(action.Model, overlayID)
		l.mu.Unlock()
		l.publishMu.Unlock()
		return
	}
	row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == action.Model })
	if refusal := engineUpgradeBlockedRefusal(row); refusal != nil {
		blockedReason := row.EngineUpdate.BlockedReason
		l.clearEngineUpgradeOverlayLocked(action.Model, overlayID)
		l.recordEngineUpgradeFailureLocked(action.Model, refusal.Code, refusal.Detail)
		var published *wire.LocalModelsSnapshot
		if l.current != nil && l.current.Available {
			l.advanceObservedAtLocked()
			l.applyEngineUpgradeOverlaysLocked(l.current)
			l.signalLocked()
			if l.progressTimer != nil {
				l.progressTimer.Stop()
				l.progressTimer = nil
			}
			l.lastProgress = l.now()
			copied := cloneSnapshot(*l.current)
			published = &copied
		}
		l.mu.Unlock()
		func() {
			defer l.publishMu.Unlock()
			if published != nil {
				l.publishSafely(*published)
			}
		}()
		slog.Warn("local_models.engine_upgrade_blocked_after_stage", "model", action.Model, "code", refusal.Code, "reason", blockedReason)
		return
	}
	if row != nil && row.State != "absent" && !action.ForceTerminate && (l.loadReservationHeldLocked(action.Model) || l.isConcurrencyProbingLocked(action.Model, row)) && l.activeUpgradeModels[action.Model] == 0 && !l.isUnloadingLocked(action.Model) {
		l.clearEngineUpgradeOverlayLocked(action.Model, overlayID)
		l.pendingEngineUpgrades[action.Model] = pendingEngineUpgrade{
			action: swapAction,
			staged: true,
		}
		var (
			wait      deferredUpgradeReservationWait
			startWait bool
		)
		if !l.hasActiveLeasesLocked(action.Model) {
			wait, startWait = l.takeDeferredUpgradeLoadWaitLocked(action.Model)
		}
		var published *wire.LocalModelsSnapshot
		if l.current != nil && l.current.Available {
			l.advanceObservedAtLocked()
			l.applyEngineUpgradeOverlaysLocked(l.current)
			l.signalLocked()
			if l.progressTimer != nil {
				l.progressTimer.Stop()
				l.progressTimer = nil
			}
			l.lastProgress = l.now()
			copied := cloneSnapshot(*l.current)
			published = &copied
		}
		l.mu.Unlock()
		waitStarted := false
		defer func() {
			if startWait && !waitStarted {
				l.mu.Lock()
				if l.deferredUpgradeWaiters[wait.modelID] == wait.token {
					delete(l.deferredUpgradeWaiters, wait.modelID)
				}
				l.mu.Unlock()
				l.wg.Done()
			}
		}()
		func() {
			defer l.publishMu.Unlock()
			if published != nil {
				l.publishSafely(*published)
			}
		}()
		if startWait {
			waitStarted = true
			go l.waitDeferredEngineUpgradeForLoadReservation(wait)
		}
		slog.Info("local_models.engine_upgrade_deferred_after_stage", "model", action.Model, "reason", "load_or_probe")
		return
	}
	if row == nil || (row.State != "loaded" && row.State != "idle") || l.jobs[action.Model] != nil || l.loadReservationHeldLocked(action.Model) || l.activeUpgradeModels[action.Model] > 0 || l.isUnloadingLocked(action.Model) {
		l.clearEngineUpgradeOverlayLocked(action.Model, overlayID)
		l.mu.Unlock()
		l.publishMu.Unlock()
		invokeHookSafely("local_models.engine_upgrade_refresh_panic", action.Model, func() {
			l.Refresh(l.ctx)
		})
		return
	}
	activeLeases := 0
	if act := l.activity[action.Model]; act != nil {
		activeLeases = act.activeLeases
	}
	if row.State == "loaded" && activeLeases > 0 && !action.ForceTerminate {
		l.clearEngineUpgradeOverlayLocked(action.Model, overlayID)
		l.pendingEngineUpgrades[action.Model] = pendingEngineUpgrade{
			action: swapAction,
			staged: true,
		}
		var published *wire.LocalModelsSnapshot
		if l.current != nil && l.current.Available {
			l.advanceObservedAtLocked()
			l.applyEngineUpgradeOverlaysLocked(l.current)
			l.signalLocked()
			if l.progressTimer != nil {
				l.progressTimer.Stop()
				l.progressTimer = nil
			}
			l.lastProgress = l.now()
			copied := cloneSnapshot(*l.current)
			published = &copied
		}
		l.mu.Unlock()
		func() {
			defer l.publishMu.Unlock()
			if published != nil {
				l.publishSafely(*published)
			}
		}()
		slog.Info("local_models.engine_upgrade_deferred_after_stage", "model", action.Model, "active_leases", activeLeases)
		return
	}

	releaseSwapUnload, reserveErr := l.tryReserveUnloadLocked([]string{action.Model}, action.ForceTerminate)
	if reserveErr != nil {
		l.clearEngineUpgradeOverlayLocked(action.Model, overlayID)
		l.mu.Unlock()
		l.publishMu.Unlock()
		invokeHookSafely("local_models.engine_upgrade_refresh_panic", action.Model, func() {
			l.Refresh(l.ctx)
		})
		return
	}
	cur := l.engineUpgrades[action.Model]
	if cur == nil || cur.id != overlayID {
		l.engineUpgradeSeq++
		overlayID = l.engineUpgradeSeq
		cur = &engineUpgradeOverlay{id: overlayID}
		l.engineUpgrades[action.Model] = cur
	}
	cur.state = engineUpgradeStateRestarting
	cur.restarting = true
	cur.progress = nil
	swapJob := &job{action: swapAction}
	l.jobs[action.Model] = swapJob
	var warmupCancels []context.CancelFunc
	if probeCancel := l.detachProbeCancelLocked(action.Model); probeCancel != nil {
		warmupCancels = append(warmupCancels, probeCancel)
	}
	invalidated, prefixCancels := l.cancelPrefixWarmupLocked(action.Model)
	warmupCancels = append(warmupCancels, prefixCancels...)
	var published *wire.LocalModelsSnapshot
	if l.current != nil && l.current.Available {
		l.advanceObservedAtLocked()
		l.applyEngineUpgradeOverlaysLocked(l.current)
		l.signalLocked()
		if l.progressTimer != nil {
			l.progressTimer.Stop()
			l.progressTimer = nil
		}
		l.lastProgress = l.now()
		copied := cloneSnapshot(*l.current)
		published = &copied
	}
	l.mu.Unlock()
	launched := false
	defer func() {
		if !launched {
			if releaseSwapUnload != nil {
				releaseSwapUnload()
			}
			l.releasePreclaimedEngineUpgrade(action.Model, overlayID, swapJob)
		}
	}()
	func() {
		defer l.publishMu.Unlock()
		if published != nil {
			l.publishSafely(*published)
		}
	}()
	invokeCancelFuncs(warmupCancels)
	l.notifyBeforeModelTeardown()
	l.notifyPrefixWarmupInvalidatedModels(invalidated)
	slog.Info("local_models.engine_upgrade_stage_complete_swapping", "model", action.Model)
	launched = true
	l.launchDeferredEngineUpgradeWithBarrier(swapAction, overlayID, swapJob, releaseSwapUnload)
}

func (l *Library) recordEngineUpgradeFailureLocked(modelID, code, detail string) {
	if !slices.Contains(errorCodes, code) {
		code = "UNKNOWN_ERROR"
	}
	if l.engineUpgradeNotices == nil {
		l.engineUpgradeNotices = make(map[string]*engineUpgradeNotice)
	}
	l.engineUpgradeNotices[modelID] = &engineUpgradeNotice{
		state: engineUpgradeStateFailed,
		err: &wire.LocalModelError{
			Code:   code,
			Detail: clip(strings.TrimSpace(detail), 4000),
		},
	}
}

func (l *Library) recordEngineUpgradeFailure(modelID, code, detail string) {
	l.mu.Lock()
	l.recordEngineUpgradeFailureLocked(modelID, code, detail)
	l.mu.Unlock()
	l.publishEngineUpgradeSnapshot(true)
}

func (l *Library) invalidateEngineUpgradeCaches(modelID string) {
	if modelID == "" {
		return
	}
	l.mu.Lock()
	var warmupCancels []context.CancelFunc
	if probeCancel := l.detachProbeCancelLocked(modelID); probeCancel != nil {
		warmupCancels = append(warmupCancels, probeCancel)
	}
	delete(l.piInstances, modelID)
	invalidated, prefixCancels := l.cancelPrefixWarmupLocked(modelID)
	warmupCancels = append(warmupCancels, prefixCancels...)
	l.mu.Unlock()
	invokeHookSafely("local_models.engine_upgrade_cancel_panic", modelID, func() {
		invokeCancelFuncs(warmupCancels)
	})
	invokeHookSafely("local_models.engine_upgrade_teardown_hook_panic", modelID, l.notifyBeforeModelTeardown)
	invokeHookSafely("local_models.engine_upgrade_invalidation_hook_panic", modelID, func() {
		l.notifyPrefixWarmupInvalidatedModels(invalidated)
	})
}
