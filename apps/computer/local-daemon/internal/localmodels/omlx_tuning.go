package localmodels

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	defaultOMLXRestartDrainTimeout = 15 * time.Second
	defaultOMLXRestartPollInterval = 100 * time.Millisecond
)

// OMLXRestartTuning summarizes restart-bound oMLX runtime knobs.
type OMLXRestartTuning struct {
	MaxConcurrentRequests int
	MemoryGuardGB         int
	HotCacheMaxSize       string
	PagedSSDCacheMaxSize  string
	MaxContextTokens      uint64
}

// OMLXRestartTuningPatch specifies optional restart-bound tuning mutations.
type OMLXRestartTuningPatch struct {
	MaxConcurrentRequests *int
	MemoryGuardGB         *int
	HotCacheMaxSize       *string
	PagedSSDCacheMaxSize  *string
}

// OMLXRestartTuningOptions allows injecting drain/lifecycle hooks in tests
// while defaulting to live oMLX activity polling and Stop/Start/Healthy.
type OMLXRestartTuningOptions struct {
	DrainTimeout   time.Duration
	PollInterval   time.Duration
	ActiveRequests func(ctx context.Context) (int, error)
	StopFn         func(ctx context.Context) error
	StartFn        func(ctx context.Context, cfg OMLXConfig, baseEnv map[string]string) error
	HealthFn       func(ctx context.Context) bool
}

// IsManaged reports whether this OMLXBackend supervises a managed headless binary.
func (b *OMLXBackend) IsManaged() bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return strings.TrimSpace(b.cfg.BinaryPath) != ""
}

// MaxContextTokens returns the live context-token safety ceiling for oMLX models.
func (b *OMLXBackend) MaxContextTokens() uint64 {
	return b.effectiveMaxContextTokens()
}

func (b *OMLXBackend) effectiveMaxContextTokens() uint64 {
	if b == nil {
		return 0
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.cfg.MaxContextTokens
}

// SetMaxContextTokens hot-updates the context window clamp advertised to Pi
// without restarting oMLX.
func (b *OMLXBackend) SetMaxContextTokens(tokens uint64) {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.cfg.MaxContextTokens = tokens
	b.mu.Unlock()
}

// CurrentRestartTuning returns a thread-safe snapshot of restart-bound oMLX knobs.
func (b *OMLXBackend) CurrentRestartTuning() OMLXRestartTuning {
	if b == nil {
		return OMLXRestartTuning{}
	}
	b.mu.Lock()
	cfg := b.cfg
	b.mu.Unlock()
	guard := cfg.EffectiveMemoryGuard()
	return OMLXRestartTuning{
		MaxConcurrentRequests: guard.MaxConcurrentRequests,
		MemoryGuardGB:         guard.LimitGB,
		HotCacheMaxSize:       guard.HotCacheMaxSize,
		PagedSSDCacheMaxSize:  guard.PagedSSDCacheMaxSize,
		MaxContextTokens:      cfg.MaxContextTokens,
	}
}

// ConfigureModelA8Prefill hot-toggles Apple Silicon A8 prefill on a single oMLX model.
func (b *OMLXBackend) ConfigureModelA8Prefill(ctx context.Context, modelID string, enabled bool) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	if err := b.ConfigureModelSettings(ctx, modelID, map[string]any{"a8_prefill_enabled": enabled}); err != nil {
		return err
	}
	trimmed := strings.TrimSpace(modelID)
	served := b.resolveServedModelID(trimmed)
	b.mu.Lock()
	if b.tunedA8Models == nil {
		b.tunedA8Models = make(map[string]bool)
	}
	if trimmed != "" {
		b.tunedA8Models[trimmed] = enabled
	}
	if served != "" {
		b.tunedA8Models[served] = enabled
	}
	b.mu.Unlock()
	return nil
}

// ModelA8PrefillEnabled reports whether Apple Silicon A8 prefill is currently
// enabled for modelID according to the backend's tracked runtime settings.
func (b *OMLXBackend) ModelA8PrefillEnabled(modelID string) (bool, bool) {
	if b == nil {
		return false, false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return false, false
	}
	served := b.resolveServedModelID(trimmed)
	b.mu.Lock()
	defer b.mu.Unlock()
	if v, ok := b.tunedA8Models[trimmed]; ok {
		return v, true
	}
	if served != "" {
		if v, ok := b.tunedA8Models[served]; ok {
			return v, true
		}
	}
	return false, true
}

// SnapshotTunedA8Models returns a copy of tracked per-model A8 prefill
// overrides so fail-closed global resets can compensate mutated runtime knobs.
func (b *OMLXBackend) SnapshotTunedA8Models() map[string]bool {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.tunedA8Models) == 0 {
		return nil
	}
	out := make(map[string]bool, len(b.tunedA8Models))
	for k, v := range b.tunedA8Models {
		out[k] = v
	}
	return out
}

// ApplyRuntimeRestartTuning drains in-flight oMLX requests, gracefully stops the
// managed oMLX process, applies the patched CLI limits onto the pure global
// tuning baseline (preserving any unrelated active per-model overlay on the
// live process without leaking it into the global baseline), restarts it,
// verifies health, and automatically rolls back to the previous config on
// start failure.
func (b *OMLXBackend) ApplyRuntimeRestartTuning(
	ctx context.Context,
	baseEnv map[string]string,
	patch OMLXRestartTuningPatch,
	opts OMLXRestartTuningOptions,
) error {
	_, err := b.applyRuntimeRestartTuningInternal(ctx, baseEnv, patch, opts, true, nil, false, "", false)
	return err
}

// RestoreGlobalAndModelTuning restores both the pure global baseline guard and
// any active per-model overlay on the managed oMLX process (used by fail-closed
// transaction rollbacks).
func (b *OMLXBackend) RestoreGlobalAndModelTuning(
	ctx context.Context,
	baseEnv map[string]string,
	prevGlobal OMLXMemoryGuard,
	prevOverride *OMLXModelGuardOverride,
	opts OMLXRestartTuningOptions,
) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	conc := prevGlobal.MaxConcurrentRequests
	mem := prevGlobal.LimitGB
	hot := strings.TrimSpace(prevGlobal.HotCacheMaxSize)
	ssd := strings.TrimSpace(prevGlobal.PagedSSDCacheMaxSize)
	patch := OMLXRestartTuningPatch{
		MaxConcurrentRequests: &conc,
		MemoryGuardGB:         &mem,
		HotCacheMaxSize:       &hot,
		PagedSSDCacheMaxSize:  &ssd,
	}
	_, err := b.applyRuntimeRestartTuningInternal(ctx, baseEnv, patch, opts, true, prevOverride, true, "", false)
	return err
}

func (b *OMLXBackend) applyRuntimeRestartTuningInternal(
	ctx context.Context,
	baseEnv map[string]string,
	patch OMLXRestartTuningPatch,
	opts OMLXRestartTuningOptions,
	updateGlobalBaseline bool,
	explicitOverride *OMLXModelGuardOverride,
	replaceOverride bool,
	ownerModel string,
	updateOwner bool,
) (uint64, error) {
	if b == nil {
		return 0, errors.New("omlx backend is nil")
	}
	if !b.IsManaged() && opts.StartFn == nil {
		return 0, errors.New("cannot restart attached read-only oMLX server")
	}

	// Fence and drain crash auto-restart for the whole tuning restart
	// (including the rollback-to-previous-config path below) so no
	// automatic load races the process stop/start. Lock order:
	// crashFence -> b.tuningMu -> b.mu.
	if hook := b.restartFenceHook(); hook != nil {
		release, err := hook("runtime_restart_tuning")
		if err != nil {
			return 0, err
		}
		defer release()
	}

	b.tuningMu.Lock()
	defer b.tuningMu.Unlock()
	return b.applyRuntimeRestartTuningLocked(
		ctx, baseEnv, patch, opts,
		updateGlobalBaseline, explicitOverride, replaceOverride,
		ownerModel, updateOwner,
	)
}

func (b *OMLXBackend) applyRuntimeRestartTuningLocked(
	ctx context.Context,
	baseEnv map[string]string,
	patch OMLXRestartTuningPatch,
	opts OMLXRestartTuningOptions,
	updateGlobalBaseline bool,
	explicitOverride *OMLXModelGuardOverride,
	replaceOverride bool,
	ownerModel string,
	updateOwner bool,
) (uint64, error) {
	drainTimeout := opts.DrainTimeout
	if drainTimeout <= 0 {
		drainTimeout = defaultOMLXRestartDrainTimeout
	}
	pollInterval := opts.PollInterval
	if pollInterval <= 0 {
		pollInterval = defaultOMLXRestartPollInterval
	}

	if err := b.waitForActiveRequestsDrain(ctx, drainTimeout, pollInterval, opts.ActiveRequests); err != nil {
		return 0, err
	}

	b.mu.Lock()
	prevCfg := b.cfg
	nextGlobal := b.globalBaselineGuard
	nextOverride := cloneOMLXModelGuardOverride(b.activeModelGuardOverride)
	nextOwner := b.tuningOwnerModel
	nextCfg := prevCfg
	if updateGlobalBaseline {
		if patch.MaxConcurrentRequests != nil {
			nextGlobal.MaxConcurrentRequests = *patch.MaxConcurrentRequests
		}
		if patch.MemoryGuardGB != nil {
			nextGlobal.LimitGB = *patch.MemoryGuardGB
		}
		if patch.HotCacheMaxSize != nil {
			nextGlobal.HotCacheMaxSize = strings.TrimSpace(*patch.HotCacheMaxSize)
		}
		if patch.PagedSSDCacheMaxSize != nil {
			nextGlobal.PagedSSDCacheMaxSize = strings.TrimSpace(*patch.PagedSSDCacheMaxSize)
		}
		if replaceOverride {
			nextOverride = cloneOMLXModelGuardOverride(explicitOverride)
			if updateOwner {
				nextOwner = strings.TrimSpace(ownerModel)
			}
			if nextOverride == nil {
				nextOwner = ""
			}
		} else if nextOverride != nil {
			// Any field explicitly patched globally supersedes the same field
			// on the running process while leaving unrelated model overrides
			// intact for the currently loaded model without polluting
			// globalBaselineGuard.
			if patch.MemoryGuardGB != nil {
				nextOverride.MemoryGuardGB = nil
			}
			if patch.HotCacheMaxSize != nil {
				nextOverride.HotCacheMaxSize = ""
			}
			if patch.PagedSSDCacheMaxSize != nil {
				nextOverride.PagedSSDCacheMaxSize = ""
			}
			if nextOverride.isEmpty() {
				nextOverride = nil
				nextOwner = ""
			}
		}
		nextCfg.MaxConcurrentRequests = nextGlobal.MaxConcurrentRequests
		nextCfg.MemoryGuardGB = nextGlobal.LimitGB
		nextCfg.HotCacheMaxSize = nextGlobal.HotCacheMaxSize
		nextCfg.PagedSSDCacheMaxSize = nextGlobal.PagedSSDCacheMaxSize
		if nextOverride != nil {
			if nextOverride.MemoryGuardGB != nil {
				nextCfg.MemoryGuardGB = *nextOverride.MemoryGuardGB
			}
			if nextOverride.HotCacheMaxSize != "" {
				nextCfg.HotCacheMaxSize = nextOverride.HotCacheMaxSize
			}
			if nextOverride.PagedSSDCacheMaxSize != "" {
				nextCfg.PagedSSDCacheMaxSize = nextOverride.PagedSSDCacheMaxSize
			}
		}
	} else {
		if patch.MaxConcurrentRequests != nil {
			nextCfg.MaxConcurrentRequests = *patch.MaxConcurrentRequests
		}
		if patch.MemoryGuardGB != nil {
			nextCfg.MemoryGuardGB = *patch.MemoryGuardGB
		}
		if patch.HotCacheMaxSize != nil {
			nextCfg.HotCacheMaxSize = strings.TrimSpace(*patch.HotCacheMaxSize)
		}
		if patch.PagedSSDCacheMaxSize != nil {
			nextCfg.PagedSSDCacheMaxSize = strings.TrimSpace(*patch.PagedSSDCacheMaxSize)
		}
		if replaceOverride {
			nextOverride = cloneOMLXModelGuardOverride(explicitOverride)
			if updateOwner {
				nextOwner = strings.TrimSpace(ownerModel)
			}
			if nextOverride == nil {
				nextOwner = ""
			}
		}
	}
	if err := nextCfg.Validate(); err != nil {
		b.mu.Unlock()
		return 0, err
	}
	b.mu.Unlock()

	stopFn := opts.StopFn
	if stopFn == nil {
		stopFn = b.Stop
	}
	startFn := opts.StartFn
	if startFn == nil {
		startFn = func(startCtx context.Context, cfg OMLXConfig, env map[string]string) error {
			b.mu.Lock()
			b.cfg = cfg
			b.mu.Unlock()
			return b.Start(startCtx, env)
		}
	}
	healthFn := opts.HealthFn
	if healthFn == nil {
		healthFn = b.Healthy
	}

	if err := stopFn(ctx); err != nil {
		return 0, fmt.Errorf("stop omlx before restart tuning: %w", err)
	}

	b.mu.Lock()
	b.cfg = nextCfg
	b.mu.Unlock()

	if err := startFn(ctx, nextCfg, baseEnv); err != nil || !healthFn(ctx) {
		startErr := err
		if startErr == nil {
			startErr = errors.New("omlx failed health check after restart tuning")
		}
		rbCtx := context.WithoutCancel(ctx)
		rbStopErr := stopFn(rbCtx)
		b.mu.Lock()
		b.cfg = prevCfg
		b.mu.Unlock()
		rbStartErr := startFn(rbCtx, prevCfg, baseEnv)
		rbHealthy := rbStartErr == nil && healthFn(rbCtx)
		var rbErrs []error
		if rbStopErr != nil {
			rbErrs = append(rbErrs, fmt.Errorf("rollback stop omlx: %w", rbStopErr))
		}
		if !rbHealthy {
			if rbStartErr != nil {
				rbErrs = append(rbErrs, fmt.Errorf("rollback start omlx: %w", rbStartErr))
			} else {
				rbErrs = append(rbErrs, errors.New("rollback health check failed"))
			}
		}
		if len(rbErrs) > 0 {
			return 0, fmt.Errorf("omlx restart tuning failed (%w) and rollback to previous config also failed: %w", startErr, errors.Join(rbErrs...))
		}
		return 0, fmt.Errorf("omlx restart tuning failed (restored previous config): %w", startErr)
	}
	b.mu.Lock()
	if updateGlobalBaseline {
		b.globalBaselineGuard = nextGlobal
	}
	if updateGlobalBaseline || replaceOverride {
		b.activeModelGuardOverride = nextOverride
		b.tuningOwnerModel = nextOwner
	}
	b.tuningEpoch++
	epoch := b.tuningEpoch
	b.mu.Unlock()
	return epoch, nil
}

// ApplyPresetBeforeLoad merges preset onto this managed oMLX backend's current
// global tuning baseline before loading weights for modelID. Context length is
// isolated per model while process-level memory/KV limits apply to the shared
// backend process.
func (b *OMLXBackend) ApplyPresetBeforeLoad(
	ctx context.Context,
	baseEnv map[string]string,
	modelID string,
	preset ModelPreset,
	allowRestart bool,
) error {
	return b.ApplyEffectivePresetBeforeLoad(ctx, baseEnv, modelID, &preset, allowRestart, OMLXRestartTuningOptions{})
}

// ApplyEffectivePresetBeforeLoad merges preset (nil restores the backend's
// current global tuning baseline and clears only modelID's per-model context
// override) without overwriting user-configured dynamic global tuning policies
// or polluting co-loaded sibling models' context windows.
func (b *OMLXBackend) ApplyEffectivePresetBeforeLoad(
	ctx context.Context,
	baseEnv map[string]string,
	modelID string,
	preset *ModelPreset,
	allowRestart bool,
	opts OMLXRestartTuningOptions,
) error {
	_, _, _, err := b.ApplyEffectivePresetBeforeLoadWithEpoch(ctx, baseEnv, modelID, preset, allowRestart, opts)
	return err
}

// ApplyEffectivePresetBeforeLoadWithEpoch merges preset onto this managed oMLX
// backend under b.tuningMu and reports the committed tuningEpoch, whether
// process-level config changed (restarted or updated while stopped), and
// whether process-level guard or override metadata was mutated.
func (b *OMLXBackend) ApplyEffectivePresetBeforeLoadWithEpoch(
	ctx context.Context,
	baseEnv map[string]string,
	modelID string,
	preset *ModelPreset,
	allowRestart bool,
	opts OMLXRestartTuningOptions,
) (appliedEpoch uint64, cfgChanged bool, mutated bool, err error) {
	if b == nil || !b.IsManaged() {
		return 0, false, false, nil
	}
	var targetModelCtx uint64
	if preset != nil && preset.ContextLength != nil && *preset.ContextLength > 0 {
		targetModelCtx = *preset.ContextLength
	}
	modelOverride := buildOMLXModelGuardOverride(preset)
	ownerModel := ""
	if modelOverride != nil {
		ownerModel = strings.TrimSpace(modelID)
	}

	computeTarget := func() (patch OMLXRestartTuningPatch, needsRestart bool) {
		baseGuard := b.DefaultMemoryGuard()
		targetMemGuardGB := baseGuard.LimitGB
		targetHotCache := baseGuard.HotCacheMaxSize
		targetSSDCache := baseGuard.PagedSSDCacheMaxSize
		if preset != nil {
			if preset.MemoryGuardGB != nil && *preset.MemoryGuardGB > 0 {
				targetMemGuardGB = *preset.MemoryGuardGB
			}
			if hot := strings.TrimSpace(preset.HotCacheMaxSize); hot != "" {
				targetHotCache = hot
			}
			if ssd := strings.TrimSpace(preset.PagedSSDCacheMaxSize); ssd != "" {
				targetSSDCache = ssd
			}
		}
		current := b.CurrentRestartTuning()
		if targetMemGuardGB != current.MemoryGuardGB {
			v := targetMemGuardGB
			patch.MemoryGuardGB = &v
			needsRestart = true
		}
		if !strings.EqualFold(strings.TrimSpace(targetHotCache), strings.TrimSpace(current.HotCacheMaxSize)) {
			v := strings.TrimSpace(targetHotCache)
			patch.HotCacheMaxSize = &v
			needsRestart = true
		}
		if !strings.EqualFold(strings.TrimSpace(targetSSDCache), strings.TrimSpace(current.PagedSSDCacheMaxSize)) {
			v := strings.TrimSpace(targetSSDCache)
			patch.PagedSSDCacheMaxSize = &v
			needsRestart = true
		}
		return patch, needsRestart
	}

	// Fast serialized path when no live restart is needed (equal guard, pure
	// context/max_tokens preset, or stopped backend).
	b.tuningMu.Lock()
	patch, needsRestart := computeTarget()
	if !needsRestart {
		b.mu.Lock()
		changed := !omlxModelGuardOverrideEqual(b.activeModelGuardOverride, modelOverride) || b.tuningOwnerModel != ownerModel
		if changed {
			b.activeModelGuardOverride = modelOverride
			b.tuningOwnerModel = ownerModel
			b.tuningEpoch++
			mutated = true
		}
		appliedEpoch = b.tuningEpoch
		b.setModelContextPresetLocked(modelID, targetModelCtx)
		b.mu.Unlock()
		b.tuningMu.Unlock()
		return appliedEpoch, false, mutated, nil
	}

	b.mu.Lock()
	running := b.running
	if !running && opts.StartFn == nil {
		nextCfg := b.cfg
		if patch.MemoryGuardGB != nil {
			nextCfg.MemoryGuardGB = *patch.MemoryGuardGB
		}
		if patch.HotCacheMaxSize != nil {
			nextCfg.HotCacheMaxSize = *patch.HotCacheMaxSize
		}
		if patch.PagedSSDCacheMaxSize != nil {
			nextCfg.PagedSSDCacheMaxSize = *patch.PagedSSDCacheMaxSize
		}
		if valErr := nextCfg.Validate(); valErr != nil {
			b.mu.Unlock()
			b.tuningMu.Unlock()
			return 0, false, false, valErr
		}
		b.cfg = nextCfg
		b.activeModelGuardOverride = modelOverride
		b.tuningOwnerModel = ownerModel
		b.tuningEpoch++
		appliedEpoch = b.tuningEpoch
		b.setModelContextPresetLocked(modelID, targetModelCtx)
		b.mu.Unlock()
		b.tuningMu.Unlock()
		return appliedEpoch, true, true, nil
	}
	b.mu.Unlock()
	b.tuningMu.Unlock()

	if !allowRestart {
		return 0, false, false, errors.New("managed oMLX restart required to apply memory/KV cache limits, but restart is disabled for automatic recovery")
	}
	restartCtx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	if hook := b.restartFenceHook(); hook != nil {
		release, fenceErr := hook("runtime_restart_tuning")
		if fenceErr != nil {
			return 0, false, false, fenceErr
		}
		defer release()
	}

	// Re-evaluate under b.tuningMu after acquiring the crash fence so concurrent
	// ActionLoad / tuning callers cannot interleave.
	b.tuningMu.Lock()
	defer b.tuningMu.Unlock()
	patch, needsRestart = computeTarget()
	if !needsRestart {
		b.mu.Lock()
		changed := !omlxModelGuardOverrideEqual(b.activeModelGuardOverride, modelOverride) || b.tuningOwnerModel != ownerModel
		if changed {
			b.activeModelGuardOverride = modelOverride
			b.tuningOwnerModel = ownerModel
			b.tuningEpoch++
			mutated = true
		}
		appliedEpoch = b.tuningEpoch
		b.setModelContextPresetLocked(modelID, targetModelCtx)
		b.mu.Unlock()
		return appliedEpoch, false, mutated, nil
	}
	epoch, restartErr := b.applyRuntimeRestartTuningLocked(restartCtx, baseEnv, patch, opts, false, modelOverride, true, ownerModel, true)
	if restartErr != nil {
		return 0, false, false, restartErr
	}
	b.SetModelContextPreset(modelID, targetModelCtx)
	return epoch, true, true, nil
}

// RollbackModelTuningIfEpoch restores prevTuning/prevOverride/prevOwner ONLY if
// the backend's current tuningEpoch still matches expectedEpoch. If another
// load (such as an ordinary Library.Act(ActionLoad) on a sibling model) has
// since updated the shared backend's limits, RollbackModelTuningIfEpoch leaves
// the newer owner's process limits, override, and owner metadata untouched.
func (b *OMLXBackend) RollbackModelTuningIfEpoch(
	ctx context.Context,
	baseEnv map[string]string,
	expectedEpoch uint64,
	prevTuning OMLXRestartTuning,
	prevOverride *OMLXModelGuardOverride,
	prevOwner string,
	cfgChanged bool,
	opts OMLXRestartTuningOptions,
) (rolledBack bool, err error) {
	if b == nil || !b.IsManaged() || expectedEpoch == 0 {
		return false, nil
	}
	b.tuningMu.Lock()
	b.mu.Lock()
	if b.tuningEpoch != expectedEpoch {
		b.mu.Unlock()
		b.tuningMu.Unlock()
		return false, nil
	}
	if !cfgChanged {
		b.activeModelGuardOverride = cloneOMLXModelGuardOverride(prevOverride)
		if b.activeModelGuardOverride == nil {
			b.tuningOwnerModel = ""
		} else {
			b.tuningOwnerModel = strings.TrimSpace(prevOwner)
		}
		b.tuningEpoch++
		b.mu.Unlock()
		b.tuningMu.Unlock()
		return true, nil
	}
	if !b.running && opts.StartFn == nil {
		nextCfg := b.cfg
		nextCfg.MemoryGuardGB = prevTuning.MemoryGuardGB
		nextCfg.HotCacheMaxSize = strings.TrimSpace(prevTuning.HotCacheMaxSize)
		nextCfg.PagedSSDCacheMaxSize = strings.TrimSpace(prevTuning.PagedSSDCacheMaxSize)
		if valErr := nextCfg.Validate(); valErr != nil {
			b.mu.Unlock()
			b.tuningMu.Unlock()
			return false, valErr
		}
		b.cfg = nextCfg
		b.activeModelGuardOverride = cloneOMLXModelGuardOverride(prevOverride)
		if b.activeModelGuardOverride == nil {
			b.tuningOwnerModel = ""
		} else {
			b.tuningOwnerModel = strings.TrimSpace(prevOwner)
		}
		b.tuningEpoch++
		b.mu.Unlock()
		b.tuningMu.Unlock()
		return true, nil
	}
	b.mu.Unlock()
	b.tuningMu.Unlock()

	if hook := b.restartFenceHook(); hook != nil {
		release, fenceErr := hook("runtime_restart_tuning")
		if fenceErr != nil {
			return false, fenceErr
		}
		defer release()
	}

	b.tuningMu.Lock()
	defer b.tuningMu.Unlock()
	b.mu.Lock()
	if b.tuningEpoch != expectedEpoch {
		b.mu.Unlock()
		return false, nil
	}
	b.mu.Unlock()

	memGB := prevTuning.MemoryGuardGB
	hot := prevTuning.HotCacheMaxSize
	ssd := prevTuning.PagedSSDCacheMaxSize
	if _, rbErr := b.applyRuntimeRestartTuningLocked(
		ctx,
		baseEnv,
		OMLXRestartTuningPatch{
			MemoryGuardGB:        &memGB,
			HotCacheMaxSize:      &hot,
			PagedSSDCacheMaxSize: &ssd,
		},
		opts,
		false,
		prevOverride,
		true,
		prevOwner,
		true,
	); rbErr != nil {
		return false, rbErr
	}
	return true, nil
}

func (b *OMLXBackend) waitForActiveRequestsDrain(
	ctx context.Context,
	timeout, poll time.Duration,
	activeFn func(context.Context) (int, error),
) error {
	checkActive := activeFn
	if checkActive == nil {
		checkActive = func(checkCtx context.Context) (int, error) {
			if b.telemetry == nil {
				return 0, nil
			}
			snap := b.telemetry.AssessHealth(checkCtx)
			if snap.Activity != nil {
				return snap.Activity.ActiveRequests, nil
			}
			return 0, nil
		}
	}

	drainCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	if active, err := checkActive(drainCtx); err == nil && active <= 0 {
		return nil
	}
	ticker := time.NewTicker(poll)
	defer ticker.Stop()
	for {
		select {
		case <-drainCtx.Done():
			return errors.New("timed out waiting for active oMLX requests to drain before restart")
		case <-ticker.C:
			if active, err := checkActive(drainCtx); err == nil && active <= 0 {
				return nil
			}
		}
	}
}
