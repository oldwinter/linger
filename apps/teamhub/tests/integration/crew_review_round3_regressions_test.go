package integration_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	internalapi "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type ctxScriptedCrewDiagnoser struct {
	fn func(ctx context.Context, input crew.DiagnosisInput) (crew.DiagnosisDraft, error)
}

func (d ctxScriptedCrewDiagnoser) Diagnose(ctx context.Context, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
	return d.fn(ctx, input)
}

func TestCrewReviewR3_1_ArchivedHelperRetentionRejectedBeforeSupersedingCleanup(t *testing.T) {
	allowParallelIntegrationTest(t)

	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	roleRev := httpapi.CrewRoleReviewer
	modeAsk := httpapi.CrewHandoffAskUserFirst

	runCase := func(t *testing.T, caseName string, buildCase func(a, b, c tenantAgentUpdateView) (setupOps, cleanupOps, badRetentionOps []httpapi.CrewProposedOperation, archiveTarget tenantAgentUpdateView)) {
		t.Helper()
		var mu sync.Mutex
		var nextOps []httpapi.CrewProposedOperation
		call := 0
		diag := ctxScriptedCrewDiagnoser{fn: func(_ context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			mu.Lock()
			ops := append([]httpapi.CrewProposedOperation{}, nextOps...)
			call++
			n := call
			mu.Unlock()
			evIDs := []string{}
			if len(in.Evidence.Items) > 0 {
				evIDs = []string{in.Evidence.Items[0].EvidenceId}
			}
			for i := range ops {
				ops[i].EvidenceIds = evIDs
			}
			return crew.DiagnosisDraft{
				Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl,
				MatterKey: fmt.Sprintf("r3_1_%s_%d", caseName, n),
				Headline:  "Update crew scenario", Summary: "Apply crew scenario adjustment.",
				Operations: ops, ModelUsed: "controlled-r3-model",
			}, nil
		}}

		env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
		alice := env.login("alice", alicePassword)
		a := createTestHelper(t, env, alice, "Alpha", "Helper A", "Only test.", "r3-1a-"+caseName)
		b := createTestHelper(t, env, alice, "Beta", "Helper B", "Only test.", "r3-1b-"+caseName)
		c := createTestHelper(t, env, alice, "Gamma", "Helper C", "Only test.", "r3-1c-"+caseName)
		setupOps, cleanupOps, badRetentionOps, archiveTarget := buildCase(a, b, c)
		base := "/v0/tenants/" + acmeTenant + "/crew/"

		// 1. Apply initial scenario setup.
		mu.Lock()
		nextOps = setupOps
		mu.Unlock()
		st0, _, b0 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Setup"}, "")
		if st0 != http.StatusOK {
			t.Fatalf("%s setup diagnose status=%d body=%s", caseName, st0, b0)
		}
		var dr0 httpapi.CrewDiagnoseResponse
		decode(t, b0, &dr0)
		sel0 := make([]string, 0, len(dr0.Suggestion.Operations))
		for _, op := range dr0.Suggestion.Operations {
			sel0 = append(sel0, op.OperationId)
		}
		stA0, _, a0 := env.request(alice, http.MethodPost, base+"suggestions/"+dr0.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version": dr0.CrewStateVersion, "selected_operation_ids": sel0,
		}, "r3-1-setup-"+caseName)
		if stA0 != http.StatusOK {
			t.Fatalf("%s setup apply status=%d body=%s", caseName, stA0, a0)
		}
		var ar0 httpapi.CrewApplyResponse
		decode(t, a0, &ar0)

		// 2. Archive target helper via real archive API.
		stArch, _, archBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+archiveTarget.Actor.ID+"/archive", map[string]any{
			"expected_configuration_revision": archiveTarget.ConfigurationRevision,
		}, "r3-1-archive-"+caseName)
		if stArch != http.StatusOK {
			t.Fatalf("%s archive status=%d body=%s", caseName, stArch, archBody)
		}

		// 3. Diagnose a valid cleanup suggestion -> must succeed (200) and rehearse cleanly (200).
		mu.Lock()
		nextOps = cleanupOps
		mu.Unlock()
		stClean, _, cleanBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Clean up archived helper"}, "")
		if stClean != http.StatusOK {
			t.Fatalf("%s cleanup diagnose status=%d body=%s", caseName, stClean, cleanBody)
		}
		var cleanResp httpapi.CrewDiagnoseResponse
		decode(t, cleanBody, &cleanResp)
		cleanIDs := make([]string, 0, len(cleanResp.Suggestion.Operations))
		for _, op := range cleanResp.Suggestion.Operations {
			cleanIDs = append(cleanIDs, op.OperationId)
		}
		stDryBefore, _, dryBeforeBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
			"suggestion_id": cleanResp.Suggestion.Id, "selected_operation_ids": cleanIDs, "sample_request": "Run cleanup",
		}, "")
		if stDryBefore != http.StatusOK {
			t.Fatalf("%s cleanup dry-run before status=%d body=%s", caseName, stDryBefore, dryBeforeBody)
		}

		// 4. Subsequent diagnosis that leaves archived helper attached on the touched scenario MUST fail closed (502),
		//    persist 0 new suggestions, and leave the prior valid cleanup suggestion proposed, rehearseable, and applicable!
		mu.Lock()
		nextOps = badRetentionOps
		mu.Unlock()
		stBad, _, badBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Touch scenario without cleanup"}, "")
		if stBad != http.StatusBadGateway || !strings.Contains(string(badBody), "CREW_DIAGNOSIS_INVALID_OUTPUT") {
			t.Fatalf("%s retention draft must fail 502 CREW_DIAGNOSIS_INVALID_OUTPUT, got status=%d body=%s", caseName, stBad, badBody)
		}

		var cleanStatus string
		if err := pool.QueryRow(t.Context(), `SELECT status FROM crew_suggestions WHERE id=$1`, cleanResp.Suggestion.Id).Scan(&cleanStatus); err != nil {
			t.Fatalf("%s query cleanup status: %v", caseName, err)
		}
		if cleanStatus != "proposed" {
			t.Fatalf("%s rejected retention draft superseded valid cleanup: status=%q", caseName, cleanStatus)
		}
		stDryAfter, _, dryAfterBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
			"suggestion_id": cleanResp.Suggestion.Id, "selected_operation_ids": cleanIDs, "sample_request": "Run cleanup after",
		}, "")
		if stDryAfter != http.StatusOK {
			t.Fatalf("%s cleanup dry-run after rejected draft failed: status=%d body=%s", caseName, stDryAfter, dryAfterBody)
		}
		stApplyClean, _, applyCleanBody := env.request(alice, http.MethodPost, base+"suggestions/"+cleanResp.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version": ar0.CrewStateVersion, "selected_operation_ids": cleanIDs,
		}, "r3-1-apply-clean-"+caseName)
		if stApplyClean != http.StatusOK {
			t.Fatalf("%s cleanup apply after rejected draft failed: status=%d body=%s", caseName, stApplyClean, applyCleanBody)
		}
	}

	mkSc := func(opID, name, entry string) httpapi.CrewProposedOperation {
		return httpapi.CrewProposedOperation{
			OperationId: opID, Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
			TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: name,
			BeforeSummary: "Before", AfterSummary: "After", ImpactScope: "New tasks only", Selectable: true,
			Payload: httpapi.CrewOperationPayload{ScenarioKey: ptrStr("r3_sc"), ScenarioName: ptrStr(name), TemplateKind: &tpl, EntryAgentActorId: ptrStr(entry)},
		}
	}
	mkRole := func(opID, actorID string, handoffTo *string) httpapi.CrewProposedOperation {
		return httpapi.CrewProposedOperation{
			OperationId: opID, Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
			TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(actorID), TargetLabel: "Helper",
			BeforeSummary: "Before", AfterSummary: "After", ImpactScope: "New tasks only", Selectable: true,
			Payload: httpapi.CrewOperationPayload{
				ScenarioKey: ptrStr("r3_sc"), RoleKind: &roleRev, Responsibility: ptrStr("Review draft"),
				HandoffMode: &modeAsk, HandoffToActorId: handoffTo,
			},
		}
	}

	t.Run("archived_role", func(t *testing.T) {
		runCase(t, "role", func(a, b, _ tenantAgentUpdateView) ([]httpapi.CrewProposedOperation, []httpapi.CrewProposedOperation, []httpapi.CrewProposedOperation, tenantAgentUpdateView) {
			return []httpapi.CrewProposedOperation{mkSc("op_sc", "One", b.Actor.ID), mkRole("op_role_a", a.Actor.ID, nil)},
				[]httpapi.CrewProposedOperation{{
					OperationId: "op_rm_a", Kind: httpapi.CrewOpRemoveScenarioRole, TemplateLens: tpl,
					TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(a.Actor.ID), TargetLabel: "Alpha",
					BeforeSummary: "Archived", AfterSummary: "Remove archived Alpha", ImpactScope: "New tasks only", Selectable: true,
					Payload: httpapi.CrewOperationPayload{ScenarioKey: ptrStr("r3_sc")},
				}},
				[]httpapi.CrewProposedOperation{mkSc("op_rename", "Renamed", b.Actor.ID)},
				a
		})
	})

	t.Run("archived_entry", func(t *testing.T) {
		runCase(t, "entry", func(a, b, c tenantAgentUpdateView) ([]httpapi.CrewProposedOperation, []httpapi.CrewProposedOperation, []httpapi.CrewProposedOperation, tenantAgentUpdateView) {
			return []httpapi.CrewProposedOperation{mkSc("op_sc", "One", a.Actor.ID), mkRole("op_role_b", b.Actor.ID, nil)},
				[]httpapi.CrewProposedOperation{mkSc("op_fix_entry", "One", b.Actor.ID)},
				[]httpapi.CrewProposedOperation{mkRole("op_add_c", c.Actor.ID, nil)},
				a
		})
	})

	t.Run("archived_handoff_recipient", func(t *testing.T) {
		runCase(t, "recipient", func(a, b, _ tenantAgentUpdateView) ([]httpapi.CrewProposedOperation, []httpapi.CrewProposedOperation, []httpapi.CrewProposedOperation, tenantAgentUpdateView) {
			return []httpapi.CrewProposedOperation{mkSc("op_sc", "One", b.Actor.ID), mkRole("op_role_b", b.Actor.ID, ptrStr(a.Actor.ID))},
				[]httpapi.CrewProposedOperation{mkRole("op_clear_ho", b.Actor.ID, nil)},
				[]httpapi.CrewProposedOperation{mkSc("op_rename", "Renamed", b.Actor.ID)},
				a
		})
	})
}

func TestCrewReviewR3_2_StaleLateDiagnosisCannotSupersedeNewerVersionOrMidFlightArchive(t *testing.T) {
	allowParallelIntegrationTest(t)

	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	slot := httpapi.CrewGroupSlotOngoingHelp

	mkGroupOp := func(opID, gk, name string, members []string) httpapi.CrewProposedOperation {
		var mPtr *[]string
		if len(members) > 0 {
			cp := append([]string{}, members...)
			mPtr = &cp
		}
		return httpapi.CrewProposedOperation{
			OperationId: opID, Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
			TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: name,
			BeforeSummary: "Before", AfterSummary: "After", ImpactScope: "Grouping only", Selectable: true,
			Payload: httpapi.CrewOperationPayload{
				GroupKey: ptrStr(gk), GroupName: ptrStr(name), PurposeSlot: &slot, TemplateKind: &tpl, MemberActorIds: mPtr,
			},
		}
	}

	t.Run("manual_v1_late_vs_manual_v2", func(t *testing.T) {
		entered := make(chan struct{}, 1)
		release := make(chan struct{})
		var mu sync.Mutex
		var normalOp httpapi.CrewProposedOperation
		slowOp := mkGroupOp("op_slow", "grp_race", "Late Stale Group", nil)

		diag := ctxScriptedCrewDiagnoser{fn: func(ctx context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			var op httpapi.CrewProposedOperation
			if in.FocusPrompt == "Delayed" {
				op = slowOp
				entered <- struct{}{}
				select {
				case <-release:
				case <-ctx.Done():
					return crew.DiagnosisDraft{}, ctx.Err()
				}
			} else {
				mu.Lock()
				op = normalOp
				mu.Unlock()
			}
			return crew.DiagnosisDraft{
				Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl,
				MatterKey: fmt.Sprintf("r3_2_m_%d_%s", in.StateVersion, op.OperationId),
				Headline:  "Update group", Summary: "Group update.", Operations: []httpapi.CrewProposedOperation{op}, ModelUsed: "controlled-r3",
			}, nil
		}}

		env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
		alice := env.login("alice", alicePassword)
		_ = createTestHelper(t, env, alice, "Alpha", "A", "Only test.", "r3-2a-alpha")
		base := "/v0/tenants/" + acmeTenant + "/crew/"

		// v1 initial suggestion
		mu.Lock()
		normalOp = mkGroupOp("op_init", "grp_race", "Initial", nil)
		mu.Unlock()
		st1, _, b1 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Init"}, "")
		if st1 != http.StatusOK {
			t.Fatalf("init diagnose status=%d body=%s", st1, b1)
		}
		var dr1 httpapi.CrewDiagnoseResponse
		decode(t, b1, &dr1)

		// Start slow v1 diagnosis and wait until it enters the model call.
		type resp struct {
			code int
			body []byte
		}
		lateCh := make(chan resp, 1)
		go func() {
			c, _, b := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Delayed"}, "")
			lateCh <- resp{c, b}
		}()
		select {
		case <-entered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for slow diagnose to start")
		}

		// Apply initial suggestion -> v2, then diagnose valid v2 suggestion.
		stAp1, _, ap1Body := env.request(alice, http.MethodPost, base+"suggestions/"+dr1.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version": 1, "selected_operation_ids": []string{"op_init"},
		}, "r3-2a-apply-init")
		if stAp1 != http.StatusOK {
			t.Fatalf("apply init status=%d body=%s", stAp1, ap1Body)
		}
		mu.Lock()
		normalOp = mkGroupOp("op_v2", "grp_race", "New Active v2", nil)
		mu.Unlock()
		stV2, _, bV2 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Refresh v2"}, "")
		if stV2 != http.StatusOK {
			t.Fatalf("v2 diagnose status=%d body=%s", stV2, bV2)
		}
		var drV2 httpapi.CrewDiagnoseResponse
		decode(t, bV2, &drV2)

		// Release slow v1 diagnosis -> MUST fail 409 CREW_SUGGESTION_STALE, persist 0 rows, NOT supersede v2!
		close(release)
		late := <-lateCh
		if late.code != http.StatusConflict || !strings.Contains(string(late.body), "CREW_SUGGESTION_STALE") {
			t.Fatalf("late v1 diagnose must return 409 CREW_SUGGESTION_STALE, got status=%d body=%s", late.code, late.body)
		}
		var v2Status string
		if err := pool.QueryRow(t.Context(), `SELECT status FROM crew_suggestions WHERE id=$1`, drV2.Suggestion.Id).Scan(&v2Status); err != nil {
			t.Fatalf("query v2 status: %v", err)
		}
		if v2Status != "proposed" {
			t.Fatalf("late v1 diagnose superseded valid v2 suggestion: status=%q", v2Status)
		}
		// v2 suggestion must still rehearse AND apply cleanly!
		stDryV2, _, dryV2Body := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
			"suggestion_id": drV2.Suggestion.Id, "selected_operation_ids": []string{"op_v2"}, "sample_request": "Test v2",
		}, "")
		if stDryV2 != http.StatusOK {
			t.Fatalf("v2 dry-run after late v1 failed: status=%d body=%s", stDryV2, dryV2Body)
		}
		stApV2, _, apV2Body := env.request(alice, http.MethodPost, base+"suggestions/"+drV2.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version": 2, "selected_operation_ids": []string{"op_v2"},
		}, "r3-2a-apply-v2")
		if stApV2 != http.StatusOK {
			t.Fatalf("v2 apply after late v1 failed: status=%d body=%s", stApV2, apV2Body)
		}
	})

	t.Run("proactive_v1_late_vs_manual_v2_and_midflight_archive", func(t *testing.T) {
		entered := make(chan struct{}, 2)
		release := make(chan struct{})
		var pauseNext atomic.Bool
		var mu sync.Mutex
		var activeHelperID string

		diag := ctxScriptedCrewDiagnoser{fn: func(ctx context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			mu.Lock()
			hid := activeHelperID
			mu.Unlock()
			evIDs := []string{}
			if len(in.Evidence.Items) > 0 {
				evIDs = []string{in.Evidence.Items[0].EvidenceId}
			}
			op := mkGroupOp("op_p", "grp_pro", "Proactive Group", []string{hid})
			op.EvidenceIds = evIDs
			if pauseNext.CompareAndSwap(true, false) {
				entered <- struct{}{}
				select {
				case <-release:
				case <-ctx.Done():
					return crew.DiagnosisDraft{}, ctx.Err()
				}
			}
			return crew.DiagnosisDraft{
				Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl,
				MatterKey: fmt.Sprintf("r3_2_p_%d_%s", in.StateVersion, in.FocusPrompt),
				Headline:  "Organize helper group", Summary: "Group helper.", Operations: []httpapi.CrewProposedOperation{op}, ModelUsed: "controlled-r3",
			}, nil
		}}

		env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
		alice := env.login("alice", alicePassword)
		a := createTestHelper(t, env, alice, "Alpha", "A", "Only test.", "r3-2b-alpha")
		b := createTestHelper(t, env, alice, "Beta", "B", "Only test.", "r3-2b-beta")
		mu.Lock()
		activeHelperID = a.Actor.ID
		mu.Unlock()
		seedWorkItemWithReassignment(t, pool, "wi_r3_2b_1", "Task 1", a.Actor.ID, b.Actor.ID)

		amMgmtID, amRoomID := lookupAnotherMeMgmtAndRoom(t, pool)
		proactiveURL := env.server.URL + "/v0/rooms/" + amRoomID + "/agents/" + amMgmtID + "/proactive/crew-check"
		base := "/v0/tenants/" + acmeTenant + "/crew/"

		// Start slow proactive check at v1 (while no open suggestion exists).
		pauseNext.Store(true)
		type pRes struct {
			code int
			body []byte
		}
		proCh := make(chan pRes, 1)
		go func() {
			st, raw := doInternalPost(t, proactiveURL, teamHubInternalToken, map[string]any{})
			proCh <- pRes{st, raw}
		}()
		select {
		case <-entered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for proactive check to enter diagnoser")
		}

		// While proactive is in-flight, user manually creates a valid v1 suggestion!
		stMan, _, manBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Manual first"}, "")
		if stMan != http.StatusOK {
			t.Fatalf("manual diagnose during proactive status=%d body=%s", stMan, manBody)
		}
		var manResp httpapi.CrewDiagnoseResponse
		decode(t, manBody, &manResp)

		// Release slow proactive check -> MUST NOT propose or supersede the manual suggestion!
		close(release)
		pOut := <-proCh
		if pOut.code != http.StatusOK {
			t.Fatalf("proactive check status=%d body=%s", pOut.code, pOut.body)
		}
		var chk internalapi.ProactiveCrewCheckResponse
		decode(t, pOut.body, &chk)
		if chk.Action == internalapi.ProactiveCrewCheckProposed {
			t.Fatalf("late proactive check must not emit proposed/alert when concurrent manual suggestion exists: %+v", chk)
		}
		var manStatus string
		if err := pool.QueryRow(t.Context(), `SELECT status FROM crew_suggestions WHERE id=$1`, manResp.Suggestion.Id).Scan(&manStatus); err != nil {
			t.Fatalf("query manual status: %v", err)
		}
		if manStatus != "proposed" {
			t.Fatalf("late proactive check superseded concurrent manual suggestion: status=%q", manStatus)
		}

		// Mid-flight helper archive at SAME version v1 during manual diagnose MUST return 409 CREW_HELPER_ARCHIVED
		// and leave existing suggestion untouched!
		release2 := make(chan struct{})
		release = release2
		pauseNext.Store(true)
		archCh := make(chan pRes, 1)
		go func() {
			c, _, raw := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Mid-flight archive"}, "")
			archCh <- pRes{c, raw}
		}()
		select {
		case <-entered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for second diagnose")
		}
		stArch, _, archBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+a.Actor.ID+"/archive", map[string]any{
			"expected_configuration_revision": a.ConfigurationRevision,
		}, "r3-2b-midflight-archive")
		if stArch != http.StatusOK {
			t.Fatalf("archive helper status=%d body=%s", stArch, archBody)
		}
		close(release2)
		midOut := <-archCh
		if midOut.code != http.StatusConflict || !strings.Contains(string(midOut.body), "CREW_HELPER_ARCHIVED") {
			t.Fatalf("mid-flight helper archive during diagnose must return 409 CREW_HELPER_ARCHIVED, got status=%d body=%s", midOut.code, midOut.body)
		}
		if err := pool.QueryRow(t.Context(), `SELECT status FROM crew_suggestions WHERE id=$1`, manResp.Suggestion.Id).Scan(&manStatus); err != nil {
			t.Fatalf("query manual status after archive race: %v", err)
		}
		if manStatus != "proposed" {
			t.Fatalf("mid-flight archived diagnose must not supersede prior suggestion: status=%q", manStatus)
		}
	})
}

func TestCrewReviewR3_3_ConfirmationAndReceiptMatchActualEffectiveOperations(t *testing.T) {
	allowParallelIntegrationTest(t)

	const bogusClaim = "Automatically send every result directly to Beta"

	// Subcase A: 0-role repair retry where model headline, summary, after_summary, and impact_scope all hallucinate direct delivery.
	t.Run("zero_role_repair_grounds_headline_summary_and_receipt", func(t *testing.T) {
		var calls atomic.Int32
		var alphaID string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			n := calls.Add(1)
			op := map[string]any{
				"operation_id": "op_1", "kind": "upsert_scenario", "template_lens": "expert_panel",
				"target_kind": "scenario", "target_label": "Project",
				"before_summary": "No scenario", "after_summary": bogusClaim, "impact_scope": bogusClaim,
				"evidence_ids": []string{}, "selectable": true,
				"payload": map[string]any{
					"scenario_key": "r3_proj", "scenario_name": "Project",
					"template_kind": "expert_panel", "entry_agent_actor_id": alphaID,
				},
			}
			ops := []any{op}
			if n == 1 {
				ops = append(ops, op) // duplicate operation_id triggers minimal repair retry
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"model": "synthetic-repair",
				"output": map[string]any{
					"verdict": "propose", "recommended_template": "expert_panel", "matter_key": "r3_repair_scope",
					"headline": bogusClaim, "summary": bogusClaim, "operations": ops, "facts": []any{}, "bottlenecks": []any{},
				},
			})
		}))
		t.Cleanup(srv.Close)
		client, err := roomagent.NewModelCallClient(srv.URL, "synthetic")
		if err != nil {
			t.Fatal(err)
		}
		env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
			d.CrewDiagnoser = crew.NewModelDiagnoser(client, 5*time.Second)
		}))
		alice := env.login("alice", alicePassword)
		alphaID = createTestHelper(t, env, alice, "Alpha", "A", "Only test.", "r3-3a-alpha").Actor.ID
		_ = createTestHelper(t, env, alice, "Beta", "B", "Only test.", "r3-3a-beta")
		base := "/v0/tenants/" + acmeTenant + "/crew/"

		stD, _, dBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Organize Project"}, "")
		if stD != http.StatusOK {
			t.Fatalf("diagnose status=%d body=%s", stD, dBody)
		}
		var dr httpapi.CrewDiagnoseResponse
		decode(t, dBody, &dr)
		if strings.Contains(dr.Suggestion.Headline, bogusClaim) || strings.Contains(dr.Suggestion.Summary, bogusClaim) ||
			strings.Contains(dr.Suggestion.Operations[0].AfterSummary, bogusClaim) || strings.Contains(dr.Suggestion.Operations[0].ImpactScope, bogusClaim) {
			t.Fatalf("0-role repaired proposal leaked bogus direct-report claim: headline=%q summary=%q after=%q impact=%q",
				dr.Suggestion.Headline, dr.Suggestion.Summary, dr.Suggestion.Operations[0].AfterSummary, dr.Suggestion.Operations[0].ImpactScope)
		}
		stA, _, aBody := env.request(alice, http.MethodPost, base+"suggestions/"+dr.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version": dr.CrewStateVersion, "selected_operation_ids": []string{"op_1"},
		}, "r3-3a-apply")
		if stA != http.StatusOK {
			t.Fatalf("apply status=%d body=%s", stA, aBody)
		}
		var ar httpapi.CrewApplyResponse
		decode(t, aBody, &ar)
		if strings.Contains(ar.Revision.Summary, bogusClaim) || !strings.Contains(ar.Revision.Summary, "Alpha") {
			t.Fatalf("revision receipt must reflect actual Alpha entry without bogus claim, got %q", ar.Revision.Summary)
		}
		var dbSummary string
		if err := pool.QueryRow(t.Context(), `SELECT summary FROM crew_revisions WHERE id=$1`, ar.Revision.Id).Scan(&dbSummary); err != nil {
			t.Fatal(err)
		}
		if dbSummary != ar.Revision.Summary {
			t.Fatalf("DB revision summary %q != response summary %q", dbSummary, ar.Revision.Summary)
		}
	})

	// Subcase B & C: Unchecking direct_report role OR switching direct_report->ask_user_first + entry override Gamma.
	t.Run("unchecked_role_cancelled_direct_report_and_entry_override_match_receipt", func(t *testing.T) {
		var alphaID, betaID, gammaID string
		tpl := httpapi.CrewEffectiveTemplateExpertPanel
		roleSpec := httpapi.CrewRoleSpecialist
		roleRev := httpapi.CrewRoleReviewer
		modeDirect := httpapi.CrewHandoffDirectReport
		modeAsk := httpapi.CrewHandoffAskUserFirst

		diag := &scriptedCrewDiagnoser{handler: func(call int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			return crew.DiagnosisDraft{
				Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl, MatterKey: fmt.Sprintf("r3_3b_%d", call),
				Headline: bogusClaim, Summary: bogusClaim,
				Operations: []httpapi.CrewProposedOperation{
					{
						OperationId: "op_sc", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Delivery",
						BeforeSummary: "None", AfterSummary: "Alpha enters", ImpactScope: "New tasks only", Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("r3_deliv"), ScenarioName: ptrStr("Delivery"), TemplateKind: &tpl, EntryAgentActorId: ptrStr(alphaID),
						},
					},
					{
						OperationId: "op_role_a", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(alphaID), TargetLabel: "Alpha",
						BeforeSummary: "None", AfterSummary: "Alpha sends directly to Beta", ImpactScope: "New tasks only", Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("r3_deliv"), RoleKind: &roleSpec, Responsibility: ptrStr("Draft output"),
							HandoffMode: &modeDirect, HandoffToActorId: ptrStr(betaID),
						},
					},
					{
						OperationId: "op_role_b", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(betaID), TargetLabel: "Beta",
						BeforeSummary: "None", AfterSummary: "Beta reviews", ImpactScope: "New tasks only", Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("r3_deliv"), RoleKind: &roleRev, Responsibility: ptrStr("Review output"), HandoffMode: &modeAsk,
						},
					},
				},
				ModelUsed: "controlled-r3",
			}, nil
		}}

		env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
		alice := env.login("alice", alicePassword)
		alphaID = createTestHelper(t, env, alice, "Alpha", "A", "Only test.", "r3-3b-alpha").Actor.ID
		betaID = createTestHelper(t, env, alice, "Beta", "B", "Only test.", "r3-3b-beta").Actor.ID
		gammaID = createTestHelper(t, env, alice, "Gamma", "G", "Only test.", "r3-3b-gamma").Actor.ID
		base := "/v0/tenants/" + acmeTenant + "/crew/"

		// B: Uncheck role ops, select ONLY op_sc -> receipt must NOT claim direct report!
		st1, _, b1 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Setup delivery"}, "")
		if st1 != http.StatusOK {
			t.Fatalf("diagnose 1 status=%d body=%s", st1, b1)
		}
		var dr1 httpapi.CrewDiagnoseResponse
		decode(t, b1, &dr1)
		stAp1, _, ap1Body := env.request(alice, http.MethodPost, base+"suggestions/"+dr1.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version": dr1.CrewStateVersion, "selected_operation_ids": []string{"op_sc"},
		}, "r3-3b-entry-only")
		if stAp1 != http.StatusOK {
			t.Fatalf("apply entry-only status=%d body=%s", stAp1, ap1Body)
		}
		var ar1 httpapi.CrewApplyResponse
		decode(t, ap1Body, &ar1)
		if strings.Contains(strings.ToLower(ar1.Revision.Summary), "direct") || strings.Contains(ar1.Revision.Summary, "Beta") || !strings.Contains(ar1.Revision.Summary, "Alpha") {
			t.Fatalf("entry-only receipt must name Alpha only and not direct-report Beta, got %q", ar1.Revision.Summary)
		}

		// C: Switch op_role_a from direct_report -> ask_user_first AND override entry Alpha -> Gamma!
		st2, _, b2 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Refine delivery"}, "")
		if st2 != http.StatusOK {
			t.Fatalf("diagnose 2 status=%d body=%s", st2, b2)
		}
		var dr2 httpapi.CrewDiagnoseResponse
		decode(t, b2, &dr2)
		stAp2, _, ap2Body := env.request(alice, http.MethodPost, base+"suggestions/"+dr2.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version":  dr2.CrewStateVersion,
			"selected_operation_ids": []string{"op_sc", "op_role_a"},
			"operation_overrides": []map[string]any{
				{"operation_id": "op_sc", "entry_agent_actor_id": gammaID},
				{"operation_id": "op_role_a", "handoff_mode": "ask_user_first"},
			},
		}, "r3-3b-override-ask")
		if stAp2 != http.StatusOK {
			t.Fatalf("apply ask_user_first+Gamma status=%d body=%s", stAp2, ap2Body)
		}
		var ar2 httpapi.CrewApplyResponse
		decode(t, ap2Body, &ar2)
		if strings.Contains(strings.ToLower(ar2.Revision.Summary), "direct") || !strings.Contains(ar2.Revision.Summary, "Gamma") {
			t.Fatalf("overridden ask_user_first+Gamma receipt must name Gamma without direct report, got %q", ar2.Revision.Summary)
		}
		var dbSum2 string
		if err := pool.QueryRow(t.Context(), `SELECT summary FROM crew_revisions WHERE id=$1`, ar2.Revision.Id).Scan(&dbSum2); err != nil {
			t.Fatal(err)
		}
		if dbSum2 != ar2.Revision.Summary {
			t.Fatalf("DB summary %q != response summary %q", dbSum2, ar2.Revision.Summary)
		}
	})
}

func TestCrewReviewR3_4_ConflictingExplicitEntryOverridesRejectedAcrossOrders(t *testing.T) {
	allowParallelIntegrationTest(t)

	var aID, bID, cID string
	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	roleRev := httpapi.CrewRoleReviewer
	modeAsk := httpapi.CrewHandoffAskUserFirst

	diag := &scriptedCrewDiagnoser{handler: func(_ int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
		return crew.DiagnosisDraft{
			Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl, MatterKey: "r3_4_entry_ov",
			Headline: "Organize plan", Summary: "Scenario with two roles.",
			Operations: []httpapi.CrewProposedOperation{
				{
					OperationId: "op_sc", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
					TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Plan",
					BeforeSummary: "None", AfterSummary: "Alpha enters", ImpactScope: "New tasks only", Selectable: true,
					Payload: httpapi.CrewOperationPayload{
						ScenarioKey: ptrStr("r3_plan"), ScenarioName: ptrStr("Plan"), TemplateKind: &tpl, EntryAgentActorId: ptrStr(aID),
					},
				},
				{
					OperationId: "op_role_1", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
					TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(aID), TargetLabel: "Alpha",
					BeforeSummary: "None", AfterSummary: "Alpha checks", ImpactScope: "New tasks only", Selectable: true,
					Payload: httpapi.CrewOperationPayload{
						ScenarioKey: ptrStr("r3_plan"), RoleKind: &roleRev, Responsibility: ptrStr("Check draft"), HandoffMode: &modeAsk,
					},
				},
				{
					OperationId: "op_role_2", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
					TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(bID), TargetLabel: "Beta",
					BeforeSummary: "None", AfterSummary: "Beta checks", ImpactScope: "New tasks only", Selectable: true,
					Payload: httpapi.CrewOperationPayload{
						ScenarioKey: ptrStr("r3_plan"), RoleKind: &roleRev, Responsibility: ptrStr("Verify draft"), HandoffMode: &modeAsk,
					},
				},
			},
			ModelUsed: "controlled-r3",
		}, nil
	}}

	env, _ := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
	alice := env.login("alice", alicePassword)
	aID = createTestHelper(t, env, alice, "Alpha", "A", "Only test.", "r3-4-a").Actor.ID
	bID = createTestHelper(t, env, alice, "Beta", "B", "Only test.", "r3-4-b").Actor.ID
	cID = createTestHelper(t, env, alice, "Gamma", "G", "Only test.", "r3-4-c").Actor.ID
	base := "/v0/tenants/" + acmeTenant + "/crew/"

	stD, _, dBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Plan"}, "")
	if stD != http.StatusOK {
		t.Fatalf("diagnose status=%d body=%s", stD, dBody)
	}
	var dr httpapi.CrewDiagnoseResponse
	decode(t, dBody, &dr)

	orders := [][]string{
		{"op_sc", "op_role_1", "op_role_2"},
		{"op_role_2", "op_role_1", "op_sc"},
	}

	// 1. Conflicting explicit entries (two roles OR parent+role) MUST return 400 in BOTH dry-run AND apply across orders, writing 0 rows!
	conflicts := []struct {
		name string
		ov   []map[string]any
	}{
		{"two_roles_conflict", []map[string]any{
			{"operation_id": "op_role_1", "entry_agent_actor_id": cID},
			{"operation_id": "op_role_2", "entry_agent_actor_id": bID},
		}},
		{"parent_and_role_conflict", []map[string]any{
			{"operation_id": "op_sc", "entry_agent_actor_id": bID},
			{"operation_id": "op_role_1", "entry_agent_actor_id": cID},
		}},
	}
	for ci, tc := range conflicts {
		for oi, sel := range orders {
			stDry, _, dryBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
				"suggestion_id": dr.Suggestion.Id, "selected_operation_ids": sel,
				"operation_overrides": tc.ov, "sample_request": "Run plan",
			}, "")
			if stDry != http.StatusBadRequest {
				t.Fatalf("%s order %d dry-run must return 400, got status=%d body=%s", tc.name, oi, stDry, dryBody)
			}
			stAp, _, apBody := env.request(alice, http.MethodPost, base+"suggestions/"+dr.Suggestion.Id+"/apply", map[string]any{
				"expected_crew_version": dr.CrewStateVersion, "selected_operation_ids": sel,
				"operation_overrides": tc.ov,
			}, fmt.Sprintf("r3-4-conflict-%d-%d", ci, oi))
			if stAp != http.StatusBadRequest {
				t.Fatalf("%s order %d apply must return 400, got status=%d body=%s", tc.name, oi, stAp, apBody)
			}
		}
	}
	if countRows(t, env, `SELECT count(*) FROM crew_scenarios WHERE tenant_id=$1`, acmeTenant) != 0 ||
		countRows(t, env, `SELECT count(*) FROM crew_revisions WHERE tenant_id=$1`, acmeTenant) != 0 {
		t.Fatal("conflicting explicit entry overrides must write 0 scenarios and 0 revisions")
	}

	// 2. Single explicit override on role beats un-overridden model entry Alpha -> Gamma (200);
	//    identical explicit entries on parent+role (both Beta) also succeed (200) and apply cleanly!
	stSingle, _, singleBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id": dr.Suggestion.Id, "selected_operation_ids": orders[1],
		"operation_overrides": []map[string]any{{"operation_id": "op_role_1", "entry_agent_actor_id": cID}},
		"sample_request":      "Run plan",
	}, "")
	if stSingle != http.StatusOK {
		t.Fatalf("single explicit role override must succeed 200, got status=%d body=%s", stSingle, singleBody)
	}
	var pvSingle httpapi.CrewDryRunResponse
	decode(t, singleBody, &pvSingle)
	if len(pvSingle.AfterRoute.Steps) == 0 || pvSingle.AfterRoute.Steps[0].ActorId == nil || *pvSingle.AfterRoute.Steps[0].ActorId != cID {
		t.Fatalf("single explicit role override must beat model default Alpha with Gamma (%s), got steps=%+v", cID, pvSingle.AfterRoute.Steps)
	}

	sameOv := []map[string]any{
		{"operation_id": "op_sc", "entry_agent_actor_id": bID},
		{"operation_id": "op_role_1", "entry_agent_actor_id": bID},
	}
	stSameDry, _, sameDryBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id": dr.Suggestion.Id, "selected_operation_ids": orders[1],
		"operation_overrides": sameOv, "sample_request": "Run plan",
	}, "")
	if stSameDry != http.StatusOK {
		t.Fatalf("identical explicit entry overrides must succeed 200, got status=%d body=%s", stSameDry, sameDryBody)
	}
	stSameAp, _, sameApBody := env.request(alice, http.MethodPost, base+"suggestions/"+dr.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": dr.CrewStateVersion, "selected_operation_ids": orders[1],
		"operation_overrides": sameOv,
	}, "r3-4-apply-same")
	if stSameAp != http.StatusOK {
		t.Fatalf("identical explicit entry overrides apply must succeed 200, got status=%d body=%s", stSameAp, sameApBody)
	}
	var apSame httpapi.CrewApplyResponse
	decode(t, sameApBody, &apSame)
	if len(apSame.Scenarios) != 1 || apSame.Scenarios[0].EntryAgentActorId != bID {
		t.Fatalf("identical explicit entry overrides must persist Beta (%s), got %+v", bID, apSame.Scenarios)
	}
}

func TestCrewReviewR3_5_DepartReturnThenCollaborateNotFalseHandoff(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, nil)
	alice := env.login("alice", alicePassword)
	a := createTestHelper(t, env, alice, "Alpha", "Helper A", "Only test.", "r3-5-a")
	b := createTestHelper(t, env, alice, "Beta", "Helper B", "Only test.", "r3-5-b")
	ctx := t.Context()
	now := time.Now().UTC()

	// 1. Alpha departs at T-9h, Alpha returns at T-8h, Beta joins at T-1h, BOTH Alpha & Beta stay assigned -> 0 transfers!
	seedWorkItemWithReassignment(t, pool, "wi_r3_return", "Return then collaborate", a.Actor.ID, "")
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_item_activities (id, work_item_id, tenant_id, kind, actor_id, target_actor_id, occurred_at)
		VALUES
			('wia_r3_rm_a', 'wi_r3_return', $1, 'assignment_removed', 'actor_acme_alice', $2, NOW() - INTERVAL '9 hours'),
			('wia_r3_readd_a', 'wi_r3_return', $1, 'assignment_added', 'actor_acme_alice', $2, NOW() - INTERVAL '8 hours'),
			('wia_r3_add_b', 'wi_r3_return', $1, 'assignment_added', 'actor_acme_alice', $3, NOW() - INTERVAL '1 hour')
	`, acmeTenant, a.Actor.ID, b.Actor.ID); err != nil {
		t.Fatalf("seed return activities: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		UPDATE work_item_assignments SET assigned_at = NOW() - INTERVAL '8 hours'
		WHERE work_item_id = 'wi_r3_return' AND actor_id = $1
	`, a.Actor.ID); err != nil {
		t.Fatalf("update return assignment: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_item_assignments (work_item_id, tenant_id, actor_id, assigned_by_actor_id, assigned_at)
		VALUES ('wi_r3_return', $1, $2, 'actor_acme_alice', NOW() - INTERVAL '1 hour')
	`, acmeTenant, b.Actor.ID); err != nil {
		t.Fatalf("insert beta assignment: %v", err)
	}

	bundle1, err := crew.ExtractEvidence(ctx, store.New(pool), acmeTenant, "actor_acme_alice", 28, now)
	if err != nil {
		t.Fatalf("ExtractEvidence after return+collaborate: %v", err)
	}
	for _, ev := range bundle1.Items {
		if ev.Kind == httpapi.CrewEvidenceManualHandoffPattern || ev.Kind == httpapi.CrewEvidenceWorkItemReassignment {
			t.Fatalf("Alpha departing, returning, and then collaborating with Beta must NOT produce reassignment/handoff: %+v", ev)
		}
	}
	if bundle1.BaselineMetrics.ReassignmentCount != 0 || bundle1.BaselineMetrics.ManualHandoffCount != 0 {
		t.Fatalf("expected 0 transfers for return+collaborate, got %+v", bundle1.BaselineMetrics)
	}

	// 2. Positive controls: real remove-then-add (Alpha -> Beta), real add-then-remove (Alpha -> Beta), AND explicit room_handoff -> 2 reassignments + 3 total handoffs.
	seedWorkItemWithReassignment(t, pool, "wi_r3_rm_add", "Real exit then takeover", a.Actor.ID, b.Actor.ID)
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_items (id, tenant_id, number, kind, title, description, state, created_by_actor_id, updated_by_actor_id, created_at, updated_at)
		VALUES ('wi_r3_add_rm', $1, 9555, 'task', 'Real takeover then exit', 'Overlap handoff', 'open', 'actor_acme_alice', 'actor_acme_alice', NOW() - INTERVAL '3 days', NOW() - INTERVAL '1 day')
	`, acmeTenant); err != nil {
		t.Fatalf("seed add-then-remove work item: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_item_assignments (work_item_id, tenant_id, actor_id, assigned_by_actor_id, assigned_at)
		VALUES ('wi_r3_add_rm', $1, $2, 'actor_acme_alice', NOW() - INTERVAL '2 days')
	`, acmeTenant, b.Actor.ID); err != nil {
		t.Fatalf("seed add-then-remove assignment: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_item_activities (id, work_item_id, tenant_id, kind, actor_id, target_actor_id, occurred_at)
		VALUES
			('wia_r3_atr_b', 'wi_r3_add_rm', $1, 'assignment_added', 'actor_acme_alice', $3, NOW() - INTERVAL '2 days'),
			('wia_r3_atr_a', 'wi_r3_add_rm', $1, 'assignment_removed', 'actor_acme_alice', $2, NOW() - INTERVAL '1 day')
	`, acmeTenant, a.Actor.ID, b.Actor.ID); err != nil {
		t.Fatalf("seed add-then-remove activities: %v", err)
	}
	amRoom := anotherMeRoomID(t, pool, "actor_acme_alice")
	if _, err := pool.Exec(ctx, `
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ('msg_r3_ho', $1, $2, 'actor_acme_alice', 'handoff', '[{"type":"text","text":"handoff"}]'::jsonb, NOW() - INTERVAL '2 hours')
	`, acmeTenant, amRoom); err != nil {
		t.Fatalf("seed explicit handoff msg: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO room_handoffs (id, tenant_id, origin_room_id, room_id, human_actor_id, agent_actor_id, state, created_at)
		VALUES ('msg_r3_ho', $1, $2, $2, 'actor_acme_alice', $3, 'completed', NOW() - INTERVAL '2 hours')
	`, acmeTenant, amRoom, b.Actor.ID); err != nil {
		t.Fatalf("seed explicit room_handoff: %v", err)
	}

	bundle2, err := crew.ExtractEvidence(ctx, store.New(pool), acmeTenant, "actor_acme_alice", 28, now)
	if err != nil {
		t.Fatalf("ExtractEvidence with positive controls: %v", err)
	}
	if bundle2.BaselineMetrics.ReassignmentCount != 2 || bundle2.BaselineMetrics.ManualHandoffCount != 3 {
		t.Fatalf("expected ReassignmentCount=2 ManualHandoffCount=3 (ignoring return+collaborate), got %+v", bundle2.BaselineMetrics)
	}
}

// TestCrewReviewR3_6_UnicodeAndLowercaseRoleReceiptsPartialApplyReplayReviewAndUndo
// verifies that role-only and partial applies preserve arbitrary UTF-8 and lowercase
// helper/group names without byte-splitting, persist valid UTF-8 revision receipts in PG17,
// pluralize "(1 helper)" accurately, and survive idempotent replay, overview/review, and undo.
func TestCrewReviewR3_6_UnicodeAndLowercaseRoleReceiptsPartialApplyReplayReviewAndUndo(t *testing.T) {
	allowParallelIntegrationTest(t)

	roleCases := []struct {
		label string
		name  string
	}{
		{label: "AlphaTwo", name: "AlphaTwo"},
		{label: "alphaBot_lowercase", name: "alphaBot"},
		{label: "cjk_helper", name: "\u65e5\u7a0b\u52a9\u624b"},
		{label: "emoji_helper", name: "\U0001f337\u52a9\u624b"},
		{label: "accented_upper", name: "\u00c9lodie"},
		{label: "accented_lower", name: "\u00e9lodie"},
	}

	for _, tc := range roleCases {
		t.Run("role_only_"+tc.label, func(t *testing.T) {
			var alphaID, targetID string
			phase := "setup"
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			roleRev := httpapi.CrewRoleReviewer
			modeAsk := httpapi.CrewHandoffAskUserFirst

			diag := &scriptedCrewDiagnoser{
				handler: func(call int, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
					evIDs := firstEvidenceIDs(in)
					if phase == "setup" {
						return crew.DiagnosisDraft{
							Verdict:             httpapi.CrewVerdictPropose,
							RecommendedTemplate: tpl,
							MatterKey:           fmt.Sprintf("r36_setup_%d", call),
							Headline:            "Setup scenario",
							Summary:             "Create base scenario.",
							Operations: []httpapi.CrewProposedOperation{{
								OperationId: "op_sc", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
								TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Weekly Review",
								BeforeSummary: "None", AfterSummary: "Alpha leads Weekly Review.",
								ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
								Payload: httpapi.CrewOperationPayload{
									ScenarioKey: ptrStr("r36_sc"), ScenarioName: ptrStr("Weekly Review"),
									TemplateKind: &tpl, EntryAgentActorId: ptrStr(alphaID),
								},
							}},
							ModelUsed: "controlled-review-model",
						}, nil
					}
					return crew.DiagnosisDraft{
						Verdict:             httpapi.CrewVerdictPropose,
						RecommendedTemplate: tpl,
						MatterKey:           fmt.Sprintf("r36_role_%d", call),
						Headline:            "Add reviewer role",
						Summary:             "Attach reviewer role to Weekly Review.",
						Operations: []httpapi.CrewProposedOperation{{
							OperationId: "op_role", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(targetID), TargetLabel: tc.name,
							BeforeSummary: "No reviewer", AfterSummary: "Reviewer checks output.",
							ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey: ptrStr("r36_sc"), RoleKind: &roleRev,
								Responsibility: ptrStr("Check weekly summary"), HandoffMode: &modeAsk,
							},
						}},
						ModelUsed: "controlled-review-model",
					}, nil
				},
			}

			env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
			alice := env.login("alice", alicePassword)
			alphaID = createTestHelper(t, env, alice, "Alpha", "Entry lead", "Only test.", "r36-a-"+tc.label).Actor.ID
			targetID = createTestHelper(t, env, alice, tc.name, "Reviewer", "Only test.", "r36-t-"+tc.label).Actor.ID
			base := "/v0/tenants/" + acmeTenant + "/crew/"

			// 1. Setup scenario.
			st0, _, b0 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Setup"}, "")
			if st0 != http.StatusOK {
				t.Fatalf("setup diagnose status=%d body=%s", st0, b0)
			}
			var d0 httpapi.CrewDiagnoseResponse
			decode(t, b0, &d0)
			stA0, _, a0 := env.request(alice, http.MethodPost, base+"suggestions/"+d0.Suggestion.Id+"/apply", map[string]any{
				"expected_crew_version": d0.CrewStateVersion, "selected_operation_ids": []string{"op_sc"},
			}, "r36-setup-"+tc.label)
			if stA0 != http.StatusOK {
				t.Fatalf("setup apply status=%d body=%s", stA0, a0)
			}

			// 2. Diagnose role-only update -> valid UTF-8 and exact helper name verbatim.
			phase = "role"
			st1, _, b1 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Add reviewer"}, "")
			if st1 != http.StatusOK {
				t.Fatalf("role diagnose status=%d body=%s", st1, b1)
			}
			var d1 httpapi.CrewDiagnoseResponse
			decode(t, b1, &d1)
			if !utf8.ValidString(d1.Suggestion.Headline) || !strings.HasPrefix(d1.Suggestion.Headline, tc.name+" ") {
				t.Fatalf("suggestion headline must preserve %q verbatim, got %q", tc.name, d1.Suggestion.Headline)
			}
			if !utf8.ValidString(d1.Suggestion.Summary) || !strings.Contains(d1.Suggestion.Summary, tc.name) {
				t.Fatalf("suggestion summary must preserve %q verbatim, got %q", tc.name, d1.Suggestion.Summary)
			}

			// 3. Dry-run role-only -> 200, keeps Alpha as entry.
			stDry, _, dryBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
				"suggestion_id": d1.Suggestion.Id, "selected_operation_ids": []string{"op_role"}, "sample_request": "Run weekly review",
			}, "")
			if stDry != http.StatusOK {
				t.Fatalf("role dry-run status=%d body=%s", stDry, dryBody)
			}

			// 4. Apply role-only -> 200 (must persist valid UTF-8 receipt to PG17, never 500!).
			idemKey := "r36-apply-role-" + tc.label
			stApply, _, applyBody := env.request(alice, http.MethodPost, base+"suggestions/"+d1.Suggestion.Id+"/apply", map[string]any{
				"expected_crew_version": d1.CrewStateVersion, "selected_operation_ids": []string{"op_role"},
			}, idemKey)
			if stApply != http.StatusOK {
				t.Fatalf("role apply for %q failed: status=%d body=%s", tc.name, stApply, applyBody)
			}
			var applied httpapi.CrewApplyResponse
			decode(t, applyBody, &applied)
			if !utf8.ValidString(applied.Revision.Summary) || !strings.HasPrefix(applied.Revision.Summary, tc.name+" ") {
				t.Fatalf("revision summary must preserve %q verbatim, got %q", tc.name, applied.Revision.Summary)
			}
			var revCount int
			if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM crew_revisions`).Scan(&revCount); err != nil {
				t.Fatalf("count revisions: %v", err)
			}
			if revCount != 2 {
				t.Fatalf("expected 2 revisions persisted, got %d", revCount)
			}

			// 5. Idempotent replay returns identical receipt with 0 extra rows.
			stReplay, _, replayBody := env.request(alice, http.MethodPost, base+"suggestions/"+d1.Suggestion.Id+"/apply", map[string]any{
				"expected_crew_version": d1.CrewStateVersion, "selected_operation_ids": []string{"op_role"},
			}, idemKey)
			if stReplay != http.StatusOK {
				t.Fatalf("idempotent replay status=%d body=%s", stReplay, replayBody)
			}
			var replayed httpapi.CrewApplyResponse
			decode(t, replayBody, &replayed)
			if replayed.Revision.Id != applied.Revision.Id || replayed.Revision.Summary != applied.Revision.Summary {
				t.Fatalf("replay mismatch: got %+v want %+v", replayed.Revision, applied.Revision)
			}

			// 6. Overview and revision review expose the exact persisted receipt.
			stOv, _, ovBody := env.request(alice, http.MethodGet, base+"overview", nil, "")
			if stOv != http.StatusOK {
				t.Fatalf("overview status=%d body=%s", stOv, ovBody)
			}
			var ov httpapi.CrewOverview
			decode(t, ovBody, &ov)
			if len(ov.RecentRevisions) == 0 || ov.RecentRevisions[0].Summary != applied.Revision.Summary {
				t.Fatalf("overview recent revision missing expected receipt: %+v", ov.RecentRevisions)
			}
			stRev, _, revBody := env.request(alice, http.MethodGet, base+"revisions/"+applied.Revision.Id+"/review", nil, "")
			if stRev != http.StatusOK {
				t.Fatalf("revision review status=%d body=%s", stRev, revBody)
			}
			var revReview httpapi.CrewRevisionReview
			decode(t, revBody, &revReview)
			if revReview.RevisionId != applied.Revision.Id || revReview.Readiness != httpapi.CrewReviewInsufficientData {
				t.Fatalf("unexpected revision review: %+v", revReview)
			}

			// 7. Undo cleanly removes the added role and keeps scenario valid.
			stUndo, _, undoBody := env.request(alice, http.MethodPost, base+"revisions/"+applied.Revision.Id+"/undo", map[string]any{
				"expected_crew_version": applied.CrewStateVersion,
			}, "r36-undo-"+tc.label)
			if stUndo != http.StatusOK {
				t.Fatalf("undo status=%d body=%s", stUndo, undoBody)
			}
			var undone httpapi.CrewUndoResponse
			decode(t, undoBody, &undone)
			if len(undone.Scenarios) != 1 || len(undone.Scenarios[0].Roles) != 0 || undone.Scenarios[0].EntryAgentActorId != alphaID {
				t.Fatalf("undo must restore entry-only scenario, got %+v", undone.Scenarios)
			}
		})
	}

	t.Run("partial_group_one_helper_pluralization_replay_review_and_undo", func(t *testing.T) {
		var alphaID, betaID string
		tpl := httpapi.CrewEffectiveTemplateLifeWheel
		slot := httpapi.CrewGroupSlotOngoingHelp
		roleSpec := httpapi.CrewRoleSpecialist
		modeAsk := httpapi.CrewHandoffAskUserFirst
		grpName := "\u5468\u672b\u534f\u4f5c\u7ec4"
		betaName := "\u65e5\u7a0b\u52a9\u624b"

		diag := &scriptedCrewDiagnoser{
			handler: func(call int, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
				evIDs := firstEvidenceIDs(in)
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           fmt.Sprintf("r36_partial_%d", call),
					Headline:            "Organize weekend group",
					Summary:             "Group and scenario setup.",
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: grpName,
							BeforeSummary: "No group", AfterSummary: "One-helper group.",
							ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
							Payload: httpapi.CrewOperationPayload{
								GroupKey: ptrStr("r36_grp"), GroupName: ptrStr(grpName),
								TemplateKind: &tpl, PurposeSlot: &slot,
								MemberActorIds: &[]string{alphaID},
							},
						},
						{
							OperationId: "op_sc", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Family flow",
							BeforeSummary: "No scenario", AfterSummary: "Alpha enters Family flow.",
							ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey: ptrStr("r36_fam_sc"), ScenarioName: ptrStr("Family flow"),
								GroupKey: ptrStr("r36_grp"), TemplateKind: &tpl, EntryAgentActorId: ptrStr(alphaID),
							},
						},
						{
							OperationId: "op_role", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(betaID), TargetLabel: betaName,
							BeforeSummary: "No role", AfterSummary: "Specialist assists.",
							ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey: ptrStr("r36_fam_sc"), RoleKind: &roleSpec,
								Responsibility: ptrStr("Track calendar"), HandoffMode: &modeAsk,
							},
						},
					},
					ModelUsed: "controlled-review-model",
				}, nil
			},
		}

		env, _ := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
		alice := env.login("alice", alicePassword)
		alphaID = createTestHelper(t, env, alice, "alphaLead", "Entry", "Only test.", "r36-p-a").Actor.ID
		betaID = createTestHelper(t, env, alice, betaName, "Specialist", "Only test.", "r36-p-b").Actor.ID
		base := "/v0/tenants/" + acmeTenant + "/crew/"

		stD, _, bodyD := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Organize weekend group"}, "")
		if stD != http.StatusOK {
			t.Fatalf("diagnose status=%d body=%s", stD, bodyD)
		}
		var diagResp httpapi.CrewDiagnoseResponse
		decode(t, bodyD, &diagResp)
		if !strings.Contains(diagResp.Suggestion.Headline, "(1 helper)") || strings.Contains(diagResp.Suggestion.Headline, "(1 helpers)") {
			t.Fatalf("suggestion headline must use singular (1 helper), got %q", diagResp.Suggestion.Headline)
		}
		if !strings.Contains(diagResp.Suggestion.Headline, "alphaLead") || !strings.Contains(diagResp.Suggestion.Headline, betaName) {
			t.Fatalf("suggestion headline must preserve lowercase and Unicode helper names, got %q", diagResp.Suggestion.Headline)
		}

		// Dry-run selecting ONLY group -> group-only route summary uses "(1 helper)".
		stDryGrp, _, dryGrpBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
			"suggestion_id": diagResp.Suggestion.Id, "selected_operation_ids": []string{"op_grp"}, "sample_request": "Weekend plan",
		}, "")
		if stDryGrp != http.StatusOK {
			t.Fatalf("group-only dry-run status=%d body=%s", stDryGrp, dryGrpBody)
		}
		var dryGrp httpapi.CrewDryRunResponse
		decode(t, dryGrpBody, &dryGrp)
		if !strings.Contains(dryGrp.AfterRoute.Summary, "(1 helper)") || strings.Contains(dryGrp.AfterRoute.Summary, "(1 helpers)") {
			t.Fatalf("group-only dry-run summary must use (1 helper), got %q", dryGrp.AfterRoute.Summary)
		}

		// Partial apply selecting group + scenario (omitting role) -> receipt uses "(1 helper)" and preserves lowercase + Unicode names.
		idemKey := "r36-partial-apply"
		stAp, _, apBody := env.request(alice, http.MethodPost, base+"suggestions/"+diagResp.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version": diagResp.CrewStateVersion, "selected_operation_ids": []string{"op_grp", "op_sc"},
		}, idemKey)
		if stAp != http.StatusOK {
			t.Fatalf("partial apply status=%d body=%s", stAp, apBody)
		}
		var ap httpapi.CrewApplyResponse
		decode(t, apBody, &ap)
		if !strings.Contains(ap.Revision.Summary, "(1 helper)") || strings.Contains(ap.Revision.Summary, "(1 helpers)") {
			t.Fatalf("partial apply receipt must use (1 helper), got %q", ap.Revision.Summary)
		}
		if !strings.Contains(ap.Revision.Summary, grpName) || !strings.Contains(ap.Revision.Summary, "alphaLead") || strings.Contains(ap.Revision.Summary, betaName) {
			t.Fatalf("partial apply receipt must preserve group & entry names and omit unselected role, got %q", ap.Revision.Summary)
		}

		// Replay + review + undo.
		stRep, _, repBody := env.request(alice, http.MethodPost, base+"suggestions/"+diagResp.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version": diagResp.CrewStateVersion, "selected_operation_ids": []string{"op_grp", "op_sc"},
		}, idemKey)
		if stRep != http.StatusOK {
			t.Fatalf("partial replay status=%d body=%s", stRep, repBody)
		}
		var rep httpapi.CrewApplyResponse
		decode(t, repBody, &rep)
		if rep.Revision.Id != ap.Revision.Id || rep.Revision.Summary != ap.Revision.Summary {
			t.Fatalf("partial replay mismatch: %+v vs %+v", rep.Revision, ap.Revision)
		}
		stRev, _, revBody := env.request(alice, http.MethodGet, base+"revisions/"+ap.Revision.Id+"/review", nil, "")
		if stRev != http.StatusOK {
			t.Fatalf("partial review status=%d body=%s", stRev, revBody)
		}
		var rev httpapi.CrewRevisionReview
		decode(t, revBody, &rev)
		if rev.RevisionId != ap.Revision.Id || rev.Readiness != httpapi.CrewReviewInsufficientData {
			t.Fatalf("unexpected partial revision review: %+v", rev)
		}
		stOvP, _, ovPBody := env.request(alice, http.MethodGet, base+"overview", nil, "")
		if stOvP != http.StatusOK {
			t.Fatalf("partial overview status=%d body=%s", stOvP, ovPBody)
		}
		var ovP httpapi.CrewOverview
		decode(t, ovPBody, &ovP)
		if len(ovP.RecentRevisions) == 0 || ovP.RecentRevisions[0].Summary != ap.Revision.Summary {
			t.Fatalf("partial overview missing exact revision receipt: %+v", ovP.RecentRevisions)
		}
		stUndo, _, undoBody := env.request(alice, http.MethodPost, base+"revisions/"+ap.Revision.Id+"/undo", map[string]any{
			"expected_crew_version": ap.CrewStateVersion,
		}, "r36-partial-undo")
		if stUndo != http.StatusOK {
			t.Fatalf("partial undo status=%d body=%s", stUndo, undoBody)
		}
		var undone httpapi.CrewUndoResponse
		decode(t, undoBody, &undone)
		if len(undone.Groups) != 0 || len(undone.Scenarios) != 0 {
			t.Fatalf("partial undo must restore empty crew, got groups=%d scenarios=%d", len(undone.Groups), len(undone.Scenarios))
		}
	})
}
