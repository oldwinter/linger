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
	t.Setenv("HOME", root)
	t.Setenv("USERPROFILE", root)
	t.Setenv("LINGER_HOME", filepath.Join(root, ".lingerx"))
	t.Setenv("LINGER_OPTIONAL_PACKS_DIR", "")
	t.Setenv("LINGER_INSTALL_EXTENSIONS_DIR", "")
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

func TestOptionalPacksDirectoryPriorityAndExistence(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	lingerHome := filepath.Join(base, "custom-linger-home")
	installDir := filepath.Join(base, "Programs", "LingerX")
	resourcesRoot := filepath.Join(installDir, "resources")
	if err := os.MkdirAll(resourcesRoot, 0o700); err != nil {
		t.Fatal(err)
	}

	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	t.Setenv("LINGER_HOME", lingerHome)
	t.Setenv("LINGER_OPTIONAL_PACKS_DIR", filepath.Join(base, "does-not-exist"))
	t.Setenv("LINGER_INSTALL_EXTENSIONS_DIR", "")

	// 1. None exist on disk -> returns "" (never points to a missing path).
	if got := OptionalPacksDirectory(resourcesRoot); got != "" {
		t.Fatalf("OptionalPacksDirectory with no existing dirs = %q, want empty", got)
	}

	// 2. ~/.lingerx/optional-packs fallback.
	homePacks := filepath.Join(homeDir, ".lingerx", "optional-packs")
	if err := os.MkdirAll(homePacks, 0o700); err != nil {
		t.Fatal(err)
	}
	if got := OptionalPacksDirectory(resourcesRoot); got != homePacks {
		t.Fatalf("OptionalPacksDirectory home fallback = %q, want %q", got, homePacks)
	}

	// 3. LINGER_HOME/optional-packs beats ~/.lingerx/optional-packs.
	lingerHomePacks := filepath.Join(lingerHome, "optional-packs")
	if err := os.MkdirAll(lingerHomePacks, 0o700); err != nil {
		t.Fatal(err)
	}
	if got := OptionalPacksDirectory(resourcesRoot); got != lingerHomePacks {
		t.Fatalf("OptionalPacksDirectory LINGER_HOME fallback = %q, want %q", got, lingerHomePacks)
	}

	// 4. <filepath.Dir(root)>/extensions (<installDir>/extensions) beats home fallbacks.
	installExt := filepath.Join(installDir, "extensions")
	if err := os.MkdirAll(installExt, 0o700); err != nil {
		t.Fatal(err)
	}
	if got := OptionalPacksDirectory(resourcesRoot); got != installExt {
		t.Fatalf("OptionalPacksDirectory parent extensions = %q, want %q", got, installExt)
	}

	// 5. <root>/extensions beats <filepath.Dir(root)>/extensions.
	rootExt := filepath.Join(resourcesRoot, "extensions")
	if err := os.MkdirAll(rootExt, 0o700); err != nil {
		t.Fatal(err)
	}
	if got := OptionalPacksDirectory(resourcesRoot); got != rootExt {
		t.Fatalf("OptionalPacksDirectory root extensions = %q, want %q", got, rootExt)
	}

	// 6. Existing LINGER_OPTIONAL_PACKS_DIR beats everything else.
	explicitPacks := filepath.Join(base, "explicit-packs")
	if err := os.MkdirAll(explicitPacks, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LINGER_OPTIONAL_PACKS_DIR", explicitPacks)
	if got := OptionalPacksDirectory(resourcesRoot); got != explicitPacks {
		t.Fatalf("OptionalPacksDirectory explicit override = %q, want %q", got, explicitPacks)
	}
}

func TestInstalledDiscoversWindowsWebInstallerExtensionsDirectory(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	installDir := filepath.Join(base, "Programs", "LingerX")
	resourcesRoot := filepath.Join(installDir, "resources")
	toolsDir := filepath.Join(resourcesRoot, "cli", "computer-tools")
	piExt := filepath.Join(toolsDir, "extensions", "pi-mcp.mjs")
	piBin := filepath.Join(toolsDir, "bin", "pi.exe")
	nodeBin := filepath.Join(resourcesRoot, "runtime", "bin", "node.exe")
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
		"optional_packs": []string{"computer-use", "windows-shell"},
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

	// Web Installer places optional packs under <installDir>/extensions/<packId>.
	extDir := filepath.Join(installDir, "extensions")
	extPlaywright := filepath.Join(extDir, "computer-use", "node_modules", "@playwright", "mcp", "cli.js")
	extCua := filepath.Join(extDir, "computer-use", "cua", "cua-driver.exe")
	extPwsh := filepath.Join(extDir, "windows-shell", "pwsh", "pwsh.exe")
	extGitBash := filepath.Join(extDir, "windows-shell", "git-bash", "bin", "bash.exe")
	for _, f := range []string{extPlaywright, extCua, extPwsh, extGitBash} {
		if err := os.MkdirAll(filepath.Dir(f), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(f, []byte("ok"), 0o700); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Daemon running directly from <installDir>/resources/computer/ without LINGER_OPTIONAL_PACKS_DIR.
	t.Setenv("HOME", filepath.Join(base, "home"))
	t.Setenv("USERPROFILE", filepath.Join(base, "home"))
	t.Setenv("LINGER_HOME", filepath.Join(base, "home", ".lingerx"))
	t.Setenv("LINGER_OPTIONAL_PACKS_DIR", "")
	t.Setenv("LINGER_INSTALL_EXTENSIONS_DIR", "")
	exe := filepath.Join(resourcesRoot, "computer", "linger-computer-daemon.exe")
	inst, err := Installed(exe)
	if err != nil || inst == nil {
		t.Fatalf("Installed(web-installer extensions) = %+v, err=%v", inst, err)
	}
	if inst.PlaywrightEntry != extPlaywright || inst.CuaPath != extCua || inst.PowerShellPath != extPwsh || inst.GitBashPath != extGitBash {
		t.Fatalf("expected <installDir>/extensions overlays to resolve automatically, got %+v", inst)
	}

	// 2. Daemon running from V2 staged runtime with LINGER_OPTIONAL_PACKS_DIR pointing
	//    to ~/.lingerx/optional-packs (only containing voice) + LINGER_INSTALL_EXTENSIONS_DIR
	//    pointing to <installDir>/extensions -> still discovers computer-use and windows-shell.
	inAppPacks := filepath.Join(base, "home", ".lingerx", "optional-packs")
	if err := os.MkdirAll(filepath.Join(inAppPacks, "voice"), 0o700); err != nil {
		t.Fatal(err)
	}
	stagedRoot := filepath.Join(base, "home", ".lingerx", "runtime", "staged")
	stagedNode := filepath.Join(stagedRoot, "runtime", "bin", "node.exe")
	if err := os.MkdirAll(filepath.Dir(stagedNode), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stagedNode, []byte("ok"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LINGER_COMPUTER_TOOLS_DIR", toolsDir)
	t.Setenv("LINGER_TOOLS_NODE_PATH", stagedNode)
	t.Setenv("LINGER_OPTIONAL_PACKS_DIR", inAppPacks)
	t.Setenv("LINGER_INSTALL_EXTENSIONS_DIR", extDir)
	stagedExe := filepath.Join(stagedRoot, "daemon", "linger-computer-daemon.exe")
	inst, err = Installed(stagedExe)
	if err != nil || inst == nil {
		t.Fatalf("Installed(staged + split packs) = %+v, err=%v", inst, err)
	}
	if inst.PlaywrightEntry != extPlaywright || inst.CuaPath != extCua || inst.PowerShellPath != extPwsh || inst.GitBashPath != extGitBash {
		t.Fatalf("expected split in-app + web-installer overlays to resolve, got %+v", inst)
	}
}
