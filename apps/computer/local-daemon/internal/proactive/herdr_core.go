// Package proactive gates herdr-core proactive and mobile alert emissions on
// the Local Computer to suppress startup noise, short interactive commands,
// and rapid done-state toggle spam.
package proactive

import (
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

const (
	// DefaultStartupQuietWindow suppresses alerts immediately after boot or full
	// snapshot reset so reconnecting observers do not burst stale notifications.
	DefaultStartupQuietWindow = 20 * time.Second
	// DefaultWorkingGateDuration requires sustained work before a blocked alert
	// wakes the owner's phone, avoiding noise on quick interactive commands.
	DefaultWorkingGateDuration = 120 * time.Second
	// DefaultDoneCooldown rate-limits repeated done notifications per terminal.
	DefaultDoneCooldown = 60 * time.Second
)

// Gate suppression reasons returned by PhoneAlertGate.Allow.
const (
	GateReasonStartupQuietWindow = "startup_quiet_window"
	GateReasonWorkingGate        = "working_gate"
	GateReasonDoneCooldown       = "done_cooldown"
	GateReasonMuted              = "muted"
)

// PhoneAlertGateOptions configures PhoneAlertGate timings and clock injection.
type PhoneAlertGateOptions struct {
	Now                 func() time.Time
	StartupQuietWindow  time.Duration
	WorkingGateDuration time.Duration
	DoneCooldown        time.Duration
	IsMuted             func(address, workspace string) bool
}

type terminalGateState struct {
	workingSince    time.Time
	lastDoneAlertAt time.Time
	inBlocked       bool
	blockedAllowed  bool
	blockedReason   string
}

// PhoneAlertGate applies a 3-stage anti-spam filter (20s startup quiet window,
// 120s sustained working gate for blocked alerts, and 60s per-terminal done
// cooldown) to herdr-core proactive notifications.
type PhoneAlertGate struct {
	mu                  sync.Mutex
	now                 func() time.Time
	startupQuietWindow  time.Duration
	workingGateDuration time.Duration
	doneCooldown        time.Duration
	startedAt           time.Time
	isMuted             func(address, workspace string) bool
	terminals           map[string]*terminalGateState
}

// NewPhoneAlertGate creates a PhoneAlertGate initialized at the current clock time.
func NewPhoneAlertGate(opts PhoneAlertGateOptions) *PhoneAlertGate {
	clock := opts.Now
	if clock == nil {
		clock = time.Now
	}
	startupQuiet := opts.StartupQuietWindow
	if startupQuiet <= 0 {
		startupQuiet = DefaultStartupQuietWindow
	}
	workingGate := opts.WorkingGateDuration
	if workingGate <= 0 {
		workingGate = DefaultWorkingGateDuration
	}
	doneCooldown := opts.DoneCooldown
	if doneCooldown <= 0 {
		doneCooldown = DefaultDoneCooldown
	}
	return &PhoneAlertGate{
		now:                 clock,
		startupQuietWindow:  startupQuiet,
		workingGateDuration: workingGate,
		doneCooldown:        doneCooldown,
		startedAt:           clock(),
		isMuted:             opts.IsMuted,
		terminals:           make(map[string]*terminalGateState),
	}
}

// ResetSnapshot restarts the startup quiet window after a fresh snapshot or
// missed-event resync, prunes removed terminals, and seeds working start times
// for live terminals currently in the working state.
func (g *PhoneAlertGate) ResetSnapshot(terminals []herdrcore.Terminal) {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()
	g.startedAt = now
	next := make(map[string]*terminalGateState, len(terminals))
	for _, term := range terminals {
		address := strings.TrimSpace(term.Address)
		if address == "" || term.State != herdrcore.TerminalStateLive {
			continue
		}
		st := g.terminals[address]
		if st == nil {
			st = &terminalGateState{}
		}
		if term.Status != nil && term.Status.State == herdrcore.StatusWorking {
			st.inBlocked = false
			st.blockedAllowed = false
			st.blockedReason = ""
			if st.workingSince.IsZero() {
				if term.StatusMS != nil && *term.StatusMS > 0 {
					ts := time.UnixMilli(int64(*term.StatusMS))
					if !ts.After(now) {
						st.workingSince = ts
					} else {
						st.workingSince = now
					}
				} else {
					st.workingSince = now
				}
			}
		} else if term.Status != nil && term.Status.State == herdrcore.StatusBlocked {
			// A terminal already blocked at snapshot time has no new working
			// window; returning to working starts a fresh timer.
			st.workingSince = time.Time{}
			if !st.inBlocked {
				st.inBlocked = true
				st.blockedAllowed = false
				st.blockedReason = GateReasonStartupQuietWindow
			}
		} else {
			st.workingSince = time.Time{}
			st.inBlocked = false
			st.blockedAllowed = false
			st.blockedReason = ""
		}
		next[address] = st
	}
	g.terminals = next
}

// ObserveStatus updates the tracked working start timestamp for address.
func (g *PhoneAlertGate) ObserveStatus(address, state string) {
	if g == nil {
		return
	}
	address = strings.TrimSpace(address)
	if address == "" {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.observeStatusLocked(address, state, g.now())
}

func (g *PhoneAlertGate) observeStatusLocked(address, state string, now time.Time) {
	st := g.ensureStateLocked(address)
	switch state {
	case herdrcore.StatusWorking:
		if st.inBlocked || st.workingSince.IsZero() {
			st.workingSince = now
		}
		st.inBlocked = false
		st.blockedAllowed = false
		st.blockedReason = ""
	case herdrcore.StatusBlocked:
		// Latch blocked entry if not already evaluated by Allow so a later
		// return to working always starts a fresh workingSince timer.
		if !st.inBlocked {
			st.inBlocked = true
			if now.Sub(g.startedAt) < g.startupQuietWindow {
				st.blockedAllowed = false
				st.blockedReason = GateReasonStartupQuietWindow
			} else if st.workingSince.IsZero() || now.Sub(st.workingSince) < g.workingGateDuration {
				st.blockedAllowed = false
				st.blockedReason = GateReasonWorkingGate
			} else {
				st.blockedAllowed = true
				st.blockedReason = ""
			}
			st.workingSince = time.Time{}
		}
	case herdrcore.StatusIdle, herdrcore.StatusDone, herdrcore.StatusError, "":
		st.workingSince = time.Time{}
		st.inBlocked = false
		st.blockedAllowed = false
		st.blockedReason = ""
	}
}

func (g *PhoneAlertGate) allowBlockedLocked(st *terminalGateState, now time.Time) (bool, string) {
	// Keep the same decision throughout one continuous blocked hold; once
	// the terminal returns to working, observeStatusLocked starts a fresh timer.
	if st.inBlocked {
		return st.blockedAllowed, st.blockedReason
	}
	var allowed bool
	var reason string
	switch {
	case now.Sub(g.startedAt) < g.startupQuietWindow:
		allowed = false
		reason = GateReasonStartupQuietWindow
	case st.workingSince.IsZero() || now.Sub(st.workingSince) < g.workingGateDuration:
		allowed = false
		reason = GateReasonWorkingGate
	default:
		allowed = true
		reason = ""
	}
	st.inBlocked = true
	st.blockedAllowed = allowed
	st.blockedReason = reason
	st.workingSince = time.Time{}
	return allowed, reason
}

func (g *PhoneAlertGate) ensureStateLocked(address string) *terminalGateState {
	st := g.terminals[address]
	if st == nil {
		st = &terminalGateState{}
		g.terminals[address] = st
	}
	return st
}

// Allow evaluates whether a herdr-core Event should be emitted to proactive
// and mobile notification sinks. Lightweight terminal_changed updates always
// pass through while updating tracked working state.
func (g *PhoneAlertGate) Allow(event herdrcore.Event) (bool, string) {
	if g == nil {
		return true, ""
	}
	address := strings.TrimSpace(event.Address)
	workspace := ""
	if event.Labels != nil {
		if ws := strings.TrimSpace(event.Labels["herdr.space"]); ws != "" {
			workspace = ws
		} else if room := strings.TrimSpace(event.Labels["linger.room"]); room != "" {
			workspace = room
		}
	}
	if workspace == "" {
		workspace = strings.TrimSpace(event.Cwd)
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()

	if g.isMuted != nil && address != "" && g.isMuted(address, workspace) {
		if event.Status != nil {
			g.observeStatusLocked(address, event.Status.State, now)
		}
		if event.Kind != herdrcore.EventTerminalChanged ||
			(event.Status != nil && strings.EqualFold(strings.TrimSpace(event.Status.State), herdrcore.StatusBlocked)) {
			return false, GateReasonMuted
		}
		return true, ""
	}

	if event.Kind == herdrcore.EventTerminalChanged {
		isBlocked := event.Status != nil && strings.EqualFold(strings.TrimSpace(event.Status.State), herdrcore.StatusBlocked)
		if !isBlocked {
			if address != "" {
				if event.Status != nil {
					g.observeStatusLocked(address, event.Status.State, now)
				} else {
					delete(g.terminals, address)
				}
			}
			return true, ""
		}
		// A terminal_changed carrying status=blocked can enter the mobile blocked
		// push sink in TeamHub; gate it identically to agent_blocked.
		if address == "" {
			if now.Sub(g.startedAt) < g.startupQuietWindow {
				return false, GateReasonStartupQuietWindow
			}
			return true, ""
		}
		st := g.ensureStateLocked(address)
		return g.allowBlockedLocked(st, now)
	}

	if event.Kind == herdrcore.EventBlocked {
		if address == "" {
			if now.Sub(g.startedAt) < g.startupQuietWindow {
				return false, GateReasonStartupQuietWindow
			}
			return true, ""
		}
		st := g.ensureStateLocked(address)
		return g.allowBlockedLocked(st, now)
	}

	if now.Sub(g.startedAt) < g.startupQuietWindow {
		if address != "" && event.Status != nil {
			g.observeStatusLocked(address, event.Status.State, now)
		}
		return false, GateReasonStartupQuietWindow
	}

	if address == "" {
		return true, ""
	}
	st := g.ensureStateLocked(address)

	switch event.Kind {
	case herdrcore.EventFinished:
		st.workingSince = time.Time{}
		st.inBlocked = false
		st.blockedAllowed = false
		st.blockedReason = ""
		if !st.lastDoneAlertAt.IsZero() && now.Sub(st.lastDoneAlertAt) < g.doneCooldown {
			return false, GateReasonDoneCooldown
		}
		st.lastDoneAlertAt = now
		return true, ""
	case herdrcore.EventError:
		st.workingSince = time.Time{}
		st.inBlocked = false
		st.blockedAllowed = false
		st.blockedReason = ""
		return true, ""
	default:
		return true, ""
	}
}

// Remove deletes per-terminal gate state for a closed or removed terminal.
func (g *PhoneAlertGate) Remove(address string) {
	if g == nil {
		return
	}
	address = strings.TrimSpace(address)
	if address == "" {
		return
	}
	g.mu.Lock()
	delete(g.terminals, address)
	g.mu.Unlock()
}

// Prune removes any tracked terminal not present in liveAddresses.
func (g *PhoneAlertGate) Prune(liveAddresses map[string]struct{}) {
	if g == nil {
		return
	}
	g.mu.Lock()
	for address := range g.terminals {
		if _, alive := liveAddresses[address]; !alive {
			delete(g.terminals, address)
		}
	}
	g.mu.Unlock()
}

// TrackedCount returns the number of terminals currently tracked by the gate.
func (g *PhoneAlertGate) TrackedCount() int {
	if g == nil {
		return 0
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.terminals)
}
