package integration_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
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

	// 4. Override swapping recipient to same-name helper beta2 updates structured direct_report_disclosure recipient_actor_id!
	stDry, _, dryBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Run flow",
		"suggestion_id":          diagResp.Suggestion.Id,
		"selected_operation_ids": []string{"op_sc", "op_role_long"},
		"operation_overrides": []map[string]any{
			{"operation_id": "op_role_long", "handoff_to_actor_id": beta2ID},
		},
	}, "")
	if stDry != http.StatusOK {
		t.Fatalf("dry-run with recipient override failed: status=%d body=%s", stDry, dryBody)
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

	// 6. Apply with recipient override beta2 persists exact same handoff_to_actor_id as dry-run!
	stApply, _, applyBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagResp.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diagResp.CrewStateVersion,
		"selected_operation_ids": []string{"op_sc", "op_role_long"},
		"operation_overrides": []map[string]any{
			{"operation_id": "op_role_long", "handoff_to_actor_id": beta2ID},
		},
	}, "b5-apply-beta2")
	if stApply != http.StatusOK {
		t.Fatalf("apply with beta2 override failed: status=%d body=%s", stApply, applyBody)
	}
	var applied httpapi.CrewApplyResponse
	decode(t, applyBody, &applied)
	if len(applied.Scenarios) != 1 || len(applied.Scenarios[0].Roles) != 1 ||
		applied.Scenarios[0].Roles[0].HandoffToActorId == nil || *applied.Scenarios[0].Roles[0].HandoffToActorId != beta2ID {
		t.Fatalf("applied scenario role must persist overridden recipient beta2 (%s), got %+v", beta2ID, applied.Scenarios)
	}
}

func TestCrewReviewB6_DispatchPathsPreserveFull20000RuneTextAndRejectOverflow(t *testing.T) {
	allowParallelIntegrationTest(t)

	var alphaID string
	diag := &scriptedCrewDiagnoser{
		handler: func(_ int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			role := httpapi.CrewRoleCoordinator
			modeAsk := httpapi.CrewHandoffAskUserFirst
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           "b6_long_task",
				Headline:            "Route long tasks cleanly",
				Summary:             "Preserve full task instructions.",
				Operations: []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_sc",
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   "Long Brief Flow",
						BeforeSummary: "None",
						AfterSummary:  "Create Long Brief Flow",
						ImpactScope:   "New tasks only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr("b6_flow"),
							ScenarioName:      ptrStr("Long Brief Flow"),
							TemplateKind:      &tpl,
							EntryAgentActorId: ptrStr(alphaID),
						},
					},
					{
						OperationId:   "op_role",
						Kind:          httpapi.CrewOpSetScenarioRole,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetHelper,
						TargetActorId: ptrStr(alphaID),
						TargetLabel:   "Alpha",
						BeforeSummary: "None",
						AfterSummary:  "Alpha handles long briefs",
						ImpactScope:   "New tasks only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:    ptrStr("b6_flow"),
							RoleKind:       &role,
							Responsibility: ptrStr("Carry out every single acceptance criterion without skipping tail constraints"),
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
	alpha := createTestHelper(t, env, alice, "Alpha", "Long brief specialist", "Only test.", "b6-alpha")
	alphaID = alpha.Actor.ID

	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Create Long Brief Flow"}, "")
	if status != http.StatusOK {
		t.Fatalf("diagnose status=%d body=%s", status, body)
	}
	var diagResp httpapi.CrewDiagnoseResponse
	decode(t, body, &diagResp)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagResp.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diagResp.CrewStateVersion,
		"selected_operation_ids": []string{"op_sc", "op_role"},
	}, "b6-apply")
	if status != http.StatusOK {
		t.Fatalf("apply status=%d body=%s", status, body)
	}
	var applied httpapi.CrewApplyResponse
	decode(t, body, &applied)
	scenarioID := applied.Scenarios[0].Id

	amMgmtID, amRoomID := lookupAnotherMeMgmtAndRoom(t, pool)
	amIssued, err := agentcredential.New(pool).IssueManaged(t.Context(), amMgmtID, "b6 anotherme cli")
	if err != nil {
		t.Fatal(err)
	}
	amCLI := agentCommandCaller{t: t, env: env, token: amIssued.AccessToken}.in("room", amRoomID)

	asciiTail := "TAIL-END-ASCII"
	asciiReq := strings.Repeat("x", 20000-utf8.RuneCountInString(asciiTail)) + asciiTail
	utf8Tail := "收尾标记-✓-终检"
	utf8Req := strings.Repeat("测", 20000-utf8.RuneCountInString(utf8Tail)) + utf8Tail
	if utf8.RuneCountInString(asciiReq) != 20000 || utf8.RuneCountInString(utf8Req) != 20000 {
		t.Fatal("fixture rune lengths must equal 20000")
	}

	// 1. POST /api/agent/v1/tasks preserves full 20,000-rune ASCII and multi-byte UTF-8 text verbatim!
	for _, tc := range []struct {
		name string
		req  string
		tail string
	}{
		{name: "task_ascii_20k", req: asciiReq, tail: asciiTail},
		{name: "task_utf8_20k", req: utf8Req, tail: utf8Tail},
	} {
		st, raw := amCLI.post("tasks", map[string]any{
			"invocation_id":    agentInvocation("b6-" + tc.name),
			"name":             "Full brief " + tc.name,
			"requirement":      tc.req,
			"crew_scenario_id": scenarioID,
		})
		if st != http.StatusOK {
			t.Fatalf("%s status=%d body=%s", tc.name, st, raw)
		}
		var created agentapi.AgentCreateTaskResponse
		decode(t, raw, &created)
		var desc string
		if err := pool.QueryRow(t.Context(), `SELECT description FROM work_items WHERE id=$1`, created.TaskId).Scan(&desc); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(desc, `[Crew Scenario "Long Brief Flow"`) || !strings.HasSuffix(desc, tc.req) {
			t.Fatalf("%s lost crew prefix or user tail: len=%d hasPrefix=%v hasSuffix=%v tail=%q",
				tc.name, utf8.RuneCountInString(desc), strings.Contains(desc, `[Crew Scenario "Long Brief Flow"`), strings.HasSuffix(desc, tc.req), tc.tail)
		}
	}

	// 2. POST /api/agent/v1/agents/dispatch (both task and direct modes) preserves full 20,000-rune multi-byte UTF-8 text verbatim!
	stDispTask, rawDispTask := amCLI.post("agents/dispatch", map[string]any{
		"invocation_id":    agentInvocation("b6-dispatch-task-utf8"),
		"agent_id":         alphaID,
		"mode":             "task",
		"name":             "Dispatch task utf8",
		"content":          utf8Req,
		"crew_scenario_id": scenarioID,
	})
	if stDispTask != http.StatusOK {
		t.Fatalf("dispatch task utf8 status=%d body=%s", stDispTask, rawDispTask)
	}
	var dispTask agentapi.AgentDispatchResponse
	decode(t, rawDispTask, &dispTask)
	var dispTaskDesc string
	if err := pool.QueryRow(t.Context(), `SELECT description FROM work_items WHERE id=$1`, *dispTask.TaskId).Scan(&dispTaskDesc); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(dispTaskDesc, `[Crew Scenario "Long Brief Flow"`) || !strings.HasSuffix(dispTaskDesc, utf8Req) {
		t.Fatalf("dispatch task mode lost prefix or full 20k utf8 text: runes=%d", utf8.RuneCountInString(dispTaskDesc))
	}

	stDispDir, rawDispDir := amCLI.post("agents/dispatch", map[string]any{
		"invocation_id":    agentInvocation("b6-dispatch-direct-utf8"),
		"agent_id":         alphaID,
		"mode":             "direct",
		"content":          utf8Req,
		"crew_scenario_id": scenarioID,
	})
	if stDispDir != http.StatusOK {
		t.Fatalf("dispatch direct utf8 status=%d body=%s", stDispDir, rawDispDir)
	}
	var dispDir agentapi.AgentDispatchResponse
	decode(t, rawDispDir, &dispDir)
	var dispMsgBody string
	if err := pool.QueryRow(t.Context(), `SELECT body FROM messages WHERE id=$1`, *dispDir.MessageId).Scan(&dispMsgBody); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(dispMsgBody, `[Crew Scenario "Long Brief Flow"`) || !strings.HasSuffix(dispMsgBody, utf8Req) {
		t.Fatalf("dispatch direct mode lost prefix or full 20k utf8 text: runes=%d", utf8.RuneCountInString(dispMsgBody))
	}

	// 3. When scenario brief + user requirement genuinely exceeds 50,000 runes, BOTH paths MUST fail closed (400) and create 0 work items/messages/observations!
	const hugeScnID = "cscn_b6_huge_brief"
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO crew_scenarios (id, tenant_id, owner_actor_id, scenario_key, name, template_kind, focus_area, entry_agent_actor_id)
		VALUES ($1, $2, 'actor_acme_alice', 'b6_huge_brief', 'Huge Brief Scenario', 'expert_panel', '', $3)
	`, hugeScnID, acmeTenant, alphaID); err != nil {
		t.Fatalf("seed huge scenario: %v", err)
	}
	resp240 := strings.Repeat("r", 240)
	for i := 0; i < 120; i++ {
		hid := fmt.Sprintf("act_b6_role_%03d", i)
		if _, err := pool.Exec(t.Context(), `
			INSERT INTO actors (id, tenant_id, kind, display_name, handle)
			VALUES ($1, $2, 'agent', $3, $4)
		`, hid, acmeTenant, fmt.Sprintf("RoleHelper%03d", i), fmt.Sprintf("b6_role_%03d", i)); err != nil {
			t.Fatalf("seed role actor %d: %v", i, err)
		}
		if _, err := pool.Exec(t.Context(), `
			INSERT INTO agent_registrations (actor_id, tenant_id, agent_management_id, agent_type, instructions, runtime_model, computer_id, local_runtime_type, workspace_grant_id, created_by_actor_id, status, configuration_revision)
			VALUES ($1, $2, $3, 'general', 'Test.', 'gpt-5', 'comp_b6', 'codex', 'wg_b6', 'actor_acme_alice', 'active', 1)
		`, hid, acmeTenant, fmt.Sprintf("am_b6_role_%03d", i)); err != nil {
			t.Fatalf("seed role reg %d: %v", i, err)
		}
		if _, err := pool.Exec(t.Context(), `
			INSERT INTO crew_scenario_roles (scenario_id, tenant_id, owner_actor_id, agent_actor_id, role_kind, responsibility, handoff_mode, ordinal)
			VALUES ($1, $2, 'actor_acme_alice', $3, 'specialist', $4, 'ask_user_first', $5)
		`, hugeScnID, acmeTenant, hid, resp240, i); err != nil {
			t.Fatalf("seed role %d: %v", i, err)
		}
	}

	wiBefore := countRows(t, env, `SELECT count(*) FROM work_items WHERE tenant_id=$1`, acmeTenant)
	msgBefore := countRows(t, env, `SELECT count(*) FROM messages WHERE tenant_id=$1`, acmeTenant)
	obsBefore := countRows(t, env, `SELECT count(*) FROM crew_task_observations WHERE tenant_id=$1`, acmeTenant)

	stOverTask, rawOverTask := amCLI.post("tasks", map[string]any{
		"invocation_id":    agentInvocation("b6-overflow-task"),
		"name":             "Overflow task",
		"requirement":      asciiReq,
		"crew_scenario_id": hugeScnID,
	})
	if stOverTask != http.StatusBadRequest {
		t.Fatalf("overflow task must return 400 without truncating, got status=%d body=%s", stOverTask, rawOverTask)
	}
	stOverDispT, rawOverDispT := amCLI.post("agents/dispatch", map[string]any{
		"invocation_id":    agentInvocation("b6-overflow-disp-task"),
		"agent_id":         alphaID,
		"mode":             "task",
		"name":             "Overflow dispatch task",
		"content":          asciiReq,
		"crew_scenario_id": hugeScnID,
	})
	if stOverDispT != http.StatusBadRequest {
		t.Fatalf("overflow dispatch(task) must return 400 without truncating, got status=%d body=%s", stOverDispT, rawOverDispT)
	}
	stOverDispD, rawOverDispD := amCLI.post("agents/dispatch", map[string]any{
		"invocation_id":    agentInvocation("b6-overflow-disp-direct"),
		"agent_id":         alphaID,
		"mode":             "direct",
		"content":          asciiReq,
		"crew_scenario_id": hugeScnID,
	})
	if stOverDispD != http.StatusBadRequest {
		t.Fatalf("overflow dispatch(direct) must return 400 without truncating, got status=%d body=%s", stOverDispD, rawOverDispD)
	}

	if countRows(t, env, `SELECT count(*) FROM work_items WHERE tenant_id=$1`, acmeTenant) != wiBefore ||
		countRows(t, env, `SELECT count(*) FROM messages WHERE tenant_id=$1`, acmeTenant) != msgBefore ||
		countRows(t, env, `SELECT count(*) FROM crew_task_observations WHERE tenant_id=$1`, acmeTenant) != obsBefore {
		t.Fatal("overflow rejection must create 0 work items, 0 messages, and 0 observations")
	}
}

func TestCrewReviewN1_ArchivedHelperCleanupAndUndoProtection(t *testing.T) {
	allowParallelIntegrationTest(t)

	var alphaID, betaID string
	diagMode := "setup"
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			role := httpapi.CrewRoleSpecialist
			modeAsk := httpapi.CrewHandoffAskUserFirst
			var ops []httpapi.CrewProposedOperation
			switch diagMode {
			case "setup":
				ops = []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_sc",
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   "Cleanup Scenario",
						BeforeSummary: "None",
						AfterSummary:  "Create Cleanup Scenario",
						ImpactScope:   "New tasks only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr("n1_sc"),
							ScenarioName:      ptrStr("Cleanup Scenario"),
							TemplateKind:      &tpl,
							EntryAgentActorId: ptrStr(alphaID),
						},
					},
					{
						OperationId:   "op_role_beta",
						Kind:          httpapi.CrewOpSetScenarioRole,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetHelper,
						TargetActorId: ptrStr(betaID),
						TargetLabel:   "Beta",
						BeforeSummary: "None",
						AfterSummary:  "Beta reviews drafts",
						ImpactScope:   "New tasks only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:    ptrStr("n1_sc"),
							RoleKind:       &role,
							Responsibility: ptrStr("Review output"),
							HandoffMode:    &modeAsk,
						},
					},
				}
			case "rename_leaving_archived":
				ops = []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_rename",
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   "Renamed Cleanup Scenario",
						BeforeSummary: "Cleanup Scenario",
						AfterSummary:  "Rename Cleanup Scenario",
						ImpactScope:   "New tasks only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr("n1_sc"),
							ScenarioName:      ptrStr("Renamed Cleanup Scenario"),
							TemplateKind:      &tpl,
							EntryAgentActorId: ptrStr(alphaID),
						},
					},
				}
			case "remove_archived_role":
				ops = []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_remove_beta",
						Kind:          httpapi.CrewOpRemoveScenarioRole,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetHelper,
						TargetActorId: ptrStr(betaID),
						TargetLabel:   "Beta",
						BeforeSummary: "Archived Beta still listed as reviewer",
						AfterSummary:  "Remove archived Beta from Cleanup Scenario",
						ImpactScope:   "New tasks only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("n1_sc"),
						},
					},
				}
			}
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           fmt.Sprintf("n1_%s_%d", diagMode, call),
				Headline:            "Cleanup scenario " + diagMode,
				Summary:             "Scenario cleanup step " + diagMode,
				Operations:          ops,
				ModelUsed:           "controlled-review-model",
			}, nil
		},
	}

	env, _ := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)
	alpha := createTestHelper(t, env, alice, "Alpha", "Entry lead", "Only test.", "n1-alpha")
	beta := createTestHelper(t, env, alice, "Beta", "Reviewer", "Only test.", "n1-beta")
	alphaID, betaID = alpha.Actor.ID, beta.Actor.ID

	// 1. Setup scenario with Alpha entry + Beta role.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Setup scenario"}, "")
	if status != http.StatusOK {
		t.Fatalf("setup diagnose status=%d body=%s", status, body)
	}
	var setupDiag httpapi.CrewDiagnoseResponse
	decode(t, body, &setupDiag)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+setupDiag.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  setupDiag.CrewStateVersion,
		"selected_operation_ids": []string{"op_sc", "op_role_beta"},
	}, "n1-apply-setup")
	if status != http.StatusOK {
		t.Fatalf("setup apply status=%d body=%s", status, body)
	}
	var setupApplied httpapi.CrewApplyResponse
	decode(t, body, &setupApplied)
	scenarioID := setupApplied.Scenarios[0].Id

	// 2. Archive Beta via real archive endpoint.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+beta.Actor.ID+"/archive", map[string]any{
		"expected_configuration_revision": beta.ConfigurationRevision,
	}, "n1-archive-beta")
	if status != http.StatusOK {
		t.Fatalf("archive Beta status=%d body=%s", status, body)
	}

	// 3. Renaming scenario while leaving archived Beta in roles MUST fail 409 CREW_HELPER_ARCHIVED in BOTH dry-run and apply!
	diagMode = "rename_leaving_archived"
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Rename scenario"}, "")
	if status != http.StatusOK {
		t.Fatalf("rename diagnose status=%d body=%s", status, body)
	}
	var renameDiag httpapi.CrewDiagnoseResponse
	decode(t, body, &renameDiag)

	stDryRename, _, dryRenameBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Run renamed scenario",
		"suggestion_id":          renameDiag.Suggestion.Id,
		"selected_operation_ids": []string{"op_rename"},
	}, "")
	if stDryRename != http.StatusConflict || !strings.Contains(string(dryRenameBody), "CREW_HELPER_ARCHIVED") {
		t.Fatalf("dry-run leaving archived role on touched scenario must return 409 CREW_HELPER_ARCHIVED, got status=%d body=%s", stDryRename, dryRenameBody)
	}
	stApplyRename, _, applyRenameBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+renameDiag.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  renameDiag.CrewStateVersion,
		"selected_operation_ids": []string{"op_rename"},
	}, "n1-apply-rename")
	if stApplyRename != http.StatusConflict || !strings.Contains(string(applyRenameBody), "CREW_HELPER_ARCHIVED") {
		t.Fatalf("apply leaving archived role on touched scenario must return 409 CREW_HELPER_ARCHIVED, got status=%d body=%s", stApplyRename, applyRenameBody)
	}

	// 4. Diagnose proposing remove_scenario_role(archived Beta) MUST succeed (NOT 502, NOT stale!), dry-run & apply succeed, and dispatch succeeds!
	diagMode = "remove_archived_role"
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Remove archived Beta"}, "")
	if status != http.StatusOK {
		t.Fatalf("remove_archived_role diagnose must succeed 200, got status=%d body=%s", status, body)
	}
	var rmDiag httpapi.CrewDiagnoseResponse
	decode(t, body, &rmDiag)
	if rmDiag.Suggestion.Stale {
		t.Fatalf("cleanup suggestion removing archived role must NOT be marked stale: %+v", rmDiag.Suggestion)
	}

	stDryRm, _, dryRmBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Run cleaned scenario",
		"suggestion_id":          rmDiag.Suggestion.Id,
		"selected_operation_ids": []string{"op_remove_beta"},
	}, "")
	if stDryRm != http.StatusOK {
		t.Fatalf("dry-run removing archived role failed: status=%d body=%s", stDryRm, dryRmBody)
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+rmDiag.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  rmDiag.CrewStateVersion,
		"selected_operation_ids": []string{"op_remove_beta"},
	}, "n1-apply-remove-beta")
	if status != http.StatusOK {
		t.Fatalf("apply removing archived role failed: status=%d body=%s", status, body)
	}
	var rmApplied httpapi.CrewApplyResponse
	decode(t, body, &rmApplied)

	// Dispatch under cleaned scenario now succeeds!
	stDisp, _, dispBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/scenarios/"+scenarioID+"/dispatch", map[string]any{
		"title":       "Post-cleanup task",
		"requirement": "Proceed with Alpha after removing archived Beta.",
		"mode":        "work_item",
	}, "n1-dispatch-cleaned")
	if stDisp != http.StatusOK {
		t.Fatalf("dispatch after removing archived role failed: status=%d body=%s", stDisp, dispBody)
	}

	// 5. Undoing the cleanup revision (which would re-attach archived Beta!) MUST be flagged non-undoable and blocked with 409!
	if rmApplied.Revision.Undoable || rmApplied.Revision.UndoBlockedReason == nil || *rmApplied.Revision.UndoBlockedReason != "helper_archived" {
		t.Fatalf("cleanup revision undo preview must block restoring archived helper (helper_archived), got %+v", rmApplied.Revision)
	}
	stUndoRm, _, undoRmBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+rmApplied.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": rmApplied.CrewStateVersion,
	}, "n1-undo-remove-beta")
	if stUndoRm != http.StatusConflict || !strings.Contains(string(undoRmBody), "CREW_UNDO_CONFLICT") {
		t.Fatalf("undoing cleanup that would restore archived helper must return 409 CREW_UNDO_CONFLICT, got status=%d body=%s", stUndoRm, undoRmBody)
	}
}

func TestCrewReviewN2_AutoEntryTaskIdempotentReplayAcrossEntrySwitchUndoAndArchive(t *testing.T) {
	allowParallelIntegrationTest(t)

	var alphaID, betaID, currentEntry string
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			evIDs := []string{}
			if len(in.Evidence.Items) > 0 {
				evIDs = []string{in.Evidence.Items[0].EvidenceId}
			}
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           fmt.Sprintf("n2_entry_%d", call),
				Headline:            "Set scenario entry",
				Summary:             "Route n2_sc through current entry.",
				Operations: []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_sc",
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   "Auto Entry Flow",
						BeforeSummary: "Current",
						AfterSummary:  "Update entry",
						ImpactScope:   "New tasks only",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr("n2_sc"),
							ScenarioName:      ptrStr("Auto Entry Flow"),
							TemplateKind:      &tpl,
							EntryAgentActorId: ptrStr(currentEntry),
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
	alpha := createTestHelper(t, env, alice, "Alpha", "Entry A", "Only test.", "n2-alpha")
	beta := createTestHelper(t, env, alice, "Beta", "Entry B", "Only test.", "n2-beta")
	alphaID, betaID = alpha.Actor.ID, beta.Actor.ID
	currentEntry = alphaID

	// 1. Apply scenario with entry = Alpha.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Set entry Alpha"}, "")
	if status != http.StatusOK {
		t.Fatalf("diag1 status=%d body=%s", status, body)
	}
	var diag1 httpapi.CrewDiagnoseResponse
	decode(t, body, &diag1)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag1.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag1.CrewStateVersion,
		"selected_operation_ids": []string{"op_sc"},
	}, "n2-apply-alpha")
	if status != http.StatusOK {
		t.Fatalf("apply1 status=%d body=%s", status, body)
	}
	var rev1 httpapi.CrewApplyResponse
	decode(t, body, &rev1)
	scenarioID := rev1.Scenarios[0].Id

	amMgmtID, amRoomID := lookupAnotherMeMgmtAndRoom(t, pool)
	amIssued, err := agentcredential.New(pool).IssueManaged(t.Context(), amMgmtID, "b6 anotherme cli")
	if err != nil {
		t.Fatal(err)
	}
	amCLI := agentCommandCaller{t: t, env: env, token: amIssued.AccessToken}.in("room", amRoomID)

	// 2. Create task with agent_id omitted (auto-entry -> Alpha).
	invID := agentInvocation("n2-auto-entry-inv")
	autoPayload := map[string]any{
		"invocation_id":    invID,
		"name":             "Auto entry task",
		"requirement":      "Execute auto entry task.",
		"crew_scenario_id": scenarioID,
	}
	st1, raw1 := amCLI.post("tasks", autoPayload)
	if st1 != http.StatusOK {
		t.Fatalf("initial auto-entry create status=%d body=%s", st1, raw1)
	}
	var created1 agentapi.AgentCreateTaskResponse
	decode(t, raw1, &created1)
	if created1.AssigneeAgentId == nil || *created1.AssigneeAgentId != alphaID {
		t.Fatalf("expected auto-entry assignee Alpha (%s), got %v", alphaID, created1.AssigneeAgentId)
	}

	// 3. Switch scenario entry from Alpha -> Beta.
	currentEntry = betaID
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Switch entry to Beta"}, "")
	if status != http.StatusOK {
		t.Fatalf("diag2 status=%d body=%s", status, body)
	}
	var diag2 httpapi.CrewDiagnoseResponse
	decode(t, body, &diag2)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag2.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag2.CrewStateVersion,
		"selected_operation_ids": []string{"op_sc"},
	}, "n2-apply-beta")
	if status != http.StatusOK {
		t.Fatalf("apply2 status=%d body=%s", status, body)
	}
	var rev2 httpapi.CrewApplyResponse
	decode(t, body, &rev2)

	// 4. Retry EXACT same auto-entry request -> MUST replay original task 200 (NOT 409!).
	stReplaySwitch, rawReplaySwitch := amCLI.post("tasks", autoPayload)
	if stReplaySwitch != http.StatusOK {
		t.Fatalf("auto-entry replay after entry switch must return 200, got status=%d body=%s", stReplaySwitch, rawReplaySwitch)
	}
	var replayedSwitch agentapi.AgentCreateTaskResponse
	decode(t, rawReplaySwitch, &replayedSwitch)
	if replayedSwitch.TaskId != created1.TaskId || replayedSwitch.AssigneeAgentId == nil || *replayedSwitch.AssigneeAgentId != alphaID {
		t.Fatalf("replay mismatch after switch: got %+v want task=%s assignee=%s", replayedSwitch, created1.TaskId, alphaID)
	}

	// 5. Undo both revisions AND archive Alpha -> retry EXACT same request STILL returns original task 200!
	if st, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+rev2.Revision.Id+"/undo", map[string]any{"expected_crew_version": rev2.CrewStateVersion}, "n2-undo-2"); st != http.StatusOK {
		t.Fatalf("undo rev2 status=%d body=%s", st, b)
	}
	if st, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+rev1.Revision.Id+"/undo", map[string]any{"expected_crew_version": rev2.CrewStateVersion + 1}, "n2-undo-1"); st != http.StatusOK {
		t.Fatalf("undo rev1 status=%d body=%s", st, b)
	}
	if st, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+alpha.Actor.ID+"/archive", map[string]any{
		"expected_configuration_revision": alpha.ConfigurationRevision,
	}, "n2-archive-alpha"); st != http.StatusOK {
		t.Fatalf("archive Alpha status=%d body=%s", st, b)
	}
	stReplayUndo, rawReplayUndo := amCLI.post("tasks", autoPayload)
	if stReplayUndo != http.StatusOK {
		t.Fatalf("auto-entry replay after undo+archive must still return 200, got status=%d body=%s", stReplayUndo, rawReplayUndo)
	}
	var replayedUndo agentapi.AgentCreateTaskResponse
	decode(t, rawReplayUndo, &replayedUndo)
	if replayedUndo.TaskId != created1.TaskId {
		t.Fatalf("replay mismatch after undo+archive: got %s want %s", replayedUndo.TaskId, created1.TaskId)
	}

	// 6. Reusing the same invocation_id with an EXPLICIT target agent_id MUST return 409 idempotency_conflict!
	stExplicitConflict, rawExplicitConflict := amCLI.post("tasks", map[string]any{
		"invocation_id":    invID,
		"name":             "Auto entry task",
		"requirement":      "Execute auto entry task.",
		"agent_id":         betaID,
		"crew_scenario_id": scenarioID,
	})
	if stExplicitConflict != http.StatusConflict {
		t.Fatalf("reusing auto-entry invocation_id with explicit agent_id must return 409, got status=%d body=%s", stExplicitConflict, rawExplicitConflict)
	}
}

func TestCrewReviewN3_ReviewRevisionIsolationCompletedOnlyAndWorkItemLink(t *testing.T) {
	allowParallelIntegrationTest(t)

	var alphaID, betaID string
	diagMode := "rev1"
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			role := httpapi.CrewRoleSpecialist
			modeAsk := httpapi.CrewHandoffAskUserFirst
			evIDs := []string{}
			if len(in.Evidence.Items) > 0 {
				evIDs = []string{in.Evidence.Items[0].EvidenceId}
			}
			var ops []httpapi.CrewProposedOperation
			switch diagMode {
			case "rev1", "rev3":
				ops = []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_sc",
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   "Review Scoped Flow",
						BeforeSummary: "None",
						AfterSummary:  "Create Review Scoped Flow",
						ImpactScope:   "New tasks only",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr("n3_sc"),
							ScenarioName:      ptrStr("Review Scoped Flow"),
							TemplateKind:      &tpl,
							EntryAgentActorId: ptrStr(alphaID),
						},
					},
					{
						OperationId:   "op_role_beta",
						Kind:          httpapi.CrewOpSetScenarioRole,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetHelper,
						TargetActorId: ptrStr(betaID),
						TargetLabel:   "Beta",
						BeforeSummary: "None",
						AfterSummary:  "Beta assists",
						ImpactScope:   "New tasks only",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:    ptrStr("n3_sc"),
							RoleKind:       &role,
							Responsibility: ptrStr("Assist Alpha"),
							HandoffMode:    &modeAsk,
						},
					},
				}
			case "rev2_remove_role":
				ops = []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_rm_beta",
						Kind:          httpapi.CrewOpRemoveScenarioRole,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetHelper,
						TargetActorId: ptrStr(betaID),
						TargetLabel:   "Beta",
						BeforeSummary: "Beta assists",
						AfterSummary:  "Remove Beta role",
						ImpactScope:   "New tasks only",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("n3_sc"),
						},
					},
				}
			}
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           fmt.Sprintf("n3_%s_%d", diagMode, call),
				Headline:            "Revision " + diagMode,
				Summary:             "Apply " + diagMode,
				Operations:          ops,
				ModelUsed:           "controlled-review-model",
			}, nil
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)
	alpha := createTestHelper(t, env, alice, "Alpha", "Entry", "Only test.", "n3-alpha")
	beta := createTestHelper(t, env, alice, "Beta", "Role", "Only test.", "n3-beta")
	alphaID, betaID = alpha.Actor.ID, beta.Actor.ID

	// 1. Apply Rev 1 (scenario + Beta role).
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Create n3_sc"}, "")
	if status != http.StatusOK {
		t.Fatalf("diag1 status=%d body=%s", status, body)
	}
	var diag1 httpapi.CrewDiagnoseResponse
	decode(t, body, &diag1)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag1.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag1.CrewStateVersion,
		"selected_operation_ids": []string{"op_sc", "op_role_beta"},
	}, "n3-apply-1")
	if status != http.StatusOK {
		t.Fatalf("apply1 status=%d body=%s", status, body)
	}
	var rev1 httpapi.CrewApplyResponse
	decode(t, body, &rev1)
	scenarioID := rev1.Scenarios[0].Id

	amMgmtID, amRoomID := lookupAnotherMeMgmtAndRoom(t, pool)
	amIssued, err := agentcredential.New(pool).IssueManaged(t.Context(), amMgmtID, "b6 anotherme cli")
	if err != nil {
		t.Fatal(err)
	}
	amCLI := agentCommandCaller{t: t, env: env, token: amIssued.AccessToken}.in("room", amRoomID)

	// 2. Dispatch Task 1 via /tasks under Rev 1 -> MUST link work_item_id AND NOT count while running!
	st1, raw1 := amCLI.post("tasks", map[string]any{
		"invocation_id":    agentInvocation("n3-task-1"),
		"name":             "Rev1 task",
		"requirement":      "Run rev1 task.",
		"crew_scenario_id": scenarioID,
	})
	if st1 != http.StatusOK {
		t.Fatalf("task1 status=%d body=%s", st1, raw1)
	}
	var task1 agentapi.AgentCreateTaskResponse
	decode(t, raw1, &task1)

	var obs1ID, obs1Rev string
	var obs1WI *string
	if err := pool.QueryRow(t.Context(), `
		SELECT id, COALESCE(crew_revision_id, ''), work_item_id
		FROM crew_task_observations
		WHERE tenant_id=$1 AND crew_revision_id=$2
	`, acmeTenant, rev1.Revision.Id).Scan(&obs1ID, &obs1Rev, &obs1WI); err != nil {
		t.Fatalf("query obs1: %v", err)
	}
	if obs1WI == nil || *obs1WI != task1.TaskId {
		t.Fatalf("task create observation must store work_item_id=%s, got %v", task1.TaskId, obs1WI)
	}

	// Running observation MUST NOT count toward comparable tasks or readiness!
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+rev1.Revision.Id+"/review", nil, "")
	if status != http.StatusOK {
		t.Fatalf("review1 running status=%d body=%s", status, body)
	}
	var rev1Running httpapi.CrewRevisionReview
	decode(t, body, &rev1Running)
	if rev1Running.After.ComparableTaskCount != 0 || rev1Running.Readiness != httpapi.CrewReviewInsufficientData {
		t.Fatalf("running task must not be counted as completed comparable task: %+v", rev1Running)
	}

	// Mark Obs 1 completed -> count becomes 1 (still insufficient_data because min=2).
	if st, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/observations/"+obs1ID+"/outcome", map[string]any{"status": "completed"}, ""); st != http.StatusOK {
		t.Fatalf("complete obs1 status=%d body=%s", st, b)
	}

	// 3. Apply Rev 2 (ONLY remove_scenario_role Beta) -> MUST update scenario's active_revision_id to rev2!
	diagMode = "rev2_remove_role"
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Remove Beta role"}, "")
	if status != http.StatusOK {
		t.Fatalf("diag2 status=%d body=%s", status, body)
	}
	var diag2 httpapi.CrewDiagnoseResponse
	decode(t, body, &diag2)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag2.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag2.CrewStateVersion,
		"selected_operation_ids": []string{"op_rm_beta"},
	}, "n3-apply-2")
	if status != http.StatusOK {
		t.Fatalf("apply2 status=%d body=%s", status, body)
	}
	var rev2 httpapi.CrewApplyResponse
	decode(t, body, &rev2)

	// 4. Dispatch Task 2 via /agents/dispatch (mode: task) under Rev 2 -> MUST link work_item_id AND crew_revision_id == rev2!
	st2, raw2 := amCLI.post("agents/dispatch", map[string]any{
		"invocation_id":    agentInvocation("n3-task-2"),
		"agent_id":         alphaID,
		"mode":             "task",
		"name":             "Rev2 task",
		"content":          "Run rev2 task.",
		"crew_scenario_id": scenarioID,
	})
	if st2 != http.StatusOK {
		t.Fatalf("task2 status=%d body=%s", st2, raw2)
	}
	var task2 agentapi.AgentDispatchResponse
	decode(t, raw2, &task2)

	var obs2ID string
	var obs2WI *string
	if err := pool.QueryRow(t.Context(), `
		SELECT id, work_item_id
		FROM crew_task_observations
		WHERE tenant_id=$1 AND crew_revision_id=$2
	`, acmeTenant, rev2.Revision.Id).Scan(&obs2ID, &obs2WI); err != nil {
		t.Fatalf("remove_scenario_role must update active_revision_id so obs2 belongs to rev2 (%s): %v", rev2.Revision.Id, err)
	}
	if obs2WI == nil || task2.TaskId == nil || *obs2WI != *task2.TaskId {
		t.Fatalf("dispatch(task) observation must store work_item_id=%v, got %v", task2.TaskId, obs2WI)
	}
	if st, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/observations/"+obs2ID+"/outcome", map[string]any{"status": "completed"}, ""); st != http.StatusOK {
		t.Fatalf("complete obs2 status=%d body=%s", st, b)
	}

	// 5. Rev 1 review MUST count ONLY Rev 1's 1 task (NOT Rev 2's!), and Rev 2 review MUST count ONLY Rev 2's 1 task!
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+rev1.Revision.Id+"/review", nil, "")
	if status != http.StatusOK {
		t.Fatalf("review1 after rev2 status=%d body=%s", status, body)
	}
	var rev1AfterRev2 httpapi.CrewRevisionReview
	decode(t, body, &rev1AfterRev2)
	if rev1AfterRev2.After.ComparableTaskCount != 1 || rev1AfterRev2.Readiness != httpapi.CrewReviewInsufficientData {
		t.Fatalf("rev1 review must NOT double-count rev2 observations: got %+v", rev1AfterRev2)
	}

	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+rev2.Revision.Id+"/review", nil, "")
	if status != http.StatusOK {
		t.Fatalf("review2 status=%d body=%s", status, body)
	}
	var rev2Review httpapi.CrewRevisionReview
	decode(t, body, &rev2Review)
	if rev2Review.After.ComparableTaskCount != 1 {
		t.Fatalf("rev2 review must count 1 task, got %+v", rev2Review)
	}

	// 6. Undo Rev 2 and Rev 1, recreate the SAME scenario_key in Rev 3, dispatch & complete Task 3:
	//    Rev 1 MUST still count ONLY 1 task (never absorbing Rev 3's observations across undo+recreate!).
	if st, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+rev2.Revision.Id+"/undo", map[string]any{"expected_crew_version": rev2.CrewStateVersion}, "n3-undo-2"); st != http.StatusOK {
		t.Fatalf("undo rev2 status=%d body=%s", st, b)
	}
	if st, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+rev1.Revision.Id+"/undo", map[string]any{"expected_crew_version": rev2.CrewStateVersion + 1}, "n3-undo-1"); st != http.StatusOK {
		t.Fatalf("undo rev1 status=%d body=%s", st, b)
	}
	diagMode = "rev3"
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Recreate n3_sc"}, "")
	if status != http.StatusOK {
		t.Fatalf("diag3 status=%d body=%s", status, body)
	}
	var diag3 httpapi.CrewDiagnoseResponse
	decode(t, body, &diag3)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag3.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag3.CrewStateVersion,
		"selected_operation_ids": []string{"op_sc", "op_role_beta"},
	}, "n3-apply-3")
	if status != http.StatusOK {
		t.Fatalf("apply3 status=%d body=%s", status, body)
	}
	var rev3 httpapi.CrewApplyResponse
	decode(t, body, &rev3)
	st3, raw3 := amCLI.post("tasks", map[string]any{
		"invocation_id":    agentInvocation("n3-task-3"),
		"name":             "Rev3 task",
		"requirement":      "Run rev3 task after undo+recreate.",
		"crew_scenario_id": rev3.Scenarios[0].Id,
	})
	if st3 != http.StatusOK {
		t.Fatalf("task3 status=%d body=%s", st3, raw3)
	}
	var obs3ID string
	if err := pool.QueryRow(t.Context(), `SELECT id FROM crew_task_observations WHERE tenant_id=$1 AND crew_revision_id=$2`, acmeTenant, rev3.Revision.Id).Scan(&obs3ID); err != nil {
		t.Fatalf("query obs3: %v", err)
	}
	if st, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/observations/"+obs3ID+"/outcome", map[string]any{"status": "completed"}, ""); st != http.StatusOK {
		t.Fatalf("complete obs3 status=%d body=%s", st, b)
	}
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+rev1.Revision.Id+"/review", nil, "")
	if status != http.StatusOK {
		t.Fatalf("review1 after rev3 status=%d body=%s", status, body)
	}
	var rev1AfterRev3 httpapi.CrewRevisionReview
	decode(t, body, &rev1AfterRev3)
	if rev1AfterRev3.After.ComparableTaskCount != 1 {
		t.Fatalf("rev1 review must stay at 1 after undo+recreate rev3, got %+v", rev1AfterRev3)
	}
}

func TestCrewReviewN4_UnrelatedAdjacentAndParallelTasksNotFalseHandoffs(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, nil)
	alice := env.login("alice", alicePassword)
	alpha := createTestHelper(t, env, alice, "Alpha", "Helper A", "Only test.", "n4-alpha")
	beta := createTestHelper(t, env, alice, "Beta", "Helper B", "Only test.", "n4-beta")

	ctx := t.Context()
	now := time.Now().UTC()

	// 1. Two completely unrelated single-assignee work items created 1 hour apart (no handoff/reassignment).
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_items (id, tenant_id, number, kind, title, description, state, created_by_actor_id, updated_by_actor_id, created_at, updated_at)
		VALUES
			('wi_n4_adj_1', $1, 9401, 'task', 'Unrelated task A', 'Task A', 'open', 'actor_acme_alice', 'actor_acme_alice', NOW() - INTERVAL '2 hours', NOW() - INTERVAL '2 hours'),
			('wi_n4_adj_2', $1, 9402, 'task', 'Unrelated task B', 'Task B', 'open', 'actor_acme_alice', 'actor_acme_alice', NOW() - INTERVAL '1 hour', NOW() - INTERVAL '1 hour')
	`, acmeTenant); err != nil {
		t.Fatalf("seed unrelated tasks: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_item_assignments (work_item_id, tenant_id, actor_id, assigned_by_actor_id, assigned_at)
		VALUES
			('wi_n4_adj_1', $1, $2, 'actor_acme_alice', NOW() - INTERVAL '2 hours'),
			('wi_n4_adj_2', $1, $3, 'actor_acme_alice', NOW() - INTERVAL '1 hour')
	`, acmeTenant, alpha.Actor.ID, beta.Actor.ID); err != nil {
		t.Fatalf("seed unrelated assignments: %v", err)
	}

	// 2. One work item with simultaneous parallel assignees [Alpha, Beta] and NO ordered transfer activity.
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_items (id, tenant_id, number, kind, title, description, state, created_by_actor_id, updated_by_actor_id, created_at, updated_at)
		VALUES ('wi_n4_parallel', $1, 9403, 'task', 'Parallel collaboration', 'Both work together', 'open', 'actor_acme_alice', 'actor_acme_alice', NOW() - INTERVAL '30 minutes', NOW() - INTERVAL '30 minutes')
	`, acmeTenant); err != nil {
		t.Fatalf("seed parallel task: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_item_assignments (work_item_id, tenant_id, actor_id, assigned_by_actor_id, assigned_at)
		VALUES
			('wi_n4_parallel', $1, $2, 'actor_acme_alice', NOW() - INTERVAL '30 minutes'),
			('wi_n4_parallel', $1, $3, 'actor_acme_alice', NOW() - INTERVAL '30 minutes')
	`, acmeTenant, alpha.Actor.ID, beta.Actor.ID); err != nil {
		t.Fatalf("seed parallel assignments: %v", err)
	}

	bundle, err := crew.ExtractEvidence(ctx, store.New(pool), acmeTenant, "actor_acme_alice", 28, now)
	if err != nil {
		t.Fatalf("ExtractEvidence: %v", err)
	}
	for _, item := range bundle.Items {
		if item.Kind == httpapi.CrewEvidenceManualHandoffPattern {
			t.Fatalf("unrelated adjacent tasks and parallel assignees must NOT fabricate manual_handoff_pattern: %+v", item)
		}
	}
	if bundle.BaselineMetrics.ManualHandoffCount != 0 {
		t.Fatalf("expected ManualHandoffCount=0 for unrelated/parallel tasks, got %d", bundle.BaselineMetrics.ManualHandoffCount)
	}

	// 3. Now add a REAL ordered reassignment (Alpha initially -> later assignment_added Beta) -> MUST produce manual_handoff_pattern!
	seedWorkItemWithReassignment(t, pool, "wi_n4_real_xfer", "Real handoff task", alpha.Actor.ID, beta.Actor.ID)
	bundle2, err := crew.ExtractEvidence(ctx, store.New(pool), acmeTenant, "actor_acme_alice", 28, now)
	if err != nil {
		t.Fatalf("ExtractEvidence after real transfer: %v", err)
	}
	foundRealHandoff := false
	for _, item := range bundle2.Items {
		if item.Kind == httpapi.CrewEvidenceManualHandoffPattern {
			foundRealHandoff = true
			if item.Numerator == nil || *item.Numerator != 1 {
				t.Fatalf("expected exactly 1 real sequential transfer, got %+v", item)
			}
		}
	}
	if !foundRealHandoff || bundle2.BaselineMetrics.ManualHandoffCount != 1 {
		t.Fatalf("expected real ordered transfer to record ManualHandoffPattern & ManualHandoffCount=1, found=%v count=%d", foundRealHandoff, bundle2.BaselineMetrics.ManualHandoffCount)
	}
}

func TestCrewReviewN6_RepeatUndoWithNewKeyReturns409Not500(t *testing.T) {
	allowParallelIntegrationTest(t)

	diag := &scriptedCrewDiagnoser{
		handler: func(_ int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			tpl := httpapi.CrewEffectiveTemplateExpertPanel
			slot := httpapi.CrewGroupSlotOngoingHelp
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           "n6_undo",
				Headline:            "Create undoable group",
				Summary:             "Create group to test repeat undo error code.",
				Operations: []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_g",
						Kind:          httpapi.CrewOpUpsertGroup,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetGroup,
						TargetLabel:   "N6 Group",
						BeforeSummary: "None",
						AfterSummary:  "Create N6 Group",
						ImpactScope:   "Grouping only",
						EvidenceIds:   []string{},
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey:     ptrStr("n6_grp"),
							GroupName:    ptrStr("N6 Group"),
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
	_ = createTestHelper(t, env, alice, "Alpha", "Helper", "Only test.", "n6-alpha")

	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{"focus_prompt": "Create N6 group"}, "")
	if status != http.StatusOK {
		t.Fatalf("diag status=%d body=%s", status, body)
	}
	var diagResp httpapi.CrewDiagnoseResponse
	decode(t, body, &diagResp)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagResp.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diagResp.CrewStateVersion,
		"selected_operation_ids": []string{"op_g"},
	}, "n6-apply")
	if status != http.StatusOK {
		t.Fatalf("apply status=%d body=%s", status, body)
	}
	var applied httpapi.CrewApplyResponse
	decode(t, body, &applied)

	// 1. First undo succeeds (v2 -> v3).
	undoReq := map[string]any{"expected_crew_version": applied.CrewStateVersion}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+applied.Revision.Id+"/undo", undoReq, "n6-undo-1")
	if status != http.StatusOK {
		t.Fatalf("first undo status=%d body=%s", status, body)
	}
	var undone httpapi.CrewUndoResponse
	decode(t, body, &undone)

	// 2. Same key replay returns 200 + Idempotent-Replay: true.
	stRep, hdrRep, repBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+applied.Revision.Id+"/undo", undoReq, "n6-undo-1")
	if stRep != http.StatusOK || hdrRep.Get("Idempotent-Replay") != "true" {
		t.Fatalf("same-key undo replay failed: status=%d hdr=%q body=%s", stRep, hdrRep.Get("Idempotent-Replay"), repBody)
	}

	// 3. New key at latest version MUST return 409 CREW_REVISION_ALREADY_UNDONE (NOT 500!) and keep state_version unchanged!
	stSecond, _, secondBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+applied.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": undone.CrewStateVersion,
	}, "n6-undo-2")
	if stSecond != http.StatusConflict || !strings.Contains(string(secondBody), "CREW_REVISION_ALREADY_UNDONE") {
		t.Fatalf("second undo with new key must return 409 CREW_REVISION_ALREADY_UNDONE, got status=%d body=%s", stSecond, secondBody)
	}
	var ver int64
	if err := pool.QueryRow(t.Context(), `SELECT state_version FROM crew_owner_states WHERE tenant_id=$1 AND owner_actor_id='actor_acme_alice'`, acmeTenant).Scan(&ver); err != nil {
		t.Fatal(err)
	}
	if ver != undone.CrewStateVersion {
		t.Fatalf("state_version must remain %d, got %d", undone.CrewStateVersion, ver)
	}
}

func TestCrewReviewConcurrency_DispatchReadsAtomicConsistentScenario(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, nil)
	alice := env.login("alice", alicePassword)
	alpha := createTestHelper(t, env, alice, "Alpha", "Entry A", "Only test.", "conc-alpha")
	beta := createTestHelper(t, env, alice, "Beta", "Entry B", "Only test.", "conc-beta")

	ctx := t.Context()
	const scnID = "cscn_conc_atomic"
	if _, err := pool.Exec(ctx, `
		INSERT INTO crew_owner_states (tenant_id, owner_actor_id, state_version)
		VALUES ($1, 'actor_acme_alice', 2)
		ON CONFLICT (tenant_id, owner_actor_id) DO UPDATE SET state_version = 2
	`, acmeTenant); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO crew_scenarios (id, tenant_id, owner_actor_id, scenario_key, name, template_kind, focus_area, entry_agent_actor_id)
		VALUES ($1, $2, 'actor_acme_alice', 'conc_sc', 'Concurrent Scenario', 'expert_panel', '', $3)
	`, scnID, acmeTenant, alpha.Actor.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO crew_scenario_roles (scenario_id, tenant_id, owner_actor_id, agent_actor_id, role_kind, responsibility, handoff_mode, ordinal)
		VALUES ($1, $2, 'actor_acme_alice', $3, 'coordinator', 'Version 2 Alpha role', 'ask_user_first', 0)
	`, scnID, acmeTenant, alpha.Actor.ID); err != nil {
		t.Fatal(err)
	}

	// Tx1 simulates ApplySuggestion: locks crew_owner_states FOR UPDATE, updates scenario entry & roles & bumps version to 3,
	// pausing before commit while Tx2 calls crew.ResolveScenarioPlanInTx.
	tx1, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx1.Rollback(ctx) }()

	if _, err := store.New(tx1).LockCrewOwnerState(ctx, store.LockCrewOwnerStateParams{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := tx1.Exec(ctx, `UPDATE crew_scenarios SET entry_agent_actor_id=$1, revision=revision+1 WHERE id=$2`, beta.Actor.ID, scnID); err != nil {
		t.Fatal(err)
	}
	if _, err := tx1.Exec(ctx, `DELETE FROM crew_scenario_roles WHERE scenario_id=$1`, scnID); err != nil {
		t.Fatal(err)
	}
	if _, err := tx1.Exec(ctx, `
		INSERT INTO crew_scenario_roles (scenario_id, tenant_id, owner_actor_id, agent_actor_id, role_kind, responsibility, handoff_mode, ordinal)
		VALUES ($1, $2, 'actor_acme_alice', $3, 'coordinator', 'Version 3 Beta role', 'ask_user_first', 0)
	`, scnID, acmeTenant, beta.Actor.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.New(tx1).BumpCrewOwnerStateVersion(ctx, store.BumpCrewOwnerStateVersionParams{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
	}); err != nil {
		t.Fatal(err)
	}

	// Start Tx2 while Tx1 holds crew_owner_states FOR UPDATE.
	// With LockCrewOwnerStateShared, Tx2 MUST block until Tx1 commits (proving serialization with Apply/Undo)
	// and then read the complete v3 state (entry=Beta, roles=[Beta], version=3) — NEVER a torn v2/v3 mix!
	var (
		wg        sync.WaitGroup
		tx2Plan   crew.ScenarioExecutionPlan
		tx2Err    error
		tx2DoneCh = make(chan struct{})
	)
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer close(tx2DoneCh)
		tx2, bErr := pool.Begin(context.Background())
		if bErr != nil {
			tx2Err = bErr
			return
		}
		defer func() { _ = tx2.Rollback(context.Background()) }()
		tx2Plan, tx2Err = crew.ResolveScenarioPlanInTx(context.Background(), store.New(tx2), acmeTenant, "actor_acme_alice", scnID)
	}()

	select {
	case <-tx2DoneCh:
		t.Fatalf("ResolveScenarioPlanInTx did not synchronize on crew_owner_states lock while writer held FOR UPDATE (returned early with v=%d entry=%s)", tx2Plan.CrewStateVersion, tx2Plan.EntryActorID)
	case <-time.After(150 * time.Millisecond):
		// Good: Tx2 is properly blocked on crew_owner_states FOR SHARE while Tx1 holds FOR UPDATE.
	}

	if err := tx1.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	wg.Wait()
	if tx2Err != nil {
		t.Fatalf("Tx2 ResolveScenarioPlanInTx failed: %v", tx2Err)
	}
	if tx2Plan.CrewStateVersion != 3 || tx2Plan.EntryActorID != beta.Actor.ID || len(tx2Plan.Roles) != 1 || tx2Plan.Roles[0].ActorId != beta.Actor.ID {
		t.Fatalf("Tx2 must observe complete consistent v3 state (entry=Beta, roles=[Beta]), got %+v", tx2Plan)
	}
}
