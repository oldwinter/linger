package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func newWin11Issue3162BackupFixture(t *testing.T) (*operation, *permission.CuaBlockedAppsStore) {
	t.Helper()
	return newWin11BypassTestFixture(t, permission.CuaBlockedAppEntry{
		ID:        "win-backup",
		Label:     "Backup",
		MatchKind: permission.CuaMatchKindProcessName,
		Pattern:   "Backup.exe",
		Source:    permission.CuaBlockedSourceCustom,
	})
}

func assertWindowsCallAllowed(t *testing.T, op *operation, tool, rawArgs string) {
	t.Helper()
	if err := op.checkBlockedComputerCall(context.Background(), tool, json.RawMessage(rawArgs)); err != nil {
		t.Fatalf("allowed call %s(%s) falsely blocked: %v", tool, rawArgs, err)
	}
}

func TestWindowsBlockedAppsIssue3162R2AuditorReprosAllInvocationForms(t *testing.T) {
	op, _ := newWin11Issue3162BackupFixture(t)

	// Repros 1, 2, 3, and 6 tested across all 4 invocation forms:
	// launch_app (argv & single string), run_script (ui.launchApp & shell),
	// cmd /c (argv & single string), and powershell -Command.
	multiFormRepros := []struct {
		name string
		exe  string
		argv []string
		line string
	}{
		{
			name: "P2-1 tar positional archive member Backup",
			exe:  "tar.exe",
			argv: []string{"-cf", "archive.tar", "Backup"},
			line: `tar -cf archive.tar Backup`,
		},
		{
			name: "P2-1 ssh -F Backup config file",
			exe:  "ssh.exe",
			argv: []string{"-F", "Backup", "host"},
			line: `ssh -F Backup host`,
		},
		{
			name: "P2-1 sudo -D chdir C:\\Backup whoami",
			exe:  "sudo.exe",
			argv: []string{"-D", `C:\Backup`, "whoami"},
			line: `sudo -D C:\Backup whoami`,
		},
		{
			name: "P3 tar past -- literal -IBackup",
			exe:  "tar.exe",
			argv: []string{"-cf", "archive.tar", "--", "-IBackup"},
			line: `tar -cf archive.tar -- -IBackup`,
		},
	}

	for _, tc := range multiFormRepros {
		t.Run(tc.name, func(t *testing.T) {
			launchArgv, err := json.Marshal(map[string]any{
				"name":                 tc.exe,
				"additional_arguments": tc.argv,
			})
			if err != nil {
				t.Fatalf("marshal launchArgv: %v", err)
			}
			assertWindowsCallAllowed(t, op, "launch_app", string(launchArgv))

			launchSingle, err := json.Marshal(map[string]any{"name": tc.line})
			if err != nil {
				t.Fatalf("marshal launchSingle: %v", err)
			}
			assertWindowsCallAllowed(t, op, "launch_app", string(launchSingle))

			argvJSON, err := json.Marshal(tc.argv)
			if err != nil {
				t.Fatalf("marshal argv: %v", err)
			}
			exeJSON, err := json.Marshal(tc.exe)
			if err != nil {
				t.Fatalf("marshal exe: %v", err)
			}
			runLaunchScript, err := json.Marshal(map[string]any{
				"script": `ui.launchApp(` + string(exeJSON) + `, ` + string(argvJSON) + `);`,
			})
			if err != nil {
				t.Fatalf("marshal runLaunchScript: %v", err)
			}
			assertWindowsCallAllowed(t, op, "run_script", string(runLaunchScript))

			lineJSON, err := json.Marshal(tc.line)
			if err != nil {
				t.Fatalf("marshal line: %v", err)
			}
			runShellScript, err := json.Marshal(map[string]any{
				"script": `cua.call("shell", { command: ` + string(lineJSON) + ` });`,
			})
			if err != nil {
				t.Fatalf("marshal runShellScript: %v", err)
			}
			assertWindowsCallAllowed(t, op, "run_script", string(runShellScript))

			cmdSingle, err := json.Marshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": []string{"/c", tc.line},
			})
			if err != nil {
				t.Fatalf("marshal cmdSingle: %v", err)
			}
			assertWindowsCallAllowed(t, op, "launch_app", string(cmdSingle))

			cmdSplitArgs := append([]string{"/c", tc.exe}, tc.argv...)
			cmdSplit, err := json.Marshal(map[string]any{
				"name":                 "cmd.exe",
				"additional_arguments": cmdSplitArgs,
			})
			if err != nil {
				t.Fatalf("marshal cmdSplit: %v", err)
			}
			assertWindowsCallAllowed(t, op, "launch_app", string(cmdSplit))

			psCmd, err := json.Marshal(map[string]any{
				"name":                 "powershell.exe",
				"additional_arguments": []string{"-NoProfile", "-Command", tc.line},
			})
			if err != nil {
				t.Fatalf("marshal psCmd: %v", err)
			}
			assertWindowsCallAllowed(t, op, "launch_app", string(psCmd))
		})
	}

	// Repros 4 and 5 across cmd /c, single string, run_script, and shell.
	shellEchoRepros := []struct {
		name string
		tool string
		args string
	}{
		{
			name: "P2-2 cmd /c echo quoted tag=Backup single arg",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo \"tag=Backup\""]}`,
		},
		{
			name: "P2-2 cmd /c echo quoted tag=Backup split args",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo","\"tag=Backup\""]}`,
		},
		{
			name: "P2-2 cmd /c echo quoted tag=Backup single command string",
			tool: "launch_app",
			args: `{"name":"cmd.exe /c echo \"tag=Backup\""}`,
		},
		{
			name: "P2-2 run_script shell echo quoted tag=Backup",
			tool: "run_script",
			args: `{"script":"cua.call(\"shell\", { command: \"echo \\\"tag=Backup\\\"\" });"}`,
		},
		{
			name: "P2-2 run_script ui.launchApp cmd /c echo quoted tag=Backup",
			tool: "run_script",
			args: `{"script":"ui.launchApp(\"cmd.exe\", [\"/c\", \"echo \\\"tag=Backup\\\"\"]);"}`,
		},
		{
			name: "P3 cmd /c echo tar -IBackup single arg",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo tar -IBackup"]}`,
		},
		{
			name: "P3 cmd /c echo tar -IBackup split args",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo","tar","-IBackup"]}`,
		},
		{
			name: "P3 cmd /c echo tar -IBackup single command string",
			tool: "launch_app",
			args: `{"name":"cmd.exe /c echo tar -IBackup"}`,
		},
		{
			name: "P3 run_script shell echo tar -IBackup",
			tool: "run_script",
			args: `{"script":"cua.call(\"shell\", { command: \"echo tar -IBackup\" });"}`,
		},
	}

	for _, tc := range shellEchoRepros {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallAllowed(t, op, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3162R2BroadBenignMatrix(t *testing.T) {
	op, _ := newWin11Issue3162BackupFixture(t)

	benignCases := []struct {
		name string
		tool string
		args string
	}{
		// tar benign data options and past-separator args.
		{
			name: "tar -C C:\\Backup -cf out.tar a.txt",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-C","C:\\Backup","-cf","out.tar","a.txt"]}`,
		},
		{
			name: "tar -cf a.tar -- --use-compress-program=Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","a.tar","--","--use-compress-program=Backup"]}`,
		},
		{
			name: "tar -f -IBackup archive filename",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-f","-IBackup","a.txt"]}`,
		},
		{
			name: "tar old-style cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["cf","archive.tar","Backup"]}`,
		},
		// ssh benign flags, non-exec -o directives, and destination operand.
		{
			name: "ssh -i Backup host",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-i","Backup","host"]}`,
		},
		{
			name: "ssh -l Backup host",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-l","Backup","host"]}`,
		},
		{
			name: "ssh -J Backup host",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-J","Backup","host"]}`,
		},
		{
			name: "ssh -o User=Backup host",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","User=Backup","host"]}`,
		},
		{
			name: "ssh -o IdentityFile=Backup host",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","IdentityFile=Backup","host"]}`,
		},
		{
			name: "ssh -S Backup host (ControlPath)",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-S","Backup","host"]}`,
		},
		{
			name: "ssh -D Backup host (dynamic forward)",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-D","Backup","host"]}`,
		},
		{
			name: "ssh Backup destination hostname",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["Backup"]}`,
		},
		{
			name: "ssh -- -oProxyCommand=Backup",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["--","-oProxyCommand=Backup"]}`,
		},
		{
			name: "ssh ProxyCommand benign nc",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","ProxyCommand=nc %h %p","host"]}`,
		},
		{
			name: "ssh ProxyCommand benign nested ssh -W",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","ProxyCommand=ssh -W %h:%p bastion","host"]}`,
		},
		// sftp benign flags, non-exec -o directives, and past --.
		{
			name: "sftp -b Backup host",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["-b","Backup","host"]}`,
		},
		{
			name: "sftp -F Backup host",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["-F","Backup","host"]}`,
		},
		{
			name: "sftp -o User=Backup host",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["-o","User=Backup","host"]}`,
		},
		{
			name: "sftp -- -SBackup",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["--","-SBackup"]}`,
		},
		{
			name: "sftp Backup positional host",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["Backup"]}`,
		},
		// scp benign positional paths, data flags, non-exec -o, and past --.
		{
			name: "scp Backup host:/tmp",
			tool: "launch_app",
			args: `{"name":"scp.exe","additional_arguments":["Backup","host:/tmp"]}`,
		},
		{
			name: "scp -F Backup a.txt host:/tmp",
			tool: "launch_app",
			args: `{"name":"scp.exe","additional_arguments":["-F","Backup","a.txt","host:/tmp"]}`,
		},
		{
			name: "scp -o User=Backup a.txt host:/tmp",
			tool: "launch_app",
			args: `{"name":"scp.exe","additional_arguments":["-o","User=Backup","a.txt","host:/tmp"]}`,
		},
		{
			name: "scp -- -SBackup host:/tmp",
			tool: "launch_app",
			args: `{"name":"scp.exe","additional_arguments":["--","-SBackup","host:/tmp"]}`,
		},
		// sudo benign flags, chdir, non-indirect command args, and config subcommand.
		{
			name: "sudo --chdir C:\\Backup whoami",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["--chdir","C:\\Backup","whoami"]}`,
		},
		{
			name: "sudo --chdir=C:\\Backup whoami",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["--chdir=C:\\Backup","whoami"]}`,
		},
		{
			name: "sudo -DC:\\Backup whoami",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["-DC:\\Backup","whoami"]}`,
		},
		{
			name: "sudo -D C:\\Backup -- whoami Backup",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["-D","C:\\Backup","--","whoami","Backup"]}`,
		},
		{
			name: "sudo whoami Backup",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["whoami","Backup"]}`,
		},
		{
			name: "sudo -u Backup whoami",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["-u","Backup","whoami"]}`,
		},
		{
			name: "sudo config --enable normal",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["config","--enable","normal"]}`,
		},
		// Non-executable position echo / Write-Output / findstr.
		{
			name: "cmd /c echo quoted ProxyCommand=Backup",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo \"ProxyCommand=Backup\""]}`,
		},
		{
			name: "cmd /c echo ssh -oProxyCommand=Backup host",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo ssh -oProxyCommand=Backup host"]}`,
		},
		{
			name: "cmd /c echo sftp -SBackup host",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo sftp -SBackup host"]}`,
		},
		{
			name: "cmd /c findstr tar -IBackup notes.txt",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","findstr tar -IBackup notes.txt"]}`,
		},
		{
			name: "powershell -Command Write-Output single-quoted tag=Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Write-Output 'tag=Backup'"]}`,
		},
		{
			name: "run_script shell powershell Write-Output tag=Backup",
			tool: "run_script",
			args: `{"script":"cua.call(\"shell\", { command: \"powershell -Command \\\"Write-Output 'tag=Backup'\\\"\" });"}`,
		},
		{
			name: "run_script shell Write-Output tag=Backup direct",
			tool: "run_script",
			args: `{"script":"cua.call(\"shell\", { command: \"Write-Output 'tag=Backup'\" });"}`,
		},
	}

	for _, tc := range benignCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallAllowed(t, op, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3162R2PairedMaliciousControls(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	maliciousCases := []struct {
		name string
		tool string
		args string
	}{
		// Command separators activating executable position after echo.
		{
			name: "cmd /c echo ok && tar -I1Password -cf a.tar b",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo ok && tar -I1Password -cf a.tar b"]}`,
		},
		{
			name: "cmd /c echo ok && tar -I1Password split args",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo","ok","&&","tar","-I1Password","-cf","a.tar","b"]}`,
		},
		{
			name: "cmd /c echo ok && ssh -o ProxyCommand=1Password host",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo ok && ssh -o \"ProxyCommand=1Password\" host"]}`,
		},
		{
			name: "cmd /c echo tag=Backup && 1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo \"tag=Backup\" && 1Password"]}`,
		},
		{
			name: "cmd /c echo single-quote does not shield & 1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo 'a&1Password'"]}`,
		},
		{
			name: "cmd /c echo double-quoted ampersand fails closed",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo \"a&1Password\""]}`,
		},
		{
			name: "cmd /c echo 1Password piped to cmd fails closed",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo 1Password | cmd"]}`,
		},
		{
			name: "powershell Write-Output piped to iex fails closed",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Write-Output 'Start-Process 1Password' | iex"]}`,
		},
		{
			name: "powershell Write-Output double-quoted subexpression fails closed",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Write-Output \"$(Start-Process 1Password)\""]}`,
		},
		{
			name: "powershell Write-Output chained with Start-Process 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Write-Output 'tag=Backup'; Start-Process 1Password"]}`,
		},
		{
			name: "powershell -Command tar -I1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","tar.exe -cf NUL -I1Password C:\\Windows\\win.ini"]}`,
		},
		{
			name: "powershell call operator & tar -I1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","& tar.exe -cf NUL -I1Password C:\\Windows\\win.ini"]}`,
		},
		// Outer-quoted cmd /c and real wrappers (start, conhost, wt).
		{
			name: "cmd /c outer-quoted tar -I1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"tar.exe -cf NUL -I1Password C:\\Windows\\win.ini\""]}`,
		},
		{
			name: "cmd /c double-outer-quoted full tar.exe -I1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"\"C:\\Windows\\System32\\tar.exe\" -cf NUL -I1Password C:\\Windows\\win.ini\""]}`,
		},
		{
			name: "cmd /c start empty title tar -I1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"\" tar.exe -cf NUL -I1Password C:\\Windows\\win.ini"]}`,
		},
		{
			name: "conhost --headless tar -I1Password",
			tool: "launch_app",
			args: `{"name":"conhost.exe","additional_arguments":["--headless","tar.exe","-cf","NUL","-I1Password","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "wt sftp -S1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["sftp.exe","-S1Password","127.0.0.1"]}`,
		},
		// sudo target command variants.
		{
			name: "sudo -D C:\\safe 1Password",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["-D","C:\\safe","1Password"]}`,
		},
		{
			name: "sudo -- 1Password",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["--","1Password"]}`,
		},
		{
			name: "sudo -D C:\\safe cmd /c 1Password",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["-D","C:\\safe","cmd","/c","1Password"]}`,
		},
		{
			name: "sudo -D C:\\safe tar -I 1Password",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["-D","C:\\safe","tar","-I","1Password","-cf","a.tar","b"]}`,
		},
		// Additional tar / OpenSSH command-bearing flags and paths with spaces.
		{
			name: "tar --checkpoint-action=exec=1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","a.tar","--checkpoint-action=exec=1Password","b"]}`,
		},
		{
			name: "tar --to-command=1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-xf","a.tar","--to-command=1Password"]}`,
		},
		{
			name: "tar bundled -cI separated 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cI","1Password","-f","a.tar","b"]}`,
		},
		{
			name: "tar --use-compress-program chained cmd && 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","--use-compress-program=cmd /c echo ok && 1Password","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "ssh -o Match exec 1Password",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","Match exec 1Password","host"]}`,
		},
		{
			name: "ssh -o=ProxyCommand=1Password",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o=ProxyCommand=1Password","host"]}`,
		},
		{
			name: "ssh double-nested ProxyCommand",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","ProxyCommand=ssh -o ProxyCommand=1Password bastion","host"]}`,
		},
		{
			name: "ssh path with spaces Program Files OpenSSH",
			tool: "launch_app",
			args: `{"path":"C:\\Program Files\\OpenSSH\\ssh.exe","additional_arguments":["-o","ProxyCommand=1Password","host"]}`,
		},
		{
			name: "sftp -S=1Password",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["-S=1Password","host"]}`,
		},
		{
			name: "sftp -D=1Password",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["-D=1Password"]}`,
		},
		{
			name: "scp -S=1Password",
			tool: "launch_app",
			args: `{"name":"scp.exe","additional_arguments":["-S=1Password","a","b"]}`,
		},
		{
			name: "scp -D=1Password",
			tool: "launch_app",
			args: `{"name":"scp.exe","additional_arguments":["-D=1Password","a","b"]}`,
		},
		{
			name: "benign tar chained with blocked 1Password in shell",
			tool: "run_script",
			args: `{"script":"cua.call(\"shell\", { command: \"tar -cf archive.tar Backup && 1Password\" });"}`,
		},
		{
			name: "run_script shell echo ok && tar -I1Password",
			tool: "run_script",
			args: `{"script":"cua.call(\"shell\", { command: \"echo ok && tar -I1Password -cf a.tar b\" });"}`,
		},
	}

	for _, tc := range maliciousCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallBlocked(t, op, store, tc.tool, tc.args)
		})
	}

	t.Run("explicitly blocking tar/ssh/sudo still blocks benign wrapped invocations", func(t *testing.T) {
		launcherStore := permission.NewCuaBlockedAppsStore("")
		if _, err := launcherStore.Save([]permission.CuaBlockedAppEntry{
			{ID: "win-tar", Label: "Tar", MatchKind: permission.CuaMatchKindProcessName, Pattern: "tar.exe", Source: permission.CuaBlockedSourceCustom},
			{ID: "win-ssh", Label: "SSH", MatchKind: permission.CuaMatchKindProcessName, Pattern: "ssh.exe", Source: permission.CuaBlockedSourceCustom},
			{ID: "win-sudo", Label: "Sudo", MatchKind: permission.CuaMatchKindProcessName, Pattern: "sudo.exe", Source: permission.CuaBlockedSourceCustom},
		}); err != nil {
			t.Fatalf("Save: %v", err)
		}
		opLaunchers := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: launcherStore}}

		for _, tc := range []struct {
			name string
			args string
		}{
			{name: "cmd /c benign tar blocked when tar.exe blocked", args: `{"name":"cmd.exe","additional_arguments":["/c","tar -cf archive.tar Backup"]}`},
			{name: "powershell benign ssh blocked when ssh.exe blocked", args: `{"name":"powershell.exe","additional_arguments":["-Command","ssh -F Backup host"]}`},
			{name: "direct benign sudo blocked when sudo.exe blocked", args: `{"name":"sudo.exe","additional_arguments":["-D","C:\\Backup","whoami"]}`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				err := opLaunchers.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(tc.args))
				if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
					t.Fatalf("expected %s for %s, got %v", permission.CodeCuaAppBlockedByUser, tc.args, err)
				}
			})
		}
	})
}
