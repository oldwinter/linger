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

// ApplyRuntimeRestartTuning drains in-flight oMLX requests, gracefully stops the
// managed oMLX process, applies the patched CLI limits, restarts it, verifies
// health, updates the current global tuning baseline, and automatically rolls
// back to the previous config on start failure.
func (b *OMLXBackend) ApplyRuntimeRestartTuning(
	ctx context.Context,
	baseEnv map[string]string,
	patch OMLXRestartTuningPatch,
	opts OMLXRestartTuningOptions,
) error {
	return b.applyRuntimeRestartTuningInternal(ctx, baseEnv, patch, opts, true)
}

func (b *OMLXBackend) applyRuntimeRestartTuningInternal(
	ctx context.Context,
	baseEnv map[string]string,
	patch OMLXRestartTuningPatch,
	opts OMLXRestartTuningOptions,
	updateGlobalBaseline bool,
) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	if !b.IsManaged() && opts.StartFn == nil {
		return errors.New("cannot restart attached read-only oMLX server")
	}

	// Fence and drain crash auto-restart for the whole tuning restart
	// (including the rollback-to-previous-config path below) so no
	// automatic load races the process stop/start. The Library installs
	// the hook when it registers this backend; daemon tuning/rollback and
	// ResetToDefaults callers are covered through the same entry point.
	if hook := b.restartFenceHook(); hook != nil {
		release, err := hook("runtime_restart_tuning")
		if err != nil {
			return err
		}
		defer release()
	}

	drainTimeout := opts.DrainTimeout
	if drainTimeout <= 0 {
		drainTimeout = defaultOMLXRestartDrainTimeout
	}
	pollInterval := opts.PollInterval
	if pollInterval <= 0 {
		pollInterval = defaultOMLXRestartPollInterval
	}

	if err := b.waitForActiveRequestsDrain(ctx, drainTimeout, pollInterval, opts.ActiveRequests); err != nil {
		return err
	}

	b.mu.Lock()
	prevCfg := b.cfg
	nextCfg := prevCfg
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
	if err := nextCfg.Validate(); err != nil {
		b.mu.Unlock()
		return err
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
		return fmt.Errorf("stop omlx before restart tuning: %w", err)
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
		_ = stopFn(rbCtx)
		b.mu.Lock()
		b.cfg = prevCfg
		b.mu.Unlock()
		rbErr := startFn(rbCtx, prevCfg, baseEnv)
		rbHealthy := rbErr == nil && healthFn(rbCtx)
		if !rbHealthy {
			if rbErr == nil {
				rbErr = errors.New("rollback health check failed")
			}
			return fmt.Errorf("omlx restart tuning failed (%w) and rollback to previous config also failed: %w", startErr, rbErr)
		}
		return fmt.Errorf("omlx restart tuning failed (restored previous config): %w", startErr)
	}
	if updateGlobalBaseline {
		b.mu.Lock()
		b.globalBaselineGuard = b.cfg.EffectiveMemoryGuard()
		b.mu.Unlock()
	}
	return nil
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
	if b == nil || !b.IsManaged() {
		return nil
	}
	baseGuard := b.DefaultMemoryGuard()
	var targetModelCtx uint64
	targetMemGuardGB := baseGuard.LimitGB
	targetHotCache := baseGuard.HotCacheMaxSize
	targetSSDCache := baseGuard.PagedSSDCacheMaxSize

	if preset != nil {
		if preset.ContextLength != nil && *preset.ContextLength > 0 {
			targetModelCtx = *preset.ContextLength
		}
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
	var (
		patch        OMLXRestartTuningPatch
		needsRestart bool
	)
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

	if !needsRestart {
		b.SetModelContextPreset(modelID, targetModelCtx)
		return nil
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
		if err := nextCfg.Validate(); err != nil {
			b.mu.Unlock()
			return err
		}
		b.cfg = nextCfg
		b.setModelContextPresetLocked(modelID, targetModelCtx)
		b.mu.Unlock()
		return nil
	}
	b.mu.Unlock()

	if !allowRestart {
		return errors.New("managed oMLX restart required to apply memory/KV cache limits, but restart is disabled for automatic recovery")
	}
	restartCtx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	if err := b.applyRuntimeRestartTuningInternal(restartCtx, baseEnv, patch, opts, false); err != nil {
		return err
	}
	b.SetModelContextPreset(modelID, targetModelCtx)
	return nil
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
