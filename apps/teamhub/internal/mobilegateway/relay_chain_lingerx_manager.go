package mobilegateway

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// RelayHealthState classifies the latest probe or connection outcome for one
// relay chain entry.
type RelayHealthState string

// Relay health states reported by host probes and connection checks.
const (
	RelayHealthUnknown     RelayHealthState = "unknown"
	RelayHealthHealthy     RelayHealthState = "healthy"
	RelayHealthDegraded    RelayHealthState = "degraded"
	RelayHealthUnreachable RelayHealthState = "unreachable"
	RelayHealthPinMismatch RelayHealthState = "pin_mismatch"
	RelayHealthPinRequired RelayHealthState = "pin_required"
	RelayHealthTimeout     RelayHealthState = "timeout"

	ewmaAlpha               = 0.30
	maxConcurrentHostFanOut = MaxStoredRelays
)

// RelayProbeOutcome is the result of probing one relay endpoint under its
// bounded per-host timeout.
type RelayProbeOutcome struct {
	RelayID            string           `json:"relay_id"`
	Health             RelayHealthState `json:"health"`
	RTTMS              int64            `json:"rtt_ms"`
	ErrorCode          string           `json:"error_code,omitempty"`
	ObservedCertSHA256 string           `json:"observed_cert_sha256,omitempty"`
	ProbedAt           time.Time        `json:"probed_at"`
}

// RelayRuntimeStatus combines one persisted RelayChainEntry with live health,
// latency, and failover state for safe presentation to the host Desktop UI.
// Secrets are never included.
type RelayRuntimeStatus struct {
	ID                 string           `json:"id"`
	Label              string           `json:"label"`
	URL                string           `json:"url"`
	Enabled            bool             `json:"enabled"`
	Priority           int              `json:"priority"`
	BareIP             bool             `json:"bare_ip"`
	Pinned             bool             `json:"pinned"`
	CertPinSHA256      string           `json:"cert_pin_sha256,omitempty"`
	HasAuthToken       bool             `json:"has_auth_token"`
	Active             bool             `json:"active"`
	Connected          bool             `json:"connected"`
	Health             RelayHealthState `json:"health"`
	RTTMS              int64            `json:"rtt_ms"`
	LastProbedAt       string           `json:"last_probed_at,omitempty"`
	LastErrorCode      string           `json:"last_error_code,omitempty"`
	ObservedCertSHA256 string           `json:"observed_cert_sha256,omitempty"`
	UpdatedAt          string           `json:"updated_at,omitempty"`
}

// RelayChainStatus is the full host-local view returned by the Desktop control
// endpoint and IPC bridge.
type RelayChainStatus struct {
	SelectionPolicy     RelaySelectionPolicy `json:"selection_policy"`
	ActiveRelayID       string               `json:"active_relay_id,omitempty"`
	MaxStoredRelays     int                  `json:"max_stored_relays"`
	MaxEnabledRelays    int                  `json:"max_enabled_relays"`
	StoredCount         int                  `json:"stored_count"`
	EnabledCount        int                  `json:"enabled_count"`
	PerHostTimeoutMS    int64                `json:"per_host_timeout_ms"`
	FailbackCooldownSec int                  `json:"failback_cooldown_sec"`
	LastSwitchReason    string               `json:"last_switch_reason,omitempty"`
	LastSwitchAt        string               `json:"last_switch_at,omitempty"`
	Relays              []RelayRuntimeStatus `json:"relays"`
}

// HostFanOutResult captures one host's isolated outcome inside a multi-host
// fan-out capped at DefaultPerHostTimeout (15s).
type HostFanOutResult[T any] struct {
	Target   string
	Value    T
	Err      error
	TimedOut bool
	Duration time.Duration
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

// FanOutStreamWithPerHostTimeout executes fn concurrently for each target with
// an independent per-host timeout (capped at 15s), invoking onResult immediately
// as each host completes so callers observe online hosts without waiting for
// hung hosts.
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
			val, err := fn(hostCtx, host)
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

type relayRuntimeRecord struct {
	health             RelayHealthState
	smoothedRTTMS      float64
	hasRTT             bool
	lastProbedAt       time.Time
	healthySince       time.Time
	lastErrorCode      string
	observedCertSHA256 string
}

type relayChainManager struct {
	mu                     sync.Mutex
	writeMu                sync.Mutex
	cfg                    RelayChainConfig
	path                   string
	secrets                map[string]string
	runtime                map[string]*relayRuntimeRecord
	activeID               string
	lastSwitchReason       string
	lastSwitchAt           time.Time
	now                    func() time.Time
	perHostTimeout         time.Duration
	failbackCooldown       time.Duration
	allowInsecureLocalhost bool
	rootCAs                *x509.CertPool
	probeFn                func(context.Context, RelayChainEntry) RelayProbeOutcome
	ledger                 *networkactivity.Ledger
	isAirGapped            func() bool
	isConnected            func(string) bool
	onRelaySwitch          func(string)
	deviceAudit            atomic.Pointer[DeviceAuditStore]
}

func newRelayChainManager(cfg Config, g *Gateway) *relayChainManager {
	m := &relayChainManager{
		cfg:              readRelayChainConfigFile(cfg.RelayChainSettingsPath, false),
		path:             cfg.RelayChainSettingsPath,
		secrets:          make(map[string]string),
		runtime:          make(map[string]*relayRuntimeRecord),
		now:              time.Now,
		perHostTimeout:   DefaultPerHostTimeout,
		failbackCooldown: DefaultFailbackCooldown,
		ledger:           cfg.ActivityLedger,
		isAirGapped:      g.IsAirGapped,
		isConnected:      g.RelayConnected,
		onRelaySwitch:    g.recordRelaySwitchAudit,
	}
	m.deviceAudit.Store(newDeviceAuditStoreForChainPath(cfg.RelayChainSettingsPath))
	m.reselectActiveLocked(m.currentTime(), false)
	return m
}

func (m *relayChainManager) currentTime() time.Time {
	if m.now != nil {
		return m.now()
	}
	return time.Now()
}

func (m *relayChainManager) effectivePerHostTimeoutLocked() time.Duration {
	if m.perHostTimeout > 0 && m.perHostTimeout <= DefaultPerHostTimeout {
		return m.perHostTimeout
	}
	cfgTimeout := time.Duration(m.cfg.PerHostTimeoutSec) * time.Second
	return clampPerHostTimeout(cfgTimeout)
}

func (m *relayChainManager) effectiveFailbackCooldownLocked() time.Duration {
	if m.failbackCooldown > 0 {
		return m.failbackCooldown
	}
	if m.cfg.FailbackCooldownSec > 0 {
		return time.Duration(m.cfg.FailbackCooldownSec) * time.Second
	}
	return DefaultFailbackCooldown
}

func (m *relayChainManager) recordActivity(relayID, host, action, state, reason string, rttMS int64, pinned bool) {
	if m.ledger == nil {
		return
	}
	m.ledger.RecordRelayChain("", networkactivity.RelayChainActivity{
		RelayID: relayID,
		Target:  host,
		Action:  action,
		RTTMS:   rttMS,
		Pinned:  pinned,
	}, state, reason)
}

func (m *relayChainManager) statusLocked() RelayChainStatus {
	items := make([]RelayRuntimeStatus, 0, len(m.cfg.Relays))
	enabledCount := 0
	for _, entry := range m.cfg.Relays {
		if entry.Enabled {
			enabledCount++
		}
		parsed, _ := ParseRelayEndpointURL(entry.URL, m.allowInsecureLocalhost)
		rec := m.runtime[entry.ID]
		health := RelayHealthUnknown
		var rttMS int64
		var lastProbedAt, lastErrCode, observedPin string
		if rec != nil {
			health = rec.health
			if rec.hasRTT {
				rttMS = int64(rec.smoothedRTTMS + 0.5)
			}
			if !rec.lastProbedAt.IsZero() {
				lastProbedAt = rec.lastProbedAt.UTC().Format(time.RFC3339)
			}
			lastErrCode = rec.lastErrorCode
			observedPin = rec.observedCertSHA256
		}
		connected := false
		if entry.Enabled && m.isConnected != nil {
			connected = m.isConnected(parsed.DialWSURL) || m.isConnected(entry.URL)
		}
		items = append(items, RelayRuntimeStatus{
			ID:                 entry.ID,
			Label:              entry.Label,
			URL:                entry.URL,
			Enabled:            entry.Enabled,
			Priority:           entry.Priority,
			BareIP:             parsed.BareIP,
			Pinned:             entry.CertPinSHA256 != "",
			CertPinSHA256:      entry.CertPinSHA256,
			HasAuthToken:       entry.HasAuthToken,
			Active:             entry.Enabled && entry.ID == m.activeID,
			Connected:          connected,
			Health:             health,
			RTTMS:              rttMS,
			LastProbedAt:       lastProbedAt,
			LastErrorCode:      lastErrCode,
			ObservedCertSHA256: observedPin,
			UpdatedAt:          entry.UpdatedAt,
		})
	}
	var lastSwitchAt string
	if !m.lastSwitchAt.IsZero() {
		lastSwitchAt = m.lastSwitchAt.UTC().Format(time.RFC3339)
	}
	return RelayChainStatus{
		SelectionPolicy:     m.cfg.SelectionPolicy,
		ActiveRelayID:       m.activeID,
		MaxStoredRelays:     MaxStoredRelays,
		MaxEnabledRelays:    MaxEnabledRelays,
		StoredCount:         len(m.cfg.Relays),
		EnabledCount:        enabledCount,
		PerHostTimeoutMS:    m.effectivePerHostTimeoutLocked().Milliseconds(),
		FailbackCooldownSec: int(m.effectiveFailbackCooldownLocked().Seconds()),
		LastSwitchReason:    m.lastSwitchReason,
		LastSwitchAt:        lastSwitchAt,
		Relays:              items,
	}
}

func (m *relayChainManager) isHealthyLocked(id string) bool {
	rec := m.runtime[id]
	return rec != nil && rec.health == RelayHealthHealthy
}

// reselectActiveLocked picks the active relay according to SelectionPolicy
// with immediate failover on failure and anti-flap hysteresis on failback or
// latency switching.
func (m *relayChainManager) reselectActiveLocked(now time.Time, recordEvents bool) {
	enabled := make([]RelayChainEntry, 0, MaxEnabledRelays)
	for _, entry := range m.cfg.Relays {
		if entry.Enabled {
			enabled = append(enabled, entry)
		}
	}
	if len(enabled) == 0 {
		m.activeID = ""
		return
	}

	prevID := m.activeID
	prevIdx := -1
	var prevEntry RelayChainEntry
	for i, entry := range enabled {
		if entry.ID == prevID {
			prevIdx = i
			prevEntry = entry
			break
		}
	}

	cooldown := m.effectiveFailbackCooldownLocked()
	var nextEntry RelayChainEntry
	reason := ""

	switch m.cfg.SelectionPolicy {
	case RelaySelectionAutoBestLatency:
		var best RelayChainEntry
		bestSet := false
		bestRTT := float64(0)
		for _, candidate := range enabled {
			rec := m.runtime[candidate.ID]
			if rec == nil || rec.health != RelayHealthHealthy || !rec.hasRTT {
				continue
			}
			if !bestSet || rec.smoothedRTTMS < bestRTT {
				best = candidate
				bestRTT = rec.smoothedRTTMS
				bestSet = true
			}
		}
		if !bestSet {
			if prevIdx >= 0 {
				nextEntry = prevEntry
			} else {
				nextEntry = enabled[0]
				reason = "initial"
			}
		} else if prevIdx < 0 {
			nextEntry = best
			reason = "initial"
		} else if !m.isHealthyLocked(prevEntry.ID) {
			nextEntry = best
			if best.ID != prevEntry.ID {
				reason = "failover"
			}
		} else if best.ID == prevEntry.ID {
			nextEntry = prevEntry
		} else {
			prevRec := m.runtime[prevEntry.ID]
			prevRTT := prevRec.smoothedRTTMS
			improvement := prevRTT - bestRTT
			cooldownMet := m.lastSwitchAt.IsZero() || now.Sub(m.lastSwitchAt) >= cooldown
			if cooldownMet &&
				improvement >= float64(DefaultLatencySwitchMarginMS) &&
				bestRTT <= prevRTT*(1.0-DefaultLatencySwitchMarginRatio) {
				nextEntry = best
				reason = "auto_best_latency"
			} else {
				nextEntry = prevEntry
			}
		}

	default: // RelaySelectionPriority
		var firstHealthy RelayChainEntry
		firstHealthyIdx := -1
		for i, candidate := range enabled {
			if m.isHealthyLocked(candidate.ID) {
				firstHealthy = candidate
				firstHealthyIdx = i
				break
			}
		}
		switch {
		case prevIdx < 0:
			if firstHealthyIdx >= 0 {
				nextEntry = firstHealthy
			} else {
				nextEntry = enabled[0]
			}
			reason = "initial"
		case !m.isHealthyLocked(prevEntry.ID):
			if firstHealthyIdx >= 0 && firstHealthy.ID != prevEntry.ID {
				// Immediate failover when the active relay degrades or disconnects.
				nextEntry = firstHealthy
				reason = "failover"
			} else if firstHealthyIdx < 0 && m.runtime[prevEntry.ID] != nil && m.runtime[prevEntry.ID].health != RelayHealthUnknown {
				// Current relay failed and no healthy relay exists yet: stay on highest-priority enabled entry.
				nextEntry = enabled[0]
				if nextEntry.ID != prevEntry.ID {
					reason = "failover"
				}
			} else {
				nextEntry = prevEntry
			}
		case firstHealthyIdx >= 0 && firstHealthyIdx < prevIdx:
			// Higher-priority standby/primary recovered: enforce anti-flap cooldown.
			rec := m.runtime[firstHealthy.ID]
			stableSince := rec != nil && !rec.healthySince.IsZero() && now.Sub(rec.healthySince) >= cooldown
			switchCooldownMet := m.lastSwitchAt.IsZero() || now.Sub(m.lastSwitchAt) >= cooldown
			if stableSince && switchCooldownMet {
				nextEntry = firstHealthy
				reason = "failback"
			} else {
				nextEntry = prevEntry
			}
		default:
			nextEntry = prevEntry
		}
	}

	m.activeID = nextEntry.ID
	if reason != "" && nextEntry.ID != prevID {
		m.lastSwitchReason = reason
		m.lastSwitchAt = now
		if recordEvents && (reason == "failover" || reason == "failback" || reason == "auto_best_latency") {
			parsed, _ := ParseRelayEndpointURL(nextEntry.URL, m.allowInsecureLocalhost)
			var rttMS int64
			if rec := m.runtime[nextEntry.ID]; rec != nil && rec.hasRTT {
				rttMS = int64(rec.smoothedRTTMS + 0.5)
			}
			m.recordActivity(nextEntry.ID, parsed.Host, reason, "complete", reason, rttMS, nextEntry.CertPinSHA256 != "")
			if m.onRelaySwitch != nil {
				m.onRelaySwitch(nextEntry.Label)
			}
		}
	}
}

func (m *relayChainManager) applyProbeOutcomeLocked(outcome RelayProbeOutcome) {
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
}

func (m *relayChainManager) defaultProbeRelay(ctx context.Context, entry RelayChainEntry) RelayProbeOutcome {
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
	if m.isAirGapped != nil && m.isAirGapped() {
		return RelayProbeOutcome{
			RelayID:   entry.ID,
			Health:    RelayHealthUnreachable,
			ErrorCode: "AIRGAP_BLOCKED",
			ProbedAt:  now,
		}
	}
	tlsCfg, err := NewRelayTLSConfig(entry.URL, entry.CertPinSHA256, nil, m.rootCAs)
	if err != nil {
		return RelayProbeOutcome{
			RelayID:   entry.ID,
			Health:    RelayHealthPinMismatch,
			ErrorCode: "RELAY_PIN_INVALID",
			ProbedAt:  now,
		}
	}

	started := time.Now()
	netDialer := &net.Dialer{
		Timeout: DefaultPerHostTimeout,
		Control: func(_, address string, _ syscall.RawConn) error {
			if m.allowInsecureLocalhost {
				return nil
			}
			return checkRelayDialAddress(address, false)
		},
	}
	var conn net.Conn
	if parsed.Scheme == "ws" || parsed.Scheme == "http" {
		conn, err = netDialer.DialContext(ctx, "tcp", parsed.DialHostPort)
	} else {
		tlsDialer := &tls.Dialer{NetDialer: netDialer, Config: tlsCfg}
		conn, err = tlsDialer.DialContext(ctx, "tcp", parsed.DialHostPort)
	}
	elapsedMS := max(time.Since(started).Milliseconds(), 1)
	if err != nil {
		var pinErr *RelayPinMismatchError
		if errors.As(err, &pinErr) {
			health := RelayHealthPinMismatch
			code := "RELAY_PIN_MISMATCH"
			if pinErr.PinRequired {
				health = RelayHealthPinRequired
				code = "RELAY_PIN_REQUIRED"
			}
			m.recordActivity(entry.ID, parsed.Host, "pin_rejected", "blocked", code, 0, entry.CertPinSHA256 != "")
			return RelayProbeOutcome{
				RelayID:            entry.ID,
				Health:             health,
				ErrorCode:          code,
				ObservedCertSHA256: pinErr.ObservedCertSHA256,
				ProbedAt:           m.currentTime(),
			}
		}
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			m.recordActivity(entry.ID, parsed.Host, "host_timeout", "failed", "PER_HOST_TIMEOUT", 0, entry.CertPinSHA256 != "")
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
		m.recordActivity(entry.ID, parsed.Host, "probe", "failed", "RELAY_UNREACHABLE", 0, entry.CertPinSHA256 != "")
		return RelayProbeOutcome{
			RelayID:   entry.ID,
			Health:    RelayHealthUnreachable,
			ErrorCode: "RELAY_UNREACHABLE",
			ProbedAt:  m.currentTime(),
		}
	}
	_ = conn.Close()
	m.recordActivity(entry.ID, parsed.Host, "probe", "complete", "", elapsedMS, entry.CertPinSHA256 != "")
	return RelayProbeOutcome{
		RelayID:  entry.ID,
		Health:   RelayHealthHealthy,
		RTTMS:    elapsedMS,
		ProbedAt: m.currentTime(),
	}
}

// RelayChain returns a detached snapshot of the current multi-relay chain
// configuration and runtime health. Secrets are never included.
func (g *Gateway) RelayChain() RelayChainStatus {
	if g.relayChain == nil {
		return RelayChainStatus{
			SelectionPolicy:     RelaySelectionPriority,
			MaxStoredRelays:     MaxStoredRelays,
			MaxEnabledRelays:    MaxEnabledRelays,
			PerHostTimeoutMS:    DefaultPerHostTimeout.Milliseconds(),
			FailbackCooldownSec: defaultFailbackCooldownS,
			Relays:              []RelayRuntimeStatus{},
		}
	}
	g.relayChain.mu.Lock()
	defer g.relayChain.mu.Unlock()
	return g.relayChain.statusLocked()
}

// ActiveChainRelays returns the enabled chain relays ordered with the active
// primary relay first followed by hot-standby relays in priority order.
func (g *Gateway) ActiveChainRelays() []Relay {
	m := g.relayChain
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	ordered := make([]RelayChainEntry, 0, MaxEnabledRelays)
	for _, entry := range m.cfg.Relays {
		if entry.Enabled && entry.ID == m.activeID {
			ordered = append(ordered, entry)
		}
	}
	for _, entry := range m.cfg.Relays {
		if entry.Enabled && entry.ID != m.activeID {
			ordered = append(ordered, entry)
		}
	}
	out := make([]Relay, 0, len(ordered))
	for _, entry := range ordered {
		parsed, err := ParseRelayEndpointURL(entry.URL, m.allowInsecureLocalhost)
		if err != nil {
			continue
		}
		out = append(out, Relay{
			ID:            entry.ID,
			URL:           parsed.DialWSURL,
			Label:         entry.Label,
			CertPinSHA256: entry.CertPinSHA256,
			AuthToken:     m.secrets[entry.ID],
		})
	}
	return out
}

func (g *Gateway) commitRelayChain(mutate func(cfg *RelayChainConfig) error, onCommitted func()) (RelayChainStatus, error) {
	m := g.relayChain
	if m == nil {
		return RelayChainStatus{}, ErrRelayChainInvalid
	}
	m.writeMu.Lock()
	defer m.writeMu.Unlock()

	m.mu.Lock()
	candidate := cloneRelayChainConfig(m.cfg)
	allowInsecure := m.allowInsecureLocalhost
	now := m.currentTime()
	m.mu.Unlock()

	if err := mutate(&candidate); err != nil {
		return RelayChainStatus{}, err
	}
	validated, err := ValidateRelayChainConfig(candidate, allowInsecure, now)
	if err != nil {
		return RelayChainStatus{}, err
	}
	// Persist atomically before publishing in memory so failed writes roll back cleanly.
	if err := saveRelayChainConfigFile(m.path, validated); err != nil {
		return RelayChainStatus{}, err
	}

	m.mu.Lock()
	m.cfg = validated
	// Prune runtime & in-memory secrets for removed entries.
	live := make(map[string]struct{}, len(validated.Relays))
	for _, entry := range validated.Relays {
		live[entry.ID] = struct{}{}
	}
	for id := range m.runtime {
		if _, ok := live[id]; !ok {
			delete(m.runtime, id)
		}
	}
	for id := range m.secrets {
		if _, ok := live[id]; !ok {
			delete(m.secrets, id)
		}
	}
	if onCommitted != nil {
		onCommitted()
	}
	m.reselectActiveLocked(m.currentTime(), true)
	status := m.statusLocked()
	m.mu.Unlock()
	return status, nil
}

// SaveRelayChain atomically validates and persists a full RelayChainConfig.
func (g *Gateway) SaveRelayChain(cfg RelayChainConfig) (RelayChainStatus, error) {
	return g.commitRelayChain(func(next *RelayChainConfig) error {
		*next = cloneRelayChainConfig(cfg)
		return nil
	}, nil)
}

// AddRelayChainEntry appends a new self-hosted relay entry enforcing the
// server-side 8-stored and 5-enabled capacity limits. An optional authToken is
// retained strictly in memory and never written to JSON.
func (g *Gateway) AddRelayChainEntry(entry RelayChainEntry, authToken string) (RelayChainStatus, error) {
	var createdID string
	trimmedToken := authToken
	status, err := g.commitRelayChain(func(next *RelayChainConfig) error {
		if len(next.Relays) >= MaxStoredRelays {
			return ErrRelayLimitExceeded
		}
		if entry.Enabled {
			enabled := 0
			for _, existing := range next.Relays {
				if existing.Enabled {
					enabled++
				}
			}
			if enabled >= MaxEnabledRelays {
				return ErrEnabledRelayLimitExceeded
			}
		}
		item := entry
		if trimmedToken != "" {
			item.HasAuthToken = true
		}
		next.Relays = append(next.Relays, item)
		return nil
	}, func() {
		if len(g.relayChain.cfg.Relays) > 0 {
			createdID = g.relayChain.cfg.Relays[len(g.relayChain.cfg.Relays)-1].ID
			if trimmedToken != "" {
				g.relayChain.secrets[createdID] = trimmedToken
			}
		}
	})
	return status, err
}

// RemoveRelayChainEntry removes one relay entry by ID.
func (g *Gateway) RemoveRelayChainEntry(id string) (RelayChainStatus, error) {
	return g.commitRelayChain(func(next *RelayChainConfig) error {
		idx := -1
		for i, entry := range next.Relays {
			if entry.ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return ErrRelayNotFound
		}
		next.Relays = append(next.Relays[:idx], next.Relays[idx+1:]...)
		return nil
	}, nil)
}

// SetRelayChainEntryEnabled enables or disables one relay entry, enforcing the
// hard MaxEnabledRelays (5) ceiling.
func (g *Gateway) SetRelayChainEntryEnabled(id string, enabled bool) (RelayChainStatus, error) {
	return g.commitRelayChain(func(next *RelayChainConfig) error {
		idx := -1
		enabledCount := 0
		for i, entry := range next.Relays {
			if entry.ID == id {
				idx = i
			}
			if entry.Enabled {
				enabledCount++
			}
		}
		if idx < 0 {
			return ErrRelayNotFound
		}
		if enabled && !next.Relays[idx].Enabled && enabledCount >= MaxEnabledRelays {
			return ErrEnabledRelayLimitExceeded
		}
		next.Relays[idx].Enabled = enabled
		next.Relays[idx].UpdatedAt = g.relayChain.currentTime().UTC().Format(time.RFC3339)
		return nil
	}, nil)
}

// ReorderRelayChain reorders all stored relay entries according to ids (must
// contain every stored ID exactly once) and updates priority indices.
func (g *Gateway) ReorderRelayChain(ids []string) (RelayChainStatus, error) {
	return g.commitRelayChain(func(next *RelayChainConfig) error {
		if len(ids) != len(next.Relays) {
			return ErrRelayChainInvalid
		}
		byID := make(map[string]RelayChainEntry, len(next.Relays))
		for _, entry := range next.Relays {
			byID[entry.ID] = entry
		}
		reordered := make([]RelayChainEntry, 0, len(ids))
		seen := make(map[string]struct{}, len(ids))
		for i, id := range ids {
			if _, dup := seen[id]; dup {
				return ErrRelayChainInvalid
			}
			entry, ok := byID[id]
			if !ok {
				return ErrRelayNotFound
			}
			seen[id] = struct{}{}
			entry.Priority = i
			reordered = append(reordered, entry)
		}
		next.Relays = reordered
		return nil
	}, nil)
}

// SetRelayChainPolicy switches between priority hot-standby failover/failback
// and auto_best_latency mode.
func (g *Gateway) SetRelayChainPolicy(policy RelaySelectionPolicy) (RelayChainStatus, error) {
	return g.commitRelayChain(func(next *RelayChainConfig) error {
		norm, err := normalizeSelectionPolicy(policy)
		if err != nil {
			return err
		}
		next.SelectionPolicy = norm
		return nil
	}, nil)
}

// UpdateRelayEndpointInPlace atomically swaps a relay entry's URL and optional
// SHA-256 certificate pin without altering the host's static key, HostID, relay
// entry ID, or any paired device identities/sessions. On validation or storage
// error the existing configuration remains completely untouched.
func (g *Gateway) UpdateRelayEndpointInPlace(
	id string,
	newURL string,
	newCertPinSHA256 string,
	clearPin bool,
	authToken *string,
	clearAuthToken bool,
) (RelayChainStatus, error) {
	var updatedHost string
	var updatedPinned bool
	status, err := g.commitRelayChain(func(next *RelayChainConfig) error {
		idx := -1
		for i, entry := range next.Relays {
			if entry.ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return ErrRelayNotFound
		}
		parsed, err := ParseRelayEndpointURL(newURL, g.relayChain.allowInsecureLocalhost)
		if err != nil {
			return err
		}
		updatedHost = parsed.Host
		next.Relays[idx].URL = parsed.CanonicalURL
		if clearPin {
			next.Relays[idx].CertPinSHA256 = ""
		} else if newCertPinSHA256 != "" {
			normPin, pinErr := NormalizeCertPinSHA256(newCertPinSHA256)
			if pinErr != nil {
				return pinErr
			}
			next.Relays[idx].CertPinSHA256 = normPin
		}
		updatedPinned = next.Relays[idx].CertPinSHA256 != ""
		if clearAuthToken {
			next.Relays[idx].HasAuthToken = false
		} else if authToken != nil && *authToken != "" {
			next.Relays[idx].HasAuthToken = true
		}
		next.Relays[idx].UpdatedAt = g.relayChain.currentTime().UTC().Format(time.RFC3339)
		return nil
	}, func() {
		if clearAuthToken {
			delete(g.relayChain.secrets, id)
		} else if authToken != nil && *authToken != "" {
			g.relayChain.secrets[id] = *authToken
		}
		// Reset stale health/pin observations for the rotated endpoint.
		delete(g.relayChain.runtime, id)
		g.relayChain.recordActivity(id, updatedHost, "endpoint_updated", "complete", "in_place_update", 0, updatedPinned)
	})
	return status, err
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
	byID := make(map[string]RelayChainEntry, MaxEnabledRelays)
	for _, entry := range m.cfg.Relays {
		if entry.Enabled {
			targets = append(targets, entry.ID)
			byID[entry.ID] = entry
		}
	}
	timeout := m.effectivePerHostTimeoutLocked()
	probe := m.probeFn
	if probe == nil {
		probe = m.defaultProbeRelay
	}
	m.mu.Unlock()

	if len(targets) == 0 {
		return g.RelayChain()
	}

	FanOutStreamWithPerHostTimeout(ctx, targets, timeout, func(res HostFanOutResult[RelayProbeOutcome]) {
		outcome := res.Value
		outcome.RelayID = res.Target
		if res.TimedOut {
			outcome.Health = RelayHealthTimeout
			outcome.ErrorCode = "PER_HOST_TIMEOUT"
			if outcome.ProbedAt.IsZero() {
				outcome.ProbedAt = m.currentTime()
			}
		}
		m.mu.Lock()
		m.applyProbeOutcomeLocked(outcome)
		// Trigger immediate failover if the currently active relay just failed;
		// full priority/latency reconciliation runs once the probe wave settles
		// so a lower-priority standby finishing 1ms earlier cannot shadow a
		// higher-priority healthy relay.
		if outcome.RelayID == m.activeID && outcome.Health != RelayHealthHealthy {
			m.reselectActiveLocked(m.currentTime(), true)
		}
		m.mu.Unlock()
		if onResult != nil {
			onResult(outcome)
		}
	}, func(hostCtx context.Context, relayID string) (RelayProbeOutcome, error) {
		entry := byID[relayID]
		outcome := probe(hostCtx, entry)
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
