package testgorace

import (
	"os"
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

func hasAtexitSleepOption(raw string) bool {
	fields := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ' ' || r == '\t' || r == '\n' || r == '\r' || r == ',' || r == ':'
	})
	for _, field := range fields {
		key, val, ok := strings.Cut(field, "=")
		if ok && key == "atexit_sleep_ms" && strings.TrimSpace(val) != "" {
			return true
		}
	}
	return false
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
// subprocesses. If env already has a non-empty GORACE entry (case-insensitive),
// its options are preserved and atexit_sleep_ms=0 is appended only when absent;
// otherwise the current process's GORACE value is inherited and merged.
// The input map is never mutated.
func WithMap(env map[string]string) map[string]string {
	out := make(map[string]string, len(env)+1)
	var existing string
	hasExplicit := false
	for key, value := range env {
		if strings.EqualFold(key, EnvKey) {
			if trimmed := strings.TrimSpace(value); trimmed != "" {
				if !hasExplicit || key == EnvKey {
					existing = trimmed
					hasExplicit = true
				}
			}
			continue
		}
		out[key] = value
	}
	if hasExplicit {
		out[EnvKey] = EnvValue(existing)
	} else {
		out[EnvKey] = Inherited()
	}
	return out
}

// WithSlice returns a copy of env with canonical GORACE configured for fake
// test subprocesses. Existing GORACE entries (case-insensitive) are folded into
// a single canonical GORACE entry (the last non-empty value wins); if none has
// a non-empty value, the current process's GORACE value is inherited and
// merged. The input slice is never mutated.
func WithSlice(env []string) []string {
	out := make([]string, 0, len(env)+1)
	var existing string
	hasExplicit := false
	for _, entry := range env {
		key, value, ok := strings.Cut(entry, "=")
		if ok && strings.EqualFold(strings.TrimSpace(key), EnvKey) {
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
