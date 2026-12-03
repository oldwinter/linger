package agentroomhandoff

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestValidateInput(t *testing.T) {
	validInvocation := "agent-invocation-sha256:" + strings.Repeat("a", 64)
	if err := validateInput(Input{
		InvocationID: validInvocation,
		RoomID:       "room_target_1",
		Instruction:  "Review the draft with the team.",
	}); err != nil {
		t.Fatalf("valid input failed: %v", err)
	}
	if err := validateInput(Input{
		InvocationID: validInvocation,
		RoomID:       "room_target_1",
		HandoffID:    "message_123",
		Instruction:  "Continue with the approved budget.",
	}); err != nil {
		t.Fatalf("valid continuation input failed: %v", err)
	}

	for _, tc := range []struct {
		name  string
		input Input
	}{
		{
			name:  "invalid invocation",
			input: Input{InvocationID: "bad", RoomID: "room_1", Instruction: "Go"},
		},
		{
			name:  "invalid room id",
			input: Input{InvocationID: validInvocation, RoomID: "room:1", Instruction: "Go"},
		},
		{
			name:  "invalid handoff id",
			input: Input{InvocationID: validInvocation, RoomID: "room_1", HandoffID: "bad:id", Instruction: "Go"},
		},
		{
			name:  "blank instruction",
			input: Input{InvocationID: validInvocation, RoomID: "room_1", Instruction: "   \n\t  "},
		},
		{
			name:  "instruction over limit",
			input: Input{InvocationID: validInvocation, RoomID: "room_1", Instruction: strings.Repeat("x", MaxInstructionRunes+1)},
		},
	} {
		if err := validateInput(tc.input); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: got %v, want ErrInvalid", tc.name, err)
		}
	}
}

func TestHandoffTextCarriesRoutingAndDirectReplyGuidance(t *testing.T) {
	now := time.Date(2026, 12, 3, 16, 0, 0, 0, time.UTC)
	text, err := handoffText("message_handoff_1", "room_direct", "room_collab", "Ask the specialist to compare vendors.", "actor_human", now)
	if err != nil {
		t.Fatalf("handoffText: %v", err)
	}
	for _, want := range []string{
		`"kind":"room_handoff"`,
		`"handoff_id":"message_handoff_1"`,
		`"origin_room_id":"room_direct"`,
		`"room_inbox_id":"room:room_collab"`,
		`"requested_by":"actor_human"`,
		"teamhub message direct --handoff message_handoff_1",
		"Reply only to the Inbox room:room_collab.",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("handoff text missing %q: %s", want, text)
		}
	}
	if first, second := handoffMessageID("actor_agent", "inv-1"), handoffMessageID("actor_agent", "inv-1"); first != second || !strings.HasPrefix(first, "message_") {
		t.Fatalf("handoffMessageID unstable: %q vs %q", first, second)
	}
}
