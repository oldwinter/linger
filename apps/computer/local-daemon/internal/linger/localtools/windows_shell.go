package localtools

import (
	"os"
	"strings"
)

const (
	// WindowsShellSourceSystemPwsh indicates a host-installed PowerShell 7 (`pwsh.exe`).
	WindowsShellSourceSystemPwsh = "system-pwsh"
	// WindowsShellSourcePackPwsh indicates PowerShell 7 installed via the optional `windows-shell` pack.
	WindowsShellSourcePackPwsh = "pack-pwsh"
	// WindowsShellSourceBundledPwsh indicates PowerShell 7 bundled in an offline-full build.
	WindowsShellSourceBundledPwsh = "bundled-pwsh" //nolint:gosec // G101: PowerShell source label constant, not a credential
	// WindowsShellSourceWindowsPowerShell51 indicates built-in Windows PowerShell 5.1 (`powershell.exe`).
	WindowsShellSourceWindowsPowerShell51 = "windows-powershell-5.1"

	// WindowsShellSourceSystemGitBash indicates a host-installed Git for Windows `bash.exe`.
	WindowsShellSourceSystemGitBash = "system-git-bash"
	// WindowsShellSourcePackGitBash indicates PortableGit installed via the optional `windows-shell` pack.
	WindowsShellSourcePackGitBash = "pack-git-bash"
	// WindowsShellSourceBundledGitBash indicates PortableGit bundled in an offline-full build.
	WindowsShellSourceBundledGitBash = "bundled-git-bash"

	// WindowsShellOptionalPackID matches the Wave 2B/Wave 3 `components[]` manifest id.
	WindowsShellOptionalPackID = "windows-shell"
)

// WindowsShellProbeOptions configures native-first shell environment probing on Windows.
type WindowsShellProbeOptions struct {
	Profile               string
	BundledPowerShellPath string
	BundledGitBashPath    string
	PackPowerShellPath    string
	PackGitBashPath       string
	Env                   map[string]string
}

// WindowsShellProbe reports the detected Windows PowerShell and Git Bash runtimes
// and whether the user needs the on-demand `windows-shell` capability pack.
type WindowsShellProbe struct {
	SlimMode               bool     `json:"slimMode"`
	PowerShellPath         string   `json:"powerShellPath"`
	PowerShellSource       string   `json:"powerShellSource"`
	PowerShell7Available   bool     `json:"powerShell7Available"`
	GitBashPath            string   `json:"gitBashPath"`
	GitBashSource          string   `json:"gitBashSource"`
	NeedsOptionalShellPack bool     `json:"needsOptionalShellPack"`
	MissingTools           []string `json:"missingTools,omitempty"`
	SuggestedPackID        string   `json:"suggestedPackId,omitempty"`
}

func isSlimProfile(profile string, env map[string]string) bool {
	trimmed := strings.ToLower(strings.TrimSpace(profile))
	if trimmed == "" {
		trimmed = strings.ToLower(strings.TrimSpace(envLookupFold(env, "LINGER_PACKAGE_PROFILE")))
	}
	return trimmed == "slim"
}

func splitSearchPath(pathValue string) []string {
	if pathValue == "" {
		return nil
	}
	sep := ";"
	if !strings.Contains(pathValue, ";") && strings.Contains(pathValue, ":") && !strings.Contains(pathValue, `\`) {
		sep = ":"
	}
	parts := strings.Split(pathValue, sep)
	out := make([]string, 0, len(parts))
	for _, entry := range parts {
		dir := strings.Trim(strings.TrimSpace(entry), `"`)
		if dir != "" {
			out = append(out, dir)
		}
	}
	return out
}

func findSystemPowerShell7(env map[string]string, exists func(string) bool) string {
	for _, dir := range splitSearchPath(envLookupFold(env, "PATH")) {
		candidate := joinWindowsChildPath(dir, "pwsh.exe")
		if exists(candidate) {
			return candidate
		}
	}
	for _, rootKey := range []string{"ProgramFiles", "ProgramFiles(x86)"} {
		root := envLookupFold(env, rootKey)
		if root == "" {
			continue
		}
		candidate := joinWindowsChildPath(root, "PowerShell", "7", "pwsh.exe")
		if exists(candidate) {
			return candidate
		}
	}
	if localAppData := envLookupFold(env, "LOCALAPPDATA"); localAppData != "" {
		candidate := joinWindowsChildPath(localAppData, "Microsoft", "WindowsApps", "pwsh.exe")
		if exists(candidate) {
			return candidate
		}
	}
	return ""
}

func findWindowsPowerShell51(env map[string]string, exists func(string) bool) string {
	for _, key := range []string{"SystemRoot", "WINDIR"} {
		root := envLookupFold(env, key)
		if root == "" {
			continue
		}
		candidate := joinWindowsChildPath(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
		if exists(candidate) {
			return candidate
		}
	}
	fallback := `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`
	if exists(fallback) {
		return fallback
	}
	return ""
}

func findSystemGitBash(env map[string]string, exists func(string) bool) string {
	for _, rootKey := range []string{"ProgramFiles", "ProgramFiles(x86)"} {
		root := envLookupFold(env, rootKey)
		if root == "" {
			continue
		}
		candidate := joinWindowsChildPath(root, "Git", "bin", "bash.exe")
		if exists(candidate) {
			return candidate
		}
	}
	if localAppData := envLookupFold(env, "LOCALAPPDATA"); localAppData != "" {
		candidate := joinWindowsChildPath(localAppData, "Programs", "Git", "bin", "bash.exe")
		if exists(candidate) {
			return candidate
		}
	}
	for _, dir := range splitSearchPath(envLookupFold(env, "PATH")) {
		candidate := joinWindowsChildPath(dir, "bash.exe")
		if IsLegacyWSLBashPath(candidate) {
			continue
		}
		if exists(candidate) {
			return candidate
		}
	}
	return ""
}

// ProbeWindowsShell inspects the host Windows environment for PowerShell 7
// (`pwsh.exe`), built-in Windows PowerShell 5.1 (`powershell.exe`), and native
// Git for Windows (`bash.exe`, excluding WSL shims).
//
// In `slim` mode, host-installed shells take priority over optional-pack or
// bundled copies; `NeedsOptionalShellPack` is set only when the host lacks a
// usable Git Bash or PowerShell runtime and no optional pack is installed.
func ProbeWindowsShell(opts WindowsShellProbeOptions) WindowsShellProbe {
	return probeWindowsShellWithStat(opts, isRegularFile)
}

func probeWindowsShellWithStat(opts WindowsShellProbeOptions, exists func(string) bool) WindowsShellProbe {
	env := opts.Env
	if env == nil {
		env = map[string]string{}
	}
	slim := isSlimProfile(opts.Profile, env)
	bundledPwsh := strings.TrimSpace(opts.BundledPowerShellPath)
	packPwsh := strings.TrimSpace(opts.PackPowerShellPath)
	bundledGit := strings.TrimSpace(opts.BundledGitBashPath)
	packGit := strings.TrimSpace(opts.PackGitBashPath)

	var psPath, psSource string
	var ps7 bool
	if slim {
		switch {
		case findSystemPowerShell7(env, exists) != "":
			psPath = findSystemPowerShell7(env, exists)
			psSource = WindowsShellSourceSystemPwsh
			ps7 = true
		case packPwsh != "" && exists(packPwsh):
			psPath = packPwsh
			psSource = WindowsShellSourcePackPwsh
			ps7 = true
		case bundledPwsh != "" && exists(bundledPwsh):
			psPath = bundledPwsh
			psSource = WindowsShellSourceBundledPwsh
			ps7 = true
		default:
			if ps51 := findWindowsPowerShell51(env, exists); ps51 != "" {
				psPath = ps51
				psSource = WindowsShellSourceWindowsPowerShell51
			}
		}
	} else {
		switch {
		case bundledPwsh != "" && exists(bundledPwsh):
			psPath = bundledPwsh
			psSource = WindowsShellSourceBundledPwsh
			ps7 = true
		case findSystemPowerShell7(env, exists) != "":
			psPath = findSystemPowerShell7(env, exists)
			psSource = WindowsShellSourceSystemPwsh
			ps7 = true
		case packPwsh != "" && exists(packPwsh):
			psPath = packPwsh
			psSource = WindowsShellSourcePackPwsh
			ps7 = true
		default:
			if ps51 := findWindowsPowerShell51(env, exists); ps51 != "" {
				psPath = ps51
				psSource = WindowsShellSourceWindowsPowerShell51
			}
		}
	}

	var gitPath, gitSource string
	if slim {
		switch {
		case findSystemGitBash(env, exists) != "":
			gitPath = findSystemGitBash(env, exists)
			gitSource = WindowsShellSourceSystemGitBash
		case packGit != "" && !IsLegacyWSLBashPath(packGit) && exists(packGit):
			gitPath = packGit
			gitSource = WindowsShellSourcePackGitBash
		case bundledGit != "" && !IsLegacyWSLBashPath(bundledGit) && exists(bundledGit):
			gitPath = bundledGit
			gitSource = WindowsShellSourceBundledGitBash
		}
	} else {
		switch {
		case bundledGit != "" && !IsLegacyWSLBashPath(bundledGit) && exists(bundledGit):
			gitPath = bundledGit
			gitSource = WindowsShellSourceBundledGitBash
		case findSystemGitBash(env, exists) != "":
			gitPath = findSystemGitBash(env, exists)
			gitSource = WindowsShellSourceSystemGitBash
		case packGit != "" && !IsLegacyWSLBashPath(packGit) && exists(packGit):
			gitPath = packGit
			gitSource = WindowsShellSourcePackGitBash
		}
	}

	var missing []string
	if gitPath == "" {
		missing = append(missing, "git-bash")
	}
	if psPath == "" {
		missing = append(missing, "powershell")
	}
	needsPack := len(missing) > 0
	suggested := ""
	if needsPack {
		suggested = WindowsShellOptionalPackID
	}
	return WindowsShellProbe{
		SlimMode:               slim,
		PowerShellPath:         psPath,
		PowerShellSource:       psSource,
		PowerShell7Available:   ps7,
		GitBashPath:            gitPath,
		GitBashSource:          gitSource,
		NeedsOptionalShellPack: needsPack,
		MissingTools:           missing,
		SuggestedPackID:        suggested,
	}
}

// ResolveWindowsPowerShell returns the highest-priority usable PowerShell
// executable on Windows and its source classification.
func ResolveWindowsPowerShell(bundledPath string, env map[string]string) (string, string) {
	probe := ProbeWindowsShell(WindowsShellProbeOptions{
		BundledPowerShellPath: bundledPath,
		Env:                   env,
	})
	return probe.PowerShellPath, probe.PowerShellSource
}

// OptionalPacksDirectory returns the optional capability packs directory when
// configured via LINGER_OPTIONAL_PACKS_DIR or present under `<root>/extensions`.
func OptionalPacksDirectory(root string) string {
	if override := strings.TrimSpace(os.Getenv("LINGER_OPTIONAL_PACKS_DIR")); override != "" {
		return override
	}
	return ""
}
