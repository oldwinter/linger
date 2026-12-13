package agentregistry

import (
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func strPtr(v string) *string { return &v }

func TestRuntimeOverrideValidationAndNormalization(t *testing.T) {
	if !(RuntimeOverride{}).Empty() {
		t.Fatal("zero RuntimeOverride should be empty")
	}
	valid := RuntimeOverride{
		ComputerID:       " comp_1 ",
		WorkspaceGrantID: " grant_1 ",
		RuntimeType:      " antigravity ",
		Model:            " gemini-4-neon ",
		ReasoningEffort:  strPtr(" xhigh "),
	}
	if err := valid.Validate(); err != nil {
		t.Fatalf("expected valid override, got %v", err)
	}
	norm := valid.Normalized()
	if norm.ComputerID != "comp_1" || norm.WorkspaceGrantID != "grant_1" ||
		norm.RuntimeType != "antigravity" || norm.Model != "gemini-4-neon" ||
		norm.ReasoningEffort == nil || *norm.ReasoningEffort != "xhigh" {
		t.Fatalf("unexpected normalized override: %+v", norm)
	}
	if !norm.IsComplete() {
		t.Fatal("expected normalized override to be complete")
	}

	invalidCases := map[string]RuntimeOverride{
		"bad computer id":  {ComputerID: "bad computer!"},
		"bad grant id":     {WorkspaceGrantID: "bad grant!"},
		"bad runtime type": {RuntimeType: "unknown-harness"},
		"overlong model":   {Model: strings.Repeat("m", 121)},
		"bad effort":       {ReasoningEffort: strPtr("invalid effort")},
		"empty effort":     {ReasoningEffort: strPtr("   ")},
	}
	for name, tc := range invalidCases {
		if err := tc.Validate(); !errors.Is(err, ErrInvalidRuntimeOverride) {
			t.Fatalf("%s: err=%v want ErrInvalidRuntimeOverride", name, err)
		}
	}
}

func TestValidateTenantAgentCreateRuntime(t *testing.T) {
	if err := ValidateTenantAgentCreateRuntime(nil); err != nil {
		t.Fatalf("nil runtime should be valid (inherited): %v", err)
	}
	if err := ValidateTenantAgentCreateRuntime(&httpapi.AgentRuntimeCreateConfig{}); err != nil {
		t.Fatalf("empty runtime object should be valid: %v", err)
	}
	if err := ValidateTenantAgentCreateRuntime(&httpapi.AgentRuntimeCreateConfig{
		Model:           strPtr("gemini-4-neon"),
		ReasoningEffort: strPtr("xhigh"),
	}); err != nil {
		t.Fatalf("partial runtime with model+effort should be valid: %v", err)
	}
	badPlacementType := httpapi.AgentRuntimeCreatePlacementType("cloud")
	if err := ValidateTenantAgentCreateRuntime(&httpapi.AgentRuntimeCreateConfig{
		Placement: &httpapi.AgentRuntimeCreatePlacement{Type: &badPlacementType},
	}); !errors.Is(err, ErrInvalidRuntimeOverride) {
		t.Fatalf("cloud placement type err=%v want ErrInvalidRuntimeOverride", err)
	}
	if err := ValidateTenantAgentCreateRuntime(&httpapi.AgentRuntimeCreateConfig{
		Model: strPtr("   "),
	}); !errors.Is(err, ErrInvalidRuntimeOverride) {
		t.Fatalf("blank model err=%v want ErrInvalidRuntimeOverride", err)
	}
	if err := ValidateTenantAgentCreateRuntime(&httpapi.AgentRuntimeCreateConfig{
		ReasoningEffort: strPtr("not valid"),
	}); !errors.Is(err, ErrInvalidRuntimeOverride) {
		t.Fatalf("invalid effort err=%v want ErrInvalidRuntimeOverride", err)
	}
}

func TestEffectiveRuntimeFromSourceRowPrefersPendingSwitch(t *testing.T) {
	base := store.GetAgentRuntimeInheritanceSourceRow{
		ActorID:                "actor_linger",
		TenantID:               "tenant_acme",
		Status:                 "active",
		AgentType:              "anotherme",
		CreatedByActorID:       "actor_alice",
		ComputerID:             pgtype.Text{String: "comp_mac", Valid: true},
		WorkspaceGrantID:       pgtype.Text{String: "grant_ws", Valid: true},
		LocalRuntimeType:       pgtype.Text{String: "pi", Valid: true},
		RuntimeModel:           "localmodels-lib-spark-4b",
		RuntimeReasoningEffort: pgtype.Text{String: "low", Valid: true},
	}

	activeCfg, ok := EffectiveRuntimeFromSourceRow(base)
	if !ok {
		t.Fatal("expected valid active runtime")
	}
	if activeCfg.Model != "localmodels-lib-spark-4b" ||
		*activeCfg.Placement.RuntimeType != httpapi.LocalRuntimeTypePi ||
		activeCfg.ReasoningEffort == nil || *activeCfg.ReasoningEffort != "low" {
		t.Fatalf("unexpected active config: %+v", activeCfg)
	}

	// Deferred switch target takes precedence while source Agent is busy mid-switch.
	withPending := base
	withPending.PendingRuntimeType = pgtype.Text{String: "antigravity", Valid: true}
	withPending.PendingRuntimeModel = pgtype.Text{String: "gemini-4-neon", Valid: true}
	withPending.PendingRuntimeReasoningEffort = pgtype.Text{String: "xhigh", Valid: true}

	pendingCfg, ok := EffectiveRuntimeFromSourceRow(withPending)
	if !ok {
		t.Fatal("expected valid pending runtime")
	}
	if pendingCfg.Model != "gemini-4-neon" ||
		*pendingCfg.Placement.RuntimeType != httpapi.LocalRuntimeTypeAntigravity ||
		pendingCfg.ReasoningEffort == nil || *pendingCfg.ReasoningEffort != "xhigh" {
		t.Fatalf("unexpected pending config: %+v", pendingCfg)
	}

	// Incomplete placement fails closed.
	incomplete := base
	incomplete.ComputerID = pgtype.Text{}
	if _, ok := EffectiveRuntimeFromSourceRow(incomplete); ok {
		t.Fatal("expected incomplete placement to be rejected")
	}
}

func TestDefaultModelForRuntimeDiagnostics(t *testing.T) {
	diagnostics := []byte(`[
		{
			"type": "codex",
			"status": "ready",
			"models": [
				{"id": "gpt-5.4-mini", "label": "Mini"},
				{"id": "gpt-5.4", "label": "GPT-5.4", "is_default": true}
			]
		}
	]`)
	if got := defaultModelForRuntimeDiagnostics(diagnostics, "codex"); got != "gpt-5.4" {
		t.Fatalf("defaultModelForRuntimeDiagnostics(codex)=%q want gpt-5.4", got)
	}
	if got := defaultModelForRuntimeDiagnostics(diagnostics, "antigravity"); got != "antigravity-default" {
		t.Fatalf("defaultModelForRuntimeDiagnostics(antigravity)=%q want antigravity-default", got)
	}
}
