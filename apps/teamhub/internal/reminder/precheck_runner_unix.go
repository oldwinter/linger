//go:build !windows

package reminder

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

var unixAllowedPrecheckKeys = map[string]struct{}{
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

var unixRequiredPrecheckPaths = []string{
	"/opt/homebrew/bin",
	"/usr/local/bin",
	"/usr/bin",
	"/bin",
}

func buildPrecheckCommand(command string) *exec.Cmd {
	// Use the fixed POSIX path so precheck startup does not depend on the
	// parent process PATH and cannot be hijacked by a PATH-shadowed sh binary.
	cmd := exec.Command("/bin/sh", "-c", command)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	return cmd
}

func buildDirectPrecheckCommand(program string, args []string) *exec.Cmd {
	cmd := exec.Command(program, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	return cmd
}

func killProcessGroup(proc *os.Process) {
	if proc == nil || proc.Pid <= 0 {
		return
	}
	// Negative PID signals the entire process group created via Setpgid so
	// grandchildren (including ones ignoring SIGTERM) are terminated cleanly.
	_ = syscall.Kill(-proc.Pid, syscall.SIGKILL)
}

func matchAllowedPrecheckKey(key string) (string, bool) {
	_, ok := unixAllowedPrecheckKeys[key]
	return key, ok
}

func isPrecheckHomeKey(key string) bool {
	return key == "HOME"
}

func normalizePrecheckPath(hostPath string) string {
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
	for _, dir := range filepath.SplitList(hostPath) {
		add(dir)
	}
	for _, dir := range unixRequiredPrecheckPaths {
		add(dir)
	}
	return strings.Join(entries, string(os.PathListSeparator))
}
