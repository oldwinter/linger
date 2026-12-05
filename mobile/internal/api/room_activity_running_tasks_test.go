package api_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestGetRoomActivityRunningTasksAndLegacyBackwardCompatibility(t *testing.T) {
	ctx := context.Background()

	t.Run("legacy server without running_tasks field", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet || r.URL.Path != "/v0/tenants/ten_legacy/room-activity" {
				t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"running_room_ids":["room_1"],"failed_room_ids":["room_2"]}`))
		}))
		defer srv.Close()

		cl, err := api.NewClient(api.ClientConfig{
			BaseURL:        srv.URL,
			Mode:           api.AuthModeCompanion,
			Token:          "lmc_tok",
			AllowPlainHTTP: true,
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}

		act, err := cl.GetRoomActivity(ctx, "ten_legacy")
		if err != nil {
			t.Fatalf("GetRoomActivity legacy: %v", err)
		}
		if len(act.RunningRoomIDs) != 1 || act.RunningRoomIDs[0] != "room_1" {
			t.Fatalf("RunningRoomIDs = %v, want [room_1]", act.RunningRoomIDs)
		}
		if len(act.FailedRoomIDs) != 1 || act.FailedRoomIDs[0] != "room_2" {
			t.Fatalf("FailedRoomIDs = %v, want [room_2]", act.FailedRoomIDs)
		}
		if len(act.RunningTasks) != 0 {
			t.Fatalf("expected empty RunningTasks for legacy server, got %+v", act.RunningTasks)
		}
	})

	t.Run("parses running_tasks with optional fields and statuses", func(t *testing.T) {
		var canceledPath string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/room-activity":
				_, _ = w.Write([]byte(`{
					"running_room_ids": ["room_meta"],
					"failed_room_ids": [],
					"running_tasks": [
						{
							"task_id": "task_1",
							"title": "Audit release pipeline",
							"origin_room_id": "room_ops",
							"assignee_agent_id": "act_builder",
							"assignee_name": "Builder",
							"assignee_room_id": "room_dm_builder",
							"started_at": "2026-12-05T05:10:00Z",
							"latest_summary": "Running integration tests on arm64",
							"work_item_id": "wi_101",
							"status": "running"
						},
						{
							"task_id": "task_2",
							"title": "Deploy hotfix",
							"origin_room_id": "room_general",
							"assignee_agent_id": "act_scout",
							"started_at": "2026-12-05T05:12:00Z",
							"work_item_id": "wi_102",
							"status": "waiting_for_approval"
						}
					]
				}`))
			case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_ops/background-tasks/task_1/cancel":
				canceledPath = r.URL.Path
				w.WriteHeader(http.StatusNoContent)
			default:
				t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
			}
		}))
		defer srv.Close()

		cl, err := api.NewClient(api.ClientConfig{
			BaseURL:        srv.URL,
			Mode:           api.AuthModeCompanion,
			Token:          "lmc_tok",
			AllowPlainHTTP: true,
		})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}

		act, err := cl.GetRoomActivity(ctx, "ten_1")
		if err != nil {
			t.Fatalf("GetRoomActivity: %v", err)
		}
		if len(act.RunningTasks) != 2 {
			t.Fatalf("len(RunningTasks) = %d, want 2", len(act.RunningTasks))
		}

		t1 := act.RunningTasks[0]
		if t1.TaskID != "task_1" || t1.Title != "Audit release pipeline" || t1.OriginRoomID != "room_ops" ||
			t1.AssigneeAgentID != "act_builder" || t1.AssigneeName != "Builder" || t1.AssigneeRoomID != "room_dm_builder" ||
			t1.LatestSummary != "Running integration tests on arm64" || t1.WorkItemID != "wi_101" ||
			t1.Status != api.TenantRunningTaskStatusRunning || t1.IsWaitingForApproval() || t1.StartedAt.IsZero() {
			t.Fatalf("unexpected task_1 decoded: %+v", t1)
		}

		t2 := act.RunningTasks[1]
		if t2.TaskID != "task_2" || t2.AssigneeName != "" || t2.AssigneeRoomID != "" ||
			t2.LatestSummary != "" || !t2.IsWaitingForApproval() {
			t.Fatalf("unexpected task_2 decoded: %+v", t2)
		}

		if err := cl.CancelRoomBackgroundTask(ctx, "room_ops", "task_1"); err != nil {
			t.Fatalf("CancelRoomBackgroundTask: %v", err)
		}
		if canceledPath != "/v0/rooms/room_ops/background-tasks/task_1/cancel" {
			t.Fatalf("canceledPath = %q", canceledPath)
		}
	})
}
