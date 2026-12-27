package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestReminderOrchestrationPatchAndModelMapping(t *testing.T) {
	t.Parallel()
	effort := httpapi.RoutineReasoningEffortHigh
	runsIn := httpapi.RoutineRunsInModeFreshSession
	resultsTo := httpapi.RoutineResultsToModeNone
	workItemID := "wi_123"
	grace := 30
	createInput, err := reminderCreateInput(httpapi.RoutineCreateRequest{
		Name:                    "Morning triage",
		Instruction:             "Check alerts",
		Cadence:                 httpapi.RoutineCadence{Kind: httpapi.RoutineCadenceKindDaily, Timezone: "UTC", Hour: intPtr(9), Minute: intPtr(0)},
		WorkItemId:              &workItemID,
		ReasoningEffortOverride: &effort,
		MissedRunGraceMinutes:   &grace,
		RunsInMode:              &runsIn,
		ResultsToMode:           &resultsTo,
	})
	if err != nil {
		t.Fatalf("reminderCreateInput: %v", err)
	}
	if createInput.WorkItemID == nil || *createInput.WorkItemID != "wi_123" {
		t.Fatalf("work_item_id=%v", createInput.WorkItemID)
	}
	if createInput.ReasoningEffortOverride == nil || *createInput.ReasoningEffortOverride != "high" {
		t.Fatalf("reasoning_effort_override=%v", createInput.ReasoningEffortOverride)
	}
	if createInput.MissedRunGraceMinutes == nil || *createInput.MissedRunGraceMinutes != 30 {
		t.Fatalf("missed_run_grace_minutes=%v", createInput.MissedRunGraceMinutes)
	}
	if createInput.RunsInMode == nil || *createInput.RunsInMode != "fresh_session" {
		t.Fatalf("runs_in_mode=%v", createInput.RunsInMode)
	}
	if createInput.ResultsToMode == nil || *createInput.ResultsToMode != "none" {
		t.Fatalf("results_to_mode=%v", createInput.ResultsToMode)
	}

	// Explicit null clears nullable orchestration fields without touching omitted ones.
	clearPayload := []byte(`{"expected_revision":2,"work_item_id":null,"reasoning_effort_override":null,"missed_run_grace_minutes":null}`)
	var req httpapi.RoutineUpdateRequest
	if err := json.Unmarshal(clearPayload, &req); err != nil {
		t.Fatalf("unmarshal update: %v", err)
	}
	upd, err := reminderUpdateInput(req, clearPayload)
	if err != nil {
		t.Fatalf("reminderUpdateInput clear: %v", err)
	}
	if upd.WorkItemID == nil || *upd.WorkItemID != nil {
		t.Fatalf("expected explicit clear for work_item_id, got %+v", upd.WorkItemID)
	}
	if upd.ReasoningEffortOverride == nil || *upd.ReasoningEffortOverride != nil {
		t.Fatalf("expected explicit clear for reasoning_effort_override, got %+v", upd.ReasoningEffortOverride)
	}
	if upd.MissedRunGraceMinutes == nil || *upd.MissedRunGraceMinutes != nil {
		t.Fatalf("expected explicit clear for missed_run_grace_minutes, got %+v", upd.MissedRunGraceMinutes)
	}

	// Agent update mirrors explicit null clearing and value patches.
	agentPayload := []byte(`{"invocation_id":"inv_1","routine_id":"rem_1","expected_revision":3,"work_item_id":null,"reasoning_effort_override":"xhigh","missed_run_grace_minutes":45,"runs_in_mode":"new_thread","results_to_mode":"thread"}`)
	var agentReq api.AgentUpdateRoutineRequest
	if err := json.Unmarshal(agentPayload, &agentReq); err != nil {
		t.Fatalf("unmarshal agent update: %v", err)
	}
	agentUpd, err := agentRoutineUpdateInput(agentReq, "act_agent", agentPayload)
	if err != nil {
		t.Fatalf("agentRoutineUpdateInput: %v", err)
	}
	if agentUpd.WorkItemID == nil || *agentUpd.WorkItemID != nil {
		t.Fatalf("expected agent clear for work_item_id, got %+v", agentUpd.WorkItemID)
	}
	if agentUpd.ReasoningEffortOverride == nil || *agentUpd.ReasoningEffortOverride == nil || **agentUpd.ReasoningEffortOverride != "xhigh" {
		t.Fatalf("expected xhigh effort patch, got %+v", agentUpd.ReasoningEffortOverride)
	}
	if agentUpd.MissedRunGraceMinutes == nil || *agentUpd.MissedRunGraceMinutes == nil || **agentUpd.MissedRunGraceMinutes != 45 {
		t.Fatalf("expected grace=45, got %+v", agentUpd.MissedRunGraceMinutes)
	}
	if agentUpd.RunsInMode == nil || *agentUpd.RunsInMode != "new_thread" {
		t.Fatalf("runs_in_mode=%v", agentUpd.RunsInMode)
	}
	if agentUpd.ResultsToMode == nil || *agentUpd.ResultsToMode != "thread" {
		t.Fatalf("results_to_mode=%v", agentUpd.ResultsToMode)
	}
}

func TestWebhookDeliveryAndFilterMappingSanitizesHeadersAndContains(t *testing.T) {
	t.Parallel()
	contains := "deploy failed"
	domainFilters := agentWebhookFiltersToDomain(api.WebhookFilters{
		Contains: &contains,
	})
	if domainFilters.Contains != contains {
		t.Fatalf("contains=%q want %q", domainFilters.Contains, contains)
	}
	roundTrip := agentWebhookFiltersModel(domainFilters, "")
	if roundTrip.Contains == nil || *roundTrip.Contains != contains {
		t.Fatalf("round-trip contains=%v", roundTrip.Contains)
	}

	realID := "wh_0123456789abcdef0123456789abcdef"
	opaqueID := "wh_fedcba9876543210fedcba9876543210"
	delivery := webhook.Delivery{
		ID:         "whd_0123456789abcdef0123456789abcdef",
		WebhookID:  realID,
		Adapter:    webhook.AdapterGitHub,
		Status:     "routed_once_wait",
		HTTPStatus: http.StatusAccepted,
		PayloadSummary: map[string]any{
			"event": "release",
		},
		SanitizedHeaders: map[string]string{
			"X-GitHub-Event":      "release",
			"Authorization":       "Bearer super-secret",
			"X-Hub-Signature-256": "sha256=abc",
			"X-Custom-Echo":       "hook=" + realID,
		},
		ReceivedAt: time.Date(2026, 12, 14, 6, 0, 0, 0, time.UTC),
	}
	model := agentWebhookDeliveryModel(delivery, opaqueID)
	if model.SanitizedHeaders == nil {
		t.Fatal("expected sanitized_headers on delivery model")
	}
	headers := *model.SanitizedHeaders
	if headers["x-github-event"] != "release" {
		t.Fatalf("expected x-github-event=release, got %+v", headers)
	}
	if _, ok := headers["authorization"]; ok {
		t.Fatalf("authorization header must be stripped: %+v", headers)
	}
	if _, ok := headers["x-hub-signature-256"]; ok {
		t.Fatalf("signature header must be stripped: %+v", headers)
	}
	if strings.Contains(headers["x-custom-echo"], realID) {
		t.Fatalf("real hook ID must be redacted from header value: %q", headers["x-custom-echo"])
	}
}

func TestReadOnlySweepRouteAllowlistForAutomationP1Routes(t *testing.T) {
	t.Parallel()
	if !readOnlySweepAllowedRoute(http.MethodPost, "/api/agent/v1/routines/runs/query", "/api/agent/v1/routines/runs/query") {
		t.Fatal("read-only routine runs query should be allowed in read_only_sweep")
	}
	if readOnlySweepAllowedRoute(http.MethodPost, "/api/agent/v1/routines/runs/cancel", "/api/agent/v1/routines/runs/cancel") {
		t.Fatal("routine run cancel must be forbidden in read_only_sweep")
	}
	if readOnlySweepAllowedRoute(http.MethodPost, "/api/agent/v1/memory/tidy", "/api/agent/v1/memory/tidy") {
		t.Fatal("memory tidy must be forbidden in read_only_sweep")
	}
}

func TestTidyAgentMemoryErrorAndRateLimitMapping(t *testing.T) {
	t.Parallel()
	t.Run("task_context_rejected_fail_closed", func(t *testing.T) {
		a := &App{
			agentAuth: fakeTidyAuthorizer{err: agentauth.ErrTaskContextForbidden},
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/memory/tidy", strings.NewReader(`{}`))
		c.Request.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request.Header.Set("Content-Type", "application/json")
		a.tidyAgentMemory(c)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("external_non_owner_rejected_fail_closed", func(t *testing.T) {
		a := &App{
			agentAuth: fakeTidyAuthorizer{err: agentauth.ErrExternalNonOwnerForbidden},
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/memory/tidy", strings.NewReader(`{}`))
		c.Request.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request.Header.Set("Content-Type", "application/json")
		a.tidyAgentMemory(c)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("cross_agent_tidy_requires_room_meta_and_anotherme_owner", func(t *testing.T) {
		cases := []struct {
			name string
			auth agentauth.Authorization
		}{
			{
				name: "missing_room_context",
				auth: agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID: "ten_1", AgentActorID: "act_caller", AgentType: "general", SponsorActorID: "act_alice",
					},
				},
			},
			{
				name: "task_context",
				auth: agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID: "ten_1", AgentActorID: "act_caller", AgentType: "general", SponsorActorID: "act_alice",
					},
					Target:            agentauth.Target{Kind: "room", ID: "room_1"},
					RoomID:            "room_1",
					ParticipantTaskID: "task_1",
				},
			},
			{
				name: "external_non_owner_auth",
				auth: agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID: "ten_1", AgentActorID: "act_caller", AgentType: "general", SponsorActorID: "act_alice",
					},
					Target:              agentauth.Target{Kind: "room", ID: "room_1"},
					RoomID:              "room_1",
					ExternalAttribution: agentauth.ExternalAttribution{ExternalNonOwner: true},
				},
			},
			{
				name: "anotherme_missing_user_artifact_owner_never_falls_back_to_sponsor",
				auth: agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID: "ten_1", AgentActorID: "act_bob_anotherme", AgentType: "anotherme", SponsorActorID: "act_admin",
					},
					Target: agentauth.Target{Kind: "room", ID: "room_1"},
					RoomID: "room_1",
				},
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				a := &App{
					agentAuth: fakeTidyAuthorizer{auth: tc.auth},
				}
				rec := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(rec)
				c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/memory/tidy", strings.NewReader(`{"target_agent_id":"act_other_spec"}`))
				c.Request.Header.Set("Authorization", "Bearer th_agent_test")
				c.Request.Header.Set("Content-Type", "application/json")
				a.tidyAgentMemory(c)
				if rec.Code != http.StatusForbidden {
					t.Fatalf("%s: status=%d want 403 body=%s", tc.name, rec.Code, rec.Body.String())
				}
			})
		}
	})

	t.Run("coordinator_cooldown_returns_rate_limited_details", func(t *testing.T) {
		now := time.Date(2026, 12, 14, 7, 0, 0, 0, time.UTC)
		coord := agentruntimestate.NewMemoryTidyCoordinator(func(context.Context, string) (agentruntimestate.MemoryTidyTriggerResult, error) {
			return agentruntimestate.MemoryTidyTriggerResult{
				Status:  agentruntimestate.MemoryTidyStatusStarted,
				Message: "consolidation started",
			}, nil
		}, 60*time.Second)
		coord.SetClock(func() time.Time { return now })

		target := agentruntimestate.MemoryTidyTarget{
			TenantID:          "ten_1",
			AgentActorID:      "act_agent_1",
			AgentManagementID: "ag_mgmt_1",
		}
		first, err := coord.Tidy(context.Background(), target)
		if err != nil || first.Status != agentruntimestate.MemoryTidyStatusStarted {
			t.Fatalf("first tidy=(%+v, %v)", first, err)
		}
		now = now.Add(15 * time.Second)
		second, err := coord.Tidy(context.Background(), target)
		if !errors.Is(err, agentruntimestate.ErrMemoryTidyRateLimited) || second.RetryAfterSeconds != 45 {
			t.Fatalf("second tidy=(%+v, %v) want rate_limited with 45s", second, err)
		}
	})
}

func TestWriteReminderErrorMapsNewAutomationP1Errors(t *testing.T) {
	t.Parallel()
	a := &App{}
	cases := []struct {
		err        error
		wantStatus int
		wantCode   string
	}{
		{reminder.ErrReasoningEffortInvalid, http.StatusBadRequest, "INVALID_REQUEST"},
		{reminder.ErrMissedRunGraceInvalid, http.StatusBadRequest, "INVALID_REQUEST"},
		{reminder.ErrOrchestrationModeInvalid, http.StatusBadRequest, "INVALID_REQUEST"},
		{reminder.ErrWorkItemNotFound, http.StatusNotFound, "NOT_FOUND"},
		{reminder.ErrSystemManaged, http.StatusForbidden, "FORBIDDEN"},
	}
	for _, tc := range cases {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("request_id", "req_test")
		c.Request = httptest.NewRequest(http.MethodPost, "/v0/routines/rem_1/runs/rrun_1/cancel", nil)
		if !a.writeReminderError(c, "test", tc.err) {
			t.Fatalf("expected handled error for %v", tc.err)
		}
		if rec.Code != tc.wantStatus || !strings.Contains(rec.Body.String(), tc.wantCode) {
			t.Fatalf("err=%v status=%d body=%s", tc.err, rec.Code, rec.Body.String())
		}
	}
}

func intPtr(v int) *int { return &v }

type fakeTidyAuthorizer struct {
	agentauth.Authorizer
	auth agentauth.Authorization
	err  error
}

func (f fakeTidyAuthorizer) Authorize(context.Context, string, string) (agentauth.Authorization, error) {
	return f.auth, f.err
}

func TestRoutineRunModelSanitizesPayloadAndClampsUTF8Runes(t *testing.T) {
	t.Parallel()
	realHookID := "wh_0123456789abcdef0123456789abcdef"
	secret := "whsec_SuperSecret99999"
	chinese600 := strings.Repeat("\u754c", 600)
	run := reminder.RoutineRun{
		ID:                    "rrun_1",
		TenantID:              "ten_1",
		RoutineID:             "rem_1",
		RoomID:                "room_1",
		Status:                reminder.RunStatusFailed,
		TriggerKind:           "webhook",
		TriggerPayloadSummary: `{"hook_id":"` + realHookID + `","url":"https://x.test/hooks/v1/` + realHookID + `","secret":"` + secret + `"}`,
		Summary:               chinese600,
		ErrorMessage:          chinese600,
		StartedAt:             time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC),
	}

	// P2-3: RoutineRun JSON round-trip must preserve TenantID for idempotent cancel replay.
	rawRun, err := json.Marshal(run)
	if err != nil {
		t.Fatalf("marshal RoutineRun: %v", err)
	}
	var roundTripped reminder.RoutineRun
	if err := json.Unmarshal(rawRun, &roundTripped); err != nil {
		t.Fatalf("unmarshal RoutineRun: %v", err)
	}
	if roundTripped.TenantID != "ten_1" {
		t.Fatalf("RoutineRun JSON round-trip lost TenantID: got %q, want ten_1", roundTripped.TenantID)
	}

	// P1-7 & P1-8: agentRoutineRunModel must redact secrets/real hook IDs and clamp to <=500 valid UTF-8 runes.
	model := agentRoutineRunModel(run)
	if model.TriggerPayloadSummary == nil {
		t.Fatal("expected non-nil TriggerPayloadSummary")
	}
	for _, forbidden := range []string{realHookID, "/hooks/v1/", secret} {
		if strings.Contains(*model.TriggerPayloadSummary, forbidden) {
			t.Fatalf("agentRoutineRunModel leaked %q in TriggerPayloadSummary: %s", forbidden, *model.TriggerPayloadSummary)
		}
	}
	if model.ErrorMessage == nil || !utf8.ValidString(*model.ErrorMessage) || utf8.RuneCountInString(*model.ErrorMessage) > agentruntimestate.MaxRoutineRunTextRunes {
		t.Fatalf("ErrorMessage invalid UTF-8 or >500 runes: %+v", model.ErrorMessage)
	}
	if model.Summary == nil || !utf8.ValidString(*model.Summary) || utf8.RuneCountInString(*model.Summary) > agentruntimestate.MaxRoutineRunTextRunes {
		t.Fatalf("Summary invalid UTF-8 or >500 runes: %+v", model.Summary)
	}
}

func TestWebhookCheckAndEndpointModelsRedactAllStrings(t *testing.T) {
	t.Parallel()
	realHookID := "wh_0123456789abcdef0123456789abcdef"
	secret := "whsec_ExposedSecret12345"
	bearer := "Bearer tok_exposed_987654321"
	a := &App{cfg: config.Config{SigningKey: "test-signing-key-32-bytes-01234567"}}
	auth := webhook.Authority{TenantID: "ten_1", OwnerActorID: "act_owner"}

	ep := webhook.Endpoint{
		ID:      realHookID,
		Name:    "Prod https://api.example/hooks/v1/" + realHookID + " " + secret,
		Adapter: webhook.AdapterStandard,
		Enabled: true,
		Filters: webhook.FilterConfig{
			Contains:    "match " + realHookID + " " + secret,
			SubjectFrom: "headers." + realHookID,
			Pick:        []string{"event", "path." + realHookID},
			Where: []webhook.WhereRule{
				{Path: "auth.token", Op: "eq", Value: "plain-secret-value"},
				{Path: "note", Op: "eq", Value: "callback " + realHookID + " " + bearer},
				{Path: "env", Op: "in", Values: []any{"prod", realHookID, secret}},
			},
		},
		CreatedAt: time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC),
		UpdatedAt: time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC),
	}
	checkResult := webhook.CheckResult{
		Endpoint:       ep,
		Mode:           "sample",
		TotalCount:     1,
		UnmatchedCount: 1,
		Items: []webhook.CheckItem{
			{
				Matched:    false,
				SubjectKey: "hook:" + realHookID + ":" + bearer,
				Note:       "failed at /hooks/v1/" + realHookID + " with " + secret,
				FailedRules: []webhook.WhereRuleFailure{
					{
						RuleIndex: 0,
						Path:      "headers." + realHookID,
						Op:        "eq",
						Reason:    "expected " + bearer + " not " + secret,
					},
				},
				PickedPreview: map[string]any{
					"authorization": bearer,
					"hook_url":      "https://api.example/hooks/v1/" + realHookID,
					realHookID:      "echoed-under-real-hook-key",
					secret:          "echoed-under-secret-key",
					"nested": map[string]any{
						"key_" + realHookID: "nested-val",
					},
				},
			},
		},
	}

	model, err := a.agentWebhookCheckModel(auth, checkResult)
	if err != nil {
		t.Fatalf("agentWebhookCheckModel: %v", err)
	}
	raw, err := json.Marshal(model)
	if err != nil {
		t.Fatalf("marshal agentWebhookCheckModel: %v", err)
	}
	out := string(raw)
	for _, forbidden := range []string{realHookID, "/hooks/v1/", secret, "tok_exposed_987654321", "echoed-under-real-hook-key", "echoed-under-secret-key", "nested-val"} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("agentWebhookCheckModel leaked %q in: %s", forbidden, out)
		}
	}
	if model.WebhookId == realHookID || !strings.HasPrefix(model.WebhookId, "wh_") {
		t.Fatalf("WebhookId = %q, want opaque handle != %q", model.WebhookId, realHookID)
	}

	epModel, err := a.agentWebhookEndpointModel(auth, ep)
	if err != nil {
		t.Fatalf("agentWebhookEndpointModel: %v", err)
	}
	epJSON, err := json.Marshal(epModel)
	if err != nil {
		t.Fatalf("marshal agentWebhookEndpointModel: %v", err)
	}
	epOut := string(epJSON)
	for _, forbidden := range []string{realHookID, "/hooks/v1/", secret, "tok_exposed_987654321", "plain-secret-value"} {
		if strings.Contains(epOut, forbidden) {
			t.Fatalf("agentWebhookEndpointModel leaked %q in: %s", forbidden, epOut)
		}
	}
	if epModel.Filters.Where == nil || len(*epModel.Filters.Where) != 3 {
		t.Fatalf("expected 3 where rules preserved, got %+v", epModel.Filters.Where)
	}
	if (*epModel.Filters.Where)[0].Value != webhook.RedactedPreviewValue {
		t.Fatalf("sensitive where.path value = %v, want %q", (*epModel.Filters.Where)[0].Value, webhook.RedactedPreviewValue)
	}
}

func TestWebhookUpdateInputFilterPatchParsingAndConflictRejection(t *testing.T) {
	t.Parallel()
	// Agent update with partial filter_patch updating only contains (preserving omitted where/pick/subject_from).
	patchPayload := []byte(`{"webhook_id":"wh_0123456789abcdef0123456789abcdef","filter_patch":{"contains":"OOMKilled"}}`)
	var agentReq api.AgentWebhookUpdateRequest
	if err := json.Unmarshal(patchPayload, &agentReq); err != nil {
		t.Fatalf("unmarshal agent filter_patch: %v", err)
	}
	upd, err := agentWebhookUpdateInput(agentReq, patchPayload)
	if err != nil {
		t.Fatalf("agentWebhookUpdateInput(filter_patch): %v", err)
	}
	if upd.Filters != nil {
		t.Fatalf("expected nil full Filters when using filter_patch, got %+v", upd.Filters)
	}
	if upd.FilterPatch == nil || upd.FilterPatch.Contains == nil || *upd.FilterPatch.Contains != "OOMKilled" {
		t.Fatalf("expected FilterPatch.Contains=OOMKilled, got %+v", upd.FilterPatch)
	}
	if upd.FilterPatch.Where != nil || upd.FilterPatch.Pick != nil || upd.FilterPatch.SubjectFrom != nil {
		t.Fatalf("omitted filter_patch fields must remain nil, got %+v", upd.FilterPatch)
	}

	// Explicit null clears contains without touching omitted fields.
	clearPayload := []byte(`{"webhook_id":"wh_0123456789abcdef0123456789abcdef","filter_patch":{"contains":null}}`)
	var clearReq api.AgentWebhookUpdateRequest
	if err := json.Unmarshal(clearPayload, &clearReq); err != nil {
		t.Fatalf("unmarshal clear filter_patch: %v", err)
	}
	clearUpd, err := agentWebhookUpdateInput(clearReq, clearPayload)
	if err != nil {
		t.Fatalf("agentWebhookUpdateInput(clear): %v", err)
	}
	if clearUpd.FilterPatch == nil || clearUpd.FilterPatch.Contains == nil || *clearUpd.FilterPatch.Contains != "" {
		t.Fatalf("expected FilterPatch.Contains=empty string for null clear, got %+v", clearUpd.FilterPatch)
	}

	// Supplying both filters and filter_patch simultaneously must fail closed with ErrInvalid.
	conflictPayload := []byte(`{"webhook_id":"wh_0123456789abcdef0123456789abcdef","filters":{"contains":"a"},"filter_patch":{"contains":"b"}}`)
	var conflictReq api.AgentWebhookUpdateRequest
	if err := json.Unmarshal(conflictPayload, &conflictReq); err != nil {
		t.Fatalf("unmarshal conflict: %v", err)
	}
	if _, err := agentWebhookUpdateInput(conflictReq, conflictPayload); !errors.Is(err, webhook.ErrInvalid) {
		t.Fatalf("expected webhook.ErrInvalid when both filters and filter_patch are set, got %v", err)
	}

	// Public update mirrors filter_patch support.
	pubPayload := []byte(`{"filter_patch":{"where":[{"path":"env","op":"eq","value":"prod"}],"contains":null}}`)
	var pubReq httpapi.WebhookUpdateRequest
	if err := json.Unmarshal(pubPayload, &pubReq); err != nil {
		t.Fatalf("unmarshal public filter_patch: %v", err)
	}
	pubUpd, err := publicWebhookUpdateInput(pubReq, pubPayload)
	if err != nil {
		t.Fatalf("publicWebhookUpdateInput: %v", err)
	}
	if pubUpd.FilterPatch == nil || pubUpd.FilterPatch.Where == nil || len(*pubUpd.FilterPatch.Where) != 1 {
		t.Fatalf("expected 1 where rule in public FilterPatch, got %+v", pubUpd.FilterPatch)
	}
	if pubUpd.FilterPatch.Contains == nil || *pubUpd.FilterPatch.Contains != "" {
		t.Fatalf("expected empty contains clear in public FilterPatch, got %+v", pubUpd.FilterPatch)
	}
}

func TestReadOnlySweepAllowsRoutinesGetAndBlocksMutations(t *testing.T) {
	t.Parallel()
	if !readOnlySweepAllowedRoute(http.MethodPost, "/api/agent/v1/routines/get", "/api/agent/v1/routines/get") {
		t.Fatal("POST /api/agent/v1/routines/get must be allowed in read-only sweep")
	}
	if readOnlySweepAllowedRoute(http.MethodPost, "/api/agent/v1/routines/update", "/api/agent/v1/routines/update") {
		t.Fatal("POST /api/agent/v1/routines/update must remain blocked in read-only sweep")
	}
	if readOnlySweepAllowedRoute(http.MethodPost, "/api/agent/v1/routines/runs/cancel", "/api/agent/v1/routines/runs/cancel") {
		t.Fatal("POST /api/agent/v1/routines/runs/cancel must remain blocked in read-only sweep")
	}
}
