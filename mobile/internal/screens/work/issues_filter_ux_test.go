package work

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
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
			ID:        "wi_resolved_stale_exec",
			Number:    7,
			Kind:      "task",
			Title:     "Resolved task with stale waiting_for_approval execution",
			State:     "resolved",
			CreatedBy: agentCoord,
			TaskExecution: &api.WorkItemTaskExecutionSummary{
				Status: api.TenantRunningTaskStatusWaitingForApproval,
			},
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
		{
			ID:         "wi_archived_waiting",
			Number:     8,
			Kind:       "task",
			Title:      "Archived waiting task",
			State:      "waiting",
			CreatedBy:  agentCoord,
			ArchivedAt: &archivedAt,
			TaskExecution: &api.WorkItemTaskExecutionSummary{
				Status: api.TenantRunningTaskStatusWaitingForApproval,
			},
		},
	}

	if scr.issueFilter != 0 {
		t.Fatalf("expected default issueFilter=0 (Active), got %d", scr.issueFilter)
	}
	active := scr.filterWorkItems(items)
	if len(active) != 4 {
		t.Fatalf("expected 4 active items (including autonomous agent tasks), got %d: %+v", len(active), active)
	}

	// Waiting filter (4) includes BOTH state=="waiting" AND active items whose
	// task execution is waiting_for_approval, while excluding resolved and archived items.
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
	if seen["wi_resolved_stale_exec"] || seen["wi_archived_waiting"] {
		t.Fatalf("resolved or archived items must not leak into Waiting filter: %+v", seen)
	}
}

func TestIssue667WorkItemDetailAsyncIgnoresStaleCrossItemResponse(t *testing.T) {
	aEntered := make(chan struct{})
	releaseA := make(chan struct{})
	var aOnce sync.Once

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		p := r.URL.Path
		if strings.Contains(p, "/work-items/wi_a") {
			aOnce.Do(func() { close(aEntered) })
			<-releaseA
		}
		switch p {
		case "/v0/work-items/wi_a":
			_ = json.NewEncoder(w).Encode(api.WorkItem{ID: "wi_a", Number: 1, Kind: "task", Title: "Item A", State: "in_progress"})
		case "/v0/work-items/wi_a/comments":
			_ = json.NewEncoder(w).Encode(api.WorkItemCommentPage{
				Items: []api.WorkItemComment{{ID: "cm_a", Body: "Comment from A"}},
			})
		case "/v0/work-items/wi_a/timeline":
			_ = json.NewEncoder(w).Encode(api.WorkItemTimelinePage{
				Items: []api.WorkItemTimelineEntry{{Type: "activity", Activity: &api.WorkItemActivity{ID: "act_a", Kind: "created"}}},
			})
		case "/v0/tasks/wi_a/execution":
			_ = json.NewEncoder(w).Encode(api.TaskExecutionProjection{Status: "waiting_for_approval", Generation: 1})
		case "/v0/tasks/wi_a/conversation":
			_ = json.NewEncoder(w).Encode(api.TaskConversation{Inputs: []api.TaskConversationInput{{ID: "in_a", Body: "Input A"}}})
		case "/v0/tasks/wi_a/runtime-presentation-runs":
			_ = json.NewEncoder(w).Encode(api.TaskRuntimePresentationRunPage{ActiveItems: []api.RoomRunStatus{{RunID: "run_a"}}})
		case "/v0/work-items/wi_b":
			_ = json.NewEncoder(w).Encode(api.WorkItem{ID: "wi_b", Number: 2, Kind: "task", Title: "Item B", State: "open"})
		case "/v0/work-items/wi_b/comments":
			_ = json.NewEncoder(w).Encode(api.WorkItemCommentPage{
				Items: []api.WorkItemComment{{ID: "cm_b", Body: "Comment from B"}},
			})
		case "/v0/work-items/wi_b/timeline":
			_ = json.NewEncoder(w).Encode(api.WorkItemTimelinePage{
				Items: []api.WorkItemTimelineEntry{{Type: "activity", Activity: &api.WorkItemActivity{ID: "act_b", Kind: "created"}}},
			})
		case "/v0/tasks/wi_b/execution":
			_ = json.NewEncoder(w).Encode(api.TaskExecutionProjection{Status: "running", Generation: 2})
		case "/v0/tasks/wi_b/conversation":
			_ = json.NewEncoder(w).Encode(api.TaskConversation{Inputs: []api.TaskConversationInput{{ID: "in_b", Body: "Input B"}}})
		case "/v0/tasks/wi_b/runtime-presentation-runs":
			_ = json.NewEncoder(w).Encode(api.TaskRuntimePresentationRunPage{ActiveItems: []api.RoomRunStatus{{RunID: "run_b"}}})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Token:          "tok_test",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	notifyCh := make(chan struct{}, 32)
	scr := New(Deps{
		Client:   client,
		TenantID: "ten_1",
		OnNotify: func() {
			select {
			case notifyCh <- struct{}{}:
			default:
			}
		},
	})
	defer scr.Close()

	itemA := api.WorkItem{ID: "wi_a", Number: 1, Kind: "task", Title: "Item A", State: "in_progress"}
	itemB := api.WorkItem{ID: "wi_b", Number: 2, Kind: "task", Title: "Item B", State: "open"}

	// Open A first; wait until A's async RPC is in-flight, then switch to B.
	scr.openWorkItemDetail(itemA)
	select {
	case <-aEntered:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for item A detail request")
	}

	scr.openWorkItemDetail(itemB)

	// Wait for B's detail load to land.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		scr.drainPending()
		if !scr.detailBusy && len(scr.detailComments) == 1 && scr.detailComments[0].ID == "cm_b" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if scr.detailItemID != "wi_b" || len(scr.detailComments) != 1 || scr.detailComments[0].ID != "cm_b" {
		t.Fatalf("expected item B details loaded first, got itemID=%q comments=%+v", scr.detailItemID, scr.detailComments)
	}

	// Now release item A's slow response and drain queued UI callbacks.
	close(releaseA)
	select {
	case <-notifyCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for item A callback to enqueue")
	}
	// Give any remaining goroutine completion a moment, then drain all UI closures.
	time.Sleep(50 * time.Millisecond)
	scr.drainPending()

	if scr.detailItemID != "wi_b" {
		t.Fatalf("detailItemID overwritten: got %q, want wi_b", scr.detailItemID)
	}
	if scr.detailItem == nil || scr.detailItem.ID != "wi_b" {
		t.Fatalf("detailItem overwritten: got %+v", scr.detailItem)
	}
	if len(scr.detailComments) != 1 || scr.detailComments[0].ID != "cm_b" {
		t.Fatalf("detailComments overwritten by stale item A: got %+v", scr.detailComments)
	}
	if len(scr.detailTimeline) != 1 || scr.detailTimeline[0].Activity == nil || scr.detailTimeline[0].Activity.ID != "act_b" {
		t.Fatalf("detailTimeline overwritten by stale item A: got %+v", scr.detailTimeline)
	}
	if scr.detailTaskExec == nil || scr.detailTaskExec.Status != "running" || scr.detailTaskExec.Generation != 2 {
		t.Fatalf("detailTaskExec overwritten by stale item A: got %+v", scr.detailTaskExec)
	}
	if scr.detailTaskConv == nil || len(scr.detailTaskConv.Inputs) != 1 || scr.detailTaskConv.Inputs[0].ID != "in_b" {
		t.Fatalf("detailTaskConv overwritten by stale item A: got %+v", scr.detailTaskConv)
	}
	if scr.detailTaskRuns == nil || len(scr.detailTaskRuns.ActiveItems) != 1 || scr.detailTaskRuns.ActiveItems[0].RunID != "run_b" {
		t.Fatalf("detailTaskRuns overwritten by stale item A: got %+v", scr.detailTaskRuns)
	}
}
