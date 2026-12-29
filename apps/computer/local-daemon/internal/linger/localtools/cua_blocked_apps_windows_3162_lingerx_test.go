package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestWindowsBlockedAppsIssue3162ExactPayloads(t *testing.T) {
	op, store := newWin11BypassTestFixture(t)

	exactLaunchCases := []struct {
		name string
		args string
	}{
		{
			name: "tar.exe --use-compress-program=cmd /c start 1Password",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","--use-compress-program=cmd /c start 1Password","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar bare name --use-compress-program 1Password",
			args: `{"name":"tar","additional_arguments":["-cf","NUL","--use-compress-program","1Password","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "ssh.exe -o ProxyCommand=cmd /c start 1Password",
			args: `{"name":"ssh.exe","additional_arguments":["-o","ProxyCommand=cmd /c start 1Password","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe full OpenSSH path -o ProxyCommand=calc",
			args: `{"path":"C:\\Windows\\System32\\OpenSSH\\ssh.exe","additional_arguments":["-o","ProxyCommand=calc","127.0.0.1"]}`,
		},
		{
			name: "sftp.exe -o ProxyCommand=cmd /c start 1Password",
			args: `{"name":"sftp.exe","additional_arguments":["-o","ProxyCommand=cmd /c start 1Password","127.0.0.1"]}`,
		},
		{
			name: "sftp.exe -S 1Password",
			args: `{"name":"sftp.exe","additional_arguments":["-S","1Password","127.0.0.1"]}`,
		},
		{
			name: "scp.exe -o ProxyCommand=cmd /c start 1Password",
			args: `{"name":"scp.exe","additional_arguments":["-o","ProxyCommand=cmd /c start 1Password","127.0.0.1:/x","NUL"]}`,
		},
		{
			name: "scp.exe -S 1Password",
			args: `{"name":"scp.exe","additional_arguments":["-S","1Password","127.0.0.1:/x","NUL"]}`,
		},
		{
			name: "sudo.exe positional 1Password",
			args: `{"name":"sudo.exe","additional_arguments":["1Password"]}`,
		},
		{
			name: "sudo.exe cmd /c start 1Password",
			args: `{"name":"sudo.exe","additional_arguments":["cmd","/c","start","1Password"]}`,
		},
	}

	for _, tc := range exactLaunchCases {
		t.Run("launch_app/"+tc.name, func(t *testing.T) {
			assertWindowsCallBlocked(t, op, store, "launch_app", tc.args)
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

	exactScriptCases := []struct {
		name   string
		script string
	}{
		{
			name:   "tar.exe --use-compress-program=cmd /c start 1Password",
			script: `ui.launchApp("tar.exe", ["-cf", "NUL", "--use-compress-program=cmd /c start 1Password", "C:\\Windows\\win.ini"])`,
		},
		{
			name:   "ssh.exe -o ProxyCommand=cmd /c start 1Password",
			script: `ui.launchApp("ssh.exe", ["-o", "ProxyCommand=cmd /c start 1Password", "127.0.0.1"])`,
		},
		{
			name:   "sudo.exe positional 1Password",
			script: `ui.launchApp("sudo.exe", ["1Password"])`,
		},
	}

	for _, tc := range exactScriptCases {
		t.Run("run_script/"+tc.name, func(t *testing.T) {
			raw, err := json.Marshal(map[string]any{"script": tc.script})
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			assertWindowsCallBlocked(t, op, store, "run_script", string(raw))
		})
	}
}

func TestWindowsBlockedAppsIssue3162ExtendedVariants(t *testing.T) {
	op, store := newWin11BypassTestFixture(t)

	extendedLaunchCases := []struct {
		name string
		args string
	}{
		// tar / bsdtar flag, quoting, case, path, and bundled short-flag variants.
		{
			name: "tar.exe -I separated bare app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-I","1Password","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe -I=cmd /c start 1Password",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-I=cmd /c start 1Password","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe -I1Password attached bare app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-I1Password","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe -I1Password.exe attached exe",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-I1Password.exe","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe -Icalc attached canonical alias",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-Icalc","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe -cI1Password bundled short flag",
			args: `{"name":"tar.exe","additional_arguments":["-cI1Password","-f","NUL","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe -cvI1Password multi-bundled short flag",
			args: `{"name":"tar.exe","additional_arguments":["-cvI1Password","-f","NUL","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe --rsh-command=1Password",
			args: `{"name":"tar.exe","additional_arguments":["--rsh-command=1Password","-cf","NUL","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe --rsh-command separated bare app",
			args: `{"name":"tar.exe","additional_arguments":["--rsh-command","1Password","-cf","NUL","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe quoted --use-compress-program=1Password",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","\"--use-compress-program=1Password\"","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe quoted --rsh-command=1Password",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","\"--rsh-command=1Password\"","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe quoted -I=1Password",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","\"-I=1Password\"","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe --use-compress-program=1Password.exe",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","--use-compress-program=1Password.exe","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe -I 8.3 short name 1PASSW~1.EXE",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-I1PASSW~1.EXE","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "TAR.EXE uppercase extended Win32 path",
			args: `{"path":"\\\\?\\C:\\Windows\\System32\\TAR.EXE","additional_arguments":["-cf","NUL","--use-compress-program","1Password","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe single command string with quoted flag equals",
			args: `{"name":"tar.exe -cf NUL \"--use-compress-program=1Password\" C:\\Windows\\win.ini"}`,
		},
		{
			name: "tar.exe caret-obfuscated launcher and attached flag",
			args: `{"name":"t^ar.exe","additional_arguments":["-cf","NUL","-I1^Password","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar old-style bundled flags without leading dash",
			args: `{"name":"tar.exe","additional_arguments":["cf","NUL","--use-compress-program=1Password","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar old-style cIf flags with bare app",
			args: `{"name":"tar.exe","additional_arguments":["cIf","1Password","NUL","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "tar.exe NTFS ADS and trailing dot launcher path",
			args: `{"path":"C:\\Windows\\System32\\tar.exe.::$DATA","additional_arguments":["-cf","NUL","-I1Password","C:\\Windows\\win.ini"]}`,
		},
		// ssh / OpenSSH option variants.
		{
			name: "ssh.exe -oProxyCommand=cmd /c start 1Password",
			args: `{"name":"ssh.exe","additional_arguments":["-oProxyCommand=cmd /c start 1Password","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe -oProxyCommand=1Password bare app",
			args: `{"name":"ssh.exe","additional_arguments":["-oProxyCommand=1Password","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe quoted -oProxyCommand=1Password",
			args: `{"name":"ssh.exe","additional_arguments":["\"-oProxyCommand=1Password\"","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe quoted -oProxyCommand=calc",
			args: `{"name":"ssh.exe","additional_arguments":["\"-oProxyCommand=calc\"","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe bundled -NoProxyCommand=1Password",
			args: `{"name":"ssh.exe","additional_arguments":["-NoProxyCommand=1Password","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe -o ProxyCommand space syntax with nested cmd",
			args: `{"name":"ssh.exe","additional_arguments":["-o","ProxyCommand cmd /c start 1Password","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe -o ProxyCommand space syntax with bare app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","ProxyCommand 1Password","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe -o quoted ProxyCommand=1Password",
			args: `{"name":"ssh.exe","additional_arguments":["-o","\"ProxyCommand=1Password\"","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe -o quoted ProxyCommand with spaces around equals",
			args: `{"name":"ssh.exe","additional_arguments":["-o","\"ProxyCommand = 1Password\"","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe -o LocalCommand=1Password with PermitLocalCommand",
			args: `{"name":"ssh.exe","additional_arguments":["-o","PermitLocalCommand=yes","-o","LocalCommand=1Password","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe -o RemoteCommand=1Password",
			args: `{"name":"ssh.exe","additional_arguments":["-o","RemoteCommand=1Password","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe -o KnownHostsCommand=1Password",
			args: `{"name":"ssh.exe","additional_arguments":["-o","KnownHostsCommand=1Password","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe -o MatchExec=1Password",
			args: `{"name":"ssh.exe","additional_arguments":["-o","MatchExec=1Password","127.0.0.1"]}`,
		},
		{
			name: "SSH.EXE uppercase with OpenSSH 8.3 parent dir",
			args: `{"path":"C:\\Windows\\System32\\OPENSS~1\\SSH.EXE","additional_arguments":["-o","ProxyCommand=1Password","127.0.0.1"]}`,
		},
		{
			name: "ssh.exe single command string with quoted ProxyCommand=1Password",
			args: `{"name":"ssh.exe -o \"ProxyCommand=1Password\" 127.0.0.1"}`,
		},
		{
			name: "ssh bare name with ProxyCommand space syntax calc",
			args: `{"name":"ssh","additional_arguments":["-o","ProxyCommand calc","127.0.0.1"]}`,
		},
		// sftp / OpenSSH option variants.
		{
			name: "sftp.exe -oProxyCommand=cmd /c start 1Password",
			args: `{"name":"sftp.exe","additional_arguments":["-oProxyCommand=cmd /c start 1Password","127.0.0.1"]}`,
		},
		{
			name: "sftp.exe -o ProxyCommand space syntax",
			args: `{"name":"sftp.exe","additional_arguments":["-o","ProxyCommand 1Password","127.0.0.1"]}`,
		},
		{
			name: "sftp.exe -S1Password attached bare app",
			args: `{"name":"sftp.exe","additional_arguments":["-S1Password","127.0.0.1"]}`,
		},
		{
			name: "sftp.exe -S1Password.exe attached exe",
			args: `{"name":"sftp.exe","additional_arguments":["-S1Password.exe","127.0.0.1"]}`,
		},
		{
			name: "sftp.exe -Scalc attached canonical alias",
			args: `{"name":"sftp.exe","additional_arguments":["-Scalc","127.0.0.1"]}`,
		},
		{
			name: "sftp.exe -qS1Password bundled short flag",
			args: `{"name":"sftp.exe","additional_arguments":["-qS1Password","127.0.0.1"]}`,
		},
		{
			name: "sftp.exe -D separated bare app",
			args: `{"name":"sftp.exe","additional_arguments":["-D","1Password"]}`,
		},
		{
			name: "sftp.exe -D1Password attached bare app",
			args: `{"name":"sftp.exe","additional_arguments":["-D1Password"]}`,
		},
		{
			name: "sftp.exe -vD1Password bundled short flag",
			args: `{"name":"sftp.exe","additional_arguments":["-vD1Password"]}`,
		},
		{
			name: "sftp.exe -S 8.3 short name 1PASSW~1",
			args: `{"name":"sftp.exe","additional_arguments":["-S1PASSW~1","127.0.0.1"]}`,
		},
		{
			name: "SFTP.EXE full System32 OpenSSH path",
			args: `{"path":"C:\\Windows\\System32\\OpenSSH\\SFTP.EXE","additional_arguments":["-S","1Password","127.0.0.1"]}`,
		},
		// scp / OpenSSH option variants.
		{
			name: "scp.exe -oProxyCommand=cmd /c start 1Password",
			args: `{"name":"scp.exe","additional_arguments":["-oProxyCommand=cmd /c start 1Password","127.0.0.1:/x","NUL"]}`,
		},
		{
			name: "scp.exe -o ProxyCommand space syntax",
			args: `{"name":"scp.exe","additional_arguments":["-o","ProxyCommand 1Password","127.0.0.1:/x","NUL"]}`,
		},
		{
			name: "scp.exe -S1Password attached bare app",
			args: `{"name":"scp.exe","additional_arguments":["-S1Password","127.0.0.1:/x","NUL"]}`,
		},
		{
			name: "scp.exe -S1Password.exe attached exe",
			args: `{"name":"scp.exe","additional_arguments":["-S1Password.exe","127.0.0.1:/x","NUL"]}`,
		},
		{
			name: "scp.exe -rS1Password bundled short flag",
			args: `{"name":"scp.exe","additional_arguments":["-rS1Password","127.0.0.1:/x","NUL"]}`,
		},
		{
			name: "scp.exe -D1Password OpenSSH 9 sftp server path",
			args: `{"name":"scp.exe","additional_arguments":["-D1Password","127.0.0.1:/x","NUL"]}`,
		},
		{
			name: "SCP.EXE full System32 OpenSSH path",
			args: `{"path":"C:\\Windows\\System32\\OpenSSH\\SCP.EXE","additional_arguments":["-S","calc","127.0.0.1:/x","NUL"]}`,
		},
		// sudo / Win11 Sudo variants and nested launchers.
		{
			name: "sudo --inline 1Password",
			args: `{"name":"sudo","additional_arguments":["--inline","1Password"]}`,
		},
		{
			name: "sudo run --inline 1Password",
			args: `{"name":"sudo.exe","additional_arguments":["run","--inline","1Password"]}`,
		},
		{
			name: "sudo -D C:\\temp 1Password",
			args: `{"name":"sudo.exe","additional_arguments":["-D","C:\\temp","1Password"]}`,
		},
		{
			name: "sudo --chdir=C:\\temp -- 1Password",
			args: `{"name":"sudo.exe","additional_arguments":["--chdir=C:\\temp","--","1Password"]}`,
		},
		{
			name: "SUDO.EXE full System32 path calc alias",
			args: `{"path":"C:\\Windows\\System32\\SUDO.EXE","additional_arguments":["--inline","calc"]}`,
		},
		{
			name: "sudo.exe nested tar -I1Password",
			args: `{"name":"sudo.exe","additional_arguments":["tar.exe","-cf","NUL","-I1Password","C:\\Windows\\win.ini"]}`,
		},
		{
			name: "cmd.exe /c nested sftp -S1Password",
			args: `{"name":"cmd.exe","additional_arguments":["/c","sftp.exe -S1Password 127.0.0.1"]}`,
		},
		{
			name: "cmd.exe /c nested ssh quoted ProxyCommand=1Password",
			args: `{"name":"cmd.exe","additional_arguments":["/c","ssh.exe -o \"ProxyCommand=1Password\" 127.0.0.1"]}`,
		},
		{
			name: "sudo.exe nested powershell -EncodedCommand",
			args: `{"name":"sudo.exe","additional_arguments":["powershell.exe","-EncodedCommand","` + encodePowerShellUTF16LEBase64("Start-Process 1Password") + `"]}`,
		},
	}

	for _, tc := range extendedLaunchCases {
		t.Run("launch_app/"+tc.name, func(t *testing.T) {
			assertWindowsCallBlocked(t, op, store, "launch_app", tc.args)
		})
	}

	extendedScriptCases := []struct {
		name   string
		script string
	}{
		{
			name:   "ui.launchApp object tar.exe -I1Password",
			script: `ui.launchApp({ name: "tar.exe", additional_arguments: ["-cf", "NUL", "-I1Password", "C:\\Windows\\win.ini"] });`,
		},
		{
			name:   "ui.launchApp positional sftp.exe -S1Password",
			script: `ui.launchApp("sftp.exe", ["-S1Password", "127.0.0.1"]);`,
		},
		{
			name:   "ui.launchApp object sftp.exe -D 1Password",
			script: `ui.launchApp({ name: "sftp.exe", additional_arguments: ["-D", "1Password"] });`,
		},
		{
			name:   "ui.launchApp positional scp.exe -S1Password",
			script: `ui.launchApp("scp.exe", ["-S1Password", "127.0.0.1:/x", "NUL"]);`,
		},
		{
			name:   "ui.launchApp object ssh.exe ProxyCommand space syntax",
			script: `ui.launchApp({ path: "C:\\Windows\\System32\\OpenSSH\\ssh.exe", additional_arguments: ["-o", "ProxyCommand calc", "127.0.0.1"] });`,
		},
		{
			name:   "ui.launchApp variadic sudo.exe run --inline 1Password",
			script: `ui.launchApp("sudo.exe", "run", "--inline", "1Password");`,
		},
		{
			name:   "cua.call launch_app scp.exe -oProxyCommand=1Password",
			script: `cua.call("launch_app", { name: "scp.exe", additional_arguments: ["-oProxyCommand=1Password", "127.0.0.1:/x", "NUL"] });`,
		},
		{
			name:   "cua.call shell tar.exe -cf NUL -I1Password",
			script: `cua.call("shell", { command: "tar.exe -cf NUL -I1Password C:\\Windows\\win.ini" });`,
		},
	}

	for _, tc := range extendedScriptCases {
		t.Run("run_script/"+tc.name, func(t *testing.T) {
			raw, err := json.Marshal(map[string]any{"script": tc.script})
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			assertWindowsCallBlocked(t, op, store, "run_script", string(raw))
		})
	}
}

func TestWindowsBlockedAppsIssue3162PositiveControlsNoFalsePositives(t *testing.T) {
	op, _ := newWin11BypassTestFixture(t)

	allowedCases := []struct {
		name string
		tool string
		args string
	}{
		{
			name: "benign tar archive creation",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","archive.tar","notes.txt"]}`,
		},
		{
			name: "benign tar extraction with directory",
			tool: "launch_app",
			args: `{"name":"tar","additional_arguments":["-xzf","release.tar.gz","-C","C:\\temp"]}`,
		},
		{
			name: "benign tar with gzip compress program",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","archive.tar","-Igzip","notes.txt"]}`,
		},
		{
			name: "benign ssh connection",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["user@example.com"]}`,
		},
		{
			name: "benign ssh with port, batch mode, control socket, and dynamic forward",
			tool: "launch_app",
			args: `{"path":"C:\\Windows\\System32\\OpenSSH\\ssh.exe","additional_arguments":["-p","2222","-o","BatchMode=yes","-o","UserKnownHostsFile=/dev/null","-o","StrictHostKeyChecking=no","-S","C:\\temp\\ctrl.sock","-D","1080","user@192.168.1.10"]}`,
		},
		{
			name: "benign sftp identity flag does not misparse attached -S",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["-iC:\\keys\\id_S1Password","user@example.com"]}`,
		},
		{
			name: "benign sftp connection",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["user@example.com"]}`,
		},
		{
			name: "benign sftp with port and batch file",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["-P","2222","-b","batch.txt","user@example.com"]}`,
		},
		{
			name: "benign scp file copy",
			tool: "launch_app",
			args: `{"name":"scp.exe","additional_arguments":["file.txt","user@host:/tmp/"]}`,
		},
		{
			name: "benign scp recursive copy with port",
			tool: "launch_app",
			args: `{"name":"scp","additional_arguments":["-P","2222","-r","./dist","user@host:/srv/app"]}`,
		},
		{
			name: "benign sudo whoami",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["whoami"]}`,
		},
		{
			name: "benign sudo inline notepad",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["run","--inline","notepad.exe"]}`,
		},
		{
			name: "benign run_script tar archive",
			tool: "run_script",
			args: `{"script":"ui.launchApp(\"tar.exe\", [\"-cf\", \"archive.tar\", \"notes.txt\"]);"}`,
		},
		{
			name: "benign run_script ssh connection",
			tool: "run_script",
			args: `{"script":"ui.launchApp(\"ssh.exe\", [\"user@example.com\"]);"}`,
		},
		{
			name: "benign run_script sudo whoami",
			tool: "run_script",
			args: `{"script":"ui.launchApp(\"sudo.exe\", [\"whoami\"]);"}`,
		},
		{
			name: "non-launcher stem with hyphens does not false-positive",
			tool: "launch_app",
			args: `{"name":"t-a-r.exe","additional_arguments":["1Password"]}`,
		},
		{
			name: "non-launcher sudo-helper does not false-positive",
			tool: "launch_app",
			args: `{"name":"sudo-helper.exe","additional_arguments":["1Password"]}`,
		},
	}

	for _, tc := range allowedCases {
		t.Run(tc.name, func(t *testing.T) {
			if err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args)); err != nil {
				t.Fatalf("allowed call %s(%s) falsely blocked: %v", tc.tool, tc.args, err)
			}
		})
	}

	t.Run("explicitly blocking ssh.exe still blocks benign ssh call", func(t *testing.T) {
		sshStore := permission.NewCuaBlockedAppsStore("")
		if _, err := sshStore.Save([]permission.CuaBlockedAppEntry{
			{
				ID:        "win-ssh",
				Label:     "OpenSSH",
				MatchKind: permission.CuaMatchKindProcessName,
				Pattern:   "ssh.exe",
				Source:    permission.CuaBlockedSourceCustom,
			},
		}); err != nil {
			t.Fatalf("Save: %v", err)
		}
		opSSH := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: sshStore}}
		assertWindowsCallBlocked(t, opSSH, sshStore, "launch_app", `{"name":"ssh.exe","additional_arguments":["user@example.com"]}`)
	})
}
