package agentruntimestate

import "testing"

func TestSteerPayloadAllowed(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name    string
		payload string
		want    bool
	}{
		{
			name:    "invalid json fails closed",
			payload: `{bad json`,
			want:    false,
		},
		{
			name:    "non-notification internal input allowed",
			payload: `{"messageId":"internal-1"}`,
			want:    true,
		},
		{
			name:    "top-level externalNonOwner blocked",
			payload: `{"messageId":"internal-1","externalNonOwner":true}`,
			want:    false,
		},
		{
			name:    "top-level externalTrigger blocked",
			payload: `{"messageId":"internal-1","externalTrigger":true}`,
			want:    false,
		},
		{
			name:    "top-level queue deliveryMode blocked",
			payload: `{"messageId":"internal-1","deliveryMode":"queue"}`,
			want:    false,
		},
		{
			name:    "conversation explicit steer allowed",
			payload: `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"conversation","deliveryMode":"steer"}]}}`,
			want:    true,
		},
		{
			name:    "conversation queue blocked",
			payload: `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"conversation","deliveryMode":"queue"}]}}`,
			want:    false,
		},
		{
			name:    "conversation omitted deliveryMode blocked",
			payload: `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"conversation"}]}}`,
			want:    false,
		},
		{
			name:    "external non-owner agent_runtime blocked even with steer",
			payload: `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"agent_runtime","deliveryMode":"steer","externalTrigger":true,"externalNonOwner":true}]}}`,
			want:    false,
		},
		{
			name:    "external trigger agent_runtime blocked",
			payload: `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"agent_runtime","externalTrigger":true}]}}`,
			want:    false,
		},
		{
			name:    "agent_runtime with queue deliveryMode blocked",
			payload: `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"agent_runtime","deliveryMode":"queue"}]}}`,
			want:    false,
		},
		{
			name:    "internal humanWaiting card answer allowed",
			payload: `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"agent_runtime","humanWaiting":true}]}}`,
			want:    true,
		},
		{
			name:    "non-humanWaiting agent_runtime routine wake blocked",
			payload: `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"agent_runtime","firedRoutine":true}]}}`,
			want:    false,
		},
		{
			name:    "non-humanWaiting agent_runtime proactive wake blocked",
			payload: `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"agent_runtime"}]}}`,
			want:    false,
		},
		{
			name:    "agent_runtime with explicit steer allowed when not external",
			payload: `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"agent_runtime","deliveryMode":"steer"}]}}`,
			want:    true,
		},
		{
			name:    "task_terminal_notice allowed when not external",
			payload: `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"task_terminal_notice"}]}}`,
			want:    true,
		},
		{
			name:    "unknown messageKind without explicit steer blocked",
			payload: `{"acceptedNotification":{"inboxId":"room:r1","messages":[{"messageKind":"custom_wake"}]}}`,
			want:    false,
		},
		{
			name:    "top-level non-humanWaiting agent_runtime blocked",
			payload: `{"messageId":"internal-1","messageKind":"agent_runtime"}`,
			want:    false,
		},
		{
			name:    "top-level humanWaiting agent_runtime allowed",
			payload: `{"messageId":"internal-1","messageKind":"agent_runtime","humanWaiting":true}`,
			want:    true,
		},
		{
			name:    "taskmeta callback allowed",
			payload: `{"acceptedNotification":{"inboxId":"taskmeta:task-1","messages":[{"authorType":"agent"}]}}`,
			want:    true,
		},
		{
			name:    "taskmeta callback tagged externalNonOwner blocked",
			payload: `{"acceptedNotification":{"inboxId":"taskmeta:task-1","messages":[{"authorType":"agent","externalNonOwner":true}]}}`,
			want:    false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := steerPayloadAllowed([]byte(tc.payload)); got != tc.want {
				t.Fatalf("steerPayloadAllowed(%s) = %v, want %v", tc.payload, got, tc.want)
			}
		})
	}
}
