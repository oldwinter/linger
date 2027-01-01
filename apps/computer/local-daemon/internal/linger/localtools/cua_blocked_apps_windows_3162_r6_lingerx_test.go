package localtools

import (
	"encoding/json"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestWindowsBlockedAppsIssue3162R6TailFallbackNoExponentialDoS(t *testing.T) {
	// T1-P1: Verify cscript labels.vbs followed by 8/32/64 repeated `start`
	// tokens executes strictly linearly in < 50ms with bounded allocations
	// (no exponential O(2^N) tail-slice fallback re-entry).
	makeArgs := func(n int) []string {
		args := make([]string, 0, n+1)
		args = append(args, "labels.vbs")
		for i := 0; i < n; i++ {
			args = append(args, "start")
		}
		return args
	}

	args8 := makeArgs(8)
	args32 := makeArgs(32)
	args64 := makeArgs(64)

	allocs8 := testing.AllocsPerRun(5, func() {
		_ = windowsDesktopCandidatesFromLaunchPayload(map[string]any{"additional_arguments": args8}, []string{"cscript.exe"})
	})
	allocs32 := testing.AllocsPerRun(5, func() {
		_ = windowsDesktopCandidatesFromLaunchPayload(map[string]any{"additional_arguments": args32}, []string{"cscript.exe"})
	})
	startTime := time.Now()
	allocs64 := testing.AllocsPerRun(5, func() {
		_ = windowsDesktopCandidatesFromLaunchPayload(map[string]any{"additional_arguments": args64}, []string{"cscript.exe"})
	})
	elapsed64 := time.Since(startTime) / 5

	t.Logf("T1-P1 cscript+start allocs/op: n=8 -> %.0f, n=32 -> %.0f, n=64 -> %.0f, avg64=%v", allocs8, allocs32, allocs64, elapsed64)
	if elapsed64 > 50*time.Millisecond {
		t.Fatalf("cscript + 64 start tokens took %v (> 50ms linear DoS bound)", elapsed64)
	}
	if allocs8 > 0 && allocs64 > allocs8*16+200 {
		t.Fatalf("non-linear alloc growth on repeated start tokens: n=8 %.0f -> n=32 %.0f -> n=64 %.0f", allocs8, allocs32, allocs64)
	}

	// Single-string cmd /c variant with 64 start tokens must also stay linear.
	singleStr := "cscript labels.vbs " + strings.Repeat("start ", 64)
	t0 := time.Now()
	_ = windowsDesktopCandidatesFromLaunchPayload(map[string]any{"additional_arguments": []string{"/c", singleStr}}, []string{"cmd.exe"})
	if d := time.Since(t0); d > 50*time.Millisecond {
		t.Fatalf("cmd /c cscript + 64 start tokens took %v (> 50ms)", d)
	}

	// Benign 64-start payload remains allowed while trailing sftp -D1Password is still blocked.
	op, store := newWin11Issue3162BackupFixture(t)
	benignPayload, err := json.Marshal(map[string]any{
		"name":                 "cscript.exe",
		"additional_arguments": args64,
	})
	if err != nil {
		t.Fatalf("marshal benignPayload: %v", err)
	}
	assertWindowsCallAllowed(t, op, "launch_app", string(benignPayload))

	maliciousArgs := append(append([]string(nil), args64...), "sftp", "-D1Password")
	maliciousPayload, err := json.Marshal(map[string]any{
		"name":                 "cscript.exe",
		"additional_arguments": maliciousArgs,
	})
	if err != nil {
		t.Fatalf("marshal maliciousPayload: %v", err)
	}
	assertWindowsCallBlocked(t, op, store, "launch_app", string(maliciousPayload))
}

func TestWindowsBlockedAppsIssue3162R6TarWAttachedLinearScaling(t *testing.T) {
	// T1-P3-3: Verify repeated -W flags attached to `fyear=2026.tar` scale
	// linearly (O(N) time, O(1) allocs) from 32 to 256 flags with 0 false positives.
	measure := func(n int) (allocs float64, bytesPerOp float64) {
		args := []string{"-" + strings.Repeat("W", n) + "fyear=2026.tar", "Backup"}
		if got := extractWindowsTarCommandArgs(args); len(got) != 0 {
			t.Fatalf("tar -W*%d+fyear=2026.tar unexpectedly extracted %#v", n, got)
		}
		blockedArgs := []string{"-" + strings.Repeat("W", n) + "fyear=2026.tar", "-I1Password", "a"}
		if got := extractWindowsTarCommandArgs(blockedArgs); len(got) != 1 || got[0] != "1Password" {
			t.Fatalf("tar -W*%d+fyear=2026.tar -I1Password = %#v, want [1Password]", n, got)
		}
		allocs = testing.AllocsPerRun(50, func() {
			_ = extractWindowsTarCommandArgs(args)
		})
		const iters = 200
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		for i := 0; i < iters; i++ {
			_ = extractWindowsTarCommandArgs(args)
		}
		runtime.ReadMemStats(&after)
		bytesPerOp = float64(after.TotalAlloc-before.TotalAlloc) / iters
		return allocs, bytesPerOp
	}

	allocs32, bytes32 := measure(32)
	allocs256, bytes256 := measure(256)
	t.Logf("T1-P3-3 tar -W*N+fyear=2026.tar: n=32 -> %.1f allocs/op (%.0f B/op), n=256 -> %.1f allocs/op (%.0f B/op)", allocs32, bytes32, allocs256, bytes256)
	if allocs256 > 10 || bytes256 > 4096 {
		t.Fatalf("quadratic -W attached scan regressed: n=256 allocs=%.1f bytes=%.0f B/op", allocs256, bytes256)
	}
}

func TestWindowsBlockedAppsIssue3162R6Track2AdversarialBypassesBlocked(t *testing.T) {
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
		// R5-P0-1: wsl.exe default shell execution without -e/--exec (and after --).
		{
			name: "R5-P0-1 wsl single-string echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["echo ok; 1Password"]}`,
		},
		{
			name: "R5-P0-1 wsl multi-arg echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["echo","ok;","1Password"]}`,
		},
		{
			name: "R5-P0-1 wsl single-string -d Ubuntu echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["-d Ubuntu echo ok; 1Password"]}`,
		},
		{
			name: "R5-P0-1 wsl FOO=1 sftp.exe -D1Password",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["FOO=1","sftp.exe","-D1Password"]}`,
		},
		{
			name: "R5-P0-1 wsl -- echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["--","echo","ok;","1Password"]}`,
		},
		{
			name: "R5-P0-1 run_script wsl echo ok; 1Password",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"wsl.exe", additional_arguments:["--","echo","ok;","1Password"]});`,
			}),
		},

		// R5-P0-2: POSIX shell +flags, reserved words, built-in wrappers, process sub, ANSI-C quoting.
		{
			name: "R5-P0-2 bash +e -c 1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["+e","-c","1Password"]}`,
		},
		{
			name: "R5-P0-2 bash +eu -c echo ok; 1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["+eu","-c","echo ok; 1Password"]}`,
		},
		{
			name: "R5-P0-2 bash +o errexit -c 1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["+o","errexit","-c","1Password"]}`,
		},
		{
			name: "R5-P0-2 bash if true; then 1Password; fi",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","if true; then 1Password; fi"]}`,
		},
		{
			name: "R5-P0-2 bash if sftp -D1Password; then echo ok; fi",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","if sftp -D1Password; then echo ok; fi"]}`,
		},
		{
			name: "R5-P0-2 bash while true; do 1Password; done",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","while true; do 1Password; done"]}`,
		},
		{
			name: "R5-P0-2 bash until false; do 1Password; done",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","until false; do 1Password; done"]}`,
		},
		{
			name: "R5-P0-2 bash for i in 1; do 1Password; done",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","for i in 1; do 1Password; done"]}`,
		},
		{
			name: "R5-P0-2 bash time -p 1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","time -p 1Password"]}`,
		},
		{
			name: "R5-P0-2 bash ! sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","! sftp -D1Password"]}`,
		},
		{
			name: "R5-P0-2 bash command -p sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","command -p sftp -D1Password"]}`,
		},
		{
			name: "R5-P0-2 bash exec -a foo sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","exec -a foo sftp -D1Password"]}`,
		},
		{
			name: "R5-P0-2 bash builtin eval 1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","builtin eval '1Password'"]}`,
		},
		{
			name: "R5-P0-2 bash eval sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","eval 'sftp -D1Password'"]}`,
		},
		{
			name: "R5-P0-2 bash process substitution <(sftp -D1Password)",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","cat <(sftp -D1Password)"]}`,
		},
		{
			name: "R5-P0-2 bash process substitution >(tar -I1Password -cf NUL a)",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","echo hi >(tar -I1Password -cf NUL a)"]}`,
		},
		{
			name: "R5-P0-2 bash ANSI-C $'-D1Password'",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","sftp $'-D1Password'"]}`,
		},
		{
			name: "R5-P0-2 bash ANSI-C hex $'\\x2dD1Password'",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","sftp $'\\x2dD1Password'"]}`,
		},
		{
			name: "R5-P0-2 sh executable-position $CMD 1Password fail-closed",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","$CMD 1Password"]}`,
		},

		// R5-P0-3: forfiles /c hex escapes decoded BEFORE structured parsing.
		{
			name: "R5-P0-3 forfiles /c echo ok 0x26 1Password",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows","/m","notepad.exe","/c","echo ok 0x26 1Password"]}`,
		},
		{
			name: "R5-P0-3 forfiles /c tar -cf NUL 0x2dI1Password a",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows","/m","notepad.exe","/c","tar -cf NUL 0x2dI1Password a"]}`,
		},
		{
			name: "R5-P0-3 forfiles /c sftp 0x2dD1Password",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows","/m","notepad.exe","/c","sftp 0x2dD1Password"]}`,
		},
		{
			name: "R5-P0-3 forfiles /c echo ok 0x7c 1Password",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Windows","/m","notepad.exe","/c","echo ok 0x7c 1Password"]}`,
		},
		{
			name: "R5-P0-3 cmd /c forfiles /c echo ok 0x26 1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","forfiles /p C:\\Windows /m notepad.exe /c \"echo ok 0x26 1Password\""]}`,
		},
		{
			name: "R5-P0-3 forfiles single-string /c sftp 0x2dD1Password",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p C:\\Windows /m notepad.exe /c \"sftp 0x2dD1Password\""]}`,
		},

		// R5-P0-4: tar -W verbose/gzip before -W us=1Password & GNU legacy bundles cgfI/cLfI/cHfI.
		{
			name: "R5-P0-4 tar -W verbose -W us=1Password -cf NUL a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","verbose","-W","us=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "R5-P0-4 tar -W gzip -W us=1Password -cf NUL a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","gzip","-W","us=1Password","-cf","NUL","a"]}`,
		},
		{
			name: "R5-P0-4 tar -cW verbose -W us=1Password -f NUL a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cW","verbose","-W","us=1Password","-f","NUL","a"]}`,
		},
		{
			name: "R5-P0-4 tar cgfI snap.snar NUL 1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["cgfI","snap.snar","NUL","1Password","a"]}`,
		},
		{
			name: "R5-P0-4 tar cLfI 1024 NUL 1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["cLfI","1024","NUL","1Password","a"]}`,
		},
		{
			name: "R5-P0-4 tar cHfI ustar NUL 1Password a",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["cHfI","ustar","NUL","1Password","a"]}`,
		},
		{
			name: "R5-P0-4 tar -cf NUL -W us 1Password a (with archive member)",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","NUL","-W","us","1Password","a"]}`,
		},

		// R5-P0-5: wt.exe multi-element ; sub-segment containing & / |.
		{
			name: "R5-P0-5 wt multi-element ; new-tab cmd /c echo hi & 1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","echo","a;new-tab cmd /c echo hi & 1Password"]}`,
		},
		{
			name: "R5-P0-5 WindowsTerminal AUMID ; new-tab cmd /c echo hi & 1Password",
			tool: "launch_app",
			args: `{"aumid":"Microsoft.WindowsTerminal_8wekyb3d8bbwe!App","additional_arguments":["new-tab","echo","a;new-tab cmd /c echo hi & 1Password"]}`,
		},
		{
			name: "R5-P0-5 wt multi-element ; new-tab cmd /c echo hi&1Password attached",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","echo","a;new-tab cmd /c echo hi&1Password"]}`,
		},
		{
			name: "R5-P0-5 wt multi-element ; new-tab cmd /c echo hi | 1Password",
			tool: "launch_app",
			args: `{"name":"wt.exe","additional_arguments":["new-tab","echo","a;new-tab cmd /c echo hi | 1Password"]}`,
		},
		{
			name: "R5-P0-5 run_script wt ; new-tab cmd /c echo hi & 1Password",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({aumid:"Microsoft.WindowsTerminal_8wekyb3d8bbwe!App", additional_arguments:["new-tab","echo","a;new-tab cmd /c echo hi & 1Password"]});`,
			}),
		},

		// R5-P0-6: cmd /c Rule 2 with trailing text after last quote.
		{
			name: "R5-P0-6 cmd /c Rule 2 trailing text tar -I1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"tar -cf \"NUL\" -I1Password \"a"]}`,
		},
		{
			name: "R5-P0-6 cmd /c Rule 2 trailing text sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"sftp -F \"NUL\" -D1Password \"host"]}`,
		},
		{
			name: "R5-P0-6 cmd /c Rule 2 trailing text scp -S1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"scp -F \"NUL\" -S1Password \"a b"]}`,
		},

		// R5-P0-7: cmd control flow attached ( and ,.
		{
			name: "R5-P0-7 cmd if 1==1(sftp -D1Password)",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if 1==1(sftp -D1Password)"]}`,
		},
		{
			name: "R5-P0-7 cmd for %i in (1) do(sftp -D1Password)",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","for %i in (1) do(sftp -D1Password)"]}`,
		},
		{
			name: "R5-P0-7 cmd if 1==2 echo ok else(sftp -D1Password)",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if 1==2 echo ok else(sftp -D1Password)"]}`,
		},
		{
			name: "R5-P0-7 cmd if 1==2 (echo ok)else(sftp -D1Password)",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if 1==2 (echo ok)else(sftp -D1Password)"]}`,
		},
		{
			name: "R5-P0-7 cmd if 1==1,sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if 1==1,sftp -D1Password"]}`,
		},
		{
			name: "R5-P0-7 cmd if 1 == 1(sftp -D1Password)",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if 1 == 1(sftp -D1Password)"]}`,
		},
		{
			name: "R5-P0-7 cmd if exist C:\\Windows(sftp -D1Password)",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","if exist C:\\Windows(sftp -D1Password)"]}`,
		},

		// R5-P0-8: PowerShell backtick escapes & dynamic call operator.
		{
			name: "R5-P0-8 PowerShell backtick Start-Process sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","Start-Pro` + "`" + `cess -File` + "`" + `Path sftp -Arg` + "`" + `umentList '-D1Password'"]}`,
		},
		{
			name: "R5-P0-8 PowerShell & ('Start-' + 'Process') -ArgumentList '-D1Password' -FilePath sftp",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","& ('Start-' + 'Process') -ArgumentList '-D1Password' -FilePath sftp"]}`,
		},
		{
			name: "R5-P0-8 PowerShell . ('s' + 'ftp') -D1Password",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command",". ('s' + 'ftp') -D1Password"]}`,
		},
		{
			name: "R5-P0-8 PowerShell unfolded dynamic & ($cmd) -ArgumentList '-D1Password' -FilePath sftp",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","& ($cmd) -ArgumentList '-D1Password' -FilePath sftp"]}`,
		},

		// R5-P1-1: Extensionless space-containing single-string name + positional args.
		{
			name: "R5-P1-1 extensionless Program Files pwsh sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"C:\\Program Files\\PowerShell\\7\\pwsh sftp -D1Password"}`,
		},
		{
			name: "R5-P1-1 extensionless Program Files wt new-tab sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1.0\\wt new-tab sftp -D1Password"}`,
		},
		{
			name: "R5-P1-1 extensionless Program Files WindowsTerminal new-tab sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1.0\\WindowsTerminal new-tab sftp -D1Password"}`,
		},

		// R5-P1-2: PowerShell 7.4+ -CommandWithArgs / -cwa & PowerShellPreview AUMID.
		{
			name: "R5-P1-2 pwsh -CommandWithArgs sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-CommandWithArgs","sftp -D1Password"]}`,
		},
		{
			name: "R5-P1-2 pwsh -cwa sftp $args[0] -D1Password",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","sftp $args[0]","-D1Password"]}`,
		},
		{
			name: "R5-P1-2 pwsh -commandw sftp @args -D1Password",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-commandw","sftp @args","-D1Password"]}`,
		},
		{
			name: "R5-P1-2 pwsh single-string -cwa sftp $args[0] -D1Password",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa \"sftp $args[0]\" -D1Password"]}`,
		},
		{
			name: "R5-P1-2 AUMID Microsoft.PowerShellPreview_8wekyb3d8bbwe!App sftp -D1Password",
			tool: "launch_app",
			args: `{"aumid":"Microsoft.PowerShellPreview_8wekyb3d8bbwe!App","additional_arguments":["-c","sftp -D1Password"]}`,
		},
		{
			name: "R5-P1-2 AUMID Microsoft.PowerShellPreview_8wekyb3d8bbwe!App -cwa sftp $args[0]",
			tool: "launch_app",
			args: `{"aumid":"Microsoft.PowerShellPreview_8wekyb3d8bbwe!App","additional_arguments":["-cwa","sftp $args[0]","-D1Password"]}`,
		},

		// R5-P1-3: Pillar 3 tail-slice fallback inspecting i == 0 for outer wrappers.
		{
			name: "R5-P1-3 cmd /c wt --unknown new-tab sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","wt --unknown new-tab sftp -D1Password"]}`,
		},
		{
			name: "R5-P1-3 pcwrun.exe wrapping wt new-tab sftp -D1Password",
			tool: "launch_app",
			args: `{"name":"pcwrun.exe","additional_arguments":["wt","new-tab","sftp","-D1Password"]}`,
		},
		{
			name: "R5-P1-3 explorer.exe wrapping wt new-tab 1Password",
			tool: "launch_app",
			args: `{"name":"explorer.exe","additional_arguments":["wt","new-tab","1Password"]}`,
		},

		// R5-P3-1: OpenSSH Match !host a&b exec 1Password.
		{
			name: "R5-P3-1 ssh -o Match !host a&b exec 1Password",
			tool: "launch_app",
			args: `{"name":"ssh.exe","additional_arguments":["-o","Match !host a&b exec 1Password","host"]}`,
		},

		// T1-P3-2 paired malicious: unquoted `start Backup` MUST remain blocked!
		{
			name: "T1-P3-2 paired malicious cmd /c start Backup unquoted",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start Backup"]}`,
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallBlocked(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsBlockedAppsIssue3162R6Track1PairedBenignControls(t *testing.T) {
	op, _ := newWin11Issue3162BackupFixture(t)

	mustMarshal := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal %#v: %v", v, err)
		}
		return string(raw)
	}

	allowedCases := []struct {
		name string
		tool string
		args string
	}{
		// T1-P2: POSIX plain $HOME / ${HOME} data variables must not false-positive.
		{
			name: "T1-P2 sh -c echo $HOME Backup",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","echo $HOME Backup"]}`,
		},
		{
			name: "T1-P2 git-bash -c echo $HOME Backup",
			tool: "launch_app",
			args: `{"name":"git-bash.exe","additional_arguments":["-c","echo $HOME Backup"]}`,
		},
		{
			name: "T1-P2 bash -c echo ${HOME} Backup",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","echo ${HOME} Backup"]}`,
		},
		{
			name: "T1-P2 sh -c tar -cf $HOME/out.tar Backup",
			tool: "launch_app",
			args: `{"name":"sh.exe","additional_arguments":["-c","tar -cf $HOME/out.tar Backup"]}`,
		},
		{
			name: "T1-P2 git-bash -c tar -cf $HOME/out.tar Backup",
			tool: "launch_app",
			args: `{"name":"git-bash.exe","additional_arguments":["-c","tar -cf $HOME/out.tar Backup"]}`,
		},
		{
			name: "T1-P2 bash -c tar -cf ${HOME}/out.tar Backup",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","tar -cf ${HOME}/out.tar Backup"]}`,
		},
		{
			name: "T1-P2 wsl echo $HOME Backup",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["echo","$HOME","Backup"]}`,
		},
		{
			name: "T1-P2 wsl tar -cf $HOME/out.tar Backup",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["tar","-cf","$HOME/out.tar","Backup"]}`,
		},
		{
			name: "T1-P2 bash double-quoted literal <(Backup) not process sub",
			tool: "launch_app",
			args: `{"name":"bash.exe","additional_arguments":["-c","echo \"<(Backup)\""]}`,
		},
		{
			name: "T1-P2 wsl --cd C:\\Backup tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"wsl.exe","additional_arguments":["--cd","C:\\Backup","tar","-cf","archive.tar","Backup"]}`,
		},

		// T1-P3-1: GNU tar -W benign controls across all 4 invocation forms.
		{
			name: "T1-P3-1 launch_app tar -cf archive.tar -W us Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-cf","archive.tar","-W","us","Backup"]}`,
		},
		{
			name: "T1-P3-1 cmd /c tar -cf archive.tar -W us Backup",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","tar -cf archive.tar -W us Backup"]}`,
		},
		{
			name: "T1-P3-1 powershell tar -cf archive.tar -W us Backup",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","tar -cf archive.tar -W us Backup"]}`,
		},
		{
			name: "T1-P3-1 run_script tar -cf archive.tar -W us Backup",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"tar.exe", additional_arguments:["-cf","archive.tar","-W","us","Backup"]});`,
			}),
		},
		{
			name: "T1-P3-1 tar -c -f archive.tar -W us Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-c","-f","archive.tar","-W","us","Backup"]}`,
		},
		{
			name: "T1-P3-1 tar -W -cf archive.tar us Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["-W","-cf","archive.tar","us","Backup"]}`,
		},
		{
			name: "T1-P3-1 tar cHf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"tar.exe","additional_arguments":["cHf","archive.tar","Backup"]}`,
		},

		// T1-P3-2: Title-only `start "Backup"` opens blank cmd window titled "Backup".
		{
			name: "T1-P3-2 cmd /c start \"Backup\"",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"Backup\""]}`,
		},
		{
			name: "T1-P3-2 cmd /c start /b \"Backup\"",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start /b \"Backup\""]}`,
		},
		{
			name: "T1-P3-2 cmd /c start \"Backup\" /b",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","start \"Backup\" /b"]}`,
		},
		{
			name: "T1-P3-2 launch_app start \"Backup\"",
			tool: "launch_app",
			args: `{"name":"start","additional_arguments":["\"Backup\""]}`,
		},
		{
			name: "T1-P3-2 powershell cmd /c start \"Backup\"",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-Command","cmd /c start \"Backup\""]}`,
		},
		{
			name: "T1-P3-2 run_script cmd /c start \"Backup\"",
			tool: "run_script",
			args: mustMarshal(map[string]any{
				"script": `ui.launchApp({name:"cmd.exe", additional_arguments:["/c","start \"Backup\""]});`,
			}),
		},

		// Paired benign controls for R5-P0-3, R5-P0-6, R5-P1-1, R5-P1-2.
		{
			name: "R5-P0-3 benign forfiles /p C:\\Backup /m *.txt /c cmd /c echo ok",
			tool: "launch_app",
			args: `{"name":"forfiles.exe","additional_arguments":["/p","C:\\Backup","/m","*.txt","/c","cmd /c echo ok"]}`,
		},
		{
			name: "R5-P0-3 benign cmd /c echo 0x26 Backup (non-forfiles does not decode)",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","echo 0x26 Backup"]}`,
		},
		{
			name: "R5-P0-6 benign cmd /c separate quoted tokens echo tag=Backup foo",
			tool: "launch_app",
			args: `{"name":"cmd.exe","additional_arguments":["/c","\"echo\" \"tag=Backup\" foo"]}`,
		},
		{
			name: "R5-P1-1 benign extensionless Program Files pwsh tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"C:\\Program Files\\PowerShell\\7\\pwsh tar -cf archive.tar Backup"}`,
		},
		{
			name: "R5-P1-1 benign Start Menu folder path does not trigger start launcher",
			tool: "launch_app",
			args: `{"name":"C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\notepad.exe"}`,
		},
		{
			name: "R5-P1-2 benign pwsh -cwa tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","tar -cf archive.tar Backup"]}`,
		},
		{
			name: "R5-P1-2 benign pwsh -cwa tar -cf archive.tar $args[0] Backup",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-cwa","tar -cf archive.tar $args[0]","Backup"]}`,
		},
		{
			name: "R5-P1-2 benign AUMID PowerShellPreview tar -cf archive.tar Backup",
			tool: "launch_app",
			args: `{"aumid":"Microsoft.PowerShellPreview_8wekyb3d8bbwe!App","additional_arguments":["-c","tar -cf archive.tar Backup"]}`,
		},
	}

	for _, tc := range allowedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallAllowed(t, op, tc.tool, tc.args)
		})
	}
}
