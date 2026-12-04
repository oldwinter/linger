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
	"strings"
	"unicode"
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

var forbiddenHeaderNames = map[string]bool{
	"connection":          true,
	"keep-alive":          true,
	"proxy-authenticate":  true,
	"proxy-authorization": true,
	"te":                  true,
	"trailer":             true,
	"transfer-encoding":   true,
	"upgrade":             true,
	"host":                true,
	"content-length":      true,
	"forwarded":           true,
	"via":                 true,
}

var forbiddenEnvKeys = map[string]bool{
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

var nonPublicPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/96"),
	netip.MustParsePrefix("::ffff:0:0:0/96"),
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("100::/64"),
	netip.MustParsePrefix("2001::/32"),
	netip.MustParsePrefix("2001:2::/48"),
	netip.MustParsePrefix("2001:10::/28"),
	netip.MustParsePrefix("2001:20::/28"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("fec0::/10"),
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
	if trimmed == "" || len(trimmed) > maxURLBytes {
		return "", fmt.Errorf("%w: URL is required and must be at most 2048 characters", ErrInvalid)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("%w: URL syntax is invalid", ErrInvalid)
	}
	if parsed.User != nil || parsed.Fragment != "" {
		return "", fmt.Errorf("%w: URL must not contain credentials or fragments", ErrInvalid)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "https" {
		return "", fmt.Errorf("%w: external MCP URL must use https", ErrInvalid)
	}
	host := strings.ToLower(strings.TrimRight(parsed.Hostname(), "."))
	if host == "" {
		return "", fmt.Errorf("%w: URL host is required", ErrInvalid)
	}
	if strings.Contains(host, "%") || isBlockedHost(host) {
		return "", fmt.Errorf("%w: target host is blocked by SSRF policy", ErrInvalid)
	}
	if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
		if !isPublicIP(addr) {
			return "", fmt.Errorf("%w: target IP is blocked by SSRF policy", ErrInvalid)
		}
	} else if isAlternativeIPv4Host(host) {
		return "", fmt.Errorf("%w: non-canonical numeric IP host is blocked by SSRF policy", ErrInvalid)
	}
	parsed.Scheme = scheme
	return parsed.String(), nil
}

func isAlternativeIPv4Host(host string) bool {
	parts := strings.Split(host, ".")
	if len(parts) == 0 || len(parts) > 4 {
		return false
	}
	for _, part := range parts {
		if part == "" {
			return false
		}
		if strings.HasPrefix(part, "0x") {
			if len(part) == 2 {
				return false
			}
			for i := 2; i < len(part); i++ {
				c := part[i]
				if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
					return false
				}
			}
			continue
		}
		for i := 0; i < len(part); i++ {
			if part[i] < '0' || part[i] > '9' {
				return false
			}
		}
	}
	return true
}

func isBlockedHost(host string) bool {
	return host == "localhost" ||
		strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".internal") ||
		strings.HasSuffix(host, ".home.arpa") ||
		host == "metadata.google.internal"
}

func isPublicIP(addr netip.Addr) bool {
	if addr.Zone() != "" {
		return false
	}
	unmapped := addr.Unmap()
	if !unmapped.IsValid() || !unmapped.IsGlobalUnicast() || unmapped.IsPrivate() ||
		unmapped.IsLoopback() || unmapped.IsLinkLocalUnicast() || unmapped.IsLinkLocalMulticast() ||
		unmapped.IsMulticast() || unmapped.IsUnspecified() {
		return false
	}
	for _, prefix := range nonPublicPrefixes {
		if prefix.Contains(unmapped) {
			return false
		}
	}
	return true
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
		if trimmedName == "" || len(trimmedName) > 128 || strings.ContainsAny(trimmedName, " \t\r\n:") || containsControl(trimmedName) {
			return nil, nil, fmt.Errorf("%w: invalid HTTP header name", ErrInvalid)
		}
		lower := strings.ToLower(trimmedName)
		if seenLower[lower] {
			return nil, nil, fmt.Errorf("%w: duplicate HTTP header %q", ErrInvalid, trimmedName)
		}
		seenLower[lower] = true
		if forbiddenHeaderNames[lower] || strings.HasPrefix(lower, "x-forwarded-") || strings.HasPrefix(lower, "x-linger-") {
			return nil, nil, fmt.Errorf("%w: HTTP header %q is forbidden", ErrInvalid, trimmedName)
		}
		val := strings.TrimSpace(raw[name])
		if val == "" || len(val) > maxSecretValueSize || strings.ContainsAny(val, "\r\n\x00") {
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
	for i, arg := range args {
		if len(arg) > maxArgBytes || containsControl(arg) {
			return "", nil, fmt.Errorf("%w: stdio argument is invalid", ErrInvalid)
		}
		trimmedArg := strings.TrimSpace(arg)
		lowerArg := strings.ToLower(trimmedArg)
		if interpreterCommands[lowerCmd] && isForbiddenInterpreterArg(lowerCmd, i, lowerArg) {
			return "", nil, fmt.Errorf("%w: inline execution flag %q is forbidden", ErrInvalid, arg)
		}
		if lowerCmd == "npx" && isForbiddenNpxArg(lowerArg) {
			return "", nil, fmt.Errorf("%w: inline execution flag %q is forbidden", ErrInvalid, arg)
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
				strings.HasPrefix(lowerArg, "-v") && len(lowerArg) > 2 ||
				trimmedArg == "-H" || strings.HasPrefix(trimmedArg, "-H") && len(trimmedArg) > 2 {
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
	return trimmed, cleanedArgs, nil
}

func isForbiddenInterpreterArg(lowerCmd string, idx int, lowerArg string) bool {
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
	// Reject single-dash combined or attached short flags such as -uc, -pe,
	// -c"import os", -e"...", or -r./preload.js.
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

func isForbiddenNpxArg(lowerArg string) bool {
	return lowerArg == "-c" || lowerArg == "--call" || strings.HasPrefix(lowerArg, "--call=") ||
		(strings.HasPrefix(lowerArg, "-c") && len(lowerArg) > 2)
}

func isDangerousDockerNamespaceValue(val string) bool {
	return val == "host" || strings.HasPrefix(val, "container:")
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
	previews := make([]SecretMetadata, 0, len(keys))
	for _, key := range keys {
		if !validEnvKeyPattern.MatchString(key) {
			return nil, nil, fmt.Errorf("%w: environment variable name %q is invalid", ErrInvalid, key)
		}
		upper := strings.ToUpper(key)
		if forbiddenEnvKeys[upper] || strings.HasPrefix(upper, "LINGER_") || strings.HasPrefix(upper, "TEAMHUB_") {
			return nil, nil, fmt.Errorf("%w: environment variable %q is forbidden", ErrInvalid, key)
		}
		val := raw[key]
		if len(val) > maxSecretValueSize || strings.ContainsRune(val, '\x00') {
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
		if trimmed == "" || len(trimmed) > 128 || containsControl(trimmed) {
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
	for _, r := range value {
		if r == '\x00' || (unicode.IsControl(r) && r != '\t') {
			return true
		}
	}
	return false
}
