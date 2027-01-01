//go:build darwin

package process

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	darwinProcZombie = 5
	// XNU SYS_proc_info constants for PROC_PIDVNODEPATHINFO (see <sys/proc_info.h>).
	darwinProcInfoCallPIDInfo  = 2
	darwinProcPIDVnodePathInfo = 9
	darwinProcVnodePathInfoLen = 2352
	darwinProcVnodeCwdOffset   = 152
	darwinProcVnodeCwdMaxLen   = 1024
)

func darwinProcessCWD(pid int) string {
	if pid <= 1 {
		return ""
	}
	var buf [darwinProcVnodePathInfoLen]byte
	ret, _, errno := unix.Syscall6(
		unix.SYS_PROC_INFO,
		darwinProcInfoCallPIDInfo,
		uintptr(pid),
		darwinProcPIDVnodePathInfo,
		0,
		uintptr(unsafe.Pointer(&buf[0])), //nolint:gosec // G103: PROC_PIDVNODEPATHINFO writes struct proc_vnodepathinfo into this fixed stack buffer.
		uintptr(len(buf)),
	)
	if errno != 0 || int(ret) < darwinProcVnodeCwdOffset+1 {
		return ""
	}
	raw := buf[darwinProcVnodeCwdOffset : darwinProcVnodeCwdOffset+darwinProcVnodeCwdMaxLen]
	if idx := bytes.IndexByte(raw, 0); idx >= 0 {
		raw = raw[:idx]
	}
	return string(raw)
}

func formatDarwinStartToken(tv unix.Timeval) (string, bool) {
	if tv.Sec <= 0 {
		return "", false
	}
	return fmt.Sprintf("%d.%06d", tv.Sec, tv.Usec), true
}

func darwinCommString[T ~int8 | ~uint8](comm [17]T) string {
	buf := make([]byte, 0, len(comm))
	for _, ch := range comm {
		if ch == 0 {
			break
		}
		buf = append(buf, byte(ch))
	}
	return string(buf)
}

func snapshotLineageProcesses() ([]lineageProcessInfo, error) {
	res, err := snapshotLineageProcessesWithStatus()
	return res.processes, err
}

func snapshotLaunchLineageProcessesPlatform(_ string, _ int, _ string, deadline time.Time) ([]lineageProcessInfo, error) {
	hasDeadline := !deadline.IsZero()
	if hasDeadline && !time.Now().Before(deadline) {
		return nil, errLineageSnapshotDeadline
	}
	basic, err := snapshotBasicProcessesPlatform()
	if err != nil {
		return nil, err
	}
	for i := range basic {
		if hasDeadline && !time.Now().Before(deadline) {
			return nil, errLineageSnapshotDeadline
		}
		enrichCandidateProcessPlatform(&basic[i])
	}
	return basic, nil
}

func snapshotGroupProcessesWithStatusPlatform(_, _ int) (lineageSnapshotResult, error) {
	return snapshotLineageProcessesWithStatus()
}

// snapshotBasicProcessesPlatform collects only kernel-table process metadata
// (PID, PPID, PGID, UID, StartToken, Name) in a single sysctl without per-PID
// kern.procargs2 or PROC_PIDVNODEPATHINFO syscalls. Callers enrich only the
// small candidate subset via enrichCandidateProcessPlatform.
func snapshotBasicProcessesPlatform() ([]lineageProcessInfo, error) {
	procs, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, err
	}
	ownUID := uint32(os.Getuid())
	out := make([]lineageProcessInfo, 0, len(procs))
	for i := range procs {
		kp := &procs[i]
		pid := int(kp.Proc.P_pid)
		if pid <= 1 || kp.Proc.P_stat == darwinProcZombie {
			continue
		}
		uid := kp.Eproc.Ucred.Uid
		if uid != ownUID {
			continue
		}
		startToken, ok := formatDarwinStartToken(kp.Proc.P_starttime)
		if !ok {
			continue
		}
		out = append(out, lineageProcessInfo{
			PID:           pid,
			PPID:          int(kp.Eproc.Ppid),
			PGID:          int(kp.Eproc.Pgid),
			UID:           uid,
			StartToken:    startToken,
			Name:          darwinCommString(kp.Proc.P_comm),
			EnvReadFailed: true,
		})
	}
	return out, nil
}

// enrichCandidateProcessPlatform reads kern.procargs2 for a single candidate
// process without reading CWD (unused by launch descendant tracking).
func enrichCandidateProcessPlatform(info *lineageProcessInfo) {
	if info == nil || info.PID <= 1 {
		return
	}
	raw, envErr := unix.SysctlRaw("kern.procargs2", info.PID)
	if envErr != nil || len(raw) < 4 {
		info.ExecPath = ""
		info.Args = nil
		info.Env = nil
		info.EnvReadFailed = true
		info.EnvTagConflict = false
		return
	}
	execPath, args, env, envOK, envConflict := parseDarwinProcArgs2(raw)
	info.ExecPath = execPath
	info.Args = args
	info.Env = env
	info.EnvReadFailed = !envOK
	info.EnvTagConflict = envConflict
}

func snapshotLineageProcessesWithStatus() (lineageSnapshotResult, error) {
	procs, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return lineageSnapshotResult{incomplete: true}, err
	}
	ownUID := uint32(os.Getuid())
	out := make([]lineageProcessInfo, 0, len(procs))
	incomplete := false
	for i := range procs {
		kp := &procs[i]
		pid := int(kp.Proc.P_pid)
		if pid <= 1 || kp.Proc.P_stat == darwinProcZombie {
			continue
		}
		uid := kp.Eproc.Ucred.Uid
		if uid != ownUID {
			continue
		}
		startToken, ok := formatDarwinStartToken(kp.Proc.P_starttime)
		if !ok {
			incomplete = true
			continue
		}
		info := lineageProcessInfo{
			PID:        pid,
			PPID:       int(kp.Eproc.Ppid),
			PGID:       int(kp.Eproc.Pgid),
			UID:        uid,
			StartToken: startToken,
			Name:       darwinCommString(kp.Proc.P_comm),
		}
		if raw, envErr := unix.SysctlRaw("kern.procargs2", pid); envErr != nil || len(raw) < 4 {
			info.EnvReadFailed = true
		} else {
			execPath, args, env, envOK, envConflict := parseDarwinProcArgs2(raw)
			info.ExecPath = execPath
			info.Args = args
			info.Env = env
			info.EnvReadFailed = !envOK
			info.EnvTagConflict = envConflict
		}
		info.CWD = darwinProcessCWD(pid)
		out = append(out, info)
	}
	return lineageSnapshotResult{processes: out, incomplete: incomplete}, nil
}

// parseDarwinProcArgs2 parses the raw buffer returned by sysctl(kern.procargs2, pid):
// [int32 argc][exec_path\0][\0 padding][argc NUL-terminated args][NUL-terminated envp...]
// envOK is true only when the buffer is well-formed and reaches the NUL-terminated
// environment section without truncation or malformed/conflicting lineage tags.
func parseDarwinProcArgs2(raw []byte) (execPath string, args []string, env map[string]string, envOK bool, conflict bool) {
	if len(raw) < 4 {
		return "", nil, nil, false, false
	}
	argc := int(int32(binary.LittleEndian.Uint32(raw[:4])))
	if argc < 0 || argc > 1<<16 {
		return "", nil, nil, false, false
	}
	pos := 4
	endExec := bytes.IndexByte(raw[pos:], 0)
	if endExec < 0 {
		return string(raw[pos:]), nil, nil, false, false
	}
	execPath = string(raw[pos : pos+endExec])
	pos += endExec + 1
	// Skip NUL alignment padding between exec_path and argv[0].
	for pos < len(raw) && raw[pos] == 0 {
		pos++
	}
	if argc > 0 && pos >= len(raw) {
		return execPath, nil, nil, false, false
	}
	args = make([]string, 0, argc)
	for i := 0; i < argc; i++ {
		if pos >= len(raw) {
			return execPath, args, nil, false, false
		}
		idx := bytes.IndexByte(raw[pos:], 0)
		if idx < 0 {
			args = append(args, string(raw[pos:]))
			return execPath, args, nil, false, false
		}
		args = append(args, string(raw[pos:pos+idx]))
		pos += idx + 1
	}
	if pos >= len(raw) {
		return execPath, args, nil, false, false
	}
	envOK = true
	for pos < len(raw) {
		idx := bytes.IndexByte(raw[pos:], 0)
		if idx < 0 {
			// Truncated/unterminated trailing env token: preserve already-parsed
			// complete tags and conflict state, and mark envOK=false.
			return execPath, args, env, false, conflict
		}
		token := string(raw[pos : pos+idx])
		pos += idx + 1
		if token == "" {
			continue
		}
		RecordPOSIXTrackedEnvEntry(token, &env, &envOK, &conflict)
	}
	return execPath, args, env, envOK, conflict
}

func inspectLiveLineageProcess(pid int) (lineageProcessInfo, bool) {
	if pid <= 1 {
		return lineageProcessInfo{}, false
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || kp == nil {
		return lineageProcessInfo{}, false
	}
	if kp.Proc.P_stat == darwinProcZombie || int(kp.Proc.P_pid) != pid {
		return lineageProcessInfo{}, false
	}
	uid := kp.Eproc.Ucred.Uid
	if uid != uint32(os.Getuid()) {
		return lineageProcessInfo{}, false
	}
	startToken, ok := formatDarwinStartToken(kp.Proc.P_starttime)
	if !ok {
		return lineageProcessInfo{}, false
	}
	info := lineageProcessInfo{
		PID:        pid,
		PPID:       int(kp.Eproc.Ppid),
		PGID:       int(kp.Eproc.Pgid),
		UID:        uid,
		StartToken: startToken,
		Name:       darwinCommString(kp.Proc.P_comm),
	}
	if raw, envErr := unix.SysctlRaw("kern.procargs2", pid); envErr != nil || len(raw) < 4 {
		info.EnvReadFailed = true
	} else {
		execPath, args, env, envOK, envConflict := parseDarwinProcArgs2(raw)
		info.ExecPath = execPath
		info.Args = args
		info.Env = env
		info.EnvReadFailed = !envOK
		info.EnvTagConflict = envConflict
	}
	info.CWD = darwinProcessCWD(pid)
	return info, true
}

func probeProcessIdentityPlatform(
	pid int,
	expectedStartToken string,
) ProcessProbeStatus {
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil {
		if errors.Is(err, syscall.ESRCH) || errors.Is(err, syscall.ENOENT) {
			return ProbeExited
		}
		// XNU sysctl(kern.proc.pid) returns 0 bytes for a non-existent PID, which
		// golang.org/x/sys/unix maps to EIO. Confirm ESRCH via kill(pid, 0) so
		// genuine permission/transient errors stay ProbeUnknown.
		if errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			return ProbeExited
		}
		return ProbeUnknown
	}
	if kp == nil || int(kp.Proc.P_pid) != pid {
		if errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			return ProbeExited
		}
		return ProbeUnknown
	}
	token, ok := formatDarwinStartToken(kp.Proc.P_starttime)
	if !ok {
		return ProbeUnknown
	}
	if token != expectedStartToken {
		return ProbeExited
	}
	if kp.Proc.P_stat == darwinProcZombie {
		return ProbeExited
	}
	return ProbeAlive
}

func lookupProcessStartToken(pid int) (string, bool) {
	if pid <= 1 {
		return "", false
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil {
		if errors.Is(err, syscall.ESRCH) || errors.Is(err, syscall.ENOENT) {
			return "", false
		}
		return "", false
	}
	if kp == nil || kp.Proc.P_stat == darwinProcZombie || int(kp.Proc.P_pid) != pid {
		return "", false
	}
	if kp.Eproc.Ucred.Uid != uint32(os.Getuid()) {
		return "", false
	}
	return formatDarwinStartToken(kp.Proc.P_starttime)
}

func lookupProcessStartTokenPlatform(pid int) string {
	tok, _ := lookupProcessStartToken(pid)
	return tok
}

// lookupOwnedRootStartTokenPlatform captures the kernel birth token of a
// newly started direct child before cmd.Wait() has reaped it, tolerating
// already-exited zombie state so fast commands like /usr/bin/true never lose
// their birth identity during start().
func lookupOwnedRootStartTokenPlatform(pid int) string {
	if pid <= 1 {
		return ""
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || kp == nil || int(kp.Proc.P_pid) != pid {
		return ""
	}
	if kp.Eproc.Ucred.Uid != uint32(os.Getuid()) {
		return ""
	}
	tok, ok := formatDarwinStartToken(kp.Proc.P_starttime)
	if !ok {
		return ""
	}
	return tok
}

func verifyProcessIdentity(pid int, expectedStartToken string) bool {
	if pid <= 1 || expectedStartToken == "" {
		return false
	}
	token, ok := lookupProcessStartToken(pid)
	return ok && token == expectedStartToken
}

func signalVerifiedLineageProcessAtomic(
	pid int,
	expectedStartToken string,
	sig syscall.Signal,
	runCritical func(send func() error) (bool, error),
) (bool, error) {
	if pid <= 1 || expectedStartToken == "" {
		return false, nil
	}
	if !verifyProcessIdentity(pid, expectedStartToken) {
		return false, nil
	}
	send := func() error {
		return syscall.Kill(pid, sig)
	}
	if runCritical != nil {
		return runCritical(send)
	}
	return true, send()
}
