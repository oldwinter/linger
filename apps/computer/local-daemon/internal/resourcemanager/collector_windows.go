//go:build windows

package resourcemanager

import (
	"errors"
	"os"
	"runtime"
	"time"

	"golang.org/x/sys/windows"

	winproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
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

func lookupProcessStartTimeMsPlatform(pid int) (int64, bool) {
	if pid != os.Getpid() {
		return 0, false
	}
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(windows.CurrentProcess(), &creation, &exit, &kernel, &user); err == nil {
		if ns := creation.Nanoseconds(); ns > 0 {
			return ns / 1_000_000, true
		}
	}
	if windowsDaemonStartedNS > 0 {
		return windowsDaemonStartedNS / 1_000_000, true
	}
	return 0, false
}

func lookupSingleProcessBasicPlatform(pid int) (int64, string, int64, bool) {
	if pid == os.Getpid() {
		return windowsDaemonStartedNS, "", 0, true
	}
	return 0, "", 0, false
}

func inspectLiveProcessPlatform(int) (rawOSProcess, bool) {
	return rawOSProcess{}, false
}

func probeProcessIdentityPlatform(pid int, expectedStartNS int64) winproc.ProcessProbeStatus {
	if pid <= 1 || expectedStartNS <= 0 {
		return winproc.ProbeUnknown
	}
	if pid == os.Getpid() {
		if expectedStartNS == windowsDaemonStartedNS {
			return winproc.ProbeAlive
		}
		return winproc.ProbeExited
	}
	return winproc.ProbeUnknown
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

func signalVerifiedProcessAtomicPlatform(
	pid int,
	startNS int64,
	force bool,
	runCritical func(send func() error) error,
) error {
	if !verifyProcessIdentityPlatform(pid, startNS) {
		return ErrIdentityMismatch
	}
	send := func() error {
		return signalProcessPlatform(pid, force)
	}
	if runCritical != nil {
		return runCritical(send)
	}
	return send()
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
