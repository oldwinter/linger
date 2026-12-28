package agentruntimestate

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
)

func TestTaskPresentationRequiresExactPrivateTaskSource(t *testing.T) {
	owner := contextRecord{ContextKind: "alter_ego", AgentActorID: "agent-a", TaskID: pgtype.Text{String: "task-a", Valid: true}}
	for _, sources := range [][]string{nil, {"meta:agent-b:task-a"}, {"meta:agent-a:task-b"}, {"meta:agent-a"}, {"meta:agent-a:task-a", "room:public"}} {
		if taskPresentationSourcesMatch(owner, sources) {
			t.Fatalf("accepted mismatched sources %v", sources)
		}
	}
	if !taskPresentationSourcesMatch(owner, []string{"meta:agent-a:task-a"}) {
		t.Fatal("rejected exact Task participant source")
	}
	owner.ContextKind = "meta"
	if taskPresentationSourcesMatch(owner, []string{"meta:agent-a:task-a"}) {
		t.Fatal("opened global Meta activity")
	}
}

func TestTaskPresentationOmitsPrivateContentWithoutChangingLifecycle(t *testing.T) {
	for _, raw := range []string{
		`{"type":"activity.started","activity_id":"tool-1","kind":"command","title":"Checking workspace","content":[{"format":"code","content":"private command"}]}`,
		`{"type":"activity.updated","activity_id":"tool-1","detail":"private detail"}`,
		`{"type":"activity.finished","activity_id":"tool-1","outcome":"failed","content":[{"format":"text","content":"private failure"}]}`,
	} {
		event, err := normalizeOfferedPresentationEvent(json.RawMessage(raw))
		if err != nil {
			t.Fatal(err)
		}
		original := string(event.Payload)
		public, err := taskPublicPresentationEvent(event)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(public.Payload), "private") || strings.Contains(string(public.Payload), `"content"`) {
			t.Fatalf("private payload: %s", public.Payload)
		}
		if string(event.Payload) != original {
			t.Fatal("filter mutated original request")
		}
		checked, err := normalizeOfferedPresentationEvent(public.Payload)
		if err != nil || checked.ActivityID != event.ActivityID || checked.EventType != event.EventType || checked.Outcome != event.Outcome {
			t.Fatalf("invalid public lifecycle: %+v %v", public, err)
		}
	}
}

func TestWaitingBackgroundStatusValidation(t *testing.T) {
	event, err := normalizeOfferedPresentationEvent(json.RawMessage(`{"type":"status.changed","status":"waiting_background"}`))
	if err != nil {
		t.Fatalf("expected valid waiting_background payload: %v", err)
	}
	if event.EventType != "status.changed" {
		t.Fatalf("event type = %q, want status.changed", event.EventType)
	}

	for _, invalid := range []string{
		`{"type":"status.changed","status":"waiting_background","title":"Waiting for scheduled task"}`,
		`{"type":"status.changed","status":"waiting_background","title":"   "}`,
	} {
		if _, err := normalizeOfferedPresentationEvent(json.RawMessage(invalid)); err == nil {
			t.Fatalf("expected waiting_background title payload %s to be rejected", invalid)
		}
	}
}

func TestActivityProgressValidationAndTaskRedaction(t *testing.T) {
	for _, raw := range []string{
		`{"type":"activity.started","activity_id":"phase-1","kind":"response","title":"prefilling_context","progress":{"done":450,"total":1000,"cached":100,"percent":45}}`,
		`{"type":"activity.updated","activity_id":"phase-1","detail":"prefilling_context","progress":{"done":750,"total":1000,"cached":100,"percent":75}}`,
	} {
		event, err := normalizeOfferedPresentationEvent(json.RawMessage(raw))
		if err != nil {
			t.Fatalf("valid progress payload rejected: %v", err)
		}
		if !strings.Contains(string(event.Payload), `"progress"`) {
			t.Fatalf("normalized payload dropped progress: %s", event.Payload)
		}
		original := string(event.Payload)
		public, err := taskPublicPresentationEvent(event)
		if err != nil {
			t.Fatalf("taskPublicPresentationEvent: %v", err)
		}
		if strings.Contains(string(public.Payload), `"progress"`) {
			t.Fatalf("task public payload leaked progress: %s", public.Payload)
		}
		if string(event.Payload) != original {
			t.Fatal("taskPublicPresentationEvent mutated original payload")
		}
		if _, err := normalizeOfferedPresentationEvent(public.Payload); err != nil {
			t.Fatalf("redacted payload invalid: %v (%s)", err, public.Payload)
		}
	}

	for _, invalid := range []string{
		`{"type":"activity.started","activity_id":"phase-1","kind":"response","title":"prefilling_context","progress":{"done":-1,"total":1000,"percent":10}}`,
		`{"type":"activity.started","activity_id":"phase-1","kind":"response","title":"prefilling_context","progress":{"done":10,"total":-1,"percent":10}}`,
		`{"type":"activity.started","activity_id":"phase-1","kind":"response","title":"prefilling_context","progress":{"cached":-5,"percent":10}}`,
		`{"type":"activity.updated","activity_id":"phase-1","detail":"prefilling_context","progress":{"percent":-1}}`,
		`{"type":"activity.updated","activity_id":"phase-1","detail":"prefilling_context","progress":{"percent":101}}`,
		`{"type":"activity.updated","activity_id":"phase-1","detail":"prefilling_context","progress":{"unknown":1}}`,
	} {
		if _, err := normalizeOfferedPresentationEvent(json.RawMessage(invalid)); err == nil {
			t.Fatalf("expected invalid progress payload %s to be rejected", invalid)
		}
	}
}

func TestTaskPresentationPreservesBoundedActivityKindForDelegatedPythonAndShell(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name            string
		raw             string
		wantKind        string
		forbiddenTokens []string
	}{
		{
			name:            "delegated python via bash code block preserves python enum without command leak",
			raw:             `{"type":"activity.started","activity_id":"cmd-py-1","kind":"command","title":"Bash","content":[{"format":"code","label":"Command","content":"API_KEY=secret123 uv run --with pandas scripts/analyze.py"}]}`,
			wantKind:        "python",
			forbiddenTokens: []string{"API_KEY", "secret123", "analyze.py", `"content"`},
		},
		{
			name:            "delegated bash-only preserves shell enum without command leak",
			raw:             `{"type":"activity.started","activity_id":"cmd-sh-1","kind":"command","title":"Bash","content":[{"format":"json","label":"Input","content":"{\"command\":\"TOKEN=topsecret pnpm test\"}"}]}`,
			wantKind:        "shell",
			forbiddenTokens: []string{"TOKEN", "topsecret", "pnpm", `"content"`},
		},
		{
			name:            "delegated non-shell read omits tool_activity_kind",
			raw:             `{"type":"activity.started","activity_id":"read-1","kind":"read","title":"Read","content":[{"format":"text","content":"/private/secret.txt"}]}`,
			wantKind:        "",
			forbiddenTokens: []string{"/private/secret.txt", `"content"`, `"tool_activity_kind"`},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			event, err := normalizeOfferedPresentationEvent(json.RawMessage(tc.raw))
			if err != nil {
				t.Fatalf("normalizeOfferedPresentationEvent: %v", err)
			}
			public, err := taskPublicPresentationEvent(event)
			if err != nil {
				t.Fatalf("taskPublicPresentationEvent: %v", err)
			}
			for _, forbidden := range tc.forbiddenTokens {
				if strings.Contains(string(public.Payload), forbidden) {
					t.Fatalf("public payload leaked %q: %s", forbidden, public.Payload)
				}
			}
			if _, err := normalizeOfferedPresentationEvent(public.Payload); err != nil {
				t.Fatalf("redacted public payload failed strict validation: %v (%s)", err, public.Payload)
			}
			if got := string(ClassifyPresentationEventActivityKind(public.Payload)); got != tc.wantKind {
				t.Fatalf("ClassifyPresentationEventActivityKind(redacted) = %q, want %q (payload=%s)", got, tc.wantKind, public.Payload)
			}
		})
	}

	// Untrusted caller cannot inject out-of-bounds tool_activity_kind values.
	for _, invalid := range []string{
		`{"type":"activity.started","activity_id":"cmd-bad-1","kind":"command","title":"Bash","tool_activity_kind":"bash"}`,
		`{"type":"activity.started","activity_id":"cmd-bad-2","kind":"command","title":"Bash","tool_activity_kind":""}`,
		`{"type":"activity.started","activity_id":"cmd-bad-3","kind":"command","title":"Bash","tool_activity_kind":"rm -rf /"}`,
	} {
		if _, err := normalizeOfferedPresentationEvent(json.RawMessage(invalid)); err == nil {
			t.Fatalf("expected invalid tool_activity_kind payload %s to be rejected", invalid)
		}
	}
}
