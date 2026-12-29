package localmodels

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	defaultOMLXRestartDrainTimeout       = 15 * time.Second
	defaultOMLXRestartPollInterval       = 100 * time.Millisecond
	defaultOMLXRestartHealthTimeout      = 15 * time.Second
	defaultOMLXRestartHealthPollInterval = 50 * time.Millisecond
	defaultOMLXRestartRollbackTimeout    = 20 * time.Second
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
	DrainTimeout       time.Duration
	PollInterval       time.Duration
	HealthTimeout      time.Duration
	HealthPollInterval time.Duration
	RollbackTimeout    time.Duration
	ActiveRequests     func(ctx context.Context) (int, error)
	StopFn             func(ctx context.Context) error
	StartFn            func(ctx context.Context, cfg OMLXConfig, baseEnv map[string]string) error
	HealthFn           func(ctx context.Context) bool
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

// errOMLXTuningEpochChanged indicates that a newer model load or global tuning
// update took ownership of the shared oMLX backend before or during LoadModel.
var errOMLXTuningEpochChanged = errors.New("shared oMLX process tuning was updated by a newer model load")

type expectedOMLXTuningEpochCtxKey struct{}

type expectedOMLXTuningEpoch struct {
	backend *OMLXBackend
	epoch   uint64
}

func withExpectedOMLXTuningEpoch(ctx context.Context, backend *OMLXBackend, epoch uint64) context.Context {
	if backend == nil {
		return ctx
	}
	return context.WithValue(ctx, expectedOMLXTuningEpochCtxKey{}, expectedOMLXTuningEpoch{
		backend: backend,
		epoch:   epoch,
	})
}

func expectedOMLXTuningEpochFromContext(ctx context.Context, backend *OMLXBackend) (uint64, bool) {
	if ctx == nil || backend == nil {
		return 0, false
	}
	v, ok := ctx.Value(expectedOMLXTuningEpochCtxKey{}).(expectedOMLXTuningEpoch)
	if !ok || v.backend != backend {
		return 0, false
	}
	return v.epoch, true
}

// verifyTuningEpoch checks inside the short b.tuningMu -> b.mu critical
// section (never held across network I/O) that b.tuningEpoch still equals
// expected.
func (b *OMLXBackend) verifyTuningEpoch(expected uint64) error {
	if b == nil {
		return nil
	}
	b.tuningMu.Lock()
	b.mu.Lock()
	cur := b.tuningEpoch
	b.mu.Unlock()
	b.tuningMu.Unlock()
	if cur != expected {
		return fmt.Errorf("%w (expected epoch %d, current %d)", errOMLXTuningEpochChanged, expected, cur)
	}
	return nil
}

// verifyExpectedTuningEpoch checks inside the short b.tuningMu -> b.mu
// critical section (never held across network I/O) that b.tuningEpoch still
// matches the caller's expected epoch carried on ctx.
func (b *OMLXBackend) verifyExpectedTuningEpoch(ctx context.Context) error {
	expected, hasExpected := expectedOMLXTuningEpochFromContext(ctx, b)
	if !hasExpected {
		return nil
	}
	return b.verifyTuningEpoch(expected)
}

// VerifyTuningEpochAndSetModelContext atomically verifies inside
// b.tuningMu -> b.mu that b.tuningEpoch still equals expectedEpoch and records
// modelID's per-model context token only if unchanged.
func (b *OMLXBackend) VerifyTuningEpochAndSetModelContext(modelID string, expectedEpoch uint64, targetCtx uint64) (uint64, error) {
	if b == nil {
		return 0, nil
	}
	b.tuningMu.Lock()
	b.mu.Lock()
	cur := b.tuningEpoch
	if cur != expectedEpoch {
		b.mu.Unlock()
		b.tuningMu.Unlock()
		return 0, fmt.Errorf("%w (expected epoch %d, current %d)", errOMLXTuningEpochChanged, expectedEpoch, cur)
	}
	ctxGen := b.setModelContextPresetLocked(modelID, targetCtx, true)
	b.mu.Unlock()
	b.tuningMu.Unlock()
	return ctxGen, nil
}

func (b *OMLXBackend) currentRestartTuningLocked() OMLXRestartTuning {
	guard := b.cfg.EffectiveMemoryGuard()
	return OMLXRestartTuning{
		MaxConcurrentRequests: guard.MaxConcurrentRequests,
		MemoryGuardGB:         guard.LimitGB,
		HotCacheMaxSize:       guard.HotCacheMaxSize,
		PagedSSDCacheMaxSize:  guard.PagedSSDCacheMaxSize,
		MaxContextTokens:      b.cfg.MaxContextTokens,
	}
}

// CurrentRestartTuning returns a thread-safe snapshot of restart-bound oMLX knobs.
func (b *OMLXBackend) CurrentRestartTuning() OMLXRestartTuning {
	if b == nil {
		return OMLXRestartTuning{}
	}
	b.mu.Lock()
	out := b.currentRestartTuningLocked()
	b.mu.Unlock()
	return out
}

// OMLXTuningApplyResult is captured atomically inside b.tuningMu when applying
// a per-model preset or global tuning change to a managed OMLXBackend. It
// carries both the pre-mutation baseline captured under the lock and the
// resulting tuningEpoch so rollbacks never read stale lock-free snapshots.
type OMLXTuningApplyResult struct {
	// Applied is true whenever the managed backend processed the apply call,
	// even when tuningEpoch == 0 or no process/metadata mutation was needed.
	Applied bool
	// PrevEpoch is b.tuningEpoch immediately before this apply call mutated it.
	PrevEpoch uint64
	// Epoch is b.tuningEpoch immediately after this apply call completed.
	Epoch uint64
	// CfgChanged reports whether process-level CLI guard/cache flags changed.
	CfgChanged bool
	// Mutated reports whether process config, activeModelGuardOverride,
	// tuningOwnerModel, or globalBaselineGuard changed.
	Mutated bool
	// CtxGen is the per-model context preset generation token published for
	// modelID inside this apply call (0 when no modelID was targeted).
	CtxGen uint64
	// PrevModelCtx is the model's prior per-model context override captured
	// inside b.mu before this apply call wrote targetModelCtx.
	PrevModelCtx uint64
	// GlobalBaselineUpdated reports whether globalBaselineGuard was updated.
	GlobalBaselineUpdated bool
	// PrevGlobal is the backend's pure global tuning baseline before mutation.
	PrevGlobal OMLXMemoryGuard
	// GlobalBaselineAfter is the backend's pure global baseline after mutation.
	GlobalBaselineAfter OMLXMemoryGuard
	// PrevTuning is the effective process restart tuning before mutation.
	PrevTuning OMLXRestartTuning
	// PrevOverride is the active per-model guard override before mutation.
	PrevOverride *OMLXModelGuardOverride
	// PrevOwner is the tuningOwnerModel before mutation.
	PrevOwner string
}

// OMLXTuningTx aggregates one or more tuning mutations applied to a single
// managed OMLXBackend within one transaction so RollbackTuningTx can perform
// a single epoch-CAS compensation step.
type OMLXTuningTx struct {
	First                 OMLXTuningApplyResult
	LastEpoch             uint64
	CfgChanged            bool
	GlobalBaselineUpdated bool
	GlobalBaselineAfter   OMLXMemoryGuard
	hasMutation           bool
}

// Record folds a backend tuning apply result into the transaction ledger.
func (tx *OMLXTuningTx) Record(res OMLXTuningApplyResult) {
	if tx == nil || !res.Mutated {
		return
	}
	if !tx.hasMutation {
		tx.First = res
		tx.First.PrevOverride = cloneOMLXModelGuardOverride(res.PrevOverride)
		tx.LastEpoch = res.Epoch
		tx.CfgChanged = res.CfgChanged
		tx.GlobalBaselineUpdated = res.GlobalBaselineUpdated
		tx.GlobalBaselineAfter = res.GlobalBaselineAfter
		tx.hasMutation = true
		return
	}
	// If an unrelated sibling load intervened between our previous mutation and
	// this mutation, preserve the newer sibling's pre-mutation model override
	// and owner rather than reverting to an older pre-tx owner.
	if res.PrevEpoch != tx.LastEpoch {
		tx.First.PrevTuning = res.PrevTuning
		tx.First.PrevOverride = cloneOMLXModelGuardOverride(res.PrevOverride)
		tx.First.PrevOwner = res.PrevOwner
	}
	tx.LastEpoch = res.Epoch
	if res.CfgChanged {
		tx.CfgChanged = true
	}
	if res.GlobalBaselineUpdated {
		if !tx.GlobalBaselineUpdated {
			tx.First.PrevGlobal = res.PrevGlobal
		}
		tx.GlobalBaselineUpdated = true
		tx.GlobalBaselineAfter = res.GlobalBaselineAfter
	}
}

// HasMutation reports whether this transaction mutated backend tuning state.
func (tx *OMLXTuningTx) HasMutation() bool {
	return tx != nil && tx.hasMutation
}

func composeOMLXGlobalAndOverride(base OMLXMemoryGuard, ov *OMLXModelGuardOverride) OMLXRestartTuning {
	out := OMLXRestartTuning{
		MaxConcurrentRequests: base.MaxConcurrentRequests,
		MemoryGuardGB:         base.LimitGB,
		HotCacheMaxSize:       strings.TrimSpace(base.HotCacheMaxSize),
		PagedSSDCacheMaxSize:  strings.TrimSpace(base.PagedSSDCacheMaxSize),
	}
	if ov != nil {
		if ov.MemoryGuardGB != nil && *ov.MemoryGuardGB > 0 {
			out.MemoryGuardGB = *ov.MemoryGuardGB
		}
		if hot := strings.TrimSpace(ov.HotCacheMaxSize); hot != "" {
			out.HotCacheMaxSize = hot
		}
		if ssd := strings.TrimSpace(ov.PagedSSDCacheMaxSize); ssd != "" {
			out.PagedSSDCacheMaxSize = ssd
		}
	}
	return out
}

func omlxRestartTuningFlagsEqual(a, b OMLXRestartTuning) bool {
	return a.MaxConcurrentRequests == b.MaxConcurrentRequests &&
		a.MemoryGuardGB == b.MemoryGuardGB &&
		strings.EqualFold(strings.TrimSpace(a.HotCacheMaxSize), strings.TrimSpace(b.HotCacheMaxSize)) &&
		strings.EqualFold(strings.TrimSpace(a.PagedSSDCacheMaxSize), strings.TrimSpace(b.PagedSSDCacheMaxSize))
}

func omlxMemoryGuardsEqual(a, b OMLXMemoryGuard) bool {
	return a.MaxConcurrentRequests == b.MaxConcurrentRequests &&
		a.LimitGB == b.LimitGB &&
		strings.EqualFold(strings.TrimSpace(a.HotCacheMaxSize), strings.TrimSpace(b.HotCacheMaxSize)) &&
		strings.EqualFold(strings.TrimSpace(a.PagedSSDCacheMaxSize), strings.TrimSpace(b.PagedSSDCacheMaxSize))
}

func omlxGlobalPatch(g OMLXMemoryGuard) OMLXRestartTuningPatch {
	conc := g.MaxConcurrentRequests
	mem := g.LimitGB
	hot := strings.TrimSpace(g.HotCacheMaxSize)
	ssd := strings.TrimSpace(g.PagedSSDCacheMaxSize)
	return OMLXRestartTuningPatch{
		MaxConcurrentRequests: &conc,
		MemoryGuardGB:         &mem,
		HotCacheMaxSize:       &hot,
		PagedSSDCacheMaxSize:  &ssd,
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
	_, err := b.ApplyRuntimeRestartTuningWithToken(ctx, baseEnv, patch, opts)
	return err
}

// ApplyRuntimeRestartTuningWithToken behaves like ApplyRuntimeRestartTuning
// and returns the atomic pre/post tuning compensation token captured inside
// b.tuningMu for fail-closed transaction rollback via RollbackTuningTx.
func (b *OMLXBackend) ApplyRuntimeRestartTuningWithToken(
	ctx context.Context,
	baseEnv map[string]string,
	patch OMLXRestartTuningPatch,
	opts OMLXRestartTuningOptions,
) (OMLXTuningApplyResult, error) {
	return b.applyRuntimeRestartTuningInternal(ctx, baseEnv, patch, opts, true, nil, false, "", false)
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
) (OMLXTuningApplyResult, error) {
	if b == nil {
		return OMLXTuningApplyResult{}, errors.New("omlx backend is nil")
	}
	if !b.IsManaged() && opts.StartFn == nil {
		return OMLXTuningApplyResult{}, errors.New("cannot restart attached read-only oMLX server")
	}

	// Fence and drain crash auto-restart for the whole tuning restart
	// (including the rollback-to-previous-config path below) so no
	// automatic load races the process stop/start. Lock order:
	// crashFence -> b.tuningMu -> b.mu.
	if hook := b.restartFenceHook(); hook != nil {
		release, err := hook("runtime_restart_tuning")
		if err != nil {
			return OMLXTuningApplyResult{}, err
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
) (OMLXTuningApplyResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	drainTimeout := opts.DrainTimeout
	if drainTimeout <= 0 {
		drainTimeout = defaultOMLXRestartDrainTimeout
	}
	pollInterval := opts.PollInterval
	if pollInterval <= 0 {
		pollInterval = defaultOMLXRestartPollInterval
	}
	healthTimeout := opts.HealthTimeout
	if healthTimeout <= 0 {
		healthTimeout = defaultOMLXRestartHealthTimeout
	}
	healthPollInterval := opts.HealthPollInterval
	if healthPollInterval <= 0 {
		healthPollInterval = defaultOMLXRestartHealthPollInterval
	}
	rollbackTimeout := opts.RollbackTimeout
	if rollbackTimeout <= 0 {
		rollbackTimeout = defaultOMLXRestartRollbackTimeout
	}

	if err := b.waitForActiveRequestsDrain(ctx, drainTimeout, pollInterval, opts.ActiveRequests); err != nil {
		return OMLXTuningApplyResult{}, err
	}

	b.mu.Lock()
	prevCfg := b.cfg
	prevGlobal := b.globalBaselineGuard
	prevTuning := b.currentRestartTuningLocked()
	prevOverride := cloneOMLXModelGuardOverride(b.activeModelGuardOverride)
	prevOwner := b.tuningOwnerModel
	prevEpoch := b.tuningEpoch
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
		return OMLXTuningApplyResult{}, err
	}
	b.mu.Unlock()

	stopFn := opts.StopFn
	if stopFn == nil {
		stopFn = b.Stop
	}
	managedStart := opts.StartFn == nil
	startWithExit := func(startCtx context.Context, cfg OMLXConfig) (<-chan struct{}, error) {
		if !managedStart {
			return nil, opts.StartFn(startCtx, cfg, baseEnv)
		}
		b.mu.Lock()
		b.cfg = cfg
		b.mu.Unlock()
		if err := b.Start(startCtx, baseEnv); err != nil {
			return nil, err
		}
		b.mu.Lock()
		exited := b.exited
		running := b.running
		b.mu.Unlock()
		if !running || exited == nil {
			closed := make(chan struct{})
			close(closed)
			return closed, nil
		}
		return exited, nil
	}
	healthFn := opts.HealthFn
	pollHealth := opts.HealthFn == nil || opts.HealthTimeout > 0
	if healthFn == nil {
		healthFn = b.Healthy
		if b.telemetry == nil {
			pollHealth = false
		}
	}

	if err := stopFn(ctx); err != nil {
		return OMLXTuningApplyResult{}, fmt.Errorf("stop omlx before restart tuning: %w", err)
	}

	b.mu.Lock()
	b.cfg = nextCfg
	b.mu.Unlock()

	primaryExitedCh, primaryStartErr := startWithExit(ctx, nextCfg)
	primaryHealthy := false
	primaryChildExited := false
	if primaryStartErr == nil {
		primaryHealthy, primaryChildExited = b.waitForRestartHealth(
			ctx,
			healthFn,
			pollHealth,
			healthTimeout,
			healthPollInterval,
			primaryExitedCh,
		)
	}
	if primaryStartErr != nil || !primaryHealthy {
		startErr := primaryStartErr
		if startErr == nil {
			switch {
			case ctx.Err() != nil:
				startErr = fmt.Errorf("omlx restart tuning interrupted before healthy: %w", ctx.Err())
			case primaryChildExited:
				startErr = errors.New("omlx failed health check after restart tuning: process exited during startup")
			default:
				startErr = errors.New("omlx failed health check after restart tuning")
			}
		}
		rbCtx, rbCancel := context.WithTimeout(context.WithoutCancel(ctx), rollbackTimeout)
		defer rbCancel()
		rbStopErr := stopFn(rbCtx)
		b.mu.Lock()
		b.cfg = prevCfg
		b.mu.Unlock()
		rbExitedCh, rbStartErr := startWithExit(rbCtx, prevCfg)
		rbHealthy := false
		rbChildExited := false
		if rbStartErr == nil {
			rbHealthy, rbChildExited = b.waitForRestartHealth(
				rbCtx,
				healthFn,
				pollHealth,
				healthTimeout,
				healthPollInterval,
				rbExitedCh,
			)
		}
		var rbErrs []error
		if rbStopErr != nil {
			rbErrs = append(rbErrs, fmt.Errorf("rollback stop omlx: %w", rbStopErr))
		}
		if !rbHealthy {
			switch {
			case rbStartErr != nil:
				rbErrs = append(rbErrs, fmt.Errorf("rollback start omlx: %w", rbStartErr))
			case rbChildExited:
				rbErrs = append(rbErrs, errors.New("rollback health check failed: process exited during startup"))
			case rbCtx.Err() != nil:
				rbErrs = append(rbErrs, fmt.Errorf("rollback health check failed: %w", rbCtx.Err()))
			default:
				rbErrs = append(rbErrs, errors.New("rollback health check failed"))
			}
		}
		if len(rbErrs) > 0 {
			return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning failed (%w) and rollback to previous config also failed: %w", startErr, errors.Join(rbErrs...))
		}
		return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning failed (restored previous config): %w", startErr)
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
	return OMLXTuningApplyResult{
		Applied:               true,
		PrevEpoch:             prevEpoch,
		Epoch:                 epoch,
		CfgChanged:            true,
		Mutated:               true,
		GlobalBaselineUpdated: updateGlobalBaseline,
		PrevGlobal:            prevGlobal,
		GlobalBaselineAfter:   nextGlobal,
		PrevTuning:            prevTuning,
		PrevOverride:          prevOverride,
		PrevOwner:             prevOwner,
	}, nil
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
	_, err := b.ApplyEffectivePresetBeforeLoadWithToken(ctx, baseEnv, modelID, preset, allowRestart, opts)
	return err
}

func (b *OMLXBackend) modelContextPresetLocked(modelID string) uint64 {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return 0
	}
	wireID := normalizeOMLXWireModelID(trimmed)
	served := ""
	if s, ok := b.servedModels[trimmed]; ok {
		served = strings.TrimSpace(s)
	} else if wireID != "" {
		if s, ok := b.servedModels[wireID]; ok {
			served = strings.TrimSpace(s)
		}
	}
	for _, key := range []string{trimmed, wireID, served} {
		if key == "" {
			continue
		}
		if v, ok := b.modelContextPresets[key]; ok && v > 0 {
			return v
		}
	}
	return 0
}

// ApplyEffectivePresetBeforeLoadWithToken merges preset onto this managed oMLX
// backend under b.tuningMu and returns a self-contained OMLXTuningApplyResult
// capturing the exact pre-mutation baseline, post-mutation tuningEpoch, and
// per-model context generation inside the same critical section.
func (b *OMLXBackend) ApplyEffectivePresetBeforeLoadWithToken(
	ctx context.Context,
	baseEnv map[string]string,
	modelID string,
	preset *ModelPreset,
	allowRestart bool,
	opts OMLXRestartTuningOptions,
) (OMLXTuningApplyResult, error) {
	if b == nil || !b.IsManaged() {
		return OMLXTuningApplyResult{}, nil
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

	computeTargetLocked := func() (patch OMLXRestartTuningPatch, needsRestart bool) {
		baseGuard := b.globalBaselineGuard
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
		current := b.currentRestartTuningLocked()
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

	applyNoLiveRestartLocked := func(patch OMLXRestartTuningPatch, needsRestart bool) (OMLXTuningApplyResult, bool, error) {
		prevGlobal := b.globalBaselineGuard
		prevTuning := b.currentRestartTuningLocked()
		prevOverride := cloneOMLXModelGuardOverride(b.activeModelGuardOverride)
		prevOwner := b.tuningOwnerModel
		prevEpoch := b.tuningEpoch
		prevModelCtx := b.modelContextPresetLocked(modelID)

		if !needsRestart {
			changed := !omlxModelGuardOverrideEqual(b.activeModelGuardOverride, modelOverride) || b.tuningOwnerModel != ownerModel
			if changed {
				b.activeModelGuardOverride = modelOverride
				b.tuningOwnerModel = ownerModel
				b.tuningEpoch++
			}
			ctxGen := b.setModelContextPresetLocked(modelID, targetModelCtx, true)
			return OMLXTuningApplyResult{
				Applied:      true,
				PrevEpoch:    prevEpoch,
				Epoch:        b.tuningEpoch,
				CfgChanged:   false,
				Mutated:      changed,
				CtxGen:       ctxGen,
				PrevModelCtx: prevModelCtx,
				PrevGlobal:   prevGlobal,
				PrevTuning:   prevTuning,
				PrevOverride: prevOverride,
				PrevOwner:    prevOwner,
			}, true, nil
		}
		if !b.running && opts.StartFn == nil {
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
				return OMLXTuningApplyResult{}, true, valErr
			}
			b.cfg = nextCfg
			b.activeModelGuardOverride = modelOverride
			b.tuningOwnerModel = ownerModel
			b.tuningEpoch++
			ctxGen := b.setModelContextPresetLocked(modelID, targetModelCtx, true)
			return OMLXTuningApplyResult{
				Applied:      true,
				PrevEpoch:    prevEpoch,
				Epoch:        b.tuningEpoch,
				CfgChanged:   true,
				Mutated:      true,
				CtxGen:       ctxGen,
				PrevModelCtx: prevModelCtx,
				PrevGlobal:   prevGlobal,
				PrevTuning:   prevTuning,
				PrevOverride: prevOverride,
				PrevOwner:    prevOwner,
			}, true, nil
		}
		return OMLXTuningApplyResult{}, false, nil
	}

	// Fast serialized path when no live restart is needed (equal guard, pure
	// context/max_tokens preset, or stopped backend).
	b.tuningMu.Lock()
	b.mu.Lock()
	patch, needsRestart := computeTargetLocked()
	if res, handled, applyErr := applyNoLiveRestartLocked(patch, needsRestart); handled {
		b.mu.Unlock()
		b.tuningMu.Unlock()
		return res, applyErr
	}
	b.mu.Unlock()
	b.tuningMu.Unlock()

	if !allowRestart {
		return OMLXTuningApplyResult{}, errors.New("managed oMLX restart required to apply memory/KV cache limits, but restart is disabled for automatic recovery")
	}
	restartCtx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	if hook := b.restartFenceHook(); hook != nil {
		release, fenceErr := hook("runtime_restart_tuning")
		if fenceErr != nil {
			return OMLXTuningApplyResult{}, fenceErr
		}
		defer release()
	}

	// Re-evaluate under b.tuningMu after acquiring the crash fence so
	// concurrent ActionLoad / tuning callers cannot interleave and pre-mutation
	// baselines are captured atomically inside the same critical section.
	b.tuningMu.Lock()
	defer b.tuningMu.Unlock()
	b.mu.Lock()
	patch, needsRestart = computeTargetLocked()
	if res, handled, applyErr := applyNoLiveRestartLocked(patch, needsRestart); handled {
		b.mu.Unlock()
		return res, applyErr
	}
	prevModelCtx := b.modelContextPresetLocked(modelID)
	b.mu.Unlock()

	res, restartErr := b.applyRuntimeRestartTuningLocked(restartCtx, baseEnv, patch, opts, false, modelOverride, true, ownerModel, true)
	if restartErr != nil {
		return OMLXTuningApplyResult{}, restartErr
	}
	res.PrevModelCtx = prevModelCtx
	res.CtxGen = b.SetModelContextPresetWithToken(modelID, targetModelCtx)
	return res, nil
}

// RollbackTuningTx conditionally compensates a managed OMLXBackend transaction
// recorded in tx under crashFence -> b.tuningMu -> b.mu:
//   - If current tuningEpoch still equals tx.LastEpoch (no newer owner took
//     over), it restores the pre-tx global baseline (when mutated), pre-tx
//     model override, pre-tx owner, and process CLI flags.
//   - If a newer owner has taken over (current tuningEpoch != tx.LastEpoch),
//     it NEVER overwrites the newer owner's model override or owner identity;
//     if tx mutated globalBaselineGuard and no other global patch superseded
//     it, RollbackTuningTx re-synthesizes PrevGlobal + current active override
//     inside b.tuningMu and applies only when effective process flags differ.
func (b *OMLXBackend) RollbackTuningTx(
	ctx context.Context,
	baseEnv map[string]string,
	tx *OMLXTuningTx,
	opts OMLXRestartTuningOptions,
) (rolledBack bool, err error) {
	if b == nil || !b.IsManaged() || tx == nil || !tx.HasMutation() {
		return false, nil
	}

	tryWithoutLiveRestartLocked := func() (done bool, changed bool, err error) {
		if b.tuningEpoch == tx.LastEpoch {
			if !tx.CfgChanged {
				if tx.GlobalBaselineUpdated {
					b.globalBaselineGuard = tx.First.PrevGlobal
				}
				b.activeModelGuardOverride = cloneOMLXModelGuardOverride(tx.First.PrevOverride)
				if b.activeModelGuardOverride == nil {
					b.tuningOwnerModel = ""
				} else {
					b.tuningOwnerModel = strings.TrimSpace(tx.First.PrevOwner)
				}
				b.tuningEpoch++
				return true, true, nil
			}
			if !b.running && opts.StartFn == nil {
				nextCfg := b.cfg
				if tx.GlobalBaselineUpdated {
					composed := composeOMLXGlobalAndOverride(tx.First.PrevGlobal, tx.First.PrevOverride)
					nextCfg.MaxConcurrentRequests = composed.MaxConcurrentRequests
					nextCfg.MemoryGuardGB = composed.MemoryGuardGB
					nextCfg.HotCacheMaxSize = composed.HotCacheMaxSize
					nextCfg.PagedSSDCacheMaxSize = composed.PagedSSDCacheMaxSize
				} else {
					nextCfg.MemoryGuardGB = tx.First.PrevTuning.MemoryGuardGB
					nextCfg.HotCacheMaxSize = strings.TrimSpace(tx.First.PrevTuning.HotCacheMaxSize)
					nextCfg.PagedSSDCacheMaxSize = strings.TrimSpace(tx.First.PrevTuning.PagedSSDCacheMaxSize)
				}
				if valErr := nextCfg.Validate(); valErr != nil {
					return true, false, valErr
				}
				b.cfg = nextCfg
				if tx.GlobalBaselineUpdated {
					b.globalBaselineGuard = tx.First.PrevGlobal
				}
				b.activeModelGuardOverride = cloneOMLXModelGuardOverride(tx.First.PrevOverride)
				if b.activeModelGuardOverride == nil {
					b.tuningOwnerModel = ""
				} else {
					b.tuningOwnerModel = strings.TrimSpace(tx.First.PrevOwner)
				}
				b.tuningEpoch++
				return true, true, nil
			}
			return false, false, nil
		}

		// A newer owner has taken over (b.tuningEpoch != tx.LastEpoch). Never
		// overwrite b.activeModelGuardOverride or b.tuningOwnerModel.
		if !tx.GlobalBaselineUpdated ||
			!omlxMemoryGuardsEqual(b.globalBaselineGuard, tx.GlobalBaselineAfter) ||
			omlxMemoryGuardsEqual(b.globalBaselineGuard, tx.First.PrevGlobal) {
			return true, false, nil
		}
		composed := composeOMLXGlobalAndOverride(tx.First.PrevGlobal, b.activeModelGuardOverride)
		if omlxRestartTuningFlagsEqual(composed, b.currentRestartTuningLocked()) {
			b.globalBaselineGuard = tx.First.PrevGlobal
			b.tuningEpoch++
			return true, true, nil
		}
		if !b.running && opts.StartFn == nil {
			nextCfg := b.cfg
			nextCfg.MaxConcurrentRequests = composed.MaxConcurrentRequests
			nextCfg.MemoryGuardGB = composed.MemoryGuardGB
			nextCfg.HotCacheMaxSize = composed.HotCacheMaxSize
			nextCfg.PagedSSDCacheMaxSize = composed.PagedSSDCacheMaxSize
			if valErr := nextCfg.Validate(); valErr != nil {
				return true, false, valErr
			}
			b.cfg = nextCfg
			b.globalBaselineGuard = tx.First.PrevGlobal
			b.tuningEpoch++
			return true, true, nil
		}
		return false, false, nil
	}

	b.tuningMu.Lock()
	b.mu.Lock()
	if done, changed, fastErr := tryWithoutLiveRestartLocked(); done {
		b.mu.Unlock()
		b.tuningMu.Unlock()
		return changed, fastErr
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
	if done, changed, fastErr := tryWithoutLiveRestartLocked(); done {
		b.mu.Unlock()
		return changed, fastErr
	}
	stillOwner := b.tuningEpoch == tx.LastEpoch
	curOverride := cloneOMLXModelGuardOverride(b.activeModelGuardOverride)
	curOwner := b.tuningOwnerModel
	b.mu.Unlock()

	if stillOwner {
		if tx.GlobalBaselineUpdated {
			if _, rbErr := b.applyRuntimeRestartTuningLocked(
				ctx,
				baseEnv,
				omlxGlobalPatch(tx.First.PrevGlobal),
				opts,
				true,
				tx.First.PrevOverride,
				true,
				tx.First.PrevOwner,
				true,
			); rbErr != nil {
				return false, rbErr
			}
			return true, nil
		}
		memGB := tx.First.PrevTuning.MemoryGuardGB
		hot := tx.First.PrevTuning.HotCacheMaxSize
		ssd := tx.First.PrevTuning.PagedSSDCacheMaxSize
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
			tx.First.PrevOverride,
			true,
			tx.First.PrevOwner,
			true,
		); rbErr != nil {
			return false, rbErr
		}
		return true, nil
	}

	// Preserve newer owner's curOverride and curOwner while restoring
	// globalBaselineGuard composed cleanly inside b.tuningMu.
	if _, rbErr := b.applyRuntimeRestartTuningLocked(
		ctx,
		baseEnv,
		omlxGlobalPatch(tx.First.PrevGlobal),
		opts,
		true,
		curOverride,
		true,
		curOwner,
		true,
	); rbErr != nil {
		return false, rbErr
	}
	return true, nil
}

func isClosedChan(ch <-chan struct{}) bool {
	if ch == nil {
		return false
	}
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

func (b *OMLXBackend) waitForRestartHealth(
	ctx context.Context,
	healthFn func(context.Context) bool,
	pollEnabled bool,
	timeout time.Duration,
	pollInterval time.Duration,
	exitedCh <-chan struct{},
) (healthy bool, childExited bool) {
	if healthFn == nil {
		return false, false
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return false, false
	}
	if isClosedChan(exitedCh) {
		return false, true
	}
	if !pollEnabled {
		if !healthFn(ctx) {
			return false, isClosedChan(exitedCh)
		}
		if isClosedChan(exitedCh) {
			return false, true
		}
		if ctx.Err() != nil {
			return false, false
		}
		return true, false
	}
	if timeout <= 0 {
		timeout = defaultOMLXRestartHealthTimeout
	}
	if pollInterval <= 0 {
		pollInterval = defaultOMLXRestartHealthPollInterval
	}
	waitCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	timer := time.NewTimer(pollInterval)
	if !timer.Stop() {
		select {
		case <-timer.C:
		default:
		}
	}
	defer timer.Stop()

	for {
		if isClosedChan(exitedCh) {
			return false, true
		}
		if waitCtx.Err() != nil {
			return false, false
		}
		if healthFn(waitCtx) {
			if isClosedChan(exitedCh) {
				return false, true
			}
			if waitCtx.Err() != nil || ctx.Err() != nil {
				return false, false
			}
			return true, false
		}
		if isClosedChan(exitedCh) {
			return false, true
		}
		if waitCtx.Err() != nil {
			return false, false
		}
		timer.Reset(pollInterval)
		select {
		case <-exitedCh:
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			return false, true
		case <-waitCtx.Done():
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			return false, isClosedChan(exitedCh)
		case <-timer.C:
		}
	}
}

func drainWaitError(ctx, drainCtx context.Context) error {
	if err := ctx.Err(); err != nil && !errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("cancelled waiting for active oMLX requests to drain before restart: %w", err)
	}
	if err := drainCtx.Err(); err != nil {
		return fmt.Errorf("timed out waiting for active oMLX requests to drain before restart: %w", err)
	}
	return errors.New("timed out waiting for active oMLX requests to drain before restart")
}

func (b *OMLXBackend) waitForActiveRequestsDrain(
	ctx context.Context,
	timeout, poll time.Duration,
	activeFn func(context.Context) (int, error),
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if timeout <= 0 {
		timeout = defaultOMLXRestartDrainTimeout
	}
	if poll <= 0 {
		poll = defaultOMLXRestartPollInterval
	}
	if err := ctx.Err(); err != nil {
		return drainWaitError(ctx, ctx)
	}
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
		if ctx.Err() != nil {
			return drainWaitError(ctx, drainCtx)
		}
		return nil
	}
	if drainCtx.Err() != nil {
		return drainWaitError(ctx, drainCtx)
	}
	ticker := time.NewTicker(poll)
	defer ticker.Stop()
	for {
		select {
		case <-drainCtx.Done():
			return drainWaitError(ctx, drainCtx)
		case <-ticker.C:
			if active, err := checkActive(drainCtx); err == nil && active <= 0 {
				if ctx.Err() != nil {
					return drainWaitError(ctx, drainCtx)
				}
				return nil
			}
			if drainCtx.Err() != nil {
				return drainWaitError(ctx, drainCtx)
			}
		}
	}
}
