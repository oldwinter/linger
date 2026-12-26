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
		EventKind("unrecognized_critical_event"),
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

				if (event == EventNeedsYou || event == EventApproval || event == EventQuestionCard || event == EventKind("unrecognized_critical_event")) &&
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
			name:   "explicit agent label",
			labels: map[string]string{"linger.origin": "agent"},
			want:   OriginAgentSpawned,
		},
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
			name:   "explicit delegated task source key label",
			labels: map[string]string{"linger.task_source_key": "task_delegation:op-1"},
			want:   OriginAgentSpawned,
		},
		{
			name:   "explicit agent dispatch source key label",
			labels: map[string]string{"linger.task_source_key": "agent_dispatch:op-2"},
			want:   OriginAgentSpawned,
		},
		{
			name:   "explicit user label never silenced",
			labels: map[string]string{"linger.origin": "user"},
			parent: "parent-term-1",
			want:   OriginUserInitiated,
		},
		{
			name:   "explicit user_initiated label overrides parent and task key",
			labels: map[string]string{"linger.origin": "user_initiated", "linger.task_source_key": "task_delegation:op-1"},
			parent: "parent-term-1",
			want:   OriginUserInitiated,
		},
		{
			name:   "bare parent without explicit origin fails open to unknown",
			labels: map[string]string{"linger.room": "room_1"},
			parent: "parent-term-1",
			want:   OriginUnknown,
		},
		{
			name:   "bare parent with nil labels fails open to unknown",
			labels: nil,
			parent: "parent-term-1",
			want:   OriginUnknown,
		},
		{
			name:   "missing label and parent fails open to unknown",
			labels: map[string]string{"linger.room": "room_1"},
			want:   OriginUnknown,
		},
		{
			name:   "unrecognized origin token fails open to unknown",
			labels: map[string]string{"linger.origin": "custom_external"},
			parent: "parent-term-1",
			want:   OriginUnknown,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := ClassifyHerdrCoreOrigin(tc.labels, tc.parent)
			if got != tc.want {
				t.Fatalf("ClassifyHerdrCoreOrigin(%v, %q) = %q, want %q", tc.labels, tc.parent, got, tc.want)
			}
			decision := EvaluateSubsessionNotification(got, EventCompletion, false)
			wantSuppress := tc.want == OriginAgentSpawned
			if decision.Suppress != wantSuppress {
				t.Fatalf("EvaluateSubsessionNotification(%q, completion, false).Suppress = %v, want %v", got, decision.Suppress, wantSuppress)
			}
		})
	}
}
