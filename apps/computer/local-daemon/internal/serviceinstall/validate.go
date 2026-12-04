package serviceinstall

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

const (
	maxLabelLength = 128

	defaultDarwinPath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
	defaultLinuxPath  = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
)

var (
	// labelPattern allows safe reverse-DNS and slug identifiers without spaces,
	// path separators, XML metacharacters, or systemd specifiers.
	labelPattern       = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	windowsDriveAbsPat = regexp.MustCompile(`^[A-Za-z]:[\\/]`)
	windowsUNCAbsPat   = regexp.MustCompile(`^\\\\[^\\]+\\[^\\]+`)
)

// ValidateLabel validates a custom service label against strict allowlist rules
// to prevent path traversal, XML injection, and systemd directive injection.
func ValidateLabel(label string) error {
	if label == "" {
		return fmt.Errorf("%w: label must not be empty", ErrInvalidLabel)
	}
	if len(label) > maxLabelLength {
		return fmt.Errorf("%w: label exceeds %d characters", ErrInvalidLabel, maxLabelLength)
	}
	if strings.Contains(label, "..") {
		return fmt.Errorf("%w: label must not contain '..'", ErrInvalidLabel)
	}
	if !labelPattern.MatchString(label) {
		return fmt.Errorf("%w: label %q must start with an alphanumeric character and contain only letters, digits, '.', '-', or '_'", ErrInvalidLabel, label)
	}
	return nil
}

func resolveLabel(platform, explicit string) (string, error) {
	label := strings.TrimSpace(explicit)
	if label == "" {
		return DefaultLabel(platform), nil
	}
	if platform == PlatformLinux && strings.HasSuffix(label, ".service") {
		label = strings.TrimSuffix(label, ".service")
	}
	if err := ValidateLabel(label); err != nil {
		return "", err
	}
	return label, nil
}

// ValidatePath verifies that value is an absolute path for platform without
// control characters, newlines, or NUL bytes that could inject unit directives.
func ValidatePath(field, value, platform string) error {
	if value == "" {
		return fmt.Errorf("%w: %s must not be empty", ErrInvalidPath, field)
	}
	if containsControlChar(value) {
		return fmt.Errorf("%w: %s must not contain control characters or newlines", ErrInvalidPath, field)
	}
	if !isAbsForPlatform(platform, value) {
		return fmt.Errorf("%w: %s must be an absolute path: %q", ErrInvalidPath, field, value)
	}
	return nil
}

func containsControlChar(value string) bool {
	for i := 0; i < len(value); i++ {
		if value[i] < 0x20 || value[i] == 0x7f {
			return true
		}
	}
	return false
}

func isAbsForPlatform(platform, value string) bool {
	switch platform {
	case PlatformWindows:
		return windowsDriveAbsPat.MatchString(value) || windowsUNCAbsPat.MatchString(value)
	default:
		return strings.HasPrefix(value, "/")
	}
}

func cleanForPlatform(platform, value string) string {
	switch platform {
	case PlatformWindows:
		normalized := strings.ReplaceAll(value, "/", `\`)
		if windowsDriveAbsPat.MatchString(normalized) {
			drive := normalized[:2]
			rest := strings.ReplaceAll(normalized[2:], `\`, "/")
			cleaned := path.Clean(rest)
			if !strings.HasPrefix(cleaned, "/") {
				cleaned = "/" + cleaned
			}
			return drive + strings.ReplaceAll(cleaned, "/", `\`)
		}
		return normalized
	default:
		return path.Clean(value)
	}
}

func joinForPlatform(platform string, elems ...string) string {
	switch platform {
	case PlatformWindows:
		parts := make([]string, 0, len(elems))
		for _, elem := range elems {
			trimmed := strings.Trim(elem, `\/`)
			if len(parts) == 0 && (windowsDriveAbsPat.MatchString(elem) || windowsUNCAbsPat.MatchString(elem)) {
				parts = append(parts, strings.TrimRight(strings.ReplaceAll(elem, "/", `\`), `\`))
				continue
			}
			if trimmed != "" {
				parts = append(parts, strings.ReplaceAll(trimmed, "/", `\`))
			}
		}
		return strings.Join(parts, `\`)
	default:
		return path.Join(elems...)
	}
}

// EscapeXML escapes value for safe inclusion in XML text content.
func EscapeXML(value string) (string, error) {
	if containsControlChar(value) {
		return "", fmt.Errorf("%w: XML value must not contain control characters", ErrInvalidPath)
	}
	var buf bytes.Buffer
	if err := xml.EscapeText(&buf, []byte(value)); err != nil {
		return "", err
	}
	return buf.String(), nil
}

// EscapeSystemdValue escapes a raw systemd directive value (such as WorkingDirectory
// or StandardOutput=append:...) by rejecting control characters and doubling '%'
// specifiers.
func EscapeSystemdValue(value string) (string, error) {
	if containsControlChar(value) {
		return "", fmt.Errorf("%w: systemd value must not contain control characters or newlines", ErrInvalidPath)
	}
	return strings.ReplaceAll(value, "%", "%%"), nil
}

// EscapeSystemdExecArg escapes one ExecStart argument according to systemd
// quoting rules, escaping backslashes, double quotes, '$' environment expansions,
// and '%' specifiers.
func EscapeSystemdExecArg(value string) (string, error) {
	if containsControlChar(value) {
		return "", fmt.Errorf("%w: systemd argument must not contain control characters or newlines", ErrInvalidPath)
	}
	needsQuote := value == "" || strings.ContainsAny(value, " \t\"'\\$;")
	escaped := strings.ReplaceAll(value, "%", "%%")
	if !needsQuote {
		return escaped, nil
	}
	escaped = strings.ReplaceAll(escaped, `\`, `\\`)
	escaped = strings.ReplaceAll(escaped, `"`, `\"`)
	escaped = strings.ReplaceAll(escaped, `$`, `$$`)
	return `"` + escaped + `"`, nil
}

// EscapeSystemdEnvAssignment formats KEY=VALUE as a quoted systemd Environment=
// assignment with backslashes, double quotes, and '%' specifiers escaped.
func EscapeSystemdEnvAssignment(key, value string) (string, error) {
	if containsControlChar(key) || containsControlChar(value) {
		return "", fmt.Errorf("%w: environment variable must not contain control characters", ErrInvalidPath)
	}
	escaped := strings.ReplaceAll(key+"="+value, `\`, `\\`)
	escaped = strings.ReplaceAll(escaped, `"`, `\"`)
	escaped = strings.ReplaceAll(escaped, `%`, `%%`)
	return `"` + escaped + `"`, nil
}

// SafeEnvironment selects only essential, non-secret environment variables for
// the target platform so credentials and API keys are never written into service
// definitions.
func SafeEnvironment(platform, homeDir string, source map[string]string) map[string]string {
	result := map[string]string{
		"HOME": homeDir,
	}
	switch platform {
	case PlatformDarwin:
		pathVal := strings.TrimSpace(envLookup(source, "PATH"))
		if pathVal == "" || containsControlChar(pathVal) {
			pathVal = defaultDarwinPath
		}
		result["PATH"] = pathVal
		if lang := strings.TrimSpace(envLookup(source, "LANG")); lang != "" && !containsControlChar(lang) {
			result["LANG"] = lang
		}
	case PlatformLinux:
		pathVal := strings.TrimSpace(envLookup(source, "PATH"))
		if pathVal == "" || containsControlChar(pathVal) {
			pathVal = defaultLinuxPath
		}
		result["PATH"] = pathVal
		for _, key := range []string{"LANG", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR"} {
			if val := strings.TrimSpace(envLookup(source, key)); val != "" && !containsControlChar(val) {
				result[key] = val
			}
		}
	}
	return result
}

func sortedEnvKeys(env map[string]string) []string {
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func envLookup(env map[string]string, name string) string {
	if env == nil {
		return ""
	}
	if val, ok := env[name]; ok {
		return val
	}
	for k, v := range env {
		if strings.EqualFold(k, name) {
			return v
		}
	}
	return ""
}

// writeFileAtomic writes content to targetPath atomically inside its user-owned
// parent directory with mode (0600 or 0644), refusing to follow a symlink target.
func writeFileAtomic(targetPath string, content []byte, mode os.FileMode) error {
	parent := filepath.Dir(targetPath)
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return fmt.Errorf("create service directory %q: %w", parent, err)
	}
	if info, err := os.Lstat(targetPath); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: refusing to overwrite symlink at %q", ErrInvalidPath, targetPath)
		}
		if info.IsDir() {
			return fmt.Errorf("%w: service target %q is a directory", ErrInvalidPath, targetPath)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	var nonce [12]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	tmpPath := filepath.Join(parent, "."+filepath.Base(targetPath)+"."+hex.EncodeToString(nonce[:])+".tmp")
	file, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return fmt.Errorf("create temporary service file: %w", err)
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := file.Write(content); err != nil {
		_ = file.Close()
		return fmt.Errorf("write temporary service file: %w", err)
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return fmt.Errorf("sync temporary service file: %w", err)
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("close temporary service file: %w", err)
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return fmt.Errorf("publish service file %q: %w", targetPath, err)
	}
	cleanup = false
	return nil
}
