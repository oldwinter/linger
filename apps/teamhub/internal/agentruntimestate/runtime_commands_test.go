package agentruntimestate

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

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

	// Verify 128-entry cap preserves first-seen order.
	many := make([]RuntimeCommand, 0, MaxRuntimeCommands+25)
	for i := range MaxRuntimeCommands + 25 {
		many = append(many, RuntimeCommand{Name: fmt.Sprintf("cmd-%03d", i)})
	}
	capped := NormalizeRuntimeCommands(many)
	if len(capped) != MaxRuntimeCommands || MaxRuntimeCommands != 128 {
		t.Fatalf("len(capped) = %d, want %d (128)", len(capped), MaxRuntimeCommands)
	}
	if capped[0].Name != "cmd-000" || capped[MaxRuntimeCommands-1].Name != fmt.Sprintf("cmd-%03d", MaxRuntimeCommands-1) {
		t.Fatalf("capped bounds = (%s, %s)", capped[0].Name, capped[MaxRuntimeCommands-1].Name)
	}

	// Verify >64-char command name is dropped, >240-rune description and >160-rune hint
	// are truncated cleanly, and ASCII control chars / ANSI escapes / newlines are stripped.
	overlongName := strings.Repeat("a", MaxRuntimeCommandNameRunes+1)
	exactName := strings.Repeat("b", MaxRuntimeCommandNameRunes)
	dirtyDesc := "Use \x1b[31mred\x1b[0m\x00\x07\x7f\tline1\r\nline2 " + strings.Repeat("d", MaxRuntimeCommandDescriptionRunes+50)
	dirtyHint := "\x1b]0;title\x07path\x00\x1b[1m\n\t/etc/hosts " + strings.Repeat("h", MaxRuntimeCommandHintRunes+50)
	hardened := NormalizeRuntimeCommands([]RuntimeCommand{
		{Name: overlongName, Description: "must be dropped"},
		{Name: exactName, Description: dirtyDesc, Input: &RuntimeCommandInput{Hint: dirtyHint}},
	})
	if len(hardened) != 1 || hardened[0].Name != exactName {
		t.Fatalf("hardened = %+v, want only exact-length name", hardened)
	}
	if utf8.RuneCountInString(hardened[0].Description) > MaxRuntimeCommandDescriptionRunes {
		t.Fatalf("description runes = %d, want <= %d", utf8.RuneCountInString(hardened[0].Description), MaxRuntimeCommandDescriptionRunes)
	}
	if strings.ContainsAny(hardened[0].Description, "\x00\x07\x1b\x7f\r\n\t") {
		t.Fatalf("description still contains control chars: %q", hardened[0].Description)
	}
	if !strings.HasPrefix(hardened[0].Description, "Use red line1 line2 ") {
		t.Fatalf("description sanitization unexpected: %q", hardened[0].Description)
	}
	if hardened[0].Input == nil || utf8.RuneCountInString(hardened[0].Input.Hint) > MaxRuntimeCommandHintRunes {
		t.Fatalf("hint = %+v, want <= %d runes", hardened[0].Input, MaxRuntimeCommandHintRunes)
	}
	if strings.ContainsAny(hardened[0].Input.Hint, "\x00\x07\x1b\x7f\r\n\t") {
		t.Fatalf("hint still contains control chars: %q", hardened[0].Input.Hint)
	}
	if !strings.HasPrefix(hardened[0].Input.Hint, "path /etc/hosts ") {
		t.Fatalf("hint sanitization unexpected: %q", hardened[0].Input.Hint)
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

	// Leading slash-command smuggling tokens are stripped across spaces/newlines,
	// while real filesystem paths containing a second '/' (e.g. /etc/hosts) are preserved.
	smuggled := "  /usage /GOAL\n/plan /etc/hosts check\nline 2  "
	sanitized, err := NormalizeRuntimeDirectives(&httpapi.RuntimeDirectives{
		Runtime:    &runtime,
		Commands:   []string{"goal"},
		PromptBody: &smuggled,
	})
	if err != nil {
		t.Fatalf("NormalizeRuntimeDirectives smuggled prompt_body: %v", err)
	}
	if sanitized.PromptBody != "/etc/hosts check\nline 2" {
		t.Fatalf("PromptBody = %q, want %q", sanitized.PromptBody, "/etc/hosts check\nline 2")
	}

	onlySlashes := "/usage /goal"
	strippedEmpty, err := NormalizeRuntimeDirectives(&httpapi.RuntimeDirectives{
		Commands:   []string{"goal"},
		PromptBody: &onlySlashes,
	})
	if err != nil || strippedEmpty.PromptBody != "" {
		t.Fatalf("onlySlashes: got %+v err=%v, want empty PromptBody", strippedEmpty, err)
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
