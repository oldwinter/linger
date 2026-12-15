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
	for _, key := range []string{"automation create", "automation update", "routine create", "routine update", "automation pause"} {
		cmd, ok := byPath[key]
		if !ok {
			t.Fatalf("missing allowed command %q", key)
		}
		if !slices.Contains(cmd.JudgeFlags, "--precheck") {
			t.Fatalf("%q JudgeFlags=%v want --precheck (including global precheck guard)", key, cmd.JudgeFlags)
		}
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
		`teamhub automation create --name "PR Watcher" --on 'github.ci_failed in=oldwinter/linger' --on 'github.pr_opened in=oldwinter/linger from=me' --content "Triage"`,
		`teamhub automation update routine_1 --on "github.comment in=oldwinter/linger contains='help me'"`,
		`teamhub routine create --name "Webhook Listener" --on 'webhook.call webhook_id=wh_opaque_1234' --content "Handle"`,
		`teamhub automation create --name "Deploy wait" --content "Check" --work-item wi_1 --effort high --missed-run-grace 30 --runs-in fresh_session --results-to none --wait-run https://github.com/oldwinter/linger/actions/runs/123 --wait-conclusion failure`,
		`teamhub automation create --name "Monthly" --rrule "FREQ=DAILY" --timezone UTC --results-to room --content "Summarize"`,
		`teamhub automation create --name "Slack Watch" --on 'slack.reaction in=ops on=mine' --results-to=thread --content "Check reaction"`,
		`teamhub automation update routine_1 --results-to none`,
		`teamhub routine update routine_1 --results-to=room`,
		`teamhub automation create --name "Discuss" --in 10m --content "remember to review --results-to channel:C123 policy"`,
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
	// Semicolon-delimited RRULE expressions stay allowed in POSIX quoted arguments (PowerShell conservatively reviews cmd.exe metacharacters).
	if decision, _ := Shell(`teamhub automation create --name "Monthly" --rrule "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0" --timezone UTC --results-to room --content "Summarize"`, "/ws", "/ws", commands); decision != ShellAllow {
		t.Errorf("POSIX Shell RRULE with semicolons = %v, want ShellAllow", decision)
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
		`teamhub automation create --name "PR Watcher" --on 'github.ci_failed in=oldwinter/linger' --content "Triage" --precheck "git status"`,
		`teamhub automation create --precheck="id" --name "PR Watcher" --on 'webhook.call webhook_id=wh_opaque_1234' --content "Handle"`,
		`teamhub routine update routine_1 --on 'github.labeled label=bug' --precheck "whoami"`,
		`teamhub automation update routine_1 --effort xhigh --precheck="git status"`,
		// P2-11: Global precheck guard MUST judge --precheck on EVERY automation/routine/memory/look-around subcommand.
		`teamhub automation cancel-run routine_1 --run rrun_1 --precheck=sample`,
		`teamhub automation runs routine_1 --precheck=sample`,
		`teamhub automation pause routine_1 --precheck "id"`,
		`teamhub automation watch-pr "oldwinter/linger#42" --precheck=sample`,
		`teamhub routine runs routine_1 --precheck=sample`,
		`teamhub routine cancel-run routine_1 --run rrun_1 --precheck="id"`,
		`teamhub memory tidy --precheck=sample`,
		`teamhub agent look-around set --on --precheck=sample`,
		`teamhub webhook create --name "Release" --adapter github --where "headers.x-github-event eq release" --contains v1`,
		`teamhub webhook update wh_0123456789abcdef0123456789abcdef --contains v2`,
		// External cross-channel --results-to MUST escalate to ShellReview ("judge") across all forms, quotes, aliases, and positions.
		`teamhub automation create --name "Report" --daily 09:00 --timezone UTC --content "Go" --results-to channel:ext_chan_1`,
		`teamhub automation create --results-to channel:ext_chan_1 --name "Report" --in 10m --content "Go"`,
		`teamhub automation create --name "Report" --in 10m --content "Go" --results-to=channel:ext_chan_1`,
		`teamhub automation create --name "Report" --in 10m --content "Go" --results-to="channel:ext_chan_1"`,
		`teamhub automation create --name "Report" --in 10m --content "Go" '--results-to' "channel:ext_chan_1"`,
		`teamhub automation create --name "Report" --in 10m --content "Go" "--results-to=channel:ext_chan_1"`,
		`teamhub automation create --name "Report" --in 10m --content "Go" --results-to linear:ENG-42`,
		`teamhub automation create --name "Report" --in 10m --content "Go" --results-to=linear:ENG-42`,
		`teamhub automation create --name "Report" --in 10m --content "Go" --RESULTS-TO=LINEAR:ENG-42`,
		`teamhub automation create --name "Report" --in 10m --content "Go" -- --results-to channel:ext_chan_1`,
		`teamhub automation create --name "Report" --in 10m --content "Go" --results-to room --results-to channel:ext_chan_1`,
		`teamhub automation create --name "Report" --in 10m --content "Go" --results-to=""`,
		`teamhub automation create --name "Report" --in 10m --content "Go" --results-to`,
		`teamhub routine create --name "Report" --rrule "FREQ=DAILY;BYHOUR=9;BYMINUTE=0" --timezone UTC --content "Go" --results-to channel:ext_chan_1`,
		`teamhub routine create --results-to=linear:ENG-42 --name "Report" --in 10m --content "Go"`,
		`teamhub automation update routine_1 --results-to channel:ext_chan_1`,
		`teamhub automation update routine_1 --results-to=linear:ENG-42`,
		`teamhub routine update routine_1 --results-to "channel:ext_chan_1"`,
		`teamhub routine update --results-to="linear:ENG-42" routine_1`,
		`teamhub automation create --name "Report" --in 10m --content "Go" --results-to-target ext_chan_1`,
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
	// PowerShell here-string piped into automation create with external --results-to must also be judged.
	hereStringExternal := "@'\nPost digest\n'@ | teamhub automation create --name 'Digest' --in 10m --file - --results-to 'channel:ext_chan_1'"
	if decision, _ := ShellPowerShell(hereStringExternal, "/ws", "/ws", commands); decision != ShellReview {
		t.Errorf("PowerShell here-string with external --results-to = %v, want ShellReview", decision)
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
		{Path: []string{"message", "read"}},
	}

	claudeRules := ClaudeAllowRules(commands)
	codexRules := CodexRules(commands)

	for _, forbidden := range []string{
		"teamhub automation create",
		"teamhub automation update",
		"teamhub routine create",
		"teamhub routine update",
		"teamhub automation pause",
		"teamhub automation runs",
		"teamhub automation cancel-run",
		"teamhub automation watch-pr",
		"teamhub agent look-around set",
		"teamhub memory tidy",
	} {
		for _, rule := range claudeRules {
			if strings.Contains(rule, forbidden) {
				t.Errorf("ClaudeAllowRules emitted unsafe prefix rule %q for precheck-guarded command", rule)
			}
		}
	}
	for _, forbiddenCodex := range []string{
		`["teamhub","automation","create"]`,
		`["teamhub","automation","update"]`,
		`["teamhub","routine","create"]`,
		`["teamhub","routine","update"]`,
		`["teamhub","automation","pause"]`,
		`["teamhub","automation","runs"]`,
		`["teamhub","automation","cancel-run"]`,
		`["teamhub","automation","watch-pr"]`,
		`["teamhub","agent","look-around","set"]`,
		`["teamhub","memory","tidy"]`,
	} {
		if strings.Contains(codexRules, forbiddenCodex) {
			t.Errorf("CodexRules emitted unsafe prefix rule %s for precheck-guarded command", forbiddenCodex)
		}
	}

	// Non-precheck-guarded read commands still receive unconditional prefix allow rules.
	if !slices.Contains(claudeRules, "Bash(teamhub message read:*)") {
		t.Errorf("expected unconditional allow rule for message read, got %v", claudeRules)
	}
	if !strings.Contains(codexRules, `["teamhub","message","read"]`) {
		t.Errorf("expected unconditional Codex rule for message read, got:\n%s", codexRules)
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

	for idx, tc := range []struct {
		runtime string
		command string
	}{
		{runtime: "claude", command: `teamhub automation create --name "Digest" --in 30m --content "Post" --results-to channel:ext_chan_1`},
		{runtime: "codex", command: `teamhub automation create --name "Digest" --in 30m --content "Post" --results-to=linear:ENG-42`},
		{runtime: "claude", command: `teamhub routine update routine_1 --results-to="channel:ext_chan_1"`},
		{runtime: "codex", command: `teamhub routine update routine_1 --results-to linear:ENG-42`},
	} {
		decision := reviewer.Review(context.Background(), Request{
			Action: Action{
				Runtime: tc.runtime,
				Surface: "connected_app",
				Tool:    "Bash",
				Command: tc.command,
			},
		})
		wantCalls := 2 + idx
		if decision.Decision != Deny || requester.calls != wantCalls {
			t.Fatalf("external results-to (%s %q): decision=%v calls=%d, want Deny/%d (routed to judge)", tc.runtime, tc.command, decision.Decision, requester.calls, wantCalls)
		}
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
		`teamhub automation create --name "Digest" --in 30m --content "Go" --results-to channel:ext_chan_1`,
		`teamhub automation create --name "Digest" --in 30m --content "Go" --results-to=linear:ENG-42`,
		`teamhub automation update routine_1 --results-to channel:ext_chan_1`,
		`teamhub routine create --name "Digest" --in 30m --content "Go" --results-to linear:ENG-42`,
		`teamhub routine update routine_1 --results-to="channel:ext_chan_1"`,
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
