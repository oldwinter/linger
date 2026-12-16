package corebridge

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestWorkRoutineSnapshot(t *testing.T) {
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	for i := 2; i <= 50; i++ {
		srv.Rooms = append(srv.Rooms, api.RoomListItem{ID: fmt.Sprintf("room_%d", i), TenantID: srv.TenantID})
	}
	var count, active, peak atomic.Int32
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/v0/events" {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, ": connected\n\n")
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return true
		}
		if r.URL.Path == "/v0/routines/room_2" && r.Method == "DELETE" {
			w.WriteHeader(http.StatusNoContent)
			return true
		}
		if !strings.HasSuffix(r.URL.Path, "/routines") {
			return false
		}
		count.Add(1)
		n := active.Add(1)
		defer active.Add(-1)
		for p := peak.Load(); n > p && !peak.CompareAndSwap(p, n); p = peak.Load() {
		}
		time.Sleep(10 * time.Millisecond)
		room := strings.Split(r.URL.Path, "/")[3]
		_ = json.NewEncoder(w).Encode(api.RoutineList{Items: []api.Routine{{ID: room, RoomID: room}}})
		return true
	})
	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir()})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	if err := rt.store.ConfigurePreviewHost(t.Context(), srv.URL, srv.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}
	check := func(label string, want int32) {
		n, p := count.Swap(0), peak.Swap(0)
		t.Logf("%s requests=%d peak=%d", label, n, p)
		if n != want || p > 4 {
			t.Errorf("want %d requests and peak <= 4", want)
		}
	}
	check("legacy host full refresh", 50)
	for _, tc := range []struct {
		label    string
		payload  any
		requests int32
		size     int
	}{{"work open", nil, 0, 50}, {"dirty", nil, 0, 50}, {"manual", map[string]bool{"refresh": true}, 50, 50}, {"filtered", map[string]string{"room_id": "room_2"}, 1, 1}} {
		got := dispatchWorkTestAction[WorkRoutineListResultDTO](t, rt, "work.routine.list", tc.payload)
		check(tc.label, tc.requests)
		if len(got.Items) != tc.size {
			t.Fatalf("unexpected routine count %d", len(got.Items))
		}
	}
	dispatchWorkTestAction[map[string]any](t, rt, "work.routine.delete", map[string]string{"routine_id": "room_2"})
	wait := func(ready func() bool) {
		t.Helper()
		for deadline := time.Now().Add(4 * time.Second); !ready(); {
			if time.Now().After(deadline) {
				t.Fatal("timed out waiting for legacy stream")
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	wait(func() bool { return rt.store.Snapshot().SSEState == realtime.StateConnected })
	rt.store.SetOnline(false)
	wait(func() bool { return rt.store.Snapshot().SSEState == realtime.StatePaused })
	offline := dispatchWorkTestAction[WorkRoutineListResultDTO](t, rt, "work.routine.list", nil)
	if len(offline.Items) != 49 || !offline.Offline || len(rt.store.Snapshot().Routines) != 49 {
		t.Fatalf("stale offline routines: %d", len(offline.Items))
	}
	rt.store.SetOnline(true)
	wait(func() bool { return len(rt.store.Snapshot().Routines) == 50 })
	check("legacy reconnect without resync", 50)
}

func TestWorkRoutineBridgeConflictPaginationValidationAndI18n(t *testing.T) {
	rt, srv := startConnectedWorkFakeRuntime(t)
	roomID := srv.Rooms[0].ID
	c2 := srv.C2State()

	// 1. Create a routine and verify validation of model_override whitespace and precheck_command > 1000 chars.
	code, _ := dispatchWorkTestActionExpectError(t, rt, "work.routine.create", map[string]any{
		"room_id":        roomID,
		"name":           "Bad model",
		"instruction":    "Run",
		"cadence":        map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
		"model_override": "claude sonnet 4",
	})
	if code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for model_override with spaces, got %q", code)
	}

	code, _ = dispatchWorkTestActionExpectError(t, rt, "work.routine.create", map[string]any{
		"room_id":          roomID,
		"name":             "Long precheck",
		"instruction":      "Run",
		"cadence":          map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
		"precheck_command": strings.Repeat("a", 1001),
	})
	if code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for precheck_command > 1000 chars, got %q", code)
	}

	createdWrap := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.create", map[string]any{
		"room_id":     roomID,
		"name":        "Audit routine",
		"instruction": "Verify",
		"cadence":     map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
	})
	routineID := createdWrap.Routine.ID

	// 2. Unknown future results_to_mode combined with new_thread passes through without local false rejection.
	unknownModeWrap := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.update", map[string]any{
		"routine_id":        routineID,
		"expected_revision": createdWrap.Routine.Revision,
		"name":              "Audit routine v2",
		"runs_in_mode":      "new_thread",
		"results_to_mode":   "future_webhook_sink",
	})
	if unknownModeWrap.Routine.ResultsToMode == nil || *unknownModeWrap.Routine.ResultsToMode != "future_webhook_sink" {
		t.Fatalf("expected unknown future results_to_mode preserved, got %+v", unknownModeWrap.Routine.ResultsToMode)
	}

	// 3. Seed 25 runs and verify cursor pagination (page 1 = 20, page 2 = 5).
	now := time.Now().UTC()
	runs := make([]api.RoutineRun, 0, 25)
	for i := 1; i <= 25; i++ {
		status := "succeeded"
		if i == 1 {
			status = "running"
		}
		runs = append(runs, api.RoutineRun{
			ID:          fmt.Sprintf("rr_pg_%02d", i),
			TenantID:    srv.TenantID,
			RoomID:      roomID,
			RoutineID:   routineID,
			TriggerKind: "scheduled",
			Status:      status,
			StartedAt:   now.Add(-time.Duration(i) * time.Minute),
			CreatedAt:   now,
			UpdatedAt:   now,
		})
	}
	c2.RoutineRuns[routineID] = runs

	page1 := dispatchWorkTestAction[WorkRoutineRunListResultDTO](t, rt, "work.routine.runs", map[string]any{
		"routine_id": routineID,
		"limit":      20,
	})
	if len(page1.Items) != 20 || !page1.HasMore || page1.NextCursor != "20" {
		t.Fatalf("unexpected page1 runs pagination: len=%d hasMore=%v cursor=%q", len(page1.Items), page1.HasMore, page1.NextCursor)
	}
	page2 := dispatchWorkTestAction[WorkRoutineRunListResultDTO](t, rt, "work.routine.runs", map[string]any{
		"routine_id": routineID,
		"limit":      20,
		"cursor":     page1.NextCursor,
	})
	if len(page2.Items) != 5 || page2.HasMore || page2.NextCursor != "" || page2.Items[0].ID != "rr_pg_21" {
		t.Fatalf("unexpected page2 runs pagination: len=%d hasMore=%v cursor=%q first=%+v", len(page2.Items), page2.HasMore, page2.NextCursor, page2.Items)
	}

	// 4. Real HTTP 409 CONFLICT on work.routine.runCancel (already finished run) MUST surface code "CONFLICT" (not ACTION_FAILED).
	conflictCode, _ := dispatchWorkTestActionExpectError(t, rt, "work.routine.runCancel", map[string]any{
		"routine_id": routineID,
		"run_id":     "rr_pg_02",
	})
	if conflictCode != "CONFLICT" {
		t.Fatalf("expected HTTP 409 run cancel to return bridge code CONFLICT, got %q", conflictCode)
	}

	// 5. Real HTTP 409 CONFLICT on work.routine.update (stale revision) MUST surface code "CONFLICT".
	c2.FailNextRoutine = "Reminder was updated by another request"
	updateConflictCode, _ := dispatchWorkTestActionExpectError(t, rt, "work.routine.update", map[string]any{
		"routine_id":        routineID,
		"expected_revision": unknownModeWrap.Routine.Revision,
		"name":              "Stale rename",
	})
	if updateConflictCode != "CONFLICT" {
		t.Fatalf("expected HTTP 409 routine update to return bridge code CONFLICT, got %q", updateConflictCode)
	}

	// 6. Bare HTTP 409 without error code still classifies to CONFLICT; specific TeamHub 409 codes pass through intact.
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/rr_pg_01/cancel") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"message":"run already completed"}}`))
			return true
		}
		if r.Method == http.MethodPatch && strings.HasSuffix(r.URL.Path, "/v0/routines/"+routineID) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"ROOM_ARCHIVED","message":"Restore this Room before managing or running Routines."}}`))
			return true
		}
		return false
	})
	defer srv.SetBeforeServe(nil)

	bare409Code, _ := dispatchWorkTestActionExpectError(t, rt, "work.routine.runCancel", map[string]any{
		"routine_id": routineID,
		"run_id":     "rr_pg_01",
	})
	if bare409Code != "CONFLICT" {
		t.Fatalf("expected bare HTTP 409 to classify as CONFLICT, got %q", bare409Code)
	}

	archivedCode, _ := dispatchWorkTestActionExpectError(t, rt, "work.routine.update", map[string]any{
		"routine_id":        routineID,
		"expected_revision": unknownModeWrap.Routine.Revision,
		"name":              "Archived rename",
	})
	if archivedCode != "ROOM_ARCHIVED" {
		t.Fatalf("expected ROOM_ARCHIVED code preserved, got %q", archivedCode)
	}

	// 7. Gateway 403 FORBIDDEN_PATH returns localized zh-Hans message when locale is zh-Hans.
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageZhHans)
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/cancel") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"code":"FORBIDDEN_PATH","message":"Route is not allowed"}}`))
			return true
		}
		return false
	})
	gwCode, gwMsg := dispatchWorkTestActionExpectError(t, rt, "work.routine.runCancel", map[string]any{
		"routine_id": routineID,
		"run_id":     "rr_pg_01",
	})
	if gwCode != "CANCEL_UNSUPPORTED_VIA_GATEWAY" {
		t.Fatalf("expected CANCEL_UNSUPPORTED_VIA_GATEWAY, got %q", gwCode)
	}
	if !strings.Contains(gwMsg, "\u81ea\u52a8\u5316") || strings.Contains(strings.ToLower(gwMsg), "routine") {
		t.Fatalf("expected zh-Hans localized gateway message without legacy Routine copy, got %q", gwMsg)
	}
}

func TestWorkRoutineP2EventListenerRRuleExternalDeliveryAndFoldedRuns(t *testing.T) {
	rt, srv := startConnectedWorkFakeRuntime(t)
	roomID := srv.Rooms[0].ID
	c2 := srv.C2State()

	// 1. Reject redacted event_rules submission and precheck_command on event_listener.
	code, _ := dispatchWorkTestActionExpectError(t, rt, "work.routine.create", map[string]any{
		"room_id":     roomID,
		"name":        "Redacted rule",
		"instruction": "Should fail",
		"cadence": map[string]any{
			"kind":     "event_listener",
			"timezone": "UTC",
			"event_rules": []map[string]any{
				{"source": "webhook", "event": "call", "webhook_id": "[redacted]"},
			},
		},
	})
	if code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for [redacted] event_rules, got %q", code)
	}

	code, _ = dispatchWorkTestActionExpectError(t, rt, "work.routine.create", map[string]any{
		"room_id":          roomID,
		"name":             "Event listener with precheck",
		"instruction":      "Should fail",
		"precheck_command": "gh pr list",
		"cadence": map[string]any{
			"kind":     "event_listener",
			"timezone": "UTC",
			"event_rules": []map[string]any{
				{"source": "slack", "event": "message"},
			},
		},
	})
	if code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for precheck_command on event_listener, got %q", code)
	}

	// 2. Reject external_channel with new_thread or missing target.
	code, _ = dispatchWorkTestActionExpectError(t, rt, "work.routine.create", map[string]any{
		"room_id":         roomID,
		"name":            "Bad external combo",
		"instruction":     "Should fail",
		"cadence":         map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
		"runs_in_mode":    "new_thread",
		"results_to_mode": "external_channel",
	})
	if code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for new_thread + external_channel, got %q", code)
	}

	// 3. Create event_listener preserving unknown future keys + external_channel target.
	createdWrap := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.create", map[string]any{
		"room_id":           roomID,
		"name":              "Multi-source listener",
		"instruction":       "Triage incoming signals",
		"mention_actor_id":  "act_agent_1",
		"results_to_mode":   "external_channel",
		"results_to_target": "channel:T_ACME:C_OPS",
		"cadence": map[string]any{
			"kind":     "event_listener",
			"timezone": "UTC",
			"event_rules": []map[string]any{
				{"source": "Slack", "event": "Reaction", "on": "mine", "future_cli_key": "keep"},
			},
		},
	})
	if createdWrap.Routine.ResultsToTarget == nil || *createdWrap.Routine.ResultsToTarget != "channel:T_ACME:C_OPS" {
		t.Fatalf("expected results_to_target saved, got %+v", createdWrap.Routine.ResultsToTarget)
	}
	if !strings.Contains(string(createdWrap.Routine.Cadence), `"future_cli_key":"keep"`) {
		t.Fatalf("expected unknown event_rules field preserved losslessly, got %s", string(createdWrap.Routine.Cadence))
	}

	// 4. Create RRULE routine and clear results_to_target via PATCH null.
	rruleWrap := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.create", map[string]any{
		"room_id":           roomID,
		"name":              "Monthly close",
		"instruction":       "Compile report",
		"results_to_mode":   "linear_issue",
		"results_to_target": "linear:ENG-123",
		"cadence": map[string]any{
			"kind":     "rrule",
			"timezone": "Asia/Shanghai",
			"rrule":    "FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=18;BYMINUTE=0",
		},
	})
	if rruleWrap.Routine.ResultsToTarget == nil || *rruleWrap.Routine.ResultsToTarget != "linear:ENG-123" {
		t.Fatalf("expected linear_issue results_to_target saved, got %+v", rruleWrap.Routine.ResultsToTarget)
	}

	clearedWrap := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.update", map[string]any{
		"routine_id":        rruleWrap.Routine.ID,
		"expected_revision": rruleWrap.Routine.Revision,
		"results_to_mode":   "room",
		"results_to_target": nil,
	})
	if clearedWrap.Routine.ResultsToTarget != nil {
		t.Fatalf("expected results_to_target cleared to nil, got %+v", clearedWrap.Routine.ResultsToTarget)
	}

	// 5. Verify folded_event_count and external_delivery_status survive work.routine.runs.
	folded := 5
	extStatus := "delivered"
	extDetail := "Posted to Linear ENG-123"
	now := time.Now().UTC()
	c2.RoutineRuns[createdWrap.Routine.ID] = []api.RoutineRun{{
		ID:                     "rr_p2_folded",
		TenantID:               srv.TenantID,
		RoomID:                 roomID,
		RoutineID:              createdWrap.Routine.ID,
		TriggerKind:            "event_listener",
		Status:                 "succeeded",
		StartedAt:              now,
		FoldedEventCount:       &folded,
		ExternalDeliveryStatus: &extStatus,
		ExternalDeliveryDetail: &extDetail,
		CreatedAt:              now,
		UpdatedAt:              now,
	}}
	runsOut := dispatchWorkTestAction[WorkRoutineRunListResultDTO](t, rt, "work.routine.runs", map[string]any{
		"routine_id": createdWrap.Routine.ID,
		"limit":      10,
	})
	if len(runsOut.Items) != 1 || runsOut.Items[0].FoldedEventCount == nil || *runsOut.Items[0].FoldedEventCount != 5 ||
		runsOut.Items[0].ExternalDeliveryStatus == nil || *runsOut.Items[0].ExternalDeliveryStatus != "delivered" {
		t.Fatalf("expected P2 folded run fields through bridge, got %+v", runsOut.Items)
	}
}
