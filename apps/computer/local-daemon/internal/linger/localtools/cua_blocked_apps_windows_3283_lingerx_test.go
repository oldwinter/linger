package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func assertWindowsIssue3283BlockedAll3Gates(t *testing.T, op *operation, store *permission.CuaBlockedAppsStore, tool, rawArgs string) {
	t.Helper()
	// Gates 1 & 2: checkBlockedComputerCall + store.MatchDesktop / Reviewer.
	assertWindowsCallBlocked(t, op, store, tool, rawArgs)
	if tool != "launch_app" {
		return
	}
	// Gate 3: callWindowsLaunchApp with mock driver asserting driverCalls == 0.
	var payload map[string]any
	if err := json.Unmarshal([]byte(rawArgs), &payload); err != nil {
		t.Fatalf("unmarshal %s: %v", rawArgs, err)
	}
	driverCalls := 0
	session := newMockWindowsCuaSession(t, func(string, map[string]any) map[string]any {
		driverCalls++
		return map[string]any{"structuredContent": map[string]any{"pid": 9999}}
	})
	session.op = op
	if _, err := session.callWindowsLaunchApp(context.Background(), payload); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("callWindowsLaunchApp(%s) expected %s, got %v", rawArgs, permission.CodeCuaAppBlockedByUser, err)
	}
	if driverCalls != 0 {
		t.Fatalf("callWindowsLaunchApp(%s) invoked driver %d times, want 0", rawArgs, driverCalls)
	}
}

func TestWindowsBlockedAppsIssue3283AllSixP1BypassesBlocked(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	// UTF-16LE Base64 for "1Password" = "MQBQAGEAcwBzAHcAbwByAGQA".
	const b641Password = "MQBQAGEAcwBzAHcAbwByAGQA"

	blockedCases := []struct {
		name string
		tool string
		args string
	}{
		// -----------------------------------------------------------------
		// Class 1: forfiles.exe /p + /m + /c @path/@file/@fname/@relpath/0x40path
		// -----------------------------------------------------------------
		{
			name: "P1-1 forfiles /p System32 /m calc.exe /c cmd /c @path",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows\\System32","/m","calc.exe","/c","cmd /c @path"]}`,
		},
		{
			name: "P1-1 forfiles /p System32 /m calc.exe /c cmd /c @file",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows\\System32","/m","calc.exe","/c","cmd /c @file"]}`,
		},
		{
			name: "P1-1 forfiles /p System32 /m calc.exe /c cmd /c 0x40path",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows\\System32","/m","calc.exe","/c","cmd /c 0x40path"]}`,
		},
		{
			name: "P1-1 forfiles /p System32 /m calc.exe /c cmd /c full hex 0x40path",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows\\System32","/m","calc.exe","/c","cmd /c 0x400x700x610x740x68"]}`,
		},
		{
			name: "P1-1 forfiles /m 1Password.exe /c cmd /c @fname",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Program Files\\1Password","/m","1Password.exe","/c","cmd /c @fname"]}`,
		},
		{
			name: "P1-1 forfiles /m 1Password.exe /c cmd /c @relpath",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Program Files\\1Password","/m","1Password.exe","/c","cmd /c @relpath"]}`,
		},
		{
			name: "P1-1 forfiles wildcard /m *.exe /c cmd /c @path fails closed",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows\\System32","/m","*.exe","/c","cmd /c @path"]}`,
		},
		{
			name: "P1-1 forfiles wildcard /m * /c cmd /c @path fails closed",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows\\System32","/m","*","/c","cmd /c @path"]}`,
		},
		{
			name: "P1-1 forfiles wildcard /m *Pass* /c cmd /c @path fails closed",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows\\System32","/m","*Pass*","/c","cmd /c @path"]}`,
		},
		{
			name: "P1-1 forfiles omitted /m defaults to wildcard fails closed",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows\\System32","/c","cmd /c @path"]}`,
		},
		{
			name: "P1-1 forfiles /c powershell -c @path",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows\\System32","/m","calc.exe","/c","powershell -c @path"]}`,
		},
		{
			name: "P1-1 forfiles /c cmd /c start @path",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows\\System32","/m","calc.exe","/c","cmd /c start @path"]}`,
		},
		{
			name: "P1-1 forfiles /c direct @path",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows\\System32","/m","calc.exe","/c","@path"]}`,
		},
		{
			name: "P1-1 cmd /c wrapped forfiles @path",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","forfiles /p C:\\Windows\\System32 /m calc.exe /c \"cmd /c @path\""]}`,
		},
		{
			name: "P1-1 run_script forfiles @path",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"forfiles.exe", additional_arguments:["/p","C:\\Windows\\System32","/m","calc.exe","/c","cmd /c 0x40path"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// Class 2: PowerShell Unicode dashes, curly quotes, Base64 whitespace
		// -----------------------------------------------------------------
		{
			name: "P1-2 powershell em-dash U+2014 EncodedCommand",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"\u2014EncodedCommand", b641Password},
			}),
		},
		{
			name: "P1-2 powershell en-dash U+2013 EncodedCommand",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"\u2013EncodedCommand", b641Password},
			}),
		},
		{
			name: "P1-2 powershell horizontal-bar U+2015 EncodedCommand",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"\u2015EncodedCommand", b641Password},
			}),
		},
		{
			name: "P1-2 powershell em-dash U+2014 ec",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"\u2014ec", b641Password},
			}),
		},
		{
			name: "P1-2 powershell en-dash U+2013 e",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"\u2013e", b641Password},
			}),
		},
		{
			name: "P1-2 pwsh -NoProfile em-dash EncodedCommand",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "pwsh.exe",
				"additional_arguments": []string{"-NoProfile", "\u2014EncodedCommand", b641Password},
			}),
		},
		{
			name: "P1-2 powershell -EncodedCommand with internal spaces",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-EncodedCommand", "MQBQ AGEAcwBzAHcAbwByAGQA"},
			}),
		},
		{
			name: "P1-2 powershell -EncodedCommand with tabs and newlines",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-EncodedCommand", "MQBQ\tAGEA\ncwBz\r\nAHcAbwByAGQA"},
			}),
		},
		{
			name: "P1-2 powershell em-dash inline EncodedCommand colon",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"\u2014EncodedCommand:" + b641Password},
			}),
		},
		{
			name: "P1-2 powershell Start-Process em-dash FilePath and ArgumentList",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-Command", "Start-Process \u2014FilePath sftp \u2014ArgumentList '-D1Password'"},
			}),
		},
		{
			name: "P1-2 powershell Start-Process curly double quotes",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-Command", "Start-Process \u201c1Password\u201d"},
			}),
		},
		{
			name: "P1-2 powershell em-dash Command curly single quotes",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"\u2014Command", "Start-Process \u20181Password\u2019"},
			}),
		},
		{
			name: "P1-2 powershell iex curly single quotes concat",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-c", "iex (\u20181Pass\u2019+\u2018word\u2019)"},
			}),
		},
		{
			name: "P1-2 run_script powershell em-dash EncodedCommand with spaces",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"powershell.exe", additional_arguments:["\u2014EncodedCommand","MQBQ AGEAcwBzAHcAbwByAGQA"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// Class 3: cmd.exe mid-word quotes, @ prefix, and launcher propagation
		// -----------------------------------------------------------------
		{
			name: "P1-3 cmd /c 1P\"a\"ssword mid-word quotes",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","1P\"a\"ssword"]}`,
		},
		{
			name: "P1-3 cmd /c \"1Pass\"word leading partial quote",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"1Pass\"word"]}`,
		},
		{
			name: "P1-3 cmd /c 1Pass\"\"word empty mid-word quotes",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","1Pass\"\"word"]}`,
		},
		{
			name: "P1-3 cmd /c 1Pass\"\"\"\"word quadruple mid-word quotes",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","1Pass\"\"\"\"word"]}`,
		},
		{
			name: "P1-3 cmd /c echo ok & 1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo ok & 1P\"a\"ssword"]}`,
		},
		{
			name: "P1-3 cmd /c @1Password leading at prefix",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","@1Password"]}`,
		},
		{
			name: "P1-3 cmd /c @@1Password multiple at prefixes",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","@@1Password"]}`,
		},
		{
			name: "P1-3 cmd /c @ 1Password spaced at prefix",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","@ 1Password"]}`,
		},
		{
			name: "P1-3 cmd /c echo ok & @1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo ok & @1Password"]}`,
		},
		{
			name: "P1-3 ssh ProxyCommand cmd /c 1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","ProxyCommand=cmd /c 1P\"a\"ssword","host"]}`,
		},
		{
			name: "P1-3 ssh ProxyCommand direct 1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","ProxyCommand=1P\"a\"ssword","host"]}`,
		},
		{
			name: "P1-3 tar --use-compress-program=cmd /c 1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","--use-compress-program=cmd /c 1P\"a\"ssword","a"]}`,
		},
		{
			name: "P1-3 tar -I 1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-I","1P\"a\"ssword","a"]}`,
		},
		{
			name: "P1-3 conhost --headless 1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"conhost.exe","additional_arguments":["--headless","1P\"a\"ssword"]}`,
		},
		{
			name: "P1-3 conhost --headless c\"m\"d.exe /c 1Password",
			tool: "launch_app",
			args: `{"name":"conhost.exe","additional_arguments":["--headless","c\"m\"d.exe","/c","1Password"]}`,
		},
		{
			name: "P1-3 sudo 1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["1P\"a\"ssword"]}`,
		},
		{
			name: "P1-3 sudo c\"m\"d.exe /c 1Password",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["c\"m\"d.exe","/c","1Password"]}`,
		},
		{
			name: "P1-3 pcalua -a 1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["-a","1P\"a\"ssword"]}`,
		},
		{
			name: "P1-3 wt new-tab 1P\"a\"ssword",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","1P\"a\"ssword"]}`,
		},
		{
			name: "P1-3 run_script cmd /c 1P\"a\"ssword",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"cmd.exe", additional_arguments:["/c","1P\"a\"ssword"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// Class 4: cmd.exe dynamic variable expansion & for /f loop variable
		// -----------------------------------------------------------------
		{
			name: "P1-4 cmd /d /v:on /c set a=1Pass&& set b=word&& !a!!b!",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/d","/v:on","/c","set a=1Pass&& set b=word&& !a!!b!"]}`,
		},
		{
			name: "P1-4 cmd /c set a=1Pass& set b=word& call %a%%b%",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","set a=1Pass& set b=word& call %a%%b%"]}`,
		},
		{
			name: "P1-4 cmd /c for /f %i in ('echo 1Password') do %i",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for /f %i in ('echo 1Password') do %i"]}`,
		},
		{
			name: "P1-4 cmd /c for /f %i in ('echo 1Pass') do %iword",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for /f %i in ('echo 1Pass') do %iword"]}`,
		},
		{
			name: "P1-4 cmd /c for /f %%i in ('echo 1Password') do %%i",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for /f %%i in ('echo 1Password') do %%i"]}`,
		},
		{
			name: "P1-4 cmd /c for /f %i in ('echo 1Password') do %~ni",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for /f %i in ('echo 1Password') do %~ni"]}`,
		},
		{
			name: "P1-4 cmd /c for /f %i in ('1Password') do echo %i",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for /f %i in ('1Password') do echo %i"]}`,
		},
		{
			name: "P1-4 cmd /c for /f usebackq backtick 1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", `for /f "usebackq" %i in (` + "`1Password`" + `) do echo %i`},
			}),
		},
		{
			name: "P1-4 cmd /c for /f %i in ('echo 1Password') do start %i",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for /f %i in ('echo 1Password') do start %i"]}`,
		},
		{
			name: "P1-4 run_script cmd delayed expansion !a!!b!",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"cmd.exe", additional_arguments:["/d","/v:on","/c","set a=1Pass&& set b=word&& !a!!b!"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// Class 5: PowerShell dynamic expressions across iex, Start-Process,
		//          Invoke-Item, .NET Process::Start, and CIM/WMI Create
		// -----------------------------------------------------------------
		{
			name: "P1-5 powershell iex ('1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","iex ('1Pass'+'word')"]}`,
		},
		{
			name: "P1-5 powershell Invoke-Expression ('1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Invoke-Expression ('1Pass'+'word')"]}`,
		},
		{
			name: "P1-5 powershell $x='1Password'; iex $x",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$x='1Password'; iex $x"]}`,
		},
		{
			name: "P1-5 powershell ('1Pass'+'word') | iex",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","('1Pass'+'word') | iex"]}`,
		},
		{
			name: "P1-5 powershell Start-Process ('1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Start-Process ('1Pass'+'word')"]}`,
		},
		{
			name: "P1-5 powershell saps ('1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","saps ('1Pass'+'word')"]}`,
		},
		{
			name: "P1-5 powershell Start-Process -FilePath ('1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Start-Process -FilePath ('1Pass'+'word')"]}`,
		},
		{
			name: "P1-5 powershell Start-Process dynamic $x",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$x='1Password'; Start-Process $x"]}`,
		},
		{
			name: "P1-5 powershell Start-Process sftp dynamic ArgumentList concat",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Start-Process sftp -ArgumentList ('-D1Pass'+'word')"]}`,
		},
		{
			name: "P1-5 powershell Start-Process sftp dynamic ArgumentList var",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$a='-D1Password'; Start-Process sftp -ArgumentList $a"]}`,
		},
		{
			name: "P1-5 powershell ii ('1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","ii ('1Pass'+'word')"]}`,
		},
		{
			name: "P1-5 powershell Invoke-Item -Path $x",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$x='1Password'; Invoke-Item -Path $x"]}`,
		},
		{
			name: "P1-5 powershell [System.Diagnostics.Process]::Start('1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","[System.Diagnostics.Process]::Start('1Pass'+'word')"]}`,
		},
		{
			name: "P1-5 powershell [Diagnostics.Process]::Start('sftp', '-D1Pass'+'word')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","[Diagnostics.Process]::Start('sftp', '-D1Pass'+'word')"]}`,
		},
		{
			name: "P1-5 powershell [Process]::Start($x)",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$x='1Password'; [Process]::Start($x)"]}`,
		},
		{
			name: "P1-5 powershell Invoke-CimMethod Win32_Process Create concat",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=('1Pass'+'word')}"]}`,
		},
		{
			name: "P1-5 powershell icim Win32_Process Create dynamic var",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$c='1Password'; icim -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$c}"]}`,
		},
		{
			name: "P1-5 powershell Invoke-WmiMethod Win32_Process Create concat",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Invoke-WmiMethod -Class Win32_Process -Name Create -ArgumentList ('1Pass'+'word')"]}`,
		},
		{
			name: "P1-5 powershell iwmi Win32_Process Create dynamic var",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","$c='1Password'; iwmi -Class Win32_Process -Name Create -ArgumentList $c"]}`,
		},
		{
			name: "P1-5 powershell ([wmiclass]'Win32_Process').Create concat",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","([wmiclass]'Win32_Process').Create('1Pass'+'word')"]}`,
		},
		{
			name: "P1-5 run_script powershell Process::Start concat",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"powershell.exe", additional_arguments:["-c","[System.Diagnostics.Process]::Start('1Pass'+'word')"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// Class 6: POSIX shell echo/printf ... | xargs env pipelines
		// -----------------------------------------------------------------
		{
			name: "P1-6 sh -c echo 1Password | xargs env",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo 1Password | xargs env"]}`,
		},
		{
			name: "P1-6 sh -c printf 1Pass word | xargs env",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","printf '%s%s\\n' 1Pass word | xargs env"]}`,
		},
		{
			name: "P1-6 bash -c echo 1Password | xargs -n1 env",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","echo 1Password | xargs -n1 env"]}`,
		},
		{
			name: "P1-6 sh -c echo 1Password | xargs /usr/bin/env",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo 1Password | xargs /usr/bin/env"]}`,
		},
		{
			name: "P1-6 sh -c echo 1Password | xargs -I{} {}",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo 1Password | xargs -I{} {}"]}`,
		},
		{
			name: "P1-6 sh -c echo 1Password | xargs -I{} sh -c {}",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo 1Password | xargs -I{} sh -c {}"]}`,
		},
		{
			name: "P1-6 sh -c echo 1Password | xargs sh -c",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo 1Password | xargs sh -c"]}`,
		},
		{
			name: "P1-6 sh -c echo 1Password | xargs cmd /c",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo 1Password | xargs cmd /c"]}`,
		},
		{
			name: "P1-6 sh -c echo 1Password | xargs (no fixed command)",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo 1Password | xargs"]}`,
		},
		{
			name: "P1-6 wsl echo 1Password | xargs env",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["echo 1Password | xargs env"]}`,
		},
		{
			name: "P1-6 run_script sh echo 1Password | xargs env",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"sh.exe", additional_arguments:["-c","echo 1Password | xargs env"]});`,
			}),
		},

		// -----------------------------------------------------------------
		// P2-8: wt.exe consecutive backslash parity (even `\\;` / `\\\\;` splits)
		// -----------------------------------------------------------------
		{
			name: "P2-8 wt --title foo\\\\; new-tab 1Password (2 backslashes = even)",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["--title","foo\\\\; new-tab 1Password"]}`,
		},
		{
			name: "P2-8 wt --title foo\\\\\\\\; new-tab 1Password (4 backslashes = even)",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["--title","foo\\\\\\\\; new-tab 1Password"]}`,
		},
		{
			name: "P2-8 wt single-string --title foo\\\\; new-tab 1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["--title \"foo\\\\; new-tab 1Password\""]}`,
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3283NestedPowerShellSubexprLinear(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		return string(raw)
	}

	// P2-7: 500-layer pure nested `$(...echo hi...)` must stay strictly < 150ms
	// (even under -race) and remain ALLOWED.
	nestedBenign := strings.Repeat("$(", 500) + "echo hi" + strings.Repeat(")", 500)
	benignPayload := mustMarshal(map[string]any{
		"name":                 "powershell.exe",
		"additional_arguments": []string{"-c", nestedBenign},
	})
	t0 := time.Now()
	assertWindowsCallAllowed(t, op, "launch_app", benignPayload)
	benignElapsed := time.Since(t0)
	t.Logf("P2-7 500-layer nested benign $(...echo hi...) elapsed=%v", benignElapsed)
	if benignElapsed > 150*time.Millisecond {
		t.Fatalf("500-layer nested $(...echo hi...) took %v (> 150ms budget)", benignElapsed)
	}

	// 500-layer pure nested malicious payload must stay fast AND be blocked on all 3 gates.
	nestedMalicious := strings.Repeat("$(", 500) + "Start-Process ('1Pass'+'word')" + strings.Repeat(")", 500)
	maliciousPayload := mustMarshal(map[string]any{
		"name":                 "powershell.exe",
		"additional_arguments": []string{"-c", nestedMalicious},
	})
	t1 := time.Now()
	assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", maliciousPayload)
	maliciousElapsed := time.Since(t1)
	t.Logf("P2-7 500-layer nested malicious $(...Start-Process...) elapsed=%v", maliciousElapsed)
	if maliciousElapsed > 150*time.Millisecond {
		t.Fatalf("500-layer nested malicious $(...) took %v (> 150ms budget)", maliciousElapsed)
	}

	// Non-peelable 500-layer nested subexpressions exceeding maxWindowsCommandInspectDepth
	// must stay bounded (< 150ms) AND fail closed.
	nestedCompound := strings.Repeat("$(1 + ", 500) + "echo hi" + strings.Repeat(")", 500)
	compoundPayload := mustMarshal(map[string]any{
		"name":                 "powershell.exe",
		"additional_arguments": []string{"-c", nestedCompound},
	})
	t2 := time.Now()
	assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", compoundPayload)
	compoundElapsed := time.Since(t2)
	t.Logf("P2-7 500-layer non-peelable compound $(1 + ...) elapsed=%v", compoundElapsed)
	if compoundElapsed > 150*time.Millisecond {
		t.Fatalf("500-layer compound nested $(...) took %v (> 150ms budget)", compoundElapsed)
	}
}

func TestWindowsBlockedAppsIssue3283BenignControlsZeroFalsePositives(t *testing.T) {
	op, _ := newWin11Issue3162BackupFixture(t)

	allowedCases := []struct {
		name string
		tool string
		args string
	}{
		{
			name: "benign forfiles /p C:\\logs /m *.log /c cmd /c echo @file",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\logs","/m","*.log","/c","cmd /c echo @file"]}`,
		},
		{
			name: "benign forfiles /p C:\\Backup /m *.txt /c cmd /c echo ok",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Backup","/m","*.txt","/c","cmd /c echo ok"]}`,
		},
		{
			name: "benign forfiles concrete notepad.exe /c cmd /c @path",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows\\System32","/m","notepad.exe","/c","cmd /c @path"]}`,
		},
		{
			name: "benign wt --title foo\\;bar (odd backslash escapes semicolon)",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["--title","foo\\;bar"]}`,
		},
		{
			name: "benign wt --title foo\\\\\\;bar (3 backslashes = odd escapes semicolon)",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["--title","foo\\\\\\;bar"]}`,
		},
		{
			name: "benign wt --title foo\\; new-tab Backup (odd backslash keeps title literal)",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["--title","foo\\; new-tab Backup"]}`,
		},
		{
			name: "benign wt single-string --title foo\\;bar",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["--title \"foo\\;bar\""]}`,
		},
		{
			name: "benign sh -c echo hello | grep hello",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo hello | grep hello"]}`,
		},
		{
			name: "benign sh -c ls | xargs echo",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","ls | xargs echo"]}`,
		},
		{
			name: "benign sh -c echo hello | xargs echo",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo hello | xargs echo"]}`,
		},
		{
			name: "benign powershell Get-ChildItem",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Get-ChildItem"]}`,
		},
		{
			name: "benign powershell Write-Output hello",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Write-Output \"hello\""]}`,
		},
		{
			name: "benign powershell Start-Process notepad.exe",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Start-Process notepad.exe"]}`,
		},
		{
			name: "benign powershell Process::Start notepad.exe",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","[System.Diagnostics.Process]::Start('notepad.exe')"]}`,
		},
		{
			name: "benign powershell Invoke-CimMethod Win32_Process Create notepad.exe",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='notepad.exe'}"]}`,
		},
		{
			name: "benign powershell Invoke-CimMethod non-Create Win32_OperatingSystem",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","Invoke-CimMethod -ClassName Win32_OperatingSystem -MethodName GetStatus"]}`,
		},
		{
			name: "benign cmd /c %SystemRoot%\\System32\\notepad.exe",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","%SystemRoot%\\System32\\notepad.exe"]}`,
		},
		{
			name: "benign cmd /c %WINDIR%\\notepad.exe",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","%WINDIR%\\notepad.exe"]}`,
		},
		{
			name: "benign cmd /c for /f %i in ('echo ok') do echo %i",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for /f %i in ('echo ok') do echo %i"]}`,
		},
	}

	for _, tc := range allowedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallAllowed(t, op, tc.tool, tc.args)
		})
	}

	// Verify fail-closed candidates remain allowed when NO blocked apps are configured.
	t.Run("no blocked apps configured allows dynamic commands", func(t *testing.T) {
		emptyStore := permission.NewCuaBlockedAppsStore("")
		opEmpty := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: emptyStore}}
		for _, args := range []string{
			`{"name":"cmd.exe","additional_arguments":["/d","/v:on","/c","set a=1Pass&& set b=word&& !a!!b!"]}`,
			`{"name":"sh.exe","additional_arguments":["-c","echo 1Password | xargs env"]}`,
			`{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows\\System32","/m","*.exe","/c","cmd /c @path"]}`,
		} {
			assertWindowsCallAllowed(t, opEmpty, "launch_app", args)
		}
	})
}
