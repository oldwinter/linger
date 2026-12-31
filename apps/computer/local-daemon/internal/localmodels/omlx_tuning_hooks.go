package localmodels

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	errOMLXIncoherentManagedEndpoint = errors.New("managed oMLX base_url does not match configured bind host/port")
	errOMLXHookBusy                  = errors.New("previous oMLX tuning hook callback is still running")
)

type omlxTxRollbackCtxKey struct{}

func withOMLXTxRollbackContext(ctx context.Context) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, omlxTxRollbackCtxKey{}, true)
}

func isOMLXTxRollbackContext(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	v, ok := ctx.Value(omlxTxRollbackCtxKey{}).(bool)
	return ok && v
}

type omlxTuningHookSlots struct {
	startSlot  refreshMutex
	healthSlot refreshMutex
	stopSlot   refreshMutex
	activeSlot refreshMutex
}

func acquireHookSlot(ctx context.Context, slot *refreshMutex, shutdownCh <-chan struct{}) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if isClosedChan(shutdownCh) {
		return errOMLXBackendClosed
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if slot == nil {
		return nil
	}
	if slot.TryLock() {
		return nil
	}
	ch := slot.tokenCh()
	select {
	case ch <- struct{}{}:
		return nil
	case <-shutdownCh:
		return errOMLXBackendClosed
	case <-ctx.Done():
		return fmt.Errorf("%w: %w", errOMLXHookBusy, ctx.Err())
	}
}

func canonicalLoopbackHost(host string) string {
	trimmed := strings.ToLower(strings.Trim(strings.TrimSpace(host), "[]"))
	if trimmed == "" {
		return ""
	}
	if ip := net.ParseIP(trimmed); ip != nil {
		if ip4 := ip.To4(); ip4 != nil {
			return ip4.String()
		}
		return ip.String()
	}
	return trimmed
}

func managedBindAddress(cfg OMLXConfig) string {
	bindHost := strings.Trim(cfg.EffectiveHost(), "[]")
	bindPort := strconv.Itoa(cfg.EffectivePort())
	return net.JoinHostPort(bindHost, bindPort)
}

func validateManagedEndpointCoherence(cfg OMLXConfig) error {
	return validateManagedEndpointCoherenceMode(cfg, false)
}

func validateManagedSpawnEndpointCoherence(cfg OMLXConfig) error {
	return validateManagedEndpointCoherenceMode(cfg, true)
}

func validateManagedEndpointCoherenceMode(cfg OMLXConfig, requireDefaultPortMatch bool) error {
	if strings.TrimSpace(cfg.BinaryPath) == "" {
		return nil
	}
	rawURL := strings.TrimSpace(cfg.BaseURL)
	if rawURL == "" {
		return nil
	}
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" {
		return errOMLXIncoherentManagedEndpoint
	}
	urlHost := canonicalLoopbackHost(u.Hostname())
	urlPort := u.Port()
	if urlPort == "" {
		if strings.EqualFold(u.Scheme, "https") {
			urlPort = "443"
		} else {
			urlPort = "80"
		}
	}
	bindHost := canonicalLoopbackHost(cfg.EffectiveHost())
	bindPort := strconv.Itoa(cfg.EffectivePort())
	if urlHost == "" || urlHost != bindHost {
		return fmt.Errorf("%w: bind %s:%s vs base_url %s", errOMLXIncoherentManagedEndpoint, bindHost, bindPort, rawURL)
	}
	if (requireDefaultPortMatch || strings.TrimSpace(cfg.Host) != "" || cfg.Port > 0) && urlPort != bindPort {
		return fmt.Errorf("%w: bind %s:%s vs base_url %s", errOMLXIncoherentManagedEndpoint, bindHost, bindPort, rawURL)
	}
	return nil
}

func checkLoopbackAddrFree(ctx context.Context, addr string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	dialTargets := []string{addr}
	listenAddr := addr
	if strings.EqualFold(host, "localhost") {
		dialTargets = []string{
			net.JoinHostPort("127.0.0.1", port),
			net.JoinHostPort("::1", port),
		}
		listenAddr = net.JoinHostPort("127.0.0.1", port)
	}
	var lastListenErr error
	for attempt := 0; attempt < managedPortProbeMaxAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		for _, target := range dialTargets {
			dialCtx, dialCancel := context.WithTimeout(ctx, managedPortProbeDialTimeout)
			conn, dialErr := (&net.Dialer{}).DialContext(dialCtx, "tcp", target)
			dialCancel()
			if dialErr == nil {
				_ = conn.Close()
				return fmt.Errorf("%w: %s", errOMLXPortOccupied, target)
			}
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		ln, listenErr := (&net.ListenConfig{}).Listen(ctx, "tcp", listenAddr)
		if listenErr == nil {
			_ = ln.Close()
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		lastListenErr = listenErr
		if attempt+1 < managedPortProbeMaxAttempts {
			timer := time.NewTimer(managedPortProbeRetryDelay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
			}
		}
	}
	return fmt.Errorf("%w: %s (%w)", errOMLXPortOccupied, listenAddr, lastListenErr)
}

func checkManagedAddressAvailable(ctx context.Context, cfg OMLXConfig) error {
	if err := checkLoopbackAddrFree(ctx, managedBindAddress(cfg)); err != nil {
		return err
	}
	return validateManagedSpawnEndpointCoherence(cfg)
}

func boundedRollbackTxContext(ctx context.Context, configuredTimeout time.Duration) (context.Context, context.CancelFunc) {
	timeout := configuredTimeout
	if timeout <= 0 {
		timeout = defaultOMLXRestartRollbackTimeout
	}
	if ctx == nil {
		return context.WithTimeout(context.Background(), timeout)
	}
	if ctx.Err() != nil {
		return context.WithTimeout(context.WithoutCancel(ctx), timeout)
	}
	if configuredTimeout > 0 {
		return context.WithTimeout(ctx, timeout)
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		return context.WithTimeout(ctx, timeout)
	}
	return context.WithCancel(ctx)
}

type omlxStartHookHandle struct {
	mu       sync.Mutex
	finished bool
	onFinish func()
}

func (h *omlxStartHookHandle) setOnAbandonedFinish(slot *refreshMutex, cb func()) {
	if h == nil || cb == nil {
		return
	}
	h.mu.Lock()
	if !h.finished {
		h.onFinish = cb
		h.mu.Unlock()
		return
	}
	h.mu.Unlock()
	if slot == nil || slot.TryLock() {
		if slot != nil {
			defer slot.Unlock()
		}
		cb()
	}
}

func runStartFnBounded(
	ctx context.Context,
	slot *refreshMutex,
	startFn func(context.Context, OMLXConfig, map[string]string) error,
	cfg OMLXConfig,
	baseEnv map[string]string,
	shutdownCh <-chan struct{},
) (*omlxStartHookHandle, bool, error) {
	if startFn == nil {
		return nil, false, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := acquireHookSlot(ctx, slot, shutdownCh); err != nil {
		return nil, true, err
	}
	callCtx, callCancel := context.WithCancel(ctx)
	defer callCancel()

	handle := &omlxStartHookHandle{}
	done := make(chan error, 1)
	go func() {
		err := startFn(callCtx, cfg, baseEnv)
		handle.mu.Lock()
		handle.finished = true
		cb := handle.onFinish
		handle.onFinish = nil
		handle.mu.Unlock()
		if cb != nil {
			cb()
		}
		if slot != nil {
			slot.Unlock()
		}
		done <- err
	}()
	select {
	case err := <-done:
		return handle, false, err
	case <-shutdownCh:
		select {
		case err := <-done:
			return handle, false, err
		default:
			return handle, true, errOMLXBackendClosed
		}
	case <-ctx.Done():
		select {
		case err := <-done:
			return handle, false, err
		default:
			return handle, true, ctx.Err()
		}
	}
}

func (b *OMLXBackend) compensateAbandonedStartFn(
	opts OMLXRestartTuningOptions,
	baseEnv map[string]string,
	expectGen, entryExternalStopGen, expectEpoch uint64,
	rollbackTimeout time.Duration,
) {
	if b == nil || opts.StartFn == nil {
		return
	}
	if rollbackTimeout <= 0 {
		rollbackTimeout = defaultOMLXRestartRollbackTimeout
	}
	b.mu.Lock()
	valid := !b.backendClosedLocked() &&
		!b.hasExternalStopSinceLocked(entryExternalStopGen) &&
		b.processGeneration == expectGen &&
		b.tuningEpoch == expectEpoch
	b.mu.Unlock()
	if !valid {
		return
	}
	reconcileCtx, cancel := context.WithTimeout(context.Background(), rollbackTimeout)
	defer cancel()
	stopBridge := make(chan struct{})
	defer close(stopBridge)
	go func() {
		select {
		case <-b.backendShutdownCh():
			cancel()
		case <-stopBridge:
		}
	}()
	if opts.StopFn != nil {
		stopErr, stopTimedOut := runStopBounded(reconcileCtx, &b.tuningHooks.stopSlot, opts.StopFn)
		if stopErr != nil || stopTimedOut {
			return
		}
	}
	b.mu.Lock()
	valid = !b.backendClosedLocked() &&
		!b.hasExternalStopSinceLocked(entryExternalStopGen) &&
		b.processGeneration == expectGen &&
		b.tuningEpoch == expectEpoch
	restoreCfg := b.cfg
	b.mu.Unlock()
	if !valid {
		return
	}
	_ = opts.StartFn(reconcileCtx, restoreCfg, baseEnv)
}

func runStopBounded(
	ctx context.Context,
	slot *refreshMutex,
	stopFn func(context.Context) error,
) (error, bool) {
	if stopFn == nil {
		return nil, false
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := acquireHookSlot(ctx, slot, nil); err != nil {
		return err, true
	}
	callCtx, callCancel := context.WithCancel(ctx)
	defer callCancel()

	done := make(chan error, 1)
	go func() {
		err := stopFn(callCtx)
		if slot != nil {
			slot.Unlock()
		}
		done <- err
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

func runHealthFnBounded(
	ctx context.Context,
	slot *refreshMutex,
	healthFn func(context.Context) bool,
	shutdownCh <-chan struct{},
) (bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := acquireHookSlot(ctx, slot, shutdownCh); err != nil {
		return false, err
	}
	callCtx, callCancel := context.WithCancel(ctx)
	defer callCancel()

	done := make(chan bool, 1)
	go func() {
		ok := healthFn(callCtx)
		if slot != nil {
			slot.Unlock()
		}
		done <- ok
	}()
	select {
	case ok := <-done:
		return ok, nil
	case <-shutdownCh:
		select {
		case ok := <-done:
			return ok, nil
		default:
			return false, errOMLXBackendClosed
		}
	case <-ctx.Done():
		select {
		case ok := <-done:
			return ok, nil
		default:
			return false, ctx.Err()
		}
	}
}

func runActiveFnBounded(
	ctx context.Context,
	slot *refreshMutex,
	activeFn func(context.Context) (int, error),
	shutdownCh <-chan struct{},
	genChangedCh <-chan struct{},
) (int, error, bool) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := acquireHookSlot(ctx, slot, shutdownCh); err != nil {
		return 0, err, true
	}
	callCtx, callCancel := context.WithCancel(ctx)
	defer callCancel()

	done := make(chan drainActiveResult, 1)
	go func() {
		active, err := activeFn(callCtx)
		if slot != nil {
			slot.Unlock()
		}
		done <- drainActiveResult{active: active, err: err}
	}()
	select {
	case res := <-done:
		return res.active, res.err, false
	case <-shutdownCh:
		return 0, errOMLXBackendClosed, true
	case <-genChangedCh:
		return 0, errOMLXGenerationChanged, true
	case <-ctx.Done():
		select {
		case res := <-done:
			return res.active, res.err, false
		default:
			return 0, ctx.Err(), true
		}
	}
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

// probeHealthyBounded runs a single health check via the generation's
// single-flight probe slot so callers return promptly at deadline, ctx cancel,
// child exit, or generation change without accumulating blocked goroutines
// when a custom RoundTripper ignores req.Context() cancellation. It returns
// whether the probe was healthy, the executed probe sequence, and whether
// local capacity saturation (including a cancelled slot) prevented probing gen.
func (b *OMLXBackend) probeHealthyBounded(
	ctx context.Context,
	gen uint64,
	deadline time.Time,
	exitedCh, genChangedCh chan struct{},
) (healthy bool, probeSeq uint64, saturated bool) {
	if ctx.Err() != nil || !time.Now().Before(deadline) {
		return false, 0, false
	}
	remaining := time.Until(deadline)
	if remaining <= 0 {
		return false, 0, false
	}
	timer := time.NewTimer(remaining)
	defer timer.Stop()
	probedGen := false
	sawSaturation := false
	for {
		if ctx.Err() != nil || !time.Now().Before(deadline) {
			return false, 0, !probedGen && sawSaturation && ctx.Err() == nil
		}
		probe, kind, slotWaitCh, release := b.acquireHealthProbe(ctx, gen, deadline)
		if kind == omlxHealthProbeSaturated {
			sawSaturation = true
			select {
			case <-slotWaitCh:
				continue
			case <-exitedCh:
				return false, 0, false
			case <-genChangedCh:
				return false, 0, false
			case <-b.backendShutdownCh():
				return false, 0, false
			case <-ctx.Done():
				return false, 0, false
			case <-timer.C:
				return false, 0, !probedGen
			}
		}
		if kind == omlxHealthProbeCancelled {
			sawSaturation = true
		}
		if kind == omlxHealthProbeReady {
			probedGen = true
		}
		select {
		case <-probe.done:
			seq := probe.seq
			ok := probe.healthy
			release(true)
			if kind == omlxHealthProbeCancelled {
				continue
			}
			return ok && ctx.Err() == nil && !time.Now().After(deadline), seq, false
		case <-exitedCh:
			release(false)
			return false, 0, false
		case <-genChangedCh:
			release(false)
			return false, 0, false
		case <-b.backendShutdownCh():
			release(false)
			return false, 0, false
		case <-ctx.Done():
			release(false)
			return false, 0, false
		case <-timer.C:
			release(false)
			return false, 0, !probedGen && sawSaturation && ctx.Err() == nil
		}
	}
}

func unreachableHealthAssessment() OMLXHealthAssessment {
	return OMLXHealthAssessment{Healthy: false, Reason: OMLXHealthReasonUnreachable, ObservedAt: time.Now().UTC()}
}

// assessHealthForSnapshot runs a bounded health assessment for Snapshot using
// the generation's single-flight health probe slot so background reconciliation
// or repeated refreshes never open duplicate blocked transport calls while a
// probe for snapGen is already in flight.
func (b *OMLXBackend) assessHealthForSnapshot(ctx context.Context, snapGen uint64) (OMLXHealthAssessment, uint64, bool) {
	if b == nil || b.telemetry == nil {
		return OMLXHealthAssessment{Healthy: false, Reason: OMLXHealthReasonInvalidEndpoint, ObservedAt: time.Now().UTC()}, 0, false
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return unreachableHealthAssessment(), 0, false
	}
	timeout := b.telemetry.timeout
	if timeout <= 0 {
		timeout = defaultOMLXTelemetryTimeout
	}
	internalDeadline := time.Now().Add(2 * timeout)
	probeDeadline := internalDeadline
	callerBounded := false
	var ctxDeadline time.Time
	if cd, ok := ctx.Deadline(); ok && !cd.After(internalDeadline) {
		ctxDeadline = cd
		probeDeadline = cd
		callerBounded = true
	}
	var timerCh <-chan time.Time
	if !callerBounded {
		remaining := time.Until(internalDeadline)
		if remaining <= 0 {
			return unreachableHealthAssessment(), 0, false
		}
		timer := time.NewTimer(remaining)
		defer timer.Stop()
		timerCh = timer.C
	}

	probedGen := false
	sawSaturation := false
	for {
		if ctx.Err() != nil {
			return unreachableHealthAssessment(), 0, false
		}
		probe, kind, slotWaitCh, release := b.acquireHealthProbe(ctx, snapGen, probeDeadline)
		if kind == omlxHealthProbeSaturated {
			sawSaturation = true
			select {
			case <-slotWaitCh:
				continue
			case <-b.backendShutdownCh():
				return unreachableHealthAssessment(), 0, true
			case <-ctx.Done():
				return unreachableHealthAssessment(), 0, false
			case <-timerCh:
				return unreachableHealthAssessment(), 0, !probedGen && sawSaturation
			}
		}
		if kind == omlxHealthProbeCancelled {
			cancelGrace := time.NewTimer(10 * time.Millisecond)
			select {
			case <-probe.done:
				stopAndDrainTimer(cancelGrace)
				release(true)
				continue
			case <-b.backendShutdownCh():
				stopAndDrainTimer(cancelGrace)
				return unreachableHealthAssessment(), 0, true
			case <-ctx.Done():
				stopAndDrainTimer(cancelGrace)
				return unreachableHealthAssessment(), 0, false
			case <-timerCh:
				stopAndDrainTimer(cancelGrace)
				return unreachableHealthAssessment(), 0, !probedGen
			case <-cancelGrace.C:
				return unreachableHealthAssessment(), 0, !probedGen
			}
		}
		if kind == omlxHealthProbeReady {
			probedGen = true
		}
		select {
		case <-probe.done:
			assessment := probe.assessment
			seq := probe.seq
			release(true)
			if callerBounded && !assessment.Healthy && !time.Now().Before(ctxDeadline) {
				return unreachableHealthAssessment(), 0, false
			}
			return assessment, seq, false
		case <-b.backendShutdownCh():
			release(false)
			return unreachableHealthAssessment(), 0, true
		case <-ctx.Done():
			release(false)
			return unreachableHealthAssessment(), 0, false
		case <-timerCh:
			seq := probe.seq
			release(false)
			if !probedGen && sawSaturation {
				return unreachableHealthAssessment(), 0, true
			}
			if !probedGen {
				return unreachableHealthAssessment(), 0, false
			}
			return unreachableHealthAssessment(), seq, false
		}
	}
}

const fenceReleaseInlineSettleBudget = 250 * time.Millisecond

func (l *Library) releaseTuningFence(ctx context.Context) {
	var (
		doneCh         chan struct{}
		startReconcile bool
	)
	waitInline := ctx == nil || ctx.Err() == nil
	l.mu.Lock()
	if l.crashRestart != nil && l.crashRestart.fenceCount > 0 {
		l.crashRestart.fenceCount--
		if l.crashRestart.fenceCount == 0 {
			l.crashRestart.generation++
			l.crashRestart.fenceDrainChans = nil
			if l.ctx != nil && l.ctx.Err() == nil && !l.closed && !l.closing.Load() && l.stoppingCount == 0 {
				if l.crashRestart.fenceReconcileDone == nil {
					l.crashRestart.fenceReconcileDone = make(chan struct{})
				}
				if waitInline {
					doneCh = l.crashRestart.fenceReconcileDone
				}
				l.crashRestart.fenceReconcilePending = true
				if !l.crashRestart.fenceReconcileRunning {
					l.crashRestart.fenceReconcileRunning = true
					l.wg.Add(1)
					startReconcile = true
				}
			}
		}
	}
	l.mu.Unlock()
	if startReconcile {
		go l.runFenceReleaseReconcile()
	}
	if doneCh == nil || (ctx != nil && ctx.Err() != nil) {
		return
	}
	budget := fenceReleaseInlineSettleBudget
	var ctxDone <-chan struct{}
	if ctx != nil {
		ctxDone = ctx.Done()
		if deadline, hasDeadline := ctx.Deadline(); hasDeadline {
			rem := time.Until(deadline)
			if rem <= 0 {
				return
			}
			if rem < budget {
				budget = rem
			}
		}
	}
	timer := time.NewTimer(budget)
	defer stopAndDrainTimer(timer)
	select {
	case <-doneCh:
	case <-ctxDone:
	case <-timer.C:
	}
}

func (l *Library) runFenceReleaseReconcile() {
	defer l.wg.Done()
	for {
		l.mu.Lock()
		if l.crashRestart == nil || !l.crashRestart.fenceReconcilePending ||
			l.ctx == nil || l.ctx.Err() != nil || l.closed || l.closing.Load() || l.stoppingCount > 0 {
			if l.crashRestart != nil {
				l.crashRestart.fenceReconcilePending = false
				l.crashRestart.fenceReconcileRunning = false
				if l.crashRestart.fenceReconcileDone != nil {
					close(l.crashRestart.fenceReconcileDone)
					l.crashRestart.fenceReconcileDone = nil
				}
			}
			l.mu.Unlock()
			return
		}
		l.crashRestart.fenceReconcilePending = false
		batchDone := l.crashRestart.fenceReconcileDone
		l.crashRestart.fenceReconcileDone = nil
		baseCtx := l.ctx
		timeout := l.statusTimeout
		l.mu.Unlock()
		if timeout <= 0 {
			timeout = defaultStatusTimeout
		}
		reconcileCtx, cancel := context.WithTimeout(baseCtx, timeout)
		l.Refresh(reconcileCtx)
		cancel()
		if batchDone != nil {
			close(batchDone)
		}
	}
}
