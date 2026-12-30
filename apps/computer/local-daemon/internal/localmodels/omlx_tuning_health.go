package localmodels

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptrace"
	"sync"
	"time"
)

const maxInflightHealthProbesPerBackend = 2

var errOMLXHealthProbeSaturated = errors.New("oMLX health probe capacity saturated by stalled prior probes")

type omlxHealthProbeAcquireKind int

const (
	omlxHealthProbeReady omlxHealthProbeAcquireKind = iota
	omlxHealthProbeCancelled
	omlxHealthProbeSaturated
)

func stopAndDrainTimer(t *time.Timer) {
	if !t.Stop() {
		select {
		case <-t.C:
		default:
		}
	}
}

type omlxActiveProbeSlot struct {
	probe      *omlxInflightHealthProbe
	kind       omlxHealthProbeAcquireKind
	slotWaitCh <-chan struct{}
	release    func(completed bool)
}

func (s *omlxActiveProbeSlot) acquire(ctx context.Context, b *OMLXBackend, gen uint64, deadline time.Time) {
	if s.probe == nil && s.slotWaitCh == nil {
		s.probe, s.kind, s.slotWaitCh, s.release = b.acquireHealthProbe(ctx, gen, deadline)
	}
}

func (s *omlxActiveProbeSlot) clear(completed bool) {
	if s.release != nil {
		s.release(completed)
		s.release = nil
	}
	s.probe = nil
	s.kind = omlxHealthProbeReady
	s.slotWaitCh = nil
}

func (b *OMLXBackend) probeSlotWaitChLocked() <-chan struct{} {
	if b.healthProbeSlotCh == nil {
		b.healthProbeSlotCh = make(chan struct{})
	}
	return b.healthProbeSlotCh
}

func (b *OMLXBackend) notifyProbeSlotFreedLocked() {
	if b.healthProbeSlotCh != nil {
		close(b.healthProbeSlotCh)
		b.healthProbeSlotCh = nil
	}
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
// cap (maxInflightHealthProbesPerBackend) has capacity. When capacity is full
// due to stalled probes from other generations, it returns
// omlxHealthProbeSaturated with a notification channel instead of a synthetic
// unhealthy probe so healthy generations are never penalized for local
// backpressure.
func (b *OMLXBackend) acquireHealthProbe(
	ctx context.Context,
	gen uint64,
	deadline time.Time,
) (*omlxInflightHealthProbe, omlxHealthProbeAcquireKind, <-chan struct{}, func(completed bool)) {
	var telemetryClient *http.Client
	var telemetryTimeout time.Duration
	if b != nil && b.telemetry != nil {
		telemetryClient = b.telemetry.client
		telemetryTimeout = b.telemetry.timeout
	}

	b.mu.Lock()
	if existing := b.inflightHealthProbes[gen]; existing != nil {
		if existing.cancelled {
			b.mu.Unlock()
			return existing, omlxHealthProbeCancelled, nil, func(bool) {}
		}
		existing.waiters++
		b.mu.Unlock()
		return existing, omlxHealthProbeReady, nil, b.newProbeReleaseFunc(gen, existing)
	}
	if len(b.inflightHealthProbes) >= maxInflightHealthProbesPerBackend {
		waitCh := b.probeSlotWaitChLocked()
		b.mu.Unlock()
		return nil, omlxHealthProbeSaturated, waitCh, func(bool) {}
	}
	parentCtx := b.ensureGenCtxLocked()
	if trace := httptrace.ContextClientTrace(ctx); trace != nil {
		parentCtx = httptrace.WithClientTrace(parentCtx, trace)
	}
	pCtx, pCancel := context.WithDeadline(parentCtx, deadline)
	b.healthProbeSeq++
	p := &omlxInflightHealthProbe{
		gen:     gen,
		seq:     b.healthProbeSeq,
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
			assessment = b.telemetry.assessHealthWithClient(pCtx, telemetryClient, telemetryTimeout)
			healthy = assessment.Healthy && pCtx.Err() == nil
		}
		pCancel()
		b.mu.Lock()
		p.assessment = assessment
		p.healthy = healthy
		if b.inflightHealthProbes[gen] == p {
			delete(b.inflightHealthProbes, gen)
			b.notifyProbeSlotFreedLocked()
		}
		close(p.done)
		b.mu.Unlock()
	}()

	return p, omlxHealthProbeReady, nil, b.newProbeReleaseFunc(gen, p)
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

	if timeout <= 0 {
		timeout = defaultOMLXRestartHealthTimeout
	}
	waitCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	if !pollEnabled {
		ok, boundErr := runHealthFnBounded(waitCtx, &b.tuningHooks.healthSlot, healthFn, shutdownCh)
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
		if !ok {
			return errOMLXRestartHealthCheckFailed
		}
		return nil
	}

	if pollInterval <= 0 {
		pollInterval = defaultOMLXRestartHealthPollInterval
	}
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
		probedGen := false
		sawSaturation := false

		for {
			if err := checkState(); err != nil {
				return err
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := waitCtx.Err(); err != nil {
				if !probedGen && sawSaturation {
					return errOMLXHealthProbeSaturated
				}
				return err
			}
			slot.acquire(waitCtx, b, spawn.gen, deadline)
			if slot.kind == omlxHealthProbeSaturated {
				sawSaturation = true
				waitCh := slot.slotWaitCh
				slot.clear(false)
				select {
				case <-waitCh:
					continue
				case <-shutdownCh:
					return errOMLXBackendClosed
				case <-spawn.genChangedCh:
					if err := checkState(); err != nil {
						return err
					}
					return errOMLXGenerationChanged
				case <-spawn.exitedCh:
					if err := checkState(); err != nil {
						return err
					}
					return fmt.Errorf("process exited during startup: %w", errOMLXProcessExited)
				case <-waitCtx.Done():
					if err := checkState(); err != nil {
						return err
					}
					if err := ctx.Err(); err != nil {
						return err
					}
					if !probedGen {
						return errOMLXHealthProbeSaturated
					}
					return waitCtx.Err()
				}
			}
			if slot.kind == omlxHealthProbeCancelled {
				sawSaturation = true
			}
			if slot.kind == omlxHealthProbeReady {
				probedGen = true
			}
			select {
			case <-slot.probe.done:
				healthy := slot.probe.healthy
				kind := slot.kind
				slot.clear(true)
				if kind == omlxHealthProbeCancelled {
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
				if !probedGen && sawSaturation {
					return errOMLXHealthProbeSaturated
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
		ok, boundErr := runHealthFnBounded(waitCtx, &b.tuningHooks.healthSlot, healthFn, shutdownCh)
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

	b.mu.Lock()
	drainMinProbeSeq := b.healthProbeSeq
	b.mu.Unlock()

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
			slot.acquire(drainCtx, b, entryGen, deadline)
			if slot.kind == omlxHealthProbeSaturated {
				waitCh := slot.slotWaitCh
				slot.clear(false)
				select {
				case <-waitCh:
					continue
				case <-shutdownCh:
					return errOMLXBackendClosed
				case <-entryGenChangedCh:
					if _, _, err := checkDrainState(); err != nil {
						return err
					}
					return errOMLXGenerationChanged
				case <-exitedCh:
					stillRunning, _, err := checkDrainState()
					if err != nil {
						return err
					}
					if !stillRunning {
						return nil
					}
				case <-drainCtx.Done():
					if _, _, err := checkDrainState(); err != nil {
						return err
					}
					return drainWaitError(ctx, drainCtx)
				}
				continue
			}
			select {
			case <-slot.probe.done:
				assessment := slot.probe.assessment
				probeSeq := slot.probe.seq
				kind := slot.kind
				slot.clear(true)
				// Discard cancelled probes and any probe initiated before drain
				// entry so pre-drain idle samples can never stop a busy child.
				if kind == omlxHealthProbeCancelled || probeSeq <= drainMinProbeSeq {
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
				if assessment.Activity != nil && assessment.Activity.confirmedIdle() {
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
		active, checkErr, aborted := runActiveFnBounded(drainCtx, &b.tuningHooks.activeSlot, activeFn, shutdownCh, entryGenChangedCh)
		if _, _, err := checkDrainState(); err != nil {
			return err
		}
		if aborted {
			if errors.Is(checkErr, errOMLXBackendClosed) || errors.Is(checkErr, errOMLXGenerationChanged) {
				return checkErr
			}
			return drainWaitError(ctx, drainCtx)
		}
		if drainCtx.Err() != nil {
			return drainWaitError(ctx, drainCtx)
		}
		if checkErr == nil && active == 0 {
			return nil
		}
		if err := waitNextPoll(nil); err != nil {
			return err
		}
	}
}
