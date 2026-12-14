package integration_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

func TestWorkItemHierarchyDeliverablesAndCloseGuard(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, roomID := newAgentCLIIdentity(t)

	// 1. Create parent Work Item with structured deliverables.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":           "issue",
		"title":          "Parent rollout tracker",
		"origin_room_id": roomID,
		"deliverables": []map[string]any{
			{
				"kind":    "pr",
				"label":   "PR #850",
				"ref":     "https://github.com/oldwinter/linger/pull/850",
				"summary": "Phase 3A rollout",
			},
		},
	}, "p3a-parent-create")
	if status != http.StatusCreated {
		t.Fatalf("create parent status=%d body=%s", status, body)
	}
	var parent struct {
		ID           string `json:"id"`
		Number       int64  `json:"number"`
		Version      int64  `json:"version"`
		Deliverables []struct {
			Kind  string `json:"kind"`
			Label string `json:"label"`
		} `json:"deliverables"`
	}
	decode(t, body, &parent)
	if len(parent.Deliverables) != 1 || parent.Deliverables[0].Kind != "pr" {
		t.Fatalf("unexpected parent deliverables: %+v", parent.Deliverables)
	}

	// 2. Create child Work Item nested under parent.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":                "issue",
		"title":               "Child verification task",
		"origin_room_id":      roomID,
		"parent_work_item_id": parent.ID,
	}, "p3a-child-create")
	if status != http.StatusCreated {
		t.Fatalf("create child status=%d body=%s", status, body)
	}
	var child struct {
		ID               string `json:"id"`
		Version          int64  `json:"version"`
		ParentWorkItemID string `json:"parent_work_item_id"`
		ParentWorkItem   *struct {
			ID     string `json:"id"`
			Number int64  `json:"number"`
		} `json:"parent_work_item"`
	}
	decode(t, body, &child)
	if child.ParentWorkItemID != parent.ID || child.ParentWorkItem == nil || child.ParentWorkItem.ID != parent.ID {
		t.Fatalf("unexpected child parent linkage: %+v", child)
	}

	// 3. Reject cycle: parent cannot become child of its own child.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/work-items/"+parent.ID, map[string]any{
		"expected_version":    parent.Version,
		"parent_work_item_id": child.ID,
	}, "p3a-cycle-reject")
	if status != http.StatusConflict {
		t.Fatalf("cycle update status=%d body=%s want 409", status, body)
	}

	// Reject self-parenting.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/work-items/"+parent.ID, map[string]any{
		"expected_version":    parent.Version,
		"parent_work_item_id": parent.ID,
	}, "p3a-self-parent")
	if status != http.StatusBadRequest {
		t.Fatalf("self-parent status=%d body=%s want 400", status, body)
	}

	// GET parent returns child_work_items summary.
	status, _, body = env.request(alice, http.MethodGet, "/v0/work-items/"+parent.ID, nil, "")
	if status != http.StatusOK || !strings.Contains(string(body), child.ID) {
		t.Fatalf("GET parent missing child summary status=%d body=%s", status, body)
	}

	// 4. Close Guard blocks parent while child is unresolved -> 409 WORK_ITEM_HAS_OPEN_WORK.
	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+parent.ID+"/transitions", map[string]any{
		"expected_version": parent.Version,
		"state":            "resolved",
		"resolution":       "completed",
	}, "p3a-guard-block-child")
	if status != http.StatusConflict || !strings.Contains(string(body), `"WORK_ITEM_HAS_OPEN_WORK"`) || !strings.Contains(string(body), child.ID) {
		t.Fatalf("close guard child block status=%d body=%s", status, body)
	}

	// Reject force=true without force_reason.
	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+parent.ID+"/transitions", map[string]any{
		"expected_version": parent.Version,
		"state":            "resolved",
		"force":            true,
	}, "p3a-force-no-reason")
	if status != http.StatusBadRequest {
		t.Fatalf("force without reason status=%d body=%s want 400", status, body)
	}

	// 5. Bind a pending decision to child and verify Close Guard blocks child on pending decision.
	askStatus, askBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/user-questions", map[string]any{
		"invocation_id": mcpFileInvocationID("p3a-child-decision"),
		"title":         "Approval check",
		"questions": []any{
			map[string]any{"question": "Approve child release?", "options": []any{"Approve", "Hold"}},
		},
	})
	if askStatus != http.StatusOK {
		t.Fatalf("ask_user status=%d body=%s", askStatus, askBody)
	}
	var askRes struct {
		InteractionID string `json:"interaction_id"`
		MessageID     string `json:"message_id"`
	}
	decode(t, askBody, &askRes)
	if _, err := env.pool.Exec(t.Context(), `UPDATE decisions SET alter_ego_task_id=$1 WHERE id=$2`, child.ID, askRes.InteractionID); err != nil {
		t.Fatalf("bind decision to child work item: %v", err)
	}

	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+child.ID+"/transitions", map[string]any{
		"expected_version": child.Version,
		"state":            "resolved",
	}, "p3a-guard-block-decision")
	if status != http.StatusConflict || !strings.Contains(string(body), `"WORK_ITEM_HAS_OPEN_WORK"`) || !strings.Contains(string(body), askRes.InteractionID) {
		t.Fatalf("close guard decision block status=%d body=%s", status, body)
	}

	// 6. Force-close child with explicit audit reason succeeds and records timeline + comment.
	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+child.ID+"/transitions", map[string]any{
		"expected_version": child.Version,
		"state":            "resolved",
		"resolution":       "completed",
		"force":            true,
		"force_reason":     "Owner signed off out-of-band",
	}, "p3a-child-force-close")
	if status != http.StatusOK || !strings.Contains(string(body), `"state":"resolved"`) {
		t.Fatalf("force close child status=%d body=%s", status, body)
	}
	status, _, timelineBody := env.request(alice, http.MethodGet, "/v0/work-items/"+child.ID+"/timeline", nil, "")
	if status != http.StatusOK ||
		!strings.Contains(string(timelineBody), "Force-closed: Owner signed off out-of-band") ||
		!strings.Contains(string(timelineBody), `"force_reason":"Owner signed off out-of-band"`) {
		t.Fatalf("force close audit missing from timeline status=%d body=%s", status, timelineBody)
	}

	// 7. Now that child is resolved, parent closes cleanly without force!
	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+parent.ID+"/transitions", map[string]any{
		"expected_version": parent.Version,
		"state":            "resolved",
		"resolution":       "completed",
	}, "p3a-parent-clean-close")
	if status != http.StatusOK || !strings.Contains(string(body), `"state":"resolved"`) {
		t.Fatalf("clean close parent status=%d body=%s", status, body)
	}

	// 8. Exercise Agent Business API /api/agent/v1/work-items/* (create, list, get, update, close).
	// First verify that without access to parent, the Agent cannot attach a child or read parent's title (#1318).
	unauthParentStatus, unauthParentBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/work-items", map[string]any{
		"invocation_id":       mcpFileInvocationID("p3a-agent-wi-unauth-parent"),
		"title":               "Unauthorized sub-item",
		"parent_work_item_id": parent.ID,
	})
	if unauthParentStatus != http.StatusNotFound || strings.Contains(string(unauthParentBody), "Parent rollout tracker") {
		t.Fatalf("expected 404 without parent title leak for unauthorized parent, got status=%d body=%s", unauthParentStatus, unauthParentBody)
	}
	// Grant the Agent explicit access to parent before attaching a legitimate child.
	grantStatus, _, grantBody := env.request(alice, http.MethodPut, "/v0/work-items/"+parent.ID+"/access-grants/actor_acme_official", nil, "p3a-grant-agent-parent")
	if grantStatus != http.StatusOK && grantStatus != http.StatusCreated && grantStatus != http.StatusNoContent {
		t.Fatalf("grant agent access to parent status=%d body=%s", grantStatus, grantBody)
	}
	agentCreateStatus, agentCreateBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/work-items", map[string]any{
		"invocation_id":       mcpFileInvocationID("p3a-agent-wi-create"),
		"title":               "Agent-managed sub-item",
		"parent_work_item_id": parent.ID,
		"deliverables": []map[string]any{
			{"kind": "report", "label": "Benchmarks", "ref": "docs/bench.md"},
		},
	})
	if agentCreateStatus != http.StatusOK {
		t.Fatalf("agent create work item status=%d body=%s", agentCreateStatus, agentCreateBody)
	}
	var agentCreated struct {
		WorkItem struct {
			ID      string `json:"id"`
			Version int64  `json:"version"`
		} `json:"work_item"`
	}
	decode(t, agentCreateBody, &agentCreated)

	agentChildStatus, agentChildBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/work-items", map[string]any{
		"invocation_id":       mcpFileInvocationID("p3a-agent-wi-grandchild"),
		"title":               "Open grandchild",
		"parent_work_item_id": agentCreated.WorkItem.ID,
	})
	if agentChildStatus != http.StatusOK {
		t.Fatalf("agent create grandchild status=%d body=%s", agentChildStatus, agentChildBody)
	}

	// Agent transition hits Close Guard work_item_has_open_work.
	agentBlockStatus, agentBlockBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/work-items/transitions", map[string]any{
		"invocation_id":    mcpFileInvocationID("p3a-agent-wi-block"),
		"work_item_id":     agentCreated.WorkItem.ID,
		"expected_version": agentCreated.WorkItem.Version,
		"state":            "resolved",
	})
	if agentBlockStatus != http.StatusConflict || !strings.Contains(string(agentBlockBody), `"work_item_has_open_work"`) {
		t.Fatalf("agent close guard status=%d body=%s", agentBlockStatus, agentBlockBody)
	}

	// Agent force close with reason succeeds.
	agentForceStatus, agentForceBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/work-items/transitions", map[string]any{
		"invocation_id":    mcpFileInvocationID("p3a-agent-wi-force"),
		"work_item_id":     agentCreated.WorkItem.ID,
		"expected_version": agentCreated.WorkItem.Version,
		"state":            "resolved",
		"resolution":       "completed",
		"force":            true,
		"force_reason":     "Grandchild deferred to next sprint",
	})
	if agentForceStatus != http.StatusOK || !strings.Contains(string(agentForceBody), `"state":"resolved"`) {
		t.Fatalf("agent force close status=%d body=%s", agentForceStatus, agentForceBody)
	}

	// 9. Running delegated Task blocks close via Close Guard; force-close stops and resolves it cleanly.
	runningTask := createDelegatedTask(t, env, issued, "p3a-guard-running", "Running delegated task", "Keep processing.", roomID)
	status, _, runningBody := env.request(alice, http.MethodGet, "/v0/work-items/"+runningTask.TaskID, nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET running task status=%d body=%s", status, runningBody)
	}
	var runningItem struct {
		Version int64 `json:"version"`
	}
	decode(t, runningBody, &runningItem)

	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+runningTask.TaskID+"/transitions", map[string]any{
		"expected_version": runningItem.Version,
		"state":            "resolved",
		"resolution":       "completed",
	}, "p3a-guard-block-running")
	if status != http.StatusConflict ||
		!strings.Contains(string(body), `"WORK_ITEM_HAS_OPEN_WORK"`) ||
		!strings.Contains(string(body), `"active_task_execution"`) ||
		!strings.Contains(string(body), `"running"`) {
		t.Fatalf("close guard running task block status=%d body=%s", status, body)
	}

	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+runningTask.TaskID+"/transitions", map[string]any{
		"expected_version": runningItem.Version,
		"state":            "resolved",
		"resolution":       "not_planned",
		"force":            true,
		"force_reason":     "Operator aborted redundant task",
	}, "p3a-guard-force-running")
	if status != http.StatusOK || !strings.Contains(string(body), `"state":"resolved"`) {
		t.Fatalf("force close running task status=%d body=%s", status, body)
	}
	var finalTaskStatus string
	if err := env.pool.QueryRow(t.Context(), `SELECT COALESCE(task_execution_status,'') FROM work_items WHERE id=$1`, runningTask.TaskID).Scan(&finalTaskStatus); err != nil {
		t.Fatalf("query final task execution status: %v", err)
	}
	if finalTaskStatus != "canceled" {
		t.Fatalf("expected running task execution status to be canceled after force close, got %q", finalTaskStatus)
	}
}

func TestWaitingWatchdog72hSurfacesOnceAndResetsOnTransition(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _, roomID := newAgentCLIIdentity(t)

	createWaiting := func(key, title, waitReason string, snoozeFuture bool) (string, int64) {
		t.Helper()
		status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
			"kind":           "issue",
			"title":          title,
			"origin_room_id": roomID,
		}, key+"-create")
		if status != http.StatusCreated {
			t.Fatalf("create %s status=%d body=%s", title, status, body)
		}
		var wi struct {
			ID      string `json:"id"`
			Version int64  `json:"version"`
		}
		decode(t, body, &wi)
		status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+wi.ID+"/transitions", map[string]any{
			"expected_version": wi.Version,
			"state":            "waiting",
			"wait_reason":      waitReason,
		}, key+"-wait")
		if status != http.StatusOK {
			t.Fatalf("wait %s status=%d body=%s", title, status, body)
		}
		decode(t, body, &wi)
		if snoozeFuture {
			status, _, body = env.request(alice, http.MethodPatch, "/v0/work-items/"+wi.ID, map[string]any{
				"expected_version": wi.Version,
				"snoozed_until":    time.Now().UTC().Add(4 * time.Hour).Format(time.RFC3339),
			}, key+"-snooze")
			if status != http.StatusOK {
				t.Fatalf("snooze %s status=%d body=%s", title, status, body)
			}
			decode(t, body, &wi)
		}
		return wi.ID, wi.Version
	}

	strandedID, strandedVer := createWaiting("p3a-wd-stranded", "Stranded PR wait", "Reviewer sign-off", false)
	freshID, _ := createWaiting("p3a-wd-fresh", "Fresh wait", "CI build", false)
	snoozedID, _ := createWaiting("p3a-wd-snoozed", "Snoozed wait", "Next week vendor", true)

	// Backdate stranded and snoozed items past 72h; keep fresh item at 12h.
	if _, err := env.pool.Exec(t.Context(), `UPDATE work_items SET updated_at = now() - interval '73 hours' WHERE id IN ($1, $2)`, strandedID, snoozedID); err != nil {
		t.Fatalf("backdate stranded items: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE work_items SET updated_at = now() - interval '12 hours' WHERE id = $1`, freshID); err != nil {
		t.Fatalf("backdate fresh item: %v", err)
	}

	dog := workitem.NewWaitingWatchdog(env.pool, workitem.WaitingWatchdogOptions{})
	stats, err := dog.Sweep(t.Context())
	if err != nil {
		t.Fatalf("first watchdog sweep failed: %v", err)
	}
	if stats.Notified != 1 {
		t.Fatalf("first sweep notified=%d want 1 (stats=%+v)", stats.Notified, stats)
	}

	// Verify waiting_watchdog_notified_at set and exact activity note recorded.
	status, _, getBody := env.request(alice, http.MethodGet, "/v0/work-items/"+strandedID, nil, "")
	if status != http.StatusOK || !strings.Contains(string(getBody), `"waiting_watchdog_notified_at"`) {
		t.Fatalf("GET stranded item missing waiting_watchdog_notified_at status=%d body=%s", status, getBody)
	}
	var afterSweep struct {
		Version int64 `json:"version"`
	}
	decode(t, getBody, &afterSweep)
	if afterSweep.Version <= strandedVer {
		t.Fatalf("expected version bump after watchdog notification: got %d, prev %d", afterSweep.Version, strandedVer)
	}

	status, _, timelineBody := env.request(alice, http.MethodGet, "/v0/work-items/"+strandedID+"/timeline", nil, "")
	wantNote := `Waited 72 hours on \"Reviewer sign-off\" with no active wake trigger.`
	if status != http.StatusOK || !strings.Contains(string(timelineBody), `"waiting_watchdog_notified"`) || !strings.Contains(string(timelineBody), wantNote) {
		t.Fatalf("watchdog timeline missing note status=%d body=%s", status, timelineBody)
	}

	// Second sweep must skip already-notified, fresh, and snoozed items.
	stats2, err := dog.Sweep(t.Context())
	if err != nil {
		t.Fatalf("second watchdog sweep failed: %v", err)
	}
	if stats2.Notified != 0 {
		t.Fatalf("second sweep should notify 0 items, got %+v", stats2)
	}

	// Transitioning out of waiting clears waiting_watchdog_notified_at.
	status, _, trBody := env.request(alice, http.MethodPost, "/v0/work-items/"+strandedID+"/transitions", map[string]any{
		"expected_version": afterSweep.Version,
		"state":            "in_progress",
	}, "p3a-wd-resume")
	if status != http.StatusOK || strings.Contains(string(trBody), `"waiting_watchdog_notified_at"`) {
		t.Fatalf("leaving waiting must clear waiting_watchdog_notified_at status=%d body=%s", status, trBody)
	}
}

func TestAskUserReturnsNonBlockingAdviceTips(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _, issued, roomID := newAgentCLIIdentity(t)

	// Noisy prompt triggers non-blocking advice_tips while still returning 200 OK.
	status, body := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/user-questions", map[string]any{
		"invocation_id": mcpFileInvocationID("p3a-ask-noisy"),
		"title":         "Deploy ctx_7ccd440aa5cb",
		"questions": []any{
			map[string]any{
				"question": "Pick deployment mode Reply A/B (recommended)",
				"options":  []any{"Canary", "Full"},
			},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("noisy ask_user status=%d body=%s", status, body)
	}
	var noisy struct {
		InteractionID string `json:"interaction_id"`
		AdviceTips    []struct {
			Rule    string `json:"rule"`
			Message string `json:"message"`
		} `json:"advice_tips"`
	}
	decode(t, body, &noisy)
	if noisy.InteractionID == "" || len(noisy.AdviceTips) < 3 {
		t.Fatalf("expected >=3 non-blocking advice tips, got %s", body)
	}
	for _, wantRule := range []string{"prose_choices", "no_question", "jargon"} {
		if !strings.Contains(string(body), `"`+wantRule+`"`) {
			t.Fatalf("expected rule %q in advice_tips: %s", wantRule, body)
		}
	}

	// Crisp prompt returns zero advice_tips.
	cleanStatus, cleanBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/user-questions", map[string]any{
		"invocation_id": mcpFileInvocationID("p3a-ask-clean"),
		"title":         "Deploy confirmation",
		"questions": []any{
			map[string]any{
				"question": "Start with canary rollout first?",
				"options":  []any{"Canary first", "Full rollout"},
			},
		},
	})
	if cleanStatus != http.StatusOK || strings.Contains(string(cleanBody), `"advice_tips"`) {
		t.Fatalf("clean ask_user should omit advice_tips status=%d body=%s", cleanStatus, cleanBody)
	}
}

func TestNeedsYouInboxUnifiesDueTrackingItemsAndRespectsSnooze(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _, _ := newAgentCLIIdentity(t)
	_ = seedPeerHuman(t, env)

	// Seed overdue, due-soon, far-future, done, and peer-owned tracking items.
	insertTI := func(id, owner, kind, content, status string, dueOffset string) {
		t.Helper()
		_, err := env.pool.Exec(t.Context(), `
INSERT INTO memory_index.tracking_items (
    id, tenant_id, owner_actor_id, kind, content, due_at, source_ref, source_timezone, status
) VALUES ($1, $2, $3, $4, $5, now() + ($6)::interval, 'room:seed', 'UTC', $7)`,
			id, acmeTenant, owner, kind, content, dueOffset, status)
		if err != nil {
			t.Fatalf("insert tracking item %s: %v", id, err)
		}
	}

	overdueID := "ti_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	dueSoonID := "ti_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	futureID := "ti_cccccccccccccccccccccccccccccccc"
	doneID := "ti_dddddddddddddddddddddddddddddddd"
	bobOverdueID := "ti_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

	insertTI(overdueID, "actor_acme_alice", "todo", "Sign Q4 vendor contract", "open", "-2 hours")
	insertTI(dueSoonID, "actor_acme_alice", "meeting", "Prepare v0.5 launch review", "open", "6 hours")
	insertTI(futureID, "actor_acme_alice", "todo", "Next week audit", "open", "72 hours")
	insertTI(doneID, "actor_acme_alice", "todo", "Already done", "done", "-1 hour")
	insertTI(bobOverdueID, "actor_acme_bob", "todo", "Bob private reminder", "open", "-3 hours")

	status, _, body := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET needs-you inbox status=%d body=%s", status, body)
	}
	var inbox struct {
		Counts struct {
			NeedsYou int `json:"needs_you"`
			Snoozed  int `json:"snoozed"`
		} `json:"counts"`
		DueTrackingItems []struct {
			ID      string `json:"id"`
			Kind    string `json:"kind"`
			Content string `json:"content"`
			Overdue bool   `json:"overdue"`
			Snoozed bool   `json:"snoozed"`
		} `json:"due_tracking_items"`
	}
	decode(t, body, &inbox)
	if len(inbox.DueTrackingItems) != 2 {
		t.Fatalf("expected 2 due tracking items (overdue + due-soon), got %d: %s", len(inbox.DueTrackingItems), body)
	}
	if inbox.DueTrackingItems[0].ID != overdueID || !inbox.DueTrackingItems[0].Overdue {
		t.Fatalf("expected overdue item first, got %+v", inbox.DueTrackingItems[0])
	}
	if inbox.DueTrackingItems[1].ID != dueSoonID || inbox.DueTrackingItems[1].Overdue {
		t.Fatalf("expected due-soon item second, got %+v", inbox.DueTrackingItems[1])
	}
	if inbox.Counts.NeedsYou != 2 {
		t.Fatalf("counts.needs_you = %d, want 2", inbox.Counts.NeedsYou)
	}

	// Snooze the overdue tracking item.
	snoozeUntil := time.Now().UTC().Add(3 * time.Hour).Format(time.RFC3339)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/inbox/needs-you/snooze", map[string]any{
		"item_kind":     "tracking_item",
		"item_id":       overdueID,
		"snoozed_until": snoozeUntil,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("snooze tracking_item status=%d body=%s", status, body)
	}

	// Default inbox hides snoozed item and updates counts.
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET inbox after snooze status=%d body=%s", status, body)
	}
	decode(t, body, &inbox)
	if len(inbox.DueTrackingItems) != 1 || inbox.DueTrackingItems[0].ID != dueSoonID || inbox.Counts.NeedsYou != 1 || inbox.Counts.Snoozed != 1 {
		t.Fatalf("unexpected inbox after snooze: %+v", inbox)
	}

	// include_snoozed=true shows both with snoozed=true on overdueID.
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you?include_snoozed=true", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET inbox include_snoozed status=%d body=%s", status, body)
	}
	decode(t, body, &inbox)
	if len(inbox.DueTrackingItems) != 2 || !inbox.DueTrackingItems[0].Snoozed {
		t.Fatalf("unexpected include_snoozed tracking items: %+v", inbox.DueTrackingItems)
	}

	// Unsnooze restores active count to 2.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/inbox/needs-you/unsnooze", map[string]any{
		"item_kind": "tracking_item",
		"item_id":   overdueID,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("unsnooze tracking_item status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET inbox after unsnooze status=%d body=%s", status, body)
	}
	decode(t, body, &inbox)
	if len(inbox.DueTrackingItems) != 2 || inbox.Counts.NeedsYou != 2 || inbox.Counts.Snoozed != 0 {
		t.Fatalf("unexpected inbox after unsnooze: %+v", inbox)
	}
}
