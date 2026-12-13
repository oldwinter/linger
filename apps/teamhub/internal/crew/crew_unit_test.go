package crew

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func testHelpers() (map[string]HelperRecord, map[string]HelperRecord) {
	writer := HelperRecord{ActorID: "actor_writer", DisplayName: "Writer", Description: "Drafts docs", Status: "active"}
	checker := HelperRecord{ActorID: "actor_checker", DisplayName: "Checker", Description: "Checks facts", Status: "active"}
	archived := HelperRecord{ActorID: "actor_old", DisplayName: "OldHelper", Description: "Retired", Status: "archived"}
	active := map[string]HelperRecord{
		writer.ActorID:  writer,
		checker.ActorID: checker,
	}
	all := map[string]HelperRecord{
		writer.ActorID:   writer,
		checker.ActorID:  checker,
		archived.ActorID: archived,
	}
	return active, all
}

func testDiagnosisInput() DiagnosisInput {
	active, all := testHelpers()
	ev := httpapi.CrewEvidenceItem{
		EvidenceId:     "ev_handoff_1",
		Kind:           httpapi.CrewEvidenceManualHandoffPattern,
		WindowDays:     30,
		HelperActorIds: []string{"actor_writer", "actor_checker"},
		Summary:        "4 of 5 release drafts needed manual handoff between Writer and Checker.",
	}
	return DiagnosisInput{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_owner",
		TemplateLens: httpapi.CrewTemplateLensExpertPanel,
		StateVersion: 1,
		Evidence: EvidenceBundle{
			WindowDays:    30,
			ActiveHelpers: active,
			ArchivedHelpers: map[string]HelperRecord{
				"actor_old": all["actor_old"],
			},
			Items:               []httpapi.CrewEvidenceItem{ev},
			ByID:                map[string]httpapi.CrewEvidenceItem{ev.EvidenceId: ev},
			EvidenceFingerprint: "fp_1",
		},
	}
}

func TestParseAndValidateDiagnosisDraft_RejectsFabricatedEvidenceAndArchivedHelpers(t *testing.T) {
	t.Parallel()
	input := testDiagnosisInput()

	// 1. Fabricated evidence_id must fail closed.
	fabricated := map[string]any{
		"verdict":              "propose",
		"recommended_template": "expert_panel",
		"matter_key":           "release_review",
		"headline":             "Set up Writer and Checker panel",
		"summary":              "Split drafting and fact checking.",
		"facts": []map[string]any{{
			"statement":    "Drafts needed handoffs.",
			"basis":        "observed_fact",
			"evidence_ids": []string{"ev_invented_999"},
		}},
		"bottlenecks": []map[string]any{},
		"operations": []map[string]any{{
			"operation_id":   "op_1",
			"kind":           "upsert_scenario",
			"template_lens":  "expert_panel",
			"target_kind":    "scenario",
			"target_label":   "Release Review",
			"before_summary": "No scenario.",
			"after_summary":  "Writer leads.",
			"impact_scope":   "New tasks only.",
			"evidence_ids":   []string{"ev_handoff_1"},
			"selectable":     true,
			"payload": map[string]any{
				"scenario_key":         "release_review",
				"scenario_name":        "Release Review",
				"template_kind":        "expert_panel",
				"entry_agent_actor_id": "actor_writer",
			},
		}},
		"out_of_scope_followups": []any{},
	}
	raw, _ := json.Marshal(fabricated)
	if _, err := ParseAndValidateDiagnosisDraft(raw, input, "test-model"); !errors.Is(err, ErrInvalidModelOutput) {
		t.Fatalf("expected ErrInvalidModelOutput for fabricated evidence_id, got %v", err)
	}

	// 2. Archived helper referenced in operation must fail closed.
	archivedOp := map[string]any{
		"verdict":              "propose",
		"recommended_template": "expert_panel",
		"matter_key":           "release_review",
		"headline":             "Set up panel",
		"summary":              "Use OldHelper.",
		"facts":                []any{},
		"bottlenecks":          []any{},
		"operations": []map[string]any{{
			"operation_id":   "op_1",
			"kind":           "upsert_scenario",
			"template_lens":  "expert_panel",
			"target_kind":    "scenario",
			"target_label":   "Release Review",
			"before_summary": "No scenario.",
			"after_summary":  "OldHelper leads.",
			"impact_scope":   "New tasks only.",
			"evidence_ids":   []string{"ev_handoff_1"},
			"selectable":     true,
			"payload": map[string]any{
				"scenario_key":         "release_review",
				"scenario_name":        "Release Review",
				"template_kind":        "expert_panel",
				"entry_agent_actor_id": "actor_old",
			},
		}},
		"out_of_scope_followups": []any{},
	}
	rawArchived, _ := json.Marshal(archivedOp)
	if _, err := ParseAndValidateDiagnosisDraft(rawArchived, input, "test-model"); !errors.Is(err, ErrInvalidModelOutput) {
		t.Fatalf("expected ErrInvalidModelOutput for archived helper reference, got %v", err)
	}

	// 3. Cold-start needs_input without clarifying_question must fail closed.
	coldBad := map[string]any{
		"verdict":                "needs_input",
		"recommended_template":   "by_purpose",
		"matter_key":             "cold_start",
		"headline":               "Tell me what you use helpers for",
		"summary":                "Not enough records yet.",
		"facts":                  []any{},
		"bottlenecks":            []any{},
		"operations":             []any{},
		"out_of_scope_followups": []any{},
	}
	rawCold, _ := json.Marshal(coldBad)
	if _, err := ParseAndValidateDiagnosisDraft(rawCold, input, "test-model"); !errors.Is(err, ErrInvalidModelOutput) {
		t.Fatalf("expected ErrInvalidModelOutput for needs_input missing clarifying_question, got %v", err)
	}
}

func TestParseAndValidateDiagnosisDraft_DirectReportEnforcesRecipientAndScopeDisclosure(t *testing.T) {
	t.Parallel()
	input := testDiagnosisInput()

	directReportDraft := map[string]any{
		"verdict":              "propose",
		"recommended_template": "expert_panel",
		"matter_key":           "release_direct",
		"headline":             "Route drafts straight to Checker",
		"summary":              "Writer hands bounded draft to Checker.",
		"facts": []map[string]any{{
			"statement":    "4 of 5 drafts required handoff.",
			"basis":        "observed_fact",
			"evidence_ids": []string{"ev_handoff_1"},
		}},
		"bottlenecks": []any{},
		"operations": []map[string]any{{
			"operation_id":    "op_role_1",
			"kind":            "set_scenario_role",
			"template_lens":   "expert_panel",
			"target_kind":     "helper",
			"target_actor_id": "actor_writer",
			"target_label":    "Writer",
			"before_summary":  "No role assigned.",
			"after_summary":   "Writer drafts release notes.",
			"impact_scope":    "Applies to new release review tasks.",
			"evidence_ids":    []string{"ev_handoff_1"},
			"selectable":      true,
			"payload": map[string]any{
				"scenario_key":        "release_review",
				"role_kind":           "coordinator",
				"responsibility":      "Drafts concise release summary.",
				"handoff_to_actor_id": "actor_checker",
				"handoff_mode":        "direct_report",
			},
		}},
		"out_of_scope_followups": []any{},
	}
	raw, _ := json.Marshal(directReportDraft)
	draft, err := ParseAndValidateDiagnosisDraft(raw, input, "test-model")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(draft.Operations) != 1 {
		t.Fatalf("expected 1 operation, got %d", len(draft.Operations))
	}
	op := draft.Operations[0]
	if !strings.Contains(op.AfterSummary, "Checker") {
		t.Fatalf("expected direct_report after_summary to explicitly name recipient Checker, got %q", op.AfterSummary)
	}
	if !strings.Contains(strings.ToLower(op.ImpactScope), "checker") || !strings.Contains(strings.ToLower(op.ImpactScope), "scope") {
		t.Fatalf("expected direct_report impact_scope to disclose recipient and bounded content scope, got %q", op.ImpactScope)
	}
}

func TestResolveSelectedOperationsAndSimulateCrewState_PartialSelectionAndOverrideParity(t *testing.T) {
	t.Parallel()
	_, allHelpers := testHelpers()

	groupKey := "active_releases"
	groupName := "Release Crew"
	slot := httpapi.CrewGroupSlotOneTimeGoal
	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	scKey := "release_review"
	scName := "Release Review"
	writerID := "actor_writer"
	checkerID := "actor_checker"
	roleEntry := httpapi.CrewRoleCoordinator
	resp := "Draft weekly release summary"
	handoffDirect := httpapi.CrewHandoffDirectReport

	ops := []httpapi.CrewProposedOperation{
		{
			OperationId:   "op_group",
			Kind:          httpapi.CrewOpUpsertGroup,
			TemplateLens:  tpl,
			TargetKind:    httpapi.CrewOpTargetGroup,
			TargetLabel:   groupName,
			BeforeSummary: "No group",
			AfterSummary:  "Create Release Crew",
			ImpactScope:   "Grouping only",
			EvidenceIds:   []string{"ev_1"},
			Selectable:    true,
			Payload: httpapi.CrewOperationPayload{
				GroupKey:       &groupKey,
				GroupName:      &groupName,
				PurposeSlot:    &slot,
				TemplateKind:   &tpl,
				MemberActorIds: &[]string{writerID},
			},
		},
		{
			OperationId:   "op_scenario",
			Kind:          httpapi.CrewOpUpsertScenario,
			TemplateLens:  tpl,
			TargetKind:    httpapi.CrewOpTargetScenario,
			TargetLabel:   scName,
			BeforeSummary: "No scenario",
			AfterSummary:  "Create Release Review",
			ImpactScope:   "New tasks only",
			EvidenceIds:   []string{"ev_1"},
			Selectable:    true,
			Payload: httpapi.CrewOperationPayload{
				ScenarioKey:       &scKey,
				ScenarioName:      &scName,
				TemplateKind:      &tpl,
				EntryAgentActorId: &writerID,
			},
		},
		{
			OperationId:   "op_role",
			Kind:          httpapi.CrewOpSetScenarioRole,
			TemplateLens:  tpl,
			TargetKind:    httpapi.CrewOpTargetHelper,
			TargetActorId: &writerID,
			TargetLabel:   "Writer",
			BeforeSummary: "No role",
			AfterSummary:  "Writer hands off to Checker",
			ImpactScope:   "New tasks only",
			EvidenceIds:   []string{"ev_1"},
			Selectable:    true,
			Payload: httpapi.CrewOperationPayload{
				ScenarioKey:      &scKey,
				RoleKind:         &roleEntry,
				Responsibility:   &resp,
				HandoffToActorId: &checkerID,
				HandoffMode:      &handoffDirect,
			},
		},
	}

	sug := httpapi.CrewSuggestion{Operations: ops}

	// Select ONLY op_scenario and op_role (omit op_group!) and override entry actor from Writer to Checker.
	resolved, err := ResolveSelectedOperations(
		sug,
		[]string{"op_scenario", "op_role"},
		[]httpapi.CrewOperationOverride{
			{
				OperationId:       "op_scenario",
				EntryAgentActorId: &checkerID,
			},
		},
		allHelpers,
	)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations failed: %v", err)
	}
	if len(resolved) != 2 {
		t.Fatalf("expected strictly 2 selected ops, got %d", len(resolved))
	}
	for _, r := range resolved {
		if r.Operation.OperationId == "op_group" {
			t.Fatal("unselected operation op_group was smuggled into resolved list")
		}
	}

	simGroups, simScenarios := SimulateCrewState(nil, nil, resolved, allHelpers)
	if len(simGroups) != 0 {
		t.Fatalf("unselected group creation must not appear in simulated state, got %d groups", len(simGroups))
	}
	if len(simScenarios) != 1 {
		t.Fatalf("expected 1 simulated scenario, got %d", len(simScenarios))
	}
	if simScenarios[0].EntryAgentActorId != checkerID {
		t.Fatalf("expected overridden entry actor %s, got %s", checkerID, simScenarios[0].EntryAgentActorId)
	}

	preview := BuildRoutePreview(simGroups, simScenarios, scKey, allHelpers)
	if preview.Mode != httpapi.CrewRouteModeCrewScenario {
		t.Fatalf("expected crew_scenario preview mode, got %s", preview.Mode)
	}
	foundDirectDisclosure := false
	for _, step := range preview.Steps {
		if step.HandoffMode != nil && *step.HandoffMode == httpapi.CrewHandoffDirectReport &&
			strings.Contains(step.Label, "Checker") {
			foundDirectDisclosure = true
		}
	}
	if !foundDirectDisclosure {
		t.Fatalf("expected direct_report route preview step to explicitly disclose recipient Checker, got steps=%+v", preview.Steps)
	}

	// Overriding to an archived helper must fail closed with ErrHelperArchived.
	archivedID := "actor_old"
	_, err = ResolveSelectedOperations(
		sug,
		[]string{"op_scenario"},
		[]httpapi.CrewOperationOverride{
			{
				OperationId:       "op_scenario",
				EntryAgentActorId: &archivedID,
			},
		},
		allHelpers,
	)
	if !errors.Is(err, ErrHelperArchived) {
		t.Fatalf("expected ErrHelperArchived when overriding to archived helper, got %v", err)
	}
}

func TestModelDiagnoser_HTTPFramingAndErrorMapping(t *testing.T) {
	t.Parallel()
	input := testDiagnosisInput()

	// 1. Nil client must fail closed with ErrModelUnconfigured without silent fallback.
	if _, err := NewModelDiagnoser(nil, time.Second).Diagnose(context.Background(), input); !errors.Is(err, ErrModelUnconfigured) {
		t.Fatalf("expected ErrModelUnconfigured for nil client, got %v", err)
	}

	// 2. Valid structured JSON response via ModelCallClient verifies framing, schema, and validation.
	var captured struct {
		Kind   string            `json:"kind"`
		Owner  map[string]string `json:"owner"`
		Input  string            `json:"input"`
		Output struct {
			Name   string         `json:"name"`
			Schema map[string]any `json:"schema"`
		} `json:"output"`
	}
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
			t.Errorf("decode model call request: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"model": "anotherme-test-v1",
			"output": {
				"verdict": "no_change_needed",
				"recommended_template": "expert_panel",
				"matter_key": "steady_state",
				"headline": "Your crew already fits recent work",
				"summary": "Writer and Checker split work cleanly with no bottleneck.",
				"facts": [{"statement": "4 of 5 drafts stayed within the pair.", "basis": "observed_fact", "evidence_ids": ["ev_handoff_1"]}],
				"bottlenecks": [],
				"operations": []
			}
		}`))
	}))
	t.Cleanup(okSrv.Close)

	client, err := roomagent.NewModelCallClient(okSrv.URL, "svc-token")
	if err != nil {
		t.Fatalf("NewModelCallClient: %v", err)
	}
	draft, err := NewModelDiagnoser(client, 5*time.Second).Diagnose(context.Background(), input)
	if err != nil {
		t.Fatalf("Diagnose valid response: %v", err)
	}
	if draft.Verdict != httpapi.CrewVerdictNoChangeNeeded || draft.ModelUsed != "anotherme-test-v1" {
		t.Fatalf("unexpected draft: verdict=%s model=%q", draft.Verdict, draft.ModelUsed)
	}
	if captured.Kind != "insight" || captured.Owner["ownerActorId"] != input.OwnerActorID || captured.Output.Name != "anotherme_crew_diagnosis" {
		t.Fatalf("unexpected model call envelope: %+v", captured)
	}
	if !strings.Contains(captured.Input, "<crew_diagnosis_evidence>") || !strings.Contains(captured.Input, "ev_handoff_1") {
		t.Fatalf("expected fenced evidence payload, got %q", captured.Input)
	}

	// 3. Offline computer status error maps cleanly to ErrComputerOffline (no silent fallback).
	offlineSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_COMPUTER_OFFLINE","message":"offline","request_id":"req_1"}}`))
	}))
	t.Cleanup(offlineSrv.Close)
	offClient, err := roomagent.NewModelCallClient(offlineSrv.URL, "svc-token")
	if err != nil {
		t.Fatalf("NewModelCallClient offline: %v", err)
	}
	if _, err := NewModelDiagnoser(offClient, 5*time.Second).Diagnose(context.Background(), input); !errors.Is(err, ErrComputerOffline) {
		t.Fatalf("expected ErrComputerOffline, got %v", err)
	}
}

func TestBuiltinTemplates_FourCombinableIncludingOrderedLifeWheel(t *testing.T) {
	t.Parallel()
	defs := BuiltinTemplates()
	if len(defs) != 4 {
		t.Fatalf("expected 4 builtin templates, got %d", len(defs))
	}
	wantAreas := []httpapi.CrewLifeWheelArea{
		httpapi.CrewLifeWheelAreaHealth,
		httpapi.CrewLifeWheelAreaCareer,
		httpapi.CrewLifeWheelAreaFinances,
		httpapi.CrewLifeWheelAreaGrowth,
		httpapi.CrewLifeWheelAreaFamily,
		httpapi.CrewLifeWheelAreaIntimacy,
		httpapi.CrewLifeWheelAreaFriends,
		httpapi.CrewLifeWheelAreaLeisure,
	}
	wheel := defs[3]
	if wheel.Id != httpapi.CrewTemplateLifeWheel || !wheel.Combinable || wheel.DefaultFocusAreas == nil {
		t.Fatalf("unexpected 4th template: %+v", wheel)
	}
	got, _ := json.Marshal(*wheel.DefaultFocusAreas)
	want, _ := json.Marshal(wantAreas)
	if string(got) != string(want) {
		t.Fatalf("default_focus_areas order mismatch: got=%s want=%s", got, want)
	}

	// normalizeFocusAreas deduplicates and rejects unknown or oversized lists.
	raw := []httpapi.CrewLifeWheelArea{httpapi.CrewLifeWheelAreaFamily, httpapi.CrewLifeWheelAreaHealth, httpapi.CrewLifeWheelAreaFamily}
	deduped, err := normalizeFocusAreas(&raw)
	if err != nil || len(deduped) != 2 || deduped[0] != httpapi.CrewLifeWheelAreaFamily || deduped[1] != httpapi.CrewLifeWheelAreaHealth {
		t.Fatalf("unexpected deduped focus areas: %+v err=%v", deduped, err)
	}
	bad := []httpapi.CrewLifeWheelArea{"unknown_domain"}
	if _, err := normalizeFocusAreas(&bad); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for unknown focus_area, got %v", err)
	}
}

func TestCrewDiagnosisOutputSchema_DynamicConstraintsForFocusAreasAndColdStart(t *testing.T) {
	t.Parallel()

	// 1. Focus areas without focus_prompt: omit user_stated_goal, lock focus_area enum, enforce per-kind required fields.
	input := testDiagnosisInput()
	input.TemplateLens = httpapi.CrewTemplateLensLifeWheel
	input.FocusAreas = []httpapi.CrewLifeWheelArea{httpapi.CrewLifeWheelAreaFamily}
	careerArea := httpapi.CrewLifeWheelAreaCareer
	input.Scenarios = []httpapi.CrewScenario{{
		ScenarioKey:       "weekly_work",
		Name:              "Career planning",
		EntryAgentActorId: "actor_checker",
		TemplateKind:      httpapi.CrewEffectiveTemplateLifeWheel,
		FocusArea:         &careerArea,
	}}
	schema := crewDiagnosisOutputSchema(input)
	rawSchema, _ := json.Marshal(schema)
	schemaText := string(rawSchema)
	if strings.Contains(schemaText, "user_stated_goal") {
		t.Fatalf("schema must omit user_stated_goal when focus_prompt is empty: %s", schemaText)
	}
	if strings.Contains(schemaText, `"weekly_work"`) {
		t.Fatalf("schema must not expose unselected career scenario key in remove_scenario_role: %s", schemaText)
	}
	props := schema["properties"].(map[string]any)
	ops := props["operations"].(map[string]any)
	items := ops["items"].(map[string]any)
	variants, ok := items["anyOf"].([]map[string]any)
	if !ok || len(variants) < 4 {
		t.Fatalf("expected discriminated anyOf operation variants, got %+v", items)
	}
	for _, v := range variants {
		p := v["properties"].(map[string]any)["payload"].(map[string]any)
		pReq := p["required"].([]string)
		hasFocusReq := false
		for _, r := range pReq {
			if r == "focus_area" {
				hasFocusReq = true
			}
		}
		if !hasFocusReq {
			t.Fatalf("expected focus_area required on variant payload when focus_areas selected: %+v", v)
		}
		faEnum := p["properties"].(map[string]any)["focus_area"].(map[string]any)["enum"].([]string)
		if len(faEnum) != 1 || faEnum[0] != "family" {
			t.Fatalf("expected focus_area enum restricted to [family], got %+v", faEnum)
		}
	}

	// 2. Empty cold start (no evidence, no focus_prompt, no existing crew): lock verdict to needs_input and maxItems=0.
	coldInput := testDiagnosisInput()
	coldInput.TemplateLens = httpapi.CrewTemplateLensLifeWheel
	coldInput.FocusAreas = []httpapi.CrewLifeWheelArea{httpapi.CrewLifeWheelAreaFamily}
	coldInput.Evidence.Items = nil
	coldInput.Evidence.ByID = map[string]httpapi.CrewEvidenceItem{}
	coldSchema := crewDiagnosisOutputSchema(coldInput)
	coldProps := coldSchema["properties"].(map[string]any)
	verdictEnum := coldProps["verdict"].(map[string]any)["enum"].([]string)
	if len(verdictEnum) != 1 || verdictEnum[0] != "needs_input" {
		t.Fatalf("expected cold-start verdict enum [needs_input], got %+v", verdictEnum)
	}
	if coldProps["operations"].(map[string]any)["maxItems"].(int) != 0 {
		t.Fatalf("expected cold-start operations maxItems=0")
	}
}

func TestParseAndValidateDiagnosisDraft_LifeWheelFocusAreasAndSameKeyGuards(t *testing.T) {
	t.Parallel()

	// 1. Comma-only headline and user_stated_goal without focus_prompt must fail closed.
	coldInput := testDiagnosisInput()
	coldInput.TemplateLens = httpapi.CrewTemplateLensLifeWheel
	coldInput.FocusAreas = []httpapi.CrewLifeWheelArea{httpapi.CrewLifeWheelAreaFamily}
	coldInput.Evidence.Items = nil
	coldInput.Evidence.ByID = map[string]httpapi.CrewEvidenceItem{}

	commaDraft, _ := json.Marshal(map[string]any{
		"verdict":              "needs_input",
		"recommended_template": "life_wheel",
		"matter_key":           "cold_family",
		"headline":             ",",
		"summary":              "Not enough usage records yet to recommend changes.",
		"clarifying_question":  "Which family routine would you like help organizing first?",
		"facts":                []any{},
		"bottlenecks":          []any{},
		"operations":           []any{},
	})
	if _, err := ParseAndValidateDiagnosisDraft(commaDraft, coldInput, "test"); !errors.Is(err, ErrInvalidModelOutput) {
		t.Fatalf("expected ErrInvalidModelOutput for punctuation-only headline, got %v", err)
	}

	goalWithoutPrompt, _ := json.Marshal(map[string]any{
		"verdict":              "no_change_needed",
		"recommended_template": "life_wheel",
		"matter_key":           "family_focus",
		"headline":             "Family helpers look steady",
		"summary":              "No changes needed right now.",
		"facts": []map[string]any{{
			"statement":    "User picked family focus area.",
			"basis":        "user_stated_goal",
			"evidence_ids": []string{},
		}},
		"bottlenecks": []any{},
		"operations":  []any{},
	})
	if _, err := ParseAndValidateDiagnosisDraft(goalWithoutPrompt, coldInput, "test"); !errors.Is(err, ErrInvalidModelOutput) {
		t.Fatalf("expected ErrInvalidModelOutput when user_stated_goal used without focus_prompt, got %v", err)
	}

	// 2. 8x8 selected-area enforcement: 8 same-area accepted, 56 cross-area rejected.
	areas := DefaultLifeWheelAreas()
	matched, blocked := 0, 0
	for _, selected := range areas {
		in := testDiagnosisInput()
		in.TemplateLens = httpapi.CrewTemplateLensLifeWheel
		in.FocusAreas = []httpapi.CrewLifeWheelArea{selected}
		for _, tagged := range areas {
			raw, _ := json.Marshal(map[string]any{
				"verdict":              "propose",
				"recommended_template": "life_wheel",
				"matter_key":           "wheel_test",
				"headline":             "Set up focused coordinator",
				"summary":              "Organize the selected area cleanly.",
				"facts": []map[string]any{{
					"statement":    "Manual handoffs observed.",
					"basis":        "observed_fact",
					"evidence_ids": []string{"ev_handoff_1"},
				}},
				"bottlenecks": []any{},
				"operations": []map[string]any{{
					"operation_id":   "op_1",
					"kind":           "upsert_scenario",
					"template_lens":  "life_wheel",
					"target_kind":    "scenario",
					"target_label":   "Focused Scenario",
					"before_summary": "No division yet",
					"after_summary":  "Writer coordinates",
					"impact_scope":   "Only new tasks",
					"evidence_ids":   []string{"ev_handoff_1"},
					"selectable":     true,
					"payload": map[string]any{
						"scenario_key":         "focused_scenario",
						"scenario_name":        "Focused Scenario",
						"template_kind":        "life_wheel",
						"focus_area":           tagged,
						"entry_agent_actor_id": "actor_writer",
					},
				}},
			})
			_, err := ParseAndValidateDiagnosisDraft(raw, in, "test")
			if selected == tagged {
				if err != nil {
					t.Errorf("expected match %s to succeed, got %v", selected, err)
				} else {
					matched++
				}
			} else if !errors.Is(err, ErrInvalidModelOutput) {
				t.Errorf("expected mismatch selected=%s tagged=%s to fail closed, got %v", selected, tagged, err)
			} else {
				blocked++
			}
		}
	}
	if matched != 8 || blocked != 56 {
		t.Fatalf("expected 8 matched and 56 blocked, got matched=%d blocked=%d", matched, blocked)
	}

	// 3. Reject same-key overwrite across unselected area AND untagged mixed operation when focus_areas selected.
	focused := testDiagnosisInput()
	focused.TemplateLens = httpapi.CrewTemplateLensLifeWheel
	focused.FocusAreas = []httpapi.CrewLifeWheelArea{httpapi.CrewLifeWheelAreaFamily}
	career := httpapi.CrewLifeWheelAreaCareer
	focused.Groups = []httpapi.CrewGroup{{
		Id:             "cgrp_career",
		GroupKey:       "career_core",
		Name:           "Career Core",
		TemplateKind:   httpapi.CrewEffectiveTemplateLifeWheel,
		PurposeSlot:    httpapi.CrewGroupSlotOngoingHelp,
		FocusArea:      &career,
		MemberActorIds: []string{"actor_checker"},
	}}
	focused.Scenarios = []httpapi.CrewScenario{{
		Id:                "cscn_career",
		ScenarioKey:       "weekly_work",
		Name:              "Career planning",
		TemplateKind:      httpapi.CrewEffectiveTemplateLifeWheel,
		FocusArea:         &career,
		EntryAgentActorId: "actor_checker",
	}}

	for _, tc := range []struct {
		name        string
		scenarioKey string
		lens        string
		tag         string
	}{
		{"same-key-unselected-area", "weekly_work", "life_wheel", "family"},
		{"mixed-missing-focus-area", "weekly_family", "mixed", ""},
	} {
		payload := map[string]any{
			"scenario_key":         tc.scenarioKey,
			"scenario_name":        "Weekly family",
			"template_kind":        tc.lens,
			"entry_agent_actor_id": "actor_writer",
		}
		if tc.tag != "" {
			payload["focus_area"] = tc.tag
		}
		raw, _ := json.Marshal(map[string]any{
			"verdict":              "propose",
			"recommended_template": "mixed",
			"matter_key":           "focus_guard",
			"headline":             "Family coordination",
			"summary":              "Check family scope guard.",
			"facts":                []any{},
			"bottlenecks":          []any{},
			"operations": []map[string]any{{
				"operation_id":   "op_guard",
				"kind":           "upsert_scenario",
				"template_lens":  tc.lens,
				"target_kind":    "scenario",
				"target_label":   "Weekly family",
				"before_summary": "None",
				"after_summary":  "Writer leads",
				"impact_scope":   "New tasks",
				"evidence_ids":   []string{"ev_handoff_1"},
				"selectable":     true,
				"payload":        payload,
			}},
		})
		if _, err := ParseAndValidateDiagnosisDraft(raw, focused, "test"); !errors.Is(err, ErrInvalidModelOutput) {
			t.Fatalf("case %s: expected ErrInvalidModelOutput, got %v", tc.name, err)
		}
	}

	// 4. ensureOperationsRespectFocusAreas and BuildRoutePreview protect unselected career scenario.
	family := httpapi.CrewLifeWheelAreaFamily
	scKey := "weekly_work"
	scName := "Attempted overwrite"
	writerID := "actor_writer"
	overwriteOp := ResolvedOperation{
		Operation: httpapi.CrewProposedOperation{
			OperationId: "op_overwrite",
			Kind:        httpapi.CrewOpUpsertScenario,
			Payload: httpapi.CrewOperationPayload{
				ScenarioKey:       &scKey,
				ScenarioName:      &scName,
				EntryAgentActorId: &writerID,
				FocusArea:         &family,
			},
		},
	}
	if err := ensureOperationsRespectFocusAreas([]ResolvedOperation{overwriteOp}, focused.FocusAreas, focused.Groups, focused.Scenarios); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ensureOperationsRespectFocusAreas to block same-key career overwrite, got %v", err)
	}

	before := BuildRoutePreview(focused.Groups, focused.Scenarios, "weekly_family", focused.Evidence.ActiveHelpers)
	if before.FocusArea != nil || before.Mode != httpapi.CrewRouteModeManualHandoff {
		t.Fatalf("before preview for new weekly_family must not fall back to unrelated career state, got %+v", before)
	}
	filtGroups, filtScenarios := filterCrewStateForPreview(focused.Groups, focused.Scenarios, focused.FocusAreas, "")
	if len(filtGroups) != 0 || len(filtScenarios) != 0 {
		t.Fatalf("focus_areas filter must exclude unrelated career items, got groups=%d scenarios=%d", len(filtGroups), len(filtScenarios))
	}
}

func TestGroupMemberOverlap_NormalizedBeforePreviewAndConsistentForHistoricalSuggestions(t *testing.T) {
	t.Parallel()

	helpers := map[string]HelperRecord{
		"actor_plan":     {ActorID: "actor_plan", DisplayName: "Weekend planner", Description: "Plans outings", Status: "active"},
		"actor_calendar": {ActorID: "actor_calendar", DisplayName: "Family calendar", Description: "Tracks calendar", Status: "active"},
		"actor_extra":    {ActorID: "actor_extra", DisplayName: "Extra helper", Description: "Helps with errands", Status: "active"},
	}
	ev := httpapi.CrewEvidenceItem{
		EvidenceId:     "ev_handoff",
		Kind:           httpapi.CrewEvidenceManualHandoffPattern,
		WindowDays:     30,
		HelperActorIds: []string{"actor_plan", "actor_calendar"},
		Summary:        "5 of 6 tasks involved sequential transfers from Weekend planner to Family calendar.",
	}
	in := DiagnosisInput{
		TenantID:     "tenant_1",
		OwnerActorID: "owner_1",
		TemplateLens: httpapi.CrewTemplateLensLifeWheel,
		FocusAreas:   []httpapi.CrewLifeWheelArea{httpapi.CrewLifeWheelAreaFamily},
		StateVersion: 1,
		Evidence: EvidenceBundle{
			WindowDays:          30,
			ActiveHelpers:       helpers,
			Items:               []httpapi.CrewEvidenceItem{ev},
			ByID:                map[string]httpapi.CrewEvidenceItem{ev.EvidenceId: ev},
			EvidenceFingerprint: "fp_overlap",
		},
	}

	// 1. Replay actual local-model shape: upsert_group lists [actor_calendar, actor_plan]
	//    while assign_group_member separately lists actor_plan. Must accept the valid draft
	//    and strip actor_plan from upsert_group BEFORE user-visible preview.
	rawModelOutput, _ := json.Marshal(map[string]any{
		"verdict":              "propose",
		"recommended_template": "life_assistant",
		"matter_key":           "family_handoff_friction",
		"headline":             "Family schedule tasks still rely on repeated manual handoffs",
		"summary":              "Create a family schedule group and optional helper assignment.",
		"facts": []map[string]any{{
			"basis":        "observed_fact",
			"statement":    "5 of 6 tasks involved sequential transfers.",
			"evidence_ids": []string{"ev_handoff"},
		}},
		"bottlenecks": []any{},
		"operations": []map[string]any{
			{
				"operation_id":   "create_family_group",
				"kind":           "upsert_group",
				"template_lens":  "life_assistant",
				"target_kind":    "group",
				"target_label":   "Family schedule coordination group",
				"before_summary": "No family group",
				"after_summary":  "Create family schedule group",
				"impact_scope":   "Family schedule coordination only",
				"evidence_ids":   []string{"ev_handoff"},
				"selectable":     true,
				"payload": map[string]any{
					"focus_area":       "family",
					"group_key":        "family_schedule_group",
					"group_name":       "Family schedule coordination",
					"purpose_slot":     "ongoing_help",
					"template_kind":    "life_assistant",
					"member_actor_ids": []string{"actor_calendar", "actor_plan"},
				},
			},
			{
				"operation_id":    "assign_planner_to_family_group",
				"kind":            "assign_group_member",
				"template_lens":   "life_assistant",
				"target_kind":     "helper",
				"target_actor_id": "actor_plan",
				"target_label":    "Weekend planner",
				"before_summary":  "Not in family group",
				"after_summary":   "Assign Weekend planner to family group",
				"impact_scope":    "Family schedule coordination only",
				"evidence_ids":    []string{"ev_handoff"},
				"selectable":      true,
				"payload": map[string]any{
					"focus_area":    "family",
					"group_key":     "family_schedule_group",
					"group_name":    "Family schedule coordination",
					"purpose_slot":  "ongoing_help",
					"template_kind": "life_assistant",
				},
			},
		},
	})

	draft, err := ParseAndValidateDiagnosisDraft(rawModelOutput, in, "local-spark")
	if err != nil {
		t.Fatalf("valid draft with overlapping group member must be normalized, not rejected: %v", err)
	}
	if draft.Operations[0].Payload.MemberActorIds == nil || len(*draft.Operations[0].Payload.MemberActorIds) != 1 || (*draft.Operations[0].Payload.MemberActorIds)[0] != "actor_calendar" {
		t.Fatalf("preview upsert_group must strip separately assigned actor_plan, got %+v", draft.Operations[0].Payload.MemberActorIds)
	}

	sug := httpapi.CrewSuggestion{Operations: draft.Operations, FocusAreas: &in.FocusAreas}
	// Select ONLY create_family_group -> actor_plan must NOT be added.
	opsGroupOnly, err := ResolveSelectedOperations(sug, []string{"create_family_group"}, nil, helpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations group-only: %v", err)
	}
	simGroups, _ := SimulateCrewState(nil, nil, opsGroupOnly, helpers)
	if len(simGroups) != 1 || len(simGroups[0].MemberActorIds) != 1 || simGroups[0].MemberActorIds[0] != "actor_calendar" {
		t.Fatalf("selecting only create_family_group must yield [actor_calendar] only, got %+v", simGroups)
	}

	// Select BOTH -> both members added cleanly.
	opsBoth, err := ResolveSelectedOperations(sug, []string{"create_family_group", "assign_planner_to_family_group"}, nil, helpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations both: %v", err)
	}
	simBoth, _ := SimulateCrewState(nil, nil, opsBoth, helpers)
	if len(simBoth) != 1 || len(simBoth[0].MemberActorIds) != 2 {
		t.Fatalf("selecting both ops must yield 2 members, got %+v", simBoth)
	}

	// 2. Historical pre-normalized suggestion (raw overlap still stored in DB) with two different
	//    separate assign_group_member rows and an already-existing member on currentGroups:
	gk := "family_schedule_group"
	gName := "Family schedule v2"
	fam := httpapi.CrewLifeWheelAreaFamily
	planID := "actor_plan"
	extraID := "actor_extra"
	tpl := httpapi.CrewEffectiveTemplateLifeWheel
	histSug := httpapi.CrewSuggestion{
		FocusAreas: &in.FocusAreas,
		Operations: []httpapi.CrewProposedOperation{
			{
				OperationId:  "op_grp_hist",
				Kind:         httpapi.CrewOpUpsertGroup,
				TemplateLens: tpl,
				Payload: httpapi.CrewOperationPayload{
					GroupKey:       &gk,
					GroupName:      &gName,
					FocusArea:      &fam,
					MemberActorIds: &[]string{"actor_calendar", "actor_plan", "actor_extra"},
				},
			},
			{
				OperationId:   "op_assign_plan",
				Kind:          httpapi.CrewOpAssignGroupMember,
				TemplateLens:  tpl,
				TargetActorId: &planID,
				Payload:       httpapi.CrewOperationPayload{GroupKey: &gk, FocusArea: &fam},
			},
			{
				OperationId:   "op_assign_extra",
				Kind:          httpapi.CrewOpAssignGroupMember,
				TemplateLens:  tpl,
				TargetActorId: &extraID,
				Payload:       httpapi.CrewOperationPayload{GroupKey: &gk, FocusArea: &fam},
			},
		},
	}
	existingGroups := []httpapi.CrewGroup{{
		Id:             "cgrp_existing",
		GroupKey:       gk,
		Name:           "Family schedule",
		TemplateKind:   tpl,
		FocusArea:      &fam,
		MemberActorIds: []string{"actor_calendar"},
	}}
	// Select group update + assign_extra ONLY (leave assign_plan unchecked).
	// Result must preserve existing actor_calendar, add actor_extra, and exclude unchecked actor_plan!
	histResolved, err := ResolveSelectedOperations(histSug, []string{"op_grp_hist", "op_assign_extra"}, nil, helpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations historical: %v", err)
	}
	histGroups, _ := SimulateCrewState(existingGroups, nil, histResolved, helpers)
	if len(histGroups) != 1 || len(histGroups[0].MemberActorIds) != 2 {
		t.Fatalf("expected existing actor_calendar + selected actor_extra only, got %+v", histGroups)
	}
	for _, mid := range histGroups[0].MemberActorIds {
		if mid == "actor_plan" {
			t.Fatalf("unchecked actor_plan leaked from historical suggestion: %+v", histGroups[0].MemberActorIds)
		}
	}
}
