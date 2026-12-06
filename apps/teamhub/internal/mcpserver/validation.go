// Package mcpserver manages Per-Agent and Tenant-shared external MCP server
// configurations with encrypted secret storage, SSRF protection, controlled
// Stdio executable allowlisting, and redacted metadata projection.
package mcpserver

import (
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

// Domain errors mapped by TeamHub HTTP handlers.
var (
	ErrInvalid        = errors.New("external MCP server configuration is invalid")
	ErrForbidden      = errors.New("caller is not authorized to manage this MCP server")
	ErrNotFound       = errors.New("external MCP server or Agent was not found")
	ErrConflict       = errors.New("an external MCP server with that name already exists")
	ErrStorageMissing = errors.New("secret encryption key is not configured for storing MCP credentials")
)

const (
	// MaxServersPerScope bounds how many MCP servers one Agent or Tenant may register.
	MaxServersPerScope = 20
	maxURLBytes        = 2048
	maxArgsCount       = 32
	maxArgBytes        = 1024
	maxSecretEntries   = 32
	maxSecretValueSize = 4096
	maxAllowedTools    = 100
)

var (
	validServerNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
	validEnvKeyPattern     = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
)

var reservedNames = map[string]bool{
	"computer":                     true,
	"browser":                      true,
	"linger_teamhub_collaboration": true,
	"__proto__":                    true,
	"constructor":                  true,
	"prototype":                    true,
}

var allowedStdioCommands = map[string]bool{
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

var forbiddenHeaderNames = map[string]bool{
	"connection":          true,
	"keep-alive":          true,
	"proxy-authenticate":  true,
	"proxy-authorization": true,
	"proxy-connection":    true,
	"te":                  true,
	"trailer":             true,
	"transfer-encoding":   true,
	"upgrade":             true,
	"host":                true,
	"content-length":      true,
	"expect":              true,
	"forwarded":           true,
	"via":                 true,
	"x-real-ip":           true,
	"x-original-url":      true,
	"x-rewrite-url":       true,
}

var forbiddenEnvKeys = map[string]bool{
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
	"PIP_INDEX_URL":                true,
	"PIP_EXTRA_INDEX_URL":          true,
	"PIP_CONFIG_FILE":              true,
	"PIP_FIND_LINKS":               true,
	"UV_INDEX_URL":                 true,
	"UV_DEFAULT_INDEX":             true,
	"UV_EXTRA_INDEX_URL":           true,
	"UV_CONFIG_FILE":               true,
}

// SecretMetadata is the redacted preview persisted beside encrypted ciphertext
// so read APIs can show configured keys without decrypting or exposing secrets.
type SecretMetadata struct {
	Key           string `json:"key"`
	Kind          string `json:"kind"`
	MaskedPreview string `json:"masked_preview"`
}

// ValidateServerName checks that name is a valid, non-reserved MCP server slug.
func ValidateServerName(name string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if !validServerNamePattern.MatchString(trimmed) {
		return "", fmt.Errorf("%w: MCP server name must use letters, digits, hyphens, or underscores (1-64 chars)", ErrInvalid)
	}
	if reservedNames[strings.ToLower(trimmed)] {
		return "", fmt.Errorf("%w: MCP server name %q is reserved", ErrInvalid, trimmed)
	}
	return trimmed, nil
}

// ValidateExternalURL enforces HTTPS-only transport and blocks loopback,
// private, link-local, metadata, CGNAT, and internal host targets.
func ValidateExternalURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxURLBytes || !utf8.ValidString(trimmed) || containsControl(trimmed) || strings.ContainsAny(trimmed, " \t\r\n") {
		return "", fmt.Errorf("%w: URL is required and must be at most 2048 characters", ErrInvalid)
	}
	// Reject backslashes in the authority section before parsing so Go net/url
	// and WHATWG URL parsers in downstream Node.js relays cannot disagree on
	// host boundaries (for example https://127.0.0.1\@example.com).
	if _, afterScheme, hasSep := strings.Cut(trimmed, "://"); hasSep {
		authority := afterScheme
		if idx := strings.IndexAny(authority, "/?#"); idx >= 0 {
			authority = authority[:idx]
		}
		if strings.ContainsRune(authority, '\\') {
			return "", fmt.Errorf("%w: URL authority must not contain backslashes", ErrInvalid)
		}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("%w: URL syntax is invalid", ErrInvalid)
	}
	if parsed.Opaque != "" || parsed.User != nil || parsed.Fragment != "" {
		return "", fmt.Errorf("%w: URL must not contain credentials or fragments", ErrInvalid)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "https" {
		return "", fmt.Errorf("%w: external MCP URL must use https", ErrInvalid)
	}
	if strings.HasSuffix(parsed.Host, ":") {
		return "", fmt.Errorf("%w: URL port is invalid", ErrInvalid)
	}
	if portStr := parsed.Port(); portStr != "" {
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return "", fmt.Errorf("%w: URL port is out of range", ErrInvalid)
		}
	}
	rawHost := parsed.Hostname()
	if rawHost == "" || strings.HasPrefix(rawHost, ".") || strings.HasSuffix(rawHost, ".") || strings.Contains(rawHost, "..") || strings.ContainsAny(rawHost, "\\/@") {
		return "", fmt.Errorf("%w: URL host is invalid", ErrInvalid)
	}
	normalized := netaddr.NormalizeHost(rawHost)
	if normalized == "" {
		return "", fmt.Errorf("%w: URL host is required", ErrInvalid)
	}
	if err := netaddr.ValidatePublicHostSyntax(rawHost); err != nil {
		return "", fmt.Errorf("%w: target host is blocked by SSRF policy (%w)", ErrInvalid, err)
	}
	if _, parseErr := netip.ParseAddr(normalized); parseErr != nil {
		if !isValidPublicHostname(normalized) {
			return "", fmt.Errorf("%w: target host is not a valid public DNS hostname", ErrInvalid)
		}
	}
	parsed.Scheme = scheme
	return parsed.String(), nil
}

// ValidateHeaders checks HTTP authentication headers against hop-by-hop and
// internal relay header restrictions and returns a cleaned map plus redacted
// previews.
func ValidateHeaders(raw map[string]string) (map[string]string, []SecretMetadata, error) {
	if len(raw) == 0 {
		return nil, []SecretMetadata{}, nil
	}
	if len(raw) > maxSecretEntries {
		return nil, nil, fmt.Errorf("%w: too many HTTP headers", ErrInvalid)
	}
	cleaned := make(map[string]string, len(raw))
	seenLower := make(map[string]bool, len(raw))
	keys := make([]string, 0, len(raw))
	for name := range raw {
		keys = append(keys, name)
	}
	sort.Strings(keys)
	previews := make([]SecretMetadata, 0, len(keys))
	for _, name := range keys {
		trimmedName := strings.TrimSpace(name)
		if trimmedName == "" || len(trimmedName) > 128 || !isValidHeaderName(trimmedName) {
			return nil, nil, fmt.Errorf("%w: invalid HTTP header name", ErrInvalid)
		}
		lower := strings.ToLower(trimmedName)
		if seenLower[lower] {
			return nil, nil, fmt.Errorf("%w: duplicate HTTP header %q", ErrInvalid, trimmedName)
		}
		seenLower[lower] = true
		if isPrototypeKey(lower) || forbiddenHeaderNames[lower] ||
			strings.HasPrefix(lower, "x-forwarded-") ||
			strings.HasPrefix(lower, "x-linger-") ||
			strings.HasPrefix(lower, "x-teamhub-") {
			return nil, nil, fmt.Errorf("%w: HTTP header %q is forbidden", ErrInvalid, trimmedName)
		}
		val := strings.TrimSpace(raw[name])
		if val == "" || len(val) > maxSecretValueSize || !utf8.ValidString(val) || containsControl(val) {
			return nil, nil, fmt.Errorf("%w: invalid HTTP header value for %q", ErrInvalid, trimmedName)
		}
		cleaned[trimmedName] = val
		previews = append(previews, SecretMetadata{
			Key:           trimmedName,
			Kind:          "header",
			MaskedPreview: MaskSecretValue(val),
		})
	}
	return cleaned, previews, nil
}

// ValidateStdioCommand enforces the executable allowlist and argument safety
// policy for controlled Stdio MCP servers.
func ValidateStdioCommand(command string, args []string) (string, []string, error) {
	trimmed := strings.TrimSpace(command)
	if trimmed == "" || len(trimmed) > 128 {
		return "", nil, fmt.Errorf("%w: stdio command is required", ErrInvalid)
	}
	if strings.ContainsAny(trimmed, `/\`) || filepath.Base(trimmed) != trimmed {
		return "", nil, fmt.Errorf("%w: stdio command must be an allowlisted executable name without a path", ErrInvalid)
	}
	lowerCmd := strings.ToLower(strings.TrimSuffix(trimmed, ".exe"))
	if !allowedStdioCommands[lowerCmd] {
		return "", nil, fmt.Errorf("%w: stdio command %q is not in the executable allowlist", ErrInvalid, trimmed)
	}
	if len(args) > maxArgsCount {
		return "", nil, fmt.Errorf("%w: too many stdio arguments", ErrInvalid)
	}
	cleanedArgs := make([]string, 0, len(args))
	pendingDockerNamespaceFlag := ""
	sawPositional := false
	sawDoubleDash := false
	for _, arg := range args {
		if len(arg) > maxArgBytes || !utf8.ValidString(arg) || containsControl(arg) {
			return "", nil, fmt.Errorf("%w: stdio argument is invalid", ErrInvalid)
		}
		trimmedArg := strings.TrimSpace(arg)
		lowerArg := strings.ToLower(trimmedArg)
		if trimmedArg == "--" {
			sawDoubleDash = true
		}
		isFirstPositional := !sawPositional && !sawDoubleDash && trimmedArg != "" && !strings.HasPrefix(trimmedArg, "-")
		if isFirstPositional {
			sawPositional = true
		}
		if interpreterCommands[lowerCmd] && isForbiddenInterpreterArg(lowerCmd, sawDoubleDash, lowerArg) {
			return "", nil, fmt.Errorf("%w: inline execution flag %q is forbidden", ErrInvalid, arg)
		}
		if lowerCmd == "npx" && isForbiddenNpxArg(lowerArg) {
			return "", nil, fmt.Errorf("%w: inline execution flag %q is forbidden", ErrInvalid, arg)
		}
		if lowerCmd == "uvx" && isForbiddenUvxArg(lowerArg) {
			return "", nil, fmt.Errorf("%w: package index or config flag %q is forbidden", ErrInvalid, arg)
		}
		if lowerCmd == "docker" {
			if pendingDockerNamespaceFlag != "" {
				if isDangerousDockerNamespaceValue(lowerArg) {
					return "", nil, fmt.Errorf("%w: docker flag %s %q is forbidden", ErrInvalid, pendingDockerNamespaceFlag, arg)
				}
				pendingDockerNamespaceFlag = ""
			}
			flagName, flagVal, hasEq := strings.Cut(lowerArg, "=")
			if forbiddenDockerFlags[lowerArg] || forbiddenDockerFlags[flagName] ||
				isForbiddenDockerShortFlag(trimmedArg, lowerArg, sawPositional) {
				return "", nil, fmt.Errorf("%w: docker flag %q is forbidden", ErrInvalid, arg)
			}
			if restrictedDockerNamespaceFlags[flagName] {
				if hasEq {
					if isDangerousDockerNamespaceValue(flagVal) {
						return "", nil, fmt.Errorf("%w: docker flag %q is forbidden", ErrInvalid, arg)
					}
				} else {
					pendingDockerNamespaceFlag = flagName
				}
			}
		}
		cleanedArgs = append(cleanedArgs, arg)
	}
	if pendingDockerNamespaceFlag != "" {
		return "", nil, fmt.Errorf("%w: docker flag %s is missing a value", ErrInvalid, pendingDockerNamespaceFlag)
	}
	return trimmed, cleanedArgs, nil
}

func isForbiddenInterpreterArg(lowerCmd string, sawDoubleDash bool, lowerArg string) bool {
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
	// Reject single-dash combined or attached short flags such as -uc, -pe,
	// -c"import os", -e"...", or -r./preload.js.
	if strings.HasPrefix(lowerArg, "-") && !strings.HasPrefix(lowerArg, "--") && len(lowerArg) > 1 {
		if strings.HasPrefix(lowerArg, "-c") || strings.HasPrefix(lowerArg, "-e") ||
			strings.HasPrefix(lowerArg, "-p") || strings.HasPrefix(lowerArg, "-r") {
			return true
		}
		if isAlphaShortFlagCluster(lowerArg) && strings.ContainsAny(lowerArg[1:], "cepr") {
			return true
		}
	}
	return false
}

func isForbiddenNpxArg(lowerArg string) bool {
	flagName, _, _ := strings.Cut(lowerArg, "=")
	switch flagName {
	case "-c", "--call", "--shell", "--registry", "--userconfig":
		return true
	}
	if strings.HasPrefix(lowerArg, "-c") && len(lowerArg) > 2 {
		return true
	}
	return isAlphaShortFlagCluster(lowerArg) && strings.ContainsRune(lowerArg[1:], 'c')
}

func isForbiddenUvxArg(lowerArg string) bool {
	flagName, _, _ := strings.Cut(lowerArg, "=")
	if forbiddenUvxFlags[flagName] {
		return true
	}
	return strings.HasPrefix(lowerArg, "-f") && len(lowerArg) > 2
}

func isForbiddenDockerShortFlag(trimmedArg, lowerArg string, sawSubcommand bool) bool {
	if strings.HasPrefix(lowerArg, "-v") && len(lowerArg) > 2 {
		return true
	}
	if trimmedArg == "-H" || (strings.HasPrefix(trimmedArg, "-H") && len(trimmedArg) > 2) {
		return true
	}
	if !sawSubcommand && (lowerArg == "-c" || (strings.HasPrefix(lowerArg, "-c") && len(lowerArg) > 2)) {
		return true
	}
	if isAlphaShortFlagCluster(lowerArg) {
		if strings.ContainsRune(lowerArg[1:], 'v') {
			return true
		}
		if strings.ContainsRune(trimmedArg[1:], 'H') {
			return true
		}
		if !sawSubcommand && strings.ContainsRune(lowerArg[1:], 'c') {
			return true
		}
	}
	return false
}

func isAlphaShortFlagCluster(arg string) bool {
	if !strings.HasPrefix(arg, "-") || strings.HasPrefix(arg, "--") || len(arg) <= 1 {
		return false
	}
	for i := 1; i < len(arg); i++ {
		c := arg[i]
		if (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') {
			return false
		}
	}
	return true
}

func isDangerousDockerNamespaceValue(val string) bool {
	return val == "host" || strings.HasPrefix(val, "container:") || strings.HasPrefix(val, "ns:")
}

// ValidateStdioEnv validates secret environment variables supplied to a
// controlled Stdio MCP server and produces redacted previews.
func ValidateStdioEnv(raw map[string]string) (map[string]string, []SecretMetadata, error) {
	if len(raw) == 0 {
		return nil, []SecretMetadata{}, nil
	}
	if len(raw) > maxSecretEntries {
		return nil, nil, fmt.Errorf("%w: too many environment variables", ErrInvalid)
	}
	keys := make([]string, 0, len(raw))
	for k := range raw {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	cleaned := make(map[string]string, len(raw))
	seenUpper := make(map[string]bool, len(raw))
	previews := make([]SecretMetadata, 0, len(keys))
	for _, key := range keys {
		if !validEnvKeyPattern.MatchString(key) {
			return nil, nil, fmt.Errorf("%w: environment variable name %q is invalid", ErrInvalid, key)
		}
		upper := strings.ToUpper(key)
		if seenUpper[upper] {
			return nil, nil, fmt.Errorf("%w: duplicate environment variable %q", ErrInvalid, key)
		}
		seenUpper[upper] = true
		if isPrototypeKey(strings.ToLower(key)) ||
			forbiddenEnvKeys[upper] ||
			strings.HasPrefix(upper, "LINGER_") ||
			strings.HasPrefix(upper, "TEAMHUB_") ||
			strings.HasPrefix(upper, "LD_") ||
			strings.HasPrefix(upper, "DYLD_") ||
			strings.HasPrefix(upper, "NPM_CONFIG_") {
			return nil, nil, fmt.Errorf("%w: environment variable %q is forbidden", ErrInvalid, key)
		}
		val := raw[key]
		if len(val) > maxSecretValueSize || !utf8.ValidString(val) || strings.ContainsRune(val, '\x00') {
			return nil, nil, fmt.Errorf("%w: environment variable value for %q is invalid", ErrInvalid, key)
		}
		cleaned[key] = val
		previews = append(previews, SecretMetadata{
			Key:           key,
			Kind:          "env",
			MaskedPreview: MaskSecretValue(val),
		})
	}
	return cleaned, previews, nil
}

// ValidateAllowedTools deduplicates and validates optional MCP tool allowlists.
func ValidateAllowedTools(tools []string) ([]string, error) {
	if len(tools) == 0 {
		return []string{}, nil
	}
	if len(tools) > maxAllowedTools {
		return nil, fmt.Errorf("%w: allowed_tools exceeds maximum of %d", ErrInvalid, maxAllowedTools)
	}
	seen := make(map[string]bool, len(tools))
	out := make([]string, 0, len(tools))
	for _, tool := range tools {
		trimmed := strings.TrimSpace(tool)
		if trimmed == "" || len(trimmed) > 128 || !utf8.ValidString(trimmed) || containsControl(trimmed) {
			return nil, fmt.Errorf("%w: invalid allowed tool name", ErrInvalid)
		}
		if seen[trimmed] {
			continue
		}
		seen[trimmed] = true
		out = append(out, trimmed)
	}
	sort.Strings(out)
	return out, nil
}

// MaskSecretValue produces a non-reversible redacted preview safe for UI and
// API responses without exposing enough material to recover the secret.
func MaskSecretValue(value string) string {
	trimmed := strings.TrimSpace(value)
	prefix := ""
	secret := trimmed
	if scheme, rest, ok := strings.Cut(trimmed, " "); ok {
		lowerScheme := strings.ToLower(scheme)
		if lowerScheme == "bearer" || lowerScheme == "basic" || lowerScheme == "token" {
			prefix = scheme + " "
			secret = strings.TrimSpace(rest)
		}
	}
	runes := []rune(secret)
	if len(runes) < 12 {
		return prefix + "****"
	}
	return prefix + "****" + string(runes[len(runes)-4:])
}

func containsControl(value string) bool {
	if !utf8.ValidString(value) {
		return true
	}
	for _, r := range value {
		if r == '\x00' || (unicode.IsControl(r) && r != '\t') {
			return true
		}
	}
	return false
}

func isPrototypeKey(lower string) bool {
	return lower == "__proto__" || lower == "constructor" || lower == "prototype"
}

// isValidHeaderName validates RFC 9110 HTTP field-name token characters (tchar).
func isValidHeaderName(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			continue
		}
		switch c {
		case '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~':
			continue
		default:
			return false
		}
	}
	return true
}

// isValidPublicHostname verifies that host is a multi-label ASCII DNS name
// free of non-ASCII IDNA confusables and non-public local suffixes.
func isValidPublicHostname(host string) bool {
	if len(host) == 0 || len(host) > 253 || !strings.Contains(host, ".") {
		return false
	}
	if host == "localdomain" ||
		strings.HasSuffix(host, ".localdomain") ||
		strings.HasSuffix(host, ".lan") ||
		strings.HasSuffix(host, ".corp") ||
		strings.HasSuffix(host, ".home") ||
		strings.HasSuffix(host, ".intranet") ||
		strings.HasSuffix(host, ".localnet") ||
		strings.HasSuffix(host, ".private") {
		return false
	}
	labels := strings.Split(host, ".")
	if len(labels) < 2 {
		return false
	}
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 {
			return false
		}
		if !isASCIILetterOrDigit(label[0]) || !isASCIILetterOrDigit(label[len(label)-1]) {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if !isASCIILetterOrDigit(c) && c != '-' {
				return false
			}
		}
	}
	return true
}

func isASCIILetterOrDigit(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
}
