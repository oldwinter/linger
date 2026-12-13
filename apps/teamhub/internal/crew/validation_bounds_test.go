package crew

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestParseAndValidateDiagnosisDraft_EnforcesDBLengthLimitsControlCharsAndMaxOps(t *testing.T) {
	t.Parallel()

	input := familyHandoffTestInput()

	// 1. Exact DB CHECK rune boundaries (80 for keys/names, 240 for responsibility, 128 for matter_key)
	// MUST pass, including multi-byte UTF-8 runes (PostgreSQL char_length counts runes, not bytes).
	key80 := strings.Repeat("é", 80)
	name80 := strings.Repeat("あ", 80)
	scKey80 := strings.Repeat("い", 80)
	scName80 := strings.Repeat("う", 80)
	resp240 := strings.Repeat("え", 240)
	boundaryDraft := map[string]any{
		"verdict":              "propose",
		"recommended_template": "life_wheel",
		"matter_key":           strings.Repeat("m", 128),
		"headline":             "Family task handoffs can use one clear entry point",
		"summary":              "Organize Weekend planner and Family calendar for new family tasks.",
		"facts": []map[string]any{{
			"basis":        "observed_fact",
			"statement":    "5 of 6 recent tasks moved manually.",
			"evidence_ids": []string{"ev_handoff"},
		}},
		"bottlenecks": []map[string]any{{
			"kind":             "manual_handoff_pattern",
			"summary":          "Repeated manual handoffs.",
			"helper_actor_ids": []string{"actor_plan", "actor_calendar"},
			"evidence_ids":     []string{"ev_handoff"},
		}},
		"operations": []map[string]any{
			makeFamilyOp("op_1", "upsert_group", "group", "", map[string]any{
				"focus_area":    "family",
				"group_key":     key80,
				"group_name":    name80,
				"purpose_slot":  "ongoing_help",
				"template_kind": "life_wheel",
			}),
			makeFamilyOp("op_2", "upsert_scenario", "scenario", "", map[string]any{
				"focus_area":           "family",
				"scenario_key":         scKey80,
				"scenario_name":        scName80,
				"template_kind":        "life_wheel",
				"entry_agent_actor_id": "actor_plan",
				"group_key":            key80,
			}),
			makeFamilyOp("op_3", "set_scenario_role", "helper", "actor_calendar", map[string]any{
				"focus_area":     "family",
				"scenario_key":   scKey80,
				"role_kind":      "specialist",
				"responsibility": resp240,
				"handoff_mode":   "ask_user_first",
			}),
		},
	}
	rawBoundary, _ := json.Marshal(boundaryDraft)
	if _, err := ParseAndValidateDiagnosisDraft(rawBoundary, input, "test-model"); err != nil {
		t.Fatalf("exact DB CHECK rune boundaries must pass, got %v", err)
	}

	// 2. Exceeding DB CHECK limits by even 1 rune (and Chaos QA 85/90/260 PoC values) MUST fail closed.
	overlengthCases := []struct {
		name string
		ops  []map[string]any
	}{
		{
			name: "group_key_85_runes",
			ops: []map[string]any{makeFamilyOp("op_1", "upsert_group", "group", "", map[string]any{
				"focus_area": "family", "group_key": strings.Repeat("g", 85), "group_name": "Valid Name",
				"purpose_slot": "ongoing_help", "template_kind": "life_wheel",
			})},
		},
		{
			name: "group_name_81_runes",
			ops: []map[string]any{makeFamilyOp("op_1", "upsert_group", "group", "", map[string]any{
				"focus_area": "family", "group_key": "family_grp", "group_name": strings.Repeat("あ", 81),
				"purpose_slot": "ongoing_help", "template_kind": "life_wheel",
			})},
		},
		{
			name: "scenario_key_85_runes",
			ops: []map[string]any{makeFamilyOp("op_1", "upsert_scenario", "scenario", "", map[string]any{
				"focus_area": "family", "scenario_key": strings.Repeat("s", 85), "scenario_name": "Valid Scenario",
				"template_kind": "life_wheel", "entry_agent_actor_id": "actor_plan",
			})},
		},
		{
			name: "scenario_name_90_runes",
			ops: []map[string]any{makeFamilyOp("op_1", "upsert_scenario", "scenario", "", map[string]any{
				"focus_area": "family", "scenario_key": "family_scn", "scenario_name": strings.Repeat("n", 90),
				"template_kind": "life_wheel", "entry_agent_actor_id": "actor_plan",
			})},
		},
		{
			name: "responsibility_260_runes",
			ops: []map[string]any{
				makeFamilyOp("op_1", "upsert_scenario", "scenario", "", map[string]any{
					"focus_area": "family", "scenario_key": "family_scn", "scenario_name": "Family Scenario",
					"template_kind": "life_wheel", "entry_agent_actor_id": "actor_plan",
				}),
				makeFamilyOp("op_2", "set_scenario_role", "helper", "actor_calendar", map[string]any{
					"focus_area": "family", "scenario_key": "family_scn", "role_kind": "specialist",
					"responsibility": strings.Repeat("r", 260), "handoff_mode": "ask_user_first",
				}),
			},
		},
	}
	for _, tc := range overlengthCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ParseAndValidateDiagnosisDraft(wrapFamilyDraft(tc.ops), input, "test-model"); !errors.Is(err, ErrInvalidModelOutput) {
				t.Fatalf("%s: expected ErrInvalidModelOutput, got %v", tc.name, err)
			}
		})
	}

	// 3. NUL (\x00) and illegal control characters MUST be rejected across top-level and operation fields.
	validSingleOp := makeFamilyOp("op_1", "upsert_group", "group", "", map[string]any{
		"focus_area": "family", "group_key": "family_grp", "group_name": "Family Group",
		"purpose_slot": "ongoing_help", "template_kind": "life_wheel",
	})
	nulCases := []struct {
		name   string
		mutate func(d map[string]any)
	}{
		{"matter_key_nul", func(d map[string]any) { d["matter_key"] = "family\x00handoff" }},
		{"matter_key_newline", func(d map[string]any) { d["matter_key"] = "family\nhandoff" }},
		{"headline_nul", func(d map[string]any) { d["headline"] = "Family\x00headline" }},
		{"summary_nul", func(d map[string]any) { d["summary"] = "Family\x00summary" }},
		{"warm_note_esc", func(d map[string]any) { d["warm_note"] = "Warm\x1bnote" }},
		{"fact_statement_nul", func(d map[string]any) {
			d["facts"] = []map[string]any{{"basis": "observed_fact", "statement": "Fact\x00stmt", "evidence_ids": []string{"ev_handoff"}}}
		}},
		{"group_key_nul", func(d map[string]any) {
			op := makeFamilyOp("op_1", "upsert_group", "group", "", map[string]any{
				"focus_area": "family", "group_key": "family\x00grp", "group_name": "Family Group",
				"purpose_slot": "ongoing_help", "template_kind": "life_wheel",
			})
			d["operations"] = []map[string]any{op}
		}},
		{"group_name_ctrl", func(d map[string]any) {
			op := makeFamilyOp("op_1", "upsert_group", "group", "", map[string]any{
				"focus_area": "family", "group_key": "family_grp", "group_name": "Family\r\nGroup",
				"purpose_slot": "ongoing_help", "template_kind": "life_wheel",
			})
			d["operations"] = []map[string]any{op}
		}},
		{"responsibility_nul", func(d map[string]any) {
			d["operations"] = []map[string]any{
				makeFamilyOp("op_1", "upsert_scenario", "scenario", "", map[string]any{
					"focus_area": "family", "scenario_key": "family_scn", "scenario_name": "Family Scenario",
					"template_kind": "life_wheel", "entry_agent_actor_id": "actor_plan",
				}),
				makeFamilyOp("op_2", "set_scenario_role", "helper", "actor_calendar", map[string]any{
					"focus_area": "family", "scenario_key": "family_scn", "role_kind": "specialist",
					"responsibility": "Confirm dates\x00safely", "handoff_mode": "ask_user_first",
				}),
			}
		}},
		{"needs_input_clarifying_question_nul", func(d map[string]any) {
			d["verdict"] = "needs_input"
			d["clarifying_question"] = "What family task\x00do you need?"
			d["operations"] = []map[string]any{}
		}},
	}
	for _, tc := range nulCases {
		t.Run(tc.name, func(t *testing.T) {
			draftMap := map[string]any{
				"verdict":              "propose",
				"recommended_template": "life_wheel",
				"matter_key":           "family-handoff-friction",
				"headline":             "Family task handoffs can use one clear entry point",
				"summary":              "Organize Weekend planner and Family calendar for new family tasks.",
				"facts": []map[string]any{{
					"basis":        "observed_fact",
					"statement":    "5 of 6 recent tasks moved manually.",
					"evidence_ids": []string{"ev_handoff"},
				}},
				"bottlenecks": []map[string]any{{
					"kind":             "manual_handoff_pattern",
					"summary":          "Repeated manual handoffs.",
					"helper_actor_ids": []string{"actor_plan", "actor_calendar"},
					"evidence_ids":     []string{"ev_handoff"},
				}},
				"operations": []map[string]any{validSingleOp},
			}
			tc.mutate(draftMap)
			raw, _ := json.Marshal(draftMap)
			if _, err := ParseAndValidateDiagnosisDraft(raw, input, "test-model"); !errors.Is(err, ErrInvalidModelOutput) {
				t.Fatalf("%s: expected ErrInvalidModelOutput, got %v", tc.name, err)
			}
		})
	}

	// 4. Max operations cap: 6 operations pass; 7 and 200 (Chaos QA PoC) are rejected.
	makeNOps := func(n int) []map[string]any {
		ops := make([]map[string]any, 0, n)
		for i := range n {
			ops = append(ops, makeFamilyOp(fmt.Sprintf("op_%d", i+1), "upsert_group", "group", "", map[string]any{
				"focus_area":    "family",
				"group_key":     fmt.Sprintf("family_grp_%d", i+1),
				"group_name":    fmt.Sprintf("Family Group %d", i+1),
				"purpose_slot":  "ongoing_help",
				"template_kind": "life_wheel",
			}))
		}
		return ops
	}
	if _, err := ParseAndValidateDiagnosisDraft(wrapFamilyDraft(makeNOps(6)), input, "test-model"); err != nil {
		t.Fatalf("6 valid operations must pass, got %v", err)
	}
	for _, count := range []int{7, 200} {
		if _, err := ParseAndValidateDiagnosisDraft(wrapFamilyDraft(makeNOps(count)), input, "test-model"); !errors.Is(err, ErrInvalidModelOutput) {
			t.Fatalf("%d operations must be rejected with ErrInvalidModelOutput, got %v", count, err)
		}
	}
}

func TestResolveSelectedOperations_EnforcesDBBoundsNULControlCharsAndMaxOps(t *testing.T) {
	t.Parallel()

	helpers := map[string]HelperRecord{
		"actor_plan":     {ActorID: "actor_plan", DisplayName: "Weekend planner", Status: "active"},
		"actor_calendar": {ActorID: "actor_calendar", DisplayName: "Family calendar", Status: "active"},
	}
	strPtr := func(s string) *string { return &s }
	tpl := httpapi.CrewEffectiveTemplateLifeWheel
	roleSpec := httpapi.CrewRoleSpecialist
	modeAsk := httpapi.CrewHandoffAskUserFirst

	// 1. Overlong fields in stored/caller suggestion operations fail with ErrInvalid (HTTP 400), never reaching DB CHECK 500.
	badOps := []struct {
		name string
		op   httpapi.CrewProposedOperation
	}{
		{
			name: "group_key_85",
			op: httpapi.CrewProposedOperation{
				OperationId: "op_1", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
				Payload: httpapi.CrewOperationPayload{GroupKey: strPtr(strings.Repeat("g", 85)), GroupName: strPtr("Valid")},
			},
		},
		{
			name: "group_name_90",
			op: httpapi.CrewProposedOperation{
				OperationId: "op_1", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
				Payload: httpapi.CrewOperationPayload{GroupKey: strPtr("valid_gk"), GroupName: strPtr(strings.Repeat("n", 90))},
			},
		},
		{
			name: "scenario_key_85",
			op: httpapi.CrewProposedOperation{
				OperationId: "op_1", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
				Payload: httpapi.CrewOperationPayload{ScenarioKey: strPtr(strings.Repeat("s", 85)), ScenarioName: strPtr("Valid"), EntryAgentActorId: strPtr("actor_plan")},
			},
		},
		{
			name: "scenario_name_90",
			op: httpapi.CrewProposedOperation{
				OperationId: "op_1", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
				Payload: httpapi.CrewOperationPayload{ScenarioKey: strPtr("valid_sk"), ScenarioName: strPtr(strings.Repeat("m", 90)), EntryAgentActorId: strPtr("actor_plan")},
			},
		},
		{
			name: "responsibility_260",
			op: httpapi.CrewProposedOperation{
				OperationId: "op_1", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl, TargetActorId: strPtr("actor_calendar"),
				Payload: httpapi.CrewOperationPayload{ScenarioKey: strPtr("valid_sk"), RoleKind: &roleSpec, Responsibility: strPtr(strings.Repeat("r", 260)), HandoffMode: &modeAsk},
			},
		},
		{
			name: "group_key_nul",
			op: httpapi.CrewProposedOperation{
				OperationId: "op_1", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
				Payload: httpapi.CrewOperationPayload{GroupKey: strPtr("valid\x00gk"), GroupName: strPtr("Valid")},
			},
		},
		{
			name: "responsibility_nul",
			op: httpapi.CrewProposedOperation{
				OperationId: "op_1", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl, TargetActorId: strPtr("actor_calendar"),
				Payload: httpapi.CrewOperationPayload{ScenarioKey: strPtr("valid_sk"), RoleKind: &roleSpec, Responsibility: strPtr("Handle\x00tasks"), HandoffMode: &modeAsk},
			},
		},
	}
	for _, tc := range badOps {
		t.Run(tc.name, func(t *testing.T) {
			sug := httpapi.CrewSuggestion{Operations: []httpapi.CrewProposedOperation{tc.op}}
			if _, err := ResolveSelectedOperations(sug, []string{tc.op.OperationId}, nil, helpers); !errors.Is(err, ErrInvalid) {
				t.Fatalf("%s: expected ErrInvalid, got %v", tc.name, err)
			}
		})
	}

	// 2. Override group_name containing NUL, newline, ESC, invalid UTF-8, or >80 runes MUST fail with ErrInvalid.
	validGroupSug := httpapi.CrewSuggestion{
		Operations: []httpapi.CrewProposedOperation{{
			OperationId: "op_g", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
			Payload: httpapi.CrewOperationPayload{GroupKey: strPtr("family_grp"), GroupName: strPtr("Family")},
		}},
	}
	for _, badOverrideName := range []string{"Family\x00Team", "Family\nTeam", "Family\x1bTeam", "Bad\xffUTF8", strings.Repeat("あ", 81)} {
		if _, err := ResolveSelectedOperations(validGroupSug, []string{"op_g"}, []httpapi.CrewOperationOverride{
			{OperationId: "op_g", GroupName: strPtr(badOverrideName)},
		}, helpers); !errors.Is(err, ErrInvalid) {
			t.Fatalf("override group_name %q must fail with ErrInvalid, got %v", badOverrideName, err)
		}
	}

	// 3. Suggestion with >6 operations (e.g., 7 or 200) MUST fail with ErrInvalid.
	manyOps := make([]httpapi.CrewProposedOperation, 0, 200)
	manyIDs := make([]string, 0, 200)
	for i := range 200 {
		id := fmt.Sprintf("op_%d", i+1)
		manyIDs = append(manyIDs, id)
		manyOps = append(manyOps, httpapi.CrewProposedOperation{
			OperationId: id, Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
			Payload: httpapi.CrewOperationPayload{GroupKey: strPtr(fmt.Sprintf("gk_%d", i+1)), GroupName: strPtr("Group")},
		})
	}
	if _, err := ResolveSelectedOperations(httpapi.CrewSuggestion{Operations: manyOps}, manyIDs[:1], nil, helpers); !errors.Is(err, ErrInvalid) {
		t.Fatalf("200-operation suggestion must be rejected with ErrInvalid, got %v", err)
	}
	if _, err := ResolveSelectedOperations(httpapi.CrewSuggestion{Operations: manyOps[:7]}, manyIDs[:7], nil, helpers); !errors.Is(err, ErrInvalid) {
		t.Fatalf("7-operation suggestion must be rejected with ErrInvalid, got %v", err)
	}
	if _, err := ResolveSelectedOperations(httpapi.CrewSuggestion{Operations: manyOps[:6]}, manyIDs[:6], nil, helpers); err != nil {
		t.Fatalf("6 valid operations must succeed in ResolveSelectedOperations, got %v", err)
	}

	// 4. Service-level request inputs containing NUL bytes fail closed with ErrInvalid before hitting DB.
	svc := &Service{}
	if _, err := svc.DiagnoseForOwner(context.Background(), "t1", "o1", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{
		FocusPrompt: strPtr("Organize\x00family helpers"),
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("DiagnoseForOwner with NUL focus_prompt err=%v want ErrInvalid", err)
	}
	if _, err := svc.DryRunForOwner(context.Background(), "t1", "o1", httpapi.CrewDryRunRequest{
		SampleRequest: "Plan\x00weekend trip",
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("DryRunForOwner with NUL sample_request err=%v want ErrInvalid", err)
	}
	if _, err := svc.SubmitRevisionFeedback(context.Background(), "t1", "o1", "crev_1", httpapi.CrewFeedbackRequest{
		Outcome: httpapi.CrewFeedbackKeepHelpful,
		Note:    strPtr("Looks\x00good"),
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("SubmitRevisionFeedback with NUL note err=%v want ErrInvalid", err)
	}
}
