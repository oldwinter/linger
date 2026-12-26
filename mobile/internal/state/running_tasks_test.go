package state_test

import (
	"context"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestGroupRunningTasksByRoomDeduplicatesOriginAndAssigneeRooms(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	input := []api.TenantRunningTask{
		{
			TaskID:          "task_a",
			Title:           "First task",
			OriginRoomID:    "room_ops",
			AssigneeAgentID: "act_scout",
			AssigneeName:    "Scout",
			AssigneeRoomID:  "room_dm_scout",
			StartedAt:       now.Add(-5 * time.Minute),
			Status:          api.TenantRunningTaskStatusRunning,
		},
		// Duplicate task_a should be deduplicated globally and per room.
		{
			TaskID:          "task_a",
			Title:           "Duplicate first task",
			OriginRoomID:    "room_ops",
			AssigneeAgentID: "act_scout",
			AssigneeRoomID:  "room_dm_scout",
			StartedAt:       now.Add(-4 * time.Minute),
			Status:          api.TenantRunningTaskStatusRunning,
		},
		// Same origin and assignee room should appear once on that room.
		{
			TaskID:          "task_b",
			Title:           "Direct self task",
			OriginRoomID:    "room_dm_scout",
			AssigneeAgentID: "act_scout",
			AssigneeRoomID:  "room_dm_scout",
			StartedAt:       now.Add(-2 * time.Minute),
			Status:          api.TenantRunningTaskStatusWaitingForApproval,
		},
		// Blank task_id is ignored safely.
		{
			TaskID:       "   ",
			Title:        "Malformed",
			OriginRoomID: "room_ops",
		},
	}

	normalized := state.NormalizeRunningTasks(input)
	if len(normalized) != 2 || normalized[0].TaskID != "task_a" || normalized[1].TaskID != "task_b" {
		t.Fatalf("NormalizeRunningTasks = %+v, want [task_a, task_b]", normalized)
	}

	grouped := state.GroupRunningTasksByRoom(normalized)
	if got := grouped["room_ops"]; len(got) != 1 || got[0].TaskID != "task_a" {
		t.Fatalf("room_ops tasks = %+v, want [task_a]", got)
	}
	if got := grouped["room_dm_scout"]; len(got) != 2 || got[0].TaskID != "task_a" || got[1].TaskID != "task_b" {
		t.Fatalf("room_dm_scout tasks = %+v, want [task_a, task_b]", got)
	}

	// Literal Snapshot without RunningTasksByRoom populated falls back cleanly.
	litSnap := state.Snapshot{RunningTasks: normalized}
	if got := litSnap.RunningTasksForRoom("room_dm_scout"); len(got) != 2 || got[0].TaskID != "task_a" || got[1].TaskID != "task_b" {
		t.Fatalf("Snapshot fallback RunningTasksForRoom = %+v", got)
	}
	if !litSnap.HasRoomRunningActivity("room_ops") || !litSnap.HasRoomRunningActivity("room_dm_scout") || litSnap.HasRoomRunningActivity("room_idle") {
		t.Fatalf("unexpected HasRoomRunningActivity results")
	}
}

func TestAppStoreRunningTasksRefreshCancelAndDisconnect(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()
	srv.SeedWaveC1Fixtures()

	now := time.Now().UTC()
	srv.SetRunningTasks([]api.TenantRunningTask{
		{
			TaskID:          "bg_live_1",
			Title:           "Sync mobile parity telemetry",
			OriginRoomID:    "room_ops",
			AssigneeAgentID: "act_agent_1",
			AssigneeName:    "Scout",
			AssigneeRoomID:  "room_dm_scout",
			StartedAt:       now.Add(-3 * time.Minute),
			LatestSummary:   "Verifying Android E2E fixtures",
			WorkItemID:      "wi_1",
			Status:          api.TenantRunningTaskStatusRunning,
		},
		{
			TaskID:          "bg_live_2",
			Title:           "Publish release notes",
			OriginRoomID:    "room_general",
			AssigneeAgentID: "act_agent_2",
			AssigneeName:    "Builder",
			StartedAt:       now.Add(-1 * time.Minute),
			WorkItemID:      "wi_2",
			Status:          api.TenantRunningTaskStatusWaitingForApproval,
		},
	})

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Close()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	snap := store.Snapshot()
	if len(snap.RunningTasks) != 2 {
		t.Fatalf("len(snap.RunningTasks) = %d, want 2", len(snap.RunningTasks))
	}
	// room_ops has no active Meta run in WaveC1 fixtures, yet HasRoomRunningActivity must be true!
	if snap.WorkingRoomIDs["room_ops"] {
		t.Fatalf("expected room_ops Meta run to be idle in fixture")
	}
	if !snap.HasRoomRunningActivity("room_ops") || !snap.HasRoomRunningActivity("room_dm_scout") {
		t.Fatalf("expected room_ops and room_dm_scout to report running activity from bg_live_1")
	}
	if got := store.RunningTasksForRoom("room_ops"); len(got) != 1 || got[0].TaskID != "bg_live_1" {
		t.Fatalf("store.RunningTasksForRoom(room_ops) = %+v", got)
	}
	if got := store.RunningTasksForRoom("room_dm_scout"); len(got) != 1 || got[0].TaskID != "bg_live_1" {
		t.Fatalf("store.RunningTasksForRoom(room_dm_scout) = %+v", got)
	}

	// Cancel bg_live_1 -> calls backend cancel and immediately removes it from both room indexes.
	if err := store.CancelBackgroundTask(context.Background(), "room_ops", "bg_live_1"); err != nil {
		t.Fatalf("CancelBackgroundTask: %v", err)
	}
	if canceled := srv.CancelledBackgroundTaskIDs(); len(canceled) != 1 || canceled[0] != "bg_live_1" {
		t.Fatalf("CancelledBackgroundTaskIDs = %v, want [bg_live_1]", canceled)
	}
	if got := store.RunningTasksForRoom("room_ops"); len(got) != 0 {
		t.Fatalf("expected room_ops tasks cleared after cancel, got %+v", got)
	}
	if got := store.RunningTasksForRoom("room_dm_scout"); len(got) != 0 {
		t.Fatalf("expected room_dm_scout tasks cleared after cancel, got %+v", got)
	}
	if got := store.Snapshot().RunningTasks; len(got) != 1 || got[0].TaskID != "bg_live_2" {
		t.Fatalf("expected only bg_live_2 remaining, got %+v", got)
	}

	// Disconnect clears live running tasks so stale indicators never bleed across hosts.
	store.Disconnect()
	if got := store.Snapshot().RunningTasks; len(got) != 0 {
		t.Fatalf("expected RunningTasks cleared on Disconnect, got %+v", got)
	}
	if got := store.RunningTasksForRoom("room_general"); len(got) != 0 {
		t.Fatalf("expected room index cleared on Disconnect, got %+v", got)
	}
}
