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
