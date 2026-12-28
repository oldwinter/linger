package provider

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const managedClaudeEmptySettingsJSON = "{}\n"

// appendManagedRuntimeToolReadOnlyPaths adds Daemon-bound CLI and helper paths
// to ReadOnlyPaths so deny-default sandboxes (such as macOS Seatbelt) can read
// and execute the selected runtime entrypoint, bundled TeamHub CLI, Node
// runtime, and web-access config without widening host-home reads or weakening
// DeniedPaths.
func appendManagedRuntimeToolReadOnlyPaths(readOnlyPaths []string, spec OperationSpec) []string {
	readOnlyPaths = appendExistingReadOnlyPath(readOnlyPaths, spec.ExecutablePath)
	readOnlyPaths = appendExistingReadOnlyPath(readOnlyPaths, spec.TeamHubCLIBin)
	for _, key := range []string{"LINGER_CLI_NODE_PATH", "LINGER_TOOLS_NODE_PATH"} {
		raw := lookupEnvCaseInsensitive(spec.Environment, key)
		readOnlyPaths = appendExistingReadOnlyPath(readOnlyPaths, raw)
		if bundleRoot := managedAppBundleContentsPath(raw); bundleRoot != "" {
			readOnlyPaths = appendExistingReadOnlyPath(readOnlyPaths, bundleRoot)
		}
	}
	webAccessCfg := lookupEnvCaseInsensitive(spec.Environment, "LINGER_WEB_ACCESS_CONFIG")
	return appendExistingReadOnlyPath(readOnlyPaths, webAccessCfg)
}

// ensureManagedClaudeSettingsFilesForOS pre-materializes absent Claude Code
// settings files inside a Linger-managed runtimeHome as a valid empty JSON
// object ("{}\n", owner-only 0600 / private NTFS DACL) on Linux and Windows
// before OS sandbox sealing runs.
//
// Invariants:
//   - Never runs on darwin (macOS Seatbelt natively blocks creating absent
//     files via literal path deny rules).
//   - Never creates or touches files outside runtimeHomePath (external
//     user-provided CLAUDE_CONFIG_DIR directories are never mutated).
//   - Existing regular files are left untouched.
//   - Symlinks, directories, or non-regular files at runtimeHomePath, .claude,
//     or any target path fail closed without overwriting or following symlinks.
func ensureManagedClaudeSettingsFilesForOS(goos, runtimeHomePath string) error {
	if goos != "linux" && goos != "windows" {
		return nil
	}
	cleanHome, ok := cleanAbsoluteSandboxCandidate(runtimeHomePath)
	if !ok {
		return nil
	}
	homeInfo, err := os.Lstat(cleanHome)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("inspect managed Claude runtime home %q: %w", cleanHome, err)
	}
	if homeInfo.Mode()&os.ModeSymlink != 0 || !homeInfo.IsDir() {
		return fmt.Errorf("managed Claude runtime home %q must be a real directory", cleanHome)
	}
	homeRoot, err := os.OpenRoot(cleanHome)
	if err != nil {
		return fmt.Errorf("open managed Claude runtime home %q: %w", cleanHome, err)
	}
	defer homeRoot.Close()
	rootInfo, err := homeRoot.Stat(".")
	if err != nil {
		return fmt.Errorf("stat managed Claude runtime home %q: %w", cleanHome, err)
	}
	if !os.SameFile(homeInfo, rootInfo) {
		return fmt.Errorf("managed Claude runtime home %q changed during verification", cleanHome)
	}

	relTargets := []string{"settings.json"}
	claudeInfo, claudeErr := homeRoot.Lstat(".claude")
	switch {
	case claudeErr == nil:
		if claudeInfo.Mode()&os.ModeSymlink != 0 || !claudeInfo.IsDir() {
			return fmt.Errorf("managed Claude config directory %q must be a real directory", filepath.Join(cleanHome, ".claude"))
		}
		relTargets = append(relTargets,
			filepath.Join(".claude", "settings.json"),
			filepath.Join(".claude", "settings.local.json"),
		)
	case !errors.Is(claudeErr, os.ErrNotExist):
		return fmt.Errorf("inspect managed Claude config directory %q: %w", filepath.Join(cleanHome, ".claude"), claudeErr)
	}

	var errs []error
	for _, rel := range relTargets {
		if err := ensureManagedClaudeSettingsTarget(homeRoot, cleanHome, rel); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func ensureManagedClaudeSettingsTarget(homeRoot *os.Root, cleanHome, rel string) error {
	absTarget := filepath.Join(cleanHome, rel)
	if !privatefs.Within(cleanHome, absTarget) {
		return fmt.Errorf("managed Claude settings path %q escapes runtime home", absTarget)
	}
	info, err := homeRoot.Lstat(rel)
	if err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return fmt.Errorf("managed Claude settings path %q must be a regular non-symlink file", absTarget)
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect managed Claude settings path %q: %w", absTarget, err)
	}
	writeErr := privatefs.WriteFile(absTarget, []byte(managedClaudeEmptySettingsJSON), true)
	if writeErr == nil {
		return nil
	}
	if errors.Is(writeErr, os.ErrExist) || os.IsExist(writeErr) {
		afterInfo, afterErr := homeRoot.Lstat(rel)
		if afterErr == nil && afterInfo.Mode()&os.ModeSymlink == 0 && afterInfo.Mode().IsRegular() {
			return nil
		}
		return fmt.Errorf("managed Claude settings path %q raced with non-regular entry", absTarget)
	}
	return fmt.Errorf("pre-materialize managed Claude settings %q: %w", absTarget, writeErr)
}

func collectClaudeSettingsPaths(runtimeHomePath string, env map[string]string) []string {
	var paths []string
	var configDirs []string
	appendConfigDir := func(raw string) {
		clean, ok := cleanAbsoluteSandboxCandidate(raw)
		if !ok {
			return
		}
		if !slices.Contains(configDirs, clean) {
			configDirs = append(configDirs, clean)
		}
		if resolved := resolveSandboxPathPreserveMissing(clean); resolved != "" && resolved != clean && !slices.Contains(configDirs, resolved) {
			configDirs = append(configDirs, resolved)
		}
	}

	if cleanHome, ok := cleanAbsoluteSandboxCandidate(runtimeHomePath); ok {
		appendConfigDir(filepath.Join(cleanHome, ".claude"))
		legacySettings := filepath.Join(cleanHome, "settings.json")
		paths = appendUniqueSandboxPath(paths, legacySettings)
		if resolved := resolveSandboxPathPreserveMissing(legacySettings); resolved != "" && resolved != legacySettings {
			paths = appendUniqueSandboxPath(paths, resolved)
		}
	}
	for _, overrideDir := range collectEnvValuesCaseInsensitive(env, "CLAUDE_CONFIG_DIR") {
		appendConfigDir(overrideDir)
	}
	for _, dir := range configDirs {
		for _, name := range []string{"settings.json", "settings.local.json"} {
			candidate := filepath.Join(dir, name)
			paths = appendUniqueSandboxPath(paths, candidate)
			if resolved := resolveSandboxPathPreserveMissing(candidate); resolved != "" && resolved != candidate {
				paths = appendUniqueSandboxPath(paths, resolved)
			}
		}
	}
	return paths
}

// appendClaudeSettingsSealPaths routes Claude Code user settings paths to the
// appropriate OS sandbox policy list without stripping sibling write rights
// from enclosing writable directories:
//
//   - darwin (Seatbelt): appends all existing and absent settings paths to
//     ReadOnlyPaths while sandbox_darwin.go pins writable ancestor directories.
//   - windows (NTFS DACL): appends all settings paths to ReadOnlyPaths after
//     managed <runtimeHome> files are pre-materialized as "{}\n";
//     sandbox_windows.go seals each file read-only and parent-pins writable
//     ancestors while resident DACL leases stay active until resident teardown
//     (same-SID owner WRITE_DAC boundary tracked in
//     https://github.com/oldwinter/linger/issues/3012).
//   - linux (layered bwrap + Landlock): appends all settings paths to
//     SealedFilesInWritableDirs (leaving ReadOnlyPaths untouched so Landlock's
//     addAllowedTree keeps writeDir | readDir on <runtimeHome> and .claude/)
//     while outer bwrap pins writable ancestors with --bind and seals each
//     regular non-symlink file with --ro-bind.
func appendClaudeSettingsSealPaths(
	readOnlyPaths, sealedFilesInWritableDirs []string,
	goos, runtimeHomePath string,
	env map[string]string,
) ([]string, []string) {
	switch goos {
	case "darwin", "windows":
		for _, candidate := range collectClaudeSettingsPaths(runtimeHomePath, env) {
			readOnlyPaths = appendUniqueSandboxPath(readOnlyPaths, candidate)
		}
	case "linux":
		for _, candidate := range collectClaudeSettingsPaths(runtimeHomePath, env) {
			sealedFilesInWritableDirs = appendUniqueSandboxPath(sealedFilesInWritableDirs, candidate)
		}
	}
	return readOnlyPaths, sealedFilesInWritableDirs
}

// appendClaudeSettingsReadOnlyPaths appends Claude Code user settings paths to
// ReadOnlyPaths on platforms (darwin, windows) that enforce per-file entries in
// ReadOnlyPaths without stripping parent directory rights. On Linux, per-file
// entries go to SealedFilesInWritableDirs via appendClaudeSettingsSealPaths.
func appendClaudeSettingsReadOnlyPaths(readOnlyPaths []string, goos, runtimeHomePath string, env map[string]string) []string {
	updated, _ := appendClaudeSettingsSealPaths(readOnlyPaths, nil, goos, runtimeHomePath, env)
	return updated
}

// collectEnvValuesCaseInsensitive returns every non-empty trimmed value whose
// key matches target case-insensitively, ordered deterministically by sorted
// key name. An empty or whitespace-only exact key never shadows a populated
// case-variant key.
func collectEnvValuesCaseInsensitive(env map[string]string, target string) []string {
	var keys []string
	for key := range env {
		if strings.EqualFold(key, target) {
			keys = append(keys, key)
		}
	}
	if len(keys) == 0 {
		return nil
	}
	slices.Sort(keys)
	values := make([]string, 0, len(keys))
	for _, key := range keys {
		if trimmed := strings.TrimSpace(env[key]); trimmed != "" {
			values = append(values, trimmed)
		}
	}
	return values
}

// resolveSandboxPathPreserveMissing canonicalizes the deepest existing ancestor
// of path via filepath.EvalSymlinks while preserving any not-yet-created suffix.
func resolveSandboxPathPreserveMissing(path string) string {
	clean := filepath.Clean(path)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil && resolved != "" {
		return filepath.Clean(resolved)
	}
	var tail []string
	cur := clean
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return clean
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil && resolved != "" {
			parts := make([]string, 0, 1+len(tail))
			parts = append(parts, filepath.Clean(resolved))
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Join(parts...)
		}
	}
}

func lookupEnvCaseInsensitive(env map[string]string, target string) string {
	if value, ok := env[target]; ok {
		return value
	}
	for key, value := range env {
		if strings.EqualFold(key, target) {
			return value
		}
	}
	return ""
}

func cleanAbsoluteSandboxCandidate(raw string) (string, bool) {
	candidate := strings.TrimSpace(raw)
	if candidate == "" || !filepath.IsAbs(candidate) {
		return "", false
	}
	if strings.ContainsAny(candidate, "\x00\r\n") {
		return "", false
	}
	clean := filepath.Clean(candidate)
	if clean == filepath.Dir(clean) {
		return "", false
	}
	return clean, true
}

func appendExistingReadOnlyPath(readOnlyPaths []string, raw string) []string {
	clean, ok := cleanAbsoluteSandboxCandidate(raw)
	if !ok || !pathExists(clean) || slices.Contains(readOnlyPaths, clean) {
		return readOnlyPaths
	}
	return append(readOnlyPaths, clean)
}

func managedAppBundleContentsPath(raw string) string {
	clean, ok := cleanAbsoluteSandboxCandidate(raw)
	if !ok {
		return ""
	}
	const appMarker = ".app/Contents/MacOS/"
	extract := func(candidate string) string {
		slashed := filepath.ToSlash(filepath.Clean(candidate))
		if idx := strings.Index(slashed, appMarker); idx > 0 {
			return filepath.Clean(filepath.FromSlash(slashed[:idx+len(".app/Contents")]))
		}
		return ""
	}
	if bundle := extract(clean); bundle != "" {
		return bundle
	}
	if resolved, err := filepath.EvalSymlinks(clean); err == nil {
		return extract(resolved)
	}
	return ""
}
