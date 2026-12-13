package permission

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

type outputGuardCommandSpec struct {
	path        []string
	baseArgs    string
	shortOutput bool
}

var allTwelveOutputWriteCommands = []outputGuardCommandSpec{
	{path: []string{"docs", "get"}, baseArgs: "doc_1", shortOutput: true},
	{path: []string{"docs", "image", "get"}, baseArgs: "doc_1 block_1", shortOutput: true},
	{path: []string{"docs", "file", "get"}, baseArgs: "doc_1 block_1", shortOutput: true},
	{path: []string{"gmail", "download"}, baseArgs: "msg_1 --attachment a.pdf"},
	{path: []string{"outlook", "download"}, baseArgs: "msg_1 --attachment a.pdf"},
	{path: []string{"feishu-mail", "download"}, baseArgs: "msg_1 --attachment a.pdf"},
	{path: []string{"figma", "export"}, baseArgs: "https://www.figma.com/file/abc/Test --format png"},
	{path: []string{"gdrive", "download"}, baseArgs: "file_1"},
	{path: []string{"slack", "download"}, baseArgs: "--file-id F123"},
	{path: []string{"web", "open"}, baseArgs: "https://example.com"},
	{path: []string{"agent", "package", "export"}, baseArgs: "", shortOutput: true},
	{path: []string{"wiki", "export-garden"}, baseArgs: "", shortOutput: true},
}

func allTwelveOutputCommands(withDeclaredFlags bool) []TeamHubCommand {
	out := make([]TeamHubCommand, 0, len(allTwelveOutputWriteCommands))
	for _, spec := range allTwelveOutputWriteCommands {
		cmd := TeamHubCommand{Path: slices.Clone(spec.path)}
		if withDeclaredFlags {
			if spec.shortOutput {
				cmd.JudgeFlags = []string{"-o", "--output"}
			} else {
				cmd.JudgeFlags = []string{"--output"}
			}
		}
		out = append(out, cmd)
	}
	return out
}

func formatCommandPrefix(spec outputGuardCommandSpec) string {
	base := "teamhub " + strings.Join(spec.path, " ")
	if spec.baseArgs != "" {
		base += " " + spec.baseArgs
	}
	return base
}

func TestTeamHubAllowedCommandsParsesAndEnforcesOutputJudgeFlags(t *testing.T) {
	t.Parallel()

	manifest := `{
		"schema_version": 2,
		"commands": [
			{"command": ["docs", "get"], "approval": "allow", "judge_flags": ["-o", "--output"]},
			{"command": ["docs", "file", "get"], "approval": "allow"},
			{"command": ["gmail", "download"], "approval": "allow", "judge_flags": ["--output"]},
			{"command": ["web", "open"], "approval": "allow"},
			{"command": ["docs", "list"], "approval": "allow"}
		]
	}`
	commands, err := TeamHubAllowedCommands(writeManifest(t, manifest))
	if err != nil {
		t.Fatalf("TeamHubAllowedCommands: %v", err)
	}
	byPath := map[string]TeamHubCommand{}
	for _, cmd := range commands {
		byPath[strings.Join(cmd.Path, " ")] = cmd
	}
	for _, key := range []string{"docs get", "docs file get"} {
		cmd, ok := byPath[key]
		if !ok {
			t.Fatalf("missing allowed command %q", key)
		}
		if !slices.Contains(cmd.JudgeFlags, "-o") || !slices.Contains(cmd.JudgeFlags, "--output") {
			t.Fatalf("%q JudgeFlags=%v want -o and --output", key, cmd.JudgeFlags)
		}
	}
	for _, key := range []string{"gmail download", "web open"} {
		cmd, ok := byPath[key]
		if !ok {
			t.Fatalf("missing allowed command %q", key)
		}
		if !slices.Contains(cmd.JudgeFlags, "--output") {
			t.Fatalf("%q JudgeFlags=%v want --output", key, cmd.JudgeFlags)
		}
	}
	if len(byPath["docs list"].JudgeFlags) != 0 {
		t.Fatalf("docs list unexpected JudgeFlags=%v", byPath["docs list"].JudgeFlags)
	}

	// Malformed short and long judge_flags must fail closed.
	for _, bad := range []string{
		`{"schema_version":2,"commands":[{"command":["docs","get"],"approval":"allow","judge_flags":["-output"]}]}`,
		`{"schema_version":2,"commands":[{"command":["docs","get"],"approval":"allow","judge_flags":["-"]}]}`,
		`{"schema_version":2,"commands":[{"command":["docs","get"],"approval":"allow","judge_flags":["--"]}]}`,
		`{"schema_version":2,"commands":[{"command":["docs","get"],"approval":"allow","judge_flags":["-O"]}]}`,
		`{"schema_version":2,"commands":[{"command":["docs","get"],"approval":"allow","judge_flags":["-o=out.md"]}]}`,
		`{"schema_version":2,"commands":[{"command":["docs","get"],"approval":"allow","judge_flags":["--output=/tmp/x"]}]}`,
	} {
		if _, err := TeamHubAllowedCommands(writeManifest(t, bad)); err == nil {
			t.Fatalf("expected invalid judge_flags manifest to fail closed: %s", bad)
		}
	}
}

func TestRuntimePrefixAllowRulesExcludeAllOutputWriteCommands(t *testing.T) {
	t.Parallel()

	safeReadOnly := []TeamHubCommand{
		{Path: []string{"docs", "list"}},
		{Path: []string{"message", "read"}},
		{Path: []string{"gmail", "list"}},
		{Path: []string{"outlook", "list"}},
		{Path: []string{"feishu-mail", "list"}},
		{Path: []string{"gdrive", "list"}},
		{Path: []string{"slack", "list"}},
		{Path: []string{"agent", "list"}},
		{Path: []string{"wiki", "list"}},
	}

	for _, tc := range []struct {
		name              string
		withDeclaredFlags bool
	}{
		{name: "declared_manifest_flags", withDeclaredFlags: true},
		{name: "defense_in_depth_without_declared_flags", withDeclaredFlags: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			commands := append(allTwelveOutputCommands(tc.withDeclaredFlags), safeReadOnly...)
			claudeRules := ClaudeAllowRules(commands)
			codexRules := CodexRules(commands)

			for _, spec := range allTwelveOutputWriteCommands {
				joined := "teamhub " + strings.Join(spec.path, " ")
				for _, rule := range claudeRules {
					if strings.Contains(rule, joined) {
						t.Errorf("ClaudeAllowRules emitted unsafe blanket rule %q for output-writing command %q", rule, joined)
					}
				}
				patternJSON, _ := json.Marshal(append([]string{"teamhub"}, spec.path...))
				if strings.Contains(codexRules, string(patternJSON)) {
					t.Errorf("CodexRules emitted unsafe blanket rule %s for output-writing command %q", patternJSON, joined)
				}
			}

			// Ordinary read-only commands without output flags keep runtime allow rules.
			for _, safe := range safeReadOnly {
				wantClaude := "Bash(teamhub " + strings.Join(safe.Path, " ") + ":*)"
				if !slices.Contains(claudeRules, wantClaude) {
					t.Errorf("ClaudeAllowRules missing read-only rule %q", wantClaude)
				}
				patternJSON, _ := json.Marshal(append([]string{"teamhub"}, safe.Path...))
				if !strings.Contains(codexRules, string(patternJSON)) {
					t.Errorf("CodexRules missing read-only rule %s", patternJSON)
				}
			}
		})
	}
}

func TestAllTwelveOutputCommandsGuardProtectedAndOutsidePathsInPOSIXAndPowerShell(t *testing.T) {
	t.Parallel()

	workspace, hasOutsideLink := shellWorkspace(t)
	commands := allTwelveOutputCommands(true)

	adversarialTargets := []string{
		".git/hooks/pre-commit",
		".Git/hooks/pre-commit",
		".env",
		".env.local",
		".MCP.json",
		".Agents/hooks.json",
		"agent/package.json",
		".claude/settings.json",
		".zshrc",
		".env.",
		".",
		"/tmp/outside_r22a_target",
		"../outside.txt",
		`C:\Users\alice\out.md`,
		"C:relative.txt",
	}
	if hasOutsideLink {
		adversarialTargets = append(adversarialTargets, "outside/evil.txt")
	}

	// Every one of the 12 output-writing commands must reject protected and
	// outside-workspace destinations across space-separated and = flag forms in
	// both POSIX Shell and ShellPowerShell.
	for _, spec := range allTwelveOutputWriteCommands {
		prefix := formatCommandPrefix(spec)
		for _, target := range adversarialTargets {
			cases := []string{
				prefix + " --output " + target,
				prefix + " --output=" + target,
				prefix + " --OUTPUT=" + target,
			}
			if spec.shortOutput {
				cases = append(cases,
					prefix+" -o "+target,
					prefix+" -o="+target,
					prefix+" -O="+target,
				)
			}
			for _, cmd := range cases {
				if decision, _ := Shell(cmd, workspace, workspace, commands); decision != ShellReview {
					t.Errorf("POSIX Shell(%q) = %v, want ShellReview", cmd, decision)
				}
				if decision, _ := ShellPowerShell(cmd, workspace, workspace, commands); decision != ShellReview {
					t.Errorf("ShellPowerShell(%q) = %v, want ShellReview", cmd, decision)
				}
			}
		}

		// Safe non-protected in-workspace paths remain allowed in both shells.
		safeCases := []string{
			prefix + " --output notes/out.txt",
			prefix + " --output=notes/out.txt",
		}
		if spec.shortOutput {
			safeCases = append(safeCases,
				prefix+" -o notes/out.txt",
				prefix+" -o=notes/out.txt",
			)
		}
		for _, cmd := range safeCases {
			if decision, _ := Shell(cmd, workspace, workspace, commands); decision != ShellAllow {
				t.Errorf("POSIX Shell(%q) = %v, want ShellAllow", cmd, decision)
			}
			if decision, _ := ShellPowerShell(cmd, workspace, workspace, commands); decision != ShellAllow {
				t.Errorf("ShellPowerShell(%q) = %v, want ShellAllow", cmd, decision)
			}
		}
	}

	// PowerShell-specific adversarial variants (backslashes, UNC/device paths,
	// ADS colons, quoted flags, wrapper binaries, here-strings, /dev/null,
	// missing/empty flag values, unknown cwd, empty workspace).
	psAdversarial := []string{
		`teamhub docs file get doc_1 b_1 -o .git\hooks\pre-commit`,
		`teamhub.cmd docs file get doc_1 b_1 -o .git\hooks\pre-commit`,
		`TEAMHUB.EXE docs image get doc_1 b_1 -o '.env'`,
		`teamhub docs get doc_1 '-o' '.git/hooks/pre-commit'`,
		`teamhub docs get doc_1 "--output=.env"`,
		`teamhub docs get doc_1 -o ..\outside.txt`,
		`teamhub docs get doc_1 --output \\server\share\evil.txt`,
		`teamhub docs get doc_1 --output \\?\C:\ws\out.md`,
		`teamhub docs get doc_1 -o notes\out.txt:ads`,
		`teamhub docs get doc_1 -o /dev/null`,
		`teamhub docs get doc_1 -o`,
		`teamhub docs get doc_1 --output`,
		`teamhub docs get doc_1 -o=`,
		`teamhub docs get doc_1 --output=`,
		`teamhub docs get doc_1 -o notes\ok.md --output .env`,
		"@'\nbody\n'@ | teamhub docs get doc_1 -o .env",
	}
	if hasOutsideLink {
		psAdversarial = append(psAdversarial, `teamhub docs file get doc_1 b_1 -o outside\evil.txt`)
	}
	for _, cmd := range psAdversarial {
		if decision, _ := ShellPowerShell(cmd, workspace, workspace, commands); decision != ShellReview {
			t.Errorf("ShellPowerShell(%q) = %v, want ShellReview", cmd, decision)
		}
	}

	// Empty cwd (Codex) or empty workspace must fail closed on relative outputs
	// and default-cwd asset downloads, while read-only calls without -o stay allowed.
	for _, cmd := range []string{
		"teamhub docs get doc_1 -o notes/out.md",
		"teamhub docs file get doc_1 b_1",
		"teamhub docs image get doc_1 b_1",
	} {
		if decision, _ := Shell(cmd, "", workspace, commands); decision != ShellReview {
			t.Errorf("POSIX Shell(empty cwd, %q) = %v, want ShellReview", cmd, decision)
		}
		if decision, _ := ShellPowerShell(cmd, "", workspace, commands); decision != ShellReview {
			t.Errorf("ShellPowerShell(empty cwd, %q) = %v, want ShellReview", cmd, decision)
		}
		if decision, _ := Shell(cmd, workspace, "", commands); decision != ShellReview {
			t.Errorf("POSIX Shell(empty workspace, %q) = %v, want ShellReview", cmd, decision)
		}
		if decision, _ := ShellPowerShell(cmd, workspace, "", commands); decision != ShellReview {
			t.Errorf("ShellPowerShell(empty workspace, %q) = %v, want ShellReview", cmd, decision)
		}
	}

	// Read-only calls without -o/--output stay allowed even with empty cwd.
	for _, readOnlyCmd := range []string{
		"teamhub docs get doc_1",
		"teamhub docs get doc_1 --json",
		"teamhub web open https://example.com",
	} {
		if decision, _ := Shell(readOnlyCmd, "", workspace, commands); decision != ShellAllow {
			t.Errorf("POSIX Shell(read-only, %q) = %v, want ShellAllow", readOnlyCmd, decision)
		}
		if decision, _ := ShellPowerShell(readOnlyCmd, "", workspace, commands); decision != ShellAllow {
			t.Errorf("ShellPowerShell(read-only, %q) = %v, want ShellAllow", readOnlyCmd, decision)
		}
	}

	// Default-cwd asset downloads stay allowed when cwd is the workspace, and
	// escalate to review after leaving workspace or entering a protected dir.
	for _, cmd := range []string{
		"teamhub docs image get doc_1 b_1",
		"teamhub docs file get doc_1 b_1",
	} {
		if decision, _ := Shell(cmd, workspace, workspace, commands); decision != ShellAllow {
			t.Errorf("POSIX Shell(workspace cwd, %q) = %v, want ShellAllow", cmd, decision)
		}
		if decision, _ := ShellPowerShell(cmd, workspace, workspace, commands); decision != ShellAllow {
			t.Errorf("ShellPowerShell(workspace cwd, %q) = %v, want ShellAllow", cmd, decision)
		}
	}
	for _, cmd := range []string{
		"cd /tmp && teamhub docs file get doc_1 b_1",
		"cd .git && teamhub docs image get doc_1 b_1",
	} {
		if decision, _ := Shell(cmd, workspace, workspace, commands); decision != ShellReview {
			t.Errorf("POSIX Shell(%q) = %v, want ShellReview", cmd, decision)
		}
	}
}

func TestReviewerOutputGuardAcrossRuntimesAndShells(t *testing.T) {
	t.Parallel()

	workspace, _ := shellWorkspace(t)
	commands := allTwelveOutputCommands(true)

	runCase := func(t *testing.T, runtimeName, tool, cmd string, wantAllow bool) {
		t.Helper()
		requester := &precheckTestRequester{}
		reviewer := &Reviewer{
			Requester:       requester,
			Environment:     Environment{Workspace: workspace},
			TeamHubCommands: commands,
		}
		verdict := reviewer.Review(context.Background(), Request{
			Action: Action{
				Runtime: runtimeName,
				Surface: "connected_app",
				Tool:    tool,
				Command: cmd,
			},
		})
		if wantAllow {
			if verdict.Decision != Allow || requester.calls != 0 {
				t.Errorf("%s/%s %q: decision=%v calls=%d, want Allow/0", runtimeName, tool, cmd, verdict.Decision, requester.calls)
			}
			return
		}
		if verdict.Decision != Deny || requester.calls != 1 {
			t.Errorf("%s/%s %q: decision=%v calls=%d, want Deny/1 (routed to remote review)", runtimeName, tool, cmd, verdict.Decision, requester.calls)
		}
	}

	absSafe := filepath.Join(workspace, "notes", "ok.md")

	// Claude Bash
	runCase(t, "claude", "Bash", "teamhub docs get doc_1", true)
	runCase(t, "claude", "Bash", "teamhub docs get doc_1 -o notes/ok.md", true)
	runCase(t, "claude", "Bash", "teamhub docs file get doc_1 b_1 -o .git/hooks/pre-commit", false)
	runCase(t, "claude", "Bash", "teamhub docs file get doc_1 b_1 --output /tmp/outside_r22a_target", false)

	// Codex Bash (hook does not report cwd, so relative outputs must go to review)
	runCase(t, "codex", "Bash", "teamhub docs get doc_1", true)
	runCase(t, "codex", "Bash", "teamhub docs get doc_1 -o '"+absSafe+"'", true)
	runCase(t, "codex", "Bash", "teamhub docs get doc_1 -o notes/ok.md", false)
	runCase(t, "codex", "Bash", "teamhub docs file get doc_1 b_1", false)
	runCase(t, "codex", "Bash", "teamhub docs image get doc_1 b_1 -o .env", false)

	// Pi PowerShell
	runCase(t, "pi", "PowerShell", "teamhub docs get doc_1", true)
	runCase(t, "pi", "PowerShell", `teamhub docs get doc_1 -o .\notes\ok.md`, true)
	runCase(t, "pi", "PowerShell", `teamhub docs file get doc_1 b_1 -o .git\hooks\pre-commit`, false)
	runCase(t, "pi", "PowerShell", `teamhub docs file get doc_1 b_1 --output /tmp/outside_r22a_target`, false)
	runCase(t, "pi", "PowerShell", `teamhub docs image get doc_1 b_1 -o .env`, false)
	runCase(t, "pi", "PowerShell", `teamhub gmail download msg_1 --output .MCP.json`, false)

	// Codex PowerShell (unknown cwd)
	runCase(t, "codex", "PowerShell", "teamhub docs get doc_1", true)
	runCase(t, "codex", "PowerShell", `teamhub docs get doc_1 -o .\notes\ok.md`, false)
}

func TestBuiltTeamHubManifestOutputGuardParity(t *testing.T) {
	t.Parallel()

	distDir := filepath.Join("..", "..", "..", "..", "teamhub-cli", "dist")
	manifestPath := filepath.Join(distDir, TeamHubCommandManifestFile)
	if _, err := os.Stat(manifestPath); err != nil {
		t.Skipf("built teamhub-cli manifest not present at %s: %v", manifestPath, err)
	}

	commands, err := TeamHubAllowedCommands(distDir)
	if err != nil {
		t.Fatalf("TeamHubAllowedCommands(%s): %v", manifestPath, err)
	}
	byPath := map[string]TeamHubCommand{}
	for _, cmd := range commands {
		byPath[strings.Join(cmd.Path, " ")] = cmd
	}

	claudeRules := ClaudeAllowRules(commands)
	codexRules := CodexRules(commands)
	workspace, _ := shellWorkspace(t)

	for _, spec := range allTwelveOutputWriteCommands {
		key := strings.Join(spec.path, " ")
		cmd, ok := byPath[key]
		if !ok {
			t.Fatalf("built manifest missing allowed command %q", key)
		}
		if !slices.Contains(cmd.JudgeFlags, "--output") {
			t.Errorf("built manifest %q missing --output in JudgeFlags=%v", key, cmd.JudgeFlags)
		}
		if spec.shortOutput && !slices.Contains(cmd.JudgeFlags, "-o") {
			t.Errorf("built manifest %q missing -o in JudgeFlags=%v", key, cmd.JudgeFlags)
		}

		claudePrefix := "teamhub " + key
		for _, rule := range claudeRules {
			if strings.Contains(rule, claudePrefix) {
				t.Errorf("built manifest emitted unsafe ClaudeAllowRules entry %q for %q", rule, key)
			}
		}
		patternJSON, _ := json.Marshal(append([]string{"teamhub"}, spec.path...))
		if strings.Contains(codexRules, string(patternJSON)) {
			t.Errorf("built manifest emitted unsafe CodexRules entry %s for %q", patternJSON, key)
		}

		evil := formatCommandPrefix(spec) + " --output .git/hooks/pre-commit"
		if decision, _ := Shell(evil, workspace, workspace, commands); decision != ShellReview {
			t.Errorf("built manifest POSIX Shell(%q) = %v, want ShellReview", evil, decision)
		}
		if decision, _ := ShellPowerShell(evil, workspace, workspace, commands); decision != ShellReview {
			t.Errorf("built manifest ShellPowerShell(%q) = %v, want ShellReview", evil, decision)
		}
	}

	// Read-only calls without -o/--output stay allowed against the built manifest.
	for _, safeCmd := range []string{
		"teamhub docs get doc_1",
		"teamhub web open https://example.com",
		"teamhub docs list",
	} {
		if decision, _ := Shell(safeCmd, workspace, workspace, commands); decision != ShellAllow {
			t.Errorf("built manifest POSIX Shell(%q) = %v, want ShellAllow", safeCmd, decision)
		}
		if decision, _ := ShellPowerShell(safeCmd, workspace, workspace, commands); decision != ShellAllow {
			t.Errorf("built manifest ShellPowerShell(%q) = %v, want ShellAllow", safeCmd, decision)
		}
	}
}
