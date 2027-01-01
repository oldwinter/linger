package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestWindowsBlockedAppsIssue3162R8Track2AdversarialBypassesBlocked(t *testing.T) {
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
		// R7-P0-1: bsdtar -W <known-value-opt> followed by `-`-prefixed data value.
		{
			name: "R7-P0-1 tar -W exclude -- -W us=1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-f","NUL","-W","exclude","--","-W","us=1Password","a"]}`,
		},
		{
			name: "R7-P0-1 tar -W exclude -f -W us=1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-f","NUL","-W","exclude","-f","-W","us=1Password","a"]}`,
		},
		{
			name: "R7-P0-1 tar -W exclude -I -W us=1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-f","NUL","-W","exclude","-I","-W","us=1Password","a"]}`,
		},
		{
			name: "R7-P0-1 tar -W file -I -W us=1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-f","NUL","-W","file","-I","-W","us=1Password","a"]}`,
		},
		{
			name: "R7-P0-1 GNU tar -W file -I1Password -cf NUL a preserved",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","file","-I1Password","-cf","NUL","a"]}`,
		},

		// R7-P0-2: attached -W<opt>, 5-char files prefix, and bsdtar value options.
		{
			name: "R7-P0-2 tar -Wfile NUL -W us=1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-f","NUL","-Wfile","NUL","-W","us=1Password","a"]}`,
		},
		{
			name: "R7-P0-2 tar -cf NUL -Wfiles-from=list.txt -W us 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-Wfiles-from=list.txt","-W","us","1Password"]}`,
		},
		{
			name: "R7-P0-2 tar -cf NUL --files=list.txt -W us 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","--files=list.txt","-W","us","1Password"]}`,
		},
		{
			name: "R7-P0-2 tar -cf NUL --files list.txt -W us 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","--files","list.txt","-W","us","1Password"]}`,
		},
		{
			name: "R7-P0-2 tar -cf NUL -W files=list.txt -W us 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-W","files=list.txt","-W","us","1Password"]}`,
		},
		{
			name: "R7-P0-2 tar -cf NUL -W files list.txt -W us 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-W","files","list.txt","-W","us","1Password"]}`,
		},
		{
			name: "R7-P0-2 tar -W newer-mtime-than ref -W us=1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-f","NUL","-W","newer-mtime-than","ref","-W","us=1Password","a"]}`,
		},
		{
			name: "R7-P0-2 tar -W for ustar -W us=1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-f","NUL","-W","for","ustar","-W","us=1Password","a"]}`,
		},
		{
			name: "R7-P0-2 tar -W inc *.txt -W us=1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-f","NUL","-W","inc","*.txt","-W","us=1Password","a"]}`,
		},
		{
			name: "R7-P0-2 tar -W strip 1 -W us=1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-f","NUL","-W","strip","1","-W","us=1Password","a"]}`,
		},

		// R7-P0-3: internal quotes must never be misclassified as start window title.
		{
			name: "R7-P0-3 start /b C:\\\"Program Files\"\\1Password\\1Password.exe",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start /b C:\\\"Program Files\"\\1Password\\1Password.exe"]}`,
		},
		{
			name: "R7-P0-3 start /b 1Password\"\".exe",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start /b 1Password\"\".exe"]}`,
		},

		// R7-P0-4: attached in(/in,/in= and comma/equals-separated if.
		{
			name: "R7-P0-4 for %i in(1)do(sftp -D1Password)",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for %i in(1)do(sftp -D1Password)"]}`,
		},
		{
			name: "R7-P0-4 for %i in,(1)do,sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for %i in,(1)do,sftp -D1Password"]}`,
		},
		{
			name: "R7-P0-4 for %i in=(1)do=sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for %i in=(1)do=sftp -D1Password"]}`,
		},
		{
			name: "R7-P0-4 if,exist,NUL,sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if,exist,NUL,sftp -D1Password"]}`,
		},
		{
			name: "R7-P0-4 if=exist=NUL=sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if=exist=NUL=sftp -D1Password"]}`,
		},

		// R7-P0-5: HOME mutation via export -- / declare -x / printf -v & standalone $HOME.
		{
			name: "R7-P0-5 bash export -- HOME=-D1Password; sftp $HOME",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","export -- HOME=-D1Password; sftp $HOME"]}`,
		},
		{
			name: "R7-P0-5 wsl export -- HOME=-D1Password; sftp $HOME",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["export -- HOME=-D1Password; sftp $HOME"]}`,
		},
		{
			name: "R7-P0-5 bash declare -x HOME=-D1Password; sftp $HOME",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","declare -x HOME=-D1Password; sftp $HOME"]}`,
		},
		{
			name: "R7-P0-5 bash printf -v HOME %s -D1Password; sftp $HOME",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","printf -v HOME %s -D1Password; sftp $HOME"]}`,
		},
		{
			name: "R7-P0-5 wsl printf -v HOME %s -D1Password; sftp $HOME",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["printf -v HOME %s -D1Password; sftp $HOME"]}`,
		},
		{
			name: "R7-P0-5 bash standalone sftp $HOME fails closed",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","sftp $HOME"]}`,
		},

		// R7-P0-6: ${1:-} / ${A:-} / ${10}, single quote inside double quotes, { ...; } / (...) grouping.
		{
			name: "R7-P0-6 bash -c cmd.exe /c \"${1:-}\" _ 1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","cmd.exe /c \"${1:-}\"","_","1Password"]}`,
		},
		{
			name: "R7-P0-6 bash -c A=1Password; wt.exe \"${A:-}\"",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","A=1Password; wt.exe \"${A:-}\""]}`,
		},
		{
			name: "R7-P0-6 bash -c cmd.exe /c \"${10}\" _ a..i 1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","cmd.exe /c \"${10}\"","_","a","b","c","d","e","f","g","h","i","1Password"]}`,
		},
		{
			name: "R7-P0-6 bash -c cmd.exe /c \"echo ' & $1\" _ 1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","cmd.exe /c \"echo ' & $1\"","_","1Password"]}`,
		},
		{
			name: "R7-P0-6 bash -c X=-D1Password; { sftp $X; }",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","X=-D1Password; { sftp $X; }"]}`,
		},
		{
			name: "R7-P0-6 bash -c A=1Password; ($A)",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","A=1Password; ($A)"]}`,
		},
		{
			name: "R7-P0-6 bash -c A=1Password; { $A; }",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","A=1Password; { $A; }"]}`,
		},
		{
			name: "R7-P0-6 bash unresolved ${UNSET:-} in wt.exe fails closed",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","wt.exe \"${UNSET:-x}\""]}`,
		},

		// R7-P0-7: sh -c -- 'sftp -D1Password' and bash -c -l 'sftp -D1Password'.
		{
			name: "R7-P0-7 sh -c -- sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","--","sftp -D1Password"]}`,
		},
		{
			name: "R7-P0-7 bash -c -l sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","-l","sftp -D1Password"]}`,
		},

		// R7-P1-1: PowerShell -cwa ${args} & scoped $local:args.
		{
			name: "R7-P1-1 pwsh -cwa sftp ${args} -D1Password",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","sftp ${args}","-D1Password"]}`,
		},
		{
			name: "R7-P1-1 pwsh -cwa sftp $local:args -D1Password",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","sftp $local:args","-D1Password"]}`,
		},
		{
			name: "R7-P1-1 pwsh -cwa cmd /c ${args} 1Password",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","cmd /c ${args}","1Password"]}`,
		},
		{
			name: "R7-P1-1 pwsh -cwa cmd /c ${args} sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","cmd /c ${args}","sftp","-D1Password"]}`,
		},
		{
			name: "R7-P1-1 pwsh -cwa & ${args} 1Password",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","& ${args}","1Password"]}`,
		},
		{
			name: "R7-P1-1 pwsh -cwa unresolved ${args} without extra args fails closed",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","sftp ${args}"]}`,
		},

		// R7-P1-2: PowerShell assignment prefix before & $x & non-Start-Process dynamic calls.
		{
			name: "R7-P1-2 powershell $null = & $x -ArgumentList '-D1Password' -FilePath sftp",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","$x='Start-Process'; $null = & $x -ArgumentList '-D1Password' -FilePath sftp"]}`,
		},
		{
			name: "R7-P1-2 powershell $x='sftp'; & $x -D1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","$x='sftp'; & $x -D1Password"]}`,
		},
		{
			name: "R7-P1-2 powershell $x='tar'; & $x -cf NUL -I1Password a",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","$x='tar'; & $x -cf NUL -I1Password a"]}`,
		},
		{
			name: "R7-P1-2 run_script powershell $null = & $x",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"powershell.exe", additional_arguments:["-Command","$x='sftp'; $null = & $x -D1Password"]});`,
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

func TestWindowsBlockedAppsIssue3162R8Track1PreservedBenignControls(t *testing.T) {
	op, _ := newWin11Issue3162BackupFixture(t)

	allowedCases := []struct {
		name string
		tool string
		args string
	}{
		{
			name: "R8 benign tar -c -f archive.tar -W exclude Backup a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-f","archive.tar","-W","exclude","Backup","a"]}`,
		},
		{
			name: "R8 benign tar -cf archive.tar -W us Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","archive.tar","-W","us","Backup"]}`,
		},
		{
			name: "R8 benign tar -cWf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cWf","archive.tar","Backup"]}`,
		},
		{
			name: "R8 benign cmd /c start \"Backup\"",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"Backup\""]}`,
		},
		{
			name: "R8 benign cmd /c start \"Backup\" /b whoami",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"Backup\" /b whoami"]}`,
		},
		{
			name: "R8 benign sh -c echo $HOME Backup",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo $HOME Backup"]}`,
		},
		{
			name: "R8 benign sh -c tar -cf $HOME/out.tar Backup",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","tar -cf $HOME/out.tar Backup"]}`,
		},
		{
			name: "R8 benign bash -c -- tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","--","tar -cf archive.tar Backup"]}`,
		},
		{
			name: "R8 benign bash -c -l echo $HOME Backup",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","-l","echo $HOME Backup"]}`,
		},
		{
			name: "R8 benign powershell static & 'tar' -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","& 'tar' -cf archive.tar Backup"]}`,
		},
		{
			name: "R8 benign powershell $null = tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","$null = tar -cf archive.tar Backup"]}`,
		},
		{
			name: "R8 benign pwsh -cwa tar -cf archive.tar ${args} Backup",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","tar -cf archive.tar ${args}","Backup"]}`,
		},
		{
			name: "R8 benign pwsh -cwa tar -cf archive.tar $local:args Backup",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","tar -cf archive.tar $local:args","Backup"]}`,
		},
	}

	for _, tc := range allowedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallAllowed(t, op, tc.tool, tc.args)
		})
	}
}
