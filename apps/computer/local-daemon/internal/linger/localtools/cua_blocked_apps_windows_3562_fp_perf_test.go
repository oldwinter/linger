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

func TestWindowsBlockedAppsIssue3562All16BenignDevFPsAll3Gates(t *testing.T) {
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
		// All 16 Benign Dev Command False Positives from #3562
		{
			name: "FP-01 sed s///w filename containing e",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `sed 's/foo/bar/w /tmp/result.txt' input.txt`},
			}),
		},
		{
			name: "FP-02 ruby File.open with block parameter |f|",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `ruby -e 'File.open("README.md") { |f| puts f.gets }'`},
			}),
		},
		{
			name: "FP-03 ruby string literal mentioning method(x)",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `ruby -e 'puts "use method(x) carefully"'`},
			}),
		},
		{
			name: "FP-04 node require.resolve",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'console.log(require.resolve("fs"))'`},
			}),
		},
		{
			name: "FP-05 node Object.keys(require.cache)",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'console.log(Object.keys(require.cache))'`},
			}),
		},
		{
			name: "FP-06 node object property named require",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'const cfg = { require: true }; console.log(cfg.require)'`},
			}),
		},
		{
			name: "FP-07 node require package.json static bracket key",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'console.log(require("./package.json")["name"])'`},
			}),
		},
		{
			name: "FP-08 node object property named process indexed",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'const obj = { process: [1, 2] }; console.log(obj.process[0])'`},
			}),
		},
		{
			name: "FP-09 node string literal mentioning eval(x)",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'console.log("never call eval(x) in prod")'`},
			}),
		},
		{
			name: "FP-10 node string literal mentioning Function()",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'console.log("avoid Function() constructor")'`},
			}),
		},
		{
			name: "FP-11 python class instance __dict__",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `python3 -c 'class A: x=1; print(A().__dict__)'`},
			}),
		},
		{
			name: "FP-12 find | xargs sed -i static inline script",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `find . -name '*.txt' | xargs sed -i 's/foo/bar/g'`},
			}),
		},
		{
			name: "FP-13 find | xargs awk static inline script",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `find . -name '*.txt' | xargs awk '{print $1}'`},
			}),
		},
		{
			name: "FP-14 find -exec python3 -m py_compile {} +",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `find . -name '*.py' -exec python3 -m py_compile {} +`},
			}),
		},
		{
			name: "FP-15 find -exec node --check {} +",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `find . -name '*.js' -exec node --check {} +`},
			}),
		},
		{
			name: "FP-16 find -exec timeout 10 gofmt -l {} +",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `find . -name '*.go' -exec timeout 10 gofmt -l {} +`},
			}),
		},

		// Additional benign controls for #3562 hardening
		{
			name: "benign leading redir </dev/null python3 print(1)",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `</dev/null python3 -c 'print(1)'`},
			}),
		},
		{
			name: "benign NODE_OPTIONS max-old-space-size",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `NODE_OPTIONS=--max-old-space-size=4096 node -e 'console.log(1)'`},
			}),
		},
		{
			name: "benign GIT_PAGER=cat git log",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `GIT_PAGER=cat git log`},
			}),
		},
		{
			name: "benign make test",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `make test`},
			}),
		},
		{
			name: "benign PowerShell -EncodedCommand non-ASCII comment + Write-Output",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-EncodedCommand", encodePowerShellUTF16LEBase64("# " + strings.Repeat("\u03b1", 60) + "\nWrite-Output 'ok'")},
			}),
		},
		{
			name: "benign rundll32 LockWorkStation",
			args: mustMarshal(map[string]any{
				"name":                 "rundll32.exe",
				"additional_arguments": []string{"user32.dll,LockWorkStation"},
			}),
		},
		{
			name: "benign cmd explorer %USERPROFILE%\\Documents",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `explorer %USERPROFILE%\Documents`},
			}),
		},
	}

	for _, tc := range benignCases {
		t.Run(tc.name, func(t *testing.T) {
			assertAllowedAll3Gates(t, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3562All10CPUStressWorkloads(t *testing.T) {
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

	measureAll3Gates := func(t *testing.T, rawArgs string, expectBlocked bool) (gate1 time.Duration, all3 time.Duration) {
		t.Helper()
		var payload map[string]any
		if err := json.Unmarshal([]byte(rawArgs), &payload); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		attempts := buildWindowsLaunchAttempts(payload, resolveCanonicalWindowsAppSpec(windowsLaunchSelector(payload)))

		start := time.Now()
		err1 := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(rawArgs))
		gate1 = time.Since(start)
		if expectBlocked {
			if err1 == nil || !strings.Contains(err1.Error(), permission.CodeCuaAppBlockedByUser) {
				t.Fatalf("Gate 1 expected block, got %v", err1)
			}
		} else if err1 != nil {
			t.Fatalf("Gate 1 unexpected block: %v", err1)
		}
		verdict := reviewer.Review(context.Background(), permission.Request{
			Action: permission.Action{
				Tool:  "mcp__computer__launch_app",
				Input: rawArgs,
			},
		})
		if expectBlocked {
			if verdict.Decision != permission.Deny {
				t.Fatalf("Gate 2 expected Deny, got %+v", verdict)
			}
		} else if verdict.Decision == permission.Deny {
			t.Fatalf("Gate 2 unexpected Deny: %+v", verdict)
		}
		err3 := op.checkBlockedWindowsLaunchAttempts(context.Background(), payload, attempts)
		if expectBlocked {
			if err3 == nil || !strings.Contains(err3.Error(), permission.CodeCuaAppBlockedByUser) {
				t.Fatalf("Gate 3 expected block, got %v", err3)
			}
		} else if err3 != nil {
			t.Fatalf("Gate 3 unexpected block: %v", err3)
		}
		return gate1, time.Since(start)
	}

	var ps1500Unique strings.Builder
	ps1500Unique.WriteString("[PowerShell]::Create()")
	for i := range 1500 {
		fmt.Fprintf(&ps1500Unique, ".AddCommand('echo%d')", i)
	}

	workloads := []struct {
		name          string
		args          string
		expectBlocked bool
	}{
		{
			name: "CPU-01 PS 40KB unmatched open parens",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", strings.Repeat("(", 40000)},
			}),
			expectBlocked: false,
		},
		{
			name: "CPU-02 POSIX 40KB unmatched $(",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", strings.Repeat("$(", 20000)},
			}),
			expectBlocked: true,
		},
		{
			name: "CPU-03 Perl 55KB unmatched open(",
			args: mustMarshal(map[string]any{
				"name":                 "perl",
				"additional_arguments": []string{"-e", strings.Repeat("open(", 11000)},
			}),
			expectBlocked: true,
		},
		{
			name: "CPU-04 Perl 55KB unmatched system(",
			args: mustMarshal(map[string]any{
				"name":                 "perl",
				"additional_arguments": []string{"-e", strings.Repeat("system(", 7850)},
			}),
			expectBlocked: true,
		},
		{
			name: "CPU-05 Awk 55KB unmatched system(",
			args: mustMarshal(map[string]any{
				"name":                 "awk",
				"additional_arguments": []string{strings.Repeat("system(", 7850)},
			}),
			expectBlocked: true,
		},
		{
			name: "CPU-06 PS 1500x unique AddCommand",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", ps1500Unique.String()},
			}),
			expectBlocked: false,
		},
		{
			name: "CPU-07 PS 4200x unmatched AddCommand(",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", strings.Repeat(".AddCommand(", 4200)},
			}),
			expectBlocked: true,
		},
		{
			name: "CPU-08 cmd 1500x for /f",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", strings.Repeat("for /f %i in ('echo a') do echo %i & ", 1500) + "echo done"},
			}),
			expectBlocked: false,
		},
		{
			name: "CPU-09 POSIX 40KB unmatched brace token",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", "a" + strings.Repeat("{", 40000) + "}"},
			}),
			expectBlocked: false,
		},
		{
			name: "CPU-10 cmd 60KB echo caret escapes",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", "echo " + strings.Repeat("^a", 30000)},
			}),
			expectBlocked: false,
		},
	}

	for _, wl := range workloads {
		t.Run(wl.name, func(t *testing.T) {
			var g1Runs [5]time.Duration
			var all3Runs [5]time.Duration
			for r := range 5 {
				g1, a3 := measureAll3Gates(t, wl.args, wl.expectBlocked)
				g1Runs[r] = g1
				all3Runs[r] = a3
				if g1 > 150*time.Millisecond {
					t.Fatalf("%s run %d gate1=%v (> 150ms budget)", wl.name, r+1, g1)
				}
				if a3 > 150*time.Millisecond {
					t.Fatalf("%s run %d all3=%v (> 150ms budget)", wl.name, r+1, a3)
				}
			}
			t.Logf("%s 5x gate1=%v all3=%v", wl.name, g1Runs, all3Runs)
		})
	}

	t.Run("CPU-06 trailing blocked target after 1500x unique AddCommand still blocked", func(t *testing.T) {
		args := mustMarshal(map[string]any{
			"name":                 "powershell.exe",
			"additional_arguments": []string{"-c", ps1500Unique.String() + ".AddCommand('1Pass'+'word').Invoke()"},
		})
		assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", args)
	})
}
