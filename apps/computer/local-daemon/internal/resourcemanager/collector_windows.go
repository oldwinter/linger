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
