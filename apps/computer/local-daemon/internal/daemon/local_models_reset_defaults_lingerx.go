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

// ResetLocalModelDefaults rolls back persisted local-health tuning overrides,
// restores controllable runtime parameters (idle TTL, foreground quiet window,
// standby policy, oMLX context ceiling & adaptive memory guard) to factory
// defaults, restarts managed oMLX when active/drifted, and retries loading the
// requested model (or refreshes library health).
func (d *Daemon) ResetLocalModelDefaults(ctx context.Context, modelID string) (localmodels.ResetDefaultsResponse, error) {
	resp := localmodels.ResetDefaultsResponse{
		RestoredKeys: []string{},
	}
	if d == nil {
		return resp, nil
	}

	addRestored := func(key string) {
		if key != "" && !slices.Contains(resp.RestoredKeys, key) {
			resp.RestoredKeys = append(resp.RestoredKeys, key)
		}
	}

	// 1. Roll back all persisted localhealth overrides & cancel regressed verifications.
	if svc := d.LocalHealth(); svc != nil {
		lhRes, err := svc.ResetToDefaults(ctx, d.computerID)
		if err != nil {
			slog.Warn("local_models.reset_defaults_health_failed", "error", err)
		} else {
			for _, k := range lhRes.RestoredKeys {
				addRestored(k)
			}
		}
	}

	// 2. Restore live controllable daemon tuning knobs to safe factory defaults.
	if tunable, ok := d.localModels.(localModelTuningLibrary); ok && tunable != nil {
		if tunable.IdleUnloadTTL() != 0 {
			tunable.SetIdleUnloadTTL(0)
			addRestored(lh.KnobIdleUnloadTTLSec)
		}
		if tunable.ForegroundQuietMs() != nil {
			tunable.SetForegroundQuietMs(nil)
			addRestored(lh.KnobForegroundQuietMs)
		}
		if p := tunable.StandbyPolicy(); p != "" && p != lh.StandbyPolicySkipWhenStandby {
			if err := tunable.SetStandbyPolicy(lh.StandbyPolicySkipWhenStandby); err == nil {
				addRestored(lh.KnobStandbyPolicy)
			}
		}
		if omlx := tunable.OMLXBackend(); omlx != nil {
			if omlx.MaxContextTokens() != 0 {
				omlx.SetMaxContextTokens(0)
				addRestored(lh.KnobOMLXMaxContextTokens)
			}
			if omlx.IsManaged() {
				cfg := omlx.Config()
				adaptive := localmodels.AdaptiveOMLXMemoryGuard(cfg.TotalMemoryBytes)
				current := omlx.CurrentRestartTuning()
				needsRestart := !omlx.Healthy(ctx) ||
					current.MaxConcurrentRequests != adaptive.MaxConcurrentRequests ||
					current.MemoryGuardGB != adaptive.LimitGB ||
					current.HotCacheMaxSize != adaptive.HotCacheMaxSize
				if needsRestart {
					maxConc := adaptive.MaxConcurrentRequests
					memGuard := adaptive.LimitGB
					hotCache := adaptive.HotCacheMaxSize
					restartCtx, cancel := context.WithTimeout(ctx, 35*time.Second)
					err := omlx.ApplyRuntimeRestartTuning(restartCtx, d.downloadSourceEnv, localmodels.OMLXRestartTuningPatch{
						MaxConcurrentRequests: &maxConc,
						MemoryGuardGB:         &memGuard,
						HotCacheMaxSize:       &hotCache,
					}, localmodels.OMLXRestartTuningOptions{})
					cancel()
					if err != nil {
						return resp, fmt.Errorf("restart oMLX with default parameters: %w", err)
					}
					resp.RestartedOMLX = true
					addRestored(lh.KnobOMLXMaxConcurrentReqs)
					addRestored(lh.KnobOMLXMemoryGuardGB)
				}
			}
		}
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
		} else {
			refreshCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			_ = d.localModels.Refresh(refreshCtx)
			cancel()
		}
	}

	slices.Sort(resp.RestoredKeys)
	if len(resp.RestoredKeys) > 0 || resp.RestartedOMLX {
		resp.Summary = fmt.Sprintf("Restored %d parameter override(s) to defaults.", len(resp.RestoredKeys))
	} else {
		resp.Summary = "Parameters were already at factory defaults; refreshed local model health."
	}
	slog.Info("local_models.reset_defaults_completed",
		"restored_count", len(resp.RestoredKeys),
		"restarted_omlx", resp.RestartedOMLX,
		"reloaded_model_id", resp.ReloadedModelID,
	)
	return resp, nil
}
