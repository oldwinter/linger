package mcpproxy

import (
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"unicode"
)

// ErrStdioPolicyViolation reports that a Stdio MCP server configuration
// violates the executable allowlist, approval gate, or argument/environment
// safety rules.
var ErrStdioPolicyViolation = errors.New("stdio MCP server violates safety policy")

// StdioServerSpec describes a controlled local Stdio MCP server configuration.
type StdioServerSpec struct {
	Name     string
	Command  string
	Args     []string
	Env      map[string]string
	Approved bool
}

var (
	validMCPServerNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
	validEnvKeyPattern        = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
)

// reservedMCPNames are internal Daemon MCP namespaces that external servers
// may never shadow.
var reservedMCPNames = map[string]bool{
	"computer":                     true,
	"browser":                      true,
	"linger_teamhub_collaboration": true,
	"__proto__":                    true,
	"constructor":                  true,
	"prototype":                    true,
}

// AllowedStdioCommands enumerates the executable basenames permitted for
// controlled Stdio MCP launchers.
var AllowedStdioCommands = map[string]bool{
	"npx":       true,
	"uvx":       true,
	"node":      true,
	"python":    true,
	"python3":   true,
	"deno":      true,
	"bun":       true,
	"docker":    true,
	"mcp-proxy": true,
}

var interpreterCommands = map[string]bool{
	"node":    true,
	"python":  true,
	"python3": true,
	"deno":    true,
	"bun":     true,
}

var forbiddenInterpreterFlags = map[string]bool{
	"-c":                    true,
	"-e":                    true,
	"--eval":                true,
	"-p":                    true,
	"--print":               true,
	"-r":                    true,
	"--require":             true,
	"--import":              true,
	"--loader":              true,
	"--experimental-loader": true,
	"--preload":             true,
	"--inspect":             true,
	"--inspect-brk":         true,
	"--inspect-wait":        true,
}

var forbiddenInterpreterFlagPrefixes = []string{
	"--eval=",
	"--print=",
	"--require=",
	"--import=",
	"--loader=",
	"--experimental-loader=",
	"--preload=",
	"--inspect=",
	"--inspect-brk=",
	"--inspect-wait=",
}

var forbiddenDockerFlags = map[string]bool{
	"--privileged":    true,
	"-v":              true,
	"--volume":        true,
	"--volume-driver": true,
	"--volumes-from":  true,
	"--mount":         true,
	"--cap-add":       true,
	"--security-opt":  true,
	"--device":        true,
	"--host":          true,
	"--context":       true,
	"--config":        true,
	"--env-file":      true,
	"--entrypoint":    true,
	"--gpus":          true,
	"--tlskey":        true,
	"--tlscert":       true,
	"--tlscacert":     true,
}

var restrictedDockerNamespaceFlags = map[string]bool{
	"--pid":      true,
	"--net":      true,
	"--network":  true,
	"--ipc":      true,
	"--uts":      true,
	"--userns":   true,
	"--cgroupns": true,
}

var forbiddenUvxFlags = map[string]bool{
	"-f":                true,
	"--find-links":      true,
	"--index":           true,
	"--index-url":       true,
	"--default-index":   true,
	"--extra-index-url": true,
	"--config-file":     true,
}

var forbiddenStdioEnvKeys = map[string]bool{
	"PATH":                         true,
	"LD_PRELOAD":                   true,
	"LD_LIBRARY_PATH":              true,
	"LD_AUDIT":                     true,
	"LD_DEBUG_OUTPUT":              true,
	"DYLD_INSERT_LIBRARIES":        true,
	"DYLD_LIBRARY_PATH":            true,
	"DYLD_FRAMEWORK_PATH":          true,
	"DYLD_FALLBACK_LIBRARY_PATH":   true,
	"NODE_OPTIONS":                 true,
	"NODE_PATH":                    true,
	"NODE_EXTRA_CA_CERTS":          true,
	"NODE_TLS_REJECT_UNAUTHORIZED": true,
	"PYTHONPATH":                   true,
	"PYTHONSTARTUP":                true,
	"PYTHONINSPECT":                true,
	"PYTHONUSERBASE":               true,
	"PYTHONHOME":                   true,
	"PYTHONEXECUTABLE":             true,
	"PYTHONBREAKPOINT":             true,
	"PERL5OPT":                     true,
	"PERL5LIB":                     true,
	"RUBYOPT":                      true,
	"RUBYLIB":                      true,
	"JAVA_TOOL_OPTIONS":            true,
	"_JAVA_OPTIONS":                true,
	"GOFLAGS":                      true,
	"DENO_CERT":                    true,
	"DENO_DIR":                     true,
	"BUN_CONFIG_REGISTRY":          true,
	"GCONV_PATH":                   true,
	"IFS":                          true,
	"BASH_ENV":                     true,
	"ENV":                          true,
	"ZDOTDIR":                      true,
	"COMSPEC":                      true,
	"PATHEXT":                      true,
	"SYSTEMROOT":                   true,
	"WINDIR":                       true,
	"SYSTEMDRIVE":                  true,
	"APPDATA":                      true,
	"LOCALAPPDATA":                 true,
	"USERPROFILE":                  true,
	"HOME":                         true,
	"HOMEDRIVE":                    true,
	"HOMEPATH":                     true,
	"TEMP":                         true,
	"TMP":                          true,
	"PSMODULEPATH":                 true,
	"PROGRAMDATA":                  true,
	"ALLUSERSPROFILE":              true,
	"PROGRAMFILES":                 true,
	"PROGRAMFILES(X86)":            true,
	"COMMONPROGRAMFILES":           true,
	"COMMONPROGRAMFILES(X86)":      true,
	"DOCKER_HOST":                  true,
	"DOCKER_CONFIG":                true,
	"DOCKER_CONTEXT":               true,
	"DOCKER_CERT_PATH":             true,
	"DOCKER_TLS_VERIFY":            true,
	"GIT_SSH_COMMAND":              true,
	"GIT_EXEC_PATH":                true,
	"GIT_TEMPLATE_DIR":             true,
	"GIT_CONFIG_PARAMETERS":        true,
	"GIT_CONFIG_COUNT":             true,
	"HTTP_PROXY":                   true,
	"HTTPS_PROXY":                  true,
	"ALL_PROXY":                    true,
	"NO_PROXY":                     true,
	"SSL_CERT_FILE":                true,
	"SSL_CERT_DIR":                 true,
	"NPM_CONFIG_REGISTRY":          true,
	"NPM_CONFIG_SCRIPT_SHELL":      true,
	"PIP_INDEX_URL":                true,
	"PIP_EXTRA_INDEX_URL":          true,
	"PIP_CONFIG_FILE":              true,
	"PIP_FIND_LINKS":               true,
	"UV_INDEX_URL":                 true,
	"UV_DEFAULT_INDEX":             true,
	"UV_EXTRA_INDEX_URL":           true,
	"UV_CONFIG_FILE":               true,
}

var safeBaseEnvKeys = map[string]bool{
	"PATH":            true,
	"HOME":            true,
	"USER":            true,
	"LOGNAME":         true,
	"USERPROFILE":     true,
	"HOMEDRIVE":       true,
	"HOMEPATH":        true,
	"TEMP":            true,
	"TMP":             true,
	"TMPDIR":          true,
	"LANG":            true,
	"TERM":            true,
	"SYSTEMROOT":      true,
	"WINDIR":          true,
	"COMSPEC":         true,
	"APPDATA":         true,
	"LOCALAPPDATA":    true,
	"XDG_CACHE_HOME":  true,
	"XDG_CONFIG_HOME": true,
	"XDG_DATA_HOME":   true,
	"XDG_RUNTIME_DIR": true,
}

// ValidateMCPServerName checks that name is a safe, non-reserved MCP server
// identifier.
func ValidateMCPServerName(name string) error {
	trimmed := strings.TrimSpace(name)
	if !validMCPServerNamePattern.MatchString(trimmed) {
		return errors.New("MCP server name must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
	}
	if reservedMCPNames[strings.ToLower(trimmed)] {
		return fmt.Errorf("MCP server name %q is reserved", trimmed)
	}
	return nil
}

// ValidateStdioServer enforces explicit owner approval, executable allowlist,
// safe flags, and environment hygiene for a Stdio MCP server.
func ValidateStdioServer(spec StdioServerSpec) error {
	if err := ValidateMCPServerName(spec.Name); err != nil {
		return fmt.Errorf("%w: %w", ErrStdioPolicyViolation, err)
	}
	if !spec.Approved {
		return fmt.Errorf("%w: stdio MCP servers require explicit owner approval", ErrStdioPolicyViolation)
	}
	command := strings.TrimSpace(spec.Command)
	if command == "" || len(spec.Command) > 128 {
		return fmt.Errorf("%w: command is required", ErrStdioPolicyViolation)
	}
	if command != spec.Command || strings.ContainsAny(command, `/\`) || filepath.Base(command) != command {
		return fmt.Errorf("%w: command must be a bare allowlisted executable name", ErrStdioPolicyViolation)
	}
	lowerCmd := strings.TrimSuffix(strings.ToLower(command), ".exe")
	if !isASCII(command) || !AllowedStdioCommands[lowerCmd] {
		return fmt.Errorf("%w: executable %q is not in the stdio MCP allowlist", ErrStdioPolicyViolation, command)
	}
	if len(spec.Args) > 32 {
		return fmt.Errorf("%w: too many stdio arguments", ErrStdioPolicyViolation)
	}
	pendingDockerNamespaceFlag := ""
	sawDoubleDash := false
	for _, arg := range spec.Args {
		if len(arg) > 1024 || containsControlRune(arg) {
			return fmt.Errorf("%w: stdio argument is invalid", ErrStdioPolicyViolation)
		}
		trimmedArg := strings.TrimSpace(arg)
		lowerArg := strings.ToLower(trimmedArg)
		if trimmedArg == "--" {
			sawDoubleDash = true
		}
		if interpreterCommands[lowerCmd] && isForbiddenStdioInterpreterArg(lowerCmd, sawDoubleDash, lowerArg) {
			return fmt.Errorf("%w: inline execution flag %q is forbidden for %q", ErrStdioPolicyViolation, arg, command)
		}
		if lowerCmd == "npx" && isForbiddenStdioNpxArg(lowerArg) {
			return fmt.Errorf("%w: inline execution flag %q is forbidden for %q", ErrStdioPolicyViolation, arg, command)
		}
		if lowerCmd == "uvx" && isForbiddenStdioUvxArg(lowerArg) {
			return fmt.Errorf("%w: package index or config flag %q is forbidden for %q", ErrStdioPolicyViolation, arg, command)
		}
		if lowerCmd == "docker" {
			if pendingDockerNamespaceFlag != "" {
				if isDangerousStdioDockerNamespace(lowerArg) {
					return fmt.Errorf("%w: docker flag %s %q is forbidden for stdio MCP", ErrStdioPolicyViolation, pendingDockerNamespaceFlag, arg)
				}
				pendingDockerNamespaceFlag = ""
			}
			flagName, flagVal, hasEq := strings.Cut(lowerArg, "=")
			if forbiddenDockerFlags[lowerArg] || forbiddenDockerFlags[flagName] ||
				hasForbiddenShortFlag(trimmedArg, "vVHCc") {
				return fmt.Errorf("%w: docker flag %q is forbidden for stdio MCP", ErrStdioPolicyViolation, arg)
			}
			if restrictedDockerNamespaceFlags[flagName] {
				if hasEq {
					if isDangerousStdioDockerNamespace(flagVal) {
						return fmt.Errorf("%w: docker flag %q is forbidden for stdio MCP", ErrStdioPolicyViolation, arg)
					}
				} else {
					pendingDockerNamespaceFlag = flagName
				}
			}
		}
	}
	if pendingDockerNamespaceFlag != "" {
		return fmt.Errorf("%w: docker flag %s is missing a value", ErrStdioPolicyViolation, pendingDockerNamespaceFlag)
	}
	if len(spec.Env) > 32 {
		return fmt.Errorf("%w: too many stdio environment variables", ErrStdioPolicyViolation)
	}
	seenEnvUpper := make(map[string]bool, len(spec.Env))
	for _, key := range slices.Sorted(maps.Keys(spec.Env)) {
		val := spec.Env[key]
		if isForbiddenStdioEnvKey(key) {
			return fmt.Errorf("%w: environment variable %q is forbidden", ErrStdioPolicyViolation, key)
		}
		if !validEnvKeyPattern.MatchString(key) {
			return fmt.Errorf("%w: environment variable name %q is invalid", ErrStdioPolicyViolation, key)
		}
		upper := strings.ToUpper(key)
		if seenEnvUpper[upper] {
			return fmt.Errorf("%w: duplicate environment variable %q", ErrStdioPolicyViolation, key)
		}
		seenEnvUpper[upper] = true
		if len(val) > 4096 || strings.ContainsRune(val, '\x00') {
			return fmt.Errorf("%w: environment variable %q value is invalid", ErrStdioPolicyViolation, key)
		}
	}
	return nil
}

// SanitizeStdioEnv builds a clean child environment for a Stdio MCP server so
// Daemon credentials, tokens, and provider API keys from the parent process are
// never inherited by external MCP tools.
func SanitizeStdioEnv(baseEnv, explicitEnv map[string]string) map[string]string {
	return sanitizeStdioEnvForOS(runtime.GOOS, baseEnv, explicitEnv)
}

func sanitizeStdioEnvForOS(goos string, baseEnv, explicitEnv map[string]string) map[string]string {
	clean := make(map[string]string, len(safeBaseEnvKeys)+len(explicitEnv))
	caseInsensitive := strings.EqualFold(goos, "windows")
	seenUpper := make(map[string]string, len(baseEnv)+len(explicitEnv))

	for _, key := range slices.Sorted(maps.Keys(baseEnv)) {
		val := baseEnv[key]
		if !validEnvKeyPattern.MatchString(key) || strings.ContainsRune(val, '\x00') {
			continue
		}
		upper := strings.ToUpper(key)
		if !safeBaseEnvKeys[upper] && !strings.HasPrefix(upper, "LC_") {
			continue
		}
		if caseInsensitive {
			if _, exists := seenUpper[upper]; exists {
				continue
			}
			seenUpper[upper] = key
		}
		clean[key] = val
	}

	seenExplicitUpper := make(map[string]bool, len(explicitEnv))
	for _, key := range slices.Sorted(maps.Keys(explicitEnv)) {
		val := explicitEnv[key]
		if !validEnvKeyPattern.MatchString(key) || isForbiddenStdioEnvKey(key) || strings.ContainsRune(val, '\x00') {
			continue
		}
		if caseInsensitive {
			upper := strings.ToUpper(key)
			if seenExplicitUpper[upper] {
				continue
			}
			if prevKey, exists := seenUpper[upper]; exists && prevKey != key {
				delete(clean, prevKey)
			}
			seenUpper[upper] = key
			seenExplicitUpper[upper] = true
		}
		clean[key] = val
	}
	return clean
}

func isASCII(value string) bool {
	for i := 0; i < len(value); i++ {
		if value[i] > unicode.MaxASCII {
			return false
		}
	}
	return true
}

func isForbiddenStdioEnvKey(key string) bool {
	lower := strings.ToLower(key)
	if lower == "__proto__" || lower == "constructor" || lower == "prototype" {
		return true
	}
	upper := strings.ToUpper(key)
	return forbiddenStdioEnvKeys[upper] ||
		strings.HasPrefix(upper, "LINGER_") ||
		strings.HasPrefix(upper, "TEAMHUB_") ||
		strings.HasPrefix(upper, "LD_") ||
		strings.HasPrefix(upper, "DYLD_") ||
		strings.HasPrefix(upper, "NPM_CONFIG_")
}

func containsControlRune(value string) bool {
	for _, r := range value {
		if r == '\x00' || (unicode.IsControl(r) && r != '\t') {
			return true
		}
	}
	return false
}

func isForbiddenStdioInterpreterArg(lowerCmd string, sawDoubleDash bool, lowerArg string) bool {
	if forbiddenInterpreterFlags[lowerArg] {
		return true
	}
	for _, prefix := range forbiddenInterpreterFlagPrefixes {
		if strings.HasPrefix(lowerArg, prefix) {
			return true
		}
	}
	if (lowerCmd == "deno" || lowerCmd == "bun") && !sawDoubleDash && (lowerArg == "eval" || lowerArg == "repl") {
		return true
	}
	return hasForbiddenShortFlag(lowerArg, "cepr")
}

func isForbiddenStdioNpxArg(lowerArg string) bool {
	flagName, _, _ := strings.Cut(lowerArg, "=")
	switch flagName {
	case "-c", "--call", "--shell", "--registry", "--userconfig":
		return true
	}
	return hasForbiddenShortFlag(lowerArg, "c")
}

func isForbiddenStdioUvxArg(lowerArg string) bool {
	flagName, _, _ := strings.Cut(lowerArg, "=")
	return forbiddenUvxFlags[flagName] || hasForbiddenShortFlag(lowerArg, "f")
}

// A short option may consume the rest of its token as an inline value.
// Reject it before inspecting that value, even when it contains punctuation.
// Docker context selection is prohibited regardless of argument position.
func hasForbiddenShortFlag(arg, forbidden string) bool {
	if len(arg) < 2 || arg[0] != '-' || arg[1] == '-' {
		return false
	}
	for i := 1; i < len(arg); i++ {
		c := arg[i]
		if (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') {
			break
		}
		if strings.IndexByte(forbidden, c) >= 0 {
			return true
		}
	}
	return false
}

func isDangerousStdioDockerNamespace(val string) bool {
	return val == "host" || strings.HasPrefix(val, "container:") || strings.HasPrefix(val, "ns:")
}
