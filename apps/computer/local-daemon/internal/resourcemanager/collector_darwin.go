//go:build darwin

package resourcemanager

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"os"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"

	macproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	macProcZombie        = 5
	macProcCallPIDInfo   = 2
	macProcCallPIDRusage = 9
	macProcVnodeFlavor   = 9
	macProcVnodeBufLen   = 2352
	macProcCwdOffset     = 152
	macProcCwdMaxLen     = 1024
	macRusageV4Flavor    = 4
	macRusageV4BufLen    = 296
	macRusageUserOff     = 16
	macRusageSysOff      = 24
	macRusageRSSOff      = 64
	macRusagePhysOff     = 72
)

var (
	macTBFreqOnce sync.Once
	macTBFreqHz   uint64 = 1_000_000_000
)

func darwinTimebaseFreqHz() uint64 {
	macTBFreqOnce.Do(func() {
		if freq, ok := readDarwinUint64Sysctl("hw.tbfrequency"); ok && freq > 0 {
			macTBFreqHz = freq
		}
	})
	return macTBFreqHz
}

func machTicksToNS(ticks uint64) uint64 {
	freq := darwinTimebaseFreqHz()
	if freq == 0 || freq == 1_000_000_000 {
		return ticks
	}
	const nsPerSec = 1_000_000_000
	secs := ticks / freq
	rem := ticks % freq
	return secs*nsPerSec + (rem*nsPerSec)/freq
}

func readDarwinUint64Sysctl(name string) (uint64, bool) {
	raw, err := unix.SysctlRaw(name)
	if err != nil {
		return 0, false
	}
	if len(raw) == 4 {
		return uint64(binary.LittleEndian.Uint32(raw)), true
	}
	if len(raw) == 8 {
		return binary.LittleEndian.Uint64(raw), true
	}
	return 0, false
}

func sampleHostExtrasPlatform() hostExtras {
	extras := hostExtras{
		CPUCores: max(runtime.NumCPU(), 1),
	}
	if raw, err := unix.SysctlRaw("vm.swapusage"); err == nil && len(raw) >= 24 {
		total := binary.LittleEndian.Uint64(raw[0:8])
		if total <= math.MaxInt64 {
			extras.SwapTotalBytes = int64(total)
		}
	}
	if raw, err := unix.SysctlRaw("vm.loadavg"); err == nil && len(raw) >= 24 {
		scale := int64(binary.LittleEndian.Uint64(raw[16:24]))
		if scale > 0 {
			fscale := float64(scale)
			for i := range 3 {
				val := float64(binary.LittleEndian.Uint32(raw[i*4:(i+1)*4])) / fscale
				if !math.IsNaN(val) && !math.IsInf(val, 0) && val >= 0 {
					extras.LoadAvg[i] = math.Round(val*100) / 100
				}
			}
		}
	}
	if pageSize, ok := readDarwinUint64Sysctl("vm.pagesize"); ok && pageSize > 0 {
		totalPages, okTot := readDarwinUint64Sysctl("vm.pages")
		freePages, okFree := readDarwinUint64Sysctl("vm.page_free_count")
		wiredPages, okWired := readDarwinUint64Sysctl("vm.page_wired_count")
		intPages, okInt := readDarwinUint64Sysctl("vm.page_pageable_internal_count")
		extPages, okExt := readDarwinUint64Sysctl("vm.page_pageable_external_count")
		if okTot && okFree && okWired && okInt && okExt {
			specPages, _ := readDarwinUint64Sysctl("vm.page_speculative_count")
			accounted := freePages + specPages + wiredPages + intPages + extPages
			if totalPages > accounted {
				compBytes := (totalPages - accounted) * pageSize
				if compBytes <= math.MaxInt64 {
					extras.CompressedBytes = int64(compBytes)
				}
			}
		}
	}
	return extras
}

func darwinStartTimeNS(tv unix.Timeval) int64 {
	if tv.Sec <= 0 {
		return 0
	}
	return tv.Sec*1_000_000_000 + int64(tv.Usec)*1_000
}

func darwinProcName[T ~int8 | ~uint8](comm [17]T) string {
	out := make([]byte, 0, len(comm))
	for _, b := range comm {
		if b == 0 {
			break
		}
		out = append(out, byte(b))
	}
	return string(out)
}

func readDarwinProcCWD(pid int) string {
	if pid <= 1 {
		return ""
	}
	var buf [macProcVnodeBufLen]byte
	ret, _, errno := unix.Syscall6(
		unix.SYS_PROC_INFO,
		macProcCallPIDInfo,
		uintptr(pid),
		macProcVnodeFlavor,
		0,
		uintptr(unsafe.Pointer(&buf[0])), //nolint:gosec // G103: fixed stack buffer for XNU PROC_PIDVNODEPATHINFO.
		uintptr(len(buf)),
	)
	if errno != 0 || int(ret) < macProcCwdOffset+1 {
		return ""
	}
	slice := buf[macProcCwdOffset : macProcCwdOffset+macProcCwdMaxLen]
	if nul := bytes.IndexByte(slice, 0); nul >= 0 {
		slice = slice[:nul]
	}
	return string(slice)
}

func readDarwinProcRusage(pid int) (memBytes int64, cpuNS uint64) {
	if pid <= 1 {
		return 0, 0
	}
	var buf [macRusageV4BufLen]byte
	ret, _, errno := unix.Syscall6(
		unix.SYS_PROC_INFO,
		macProcCallPIDRusage,
		uintptr(pid),
		macRusageV4Flavor,
		0,
		uintptr(unsafe.Pointer(&buf[0])), //nolint:gosec // G103: fixed stack buffer for XNU PROC_INFO_CALL_PIDRUSAGE.
		uintptr(len(buf)),
	)
	if errno != 0 || ret != 0 {
		return 0, 0
	}
	phys := binary.LittleEndian.Uint64(buf[macRusagePhysOff : macRusagePhysOff+8])
	rss := binary.LittleEndian.Uint64(buf[macRusageRSSOff : macRusageRSSOff+8])
	chosen := phys
	if chosen == 0 {
		chosen = rss
	}
	if chosen <= math.MaxInt64 {
		memBytes = int64(chosen)
	}
	userTicks := binary.LittleEndian.Uint64(buf[macRusageUserOff : macRusageUserOff+8])
	sysTicks := binary.LittleEndian.Uint64(buf[macRusageSysOff : macRusageSysOff+8])
	cpuNS = machTicksToNS(userTicks + sysTicks)
	return memBytes, cpuNS
}

func scanHostProcessesPlatform() ([]rawOSProcess, error) {
	procs, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, err
	}
	ownUID := uint32(os.Getuid())
	out := make([]rawOSProcess, 0, len(procs))
	for i := range procs {
		kp := &procs[i]
		pid := int(kp.Proc.P_pid)
		if pid <= 1 || kp.Proc.P_stat == macProcZombie {
			continue
		}
		uid := kp.Eproc.Ucred.Uid
		if uid != ownUID {
			continue
		}
		startNS := darwinStartTimeNS(kp.Proc.P_starttime)
		if startNS <= 0 {
			continue
		}
		rec := rawOSProcess{
			PID:         pid,
			PPID:        int(kp.Eproc.Ppid),
			PGID:        int(kp.Eproc.Pgid),
			UID:         uid,
			StartTimeNS: startNS,
			StartToken:  fmt.Sprintf("%d.%06d", kp.Proc.P_starttime.Sec, kp.Proc.P_starttime.Usec),
			Name:        darwinProcName(kp.Proc.P_comm),
		}
		if procArgsRaw, argsErr := unix.SysctlRaw("kern.procargs2", pid); argsErr != nil || len(procArgsRaw) < 4 {
			rec.EnvReadFailed = true
		} else {
			var envOK bool
			rec.ExecPath, rec.Args, rec.Env, envOK = decodeDarwinProcArgs(procArgsRaw)
			rec.EnvReadFailed = !envOK
		}
		rec.CWD = readDarwinProcCWD(pid)
		rec.MemoryBytes, rec.CPUTimeNS = readDarwinProcRusage(pid)
		out = append(out, rec)
	}
	return out, nil
}

func decodeDarwinProcArgs(raw []byte) (execPath string, args []string, env map[string]string, envOK bool) {
	if len(raw) < 4 {
		return "", nil, nil, false
	}
	argc := int(int32(binary.LittleEndian.Uint32(raw[:4])))
	if argc < 0 || argc > 1<<16 {
		return "", nil, nil, false
	}
	pos := 4
	sep := bytes.IndexByte(raw[pos:], 0)
	if sep < 0 {
		return string(raw[pos:]), nil, nil, false
	}
	execPath = string(raw[pos : pos+sep])
	pos += sep + 1
	for pos < len(raw) && raw[pos] == 0 {
		pos++
	}
	if argc > 0 && pos >= len(raw) {
		return execPath, nil, nil, false
	}
	args = make([]string, 0, min(argc, 64))
	for i := 0; i < argc; i++ {
		if pos >= len(raw) {
			return execPath, args, nil, false
		}
		next := bytes.IndexByte(raw[pos:], 0)
		if next < 0 {
			args = append(args, string(raw[pos:]))
			return execPath, args, nil, false
		}
		args = append(args, string(raw[pos:pos+next]))
		pos += next + 1
	}
	if pos >= len(raw) {
		return execPath, args, nil, false
	}
	envOK = true
	for pos < len(raw) {
		next := bytes.IndexByte(raw[pos:], 0)
		if next < 0 {
			return execPath, args, env, false
		}
		entry := string(raw[pos : pos+next])
		pos += next + 1
		if entry == "" {
			continue
		}
		k, v, ok := strings.Cut(entry, "=")
		if !ok || strings.TrimSpace(k) == "" {
			envOK = false
			continue
		}
		if !isTrackedEnvKey(k) {
			continue
		}
		if env == nil {
			env = make(map[string]string, 7)
		}
		env[strings.ToUpper(strings.TrimSpace(k))] = v
	}
	return execPath, args, env, envOK
}

func isTrackedEnvKey(name string) bool {
	return macproc.IsLineageEnvKey(name) || strings.EqualFold(strings.TrimSpace(name), "PWD")
}

func isPIDAlivePlatform(pid int) bool {
	if pid <= 1 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return !errors.Is(err, syscall.ESRCH)
}

func lookupProcessStartTimeMsPlatform(pid int) (int64, bool) {
	if pid <= 1 {
		return 0, false
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || kp == nil || kp.Proc.P_stat == macProcZombie || int(kp.Proc.P_pid) != pid {
		return 0, false
	}
	startNS := darwinStartTimeNS(kp.Proc.P_starttime)
	if startNS <= 0 {
		return 0, false
	}
	return startNS / 1_000_000, true
}

func lookupSingleProcessBasicPlatform(pid int) (int64, string, int64, bool) {
	if pid <= 1 {
		return 0, "", 0, false
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || kp == nil {
		return 0, "", 0, false
	}
	if kp.Proc.P_stat == macProcZombie || int(kp.Proc.P_pid) != pid {
		return 0, "", 0, false
	}
	if kp.Eproc.Ucred.Uid != uint32(os.Getuid()) {
		return 0, "", 0, false
	}
	startNS := darwinStartTimeNS(kp.Proc.P_starttime)
	if startNS <= 0 {
		return 0, "", 0, false
	}
	startToken := fmt.Sprintf("%d.%06d", kp.Proc.P_starttime.Sec, kp.Proc.P_starttime.Usec)
	memBytes, _ := readDarwinProcRusage(pid)
	return startNS, startToken, memBytes, true
}

func inspectLiveProcessPlatform(pid int) (rawOSProcess, bool) {
	if pid <= 1 {
		return rawOSProcess{}, false
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || kp == nil {
		return rawOSProcess{}, false
	}
	if kp.Proc.P_stat == macProcZombie || int(kp.Proc.P_pid) != pid {
		return rawOSProcess{}, false
	}
	uid := kp.Eproc.Ucred.Uid
	if uid != uint32(os.Getuid()) {
		return rawOSProcess{}, false
	}
	startNS := darwinStartTimeNS(kp.Proc.P_starttime)
	if startNS <= 0 {
		return rawOSProcess{}, false
	}
	rec := rawOSProcess{
		PID:         pid,
		PPID:        int(kp.Eproc.Ppid),
		PGID:        int(kp.Eproc.Pgid),
		UID:         uid,
		StartTimeNS: startNS,
		StartToken:  fmt.Sprintf("%d.%06d", kp.Proc.P_starttime.Sec, kp.Proc.P_starttime.Usec),
		Name:        darwinProcName(kp.Proc.P_comm),
	}
	if procArgsRaw, argsErr := unix.SysctlRaw("kern.procargs2", pid); argsErr != nil || len(procArgsRaw) < 4 {
		rec.EnvReadFailed = true
	} else {
		var envOK bool
		rec.ExecPath, rec.Args, rec.Env, envOK = decodeDarwinProcArgs(procArgsRaw)
		rec.EnvReadFailed = !envOK
	}
	rec.CWD = readDarwinProcCWD(pid)
	rec.MemoryBytes, rec.CPUTimeNS = readDarwinProcRusage(pid)
	return rec, true
}

func probeProcessIdentityPlatform(pid int, expectedStartNS int64) macproc.ProcessProbeStatus {
	if pid <= 1 || expectedStartNS <= 0 {
		return macproc.ProbeUnknown
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil {
		if errors.Is(err, syscall.ESRCH) || errors.Is(err, syscall.ENOENT) {
			return macproc.ProbeExited
		}
		// XNU sysctl(kern.proc.pid) returns 0 bytes for an exited PID, which
		// x/sys/unix maps to EIO. Confirm ESRCH with kill(pid, 0) so permission
		// or transient errors remain ProbeUnknown.
		if errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			return macproc.ProbeExited
		}
		return macproc.ProbeUnknown
	}
	if kp == nil || int(kp.Proc.P_pid) != pid {
		if errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			return macproc.ProbeExited
		}
		return macproc.ProbeUnknown
	}
	startNS := darwinStartTimeNS(kp.Proc.P_starttime)
	if startNS <= 0 {
		return macproc.ProbeUnknown
	}
	if startNS != expectedStartNS {
		return macproc.ProbeExited
	}
	if kp.Proc.P_stat == macProcZombie {
		return macproc.ProbeExited
	}
	return macproc.ProbeAlive
}

func verifyProcessIdentityPlatform(pid int, expectedStartNS int64) bool {
	if pid <= 1 || expectedStartNS <= 0 {
		return false
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || kp == nil {
		return false
	}
	if kp.Proc.P_stat == macProcZombie || int(kp.Proc.P_pid) != pid {
		return false
	}
	if kp.Eproc.Ucred.Uid != uint32(os.Getuid()) {
		return false
	}
	return darwinStartTimeNS(kp.Proc.P_starttime) == expectedStartNS
}

func signalVerifiedProcessAtomicPlatform(
	pid int,
	startNS int64,
	force bool,
	runCritical func(send func() error) error,
) error {
	if pid <= 1 || startNS <= 0 {
		return errors.New("refusing to signal invalid pid or start time")
	}
	// Re-verify PID + UID + non-zombie + exact birth time before entering
	// runCritical, which runs final registry+activeOps+resident checks AND
	// non-blocking syscall.Kill inside the exact same lineageRegistry.mu hold.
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

func signalProcessPlatform(pid int, force bool) error {
	if pid <= 1 {
		return errors.New("refusing to signal invalid pid")
	}
	sig := syscall.SIGTERM
	if force {
		sig = syscall.SIGKILL
	}
	err := syscall.Kill(pid, sig)
	if errors.Is(err, syscall.ESRCH) {
		return nil
	}
	return err
}
