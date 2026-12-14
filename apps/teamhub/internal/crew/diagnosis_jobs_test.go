package crew

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestRenderDiagnosisPromptInput_CompactsNoiseWithoutDroppingSemantics(t *testing.T) {
	t.Parallel()

	input := familyHandoffTestInput()
	familyArea := httpapi.CrewLifeWheelAreaFamily
	handoffTo := "actor_calendar"
	input.Groups = []httpapi.CrewGroup{{
		Id:             "cgrp_internal_db_id_999",
		GroupKey:       "family_group",
		Name:           "Family Group",
		TemplateKind:   httpapi.CrewEffectiveTemplateLifeWheel,
		PurposeSlot:    httpapi.CrewGroupSlotOngoingHelp,
		FocusArea:      &familyArea,
		MemberActorIds: []string{"actor_calendar", "actor_plan"},
		Revision:       42,
		UpdatedAt:      time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC),
	}}
	input.Scenarios = []httpapi.CrewScenario{{
		Id:                          "csc_internal_db_id_888",
		ScenarioKey:                 "family_flow",
		Name:                        "Family Flow",
		TemplateKind:                httpapi.CrewEffectiveTemplateLifeWheel,
		FocusArea:                   &familyArea,
		EntryAgentActorId:           "actor_plan",
		SingleHelperDirectPreserved: true,
		Revision:                    7,
		UpdatedAt:                   time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC),
		Roles: []httpapi.CrewScenarioRole{{
			ActorId:          "actor_plan",
			DisplayName:      "Weekend planner",
			RoleKind:         httpapi.CrewRoleCoordinator,
			Responsibility:   "Gather weekend proposals",
			HandoffMode:      httpapi.CrewHandoffAskUserFirst,
			HandoffToActorId: &handoffTo,
			Ordinal:          1,
		}},
	}}

	rendered, err := renderDiagnosisPromptInput(input)
	if err != nil {
		t.Fatalf("renderDiagnosisPromptInput: %v", err)
	}
	for _, mustKeep := range []string{
		"family_group",
		"Family Group",
		"family_flow",
		"actor_calendar",
		"actor_plan",
		"ev_handoff",
		`"window_days":30`,
		`"selected_focus_areas":["family"]`,
	} {
		if !strings.Contains(rendered, mustKeep) {
			t.Fatalf("expected compact prompt to keep %q, got %s", mustKeep, rendered)
		}
	}
	for _, mustOmit := range []string{
		"cgrp_internal_db_id_999",
		"csc_internal_db_id_888",
		"single_helper_direct_preserved",
		"updated_at",
		"archived_helper_ids",
		"recent_feedback",
		"suppressed_matters",
	} {
		if strings.Contains(rendered, mustOmit) {
			t.Fatalf("expected compact prompt to omit noisy/empty field %q, got %s", mustOmit, rendered)
		}
	}
}

func TestModelDiagnoser_StageObserverAndBoundedRepairTimeout(t *testing.T) {
	t.Parallel()

	input := familyHandoffTestInput()
	invalidDraftJSON := wrapFamilyDraft([]map[string]any{
		makeFamilyOp("dup_id", "set_scenario_role", "helper", "actor_calendar", map[string]any{
			"focus_area":     "family",
			"scenario_key":   "family_flow",
			"role_kind":      "coordinator",
			"responsibility": "Coordinate family schedules.",
			"handoff_mode":   "ask_user_first",
		}),
		makeFamilyOp("dup_id", "set_scenario_role", "helper", "actor_plan", map[string]any{
			"focus_area":     "family",
			"scenario_key":   "family_flow",
			"role_kind":      "specialist",
			"responsibility": "Suggest outings.",
			"handoff_mode":   "ask_user_first",
		}),
	})
	validDraftJSON := wrapFamilyDraft([]map[string]any{
		makeFamilyOp("op_1", "upsert_scenario", "scenario", "", map[string]any{
			"focus_area":           "family",
			"scenario_key":         "family_flow",
			"scenario_name":        "Family Flow",
			"template_kind":        "life_wheel",
			"entry_agent_actor_id": "actor_calendar",
		}),
	})

	var calls atomic.Int32
	var capturedTimeouts []int
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			TimeoutMs int `json:"timeoutMs"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		capturedTimeouts = append(capturedTimeouts, body.TimeoutMs)
		mu.Unlock()
		n := calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if n == 1 {
			_, _ = w.Write([]byte(`{"model":"test-fast","output":` + string(invalidDraftJSON) + `}`))
			return
		}
		_, _ = w.Write([]byte(`{"model":"test-fast","output":` + string(validDraftJSON) + `}`))
	}))
	defer srv.Close()

	client, err := roomagent.NewModelCallClient(srv.URL, "token-1")
	if err != nil {
		t.Fatalf("NewModelCallClient: %v", err)
	}
	diagnoser := NewModelDiagnoser(client, 90*time.Second)

	var stages []httpapi.CrewDiagnosisJobStage
	input.OnStage = func(stage httpapi.CrewDiagnosisJobStage) {
		stages = append(stages, stage)
	}

	draft, err := diagnoser.Diagnose(context.Background(), input)
	if err != nil {
		t.Fatalf("Diagnose with repair retry failed: %v", err)
	}
	if len(draft.Operations) != 1 || draft.Operations[0].OperationId != "op_1" {
		t.Fatalf("unexpected repaired draft: %+v", draft.Operations)
	}
	wantStages := []httpapi.CrewDiagnosisJobStage{
		httpapi.CrewDiagnosisStageAnalyzingModel,
		httpapi.CrewDiagnosisStageValidatingProposal,
		httpapi.CrewDiagnosisStageRepairingProposal,
		httpapi.CrewDiagnosisStageValidatingProposal,
	}
	if len(stages) != len(wantStages) {
		t.Fatalf("stages=%v want %v", stages, wantStages)
	}
	for i := range wantStages {
		if stages[i] != wantStages[i] {
			t.Fatalf("stage[%d]=%q want %q (all=%v)", i, stages[i], wantStages[i], stages)
		}
	}
	if len(capturedTimeouts) != 2 || capturedTimeouts[0] != 90000 || capturedTimeouts[1] != 45000 {
		t.Fatalf("expected attempt timeouts [90000 45000], got %v", capturedTimeouts)
	}
}

func TestMapModelCallError_TimeoutAndSanitization(t *testing.T) {
	t.Parallel()

	err := mapModelCallError(context.DeadlineExceeded)
	if !errors.Is(err, ErrDiagnosisTimeout) || !errors.Is(err, ErrRuntimeUnavailable) {
		t.Fatalf("expected ErrDiagnosisTimeout wrapping ErrRuntimeUnavailable, got %v", err)
	}
	code, msg := sanitizeDiagnosisJobError(err)
	if code != "CREW_DIAGNOSIS_TIMEOUT" || strings.Contains(msg, "deadline") {
		t.Fatalf("unexpected sanitized timeout error: code=%q msg=%q", code, msg)
	}
	secretErr := errors.New("pq: internal connection string postgres://secret:pass@host/db")
	code, msg = sanitizeDiagnosisJobError(secretErr)
	if code != "INTERNAL_ERROR" || strings.Contains(msg, "secret") || strings.Contains(msg, "postgres") {
		t.Fatalf("sanitized internal error leaked details: code=%q msg=%q", code, msg)
	}
}

func TestDiagnosisJobTracker_CancelAndTTLExpiryAndCommitFence(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 15, 4, 0, 0, 0, time.UTC)
	svc := New(nil, nil, nil, nil)
	svc.SetClock(func() time.Time { return now })
	svc.SetDiagnosisJobTTL(5 * time.Minute)
	defer svc.Close()

	key := diagnosisOwnerKey{tenantID: "t1", ownerActorID: "owner1"}
	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rec := &diagnosisJobRecord{
		key:       key,
		paramsKey: "lens=auto",
		job: httpapi.CrewDiagnosisJob{
			JobId:        "cdjg_test_1",
			Status:       httpapi.CrewDiagnosisJobStatusRunning,
			Stage:        httpapi.CrewDiagnosisStageAnalyzingModel,
			StartedAt:    now,
			UpdatedAt:    now,
			TemplateLens: httpapi.CrewTemplateLensAuto,
		},
		cancel: cancel,
		done:   make(chan struct{}),
	}
	svc.jobsMu.Lock()
	svc.diagnosisJobs[key] = rec
	svc.jobsMu.Unlock()

	// Mismatched job_id must not cancel active job.
	wrongID := "cdjg_other"
	res, err := svc.CancelDiagnosisForOwner(context.Background(), "t1", "owner1", httpapi.CrewDiagnoseCancelRequest{JobId: &wrongID})
	if err != nil || res.Cancelled {
		t.Fatalf("mismatched job_id cancel=%v err=%v want false/nil", res.Cancelled, err)
	}
	if runCtx.Err() != nil {
		t.Fatal("mismatched job_id must not cancel running context")
	}

	// Matching job_id cancels context and blocks late commit via tryBeginJobCommit.
	matchID := "cdjg_test_1"
	res, err = svc.CancelDiagnosisForOwner(context.Background(), "t1", "owner1", httpapi.CrewDiagnoseCancelRequest{JobId: &matchID})
	if err != nil || !res.Cancelled || res.DiagnosisJob == nil || res.DiagnosisJob.Status != httpapi.CrewDiagnosisJobStatusCancelled {
		t.Fatalf("expected cancelled job response, got %+v err=%v", res, err)
	}
	if runCtx.Err() == nil {
		t.Fatal("expected running context to be cancelled")
	}
	if commitErr := svc.tryBeginJobCommit(rec); !errors.Is(commitErr, ErrDiagnosisCancelled) {
		t.Fatalf("expected cancelled job commit fence to reject commit, got %v", commitErr)
	}

	// Readable within TTL, pruned after TTL.
	if got := svc.currentDiagnosisJob("t1", "owner1"); got == nil || got.Status != httpapi.CrewDiagnosisJobStatusCancelled {
		t.Fatalf("expected cancelled job readable within TTL, got %+v", got)
	}
	now = now.Add(6 * time.Minute)
	if got := svc.currentDiagnosisJob("t1", "owner1"); got != nil {
		t.Fatalf("expected expired terminal job to be pruned after TTL, got %+v", got)
	}
}
