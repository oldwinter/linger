package integration_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	internalapi "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestCrewLifeWheel_TemplatesFocusAreasMixedDryRunApplyUndoReviewAndBoundaries(t *testing.T) {
	allowParallelIntegrationTest(t)

	var healthCoachID, careerLeadID, familyPlanID, familyCalID, errandsID string
	mode := "cold"
	diag := &scriptedCrewDiagnoser{
		handler: func(_ int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			evIDs := make([]string, 0, len(input.Evidence.Items))
			for _, item := range input.Evidence.Items {
				evIDs = append(evIDs, item.EvidenceId)
			}
			switch mode {
			case "cold":
				return crew.DiagnosisDraft{
					Verdict:               httpapi.CrewVerdictNeedsInput,
					RecommendedTemplate:   httpapi.CrewEffectiveTemplateLifeWheel,
					MatterKey:             "life_wheel_cold_start",
					Headline:              "Let us pick which life area to organize first",
					Summary:               "There are no recent task records yet, so nothing is scored or changed automatically.",
					ClarifyingQuestion:    "For Health and Family, which recurring routine would you like your existing helpers to coordinate first?",
					SuggestedFocusPrompts: []string{"Weekly family outings", "Daily workout and meal check-in"},
					ModelUsed:             "controlled-test-model",
				}, nil

			case "bad_overwrite_career":
				tpl := httpapi.CrewEffectiveTemplateLifeWheel
				fam := httpapi.CrewLifeWheelAreaFamily
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           "bad_overwrite",
					Headline:            "Attempt to reuse career scenario key",
					Summary:             "Must be blocked by focus_area guard.",
					Operations: []httpapi.CrewProposedOperation{{
						OperationId:   "op_bad_overwrite",
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   "Weekly Work",
						BeforeSummary: "Existing career scenario",
						AfterSummary:  "Overwrite as family",
						ImpactScope:   "Should fail closed",
						EvidenceIds:   evIDs[:1],
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr("weekly_work"),
							ScenarioName:      ptrStr("Hijacked Work"),
							TemplateKind:      &tpl,
							FocusArea:         &fam,
							EntryAgentActorId: ptrStr(familyPlanID),
						},
					}},
					ModelUsed: "controlled-test-model",
				}, nil

			case "bad_untagged_mixed":
				tplMixed := httpapi.CrewEffectiveTemplateMixed
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tplMixed,
					MatterKey:           "bad_untagged_mixed",
					Headline:            "Attempt mixed operation without focus_area",
					Summary:             "Must fail closed when focus_areas are selected.",
					Operations: []httpapi.CrewProposedOperation{{
						OperationId:   "op_bad_mixed",
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  tplMixed,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   "Untagged Mixed",
						BeforeSummary: "None",
						AfterSummary:  "Untagged scenario",
						ImpactScope:   "Should fail closed",
						EvidenceIds:   evIDs[:1],
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr("weekly_family"),
							ScenarioName:      ptrStr("Untagged Family"),
							TemplateKind:      &tplMixed,
							EntryAgentActorId: ptrStr(familyPlanID),
						},
					}},
					ModelUsed: "controlled-test-model",
				}, nil

			case "career_seed":
				tpl := httpapi.CrewEffectiveTemplateLifeWheel
				career := httpapi.CrewLifeWheelAreaCareer
				slot := httpapi.CrewGroupSlotOngoingHelp
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           "career_weekly_focus",
					Headline:            "Keep career planning organized under one helper",
					Summary:             "Grounded in career task records.",
					Facts: []httpapi.CrewFact{{
						Statement:   "Career planning records show repeated follow-ups.",
						Basis:       httpapi.CrewFactObserved,
						EvidenceIds: evIDs[:1],
					}},
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId:   "op_career_grp",
							Kind:          httpapi.CrewOpUpsertGroup,
							TemplateLens:  tpl,
							TargetKind:    httpapi.CrewOpTargetGroup,
							TargetLabel:   "Career Desk",
							BeforeSummary: "No career group",
							AfterSummary:  "Group Career Lead",
							ImpactScope:   "Grouping only",
							EvidenceIds:   evIDs[:1],
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								GroupKey:       ptrStr("career_desk"),
								GroupName:      ptrStr("Career Desk"),
								PurposeSlot:    &slot,
								TemplateKind:   &tpl,
								FocusArea:      &career,
								MemberActorIds: &[]string{careerLeadID},
							},
						},
						{
							OperationId:   "op_career_scn",
							Kind:          httpapi.CrewOpUpsertScenario,
							TemplateLens:  tpl,
							TargetKind:    httpapi.CrewOpTargetScenario,
							TargetLabel:   "Career planning",
							BeforeSummary: "No career scenario",
							AfterSummary:  "Career Lead coordinates career planning",
							ImpactScope:   "New career tasks only",
							EvidenceIds:   evIDs[:1],
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey:       ptrStr("weekly_work"),
								ScenarioName:      ptrStr("Career planning"),
								TemplateKind:      &tpl,
								FocusArea:         &career,
								GroupKey:          ptrStr("career_desk"),
								EntryAgentActorId: ptrStr(careerLeadID),
							},
						},
					},
					ModelUsed: "controlled-test-model",
				}, nil

			case "family_health_mixed":
				tplWheel := httpapi.CrewEffectiveTemplateLifeWheel
				tplPanel := httpapi.CrewEffectiveTemplateExpertPanel
				tplMixed := httpapi.CrewEffectiveTemplateMixed
				fam := httpapi.CrewLifeWheelAreaFamily
				health := httpapi.CrewLifeWheelAreaHealth
				slot := httpapi.CrewGroupSlotOngoingHelp
				roleCoord := httpapi.CrewRoleCoordinator
				modeAsk := httpapi.CrewHandoffAskUserFirst
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tplMixed,
					MatterKey:           "family_and_health_mixed",
					Headline:            "Coordinate family weekends and keep health check-ins optional",
					Summary:             "Combines Life Wheel area focus with Expert Panel coordination for Family, plus an optional Health group.",
					Facts: []httpapi.CrewFact{{
						Statement:   fmt.Sprintf("Observed %d usage evidence items across family and health.", len(evIDs)),
						Basis:       httpapi.CrewFactObserved,
						EvidenceIds: evIDs[:1],
					}},
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId:   "op_family_grp",
							Kind:          httpapi.CrewOpUpsertGroup,
							TemplateLens:  tplWheel,
							TargetKind:    httpapi.CrewOpTargetGroup,
							TargetLabel:   "Family Circle",
							BeforeSummary: "No family group",
							AfterSummary:  "Group Weekend Planner and Family Calendar under Family",
							ImpactScope:   "Grouping only",
							EvidenceIds:   evIDs[:1],
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								GroupKey:       ptrStr("family_circle"),
								GroupName:      ptrStr("Family Circle"),
								PurposeSlot:    &slot,
								TemplateKind:   &tplWheel,
								FocusArea:      &fam,
								MemberActorIds: &[]string{familyPlanID, familyCalID},
							},
						},
						{
							OperationId:   "op_family_scn",
							Kind:          httpapi.CrewOpUpsertScenario,
							TemplateLens:  tplPanel,
							TargetKind:    httpapi.CrewOpTargetScenario,
							TargetLabel:   "Weekly Family Outings",
							BeforeSummary: "Manual transfers between planner and calendar",
							AfterSummary:  "Weekend Planner enters and confirms handoff to Family Calendar",
							ImpactScope:   "New family weekend tasks only",
							EvidenceIds:   evIDs[:1],
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey:       ptrStr("weekly_family"),
								ScenarioName:      ptrStr("Weekly Family Outings"),
								TemplateKind:      &tplMixed,
								FocusArea:         &fam,
								GroupKey:          ptrStr("family_circle"),
								EntryAgentActorId: ptrStr(familyPlanID),
							},
						},
						{
							OperationId:   "op_family_role",
							Kind:          httpapi.CrewOpSetScenarioRole,
							TemplateLens:  tplPanel,
							TargetKind:    httpapi.CrewOpTargetHelper,
							TargetActorId: ptrStr(familyPlanID),
							TargetLabel:   "Weekend Planner",
							BeforeSummary: "No role",
							AfterSummary:  "Weekend Planner proposes options and asks before calendar handoff",
							ImpactScope:   "New family weekend tasks only",
							EvidenceIds:   evIDs[:1],
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey:      ptrStr("weekly_family"),
								FocusArea:        &fam,
								RoleKind:         &roleCoord,
								Responsibility:   ptrStr("Compare family outing options before scheduling"),
								HandoffToActorId: ptrStr(familyCalID),
								HandoffMode:      &modeAsk,
							},
						},
						{
							OperationId:   "op_health_optional",
							Kind:          httpapi.CrewOpUpsertGroup,
							TemplateLens:  tplWheel,
							TargetKind:    httpapi.CrewOpTargetGroup,
							TargetLabel:   "Health Rhythm",
							BeforeSummary: "No health group",
							AfterSummary:  "Group Health Coach under Health",
							ImpactScope:   "Grouping only",
							EvidenceIds:   evIDs[:1],
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								GroupKey:       ptrStr("health_rhythm"),
								GroupName:      ptrStr("Health Rhythm"),
								PurposeSlot:    &slot,
								TemplateKind:   &tplWheel,
								FocusArea:      &health,
								MemberActorIds: &[]string{healthCoachID},
							},
						},
					},
					ModelUsed: "controlled-test-model",
				}, nil

			default: // everyday life_assistant without focus_areas (backward compatibility)
				tplLife := httpapi.CrewEffectiveTemplateLifeAssistant
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tplLife,
					MatterKey:           "everyday_errands_scene",
					Headline:            "Keep daily errands in a concrete Life Assistant scene",
					Summary:             "Separate concrete daily errands from holistic Life Wheel areas.",
					Operations: []httpapi.CrewProposedOperation{{
						OperationId:   "op_errands_scn",
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  tplLife,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   "Daily Errands",
						BeforeSummary: "No daily errands scene",
						AfterSummary:  "Errands Helper handles bills, meals, and deliveries",
						ImpactScope:   "New errands tasks only",
						EvidenceIds:   evIDs[:1],
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr("daily_errands"),
							ScenarioName:      ptrStr("Daily Errands"),
							TemplateKind:      &tplLife,
							EntryAgentActorId: ptrStr(errandsID),
						},
					}},
					ModelUsed: "controlled-test-model",
				}, nil
			}
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)

	healthCoach := createTestHelper(t, env, alice, "Health Coach", "Tracks workouts and sleep habits", "You help with fitness habits.", "lw-health")
	careerLead := createTestHelper(t, env, alice, "Career Lead", "Organizes work projects", "You organize weekly career tasks.", "lw-career")
	familyPlan := createTestHelper(t, env, alice, "Weekend Planner", "Plans family outings", "You plan family outings.", "lw-fplan")
	familyCal := createTestHelper(t, env, alice, "Family Calendar", "Tracks family schedule", "You maintain family calendars.", "lw-fcal")
	errands := createTestHelper(t, env, alice, "Errands Helper", "Handles daily bills and errands", "You organize errands.", "lw-errands")
	healthCoachID = healthCoach.Actor.ID
	careerLeadID = careerLead.Actor.ID
	familyPlanID = familyPlan.Actor.ID
	familyCalID = familyCal.Actor.ID
	errandsID = errands.Actor.ID

	// 1. Overview exposes all 4 built-in templates with canonical 8 life_wheel areas; preferences saves all 4 simultaneously.
	status, _, body := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/overview", nil, "")
	if status != http.StatusOK {
		t.Fatalf("overview status=%d body=%s", status, body)
	}
	var overview httpapi.CrewOverview
	decode(t, body, &overview)
	if len(overview.Templates) != 4 || overview.Templates[3].Id != httpapi.CrewTemplateLifeWheel {
		t.Fatalf("expected 4 templates ending with life_wheel, got %+v", overview.Templates)
	}
	wantAreasJSON := `["health","career","finances","growth","family","intimacy","friends","leisure"]`
	gotAreasJSON, _ := json.Marshal(overview.Templates[3].DefaultFocusAreas)
	if string(gotAreasJSON) != wantAreasJSON {
		t.Fatalf("unexpected default_focus_areas: got=%s want=%s", gotAreasJSON, wantAreasJSON)
	}

	status, _, body = env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/crew/preferences", map[string]any{
		"preferred_templates": []string{"by_purpose", "expert_panel", "life_assistant", "life_wheel"},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("save 4 preferred_templates status=%d body=%s", status, body)
	}
	var prefs httpapi.CrewPreferences
	decode(t, body, &prefs)
	if len(prefs.PreferredTemplates) != 4 {
		t.Fatalf("expected all 4 preferred_templates persisted, got %+v", prefs.PreferredTemplates)
	}
	if st, _, _ := env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/crew/preferences", map[string]any{
		"preferred_templates": []string{"by_purpose", "expert_panel", "life_assistant", "life_wheel", "by_purpose"},
	}, ""); st != http.StatusBadRequest {
		t.Fatalf("expected 400 when >4 preferred_templates sent, got %d", st)
	}

	// 2. Empty evidence with focus_areas only -> needs_input clarifying question, 0 ops, no private chat scan.
	_, amRoomID := lookupAnotherMeMgmtAndRoom(t, pool)
	const secretPrivateChat = "PRIVATE_MEDICAL_NOTE_NEVER_SCAN_7733"
	if st, _, mb := env.request(alice, http.MethodPost, "/v0/rooms/"+amRoomID+"/messages", map[string]any{
		"raw_message": secretPrivateChat,
		"segments":    []map[string]any{{"type": "text", "content": secretPrivateChat}},
	}, "lw-secret-msg"); st != http.StatusCreated {
		t.Fatalf("seed private chat msg status=%d body=%s", st, mb)
	}

	mode = "cold"
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"template_lens": "life_wheel",
		"focus_areas":   []string{"health", "family"},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("cold life_wheel diagnose status=%d body=%s", status, body)
	}
	var coldResp httpapi.CrewDiagnoseResponse
	decode(t, body, &coldResp)
	if coldResp.Suggestion.Verdict != httpapi.CrewVerdictNeedsInput || len(coldResp.Suggestion.Operations) != 0 || coldResp.Suggestion.ClarifyingQuestion == nil {
		t.Fatalf("expected needs_input with 0 ops, got %+v", coldResp.Suggestion)
	}
	if coldResp.Suggestion.FocusAreas == nil || len(*coldResp.Suggestion.FocusAreas) != 2 {
		t.Fatalf("expected focus_areas echoed on suggestion, got %+v", coldResp.Suggestion.FocusAreas)
	}
	if strings.Contains(string(body), secretPrivateChat) {
		t.Fatal("private chat prose leaked into life_wheel diagnosis")
	}

	// 3. Seed career usage -> diagnose & apply career scenario weekly_work (focus_area=career).
	seedWorkItemWithReassignment(t, pool, "wi_lw_career_1", "Quarterly career roadmap", careerLeadID, errandsID)
	mode = "career_seed"
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"template_lens": "life_wheel",
		"focus_areas":   []string{"career"},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("career diagnose status=%d body=%s", status, body)
	}
	var careerDiag httpapi.CrewDiagnoseResponse
	decode(t, body, &careerDiag)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+careerDiag.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  careerDiag.CrewStateVersion,
		"selected_operation_ids": []string{"op_career_grp", "op_career_scn"},
	}, "lw-apply-career")
	if status != http.StatusOK {
		t.Fatalf("apply career status=%d body=%s", status, body)
	}
	var careerApplied httpapi.CrewApplyResponse
	decode(t, body, &careerApplied)
	if len(careerApplied.Scenarios) != 1 || careerApplied.Scenarios[0].FocusArea == nil || *careerApplied.Scenarios[0].FocusArea != httpapi.CrewLifeWheelAreaCareer {
		t.Fatalf("expected career focus_area persisted on weekly_work, got %+v", careerApplied.Scenarios)
	}

	// 4. Same-key cross-area overwrite and untagged mixed operation MUST fail closed when focus_areas=["family"].
	seedWorkItemWithReassignment(t, pool, "wi_lw_family_1", "Weekend family outing", familyPlanID, familyCalID)
	for _, badMode := range []string{"bad_overwrite_career", "bad_untagged_mixed"} {
		mode = badMode
		st, _, errBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
			"template_lens": "life_wheel",
			"focus_areas":   []string{"family"},
		}, "")
		if st != http.StatusBadGateway || !strings.Contains(string(errBody), "CREW_DIAGNOSIS_INVALID_OUTPUT") {
			t.Fatalf("mode %s must fail closed with 502 CREW_DIAGNOSIS_INVALID_OUTPUT, got status=%d body=%s", badMode, st, errBody)
		}
	}

	// 5. Mixed life_wheel + expert_panel diagnosis for ["family", "health"]:
	//    rehearse family subset with override -> before_route MUST NOT fall back to Career planning!
	mode = "family_health_mixed"
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"template_lens": "life_wheel",
		"focus_areas":   []string{"family", "health"},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("mixed diagnose status=%d body=%s", status, body)
	}
	var mixedDiag httpapi.CrewDiagnoseResponse
	decode(t, body, &mixedDiag)
	if mixedDiag.Suggestion.RecommendedTemplate != httpapi.CrewEffectiveTemplateMixed {
		t.Fatalf("expected mixed recommended_template, got %s", mixedDiag.Suggestion.RecommendedTemplate)
	}

	// Dry-run selecting health op while filtering focus_areas=["family"] MUST reject (400).
	if st, _, eb := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Plan family weekend",
		"suggestion_id":          mixedDiag.Suggestion.Id,
		"focus_areas":            []string{"family"},
		"selected_operation_ids": []string{"op_health_optional"},
	}, ""); st != http.StatusBadRequest {
		t.Fatalf("dry-run with unselected area op must return 400, got %d body=%s", st, eb)
	}

	// Dry-run explicitly targeting career scenario_key while filtering focus_areas=["family"] MUST reject (400).
	if st, _, eb := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request": "Plan family weekend",
		"focus_areas":    []string{"family"},
		"scenario_key":   "weekly_work",
	}, ""); st != http.StatusBadRequest {
		t.Fatalf("dry-run targeting unselected career scenario must return 400, got %d body=%s", st, eb)
	}

	// Valid family-only subset rehearsal with helper override: before_route must NOT leak Career planning!
	familyOps := []string{"op_family_grp", "op_family_scn", "op_family_role"}
	familyOverrides := []map[string]any{{"operation_id": "op_family_scn", "entry_agent_actor_id": familyCalID}}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Plan Saturday family park trip",
		"suggestion_id":          mixedDiag.Suggestion.Id,
		"focus_areas":            []string{"family"},
		"selected_operation_ids": familyOps,
		"operation_overrides":    familyOverrides,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("family dry-run status=%d body=%s", status, body)
	}
	var dryResp httpapi.CrewDryRunResponse
	decode(t, body, &dryResp)
	if dryResp.BeforeRoute.FocusArea != nil || dryResp.BeforeRoute.Mode != httpapi.CrewRouteModeManualHandoff {
		t.Fatalf("before_route must not fall back to unrelated career scenario, got %+v", dryResp.BeforeRoute)
	}
	if dryResp.AfterRoute.Mode != httpapi.CrewRouteModeCrewScenario || dryResp.AfterRoute.FocusArea == nil || *dryResp.AfterRoute.FocusArea != httpapi.CrewLifeWheelAreaFamily {
		t.Fatalf("after_route must preview family scenario, got %+v", dryResp.AfterRoute)
	}
	if len(dryResp.AfterRoute.Steps) < 2 || dryResp.AfterRoute.Steps[1].ActorId == nil || *dryResp.AfterRoute.Steps[1].ActorId != familyCalID {
		t.Fatalf("dry-run must reflect overridden entry helper Family Calendar, got steps=%+v", dryResp.AfterRoute.Steps)
	}

	// Partial apply of exact same familyOps + familyOverrides (omitting op_health_optional!) + duplicate idempotency check.
	applyBodyPayload := map[string]any{
		"expected_crew_version":  mixedDiag.CrewStateVersion,
		"selected_operation_ids": familyOps,
		"operation_overrides":    familyOverrides,
	}
	status, headers, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+mixedDiag.Suggestion.Id+"/apply", applyBodyPayload, "lw-apply-family")
	if status != http.StatusOK || headers.Get("Idempotent-Replay") != "" {
		t.Fatalf("family apply status=%d replay=%q body=%s", status, headers.Get("Idempotent-Replay"), body)
	}
	var famApplied httpapi.CrewApplyResponse
	decode(t, body, &famApplied)
	if len(famApplied.Groups) != 2 || len(famApplied.Scenarios) != 2 {
		t.Fatalf("expected career untouched + family created (health omitted), got groups=%d scenarios=%d", len(famApplied.Groups), len(famApplied.Scenarios))
	}
	var familyScenarioID string
	for _, sc := range famApplied.Scenarios {
		if sc.ScenarioKey == "weekly_family" {
			familyScenarioID = sc.Id
			if sc.FocusArea == nil || *sc.FocusArea != httpapi.CrewLifeWheelAreaFamily || sc.EntryAgentActorId != familyCalID {
				t.Fatalf("applied weekly_family must match dry-run focus_area and override, got %+v", sc)
			}
		}
		if sc.ScenarioKey == "weekly_work" && (sc.FocusArea == nil || *sc.FocusArea != httpapi.CrewLifeWheelAreaCareer) {
			t.Fatalf("existing career scenario must remain untouched, got %+v", sc)
		}
	}
	if familyScenarioID == "" {
		t.Fatal("missing applied weekly_family scenario")
	}

	// Duplicate confirmation replays idempotently; mismatched payload returns 409.
	stReplay, hdrReplay, _ := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+mixedDiag.Suggestion.Id+"/apply", applyBodyPayload, "lw-apply-family")
	if stReplay != http.StatusOK || hdrReplay.Get("Idempotent-Replay") != "true" {
		t.Fatalf("duplicate apply replay failed: status=%d hdr=%q", stReplay, hdrReplay.Get("Idempotent-Replay"))
	}
	if stMismatch, _, mb := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+mixedDiag.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  mixedDiag.CrewStateVersion,
		"selected_operation_ids": []string{"op_family_grp"},
	}, "lw-apply-family"); stMismatch != http.StatusConflict || !strings.Contains(string(mb), "IDEMPOTENCY_KEY_REUSED") {
		t.Fatalf("mismatched duplicate apply must return 409 IDEMPOTENCY_KEY_REUSED, got %d body=%s", stMismatch, mb)
	}

	// 6. Runtime route resolve & AgentIdentity project focus_area; General Agent denied (403); everyday life_assistant coexists without focus_areas.
	amMgmtID, _ := lookupAnotherMeMgmtAndRoom(t, pool)
	amIssued, err := agentcredential.New(pool).IssueManaged(t.Context(), amMgmtID, "lw-anotherme")
	if err != nil {
		t.Fatal(err)
	}
	genIssued, err := agentcredential.New(pool).IssueManaged(t.Context(), familyPlan.AgentManagementID, "lw-general")
	if err != nil {
		t.Fatal(err)
	}
	amCLI := agentCommandCaller{t: t, env: env, token: amIssued.AccessToken}.in("room", amRoomID)
	genCLI := agentCommandCaller{t: t, env: env, token: genIssued.AccessToken}.in("room", amRoomID)
	if st, _ := genCLI.post("crew/diagnose", map[string]any{"template_lens": "life_wheel", "focus_areas": []string{"family"}}); st != http.StatusForbidden {
		t.Fatalf("general agent must get 403 on life_wheel diagnose, got %d", st)
	}

	stRes, rawRes := amCLI.post("crew/resolve", map[string]any{"scenario_key": "weekly_family"})
	if stRes != http.StatusOK {
		t.Fatalf("resolve weekly_family status=%d body=%s", stRes, rawRes)
	}
	var resolved agentapi.CrewResolveRouteResponse
	decode(t, rawRes, &resolved)
	if resolved.FocusArea == nil || *resolved.FocusArea != agentapi.CrewLifeWheelAreaFamily || resolved.EntryAgentActorId == nil || *resolved.EntryAgentActorId != familyCalID {
		t.Fatalf("resolved route must carry family focus_area and overridden entry actor, got %+v", resolved)
	}

	idSt, idBody := doInternalGet(t, env.server.URL+"/v0/agents/"+amMgmtID+"/identity", teamHubInternalToken)
	if idSt != http.StatusOK {
		t.Fatalf("identity status=%d body=%s", idSt, idBody)
	}
	var amIdent internalapi.AgentIdentity
	decode(t, idBody, &amIdent)
	foundFamilyIdent := false
	for _, sc := range amIdent.CrewContext.Scenarios {
		if sc.ScenarioKey == "weekly_family" && sc.FocusArea != nil && *sc.FocusArea == internalapi.CrewLifeWheelAreaFamily {
			foundFamilyIdent = true
		}
	}
	if !foundFamilyIdent {
		t.Fatalf("AnotherMe AgentIdentity must project focus_area=family, got %+v", amIdent.CrewContext)
	}

	// Backward compatibility: life_assistant concrete daily scene without focus_areas coexists cleanly.
	mode = "life_assistant_everyday"
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"template_lens": "life_assistant",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("life_assistant diagnose status=%d body=%s", status, body)
	}
	var errandsDiag httpapi.CrewDiagnoseResponse
	decode(t, body, &errandsDiag)
	if errandsDiag.Suggestion.FocusAreas != nil {
		t.Fatalf("unscoped life_assistant suggestion should omit focus_areas, got %+v", errandsDiag.Suggestion.FocusAreas)
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+errandsDiag.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  errandsDiag.CrewStateVersion,
		"selected_operation_ids": []string{"op_errands_scn"},
	}, "lw-apply-errands")
	if status != http.StatusOK {
		t.Fatalf("apply errands status=%d body=%s", status, body)
	}
	var errandsApplied httpapi.CrewApplyResponse
	decode(t, body, &errandsApplied)

	// 7. Dispatch 2 tasks under weekly_family -> running stays insufficient_data -> completing both reaches ready -> submit keep_helpful feedback -> undo cleanly!
	obsIDs := make([]string, 0, 2)
	for i := 1; i <= 2; i++ {
		stDisp, _, dispBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/scenarios/"+familyScenarioID+"/dispatch", map[string]any{
			"title":       fmt.Sprintf("Family outing #%d", i),
			"requirement": "Compare park options and add to family calendar.",
			"mode":        "work_item",
		}, fmt.Sprintf("lw-disp-%d", i))
		if stDisp != http.StatusOK {
			t.Fatalf("dispatch %d status=%d body=%s", i, stDisp, dispBody)
		}
		var dispResp httpapi.CrewScenarioDispatchResponse
		decode(t, dispBody, &dispResp)
		obsIDs = append(obsIDs, dispResp.ObservationId)
	}
	stRevRunning, _, revRunningBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+famApplied.Revision.Id+"/review", nil, "")
	if stRevRunning != http.StatusOK {
		t.Fatalf("running review status=%d body=%s", stRevRunning, revRunningBody)
	}
	var runningReview httpapi.CrewRevisionReview
	decode(t, revRunningBody, &runningReview)
	if runningReview.Readiness != httpapi.CrewReviewInsufficientData || runningReview.After.ComparableTaskCount != 0 {
		t.Fatalf("running tasks must not count toward ready review, got %+v", runningReview)
	}
	for _, obsID := range obsIDs {
		stOut, _, outBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/observations/"+obsID+"/outcome", map[string]any{
			"status": "completed",
		}, "")
		if stOut != http.StatusOK {
			t.Fatalf("complete obs %s status=%d body=%s", obsID, stOut, outBody)
		}
	}
	stRev, _, revBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+famApplied.Revision.Id+"/review", nil, "")
	if stRev != http.StatusOK {
		t.Fatalf("review status=%d body=%s", stRev, revBody)
	}
	var review httpapi.CrewRevisionReview
	decode(t, revBody, &review)
	if review.Readiness != httpapi.CrewReviewReady || review.After.ComparableTaskCount != 2 {
		t.Fatalf("expected ready review with 2 family tasks, got %+v", review)
	}
	stFb, _, fbBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+famApplied.Revision.Id+"/feedback", map[string]any{
		"outcome": "keep_helpful",
		"note":    "Family outing coordination saved manual back-and-forth.",
	}, "")
	if stFb != http.StatusOK {
		t.Fatalf("feedback status=%d body=%s", stFb, fbBody)
	}

	// Undo weekly_family revision cleanly without disturbing unrelated career or daily_errands scenarios.
	stUndo, _, undoBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+famApplied.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": errandsApplied.CrewStateVersion,
	}, "lw-undo-family")
	if stUndo != http.StatusOK {
		t.Fatalf("undo family revision status=%d body=%s", stUndo, undoBody)
	}
	var undone httpapi.CrewUndoResponse
	decode(t, undoBody, &undone)
	if len(undone.Scenarios) != 2 {
		t.Fatalf("expected weekly_work and daily_errands to remain after undoing weekly_family, got %+v", undone.Scenarios)
	}
	for _, sc := range undone.Scenarios {
		if sc.ScenarioKey == "weekly_family" {
			t.Fatal("weekly_family should have been removed by undo")
		}
	}

	// 8. Archived helper guard (real Helper archive API):
	//    (a) Diagnose BEFORE archiving Health Coach -> valid proposal citing Health Coach.
	//    (b) Archive Health Coach via real Helper archive endpoint (satisfying 00979 archive shape).
	//    (c) Attempting to apply the pre-archive suggestion referencing archived Health Coach MUST
	//        fail closed with 409 CREW_HELPER_ARCHIVED and write ZERO rows.
	//    (d) Re-diagnosing when model cites archived Health Coach ALSO fails closed with 502.
	mode = "family_health_mixed"
	stPreArch, _, preArchBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"template_lens": "life_wheel",
		"focus_areas":   []string{"family", "health"},
	}, "")
	if stPreArch != http.StatusOK {
		t.Fatalf("pre-archive diagnose status=%d body=%s", stPreArch, preArchBody)
	}
	var preArchDiag httpapi.CrewDiagnoseResponse
	decode(t, preArchBody, &preArchDiag)

	stArchive, _, archiveBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+healthCoach.Actor.ID+"/archive", map[string]any{
		"expected_configuration_revision": healthCoach.ConfigurationRevision,
		"active_run_policy":               "cancel_and_archive",
		"pending_decision_policy":         "keep_open",
		"open_work_policy":                "keep_open",
	}, "lw-archive-health-coach")
	if stArchive != http.StatusOK {
		t.Fatalf("real helper archive API status=%d body=%s", stArchive, archiveBody)
	}

	groupsBefore := countRows(t, env, `SELECT count(*) FROM crew_groups WHERE tenant_id=$1 AND deleted_at IS NULL`, acmeTenant)
	membersBefore := countRows(t, env, `SELECT count(*) FROM crew_group_members WHERE tenant_id=$1`, acmeTenant)
	revsBefore := countRows(t, env, `SELECT count(*) FROM crew_revisions WHERE tenant_id=$1`, acmeTenant)

	stApplyArch, _, applyArchBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+preArchDiag.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  preArchDiag.CrewStateVersion,
		"selected_operation_ids": []string{"op_health_optional"},
	}, "lw-apply-archived-helper")
	if stApplyArch != http.StatusConflict || !strings.Contains(string(applyArchBody), "CREW_HELPER_ARCHIVED") {
		t.Fatalf("applying pre-archive suggestion after helper archive must return 409 CREW_HELPER_ARCHIVED, got %d body=%s", stApplyArch, applyArchBody)
	}
	if countRows(t, env, `SELECT count(*) FROM crew_groups WHERE tenant_id=$1 AND deleted_at IS NULL`, acmeTenant) != groupsBefore ||
		countRows(t, env, `SELECT count(*) FROM crew_group_members WHERE tenant_id=$1`, acmeTenant) != membersBefore ||
		countRows(t, env, `SELECT count(*) FROM crew_revisions WHERE tenant_id=$1`, acmeTenant) != revsBefore {
		t.Fatal("rejected apply for archived helper must not write any crew_groups, crew_group_members, or crew_revisions rows")
	}

	stReDiag, _, reDiagBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"template_lens": "life_wheel",
		"focus_areas":   []string{"family", "health"},
	}, "")
	if stReDiag != http.StatusBadGateway || !strings.Contains(string(reDiagBody), "CREW_DIAGNOSIS_INVALID_OUTPUT") {
		t.Fatalf("diagnose citing archived Health Coach must fail closed with 502, got %d body=%s", stReDiag, reDiagBody)
	}
}

func TestCrewLifeWheel_PartialGroupMemberOverlapParityAndHistoricalSuggestion(t *testing.T) {
	allowParallelIntegrationTest(t)

	var calID, planID, extraID string
	phase := 1
	diag := &scriptedCrewDiagnoser{
		handler: func(_ int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			evIDs := []string{input.Evidence.Items[0].EvidenceId}
			tpl := httpapi.CrewEffectiveTemplateLifeWheel
			slot := httpapi.CrewGroupSlotOngoingHelp
			fam := httpapi.CrewLifeWheelAreaFamily
			if phase == 2 {
				// Update existing group while separately listing two new members (plan & extra).
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           "family_group_expand",
					Headline:            "Update family group name and optionally add helpers",
					Summary:             "Keep existing member and let the user pick each additional helper separately.",
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId:   "update_family_group",
							Kind:          httpapi.CrewOpUpsertGroup,
							TemplateLens:  tpl,
							TargetKind:    httpapi.CrewOpTargetGroup,
							TargetLabel:   "Family Schedule v2",
							BeforeSummary: "Family Schedule",
							AfterSummary:  "Rename group to Family Schedule v2",
							ImpactScope:   "Grouping only",
							EvidenceIds:   evIDs,
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								FocusArea:      &fam,
								GroupKey:       ptrStr("family_schedule_group"),
								GroupName:      ptrStr("Family Schedule v2"),
								PurposeSlot:    &slot,
								TemplateKind:   &tpl,
								MemberActorIds: &[]string{calID, planID, extraID},
							},
						},
						{
							OperationId:   "assign_plan_sep",
							Kind:          httpapi.CrewOpAssignGroupMember,
							TemplateLens:  tpl,
							TargetKind:    httpapi.CrewOpTargetHelper,
							TargetActorId: ptrStr(planID),
							TargetLabel:   "Weekend Planner",
							BeforeSummary: "Not assigned",
							AfterSummary:  "Add Weekend Planner",
							ImpactScope:   "Grouping only",
							EvidenceIds:   evIDs,
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								FocusArea: &fam,
								GroupKey:  ptrStr("family_schedule_group"),
							},
						},
						{
							OperationId:   "assign_extra_sep",
							Kind:          httpapi.CrewOpAssignGroupMember,
							TemplateLens:  tpl,
							TargetKind:    httpapi.CrewOpTargetHelper,
							TargetActorId: ptrStr(extraID),
							TargetLabel:   "Extra Helper",
							BeforeSummary: "Not assigned",
							AfterSummary:  "Add Extra Helper",
							ImpactScope:   "Grouping only",
							EvidenceIds:   evIDs,
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								FocusArea: &fam,
								GroupKey:  ptrStr("family_schedule_group"),
							},
						},
					},
					ModelUsed: "controlled-test-model",
				}, nil
			}
			// Phase 1: mirrors real local-model output where upsert_group lists [cal, plan] AND assign_group_member lists plan.
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           "family_overlap_case",
				Headline:            "Organize family schedule helpers",
				Summary:             "Create group and optionally assign Weekend Planner.",
				Operations: []httpapi.CrewProposedOperation{
					{
						OperationId:   "create_family_group",
						Kind:          httpapi.CrewOpUpsertGroup,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetGroup,
						TargetLabel:   "Family Schedule",
						BeforeSummary: "No family group",
						AfterSummary:  "Create Family Schedule group",
						ImpactScope:   "Grouping only",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							FocusArea:      &fam,
							GroupKey:       ptrStr("family_schedule_group"),
							GroupName:      ptrStr("Family Schedule"),
							PurposeSlot:    &slot,
							TemplateKind:   &tpl,
							MemberActorIds: &[]string{calID, planID},
						},
					},
					{
						OperationId:   "assign_planner_to_family_group",
						Kind:          httpapi.CrewOpAssignGroupMember,
						TemplateLens:  tpl,
						TargetKind:    httpapi.CrewOpTargetHelper,
						TargetActorId: ptrStr(planID),
						TargetLabel:   "Weekend Planner",
						BeforeSummary: "Not in family group",
						AfterSummary:  "Assign Weekend Planner to Family Schedule",
						ImpactScope:   "Grouping only",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							FocusArea: &fam,
							GroupKey:  ptrStr("family_schedule_group"),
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
	cal := createTestHelper(t, env, alice, "Family Calendar", "Tracks family schedule", "You maintain family calendars.", "ov-cal")
	plan := createTestHelper(t, env, alice, "Weekend Planner", "Plans family outings", "You plan family outings.", "ov-plan")
	extra := createTestHelper(t, env, alice, "Extra Helper", "Helps with reminders", "You help with reminders.", "ov-extra")
	calID, planID, extraID = cal.Actor.ID, plan.Actor.ID, extra.Actor.ID
	seedWorkItemWithReassignment(t, pool, "wi_ov_1", "Weekend schedule", planID, calID)

	// 1. New diagnosis normalizes overlapping member BEFORE preview is shown.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"template_lens": "life_wheel",
		"focus_areas":   []string{"family"},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("diagnose status=%d body=%s", status, body)
	}
	var diagResp httpapi.CrewDiagnoseResponse
	decode(t, body, &diagResp)
	if diagResp.Suggestion.Operations[0].Payload.MemberActorIds == nil || len(*diagResp.Suggestion.Operations[0].Payload.MemberActorIds) != 1 || (*diagResp.Suggestion.Operations[0].Payload.MemberActorIds)[0] != calID {
		t.Fatalf("preview must strip separately assigned planID from create_family_group, got %+v", diagResp.Suggestion.Operations[0].Payload.MemberActorIds)
	}

	// Dry-run selecting ONLY create_family_group shows 1 helper.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Coordinate Sunday schedule",
		"suggestion_id":          diagResp.Suggestion.Id,
		"focus_areas":            []string{"family"},
		"selected_operation_ids": []string{"create_family_group"},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("dry-run status=%d body=%s", status, body)
	}
	var dry1 httpapi.CrewDryRunResponse
	decode(t, body, &dry1)
	if dry1.AfterRoute.Mode != httpapi.CrewRouteModeSingleHelper || !strings.Contains(dry1.AfterRoute.Summary, "(1 helper)") || strings.Contains(dry1.AfterRoute.Summary, "(1 helpers)") {
		t.Fatalf("dry-run for create_family_group alone must show 1 helper, got %+v", dry1.AfterRoute)
	}

	// Apply selecting ONLY create_family_group persists ONLY calID (NOT unchecked planID!) and replays idempotently.
	apply1Req := map[string]any{
		"expected_crew_version":  diagResp.CrewStateVersion,
		"selected_operation_ids": []string{"create_family_group"},
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagResp.Suggestion.Id+"/apply", apply1Req, "ov-apply-1")
	if status != http.StatusOK {
		t.Fatalf("apply 1 status=%d body=%s", status, body)
	}
	var apply1 httpapi.CrewApplyResponse
	decode(t, body, &apply1)
	if len(apply1.Groups) != 1 || len(apply1.Groups[0].MemberActorIds) != 1 || apply1.Groups[0].MemberActorIds[0] != calID {
		t.Fatalf("apply group-only must persist only Family Calendar (not unchecked Weekend Planner), got %+v", apply1.Groups)
	}
	stRep, hdrRep, _ := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagResp.Suggestion.Id+"/apply", apply1Req, "ov-apply-1")
	if stRep != http.StatusOK || hdrRep.Get("Idempotent-Replay") != "true" {
		t.Fatalf("idempotent replay failed: status=%d hdr=%q", stRep, hdrRep.Get("Idempotent-Replay"))
	}

	// 2. Phase 2 on EXISTING group: select group rename + assign_extra_sep ONLY (leave assign_plan_sep unchecked).
	//    Existing calID stays, extraID is added, unchecked planID is NOT added.
	phase = 2
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"template_lens": "life_wheel",
		"focus_areas":   []string{"family"},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("diagnose 2 status=%d body=%s", status, body)
	}
	var diag2 httpapi.CrewDiagnoseResponse
	decode(t, body, &diag2)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag2.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag2.CrewStateVersion,
		"selected_operation_ids": []string{"update_family_group", "assign_extra_sep"},
	}, "ov-apply-2")
	if status != http.StatusOK {
		t.Fatalf("apply 2 status=%d body=%s", status, body)
	}
	var apply2 httpapi.CrewApplyResponse
	decode(t, body, &apply2)
	if len(apply2.Groups) != 1 || apply2.Groups[0].Name != "Family Schedule v2" || len(apply2.Groups[0].MemberActorIds) != 2 {
		t.Fatalf("expected existing calID + selected extraID only, got %+v", apply2.Groups)
	}
	for _, mid := range apply2.Groups[0].MemberActorIds {
		if mid == planID {
			t.Fatalf("unchecked planID must not be added during group update: %+v", apply2.Groups[0].MemberActorIds)
		}
	}

	// 3. Historical pre-normalized suggestion directly in DB (scoped to leisure so dry-run
	//    isolates this group cleanly): dry-run and apply MUST share exact overlap rule!
	histPayload := map[string]any{
		"headline":               "Legacy unnormalized leisure proposal",
		"summary":                "Simulates a historical suggestion persisted before preview normalization.",
		"facts":                  []any{},
		"bottlenecks":            []any{},
		"evidence_items":         []any{},
		"out_of_scope_followups": []any{},
		"operations": []map[string]any{
			{
				"operation_id":   "hist_group",
				"kind":           "upsert_group",
				"template_lens":  "life_wheel",
				"target_kind":    "group",
				"target_label":   "Legacy Leisure Group",
				"before_summary": "None",
				"after_summary":  "Create legacy group",
				"impact_scope":   "Grouping only",
				"evidence_ids":   []any{},
				"selectable":     true,
				"payload": map[string]any{
					"focus_area":       "leisure",
					"group_key":        "legacy_leisure_group",
					"group_name":       "Legacy Leisure Group",
					"purpose_slot":     "ongoing_help",
					"template_kind":    "life_wheel",
					"member_actor_ids": []string{calID, planID},
				},
			},
			{
				"operation_id":    "hist_assign_plan",
				"kind":            "assign_group_member",
				"template_lens":   "life_wheel",
				"target_kind":     "helper",
				"target_actor_id": planID,
				"target_label":    "Weekend Planner",
				"before_summary":  "Not in group",
				"after_summary":   "Assign Weekend Planner",
				"impact_scope":    "Grouping only",
				"evidence_ids":    []any{},
				"selectable":      true,
				"payload": map[string]any{
					"focus_area": "leisure",
					"group_key":  "legacy_leisure_group",
				},
			},
		},
	}
	histRaw, _ := json.Marshal(histPayload)
	const histSugID = "csug_hist_overlap_1"
	if _, err := pool.Exec(context.Background(), `
		INSERT INTO crew_suggestions (
			id, tenant_id, owner_actor_id, origin, status, verdict,
			template_lens, recommended_template, focus_areas, matter_key,
			evidence_fingerprint, base_crew_version, model_used, payload_json, expires_at
		) VALUES (
			$1, $2, 'actor_acme_alice', 'manual', 'proposed', 'propose',
			'life_wheel', 'life_wheel', ARRAY['leisure']::text[], 'legacy_overlap',
			'fp_legacy', $3, 'legacy-model', $4::jsonb, NOW() + INTERVAL '24 hours'
		)
	`, histSugID, acmeTenant, apply2.CrewStateVersion, string(histRaw)); err != nil {
		t.Fatalf("seed historical suggestion: %v", err)
	}

	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Test legacy suggestion group-only",
		"suggestion_id":          histSugID,
		"focus_areas":            []string{"leisure"},
		"selected_operation_ids": []string{"hist_group"},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("historical dry-run status=%d body=%s", status, body)
	}
	var dryHist httpapi.CrewDryRunResponse
	decode(t, body, &dryHist)
	if dryHist.BeforeRoute.Mode != httpapi.CrewRouteModeManualHandoff || dryHist.AfterRoute.Mode != httpapi.CrewRouteModeSingleHelper || !strings.Contains(dryHist.AfterRoute.Summary, "(1 helper)") || strings.Contains(dryHist.AfterRoute.Summary, "(1 helpers)") {
		t.Fatalf("historical dry-run must show 1 helper (excluding unchecked planID), got before=%+v after=%+v", dryHist.BeforeRoute, dryHist.AfterRoute)
	}

	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+histSugID+"/apply", map[string]any{
		"expected_crew_version":  apply2.CrewStateVersion,
		"selected_operation_ids": []string{"hist_group"},
	}, "ov-apply-hist")
	if status != http.StatusOK {
		t.Fatalf("historical apply status=%d body=%s", status, body)
	}
	var histApplied httpapi.CrewApplyResponse
	decode(t, body, &histApplied)
	foundLegacy := false
	for _, g := range histApplied.Groups {
		if g.GroupKey == "legacy_leisure_group" {
			foundLegacy = true
			if len(g.MemberActorIds) != 1 || g.MemberActorIds[0] != calID {
				t.Fatalf("historical apply group-only must persist only calID (not unchecked planID), got %+v", g.MemberActorIds)
			}
		}
	}
	if !foundLegacy {
		t.Fatalf("missing legacy_leisure_group in %+v", histApplied.Groups)
	}

	// Undo historical group cleanly.
	if stUndo, _, uBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+histApplied.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": histApplied.CrewStateVersion,
	}, "ov-undo-hist"); stUndo != http.StatusOK {
		t.Fatalf("undo historical group status=%d body=%s", stUndo, uBody)
	}
}

func TestCrewLifeWheel_SelectedOperationDependencyOrderAndGroupLinking(t *testing.T) {
	allowParallelIntegrationTest(t)

	buildFourOpDraft := func(evID, planID string) crew.DiagnosisDraft {
		fam := httpapi.CrewLifeWheelAreaFamily
		tplLife := httpapi.CrewEffectiveTemplateLifeAssistant
		tplMixed := httpapi.CrewEffectiveTemplateMixed
		slotEntry := httpapi.CrewGroupSlotScenarioEntry
		roleCoord := httpapi.CrewRoleCoordinator
		modeAsk := httpapi.CrewHandoffAskUserFirst
		return crew.DiagnosisDraft{
			Verdict:             httpapi.CrewVerdictPropose,
			RecommendedTemplate: tplLife,
			MatterKey:           "family_handoff_friction",
			Headline:            "Family schedule handoffs between Weekend planner and Family calendar are still done manually",
			Summary:             "Create focused family scenarios and group under the family focus area.",
			Facts: []httpapi.CrewFact{{
				Basis:       httpapi.CrewFactObserved,
				Statement:   "5 of 6 recent tasks involved sequential transfer from Weekend planner to Family calendar.",
				EvidenceIds: []string{evID},
			}},
			Operations: []httpapi.CrewProposedOperation{
				{
					OperationId:   "create_family_handoff_scenario",
					Kind:          httpapi.CrewOpUpsertScenario,
					TemplateLens:  tplLife,
					TargetKind:    httpapi.CrewOpTargetScenario,
					TargetLabel:   "Family schedule handoff flow",
					BeforeSummary: "Manual transfers",
					AfterSummary:  "Define family handoff scenario entry",
					ImpactScope:   "Family schedule tasks only",
					EvidenceIds:   []string{evID},
					Selectable:    true,
					Payload: httpapi.CrewOperationPayload{
						ScenarioKey:       ptrStr("family_handoff_flow"),
						ScenarioName:      ptrStr("Family schedule handoff flow"),
						TemplateKind:      &tplLife,
						FocusArea:         &fam,
						GroupKey:          ptrStr("family_handoff_group"),
						EntryAgentActorId: ptrStr(planID),
					},
				},
				{
					OperationId:   "set_family_handoff_entry_role",
					Kind:          httpapi.CrewOpSetScenarioRole,
					TemplateLens:  tplLife,
					TargetKind:    httpapi.CrewOpTargetScenario,
					TargetActorId: ptrStr(planID),
					TargetLabel:   "Family schedule handoff flow",
					BeforeSummary: "No defined role",
					AfterSummary:  "Weekend planner coordinates family schedule tasks",
					ImpactScope:   "Family schedule tasks only",
					EvidenceIds:   []string{evID},
					Selectable:    true,
					Payload: httpapi.CrewOperationPayload{
						ScenarioKey:       ptrStr("family_handoff_flow"),
						ScenarioName:      ptrStr("Family schedule handoff flow"),
						TemplateKind:      &tplLife,
						FocusArea:         &fam,
						EntryAgentActorId: ptrStr(planID),
						RoleKind:          &roleCoord,
						Responsibility:    ptrStr("Start family schedule tasks and confirm handoff to Family calendar"),
						HandoffMode:       &modeAsk,
					},
				},
				{
					OperationId:   "create_family_handoff_group",
					Kind:          httpapi.CrewOpUpsertGroup,
					TemplateLens:  tplLife,
					TargetKind:    httpapi.CrewOpTargetGroup,
					TargetLabel:   "Family schedule handoff coordination",
					BeforeSummary: "No family group",
					AfterSummary:  "Group family schedule coordination under family",
					ImpactScope:   "Family schedule tasks only",
					EvidenceIds:   []string{evID},
					Selectable:    true,
					Payload: httpapi.CrewOperationPayload{
						GroupKey:     ptrStr("family_handoff_group"),
						GroupName:    ptrStr("Family schedule handoff coordination"),
						PurposeSlot:  &slotEntry,
						TemplateKind: &tplLife,
						FocusArea:    &fam,
					},
				},
				{
					OperationId:   "create_family_handoff_scenario_v2",
					Kind:          httpapi.CrewOpUpsertScenario,
					TemplateLens:  tplMixed,
					TargetKind:    httpapi.CrewOpTargetScenario,
					TargetLabel:   "Family schedule handoff flow v2",
					BeforeSummary: "Manual transfers",
					AfterSummary:  "Define mixed family handoff flow v2",
					ImpactScope:   "Family schedule tasks only",
					EvidenceIds:   []string{evID},
					Selectable:    true,
					Payload: httpapi.CrewOperationPayload{
						ScenarioKey:       ptrStr("family_handoff_flow_v2"),
						ScenarioName:      ptrStr("Family schedule handoff flow v2"),
						TemplateKind:      &tplMixed,
						FocusArea:         &fam,
						GroupKey:          ptrStr("family_handoff_group"),
						EntryAgentActorId: ptrStr(planID),
					},
				},
			},
			ModelUsed: "controlled-local-order-replay",
		}
	}

	var planID, calID string
	diag := &scriptedCrewDiagnoser{
		handler: func(_ int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			return buildFourOpDraft(input.Evidence.Items[0].EvidenceId, planID), nil
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
	}))
	alice := env.login("alice", alicePassword)
	cal := createTestHelper(t, env, alice, "Family calendar", "Tracks family schedules", "Maintain family schedules.", "ord-cal")
	plan := createTestHelper(t, env, alice, "Weekend planner", "Plans family outings", "Plan family outings.", "ord-plan")
	calID, planID = cal.Actor.ID, plan.Actor.ID
	seedWorkItemWithReassignment(t, pool, "wi_ord_1", "Weekend schedule", planID, calID)

	diagnoseFamily := func() httpapi.CrewDiagnoseResponse {
		status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
			"template_lens": "life_wheel",
			"focus_areas":   []string{"family"},
		}, "")
		if status != http.StatusOK {
			t.Fatalf("diagnose status=%d body=%s", status, body)
		}
		var resp httpapi.CrewDiagnoseResponse
		decode(t, body, &resp)
		// Display order MUST remain exact original model order.
		if len(resp.Suggestion.Operations) != 4 ||
			resp.Suggestion.Operations[0].OperationId != "create_family_handoff_scenario" ||
			resp.Suggestion.Operations[2].OperationId != "create_family_handoff_group" {
			t.Fatalf("display order was altered: %+v", resp.Suggestion.Operations)
		}
		return resp
	}

	queryLinkedCounts := func() (total, linked, groups int) {
		if err := pool.QueryRow(t.Context(), `
			SELECT
				(SELECT count(*) FROM crew_scenarios WHERE tenant_id=$1 AND scenario_key IN ('family_handoff_flow','family_handoff_flow_v2') AND deleted_at IS NULL),
				(SELECT count(*) FROM crew_scenarios s JOIN crew_groups g ON s.group_id = g.id AND g.deleted_at IS NULL WHERE s.tenant_id=$1 AND s.scenario_key IN ('family_handoff_flow','family_handoff_flow_v2') AND s.deleted_at IS NULL AND g.group_key='family_handoff_group'),
				(SELECT count(*) FROM crew_groups WHERE tenant_id=$1 AND group_key='family_handoff_group' AND deleted_at IS NULL)
		`, acmeTenant).Scan(&total, &linked, &groups); err != nil {
			t.Fatalf("query linked counts: %v", err)
		}
		return total, linked, groups
	}

	// 1. Model order all selected: dry-run links group, apply links 2/2 scenarios, idempotent retry replays, undo reverts to 0.
	diag1 := diagnoseFamily()
	modelOrder := []string{
		"create_family_handoff_scenario",
		"set_family_handoff_entry_role",
		"create_family_handoff_group",
		"create_family_handoff_scenario_v2",
	}
	st, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Plan Sunday family schedule",
		"suggestion_id":          diag1.Suggestion.Id,
		"focus_areas":            []string{"family"},
		"selected_operation_ids": modelOrder,
	}, "")
	if st != http.StatusOK {
		t.Fatalf("dry-run model order status=%d body=%s", st, body)
	}
	var dry1 httpapi.CrewDryRunResponse
	decode(t, body, &dry1)
	if dry1.AfterRoute.Mode != httpapi.CrewRouteModeCrewScenario || len(dry1.AfterRoute.Steps) < 2 || !strings.Contains(dry1.AfterRoute.Steps[0].Label, "Family schedule handoff coordination") {
		t.Fatalf("dry-run in model order must reflect linked group step, got %+v", dry1.AfterRoute)
	}

	apply1Req := map[string]any{
		"expected_crew_version":  diag1.CrewStateVersion,
		"selected_operation_ids": modelOrder,
	}
	st, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag1.Suggestion.Id+"/apply", apply1Req, "ord-apply-model")
	if st != http.StatusOK {
		t.Fatalf("apply model order status=%d body=%s", st, body)
	}
	var ap1 httpapi.CrewApplyResponse
	decode(t, body, &ap1)
	total, linked, groups := queryLinkedCounts()
	if total != 2 || linked != 2 || groups != 1 {
		t.Fatalf("model order all-selected must persist 1 group and 2/2 linked scenarios, got total=%d linked=%d groups=%d", total, linked, groups)
	}
	stRep, hdrRep, _ := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag1.Suggestion.Id+"/apply", apply1Req, "ord-apply-model")
	if stRep != http.StatusOK || hdrRep.Get("Idempotent-Replay") != "true" {
		t.Fatalf("retry replay failed: status=%d hdr=%q", stRep, hdrRep.Get("Idempotent-Replay"))
	}
	stUndo, _, uBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+ap1.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": ap1.CrewStateVersion,
	}, "ord-undo-model")
	if stUndo != http.StatusOK {
		t.Fatalf("undo model order status=%d body=%s", stUndo, uBody)
	}
	total, linked, groups = queryLinkedCounts()
	if total != 0 || linked != 0 || groups != 0 {
		t.Fatalf("undo must remove group and both scenarios, got total=%d linked=%d groups=%d", total, linked, groups)
	}

	// 2. Uncheck + recheck shuffled order + entry override on scenario: 2/2 linked AND entry override preserved (not clobbered by set_scenario_role).
	diag2 := diagnoseFamily()
	shuffledOrder := []string{
		"set_family_handoff_entry_role",
		"create_family_handoff_scenario_v2",
		"create_family_handoff_scenario",
		"create_family_handoff_group",
	}
	entryOverride := []map[string]any{{
		"operation_id":         "create_family_handoff_scenario",
		"entry_agent_actor_id": calID,
	}}
	st, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag2.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag2.CrewStateVersion,
		"selected_operation_ids": shuffledOrder,
		"operation_overrides":    entryOverride,
	}, "ord-apply-shuffled")
	if st != http.StatusOK {
		t.Fatalf("apply shuffled order status=%d body=%s", st, body)
	}
	var ap2 httpapi.CrewApplyResponse
	decode(t, body, &ap2)
	total, linked, groups = queryLinkedCounts()
	if total != 2 || linked != 2 || groups != 1 {
		t.Fatalf("uncheck+recheck order must link 2/2 scenarios, got total=%d linked=%d groups=%d", total, linked, groups)
	}
	for _, sc := range ap2.Scenarios {
		if sc.ScenarioKey == "family_handoff_flow" {
			if sc.EntryAgentActorId != calID || len(sc.Roles) != 1 || sc.Roles[0].ActorId != planID {
				t.Fatalf("expected overridden entry %s with role %s preserved, got %+v", calID, planID, sc)
			}
		}
	}
	if stUndo, _, uBody = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+ap2.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": ap2.CrewStateVersion,
	}, "ord-undo-shuffled"); stUndo != http.StatusOK {
		t.Fatalf("undo shuffled status=%d body=%s", stUndo, uBody)
	}

	// 3. Partial selection when referenced group is UNSELECTED and DOES NOT EXIST: never creates group, scenario has NULL group_id.
	diag3 := diagnoseFamily()
	st, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag3.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag3.CrewStateVersion,
		"selected_operation_ids": []string{"create_family_handoff_scenario", "set_family_handoff_entry_role"},
	}, "ord-apply-no-group")
	if st != http.StatusOK {
		t.Fatalf("apply without group status=%d body=%s", st, body)
	}
	var ap3 httpapi.CrewApplyResponse
	decode(t, body, &ap3)
	total, linked, groups = queryLinkedCounts()
	if total != 1 || linked != 0 || groups != 0 {
		t.Fatalf("unselected missing group must not be created: got total=%d linked=%d groups=%d", total, linked, groups)
	}
	if stUndo, _, uBody = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+ap3.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": ap3.CrewStateVersion,
	}, "ord-undo-no-group"); stUndo != http.StatusOK {
		t.Fatalf("undo partial status=%d body=%s", stUndo, uBody)
	}

	// 4. Existing group in DB, group upsert UNSELECTED: scenarios link to existing group WITHOUT renaming it, and undo keeps existing group.
	if _, err := pool.Exec(context.Background(), `
		INSERT INTO crew_groups (id, tenant_id, owner_actor_id, group_key, name, template_kind, purpose_slot, focus_area)
		VALUES ('cgrp_preexisting_fam', $1, 'actor_acme_alice', 'family_handoff_group', 'Original Family Group', 'life_wheel', 'scenario_entry', 'family')
	`, acmeTenant); err != nil {
		t.Fatalf("seed preexisting group: %v", err)
	}
	diag4 := diagnoseFamily()
	st, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag4.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag4.CrewStateVersion,
		"selected_operation_ids": []string{"create_family_handoff_scenario", "create_family_handoff_scenario_v2"},
	}, "ord-apply-existing-group")
	if st != http.StatusOK {
		t.Fatalf("apply with existing group status=%d body=%s", st, body)
	}
	var ap4 httpapi.CrewApplyResponse
	decode(t, body, &ap4)
	total, linked, groups = queryLinkedCounts()
	if total != 2 || linked != 2 || groups != 1 {
		t.Fatalf("scenarios must link to preexisting group: total=%d linked=%d groups=%d", total, linked, groups)
	}
	var liveGroupName string
	if err := pool.QueryRow(t.Context(), `SELECT name FROM crew_groups WHERE id='cgrp_preexisting_fam' AND deleted_at IS NULL`).Scan(&liveGroupName); err != nil {
		t.Fatal(err)
	}
	if liveGroupName != "Original Family Group" {
		t.Fatalf("unselected upsert_group must not rename preexisting group, got %q", liveGroupName)
	}
	if stUndo, _, uBody = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+ap4.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": ap4.CrewStateVersion,
	}, "ord-undo-existing-group"); stUndo != http.StatusOK {
		t.Fatalf("undo existing group link status=%d body=%s", stUndo, uBody)
	}
	total, linked, groups = queryLinkedCounts()
	if total != 0 || linked != 0 || groups != 1 {
		t.Fatalf("undo must remove scenarios while preserving preexisting group, got total=%d linked=%d groups=%d", total, linked, groups)
	}
}
