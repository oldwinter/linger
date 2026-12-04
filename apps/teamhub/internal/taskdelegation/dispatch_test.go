package taskdelegation

import (
	"bytes"
	"strings"
	"testing"
)

func TestDeriveDispatchTaskTitle(t *testing.T) {
	longLine := strings.Repeat("a", 150)
	for _, tc := range []struct {
		name    string
		content string
		want    string
	}{
		{name: "heading stripped", content: "## Audit Q4 rollout\nCheck metrics.", want: "Audit Q4 rollout"},
		{name: "bullet and whitespace normalized", content: "\n  -   Verify   CI   pipeline  \nDetails", want: "Verify CI pipeline"},
		{name: "blank fallback", content: "   \n#   \n", want: "Dispatched task"},
		{name: "truncated to 120 runes", content: longLine, want: strings.Repeat("a", 117) + "..."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := deriveDispatchTaskTitle(tc.content); got != tc.want {
				t.Fatalf("deriveDispatchTaskTitle=%q want=%q", got, tc.want)
			}
		})
	}
}

func TestResolveTargetAgentID(t *testing.T) {
	if got := resolveTargetAgentID("actor_coord", ""); got != "actor_coord" {
		t.Fatalf("empty target=%q", got)
	}
	if got := resolveTargetAgentID("actor_coord", " self "); got != "actor_coord" {
		t.Fatalf("self target=%q", got)
	}
	if got := resolveTargetAgentID("actor_coord", " actor_spec "); got != "actor_spec" {
		t.Fatalf("specialist target=%q", got)
	}
}

func TestHashCreateRequestDistinguishesSpecialistTarget(t *testing.T) {
	selfHash, err := hashCreateRequest("Audit", "Check repo", "actor_coord", "actor_coord")
	if err != nil {
		t.Fatal(err)
	}
	specHash, err := hashCreateRequest("Audit", "Check repo", "actor_coord", "actor_spec")
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(selfHash, specHash) {
		t.Fatal("self and specialist delegation requests must hash differently")
	}
}
