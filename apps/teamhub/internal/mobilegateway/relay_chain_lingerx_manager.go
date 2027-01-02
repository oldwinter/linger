package mobilegateway

import (
	"context"
	"crypto/x509"
	"strings"
	"sync"
	"sync/atomic"
	"time"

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

	ewmaAlpha                       = 0.30
	maxConcurrentHostFanOut         = MaxStoredRelays
	maxRelayAuthTokenBytes          = 2048
	maxRelayHydrateSecretsMapLength = MaxStoredRelays * 4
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
	ID                    string           `json:"id"`
	Label                 string           `json:"label"`
	URL                   string           `json:"url"`
	Enabled               bool             `json:"enabled"`
	Priority              int              `json:"priority"`
	BareIP                bool             `json:"bare_ip"`
	Pinned                bool             `json:"pinned"`
	CertPinSHA256         string           `json:"cert_pin_sha256,omitempty"`
	HasAuthToken          bool             `json:"has_auth_token"`
	AuthTokenNeedsReentry bool             `json:"auth_token_needs_reentry,omitempty"`
	Active                bool             `json:"active"`
	Connected             bool             `json:"connected"`
	Health                RelayHealthState `json:"health"`
	RTTMS                 int64            `json:"rtt_ms"`
	LastProbedAt          string           `json:"last_probed_at,omitempty"`
	LastErrorCode         string           `json:"last_error_code,omitempty"`
	ObservedCertSHA256    string           `json:"observed_cert_sha256,omitempty"`
	UpdatedAt             string           `json:"updated_at,omitempty"`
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
	entryGen               map[string]uint64
	nextGen                uint64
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
		entryGen:         make(map[string]uint64),
		now:              time.Now,
		perHostTimeout:   DefaultPerHostTimeout,
		failbackCooldown: DefaultFailbackCooldown,
		ledger:           cfg.ActivityLedger,
		isAirGapped:      g.IsAirGapped,
		isConnected:      g.RelayConnected,
		onRelaySwitch:    g.recordRelaySwitchAudit,
	}
	for _, entry := range m.cfg.Relays {
		m.nextGen++
		m.entryGen[entry.ID] = m.nextGen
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
		hasRuntimeSecret := strings.TrimSpace(m.secrets[entry.ID]) != ""
		authTokenNeedsReentry := entry.HasAuthToken && !hasRuntimeSecret
		items = append(items, RelayRuntimeStatus{
			ID:                    entry.ID,
			Label:                 entry.Label,
			URL:                   entry.URL,
			Enabled:               entry.Enabled,
			Priority:              entry.Priority,
			BareIP:                parsed.BareIP,
			Pinned:                entry.CertPinSHA256 != "",
			CertPinSHA256:         entry.CertPinSHA256,
			HasAuthToken:          hasRuntimeSecret,
			AuthTokenNeedsReentry: authTokenNeedsReentry,
			Active:                entry.Enabled && entry.ID == m.activeID,
			Connected:             connected,
			Health:                health,
			RTTMS:                 rttMS,
			LastProbedAt:          lastProbedAt,
			LastErrorCode:         lastErrCode,
			ObservedCertSHA256:    observedPin,
			UpdatedAt:             entry.UpdatedAt,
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

func isValidRelayAuthToken(token string) bool {
	if len(token) > maxRelayAuthTokenBytes {
		return false
	}
	for i := range len(token) {
		if token[i] < 0x20 || token[i] == 0x7f {
			return false
		}
	}
	return true
}

// HydrateRelayChainSecrets restores host-local keychain auth tokens into
// in-memory runtime state for persisted relay entries whose configuration
// expects an auth token. Secrets are never persisted to JSON or returned.
func (g *Gateway) HydrateRelayChainSecrets(secrets map[string]string) (RelayChainStatus, error) {
	m := g.relayChain
	if m == nil {
		return RelayChainStatus{}, ErrRelayChainInvalid
	}
	if len(secrets) > maxRelayHydrateSecretsMapLength {
		return RelayChainStatus{}, ErrRelayChainInvalid
	}
	clean := make(map[string]string, len(secrets))
	for id, rawTok := range secrets {
		if !relayChainIDPattern.MatchString(id) || !isValidRelayAuthToken(rawTok) {
			return RelayChainStatus{}, ErrRelayChainInvalid
		}
		if tok := strings.TrimSpace(rawTok); tok != "" {
			clean[id] = tok
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	for _, entry := range m.cfg.Relays {
		if !entry.HasAuthToken {
			continue
		}
		tok, ok := clean[entry.ID]
		if !ok {
			continue
		}
		if m.secrets[entry.ID] != tok {
			m.secrets[entry.ID] = tok
			m.nextGen++
			m.entryGen[entry.ID] = m.nextGen
			if rec := m.runtime[entry.ID]; rec != nil &&
				(rec.lastErrorCode == "AUTH_TOKEN_NEEDS_REENTRY" || rec.lastErrorCode == "RELAY_AUTH_FAILED") {
				delete(m.runtime, entry.ID)
			}
		}
	}
	return m.statusLocked(), nil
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
	prevByID := make(map[string]RelayChainEntry, len(m.cfg.Relays))
	for _, entry := range m.cfg.Relays {
		prevByID[entry.ID] = entry
	}
	m.cfg = validated
	// Prune runtime, generation counters & in-memory secrets for removed entries,
	// and bump per-entry generation whenever an entry is added or its probe target changes.
	live := make(map[string]struct{}, len(validated.Relays))
	for _, entry := range validated.Relays {
		live[entry.ID] = struct{}{}
		prev, existed := prevByID[entry.ID]
		if !existed ||
			prev.URL != entry.URL ||
			prev.CertPinSHA256 != entry.CertPinSHA256 ||
			prev.HasAuthToken != entry.HasAuthToken ||
			prev.Enabled != entry.Enabled {
			m.nextGen++
			m.entryGen[entry.ID] = m.nextGen
			if existed && (prev.URL != entry.URL || prev.CertPinSHA256 != entry.CertPinSHA256) {
				delete(m.runtime, entry.ID)
			}
		}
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
	for id := range m.entryGen {
		if _, ok := live[id]; !ok {
			delete(m.entryGen, id)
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
	if !isValidRelayAuthToken(authToken) {
		return RelayChainStatus{}, ErrRelayChainInvalid
	}
	var createdID string
	trimmedToken := strings.TrimSpace(authToken)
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
		if authToken != nil && !isValidRelayAuthToken(*authToken) {
			return ErrRelayChainInvalid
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
		if parsed.BareIP && next.Relays[idx].CertPinSHA256 == "" {
			return ErrRelayPinRequired
		}
		updatedPinned = next.Relays[idx].CertPinSHA256 != ""
		if clearAuthToken {
			next.Relays[idx].HasAuthToken = false
		} else if authToken != nil && strings.TrimSpace(*authToken) != "" {
			next.Relays[idx].HasAuthToken = true
		}
		next.Relays[idx].UpdatedAt = g.relayChain.currentTime().UTC().Format(time.RFC3339)
		return nil
	}, func() {
		if clearAuthToken {
			delete(g.relayChain.secrets, id)
		} else if authToken != nil && strings.TrimSpace(*authToken) != "" {
			g.relayChain.secrets[id] = strings.TrimSpace(*authToken)
		}
		// Always advance generation and reset stale health/pin observations for the rotated endpoint.
		g.relayChain.nextGen++
		g.relayChain.entryGen[id] = g.relayChain.nextGen
		delete(g.relayChain.runtime, id)
		g.relayChain.recordActivity(id, updatedHost, "endpoint_updated", "complete", "in_place_update", 0, updatedPinned)
	})
	return status, err
}
