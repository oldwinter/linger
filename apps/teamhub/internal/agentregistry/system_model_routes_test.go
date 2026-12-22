package agentregistry

import (
	"slices"
	"testing"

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
