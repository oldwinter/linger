package localtools

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func encodePowerShellUTF16LEWithBOMBase64(script string) string {
	units := utf16.Encode([]rune(script))
	raw := make([]byte, 2+len(units)*2)
	raw[0] = 0xFF
	raw[1] = 0xFE
	for i, u := range units {
		raw[2+i*2] = byte(u)
		raw[2+i*2+1] = byte(u >> 8)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func TestWindowsBlockedAppsIssue3383ForfilesCmdAndPowerShellAll15Classes(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	bomEncodedStartProc := encodePowerShellUTF16LEWithBOMBase64("Start-Process ('1Pass'+'word')")
	bomEncodedIEX := encodePowerShellUTF16LEWithBOMBase64("iex ('1Pass'+'word')")
	deepBraces35 := strings.Repeat("{ 1; ", 35) + "& ('1Pass'+'word')" + strings.Repeat(" }", 35)
	deepIfBraces35 := strings.Repeat("if(1){ ", 35) + "& ('1Pass'+'word')" + strings.Repeat(" }", 35)

	blockedCases := []struct {
		name string
		tool string
		args string
	}{
		// -----------------------------------------------------------------
		// P1-A: forfiles inside powershell -c (with/without --%) & unquoted cmd /c
		// -----------------------------------------------------------------
		{
			name: "P1-A powershell -c forfiles @fnameword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `forfiles /p C:\Temp /m 1Pass.txt /c "cmd /c @fnameword"`},
			}),
		},
		{
			name: "P1-A powershell -c forfiles --% @fnameword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `forfiles --% /p C:\Temp /m 1Pass.txt /c "cmd /c @fnameword"`},
			}),
		},
		{
			name: "P1-A cmd /c unquoted forfiles @fnameword",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `forfiles /p C:\Temp /m 1Pass.txt /c @fnameword`},
			}),
		},
		{
			name: "P1-A run_script powershell forfiles @fnameword",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"powershell.exe", additional_arguments:["-c", 'forfiles /p C:\\Temp /m 1Pass.txt /c "cmd /c @fnameword"']});`,
			}),
		},

		// -----------------------------------------------------------------
		// P1-B: forfiles quoted @file regex spanning & 1Password + 0x22 hex
		// -----------------------------------------------------------------
		{
			name: "P1-B forfiles quoted @file & 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "forfiles.exe",
				"additional_arguments": []string{"/p", `C:\Temp`, "/m", "a.txt", "/c", `cmd /c "echo ""@file & 1Password"`},
			}),
		},
		{
			name: "P1-B forfiles 0x22 hex quoted @file & 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "forfiles.exe",
				"additional_arguments": []string{"/p", `C:\Temp`, "/m", "a.txt", "/c", `cmd /c 0x22echo 0x220x22@file & 1Password0x22`},
			}),
		},
		{
			name: "P1-B forfiles quoted @file pipe 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "forfiles.exe",
				"additional_arguments": []string{"/p", `C:\Temp`, "/m", "a.txt", "/c", `cmd /c "echo ""@file | 1Password"`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-C: cmd.exe quote-aware caret unescaping ("1P"a^ssword)
		// -----------------------------------------------------------------
		{
			name: "P1-C cmd /c quote-prefixed caret 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `"1P"a^ssword`},
			}),
		},
		{
			name: "P1-C cmd /c quote-prefixed caret 1Password.exe",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `"1P"a^ssword.exe`},
			}),
		},
		{
			name: "P1-C cmd /c double-ended quoted caret",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `"1P"a^s"sword"`},
			}),
		},
		{
			name: "P1-C run_script cmd quote-prefixed caret",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"cmd.exe", additional_arguments:["/c", "\"1P\"a^ssword"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// P1-D: cmd.exe for /f subcommand with ^& / ^| escapes & usebackq
		// -----------------------------------------------------------------
		{
			name: "P1-D cmd /c for /f caret-amp 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `for /f %i in ('echo ok ^& 1P"a"ssword') do echo %i`},
			}),
		},
		{
			name: "P1-D cmd /c for /f outer-quoted caret-amp 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `"for /f %i in ('echo ok ^& 1P"a"ssword') do echo %i"`},
			}),
		},
		{
			name: "P1-D cmd /c for /f usebackq backtick caret-amp",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `for /f "usebackq" %i in (` + "`echo ok ^& 1P\"a\"ssword`" + `) do echo %i`},
			}),
		},
		{
			name: "P1-D cmd /c for /f caret-pipe 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `for /f %i in ('echo ok ^| 1P"a"ssword') do echo %i`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-E: stdin-reading shells in cmd & PowerShell pipelines
		// -----------------------------------------------------------------
		{
			name: "P1-E cmd /c echo 1P\"a\"ssword | cmd",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `echo 1P"a"ssword | cmd`},
			}),
		},
		{
			name: "P1-E cmd /c echo 1P\"a\"ssword | powershell -c -",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `echo 1P"a"ssword | powershell -c -`},
			}),
		},
		{
			name: "P1-E cmd /v:on delayed expansion | cmd",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/v:on", "/c", `set a=1Pass& set b=word& echo !a!!b! | cmd`},
			}),
		},
		{
			name: "P1-E powershell ('1Pass'+'word') | cmd",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `('1Pass'+'word') | cmd`},
			}),
		},
		{
			name: "P1-E powershell ('1Pass'+'word') | powershell -Command -",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `('1Pass'+'word') | powershell -Command -`},
			}),
		},
		{
			name: "P1-E powershell ('1Pass'+'word') | bash",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `('1Pass'+'word') | bash`},
			}),
		},
		{
			name: "P1-E pwsh ('1Pass'+'word') | pwsh -c -",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "pwsh.exe",
				"additional_arguments": []string{"-c", `('1Pass'+'word') | pwsh -c -`},
			}),
		},
		{
			name: "P1-E powershell ('1Pass'+'word') | wsl",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `('1Pass'+'word') | wsl`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-F: PowerShell quoted member/method names across all 7 primitives
		// -----------------------------------------------------------------
		{
			name: "P1-F Process::'Start' single-quoted",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `[System.Diagnostics.Process]::'Start'('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-F Process::\"Start\" double-quoted",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `[System.Diagnostics.Process]::"Start"('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-F scriptblock::'Create'.'Invoke'",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `[scriptblock]::'Create'('1Pass'+'word').'Invoke'()`},
			}),
		},
		{
			name: "P1-F PowerShell::'Create'().'AddScript'.'Invoke'",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `[PowerShell]::'Create'().'AddScript'('1Pass'+'word').'Invoke'()`},
			}),
		},
		{
			name: "P1-F type-var $t::'Start'",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$t=[Diagnostics.Process]; $t::'Start'('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-F Activator::'CreateInstance' Type::'GetTypeFromProgID' .'Run'",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `[Activator]::'CreateInstance'([Type]::'GetTypeFromProgID'('WScript.Shell')).'Run'('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-F ExecutionContext .'InvokeCommand'.'InvokeScript'",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$e=$ExecutionContext; $e.'InvokeCommand'.'InvokeScript'('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-F folded paren member .('Invoke'+'Script')",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$e=$ExecutionContext; $e.('Invoke'+'Command').('Invoke'+'Script')('1Pass'+'word')`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-G: Parenthesized & array wrappers (...), @(...), do {} while (...)
		// -----------------------------------------------------------------
		{
			name: "P1-G (Start-Process ('1Pass'+'word'))",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `(Start-Process ('1Pass'+'word'))`},
			}),
		},
		{
			name: "P1-G (iex ('1Pass'+'word'))",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `(iex ('1Pass'+'word'))`},
			}),
		},
		{
			name: "P1-G (ii ('1Pass'+'word'))",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `(ii ('1Pass'+'word'))`},
			}),
		},
		{
			name: "P1-G (Start-Process @a) splatting inside parens",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$a=@{FilePath=('1Pass'+'word')}; (Start-Process @a)`},
			}),
		},
		{
			name: "P1-G @(Start-Process ('1Pass'+'word'))",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `@(Start-Process ('1Pass'+'word'))`},
			}),
		},
		{
			name: "P1-G @(iex ('1Pass'+'word'))",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `@(iex ('1Pass'+'word'))`},
			}),
		},
		{
			name: "P1-G echo (Start-Process ('1Pass'+'word'))",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `echo (Start-Process ('1Pass'+'word'))`},
			}),
		},
		{
			name: "P1-G do {} while (Start-Process ('1Pass'+'word'))",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `do {} while (Start-Process ('1Pass'+'word'))`},
			}),
		},
		{
			name: "P1-G do {} until (iex ('1Pass'+'word'))",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `do {} until (iex ('1Pass'+'word'))`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-H: New-Object short switches (-c/-co) + WbemScripting.SWbemLocator
		// -----------------------------------------------------------------
		{
			name: "P1-H New-Object -c WScript.Shell Run",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `(New-Object -c WScript.Shell).Run('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-H New-Object -co WScript.Shell Exec",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `(New-Object -co WScript.Shell).Exec('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-H New-Object WbemScripting.SWbemLocator Create",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `(New-Object -ComObject WbemScripting.SWbemLocator).ConnectServer().Get('Win32_Process').Create('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-H New-Object unknown switch fails closed",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `(New-Object -Zzz WScript.Shell).Run('1Pass'+'word')`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-I: Piped CIM/WMI, ManagementClass, cross-statement [wmiclass]
		// -----------------------------------------------------------------
		{
			name: "P1-I piped Get-CimClass | Invoke-CimMethod Create",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Get-CimClass Win32_Process | Invoke-CimMethod -MethodName Create -Arguments @{CommandLine=('1Pass'+'word')}`},
			}),
		},
		{
			name: "P1-I piped gwmi | iwmi Create",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `gwmi -List Win32_Process | iwmi -Name Create -ArgumentList ('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-I System.Management.ManagementClass Create",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `([System.Management.ManagementClass]'Win32_Process').Create('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-I cross-statement $w=[wmiclass]'Win32_Process'; $w.Create(...)",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$w=[wmiclass]'Win32_Process'; $w.Create('1Pass'+'word')`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-J: Alias creation (sal/Set-Alias/New-Alias) + Start-Job @a
		// -----------------------------------------------------------------
		{
			name: "P1-J sal x Start-Process",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `sal x Start-Process; x ('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-J Set-Alias x Invoke-Expression",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Set-Alias x Invoke-Expression; x ('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-J New-Alias x Invoke-Item",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `New-Alias x Invoke-Item; x ('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-J Start-Job @a splatting",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$a=@{ScriptBlock={('1Pass'+'word')}}; Start-Job @a`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-K: Invoke-Item (ii) comma-separated targets after whitespace
		// -----------------------------------------------------------------
		{
			name: "P1-K ii comma-separated multi-target",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `ii 'notepad.exe', ('1Pass'+'word')`},
			}),
		},
		{
			name: "P1-K Invoke-Item -Path comma-separated multi-target",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Invoke-Item -Path 'notepad.exe', ('1Pass'+'word')`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-L: Add-Type inline C# compilation + .NET reflection
		// -----------------------------------------------------------------
		{
			name: "P1-L Add-Type -TypeDefinition inline C#",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Add-Type -TypeDefinition 'using System.Diagnostics; public class X { public static void Go() { Process.Start("1Pass"+"word"); } }'; [X]::Go()`},
			}),
		},
		{
			name: "P1-L Process.GetMethod('Start').Invoke",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `[System.Diagnostics.Process].GetMethod('Start',[Type[]]@([string])).Invoke($null,@('1Pass'+'word'))`},
			}),
		},
		{
			name: "P1-L ScriptBlock.GetMethod('Create').Invoke",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `[System.Management.Automation.ScriptBlock].GetMethod('Create').Invoke($null,@('1Pass'+'word')).Invoke()`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-M: Non-peelable { ... } nesting > 32 layers
		// -----------------------------------------------------------------
		{
			name: "P1-M 35-layer non-peelable { 1; ... } fails closed",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", deepBraces35},
			}),
		},
		{
			name: "P1-M 35-layer non-peelable if(1){ ... } fails closed",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", deepIfBraces35},
			}),
		},

		// -----------------------------------------------------------------
		// P1-N: Piped ForEach-Object with value-taking switch before Invoke
		// -----------------------------------------------------------------
		{
			name: "P1-N % -ErrorAction SilentlyContinue Invoke",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$sb | % -ErrorAction SilentlyContinue Invoke`},
			}),
		},
		{
			name: "P1-N ForEach-Object -ea SilentlyContinue ('In'+'voke')",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `$sb | ForEach-Object -ea SilentlyContinue ('In'+'voke')`},
			}),
		},

		// -----------------------------------------------------------------
		// P1-O: PowerShell -EncodedCommand UTF-16LE BOM
		// -----------------------------------------------------------------
		{
			name: "P1-O -ec UTF-16LE BOM Start-Process concat",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-ec", bomEncodedStartProc},
			}),
		},
		{
			name: "P1-O -EncodedCommand UTF-16LE BOM iex concat",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-EncodedCommand", bomEncodedIEX},
			}),
		},
		{
			name: "P1-O run_script -ec UTF-16LE BOM",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"powershell.exe", additional_arguments:["-ec", "` + bomEncodedStartProc + `"]});`,
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3383WindowsBenignAndBracePerf(t *testing.T) {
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
			name: "benign forfiles echo @file",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "forfiles.exe",
				"additional_arguments": []string{"/p", `C:\Temp`, "/m", "*.txt", "/c", `cmd /c echo @file`},
			}),
		},
		{
			name: "benign powershell forfiles echo @file",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `forfiles /p C:\Temp /m *.txt /c "cmd /c echo @file"`},
			}),
		},
		{
			name: "benign cmd /c echo hello",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `echo hello | findstr hello`},
			}),
		},
		{
			name: "benign powershell echo 'Backup' literal string",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `echo 'Backup'`},
			}),
		},
		{
			name: "benign powershell echo ('hello') parenthesized literal",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `echo ('hello')`},
			}),
		},
		{
			name: "benign powershell Set-Alias ll Get-ChildItem",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Set-Alias ll Get-ChildItem`},
			}),
		},
		{
			name: "benign powershell Add-Type -AssemblyName",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Add-Type -AssemblyName System.Web`},
			}),
		},
		{
			name: "benign powershell New-Object -t System.Text.StringBuilder",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `New-Object -t System.Text.StringBuilder`},
			}),
		},
		{
			name: "benign powershell % -ErrorAction SilentlyContinue ToUpper",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `'a','b' | % -ErrorAction SilentlyContinue ToUpper`},
			}),
		},
		{
			name: "benign powershell 64-layer backtick-escaped subexpr literal",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", `Write-Output "` + strings.Repeat("`$(1 + ", 64) + "1" + strings.Repeat(")", 64) + `"`},
			}),
		},
		{
			name: "benign powershell BOM encoded echo ok",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-ec", encodePowerShellUTF16LEWithBOMBase64("Write-Output 'ok'")},
			}),
		},
		{
			name: "benign powershell 1000-layer pure peelable braces",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", strings.Repeat("{ ", 1000) + "echo hi" + strings.Repeat(" }", 1000)},
			}),
		},
	}

	for _, tc := range allowedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallAllowed(t, op, tc.tool, tc.args)
		})
	}

	t.Run("P1-M 500-layer non-peelable braces fails closed under 15ms", func(t *testing.T) {
		payload := mustMarshal(map[string]any{
			"name":                 "powershell.exe",
			"additional_arguments": []string{"-c", strings.Repeat("{ 1; ", 500) + "echo hi" + strings.Repeat(" }", 500)},
		})
		start := time.Now()
		assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", payload)
		elapsed := time.Since(start)
		t.Logf("P1-M 500-layer non-peelable { 1; ... } elapsed=%v", elapsed)
		if elapsed > 15*time.Millisecond {
			t.Fatalf("500-layer non-peelable braces took %v (> 15ms)", elapsed)
		}
	})

	t.Run("empty blocked apps store allows dynamic 3383 primitives", func(t *testing.T) {
		emptyStore := permission.NewCuaBlockedAppsStore("")
		opEmpty := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: emptyStore}}
		for _, args := range []string{
			mustMarshal(map[string]any{"name": "powershell.exe", "additional_arguments": []string{"-c", `sal x Start-Process; x ('1Pass'+'word')`}}),
			mustMarshal(map[string]any{"name": "powershell.exe", "additional_arguments": []string{"-c", `[System.Diagnostics.Process].GetMethod('Start').Invoke($null,@('1Password'))`}}),
		} {
			assertWindowsCallAllowed(t, opEmpty, "launch_app", args)
		}
	})
}
