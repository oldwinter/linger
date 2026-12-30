//go:build !windows && !linux

package multimodal

import (
	"errors"
	"os/exec"
	"syscall"
)

func statDevIno(st *syscall.Stat_t) (uint64, uint64) {
	return uint64(st.Dev), st.Ino
}

func preparePlatformCommandPipes(_ *exec.Cmd, _ *managedCommandTracker) {}

func waitPlatformRootExitedBeforeReap(_ int) bool {
	return false
}

func signalPlatformVerifiedPID(pid int, sig syscall.Signal, verify func() bool) bool {
	if pid <= 1 {
		return false
	}
	if verify != nil && !verify() {
		return false
	}
	err := syscall.Kill(pid, sig)
	return err == nil || errors.Is(err, syscall.ESRCH)
}
