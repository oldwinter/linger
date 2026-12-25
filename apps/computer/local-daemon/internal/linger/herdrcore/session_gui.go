package herdrcore

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// DefaultSessionRepairCooldown is the minimum interval between explicit
// macOS Aqua session repair executions to prevent restart storms.
const DefaultSessionRepairCooldown = 60 * time.Second

// Structured sentinel errors for explicit session repair refusals.
var (
	// ErrNonGUISession indicates the current host daemon process is not running
	// inside a macOS Aqua GUI login session (for example headless SSH).
	ErrNonGUISession = errors.New("current host session is not an Aqua GUI login session")
	// ErrSessionRepairCooldown indicates a repair already ran within the cooldown window.
	ErrSessionRepairCooldown = errors.New("session repair cooldown is active")
)

// LoginSessionStatus describes whether herdr-core is attached to a macOS Aqua
// GUI login session and how many retired SSH holders still host live terminals.
type LoginSessionStatus struct {
	GUI               bool   `json:"gui"`
	ManagerName       string `json:"manager_name"`
	RetiredSSHHolders int    `json:"retired_ssh_holders"`
}

// SessionRepairResult is the structured result of an explicit user-triggered
// POST .../herdr-core/session/repair invocation.
type SessionRepairResult struct {
	Repaired         bool               `json:"repaired"`
	AlreadyHealthy   bool               `json:"already_healthy,omitempty"`
	HandedOffHolders int                `json:"handed_off_holders,omitempty"`
	Reason           string             `json:"reason,omitempty"`
	Message          string             `json:"message,omitempty"`
	LoginSession     LoginSessionStatus `json:"login_session"`
}

// SessionClient is the minimal herdr-core client surface used for login
// session inspection and explicit user-triggered repair.
type SessionClient interface {
	Hello(ctx context.Context, params HelloParams) (HelloResult, error)
	ServerStatus(ctx context.Context) (StatusResult, error)
	Call(ctx context.Context, method string, params, result any) error
}

// SessionProbeResult combines the public LoginSessionStatus with internal
// host manager metadata and retired holder PIDs needed for explicit repair.
type SessionProbeResult struct {
	Status           LoginSessionStatus
	HostManagerName  string
	HostIsGUI        bool
	RetiredHolderPID []uint32
}

// SessionRepairOps allows tests to inject macOS launchctl, restart, and
// retired-holder handoff operations deterministically.
type SessionRepairOps struct {
	Detect  func(ctx context.Context, client SessionClient) (SessionProbeResult, error)
	Restart func(ctx context.Context, client SessionClient) error
	Handoff func(ctx context.Context, pids []uint32) (int, error)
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
	mu           sync.Mutex
	now          func() time.Time
	cooldown     time.Duration
	ops          SessionRepairOps
	inFlight     *repairFlight
	lastRepairAt time.Time
}

// NewSessionRepairer creates a SessionRepairer with default platform operations.
func NewSessionRepairer(now func() time.Time, cooldown time.Duration, ops SessionRepairOps) *SessionRepairer {
	if now == nil {
		now = time.Now
	}
	if cooldown <= 0 {
		cooldown = DefaultSessionRepairCooldown
	}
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
	return &SessionRepairer{
		now:      now,
		cooldown: cooldown,
		ops:      ops,
	}
}

// Detect inspects the current login session state without mutating herdr-core.
func (r *SessionRepairer) Detect(ctx context.Context, client SessionClient) (*LoginSessionStatus, error) {
	if !sessionRepairSupportedPlatform() && r.ops.Detect == nil {
		return nil, nil
	}
	probe, err := r.ops.Detect(ctx, client)
	if err != nil {
		return nil, err
	}
	if probe.Status.ManagerName == "" && !probe.Status.GUI && probe.Status.RetiredSSHHolders == 0 && !sessionRepairSupportedPlatform() {
		return nil, nil
	}
	status := probe.Status
	return &status, nil
}

// Repair executes an explicit user-triggered login session repair.
// Concurrent calls share the in-flight repair (singleflight); repeated calls
// within 60 seconds of a completed repair return ErrSessionRepairCooldown.
func (r *SessionRepairer) Repair(ctx context.Context, client SessionClient) (SessionRepairResult, error) {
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

	result, err := r.executeRepair(ctx, client)

	r.mu.Lock()
	if err == nil && result.Repaired {
		r.lastRepairAt = r.now()
	}
	flight.result = result
	flight.err = err
	close(flight.done)
	r.inFlight = nil
	r.mu.Unlock()

	return result, err
}

func (r *SessionRepairer) executeRepair(ctx context.Context, client SessionClient) (SessionRepairResult, error) {
	before, err := r.ops.Detect(ctx, client)
	if err != nil {
		return SessionRepairResult{}, err
	}
	if !before.HostIsGUI {
		manager := before.HostManagerName
		if manager == "" {
			manager = "Background"
		}
		return SessionRepairResult{
			Repaired:     false,
			Reason:       "non_gui_session",
			Message:      fmt.Sprintf("Refusing repair: host session manager is %q (not Aqua GUI). Run from a macOS desktop login session.", manager),
			LoginSession: before.Status,
		}, ErrNonGUISession
	}
	if before.Status.GUI && before.Status.RetiredSSHHolders == 0 {
		return SessionRepairResult{
			Repaired:       false,
			AlreadyHealthy: true,
			Message:        "herdr-core is already running in an Aqua GUI login session with no retired SSH holders.",
			LoginSession:   before.Status,
		}, nil
	}

	if !before.Status.GUI {
		if err := r.ops.Restart(ctx, client); err != nil {
			return SessionRepairResult{
				Repaired:     false,
				Reason:       "restart_failed",
				Message:      fmt.Sprintf("Failed to restart herdr-core into Aqua session: %v", err),
				LoginSession: before.Status,
			}, err
		}
	}

	handedOff := 0
	if len(before.RetiredHolderPID) > 0 {
		count, handoffErr := r.ops.Handoff(ctx, before.RetiredHolderPID)
		handedOff = count
		if handoffErr != nil {
			return SessionRepairResult{
				Repaired:         !before.Status.GUI,
				HandedOffHolders: handedOff,
				Reason:           "handoff_partial",
				Message:          fmt.Sprintf("Retired SSH holder handoff encountered an error: %v", handoffErr),
				LoginSession:     before.Status,
			}, handoffErr
		}
	}

	after, afterErr := r.ops.Detect(ctx, client)
	finalStatus := before.Status
	if afterErr == nil {
		finalStatus = after.Status
	} else {
		finalStatus.GUI = true
		if finalStatus.ManagerName == "" || strings.EqualFold(finalStatus.ManagerName, "Background") {
			finalStatus.ManagerName = "Aqua"
		}
		if handedOff >= finalStatus.RetiredSSHHolders {
			finalStatus.RetiredSSHHolders = 0
		} else {
			finalStatus.RetiredSSHHolders -= handedOff
		}
	}

	return SessionRepairResult{
		Repaired:         true,
		HandedOffHolders: handedOff,
		Message:          "Repaired herdr-core into the Aqua GUI login session.",
		LoginSession:     finalStatus,
	}, nil
}

// collectRetiredHolderPIDs identifies non-current PTY holders that still own
// live terminals, plus the current holder when the core itself is running in a
// non-GUI session so its terminals are handed off after restart.
func collectRetiredHolderPIDs(coreGUI bool, status StatusResult) []uint32 {
	seen := make(map[uint32]struct{})
	var pids []uint32
	addPID := func(pid uint32) {
		if pid <= 1 {
			return
		}
		if _, exists := seen[pid]; exists {
			return
		}
		seen[pid] = struct{}{}
		pids = append(pids, pid)
	}
	for _, holder := range status.Holders {
		if holder.Terminals == 0 {
			continue
		}
		if !holder.Current || !coreGUI {
			addPID(holder.PID)
		}
	}
	if !coreGUI && status.Holder != nil && status.Holder.Terminals > 0 {
		addPID(status.Holder.PID)
	}
	return pids
}
