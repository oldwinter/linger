package integration_test

import (
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	internalapi "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (c agentCommandCaller) get(path string) (int, []byte) {
	c.t.Helper()
	req, _ := http.NewRequestWithContext(c.t.Context(), http.MethodGet, c.env.server.URL+"/api/agent/v1/"+path, nil)
	req.Header.Set("Authorization", "Bearer "+c.token)
	if c.context[0] != "" {
		req.Header.Set("X-TeamHub-Context-Kind", c.context[0])
		req.Header.Set("X-TeamHub-Context-Id", c.context[1])
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		c.t.Fatal(err)
	}
	return resp.StatusCode, body
}

func TestCrewRuntime_ScenarioDispatchIdentityDirectQAPreservedAndUndoRevertsNextTask(t *testing.T) {
	allowParallelIntegrationTest(t)

	var writerID, checkerID string
	diag := &scriptedCrewDiagnoser{
		handler: func(_ int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			evIDs := []string{}
			if len(input.Evidence.Items) > 0 {
				evIDs = []string{input.Evidence.Items[0].EvidenceId}
			}
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			roleCoord := httpapi.CrewRoleCoordinator
			roleRev := httpapi.CrewRoleReviewer
			modeAsk := httpapi.CrewHandoffAskUserFirst
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           "runtime_release_panel",
				Headline:            "Route Release Review through Writer then Checker",
				Summary:             "Writer enters new release reviews and hands to Checker after confirmation.",
				Operations: []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_sc",
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   "Release Review",
						BeforeSummary: "No scenario",
						AfterSummary:  "Writer leads Release Review",
						ImpactScope:   "New tasks only",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr("release_review"),
							ScenarioName:      ptrStr("Release Review"),
							TemplateKind:      &tpl,
							EntryAgentActorId: ptrStr(writerID),
						},
					},
					{
						OperationId:   "op_r1",
						Kind:          httpapi.CrewOpSetScenarioRole,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetHelper,
						TargetActorId: ptrStr(writerID),
						TargetLabel:   "Writer",
						BeforeSummary: "No role",
						AfterSummary:  "Writer drafts",
						ImpactScope:   "New tasks only",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:      ptrStr("release_review"),
							RoleKind:         &roleCoord,
							Responsibility:   ptrStr("Draft concise release notes"),
							HandoffToActorId: ptrStr(checkerID),
							HandoffMode:      &modeAsk,
						},
					},
					{
						OperationId:   "op_r2",
						Kind:          httpapi.CrewOpSetScenarioRole,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetHelper,
						TargetActorId: ptrStr(checkerID),
						TargetLabel:   "Checker",
						BeforeSummary: "No role",
						AfterSummary:  "Checker checks risks",
						ImpactScope:   "New tasks only",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:    ptrStr("release_review"),
							RoleKind:       &roleRev,
							Responsibility: ptrStr("Check risks and edge cases"),
							HandoffMode:    &modeAsk,
						},
					},
				},
				ModelUsed: "controlled-test-model",
			}, nil
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)
	writer := createTestHelper(t, env, alice, "Writer", "Drafts release notes", "You draft release notes.", "crew-rt-writer")
	checker := createTestHelper(t, env, alice, "Checker", "Checks risks", "You check risks.", "crew-rt-checker")
	bystander := createTestHelper(t, env, alice, "Bystander", "Unrelated helper", "You answer cooking tips.", "crew-rt-bystander")
	writerID, checkerID = writer.Actor.ID, checker.Actor.ID
	seedWorkItemWithReassignment(t, pool, "wi_rt_seed", "Release seed", writerID, checkerID)

	// Lookup AnotherMe management ID and room ID, and issue credentials for AnotherMe and General Agent.
	amMgmtID, amRoomID := lookupAnotherMeMgmtAndRoom(t, pool)
	amIssued, err := agentcredential.New(pool).IssueManaged(t.Context(), amMgmtID, "anotherme crew cli")
	if err != nil {
		t.Fatal(err)
	}
	generalIssued, err := agentcredential.New(pool).IssueManaged(t.Context(), writer.AgentManagementID, "general agent cli")
	if err != nil {
		t.Fatal(err)
	}
	amCLI := agentCommandCaller{t: t, env: env, token: amIssued.AccessToken}.in("room", amRoomID)
	generalCLI := agentCommandCaller{t: t, env: env, token: generalIssued.AccessToken}.in("room", amRoomID)

	// 1. General Agent is strictly denied on AnotherMe crew APIs; AnotherMe cannot self-apply.
	if st, body := generalCLI.get("crew/overview"); st != http.StatusForbidden {
		t.Fatalf("general agent crew/overview status=%d want 403 body=%s", st, body)
	}
	if st, body := generalCLI.post("crew/diagnose", map[string]any{}); st != http.StatusForbidden {
		t.Fatalf("general agent crew/diagnose status=%d want 403 body=%s", st, body)
	}
	if st, _ := amCLI.post("crew/apply", map[string]any{}); st != http.StatusNotFound {
		t.Fatalf("agent API must not expose apply route, got status=%d", st)
	}

	// 2. AnotherMe triggers crew diagnose via Agent API (creates proposal only; does not mutate active state).
	st, rawDiag := amCLI.post("crew/diagnose", map[string]any{"template_lens": "expert_panel"})
	if st != http.StatusOK {
		t.Fatalf("anotherme crew/diagnose status=%d body=%s", st, rawDiag)
	}
	var diagResp httpapi.CrewDiagnoseResponse
	decode(t, rawDiag, &diagResp)

	// Human explicitly confirms & applies via Public API.
	status, _, applyBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagResp.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diagResp.CrewStateVersion,
		"selected_operation_ids": []string{"op_sc", "op_r1", "op_r2"},
	}, "rt-apply-1")
	if status != http.StatusOK {
		t.Fatalf("apply status=%d body=%s", status, applyBody)
	}
	var applyResp httpapi.CrewApplyResponse
	decode(t, applyBody, &applyResp)
	scenarioID := applyResp.Scenarios[0].Id

	// 3. Internal AgentIdentity projects crew_context for AnotherMe and participant helpers, NOT unrelated Bystander.
	idStatus, idBody := doInternalGet(t, env.server.URL+"/v0/agents/"+amMgmtID+"/identity", teamHubInternalToken)
	if idStatus != http.StatusOK {
		t.Fatalf("anotherme identity status=%d body=%s", idStatus, idBody)
	}
	var amIdent internalapi.AgentIdentity
	decode(t, idBody, &amIdent)
	if amIdent.CrewContext == nil || len(amIdent.CrewContext.Scenarios) != 1 || amIdent.CrewContext.Scenarios[0].EntryAgentActorId != writerID {
		t.Fatalf("expected crew_context on AnotherMe identity, got %+v", amIdent.CrewContext)
	}

	idStatus, idBody = doInternalGet(t, env.server.URL+"/v0/agents/"+bystander.AgentManagementID+"/identity", teamHubInternalToken)
	if idStatus != http.StatusOK {
		t.Fatalf("bystander identity status=%d body=%s", idStatus, idBody)
	}
	var bystanderIdent internalapi.AgentIdentity
	decode(t, idBody, &bystanderIdent)
	if bystanderIdent.CrewContext != nil {
		t.Fatalf("unrelated Bystander should not receive scenario crew_context, got %+v", bystanderIdent.CrewContext)
	}

	// 4. AnotherMe resolves route: scenario route follows confirmed division; direct_qa preserves single-helper direct Q&A.
	st, rawResolve := amCLI.post("crew/resolve", map[string]any{"scenario_key": "release_review"})
	if st != http.StatusOK {
		t.Fatalf("resolve scenario status=%d body=%s", st, rawResolve)
	}
	var resolved agentapi.CrewResolveRouteResponse
	decode(t, rawResolve, &resolved)
	if resolved.RouteMode != agentapi.CrewResolvedRouteCrewScenario || resolved.EntryAgentActorId == nil || *resolved.EntryAgentActorId != writerID || len(resolved.RolePlan) != 2 {
		t.Fatalf("unexpected resolved scenario route: %+v", resolved)
	}

	st, rawDirect := amCLI.post("crew/resolve", map[string]any{"direct_qa": true, "target_actor_id": checkerID})
	if st != http.StatusOK {
		t.Fatalf("resolve direct_qa status=%d body=%s", st, rawDirect)
	}
	var resolvedDirect agentapi.CrewResolveRouteResponse
	decode(t, rawDirect, &resolvedDirect)
	if resolvedDirect.RouteMode != agentapi.CrewResolvedRouteSingleHelperDirect || !resolvedDirect.SingleHelperDirectPreserved {
		t.Fatalf("direct_qa must preserve single_helper_direct, got %+v", resolvedDirect)
	}

	// 5. Real runtime task dispatch via Human Public API (work_item mode) creates a work item assigned to Writer + observation!
	status, _, dispBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/scenarios/"+scenarioID+"/dispatch", map[string]any{
		"title":       "Release 4.2 notes",
		"requirement": "Summarize all customer-visible changes in 4.2.",
		"mode":        "work_item",
	}, "rt-dispatch-wi-1")
	if status != http.StatusOK {
		t.Fatalf("scenario dispatch work_item status=%d body=%s", status, dispBody)
	}
	var wiDisp httpapi.CrewScenarioDispatchResponse
	decode(t, dispBody, &wiDisp)
	if wiDisp.DispatchedActorId != writerID || wiDisp.WorkItemId == nil {
		t.Fatalf("expected work item dispatched to Writer, got %+v", wiDisp)
	}
	var wiDesc string
	if err := pool.QueryRow(t.Context(), `SELECT description FROM work_items WHERE id=$1`, *wiDisp.WorkItemId).Scan(&wiDesc); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(wiDesc, `[Crew Scenario "Release Review"`) {
		t.Fatalf("work item brief must carry confirmed crew scenario prefix, got %q", wiDesc)
	}

	// 6. Real runtime dispatch via AnotherMe Agent API (`POST /api/agent/v1/agents/dispatch` with `crew_scenario_id`)!
	st, rawAgDisp := amCLI.post("agents/dispatch", map[string]any{
		"invocation_id":    agentInvocation("crew-agent-dispatch-1"),
		"agent_id":         writerID,
		"content":          "Draft v4.3 release notes under confirmed scenario.",
		"mode":             "direct",
		"crew_scenario_id": scenarioID,
	})
	if st != http.StatusOK {
		t.Fatalf("agent dispatch with crew_scenario_id status=%d body=%s", st, rawAgDisp)
	}
	var agDisp agentapi.AgentDispatchResponse
	decode(t, rawAgDisp, &agDisp)
	if agDisp.MessageId == nil {
		t.Fatalf("expected direct dispatch message_id, got %+v", agDisp)
	}
	var dispatchedMsg string
	if err := pool.QueryRow(t.Context(), `SELECT body FROM messages WHERE id=$1`, *agDisp.MessageId).Scan(&dispatchedMsg); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(dispatchedMsg, `[Crew Scenario "Release Review"`) {
		t.Fatalf("agent dispatch message must carry confirmed crew scenario prefix, got %q", dispatchedMsg)
	}
	obsCount := countRows(t, env, `SELECT count(*) FROM crew_task_observations WHERE tenant_id=$1 AND crew_revision_id=$2`, acmeTenant, applyResp.Revision.Id)
	if obsCount != 2 {
		t.Fatalf("expected 2 crew_task_observations recorded from real runtime dispatches, got %d", obsCount)
	}

	// 7. Retrospective review: running observations do NOT count; completing both yields readiness == "ready" with 2 comparable tasks!
	status, _, outBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/observations/"+wiDisp.ObservationId+"/outcome", map[string]any{
		"status":                "completed",
		"manual_handoff_needed": false,
		"reassigned":            false,
		"repeat_reminder_count": 0,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("record outcome status=%d body=%s", status, outBody)
	}
	status, _, partialRevBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+applyResp.Revision.Id+"/review", nil, "")
	if status != http.StatusOK {
		t.Fatalf("partial revision review status=%d body=%s", status, partialRevBody)
	}
	var partialReview httpapi.CrewRevisionReview
	decode(t, partialRevBody, &partialReview)
	if partialReview.Readiness != httpapi.CrewReviewInsufficientData || partialReview.After.ComparableTaskCount != 1 {
		t.Fatalf("running second observation must not count toward ready review, got %+v", partialReview)
	}

	var secondObsID string
	if err := pool.QueryRow(t.Context(), `
		SELECT id FROM crew_task_observations
		WHERE tenant_id=$1 AND crew_revision_id=$2 AND id <> $3
	`, acmeTenant, applyResp.Revision.Id, wiDisp.ObservationId).Scan(&secondObsID); err != nil {
		t.Fatalf("lookup second observation: %v", err)
	}
	status, _, out2Body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/observations/"+secondObsID+"/outcome", map[string]any{
		"status":                "completed",
		"manual_handoff_needed": false,
		"reassigned":            false,
		"repeat_reminder_count": 0,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("record second outcome status=%d body=%s", status, out2Body)
	}
	status, _, revBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+applyResp.Revision.Id+"/review", nil, "")
	if status != http.StatusOK {
		t.Fatalf("revision review status=%d body=%s", status, revBody)
	}
	var review httpapi.CrewRevisionReview
	decode(t, revBody, &review)
	if review.Readiness != httpapi.CrewReviewReady || review.After.ComparableTaskCount != 2 || review.MinimumComparableTasks != 2 {
		t.Fatalf("expected ready review with 2 comparable tasks, got %+v", review)
	}

	// 8. Undo: existing running work item keeps Writer assignment; NEXT task resolves back to single_helper_direct & old scenario ID returns 404!
	status, _, undoBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+applyResp.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": applyResp.CrewStateVersion,
	}, "rt-undo-1")
	if status != http.StatusOK {
		t.Fatalf("undo status=%d body=%s", status, undoBody)
	}
	var stillAssigned int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM work_item_assignments WHERE work_item_id=$1 AND actor_id=$2`, *wiDisp.WorkItemId, writerID).Scan(&stillAssigned); err != nil {
		t.Fatal(err)
	}
	if stillAssigned != 1 {
		t.Fatalf("undo must NOT reassign existing work items, got count=%d", stillAssigned)
	}

	st, rawAfterUndo := amCLI.post("crew/resolve", map[string]any{"scenario_key": "release_review"})
	if st != http.StatusOK {
		t.Fatalf("resolve after undo status=%d body=%s", st, rawAfterUndo)
	}
	var resolvedAfterUndo agentapi.CrewResolveRouteResponse
	decode(t, rawAfterUndo, &resolvedAfterUndo)
	if resolvedAfterUndo.RouteMode != agentapi.CrewResolvedRouteSingleHelperDirect {
		t.Fatalf("after undo, new tasks must revert to single_helper_direct, got %+v", resolvedAfterUndo)
	}
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/scenarios/"+scenarioID+"/dispatch", map[string]any{
		"title":       "After undo task",
		"requirement": "Should not dispatch under undone scenario",
	}, "rt-dispatch-after-undo")
	if status != http.StatusNotFound || !strings.Contains(string(body), "CREW_SCENARIO_NOT_FOUND") {
		t.Fatalf("dispatch under undone scenario must return 404 CREW_SCENARIO_NOT_FOUND, got status=%d body=%s", status, body)
	}
}

func TestCrewProactive_DeduplicationSuppressionFeedbackLearningAndRevokedHelperGuard(t *testing.T) {
	allowParallelIntegrationTest(t)

	clockMu := sync.Mutex{}
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}

	var writerID, checkerID string
	diag := &scriptedCrewDiagnoser{
		handler: func(_ int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			evIDs := []string{}
			if len(input.Evidence.Items) > 0 {
				evIDs = []string{input.Evidence.Items[0].EvidenceId}
			}
			// Reflect explicit user feedback in next diagnosis!
			for _, fb := range input.Evidence.Feedback {
				if fb.Outcome == "revert_preferred" {
					return crew.DiagnosisDraft{
						Verdict:             httpapi.CrewVerdictNoChangeNeeded,
						RecommendedTemplate: httpapi.CrewEffectiveTemplateByPurpose,
						MatterKey:           "respect_user_revert_feedback",
						Headline:            "Keeping your simpler setup based on your feedback",
						Summary:             "You preferred reverting the previous panel, so no reorganization is proposed now.",
						ModelUsed:           "controlled-test-model",
					}, nil
				}
			}
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           "proactive_release_handoff",
				Headline:            "Organize Release Review handoff",
				Summary:             "Structured records show repeated release reassignments.",
				Operations: []httpapi.CrewProposedOperation{{
					OperationId:   "op_sc_proactive",
					Kind:          httpapi.CrewOpUpsertScenario,
					TemplateLens:  tpl,
					TargetKind:    httpapi.CrewOpTargetScenario,
					TargetLabel:   "Release Review",
					BeforeSummary: "No scenario",
					AfterSummary:  "Writer leads Release Review",
					ImpactScope:   "New tasks only",
					EvidenceIds:   evIDs,
					Selectable:    true,
					Payload: httpapi.CrewOperationPayload{
						ScenarioKey:       ptrStr("release_review"),
						ScenarioName:      ptrStr("Release Review"),
						TemplateKind:      &tpl,
						EntryAgentActorId: ptrStr(writerID),
					},
				}},
				ModelUsed: "controlled-test-model",
			}, nil
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
		d.CrewClock = getNow
	}))
	alice := env.login("alice", alicePassword)
	writer := createTestHelper(t, env, alice, "Writer", "Drafts notes", "You draft notes.", "crew-pr-writer")
	checker := createTestHelper(t, env, alice, "Checker", "Checks notes", "You check notes.", "crew-pr-checker")
	writerID, checkerID = writer.Actor.ID, checker.Actor.ID

	amMgmtID, amRoomID := lookupAnotherMeMgmtAndRoom(t, pool)
	proactiveURL := env.server.URL + "/v0/rooms/" + amRoomID + "/agents/" + amMgmtID + "/proactive/crew-check"

	// 1. Cross-tenant boundary returns 404.
	if st, _, _ := env.request(alice, http.MethodGet, "/v0/tenants/tenant_other/crew/overview", nil, ""); st != http.StatusNotFound {
		t.Fatalf("cross-tenant crew overview status=%d want 404", st)
	}

	// 2. Insufficient evidence short-circuits at 0 LLM calls.
	st, raw := doInternalPost(t, proactiveURL, teamHubInternalToken, map[string]any{})
	if st != http.StatusOK {
		t.Fatalf("proactive check 1 status=%d body=%s", st, raw)
	}
	var chk internalapi.ProactiveCrewCheckResponse
	decode(t, raw, &chk)
	if chk.Action != internalapi.ProactiveCrewCheckInsufficientEvidence || diag.callCount() != 0 {
		t.Fatalf("expected insufficient_evidence at 0 LLM calls, got action=%s calls=%d", chk.Action, diag.callCount())
	}

	// 3. Seed evidence -> proactive proposes 1 suggestion; immediate repeat returns unchanged at 0 additional LLM calls!
	seedWorkItemWithReassignment(t, pool, "wi_pr_1", "Release PR 1", writerID, checkerID)
	st, raw = doInternalPost(t, proactiveURL, teamHubInternalToken, map[string]any{})
	if st != http.StatusOK {
		t.Fatalf("proactive check 2 status=%d body=%s", st, raw)
	}
	decode(t, raw, &chk)
	if chk.Action != internalapi.ProactiveCrewCheckProposed || chk.SuggestionId == nil || diag.callCount() != 1 {
		t.Fatalf("expected proposed at 1 LLM call, got action=%s calls=%d", chk.Action, diag.callCount())
	}
	proactiveSugID := *chk.SuggestionId

	st, raw = doInternalPost(t, proactiveURL, teamHubInternalToken, map[string]any{})
	if st != http.StatusOK {
		t.Fatalf("repeat proactive check status=%d body=%s", st, raw)
	}
	decode(t, raw, &chk)
	if chk.Action != internalapi.ProactiveCrewCheckUnchanged || diag.callCount() != 1 {
		t.Fatalf("repeat proactive check must deduplicate at 0 extra LLM calls, got action=%s calls=%d", chk.Action, diag.callCount())
	}

	// 4. Snooze suggestion -> new evidence does not re-propose same snoozed matter.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+proactiveSugID+"/action", map[string]any{
		"action":       "snooze",
		"snooze_hours": 168,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("snooze status=%d body=%s", status, body)
	}
	seedWorkItemWithReassignment(t, pool, "wi_pr_2", "Release PR 2", writerID, checkerID)
	st, raw = doInternalPost(t, proactiveURL, teamHubInternalToken, map[string]any{})
	if st != http.StatusOK {
		t.Fatalf("snoozed proactive check status=%d body=%s", st, raw)
	}
	decode(t, raw, &chk)
	if chk.Action != internalapi.ProactiveCrewCheckSnoozed {
		t.Fatalf("snoozed matter must return snoozed, got %s", chk.Action)
	}

	// 5. Reopen suggestion, apply it, check insufficient_data review (<2 tasks), submit revert_preferred feedback,
	//    and prove NEXT diagnosis changes behavior based on explicit feedback!
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+proactiveSugID+"/action", map[string]any{
		"action": "reopen",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("reopen status=%d body=%s", status, body)
	}
	status, _, applyBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+proactiveSugID+"/apply", map[string]any{
		"expected_crew_version":  1,
		"selected_operation_ids": []string{"op_sc_proactive"},
	}, "pr-apply-1")
	if status != http.StatusOK {
		t.Fatalf("apply reopened suggestion status=%d body=%s", status, applyBody)
	}
	var applied httpapi.CrewApplyResponse
	decode(t, applyBody, &applied)

	// Review with 0 tasks -> insufficient_data.
	status, _, revBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+applied.Revision.Id+"/review", nil, "")
	if status != http.StatusOK {
		t.Fatalf("review status=%d body=%s", status, revBody)
	}
	var review httpapi.CrewRevisionReview
	decode(t, revBody, &review)
	if review.Readiness != httpapi.CrewReviewInsufficientData {
		t.Fatalf("expected insufficient_data before 2 comparable tasks, got %s", review.Readiness)
	}

	// Submit revert_preferred feedback -> persists declined matter + suppression and steers next diagnosis!
	status, _, fbBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+applied.Revision.Id+"/feedback", map[string]any{
		"outcome": "revert_preferred",
		"note":    "Prefer simple single helper for release notes.",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("feedback status=%d body=%s", status, fbBody)
	}
	status, _, nextDiagBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{}, "")
	if status != http.StatusOK {
		t.Fatalf("next diagnose status=%d body=%s", status, nextDiagBody)
	}
	var nextDiag httpapi.CrewDiagnoseResponse
	decode(t, nextDiagBody, &nextDiag)
	if nextDiag.Suggestion.Verdict != httpapi.CrewVerdictNoChangeNeeded || nextDiag.Suggestion.MatterKey != "respect_user_revert_feedback" {
		t.Fatalf("explicit feedback must change next diagnosis, got %+v", nextDiag.Suggestion)
	}

	// 6. Disabling proactive via preferences short-circuits at 0 LLM calls!
	callsBeforeDisable := diag.callCount()
	status, _, prefBody := env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/crew/preferences", map[string]any{
		"proactive_enabled": false,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("disable proactive status=%d body=%s", status, prefBody)
	}
	seedWorkItemWithReassignment(t, pool, "wi_pr_3", "Release PR 3", writerID, checkerID)
	st, raw = doInternalPost(t, proactiveURL, teamHubInternalToken, map[string]any{})
	if st != http.StatusOK {
		t.Fatalf("disabled proactive check status=%d body=%s", st, raw)
	}
	decode(t, raw, &chk)
	if chk.Action != internalapi.ProactiveCrewCheckDisabled || diag.callCount() != callsBeforeDisable {
		t.Fatalf("disabled proactive must short-circuit at 0 LLM calls, got action=%s calls=%d vs %d", chk.Action, diag.callCount(), callsBeforeDisable)
	}

	// 7. Revoking a helper referenced by an active scenario fails closed on dispatch with 409 CREW_HELPER_UNAVAILABLE!
	if _, err := pool.Exec(t.Context(), `UPDATE agent_registrations SET status = 'revoked' WHERE actor_id = $1`, writerID); err != nil {
		t.Fatal(err)
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/scenarios/"+applied.Scenarios[0].Id+"/dispatch", map[string]any{
		"title":       "Dispatch with revoked helper",
		"requirement": "Must fail closed.",
	}, "pr-dispatch-revoked")
	if status != http.StatusConflict || !strings.Contains(string(body), "CREW_HELPER_UNAVAILABLE") {
		t.Fatalf("expected 409 CREW_HELPER_UNAVAILABLE for revoked helper, got status=%d body=%s", status, body)
	}
}
