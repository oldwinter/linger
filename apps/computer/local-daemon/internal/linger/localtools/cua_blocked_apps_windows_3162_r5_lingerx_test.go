package localtools

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestWindowsBlockedAppsIssue3162R5UnicodeCasefoldSafety(t *testing.T) {
	// T1-P1: U+023A (2-byte UTF-8) lowercases to U+2C65 (3-byte UTF-8) under
	// strings.ToLower; verify zero slice panic and accurate launcher detection.
	unicodePath := "C:\\\u023a\u023a\u023a\\Program Files\\PowerShell\\7\\pwsh.exe"
	if got := extractWindowsLeadingExeToken(unicodePath + " -NoProfile -c whoami"); got != unicodePath {
		t.Fatalf("extractWindowsLeadingExeToken(%q) = %q, want %q", unicodePath, got, unicodePath)
	}
	if base := normalizeWindowsLauncherBase(unicodePath); base != "pwsh" {
		t.Fatalf("normalizeWindowsLauncherBase(%q) = %q, want pwsh", unicodePath, base)
	}
	if !isWindowsIndirectLauncher(unicodePath) {
		t.Fatalf("isWindowsIndirectLauncher(%q) = false, want true", unicodePath)
	}

	op, store := newWin11Issue3162BackupFixture(t)
	blockedPayload, err := json.Marshal(map[string]any{
		"path":                 unicodePath,
		"additional_arguments": []string{"-c", "sftp -D1Password"},
	})
	if err != nil {
		t.Fatalf("marshal blockedPayload: %v", err)
	}
	assertWindowsCallBlocked(t, op, store, "launch_app", string(blockedPayload))

	allowedPayload, err := json.Marshal(map[string]any{
		"path":                 unicodePath,
		"additional_arguments": []string{"-c", "tar -cf archive.tar Backup"},
	})
	if err != nil {
		t.Fatalf("marshal allowedPayload: %v", err)
	}
	assertWindowsCallAllowed(t, op, "launch_app", string(allowedPayload))
}

func TestWindowsBlockedAppsIssue3162R5Track2AdversarialBypassesBlocked(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	deepCmd40StartProc := strings.Repeat("cmd /c ", 40) + `powershell -Command "Start-Process sftp -ArgumentList '-D1Password'"`
	deepCmd35Pcalua := strings.Repeat("cmd /c ", 35) + `pcalua -a sftp -c -D1Password`
	deepCmd35Conhost := strings.Repeat("cmd /c ", 35) + `conhost --width=80 sftp -D1Password`
	deepCmd35If := strings.Repeat("cmd /c ", 35) + `if 1==1 sftp -D1Password`
	deepCmd300Sftp := strings.Repeat("cmd /c ", 300) + `sftp -D1Password`

	blockedCases := []struct {
		name string
		tool string
		args string
	}{
		// R4-P0-1: PowerShell Start-Process positional ArgumentList & CommonParameters.
		{
			name: "R4-P0-1 Start-Process sftp positional -D1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process sftp '-D1Password'"]}`,
		},
		{
			name: "R4-P0-1 saps sftp positional comma -S1Password,host",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","saps sftp '-S1Password','host'"]}`,
		},
		{
			name: "R4-P0-1 Start-Process -Verbose 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -Verbose 1Password"]}`,
		},
		{
			name: "R4-P0-1 Start-Process -vb 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -vb 1Password"]}`,
		},
		{
			name: "R4-P0-1 Start-Process -Debug 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -Debug 1Password"]}`,
		},
		{
			name: "R4-P0-1 Start-Process -ErrorAction SilentlyContinue 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -ErrorAction SilentlyContinue 1Password"]}`,
		},
		{
			name: "R4-P0-1 Start-Process -ea Stop 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -ea Stop 1Password"]}`,
		},
		{
			name: "R4-P0-1 Start-Process -WarningAction SilentlyContinue 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -WarningAction SilentlyContinue 1Password"]}`,
		},
		{
			name: "R4-P0-1 Start-Process -wa SilentlyContinue 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -wa SilentlyContinue 1Password"]}`,
		},
		{
			name: "R4-P0-1 Start-Process -wa 1Password fail-closed",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -wa 1Password"]}`,
		},
		{
			name: "R4-P0-1 Start-Process -Wait 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -Wait 1Password"]}`,
		},
		{
			name: "R4-P0-1 Start-Process -OutVariable out 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -OutVariable out 1Password"]}`,
		},
		{
			name: "R4-P0-1 Start-Process -InformationAction Ignore sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -InformationAction Ignore sftp '-D1Password'"]}`,
		},
		{
			name: "R4-P0-1 Start-Process -ProgressAction SilentlyContinue 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -ProgressAction SilentlyContinue 1Password"]}`,
		},
		{
			name: "R4-P0-1 Start-Process -PipelineVariable pv 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -PipelineVariable pv 1Password"]}`,
		},

		// R4-P0-2 & Pillar 1 & Pillar 3: wsl, cmd /r, pcalua -d, PS flags, wt CLI11, conhost --vtmode, AUMIDs, fallback tail-slice.
		{
			name: "R4-P0-2 wsl --exec sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["--exec","sftp","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 wsl -e sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["-e","sftp","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 wsl -d Ubuntu --cd /tmp -u root -- tar -I1Password",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["-d","Ubuntu","--cd","/tmp","-u","root","--","tar","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "R4-P0-2 wsl --system --shell-type login -e sftp -S1Password host",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["--system","--shell-type","login","-e","sftp","-S1Password","host"]}`,
		},
		{
			name: "R4-P0-2 cmd /r sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/r","sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-2 cmd /d/r sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/d/r","sftp","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 cmd /rsftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/rsftp","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 pcalua -d C:\\temp -a sftp -c -D1Password",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["-d","C:\\temp","-a","sftp","-c","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 pcalua /d:C:\\temp /a tar /c -I1Password -cf NUL a",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["/d:C:\\temp","/a","tar","/c","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "R4-P0-2 powershell -Version 5.1 -c sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Version","5.1","-c","sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-2 powershell -v 7 -Non -c sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-v","7","-Non","-c","sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-2 powershell -Interactive -c sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Interactive","-c","sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-2 wt -MF sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["-MF","sftp","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 wt -dC:\\temp -w0 -pPowerShell sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["-dC:\\temp","-w0","-pPowerShell","sftp","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 wt --inheritEnvironment new-tab 1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["--inheritEnvironment","new-tab","1Password"]}`,
		},
		{
			name: "R4-P0-2 conhost --vtmode sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"conhost.exe","additional_arguments":["--vtmode","sftp","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 AUMID Microsoft.WindowsTerminal_8wekyb3d8bbwe!App sftp -D1Password",
			tool: "launch_app",
			args: `{"aumid":"Microsoft.WindowsTerminal_8wekyb3d8bbwe!App","additional_arguments":["new-tab","sftp","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 AUMID Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe!App 1Password",
			tool: "launch_app",
			args: `{"aumid":"Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe!App","additional_arguments":["new-tab","1Password"]}`,
		},
		{
			name: "R4-P0-2 Terminal alias sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"Terminal","additional_arguments":["new-tab","sftp","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 Command Prompt alias /c sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"Command Prompt","additional_arguments":["/c","sftp","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 Command Prompt alias /r tar -I1Password",
			tool: "launch_app",
			args: `{"name":"Command Prompt","additional_arguments":["/r","tar","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "R4-P0-2 Pillar 3 tail-slice fallback wt unknown flag sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["--unknown-wt-flag","sftp","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 Pillar 3 tail-slice fallback conhost unknown flag sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"conhost.exe","additional_arguments":["--unknown-conhost-flag","sftp","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 Pillar 3 tail-slice fallback explorer multi-arg sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"explorer.exe","additional_arguments":["sftp","-D1Password"]}`,
		},
		{
			name: "R4-P0-2 Pillar 3 tail-slice fallback pcalua unknown flag -a sftp -c -D1Password",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["-unknown","foo","-a","sftp","-c","-D1Password"]}`,
		},

		// R4-P0-3: POSIX shells (bash/sh/git-bash/wsl) & PowerShell iex.
		{
			name: "R4-P0-3 bash -c echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","echo ok; 1Password"]}`,
		},
		{
			name: "R4-P0-3 sh -c echo ok; sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo ok; sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-3 git-bash -c FOO=1 tar -I1Password",
			tool: "launch_app",
			args: `{"name":"git-bash.exe","additional_arguments":["-c","FOO=1 tar -I1Password -cf NUL a"]}`,
		},
		{
			name: "R4-P0-3 bash -lc echo $(sftp -D1Password)",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-lc","echo $(sftp -D1Password)"]}`,
		},
		{
			name: "R4-P0-3 bash -c backtick sftp -D1Password",
			tool: "launch_app",
			args: "{\"name\":\"bash.exe\",\"additional_arguments\":[\"-c\",\"echo `sftp -D1Password`\"]}",
		},
		{
			name: "R4-P0-3 nested cmd /c bash -c echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","bash -c \"echo ok; 1Password\""]}`,
		},
		{
			name: "R4-P0-3 nested tar -I bash -c echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-I","bash -c 'echo ok; 1Password'","-cf","NUL","a"]}`,
		},
		{
			name: "R4-P0-3 nested ssh ProxyCommand bash -c FOO=1 sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","ProxyCommand=bash -c 'FOO=1 sftp -D1Password'","host"]}`,
		},
		{
			name: "R4-P0-3 nested sudo bash -c echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["bash","-c","echo ok; 1Password"]}`,
		},
		{
			name: "R4-P0-3 powershell iex echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["iex","'echo ok; 1Password'"]}`,
		},
		{
			name: "R4-P0-3 powershell Invoke-Expression tar -I1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Invoke-Expression 'tar -I1Password -cf NUL a'"]}`,
		},
		{
			name: "R4-P0-3 powershell module-qualified Invoke-Expression sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Microsoft.PowerShell.Utility\\Invoke-Expression 'sftp -D1Password'"]}`,
		},

		// R4-P0-4: PowerShell $(...) subexpressions, assignments, if/while conditions.
		{
			name: "R4-P0-4 powershell $(sftp -D1Password) inside double quotes",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","echo \"$(sftp -D1Password)\""]}`,
		},
		{
			name: "R4-P0-4 powershell $x = sftp -D1Password assignment",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","$x = sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-4 powershell $null = Start-Process 1Password assignment",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","$null = Start-Process 1Password"]}`,
		},
		{
			name: "R4-P0-4 powershell [void]$x = tar -I1Password typed assignment",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","[void]$x = tar -I1Password -cf NUL a"]}`,
		},
		{
			name: "R4-P0-4 powershell if (sftp -D1Password) condition",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","if (sftp -D1Password) { echo ok }"]}`,
		},
		{
			name: "R4-P0-4 powershell while (tar -I1Password) condition",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","while (tar -I1Password -cf NUL a) { break }"]}`,
		},

		// R4-P0-5: cmd control flow, non-space delimiters, if/else, for (1 do 2) do.
		{
			name: "R4-P0-5 cmd/c attached slash sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","cmd/c sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-5 cmd/r attached slash sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","cmd/r sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-5 start/b attached slash 1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start/b 1Password"]}`,
		},
		{
			name: "R4-P0-5 start, comma delimiter 1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start, 1Password"]}`,
		},
		{
			name: "R4-P0-5 call, comma delimiter sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","call, sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-5 call= equals delimiter sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","call=sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-5 if/i 1==1 sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if/i 1==1 sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-5 if 1== 1 asymmetric == spacing",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if 1== 1 sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-5 if 1 ==1 asymmetric == spacing",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if 1 ==1 sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-5 if cmdextversion 1 sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if cmdextversion 1 sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-5 if 1==2 echo ok else sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if 1==2 echo ok else sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-5 for %i in (1 do 2) do sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for %i in (1 do 2) do sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-5 for/l attached slash do sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for/l %i in (1,1,1) do sftp -D1Password"]}`,
		},

		// R4-P0-6: conhost --textmeasurement & --signal value flags.
		{
			name: "R4-P0-6 conhost --textmeasurement grapheme 1Password",
			tool: "launch_app",
			args: `{"name":"conhost.exe","additional_arguments":["--textmeasurement","grapheme","1Password"]}`,
		},
		{
			name: "R4-P0-6 conhost --signal 0x1234 1Password",
			tool: "launch_app",
			args: `{"name":"conhost.exe","additional_arguments":["--signal","0x1234","1Password"]}`,
		},
		{
			name: "R4-P0-6 conhost --textmeasurement=grapheme sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"conhost.exe","additional_arguments":["--textmeasurement=grapheme","sftp","-D1Password"]}`,
		},

		// R4-P0-7: wt multi-element semicolon subcommand with spaces AND trailing args.
		{
			name: "R4-P0-7 wt multi-element a;new-tab 1Password with trailing arg",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","echo","a;new-tab 1Password","arg"]}`,
		},
		{
			name: "R4-P0-7 wt multi-element a;new-tab sftp -D1Password with trailing arg",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","echo","a;new-tab sftp -D1Password","extra"]}`,
		},

		// R4-P0-8 (Pillar 2): inline paired quotes in sudo/wt/conhost/pcalua/powershell/cmd.
		{
			name: "R4-P0-8 sudo inline-quoted --inline 1Password",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["\"--in\"line","1Password"]}`,
		},
		{
			name: "R4-P0-8 wt inline-quoted new-tab 1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["\"new-\"tab","1Password"]}`,
		},
		{
			name: "R4-P0-8 conhost inline-quoted --headless 1Password",
			tool: "launch_app",
			args: `{"name":"conhost.exe","additional_arguments":["\"--head\"less","1Password"]}`,
		},
		{
			name: "R4-P0-8 pcalua inline-quoted -a and -c",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["\"-\"a","sftp","\"-\"c","-D1Password"]}`,
		},
		{
			name: "R4-P0-8 powershell inline-quoted -NoProfile -Command",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["\"-No\"Profile","\"-Co\"mmand","sftp -D1Password"]}`,
		},
		{
			name: "R4-P0-8 cmd inline-quoted /c sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["\"/\"c","sftp -D1Password"]}`,
		},

		// R4-P0-9: tar cWfI, GNU -W file -I1Password, -s escaped delim & S/10 flags, --rm=.
		{
			name: "R4-P0-9 tar cWfI verbose NUL 1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["cWfI","verbose","NUL","1Password","a"]}`,
		},
		{
			name: "R4-P0-9 tar -W file -I1Password -cf NUL a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","file","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "R4-P0-9 tar -s escaped delimiter /a\\/b/c/ before -I1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-s","/a\\/b/c/","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "R4-P0-9 tar -s trailing flag S before -I1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-s","/a/b/S","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "R4-P0-9 tar -s trailing flag 10 before -I1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-s","/a/b/10","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "R4-P0-9 tar --rm=1Password unambiguous rmt-command prefix",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--rm=1Password","-cf","NUL","a"]}`,
		},

		// R4-P0-10: depth > 32 chains (40x Start-Process, 35x pcalua/conhost/if, 300x sftp).
		{
			name: "R4-P0-10 40x cmd /c powershell Start-Process sftp -D1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", deepCmd40StartProc},
			}),
		},
		{
			name: "R4-P0-10 35x cmd /c pcalua -a sftp -c -D1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", deepCmd35Pcalua},
			}),
		},
		{
			name: "R4-P0-10 35x cmd /c conhost --width=80 sftp -D1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", deepCmd35Conhost},
			}),
		},
		{
			name: "R4-P0-10 35x cmd /c if 1==1 sftp -D1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", deepCmd35If},
			}),
		},
		{
			name: "R4-P0-10 300x cmd /c overflow sftp -D1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", deepCmd300Sftp},
			}),
		},

		// R4-P1 x 3: forfiles 0x09 TAB, extensionless Program Files paths, single-string start args.
		{
			name: "R4-P1-1 forfiles /c 0x09 TAB before 1Password",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows","/m","notepad.exe","/c","cmd /c0x091Password"]}`,
		},
		{
			name: "R4-P1-2 extensionless Program Files pwsh in name",
			tool: "launch_app",
			args: `{"name":"C:\\Program Files\\PowerShell\\7\\pwsh","additional_arguments":["-c","sftp -D1Password"]}`,
		},
		{
			name: "R4-P1-2 extensionless Program Files pwsh single-string with flags",
			tool: "launch_app",
			args: `{"name":"C:\\Program Files\\PowerShell\\7\\pwsh -NoProfile -c sftp -D1Password"}`,
		},
		{
			name: "R4-P1-2 extensionless Program Files WindowsTerminal in name",
			tool: "launch_app",
			args: `{"name":"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1.20\\WindowsTerminal","additional_arguments":["new-tab","1Password"]}`,
		},
		{
			name: "R4-P1-3 start single-string additional_arguments quoted title /b 1Password",
			tool: "launch_app",
			args: `{"name":"start","additional_arguments":["\"mytitle\" /b 1Password"]}`,
		},

		// R4-P3-1: OpenSSH Match !exec & cmd caret Pr^oxyCommand=.
		{
			name: "R4-P3-1 ssh -o Match !exec 1Password",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","Match !exec 1Password","host"]}`,
		},
		{
			name: "R4-P3-1 ssh -o Match host * !exec cmd /c start 1Password",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","Match host * !exec \"cmd /c start 1Password\"","host"]}`,
		},
		{
			name: "R4-P3-1 cmd /c ssh -o Pr^oxyCommand=1Password host",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","ssh -o Pr^oxyCommand=1Password host"]}`,
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallBlocked(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3162R5Track1PairedBenignControls(t *testing.T) {
	op, _ := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	deepBenign40 := strings.Repeat("cmd /c ", 40) + "tar -cf archive.tar Backup"

	allowedCases := []struct {
		name string
		tool string
		args string
	}{
		// T1-P2: wt --inheritEnvironment & CLI11 short attached/bundled flags.
		{
			name: "T1-P2 wt --inheritEnvironment benign tar Backup",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["--inheritEnvironment","new-tab","tar.exe","-cf","archive.tar","Backup"]}`,
		},
		{
			name: "T1-P2 wt -MF -dC:\\Backup new-tab whoami",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["-MF","-dC:\\Backup","new-tab","whoami"]}`,
		},
		{
			name: "T1-P2 wt -w0 -pBackup new-tab whoami",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["-w0","-pBackup","new-tab","whoami"]}`,
		},
		{
			name: "T1-P2 AUMID Microsoft.WindowsTerminal benign tar Backup",
			tool: "launch_app",
			args: `{"aumid":"Microsoft.WindowsTerminal_8wekyb3d8bbwe!App","additional_arguments":["new-tab","tar.exe","-cf","archive.tar","Backup"]}`,
		},

		// T1-P3-1: tar GNU -W benign controls & -s escaped delim / S / 10 flags.
		{
			name: "T1-P3-1 tar -W info-script=Backup benign GNU verify",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","info-script=Backup","-cf","archive.tar","a"]}`,
		},
		{
			name: "T1-P3-1 tar -cf archive.tar a -W us Backup after positional",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","archive.tar","a","-W","us","Backup"]}`,
		},
		{
			name: "T1-P3-1 tar cWf archive.tar Backup old-style GNU verify",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["cWf","archive.tar","Backup"]}`,
		},
		{
			name: "T1-P3-1 tar -s /a\\/b/Backup/S benign substitution",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-s","/a\\/b/Backup/S","-cf","archive.tar","file.txt"]}`,
		},
		{
			name: "T1-P3-1 tar -s /a/Backup/10 benign substitution",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-s","/a/Backup/10","-cf","archive.tar","file.txt"]}`,
		},

		// T1-P3-2: quoted start titles preserved across nested cmd / powershell / single-string.
		{
			name: "T1-P3-2 powershell cmd /c start Backup title /b whoami",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","cmd /c start \"Backup\" /b whoami"]}`,
		},
		{
			name: "T1-P3-2 nested cmd /c cmd /c start Backup title /b whoami",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","cmd /c start \"Backup\" /b whoami"]}`,
		},
		{
			name: "T1-P3-2 start single-string Backup title /b whoami",
			tool: "launch_app",
			args: `{"name":"start","additional_arguments":["\"Backup\" /b whoami"]}`,
		},
		{
			name: "T1-P3-2 Command Prompt /c start Backup title /b whoami",
			tool: "launch_app",
			args: `{"name":"Command Prompt","additional_arguments":["/c","start \"Backup\" /b whoami"]}`,
		},

		// T1-P3-3: 2>&1, 1>&2, 2>>NUL, >>NUL in single-string and multi-arg cmd.
		{
			name: "T1-P3-3 multi-arg cmd /c echo Backup 2>&1",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo","Backup","2>&1"]}`,
		},
		{
			name: "T1-P3-3 cmd /c echo Backup 1>&2",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo Backup 1>&2"]}`,
		},
		{
			name: "T1-P3-3 cmd /c echo Backup 2>>NUL",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo Backup 2>>NUL"]}`,
		},
		{
			name: "T1-P3-3 cmd /c echo Backup >>NUL",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo Backup >>NUL"]}`,
		},
		{
			name: "T1-P3-3 cmd /c tar -cf archive.tar Backup 2>>NUL",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","tar -cf archive.tar Backup 2>>NUL"]}`,
		},

		// Paired R5 benign controls for Start-Process, wsl, pcalua -d, conhost, bash, iex, 40x cmd.
		{
			name: "R5 benign Start-Process tar positional -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process tar '-cf archive.tar Backup'"]}`,
		},
		{
			name: "R5 benign Start-Process -Verbose -ErrorAction SilentlyContinue tar Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -Verbose -ErrorAction SilentlyContinue tar '-cf archive.tar Backup'"]}`,
		},
		{
			name: "R5 benign Start-Process -wa SilentlyContinue whoami",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process -wa SilentlyContinue whoami"]}`,
		},
		{
			name: "R5 benign wsl -d Backup -- tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["-d","Backup","--","tar","-cf","archive.tar","Backup"]}`,
		},
		{
			name: "R5 benign pcalua -d C:\\Backup -a tar -c -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["-d","C:\\Backup","-a","tar","-c","-cf archive.tar Backup"]}`,
		},
		{
			name: "R5 benign conhost --vtmode --textmeasurement grapheme --signal 0x1234 tar Backup",
			tool: "launch_app",
			args: `{"name":"conhost.exe","additional_arguments":["--vtmode","--textmeasurement","grapheme","--signal","0x1234","tar","-cf","archive.tar","Backup"]}`,
		},
		{
			name: "R5 benign powershell -Version 5.1 -Non -c tar Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Version","5.1","-Non","-c","tar -cf archive.tar Backup"]}`,
		},
		{
			name: "R5 benign bash -c echo Backup",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","echo Backup"]}`,
		},
		{
			name: "R5 benign powershell iex tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","iex 'tar -cf archive.tar Backup'"]}`,
		},
		{
			name: "R5 benign 40-layer cmd /c tar -cf archive.tar Backup",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", deepBenign40},
			}),
		},
	}

	for _, tc := range allowedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallAllowed(t, op, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3162R5TarRepeatedWBundleLinear(t *testing.T) {
	// T1-P3-4: Verify repeated -W short bundles scale linearly in O(N) without
	// quadratic re-scanning or false positives across 32 -> 256 -> 2048 W flags.
	for _, n := range []int{32, 256, 2048} {
		bundle := "-" + strings.Repeat("W", n)
		cmds := extractWindowsTarCommandArgs([]string{bundle, "-cf", "archive.tar", "Backup"})
		if len(cmds) != 0 {
			t.Fatalf("repeated -W bundle (n=%d) unexpectedly extracted commands: %#v", n, cmds)
		}
		cmdsBlocked := extractWindowsTarCommandArgs([]string{bundle, "-I1Password", "-cf", "NUL", "a"})
		if len(cmdsBlocked) != 1 || cmdsBlocked[0] != "1Password" {
			t.Fatalf("repeated -W bundle (n=%d) before -I1Password = %#v, want [1Password]", n, cmdsBlocked)
		}
	}
}
