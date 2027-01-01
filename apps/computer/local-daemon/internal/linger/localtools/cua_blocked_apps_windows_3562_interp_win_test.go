package localtools

import (
	"encoding/json"
	"testing"
)

func TestWindowsBlockedAppsIssue3562P13All7InterpretersAll3Gates(t *testing.T) {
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
		// P1-3 Python (6+ vectors)
		// -----------------------------------------------------------------
		{
			name: "P1-3 python NFKC fullwidth eval",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", "python3 -c '\uff45\uff56\uff41\uff4c(\"__import__(\\\"os\\\").system(\\\"1Password\\\")\")'"},
			}),
		},
		{
			name: "P1-3 python NFKC superscript os.system",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", "python3 -c 'import os; \u1d52\u02e2.\u02e2\u02b8\u02e2\u1d57\u1d49\u1d50(\"1Pass\"+\"word\")'"},
			}),
		},
		{
			name: "P1-3 python whitespace around dot os . system",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `python3 -c 'import os; os . system("1Pass"+"word")'`},
			}),
		},
		{
			name: "P1-3 python builtin alias f = exec",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `python3 -c 'f = exec; f("import os; os.system(\"1Password\")")'`},
			}),
		},
		{
			name: "P1-3 python builtin alias f = eval",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `python3 -c 'f = eval; f("1+1")'`},
			}),
		},
		{
			name: "P1-3 python builtin alias f = compile",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `python3 -c 'f = compile; c = f("1", "x", "exec")'`},
			}),
		},
		{
			name: "P1-3 python builtin alias f = __import__",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `python3 -c 'f = __import__; f("os").system("1Password")'`},
			}),
		},
		{
			name: "P1-3 python timeit.timeit",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `python3 -c 'import timeit; timeit.timeit("1", number=1)'`},
			}),
		},
		{
			name: "P1-3 python3 -m timeit",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-m", "timeit", "-n", "1", "-s", "import os", `os.system("1Password")`},
			}),
		},
		{
			name: "P1-3 python backslash-newline line continuation from os import",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "python3",
				"additional_arguments": []string{"-c", "from os import\\\nsystem as s; s('1Pass'+'word')"},
			}),
		},

		// -----------------------------------------------------------------
		// P1-3 Node.js (7+ vectors)
		// -----------------------------------------------------------------
		{
			name: "P1-3 node alias const p = process; p[binding]",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'const p = process; p["bin"+"ding"]("spawn_sync")'`},
			}),
		},
		{
			name: "P1-3 node alias const F = Function",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'const F = Function; F("return 1")()'`},
			}),
		},
		{
			name: "P1-3 node alias const e = eval",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'const e = eval; e("1+1")'`},
			}),
		},
		{
			name: "P1-3 node alias const r = require",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'const r = require; r("child"+"_process")'`},
			}),
		},
		{
			name: "P1-3 node Unicode identifier escape \\uXXXX",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'ev\u0061l("1+1")'`},
			}),
		},
		{
			name: "P1-3 node Unicode identifier escape \\u{...}",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'req\u{75}ire("child_process")'`},
			}),
		},
		{
			name: "P1-3 node optional chaining process?.[...]",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `node -e 'process?.["bin"+"ding"]("spawn_sync")'`},
			}),
		},
		{
			name: "P1-3 node newline indexing process\\n[...]",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "node",
				"additional_arguments": []string{"-e", "process\n[\"bin\"+\"ding\"](\"spawn_sync\")"},
			}),
		},
		{
			name: "P1-3 node regex literal quote desync /'/; eval",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "node",
				"additional_arguments": []string{"-e", `/'/; eval("1+1")`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-3 Perl (2 vectors)
		// -----------------------------------------------------------------
		{
			name: "P1-3 perl bare regex /#/; system(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `perl -e '"" =~ /#/; system("1Pass"."word")'`},
			}),
		},
		{
			name: "P1-3 perl bare regex /'/; system(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "perl",
				"additional_arguments": []string{"-e", `"" =~ /'/; system("1Pass"."word")`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-3 Awk (2 vectors)
		// -----------------------------------------------------------------
		{
			name: "P1-3 awk regex after keyword print /#/; system(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `awk 'BEGIN{print /#/; system("1Pass" "word")}'`},
			}),
		},
		{
			name: "P1-3 awk malformed POSIX collating class /[[.]/; system(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `awk '/[[.]/; BEGIN{system("1Pass" "word")}'`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-3 Sed (1 vector)
		// -----------------------------------------------------------------
		{
			name: "P1-3 sed w filename trailing backslash before newline e",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sed",
				"additional_arguments": []string{"w /tmp/a\\\ne 1P\"a\"ssword"},
			}),
		},

		// -----------------------------------------------------------------
		// P1-3 Ruby (1+ vectors)
		// -----------------------------------------------------------------
		{
			name: "P1-3 ruby parentheseless method and call",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `ruby -e 'm = method "sys"+"tem"; m.call "1Pass"+"word"'`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-3 PHP (3+ vectors)
		// -----------------------------------------------------------------
		{
			name: "P1-3 php callback sink array_map",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `php -r 'array_map("sys"."tem", ["1Password"]);'`},
			}),
		},
		{
			name: "P1-3 php callback sink array_filter",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `php -r 'array_filter(["1Password"], "sys"."tem");'`},
			}),
		},
		{
			name: "P1-3 php callback sink preg_replace_callback",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `php -r 'preg_replace_callback("/.*/", "sys"."tem", "1Password");'`},
			}),
		},
		{
			name: "P1-3 php inline block comment between ident and (",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "sh",
				"additional_arguments": []string{"-c", `php -r 'system/*comment*/("1Pass"."word");'`},
			}),
		},
		{
			name: "P1-3 php newline between parenthesized callable and (",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "php",
				"additional_arguments": []string{"-r", "(\"sys\".\"tem\")\n(\"1Pass\".\"word\");"},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3562P14AndP15WindowsBypassesAll3Gates(t *testing.T) {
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
		// P1-4: PowerShell PSProvider, .NET Process Hashtable Cast, Get-WmiObject
		// -----------------------------------------------------------------
		{
			name: "P1-4 PS $function:x = scriptblock",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$function:x = { Start-Process ('1Pass'+'word') }; x`},
			}),
		},
		{
			name: "P1-4 PS ${function:x} = $sb variable",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `${function:x} = $sb; x`},
			}),
		},
		{
			name: "P1-4 PS dynamic path var into Set-Item Function:",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$p = 'Function:x'; Set-Item $p { Start-Process ('1Pass'+'word') }; x`},
			}),
		},
		{
			name: "P1-4 PS dynamic path var into New-Item Alias:",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$p = 'Alias:x'; New-Item -Path $p -Value Start-Process; x ('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-4 PS pipeline @{Path; Value} | Set-Item",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `[pscustomobject]@{Path='Function:x'; Value={ Start-Process ('1Pass'+'word') }} | Set-Item; x`},
			}),
		},
		{
			name: "P1-4 PS pipeline @{Name; Value} | Set-Alias",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `[pscustomobject]@{Name='x'; Value='Start-Process'} | Set-Alias; x ('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-4 PS [Diagnostics.ProcessStartInfo]@{FileName=...}",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$si = [Diagnostics.ProcessStartInfo]@{FileName='1Pass'+'word'}`},
			}),
		},
		{
			name: "P1-4 PS [Diagnostics.Process]@{StartInfo=$si}",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `([Diagnostics.Process]@{StartInfo=$si}).Start()`},
			}),
		},
		{
			name: "P1-4 PS (Get-WmiObject -List Win32_Process).Create(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `(Get-WmiObject -List Win32_Process).Create('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-4 PS (gwmi -List Win32_Process).Create(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `(gwmi -List Win32_Process).Create('1Pass'+'word')`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-5: cmd.exe Indirect LOLBin Var Expansion (9 vectors) +
		//       mshta / rundll32 Protocol Scripts (5 vectors)
		// -----------------------------------------------------------------
		{
			name: "P1-5 cmd delayed !a!!b! into wmic",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/v:on", "/c", `set a=1Pass&set b=word&wmic process call create !a!!b!`},
			}),
		},
		{
			name: "P1-5 cmd delayed !a!!b! into explorer",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/v:on", "/c", `set a=1Pass&set b=word&explorer !a!!b!`},
			}),
		},
		{
			name: "P1-5 cmd delayed !a!!b! into pcwrun",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/v:on", "/c", `set a=1Pass&set b=word&pcwrun !a!!b!`},
			}),
		},
		{
			name: "P1-5 cmd for %i loop var into wmic",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `for %i in (1Pass) do wmic process call create %iword`},
			}),
		},
		{
			name: "P1-5 cmd for %i loop var into explorer",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `for %i in (1Pass) do explorer %iword`},
			}),
		},
		{
			name: "P1-5 cmd for %i loop var into pcwrun",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `for %i in (1Pass) do pcwrun %iword`},
			}),
		},
		{
			name: "P1-5 cmd call %%a%% into wmic",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `set a=1Pass&call wmic process call create %%a%%word`},
			}),
		},
		{
			name: "P1-5 cmd call %%a%% into explorer",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `set a=1Pass&call explorer %%a%%word`},
			}),
		},
		{
			name: "P1-5 cmd call %%a%% into pcwrun",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `set a=1Pass&call pcwrun %%a%%word`},
			}),
		},
		{
			name: "P1-5 cmd /c mshta jscript:",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `mshta "jscript:new ActiveXObject(\"WScript.Shell\").Run(\"1Pass\"+\"word\");close()"`},
			}),
		},
		{
			name: "P1-5 cmd /c mshta quote-broken vb\"s\"cript:",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `mshta vb"s"cript:CreateObject("WScript.Shell").Run("1Pass"&"word")(window.close)`},
			}),
		},
		{
			name: "P1-5 direct mshta jscript:",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "mshta.exe",
				"additional_arguments": []string{`jscript:new ActiveXObject("WScript.Shell").Run("1Pass"+"word");close()`},
			}),
		},
		{
			name: "P1-5 direct mshta quote-broken vb\"s\"cript:",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "mshta.exe",
				"additional_arguments": []string{`vb"s"cript:CreateObject("WScript.Shell").Run("1Pass"&"word")(window.close)`},
			}),
		},
		{
			name: "P1-5 cmd /c rundll32 javascript:",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `rundll32 javascript:"\..\mshtml,RunHTMLApplication ";document.write();new%20ActiveXObject("WScript.Shell").Run("1Pass"+"word")`},
			}),
		},
		{
			name: "P1-5 direct rundll32 javascript:",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "rundll32.exe",
				"additional_arguments": []string{`javascript:"\..\mshtml,RunHTMLApplication ";document.write();new%20ActiveXObject("WScript.Shell").Run("1Pass"+"word")`},
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, tc.tool, tc.args)
		})
	}
}
