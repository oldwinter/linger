package agentruntimestate

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestNormalizeRuntimeCommandsSanitizesDedupesAndCaps(t *testing.T) {
	t.Parallel()

	raw := []RuntimeCommand{
		{Name: " /Goal ", Description: "  Run until complete.  ", Input: &RuntimeCommandInput{Hint: "  objective  "}},
		{Name: "goal", Description: "duplicate should be dropped"},
		{Name: "//double-slash", Description: "invalid"},
		{Name: "-leading-dash", Description: "invalid"},
		{Name: "plan_v2", Description: "Plan first", Input: &RuntimeCommandInput{Hint: "   "}},
		{Name: "grill-me", Description: "Interview"},
	}

	got := NormalizeRuntimeCommands(raw)
	if len(got) != 3 {
		t.Fatalf("len(got) = %d, want 3: %+v", len(got), got)
	}
	if got[0].Name != "goal" || got[0].Description != "Run until complete." || got[0].Input == nil || got[0].Input.Hint != "objective" {
		t.Fatalf("got[0] = %+v, want goal with trimmed description and hint", got[0])
	}
	if got[1].Name != "plan_v2" || got[1].Input != nil {
		t.Fatalf("got[1] = %+v, want plan_v2 with nil empty input", got[1])
	}
	if got[2].Name != "grill-me" {
		t.Fatalf("got[2] = %+v, want grill-me", got[2])
	}

	// Verify 200-entry cap preserves first-seen order.
	many := make([]RuntimeCommand, 0, MaxRuntimeCommands+25)
	for i := range MaxRuntimeCommands + 25 {
		many = append(many, RuntimeCommand{Name: fmt.Sprintf("cmd-%03d", i)})
	}
	capped := NormalizeRuntimeCommands(many)
	if len(capped) != MaxRuntimeCommands {
		t.Fatalf("len(capped) = %d, want %d", len(capped), MaxRuntimeCommands)
	}
	if capped[0].Name != "cmd-000" || capped[MaxRuntimeCommands-1].Name != fmt.Sprintf("cmd-%03d", MaxRuntimeCommands-1) {
		t.Fatalf("capped bounds = (%s, %s)", capped[0].Name, capped[MaxRuntimeCommands-1].Name)
	}
}

func TestNormalizeRuntimeDiagnosticsCommandsRoundTrip(t *testing.T) {
	t.Parallel()

	raw := json.RawMessage(`[
		{
			"type": "antigravity",
			"status": "ready",
			"models": [],
			"available_commands": [
				{"name": "/Goal", "description": "  Run goal  ", "input": {"hint": "  task  "}},
				{"name": "GOAL", "description": "dup"},
				{"name": "bad name!"}
			]
		},
		{
			"type": "codex",
			"status": "ready",
			"models": [],
			"available_commands": [{"name": "invalid!!"}]
		},
		{
			"type": "claude",
			"status": "ready",
			"models": [],
			"available_commands": "not-an-array"
		}
	]`)

	encoded, err := NormalizeRuntimeDiagnosticsCommands(raw)
	if err != nil {
		t.Fatalf("NormalizeRuntimeDiagnosticsCommands: %v", err)
	}
	var decoded []map[string]any
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("unmarshal encoded diagnostics: %v", err)
	}
	if len(decoded) != 3 {
		t.Fatalf("len(decoded) = %d, want 3", len(decoded))
	}
	agyCmds, ok := decoded[0]["available_commands"].([]any)
	if !ok || len(agyCmds) != 1 {
		t.Fatalf("antigravity available_commands = %#v, want 1 normalized command", decoded[0]["available_commands"])
	}
	firstCmd, _ := agyCmds[0].(map[string]any)
	if firstCmd["name"] != "goal" || firstCmd["description"] != "Run goal" {
		t.Fatalf("first command = %#v", firstCmd)
	}
	if _, exists := decoded[1]["available_commands"]; exists {
		t.Fatalf("codex invalid-only available_commands should be omitted: %#v", decoded[1])
	}
	if _, exists := decoded[2]["available_commands"]; exists {
		t.Fatalf("claude non-array available_commands should be omitted: %#v", decoded[2])
	}
}

func TestNormalizeRuntimeDirectivesValidation(t *testing.T) {
	t.Parallel()

	runtime := " Antigravity "
	body := "  Line 1\n  Line 2  \n"
	got, err := NormalizeRuntimeDirectives(&httpapi.RuntimeDirectives{
		Runtime:    &runtime,
		Commands:   []string{"/Plan", "goal", "/GOAL"},
		PromptBody: &body,
	})
	if err != nil {
		t.Fatalf("NormalizeRuntimeDirectives valid: %v", err)
	}
	if got.Runtime != "antigravity" {
		t.Fatalf("Runtime = %q, want antigravity", got.Runtime)
	}
	if strings.Join(got.Commands, ",") != "plan,goal" {
		t.Fatalf("Commands = %v, want [plan goal]", got.Commands)
	}
	if got.PromptBody != "Line 1\n  Line 2" {
		t.Fatalf("PromptBody = %q, want multiline trimmed body", got.PromptBody)
	}

	invalidCases := []struct {
		name string
		req  httpapi.RuntimeDirectives
	}{
		{name: "empty commands", req: httpapi.RuntimeDirectives{Commands: []string{}}},
		{name: "too many commands", req: httpapi.RuntimeDirectives{Commands: []string{"a", "b", "c", "d", "e", "f", "g", "h", "i"}}},
		{name: "blocked usage", req: httpapi.RuntimeDirectives{Commands: []string{"usage"}}},
		{name: "blocked slash usage uppercase", req: httpapi.RuntimeDirectives{Commands: []string{"/USAGE"}}},
		{name: "chained with usage", req: httpapi.RuntimeDirectives{Commands: []string{"goal", "usage"}}},
		{name: "double slash", req: httpapi.RuntimeDirectives{Commands: []string{"//goal"}}},
		{name: "spaces in command", req: httpapi.RuntimeDirectives{Commands: []string{"goal now"}}},
		{name: "invalid punctuation", req: httpapi.RuntimeDirectives{Commands: []string{"goal!"}}},
		{name: "bad runtime", req: httpapi.RuntimeDirectives{Runtime: ptrString("bad runtime!"), Commands: []string{"goal"}}},
		{name: "nul in prompt_body", req: httpapi.RuntimeDirectives{Commands: []string{"goal"}, PromptBody: ptrString("hi\x00there")}},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := NormalizeRuntimeDirectives(&tc.req)
			if !errors.Is(err, ErrInvalidRuntimeDirectives) {
				t.Fatalf("expected ErrInvalidRuntimeDirectives, got %v", err)
			}
		})
	}
}

func TestGoalStatePresentationEventAndRoomRunStatus(t *testing.T) {
	t.Parallel()

	started := "2026-12-26T00:00:00Z"
	updated := "2026-12-26T00:05:00Z"
	raw := json.RawMessage(`{"type":"status.changed","status":"working","goal_state":{"status":"active","objective":"  Ship PR 2  ","started_at":"` + started + `","updated_at":"` + updated + `"}}`)
	ev, err := normalizeOfferedPresentationEvent(raw)
	if err != nil {
		t.Fatalf("normalizeOfferedPresentationEvent valid goal_state: %v", err)
	}
	if ev.EventType != "status.changed" {
		t.Fatalf("EventType = %q, want status.changed", ev.EventType)
	}

	// Reject malformed goal_state status or timestamp.
	for _, bad := range []string{
		`{"type":"status.changed","status":"working","goal_state":{"status":"paused"}}`,
		`{"type":"status.changed","status":"working","goal_state":{"status":"active","started_at":"not-a-timestamp"}}`,
	} {
		if _, err := normalizeOfferedPresentationEvent(json.RawMessage(bad)); !errors.Is(err, ErrInvalid) {
			t.Fatalf("expected ErrInvalid for %s, got %v", bad, err)
		}
	}

	// Live active extraction.
	live := ExtractGoalStateFromEventPayload(ev.Payload, "running", pgtype.Timestamptz{})
	if live == nil || live.Status != httpapi.GoalStateStatusActive || live.Objective == nil || *live.Objective != "Ship PR 2" {
		t.Fatalf("live GoalState = %+v", live)
	}

	// Terminal reconciliation guarantees active goal never stays stuck after run ends.
	finishedAt := pgtype.Timestamptz{Time: time.Date(2026, 12, 26, 0, 10, 0, 0, time.UTC), Valid: true}
	completed := ExtractGoalStateFromEventPayload(ev.Payload, "succeeded", finishedAt)
	if completed == nil || completed.Status != httpapi.GoalStateStatusCompleted || completed.UpdatedAt == nil || !completed.UpdatedAt.Equal(finishedAt.Time) {
		t.Fatalf("completed GoalState = %+v", completed)
	}
	cancelled := ExtractGoalStateFromEventPayload(ev.Payload, "canceled", finishedAt)
	if cancelled == nil || cancelled.Status != httpapi.GoalStateStatusCancelled {
		t.Fatalf("cancelled GoalState = %+v", cancelled)
	}

	// Soft-cancelled goal stays cancelled even when run completes normally.
	softCancelled := ResolveTerminalGoalState(&GoalState{Status: "cancelled", Objective: "Ship PR 2"}, "complete", finishedAt.Time)
	if softCancelled == nil || softCancelled.Status != "cancelled" {
		t.Fatalf("softCancelled = %+v, want cancelled preserved", softCancelled)
	}

	// RoomRunStatus carries GoalState cleanly.
	now := pgtype.Timestamptz{Time: finishedAt.Time, Valid: true}
	rrs := RoomRunStatus(RoomRunStatusFields{
		RunID: "run_1", RoomID: "room_1", RunStatus: "running",
		AgentActorID: "actor_1", AgentKind: "agent", AgentDisplayName: "Agent",
		GoalState: live, CreatedAt: now, UpdatedAt: now,
	})
	if rrs.GoalState == nil || rrs.GoalState.Status != httpapi.GoalStateStatusActive || *rrs.GoalState.Objective != "Ship PR 2" {
		t.Fatalf("RoomRunStatus.GoalState = %+v", rrs.GoalState)
	}
}

func ptrString(v string) *string { return &v }
