package agentpackage

import (
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestMatchSuggestedAndFallbackRuntimePrefersInheritedOverGenericPriority(t *testing.T) {
	t.Parallel()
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

func TestImportRuntimeGateExemptsOfflineMergeAndOverwrite(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name         string
		rtErr        error
		conflict     bool
		policy       string
		explicitOver bool
		wantReject   bool
	}{
		{
			name:       "resolved runtime always allowed",
			rtErr:      nil,
			conflict:   false,
			policy:     ConflictPolicyRename,
			wantReject: false,
		},
		{
			name:       "offline merge_into_another_me on conflict allowed without explicit override",
			rtErr:      ErrRuntimeRequired,
			conflict:   true,
			policy:     ConflictPolicyMergeIntoAnotherMe,
			wantReject: false,
		},
		{
			name:       "offline overwrite on conflict allowed without explicit override",
			rtErr:      ErrRuntimeRequired,
			conflict:   true,
			policy:     ConflictPolicyOverwrite,
			wantReject: false,
		},
		{
			name:         "explicit invalid runtime override still fails even on overwrite conflict",
			rtErr:        ErrRuntimeRequired,
			conflict:     true,
			policy:       ConflictPolicyOverwrite,
			explicitOver: true,
			wantReject:   true,
		},
		{
			name:       "offline rename on conflict still rejected",
			rtErr:      ErrRuntimeRequired,
			conflict:   true,
			policy:     ConflictPolicyRename,
			wantReject: true,
		},
		{
			name:       "offline non-conflict merge_into_another_me still rejected",
			rtErr:      ErrRuntimeRequired,
			conflict:   false,
			policy:     ConflictPolicyMergeIntoAnotherMe,
			wantReject: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := shouldRejectUnresolvedImportRuntime(tc.rtErr, tc.conflict, tc.policy, tc.explicitOver)
			if got != tc.wantReject {
				t.Fatalf("shouldRejectUnresolvedImportRuntime() = %v, want %v", got, tc.wantReject)
			}
		})
	}
}

func TestBuildOverwriteRuntimeUpdateAndPlacementValidation(t *testing.T) {
	t.Parallel()
	cfg, err := buildValidatedRuntimeConfig("comp_new", "grant_new", "codex", "openai/gpt-5.4", "high")
	if err != nil {
		t.Fatalf("buildValidatedRuntimeConfig: %v", err)
	}
	parsed := ParsedPackage{
		Manifest: Manifest{
			Agent: ManifestAgent{
				FollowsAnotherMeRuntime: true,
			},
		},
	}

	// Explicit override detaches follows_another_me_runtime and preserves all target runtime fields.
	upd, ok := buildOverwriteRuntimeUpdate(cfg, RuntimeResolution{Status: "resolved", MatchKind: "explicit"}, parsed, true)
	if !ok {
		t.Fatal("expected buildOverwriteRuntimeUpdate to apply resolved explicit override")
	}
	if upd.computerID != "comp_new" || upd.workspaceGrantID != "grant_new" || upd.localRuntimeType != "codex" ||
		upd.runtimeModel != "openai/gpt-5.4" || !upd.reasoningEffort.Valid || upd.reasoningEffort.String != "high" ||
		upd.followsAnotherMeRuntime {
		t.Fatalf("unexpected explicit overwrite update: %+v", upd)
	}

	// Non-explicit resolved mapping keeps manifest's follows_another_me_runtime flag.
	updAuto, ok := buildOverwriteRuntimeUpdate(cfg, RuntimeResolution{Status: "resolved", MatchKind: "cross_harness_fallback"}, parsed, false)
	if !ok || !updAuto.followsAnotherMeRuntime {
		t.Fatalf("expected non-explicit overwrite update to preserve follows_another_me_runtime, got ok=%v upd=%+v", ok, updAuto)
	}

	// Unresolved runtime (needs_setup) skips runtime overwrite cleanly.
	if _, ok := buildOverwriteRuntimeUpdate(httpapi.AgentRuntimeConfig{}, RuntimeResolution{Status: "needs_setup"}, parsed, false); ok {
		t.Fatal("expected needs_setup resolution to skip runtime overwrite")
	}

	// Writable workspace grant JSON validation strictly requires mode=workspace-write.
	rawGrants := []byte(`[{"grant_id":"grant_ro","mode":"read-only"},{"grant_id":"grant_rw","mode":"workspace-write"}]`)
	if !hasWritableWorkspaceGrantJSON(rawGrants, "grant_rw") {
		t.Fatal("expected workspace-write grant to validate")
	}
	if hasWritableWorkspaceGrantJSON(rawGrants, "grant_ro") {
		t.Fatal("expected read-only grant to be rejected")
	}
	if hasWritableWorkspaceGrantJSON(rawGrants, "grant_missing") {
		t.Fatal("expected missing grant to be rejected")
	}
}
