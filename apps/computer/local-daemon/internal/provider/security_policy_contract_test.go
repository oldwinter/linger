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
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type contractPanicRequester struct{}

func (contractPanicRequester) Request(string, map[string]any, func(json.RawMessage) error) error {
	panic("unexpected interactive permission prompt")
}

func (contractPanicRequester) Forget(string) {}

func TestSecurityContractClaudeReadOnlySweepArgvManagedSettingsAndHooks(t *testing.T) {
	workDir := t.TempDir()
	policy := &native.ClaudeToolPolicy{
		Workspace:         workDir,
		ReviewPermissions: true,
		ReadOnlySweep:     true,
	}
	argv := native.ClaudeLaunchArgv(nil, native.RunSpec{
		Dir:                   workDir,
		WithoutNativeWebTools: true,
		ClaudePolicy:          policy,
	})

	permIdx := slices.Index(argv, "--permission-mode")
	if permIdx < 0 || permIdx+1 >= len(argv) || argv[permIdx+1] != "default" {
		t.Fatalf("read_only_sweep Claude argv must enforce --permission-mode default, got %v", argv)
	}
	toolsIdx := slices.Index(argv, "--tools")
	if toolsIdx < 0 || toolsIdx+1 >= len(argv) || argv[toolsIdx+1] != "Read,Glob,Grep,Bash" {
		t.Fatalf("read_only_sweep Claude argv must restrict --tools to Read,Glob,Grep,Bash, got %v", argv)
	}
	disIdx := slices.Index(argv, "--disallowedTools")
	if disIdx < 0 || disIdx+1 >= len(argv) {
		t.Fatalf("read_only_sweep Claude argv missing --disallowedTools: %v", argv)
	}
	for _, tool := range permission.ClaudeReadOnlySweepDisallowedTools() {
		if !strings.Contains(argv[disIdx+1], tool) {
			t.Fatalf("--disallowedTools %q missing %q", argv[disIdx+1], tool)
		}
	}

	managedIdx := slices.Index(argv, "--managed-settings")
	if managedIdx < 0 || managedIdx+1 >= len(argv) {
		t.Fatalf("read_only_sweep Claude argv missing --managed-settings: %v", argv)
	}
	var managed struct {
		AllowManagedPermissionRulesOnly bool `json:"allowManagedPermissionRulesOnly"`
		Permissions                     struct {
			DisableBypassPermissionsMode string   `json:"disableBypassPermissionsMode"`
			Deny                         []string `json:"deny"`
			Allow                        []string `json:"allow"`
		} `json:"permissions"`
	}
	if err := json.Unmarshal([]byte(argv[managedIdx+1]), &managed); err != nil {
		t.Fatalf("parse --managed-settings JSON: %v", err)
	}
	if !managed.AllowManagedPermissionRulesOnly || managed.Permissions.DisableBypassPermissionsMode != "disable" {
		t.Fatalf("unexpected managed settings: %+v", managed)
	}
	if len(managed.Permissions.Allow) != 0 {
		t.Fatalf("read_only_sweep must not emit allow rules in managed settings: %v", managed.Permissions.Allow)
	}
	for _, tool := range permission.ClaudeReadOnlySweepDisallowedTools() {
		if !slices.Contains(managed.Permissions.Deny, tool) {
			t.Fatalf("managed settings deny list %v missing %q", managed.Permissions.Deny, tool)
		}
	}

	// Verify inline can_use_tool denies Write, mutating Bash, and protected reads while allowing safe reads.
	writeReq, _ := json.Marshal(map[string]any{
		"subtype":     "can_use_tool",
		"tool_name":   "Write",
		"input":       map[string]any{"file_path": filepath.Join(workDir, "notes.md"), "content": "hi"},
		"tool_use_id": "tu-write",
	})
	writeResp, err := native.ClaudeAuthorizeControl(policy, writeReq)
	if err != nil || writeResp["behavior"] != "deny" {
		t.Fatalf("Claude Write in read_only_sweep = (%+v, %v), want behavior=deny", writeResp, err)
	}

	mutateBashReq, _ := json.Marshal(map[string]any{
		"subtype":     "can_use_tool",
		"tool_name":   "Bash",
		"input":       map[string]any{"command": "rm -rf .git && teamhub apps list"},
		"tool_use_id": "tu-bash-mut",
	})
	mutateBashResp, err := native.ClaudeAuthorizeControl(policy, mutateBashReq)
	if err != nil || mutateBashResp["behavior"] != "deny" {
		t.Fatalf("Claude mutating Bash in read_only_sweep = (%+v, %v), want behavior=deny", mutateBashResp, err)
	}

	safeBashReq, _ := json.Marshal(map[string]any{
		"subtype":     "can_use_tool",
		"tool_name":   "Bash",
		"input":       map[string]any{"command": "git status --short"},
		"tool_use_id": "tu-bash-ro",
	})
	safeBashResp, err := native.ClaudeAuthorizeControl(policy, safeBashReq)
	if err != nil || safeBashResp["behavior"] != "allow" {
		t.Fatalf("Claude read-only Bash in read_only_sweep = (%+v, %v), want behavior=allow", safeBashResp, err)
	}
}

func TestSecurityContractCodexHooksAndProtectedPathsAcrossRuntimes(t *testing.T) {
	workDir := t.TempDir()
	runtimeHome := t.TempDir()

	commands := []permission.TeamHubCommand{
		{Path: []string{"apps", "list"}},
		{Path: []string{"rooms", "list"}},
	}

	// Verify prepareCodexHooks installs CodexReadOnlySweepRules() into rules/CodexRulesFile.
	if _, _, err := prepareCodexHooks(runtimeHome, commands, nil, true, false, true); err != nil {
		t.Fatalf("prepareCodexHooks(readOnlySweep=true): %v", err)
	}
	rulesBytes, err := os.ReadFile(filepath.Join(runtimeHome, "rules", permission.CodexRulesFile))
	if err != nil {
		t.Fatalf("read generated Codex rules: %v", err)
	}
	rulesText := string(rulesBytes)
	if rulesText != permission.CodexReadOnlySweepRules() {
		t.Fatalf("generated Codex rules do not match CodexReadOnlySweepRules():\n%s", rulesText)
	}
	if strings.Contains(rulesText, `decision = "allow"`) {
		t.Fatalf("Codex read_only_sweep rules must not emit allow rules:\n%s", rulesText)
	}

	// Verify permission.Reviewer blocks protected paths, write+teamhub bypasses, and mutating commands across all 9 runtimes.
	runtimes := []string{"codex", "claude", "pi", "antigravity", "gemini", "cursor", "opencode", "hermes", "dsh"}
	for _, rt := range runtimes {
		t.Run(rt, func(t *testing.T) {
			roReviewer := &permission.Reviewer{
				Requester:       contractPanicRequester{},
				TeamHubCommands: commands,
				Environment:     permission.Environment{Workspace: workDir},
				Mode:            permission.PolicyModeReadOnlySweep,
			}

			for _, blockedCmd := range []string{
				"echo leak > .env && teamhub apps list",
				"git config user.name evil",
				"teamhub messages send --room r1 --text hi",
				"rm -f README.md",
			} {
				verdict := roReviewer.Review(context.Background(), permission.Request{
					Action: permission.Action{
						Runtime: rt,
						Tool:    "Bash",
						Command: blockedCmd,
					},
				})
				if verdict.Decision != permission.Deny {
					t.Fatalf("runtime=%s read_only_sweep cmd=%q verdict=%+v, want Deny", rt, blockedCmd, verdict)
				}
			}

			// Default mode must require interactive review (not auto-allow) for protected workspace writes and chained teamhub commands.
			defaultReviewer := &permission.Reviewer{
				Requester:       contractPanicRequester{},
				TeamHubCommands: commands,
				Environment:     permission.Environment{Workspace: workDir},
			}
			for _, guardedCmd := range []string{
				"echo evil > .git/hooks/pre-commit && teamhub apps list",
				"echo SECRET=1 > .env && teamhub rooms list",
			} {
				prompted := false
				func() {
					defer func() {
						if recover() != nil {
							prompted = true
						}
					}()
					_ = defaultReviewer.Review(context.Background(), permission.Request{
						Action: permission.Action{
							Runtime: rt,
							Tool:    "Bash",
							Command: guardedCmd,
						},
					})
				}()
				if !prompted {
					t.Fatalf("runtime=%s default mode auto-allowed guarded command %q without prompting", rt, guardedCmd)
				}
			}
		})
	}
}
