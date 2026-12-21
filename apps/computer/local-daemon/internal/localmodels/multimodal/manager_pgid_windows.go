//go:build windows

package multimodal

import (
	"os/exec"
	"syscall"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// signalMultimodalGroup terminates the Windows Job Object owning the one-shot
// multimodal worker and all of its descendants.
func signalMultimodalGroup(cmd *exec.Cmd, sig syscall.Signal) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	return process.Signal(cmd, sig)
}
