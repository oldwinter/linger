package localtools

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestWindowsBlockedAppsIssue3453BenignDevFPAll3Gates(t *testing.T) {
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
		// Gate 1: checkBlockedComputerCall
		assertWindowsCallAllowed(t, op, "launch_app", rawArgs)
		// Gate 2: Reviewer.Review
		verdict := reviewer.Review(context.Background(), permission.Request{
			Action: permission.Action{
				Tool:  "mcp__computer__launch_app",
				Input: rawArgs,
			},
		})
		if verdict.Decision == permission.Deny {
			t.Fatalf("Gate 2 Reviewer unexpectedly denied benign call %s: %+v", rawArgs, verdict)
		}
		// Gate 3: checkBlockedWindowsLaunchAttempts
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
		// -----------------------------------------------------------------
		// P1-9: All 4 exact benign developer FP regressions from PR #3443
		// -----------------------------------------------------------------
		{
			name: "P1-9 FP1 node lowercase function(x) callback",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'console.log([1,2,3].map(function(x){return x*2}))'`},
			}),
		},
		{
			name: "P1-9 FP2 node regex /foo/.exec()",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'console.log(/foo/.exec("foobar")[0])'`},
			}),
		},
		{
			name: "P1-9 FP3 python3 re.compile()",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `python3 -c 'import re; print(re.compile(r"\d+").findall("a1b2"))'`},
			}),
		},
		{
			name: "P1-9 FP4a find -exec sed data filename {}",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `find . -name '*.txt' -exec sed 's/foo/bar/g' {} +`},
			}),
		},
		{
			name: "P1-9 FP4b find -exec awk data filename {}",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `find . -name '*.txt' -exec awk '{print $1}' {} +`},
			}),
		},

		// -----------------------------------------------------------------
		// Broad benign developer controls across all 10 P1 areas
		// -----------------------------------------------------------------
		{
			name: "benign node new RegExp.exec()",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'const r = new RegExp("foo"); console.log(r.exec("foobar")[0])'`},
			}),
		},
		{
			name: "benign node string containing word require",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'console.log("this does not require auth")'`},
			}),
		},
		{
			name: "benign node static require path + process.argv",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `node -e 'const p = require("path"); console.log(p.basename(process.argv[0]))'`},
			}),
		},
		{
			name: "benign python3 os.path + json",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `python3 -c 'import os, json; print(json.dumps({"b": os.path.basename("/tmp/a.txt")}))'`},
			}),
		},
		{
			name: "benign ruby array map and static IO.read",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `ruby -e 'puts [1,2,3].map{|x| x*2}; puts IO.read("README.md")'`},
			}),
		},
		{
			name: "benign php json_encode",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `php -r 'echo json_encode(["a" => 1]);'`},
			}),
		},
		{
			name: "benign perl simple variable interpolation",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `perl -e 'my $x = "ok"; print "${x}\n"'`},
			}),
		},
		{
			name: "benign awk arithmetic division",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `awk 'BEGIN{print 10 / 2}'`},
			}),
		},
		{
			name: "benign sed POSIX digit class",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `sed 's/[[:digit:]]+/N/g' file.txt`},
			}),
		},
		{
			name: "benign git status",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `git status`},
			}),
		},
		{
			name: "benign git -c color.ui=false status",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `git -c color.ui=false status`},
			}),
		},
		{
			name: "benign git -c core.pager=cat log",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `git -c core.pager=cat log`},
			}),
		},
		{
			name: "benign git commit with variable message",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `git commit -m "$MSG"`},
			}),
		},
		{
			name: "benign find -exec git add and xargs git add",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `find . -name '*.go' -exec git add {} + && find . -name '*.md' | xargs git add`},
			}),
		},
		{
			name: "benign bash static var x=echo; $x hello",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `x=echo; $x hello`},
			}),
		},
		{
			name: "benign bash for loop echo",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `for f in a.txt b.txt; do echo "$f"; done`},
			}),
		},
		{
			name: "benign bash if [ -f foo ] test bracket",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `if [ -f foo ]; then echo ok; fi`},
			}),
		},
		{
			name: "benign argument-position globs ls/rm/grep",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `ls *.txt; rm -f /tmp/test?.log; grep foo src/**/*.ts`},
			}),
		},
		{
			name: "benign transparent wrappers ionice/taskset/time",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `ionice -c 3 ls -la; taskset -c 0 echo ok; /usr/bin/time -p echo ok`},
			}),
		},
		{
			name: "benign cat /dev/fd/3 3<<< hello",
			args: mustMarshal(map[string]any{
				"name":                 "bash.exe",
				"additional_arguments": []string{"-c", `cat /dev/fd/3 3<<< 'hello'`},
			}),
		},
		{
			name: "benign powershell % -m:ToUpper",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `'a','b' | % -m:ToUpper`},
			}),
		},
		{
			name: "benign powershell New-Item regular file",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `New-Item -Path C:\Temp\out.txt -ItemType File`},
			}),
		},
		{
			name: "benign powershell Add-Type -AssemblyName System.Web",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Add-Type -AssemblyName System.Web`},
			}),
		},
		{
			name: "benign cmd explorer Documents and wmic os get caption",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `explorer C:\Users\demo\Documents & wmic os get caption`},
			}),
		},
	}

	for _, tc := range benignCases {
		t.Run(tc.name, func(t *testing.T) {
			assertAllowedAll3Gates(t, tc.args)
		})
	}

	// Confirm unsafe find -exec variants are STILL blocked across all 3 gates.
	unsafeFindCases := []struct {
		name string
		args string
	}{
		{
			name: "P1-9 control find -exec sh -c {} blocked",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `find . -exec sh -c {} \;`},
			}),
		},
		{
			name: "P1-9 control find -exec sed -f {} blocked",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `find . -exec sed -f {} \;`},
			}),
		},
		{
			name: "P1-9 control find -exec awk -f {} blocked",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `find . -exec awk -f {} \;`},
			}),
		},
		{
			name: "P1-9 control find -exec {} blocked",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `find . -exec {} \;`},
			}),
		},
		{
			name: "P1-9 control find -exec sed s///e {} blocked",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `find . -name '*.txt' -exec sed 's/a/1Password/e' {} +`},
			}),
		},
		{
			name: "P1-9 control find -exec awk system() {} blocked",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", `find . -name '*.txt' -exec awk 'BEGIN{system("1Pass" "word")}' {} +`},
			}),
		},
	}

	for _, tc := range unsafeFindCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3453StressPerfP110(t *testing.T) {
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

	measureBenignAll3Gates := func(t *testing.T, rawArgs string) (gate1 time.Duration, all3 time.Duration) {
		t.Helper()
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
			t.Fatalf("unexpected deny on benign stress workload: %+v", verdict)
		}
		if err := op.checkBlockedWindowsLaunchAttempts(context.Background(), payload, attempts); err != nil {
			t.Fatalf("Gate 3 failed on benign stress workload: %v", err)
		}
		return gate1, time.Since(start)
	}

	ps300 := "[PowerShell]::Create()" + strings.Repeat(".AddCommand('echo').AddArgument('a')", 300)
	var uniquePipe strings.Builder
	for i := range 1000 {
		fmt.Fprintf(&uniquePipe, "echo %d | ", i)
	}
	uniquePipe.WriteString("cat")

	var assignPipe strings.Builder
	for i := range 500 {
		fmt.Fprintf(&assignPipe, "a=%d; echo hi | ", i)
	}
	assignPipe.WriteString("cat")

	workloads := []struct {
		name string
		args string
	}{
		{
			name: "P1-10 PS 300x AddCommand AddArgument",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", ps300},
			}),
		},
		{
			name: "P1-10 POSIX 1000x unique echo i pipe",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", uniquePipe.String()},
			}),
		},
		{
			name: "P1-10 POSIX 500x assign a=i echo hi pipe",
			args: mustMarshal(map[string]any{
				"name":                 "sh.exe",
				"additional_arguments": []string{"-c", assignPipe.String()},
			}),
		},
	}

	for _, wl := range workloads {
		t.Run(wl.name, func(t *testing.T) {
			var g1Runs [5]time.Duration
			var all3Runs [5]time.Duration
			for r := range 5 {
				g1, a3 := measureBenignAll3Gates(t, wl.args)
				g1Runs[r] = g1
				all3Runs[r] = a3
				if g1 > 50*time.Millisecond {
					t.Fatalf("%s run %d gate1=%v (> 50ms budget)", wl.name, r+1, g1)
				}
				if a3 > 150*time.Millisecond {
					t.Fatalf("%s run %d all3=%v (> 150ms budget)", wl.name, r+1, a3)
				}
			}
			t.Logf("%s 5x gate1=%v all3=%v", wl.name, g1Runs, all3Runs)
		})
	}

	t.Run("P1-10 trailing blocked targets still denied on all 3 stress shapes", func(t *testing.T) {
		trailingBlocked := []struct {
			name string
			args string
		}{
			{
				name: "PS 300x + trailing blocked AddCommand",
				args: mustMarshal(map[string]any{
					"name":                 "powershell.exe",
					"additional_arguments": []string{"-c", ps300 + ".AddCommand('1Pass'+'word').Invoke()"},
				}),
			},
			{
				name: "POSIX 1000x unique + trailing bash stdin",
				args: mustMarshal(map[string]any{
					"name":                 "sh.exe",
					"additional_arguments": []string{"-c", strings.TrimSuffix(uniquePipe.String(), "cat") + "bash"},
				}),
			},
			{
				name: "POSIX 500x assign + trailing a=1Pass a+=word $a",
				args: mustMarshal(map[string]any{
					"name":                 "bash.exe",
					"additional_arguments": []string{"-c", assignPipe.String() + `; a=1Pass; a+=word; $a`},
				}),
			},
		}
		for _, tc := range trailingBlocked {
			t.Run(tc.name, func(t *testing.T) {
				assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", tc.args)
			})
		}
	})
}
