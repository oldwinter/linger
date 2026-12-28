package computemesh

import (
	"math"
	"strings"
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	defaultEnterHoldDuration         = 5 * time.Second
	defaultCooldownDuration          = 45 * time.Second
	defaultExternalGPUUtilThreshold  = 65.0
	defaultFullscreenGPUUtilThresh   = 45.0
	defaultLowHeadroomThresholdPct   = 15.0
	defaultExternalAppsShareBytesMin = uint64(2) << 30 // 2 GiB
)

// GameModeConfig configures hysteresis, cooldowns, and GPU-pressure thresholds
// for GameModeYieldController.
type GameModeConfig struct {
	// Enabled turns automatic yield evaluation on or off.
	Enabled bool
	// EnterHoldDuration requires pressure to persist for at least this duration before yielding.
	EnterHoldDuration time.Duration
	// CooldownDuration waits this long after pressure subsides before emitting resume_after_cooldown.
	CooldownDuration time.Duration
	// ExternalGPUUtilThresholdPct triggers yield when non-LLM GPU load reaches this level.
	ExternalGPUUtilThresholdPct float64
	// FullscreenGPUUtilThresholdPct lowers the GPU utilization threshold when a fullscreen app is foregrounded.
	FullscreenGPUUtilThresholdPct float64
	// LowHeadroomThresholdPct triggers yield when free VRAM/unified headroom drops to or below this percent while external apps hold memory.
	LowHeadroomThresholdPct float64
	// Now overrides the clock in tests.
	Now func() time.Time
}

// ForegroundContext carries OS foreground window and external GPU pressure signals
// observed alongside a telemetry snapshot.
type ForegroundContext struct {
	// ProcessName is the foreground application identifier (e.g. "Cyberpunk2077", "Blender").
	ProcessName string `json:"process_name,omitempty"`
	// IsFullscreen is true when a foreground application occupies exclusive or borderless fullscreen.
	IsFullscreen bool `json:"is_fullscreen"`
	// ExternalGPUUtilPct is non-LLM GPU utilization when reported by OS performance counters.
	ExternalGPUUtilPct *float64 `json:"external_gpu_util_pct,omitempty"`
	// ExternalVRAMBytes is VRAM held by non-LLM applications when reported by OS counters.
	ExternalVRAMBytes uint64 `json:"external_vram_bytes,omitempty"`
	// PreferredPeerID names an eligible mesh peer ready to receive migrated work (empty if none).
	PreferredPeerID string `json:"preferred_peer_id,omitempty"`
}

// YieldAction is the structured event emitted when GameModeYieldController changes state.
type YieldAction struct {
	Kind           YieldActionKind `json:"kind"`
	State          YieldState      `json:"state"`
	ReasonCode     string          `json:"reason_code"`
	TargetPeerID   string          `json:"target_peer_id,omitempty"`
	TriggerProcess string          `json:"trigger_process,omitempty"`
	ObservedAt     time.Time       `json:"observed_at"`
}

// YieldStatus reports the live Game-Mode Auto-Yield state for API and UI consumers.
type YieldStatus struct {
	Enabled            bool            `json:"enabled"`
	State              YieldState      `json:"state"`
	ActiveAction       YieldActionKind `json:"active_action"`
	ReasonCode         string          `json:"reason_code"`
	TargetPeerID       string          `json:"target_peer_id,omitempty"`
	TriggerProcess     string          `json:"trigger_process,omitempty"`
	CooldownRemainingS int             `json:"cooldown_remaining_s"`
	PressureActive     bool            `json:"pressure_active"`
	LastTransitionAt   *time.Time      `json:"last_transition_at,omitempty"`
}

// GameModeYieldController evaluates live hardware telemetry and foreground GPU
// pressure with hysteresis and cooldown timers to protect interactive gaming or
// 3D workloads without flapping on brief spikes.
type GameModeYieldController struct {
	cfg GameModeConfig
	now func() time.Time

	mu               sync.Mutex
	enabled          bool
	state            YieldState
	activeAction     YieldActionKind
	reasonCode       string
	targetPeerID     string
	triggerProcess   string
	pressureSince    time.Time
	cooldownSince    time.Time
	lastTransitionAt time.Time
}

// NewGameModeYieldController creates a GameModeYieldController with hysteresis defaults.
func NewGameModeYieldController(cfg GameModeConfig) *GameModeYieldController {
	if cfg.EnterHoldDuration <= 0 {
		cfg.EnterHoldDuration = defaultEnterHoldDuration
	}
	if cfg.CooldownDuration <= 0 {
		cfg.CooldownDuration = defaultCooldownDuration
	}
	if !isFinite(cfg.ExternalGPUUtilThresholdPct) || cfg.ExternalGPUUtilThresholdPct <= 0 || cfg.ExternalGPUUtilThresholdPct > 100 {
		cfg.ExternalGPUUtilThresholdPct = defaultExternalGPUUtilThreshold
	}
	if !isFinite(cfg.FullscreenGPUUtilThresholdPct) || cfg.FullscreenGPUUtilThresholdPct <= 0 || cfg.FullscreenGPUUtilThresholdPct > 100 {
		cfg.FullscreenGPUUtilThresholdPct = defaultFullscreenGPUUtilThresh
	}
	if !isFinite(cfg.LowHeadroomThresholdPct) || cfg.LowHeadroomThresholdPct <= 0 || cfg.LowHeadroomThresholdPct > 100 {
		cfg.LowHeadroomThresholdPct = defaultLowHeadroomThresholdPct
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	initialState := YieldStateDisabled
	reason := "game_mode_disabled"
	if cfg.Enabled {
		initialState = YieldStateNormal
		reason = "standby"
	}
	return &GameModeYieldController{
		cfg:          cfg,
		now:          now,
		enabled:      cfg.Enabled,
		state:        initialState,
		activeAction: YieldActionNone,
		reasonCode:   reason,
	}
}

// SetEnabled enables or disables Game-Mode Auto-Yield. Disabling while actively
// yielding emits a resume_after_cooldown action so paused models recover cleanly.
func (c *GameModeYieldController) SetEnabled(enabled bool) YieldAction {
	c.mu.Lock()
	defer c.mu.Unlock()

	now := c.now()
	if c.enabled == enabled {
		return YieldAction{
			Kind:       YieldActionNone,
			State:      c.state,
			ReasonCode: c.reasonCode,
			ObservedAt: now,
		}
	}
	c.enabled = enabled
	c.pressureSince = time.Time{}
	c.cooldownSince = time.Time{}
	c.lastTransitionAt = now

	if !enabled {
		wasYielding := c.state == YieldStateYielding || c.state == YieldStateCooldown
		c.state = YieldStateDisabled
		c.activeAction = YieldActionNone
		c.reasonCode = "game_mode_disabled"
		c.targetPeerID = ""
		c.triggerProcess = ""
		if wasYielding {
			return YieldAction{
				Kind:       YieldActionResumeAfterCooldown,
				State:      YieldStateDisabled,
				ReasonCode: "game_mode_disabled_resume",
				ObservedAt: now,
			}
		}
		return YieldAction{
			Kind:       YieldActionNone,
			State:      YieldStateDisabled,
			ReasonCode: c.reasonCode,
			ObservedAt: now,
		}
	}

	c.state = YieldStateNormal
	c.activeAction = YieldActionNone
	c.reasonCode = "standby"
	return YieldAction{
		Kind:       YieldActionNone,
		State:      YieldStateNormal,
		ReasonCode: c.reasonCode,
		ObservedAt: now,
	}
}

// Evaluate inspects a live telemetry snapshot plus foreground context and returns
// the structured YieldAction (YieldActionNone when no transition occurs).
func (c *GameModeYieldController) Evaluate(snap wire.SystemTelemetrySnapshot, fg ForegroundContext) YieldAction {
	c.mu.Lock()
	defer c.mu.Unlock()

	now := c.now()
	if !c.enabled {
		return YieldAction{
			Kind:       YieldActionNone,
			State:      YieldStateDisabled,
			ReasonCode: "game_mode_disabled",
			ObservedAt: now,
		}
	}

	pressure, reason := c.detectPressure(snap, fg)
	peerID := strings.TrimSpace(fg.PreferredPeerID)
	proc := strings.TrimSpace(fg.ProcessName)

	switch c.state {
	case YieldStateNormal:
		if !pressure {
			c.pressureSince = time.Time{}
			c.reasonCode = "standby"
			return YieldAction{Kind: YieldActionNone, State: c.state, ReasonCode: c.reasonCode, ObservedAt: now}
		}
		if c.pressureSince.IsZero() {
			c.pressureSince = now
			c.reasonCode = "pressure_hysteresis_pending"
			return YieldAction{Kind: YieldActionNone, State: c.state, ReasonCode: c.reasonCode, TriggerProcess: proc, ObservedAt: now}
		}
		if now.Before(c.pressureSince) {
			c.pressureSince = now
		}
		if now.Sub(c.pressureSince) < c.cfg.EnterHoldDuration {
			return YieldAction{Kind: YieldActionNone, State: c.state, ReasonCode: "pressure_hysteresis_pending", TriggerProcess: proc, ObservedAt: now}
		}
		// Hysteresis hold satisfied: enter yielding state.
		c.state = YieldStateYielding
		c.reasonCode = reason
		c.triggerProcess = proc
		c.pressureSince = time.Time{}
		c.cooldownSince = time.Time{}
		c.lastTransitionAt = now
		if peerID != "" {
			c.activeAction = YieldActionMigrateToPeer
			c.targetPeerID = peerID
		} else {
			c.activeAction = YieldActionPauseBackgroundModels
			c.targetPeerID = ""
		}
		return YieldAction{
			Kind:           c.activeAction,
			State:          c.state,
			ReasonCode:     reason,
			TargetPeerID:   c.targetPeerID,
			TriggerProcess: proc,
			ObservedAt:     now,
		}

	case YieldStateYielding:
		if pressure {
			c.reasonCode = reason
			if proc != "" {
				c.triggerProcess = proc
			}
			return c.reconcileYieldTargetLocked(peerID, now)
		}
		// Pressure cleared -> enter cooldown window before resuming local inference.
		// Reconcile the exposed migration target immediately on entry so vanished or
		// switched peers are never reported on the first calm cooldown tick.
		c.state = YieldStateCooldown
		c.cooldownSince = now
		c.pressureSince = time.Time{}
		c.reasonCode = "cooldown_waiting"
		c.lastTransitionAt = now
		if c.activeAction == YieldActionMigrateToPeer && c.targetPeerID != "" && peerID != c.targetPeerID {
			return c.reconcileYieldTargetLocked(peerID, now)
		}
		return YieldAction{
			Kind:           YieldActionNone,
			State:          c.state,
			ReasonCode:     c.reasonCode,
			TargetPeerID:   c.targetPeerID,
			TriggerProcess: c.triggerProcess,
			ObservedAt:     now,
		}

	case YieldStateCooldown:
		if pressure {
			// Pressure returned during cooldown -> re-enter yielding and reconcile peer availability.
			c.state = YieldStateYielding
			c.cooldownSince = time.Time{}
			c.pressureSince = time.Time{}
			c.reasonCode = reason
			if proc != "" {
				c.triggerProcess = proc
			}
			c.lastTransitionAt = now
			return c.reconcileYieldTargetLocked(peerID, now)
		}
		if now.Before(c.cooldownSince) {
			c.cooldownSince = now
		}
		if now.Sub(c.cooldownSince) < c.cfg.CooldownDuration {
			if c.activeAction == YieldActionMigrateToPeer && c.targetPeerID != "" && peerID != c.targetPeerID {
				return c.reconcileYieldTargetLocked(peerID, now)
			}
			return YieldAction{
				Kind:           YieldActionNone,
				State:          c.state,
				ReasonCode:     "cooldown_waiting",
				TargetPeerID:   c.targetPeerID,
				TriggerProcess: c.triggerProcess,
				ObservedAt:     now,
			}
		}
		// Cooldown completed cleanly -> resume local inference.
		c.state = YieldStateNormal
		c.activeAction = YieldActionNone
		c.reasonCode = "resumed_after_cooldown"
		c.targetPeerID = ""
		c.triggerProcess = ""
		c.cooldownSince = time.Time{}
		c.lastTransitionAt = now
		return YieldAction{
			Kind:       YieldActionResumeAfterCooldown,
			State:      c.state,
			ReasonCode: c.reasonCode,
			ObservedAt: now,
		}
	}

	return YieldAction{Kind: YieldActionNone, State: c.state, ReasonCode: c.reasonCode, ObservedAt: now}
}

func (c *GameModeYieldController) reconcileYieldTargetLocked(peerID string, now time.Time) YieldAction {
	switch {
	case c.activeAction == YieldActionPauseBackgroundModels && peerID != "":
		c.activeAction = YieldActionMigrateToPeer
		c.targetPeerID = peerID
		c.reasonCode = "peer_became_available_for_migration"
		c.lastTransitionAt = now
		return YieldAction{
			Kind:           YieldActionMigrateToPeer,
			State:          c.state,
			ReasonCode:     c.reasonCode,
			TargetPeerID:   peerID,
			TriggerProcess: c.triggerProcess,
			ObservedAt:     now,
		}
	case c.activeAction == YieldActionMigrateToPeer && peerID == "":
		c.activeAction = YieldActionPauseBackgroundModels
		c.targetPeerID = ""
		c.reasonCode = "migration_peer_unavailable_fallback_pause"
		c.lastTransitionAt = now
		return YieldAction{
			Kind:           YieldActionPauseBackgroundModels,
			State:          c.state,
			ReasonCode:     c.reasonCode,
			TargetPeerID:   "",
			TriggerProcess: c.triggerProcess,
			ObservedAt:     now,
		}
	case c.activeAction == YieldActionMigrateToPeer && peerID != c.targetPeerID:
		c.targetPeerID = peerID
		c.reasonCode = "migration_peer_changed"
		c.lastTransitionAt = now
		return YieldAction{
			Kind:           YieldActionMigrateToPeer,
			State:          c.state,
			ReasonCode:     c.reasonCode,
			TargetPeerID:   peerID,
			TriggerProcess: c.triggerProcess,
			ObservedAt:     now,
		}
	default:
		return YieldAction{
			Kind:           YieldActionNone,
			State:          c.state,
			ReasonCode:     c.reasonCode,
			TargetPeerID:   c.targetPeerID,
			TriggerProcess: c.triggerProcess,
			ObservedAt:     now,
		}
	}
}

// Status returns a snapshot of the controller's live state and cooldown remaining.
func (c *GameModeYieldController) Status() YieldStatus {
	c.mu.Lock()
	defer c.mu.Unlock()

	now := c.now()
	cooldownRemaining := 0
	if c.state == YieldStateCooldown && !c.cooldownSince.IsZero() {
		elapsed := now.Sub(c.cooldownSince)
		if elapsed < 0 {
			elapsed = 0
		}
		rem := c.cfg.CooldownDuration - elapsed
		if rem > 0 {
			cooldownRemaining = int(math.Ceil(rem.Seconds()))
		}
	}
	var lastTx *time.Time
	if !c.lastTransitionAt.IsZero() {
		t := c.lastTransitionAt
		lastTx = &t
	}
	return YieldStatus{
		Enabled:            c.enabled,
		State:              c.state,
		ActiveAction:       c.activeAction,
		ReasonCode:         c.reasonCode,
		TargetPeerID:       c.targetPeerID,
		TriggerProcess:     c.triggerProcess,
		CooldownRemainingS: cooldownRemaining,
		PressureActive:     c.state == YieldStateYielding || !c.pressureSince.IsZero(),
		LastTransitionAt:   lastTx,
	}
}

func (c *GameModeYieldController) detectPressure(snap wire.SystemTelemetrySnapshot, fg ForegroundContext) (bool, string) {
	// 1. Active thermal throttling immediately triggers yield protection.
	if isPeerThermallyUnhealthy(snap) {
		return true, "thermal_throttled"
	}

	// 2. Non-LLM GPU utilization surge (explicit counter or inferred when inference is idle/low).
	if fg.ExternalGPUUtilPct != nil && isFiniteNonNegative(*fg.ExternalGPUUtilPct) {
		threshold := c.cfg.ExternalGPUUtilThresholdPct
		if fg.IsFullscreen {
			threshold = c.cfg.FullscreenGPUUtilThresholdPct
		}
		if *fg.ExternalGPUUtilPct >= threshold {
			if fg.IsFullscreen {
				return true, "fullscreen_gpu_surge"
			}
			return true, "external_gpu_surge"
		}
	} else if snap.Hardware.Gpu.UtilPct != nil && isFiniteNonNegative(*snap.Hardware.Gpu.UtilPct) {
		llmQuiet := snap.Inference.ActiveRequestsCount == 0 &&
			isQuietRate(snap.Inference.DecodeTokS) &&
			isQuietRate(snap.Inference.PrefillTokS)
		if fg.IsFullscreen && *snap.Hardware.Gpu.UtilPct >= c.cfg.FullscreenGPUUtilThresholdPct {
			return true, "fullscreen_gpu_surge"
		}
		if llmQuiet && *snap.Hardware.Gpu.UtilPct >= c.cfg.ExternalGPUUtilThresholdPct {
			return true, "external_gpu_surge"
		}
	}

	// 3. VRAM / unified memory headroom drop driven by non-LLM apps.
	headroom := resolveMemoryHeadroom(snap.Hardware)
	externalMem := fg.ExternalVRAMBytes
	if !useDiscreteVRAMAccounting(snap.Hardware) || hasDiscreteGPUPoolProvenance(snap.Hardware.Memory) {
		externalMem = max(externalMem, snap.Hardware.Memory.ActiveAppsBytes)
	}
	if headroom.freeKnown && headroom.totalKnown && headroom.totalBytes > 0 && externalMem >= defaultExternalAppsShareBytesMin {
		freePct := (float64(headroom.freeBytes) / float64(headroom.totalBytes)) * 100.0
		if isFinite(freePct) && freePct <= c.cfg.LowHeadroomThresholdPct {
			return true, "vram_headroom_drop"
		}
	}

	return false, ""
}

func isQuietRate(v float64) bool {
	return !isFinite(v) || v < 1.0
}
