package computerconfig

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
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

// RuntimeProxyOverride holds runtime proxy settings pushed dynamically by the
// Desktop shell over Desktop Bridge. When set, it supersedes startup
// LINGER_RUNTIME_*_PROXY environment variables so detached daemons that survive
// Desktop restarts or connect-timeout retries never stay pinned to a closed
// loopback relay port.
type RuntimeProxyOverride struct {
	HTTPSProxy string
	HTTPProxy  string
	NoProxy    string
}

const (
	defaultLoopbackProxyDialTimeout = 150 * time.Millisecond
	defaultLoopbackProxyCacheTTL    = 5 * time.Second
)

type loopbackProxyCacheEntry struct {
	alive     bool
	checkedAt time.Time
}

var (
	runtimeProxyOverride atomic.Pointer[RuntimeProxyOverride]

	loopbackProxyMu          sync.Mutex
	loopbackProxyCache       = map[string]loopbackProxyCacheEntry{}
	loopbackProxyDialTimeout = defaultLoopbackProxyDialTimeout
	loopbackProxyCacheTTL    = defaultLoopbackProxyCacheTTL
	loopbackProxyNow         = time.Now
	loopbackProxyDialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		dialer := net.Dialer{Timeout: loopbackProxyDialTimeout}
		return dialer.DialContext(ctx, network, address)
	}
)

// SetRuntimeProxyOverride atomically updates the Desktop-supplied runtime proxy
// override and immediately invalidates any cached loopback liveness probes.
func SetRuntimeProxyOverride(override RuntimeProxyOverride) {
	cleaned := RuntimeProxyOverride{
		HTTPSProxy: strings.TrimSpace(override.HTTPSProxy),
		HTTPProxy:  strings.TrimSpace(override.HTTPProxy),
		NoProxy:    strings.TrimSpace(override.NoProxy),
	}
	runtimeProxyOverride.Store(&cleaned)
	InvalidateLoopbackProxyCache()
}

// ClearRuntimeProxyOverride clears the Desktop-supplied runtime proxy override
// and invalidates cached loopback liveness probes.
func ClearRuntimeProxyOverride() {
	runtimeProxyOverride.Store(nil)
	InvalidateLoopbackProxyCache()
}

// InvalidateLoopbackProxyCache clears cached loopback proxy TCP liveness entries.
func InvalidateLoopbackProxyCache() {
	loopbackProxyMu.Lock()
	clear(loopbackProxyCache)
	loopbackProxyMu.Unlock()
}

// SanitizeProxyURLForLog removes embedded credentials from a proxy URL before
// logging.
func SanitizeProxyURLForLog(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return ""
	}
	parsed.User = nil
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String()
}

// IsLoopbackProxyURL reports whether raw is a proxy URL targeting a loopback
// host (127.0.0.1, localhost, ::1, or any loopback IP) and returns its
// normalized host:port dial target.
func IsLoopbackProxyURL(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return "", false
	}
	host := strings.TrimSpace(parsed.Hostname())
	if host == "" {
		return "", false
	}
	isLoopback := strings.EqualFold(host, "localhost")
	if !isLoopback {
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			isLoopback = true
		}
	}
	if !isLoopback {
		return "", false
	}
	port := parsed.Port()
	if port == "" {
		switch strings.ToLower(parsed.Scheme) {
		case "https":
			port = "443"
		case "socks5", "socks5h", "socks4", "socks":
			port = "1080"
		default:
			port = "80"
		}
	}
	return net.JoinHostPort(host, port), true
}

func isLoopbackConnRefused(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.ECONNREFUSED) {
		return true
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "connection refused") ||
		strings.Contains(lower, "actively refused")
}

func isLoopbackProxyAlive(ctx context.Context, hostPort string) bool {
	if hostPort == "" {
		return true
	}
	if ctx == nil {
		ctx = context.Background()
	}
	now := loopbackProxyNow()
	loopbackProxyMu.Lock()
	if entry, ok := loopbackProxyCache[hostPort]; ok && now.Sub(entry.checkedAt) < loopbackProxyCacheTTL {
		loopbackProxyMu.Unlock()
		return entry.alive
	}
	dialFn := loopbackProxyDialContext
	timeout := loopbackProxyDialTimeout
	loopbackProxyMu.Unlock()

	if ctx.Err() != nil {
		return true
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	conn, err := dialFn(probeCtx, "tcp", hostPort)
	if err == nil {
		_ = conn.Close()
		loopbackProxyMu.Lock()
		loopbackProxyCache[hostPort] = loopbackProxyCacheEntry{alive: true, checkedAt: loopbackProxyNow()}
		loopbackProxyMu.Unlock()
		return true
	}
	if ctx.Err() != nil {
		return true
	}
	alive := !isLoopbackConnRefused(err)
	loopbackProxyMu.Lock()
	loopbackProxyCache[hostPort] = loopbackProxyCacheEntry{alive: alive, checkedAt: loopbackProxyNow()}
	loopbackProxyMu.Unlock()
	return alive
}

func lookupEnvFold(source map[string]string, name string) string {
	if value, ok := source[name]; ok && value != "" {
		return value
	}
	for key, value := range source {
		if strings.EqualFold(key, name) && value != "" {
			return value
		}
	}
	return ""
}

// RuntimeProxyEnvironment returns Desktop's short-lived proxy overrides for
// runtime children. Dynamic Desktop Bridge overrides take precedence over
// startup LINGER_RUNTIME_*_PROXY environment variables. Detached jobs and
// daemon HTTP clients must not inherit them.
func RuntimeProxyEnvironment() map[string]string {
	return RuntimeProxyEnvironmentFromEnv(nil)
}

// RuntimeProxyEnvironmentFromEnv returns Desktop's short-lived proxy overrides
// for runtime children. Dynamic Desktop Bridge overrides take precedence over
// LINGER_RUNTIME_*_PROXY values read from source (or os.Getenv when source is
// nil).
func RuntimeProxyEnvironmentFromEnv(source map[string]string) map[string]string {
	overrides := make(map[string]string)
	if active := runtimeProxyOverride.Load(); active != nil {
		if active.HTTPSProxy != "" {
			overrides["HTTPS_PROXY"] = active.HTTPSProxy
		}
		if active.HTTPProxy != "" {
			overrides["HTTP_PROXY"] = active.HTTPProxy
		}
		if active.NoProxy != "" {
			overrides["NO_PROXY"] = active.NoProxy
		}
		return overrides
	}
	lookupEnv := os.Getenv
	if source != nil {
		lookupEnv = func(key string) string {
			return lookupEnvFold(source, key)
		}
	}
	if proxy := lookupEnv("LINGER_RUNTIME_HTTPS_PROXY"); proxy != "" {
		overrides["HTTPS_PROXY"] = proxy
	}
	if proxy := lookupEnv("LINGER_RUNTIME_HTTP_PROXY"); proxy != "" {
		overrides["HTTP_PROXY"] = proxy
	}
	if noProxy := lookupEnv("LINGER_RUNTIME_NO_PROXY"); noProxy != "" {
		overrides["NO_PROXY"] = noProxy
	}
	return overrides
}

// ResolveHealthyRuntimeProxyEnvironment returns RuntimeProxyEnvironment with
// any dead loopback proxy (ECONNREFUSED) stripped so a closed Desktop relay
// listener is never injected into runtime subprocesses.
func ResolveHealthyRuntimeProxyEnvironment(ctx context.Context) map[string]string {
	overrides, _ := ResolveHealthyRuntimeProxyEnvironmentWithReport(ctx, nil)
	return overrides
}

// ResolveHealthyRuntimeProxyEnvironmentWithReport resolves runtime proxy
// overrides from Desktop Bridge or source (falling back to process env when
// source is nil), strips any dead loopback proxy (ECONNREFUSED), and returns
// both the surviving proxy map and the deduplicated sorted list of stripped
// loopback host:port targets.
func ResolveHealthyRuntimeProxyEnvironmentWithReport(ctx context.Context, source map[string]string) (map[string]string, []string) {
	overrides := RuntimeProxyEnvironmentFromEnv(source)
	var stripped []string
	for _, key := range []string{"HTTPS_PROXY", "HTTP_PROXY"} {
		proxy := overrides[key]
		hostPort, isLoopback := IsLoopbackProxyURL(proxy)
		if !isLoopback {
			continue
		}
		if !isLoopbackProxyAlive(ctx, hostPort) {
			slog.Warn("runner.runtime_proxy.loopback_dead",
				"env_key", key,
				"proxy_host", hostPort,
			)
			delete(overrides, key)
			if !slices.Contains(stripped, hostPort) {
				stripped = append(stripped, hostPort)
			}
		}
	}
	slices.Sort(stripped)
	return overrides, stripped
}

// StripDeadLoopbackProxyFromEnv removes any dead loopback proxy entries
// (HTTPS_PROXY, HTTP_PROXY, ALL_PROXY, case-insensitive) from env and reports
// whether any entry was removed.
func StripDeadLoopbackProxyFromEnv(ctx context.Context, env map[string]string) bool {
	return len(StripDeadLoopbackProxyFromEnvWithReport(ctx, env)) > 0
}

// StripDeadLoopbackProxyFromEnvWithReport removes any dead loopback proxy
// entries (HTTPS_PROXY, HTTP_PROXY, ALL_PROXY, case-insensitive) from env and
// returns the deduplicated sorted list of stripped loopback host:port targets.
func StripDeadLoopbackProxyFromEnvWithReport(ctx context.Context, env map[string]string) []string {
	if len(env) == 0 {
		return nil
	}
	var stripped []string
	for key, val := range env {
		upper := strings.ToUpper(key)
		if upper != "HTTPS_PROXY" && upper != "HTTP_PROXY" && upper != "ALL_PROXY" {
			continue
		}
		hostPort, isLoopback := IsLoopbackProxyURL(val)
		if !isLoopback {
			continue
		}
		if !isLoopbackProxyAlive(ctx, hostPort) {
			slog.Warn("runner.runtime_proxy.loopback_dead",
				"env_key", upper,
				"proxy_host", hostPort,
			)
			delete(env, key)
			if !slices.Contains(stripped, hostPort) {
				stripped = append(stripped, hostPort)
			}
		}
	}
	slices.Sort(stripped)
	return stripped
}
