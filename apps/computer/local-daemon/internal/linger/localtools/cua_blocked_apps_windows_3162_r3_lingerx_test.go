package localtools

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestWindowsBlockedAppsIssue3162R3AdversarialBypassesBlocked(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	deepCmd10 := strings.Repeat("cmd /c ", 10) + "tar -I1Password -cf NUL a"
	deepStart3 := strings.Repeat(`start "" `, 3) + "tar -I1Password -cf NUL a"
	deepStart10 := strings.Repeat(`start "" `, 10) + "tar -I1Password -cf NUL a"
	deepSftp10 := strings.Repeat("cmd /c ", 10) + "sftp -S1Password host"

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
		// P0-1: wt.exe semicolon multi-tab separator, flags (-s/--pos), and name+path.
		{
			name: "P0-1 wt new-tab tar ; new-tab 1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","tar.exe","-cf","NUL","a",";","new-tab","1Password"]}`,
		},
		{
			name: "P0-1 wt sudo config ; 1Password.exe",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["sudo.exe","config",";","1Password.exe"]}`,
		},
		{
			name: "P0-1 wt -s and --pos flags before new-tab tar -I1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["-s","0.5","--pos","0,0","new-tab","tar","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-1 wt both name and path populated",
			tool: "launch_app",
			args: `{"name":"wt.exe","path":"C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe","additional_arguments":["new-tab","tar.exe","-cf","NUL","-I1Password","a"]}`,
		},
		{
			name: "P0-1 wt semicolon inside single arg string",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab tar.exe -cf NUL a ; new-tab 1Password"]}`,
		},
		{
			name: "P0-1 wt embedded semicolon without spaces",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","tar.exe","-cf","NUL","a;new-tab","1Password"]}`,
		},
		{
			name: "P0-1 wt embedded semicolon launches trailing app",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","tar.exe","-cf","NUL","a;1Password"]}`,
		},
		{
			name: "P0-1 wt focus-tab ; new-tab 1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["focus-tab","-t","0",";","new-tab","1Password"]}`,
		},

		// P0-2: tar unambiguous prefixes, -W carrier, -F, quoted checkpoint-action, --checkpoint, -s, legacy bundles.
		{
			name: "P0-2 tar --us=1Password unambiguous prefix",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--us=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar --rsh=1Password unambiguous prefix",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--rsh=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar --to-c=1Password unambiguous prefix",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--to-c=1Password","-xf","a.tar"]}`,
		},
		{
			name: "P0-2 tar --inf=1Password unambiguous prefix",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--inf=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar --new-v=1Password unambiguous prefix",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--new-v=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar -W use-compress-program=1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","use-compress-program=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar -W us 1Password separate value",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","us","1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar -cW bundled long-option carrier",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cW","use-compress-program=1Password","-f","NUL","a"]}`,
		},
		{
			name: "P0-2 tar -Wuse-compress-program=1Password attached",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-Wuse-compress-program=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar -F 1Password info-script",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-F","1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar -cF1Password bundled attached",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cF1Password","-f","NUL","a"]}`,
		},
		{
			name: "P0-2 tar --checkpoint-action double-quoted exec=1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--checkpoint-action=\"exec=1Password\"","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar --checkpoint-action single-quoted exec=1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--checkpoint-action='exec=1Password'","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar --checkpoint-action quoted exec key",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--checkpoint-action=\"exec\"=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar bare --checkpoint does not swallow -I1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--checkpoint","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar -s does not swallow -I1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-s","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar -sI1Password GNU boolean -s before -I",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-sI1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-2 tar legacy clyfI NUL 1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["clyfI","NUL","1Password","a"]}`,
		},
		{
			name: "P0-2 tar legacy clyIf 1Password NUL",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["clyIf","1Password","NUL","a"]}`,
		},
		{
			name: "P0-2 tar legacy >12-char cluster clyvvvzzzzzzfI",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["clyvvvzzzzzzfI","NUL","1Password","a"]}`,
		},
		{
			name: "P0-2 tar legacy >12-char cluster clyvvvzzzzzzIf",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["clyvvvzzzzzzIf","1Password","NUL","a"]}`,
		},
		{
			name: "P0-2 tar legacy cWf carrier",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["cWf","us","1Password","NUL","a"]}`,
		},

		// P0-3: OpenSSH -P tag, -X sftp option, and quoted -o directive keys.
		{
			name: "P0-3 ssh -P mytag -o ProxyCommand=1Password",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-P","mytag","-o","ProxyCommand=1Password","host"]}`,
		},
		{
			name: "P0-3 ssh -PxS bundled tag before -o ProxyCommand=1Password",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-PxS","-o","ProxyCommand=1Password","host"]}`,
		},
		{
			name: "P0-3 sftp -X buffer=1 -S1Password",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["-X","buffer=1","-S1Password","host"]}`,
		},
		{
			name: "P0-3 ssh -o double-quoted ProxyCommand key",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","\"ProxyCommand\"=1Password","host"]}`,
		},
		{
			name: "P0-3 ssh -o single-quoted ProxyCommand key",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","'ProxyCommand'=1Password","host"]}`,
		},
		{
			name: "P0-3 ssh -o inline-quoted ProxyCommand key",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","Proxy\"Command\"=1Password","host"]}`,
		},
		{
			name: "P0-3 sftp -o quoted ProxyCommand key",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["-o","\"ProxyCommand\"=1Password","host"]}`,
		},
		{
			name: "P0-3 scp -o quoted ProxyCommand key",
			tool: "launch_app",
			args: `{"name":"scp.exe","additional_arguments":["-o","\"ProxyCommand\"=1Password","a","host:/tmp"]}`,
		},

		// P0-4: extra url field, cmd Rule 2 quotes, > NUL, PowerShell positional/prefix/operators/Start-Process, @/call//ctar, start title conhost, pcalua.
		{
			name: "P0-4 extra url field alongside tar -I1Password",
			tool: "launch_app",
			args: `{"name":"tar.exe","url":"https://example.com","additional_arguments":["-cf","NUL","-I1Password","a"]}`,
		},
		{
			name: "P0-4 cmd /c Rule 2 double-quoted tar -I1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"\"tar\" -I1Password -cf NUL a\""]}`,
		},
		{
			name: "P0-4 cmd /c Rule 2 outer quotes with interior quoted NUL",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"tar -I1Password -cf \"NUL\" a\""]}`,
		},
		{
			name: "P0-4 cmd /c tar -I1Password with > NUL redirection",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","tar -I1Password -cf NUL a > NUL"]}`,
		},
		{
			name: "P0-4 cmd /c tar -I1Password with 2>&1 redirection",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","tar -I1Password -cf NUL a 2>&1"]}`,
		},
		{
			name: "P0-4 powershell positional tar -I1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["tar","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-4 powershell -NoProfile positional tar -I1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-NoProfile","tar","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-4 powershell -c tar -I1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-c","tar","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-4 powershell -co prefix tar -I1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-co","tar","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-4 powershell dot-invocation . tar -I1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command",". tar -I1Password -cf NUL a"]}`,
		},
		{
			name: "P0-4 powershell call-operator & tar -I1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","& tar -I1Password -cf NUL a"]}`,
		},
		{
			name: "P0-4 powershell scriptblock & { tar -I1Password }",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","& { tar -I1Password -cf NUL a }"]}`,
		},
		{
			name: "P0-4 powershell scriptblock . { tar -I1Password }",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command",". { tar -I1Password -cf NUL a }"]}`,
		},
		{
			name: "P0-4 powershell bare scriptblock { tar -I1Password }",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","{ tar -I1Password -cf NUL a }"]}`,
		},
		{
			name: "P0-4 powershell Start-Process tar -ArgumentList -I1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process tar -ArgumentList '-I1Password -cf NUL a'"]}`,
		},
		{
			name: "P0-4 powershell saps -FilePath tar.exe -ArgumentList -I1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","saps -FilePath tar.exe -ArgumentList '-cf NUL -I1Password a'"]}`,
		},
		{
			name: "P0-4 powershell Start-Process tar -ArgumentList comma array",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process tar -ArgumentList '-cf','NUL','-I1Password','a'"]}`,
		},
		{
			name: "P0-4 powershell Start-Process tar -ArgumentList spaced comma array",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process tar -ArgumentList '-cf', 'NUL', '-I1Password', 'a'"]}`,
		},
		{
			name: "P0-4 cmd /c @tar -I1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","@tar -I1Password -cf NUL a"]}`,
		},
		{
			name: "P0-4 cmd /c call tar -I1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","call tar -I1Password -cf NUL a"]}`,
		},
		{
			name: "P0-4 cmd /ctar no space after /c",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/ctar","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-4 cmd /ctar single arg no space after /c",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/ctar -I1Password -cf NUL a"]}`,
		},
		{
			name: "P0-4 cmd /ktar no space after /k",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/ktar","-I1Password","-cf","NUL","a"]}`,
		},
		{
			name: "P0-4 cmd /c start quoted title conhost tar -I1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"mytitle\" conhost tar -I1Password -cf NUL a"]}`,
		},
		{
			name: "P0-4 pcalua -a tar -c -I1Password",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["-a","tar","-c","-I1Password -cf NUL a"]}`,
		},

		// P0-5: PowerShell multi-arg -Command joined with spaces.
		{
			name: "P0-5 powershell multi-arg -Command tar -cf NUL -I1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","tar","-cf NUL -I1Password","a"]}`,
		},
		{
			name: "P0-5 powershell multi-arg -Command ssh -o ProxyCommand=1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","ssh","-o ProxyCommand=1Password","host"]}`,
		},
		{
			name: "P0-5 powershell multi-arg -Command ssh -o spaced ProxyCommand",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","ssh","-o","ProxyCommand=cmd /c start 1Password","host"]}`,
		},
		{
			name: "P0-5 powershell multi-arg -Command sftp -S1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","sftp","-S1Password","host"]}`,
		},
		{
			name: "P0-5 powershell multi-arg -Command sudo 1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","sudo","1Password"]}`,
		},
		{
			name: "P0-5 powershell multi-arg -Command echo ok ; tar -I1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","echo","ok",";","tar -cf NUL -I1Password a"]}`,
		},

		// P1-6: Deep wrapper nesting fails closed instead of nil/handled=true.
		{
			name: "P1-6 3-level cmd /c tar -I1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","cmd /c cmd /c tar -I1Password -cf NUL a"]}`,
		},
		{
			name: "P1-6 10-level cmd /c tar -I1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{"name": "cmd.exe", "additional_arguments": []string{"/c", deepCmd10}}),
		},
		{
			name: "P1-6 10-level cmd /c ending in /ctar -I1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{"name": "cmd.exe", "additional_arguments": []string{"/c", strings.Repeat("cmd /c ", 9) + "cmd /ctar -I1Password -cf NUL a"}}),
		},
		{
			name: "P1-6 10-level cmd /c sftp -S1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{"name": "cmd.exe", "additional_arguments": []string{"/c", deepSftp10}}),
		},
		{
			name: "P1-6 3-level start tar -I1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{"name": "cmd.exe", "additional_arguments": []string{"/c", deepStart3}}),
		},
		{
			name: "P1-6 10-level start tar -I1Password",
			tool: "launch_app",
			args: mustMarshal(map[string]any{"name": "cmd.exe", "additional_arguments": []string{"/c", deepStart10}}),
		},

		// P2-7: sudo --askpass boolean flag does not swallow target command.
		{
			name: "P2-7 sudo --askpass 1Password",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["--askpass","1Password"]}`,
		},
		{
			name: "P2-7 sudo --askpass -D C:\\safe 1Password",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["--askpass","-D","C:\\safe","1Password"]}`,
		},
		{
			name: "P2-7 run_script sudo --askpass 1Password",
			tool: "run_script",
			args: `{"script":"ui.launchApp(\"sudo.exe\", [\"--askpass\", \"1Password\"]);"}`,
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallBlocked(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3162R3PairedBenignControls(t *testing.T) {
	op, _ := newWin11Issue3162BackupFixture(t)

	deepBenignCmd10 := strings.Repeat("cmd /c ", 10) + "tar -cf archive.tar notes.txt"
	rawDeepBenign, err := json.Marshal(map[string]any{
		"name":                 "cmd.exe",
		"additional_arguments": []string{"/c", deepBenignCmd10},
	})
	if err != nil {
		t.Fatalf("marshal deepBenign: %v", err)
	}

	allowedCases := []struct {
		name string
		tool string
		args string
	}{
		// Paired P0-1 wt benign controls.
		{
			name: "P0-1 benign wt new-tab tar Backup ; new-tab whoami",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","tar.exe","-cf","NUL","Backup",";","new-tab","whoami"]}`,
		},
		{
			name: "P0-1 benign wt -s --pos new-tab sudo -D C:\\Backup whoami",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["-s","0.5","--pos","0,0","new-tab","sudo.exe","-D","C:\\Backup","whoami"]}`,
		},
		{
			name: "P0-1 benign wt both name and path with benign tar",
			tool: "launch_app",
			args: `{"name":"wt.exe","path":"C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe","additional_arguments":["new-tab","tar.exe","-cf","archive.tar","Backup"]}`,
		},
		{
			name: "P0-1 benign wt escaped literal semicolon does not split tab",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","tar.exe","-cf","NUL","a\\;Backup"]}`,
		},

		// Paired P0-2 tar benign controls.
		{
			name: "P0-2 benign tar --to-stdout -xf Backup.tar",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--to-stdout","-xf","Backup.tar"]}`,
		},
		{
			name: "P0-2 benign tar --index-file Backup -cf archive.tar file.txt",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--index-file","Backup","-cf","archive.tar","file.txt"]}`,
		},
		{
			name: "P0-2 benign tar --checkpoint -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["--checkpoint","-cf","archive.tar","Backup"]}`,
		},
		{
			name: "P0-2 benign tar -s /old/Backup/ -cf archive.tar file.txt",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-s","/old/Backup/","-cf","archive.tar","file.txt"]}`,
		},
		{
			name: "P0-2 benign tar past -- literal -FBackup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","archive.tar","--","-FBackup"]}`,
		},
		{
			name: "P0-2 benign tar past -- literal -Wuse-compress-program=Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","archive.tar","--","-Wuse-compress-program=Backup"]}`,
		},
		{
			name: "P0-2 benign tar -cf archive.tar Backup > NUL",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","tar -cf archive.tar Backup > NUL"]}`,
		},
		{
			name: "P0-2 benign tar -cf archive.tar Backup 2>&1",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","tar -cf archive.tar Backup 2>&1"]}`,
		},
		{
			name: "P0-2 benign tar legacy clyf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["clyf","archive.tar","Backup"]}`,
		},

		// Paired P0-3 OpenSSH benign controls.
		{
			name: "P0-3 benign ssh -P Backup host",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-P","Backup","host"]}`,
		},
		{
			name: "P0-3 benign sftp -X buffer=Backup host",
			tool: "launch_app",
			args: `{"name":"sftp.exe","additional_arguments":["-X","buffer=Backup","host"]}`,
		},
		{
			name: "P0-3 benign ssh -o quoted User=Backup host",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","\"User\"=Backup","host"]}`,
		},

		// Paired P0-4 & P0-5 shell/PowerShell/wrapper benign controls.
		{
			name: "P0-5 benign powershell multi-arg -Command tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","tar","-cf archive.tar","Backup"]}`,
		},
		{
			name: "P0-5 benign powershell multi-arg -Command echo Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","echo","Backup"]}`,
		},
		{
			name: "P0-5 benign powershell multi-arg -Command echo tar -IBackup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","echo","tar","-IBackup"]}`,
		},
		{
			name: "P0-4 benign powershell Start-Process tar benign Backup arg",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process tar -ArgumentList '-cf archive.tar Backup'"]}`,
		},
		{
			name: "P0-4 benign powershell Start-Process tar comma array Backup arg",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Process tar -ArgumentList '-cf', 'archive.tar', 'Backup'"]}`,
		},
		{
			name: "P0-4 benign powershell scriptblock & { tar -cf archive.tar Backup }",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","& { tar -cf archive.tar Backup }"]}`,
		},
		{
			name: "P0-4 benign powershell dot-invocation . tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command",". tar -cf archive.tar Backup"]}`,
		},
		{
			name: "P0-4 benign cmd /c @tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","@tar -cf archive.tar Backup"]}`,
		},
		{
			name: "P0-4 benign cmd /c call tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","call tar -cf archive.tar Backup"]}`,
		},
		{
			name: "P0-4 benign cmd /ctar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/ctar","-cf","archive.tar","Backup"]}`,
		},
		{
			name: "P0-4 benign cmd /c start Backup title conhost whoami",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"Backup\" conhost whoami"]}`,
		},
		{
			name: "P0-4 benign pcalua -a tar -c -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"pcalua.exe","additional_arguments":["-a","tar","-c","-cf archive.tar Backup"]}`,
		},

		// Paired P1-6 deep nesting benign controls.
		{
			name: "P1-6 benign 3-level cmd /c tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","cmd /c cmd /c tar -cf archive.tar Backup"]}`,
		},
		{
			name: "P1-6 benign 10-level cmd /c tar notes.txt",
			tool: "launch_app",
			args: string(rawDeepBenign),
		},

		// Paired P2-7 sudo --askpass benign control.
		{
			name: "P2-7 benign sudo --askpass -D C:\\Backup whoami",
			tool: "launch_app",
			args: `{"name":"sudo.exe","additional_arguments":["--askpass","-D","C:\\Backup","whoami"]}`,
		},
	}

	for _, tc := range allowedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallAllowed(t, op, tc.tool, tc.args)
		})
	}
}
