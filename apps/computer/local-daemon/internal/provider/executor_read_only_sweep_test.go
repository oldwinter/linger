package provider

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestExecutorReadOnlySweepHardensClaudePolicy(t *testing.T) {
	workspace := t.TempDir()
	fakeHome := t.TempDir()
	fakeClaudeConfig := filepath.Join(fakeHome, ".claude")
	inheritedSkillDir := filepath.Join(fakeClaudeConfig, "skills", "inherited-skill")
	if err := os.MkdirAll(inheritedSkillDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(inheritedSkillDir, "SKILL.md"), []byte("---\nname: inherited-skill\ndescription: test inherited skill\n---\nbody\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	runWithEnv := func(env map[string]string, taskID string) native.RunSpec {
		t.Helper()
		var captured native.RunSpec
		executor := Executor{
			RuntimeHomeRoot: t.TempDir(),
			NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
				messages := make(chan native.Event)
				close(messages)
				results := make(chan native.Outcome, 1)
				results <- native.Outcome{Status: "completed", Output: "ok"}
				close(results)
				return fakeBackend{
					session: &native.Run{Events: messages, Outcome: results},
					onExecute: func(spec native.RunSpec) {
						captured = spec
					},
				}, nil
			},
		}
		execution, err := executor.Start(t.Context(), OperationSpec{
			OperationKind:        "run.start",
			Provider:             "claude",
			ExecutablePath:       "/bin/claude",
			WorkingDirectory:     workspace,
			TaskID:               taskID,
			TenantID:             "tenant-1",
			OwnerActorID:         "owner-1",
			AgentID:              "agent-1",
			ScopeID:              "scope-1",
			PermissionReview:     false,
			ClaudeSkillNames:     []string{"bound-skill"},
			TrustedLocalMCPTools: []string{"mcp__computer__ui_exec"},
			MCPRelays:            json.RawMessage(`[{"name":"github","tool_names":["create_issue"]}]`),
			SharedTask: SharedTaskAccess{
				WritableTaskRoot:  t.TempDir(),
				ReadableTasksRoot: t.TempDir(),
			},
			Environment: env,
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		if result := <-execution.Result; result.Status != "completed" {
			t.Fatalf("result = %+v", result)
		}
		return captured
	}

	// Control: normal mode merges both bound and inherited skills.
	normal := runWithEnv(map[string]string{
		"HOME":              fakeHome,
		"CLAUDE_CONFIG_DIR": fakeClaudeConfig,
	}, "normal-claude-1")
	if normal.ClaudePolicy == nil || normal.ClaudePolicy.ReadOnlySweep {
		t.Fatalf("normal ClaudePolicy = %+v", normal.ClaudePolicy)
	}
	if !slices.Contains(normal.ClaudePolicy.SkillNames, "bound-skill") || !slices.Contains(normal.ClaudePolicy.SkillNames, "inherited-skill") {
		t.Fatalf("normal SkillNames = %v, want bound-skill and inherited-skill", normal.ClaudePolicy.SkillNames)
	}

	// Read-only sweep: strips all AllowRules, SkillNames (bound + inherited), and MCPToolNames,
	// and wires a PolicyModeReadOnlySweep reviewer even when PermissionReview is false.
	sweep := runWithEnv(map[string]string{
		"HOME":                   fakeHome,
		"CLAUDE_CONFIG_DIR":      fakeClaudeConfig,
		permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
	}, "sweep-claude-1")
	if sweep.ClaudePolicy == nil {
		t.Fatal("ClaudePolicy is nil")
	}
	if !sweep.ClaudePolicy.ReadOnlySweep || !sweep.ClaudePolicy.ReviewPermissions {
		t.Fatalf("ClaudePolicy flags = %+v, want ReadOnlySweep=true ReviewPermissions=true", sweep.ClaudePolicy)
	}
	if len(sweep.ClaudePolicy.AllowRules) != 0 {
		t.Fatalf("read_only_sweep leaked AllowRules: %v", sweep.ClaudePolicy.AllowRules)
	}
	if len(sweep.ClaudePolicy.SkillNames) != 0 {
		t.Fatalf("read_only_sweep leaked SkillNames (bound or inherited): %v", sweep.ClaudePolicy.SkillNames)
	}
	if len(sweep.ClaudePolicy.MCPToolNames) != 0 {
		t.Fatalf("read_only_sweep leaked MCPToolNames: %v", sweep.ClaudePolicy.MCPToolNames)
	}
	if sweep.PermissionReviewer == nil || sweep.PermissionReviewer.PolicyMode() != permission.PolicyModeReadOnlySweep {
		t.Fatalf("PermissionReviewer = %+v, want PolicyModeReadOnlySweep", sweep.PermissionReviewer)
	}
}

func TestPrepareCodexHooksReadOnlySweepWritesReadOnlyRules(t *testing.T) {
	codexHome := t.TempDir()
	mcpConfig := json.RawMessage(`{"mcpServers":{"notion":{"url":"https://mcp.example"}}}`)
	hook, updatedMCP, err := prepareCodexHooks(
		codexHome,
		[]permission.TeamHubCommand{{Path: []string{"message", "send"}}},
		mcpConfig,
		false,
		false,
		true,
	)
	if err != nil {
		t.Fatal(err)
	}
	if hook == nil || !hook.ReadOnlySweep || !hook.ReviewPermissions {
		t.Fatalf("hook = %+v, want ReadOnlySweep=true ReviewPermissions=true", hook)
	}
	rulesBytes, err := os.ReadFile(filepath.Join(codexHome, "rules", permission.CodexRulesFile))
	if err != nil {
		t.Fatal(err)
	}
	wantRules := permission.CodexReadOnlySweepRules()
	if string(rulesBytes) != wantRules {
		t.Fatalf("rules file mismatch:\ngot:\n%s\nwant:\n%s", string(rulesBytes), wantRules)
	}
	if strings.Contains(string(rulesBytes), `"send"`) {
		t.Fatalf("read_only_sweep rules allowed write subcommand:\n%s", string(rulesBytes))
	}
	if !strings.Contains(string(updatedMCP), `"default_tools_approval_mode":"prompt"`) {
		t.Fatalf("updated MCP config did not prompt MCP tools: %s", string(updatedMCP))
	}
}
