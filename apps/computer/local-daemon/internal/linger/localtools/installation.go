package localtools

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// quickJSAssets are the engine files the UI runtime loads directly. The
// bundler owns the engine's complete file list.
var quickJSAssets = []string{
	"node_modules/quickjs-wasi/quickjs.wasm",
	"node_modules/quickjs-wasi/dist/index.js",
}

type Installation struct {
	NodePath, PlaywrightEntry, PiExtension, PiEntry, PiVersion, CuaPath string
	// Profile records the build profile of the staged tools (`slim` or `offline-full`).
	Profile string
	// PowerShellPath holds the bundled or optional-pack PowerShell 7 executable
	// on Windows when present under resources/runtime/pwsh/pwsh.exe or the
	// installed `windows-shell` optional pack.
	PowerShellPath string
	// GitBashPath holds the bundled or optional-pack PortableGit bash.exe on
	// Windows when present under resources/runtime/git-bash/bin/bash.exe or the
	// installed `windows-shell` optional pack.
	GitBashPath string
}

func cuaEntry(executable string) string {
	if strings.HasSuffix(executable, ".exe") {
		return "cua/cua-driver.exe"
	}
	return "cua/cua-driver"
}

func piEntry(executable string) string {
	if strings.HasSuffix(executable, ".exe") {
		return "bin/pi.exe"
	}
	return "bin/pi"
}

// osMetadataFile reports a file that a file manager writes into any directory it
// opens, such as Finder's .DS_Store. It names no tool, so it is not an asset.
func osMetadataFile(name string) bool {
	return (strings.HasPrefix(name, "._") && len(name) > 2) || strings.EqualFold(name, ".DS_Store") || strings.EqualFold(name, "Thumbs.db") || strings.EqualFold(name, "desktop.ini")
}

// ToolsDirectory is where Installed looks for the tools: LINGER_COMPUTER_TOOLS_DIR
// when explicitly provided by the V2 Desktop release orchestrator, otherwise
// cli/computer-tools two folders above the executable. The Desktop app's daemon
// runs from resources/computer/, so its tools are resources/cli/computer-tools.
func ToolsDirectory(executable string) string {
	if override := strings.TrimSpace(os.Getenv("LINGER_COMPUTER_TOOLS_DIR")); override != "" {
		return override
	}
	return filepath.Join(filepath.Dir(filepath.Dir(executable)), "cli", "computer-tools")
}

// resolveNodeRuntime returns the Node.js binary for Computer tools.
// V2 sets LINGER_TOOLS_NODE_PATH so Desktop shares a single Node.js 26 runtime
// across local services and Computer tools instead of bundling Node twice.
func resolveNodeRuntime(root, executable string) string {
	if override := strings.TrimSpace(os.Getenv("LINGER_TOOLS_NODE_PATH")); override != "" {
		return override
	}
	node := filepath.Join(root, "runtime", "bin", "node")
	if strings.HasSuffix(executable, ".exe") {
		node += ".exe"
	}
	return node
}

func resolveWindowsRuntimeDir() string {
	if raw, ok := os.LookupEnv("LINGER_WINDOWS_RUNTIME_DIR"); ok {
		trimmed := strings.TrimSpace(raw)
		if trimmed != "" && filepath.IsAbs(trimmed) {
			return filepath.Clean(trimmed)
		}
	}
	return ""
}

// Installed resolves only sibling release assets and verifies their frozen
// manifest. An unbundled development daemon has no implicit PATH fallback.
func Installed(executable string) (*Installation, error) {
	root := filepath.Dir(filepath.Dir(executable))
	// An installed bundle links cli/computer-tools to its verified deps
	// directory; the checks below apply to the files it points at.
	tools, err := filepath.EvalSymlinks(ToolsDirectory(executable))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(filepath.Join(tools, "manifest.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var manifest struct {
		Version    int                                           `json:"schema_version"`
		Profile    string                                        `json:"profile"`
		Versions   struct{ Playwright, Pi, Cua, QuickJS string } `json:"versions"`
		Playwright string                                        `json:"playwright_entry"`
		Pi         string                                        `json:"pi_extension"`
		PiEntry    string                                        `json:"pi_entry"`
		Cua        string                                        `json:"cua_entry"`
		Assets     []struct {
			Path string `json:"path"`
			Size int64  `json:"size_bytes"`
		} `json:"assets"`
	}
	if json.Unmarshal(data, &manifest) != nil || manifest.Version != 1 || manifest.Versions.Playwright != "0.0.86" || manifest.Versions.Pi != "1.5.2" || manifest.Versions.Cua != "0.84.1" || manifest.Versions.QuickJS != "3.6.2" || manifest.Pi != "extensions/pi-mcp.mjs" || manifest.PiEntry != piEntry(executable) || (manifest.Cua != "" && manifest.Cua != cuaEntry(executable)) {
		return nil, errors.New("managed Computer tool manifest is invalid")
	}
	isSlim := strings.EqualFold(strings.TrimSpace(manifest.Profile), "slim")
	if isSlim {
		if manifest.Playwright != "" && manifest.Playwright != "node_modules/@playwright/mcp/cli.js" {
			return nil, errors.New("managed Computer tool manifest is invalid")
		}
	} else if manifest.Playwright != "node_modules/@playwright/mcp/cli.js" {
		return nil, errors.New("managed Computer tool manifest is invalid")
	}
	seen := map[string]bool{}
	for _, asset := range manifest.Assets {
		if asset.Path == "" || strings.Contains(asset.Path, "\\") || filepath.IsAbs(asset.Path) || filepath.ToSlash(filepath.Clean(asset.Path)) != asset.Path || strings.HasPrefix(asset.Path, "../") || seen[asset.Path] {
			return nil, errors.New("managed Computer tool asset path is invalid")
		}
		seen[asset.Path] = true
		path := filepath.Join(tools, filepath.FromSlash(asset.Path))
		// Release assets are files, not links to another installation.
		for current := path; current != tools; current = filepath.Dir(current) {
			info, e := os.Lstat(current)
			if e != nil || info.Mode()&os.ModeSymlink != 0 {
				return nil, errors.New("managed Computer tool asset is unavailable")
			}
		}
		// The installer verified every asset digest. Reading thousands of
		// files here made antivirus scan each one before the control socket
		// opened, so first setup on Windows outlasted the start timeout.
		info, e := os.Lstat(path)
		if e != nil || !info.Mode().IsRegular() || info.Size() != asset.Size {
			return nil, errors.New("managed Computer tool asset size mismatch")
		}
	}
	requiredEntries := []string{manifest.Pi, manifest.PiEntry}
	if !isSlim {
		requiredEntries = append(requiredEntries, manifest.Playwright)
		requiredEntries = append(requiredEntries, quickJSAssets...)
	}
	for _, entry := range requiredEntries {
		if !seen[entry] {
			return nil, errors.New("managed Computer tool entrypoint is missing")
		}
	}
	if err := filepath.WalkDir(tools, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			return nil
		}
		relative, err := filepath.Rel(tools, path)
		if err != nil {
			return err
		}
		relative = filepath.ToSlash(relative)
		if entry.Type().IsRegular() && (seen[relative] || relative == "manifest.json" || osMetadataFile(entry.Name())) {
			return nil
		}
		return fmt.Errorf("managed Computer tools contain an unlisted asset: %s", relative)
	}); err != nil {
		return nil, err
	}
	node := resolveNodeRuntime(root, executable)
	if info, e := os.Stat(node); e != nil || !info.Mode().IsRegular() {
		return nil, errors.New("managed Computer tools require the bundled Node runtime")
	}
	installedProfile := "offline-full"
	if isSlim {
		installedProfile = "slim"
	}
	installed := &Installation{
		NodePath:    node,
		PiExtension: filepath.Join(tools, filepath.FromSlash(manifest.Pi)),
		PiEntry:     filepath.Join(tools, filepath.FromSlash(manifest.PiEntry)),
		PiVersion:   manifest.Versions.Pi,
		Profile:     installedProfile,
	}
	if manifest.Playwright != "" {
		installed.PlaywrightEntry = filepath.Join(tools, filepath.FromSlash(manifest.Playwright))
	}
	packRoots := []string{root}
	if toolsRoot := filepath.Dir(filepath.Dir(tools)); toolsRoot != root {
		packRoots = append(packRoots, toolsRoot)
	}
	packDirs := optionalPackDirectories(packRoots...)
	if installed.PlaywrightEntry == "" {
		for _, packsDir := range packDirs {
			packPlaywright := filepath.Join(packsDir, "computer-use", "node_modules", "@playwright", "mcp", "cli.js")
			if isRegularFile(packPlaywright) {
				installed.PlaywrightEntry = packPlaywright
				break
			}
		}
	}
	if strings.HasSuffix(strings.ToLower(executable), ".exe") {
		roots := []string{root}
		// When the daemon runs from an externalized V2 store directory and
		// LINGER_COMPUTER_TOOLS_DIR points back to resources/cli/computer-tools,
		// keep resolving Shell-bundled runtimes under resources/runtime/.
		if toolsRoot := filepath.Dir(filepath.Dir(tools)); toolsRoot != root {
			roots = append(roots, toolsRoot)
		}
		var pwshCandidates []string
		var gitBashCandidates []string
		if winRuntimeDir := resolveWindowsRuntimeDir(); winRuntimeDir != "" {
			pwshCandidates = append(pwshCandidates, filepath.Join(winRuntimeDir, "pwsh", "pwsh.exe"))
			gitBashCandidates = append(gitBashCandidates, filepath.Join(winRuntimeDir, "git-bash", "bin", "bash.exe"))
		}
		for _, candidateRoot := range roots {
			pwshCandidates = append(pwshCandidates, filepath.Join(candidateRoot, "runtime", "pwsh", "pwsh.exe"))
			gitBashCandidates = append(gitBashCandidates, filepath.Join(candidateRoot, "runtime", "git-bash", "bin", "bash.exe"))
		}
		for _, pwsh := range pwshCandidates {
			if info, e := os.Stat(pwsh); e == nil && info.Mode().IsRegular() {
				installed.PowerShellPath = pwsh
				break
			}
		}
		if installed.PowerShellPath == "" {
			for _, packsDir := range packDirs {
				packPwsh := filepath.Join(packsDir, WindowsShellOptionalPackID, "pwsh", "pwsh.exe")
				if isRegularFile(packPwsh) {
					installed.PowerShellPath = packPwsh
					break
				}
			}
		}
		for _, gitBash := range gitBashCandidates {
			if info, e := os.Stat(gitBash); e == nil && info.Mode().IsRegular() {
				installed.GitBashPath = gitBash
				break
			}
		}
		if installed.GitBashPath == "" {
			for _, packsDir := range packDirs {
				packGitBash := filepath.Join(packsDir, WindowsShellOptionalPackID, "git-bash", "bin", "bash.exe")
				if isRegularFile(packGitBash) {
					installed.GitBashPath = packGitBash
					break
				}
			}
		}
	}
	if manifest.Cua != "" {
		// macOS drives the desktop through the signed application.
		if !seen[manifest.Cua] || (manifest.Cua == "cua/cua-driver" && !seen["cua/CuaDriver.app/Contents/MacOS/cua-driver"]) {
			return nil, errors.New("signed Cua application is missing")
		}
		installed.CuaPath = filepath.Join(tools, manifest.Cua)
	} else {
		for _, packsDir := range packDirs {
			packCua := filepath.Join(packsDir, "computer-use", filepath.FromSlash(cuaEntry(executable)))
			if isRegularFile(packCua) {
				installed.CuaPath = packCua
				break
			}
		}
	}
	return installed, nil
}

// IsLegacyWSLBashPath reports whether path points to a Windows WSL shim
// (`System32\bash.exe`, `SysWOW64\bash.exe`, or `WindowsApps\bash.exe`)
// rather than a native Git for Windows / MSYS2 bash binary.
func IsLegacyWSLBashPath(path string) bool {
	normalized := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(path), "/", `\`))
	return strings.HasSuffix(normalized, `\windows\system32\bash.exe`) ||
		strings.HasSuffix(normalized, `\windows\syswow64\bash.exe`) ||
		strings.HasSuffix(normalized, `\microsoft\windowsapps\bash.exe`)
}

// ResolveWindowsGitBash returns the highest-priority usable native Git Bash
// executable on Windows: bundled PortableGit first, then standard Git for
// Windows install directories, then the first non-WSL bash.exe on PATH.
// Returns "" when no usable Git Bash is available.
func ResolveWindowsGitBash(bundledPath string, env map[string]string) string {
	return resolveWindowsGitBashWithStat(bundledPath, env, isRegularFile)
}

func isRegularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

func envLookupFold(env map[string]string, target string) string {
	if value, ok := env[target]; ok && strings.TrimSpace(value) != "" {
		return strings.TrimSpace(value)
	}
	for key, value := range env {
		if strings.EqualFold(key, target) && strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

func joinWindowsChildPath(base string, parts ...string) string {
	trimmed := strings.TrimRight(base, `\/`)
	sep := `\`
	if strings.Contains(base, "/") && !strings.Contains(base, `\`) {
		sep = "/"
	}
	return strings.Join(append([]string{trimmed}, parts...), sep)
}

func resolveWindowsGitBashWithStat(bundledPath string, env map[string]string, exists func(string) bool) string {
	if isSlimProfile("", env) {
		if sys := findSystemGitBash(env, exists); sys != "" {
			return sys
		}
		if trimmed := strings.TrimSpace(bundledPath); trimmed != "" && !IsLegacyWSLBashPath(trimmed) && exists(trimmed) {
			return trimmed
		}
		return ""
	}
	if trimmed := strings.TrimSpace(bundledPath); trimmed != "" && !IsLegacyWSLBashPath(trimmed) && exists(trimmed) {
		return trimmed
	}
	return findSystemGitBash(env, exists)
}
