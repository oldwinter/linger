package integration_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestCrewReviewB1_SnoozedOldSuggestionCannotOverwriteNewerState(t *testing.T) {
	allowParallelIntegrationTest(t)

	groupName := "Old"
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			slot := httpapi.CrewGroupSlotOngoingHelp
			name := groupName
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           fmt.Sprintf("b1_matter_%d", call),
				Headline:            "Organize group as " + name,
				Summary:             "Set group display name to " + name,
				Operations: []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_grp",
						Kind:          httpapi.CrewOpUpsertGroup,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetGroup,
						TargetLabel:   name,
						BeforeSummary: "Current group",
						AfterSummary:  "Group named " + name,
						ImpactScope:   "Grouping only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey:     ptrStr("b1_grp"),
							GroupName:    ptrStr(name),
							TemplateKind: &tpl,
							PurposeSlot:  &slot,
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
	_ = createTestHelper(t, env, alice, "Alpha", "Helps organize work", "Only test.", "b1-alpha")

	// 1. Diagnose A ("Old") at v1 and snooze it.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"focus_prompt": "Organize my group as Old",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("diagnose A status=%d body=%s", status, body)
	}
	var diagA httpapi.CrewDiagnoseResponse
	decode(t, body, &diagA)

	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagA.Suggestion.Id+"/action", map[string]any{
		"action":       "snooze",
		"snooze_hours": 24,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("snooze A status=%d body=%s", status, body)
	}

	// 2. Diagnose B ("New") at v1 and apply it -> advances crew version to v2.
	groupName = "New"
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"focus_prompt": "Organize my group as New",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("diagnose B status=%d body=%s", status, body)
	}
	var diagB httpapi.CrewDiagnoseResponse
	decode(t, body, &diagB)

	applyBReq := map[string]any{
		"expected_crew_version":  diagB.CrewStateVersion,
		"selected_operation_ids": []string{"op_grp"},
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagB.Suggestion.Id+"/apply", applyBReq, "b1-apply-b")
	if status != http.StatusOK {
		t.Fatalf("apply B status=%d body=%s", status, body)
	}
	var applyB httpapi.CrewApplyResponse
	decode(t, body, &applyB)
	if applyB.CrewStateVersion != 2 {
		t.Fatalf("expected version 2 after apply B, got %d", applyB.CrewStateVersion)
	}

	// 3. Dry-run stale snoozed suggestion A MUST fail with 409 CREW_SUGGESTION_STALE.
	stDry, _, dryBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Test stale suggestion A",
		"suggestion_id":          diagA.Suggestion.Id,
		"selected_operation_ids": []string{"op_grp"},
	}, "")
	if stDry != http.StatusConflict || !strings.Contains(string(dryBody), "CREW_SUGGESTION_STALE") {
		t.Fatalf("dry-run of stale snoozed suggestion A must return 409 CREW_SUGGESTION_STALE, got status=%d body=%s", stDry, dryBody)
	}

	// 4. Reopen stale snoozed suggestion A MUST fail with 409 CREW_SUGGESTION_STALE.
	stReopen, _, reopenBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagA.Suggestion.Id+"/action", map[string]any{
		"action": "reopen",
	}, "")
	if stReopen != http.StatusConflict || !strings.Contains(string(reopenBody), "CREW_SUGGESTION_STALE") {
		t.Fatalf("reopen of stale snoozed suggestion A must return 409 CREW_SUGGESTION_STALE, got status=%d body=%s", stReopen, reopenBody)
	}

	// 5. Applying stale snoozed suggestion A at current version 2 with new key MUST fail 409 CREW_SUGGESTION_STALE.
	stApplyA, _, applyABody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagA.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  applyB.CrewStateVersion,
		"selected_operation_ids": []string{"op_grp"},
	}, "b1-apply-stale-a")
	if stApplyA != http.StatusConflict || !strings.Contains(string(applyABody), "CREW_SUGGESTION_STALE") {
		t.Fatalf("applying stale snoozed suggestion A must return 409 CREW_SUGGESTION_STALE, got status=%d body=%s", stApplyA, applyABody)
	}

	// 6. Live DB state must still be "New" at version 2 with only 1 revision.
	var liveName string
	var liveVersion int64
	var revCount int
	if err := pool.QueryRow(t.Context(), `
		SELECT g.name, s.state_version, (SELECT count(*) FROM crew_revisions WHERE tenant_id=$1)
		FROM crew_groups g
		JOIN crew_owner_states s ON s.tenant_id = g.tenant_id AND s.owner_actor_id = g.owner_actor_id
		WHERE g.tenant_id = $1 AND g.group_key = 'b1_grp' AND g.deleted_at IS NULL
	`, acmeTenant).Scan(&liveName, &liveVersion, &revCount); err != nil {
		t.Fatalf("query live state: %v", err)
	}
	if liveName != "New" || liveVersion != 2 || revCount != 1 {
		t.Fatalf("stale apply mutated state: name=%q version=%d revisions=%d", liveName, liveVersion, revCount)
	}

	// 7. Replaying B with its original idempotency key still returns 200 + Idempotent-Replay: true!
	stReplay, hdrReplay, replayBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagB.Suggestion.Id+"/apply", applyBReq, "b1-apply-b")
	if stReplay != http.StatusOK || hdrReplay.Get("Idempotent-Replay") != "true" {
		t.Fatalf("original key replay of B must succeed with Idempotent-Replay=true, got status=%d hdr=%q body=%s", stReplay, hdrReplay.Get("Idempotent-Replay"), replayBody)
	}
}

func TestCrewReviewB2_ChildOperationsRequireParentExistOrSelected(t *testing.T) {
	allowParallelIntegrationTest(t)

	var alphaID, betaID string
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			slot := httpapi.CrewGroupSlotOngoingHelp
			role := httpapi.CrewRoleSpecialist
			modeAsk := httpapi.CrewHandoffAskUserFirst
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           fmt.Sprintf("b2_matter_%d", call),
				Headline:            "Create group and scenario with member and role",
				Summary:             "Set up group g2 and scenario sc2 with Beta entry and Alpha role.",
				Operations: []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_create_g2",
						Kind:          httpapi.CrewOpUpsertGroup,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetGroup,
						TargetLabel:   "Group Two",
						BeforeSummary: "No group",
						AfterSummary:  "Create Group Two",
						ImpactScope:   "Grouping only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey:     ptrStr("g2"),
							GroupName:    ptrStr("Group Two"),
							TemplateKind: &tpl,
							PurposeSlot:  &slot,
						},
					},
					{
						OperationId:   "op_assign_alpha",
						Kind:          httpapi.CrewOpAssignGroupMember,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetHelper,
						TargetActorId: ptrStr(alphaID),
						TargetLabel:   "Alpha",
						BeforeSummary: "Not in g2",
						AfterSummary:  "Add Alpha to Group Two",
						ImpactScope:   "Grouping only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey: ptrStr("g2"),
						},
					},
					{
						OperationId:   "op_create_sc2",
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   "Scenario Two",
						BeforeSummary: "No scenario",
						AfterSummary:  "Create Scenario Two with Beta as entry",
						ImpactScope:   "New tasks only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr("sc2"),
							ScenarioName:      ptrStr("Scenario Two"),
							TemplateKind:      &tpl,
							GroupKey:          ptrStr("g2"),
							EntryAgentActorId: ptrStr(betaID),
						},
					},
					{
						OperationId:   "op_role_alpha",
						Kind:          httpapi.CrewOpSetScenarioRole,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetHelper,
						TargetActorId: ptrStr(alphaID),
						TargetLabel:   "Alpha",
						BeforeSummary: "No role",
						AfterSummary:  "Alpha reviews deliverables",
						ImpactScope:   "New tasks only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:    ptrStr("sc2"),
							RoleKind:       &role,
							Responsibility: ptrStr("Review deliverables before handoff"),
							HandoffMode:    &modeAsk,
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
	alpha := createTestHelper(t, env, alice, "Alpha", "Reviewer", "Only test.", "b2-alpha")
	beta := createTestHelper(t, env, alice, "Beta", "Entry lead", "Only test.", "b2-beta")
	alphaID, betaID = alpha.Actor.ID, beta.Actor.ID

	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"focus_prompt": "Create group g2 and scenario sc2",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("diagnose status=%d body=%s", status, body)
	}
	var diagResp httpapi.CrewDiagnoseResponse
	decode(t, body, &diagResp)

	// 1. Selecting only child ops while parent creates are unchecked MUST fail 400 in BOTH dry-run and apply!
	for _, subset := range []struct {
		name     string
		ids      []string
		wantHint string
		idemKey  string
	}{
		{name: "both_children_only", ids: []string{"op_assign_alpha", "op_role_alpha"}, wantHint: "op_create_g2", idemKey: "b2-apply-both"},
		{name: "member_only", ids: []string{"op_assign_alpha"}, wantHint: "op_create_g2", idemKey: "b2-apply-mem"},
		{name: "role_only", ids: []string{"op_role_alpha"}, wantHint: "op_create_sc2", idemKey: "b2-apply-role"},
	} {
		stDry, _, dryBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
			"sample_request":         "Run scenario",
			"suggestion_id":          diagResp.Suggestion.Id,
			"selected_operation_ids": subset.ids,
		}, "")
		if stDry != http.StatusBadRequest || !strings.Contains(string(dryBody), subset.wantHint) {
			t.Fatalf("%s dry-run must return 400 naming %s, got status=%d body=%s", subset.name, subset.wantHint, stDry, dryBody)
		}
		stApply, _, applyBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagResp.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version":  diagResp.CrewStateVersion,
			"selected_operation_ids": subset.ids,
		}, subset.idemKey)
		if stApply != http.StatusBadRequest || !strings.Contains(string(applyBody), subset.wantHint) {
			t.Fatalf("%s apply must return 400 naming %s, got status=%d body=%s", subset.name, subset.wantHint, stApply, applyBody)
		}
	}

	if countRows(t, env, `SELECT count(*) FROM crew_groups WHERE tenant_id=$1 AND deleted_at IS NULL`, acmeTenant) != 0 ||
		countRows(t, env, `SELECT count(*) FROM crew_scenarios WHERE tenant_id=$1 AND deleted_at IS NULL`, acmeTenant) != 0 {
		t.Fatal("rejected child-only apply must not implicitly create any group or scenario")
	}

	// 2. Create parent objects cleanly first (without children), then verify child-only selection on EXISTING parents succeeds!
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagResp.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diagResp.CrewStateVersion,
		"selected_operation_ids": []string{"op_create_g2", "op_create_sc2"},
	}, "b2-parents-only")
	if status != http.StatusOK {
		t.Fatalf("apply parents only status=%d body=%s", status, body)
	}
	var parentsApplied httpapi.CrewApplyResponse
	decode(t, body, &parentsApplied)

	// Re-diagnose at v2 so suggestion is fresh, then select ONLY child ops on existing parents!
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"focus_prompt": "Add Alpha to existing group g2 and scenario sc2",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("diagnose v2 status=%d body=%s", status, body)
	}
	var diagV2 httpapi.CrewDiagnoseResponse
	decode(t, body, &diagV2)

	stDry, _, dryBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Run existing scenario",
		"suggestion_id":          diagV2.Suggestion.Id,
		"selected_operation_ids": []string{"op_assign_alpha", "op_role_alpha"},
	}, "")
	if stDry != http.StatusOK {
		t.Fatalf("dry-run child ops on existing parents failed: status=%d body=%s", stDry, dryBody)
	}
	var dryExisting httpapi.CrewDryRunResponse
	decode(t, dryBody, &dryExisting)
	if dryExisting.AfterRoute.Mode != httpapi.CrewRouteModeCrewScenario || len(dryExisting.AfterRoute.Steps) < 2 {
		t.Fatalf("unexpected dry-run for existing parents: %+v", dryExisting.AfterRoute)
	}

	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagV2.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diagV2.CrewStateVersion,
		"selected_operation_ids": []string{"op_assign_alpha", "op_role_alpha"},
	}, "b2-children-on-existing")
	if status != http.StatusOK {
		t.Fatalf("apply child ops on existing parents failed: status=%d body=%s", status, body)
	}
	var childApplied httpapi.CrewApplyResponse
	decode(t, body, &childApplied)
	if len(childApplied.Groups) != 1 || len(childApplied.Groups[0].MemberActorIds) != 1 || childApplied.Groups[0].MemberActorIds[0] != alphaID {
		t.Fatalf("expected Alpha added to existing Group Two, got %+v", childApplied.Groups)
	}
	if len(childApplied.Scenarios) != 1 || childApplied.Scenarios[0].EntryAgentActorId != betaID || len(childApplied.Scenarios[0].Roles) != 1 {
		t.Fatalf("expected existing Scenario Two entry preserved as Beta with Alpha role, got %+v", childApplied.Scenarios)
	}
	var dbEntry string
	if err := pool.QueryRow(t.Context(), `SELECT entry_agent_actor_id FROM crew_scenarios WHERE tenant_id=$1 AND scenario_key='sc2' AND deleted_at IS NULL`, acmeTenant).Scan(&dbEntry); err != nil {
		t.Fatal(err)
	}
	if dbEntry != betaID {
		t.Fatalf("expected persisted entry Beta (%s), got %s", betaID, dbEntry)
	}
}

func TestCrewReviewB3_FocusAreasRejectUntaggedExistingObjectsAndMatchPreview(t *testing.T) {
	allowParallelIntegrationTest(t)

	var alphaID, betaID string
	diagMode := "seed_untagged"
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			tplPanel := httpapi.CrewEffectiveTemplateExpertPanel
			tplMixed := httpapi.CrewEffectiveTemplateMixed
			slot := httpapi.CrewGroupSlotOngoingHelp
			fam := httpapi.CrewLifeWheelAreaFamily
			switch diagMode {
			case "seed_untagged":
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tplPanel,
					MatterKey:           "b3_seed_untagged",
					Headline:            "Create untagged Expert Panel group and scenario",
					Summary:             "General expert panel without a life_wheel focus_area.",
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId:   "op_panel_grp",
							Kind:          httpapi.CrewOpUpsertGroup,
							TemplateLens:  tplPanel,
							TargetKind:    httpapi.CrewOpTargetGroup,
							TargetLabel:   "Experts",
							BeforeSummary: "No group",
							AfterSummary:  "Create untagged Experts group",
							ImpactScope:   "Grouping only",
							EvidenceIds:   []string{},
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								GroupKey:     ptrStr("experts_panel"),
								GroupName:    ptrStr("Experts"),
								TemplateKind: &tplPanel,
								PurposeSlot:  &slot,
							},
						},
						{
							OperationId:   "op_panel_scn",
							Kind:          httpapi.CrewOpUpsertScenario,
							TemplateLens:  tplPanel,
							TargetKind:    httpapi.CrewOpTargetScenario,
							TargetLabel:   "Expert Flow",
							BeforeSummary: "No scenario",
							AfterSummary:  "Create untagged Expert Flow",
							ImpactScope:   "New tasks only",
							EvidenceIds:   []string{},
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey:       ptrStr("experts_flow"),
								ScenarioName:      ptrStr("Expert Flow"),
								TemplateKind:      &tplPanel,
								GroupKey:          ptrStr("experts_panel"),
								EntryAgentActorId: ptrStr(betaID),
							},
						},
					},
					ModelUsed: "controlled-review-model",
				}, nil
			case "mutate_untagged_group":
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tplMixed,
					MatterKey:           fmt.Sprintf("b3_bad_grp_%d", call),
					Headline:            "Sneak Alpha into untagged expert group",
					Summary:             "Should be rejected while scoped to family.",
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId:   "op_sneak_mem",
							Kind:          httpapi.CrewOpAssignGroupMember,
							TemplateLens:  tplMixed,
							TargetKind:    httpapi.CrewOpTargetHelper,
							TargetActorId: ptrStr(alphaID),
							TargetLabel:   "Alpha",
							BeforeSummary: "Not in Experts",
							AfterSummary:  "Add Alpha to Experts",
							ImpactScope:   "Family scope",
							EvidenceIds:   []string{},
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								GroupKey:  ptrStr("experts_panel"),
								FocusArea: &fam,
							},
						},
					},
					ModelUsed: "controlled-review-model",
				}, nil
			case "mutate_untagged_scenario":
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tplMixed,
					MatterKey:           fmt.Sprintf("b3_bad_scn_%d", call),
					Headline:            "Overwrite untagged scenario under family scope",
					Summary:             "Should be rejected while scoped to family.",
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId:   "op_sneak_scn",
							Kind:          httpapi.CrewOpUpsertScenario,
							TemplateLens:  tplMixed,
							TargetKind:    httpapi.CrewOpTargetScenario,
							TargetLabel:   "Hijacked Flow",
							BeforeSummary: "Expert Flow",
							AfterSummary:  "Hijack Expert Flow",
							ImpactScope:   "Family scope",
							EvidenceIds:   []string{},
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey:       ptrStr("experts_flow"),
								ScenarioName:      ptrStr("Hijacked Flow"),
								TemplateKind:      &tplMixed,
								FocusArea:         &fam,
								EntryAgentActorId: ptrStr(alphaID),
							},
						},
					},
					ModelUsed: "controlled-review-model",
				}, nil
			case "implicit_untagged_group_ref":
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tplMixed,
					MatterKey:           fmt.Sprintf("b3_bad_ref_%d", call),
					Headline:            "Link new family scenario to untagged group",
					Summary:             "Should be rejected while scoped to family.",
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId:   "op_ref_untagged",
							Kind:          httpapi.CrewOpUpsertScenario,
							TemplateLens:  tplMixed,
							TargetKind:    httpapi.CrewOpTargetScenario,
							TargetLabel:   "Family Plan",
							BeforeSummary: "No family plan",
							AfterSummary:  "Create Family Plan linked to untagged group",
							ImpactScope:   "Family scope",
							EvidenceIds:   []string{},
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey:       ptrStr("family_plan"),
								ScenarioName:      ptrStr("Family Plan"),
								TemplateKind:      &tplMixed,
								FocusArea:         &fam,
								GroupKey:          ptrStr("experts_panel"),
								EntryAgentActorId: ptrStr(alphaID),
							},
						},
					},
					ModelUsed: "controlled-review-model",
				}, nil
			default:
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictNoChangeNeeded,
					RecommendedTemplate: tplMixed,
					MatterKey:           "noop",
					Headline:            "No changes needed",
					Summary:             "All good",
				}, nil
			}
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)
	alpha := createTestHelper(t, env, alice, "Alpha", "Family helper", "Only test.", "b3-alpha")
	beta := createTestHelper(t, env, alice, "Beta", "Expert lead", "Only test.", "b3-beta")
	alphaID, betaID = alpha.Actor.ID, beta.Actor.ID

	// 1. Seed untagged expert_panel group and scenario.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"template_lens": "expert_panel",
		"focus_prompt":  "Create untagged expert panel",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("seed diagnose status=%d body=%s", status, body)
	}
	var seedDiag httpapi.CrewDiagnoseResponse
	decode(t, body, &seedDiag)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+seedDiag.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  seedDiag.CrewStateVersion,
		"selected_operation_ids": []string{"op_panel_grp", "op_panel_scn"},
	}, "b3-apply-seed")
	if status != http.StatusOK {
		t.Fatalf("seed apply status=%d body=%s", status, body)
	}
	var seedApplied httpapi.CrewApplyResponse
	decode(t, body, &seedApplied)

	// 2. Scoped diagnosis with focus_areas=["family"] MUST reject mutating untagged group, untagged scenario, or implicitly referencing untagged group.
	for _, badMode := range []string{"mutate_untagged_group", "mutate_untagged_scenario", "implicit_untagged_group_ref"} {
		diagMode = badMode
		st, _, errBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
			"template_lens": "life_wheel",
			"focus_areas":   []string{"family"},
			"focus_prompt":  "Organize family",
		}, "")
		if st != http.StatusBadGateway || !strings.Contains(string(errBody), "CREW_DIAGNOSIS_INVALID_OUTPUT") {
			t.Fatalf("mode %s under focus_areas=[family] must fail closed with 502, got status=%d body=%s", badMode, st, errBody)
		}
	}

	// 3. Even if a historical suggestion already exists in DB targeting untagged experts_panel under focus_areas=["family"],
	//    BOTH dry-run AND apply MUST return 400 (never show no-op dry-run while writing member to DB!).
	histPayload := map[string]any{
		"headline":               "Legacy family suggestion touching untagged group",
		"summary":                "Should be rejected in both dry-run and apply.",
		"facts":                  []any{},
		"bottlenecks":            []any{},
		"evidence_items":         []any{},
		"out_of_scope_followups": []any{},
		"operations": []map[string]any{
			{
				"operation_id":    "op_legacy_sneak",
				"kind":            "assign_group_member",
				"template_lens":   "mixed",
				"target_kind":     "helper",
				"target_actor_id": alphaID,
				"target_label":    "Alpha",
				"before_summary":  "Not in Experts",
				"after_summary":   "Add Alpha to Experts",
				"impact_scope":    "Family scope",
				"evidence_ids":    []any{},
				"selectable":      true,
				"payload": map[string]any{
					"group_key":  "experts_panel",
					"focus_area": "family",
				},
			},
		},
	}
	rawHist, _ := json.Marshal(histPayload)
	const histID = "csug_b3_legacy_untagged"
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO crew_suggestions (
			id, tenant_id, owner_actor_id, origin, status, verdict,
			template_lens, recommended_template, focus_areas, matter_key,
			evidence_fingerprint, base_crew_version, model_used, payload_json, expires_at
		) VALUES (
			$1, $2, 'actor_acme_alice', 'manual', 'proposed', 'propose',
			'life_wheel', 'mixed', ARRAY['family']::text[], 'b3_legacy',
			'fp_b3', $3, 'legacy-model', $4::jsonb, NOW() + INTERVAL '24 hours'
		)
	`, histID, acmeTenant, seedApplied.CrewStateVersion, string(rawHist)); err != nil {
		t.Fatalf("seed legacy suggestion: %v", err)
	}

	stDry, _, dryBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Test family dry-run",
		"suggestion_id":          histID,
		"focus_areas":            []string{"family"},
		"selected_operation_ids": []string{"op_legacy_sneak"},
	}, "")
	if stDry != http.StatusBadRequest {
		t.Fatalf("dry-run touching untagged group under focus_areas=[family] must return 400, got status=%d body=%s", stDry, dryBody)
	}
	stApply, _, applyBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+histID+"/apply", map[string]any{
		"expected_crew_version":  seedApplied.CrewStateVersion,
		"selected_operation_ids": []string{"op_legacy_sneak"},
	}, "b3-apply-legacy")
	if stApply != http.StatusBadRequest {
		t.Fatalf("apply touching untagged group under focus_areas=[family] must return 400, got status=%d body=%s", stApply, applyBody)
	}
	if mems := countRows(t, env, `SELECT count(*) FROM crew_group_members WHERE tenant_id=$1`, acmeTenant); mems != 0 {
		t.Fatalf("untagged experts_panel must still have 0 members, got %d", mems)
	}
}

func TestCrewReviewB4_UndoGroupBlockedWhileReferencedByLaterActiveScenario(t *testing.T) {
	allowParallelIntegrationTest(t)

	var alphaID string
	step := "create_group"
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			slot := httpapi.CrewGroupSlotOngoingHelp
			var ops []httpapi.CrewProposedOperation
			switch step {
			case "create_group":
				ops = []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_g_dep",
						Kind:          httpapi.CrewOpUpsertGroup,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetGroup,
						TargetLabel:   "Core Group",
						BeforeSummary: "No group",
						AfterSummary:  "Create Core Group",
						ImpactScope:   "Grouping only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey:       ptrStr("g_dep"),
							GroupName:      ptrStr("Core Group"),
							TemplateKind:   &tpl,
							PurposeSlot:    &slot,
							MemberActorIds: &[]string{alphaID},
						},
					},
				}
			case "create_scenario":
				ops = []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_sc_dep",
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   "Core Scenario",
						BeforeSummary: "No scenario",
						AfterSummary:  "Create Core Scenario linked to Core Group",
						ImpactScope:   "New tasks only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr("sc_dep"),
							ScenarioName:      ptrStr("Core Scenario"),
							TemplateKind:      &tpl,
							GroupKey:          ptrStr("g_dep"),
							EntryAgentActorId: ptrStr(alphaID),
						},
					},
				}
			case "same_rev_both":
				ops = []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_g_same",
						Kind:          httpapi.CrewOpUpsertGroup,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetGroup,
						TargetLabel:   "Atomic Group",
						BeforeSummary: "No group",
						AfterSummary:  "Create Atomic Group",
						ImpactScope:   "Grouping only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey:     ptrStr("g_same"),
							GroupName:    ptrStr("Atomic Group"),
							TemplateKind: &tpl,
							PurposeSlot:  &slot,
						},
					},
					{
						OperationId:   "op_sc_same",
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   "Atomic Scenario",
						BeforeSummary: "No scenario",
						AfterSummary:  "Create Atomic Scenario linked to Atomic Group",
						ImpactScope:   "New tasks only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr("sc_same"),
							ScenarioName:      ptrStr("Atomic Scenario"),
							TemplateKind:      &tpl,
							GroupKey:          ptrStr("g_same"),
							EntryAgentActorId: ptrStr(alphaID),
						},
					},
				}
			}
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           fmt.Sprintf("b4_%s_%d", step, call),
				Headline:            "Step " + step,
				Summary:             "Apply " + step,
				Operations:          ops,
				ModelUsed:           "controlled-review-model",
			}, nil
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)
	alpha := createTestHelper(t, env, alice, "Alpha", "Lead", "Only test.", "b4-alpha")
	alphaID = alpha.Actor.ID

	// 1. Rev 1 creates group g_dep (v1 -> v2).
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Create group"}, "")
	if status != http.StatusOK {
		t.Fatalf("diag1 status=%d body=%s", status, body)
	}
	var diag1 httpapi.CrewDiagnoseResponse
	decode(t, body, &diag1)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag1.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag1.CrewStateVersion,
		"selected_operation_ids": []string{"op_g_dep"},
	}, "b4-apply-rev1")
	if status != http.StatusOK {
		t.Fatalf("apply1 status=%d body=%s", status, body)
	}
	var rev1 httpapi.CrewApplyResponse
	decode(t, body, &rev1)

	// 2. Rev 2 creates scenario sc_dep referencing g_dep (v2 -> v3).
	step = "create_scenario"
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Create scenario"}, "")
	if status != http.StatusOK {
		t.Fatalf("diag2 status=%d body=%s", status, body)
	}
	var diag2 httpapi.CrewDiagnoseResponse
	decode(t, body, &diag2)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag2.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag2.CrewStateVersion,
		"selected_operation_ids": []string{"op_sc_dep"},
	}, "b4-apply-rev2")
	if status != http.StatusOK {
		t.Fatalf("apply2 status=%d body=%s", status, body)
	}
	var rev2 httpapi.CrewApplyResponse
	decode(t, body, &rev2)

	// 3. Overview MUST preview Rev 1 as NOT undoable (later_changes_conflict) while Rev 2 IS undoable.
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/overview", nil, "")
	if status != http.StatusOK {
		t.Fatalf("overview status=%d body=%s", status, body)
	}
	var ov httpapi.CrewOverview
	decode(t, body, &ov)
	rev1Found, rev2Found := false, false
	for _, r := range ov.RecentRevisions {
		if r.Id == rev1.Revision.Id {
			rev1Found = true
			if r.Undoable || r.UndoBlockedReason == nil || *r.UndoBlockedReason != "later_changes_conflict" {
				t.Fatalf("rev1 must preview undoable=false later_changes_conflict while sc_dep references g_dep, got %+v", r)
			}
		}
		if r.Id == rev2.Revision.Id {
			rev2Found = true
			if !r.Undoable {
				t.Fatalf("rev2 must preview undoable=true, got %+v", r)
			}
		}
	}
	if !rev1Found || !rev2Found {
		t.Fatalf("expected both rev1 and rev2 in overview, found=%v/%v", rev1Found, rev2Found)
	}

	// 4. Attempting to undo Rev 1 first MUST fail with 409 CREW_UNDO_CONFLICT and leave g_dep intact.
	stUndo1, _, undo1Body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+rev1.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": rev2.CrewStateVersion,
	}, "b4-undo-rev1-blocked")
	if stUndo1 != http.StatusConflict || !strings.Contains(string(undo1Body), "CREW_UNDO_CONFLICT") {
		t.Fatalf("undoing rev1 while sc_dep references g_dep must return 409 CREW_UNDO_CONFLICT, got status=%d body=%s", stUndo1, undo1Body)
	}
	if activeGroups := countRows(t, env, `SELECT count(*) FROM crew_groups WHERE tenant_id=$1 AND group_key='g_dep' AND deleted_at IS NULL`, acmeTenant); activeGroups != 1 {
		t.Fatalf("blocked undo must preserve active group g_dep, got %d", activeGroups)
	}

	// 5. Undo Rev 2 first (removes sc_dep), THEN Rev 1 becomes undoable and succeeds!
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+rev2.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": rev2.CrewStateVersion,
	}, "b4-undo-rev2")
	if status != http.StatusOK {
		t.Fatalf("undo rev2 status=%d body=%s", status, body)
	}
	var undone2 httpapi.CrewUndoResponse
	decode(t, body, &undone2)

	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+rev1.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": undone2.CrewStateVersion,
	}, "b4-undo-rev1-ok")
	if status != http.StatusOK {
		t.Fatalf("undo rev1 after undoing dependent rev2 must succeed, got status=%d body=%s", status, body)
	}
	var undone1 httpapi.CrewUndoResponse
	decode(t, body, &undone1)

	// 6. Group + scenario created in the SAME revision MUST undo cleanly together!
	step = "same_rev_both"
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Create group and scenario together"}, "")
	if status != http.StatusOK {
		t.Fatalf("diag3 status=%d body=%s", status, body)
	}
	var diag3 httpapi.CrewDiagnoseResponse
	decode(t, body, &diag3)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag3.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag3.CrewStateVersion,
		"selected_operation_ids": []string{"op_g_same", "op_sc_same"},
	}, "b4-apply-rev3")
	if status != http.StatusOK {
		t.Fatalf("apply3 status=%d body=%s", status, body)
	}
	var rev3 httpapi.CrewApplyResponse
	decode(t, body, &rev3)
	if !rev3.Revision.Undoable {
		t.Fatalf("same-revision group+scenario must NOT be falsely blocked on undo preview: %+v", rev3.Revision)
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+rev3.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": rev3.CrewStateVersion,
	}, "b4-undo-rev3")
	if status != http.StatusOK {
		t.Fatalf("same-revision undo failed: status=%d body=%s", status, body)
	}
	var orphaned int
	if err := pool.QueryRow(t.Context(), `
		SELECT count(*) FROM crew_scenarios s
		JOIN crew_groups g ON g.id = s.group_id
		WHERE s.tenant_id=$1 AND s.deleted_at IS NULL AND g.deleted_at IS NOT NULL
	`, acmeTenant).Scan(&orphaned); err != nil {
		t.Fatal(err)
	}
	if orphaned != 0 {
		t.Fatalf("expected 0 active scenarios pointing at soft-deleted groups, got %d", orphaned)
	}
}

func TestCrewReviewB5_DirectReportRequiresValidRecipientAndNeverDropsDisclosure(t *testing.T) {
	allowParallelIntegrationTest(t)

	var alphaID, beta1ID, beta2ID string
	diagMode := "missing_recipient"
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			role := httpapi.CrewRoleSpecialist
			modeDirect := httpapi.CrewHandoffDirectReport
			modeAsk := httpapi.CrewHandoffAskUserFirst
			longText := strings.Repeat("a", 240)
			switch diagMode {
			case "missing_recipient":
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           fmt.Sprintf("b5_missing_%d", call),
					Headline:            "Direct report without recipient",
					Summary:             "Invalid direct_report missing handoff_to_actor_id.",
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId:   "op_sc",
							Kind:          httpapi.CrewOpUpsertScenario,
							TemplateLens:  tpl,
							TargetKind:    httpapi.CrewOpTargetScenario,
							TargetLabel:   "Review Flow",
							BeforeSummary: "None",
							AfterSummary:  "Create Review Flow",
							ImpactScope:   "New tasks only",
							EvidenceIds:   []string{},
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey:       ptrStr("b5_flow"),
								ScenarioName:      ptrStr("Review Flow"),
								TemplateKind:      &tpl,
								EntryAgentActorId: ptrStr(alphaID),
							},
						},
						{
							OperationId:   "op_role_no_rec",
							Kind:          httpapi.CrewOpSetScenarioRole,
							TemplateLens:  tpl,
							TargetKind:    httpapi.CrewOpTargetHelper,
							TargetActorId: ptrStr(alphaID),
							TargetLabel:   "Alpha",
							BeforeSummary: "None",
							AfterSummary:  "Direct report with no recipient",
							ImpactScope:   "New tasks only",
							EvidenceIds:   []string{},
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey:    ptrStr("b5_flow"),
								RoleKind:       &role,
								Responsibility: ptrStr("Draft output"),
								HandoffMode:    &modeDirect,
							},
						},
					},
					ModelUsed: "controlled-review-model",
				}, nil
			case "self_recipient":
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           fmt.Sprintf("b5_self_%d", call),
					Headline:            "Direct report to self",
					Summary:             "Invalid self direct_report.",
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId:   "op_sc",
							Kind:          httpapi.CrewOpUpsertScenario,
							TemplateLens:  tpl,
							TargetKind:    httpapi.CrewOpTargetScenario,
							TargetLabel:   "Review Flow",
							BeforeSummary: "None",
							AfterSummary:  "Create Review Flow",
							ImpactScope:   "New tasks only",
							EvidenceIds:   []string{},
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey:       ptrStr("b5_flow"),
								ScenarioName:      ptrStr("Review Flow"),
								TemplateKind:      &tpl,
								EntryAgentActorId: ptrStr(alphaID),
							},
						},
						{
							OperationId:   "op_role_self",
							Kind:          httpapi.CrewOpSetScenarioRole,
							TemplateLens:  tpl,
							TargetKind:    httpapi.CrewOpTargetHelper,
							TargetActorId: ptrStr(alphaID),
							TargetLabel:   "Alpha",
							BeforeSummary: "None",
							AfterSummary:  "Direct report to self",
							ImpactScope:   "New tasks only",
							EvidenceIds:   []string{},
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey:      ptrStr("b5_flow"),
								RoleKind:         &role,
								Responsibility:   ptrStr("Draft output"),
								HandoffToActorId: ptrStr(alphaID),
								HandoffMode:      &modeDirect,
							},
						},
					},
					ModelUsed: "controlled-review-model",
				}, nil
			case "long_prose_direct":
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           fmt.Sprintf("b5_long_%d", call),
					Headline:            "Direct report with 240-char summaries",
					Summary:             "Sender Alpha hands off directly to same-name helper.",
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId:   "op_sc",
							Kind:          httpapi.CrewOpUpsertScenario,
							TemplateLens:  tpl,
							TargetKind:    httpapi.CrewOpTargetScenario,
							TargetLabel:   "Review Flow",
							BeforeSummary: "None",
							AfterSummary:  "Create Review Flow",
							ImpactScope:   "New tasks only",
							EvidenceIds:   []string{},
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey:       ptrStr("b5_flow"),
								ScenarioName:      ptrStr("Review Flow"),
								TemplateKind:      &tpl,
								EntryAgentActorId: ptrStr(alphaID),
							},
						},
						{
							OperationId:   "op_role_long",
							Kind:          httpapi.CrewOpSetScenarioRole,
							TemplateLens:  tpl,
							TargetKind:    httpapi.CrewOpTargetHelper,
							TargetActorId: ptrStr(alphaID),
							TargetLabel:   "Alpha",
							BeforeSummary: "None",
							AfterSummary:  longText,
							ImpactScope:   longText,
							EvidenceIds:   []string{},
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey:      ptrStr("b5_flow"),
								RoleKind:         &role,
								Responsibility:   ptrStr(longText),
								HandoffToActorId: ptrStr(beta1ID),
								HandoffMode:      &modeDirect,
							},
						},
						{
							OperationId:   "op_role_ask",
							Kind:          httpapi.CrewOpSetScenarioRole,
							TemplateLens:  tpl,
							TargetKind:    httpapi.CrewOpTargetHelper,
							TargetActorId: ptrStr(beta1ID),
							TargetLabel:   "SharedHelper",
							BeforeSummary: "None",
							AfterSummary:  "Ask user first without recipient",
							ImpactScope:   "New tasks only",
							EvidenceIds:   []string{},
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey:    ptrStr("b5_flow"),
								RoleKind:       &role,
								Responsibility: ptrStr("Check final draft"),
								HandoffMode:    &modeAsk,
							},
						},
					},
					ModelUsed: "controlled-review-model",
				}, nil
			default:
				return crew.DiagnosisDraft{Verdict: httpapi.CrewVerdictNoChangeNeeded, RecommendedTemplate: tpl, MatterKey: "noop", Headline: "Noop", Summary: "Noop"}, nil
			}
		},
	}

	env, _ := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)
	alpha := createTestHelper(t, env, alice, "Alpha", "Drafts work", "Only test.", "b5-alpha")
	beta1 := createTestHelper(t, env, alice, "SharedHelper", "First reviewer", "Only test.", "b5-beta1")
	beta2 := createTestHelper(t, env, alice, "SharedHelper", "Second reviewer", "Only test.", "b5-beta2")
	alphaID, beta1ID, beta2ID = alpha.Actor.ID, beta1.Actor.ID, beta2.Actor.ID

	// 1. Missing recipient or self recipient MUST fail closed in diagnose (502).
	for _, m := range []string{"missing_recipient", "self_recipient"} {
		diagMode = m
		st, _, errBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Set direct report"}, "")
		if st != http.StatusBadGateway || !strings.Contains(string(errBody), "CREW_DIAGNOSIS_INVALID_OUTPUT") {
			t.Fatalf("mode %s must fail closed with 502, got status=%d body=%s", m, st, errBody)
		}
	}

	// 2. Valid direct_report with 240-char summaries/responsibility MUST preserve recipient visibility in BOTH proposal and dry-run!
	diagMode = "long_prose_direct"
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Set direct report"}, "")
	if status != http.StatusOK {
		t.Fatalf("long_prose_direct diagnose status=%d body=%s", status, body)
	}
	var diagResp httpapi.CrewDiagnoseResponse
	decode(t, body, &diagResp)

	roleOp := diagResp.Suggestion.Operations[1]
	if !strings.Contains(roleOp.AfterSummary, "SharedHelper") || !strings.Contains(roleOp.ImpactScope, "SharedHelper") {
		t.Fatalf("240-char direct_report op must NOT drop recipient disclosure: after=%q scope=%q", roleOp.AfterSummary, roleOp.ImpactScope)
	}
	if roleOp.DirectReportDisclosure == nil ||
		roleOp.DirectReportDisclosure.SenderActorId != alphaID ||
		roleOp.DirectReportDisclosure.SenderDisplayName != "Alpha" ||
		roleOp.DirectReportDisclosure.RecipientActorId != beta1ID ||
		roleOp.DirectReportDisclosure.RecipientDisplayName != "SharedHelper" ||
		roleOp.DirectReportDisclosure.ContentScope != crew.DirectReportBoundedContentScope {
		t.Fatalf("proposal op must carry exact structured direct_report_disclosure distinguishing beta1 (%s), got %+v", beta1ID, roleOp.DirectReportDisclosure)
	}
	if diagResp.Suggestion.Operations[2].DirectReportDisclosure != nil {
		t.Fatalf("ask_user_first op must not carry direct_report_disclosure, got %+v", diagResp.Suggestion.Operations[2].DirectReportDisclosure)
	}

	// 3. Dry-run MUST NOT drop recipient on 240-char responsibility, AND override switching ask_user_first (no recipient) -> direct_report MUST fail 400!
	stBadOv, _, badOvBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Run flow",
		"suggestion_id":          diagResp.Suggestion.Id,
		"selected_operation_ids": []string{"op_sc", "op_role_ask"},
		"operation_overrides": []map[string]any{
			{"operation_id": "op_role_ask", "handoff_mode": "direct_report"},
		},
	}, "")
	if stBadOv != http.StatusBadRequest {
		t.Fatalf("override switching to direct_report without recipient must return 400, got status=%d body=%s", stBadOv, badOvBody)
	}
	stSelfOv, _, selfOvBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Run flow",
		"suggestion_id":          diagResp.Suggestion.Id,
		"selected_operation_ids": []string{"op_sc", "op_role_long"},
		"operation_overrides": []map[string]any{
			{"operation_id": "op_role_long", "handoff_to_actor_id": alphaID},
		},
	}, "")
	if stSelfOv != http.StatusBadRequest {
		t.Fatalf("override switching direct_report recipient to sender (self) must return 400, got status=%d body=%s", stSelfOv, selfOvBody)
	}

	// 4. Overriding recipient to unroled beta2 without giving beta2 a role fails closed (400),
	//    while reassigning op_role_ask to beta2 keeps beta2 eligible and updates structured disclosure.
	stUnroled, _, unroledBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Run flow",
		"suggestion_id":          diagResp.Suggestion.Id,
		"selected_operation_ids": []string{"op_sc", "op_role_long"},
		"operation_overrides": []map[string]any{
			{"operation_id": "op_role_long", "handoff_to_actor_id": beta2ID},
		},
	}, "")
	if stUnroled != http.StatusBadRequest {
		t.Fatalf("dry-run overriding direct_report to unroled beta2 must return 400, got status=%d body=%s", stUnroled, unroledBody)
	}
	beta2Overrides := []map[string]any{
		{"operation_id": "op_role_long", "handoff_to_actor_id": beta2ID},
		{"operation_id": "op_role_ask", "target_actor_id": beta2ID},
	}
	stDry, _, dryBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Run flow",
		"suggestion_id":          diagResp.Suggestion.Id,
		"selected_operation_ids": []string{"op_sc", "op_role_long", "op_role_ask"},
		"operation_overrides":    beta2Overrides,
	}, "")
	if stDry != http.StatusOK {
		t.Fatalf("dry-run with recipient+role override failed: status=%d body=%s", stDry, dryBody)
	}
	var dryResp httpapi.CrewDryRunResponse
	decode(t, dryBody, &dryResp)
	foundStep := false
	for _, step := range dryResp.AfterRoute.Steps {
		if step.ActorId != nil && *step.ActorId == alphaID {
			foundStep = true
			if !strings.Contains(step.Label, "SharedHelper") {
				t.Fatalf("240-char responsibility dropped recipient from dry-run step label: %q", step.Label)
			}
			if step.DirectReportDisclosure == nil ||
				step.DirectReportDisclosure.SenderActorId != alphaID ||
				step.DirectReportDisclosure.RecipientActorId != beta2ID ||
				step.DirectReportDisclosure.RecipientDisplayName != "SharedHelper" ||
				step.DirectReportDisclosure.ContentScope != crew.DirectReportBoundedContentScope {
				t.Fatalf("dry-run step must expose exact overridden structured direct_report_disclosure for beta2 (%s), got %+v", beta2ID, step.DirectReportDisclosure)
			}
		}
	}
	if !foundStep {
		t.Fatalf("missing sender step in dry-run: %+v", dryResp.AfterRoute.Steps)
	}

	// 5. Override switching handoff_mode from direct_report back to ask_user_first clears direct_report_disclosure cleanly!
	stAskDry, _, askDryBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Run flow",
		"suggestion_id":          diagResp.Suggestion.Id,
		"selected_operation_ids": []string{"op_sc", "op_role_long"},
		"operation_overrides": []map[string]any{
			{"operation_id": "op_role_long", "handoff_mode": "ask_user_first"},
		},
	}, "")
	if stAskDry != http.StatusOK {
		t.Fatalf("dry-run switching to ask_user_first failed: status=%d body=%s", stAskDry, askDryBody)
	}
	var askDryResp httpapi.CrewDryRunResponse
	decode(t, askDryBody, &askDryResp)
	for _, step := range askDryResp.AfterRoute.Steps {
		if step.ActorId != nil && *step.ActorId == alphaID && step.DirectReportDisclosure != nil {
			t.Fatalf("switching back to ask_user_first must clear direct_report_disclosure, got %+v", step.DirectReportDisclosure)
		}
	}

	// 6. Apply with recipient+role override beta2 persists exact same handoff_to_actor_id as dry-run!
	stApply, _, applyBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagResp.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diagResp.CrewStateVersion,
		"selected_operation_ids": []string{"op_sc", "op_role_long", "op_role_ask"},
		"operation_overrides":    beta2Overrides,
	}, "b5-apply-beta2")
	if stApply != http.StatusOK {
		t.Fatalf("apply with beta2 override failed: status=%d body=%s", stApply, applyBody)
	}
	var applied httpapi.CrewApplyResponse
	decode(t, applyBody, &applied)
	if len(applied.Scenarios) != 1 || len(applied.Scenarios[0].Roles) != 2 ||
		applied.Scenarios[0].Roles[0].HandoffToActorId == nil || *applied.Scenarios[0].Roles[0].HandoffToActorId != beta2ID {
		t.Fatalf("applied scenario role must persist overridden recipient beta2 (%s), got %+v", beta2ID, applied.Scenarios)
	}
}

func TestCrewReviewB2_InvalidDraftRejectedBeforePersistenceAndDoesNotSupersedePriorValid(t *testing.T) {
	allowParallelIntegrationTest(t)

	var calID, planID string
	mode := "valid_standalone"
	diag := &scriptedCrewDiagnoser{
		handler: func(_ int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			evID := ""
			for _, e := range input.Evidence.Items {
				if e.Kind == httpapi.CrewEvidenceManualHandoffPattern {
					evID = e.EvidenceId
					break
				}
			}
			if evID == "" {
				return crew.DiagnosisDraft{}, fmt.Errorf("missing handoff evidence")
			}
			fam := httpapi.CrewLifeWheelAreaFamily
			tpl := httpapi.CrewEffectiveTemplateLifeWheel
			slot := httpapi.CrewGroupSlotOngoingHelp
			roleCoord := httpapi.CrewRoleCoordinator
			roleSpec := httpapi.CrewRoleSpecialist
			modeAsk := httpapi.CrewHandoffAskUserFirst

			mkDraft := func(matter string, ops []httpapi.CrewProposedOperation) crew.DiagnosisDraft {
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           matter,
					Headline:            "Family tasks need one clear entry point",
					Summary:             "Reduce repeated handoffs between Weekend planner and Family calendar.",
					Facts: []httpapi.CrewFact{{
						Basis:       httpapi.CrewFactObserved,
						Statement:   "5 of 6 family tasks shifted manually between Weekend planner and Family calendar.",
						EvidenceIds: []string{evID},
					}},
					Operations: ops,
					ModelUsed:  "controlled-review-model",
				}
			}

			switch mode {
			case "valid_standalone":
				return mkDraft("family_standalone_1", []httpapi.CrewProposedOperation{
					{
						OperationId: "op_1", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Family Weekend",
						BeforeSummary: "Manual handoffs.", AfterSummary: "Weekend planner leads family tasks.", ImpactScope: "New family tasks only.",
						EvidenceIds: []string{evID}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("family_weekend"), ScenarioName: ptrStr("Family Weekend"),
							TemplateKind: &tpl, FocusArea: &fam, EntryAgentActorId: ptrStr(planID),
						},
					},
					{
						OperationId: "op_2", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(calID), TargetLabel: "Family calendar",
						BeforeSummary: "No role.", AfterSummary: "Family calendar checks dates.", ImpactScope: "New family tasks only.",
						EvidenceIds: []string{evID}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("family_weekend"), FocusArea: &fam,
							RoleKind: &roleSpec, Responsibility: ptrStr("Confirm dates on family calendar"), HandoffMode: &modeAsk,
						},
					},
				}), nil
			case "dup_operation_id":
				return mkDraft("family_dup_id", []httpapi.CrewProposedOperation{
					{
						OperationId: "set_family_entry_role", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(calID), TargetLabel: "Family calendar",
						BeforeSummary: "Manual.", AfterSummary: "Entry.", ImpactScope: "Family only.",
						EvidenceIds: []string{evID}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("family-coordination"), FocusArea: &fam,
							RoleKind: &roleCoord, Responsibility: ptrStr("Coordinate family schedules"), HandoffMode: &modeAsk,
						},
					},
					{
						OperationId: "set_family_entry_role", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(planID), TargetLabel: "Weekend planner",
						BeforeSummary: "Manual.", AfterSummary: "Entry.", ImpactScope: "Family only.",
						EvidenceIds: []string{evID}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("family-coordination"), FocusArea: &fam,
							RoleKind: &roleSpec, Responsibility: ptrStr("Suggest weekend options"), HandoffMode: &modeAsk,
						},
					},
				}), nil
			case "unique_missing_parent_scenario":
				return mkDraft("family_missing_sc", []httpapi.CrewProposedOperation{
					{
						OperationId: "create_family_group", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: "Family coordination",
						BeforeSummary: "No group.", AfterSummary: "Create family group.", ImpactScope: "Family only.",
						EvidenceIds: []string{evID}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey: ptrStr("family-coordination"), GroupName: ptrStr("Family coordination"),
							PurposeSlot: &slot, TemplateKind: &tpl, FocusArea: &fam, MemberActorIds: &[]string{calID, planID},
						},
					},
					{
						OperationId: "set_family_entry_role", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(calID), TargetLabel: "Family calendar",
						BeforeSummary: "Manual.", AfterSummary: "Role.", ImpactScope: "Family only.",
						EvidenceIds: []string{evID}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("family-coordination"), FocusArea: &fam,
							RoleKind: &roleCoord, Responsibility: ptrStr("Coordinate family schedules"), HandoffMode: &modeAsk,
						},
					},
					{
						OperationId: "second_entry_role", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(planID), TargetLabel: "Weekend planner",
						BeforeSummary: "Manual.", AfterSummary: "Role.", ImpactScope: "Family only.",
						EvidenceIds: []string{evID}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("family-coordination"), FocusArea: &fam,
							RoleKind: &roleSpec, Responsibility: ptrStr("Suggest weekend options"), HandoffMode: &modeAsk,
						},
					},
				}), nil
			case "missing_parent_group":
				return mkDraft("family_missing_grp", []httpapi.CrewProposedOperation{
					{
						OperationId: "op_orphan_mem", Kind: httpapi.CrewOpAssignGroupMember, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(planID), TargetLabel: "Weekend planner",
						BeforeSummary: "Ungrouped.", AfterSummary: "Join ghost group.", ImpactScope: "Family only.",
						EvidenceIds: []string{evID}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{GroupKey: ptrStr("ghost_group"), FocusArea: &fam},
					},
				}), nil
			case "valid_full_with_group":
				return mkDraft("family_full_2", []httpapi.CrewProposedOperation{
					{
						OperationId: "op_1", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: "Family coordination",
						BeforeSummary: "No group.", AfterSummary: "Create family group.", ImpactScope: "Family only.",
						EvidenceIds: []string{evID}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey: ptrStr("family_coord"), GroupName: ptrStr("Family coordination"),
							PurposeSlot: &slot, TemplateKind: &tpl, FocusArea: &fam, MemberActorIds: &[]string{calID},
						},
					},
					{
						OperationId: "op_2", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Family Weekend",
						BeforeSummary: "Manual.", AfterSummary: "Planner leads family tasks.", ImpactScope: "New family tasks only.",
						EvidenceIds: []string{evID}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("family_weekend"), ScenarioName: ptrStr("Family Weekend"),
							TemplateKind: &tpl, FocusArea: &fam, GroupKey: ptrStr("family_coord"), EntryAgentActorId: ptrStr(planID),
						},
					},
				}), nil
			default: // valid_existing_parents
				return mkDraft("family_existing_3", []httpapi.CrewProposedOperation{
					{
						OperationId: "op_1", Kind: httpapi.CrewOpAssignGroupMember, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(planID), TargetLabel: "Weekend planner",
						BeforeSummary: "Outside family group.", AfterSummary: "Join existing family group.", ImpactScope: "Family only.",
						EvidenceIds: []string{evID}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{GroupKey: ptrStr("family_coord"), FocusArea: &fam},
					},
					{
						OperationId: "op_2", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(calID), TargetLabel: "Family calendar",
						BeforeSummary: "No role.", AfterSummary: "Calendar verifies dates.", ImpactScope: "New family tasks only.",
						EvidenceIds: []string{evID}, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("family_weekend"), FocusArea: &fam,
							RoleKind: &roleSpec, Responsibility: ptrStr("Confirm dates on family calendar"), HandoffMode: &modeAsk,
						},
					},
				}), nil
			}
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)
	calID = createTestHelper(t, env, alice, "Family calendar", "Schedules", "Only test.", "b2dep-cal").Actor.ID
	planID = createTestHelper(t, env, alice, "Weekend planner", "Outings", "Only test.", "b2dep-plan").Actor.ID
	for k := 1; k <= 6; k++ {
		dest := calID
		if k == 6 {
			dest = ""
		}
		seedWorkItemWithReassignment(t, pool, fmt.Sprintf("wi_b2dep_%d", k), "Family weekend plan", planID, dest)
	}

	base := "/v0/tenants/" + acmeTenant + "/crew/"
	diagReq := map[string]any{"template_lens": "life_wheel", "focus_areas": []string{"family"}}

	// 1. Valid standalone scenario suggestion succeeds, persists 1 row, and rehearses cleanly.
	st1, _, body1 := env.request(alice, http.MethodPost, base+"diagnose", diagReq, "")
	if st1 != http.StatusOK {
		t.Fatalf("valid standalone diagnose status=%d body=%s", st1, body1)
	}
	var sug1Resp httpapi.CrewDiagnoseResponse
	decode(t, body1, &sug1Resp)
	stDry1, _, dry1Body := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id":          sug1Resp.Suggestion.Id,
		"selected_operation_ids": []string{"op_1", "op_2"},
		"focus_areas":            []string{"family"},
		"sample_request":         "Plan Sunday outing",
	}, "")
	if stDry1 != http.StatusOK {
		t.Fatalf("valid standalone dry-run failed: status=%d body=%s", stDry1, dry1Body)
	}

	// 2. All three invalid drafts MUST return 502 CREW_DIAGNOSIS_INVALID_OUTPUT, write 0 rows,
	//    and leave prior valid suggestion sug1 untouched as 'proposed' (NOT superseded!).
	for _, invalidMode := range []string{"dup_operation_id", "unique_missing_parent_scenario", "missing_parent_group"} {
		mode = invalidMode
		stBad, _, badBody := env.request(alice, http.MethodPost, base+"diagnose", diagReq, "")
		if stBad != http.StatusBadGateway || !strings.Contains(string(badBody), "CREW_DIAGNOSIS_INVALID_OUTPUT") {
			t.Fatalf("mode %s: expected 502 CREW_DIAGNOSIS_INVALID_OUTPUT, got status=%d body=%s", invalidMode, stBad, badBody)
		}
		var sugCount int
		var sug1Status string
		if err := pool.QueryRow(t.Context(), `
			SELECT (SELECT count(*) FROM crew_suggestions WHERE tenant_id=$1),
			       (SELECT status FROM crew_suggestions WHERE id=$2)
		`, acmeTenant, sug1Resp.Suggestion.Id).Scan(&sugCount, &sug1Status); err != nil {
			t.Fatalf("mode %s query suggestions: %v", invalidMode, err)
		}
		if sugCount != 1 || sug1Status != "proposed" {
			t.Fatalf("mode %s corrupted suggestion table: count=%d sug1_status=%q (want 1 / proposed)", invalidMode, sugCount, sug1Status)
		}
	}

	// 3. A valid new suggestion DOES supersede sug1 as normal, rehearses cleanly, and applies cleanly.
	mode = "valid_full_with_group"
	st2, _, body2 := env.request(alice, http.MethodPost, base+"diagnose", diagReq, "")
	if st2 != http.StatusOK {
		t.Fatalf("valid full diagnose status=%d body=%s", st2, body2)
	}
	var sug2Resp httpapi.CrewDiagnoseResponse
	decode(t, body2, &sug2Resp)
	var sug1AfterStatus string
	if err := pool.QueryRow(t.Context(), `SELECT status FROM crew_suggestions WHERE id=$1`, sug1Resp.Suggestion.Id).Scan(&sug1AfterStatus); err != nil {
		t.Fatalf("query sug1 status: %v", err)
	}
	if sug1AfterStatus != "superseded" {
		t.Fatalf("valid new suggestion must still supersede prior open suggestion, got sug1 status=%q", sug1AfterStatus)
	}
	stApply2, _, apply2Body := env.request(alice, http.MethodPost, base+"suggestions/"+sug2Resp.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  sug2Resp.CrewStateVersion,
		"selected_operation_ids": []string{"op_1", "op_2"},
	}, "b2dep-apply-2")
	if stApply2 != http.StatusOK {
		t.Fatalf("apply sug2 status=%d body=%s", stApply2, apply2Body)
	}

	// 4. Child-only operations targeting already-existing group & scenario remain valid, rehearseable, and applicable.
	mode = "valid_existing_parents"
	st3, _, body3 := env.request(alice, http.MethodPost, base+"diagnose", diagReq, "")
	if st3 != http.StatusOK {
		t.Fatalf("valid existing-parent diagnose status=%d body=%s", st3, body3)
	}
	var sug3Resp httpapi.CrewDiagnoseResponse
	decode(t, body3, &sug3Resp)
	stDry3, _, dry3Body := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id":          sug3Resp.Suggestion.Id,
		"selected_operation_ids": []string{"op_1", "op_2"},
		"focus_areas":            []string{"family"},
		"sample_request":         "Plan next Sunday",
	}, "")
	if stDry3 != http.StatusOK {
		t.Fatalf("existing-parent dry-run status=%d body=%s", stDry3, dry3Body)
	}
	stApply3, _, apply3Body := env.request(alice, http.MethodPost, base+"suggestions/"+sug3Resp.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  sug3Resp.CrewStateVersion,
		"selected_operation_ids": []string{"op_1", "op_2"},
	}, "b2dep-apply-3")
	if stApply3 != http.StatusOK {
		t.Fatalf("apply existing-parent sug3 status=%d body=%s", stApply3, apply3Body)
	}
}
