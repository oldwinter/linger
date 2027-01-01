package provider

import (
	"path/filepath"
	"slices"
	"strings"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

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

// appendCodexManagedReadOnlyPaths appends Linger-projected Codex configuration,
// hook, and rule paths under runtimeHomePath to ReadOnlyPaths on platforms
// whose OS sandbox supports per-file read-only rules inside a writable
// directory without stripping parent directory rights:
//
//   - darwin (Seatbelt) and windows (NTFS DACL): seal existing config.toml,
//     hooks.json, rules, and .linger-config paths under CODEX_HOME while
//     preserving sibling runtime writes inside CODEX_HOME.
//   - linux (Landlock): intentionally omitted in non-readOnlySweep mode because
//     Landlock's addAllowedTree omits every strict ancestor of any excluded
//     ReadOnlyPaths entry, which strips writeDir | readDir from CODEX_HOME
//     (breaking sibling file creation, atomic renames, and readdir). Linux
//     Landlock/bwrap per-file sealing is tracked alongside Claude in issue
//     #2903. Read-only sweeps continue to seal the entire runtimeHomePath.
func appendCodexManagedReadOnlyPaths(readOnlyPaths []string, goos, runtimeHomePath string) []string {
	if goos == "linux" {
		return readOnlyPaths
	}
	cleanHome, ok := cleanAbsoluteSandboxCandidate(runtimeHomePath)
	if !ok {
		return readOnlyPaths
	}
	for _, rel := range []string{"config.toml", "hooks.json", "rules", ".linger-config"} {
		readOnlyPaths = appendExistingReadOnlyPath(readOnlyPaths, filepath.Join(cleanHome, rel))
	}
	return readOnlyPaths
}

// appendBYORManagedReadOnlyPaths appends Linger-managed BYOR lockdown
// configuration paths under runtimeHomePath to ReadOnlyPaths on platforms
// whose OS sandbox supports per-file read-only rules inside a writable
// directory without stripping parent directory rights:
//
//   - darwin (Seatbelt) and windows (NTFS DACL): seal managed lockdown config
//     paths returned by localworkspace.BYORManagedReadOnlyPaths while
//     preserving sibling runtime writes inside runtimeHomePath.
//   - linux (Landlock): intentionally omitted in non-readOnlySweep mode because
//     Landlock's addAllowedTree omits every strict ancestor of any excluded
//     ReadOnlyPaths entry, which strips writeDir | readDir from runtimeHomePath
//     and its nested provider/home config directories. Read-only sweeps seal
//     the entire runtimeHomePath.
func appendBYORManagedReadOnlyPaths(readOnlyPaths []string, goos, providerType, runtimeHomePath string) []string {
	if goos == "linux" {
		return readOnlyPaths
	}
	cleanHome, ok := cleanAbsoluteSandboxCandidate(runtimeHomePath)
	if !ok {
		return readOnlyPaths
	}
	for _, managed := range localworkspace.BYORManagedReadOnlyPaths(providerType, cleanHome) {
		readOnlyPaths = appendUniqueSandboxPath(readOnlyPaths, managed)
	}
	return readOnlyPaths
}

// appendClaudeSettingsReadOnlyPaths appends Claude Code user settings paths to
// ReadOnlyPaths on platforms whose OS sandbox supports per-file read-only rules
// inside a writable directory without stripping parent directory rights:
//
//   - darwin (Seatbelt): unconditionally seals both existing and absent
//     settings.json / settings.local.json paths (plus legacy
//     <runtimeHome>/settings.json and symlink-resolved canonical aliases), while
//     sandbox_darwin.go pins writable ancestor directories against unlink,
//     create, rename, and RENAME_SWAP substitution without blocking sibling
//     writes inside <runtimeHome>/.claude/.
//   - windows (NTFS DACL): seals existing settings.json / settings.local.json
//     paths (sandbox_windows.go skips os.ErrNotExist); absent-file creation
//     prevention is tracked in issue #2903.
//   - linux (Landlock): intentionally omitted (in both normal and readOnlySweep
//     modes) because Landlock's addAllowedTree omits every strict ancestor of
//     any excluded ReadOnlyPaths entry, which would strip writeDir | readDir
//     from <runtimeHome>, <runtimeHome>/.claude/, or writable temp roots
//     (matching Pi's documented Landlock constraint). Landlock/bwrap per-file
//     and absent-file sealing is tracked in issue #2903.
func appendClaudeSettingsReadOnlyPaths(readOnlyPaths []string, goos, runtimeHomePath string, env map[string]string) []string {
	if goos != "darwin" && goos != "windows" {
		return readOnlyPaths
	}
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
		readOnlyPaths = appendUniqueSandboxPath(readOnlyPaths, legacySettings)
		if resolved := resolveSandboxPathPreserveMissing(legacySettings); resolved != "" && resolved != legacySettings {
			readOnlyPaths = appendUniqueSandboxPath(readOnlyPaths, resolved)
		}
	}
	for _, overrideDir := range collectEnvValuesCaseInsensitive(env, "CLAUDE_CONFIG_DIR") {
		appendConfigDir(overrideDir)
	}
	for _, dir := range configDirs {
		for _, name := range []string{"settings.json", "settings.local.json"} {
			candidate := filepath.Join(dir, name)
			readOnlyPaths = appendUniqueSandboxPath(readOnlyPaths, candidate)
			if resolved := resolveSandboxPathPreserveMissing(candidate); resolved != "" && resolved != candidate {
				readOnlyPaths = appendUniqueSandboxPath(readOnlyPaths, resolved)
			}
		}
	}
	return readOnlyPaths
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
