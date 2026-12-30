package localmodels

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http/httptrace"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const maxInflightHealthProbesPerBackend = 2

var errOMLXIncoherentManagedEndpoint = errors.New("managed oMLX base_url does not match configured bind host/port")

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
	if (strings.TrimSpace(cfg.Host) != "" || cfg.Port > 0) && urlPort != bindPort {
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
	return validateManagedEndpointCoherence(cfg)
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

func stopAndDrainTimer(t *time.Timer) {
	if !t.Stop() {
		select {
		case <-t.C:
		default:
		}
	}
}

type omlxActiveProbeSlot struct {
	probe   *omlxInflightHealthProbe
	usable  bool
	release func(completed bool)
}

func (s *omlxActiveProbeSlot) acquire(ctx context.Context, b *OMLXBackend, gen uint64, deadline time.Time) *omlxInflightHealthProbe {
	if s.probe == nil {
		s.probe, s.usable, s.release = b.acquireHealthProbe(ctx, gen, deadline)
	}
	return s.probe
}

func (s *omlxActiveProbeSlot) clear(completed bool) {
	if s.release != nil {
		s.release(completed)
		s.release = nil
	}
	s.probe = nil
	s.usable = false
}

func (b *OMLXBackend) newProbeReleaseFunc(gen uint64, p *omlxInflightHealthProbe) func(completed bool) {
	var once sync.Once
	return func(completed bool) {
		once.Do(func() {
			var cancelFn context.CancelFunc
			b.mu.Lock()
			p.waiters--
			if p.waiters == 0 && !completed && b.inflightHealthProbes[gen] == p {
				p.cancelled = true
				cancelFn = p.cancel
			}
			b.mu.Unlock()
			if cancelFn != nil {
				cancelFn()
			}
		})
	}
}

// acquireHealthProbe returns the single in-flight health/activity probe for
// gen or launches one if none is currently running for gen and the backend-wide
// cap (maxInflightHealthProbesPerBackend) has capacity. This prevents blocked
// probes from accumulating across generations when a custom RoundTripper
// ignores req.Context() cancellation, while still allowing a newly spawned
// generation to probe without deadlocking behind one dead generation's probe.
func (b *OMLXBackend) acquireHealthProbe(ctx context.Context, gen uint64, deadline time.Time) (*omlxInflightHealthProbe, bool, func(completed bool)) {
	b.mu.Lock()
	if existing := b.inflightHealthProbes[gen]; existing != nil {
		usable := !existing.cancelled
		if usable {
			existing.waiters++
		}
		b.mu.Unlock()
		if !usable {
			return existing, false, func(bool) {}
		}
		return existing, true, b.newProbeReleaseFunc(gen, existing)
	}
	if len(b.inflightHealthProbes) >= maxInflightHealthProbesPerBackend {
		b.mu.Unlock()
		closedCh := make(chan struct{})
		close(closedCh)
		return &omlxInflightHealthProbe{
			gen:  gen,
			done: closedCh,
		}, true, func(bool) {}
	}
	parentCtx := b.ensureGenCtxLocked()
	if trace := httptrace.ContextClientTrace(ctx); trace != nil {
		parentCtx = httptrace.WithClientTrace(parentCtx, trace)
	}
	pCtx, pCancel := context.WithDeadline(parentCtx, deadline)
	p := &omlxInflightHealthProbe{
		gen:     gen,
		done:    make(chan struct{}),
		cancel:  pCancel,
		waiters: 1,
	}
	if b.inflightHealthProbes == nil {
		b.inflightHealthProbes = make(map[uint64]*omlxInflightHealthProbe)
	}
	b.inflightHealthProbes[gen] = p
	b.mu.Unlock()

	go func() {
		var assessment OMLXHealthAssessment
		var healthy bool
		if b != nil && b.telemetry != nil && pCtx.Err() == nil {
			assessment = b.telemetry.AssessHealth(pCtx)
			healthy = assessment.Healthy && pCtx.Err() == nil
		}
		pCancel()
		b.mu.Lock()
		p.assessment = assessment
		p.healthy = healthy
		if b.inflightHealthProbes[gen] == p {
			delete(b.inflightHealthProbes, gen)
		}
		close(p.done)
		b.mu.Unlock()
	}()

	return p, true, b.newProbeReleaseFunc(gen, p)
}

func runHealthFnBounded(
	ctx context.Context,
	healthFn func(context.Context) bool,
	shutdownCh <-chan struct{},
) (bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if ctx.Done() == nil && shutdownCh == nil {
		return healthFn(ctx), nil
	}
	done := make(chan bool, 1)
	go func() {
		done <- healthFn(ctx)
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

func (b *OMLXBackend) waitForRestartHealth(
	ctx context.Context,
	healthFn func(context.Context) bool,
	useManagedProbe bool,
	pollEnabled bool,
	timeout time.Duration,
	pollInterval time.Duration,
	spawn omlxRestartSpawn,
	entryExternalStopGen uint64,
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	shutdownCh := b.backendShutdownCh()
	checkState := func() error {
		b.mu.Lock()
		closed := b.backendClosedLocked()
		extStopped := b.hasExternalStopSinceLocked(entryExternalStopGen)
		gen := b.processGeneration
		running := b.running
		b.mu.Unlock()
		switch {
		case closed:
			return errOMLXBackendClosed
		case extStopped:
			return errOMLXDeliberateStop
		case gen != spawn.gen || isClosedChan(spawn.genChangedCh):
			return errOMLXGenerationChanged
		case (spawn.managed && (!running || isClosedChan(spawn.exitedCh))) || (!spawn.managed && isClosedChan(spawn.exitedCh)):
			return fmt.Errorf("process exited during startup: %w", errOMLXProcessExited)
		default:
			return nil
		}
	}

	if err := checkState(); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if useManagedProbe {
		if b == nil || b.telemetry == nil {
			return errOMLXRestartHealthCheckFailed
		}
	} else if healthFn == nil {
		return errOMLXRestartHealthCheckFailed
	}

	if !pollEnabled {
		ok, boundErr := runHealthFnBounded(ctx, healthFn, shutdownCh)
		if err := checkState(); err != nil {
			return err
		}
		if boundErr != nil {
			return boundErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if !ok {
			return errOMLXRestartHealthCheckFailed
		}
		return nil
	}

	if timeout <= 0 {
		timeout = defaultOMLXRestartHealthTimeout
	}
	if pollInterval <= 0 {
		pollInterval = defaultOMLXRestartHealthPollInterval
	}
	waitCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	deadline, hasDeadline := waitCtx.Deadline()
	if !hasDeadline {
		deadline = time.Now().Add(timeout)
	}

	timer := time.NewTimer(pollInterval)
	stopAndDrainTimer(timer)
	defer stopAndDrainTimer(timer)

	waitNextPoll := func() error {
		timer.Reset(pollInterval)
		select {
		case <-shutdownCh:
			stopAndDrainTimer(timer)
			return errOMLXBackendClosed
		case <-spawn.genChangedCh:
			stopAndDrainTimer(timer)
			if err := checkState(); err != nil {
				return err
			}
			return errOMLXGenerationChanged
		case <-spawn.exitedCh:
			stopAndDrainTimer(timer)
			if err := checkState(); err != nil {
				return err
			}
			return fmt.Errorf("process exited during startup: %w", errOMLXProcessExited)
		case <-waitCtx.Done():
			stopAndDrainTimer(timer)
			if err := checkState(); err != nil {
				return err
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			return waitCtx.Err()
		case <-timer.C:
			return nil
		}
	}

	if useManagedProbe {
		var slot omlxActiveProbeSlot
		defer slot.clear(false)

		for {
			if err := checkState(); err != nil {
				return err
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := waitCtx.Err(); err != nil {
				return err
			}
			probe := slot.acquire(waitCtx, b, spawn.gen, deadline)
			select {
			case <-probe.done:
				healthy := probe.healthy
				usable := slot.usable
				slot.clear(true)
				if !usable {
					continue
				}
				if err := checkState(); err != nil {
					return err
				}
				if err := ctx.Err(); err != nil {
					return err
				}
				if err := waitCtx.Err(); err != nil {
					return err
				}
				if healthy {
					return nil
				}
			case <-shutdownCh:
				slot.clear(false)
				return errOMLXBackendClosed
			case <-spawn.genChangedCh:
				slot.clear(false)
				if err := checkState(); err != nil {
					return err
				}
				return errOMLXGenerationChanged
			case <-spawn.exitedCh:
				slot.clear(false)
				if err := checkState(); err != nil {
					return err
				}
				return fmt.Errorf("process exited during startup: %w", errOMLXProcessExited)
			case <-waitCtx.Done():
				slot.clear(false)
				if err := checkState(); err != nil {
					return err
				}
				if err := ctx.Err(); err != nil {
					return err
				}
				return waitCtx.Err()
			}
			if err := waitNextPoll(); err != nil {
				return err
			}
		}
	}

	for {
		if err := checkState(); err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := waitCtx.Err(); err != nil {
			return err
		}
		ok, boundErr := runHealthFnBounded(waitCtx, healthFn, shutdownCh)
		if err := checkState(); err != nil {
			return err
		}
		if boundErr != nil {
			if err := ctx.Err(); err != nil {
				return err
			}
			return boundErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := waitCtx.Err(); err != nil {
			return err
		}
		if ok {
			return nil
		}
		if err := waitNextPoll(); err != nil {
			return err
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

type drainActiveResult struct {
	active int
	err    error
}

func (b *OMLXBackend) waitForActiveRequestsDrain(
	ctx context.Context,
	timeout, poll time.Duration,
	activeFn func(context.Context) (int, error),
	entryGen uint64,
	entryGenChangedCh <-chan struct{},
	entryExternalStopGen uint64,
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	shutdownCh := b.backendShutdownCh()
	checkDrainState := func() (running bool, exitedCh <-chan struct{}, err error) {
		if b == nil {
			return false, nil, errors.New("omlx backend is nil")
		}
		b.mu.Lock()
		closed := b.backendClosedLocked()
		extStopped := b.hasExternalStopSinceLocked(entryExternalStopGen)
		gen := b.processGeneration
		running = b.running
		exitedCh = b.exited
		b.mu.Unlock()
		switch {
		case closed:
			return false, nil, errOMLXBackendClosed
		case extStopped:
			return false, nil, errOMLXDeliberateStop
		case gen != entryGen || isClosedChan(entryGenChangedCh):
			return false, nil, errOMLXGenerationChanged
		default:
			return running, exitedCh, nil
		}
	}

	running, exitedCh, stateErr := checkDrainState()
	if stateErr != nil {
		return stateErr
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
	if activeFn == nil && (!running || b.telemetry == nil) {
		return nil
	}

	drainCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	deadline, hasDeadline := drainCtx.Deadline()
	if !hasDeadline {
		deadline = time.Now().Add(timeout)
	}

	timer := time.NewTimer(poll)
	stopAndDrainTimer(timer)
	defer stopAndDrainTimer(timer)

	waitNextPoll := func(watchExit <-chan struct{}) error {
		timer.Reset(poll)
		select {
		case <-shutdownCh:
			stopAndDrainTimer(timer)
			return errOMLXBackendClosed
		case <-entryGenChangedCh:
			stopAndDrainTimer(timer)
			if _, _, err := checkDrainState(); err != nil {
				return err
			}
			return errOMLXGenerationChanged
		case <-watchExit:
			stopAndDrainTimer(timer)
			_, _, err := checkDrainState()
			return err
		case <-drainCtx.Done():
			stopAndDrainTimer(timer)
			if _, _, err := checkDrainState(); err != nil {
				return err
			}
			return drainWaitError(ctx, drainCtx)
		case <-timer.C:
			return nil
		}
	}

	if activeFn == nil {
		var slot omlxActiveProbeSlot
		defer slot.clear(false)

		for {
			stillRunning, curExited, err := checkDrainState()
			if err != nil {
				return err
			}
			if !stillRunning {
				return nil
			}
			if curExited != nil {
				exitedCh = curExited
			}
			if drainCtx.Err() != nil {
				return drainWaitError(ctx, drainCtx)
			}
			probe := slot.acquire(drainCtx, b, entryGen, deadline)
			select {
			case <-probe.done:
				assessment := probe.assessment
				usable := slot.usable
				slot.clear(true)
				if !usable {
					continue
				}
				stillRunning, _, err := checkDrainState()
				if err != nil {
					return err
				}
				if !stillRunning {
					return nil
				}
				if drainCtx.Err() != nil {
					return drainWaitError(ctx, drainCtx)
				}
				if assessment.Activity != nil && assessment.Activity.ActiveRequests <= 0 {
					return nil
				}
			case <-shutdownCh:
				slot.clear(false)
				return errOMLXBackendClosed
			case <-entryGenChangedCh:
				slot.clear(false)
				if _, _, err := checkDrainState(); err != nil {
					return err
				}
				return errOMLXGenerationChanged
			case <-exitedCh:
				slot.clear(false)
				stillRunning, _, err := checkDrainState()
				if err != nil {
					return err
				}
				if !stillRunning {
					return nil
				}
			case <-drainCtx.Done():
				slot.clear(false)
				if _, _, err := checkDrainState(); err != nil {
					return err
				}
				return drainWaitError(ctx, drainCtx)
			}
			if err := waitNextPoll(exitedCh); err != nil {
				return err
			}
		}
	}

	for {
		if _, _, err := checkDrainState(); err != nil {
			return err
		}
		if drainCtx.Err() != nil {
			return drainWaitError(ctx, drainCtx)
		}
		done := make(chan drainActiveResult, 1)
		go func() {
			active, checkErr := activeFn(drainCtx)
			done <- drainActiveResult{active: active, err: checkErr}
		}()
		select {
		case res := <-done:
			if _, _, err := checkDrainState(); err != nil {
				return err
			}
			if drainCtx.Err() != nil {
				return drainWaitError(ctx, drainCtx)
			}
			if res.err == nil && res.active <= 0 {
				return nil
			}
		case <-shutdownCh:
			return errOMLXBackendClosed
		case <-entryGenChangedCh:
			if _, _, err := checkDrainState(); err != nil {
				return err
			}
			return errOMLXGenerationChanged
		case <-drainCtx.Done():
			if _, _, err := checkDrainState(); err != nil {
				return err
			}
			return drainWaitError(ctx, drainCtx)
		}
		if err := waitNextPoll(nil); err != nil {
			return err
		}
	}
}
