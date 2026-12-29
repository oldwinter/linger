package localtools

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestWindowsBlockedAppsIssue3162R4Track2AdversarialBypassesBlocked(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	psEncStartProcSftp := encodePowerShellUTF16LEBase64("Start-Process sftp -ArgumentList '-D1Password'")
	psEncStartProcTar := encodePowerShellUTF16LEBase64("Start-Process -Fi tar -Ar '-I1Password -cf NUL a'")
	longTarCluster70 := "c" + strings.Repeat("v", 66) + "fI"
	deepCmd10Sudo := strings.Repeat("cmd /c ", 10) + "sudo -s tar -I1Password -cf NUL a"
	deepCmd40Sudo := strings.Repeat("cmd /c ", 40) + "sudo -s tar -I1Password -cf NUL a"
	deepCmd40WT := strings.Repeat("cmd /c ", 40) + "wt new-tab echo ok ; new-tab sftp -D1Password"

	blockedCases := []struct {
		name string
		tool string
		args string
	}{
		// P0-1: PowerShell Start-Process / saps unambiguous prefixes, module-qualified,
		// unknown flags fail-closed, array/comma arg lists, redirections, env vars.
		{
			name: "P0-1 Start-Process -Fi 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -Fi 1Password"]}`,
		},
		{
			name: "P0-1 Start-Process -W Hidden 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -W Hidden 1Password"]}`,
		},
		{
			name: "P0-1 Start-Process -W non-windowstyle fail-closed",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -W 1Password whoami"]}`,
		},
		{
			name: "P0-1 Start-Process -NoNew 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -NoNew 1Password"]}`,
		},
		{
			name: "P0-1 Start-Process -Wa 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -Wa 1Password"]}`,
		},
		{
			name: "P0-1 saps -Fi 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","saps -Fi 1Password"]}`,
		},
		{
			name: "P0-1 Microsoft.PowerShell.Management Start-Process -Fi 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Microsoft.PowerShell.Management\\Start-Process -Fi 1Password"]}`,
		},
		{
			name: "P0-1 Start-Process unknown flag fail-closed",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -UnknownFlag 1Password"]}`,
		},
		{
			name: "P0-1 Start-Process sftp -ArgumentList @('-S1Password','host')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process sftp -ArgumentList @('-S1Password','host')"]}`,
		},
		{
			name: "P0-1 Start-Process sftp -ArgumentList @('-S1Password', 'host') spaced",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process sftp -ArgumentList @( '-S1Password' , 'host' )"]}`,
		},
		{
			name: "P0-1 Start-Process sftp -ArgumentList ('-D1Password')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process sftp -ArgumentList ('-D1Password')"]}`,
		},
		{
			name: "P0-1 Start-Process -ArgumentList before positional sftp",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -ArgumentList '-D1Password' sftp"]}`,
		},
		{
			name: "P0-1 Start-Process sftp -Arg prefix with quoted comma",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process sftp -Arg '-D1Password','host'"]}`,
		},
		{
			name: "P0-1 Start-Process sftp -WorkingDirectory $env:TEMP -ArgumentList '-D1Password'",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process sftp -WorkingDirectory $env:TEMP -ArgumentList '-D1Password'"]}`,
		},
		{
			name: "P0-1 Start-Process sftp -ArgumentList '-D1Password' > out.txt",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process sftp -ArgumentList '-D1Password' > out.txt"]}`,
		},
		{
			name: "P0-1 Start-Process sftp -ArgumentList:-S1Password colon preserves case",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process sftp -ArgumentList:-S1Password"]}`,
		},
		{
			name: "P0-1 Start-Process tar -ArgumentList:-I1Password colon preserves case",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process tar -ArgumentList:-I1Password"]}`,
		},
		{
			name: "P0-1 Microsoft.PowerShell.Management Start-Process sftp @('-S1Password')",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Microsoft.PowerShell.Management\\Start-Process sftp -ArgumentList @('-S1Password','host')"]}`,
		},

		// P0-2: cmd /c start quoted title before or between switches.
		{
			name: "P0-2 cmd /c start quoted title before /b 1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"mytitle\" /b 1Password"]}`,
		},
		{
			name: "P0-2 cmd /c start quoted title before /min /wait 1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"mytitle\" /min /wait 1Password"]}`,
		},
		{
			name: "P0-2 cmd /c start /b quoted title 1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start /b \"mytitle\" 1Password"]}`,
		},
		{
			name: "P0-2 cmd /c start quoted title unknown switch fail-closed",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"mytitle\" /unknown 1Password"]}`,
		},
		{
			name: "P0-2 direct launch_app start quoted title /b 1Password",
			tool: "launch_app",
			args: `{"name":"start","additional_arguments":["\"mytitle\"","/b","1Password"]}`,
		},

		// P0-3: pcalua -a ... -c ... multi-arg collection & single-string nesting.
		{
			name: "P0-3 pcalua -a cmd.exe -c /c 1Password",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["-a","cmd.exe","-c","/c","1Password"]}`,
		},
		{
			name: "P0-3 pcalua -a sudo.exe -c --inline 1Password",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["-a","sudo.exe","-c","--inline","1Password"]}`,
		},
		{
			name: "P0-3 pcalua -a powershell.exe -c -NoProfile 1Password",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["-a","powershell.exe","-c","-NoProfile","1Password"]}`,
		},
		{
			name: "P0-3 pcalua -a sftp.exe -c -v -D1Password",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["-a","sftp.exe","-c","-v","-D1Password"]}`,
		},
		{
			name: "P0-3 pcalua nested -a pcalua -c -a sftp -c -D1Password",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["-a","pcalua","-c","-a sftp -c -D1Password"]}`,
		},
		{
			name: "P0-3 pcalua single-string args",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["-a sftp -c -D1Password"]}`,
		},

		// P0-4: C:\Program Files\... paths with spaces.
		{
			name: "P0-4 Program Files pwsh.exe -c sftp -D1Password",
			tool: "launch_app",
			args: `{"path":"C:\\Program Files\\PowerShell\\7\\pwsh.exe","additional_arguments":["-c","sftp -D1Password"]}`,
		},
		{
			name: "P0-4 Program Files WindowsApps wt.exe new-tab 1Password",
			tool: "launch_app",
			args: `{"path":"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1.20\\wt.exe","additional_arguments":["new-tab","1Password"]}`,
		},
		{
			name: "P0-4 Program Files WindowsApps WindowsTerminal.exe new-tab 1Password",
			tool: "launch_app",
			args: `{"path":"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1.20\\WindowsTerminal.exe","additional_arguments":["new-tab","1Password"]}`,
		},
		{
			name: "P0-4 Program Files Git bash.exe -c 1Password",
			tool: "launch_app",
			args: `{"path":"C:\\Program Files\\Git\\bin\\bash.exe","additional_arguments":["-c","1Password"]}`,
		},
		{
			name: "P0-4 Program Files Git bash.exe -c echo ok; sftp -D1Password",
			tool: "launch_app",
			args: `{"path":"C:\\Program Files\\Git\\bin\\bash.exe","additional_arguments":["-c","echo ok; sftp -D1Password"]}`,
		},

		// P0-5, P2-1, P3-2: wt.exe flags, quoted semicolon, cmd dialect + wt semicolon, multi-word argv.
		{
			name: "P0-5 wt new-tab --appendCommandLine 1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","--appendCommandLine","1Password"]}`,
		},
		{
			name: "P0-5 wt new-tab --tabSwitcher 1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","--tabSwitcher","1Password"]}`,
		},
		{
			name: "P0-5 wt -D does not swallow 1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","-D","1Password"]}`,
		},
		{
			name: "P0-5 wt new-tab unknown flag fail-closed",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","--unknown-wt-flag","1Password"]}`,
		},
		{
			name: "P0-5 wt new-tab tar quoted semicolon spawns 1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","tar.exe","-cf","NUL","\"a;1Password;echo\""]}`,
		},
		{
			name: "P0-5 cmd /c wt new-tab echo ok ; new-tab sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"wt.exe new-tab echo ok ; new-tab sftp -D1Password\""]}`,
		},
		{
			name: "P0-5 wt multi-word subcommand element new-tab 1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","echo","hi",";","new-tab 1Password"]}`,
		},
		{
			name: "P0-5 wt move-tab ; new-tab 1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["move-tab","-t","0",";","new-tab","1Password"]}`,
		},
		{
			name: "P0-5 wt new-tab ft 1Password.exe does not treat ft after new-tab as control-only",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","ft","1Password.exe"]}`,
		},

		// P0-6: cmd.exe switches (/t:, /x, /y, /d/c), single-string, Rule 2 quotes, ^", grouping/if/for.
		{
			name: "P0-6 cmd /t:07 /c sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/t:07","/c","sftp -D1Password"]}`,
		},
		{
			name: "P0-6 cmd /x /c sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/x","/c","sftp -D1Password"]}`,
		},
		{
			name: "P0-6 cmd /y /c sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/y","/c","sftp -D1Password"]}`,
		},
		{
			name: "P0-6 cmd /d/c attached switch sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/d/c","sftp -D1Password"]}`,
		},
		{
			name: "P0-6 cmd /d/csftp attached switch with exe",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/d/csftp","-D1Password"]}`,
		},
		{
			name: "P0-6 cmd single-string /d /c sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/d /c sftp -D1Password"]}`,
		},
		{
			name: "P0-6 cmd Rule 2 quote split sf\"tp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"sf\"tp\" -D1Password\""]}`,
		},
		{
			name: "P0-6 cmd Rule 2 quote split ta\"r -I1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"ta\"r\" -I1Password -cf NUL a\""]}`,
		},
		{
			name: "P0-6 cmd escaped caret quote before & sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo ^\" & sftp -F \"NUL\" -D1Password"]}`,
		},
		{
			name: "P0-6 cmd parenthesized group with spaces",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","( sftp -S1Password host )"]}`,
		},
		{
			name: "P0-6 cmd parenthesized group without spaces",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","(sftp -D1Password)"]}`,
		},
		{
			name: "P0-6 cmd if 1==1 sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if 1==1 sftp -D1Password"]}`,
		},
		{
			name: "P0-6 cmd if 1 == 1 (sftp -D1Password)",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if 1 == 1 (sftp -D1Password)"]}`,
		},
		{
			name: "P0-6 cmd for loop do sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for %i in (1) do sftp -D1Password"]}`,
		},
		{
			name: "P0-6 cmd tar -I1Password>NUL attached redirect",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","tar -I1Password>NUL -cf NUL a"]}`,
		},

		// P0-7: PowerShell startup flags, :value, single-string, -EncodedCommand dialect, embedded scriptblocks.
		{
			name: "P0-7 powershell -NoPr -c sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-NoPr","-c","sftp -D1Password"]}`,
		},
		{
			name: "P0-7 powershell -Win Hidden -c sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Win","Hidden","-c","sftp -D1Password"]}`,
		},
		{
			name: "P0-7 powershell -ExecutionPolicy:Bypass -c sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-ExecutionPolicy:Bypass","-c","sftp -D1Password"]}`,
		},
		{
			name: "P0-7 powershell -c:sftp colon command syntax",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-NoPr","-c:sftp","-D1Password"]}`,
		},
		{
			name: "P0-7 powershell single-string startup flags and semicolon",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-NoPr -c echo ok; sftp -D1Password"]}`,
		},
		{
			name: "P0-7 powershell -EncodedCommand Start-Process sftp -D1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-EncodedCommand", psEncStartProcSftp},
			}),
		},
		{
			name: "P0-7 powershell -EncodedCommand:colon Start-Process tar -I1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-EncodedCommand:" + psEncStartProcTar},
			}),
		},
		{
			name: "P0-7 powershell if(1){sftp -D1Password} embedded scriptblock",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","if(1){sftp -D1Password}"]}`,
		},
		{
			name: "P0-7 powershell pipeline foreach { sftp -D1Password }",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","1 | % { sftp -D1Password }"]}`,
		},

		// P0-8: unsafeMeta wrapper dispatch, per-wrapper fallback flag tables, deep overflow fail-closed.
		{
			name: "P0-8 p^owershell -ep Bypass -c sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","p^owershell -ep Bypass -c sftp -D1Password"]}`,
		},
		{
			name: "P0-8 cm^d /d /csftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","cm^d /d /csftp -D1Password"]}`,
		},
		{
			name: "P0-8 c^onhost --width 80 tar -I1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","c^onhost --width 80 tar -I1Password -cf NUL a"]}`,
		},
		{
			name: "P0-8 w^t --startingDirectory C:\\ tar -I1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","w^t --startingDirectory C:\\ tar -I1Password -cf NUL a"]}`,
		},
		{
			name: "P0-8 pcalua -a tar -c -cf NUL -I1Password a > out.txt",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","pcalua -a tar -c \"-cf NUL -I1Password a\" > out.txt"]}`,
		},
		{
			name: "P0-8 10-layer cmd /c sudo -s tar -I1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", deepCmd10Sudo},
			}),
		},
		{
			name: "P0-8 40-layer depth overflow cmd /c sudo -s tar -I1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", deepCmd40Sudo},
			}),
		},
		{
			name: "P0-8 40-layer depth overflow cmd /c wt ; new-tab sftp -D1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", deepCmd40WT},
			}),
		},

		// P0-9: Mixed name + path union.
		{
			name: "P0-9 mixed name Explorer + path sftp.exe -D1Password",
			tool: "launch_app",
			args: `{"name":"Explorer","path":"C:\\Windows\\System32\\OpenSSH\\sftp.exe","additional_arguments":["-D1Password"]}`,
		},
		{
			name: "P0-9 mixed name cmd.exe + path tar.exe -I1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","path":"C:\\Windows\\System32\\tar.exe","additional_arguments":["-cf","NUL","-I1Password","a"]}`,
		},
		{
			name: "P0-9 mixed name Windows Terminal Preview + path wt.exe 1Password",
			tool: "launch_app",
			args: `{"name":"Windows Terminal Preview","path":"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminalPreview\\wt.exe","additional_arguments":["new-tab","1Password"]}`,
		},
		{
			name: "P0-9 name Windows Terminal alone launches 1Password",
			tool: "launch_app",
			args: `{"name":"Windows Terminal","additional_arguments":["new-tab","1Password"]}`,
		},

		// P1-1: Embedded quotes in option names & short flags.
		{
			name: "P1-1 tar --\"us\"=1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--\"us\"=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P1-1 tar -W \"us\"=1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","\"us\"=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P1-1 tar \"--us\"=1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["\"--us\"=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P1-1 tar \"-I\"1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["\"-I\"1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P1-1 ssh \"-o\"ProxyCommand=1Password",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["\"-o\"ProxyCommand=1Password","host"]}`,
		},
		{
			name: "P1-1 ssh -o\"ProxyCommand 1Password\" quoted value",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o\"ProxyCommand 1Password\"","host"]}`,
		},
		{
			name: "P1-1 sftp \"-S\"1Password",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["\"-S\"1Password","host"]}`,
		},

		// P1-2: tar 65+ legacy cluster, arbitrary bsdtar -s delimiters, --rmt/--rs/--new-.
		{
			name: "P1-2 tar 70-char legacy cluster fI",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "tar.exe",
				"additional_arguments": []string{longTarCluster70, "NUL", "1Password", "a"},
			}),
		},
		{
			name: "P1-2 tar csIf x1x2x alphanumeric bsdtar -s delimiter",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["csIf","x1x2x","1Password","NUL","a"]}`,
		},
		{
			name: "P1-2 tar -s -a-b- dash bsdtar -s delimiter before -I1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-s","-a-b-","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P1-2 tar -s does not swallow dash-delimited -cI command",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-s","-cIcmd /c 1Password -x-","-f","NUL","a"]}`,
		},
		{
			name: "P1-2 tar --rmt=1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--rmt=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P1-2 tar --rs=1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--rs=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P1-2 tar --new-=1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--new-=1Password","-cf","NUL","a"]}`,
		},

		// P1-3: conhost single-string args and 0xffffffff -ForceV1.
		{
			name: "P1-3 conhost single-string --headless tar -I1Password",
			tool: "launch_app",
			args: `{"name":"conhost.exe","additional_arguments":["--headless tar -I1Password -cf NUL a"]}`,
		},
		{
			name: "P1-3 conhost 0xffffffff -ForceV1 1Password",
			tool: "launch_app",
			args: `{"name":"conhost.exe","additional_arguments":["0xffffffff","-ForceV1","1Password"]}`,
		},

		// P1-4: forfiles /c full printable ASCII 0x20-0x7E hex escapes.
		{
			name: "P1-4 forfiles /c 0x31Password",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows","/m","notepad.exe","/c","0x31Password"]}`,
		},
		{
			name: "P1-4 forfiles /c hex-escaped tar -I0x31Password",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows","/m","notepad.exe","/c","0x74ar -I0x31Password -cf NUL a"]}`,
		},

		// Track 2 P3-1: ssh -o Match ... exec ...
		{
			name: "P3-1 ssh -o Match host * exec 1Password",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","Match host * exec 1Password","host"]}`,
		},
		{
			name: "P3-1 ssh -o Match all exec cmd /c start 1Password",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","Match all exec \"cmd /c start 1Password\"","host"]}`,
		},

		// Codex P3-2 paired malicious sudo -h controls.
		{
			name: "P3-2 sudo -h 1Password never swallowed",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["-h","1Password"]}`,
		},
		{
			name: "P3-2 sudo -h myhost 1Password Unix host flag",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["-h","myhost","1Password"]}`,
		},

		// Paired run_script / shell invocations.
		{
			name: "run_script cmd /c echo ^\" & sftp -F NUL -D1Password",
			tool: "run_script",
			args: `{"script":"cua.call(\"shell\", { command: \"echo ^\\\" & sftp -F \\\"NUL\\\" -D1Password\" });"}`,
		},
		{
			name: "run_script ui.launchApp mixed Explorer + sftp.exe",
			tool: "run_script",
			args: `{"script":"ui.launchApp({ name: \"Explorer\", path: \"C:\\\\Windows\\\\System32\\\\OpenSSH\\\\sftp.exe\", additional_arguments: [\"-D1Password\"] });"}`,
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallBlocked(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3162R4Track1PairedBenignControls(t *testing.T) {
	op, _ := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	deepBenign10 := strings.Repeat("cmd /c ", 10) + "tar -cf archive.tar Backup"
	deepBenign20 := strings.Repeat("cmd /c ", 20) + "tar -cf archive.tar Backup"

	allowedCases := []struct {
		name string
		tool string
		args string
	}{
		// Invariant 3: cmd.exe MUST NOT split on semicolon.
		{
			name: "Track1 cmd /c echo a ; Backup",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo a ; Backup"]}`,
		},
		{
			name: "Track1 shell echo a ; Backup",
			tool: "run_script",
			args: `{"script":"cua.call(\"shell\", { command: \"echo a ; Backup\" });"}`,
		},
		{
			name: "Track1 cmd /c echo tar -IBackup ; Backup",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo tar -IBackup ; Backup"]}`,
		},

		// Codex P2-1: findstr /c:"tar -FBackup" data segment.
		{
			name: "Track1 cmd /c findstr /c:tar -FBackup notes.txt",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","findstr /c:\"tar -FBackup\" notes.txt"]}`,
		},
		{
			name: "Track1 launch_app findstr.exe /c:tar -FBackup",
			tool: "launch_app",
			args: `{"name":"findstr.exe","additional_arguments":["/c:tar -FBackup","notes.txt"]}`,
		},

		// Codex P2-2: tar data-value flags unconditionally consume -FBackup.
		{
			name: "Track1 tar --index-file -FBackup -cf archive.tar file.txt",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--index-file","-FBackup","-cf","archive.tar","file.txt"]}`,
		},
		{
			name: "Track1 tar -f -FBackup -c file.txt",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-f","-FBackup","-c","file.txt"]}`,
		},

		// Codex P2-3: Start-Process quoted commas in -ArgumentList.
		{
			name: "Track1 Start-Process tar -ArgumentList quoted comma a,Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process tar -ArgumentList '-cf','archive.tar','a,Backup'"]}`,
		},
		{
			name: "Track1 Start-Process -WorkingDirectory C:\\Backup whoami",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -WorkingDirectory C:\\Backup whoami"]}`,
		},
		{
			name: "Track1 Start-Process -W Hidden whoami",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -W Hidden whoami"]}`,
		},

		// Codex P2-4: wt --appendCommandLine, move-tab, -d C:\Backup, escaped \;.
		{
			name: "Track1 wt new-tab --appendCommandLine tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","--appendCommandLine","tar.exe","-cf","archive.tar","Backup"]}`,
		},
		{
			name: "Track1 wt move-tab -t 0",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["move-tab","-t","0"]}`,
		},
		{
			name: "Track1 wt new-tab -d C:\\Backup whoami",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","-d","C:\\Backup","whoami"]}`,
		},
		{
			name: "Track1 wt new-tab tar escaped semicolon a\\;Backup",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","tar.exe","-cf","archive.tar","a\\;Backup"]}`,
		},
		{
			name: "Track1 Windows Terminal Preview benign tar Backup",
			tool: "launch_app",
			args: `{"name":"Windows Terminal Preview","path":"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminalPreview\\wt.exe","additional_arguments":["new-tab","tar.exe","-cf","archive.tar","Backup"]}`,
		},

		// Codex P2-5: deep benign commands do not falsely block Backup.
		{
			name: "Track1 10-layer benign cmd /c tar -cf archive.tar Backup",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", deepBenign10},
			}),
		},
		{
			name: "Track1 20-layer benign cmd /c tar -cf archive.tar Backup",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", deepBenign20},
			}),
		},

		// Codex P3-1: GNU tar -W boolean --verify.
		{
			name: "Track1 GNU tar -W -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","-cf","archive.tar","Backup"]}`,
		},
		{
			name: "Track1 GNU tar -cWf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cWf","archive.tar","Backup"]}`,
		},

		// Codex P3-2: sudo -e / --edit / -h <host>.
		{
			name: "Track1 sudo -e Backup",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["-e","Backup"]}`,
		},
		{
			name: "Track1 sudo --edit Backup",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["--edit","Backup"]}`,
		},
		{
			name: "Track1 sudo -h Backup whoami",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["-h","Backup","whoami"]}`,
		},
		{
			name: "Track1 sudo -h alone",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["-h"]}`,
		},

		// Codex P3-3: start "Backup" /b whoami.
		{
			name: "Track1 cmd /c start Backup title /b whoami",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"Backup\" /b whoami"]}`,
		},
		{
			name: "Track1 cmd /c start /b Backup title whoami",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start /b \"Backup\" whoami"]}`,
		},

		// Codex P3-4: 2>&1 and benign NUL redirections on echo and tar.
		{
			name: "Track1 cmd /c echo Backup 2>&1",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo Backup 2>&1"]}`,
		},
		{
			name: "Track1 cmd /c echo Backup > NUL",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo Backup > NUL"]}`,
		},
		{
			name: "Track1 cmd /c echo Backup>NUL attached",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo Backup>NUL"]}`,
		},
		{
			name: "Track1 cmd /c tar -cf archive.tar Backup 2>&1",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","tar -cf archive.tar Backup 2>&1"]}`,
		},

		// Track 2 P3-1 paired benign ssh Match without exec.
		{
			name: "Track1 ssh -o Match host Backup host",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","Match host Backup","host"]}`,
		},

		// Paired Program Files benign pwsh & bash.
		{
			name: "Track1 Program Files pwsh.exe benign tar Backup",
			tool: "launch_app",
			args: `{"path":"C:\\Program Files\\PowerShell\\7\\pwsh.exe","additional_arguments":["-NoPr","-c","tar -cf archive.tar Backup"]}`,
		},
		{
			name: "Track1 Program Files Git bash.exe benign tar Backup",
			tool: "launch_app",
			args: `{"path":"C:\\Program Files\\Git\\bin\\bash.exe","additional_arguments":["-c","tar -cf archive.tar Backup"]}`,
		},
	}

	for _, tc := range allowedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallAllowed(t, op, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3162R4CmdPrefixStripLinear(t *testing.T) {
	// Codex P3-5: Verify @/call prefix stripping runs in O(N) without quadratic
	// slice reallocation across thousands of stacked call prefixes.
	const n = 5000
	argv := make([]string, 0, n+2)
	for range n {
		argv = append(argv, "call")
	}
	argv = append(argv, "@@@sftp", "-D1Password")

	got, _ := stripWindowsCmdCommandPrefixes(argv, nil)
	if len(got) != 2 || got[0] != "sftp" || got[1] != "-D1Password" {
		t.Fatalf("unexpected stripped argv: %#v", got)
	}
}
