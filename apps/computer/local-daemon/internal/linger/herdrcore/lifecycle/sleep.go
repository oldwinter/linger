package lifecycle

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultIdleTimeoutSeconds is the default idle period before Tier 1 sleep
	// when the owner explicitly enables auto_sleep_enabled.
	DefaultIdleTimeoutSeconds = 1800
	// DefaultRestShellTimeoutSeconds is the default idle period before Tier 2
	// rest-shell downgrade when the owner explicitly enables auto_sleep_enabled.
	DefaultRestShellTimeoutSeconds = 3600
	// MinSleepTimeoutSeconds is the minimum allowed idle timeout when enabled.
	MinSleepTimeoutSeconds = 60
	// MaxSleepTimeoutSeconds is the maximum allowed idle timeout.
	MaxSleepTimeoutSeconds = 86400
	// WakeCarryDuration keeps a waking pane in its carry window for 60s so
	// brief wake transitions do not flicker between sleeping and active states.
	WakeCarryDuration = 60 * time.Second
	// UserTypedGraceDuration classifies a terminal exit within 60s of user
	// typing as user-initiated rather than a recoverable crash (Invariant I11).
	UserTypedGraceDuration = 60 * time.Second
)

// ExitClassification distinguishes intentional user exits from recoverable
// unexpected exits (Invariant I11).
type ExitClassification string

const (
	// ExitKindUserInitiated marks an exit observed within UserTypedGraceDuration
	// of user input into the pane.
	ExitKindUserInitiated ExitClassification = "user_initiated"
	// ExitKindRecoverable marks an exit with no recent user input so the
	// layout and resume affordance remain preserved.
	ExitKindRecoverable ExitClassification = "recoverable"
)

// SleepSettings stores owner-controlled opt-in idle degradation settings.
// Both automatic switches default to false so active tabs are never slept or
// archived without explicit user opt-in (Owner Decision #2).
type SleepSettings struct {
	AutoSleepEnabled           bool `json:"auto_sleep_enabled"`
	PTYEmergencyArchiveEnabled bool `json:"pty_emergency_archive_enabled"`
	IdleTimeoutSeconds         int  `json:"idle_timeout_seconds"`
	RestShellTimeoutSeconds    int  `json:"rest_shell_timeout_seconds"`
}

// DefaultSleepSettings returns the safe-by-default settings (all automatic
// sleep and PTY emergency archiving disabled).
func DefaultSleepSettings() SleepSettings {
	return SleepSettings{
		AutoSleepEnabled:           false,
		PTYEmergencyArchiveEnabled: false,
		IdleTimeoutSeconds:         DefaultIdleTimeoutSeconds,
		RestShellTimeoutSeconds:    DefaultRestShellTimeoutSeconds,
	}
}

// Normalize clamps timeout fields to safe bounds while preserving opt-in booleans.
func (s SleepSettings) Normalize() SleepSettings {
	if s.IdleTimeoutSeconds <= 0 {
		s.IdleTimeoutSeconds = DefaultIdleTimeoutSeconds
	}
	if s.IdleTimeoutSeconds < MinSleepTimeoutSeconds {
		s.IdleTimeoutSeconds = MinSleepTimeoutSeconds
	}
	if s.IdleTimeoutSeconds > MaxSleepTimeoutSeconds {
		s.IdleTimeoutSeconds = MaxSleepTimeoutSeconds
	}
	if s.RestShellTimeoutSeconds <= 0 {
		s.RestShellTimeoutSeconds = DefaultRestShellTimeoutSeconds
	}
	if s.RestShellTimeoutSeconds < MinSleepTimeoutSeconds {
		s.RestShellTimeoutSeconds = MinSleepTimeoutSeconds
	}
	if s.RestShellTimeoutSeconds > MaxSleepTimeoutSeconds {
		s.RestShellTimeoutSeconds = MaxSleepTimeoutSeconds
	}
	return s
}

// SleepPaneState captures the runtime sleep state for one terminal pane.
type SleepPaneState struct {
	Address       string    `json:"address"`
	Sleeping      bool      `json:"sleeping"`
	RestingShell  bool      `json:"resting_shell"`
	Tier          int       `json:"tier"`
	SleptAt       time.Time `json:"slept_at,omitempty"`
	WakeCarryEnds time.Time `json:"wake_carry_ends,omitempty"`
	ResumeCmd     string    `json:"resume_cmd,omitempty"`
	TranscriptID  string    `json:"transcript_id,omitempty"`
	Cwd           string    `json:"cwd,omitempty"`
	Agent         string    `json:"agent,omitempty"`
}

// SleepCandidate describes one live pane evaluated during an idle tick.
type SleepCandidate struct {
	Address         string
	Workspace       string
	Cwd             string
	Agent           string
	ResumeCmd       string
	TranscriptID    string
	LastActivityAt  time.Time
	IsWorking       bool
	IsViewed        bool
	HasChildProcess bool
	ReadOnly        bool
}

// SleepOps injects side-effecting operations for Tier 1 sleep and wake.
type SleepOps struct {
	HasActiveChildProcess func(ctx context.Context, address string) (bool, error)
	// IsViewed reports whether a viewer is currently attached to address.
	// Callbacks must not call back into SleepManager methods.
	IsViewed         func(address string) bool
	SendGracefulExit func(ctx context.Context, address, agent string) error
	WakeTerminal     func(ctx context.Context, state SleepPaneState, initialMessage string) error
}

// SleepTickSummary reports actions taken during one idle evaluation pass.
// ClosedTabs is structurally always 0 (Invariant I6: active tabs are never
// auto-closed by timers).
type SleepTickSummary struct {
	SleptAddresses []string `json:"slept_addresses"`
	RestAddresses  []string `json:"rest_addresses"`
	ClosedTabs     int      `json:"closed_tabs"`
}

// SleepManagerOptions configures SleepManager persistence and clock injection.
type SleepManagerOptions struct {
	StateDir string
	Now      func() time.Time
	Ops      SleepOps
	HMACKey  []byte
}

// SleepManager coordinates opt-in Tier 1 graceful agent sleep, Tier 2 HMAC
// rest-shell beacons, TypedInto exit classification (I11), and wake carry.
type SleepManager struct {
	mu           sync.Mutex
	stateDir     string
	settingsPath string
	now          func() time.Time
	ops          SleepOps
	settings     SleepSettings
	panes        map[string]*SleepPaneState
	lastTypedAt  map[string]time.Time
	hmacKey      []byte
	seenNonces   map[string]map[string]time.Time
}

// NewSleepManager constructs a SleepManager, loading persisted settings from
// <stateDir>/sleep-settings.json if present (defaulting to opt-out).
func NewSleepManager(opts SleepManagerOptions) *SleepManager {
	clock := opts.Now
	if clock == nil {
		clock = time.Now
	}
	key := make([]byte, len(opts.HMACKey))
	copy(key, opts.HMACKey)
	if len(key) < 32 {
		key = make([]byte, 32)
		_, _ = rand.Read(key)
	}
	settingsPath := ""
	if strings.TrimSpace(opts.StateDir) != "" {
		settingsPath = filepath.Join(opts.StateDir, "sleep-settings.json")
	}
	m := &SleepManager{
		stateDir:     opts.StateDir,
		settingsPath: settingsPath,
		now:          clock,
		ops:          opts.Ops,
		settings:     DefaultSleepSettings(),
		panes:        make(map[string]*SleepPaneState),
		lastTypedAt:  make(map[string]time.Time),
		hmacKey:      key,
		seenNonces:   make(map[string]map[string]time.Time),
	}
	m.loadSettingsLocked()
	return m
}

func (m *SleepManager) loadSettingsLocked() {
	if m.settingsPath == "" {
		return
	}
	raw, err := os.ReadFile(m.settingsPath)
	if err != nil {
		return
	}
	var parsed SleepSettings
	if json.Unmarshal(raw, &parsed) != nil {
		return
	}
	m.settings = parsed.Normalize()
}

// Settings returns the current sleep settings snapshot.
func (m *SleepManager) Settings() SleepSettings {
	if m == nil {
		return DefaultSleepSettings()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.settings
}

// UpdateSettings atomically persists updated sleep settings (0600) under
// $XDG_STATE_HOME/linger/herdr-core/sleep-settings.json.
func (m *SleepManager) UpdateSettings(next SleepSettings) (SleepSettings, error) {
	if m == nil {
		return DefaultSleepSettings(), errors.New("sleep manager is nil")
	}
	normalized := next.Normalize()
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.settingsPath != "" {
		encoded, err := json.MarshalIndent(normalized, "", "  ")
		if err != nil {
			return m.settings, err
		}
		if err := writeFileAtomic0600(m.settingsPath, append(encoded, '\n')); err != nil {
			return m.settings, err
		}
	}
	m.settings = normalized
	return m.settings, nil
}

// RecordTypedInto marks that the user explicitly typed into address at now.
// Exits within 60 seconds are classified as user-initiated (Invariant I11).
func (m *SleepManager) RecordTypedInto(address string) {
	if m == nil {
		return
	}
	address = strings.TrimSpace(address)
	if address == "" {
		return
	}
	m.mu.Lock()
	now := m.now()
	m.lastTypedAt[address] = now
	if st := m.panes[address]; st != nil && (st.Sleeping || st.RestingShell) {
		st.Sleeping = false
		st.RestingShell = false
		st.Tier = 0
		st.WakeCarryEnds = now.Add(WakeCarryDuration)
	}
	m.mu.Unlock()
}

// ClassifyExit determines whether a pane exit is user-initiated (user typed
// into the pane within UserTypedGraceDuration) or recoverable (preserve layout).
func (m *SleepManager) ClassifyExit(address string) ExitClassification {
	if m == nil {
		return ExitKindRecoverable
	}
	address = strings.TrimSpace(address)
	if address == "" {
		return ExitKindRecoverable
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	typedAt, ok := m.lastTypedAt[address]
	if !ok || typedAt.IsZero() {
		return ExitKindRecoverable
	}
	elapsed := m.now().Sub(typedAt)
	if elapsed >= 0 && elapsed <= UserTypedGraceDuration {
		return ExitKindUserInitiated
	}
	return ExitKindRecoverable
}

// IsSleeping reports whether address is currently asleep or resting (including
// still inside the wake carry window to avoid transient state flicker).
func (m *SleepManager) IsSleeping(address string) bool {
	if m == nil {
		return false
	}
	address = strings.TrimSpace(address)
	if address == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	st, ok := m.panes[address]
	if !ok {
		return false
	}
	return st.Sleeping || st.RestingShell
}

// PaneState returns a copy of the sleep state for address, if tracked.
func (m *SleepManager) PaneState(address string) (SleepPaneState, bool) {
	if m == nil {
		return SleepPaneState{}, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	st, ok := m.panes[strings.TrimSpace(address)]
	if !ok || st == nil {
		return SleepPaneState{}, false
	}
	return *st, true
}

// SleepPane performs Tier 1 graceful idle Agent exit in 4 guarded steps:
// 1. Verify active-child guard (never kills a running build/server).
// 2. Verify Invariant I11 (never sleep a pane the user typed into within 60s).
// 3. Send graceful exit to the agent (preserving tab + transcript).
// 4. Record sleeping state + 60s wake-carry metadata.
func (m *SleepManager) SleepPane(ctx context.Context, candidate SleepCandidate, force bool) (SleepPaneState, bool, error) {
	if m == nil {
		return SleepPaneState{}, false, errors.New("sleep manager is nil")
	}
	addr := strings.TrimSpace(candidate.Address)
	if addr == "" {
		return SleepPaneState{}, false, errors.New("address is required")
	}

	m.mu.Lock()
	settings := m.settings
	now := m.now()
	typedAt := m.lastTypedAt[addr]
	existing := m.panes[addr]
	if existing != nil && existing.Sleeping {
		cp := *existing
		m.mu.Unlock()
		return cp, false, nil
	}
	if !force && !settings.AutoSleepEnabled {
		m.mu.Unlock()
		return SleepPaneState{}, false, nil
	}
	if candidate.IsWorking || candidate.IsViewed {
		m.mu.Unlock()
		return SleepPaneState{}, false, nil
	}
	if !typedAt.IsZero() {
		if delta := now.Sub(typedAt); delta >= 0 && delta <= UserTypedGraceDuration {
			m.mu.Unlock()
			return SleepPaneState{}, false, nil
		}
	}
	if existing != nil && !existing.WakeCarryEnds.IsZero() && now.Before(existing.WakeCarryEnds) {
		m.mu.Unlock()
		return SleepPaneState{}, false, nil
	}
	checkChild := m.ops.HasActiveChildProcess
	isViewed := m.ops.IsViewed
	sendExit := m.ops.SendGracefulExit
	m.mu.Unlock()

	if isViewed != nil && isViewed(addr) {
		return SleepPaneState{}, false, nil
	}
	if candidate.HasChildProcess {
		return SleepPaneState{}, false, nil
	}
	if checkChild != nil {
		busy, err := checkChild(ctx, addr)
		if err != nil || busy {
			return SleepPaneState{}, false, err
		}
	}
	if sendExit != nil {
		if err := sendExit(ctx, addr, candidate.Agent); err != nil {
			return SleepPaneState{}, false, err
		}
	}

	state := SleepPaneState{
		Address:      addr,
		Sleeping:     true,
		Tier:         1,
		SleptAt:      m.now(),
		ResumeCmd:    candidate.ResumeCmd,
		TranscriptID: candidate.TranscriptID,
		Cwd:          candidate.Cwd,
		Agent:        candidate.Agent,
	}
	m.mu.Lock()
	if m.lastTypedAt[addr] != typedAt || ctx.Err() != nil || (isViewed != nil && isViewed(addr)) {
		m.mu.Unlock()
		return SleepPaneState{}, false, ctx.Err()
	}
	m.panes[addr] = &state
	m.mu.Unlock()
	return state, true, nil
}

// WakePane wakes a sleeping pane on first message, establishing a 60s carry
// window to prevent rapid sleep/wake flicker.
func (m *SleepManager) WakePane(ctx context.Context, address, initialMessage string) (SleepPaneState, bool, error) {
	if m == nil {
		return SleepPaneState{}, false, nil
	}
	addr := strings.TrimSpace(address)
	if addr == "" {
		return SleepPaneState{}, false, nil
	}
	m.mu.Lock()
	existing, ok := m.panes[addr]
	if !ok || (!existing.Sleeping && !existing.RestingShell) {
		m.mu.Unlock()
		return SleepPaneState{}, false, nil
	}
	snapshot := *existing
	wakeFn := m.ops.WakeTerminal
	m.mu.Unlock()

	if wakeFn != nil {
		if err := wakeFn(ctx, snapshot, initialMessage); err != nil {
			return snapshot, false, err
		}
	}

	now := m.now()
	snapshot.Sleeping = false
	snapshot.RestingShell = false
	snapshot.Tier = 0
	snapshot.WakeCarryEnds = now.Add(WakeCarryDuration)

	m.mu.Lock()
	m.panes[addr] = &snapshot
	m.mu.Unlock()
	return snapshot, true, nil
}

// EvaluateIdleTick evaluates all live panes against the opt-in idle thresholds.
// When auto_sleep_enabled is false, it performs zero sleep actions.
// It NEVER closes any tab under any condition (Invariant I6).
func (m *SleepManager) EvaluateIdleTick(ctx context.Context, candidates []SleepCandidate) SleepTickSummary {
	summary := SleepTickSummary{
		SleptAddresses: []string{},
		RestAddresses:  []string{},
		ClosedTabs:     0,
	}
	if m == nil {
		return summary
	}
	settings := m.Settings()
	if !settings.AutoSleepEnabled {
		return summary
	}
	now := m.now()
	idleThreshold := time.Duration(settings.IdleTimeoutSeconds) * time.Second
	restThreshold := time.Duration(settings.RestShellTimeoutSeconds) * time.Second

	for _, c := range candidates {
		if c.IsWorking || c.IsViewed || c.HasChildProcess || c.LastActivityAt.IsZero() {
			continue
		}
		idleFor := now.Sub(c.LastActivityAt)
		if idleFor < idleThreshold {
			continue
		}
		state, exists := m.PaneState(c.Address)
		if !exists || !state.Sleeping {
			if _, slept, err := m.SleepPane(ctx, c, false); err == nil && slept {
				summary.SleptAddresses = append(summary.SleptAddresses, c.Address)
			}
			continue
		}
		if state.Sleeping && !state.RestingShell && idleFor >= restThreshold {
			m.mu.Lock()
			isViewed := m.ops.IsViewed
			if st, ok := m.panes[c.Address]; ok && st.Sleeping && !st.RestingShell && (isViewed == nil || !isViewed(c.Address)) {
				st.RestingShell = true
				st.Tier = 2
				summary.RestAddresses = append(summary.RestAddresses, c.Address)
			}
			m.mu.Unlock()
		}
	}
	return summary
}

// Prune removes sleep and typing state for terminals no longer live.
func (m *SleepManager) Prune(liveAddresses map[string]struct{}) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for addr := range m.panes {
		if _, ok := liveAddresses[addr]; !ok {
			delete(m.panes, addr)
		}
	}
	for addr := range m.lastTypedAt {
		if _, ok := liveAddresses[addr]; !ok {
			delete(m.lastTypedAt, addr)
		}
	}
	for addr := range m.seenNonces {
		if _, ok := liveAddresses[addr]; !ok {
			delete(m.seenNonces, addr)
		}
	}
}

// SignRestBeacon creates a per-pane HMAC-SHA256-authenticated OSC 7577 payload.
func (m *SleepManager) SignRestBeacon(paneAddr, state, nonce string) (string, error) {
	if m == nil {
		return "", errors.New("sleep manager is nil")
	}
	paneAddr = strings.TrimSpace(paneAddr)
	state = strings.TrimSpace(state)
	if paneAddr == "" || (state != "resting" && state != "waking") {
		return "", errors.New("invalid pane or rest state")
	}
	if strings.TrimSpace(nonce) == "" {
		raw := make([]byte, 12)
		if _, err := rand.Read(raw); err != nil {
			return "", err
		}
		nonce = hex.EncodeToString(raw)
	}
	m.mu.Lock()
	key := append([]byte(nil), m.hmacKey...)
	m.mu.Unlock()
	mac := computeRestBeaconHMAC(key, paneAddr, state, nonce)
	return fmt.Sprintf("\x1b]7577;state=%s;pane=%s;nonce=%s;mac=%s\x07", state, paneAddr, nonce, mac), nil
}

// VerifyRestBeacon parses and constant-time verifies an OSC 7577 beacon from
// terminal output. Forged, cross-pane, malformed, or replayed beacons are
// rejected so untrusted terminal stdout can never spoof rest/wake state.
func (m *SleepManager) VerifyRestBeacon(expectedPane, rawOSC string) (state string, ok bool) {
	if m == nil {
		return "", false
	}
	expectedPane = strings.TrimSpace(expectedPane)
	if expectedPane == "" {
		return "", false
	}
	body, found := extractOSC7577Body(rawOSC)
	if !found {
		return "", false
	}
	fields := parseOSC7577Fields(body)
	beaconState := fields["state"]
	beaconPane := fields["pane"]
	nonce := fields["nonce"]
	macHex := fields["mac"]
	if (beaconState != "resting" && beaconState != "waking") ||
		beaconPane != expectedPane ||
		len(nonce) < 8 || len(nonce) > 128 ||
		len(macHex) != 64 {
		return "", false
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if !verifyRestBeaconHMAC(m.hmacKey, beaconPane, beaconState, nonce, macHex) {
		return "", false
	}
	nonces := m.seenNonces[beaconPane]
	if nonces == nil {
		nonces = make(map[string]time.Time)
		m.seenNonces[beaconPane] = nonces
	}
	if _, replayed := nonces[nonce]; replayed {
		return "", false
	}
	now := m.now()
	if len(nonces) >= 256 {
		cutoff := now.Add(-15 * time.Minute)
		for k, ts := range nonces {
			if ts.Before(cutoff) {
				delete(nonces, k)
			}
		}
		if len(nonces) >= 256 {
			for k := range nonces {
				delete(nonces, k)
				break
			}
		}
	}
	nonces[nonce] = now

	st := m.panes[beaconPane]
	if st == nil {
		st = &SleepPaneState{Address: beaconPane}
		m.panes[beaconPane] = st
	}
	if beaconState == "resting" {
		st.Sleeping = true
		st.RestingShell = true
		st.Tier = 2
		if st.SleptAt.IsZero() {
			st.SleptAt = now
		}
	} else {
		st.Sleeping = false
		st.RestingShell = false
		st.Tier = 0
		st.WakeCarryEnds = now.Add(WakeCarryDuration)
	}
	return beaconState, true
}

func writeFileAtomic0600(targetPath string, data []byte) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, targetPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}
