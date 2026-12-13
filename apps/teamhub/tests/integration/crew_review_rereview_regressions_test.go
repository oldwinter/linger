package integration_test

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestCrewReviewB4Variant_UndoMoveScenarioToSoftDeletedOrRecreatedGroupBlocked(t *testing.T) {
	allowParallelIntegrationTest(t)

	var alphaID string
	var ops []httpapi.CrewProposedOperation
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: httpapi.CrewEffectiveTemplateExpertPanel,
				MatterKey:           fmt.Sprintf("b4v_step_%d", call),
				Headline:            "Update crew layout",
				Summary:             "Apply step for undo-move group integrity test.",
				Operations:          ops,
				ModelUsed:           "controlled-review-model",
			}, nil
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)
	alphaID = createTestHelper(t, env, alice, "Alpha", "Coordinator", "Only test.", "b4v-alpha").Actor.ID

	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	slot := httpapi.CrewGroupSlotOngoingHelp
	base := "/v0/tenants/" + acmeTenant + "/crew/"

	applyStep := func(stepOps []httpapi.CrewProposedOperation, key string) httpapi.CrewApplyResponse {
		t.Helper()
		ops = stepOps
		stD, _, dBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Run step " + key}, "")
		if stD != http.StatusOK {
			t.Fatalf("step %s diagnose status=%d body=%s", key, stD, dBody)
		}
		var dr httpapi.CrewDiagnoseResponse
		decode(t, dBody, &dr)
		sel := make([]string, 0, len(dr.Suggestion.Operations))
		for _, op := range dr.Suggestion.Operations {
			sel = append(sel, op.OperationId)
		}
		stA, _, aBody := env.request(alice, http.MethodPost, base+"suggestions/"+dr.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version":  dr.CrewStateVersion,
			"selected_operation_ids": sel,
		}, key)
		if stA != http.StatusOK {
			t.Fatalf("step %s apply status=%d body=%s", key, stA, aBody)
		}
		var ar httpapi.CrewApplyResponse
		decode(t, aBody, &ar)
		return ar
	}

	mkGroupOp := func(opID, gk, name string) httpapi.CrewProposedOperation {
		return httpapi.CrewProposedOperation{
			OperationId: opID, Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
			TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: name,
			BeforeSummary: "None", AfterSummary: "Create " + name, ImpactScope: "Grouping only",
			EvidenceIds: []string{}, Selectable: true,
			Payload: httpapi.CrewOperationPayload{GroupKey: ptrStr(gk), GroupName: ptrStr(name), PurposeSlot: &slot, TemplateKind: &tpl},
		}
	}
	mkScOp := func(opID, sk, name, gk string) httpapi.CrewProposedOperation {
		return httpapi.CrewProposedOperation{
			OperationId: opID, Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
			TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: name,
			BeforeSummary: "None", AfterSummary: "Route " + name, ImpactScope: "New tasks only",
			EvidenceIds: []string{}, Selectable: true,
			Payload: httpapi.CrewOperationPayload{
				ScenarioKey: ptrStr(sk), ScenarioName: ptrStr(name), TemplateKind: &tpl,
				GroupKey: ptrStr(gk), EntryAgentActorId: ptrStr(alphaID),
			},
		}
	}

	// v1: create group A; v2: create scenario S -> A; v3: create group B; v4: move S -> B.
	revA := applyStep([]httpapi.CrewProposedOperation{mkGroupOp("op_a", "grp_a", "Group A")}, "b4v-apply-a")
	_ = applyStep([]httpapi.CrewProposedOperation{mkScOp("op_s", "sc_s", "Scenario S", "grp_a")}, "b4v-apply-s")
	_ = applyStep([]httpapi.CrewProposedOperation{mkGroupOp("op_b", "grp_b", "Group B")}, "b4v-apply-b")
	revMove := applyStep([]httpapi.CrewProposedOperation{mkScOp("op_move", "sc_s", "Scenario S", "grp_b")}, "b4v-apply-move")

	// v5: undo v1 (soft-delete A) succeeds because S now points to B.
	stUndoA, _, undoABody := env.request(alice, http.MethodPost, base+"revisions/"+revA.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": revMove.CrewStateVersion,
	}, "b4v-undo-a")
	if stUndoA != http.StatusOK {
		t.Fatalf("undo group A after moving S to B must succeed, got status=%d body=%s", stUndoA, undoABody)
	}
	var undoneA httpapi.CrewUndoResponse
	decode(t, undoABody, &undoneA)

	assertMoveUndoBlocked := func(label string, expectedVer int64, undoKey string) {
		t.Helper()
		stOv, _, ovBody := env.request(alice, http.MethodGet, base+"overview", nil, "")
		if stOv != http.StatusOK {
			t.Fatalf("%s overview status=%d body=%s", label, stOv, ovBody)
		}
		var ov httpapi.CrewOverview
		decode(t, ovBody, &ov)
		foundRev := false
		for _, r := range ov.RecentRevisions {
			if r.Id == revMove.Revision.Id {
				foundRev = true
				if r.Undoable || r.UndoBlockedReason == nil || *r.UndoBlockedReason != "later_changes_conflict" {
					t.Fatalf("%s: revMove must project undoable=false / later_changes_conflict, got %+v", label, r)
				}
			}
		}
		if !foundRev {
			t.Fatalf("%s: revMove missing from overview", label)
		}

		stUndoMove, _, undoMoveBody := env.request(alice, http.MethodPost, base+"revisions/"+revMove.Revision.Id+"/undo", map[string]any{
			"expected_crew_version": expectedVer,
		}, undoKey)
		if stUndoMove != http.StatusConflict || !strings.Contains(string(undoMoveBody), "CREW_UNDO_CONFLICT") {
			t.Fatalf("%s: undo move back to soft-deleted A must return 409 CREW_UNDO_CONFLICT, got status=%d body=%s", label, stUndoMove, undoMoveBody)
		}
		var dangling int
		if err := pool.QueryRow(t.Context(), `
			SELECT count(*) FROM crew_scenarios sc
			JOIN crew_groups g ON g.id = sc.group_id
			WHERE sc.tenant_id = $1 AND sc.deleted_at IS NULL AND g.deleted_at IS NOT NULL
		`, acmeTenant).Scan(&dangling); err != nil {
			t.Fatalf("%s dangling join query: %v", label, err)
		}
		if dangling != 0 {
			t.Fatalf("%s: found %d active scenarios pointing to soft-deleted groups", label, dangling)
		}
		var curVer int64
		if err := pool.QueryRow(t.Context(), `SELECT state_version FROM crew_owner_states WHERE tenant_id=$1 AND owner_actor_id='actor_acme_alice'`, acmeTenant).Scan(&curVer); err != nil {
			t.Fatalf("%s state_version query: %v", label, err)
		}
		if curVer != expectedVer {
			t.Fatalf("%s: blocked undo mutated state_version from %d to %d", label, expectedVer, curVer)
		}
	}

	// 1. Undo revMove while A is soft-deleted MUST project can_undo=false and return 409 with zero writes.
	assertMoveUndoBlocked("deleted_A", undoneA.CrewStateVersion, "b4v-undo-move-1")

	// 2. Recreating a NEW group with the SAME group_key "grp_a" (different ID) MUST NOT substitute for soft-deleted A!
	revRecreateA := applyStep([]httpapi.CrewProposedOperation{mkGroupOp("op_a2", "grp_a", "Group A Recreated")}, "b4v-recreate-a")
	assertMoveUndoBlocked("recreated_same_key_A", revRecreateA.CrewStateVersion, "b4v-undo-move-2")

	// 3. Same-revision atomic creation + undo (G3 + S3 in one revision) MUST still undo cleanly.
	revAtomic := applyStep([]httpapi.CrewProposedOperation{
		mkGroupOp("op_g3", "grp_atomic", "Atomic Group"),
		mkScOp("op_s3", "sc_atomic", "Atomic Scenario", "grp_atomic"),
	}, "b4v-atomic")
	stAtomicUndo, _, atomicBody := env.request(alice, http.MethodPost, base+"revisions/"+revAtomic.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": revAtomic.CrewStateVersion,
	}, "b4v-undo-atomic")
	if stAtomicUndo != http.StatusOK {
		t.Fatalf("same-revision atomic undo must succeed, got status=%d body=%s", stAtomicUndo, atomicBody)
	}
	var undoneAtomic httpapi.CrewUndoResponse
	decode(t, atomicBody, &undoneAtomic)

	// 4. Undo scenario first, then undo group (G4 in vA, S4->G4 in vB) MUST still undo cleanly in reverse order.
	revG4 := applyStep([]httpapi.CrewProposedOperation{mkGroupOp("op_g4", "grp_seq", "Seq Group")}, "b4v-apply-g4")
	revS4 := applyStep([]httpapi.CrewProposedOperation{mkScOp("op_s4", "sc_seq", "Seq Scenario", "grp_seq")}, "b4v-apply-s4")
	stUndoS4, _, s4Body := env.request(alice, http.MethodPost, base+"revisions/"+revS4.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": revS4.CrewStateVersion,
	}, "b4v-undo-s4")
	if stUndoS4 != http.StatusOK {
		t.Fatalf("undo S4 first must succeed, got status=%d body=%s", stUndoS4, s4Body)
	}
	var undoneS4 httpapi.CrewUndoResponse
	decode(t, s4Body, &undoneS4)
	stUndoG4, _, g4Body := env.request(alice, http.MethodPost, base+"revisions/"+revG4.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": undoneS4.CrewStateVersion,
	}, "b4v-undo-g4")
	if stUndoG4 != http.StatusOK {
		t.Fatalf("undo G4 after undoing S4 must succeed, got status=%d body=%s", stUndoG4, g4Body)
	}
}

func TestCrewReviewB2Existing_RoleOnlyNeverImplicitlyChangesEntryUnlessOverridden(t *testing.T) {
	allowParallelIntegrationTest(t)

	var alphaID, betaID, gammaID string
	phase := "setup"
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			roleRev := httpapi.CrewRoleReviewer
			modeAsk := httpapi.CrewHandoffAskUserFirst
			switch phase {
			case "setup":
				return crew.DiagnosisDraft{
					Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl, MatterKey: "b2ex_setup",
					Headline: "Create existing scenario", Summary: "Alpha is entry helper.",
					Operations: []httpapi.CrewProposedOperation{{
						OperationId: "op_sc", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Weekly Review",
						BeforeSummary: "None", AfterSummary: "Alpha enters", ImpactScope: "New tasks only",
						EvidenceIds: []string{}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("b2ex_sc"), ScenarioName: ptrStr("Weekly Review"),
							TemplateKind: &tpl, EntryAgentActorId: ptrStr(alphaID),
						},
					}},
					ModelUsed: "controlled-review-model",
				}, nil
			default:
				return crew.DiagnosisDraft{
					Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl, MatterKey: fmt.Sprintf("b2ex_upd_%d", call),
					Headline: "Change entry and add reviewer", Summary: "Optional entry swap plus Gamma reviewer.",
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId: "op_sc_beta", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Weekly Review v2",
							BeforeSummary: "Alpha enters", AfterSummary: "Beta enters", ImpactScope: "New tasks only",
							EvidenceIds: []string{}, Selectable: true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey: ptrStr("b2ex_sc"), ScenarioName: ptrStr("Weekly Review v2"),
								TemplateKind: &tpl, EntryAgentActorId: ptrStr(betaID),
							},
						},
						{
							OperationId: "op_role_gamma", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(gammaID), TargetLabel: "Gamma",
							BeforeSummary: "No role", AfterSummary: "Gamma reviews", ImpactScope: "New tasks only",
							EvidenceIds: []string{}, Selectable: true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey: ptrStr("b2ex_sc"), EntryAgentActorId: ptrStr(betaID),
								RoleKind: &roleRev, Responsibility: ptrStr("Review weekly output"), HandoffMode: &modeAsk,
							},
						},
					},
					ModelUsed: "controlled-review-model",
				}, nil
			}
		},
	}

	env, _ := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)
	alphaID = createTestHelper(t, env, alice, "Alpha", "Entry", "Only test.", "b2ex-a").Actor.ID
	betaID = createTestHelper(t, env, alice, "Beta", "Alt Entry", "Only test.", "b2ex-b").Actor.ID
	gammaID = createTestHelper(t, env, alice, "Gamma", "Reviewer", "Only test.", "b2ex-g").Actor.ID
	base := "/v0/tenants/" + acmeTenant + "/crew/"

	st0, _, b0 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Setup scenario"}, "")
	if st0 != http.StatusOK {
		t.Fatalf("setup diagnose status=%d body=%s", st0, b0)
	}
	var dr0 httpapi.CrewDiagnoseResponse
	decode(t, b0, &dr0)
	stA0, _, a0 := env.request(alice, http.MethodPost, base+"suggestions/"+dr0.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": dr0.CrewStateVersion, "selected_operation_ids": []string{"op_sc"},
	}, "b2ex-apply-setup")
	if stA0 != http.StatusOK {
		t.Fatalf("setup apply status=%d body=%s", stA0, a0)
	}

	// 1. Select ONLY op_role_gamma (even though raw payload carried entry=betaID): dry-run AND apply MUST keep entry=alphaID!
	phase = "update"
	st1, _, b1 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Update scenario"}, "")
	if st1 != http.StatusOK {
		t.Fatalf("update diagnose status=%d body=%s", st1, b1)
	}
	var dr1 httpapi.CrewDiagnoseResponse
	decode(t, b1, &dr1)
	stDryRole, _, dryRoleBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id": dr1.Suggestion.Id, "selected_operation_ids": []string{"op_role_gamma"}, "sample_request": "Weekly review",
	}, "")
	if stDryRole != http.StatusOK {
		t.Fatalf("role-only dry-run status=%d body=%s", stDryRole, dryRoleBody)
	}
	var dryRole httpapi.CrewDryRunResponse
	decode(t, dryRoleBody, &dryRole)
	if len(dryRole.AfterRoute.Steps) == 0 || dryRole.AfterRoute.Steps[0].ActorId == nil || *dryRole.AfterRoute.Steps[0].ActorId != alphaID {
		t.Fatalf("role-only dry-run must keep existing entry Alpha (%s), got steps=%+v", alphaID, dryRole.AfterRoute.Steps)
	}
	stApplyRole, _, applyRoleBody := env.request(alice, http.MethodPost, base+"suggestions/"+dr1.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": dr1.CrewStateVersion, "selected_operation_ids": []string{"op_role_gamma"},
	}, "b2ex-apply-role-only")
	if stApplyRole != http.StatusOK {
		t.Fatalf("role-only apply status=%d body=%s", stApplyRole, applyRoleBody)
	}
	var appliedRole httpapi.CrewApplyResponse
	decode(t, applyRoleBody, &appliedRole)
	if len(appliedRole.Scenarios) != 1 || appliedRole.Scenarios[0].EntryAgentActorId != alphaID {
		t.Fatalf("role-only apply must keep existing entry Alpha (%s), got %+v", alphaID, appliedRole.Scenarios)
	}

	// 2. Selecting BOTH op_sc_beta + op_role_gamma updates entry to Beta.
	st2, _, b2 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Update both"}, "")
	if st2 != http.StatusOK {
		t.Fatalf("second diagnose status=%d body=%s", st2, b2)
	}
	var dr2 httpapi.CrewDiagnoseResponse
	decode(t, b2, &dr2)
	stApplyBoth, _, applyBothBody := env.request(alice, http.MethodPost, base+"suggestions/"+dr2.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": dr2.CrewStateVersion, "selected_operation_ids": []string{"op_sc_beta", "op_role_gamma"},
	}, "b2ex-apply-both")
	if stApplyBoth != http.StatusOK {
		t.Fatalf("both apply status=%d body=%s", stApplyBoth, applyBothBody)
	}
	var appliedBoth httpapi.CrewApplyResponse
	decode(t, applyBothBody, &appliedBoth)
	if len(appliedBoth.Scenarios) != 1 || appliedBoth.Scenarios[0].EntryAgentActorId != betaID {
		t.Fatalf("selecting upsert_scenario + role must update entry to Beta (%s), got %+v", betaID, appliedBoth.Scenarios)
	}

	// 3. Selecting ONLY op_role_gamma WITH explicit user entry_agent_actor_id override updates entry to Gamma!
	st3, _, b3 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Override entry"}, "")
	if st3 != http.StatusOK {
		t.Fatalf("third diagnose status=%d body=%s", st3, b3)
	}
	var dr3 httpapi.CrewDiagnoseResponse
	decode(t, b3, &dr3)
	stApplyOv, _, applyOvBody := env.request(alice, http.MethodPost, base+"suggestions/"+dr3.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  dr3.CrewStateVersion,
		"selected_operation_ids": []string{"op_role_gamma"},
		"operation_overrides": []map[string]any{
			{"operation_id": "op_role_gamma", "entry_agent_actor_id": gammaID},
		},
	}, "b2ex-apply-explicit-ov")
	if stApplyOv != http.StatusOK {
		t.Fatalf("explicit override apply status=%d body=%s", stApplyOv, applyOvBody)
	}
	var appliedOv httpapi.CrewApplyResponse
	decode(t, applyOvBody, &appliedOv)
	if len(appliedOv.Scenarios) != 1 || appliedOv.Scenarios[0].EntryAgentActorId != gammaID {
		t.Fatalf("explicit EntryAgentActorId override must update entry to Gamma (%s), got %+v", gammaID, appliedOv.Scenarios)
	}
}

func TestCrewReviewB5Execution_DirectReportRecipientParticipantAndUndoGuard(t *testing.T) {
	allowParallelIntegrationTest(t)

	var aID, bID, cID string
	mode := "unroled_recipient"
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			roleSpec := httpapi.CrewRoleSpecialist
			roleRev := httpapi.CrewRoleReviewer
			modeAsk := httpapi.CrewHandoffAskUserFirst
			modeDirect := httpapi.CrewHandoffDirectReport
			mkDraft := func(ops []httpapi.CrewProposedOperation) crew.DiagnosisDraft {
				return crew.DiagnosisDraft{
					Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl, MatterKey: fmt.Sprintf("b5exec_%d", call),
					Headline: "Direct report execution check", Summary: "Ensure direct_report recipient is executable.",
					Operations: ops, ModelUsed: "controlled-review-model",
				}
			}
			scOp := httpapi.CrewProposedOperation{
				OperationId: "op_sc", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
				TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Exec Flow",
				BeforeSummary: "None", AfterSummary: "A enters", ImpactScope: "New tasks only",
				EvidenceIds: []string{}, Selectable: true,
				Payload: httpapi.CrewOperationPayload{
					ScenarioKey: ptrStr("b5_exec_flow"), ScenarioName: ptrStr("Exec Flow"),
					TemplateKind: &tpl, EntryAgentActorId: ptrStr(aID),
				},
			}
			roleBDirect := httpapi.CrewProposedOperation{
				OperationId: "op_role_b", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
				TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(bID), TargetLabel: "SenderB",
				BeforeSummary: "None", AfterSummary: "B reports to C", ImpactScope: "New tasks only",
				EvidenceIds: []string{}, Selectable: true,
				Payload: httpapi.CrewOperationPayload{
					ScenarioKey: ptrStr("b5_exec_flow"), RoleKind: &roleSpec, Responsibility: ptrStr("Draft report"),
					HandoffMode: &modeDirect, HandoffToActorId: ptrStr(cID),
				},
			}
			roleC := httpapi.CrewProposedOperation{
				OperationId: "op_role_c", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
				TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(cID), TargetLabel: "SharedName",
				BeforeSummary: "None", AfterSummary: "C receives report", ImpactScope: "New tasks only",
				EvidenceIds: []string{}, Selectable: true,
				Payload: httpapi.CrewOperationPayload{
					ScenarioKey: ptrStr("b5_exec_flow"), RoleKind: &roleRev, Responsibility: ptrStr("Review report"),
					HandoffMode: &modeAsk,
				},
			}
			switch mode {
			case "unroled_recipient":
				return mkDraft([]httpapi.CrewProposedOperation{scOp, roleBDirect}), nil
			case "full_with_c":
				return mkDraft([]httpapi.CrewProposedOperation{scOp, roleBDirect, roleC}), nil
			case "setup_sc_and_c":
				return mkDraft([]httpapi.CrewProposedOperation{scOp, roleC}), nil
			case "add_b_direct":
				return mkDraft([]httpapi.CrewProposedOperation{roleBDirect}), nil
			default: // remove_c_while_b_reports
				return mkDraft([]httpapi.CrewProposedOperation{{
					OperationId: "op_rm_c", Kind: httpapi.CrewOpRemoveScenarioRole, TemplateLens: tpl,
					TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(cID), TargetLabel: "SharedName",
					BeforeSummary: "C holds role", AfterSummary: "Remove C", ImpactScope: "New tasks only",
					EvidenceIds: []string{}, Selectable: true,
					Payload: httpapi.CrewOperationPayload{ScenarioKey: ptrStr("b5_exec_flow")},
				}}), nil
			}
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)
	a := createTestHelper(t, env, alice, "EntryA", "Entry", "Only test.", "b5ex-a")
	b := createTestHelper(t, env, alice, "SenderB", "Sender", "Only test.", "b5ex-b")
	c := createTestHelper(t, env, alice, "SharedName", "Recipient", "Only test.", "b5ex-c")
	aID, bID, cID = a.Actor.ID, b.Actor.ID, c.Actor.ID
	base := "/v0/tenants/" + acmeTenant + "/crew/"

	// 1. Proposal where B direct_reports to unroled non-entry C MUST fail diagnosis (502).
	stBad, _, badBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Setup direct"}, "")
	if stBad != http.StatusBadGateway || !strings.Contains(string(badBody), "CREW_DIAGNOSIS_INVALID_OUTPUT") {
		t.Fatalf("direct_report targeting unroled recipient C must fail diagnosis 502, got status=%d body=%s", stBad, badBody)
	}

	// 2. Proposal including C's role succeeds, but unchecking C's role fails dry-run (400) AND apply (400).
	mode = "full_with_c"
	stFull, _, fullBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Setup direct with C"}, "")
	if stFull != http.StatusOK {
		t.Fatalf("full_with_c diagnose status=%d body=%s", stFull, fullBody)
	}
	var drFull httpapi.CrewDiagnoseResponse
	decode(t, fullBody, &drFull)
	for _, ep := range []struct {
		path string
		body map[string]any
		key  string
	}{
		{base + "dry-run", map[string]any{"suggestion_id": drFull.Suggestion.Id, "selected_operation_ids": []string{"op_sc", "op_role_b"}, "sample_request": "Deliver report"}, ""},
		{base + "suggestions/" + drFull.Suggestion.Id + "/apply", map[string]any{"expected_crew_version": drFull.CrewStateVersion, "selected_operation_ids": []string{"op_sc", "op_role_b"}}, "b5ex-omit-c"},
	} {
		st, _, respBody := env.request(alice, http.MethodPost, ep.path, ep.body, ep.key)
		if st != http.StatusBadRequest {
			t.Fatalf("%s omitting recipient C role must return 400, got status=%d body=%s", ep.path, st, respBody)
		}
	}

	// 3. Apply in two revisions: rev1 creates scenario + C; rev2 adds B direct_report -> C.
	mode = "setup_sc_and_c"
	stS1, _, bS1 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Create sc and C"}, "")
	if stS1 != http.StatusOK {
		t.Fatalf("setup_sc_and_c diagnose status=%d body=%s", stS1, bS1)
	}
	var drS1 httpapi.CrewDiagnoseResponse
	decode(t, bS1, &drS1)
	stA1, _, bA1 := env.request(alice, http.MethodPost, base+"suggestions/"+drS1.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": drS1.CrewStateVersion, "selected_operation_ids": []string{"op_sc", "op_role_c"},
	}, "b5ex-apply-rev1")
	if stA1 != http.StatusOK {
		t.Fatalf("apply rev1 status=%d body=%s", stA1, bA1)
	}
	var ar1 httpapi.CrewApplyResponse
	decode(t, bA1, &ar1)

	mode = "add_b_direct"
	stS2, _, bS2 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Add B direct report to C"}, "")
	if stS2 != http.StatusOK {
		t.Fatalf("add_b_direct diagnose status=%d body=%s", stS2, bS2)
	}
	var drS2 httpapi.CrewDiagnoseResponse
	decode(t, bS2, &drS2)
	stA2, _, bA2 := env.request(alice, http.MethodPost, base+"suggestions/"+drS2.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": drS2.CrewStateVersion, "selected_operation_ids": []string{"op_role_b"},
	}, "b5ex-apply-rev2")
	if stA2 != http.StatusOK {
		t.Fatalf("apply rev2 status=%d body=%s", stA2, bA2)
	}
	var ar2 httpapi.CrewApplyResponse
	decode(t, bA2, &ar2)
	scenarioID := ar2.Scenarios[0].Id

	// 4. Both AnotherMe AND sender B can now dispatch direct reports to C with crew_scenario_id (200), without widening permissions!
	amMgmtID, amRoomID := lookupAnotherMeMgmtAndRoom(t, pool)
	bDirectRoom := requestDirectRoom(alice, env.server.URL, bID)
	if bDirectRoom.status != http.StatusOK && bDirectRoom.status != http.StatusCreated {
		t.Fatalf("open SenderB direct room status=%d", bDirectRoom.status)
	}
	creds := agentcredential.New(pool)
	amCred, err := creds.IssueManaged(t.Context(), amMgmtID, "b5ex anotherme cli")
	if err != nil {
		t.Fatalf("issue AnotherMe token: %v", err)
	}
	bCred, err := creds.IssueManaged(t.Context(), b.AgentManagementID, "b5ex senderb cli")
	if err != nil {
		t.Fatalf("issue SenderB token: %v", err)
	}
	for i, tc := range []struct {
		label  string
		token  string
		roomID string
	}{
		{"anotherme", amCred.AccessToken, amRoomID},
		{"sender_b", bCred.AccessToken, bDirectRoom.roomID},
	} {
		cli := agentCommandCaller{t: t, env: env, token: tc.token}.in("room", tc.roomID)
		stDisp, dispBody := cli.post("agents/dispatch", map[string]any{
			"agent_id":         cID,
			"crew_scenario_id": scenarioID,
			"mode":             "direct",
			"content":          "Bounded deliverable for review " + tc.label,
			"invocation_id":    agentInvocation(fmt.Sprintf("b5ex-direct-%d", i)),
		})
		if stDisp != http.StatusOK || !strings.Contains(string(dispBody), "message_id") {
			t.Fatalf("%s direct dispatch to roled recipient C must succeed 200 with message_id, got status=%d body=%s", tc.label, stDisp, dispBody)
		}
	}

	// 5. Removing C's role while B still direct_reports to C MUST fail (502 at diagnose),
	//    and undoing rev1 (which created C) while rev2 is active MUST fail (409 CREW_UNDO_CONFLICT).
	mode = "remove_c_while_b_reports"
	stRm, _, rmBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Remove C"}, "")
	if stRm != http.StatusBadGateway || !strings.Contains(string(rmBody), "CREW_DIAGNOSIS_INVALID_OUTPUT") {
		t.Fatalf("removing recipient C while B direct_reports to C must fail closed 502, got status=%d body=%s", stRm, rmBody)
	}
	stUndo1, _, undo1Body := env.request(alice, http.MethodPost, base+"revisions/"+ar1.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": ar2.CrewStateVersion,
	}, "b5ex-undo-rev1-blocked")
	if stUndo1 != http.StatusConflict || !strings.Contains(string(undo1Body), "CREW_UNDO_CONFLICT") {
		t.Fatalf("undoing rev1 while rev2 direct_report depends on C must return 409, got status=%d body=%s", stUndo1, undo1Body)
	}
}

func TestCrewReviewSelfHandoff_AskUserFirstSelfHandoffRejectedAcrossDiagnoseDryRunAndApply(t *testing.T) {
	allowParallelIntegrationTest(t)

	var calID, planID string
	mode := "self_handoff_ask"
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			fam := httpapi.CrewLifeWheelAreaFamily
			tpl := httpapi.CrewEffectiveTemplateLifeWheel
			roleCoord := httpapi.CrewRoleCoordinator
			modeAsk := httpapi.CrewHandoffAskUserFirst
			scOp := httpapi.CrewProposedOperation{
				OperationId: "op_1", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
				TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Family flow",
				BeforeSummary: "Manual", AfterSummary: "Planner enters", ImpactScope: "Family only",
				EvidenceIds: []string{}, Selectable: true,
				Payload: httpapi.CrewOperationPayload{
					ScenarioKey: ptrStr("fam_self_ho"), ScenarioName: ptrStr("Family flow"),
					TemplateKind: &tpl, FocusArea: &fam, EntryAgentActorId: ptrStr(planID),
				},
			}
			rolePayload := httpapi.CrewOperationPayload{
				ScenarioKey: ptrStr("fam_self_ho"), FocusArea: &fam,
				RoleKind: &roleCoord, Responsibility: ptrStr("Confirm family calendar dates"),
				HandoffMode: &modeAsk,
			}
			if mode == "self_handoff_ask" {
				rolePayload.HandoffToActorId = ptrStr(calID)
			}
			roleOp := httpapi.CrewProposedOperation{
				OperationId: "op_2", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
				TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(calID), TargetLabel: "Family calendar",
				BeforeSummary: "None", AfterSummary: "Calendar confirms dates", ImpactScope: "Family only",
				EvidenceIds: []string{}, Selectable: true, Payload: rolePayload,
			}
			return crew.DiagnosisDraft{
				Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl, MatterKey: fmt.Sprintf("self_ho_%d", call),
				Headline: "Organize family calendar handoff", Summary: "Avoid self-handoff loops.",
				Operations: []httpapi.CrewProposedOperation{scOp, roleOp}, ModelUsed: "controlled-review-model",
			}, nil
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)
	calID = createTestHelper(t, env, alice, "Family calendar", "Schedules", "Only test.", "sh-cal").Actor.ID
	planID = createTestHelper(t, env, alice, "Weekend planner", "Outings", "Only test.", "sh-plan").Actor.ID
	base := "/v0/tenants/" + acmeTenant + "/crew/"

	// 1. Model draft with ask_user_first self-handoff (cal -> cal) MUST fail closed 502 with 0 persisted rows.
	stBad, _, badBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{
		"template_lens": "life_wheel", "focus_areas": []string{"family"}, "focus_prompt": "Organize family calendar",
	}, "")
	if stBad != http.StatusBadGateway || !strings.Contains(string(badBody), "CREW_DIAGNOSIS_INVALID_OUTPUT") {
		t.Fatalf("ask_user_first self-handoff draft must fail 502, got status=%d body=%s", stBad, badBody)
	}
	if n := countRows(t, env, `SELECT count(*) FROM crew_suggestions WHERE tenant_id=$1`, acmeTenant); n != 0 {
		t.Fatalf("rejected self-handoff draft must persist 0 suggestions, got %d", n)
	}

	// 2. Valid ask_user_first with NO handoff_to_actor_id succeeds at diagnose (200),
	//    but overriding handoff_to_actor_id to self (cal -> cal) MUST fail 400 in BOTH dry-run AND apply!
	mode = "valid_no_recipient"
	stOk, _, okBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{
		"template_lens": "life_wheel", "focus_areas": []string{"family"}, "focus_prompt": "Organize family calendar",
	}, "")
	if stOk != http.StatusOK {
		t.Fatalf("valid ask_user_first without recipient must succeed 200, got status=%d body=%s", stOk, okBody)
	}
	var dr httpapi.CrewDiagnoseResponse
	decode(t, okBody, &dr)

	selfOv := []map[string]any{{"operation_id": "op_2", "handoff_to_actor_id": calID}}
	stDryBad, _, dryBadBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id": dr.Suggestion.Id, "selected_operation_ids": []string{"op_1", "op_2"},
		"operation_overrides": selfOv, "focus_areas": []string{"family"}, "sample_request": "Plan Sunday",
	}, "")
	if stDryBad != http.StatusBadRequest {
		t.Fatalf("dry-run overriding ask_user_first to self-handoff must return 400, got status=%d body=%s", stDryBad, dryBadBody)
	}
	stApplyBad, _, applyBadBody := env.request(alice, http.MethodPost, base+"suggestions/"+dr.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": dr.CrewStateVersion, "selected_operation_ids": []string{"op_1", "op_2"},
		"operation_overrides": selfOv,
	}, "sh-apply-bad")
	if stApplyBad != http.StatusBadRequest {
		t.Fatalf("apply overriding ask_user_first to self-handoff must return 400, got status=%d body=%s", stApplyBad, applyBadBody)
	}

	// 3. Normal ask_user_first without handoff_to_actor_id rehearses (200) and applies (200) cleanly with 0 self-handoff rows.
	stDryOk, _, dryOkBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id": dr.Suggestion.Id, "selected_operation_ids": []string{"op_1", "op_2"},
		"focus_areas": []string{"family"}, "sample_request": "Plan Sunday",
	}, "")
	if stDryOk != http.StatusOK {
		t.Fatalf("valid ask_user_first dry-run status=%d body=%s", stDryOk, dryOkBody)
	}
	stApplyOk, _, applyOkBody := env.request(alice, http.MethodPost, base+"suggestions/"+dr.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": dr.CrewStateVersion, "selected_operation_ids": []string{"op_1", "op_2"},
	}, "sh-apply-ok")
	if stApplyOk != http.StatusOK {
		t.Fatalf("valid ask_user_first apply status=%d body=%s", stApplyOk, applyOkBody)
	}
	var selfRows int
	if err := pool.QueryRow(t.Context(), `
		SELECT count(*) FROM crew_scenario_roles
		WHERE tenant_id=$1 AND handoff_to_actor_id = agent_actor_id
	`, acmeTenant).Scan(&selfRows); err != nil {
		t.Fatalf("query self handoff rows: %v", err)
	}
	if selfRows != 0 {
		t.Fatalf("expected 0 self-handoff rows in DB, got %d", selfRows)
	}
}

func TestCrewReviewDuplicateTargets_RejectsDuplicateUpsertAndProtectsHistoricalOverrides(t *testing.T) {
	allowParallelIntegrationTest(t)

	var calID, planID string
	diag := &scriptedCrewDiagnoser{
		handler: func(_ int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			fam := httpapi.CrewLifeWheelAreaFamily
			tpl := httpapi.CrewEffectiveTemplateLifeWheel
			slot := httpapi.CrewGroupSlotScenarioEntry
			roleCoord := httpapi.CrewRoleCoordinator
			modeAsk := httpapi.CrewHandoffAskUserFirst
			return crew.DiagnosisDraft{
				Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl, MatterKey: "dup_sc_spark",
				Headline: "Organize family handoff flow", Summary: "Duplicate upsert_scenario must fail.",
				Operations: []httpapi.CrewProposedOperation{
					{
						OperationId: "op_1", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Family handoff flow",
						BeforeSummary: "Manual", AfterSummary: "Planner leads", ImpactScope: "Family only",
						EvidenceIds: []string{}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("family_handoff_flow"), ScenarioName: ptrStr("Family handoff flow"),
							TemplateKind: &tpl, FocusArea: &fam, GroupKey: ptrStr("family_handoff_grp"), EntryAgentActorId: ptrStr(planID),
						},
					},
					{
						OperationId: "op_2", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(planID), TargetLabel: "Weekend planner",
						BeforeSummary: "None", AfterSummary: "Planner coordinates", ImpactScope: "Family only",
						EvidenceIds: []string{}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("family_handoff_flow"), FocusArea: &fam,
							RoleKind: &roleCoord, Responsibility: ptrStr("Own family flow"), HandoffMode: &modeAsk,
						},
					},
					{
						OperationId: "op_3", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: "Family group",
						BeforeSummary: "None", AfterSummary: "Create family group", ImpactScope: "Family only",
						EvidenceIds: []string{}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey: ptrStr("family_handoff_grp"), GroupName: ptrStr("Family group"),
							PurposeSlot: &slot, TemplateKind: &tpl, FocusArea: &fam,
						},
					},
					{
						OperationId: "op_4", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Family handoff flow",
						BeforeSummary: "Manual", AfterSummary: "Duplicate scenario upsert", ImpactScope: "Family only",
						EvidenceIds: []string{}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("family_handoff_flow"), ScenarioName: ptrStr("Family handoff flow"),
							TemplateKind: &tpl, FocusArea: &fam, GroupKey: ptrStr("family_handoff_grp"), EntryAgentActorId: ptrStr(planID),
						},
					},
				},
				ModelUsed: "controlled-review-model",
			}, nil
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)
	calID = createTestHelper(t, env, alice, "Family calendar", "Schedules", "Only test.", "dup-cal").Actor.ID
	planID = createTestHelper(t, env, alice, "Weekend planner", "Outings", "Only test.", "dup-plan").Actor.ID
	base := "/v0/tenants/" + acmeTenant + "/crew/"

	// 1. Diagnose MUST reject duplicate upsert_scenario for family_handoff_flow (502, 0 suggestions saved).
	stBad, _, badBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{
		"template_lens": "life_wheel", "focus_areas": []string{"family"}, "focus_prompt": "Organize family flow",
	}, "")
	if stBad != http.StatusBadGateway || !strings.Contains(string(badBody), "CREW_DIAGNOSIS_INVALID_OUTPUT") {
		t.Fatalf("duplicate upsert_scenario must fail diagnosis 502, got status=%d body=%s", stBad, badBody)
	}
	if n := countRows(t, env, `SELECT count(*) FROM crew_suggestions WHERE tenant_id=$1`, acmeTenant); n != 0 {
		t.Fatalf("rejected duplicate upsert_scenario must persist 0 suggestions, got %d", n)
	}

	// 2. Historical suggestion already in DB with duplicate op_1 & op_4:
	//    selecting BOTH (even with explicit entry override on op_1) MUST fail 400 in BOTH dry-run AND apply;
	//    selecting ONLY op_1 + op_2 + op_3 with entry override to calID MUST succeed (200) and persist calID!
	rawPayload := fmt.Sprintf(`{
		"headline":"Historical duplicate proposal",
		"summary":"Contains op_1 and op_4 for same scenario",
		"facts":[],
		"bottlenecks":[],
		"operations":[
			{"operation_id":"op_1","kind":"upsert_scenario","template_lens":"life_wheel","target_kind":"scenario","target_label":"Family handoff flow","before_summary":"Manual","after_summary":"Planner enters","impact_scope":"Family only","evidence_ids":[],"selectable":true,"payload":{"focus_area":"family","scenario_key":"family_handoff_flow","scenario_name":"Family handoff flow","template_kind":"life_wheel","group_key":"family_handoff_grp","entry_agent_actor_id":%q}},
			{"operation_id":"op_2","kind":"set_scenario_role","template_lens":"life_wheel","target_kind":"helper","target_actor_id":%q,"target_label":"Weekend planner","before_summary":"None","after_summary":"Planner coordinates","impact_scope":"Family only","evidence_ids":[],"selectable":true,"payload":{"focus_area":"family","scenario_key":"family_handoff_flow","role_kind":"coordinator","responsibility":"Own family flow","handoff_mode":"ask_user_first"}},
			{"operation_id":"op_3","kind":"upsert_group","template_lens":"life_wheel","target_kind":"group","target_label":"Family group","before_summary":"None","after_summary":"Create family group","impact_scope":"Family only","evidence_ids":[],"selectable":true,"payload":{"focus_area":"family","group_key":"family_handoff_grp","group_name":"Family group","purpose_slot":"scenario_entry","template_kind":"life_wheel"}},
			{"operation_id":"op_4","kind":"upsert_scenario","template_lens":"life_wheel","target_kind":"scenario","target_label":"Family handoff flow","before_summary":"Manual","after_summary":"Duplicate upsert","impact_scope":"Family only","evidence_ids":[],"selectable":true,"payload":{"focus_area":"family","scenario_key":"family_handoff_flow","scenario_name":"Family handoff flow","template_kind":"life_wheel","group_key":"family_handoff_grp","entry_agent_actor_id":%q}}
		],
		"out_of_scope_followups":[],
		"evidence_snapshot":[]
	}`, planID, planID, planID)
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO crew_owner_states (tenant_id, owner_actor_id, state_version)
		VALUES ($1, 'actor_acme_alice', 1)
		ON CONFLICT (tenant_id, owner_actor_id) DO NOTHING
	`, acmeTenant); err != nil {
		t.Fatalf("seed owner state: %v", err)
	}
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO crew_suggestions (
			id, tenant_id, owner_actor_id, origin, status, verdict, template_lens, recommended_template,
			focus_areas, matter_key, evidence_fingerprint, base_crew_version, model_used, payload_json, expires_at
		) VALUES (
			'csug_hist_dup', $1, 'actor_acme_alice', 'manual', 'proposed', 'propose', 'life_wheel', 'life_wheel',
			ARRAY['family'], 'hist_dup_matter', 'fp_hist_dup', 1, 'historical-model', $2::jsonb, NOW() + INTERVAL '24 hours'
		)
	`, acmeTenant, rawPayload); err != nil {
		t.Fatalf("seed historical duplicate suggestion: %v", err)
	}

	ovCal := []map[string]any{{"operation_id": "op_1", "entry_agent_actor_id": calID}}
	stConflictDry, _, conflictDryBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id":          "csug_hist_dup",
		"selected_operation_ids": []string{"op_1", "op_2", "op_3", "op_4"},
		"operation_overrides":    ovCal,
		"focus_areas":            []string{"family"},
		"sample_request":         "Plan Sunday",
	}, "")
	if stConflictDry != http.StatusBadRequest {
		t.Fatalf("dry-run selecting both conflicting upsert_scenario ops must return 400, got status=%d body=%s", stConflictDry, conflictDryBody)
	}
	stConflictApply, _, conflictApplyBody := env.request(alice, http.MethodPost, base+"suggestions/csug_hist_dup/apply", map[string]any{
		"expected_crew_version":  1,
		"selected_operation_ids": []string{"op_1", "op_2", "op_3", "op_4"},
		"operation_overrides":    ovCal,
	}, "dup-hist-conflict")
	if stConflictApply != http.StatusBadRequest {
		t.Fatalf("apply selecting both conflicting upsert_scenario ops must return 400, got status=%d body=%s", stConflictApply, conflictApplyBody)
	}

	// Single selection (op_1 + op_2 + op_3, omitting duplicate op_4) succeeds and preserves calID override!
	stSingleDry, _, singleDryBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id":          "csug_hist_dup",
		"selected_operation_ids": []string{"op_1", "op_2", "op_3"},
		"operation_overrides":    ovCal,
		"focus_areas":            []string{"family"},
		"sample_request":         "Plan Sunday",
	}, "")
	if stSingleDry != http.StatusOK {
		t.Fatalf("single-selection dry-run must succeed 200, got status=%d body=%s", stSingleDry, singleDryBody)
	}
	var drySingle httpapi.CrewDryRunResponse
	decode(t, singleDryBody, &drySingle)
	if len(drySingle.AfterRoute.Steps) < 2 || drySingle.AfterRoute.Steps[1].ActorId == nil || *drySingle.AfterRoute.Steps[1].ActorId != calID {
		t.Fatalf("single-selection dry-run must preserve overridden entry calID (%s), got steps=%+v", calID, drySingle.AfterRoute.Steps)
	}

	stSingleApply, _, singleApplyBody := env.request(alice, http.MethodPost, base+"suggestions/csug_hist_dup/apply", map[string]any{
		"expected_crew_version":  1,
		"selected_operation_ids": []string{"op_1", "op_2", "op_3"},
		"operation_overrides":    ovCal,
	}, "dup-hist-single")
	if stSingleApply != http.StatusOK {
		t.Fatalf("single-selection apply must succeed 200, got status=%d body=%s", stSingleApply, singleApplyBody)
	}
	var appliedSingle httpapi.CrewApplyResponse
	decode(t, singleApplyBody, &appliedSingle)
	if len(appliedSingle.Scenarios) != 1 || appliedSingle.Scenarios[0].EntryAgentActorId != calID {
		t.Fatalf("single-selection apply must persist overridden entry calID (%s), got %+v", calID, appliedSingle.Scenarios)
	}
}
