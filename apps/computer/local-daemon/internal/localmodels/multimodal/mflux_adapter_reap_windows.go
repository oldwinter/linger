//go:build windows

package multimodal

import (
	"io"
	"os/exec"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

type managedCommandTracker struct{}

func prepareManagedCommandTracker(_ *exec.Cmd) *managedCommandTracker {
	return nil
}

func afterStartManagedCommandTracker(_ *exec.Cmd, _ *managedCommandTracker, _ io.Writer, _ error) {}

func signalManagedCommandGroup(_ *exec.Cmd, _ syscall.Signal) {}

func waitManagedCommand(cmd *exec.Cmd) error {
	return process.Wait(cmd)
}

func reapManagedCommandPlatform(_ *exec.Cmd, _ time.Duration) {}

func releaseManagedCommandTracker(_ *exec.Cmd, _ time.Duration) {}
