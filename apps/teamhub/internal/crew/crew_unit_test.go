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

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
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
	input.Scenarios = []httpapi.CrewScenario{{
		Id:                "cscn_existing_release",
		ScenarioKey:       "release_review",
		Name:              "Release Review",
		TemplateKind:      httpapi.CrewEffectiveTemplateExpertPanel,
		EntryAgentActorId: "actor_writer",
		Roles: []httpapi.CrewScenarioRole{{
			ActorId:        "actor_checker",
			DisplayName:    "Checker",
			RoleKind:       httpapi.CrewRoleReviewer,
			Responsibility: "Check release drafts",
			HandoffMode:    httpapi.CrewHandoffAskUserFirst,
		}},
	}}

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

func TestResolveSelectedOperations_DependencyOrderEquivalenceAndPartialScenarios(t *testing.T) {
	t.Parallel()

	helpers := map[string]HelperRecord{
		"actor_plan":     {ActorID: "actor_plan", DisplayName: "Weekend planner", Description: "Plans outings", Status: "active"},
		"actor_calendar": {ActorID: "actor_calendar", DisplayName: "Family calendar", Description: "Tracks schedules", Status: "active"},
	}
	fam := httpapi.CrewLifeWheelAreaFamily
	tplLife := httpapi.CrewEffectiveTemplateLifeAssistant
	tplMixed := httpapi.CrewEffectiveTemplateMixed
	slotEntry := httpapi.CrewGroupSlotScenarioEntry
	roleCoord := httpapi.CrewRoleCoordinator
	modeAsk := httpapi.CrewHandoffAskUserFirst

	gk := "family_handoff_group"
	gName := "Family schedule handoff coordination"
	sk1 := "family_handoff_flow"
	sName1 := "Family schedule handoff flow"
	sk2 := "family_handoff_flow_v2"
	sName2 := "Family schedule handoff flow v2"
	planID := "actor_plan"
	calID := "actor_calendar"
	resp := "Start family schedule tasks and confirm handoff to Family calendar"

	// Exact model display order: upsert_scenario -> set_scenario_role -> upsert_group -> upsert_scenario_v2.
	ops := []httpapi.CrewProposedOperation{
		{
			OperationId:  "create_family_handoff_scenario",
			Kind:         httpapi.CrewOpUpsertScenario,
			TemplateLens: tplLife,
			TargetKind:   httpapi.CrewOpTargetScenario,
			TargetLabel:  sName1,
			Payload: httpapi.CrewOperationPayload{
				ScenarioKey:       &sk1,
				ScenarioName:      &sName1,
				TemplateKind:      &tplLife,
				FocusArea:         &fam,
				GroupKey:          &gk,
				EntryAgentActorId: &planID,
			},
		},
		{
			OperationId:   "set_family_handoff_entry_role",
			Kind:          httpapi.CrewOpSetScenarioRole,
			TemplateLens:  tplLife,
			TargetKind:    httpapi.CrewOpTargetScenario,
			TargetActorId: &planID,
			TargetLabel:   sName1,
			Payload: httpapi.CrewOperationPayload{
				ScenarioKey:       &sk1,
				ScenarioName:      &sName1,
				TemplateKind:      &tplLife,
				FocusArea:         &fam,
				EntryAgentActorId: &planID,
				RoleKind:          &roleCoord,
				Responsibility:    &resp,
				HandoffMode:       &modeAsk,
			},
		},
		{
			OperationId:  "create_family_handoff_group",
			Kind:         httpapi.CrewOpUpsertGroup,
			TemplateLens: tplLife,
			TargetKind:   httpapi.CrewOpTargetGroup,
			TargetLabel:  gName,
			Payload: httpapi.CrewOperationPayload{
				GroupKey:     &gk,
				GroupName:    &gName,
				PurposeSlot:  &slotEntry,
				TemplateKind: &tplLife,
				FocusArea:    &fam,
			},
		},
		{
			OperationId:  "create_family_handoff_scenario_v2",
			Kind:         httpapi.CrewOpUpsertScenario,
			TemplateLens: tplMixed,
			TargetKind:   httpapi.CrewOpTargetScenario,
			TargetLabel:  sName2,
			Payload: httpapi.CrewOperationPayload{
				ScenarioKey:       &sk2,
				ScenarioName:      &sName2,
				TemplateKind:      &tplMixed,
				FocusArea:         &fam,
				GroupKey:          &gk,
				EntryAgentActorId: &planID,
			},
		},
	}
	focus := []httpapi.CrewLifeWheelArea{fam}
	sug := httpapi.CrewSuggestion{Operations: ops, FocusAreas: &focus}

	// 1. Model order, group-first order, and uncheck+recheck order MUST all produce identical
	//    dependency execution order and link BOTH scenarios to the selected group without altering display order.
	orders := map[string][]string{
		"model_order":     {"create_family_handoff_scenario", "set_family_handoff_entry_role", "create_family_handoff_group", "create_family_handoff_scenario_v2"},
		"group_first":     {"create_family_handoff_group", "set_family_handoff_entry_role", "create_family_handoff_scenario", "create_family_handoff_scenario_v2"},
		"uncheck_recheck": {"set_family_handoff_entry_role", "create_family_handoff_scenario_v2", "create_family_handoff_scenario", "create_family_handoff_group"},
	}
	for name, selected := range orders {
		resolved, err := ResolveSelectedOperations(sug, selected, nil, helpers)
		if err != nil {
			t.Fatalf("%s: ResolveSelectedOperations: %v", name, err)
		}
		if len(resolved) != 4 || resolved[0].Operation.OperationId != "create_family_handoff_group" ||
			resolved[1].Operation.OperationId != "create_family_handoff_scenario" ||
			resolved[2].Operation.OperationId != "create_family_handoff_scenario_v2" ||
			resolved[3].Operation.OperationId != "set_family_handoff_entry_role" {
			t.Fatalf("%s: unexpected execution order: [%s, %s, %s, %s]", name,
				resolved[0].Operation.OperationId, resolved[1].Operation.OperationId,
				resolved[2].Operation.OperationId, resolved[3].Operation.OperationId)
		}
		simGroups, simScenarios := SimulateCrewState(nil, nil, resolved, helpers)
		if len(simGroups) != 1 || len(simScenarios) != 2 {
			t.Fatalf("%s: expected 1 group and 2 scenarios, got %d/%d", name, len(simGroups), len(simScenarios))
		}
		for _, sc := range simScenarios {
			if sc.GroupId == nil || *sc.GroupId != simGroups[0].Id {
				t.Fatalf("%s: scenario %s lost group link: got=%v want=%s", name, sc.ScenarioKey, sc.GroupId, simGroups[0].Id)
			}
		}
		preview := BuildRoutePreview(simGroups, simScenarios, sk1, helpers)
		if len(preview.Steps) < 2 || !strings.Contains(preview.Steps[0].Label, gName) {
			t.Fatalf("%s: route preview must reflect linked group %q, got steps=%+v", name, gName, preview.Steps)
		}
	}
	// Display order on suggestion.Operations must remain untouched.
	if sug.Operations[0].OperationId != "create_family_handoff_scenario" || sug.Operations[2].OperationId != "create_family_handoff_group" {
		t.Fatalf("suggestion display order was mutated: %+v", sug.Operations)
	}

	// 2. Entry override on upsert_scenario must not be clobbered by set_scenario_role's stale payload.entry_agent_actor_id.
	ovResolved, err := ResolveSelectedOperations(sug, orders["uncheck_recheck"], []httpapi.CrewOperationOverride{
		{OperationId: "create_family_handoff_scenario", EntryAgentActorId: &calID},
	}, helpers)
	if err != nil {
		t.Fatalf("override ResolveSelectedOperations: %v", err)
	}
	_, ovScenarios := SimulateCrewState(nil, nil, ovResolved, helpers)
	for _, sc := range ovScenarios {
		if sc.ScenarioKey == sk1 && sc.EntryAgentActorId != calID {
			t.Fatalf("upsert_scenario entry override to %s was clobbered by set_scenario_role: got %s", calID, sc.EntryAgentActorId)
		}
	}

	// 3. Unselected missing group must NOT be created implicitly; scenario stays unlinked (GroupId == nil).
	partialNoGroup, err := ResolveSelectedOperations(sug, []string{"create_family_handoff_scenario", "set_family_handoff_entry_role"}, nil, helpers)
	if err != nil {
		t.Fatalf("partialNoGroup: %v", err)
	}
	pGroups, pScenarios := SimulateCrewState(nil, nil, partialNoGroup, helpers)
	if len(pGroups) != 0 || len(pScenarios) != 1 || pScenarios[0].GroupId != nil {
		t.Fatalf("unselected missing group must not be created or linked, got groups=%+v scenarios=%+v", pGroups, pScenarios)
	}

	// 4. Existing group NOT selected for rename: scenario links to existing group without mutating its name.
	existingGroup := httpapi.CrewGroup{
		Id:           "cgrp_existing_family",
		GroupKey:     gk,
		Name:         "Original Family Group",
		TemplateKind: tplLife,
		PurposeSlot:  slotEntry,
		FocusArea:    &fam,
	}
	partialExisting, err := ResolveSelectedOperations(sug, []string{"create_family_handoff_scenario", "create_family_handoff_scenario_v2"}, nil, helpers)
	if err != nil {
		t.Fatalf("partialExisting: %v", err)
	}
	eGroups, eScenarios := SimulateCrewState([]httpapi.CrewGroup{existingGroup}, nil, partialExisting, helpers)
	if len(eGroups) != 1 || eGroups[0].Name != "Original Family Group" {
		t.Fatalf("unselected group upsert must not rename existing group, got %+v", eGroups)
	}
	for _, sc := range eScenarios {
		if sc.GroupId == nil || *sc.GroupId != existingGroup.Id {
			t.Fatalf("scenario %s must link to existing group %s, got %v", sc.ScenarioKey, existingGroup.Id, sc.GroupId)
		}
	}
}

type stubQueryRowErr struct{ err error }

func (r stubQueryRowErr) Scan(...any) error { return r.err }

type stubDBTXErr struct{ err error }

func (d stubDBTXErr) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, d.err
}
func (d stubDBTXErr) Query(context.Context, string, ...any) (pgx.Rows, error) { return nil, d.err }
func (d stubDBTXErr) QueryRow(context.Context, string, ...any) pgx.Row {
	return stubQueryRowErr(d)
}

func TestLookupActiveCrewGroupIDTx_DoesNotSwallowQueryErrors(t *testing.T) {
	t.Parallel()

	// pgx.ErrNoRows maps cleanly to NULL group_id (unselected/missing group).
	gid, err := lookupActiveCrewGroupIDTx(context.Background(), store.New(stubDBTXErr{err: pgx.ErrNoRows}), "t1", "o1", "missing_group")
	if err != nil || gid.Valid {
		t.Fatalf("expected (NULL, nil) on ErrNoRows, got (%+v, %v)", gid, err)
	}

	// Any real DB/query error MUST propagate instead of being silently treated as missing group.
	boom := errors.New("connection reset by peer")
	if _, err := lookupActiveCrewGroupIDTx(context.Background(), store.New(stubDBTXErr{err: boom}), "t1", "o1", "family_handoff_group"); !errors.Is(err, boom) {
		t.Fatalf("expected DB error %v to propagate, got %v", boom, err)
	}

	// executeResolvedOperationsTx and restoreRevisionSnapshotTx must also fail closed on DB query error.
	sk := "family_handoff_flow"
	sName := "Family flow"
	gk := "family_handoff_group"
	planID := "actor_plan"
	op := ResolvedOperation{
		Operation: httpapi.CrewProposedOperation{
			OperationId:  "op_sc",
			Kind:         httpapi.CrewOpUpsertScenario,
			TemplateLens: httpapi.CrewEffectiveTemplateLifeWheel,
			Payload: httpapi.CrewOperationPayload{
				ScenarioKey:       &sk,
				ScenarioName:      &sName,
				GroupKey:          &gk,
				EntryAgentActorId: &planID,
			},
		},
	}
	if err := executeResolvedOperationsTx(context.Background(), store.New(stubDBTXErr{err: boom}), "t1", "o1", "rev_1", []ResolvedOperation{op}); !errors.Is(err, boom) {
		t.Fatalf("executeResolvedOperationsTx swallowed group lookup DB error: got %v want %v", err, boom)
	}
	snap := revisionSnapshot{Groups: map[string]groupSnapshot{gk: {Exists: false, GroupKey: gk}}}
	if err := restoreRevisionSnapshotTx(context.Background(), store.New(stubDBTXErr{err: boom}), "t1", "o1", snap); !errors.Is(err, boom) {
		t.Fatalf("restoreRevisionSnapshotTx swallowed group lookup DB error: got %v want %v", err, boom)
	}
}

func TestCrewReviewUnit_B2_B3_B5_N1_Invariants(t *testing.T) {
	t.Parallel()

	helpers := map[string]HelperRecord{
		"actor_alpha":    {ActorID: "actor_alpha", DisplayName: "Alpha", Status: "active"},
		"actor_beta1":    {ActorID: "actor_beta1", DisplayName: "SameName", Status: "active"},
		"actor_beta2":    {ActorID: "actor_beta2", DisplayName: "SameName", Status: "active"},
		"actor_archived": {ActorID: "actor_archived", DisplayName: "ArchivedOne", Status: "archived"},
	}

	// B2: Child operations without existing or selected parent must fail validation.
	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	gk := "g_new"
	gName := "New Group"
	sk := "sc_new"
	sName := "New Scenario"
	alpha := "actor_alpha"
	beta1 := "actor_beta1"
	beta2 := "actor_beta2"
	arch := "actor_archived"
	roleSpec := httpapi.CrewRoleSpecialist
	modeAsk := httpapi.CrewHandoffAskUserFirst
	modeDirect := httpapi.CrewHandoffDirectReport
	respLong := strings.Repeat("r", 240)

	sugB2 := httpapi.CrewSuggestion{
		Operations: []httpapi.CrewProposedOperation{
			{OperationId: "op_g", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl, Payload: httpapi.CrewOperationPayload{GroupKey: &gk, GroupName: &gName}},
			{OperationId: "op_mem", Kind: httpapi.CrewOpAssignGroupMember, TemplateLens: tpl, TargetActorId: &alpha, Payload: httpapi.CrewOperationPayload{GroupKey: &gk}},
			{OperationId: "op_sc", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl, Payload: httpapi.CrewOperationPayload{ScenarioKey: &sk, ScenarioName: &sName, EntryAgentActorId: &beta1}},
			{OperationId: "op_role", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl, TargetActorId: &alpha, Payload: httpapi.CrewOperationPayload{ScenarioKey: &sk, RoleKind: &roleSpec, Responsibility: &respLong, HandoffMode: &modeDirect, HandoffToActorId: &beta1}},
		},
	}
	resChildOnly, err := ResolveSelectedOperations(sugB2, []string{"op_mem", "op_role"}, nil, helpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations: %v", err)
	}
	if depErr := validateSelectedOperationDependencies(sugB2, resChildOnly, nil, nil); !errors.Is(depErr, ErrInvalid) || !strings.Contains(depErr.Error(), "op_g") {
		t.Fatalf("expected B2 ErrInvalid naming parent op_g, got %v", depErr)
	}
	// SimulateCrewState must never implicitly fabricate missing parents either.
	simG, simS := SimulateCrewState(nil, nil, resChildOnly, helpers)
	if len(simG) != 0 || len(simS) != 0 {
		t.Fatalf("SimulateCrewState must not implicitly create unchecked parents, got groups=%d scenarios=%d", len(simG), len(simS))
	}

	// B3: focus_areas=["family"] rejects mutating an untagged existing group and excludes untagged groups from preview.
	fam := httpapi.CrewLifeWheelAreaFamily
	untaggedGroup := httpapi.CrewGroup{Id: "cgrp_untagged", GroupKey: "experts_panel", Name: "Experts", TemplateKind: tpl}
	opTouchUntagged := ResolvedOperation{
		Operation: httpapi.CrewProposedOperation{
			OperationId:   "op_touch",
			Kind:          httpapi.CrewOpAssignGroupMember,
			TemplateLens:  httpapi.CrewEffectiveTemplateMixed,
			TargetActorId: &alpha,
			Payload:       httpapi.CrewOperationPayload{GroupKey: ptrTestStr("experts_panel"), FocusArea: &fam},
		},
	}
	if err := ensureOperationsRespectFocusAreas([]ResolvedOperation{opTouchUntagged}, []httpapi.CrewLifeWheelArea{fam}, []httpapi.CrewGroup{untaggedGroup}, nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected B3 ErrInvalid for untagged existing group under focus_areas, got %v", err)
	}
	fg, _ := filterCrewStateForPreview([]httpapi.CrewGroup{untaggedGroup}, nil, []httpapi.CrewLifeWheelArea{fam}, "")
	if len(fg) != 0 {
		t.Fatalf("filterCrewStateForPreview must exclude untagged groups under focus_areas, got %+v", fg)
	}

	// B5: Structured DirectReportDisclosure survives 240-char text, distinguishes same-name helpers,
	// enforces recipient participation in the final scenario, updates on override, and clears on ask_user_first.
	resDirectNoRole, err := ResolveSelectedOperations(sugB2, []string{"op_sc", "op_role"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_role", HandoffToActorId: &beta2},
	}, helpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations direct_report override: %v", err)
	}
	_, simDirectNoRole := SimulateCrewState(nil, nil, resDirectNoRole, helpers)
	if err := validateTouchedScenariosActive(resDirectNoRole, simDirectNoRole, helpers); !errors.Is(err, ErrInvalid) {
		t.Fatalf("direct_report targeting unroled non-entry helper beta2 must fail validation, got %v", err)
	}
	resDirect, err := ResolveSelectedOperations(sugB2, []string{"op_sc", "op_role"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_sc", EntryAgentActorId: &beta2},
		{OperationId: "op_role", HandoffToActorId: &beta2},
	}, helpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations direct_report with entry beta2: %v", err)
	}
	if resDirect[1].Operation.DirectReportDisclosure == nil ||
		resDirect[1].Operation.DirectReportDisclosure.SenderActorId != alpha ||
		resDirect[1].Operation.DirectReportDisclosure.RecipientActorId != beta2 ||
		resDirect[1].Operation.DirectReportDisclosure.ContentScope != DirectReportBoundedContentScope {
		t.Fatalf("expected exact structured direct_report_disclosure for beta2, got %+v", resDirect[1].Operation.DirectReportDisclosure)
	}
	_, simDirectScns := SimulateCrewState(nil, nil, resDirect, helpers)
	if err := validateTouchedScenariosActive(resDirect, simDirectScns, helpers); err != nil {
		t.Fatalf("direct_report targeting scenario entry beta2 must validate, got %v", err)
	}
	preview := BuildRoutePreview(nil, simDirectScns, sk, helpers)
	foundStepDisclosure := false
	for _, st := range preview.Steps {
		if st.DirectReportDisclosure != nil {
			foundStepDisclosure = true
			if st.DirectReportDisclosure.RecipientActorId != beta2 || !strings.Contains(st.Label, "SameName") {
				t.Fatalf("route step disclosure mismatch: step=%+v", st)
			}
		}
	}
	if !foundStepDisclosure {
		t.Fatalf("expected route preview step to carry structured direct_report_disclosure: %+v", preview.Steps)
	}
	resAsk, err := ResolveSelectedOperations(sugB2, []string{"op_sc", "op_role"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_role", HandoffMode: &modeAsk},
	}, helpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations switch to ask_user_first: %v", err)
	}
	if resAsk[1].Operation.DirectReportDisclosure != nil {
		t.Fatalf("switching direct_report -> ask_user_first must clear direct_report_disclosure, got %+v", resAsk[1].Operation.DirectReportDisclosure)
	}
	// Self-report must fail.
	if _, err := ResolveSelectedOperations(sugB2, []string{"op_sc", "op_role"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_role", HandoffToActorId: &alpha},
	}, helpers); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for self direct_report, got %v", err)
	}

	// N1: remove_scenario_role targeting archived helper passes resolution & touched-scenario active check,
	// whereas leaving archived helper attached fails validateTouchedScenariosActive with ErrHelperArchived.
	existingWithArchived := []httpapi.CrewScenario{{
		Id:                "cscn_arch",
		ScenarioKey:       sk,
		Name:              sName,
		TemplateKind:      tpl,
		EntryAgentActorId: alpha,
		Roles:             []httpapi.CrewScenarioRole{{ActorId: arch, DisplayName: "ArchivedOne", RoleKind: roleSpec, Responsibility: "Old", HandoffMode: modeAsk}},
	}}
	sugN1 := httpapi.CrewSuggestion{
		Operations: []httpapi.CrewProposedOperation{
			{OperationId: "op_rename", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl, Payload: httpapi.CrewOperationPayload{ScenarioKey: &sk, ScenarioName: &sName, EntryAgentActorId: &alpha}},
			{OperationId: "op_rm_arch", Kind: httpapi.CrewOpRemoveScenarioRole, TemplateLens: tpl, TargetActorId: &arch, Payload: httpapi.CrewOperationPayload{ScenarioKey: &sk}},
		},
	}
	resRenameOnly, err := ResolveSelectedOperations(sugN1, []string{"op_rename"}, nil, helpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations rename: %v", err)
	}
	_, simStillArch := SimulateCrewState(nil, existingWithArchived, resRenameOnly, helpers)
	if err := validateTouchedScenariosActive(resRenameOnly, simStillArch, helpers); !errors.Is(err, ErrHelperArchived) {
		t.Fatalf("expected ErrHelperArchived when touched scenario retains archived role, got %v", err)
	}
	resRemoveArch, err := ResolveSelectedOperations(sugN1, []string{"op_rm_arch"}, nil, helpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations remove archived role must succeed: %v", err)
	}
	_, simCleaned := SimulateCrewState(nil, existingWithArchived, resRemoveArch, helpers)
	if err := validateTouchedScenariosActive(resRemoveArch, simCleaned, helpers); err != nil {
		t.Fatalf("cleaned scenario after removing archived role must validate active, got %v", err)
	}
}

func ptrTestStr(s string) *string { return &s }
