//go:build darwin

package process

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

const darwinProcZombie = 5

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
		info := lineageProcessInfo{
			PID:        pid,
			PPID:       int(kp.Eproc.Ppid),
			PGID:       int(kp.Eproc.Pgid),
			UID:        uid,
			StartToken: startToken,
			Name:       darwinCommString(kp.Proc.P_comm),
		}
		if raw, err := unix.SysctlRaw("kern.procargs2", pid); err == nil && len(raw) >= 4 {
			execPath, args, env := parseDarwinProcArgs2(raw)
			info.ExecPath = execPath
			info.Args = args
			info.Env = env
		}
		out = append(out, info)
	}
	return out, nil
}

// parseDarwinProcArgs2 parses the raw buffer returned by sysctl(kern.procargs2, pid):
// [int32 argc][exec_path\0][\0 padding][argc NUL-terminated args][NUL-terminated envp...]
func parseDarwinProcArgs2(raw []byte) (execPath string, args []string, env map[string]string) {
	if len(raw) < 4 {
		return "", nil, nil
	}
	argc := int(int32(binary.LittleEndian.Uint32(raw[:4])))
	if argc < 0 || argc > 1<<16 {
		return "", nil, nil
	}
	pos := 4
	endExec := bytes.IndexByte(raw[pos:], 0)
	if endExec < 0 {
		return string(raw[pos:]), nil, nil
	}
	execPath = string(raw[pos : pos+endExec])
	pos += endExec + 1
	// Skip NUL alignment padding between exec_path and argv[0].
	for pos < len(raw) && raw[pos] == 0 {
		pos++
	}
	args = make([]string, 0, argc)
	for i := 0; i < argc && pos < len(raw); i++ {
		idx := bytes.IndexByte(raw[pos:], 0)
		if idx < 0 {
			args = append(args, string(raw[pos:]))
			pos = len(raw)
			break
		}
		args = append(args, string(raw[pos:pos+idx]))
		pos += idx + 1
	}
	for pos < len(raw) {
		idx := bytes.IndexByte(raw[pos:], 0)
		var token string
		if idx < 0 {
			token = string(raw[pos:])
			pos = len(raw)
		} else {
			token = string(raw[pos : pos+idx])
			pos += idx + 1
		}
		if token == "" {
			continue
		}
		k, v, ok := strings.Cut(token, "=")
		if !ok || !isWantedLineageEnvKey(k) {
			continue
		}
		if env == nil {
			env = make(map[string]string, 6)
		}
		env[strings.ToUpper(k)] = v
	}
	return execPath, args, env
}

func verifyProcessIdentity(pid int, expectedStartToken string) bool {
	if pid <= 1 || expectedStartToken == "" {
		return false
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil {
		if errors.Is(err, syscall.ESRCH) || errors.Is(err, syscall.ENOENT) {
			return false
		}
		return false
	}
	if kp == nil || int(kp.Proc.P_pid) != pid {
		return false
	}
	if kp.Proc.P_stat == darwinProcZombie {
		return false
	}
	token, ok := formatDarwinStartToken(kp.Proc.P_starttime)
	return ok && token == expectedStartToken
}
