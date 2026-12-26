package agentregistry

import (
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestProjectStoredRuntimesExposesNormalizedAvailableCommands(t *testing.T) {
	t.Parallel()

	raw := []byte(`[
		{
			"type": "antigravity",
			"status": "ready",
			"models": [{"id": "gemini-3", "label": "Gemini 3", "allowed_reasoning_effort": ["high"]}],
			"available_commands": [
				{"name": "/Goal", "description": "  Run until complete.  ", "input": {"hint": "  objective  "}},
				{"name": "goal", "description": "duplicate"},
				{"name": "bad slug!"},
				{"name": "plan", "description": "Plan first"}
			]
		},
		{
			"type": "codex",
			"status": "ready",
			"models": [{"id": "gpt-5", "label": "GPT-5", "allowed_reasoning_effort": ["medium"]}]
		}
	]`)

	runtimes, err := projectStoredRuntimes(raw)
	if err != nil {
		t.Fatalf("projectStoredRuntimes: %v", err)
	}
	byType := make(map[httpapi.LocalRuntimeType]httpapi.LocalComputerRuntime, len(runtimes))
	for _, rt := range runtimes {
		byType[rt.Type] = rt
	}
	agy := byType[httpapi.LocalRuntimeTypeAntigravity]
	if agy.AvailableCommands == nil || len(*agy.AvailableCommands) != 2 {
		t.Fatalf("antigravity available_commands = %+v, want 2 commands", agy.AvailableCommands)
	}
	cmds := *agy.AvailableCommands
	if cmds[0].Name != "goal" || cmds[0].Description == nil || *cmds[0].Description != "Run until complete." ||
		cmds[0].Input == nil || cmds[0].Input.Hint == nil || *cmds[0].Input.Hint != "objective" {
		t.Fatalf("cmds[0] = %+v", cmds[0])
	}
	if cmds[1].Name != "plan" || cmds[1].Input != nil {
		t.Fatalf("cmds[1] = %+v", cmds[1])
	}
	codex := byType[httpapi.LocalRuntimeTypeCodex]
	if codex.AvailableCommands != nil {
		t.Fatalf("codex available_commands = %+v, want nil when omitted", codex.AvailableCommands)
	}
}
