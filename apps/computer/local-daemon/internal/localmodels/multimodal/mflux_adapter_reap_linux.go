//go:build linux

package multimodal

import (
	"errors"
	"os"
	"os/exec"
	"syscall"

	"golang.org/x/sys/unix"
)

func statDevIno(st *syscall.Stat_t) (uint64, uint64) {
	return st.Dev, st.Ino
}

func preparePlatformCommandPipes(cmd *exec.Cmd, tracker *managedCommandTracker) {
	if cmd == nil || tracker == nil {
		return
	}
	leaseR, leaseW, err := os.Pipe()
	if err != nil {
		return
	}
	tracker.procRoot = "/proc"
	tracker.leaseR = leaseR
	tracker.leaseW = leaseW
	cmd.ExtraFiles = append(cmd.ExtraFiles, leaseW)
}

func waitPlatformRootExitedBeforeReap(pid int) bool {
	if pid <= 1 {
		return false
	}
	var info unix.Siginfo
	for {
		err := unix.Waitid(unix.P_PID, pid, &info, unix.WEXITED|unix.WNOWAIT, nil)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		return err == nil
	}
}

func signalPlatformVerifiedPID(pid int, sig syscall.Signal, verify func() bool) bool {
	if pid <= 1 {
		return false
	}
	var pidfd int
	var openErr error
	for {
		pidfd, openErr = unix.PidfdOpen(pid, 0)
		if errors.Is(openErr, unix.EINTR) {
			continue
		}
		break
	}
	if openErr == nil {
		defer func() { _ = unix.Close(pidfd) }()
		if verify != nil && !verify() {
			return false
		}
		if err := unix.PidfdSendSignal(pidfd, 0, nil, 0); err != nil {
			return false
		}
		err := unix.PidfdSendSignal(pidfd, sig, nil, 0)
		return err == nil || errors.Is(err, unix.ESRCH)
	}
	if errors.Is(openErr, unix.ESRCH) {
		return false
	}
	if errors.Is(openErr, unix.ENOSYS) || errors.Is(openErr, unix.EOPNOTSUPP) {
		if verify != nil && !verify() {
			return false
		}
		err := syscall.Kill(pid, sig)
		return err == nil || errors.Is(err, syscall.ESRCH)
	}
	return false
}
