// Package testgorace merges and injects GORACE options (defaulting to
// atexit_sleep_ms=0) for sanitized fake test-binary subprocesses spawned under
// `go test -race`.
package testgorace

import (
	"os"
	"runtime"
	"slices"
	"strings"
)

const (
	// EnvKey is the Go race detector runtime configuration variable.
	EnvKey = "GORACE"
	// DefaultOption disables ThreadSanitizer's default 1-second atexit sleep on
	// short-lived fake test-binary subprocesses spawned under `go test -race`.
	DefaultOption = "atexit_sleep_ms=0"
)

// EnvValue ensures atexit_sleep_ms is configured on base without clobbering
// any existing GORACE options or an explicit atexit_sleep_ms override.
func EnvValue(base string) string {
	trimmed := strings.TrimSpace(base)
	if trimmed == "" {
		return DefaultOption
	}
	if hasAtexitSleepOption(trimmed) {
		return trimmed
	}
	return trimmed + " " + DefaultOption
}

func isTSanSeparator(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == ',' || c == ':'
}

// hasAtexitSleepOption scans raw using ThreadSanitizer's FlagParser key=value
// grammar: separators (' ', '\t', '\n', '\r', ',', ':') delimit flags, and only
// a quote ('\” or '"') immediately following '=' starts a quoted value. Quotes
// inside unquoted values are literal characters, and a closing quote terminates
// the value so an immediately adjacent flag starts on the next byte.
func hasAtexitSleepOption(raw string) bool {
	found := false
	n := len(raw)
	for i := 0; i < n; {
		for i < n && isTSanSeparator(raw[i]) {
			i++
		}
		if i >= n {
			break
		}
		keyStart := i
		for i < n && raw[i] != '=' && !isTSanSeparator(raw[i]) {
			i++
		}
		key := raw[keyStart:i]
		if i >= n || raw[i] != '=' {
			continue
		}
		i++ // consume '='
		var val string
		if i < n && (raw[i] == '\'' || raw[i] == '"') {
			quote := raw[i]
			i++ // consume opening quote
			valStart := i
			for i < n && raw[i] != quote {
				i++
			}
			val = raw[valStart:i]
			if i < n {
				i++ // consume closing quote
			}
		} else {
			valStart := i
			for i < n && !isTSanSeparator(raw[i]) {
				i++
			}
			val = raw[valStart:i]
		}
		if key == "atexit_sleep_ms" {
			found = strings.TrimSpace(val) != ""
		}
	}
	return found
}

func isGoRaceKey(key string, caseInsensitive bool) bool {
	if caseInsensitive {
		return strings.EqualFold(key, EnvKey)
	}
	return key == EnvKey
}

// Inherited merges DefaultOption with the current process's GORACE value.
func Inherited() string {
	return EnvValue(os.Getenv(EnvKey))
}

// EnvEntry returns a single canonical GORACE=VALUE entry merged with the
// current process's GORACE value.
func EnvEntry() string {
	return EnvKey + "=" + Inherited()
}

// WithMap returns a copy of env with canonical GORACE configured for fake test
// subprocesses. On Unix, only the exact GORACE key is matched and all other
// keys are preserved byte-for-byte; on Windows, case-folded aliases are matched
// (preferring canonical non-empty GORACE, then deterministic sorted alias
// order) and folded into canonical GORACE. If no matched entry is non-empty,
// the current process's GORACE value is inherited and merged.
// The input map is never mutated.
func WithMap(env map[string]string) map[string]string {
	return withMap(env, runtime.GOOS == "windows")
}

func withMap(env map[string]string, caseInsensitive bool) map[string]string {
	out := make(map[string]string, len(env)+1)
	var canonicalValue string
	hasCanonical := false
	var aliasKeys []string
	for key, value := range env {
		if !isGoRaceKey(key, caseInsensitive) {
			out[key] = value
			continue
		}
		if key == EnvKey {
			if trimmed := strings.TrimSpace(value); trimmed != "" {
				canonicalValue = trimmed
				hasCanonical = true
			}
			continue
		}
		aliasKeys = append(aliasKeys, key)
	}
	if hasCanonical {
		out[EnvKey] = EnvValue(canonicalValue)
		return out
	}
	if len(aliasKeys) > 0 {
		slices.Sort(aliasKeys)
		for i := len(aliasKeys) - 1; i >= 0; i-- {
			if trimmed := strings.TrimSpace(env[aliasKeys[i]]); trimmed != "" {
				out[EnvKey] = EnvValue(trimmed)
				return out
			}
		}
	}
	out[EnvKey] = Inherited()
	return out
}

// WithSlice returns a copy of env with canonical GORACE configured for fake
// test subprocesses. On Unix, only exact GORACE entries are matched and all
// other entries are preserved byte-for-byte; on Windows, case-folded aliases
// are matched and folded into a single canonical GORACE entry (last non-empty
// value wins). If no matched entry is non-empty, the current process's GORACE
// value is inherited and merged. The input slice is never mutated.
func WithSlice(env []string) []string {
	return withSlice(env, runtime.GOOS == "windows")
}

func withSlice(env []string, caseInsensitive bool) []string {
	out := make([]string, 0, len(env)+1)
	var existing string
	hasExplicit := false
	for _, entry := range env {
		key, value, ok := strings.Cut(entry, "=")
		if ok && isGoRaceKey(key, caseInsensitive) {
			if trimmed := strings.TrimSpace(value); trimmed != "" {
				existing = trimmed
				hasExplicit = true
			}
			continue
		}
		out = append(out, entry)
	}
	if hasExplicit {
		out = append(out, EnvKey+"="+EnvValue(existing))
	} else {
		out = append(out, EnvEntry())
	}
	return out
}
