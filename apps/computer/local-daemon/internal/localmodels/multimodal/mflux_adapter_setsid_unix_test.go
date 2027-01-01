//go:build !windows

package multimodal

import (
	"os/exec"
	"syscall"
)

func configureDetachedSessionAttr(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}
