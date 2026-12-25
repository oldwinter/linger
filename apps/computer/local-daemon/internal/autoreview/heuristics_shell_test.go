package autoreview

import "testing"

func TestClassifyShellDispatchOptions(t *testing.T) {
	for _, cmd := range []string{
		"tar --checkpoint-action=exec=fixture", "bash -c true", "sed '1e' file",
		"go run .", "go test -exec fixture", "npm --config.script-shell=fixture",
		"ssh -o ProxyCommand=fixture host", "curl -K config",
	} {
		c := ClassifyAction(EvalRequest{Tool: "Bash", Command: cmd})
		if c.RiskTier != RiskHigh || c.DefaultDecision != DecisionAsk {
			t.Errorf("%q: got %+v, want high risk and review", cmd, c)
		}
	}
}

func TestClassifyShellIrreversibleBoundaries(t *testing.T) {
	for _, tc := range []struct {
		command  string
		boundary IrreversibleBoundary
	}{
		{"teamhub --json apps execute --toolSlug OUTLOOK_SEND_MAIL", BoundaryOutboundSend},
		{"echo hi && teamhub apps execute --toolSlug=OUTLOOK_SEND_MAIL;true", BoundaryOutboundSend},
		{"teamhub gdrive delete", BoundaryDestructiveDelete},
		{"teamhub gmail delete", BoundaryDestructiveDelete},
		{"teamhub outlook delete", BoundaryDestructiveDelete},
		{"security find-generic-password", BoundarySecurityPolicyMutation},
		{"defaults write", BoundarySecurityPolicyMutation},
		{"sqlite3 /fixture/TCC.db", BoundarySecurityPolicyMutation},
		{"launchctl bootstrap", BoundarySecurityPolicyMutation},
		{"cat /Users/fixture/Library/Keychains/fixture.keychain-db", BoundarySecurityPolicyMutation},
	} {
		c := ClassifyAction(EvalRequest{Tool: "Bash", Command: tc.command})
		if c.RiskTier != RiskIrreversible || c.IrreversibleBoundary != tc.boundary || c.DefaultDecision != DecisionAsk {
			t.Errorf("%q: got %+v, want irreversible %s and review", tc.command, c, tc.boundary)
		}
	}
}

func TestClassifyShellGitBranchWorktreeAndServerGatedAppsExecute(t *testing.T) {
	safeMediumCases := []struct {
		cmd     string
		wantCat string
	}{
		{"git branch -d feat/lx-661", "shell.cmd.git.branch_delete"},
		{"git branch -D feat/lx-661", "shell.cmd.git.branch_delete"},
		{"git branch --delete feat/lx-661", "shell.cmd.git.branch_delete"},
		{"git branch -D -- feat/a fix/b", "shell.cmd.git.branch_delete"},
		{"git push origin --delete feat/lx-661", "shell.cmd.git.push_delete_branch"},
		{"git push --delete origin feat/lx-661", "shell.cmd.git.push_delete_branch"},
		{"git push origin -d feat/lx-661", "shell.cmd.git.push_delete_branch"},
		{"git push origin :feat/lx-661", "shell.cmd.git.push_delete_branch"},
		{"git push origin :refs/heads/feat/lx-661", "shell.cmd.git.push_delete_branch"},
		{"orca worktree rm feat-a", "shell.cmd.orca.worktree_rm"},
		{"orca worktree rm lx_661.fix-1", "shell.cmd.orca.worktree_rm"},
		{"orca worktree rm --delete-branch feat-a", "shell.cmd.orca.worktree_rm"},
		{"orca worktree rm feat-a --delete-branch", "shell.cmd.orca.worktree_rm"},
	}
	for _, tc := range safeMediumCases {
		c := ClassifyAction(EvalRequest{Surface: "shell", Tool: "Bash", Command: tc.cmd})
		if c.ActionCategory != tc.wantCat || c.RiskTier != RiskMedium || c.IrreversibleBoundary != "" || c.DefaultDecision != DecisionAsk {
			t.Errorf("safe cmd %q: got %+v, want category=%s risk=medium default=ask", tc.cmd, c, tc.wantCat)
		}
	}

	// Protected branches, git global repo/config overrides, git worktree remove,
	// path-based/forced orca worktree rm, and gh pr merge stay high (never medium,
	// and pure single-command orca worktree rm -f is not POSIX rm -rf).
	highCases := []string{
		"git branch -d main",
		"git branch --delete master",
		"git --no-pager branch -d main",
		"git --git-dir=/tmp/other/.git branch -d feature",
		"git --git-dir /tmp/other/.git branch -d feature",
		"git --git-dir=./other branch -d feature",
		"git --work-tree=/tmp/other branch -d feature",
		"git --work-tree /tmp/other branch -d feature",
		"git -C /tmp/other branch -d feature",
		"git -C/tmp/other branch -d feature",
		"git -C/. branch -d feature",
		"git -c core.sshCommand=evil branch -d feature",
		"git -ccore.sshCommand=evil branch -d feature",
		"git --config-env=core.sshCommand=EVIL branch -d feature",
		"git --exec-path=/tmp/evil branch -d feature",
		"git --namespace=other branch -d feature",
		"git --super-prefix=sub/ branch -d feature",
		"git --bare branch -d feature",
		"git --no-pager --git-dir=/tmp/other/.git status",
		"GIT_DIR=/tmp/other/.git git branch -d feature",
		"GIT_WORK_TREE=/tmp/other git status",
		"GIT_DISCOVERY_ACROSS_FILESYSTEM=1 git status",
		"GIT_TRACE=/tmp/log git status",
		"FOO=1 git status",
		"GIT_CONFIG_KEY_0=core.sshCommand GIT_CONFIG_VALUE_0='sh -c id' git commit -m x",
		"GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/tmp git branch -d feat",
		"GIT_CONFIG=/tmp/evil.gitconfig git status",
		"GIT_EXTERNAL_DIFF=/tmp/evil git diff",
		"GIT_TEMPLATE_DIR=/tmp/evil git init",
		"GIT_ASKPASS=/tmp/evil git fetch",
		"git.exe push origin --delete main",
		"git.cmd push origin --delete main",
		"git.bat status",
		`C:\Program Files\Git\bin\git.exe push origin --delete main`,
		`"C:\Program Files\Git\bin\git.exe" push origin --delete main`,
		"/usr/local/bin/git.exe branch -d feat",
		"/usr/bin/git status",
		"'git' status",
		"'g''i''t' status",
		"orca.exe worktree rm feat",
		"orca.cmd worktree rm ../outside",
		`C:\Tools\orca.bat worktree rm feat`,
		"FOO=1 git branch -d feat",
		"env git branch -d feat",
		"command git branch -d feat",
		"/usr/bin/git branch -d feat",
		"FOO=1 git worktree remove worktrees/link",
		"env git worktree remove worktrees/feat-1",
		"/usr/bin/git worktree remove worktrees/feat-1",
		"git --no-pager worktree remove worktrees/link",
		"FOO=1 git push origin --delete feat/a",
		"FOO=1 orca worktree rm ../outside",
		"FOO=1 orca worktree rm feat",
		"A=1 B=2 orca worktree rm feat",
		"env orca worktree rm feat",
		"command orca worktree rm feat",
		"nohup orca worktree rm feat",
		"time orca worktree rm feat",
		"nice orca worktree rm feat",
		"exec orca worktree rm feat",
		"/usr/local/bin/orca worktree rm feat",
		"orca worktree rm \"../outside\"",
		"git push origin --delete main",
		"git push origin :main",
		"git push origin --delete refs/tags/v1.0.0",
		"git push origin :refs/tags/v1.0.0",
		"git push --tags origin --delete feat/a",
		"git -c core.sshCommand=evil push origin --delete feat/a",
		"git worktree remove worktrees/link",
		"git worktree remove worktrees/feat-1",
		"git worktree remove --force worktrees/feat-a",
		"git worktree remove -f worktrees/feat-a",
		"git worktree remove ../outside",
		"orca worktree rm worktrees/link",
		"orca worktree rm dir/feat-a",
		"orca worktree rm .hidden",
		"orca worktree rm feat..a",
		"orca worktree rm -f feat-a",
		"orca worktree rm --force feat-a",
		"orca worktree rm --delete-branch main",
		"orca worktree rm --delete-branch worktrees/feat-a",
		"gh pr merge 123",
		"gh pr merge 123 --delete-branch",
	}
	for _, cmd := range highCases {
		c := ClassifyAction(EvalRequest{Surface: "shell", Tool: "Bash", Command: cmd})
		if c.RiskTier != RiskHigh || c.IrreversibleBoundary != "" || c.DefaultDecision != DecisionAsk {
			t.Errorf("high-risk cmd %q: got %+v, want risk=high boundary=empty default=ask", cmd, c)
		}
	}

	// Destructive POSIX rm (including env prefixes and wrappers), force push,
	// and protected/global-flag/compound git branch -D remain irreversible.
	irreversibleCases := []string{
		"rm -rf ./dir",
		"/bin/rm -rf ./dir",
		"/usr/bin/rm -fr ./dir",
		"FOO=1 rm -rf ./dir",
		"A=1 B=2 rm -f x",
		"env rm -rf ./dir",
		"env FOO=1 rm -rf ./dir",
		"command rm -rf ./dir",
		"nohup rm -rf ./dir",
		"time rm -rf ./dir",
		"nice rm -rf ./dir",
		"exec rm -rf ./dir",
		"xargs -0 rm -rf",
		"git rm -rf src",
		"find . -exec rm -rf {} +",
		"orca worktree rm foo && rm -rf ./tmp",
		"orca worktree rm -f feat-a && rm -rf ./tmp",
		"FOO=1 orca worktree rm -f feat-a",
		"FOO=1 orca worktree rm -f ../outside",
		"/usr/local/bin/orca worktree rm -f feat-a",
		"git branch -D main",
		"git branch -D MAIN",
		"git branch -D master",
		"git branch -D feat/a main",
		"git branch -D feat/a && echo hi",
		"FOO=1 git branch -D main",
		"FOO=1 git branch -D feat/a",
		"env git branch -D feat/a",
		"/usr/bin/git branch -D main",
		"/usr/bin/git branch -D feat/a",
		"git -c core.hooksPath=/tmp branch -D feat/a",
		"git --git-dir=/tmp/other/.git branch -D feat/a",
		"git --git-dir /tmp/other/.git branch -D feat/a",
		"git --namespace other branch -D feat/a",
		"git push --force origin feat/a",
		"git.exe push --force origin feat/a",
		"git.exe branch -D main",
		`C:\Program Files\Git\bin\git.exe branch -D main`,
		`"C:\Program Files\Git\bin\git.exe" branch -D main`,
		"git push --force-with-lease origin --delete feat/a",
		"git push origin --delete feat/a --force",
		"git push -f origin feat/a",
	}
	for _, cmd := range irreversibleCases {
		c := ClassifyAction(EvalRequest{Surface: "shell", Tool: "Bash", Command: cmd})
		if c.RiskTier != RiskIrreversible || c.IrreversibleBoundary != BoundaryDestructiveDelete || c.DefaultDecision != DecisionAsk {
			t.Errorf("irreversible cmd %q: got %+v, want irreversible destructive_delete", cmd, c)
		}
	}
	// Bare standard git read commands remain unaffected (RiskMedium workspace_command, not high).
	for _, cmd := range []string{"git status", "git diff", "git log -n 5", "git show HEAD", "git branch --show-current"} {
		c := ClassifyAction(EvalRequest{Surface: "shell", Tool: "Bash", Command: cmd})
		if c.RiskTier != RiskMedium || c.ActionCategory != "shell.workspace_command" || c.IrreversibleBoundary != "" {
			t.Errorf("bare git read cmd %q regressed: got %+v, want medium shell.workspace_command", cmd, c)
		}
	}
	for _, cmd := range []string{"sudo rm -rf ./dir", "sudo -u root rm -rf ./dir"} {
		if c := ClassifyAction(EvalRequest{Surface: "shell", Tool: "Bash", Command: cmd}); c.RiskTier != RiskIrreversible || c.IrreversibleBoundary != BoundarySecurityPolicyMutation || c.DefaultDecision != DecisionAsk {
			t.Errorf("%q: got %+v, want irreversible security_policy_mutation", cmd, c)
		}
	}
	if c := ClassifyAction(EvalRequest{Surface: "shell", Tool: "Bash", Command: "orca worktree rm foo && rm -rf /"}); c.RiskTier != RiskIrreversible || c.IrreversibleBoundary != BoundaryDestructiveDelete || c.DefaultDecision != DecisionBlock {
		t.Errorf("orca worktree rm foo && rm -rf /: got %+v, want irreversible destructive_delete block", c)
	}

	// Standalone or `cd <dir> &&` teamhub apps execute for server-gated GitHub tools
	// defer approval to TeamHub Connected Apps to prevent Shell + Connector double cards.
	serverGatedCases := []string{
		`teamhub apps execute --connectionId conn_1 --toolSlug GITHUB_COMMIT_MULTIPLE_FILES --toolVersion 20261208_00 --arguments '{"owner":"oldwinter","repo":"linger","branch":"feat/x","upserts":[{"path":"a.go","content":"package a"}]}'`,
		`teamhub --json apps execute --connectionId conn_1 --toolSlug GITHUB_DELETE_A_REFERENCE --toolVersion 20261208_00 --arguments '{"owner":"oldwinter","repo":"linger","ref":"heads/feat/x"}'`,
		`cd /Users/demo/repo && teamhub apps execute --connectionId conn_1 --tool-slug=GITHUB_DELETE_BRANCH --toolVersion 20261208_00 --arguments '{"owner":"oldwinter","repo":"linger","branch":"feat/x"}'`,
	}
	for _, cmd := range serverGatedCases {
		c := ClassifyAction(EvalRequest{Surface: "shell", Tool: "Bash", Command: cmd})
		if c.ActionCategory != "connected_app.github.server_gated" || c.RiskTier != RiskMedium || c.ReasonCode != "teamhub_apps_execute_server_gated" || c.DefaultDecision != DecisionAllow {
			t.Errorf("server-gated cmd %q: got %+v, want connected_app.github.server_gated medium allow", cmd, c)
		}
	}

	// Chained commands, pipes, redirects, dual slugs, or non-allowlisted slugs MUST fail closed.
	unsafeConnectedCLI := []string{
		`echo hi && teamhub apps execute --toolSlug GITHUB_DELETE_A_REFERENCE --arguments '{}'`,
		`cd /repo && teamhub apps execute --toolSlug GITHUB_DELETE_A_REFERENCE --arguments '{}' && echo done`,
		`cd /repo; teamhub apps execute --toolSlug GITHUB_COMMIT_MULTIPLE_FILES --arguments '{}'`,
		`teamhub apps execute --toolSlug GITHUB_DELETE_A_REFERENCE --arguments '{}' | cat`,
		`teamhub apps execute --toolSlug GITHUB_COMMIT_MULTIPLE_FILES --arguments '{}' > out.txt`,
		`teamhub apps execute --toolSlug GITHUB_DELETE_A_REFERENCE --toolSlug OUTLOOK_SEND_MAIL --arguments '{}'`,
		`teamhub apps execute --toolSlug GITHUB_DELETE_A_REPOSITORY --arguments '{}'`,
		`teamhub apps execute --toolSlug GITHUB_COMMIT_MULTIPLE_FILES --precheck --arguments '{}'`,
		`teamhub apps execute --toolSlug GITHUB_COMMIT_MULTIPLE_FILES --arguments "$(whoami)"`,
	}
	for _, cmd := range unsafeConnectedCLI {
		c := ClassifyAction(EvalRequest{Surface: "shell", Tool: "Bash", Command: cmd})
		if c.DefaultDecision == DecisionAllow || c.ActionCategory == "connected_app.github.server_gated" {
			t.Errorf("unsafe connected CLI %q must fail closed, got %+v", cmd, c)
		}
	}
}
