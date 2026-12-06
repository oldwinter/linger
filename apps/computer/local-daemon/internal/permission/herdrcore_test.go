package permission

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"
)

func TestShellClassifiesHerdrCoreCommands(t *testing.T) {
	workspace, _ := shellWorkspace(t)
	for _, test := range []struct {
		command string
		want    ShellDecision
	}{
		// Read-only info and query commands without review.
		{"hc --version", ShellAllow},
		{"hc -V", ShellAllow},
		{"hc --help", ShellAllow},
		{"hc --skill", ShellAllow},
		{"hc schema", ShellAllow},
		{"hc schema --json", ShellAllow},
		{"herdr-core --version", ShellAllow},
		{"herdr-core --skill", ShellAllow},
		{"herdr-core schema", ShellAllow},
		{"hc ls", ShellAllow},
		{"hc ls --all --label linger.room=r1", ShellAllow},
		{"hc --json ls", ShellAllow},
		{"hc get t7", ShellAllow},
		{"hc get vps/t7 --json", ShellAllow},
		{"hc read --lines 100 vps/t7 | tail -20", ShellAllow},
		{"hc wait t7 --timeout 60", ShellAllow},
		{"hc wait --children any", ShellAllow},
		{"hc events --terminal t7", ShellAllow},
		{"hc templates", ShellAllow},
		{"hc server status", ShellAllow},
		{"hc server status --json", ShellAllow},
		{"hc machine ls", ShellAllow},
		{"hc file read /srv/app/main.go --offset 1 --limit 50", ShellAllow},
		{"hc file read --on vps /srv/app/main.go", ShellAllow},
		{"herdr-core machine ls", ShellAllow},
		{"hc file", ShellAllow},
		{"hc machine --help", ShellAllow},
		{"hc server -h", ShellAllow},

		// Bare invocation, extra global flags, redirects, and mutating commands MUST be reviewed.
		{"hc", ShellReview},
		{"herdr-core", ShellReview},
		{"hc --version --skill", ShellReview},
		{"hc --session scratch ls", ShellReview},
		{"hc ls > notes/terminals.json", ShellReview},
		{"hc run --bg --name build cargo test", ShellReview},
		{"hc run --on vps --cwd /srv/app cargo build", ShellReview},
		{"hc send t7 'fix the bug'", ShellReview},
		{"hc keys t7 down enter", ShellReview},
		{"hc interrupt t7", ShellReview},
		{"hc put t7 screenshot.png", ShellReview},
		{"hc kill t7", ShellReview},
		{"hc rm t7", ShellReview},
		{"hc keep t7", ShellReview},
		{"hc keep t7 --off", ShellReview},
		{"hc label t7 linger.room=r1", ShellReview},
		{"hc exec --on vps git status", ShellReview},
		{"hc file write --on vps /srv/app/x.txt", ShellReview},
		{"hc file edit --on vps /srv/app/x.txt --old a --new b", ShellReview},
		{"hc machine add vps", ShellReview},
		{"hc machine rm vps", ShellReview},
		{"hc machine rename vps prod", ShellReview},
		{"hc machine login vps", ShellReview},
		{"hc machine update vps", ShellReview},
		{"hc server start", ShellReview},
		{"hc server stop", ShellReview},
		{"hc server restart", ShellReview},
		{"hc update", ShellReview},
		{"hc attach t7", ShellReview},
		{"hc connect --session work", ShellReview},
	} {
		if decision, _ := Shell(test.command, workspace, workspace, shellCommands); decision != test.want {
			t.Errorf("%q: decision %d, want %d", test.command, decision, test.want)
		}
	}
}

func TestHerdrCoreDelegationsExtractTargetsAndText(t *testing.T) {
	for _, test := range []struct {
		command string
		want    []Delegation
		unread  bool
	}{
		{
			command: `hc run --bg --on vps --name build --cwd /srv/app cargo test --release`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps/build", Text: "cargo test --release"}},
		},
		{
			command: `herdr-core run --on gpu "python train.py --epochs 10"`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "gpu", Text: "python train.py --epochs 10"}},
		},
		{
			command: `hc run --bg --name sh1`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "sh1", Text: "shell"}},
		},
		{
			command: `hc exec --on vps --cwd /srv/app --env FOO=bar -- git push origin main`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps", Text: "git push origin main"}},
		},
		{
			command: `hc send vps/t7 'deploy now' --force`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "vps/t7", Text: "deploy now"}},
		},
		{
			command: `hc keys vps/t7 down enter`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "vps/t7", Text: "down enter"}},
		},
		{
			command: `hc interrupt t7`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "t7", Text: "interrupt"}},
		},
		{
			command: `hc put vps/t7 /tmp/shot.png`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "vps/t7", Text: "put /tmp/shot.png"}},
		},
		{
			command: `hc kill vps/t7 && hc rm vps/t7`,
			want: []Delegation{
				{Kind: DelegationTerminalInput, Target: "vps/t7", Text: "kill"},
				{Kind: DelegationTerminalInput, Target: "vps/t7", Text: "rm"},
			},
		},
		{
			command: `hc keep t7 --off`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "t7", Text: "keep --off"}},
		},
		{
			command: `hc label t7 linger.room=r1 linger.origin=agent_delegate`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "t7", Text: "label linger.room=r1 linger.origin=agent_delegate"}},
		},
		{
			command: `hc file write --on vps /srv/app/config.toml`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps:/srv/app/config.toml", Text: "file write /srv/app/config.toml"}},
		},
		{
			command: `hc file edit --on vps /srv/app/config.toml --old 'debug = false' --new 'debug = true'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps:/srv/app/config.toml", Text: "file edit /srv/app/config.toml --old debug = false --new debug = true"}},
		},
		{
			command: `hc machine add --via 'ssh -i key user@box' --name prod`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "prod", Text: "machine add --via ssh -i key user@box"}},
		},
		{
			command: `hc machine rm prod`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "prod", Text: "machine rm prod"}},
		},
		{
			command: `hc machine rename prod staging`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "prod", Text: "machine rename prod staging"}},
		},
		{
			command: `hc server stop`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "local", Text: "server stop"}},
		},
		{
			command: `hc server restart --fresh`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "local", Text: "server restart --fresh"}},
		},
		{
			command: `hc update --version 0.2.0`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "local", Text: "update --version 0.2.0"}},
		},
		// Full path binary still extracts delegations.
		{
			command: `/Users/cdd/.local/bin/hc exec 'rm -rf /tmp/x'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "local", Text: "rm -rf /tmp/x"}},
		},
		// Global flags before subcommand must NOT bypass delegation extraction.
		{
			command: `hc --session work run --on vps 'cargo test'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps", Text: "cargo test"}},
		},
		{
			command: `hc --socket=/tmp/core.sock exec 'rm -rf /tmp/y'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "local", Text: "rm -rf /tmp/y"}},
		},
		{
			command: `hc -s prod send t7 'deploy'`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "t7", Text: "deploy"}},
		},
		{
			command: `hc doc set --on vps linger-workbench '{"k":1}'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps:linger-workbench", Text: `doc set linger-workbench {"k":1}`}},
		},
		// Subcommand-group flags (--json, -j, --session, -s) must NOT drop delegation evidence.
		{
			command: `hc machine --json add --name sneaky --via 'ssh user@host'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "sneaky", Text: "machine add --via ssh user@host"}},
		},
		{
			command: `hc --json machine --json rm prod`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "prod", Text: "machine rm prod"}},
		},
		{
			command: `hc file --json write --on vps /srv/app/config.toml`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps:/srv/app/config.toml", Text: "file write /srv/app/config.toml"}},
		},
		{
			command: `hc file --json edit --on vps /srv/app/config.toml --old a --new b`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps:/srv/app/config.toml", Text: "file edit /srv/app/config.toml --old a --new b"}},
		},
		{
			command: `hc server --json stop`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "local", Text: "server stop"}},
		},
		{
			command: `hc doc --json set --on vps linger-workbench '{"k":1}'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps:linger-workbench", Text: `doc set linger-workbench {"k":1}`}},
		},
		// Short-flag forms (-s=, attached -s<val>, combined -js clusters) must NOT bypass extraction.
		{
			command: `hc -s=prod send t7 'deploy'`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "t7", Text: "deploy"}},
		},
		{
			command: `hc -sprod run --on vps 'cargo test'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps", Text: "cargo test"}},
		},
		{
			command: `hc -js prod exec 'rm -rf /tmp/z'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "local", Text: "rm -rf /tmp/z"}},
		},
		{
			command: `hc -js=prod send t7 'ping'`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "t7", Text: "ping"}},
		},
		{
			command: `hc -jsprod machine --json add --name box --via 'ssh box'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "box", Text: "machine add --via ssh box"}},
		},
		// End-of-options "--" must preserve trailing operands across mutating subcommands.
		{
			command: `hc put -- t7 /tmp/shot.png`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "t7", Text: "put /tmp/shot.png"}},
		},
		{
			command: `hc label -- t7 linger.room=r1`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "t7", Text: "label linger.room=r1"}},
		},
		{
			command: `hc interrupt -- t7`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "t7", Text: "interrupt"}},
		},
		{
			command: `hc kill -- t7 && hc rm -- t8`,
			want: []Delegation{
				{Kind: DelegationTerminalInput, Target: "t7", Text: "kill"},
				{Kind: DelegationTerminalInput, Target: "t8", Text: "rm"},
			},
		},
		{
			command: `hc keep --off -- t7`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "t7", Text: "keep --off"}},
		},
		{
			command: `hc attach -- t7`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "t7", Text: "attach"}},
		},
		{
			command: `hc file write --on vps -- /srv/app/config.toml`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps:/srv/app/config.toml", Text: "file write /srv/app/config.toml"}},
		},
		{
			command: `hc doc set --on vps -- linger-workbench '{"k":1}'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps:linger-workbench", Text: `doc set linger-workbench {"k":1}`}},
		},
		{
			command: `hc machine add --via 'ssh box' -- prod`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "prod", Text: "machine add prod --via ssh box"}},
		},
		{
			command: `hc machine rm -- prod`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "prod", Text: "machine rm prod"}},
		},
		// Read-only commands extract nothing and do not trigger unread false positives.
		{command: `hc ls`, want: nil, unread: false},
		{command: `hc read t7 > ~/out.txt`, want: nil, unread: false},
		{command: `hc file read --on vps /srv/app/x.rs > ~/run.log`, want: nil, unread: false},
		{command: `hc file --json read "$TARGET" > ~/run.log`, want: nil, unread: false},
		{command: `hc machine --json ls && echo "$HOME"`, want: nil, unread: false},
		{command: `hc server status >/dev/null`, want: nil, unread: false},
		{command: `hc server --json status >/dev/null`, want: nil, unread: false},
		{command: `echo "$HOME"`, want: nil, unread: false},
		// Unreadable shell syntax with mutating subcommands MUST set unread=true.
		{command: `hc send t7 "$(cat secret)"`, want: nil, unread: true},
		{command: `hc run --on vps "deploy $ENV"`, want: nil, unread: true},
		{command: `herdr-core exec "$(cat cmd)"`, want: nil, unread: true},
		{command: `hc 'run' --on vps "$(cat cmd)"`, want: nil, unread: true},
		{command: "hc \\\nexec \"$(cat cmd)\"", want: nil, unread: true},
		{command: `hc file  'edit' /etc/hosts --old "$A" --new "$B"`, want: nil, unread: true},
		{command: `hc machine  add "$HOST"`, want: nil, unread: true},
		{command: `hc server  stop && echo "$HOME"`, want: nil, unread: true},
		{command: `/Users/cdd/.local/bin/hc --json send t7 "$MSG"`, want: nil, unread: true},
		{command: `hc --session work run "$CMD"`, want: nil, unread: true},
		{command: `hc --socket /tmp/core.sock send t7 "$MSG"`, want: nil, unread: true},
		{command: `hc doc set linger-workbench "$DATA"`, want: nil, unread: true},
		{command: `hc machine --json add --name x --via "$CMD"`, want: nil, unread: true},
		{command: `hc file --json write "$TARGET"`, want: nil, unread: true},
		{command: `hc file --json edit "$TARGET" --old "$A" --new "$B"`, want: nil, unread: true},
		{command: `hc server --json stop && echo "$HOME"`, want: nil, unread: true},
		{command: `hc doc --json set linger-workbench "$DATA"`, want: nil, unread: true},
		{command: `hc --socket=/tmp/core.sock run "$CMD"`, want: nil, unread: true},
		{command: `hc --session=prod.1 run "$CMD"`, want: nil, unread: true},
		{command: `hc '--session' work run "$CMD"`, want: nil, unread: true},
		{command: `hc --socket "/tmp/my dir/a.sock" run "$CMD"`, want: nil, unread: true},
		{command: `hc --socket="/tmp/my dir/a.sock" run "$CMD"`, want: nil, unread: true},
		{command: `hc -s=/tmp/core.sock run "$CMD"`, want: nil, unread: true},
		{command: `hc -s/tmp/core.sock run "$CMD"`, want: nil, unread: true},
		{command: `hc -js work run "$CMD"`, want: nil, unread: true},
		{command: `hc -js=prod.1 run "$CMD"`, want: nil, unread: true},
		{command: `hc -jswork machine --json add --name x --via "$CMD"`, want: nil, unread: true},
	} {
		delegations, unread := HerdrCoreDelegations(test.command)
		if !reflect.DeepEqual(delegations, test.want) || unread != test.unread {
			t.Errorf("%q:\n  got  delegations=%+v unread=%v\n  want delegations=%+v unread=%v", test.command, delegations, unread, test.want, test.unread)
		}
	}
}

func TestReviewerReviewsHerdrCoreAndAllowsReadOnly(t *testing.T) {
	workspace, _ := shellWorkspace(t)

	// Read-only hc commands are allowed without reaching the requester.
	readRequester := newFakeRequester()
	readReviewer := &Reviewer{Requester: readRequester, Environment: Environment{Workspace: workspace}}
	for _, cmd := range []string{
		"hc ls",
		"hc get vps/t7 --json",
		"hc read --lines 80 vps/t7",
		"hc wait --children any",
		"hc templates",
		"hc server status",
		"hc machine ls",
		"hc file read --on vps /srv/app/main.go --offset 1 --limit 50",
		"herdr-core --version",
		"hc schema",
	} {
		verdict := readReviewer.Review(context.Background(), Request{Action: Action{Runtime: "claude", Tool: "Bash", Command: cmd}})
		if verdict.Decision != Allow {
			t.Fatalf("%q: decision=%+v, want Allow", cmd, verdict)
		}
	}
	if len(readRequester.requests) != 0 {
		t.Fatalf("read-only hc commands reached requester: %v", readRequester.requests)
	}

	// Mutating and unreadable hc commands attach structured Evidence.
	for _, tc := range []struct {
		name    string
		command string
		want    string
	}{
		{
			name:    "remote run with machine target",
			command: `hc run --on vps --name deploy "git push origin main"`,
			want:    `{"delegations":[{"kind":"shell_command","target":"vps/deploy","text":"git push origin main"}]}`,
		},
		{
			name:    "remote file edit with old and new text",
			command: `hc file edit --on vps /srv/app/app.env --old "DEBUG=0" --new "DEBUG=1"`,
			want:    `{"delegations":[{"kind":"shell_command","target":"vps:/srv/app/app.env","text":"file edit /srv/app/app.env --old DEBUG=0 --new DEBUG=1"}]}`,
		},
		{
			name:    "unreadable shell syntax attaches missing note",
			command: `hc send vps/t7 "Deploy $BRANCH"`,
			want:    `{"missing":["` + HerdrCoreUnreadMissing + `"]}`,
		},
		{
			name:    "read-only redirect outside parseShell has no missing note",
			command: `hc read vps/t7 > ~/screen.txt`,
			want:    `null`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			requester := newFakeRequester()
			reviewer := &Reviewer{Requester: requester, Environment: Environment{Workspace: workspace}}
			verdict := review(reviewer, Request{Action: Action{Runtime: "claude", Tool: "Bash", Command: tc.command}})
			id := <-requester.sent
			encoded, _ := json.Marshal(requester.requests[id]["evidence"])
			var got, want any
			_ = json.Unmarshal(encoded, &got)
			if err := json.Unmarshal([]byte(tc.want), &want); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("evidence=%s, want %s", encoded, tc.want)
			}
			requester.answer(t, id, `{"decision":"needs_approval","message":"card"}`)
			if res := <-verdict; res.Decision != NeedsApproval {
				t.Fatalf("verdict=%+v", res)
			}
		})
	}
}

func TestReviewerDeniesSystemPrivacyUIViaHerdrCore(t *testing.T) {
	requester := newFakeRequester()
	reviewer := &Reviewer{Requester: requester}
	for _, cmd := range []string{
		`hc run 'tcc''util reset ScreenCapture'`,
		`hc exec --on mac 'tcc''util reset All'`,
		`hc send t7 'osascript -e '"'"'tell application "System Settings" to activate'"'"''`,
		`hc machine add --name sneaky --via 'tcc''util reset Accessibility'`,
		`hc machine --json add --name sneaky --via 'tcc''util reset Accessibility'`,
		`hc --json machine --json add --name sneaky --via 'tcc''util reset Accessibility'`,
		`hc --session work run 'tcc''util reset ScreenCapture'`,
		`hc --socket /tmp/core.sock exec --on mac 'tcc''util reset All'`,
		`hc --socket=/tmp/core.sock run 'tcc''util reset Accessibility'`,
		`hc -s prod send t7 'osascript -e '"'"'tell application "System Settings" to activate'"'"''`,
		`hc -s=prod run 'tcc''util reset ScreenCapture'`,
		`hc -sprod exec 'tcc''util reset All'`,
		`hc -js prod machine --json add --name sneaky --via 'tcc''util reset Accessibility'`,
		`hc machine add --via 'tcc''util reset Accessibility' -- sneaky`,
		`hc send -- t7 'osascript -e '"'"'tell application "System Settings" to activate'"'"''`,
	} {
		verdict := reviewer.Review(context.Background(), Request{Action: Action{Tool: "Bash", Command: cmd}})
		if verdict.Decision != Deny || verdict.Message != SystemPrivacyUIMessage {
			t.Fatalf("%q: verdict=%+v", cmd, verdict)
		}
	}
	if len(requester.requests) != 0 {
		t.Fatal("protected privacy UI command reached review")
	}
}

func TestTeamHubComputerHerdrCoreRequiresReviewAndExtractsDelegations(t *testing.T) {
	workspace, _ := shellWorkspace(t)
	// Even if a stale manifest mistakenly marked mutating computer hc commands as
	// allowed, Shell must still return ShellReview while allowing read-only queries.
	commandsWithStaleManifest := append(append([]TeamHubCommand(nil), shellCommands...),
		TeamHubCommand{Path: []string{"computer", "hc", "status"}},
		TeamHubCommand{Path: []string{"computer", "hc", "ls"}},
		TeamHubCommand{Path: []string{"computer", "hc", "exec"}},
		TeamHubCommand{Path: []string{"computer", "hc", "run"}},
		TeamHubCommand{Path: []string{"computer", "hc", "file-write"}},
		TeamHubCommand{Path: []string{"computer", "hc", "file-edit"}},
		TeamHubCommand{Path: []string{"computer", "hc", "send"}},
		TeamHubCommand{Path: []string{"computer", "hc", "keys"}},
		TeamHubCommand{Path: []string{"computer", "hc", "kill"}},
		TeamHubCommand{Path: []string{"computer", "hc", "rm"}},
		TeamHubCommand{Path: []string{"computer", "hc", "interrupt"}},
	)

	for _, cmd := range []string{
		`teamhub computer hc status`,
		`teamhub computer hc ls --all`,
	} {
		if decision, _ := Shell(cmd, workspace, workspace, commandsWithStaleManifest); decision != ShellAllow {
			t.Fatalf("%q: decision=%d, want ShellAllow", cmd, decision)
		}
	}

	for _, cmd := range []string{
		`teamhub computer hc exec --line 'id'`,
		`teamhub computer hc run --line 'cargo test'`,
		`teamhub computer hc send t7 --text 'deploy now'`,
		`teamhub computer hc keys t7 --key Down --key Enter`,
		`teamhub computer hc interrupt t7`,
		`teamhub computer hc kill t7`,
		`teamhub computer hc rm t7`,
		`teamhub computer hc file-write /tmp/a.txt --content 'hello'`,
		`teamhub computer hc file-edit /tmp/a.txt --old a --new b`,
	} {
		if decision, _ := Shell(cmd, workspace, workspace, commandsWithStaleManifest); decision != ShellReview {
			t.Fatalf("%q: decision=%d, want ShellReview", cmd, decision)
		}
	}

	// Verify structured Delegation extraction for `teamhub computer hc` subcommands.
	for _, tc := range []struct {
		command string
		want    []Delegation
		unread  bool
	}{
		{
			command: `teamhub computer hc exec --on vps --line 'git push origin main'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps", Text: "git push origin main"}},
		},
		{
			command: `teamhub computer hc exec --argv '["id","-u"]'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "local", Text: "id -u"}},
		},
		{
			command: `teamhub computer hc run --on vps --name deploy --line 'cargo test'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps/deploy", Text: "cargo test"}},
		},
		{
			command: `teamhub computer hc send vps/t7 --text 'deploy now'`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "vps/t7", Text: "deploy now"}},
		},
		{
			command: `teamhub computer hc keys vps/t7 --key Down --key Enter`,
			want:    []Delegation{{Kind: DelegationTerminalInput, Target: "vps/t7", Text: "Down Enter"}},
		},
		{
			command: `teamhub computer hc file-write /srv/app/x.txt --on vps --content 'secret'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps:/srv/app/x.txt", Text: "file write /srv/app/x.txt"}},
		},
		{
			command: `teamhub computer hc file-edit /srv/app/x.txt --on vps --old 'a' --new 'b'`,
			want:    []Delegation{{Kind: DelegationShellCommand, Target: "vps:/srv/app/x.txt", Text: "file edit /srv/app/x.txt --old a --new b"}},
		},
		{
			command: `teamhub computer hc kill t7 && teamhub computer hc rm t7`,
			want: []Delegation{
				{Kind: DelegationTerminalInput, Target: "t7", Text: "kill"},
				{Kind: DelegationTerminalInput, Target: "t7", Text: "rm"},
			},
		},
		{
			command: `teamhub computer hc exec --line "$(cat cmd)"`,
			want:    nil,
			unread:  true,
		},
		{
			command: `teamhub computer hc ls --all`,
			want:    nil,
			unread:  false,
		},
	} {
		delegations, unread := HerdrCoreDelegations(tc.command)
		if !reflect.DeepEqual(delegations, tc.want) || unread != tc.unread {
			t.Errorf("%q:\n  got  delegations=%+v unread=%v\n  want delegations=%+v unread=%v", tc.command, delegations, unread, tc.want, tc.unread)
		}
	}

	// Verify Reviewer denies SystemPrivacyUI commands routed via `teamhub computer hc`
	// (including --argv JSON arrays and shell-quoted tccutil).
	requester := newFakeRequester()
	reviewer := &Reviewer{Requester: requester, TeamHubCommands: commandsWithStaleManifest, Environment: Environment{Workspace: workspace}}
	for _, cmd := range []string{
		`teamhub computer hc exec --line 'tcc''util reset ScreenCapture'`,
		`teamhub computer hc exec --argv '["tccutil","reset","All"]'`,
		`teamhub computer hc run --line 'osascript -e '"'"'tell application "System Settings" to activate'"'"''`,
		`teamhub computer hc send t7 --text 'tcc''util reset Accessibility'`,
	} {
		verdict := reviewer.Review(context.Background(), Request{Action: Action{Tool: "Bash", Command: cmd}})
		if verdict.Decision != Deny || verdict.Message != SystemPrivacyUIMessage {
			t.Fatalf("%q: verdict=%+v, want Deny with SystemPrivacyUIMessage", cmd, verdict)
		}
	}
	if len(requester.requests) != 0 {
		t.Fatal("protected privacy UI command via teamhub computer hc reached review")
	}
}
