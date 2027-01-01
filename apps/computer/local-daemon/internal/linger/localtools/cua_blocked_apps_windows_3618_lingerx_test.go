package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestBlockedApps3618P0EmbeddedBashArithAndParamSideEffectsAll3Gates(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	blockedCases := []struct {
		name string
		args string
	}{
		{
			name: "P0-1 colon embedded arith $((a=1)) 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; : $((a=1)); ${a}Password`},
			}),
		},
		{
			name: "P0-1 echo embedded arith $((a=1)) 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; echo $((a=1)); ${a}Password`},
			}),
		},
		{
			name: "P0-1 assign RHS embedded arith x=$((a=1)) 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; x=$((a=1)); ${a}Password`},
			}),
		},
		{
			name: "P0-1 true embedded arith $((a=1)) 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; true $((a=1)); ${a}Password`},
			}),
		},
		{
			name: "P0-1 double-quoted embedded arith \"$((a=1))\"",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; echo "$((a=1))"; ${a}Password`},
			}),
		},
		{
			name: "P0-1 compound assign $((a+=1))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; : $((a+=1)); ${a}Password`},
			}),
		},
		{
			name: "P0-1 pre-increment $((++a))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=0; : $((++a)); ${a}Password`},
			}),
		},
		{
			name: "P0-1 post-increment $((a++))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=0; : $((a++)); ${a}Password`},
			}),
		},
		{
			name: "P0-1 pre-decrement $((--a))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=2; : $((--a)); ${a}Password`},
			}),
		},
		{
			name: "P0-1 comma-separated $((x=0, a=1))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; : $((x=0, a=1)); ${a}Password`},
			}),
		},
		{
			name: "P0-1 nested parens $(( (a=1) + 2 ))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; : $(( (a=1) + 2 )); ${a}Password`},
			}),
		},
		{
			name: "P0-1 shift compound assign $((a<<=1))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; : $((a<<=1)); ${a}Password`},
			}),
		},
		{
			name: "P0-1 array element assign $((a[0]=1))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; : $((a[0]=1)); ${a}Password`},
			}),
		},
		{
			name: "P0-1 deprecated bash arith $[a=1]",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; : $[a=1]; ${a}Password`},
			}),
		},
		{
			name: "P0-1 standalone spaced (( ++a ))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=0; (( ++a )); ${a}Password`},
			}),
		},
		{
			name: "P0-1 param expansion assign ${a:=1}",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; : ${a:=1}; ${a}Password`},
			}),
		},
		{
			name: "P0-1 unset plus param expansion assign ${a=1}",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `unset a; : ${a=1}; ${a}Password`},
			}),
		},
		{
			name: "P0-1 array param expansion assign ${a[0]:=1}",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; : ${a[0]:=1}; ${a}Password`},
			}),
		},
		{
			name: "P0-1 dynamic LHS arith $(( $x = 1 ))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; x=a; : $(( $x = 1 )); ${a}Password`},
			}),
		},
		{
			name: "P0-1 Backup target via embedded arith",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; : $((a=1)); ${a}Backup`},
			}),
		},
		{
			name: "P0-1 Bitwarden target via embedded arith",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; : $((a=1)); ${a}Bitwarden`},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", tc.args)
		})
	}
}

func TestBlockedApps3618P1SedAnsiCAndFlagsAll3Gates(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	blockedCases := []struct {
		name string
		args string
	}{
		{
			name: "P1-1 direct sed -e $'e\\n1Password'",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", `$'e\n1Password'`},
			}),
		},
		{
			name: "P1-1 bash -c sed -e $'e\\n1Password'",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `sed -e $'e\n1Password'`},
			}),
		},
		{
			name: "P1-1 direct sed -n -e $'e\\n1Password'",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-n", "-e", `$'e\n1Password'`},
			}),
		},
		{
			name: "P1-1 direct sed -ne $'e\\n1Password'",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-ne", `$'e\n1Password'`},
			}),
		},
		{
			name: "P1-1 direct sed -re $'e\\n1Password'",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-re", `$'e\n1Password'`},
			}),
		},
		{
			name: "P1-1 direct sed -Ee $'e\\n1Password'",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-Ee", `$'e\n1Password'`},
			}),
		},
		{
			name: "P1-1 direct sed -e$'e\\n1Password' attached",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{`-e$'e\n1Password'`},
			}),
		},
		{
			name: "P1-1 direct sed --expression $'e\\n1Password'",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"--expression", `$'e\n1Password'`},
			}),
		},
		{
			name: "P1-1 direct sed --expression=$'e\\n1Password'",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{`--expression=$'e\n1Password'`},
			}),
		},
		{
			name: "P1-1 direct sed -e $'1e 1Password'",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", `$'1e 1Password'`},
			}),
		},
		{
			name: "P1-1 direct sed -e $'s/.*/1Password/e'",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", `$'s/.*/1Password/e'`},
			}),
		},
		{
			name: "P1-1 direct sed -e $'\\x65\\x0a1Password' hex escape",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", `$'\x65\x0a1Password'`},
			}),
		},
		{
			name: "P1-1 direct sed -e $'\\145\\0121Password' octal escape",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", `$'\145\0121Password'`},
			}),
		},
		{
			name: "P1-1 direct sed -e $'e\\u000a1Password' unicode escape",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", `$'e\u000a1Password'`},
			}),
		},
		{
			name: "P1-1 sed -e line continuation e\\ + second -e 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", `e\`, "-e", "1Password"},
			}),
		},
		{
			name: "P1-1 GNU sed option permutation after filename",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", "s/a/b/", "sample.txt", "-e", `$'e\n1Password'`},
			}),
		},
		{
			name: "P1-1 BSD sed -i .bak with exec script",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-i", ".bak", "e 1Password", "sample.txt"},
			}),
		},
		{
			name: "P1-1 gsed -e $'e\\n1Password'",
			args: mustMarshal(map[string]any{
				"name":                 "gsed",
				"additional_arguments": []string{"-e", `$'e\n1Password'`},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", tc.args)
		})
	}
}

func TestBlockedApps3618P1VimExNvimAndTmuxAll3Gates(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	blockedCases := []struct {
		name string
		args string
	}{
		// Vim / Vi / Nvim / Ex / View / Vimdiff
		{
			name: "P1-2 vim -e -s -c !1Password direct",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-e", "-s", "-c", "!1Password"},
			}),
		},
		{
			name: "P1-2 vim -e -s -c !1Password via bash -c",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `vim -e -s -c '!1Password'`},
			}),
		},
		{
			name: "P1-2 ex -s -c !1Password",
			args: mustMarshal(map[string]any{
				"name":                 "ex",
				"additional_arguments": []string{"-s", "-c", "!1Password"},
			}),
		},
		{
			name: "P1-2 vim --cmd !1Password -c q!",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"--cmd", "!1Password", "-c", "q!"},
			}),
		},
		{
			name: "P1-2 vim +!1Password -c q! direct",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"+'!1Password'", "-c", "q!"},
			}),
		},
		{
			name: "P1-2 vim +!1Password -c q! via bash -c",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `vim +'!1Password' -c 'q!'`},
			}),
		},
		{
			name: "P1-2 nvim --headless -c !1Password -c q!",
			args: mustMarshal(map[string]any{
				"name":                 "nvim",
				"additional_arguments": []string{"--headless", "-c", "!1Password", "-c", "q!"},
			}),
		},
		{
			name: "P1-2 vim +call system(1Password)",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"+call system('1Password')", "-c", "q!"},
			}),
		},
		{
			name: "P1-2 nvim --headless -c call jobstart([1Password])",
			args: mustMarshal(map[string]any{
				"name":                 "nvim",
				"additional_arguments": []string{"--headless", "-c", `call jobstart(['1Password'])`, "-c", "q!"},
			}),
		},
		{
			name: "P1-2 vim -c r !1Password",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "r !1Password", "-c", "q!"},
			}),
		},
		{
			name: "P1-2 vim -c w !1Password",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "w !1Password", "-c", "q!"},
			}),
		},
		{
			name: "P1-2 vim -c term 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "term 1Password"},
			}),
		},
		{
			name: "P1-2 vim -c py3 import os; os.system(1Password)",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", `py3 import os; os.system("1Password")`},
			}),
		},
		{
			name: "P1-2 nvim -c lua os.execute(1Password)",
			args: mustMarshal(map[string]any{
				"name":                 "nvim",
				"additional_arguments": []string{"--headless", "-c", `lua os.execute("1Password")`, "-c", "q!"},
			}),
		},
		{
			name: "P1-2 vim -S custom script",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-S", "/tmp/evil.vim"},
			}),
		},
		{
			name: "P1-2 vim -u custom rc",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-u", "/tmp/evil.vimrc"},
			}),
		},
		{
			name: "P1-2 ex stdin here-string !1Password",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `ex -s <<< '!1Password'`},
			}),
		},
		{
			name: "P1-2 piped printf into vim -e -s",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `printf '!1Password\nq!\n' | vim -e -s`},
			}),
		},
		{
			name: "P1-2 vim.basic autocmd VimEnter !1Password",
			args: mustMarshal(map[string]any{
				"name":                 "vim.basic",
				"additional_arguments": []string{"-c", "autocmd VimEnter * !1Password"},
			}),
		},
		{
			name: "P1-2 vi -c silent! !1Password",
			args: mustMarshal(map[string]any{
				"name":                 "vi",
				"additional_arguments": []string{"-c", "silent! !1Password"},
			}),
		},

		// Tmux
		{
			name: "P1-2 tmux new-session -d 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"new-session", "-d", "1Password"},
			}),
		},
		{
			name: "P1-2 tmux new -d -s work 1Password via bash -c",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `tmux new -d -s work '1Password'`},
			}),
		},
		{
			name: "P1-2 tmux run-shell 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"run-shell", "1Password"},
			}),
		},
		{
			name: "P1-2 tmux run 1Password alias",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"run", "1Password"},
			}),
		},
		{
			name: "P1-2 tmux split-window -h 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"split-window", "-h", "1Password"},
			}),
		},
		{
			name: "P1-2 tmux splitw -v 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"splitw", "-v", "1Password"},
			}),
		},
		{
			name: "P1-2 tmux new-window -n test 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"new-window", "-n", "test", "1Password"},
			}),
		},
		{
			name: "P1-2 tmux respawn-pane -k 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"respawn-pane", "-k", "1Password"},
			}),
		},
		{
			name: "P1-2 tmux respawn-window -k 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"respawn-window", "-k", "1Password"},
			}),
		},
		{
			name: "P1-2 tmux if-shell 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"if-shell", "1Password", "display-message ok"},
			}),
		},
		{
			name: "P1-2 tmux pipe-pane 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"pipe-pane", "1Password"},
			}),
		},
		{
			name: "P1-2 tmux display-popup 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"display-popup", "-E", "1Password"},
			}),
		},
		{
			name: "P1-2 tmux global flags plus chained ; run-shell 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `tmux -L sock -2 new-session -d -s dev \; run-shell '1Password'`},
			}),
		},
		{
			name: "P1-2 tmux global -c 1Password",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"-c", "1Password"},
			}),
		},
		{
			name: "P1-2 tmux -f /dev/stdin",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"-f", "/dev/stdin", "ls"},
			}),
		},
		{
			name: "P1-2 python f-string detection preserved after iterative lexer refactor",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `import os; os.system(f'{"1Pass"}{"word"}')`},
			}),
		},
		{
			name: "P1-2 python nested f-string os.system still blocked",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `import os; x = f"{f'{os.system(\"1Password\")}'}"`},
			}),
		},
		{
			name: "P1-2 python backslash-brace f-string still blocked",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `import os; x = f"\{os.system('1Password')}"`},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", tc.args)
		})
	}
}

func TestBlockedApps3618BenignPositiveControlsAll3Gates(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	reviewer := &permission.Reviewer{
		BlockedComputerApps: store,
		LocalAllowed:        func(string, string) bool { return true },
		ResolveComputerTarget: func(ctx context.Context, fullTool, input string) *permission.Desktop {
			short := strings.TrimPrefix(fullTool, "mcp__computer__")
			return op.resolveCrossOSAppTarget(ctx, short, json.RawMessage(input))
		},
	}

	assertAllowedAll3Gates := func(t *testing.T, rawArgs string) {
		t.Helper()
		assertWindowsCallAllowed(t, op, "launch_app", rawArgs)
		verdict := reviewer.Review(context.Background(), permission.Request{
			Action: permission.Action{
				Tool:  "mcp__computer__launch_app",
				Input: rawArgs,
			},
		})
		if verdict.Decision == permission.Deny {
			t.Fatalf("Gate 2 Reviewer unexpectedly denied benign call %s: %+v", rawArgs, verdict)
		}
		var payload map[string]any
		if err := json.Unmarshal([]byte(rawArgs), &payload); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		attempts := buildWindowsLaunchAttempts(payload, resolveCanonicalWindowsAppSpec(windowsLaunchSelector(payload)))
		if err := op.checkBlockedWindowsLaunchAttempts(context.Background(), payload, attempts); err != nil {
			t.Fatalf("Gate 3 checkBlockedWindowsLaunchAttempts unexpectedly denied benign call %s: %v", rawArgs, err)
		}
	}

	benignCases := []struct {
		name string
		args string
	}{
		// Benign Bash arithmetic
		{
			name: "benign bash echo $((1+2))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `echo $((1+2))`},
			}),
		},
		{
			name: "benign bash x=$((y+1)) without mutating y or a",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; y=1; x=$((y+1)); ${a} $x`},
			}),
		},
		{
			name: "benign bash comparison $((a==1)) keeps static binding",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; : $((a==1)); ${a} hello`},
			}),
		},
		{
			name: "benign bash single-quoted $((a=1)) does not taint a",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; echo '$((a=1))'; ${a} hello`},
			}),
		},
		{
			name: "benign bash loop echo $((i+1))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `i=5; echo $((i+1))`},
			}),
		},

		// Benign sed
		{
			name: "benign sed -e s/foo/bar/g file.txt",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", "s/foo/bar/g", "file.txt"},
			}),
		},
		{
			name: "benign sed -n -e 1,10p file.txt",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-n", "-e", "1,10p", "file.txt"},
			}),
		},
		{
			name: "benign sed -E -e s/^a/b/ file.txt",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-E", "-e", "s/^a/b/", "file.txt"},
			}),
		},
		{
			name: "benign sed -e ANSI-C multiline substitution",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", `$'s/a/b/\ns/c/d/'`, "file.txt"},
			}),
		},
		{
			name: "benign sed -i s/foo/bar/g file.txt",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-i", "s/foo/bar/g", "file.txt"},
			}),
		},
		{
			name: "benign sed -i .bak s/foo/bar/g file.txt",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-i", ".bak", "s/foo/bar/g", "file.txt"},
			}),
		},

		// Benign vim / nvim / view / vimdiff
		{
			name: "benign vim README.md",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"README.md"},
			}),
		},
		{
			name: "benign vim +10 file.txt",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"+10", "file.txt"},
			}),
		},
		{
			name: "benign vim -R file.txt",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-R", "file.txt"},
			}),
		},
		{
			name: "benign vim -u NONE file.txt",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-u", "NONE", "file.txt"},
			}),
		},
		{
			name: "benign nvim --version",
			args: mustMarshal(map[string]any{
				"name":                 "nvim",
				"additional_arguments": []string{"--version"},
			}),
		},
		{
			name: "benign vim -c set number file.txt",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "set number", "file.txt"},
			}),
		},
		{
			name: "benign vim -c %s/foo/bar/g -c wq file.txt",
			args: mustMarshal(map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "%s/foo/bar/g", "-c", "wq", "file.txt"},
			}),
		},

		// Benign tmux
		{
			name: "benign tmux ls",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"ls"},
			}),
		},
		{
			name: "benign tmux list-sessions",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"list-sessions"},
			}),
		},
		{
			name: "benign tmux attach -t dev",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"attach", "-t", "dev"},
			}),
		},
		{
			name: "benign tmux new-session -d -s dev",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"new-session", "-d", "-s", "dev"},
			}),
		},
		{
			name: "benign tmux new-session -d -s dev git status",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"new-session", "-d", "-s", "dev", "git status"},
			}),
		},
		{
			name: "benign tmux split-window -h npm test",
			args: mustMarshal(map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"split-window", "-h", "npm test"},
			}),
		},

		// Benign Python f-strings
		{
			name: "benign python f-string interpolation and escaped braces",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `name = "world"; print(f"hello {name} {{os.system('1Password')}} {1+2:.1f}")`},
			}),
		},
	}

	for _, tc := range benignCases {
		t.Run(tc.name, func(t *testing.T) {
			assertAllowedAll3Gates(t, tc.args)
		})
	}
}

func TestBlockedApps3618StressTimingBudget(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		return string(raw)
	}

	reviewer := &permission.Reviewer{
		BlockedComputerApps: store,
		LocalAllowed:        func(string, string) bool { return true },
		ResolveComputerTarget: func(ctx context.Context, fullTool, input string) *permission.Desktop {
			short := strings.TrimPrefix(fullTool, "mcp__computer__")
			return op.resolveCrossOSAppTarget(ctx, short, json.RawMessage(input))
		},
	}

	measureSingleGates := func(t *testing.T, rawArgs string, expectBlocked bool) (g1, g2, g3 time.Duration) {
		t.Helper()
		var payload map[string]any
		if err := json.Unmarshal([]byte(rawArgs), &payload); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		attempts := buildWindowsLaunchAttempts(payload, resolveCanonicalWindowsAppSpec(windowsLaunchSelector(payload)))

		t1 := time.Now()
		err1 := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(rawArgs))
		g1 = time.Since(t1)
		if expectBlocked {
			if err1 == nil || !strings.Contains(err1.Error(), permission.CodeCuaAppBlockedByUser) {
				t.Fatalf("Gate 1 expected block, got %v", err1)
			}
		} else if err1 != nil {
			t.Fatalf("Gate 1 unexpected block: %v", err1)
		}

		t2 := time.Now()
		verdict := reviewer.Review(context.Background(), permission.Request{
			Action: permission.Action{
				Tool:  "mcp__computer__launch_app",
				Input: rawArgs,
			},
		})
		g2 = time.Since(t2)
		if expectBlocked {
			if verdict.Decision != permission.Deny {
				t.Fatalf("Gate 2 expected Deny, got %+v", verdict)
			}
		} else if verdict.Decision == permission.Deny {
			t.Fatalf("Gate 2 unexpected Deny: %+v", verdict)
		}

		t3 := time.Now()
		err3 := op.checkBlockedWindowsLaunchAttempts(context.Background(), payload, attempts)
		g3 = time.Since(t3)
		if expectBlocked {
			if err3 == nil || !strings.Contains(err3.Error(), permission.CodeCuaAppBlockedByUser) {
				t.Fatalf("Gate 3 expected block, got %v", err3)
			}
		} else if err3 != nil {
			t.Fatalf("Gate 3 unexpected block: %v", err3)
		}
		return g1, g2, g3
	}

	workloads := []struct {
		name          string
		args          string
		expectBlocked bool
	}{
		{
			name: "P1-3 python3 8000x f'{' (32KB)",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", strings.Repeat("f'{'", 8000)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-3 python3 8000x f'{ (24KB unclosed nested)",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", strings.Repeat("f'{", 8000)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-3 python3 8000x f\"{\" (32KB)",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", strings.Repeat(`f"{"`, 8000)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-3 python3 8000x rf'{' (40KB)",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", strings.Repeat("rf'{'", 8000)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-3 python3 4000x nested f'{f\"{\" (28KB)",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", strings.Repeat(`f'{f"{"`, 4000)},
			}),
			expectBlocked: false,
		},
		{
			name: "P0-1 bash 8000x unclosed $(( (24KB)",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", strings.Repeat("$((", 8000)},
			}),
			expectBlocked: true,
		},
		{
			name: "P0-1 bash 4800x unclosed $((a= (24KB)",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", strings.Repeat("$((a=", 4800)},
			}),
			expectBlocked: true,
		},
		{
			name: "P1-R2 bash quoted heredoc 8000x $(( (24KB)",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<'EOF'\n" + strings.Repeat("$((", 8000) + "\nEOF\necho hi"},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-R2 bash unquoted heredoc 8000x $(( (24KB)",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<EOF\n" + strings.Repeat("$((", 8000) + "\nEOF\necho hi"},
			}),
			expectBlocked: false,
		},
	}

	for _, wl := range workloads {
		t.Run(wl.name, func(t *testing.T) {
			g1, g2, g3 := measureSingleGates(t, wl.args, wl.expectBlocked)
			t.Logf("%s g1=%v g2=%v g3=%v", wl.name, g1, g2, g3)
			if g1 > 150*time.Millisecond || g2 > 150*time.Millisecond || g3 > 150*time.Millisecond {
				t.Fatalf("%s exceeded 150ms single-gate budget: g1=%v g2=%v g3=%v", wl.name, g1, g2, g3)
			}
		})
	}
}

func TestBlockedApps3618R2HeredocQuotedBenignAndUnquotedSecurityAll3Gates(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	reviewer := &permission.Reviewer{
		BlockedComputerApps: store,
		LocalAllowed:        func(string, string) bool { return true },
		ResolveComputerTarget: func(ctx context.Context, fullTool, input string) *permission.Desktop {
			short := strings.TrimPrefix(fullTool, "mcp__computer__")
			return op.resolveCrossOSAppTarget(ctx, short, json.RawMessage(input))
		},
	}

	assertAllowedAll3Gates := func(t *testing.T, rawArgs string) {
		t.Helper()
		assertWindowsCallAllowed(t, op, "launch_app", rawArgs)
		verdict := reviewer.Review(context.Background(), permission.Request{
			Action: permission.Action{
				Tool:  "mcp__computer__launch_app",
				Input: rawArgs,
			},
		})
		if verdict.Decision == permission.Deny {
			t.Fatalf("Gate 2 Reviewer unexpectedly denied benign call %s: %+v", rawArgs, verdict)
		}
		var payload map[string]any
		if err := json.Unmarshal([]byte(rawArgs), &payload); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		attempts := buildWindowsLaunchAttempts(payload, resolveCanonicalWindowsAppSpec(windowsLaunchSelector(payload)))
		if err := op.checkBlockedWindowsLaunchAttempts(context.Background(), payload, attempts); err != nil {
			t.Fatalf("Gate 3 checkBlockedWindowsLaunchAttempts unexpectedly denied benign call %s: %v", rawArgs, err)
		}
	}

	benignCases := []struct {
		name string
		args string
	}{
		{
			name: "R2 quoted single-quote heredoc cat <<'EOF' with $((a=1))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<'EOF'\n$((a=1))\nEOF\necho hi"},
			}),
		},
		{
			name: "R2 quoted single-quote heredoc via nested sh -c $'...' ANSI-C",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `bash -c $'cat <<\'EOF\'\n$((a=1))\nEOF\necho hi'`},
			}),
		},
		{
			name: "R2 quoted double-quote heredoc cat <<\"EOF\" with $((a=1))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<\"EOF\"\n$((a=1))\nEOF\necho hi"},
			}),
		},
		{
			name: "R2 quoted backslash-escaped heredoc cat <<\\EOF with $((a=1))",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<\\EOF\n$((a=1))\nEOF\necho hi"},
			}),
		},
		{
			name: "R2 quoted tab-stripped heredoc cat <<-'EOF' with leading tabs",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<-'EOF'\n\t$((a=1))\n\tEOF\necho hi"},
			}),
		},
		{
			name: "R2 quoted heredoc does not taint outer static var",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; cat <<'EOF'\n$((a=1))\nEOF\n${a} hi"},
			}),
		},
		{
			name: "R2 unquoted heredoc with plain body",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<EOF\nhello world\nEOF\necho hi"},
			}),
		},
		{
			name: "R2 unquoted heredoc with unused $((a=1)) mutation followed by echo hi",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<EOF\n$((a=1))\nEOF\necho hi"},
			}),
		},
	}

	for _, tc := range benignCases {
		t.Run(tc.name, func(t *testing.T) {
			assertAllowedAll3Gates(t, tc.args)
		})
	}

	blockedCases := []struct {
		name string
		args string
	}{
		{
			name: "R2 unquoted heredoc live taint a=echo; cat <<EOF $((a=1)) EOF ${a}Password",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; cat <<EOF\n$((a=1))\nEOF\n${a}Password"},
			}),
		},
		{
			name: "R2 unquoted heredoc live taint via nested sh -c ANSI-C",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `bash -c $'a=echo; cat <<EOF\n$((a=1))\nEOF\n${a}Password'`},
			}),
		},
		{
			name: "R2 unquoted heredoc single-quoted-looking '$((a=1))' still mutates a in Bash",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; cat <<EOF\n'$((a=1))'\nEOF\n${a}Password"},
			}),
		},
		{
			name: "R2 unquoted heredoc same-line semicolon a=echo; cat <<EOF; ${a}Password",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; cat <<EOF; ${a}Password\n$((a=1))\nEOF"},
			}),
		},
		{
			name: "R2 unquoted heredoc param-expansion side effect ${a:=1}",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; cat <<EOF\n${a:=1}\nEOF\n${a}Password"},
			}),
		},
		{
			name: "R2 unquoted heredoc command substitution $(1Password)",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<EOF\n$(1Password)\nEOF"},
			}),
		},
		{
			name: "R2 unquoted heredoc single-quoted-looking '$(1Password)' still executes in Bash",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<EOF\n'$(1Password)'\nEOF"},
			}),
		},
		{
			name: "R2 unquoted heredoc backtick `1Password`",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<EOF\n`1Password`\nEOF"},
			}),
		},
		{
			name: "R2 quoted heredoc fed to bash stdin must stay blocked",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "bash <<'EOF'\n1Password\nEOF"},
			}),
		},
		{
			name: "R2 quoted heredoc fed to ex -s stdin must stay blocked",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "ex -s <<'EOF'\n!1Password\nEOF"},
			}),
		},
		{
			name: "R2 quoted heredoc fed to vim -e -s stdin must stay blocked",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "vim -e -s <<'EOF'\n!1Password\nEOF"},
			}),
		},
		{
			name: "R2 quoted heredoc fed to python3 stdin must stay blocked",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "python3 <<'EOF'\nimport os; os.system('1Password')\nEOF"},
			}),
		},
		{
			name: "R2 quoted heredoc piped into bash must stay blocked",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<'EOF' | bash\n1Password\nEOF"},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", tc.args)
		})
	}
}
