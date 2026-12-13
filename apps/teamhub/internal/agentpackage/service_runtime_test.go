package agentpackage

import (
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestMatchSuggestedAndFallbackRuntimePrefersInheritedOverGenericPriority(t *testing.T) {
	isDefault := true
	allowedPi := []string{"none", "low"}
	defPi := "low"
	allowedAG := []string{"low", "medium", "high", "xhigh"}
	defAG := "high"
	comp := httpapi.LocalComputer{
		ComputerId:  "comp_mac",
		DisplayName: "Mac Studio",
		Status:      httpapi.LocalComputerStatusOnline,
		WorkspaceGrants: []httpapi.LocalComputerWorkspaceGrant{
			{GrantId: "grant_ws", Label: "Workspace", Mode: httpapi.WorkspaceWrite},
		},
		Runtimes: []httpapi.LocalComputerRuntime{
			{
				Type:   httpapi.LocalRuntimeTypePi,
				Status: httpapi.LocalRuntimeDiagnosticStatusReady,
				Models: []httpapi.AgentModel{
					{
						Id:                     "localmodels-lib-spark-x2.6-4b",
						Label:                  "Spark X2.6 4B",
						IsDefault:              &isDefault,
						AllowedReasoningEffort: &allowedPi,
						DefaultReasoningEffort: &defPi,
					},
				},
			},
			{
				Type:   httpapi.LocalRuntimeTypeAntigravity,
				Status: httpapi.LocalRuntimeDiagnosticStatusReady,
				Models: []httpapi.AgentModel{
					{
						Id:                     "gemini-4-neon",
						Label:                  "Gemini 4 Neon",
						IsDefault:              &isDefault,
						AllowedReasoningEffort: &allowedAG,
						DefaultReasoningEffort: &defAG,
					},
				},
			},
		},
	}

	inherited := fallbackPlacement{
		computerID:       "comp_mac",
		workspaceGrantID: "grant_ws",
		runtimeType:      "antigravity",
		model:            "gemini-4-neon",
		reasoningEffort:  "xhigh",
	}

	// Without suggested_runtime: fallback helper selects inherited Antigravity/xhigh instead of Pi.
	rt, model, effort, ok := matchFallbackRuntimeOnComputer(comp, inherited, "")
	if !ok || rt != "antigravity" || model != "gemini-4-neon" || effort != "xhigh" {
		t.Fatalf("matchFallbackRuntimeOnComputer got (%q, %q, %q, %v), want antigravity/gemini-4-neon/xhigh", rt, model, effort, ok)
	}

	// Explicit reasoning_effort overrides inherited effort without dropping inherited runtime/model.
	rt, model, effort, ok = matchFallbackRuntimeOnComputer(comp, inherited, "medium")
	if !ok || rt != "antigravity" || model != "gemini-4-neon" || effort != "medium" {
		t.Fatalf("matchFallbackRuntimeOnComputer(explicit effort) got (%q, %q, %q, %v), want medium", rt, model, effort, ok)
	}

	// Cross-harness fallback when suggested harness ("claude") is absent prefers
	// inherited Antigravity/gemini-4-neon over generic pickBestRuntimeFromList (which ranks pi ahead of antigravity).
	suggested := ManifestSuggestedRuntime{
		RuntimeType:     "claude",
		Model:           "claude-opus-4-6",
		ReasoningEffort: "xhigh",
	}
	mRT, mModel, mEffort, mKind, _, matched := matchSuggestedRuntimeOnComputer(comp, suggested, inherited, true)
	if !matched || mKind != "cross_harness_fallback" || mRT != "antigravity" || mModel != "gemini-4-neon" || mEffort != "xhigh" {
		t.Fatalf("cross-harness fallback got (%q, %q, %q, %q, %v), want antigravity/gemini-4-neon/xhigh", mRT, mModel, mEffort, mKind, matched)
	}

	// Without any fallback agent, cross-harness fallback falls back to computer's ready runtime ("pi").
	mRT, mModel, _, mKind, _, matched = matchSuggestedRuntimeOnComputer(comp, suggested, fallbackPlacement{}, false)
	if !matched || mKind != "cross_harness_fallback" || mRT != "pi" || mModel != "localmodels-lib-spark-x2.6-4b" {
		t.Fatalf("no-fallback cross-harness got (%q, %q, %q, %v), want pi", mRT, mModel, mKind, matched)
	}
}
