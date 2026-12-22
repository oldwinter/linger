package computerconfig

import (
	"fmt"
	"os"
	"runtime"
	"strings"
)

// baseRuntimeAllowlist enumerates the minimal non-secret OS, locale, proxy,
// TLS, and managed runtime directory variables passed by default to Runtime
// subprocesses (H-05). Third-party cloud, Git, package, and provider API keys
// are excluded by default.
var baseRuntimeAllowlist = map[string]struct{}{
	// Execution path, shell, and terminal formatting.
	"PATH":        {},
	"PATHEXT":     {},
	"SHELL":       {},
	"LANG":        {},
	"TZ":          {},
	"TERM":        {},
	"COLORTERM":   {},
	"NO_COLOR":    {},
	"FORCE_COLOR": {},

	"LC_ALL":            {},
	"LC_CTYPE":          {},
	"LC_MESSAGES":       {},
	"LC_TIME":           {},
	"LC_NUMERIC":        {},
	"LC_COLLATE":        {},
	"LC_MONETARY":       {},
	"LC_PAPER":          {},
	"LC_NAME":           {},
	"LC_ADDRESS":        {},
	"LC_TELEPHONE":      {},
	"LC_MEASUREMENT":    {},
	"LC_IDENTIFICATION": {},

	// User identity, home, and temporary directories.
	"USER":        {},
	"LOGNAME":     {},
	"USERNAME":    {},
	"HOME":        {},
	"USERPROFILE": {},
	"HOMEDRIVE":   {},
	"HOMEPATH":    {},
	"TMPDIR":      {},
	"TMP":         {},
	"TEMP":        {},

	// XDG base directories and Windows system paths.
	"XDG_CONFIG_HOME":        {},
	"XDG_DATA_HOME":          {},
	"XDG_STATE_HOME":         {},
	"XDG_CACHE_HOME":         {},
	"XDG_RUNTIME_DIR":        {},
	"SYSTEMROOT":             {},
	"WINDIR":                 {},
	"SYSTEMDRIVE":            {},
	"COMSPEC":                {},
	"APPDATA":                {},
	"LOCALAPPDATA":           {},
	"PROGRAMFILES":           {},
	"PROGRAMFILES(X86)":      {},
	"COMMONPROGRAMFILES":     {},
	"NUMBER_OF_PROCESSORS":   {},
	"OS":                     {},
	"PROCESSOR_ARCHITECTURE": {},

	// Desktop display and WSL boundary metadata.
	"DISPLAY":                  {},
	"WAYLAND_DISPLAY":          {},
	"DBUS_SESSION_BUS_ADDRESS": {},
	"WSL_DISTRO_NAME":          {},
	"WSLENV":                   {},

	// TLS trust anchors and HTTP proxy configuration.
	"SSL_CERT_FILE":       {},
	"SSL_CERT_DIR":        {},
	"NODE_EXTRA_CA_CERTS": {},
	"REQUESTS_CA_BUNDLE":  {},
	"CURL_CA_BUNDLE":      {},
	"HTTP_PROXY":          {},
	"HTTPS_PROXY":         {},
	"ALL_PROXY":           {},
	"NO_PROXY":            {},

	// Managed non-secret runtime directory/config pointers.
	"CODEX_HOME":          {},
	"CLAUDE_CONFIG_DIR":   {},
	"PI_CODING_AGENT_DIR": {},
	"GEMINI_CLI_HOME":     {},
	"CURSOR_CONFIG_DIR":   {},
	"OPENCODE_CONFIG_DIR": {},
	"OPENCODE_CONFIG":     {},
	"HERMES_HOME":         {},
	"DSH_HOME":            {},
	"HERDR_SOCKET_PATH":   {},
	"HC_INSTALL_DIR":      {},
	"HC_SESSION":          {},
	"HC_SOCKET":           {},

	// Non-secret runtime traffic toggle.
	"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": {},
	"DSH_TELEMETRY_DISABLED":                   {},
}

// runtimeAuthKeyAllowlist maps each runtime type to the minimal API key
// variable name(s) that runtime explicitly accepts when scoped per runtime.
var runtimeAuthKeyAllowlist = map[string][]string{
	"codex":       {"OPENAI_API_KEY"},
	"claude":      {"ANTHROPIC_API_KEY"},
	"antigravity": {"GEMINI_API_KEY", "GOOGLE_API_KEY"},
	"gemini":      {"GEMINI_API_KEY", "GOOGLE_API_KEY"},
	"cursor":      {"CURSOR_API_KEY"},
	"opencode":    {"OPENCODE_API_KEY"},
	"hermes":      {"HERMES_API_KEY"},
	"dsh":         {"DEEPSEEK_API_KEY"},
}

// ProcessEnvironment returns the current environment. Windows keys are upper
// case because Windows variable names are case-insensitive.
func ProcessEnvironment() map[string]string {
	result := make(map[string]string)
	for _, entry := range os.Environ() {
		if index := strings.IndexByte(entry, '='); index > 0 {
			key := entry[:index]
			if runtime.GOOS == "windows" {
				key = strings.ToUpper(key)
			}
			result[key] = entry[index+1:]
		}
	}
	if runtime.GOOS == "windows" && result["HOME"] == "" {
		result["HOME"], _ = os.UserHomeDir()
	}
	return result
}

func isControlPlaneKey(upperKey string) bool {
	return strings.HasPrefix(upperKey, "LINGER_") ||
		strings.HasPrefix(upperKey, "RUNNER_GATEWAY_") ||
		strings.HasPrefix(upperKey, "MIRROR_") ||
		strings.HasPrefix(upperKey, "TEAMHUB_") ||
		upperKey == "SERVICE_TOKEN"
}

func isAllowedBaseRuntimeKey(upperKey string) bool {
	_, ok := baseRuntimeAllowlist[upperKey]
	return ok
}

// ValidateEnvPassthrough validates explicit user-declared environment variable
// passthrough names in Computer config. Control-plane prefixes and invalid
// variable names are rejected.
func ValidateEnvPassthrough(names []string) error {
	for _, raw := range names {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || trimmed != raw {
			return fmt.Errorf("env_passthrough entry %q must be a non-empty variable name without whitespace", raw)
		}
		if !isValidEnvVarName(trimmed) {
			return fmt.Errorf("env_passthrough entry %q is not a valid environment variable name", raw)
		}
		if isControlPlaneKey(strings.ToUpper(trimmed)) {
			return fmt.Errorf("env_passthrough entry %q is reserved for Linger control-plane state", raw)
		}
	}
	return nil
}

func isValidEnvVarName(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		isLetter := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_'
		isDigit := c >= '0' && c <= '9'
		if i == 0 && !isLetter {
			return false
		}
		if !isLetter && !isDigit {
			return false
		}
	}
	return true
}

// RuntimeEnvironment applies a strict minimal allowlist to source so Runtime
// subprocesses receive only required OS, locale, proxy, CA, and managed
// runtime directory variables. Control-plane variables, Gateway credentials,
// and ambient third-party API/cloud/Git secrets are never forwarded by default.
func RuntimeEnvironment(source map[string]string, gatewayToken string) map[string]string {
	result := make(map[string]string)
	for key, value := range source {
		upperKey := strings.ToUpper(key)
		if isControlPlaneKey(upperKey) || (gatewayToken != "" && value == gatewayToken) {
			continue
		}
		if !isAllowedBaseRuntimeKey(upperKey) {
			continue
		}
		result[key] = value
	}
	return result
}

// RuntimeEnvironmentForRuntime returns the minimal allowlisted environment for
// runtimeType, optionally injecting only that runtime's declared API key
// variable(s) and any validated user-configured explicitPassthrough names.
// Control-plane keys and values matching gatewayToken are always stripped even
// if named in explicitPassthrough.
func RuntimeEnvironmentForRuntime(
	source map[string]string,
	gatewayToken, runtimeType string,
	explicitPassthrough []string,
) map[string]string {
	result := RuntimeEnvironment(source, gatewayToken)
	allowedExtra := make(map[string]struct{}, len(explicitPassthrough)+2)
	normalizedRuntime := strings.ToLower(strings.TrimSpace(runtimeType))
	for _, key := range runtimeAuthKeyAllowlist[normalizedRuntime] {
		allowedExtra[strings.ToUpper(key)] = struct{}{}
	}
	for _, raw := range explicitPassthrough {
		trimmed := strings.TrimSpace(raw)
		if !isValidEnvVarName(trimmed) {
			continue
		}
		upper := strings.ToUpper(trimmed)
		if isControlPlaneKey(upper) {
			continue
		}
		allowedExtra[upper] = struct{}{}
	}
	if len(allowedExtra) == 0 {
		return result
	}
	for key, value := range source {
		upperKey := strings.ToUpper(key)
		if isControlPlaneKey(upperKey) || (gatewayToken != "" && value == gatewayToken) {
			continue
		}
		if _, ok := allowedExtra[upperKey]; ok {
			result[key] = value
		}
	}
	return result
}

// RuntimeProxyEnvironment returns Desktop's short-lived proxy overrides for
// runtime children. Detached jobs and daemon HTTP clients must not inherit them.
func RuntimeProxyEnvironment() map[string]string {
	overrides := make(map[string]string)
	if proxy := os.Getenv("LINGER_RUNTIME_HTTPS_PROXY"); proxy != "" {
		overrides["HTTPS_PROXY"] = proxy
	}
	if proxy := os.Getenv("LINGER_RUNTIME_HTTP_PROXY"); proxy != "" {
		overrides["HTTP_PROXY"] = proxy
	}
	return overrides
}
