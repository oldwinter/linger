package integration_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
)

type needsYouInboxTestResponse struct {
	GeneratedAt string `json:"generated_at"`
	Counts      struct {
		NeedsYou int `json:"needs_you"`
		Waiting  int `json:"waiting"`
		Snoozed  int `json:"snoozed"`
	} `json:"counts"`
	Decisions []struct {
		DecisionID   string  `json:"decision_id"`
		MessageID    string  `json:"message_id"`
		RoomID       string  `json:"room_id"`
		RoomName     string  `json:"room_name"`
		RoomKind     string  `json:"room_kind"`
		Snoozed      bool    `json:"snoozed"`
		SnoozedUntil *string `json:"snoozed_until"`
		Card         struct {
			Kind       string `json:"kind"`
			DecisionID string `json:"decision_id"`
			Status     string `json:"status"`
		} `json:"card"`
	} `json:"decisions"`
	WaitingWorkItems []struct {
		WorkItem struct {
			ID            string  `json:"id"`
			State         string  `json:"state"`
			WaitReason    *string `json:"wait_reason"`
			WakeSource    *string `json:"wake_source"`
			SnoozedUntil  *string `json:"snoozed_until"`
			ExternalLinks []struct {
				Kind   string  `json:"kind"`
				Label  string  `json:"label"`
				URL    *string `json:"url"`
				Ref    *string `json:"ref"`
				Status *string `json:"status"`
			} `json:"external_links"`
		} `json:"work_item"`
		OriginRoomName     *string  `json:"origin_room_name"`
		NeedsApproval      bool     `json:"needs_approval"`
		PendingDecisionIDs []string `json:"pending_decision_ids"`
		Snoozed            bool     `json:"snoozed"`
	} `json:"waiting_work_items"`
	HerdrTerminals []struct {
		ID             string  `json:"id"`
		ComputerID     string  `json:"computer_id"`
		ComputerName   string  `json:"computer_name"`
		ComputerOnline bool    `json:"computer_online"`
		Address        string  `json:"address"`
		RoomID         *string `json:"room_id"`
		RoomName       *string `json:"room_name"`
		WorkItemID     *string `json:"work_item_id"`
		BlockKind      *string `json:"block_kind"`
		BlockReason    *string `json:"block_reason"`
		Tail           *string `json:"tail"`
		Snoozed        bool    `json:"snoozed"`
		SnoozedUntil   *string `json:"snoozed_until"`
	} `json:"herdr_terminals"`
	DueTrackingItems []struct {
		ID           string  `json:"id"`
		Kind         string  `json:"kind"`
		Content      string  `json:"content"`
		DueAt        string  `json:"due_at"`
		SourceRef    string  `json:"source_ref"`
		Revision     *int64  `json:"revision"`
		Overdue      bool    `json:"overdue"`
		Snoozed      bool    `json:"snoozed"`
		SnoozedUntil *string `json:"snoozed_until"`
	} `json:"due_tracking_items"`
}

func TestWorkItemWaitingStateExternalLinksAndNeedsYouInbox(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, roomID := newAgentCLIIdentity(t)
	bob := seedPeerHuman(t, env)

	// Seed a Human in another Tenant to verify strict cross-Tenant isolation.
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO accounts(id,email,password_hash) VALUES('account_carol','carol@example.com',$1)`,
		lowCostIntegrationPasswordHash("carol@example.com", bobPassword)); err != nil {
		t.Fatalf("seed carol account: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO actors(id,tenant_id,kind,display_name,account_id) VALUES('actor_other_carol','tenant_other','human','carol','account_carol')`); err != nil {
		t.Fatalf("seed carol actor: %v", err)
	}
	carol := env.login("carol@example.com", bobPassword)

	// 1. Create a Work Item in Alice's private Room with structured external_links.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":           "issue",
		"title":          "Wait on PR #402 CI",
		"origin_room_id": roomID,
		"external_links": []map[string]any{
			{
				"kind":    "pr",
				"label":   "PR #402",
				"url":     "https://github.com/oldwinter/linger/pull/402",
				"ref":     "oldwinter/linger#402",
				"status":  "checks_pending",
				"summary": "Waiting on CI checks",
			},
			{
				"kind":   "herdr_terminal",
				"label":  "build-shell",
				"ref":    "computer_fixture/term_1",
				"status": "blocked",
			},
		},
	}, "needs-you-create-wi")
	if status != http.StatusCreated {
		t.Fatalf("create Work Item status=%d body=%s", status, body)
	}
	var createdWI struct {
		ID            string `json:"id"`
		Version       int64  `json:"version"`
		State         string `json:"state"`
		ExternalLinks []struct {
			Kind  string `json:"kind"`
			Label string `json:"label"`
		} `json:"external_links"`
	}
	decode(t, body, &createdWI)
	if len(createdWI.ExternalLinks) != 2 || createdWI.ExternalLinks[0].Kind != "pr" {
		t.Fatalf("unexpected created external_links: %+v", createdWI.ExternalLinks)
	}

	// Reject wait_reason on non-waiting transitions.
	if badStatus, _, badBody := env.request(alice, http.MethodPost, "/v0/work-items/"+createdWI.ID+"/transitions", map[string]any{
		"expected_version": createdWI.Version,
		"state":            "in_progress",
		"wait_reason":      "should fail",
	}, "needs-you-invalid-wait-reason"); badStatus != http.StatusBadRequest {
		t.Fatalf("non-waiting transition with wait_reason status=%d body=%s", badStatus, badBody)
	}

	// Transition open -> waiting with wait_reason + wake_source.
	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+createdWI.ID+"/transitions", map[string]any{
		"expected_version": createdWI.Version,
		"state":            "waiting",
		"wait_reason":      "Waiting for GitHub CI and reviewer sign-off",
		"wake_source":      "github:pr#402",
	}, "needs-you-to-waiting")
	if status != http.StatusOK {
		t.Fatalf("transition to waiting status=%d body=%s", status, body)
	}
	var waitingWI struct {
		Version    int64   `json:"version"`
		State      string  `json:"state"`
		WaitReason *string `json:"wait_reason"`
		WakeSource *string `json:"wake_source"`
	}
	decode(t, body, &waitingWI)
	if waitingWI.State != "waiting" || waitingWI.WaitReason == nil || *waitingWI.WaitReason != "Waiting for GitHub CI and reviewer sign-off" ||
		waitingWI.WakeSource == nil || *waitingWI.WakeSource != "github:pr#402" {
		t.Fatalf("unexpected waiting Work Item state: %+v", waitingWI)
	}

	// Verify list filtering by state=waiting works.
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/work-items?state=waiting", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list waiting Work Items status=%d body=%s", status, body)
	}
	var listPage struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
	}
	decode(t, body, &listPage)
	if len(listPage.Items) != 1 || listPage.Items[0].ID != createdWI.ID {
		t.Fatalf("waiting list page = %+v, want [%s]", listPage.Items, createdWI.ID)
	}

	// 2. Post a pending question decision card in Alice's private Room.
	askStatus, askBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/user-questions", map[string]any{
		"invocation_id": mcpFileInvocationID("needs-you-ask-1"),
		"title":         "Deploy confirmation",
		"questions": []any{
			map[string]any{"question": "Deploy to staging now?", "options": []any{"Yes", "Hold"}},
		},
	})
	if askStatus != http.StatusOK {
		t.Fatalf("post question card status=%d body=%s", askStatus, askBody)
	}
	var askResult struct {
		InteractionID string `json:"interaction_id"`
	}
	decode(t, askBody, &askResult)
	if askResult.InteractionID == "" {
		t.Fatalf("expected non-empty interaction_id from ask_user: %s", askBody)
	}

	// 3. Record a blocked herdr-core terminal alert on Alice's Local Computer.
	var computerID string
	if err := env.pool.QueryRow(t.Context(), `SELECT computer_id FROM agent_registrations WHERE actor_id='actor_acme_official'`).Scan(&computerID); err != nil {
		t.Fatalf("read computer_id: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE local_computers SET status='online', last_seen_at=now() WHERE computer_id=$1`, computerID); err != nil {
		t.Fatalf("mark computer online: %v", err)
	}
	proactiveSvc := proactive.New(env.pool, nil, nil)
	if err := proactiveSvc.EnqueueHerdrCoreEvent(t.Context(), proactive.HerdrCoreReport{
		ComputerID: computerID,
		Kind:       proactive.HerdrCoreAgentBlocked,
		Address:    "term_blocked_1",
		Machine:    "local",
		Turn:       4,
		StatusMs:   1700000000123,
		Status: &proactive.HerdrCoreStatus{
			State: "blocked",
			Kind:  "permission",
			App:   "codex",
			Msg:   "Approve running database migration?",
		},
		Name:  "db-migrate",
		Cwd:   "/workspace/linger",
		Title: "Codex migration",
		Labels: map[string]string{
			proactive.HerdrCoreLabelRoom:     roomID,
			proactive.HerdrCoreLabelWorkItem: createdWI.ID,
		},
		Tail: "Run goose up? [y/N]",
	}); err != nil {
		t.Fatalf("EnqueueHerdrCoreEvent(agent_blocked): %v", err)
	}
	terminalItemID := computerID + "/term_blocked_1"

	// 4. Alice fetches her Needs You inbox and sees all 3 items cleanly.
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Alice getNeedsYouInbox status=%d body=%s", status, body)
	}
	var aliceInbox needsYouInboxTestResponse
	decode(t, body, &aliceInbox)
	if aliceInbox.Counts.NeedsYou != 2 || aliceInbox.Counts.Waiting != 1 || aliceInbox.Counts.Snoozed != 0 {
		t.Fatalf("Alice counts = %+v, want needs_you=2 waiting=1 snoozed=0", aliceInbox.Counts)
	}
	if len(aliceInbox.Decisions) != 1 || aliceInbox.Decisions[0].DecisionID != askResult.InteractionID || aliceInbox.Decisions[0].Card.Kind != "question" {
		t.Fatalf("Alice decisions = %+v", aliceInbox.Decisions)
	}
	if len(aliceInbox.WaitingWorkItems) != 1 || aliceInbox.WaitingWorkItems[0].WorkItem.ID != createdWI.ID ||
		len(aliceInbox.WaitingWorkItems[0].WorkItem.ExternalLinks) != 2 {
		t.Fatalf("Alice waiting_work_items = %+v", aliceInbox.WaitingWorkItems)
	}
	if len(aliceInbox.HerdrTerminals) != 1 || aliceInbox.HerdrTerminals[0].ID != terminalItemID ||
		!aliceInbox.HerdrTerminals[0].ComputerOnline || aliceInbox.HerdrTerminals[0].BlockReason == nil ||
		*aliceInbox.HerdrTerminals[0].BlockReason != "Approve running database migration?" {
		t.Fatalf("Alice herdr_terminals = %+v", aliceInbox.HerdrTerminals)
	}

	// 5. Strict authorization isolation:
	// Bob (same Tenant, outside Alice's private Room, not Computer owner) must see none of Alice's items.
	status, _, body = env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Bob getNeedsYouInbox status=%d body=%s", status, body)
	}
	var bobInbox needsYouInboxTestResponse
	decode(t, body, &bobInbox)
	if bobInbox.Counts.NeedsYou != 0 || bobInbox.Counts.Waiting != 0 ||
		len(bobInbox.Decisions) != 0 || len(bobInbox.WaitingWorkItems) != 0 || len(bobInbox.HerdrTerminals) != 0 {
		t.Fatalf("Bob leaked Alice's inbox items: %+v", bobInbox)
	}
	// Bob cannot snooze Alice's decision, private Work Item, or herdr-core terminal.
	snoozeTarget := time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339)
	for _, attempt := range []struct {
		kind string
		id   string
	}{
		{"decision", askResult.InteractionID},
		{"work_item", createdWI.ID},
		{"herdr_terminal", terminalItemID},
	} {
		denyStatus, _, denyBody := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/inbox/needs-you/snooze", map[string]any{
			"item_kind":     attempt.kind,
			"item_id":       attempt.id,
			"snoozed_until": snoozeTarget,
		}, "")
		if denyStatus != http.StatusNotFound && denyStatus != http.StatusForbidden {
			t.Fatalf("Bob snooze %s=%s status=%d body=%s, want 403/404", attempt.kind, attempt.id, denyStatus, denyBody)
		}
	}
	// Carol (different Tenant) gets 404 on Acme's inbox.
	if crossStatus, _, crossBody := env.request(carol, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, ""); crossStatus != http.StatusNotFound {
		t.Fatalf("Carol cross-tenant inbox status=%d body=%s, want 404", crossStatus, crossBody)
	}

	// 6. Snooze & unsnooze lifecycle for all 3 item kinds.
	for _, target := range []struct {
		kind string
		id   string
	}{
		{"decision", askResult.InteractionID},
		{"work_item", createdWI.ID},
		{"herdr_terminal", terminalItemID},
	} {
		sStatus, _, sBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/inbox/needs-you/snooze", map[string]any{
			"item_kind":     target.kind,
			"item_id":       target.id,
			"snoozed_until": snoozeTarget,
		}, "")
		if sStatus != http.StatusOK {
			t.Fatalf("Alice snooze %s status=%d body=%s", target.kind, sStatus, sBody)
		}
	}
	// Default GET hides snoozed items but reports counts.snoozed == 3.
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Alice snoozed inbox status=%d body=%s", status, body)
	}
	decode(t, body, &aliceInbox)
	if aliceInbox.Counts.NeedsYou != 0 || aliceInbox.Counts.Waiting != 0 || aliceInbox.Counts.Snoozed != 3 ||
		len(aliceInbox.Decisions) != 0 || len(aliceInbox.WaitingWorkItems) != 0 || len(aliceInbox.HerdrTerminals) != 0 {
		t.Fatalf("expected all 3 items snoozed and filtered out, got %+v", aliceInbox)
	}
	// include_snoozed=true includes all 3 with snoozed=true.
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you?include_snoozed=true", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Alice include_snoozed inbox status=%d body=%s", status, body)
	}
	decode(t, body, &aliceInbox)
	if len(aliceInbox.Decisions) != 1 || !aliceInbox.Decisions[0].Snoozed ||
		len(aliceInbox.WaitingWorkItems) != 1 || !aliceInbox.WaitingWorkItems[0].Snoozed ||
		len(aliceInbox.HerdrTerminals) != 1 || !aliceInbox.HerdrTerminals[0].Snoozed {
		t.Fatalf("expected all 3 snoozed items when include_snoozed=true, got %+v", aliceInbox)
	}
	// Unsnooze all 3 and confirm restoration.
	for _, target := range []struct {
		kind string
		id   string
	}{
		{"decision", askResult.InteractionID},
		{"work_item", createdWI.ID},
		{"herdr_terminal", terminalItemID},
	} {
		uStatus, _, uBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/inbox/needs-you/unsnooze", map[string]any{
			"item_kind": target.kind,
			"item_id":   target.id,
		}, "")
		if uStatus != http.StatusOK {
			t.Fatalf("Alice unsnooze %s status=%d body=%s", target.kind, uStatus, uBody)
		}
	}
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Alice unsnoozed inbox status=%d body=%s", status, body)
	}
	decode(t, body, &aliceInbox)
	if aliceInbox.Counts.NeedsYou != 2 || aliceInbox.Counts.Waiting != 1 || aliceInbox.Counts.Snoozed != 0 {
		t.Fatalf("expected restored counts after unsnooze, got %+v", aliceInbox.Counts)
	}

	// 7. Clearing blocked herdr-core terminal alert when daemon reports agent_finished.
	if err := proactiveSvc.EnqueueHerdrCoreEvent(t.Context(), proactive.HerdrCoreReport{
		ComputerID: computerID,
		Kind:       proactive.HerdrCoreAgentFinished,
		Address:    "term_blocked_1",
		Machine:    "local",
		Turn:       5,
		StatusMs:   1700000001999,
		Status:     &proactive.HerdrCoreStatus{State: "idle", App: "codex"},
	}); err != nil {
		t.Fatalf("EnqueueHerdrCoreEvent(agent_finished): %v", err)
	}
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Alice post-finished inbox status=%d body=%s", status, body)
	}
	decode(t, body, &aliceInbox)
	if len(aliceInbox.HerdrTerminals) != 0 || aliceInbox.Counts.NeedsYou != 1 {
		t.Fatalf("expected herdr-core alert cleared after agent_finished, got %+v", aliceInbox)
	}

	// 8. Transitioning Work Item waiting -> in_progress clears wait_reason and wake_source.
	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+createdWI.ID+"/transitions", map[string]any{
		"expected_version": waitingWI.Version,
		"state":            "in_progress",
	}, "needs-you-resume-wi")
	if status != http.StatusOK {
		t.Fatalf("transition waiting -> in_progress status=%d body=%s", status, body)
	}
	var resumedWI struct {
		State      string  `json:"state"`
		WaitReason *string `json:"wait_reason"`
		WakeSource *string `json:"wake_source"`
	}
	decode(t, body, &resumedWI)
	if resumedWI.State != "in_progress" || resumedWI.WaitReason != nil || resumedWI.WakeSource != nil {
		t.Fatalf("expected cleared wait metadata on resume, got %+v", resumedWI)
	}

	// 9. Delegated Task update via Agent API (/api/agent/v1/tasks/update) + check visibility.
	delegated := createDelegatedTask(t, env, issued, "needs-you-task-create", "PR watch task", "Track PR #402", roomID)
	updatePayload := map[string]any{
		"invocation_id": mcpCreationInvocationID("needs-you-task-update-1"),
		"task_id":       delegated.TaskID,
		"state":         "waiting",
		"wait_reason":   "Waiting on external CI workflow",
		"wake_source":   "github:pr#402",
		"external_links": []map[string]any{
			{
				"kind":   "pr",
				"label":  "PR #402",
				"url":    "https://github.com/oldwinter/linger/pull/402",
				"status": "open",
			},
		},
	}
	code, _, updateBody := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/tasks/update", issued.AccessToken, updatePayload, taskDelegationRoomContext(roomID))
	if code != http.StatusOK {
		t.Fatalf("updateAgentTask status=%d body=%s", code, updateBody)
	}
	var updatedTask struct {
		Accepted         bool    `json:"accepted"`
		DuplicateRequest bool    `json:"duplicate_request"`
		State            string  `json:"state"`
		WaitReason       *string `json:"wait_reason"`
		WakeSource       *string `json:"wake_source"`
		ExternalLinks    []struct {
			Kind  string `json:"kind"`
			Label string `json:"label"`
		} `json:"external_links"`
	}
	if err := json.Unmarshal(updateBody, &updatedTask); err != nil {
		t.Fatalf("decode updateAgentTask: %v", err)
	}
	if !updatedTask.Accepted || updatedTask.DuplicateRequest || updatedTask.State != "waiting" ||
		updatedTask.WaitReason == nil || *updatedTask.WaitReason != "Waiting on external CI workflow" ||
		len(updatedTask.ExternalLinks) != 1 {
		t.Fatalf("unexpected updateAgentTask response: %+v", updatedTask)
	}

	// Replay with same invocation_id returns duplicate_request=true.
	code, _, replayBody := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/tasks/update", issued.AccessToken, updatePayload, taskDelegationRoomContext(roomID))
	if code != http.StatusOK {
		t.Fatalf("replay updateAgentTask status=%d body=%s", code, replayBody)
	}
	decode(t, replayBody, &updatedTask)
	if !updatedTask.DuplicateRequest {
		t.Fatalf("expected duplicate_request=true on replay, got %+v", updatedTask)
	}

	// Alice's Needs You inbox now includes the waiting delegated Task!
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Alice inbox with waiting delegated task status=%d body=%s", status, body)
	}
	decode(t, body, &aliceInbox)
	if len(aliceInbox.WaitingWorkItems) != 1 || aliceInbox.WaitingWorkItems[0].WorkItem.ID != delegated.TaskID ||
		aliceInbox.WaitingWorkItems[0].WorkItem.State != "waiting" ||
		len(aliceInbox.WaitingWorkItems[0].WorkItem.ExternalLinks) != 1 {
		t.Fatalf("expected waiting delegated Task in inbox, got %+v", aliceInbox.WaitingWorkItems)
	}

	// checkAgentTask returns the Task's state, wait_reason, wake_source, and external_links.
	checkCode, _, checkBody := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/tasks/check", issued.AccessToken, map[string]any{
		"task_id": delegated.TaskID,
	}, taskDelegationRoomContext(roomID))
	if checkCode != http.StatusOK {
		t.Fatalf("checkAgentTask status=%d body=%s", checkCode, checkBody)
	}
	var checked struct {
		Task struct {
			State         string  `json:"state"`
			WaitReason    *string `json:"wait_reason"`
			WakeSource    *string `json:"wake_source"`
			ExternalLinks []struct {
				Kind string `json:"kind"`
			} `json:"external_links"`
		} `json:"task"`
	}
	decode(t, checkBody, &checked)
	if checked.Task.State != "waiting" || checked.Task.WaitReason == nil || len(checked.Task.ExternalLinks) != 1 {
		t.Fatalf("unexpected checkAgentTask waiting metadata: %+v", checked.Task)
	}
}

func TestNeedsYouInboxPerHumanWorkItemSnoozeAndPreLimitFiltering(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _, roomID := newAgentCLIIdentity(t)
	bob := seedPeerHuman(t, env)

	// Add Bob to Alice's Room so both Humans share visibility of the same waiting Work Items.
	status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/members/actor_acme_bob", map[string]any{
		"role": "member",
	}, "needs-you-add-bob")
	if status != http.StatusOK && status != http.StatusCreated {
		t.Fatalf("add Bob to shared room status=%d body=%s", status, body)
	}

	// Create 3 waiting Work Items in the shared Room with staggered updated_at timestamps.
	wiIDs := make([]string, 3)
	for i := range 3 {
		cStatus, _, cBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
			"kind":           "issue",
			"title":          "Shared waiting item " + string(rune('A'+i)),
			"origin_room_id": roomID,
		}, "needs-you-shared-wi-create-"+string(rune('a'+i)))
		if cStatus != http.StatusCreated {
			t.Fatalf("create shared work item %d status=%d body=%s", i, cStatus, cBody)
		}
		var created struct {
			ID      string `json:"id"`
			Version int64  `json:"version"`
		}
		decode(t, cBody, &created)
		wiIDs[i] = created.ID
		tStatus, _, tBody := env.request(alice, http.MethodPost, "/v0/work-items/"+created.ID+"/transitions", map[string]any{
			"expected_version": created.Version,
			"state":            "waiting",
			"wait_reason":      "Waiting on external review",
		}, "needs-you-shared-wi-wait-"+string(rune('a'+i)))
		if tStatus != http.StatusOK {
			t.Fatalf("transition shared work item %d status=%d body=%s", i, tStatus, tBody)
		}
		// Ensure deterministic ordering: wiIDs[2] newest, wiIDs[1] middle, wiIDs[0] oldest.
		if _, err := env.pool.Exec(
			t.Context(),
			`UPDATE work_items SET updated_at = now() + ($1 * interval '1 minute') WHERE id = $2`,
			i, created.ID,
		); err != nil {
			t.Fatalf("stagger updated_at for %s: %v", created.ID, err)
		}
	}

	// Alice snoozes the 2 newest Work Items (wiIDs[1] and wiIDs[2]).
	snoozeTarget := time.Now().UTC().Add(3 * time.Hour).Format(time.RFC3339)
	for _, id := range []string{wiIDs[1], wiIDs[2]} {
		sStatus, _, sBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/inbox/needs-you/snooze", map[string]any{
			"item_kind":     "work_item",
			"item_id":       id,
			"snoozed_until": snoozeTarget,
		}, "")
		if sStatus != http.StatusOK {
			t.Fatalf("Alice snooze %s status=%d body=%s", id, sStatus, sBody)
		}
	}

	// 1. Shared work_items.snoozed_until must NEVER be mutated by inbox snoozes.
	var sharedSnoozedCount int
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM work_items WHERE id = ANY($1) AND snoozed_until IS NOT NULL`, wiIDs).Scan(&sharedSnoozedCount); err != nil {
		t.Fatalf("query shared work_items.snoozed_until: %v", err)
	}
	if sharedSnoozedCount != 0 {
		t.Fatalf("expected work_items.snoozed_until to remain NULL, got %d mutated rows", sharedSnoozedCount)
	}

	// 2. Bob (peer Human in the same Room) still sees all 3 Work Items as active and unsnoozed.
	status, _, body = env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Bob inbox status=%d body=%s", status, body)
	}
	var bobInbox needsYouInboxTestResponse
	decode(t, body, &bobInbox)
	if bobInbox.Counts.Waiting != 3 || bobInbox.Counts.Snoozed != 0 || len(bobInbox.WaitingWorkItems) != 3 {
		t.Fatalf("Alice's snooze leaked to Bob: counts=%+v items=%d", bobInbox.Counts, len(bobInbox.WaitingWorkItems))
	}

	// 3. Pre-LIMIT snooze filtering: Alice requesting limit=1 must receive the 1 active
	// oldest Work Item (wiIDs[0]), NOT be starved by the 2 newer snoozed items.
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you?limit=1", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Alice limit=1 inbox status=%d body=%s", status, body)
	}
	var aliceInbox needsYouInboxTestResponse
	decode(t, body, &aliceInbox)
	if aliceInbox.Counts.Waiting != 1 || aliceInbox.Counts.Snoozed != 2 {
		t.Fatalf("Alice counts=%+v, want waiting=1 snoozed=2", aliceInbox.Counts)
	}
	if len(aliceInbox.WaitingWorkItems) != 1 || aliceInbox.WaitingWorkItems[0].WorkItem.ID != wiIDs[0] || aliceInbox.WaitingWorkItems[0].Snoozed {
		t.Fatalf("expected pre-LIMIT filtering to return active item %s, got %+v", wiIDs[0], aliceInbox.WaitingWorkItems)
	}

	// 4. Bob snoozes wiIDs[1] independently; Alice unsnoozing wiIDs[1] must NOT affect Bob's snooze.
	status, _, body = env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/inbox/needs-you/snooze", map[string]any{
		"item_kind":     "work_item",
		"item_id":       wiIDs[1],
		"snoozed_until": snoozeTarget,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("Bob snooze wiIDs[1] status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/inbox/needs-you/unsnooze", map[string]any{
		"item_kind": "work_item",
		"item_id":   wiIDs[1],
	}, "")
	if status != http.StatusOK {
		t.Fatalf("Alice unsnooze wiIDs[1] status=%d body=%s", status, body)
	}
	status, _, body = env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Bob post-Alice-unsnooze inbox status=%d body=%s", status, body)
	}
	decode(t, body, &bobInbox)
	if bobInbox.Counts.Waiting != 2 || bobInbox.Counts.Snoozed != 1 || len(bobInbox.WaitingWorkItems) != 2 {
		t.Fatalf("Alice unsnooze affected Bob's per-Human snooze: counts=%+v items=%d", bobInbox.Counts, len(bobInbox.WaitingWorkItems))
	}

	// 5. Sargable (computer_id, address) lookup handles remote addresses containing slashes (e.g. vps/t7).
	var computerID string
	if err := env.pool.QueryRow(t.Context(), `SELECT computer_id FROM agent_registrations WHERE actor_id='actor_acme_official'`).Scan(&computerID); err != nil {
		t.Fatalf("read computer_id: %v", err)
	}
	proactiveSvc := proactive.New(env.pool, nil, nil)
	if err := proactiveSvc.EnqueueHerdrCoreEvent(t.Context(), proactive.HerdrCoreReport{
		ComputerID: computerID,
		Kind:       proactive.HerdrCoreAgentBlocked,
		Address:    "vps/t7",
		Machine:    "vps",
		Turn:       2,
		StatusMs:   1700000005000,
		Status:     &proactive.HerdrCoreStatus{State: "blocked", Kind: "permission", App: "codex", Msg: "Approve?"},
	}); err != nil {
		t.Fatalf("EnqueueHerdrCoreEvent(vps/t7): %v", err)
	}
	slashItemID := computerID + "/vps/t7"
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/inbox/needs-you/snooze", map[string]any{
		"item_kind":     "herdr_terminal",
		"item_id":       slashItemID,
		"snoozed_until": snoozeTarget,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("snooze slash terminal address status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Alice inbox after slash terminal snooze status=%d body=%s", status, body)
	}
	decode(t, body, &aliceInbox)
	if len(aliceInbox.HerdrTerminals) != 0 {
		t.Fatalf("expected snoozed slash terminal hidden, got %+v", aliceInbox.HerdrTerminals)
	}
}

func TestNeedsYouInboxDueTrackingItemsExposeRevisionBeyond50Cap(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _, _ := newAgentCLIIdentity(t)

	now := time.Now().UTC().Truncate(time.Second)
	for i := 1; i <= 100; i++ {
		id := fmt.Sprintf("ti_%032x", i)
		dueAt := now.Add(-time.Duration(101-i) * time.Minute)
		rev := int64(i + 2)
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO memory_index.tracking_items (
				id, tenant_id, owner_actor_id, kind, status, content, due_at,
				source_ref, source_date, source_timezone, revision, created_at, updated_at
			) VALUES ($1, $2, 'actor_acme_alice', 'todo', 'open', $3, $4, '/library/wiki', $5, 'UTC', $6, $7, $7)
		`, id, acmeTenant, fmt.Sprintf("Due follow-up #%03d", i), dueAt, now.Format("2006-01-02"), rev, dueAt); err != nil {
			t.Fatalf("seed tracking item %d: %v", i, err)
		}
	}

	// Fetch all 100 due tracking items via the Needs You inbox endpoint.
	status, _, body := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you?include_snoozed=true&limit=100", nil, "")
	if status != http.StatusOK {
		t.Fatalf("getNeedsYouInbox status=%d body=%s", status, body)
	}
	var inbox needsYouInboxTestResponse
	decode(t, body, &inbox)
	if len(inbox.DueTrackingItems) != 100 {
		t.Fatalf("len(due_tracking_items) = %d, want 100", len(inbox.DueTrackingItems))
	}
	for idx := 50; idx < 100; idx++ {
		entry := inbox.DueTrackingItems[idx]
		wantID := fmt.Sprintf("ti_%032x", idx+1)
		wantRev := int64(idx + 3)
		if entry.ID != wantID || entry.Revision == nil || *entry.Revision != wantRev {
			t.Fatalf("due_tracking_items[%d] = (id=%q rev=%v), want (%q, %d)", idx, entry.ID, entry.Revision, wantID, wantRev)
		}
	}

	// Item #75 (beyond Action Home's 50-item cap) can reject a stale revision (409)
	// and complete directly using the authoritative revision returned by Needs You inbox.
	item75 := inbox.DueTrackingItems[74]
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/action-home/tracking-items/"+item75.ID+"/act", map[string]any{
		"action":            "complete",
		"expected_revision": *item75.Revision - 1,
	}, "")
	if status != http.StatusConflict {
		t.Fatalf("stale revision complete status=%d want 409 body=%s", status, body)
	}

	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/action-home/tracking-items/"+item75.ID+"/act", map[string]any{
		"action":            "complete",
		"expected_revision": *item75.Revision,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("complete item #75 with inbox revision status=%d body=%s", status, body)
	}
	var actResp struct {
		TrackingItemID string `json:"tracking_item_id"`
		Status         string `json:"status"`
		Revision       int64  `json:"revision"`
	}
	decode(t, body, &actResp)
	if actResp.TrackingItemID != item75.ID || actResp.Status != "done" || actResp.Revision != *item75.Revision+1 {
		t.Fatalf("unexpected complete response for item #75: %+v", actResp)
	}

	// Item #88 (also beyond 50-item cap) can reschedule directly using its inbox revision.
	item88 := inbox.DueTrackingItems[87]
	tomorrow := now.Add(24 * time.Hour).Format(time.RFC3339)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/action-home/tracking-items/"+item88.ID+"/act", map[string]any{
		"action":            "reschedule",
		"due_at":            tomorrow,
		"expected_revision": *item88.Revision,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("reschedule item #88 with inbox revision status=%d body=%s", status, body)
	}
	decode(t, body, &actResp)
	if actResp.TrackingItemID != item88.ID || actResp.Status != "open" || actResp.Revision != *item88.Revision+1 {
		t.Fatalf("unexpected reschedule response for item #88: %+v", actResp)
	}
}
