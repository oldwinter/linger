//go:build !windows

package clitools

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

// A new session gives the installer a private process group. Other processes
// cannot join it. In particular, macOS need not grant environment inspection
// of system binaries for cancellation to include those descendants.
func runCommand(_ context.Context, cmd *exec.Cmd) error {
	cmd.SysProcAttr.Setpgid = false
	cmd.SysProcAttr.Setsid = true
	cmd.WaitDelay = 250 * time.Millisecond
	cmd.Cancel = func() error {
		if err := cmd.Process.Signal(syscall.Signal(0)); err != nil {
			return err
		}
		err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		if errors.Is(err, syscall.ESRCH) {
			return os.ErrProcessDone
		}
		return err
	}
	return cmd.Run()
}
