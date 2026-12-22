package agentregistry

import (
	"math"
	"slices"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestExpandedSystemWorkloadKindsAndTokenSavingPreset(t *testing.T) {
	t.Parallel()

	for _, expected := range []httpapi.SystemWorkloadKind{
		httpapi.Wiki,
		httpapi.WikiLint,
		httpapi.Memory,
		httpapi.AgentMemory,
		httpapi.ProfileInsight,
		httpapi.Voice,
		httpapi.Approval,
		httpapi.LookAround,
		httpapi.Triage,
		httpapi.RoutineDefault,
	} {
		if !expected.Valid() {
			t.Fatalf("workload kind %q must be valid", expected)
		}
		if !slices.Contains(allSystemWorkloadKinds, expected) {
			t.Fatalf("workload kind %q missing from allSystemWorkloadKinds", expected)
		}
	}

	// TokenSavingBackgroundWorkloads routes every background workload (including
	// agent_memory, look_around, triage, routine_default) and excludes interactive voice.
	if slices.Contains(TokenSavingBackgroundWorkloads, httpapi.Voice) {
		t.Fatalf("interactive voice workload must not be in default TokenSavingBackgroundWorkloads")
	}
	for _, bg := range []httpapi.SystemWorkloadKind{
		httpapi.AgentMemory,
		httpapi.Memory,
		httpapi.Wiki,
		httpapi.WikiLint,
		httpapi.ProfileInsight,
		httpapi.Approval,
		httpapi.LookAround,
		httpapi.Triage,
		httpapi.RoutineDefault,
	} {
		if !slices.Contains(TokenSavingBackgroundWorkloads, bg) {
			t.Fatalf("background workload %q missing from TokenSavingBackgroundWorkloads", bg)
		}
	}
}

func TestResolvePresetWorkloads(t *testing.T) {
	t.Parallel()

	defaults, err := resolvePresetWorkloads(httpapi.TokenSaving, nil)
	if err != nil {
		t.Fatalf("resolvePresetWorkloads(token_saving, nil): %v", err)
	}
	if len(defaults) != len(TokenSavingBackgroundWorkloads) {
		t.Fatalf("got %d default token_saving workloads, want %d", len(defaults), len(TokenSavingBackgroundWorkloads))
	}

	resetDefaults, err := resolvePresetWorkloads(httpapi.FollowAnotherMe, nil)
	if err != nil {
		t.Fatalf("resolvePresetWorkloads(follow_another_me, nil): %v", err)
	}
	if len(resetDefaults) != len(allSystemWorkloadKinds) {
		t.Fatalf("got %d follow_another_me workloads, want %d", len(resetDefaults), len(allSystemWorkloadKinds))
	}

	custom := []httpapi.SystemWorkloadKind{httpapi.AgentMemory, httpapi.Triage, httpapi.AgentMemory}
	deduped, err := resolvePresetWorkloads(httpapi.TokenSaving, &custom)
	if err != nil {
		t.Fatalf("resolvePresetWorkloads dedupe: %v", err)
	}
	if !slices.Equal(deduped, []httpapi.SystemWorkloadKind{httpapi.AgentMemory, httpapi.Triage}) {
		t.Fatalf("unexpected deduped workloads: %v", deduped)
	}

	invalid := []httpapi.SystemWorkloadKind{"nonexistent_workload"}
	if _, err := resolvePresetWorkloads(httpapi.TokenSaving, &invalid); err == nil {
		t.Fatal("expected error for unknown workload kind")
	}
}

func TestPickDefaultTokenSavingTarget(t *testing.T) {
	t.Parallel()

	// No ready Pi runtime -> returns false so caller preserves follow_another_me.
	cloudOnly := []store.RuntimeLocalComputer{
		{
			ComputerID:         "comp_1",
			Status:             "online",
			RuntimeDiagnostics: []byte(`[{"type":"claude","status":"ready","models":[{"id":"claude-sonnet-4-6","is_default":true}]}]`),
		},
	}
	if _, _, _, ok := pickDefaultTokenSavingTarget(cloudOnly); ok {
		t.Fatal("expected no auto token-saving target when only cloud runtimes exist")
	}

	// Ready local Pi runtime -> picks its default model cleanly.
	withPi := []store.RuntimeLocalComputer{
		{
			ComputerID: "comp_local",
			Status:     "online",
			RuntimeDiagnostics: []byte(`[
				{"type":"claude","status":"ready","models":[{"id":"claude-sonnet-4-6","is_default":true}]},
				{"type":"pi","status":"ready","models":[{"id":"local/qwen3-8b","is_default":true}]}
			]`),
		},
	}
	computerID, runtimeType, model, ok := pickDefaultTokenSavingTarget(withPi)
	if !ok || computerID != "comp_local" || runtimeType != httpapi.LocalRuntimeTypePi || model != "local/qwen3-8b" {
		t.Fatalf("unexpected auto target: ok=%v comp=%q rt=%q model=%q", ok, computerID, runtimeType, model)
	}

	// Offline computers must never be selected as auto token-saving targets.
	offlineOnly := []store.RuntimeLocalComputer{
		{
			ComputerID:         "comp_offline",
			Status:             "offline",
			RuntimeDiagnostics: []byte(`[{"type":"pi","status":"ready","models":[{"id":"local/qwen3-8b","is_default":true}]}]`),
		},
	}
	if _, _, _, ok := pickDefaultTokenSavingTarget(offlineOnly); ok {
		t.Fatal("expected offline computer to be skipped when auto-selecting token-saving target")
	}

	// When both offline and online ready Pi computers exist, select the online one.
	mixed := []store.RuntimeLocalComputer{
		offlineOnly[0],
		withPi[0],
	}
	computerID, runtimeType, model, ok = pickDefaultTokenSavingTarget(mixed)
	if !ok || computerID != "comp_local" || runtimeType != httpapi.LocalRuntimeTypePi || model != "local/qwen3-8b" {
		t.Fatalf("expected online computer comp_local, got ok=%v comp=%q rt=%q model=%q", ok, computerID, runtimeType, model)
	}
}

func TestNormalizeSystemModelTemperature(t *testing.T) {
	t.Parallel()

	if got, err := normalizeSystemModelTemperature(nil); err != nil || got.Valid {
		t.Fatalf("nil temp = (%+v, %v), want invalid/null", got, err)
	}
	v0 := 0.0
	if got, err := normalizeSystemModelTemperature(&v0); err != nil || !got.Valid || got.Float64 != 0.0 {
		t.Fatalf("0.0 temp = (%+v, %v), want 0.0 valid", got, err)
	}
	vRound := 0.256
	if got, err := normalizeSystemModelTemperature(&vRound); err != nil || !got.Valid || got.Float64 != 0.26 {
		t.Fatalf("0.256 temp = (%+v, %v), want 0.26 valid", got, err)
	}
	vMax := 2.0
	if got, err := normalizeSystemModelTemperature(&vMax); err != nil || !got.Valid || got.Float64 != 2.0 {
		t.Fatalf("2.0 temp = (%+v, %v), want 2.0 valid", got, err)
	}
	for _, invalid := range []float64{-0.01, 2.01, math.NaN(), math.Inf(1), math.Inf(-1)} {
		val := invalid
		if _, err := normalizeSystemModelTemperature(&val); err == nil {
			t.Fatalf("invalid temp %v unexpectedly succeeded", invalid)
		}
	}
}

func TestResolveResetWorkloadsDeduplicatesAndExcludesRouted(t *testing.T) {
	t.Parallel()

	routed := []httpapi.SystemWorkloadKind{httpapi.Triage, httpapi.Approval}
	requested := []httpapi.SystemWorkloadKind{
		httpapi.Triage,
		httpapi.Wiki,
		httpapi.Memory,
		httpapi.Wiki,
	}
	got, err := resolveResetWorkloads(&requested, routed)
	if err != nil {
		t.Fatalf("resolveResetWorkloads error: %v", err)
	}
	if len(got) != 2 || got[0] != httpapi.Wiki || got[1] != httpapi.Memory {
		t.Fatalf("resolveResetWorkloads = %v, want [wiki memory]", got)
	}

	invalid := []httpapi.SystemWorkloadKind{"not_a_workload"}
	if _, err := resolveResetWorkloads(&invalid, routed); err == nil {
		t.Fatal("expected error for invalid reset workload kind")
	}
}

func TestResolvePresetWorkloadEffortsValidatesAndNormalizesForAutoSelectedComputer(t *testing.T) {
	t.Parallel()

	computers := []store.RuntimeLocalComputer{
		{
			ComputerID: "comp_local",
			Status:     "online",
			RuntimeDiagnostics: []byte(`[
				{"type":"pi","status":"ready","models":[{"id":"local/spark-4b","is_default":true,"allowed_reasoning_effort":["none","low","medium","high"]}]}
			]`),
		},
	}
	comp, rt, model, ok := pickDefaultTokenSavingComputer(computers)
	if !ok {
		t.Fatal("expected online Pi computer")
	}
	req := map[string]httpapi.SystemModelReasoningEffort{
		"triage": httpapi.SystemModelReasoningEffortNone,
		"wiki":   httpapi.SystemModelReasoningEffortLow,
	}
	efforts, err := resolvePresetWorkloadEfforts(comp.RuntimeDiagnostics, string(rt), model, &req)
	if err != nil {
		t.Fatalf("resolvePresetWorkloadEfforts error: %v", err)
	}
	if efforts[httpapi.Triage].String != "none" || efforts[httpapi.Wiki].String != "low" {
		t.Fatalf("unexpected resolved efforts: %+v", efforts)
	}

	badKind := map[string]httpapi.SystemModelReasoningEffort{
		"invalid_workload": httpapi.SystemModelReasoningEffortLow,
	}
	if _, err := resolvePresetWorkloadEfforts(comp.RuntimeDiagnostics, string(rt), model, &badKind); err == nil {
		t.Fatal("expected error for invalid workload kind in workload_efforts")
	}
	badEffort := map[string]httpapi.SystemModelReasoningEffort{
		"triage": httpapi.SystemModelReasoningEffort("extreme"),
	}
	if _, err := resolvePresetWorkloadEfforts(comp.RuntimeDiagnostics, string(rt), model, &badEffort); err == nil {
		t.Fatal("expected error for invalid effort in workload_efforts")
	}
}

func TestProjectSystemModelRouteItemIncludesRuntimeTemperatureAndIgnoresOnFollow(t *testing.T) {
	t.Parallel()

	row := store.ListOwnerSystemModelRoutesRow{
		WorkloadKind:           string(httpapi.Triage),
		Mode:                   string(httpapi.SystemModelRouteModeCustom),
		ComputerID:             "comp_1",
		LocalRuntimeType:       string(httpapi.LocalRuntimeTypePi),
		RuntimeModel:           "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M",
		RuntimeReasoningEffort: string(httpapi.SystemModelReasoningEffortNone),
		RuntimeTemperature:     pgtype.Float8{Float64: 0.2, Valid: true},
	}
	computers := map[string]store.RuntimeLocalComputer{
		"comp_1": {ComputerID: "comp_1", DisplayName: "Mac Studio"},
	}
	projected := projectSystemModelRouteItem(httpapi.Triage, row, true, nil, computers)
	if projected.Configured == nil || projected.Configured.RuntimeTemperature == nil || *projected.Configured.RuntimeTemperature != 0.2 {
		t.Fatalf("configured temperature = %+v, want 0.2", projected.Configured)
	}
	if projected.Effective == nil || projected.Effective.RuntimeTemperature == nil || *projected.Effective.RuntimeTemperature != 0.2 {
		t.Fatalf("effective temperature = %+v, want 0.2", projected.Effective)
	}
	if projected.Effective.RuntimeReasoningEffort == nil || *projected.Effective.RuntimeReasoningEffort != httpapi.SystemModelReasoningEffortNone {
		t.Fatalf("effective effort = %+v, want none", projected.Effective.RuntimeReasoningEffort)
	}

	// Mixed-deploy resilience: if an older TeamHub switched mode back to
	// follow_another_me without clearing runtime_temperature, readers ignore it.
	followRow := store.ListOwnerSystemModelRoutesRow{
		WorkloadKind:       string(httpapi.Triage),
		Mode:               string(httpapi.SystemModelRouteModeFollowAnotherMe),
		RuntimeTemperature: pgtype.Float8{Float64: 0.45, Valid: true},
	}
	anotherMe := &httpapi.SystemModelRouteAnotherMeSummary{
		ComputerId:       "comp_1",
		LocalRuntimeType: httpapi.LocalRuntimeTypeAntigravity,
	}
	followProjected := projectSystemModelRouteItem(httpapi.Triage, followRow, true, anotherMe, computers)
	if followProjected.Configured != nil {
		t.Fatalf("expected nil Configured on follow_another_me row, got %+v", followProjected.Configured)
	}
	if followProjected.Effective == nil || followProjected.Effective.RuntimeTemperature != nil {
		t.Fatalf("expected nil Effective.RuntimeTemperature on follow_another_me row, got %+v", followProjected.Effective)
	}
}

func TestIsSystemModelInvokeRuntimeExcludesUnsupportedRuntimes(t *testing.T) {
	t.Parallel()

	for _, supported := range []httpapi.LocalRuntimeType{
		httpapi.LocalRuntimeTypeClaude,
		httpapi.LocalRuntimeTypeCodex,
		httpapi.LocalRuntimeTypeAntigravity,
		httpapi.LocalRuntimeTypePi,
	} {
		if !isSystemModelInvokeRuntime(supported) {
			t.Fatalf("expected %q to support system model_invoke", supported)
		}
	}
	for _, unsupported := range []httpapi.LocalRuntimeType{
		httpapi.LocalRuntimeTypeDsh,
		httpapi.LocalRuntimeTypeGemini,
		httpapi.LocalRuntimeTypeCursor,
		httpapi.LocalRuntimeTypeOpencode,
		httpapi.LocalRuntimeTypeHermes,
	} {
		if isSystemModelInvokeRuntime(unsupported) {
			t.Fatalf("expected %q to be rejected for system model_invoke routes", unsupported)
		}
	}
}
