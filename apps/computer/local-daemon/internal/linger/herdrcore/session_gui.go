package herdrcore

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"
)

// DefaultSessionRepairCooldown is the minimum interval between explicit
// macOS Aqua session repair executions to prevent restart storms.
const DefaultSessionRepairCooldown = 60 * time.Second

const (
	defaultRepairVerifyAttempts = 32
	defaultRepairVerifyInterval = 250 * time.Millisecond
)

// Structured sentinel errors for explicit session repair refusals.
var (
	// ErrNonGUISession indicates the current host daemon process is not running
	// inside a macOS Aqua GUI login session (for example headless SSH).
	ErrNonGUISession = errors.New("current host session is not an Aqua GUI login session")
	// ErrSessionRepairCooldown indicates a repair attempt already ran within the cooldown window.
	ErrSessionRepairCooldown = errors.New("session repair cooldown is active")
	// ErrSessionRepairUnsupported indicates login session repair is not supported on this OS.
	ErrSessionRepairUnsupported = errors.New("herdr-core login session repair is only supported on macOS")
)

// LoginSessionStatus describes whether herdr-core is attached to a macOS Aqua
// GUI login session and how many retired SSH holders still host live terminals.
type LoginSessionStatus struct {
	GUI               bool   `json:"gui"`
	ManagerName       string `json:"manager_name"`
	RetiredSSHHolders int    `json:"retired_ssh_holders"`
}

// RetiredHolderTarget captures the identity of a retired PTY holder so handoff
// verifies PID bounds, process ownership, instance identity, and start time
// across restarts instead of signaling a bare PID blindly.
type RetiredHolderTarget struct {
	PID           uint32
	Instance      string
	Terminals     uint
	UID           uint32
	HasUID        bool
	StartTimeSec  int64
	StartTimeUsec int32
	HasStartTime  bool
}

// SessionRepairResult is the structured result of an explicit user-triggered
// POST .../herdr-core/session/repair invocation.
type SessionRepairResult struct {
	Repaired         bool                `json:"repaired"`
	AlreadyHealthy   bool                `json:"already_healthy,omitempty"`
	HandedOffHolders int                 `json:"handed_off_holders,omitempty"`
	Reason           string              `json:"reason,omitempty"`
	Message          string              `json:"message,omitempty"`
	LoginSession     *LoginSessionStatus `json:"login_session,omitempty"`
}

// SessionClient is the minimal herdr-core client surface used for login
// session inspection and explicit user-triggered repair.
type SessionClient interface {
	Hello(ctx context.Context, params HelloParams) (HelloResult, error)
	ServerStatus(ctx context.Context) (StatusResult, error)
	Call(ctx context.Context, method string, params, result any) error
}

// SessionProbeResult combines the public LoginSessionStatus with internal
// host manager metadata, core confirmation state, and retired holder identities.
type SessionProbeResult struct {
	Status          LoginSessionStatus
	HostManagerName string
	HostIsGUI       bool
	// CoreConfirmed is true only when herdr-core itself explicitly reported
	// hello.login_session.gui and server.status succeeded.
	CoreConfirmed bool
	// HoldersUnconfirmed is true when server.status omitted the authoritative
	// holders inventory array (for example returning only {"live": 1}).
	HoldersUnconfirmed bool
	LiveTerminals      uint
	RetiredHolders     []RetiredHolderTarget
}

// SessionRepairOps allows tests to inject macOS launchctl, restart,
// retired-holder handoff, and post-repair verification timing deterministically.
type SessionRepairOps struct {
	Detect         func(ctx context.Context, client SessionClient) (SessionProbeResult, error)
	Restart        func(ctx context.Context, client SessionClient) error
	Handoff        func(ctx context.Context, targets []RetiredHolderTarget) (int, error)
	VerifyAttempts int
	VerifyInterval time.Duration
}

type repairFlight struct {
	done   chan struct{}
	result SessionRepairResult
	err    error
}

// SessionRepairer coordinates explicit user-triggered macOS Aqua login session
// repair with singleflight deduplication and a 60-second cooldown.
// It NEVER runs automatically; callers must invoke Repair explicitly.
type SessionRepairer struct {
	mu             sync.Mutex
	now            func() time.Time
	cooldown       time.Duration
	supported      bool
	ops            SessionRepairOps
	verifyAttempts int
	verifyInterval time.Duration
	inFlight       *repairFlight
	lastRepairAt   time.Time
}

// NewSessionRepairer creates a SessionRepairer with default platform operations.
func NewSessionRepairer(now func() time.Time, cooldown time.Duration, ops SessionRepairOps) *SessionRepairer {
	if now == nil {
		now = time.Now
	}
	if cooldown <= 0 {
		cooldown = DefaultSessionRepairCooldown
	}
	customDetect := ops.Detect != nil
	defaults := defaultSessionRepairOps()
	if ops.Detect == nil {
		ops.Detect = defaults.Detect
	}
	if ops.Restart == nil {
		ops.Restart = defaults.Restart
	}
	if ops.Handoff == nil {
		ops.Handoff = defaults.Handoff
	}
	attempts := ops.VerifyAttempts
	if attempts <= 0 {
		attempts = defaultRepairVerifyAttempts
	}
	interval := ops.VerifyInterval
	if interval < 0 {
		interval = 0
	} else if interval == 0 && !customDetect {
		interval = defaultRepairVerifyInterval
	}
	return &SessionRepairer{
		now:            now,
		cooldown:       cooldown,
		supported:      sessionRepairSupportedPlatform() || customDetect,
		ops:            ops,
		verifyAttempts: attempts,
		verifyInterval: interval,
	}
}

// Detect inspects the current login session state without mutating herdr-core.
// Returns nil on non-macOS platforms or when herdr-core did not confirm session
// metadata so callers omit login_session rather than fabricating host state.
func (r *SessionRepairer) Detect(ctx context.Context, client SessionClient) (*LoginSessionStatus, error) {
	if !r.supported || r.ops.Detect == nil {
		return nil, nil
	}
	probe, err := r.ops.Detect(ctx, client)
	if err != nil {
		return nil, err
	}
	if !probe.CoreConfirmed {
		return nil, nil
	}
	status := probe.Status
	return &status, nil
}

// Repair executes an explicit user-triggered login session repair.
// Concurrent calls share the in-flight repair (singleflight); any attempt that
// triggers a restart or handoff mutation starts the 60-second cooldown even if
// post-repair verification or handoff partially fails.
func (r *SessionRepairer) Repair(ctx context.Context, client SessionClient) (SessionRepairResult, error) {
	if !r.supported || r.ops.Detect == nil {
		return SessionRepairResult{
			Repaired: false,
			Reason:   "unsupported_platform",
			Message:  ErrSessionRepairUnsupported.Error(),
		}, ErrSessionRepairUnsupported
	}

	r.mu.Lock()
	if flight := r.inFlight; flight != nil {
		r.mu.Unlock()
		select {
		case <-flight.done:
			return flight.result, flight.err
		case <-ctx.Done():
			return SessionRepairResult{}, ctx.Err()
		}
	}
	now := r.now()
	if !r.lastRepairAt.IsZero() && now.Sub(r.lastRepairAt) < r.cooldown {
		remaining := r.cooldown - now.Sub(r.lastRepairAt)
		r.mu.Unlock()
		return SessionRepairResult{
			Repaired: false,
			Reason:   "cooldown",
			Message:  fmt.Sprintf("Session repair cooldown active; retry in %ds.", max(1, int(remaining.Seconds()+0.999))),
		}, ErrSessionRepairCooldown
	}
	flight := &repairFlight{done: make(chan struct{})}
	r.inFlight = flight
	r.mu.Unlock()

	result, mutated, err := r.executeRepair(ctx, client)

	r.mu.Lock()
	if mutated {
		r.lastRepairAt = r.now()
	}
	flight.result = result
	flight.err = err
	close(flight.done)
	r.inFlight = nil
	r.mu.Unlock()

	return result, err
}

func (r *SessionRepairer) executeRepair(ctx context.Context, client SessionClient) (SessionRepairResult, bool, error) {
	before, err := r.ops.Detect(ctx, client)
	if err != nil {
		return SessionRepairResult{}, false, err
	}
	if !before.HostIsGUI {
		manager := before.HostManagerName
		if manager == "" {
			manager = "Background"
		}
		var statusPtr *LoginSessionStatus
		if before.CoreConfirmed {
			s := before.Status
			statusPtr = &s
		}
		return SessionRepairResult{
			Repaired:     false,
			Reason:       "non_gui_session",
			Message:      fmt.Sprintf("Refusing repair: host session manager is %q (not Aqua GUI). Run from a macOS desktop login session.", manager),
			LoginSession: statusPtr,
		}, false, ErrNonGUISession
	}
	if !before.CoreConfirmed || before.HoldersUnconfirmed {
		return SessionRepairResult{
			Repaired: false,
			Reason:   "unconfirmed_session",
			Message:  "Cannot confirm herdr-core login session and holder inventory; refusing to claim healthy or mutate state blindly.",
		}, false, nil
	}
	if before.Status.GUI && before.Status.RetiredSSHHolders == 0 {
		s := before.Status
		return SessionRepairResult{
			Repaired:       false,
			AlreadyHealthy: true,
			Message:        "herdr-core is already running in an Aqua GUI login session with no retired SSH holders.",
			LoginSession:   &s,
		}, false, nil
	}

	mutated := false
	restarted := false
	if !before.Status.GUI {
		mutated = true
		restarted = true
		if err := r.ops.Restart(ctx, client); err != nil {
			s := before.Status
			return SessionRepairResult{
				Repaired:     false,
				Reason:       "restart_failed",
				Message:      fmt.Sprintf("Failed to restart herdr-core into Aqua session: %v", err),
				LoginSession: &s,
			}, mutated, err
		}
	}

	// Re-probe after restart before deciding which retired holders still need
	// handoff so we never signal holders that already migrated or exited.
	currentProbe := before
	currentConfirmed := before.CoreConfirmed && !before.HoldersUnconfirmed
	if restarted {
		probe, ok := r.pollConfirm(ctx, client, func(p SessionProbeResult) bool {
			return p.CoreConfirmed && !p.HoldersUnconfirmed && p.Status.GUI
		})
		if !ok {
			if probe.CoreConfirmed && !probe.Status.GUI {
				s := probe.Status
				return SessionRepairResult{
					Repaired:     false,
					Reason:       "still_background",
					Message:      "Restart completed, but herdr-core still reports a non-GUI Background login session.",
					LoginSession: &s,
				}, mutated, nil
			}
			if probe.CoreConfirmed && probe.HoldersUnconfirmed {
				return SessionRepairResult{
					Repaired: false,
					Reason:   "verification_failed",
					Message:  "Restart completed, but herdr-core server.status omitted authoritative holder inventory; cannot confirm retired holders.",
				}, mutated, nil
			}
			return SessionRepairResult{
				Repaired: false,
				Reason:   "verification_failed",
				Message:  "Restart completed, but herdr-core did not confirm an Aqua GUI login session within the verification window.",
			}, mutated, nil
		}
		currentProbe = probe
		currentConfirmed = true
	}

	unverifiedPreRestartHolders := countUnverifiedRetiredHolders(before.RetiredHolders, before.Status.RetiredSSHHolders)

	var targetsToHandoff []RetiredHolderTarget
	if restarted {
		targetsToHandoff = matchRemainingRetiredHolders(before.RetiredHolders, currentProbe.RetiredHolders)
	} else {
		targetsToHandoff = filterVerifiedRetiredHolders(before.RetiredHolders)
	}

	handedOff := 0
	if len(targetsToHandoff) > 0 {
		mutated = true
		count, handoffErr := r.ops.Handoff(ctx, targetsToHandoff)
		handedOff = count
		if handoffErr != nil {
			var statusPtr *LoginSessionStatus
			if currentConfirmed {
				s := currentProbe.Status
				statusPtr = &s
			}
			return SessionRepairResult{
				Repaired:         false,
				HandedOffHolders: handedOff,
				Reason:           "handoff_partial",
				Message:          fmt.Sprintf("Retired SSH holder handoff encountered an error: %v", handoffErr),
				LoginSession:     statusPtr,
			}, mutated, handoffErr
		}
	}

	// Confirm final recovery from live core state with authoritative holder
	// inventory; never fabricate Aqua/0 holders.
	finalProbe := currentProbe
	if !currentConfirmed || currentProbe.HoldersUnconfirmed || !currentProbe.Status.GUI || currentProbe.Status.RetiredSSHHolders != 0 {
		finalProbe, _ = r.pollConfirm(ctx, client, func(p SessionProbeResult) bool {
			return p.CoreConfirmed && !p.HoldersUnconfirmed && p.Status.GUI && p.Status.RetiredSSHHolders == 0
		})
	}

	if !finalProbe.CoreConfirmed || finalProbe.HoldersUnconfirmed {
		return SessionRepairResult{
			Repaired:         false,
			HandedOffHolders: handedOff,
			Reason:           "verification_failed",
			Message:          "Could not confirm post-repair herdr-core login session and authoritative holder inventory.",
		}, mutated, nil
	}

	finalStatus := finalProbe.Status
	if !finalStatus.GUI {
		return SessionRepairResult{
			Repaired:         false,
			HandedOffHolders: handedOff,
			Reason:           "still_background",
			Message:          "herdr-core still reports a non-GUI Background login session after repair.",
			LoginSession:     &finalStatus,
		}, mutated, nil
	}
	if finalStatus.RetiredSSHHolders > 0 {
		return SessionRepairResult{
			Repaired:         false,
			HandedOffHolders: handedOff,
			Reason:           "holders_remaining",
			Message:          fmt.Sprintf("herdr-core is in Aqua, but %d retired SSH holder(s) still host active terminals.", finalStatus.RetiredSSHHolders),
			LoginSession:     &finalStatus,
		}, mutated, nil
	}
	if unverifiedPreRestartHolders > 0 {
		return SessionRepairResult{
			Repaired:         false,
			HandedOffHolders: handedOff,
			Reason:           "unverified_holders_skipped",
			Message:          fmt.Sprintf("herdr-core is in Aqua, but %d pre-restart retired SSH holder(s) lacked verified identity fingerprints and were skipped without signaling.", unverifiedPreRestartHolders),
			LoginSession:     &finalStatus,
		}, mutated, nil
	}

	return SessionRepairResult{
		Repaired:         true,
		HandedOffHolders: handedOff,
		Message:          "Repaired herdr-core into the Aqua GUI login session.",
		LoginSession:     &finalStatus,
	}, mutated, nil
}

func (r *SessionRepairer) pollConfirm(
	ctx context.Context,
	client SessionClient,
	ready func(SessionProbeResult) bool,
) (SessionProbeResult, bool) {
	var lastProbe SessionProbeResult
	for attempt := 0; attempt < r.verifyAttempts; attempt++ {
		if ctx.Err() != nil {
			return lastProbe, false
		}
		probe, err := r.ops.Detect(ctx, client)
		if err == nil {
			lastProbe = probe
			if ready(probe) {
				return probe, true
			}
		}
		if attempt+1 < r.verifyAttempts && r.verifyInterval > 0 {
			timer := time.NewTimer(r.verifyInterval)
			select {
			case <-ctx.Done():
				timer.Stop()
				return lastProbe, false
			case <-timer.C:
			}
		}
	}
	return lastProbe, false
}

// countUnverifiedRetiredHolders counts pre-restart retired/non-GUI holders that
// lack a verified continuity fingerprint (or were excluded before tracking) and
// therefore cannot be safely handed off across a restart.
func countUnverifiedRetiredHolders(targets []RetiredHolderTarget, reportedCount int) int {
	unverified := 0
	for _, target := range targets {
		if !target.HasStartTime {
			unverified++
		}
	}
	if reportedCount > len(targets) {
		unverified += reportedCount - len(targets)
	}
	return unverified
}

// filterVerifiedRetiredHolders keeps only retired holders that carry a
// pre-verified continuity fingerprint (start time) so uncertain targets never
// receive SIGHUP.
func filterVerifiedRetiredHolders(targets []RetiredHolderTarget) []RetiredHolderTarget {
	var verified []RetiredHolderTarget
	for _, target := range targets {
		if !target.HasStartTime {
			continue
		}
		verified = append(verified, target)
	}
	return verified
}

// matchRemainingRetiredHolders requires positive identity continuity across
// restart: only retired holders that existed BEFORE restart with a verified
// start-time fingerprint AND remain retired AFTER restart (with matching
// Instance ID and start time) are eligible for handoff. PIDs that appear only
// after restart or lack continuity fingerprints are strictly skipped.
func matchRemainingRetiredHolders(before, after []RetiredHolderTarget) []RetiredHolderTarget {
	if len(before) == 0 || len(after) == 0 {
		return nil
	}
	beforeByPID := make(map[uint32]RetiredHolderTarget, len(before))
	for _, target := range before {
		if !target.HasStartTime {
			continue
		}
		beforeByPID[target.PID] = target
	}
	if len(beforeByPID) == 0 {
		return nil
	}
	var matched []RetiredHolderTarget
	for _, current := range after {
		prev, ok := beforeByPID[current.PID]
		if !ok {
			continue
		}
		if (prev.Instance != "" || current.Instance != "") && prev.Instance != current.Instance {
			continue
		}
		if prev.HasUID && current.HasUID && prev.UID != current.UID {
			continue
		}
		if current.HasStartTime && (current.StartTimeSec != prev.StartTimeSec || current.StartTimeUsec != prev.StartTimeUsec) {
			continue
		}
		merged := current
		merged.StartTimeSec = prev.StartTimeSec
		merged.StartTimeUsec = prev.StartTimeUsec
		merged.HasStartTime = true
		if prev.HasUID {
			merged.UID = prev.UID
			merged.HasUID = true
		}
		matched = append(matched, merged)
	}
	return matched
}
