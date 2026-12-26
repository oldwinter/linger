package main

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

func TestIsLocalWorkingCodingAgent(t *testing.T) {
	base := herdrcore.Terminal{
		Address: "agent",
		Argv:    []string{"claude"},
		State:   herdrcore.TerminalStateLive,
		Status:  &herdrcore.Status{State: herdrcore.StatusWorking},
	}
	tests := []struct {
		name string
		term herdrcore.Terminal
		want bool
	}{
		{"local coding agent", base, true},
		{"explicit local machine", func() herdrcore.Terminal { t := base; t.Address = "local/agent"; return t }(), true},
		{"remote agent", func() herdrcore.Terminal { t := base; t.Address = "ssh/agent"; return t }(), false},
		{"vps agent", func() herdrcore.Terminal { t := base; t.Address = "vps/agent"; return t }(), false},
		{"empty address", func() herdrcore.Terminal { t := base; t.Address = ""; return t }(), false},
		{"malformed local address", func() herdrcore.Terminal { t := base; t.Address = "local/"; return t }(), false},
		{"blocked agent", func() herdrcore.Terminal {
			t := base
			t.Status = &herdrcore.Status{State: herdrcore.StatusBlocked}
			return t
		}(), false},
		{"plain shell", func() herdrcore.Terminal { t := base; t.Argv = []string{"zsh"}; return t }(), false},
		{"finished agent", func() herdrcore.Terminal { t := base; t.State = herdrcore.TerminalStateFinished; return t }(), false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := isLocalWorkingCodingAgent(test.term); got != test.want {
				t.Fatalf("isLocalWorkingCodingAgent() = %v, want %v", got, test.want)
			}
		})
	}
}

func TestIsLocalWorkingCodingAgentRejectsCachedUnhealthyPane(t *testing.T) {
	term := herdrcore.Terminal{
		Address: "builder-1",
		Argv:    []string{"claude"},
		State:   herdrcore.TerminalStateLive,
		Status:  &herdrcore.Status{State: herdrcore.StatusWorking},
		Health:  &herdrcore.PaneHealth{Kind: herdrcore.PaneHealthDisconnected},
	}
	if isLocalWorkingCodingAgent(term) {
		t.Fatal("disconnected cached pane must not hold the awake lock")
	}
}

func TestHerdrCoreAwakeTrackerNotifiesOnlyStateChanges(t *testing.T) {
	tracker := newHerdrCoreAwakeTracker()
	notifications := 0
	tracker.SetNotify(func() {
		notifications++
		tracker.Snapshot()
	})
	term := herdrcore.Terminal{
		Address: "local/agent",
		Argv:    []string{"codex"},
		State:   herdrcore.TerminalStateLive,
		Status:  &herdrcore.Status{State: herdrcore.StatusWorking},
	}
	tracker.ResetSnapshot([]herdrcore.Terminal{term})
	tracker.Upsert(term)
	if notifications != 1 {
		t.Fatalf("notifications after unchanged upsert = %d, want 1", notifications)
	}
	term.Status = &herdrcore.Status{State: herdrcore.StatusBlocked}
	tracker.Upsert(term)
	if notifications != 2 {
		t.Fatalf("notifications after working removal = %d, want 2", notifications)
	}
	ids, online := tracker.Snapshot()
	if !online || len(ids) != 0 {
		t.Fatalf("snapshot before reset = (%v, %v), want (online, empty)", ids, online)
	}
	tracker.Reset()
	_, online = tracker.Snapshot()
	if online {
		t.Fatal("tracker remained online after reset")
	}
}

func TestHerdrCoreAwakeTrackerKeepsWorkingBeyondBlockedEntriesAndResetsOffline(t *testing.T) {
	tracker := newHerdrCoreAwakeTracker()
	terminals := make([]herdrcore.Terminal, 0, 9)
	for index := 0; index < 8; index++ {
		terminals = append(terminals, herdrcore.Terminal{
			Address: "local/blocked-" + string(rune('a'+index)),
			Argv:    []string{"claude"},
			State:   herdrcore.TerminalStateLive,
			Status:  &herdrcore.Status{State: herdrcore.StatusBlocked},
		})
	}
	terminals = append(terminals, herdrcore.Terminal{
		Address: "local/working",
		Argv:    []string{"codex"},
		State:   herdrcore.TerminalStateLive,
		Status:  &herdrcore.Status{State: herdrcore.StatusWorking},
	})
	tracker.ResetSnapshot(terminals)
	ids, online := tracker.Snapshot()
	if !online || len(ids) != 1 || ids[0] != "local/working" {
		t.Fatalf("snapshot=(%v, %v), want local/working online", ids, online)
	}
	tracker.Reset()
	ids, online = tracker.Snapshot()
	if online || len(ids) != 0 {
		t.Fatalf("gateway reset snapshot=(%v, %v), want empty offline", ids, online)
	}
}
