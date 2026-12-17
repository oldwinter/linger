package crew

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func familyHandoffTestInput() DiagnosisInput {
	helpers := map[string]HelperRecord{
		"actor_calendar": {ActorID: "actor_calendar", DisplayName: "Family calendar", Description: "Summarize family schedules and event options", Status: "active"},
		"actor_plan":     {ActorID: "actor_plan", DisplayName: "Weekend planner", Description: "Compare weekend outings for the family", Status: "active"},
	}
	ev := httpapi.CrewEvidenceItem{
		EvidenceId:     "ev_handoff",
		Kind:           httpapi.CrewEvidenceManualHandoffPattern,
		WindowDays:     30,
		HelperActorIds: []string{"actor_plan", "actor_calendar"},
		Summary:        "5 of 6 tasks in the last 30 days involved sequential transfer from Weekend planner to Family calendar",
	}
	return DiagnosisInput{
		TenantID:     "tenant_demo",
		OwnerActorID: "owner_demo",
		TemplateLens: httpapi.CrewTemplateLensLifeWheel,
		FocusAreas:   []httpapi.CrewLifeWheelArea{httpapi.CrewLifeWheelAreaFamily},
		StateVersion: 1,
		Evidence: EvidenceBundle{
			WindowDays:          30,
			ActiveHelpers:       helpers,
			Items:               []httpapi.CrewEvidenceItem{ev},
			ByID:                map[string]httpapi.CrewEvidenceItem{ev.EvidenceId: ev},
			EvidenceFingerprint: "fp_family_handoff",
		},
	}
}

func makeFamilyOp(opID, kind, targetKind string, targetActorID string, payload map[string]any) map[string]any {
	op := map[string]any{
		"operation_id":   opID,
		"kind":           kind,
		"template_lens":  "life_wheel",
		"target_kind":    targetKind,
		"target_label":   "Family coordination",
		"before_summary": "Manual transfers between helpers.",
		"after_summary":  "Organized family coordination.",
		"impact_scope":   "New family coordination tasks only.",
		"evidence_ids":   []string{"ev_handoff"},
		"selectable":     true,
		"payload":        payload,
	}
	if targetActorID != "" {
		op["target_actor_id"] = targetActorID
	}
	return op
}

func wrapFamilyDraft(ops []map[string]any) []byte {
	raw, _ := json.Marshal(map[string]any{
		"verdict":              "propose",
		"recommended_template": "life_wheel",
		"matter_key":           "family-handoff-friction",
		"headline":             "Family task handoffs can use one clear entry point",
		"summary":              "Organize Weekend planner and Family calendar for new family tasks.",
		"facts": []map[string]any{{
			"basis":        "observed_fact",
			"statement":    "5 of 6 recent tasks moved manually from Weekend planner to Family calendar.",
			"evidence_ids": []string{"ev_handoff"},
		}},
		"bottlenecks": []map[string]any{{
			"kind":             "manual_handoff_pattern",
			"summary":          "Repeated manual handoffs between Weekend planner and Family calendar.",
			"helper_actor_ids": []string{"actor_plan", "actor_calendar"},
			"evidence_ids":     []string{"ev_handoff"},
		}},
		"operations": ops,
	})
	return raw
}

func TestParseAndValidateDiagnosisDraft_ParentDependenciesDuplicateIDsAndSchemaHygiene(t *testing.T) {
	t.Parallel()

	input := familyHandoffTestInput()

	// 1. Exact duplicate operation_id shape from local model output MUST be rejected without silent rewriting.
	dupOps := []map[string]any{
		makeFamilyOp("create_family_group", "upsert_group", "group", "", map[string]any{
			"focus_area":       "family",
			"group_key":        "family-coordination",
			"group_name":       "Family coordination",
			"purpose_slot":     "ongoing_help",
			"template_kind":    "life_wheel",
			"member_actor_ids": []string{"actor_calendar", "actor_plan"},
		}),
		makeFamilyOp("set_family_entry_role", "set_scenario_role", "helper", "actor_calendar", map[string]any{
			"focus_area":     "family",
			"scenario_key":   "family-coordination",
			"role_kind":      "coordinator",
			"responsibility": "Coordinate family schedules.",
			"handoff_mode":   "ask_user_first",
		}),
		makeFamilyOp("set_family_entry_role", "set_scenario_role", "helper", "actor_plan", map[string]any{
			"focus_area":     "family",
			"scenario_key":   "family-coordination",
			"role_kind":      "specialist",
			"responsibility": "Suggest weekend options.",
			"handoff_mode":   "ask_user_first",
		}),
	}
	if _, err := ParseAndValidateDiagnosisDraft(wrapFamilyDraft(dupOps), input, "local-model"); !errors.Is(err, ErrInvalidModelOutput) || !strings.Contains(err.Error(), "duplicate operation_id") {
		t.Fatalf("expected duplicate operation_id rejection, got %v", err)
	}

	// 2. Unique IDs but missing parent upsert_scenario (and no existing scenario) MUST fail before persistence.
	missingScenarioOps := []map[string]any{
		dupOps[0],
		dupOps[1],
		makeFamilyOp("set_family_planner_role", "set_scenario_role", "helper", "actor_plan", map[string]any{
			"focus_area":     "family",
			"scenario_key":   "family-coordination",
			"role_kind":      "specialist",
			"responsibility": "Suggest weekend options.",
			"handoff_mode":   "ask_user_first",
		}),
	}
	if _, err := ParseAndValidateDiagnosisDraft(wrapFamilyDraft(missingScenarioOps), input, "local-model"); !errors.Is(err, ErrInvalidModelOutput) || !strings.Contains(err.Error(), `non-existent scenario "family-coordination"`) {
		t.Fatalf("expected missing parent scenario rejection, got %v", err)
	}

	// 3. assign_group_member targeting non-existent group with no sibling upsert_group MUST fail before persistence.
	missingGroupOps := []map[string]any{
		makeFamilyOp("op_1", "assign_group_member", "helper", "actor_plan", map[string]any{
			"focus_area": "family",
			"group_key":  "missing_group",
		}),
	}
	if _, err := ParseAndValidateDiagnosisDraft(wrapFamilyDraft(missingGroupOps), input, "local-model"); !errors.Is(err, ErrInvalidModelOutput) || !strings.Contains(err.Error(), `non-existent group "missing_group"`) {
		t.Fatalf("expected missing parent group rejection, got %v", err)
	}

	// 4. upsert_scenario referencing non-existent group_key without sibling upsert_group MUST fail.
	danglingGroupLinkOps := []map[string]any{
		makeFamilyOp("op_1", "upsert_scenario", "scenario", "", map[string]any{
			"focus_area":           "family",
			"scenario_key":         "family_weekend",
			"scenario_name":        "Family weekend",
			"template_kind":        "life_wheel",
			"entry_agent_actor_id": "actor_plan",
			"group_key":            "ghost_group",
		}),
	}
	if _, err := ParseAndValidateDiagnosisDraft(wrapFamilyDraft(danglingGroupLinkOps), input, "local-model"); !errors.Is(err, ErrInvalidModelOutput) || !strings.Contains(err.Error(), `non-existent group "ghost_group"`) {
		t.Fatalf("expected dangling group_key rejection, got %v", err)
	}

	// 5. Standalone upsert_scenario (no group_key) + set_scenario_role MUST succeed and pass dry-run immediately.
	standaloneOps := []map[string]any{
		makeFamilyOp("op_1", "upsert_scenario", "scenario", "", map[string]any{
			"focus_area":           "family",
			"scenario_key":         "family_weekend",
			"scenario_name":        "Family weekend",
			"template_kind":        "life_wheel",
			"entry_agent_actor_id": "actor_plan",
		}),
		makeFamilyOp("op_2", "set_scenario_role", "helper", "actor_calendar", map[string]any{
			"focus_area":     "family",
			"scenario_key":   "family_weekend",
			"role_kind":      "specialist",
			"responsibility": "Confirm dates on the family calendar.",
			"handoff_mode":   "ask_user_first",
		}),
	}
	standaloneDraft, err := ParseAndValidateDiagnosisDraft(wrapFamilyDraft(standaloneOps), input, "local-model")
	if err != nil {
		t.Fatalf("valid standalone scenario draft must pass, got %v", err)
	}
	sug := httpapi.CrewSuggestion{Operations: standaloneDraft.Operations, FocusAreas: &input.FocusAreas}
	resolved, err := ResolveSelectedOperations(sug, []string{"op_1", "op_2"}, nil, input.Evidence.ActiveHelpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations standalone: %v", err)
	}
	if err := validateSelectedOperationDependencies(sug, resolved, nil, nil); err != nil {
		t.Fatalf("standalone full selection must pass dependency check: %v", err)
	}

	// 6. Existing parent group/scenario allows child operations without repeating upsert_group/upsert_scenario.
	fam := httpapi.CrewLifeWheelAreaFamily
	withParents := input
	withParents.Groups = []httpapi.CrewGroup{{
		Id:             "cgrp_fam",
		GroupKey:       "family_existing",
		Name:           "Family Existing",
		TemplateKind:   httpapi.CrewEffectiveTemplateLifeWheel,
		PurposeSlot:    httpapi.CrewGroupSlotOngoingHelp,
		FocusArea:      &fam,
		MemberActorIds: []string{"actor_calendar"},
	}}
	withParents.Scenarios = []httpapi.CrewScenario{{
		Id:                "cscn_fam",
		ScenarioKey:       "family_existing_flow",
		Name:              "Family Existing Flow",
		TemplateKind:      httpapi.CrewEffectiveTemplateLifeWheel,
		FocusArea:         &fam,
		EntryAgentActorId: "actor_plan",
	}}
	existingParentOps := []map[string]any{
		makeFamilyOp("op_1", "assign_group_member", "helper", "actor_plan", map[string]any{
			"focus_area": "family",
			"group_key":  "family_existing",
		}),
		makeFamilyOp("op_2", "set_scenario_role", "helper", "actor_calendar", map[string]any{
			"focus_area":     "family",
			"scenario_key":   "family_existing_flow",
			"role_kind":      "specialist",
			"responsibility": "Keep schedule conflicts clear.",
			"handoff_mode":   "ask_user_first",
		}),
	}
	if _, err := ParseAndValidateDiagnosisDraft(wrapFamilyDraft(existingParentOps), withParents, "local-model"); err != nil {
		t.Fatalf("child ops targeting existing parent group/scenario must succeed, got %v", err)
	}

	// 7. Output schema must NOT put parent-creation fields on assign_group_member or set_scenario_role.
	schema := crewDiagnosisOutputSchema(input)
	variants := schema["properties"].(map[string]any)["operations"].(map[string]any)["items"].(map[string]any)["anyOf"].([]map[string]any)
	for _, v := range variants {
		props := v["properties"].(map[string]any)
		kind := props["kind"].(map[string]any)["enum"].([]string)[0]
		pProps := props["payload"].(map[string]any)["properties"].(map[string]any)
		switch kind {
		case "assign_group_member":
			for _, forbidden := range []string{"group_name", "template_kind", "purpose_slot"} {
				if _, found := pProps[forbidden]; found {
					t.Fatalf("assign_group_member schema must not expose parent field %q", forbidden)
				}
			}
		case "set_scenario_role":
			for _, forbidden := range []string{"scenario_name", "template_kind", "group_key", "entry_agent_actor_id"} {
				if _, found := pProps[forbidden]; found {
					t.Fatalf("set_scenario_role schema must not expose parent field %q", forbidden)
				}
			}
		}
	}
}

func TestModelDiagnoser_BoundedRepairRetryAndPrivacyPreservation(t *testing.T) {
	t.Parallel()

	input := familyHandoffTestInput()
	invalidDraftJSON := wrapFamilyDraft([]map[string]any{
		makeFamilyOp("set_family_entry_role", "set_scenario_role", "helper", "actor_calendar", map[string]any{
			"focus_area":     "family",
			"scenario_key":   "family-coordination",
			"role_kind":      "coordinator",
			"responsibility": "Coordinate family schedules.",
			"handoff_mode":   "ask_user_first",
		}),
		makeFamilyOp("set_family_entry_role", "set_scenario_role", "helper", "actor_plan", map[string]any{
			"focus_area":     "family",
			"scenario_key":   "family-coordination",
			"role_kind":      "specialist",
			"responsibility": "Suggest weekend options.",
			"handoff_mode":   "ask_user_first",
		}),
	})
	validDraftJSON := wrapFamilyDraft([]map[string]any{
		makeFamilyOp("op_1", "upsert_group", "group", "", map[string]any{
			"focus_area":       "family",
			"group_key":        "family_coordination",
			"group_name":       "Family coordination",
			"purpose_slot":     "ongoing_help",
			"template_kind":    "life_wheel",
			"member_actor_ids": []string{"actor_plan", "actor_calendar"},
		}),
		makeFamilyOp("op_2", "upsert_scenario", "scenario", "", map[string]any{
			"focus_area":           "family",
			"scenario_key":         "family_weekend_plan",
			"scenario_name":        "Family weekend planning",
			"template_kind":        "life_wheel",
			"group_key":            "family_coordination",
			"entry_agent_actor_id": "actor_plan",
		}),
		makeFamilyOp("op_3", "set_scenario_role", "helper", "actor_calendar", map[string]any{
			"focus_area":     "family",
			"scenario_key":   "family_weekend_plan",
			"role_kind":      "specialist",
			"responsibility": "Confirm dates and conflicts on the family calendar.",
			"handoff_mode":   "ask_user_first",
		}),
	})

	type capturedCall struct {
		Kind         string            `json:"kind"`
		Key          string            `json:"key"`
		Owner        map[string]string `json:"owner"`
		Instructions string            `json:"instructions"`
		Input        string            `json:"input"`
		Output       struct {
			Name   string         `json:"name"`
			Schema map[string]any `json:"schema"`
		} `json:"output"`
	}

	// 1. Recover in 1 bounded repair retry with identical evidence/owner/kind and narrowed
	//    single-operation repair schema (no dangling group_key), immediately rehearseable,
	//    and grounded entry-only after_summary/impact_scope even if model prose over-promises handoff.
	overpromisingOp := makeFamilyOp("op_1", "upsert_scenario", "scenario", "", map[string]any{
		"focus_area":           "family",
		"scenario_key":         "family_weekend_plan",
		"scenario_name":        "Family weekend planning",
		"template_kind":        "life_wheel",
		"entry_agent_actor_id": "actor_plan",
	})
	overpromisingOp["after_summary"] = "Automatically hands off weekend tasks to Family calendar."
	overpromisingOp["impact_scope"] = "Enables automatic handoff between Weekend planner and Family calendar."
	standaloneValidJSON := wrapFamilyDraft([]map[string]any{overpromisingOp})
	var calls []capturedCall
	var callNum atomic.Int32
	repairSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var c capturedCall
		if err := json.NewDecoder(r.Body).Decode(&c); err != nil {
			t.Errorf("decode request: %v", err)
		}
		calls = append(calls, c)
		w.Header().Set("Content-Type", "application/json")
		n := callNum.Add(1)
		out := invalidDraftJSON
		if n == 2 {
			out = standaloneValidJSON
		}
		resp, _ := json.Marshal(map[string]any{
			"model":  "local-spark-test",
			"output": json.RawMessage(out),
		})
		_, _ = w.Write(resp)
	}))
	t.Cleanup(repairSrv.Close)

	client, err := roomagent.NewModelCallClient(repairSrv.URL, "svc-token")
	if err != nil {
		t.Fatalf("NewModelCallClient: %v", err)
	}
	draft, err := NewModelDiagnoser(client, 5*time.Second).Diagnose(context.Background(), input)
	if err != nil {
		t.Fatalf("expected bounded 1-retry repair to succeed, got %v", err)
	}
	if len(calls) != 2 {
		t.Fatalf("expected exactly 2 model calls (1 initial + 1 repair), got %d", len(calls))
	}
	if calls[0].Input != calls[1].Input {
		t.Fatal("repair call must send identical structured evidence input with zero extra data")
	}
	if calls[1].Kind != "insight" || calls[1].Owner["ownerActorId"] != input.OwnerActorID || !strings.HasSuffix(calls[1].Key, ":repair1") {
		t.Fatalf("unexpected repair call metadata: %+v", calls[1])
	}
	if !strings.Contains(calls[1].Instructions, "duplicate operation_id") {
		t.Fatalf("repair instructions must include concise validation failure reason, got %q", calls[1].Instructions)
	}
	// Verify narrowed repair schema enforces operations.maxItems=1 and omits dangling group_key when no groups exist.
	repairOpsSchema := calls[1].Output.Schema["properties"].(map[string]any)["operations"].(map[string]any)
	if repairOpsSchema["maxItems"].(float64) != 1 {
		t.Fatalf("minimal repair schema must constrain operations.maxItems=1, got %v", repairOpsSchema["maxItems"])
	}
	repairVariants := repairOpsSchema["items"].(map[string]any)["anyOf"].([]any)
	if len(repairVariants) != 2 {
		t.Fatalf("minimal repair schema must expose only 2 self-contained variants (upsert_scenario, upsert_group), got %d", len(repairVariants))
	}
	scPayloadProps := repairVariants[0].(map[string]any)["properties"].(map[string]any)["payload"].(map[string]any)["properties"].(map[string]any)
	if _, hasGroupKey := scPayloadProps["group_key"]; hasGroupKey {
		t.Fatalf("minimal repair upsert_scenario must omit group_key when no eligible groups exist: %+v", scPayloadProps)
	}
	// Entry-only upsert_scenario (0 roles) must use server-grounded actual scope rather than over-promised model handoff prose.
	if len(draft.Operations) != 1 ||
		!strings.Contains(draft.Operations[0].AfterSummary, "Weekend planner") ||
		!strings.Contains(draft.Operations[0].AfterSummary, "no role handoff rules configured") ||
		!strings.Contains(draft.Operations[0].ImpactScope, "no automatic or direct handoffs") ||
		strings.Contains(draft.Operations[0].AfterSummary, "Automatically hands off") {
		t.Fatalf("entry-only upsert_scenario must replace over-promised handoff prose with structured scope: after=%q scope=%q",
			draft.Operations[0].AfterSummary, draft.Operations[0].ImpactScope)
	}
	// Full suggestion returned by Diagnose must pass dry-run dependency validation immediately.
	allIDs := make([]string, 0, len(draft.Operations))
	for _, op := range draft.Operations {
		allIDs = append(allIDs, op.OperationId)
	}
	sug := httpapi.CrewSuggestion{Operations: draft.Operations, FocusAreas: &input.FocusAreas}
	resolved, err := ResolveSelectedOperations(sug, allIDs, nil, input.Evidence.ActiveHelpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations repaired draft: %v", err)
	}
	if err := validateSelectedOperationDependencies(sug, resolved, nil, nil); err != nil {
		t.Fatalf("repaired draft full selection failed dependency validation: %v", err)
	}
	simG, simS := SimulateCrewState(nil, nil, resolved, input.Evidence.ActiveHelpers)
	if len(simG) != 0 || len(simS) != 1 || simS[0].EntryAgentActorId != "actor_plan" {
		t.Fatalf("repaired standalone draft simulation mismatch: groups=%+v scenarios=%+v", simG, simS)
	}
	_ = validDraftJSON

	// 2. If the bounded retry ALSO fails validation, fail closed with ErrInvalidModelOutput after strictly 2 calls.
	var failCount atomic.Int32
	alwaysBadSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		failCount.Add(1)
		w.Header().Set("Content-Type", "application/json")
		resp, _ := json.Marshal(map[string]any{
			"model":  "local-spark-test",
			"output": json.RawMessage(invalidDraftJSON),
		})
		_, _ = w.Write(resp)
	}))
	t.Cleanup(alwaysBadSrv.Close)
	badClient, err := roomagent.NewModelCallClient(alwaysBadSrv.URL, "svc-token")
	if err != nil {
		t.Fatalf("NewModelCallClient alwaysBad: %v", err)
	}
	if _, err := NewModelDiagnoser(badClient, 5*time.Second).Diagnose(context.Background(), input); !errors.Is(err, ErrInvalidModelOutput) {
		t.Fatalf("expected ErrInvalidModelOutput after bounded retry exhaustion, got %v", err)
	}
	if got := failCount.Load(); got != 2 {
		t.Fatalf("expected strictly 2 total calls (max 1 retry), got %d", got)
	}

	// 3. Offline/availability errors must NEVER trigger repair retries (strictly 1 call).
	var offlineCount atomic.Int32
	offlineSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		offlineCount.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_COMPUTER_OFFLINE","message":"offline","request_id":"req_off"}}`))
	}))
	t.Cleanup(offlineSrv.Close)
	offClient, err := roomagent.NewModelCallClient(offlineSrv.URL, "svc-token")
	if err != nil {
		t.Fatalf("NewModelCallClient offline: %v", err)
	}
	if _, err := NewModelDiagnoser(offClient, 5*time.Second).Diagnose(context.Background(), input); !errors.Is(err, ErrComputerOffline) {
		t.Fatalf("expected ErrComputerOffline, got %v", err)
	}
	if got := offlineCount.Load(); got != 1 {
		t.Fatalf("offline error must not retry, expected 1 call, got %d", got)
	}
}

func TestCrewReviewRereviewUnit_RoleOnlyEntryProtectionAndDirectReportParticipantGuard(t *testing.T) {
	t.Parallel()

	helpers := map[string]HelperRecord{
		"actor_a": {ActorID: "actor_a", DisplayName: "Alpha", Status: "active"},
		"actor_b": {ActorID: "actor_b", DisplayName: "Beta", Status: "active"},
		"actor_c": {ActorID: "actor_c", DisplayName: "Gamma", Status: "active"},
	}
	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	sk := "existing_flow"
	sName := "Existing Flow"
	alpha, beta, gamma := "actor_a", "actor_b", "actor_c"
	roleSpec := httpapi.CrewRoleSpecialist
	modeAsk := httpapi.CrewHandoffAskUserFirst
	resp := "Review draft"

	existing := []httpapi.CrewScenario{{
		Id:                "cscn_existing",
		ScenarioKey:       sk,
		Name:              sName,
		TemplateKind:      tpl,
		EntryAgentActorId: alpha,
	}}
	sug := httpapi.CrewSuggestion{
		Operations: []httpapi.CrewProposedOperation{
			{
				OperationId: "op_sc", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
				Payload: httpapi.CrewOperationPayload{
					ScenarioKey: &sk, ScenarioName: &sName, TemplateKind: &tpl, EntryAgentActorId: &beta,
				},
			},
			{
				OperationId: "op_role", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl, TargetActorId: &gamma,
				Payload: httpapi.CrewOperationPayload{
					ScenarioKey: &sk, EntryAgentActorId: &beta, RoleKind: &roleSpec, Responsibility: &resp, HandoffMode: &modeAsk,
				},
			},
		},
	}

	// 1. Selecting ONLY op_role must NOT change existing scenario entry from alpha to beta.
	resRoleOnly, err := ResolveSelectedOperations(sug, []string{"op_role"}, nil, helpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations role-only: %v", err)
	}
	_, simRoleOnly := SimulateCrewState(nil, existing, resRoleOnly, helpers)
	if len(simRoleOnly) != 1 || simRoleOnly[0].EntryAgentActorId != alpha {
		t.Fatalf("role-only selection must preserve existing entry %s, got %+v", alpha, simRoleOnly)
	}

	// 2. Selecting BOTH op_sc and op_role updates entry to beta.
	resBoth, err := ResolveSelectedOperations(sug, []string{"op_sc", "op_role"}, nil, helpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations both: %v", err)
	}
	_, simBoth := SimulateCrewState(nil, existing, resBoth, helpers)
	if len(simBoth) != 1 || simBoth[0].EntryAgentActorId != beta {
		t.Fatalf("selecting upsert_scenario + role must update entry to %s, got %+v", beta, simBoth)
	}

	// 3. Explicit user override on op_role DOES update entry to gamma.
	resExplicit, err := ResolveSelectedOperations(sug, []string{"op_role"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_role", EntryAgentActorId: &gamma},
	}, helpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations explicit override: %v", err)
	}
	_, simExplicit := SimulateCrewState(nil, existing, resExplicit, helpers)
	if len(simExplicit) != 1 || simExplicit[0].EntryAgentActorId != gamma {
		t.Fatalf("explicit EntryAgentActorId override must update entry to %s, got %+v", gamma, simExplicit)
	}

	// 4. ParseAndValidateDiagnosisDraft rejects direct_report targeting a helper with no role who is not entry.
	ev := httpapi.CrewEvidenceItem{EvidenceId: "ev_1", Kind: httpapi.CrewEvidenceManualHandoffPattern, WindowDays: 28, Summary: "Transfers"}
	diagIn := DiagnosisInput{
		TenantID: "t1", OwnerActorID: "owner_1", TemplateLens: httpapi.CrewTemplateLensExpertPanel, StateVersion: 1,
		Evidence: EvidenceBundle{
			WindowDays: 28, ActiveHelpers: helpers,
			Items: []httpapi.CrewEvidenceItem{ev}, ByID: map[string]httpapi.CrewEvidenceItem{ev.EvidenceId: ev},
			EvidenceFingerprint: "fp_b5",
		},
	}
	rawNoRoleRecipient, _ := json.Marshal(map[string]any{
		"verdict": "propose", "recommended_template": "expert_panel", "matter_key": "b5_part",
		"headline": "Direct report to unroled helper", "summary": "Should be rejected before persistence.",
		"facts": []any{}, "bottlenecks": []any{},
		"operations": []map[string]any{
			{
				"operation_id": "op_1", "kind": "upsert_scenario", "template_lens": "expert_panel",
				"target_kind": "scenario", "target_label": "Flow", "before_summary": "None",
				"after_summary": "Alpha enters", "impact_scope": "New tasks", "evidence_ids": []string{"ev_1"}, "selectable": true,
				"payload": map[string]any{"scenario_key": "flow_1", "scenario_name": "Flow", "template_kind": "expert_panel", "entry_agent_actor_id": "actor_a"},
			},
			{
				"operation_id": "op_2", "kind": "set_scenario_role", "template_lens": "expert_panel",
				"target_kind": "helper", "target_actor_id": "actor_b", "target_label": "Beta", "before_summary": "None",
				"after_summary": "Beta reports to Gamma", "impact_scope": "New tasks", "evidence_ids": []string{"ev_1"}, "selectable": true,
				"payload": map[string]any{
					"scenario_key": "flow_1", "role_kind": "specialist", "responsibility": "Draft",
					"handoff_mode": "direct_report", "handoff_to_actor_id": "actor_c",
				},
			},
		},
	})
	if _, err := ParseAndValidateDiagnosisDraft(rawNoRoleRecipient, diagIn, "test"); !errors.Is(err, ErrInvalidModelOutput) || !strings.Contains(err.Error(), "must be the scenario entry helper or hold a role") {
		t.Fatalf("expected ErrInvalidModelOutput for unroled direct_report recipient, got %v", err)
	}

	// 5. Self-handoff under ask_user_first or on_demand (exact Spark handoff-output.json pattern:
	//    target_actor_id == handoff_to_actor_id) MUST fail closed in ParseAndValidateDiagnosisDraft
	//    and in ResolveSelectedOperations overrides, while ask_user_first with NO handoff_to_actor_id remains valid.
	for _, mode := range []string{"ask_user_first", "on_demand"} {
		rawSelfHandoff, _ := json.Marshal(map[string]any{
			"verdict": "propose", "recommended_template": "life_wheel", "matter_key": "self_ho_" + mode,
			"headline": "Self handoff check", "summary": "Reject self handoff across all modes.",
			"facts": []any{}, "bottlenecks": []any{},
			"operations": []map[string]any{
				{
					"operation_id": "op_1", "kind": "upsert_scenario", "template_lens": "life_wheel",
					"target_kind": "scenario", "target_label": "Flow", "before_summary": "None",
					"after_summary": "Alpha enters", "impact_scope": "New tasks", "evidence_ids": []string{"ev_1"}, "selectable": true,
					"payload": map[string]any{"scenario_key": "flow_self", "scenario_name": "Flow", "template_kind": "life_wheel", "entry_agent_actor_id": "actor_a"},
				},
				{
					"operation_id": "op_2", "kind": "set_scenario_role", "template_lens": "life_wheel",
					"target_kind": "helper", "target_actor_id": "actor_b", "target_label": "Beta", "before_summary": "None",
					"after_summary": "Beta hands off to self", "impact_scope": "New tasks", "evidence_ids": []string{"ev_1"}, "selectable": true,
					"payload": map[string]any{
						"scenario_key": "flow_self", "role_kind": "coordinator", "responsibility": "Coordinate",
						"handoff_mode": mode, "handoff_to_actor_id": "actor_b",
					},
				},
			},
		})
		if _, err := ParseAndValidateDiagnosisDraft(rawSelfHandoff, diagIn, "test"); !errors.Is(err, ErrInvalidModelOutput) || !strings.Contains(err.Error(), "self-handoff") {
			t.Fatalf("mode %s: expected ErrInvalidModelOutput for self-handoff, got %v", mode, err)
		}
	}
	// User override setting handoff_to_actor_id == target_actor_id under ask_user_first must fail with ErrInvalid.
	if _, err := ResolveSelectedOperations(sug, []string{"op_role"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_role", HandoffToActorId: &gamma},
	}, helpers); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "self-handoff") {
		t.Fatalf("expected ErrInvalid when overriding ask_user_first handoff_to_actor_id to self, got %v", err)
	}
	// User override setting target_actor_id to match existing handoff_to_actor_id must also fail with ErrInvalid.
	sugWithHandoff := httpapi.CrewSuggestion{
		Operations: []httpapi.CrewProposedOperation{{
			OperationId: "op_role_h", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl, TargetActorId: &alpha,
			Payload: httpapi.CrewOperationPayload{
				ScenarioKey: &sk, RoleKind: &roleSpec, Responsibility: &resp, HandoffMode: &modeAsk, HandoffToActorId: &beta,
			},
		}},
	}
	if _, err := ResolveSelectedOperations(sugWithHandoff, []string{"op_role_h"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_role_h", TargetActorId: &beta},
	}, helpers); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "self-handoff") {
		t.Fatalf("expected ErrInvalid when target_actor_id override creates self-handoff, got %v", err)
	}
	// Normal ask_user_first with NO handoff_to_actor_id remains valid.
	if _, err := ResolveSelectedOperations(sug, []string{"op_role"}, nil, helpers); err != nil {
		t.Fatalf("ask_user_first without handoff_to_actor_id must remain valid, got %v", err)
	}

	// 6. Duplicate/conflicting entity operations (exact Spark model-output.json pattern:
	//    op_1 and op_4 both upsert_scenario for the same scenario_key) MUST fail closed at
	//    diagnosis AND on multi-select of a historical suggestion, while single-select and
	//    distinct scenarios/roles remain valid.
	dupScenarioDraft := wrapFamilyDraft([]map[string]any{
		makeFamilyOp("op_1", "upsert_scenario", "scenario", "", map[string]any{
			"focus_area": "family", "scenario_key": "family_handoff_flow", "scenario_name": "Family handoff flow",
			"template_kind": "life_wheel", "entry_agent_actor_id": "actor_plan", "group_key": "family_handoff_flow_group",
		}),
		makeFamilyOp("op_2", "set_scenario_role", "helper", "actor_plan", map[string]any{
			"focus_area": "family", "scenario_key": "family_handoff_flow",
			"role_kind": "coordinator", "responsibility": "Coordinate family tasks", "handoff_mode": "ask_user_first",
		}),
		makeFamilyOp("op_3", "upsert_group", "group", "", map[string]any{
			"focus_area": "family", "group_key": "family_handoff_flow_group", "group_name": "Family handoff flow group",
			"purpose_slot": "scenario_entry", "template_kind": "life_wheel",
		}),
		makeFamilyOp("op_4", "upsert_scenario", "scenario", "", map[string]any{
			"focus_area": "family", "scenario_key": "family_handoff_flow", "scenario_name": "Family handoff flow",
			"template_kind": "life_wheel", "entry_agent_actor_id": "actor_plan", "group_key": "family_handoff_flow_group",
		}),
	})
	famIn := familyHandoffTestInput()
	if _, err := ParseAndValidateDiagnosisDraft(dupScenarioDraft, famIn, "local-spark"); !errors.Is(err, ErrInvalidModelOutput) || !strings.Contains(err.Error(), "duplicate upsert_scenario") {
		t.Fatalf("expected duplicate upsert_scenario rejection at diagnosis, got %v", err)
	}

	// Duplicate upsert_group and duplicate/conflicting role/member ops for same (key, actor) also rejected.
	dupGroupDraft := wrapFamilyDraft([]map[string]any{
		makeFamilyOp("op_1", "upsert_group", "group", "", map[string]any{
			"focus_area": "family", "group_key": "fam_g", "group_name": "G1", "purpose_slot": "ongoing_help", "template_kind": "life_wheel",
		}),
		makeFamilyOp("op_2", "upsert_group", "group", "", map[string]any{
			"focus_area": "family", "group_key": "fam_g", "group_name": "G2", "purpose_slot": "ongoing_help", "template_kind": "life_wheel",
		}),
	})
	if _, err := ParseAndValidateDiagnosisDraft(dupGroupDraft, famIn, "local-spark"); !errors.Is(err, ErrInvalidModelOutput) || !strings.Contains(err.Error(), "duplicate upsert_group") {
		t.Fatalf("expected duplicate upsert_group rejection, got %v", err)
	}

	dupRoleDraft := wrapFamilyDraft([]map[string]any{
		makeFamilyOp("op_1", "upsert_scenario", "scenario", "", map[string]any{
			"focus_area": "family", "scenario_key": "fam_sc", "scenario_name": "Flow", "template_kind": "life_wheel", "entry_agent_actor_id": "actor_plan",
		}),
		makeFamilyOp("op_2", "set_scenario_role", "helper", "actor_plan", map[string]any{
			"focus_area": "family", "scenario_key": "fam_sc", "role_kind": "coordinator", "responsibility": "Role A", "handoff_mode": "ask_user_first",
		}),
		makeFamilyOp("op_3", "set_scenario_role", "helper", "actor_plan", map[string]any{
			"focus_area": "family", "scenario_key": "fam_sc", "role_kind": "specialist", "responsibility": "Role B", "handoff_mode": "ask_user_first",
		}),
	})
	if _, err := ParseAndValidateDiagnosisDraft(dupRoleDraft, famIn, "local-spark"); !errors.Is(err, ErrInvalidModelOutput) || !strings.Contains(err.Error(), "duplicate or conflicting scenario role") {
		t.Fatalf("expected duplicate scenario role rejection, got %v", err)
	}

	// Historical suggestion containing duplicate upsert_scenario: selecting BOTH fails 400 (never silently
	// overwrites explicit override!), while selecting ONLY op_1 with override succeeds and preserves override!
	fam := httpapi.CrewLifeWheelAreaFamily
	tplLW := httpapi.CrewEffectiveTemplateLifeWheel
	scKeyDup := "family_handoff_flow"
	scNameDup := "Family handoff flow"
	planActor := "actor_plan"
	calActor := "actor_calendar"
	histDupSug := httpapi.CrewSuggestion{
		FocusAreas: &famIn.FocusAreas,
		Operations: []httpapi.CrewProposedOperation{
			{
				OperationId: "op_1", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tplLW,
				Payload: httpapi.CrewOperationPayload{
					ScenarioKey: &scKeyDup, ScenarioName: &scNameDup, TemplateKind: &tplLW, FocusArea: &fam, EntryAgentActorId: &planActor,
				},
			},
			{
				OperationId: "op_4", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tplLW,
				Payload: httpapi.CrewOperationPayload{
					ScenarioKey: &scKeyDup, ScenarioName: &scNameDup, TemplateKind: &tplLW, FocusArea: &fam, EntryAgentActorId: &planActor,
				},
			},
		},
	}
	if _, err := ResolveSelectedOperations(histDupSug, []string{"op_1", "op_4"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_1", EntryAgentActorId: &calActor},
	}, famIn.Evidence.ActiveHelpers); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "duplicate upsert_scenario") {
		t.Fatalf("selecting conflicting historical upsert_scenario ops must fail ErrInvalid, got %v", err)
	}
	singleRes, err := ResolveSelectedOperations(histDupSug, []string{"op_1"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_1", EntryAgentActorId: &calActor},
	}, famIn.Evidence.ActiveHelpers)
	if err != nil {
		t.Fatalf("selecting single op_1 from historical suggestion must remain executable, got %v", err)
	}
	_, simSingle := SimulateCrewState(nil, nil, singleRes, famIn.Evidence.ActiveHelpers)
	if len(simSingle) != 1 || simSingle[0].EntryAgentActorId != calActor {
		t.Fatalf("single op_1 override must preserve explicit entry %s, got %+v", calActor, simSingle)
	}
}

func TestShouldUseMinimalRepairSchema_StructuredErrorCodes(t *testing.T) {
	t.Parallel()

	for _, code := range []string{
		draftErrDuplicateOperationID,
		draftErrDuplicateTarget,
		draftErrMissingParent,
		draftErrSelfHandoff,
	} {
		err := newDraftValidationError(code, "structured test error")
		if !errors.Is(err, ErrInvalidModelOutput) {
			t.Fatalf("code %s must unwrap to ErrInvalidModelOutput", code)
		}
		if !shouldUseMinimalRepairSchema(err) {
			t.Fatalf("code %s must trigger minimal repair schema", code)
		}
	}
	nonStructural := newDraftValidationError("", "unreferenced evidence")
	if shouldUseMinimalRepairSchema(nonStructural) {
		t.Fatal("empty code must not trigger minimal repair schema")
	}
	// Prose error without structured error code must NOT trigger minimal repair schema.
	proseOnly := errors.New("duplicate operation_id in prose only")
	if shouldUseMinimalRepairSchema(proseOnly) {
		t.Fatal("prose matching must never trigger minimal repair schema")
	}
}

func TestResolveSelectedOperations_ConflictingExplicitEntryOverrides(t *testing.T) {
	t.Parallel()

	helpers := map[string]HelperRecord{
		"actor_a": {ActorID: "actor_a", DisplayName: "Alpha", Status: "active"},
		"actor_b": {ActorID: "actor_b", DisplayName: "Beta", Status: "active"},
		"actor_c": {ActorID: "actor_c", DisplayName: "Gamma", Status: "active"},
	}
	scKey := "release_flow"
	scName := "Release Flow"
	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	entryA := "actor_a"
	entryB := "actor_b"
	entryC := "actor_c"
	roleRev := httpapi.CrewRoleReviewer
	modeAsk := httpapi.CrewHandoffAskUserFirst
	respText := "Review drafts"
	actorA := "actor_a"
	actorB := "actor_b"
	sug := httpapi.CrewSuggestion{
		Operations: []httpapi.CrewProposedOperation{
			{
				OperationId: "op_sc", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
				Payload: httpapi.CrewOperationPayload{
					ScenarioKey: &scKey, ScenarioName: &scName, TemplateKind: &tpl, EntryAgentActorId: &entryA,
				},
			},
			{
				OperationId: "op_role_1", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl, TargetActorId: &actorA,
				Payload: httpapi.CrewOperationPayload{
					ScenarioKey: &scKey, RoleKind: &roleRev, Responsibility: &respText, HandoffMode: &modeAsk,
				},
			},
			{
				OperationId: "op_role_2", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl, TargetActorId: &actorB,
				Payload: httpapi.CrewOperationPayload{
					ScenarioKey: &scKey, RoleKind: &roleRev, Responsibility: &respText, HandoffMode: &modeAsk,
				},
			},
		},
	}

	// Conflicting parent vs role overrides rejected in both selection orders.
	conflictParentRole := []httpapi.CrewOperationOverride{
		{OperationId: "op_sc", EntryAgentActorId: &entryB},
		{OperationId: "op_role_1", EntryAgentActorId: &entryC},
	}
	for _, order := range [][]string{{"op_sc", "op_role_1"}, {"op_role_1", "op_sc"}} {
		_, err := ResolveSelectedOperations(sug, order, conflictParentRole, helpers)
		if !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "conflicting explicit entry_agent_actor_id") {
			t.Fatalf("expected conflict error for order %v, got %v", order, err)
		}
	}

	// Conflicting role vs role overrides rejected in both selection orders.
	conflictRoleRole := []httpapi.CrewOperationOverride{
		{OperationId: "op_role_1", EntryAgentActorId: &entryC},
		{OperationId: "op_role_2", EntryAgentActorId: &entryB},
	}
	for _, order := range [][]string{{"op_sc", "op_role_1", "op_role_2"}, {"op_role_2", "op_role_1", "op_sc"}} {
		_, err := ResolveSelectedOperations(sug, order, conflictRoleRole, helpers)
		if !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "conflicting explicit entry_agent_actor_id") {
			t.Fatalf("expected conflict error for role order %v, got %v", order, err)
		}
	}

	// Identical explicit overrides accepted and yield Beta.
	sameOverrides := []httpapi.CrewOperationOverride{
		{OperationId: "op_sc", EntryAgentActorId: &entryB},
		{OperationId: "op_role_1", EntryAgentActorId: &entryB},
	}
	resSame, err := ResolveSelectedOperations(sug, []string{"op_role_1", "op_sc"}, sameOverrides, helpers)
	if err != nil {
		t.Fatalf("identical explicit overrides must succeed, got %v", err)
	}
	_, simSame := SimulateCrewState(nil, nil, resSame, helpers)
	if len(simSame) != 1 || simSame[0].EntryAgentActorId != entryB {
		t.Fatalf("expected entry %s for identical overrides, got %+v", entryB, simSame)
	}

	// Single explicit override on role beats model default on upsert_scenario.
	singleRoleOv := []httpapi.CrewOperationOverride{{OperationId: "op_role_1", EntryAgentActorId: &entryC}}
	resSingle, err := ResolveSelectedOperations(sug, []string{"op_sc", "op_role_1"}, singleRoleOv, helpers)
	if err != nil {
		t.Fatalf("single explicit override on role must succeed, got %v", err)
	}
	_, simSingle := SimulateCrewState(nil, nil, resSingle, helpers)
	if len(simSingle) != 1 || simSingle[0].EntryAgentActorId != entryC {
		t.Fatalf("expected single explicit override %s to win over model default, got %+v", entryC, simSingle)
	}
}

func TestBuildEffectiveChangesSummary_ReflectsActualOperationsOnly(t *testing.T) {
	t.Parallel()

	helpers := map[string]HelperRecord{
		"actor_a": {ActorID: "actor_a", DisplayName: "Alpha", Status: "active"},
		"actor_b": {ActorID: "actor_b", DisplayName: "Beta", Status: "active"},
	}
	scKey := "proj_flow"
	scName := "Project"
	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	entryA := "actor_a"
	sug := httpapi.CrewSuggestion{
		Operations: []httpapi.CrewProposedOperation{{
			OperationId: "op_1", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
			Payload: httpapi.CrewOperationPayload{
				ScenarioKey: &scKey, ScenarioName: &scName, TemplateKind: &tpl, EntryAgentActorId: &entryA,
			},
		}},
	}
	res, err := ResolveSelectedOperations(sug, []string{"op_1"}, nil, helpers)
	if err != nil {
		t.Fatalf("ResolveSelectedOperations: %v", err)
	}
	simG, simS := SimulateCrewState(nil, nil, res, helpers)
	headline, summary := buildEffectiveChangesSummary(res, simG, simS, helpers)
	if !strings.Contains(headline, "Alpha") || !strings.Contains(summary, "Alpha") {
		t.Fatalf("expected Alpha in grounded headline/summary: %q / %q", headline, summary)
	}
	if strings.Contains(strings.ToLower(headline), "direct") || strings.Contains(strings.ToLower(summary), "direct") {
		t.Fatalf("entry-only summary must not mention direct reports: %q / %q", headline, summary)
	}
}

func TestBuildEffectiveChangesSummary_PreservesUnicodeAndCaseAndPluralizesHelperCount(t *testing.T) {
	t.Parallel()

	scKey := "family_flow"
	scName := "\u966a\u4f34" // Companion (CJK)
	roleActor := "actor_role"
	names := []struct {
		label string
		name  string
	}{
		{label: "ascii_upper", name: "AlphaTwo"},
		{label: "ascii_lower", name: "alphaBot"},
		{label: "cjk_3byte", name: "\u65e5\u7a0b\u52a9\u624b"},
		{label: "emoji_4byte", name: "\U0001f337\u52a9\u624b"},
		{label: "latin_accented_upper", name: "\u00c9lodie"},
		{label: "latin_accented_lower", name: "\u00e9lodie"},
	}
	for _, tc := range names {
		t.Run(tc.label, func(t *testing.T) {
			op := httpapi.CrewProposedOperation{
				Kind:          httpapi.CrewOpSetScenarioRole,
				TargetActorId: &roleActor,
				Payload:       httpapi.CrewOperationPayload{ScenarioKey: &scKey},
			}
			helpers := map[string]HelperRecord{
				roleActor: {ActorID: roleActor, DisplayName: tc.name, Status: "active"},
			}
			scenarios := []httpapi.CrewScenario{{ScenarioKey: scKey, Name: scName, EntryAgentActorId: "actor_entry"}}
			headline, summary := buildEffectiveChangesSummary([]ResolvedOperation{{Operation: op}}, nil, scenarios, helpers)
			if !utf8.ValidString(headline) || !utf8.ValidString(summary) {
				t.Fatalf("invalid UTF-8 for %q: headline=%x summary=%x", tc.name, headline, summary)
			}
			if !strings.HasPrefix(headline, tc.name+" ") {
				t.Fatalf("headline must preserve user helper name %q verbatim at start, got %q", tc.name, headline)
			}
			if !strings.Contains(summary, tc.name) {
				t.Fatalf("summary must preserve user helper name %q verbatim, got %q", tc.name, summary)
			}
		})
	}

	// Singular/plural helper count across buildEffectiveChangesSummary and BuildRoutePreview.
	gk := "weekend_group"
	gn := "\u5468\u672b\u534f\u4f5c\u7ec4"
	opGrp := httpapi.CrewProposedOperation{
		Kind:    httpapi.CrewOpUpsertGroup,
		Payload: httpapi.CrewOperationPayload{GroupKey: &gk, GroupName: &gn},
	}
	for _, tc := range []struct {
		members []string
		want    string
		forbid  string
	}{
		{members: nil, want: "(0 helpers)", forbid: "(0 helper)"},
		{members: []string{"actor_1"}, want: "(1 helper)", forbid: "(1 helpers)"},
		{members: []string{"actor_1", "actor_2"}, want: "(2 helpers)", forbid: "(2 helper)"},
	} {
		grpID := "cgrp_1"
		grp := httpapi.CrewGroup{Id: grpID, GroupKey: gk, Name: gn, MemberActorIds: tc.members}
		head, sum := buildEffectiveChangesSummary([]ResolvedOperation{{Operation: opGrp}}, []httpapi.CrewGroup{grp}, nil, nil)
		if !utf8.ValidString(head) || !strings.Contains(head, tc.want) || strings.Contains(head, tc.forbid) {
			t.Fatalf("buildEffectiveChangesSummary headline want %q forbid %q, got %q", tc.want, tc.forbid, head)
		}
		if !strings.Contains(sum, tc.want) || strings.Contains(sum, tc.forbid) {
			t.Fatalf("buildEffectiveChangesSummary summary want %q forbid %q, got %q", tc.want, tc.forbid, sum)
		}
		groupOnlyPreview := BuildRoutePreview([]httpapi.CrewGroup{grp}, nil, "", nil)
		if !strings.Contains(groupOnlyPreview.Summary, tc.want) || strings.Contains(groupOnlyPreview.Summary, tc.forbid) {
			t.Fatalf("group-only BuildRoutePreview summary want %q forbid %q, got %q", tc.want, tc.forbid, groupOnlyPreview.Summary)
		}
		scPreview := BuildRoutePreview(
			[]httpapi.CrewGroup{grp},
			[]httpapi.CrewScenario{{ScenarioKey: scKey, Name: scName, GroupId: &grpID, EntryAgentActorId: "actor_1"}},
			scKey,
			map[string]HelperRecord{"actor_1": {ActorID: "actor_1", DisplayName: "Alpha", Status: "active"}},
		)
		if len(scPreview.Steps) == 0 || !strings.Contains(scPreview.Steps[0].Label, tc.want) || strings.Contains(scPreview.Steps[0].Label, tc.forbid) {
			t.Fatalf("scenario BuildRoutePreview group step want %q forbid %q, got %+v", tc.want, tc.forbid, scPreview.Steps)
		}
	}
}

func TestResolveSelectedOperations_RejectsUnsupportedOverrideFields(t *testing.T) {
	t.Parallel()

	helpers := map[string]HelperRecord{
		"actor_a": {ActorID: "actor_a", DisplayName: "Alpha", Status: "active"},
		"actor_b": {ActorID: "actor_b", DisplayName: "Beta", Status: "active"},
		"actor_c": {ActorID: "actor_c", DisplayName: "Gamma", Status: "active"},
	}
	scKey, scName := "plan_sc", "Plan"
	grpKey, grpName := "plan_grp", "Plan Group"
	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	slot := httpapi.CrewGroupSlotOngoingHelp
	actorA, actorB, actorC := "actor_a", "actor_b", "actor_c"
	modeAsk := httpapi.CrewHandoffAskUserFirst
	newGrpName := "Renamed"
	sug := httpapi.CrewSuggestion{
		Operations: []httpapi.CrewProposedOperation{
			{
				OperationId: "op_rm_role", Kind: httpapi.CrewOpRemoveScenarioRole, TemplateLens: tpl, TargetActorId: &actorB,
				Payload: httpapi.CrewOperationPayload{ScenarioKey: &scKey},
			},
			{
				OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
				Payload: httpapi.CrewOperationPayload{GroupKey: &grpKey, GroupName: &grpName, TemplateKind: &tpl, PurposeSlot: &slot},
			},
			{
				OperationId: "op_sc", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
				Payload: httpapi.CrewOperationPayload{ScenarioKey: &scKey, ScenarioName: &scName, TemplateKind: &tpl, EntryAgentActorId: &actorA},
			},
		},
	}

	cases := []struct {
		name string
		opID string
		ov   httpapi.CrewOperationOverride
	}{
		{name: "entry_on_remove_role", opID: "op_rm_role", ov: httpapi.CrewOperationOverride{OperationId: "op_rm_role", EntryAgentActorId: &actorC}},
		{name: "entry_on_upsert_group", opID: "op_grp", ov: httpapi.CrewOperationOverride{OperationId: "op_grp", EntryAgentActorId: &actorC}},
		{name: "handoff_mode_on_remove_role", opID: "op_rm_role", ov: httpapi.CrewOperationOverride{OperationId: "op_rm_role", HandoffMode: &modeAsk}},
		{name: "handoff_to_on_upsert_scenario", opID: "op_sc", ov: httpapi.CrewOperationOverride{OperationId: "op_sc", HandoffToActorId: &actorB}},
		{name: "group_name_on_upsert_scenario", opID: "op_sc", ov: httpapi.CrewOperationOverride{OperationId: "op_sc", GroupName: &newGrpName}},
		{name: "target_on_upsert_group", opID: "op_grp", ov: httpapi.CrewOperationOverride{OperationId: "op_grp", TargetActorId: &actorB}},
		{name: "target_on_unlinked_upsert_scenario", opID: "op_sc", ov: httpapi.CrewOperationOverride{OperationId: "op_sc", TargetActorId: &actorB}},
		{name: "target_and_entry_on_unlinked_upsert_scenario", opID: "op_sc", ov: httpapi.CrewOperationOverride{OperationId: "op_sc", TargetActorId: &actorB, EntryAgentActorId: &actorB}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ResolveSelectedOperations(sug, []string{tc.opID}, []httpapi.CrewOperationOverride{tc.ov}, helpers)
			if !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), tc.opID) {
				t.Fatalf("expected ErrInvalid naming %q, got %v", tc.opID, err)
			}
		})
	}

	// Upsert scenario with target_actor_id != entry_agent_actor_id rejects target_actor_id override.
	mismatchedTargetSug := httpapi.CrewSuggestion{
		Operations: []httpapi.CrewProposedOperation{{
			OperationId: "op_sc_mismatch", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl, TargetActorId: &actorB,
			Payload: httpapi.CrewOperationPayload{ScenarioKey: &scKey, ScenarioName: &scName, TemplateKind: &tpl, EntryAgentActorId: &actorA},
		}},
	}
	if _, err := ResolveSelectedOperations(mismatchedTargetSug, []string{"op_sc_mismatch"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_sc_mismatch", TargetActorId: &actorC},
	}, helpers); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "op_sc_mismatch") {
		t.Fatalf("mismatched target_actor_id on upsert_scenario must fail ErrInvalid, got %v", err)
	}

	// Explicitly linked upsert_scenario (target_actor_id == entry_agent_actor_id):
	// target-only updates entry, matching target+entry succeeds, conflicting target+entry or cross-op conflict fails.
	roleRev := httpapi.CrewRoleReviewer
	respText := "Review"
	linkedSug := httpapi.CrewSuggestion{
		Operations: []httpapi.CrewProposedOperation{
			{
				OperationId: "op_sc_linked", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl, TargetActorId: &actorA,
				Payload: httpapi.CrewOperationPayload{ScenarioKey: &scKey, ScenarioName: &scName, TemplateKind: &tpl, EntryAgentActorId: &actorA},
			},
			{
				OperationId: "op_role_sib", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl, TargetActorId: &actorB,
				Payload: httpapi.CrewOperationPayload{ScenarioKey: &scKey, RoleKind: &roleRev, Responsibility: &respText, HandoffMode: &modeAsk},
			},
		},
	}
	resLinkedOnly, err := ResolveSelectedOperations(linkedSug, []string{"op_sc_linked"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_sc_linked", TargetActorId: &actorB},
	}, helpers)
	if err != nil {
		t.Fatalf("linked target_actor_id override must succeed, got %v", err)
	}
	_, simLinked := SimulateCrewState(nil, nil, resLinkedOnly, helpers)
	if len(simLinked) != 1 || simLinked[0].EntryAgentActorId != actorB {
		t.Fatalf("linked target_actor_id override must update entry to %s, got %+v", actorB, simLinked)
	}
	resLinkedBothAgree, err := ResolveSelectedOperations(linkedSug, []string{"op_sc_linked"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_sc_linked", TargetActorId: &actorC, EntryAgentActorId: &actorC},
	}, helpers)
	if err != nil {
		t.Fatalf("agreeing target+entry override on linked upsert_scenario must succeed, got %v", err)
	}
	_, simAgree := SimulateCrewState(nil, nil, resLinkedBothAgree, helpers)
	if len(simAgree) != 1 || simAgree[0].EntryAgentActorId != actorC {
		t.Fatalf("agreeing target+entry override must set entry to %s, got %+v", actorC, simAgree)
	}
	if _, err := ResolveSelectedOperations(linkedSug, []string{"op_sc_linked"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_sc_linked", TargetActorId: &actorB, EntryAgentActorId: &actorC},
	}, helpers); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "op_sc_linked") {
		t.Fatalf("conflicting target+entry on same linked upsert_scenario must fail ErrInvalid, got %v", err)
	}
	if _, err := ResolveSelectedOperations(linkedSug, []string{"op_sc_linked", "op_role_sib"}, []httpapi.CrewOperationOverride{
		{OperationId: "op_sc_linked", TargetActorId: &actorB},
		{OperationId: "op_role_sib", EntryAgentActorId: &actorC},
	}, helpers); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "conflicting explicit entry_agent_actor_id") {
		t.Fatalf("linked target override conflicting with sibling role entry override must fail ErrInvalid, got %v", err)
	}
}

func TestCrewEvidence_AggregatesDuplicateReassignmentsAndPreservesDistinctSets(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 13, 16, 0, 0, 0, time.UTC)
	helperNames := map[string]string{
		"actor_plan":     "Weekend planner",
		"actor_calendar": "Family calendar",
		"actor_review":   "Code Reviewer",
	}
	makeTransfer := func(idx int, title, from, to string) (store.ListCrewEvidenceWorkItemsRow, []store.ListCrewEvidenceWorkItemActivitiesRow) {
		wiID := fmt.Sprintf("wi_agg_%d", idx)
		created := now.Add(-time.Duration(48-idx) * time.Hour)
		updated := created.Add(2 * time.Hour)
		row := store.ListCrewEvidenceWorkItemsRow{
			ID:               wiID,
			Title:            title,
			State:            "open",
			AssigneeActorIds: []string{to},
			CreatedAt:        pgtype.Timestamptz{Time: created, Valid: true},
			UpdatedAt:        pgtype.Timestamptz{Time: updated, Valid: true},
		}
		if to == "" {
			row.AssigneeActorIds = []string{from}
			return row, nil
		}
		acts := []store.ListCrewEvidenceWorkItemActivitiesRow{
			{ID: wiID + "_rm", WorkItemID: wiID, Kind: "assignment_removed", TargetActorID: from, OccurredAt: pgtype.Timestamptz{Time: created.Add(time.Hour), Valid: true}},
			{ID: wiID + "_add", WorkItemID: wiID, Kind: "assignment_added", TargetActorID: to, OccurredAt: pgtype.Timestamptz{Time: updated, Valid: true}},
		}
		return row, acts
	}

	// 1. Six-task sample: 5 identical reassigned "Family schedule" tasks + 1 single-helper task
	//    collapse into 1 aggregated work_item_reassignment + 1 manual_handoff_pattern + 2 outcomes = 4 items.
	var wis []store.ListCrewEvidenceWorkItemsRow
	var acts []store.ListCrewEvidenceWorkItemActivitiesRow
	for i := 1; i <= 6; i++ {
		to := "actor_calendar"
		if i == 6 {
			to = ""
		}
		w, a := makeTransfer(i, "Family schedule", "actor_plan", to)
		wis = append(wis, w)
		acts = append(acts, a...)
	}
	items5, metrics5 := appendWorkItemEvidence(nil, httpapi.CrewWindowMetrics{WindowDays: 28}, wis, acts, helperNames, 28)
	if len(items5) != 4 {
		t.Fatalf("expected 4 compact evidence items (1 reassign + 1 handoff pair + 2 outcomes), got %d: %+v", len(items5), items5)
	}
	if metrics5.ReassignmentCount != 5 || metrics5.ManualHandoffCount != 5 || metrics5.ComparableTaskCount != 6 {
		t.Fatalf("unexpected baseline metrics: %+v", metrics5)
	}
	var reassignEv httpapi.CrewEvidenceItem
	for _, it := range items5 {
		if it.Kind == httpapi.CrewEvidenceWorkItemReassignment {
			reassignEv = it
		}
	}
	if !strings.HasPrefix(reassignEv.EvidenceId, "ev_wi_reassign_") ||
		reassignEv.Numerator == nil || *reassignEv.Numerator != 5 ||
		reassignEv.Denominator == nil || *reassignEv.Denominator != 6 ||
		!strings.Contains(reassignEv.Summary, "Family schedule") {
		t.Fatalf("aggregated reassignment evidence must keep prefix, 5/6 counts, and source title: %+v", reassignEv)
	}
	fp5 := computeEvidenceFingerprint(items5)

	// 2. Adding a 6th reassigned task changes Numerator (5->6) and EvidenceFingerprint.
	w7, a7 := makeTransfer(7, "Family schedule", "actor_plan", "actor_calendar")
	items6, _ := appendWorkItemEvidence(nil, httpapi.CrewWindowMetrics{WindowDays: 28}, append(wis, w7), append(acts, a7...), helperNames, 28)
	if fp6 := computeEvidenceFingerprint(items6); fp6 == fp5 {
		t.Fatalf("adding another reassigned task must change evidence fingerprint: %q", fp6)
	}

	// 3. A distinct helper set produces a separate work_item_reassignment entry, and 35 tasks never push out handoff/outcome items.
	for i := 8; i <= 38; i++ {
		w, a := makeTransfer(i, fmt.Sprintf("Schedule #%d", i), "actor_plan", "actor_calendar")
		wis = append(wis, w)
		acts = append(acts, a...)
	}
	wOther, aOther := makeTransfer(39, "Code review prep", "actor_plan", "actor_review")
	wis = append(wis, wOther)
	acts = append(acts, aOther...)
	itemsMany, metricsMany := appendWorkItemEvidence(nil, httpapi.CrewWindowMetrics{WindowDays: 28}, wis, acts, helperNames, 28)
	if len(itemsMany) > 10 {
		t.Fatalf("35+ reassigned tasks across 2 pairs must stay bounded well below 30 items, got %d", len(itemsMany))
	}
	reassignCount, handoffCount, outcomeCount := 0, 0, 0
	for _, it := range itemsMany {
		switch it.Kind {
		case httpapi.CrewEvidenceWorkItemReassignment:
			reassignCount++
		case httpapi.CrewEvidenceManualHandoffPattern:
			handoffCount++
		case httpapi.CrewEvidenceWorkItemOutcome:
			outcomeCount++
		}
	}
	if reassignCount != 2 || handoffCount != 2 || outcomeCount != 3 || metricsMany.ReassignmentCount != 37 {
		t.Fatalf("expected 2 reassign sets, 2 handoff pairs, 3 outcomes, 37 total reassignments; got r=%d h=%d o=%d metrics=%+v",
			reassignCount, handoffCount, outcomeCount, metricsMany)
	}

	// 4. Rolling window replacement: same helpers, direction, counts, and titles with distinct task IDs
	//    must produce a distinct identity-set digest while order-permuted identical IDs stay identical.
	wOld, aOld := makeTransfer(101, "Family schedule", "actor_plan", "actor_calendar")
	wNew, aNew := makeTransfer(202, "Family schedule", "actor_plan", "actor_calendar")
	iA, _, wiA, reA, hoA := appendWorkItemEvidenceWithIdentity(nil, httpapi.CrewWindowMetrics{WindowDays: 28}, []store.ListCrewEvidenceWorkItemsRow{wOld}, aOld, helperNames, 28)
	iB, _, wiB, reB, hoB := appendWorkItemEvidenceWithIdentity(nil, httpapi.CrewWindowMetrics{WindowDays: 28}, []store.ListCrewEvidenceWorkItemsRow{wNew}, aNew, helperNames, 28)
	fpA := computeEvidenceFingerprint(iA, wiA, reA, hoA)
	fpB := computeEvidenceFingerprint(iB, wiB, reB, hoB)
	if fpA == fpB {
		t.Fatalf("distinct task IDs with identical helper/count/title must produce distinct fingerprints: %q", fpA)
	}
	if digestIDSet([]string{"wi_b", "wi_a", "wi_b"}) != digestIDSet([]string{"wi_a", "wi_b"}) {
		t.Fatal("digestIDSet must be order-independent and deduplicated")
	}
}

func TestCrewDiagnosisInputAndSchema_CompactBoundsPreserveSemanticsAndMultiOp(t *testing.T) {
	t.Parallel()

	input := familyHandoffTestInput()
	input.Evidence.ActiveHelpers["actor_review"] = HelperRecord{ActorID: "actor_review", DisplayName: "Code Reviewer", Description: "Reviews changes", Status: "active"}
	input.Evidence.ActiveHelpers["actor_research"] = HelperRecord{ActorID: "actor_research", DisplayName: "Research Analyst", Description: "Drafts briefs", Status: "active"}
	input.Evidence.ActiveHelpers["actor_official"] = HelperRecord{ActorID: "actor_official", DisplayName: "@official", Description: "", Status: "active"}
	n5, d6 := 5, 6
	evReassign := httpapi.CrewEvidenceItem{
		EvidenceId:     "ev_wi_reassign_abc12345",
		Kind:           httpapi.CrewEvidenceWorkItemReassignment,
		WindowDays:     28,
		HelperActorIds: []string{"actor_calendar", "actor_plan"},
		Numerator:      &n5,
		Denominator:    &d6,
		Summary:        `5 tasks (e.g., "Family schedule") were reassigned across 2 helpers (Family calendar, Weekend planner)`,
	}
	input.Evidence.Items = append(input.Evidence.Items, evReassign)
	input.Evidence.ByID[evReassign.EvidenceId] = evReassign

	rendered, err := renderDiagnosisPromptInput(input)
	if err != nil {
		t.Fatalf("renderDiagnosisPromptInput: %v", err)
	}
	if strings.Contains(rendered, "crew.template.") || strings.Contains(rendered, "label_key") {
		t.Fatalf("prompt input should omit internal template i18n keys: %s", rendered)
	}
	for _, want := range []string{"life_wheel", "by_purpose", "expert_panel", "life_assistant", "Family schedule", `"selected_focus_areas":["family"]`} {
		if !strings.Contains(rendered, want) {
			t.Fatalf("prompt input missing required semantic field %q", want)
		}
	}

	schema := crewDiagnosisOutputSchema(input)
	props := schema["properties"].(map[string]any)
	if _, hasDryRun := props["dry_run_example"]; hasDryRun {
		t.Fatal("model output schema must omit unused dry_run_example")
	}
	if got := props["facts"].(map[string]any)["maxItems"].(int); got != 4 {
		t.Fatalf("expected facts.maxItems=4, got %d", got)
	}
	if got := props["bottlenecks"].(map[string]any)["maxItems"].(int); got != 3 {
		t.Fatalf("expected bottlenecks.maxItems=3, got %d", got)
	}
	opsSchema := props["operations"].(map[string]any)
	if got := opsSchema["maxItems"].(int); got != 6 {
		t.Fatalf("expected operations.maxItems=6, got %d", got)
	}
	variants := opsSchema["items"].(map[string]any)["anyOf"].([]map[string]any)
	if len(variants) != 4 {
		t.Fatalf("expected 4 deduplicated base operation variants (upsert_group, assign_group_member, upsert_scenario, set_scenario_role), got %d", len(variants))
	}
	roleVariantCount := 0
	for _, v := range variants {
		vProps := v["properties"].(map[string]any)
		if got := vProps["evidence_ids"].(map[string]any)["maxItems"].(int); got != 2 {
			t.Fatalf("expected operation evidence_ids.maxItems clamped to len(evidenceIDs)=2, got %d", got)
		}
		if vProps["kind"].(map[string]any)["enum"].([]string)[0] == "set_scenario_role" {
			roleVariantCount++
		}
	}
	if roleVariantCount != 1 {
		t.Fatalf("expected single unified set_scenario_role schema variant, got %d", roleVariantCount)
	}
	rawSchema, err := json.Marshal(schema)
	if err != nil {
		t.Fatalf("marshal schema: %v", err)
	}
	if len(rawSchema) >= 9500 {
		t.Fatalf("expected compact schema under 9500 bytes for 5 helpers + 2 evidence items, got %d bytes", len(rawSchema))
	}

	// Legal multi-operation proposal (group + scenario + 2 roles including direct_report) must still pass strict validation,
	// while direct_report without handoff_to_actor_id must still fail closed.
	multiOpDraft := wrapFamilyDraft([]map[string]any{
		makeFamilyOp("op_1", "upsert_group", "group", "", map[string]any{
			"focus_area":       "family",
			"group_key":        "family_sched",
			"group_name":       "Family schedules",
			"template_kind":    "life_wheel",
			"purpose_slot":     "ongoing_help",
			"member_actor_ids": []string{"actor_plan", "actor_calendar"},
		}),
		makeFamilyOp("op_2", "upsert_scenario", "scenario", "", map[string]any{
			"focus_area":           "family",
			"scenario_key":         "family_weekend",
			"scenario_name":        "Family weekend planning",
			"template_kind":        "life_wheel",
			"group_key":            "family_sched",
			"entry_agent_actor_id": "actor_plan",
		}),
		makeFamilyOp("op_3", "set_scenario_role", "helper", "actor_plan", map[string]any{
			"focus_area":          "family",
			"scenario_key":        "family_weekend",
			"role_kind":           "coordinator",
			"responsibility":      "Compare weekend options and send shortlist.",
			"handoff_mode":        "direct_report",
			"handoff_to_actor_id": "actor_calendar",
		}),
		makeFamilyOp("op_4", "set_scenario_role", "helper", "actor_calendar", map[string]any{
			"focus_area":     "family",
			"scenario_key":   "family_weekend",
			"role_kind":      "specialist",
			"responsibility": "Check dates and confirm schedule.",
			"handoff_mode":   "ask_user_first",
		}),
	})
	draft, err := ParseAndValidateDiagnosisDraft(multiOpDraft, input, "test-model")
	if err != nil {
		t.Fatalf("legal 4-op proposal with direct_report must pass validation, got %v", err)
	}
	if len(draft.Operations) != 4 {
		t.Fatalf("expected 4 validated operations, got %d", len(draft.Operations))
	}
	missingRecipient := wrapFamilyDraft([]map[string]any{
		makeFamilyOp("op_1", "upsert_scenario", "scenario", "", map[string]any{
			"focus_area":           "family",
			"scenario_key":         "family_weekend",
			"scenario_name":        "Family weekend planning",
			"template_kind":        "life_wheel",
			"entry_agent_actor_id": "actor_plan",
		}),
		makeFamilyOp("op_2", "set_scenario_role", "helper", "actor_plan", map[string]any{
			"focus_area":     "family",
			"scenario_key":   "family_weekend",
			"role_kind":      "coordinator",
			"responsibility": "Send shortlist.",
			"handoff_mode":   "direct_report",
		}),
	})
	if _, err := ParseAndValidateDiagnosisDraft(missingRecipient, input, "test-model"); !errors.Is(err, ErrInvalidModelOutput) {
		t.Fatalf("direct_report without handoff_to_actor_id must still fail closed with ErrInvalidModelOutput, got %v", err)
	}
}

func TestServiceSnapshotNow_DBTimebaseAndSetClockPrecedence(t *testing.T) {
	t.Parallel()

	svc := New(nil, nil, nil, nil)
	dbTime := time.Date(2026, 12, 14, 1, 0, 0, 0, time.UTC)
	if got := svc.snapshotNow(pgtype.Timestamptz{Time: dbTime, Valid: true}); !got.Equal(dbTime) {
		t.Fatalf("expected default snapshotNow to use DB clock %v, got %v", dbTime, got)
	}
	if got := svc.snapshotNow(pgtype.Timestamptz{}); got.IsZero() {
		t.Fatal("expected fallback clockNow when dbNow is invalid")
	}

	mockTime := time.Date(2027, 1, 10, 12, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return mockTime })
	if got := svc.snapshotNow(pgtype.Timestamptz{Time: dbTime, Valid: true}); !got.Equal(mockTime) {
		t.Fatalf("expected SetClock override %v to take precedence over dbNow %v, got %v", mockTime, dbTime, got)
	}
}

func TestCrewDiagnosisSystemPrompt_ColdStartClarifyingQuestionGuidanceAndUnchangedSchema(t *testing.T) {
	t.Parallel()

	const expectedLine = "For needs_input, write clarifying_question as a single direct question under 90 characters. Ask what the person wants help with. Put any explanation only in summary."
	prompt := crewDiagnosisSystemPrompt()
	if !strings.HasSuffix(prompt, "\n"+expectedLine) {
		t.Fatalf("expected crewDiagnosisSystemPrompt to end with verified clarifying_question guidance line")
	}

	input := DiagnosisInput{
		TemplateLens: httpapi.CrewTemplateLensLifeWheel,
		FocusAreas:   []httpapi.CrewLifeWheelArea{httpapi.CrewLifeWheelAreaFamily},
		Evidence: EvidenceBundle{
			ActiveHelpers: map[string]HelperRecord{
				"actor_a": {ActorID: "actor_a", DisplayName: "Alpha", Status: "active"},
			},
		},
	}
	schema := crewDiagnosisOutputSchema(input)
	props, _ := schema["properties"].(map[string]any)
	cq, _ := props["clarifying_question"].(map[string]any)
	if cq["minLength"] != 8 || cq["maxLength"] != 180 {
		t.Fatalf("expected clarifying_question schema bounds to remain unchanged (8..180), got %+v", cq)
	}

	raw := `{
		"verdict": "needs_input",
		"recommended_template": "life_wheel",
		"matter_key": "crew_organization",
		"headline": "Family helpers are ready once you share a goal",
		"summary": "There is no usage history yet, so share what family task you want help organizing.",
		"clarifying_question": "What family-focused help do you want me to organize or adjust?",
		"facts": [],
		"bottlenecks": [],
		"operations": []
	}`
	draft, err := ParseAndValidateDiagnosisDraft([]byte(raw), input, "test-model")
	if err != nil {
		t.Fatalf("expected concise needs_input draft to pass validation, got %v", err)
	}
	if draft.Verdict != httpapi.CrewVerdictNeedsInput || len(draft.ClarifyingQuestion) != 62 {
		t.Fatalf("unexpected validated draft: %+v", draft)
	}
}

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
