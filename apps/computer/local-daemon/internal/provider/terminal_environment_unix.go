//go:build !windows

package provider

import (
	"os/exec"
	"syscall"
)

// detachTerminalProbe starts the interactive login-shell probe in a new
// session without a controlling terminal so shells such as `bash -lic` never
// receive SIGTTIN/SIGTTOU and stall when the daemon runs under a PTY.
func detachTerminalProbe(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setsid = true
}
