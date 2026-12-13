package localtools

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestProbeWindowsShellSlimPrefersNativeRuntimes(t *testing.T) {
	existing := map[string]bool{}
	stat := func(path string) bool { return existing[strings.ToLower(path)] }

	sysPwsh := `C:\Program Files\PowerShell\7\pwsh.exe`
	winPS51 := `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`
	packPwsh := `C:\Users\alice\.lingerx\optional-packs\windows-shell\pwsh\pwsh.exe`
	sysGit := `C:\Program Files\Git\bin\bash.exe`
	userGit := `C:\Users\alice\AppData\Local\Programs\Git\bin\bash.exe`
	wslBash := `C:\Windows\System32\bash.exe`
	packGit := `C:\Users\alice\.lingerx\optional-packs\windows-shell\git-bash\bin\bash.exe`

	env := map[string]string{
		"ProgramFiles": `C:\Program Files`,
		"LOCALAPPDATA": `C:\Users\alice\AppData\Local`,
		"SystemRoot":   `C:\Windows`,
		"PATH":         `C:\Windows\System32`,
	}

	// 1. Fresh Windows with only built-in PowerShell 5.1 and WSL shim:
	//    Reuses Windows PowerShell 5.1, rejects WSL shim, and prompts for `windows-shell` pack because Git Bash is missing.
	existing[strings.ToLower(winPS51)] = true
	existing[strings.ToLower(wslBash)] = true
	probe := probeWindowsShellWithStat(WindowsShellProbeOptions{
		Profile: "slim",
		Env:     env,
	}, stat)
	if !probe.SlimMode {
		t.Fatalf("SlimMode = false, want true")
	}
	if probe.PowerShellPath != winPS51 || probe.PowerShellSource != WindowsShellSourceWindowsPowerShell51 || probe.PowerShell7Available {
		t.Fatalf("PowerShell probe = %+v, want built-in PS 5.1", probe)
	}
	if probe.GitBashPath != "" || probe.GitBashSource != "" {
		t.Fatalf("GitBash probe unexpectedly picked WSL shim: %+v", probe)
	}
	if !probe.NeedsOptionalShellPack || probe.SuggestedPackID != WindowsShellOptionalPackID {
		t.Fatalf("expected NeedsOptionalShellPack=true with windows-shell, got %+v", probe)
	}

	// 2. Per-user Git for Windows installed under %LOCALAPPDATA%\Programs\Git:
	//    Zero optional pack needed when both PowerShell 5.1 and Git Bash are present natively.
	existing[strings.ToLower(userGit)] = true
	probe = probeWindowsShellWithStat(WindowsShellProbeOptions{
		Profile: "slim",
		Env:     env,
	}, stat)
	if probe.GitBashPath != userGit || probe.GitBashSource != WindowsShellSourceSystemGitBash {
		t.Fatalf("per-user Git Bash probe = %+v, want %q", probe, userGit)
	}
	if probe.NeedsOptionalShellPack || probe.SuggestedPackID != "" {
		t.Fatalf("native PS 5.1 + Git Bash should not require windows-shell pack: %+v", probe)
	}

	// 3. System pwsh 7 + ProgramFiles Git Bash beat optional-pack copies in slim mode.
	existing[strings.ToLower(sysPwsh)] = true
	existing[strings.ToLower(sysGit)] = true
	existing[strings.ToLower(packPwsh)] = true
	existing[strings.ToLower(packGit)] = true
	probe = probeWindowsShellWithStat(WindowsShellProbeOptions{
		Profile:            "slim",
		PackPowerShellPath: packPwsh,
		PackGitBashPath:    packGit,
		Env:                env,
	}, stat)
	if probe.PowerShellPath != sysPwsh || probe.PowerShellSource != WindowsShellSourceSystemPwsh || !probe.PowerShell7Available {
		t.Fatalf("slim mode should prefer system pwsh over pack: %+v", probe)
	}
	if probe.GitBashPath != sysGit || probe.GitBashSource != WindowsShellSourceSystemGitBash {
		t.Fatalf("slim mode should prefer system Git Bash over pack: %+v", probe)
	}

	// 4. When host lacks native pwsh/Git Bash, slim mode uses installed `windows-shell` pack.
	delete(existing, strings.ToLower(sysPwsh))
	delete(existing, strings.ToLower(sysGit))
	delete(existing, strings.ToLower(userGit))
	probe = probeWindowsShellWithStat(WindowsShellProbeOptions{
		Profile:            "slim",
		PackPowerShellPath: packPwsh,
		PackGitBashPath:    packGit,
		Env:                env,
	}, stat)
	if probe.PowerShellPath != packPwsh || probe.PowerShellSource != WindowsShellSourcePackPwsh {
		t.Fatalf("slim mode should use installed windows-shell pwsh pack: %+v", probe)
	}
	if probe.GitBashPath != packGit || probe.GitBashSource != WindowsShellSourcePackGitBash {
		t.Fatalf("slim mode should use installed windows-shell git-bash pack: %+v", probe)
	}
	if probe.NeedsOptionalShellPack {
		t.Fatalf("installed windows-shell pack should satisfy shell requirements: %+v", probe)
	}
}

func TestResolveWindowsGitBashSlimPrefersHostOverBundled(t *testing.T) {
	existing := map[string]bool{}
	stat := func(path string) bool { return existing[strings.ToLower(path)] }

	bundled := `C:\Linger\resources\runtime\git-bash\bin\bash.exe`
	sysGit := `C:\Program Files\Git\bin\bash.exe`
	existing[strings.ToLower(bundled)] = true
	existing[strings.ToLower(sysGit)] = true

	slimEnv := map[string]string{
		"LINGER_PACKAGE_PROFILE": "slim",
		"ProgramFiles":           `C:\Program Files`,
	}
	if got := resolveWindowsGitBashWithStat(bundled, slimEnv, stat); got != sysGit {
		t.Fatalf("slim ResolveWindowsGitBash = %q, want host %q", got, sysGit)
	}

	fullEnv := map[string]string{
		"LINGER_PACKAGE_PROFILE": "offline-full",
		"ProgramFiles":           `C:\Program Files`,
	}
	if got := resolveWindowsGitBashWithStat(bundled, fullEnv, stat); got != bundled {
		t.Fatalf("offline-full ResolveWindowsGitBash = %q, want bundled %q", got, bundled)
	}
}

func TestInstalledAcceptsSlimToolsManifestAndOptionalPacksOverlay(t *testing.T) {
	root := t.TempDir()
	toolsDir := filepath.Join(root, "cli", "computer-tools")
	piExt := filepath.Join(toolsDir, "extensions", "pi-mcp.mjs")
	piBin := filepath.Join(toolsDir, "bin", "pi.exe")
	nodeBin := filepath.Join(root, "runtime", "bin", "node.exe")
	for _, f := range []string{piExt, piBin, nodeBin} {
		if err := os.MkdirAll(filepath.Dir(f), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(f, []byte("ok"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	manifest := map[string]any{
		"schema_version": 1,
		"profile":        "slim",
		"optional_packs": []string{"computer-use"},
		"versions": map[string]string{
			"playwright": "0.0.86",
			"pi":         "1.5.2",
			"cua":        "0.35.4",
			"quickjs":    "3.6.2",
		},
		"playwright_entry": "",
		"pi_extension":     "extensions/pi-mcp.mjs",
		"pi_entry":         "bin/pi.exe",
		"cua_entry":        "",
		"assets": []map[string]any{
			{"path": "bin/pi.exe", "size_bytes": 2},
			{"path": "extensions/pi-mcp.mjs", "size_bytes": 2},
		},
	}
	raw, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(toolsDir, "manifest.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}

	exe := filepath.Join(root, "computer", "linger-computer-daemon.exe")
	// 1. Slim mode without optional packs installed: boots cleanly with Pi core only.
	t.Setenv("LINGER_OPTIONAL_PACKS_DIR", "")
	inst, err := Installed(exe)
	if err != nil || inst == nil {
		t.Fatalf("Installed(slim) = %+v, err=%v", inst, err)
	}
	if inst.Profile != "slim" || inst.PlaywrightEntry != "" || inst.CuaPath != "" || inst.PowerShellPath != "" || inst.GitBashPath != "" {
		t.Fatalf("unexpected slim installation without optional packs: %+v", inst)
	}

	// 2. After installing `computer-use` and `windows-shell` optional packs: daemon picks them up automatically.
	packsDir := filepath.Join(root, "optional-packs")
	packPlaywright := filepath.Join(packsDir, "computer-use", "node_modules", "@playwright", "mcp", "cli.js")
	packCua := filepath.Join(packsDir, "computer-use", "cua", "cua-driver.exe")
	packPwsh := filepath.Join(packsDir, "windows-shell", "pwsh", "pwsh.exe")
	packGitBash := filepath.Join(packsDir, "windows-shell", "git-bash", "bin", "bash.exe")
	for _, f := range []string{packPlaywright, packCua, packPwsh, packGitBash} {
		if err := os.MkdirAll(filepath.Dir(f), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(f, []byte("ok"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("LINGER_OPTIONAL_PACKS_DIR", packsDir)
	inst, err = Installed(exe)
	if err != nil || inst == nil {
		t.Fatalf("Installed(slim + packs) = %+v, err=%v", inst, err)
	}
	if inst.PlaywrightEntry != packPlaywright || inst.CuaPath != packCua || inst.PowerShellPath != packPwsh || inst.GitBashPath != packGitBash {
		t.Fatalf("expected optional pack overlays to resolve, got %+v", inst)
	}
}
