package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type fakeWorkDetailClient struct {
	item        api.WorkItem
	itemErr     error
	comments    api.WorkItemCommentPage
	commentsErr error
	timeline    api.WorkItemTimelinePage
	timelineErr error
	exec        api.TaskExecutionProjection
	execErr     error
	conv        api.TaskConversation
	convErr     error
	runs        api.TaskRuntimePresentationRunPage
	runsErr     error
	taskCalls   int
}

func (f *fakeWorkDetailClient) GetWorkItem(_ context.Context, _ string) (api.WorkItem, error) {
	return f.item, f.itemErr
}

func (f *fakeWorkDetailClient) ListWorkItemComments(_ context.Context, _ string) (api.WorkItemCommentPage, error) {
	return f.comments, f.commentsErr
}

func (f *fakeWorkDetailClient) ListWorkItemTimelineTyped(_ context.Context, _ string) (api.WorkItemTimelinePage, error) {
	return f.timeline, f.timelineErr
}

func (f *fakeWorkDetailClient) GetTaskExecution(_ context.Context, _ string) (api.TaskExecutionProjection, error) {
	f.taskCalls++
	return f.exec, f.execErr
}

func (f *fakeWorkDetailClient) GetTaskConversationTyped(_ context.Context, _ string) (api.TaskConversation, error) {
	return f.conv, f.convErr
}

func (f *fakeWorkDetailClient) ListTaskRuntimePresentationRuns(_ context.Context, _ string, _ int, _ string) (api.TaskRuntimePresentationRunPage, error) {
	return f.runs, f.runsErr
}

func TestFetchWorkDetailConcurrentlyReportsPartialErrorsAndIgnoresTask404(t *testing.T) {
	t.Parallel()
	client := &fakeWorkDetailClient{
		item: api.WorkItem{
			ID:       "wi_task_1",
			TenantID: "ten_1",
			Number:   42,
			Kind:     "task",
			Title:    "Audit APK alignment",
			State:    "in_progress",
			Priority: "high",
		},
		commentsErr: errors.New("comments timeout"),
		timeline: api.WorkItemTimelinePage{
			Items: []api.WorkItemTimelineEntry{
				{
					Type: "activity",
					Activity: &api.WorkItemActivity{
						ID:         "wia_1",
						WorkItemID: "wi_task_1",
						Kind:       "state_transition",
						Actor:      api.ActorRef{ID: "act_1", Kind: "human", DisplayName: "Alex"},
					},
				},
			},
		},
		exec: api.TaskExecutionProjection{
			TaskID:     "wi_task_1",
			Status:     "running",
			Generation: 2,
		},
		convErr: &api.APIError{StatusCode: http.StatusNotFound, Code: "NOT_FOUND", Message: "no conversation yet"},
		runsErr: &api.APIError{StatusCode: http.StatusInternalServerError, Code: "INTERNAL", Message: "runs failed"},
	}

	got := fetchWorkDetailConcurrently(t.Context(), client, state.Snapshot{}, "wi_task_1", "task")
	if got.Item == nil || got.Item.Title != "Audit APK alignment" {
		t.Fatalf("expected fetched item, got %+v", got.Item)
	}
	if len(got.Comments) != 0 || got.Errors.Comments == "" {
		t.Fatalf("expected comments partial error with empty slice, got comments=%+v err=%q", got.Comments, got.Errors.Comments)
	}
	if len(got.Timeline) != 1 || got.Errors.Timeline != "" {
		t.Fatalf("expected timeline populated without error, got timeline=%+v err=%q", got.Timeline, got.Errors.Timeline)
	}
	if got.TaskExecution == nil || got.TaskExecution.Status != "running" || got.Errors.TaskExecution != "" {
		t.Fatalf("expected task execution populated, got exec=%+v err=%q", got.TaskExecution, got.Errors.TaskExecution)
	}
	if got.TaskConversation != nil || got.Errors.TaskConversation != "" {
		t.Fatalf("expected 404 task conversation ignored without error, got conv=%+v err=%q", got.TaskConversation, got.Errors.TaskConversation)
	}
	if got.TaskRuns != nil || got.Errors.TaskRuns == "" {
		t.Fatalf("expected 500 task runs error reported, got runs=%+v err=%q", got.TaskRuns, got.Errors.TaskRuns)
	}
}

func TestFetchWorkDetailSkipsTaskEndpointsForIssues(t *testing.T) {
	t.Parallel()
	client := &fakeWorkDetailClient{
		item: api.WorkItem{
			ID:       "wi_issue_1",
			Kind:     "issue",
			Title:    "Regular issue",
			State:    "open",
			Priority: "medium",
		},
	}
	got := fetchWorkDetailConcurrently(t.Context(), client, state.Snapshot{}, "wi_issue_1", "issue")
	if got.Item == nil || got.Item.ID != "wi_issue_1" {
		t.Fatalf("expected issue item, got %+v", got.Item)
	}
	if client.taskCalls != 0 {
		t.Fatalf("expected zero task execution calls for issue kind, got %d", client.taskCalls)
	}
}

func startConnectedWorkFakeRuntime(t *testing.T) (*Runtime, *testutil.FakeServer) {
	t.Helper()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		Platform: "android",
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              srv.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "w_login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}
	return rt, srv
}

func dispatchWorkTestAction[T any](t *testing.T, rt *Runtime, actionType string, payload any) T {
	t.Helper()
	var pl json.RawMessage
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal payload for %s: %v", actionType, err)
		}
		pl = b
	}
	reqBytes, _ := json.Marshal(ActionRequest{Type: actionType, Payload: pl})
	raw, err := rt.Dispatch(reqBytes)
	if err != nil {
		t.Fatalf("%s dispatch error: %v (%s)", actionType, err, string(raw))
	}
	var env struct {
		OK      bool   `json:"ok"`
		Code    string `json:"code"`
		Message string `json:"message"`
		Data    T      `json:"data"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatalf("%s decode envelope: %v (%s)", actionType, err, string(raw))
	}
	if !env.OK {
		t.Fatalf("%s returned ok=false code=%q message=%q", actionType, env.Code, env.Message)
	}
	return env.Data
}

func TestWorkItemActionsAgainstFakeServer(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	c2 := srv.C2State()
	if c2 == nil || len(c2.WorkItems) == 0 {
		t.Fatalf("expected C2 work item fixtures")
	}
	seededTaskID := c2.WorkItems[0].ID

	// 1. work.listFiltered (active + archived)
	listed := dispatchWorkTestAction[WorkItemListResultDTO](t, rt, "work.listFiltered", map[string]any{
		"include_archived": true,
	})
	if len(listed.Items) < 2 {
		t.Fatalf("expected seeded work items, got %d", len(listed.Items))
	}

	// 2. work.create
	createdWrap := dispatchWorkTestAction[struct {
		WorkItem api.WorkItem `json:"work_item"`
	}](t, rt, "work.create", map[string]any{
		"kind":               "issue",
		"title":              "Port Work tab filters",
		"description":        "Wire **Markdown** description and filter chips.",
		"priority":           "high",
		"assignee_actor_ids": []string{"act_agent_1"},
		"origin_room_id":     srv.Rooms[0].ID,
	})
	created := createdWrap.WorkItem
	if created.ID == "" || created.Title != "Port Work tab filters" || created.Priority != "high" {
		t.Fatalf("unexpected created work item: %+v", created)
	}
	if len(created.Assignees) != 1 || created.Assignees[0].Actor.ID != "act_agent_1" {
		t.Fatalf("expected 1 assignee act_agent_1, got %+v", created.Assignees)
	}

	// 3. work.update
	updatedWrap := dispatchWorkTestAction[struct {
		WorkItem api.WorkItem `json:"work_item"`
	}](t, rt, "work.update", map[string]any{
		"work_item_id":     created.ID,
		"expected_version": created.Version,
		"title":            "Port Work tab filters & detail",
		"description":      "Updated description",
		"priority":         "urgent",
	})
	if updatedWrap.WorkItem.Title != "Port Work tab filters & detail" || updatedWrap.WorkItem.Priority != "urgent" {
		t.Fatalf("unexpected updated item: %+v", updatedWrap.WorkItem)
	}

	// 4. work.transition (in_progress -> resolved with resolution)
	trWrap := dispatchWorkTestAction[struct {
		WorkItem api.WorkItem `json:"work_item"`
	}](t, rt, "work.transition", map[string]any{
		"work_item_id":     created.ID,
		"state":            "resolved",
		"resolution":       "completed",
		"expected_version": updatedWrap.WorkItem.Version,
	})
	if trWrap.WorkItem.State != "resolved" || trWrap.WorkItem.Resolution == nil || *trWrap.WorkItem.Resolution != "completed" {
		t.Fatalf("unexpected transitioned item: %+v", trWrap.WorkItem)
	}

	// 5. work.archive & work.unarchive
	archWrap := dispatchWorkTestAction[struct {
		WorkItem api.WorkItem `json:"work_item"`
	}](t, rt, "work.archive", map[string]any{
		"work_item_id":     created.ID,
		"expected_version": trWrap.WorkItem.Version,
	})
	if archWrap.WorkItem.ArchivedAt == nil {
		t.Fatalf("expected archived_at set after work.archive")
	}

	archivedOnly := dispatchWorkTestAction[WorkItemListResultDTO](t, rt, "work.listFiltered", map[string]any{
		"archived": true,
	})
	foundArchived := false
	for _, wi := range archivedOnly.Items {
		if wi.ID == created.ID {
			foundArchived = true
			break
		}
	}
	if !foundArchived {
		t.Fatalf("expected archived list to contain %s, got %+v", created.ID, archivedOnly.Items)
	}

	unarchWrap := dispatchWorkTestAction[struct {
		WorkItem api.WorkItem `json:"work_item"`
	}](t, rt, "work.unarchive", map[string]any{
		"work_item_id":     created.ID,
		"expected_version": archWrap.WorkItem.Version,
	})
	if unarchWrap.WorkItem.ArchivedAt != nil {
		t.Fatalf("expected archived_at cleared after work.unarchive")
	}

	// 6. work.assign & work.unassign
	assignWrap := dispatchWorkTestAction[struct {
		Assignment api.WorkItemAssignment `json:"assignment"`
		WorkItem   *api.WorkItem          `json:"work_item"`
	}](t, rt, "work.assign", map[string]any{
		"work_item_id": created.ID,
		"actor_id":     "act_human_1",
	})
	if assignWrap.Assignment.Actor.ID != "act_human_1" || assignWrap.WorkItem == nil || len(assignWrap.WorkItem.Assignees) != 2 {
		t.Fatalf("expected 2 assignees after work.assign, got %+v", assignWrap)
	}
	unassignWrap := dispatchWorkTestAction[struct {
		Removed  bool          `json:"removed"`
		WorkItem *api.WorkItem `json:"work_item"`
	}](t, rt, "work.unassign", map[string]any{
		"work_item_id": created.ID,
		"actor_id":     "act_human_1",
	})
	if !unassignWrap.Removed || unassignWrap.WorkItem == nil || len(unassignWrap.WorkItem.Assignees) != 1 {
		t.Fatalf("expected 1 assignee after work.unassign, got %+v", unassignWrap)
	}

	// 7. work.comment.create / update / delete
	cCreate := dispatchWorkTestAction[struct {
		Comment api.WorkItemComment `json:"comment"`
	}](t, rt, "work.comment.create", map[string]any{
		"work_item_id": created.ID,
		"body":         "Initial comment",
	})
	if cCreate.Comment.ID == "" || cCreate.Comment.Body != "Initial comment" {
		t.Fatalf("unexpected created comment: %+v", cCreate.Comment)
	}
	cUpdate := dispatchWorkTestAction[struct {
		Comment api.WorkItemComment `json:"comment"`
	}](t, rt, "work.comment.update", map[string]any{
		"work_item_id":     created.ID,
		"comment_id":       cCreate.Comment.ID,
		"body":             "Edited comment",
		"expected_version": cCreate.Comment.Version,
	})
	if cUpdate.Comment.Body != "Edited comment" || cUpdate.Comment.Version <= cCreate.Comment.Version {
		t.Fatalf("unexpected updated comment: %+v", cUpdate.Comment)
	}
	cDelete := dispatchWorkTestAction[struct {
		Comment api.WorkItemComment `json:"comment"`
	}](t, rt, "work.comment.delete", map[string]any{
		"work_item_id":     created.ID,
		"comment_id":       cUpdate.Comment.ID,
		"expected_version": cUpdate.Comment.Version,
	})
	if cDelete.Comment.DeletedAt == nil {
		t.Fatalf("expected deleted_at set on deleted comment: %+v", cDelete.Comment)
	}

	// 8. work.detail on seeded task item (verifies task execution, conversation, comments, timeline)
	detail := dispatchWorkTestAction[WorkItemDetailDTO](t, rt, "work.detail", map[string]any{
		"work_item_id": seededTaskID,
		"kind":         "task",
	})
	if detail.Item == nil || detail.Item.ID != seededTaskID {
		t.Fatalf("expected seeded task detail %s, got %+v", seededTaskID, detail.Item)
	}
	if len(detail.Comments) == 0 || len(detail.Timeline) == 0 {
		t.Fatalf("expected comments & timeline populated, got comments=%d timeline=%d", len(detail.Comments), len(detail.Timeline))
	}
	if detail.TaskExecution == nil || detail.TaskConversation == nil {
		t.Fatalf("expected task execution and conversation populated, got exec=%+v conv=%+v", detail.TaskExecution, detail.TaskConversation)
	}
	if detail.Errors != (WorkItemDetailErrorsDTO{}) {
		t.Fatalf("expected zero partial errors on FakeServer detail, got %+v", detail.Errors)
	}
}

func TestWorkRoutineActionsAgainstFakeServer(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	roomID := srv.Rooms[0].ID

	// 1. list
	initial := dispatchWorkTestAction[WorkRoutineListResultDTO](t, rt, "work.routine.list", map[string]any{})
	if len(initial.Items) == 0 {
		t.Fatalf("expected seeded routines from FakeServer")
	}

	// 2. create (weekly cadence)
	h, m := 9, 30
	createdWrap := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.create", map[string]any{
		"room_id":     roomID,
		"name":        "Weekly release audit",
		"instruction": "Check APK size and ELF alignment.",
		"cadence": api.RoutineCadence{
			Kind:     "weekly",
			Timezone: "Asia/Shanghai",
			Hour:     &h,
			Minute:   &m,
			Weekdays: []string{"monday", "friday"},
		},
	})
	rtItem := createdWrap.Routine
	if rtItem.ID == "" || rtItem.Name != "Weekly release audit" || rtItem.RoomID != roomID {
		t.Fatalf("unexpected created routine: %+v", rtItem)
	}

	// 3. update (toggle pause + cron cadence)
	cronExpr := "0 9 * * 1-5"
	enabledFalse := false
	updatedWrap := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.update", map[string]any{
		"routine_id":        rtItem.ID,
		"expected_revision": rtItem.Revision,
		"name":              "Weekday release audit",
		"enabled":           enabledFalse,
		"cadence": api.RoutineCadence{
			Kind:           "cron",
			Timezone:       "UTC",
			CronExpression: &cronExpr,
		},
	})
	if updatedWrap.Routine.Name != "Weekday release audit" || updatedWrap.Routine.Enabled {
		t.Fatalf("unexpected updated routine: %+v", updatedWrap.Routine)
	}
	var decodedCad api.RoutineCadence
	if err := json.Unmarshal(updatedWrap.Routine.Cadence, &decodedCad); err != nil || decodedCad.Kind != "cron" || decodedCad.CronExpression == nil || *decodedCad.CronExpression != cronExpr {
		t.Fatalf("expected cron cadence persisted, got %s (%v)", string(updatedWrap.Routine.Cadence), err)
	}

	// 4. runNow
	ranWrap := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.runNow", map[string]any{
		"routine_id": rtItem.ID,
	})
	if ranWrap.Routine.ID != rtItem.ID {
		t.Fatalf("unexpected runNow response: %+v", ranWrap.Routine)
	}

	// 5. delete
	delWrap := dispatchWorkTestAction[struct {
		Deleted   bool   `json:"deleted"`
		RoutineID string `json:"routine_id"`
	}](t, rt, "work.routine.delete", map[string]any{
		"routine_id":        rtItem.ID,
		"expected_revision": updatedWrap.Routine.Revision,
	})
	if !delWrap.Deleted || delWrap.RoutineID != rtItem.ID {
		t.Fatalf("unexpected delete response: %+v", delWrap)
	}

	endpoints := srv.SnapshotRequestedEndpoints()
	for _, want := range []string{
		"POST /v0/rooms/" + roomID + "/routines",
		"PATCH /v0/routines/" + rtItem.ID,
		"POST /v0/routines/" + rtItem.ID + "/run",
		"DELETE /v0/routines/" + rtItem.ID,
	} {
		if !slices.Contains(endpoints, want) {
			t.Fatalf("expected endpoint %q in %v", want, endpoints)
		}
	}
}

func dispatchWorkTestActionExpectError(t *testing.T, rt *Runtime, actionType string, payload any) (string, string) {
	t.Helper()
	var pl json.RawMessage
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal payload for %s: %v", actionType, err)
		}
		pl = b
	}
	reqBytes, _ := json.Marshal(ActionRequest{Type: actionType, Payload: pl})
	raw, _ := rt.Dispatch(reqBytes)
	var env struct {
		OK      bool   `json:"ok"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatalf("%s decode envelope: %v (%s)", actionType, err, string(raw))
	}
	if env.OK {
		t.Fatalf("%s expected ok=false, got ok=true (%s)", actionType, string(raw))
	}
	return env.Code, env.Message
}

func TestWorkRoutineP1FieldsRunsCancelAndAntiDowngrade(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	roomID := srv.Rooms[0].ID

	// 1. Reject empty cadence.kind on create (never silently downgrade to daily)
	code, _ := dispatchWorkTestActionExpectError(t, rt, "work.routine.create", map[string]any{
		"room_id":     roomID,
		"name":        "Bad cadence",
		"instruction": "Should fail",
		"cadence":     map[string]any{"kind": "", "timezone": "UTC"},
	})
	if code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for empty cadence.kind, got %q", code)
	}

	// 2. Reject invalid orchestration combination (new_thread + room)
	code, _ = dispatchWorkTestActionExpectError(t, rt, "work.routine.create", map[string]any{
		"room_id":         roomID,
		"name":            "Bad mode",
		"instruction":     "Should fail",
		"cadence":         map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
		"runs_in_mode":    "new_thread",
		"results_to_mode": "room",
	})
	if code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for new_thread+room, got %q", code)
	}

	// 3. Create once_wait automation with all P1 advanced fields
	createdWrap := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.create", map[string]any{
		"room_id":                   roomID,
		"name":                      "Wait for PR #1245 CI",
		"instruction":               "Report once workflow finishes",
		"mention_actor_id":          "act_agent_1",
		"model_override":            "claude-sonnet-4-6",
		"reasoning_effort_override": "high",
		"work_item_id":              "wi_101",
		"missed_run_grace_minutes":  20,
		"runs_in_mode":              "new_thread",
		"results_to_mode":           "thread",
		"precheck_command":          "gh pr checks 1245",
		"cadence": map[string]any{
			"kind":              "once_wait",
			"timezone":          "UTC",
			"run_at":            "2026-12-20T12:00:00Z",
			"wait_event_source": "github",
			"wait_event_key":    "oldwinter/linger#1245",
			"wait_event_kinds":  []string{"workflow_finished:failure", "ci_passed"},
		},
	})
	created := createdWrap.Routine
	if created.ID == "" || created.ModelOverride == nil || *created.ModelOverride != "claude-sonnet-4-6" ||
		created.ReasoningEffortOverride == nil || *created.ReasoningEffortOverride != "high" ||
		created.WorkItemID == nil || *created.WorkItemID != "wi_101" ||
		created.MissedRunGraceMinutes == nil || *created.MissedRunGraceMinutes != 20 ||
		created.RunsInMode == nil || *created.RunsInMode != "new_thread" ||
		created.ResultsToMode == nil || *created.ResultsToMode != "thread" ||
		created.PrecheckCommand == nil || *created.PrecheckCommand != "gh pr checks 1245" {
		t.Fatalf("expected all P1 fields persisted on create, got %+v", created)
	}
	var createdCad api.RoutineCadence
	if err := json.Unmarshal(created.Cadence, &createdCad); err != nil || createdCad.Kind != "once_wait" ||
		createdCad.WaitEventSource == nil || *createdCad.WaitEventSource != "github" ||
		createdCad.WaitEventKey == nil || *createdCad.WaitEventKey != "oldwinter/linger#1245" {
		t.Fatalf("expected once_wait cadence preserved, got %s (%v)", string(created.Cadence), err)
	}

	// 4. Reject empty cadence.kind on update (never silently overwrite once_wait with daily)
	code, _ = dispatchWorkTestActionExpectError(t, rt, "work.routine.update", map[string]any{
		"routine_id":        created.ID,
		"expected_revision": created.Revision,
		"cadence":           map[string]any{"kind": ""},
	})
	if code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for empty cadence.kind update, got %q", code)
	}

	// 5. Partial update: clear precheck_command & missed_run_grace_minutes via JSON null while preserving work_item_id & once_wait cadence
	updatedWrap := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.update", map[string]any{
		"routine_id":                created.ID,
		"expected_revision":         created.Revision,
		"reasoning_effort_override": "medium",
		"precheck_command":          nil,
		"missed_run_grace_minutes":  nil,
	})
	updated := updatedWrap.Routine
	if updated.PrecheckCommand != nil || updated.MissedRunGraceMinutes != nil {
		t.Fatalf("expected null-cleared fields removed, got precheck=%v grace=%v", updated.PrecheckCommand, updated.MissedRunGraceMinutes)
	}
	if updated.WorkItemID == nil || *updated.WorkItemID != "wi_101" {
		t.Fatalf("expected untouched work_item_id preserved, got %v", updated.WorkItemID)
	}
	if updated.ReasoningEffortOverride == nil || *updated.ReasoningEffortOverride != "medium" {
		t.Fatalf("expected reasoning_effort_override updated to medium, got %v", updated.ReasoningEffortOverride)
	}
	var afterCad api.RoutineCadence
	if err := json.Unmarshal(updated.Cadence, &afterCad); err != nil || afterCad.Kind != "once_wait" {
		t.Fatalf("expected once_wait cadence preserved after partial update, got %s", string(updated.Cadence))
	}

	// 6. Seed runs and test work.routine.runs + sync 200 cancel + async 202 cancel
	c2 := srv.C2State()
	now := time.Now().UTC()
	c2.RoutineRuns[created.ID] = []api.RoutineRun{
		{
			ID:          "rr_sync_1",
			TenantID:    srv.TenantID,
			RoomID:      roomID,
			RoutineID:   created.ID,
			TriggerKind: "manual",
			Status:      "running",
			StartedAt:   now,
			CreatedAt:   now,
			UpdatedAt:   now,
		},
		{
			ID:          "rr_async_2",
			TenantID:    srv.TenantID,
			RoomID:      roomID,
			RoutineID:   created.ID,
			TriggerKind: "scheduled",
			Status:      "running",
			StartedAt:   now,
			CreatedAt:   now,
			UpdatedAt:   now,
		},
	}

	runsListed := dispatchWorkTestAction[WorkRoutineRunListResultDTO](t, rt, "work.routine.runs", map[string]any{
		"routine_id": created.ID,
		"limit":      20,
	})
	if runsListed.RoutineID != created.ID || len(runsListed.Items) != 2 {
		t.Fatalf("unexpected work.routine.runs result: %+v", runsListed)
	}

	// Sync 200 OK cancel
	c2.RoutineCancelAsync = map[string]bool{"rr_async_2": true}
	syncCancel := dispatchWorkTestAction[WorkRoutineRunCancelResultDTO](t, rt, "work.routine.runCancel", map[string]any{
		"routine_id": created.ID,
		"run_id":     "rr_sync_1",
	})
	if syncCancel.StatusCode != http.StatusOK || syncCancel.Accepted || syncCancel.Run.Status != "canceled" {
		t.Fatalf("expected sync 200 cancel result, got %+v", syncCancel)
	}

	// Async 202 Accepted cancel
	asyncCancel := dispatchWorkTestAction[WorkRoutineRunCancelResultDTO](t, rt, "work.routine.runCancel", map[string]any{
		"routine_id": created.ID,
		"run_id":     "rr_async_2",
	})
	if asyncCancel.StatusCode != http.StatusAccepted || !asyncCancel.Accepted || asyncCancel.Run.CancellationRequestedAt == nil {
		t.Fatalf("expected async 202 cancel result, got %+v", asyncCancel)
	}

	// Gateway 403 FORBIDDEN_PATH -> graceful CANCEL_UNSUPPORTED_VIA_GATEWAY error
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/cancel") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"code":"FORBIDDEN_PATH","message":"Route is not allowed"}}`))
			return true
		}
		return false
	})
	defer srv.SetBeforeServe(nil)
	gwCode, _ := dispatchWorkTestActionExpectError(t, rt, "work.routine.runCancel", map[string]any{
		"routine_id": created.ID,
		"run_id":     "rr_async_2",
	})
	if gwCode != "CANCEL_UNSUPPORTED_VIA_GATEWAY" {
		t.Fatalf("expected CANCEL_UNSUPPORTED_VIA_GATEWAY when gateway blocks cancel path, got %q", gwCode)
	}
}

func TestWorkPocketActionsConflictOutboxStructureAndAnotherMe(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	c2 := srv.C2State()
	if c2 == nil {
		t.Fatalf("expected C2 state")
	}

	// 1. work.pocket.list
	listed := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", map[string]any{})
	if listed.Today == "" || listed.SaveState != "saved" || listed.ExpectedUpdatedAt == nil {
		t.Fatalf("unexpected initial pocket list: %+v", listed)
	}

	// 2. work.pocket.save with matching expected_updated_at
	saved := dispatchWorkTestAction[WorkPocketSaveResultDTO](t, rt, "work.pocket.save", map[string]any{
		"text":                "Updated scratchpad text",
		"expected_updated_at": listed.ExpectedUpdatedAt,
	})
	if saved.SaveState != "saved" || saved.Conflict || saved.OutboxPending != 0 || saved.ExpectedUpdatedAt == nil {
		t.Fatalf("unexpected clean save result: %+v", saved)
	}
	staleExpected := *saved.ExpectedUpdatedAt

	// 3. Simulate another device updating today's note -> optimistic conflict
	c2.ForceBumpTodayPocketNote("Desktop edited this note")
	conflictRes := dispatchWorkTestAction[WorkPocketSaveResultDTO](t, rt, "work.pocket.save", map[string]any{
		"text":                "Mobile offline draft",
		"expected_updated_at": staleExpected,
	})
	if !conflictRes.Conflict || conflictRes.SaveState != "conflict" || conflictRes.OutboxPending < 1 {
		t.Fatalf("expected conflict with preserved outbox, got %+v", conflictRes)
	}
	if conflictRes.ServerText != "Desktop edited this note" {
		t.Fatalf("expected conflict server preview, got %q", conflictRes.ServerText)
	}

	// 4. Reload latest resolves conflict and clears outbox
	reloaded := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", map[string]any{
		"reload_latest": true,
	})
	if reloaded.SaveState != "saved" || reloaded.OutboxPending != 0 || reloaded.TodayText != "Desktop edited this note" {
		t.Fatalf("expected reload_latest to restore server text and clear outbox, got %+v", reloaded)
	}

	// 5. Conflict again, then force_overwrite
	staleAgain := *reloaded.ExpectedUpdatedAt
	c2.ForceBumpTodayPocketNote("Desktop second edit")
	_ = dispatchWorkTestAction[WorkPocketSaveResultDTO](t, rt, "work.pocket.save", map[string]any{
		"text":                "Keep my mobile version",
		"expected_updated_at": staleAgain,
	})
	forced := dispatchWorkTestAction[WorkPocketSaveResultDTO](t, rt, "work.pocket.save", map[string]any{
		"text":            "Keep my mobile version",
		"force_overwrite": true,
	})
	if forced.SaveState != "saved" || forced.Conflict || forced.OutboxPending != 0 || c2.PocketNoteText(0) != "Keep my mobile version" {
		t.Fatalf("expected force_overwrite to win, got %+v (server=%q)", forced, c2.PocketNoteText(0))
	}

	// 6. Outbox fallback when PUT fails, followed by automatic drain on work.pocket.list
	c2.SetFailPocketNotePut(true)
	queued := dispatchWorkTestAction[WorkPocketSaveResultDTO](t, rt, "work.pocket.save", map[string]any{
		"text":                "Queued while host unavailable",
		"expected_updated_at": forced.ExpectedUpdatedAt,
	})
	if !queued.QueuedOffline || queued.OutboxPending < 1 {
		t.Fatalf("expected queued_offline=true and outbox_pending>=1, got %+v", queued)
	}
	c2.SetFailPocketNotePut(false)
	drained := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", map[string]any{
		"sync_outbox": true,
	})
	if drained.SaveState != "saved" || drained.OutboxPending != 0 || drained.TodayText != "Queued while host unavailable" {
		t.Fatalf("expected outbox drained on list, got %+v", drained)
	}

	// 7. work.pocket.structure (on-device edgemodel cleanup)
	structured := dispatchWorkTestAction[edgemodel.StructuredPocketNote](t, rt, "work.pocket.structure", map[string]any{
		"text": "Um remember to ship the Android work tab #mobile and verify the APK alignment.",
	})
	if structured.Title == "" || structured.Markdown == "" || !strings.Contains(structured.Markdown, "- [ ]") {
		t.Fatalf("expected structured title, markdown, and checklist todos, got %+v", structured)
	}
	if !slices.Contains(structured.Tags, "mobile") {
		t.Fatalf("expected #mobile tag extracted, got %+v", structured.Tags)
	}

	// 8a. work.pocket.sendToAnotherMe when GetAnotherMe returns room_id
	sentDirect := dispatchWorkTestAction[struct {
		RoomID  string      `json:"room_id"`
		Message api.Message `json:"message"`
	}](t, rt, "work.pocket.sendToAnotherMe", map[string]any{
		"text": "Send this pocket note to Another Me",
	})
	if sentDirect.RoomID == "" || sentDirect.Message.RawMessage != "Send this pocket note to Another Me" {
		t.Fatalf("unexpected sendToAnotherMe result: %+v", sentDirect)
	}

	// 8b. work.pocket.sendToAnotherMe fallback to OpenDirectRoom when room_id is nil
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+srv.TenantID+"/another-me" {
			agentID := "act_agent_1"
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.AnotherMeSummary{AgentActorID: &agentID, RoomID: nil})
			return true
		}
		if r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+srv.TenantID+"/direct-rooms" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Room{
				ID:       srv.Rooms[0].ID,
				TenantID: srv.TenantID,
				Kind:     "direct",
				Name:     "Scout",
			})
			return true
		}
		return false
	})
	sentOpened := dispatchWorkTestAction[struct {
		RoomID  string      `json:"room_id"`
		Message api.Message `json:"message"`
	}](t, rt, "work.pocket.sendToAnotherMe", map[string]any{
		"text": "Fallback via OpenDirectRoom",
	})
	if sentOpened.RoomID != srv.Rooms[0].ID || sentOpened.Message.RawMessage != "Fallback via OpenDirectRoom" {
		t.Fatalf("expected OpenDirectRoom fallback to send to %s, got %+v", srv.Rooms[0].ID, sentOpened)
	}
	srv.SetBeforeServe(nil)

	// 9. work.pocket.delete (delete past day)
	pastDate := ""
	for _, n := range drained.Items {
		if n.Date != drained.Today {
			pastDate = n.Date
			break
		}
	}
	if pastDate == "" {
		t.Fatalf("expected at least one past pocket note to delete")
	}
	delRes := dispatchWorkTestAction[struct {
		Deleted bool   `json:"deleted"`
		Date    string `json:"date"`
	}](t, rt, "work.pocket.delete", map[string]any{
		"date": pastDate,
	})
	if !delRes.Deleted || delRes.Date != pastDate {
		t.Fatalf("unexpected pocket delete result: %+v", delRes)
	}
}

func TestWorkActionsDemoMode(t *testing.T) {
	t.Parallel()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		Platform: "android",
		DemoMode: true,
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions demo: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	listed := dispatchWorkTestAction[WorkItemListResultDTO](t, rt, "work.listFiltered", map[string]any{
		"include_archived": true,
	})
	if !listed.Demo || len(listed.Items) < 3 {
		t.Fatalf("expected demo work items, got %+v", listed)
	}
	var demoIssue102 *api.WorkItem
	for i := range listed.Items {
		if listed.Items[i].ID == "wi_demo_2" {
			demoIssue102 = &listed.Items[i]
			break
		}
	}
	if demoIssue102 == nil {
		t.Fatalf("expected demo issue wi_demo_2 in listed items")
	}
	if !strings.Contains(demoIssue102.Description, "Automations") || strings.Contains(demoIssue102.Description, "Routines") {
		t.Fatalf("expected demo issue wi_demo_2 description to use Automations copy, got %q", demoIssue102.Description)
	}

	detail := dispatchWorkTestAction[WorkItemDetailDTO](t, rt, "work.detail", map[string]any{
		"work_item_id": "wi_demo_1",
		"kind":         "task",
	})
	if !detail.Demo || detail.Item == nil || detail.TaskExecution == nil || len(detail.Comments) == 0 {
		t.Fatalf("expected rich demo detail, got %+v", detail)
	}

	created := dispatchWorkTestAction[struct {
		WorkItem api.WorkItem `json:"work_item"`
	}](t, rt, "work.create", map[string]any{
		"kind":  "issue",
		"title": "Demo issue",
	})
	_ = dispatchWorkTestAction[map[string]any](t, rt, "work.assign", map[string]any{
		"work_item_id": created.WorkItem.ID,
		"actor_id":     "act_scout",
	})
	_ = dispatchWorkTestAction[map[string]any](t, rt, "work.unassign", map[string]any{
		"work_item_id": created.WorkItem.ID,
		"actor_id":     "act_scout",
	})
	cm := dispatchWorkTestAction[struct {
		Comment api.WorkItemComment `json:"comment"`
	}](t, rt, "work.comment.create", map[string]any{
		"work_item_id": created.WorkItem.ID,
		"body":         "Demo comment",
	})
	_ = dispatchWorkTestAction[map[string]any](t, rt, "work.comment.update", map[string]any{
		"work_item_id": created.WorkItem.ID,
		"comment_id":   cm.Comment.ID,
		"body":         "Demo comment edited",
	})
	_ = dispatchWorkTestAction[map[string]any](t, rt, "work.comment.delete", map[string]any{
		"work_item_id": created.WorkItem.ID,
		"comment_id":   cm.Comment.ID,
	})

	routines := dispatchWorkTestAction[WorkRoutineListResultDTO](t, rt, "work.routine.list", map[string]any{})
	if !routines.Demo || len(routines.Items) < 3 {
		t.Fatalf("expected rich demo routines (including once_wait & watch_pr), got %+v", routines)
	}
	hasWatchPr := false
	hasOnceWait := false
	for _, item := range routines.Items {
		if item.WatchPR != nil {
			hasWatchPr = true
		}
		var cad api.RoutineCadence
		if json.Unmarshal(item.Cadence, &cad) == nil && cad.Kind == "once_wait" {
			hasOnceWait = true
		}
	}
	if !hasWatchPr || !hasOnceWait {
		t.Fatalf("expected demo routines to include once_wait and watch_pr, got watchPr=%v onceWait=%v", hasWatchPr, hasOnceWait)
	}
	demoRuns := dispatchWorkTestAction[WorkRoutineRunListResultDTO](t, rt, "work.routine.runs", map[string]any{
		"routine_id": routines.Items[0].ID,
	})
	if !demoRuns.Demo || len(demoRuns.Items) == 0 {
		t.Fatalf("expected demo routine runs, got %+v", demoRuns)
	}
	for _, run := range demoRuns.Items {
		if run.Status == "running" {
			canceled := dispatchWorkTestAction[WorkRoutineRunCancelResultDTO](t, rt, "work.routine.runCancel", map[string]any{
				"routine_id": routines.Items[0].ID,
				"run_id":     run.ID,
			})
			if !canceled.Demo || canceled.Run.Status != "canceled" {
				t.Fatalf("expected demo run cancel to succeed, got %+v", canceled)
			}
			break
		}
	}
	rtCreated := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.create", map[string]any{
		"room_id":     "room_acme",
		"name":        "Demo nightly",
		"instruction": "Check nightly status",
		"cadence":     api.RoutineCadence{Kind: "daily", Timezone: "UTC"},
	})
	_ = dispatchWorkTestAction[map[string]any](t, rt, "work.routine.runNow", map[string]any{"routine_id": rtCreated.Routine.ID})
	_ = dispatchWorkTestAction[map[string]any](t, rt, "work.routine.delete", map[string]any{"routine_id": rtCreated.Routine.ID})

	pocket := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", map[string]any{})
	if !pocket.Demo || len(pocket.Items) < 2 {
		t.Fatalf("expected demo pocket notes, got %+v", pocket)
	}
	_ = dispatchWorkTestAction[WorkPocketSaveResultDTO](t, rt, "work.pocket.save", map[string]any{
		"text":   "Quick appended line",
		"append": true,
	})
	sent := dispatchWorkTestAction[struct {
		RoomID string `json:"room_id"`
	}](t, rt, "work.pocket.sendToAnotherMe", map[string]any{
		"text": "Send demo note to Scout",
	})
	if sent.RoomID != "room_scout" {
		t.Fatalf("expected demo sendToAnotherMe room_scout, got %q", sent.RoomID)
	}
}

func TestWorkPocketSaveRejectsExpectedTenantMismatch(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	c2 := srv.C2State()
	if c2 == nil {
		t.Fatalf("expected C2 state")
	}

	listed := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", map[string]any{})
	beforeText := listed.TodayText

	code, _ := dispatchWorkTestActionExpectError(t, rt, "work.pocket.save", map[string]any{
		"text":                "Leaked draft from old tenant",
		"expected_tenant_id":  "ten_other_stale",
		"expected_updated_at": listed.ExpectedUpdatedAt,
	})
	if code != "TENANT_MISMATCH" {
		t.Fatalf("expected TENANT_MISMATCH for cross-tenant pocket save, got %q", code)
	}
	if got := c2.PocketNoteText(0); got != beforeText {
		t.Fatalf("cross-tenant save polluted server pocket note: got %q, want %q", got, beforeText)
	}

	// Matching expected_tenant_id succeeds normally.
	saved := dispatchWorkTestAction[WorkPocketSaveResultDTO](t, rt, "work.pocket.save", map[string]any{
		"text":                "Matching tenant draft",
		"expected_tenant_id":  srv.TenantID,
		"expected_updated_at": listed.ExpectedUpdatedAt,
	})
	if saved.SaveState != "saved" || c2.PocketNoteText(0) != "Matching tenant draft" {
		t.Fatalf("expected matching-tenant pocket save to succeed, got %+v (server=%q)", saved, c2.PocketNoteText(0))
	}
}
