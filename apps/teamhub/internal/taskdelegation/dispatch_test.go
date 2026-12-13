package taskdelegation

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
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
	noWorktree := taskexecution.TaskWorktreeSpec{}
	selfEmpty, err := hashCreateRequest("Audit", "Check repo", "actor_coord", resolveTargetAgentID("actor_coord", ""), noWorktree, "", "")
	if err != nil {
		t.Fatal(err)
	}
	selfExplicit, err := hashCreateRequest("Audit", "Check repo", "actor_coord", resolveTargetAgentID("actor_coord", "self"), noWorktree, "", "")
	if err != nil {
		t.Fatal(err)
	}
	selfActor, err := hashCreateRequest("Audit", "Check repo", "actor_coord", "actor_coord", noWorktree, "", "")
	if err != nil {
		t.Fatal(err)
	}
	specA, err := hashCreateRequest("Audit", "Check repo", "actor_coord", "actor_spec_a", noWorktree, "", "")
	if err != nil {
		t.Fatal(err)
	}
	specB, err := hashCreateRequest("Audit", "Check repo", "actor_coord", "actor_spec_b", noWorktree, "", "")
	if err != nil {
		t.Fatal(err)
	}
	withWorktree, err := hashCreateRequest("Audit", "Check repo", "actor_coord", "actor_coord", taskexecution.TaskWorktreeSpec{Enabled: true}, "", "")
	if err != nil {
		t.Fatal(err)
	}
	withWorktreeBase, err := hashCreateRequest("Audit", "Check repo", "actor_coord", "actor_coord", taskexecution.TaskWorktreeSpec{Enabled: true, BaseBranch: "main"}, "", "")
	if err != nil {
		t.Fatal(err)
	}
	withWikiAuto, err := hashCreateRequest("Audit", "Check repo", "actor_coord", "actor_coord", noWorktree, "auto", "")
	if err != nil {
		t.Fatal(err)
	}
	withWikiProject, err := hashCreateRequest("Audit", "Check repo", "actor_coord", "actor_coord", noWorktree, "lingerx", "")
	if err != nil {
		t.Fatal(err)
	}
	withCrewScenario, err := hashCreateRequest("Audit", "Check repo", "actor_coord", "actor_coord", noWorktree, "", "cscn_release")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(selfEmpty, selfExplicit) || !bytes.Equal(selfEmpty, selfActor) {
		t.Fatal("equivalent self delegation targets must share an idempotency hash")
	}
	if bytes.Equal(selfEmpty, specA) {
		t.Fatal("self and specialist delegation requests must hash differently")
	}
	if bytes.Equal(specA, specB) {
		t.Fatal("distinct specialist targets must hash differently")
	}
	if bytes.Equal(selfEmpty, withWorktree) {
		t.Fatal("worktree-isolated and non-worktree requests must hash differently")
	}
	if bytes.Equal(withWorktree, withWorktreeBase) {
		t.Fatal("worktree requests with different base branches must hash differently")
	}
	if bytes.Equal(selfEmpty, withWikiAuto) {
		t.Fatal("wiki-context and non-wiki-context requests must hash differently")
	}
	if bytes.Equal(withWikiAuto, withWikiProject) {
		t.Fatal("distinct wiki-context selectors must hash differently")
	}
	if bytes.Equal(selfEmpty, withCrewScenario) {
		t.Fatal("crew-scenario and plain task requests must hash differently")
	}
}

func TestDispatchRejectsSelfLiteralInAllModes(t *testing.T) {
	svc := New(nil, nil)
	validInv := "agent-invocation-sha256:" + strings.Repeat("a", 64)
	for _, mode := range []string{"", DispatchModeDirect, DispatchModeTask} {
		_, err := svc.Dispatch(context.Background(), "token", DispatchInput{
			InvocationID: validInv,
			AgentID:      "self",
			Mode:         mode,
			Content:      "Run audit",
		})
		if !errors.Is(err, ErrInvalid) {
			t.Fatalf("Dispatch(mode=%q, agent_id=self) err=%v, want ErrInvalid", mode, err)
		}
	}
}
