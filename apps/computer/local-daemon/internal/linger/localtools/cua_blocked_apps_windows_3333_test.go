package localtools

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestWindowsBlockedAppsIssue3333AllTenP1BypassesBlocked(t *testing.T) {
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
		// P1-1: forfiles.exe @fname/@file/@path boundary-free concatenation
		// -----------------------------------------------------------------
		{
			name: "P1-1 forfiles @fnameword boundary-free concat",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Temp","/m","1Pass.txt","/c","cmd /c @fnameword"]}`,
		},
		{
			name: "P1-1 forfiles @fnameword.exe path concat",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Temp","/m","1Pass.txt","/c","cmd /c C:\\Temp\\@fnameword.exe"]}`,
		},
		{
			name: "P1-1 forfiles 0x40fnameword hex plus concat",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Temp","/m","1Pass.txt","/c","cmd /c 0x40fnameword"]}`,
		},
		{
			name: "P1-1 forfiles @fileword boundary-free concat",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Temp","/m","1Pass","/c","cmd /c @fileword"]}`,
		},
		{
			name: "P1-1 forfiles @pathword boundary-free concat",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Temp","/m","1Pass","/c","cmd /c @pathword"]}`,
		},
		{
			name: "P1-1 forfiles wildcard /m *.txt /c cmd /c @fnameword fails closed",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Temp","/m","*.txt","/c","cmd /c @fnameword"]}`,
		},
		{
			name: "P1-1 forfiles wildcard /m * /c cmd /c @path\\bar fails closed",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Temp","/m","*","/c","cmd /c @path\\bar"]}`,
		},
		{
			name: "P1-1 run_script forfiles @fnameword",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"forfiles.exe", additional_arguments:["/p","C:\\Temp","/m","1Pass.txt","/c","cmd /c @fnameword"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// P1-2: cmd.exe leading , / ; / = delimiters
		// -----------------------------------------------------------------
		{
			name: "P1-2 cmd /c ,1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c",",1P\"a\"ssword"]}`,
		},
		{
			name: "P1-2 cmd /c ;1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c",";1P\"a\"ssword"]}`,
		},
		{
			name: "P1-2 cmd /c =1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","=1P\"a\"ssword"]}`,
		},
		{
			name: "P1-2 cmd /c ,,;1P\"a\"ssword repeated delimiters",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c",",,;1P\"a\"ssword"]}`,
		},
		{
			name: "P1-2 cmd /c ,if 1==1 1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c",",if 1==1 1P\"a\"ssword"]}`,
		},
		{
			name: "P1-2 cmd /c ;for /f %i in ('echo 1Pass') do %iword",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c",";for /f %i in ('echo 1Pass') do %iword"]}`,
		},
		{
			name: "P1-2 cmd /c ,1Password without quotes",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c",",1Password"]}`,
		},
		{
			name: "P1-2 cmd /c echo ok & ;1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo ok & ;1P\"a\"ssword"]}`,
		},
		{
			name: "P1-2 cmd /c if 1==1 ,1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if 1==1 ,1P\"a\"ssword"]}`,
		},
		{
			name: "P1-2 cmd /c ,for /f %i in ('1Password') do echo %i",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c",",for /f %i in ('1Password') do echo %i"]}`,
		},
		{
			name: "P1-2 run_script cmd /c ,1P\"a\"ssword",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"cmd.exe", additional_arguments:["/c",",1P\"a\"ssword"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// P1-3: cmd.exe caret-obfuscated c^all / ca^ll / f^or / i^f
		// -----------------------------------------------------------------
		{
			name: "P1-3 cmd /c set a=1Pass& set b=word& c^all %a%%b%",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","set a=1Pass& set b=word& c^all %a%%b%"]}`,
		},
		{
			name: "P1-3 cmd /c set a=1Pass& set b=word& ca^ll %a%%b%",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","set a=1Pass& set b=word& ca^ll %a%%b%"]}`,
		},
		{
			name: "P1-3 cmd /c f^or /f %i in ('echo 1Pass') do %iword",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","f^or /f %i in ('echo 1Pass') do %iword"]}`,
		},
		{
			name: "P1-3 cmd /c f^or /^f %i i^n ('echo 1Pass') d^o %iword",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","f^or /^f %i i^n ('echo 1Pass') d^o %iword"]}`,
		},
		{
			name: "P1-3 cmd /c f^or /f %i in ('1Password') do echo %i",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","f^or /f %i in ('1Password') do echo %i"]}`,
		},
		{
			name: "P1-3 cmd /c i^f 1==1 1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","i^f 1==1 1P\"a\"ssword"]}`,
		},
		{
			name: "P1-3 cmd /c if 1==2 echo ok e^lse 1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if 1==2 echo ok e^lse 1P\"a\"ssword"]}`,
		},
		{
			name: "P1-3 cmd /c ,c^all %a%%b% combined delimiter and caret",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","set a=1Pass& set b=word& ,c^all %a%%b%"]}`,
		},
		{
			name: "P1-3 run_script cmd c^all %a%%b%",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"cmd.exe", additional_arguments:["/c","set a=1Pass& set b=word& c^all %a%%b%"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// P1-4: PowerShell & inside { ... } script blocks
		// -----------------------------------------------------------------
		{
			name: "P1-4 powershell icm { & ('1Pass'+'word') }",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","icm { & ('1Pass'+'word') }"]}`,
		},
		{
			name: "P1-4 pwsh icm { & ('1Pass'+'word') }",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-c","icm { & ('1Pass'+'word') }"]}`,
		},
		{
			name: "P1-4 powershell ('1Pass'+'word') | % { & $_ }",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","('1Pass'+'word') | % { & $_ }"]}`,
		},
		{
			name: "P1-4 powershell ('1Pass'+'word') | ForEach-Object { . $_ }",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","('1Pass'+'word') | ForEach-Object { . $_ }"]}`,
		},
		{
			name: "P1-4 powershell if(1){ & ('1Pass'+'word') }",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","if(1){ & ('1Pass'+'word') }"]}`,
		},
		{
			name: "P1-4 powershell icm { $a='1Pass'; $b='word'; & ($a+$b) }",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","icm { $a='1Pass'; $b='word'; & ($a+$b) }"]}`,
		},
		{
			name: "P1-4 powershell nested brace if(1){ icm { & ('1Pass'+'word') } }",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","if(1){ icm { & ('1Pass'+'word') } }"]}`,
		},
		{
			name: "P1-4 powershell unbalanced brace still splits and blocks",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","echo { ; Start-Process 1Password"]}`,
		},
		{
			name: "P1-4 powershell parenthesized (& ('1Pass'+'word'))",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","(& ('1Pass'+'word'))"]}`,
		},
		{
			name: "P1-4 powershell echo (& ('1Pass'+'word'))",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","echo (& ('1Pass'+'word'))"]}`,
		},
		{
			name: "P1-4 run_script powershell icm { & ('1Pass'+'word') }",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"powershell.exe", additional_arguments:["-c","icm { & ('1Pass'+'word') }"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// P1-5: PowerShell splatting (@a)
		// -----------------------------------------------------------------
		{
			name: "P1-5 powershell Start-Process @a splatting",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$a=@{FilePath=('1Pass'+'word')}; Start-Process @a"]}`,
		},
		{
			name: "P1-5 powershell saps -NoNewWindow @a splatting",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$a=@{FilePath=('1Pass'+'word')}; saps -NoNewWindow @a"]}`,
		},
		{
			name: "P1-5 powershell iex @a splatting",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$a=@{Command=('1Pass'+'word')}; iex @a"]}`,
		},
		{
			name: "P1-5 powershell ii @a splatting",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$a=@{Path=('1Pass'+'word')}; ii @a"]}`,
		},
		{
			name: "P1-5 powershell icm @a splatting",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$a=@{ScriptBlock={1Password}}; icm @a"]}`,
		},
		{
			name: "P1-5 powershell Invoke-Command @a splatting without literal app",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Invoke-Command @a"]}`,
		},
		{
			name: "P1-5 powershell Invoke-CimMethod @a splatting",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$a=@{ClassName='Win32_Process';MethodName='Create';Arguments=@{CommandLine=('1Pass'+'word')}}; Invoke-CimMethod @a"]}`,
		},
		{
			name: "P1-5 powershell Invoke-WmiMethod @a splatting",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$a=@{Class='Win32_Process';Name='Create';ArgumentList=('1Pass'+'word')}; Invoke-WmiMethod @a"]}`,
		},
		{
			name: "P1-5 powershell cmd @a array splatting",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$a=@('/c',('1Pass'+'word')); cmd @a"]}`,
		},
		{
			name: "P1-5 run_script powershell Start-Process @a",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"powershell.exe", additional_arguments:["-c","$a=@{FilePath=('1Pass'+'word')}; Start-Process @a"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// P1-6: PowerShell piped iex obfuscation & piped Invoke-Item (| ii)
		// -----------------------------------------------------------------
		{
			name: "P1-6 powershell ('1Pass'+'word') | i`ex backtick",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", "('1Pass'+'word') | i`ex"},
			}),
		},
		{
			name: "P1-6 powershell ('1Pass'+'word') | & iex",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","('1Pass'+'word') | & iex"]}`,
		},
		{
			name: "P1-6 powershell ('1Pass'+'word') | . iex",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","('1Pass'+'word') | . iex"]}`,
		},
		{
			name: "P1-6 powershell ('1Pass'+'word') | ii",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","('1Pass'+'word') | ii"]}`,
		},
		{
			name: "P1-6 powershell ('1Pass'+'word') | Invoke-Item",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","('1Pass'+'word') | Invoke-Item"]}`,
		},
		{
			name: "P1-6 powershell ('1Pass'+'word') | & i`i",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", "('1Pass'+'word') | & i`i"},
			}),
		},
		{
			name: "P1-6 powershell ('1Pass'+'word') | & ('i'+'ex')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","('1Pass'+'word') | & ('i'+'ex')"]}`,
		},
		{
			name: "P1-6 run_script powershell ('1Pass'+'word') | ii",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"powershell.exe", additional_arguments:["-c","('1Pass'+'word') | ii"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// P1-7: PowerShell dynamic script / process / COM execution primitives
		// -----------------------------------------------------------------
		{
			name: "P1-7 [scriptblock]::Create('1Pass'+'word').Invoke()",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","[scriptblock]::Create('1Pass'+'word').Invoke()"]}`,
		},
		{
			name: "P1-7 pwsh [scriptblock]::Create('1Pass'+'word').Invoke()",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-c","[scriptblock]::Create('1Pass'+'word').Invoke()"]}`,
		},
		{
			name: "P1-7 icm ([scriptblock]::Create('1Pass'+'word'))",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","icm ([scriptblock]::Create('1Pass'+'word'))"]}`,
		},
		{
			name: "P1-7 [scriptblock]::Create('1Pass'+'word') | % Invoke",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","[scriptblock]::Create('1Pass'+'word') | % Invoke"]}`,
		},
		{
			name: "P1-7 & ([scriptblock]::Create('1Pass'+'word'))",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","& ([scriptblock]::Create('1Pass'+'word'))"]}`,
		},
		{
			name: "P1-7 [scriptblock]::Create($x).Invoke() dynamic var",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$x='1Password'; [scriptblock]::Create($x).Invoke()"]}`,
		},
		{
			name: "P1-7 $ExecutionContext.InvokeCommand.InvokeScript('1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$ExecutionContext.InvokeCommand.InvokeScript('1Pass'+'word')"]}`,
		},
		{
			name: "P1-7 $ExecutionContext.InvokeCommand.NewScriptBlock('1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$ExecutionContext.InvokeCommand.NewScriptBlock('1Pass'+'word').Invoke()"]}`,
		},
		{
			name: "P1-7 $ExecutionContext.InvokeCommand.ExpandString dynamic",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$ExecutionContext.InvokeCommand.ExpandString($x)"]}`,
		},
		{
			name: "P1-7 [PowerShell]::Create().AddScript('1Pass'+'word').Invoke()",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","[PowerShell]::Create().AddScript('1Pass'+'word').Invoke()"]}`,
		},
		{
			name: "P1-7 [System.Management.Automation.PowerShell]::Create().AddCommand('1Pass'+'word').Invoke()",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","[System.Management.Automation.PowerShell]::Create().AddCommand('1Pass'+'word').Invoke()"]}`,
		},
		{
			name: "P1-7 split $ps=[PowerShell]::Create(); $ps.AddScript($x).Invoke()",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$ps=[PowerShell]::Create(); $ps.AddScript($x).Invoke()"]}`,
		},
		{
			name: "P1-7 $p=[System.Diagnostics.Process]::new(); $p.StartInfo.FileName=('1Pass'+'word'); $p.Start()",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$p=[System.Diagnostics.Process]::new(); $p.StartInfo.FileName=('1Pass'+'word'); $p.Start()"]}`,
		},
		{
			name: "P1-7 New-Object System.Diagnostics.Process + StartInfo",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$p=New-Object System.Diagnostics.Process; $p.StartInfo.FileName='1Password'; $p.Start()"]}`,
		},
		{
			name: "P1-7 [Diagnostics.Process]::new() + [Process]::new()",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$p=[Process]::new(); $p.Start()"]}`,
		},
		{
			name: "P1-7 $t=[Diagnostics.Process]; $t::Start('1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$t=[Diagnostics.Process]; $t::Start('1Pass'+'word')"]}`,
		},
		{
			name: "P1-7 $t=[Diagnostics.Process]; $t::Start($x) dynamic",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$t=[Diagnostics.Process]; $t::Start($x)"]}`,
		},
		{
			name: "P1-7 (New-Object -ComObject WScript.Shell).Run('1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","(New-Object -ComObject WScript.Shell).Run('1Pass'+'word')"]}`,
		},
		{
			name: "P1-7 (New-Object -ComObject WScript.Shell).Exec('1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","(New-Object -ComObject WScript.Shell).Exec('1Pass'+'word')"]}`,
		},
		{
			name: "P1-7 (New-Object -ComObject Shell.Application).ShellExecute('1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","(New-Object -ComObject Shell.Application).ShellExecute('1Pass'+'word')"]}`,
		},
		{
			name: "P1-7 [Activator]::CreateInstance([Type]::GetTypeFromProgID('WScript.Shell')).Run",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","[Activator]::CreateInstance([Type]::GetTypeFromProgID('WScript.Shell')).Run('1Pass'+'word')"]}`,
		},
		{
			name: "P1-7 backtick-obfuscated [script`block]::Cr`eate('1Pass'+'word').Invoke()",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", "[script`block]::Cr`eate('1Pass'+'word').Invoke()"},
			}),
		},
		{
			name: "P1-7 run_script COM WScript.Shell.Run",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"powershell.exe", additional_arguments:["-c","(New-Object -ComObject WScript.Shell).Run('1Pass'+'word')"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// P1-8: PowerShell stop-parsing token (--%) breaking cmd.exe unwrapping
		// -----------------------------------------------------------------
		{
			name: "P1-8 powershell -c 'cmd --% /c 1P\"a\"ssword'",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","cmd --% /c 1P\"a\"ssword"]}`,
		},
		{
			name: "P1-8 powershell -NoProfile -c 'cmd --% /c 1P\"a\"ssword'",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-NoProfile","-c","cmd --% /c 1P\"a\"ssword"]}`,
		},
		{
			name: "P1-8 powershell -c 'cmd /d --% /c 1P\"a\"ssword'",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","cmd /d --% /c 1P\"a\"ssword"]}`,
		},
		{
			name: "P1-8 powershell -c 'cmd --% /c set a=1Pass& set b=word& call %a%%b%'",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","cmd --% /c set a=1Pass& set b=word& call %a%%b%"]}`,
		},
		{
			name: "P1-8 powershell -c 'sftp --% -D1Password'",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","sftp --% -D1Password"]}`,
		},
		{
			name: "P1-8 run_script powershell cmd --% /c 1P\"a\"ssword",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"powershell.exe", additional_arguments:["-c","cmd --% /c 1P\"a\"ssword"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// P1-9: POSIX sh/bash here-string (<<<)
		// -----------------------------------------------------------------
		{
			name: "P1-9 sh -c bash <<< 1Password",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","bash <<< 1Password"]}`,
		},
		{
			name: "P1-9 sh -c sh <<< 1Password",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","sh <<< 1Password"]}`,
		},
		{
			name: "P1-9 sh -c bash -s <<< 1Password",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","bash -s <<< 1Password"]}`,
		},
		{
			name: "P1-9 sh -c bash<<<1Password no spaces",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","bash<<<1Password"]}`,
		},
		{
			name: "P1-9 sh -c <<< 1Password bash leading redir",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","<<< 1Password bash"]}`,
		},
		{
			name: "P1-9 sh -c bash <<< 'cmd /c 1P\"a\"ssword'",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","bash <<< 'cmd /c 1P\"a\"ssword'"]}`,
		},
		{
			name: "P1-9 sh -c bash <<< $x unresolved var fails closed",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","bash <<< $x"]}`,
		},
		{
			name: "P1-9 wsl bash -s <<< 1Password",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["bash -s <<< 1Password"]}`,
		},
		{
			name: "P1-9 run_script sh -c bash <<< 1Password",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"sh.exe", additional_arguments:["-c","bash <<< 1Password"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// P1-10: POSIX wrappers (timeout/nice/stdbuf) & awk/perl/sed
		// -----------------------------------------------------------------
		{
			name: "P1-10 sh -c timeout 5 1Password",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","timeout 5 1Password"]}`,
		},
		{
			name: "P1-10 sh -c timeout -k 1 5 1Password",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","timeout -k 1 5 1Password"]}`,
		},
		{
			name: "P1-10 sh -c nice 1Password",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","nice 1Password"]}`,
		},
		{
			name: "P1-10 sh -c nice -n 10 1Password",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","nice -n 10 1Password"]}`,
		},
		{
			name: "P1-10 sh -c stdbuf -o0 1Password",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","stdbuf -o0 1Password"]}`,
		},
		{
			name: "P1-10 sh -c stdbuf -o0 -eL 1Password",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","stdbuf -o0 -eL 1Password"]}`,
		},
		{
			name: "P1-10 sh -c timeout 5 cmd /c 1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","timeout 5 cmd /c 1P\"a\"ssword"]}`,
		},
		{
			name: "P1-10 sh -c nice sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","nice sftp -D1Password"]}`,
		},
		{
			name: "P1-10 sh -c awk BEGIN{system(\"1Password\")}",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","awk 'BEGIN{system(\"1Password\")}'"]}`,
		},
		{
			name: "P1-10 sh -c gawk BEGIN{system(\"1Pass\" \"word\")}",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","gawk 'BEGIN{system(\"1Pass\" \"word\")}'"]}`,
		},
		{
			name: "P1-10 sh -c awk dynamic system(c)",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","awk 'BEGIN{c=\"1Password\"; system(c)}'"]}`,
		},
		{
			name: "P1-10 sh -c awk pipe command execution",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","awk 'BEGIN{\"1Password\" | getline}'"]}`,
		},
		{
			name: "P1-10 sh -c perl -e system(\"1Password\")",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","perl -e 'system(\"1Password\")'"]}`,
		},
		{
			name: "P1-10 sh -c perl -e exec(\"1Pass\".\"word\")",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","perl -e 'exec(\"1Pass\".\"word\")'"]}`,
		},
		{
			name: "P1-10 sh -c perl -pe system(\"1Password\")",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","perl -pe 'system(\"1Password\")'"]}`,
		},
		{
			name: "P1-10 sh -c perl -e qx(1Password)",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","perl -e 'qx(1Password)'"]}`,
		},
		{
			name: "P1-10 sh -c sed -n '1e 1Password'",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","sed -n '1e 1Password'"]}`,
		},
		{
			name: "P1-10 sh -c sed -e '1e 1Password'",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","sed -e '1e 1Password'"]}`,
		},
		{
			name: "P1-10 sh -c sed '/^/e 1Password'",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","sed '/^/e 1Password'"]}`,
		},
		{
			name: "P1-10 sh -c echo x | sed 's/x/1Password/e'",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo x | sed 's/x/1Password/e'"]}`,
		},
		{
			name: "P1-10 sh -c echo 1Password | sed 'e'",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo 1Password | sed 'e'"]}`,
		},
		{
			name: "P1-10 direct launch_app awk.exe system",
			tool: "launch_app",
			args: `{"name":"awk.exe","additional_arguments":["BEGIN{system(\"1Password\")}"]}`,
		},
		{
			name: "P1-10 direct launch_app perl.exe -e system",
			tool: "launch_app",
			args: `{"name":"perl.exe","additional_arguments":["-e","system(\"1Password\")"]}`,
		},
		{
			name: "P1-10 direct launch_app sed.exe -n 1e 1Password",
			tool: "launch_app",
			args: `{"name":"sed.exe","additional_arguments":["-n","1e 1Password"]}`,
		},
		{
			name: "P1-10 run_script sh -c timeout 5 1Password",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"sh.exe", additional_arguments:["-c","timeout 5 1Password"]});`,
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3333BenignControlsZeroFP(t *testing.T) {
	op, _ := newWin11Issue3162BackupFixture(t)

	allowedCases := []struct {
		name string
		tool string
		args string
	}{
		{
			name: "benign forfiles echo @fnameword",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Temp","/m","*.txt","/c","cmd /c echo @fnameword"]}`,
		},
		{
			name: "benign cmd /c echo hello",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo hello"]}`,
		},
		{
			name: "benign cmd /c for /f %i in ('echo ok') do echo %i",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for /f %i in ('echo ok') do echo %i"]}`,
		},
		{
			name: "benign powershell Get-Date",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Get-Date"]}`,
		},
		{
			name: "benign powershell Get-ChildItem",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Get-ChildItem"]}`,
		},
		{
			name: "benign powershell Write-Output email user@example.com",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Write-Output user@example.com"]}`,
		},
		{
			name: "benign powershell array literal @(1,2,3)",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$arr=@(1,2,3); Write-Output $arr"]}`,
		},
		{
			name: "benign powershell hashtable @{'k'='v'} | ConvertTo-Json",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","@{'k'='v'} | ConvertTo-Json"]}`,
		},
		{
			name: "benign powershell git status",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","git status"]}`,
		},
		{
			name: "benign powershell 1..3 | % { Write-Output $_ }",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","1..3 | % { Write-Output $_ }"]}`,
		},
		{
			name: "benign powershell icm { Get-Date }",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","icm { Get-Date }"]}`,
		},
		{
			name: "benign powershell [System.Diagnostics.Process]::Start('notepad.exe')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","[System.Diagnostics.Process]::Start('notepad.exe')"]}`,
		},
		{
			name: "benign powershell [System.Diagnostics.Process]::GetProcesses()",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","[System.Diagnostics.Process]::GetProcesses()"]}`,
		},
		{
			name: "benign powershell New-Object System.Text.StringBuilder",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","New-Object System.Text.StringBuilder"]}`,
		},
		{
			name: "benign powershell cmd --% /c echo hello",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","cmd --% /c echo hello"]}`,
		},
		{
			name: "benign sh -c grep foo <<< 'hello foo'",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","grep foo <<< 'hello foo'"]}`,
		},
		{
			name: "benign sh -c bash <<< 'echo hello'",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","bash <<< 'echo hello'"]}`,
		},
		{
			name: "benign sh -c timeout 5 echo hello",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","timeout 5 echo hello"]}`,
		},
		{
			name: "benign sh -c nice -n 10 ls -la",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","nice -n 10 ls -la"]}`,
		},
		{
			name: "benign sh -c stdbuf -oL grep foo file.txt",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","stdbuf -oL grep foo file.txt"]}`,
		},
		{
			name: "benign sh -c awk '{print $1}' file.txt",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","awk '{print $1}' file.txt"]}`,
		},
		{
			name: "benign sh -c awk '{print $1}' Backup.txt",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","awk '{print $1}' Backup.txt"]}`,
		},
		{
			name: "benign sh -c awk '/foo|bar/ {print $0}' file.txt",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","awk '/foo|bar/ {print $0}' file.txt"]}`,
		},
		{
			name: "benign sh -c perl -pe 's/foo/bar/g' file.txt",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","perl -pe 's/foo/bar/g' file.txt"]}`,
		},
		{
			name: "benign sh -c perl -ne 'print if /system/' file.txt",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","perl -ne 'print if /system/' file.txt"]}`,
		},
		{
			name: "benign sh -c sed 's/foo/bar/g' file.txt",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","sed 's/foo/bar/g' file.txt"]}`,
		},
		{
			name: "benign sh -c sed 's/error/example/gi' Backup.txt",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","sed 's/error/example/gi' Backup.txt"]}`,
		},
		{
			name: "benign sh -c sed -n '1,5p' file.txt",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","sed -n '1,5p' file.txt"]}`,
		},
	}

	for _, tc := range allowedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallAllowed(t, op, tc.tool, tc.args)
		})
	}

	t.Run("no blocked apps configured allows dynamic primitives", func(t *testing.T) {
		emptyStore := permission.NewCuaBlockedAppsStore("")
		opEmpty := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: emptyStore}}
		for _, args := range []string{
			`{"name":"powershell.exe","additional_arguments":["-c","$a=@{FilePath='1Password'}; Start-Process @a"]}`,
			`{"name":"powershell.exe","additional_arguments":["-c","[scriptblock]::Create('1Pass'+'word').Invoke()"]}`,
			`{"name":"sh.exe","additional_arguments":["-c","bash <<< 1Password"]}`,
		} {
			assertWindowsCallAllowed(t, opEmpty, "launch_app", args)
		}
	})
}

func TestWindowsBlockedAppsIssue3333LinearStressBudget(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		return string(raw)
	}

	var distinctSubexprs strings.Builder
	for i := range 1000 {
		distinctSubexprs.WriteString("$(echo ")
		distinctSubexprs.WriteString(strconv.Itoa(i))
		distinctSubexprs.WriteString("); ")
	}

	stressCases := []struct {
		name      string
		payload   string
		wantBlock bool
	}{
		{
			name: "500 nested $(...) benign",
			payload: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", strings.Repeat("$(", 500) + "echo hi" + strings.Repeat(")", 500)},
			}),
			wantBlock: false,
		},
		{
			name: "2000 nested $(...) benign",
			payload: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", strings.Repeat("$(", 2000) + "echo hi" + strings.Repeat(")", 2000)},
			}),
			wantBlock: false,
		},
		{
			name: "2000 nested $(...) malicious",
			payload: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", strings.Repeat("$(", 2000) + "icm { & ('1Pass'+'word') }" + strings.Repeat(")", 2000)},
			}),
			wantBlock: true,
		},
		{
			name: "2000 repeated $(echo hi) benign",
			payload: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", strings.Repeat("$(echo hi); ", 2000)},
			}),
			wantBlock: false,
		},
		{
			name: "1000 distinct $(echo i) benign",
			payload: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", distinctSubexprs.String()},
			}),
			wantBlock: false,
		},
		{
			name: "1000 nested { ... } scriptblocks benign",
			payload: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", strings.Repeat("{ ", 1000) + "echo hi" + strings.Repeat(" }", 1000)},
			}),
			wantBlock: false,
		},
		{
			name: "1000 unbalanced { with Start-Process 1Password",
			payload: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", strings.Repeat("{ ", 1000) + "; Start-Process 1Password"},
			}),
			wantBlock: true,
		},
		{
			name: "1000 leading cmd delimiters + 1P\"a\"ssword",
			payload: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", strings.Repeat(",;=", 334) + `1P"a"ssword`},
			}),
			wantBlock: true,
		},
	}

	for _, tc := range stressCases {
		t.Run(tc.name, func(t *testing.T) {
			start := time.Now()
			if tc.wantBlock {
				assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", tc.payload)
			} else {
				assertWindowsCallAllowed(t, op, "launch_app", tc.payload)
			}
			elapsed := time.Since(start)
			t.Logf("stress[%s] elapsed=%v", tc.name, elapsed)
			if elapsed > 150*time.Millisecond {
				t.Fatalf("stress[%s] took %v (> 150ms budget)", tc.name, elapsed)
			}
		})
	}
}
