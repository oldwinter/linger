package agentregistry

import (
	"math"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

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

func TestProjectSystemModelRouteItemIncludesRuntimeTemperature(t *testing.T) {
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
}
