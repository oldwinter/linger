package localmodels

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"
)

func managedListenAddresses(cfg OMLXConfig) []string {
	bindHost := strings.Trim(cfg.EffectiveHost(), "[]")
	bindPort := strconv.Itoa(cfg.EffectivePort())
	bindAddr := net.JoinHostPort(bindHost, bindPort)
	rawURL := strings.TrimSpace(cfg.BaseURL)
	if rawURL == "" {
		return []string{bindAddr}
	}
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" {
		return nil
	}
	host := strings.Trim(u.Hostname(), "[]")
	port := u.Port()
	if port == "" {
		if strings.EqualFold(u.Scheme, "https") {
			port = "443"
		} else {
			port = "80"
		}
	}
	if host == "" {
		return nil
	}
	urlAddr := net.JoinHostPort(host, port)
	if !strings.EqualFold(urlAddr, bindAddr) && !(port == bindPort && isLoopbackHost(host) && isLoopbackHost(bindHost)) {
		return nil
	}
	return []string{bindAddr}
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
	for _, addr := range managedListenAddresses(cfg) {
		if err := checkLoopbackAddrFree(ctx, addr); err != nil {
			return err
		}
	}
	return nil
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
		extStopped := b.deliberateStop || (b.externalStopGen != 0 && b.externalStopGen != entryExternalStopGen)
		gen := b.processGeneration
		running := b.running
		b.mu.Unlock()
		if closed {
			return errOMLXBackendClosed
		}
		if extStopped {
			return errOMLXDeliberateStop
		}
		if gen != spawn.gen || isClosedChan(spawn.genChangedCh) {
			return errOMLXGenerationChanged
		}
		if spawn.managed && (!running || isClosedChan(spawn.exitedCh)) {
			return fmt.Errorf("process exited during startup: %w", errOMLXProcessExited)
		}
		if !spawn.managed && isClosedChan(spawn.exitedCh) {
			return fmt.Errorf("process exited during startup: %w", errOMLXProcessExited)
		}
		return nil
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
		ok := healthFn(ctx)
		if err := checkState(); err != nil {
			return err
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
	stopTimer := func() {
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
	}
	stopTimer()
	defer stopTimer()

	waitNextPoll := func() error {
		timer.Reset(pollInterval)
		select {
		case <-shutdownCh:
			stopTimer()
			return errOMLXBackendClosed
		case <-spawn.genChangedCh:
			stopTimer()
			if err := checkState(); err != nil {
				return err
			}
			return errOMLXGenerationChanged
		case <-spawn.exitedCh:
			stopTimer()
			if err := checkState(); err != nil {
				return err
			}
			return fmt.Errorf("process exited during startup: %w", errOMLXProcessExited)
		case <-waitCtx.Done():
			stopTimer()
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
		var (
			probe        *omlxInflightHealthProbe
			probeUsable  bool
			probeRelease func(completed bool)
		)
		releaseActiveProbe := func(completed bool) {
			if probeRelease != nil {
				probeRelease(completed)
				probeRelease = nil
			}
			probe = nil
			probeUsable = false
		}
		defer releaseActiveProbe(false)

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
			if probe == nil {
				probe, probeUsable, probeRelease = b.acquireHealthProbe(waitCtx, spawn.gen, deadline)
			}
			select {
			case <-probe.done:
				healthy := probe.healthy
				usable := probeUsable
				releaseActiveProbe(true)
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
				releaseActiveProbe(false)
				return errOMLXBackendClosed
			case <-spawn.genChangedCh:
				releaseActiveProbe(false)
				if err := checkState(); err != nil {
					return err
				}
				return errOMLXGenerationChanged
			case <-spawn.exitedCh:
				releaseActiveProbe(false)
				if err := checkState(); err != nil {
					return err
				}
				return fmt.Errorf("process exited during startup: %w", errOMLXProcessExited)
			case <-waitCtx.Done():
				releaseActiveProbe(false)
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
		ok := healthFn(waitCtx)
		if err := checkState(); err != nil {
			return err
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

func (b *OMLXBackend) waitForActiveRequestsDrain(
	ctx context.Context,
	timeout, poll time.Duration,
	activeFn func(context.Context) (int, error),
	entryExternalStopGen uint64,
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if b.isBackendShutdown() {
		return errOMLXBackendClosed
	}
	if b.isExternalStopActive(entryExternalStopGen) {
		return errOMLXDeliberateStop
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
	shutdownCh := b.backendShutdownCh()
	currentGenChanged := func() <-chan struct{} {
		if b == nil {
			return nil
		}
		b.mu.Lock()
		ch := b.genChangedCh
		b.mu.Unlock()
		return ch
	}

	checkOnce := func() (done bool, err error) {
		active, checkErr := checkActive(drainCtx)
		if b.isBackendShutdown() {
			return true, errOMLXBackendClosed
		}
		if b.isExternalStopActive(entryExternalStopGen) {
			return true, errOMLXDeliberateStop
		}
		if drainCtx.Err() != nil {
			return true, drainWaitError(ctx, drainCtx)
		}
		if checkErr == nil && active <= 0 {
			return true, nil
		}
		return false, nil
	}

	if done, err := checkOnce(); done {
		return err
	}
	ticker := time.NewTicker(poll)
	defer ticker.Stop()
	for {
		genCh := currentGenChanged()
		select {
		case <-shutdownCh:
			return errOMLXBackendClosed
		case <-genCh:
			if b.isBackendShutdown() {
				return errOMLXBackendClosed
			}
			if b.isExternalStopActive(entryExternalStopGen) {
				return errOMLXDeliberateStop
			}
		case <-drainCtx.Done():
			if b.isBackendShutdown() {
				return errOMLXBackendClosed
			}
			if b.isExternalStopActive(entryExternalStopGen) {
				return errOMLXDeliberateStop
			}
			return drainWaitError(ctx, drainCtx)
		case <-ticker.C:
			if done, err := checkOnce(); done {
				return err
			}
		}
	}
}
