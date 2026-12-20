package integration_test

import (
	"fmt"
	"net/http"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func taskBudgetRequest(t *testing.T, env *testEnv, client *http.Client, id string, change *httpapi.TaskBudgetChange) httpapi.TaskBudget {
	t.Helper()
	method := http.MethodGet
	var payload any
	if change != nil {
		method = http.MethodPut
		payload = change
	}
	status, _, body := env.request(client, method, "/v0/tasks/"+id+"/budget", payload, "")
	if status != http.StatusOK {
		t.Fatalf("%s budget=%d %s", method, status, body)
	}
	var view httpapi.TaskBudget
	decode(t, body, &view)
	return view
}

func TestTaskBudgetParallelChildrenRestartAndTopUp(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, room := newAgentCLIIdentity(t)
	root := createDelegatedTask(t, env, issued, "budget-root", "Research", "Gather results.", room).TaskID
	if view := taskBudgetRequest(t, env, alice, root, nil); view.State != "unlimited" || view.Revision != 0 {
		t.Fatalf("default=%+v", view)
	}
	worker := claimDelegatedTask(t, env, root, "first")
	first := worker.startTurn("run-root")
	insertAlterEgoLocalRun(t, env, root, "run-root", "Done")
	worker.endTurn(first, "run-root", "succeeded", "")
	worker.advance()
	q := store.New(env.pool)
	record := func(run string, amount int) {
		t.Helper()
		for _, want := range []int64{1, 0} {
			n, err := q.RecordAgentLocalRunUsage(t.Context(), store.RecordAgentLocalRunUsageParams{
				RunID: run, OperationID: "op-" + run, Usage: []byte(fmt.Sprintf(`[{"input":%d,"cache_read":2,"cache_write":3,"output":5,"reasoning":4,"last":{"input":2}}]`, amount-10)),
			})
			if err != nil || n != want {
				t.Fatalf("usage=%d want=%d err=%v", n, want, err)
			}
		}
	}
	record("run-root", 80)
	link := func(suffix string) string {
		t.Helper()
		child := createDelegatedTask(t, env, issued, "budget-"+suffix, "Check "+suffix, "Check results.", room).TaskID
		var version int64
		if err := env.pool.QueryRow(t.Context(), `SELECT version FROM work_items WHERE id=$1`, child).Scan(&version); err != nil {
			t.Fatal(err)
		}
		code, _, body := env.request(alice, http.MethodPatch, "/v0/work-items/"+child, map[string]any{"parent_work_item_id": root, "expected_version": version}, "budget-link-"+suffix)
		if code != http.StatusOK {
			t.Fatalf("link=%d %s", code, body)
		}
		return child
	}
	a := link("a")
	change := httpapi.TaskBudgetChange{Limit: 100, Unit: "tokens"}
	if v := taskBudgetRequest(t, env, alice, root, &change); v.State != "near_limit" || v.Used != 80 || v.Remaining != 20 || len(v.Sources) != 2 {
		t.Fatalf("near=%+v", v)
	}
	b := link("b")
	for _, child := range []string{a, b} {
		insertAlterEgoLocalRun(t, env, child, "past-"+child, "Done")
		record("past-"+child, 11)
	}
	if v := taskBudgetRequest(t, env, alice, b, nil); v.RootTaskId != root || len(v.Sources) != 3 || v.Used != 102 || v.State != "exhausted" || v.Remaining != 0 {
		t.Fatalf("shared=%+v", v)
	}
	pending := map[string]string{}
	var wg sync.WaitGroup
	for i := range 2 {
		bundle := claimTaskWorker(t, env, fmt.Sprintf("budget-worker-%d", i))
		effect := taskEffectByOperation(t, bundle, "submit_agent_turn", "pending")
		pending[bundle.Execution.TaskID] = effect.ID
		wg.Go(func() {
			w := delegatedTaskWorker{t: t, env: env, taskID: bundle.Execution.TaskID, bundle: bundle}
			w.transition("begin_effect_dispatch", map[string]any{"effect_id": effect.ID})
			if w.bundle.Lease != nil {
				t.Errorf("exhausted Task retained lease")
			}
		})
	}
	wg.Wait()
	if len(pending) != 2 || countRows(t, env, `SELECT count(*) FROM work_items WHERE task_execution_reason_code='budget_exhausted' AND state='waiting'`) != 2 {
		t.Fatal("sibling dispatch was not parked")
	}
	sendDelegatedTask(t, env, issued, room, "queue-while-parked", a, "Add a timeline.", false)
	claimTaskWorkerEmpty(t, env, "still-parked")
	if _, err := env.pool.Exec(t.Context(), `UPDATE task_budget_members SET paused_at=paused_at-interval '2 days' WHERE task_id=$1`, a); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE task_attempts SET deadline_at=clock_timestamp()-interval '1 day' WHERE task_id=$1`, a); err != nil {
		t.Fatal(err)
	}
	env.server.Close()
	env, alice = newTaskWorkerEnvWithDatabase(t, env.databaseURL)
	claimTaskWorkerEmpty(t, env, "restart")
	if v := taskBudgetRequest(t, env, alice, root, nil); v.State != "exhausted" || v.Used != 102 {
		t.Fatalf("reloaded=%+v", v)
	}
	change.ExpectedRevision = 1
	change.Limit = 101
	taskBudgetRequest(t, env, alice, root, &change)
	claimTaskWorkerEmpty(t, env, "insufficient")
	change.ExpectedRevision = 2
	change.Limit = 200
	for range 2 {
		if v := taskBudgetRequest(t, env, alice, root, &change); v.Revision != 3 || v.Remaining != 98 || v.Used != 102 {
			t.Fatalf("top-up=%+v", v)
		}
	}
	for range 2 {
		bundle := claimTaskWorker(t, env, "resumed")
		id := bundle.Execution.TaskID
		w := delegatedTaskWorker{t: t, env: env, taskID: id, bundle: bundle}
		w.advance()
		effectID := w.startTurn("new-" + id)
		if pending[id] != effectID {
			t.Fatalf("resumed wrong effect: %s", effectID)
		}
		delete(pending, id)
	}
	if len(pending) > 0 || countRows(t, env, `SELECT count(*) FROM task_effects WHERE task_id=$1 AND operation='submit_agent_turn' AND id=$2 AND status='succeeded'`, root, first) != 1 || countRows(t, env, `SELECT count(*) FROM task_effects WHERE task_id=$1 AND operation='submit_agent_turn'`, root) != 1 {
		t.Fatal("completed work replayed")
	}
}

func TestTaskBudgetTimeEndAndAuthorization(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, room := newAgentCLIIdentity(t)
	id := createDelegatedTask(t, env, issued, "budget-time", "Time", "Collect examples.", room).TaskID
	insertAlterEgoLocalRun(t, env, id, "past-run", "Done")
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET started_at=finished_at-interval '10 seconds' WHERE run_id='past-run'`); err != nil {
		t.Fatal(err)
	}
	req := httpapi.TaskBudgetChange{Unit: "seconds", Limit: 10}
	bob := seedPeerHuman(t, env)
	if code, body := putRoomMember(t, env, alice, room, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("membership=%d %s", code, body)
	}
	path := "/v0/tasks/" + id + "/budget"
	for _, client := range []*http.Client{bob, seedOtherTenantHuman(t, env)} {
		for _, method := range []string{http.MethodGet, http.MethodPut} {
			if status, _, _ := env.request(client, method, path, req, ""); status != http.StatusNotFound {
				t.Fatalf("%s unauthorized=%d", method, status)
			}
		}
	}
	for _, invalid := range []map[string]any{
		{"unit": "seconds", "limit": 10, "ended": false},
		{"unit": "seconds", "limit": 10, "ended": false, "expected_revision": 0, "prompt": "run this"},
	} {
		if status, _, _ := env.request(alice, http.MethodPut, path, invalid, ""); status != http.StatusBadRequest {
			t.Fatalf("invalid change=%d", status)
		}
	}
	if v := taskBudgetRequest(t, env, alice, id, &req); v.Used != 10 || v.State != "exhausted" || v.Sources[0].Unmetered != 1 {
		t.Fatalf("elapsed=%+v", v)
	}
	w := claimDelegatedTask(t, env, id, "budget-time")
	effect := taskEffectByOperation(t, w.bundle, "submit_agent_turn", "pending")
	lease, execution := w.bundle.Lease, w.bundle.Execution
	if code, _, _ := taskWorkerJSONRequest(t, env, http.MethodPost, "/v0/task-executions/"+id+"/transitions", teamHubInternalToken, map[string]any{
		"worker_id": lease.WorkerID, "lease_generation": lease.LeaseGeneration, "execution_generation": execution.Generation,
		"expected_execution_revision": execution.ExecutionRevision, "expected_control_revision": execution.ControlRevision,
		"transition": "record_agent_turn", "operation_id": "bypass", "payload": map[string]any{
			"effect_id": effect.ID, "participant_runs": []map[string]any{{
				"actor_id": "actor_acme_official", "agent_management_id": acmeOfficialAgentManagementID, "agent_run_ref": "bypass",
			}},
		},
	}, taskLeaseHeader(lease.LeaseToken)); code != http.StatusConflict {
		t.Fatalf("skipped dispatch admission=%d", code)
	}
	w.transition("begin_effect_dispatch", map[string]any{"effect_id": effect.ID})
	req.ExpectedRevision = 1
	if _, err := env.pool.Exec(t.Context(), `UPDATE work_items SET external_taint='{"tainted":true}' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	req.Limit = 30
	if status, _, _ := env.request(alice, http.MethodPut, path, req, ""); status != http.StatusForbidden {
		t.Fatalf("resuming untrusted work=%d", status)
	}
	req.Limit = 10
	req.Ended = true
	if v := taskBudgetRequest(t, env, alice, id, &req); v.State != "ended" {
		t.Fatalf("ended=%+v", v)
	}
	assertDelegatedTaskState(t, env, id, "canceled", "stopped")
	if countRows(t, env, `SELECT count(*) FROM task_effects WHERE id=$1 AND status='canceled'`, effect.ID) != 1 {
		t.Fatal("parked effect not canceled")
	}
	req.ExpectedRevision = 0
	if status, _, _ := env.request(alice, http.MethodPut, path, req, ""); status != http.StatusConflict {
		t.Fatalf("stale change=%d", status)
	}
}

func TestTaskBudgetExplicitDelegations(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, room := newAgentCLIIdentity(t)
	root := createDelegatedTask(t, env, issued, "group-budget", "Make a plan", "Plan.", room).TaskID
	sibling := createDelegatedTask(t, env, issued, "group-sibling", "Review the plan", "Review.", room).TaskID
	v := taskBudgetRequest(t, env, alice, root, nil)
	if v.Candidates == nil || len(*v.Candidates) != 1 || (*v.Candidates)[0].TaskId != sibling || len(v.Sources) != 1 {
		t.Fatalf("candidates=%+v", v)
	}
	change := httpapi.TaskBudgetChange{Unit: "tokens", Limit: 80, IncludeTaskIds: &[]string{"not-a-delegation"}}
	if code, _, _ := env.request(alice, http.MethodPut, "/v0/tasks/"+root+"/budget", change, ""); code != http.StatusConflict {
		t.Fatalf("invalid sibling=%d", code)
	}
	change.IncludeTaskIds = &[]string{sibling}
	for range 2 {
		v = taskBudgetRequest(t, env, alice, root, &change)
		if v.Revision != 1 || len(v.Sources) != 2 || v.Candidates != nil {
			t.Fatalf("grouped=%+v", v)
		}
	}
	if code, _, _ := env.request(alice, http.MethodPut, "/v0/tasks/"+sibling+"/budget", change, ""); code != http.StatusForbidden {
		t.Fatalf("child override=%d", code)
	}
}

func TestTaskBudgetDelegationFromWorkRoom(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, room := newAgentCLIIdentity(t)
	root := createDelegatedTask(t, env, issued, "room-budget", "Collect data", "Collect.", room).TaskID
	change := httpapi.TaskBudgetChange{Unit: "tokens", Limit: 80}
	taskBudgetRequest(t, env, alice, root, &change)
	var workRoom string
	if err := env.pool.QueryRow(t.Context(), `SELECT room_id FROM work_item_room_links WHERE work_item_id=$1 AND link_type='work'`, root).Scan(&workRoom); err != nil {
		t.Fatal(err)
	}
	child := createDelegatedTask(t, env, issued, "room-delegation", "Check data", "Check.", workRoom).TaskID
	if v := taskBudgetRequest(t, env, alice, child, nil); v.RootTaskId != root || len(v.Sources) != 2 || v.Limit != change.Limit {
		t.Fatalf("Work Room delegation did not inherit the budget: %+v", v)
	}
}
