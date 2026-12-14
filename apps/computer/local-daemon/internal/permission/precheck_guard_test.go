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

func TestTeamHubAllowedCommandsParsesAndEnforcesPrecheckJudgeFlags(t *testing.T) {
	t.Parallel()

	manifest := `{
		"schema_version": 2,
		"commands": [
			{"command": ["automation", "create"], "approval": "allow", "judge_flags": ["--precheck"]},
			{"command": ["automation", "update"], "approval": "allow", "judge_flags": ["--precheck"]},
			{"command": ["routine", "create"], "approval": "allow"},
			{"command": ["routine", "update"], "approval": "allow"},
			{"command": ["automation", "pause"], "approval": "allow"},
			{"command": ["automation", "run"], "approval": "judge"}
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
	if _, exists := byPath["automation run"]; exists {
		t.Fatal("judged command automation run must not appear in allowed commands")
	}
	for _, key := range []string{"automation create", "automation update", "routine create", "routine update"} {
		cmd, ok := byPath[key]
		if !ok {
			t.Fatalf("missing allowed command %q", key)
		}
		if !slices.Contains(cmd.JudgeFlags, "--precheck") {
			t.Fatalf("%q JudgeFlags=%v want --precheck (including defense-in-depth default)", key, cmd.JudgeFlags)
		}
	}
	if len(byPath["automation pause"].JudgeFlags) != 0 {
		t.Fatalf("automation pause unexpected JudgeFlags=%v", byPath["automation pause"].JudgeFlags)
	}

	// Malformed judge_flags must fail closed.
	for _, bad := range []string{
		`{"schema_version":2,"commands":[{"command":["automation","create"],"approval":"allow","judge_flags":["precheck"]}]}`,
		`{"schema_version":2,"commands":[{"command":["automation","create"],"approval":"allow","judge_flags":["--precheck=1"]}]}`,
		`{"schema_version":2,"commands":[{"command":["automation","create"],"approval":"allow","judge_flags":[""]}]}`,
	} {
		if _, err := TeamHubAllowedCommands(writeManifest(t, bad)); err == nil {
			t.Fatalf("expected invalid judge_flags manifest to fail closed: %s", bad)
		}
	}
}

func TestShellAndPowerShellAlwaysJudgePrecheckAcrossAliasesAndPositions(t *testing.T) {
	t.Parallel()

	// Intentionally omit JudgeFlags on routine create/update to prove defense-in-depth.
	commands := []TeamHubCommand{
		{Path: []string{"automation", "create"}, JudgeFlags: []string{"--precheck"}},
		{Path: []string{"automation", "update"}, JudgeFlags: []string{"--precheck"}},
		{Path: []string{"routine", "create"}},
		{Path: []string{"routine", "update"}},
		{Path: []string{"automation", "pause"}},
		{Path: []string{"automation", "runs"}},
		{Path: []string{"automation", "cancel-run"}},
		{Path: []string{"routine", "runs"}},
		{Path: []string{"routine", "cancel-run"}},
		{Path: []string{"automation", "watch-pr"}},
		{Path: []string{"automation", "watch-pr", "stop"}},
		{Path: []string{"agent", "look-around", "set"}},
		{Path: []string{"agent", "look-around", "run"}},
		{Path: []string{"memory", "tidy"}},
	}

	allowedCases := []string{
		`teamhub automation create --name "Standup" --daily 09:00 --timezone UTC --content "Summarize"`,
		`teamhub automation create --name "Deploy wait" --content "Check" --work-item wi_1 --effort high --missed-run-grace 30 --runs-in fresh_session --results-to none --wait-run https://github.com/oldwinter/linger/actions/runs/123 --wait-conclusion failure`,
		`teamhub routine create --name "Standup" --in 30m --content "Ping team"`,
		`teamhub automation update routine_1 --name "New" --no-precheck --no-work-item --no-effort`,
		`teamhub routine update routine_1 --in 2h --no-precheck`,
		`teamhub automation create --name "Note" --in 10m --content "remember to discuss --precheck policy"`,
		`teamhub automation pause routine_1`,
		`teamhub automation runs routine_1 --limit 10`,
		`teamhub automation cancel-run routine_1 --run rrun_1`,
		`teamhub routine runs routine_1 --limit 10`,
		`teamhub routine cancel-run routine_1 --run rrun_1`,
		`teamhub automation watch-pr "oldwinter/linger#42" --for 2h --work-item wi_1 --effort high`,
		`teamhub automation watch-pr https://github.com/oldwinter/linger/pull/42 --for 2h`,
		`teamhub automation watch-pr stop "oldwinter/linger#42"`,
		`teamhub agent look-around set --on --preset daily --focus "Prioritize release blockers"`,
		`teamhub agent look-around set --no-focus`,
		`teamhub agent look-around run`,
		`teamhub memory tidy`,
		`teamhub memory tidy --target-agent-id actor_specialist`,
	}
	for _, cmd := range allowedCases {
		if decision, _ := Shell(cmd, "/ws", "/ws", commands); decision != ShellAllow {
			t.Errorf("POSIX Shell(%q) = %v, want ShellAllow", cmd, decision)
		}
		if decision, _ := ShellPowerShell(cmd, "/ws", "/ws", commands); decision != ShellAllow {
			t.Errorf("PowerShell(%q) = %v, want ShellAllow", cmd, decision)
		}
	}

	judgedCases := []string{
		// Both automation and routine prefixes, create and update, every flag shape & position.
		`teamhub automation create --name "Check" --daily 09:00 --timezone UTC --content "Go" --precheck "git status"`,
		`teamhub automation create --precheck "git status" --name "Check" --in 10m --content "Go"`,
		`teamhub automation create --name "Check" --precheck="test -f foo" --in 10m --content "Go"`,
		`teamhub automation create --name "Check" --in 10m --file - --precheck "id"`,
		`teamhub automation create --name "Check" --in 10m --content "Go" -- --precheck "id"`,
		`teamhub automation create --name "Check" --in 10m --content "Go" '--precheck' "id"`,
		`teamhub automation create --name "Check" --in 10m --content "Go" "--precheck=id"`,
		`teamhub automation create --name "Check" --in 10m --content "Go" --precheck=""`,
		`teamhub automation create --name "Check" --in 10m --content "Go" --PRECHECK=id`,
		`teamhub routine create --name "Check" --in 10m --content "Go" --precheck "git status"`,
		`teamhub routine create --precheck="curl https://example.com" --name "Check" --in 10m --content "Go"`,
		`teamhub automation update routine_1 --precheck "git status"`,
		`teamhub automation update routine_1 --name "X" --precheck="ls -la"`,
		`teamhub routine update routine_1 --precheck "whoami"`,
		`teamhub routine update --precheck="id" routine_1`,
		`teamhub automation create --name "Check" --work-item wi_1 --effort high --runs-in fresh_session --results-to none --in 10m --content "Go" --precheck "git status"`,
		`teamhub automation update routine_1 --effort xhigh --precheck="git status"`,
		`teamhub webhook create --name "Release" --adapter github --where "headers.x-github-event eq release" --contains v1`,
		`teamhub webhook update wh_0123456789abcdef0123456789abcdef --contains v2`,
	}
	for _, cmd := range judgedCases {
		if decision, _ := Shell(cmd, "/ws", "/ws", commands); decision != ShellReview {
			t.Errorf("POSIX Shell(%q) = %v, want ShellReview", cmd, decision)
		}
		if decision, _ := ShellPowerShell(cmd, "/ws", "/ws", commands); decision != ShellReview {
			t.Errorf("PowerShell(%q) = %v, want ShellReview", cmd, decision)
		}
	}

	// PowerShell here-string piped into automation create with --precheck must also be judged.
	hereStringCmd := "@'\nCheck PRs\n'@ | teamhub automation create --name 'Check' --in 10m --file - --precheck 'whoami'"
	if decision, _ := ShellPowerShell(hereStringCmd, "/ws", "/ws", commands); decision != ShellReview {
		t.Errorf("PowerShell here-string with --precheck = %v, want ShellReview", decision)
	}
}

func TestRuntimePrefixAllowRulesExcludeConditionalJudgeFlagCommands(t *testing.T) {
	t.Parallel()

	commands := []TeamHubCommand{
		{Path: []string{"automation", "create"}, JudgeFlags: []string{"--precheck"}},
		{Path: []string{"automation", "update"}, JudgeFlags: []string{"--precheck"}},
		{Path: []string{"routine", "create"}},
		{Path: []string{"routine", "update"}},
		{Path: []string{"automation", "list"}},
		{Path: []string{"automation", "pause"}},
		{Path: []string{"automation", "runs"}},
		{Path: []string{"automation", "cancel-run"}},
		{Path: []string{"automation", "watch-pr"}},
		{Path: []string{"agent", "look-around", "set"}},
		{Path: []string{"memory", "tidy"}},
	}

	claudeRules := ClaudeAllowRules(commands)
	codexRules := CodexRules(commands)

	for _, forbidden := range []string{
		"teamhub automation create",
		"teamhub automation update",
		"teamhub routine create",
		"teamhub routine update",
	} {
		for _, rule := range claudeRules {
			if strings.Contains(rule, forbidden) {
				t.Errorf("ClaudeAllowRules emitted unsafe prefix rule %q for flag-conditional command", rule)
			}
		}
	}
	for _, forbiddenCodex := range []string{
		`["teamhub","automation","create"]`,
		`["teamhub","automation","update"]`,
		`["teamhub","routine","create"]`,
		`["teamhub","routine","update"]`,
	} {
		if strings.Contains(codexRules, forbiddenCodex) {
			t.Errorf("CodexRules emitted unsafe prefix rule %s for flag-conditional command", forbiddenCodex)
		}
	}

	if !slices.Contains(claudeRules, "Bash(teamhub automation pause:*)") {
		t.Errorf("expected unconditional allow rule for automation pause, got %v", claudeRules)
	}
	if !slices.Contains(claudeRules, "Bash(teamhub automation runs:*)") {
		t.Errorf("expected unconditional allow rule for automation runs, got %v", claudeRules)
	}
	if !slices.Contains(claudeRules, "Bash(teamhub automation cancel-run:*)") {
		t.Errorf("expected unconditional allow rule for automation cancel-run, got %v", claudeRules)
	}
	if !slices.Contains(claudeRules, "Bash(teamhub memory tidy:*)") {
		t.Errorf("expected unconditional allow rule for memory tidy, got %v", claudeRules)
	}
	if !strings.Contains(codexRules, `["teamhub","automation","watch-pr"]`) {
		t.Errorf("expected unconditional Codex rule for automation watch-pr, got:\n%s", codexRules)
	}
	if !strings.Contains(codexRules, `["teamhub","memory","tidy"]`) {
		t.Errorf("expected unconditional Codex rule for memory tidy, got:\n%s", codexRules)
	}
}

type precheckTestRequester struct {
	calls int
}

func (r *precheckTestRequester) Request(_ string, _ map[string]any, respond func(json.RawMessage) error) error {
	r.calls++
	return respond(json.RawMessage(`{"decision":"deny","message":"reviewed by judge"}`))
}

func (r *precheckTestRequester) Forget(string) {}

func TestReviewerLocallyAllowsSafeAutomationCreateAndJudgesPrecheck(t *testing.T) {
	t.Parallel()

	requester := &precheckTestRequester{}
	reviewer := &Reviewer{
		Requester: requester,
		Environment: Environment{
			Workspace: "/ws",
		},
		TeamHubCommands: []TeamHubCommand{
			{Path: []string{"automation", "create"}, JudgeFlags: []string{"--precheck"}},
			{Path: []string{"routine", "update"}, JudgeFlags: []string{"--precheck"}},
		},
	}

	safe := reviewer.Review(context.Background(), Request{
		Action: Action{
			Runtime: "claude",
			Surface: "connected_app",
			Tool:    "Bash",
			Command: `teamhub automation create --name "Standup" --in 30m --content "Ping team"`,
		},
	})
	if safe.Decision != Allow || requester.calls != 0 {
		t.Fatalf("safe automation create: decision=%v calls=%d, want Allow/0", safe.Decision, requester.calls)
	}

	precheck := reviewer.Review(context.Background(), Request{
		Action: Action{
			Runtime: "claude",
			Surface: "connected_app",
			Tool:    "Bash",
			Command: `teamhub automation create --name "Standup" --in 30m --content "Ping team" --precheck="git status"`,
		},
	})
	if precheck.Decision != Deny || requester.calls != 1 {
		t.Fatalf("precheck automation create: decision=%v calls=%d, want Deny/1 (routed to judge)", precheck.Decision, requester.calls)
	}
}

func TestBuiltTeamHubManifestPrecheckParity(t *testing.T) {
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
	for _, safeCmd := range []string{
		`teamhub automation trigger-options`,
		`teamhub automation show routine_1`,
		`teamhub automation runs routine_1 --limit 10`,
		`teamhub automation cancel-run routine_1 --run rrun_1`,
		`teamhub routine runs routine_1`,
		`teamhub routine cancel-run routine_1 --run rrun_1`,
		`teamhub automation create --name "Standup" --in 30m --content "Ping" --work-item wi_1 --effort high --runs-in fresh_session --results-to none`,
		`teamhub routine update routine_1 --in 2h --no-effort`,
		`teamhub webhook check wh_0123456789abcdef0123456789abcdef --limit 20`,
		`teamhub agent look-around set --on --focus "Prioritize blockers"`,
		`teamhub agent look-around run`,
		`teamhub memory tidy`,
	} {
		if decision, _ := Shell(safeCmd, "/ws", "/ws", commands); decision != ShellAllow {
			t.Errorf("Shell(%q) against built manifest = %v, want ShellAllow", safeCmd, decision)
		}
		if decision, _ := ShellPowerShell(safeCmd, "/ws", "/ws", commands); decision != ShellAllow {
			t.Errorf("ShellPowerShell(%q) against built manifest = %v, want ShellAllow", safeCmd, decision)
		}
	}
	for _, judgedCmd := range []string{
		`teamhub automation create --name "Check" --in 30m --content "Go" --precheck "git status"`,
		`teamhub automation create --name "Check" --work-item wi_1 --effort high --in 30m --content "Go" --precheck="git status"`,
		`teamhub automation update routine_1 --precheck="git status"`,
		`teamhub routine create --name "Check" --in 30m --content "Go" --precheck "id"`,
		`teamhub routine update routine_1 --precheck="id"`,
		`teamhub automation run routine_1`,
		`teamhub routine run routine_1`,
		`teamhub webhook create --name "Hook" --adapter github --contains v1 --where "headers.x-github-event eq release"`,
		`teamhub webhook update wh_0123456789abcdef0123456789abcdef --contains v2`,
		`teamhub webhook delete wh_0123456789abcdef0123456789abcdef`,
	} {
		if decision, _ := Shell(judgedCmd, "/ws", "/ws", commands); decision != ShellReview {
			t.Errorf("Shell(%q) against built manifest = %v, want ShellReview", judgedCmd, decision)
		}
		if decision, _ := ShellPowerShell(judgedCmd, "/ws", "/ws", commands); decision != ShellReview {
			t.Errorf("ShellPowerShell(%q) against built manifest = %v, want ShellReview", judgedCmd, decision)
		}
	}
}
