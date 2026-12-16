package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestAutomationP1WireContractsStrict(t *testing.T) {
	ctx := context.Background()
	now := "2026-12-14T10:00:00Z"

	var (
		mu              sync.Mutex
		sawTenantQuery  string
		sawPatchRawKeys map[string]json.RawMessage
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/routines":
			mu.Lock()
			sawTenantQuery = r.URL.RawQuery
			mu.Unlock()
			_, _ = w.Write([]byte(`{
				"items":[
					{
						"id":"rt_watch_1",
						"tenant_id":"ten_1",
						"room_id":"room_1",
						"name":"Watch PR #1245",
						"instruction":"Keep CI green on PR #1245",
						"enabled":true,
						"revision":4,
						"mention_actor_id":"act_agent_1",
						"cadence":{
							"kind":"once_wait",
							"timezone":"UTC",
							"run_at":"2026-12-15T10:00:00Z",
							"wait_event_source":"github",
							"wait_event_key":"oldwinter/linger#1245",
							"wait_event_kinds":["workflow_finished:failure","ci_passed"]
						},
						"model_override":"claude-sonnet-4-6",
						"reasoning_effort_override":"high",
						"work_item_id":"wi_42",
						"missed_run_grace_minutes":15,
						"runs_in_mode":"new_thread",
						"results_to_mode":"thread",
						"precheck_command":"gh pr checks 1245",
						"last_fire_status":"fired",
						"last_fire_at":"2026-12-14T09:50:00Z",
						"last_fire_detail":"Triggered on workflow_finished:failure",
						"watch_pr":{
							"pr_subject":"oldwinter/linger#1245",
							"attempt":1,
							"max_attempts":3,
							"last_head_sha":"abcdef1234567",
							"awaiting_push":false,
							"work_item_id":"wi_42"
						},
						"created_by_actor_id":"act_1",
						"created_at":"` + now + `",
						"updated_at":"` + now + `"
					}
				],
				"page":{"has_more":false}
			}`))

		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_1/routines":
			var req struct {
				Name                    string             `json:"name"`
				Instruction             string             `json:"instruction"`
				MentionActorID          *string            `json:"mention_actor_id"`
				Cadence                 api.RoutineCadence `json:"cadence"`
				ModelOverride           *string            `json:"model_override"`
				ReasoningEffortOverride *string            `json:"reasoning_effort_override"`
				WorkItemID              *string            `json:"work_item_id"`
				MissedRunGraceMinutes   *int               `json:"missed_run_grace_minutes"`
				RunsInMode              *string            `json:"runs_in_mode"`
				ResultsToMode           *string            `json:"results_to_mode"`
				PrecheckCommand         *string            `json:"precheck_command"`
			}
			decodeStrict(t, r, &req)
			if req.Cadence.Kind != "once_wait" || req.Cadence.WaitEventSource == nil || *req.Cadence.WaitEventSource != "github" {
				t.Fatalf("unexpected once_wait cadence: %+v", req.Cadence)
			}
			if req.ModelOverride == nil || *req.ModelOverride != "claude-sonnet-4-6" ||
				req.ReasoningEffortOverride == nil || *req.ReasoningEffortOverride != "medium" ||
				req.WorkItemID == nil || *req.WorkItemID != "wi_99" ||
				req.MissedRunGraceMinutes == nil || *req.MissedRunGraceMinutes != 30 ||
				req.RunsInMode == nil || *req.RunsInMode != "new_thread" ||
				req.ResultsToMode == nil || *req.ResultsToMode != "thread" ||
				req.PrecheckCommand == nil || *req.PrecheckCommand != "test -f ready" {
				t.Fatalf("missing P1 create fields: %+v", req)
			}
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"id":"rt_p1","tenant_id":"ten_1","room_id":"room_1","name":"` + req.Name + `","instruction":"` + req.Instruction + `","enabled":true,"revision":1,"mention_actor_id":"act_agent_1","cadence":{"kind":"once_wait","timezone":"UTC","run_at":"2026-12-15T10:00:00Z","wait_event_source":"github","wait_event_key":"oldwinter/linger#1245","wait_event_kinds":["ci_passed"]},"model_override":"claude-sonnet-4-6","reasoning_effort_override":"medium","work_item_id":"wi_99","missed_run_grace_minutes":30,"runs_in_mode":"new_thread","results_to_mode":"thread","precheck_command":"test -f ready","created_by_actor_id":"act_1","created_at":"` + now + `","updated_at":"` + now + `"}`))

		case r.Method == http.MethodPatch && r.URL.Path == "/v0/routines/rt_p1":
			var raw map[string]json.RawMessage
			decodeStrict(t, r, &raw)
			mu.Lock()
			sawPatchRawKeys = raw
			mu.Unlock()
			_, _ = w.Write([]byte(`{"id":"rt_p1","tenant_id":"ten_1","room_id":"room_1","name":"Wait CI","instruction":"Notify when green","enabled":true,"revision":2,"cadence":{"kind":"once_wait","timezone":"UTC","wait_event_source":"github","wait_event_key":"oldwinter/linger#1245","wait_event_kinds":["ci_passed"]},"model_override":"claude-opus-4-6","reasoning_effort_override":"high","work_item_id":"wi_99","runs_in_mode":"new_thread","results_to_mode":"thread","created_by_actor_id":"act_1","created_at":"` + now + `","updated_at":"` + now + `"}`))

		case r.Method == http.MethodGet && r.URL.Path == "/v0/routines/rt_p1/runs":
			if r.URL.Query().Get("limit") != "25" {
				t.Fatalf("expected limit=25, got %q", r.URL.RawQuery)
			}
			_, _ = w.Write([]byte(`{
				"items":[
					{"id":"rr_1","tenant_id":"ten_1","room_id":"room_1","routine_id":"rt_p1","trigger_kind":"scheduled","status":"running","started_at":"` + now + `","cancellation_requested_at":"2026-12-14T10:01:00Z","created_at":"` + now + `","updated_at":"` + now + `"},
					{"id":"rr_2","tenant_id":"ten_1","room_id":"room_1","routine_id":"rt_p1","trigger_kind":"manual","status":"succeeded","started_at":"` + now + `","finished_at":"` + now + `","summary":"All checks green","created_at":"` + now + `","updated_at":"` + now + `"},
					{"id":"rr_3","tenant_id":"ten_1","room_id":"room_1","routine_id":"rt_p1","trigger_kind":"once_wait","status":"failed","started_at":"` + now + `","finished_at":"` + now + `","error_message":"runner timeout","created_at":"` + now + `","updated_at":"` + now + `"},
					{"id":"rr_4","tenant_id":"ten_1","room_id":"room_1","routine_id":"rt_p1","trigger_kind":"scheduled","status":"skipped_precheck","started_at":"` + now + `","finished_at":"` + now + `","created_at":"` + now + `","updated_at":"` + now + `"},
					{"id":"rr_5","tenant_id":"ten_1","room_id":"room_1","routine_id":"rt_p1","trigger_kind":"scheduled","status":"skipped_overlap","started_at":"` + now + `","finished_at":"` + now + `","created_at":"` + now + `","updated_at":"` + now + `"},
					{"id":"rr_6","tenant_id":"ten_1","room_id":"room_1","routine_id":"rt_p1","trigger_kind":"scheduled","status":"skipped_missed_grace","started_at":"` + now + `","finished_at":"` + now + `","created_at":"` + now + `","updated_at":"` + now + `"},
					{"id":"rr_7","tenant_id":"ten_1","room_id":"room_1","routine_id":"rt_p1","trigger_kind":"watch_pr","status":"skipped_inactive","started_at":"` + now + `","finished_at":"` + now + `","created_at":"` + now + `","updated_at":"` + now + `"},
					{"id":"rr_8","tenant_id":"ten_1","room_id":"room_1","routine_id":"rt_p1","trigger_kind":"app_listener","status":"skipped_closed","started_at":"` + now + `","finished_at":"` + now + `","created_at":"` + now + `","updated_at":"` + now + `"},
					{"id":"rr_9","tenant_id":"ten_1","room_id":"room_1","routine_id":"rt_p1","trigger_kind":"webhook","status":"canceled","started_at":"` + now + `","finished_at":"` + now + `","created_at":"` + now + `","updated_at":"` + now + `"}
				],
				"page":{"next_cursor":"cur_next","has_more":true}
			}`))

		case r.Method == http.MethodPost && r.URL.Path == "/v0/routines/rt_p1/runs/rr_sync/cancel":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"id":"rr_sync","tenant_id":"ten_1","room_id":"room_1","routine_id":"rt_p1","trigger_kind":"manual","status":"canceled","started_at":"` + now + `","finished_at":"` + now + `","created_at":"` + now + `","updated_at":"` + now + `"}`))

		case r.Method == http.MethodPost && r.URL.Path == "/v0/routines/rt_p1/runs/rr_async/cancel":
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"id":"rr_async","tenant_id":"ten_1","room_id":"room_1","routine_id":"rt_p1","trigger_kind":"schedule","status":"running","started_at":"` + now + `","cancellation_requested_at":"2026-12-14T10:02:00Z","created_at":"` + now + `","updated_at":"` + now + `"}`))

		default:
			t.Fatalf("unexpected request: %s %s?%s", r.Method, r.URL.Path, r.URL.RawQuery)
		}
	}))
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "lmc_auto_p1_tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	enabledTrue := true
	tenantPage, err := cl.ListTenantRoutines(ctx, "ten_1", api.TenantRoutineListOptions{
		RoomID:  "room_1",
		Enabled: &enabledTrue,
		Limit:   20,
	})
	if err != nil || len(tenantPage.Items) != 1 {
		t.Fatalf("ListTenantRoutines: page=%+v err=%v", tenantPage, err)
	}
	mu.Lock()
	gotQuery := sawTenantQuery
	mu.Unlock()
	if !strings.Contains(gotQuery, "room_id=room_1") || !strings.Contains(gotQuery, "enabled=true") || !strings.Contains(gotQuery, "limit=20") {
		t.Fatalf("unexpected ListTenantRoutines query: %q", gotQuery)
	}
	wpr := tenantPage.Items[0]
	if wpr.WatchPR == nil || wpr.WatchPR.PRSubject != "oldwinter/linger#1245" || wpr.WatchPR.MaxAttempts != 3 ||
		wpr.ModelOverride == nil || *wpr.ModelOverride != "claude-sonnet-4-6" ||
		wpr.ReasoningEffortOverride == nil || *wpr.ReasoningEffortOverride != "high" ||
		wpr.WorkItemID == nil || *wpr.WorkItemID != "wi_42" ||
		wpr.MissedRunGraceMinutes == nil || *wpr.MissedRunGraceMinutes != 15 ||
		wpr.RunsInMode == nil || *wpr.RunsInMode != "new_thread" ||
		wpr.ResultsToMode == nil || *wpr.ResultsToMode != "thread" ||
		wpr.PrecheckCommand == nil || *wpr.PrecheckCommand != "gh pr checks 1245" ||
		wpr.LastFireStatus == nil || *wpr.LastFireStatus != "fired" ||
		wpr.LastFireAt == nil ||
		wpr.LastFireDetail == nil || *wpr.LastFireDetail != "Triggered on workflow_finished:failure" ||
		wpr.EffectiveLastFireDetail() != "Triggered on workflow_finished:failure" {
		t.Fatalf("unexpected decoded tenant routine P1 fields: %+v", wpr)
	}

	canonicalDetail := "Canonical OpenAPI detail"
	legacyErr := "Legacy error fallback"
	both := api.Routine{LastFireDetail: &canonicalDetail, LastFireError: &legacyErr}
	if got := both.EffectiveLastFireDetail(); got != canonicalDetail {
		t.Fatalf("EffectiveLastFireDetail() with both = %q, want canonical %q", got, canonicalDetail)
	}
	legacyOnly := api.Routine{LastFireError: &legacyErr}
	if got := legacyOnly.EffectiveLastFireDetail(); got != legacyErr {
		t.Fatalf("EffectiveLastFireDetail() legacy fallback = %q, want %q", got, legacyErr)
	}

	src := "github"
	key := "oldwinter/linger#1245"
	runAt := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	mention := "act_agent_1"
	model := "claude-sonnet-4-6"
	effort := "medium"
	wiID := "wi_99"
	grace := 30
	runsIn := "new_thread"
	resultsTo := "thread"
	precheck := "test -f ready"
	created, err := cl.CreateRoomRoutineTyped(ctx, "room_1", api.RoutineCreateInput{
		Name:           "Wait CI",
		Instruction:    "Notify when green",
		MentionActorID: &mention,
		Cadence: api.RoutineCadence{
			Kind:            "once_wait",
			Timezone:        "UTC",
			RunAt:           &runAt,
			WaitEventSource: &src,
			WaitEventKey:    &key,
			WaitEventKinds:  []string{"ci_passed"},
		},
		ModelOverride:           &model,
		ReasoningEffortOverride: &effort,
		WorkItemID:              &wiID,
		MissedRunGraceMinutes:   &grace,
		RunsInMode:              &runsIn,
		ResultsToMode:           &resultsTo,
		PrecheckCommand:         &precheck,
	})
	if err != nil || created.ID != "rt_p1" {
		t.Fatalf("CreateRoomRoutineTyped: rt=%+v err=%v", created, err)
	}

	_, err = cl.UpdateRoutineTyped(ctx, "rt_p1", api.RoutineUpdateInput{
		ExpectedRevision:        1,
		ModelOverride:           api.OptionalStringValue("claude-opus-4-6"),
		ReasoningEffortOverride: api.OptionalStringValue("high"),
		PrecheckCommand:         api.OptionalStringNull(),
		MissedRunGraceMinutes:   api.OptionalIntNull(),
	})
	if err != nil {
		t.Fatalf("UpdateRoutineTyped tri-state: %v", err)
	}
	mu.Lock()
	patchKeys := sawPatchRawKeys
	mu.Unlock()
	if string(patchKeys["model_override"]) != `"claude-opus-4-6"` {
		t.Fatalf("expected model_override set on wire, got %s", string(patchKeys["model_override"]))
	}
	if string(patchKeys["precheck_command"]) != "null" {
		t.Fatalf("expected precheck_command=null on wire, got %s", string(patchKeys["precheck_command"]))
	}
	if string(patchKeys["missed_run_grace_minutes"]) != "null" {
		t.Fatalf("expected missed_run_grace_minutes=null on wire, got %s", string(patchKeys["missed_run_grace_minutes"]))
	}
	if _, exists := patchKeys["work_item_id"]; exists {
		t.Fatalf("expected omitted work_item_id to be absent from PATCH wire payload, got %s", string(patchKeys["work_item_id"]))
	}

	runsPage, err := cl.ListRoutineRuns(ctx, "rt_p1", 25, "")
	if err != nil || len(runsPage.Items) != 9 || !runsPage.Page.HasMore || runsPage.Page.NextCursor == nil || *runsPage.Page.NextCursor != "cur_next" {
		t.Fatalf("ListRoutineRuns: page=%+v err=%v", runsPage, err)
	}
	if runsPage.Items[0].CancellationRequestedAt == nil || runsPage.Items[0].CancellationRequestedAt.UTC().Format(time.RFC3339) != "2026-12-14T10:01:00Z" {
		t.Fatalf("expected cancellation_requested_at decoded, got %+v", runsPage.Items[0])
	}
	wantStatuses := []string{
		"running", "succeeded", "failed", "skipped_precheck", "skipped_overlap",
		"skipped_missed_grace", "skipped_inactive", "skipped_closed", "canceled",
	}
	for i, want := range wantStatuses {
		if runsPage.Items[i].Status != want {
			t.Fatalf("run[%d].Status = %q, want %q", i, runsPage.Items[i].Status, want)
		}
	}

	syncRun, syncCode, err := cl.CancelRoutineRun(ctx, "rt_p1", "rr_sync")
	if err != nil || syncCode != http.StatusOK || syncRun.Status != "canceled" {
		t.Fatalf("CancelRoutineRun 200: run=%+v code=%d err=%v", syncRun, syncCode, err)
	}
	asyncRun, asyncCode, err := cl.CancelRoutineRun(ctx, "rt_p1", "rr_async")
	if err != nil || asyncCode != http.StatusAccepted || asyncRun.Status != "running" || asyncRun.CancellationRequestedAt == nil {
		t.Fatalf("CancelRoutineRun 202: run=%+v code=%d err=%v", asyncRun, asyncCode, err)
	}
}

func TestAutomationP2WireContractsStrict(t *testing.T) {
	ctx := context.Background()
	now := "2026-12-16T09:00:00Z"

	var (
		mu              sync.Mutex
		sawCreateBody   map[string]any
		sawPatchRawKeys map[string]json.RawMessage
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_1/routines":
			var body map[string]any
			decodeStrict(t, r, &body)
			mu.Lock()
			sawCreateBody = body
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{
				"id":"rt_p2_evt",
				"room_id":"room_1",
				"name":"Slack & GitHub Listener",
				"instruction":"Triage alerts",
				"enabled":true,
				"revision":1,
				"mention_actor_id":"act_agent_1",
				"cadence":{
					"kind":"event_listener",
					"timezone":"UTC",
					"event_rules":[{"source":"slack","event":"reaction","on":"mine","custom_future_flag":true}]
				},
				"results_to_mode":"external_channel",
				"results_to_target":"channel:T_ACME:C_OPS",
				"webhook_provisioning":[
					{"provider":"github","target":"oldwinter/linger","status":"active","hint":"Managed webhook active"}
				],
				"created_by_actor_id":"act_1",
				"created_at":"` + now + `",
				"updated_at":"` + now + `"
			}`))

		case r.Method == http.MethodPatch && r.URL.Path == "/v0/routines/rt_p2_evt":
			var raw map[string]json.RawMessage
			decodeStrict(t, r, &raw)
			mu.Lock()
			sawPatchRawKeys = raw
			mu.Unlock()
			_, _ = w.Write([]byte(`{
				"id":"rt_p2_evt",
				"room_id":"room_1",
				"name":"Slack & GitHub Listener",
				"instruction":"Triage alerts",
				"enabled":true,
				"revision":2,
				"cadence":{"kind":"rrule","timezone":"UTC","rrule":"FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0"},
				"results_to_mode":"room",
				"created_by_actor_id":"act_1",
				"created_at":"` + now + `",
				"updated_at":"` + now + `"
			}`))

		case r.Method == http.MethodGet && r.URL.Path == "/v0/routines/rt_p2_evt/runs":
			_, _ = w.Write([]byte(`{
				"items":[
					{
						"id":"rr_folded",
						"tenant_id":"ten_1",
						"room_id":"room_1",
						"routine_id":"rt_p2_evt",
						"trigger_kind":"event_listener",
						"status":"succeeded",
						"started_at":"` + now + `",
						"finished_at":"` + now + `",
						"folded_event_count":4,
						"external_delivery_status":"delivered",
						"external_delivery_detail":"Delivered to #ops-alerts",
						"created_at":"` + now + `",
						"updated_at":"` + now + `"
					}
				],
				"page":{"has_more":false}
			}`))

		default:
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
	}))
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "lmc_auto_p2_tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	mention := "act_agent_1"
	mode := "external_channel"
	target := "channel:T_ACME:C_OPS"
	created, err := cl.CreateRoomRoutineTyped(ctx, "room_1", api.RoutineCreateInput{
		Name:           "Slack & GitHub Listener",
		Instruction:    "Triage alerts",
		MentionActorID: &mention,
		Cadence: api.RoutineCadence{
			Kind:       "event_listener",
			Timezone:   "UTC",
			EventRules: []json.RawMessage{json.RawMessage(`{"source":"slack","event":"reaction","on":"mine","custom_future_flag":true}`)},
		},
		ResultsToMode:   &mode,
		ResultsToTarget: &target,
	})
	if err != nil {
		t.Fatalf("CreateRoomRoutineTyped P2: %v", err)
	}
	if created.ResultsToTarget == nil || *created.ResultsToTarget != "channel:T_ACME:C_OPS" {
		t.Fatalf("expected results_to_target decoded, got %+v", created.ResultsToTarget)
	}
	if len(created.WebhookProvisioning) != 1 || created.WebhookProvisioning[0].Status != "active" {
		t.Fatalf("expected webhook_provisioning decoded, got %+v", created.WebhookProvisioning)
	}
	mu.Lock()
	createBody := sawCreateBody
	mu.Unlock()
	if createBody["results_to_target"] != "channel:T_ACME:C_OPS" {
		t.Fatalf("expected results_to_target on wire, got %#v", createBody["results_to_target"])
	}

	roomMode := "room"
	rruleExpr := "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0"
	_, err = cl.UpdateRoutineTyped(ctx, "rt_p2_evt", api.RoutineUpdateInput{
		ExpectedRevision: 1,
		Cadence: &api.RoutineCadence{
			Kind:     "rrule",
			Timezone: "UTC",
			RRule:    &rruleExpr,
		},
		ResultsToMode:   &roomMode,
		ResultsToTarget: api.OptionalStringNull(),
	})
	if err != nil {
		t.Fatalf("UpdateRoutineTyped P2: %v", err)
	}
	mu.Lock()
	patchKeys := sawPatchRawKeys
	mu.Unlock()
	if string(patchKeys["results_to_target"]) != "null" {
		t.Fatalf("expected results_to_target=null when cleared, got %s", string(patchKeys["results_to_target"]))
	}

	runsPage, err := cl.ListRoutineRuns(ctx, "rt_p2_evt", 20, "")
	if err != nil || len(runsPage.Items) != 1 {
		t.Fatalf("ListRoutineRuns P2: page=%+v err=%v", runsPage, err)
	}
	run := runsPage.Items[0]
	if run.FoldedEventCount == nil || *run.FoldedEventCount != 4 ||
		run.ExternalDeliveryStatus == nil || *run.ExternalDeliveryStatus != "delivered" ||
		run.ExternalDeliveryDetail == nil || *run.ExternalDeliveryDetail != "Delivered to #ops-alerts" {
		t.Fatalf("expected P2 run fields decoded, got %+v", run)
	}
}
