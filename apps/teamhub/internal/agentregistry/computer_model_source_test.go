package agentregistry

import (
	"context"
	"strings"
	"testing"
)

func TestMatchesModelSourceSwitchScopeIncludesLegacyByokAgents(t *testing.T) {
	tests := []struct {
		name            string
		onlyRuntimeType string
		runtimeType     string
		runtimeModel    string
		want            bool
	}{
		{"unscoped matches any runtime", "", "codex", "gpt-5.4", true},
		{"pi scope matches pi agent", "pi", "pi", "localmodels-lib-qwen/Qwen", true},
		{"pi scope skips codex subscription", "pi", "codex", "gpt-5.4", false},
		{"pi scope skips claude subscription", "pi", "claude", "claude-sonnet-4-6", false},
		{"pi scope includes legacy claude BYOK sentinel", "pi", "claude", "localmodels-byok", true},
		{"pi scope includes legacy codex BYOK sentinel", "pi", "codex", "localmodels-byok", true},
		{"pi scope includes legacy slash BYOK sentinel", "pi", "claude", "localmodels/localmodels-byok", true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := matchesModelSourceSwitchScope(tc.onlyRuntimeType, tc.runtimeType, tc.runtimeModel); got != tc.want {
				t.Fatalf("matchesModelSourceSwitchScope(%q, %q, %q) = %v, want %v",
					tc.onlyRuntimeType, tc.runtimeType, tc.runtimeModel, got, tc.want)
			}
		})
	}
}

func TestMatchesLocalModelTarget(t *testing.T) {
	target := "localmodels-lib-qwen3-4b/Qwen3-4B"
	tests := []struct {
		name          string
		runtimeType   string
		runtimeModel  string
		includeLegacy bool
		want          bool
	}{
		{"direct pi exact match", "pi", target, false, true},
		{"legacy localmodels-library prefix matches direct target", "pi", "localmodels-library/" + target, false, true},
		{"legacy sentinel matches when enabled", "pi", "localmodels/localmodels-agent", true, true},
		{"legacy sentinel skipped when disabled", "pi", "localmodels/localmodels-agent", false, false},
		{"different pi model skipped", "pi", "localmodels-lib-other/Other", true, false},
		{"non-pi runtime skipped", "codex", target, true, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := matchesLocalModelTarget(tc.runtimeType, tc.runtimeModel, target, tc.includeLegacy); got != tc.want {
				t.Fatalf("matchesLocalModelTarget(%q, %q, %q, %v) = %v, want %v",
					tc.runtimeType, tc.runtimeModel, target, tc.includeLegacy, got, tc.want)
			}
		})
	}
}

func TestIsValidReasoningEffortTokenAndComputerAgentScope(t *testing.T) {
	for _, valid := range []string{"low", "medium", "high", "xhigh", "max_1", "level-2"} {
		if !IsValidReasoningEffortToken(valid) {
			t.Errorf("IsValidReasoningEffortToken(%q) = false, want true", valid)
		}
	}
	for _, invalid := range []string{"", " ", "-low", "_high", "high\n", "bad!@#$", "more_than_twenty_chars"} {
		if IsValidReasoningEffortToken(invalid) {
			t.Errorf("IsValidReasoningEffortToken(%q) = true, want false", invalid)
		}
	}

	if !MatchesComputerAgentScope(ComputerAgentScopeAll, nil, "actor_1", "agent_1", "general", false) {
		t.Fatal("all scope must match any agent")
	}
	if !MatchesComputerAgentScope(ComputerAgentScopeFollowDefault, nil, "actor_me", "agent_me", "anotherme", false) {
		t.Fatal("follow_default must match anotherme")
	}
	if !MatchesComputerAgentScope(ComputerAgentScopeFollowDefault, nil, "actor_f", "agent_f", "general", true) {
		t.Fatal("follow_default must match general follower")
	}
	if MatchesComputerAgentScope(ComputerAgentScopeFollowDefault, nil, "actor_c", "agent_c", "general", false) {
		t.Fatal("follow_default must not match custom general agent")
	}
	if !MatchesComputerAgentScope(ComputerAgentScopeSelected, []string{"agent_2"}, "actor_2", "agent_2", "general", false) {
		t.Fatal("selected scope must match by agent management ID")
	}
	if MatchesComputerAgentScope(ComputerAgentScopeSelected, []string{"actor_other"}, "actor_2", "agent_2", "general", false) {
		t.Fatal("selected scope must skip unselected agent")
	}
}

func TestSwitchComputerRuntimeRejectsSelectorOver120Chars(t *testing.T) {
	svc := &Service{}
	overLimit := "localmodels-byok/" + strings.Repeat("a", 104) // 121 chars
	if len(overLimit) != 121 {
		t.Fatalf("expected 121-char selector, got %d", len(overLimit))
	}
	_, err := svc.SwitchComputerRuntime(context.Background(), ComputerRuntimeSwitch{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_1",
		ComputerID:   "lc_1",
		RuntimeType:  "pi",
		Model:        overLimit,
	})
	if err == nil {
		t.Fatal("expected SwitchComputerRuntime to reject 121-char model selector before DB mutation")
	}
}
