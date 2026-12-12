//go:build !windows

package precheck

import (
	"os"
	"path/filepath"
	"strings"
)

var unixAllowedEnvKeys = map[string]struct{}{
	"PATH":            {},
	"HOME":            {},
	"USER":            {},
	"LOGNAME":         {},
	"SHELL":           {},
	"LANG":            {},
	"LC_ALL":          {},
	"LC_CTYPE":        {},
	"TMPDIR":          {},
	"TEMP":            {},
	"TMP":             {},
	"TERM":            {},
	"TZ":              {},
	"XDG_CONFIG_HOME": {},
	"XDG_CACHE_HOME":  {},
	"XDG_DATA_HOME":   {},
	"XDG_STATE_HOME":  {},
	"NO_COLOR":        {},
}

var unixRequiredPaths = []string{
	"/opt/homebrew/bin",
	"/usr/local/bin",
	"/usr/bin",
	"/bin",
}

func matchAllowedEnvKey(key string) (string, bool) {
	_, ok := unixAllowedEnvKeys[key]
	return key, ok
}

func normalizeEnvPath(hostPath, teamHubCLIBin string) string {
	seen := make(map[string]struct{}, 16)
	entries := make([]string, 0, 16)
	add := func(dir string) {
		trimmed := strings.TrimSpace(dir)
		if trimmed == "" {
			return
		}
		if _, exists := seen[trimmed]; exists {
			return
		}
		seen[trimmed] = struct{}{}
		entries = append(entries, trimmed)
	}
	if teamHubCLIBin != "" {
		add(teamHubCLIBin)
	}
	for _, dir := range filepath.SplitList(hostPath) {
		add(dir)
	}
	for _, dir := range unixRequiredPaths {
		add(dir)
	}
	return strings.Join(entries, string(os.PathListSeparator))
}
