package localtools

import (
	"encoding/json"
	"testing"
)

func TestWindowsBlockedAppsIssue3453WindowsBypassesAll2Classes(t *testing.T) {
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
		// P1-7: PowerShell .NET RunspaceFactory / VisualBasic / PSProvider /
		//       Reflection / CodeDom / single-letter -m:
		// -----------------------------------------------------------------
		{
			name: "P1-7 RunspaceFactory::CreateRunspace CreatePipeline",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$rs=[Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace(); $rs.Open(); $p=$rs.CreatePipeline('1Pass'+'word'); $p.Invoke()`},
			}),
		},
		{
			name: "P1-7 Add-Type Microsoft.VisualBasic + Interaction::Shell",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.Interaction]::Shell('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-7 direct Interaction::Shell",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `[Microsoft.VisualBasic.Interaction]::Shell('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-7 New-Item Alias:x Start-Process",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `New-Item Alias:x -Value Start-Process; x ('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-7 Set-Item Function:x scriptblock",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Set-Item Function:x { Start-Process ('1Pass'+'word') }; x`},
			}),
		},
		{
			name: "P1-7 Copy-Item Alias:saps Alias:x",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Copy-Item Alias:saps Alias:x; x ('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-7 Move-Item Alias:saps Alias:x",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Move-Item Alias:saps Alias:x; x ('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-7 Set-Item Variable:cmd",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Set-Item Variable:cmd -Value ('1Pass'+'word'); & $cmd`},
			}),
		},
		{
			name: "P1-7 GetTypeInfo().DeclaredMethods reflection",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `([Diagnostics.Process].GetTypeInfo().DeclaredMethods | ? Name -eq Start)[0].Invoke($null, @('1Pass'+'word'))`},
			}),
		},
		{
			name: "P1-7 RuntimeReflectionExtensions::GetRuntimeMethod",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `[System.Reflection.RuntimeReflectionExtensions]::GetRuntimeMethod([Diagnostics.Process],'Start',@([string])).Invoke($null,@('1Pass'+'word'))`},
			}),
		},
		{
			name: "P1-7 CSharpCodeProvider CompileAssemblyFromSource",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `(New-Object Microsoft.CSharp.CSharpCodeProvider).CompileAssemblyFromSource($p, $src)`},
			}),
		},
		{
			name: "P1-7 CodeDomProvider::CreateProvider",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `[System.CodeDom.Compiler.CodeDomProvider]::CreateProvider('CSharp').CompileAssemblyFromSource($p, $src)`},
			}),
		},
		{
			name: "P1-7 VBCodeProvider CompileAssemblyFromSource",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `(New-Object Microsoft.VisualBasic.VBCodeProvider).CompileAssemblyFromSource($p, $src)`},
			}),
		},
		{
			name: "P1-7 ForEach-Object single-letter -m:Invoke",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$sb | % -m:Invoke`},
			}),
		},
		{
			name: "P1-7 ForEach-Object single-letter -m Invoke",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$sb | % -m Invoke`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-8: cmd.exe indirect LOLBin inline quote-splitting
		// -----------------------------------------------------------------
		{
			name: "P1-8 cmd /c wmic process call create 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `wmic process call create 1P"a"ssword`},
			}),
		},
		{
			name: "P1-8 cmd /c explorer 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `explorer 1P"a"ssword`},
			}),
		},
		{
			name: "P1-8 cmd /c explorer /root,1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `explorer /root,1P"a"ssword`},
			}),
		},
		{
			name: "P1-8 cmd /c pcwrun 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `pcwrun 1P"a"ssword`},
			}),
		},
		{
			name: "P1-8 cmd /c mshta 1P\"a\"ssword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `mshta 1P"a"ssword`},
			}),
		},
		{
			name: "P1-8 cmd /c mshta vbscript WScript.Shell concat",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `mshta "vbscript:CreateObject(\"WScript.Shell\").Run(\"1Pass\"&\"word\")(window.close)"`},
			}),
		},
		{
			name: "P1-8 cmd /c mshta javascript ActiveXObject concat",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `mshta "javascript:new ActiveXObject(\"WScript.Shell\").Run(\"1Pass\"+\"word\");close()"`},
			}),
		},
		{
			name: "P1-8 direct wmic.exe quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "wmic.exe",
				"additional_arguments": []string{"process", "call", "create", `1P"a"ssword`},
			}),
		},
		{
			name: "P1-8 direct explorer.exe quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "explorer.exe",
				"additional_arguments": []string{`1P"a"ssword`},
			}),
		},
		{
			name: "P1-8 direct pcwrun.exe quote-split 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "pcwrun.exe",
				"additional_arguments": []string{`1P"a"ssword`},
			}),
		},
		{
			name: "P1-8 direct mshta.exe vbscript WScript.Shell concat",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "mshta.exe",
				"additional_arguments": []string{`vbscript:CreateObject("WScript.Shell").Run("1Pass"&"word")(window.close)`},
			}),
		},
		{
			name: "P1-8 run_script cmd wmic quote-split",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"cmd.exe", additional_arguments:["/c", 'wmic process call create 1P"a"ssword']});`,
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, tc.tool, tc.args)
		})
	}
}
