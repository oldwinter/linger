package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestWindowsBlockedAppsIssue3383PosixAll7Classes(t *testing.T) {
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
		tool string
		args string
	}{
		// -----------------------------------------------------------------
		// P1-P: env -S / --split-string=, /usr/bin/env, /usr/bin/nohup, exec -afoo
		// -----------------------------------------------------------------
		{
			name: "P1-P sh -c env -S 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `env -S 1Password`},
			}),
		},
		{
			name: "P1-P sh -c env -S cmd /c 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `env -S 'cmd /c 1P"a"ssword'`},
			}),
		},
		{
			name: "P1-P sh -c env --split-string=1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `env --split-string=1Password`},
			}),
		},
		{
			name: "P1-P direct env.exe -S 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "env.exe",
				"additional_arguments": []string{"-S", "1Password"},
			}),
		},
		{
			name: "P1-P sh -c /usr/bin/env cmd /c 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `/usr/bin/env cmd /c 1P"a"ssword`},
			}),
		},
		{
			name: "P1-P sh -c /usr/bin/nohup cmd /c 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `/usr/bin/nohup cmd /c 1P"a"ssword`},
			}),
		},
		{
			name: "P1-P sh -c exec -afoo cmd /c 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `exec -afoo cmd /c 1P"a"ssword`},
			}),
		},
		{
			name: "P1-P sh -c exec -cafoo cmd /c 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `exec -cafoo cmd /c 1P"a"ssword`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-Q: awk/perl hex (\xHH) and octal (\NNN) escapes
		// -----------------------------------------------------------------
		{
			name: "P1-Q awk system hex escape \\x31Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `awk 'BEGIN{system("\x31Password")}'`},
			}),
		},
		{
			name: "P1-Q awk system octal escape \\061Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `awk 'BEGIN{system("\061Password")}'`},
			}),
		},
		{
			name: "P1-Q perl system hex escape \\x31Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'system("\x31Password")'`},
			}),
		},
		{
			name: "P1-Q perl exec octal escape \\061Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'exec("\061Password")'`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-R: awk pipe multi-literal concat, regex [/] class, attached -e
		// -----------------------------------------------------------------
		{
			name: "P1-R awk pipe multi-literal concat",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `awk 'BEGIN{print "" | "1P" "assword"}'`},
			}),
		},
		{
			name: "P1-R awk regex [/] char class quote desync",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `awk 'BEGIN{if("" ~ /[/] " /) {} system("1Password")}'`},
			}),
		},
		{
			name: "P1-R gawk attached -e prog",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `gawk -e'BEGIN{system("1Pass" "word")}'`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-S: perl CORE::, no-space system", s///e, q("), open \x7c
		// -----------------------------------------------------------------
		{
			name: "P1-S perl CORE::system",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'CORE::system("1Pass"."word")'`},
			}),
		},
		{
			name: "P1-S perl CORE::exec",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'CORE::exec("1Pass"."word")'`},
			}),
		},
		{
			name: "P1-S perl CORE::open pipe",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'CORE::open(F, "1Pass"."word|")'`},
			}),
		},
		{
			name: "P1-S perl no-space system\"",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'system"1Pass"."word"'`},
			}),
		},
		{
			name: "P1-S perl s///e eval substitution",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e '$_="a";s/a/system("1Pass"."word")/e'`},
			}),
		},
		{
			name: "P1-S perl q(\") balanced delimiter quote desync",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'q(");system("1Pass"."word")'`},
			}),
		},
		{
			name: "P1-S perl open escaped \\x7c pipe",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'open(F, "1Pass"."word\x7c")'`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-T: sed [ delimiter & value-taking -l N
		// -----------------------------------------------------------------
		{
			name: "P1-T sed [ delimiter s[x[\\x31Password[e",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `sed 's[x[\x31Password[e'`},
			}),
		},
		{
			name: "P1-T sed -l 80 1e",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `sed -l 80 '1e cmd /c 1P"a"ssword'`},
			}),
		},
		{
			name: "P1-T sed --line-length 80 1e",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `sed --line-length 80 '1e cmd /c 1P"a"ssword'`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-U: POSIX stdin / here-doc / process substitution
		// -----------------------------------------------------------------
		{
			name: "P1-U bash /dev/stdin <<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `bash /dev/stdin <<< 'cmd /c 1P"a"ssword'`},
			}),
		},
		{
			name: "P1-U piped printf | bash /dev/stdin",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `printf '1Pass%s\n' word | bash /dev/stdin`},
			}),
		},
		{
			name: "P1-U source <(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `source <(printf '1Pass%s\n' word)`},
			}),
		},
		{
			name: "P1-U dot . <(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `. <(printf '1Pass%s\n' word)`},
			}),
		},
		{
			name: "P1-U perl <<< here-string",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl <<< 'system("1Pass"."word")'`},
			}),
		},
		{
			name: "P1-U piped echo | perl",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `echo 'system("1Pass"."word")' | perl`},
			}),
		},
		{
			name: "P1-U perl here-doc <<EOF",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", "perl <<'EOF'\nsystem(\"1Pass\".\"word\")\nEOF"},
			}),
		},
		{
			name: "P1-U awk -f - <<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `awk -f - <<< 'BEGIN{system("1Pass" "word")}'`},
			}),
		},
		{
			name: "P1-U sed -f - <<<",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `sed -f - /etc/hostname <<< '1e cmd /c 1P"a"ssword'`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-V: Bash += / printf -v / read / mapfile / {1P,}assword / wrappers / interpreters
		// -----------------------------------------------------------------
		{
			name: "P1-V bash a=1Pass; a+=word; $a",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `a=1Pass; a+=word; $a`},
			}),
		},
		{
			name: "P1-V bash printf -v a \"%s%s\" 1Pass word; $a",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `printf -v a "%s%s" 1Pass word; $a`},
			}),
		},
		{
			name: "P1-V bash read -r a invalidates prior echo binding",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `a=echo; read -r a < <(printf "%s%s\n" 1Pass word); $a`},
			}),
		},
		{
			name: "P1-V bash mapfile invalidates prior binding",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `a=echo; mapfile -t a < <(printf "1Password\n"); $a`},
			}),
		},
		{
			name: "P1-V bash brace expansion {1P,}assword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `{1P,}assword`},
			}),
		},
		{
			name: "P1-V find -exec cmd /c 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `find /dev/null -exec cmd /c 1P"a"ssword \;`},
			}),
		},
		{
			name: "P1-V script -q -c cmd /c 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `script -q -c 'cmd /c 1P"a"ssword' /dev/null`},
			}),
		},
		{
			name: "P1-V flock /tmp/x cmd /c 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `flock /tmp/x cmd /c 1P"a"ssword`},
			}),
		},
		{
			name: "P1-V watch -n 1 cmd /c 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `watch -n 1 'cmd /c 1P"a"ssword'`},
			}),
		},
		{
			name: "P1-V busybox sh -c cmd /c 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `busybox sh -c 'cmd /c 1P"a"ssword'`},
			}),
		},
		{
			name: "P1-V python3 -c os.system concat",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `python3 -c 'import os; os.system("1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-V python -c subprocess.Popen",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python.exe",
				"additional_arguments": []string{"-c", `import subprocess; subprocess.Popen(["1Pass"+"word"])`},
			}),
		},
		{
			name: "P1-V node -e child_process execSync",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'require("child_process").execSync("1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-V node -e dynamic require concat",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'require("child"+"_process").exec("1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-V ruby -e system concat",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `ruby -e 'system("1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-V php -r system concat",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `php -r 'system("1Pass"."word");'`},
			}),
		},
		{
			name: "P1-V run_script python3 os.system",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"sh.exe", additional_arguments:["-c", "python3 -c 'import os; os.system(\"1Pass\"+\"word\")'"]});`,
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3383PosixBenignAndPipePerfP2W(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		return string(raw)
	}

	allowedCases := []struct {
		name string
		tool string
		args string
	}{
		{
			name: "benign cat here-doc <<EOF",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", "cat <<EOF\nhello world\nEOF"},
			}),
		},
		{
			name: "benign grep here-string",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `grep foo <<< "bar foo"`},
			}),
		},
		{
			name: "benign find without -exec",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `find . -name '*.go'`},
			}),
		},
		{
			name: "benign env FOO=bar echo ok",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `env FOO=bar echo ok`},
			}),
		},
		{
			name: "benign env -S echo ok",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `env -S 'echo ok'`},
			}),
		},
		{
			name: "benign awk print $1",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `awk '{print $1}' file.txt`},
			}),
		},
		{
			name: "benign sed s/foo/bar/g",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `sed 's/foo/bar/g' file.txt`},
			}),
		},
		{
			name: "benign perl print ok",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'print "ok\n"'`},
			}),
		},
		{
			name: "benign perl static file open",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'open(F, "<", "data.txt")'`},
			}),
		},
		{
			name: "benign python3 arithmetic one-liner",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `python3 -c 'print(1+1)'`},
			}),
		},
		{
			name: "benign python3 print hello",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `print("hello")`},
			}),
		},
		{
			name: "benign node console.log",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'console.log("ok")'`},
			}),
		},
		{
			name: "benign node static require path",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'const p = require("path"); console.log(p.join("a","b"))'`},
			}),
		},
		{
			name: "benign ruby puts 1+1",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `ruby -e 'puts 1+1'`},
			}),
		},
		{
			name: "benign php echo 1+1",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `php -r 'echo 1+1;'`},
			}),
		},
		{
			name: "benign bash brace expansion in non-command args",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `echo {a,b}`},
			}),
		},
		{
			name: "benign busybox ls -la",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `busybox ls -la`},
			}),
		},
		{
			name: "benign flock echo ok",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `flock /tmp/x echo ok`},
			}),
		},
	}

	for _, tc := range allowedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallAllowed(t, op, tc.tool, tc.args)
		})
	}

	measureBenignAll3Gates := func(t *testing.T, rawArgs string) (gate1 time.Duration, all3 time.Duration) {
		t.Helper()
		reviewer := &permission.Reviewer{
			BlockedComputerApps: store,
			LocalAllowed:        func(string, string) bool { return true },
			ResolveComputerTarget: func(ctx context.Context, fullTool, input string) *permission.Desktop {
				short := strings.TrimPrefix(fullTool, "mcp__computer__")
				return op.resolveCrossOSAppTarget(ctx, short, json.RawMessage(input))
			},
		}
		var payload map[string]any
		if err := json.Unmarshal([]byte(rawArgs), &payload); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		attempts := buildWindowsLaunchAttempts(payload, resolveCanonicalWindowsAppSpec(windowsLaunchSelector(payload)))

		start := time.Now()
		assertWindowsCallAllowed(t, op, "launch_app", rawArgs)
		gate1 = time.Since(start)
		verdict := reviewer.Review(context.Background(), permission.Request{
			Action: permission.Action{
				Tool:  "mcp__computer__launch_app",
				Input: rawArgs,
			},
		})
		if verdict.Decision == permission.Deny {
			t.Fatalf("unexpected deny on benign call: %+v", verdict)
		}
		if blockErr := op.checkBlockedWindowsLaunchAttempts(context.Background(), payload, attempts); blockErr != nil {
			t.Fatalf("checkBlockedWindowsLaunchAttempts benign failed: %v", blockErr)
		}
		return gate1, time.Since(start)
	}

	t.Run("P2-W N=1000 repeated echo hi pipe benign all 3 gates within 150ms", func(t *testing.T) {
		payload := mustMarshal(map[string]any{
			"name":                 "sh.exe",
			"additional_arguments": []string{"-c", strings.Repeat("echo hi | ", 1000) + "cat"},
		})
		g1, all3 := measureBenignAll3Gates(t, payload)
		t.Logf("P2-W N=1000 repeated echo hi | cat gate1=%v 3-gate=%v", g1, all3)
		if all3 > 150*time.Millisecond {
			t.Fatalf("P2-W N=1000 pipeline took %v (> 150ms budget)", all3)
		}
	})

	t.Run("P2-W N=2000 repeated echo hi pipe benign all 3 gates within 150ms", func(t *testing.T) {
		payload := mustMarshal(map[string]any{
			"name":                 "sh.exe",
			"additional_arguments": []string{"-c", strings.Repeat("echo hi | ", 2000) + "cat"},
		})
		g1, all3 := measureBenignAll3Gates(t, payload)
		t.Logf("P2-W N=2000 repeated echo hi | cat gate1=%v 3-gate=%v", g1, all3)
		if all3 > 150*time.Millisecond {
			t.Fatalf("P2-W N=2000 pipeline took %v (> 150ms budget)", all3)
		}
	})

	t.Run("P2-W N=1000 repeated echo hi pipe trailing blocked app STILL DENIED all 3 gates", func(t *testing.T) {
		for _, suffix := range []string{`1Password`, `cmd /c 1P"a"ssword`, `bash`} {
			payload := mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", strings.Repeat("echo hi | ", 1000) + suffix},
			})
			start := time.Now()
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", payload)
			elapsed := time.Since(start)
			t.Logf("P2-W N=1000 trailing [%s] 3-gate elapsed=%v", suffix, elapsed)
			if elapsed > 150*time.Millisecond {
				t.Fatalf("P2-W N=1000 trailing [%s] took %v (> 150ms budget)", suffix, elapsed)
			}
		}
	})

	t.Run("P2-W repeated var mutation invalidates dedup cache", func(t *testing.T) {
		payload := mustMarshal(map[string]any{
			"name":                 "bash.exe",
			"additional_arguments": []string{"-c", strings.Repeat("echo hi; ", 12) + `a=1Pass; a+=word; $a`},
		})
		assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", payload)
	})
}
