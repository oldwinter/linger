package localmodels

import (
	"context"
	"errors"
	"fmt"
	"time"
)

const (
	defaultOMLXRestartDrainTimeout       = 15 * time.Second
	defaultOMLXRestartPollInterval       = 100 * time.Millisecond
	defaultOMLXRestartHealthTimeout      = 15 * time.Second
	defaultOMLXRestartHealthPollInterval = 50 * time.Millisecond
	defaultOMLXRestartRollbackTimeout    = 20 * time.Second
	managedPortProbeDialTimeout          = 50 * time.Millisecond
	managedPortProbeRetryDelay           = 25 * time.Millisecond
	managedPortProbeMaxAttempts          = 3
)

var (
	errOMLXPortOccupied             = errors.New("managed oMLX port is already occupied by another listener")
	errOMLXRestartHealthCheckFailed = errors.New("oMLX health check returned unhealthy")
	errOMLXCannotRestartExternal    = errors.New("cannot restart attached read-only oMLX server")
)

type omlxRestartOwnedConfig struct {
	MaxConcurrentRequests int
	MemoryGuardGB         int
	HotCacheMaxSize       string
	PagedSSDCacheMaxSize  string
}

func captureRestartOwnedConfig(cfg OMLXConfig) omlxRestartOwnedConfig {
	return omlxRestartOwnedConfig{
		MaxConcurrentRequests: cfg.MaxConcurrentRequests,
		MemoryGuardGB:         cfg.MemoryGuardGB,
		HotCacheMaxSize:       cfg.HotCacheMaxSize,
		PagedSSDCacheMaxSize:  cfg.PagedSSDCacheMaxSize,
	}
}

func applyRestartOwnedConfig(dst *OMLXConfig, owned omlxRestartOwnedConfig) {
	dst.MaxConcurrentRequests = owned.MaxConcurrentRequests
	dst.MemoryGuardGB = owned.MemoryGuardGB
	dst.HotCacheMaxSize = owned.HotCacheMaxSize
	dst.PagedSSDCacheMaxSize = owned.PagedSSDCacheMaxSize
}

type omlxRestartSpawn struct {
	managed      bool
	gen          uint64
	exitedCh     <-chan struct{}
	genChangedCh <-chan struct{}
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

func (b *OMLXBackend) isBackendShutdown() bool {
	if b == nil {
		return false
	}
	return isClosedChan(b.backendShutdownCh())
}

func (b *OMLXBackend) currentGeneration() uint64 {
	if b == nil {
		return 0
	}
	b.mu.Lock()
	gen := b.processGeneration
	b.mu.Unlock()
	return gen
}

func (b *OMLXBackend) hasExternalStopSinceLocked(sinceExternalStopGen uint64) bool {
	if b.externalStopGen != 0 && b.externalStopGen != sinceExternalStopGen {
		return true
	}
	return b.deliberateStop &&
		(b.processGeneration == 0 || (b.tuningStopGen != b.processGeneration && b.recoveryStopGen != b.processGeneration))
}

func (b *OMLXBackend) isExternalStopActive(sinceExternalStopGen uint64) bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	stopped := b.hasExternalStopSinceLocked(sinceExternalStopGen)
	b.mu.Unlock()
	return stopped
}

type tuningStopResult struct {
	gen uint64
	err error
}

func runStartFnBounded(
	ctx context.Context,
	startFn func(context.Context, OMLXConfig, map[string]string) error,
	cfg OMLXConfig,
	baseEnv map[string]string,
	shutdownCh <-chan struct{},
) (error, bool) {
	if startFn == nil {
		return nil, false
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err, true
	}
	if ctx.Done() == nil && shutdownCh == nil {
		return startFn(ctx, cfg, baseEnv), false
	}
	done := make(chan error, 1)
	go func() {
		done <- startFn(ctx, cfg, baseEnv)
	}()
	select {
	case err := <-done:
		return err, false
	case <-shutdownCh:
		select {
		case err := <-done:
			return err, false
		default:
			return errOMLXBackendClosed, true
		}
	case <-ctx.Done():
		select {
		case err := <-done:
			return err, false
		default:
			return ctx.Err(), true
		}
	}
}

func runStopBounded(ctx context.Context, stopFn func(context.Context) error) (error, bool) {
	if stopFn == nil {
		return nil, false
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err, true
	}
	if ctx.Done() == nil {
		return stopFn(ctx), false
	}
	done := make(chan error, 1)
	go func() {
		done <- stopFn(ctx)
	}()
	select {
	case err := <-done:
		return err, false
	case <-ctx.Done():
		select {
		case err := <-done:
			return err, false
		default:
			return ctx.Err(), true
		}
	}
}

func (b *OMLXBackend) stopForTuning(ctx context.Context, expectGen, entryExternalStopGen uint64) (uint64, error) {
	if b == nil {
		return 0, errors.New("omlx backend is nil")
	}
	b.mu.Lock()
	if b.backendClosedLocked() {
		b.mu.Unlock()
		return 0, errOMLXBackendClosed
	}
	if b.hasExternalStopSinceLocked(entryExternalStopGen) {
		b.mu.Unlock()
		return 0, errOMLXDeliberateStop
	}
	if b.processGeneration != expectGen {
		b.mu.Unlock()
		return 0, errOMLXGenerationChanged
	}
	cmd := b.cmd
	exited := b.exited
	running := b.running
	gracefulTimeout := b.cfg.EffectiveGracefulShutdownTimeout()
	if !running || cmd == nil || cmd.Process == nil {
		clear(b.unconfirmedAsyncTimeouts)
		genNow := b.processGeneration
		b.mu.Unlock()
		return genNow, nil
	}
	b.deliberateStop = true
	b.advanceGenerationLocked()
	tuningStopGen := b.processGeneration
	b.tuningStopGen = tuningStopGen
	b.cancelInflightRequestsLocked()
	b.pruneManagedCancelUnloadsLocked()
	b.mu.Unlock()

	stopErr := b.signalAndWaitStop(ctx, cmd, exited, gracefulTimeout)

	b.mu.Lock()
	closedNow := b.backendClosedLocked()
	extStopped := b.externalStopGen != 0 && b.externalStopGen != entryExternalStopGen
	sameGen := b.processGeneration == tuningStopGen && b.tuningStopGen == tuningStopGen
	if sameGen && !extStopped && !closedNow {
		b.deliberateStop = false
	}
	b.mu.Unlock()

	if closedNow {
		return 0, errOMLXBackendClosed
	}
	if extStopped {
		return 0, errOMLXDeliberateStop
	}
	if !sameGen {
		return 0, errOMLXGenerationChanged
	}
	if stopErr != nil {
		return tuningStopGen, stopErr
	}
	return tuningStopGen, nil
}

func (b *OMLXBackend) runTuningStopBounded(
	ctx context.Context,
	expectGen uint64,
	entryExternalStopGen uint64,
	customStopFn func(context.Context) error,
) (uint64, error, bool) {
	if customStopFn == nil {
		if ctx == nil {
			ctx = context.Background()
		}
		if err := ctx.Err(); err != nil {
			return 0, err, true
		}
		if ctx.Done() == nil {
			genAfter, err := b.stopForTuning(ctx, expectGen, entryExternalStopGen)
			return genAfter, err, false
		}
		done := make(chan tuningStopResult, 1)
		go func() {
			genAfter, err := b.stopForTuning(ctx, expectGen, entryExternalStopGen)
			done <- tuningStopResult{gen: genAfter, err: err}
		}()
		select {
		case res := <-done:
			return res.gen, res.err, false
		case <-ctx.Done():
			select {
			case res := <-done:
				return res.gen, res.err, false
			default:
				return 0, ctx.Err(), true
			}
		}
	}
	b.mu.Lock()
	if b.backendClosedLocked() {
		b.mu.Unlock()
		return 0, errOMLXBackendClosed, false
	}
	if b.hasExternalStopSinceLocked(entryExternalStopGen) {
		b.mu.Unlock()
		return 0, errOMLXDeliberateStop, false
	}
	if b.processGeneration != expectGen {
		b.mu.Unlock()
		return 0, errOMLXGenerationChanged, false
	}
	b.mu.Unlock()

	stopErr, timedOut := runStopBounded(ctx, customStopFn)
	if b.isBackendShutdown() {
		return 0, errOMLXBackendClosed, timedOut
	}
	if b.isExternalStopActive(entryExternalStopGen) {
		return 0, errOMLXDeliberateStop, timedOut
	}
	genAfter := b.currentGeneration()
	if genAfter != expectGen {
		return 0, errOMLXGenerationChanged, timedOut
	}
	return genAfter, stopErr, timedOut
}

func (b *OMLXBackend) cleanupTuningSpawn(
	baseCtx context.Context,
	spawn omlxRestartSpawn,
	entryExternalStopGen uint64,
	customStopFn func(context.Context) error,
	rollbackTimeout time.Duration,
) {
	parent := baseCtx
	if parent == nil {
		parent = context.Background()
	}
	cleanupCtx, cleanupCancel := context.WithTimeout(context.WithoutCancel(parent), rollbackTimeout)
	defer cleanupCancel()
	if !spawn.managed {
		if customStopFn != nil {
			_, _ = runStopBounded(cleanupCtx, customStopFn)
		}
		return
	}
	_, _ = runStopBounded(cleanupCtx, func(stopCtx context.Context) error {
		_, err := b.stopForTuning(stopCtx, spawn.gen, entryExternalStopGen)
		return err
	})
	if spawn.exitedCh != nil {
		select {
		case <-spawn.exitedCh:
		case <-cleanupCtx.Done():
		}
	}
}

func (b *OMLXBackend) spawnTuningProcess(
	startCtx context.Context,
	baseEnv map[string]string,
	targetOwned omlxRestartOwnedConfig,
	expectGen uint64,
	entryExternalStopGen uint64,
	opts OMLXRestartTuningOptions,
	rollbackTimeout time.Duration,
) (omlxRestartSpawn, error) {
	if b.isBackendShutdown() {
		return omlxRestartSpawn{}, errOMLXBackendClosed
	}
	if b.isExternalStopActive(entryExternalStopGen) {
		return omlxRestartSpawn{}, errOMLXDeliberateStop
	}
	if err := startCtx.Err(); err != nil {
		return omlxRestartSpawn{}, err
	}

	if opts.StartFn != nil {
		b.mu.Lock()
		if b.backendClosedLocked() {
			b.mu.Unlock()
			return omlxRestartSpawn{}, errOMLXBackendClosed
		}
		if b.hasExternalStopSinceLocked(entryExternalStopGen) {
			b.mu.Unlock()
			return omlxRestartSpawn{}, errOMLXDeliberateStop
		}
		if b.processGeneration != expectGen {
			b.mu.Unlock()
			return omlxRestartSpawn{}, errOMLXGenerationChanged
		}
		launchCfg := b.cfg
		applyRestartOwnedConfig(&launchCfg, targetOwned)
		genChangedCh := b.genChangedCh
		shutdownCh := b.backendShutdownCh()
		b.mu.Unlock()

		startErr, _ := runStartFnBounded(startCtx, opts.StartFn, launchCfg, baseEnv, shutdownCh)
		if startErr != nil {
			if b.isBackendShutdown() || errors.Is(startErr, errOMLXBackendClosed) {
				return omlxRestartSpawn{}, errOMLXBackendClosed
			}
			if b.isExternalStopActive(entryExternalStopGen) {
				return omlxRestartSpawn{}, errOMLXDeliberateStop
			}
			return omlxRestartSpawn{}, startErr
		}
		if b.isBackendShutdown() {
			b.cleanupTuningSpawn(startCtx, omlxRestartSpawn{managed: false, gen: expectGen}, entryExternalStopGen, opts.StopFn, rollbackTimeout)
			return omlxRestartSpawn{}, errOMLXBackendClosed
		}
		if b.isExternalStopActive(entryExternalStopGen) {
			return omlxRestartSpawn{}, errOMLXDeliberateStop
		}
		if b.currentGeneration() != expectGen {
			return omlxRestartSpawn{}, errOMLXGenerationChanged
		}
		return omlxRestartSpawn{managed: false, gen: expectGen, genChangedCh: genChangedCh}, nil
	}

	b.mu.Lock()
	if b.backendClosedLocked() {
		b.mu.Unlock()
		return omlxRestartSpawn{}, errOMLXBackendClosed
	}
	if b.hasExternalStopSinceLocked(entryExternalStopGen) {
		b.mu.Unlock()
		return omlxRestartSpawn{}, errOMLXDeliberateStop
	}
	if b.processGeneration != expectGen || b.running {
		b.mu.Unlock()
		return omlxRestartSpawn{}, errOMLXGenerationChanged
	}
	probeCfg := b.cfg
	applyRestartOwnedConfig(&probeCfg, targetOwned)
	b.mu.Unlock()

	if err := checkManagedAddressAvailable(startCtx, probeCfg); err != nil {
		return omlxRestartSpawn{}, err
	}

	b.mu.Lock()
	if b.backendClosedLocked() {
		b.mu.Unlock()
		return omlxRestartSpawn{}, errOMLXBackendClosed
	}
	if b.hasExternalStopSinceLocked(entryExternalStopGen) {
		b.mu.Unlock()
		return omlxRestartSpawn{}, errOMLXDeliberateStop
	}
	if b.processGeneration != expectGen || b.running {
		b.mu.Unlock()
		return omlxRestartSpawn{}, errOMLXGenerationChanged
	}
	launchCfg := b.cfg
	applyRestartOwnedConfig(&launchCfg, targetOwned)
	b.mu.Unlock()

	if err := b.startInternalWithConfig(startCtx, baseEnv, expectGen, true, &launchCfg); err != nil {
		if b.isBackendShutdown() {
			return omlxRestartSpawn{}, errOMLXBackendClosed
		}
		if b.isExternalStopActive(entryExternalStopGen) {
			return omlxRestartSpawn{}, errOMLXDeliberateStop
		}
		return omlxRestartSpawn{}, err
	}

	wantGen := expectGen + 1
	b.mu.Lock()
	closedNow := b.backendClosedLocked()
	extStopped := b.hasExternalStopSinceLocked(entryExternalStopGen)
	genAfter := b.processGeneration
	running := b.running
	exitedCh := b.exited
	genChangedCh := b.genChangedCh
	b.mu.Unlock()

	if closedNow {
		b.cleanupTuningSpawn(startCtx, omlxRestartSpawn{managed: true, gen: wantGen, exitedCh: exitedCh}, entryExternalStopGen, nil, rollbackTimeout)
		return omlxRestartSpawn{}, errOMLXBackendClosed
	}
	if extStopped {
		b.cleanupTuningSpawn(startCtx, omlxRestartSpawn{managed: true, gen: wantGen, exitedCh: exitedCh}, entryExternalStopGen, nil, rollbackTimeout)
		return omlxRestartSpawn{}, errOMLXDeliberateStop
	}
	if genAfter != wantGen {
		return omlxRestartSpawn{}, errOMLXGenerationChanged
	}
	if !running || exitedCh == nil {
		closedCh := make(chan struct{})
		close(closedCh)
		exitedCh = closedCh
	}
	return omlxRestartSpawn{managed: true, gen: genAfter, exitedCh: exitedCh, genChangedCh: genChangedCh}, nil
}

func (b *OMLXBackend) executeTuningRestartLifecycleLocked(
	ctx context.Context,
	baseEnv map[string]string,
	opts OMLXRestartTuningOptions,
	prevOwned, nextOwned omlxRestartOwnedConfig,
	preStopGen, entryExternalStopGen, prevEpoch uint64,
	updateGlobalBaseline, replaceOverride bool,
	prevGlobal, nextGlobal OMLXMemoryGuard,
	prevTuning OMLXRestartTuning,
	prevOverride, nextOverride *OMLXModelGuardOverride,
	prevOwner, nextOwner string,
	healthTimeout, healthPollInterval, rollbackTimeout time.Duration,
) (OMLXTuningApplyResult, error) {
	useManagedProbe := opts.HealthFn == nil
	pollHealth := useManagedProbe || opts.HealthTimeout > 0
	if useManagedProbe && b.telemetry == nil {
		pollHealth = false
	}

	postPrimaryStopGen, primaryStopErr, _ := b.runTuningStopBounded(ctx, preStopGen, entryExternalStopGen, opts.StopFn)
	if b.isBackendShutdown() || errors.Is(primaryStopErr, errOMLXBackendClosed) {
		return OMLXTuningApplyResult{}, errOMLXBackendClosed
	}
	if b.isExternalStopActive(entryExternalStopGen) || errors.Is(primaryStopErr, errOMLXDeliberateStop) {
		return OMLXTuningApplyResult{}, errOMLXDeliberateStop
	}
	if primaryStopErr != nil {
		return OMLXTuningApplyResult{}, fmt.Errorf("stop omlx before restart tuning: %w", primaryStopErr)
	}

	primarySpawn, primaryStartErr := b.spawnTuningProcess(
		ctx, baseEnv, nextOwned, postPrimaryStopGen, entryExternalStopGen, opts, rollbackTimeout,
	)
	var primaryHealthErr error
	if primaryStartErr == nil {
		primaryHealthErr = b.waitForRestartHealth(
			ctx, opts.HealthFn, useManagedProbe, pollHealth, healthTimeout, healthPollInterval, primarySpawn, entryExternalStopGen,
		)
	}

	if primaryStartErr == nil && primaryHealthErr == nil {
		b.mu.Lock()
		switch {
		case b.backendClosedLocked():
			b.mu.Unlock()
			primaryHealthErr = errOMLXBackendClosed
		case b.hasExternalStopSinceLocked(entryExternalStopGen):
			b.mu.Unlock()
			primaryHealthErr = errOMLXDeliberateStop
		case b.processGeneration != primarySpawn.gen || isClosedChan(primarySpawn.genChangedCh):
			b.mu.Unlock()
			primaryHealthErr = errOMLXGenerationChanged
		case primarySpawn.managed && (!b.running || isClosedChan(primarySpawn.exitedCh)):
			b.mu.Unlock()
			primaryHealthErr = fmt.Errorf("process exited during startup: %w", errOMLXProcessExited)
		case ctx.Err() != nil:
			b.mu.Unlock()
			primaryHealthErr = ctx.Err()
		default:
			applyRestartOwnedConfig(&b.cfg, nextOwned)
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
	}

	startErr := primaryStartErr
	if startErr == nil {
		switch {
		case errors.Is(primaryHealthErr, errOMLXBackendClosed),
			errors.Is(primaryHealthErr, errOMLXDeliberateStop),
			errors.Is(primaryHealthErr, errOMLXGenerationChanged):
			startErr = primaryHealthErr
		case ctx.Err() != nil && (errors.Is(primaryHealthErr, context.Canceled) || errors.Is(primaryHealthErr, context.DeadlineExceeded)):
			startErr = fmt.Errorf("omlx restart tuning interrupted before healthy: %w", primaryHealthErr)
		default:
			startErr = fmt.Errorf("omlx failed health check after restart tuning: %w", primaryHealthErr)
		}
	}

	if b.isBackendShutdown() || errors.Is(startErr, errOMLXBackendClosed) {
		if primaryStartErr == nil {
			b.cleanupTuningSpawn(ctx, primarySpawn, entryExternalStopGen, opts.StopFn, rollbackTimeout)
		}
		return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning aborted due to backend shutdown: %w", errOMLXBackendClosed)
	}
	if b.isExternalStopActive(entryExternalStopGen) || errors.Is(startErr, errOMLXDeliberateStop) {
		return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning aborted due to deliberate stop: %w", errOMLXDeliberateStop)
	}
	if errors.Is(startErr, errOMLXGenerationChanged) {
		return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning superseded before ready: %w", startErr)
	}

	rbCtx, rbCancel := context.WithTimeout(context.WithoutCancel(ctx), rollbackTimeout)
	defer rbCancel()

	expectRbGen := postPrimaryStopGen
	if primaryStartErr == nil {
		expectRbGen = primarySpawn.gen
	}
	postRbStopGen, rbStopErr, rbStopTimedOut := b.runTuningStopBounded(rbCtx, expectRbGen, entryExternalStopGen, opts.StopFn)
	if b.isBackendShutdown() || errors.Is(rbStopErr, errOMLXBackendClosed) {
		return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning aborted due to backend shutdown: %w", errOMLXBackendClosed)
	}
	if b.isExternalStopActive(entryExternalStopGen) || errors.Is(rbStopErr, errOMLXDeliberateStop) {
		return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning aborted due to deliberate stop: %w", errOMLXDeliberateStop)
	}
	if errors.Is(rbStopErr, errOMLXGenerationChanged) {
		return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning superseded before rollback: %w", rbStopErr)
	}

	unconfirmedStop := rbStopTimedOut ||
		errors.Is(rbStopErr, context.DeadlineExceeded) ||
		errors.Is(rbStopErr, context.Canceled) ||
		(opts.StartFn == nil && (rbStopErr != nil || b.Running()))

	var (
		rbSpawn     omlxRestartSpawn
		rbStartErr  error
		rbHealthErr error
	)
	if !unconfirmedStop {
		rbSpawn, rbStartErr = b.spawnTuningProcess(
			rbCtx, baseEnv, prevOwned, postRbStopGen, entryExternalStopGen, opts, rollbackTimeout,
		)
		if b.isBackendShutdown() || errors.Is(rbStartErr, errOMLXBackendClosed) {
			if rbStartErr == nil {
				b.cleanupTuningSpawn(rbCtx, rbSpawn, entryExternalStopGen, opts.StopFn, rollbackTimeout)
			}
			return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning aborted due to backend shutdown: %w", errOMLXBackendClosed)
		}
		if b.isExternalStopActive(entryExternalStopGen) || errors.Is(rbStartErr, errOMLXDeliberateStop) {
			return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning aborted due to deliberate stop: %w", errOMLXDeliberateStop)
		}
		if rbStartErr == nil {
			rbHealthErr = b.waitForRestartHealth(
				rbCtx, opts.HealthFn, useManagedProbe, pollHealth, healthTimeout, healthPollInterval, rbSpawn, entryExternalStopGen,
			)
			if b.isBackendShutdown() || errors.Is(rbHealthErr, errOMLXBackendClosed) {
				b.cleanupTuningSpawn(rbCtx, rbSpawn, entryExternalStopGen, opts.StopFn, rollbackTimeout)
				return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning aborted due to backend shutdown: %w", errOMLXBackendClosed)
			}
			if b.isExternalStopActive(entryExternalStopGen) || errors.Is(rbHealthErr, errOMLXDeliberateStop) {
				return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning aborted due to deliberate stop: %w", errOMLXDeliberateStop)
			}
			if rbHealthErr == nil && rbSpawn.managed {
				b.mu.Lock()
				closedNow := b.backendClosedLocked()
				extStopped := b.hasExternalStopSinceLocked(entryExternalStopGen)
				gen := b.processGeneration
				running := b.running
				b.mu.Unlock()
				switch {
				case closedNow:
					b.cleanupTuningSpawn(rbCtx, rbSpawn, entryExternalStopGen, opts.StopFn, rollbackTimeout)
					return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning aborted due to backend shutdown: %w", errOMLXBackendClosed)
				case extStopped:
					return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning aborted due to deliberate stop: %w", errOMLXDeliberateStop)
				case gen != rbSpawn.gen || isClosedChan(rbSpawn.genChangedCh):
					rbHealthErr = errOMLXGenerationChanged
				case !running || isClosedChan(rbSpawn.exitedCh):
					rbHealthErr = fmt.Errorf("process exited during startup: %w", errOMLXProcessExited)
				}
			}
		}
	}

	var rbErrs []error
	if rbStopErr != nil {
		rbErrs = append(rbErrs, fmt.Errorf("rollback stop omlx: %w", rbStopErr))
	}
	if !unconfirmedStop {
		if rbStartErr != nil {
			rbErrs = append(rbErrs, fmt.Errorf("rollback start omlx: %w", rbStartErr))
		} else if rbHealthErr != nil {
			rbErrs = append(rbErrs, fmt.Errorf("rollback health check failed: %w", rbHealthErr))
		}
	}
	if len(rbErrs) > 0 {
		return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning failed (%w) and rollback to previous config also failed: %w", startErr, errors.Join(rbErrs...))
	}
	return OMLXTuningApplyResult{}, fmt.Errorf("omlx restart tuning failed (restored previous config): %w", startErr)
}
