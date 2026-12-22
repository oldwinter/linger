package daemon

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	lh "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

// ResetLocalModelDefaults serializes one-click recovery, restores controllable
// local-model runtime parameters (real startup idle TTL, foreground quiet
// window, standby policy, oMLX context ceiling & adaptive memory guard) to
// factory defaults, restarts managed oMLX BEFORE clearing persisted localhealth
// overrides, and retries loading the requested model when provided.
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

	restartOMLX := func(rctx context.Context) (bool, error) {
		if tunable == nil {
			return false, nil
		}
		omlx := tunable.OMLXBackend()
		if omlx == nil || !omlx.IsManaged() {
			return false, nil
		}
		cfg := omlx.Config()
		adaptive := localmodels.AdaptiveOMLXMemoryGuard(cfg.TotalMemoryBytes)
		current := omlx.CurrentRestartTuning()
		needsRestart := !omlx.Healthy(rctx) ||
			current.MaxConcurrentRequests != adaptive.MaxConcurrentRequests ||
			current.MemoryGuardGB != adaptive.LimitGB ||
			current.HotCacheMaxSize != adaptive.HotCacheMaxSize
		if !needsRestart {
			return false, nil
		}
		maxConc := adaptive.MaxConcurrentRequests
		memGuard := adaptive.LimitGB
		hotCache := adaptive.HotCacheMaxSize
		restartCtx, cancel := context.WithTimeout(rctx, 35*time.Second)
		defer cancel()
		if err := omlx.ApplyRuntimeRestartTuning(restartCtx, d.downloadSourceEnv, localmodels.OMLXRestartTuningPatch{
			MaxConcurrentRequests: &maxConc,
			MemoryGuardGB:         &memGuard,
			HotCacheMaxSize:       &hotCache,
		}, localmodels.OMLXRestartTuningOptions{}); err != nil {
			return false, fmt.Errorf("restart oMLX with default parameters: %w", err)
		}
		addRestored(lh.KnobOMLXMaxConcurrentReqs)
		addRestored(lh.KnobOMLXMemoryGuardGB)
		return true, nil
	}

	// 1. Restore live controllable daemon knobs that drifted from true defaults
	// BEFORE clearing persisted overrides, failing closed on any error.
	if tunable != nil {
		if tunable.IdleUnloadTTL() != defaultTTL {
			tunable.SetIdleUnloadTTL(defaultTTL)
			if omlx := tunable.OMLXBackend(); omlx != nil && omlx.IsManaged() {
				if sp, ok := d.localModels.(localModelSnapshotProvider); ok {
					if snap := sp.Snapshot(); snap != nil {
						for _, m := range snap.Models {
							if m.State == "loaded" && omlx.HandlesModel(m) {
								_ = omlx.ConfigureModelIdleTTL(ctx, m.ID, defaultTTL)
							}
						}
					}
				}
			}
			addRestored(lh.KnobIdleUnloadTTLSec)
		}
		if tunable.ForegroundQuietMs() != nil {
			tunable.SetForegroundQuietMs(nil)
			addRestored(lh.KnobForegroundQuietMs)
		}
		if p := tunable.StandbyPolicy(); p != "" && p != lh.StandbyPolicySkipWhenStandby {
			if err := tunable.SetStandbyPolicy(lh.StandbyPolicySkipWhenStandby); err != nil {
				return resp, fmt.Errorf("restore standby policy: %w", err)
			}
			addRestored(lh.KnobStandbyPolicy)
		}
		if omlx := tunable.OMLXBackend(); omlx != nil && omlx.MaxContextTokens() != 0 {
			omlx.SetMaxContextTokens(0)
			addRestored(lh.KnobOMLXMaxContextTokens)
		}
	}

	// 2. Run serialized localhealth override reset + batched oMLX restart.
	// Errors fail closed and leave persisted overrides intact.
	if svc := d.LocalHealth(); svc != nil {
		lhRes, err := svc.ResetToDefaults(ctx, d.computerID, lh.ResetDefaultsOptions{
			DefaultIdleUnloadTTLSec: defaultTTLSec,
			RestartOMLX:             restartOMLX,
		})
		if err != nil {
			return resp, err
		}
		resp.RestartedOMLX = lhRes.RestartedOMLX
		for _, k := range lhRes.RestoredKeys {
			addRestored(k)
		}
	} else {
		restarted, err := restartOMLX(ctx)
		if err != nil {
			return resp, err
		}
		resp.RestartedOMLX = restarted
	}

	// 3. Reload the target model (if specified) or refresh library snapshot.
	trimmedModel := strings.TrimSpace(modelID)
	if d.localModels != nil {
		if trimmedModel != "" {
			refusal, answered := d.localModels.Act(ctx, localmodels.Action{
				Name:  localmodels.ActionLoad,
				Model: trimmedModel,
			}, time.Now().Add(15*time.Second))
			if answered && refusal == nil {
				resp.ReloadedModelID = trimmedModel
			} else if refusal != nil {
				return resp, fmt.Errorf("reload %s refused (%s): %s", trimmedModel, refusal.Code, refusal.Detail)
			}
		} else if len(resp.RestoredKeys) > 0 || resp.RestartedOMLX {
			refreshCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			_ = d.localModels.Refresh(refreshCtx)
			cancel()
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
