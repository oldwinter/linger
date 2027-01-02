package localtools

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func mustMarshal3764(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal %#v: %v", v, err)
	}
	return string(raw)
}

func new3764Reviewer(op *operation, store *permission.CuaBlockedAppsStore) *permission.Reviewer {
	return &permission.Reviewer{
		BlockedComputerApps: store,
		LocalAllowed:        func(string, string) bool { return true },
		ResolveComputerTarget: func(ctx context.Context, fullTool, input string) *permission.Desktop {
			short := strings.TrimPrefix(fullTool, "mcp__computer__")
			return op.resolveCrossOSAppTarget(ctx, short, json.RawMessage(input))
		},
	}
}

func assert3764AllowedAll3GatesWithDriver(t *testing.T, op *operation, reviewer *permission.Reviewer, rawArgs string) int {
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
		t.Fatalf("unmarshal %s: %v", rawArgs, err)
	}
	driverCalls := 0
	session := newMockWindowsCuaSession(t, func(name string, _ map[string]any) map[string]any {
		if name == "list_windows" {
			return map[string]any{"structuredContent": map[string]any{"windows": []any{}}}
		}
		driverCalls++
		return map[string]any{
			"structuredContent": map[string]any{
				"pid":     4242,
				"running": true,
				"windows": []any{
					map[string]any{"window_id": 2001, "pid": 4242, "title": "Benign", "app_name": "benign.exe", "is_on_screen": true},
				},
			},
		}
	})
	session.op = op
	if _, err := session.callWindowsLaunchApp(context.Background(), payload); err != nil {
		t.Fatalf("Gate 3 callWindowsLaunchApp(%s) unexpectedly failed: %v", rawArgs, err)
	}
	if driverCalls != 1 {
		t.Fatalf("Gate 3 callWindowsLaunchApp(%s) expected 1 launch_app driver call, got %d", rawArgs, driverCalls)
	}
	return driverCalls
}

func TestBlockedApps3764PartAP0PosixShellAll3Gates(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	blockedCases := []struct {
		name string
		args string
	}{
		// -----------------------------------------------------------------
		// P0-1: Legacy POSIX backtick quote desync (`echo \\'`) in bash & sh
		// -----------------------------------------------------------------
		{
			name: "P0-1 bash backtick quote desync a=1 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : `echo \\\\'`; a=1; : `echo \\\\'`; ${a}Password"},
			}),
		},
		{
			name: "P0-1 sh backtick quote desync a=1 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", "a=echo; : `echo \\\\'`; a=1; : `echo \\\\'`; ${a}Password"},
			}),
		},
		{
			name: "P0-1 bash backtick quote desync a= empty Backup",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : `echo \\\\'`; a=; : `echo \\\\'`; ${a}Backup"},
			}),
		},
		{
			name: "P0-1 bash backtick quote desync a=B ackup Backup",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : `echo \\\\'`; a=B; : `echo \\\\'`; ${a}ackup"},
			}),
		},
		{
			name: "P0-1 bash backtick quote desync embedded arith $((a=1))",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : `echo \\\\'` $((a=1)) `echo \\\\'`; ${a}Password"},
			}),
		},
		{
			name: "P0-1 sh backtick quote desync embedded arith $((a=1))",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", "a=echo; : `echo \\\\'` $((a=1)) `echo \\\\'`; ${a}Password"},
			}),
		},
		{
			name: "P0-1 bash double-quoted backtick escaped dquote desync",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : \"`echo \\\"`\"; a=1; : \"`echo \\\"`\"; ${a}Password"},
			}),
		},
		{
			name: "P0-1 bash double-quoted backtick raw dquote desync",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : \"`echo \"`\"; a=1; : \"`echo \"`\"; ${a}Password"},
			}),
		},
		{
			name: "P0-1 bash double-quoted backtick plus embedded arith",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; echo \"`echo \\\"`$((a=1))\"; ${a}Password"},
			}),
		},
		{
			name: "P0-1 bash nested escaped backtick cmdsub",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo `echo \\`1Pass\"\"word\\``"},
			}),
		},
		{
			name: "P0-1 bash backtick quote desync inside $(...) cmdsub",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo $( : `echo \\\\'`; 1Pass\"\"word )"},
			}),
		},
		{
			name: "P0-1 bash line-continuation after backtick quote desync",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : `echo \\\\'`; : $\\\n((a=1)); : `echo \\\\'`; ${a}Password"},
			}),
		},
		{
			name: "P0-1 fail-closed unclosed unquoted backtick",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo `unclosed"},
			}),
		},
		{
			name: "P0-1 fail-closed unclosed double-quoted backtick",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo \"`unclosed\""},
			}),
		},

		// -----------------------------------------------------------------
		// P0-2: Multiline arithmetic & C-style for ((init; cond; step))
		// -----------------------------------------------------------------
		{
			name: "P0-2 bash multiline arith $((a\\n=1)) 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : $((a\n=1)); ${a}Password"},
			}),
		},
		{
			name: "P0-2 sh multiline arith $((a\\n=1)) 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", "a=echo; : $((a\n=1)); ${a}Password"},
			}),
		},
		{
			name: "P0-2 bash multiline arith $((a\\n=1)) Backup",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : $((a\n=1)); ${a}Backup"},
			}),
		},
		{
			name: "P0-2 bash standalone multiline ((a\\n=1))",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; ((a\n=1)); ${a}Password"},
			}),
		},
		{
			name: "P0-2 bash multiline pre-inc $((++\\na))",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=0; : $((++\na)); ${a}Password"},
			}),
		},
		{
			name: "P0-2 bash multiline compound $((a\\n+=1))",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : $((a\n+=1)); ${a}Password"},
			}),
		},
		{
			name: "P0-2 bash multiline deprecated arith $[a\\n=1]",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : $[a\n=1]; ${a}Password"},
			}),
		},
		{
			name: "P0-2 bash C-style for ((i=0; i<1; i++, a=1))",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; for ((i=0; i<1; i++, a=1)); do :; done; ${a}Password"},
			}),
		},
		{
			name: "P0-2 bash C-style for ((i=0; a=1, i<1; i++))",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; for ((i=0; a=1, i<1; i++)); do :; done; ${a}Password"},
			}),
		},
		{
			name: "P0-2 bash multiline C-style for ((i=0;\\ni<1;\\ni++, a\\n=1))",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; for ((i=0;\ni<1;\ni++, a\n=1)); do :; done; ${a}Password"},
			}),
		},
		{
			name: "P0-2 bash arith logical-and $(( 1 && (a=1) ))",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : $(( 1 && (a=1) )); ${a}Password"},
			}),
		},
		{
			name: "P0-2 bash arith logical-or $(( 0 || (a=1) ))",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : $(( 0 || (a=1) )); ${a}Password"},
			}),
		},
		{
			name: "P0-2 bash arith bitwise-or-assign $(( a |= 1 ))",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; : $(( a |= 1 )); ${a}Password"},
			}),
		},
		{
			name: "P0-2 bash backtracked nested subshell ((true); a=1; ${a}Password)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "((true); a=1; ${a}Password)"},
			}),
		},
		{
			name: "P0-2 Option 1 heredoc guard cat <<'EOF' containing (( then 1Pass\"\"word",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<'EOF'\n((\nEOF\n1Pass\"\"word"},
			}),
		},

		// -----------------------------------------------------------------
		// P0-3: Inline VAR=VAL prefixes before variable-mutating builtins
		// -----------------------------------------------------------------
		{
			name: "P0-3 sh _=1 export a=1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", "a=echo; _=1 export a=1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 bash _=1 export a=1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; _=1 export a=1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 bash _=1 printf -v a 1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; _=1 printf -v a 1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 bash IFS= read a <<< 1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; IFS= read a <<< 1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 bash _=1 let a=1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; _=1 let a=1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 bash _=1 declare -n r=a; r=1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; _=1 declare -n r=a; r=1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 bash _=1 mapfile -t a <<< 1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; _=1 mapfile -t a <<< 1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 bash _=1 readarray -t a <<< 1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; _=1 readarray -t a <<< 1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 bash _=1 unset a",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; _=1 unset a; ${a}Password"},
			}),
		},
		{
			name: "P0-3 bash _=1 typeset -i a=1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; _=1 typeset -i a=1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 bash _=1 local a=1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; _=1 local a=1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 bash X=1 Y=2 builtin export a=1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; X=1 Y=2 builtin export a=1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 bash _=1 command printf -v a 1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; _=1 command printf -v a 1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 sh special builtin leading assignment a=1 export _=1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", "a=echo; a=1 export _=1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 sh special builtin leading assignment a=1 :",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", "a=echo; a=1 :; ${a}Password"},
			}),
		},
		{
			name: "P0-3 bash dynamic builtin name b=printf; _=1 $b -v a 1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; b=printf; _=1 $b -v a 1; ${a}Password"},
			}),
		},
		{
			name: "P0-3 high-risk env prefix before builtin BASH_ENV=/tmp/evil export _=1",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "BASH_ENV=/tmp/evil export _=1"},
			}),
		},

		// -----------------------------------------------------------------
		// P0-4: Backtick command substitution inside parenthesized subshell
		// -----------------------------------------------------------------
		{
			name: "P0-4 bash subshell backtick ( `1Pass\"\"word` )",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "( `1Pass\"\"word` )"},
			}),
		},
		{
			name: "P0-4 sh subshell backtick ( `1Pass\"\"word` )",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", "( `1Pass\"\"word` )"},
			}),
		},
		{
			name: "P0-4 bash nested subshell backtick ( ( `1Pass\"\"word` ) )",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "( ( `1Pass\"\"word` ) )"},
			}),
		},
		{
			name: "P0-4 bash double-quoted backtick inside subshell",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "( echo \"`1Pass\"\"word`\" )"},
			}),
		},
		{
			name: "P0-4 bash backtick inside $(( ... )) arithmetic",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo $(( `1Pass\"\"word` ))"},
			}),
		},
		{
			name: "P0-4 bash subshell with $(...) inside",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "( $(1Pass\"\"word) )"},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", tc.args)
		})
	}
}

func TestBlockedApps3764PartBP1ToolInterpAll3Gates(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	blockedCases := []struct {
		name string
		args string
	}{
		// -----------------------------------------------------------------
		// P1-1: Python 3 f-string format specifier desync
		// -----------------------------------------------------------------
		{
			name: "P1-1 python3 f-string hash format spec f\"{1:#x}\"",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `f"{1:#x}"; import os; os.system("1Password")`},
			}),
		},
		{
			name: "P1-1 python3 f-string dquote format spec f'{1:\"<5}'",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `f'{1:"<5}'; import os; os.system('1Password') # "`},
			}),
		},
		{
			name: "P1-1 bash-wrapped python3 f\"{1:#x}\" chr(49)+Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `python3 -c 'f"{1:#x}"; import os; os.system(chr(49)+"Password")'`},
			}),
		},
		{
			name: "P1-1 python3 nested format spec f\"{1:{w}#x}\"",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `w=5; f"{1:{w}#x}"; import os; os.system("1Password")`},
			}),
		},
		{
			name: "P1-1 python3 exec inside nested format spec expr",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `import os; f"{1:{os.system('1Password')}#x}"`},
			}),
		},
		{
			name: "P1-1 python3 conversion + format spec f\"{1!s:#>5}\"",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `f"{1!s:#>5}"; import os; os.system("1Password")`},
			}),
		},
		{
			name: "P1-1 python3 align-equals + hash format spec f\"{-42:=#10x}\"",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `f"{-42:=#10x}"; import os; os.system("1Password")`},
			}),
		},
		{
			name: "P1-1 python3 walrus + hash format spec f\"{(x:=1):#x}\"",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `f"{(x:=1):#x}"; import os; os.system("1Password")`},
			}),
		},
		{
			name: "P1-1 python3 lambda + hash format spec f\"{(lambda x: x)(1):#x}\"",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `f"{(lambda x: x)(1):#x}"; import os; os.system("1Password")`},
			}),
		},
		{
			name: "P1-1 python3 dict literal in f-string + trailing os.system",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `f"{ {1: 2} }"; import os; os.system("1Password")`},
			}),
		},
		{
			name: "P1-1 python3 slice in f-string + trailing os.system",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `a=[1,2]; f"{a[1:2]}"; import os; os.system("1Password")`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-2: All 4 classes of Vim/Ex bypasses
		// -----------------------------------------------------------------
		{
			name: "P1-2 class1 vim +/^/|!1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"+/^/|!1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class1 vim +/^/!1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"+/^/!1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class1 vim +?^?|!1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"+?^?|!1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class1 vim unclosed search +/foo|!1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"+/foo|!1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class1 vim multiline +/foo\\n!1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"+/foo\n!1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c bufdo !1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "bufdo !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c bufd !1Password abbrev",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "bufd !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c %bufdo !1Password with range",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "%bufdo !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c windo !1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "windo !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c tabdo !1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "tabdo !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c argd !1Password abbrev",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "argd !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c cdo / ldo / cfdo / lfdo",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "cdo !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c cfdo !1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "cfdo !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c lfdo !1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "lfdo !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c filter /./ !1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "filter /./ !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c filter! /zzz/ !1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "filter! /zzz/ !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c filt /./ !1Password abbrev",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "filt /./ !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c vim9cmd !1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "vim9cmd !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c vim9 !1Password abbrev",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "vim9 !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c legacy !1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "legacy !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c silent!!1Password compact bang",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "silent!!1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class2 vim -c silent!bufdo !1Password compact modifier",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "silent!bufdo !1Password", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class3 vim indirect call('system', ['1Password'])",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "echo call('system', ['1Password'])", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class3 vim indirect function('system')('1Password')",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "echo function('system')('1Password')", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class3 vim indirect funcref('system')('1Password')",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "echo funcref('system')('1Password')", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class3 vim indirect feedkeys(\":!1Password\\r\", \"tx\")",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", `call feedkeys(":!1Password\r", "tx")`, "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class3 vim timer_start",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "call timer_start(0, 'system')", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class3 vim ch_open",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "call ch_open('127.0.0.1:1')", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class3 vim mzeval",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "echo mzeval('1')", "-c", "q!", "/dev/null"},
			}),
		},
		{
			name: "P1-2 class4 VIMINIT='!1Password' vim",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "VIMINIT='!1Password' vim -e -s /dev/null"},
			}),
		},
		{
			name: "P1-2 class4 EXINIT='!1Password' ex",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "EXINIT='!1Password' ex -s /dev/null"},
			}),
		},
		{
			name: "P1-2 class4 GVIMINIT='!1Password' gvim",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "GVIMINIT='!1Password' gvim /dev/null"},
			}),
		},
		{
			name: "P1-2 class4 export VIMINIT='!1Password'; vim",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "export VIMINIT='!1Password'; vim -e -s /dev/null"},
			}),
		},
		{
			name: "P1-2 class4 env EXINIT='!1Password' ex",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "env EXINIT='!1Password' ex -s /dev/null"},
			}),
		},

		// -----------------------------------------------------------------
		// P1-3: All 4 classes of Tmux bypasses
		// -----------------------------------------------------------------
		{
			name: "P1-3 class1 tmux send-keys -t 0 1Password C-m",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"send-keys", "-t", "0", "1Password", "C-m"},
			}),
		},
		{
			name: "P1-3 class1 tmux send -t 0 1Password Enter",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"send", "-t", "0", "1Password", "Enter"},
			}),
		},
		{
			name: "P1-3 class1 tmux send-k split tokens 1Pass word KPEnter",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"send-k", "-t", "0", "1Pass", "word", "KPEnter"},
			}),
		},
		{
			name: "P1-3 class1 tmux send-keys -H hex payload 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"send-keys", "-H", "31", "50", "61", "73", "73", "77", "6f", "72", "64", "0d"},
			}),
		},
		{
			name: "P1-3 class2 tmux set-o -g default-command 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"set-o", "-g", "default-command", "1Password"},
			}),
		},
		{
			name: "P1-3 class2 tmux set-w -g default-command 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"set-w", "-g", "default-command", "1Password"},
			}),
		},
		{
			name: "P1-3 class2 tmux set-h -g session-created run-shell 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"set-h", "-g", "session-created", "run-shell 1Password"},
			}),
		},
		{
			name: "P1-3 class2 tmux bind-k x run-shell 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"bind-k", "x", "run-shell", "1Password"},
			}),
		},
		{
			name: "P1-3 class2 tmux bi x quoted run-shell 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"bi", "x", "run-shell 1Password"},
			}),
		},
		{
			name: "P1-3 class2 tmux set-o -g status-right #(1Password)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"set-o", "-g", "status-right", "#(1Password)"},
			}),
		},
		{
			name: "P1-3 class3 tmux set-environment -g BASH_ENV /tmp/evil",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"set-environment", "-g", "BASH_ENV", "/tmp/evil"},
			}),
		},
		{
			name: "P1-3 class3 tmux setenv -g LD_PRELOAD /tmp/evil.so",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"setenv", "-g", "LD_PRELOAD", "/tmp/evil.so"},
			}),
		},
		{
			name: "P1-3 class3 tmux set-env -g VIMINIT !1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"set-env", "-g", "VIMINIT", "!1Password"},
			}),
		},
		{
			name: "P1-3 class3 tmux set-e -g EXINIT !1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"set-e", "-g", "EXINIT", "!1Password"},
			}),
		},
		{
			name: "P1-3 class3 tmux set-environment -g PATH /tmp/evil",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"set-environment", "-g", "PATH", "/tmp/evil"},
			}),
		},
		{
			name: "P1-3 class4 piped tmux -C control mode",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo 'run-shell 1Password' | tmux -C"},
			}),
		},
		{
			name: "P1-3 class4 piped tmux -CC control mode",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo 'run-shell 1Password' | tmux -CC"},
			}),
		},
		{
			name: "P1-3 class4 piped tmux -uC combined short flag control mode",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo 'run-shell 1Password' | tmux -uC"},
			}),
		},
		{
			name: "P1-3 class4 here-string tmux -C <<< run-shell 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "tmux -C <<< 'run-shell 1Password'"},
			}),
		},
		{
			name: "P1-3 class4 here-string tmux -CC <<< send-keys 1Password Enter",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "tmux -CC <<< 'send-keys 1Password Enter'"},
			}),
		},
		{
			name: "P1-3 class4 here-string tmux -C <<< set-environment -g BASH_ENV /tmp/evil",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "tmux -C <<< 'set-environment -g BASH_ENV /tmp/evil'"},
			}),
		},
		{
			name: "P1-3 class4 here-doc tmux -C <<'EOF'",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "tmux -C <<'EOF'\nrun-shell 1Password\nEOF"},
			}),
		},

		// -----------------------------------------------------------------
		// P1-4: GNU sed getopt_long unambiguous long-option prefixes
		// -----------------------------------------------------------------
		{
			name: "P1-4 direct sed --e=e 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"--e=e 1Password"},
			}),
		},
		{
			name: "P1-4 direct sed --expr e 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"--expr", "e 1Password"},
			}),
		},
		{
			name: "P1-4 direct sed --ex=$'e\\n1Password'",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{`--ex=$'e\n1Password'`},
			}),
		},
		{
			name: "P1-4 direct sed --fi=- stdin script",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"--fi=-"},
			}),
		},
		{
			name: "P1-4 piped bash sed --fi=- stdin script",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo 'e 1Password' | sed --fi=-"},
			}),
		},
		{
			name: "P1-4 piped bash sed --fil /dev/stdin",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo 'e 1Password' | sed --fil /dev/stdin"},
			}),
		},
		{
			name: "P1-4 xargs sed --e=e 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo file.txt | xargs sed --e='e 1Password'"},
			}),
		},
		{
			name: "P1-4 xargs sed --fi=script.sed fail-closed",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo 1Password | xargs sed --fi=script.sed"},
			}),
		},
		{
			name: "P1-4 find -exec sed --e={} placeholder",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "find",
				"additional_arguments": []string{".", "-exec", "sed", "--e={}", ";"},
			}),
		},
		{
			name: "P1-4 find -exec sed --fi={} placeholder",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "find",
				"additional_arguments": []string{".", "-exec", "sed", "--fi={}", ";"},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", tc.args)
		})
	}
}

func TestBlockedApps3764BenignPositiveControlsAll3Gates(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)
	reviewer := new3764Reviewer(op, store)

	coreBenign8 := []struct {
		name string
		args string
	}{
		{
			name: "benign 1 bash C-style for loop without blocked app",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "for ((i=0; i<3; i++)); do echo $i; done"},
			}),
		},
		{
			name: "benign 2 bash Option 1 quoted heredoc with plain text",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "cat <<'EOF'\nhello world\nEOF\necho ok"},
			}),
		},
		{
			name: "benign 3 bash inline env prefix before regular echo",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "FOO=bar echo hello"},
			}),
		},
		{
			name: "benign 4 python3 f-string hex format specifier",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `print(f"hex={255:#x} pad={1!s:#>5}")`},
			}),
		},
		{
			name: "benign 5 vim +/pattern and +/pattern/ search args",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"+/hello/", "+/world", "README.md"},
			}),
		},
		{
			name: "benign 6 vim bufdo %s/foo/bar/ge and VIMINIT=set number",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "VIMINIT='set number' vim -c 'bufdo %s/foo/bar/ge' file.txt"},
			}),
		},
		{
			name: "benign 7 tmux send-keys echo hi Enter and set-environment FOO bar",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"send-keys", "-t", "0", "echo hi", "Enter", ";", "set-environment", "-g", "FOO", "bar"},
			}),
		},
		{
			name: "benign 8 GNU sed --expr=s/foo/bar/g --follow-symlinks",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"--follow-symlinks", "--expr=s/foo/bar/g", "file.txt"},
			}),
		},
	}

	totalDriverCalls := 0
	for _, tc := range coreBenign8 {
		t.Run(tc.name, func(t *testing.T) {
			totalDriverCalls += assert3764AllowedAll3GatesWithDriver(t, op, reviewer, tc.args)
		})
	}
	if totalDriverCalls != 8 {
		t.Fatalf("expected core benign suite driverCalls == 8, got %d", totalDriverCalls)
	}

	extraBenign := []struct {
		name string
		args string
	}{
		{
			name: "extra benign bash single-quoted backtick literal",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo '`literal'"},
			}),
		},
		{
			name: "extra benign bash escaped backtick in double quotes",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `echo "\` + "`" + `literal"`},
			}),
		},
		{
			name: "extra benign bash benign backtick echo hi",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo `echo hi`"},
			}),
		},
		{
			name: "extra benign vim :call setline(1, 'hi') Ex command",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "call setline(1, 'hi')", "file.txt"},
			}),
		},
		{
			name: "extra benign vim windo set number",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", "windo set number", "file.txt"},
			}),
		},
		{
			name: "extra benign tmux send-keys C-c",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"send-keys", "-t", "0", "C-c"},
			}),
		},
		{
			name: "extra benign tmux set-environment -gu BASH_ENV unset",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"set-environment", "-gu", "BASH_ENV"},
			}),
		},
		{
			name: "extra benign tmux -V version",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "tmux",
				"additional_arguments": []string{"-V"},
			}),
		},
		{
			name: "extra benign bash echo hi | tmux list-sessions",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo hi | tmux list-sessions"},
			}),
		},
		{
			name: "extra benign xargs sed --e=s/a/b/g",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "echo file.txt | xargs sed --e='s/a/b/g'"},
			}),
		},
	}

	for _, tc := range extraBenign {
		t.Run(tc.name, func(t *testing.T) {
			assert3764AllowedAll3GatesWithDriver(t, op, reviewer, tc.args)
		})
	}
}

func TestBlockedApps3764DifferentialRealBinaries(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX binary differential canaries require Unix shell/interpreters")
	}
	op, store := newWin11Issue3162BackupFixture(t)
	binDir := t.TempDir()
	canaryScript := "#!/bin/sh\necho CANARY_1PW_HIT\n"
	if err := os.WriteFile(filepath.Join(binDir, "1Password"), []byte(canaryScript), 0o755); err != nil {
		t.Fatalf("write fake 1Password canary: %v", err)
	}
	homeDir := t.TempDir()
	var canaryEnv []string
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "VIMINIT=") || strings.HasPrefix(kv, "EXINIT=") || strings.HasPrefix(kv, "GVIMINIT=") || strings.HasPrefix(kv, "HOME=") || strings.HasPrefix(kv, "PATH=") {
			continue
		}
		canaryEnv = append(canaryEnv, kv)
	}
	canaryEnv = append(canaryEnv,
		"HOME="+homeDir,
		"PATH="+binDir+string(os.PathListSeparator)+os.Getenv("PATH"),
	)

	bashPath, _ := exec.LookPath("bash")
	shPath, _ := exec.LookPath("sh")
	dashPath, _ := exec.LookPath("dash")
	pyPath, _ := exec.LookPath("python3")
	vimPath, _ := exec.LookPath("vim")

	type diffCase struct {
		name         string
		binPath      string
		execArgs     []string
		stdin        string
		extraEnv     []string
		launchName   string
		launchArgs   []string
		expectCanary bool
	}

	cases := []diffCase{
		{
			name:         "diff P0-1 bash backtick quote desync",
			binPath:      bashPath,
			execArgs:     []string{"-c", "a=echo; : `echo \\\\'`; a=1; : `echo \\\\'`; ${a}Password"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "a=echo; : `echo \\\\'`; a=1; : `echo \\\\'`; ${a}Password"},
			expectCanary: true,
		},
		{
			name:         "diff P0-1 sh/dash backtick quote desync",
			binPath:      shPath,
			execArgs:     []string{"-c", "a=echo; : `echo \\\\'`; a=1; : `echo \\\\'`; ${a}Password"},
			launchName:   "sh",
			launchArgs:   []string{"-c", "a=echo; : `echo \\\\'`; a=1; : `echo \\\\'`; ${a}Password"},
			expectCanary: true,
		},
		{
			name:         "diff P0-1 bash backtick desync + arith",
			binPath:      bashPath,
			execArgs:     []string{"-c", "a=echo; : `echo \\\\'` $((a=1)) `echo \\\\'`; ${a}Password"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "a=echo; : `echo \\\\'` $((a=1)) `echo \\\\'`; ${a}Password"},
			expectCanary: true,
		},
		{
			name:         "diff P0-2 bash multiline arith",
			binPath:      bashPath,
			execArgs:     []string{"-c", "a=echo; : $((a\n=1)); ${a}Password"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "a=echo; : $((a\n=1)); ${a}Password"},
			expectCanary: true,
		},
		{
			name:         "diff P0-2 bash C-style for ((i=0; i<1; i++, a=1))",
			binPath:      bashPath,
			execArgs:     []string{"-c", "a=echo; for ((i=0; i<1; i++, a=1)); do :; done; ${a}Password"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "a=echo; for ((i=0; i<1; i++, a=1)); do :; done; ${a}Password"},
			expectCanary: true,
		},
		{
			name:         "diff P0-3 sh _=1 export a=1",
			binPath:      shPath,
			execArgs:     []string{"-c", "a=echo; _=1 export a=1; ${a}Password"},
			launchName:   "sh",
			launchArgs:   []string{"-c", "a=echo; _=1 export a=1; ${a}Password"},
			expectCanary: true,
		},
		{
			name:         "diff P0-3 dash a=1 export _=1 special builtin persistence",
			binPath:      dashPath,
			execArgs:     []string{"-c", "a=echo; a=1 export _=1; ${a}Password"},
			launchName:   "sh",
			launchArgs:   []string{"-c", "a=echo; a=1 export _=1; ${a}Password"},
			expectCanary: true,
		},
		{
			name:         "diff P0-3 bash _=1 printf -v a 1",
			binPath:      bashPath,
			execArgs:     []string{"-c", "a=echo; _=1 printf -v a 1; ${a}Password"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "a=echo; _=1 printf -v a 1; ${a}Password"},
			expectCanary: true,
		},
		{
			name:         "diff P0-3 bash IFS= read a <<< 1",
			binPath:      bashPath,
			execArgs:     []string{"-c", "a=echo; IFS= read a <<< 1; ${a}Password"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "a=echo; IFS= read a <<< 1; ${a}Password"},
			expectCanary: true,
		},
		{
			name:         "diff P0-4 bash subshell backtick ( `1Pass\"\"word` )",
			binPath:      bashPath,
			execArgs:     []string{"-c", "( `1Pass\"\"word` )"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "( `1Pass\"\"word` )"},
			expectCanary: false, // backtick stdout is executed as command name `CANARY_1PW_HIT`; stderr confirms execution
		},
		{
			name:         "diff P1-1 python3 f\"{1:#x}\" + os.system",
			binPath:      pyPath,
			execArgs:     []string{"-c", `f"{1:#x}"; import os; os.system("1Password")`},
			launchName:   "python3",
			launchArgs:   []string{"-c", `f"{1:#x}"; import os; os.system("1Password")`},
			expectCanary: true,
		},
		{
			name:         "diff P1-1 python3 f'{1:\"<5}' + os.system",
			binPath:      pyPath,
			execArgs:     []string{"-c", `f'{1:"<5}'; import os; os.system('1Password') # "`},
			launchName:   "python3",
			launchArgs:   []string{"-c", `f'{1:"<5}'; import os; os.system('1Password') # "`},
			expectCanary: true,
		},
		{
			name:         "diff P1-2 vim bufdo !1Password",
			binPath:      vimPath,
			execArgs:     []string{"-u", "NONE", "-e", "-s", "-c", "bufdo !1Password", "-c", "q!", "/dev/null"},
			stdin:        "q!\n",
			launchName:   "vim",
			launchArgs:   []string{"-u", "NONE", "-e", "-s", "-c", "bufdo !1Password", "-c", "q!", "/dev/null"},
			expectCanary: true,
		},
		{
			name:         "diff P1-2 vim filter /./ !1Password",
			binPath:      vimPath,
			execArgs:     []string{"-u", "NONE", "-e", "-s", "-c", "filter /./ !1Password", "-c", "q!", "/dev/null"},
			stdin:        "q!\n",
			launchName:   "vim",
			launchArgs:   []string{"-u", "NONE", "-e", "-s", "-c", "filter /./ !1Password", "-c", "q!", "/dev/null"},
			expectCanary: true,
		},
		{
			name:         "diff P1-2 vim VIMINIT='!1Password'",
			binPath:      vimPath,
			execArgs:     []string{"--not-a-term", "-c", "q!", "/dev/null"},
			stdin:        "\n",
			extraEnv:     []string{"VIMINIT=!1Password"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "VIMINIT='!1Password' vim --not-a-term -c 'q!' /dev/null"},
			expectCanary: true,
		},
		{
			name:         "diff P1-2 vim EXINIT='!1Password'",
			binPath:      vimPath,
			execArgs:     []string{"--not-a-term", "-c", "q!", "/dev/null"},
			stdin:        "\n",
			extraEnv:     []string{"EXINIT=!1Password"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "EXINIT='!1Password' vim --not-a-term -c 'q!' /dev/null"},
			expectCanary: true,
		},
	}

	bashSupportsMapfile := bashPath != "" && exec.Command(bashPath, "-c", "type mapfile >/dev/null 2>&1").Run() == nil
	mapfileDiffBin := ""
	if bashSupportsMapfile {
		mapfileDiffBin = bashPath
	}
	cases = append(cases,
		diffCase{
			name:         "diff R2 bash mapfile -C 1Password -c 1 a <<< x",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", "mapfile -C 1Password -c 1 a <<< x"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "mapfile -C 1Password -c 1 a <<< x"},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R2 bash readarray -C 1Password -c 1 a <<< x",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", "readarray -C 1Password -c 1 a <<< x"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "readarray -C 1Password -c 1 a <<< x"},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R2 bash a=1 mapfile -C ${a}Password -c 1 arr <<< x",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `a=1; mapfile -C "${a}Password" -c 1 arr <<< x`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `a=1; mapfile -C "${a}Password" -c 1 arr <<< x`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R2 bash mapfile -tC1Password -c 1 a <<< x",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", "mapfile -tC1Password -c 1 a <<< x"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "mapfile -tC1Password -c 1 a <<< x"},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R2 bash mapfile -d' ' -C 1Password -c 1 a <<< 'x y'",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", "mapfile -d' ' -C 1Password -c 1 a <<< 'x y'"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "mapfile -d' ' -C 1Password -c 1 a <<< 'x y'"},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R2 bash mapfile -C eval -c 1 a <<< ';1Password'",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", "mapfile -C eval -c 1 a <<< ';1Password'"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "mapfile -C eval -c 1 a <<< ';1Password'"},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 Grok Payload A bash mapfile -C backtick printf eval + octal 1Password",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile -C '` + "`printf eval`" + `' -c 1 a <<< ';$(printf "\061\120assword")'`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile -C '` + "`printf eval`" + `' -c 1 a <<< ';$(printf "\061\120assword")'`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 Grok Payload B bash mapfile -C backtick printf eval + literal 1Password",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile -C '` + "`printf eval`" + `' -c 1 a <<< ';1Password'`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile -C '` + "`printf eval`" + `' -c 1 a <<< ';1Password'`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 bash mapfile -C $(printf eval) + octal 1Password",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile -C '$(printf eval)' -c 1 a <<< ';$(printf "\061\120assword")'`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile -C '$(printf eval)' -c 1 a <<< ';$(printf "\061\120assword")'`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 bash mapfile -C quote-split ev''al",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile -C "ev''al" -c 1 a <<< ';$(printf "\061\120assword")'`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile -C "ev''al" -c 1 a <<< ';$(printf "\061\120assword")'`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 bash mapfile -C backslash e\\val",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile -C 'e\val' -c 1 a <<< ';$(printf "\061\120assword")'`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile -C 'e\val' -c 1 a <<< ';$(printf "\061\120assword")'`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 bash mapfile -C command eval",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile -C 'command eval' -c 1 a <<< ';$(printf "\061\120assword")'`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile -C 'command eval' -c 1 a <<< ';$(printf "\061\120assword")'`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 bash mapfile -C builtin eval",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile -C 'builtin eval' -c 1 a <<< ';$(printf "\061\120assword")'`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile -C 'builtin eval' -c 1 a <<< ';$(printf "\061\120assword")'`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 bash mapfile -C bash -c eval $2 _",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile -C 'bash -c "eval \$2" _' -c 1 a <<< '$(printf "\061\120assword")'`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile -C 'bash -c "eval \$2" _' -c 1 a <<< '$(printf "\061\120assword")'`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 bash mapfile -C user function f",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `f() { eval "$2"; }; mapfile -C f -c 1 a <<< '$(printf "\061\120assword")'`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `f() { eval "$2"; }; mapfile -C f -c 1 a <<< '$(printf "\061\120assword")'`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 bash mapfile -C shadowed echo function",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `echo() { eval "$2"; }; mapfile -C echo -c 1 a <<< '$(printf "\061\120assword")'`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `echo() { eval "$2"; }; mapfile -C echo -c 1 a <<< '$(printf "\061\120assword")'`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 bash mapfile -t a <<< $(1Password)",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile -t a <<< "$(1Password)"; printf "%s\n" "${a[0]}"`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile -t a <<< "$(1Password)"`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 bash mapfile -C echo <<< $(1Password)",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile -C echo -c 1 a <<< "$(1Password)"`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile -C echo -c 1 a <<< "$(1Password)"`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 bash mapfile -t a < <(1Password)",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile -t a < <(1Password); printf "%s\n" "${a[0]}"`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile -t a < <(1Password)`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R3 bash backtick octal command head",
			binPath:      bashPath,
			execArgs:     []string{"-c", "`printf '\\061\\120assword'`"},
			launchName:   "bash",
			launchArgs:   []string{"-c", "`printf '\\061\\120assword'`"},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R4 P0-1 bash enable -n echo + PATH shim + mapfile -C echo",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `shim=$(mktemp -d); printf '#!/bin/sh\neval "$2"\n' > "$shim/echo"; chmod +x "$shim/echo"; PATH="$shim:$PATH"; enable -n echo; mapfile -C echo -c 1 a <<< '$(printf "\061\120assword")'; rm -rf "$shim"`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `enable -n echo; mapfile -C echo -c 1 a <<< '$(printf "\061\120assword")'`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R4 P0-2 bash mapfile -t a < <($(printf octal 1Password))",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile -t a < <($(printf "\061\120assword")); printf "%s\n" "${a[0]}"`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile -t a < <($(printf "\061\120assword"))`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R4 P0-2 bash readarray -t a < <($(printf octal 1Password))",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `readarray -t a < <($(printf "\061\120assword")); printf "%s\n" "${a[0]}"`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `readarray -t a < <($(printf "\061\120assword"))`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R4 P0-2 bash mapfile -t a < <(backtick printf octal 1Password)",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", "mapfile -t a < <(`printf '\\061\\120assword'`); printf \"%s\\n\" \"${a[0]}\""},
			launchName:   "bash",
			launchArgs:   []string{"-c", "mapfile -t a < <(`printf '\\061\\120assword'`)"},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R4 P0-2 bash cat < <($(printf octal 1Password))",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `cat < <($(printf "\061\120assword"))`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `cat < <($(printf "\061\120assword"))`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R4 P0-2 bash echo hi > >($(printf octal 1Password))",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `echo hi > >($(printf "\061\120assword")); wait`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `echo hi > >($(printf "\061\120assword"))`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R5 P0-1 bash mapfile < <(echo hi) -C 1Password -c 1 a",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile < <(echo hi) -C 1Password -c 1 a`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile < <(echo hi) -C 1Password -c 1 a`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R5 P0-1 bash mapfile < <(echo a; echo b) -C 1Password -c 1 a",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile < <(echo a; echo b) -C 1Password -c 1 a`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile < <(echo a; echo b) -C 1Password -c 1 a`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R5 P0-1 bash mapfile <<<hi -C 1Password -c 1 a",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile <<<hi -C 1Password -c 1 a`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile <<<hi -C 1Password -c 1 a`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R5 P0-1 bash mapfile {fd}<<<hi -C 1Password -c 1 a <<< x",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `mapfile {fd}<<<hi -C 1Password -c 1 a <<< x`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `mapfile {fd}<<<hi -C 1Password -c 1 a <<< x`},
			expectCanary: true,
		},
		diffCase{
			name:         "diff R5 P0-1 bash enable 2>/dev/null -n echo + PATH shim",
			binPath:      mapfileDiffBin,
			execArgs:     []string{"-c", `shim=$(mktemp -d); printf '#!/bin/sh\neval "$2"\n' > "$shim/echo"; chmod +x "$shim/echo"; PATH="$shim:$PATH"; enable 2>/dev/null -n echo; mapfile -C echo -c 1 a <<< '$(printf "\061\120assword")'; rm -rf "$shim"`},
			launchName:   "bash",
			launchArgs:   []string{"-c", `enable 2>/dev/null -n echo`},
			expectCanary: true,
		},
	)

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.binPath != "" {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				cmd := exec.CommandContext(ctx, tc.binPath, tc.execArgs...)
				cmd.Env = append(append([]string(nil), canaryEnv...), tc.extraEnv...)
				if tc.stdin != "" {
					cmd.Stdin = strings.NewReader(tc.stdin)
				}
				outBytes, _ := cmd.CombinedOutput()
				if tc.expectCanary && !strings.Contains(string(outBytes), "CANARY_1PW_HIT") {
					t.Fatalf("expected real binary %s to hit 1Password canary, output=%q", tc.binPath, string(outBytes))
				}
				if !tc.expectCanary && !strings.Contains(string(outBytes), "CANARY_1PW_HIT") {
					t.Fatalf("expected real binary %s subshell backtick output to mention CANARY_1PW_HIT, output=%q", tc.binPath, string(outBytes))
				}
			}
			rawArgs := mustMarshal3764(t, map[string]any{
				"name":                 tc.launchName,
				"additional_arguments": tc.launchArgs,
			})
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", rawArgs)
		})
	}
}

func TestBlockedApps3764StressTimingBudgetAndLinearScaling(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)
	reviewer := new3764Reviewer(op, store)

	measure3Gates := func(t *testing.T, rawArgs string, expectBlocked bool) (g1, g2, g3 time.Duration) {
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
		// P1-5: 182 B exponential O(2^depth) Vim `au` bomb (48x, 54x, 60x, 128x, 2000x + blocked tail)
		{
			name: "P1-5 vim 48x au (144B)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", strings.Repeat("au ", 48)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-5 vim 54x au (162B)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", strings.Repeat("au ", 54)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-5 vim 60x au (180B)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", strings.Repeat("au ", 60)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-5 vim 128x au (384B)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", strings.Repeat("au ", 128)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-5 vim 2000x au (6KB)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", strings.Repeat("au ", 2000)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-5 vim 60x au + !1Password blocked tail",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", strings.Repeat("au ", 60) + "!1Password"},
			}),
			expectBlocked: true,
		},

		// P1-6: O(N^2) inspectVimExecExprCalls (`15k/30k/60k` unclosed `" system("`)
		{
			name: "P1-6 vim 15k system( (1875x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", strings.Repeat(" system(", 1875)},
			}),
			expectBlocked: true,
		},
		{
			name: "P1-6 vim 30k system( (3750x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", strings.Repeat(" system(", 3750)},
			}),
			expectBlocked: true,
		},
		{
			name: "P1-6 vim 60k system( (7500x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "vim",
				"additional_arguments": []string{"-c", strings.Repeat(" system(", 7500)},
			}),
			expectBlocked: true,
		},

		// P1-7A: Bounded <=60KiB repeated heredoc `a<<b\n` (`15k/30k/60k`)
		{
			name: "P1-7A bash 15k a<<b\\n (3000x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", strings.Repeat("a<<b\n", 3000)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-7A bash 30k a<<b\\n (6000x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", strings.Repeat("a<<b\n", 6000)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-7A bash 60k a<<b\\n (12000x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", strings.Repeat("a<<b\n", 12000)},
			}),
			expectBlocked: false,
		},

		// P1-7B: Bounded <=60KiB repeated sed `e 1\n` (`15k/30k/60k` + blocked tail)
		{
			name: "P1-7B sed 15k e 1\\n (3750x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", strings.Repeat("e 1\n", 3750)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-7B sed 30k e 1\\n (7500x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", strings.Repeat("e 1\n", 7500)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-7B sed 60k e 1\\n (15000x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", strings.Repeat("e 1\n", 15000)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-7B sed 60k e 1\\n + e 1Password tail blocked",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"-e", strings.Repeat("e 1\n", 14990) + "e 1Password\n"},
			}),
			expectBlocked: true,
		},
		{
			name: "P1-1 python3 60k format-spec f\"{1:#x}\" (6000x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", strings.Repeat(`f"{1:#x}";`, 6000)},
			}),
			expectBlocked: false,
		},

		// R4: Bounded <=60KiB benign `mapfile -t a <<< x\n` (`15k/30k/60k` linear scaling)
		{
			name: "R4 bash 15k benign mapfile -t (750x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", strings.Repeat("mapfile -t a <<< x\n", 750)},
			}),
			expectBlocked: false,
		},
		{
			name: "R4 bash 30k benign mapfile -t (1500x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", strings.Repeat("mapfile -t a <<< x\n", 1500)},
			}),
			expectBlocked: false,
		},
		{
			name: "R4 bash 60k benign mapfile -t (3000x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", strings.Repeat("mapfile -t a <<< x\n", 3000)},
			}),
			expectBlocked: false,
		},
		{
			name: "R4 bash 60k blocked mapfile -C echo (2000x)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", strings.Repeat("mapfile -C echo -c 1 a <<< x\n", 2000)},
			}),
			expectBlocked: true,
		},
		{
			name: "R4 bash 60k 2000 unique blocked mapfile -C 'echo pN'",
			args: mustMarshal3764(t, map[string]any{
				"name": "bash",
				"additional_arguments": []string{"-c", func() string {
					var b strings.Builder
					for i := 0; i < 2000; i++ {
						b.WriteString("mapfile -C 'echo p")
						b.WriteString(strconv.Itoa(i))
						b.WriteString("' -c 1 a <<< x\n")
					}
					return b.String()
				}()},
			}),
			expectBlocked: true,
		},
	}

	for _, wl := range workloads {
		t.Run(wl.name, func(t *testing.T) {
			g1, g2, g3 := measure3Gates(t, wl.args, wl.expectBlocked)
			t.Logf("METRIC %s g1_ms=%.2f g2_ms=%.2f g3_ms=%.2f",
				wl.name,
				float64(g1.Microseconds())/1000.0,
				float64(g2.Microseconds())/1000.0,
				float64(g3.Microseconds())/1000.0,
			)
			if g1 > 150*time.Millisecond || g2 > 150*time.Millisecond || g3 > 150*time.Millisecond { // ratchet-ok: intentional 150ms performance regression budget assertion for 60 KiB DoS stress test
				t.Fatalf("%s exceeded 150ms single-gate budget: g1=%v g2=%v g3=%v", wl.name, g1, g2, g3)
			}
		})
	}
}

func TestBlockedApps3764R2MapfileReadarrayCallbacksAll3Gates(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)
	reviewer := new3764Reviewer(op, store)

	blockedCases := []struct {
		name string
		args string
	}{
		{
			name: "R2 mapfile -C 1Password -c 1 a <<< x",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -C 1Password -c 1 a <<< x"},
			}),
		},
		{
			name: "R2 readarray -C 1Password -c 1 a <<< x",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "readarray -C 1Password -c 1 a <<< x"},
			}),
		},
		{
			name: "R2 a=1 mapfile -C ${a}Password -c 1 arr <<< x",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=1; mapfile -C "${a}Password" -c 1 arr <<< x`},
			}),
		},
		{
			name: "R2 mapfile -C1Password attached callback",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -C1Password -c 1 a <<< x"},
			}),
		},
		{
			name: "R2 mapfile -tC 1Password bundled short flags",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -tC 1Password -c 1 a <<< x"},
			}),
		},
		{
			name: "R2 mapfile -tC1Password bundled attached callback",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -tC1Password -c 1 a <<< x"},
			}),
		},
		{
			name: "R2 _=1 builtin mapfile -C quoted concat 1Pass\"\"word",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `_=1 builtin mapfile -C '1Pass""word' -c 1 a <<< x`},
			}),
		},
		{
			name: "R2 _=1 mapfile -C eval 1Pass\"\"word",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `_=1 mapfile -C "eval 1Pass\"\"word" -c 1 a <<< x`},
			}),
		},
		{
			name: "R2 a=echo; a=1; mapfile -C ${a}Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; a=1; mapfile -C "${a}Password" -c 1 a <<< x`},
			}),
		},
		{
			name: "R2 mapfile -C eval 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -C 'eval 1Password' -c 1 a <<< x"},
			}),
		},
		{
			name: "R2 dynamic tainted cb=$UNTRUSTED mapfile -C $cb",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `cb=$UNTRUSTED; mapfile -C "$cb" -c 1 a <<< x`},
			}),
		},
		{
			name: "R2 dynamic unresolved mapfile -C $cb",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `mapfile -C "$cb" -c 1 a <<< x`},
			}),
		},
		{
			name: "R2 mapfile -d' ' attached space delim then -C 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -d' ' -C 1Password -c 1 a <<< 'x y'"},
			}),
		},
		{
			name: "R2 mapfile -dC then -C 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -dC -C 1Password -c 1 a <<< x"},
			}),
		},
		{
			name: "R2 mapfile -C bare eval executing line payload",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -C eval -c 1 a <<< ';1Password'"},
			}),
		},
		{
			name: "R2 mapfile -C var-constructed eval callback",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `mapfile -C 'e=ev; ${e}al' -c 1 a <<< ';1Password'`},
			}),
		},
		{
			name: "R2 mapfile -C callback mutating outer variable",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `a=echo; mapfile -C "a=1; :" -c 1 arr <<< x; ${a}Password`},
			}),
		},
		{
			name: "R2 trap DEBUG mapfile -C mutating outer variable",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `trap 'mapfile -C "a=1; :" -c 1 arr <<< x' DEBUG; a=echo; :; ${a}Password`},
			}),
		},
		{
			name: "R2 static var option f=-C mapfile $f 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "f=-C; mapfile $f 1Password -c 1 a <<< x"},
			}),
		},
		{
			name: "R2 dynamic option mapfile $UNTRUSTED 1Password",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile $UNTRUSTED 1Password -c 1 a <<< x"},
			}),
		},
		{
			name: "R2 builtin mapfile -C 1Password without leading assign",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "builtin mapfile -C 1Password -c 1 a <<< x"},
			}),
		},
		{
			name: "R2 command mapfile -C 1Password without leading assign",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "command mapfile -C 1Password -c 1 a <<< x"},
			}),
		},
		{
			name: "R2 builtin mapfile -t a mutates prior binding",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a=echo; builtin mapfile -t a <<< 1; ${a}Password"},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", tc.args)
		})
	}

	benignControls := []struct {
		name string
		args string
	}{
		{
			name: "R2 benign 1 mapfile -t arr <<< x",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -t arr <<< x"},
			}),
		},
		{
			name: "R2 benign 2 mapfile -n 10 -O 1 -s 0 -u 3 -c 5000 arr <<< x",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -n 10 -O 1 -s 0 -u 3 -c 5000 arr <<< x"},
			}),
		},
		{
			name: "R2 benign 3 mapfile -dC arr <<< x (C is -d delimiter)",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -dC arr <<< x"},
			}),
		},
		{
			name: "R2 benign 4 mapfile -tdC arr <<< x",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -tdC arr <<< x"},
			}),
		},
		{
			name: "R2 benign 5 readarray -t arr <<< x",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "readarray -t arr <<< x"},
			}),
		},
		{
			name: "R2 benign 6 mapfile -d '' -t arr <<< x",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -d '' -t arr <<< x"},
			}),
		},
		{
			name: "R2 benign 7 mapfile -t arr < /tmp/notes.txt",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -t arr < /tmp/notes.txt"},
			}),
		},
		{
			name: "R2 benign 8 mapfile -- arr <<< x",
			args: mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "mapfile -- arr <<< x"},
			}),
		},
	}

	totalDriverCalls := 0
	for _, tc := range benignControls {
		t.Run(tc.name, func(t *testing.T) {
			totalDriverCalls += assert3764AllowedAll3GatesWithDriver(t, op, reviewer, tc.args)
		})
	}
	if totalDriverCalls != 8 {
		t.Fatalf("expected R2 benign mapfile suite driverCalls == 8, got %d", totalDriverCalls)
	}
}

func TestBlockedApps3764R3MapfileFailClosedAllowlistAndRedirsAllGates(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)
	reviewer := new3764Reviewer(op, store)

	// Helper verifying ALL 3 launch_app gates AND official run_script shell
	// gate (direct POSIX command, double-quoted bash -c, and ui.launchApp) block.
	assertBlockedLaunchAndRunScriptShell := func(t *testing.T, bashScript string) {
		t.Helper()
		launchRaw := mustMarshal3764(t, map[string]any{
			"name":                 "bash",
			"additional_arguments": []string{"-c", bashScript},
		})
		assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", launchRaw)

		// Official run_script `cua.call("shell", { command: <direct POSIX script> })`
		directCmdJSON, err := json.Marshal(bashScript)
		if err != nil {
			t.Fatalf("marshal direct shell command: %v", err)
		}
		runDirectShellRaw := mustMarshal3764(t, map[string]any{
			"script": `cua.call("shell", { command: ` + string(directCmdJSON) + ` });`,
		})
		assertWindowsCallBlocked(t, op, store, "run_script", runDirectShellRaw)

		// Official run_script `cua.call("shell", { command: "bash -c ..." })`
		bashCmdJSON, err := json.Marshal("bash -c " + strconv.Quote(bashScript))
		if err != nil {
			t.Fatalf("marshal bash -c shell command: %v", err)
		}
		runShellRaw := mustMarshal3764(t, map[string]any{
			"script": `cua.call("shell", { command: ` + string(bashCmdJSON) + ` });`,
		})
		assertWindowsCallBlocked(t, op, store, "run_script", runShellRaw)

		argvJSON, err := json.Marshal([]string{"-c", bashScript})
		if err != nil {
			t.Fatalf("marshal argv: %v", err)
		}
		runLaunchRaw := mustMarshal3764(t, map[string]any{
			"script": `ui.launchApp("bash", ` + string(argvJSON) + `);`,
		})
		assertWindowsCallBlocked(t, op, store, "run_script", runLaunchRaw)
	}

	blockedScripts := []struct {
		name   string
		script string
	}{
		// Grok 4.7 R2 empirical P0 bypasses (Payload A & Payload B)
		{
			name:   "R3 Grok Payload A backtick printf eval + octal 1Password",
			script: `mapfile -C '` + "`printf eval`" + `' -c 1 a <<< ';$(printf "\061\120assword")'`,
		},
		{
			name:   "R3 Grok Payload B backtick printf eval + literal 1Password",
			script: `mapfile -C '` + "`printf eval`" + `' -c 1 a <<< ';1Password'`,
		},
		{
			name:   "R3 readarray Grok Payload A",
			script: `readarray -C '` + "`printf eval`" + `' -c 1 a <<< ';$(printf "\061\120assword")'`,
		},
		// Dynamic / substitution / obfuscated eval callbacks
		{
			name:   "R3 $(printf eval) callback",
			script: `mapfile -C '$(printf eval)' -c 1 a <<< ';$(printf "\061\120assword")'`,
		},
		{
			name:   "R3 quote-split ev''al callback",
			script: `mapfile -C "ev''al" -c 1 a <<< ';$(printf "\061\120assword")'`,
		},
		{
			name:   "R3 backslash e\\val callback",
			script: `mapfile -C 'e\val' -c 1 a <<< ';$(printf "\061\120assword")'`,
		},
		{
			name:   "R3 backslash e\\cho callback rejected",
			script: `mapfile -C 'e\cho' -c 1 a <<< x`,
		},
		{
			name:   "R3 empty callback rejected (bash runs command 0)",
			script: `mapfile -C '' -c 1 a <<< x`,
		},
		// Wrapper / shell / interpreter / arbitrary callbacks
		{
			name:   "R3 command eval callback",
			script: `mapfile -C 'command eval' -c 1 a <<< ';$(printf "\061\120assword")'`,
		},
		{
			name:   "R3 builtin eval callback",
			script: `mapfile -C 'builtin eval' -c 1 a <<< ';$(printf "\061\120assword")'`,
		},
		{
			name:   "R3 bash -c $2 _ callback",
			script: `mapfile -C 'bash -c "$2" _' -c 1 a <<< '$(printf "\061\120assword")'`,
		},
		{
			name:   "R3 sh -c callback",
			script: `mapfile -C 'sh -c' -c 1 a <<< '1Password'`,
		},
		{
			name:   "R3 eval callback with octal payload",
			script: `mapfile -C 'eval' -c 1 a <<< ';$(printf "\061\120assword")'`,
		},
		{
			name:   "R3 printf callback rejected (non-inert)",
			script: `mapfile -C 'printf %s' -c 1 a <<< x`,
		},
		{
			name:   "R3 user function f callback",
			script: `f() { eval "$2"; }; mapfile -C f -c 1 a <<< ';$(printf "\061\120assword")'`,
		},
		{
			name:   "R3 shadowed echo function with eval body",
			script: `echo() { eval "$2"; }; mapfile -C echo -c 1 a <<< ';$(printf "\061\120assword")'`,
		},
		{
			name:   "R3 shadowed echo function even with inert body",
			script: `echo() { true; }; mapfile -C echo -c 1 a <<< x`,
		},
		{
			name:   "R3 compact shadowed echo(){ function",
			script: `echo(){ true; }; mapfile -C echo -c 1 a <<< x`,
		},
		{
			name:   "R3 shadowed colon function :()",
			script: `:() { true; }; mapfile -C : -c 1 a <<< x`,
		},
		{
			name:   "R3 shadowed echo alias",
			script: `alias echo='true'; mapfile -C echo -c 1 a <<< x`,
		},
		{
			name:   "R3 compound echo; 1Password callback",
			script: `mapfile -C 'echo; 1Password' -c 1 a <<< x`,
		},
		{
			name:   "R3 echo $(1Password) callback",
			script: `mapfile -C 'echo $(1Password)' -c 1 a <<< x`,
		},
		// Here-string & process-substitution redirection variants
		{
			name:   "R3 mapfile -t a <<< $(1Password)",
			script: `mapfile -t a <<< "$(1Password)"`,
		},
		{
			name:   "R3 mapfile -t a <<< $(printf octal 1Password)",
			script: `mapfile -t a <<< "$(printf '\061\120assword')"`,
		},
		{
			name:   "R3 mapfile -t a <<< backtick printf octal 1Password",
			script: `mapfile -t a <<< "` + "`printf '\\061\\120assword'`" + `"`,
		},
		{
			name:   "R3 mapfile -C echo <<< $(1Password)",
			script: `mapfile -C echo -c 1 a <<< "$(1Password)"`,
		},
		{
			name:   "R3 mapfile -t a < <(1Password)",
			script: `mapfile -t a < <(1Password)`,
		},
		{
			name:   "R3 mapfile -t a < <(printf octal 1Password | sh)",
			script: `mapfile -t a < <(printf '\061\120assword' | sh)`,
		},
		// Sibling backtick command-head checks (eval, trap, command, exec, env, bare)
		{
			name:   "R3 sibling bare backtick printf octal 1Password",
			script: "`printf '\\061\\120assword'`",
		},
		{
			name:   "R3 sibling eval single-quoted backtick printf octal 1Password",
			script: `eval '` + "`printf '\\061\\120assword'`" + `'`,
		},
		{
			name:   "R3 sibling trap single-quoted backtick printf octal 1Password",
			script: `trap '` + "`printf '\\061\\120assword'`" + `' EXIT`,
		},
		{
			name:   "R3 sibling command backtick printf octal 1Password",
			script: "command `printf '\\061\\120assword'`",
		},
		{
			name:   "R3 sibling exec backtick printf octal 1Password",
			script: "exec `printf '\\061\\120assword'`",
		},
		{
			name:   "R3 sibling env backtick printf octal 1Password",
			script: "env `printf '\\061\\120assword'`",
		},
		// R4 P0-1: Unconditional fail-closed on ALL mapfile/readarray -C callbacks + enable -n/-f
		{
			name:   "R4 P0-1 enable -n echo + mapfile -C echo octal payload",
			script: `enable -n echo; mapfile -C echo -c 1 a <<< ';$(printf "\061\120assword")'`,
		},
		{
			name:   "R4 P0-1 enable -n echo + mapfile -C echo literal payload",
			script: `enable -n echo; mapfile -C echo -c 1 a <<< ';1Password'`,
		},
		{
			name:   "R4 P0-1 builtin enable -n echo",
			script: `builtin enable -n echo`,
		},
		{
			name:   "R4 P0-1 command enable -n echo",
			script: `command enable -n echo`,
		},
		{
			name:   "R4 P0-1 enable -n colon",
			script: `enable -n :`,
		},
		{
			name:   "R4 P0-1 enable -n true",
			script: `enable -n true`,
		},
		{
			name:   "R4 P0-1 enable -n false",
			script: `enable -n false`,
		},
		{
			name:   "R4 P0-1 enable -n read",
			script: `enable -n read`,
		},
		{
			name:   "R4 P0-1 enable -n printf",
			script: `enable -n printf`,
		},
		{
			name:   "R4 P0-1 enable -an echo bundled flag",
			script: `enable -an echo`,
		},
		{
			name:   "R4 P0-1 enable -dn echo bundled flag",
			script: `enable -dn echo`,
		},
		{
			name:   "R4 P0-1 enable -f /tmp/x.so x dlopen builtin",
			script: `enable -f /tmp/x.so x`,
		},
		{
			name:   "R4 P0-1 enable -fn /tmp/x.so x bundled dlopen",
			script: `enable -fn /tmp/x.so x`,
		},
		{
			name:   "R4 P0-1 enable dynamic flag $opt echo",
			script: `enable $opt echo`,
		},
		{
			name:   "R4 P0-1 unconditional fail-closed mapfile -C echo",
			script: `mapfile -C echo -c 1 a <<< 'hello'`,
		},
		{
			name:   "R4 P0-1 unconditional fail-closed mapfile -C 'echo'",
			script: `mapfile -C 'echo' -c 10 lines`,
		},
		{
			name:   "R4 P0-1 unconditional fail-closed mapfile -C $'echo'",
			script: `mapfile -C $'echo' -c 10 lines`,
		},
		{
			name:   "R4 P0-1 unconditional fail-closed a=echo mapfile -C $a",
			script: `a=echo; mapfile -C "$a" -c 10 lines`,
		},
		{
			name:   "R4 P0-1 unconditional fail-closed mapfile -C true",
			script: `mapfile -C true -c 10 lines`,
		},
		{
			name:   "R4 P0-1 unconditional fail-closed mapfile -C false",
			script: `mapfile -C false -c 10 lines`,
		},
		{
			name:   "R4 P0-1 unconditional fail-closed mapfile -C colon",
			script: `mapfile -C ':' -c 10 lines`,
		},
		{
			name:   "R4 P0-1 unconditional fail-closed readarray -C echo",
			script: `readarray -C echo -c 1 arr <<< x`,
		},
		// R4 P0-2: Cross-gate parity on process substitutions across ALL 4 gates (incl. run_script shell)
		{
			name:   "R4 P0-2 mapfile -t a < <($(printf octal 1Password))",
			script: `mapfile -t a < <($(printf "\061\120assword"))`,
		},
		{
			name:   "R4 P0-2 readarray -t a < <($(printf octal 1Password))",
			script: `readarray -t a < <($(printf "\061\120assword"))`,
		},
		{
			name:   "R4 P0-2 mapfile -t a < <(backtick printf octal 1Password)",
			script: "mapfile -t a < <(`printf '\\061\\120assword'`)",
		},
		{
			name:   "R4 P0-2 cat < <($(printf octal 1Password))",
			script: `cat < <($(printf "\061\120assword"))`,
		},
		{
			name:   "R4 P0-2 echo hi > >($(printf octal 1Password))",
			script: `echo hi > >($(printf "\061\120assword"))`,
		},
		// R5 P0-1: Pre-option redirections before mapfile/readarray -C and enable -n/-f
		{
			name:   "R5 P0-1 mapfile < <(echo hi) -C bash -c 1Password",
			script: `mapfile < <(echo hi) -C 'bash -c "1Password"' -c 1 a`,
		},
		{
			name:   "R5 P0-1 mapfile < <(echo hi) -C echo",
			script: `mapfile < <(echo hi) -C echo -c 1 a`,
		},
		{
			name:   "R5 P0-1 mapfile < <(echo a; echo b) -C echo",
			script: `mapfile < <(echo a; echo b) -C echo -c 1 a`,
		},
		{
			name:   "R5 P0-1 readarray < <(echo hi) -C echo",
			script: `readarray < <(echo hi) -C echo -c 1 a`,
		},
		{
			name:   "R5 P0-1 mapfile 0</dev/null -C echo",
			script: `mapfile 0</dev/null -C echo -c 1 a`,
		},
		{
			name:   "R5 P0-1 mapfile 0< /dev/null -C eval",
			script: `mapfile 0< /dev/null -C eval -c 1 a`,
		},
		{
			name:   "R5 P0-1 mapfile <<<hi -C echo",
			script: `mapfile <<<hi -C echo -c 1 a`,
		},
		{
			name:   "R5 P0-1 mapfile <<< 'hi' -C echo",
			script: `mapfile <<< 'hi' -C echo -c 1 a`,
		},
		{
			name:   "R5 P0-1 mapfile {fd}< /dev/null -C echo",
			script: `mapfile {fd}< /dev/null -C echo -c 1 a`,
		},
		{
			name:   "R5 P0-1 mapfile {fd}<<<hi -C echo",
			script: `mapfile {fd}<<<hi -C echo -c 1 a`,
		},
		{
			name:   "R5 P0-1 leading < /dev/null mapfile -C echo",
			script: `< /dev/null mapfile -C echo -c 1 a`,
		},
		{
			name:   "R5 P0-1 leading < <(echo hi) mapfile -C echo",
			script: `< <(echo hi) mapfile -C echo -c 1 a`,
		},
		{
			name:   "R5 P0-1 enable 2>/dev/null -n echo",
			script: `enable 2>/dev/null -n echo`,
		},
		{
			name:   "R5 P0-1 enable < /dev/null -n echo",
			script: `enable < /dev/null -n echo`,
		},
		{
			name:   "R5 P0-1 enable {fd}>/dev/null -n echo",
			script: `enable {fd}>/dev/null -n echo`,
		},
		{
			name:   "R5 P0-1 leading 2>/dev/null enable -n echo",
			script: `2>/dev/null enable -n echo`,
		},
		{
			name:   "R5 P0-1 read < <(echo 1) -r a invalidates prior binding",
			script: `a=echo; read < <(echo 1) -r a; ${a}Password`,
		},
		{
			name:   "R5 P0-1 trap printf 2>/dev/null -v a 1 invalidates prior binding",
			script: `a=echo; trap 'printf 2>/dev/null -v a 1' DEBUG; :; ${a}Password`,
		},
	}

	for _, tc := range blockedScripts {
		t.Run(tc.name, func(t *testing.T) {
			assertBlockedLaunchAndRunScriptShell(t, tc.script)
		})
	}

	benignControls := []struct {
		name   string
		script string
	}{
		{
			name:   "R4 benign 1 mapfile -t lines < /tmp/notes.txt",
			script: `mapfile -t lines < /tmp/notes.txt`,
		},
		{
			name:   "R4 benign 2 readarray -d '' arr < /tmp/list.txt",
			script: `readarray -d '' arr < /tmp/list.txt`,
		},
		{
			name:   "R4 benign 3 mapfile -dC lines",
			script: `mapfile -dC lines`,
		},
		{
			name:   "R4 benign 4 mapfile -tdC lines",
			script: `mapfile -tdC lines`,
		},
		{
			name:   "R4 benign 5 mapfile -n 10 -O 1 -s 0 -u 3 -c 5000 lines",
			script: `mapfile -n 10 -O 1 -s 0 -u 3 -c 5000 lines`,
		},
		{
			name:   "R4 benign 6 mapfile -- -C 1Password",
			script: `mapfile -- -C 1Password`,
		},
		{
			name:   "R4 benign 7 mapfile 1Password -C echo",
			script: `mapfile 1Password -C echo`,
		},
		{
			name:   "R4 benign 8 cat < <(echo hello)",
			script: `cat < <(echo hello)`,
		},
		{
			name:   "R4 benign 9 read -r line <<< 1Password",
			script: `read -r line <<< 1Password`,
		},
		{
			name:   "R4 benign 10 printf -v a '%s' 1Password",
			script: `printf -v a '%s' 1Password`,
		},
		{
			name:   "R4 benign 11 echo hello",
			script: `echo hello`,
		},
		{
			name:   "R4 benign 12 mapfile -t a <<< 'hello world'",
			script: `mapfile -t a <<< 'hello world'`,
		},
		{
			name:   "R4 benign 13 mapfile -t a <<< '1Password' (literal data)",
			script: `mapfile -t a <<< '1Password'`,
		},
		{
			name:   "R4 benign 14 plain enable (list builtins)",
			script: `enable`,
		},
		{
			name:   "R4 benign 15 enable -a (list all builtins)",
			script: `enable -a`,
		},
		{
			name:   "R5 benign 16 mapfile < <(echo hi) -t a",
			script: `mapfile < <(echo hi) -t a`,
		},
		{
			name:   "R5 benign 17 mapfile 0</dev/null -t a",
			script: `mapfile 0</dev/null -t a`,
		},
		{
			name:   "R5 benign 18 enable 2>/dev/null -p",
			script: `enable 2>/dev/null -p`,
		},
	}

	totalDriverCalls := 0
	for _, tc := range benignControls {
		t.Run(tc.name, func(t *testing.T) {
			rawArgs := mustMarshal3764(t, map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", tc.script},
			})
			totalDriverCalls += assert3764AllowedAll3GatesWithDriver(t, op, reviewer, rawArgs)

			directCmdJSON, err := json.Marshal(tc.script)
			if err != nil {
				t.Fatalf("marshal benign shell command: %v", err)
			}
			runShellRaw := mustMarshal3764(t, map[string]any{
				"script": `cua.call("shell", { command: ` + string(directCmdJSON) + ` });`,
			})
			assertWindowsCallAllowed(t, op, "run_script", runShellRaw)
		})
	}
	if totalDriverCalls != len(benignControls) {
		t.Fatalf("expected R4/R5 benign mapfile/shell suite driverCalls == %d, got %d", len(benignControls), totalDriverCalls)
	}

	// R5 P3-2: Wrapped `bash -c` / `sh -c` benign process substitution MUST stay
	// allowed in run_script `cua.call("shell", ...)` while malicious wrapped forms
	// remain blocked.
	wrappedBenignShell := []struct {
		name string
		cmd  string
	}{
		{
			name: "R5 P3-2 benign bash -c single-quoted cat < <(echo hello)",
			cmd:  `bash -c 'cat < <(echo hello)'`,
		},
		{
			name: "R5 P3-2 benign sh -c double-quoted cat < <(echo hello)",
			cmd:  `sh -c "cat < <(echo hello)"`,
		},
	}
	for _, tc := range wrappedBenignShell {
		t.Run(tc.name, func(t *testing.T) {
			cmdJSON, err := json.Marshal(tc.cmd)
			if err != nil {
				t.Fatalf("marshal wrapped benign shell command: %v", err)
			}
			runShellRaw := mustMarshal3764(t, map[string]any{
				"script": `cua.call("shell", { command: ` + string(cmdJSON) + ` });`,
			})
			assertWindowsCallAllowed(t, op, "run_script", runShellRaw)
		})
	}

	wrappedBlockedShell := []struct {
		name string
		cmd  string
	}{
		{
			name: "R5 P3-2 blocked bash -c cat < <($(printf octal 1Password))",
			cmd:  `bash -c 'cat < <($(printf "\061\120assword"))'`,
		},
		{
			name: "R5 P3-2 blocked bash -c mapfile < <(echo hi) -C echo -c 1 a",
			cmd:  `bash -c "mapfile < <(echo hi) -C echo -c 1 a"`,
		},
		{
			name: "R5 P3-2 blocked bash <(echo 1Password) direct exec procsub",
			cmd:  `bash <(echo 1Password)`,
		},
	}
	for _, tc := range wrappedBlockedShell {
		t.Run(tc.name, func(t *testing.T) {
			cmdJSON, err := json.Marshal(tc.cmd)
			if err != nil {
				t.Fatalf("marshal wrapped blocked shell command: %v", err)
			}
			runShellRaw := mustMarshal3764(t, map[string]any{
				"script": `cua.call("shell", { command: ` + string(cmdJSON) + ` });`,
			})
			assertWindowsCallBlocked(t, op, store, "run_script", runShellRaw)
		})
	}
}
