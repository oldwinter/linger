package agentregistry

import (
	"strings"
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"pgregory.net/rapid"
)

// Regression commits: 6487a2883
func TestPropertyAgentRegistrationAll8LocalRuntimes(t *testing.T) {
	t.Parallel()

	canonicalRuntimes := []httpapi.LocalRuntimeType{
		httpapi.LocalRuntimeTypeCodex,
		httpapi.LocalRuntimeTypeClaude,
		httpapi.LocalRuntimeTypePi,
		httpapi.LocalRuntimeTypeAntigravity,
		httpapi.LocalRuntimeTypeGemini,
		httpapi.LocalRuntimeTypeCursor,
		httpapi.LocalRuntimeTypeOpencode,
		httpapi.LocalRuntimeTypeHermes,
	}
	canonicalSet := make(map[httpapi.LocalRuntimeType]bool, len(canonicalRuntimes))
	for _, rt := range canonicalRuntimes {
		canonicalSet[rt] = true
	}

	genRuntimeType := rapid.OneOf(
		rapid.SampledFrom(canonicalRuntimes),
		rapid.Custom(func(t *rapid.T) httpapi.LocalRuntimeType {
			base := string(rapid.SampledFrom(canonicalRuntimes).Draw(t, "base"))
			switch rapid.IntRange(0, 4).Draw(t, "mutation") {
			case 0:
				return httpapi.LocalRuntimeType(strings.ToUpper(base))
			case 1:
				return httpapi.LocalRuntimeType(strings.ToUpper(base[:1]) + base[1:])
			case 2:
				return httpapi.LocalRuntimeType(" " + base)
			case 3:
				return httpapi.LocalRuntimeType(base + " ")
			default:
				return httpapi.LocalRuntimeType(base + "-next")
			}
		}),
		rapid.Custom(func(t *rapid.T) httpapi.LocalRuntimeType {
			return httpapi.LocalRuntimeType(rapid.String().Draw(t, "arbitraryRuntime"))
		}),
	)

	rapid.Check(t, func(t *rapid.T) {
		rt := genRuntimeType.Draw(t, "runtimeType")

		// validLocalRuntimeType must exactly match rt.Valid() and the 8 canonical runtimes.
		wantValidRT := canonicalSet[rt]
		if rt.Valid() != wantValidRT {
			t.Fatalf("LocalRuntimeType(%q).Valid() = %v, want %v", rt, rt.Valid(), wantValidRT)
		}
		if validLocalRuntimeType(rt) != rt.Valid() {
			t.Fatalf("validLocalRuntimeType(%q) = %v, want %v", rt, validLocalRuntimeType(rt), rt.Valid())
		}

		// With otherwise valid AgentRuntimeConfig fields, ValidAgentRuntimeConfig must agree
		// with validLocalRuntimeType(rt).
		model := rapid.StringMatching(`[A-Za-z0-9._/-]{1,64}`).Draw(t, "model")
		computerID := rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9_-]{0,40}`).Draw(t, "computerID")
		grantID := rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9_-]{0,40}`).Draw(t, "grantID")
		var effort *httpapi.AgentReasoningEffort
		if rapid.Bool().Draw(t, "hasEffort") {
			val := rapid.SampledFrom([]string{"low", "medium", "high", "minimal", "custom_2"}).Draw(t, "effort")
			effort = &val
		}
		rtCopy := rt
		cfg := httpapi.AgentRuntimeConfig{
			Model:           model,
			ReasoningEffort: effort,
			Placement: &httpapi.AgentRuntimePlacement{
				Type:             httpapi.Local,
				ComputerId:       &computerID,
				WorkspaceGrantId: &grantID,
				RuntimeType:      &rtCopy,
			},
		}
		if got := ValidAgentRuntimeConfig(cfg); got != wantValidRT {
			t.Fatalf("ValidAgentRuntimeConfig(rt=%q) = %v, want %v", rt, got, wantValidRT)
		}

		// Nil placement or nil RuntimeType always fails closed.
		noPlacement := cfg
		noPlacement.Placement = nil
		if ValidAgentRuntimeConfig(noPlacement) {
			t.Fatalf("ValidAgentRuntimeConfig accepted nil placement")
		}
		nilRTPlacement := *cfg.Placement
		nilRTPlacement.RuntimeType = nil
		nilRTCfg := cfg
		nilRTCfg.Placement = &nilRTPlacement
		if ValidAgentRuntimeConfig(nilRTCfg) {
			t.Fatalf("ValidAgentRuntimeConfig accepted nil RuntimeType")
		}

		// Oversized or whitespace-only model must fail closed even for valid runtimes.
		if wantValidRT {
			badModel := rapid.SampledFrom([]string{"", "   ", strings.Repeat("m", 121)}).Draw(t, "badModel")
			badCfg := cfg
			badCfg.Model = badModel
			if ValidAgentRuntimeConfig(badCfg) {
				t.Fatalf("ValidAgentRuntimeConfig accepted invalid model len=%d", len(badModel))
			}
		}
	})
}
