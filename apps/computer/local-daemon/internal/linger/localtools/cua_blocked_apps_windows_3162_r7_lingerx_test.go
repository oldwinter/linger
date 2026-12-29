package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestWindowsBlockedAppsIssue3162R7Track2AdversarialBypassesBlocked(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	buildRepeatedTarArgs := func(prefix []string, n int, suffix []string) []string {
		args := make([]string, 0, len(prefix)+n+len(suffix))
		args = append(args, prefix...)
		for i := 0; i < n; i++ {
			args = append(args, "tar")
		}
		args = append(args, suffix...)
		return args
	}

	buildInterleavedStartArgs := func(n int) []string {
		args := make([]string, 0, 1+2*n)
		args = append(args, "labels.vbs")
		for i := 0; i < n; i++ {
			args = append(args, "start", "x")
		}
		return args
	}

	blockedCases := []struct {
		name string
		tool string
		args string
	}{
		// R6-P0-1: bsdtar -W <value-opt> <val> must not pollute sawPositional.
		{
			name: "R6-P0-1 tar -c -W file NUL -W us=1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-W","file","NUL","-W","us=1Password","a"]}`,
		},
		{
			name: "R6-P0-1 tar -cW file NUL -W us=1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cW","file","NUL","-W","us=1Password","a"]}`,
		},
		{
			name: "R6-P0-1 tar -W directory . -W us=1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","directory",".","-W","us=1Password","a"]}`,
		},
		{
			name: "R6-P0-1 tar -c -W dir . -W us=1Password a (bsdtar prefix)",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-W","dir",".","-W","us=1Password","a"]}`,
		},
		{
			name: "R6-P0-1 tar -W options gzip -W us=1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","options","gzip","-W","us=1Password","a"]}`,
		},
		{
			name: "R6-P0-1 tar -W file -I1Password -cf NUL a preserved",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","file","-I1Password","-cf","NUL","a"]}`,
		},

		// R6-P0-2: bsdtar -T/--files-from/-W files-from=/@archive bypass of GNU -W exemption.
		{
			name: "R6-P0-2 tar -cf NUL -T list.txt -W us 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-T","list.txt","-W","us","1Password"]}`,
		},
		{
			name: "R6-P0-2 tar -cf NUL --files-from list.txt -W us 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","--files-from","list.txt","-W","us","1Password"]}`,
		},
		{
			name: "R6-P0-2 tar -cf NUL --files-from=list.txt -W us 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","--files-from=list.txt","-W","us","1Password"]}`,
		},
		{
			name: "R6-P0-2 tar -cf NUL -W files-from=list.txt -W us 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-W","files-from=list.txt","-W","us","1Password"]}`,
		},
		{
			name: "R6-P0-2 tar -cf NUL -W files-from list.txt -W us 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-W","files-from","list.txt","-W","us","1Password"]}`,
		},
		{
			name: "R6-P0-2 tar -cf NUL @archive -W us 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","@archive","-W","us","1Password"]}`,
		},

		// R6-P0-3: Pillar 3 64-step budget exhaustion fail-closed & cmd /c skip guard.
		{
			name: "R6-P0-3 pcwrun cmd /c echo 65x tar & sftp -D1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "pcwrun.exe",
				"additional_arguments": buildRepeatedTarArgs([]string{"cmd", "/c", "echo"}, 65, []string{"&", "sftp", "-D1Password"}),
			}),
		},
		{
			name: "R6-P0-3 scriptrunner -appvscript 65x tar sftp -D1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "scriptrunner.exe",
				"additional_arguments": buildRepeatedTarArgs([]string{"-appvscript", "noop"}, 65, []string{"sftp", "-D1Password"}),
			}),
		},
		{
			name: "R6-P0-3 cscript labels.vbs 70x interleaved start x fails closed",
			tool: "launch_app",
			args: mustMarshal(map[string]any{
				"name":                 "cscript.exe",
				"additional_arguments": buildInterleavedStartArgs(70),
			}),
		},

		// R6-P0-4: POSIX $1 positional args, VAR=VAL assignments, and $HOME in command slots.
		{
			name: "R6-P0-4 bash -c ssh -o $1 host _ ProxyCommand=1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","ssh -o \"$1\" host","_","ProxyCommand=1Password"]}`,
		},
		{
			name: "R6-P0-4 sh -c ssh -o $1 host _ ProxyCommand=1Password",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","ssh -o \"$1\" host","_","ProxyCommand=1Password"]}`,
		},
		{
			name: "R6-P0-4 git-bash -c ssh -o $1 host _ ProxyCommand=1Password",
			tool: "launch_app",
			args: `{"name":"git-bash.exe","additional_arguments":["-c","ssh -o \"$1\" host","_","ProxyCommand=1Password"]}`,
		},
		{
			name: "R6-P0-4 bash -c tar -cf NUL -W $1 a _ us=1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","tar -cf NUL -W \"$1\" a","_","us=1Password"]}`,
		},
		{
			name: "R6-P0-4 bash -c A=1Password.exe; \"$A\"",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","A=\"C:/Program Files/1Password/1Password.exe\"; \"$A\""]}`,
		},
		{
			name: "R6-P0-4 bash -c X=-D1Password; sftp $X",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","X=-D1Password; sftp $X"]}`,
		},
		{
			name: "R6-P0-4 wsl X=-D1Password; sftp $X",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["X=-D1Password; sftp $X"]}`,
		},
		{
			name: "R6-P0-4 bash unresolved $1 in ssh -o fails closed",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","ssh -o \"$1\" host"]}`,
		},
		{
			name: "R6-P0-4 bash $HOME in tar -I command slot fails closed",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","tar -I $HOME -cf NUL a"]}`,
		},
		{
			name: "R6-P0-4 bash $HOME in ssh ProxyCommand fails closed",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","ssh -o ProxyCommand=$HOME host"]}`,
		},

		// R6-P0-5: Unlisted PowerShell 5.1/7 startup flags & PowerShell fallback dialect.
		{
			name: "R6-P0-5 powershell -m -Command echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-m","-Command","echo ok; 1Password"]}`,
		},
		{
			name: "R6-P0-5 powershell -s -Command echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-s","-Command","echo ok; 1Password"]}`,
		},
		{
			name: "R6-P0-5 powershell -o Text -Command echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-o","Text","-Command","echo ok; 1Password"]}`,
		},
		{
			name: "R6-P0-5 pwsh -NoProfileLoadTime -Command echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-NoProfileLoadTime","-Command","echo ok; 1Password"]}`,
		},
		{
			name: "R6-P0-5 powershell unknown flag still uses PowerShell dialect for semicolon",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-UnknownFutureFlag","-Command","echo ok; 1Password"]}`,
		},

		// R6-P0-6: unwrapWindowsStartTarget must never drop unquoted 1Password.exe as title.
		{
			name: "R6-P0-6 cmd /c start 1Password tar",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start 1Password tar"]}`,
		},
		{
			name: "R6-P0-6 start 1Password.exe sftp",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start 1Password.exe sftp"]}`,
		},
		{
			name: "R6-P0-6 start 1Password.exe ssh",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start 1Password.exe ssh"]}`,
		},
		{
			name: "R6-P0-6 start 1Password.exe wt",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start 1Password.exe wt"]}`,
		},
		{
			name: "R6-P0-6 start /b 1Password.exe tar",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start /b 1Password.exe tar"]}`,
		},

		// R6-P0-7: cmd /c Rule 2 quote parity flip exposing & command separator.
		{
			name: "R6-P0-7 cmd /c Rule 2 parity flip tar & 1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"tar\" \"-cf\" \"NUL\" \"& 1Password\""]}`,
		},
		{
			name: "R6-P0-7 cmd /c Rule 2 parity flip tar & 1Password trailing x",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"tar\" \"-cf\" \"NUL\" \"& 1Password \"x"]}`,
		},
		{
			name: "R6-P0-7 cmd /c Rule 2 parity flip tar & sftp -D1Password trailing x",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"tar\" \"-cf\" \"NUL\" \"& sftp -D1Password \"x"]}`,
		},
		{
			name: "R6-P0-7 cmd /c Rule 2 parity flip ssh host & 1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"ssh\" \"host\" \"& 1Password\""]}`,
		},

		// R6-P0-8: cmd attached )do( / )do, and if 1==1=sftp.
		{
			name: "R6-P0-8 cmd for %i in (1)do(sftp -D1Password)",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for %i in (1)do(sftp -D1Password)"]}`,
		},
		{
			name: "R6-P0-8 cmd for %i in (1)do,sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for %i in (1)do,sftp -D1Password"]}`,
		},
		{
			name: "R6-P0-8 cmd if 1==1=sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if 1==1=sftp -D1Password"]}`,
		},

		// R6-P1-1: Quoted extensionless space-containing single-string name.
		{
			name: "R6-P1-1 quoted Program Files pwsh sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"\"C:\\Program Files\\PowerShell\\7\\pwsh\" sftp -D1Password"}`,
		},
		{
			name: "R6-P1-1 quoted Program Files wt new-tab sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"\"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1.0\\wt\" new-tab sftp -D1Password"}`,
		},

		// R6-P1-2: PowerShell 7.4+ -cwa negative index $args[-1] & unresolved $args[...].
		{
			name: "R6-P1-2 pwsh -cwa sftp $args[-1] -D1Password",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","sftp $args[-1]","-D1Password"]}`,
		},
		{
			name: "R6-P1-2 pwsh -cwa sftp $($args[-1]) -D1Password",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","sftp $($args[-1])","-D1Password"]}`,
		},
		{
			name: "R6-P1-2 pwsh -cwa sftp $args[0+0] -D1Password",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","sftp $args[0+0]","-D1Password"]}`,
		},

		// R6-P1-3: Unparenthesized PowerShell dynamic call & $x / . $x.
		{
			name: "R6-P1-3 powershell & $x -ArgumentList '-D1Password' -FilePath sftp",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","& $x -ArgumentList '-D1Password' -FilePath sftp"]}`,
		},
		{
			name: "R6-P1-3 powershell . $x -ArgumentList '-D1Password' -FilePath sftp",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command",". $x -ArgumentList '-D1Password' -FilePath sftp"]}`,
		},

		// R6-P2-1: wt fallback branch splitting unescaped ; inside quotes.
		{
			name: "R6-P2-1 cmd /c wt --unknown new-tab echo \"a;new-tab sftp\" -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","wt --unknown new-tab echo \"a;new-tab sftp\" -D1Password"]}`,
		},
		{
			name: "R6-P2-1 run_script wt --unknown new-tab echo \"a;new-tab sftp\" -D1Password",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"cmd.exe", additional_arguments:["/c","wt --unknown new-tab echo \"a;new-tab sftp\" -D1Password"]});`,
			}),
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallBlocked(t, op, store, tc.tool, tc.args)
			if tc.tool != "launch_app" {
				return
			}
			var payload map[string]any
			if err := json.Unmarshal([]byte(tc.args), &payload); err != nil {
				t.Fatalf("unmarshal %s: %v", tc.args, err)
			}
			driverCalls := 0
			session := newMockWindowsCuaSession(t, func(string, map[string]any) map[string]any {
				driverCalls++
				return map[string]any{"structuredContent": map[string]any{"pid": 9999}}
			})
			session.op = op
			if _, err := session.callWindowsLaunchApp(context.Background(), payload); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
				t.Fatalf("callWindowsLaunchApp(%s) expected %s, got %v", tc.args, permission.CodeCuaAppBlockedByUser, err)
			}
			if driverCalls != 0 {
				t.Fatalf("callWindowsLaunchApp(%s) invoked driver %d times, want 0", tc.args, driverCalls)
			}
		})
	}
}

func TestWindowsBlockedAppsIssue3162R7Track1PreservedBenignControls(t *testing.T) {
	op, _ := newWin11Issue3162BackupFixture(t)

	allowedCases := []struct {
		name string
		tool string
		args string
	}{
		{
			name: "R7 benign tar -cf archive.tar -W us Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","archive.tar","-W","us","Backup"]}`,
		},
		{
			name: "R7 benign tar -W file archive.tar -c Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","file","archive.tar","-c","Backup"]}`,
		},
		{
			name: "R7 benign tar -W directory . -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","directory",".","-cf","archive.tar","Backup"]}`,
		},
		{
			name: "R7 benign tar -W options gzip -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","options","gzip","-cf","archive.tar","Backup"]}`,
		},
		{
			name: "R7 benign tar -I UNC C$ share safe tool",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-I","\\\\server\\C$\\tools\\zstd.exe","-cf","archive.tar","Backup"]}`,
		},
		{
			name: "R7 benign sh -c echo $HOME Backup",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo $HOME Backup"]}`,
		},
		{
			name: "R7 benign sh -c tar -cf $HOME/out.tar Backup",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","tar -cf $HOME/out.tar Backup"]}`,
		},
		{
			name: "R7 benign powershell -m -Command tar Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-m","-Command","tar -cf archive.tar Backup"]}`,
		},
		{
			name: "R7 benign powershell -s -o Text -Command tar Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-s","-o","Text","-Command","tar -cf archive.tar Backup"]}`,
		},
		{
			name: "R7 benign pwsh -NoProfileLoadTime -Command tar Backup",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-NoProfileLoadTime","-Command","tar -cf archive.tar Backup"]}`,
		},
		{
			name: "R7 benign cmd /c start \"Backup\"",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"Backup\""]}`,
		},
		{
			name: "R7 benign cmd /c start \"Backup\" /b whoami",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"Backup\" /b whoami"]}`,
		},
		{
			name: "R7 benign cmd /c start \"Backup\" tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"Backup\" tar -cf archive.tar Backup"]}`,
		},
		{
			name: "R7 benign cmd /c separate quoted tokens echo tag=Backup foo",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"echo\" \"tag=Backup\" foo"]}`,
		},
		{
			name: "R7 benign cmd /c separate quoted tokens echo tag=Backup > NUL",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"echo\" \"tag=Backup\" > NUL"]}`,
		},
		{
			name: "R7 benign quoted Program Files pwsh tar Backup",
			tool: "launch_app",
			args: `{"name":"\"C:\\Program Files\\PowerShell\\7\\pwsh\" tar -cf archive.tar Backup"}`,
		},
		{
			name: "R7 benign pwsh -cwa tar -cf archive.tar $args[-1] Backup",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","tar -cf archive.tar $args[-1]","Backup"]}`,
		},
	}

	for _, tc := range allowedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallAllowed(t, op, tc.tool, tc.args)
		})
	}
}
