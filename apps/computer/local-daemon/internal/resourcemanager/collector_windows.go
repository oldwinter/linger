//go:build windows

package resourcemanager

import (
	"errors"
	"os"
	"runtime"
	"time"
)

var windowsDaemonStartedNS = time.Now().UTC().UnixNano()

func sampleHostExtrasPlatform() hostExtras {
	return hostExtras{
		CPUCores: max(runtime.NumCPU(), 1),
	}
}

func scanHostProcessesPlatform() ([]rawOSProcess, error) {
	exePath, _ := os.Executable()
	cwd, _ := os.Getwd()
	return []rawOSProcess{
		{
			PID:         os.Getpid(),
			PPID:        os.Getppid(),
			StartTimeNS: windowsDaemonStartedNS,
			Name:        "linger-computer-daemon.exe",
			ExecPath:    exePath,
			CWD:         cwd,
		},
	}, nil
}

func isPIDAlivePlatform(pid int) bool {
	if pid <= 1 {
		return false
	}
	proc, err := os.FindProcess(pid)
	return err == nil && proc != nil
}

func lookupSingleProcessBasicPlatform(pid int) (int64, int64, bool) {
	if pid == os.Getpid() {
		return windowsDaemonStartedNS, 0, true
	}
	return 0, 0, false
}

func verifyProcessIdentityPlatform(pid int, expectedStartNS int64) bool {
	if pid <= 1 || expectedStartNS <= 0 {
		return false
	}
	if pid == os.Getpid() {
		return expectedStartNS == windowsDaemonStartedNS
	}
	proc, err := os.FindProcess(pid)
	return err == nil && proc != nil
}

func signalVerifiedProcessPlatform(pid int, startNS int64, force bool) error {
	if !verifyProcessIdentityPlatform(pid, startNS) {
		return ErrIdentityMismatch
	}
	return signalProcessPlatform(pid, force)
}

func signalProcessPlatform(pid int, _ bool) error {
	if pid <= 1 || pid == os.Getpid() {
		return errors.New("refusing to terminate protected pid")
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	return proc.Kill()
}

func signalProcessGroupPlatform(_ int, _ bool) error {
	return errors.New("process group signaling is not supported on windows")
}
