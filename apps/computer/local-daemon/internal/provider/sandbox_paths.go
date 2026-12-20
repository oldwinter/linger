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
