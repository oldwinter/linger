package daemon

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	lh "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

var (
	resetDefaultsReloadWaitTimeout  = 25 * time.Second
	resetDefaultsReloadPollInterval = 100 * time.Millisecond
)

func findSnapshotModel(snap *wire.LocalModelsSnapshot, modelID string) (wire.LocalModel, bool) {
	if snap == nil {
		return wire.LocalModel{}, false
	}
	for _, m := range snap.Models {
		if m.ID == modelID {
			return m, true
		}
	}
	return wire.LocalModel{}, false
}

type localModelReloadWaiter interface {
	ReloadAndWaitLoaded(ctx context.Context, modelID string, timeout time.Duration) error
}

type localModelPresetStoreProvider interface {
	PresetStore() *localmodels.ModelPresetStore
}

type localModelPresetSessionController interface {
	ClearLoadedPreset(modelID string)
	FreezeLoadedPreset(modelID string, preset *localmodels.ModelPreset)
	SnapshotLoadedPresets() map[string]*localmodels.ModelPreset
	RestoreLoadedPresets(prev map[string]*localmodels.ModelPreset)
	ClearAllLoadedPresets() (prev map[string]*localmodels.ModelPreset, hadNonNil bool)
}

type localModelMultiOMLXProvider interface {
	OMLXBackends() []*localmodels.OMLXBackend
}

type localModelStrictPiSyncer interface {
	SyncPiProfileStrict() error
}

func cloneUint64Ptr(in *uint64) *uint64 {
	if in == nil {
		return nil
	}
	v := *in
	return &v
}

func uint64PtrEqual(a, b *uint64) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return *a == *b
}

func isManagedResetReloadRow(row wire.LocalModel, omlxBackends []*localmodels.OMLXBackend) bool {
	var matchedOMLX *localmodels.OMLXBackend
	for _, omlx := range omlxBackends {
		if omlx != nil && omlx.HandlesModel(row) {
			if matchedOMLX != nil {
				// Ambiguous multi-oMLX ownership: fail closed.
				return false
			}
			matchedOMLX = omlx
		}
	}
	if matchedOMLX != nil {
		return matchedOMLX.IsManaged()
	}
	switch localmodels.NormalizePresetEngine(row.Engine) {
	case "llama.cpp", "polystrata", "strata", localmodels.EngineMLX:
		return true
	case localmodels.EngineOMLX:
		return len(omlxBackends) == 1 && omlxBackends[0] != nil && omlxBackends[0].IsManaged()
	default:
		return false
	}
}

// waitForReloadTerminalLoaded waits until target modelID genuinely reaches
// terminal "loaded" state after Act(ActionLoad) accepts the request. When the
// model was already "loaded" before Act, a stale pre-reload "loaded" snapshot
// with an unchanged ObservedAt (and no loading transition) is NOT accepted as
// completion of the newly triggered reload.
func waitForReloadTerminalLoaded(
	ctx context.Context,
	sp localModelSnapshotProvider,
	modelID string,
	preObservedAt string,
	preState string,
	timeout time.Duration,
	pollInterval time.Duration,
) error {
	if timeout <= 0 {
		timeout = 25 * time.Second
	}
	if pollInterval <= 0 {
		pollInterval = 100 * time.Millisecond
	}
	sawLoading := preState == "loading"
	checkOnce := func() (done bool, err error) {
		snap := sp.Snapshot()
		row, found := findSnapshotModel(snap, modelID)
		if !found {
			return false, nil
		}
		if row.State == "loading" {
			sawLoading = true
			return false, nil
		}
		fresh := preObservedAt == "" || snap.ObservedAt != preObservedAt || row.State != preState
		if row.State == "loaded" {
			if preState == "loaded" && !sawLoading && !fresh {
				return false, nil
			}
			return true, nil
		}
		if !fresh && !sawLoading {
			return false, nil
		}
		if row.State == "failed" {
			if row.Error != nil && row.Error.Code != "" {
				return true, fmt.Errorf("reload %s failed (%s): %s", modelID, row.Error.Code, row.Error.Detail)
			}
			return true, fmt.Errorf("reload %s entered failed state", modelID)
		}
		if sawLoading && (row.State == "idle" || row.State == "absent" || row.State == "unavailable") {
			return true, fmt.Errorf("reload %s ended in state %s instead of loaded", modelID, row.State)
		}
		return false, nil
	}

	if done, err := checkOnce(); done {
		return err
	}

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
			if done, err := checkOnce(); done {
				return err
			}
			return fmt.Errorf("reload %s timed out waiting to reach loaded state", modelID)
		case <-ticker.C:
			if done, err := checkOnce(); done {
				return err
			}
		}
	}
}

// ResetLocalModelDefaults serializes one-click recovery, restores controllable
// local-model runtime parameters (real startup idle TTL, foreground quiet
// window, standby policy, oMLX context ceiling & adaptive memory guard) to
// factory defaults strictly inside the canonical lock & after conflict checks,
// confirms oMLX restart BEFORE clearing persisted localhealth overrides, and
// retries loading the requested model when provided.
func (d *Daemon) ResetLocalModelDefaults(ctx context.Context, modelID string) (localmodels.ResetDefaultsResponse, error) {
	resp := localmodels.ResetDefaultsResponse{
		RestoredKeys: []string{},
	}
	if d == nil {
		resp.Noop = true
		return resp, nil
	}

	d.resetDefaultsMu.Lock()
	defer d.resetDefaultsMu.Unlock()

	trimmedModel := strings.TrimSpace(modelID)

	// Acquire the shared preset transaction lock BEFORE the crash auto-restart
	// fence (strict lock order: resetDefaultsMu -> presetTx -> crashFence ->
	// Library/OMLX/Store/Pi locks) so single-model immediate preset writes and
	// global resets never interleave or deadlock.
	var presetStore *localmodels.ModelPresetStore
	if psp, ok := d.localModels.(localModelPresetStoreProvider); ok {
		presetStore = psp.PresetStore()
	}
	if presetStore != nil {
		var (
			releaseTx func()
			txErr     error
		)
		if trimmedModel == "" {
			releaseTx, txErr = presetStore.AcquireGlobalImmediateTx(ctx)
		} else {
			releaseTx, txErr = presetStore.AcquireModelImmediateTx(ctx, trimmedModel)
		}
		if txErr != nil {
			return resp, txErr
		}
		defer releaseTx()
	}

	// Fence and drain crash auto-restart for the whole reset (oMLX tuning
	// restart and the final reload) so no automatic load can race either.
	releaseFence, fenceErr := fenceCrashAutoRestartsForTuning(d.localModels, "reset_to_defaults")
	if fenceErr != nil {
		return resp, fenceErr
	}
	defer releaseFence()

	addRestored := func(key string) {
		if key != "" && !slices.Contains(resp.RestoredKeys, key) {
			resp.RestoredKeys = append(resp.RestoredKeys, key)
		}
	}

	defaultTTL := d.defaultIdleUnloadTTL
	if defaultTTL < 0 {
		defaultTTL = 0
	}
	defaultTTLSec := int(defaultTTL / time.Second)

	tunable, _ := d.localModels.(localModelTuningLibrary)
	var omlxBackend *localmodels.OMLXBackend
	var omlxBackends []*localmodels.OMLXBackend
	if multi, ok := d.localModels.(localModelMultiOMLXProvider); ok {
		omlxBackends = multi.OMLXBackends()
	}
	if tunable != nil {
		omlxBackend = tunable.OMLXBackend()
		if len(omlxBackends) == 0 && omlxBackend != nil {
			omlxBackends = []*localmodels.OMLXBackend{omlxBackend}
		}
	}

	// Snapshot pre-reset global runtime knobs so any downstream failure
	// (including partial multi-model reload failures) compensates every
	// mutated global parameter instead of dropping user settings.
	var (
		prevIdleTTL         time.Duration
		prevQuietMs         *uint64
		prevStandbyPolicy   string
		prevOMLXMaxCtx      uint64
		prevOMLXGlobalGuard localmodels.OMLXMemoryGuard
		prevOMLXOverride    *localmodels.OMLXModelGuardOverride
		restartedOMLXGlobal bool
		reloadedAny         bool
	)
	if tunable != nil {
		prevIdleTTL = tunable.IdleUnloadTTL()
		prevQuietMs = cloneUint64Ptr(tunable.ForegroundQuietMs())
		prevStandbyPolicy = tunable.StandbyPolicy()
	}
	if omlxBackend != nil {
		prevOMLXMaxCtx = omlxBackend.MaxContextTokens()
		prevOMLXGlobalGuard = omlxBackend.DefaultMemoryGuard()
		prevOMLXOverride = omlxBackend.SnapshotModelGuardOverride()
	}

	// Runs strictly inside localhealth's canonical lock & after conflict checks.
	restoreDriftedLiveKnobs := func(rctx context.Context) ([]string, error) {
		if tunable == nil {
			return nil, nil
		}
		var restored []string
		if tunable.IdleUnloadTTL() != defaultTTL {
			prevTTL := tunable.IdleUnloadTTL()
			tunable.SetIdleUnloadTTL(defaultTTL)
			if omlx := tunable.OMLXBackend(); omlx != nil && omlx.IsManaged() {
				if sp, ok := d.localModels.(localModelSnapshotProvider); ok {
					if snap := sp.Snapshot(); snap != nil {
						for _, m := range snap.Models {
							if m.State == "loaded" && omlx.HandlesModel(m) {
								if err := omlx.ConfigureModelIdleTTL(rctx, m.ID, defaultTTL); err != nil {
									tunable.SetIdleUnloadTTL(prevTTL)
									return nil, fmt.Errorf("restore oMLX idle TTL for %s: %w", m.ID, err)
								}
							}
						}
					}
				}
			}
			restored = append(restored, lh.KnobIdleUnloadTTLSec)
		}
		if tunable.ForegroundQuietMs() != nil {
			tunable.SetForegroundQuietMs(nil)
			restored = append(restored, lh.KnobForegroundQuietMs)
		}
		if p := tunable.StandbyPolicy(); p != "" && p != lh.StandbyPolicySkipWhenStandby {
			if err := tunable.SetStandbyPolicy(lh.StandbyPolicySkipWhenStandby); err != nil {
				return nil, fmt.Errorf("restore standby policy: %w", err)
			}
			restored = append(restored, lh.KnobStandbyPolicy)
		}
		if omlx := tunable.OMLXBackend(); omlx != nil && omlx.MaxContextTokens() != 0 {
			omlx.SetMaxContextTokens(0)
			restored = append(restored, lh.KnobOMLXMaxContextTokens)
		}
		return restored, nil
	}

	restartOMLX := func(rctx context.Context, requireRestart bool) (bool, error) {
		if tunable == nil {
			if requireRestart {
				return false, errors.New("local models library is unavailable to confirm default oMLX parameters")
			}
			return false, nil
		}
		omlx := tunable.OMLXBackend()
		if omlx == nil || !omlx.IsManaged() {
			if requireRestart {
				return false, errors.New("managed oMLX backend is unavailable to restart with default parameters")
			}
			return false, nil
		}
		cfg := omlx.Config()
		adaptive := localmodels.AdaptiveOMLXMemoryGuard(cfg.TotalMemoryBytes)
		current := omlx.CurrentRestartTuning()
		baseline := omlx.DefaultMemoryGuard()
		needsRestart := !omlx.Healthy(rctx) ||
			current.MaxConcurrentRequests != adaptive.MaxConcurrentRequests ||
			current.MemoryGuardGB != adaptive.LimitGB ||
			current.HotCacheMaxSize != adaptive.HotCacheMaxSize ||
			current.PagedSSDCacheMaxSize != adaptive.PagedSSDCacheMaxSize ||
			baseline.MaxConcurrentRequests != adaptive.MaxConcurrentRequests ||
			baseline.LimitGB != adaptive.LimitGB ||
			baseline.HotCacheMaxSize != adaptive.HotCacheMaxSize ||
			baseline.PagedSSDCacheMaxSize != adaptive.PagedSSDCacheMaxSize
		if !needsRestart {
			return false, nil
		}
		maxConc := adaptive.MaxConcurrentRequests
		memGuard := adaptive.LimitGB
		hotCache := adaptive.HotCacheMaxSize
		ssdCache := adaptive.PagedSSDCacheMaxSize
		restartCtx, cancel := context.WithTimeout(rctx, 35*time.Second)
		defer cancel()
		if err := omlx.ApplyRuntimeRestartTuning(restartCtx, d.downloadSourceEnv, localmodels.OMLXRestartTuningPatch{
			MaxConcurrentRequests: &maxConc,
			MemoryGuardGB:         &memGuard,
			HotCacheMaxSize:       &hotCache,
			PagedSSDCacheMaxSize:  &ssdCache,
		}, localmodels.OMLXRestartTuningOptions{}); err != nil {
			return false, fmt.Errorf("restart oMLX with default parameters: %w", err)
		}
		restartedOMLXGlobal = true
		addRestored(lh.KnobOMLXMaxConcurrentReqs)
		addRestored(lh.KnobOMLXMemoryGuardGB)
		return true, nil
	}

	// Single transaction owner for preset reset:
	// 1) Snapshot and clear persisted disk presets.
	// 2) Snapshot and clear in-memory frozen active sessions and per-model oMLX
	//    context ceilings.
	// 3) Reload targeted or preset-affected loaded managed models.
	// 4) Roll back disk presets FIRST, then global knobs, frozen sessions, and
	//    per-model oMLX context ceilings, then re-sync Pi on any downstream
	//    failure (fail-closed, propagating any compensation errors).
	var (
		clearedDiskIDs      []string
		presetsCleared      bool
		restorePresets      = func() error { return nil }
		hadFrozenPresets    bool
		prevFrozenAll       map[string]*localmodels.ModelPreset
		prevOMLXCtxByTarget = make(map[*localmodels.OMLXBackend]map[string]uint64, len(omlxBackends))
		hadOMLXModelCtx     bool
	)
	if presetStore != nil {
		var clearErr error
		clearedDiskIDs, restorePresets, clearErr = presetStore.SnapshotAndClearWithIDs(trimmedModel)
		if clearErr != nil {
			return resp, fmt.Errorf("clear saved model presets: %w", clearErr)
		}
		presetsCleared = len(clearedDiskIDs) > 0
	}
	presetCtrl, hasPresetCtrl := d.localModels.(localModelPresetSessionController)
	if hasPresetCtrl {
		prevFrozenAll = presetCtrl.SnapshotLoadedPresets()
		if trimmedModel == "" {
			for _, p := range prevFrozenAll {
				if p != nil && !p.IsEmpty() {
					hadFrozenPresets = true
					break
				}
			}
		} else if p := prevFrozenAll[trimmedModel]; p != nil && !p.IsEmpty() {
			hadFrozenPresets = true
		}
	}
	for _, b := range omlxBackends {
		if b == nil {
			continue
		}
		snapCtx := b.SnapshotModelContextPresets()
		prevOMLXCtxByTarget[b] = snapCtx
		if trimmedModel == "" {
			for _, v := range snapCtx {
				if v > 0 {
					hadOMLXModelCtx = true
					break
				}
			}
		} else if v, ok := b.ModelContextPreset(trimmedModel); ok && v > 0 {
			hadOMLXModelCtx = true
		}
	}

	var globalReloadTargets []string
	if trimmedModel == "" {
		affected := make(map[string]struct{}, len(clearedDiskIDs)+len(prevFrozenAll))
		for _, id := range clearedDiskIDs {
			affected[id] = struct{}{}
		}
		for id, p := range prevFrozenAll {
			if p != nil && !p.IsEmpty() {
				affected[id] = struct{}{}
			}
		}
		for _, snapCtx := range prevOMLXCtxByTarget {
			for id, v := range snapCtx {
				if v > 0 {
					affected[id] = struct{}{}
				}
			}
		}
		if len(affected) > 0 {
			if sp, ok := d.localModels.(localModelSnapshotProvider); ok {
				if snap := sp.Snapshot(); snap != nil {
					for _, row := range snap.Models {
						if row.State != "loaded" {
							continue
						}
						if _, ok := affected[row.ID]; !ok {
							continue
						}
						if !isManagedResetReloadRow(row, omlxBackends) {
							continue
						}
						globalReloadTargets = append(globalReloadTargets, row.ID)
					}
				}
			}
			slices.Sort(globalReloadTargets)
		}
	}

	// Clear in-memory frozen sessions and per-model oMLX context overrides
	// before reload/refresh so reloaded models and subsequent inference
	// immediately observe clean defaults.
	if hasPresetCtrl {
		if trimmedModel == "" {
			presetCtrl.ClearAllLoadedPresets()
		} else {
			presetCtrl.ClearLoadedPreset(trimmedModel)
		}
	}
	for _, b := range omlxBackends {
		if b == nil {
			continue
		}
		if trimmedModel == "" {
			b.ClearAllModelContextPresets()
		} else {
			b.SetModelContextPreset(trimmedModel, 0)
		}
	}

	reloadOneModel := func(rctx context.Context, targetID string) error {
		if d.localModels == nil {
			return fmt.Errorf("local model engine is unavailable to reload %s", targetID)
		}
		// Prefer Library's native job-supervision + commit-generation waiter so
		// a stale pre-reload "loaded" snapshot can never be mistaken for
		// completion of the newly triggered reload job.
		if rw, ok := d.localModels.(localModelReloadWaiter); ok {
			if err := rw.ReloadAndWaitLoaded(rctx, targetID, resetDefaultsReloadWaitTimeout); err != nil {
				return err
			}
			reloadedAny = true
			if resp.ReloadedModelID == "" {
				resp.ReloadedModelID = targetID
			}
			return nil
		}
		sp, hasSnap := d.localModels.(localModelSnapshotProvider)
		if !hasSnap {
			return fmt.Errorf("local model snapshot provider is unavailable to confirm reload of %s", targetID)
		}
		preObservedAt := ""
		preState := ""
		if preSnap := sp.Snapshot(); preSnap != nil {
			preObservedAt = preSnap.ObservedAt
			if preRow, ok := findSnapshotModel(preSnap, targetID); ok {
				preState = preRow.State
			}
		}
		refusal, answered := d.localModels.Act(rctx, localmodels.Action{
			Name:  localmodels.ActionLoad,
			Model: targetID,
		}, time.Now().Add(15*time.Second))
		if !answered {
			return fmt.Errorf("reload %s did not receive confirmation from local model engine", targetID)
		}
		if refusal != nil {
			return fmt.Errorf("reload %s refused (%s): %s", targetID, refusal.Code, refusal.Detail)
		}
		if err := waitForReloadTerminalLoaded(
			rctx,
			sp,
			targetID,
			preObservedAt,
			preState,
			resetDefaultsReloadWaitTimeout,
			resetDefaultsReloadPollInterval,
		); err != nil {
			return err
		}
		reloadedAny = true
		if resp.ReloadedModelID == "" {
			resp.ReloadedModelID = targetID
		}
		return nil
	}

	// Confirm target model reload reaches terminal "loaded" state strictly
	// BEFORE deleting persisted overrides or cancelling collecting verifications
	// so unanswered loads, immediate refusals, delayed loading->failed exits, or
	// timeouts never drop override tracking or falsely mark snapshots rolled_back.
	var confirmReload func(rctx context.Context) error
	if trimmedModel != "" {
		confirmReload = func(rctx context.Context) error {
			return reloadOneModel(rctx, trimmedModel)
		}
	} else if len(globalReloadTargets) > 0 {
		confirmReload = func(rctx context.Context) error {
			for _, targetID := range globalReloadTargets {
				if err := reloadOneModel(rctx, targetID); err != nil {
					return err
				}
			}
			return nil
		}
	}

	rollbackPresetsOnErr := func(err error) (localmodels.ResetDefaultsResponse, error) {
		var compErrs []error
		// 1. Restore persisted disk presets FIRST so no subsequent Refresh or
		// Pi sync can observe the cleared state.
		if presetsCleared {
			if rbErr := restorePresets(); rbErr != nil {
				slog.Warn("local_models.reset_defaults_preset_rollback_failed", "error", rbErr)
				compErrs = append(compErrs, fmt.Errorf("restore saved model presets: %w", rbErr))
			}
		}
		// 2. Compensate mutated global runtime knobs (MaxContextTokens,
		// ForegroundQuietMs, StandbyPolicy, IdleUnloadTTL, and global oMLX
		// restart tuning).
		rbCtx, rbCancel := context.WithTimeout(context.WithoutCancel(ctx), 35*time.Second)
		defer rbCancel()
		if omlxBackend != nil && omlxBackend.MaxContextTokens() != prevOMLXMaxCtx {
			omlxBackend.SetMaxContextTokens(prevOMLXMaxCtx)
		}
		if tunable != nil && !uint64PtrEqual(tunable.ForegroundQuietMs(), prevQuietMs) {
			tunable.SetForegroundQuietMs(cloneUint64Ptr(prevQuietMs))
		}
		if tunable != nil && prevStandbyPolicy != "" && tunable.StandbyPolicy() != prevStandbyPolicy {
			if rbErr := tunable.SetStandbyPolicy(prevStandbyPolicy); rbErr != nil {
				compErrs = append(compErrs, fmt.Errorf("restore standby policy: %w", rbErr))
			}
		}
		if tunable != nil && tunable.IdleUnloadTTL() != prevIdleTTL {
			tunable.SetIdleUnloadTTL(prevIdleTTL)
			if omlxBackend != nil && omlxBackend.IsManaged() {
				if sp, ok := d.localModels.(localModelSnapshotProvider); ok {
					if snap := sp.Snapshot(); snap != nil {
						for _, m := range snap.Models {
							if m.State == "loaded" && omlxBackend.HandlesModel(m) {
								if rbErr := omlxBackend.ConfigureModelIdleTTL(rbCtx, m.ID, prevIdleTTL); rbErr != nil {
									compErrs = append(compErrs, fmt.Errorf("restore oMLX idle TTL for %s: %w", m.ID, rbErr))
								}
							}
						}
					}
				}
			}
		}
		if restartedOMLXGlobal && omlxBackend != nil && omlxBackend.IsManaged() {
			if rbErr := omlxBackend.RestoreGlobalAndModelTuning(rbCtx, d.downloadSourceEnv, prevOMLXGlobalGuard, prevOMLXOverride, localmodels.OMLXRestartTuningOptions{}); rbErr != nil {
				compErrs = append(compErrs, fmt.Errorf("restore oMLX global tuning: %w", rbErr))
			}
		}
		// 3. Restore frozen active preset sessions and per-model oMLX contexts.
		if hasPresetCtrl {
			presetCtrl.RestoreLoadedPresets(prevFrozenAll)
		}
		for b, snapCtx := range prevOMLXCtxByTarget {
			if b != nil {
				b.RestoreModelContextPresets(snapCtx)
			}
		}
		// 4. Refresh snapshot if any model reloaded or global context changed,
		// then strictly sync Pi so partially-reloaded sibling models revert in
		// models.json as well.
		if (reloadedAny || restartedOMLXGlobal || (omlxBackend != nil && prevOMLXMaxCtx != 0)) && d.localModels != nil {
			refreshCtx, cancel := context.WithTimeout(rbCtx, 10*time.Second)
			_ = d.localModels.Refresh(refreshCtx)
			cancel()
		}
		if syncer, ok := d.localModels.(localModelStrictPiSyncer); ok {
			if piErr := syncer.SyncPiProfileStrict(); piErr != nil {
				compErrs = append(compErrs, fmt.Errorf("sync Pi profile after rollback: %w", piErr))
			}
		}
		if len(compErrs) > 0 {
			err = fmt.Errorf("%w (rollback compensation failed: %w)", err, errors.Join(compErrs...))
		}
		return resp, err
	}

	// 1. Run serialized localhealth override reset + in-lock drifted knob
	// restoration + batched oMLX restart + reload confirmation. Any error fails
	// closed and leaves persisted overrides and collecting verifications intact.
	if svc := d.LocalHealth(); svc != nil {
		lhRes, err := svc.ResetToDefaults(ctx, d.computerID, lh.ResetDefaultsOptions{
			DefaultIdleUnloadTTLSec: defaultTTLSec,
			RestoreDriftedLiveKnobs: restoreDriftedLiveKnobs,
			RestartOMLX:             restartOMLX,
			ConfirmReload:           confirmReload,
		})
		if err != nil {
			return rollbackPresetsOnErr(err)
		}
		resp.RestartedOMLX = lhRes.RestartedOMLX
		for _, k := range lhRes.RestoredKeys {
			addRestored(k)
		}
	} else {
		liveKeys, err := restoreDriftedLiveKnobs(ctx)
		if err != nil {
			return rollbackPresetsOnErr(err)
		}
		for _, k := range liveKeys {
			addRestored(k)
		}
		restarted, err := restartOMLX(ctx, false)
		if err != nil {
			return rollbackPresetsOnErr(err)
		}
		resp.RestartedOMLX = restarted
		if confirmReload != nil {
			if err := confirmReload(ctx); err != nil {
				return rollbackPresetsOnErr(err)
			}
		}
	}
	presetsAffected := presetsCleared || hadFrozenPresets || hadOMLXModelCtx
	if presetsAffected {
		if hasPresetCtrl {
			if trimmedModel != "" {
				presetCtrl.FreezeLoadedPreset(trimmedModel, nil)
			} else {
				presetCtrl.ClearAllLoadedPresets()
			}
		}
		addRestored("local_models.model_presets")
	}

	// 2. Refresh library snapshot after a successful non-reload parameter reset.
	if trimmedModel == "" && d.localModels != nil && (len(resp.RestoredKeys) > 0 || resp.RestartedOMLX) {
		refreshCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		_ = d.localModels.Refresh(refreshCtx)
		cancel()
	}
	if presetsAffected {
		if syncer, ok := d.localModels.(localModelStrictPiSyncer); ok {
			if piErr := syncer.SyncPiProfileStrict(); piErr != nil {
				return rollbackPresetsOnErr(fmt.Errorf("sync Pi profile after preset reset: %w", piErr))
			}
		}
	}

	slices.Sort(resp.RestoredKeys)
	if len(resp.RestoredKeys) == 0 && !resp.RestartedOMLX && resp.ReloadedModelID == "" {
		resp.Noop = true
		resp.Summary = "Already at default parameters; no reset needed."
	} else {
		resp.Summary = fmt.Sprintf("Restored %d parameter override(s) to defaults.", len(resp.RestoredKeys))
	}
	slog.Info("local_models.reset_defaults_completed",
		"restored_count", len(resp.RestoredKeys),
		"restarted_omlx", resp.RestartedOMLX,
		"reloaded_model_id", resp.ReloadedModelID,
		"noop", resp.Noop,
	)
	return resp, nil
}
