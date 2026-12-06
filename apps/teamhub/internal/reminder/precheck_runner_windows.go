//go:build windows

package reminder

import (
	"context"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var windowsAllowedPrecheckKeys = map[string]string{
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

func buildPrecheckCommand(command string) *exec.Cmd {
	cmd := exec.Command("cmd", "/C", command)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP,
	}
	return cmd
}

func killProcessGroup(proc *os.Process) {
	if proc == nil || proc.Pid <= 0 {
		return
	}
	killCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := exec.CommandContext(killCtx, "taskkill", "/T", "/F", "/PID", strconv.Itoa(proc.Pid)).Run(); err != nil {
		_ = proc.Kill()
	}
}

func matchAllowedPrecheckKey(key string) (string, bool) {
	canonical, ok := windowsAllowedPrecheckKeys[strings.ToUpper(key)]
	return canonical, ok
}

func isPrecheckHomeKey(key string) bool {
	return key == "USERPROFILE" || key == "HOME"
}

func normalizePrecheckPath(hostPath string) string {
	return strings.TrimSpace(hostPath)
}
