package mcpproxy

import (
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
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
}

var forbiddenInterpreterFlagPrefixes = []string{
	"--eval=",
	"--print=",
	"--require=",
	"--import=",
	"--loader=",
	"--experimental-loader=",
	"--preload=",
}

var forbiddenDockerFlags = map[string]bool{
	"--privileged":   true,
	"-v":             true,
	"--volume":       true,
	"--volumes-from": true,
	"--mount":        true,
	"--cap-add":      true,
	"--security-opt": true,
	"--device":       true,
	"--host":         true,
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

var forbiddenStdioEnvKeys = map[string]bool{
	"PATH":                       true,
	"LD_PRELOAD":                 true,
	"LD_LIBRARY_PATH":            true,
	"LD_AUDIT":                   true,
	"LD_DEBUG_OUTPUT":            true,
	"DYLD_INSERT_LIBRARIES":      true,
	"DYLD_LIBRARY_PATH":          true,
	"DYLD_FRAMEWORK_PATH":        true,
	"DYLD_FALLBACK_LIBRARY_PATH": true,
	"NODE_OPTIONS":               true,
	"NODE_PATH":                  true,
	"NODE_EXTRA_CA_CERTS":        true,
	"PYTHONPATH":                 true,
	"PYTHONSTARTUP":              true,
	"PYTHONINSPECT":              true,
	"PYTHONUSERBASE":             true,
	"PERL5OPT":                   true,
	"RUBYOPT":                    true,
	"GCONV_PATH":                 true,
	"IFS":                        true,
	"BASH_ENV":                   true,
	"ENV":                        true,
	"ZDOTDIR":                    true,
	"DOCKER_HOST":                true,
	"DOCKER_CONFIG":              true,
	"HTTP_PROXY":                 true,
	"HTTPS_PROXY":                true,
	"ALL_PROXY":                  true,
	"NO_PROXY":                   true,
	"SSL_CERT_FILE":              true,
	"SSL_CERT_DIR":               true,
	"NPM_CONFIG_REGISTRY":        true,
	"PIP_INDEX_URL":              true,
	"UV_INDEX_URL":               true,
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
	if command == "" || len(command) > 128 {
		return fmt.Errorf("%w: command is required", ErrStdioPolicyViolation)
	}
	if strings.ContainsAny(command, `/\`) || filepath.Base(command) != command {
		return fmt.Errorf("%w: command must be a bare allowlisted executable name", ErrStdioPolicyViolation)
	}
	lowerCmd := strings.ToLower(strings.TrimSuffix(command, ".exe"))
	if !AllowedStdioCommands[lowerCmd] {
		return fmt.Errorf("%w: executable %q is not in the stdio MCP allowlist", ErrStdioPolicyViolation, command)
	}
	if len(spec.Args) > 32 {
		return fmt.Errorf("%w: too many stdio arguments", ErrStdioPolicyViolation)
	}
	pendingDockerNamespaceFlag := ""
	for i, arg := range spec.Args {
		if len(arg) > 1024 || containsControlRune(arg) {
			return fmt.Errorf("%w: stdio argument is invalid", ErrStdioPolicyViolation)
		}
		trimmedArg := strings.TrimSpace(arg)
		lowerArg := strings.ToLower(trimmedArg)
		if interpreterCommands[lowerCmd] && isForbiddenStdioInterpreterArg(lowerCmd, i, lowerArg) {
			return fmt.Errorf("%w: inline execution flag %q is forbidden for %q", ErrStdioPolicyViolation, arg, command)
		}
		if lowerCmd == "npx" && isForbiddenStdioNpxArg(lowerArg) {
			return fmt.Errorf("%w: inline execution flag %q is forbidden for %q", ErrStdioPolicyViolation, arg, command)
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
				(strings.HasPrefix(lowerArg, "-v") && len(lowerArg) > 2) ||
				trimmedArg == "-H" || (strings.HasPrefix(trimmedArg, "-H") && len(trimmedArg) > 2) {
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
	if len(spec.Env) > 32 {
		return fmt.Errorf("%w: too many stdio environment variables", ErrStdioPolicyViolation)
	}
	for key, val := range spec.Env {
		if !validEnvKeyPattern.MatchString(key) {
			return fmt.Errorf("%w: environment variable name %q is invalid", ErrStdioPolicyViolation, key)
		}
		upper := strings.ToUpper(key)
		if forbiddenStdioEnvKeys[upper] || strings.HasPrefix(upper, "LINGER_") || strings.HasPrefix(upper, "TEAMHUB_") {
			return fmt.Errorf("%w: environment variable %q is forbidden", ErrStdioPolicyViolation, key)
		}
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
	clean := make(map[string]string, len(safeBaseEnvKeys)+len(explicitEnv))
	for key, val := range baseEnv {
		upper := strings.ToUpper(key)
		if safeBaseEnvKeys[upper] || strings.HasPrefix(upper, "LC_") {
			clean[key] = val
		}
	}
	for key, val := range explicitEnv {
		upper := strings.ToUpper(key)
		if !validEnvKeyPattern.MatchString(key) || forbiddenStdioEnvKeys[upper] ||
			strings.HasPrefix(upper, "LINGER_") || strings.HasPrefix(upper, "TEAMHUB_") {
			continue
		}
		clean[key] = val
	}
	return clean
}

func containsControlRune(value string) bool {
	for _, r := range value {
		if r == '\x00' || (unicode.IsControl(r) && r != '\t') {
			return true
		}
	}
	return false
}

func isForbiddenStdioInterpreterArg(lowerCmd string, idx int, lowerArg string) bool {
	if forbiddenInterpreterFlags[lowerArg] {
		return true
	}
	for _, prefix := range forbiddenInterpreterFlagPrefixes {
		if strings.HasPrefix(lowerArg, prefix) {
			return true
		}
	}
	if (lowerCmd == "deno" || lowerCmd == "bun") && idx == 0 && lowerArg == "eval" {
		return true
	}
	if strings.HasPrefix(lowerArg, "-") && !strings.HasPrefix(lowerArg, "--") && len(lowerArg) > 1 {
		if strings.HasPrefix(lowerArg, "-c") || strings.HasPrefix(lowerArg, "-e") ||
			strings.HasPrefix(lowerArg, "-p") || strings.HasPrefix(lowerArg, "-r") {
			return true
		}
		cluster := lowerArg[1:]
		allAlpha := true
		for i := 0; i < len(cluster); i++ {
			if cluster[i] < 'a' || cluster[i] > 'z' {
				allAlpha = false
				break
			}
		}
		if allAlpha && strings.ContainsAny(cluster, "cepr") {
			return true
		}
	}
	return false
}

func isForbiddenStdioNpxArg(lowerArg string) bool {
	return lowerArg == "-c" || lowerArg == "--call" || strings.HasPrefix(lowerArg, "--call=") ||
		(strings.HasPrefix(lowerArg, "-c") && len(lowerArg) > 2)
}

func isDangerousStdioDockerNamespace(val string) bool {
	return val == "host" || strings.HasPrefix(val, "container:")
}
