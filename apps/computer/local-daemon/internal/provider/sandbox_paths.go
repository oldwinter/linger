package provider

import (
	"path/filepath"
	"slices"
	"strings"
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

// appendClaudeSettingsReadOnlyPaths seals Claude Code's user settings files
// against writes by sandboxed child processes. Both existing and not-yet-created
// paths are included (along with their canonical symlink-resolved forms) so a
// child cannot inject hooks, env overrides, or permissions into an absent
// settings file or through a symlinked path alias.
func appendClaudeSettingsReadOnlyPaths(readOnlyPaths []string, runtimeHomePath string, env map[string]string) []string {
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
	if overrideDir, ok := cleanAbsoluteSandboxCandidate(lookupEnvCaseInsensitive(env, "CLAUDE_CONFIG_DIR")); ok {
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
