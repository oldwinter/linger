//go:build !windows

package multimodal

import (
	"errors"
	"os/exec"
	"syscall"
)

// signalMultimodalGroup signals the dedicated Setpgid process group created by
// process.Start for a one-shot multimodal worker. Callers MUST hold or guard
// against cmd.Wait() reaping so cmd.Process.Pid cannot be recycled by the OS.
func signalMultimodalGroup(cmd *exec.Cmd, sig syscall.Signal) error {
	if cmd == nil || cmd.Process == nil || cmd.Process.Pid <= 1 {
		return nil
	}
	err := syscall.Kill(-cmd.Process.Pid, sig)
	if errors.Is(err, syscall.ESRCH) {
		return nil
	}
	return err
}
