//go:build !windows && !linux

package multimodal

import (
	"os/exec"
	"syscall"
)

const linuxDefaultProcFDCloexecFlag uint64 = 0o2000000

func statDevIno(st *syscall.Stat_t) (uint64, uint64) {
	return uint64(st.Dev), st.Ino
}

func platformSupportsRawPreReapGroupKill() bool {
	return false
}

func platformProcFDCloexecFlag() uint64 {
	return linuxDefaultProcFDCloexecFlag
}

func preparePlatformCommandPipes(_ *exec.Cmd, _ *managedCommandTracker) {}

func waitPlatformRootExitedBeforeReap(_ int) bool {
	return false
}

func signalPlatformVerifiedPID(pid int, _ syscall.Signal, verify func() bool) verifiedSignalOutcome {
	if pid <= 1 {
		return signalOutcomeGone
	}
	if verify != nil && !verify() {
		return signalOutcomeInconclusive
	}
	return signalOutcomeUnconfirmed
}
