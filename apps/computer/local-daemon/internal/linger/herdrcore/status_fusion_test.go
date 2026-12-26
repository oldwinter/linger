package herdrcore

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
)

func TestDetectScreenBoxPiOmpApprovalVsProseNumberedList(t *testing.T) {
	// Assistant prose with a numbered list MUST NOT trigger a false-positive approval box.
	prose := `Here is the plan for the migration:
1. Update the OpenAPI schema
2. Regenerate Go and TypeScript types
3. Run go test -race across modified packages
Let me know if you want me to proceed.`
	if got := DetectScreenBox(prose); got.Detected {
		t.Fatalf("false positive on assistant numbered list: %+v", got)
	}

	// Genuine pi/omp boxed approval dialog MUST be detected accurately.
	piApprovalBox := `
╭──────────────────────────────────────────────╮
│ Allow tool execution: bash (rm -rf build/)?  │
│ ❯ 1. Allow once                              │
│   2. Always allow                            │
│   3. Deny                                    │
│ Enter to confirm · Esc to cancel             │
╰──────────────────────────────────────────────╯`
	got := DetectScreenBox(piApprovalBox)
	if !got.Detected || got.Kind != BlockedKindPermission {
		t.Fatalf("failed to detect genuine pi approval box: %+v", got)
	}

	// Unframed interactive selector with explicit action footer.
	ompPrompt := `Do you want to proceed with Edit main.go?
❯ Yes, allow
  No
Enter to confirm · Esc to cancel`
	got2 := DetectScreenBox(ompPrompt)
	if !got2.Detected || got2.Kind != BlockedKindPermission {
		t.Fatalf("failed to detect unframed omp approval prompt: %+v", got2)
	}
}

func TestFuseTerminalStatusAllSignalsAndStaleBlockedGuard(t *testing.T) {
	t.Run("AskUserQuestion promotes idle terminal to blocked question", func(t *testing.T) {
		term := Terminal{
			Address: "t1",
			State:   TerminalStateLive,
			Status:  &Status{State: StatusIdle, App: "claude"},
		}
		page := &transcript.ConversationPage{
			Supported:         true,
			Agent:             transcript.AgentClaude,
			HasPendingAskUser: true,
			AskUserQuestion:   "Which database driver should I use?",
		}
		fused := FuseTerminalStatus(term, page, "", PaneHealthEvaluation{Health: PaneHealth{Kind: PaneHealthOK}})
		if fused.Status == nil || fused.Status.State != StatusBlocked || fused.Status.Kind == nil || *fused.Status.Kind != BlockedKindQuestion {
			t.Fatalf("expected blocked/question, got %+v", fused.Status)
		}
		if fused.Status.Msg != "Which database driver should I use?" {
			t.Fatalf("unexpected msg: %q", fused.Status.Msg)
		}
	})

	t.Run("Active running subagent preserves working instead of premature idle", func(t *testing.T) {
		term := Terminal{
			Address: "t2",
			State:   TerminalStateLive,
			Status:  &Status{State: StatusIdle, App: "agy"},
		}
		page := &transcript.ConversationPage{
			Supported: true,
			Agent:     transcript.AgentAgy,
			PendingSubagents: []transcript.PendingSubagent{
				{ToolID: "sub_1", Role: "research", Running: true},
			},
		}
		fused := FuseTerminalStatus(term, page, "", PaneHealthEvaluation{Health: PaneHealth{Kind: PaneHealthOK}})
		if fused.Status == nil || fused.Status.State != StatusWorking {
			t.Fatalf("expected working while subagent is running, got %+v", fused.Status)
		}
	})

	t.Run("Stale blocked cleared on verified bare shell when no active box or AskUserQuestion", func(t *testing.T) {
		kind := BlockedKindPermission
		term := Terminal{
			Address: "t3",
			State:   TerminalStateLive,
			Status:  &Status{State: StatusBlocked, Kind: &kind, Msg: "Old prompt"},
		}
		fused := FuseTerminalStatus(term, nil, "user@host:~/repo$ ", PaneHealthEvaluation{
			Health:         PaneHealth{Kind: PaneHealthOK},
			ClearedBlocked: true,
		})
		if fused.Status == nil || fused.Status.State != StatusIdle {
			t.Fatalf("expected stale blocked cleared to idle, got %+v", fused.Status)
		}
	})

	t.Run("Real approval box prevents stale-blocked clearing", func(t *testing.T) {
		kind := BlockedKindPermission
		term := Terminal{
			Address: "t4",
			State:   TerminalStateLive,
			Status:  &Status{State: StatusBlocked, Kind: &kind, Msg: "Approve bash?"},
		}
		box := "┌───────────────────────────────┐\n│ Do you want to proceed?       │\n│ ❯ Allow once                  │\n│ Enter to confirm · Esc cancel │\n└───────────────────────────────┘"
		fused := FuseTerminalStatus(term, nil, box, PaneHealthEvaluation{
			Health:         PaneHealth{Kind: PaneHealthOK},
			ClearedBlocked: true, // even if an upstream heuristic suggested clearing, real box wins!
		})
		if fused.Status == nil || fused.Status.State != StatusBlocked {
			t.Fatalf("real approval box must never be cleared: %+v", fused.Status)
		}
	})
}
