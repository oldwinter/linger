//go:build windows

package precheck

import (
	"path/filepath"
	"strings"
)

var windowsAllowedEnvKeys = map[string]string{
	"PATH":                   "PATH",
	"PATHEXT":                "PATHEXT",
	"COMSPEC":                "ComSpec",
	"SYSTEMROOT":             "SystemRoot",
	"WINDIR":                 "WINDIR",
	"USERPROFILE":            "USERPROFILE",
	"HOME":                   "HOME",
	"HOMEDRIVE":              "HOMEDRIVE",
	"HOMEPATH":               "HOMEPATH",
	"USERNAME":               "USERNAME",
	"USER":                   "USER",
	"APPDATA":                "APPDATA",
	"LOCALAPPDATA":           "LOCALAPPDATA",
	"PROGRAMFILES":           "ProgramFiles",
	"PROGRAMFILES(X86)":      "ProgramFiles(x86)",
	"COMMONPROGRAMFILES":     "CommonProgramFiles",
	"TEMP":                   "TEMP",
	"TMP":                    "TMP",
	"TMPDIR":                 "TMPDIR",
	"TERM":                   "TERM",
	"LANG":                   "LANG",
	"LC_ALL":                 "LC_ALL",
	"LC_CTYPE":               "LC_CTYPE",
	"TZ":                     "TZ",
	"OS":                     "OS",
	"NO_COLOR":               "NO_COLOR",
	"NUMBER_OF_PROCESSORS":   "NUMBER_OF_PROCESSORS",
	"PROCESSOR_ARCHITECTURE": "PROCESSOR_ARCHITECTURE",
}

func matchAllowedEnvKey(key string) (string, bool) {
	canonical, ok := windowsAllowedEnvKeys[strings.ToUpper(key)]
	return canonical, ok
}

func normalizeEnvPath(hostPath, teamHubCLIBin string) string {
	trimmedBin := strings.TrimSpace(teamHubCLIBin)
	trimmedHost := strings.TrimSpace(hostPath)
	if trimmedBin == "" {
		return trimmedHost
	}
	if trimmedHost == "" {
		return trimmedBin
	}
	return trimmedBin + string(filepath.ListSeparator) + trimmedHost
}
