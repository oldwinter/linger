//go:build darwin

package control

import (
	"context"
	"errors"
	"os"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	darwinProcIdle   = 1
	darwinProcRun    = 2
	darwinProcSleep  = 3
	darwinProcStop   = 4
	darwinProcZombie = 5
)

func currentProcessIdentity(ctx context.Context) (processIdentity, error) {
	if err := ctx.Err(); err != nil {
		return processIdentity{}, err
	}
	return darwinProcessIdentity(os.Getpid())
}

// darwinProcessIdentity reads the process group and kernel start time via
// sysctl(kern.proc.pid) instead of spawning setuid /bin/ps, which restricted
// macOS sandboxes reject with EPERM. The start time uses LC_ALL=C ANSIC format
// matching /bin/ps -o lstart= so owner.json stays compatible with existing CLI
// and uninstaller checks.
func darwinProcessIdentity(pid int) (processIdentity, error) {
	if pid < 1 {
		return processIdentity{}, errors.New("invalid process identity")
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil {
		// On Darwin, sysctl(kern.proc.pid) succeeds with 0 bytes when pid does
		// not exist, which golang.org/x/sys/unix maps to EIO. Confirm absence
		// with kill(pid, 0) == ESRCH so missing PIDs return ESRCH consistently.
		if errors.Is(err, syscall.ESRCH) || errors.Is(err, syscall.ENOENT) ||
			(errors.Is(err, syscall.EIO) && errors.Is(syscall.Kill(pid, 0), syscall.ESRCH)) {
			return processIdentity{}, syscall.ESRCH
		}
		return processIdentity{}, err
	}
	if kp == nil || int(kp.Proc.P_pid) != pid || kp.Proc.P_stat == darwinProcZombie {
		return processIdentity{}, syscall.ESRCH
	}
	processGroupID := int(kp.Eproc.Pgid)
	if processGroupID < 1 {
		return processIdentity{}, errors.New("invalid process group identity")
	}
	start, ok := formatDarwinStartTime(kp.Proc.P_starttime)
	if !ok {
		return processIdentity{}, errors.New("missing process start time")
	}
	return processIdentity{PID: pid, ProcessGroupID: processGroupID, StartTime: start}, nil
}

// readDarwinProcessTable enumerates processes via sysctl(kern.proc.all) without
// executing setuid /bin/ps, using the same start-time format as
// currentProcessIdentity.
func readDarwinProcessTable(ctx context.Context) ([]processRecord, error) {
	if ctx.Err() != nil {
		return nil, errors.New("Computer process inspection timed out")
	}
	procs, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, errors.New("unable to inspect Computer processes")
	}
	records := make([]processRecord, 0, len(procs))
	for i := range procs {
		if ctx.Err() != nil {
			return nil, errors.New("Computer process inspection timed out")
		}
		kp := &procs[i]
		pid := int(kp.Proc.P_pid)
		group := int(kp.Eproc.Pgid)
		if pid <= 0 || group <= 0 {
			continue
		}
		start, ok := formatDarwinStartTime(kp.Proc.P_starttime)
		if !ok {
			continue
		}
		records = append(records, processRecord{
			PID:            pid,
			ParentPID:      int(kp.Eproc.Ppid),
			ProcessGroupID: group,
			State:          darwinProcessState(kp.Proc.P_stat),
			StartTime:      start,
		})
	}
	return records, nil
}

func formatDarwinStartTime(start unix.Timeval) (string, bool) {
	if start.Sec <= 0 {
		return "", false
	}
	return time.Unix(start.Sec, 0).Local().Format(time.ANSIC), true
}

func darwinProcessState(stat int8) string {
	switch stat {
	case darwinProcIdle:
		return "I"
	case darwinProcRun:
		return "R"
	case darwinProcSleep:
		return "S"
	case darwinProcStop:
		return "T"
	case darwinProcZombie:
		return "Z"
	default:
		return "?"
	}
}
