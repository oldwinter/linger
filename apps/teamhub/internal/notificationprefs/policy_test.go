package notificationprefs

import "testing"

func TestEvaluateSubsessionNotificationMatrix(t *testing.T) {
	t.Parallel()

	origins := []SubsessionOrigin{
		OriginAgentSpawned,
		OriginUserInitiated,
		OriginUnknown,
		SubsessionOrigin(""),
	}
	events := []EventKind{
		EventCompletion,
		EventFailure,
		EventNeedsYou,
		EventApproval,
		EventQuestionCard,
	}
	settings := []bool{false, true}

	for _, origin := range origins {
		for _, event := range events {
			for _, enabled := range settings {
				decision := EvaluateSubsessionNotification(origin, event, enabled)

				if !decision.RecordHistory {
					t.Fatalf("origin=%q event=%q enabled=%v: RecordHistory=false, want true (history must never be dropped)", origin, event, enabled)
				}
				if decision.Notify == decision.Suppress {
					t.Fatalf("origin=%q event=%q enabled=%v: Notify=%v and Suppress=%v must be strict complements", origin, event, enabled, decision.Notify, decision.Suppress)
				}

				shouldSuppress := origin == OriginAgentSpawned &&
					(event == EventCompletion || event == EventFailure) &&
					!enabled

				if decision.Suppress != shouldSuppress {
					t.Fatalf("origin=%q event=%q enabled=%v: got Suppress=%v Reason=%q, want Suppress=%v",
						origin, event, enabled, decision.Suppress, decision.Reason, shouldSuppress)
				}

				if (event == EventNeedsYou || event == EventApproval || event == EventQuestionCard) &&
					decision.Reason != ReasonMandatoryBypassActionable {
					t.Fatalf("origin=%q event=%q enabled=%v: got Reason=%q, want %q",
						origin, event, enabled, decision.Reason, ReasonMandatoryBypassActionable)
				}
			}
		}
	}
}

func TestClassifyHerdrCoreOrigin(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name   string
		labels map[string]string
		parent string
		want   SubsessionOrigin
	}{
		{
			name:   "explicit agent_spawned label",
			labels: map[string]string{"linger.origin": "agent_spawned"},
			want:   OriginAgentSpawned,
		},
		{
			name:   "explicit agent_delegate label",
			labels: map[string]string{"linger.origin": "agent_delegate"},
			want:   OriginAgentSpawned,
		},
		{
			name:   "explicit user_initiated label overrides parent",
			labels: map[string]string{"linger.origin": "user_initiated"},
			parent: "parent-term-1",
			want:   OriginUserInitiated,
		},
		{
			name:   "child parent without label is agent_spawned",
			labels: map[string]string{"linger.room": "room_1"},
			parent: "parent-term-1",
			want:   OriginAgentSpawned,
		},
		{
			name:   "missing label and parent fails open to unknown",
			labels: map[string]string{"linger.room": "room_1"},
			want:   OriginUnknown,
		},
		{
			name:   "unrecognized origin token fails open to unknown",
			labels: map[string]string{"linger.origin": "custom_external"},
			want:   OriginUnknown,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := ClassifyHerdrCoreOrigin(tc.labels, tc.parent); got != tc.want {
				t.Fatalf("ClassifyHerdrCoreOrigin(%v, %q) = %q, want %q", tc.labels, tc.parent, got, tc.want)
			}
		})
	}
}

func TestClassifyTaskSourceOrigin(t *testing.T) {
	t.Parallel()

	if got := ClassifyTaskSourceOrigin("task_delegation:op-1", "human"); got != OriginAgentSpawned {
		t.Fatalf("task_delegation source key: got %q, want %q", got, OriginAgentSpawned)
	}
	if got := ClassifyTaskSourceOrigin("agent_dispatch:op-2", "human"); got != OriginAgentSpawned {
		t.Fatalf("agent_dispatch source key: got %q, want %q", got, OriginAgentSpawned)
	}
	if got := ClassifyTaskSourceOrigin("", "human"); got != OriginUserInitiated {
		t.Fatalf("human creator: got %q, want %q", got, OriginUserInitiated)
	}
	if got := ClassifyTaskSourceOrigin("", "agent"); got != OriginAgentSpawned {
		t.Fatalf("agent creator: got %q, want %q", got, OriginAgentSpawned)
	}
	if got := ClassifyTaskSourceOrigin("", ""); got != OriginUnknown {
		t.Fatalf("missing provenance: got %q, want %q", got, OriginUnknown)
	}
}
