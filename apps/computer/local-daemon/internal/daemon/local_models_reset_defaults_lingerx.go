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

func isManagedResetReloadRow(row wire.LocalModel, omlx *localmodels.OMLXBackend) bool {
	if omlx != nil && omlx.HandlesModel(row) {
		return omlx.IsManaged()
	}
	switch localmodels.NormalizePresetEngine(row.Engine) {
	case "llama.cpp", "polystrata", "strata", localmodels.EngineMLX:
		return true
	case localmodels.EngineOMLX:
		return omlx != nil && omlx.IsManaged()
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
		addRestored(lh.KnobOMLXMaxConcurrentReqs)
		addRestored(lh.KnobOMLXMemoryGuardGB)
		return true, nil
	}

	// Single transaction owner for preset reset:
	// 1) Snapshot and clear persisted disk presets.
	// 2) Snapshot and clear in-memory frozen active sessions and per-model oMLX
	//    context ceilings.
	// 3) Reload targeted or preset-affected loaded managed models.
	// 4) Roll back disk presets, frozen sessions, and oMLX per-model context
	//    ceilings on any downstream failure (fail-closed).
	trimmedModel := strings.TrimSpace(modelID)
	var (
		clearedDiskIDs   []string
		presetsCleared   bool
		restorePresets   = func() error { return nil }
		hadFrozenPresets bool
		prevFrozenAll    map[string]*localmodels.ModelPreset
		prevOMLXCtxAll   map[string]uint64
		hadOMLXModelCtx  bool
	)
	if psp, ok := d.localModels.(localModelPresetStoreProvider); ok {
		if store := psp.PresetStore(); store != nil {
			var clearErr error
			clearedDiskIDs, restorePresets, clearErr = store.SnapshotAndClearWithIDs(trimmedModel)
			if clearErr != nil {
				return resp, fmt.Errorf("clear saved model presets: %w", clearErr)
			}
			presetsCleared = len(clearedDiskIDs) > 0
		}
	}
	presetCtrl, hasPresetCtrl := d.localModels.(localModelPresetSessionController)
	var omlxBackend *localmodels.OMLXBackend
	if tunable != nil {
		omlxBackend = tunable.OMLXBackend()
	}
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
	if omlxBackend != nil {
		prevOMLXCtxAll = omlxBackend.SnapshotModelContextPresets()
		if trimmedModel == "" {
			for _, v := range prevOMLXCtxAll {
				if v > 0 {
					hadOMLXModelCtx = true
					break
				}
			}
		} else if v, ok := omlxBackend.ModelContextPreset(trimmedModel); ok && v > 0 {
			hadOMLXModelCtx = true
		}
	}

	var globalReloadTargets []string
	if trimmedModel == "" {
		affected := make(map[string]struct{}, len(clearedDiskIDs)+len(prevFrozenAll)+len(prevOMLXCtxAll))
		for _, id := range clearedDiskIDs {
			affected[id] = struct{}{}
		}
		for id, p := range prevFrozenAll {
			if p != nil && !p.IsEmpty() {
				affected[id] = struct{}{}
			}
		}
		for id, v := range prevOMLXCtxAll {
			if v > 0 {
				affected[id] = struct{}{}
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
						if !isManagedResetReloadRow(row, omlxBackend) {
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
	if omlxBackend != nil {
		if trimmedModel == "" {
			omlxBackend.ClearAllModelContextPresets()
		} else {
			omlxBackend.SetModelContextPreset(trimmedModel, 0)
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
		if hasPresetCtrl {
			presetCtrl.RestoreLoadedPresets(prevFrozenAll)
		}
		if omlxBackend != nil {
			omlxBackend.RestoreModelContextPresets(prevOMLXCtxAll)
		}
		if presetsCleared {
			if rbErr := restorePresets(); rbErr != nil {
				slog.Warn("local_models.reset_defaults_preset_rollback_failed", "error", rbErr)
			}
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
