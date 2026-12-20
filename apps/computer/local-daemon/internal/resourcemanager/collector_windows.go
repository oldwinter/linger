//go:build windows

package resourcemanager

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	winprocess "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/winprocess"
	"golang.org/x/sys/windows"

	winproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const windowsFiletimeUnixOffsetTicks = 116444736000000000

func windowsStartTokenToNS(token string) (int64, bool) {
	ticks, err := strconv.ParseUint(strings.TrimPrefix(token, "windows:"), 10, 64)
	if err != nil || ticks <= windowsFiletimeUnixOffsetTicks {
		return 0, false
	}
	return int64(ticks-windowsFiletimeUnixOffsetTicks) * 100, true
}

func windowsStartNSToToken(startNS int64) (string, bool) {
	if startNS <= 0 {
		return "", false
	}
	ticks := uint64(startNS/100) + windowsFiletimeUnixOffsetTicks
	return strconv.FormatUint(ticks, 10), ticks > windowsFiletimeUnixOffsetTicks
}

func sampleHostExtrasPlatform() hostExtras {
	return hostExtras{
		CPUCores: max(runtime.NumCPU(), 1),
	}
}

func scanHostProcessesPlatform() ([]rawOSProcess, error) {
	snapshot, err := winprocess.Snapshot(false)
	if err != nil {
		return nil, err
	}
	out := make([]rawOSProcess, 0, len(snapshot.Processes))
	for _, entry := range snapshot.Processes {
		identity, inspectErr := winprocess.Inspect(entry.PID)
		if inspectErr != nil || identity == nil {
			// Inspect filters out processes owned by another Windows SID and
			// rejects exited/reused PIDs. Resource Manager is same-user only.
			continue
		}
		startToken := strings.TrimPrefix(identity.StartTime, "windows:")
		startNS, ok := windowsStartTokenToNS(startToken)
		if !ok {
			continue
		}
		name := strings.TrimSpace(entry.Name)
		if name == "" {
			name = filepath.Base(strings.TrimSpace(entry.Command))
		}
		rec := rawOSProcess{
			PID:            entry.PID,
			PPID:           entry.PPID,
			PGID:           entry.PID,
			StartTimeNS:    startNS,
			StartToken:     startToken,
			Name:           name,
			MemoryBytes:    max(entry.MemoryBytes, 0),
			CPUTimeNS:      entry.CPUTimeNS,
			Env:            entry.Environment,
			EnvReadFailed:  !entry.EnvironmentKnown,
			EnvTagConflict: entry.EnvironmentConflict,
		}
		if entry.Command != "" {
			rec.Args = []string{entry.Command}
		}
		out = append(out, rec)
	}
	return out, nil
}

func isPIDAlivePlatform(pid int) bool {
	if pid <= 1 {
		return false
	}
	identity, err := winprocess.Inspect(pid)
	if err == nil && identity != nil {
		return true
	}
	present, presentErr := winprocess.Exists(pid)
	if presentErr != nil {
		// A process-table read failure is not proof of exit. Keep foreign
		// daemon protection enabled rather than risking a sibling kill.
		return true
	}
	return present
}

func lookupProcessStartTimeMsPlatform(pid int) (int64, bool) {
	identity, err := winprocess.Inspect(pid)
	if err == nil && identity != nil {
		if startNS, ok := windowsStartTokenToNS(identity.StartTime); ok {
			return startNS / 1_000_000, true
		}
	}
	return 0, false
}

func lookupSingleProcessBasicPlatform(pid int) (int64, string, int64, bool) {
	identity, err := winprocess.Inspect(pid)
	if err != nil || identity == nil {
		return 0, "", 0, false
	}
	startNS, ok := windowsStartTokenToNS(identity.StartTime)
	if !ok {
		return 0, "", 0, false
	}
	return startNS, strings.TrimPrefix(identity.StartTime, "windows:"), 0, true
}

func inspectLiveProcessPlatform(pid int) (rawOSProcess, bool) {
	snapshot, err := winprocess.Snapshot(false)
	if err != nil {
		return rawOSProcess{}, false
	}
	for _, entry := range snapshot.Processes {
		if entry.PID != pid {
			continue
		}
		identity, inspectErr := winprocess.Inspect(pid)
		if inspectErr != nil || identity == nil {
			return rawOSProcess{}, false
		}
		startToken := strings.TrimPrefix(identity.StartTime, "windows:")
		startNS, ok := windowsStartTokenToNS(startToken)
		if !ok || entry.Created != "" && entry.Created != startToken {
			return rawOSProcess{}, false
		}
		name := strings.TrimSpace(entry.Name)
		if name == "" {
			name = filepath.Base(strings.TrimSpace(entry.Command))
		}
		rec := rawOSProcess{
			PID:            entry.PID,
			PPID:           entry.PPID,
			PGID:           entry.PID,
			StartTimeNS:    startNS,
			StartToken:     startToken,
			Name:           name,
			MemoryBytes:    max(entry.MemoryBytes, 0),
			CPUTimeNS:      entry.CPUTimeNS,
			Env:            entry.Environment,
			EnvReadFailed:  !entry.EnvironmentKnown,
			EnvTagConflict: entry.EnvironmentConflict,
		}
		if entry.Command != "" {
			rec.Args = []string{entry.Command}
		}
		return rec, true
	}
	return rawOSProcess{}, false
}

func probeProcessIdentityPlatform(pid int, expectedStartNS int64) winproc.ProcessProbeStatus {
	if pid <= 1 || expectedStartNS <= 0 {
		return winproc.ProbeUnknown
	}
	identity, err := winprocess.Inspect(pid)
	if err != nil || identity == nil {
		present, presentErr := winprocess.Exists(pid)
		if presentErr != nil || present {
			return winproc.ProbeUnknown
		}
		return winproc.ProbeExited
	}
	actual, ok := windowsStartTokenToNS(identity.StartTime)
	if !ok {
		return winproc.ProbeUnknown
	}
	if actual == expectedStartNS {
		return winproc.ProbeAlive
	}
	return winproc.ProbeExited
}

func verifyProcessIdentityPlatform(pid int, expectedStartNS int64) bool {
	status := probeProcessIdentityPlatform(pid, expectedStartNS)
	return status == winproc.ProbeAlive
}

func signalVerifiedProcessAtomicPlatform(
	pid int,
	startNS int64,
	force bool,
	runCritical func(send func() error) error,
) error {
	startToken, ok := windowsStartNSToToken(startNS)
	if !ok {
		return ErrIdentityMismatch
	}
	handle, identity, err := winprocess.OpenMatching(winprocess.Identity{
		PID:            pid,
		ProcessGroupID: pid,
		StartTime:      "windows:" + startToken,
	}, windows.PROCESS_TERMINATE)
	if err != nil || identity == nil || handle == 0 {
		return ErrIdentityMismatch
	}
	defer windows.CloseHandle(handle)
	send := func() error {
		_ = force // Windows termination is always forceful at the process boundary.
		return windows.TerminateProcess(handle, 1)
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
	identity, err := winprocess.Inspect(pid)
	if err != nil || identity == nil {
		return errors.New("process is unavailable or not owned by the current user")
	}
	handle, matched, err := winprocess.OpenMatching(*identity, windows.PROCESS_TERMINATE)
	if err != nil || matched == nil || handle == 0 {
		return errors.New("process identity changed before termination")
	}
	defer windows.CloseHandle(handle)
	return windows.TerminateProcess(handle, 1)
}
