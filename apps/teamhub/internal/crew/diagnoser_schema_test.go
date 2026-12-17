package crew

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func assertStrictJSONSchemaNode(t *testing.T, node any, path string) {
	t.Helper()
	switch v := node.(type) {
	case []any:
		for i, item := range v {
			assertStrictJSONSchemaNode(t, item, fmt.Sprintf("%s[%d]", path, i))
		}
	case map[string]any:
		if types, ok := v["type"].([]any); ok && len(types) > 1 {
			for _, bad := range []string{"minLength", "maxLength", "minimum", "maximum", "items", "enum"} {
				if _, has := v[bad]; has {
					t.Fatalf("strict schema union at %s must not attach %q directly to union type", path, bad)
				}
			}
		}
		if props, ok := v["properties"].(map[string]any); ok {
			if addl, ok := v["additionalProperties"].(bool); !ok || addl {
				t.Fatalf("strict schema object at %s must set additionalProperties=false", path)
			}
			reqRaw, ok := v["required"].([]any)
			if !ok {
				t.Fatalf("strict schema object at %s missing required array", path)
			}
			reqSet := make(map[string]struct{}, len(reqRaw))
			for _, r := range reqRaw {
				if s, ok := r.(string); ok {
					reqSet[s] = struct{}{}
				}
			}
			for key := range props {
				if _, found := reqSet[key]; !found {
					t.Fatalf("strict schema object at %s omits property %q from required", path, key)
				}
			}
			for key, child := range props {
				assertStrictJSONSchemaNode(t, child, path+"."+key)
			}
		}
		if items, ok := v["items"]; ok {
			assertStrictJSONSchemaNode(t, items, path+".items")
		}
		for _, comb := range []string{"anyOf", "oneOf", "allOf"} {
			if branch, ok := v[comb]; ok {
				assertStrictJSONSchemaNode(t, branch, path+"."+comb)
			}
		}
	}
}

func TestCrewDiagnosisOutputSchemaStrictModeAndNullDecoding(t *testing.T) {
	t.Parallel()

	fam := httpapi.CrewLifeWheelAreaFamily
	scoped := familyHandoffTestInput()
	unscoped := familyHandoffTestInput()
	unscoped.FocusAreas = nil
	withExisting := familyHandoffTestInput()
	withExisting.Groups = []httpapi.CrewGroup{{
		Id:             "cgrp_1",
		GroupKey:       "family_existing",
		Name:           "Family Existing",
		TemplateKind:   httpapi.CrewEffectiveTemplateLifeWheel,
		PurposeSlot:    httpapi.CrewGroupSlotOngoingHelp,
		FocusArea:      &fam,
		MemberActorIds: []string{"actor_calendar"},
	}}
	withExisting.Scenarios = []httpapi.CrewScenario{{
		Id:                "cscn_1",
		ScenarioKey:       "family_existing_flow",
		Name:              "Family Existing Flow",
		TemplateKind:      httpapi.CrewEffectiveTemplateLifeWheel,
		FocusArea:         &fam,
		EntryAgentActorId: "actor_plan",
		Roles: []httpapi.CrewScenarioRole{{
			ActorId:        "actor_calendar",
			RoleKind:       httpapi.CrewRoleSpecialist,
			Responsibility: "Track calendar conflicts.",
			HandoffMode:    httpapi.CrewHandoffAskUserFirst,
		}},
	}}
	coldStart := DiagnosisInput{
		TemplateLens: httpapi.CrewTemplateLensLifeWheel,
		Evidence: EvidenceBundle{
			ActiveHelpers: scoped.Evidence.ActiveHelpers,
		},
	}

	cases := []struct {
		name      string
		input     DiagnosisInput
		minimalOp bool
	}{
		{name: "scoped", input: scoped, minimalOp: false},
		{name: "unscoped", input: unscoped, minimalOp: false},
		{name: "existing_groups_and_scenarios", input: withExisting, minimalOp: false},
		{name: "minimal_repair_no_groups", input: scoped, minimalOp: true},
		{name: "minimal_repair_with_groups", input: withExisting, minimalOp: true},
		{name: "cold_start", input: coldStart, minimalOp: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := json.Marshal(crewDiagnosisOutputSchemaWithMode(tc.input, tc.minimalOp))
			if err != nil {
				t.Fatalf("marshal schema: %v", err)
			}
			var decoded any
			if err := json.Unmarshal(raw, &decoded); err != nil {
				t.Fatalf("unmarshal schema: %v", err)
			}
			assertStrictJSONSchemaNode(t, decoded, tc.name)

			compiler := jsonschema.NewCompiler()
			if err := compiler.AddResource("schema.json", decoded); err != nil {
				t.Fatalf("add schema resource: %v", err)
			}
			if _, err := compiler.Compile("schema.json"); err != nil {
				t.Fatalf("compile schema: %v", err)
			}
		})
	}

	// Verify an unscoped strict payload with explicit null optional fields validates against both
	// the compiled JSON Schema and ParseAndValidateDiagnosisDraft.
	rawSchema, err := json.Marshal(crewDiagnosisOutputSchemaWithMode(unscoped, false))
	if err != nil {
		t.Fatalf("marshal unscoped schema: %v", err)
	}
	var schemaDoc any
	if err := json.Unmarshal(rawSchema, &schemaDoc); err != nil {
		t.Fatalf("unmarshal unscoped schema: %v", err)
	}
	compiler := jsonschema.NewCompiler()
	if err := compiler.AddResource("unscoped.json", schemaDoc); err != nil {
		t.Fatalf("add unscoped schema: %v", err)
	}
	compiled, err := compiler.Compile("unscoped.json")
	if err != nil {
		t.Fatalf("compile unscoped schema: %v", err)
	}

	strictPayload := `{
		"verdict": "propose",
		"recommended_template": "by_purpose",
		"matter_key": "family_handoffs",
		"headline": "Coordinate family scheduling cleanly",
		"summary": "Group calendar and planning helpers with one clear entry helper.",
		"warm_note": null,
		"uncertainty_note": null,
		"clarifying_question": null,
		"suggested_focus_prompts": [],
		"facts": [
			{"statement": "Tasks repeatedly bounced between two helpers.", "basis": "observed_fact", "evidence_ids": ["ev_handoff"]}
		],
		"bottlenecks": [
			{"kind": "manual_handoff", "summary": "Manual handoffs happen across calendar and planner.", "helper_actor_ids": ["actor_calendar", "actor_plan"], "evidence_ids": ["ev_handoff"]}
		],
		"operations": [
			{
				"operation_id": "op_1",
				"kind": "upsert_group",
				"template_lens": "by_purpose",
				"target_kind": "group",
				"target_label": "Family Ops",
				"before_summary": "Helpers are ungrouped.",
				"after_summary": "Create Family Ops group.",
				"impact_scope": "Organizes future family tasks only.",
				"evidence_ids": ["ev_handoff"],
				"selectable": true,
				"payload": {
					"focus_area": null,
					"group_key": "family_ops",
					"group_name": "Family Ops",
					"template_kind": "by_purpose",
					"purpose_slot": "ongoing_help",
					"member_actor_ids": null
				}
			},
			{
				"operation_id": "op_2",
				"kind": "upsert_scenario",
				"template_lens": "by_purpose",
				"target_kind": "scenario",
				"target_label": "Weekend plan",
				"before_summary": "No shared entry helper.",
				"after_summary": "Use Weekend planner as entry.",
				"impact_scope": "Routes new weekend plans cleanly.",
				"evidence_ids": ["ev_handoff"],
				"selectable": true,
				"payload": {
					"focus_area": null,
					"scenario_key": "weekend_plan",
					"scenario_name": "Weekend plan",
					"template_kind": "by_purpose",
					"entry_agent_actor_id": "actor_plan",
					"group_key": null
				}
			},
			{
				"operation_id": "op_3",
				"kind": "set_scenario_role",
				"template_lens": "by_purpose",
				"target_kind": "helper",
				"target_actor_id": "actor_calendar",
				"target_label": "Family calendar",
				"before_summary": "No explicit calendar role.",
				"after_summary": "Check conflicts on demand.",
				"impact_scope": "Applies only to weekend plan.",
				"evidence_ids": ["ev_handoff"],
				"selectable": true,
				"payload": {
					"focus_area": null,
					"scenario_key": "weekend_plan",
					"role_kind": "specialist",
					"responsibility": "Check schedule conflicts.",
					"handoff_mode": "ask_user_first",
					"handoff_to_actor_id": null
				}
			}
		],
		"out_of_scope_followups": [
			{"kind": "routine_adjustment", "target_actor_id": null, "summary": "Review weekly digest schedule separately.", "requires_separate_confirmation": true}
		]
	}`
	var instance any
	if err := json.Unmarshal([]byte(strictPayload), &instance); err != nil {
		t.Fatalf("unmarshal strict payload: %v", err)
	}
	if err := compiled.Validate(instance); err != nil {
		t.Fatalf("strict payload failed compiled JSON schema validation: %v", err)
	}
	draft, err := ParseAndValidateDiagnosisDraft([]byte(strictPayload), unscoped, "codex")
	if err != nil {
		t.Fatalf("ParseAndValidateDiagnosisDraft failed on strict null payload: %v", err)
	}
	if draft.WarmNote != "" || draft.UncertaintyNote != "" || draft.ClarifyingQuestion != "" {
		t.Fatalf("expected null optional draft strings to decode empty, got %+v", draft)
	}
	if len(draft.Operations) != 3 || draft.Operations[0].Payload.FocusArea != nil || draft.Operations[0].Payload.MemberActorIds != nil || draft.Operations[1].Payload.GroupKey != nil || draft.Operations[2].Payload.HandoffToActorId != nil {
		t.Fatalf("expected null optional payload fields to decode nil, got %+v", draft.Operations)
	}
	if len(draft.OutOfScopeFollowups) != 1 || draft.OutOfScopeFollowups[0].TargetActorId != nil {
		t.Fatalf("expected null followup target_actor_id to decode nil, got %+v", draft.OutOfScopeFollowups)
	}
}
