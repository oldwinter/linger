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

func TestNormalizeRoutineCadenceRRuleSpan(t *testing.T) {
	t.Parallel()
	check := func(raw string, valid bool) {
		t.Helper()
		got, err := normalizeRoutineCadence(api.RoutineCadence{Kind: "rrule", RRule: &raw})
		if (err == nil) != valid || (valid && (got.RRule == nil || *got.RRule != raw)) {
			t.Errorf("normalizeRoutineCadence(%q) = %+v, %v, want valid=%v", raw, got, err, valid)
		}
	}
	for _, tc := range []struct {
		freq                string
		interval, lastCount int
	}{
		{"HOURLY", 1000, 2562},
		{"DAILY", 2, 53375},
		{"WEEKLY", 2, 7625},
		{"MONTHLY", 1, 3504},
	} {
		rule := fmt.Sprintf("FREQ=%s;INTERVAL=%d", tc.freq, tc.interval)
		check(rule, true)
		check(fmt.Sprintf("%s;COUNT=%d", rule, tc.lastCount), true)
		check(fmt.Sprintf("COUNT=%d;%s", tc.lastCount+1, rule), false)
		check("FREQ="+tc.freq+";INTERVAL=1000;COUNT=100000", false)
	}
	check("rrule:freq=monthly;count=3505", false)
	check("RRULE: freq=monthly;count=3504;byday=MO", true)
	check("FREQ=HOURLY;INTERVAL=0;COUNT=1", false)
	check("FREQ=DAILY;COUNT=100001", false)
	check("FREQ=DAILY;COUNT=9999999999999999999999", false)
	check("FREQ=MONTHLY;COUNT=3505;COUNT=1", false)
}

func TestWorkRoutineSnapshot(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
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

func TestWorkRoutineP03CacheSanitizationFreshEditFetchP21Int64AndWebhooks(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	roomID := srv.Rooms[0].ID
	rawWebhookID := "wh_0123456789abcdef0123456789abcdef"

	// 1. P2-1: 64-bit integer precision preserved verbatim through normalizeRoutineEventRuleRaw & work.routine.create.
	//    P0-3: raw wh_ ID is returned in-memory on create/fresh-get, NEVER persisted in SQLite routine_pages or routines.
	createdWrap := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.create", map[string]any{
		"room_id":     roomID,
		"name":        "Webhook listener with int64",
		"instruction": "Handle deploy webhook",
		"cadence": map[string]any{
			"kind":     "event_listener",
			"timezone": "UTC",
			"event_rules": []map[string]any{
				{
					"source":     "webhook",
					"event":      "call",
					"webhook_id": rawWebhookID,
					"cursor_id":  json.Number("9007199254740993"),
				},
			},
		},
	})
	if !strings.Contains(string(createdWrap.Routine.Cadence), `"cursor_id":9007199254740993`) {
		t.Fatalf("expected exact 64-bit integer 9007199254740993 preserved, got %s", string(createdWrap.Routine.Cadence))
	}

	// Verify SQLite cache (both routine_pages and routines) contains ZERO raw wh_ IDs.
	cs := rt.store.Cache()
	if cs == nil {
		t.Fatal("expected SQLite cache store")
	}
	cachedPages, err := cs.RoutinePages(t.Context(), srv.TenantID)
	if err != nil {
		t.Fatalf("RoutinePages: %v", err)
	}
	pagesBytes, _ := json.Marshal(cachedPages)
	if strings.Contains(string(pagesBytes), rawWebhookID) {
		t.Fatalf("routine_pages persisted raw webhook ID: %s", string(pagesBytes))
	}
	cachedList, err := cs.ListRoutines(t.Context())
	if err != nil {
		t.Fatalf("ListRoutines: %v", err)
	}
	listBytes, _ := json.Marshal(cachedList)
	if strings.Contains(string(listBytes), rawWebhookID) {
		t.Fatalf("routines table persisted raw webhook ID: %s", string(listBytes))
	}

	// Cached work.routine.list also does not expose raw wh_ ID.
	listed := dispatchWorkTestAction[WorkRoutineListResultDTO](t, rt, "work.routine.list", nil)
	listedBytes, _ := json.Marshal(listed)
	if strings.Contains(string(listedBytes), rawWebhookID) {
		t.Fatalf("cached work.routine.list exposed raw webhook ID: %s", string(listedBytes))
	}

	// P0-3: Opening edit performs a live fresh owner fetch via work.routine.get (NOT from SQLite).
	var liveRoomFetches atomic.Int32
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/"+roomID+"/routines" {
			liveRoomFetches.Add(1)
			return false
		}
		if r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+srv.TenantID+"/webhooks" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.WebhookEndpointList{
				Items: []api.WebhookEndpointSummary{
					{ID: rawWebhookID, Name: "Deploy Hook", Adapter: "generic", Enabled: true},
					{ID: "wh_secret_name_2", Name: "wh_9876543210fedcba", Adapter: "generic", Enabled: true},
					{ID: "wh_path_name_3", Name: "/webhooks/prod-secret", Adapter: "generic", Enabled: true},
				},
			})
			return true
		}
		return false
	})
	defer srv.SetBeforeServe(nil)

	freshWrap := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.get", map[string]any{
		"routine_id": createdWrap.Routine.ID,
		"room_id":    roomID,
	})
	if liveRoomFetches.Load() != 1 {
		t.Fatalf("expected work.routine.get to execute 1 live owner fetch, got %d", liveRoomFetches.Load())
	}
	if !strings.Contains(string(freshWrap.Routine.Cadence), rawWebhookID) {
		t.Fatalf("expected fresh owner fetch to return editable webhook_id, got %s", string(freshWrap.Routine.Cadence))
	}

	// Re-verify SQLite STILL has zero raw wh_ IDs even after fresh edit fetch.
	cachedListAfter, _ := cs.ListRoutines(t.Context())
	listAfterBytes, _ := json.Marshal(cachedListAfter)
	if strings.Contains(string(listAfterBytes), rawWebhookID) {
		t.Fatalf("routines table leaked raw webhook ID after work.routine.get: %s", string(listAfterBytes))
	}

	// P0-4 & P1-10: work.routine.webhooks sanitizes secret-shaped and ingest-path-shaped names.
	whRes := dispatchWorkTestAction[struct {
		Items []api.WebhookEndpointSummary `json:"items"`
	}](t, rt, "work.routine.webhooks", nil)
	if len(whRes.Items) != 3 {
		t.Fatalf("expected 3 webhook options, got %+v", whRes.Items)
	}
	if whRes.Items[0].Name != "Deploy Hook" {
		t.Fatalf("expected safe webhook name preserved, got %q", whRes.Items[0].Name)
	}
	if whRes.Items[1].Name != "" || whRes.Items[2].Name != "" {
		t.Fatalf("expected secret/path webhook names masked to empty string, got %+v", whRes.Items)
	}

	// P2-2: Public RRULE write path never emits non-OpenAPI rrule_dtstart.
	cadBytes, err := json.Marshal(api.RoutineCadence{
		Kind:     "rrule",
		Timezone: "UTC",
		RRule:    strPtrTest("FREQ=DAILY;BYHOUR=9;BYMINUTE=0"),
	})
	if err != nil {
		t.Fatalf("marshal cadence: %v", err)
	}
	if strings.Contains(string(cadBytes), "rrule_dtstart") {
		t.Fatalf("public RoutineCadence emitted non-OpenAPI rrule_dtstart: %s", string(cadBytes))
	}

	// P0-3: Offline work.routine.get MUST fail closed instead of returning sanitized cache as editable rules.
	rt.store.SetOnline(false)
	offlineCode, _ := dispatchWorkTestActionExpectError(t, rt, "work.routine.get", map[string]any{
		"routine_id": createdWrap.Routine.ID,
		"room_id":    roomID,
	})
	if offlineCode != "NOT_CONNECTED" {
		t.Fatalf("expected offline work.routine.get to fail with NOT_CONNECTED, got %q", offlineCode)
	}
}

func TestWorkRoutineRound2RedactionMarkersWebhookGuardAndPairedRejection(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	roomID := srv.Rooms[0].ID

	// Create baseline valid two-rule event_listener routine.
	createdWrap := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.create", map[string]any{
		"room_id":     roomID,
		"name":        "Two-rule listener",
		"instruction": "Handle alerts",
		"cadence": map[string]any{
			"kind":     "event_listener",
			"timezone": "UTC",
			"event_rules": []map[string]any{
				{"source": "slack", "event": "message", "contains": "build failed"},
				{"source": "github", "event": "pr_opened", "in": []string{"org/repo"}},
			},
		},
	})

	// F01: Reject BOTH [REDACTED] and [redacted-path] (mixed case & embedded) across two-rule sibling edits.
	redactedCases := []string{
		"[REDACTED]",
		"[redacted]",
		"[redacted-path]",
		"[Redacted-Path]",
		"error in [redacted-path]/build.log",
		"prefix [ReDaCtEd] suffix",
	}
	for _, marker := range redactedCases {
		code, _ := dispatchWorkTestActionExpectError(t, rt, "work.routine.update", map[string]any{
			"routine_id":        createdWrap.Routine.ID,
			"expected_revision": createdWrap.Routine.Revision,
			"cadence": map[string]any{
				"kind":     "event_listener",
				"timezone": "UTC",
				"event_rules": []map[string]any{
					{"source": "slack", "event": "message", "contains": marker},
					{"source": "github", "event": "pr_merged", "in": []string{"org/repo"}},
				},
			},
		})
		if code != "INVALID_PAYLOAD" {
			t.Fatalf("F01: expected INVALID_PAYLOAD for redacted event_rules marker %q, got %q", marker, code)
		}
	}

	// F01: Name-only PATCH omits cadence and succeeds.
	renamed := dispatchWorkTestAction[struct {
		Routine api.Routine `json:"routine"`
	}](t, rt, "work.routine.update", map[string]any{
		"routine_id":        createdWrap.Routine.ID,
		"expected_revision": createdWrap.Routine.Revision,
		"name":              "Renamed safely",
	})
	if renamed.Routine.Name != "Renamed safely" {
		t.Fatalf("F01: expected rename-only update to succeed, got %+v", renamed.Routine)
	}

	// R3-03: Reject redacted cache placeholders in changed name, instruction, and precheck_command fields.
	for _, tc := range []struct {
		field string
		value string
	}{
		{"name", "Daily [REDACTED] check"},
		{"instruction", "Handle [REDACTED] and post summary"},
		{"instruction", "Read [redacted-path]/secret.txt"},
		{"precheck_command", "curl -H [REDACTED] https://example.com && echo ok"},
	} {
		code, _ := dispatchWorkTestActionExpectError(t, rt, "work.routine.update", map[string]any{
			"routine_id":        renamed.Routine.ID,
			"expected_revision": renamed.Routine.Revision,
			tc.field:            tc.value,
		})
		if code != "INVALID_PAYLOAD" {
			t.Fatalf("R3-03: expected INVALID_PAYLOAD for redacted %s=%q, got %q", tc.field, tc.value, code)
		}
	}

	// F04: Reject redacted wait_event_key placeholders ([redacted] / [redacted-path]) at bridge.
	for _, marker := range []string{"[redacted]", "[REDACTED]", "[redacted-path]", "prefix-[Redacted-Path]"} {
		code, _ := dispatchWorkTestActionExpectError(t, rt, "work.routine.update", map[string]any{
			"routine_id":        renamed.Routine.ID,
			"expected_revision": renamed.Routine.Revision,
			"cadence": map[string]any{
				"kind":              "once_wait",
				"timezone":          "UTC",
				"run_at":            "2026-12-25T10:00:00Z",
				"wait_event_source": "webhook",
				"wait_event_key":    marker,
			},
		})
		if code != "INVALID_PAYLOAD" {
			t.Fatalf("F04: expected INVALID_PAYLOAD for redacted wait_event_key %q, got %q", marker, code)
		}
	}

	// F03: Aligned synthetic webhook display name guard (Bearer-, xapp-, th_pat_, wh_, /webhooks/, /hooks/v1/, Basic cred).
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+srv.TenantID+"/webhooks" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.WebhookEndpointList{
				Items: []api.WebhookEndpointSummary{
					{ID: "wh_safe_1", Name: "Deploy Alerts", Adapter: "generic", Enabled: true},
					{ID: "wh_safe_2", Name: "Basic Alerts", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_1", Name: "Bearer-prod-token-12345", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_2", Name: "bearer-short", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_3", Name: "Bearer supersecrettoken123", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_4", Name: "xapp-1-a0123456789-0123456789abcdef", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_5", Name: "th_pat_abcdef1234567890", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_6", Name: "wh_0123456789abcdef", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_7", Name: "/webhooks/prod-secret-path", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_8", Name: "/hooks/v1/wh_abc12345678", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_9", Name: "Basic dXNlcjpwYXNz", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_10", Name: "deploy_ghp_1234567890abcdef", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_11", Name: "ci_gho_abcdef1234", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_12", Name: "prod_AKIAIOSFODNN7EXAMPLE", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_13", Name: "prod_ASIAIOSFODNN7EXAMPLE", Adapter: "generic", Enabled: true},
					{ID: "wh_sec_14", Name: "deploy_ASIAIOSFODNN7EXAMPLE_hook", Adapter: "generic", Enabled: true},
				},
			})
			return true
		}
		return false
	})
	whRes := dispatchWorkTestAction[struct {
		Items []api.WebhookEndpointSummary `json:"items"`
	}](t, rt, "work.routine.webhooks", nil)
	if len(whRes.Items) != 16 {
		t.Fatalf("F03: expected 16 webhook options, got %d", len(whRes.Items))
	}
	if whRes.Items[0].Name != "Deploy Alerts" || whRes.Items[1].Name != "Basic Alerts" {
		t.Fatalf("F03: expected benign webhook names preserved, got %q and %q", whRes.Items[0].Name, whRes.Items[1].Name)
	}
	for i := 2; i < len(whRes.Items); i++ {
		if whRes.Items[i].Name != "" {
			t.Fatalf("F03: expected sensitive webhook[%d] (%s) masked to empty, got %q", i, whRes.Items[i].ID, whRes.Items[i].Name)
		}
	}

	// F06: Paired gateway 403 FORBIDDEN_PATH on /v0/tenants/{tenantId}/webhooks returns WEBHOOKS_UNSUPPORTED_VIA_GATEWAY.
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+srv.TenantID+"/webhooks" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"code":"FORBIDDEN_PATH","message":"path not allowed on paired gateway"}}`))
			return true
		}
		return false
	})
	defer srv.SetBeforeServe(nil)

	pairedCode, _ := dispatchWorkTestActionExpectError(t, rt, "work.routine.webhooks", nil)
	if pairedCode != "WEBHOOKS_UNSUPPORTED_VIA_GATEWAY" {
		t.Fatalf("F06: expected WEBHOOKS_UNSUPPORTED_VIA_GATEWAY on 403 FORBIDDEN_PATH, got %q", pairedCode)
	}
}

func strPtrTest(s string) *string { return &s }
