package integration_test

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

func TestWorkItemAcceptanceReworkAndResubmission(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, owner := newWorkItemAgentEnv(t)
	other := seedPeerHuman(t, env)
	const agent = "actor_acme_official"
	status, _, body := env.request(owner, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind": "issue", "title": "Verify the release", "assignee_actor_ids": []string{agent},
		"deliverables": []map[string]string{{"kind": "report", "label": "Build", "summary": "12 checks passed"}},
	}, "acceptance-create")
	if status != 201 {
		t.Fatalf("create %d %s", status, body)
	}
	var parent workItemResponse
	decode(t, body, &parent)
	path := "/v0/work-items/" + parent.ID
	endpoint := path + "/acceptance"
	get := func() workitem.Acceptance {
		t.Helper()
		status, _, body := env.request(owner, http.MethodGet, endpoint, nil, "")
		if status != 200 {
			t.Fatalf("get review %d %s", status, body)
		}
		var current workitem.Acceptance
		decode(t, body, &current)
		return current
	}
	review := get()
	if review.Revision != 0 || len(review.Evidence) != 1 || review.Evidence[0].Kind != "check" || review.AgentID != agent {
		t.Fatalf("initial review %+v", review)
	}
	seq := 0
	change := func(action string, params map[string]any, want int) {
		t.Helper()
		seq++
		if params == nil {
			params = map[string]any{}
		}
		params["revision"], params["item_version"], params["action"] = review.Revision, review.ItemVersion, action
		key := fmt.Sprintf("review-change-%d", seq)
		status, _, body := env.request(owner, http.MethodPost, endpoint, params, key)
		if status != want {
			t.Fatalf("%s status=%d want %d body=%s", action, status, want, body)
		}
		if want == 204 {
			if action == "rework" || action == "accept" {
				status, h, body := env.request(owner, http.MethodPost, endpoint, params, key)
				if status != 204 || h.Get("Idempotent-Replay") != "true" {
					t.Fatalf("%s replay %d %s", action, status, body)
				}
				if status, _, _ := env.request(owner, http.MethodPost, endpoint, params, key+"-raced"); status != 409 {
					t.Fatalf("stale %s %d", action, status)
				}
			}
			review = get()
		}
	}
	change("add", map[string]any{"text": "Build checks"}, 204)
	change("add", map[string]any{"text": "Draft"}, 204)
	first, second := review.Rows[0].ID, review.Rows[1].ID
	change("edit", map[string]any{"row_id": second, "text": "Test report"}, 204)
	if status, _, _ := env.request(other, http.MethodGet, endpoint, nil, ""); status != 403 {
		t.Fatalf("other read %d", status)
	}
	if status, _, _ := env.request(other, http.MethodPost, endpoint, map[string]any{"action": "add", "text": "Other", "revision": review.Revision, "item_version": 1}, "other-change"); status != 403 {
		t.Fatalf("other change %d", status)
	}
	closeInput := map[string]any{"expected_version": 1, "state": "resolved", "resolution": "completed", "force": true, "force_reason": "skip"}
	if status, _, body := env.request(owner, http.MethodPost, path+"/transitions", closeInput, "review-bypass"); status != 409 || !strings.Contains(string(body), "WORK_ITEM_ACCEPTANCE_REQUIRED") {
		t.Fatalf("force bypass %d %s", status, body)
	}
	agentPath := "/v0/agents/" + acmeOfficialAgentManagementID + "/work-items/"
	if status, _, body := agentWorkItemRequest(t, env, http.MethodPost, agentPath+parent.ID+"/transitions", teamHubInternalToken, "agent-bypass", map[string]any{"expected_version": 1, "state": "resolved"}); status != 409 {
		t.Fatalf("agent bypass %d %s", status, body)
	}
	change("pass", map[string]any{"row_id": first, "confirmed": true}, 409)
	change("bind", map[string]any{"row_id": first, "evidence_key": "foreign"}, 409)
	change("bind", map[string]any{"row_id": first, "evidence_key": review.Evidence[0].Key}, 204)
	change("pass", map[string]any{"row_id": first}, 409)
	change("pass", map[string]any{"row_id": first, "confirmed": true}, 204)
	change("missing", map[string]any{"row_id": second, "text": "Attach failed cases"}, 204)
	change("accept", map[string]any{"confirmed": true}, 409)
	change("rework", map[string]any{"agent_id": agent}, 409)
	change("rework", map[string]any{"agent_id": "someone-else", "confirmed": true}, 409)
	change("rework", map[string]any{"agent_id": agent, "confirmed": true}, 204)
	childID := review.Rows[1].ReworkID
	if childID == "" || !review.OpenRework || review.Rows[1].Status != "pending" || review.Rows[0].Status != "passed" {
		t.Fatalf("after rework %+v", review)
	}
	status, _, body = agentWorkItemRequest(t, env, http.MethodGet, agentPath+childID, teamHubInternalToken, "", nil)
	if status != 200 {
		t.Fatalf("agent child %d %s", status, body)
	}
	var child workitem.Item
	decode(t, body, &child)
	if child.Kind != "task" || child.ParentWorkItemID == nil || *child.ParentWorkItemID != parent.ID || len(child.Assignees) != 1 || child.Assignees[0].Actor.ID != agent || child.TaskExecution != nil || !strings.Contains(child.Description, "Attach failed cases") || strings.Contains(child.Description, "Build checks") {
		t.Fatalf("child %+v", child)
	}
	status, _, body = agentWorkItemRequest(t, env, http.MethodPost, agentPath+childID+"/comments", teamHubInternalToken, "resubmit", map[string]any{
		"body": "All failures explained", "segments": []map[string]string{{"type": "text", "content": "All failures explained"}},
	})
	if status != 201 {
		t.Fatalf("resubmit %d %s", status, body)
	}
	review = get()
	if len(review.Evidence) != 2 || review.Evidence[1].Detail != "All failures explained" {
		t.Fatalf("missing submitted evidence %+v", review)
	}
	change("bind", map[string]any{"row_id": second, "evidence_key": review.Evidence[1].Key}, 204)
	change("pass", map[string]any{"row_id": second, "confirmed": true}, 204)
	change("accept", map[string]any{"confirmed": true}, 409)
	transitionWorkItem(t, env, owner, childID, child.Version, "resolved", "completed", "child-done")
	change("accept", nil, 409)
	change("accept", map[string]any{"confirmed": true}, 204)
	if review.OpenRework || review.History[len(review.History)-1].Action != "accept" || review.History[5].Row.Note != "Attach failed cases" {
		t.Fatalf("history %+v", review.History)
	}
	status, _, body = env.request(owner, http.MethodGet, path, nil, "")
	var final workitem.Item
	decode(t, body, &final)
	if status != 200 || final.State != "resolved" || final.Resolution == nil || *final.Resolution != "completed" || len(final.ChildWorkItems) != 1 {
		t.Fatalf("final %+v", final)
	}
}

func TestWorkItemAcceptanceStaleEvidence(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, owner := newRoomDocumentRealtimeEnv(t)
	item := createLinkedWorkItem(t, env, owner, "evidence", "")
	path := "/v0/work-items/" + item.ID
	status, _, body := requestUnifiedDocumentMultipart(t, env, owner, path+"/documents/uploads", "review-upload",
		map[string]string{"filename": "proof.txt", "representation_format": "plain_text", "media_type": "text/plain"},
		"proof.txt", []byte("Reviewable proof"))
	if status != 201 {
		t.Fatalf("upload %d %s", status, body)
	}
	status, _, body = env.request(owner, http.MethodPost, path+"/comments", map[string]any{
		"body": "First edition", "segments": []map[string]string{{"type": "text", "content": "First edition"}},
	}, "review-comment")
	if status != 201 {
		t.Fatalf("comment %d %s", status, body)
	}
	var comment workItemCommentResponse
	decode(t, body, &comment)
	get := func() workitem.Acceptance {
		t.Helper()
		status, _, body := env.request(owner, http.MethodGet, path+"/acceptance", nil, "")
		if status != 200 {
			t.Fatalf("get %d %s", status, body)
		}
		var review workitem.Acceptance
		decode(t, body, &review)
		return review
	}
	review := get()
	if len(review.Evidence) != 2 || review.Evidence[0].Kind != "document" || review.Evidence[0].Reference == "" || review.Evidence[1].Kind != "comment" {
		t.Fatalf("evidence %+v", review.Evidence)
	}
	for i, action := range []string{"add", "bind", "pass"} {
		input := workitem.AcceptanceChange{Action: action, Revision: review.Revision, ItemVersion: review.ItemVersion, Confirmed: true}
		if i == 0 {
			input.Text = "Check reply"
		} else {
			input.RowID = review.Rows[0].ID
		}
		if i == 1 {
			input.EvidenceKey = review.Evidence[1].Key
		}
		status, _, body := env.request(owner, http.MethodPost, path+"/acceptance", input, "review-"+action)
		if status != 204 {
			t.Fatalf("%s %d %s", action, status, body)
		}
		review = get()
	}
	status, _, body = env.request(owner, http.MethodPatch, path+"/comments/"+comment.ID, map[string]any{
		"expected_version": 1, "body": "Changed", "segments": []map[string]string{{"type": "text", "content": "Changed"}},
	}, "replace-proof")
	if status != 200 {
		t.Fatalf("edit comment %d %s", status, body)
	}
	status, _, body = env.request(owner, http.MethodPost, path+"/acceptance", workitem.AcceptanceChange{Action: "accept", ItemVersion: review.ItemVersion, Revision: review.Revision, Confirmed: true}, "accept-stale")
	if status != 409 {
		t.Fatalf("stale review %d %s", status, body)
	}
	review = get()
	if review.Rows[0].Status != "pending" || review.History[2].Row.Status != "passed" || review.Evidence[1].Detail != "Changed" {
		t.Fatalf("stale projection %+v", review)
	}
}

func TestWorkItemAcceptanceOriginalAssigneeAndConcurrentRework(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, owner := newWorkItemEnv(t)
	seedPeerAgent(t, env, "actor_review_alternate")
	item := createLinkedWorkItem(t, env, owner, "rework-race", "")
	path := "/v0/work-items/" + item.ID
	endpoint := path + "/acceptance"
	assign := func(id string, add bool, key string) {
		t.Helper()
		method, want := http.MethodPut, 200
		if !add {
			method, want = http.MethodDelete, 204
		}
		if status, _, body := env.request(owner, method, path+"/assignments/"+id, nil, key); status != want {
			t.Fatalf("%s assignment %d %s", method, status, body)
		}
	}
	assign("actor_acme_official", true, "assign-original")
	status, _, body := env.request(owner, http.MethodPost, endpoint, workitem.AcceptanceChange{Action: "add", ItemVersion: 1, Text: "Show the fix"}, "race-criterion")
	if status != 204 {
		t.Fatalf("add %d %s", status, body)
	}
	status, _, body = env.request(owner, http.MethodGet, endpoint, nil, "")
	var review workitem.Acceptance
	decode(t, body, &review)
	if status != 200 || len(review.Rows) != 1 {
		t.Fatalf("review %d %s", status, body)
	}
	status, _, body = env.request(owner, http.MethodPost, endpoint, workitem.AcceptanceChange{Action: "missing", ItemVersion: 1, Revision: 1, RowID: review.Rows[0].ID, Text: "Add a regression case"}, "race-missing")
	if status != 204 {
		t.Fatalf("missing %d %s", status, body)
	}
	assign("actor_acme_official", false, "remove-original")
	assign("actor_review_alternate", true, "assign-other")
	change := workitem.AcceptanceChange{Action: "rework", ItemVersion: 1, Revision: 2, AgentID: "actor_review_alternate", Confirmed: true}
	if status, _, body := env.request(owner, http.MethodPost, endpoint, change, "redirect-rework"); status != 409 {
		t.Fatalf("reassignment redirected rework %d %s", status, body)
	}
	assign("actor_review_alternate", false, "remove-other")
	assign("actor_acme_official", true, "restore-original")
	change.AgentID = "actor_acme_official"
	responses := make(chan int, 2)
	for _, key := range []string{"race-first", "race-second"} {
		go func() {
			status, _, _ := env.request(owner, http.MethodPost, endpoint, change, key)
			responses <- status
		}()
	}
	a, b := <-responses, <-responses
	if !((a == 204 && b == 409) || (a == 409 && b == 204)) {
		t.Fatalf("concurrent rework %d %d", a, b)
	}
	var count int
	if err := env.pool.QueryRow(t.Context(), "SELECT count(*) FROM work_items WHERE parent_work_item_id=$1", item.ID).Scan(&count); err != nil || count != 1 {
		t.Fatalf("expected one child, got %d, err %v", count, err)
	}
}

func TestWorkItemAcceptanceDelegatedRunWaitsForHuman(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, owner, issued, roomID := newAgentCLIIdentity(t)
	created := createDelegatedTask(t, env, issued, "review-turn", "Check notes", "Check the notes.", roomID)
	taskID := created.TaskID
	worker := claimDelegatedTask(t, env, taskID, "worker-review")
	effect := worker.startTurn("run-review")
	path := "/v0/work-items/" + taskID
	status, _, body := env.request(owner, http.MethodPost, path+"/comments", map[string]any{
		"body": "Verified notes", "segments": []map[string]string{{"type": "text", "content": "Verified notes"}},
	}, "review-proof")
	if status != http.StatusCreated {
		t.Fatalf("comment %d %s", status, body)
	}
	change := func(action, key string, want int) {
		t.Helper()
		status, _, body := env.request(owner, http.MethodGet, path+"/acceptance", nil, "")
		if status != http.StatusOK {
			t.Fatalf("get delegated review %d %s", status, body)
		}
		var review workitem.Acceptance
		decode(t, body, &review)
		input := workitem.AcceptanceChange{Action: action, ItemVersion: review.ItemVersion, Revision: review.Revision, Confirmed: true}
		switch action {
		case "add":
			input.Text = "Check the notes"
		case "bind":
			input.RowID, input.EvidenceKey = review.Rows[0].ID, review.Evidence[0].Key
		case "pass":
			input.RowID = review.Rows[0].ID
		}
		status, _, body = env.request(owner, http.MethodPost, path+"/acceptance", input, key)
		if status != want {
			t.Fatalf("%s %d %s", action, status, body)
		}
	}
	change("add", "review-add", 204)
	change("bind", "review-bind", 204)
	change("pass", "review-pass", 204)
	change("accept", "review-active", 409)
	insertAlterEgoLocalRun(t, env, taskID, "run-review", "Notes checked.")
	worker.endTurn(effect, "run-review", "succeeded", "")
	worker.advance()
	if countRows(t, env, `SELECT count(*) FROM work_items WHERE id=$1 AND state='in_progress' AND resolution IS NULL
		AND task_execution_status='idle' AND task_execution_reason_code='run_succeeded'`, taskID) != 1 || len(taskReports(t, env, taskID)) != 2 {
		t.Fatal("the run should report success while leaving acceptance to the reviewer")
	}
	status, body = postTaskCommand(t, env, issued, "update", map[string]any{
		"invocation_id": mcpCreationInvocationID("skip-review"), "task_id": taskID, "state": "resolved",
	}, taskDelegationRoomContext(roomID))
	if status != http.StatusConflict {
		t.Fatalf("delegated update bypass %d %s", status, body)
	}
	change("accept", "review-idle", 204)
	assertDelegatedTaskState(t, env, taskID, "idle", "run_succeeded")
}
