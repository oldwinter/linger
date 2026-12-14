package agentruntimestate

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestRoutineCandidateMessageIDsShortCircuitsInteractiveInputs(t *testing.T) {
	t.Parallel()

	routinePayload := json.RawMessage(`{"invocationMessageIds":["msg_routine_1"],"acceptedNotification":{"messages":[{"id":"msg_routine_1","firedRoutine":true}]}}`)
	humanPayload := json.RawMessage(`{"invocationMessageIds":["msg_human_1"],"acceptedNotification":{"messages":[{"id":"msg_human_1","firedRoutine":false}]}}`)
	mixedPayload := json.RawMessage(`{"invocationMessageIds":["msg_routine_1","msg_human_1"],"acceptedNotification":{"messages":[{"id":"msg_routine_1","firedRoutine":true},{"id":"msg_human_1","firedRoutine":false}]}}`)
	plainPayload := json.RawMessage(`{"text":"hello"}`)

	if ids := routineCandidateMessageIDs([]StoredRuntimeInput{{RuntimeInput: RuntimeInput{Payload: humanPayload}}}); len(ids) != 0 {
		t.Fatalf("interactive human input must short-circuit without candidate IDs, got %v", ids)
	}
	if ids := routineCandidateMessageIDs([]StoredRuntimeInput{{RuntimeInput: RuntimeInput{Payload: mixedPayload}}}); len(ids) != 0 {
		t.Fatalf("mixed routine+human notification must not downgrade model, got %v", ids)
	}
	if ids := routineCandidateMessageIDs([]StoredRuntimeInput{{RuntimeInput: RuntimeInput{Payload: plainPayload}}}); len(ids) != 0 {
		t.Fatalf("non-notification input must short-circuit, got %v", ids)
	}
	if ids := routineCandidateMessageIDs([]StoredRuntimeInput{
		{RuntimeInput: RuntimeInput{Payload: routinePayload}},
		{RuntimeInput: RuntimeInput{Payload: humanPayload}},
	}); len(ids) != 0 {
		t.Fatalf("batch mixing routine and human inputs must not apply model_override, got %v", ids)
	}

	got := routineCandidateMessageIDs([]StoredRuntimeInput{
		{RuntimeInput: RuntimeInput{Payload: routinePayload}},
	})
	if !slices.Equal(got, []string{"msg_routine_1"}) {
		t.Fatalf("routine-only candidate IDs = %v, want [msg_routine_1]", got)
	}
}

func TestSelectUnanimousRoutineModelOverride(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		ids  []string
		rows []store.ListMessagesRoutineModelOverridesRow
		want string
	}{
		{
			name: "single_routine_with_override",
			ids:  []string{"msg_1"},
			rows: []store.ListMessagesRoutineModelOverridesRow{
				{MessageID: "msg_1", FiredRoutineID: "rem_1", ModelOverride: "gpt-5.4-mini"},
			},
			want: "gpt-5.4-mini",
		},
		{
			name: "multiple_routines_agreeing_on_override",
			ids:  []string{"msg_1", "msg_2"},
			rows: []store.ListMessagesRoutineModelOverridesRow{
				{MessageID: "msg_1", FiredRoutineID: "rem_1", ModelOverride: "  gpt-5.4-mini "},
				{MessageID: "msg_2", FiredRoutineID: "rem_2", ModelOverride: "gpt-5.4-mini"},
			},
			want: "gpt-5.4-mini",
		},
		{
			name: "conflicting_overrides_fall_back_to_primary",
			ids:  []string{"msg_1", "msg_2"},
			rows: []store.ListMessagesRoutineModelOverridesRow{
				{MessageID: "msg_1", FiredRoutineID: "rem_1", ModelOverride: "gpt-5.4-mini"},
				{MessageID: "msg_2", FiredRoutineID: "rem_2", ModelOverride: "claude-haiku-4-5"},
			},
			want: "",
		},
		{
			name: "routine_without_override_keeps_primary",
			ids:  []string{"msg_1"},
			rows: []store.ListMessagesRoutineModelOverridesRow{
				{MessageID: "msg_1", FiredRoutineID: "rem_1", ModelOverride: ""},
			},
			want: "",
		},
		{
			name: "missing_message_row_keeps_primary",
			ids:  []string{"msg_1", "msg_2"},
			rows: []store.ListMessagesRoutineModelOverridesRow{
				{MessageID: "msg_1", FiredRoutineID: "rem_1", ModelOverride: "gpt-5.4-mini"},
			},
			want: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := selectUnanimousRoutineModelOverride(tc.ids, tc.rows); got != tc.want {
				t.Fatalf("selectUnanimousRoutineModelOverride() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestSelectUnanimousRoutineOverrides(t *testing.T) {
	t.Parallel()

	t.Run("propagates_effort_fresh_session_and_silent_mode", func(t *testing.T) {
		t.Parallel()
		got := selectUnanimousRoutineOverrides(
			[]string{"msg_1"},
			[]store.ListMessagesRoutineModelOverridesRow{
				{
					MessageID:               "msg_1",
					FiredRoutineID:          "rem_1",
					ModelOverride:           "gpt-5.4-mini",
					ReasoningEffortOverride: "high",
					RunsInMode:              "fresh_session",
					ResultsToMode:           "none",
				},
			},
		)
		if got.ModelOverride != "gpt-5.4-mini" {
			t.Fatalf("ModelOverride = %q, want gpt-5.4-mini", got.ModelOverride)
		}
		if got.ReasoningEffortOverride != "high" {
			t.Fatalf("ReasoningEffortOverride = %q, want high", got.ReasoningEffortOverride)
		}
		if !got.FreshSession {
			t.Fatalf("FreshSession = false, want true")
		}
		if got.ResultsToMode != "none" {
			t.Fatalf("ResultsToMode = %q, want none", got.ResultsToMode)
		}
	})

	t.Run("conflicting_effort_or_modes_fall_back_safely", func(t *testing.T) {
		t.Parallel()
		got := selectUnanimousRoutineOverrides(
			[]string{"msg_1", "msg_2"},
			[]store.ListMessagesRoutineModelOverridesRow{
				{
					MessageID:               "msg_1",
					FiredRoutineID:          "rem_1",
					ReasoningEffortOverride: "high",
					RunsInMode:              "fresh_session",
					ResultsToMode:           "none",
				},
				{
					MessageID:               "msg_2",
					FiredRoutineID:          "rem_2",
					ReasoningEffortOverride: "low",
					RunsInMode:              "room",
					ResultsToMode:           "room",
				},
			},
		)
		if got.ReasoningEffortOverride != "" {
			t.Fatalf("conflicting effort should clear, got %q", got.ReasoningEffortOverride)
		}
		if got.FreshSession {
			t.Fatalf("mixed runs_in_mode must not set FreshSession")
		}
		if got.ResultsToMode != "" {
			t.Fatalf("conflicting results_to_mode should fall back to default, got %q", got.ResultsToMode)
		}
	})
}
