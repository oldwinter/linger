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

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestReminderOrchestrationPatchAndModelMapping(t *testing.T) {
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
	contains := "deploy failed"
	domainFilters := agentWebhookFiltersToDomain(api.WebhookFilters{
		Contains: &contains,
	})
	if domainFilters.Contains != contains {
		t.Fatalf("contains=%q want %q", domainFilters.Contains, contains)
	}
	roundTrip := agentWebhookFiltersModel(domainFilters)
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
