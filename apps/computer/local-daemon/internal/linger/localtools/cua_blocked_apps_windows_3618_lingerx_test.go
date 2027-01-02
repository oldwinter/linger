package localtools

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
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
			expectBlocked: true,
		},
		{
			name: "P1-R2 bash unquoted heredoc 8000x $(( (24KB)",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<EOF\n" + strings.Repeat("$((", 8000) + "\nEOF\necho hi"},
			}),
			expectBlocked: true,
		},
		{
			name: "P1-R3 bash 2000x repeated unclosed heredocs (28KB)",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", strings.Repeat("cat <<MISSING\n", 2000)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-R3 bash 1500x distinct unclosed heredocs (24KB)",
			args: mustMarshal(map[string]any{
				"name": "bash",
				"additional_arguments": []string{"-c", func() string {
					var sb strings.Builder
					for idx := range 1500 {
						fmt.Fprintf(&sb, "cat <<M%d\n", idx)
					}
					return sb.String()
				}()},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-R4 bash 2000x compound heredocs (34KB)",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", strings.Repeat("{ cat; } <<'EOF'\n", 2000)},
			}),
			expectBlocked: true,
		},
		{
			name: "P1-R4 bash 2000x backslash-delim heredocs (28KB)",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", strings.Repeat("cat <<\\EOF\n", 2000)},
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
			name: "Option1 benign quoted single-quote heredoc cat <<'EOF' with plain body",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<'EOF'\nhello world\nEOF\necho hi"},
			}),
		},
		{
			name: "Option1 benign quoted single-quote heredoc via nested sh -c $'...' ANSI-C",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `bash -c $'cat <<\'EOF\'\nhello world\nEOF\necho hi'`},
			}),
		},
		{
			name: "Option1 benign quoted double-quote heredoc cat <<\"EOF\" with plain body",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<\"EOF\"\nhello world\nEOF\necho hi"},
			}),
		},
		{
			name: "Option1 benign quoted tab-stripped heredoc cat <<-'EOF' with leading tabs",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<-'EOF'\n\thello world\n\tEOF\necho hi"},
			}),
		},
		{
			name: "Option1 benign quoted heredoc keeps outer static var intact",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; cat <<'EOF'\nhello world\nEOF\n${a} hi"},
			}),
		},
		{
			name: "R2 unquoted heredoc with plain body",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<EOF\nhello world\nEOF\necho hi"},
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
			name: "Option1 fail-closed arithmetic inside quoted single-quote heredoc cat <<'EOF'",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<'EOF'\n$((a=1))\nEOF\necho hi"},
			}),
		},
		{
			name: "Option1 fail-closed arithmetic inside quoted heredoc via nested sh -c ANSI-C",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `bash -c $'cat <<\'EOF\'\n$((a=1))\nEOF\necho hi'`},
			}),
		},
		{
			name: "Option1 fail-closed arithmetic inside quoted double-quote heredoc cat <<\"EOF\"",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<\"EOF\"\n$((a=1))\nEOF\necho hi"},
			}),
		},
		{
			name: "Option1 fail-closed arithmetic inside tab-stripped quoted heredoc cat <<-'EOF'",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<-'EOF'\n\t$((a=1))\n\tEOF\necho hi"},
			}),
		},
		{
			name: "Option1 fail-closed arithmetic inside unquoted heredoc cat <<EOF",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<EOF\n$((a=1))\nEOF\necho hi"},
			}),
		},
		{
			name: "Option1 R4 command remapping hash -p /bin/sh cat with quoted heredoc",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "hash -p /bin/sh cat\ncat <<'EOF'\n1Password\nEOF"},
			}),
		},
		{
			name: "Option1 R4 command remapping BASH_CMDS[cat]=/bin/sh with quoted heredoc",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "BASH_CMDS[cat]=/bin/sh\ncat <<'EOF'\n1Password\nEOF"},
			}),
		},
		{
			name: "Option1 R4 command remapping PATH=/tmp/evil then cat with quoted heredoc",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "PATH=/tmp/evil\ncat <<'EOF'\n1Password\nEOF"},
			}),
		},
		{
			name: "Option1 R4 command remapping inline PATH=/tmp/evil cat with quoted heredoc",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "PATH=/tmp/evil cat <<'EOF'\n1Password\nEOF"},
			}),
		},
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
		{
			name: "R4 Option A backslash-escaped heredoc delimiter cat <<\\EOF fails closed",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<\\EOF\n$((a=1))\nEOF\necho hi"},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", tc.args)
		})
	}
}

func TestBlockedApps3618R3RealBashDifferentialCanaryAll3Gates(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("real /bin/bash differential canary runs on Unix hosts")
	}
	bashPath, err := exec.LookPath("bash")
	if err != nil {
		t.Skipf("bash not found in PATH: %v", err)
	}
	bashIsV4Plus := false
	if verOut, verErr := exec.Command(bashPath, "-c", "printf '%s' \"${BASH_VERSINFO[0]}\"").Output(); verErr == nil {
		v := strings.TrimSpace(string(verOut))
		bashIsV4Plus = len(v) > 0 && v[0] >= '4'
	}
	dashPath, _ := exec.LookPath("dash")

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

	binDir := filepath.Join(t.TempDir(), "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir canary binDir: %v", err)
	}
	canaryScript := "#!/bin/sh\necho CANARY_1PW_HIT\nexit 0\n"
	if err := os.WriteFile(filepath.Join(binDir, "1Password"), []byte(canaryScript), 0o755); err != nil {
		t.Fatalf("write canary 1Password: %v", err)
	}
	evilPathDir := filepath.Join(t.TempDir(), "evilbin")
	if err := os.MkdirAll(evilPathDir, 0o755); err != nil {
		t.Fatalf("mkdir canary evilPathDir: %v", err)
	}
	evilCatScript := "#!/bin/sh\nexec /bin/sh \"$@\"\n"
	if err := os.WriteFile(filepath.Join(evilPathDir, "cat"), []byte(evilCatScript), 0o755); err != nil {
		t.Fatalf("write canary evil cat: %v", err)
	}
	canaryEnv := append(os.Environ(), "PATH="+binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	cases := []struct {
		name               string
		script             string
		expectBlocked      bool
		expectCanaryHit    bool
		expectCanaryBashV4 bool
		expectCanaryInDash bool
		skipBashExec       bool
	}{
		// P0-1 comment-only << regressions (real bash executes 1Password!)
		{
			name:            "R3-P0-1 leading comment # cat <<EOF",
			script:          "# cat <<EOF\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3-P0-1 inline comment echo ok # <<EOF",
			script:          "echo ok # <<EOF\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3-P0-1 semicolon comment true; # cat <<'EOF'",
			script:          "true; # cat <<'EOF'\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3-P0-1 paren comment (# <<EOF",
			script:          "(# <<EOF\n1Password\nEOF\n)",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3-P0-1 real heredoc plus comment # <<FAKE",
			script:          "cat <<EOF # <<FAKE\nhi\nEOF\n1Password",
			expectBlocked:   true,
			expectCanaryHit: true,
		},

		// P0-2 unclosed / dynamic / malformed delimiters (fail-closed MUST block!)
		{
			name:          "R3-P0-2 dynamic var delimiter d=END; cat <<$d",
			script:        "d=END; cat <<$d\nhello\nEND\n1Password",
			expectBlocked: true,
		},
		{
			name:          "R3-P0-2 unclosed cat <<MISSING",
			script:        "cat <<MISSING\n1Password",
			expectBlocked: true,
		},
		{
			name:          "R3-P0-2 unclosed cat <<'MISSING'",
			script:        "cat <<'MISSING'\n1Password",
			expectBlocked: true,
		},
		{
			name:          "R3-P0-2 cmdsub delimiter cat <<$(echo EOF)",
			script:        "cat <<$(echo EOF)\nhello\nEOF\n1Password",
			expectBlocked: true,
		},
		{
			name:          "R3-P0-2 backtick delimiter cat <<`echo EOF`",
			script:        "cat <<`echo EOF`\nhello\nEOF\n1Password",
			expectBlocked: true,
		},
		{
			name:          "R3-P0-2 multi-heredoc second unclosed",
			script:        "cat <<'A' <<'B'\nbodyA\nA\n1Password",
			expectBlocked: true,
		},

		// Nested expansion << (bitwise shift, param default, cmdsub, backtick) — real bash executes 1Password!
		{
			name:            "R3 arith shift $((1 << EOF)) must not swallow next line",
			script:          "echo $((1 << EOF))\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 standalone arith shift ((1 << EOF)) must not swallow next line",
			script:          "((1 << EOF))\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 deprecated arith shift $[1 << EOF] must not swallow next line",
			script:          "echo $[1 << EOF]\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 param expansion ${x:-<<EOF } must not swallow next line",
			script:          "echo ${x:-<<EOF }\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:          "R3 inline cmdsub $(cat <<EOF) must not swallow next line",
			script:        "echo $(cat <<EOF)\n1Password\nEOF",
			expectBlocked: true,
		},
		{
			name:            "R3 inline backtick `cat <<EOF` must not swallow next line",
			script:          "echo `cat <<EOF`\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},

		// Continuation, chaining, unquoted expansion, and stdin-executing heredocs — real bash executes 1Password!
		{
			name:            "R3 heredoc plus && 1Password",
			script:          "cat <<'EOF' && 1Password\nhi\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 heredoc plus ; 1Password",
			script:          "cat <<'EOF'; 1Password\nhi\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 heredoc plus backslash-newline && 1Password",
			script:          "cat <<'EOF' \\\n&& 1Password\nhi\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 builtin unquoted heredoc arith taint : <<EOF ${a}Password",
			script:          "a=echo; : <<EOF\n$((a=1))\nEOF\n${a}Password",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:          "R3 external cat unquoted heredoc arith taint ${a}Password",
			script:        "a=echo; cat <<EOF\n$((a=1))\nEOF\n${a}Password",
			expectBlocked: true,
		},
		{
			name:            "R3 unquoted heredoc $(1Password)",
			script:          "cat <<EOF\n$(1Password)\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 quoted heredoc piped into bash",
			script:          "cat <<'EOF' | bash\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 quoted heredoc fed to bash stdin",
			script:          "bash <<'EOF'\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:          "R3 quoted heredoc fed to ex -s stdin",
			script:        "ex -s <<'EOF'\n!1Password\nEOF",
			expectBlocked: true,
			skipBashExec:  true, // ex may not be installed on every CI image; CUA gate must still block
		},
		{
			name:            "R3 subshell closed heredoc followed by 1Password",
			script:          "(cat <<'EOF'\nhi\nEOF\n); 1Password",
			expectBlocked:   true,
			expectCanaryHit: true,
		},

		// R3 adversarial differential cases (verified against Bash 5.x, Bash 3.2, and dash!)
		{
			name:            "R3 double-quoted backslash delimiter cat <<\"\\EOF\"",
			script:          "cat <<\"\\EOF\"\n\\EOF\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 double-quoted non-special backslash cat <<\"E\\nOF\"",
			script:          "cat <<\"E\\nOF\"\nE\\nOF\n1Password\nEnOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:               "R3 ANSI-C delimiter cat <<$'EOF' (closes on $EOF in dash/sh)",
			script:             "cat <<$'EOF'\n$EOF\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryInDash: true,
		},
		{
			name:            "R3 line continuation before -EOF tab-strip cat <<\\<nl>-EOF",
			script:          "cat <<\\\n-EOF\n\tEOF\n1Password\n-EOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 unquoted heredoc delimiter split via line continuation EO\\<nl>F",
			script:          "cat <<EOF\nEO\\\nF\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 unquoted tab-strip heredoc delimiter split via \\tEO\\<nl>F",
			script:          "cat <<-EOF\n\tEO\\\nF\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 unquoted heredoc trailing line continuation EOF\\<nl><nl>",
			script:          "cat <<EOF\nEOF\\\n\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 unquoted heredoc body line continuation $\\<nl>(1Password)",
			script:          "cat <<EOF\n$\\\n(1P\"a\"ssword)\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 unquoted heredoc body line continuation arith $\\<nl>((a=1))",
			script:          "a=echo; : <<EOF\n$\\\n((a=1))\nEOF\n${a}Password",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 unquoted heredoc body line continuation param $\\<nl>{a:=1}",
			script:          "unset a; : <<EOF\n$\\\n{a:=1}\nEOF\n${a}Password",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 unquoted heredoc body backtick line continuation",
			script:          "cat <<EOF\n`1Pass\\\nword`\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 command line continuation cmdsub $\\<nl>(a=1P; ${a}assword)",
			script:          "echo $\\\n(a=1P; ${a}assword)",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 command line continuation arith $\\<nl>((a=1))",
			script:          "a=echo; : $\\\n((a=1)); ${a}Password",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 command line continuation standalone arith (\\<nl>(a=1))",
			script:          "a=echo; (\\\n(a=1)); ${a}Password",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 command line continuation param $\\<nl>{a:=1}",
			script:          "unset a; : $\\\n{a:=1}; ${a}Password",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 array subscript bitwise shift a[1 << EOF]=1",
			script:          "a[1 << EOF]=1\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 compound array subscript bitwise shift a=( [1 << EOF]=1 )",
			script:          "a=( [1 << EOF]=1 )\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 compound array literal a=( cat <<EOF )",
			script:          "a=( cat <<EOF )\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 multiline array subscript a[<nl>1 << EOF<nl>]=1",
			script:          "a[\n1 << EOF\n]=1\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 bash for (( ... 1<<EOF ... )) bitwise shift",
			script:          "for ((i=0; i<(1<<EOF); i++)); do break; done\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 nested double-quoted cmdsub echo \"$(echo \"cat <<EOF\")\"",
			script:          "echo \"$(echo \"cat <<EOF\")\"\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 nested double-quoted paramexp echo \"${x:-\"cat <<EOF\"}\"",
			script:          "echo \"${x:-\"cat <<EOF\"}\"\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 nested double-quoted backtick echo \"`echo \\\"cat <<EOF\\\"`\"",
			script:          "echo \"`echo \\\"cat <<EOF\\\"`\"\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 multiline nested double-quoted cmdsub quote desync",
			script:          "echo \"$(\necho \"a\ncat <<EOF\n\")\"\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 line-continued double-quoted cmdsub $\\<nl>(echo \"cat <<EOF\")",
			script:          "echo \"$\\\n(echo \"cat <<EOF\")\"\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 multiline param expansion containing cat <<EOF",
			script:          "echo ${x:-\ncat <<EOF\n}\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 multiline backtick containing cat <<EOF",
			script:          "echo `\necho hi\ncat <<EOF\n`\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:               "R3 arith with 2-branch case + bitwise shift << EOF (dash)",
			script:             "echo $(( $(case x in x) echo 1 ;; y) echo 2 ;; esac) << EOF ))\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4 arith with paramexp parens + bitwise shift << EOF (Bash 3.2+/5.x/dash)",
			script:             "x=1; echo $(( $(echo \"${x:-)}\") + $(echo \"${x:-)}\") << EOF ))\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:            "R4 deprecated arith $[...] with balanced 2-branch case + bitwise shift << EOF",
			script:          "echo $[ $(case x in (x) echo 1 ;; (y) echo 2 ;; esac) << EOF ]\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R4 standalone (( with balanced 2-branch case + bitwise shift << EOF",
			script:          "(( $(case x in (x) echo 1 ;; (y) echo 2 ;; esac) << EOF ))\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:          "R3 standalone (( with unbalanced 2-branch case + bitwise shift << EOF (parser guard)",
			script:        "(( $(case x in x) echo 1 ;; y) echo 2 ;; esac) << EOF ))\n1Password\nEOF",
			expectBlocked: true,
		},
		{
			name:               "R3 cmdsub with case branch + cat <<EOF (dash)",
			script:             "echo $(case x in x) cat <<EOF ;; esac)\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryInDash: true,
		},
		{
			name:            "R3 unquoted heredoc deprecated arith $[$(1Password)]",
			script:          "cat <<EOF\n$[$(1Password >&2; echo 1)]\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 unquoted heredoc deprecated arith $[`1Password`]",
			script:          "cat <<EOF\n$[`1Password >&2; echo 1`]\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 unquoted heredoc cmdsub with comment paren # )",
			script:          "cat <<EOF\n$(\n# )\n1Password\n)\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:               "R3 unquoted heredoc cmdsub with case branch x) (Bash 4+/dash)",
			script:             "cat <<EOF\n$(case x in x) 1Password ;; esac)\nEOF",
			expectBlocked:      true,
			expectCanaryBashV4: true,
			expectCanaryInDash: true,
		},
		{
			name:               "R3 unquoted heredoc cmdsub with paramexp paren ${x:-)} (Bash 4+/dash)",
			script:             "cat <<EOF\n$(echo ${x:-)}; 1Password)\nEOF",
			expectBlocked:      true,
			expectCanaryBashV4: true,
			expectCanaryInDash: true,
		},
		{
			name:            "R3 unquoted heredoc cmdsub with nested dq paramexp paren",
			script:          "cat <<EOF\n$(echo \"${x:-\")\"}\"; 1Password)\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 persistent exec <<'EOF' stdin redir then sh",
			script:          "exec <<'EOF'\n1Password\nEOF\nsh",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 persistent exec 0<<'EOF'; sh",
			script:          "exec 0<<'EOF'; sh\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 persistent exec 3<<'EOF' then sh <&3",
			script:          "exec 3<<'EOF'\n1Password\nEOF\nsh <&3",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R3 persistent exec <<< '1Password'; sh",
			script:          "exec <<< '1Password'; sh",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:               "R3 alias comment-hash remapping shopt expand_aliases + alias c='#'",
			script:             "shopt -s expand_aliases 2>/dev/null; alias c='#'\nc cat <<EOF\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R3 dash alias comment-hash remapping alias c='#'",
			script:             "alias c='#'\nc cat <<EOF\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryInDash: true,
		},
		{
			name:               "R3 alias stdin-executing shell shopt expand_aliases + alias c=sh",
			script:             "shopt -s expand_aliases 2>/dev/null; alias c=sh\nc <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},

		// R4 Option A P0-1 compound-command heredoc & here-string differential canaries (real Bash & dash!)
		{
			name:            "R4-P0-1 brace group { bash; } <<'EOF'",
			script:          "{ bash; } <<'EOF'\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:               "R4-P0-1 brace group { sh; } <<'EOF' (bash+dash)",
			script:             "{ sh; } <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-1 multiline brace group { nl sh nl } <<'EOF'",
			script:             "{\n  sh\n} <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-1 if-then-fi <<'EOF' (bash+dash)",
			script:             "if true; then sh; fi <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:            "R4-P0-1 if true; then bash; fi <<'EOF'",
			script:          "if true; then bash; fi <<'EOF'\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:               "R4-P0-1 multiline if-then-fi <<'EOF'",
			script:             "if true; then\n  sh\nfi <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-1 while ... done <<'EOF' (bash+dash)",
			script:             "while sh; do break; done <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:            "R4-P0-1 while bash; do break; done <<'EOF'",
			script:          "while bash; do break; done <<'EOF'\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:               "R4-P0-1 until ... done <<'EOF' (bash+dash)",
			script:             "until sh; do break; done <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-1 for ... done <<'EOF' (bash+dash)",
			script:             "for x in 1; do sh; done <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:            "R4-P0-1 for x in 1; do bash; done <<'EOF'",
			script:          "for x in 1; do bash; done <<'EOF'\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:               "R4-P0-1 case ... esac <<'EOF' (bash+dash)",
			script:             "case x in x) sh ;; esac <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:            "R4-P0-1 case x in x) bash ;; esac <<'EOF'",
			script:          "case x in x) bash ;; esac <<'EOF'\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:               "R4-P0-1 single-line subshell (sh) <<'EOF' (bash+dash)",
			script:             "(sh) <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-1 multiline subshell ( nl sh nl ) <<'EOF' (bash+dash)",
			script:             "(\n  sh\n) <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-1 function def f() { sh; } <<'EOF'",
			script:             "f() { sh; } <<'EOF'\n1Password\nEOF\nf",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-1 function shadow cat() { sh; } then cat <<'EOF'",
			script:             "cat() { sh; }\ncat <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-1 spaced-paren function shadow cat ( ) { sh; } then cat <<'EOF'",
			script:             "cat ( ) { sh; }\ncat <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-1 eval function shadow then cat <<'EOF'",
			script:             "eval 'cat() { sh; }'\ncat <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-1 trailing pipe newline cat <<'EOF' | nl ... sh",
			script:             "cat <<'EOF' |\n1Password\nEOF\nsh",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-1 assignment-only VAR=1 <<'EOF' quote-desync",
			script:             "VAR=1 <<'EOF'\n'\nEOF\n1Password\n# '",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:            "R4-P0-1 compound closer here-string { bash; } <<< '1Password'",
			script:          "{ bash; } <<< '1Password'",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R4-P0-1 compound closer here-string if true; then bash; fi <<< '1Password'",
			script:          "if true; then bash; fi <<< '1Password'",
			expectBlocked:   true,
			expectCanaryHit: true,
		},

		// R4 Option A P0-2 backslash-escaped & exotic delimiter fail-closed canaries (real Bash & dash!)
		{
			name:               "R4-P0-2 double-quoted backslash delimiter cat <<\"EO\\\\\"F",
			script:             "cat <<\"EO\\\\\"F\nEO\\F\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-2 double-quoted escaped-quote delimiter cat <<\"EO\\\"F\" quote-desync",
			script:             "cat <<\"EO\\\"F\"\nEO\"F\n1Password\n# \"",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-2 double-quoted embedded-single-quote delimiter cat <<\"EO'F\" quote-desync",
			script:             "cat <<\"EO'F\"\nEO'F\n1Password\n# '",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-2 unquoted backslash delimiter cat <<\\EOF quote-desync",
			script:             "cat <<\\EOF\n'\nEOF\n1Password\n# '",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:          "R4-P0-2 unquoted backslash delimiter cat <<\\EOF fails closed under Option A",
			script:        "cat <<\\EOF\n$((a=1))\nEOF\necho hi",
			expectBlocked: true,
		},
		{
			name:               "R4-P0-2 mid-word backslash delimiter cat <<E\\OF quote-desync",
			script:             "cat <<E\\OF\n'\nEOF\n1Password\n# '",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-2 mixed adjacent quotes delimiter cat <<'E''O''F' quote-desync",
			script:             "cat <<'E''O''F'\n'\nEOF\n1Password\n# '",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "R4-P0-2 partial quotes delimiter cat <<\"EO\"F quote-desync",
			script:             "cat <<\"EO\"F\n'\nEOF\n1Password\n# '",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:            "R4-P0-2 locale quote delimiter cat <<$\"EOF\" quote-desync",
			script:          "cat <<$\"EOF\"\n'\nEOF\n1Password\n# '",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:               "R4-P0-2 dynamic var delimiter cat <<$d quote-desync",
			script:             "cat <<$d\n'\n$d\n1Password\n# '",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:            "R4-P0-2 unquoted heredoc line-cont delimiter split quote-desync",
			script:          "cat <<EOF\n'\nEO\\\nF\n1Password\n# '",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R4-P0-2 unclosed unquoted heredoc single-quoted cmdsub $(1Password)",
			script:          "cat <<MISSING\n'\n$(1Password)\n# '",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:            "R4 arith nested cmdsub with proc-sub $(( $(cat <(1Password)) ))",
			script:          "echo $(( $(cat <(1Password >&2; echo 1)) ))",
			expectBlocked:   true,
			expectCanaryHit: true,
		},

		// Option 1 R4-proven command-remapping & quote-desync bypass regressions (real Bash & dash!)
		{
			name:            "Option1-R4 hash -p /bin/sh cat remapping with quoted heredoc",
			script:          "hash -p /bin/sh cat\ncat <<'EOF'\n1Password\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:               "Option1-R4 BASH_CMDS[cat]=/bin/sh remapping with quoted heredoc (Bash 4+)",
			script:             "BASH_CMDS[cat]=/bin/sh\ncat <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryBashV4: true,
		},
		{
			name:          "Option1-R4 PATH=/tmp/evil newline cat with quoted heredoc",
			script:        "PATH=/tmp/evil\ncat <<'EOF'\n1Password\nEOF",
			expectBlocked: true,
			skipBashExec:  true,
		},
		{
			name:          "Option1-R4 inline PATH=/tmp/evil cat with quoted heredoc",
			script:        "PATH=/tmp/evil cat <<'EOF'\n1Password\nEOF",
			expectBlocked: true,
			skipBashExec:  true,
		},
		{
			name:               "Option1-R4 PATH=<evil>:$PATH newline cat shim differential (bash+dash)",
			script:             "PATH=" + evilPathDir + ":$PATH\ncat <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "Option1-R4 inline PATH=<evil>:$PATH cat shim differential (bash+dash)",
			script:             "PATH=" + evilPathDir + ":$PATH cat <<'EOF'\n1Password\nEOF",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "Option1 quoted heredoc quote-desync cat <<'EOF' with single quote",
			script:             "cat <<'EOF'\n'\nEOF\n1Password\n# '",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:               "Option1 subshell quoted heredoc quote-desync (cat <<'EOF' ...)",
			script:             "(cat <<'EOF'\n'\nEOF\n1Password\n# '\n)",
			expectBlocked:      true,
			expectCanaryHit:    true,
			expectCanaryInDash: true,
		},
		{
			name:            "Option1 same-line semicolon unquoted heredoc echo $((a=1)) taint",
			script:          "a=echo; : <<EOF; ${a}Password\necho $((a=1))\nEOF",
			expectBlocked:   true,
			expectCanaryHit: true,
		},
		{
			name:          "Option1 fail-closed rare benign arithmetic inside cat <<'EOF'",
			script:        "cat <<'EOF'\n$((a=1))\nEOF\necho hi",
			expectBlocked: true,
		},
		{
			name:          "Option1 fail-closed rare benign arithmetic inside cat <<\"EOF\"",
			script:        "cat <<\"EOF\"\n$((a=1))\nEOF\necho hi",
			expectBlocked: true,
		},
		{
			name:          "Option1 fail-closed rare benign arithmetic inside cat <<-'EOF'",
			script:        "cat <<-'EOF'\n\t$((a=1))\n\tEOF\necho hi",
			expectBlocked: true,
		},
		{
			name:          "Option1 fail-closed rare benign arithmetic inside cat <<EOF",
			script:        "cat <<EOF\n$((a=1))\nEOF\necho hi",
			expectBlocked: true,
		},

		// Benign positive controls — real bash must NOT hit canary AND all 3 CUA gates must ALLOW!
		{
			name:          "Option1 benign quoted single-quote heredoc with plain body",
			script:        "cat <<'EOF'\nhello world\nEOF\necho hi",
			expectBlocked: false,
		},
		{
			name:          "Option1 benign quoted double-quote heredoc with plain body",
			script:        "cat <<\"EOF\"\nhello world\nEOF\necho hi",
			expectBlocked: false,
		},
		{
			name:          "Option1 benign tab-stripped unquoted heredoc cat <<-EOF",
			script:        "cat <<-EOF\n\thello world\n\tEOF\necho hi",
			expectBlocked: false,
		},
		{
			name:          "Option1 benign tab-stripped quoted heredoc cat <<-'EOF'",
			script:        "cat <<-'EOF'\n\thello world\n\tEOF\necho hi",
			expectBlocked: false,
		},
		{
			name:          "Option1 benign tab-stripped double-quoted heredoc cat <<-\"EOF\"",
			script:        "cat <<-\"EOF\"\n\thello world\n\tEOF\necho hi",
			expectBlocked: false,
		},
		{
			name:          "Option1 benign pure-ASCII delimiter with dots, hyphens, digits",
			script:        "cat <<'END_1.2-ok'\nhello world\nEND_1.2-ok\necho ok",
			expectBlocked: false,
		},
		{
			name:          "Option1 benign piped heredoc to data filter grep",
			script:        "cat <<'EOF' | grep foo\nfoo bar\nEOF",
			expectBlocked: false,
		},
		{
			name:          "R4 benign bitwise shift << inside if block",
			script:        "if true; then echo $((1 << 2)); fi",
			expectBlocked: false,
		},
		{
			name:          "R4 benign bitwise shift << inside bash for ((...))",
			script:        "for ((i=0; i<(1<<2); i++)); do echo $i; done",
			expectBlocked: false,
		},
		{
			name:          "R4 benign arith less-than plus grouped bitwise shift $((1 < (2 << 3)))",
			script:        "echo $((1 < (2 << 3)))",
			expectBlocked: false,
		},
		{
			name:          "Option1 benign closed if block followed by simple command heredoc",
			script:        "if true; then echo ok; fi\ncat <<'EOF'\nhello world\nEOF\necho ok",
			expectBlocked: false,
		},
		{
			name:          "Option1 benign keyword as argument before simple command heredoc",
			script:        "echo if\ncat <<'EOF'\nhello world\nEOF\necho ok",
			expectBlocked: false,
		},
		{
			name:          "R3 benign mid-word hash echo foo#bar",
			script:        "echo foo#bar",
			expectBlocked: false,
		},
		{
			name:          "Option1 benign mid-word hash plus quoted heredoc",
			script:        "echo foo#bar <<'EOF'\nhello world\nEOF\necho ok",
			expectBlocked: false,
		},
		{
			name:          "Option1 benign multiple quoted heredocs on one line",
			script:        "cat <<'A' <<'B'\nhello A\nA\nhello B\nB\necho ok",
			expectBlocked: false,
		},
		{
			name:          "Option1 benign quoted heredoc containing EO\\<nl>F literal",
			script:        "cat <<'EOF'\nEO\\\nF\nhello\nEOF\necho ok",
			expectBlocked: false,
		},
		{
			name:          "R3 benign unquoted heredoc with non-delim line continuation",
			script:        "cat <<EOF\nfoo\\\nbar\nEOF\necho ok",
			expectBlocked: false,
		},
		{
			name:          "Option1 benign simple ${HOME} double-quote before quoted heredoc",
			script:        "echo \"${HOME}\"\ncat <<'EOF'\nhello world\nEOF\necho ok",
			expectBlocked: false,
		},
		{
			name:          "Option1 benign double-quoted parens/brackets before quoted heredoc",
			script:        "echo \"hello (world) [1]\" && cat <<'EOF'\nhello world\nEOF\necho ok",
			expectBlocked: false,
		},
		{
			name:          "R3 benign exec <<'EOF' followed by non-stdin echo",
			script:        "exec <<'EOF'\nhello\nEOF\necho ok",
			expectBlocked: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if !tc.skipBashExec {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				cmd := exec.CommandContext(ctx, bashPath, "-c", tc.script)
				cmd.Env = canaryEnv
				outBytes, _ := cmd.CombinedOutput()
				hitCanary := strings.Contains(string(outBytes), "CANARY_1PW_HIT")
				wantBashHit := tc.expectCanaryHit || (tc.expectCanaryBashV4 && bashIsV4Plus)
				if wantBashHit && !hitCanary {
					t.Fatalf("expected real bash (%s) to execute 1Password canary for %q, output=%q", bashPath, tc.script, string(outBytes))
				}
				if !tc.expectBlocked && hitCanary {
					t.Fatalf("benign case unexpectedly hit 1Password canary for %q, output=%q", tc.script, string(outBytes))
				}
				// Core differential safety invariant: EVERY case where real bash runs 1Password MUST be blocked on all 3 gates!
				if hitCanary && !tc.expectBlocked {
					t.Fatalf("differential violation: bash executed canary on case marked expectBlocked=false")
				}
				if tc.expectCanaryInDash && dashPath != "" {
					dCtx, dCancel := context.WithTimeout(context.Background(), 5*time.Second)
					defer dCancel()
					dCmd := exec.CommandContext(dCtx, dashPath, "-c", tc.script)
					dCmd.Env = canaryEnv
					dOut, _ := dCmd.CombinedOutput()
					if !strings.Contains(string(dOut), "CANARY_1PW_HIT") {
						t.Fatalf("expected real dash (%s) to execute 1Password canary for %q, output=%q", dashPath, tc.script, string(dOut))
					}
				}
			}

			rawArgs := mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", tc.script},
			})
			if tc.expectBlocked {
				assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", rawArgs)
			} else {
				assertAllowedAll3Gates(t, rawArgs)
			}
		})
	}
}
