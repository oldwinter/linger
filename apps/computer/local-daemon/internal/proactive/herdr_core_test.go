package proactive

import (
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

func TestPhoneAlertGateThreeStagesAndCleanup(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	gate := NewPhoneAlertGate(PhoneAlertGateOptions{Now: clock})

	// Stage 1: 20s startup quiet window suppresses proactive alerts.
	if ok, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventError,
		Address: "t1",
		Status:  &herdrcore.Status{State: herdrcore.StatusError},
	}); ok || reason != GateReasonStartupQuietWindow {
		t.Fatalf("expected startup_quiet_window at t+0s, got ok=%v reason=%q", ok, reason)
	}

	// Lightweight terminal_changed passes through and records working start time.
	if ok, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventTerminalChanged,
		Address: "t1",
		Status:  &herdrcore.Status{State: herdrcore.StatusWorking},
	}); !ok || reason != "" {
		t.Fatalf("expected terminal_changed to pass through, got ok=%v reason=%q", ok, reason)
	}

	advance(19 * time.Second)
	if ok, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventFinished,
		Address: "t1",
		Status:  &herdrcore.Status{State: herdrcore.StatusDone},
	}); ok || reason != GateReasonStartupQuietWindow {
		t.Fatalf("expected startup_quiet_window at t+19s, got ok=%v reason=%q", ok, reason)
	}

	// Stage 2: 120s working gate for blocked alerts.
	advance(2 * time.Second) // t+21s (past startup quiet, but only 21s of work).
	gate.ObserveStatus("t2", herdrcore.StatusWorking)
	advance(60 * time.Second) // t2 working 60s (< 120s).
	if ok, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventBlocked,
		Address: "t2",
		Status:  &herdrcore.Status{State: herdrcore.StatusBlocked},
	}); ok || reason != GateReasonWorkingGate {
		t.Fatalf("expected working_gate at 60s of work, got ok=%v reason=%q", ok, reason)
	}

	// Staying in the same blocked hold for 60s more must preserve the suppressed decision.
	advance(60 * time.Second)
	if ok, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventBlocked,
		Address: "t2",
		Status:  &herdrcore.Status{State: herdrcore.StatusBlocked},
	}); ok || reason != GateReasonWorkingGate {
		t.Fatalf("expected latched working_gate while still blocked, got ok=%v reason=%q", ok, reason)
	}

	// Returning to working starts a fresh timer: 120s of sustained work allows blocked.
	gate.ObserveStatus("t2", herdrcore.StatusWorking)
	advance(120 * time.Second)
	if ok, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventBlocked,
		Address: "t2",
		Status:  &herdrcore.Status{State: herdrcore.StatusBlocked},
	}); !ok || reason != "" {
		t.Fatalf("expected blocked allowed after 120s continuous work, got ok=%v reason=%q", ok, reason)
	}

	// Stage 3: 60s done cooldown per terminal.
	if ok, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventFinished,
		Address: "t2",
		Status:  &herdrcore.Status{State: herdrcore.StatusDone},
	}); !ok || reason != "" {
		t.Fatalf("expected first done allowed, got ok=%v reason=%q", ok, reason)
	}

	advance(30 * time.Second)
	if ok, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventFinished,
		Address: "t2",
		Status:  &herdrcore.Status{State: herdrcore.StatusDone},
	}); ok || reason != GateReasonDoneCooldown {
		t.Fatalf("expected done_cooldown at +30s, got ok=%v reason=%q", ok, reason)
	}

	// Independent terminal t3 is not blocked by t2's done cooldown.
	if ok, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventFinished,
		Address: "t3",
		Status:  &herdrcore.Status{State: herdrcore.StatusDone},
	}); !ok || reason != "" {
		t.Fatalf("expected t3 done allowed independently, got ok=%v reason=%q", ok, reason)
	}

	advance(31 * time.Second) // +61s since t2's first done alert.
	if ok, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventFinished,
		Address: "t2",
		Status:  &herdrcore.Status{State: herdrcore.StatusDone},
	}); !ok || reason != "" {
		t.Fatalf("expected t2 done allowed after 60s cooldown, got ok=%v reason=%q", ok, reason)
	}

	// ResetSnapshot restarts the 20s startup quiet window and prunes dead terminals.
	workingStartMS := uint64(clock().Add(-150 * time.Second).UnixMilli())
	gate.ResetSnapshot([]herdrcore.Terminal{
		{
			Address:  "t4",
			State:    herdrcore.TerminalStateLive,
			Status:   &herdrcore.Status{State: herdrcore.StatusWorking},
			StatusMS: &workingStartMS,
		},
		{
			Address:  "t4b",
			State:    herdrcore.TerminalStateLive,
			Status:   &herdrcore.Status{State: herdrcore.StatusWorking},
			StatusMS: &workingStartMS,
		},
	})
	if got := gate.TrackedCount(); got != 2 {
		t.Fatalf("TrackedCount after ResetSnapshot = %d, want 2", got)
	}
	if ok, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventBlocked,
		Address: "t4",
		Status:  &herdrcore.Status{State: herdrcore.StatusBlocked},
	}); ok || reason != GateReasonStartupQuietWindow {
		t.Fatalf("expected startup_quiet_window immediately after ResetSnapshot, got ok=%v reason=%q", ok, reason)
	}
	advance(21 * time.Second)
	// t4b enters blocked AFTER the quiet window with seeded 150s working time -> allowed.
	if ok, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventBlocked,
		Address: "t4b",
		Status:  &herdrcore.Status{State: herdrcore.StatusBlocked},
	}); !ok || reason != "" {
		t.Fatalf("expected t4b blocked allowed after snapshot quiet window with seeded working time, got ok=%v reason=%q", ok, reason)
	}

	// Remove and Prune prevent unbounded memory growth.
	gate.Remove("t4")
	gate.Remove("t4b")
	if got := gate.TrackedCount(); got != 0 {
		t.Fatalf("TrackedCount after Remove = %d, want 0", got)
	}
	gate.ObserveStatus("t5", herdrcore.StatusWorking)
	gate.ObserveStatus("t6", herdrcore.StatusWorking)
	gate.Prune(map[string]struct{}{"t6": {}})
	if got := gate.TrackedCount(); got != 1 {
		t.Fatalf("TrackedCount after Prune = %d, want 1", got)
	}
}

func TestPhoneAlertGateGatesTerminalChangedBlockedConsistently(t *testing.T) {
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	gate := NewPhoneAlertGate(PhoneAlertGateOptions{Now: func() time.Time { return now }})

	blockedChanged := herdrcore.Event{
		Kind:    herdrcore.EventTerminalChanged,
		Address: "t1",
		Status:  &herdrcore.Status{State: herdrcore.StatusBlocked},
	}

	// Suppressed during 20s startup quiet window.
	if allowed, reason := gate.Allow(blockedChanged); allowed || reason != GateReasonStartupQuietWindow {
		t.Fatalf("terminal_changed(blocked) must respect startup quiet window, got allowed=%v reason=%q", allowed, reason)
	}

	// Past startup quiet window, suppressed when working < 120s.
	now = now.Add(25 * time.Second)
	_, _ = gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventTerminalChanged,
		Address: "t1",
		Status:  &herdrcore.Status{State: herdrcore.StatusWorking},
	})
	now = now.Add(5 * time.Second)
	if allowed, reason := gate.Allow(blockedChanged); allowed || reason != GateReasonWorkingGate {
		t.Fatalf("terminal_changed(blocked) must respect 120s working gate, got allowed=%v reason=%q", allowed, reason)
	}

	// P2-1: Staying blocked for 121s, resuming working for 5s, and blocking again
	// MUST NOT carry over the prior workingSince timestamp from before the blocked turn.
	now = now.Add(121 * time.Second)
	if allowed, reason := gate.Allow(blockedChanged); allowed || reason != GateReasonWorkingGate {
		t.Fatalf("same blocked hold must stay suppressed even after 121s, got allowed=%v reason=%q", allowed, reason)
	}
	_, _ = gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventTerminalChanged,
		Address: "t1",
		Status:  &herdrcore.Status{State: herdrcore.StatusWorking},
	})
	now = now.Add(5 * time.Second)
	if allowed, reason := gate.Allow(blockedChanged); allowed || reason != GateReasonWorkingGate {
		t.Fatalf("second 5s working turn after 121s blocked hold must still be suppressed, got allowed=%v reason=%q", allowed, reason)
	}

	// Returning to working and working continuously for 120s allows blocked.
	_, _ = gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventTerminalChanged,
		Address: "t1",
		Status:  &herdrcore.Status{State: herdrcore.StatusWorking},
	})
	now = now.Add(120 * time.Second)
	if allowed, reason := gate.Allow(blockedChanged); !allowed || reason != "" {
		t.Fatalf("terminal_changed(blocked) should be allowed after 120s continuous working, got allowed=%v reason=%q", allowed, reason)
	}
}

func TestPhoneAlertGateConcurrentRace(t *testing.T) {
	var clockMu sync.Mutex
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	gate := NewPhoneAlertGate(PhoneAlertGateOptions{
		Now: func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return now
		},
	})
	clockMu.Lock()
	now = now.Add(3 * time.Minute)
	clockMu.Unlock()

	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			addr := fmt.Sprintf("t%d", id)
			for step := 0; step < 50; step++ {
				gate.ObserveStatus(addr, herdrcore.StatusWorking)
				_, _ = gate.Allow(herdrcore.Event{
					Kind:    herdrcore.EventBlocked,
					Address: addr,
					Status:  &herdrcore.Status{State: herdrcore.StatusBlocked},
				})
				_, _ = gate.Allow(herdrcore.Event{
					Kind:    herdrcore.EventFinished,
					Address: addr,
					Status:  &herdrcore.Status{State: herdrcore.StatusDone},
				})
				if step%10 == 0 {
					gate.Remove(addr)
				}
			}
		}(i)
	}
	wg.Wait()
	gate.Prune(map[string]struct{}{})
	if got := gate.TrackedCount(); got != 0 {
		t.Fatalf("expected 0 tracked terminals after prune, got %d", got)
	}
}

func TestPhoneAlertGateSuppressesMutedPaneAndWorkspace(t *testing.T) {
	now := time.Date(2026, 12, 25, 15, 0, 0, 0, time.UTC)
	gate := NewPhoneAlertGate(PhoneAlertGateOptions{
		Now: func() time.Time { return now },
		IsMuted: func(address, workspace string) bool {
			return address == "t-muted" || workspace == "ws-quiet"
		},
	})
	now = now.Add(5 * time.Minute)
	gate.ObserveStatus("t-muted", herdrcore.StatusWorking)
	gate.ObserveStatus("t-ws", herdrcore.StatusWorking)
	gate.ObserveStatus("t-live", herdrcore.StatusWorking)
	now = now.Add(3 * time.Minute)

	if allowed, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventBlocked,
		Address: "t-muted",
		Status:  &herdrcore.Status{State: herdrcore.StatusBlocked},
	}); allowed || reason != GateReasonMuted {
		t.Fatalf("expected muted pane suppressed with reason=muted, got allowed=%v reason=%q", allowed, reason)
	}

	if allowed, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventBlocked,
		Address: "t-ws",
		Labels:  map[string]string{"herdr.space": "ws-quiet"},
		Status:  &herdrcore.Status{State: herdrcore.StatusBlocked},
	}); allowed || reason != GateReasonMuted {
		t.Fatalf("expected muted workspace suppressed with reason=muted, got allowed=%v reason=%q", allowed, reason)
	}

	// Non-blocked terminal_changed still flows through so TeamHub never loses state.
	if allowed, _ := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventTerminalChanged,
		Address: "t-muted",
		Status:  &herdrcore.Status{State: herdrcore.StatusIdle},
	}); !allowed {
		t.Fatal("expected non-blocked terminal_changed on muted pane to pass through")
	}

	if allowed, reason := gate.Allow(herdrcore.Event{
		Kind:    herdrcore.EventBlocked,
		Address: "t-live",
		Status:  &herdrcore.Status{State: herdrcore.StatusBlocked},
	}); !allowed || reason != "" {
		t.Fatalf("expected unmuted pane allowed, got allowed=%v reason=%q", allowed, reason)
	}
}
