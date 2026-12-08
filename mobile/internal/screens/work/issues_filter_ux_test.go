package work

import (
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestIssueFilterDefaultsToActiveAndIncludesWaitingForApproval(t *testing.T) {
	scr := New(Deps{})
	defer scr.Close()

	humanMe := api.ActorRef{ID: "actor_human_me", Kind: "human", DisplayName: "Admin"}
	agentCoord := api.ActorRef{ID: "actor_coord", Kind: "agent", DisplayName: "Coordinator"}
	archivedAt := time.Now().UTC()

	items := []api.WorkItem{
		{
			ID:        "wi_human",
			Number:    1,
			Kind:      "issue",
			Title:     "Human owned open item",
			State:     "open",
			CreatedBy: humanMe,
		},
		{
			ID:        "wi_agent_auto",
			Number:    2,
			Kind:      "task",
			Title:     "Autonomous agent task",
			State:     "in_progress",
			CreatedBy: agentCoord,
		},
		{
			ID:        "wi_agent_approval",
			Number:    3,
			Kind:      "task",
			Title:     "In-progress task blocked on approval",
			State:     "in_progress",
			CreatedBy: agentCoord,
			TaskExecution: &api.WorkItemTaskExecutionSummary{
				Status: api.TenantRunningTaskStatusWaitingForApproval,
			},
		},
		{
			ID:        "wi_explicit_waiting",
			Number:    4,
			Kind:      "issue",
			Title:     "Explicit waiting issue",
			State:     "waiting",
			CreatedBy: humanMe,
		},
		{
			ID:        "wi_resolved",
			Number:    5,
			Kind:      "issue",
			Title:     "Resolved item",
			State:     "resolved",
			CreatedBy: humanMe,
		},
		{
			ID:         "wi_archived",
			Number:     6,
			Kind:       "issue",
			Title:      "Archived item",
			State:      "open",
			CreatedBy:  humanMe,
			ArchivedAt: &archivedAt,
		},
	}

	if scr.issueFilter != 0 {
		t.Fatalf("expected default issueFilter=0 (Active), got %d", scr.issueFilter)
	}
	active := scr.filterWorkItems(items)
	if len(active) != 4 {
		t.Fatalf("expected 4 active items (including autonomous agent tasks), got %d: %+v", len(active), active)
	}

	// Waiting filter (4) includes BOTH state=="waiting" AND in_progress items whose
	// task execution is waiting_for_approval.
	scr.issueFilter = 4
	waiting := scr.filterWorkItems(items)
	if len(waiting) != 2 {
		t.Fatalf("expected 2 waiting items (explicit waiting + waiting_for_approval), got %d: %+v", len(waiting), waiting)
	}
	seen := map[string]bool{}
	for _, wi := range waiting {
		seen[wi.ID] = true
	}
	if !seen["wi_agent_approval"] || !seen["wi_explicit_waiting"] {
		t.Fatalf("expected wi_agent_approval and wi_explicit_waiting, got %+v", seen)
	}
}
