//go:build linux

package multimodal

import (
	"errors"
	"os/exec"
	"syscall"

	"golang.org/x/sys/unix"
)

func statDevIno(st *syscall.Stat_t) (uint64, uint64) {
	return st.Dev, st.Ino
}

func platformSupportsRawPreReapGroupKill() bool {
	return true
}

func platformProcFDCloexecFlag() uint64 {
	return uint64(unix.O_CLOEXEC)
}

func preparePlatformCommandPipes(cmd *exec.Cmd, tracker *managedCommandTracker) {
	initLinuxProcAndLeasePipe(cmd, tracker, "/proc")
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

func signalPlatformVerifiedPID(pid int, sig syscall.Signal, verify func() bool) verifiedSignalOutcome {
	return signalPidfdVerifiedWith(
		pid,
		sig,
		verify,
		func(targetPID int) (int, error) {
			return unix.PidfdOpen(targetPID, 0)
		},
		func(pidfd int, targetSig syscall.Signal) error {
			return unix.PidfdSendSignal(pidfd, targetSig, nil, 0)
		},
		unix.Close,
	)
}
