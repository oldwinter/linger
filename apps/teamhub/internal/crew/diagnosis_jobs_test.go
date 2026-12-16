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

func TestRenderDiagnosisPromptInput_PreservesScenarioGroupKeyBinding(t *testing.T) {
	t.Parallel()

	familyArea := httpapi.CrewLifeWheelAreaFamily
	build := func(boundGroupID string) string {
		input := familyHandoffTestInput()
		input.Groups = []httpapi.CrewGroup{
			{
				Id:             "cgrp_alpha_internal_1",
				GroupKey:       "group_alpha",
				Name:           "Alpha Group",
				TemplateKind:   httpapi.CrewEffectiveTemplateLifeWheel,
				PurposeSlot:    httpapi.CrewGroupSlotOngoingHelp,
				FocusArea:      &familyArea,
				MemberActorIds: []string{"actor_calendar"},
			},
			{
				Id:             "cgrp_beta_internal_2",
				GroupKey:       "group_beta",
				Name:           "Beta Group",
				TemplateKind:   httpapi.CrewEffectiveTemplateLifeWheel,
				PurposeSlot:    httpapi.CrewGroupSlotOngoingHelp,
				FocusArea:      &familyArea,
				MemberActorIds: []string{"actor_plan"},
			},
		}
		gid := boundGroupID
		input.Scenarios = []httpapi.CrewScenario{{
			Id:                "csc_internal_1",
			ScenarioKey:       "family_flow",
			Name:              "Family Flow",
			TemplateKind:      httpapi.CrewEffectiveTemplateLifeWheel,
			FocusArea:         &familyArea,
			GroupId:           &gid,
			EntryAgentActorId: "actor_plan",
			Roles:             []httpapi.CrewScenarioRole{},
		}}
		rendered, err := renderDiagnosisPromptInput(input)
		if err != nil {
			t.Fatalf("renderDiagnosisPromptInput: %v", err)
		}
		return rendered
	}

	renderedAlpha := build("cgrp_alpha_internal_1")
	renderedBeta := build("cgrp_beta_internal_2")
	if renderedAlpha == renderedBeta {
		t.Fatal("scenarios bound to different groups produced identical prompt input")
	}
	if strings.Contains(renderedAlpha, "cgrp_alpha_internal_1") {
		t.Fatalf("expected internal DB group ID to be omitted, got %s", renderedAlpha)
	}
	var payload struct {
		CurrentScenarios []struct {
			ScenarioKey string `json:"scenario_key"`
			GroupKey    string `json:"group_key"`
		} `json:"current_scenarios"`
	}
	rawJSON := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(renderedAlpha, "<crew_diagnosis_evidence>\n"), "\n</crew_diagnosis_evidence>"))
	if err := json.Unmarshal([]byte(rawJSON), &payload); err != nil {
		t.Fatalf("unmarshal prompt payload: %v (raw=%s)", err, rawJSON)
	}
	if len(payload.CurrentScenarios) != 1 || payload.CurrentScenarios[0].GroupKey != "group_alpha" {
		t.Fatalf("expected scenario group_key=group_alpha, got %+v", payload.CurrentScenarios)
	}
}

func TestMapModelCallError_ModelCallTimedOutAndGatewayTimeout(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name string
		err  error
	}{
		{
			name: "model_call_timed_out code",
			err:  &roomagent.ModelCallStatusError{Status: http.StatusGatewayTimeout, Code: "model_call_timed_out", Message: "model call timed out"},
		},
		{
			name: "504 fallback without standard code",
			err:  &roomagent.ModelCallStatusError{Status: http.StatusGatewayTimeout, Code: "upstream_gateway_timeout", Message: "gateway timeout"},
		},
	} {
		mapped := mapModelCallError(tc.err)
		if !errors.Is(mapped, ErrDiagnosisTimeout) {
			t.Fatalf("%s: expected ErrDiagnosisTimeout, got %v", tc.name, mapped)
		}
		code, _ := sanitizeDiagnosisJobError(mapped)
		if code != "CREW_DIAGNOSIS_TIMEOUT" {
			t.Fatalf("%s: sanitized code=%q want CREW_DIAGNOSIS_TIMEOUT", tc.name, code)
		}
	}
}

func TestModelDiagnoser_RepairRoundEnforcesChildContextBudget(t *testing.T) {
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

	var calls atomic.Int32
	repairCanceled := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			TimeoutMs int `json:"timeoutMs"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		n := calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if n == 1 {
			_, _ = w.Write([]byte(`{"model":"test-fast","output":` + string(invalidDraftJSON) + `}`))
			return
		}
		select {
		case <-r.Context().Done():
			select {
			case repairCanceled <- struct{}{}:
			default:
			}
		case <-time.After(2 * time.Second):
		}
	}))
	defer srv.Close()

	client, err := roomagent.NewModelCallClient(srv.URL, "token-1")
	if err != nil {
		t.Fatalf("NewModelCallClient: %v", err)
	}
	diagnoser := NewModelDiagnoser(client, 90*time.Second)
	diagnoser.repairTimeout = 60 * time.Millisecond

	start := time.Now()
	_, err = diagnoser.Diagnose(context.Background(), input)
	elapsed := time.Since(start)
	if !errors.Is(err, ErrDiagnosisTimeout) {
		t.Fatalf("expected ErrDiagnosisTimeout from bounded repair context, got %v", err)
	}
	if elapsed > time.Second {
		t.Fatalf("repair round was not bounded by child context timeout (elapsed=%v)", elapsed)
	}
	select {
	case <-repairCanceled:
	case <-time.After(time.Second):
		t.Fatal("expected repair HTTP request context to be cancelled on repair timeout")
	}
}

func TestDiagnosisJobTracker_CommitFenceHeldUntilPublishedAndReplacementWaits(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 15, 5, 0, 0, 0, time.UTC)
	svc := New(nil, nil, nil, nil)
	svc.SetClock(func() time.Time { return now })
	defer svc.Close()

	key := diagnosisOwnerKey{tenantID: "t1", ownerActorID: "owner1"}
	_, cancel := context.WithCancel(context.Background())
	defer cancel()
	rec := &diagnosisJobRecord{
		key:       key,
		paramsKey: "lens=auto",
		job: httpapi.CrewDiagnosisJob{
			JobId:        "cdjg_commit_1",
			Status:       httpapi.CrewDiagnosisJobStatusRunning,
			Stage:        httpapi.CrewDiagnosisStageSavingSuggestion,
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

	if err := svc.tryBeginJobCommit(rec); err != nil {
		t.Fatalf("tryBeginJobCommit: %v", err)
	}

	// Cancel during committing fence MUST return cancelled=false and keep job intact.
	cancelRes, err := svc.CancelDiagnosisForOwner(context.Background(), "t1", "owner1", httpapi.CrewDiagnoseCancelRequest{
		JobId: &rec.job.JobId,
	})
	if err != nil || cancelRes.Cancelled {
		t.Fatalf("cancel during commit fence returned cancelled=%v err=%v want false/nil", cancelRes.Cancelled, err)
	}

	// Heterogeneous replacement MUST wait for the committing job to publish terminal state.
	parsedNew, err := parseDiagnoseRequest(httpapi.CrewDiagnoseRequest{
		TemplateLens: func() *httpapi.CrewTemplateLens {
			l := httpapi.CrewTemplateLensExpertPanel
			return &l
		}(),
	})
	if err != nil {
		t.Fatalf("parseDiagnoseRequest: %v", err)
	}
	replaceDone := make(chan *diagnosisJobRecord, 1)
	replaceErr := make(chan error, 1)
	go func() {
		newRec, _, _, launchErr := svc.launchOrJoinDiagnosisJob(context.Background(), "t1", "owner1", httpapi.CrewSuggestionOriginManual, parsedNew, false)
		if launchErr != nil {
			replaceErr <- launchErr
			return
		}
		replaceDone <- newRec
	}()

	select {
	case <-replaceDone:
		t.Fatal("heterogeneous replacement launched while old job was still committing")
	case err := <-replaceErr:
		t.Fatalf("unexpected replacement error while waiting: %v", err)
	case <-time.After(40 * time.Millisecond):
	}

	// Publish committed terminal state atomically; old job stays Completed and replacement unblocks.
	svc.publishCommittedJob(rec, "csug_committed_99")
	if rec.job.Status != httpapi.CrewDiagnosisJobStatusCompleted || rec.job.SuggestionId == nil || *rec.job.SuggestionId != "csug_committed_99" {
		t.Fatalf("expected committed job to be completed with suggestion id, got %+v", rec.job)
	}
	// Calling finishDiagnosisJob afterward must never downgrade committed job to cancelled/failed.
	svc.finishDiagnosisJob(rec, httpapi.CrewDiagnoseResponse{}, errors.New("late post-commit decode hiccup"))
	if rec.job.Status != httpapi.CrewDiagnosisJobStatusCompleted || rec.job.SuggestionId == nil || *rec.job.SuggestionId != "csug_committed_99" {
		t.Fatalf("finishDiagnosisJob overwrote committed terminal status: %+v", rec.job)
	}

	select {
	case newRec := <-replaceDone:
		if newRec.job.JobId == rec.job.JobId {
			t.Fatalf("expected replacement to get a new job_id, got same %q", newRec.job.JobId)
		}
		<-newRec.done
	case err := <-replaceErr:
		t.Fatalf("replacement failed after commit settled: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for replacement job to launch after commit settled")
	}

	// Cancel against an already-committed job returns cancelled=false with completed snapshot.
	svc.jobsMu.Lock()
	svc.diagnosisJobs[key] = rec
	svc.jobsMu.Unlock()
	postCommitCancel, err := svc.CancelDiagnosisForOwner(context.Background(), "t1", "owner1", httpapi.CrewDiagnoseCancelRequest{
		JobId: &rec.job.JobId,
	})
	if err != nil || postCommitCancel.Cancelled || postCommitCancel.DiagnosisJob == nil || postCommitCancel.DiagnosisJob.Status != httpapi.CrewDiagnosisJobStatusCompleted {
		t.Fatalf("expected cancelled=false + completed snapshot after commit, got %+v err=%v", postCommitCancel, err)
	}
}

func TestDiagnosisJobTracker_PanicRecoveryAndNonDeadlockingClose(t *testing.T) {
	t.Parallel()

	// Passing nil pool with a non-nil diagnoser triggers a real panic inside
	// executeDiagnosisPipeline when queries.EnsureCrewOwnerState touches nil pool.
	svc := New(nil, nil, NewModelDiagnoser(nil, time.Second), nil)
	parsed, err := parseDiagnoseRequest(httpapi.CrewDiagnoseRequest{})
	if err != nil {
		t.Fatalf("parseDiagnoseRequest: %v", err)
	}

	rec, syncCh, joined, err := svc.launchOrJoinDiagnosisJob(context.Background(), "t1", "owner_panic", httpapi.CrewSuggestionOriginManual, parsed, true)
	if err != nil || joined || rec == nil {
		t.Fatalf("launchOrJoinDiagnosisJob rec=%v joined=%v err=%v", rec, joined, err)
	}

	select {
	case outcome := <-syncCh:
		if outcome.err == nil {
			t.Fatal("expected sync waiter to receive error after detached goroutine panic")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for panicked job sync outcome")
	}

	<-rec.done
	snap := svc.currentDiagnosisJob("t1", "owner_panic")
	if snap == nil || snap.Status != httpapi.CrewDiagnosisJobStatusFailed {
		t.Fatalf("expected panicked job to publish failed terminal state, got %+v", snap)
	}
	if snap.ErrorCode == nil || *snap.ErrorCode != "INTERNAL_ERROR" {
		t.Fatalf("expected INTERNAL_ERROR code, got %+v", snap.ErrorCode)
	}
	if snap.ErrorMessage == nil || strings.Contains(strings.ToLower(*snap.ErrorMessage), "nil pointer") {
		t.Fatalf("expected sanitized panic error message, got %+v", snap.ErrorMessage)
	}

	closeDone := make(chan struct{})
	go func() {
		svc.Close()
		close(closeDone)
	}()
	select {
	case <-closeDone:
	case <-time.After(2 * time.Second):
		t.Fatal("svc.Close() deadlocked after detached goroutine panic")
	}
}

func TestDiagnosisJobTracker_ClosePreventsConcurrentAdmissions(t *testing.T) {
	t.Parallel()

	svc := New(nil, nil, NewModelDiagnoser(nil, time.Second), nil)
	parsed, err := parseDiagnoseRequest(httpapi.CrewDiagnoseRequest{})
	if err != nil {
		t.Fatalf("parseDiagnoseRequest: %v", err)
	}

	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		owner := "owner_" + string(rune('a'+i))
		go func() {
			defer wg.Done()
			for range 10 {
				_, _, _, _ = svc.launchOrJoinDiagnosisJob(context.Background(), "t1", owner, httpapi.CrewSuggestionOriginManual, parsed, false)
			}
		}()
	}
	svc.Close()
	wg.Wait()

	// Any admission after Close() must fail cleanly without spawning goroutines.
	_, _, _, err = svc.launchOrJoinDiagnosisJob(context.Background(), "t1", "owner_after", httpapi.CrewSuggestionOriginManual, parsed, false)
	if !errors.Is(err, ErrRuntimeUnavailable) {
		t.Fatalf("expected ErrRuntimeUnavailable after Close(), got %v", err)
	}
}

func TestDiagnosisJobTracker_BlankJobIDReopenBoundsCapacityAndBackgroundTTLPrune(t *testing.T) {
	t.Parallel()

	svc := New(nil, nil, NewModelDiagnoser(nil, time.Second), nil)
	svc.SetDiagnosisJobTTL(35 * time.Millisecond)
	svc.SetMaxActiveDiagnosisJobs(2)
	defer svc.Close()

	// P2-2: reject blank or overly long reopen_suggestion_id.
	blank := "   "
	if _, err := parseDiagnoseRequest(httpapi.CrewDiagnoseRequest{ReopenSuggestionId: &blank}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for blank reopen_suggestion_id, got %v", err)
	}
	tooLong := strings.Repeat("x", 65)
	if _, err := parseDiagnoseRequest(httpapi.CrewDiagnoseRequest{ReopenSuggestionId: &tooLong}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for 65-char reopen_suggestion_id, got %v", err)
	}
	valid64 := strings.Repeat("a", 64)
	if _, err := parseDiagnoseRequest(httpapi.CrewDiagnoseRequest{ReopenSuggestionId: &valid64}); err != nil {
		t.Fatalf("expected valid 64-char reopen_suggestion_id to pass, got %v", err)
	}

	// Seed 2 active running jobs to hit active cap.
	now := time.Now().UTC()
	var cancels []context.CancelFunc
	for _, owner := range []string{"owner_1", "owner_2"} {
		_, c := context.WithCancel(context.Background())
		cancels = append(cancels, c)
		key := diagnosisOwnerKey{tenantID: "t1", ownerActorID: owner}
		svc.jobsMu.Lock()
		svc.diagnosisJobs[key] = &diagnosisJobRecord{
			key:       key,
			paramsKey: "lens=auto",
			job: httpapi.CrewDiagnosisJob{
				JobId:        "cdjg_" + owner,
				Status:       httpapi.CrewDiagnosisJobStatusRunning,
				Stage:        httpapi.CrewDiagnosisStageAnalyzingModel,
				StartedAt:    now,
				UpdatedAt:    now,
				TemplateLens: httpapi.CrewTemplateLensAuto,
			},
			cancel: c,
			done:   make(chan struct{}),
		}
		svc.jobsMu.Unlock()
	}
	defer func() {
		for _, c := range cancels {
			c()
		}
	}()

	// P2-3: explicit empty or whitespace job_id must return ErrInvalid and NOT cancel active job.
	for _, badID := range []string{"", "   ", "\t"} {
		id := badID
		if _, err := svc.CancelDiagnosisForOwner(context.Background(), "t1", "owner_1", httpapi.CrewDiagnoseCancelRequest{JobId: &id}); !errors.Is(err, ErrInvalid) {
			t.Fatalf("expected ErrInvalid for job_id=%q, got %v", badID, err)
		}
	}
	if snap := svc.currentDiagnosisJob("t1", "owner_1"); snap == nil || snap.Status != httpapi.CrewDiagnosisJobStatusRunning {
		t.Fatalf("blank job_id mutated running job: %+v", snap)
	}

	// P2-2: 3rd distinct owner rejected when active capacity is full.
	parsed, _ := parseDiagnoseRequest(httpapi.CrewDiagnoseRequest{})
	if _, _, _, err := svc.launchOrJoinDiagnosisJob(context.Background(), "t1", "owner_3", httpapi.CrewSuggestionOriginManual, parsed, false); !errors.Is(err, ErrRuntimeUnavailable) {
		t.Fatalf("expected overload protection ErrRuntimeUnavailable for 3rd active owner, got %v", err)
	}

	// P2-3: omitted job_id (nil) cancels current active job cleanly.
	cancelRes, err := svc.CancelDiagnosisForOwner(context.Background(), "t1", "owner_1", httpapi.CrewDiagnoseCancelRequest{})
	if err != nil || !cancelRes.Cancelled {
		t.Fatalf("omitted job_id cancel=%v err=%v want true/nil", cancelRes.Cancelled, err)
	}

	// P2-2: background TTL prune timer evicts idle terminal record automatically without reads.
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		svc.jobsMu.Lock()
		_, stillPresent := svc.diagnosisJobs[diagnosisOwnerKey{tenantID: "t1", ownerActorID: "owner_1"}]
		svc.jobsMu.Unlock()
		if !stillPresent {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("expected idle terminal diagnosis job to be evicted automatically after TTL")
}

func TestDiagnosisJobTracker_SyncWaiterDisconnectUnregistersImmediatelyAndEnforcesCap(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)
	svc := New(nil, nil, nil, nil)
	svc.SetClock(func() time.Time { return now })
	defer svc.Close()

	parsed, err := parseDiagnoseRequest(httpapi.CrewDiagnoseRequest{})
	if err != nil {
		t.Fatalf("parseDiagnoseRequest: %v", err)
	}

	key := diagnosisOwnerKey{tenantID: "t1", ownerActorID: "owner_waiters"}
	_, jobCancel := context.WithCancel(context.Background())
	defer jobCancel()
	rec := &diagnosisJobRecord{
		key:       key,
		paramsKey: parsed.paramsKey,
		job: httpapi.CrewDiagnosisJob{
			JobId:        "cdjg_slow_waiters",
			Status:       httpapi.CrewDiagnosisJobStatusRunning,
			Stage:        httpapi.CrewDiagnosisStageAnalyzingModel,
			StartedAt:    now,
			UpdatedAt:    now,
			TemplateLens: httpapi.CrewTemplateLensAuto,
		},
		cancel: jobCancel,
		done:   make(chan struct{}),
	}
	svc.jobsMu.Lock()
	svc.diagnosisJobs[key] = rec
	svc.jobsMu.Unlock()

	waiterCount := func() int {
		svc.jobsMu.Lock()
		defer svc.jobsMu.Unlock()
		return len(rec.syncWaiters)
	}

	// 1. Repeated same-param sync joins that disconnect MUST unregister immediately.
	const churnRounds = 16
	var churnWG sync.WaitGroup
	for range churnRounds {
		churnWG.Add(1)
		go func() {
			defer churnWG.Done()
			reqCtx, cancel := context.WithCancel(context.Background())
			time.AfterFunc(5*time.Millisecond, cancel)
			_, waitErr := svc.waitForDetachedDiagnosisJob(reqCtx, "t1", "owner_waiters", httpapi.CrewSuggestionOriginManual, parsed)
			if !errors.Is(waitErr, context.Canceled) {
				t.Errorf("expected context.Canceled for disconnected waiter, got %v", waitErr)
			}
		}()
	}
	churnWG.Wait()
	if got := waiterCount(); got != 0 {
		t.Fatalf("expected syncWaiters to drop to 0 immediately after disconnects, got %d", got)
	}

	// 2. Concurrent active waiters are capped at maxDiagnosisJobWaiters and overload is rejected safely.
	activeCancels := make([]context.CancelFunc, 0, maxDiagnosisJobWaiters)
	activeErrs := make(chan error, maxDiagnosisJobWaiters)
	for range maxDiagnosisJobWaiters {
		reqCtx, cancel := context.WithCancel(context.Background())
		activeCancels = append(activeCancels, cancel)
		go func() {
			_, waitErr := svc.waitForDetachedDiagnosisJob(reqCtx, "t1", "owner_waiters", httpapi.CrewSuggestionOriginManual, parsed)
			activeErrs <- waitErr
		}()
	}
	deadline := time.Now().Add(2 * time.Second)
	for waiterCount() < maxDiagnosisJobWaiters {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %d sync waiters (have %d)", maxDiagnosisJobWaiters, waiterCount())
		}
		time.Sleep(5 * time.Millisecond)
	}

	// Waiter #65 MUST be rejected with ErrRuntimeUnavailable without growing syncWaiters.
	_, capErr := svc.waitForDetachedDiagnosisJob(context.Background(), "t1", "owner_waiters", httpapi.CrewSuggestionOriginManual, parsed)
	if !errors.Is(capErr, ErrRuntimeUnavailable) {
		t.Fatalf("expected ErrRuntimeUnavailable when sync waiter cap is exceeded, got %v", capErr)
	}
	if got := waiterCount(); got != maxDiagnosisJobWaiters {
		t.Fatalf("expected waiter count to stay capped at %d, got %d", maxDiagnosisJobWaiters, got)
	}

	// Cancelling one waiter frees its slot immediately; finishing the job delivers outcome to remaining waiters.
	activeCancels[0]()
	if firstErr := <-activeErrs; !errors.Is(firstErr, context.Canceled) {
		t.Fatalf("expected cancelled waiter to exit with context.Canceled, got %v", firstErr)
	}
	if got := waiterCount(); got != maxDiagnosisJobWaiters-1 {
		t.Fatalf("expected waiter count %d after single disconnect, got %d", maxDiagnosisJobWaiters-1, got)
	}

	svc.finishDiagnosisJob(rec, httpapi.CrewDiagnoseResponse{
		CrewStateVersion: 5,
		Suggestion:       httpapi.CrewSuggestion{Id: "csug_done_waiters"},
	}, nil)
	close(rec.done)

	for range maxDiagnosisJobWaiters - 1 {
		if finishErr := <-activeErrs; finishErr != nil {
			t.Fatalf("expected remaining active waiter to receive nil err on completion, got %v", finishErr)
		}
	}
	for _, cancel := range activeCancels[1:] {
		cancel()
	}
	if got := waiterCount(); got != 0 {
		t.Fatalf("expected waiter map empty after completion, got %d", got)
	}
}
