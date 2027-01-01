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

func TestWindowsBlockedAppsIssue3603All4WinP1BypassesAll3Gates(t *testing.T) {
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
		// P1-WIN-1: Non-prefix PowerShell provider-variable assignments
		{
			name: "P1-WIN-1 destructuring $a, $function:x = 1, $sb",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$a, $function:x = 1, $sb; x`},
			}),
		},
		{
			name: "P1-WIN-1 parenthesized [void](${function:x} = $sb)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `[void](${function:x} = $sb); x`},
			}),
		},
		{
			name: "P1-WIN-1 destructuring $a, $alias:x = 1, ('Start-'+'Process')",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$a, $alias:x = 1, ('Start-'+'Process'); x ('1Pass'+'word')`},
			}),
		},

		// P1-WIN-2: Start-Job -InitializationScript / -Init
		{
			name: "P1-WIN-2 Start-Job -InitializationScript $sb",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Start-Job -InitializationScript $sb -ScriptBlock { Write-Output ok }`},
			}),
		},
		{
			name: "P1-WIN-2 Start-Job -Init $sb",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Start-Job -Init $sb -ScriptBlock { 1 }`},
			}),
		},
		{
			name: "P1-WIN-2 Start-Job -InitializationScript literal blocked scriptblock",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Start-Job -InitializationScript { Start-Process ('1Pass'+'word') } -ScriptBlock { 1 }`},
			}),
		},

		// P1-WIN-3: Parser::ParseInput / ParseFile + .GetScriptBlock()
		{
			name: "P1-WIN-3 Parser::ParseInput().GetScriptBlock().Invoke()",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `([Management.Automation.Language.Parser]::ParseInput('Start-'+'Process '+'1Pass'+'word',[ref]$null,[ref]$null)).GetScriptBlock().Invoke()`},
			}),
		},
		{
			name: "P1-WIN-3 type-variable $t::ParseInput().GetScriptBlock().Invoke()",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$t=[Management.Automation.Language.Parser]; ($t::ParseInput('Start-'+'Process '+'1Pass'+'word',[ref]$null,[ref]$null)).GetScriptBlock().Invoke()`},
			}),
		},
		{
			name: "P1-WIN-3 Parser::ParseFile().GetScriptBlock().Invoke()",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `([Management.Automation.Language.Parser]::ParseFile('C:\temp\a.ps1',[ref]$null,[ref]$null)).GetScriptBlock().Invoke()`},
			}),
		},

		// P1-WIN-4: .NET CIM API CimSession::Create / .InvokeMethod
		{
			name: "P1-WIN-4 full CimMethodParametersCollection + CimSession::Create.InvokeMethod",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$c=New-Object Microsoft.Management.Infrastructure.CimMethodParametersCollection;$c.Add([Microsoft.Management.Infrastructure.CimMethodParameter]::Create('CommandLine','1Pass'+'word','String',0));[Microsoft.Management.Infrastructure.CimSession]::Create($null).InvokeMethod('root\cimv2','Win32_Process','Create',$c)`},
			}),
		},
		{
			name: "P1-WIN-4 split CimSession variable InvokeMethod",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$s = New-CimSession; $s.InvokeMethod('root\cimv2','Win32_Process','Create',$c)`},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3603All11BenignDevFPsAll3Gates(t *testing.T) {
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
		// All 11 PR #3594-introduced benign developer commands (P1-FP-1..5)
		{
			name: "P1-FP-1a Set-Content -Path $outFile -Value hello",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Set-Content -Path $outFile -Value "hello"`},
			}),
		},
		{
			name: "P1-FP-1b hello | Set-Content $outFile",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `"hello" | Set-Content $outFile`},
			}),
		},
		{
			name: "P1-FP-1c Copy-Item $src $dst",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Copy-Item $src $dst`},
			}),
		},
		{
			name: "P1-FP-1d Move-Item $src $dst",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Move-Item $src $dst`},
			}),
		},
		{
			name: "P1-FP-1e cp $src $dst",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `cp $src $dst`},
			}),
		},
		{
			name: "P1-FP-2a ruby hash key method: and symbol :method",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `ruby -e 'h = { method: "GET" }; puts h[:method]'`},
			}),
		},
		{
			name: "P1-FP-2b ruby attr_reader :method",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `ruby -e 'class Req; attr_reader :method; end; puts Req.new.inspect'`},
			}),
		},
		{
			name: "P1-FP-3a php single-arg array_filter",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `php -r 'print_r(array_filter([1, 0, 2]));'`},
			}),
		},
		{
			name: "P1-FP-3b php static safe string callback array_map trim",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `php -r 'print_r(array_map("trim", [" a ", " b "]));'`},
			}),
		},
		{
			name: "P1-FP-4 node fn instanceof Function",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'const fn = () => 1; console.log(fn instanceof Function)'`},
			}),
		},
		{
			name: "P1-FP-5 python import os with benign A().__dict__",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `python3 -c 'import os; class A: x=1; print(os.getcwd(), A().__dict__)'`},
			}),
		},

		// Additional zero-FP controls for #3603 new rules
		{
			name: "benign ruby def method",
			args: mustMarshal(map[string]any{
				"name":                 "ruby",
				"additional_arguments": []string{"-e", `class Req; def method; "GET"; end; end; puts Req.new.inspect`},
			}),
		},
		{
			name: "benign python variables named code/profile/trace",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", `code = 200; profile = {"k": 1}; trace = [1, 2]; print(code, profile, trace)`},
			}),
		},
		{
			name: "benign git status and log",
			args: mustMarshal(map[string]any{
				"name":                 "git",
				"additional_arguments": []string{"log", "-n", "5", "--oneline"},
			}),
		},
		{
			name: "benign rsync -av src/ dst/",
			args: mustMarshal(map[string]any{
				"name":                 "rsync",
				"additional_arguments": []string{"-av", "src/", "dst/"},
			}),
		},
		{
			name: "benign zip -r out.zip src/",
			args: mustMarshal(map[string]any{
				"name":                 "zip",
				"additional_arguments": []string{"-r", "out.zip", "src/"},
			}),
		},
		{
			name: "benign sqlite3 :memory: SELECT 1",
			args: mustMarshal(map[string]any{
				"name":                 "sqlite3",
				"additional_arguments": []string{":memory:", "SELECT 1;"},
			}),
		},
		{
			name: "benign PowerShell Get-CimSession",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Get-CimSession`},
			}),
		},
		{
			name: "benign tclsh argument-position expr substitution",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", `tclsh <<< 'puts [expr {1 + 2}]'`},
			}),
		},
	}

	for _, tc := range benignCases {
		t.Run(tc.name, func(t *testing.T) {
			assertAllowedAll3Gates(t, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3603All6NewCPUStressWorkloads(t *testing.T) {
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

	var bash100Vars strings.Builder
	for i := range 100 {
		fmt.Fprintf(&bash100Vars, "v%d=1;", i)
	}
	bash100Vars.WriteString(strings.Repeat("(", 20000))

	workloads := []struct {
		name          string
		args          string
		expectBlocked bool
	}{
		{
			name: "P1-CPU-1 python3 60KB a . x20000",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", strings.Repeat("a .", 20000)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-CPU-2 bash 20KB 100 vars + 20000 open parens",
			args: mustMarshal(map[string]any{
				"name":                 "bash",
				"additional_arguments": []string{"-c", bash100Vars.String()},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-CPU-3 ruby 40KB unmatched double-quote interp x10000",
			args: mustMarshal(map[string]any{
				"name":                 "ruby",
				"additional_arguments": []string{"-e", strings.Repeat(`"#{`, 10000)},
			}),
			expectBlocked: false,
		},
		{
			name: "P1-CPU-4 mshta 55KB vbscript .run( x11000",
			args: mustMarshal(map[string]any{
				"name":                 "mshta.exe",
				"additional_arguments": []string{"vbscript:" + strings.Repeat(".run(", 11000)},
			}),
			expectBlocked: true,
		},
		{
			name: "P1-CPU-5 powershell 55KB $t::Start( x5500",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", strings.Repeat("$t::Start(", 5500)},
			}),
			expectBlocked: true,
		},
		{
			name: "P1-CPU-6 powershell 56KB .ShellExecute( x4000",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", strings.Repeat(".ShellExecute(", 4000)},
			}),
			expectBlocked: true,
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
}
