package mobilegateway

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	maxRelayProbeResponseBytes = 4 * 1024
	relayProbeCloseGrace       = 100 * time.Millisecond
)

// HostFanOutResult captures one host's isolated outcome inside a multi-host
// fan-out capped at DefaultPerHostTimeout (15s).
type HostFanOutResult[T any] struct {
	Target   string
	Value    T
	Err      error
	TimedOut bool
	Duration time.Duration
}

type relayProbeTarget struct {
	entry     RelayChainEntry
	gen       uint64
	authToken string
}

// clampPerHostTimeout guarantees every per-host operation is bounded and never
// exceeds DefaultPerHostTimeout (15s).
func clampPerHostTimeout(requested time.Duration) time.Duration {
	if requested <= 0 || requested > DefaultPerHostTimeout {
		return DefaultPerHostTimeout
	}
	return requested
}

// FanOutWithPerHostTimeout executes fn concurrently for each target with an
// independent per-host timeout (capped at 15s). A slow or hung host times out
// independently and never delays results for healthy online hosts.
func FanOutWithPerHostTimeout[T any](
	ctx context.Context,
	targets []string,
	perHostTimeout time.Duration,
	fn func(context.Context, string) (T, error),
) []HostFanOutResult[T] {
	return FanOutStreamWithPerHostTimeout(ctx, targets, perHostTimeout, nil, fn)
}

func runFanOutTarget[T any](
	ctx context.Context,
	host string,
	fn func(context.Context, string) (T, error),
) (val T, err error) {
	defer func() {
		if r := recover(); r != nil {
			var zero T
			val = zero
			err = fmt.Errorf("mobilegateway: host fan-out panicked: %v", r)
		}
	}()
	return fn(ctx, host)
}

// FanOutStreamWithPerHostTimeout executes fn concurrently for each target with
// an independent per-host timeout (capped at 15s), invoking onResult immediately
// as each host completes so callers observe online hosts without waiting for
// hung hosts. Single-host panics are recovered and isolated per target.
func FanOutStreamWithPerHostTimeout[T any](
	ctx context.Context,
	targets []string,
	perHostTimeout time.Duration,
	onResult func(HostFanOutResult[T]),
	fn func(context.Context, string) (T, error),
) []HostFanOutResult[T] {
	results := make([]HostFanOutResult[T], len(targets))
	if len(targets) == 0 {
		return results
	}
	timeout := clampPerHostTimeout(perHostTimeout)
	sem := make(chan struct{}, min(len(targets), maxConcurrentHostFanOut))

	var (
		wg   sync.WaitGroup
		cbMu sync.Mutex
	)
	for i, target := range targets {
		wg.Add(1)
		go func(idx int, host string) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				res := HostFanOutResult[T]{Target: host, Err: ctx.Err(), TimedOut: errors.Is(ctx.Err(), context.DeadlineExceeded)}
				results[idx] = res
				if onResult != nil {
					cbMu.Lock()
					onResult(res)
					cbMu.Unlock()
				}
				return
			}

			started := time.Now()
			hostCtx, cancel := context.WithTimeout(ctx, timeout)
			val, err := runFanOutTarget(hostCtx, host, fn)
			hostErr := hostCtx.Err()
			cancel()

			timedOut := errors.Is(err, context.DeadlineExceeded) || (errors.Is(hostErr, context.DeadlineExceeded) && ctx.Err() == nil)
			if timedOut && err == nil {
				err = context.DeadlineExceeded
			}
			res := HostFanOutResult[T]{
				Target:   host,
				Value:    val,
				Err:      err,
				TimedOut: timedOut,
				Duration: time.Since(started),
			}
			results[idx] = res
			if onResult != nil {
				cbMu.Lock()
				onResult(res)
				cbMu.Unlock()
			}
		}(i, target)
	}
	wg.Wait()
	return results
}

func (m *relayChainManager) applyProbeOutcomeLocked(target relayProbeTarget, outcome RelayProbeOutcome) bool {
	var current *RelayChainEntry
	for i := range m.cfg.Relays {
		if m.cfg.Relays[i].ID == target.entry.ID {
			current = &m.cfg.Relays[i]
			break
		}
	}
	// Discard stale in-flight probe outcomes when the entry was removed,
	// disabled, or mutated while the probe ran.
	if current == nil || !current.Enabled {
		return false
	}
	if m.entryGen[target.entry.ID] != target.gen ||
		current.URL != target.entry.URL ||
		current.CertPinSHA256 != target.entry.CertPinSHA256 {
		return false
	}

	now := outcome.ProbedAt
	if now.IsZero() {
		now = m.currentTime()
	}
	rec := m.runtime[outcome.RelayID]
	if rec == nil {
		rec = &relayRuntimeRecord{}
		m.runtime[outcome.RelayID] = rec
	}
	prevHealth := rec.health
	rec.health = outcome.Health
	rec.lastProbedAt = now
	rec.lastErrorCode = outcome.ErrorCode
	rec.observedCertSHA256 = outcome.ObservedCertSHA256
	if outcome.Health == RelayHealthHealthy {
		if prevHealth != RelayHealthHealthy || rec.healthySince.IsZero() {
			rec.healthySince = now
		}
		if outcome.RTTMS > 0 {
			if !rec.hasRTT {
				rec.smoothedRTTMS = float64(outcome.RTTMS)
				rec.hasRTT = true
			} else {
				rec.smoothedRTTMS = ewmaAlpha*float64(outcome.RTTMS) + (1-ewmaAlpha)*rec.smoothedRTTMS
			}
		}
	} else {
		rec.healthySince = time.Time{}
	}
	return true
}

// ProbeRelayChain probes all enabled relays concurrently under the hard 15s
// per-host timeout, updates health & EWMA RTT, runs failover/failback or
// auto-best-latency selection, and returns the updated chain snapshot.
func (g *Gateway) ProbeRelayChain(ctx context.Context) RelayChainStatus {
	return g.ProbeRelayChainStream(ctx, nil)
}

// ProbeRelayChainStream probes all enabled relays concurrently under the hard
// 15s per-host timeout and delivers each RelayProbeOutcome via onResult as soon
// as that host finishes so healthy hosts never wait on hung/offline hosts.
func (g *Gateway) ProbeRelayChainStream(ctx context.Context, onResult func(RelayProbeOutcome)) RelayChainStatus {
	m := g.relayChain
	if m == nil {
		return g.RelayChain()
	}
	m.mu.Lock()
	targets := make([]string, 0, MaxEnabledRelays)
	byID := make(map[string]relayProbeTarget, MaxEnabledRelays)
	for _, entry := range m.cfg.Relays {
		if entry.Enabled {
			targets = append(targets, entry.ID)
			byID[entry.ID] = relayProbeTarget{
				entry:     entry,
				gen:       m.entryGen[entry.ID],
				authToken: m.secrets[entry.ID],
			}
		}
	}
	timeout := m.effectivePerHostTimeoutLocked()
	probe := m.probeFn
	m.mu.Unlock()

	if len(targets) == 0 {
		return g.RelayChain()
	}

	FanOutStreamWithPerHostTimeout(ctx, targets, timeout, func(res HostFanOutResult[RelayProbeOutcome]) {
		target := byID[res.Target]
		outcome := res.Value
		outcome.RelayID = res.Target
		if res.TimedOut {
			outcome.Health = RelayHealthTimeout
			outcome.ErrorCode = "PER_HOST_TIMEOUT"
			if outcome.ProbedAt.IsZero() {
				outcome.ProbedAt = m.currentTime()
			}
		} else if res.Err != nil && outcome.Health == "" {
			outcome.Health = RelayHealthUnreachable
			outcome.ErrorCode = "RELAY_PROBE_PANIC"
			if outcome.ProbedAt.IsZero() {
				outcome.ProbedAt = m.currentTime()
			}
		}
		m.mu.Lock()
		applied := m.applyProbeOutcomeLocked(target, outcome)
		// Trigger immediate failover if the currently active relay just failed;
		// full priority/latency reconciliation runs once the probe wave settles
		// so a lower-priority standby finishing 1ms earlier cannot shadow a
		// higher-priority healthy relay.
		if applied && outcome.RelayID == m.activeID && outcome.Health != RelayHealthHealthy {
			m.reselectActiveLocked(m.currentTime(), true)
		}
		m.mu.Unlock()
		if applied && onResult != nil {
			onResult(outcome)
		}
	}, func(hostCtx context.Context, relayID string) (RelayProbeOutcome, error) {
		target := byID[relayID]
		var outcome RelayProbeOutcome
		if probe != nil {
			outcome = probe(hostCtx, target.entry)
		} else {
			outcome = m.defaultProbeRelay(hostCtx, target.entry, target.authToken)
		}
		outcome.RelayID = relayID
		if hostCtx.Err() != nil && errors.Is(hostCtx.Err(), context.DeadlineExceeded) {
			return outcome, context.DeadlineExceeded
		}
		return outcome, nil
	})

	m.mu.Lock()
	m.reselectActiveLocked(m.currentTime(), true)
	status := m.statusLocked()
	m.mu.Unlock()
	return status
}

func (m *relayChainManager) defaultProbeRelay(
	ctx context.Context,
	entry RelayChainEntry,
	authToken string,
) RelayProbeOutcome {
	now := m.currentTime()
	parsed, err := ParseRelayEndpointURL(entry.URL, m.allowInsecureLocalhost)
	if err != nil {
		return RelayProbeOutcome{
			RelayID:   entry.ID,
			Health:    RelayHealthUnreachable,
			ErrorCode: "INVALID_RELAY_URL",
			ProbedAt:  now,
		}
	}
	if airgap.Enabled() || (m.isAirGapped != nil && m.isAirGapped()) {
		return RelayProbeOutcome{
			RelayID:   entry.ID,
			Health:    RelayHealthUnreachable,
			ErrorCode: "AIRGAP_BLOCKED",
			ProbedAt:  now,
		}
	}
	trimmedToken := strings.TrimSpace(authToken)
	if entry.HasAuthToken && trimmedToken == "" {
		m.recordActivity(entry.ID, parsed.Host, "probe", "failed", "AUTH_TOKEN_NEEDS_REENTRY", 0, entry.CertPinSHA256 != "")
		return RelayProbeOutcome{
			RelayID:   entry.ID,
			Health:    RelayHealthDegraded,
			ErrorCode: "AUTH_TOKEN_NEEDS_REENTRY",
			ProbedAt:  now,
		}
	}

	var tlsCfg *tls.Config
	if parsed.Scheme == "wss" || parsed.Scheme == "https" || entry.CertPinSHA256 != "" {
		tlsCfg, err = NewRelayTLSConfig(entry.URL, entry.CertPinSHA256, nil, m.rootCAs)
		if err != nil {
			return RelayProbeOutcome{
				RelayID:   entry.ID,
				Health:    RelayHealthPinMismatch,
				ErrorCode: "RELAY_PIN_INVALID",
				ProbedAt:  now,
			}
		}
		// Never reuse TLS sessions across probes so leaf certificate pins are
		// re-verified on every handshake.
		tlsCfg.ClientSessionCache = nil
	}

	netDialer := &net.Dialer{
		Timeout: DefaultPerHostTimeout,
		Control: func(_, address string, _ syscall.RawConn) error {
			if m.allowInsecureLocalhost {
				return nil
			}
			return checkRelayDialAddress(address, false)
		},
	}
	wsDialer := &websocket.Dialer{
		HandshakeTimeout: DefaultPerHostTimeout,
		TLSClientConfig:  tlsCfg,
		NetDialContext:   netDialer.DialContext,
		Proxy:            nil,
	}

	var headers http.Header
	if trimmedToken != "" {
		headers = http.Header{"Authorization": []string{"Bearer " + trimmedToken}}
	}

	probeURL := parsed.DialWSURL + "/v1/host"
	started := time.Now()
	wsConn, resp, err := wsDialer.DialContext(ctx, probeURL, headers)
	elapsedMS := max(time.Since(started).Milliseconds(), 1)
	if resp != nil && resp.Body != nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxRelayProbeResponseBytes))
		_ = resp.Body.Close()
	}
	if err != nil {
		return m.classifyRelayProbeFailure(ctx, entry, parsed.Host, resp, err)
	}
	_ = wsConn.WriteControl(
		websocket.CloseMessage,
		websocket.FormatCloseMessage(websocket.CloseGoingAway, ""),
		time.Now().Add(relayProbeCloseGrace),
	)
	_ = wsConn.Close()
	m.recordActivity(entry.ID, parsed.Host, "probe", "complete", "", elapsedMS, entry.CertPinSHA256 != "")
	return RelayProbeOutcome{
		RelayID:  entry.ID,
		Health:   RelayHealthHealthy,
		RTTMS:    elapsedMS,
		ProbedAt: m.currentTime(),
	}
}

func (m *relayChainManager) classifyRelayProbeFailure(
	ctx context.Context,
	entry RelayChainEntry,
	host string,
	resp *http.Response,
	err error,
) RelayProbeOutcome {
	pinned := entry.CertPinSHA256 != ""
	var pinErr *RelayPinMismatchError
	if errors.As(err, &pinErr) {
		health := RelayHealthPinMismatch
		code := "RELAY_PIN_MISMATCH"
		if pinErr.PinRequired {
			health = RelayHealthPinRequired
			code = "RELAY_PIN_REQUIRED"
		}
		m.recordActivity(entry.ID, host, "pin_rejected", "blocked", code, 0, pinned)
		return RelayProbeOutcome{
			RelayID:            entry.ID,
			Health:             health,
			ErrorCode:          code,
			ObservedCertSHA256: pinErr.ObservedCertSHA256,
			ProbedAt:           m.currentTime(),
		}
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		m.recordActivity(entry.ID, host, "host_timeout", "failed", "PER_HOST_TIMEOUT", 0, pinned)
		return RelayProbeOutcome{
			RelayID:   entry.ID,
			Health:    RelayHealthTimeout,
			ErrorCode: "PER_HOST_TIMEOUT",
			ProbedAt:  m.currentTime(),
		}
	}
	if errors.Is(err, airgap.ErrBlocked) {
		return RelayProbeOutcome{
			RelayID:   entry.ID,
			Health:    RelayHealthUnreachable,
			ErrorCode: "AIRGAP_BLOCKED",
			ProbedAt:  m.currentTime(),
		}
	}
	if resp != nil {
		switch {
		case resp.StatusCode >= 300 && resp.StatusCode <= 399:
			m.recordActivity(entry.ID, host, "probe", "blocked", "RELAY_REDIRECT_REJECTED", 0, pinned)
			return RelayProbeOutcome{
				RelayID:   entry.ID,
				Health:    RelayHealthUnreachable,
				ErrorCode: "RELAY_REDIRECT_REJECTED",
				ProbedAt:  m.currentTime(),
			}
		case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
			m.recordActivity(entry.ID, host, "probe", "failed", "RELAY_AUTH_FAILED", 0, pinned)
			return RelayProbeOutcome{
				RelayID:   entry.ID,
				Health:    RelayHealthDegraded,
				ErrorCode: "RELAY_AUTH_FAILED",
				ProbedAt:  m.currentTime(),
			}
		case resp.StatusCode == http.StatusTooManyRequests:
			m.recordActivity(entry.ID, host, "probe", "failed", "RELAY_RATE_LIMITED", 0, pinned)
			return RelayProbeOutcome{
				RelayID:   entry.ID,
				Health:    RelayHealthDegraded,
				ErrorCode: "RELAY_RATE_LIMITED",
				ProbedAt:  m.currentTime(),
			}
		default:
			m.recordActivity(entry.ID, host, "probe", "failed", "RELAY_HTTP_UNHEALTHY", 0, pinned)
			return RelayProbeOutcome{
				RelayID:   entry.ID,
				Health:    RelayHealthUnreachable,
				ErrorCode: "RELAY_HTTP_UNHEALTHY",
				ProbedAt:  m.currentTime(),
			}
		}
	}
	m.recordActivity(entry.ID, host, "probe", "failed", "RELAY_UNREACHABLE", 0, pinned)
	return RelayProbeOutcome{
		RelayID:   entry.ID,
		Health:    RelayHealthUnreachable,
		ErrorCode: "RELAY_UNREACHABLE",
		ProbedAt:  m.currentTime(),
	}
}
