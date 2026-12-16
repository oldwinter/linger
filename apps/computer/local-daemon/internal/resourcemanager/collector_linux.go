//go:build linux

package resourcemanager

import (
	"bytes"
	"errors"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"

	"golang.org/x/sys/unix"

	linproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	lintel "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
)

const linuxClockTickHz = 100

var (
	linuxBootOnce   sync.Once
	linuxBootSecUTC int64
)

func linuxBootTimeSeconds() int64 {
	linuxBootOnce.Do(func() {
		raw, err := os.ReadFile("/proc/stat")
		if err != nil {
			return
		}
		for _, line := range strings.Split(string(raw), "\n") {
			if rest, ok := strings.CutPrefix(line, "btime "); ok {
				if parsed, err := strconv.ParseInt(strings.TrimSpace(rest), 10, 64); err == nil && parsed > 0 {
					linuxBootSecUTC = parsed
					return
				}
			}
		}
	})
	return linuxBootSecUTC
}

func linuxStartTicksToNS(startTicks uint64) int64 {
	bootSec := linuxBootTimeSeconds()
	const nsPerTick = 1_000_000_000 / linuxClockTickHz
	offsetNS := int64(startTicks) * nsPerTick
	if bootSec > 0 {
		return bootSec*1_000_000_000 + offsetNS
	}
	return offsetNS
}

func sampleHostExtrasPlatform() hostExtras {
	extras := hostExtras{
		CPUCores: max(runtime.NumCPU(), 1),
	}
	if raw, err := os.ReadFile("/proc/loadavg"); err == nil {
		if avg, ok := lintel.ParseLoadAvg(string(raw)); ok && len(avg) >= 3 {
			extras.LoadAvg = [3]float64{avg[0], avg[1], avg[2]}
		}
	}
	if raw, err := os.ReadFile("/proc/meminfo"); err == nil {
		if info, ok := lintel.ParseProcMeminfo(string(raw)); ok {
			if info.SwapTotal <= math.MaxInt64 {
				extras.SwapTotalBytes = int64(info.SwapTotal)
			}
			if info.Zswap <= math.MaxInt64 {
				extras.CompressedBytes = int64(info.Zswap)
			}
		}
	}
	return extras
}

func scanHostProcessesPlatform() ([]rawOSProcess, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	ownUID := uint32(os.Getuid())
	pageSize := int64(max(os.Getpagesize(), 4096))
	out := make([]rawOSProcess, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 1 {
			continue
		}
		dir := filepath.Join("/proc", entry.Name())
		fi, err := os.Stat(dir)
		if err != nil {
			continue
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok || st.Uid != ownUID {
			continue
		}
		statRaw, err := os.ReadFile(filepath.Join(dir, "stat"))
		if err != nil {
			continue
		}
		parsed, ok := parseLinuxStatFields(string(statRaw))
		if !ok || parsed.state == "Z" || parsed.state == "X" {
			continue
		}
		rec := rawOSProcess{
			PID:         pid,
			PPID:        parsed.ppid,
			PGID:        parsed.pgid,
			UID:         st.Uid,
			StartTimeNS: linuxStartTicksToNS(parsed.startTicks),
			StartToken:  strconv.FormatUint(parsed.startTicks, 10),
			Name:        parsed.name,
			MemoryBytes: readLinuxProcMemory(dir, pageSize),
			CPUTimeNS:   (parsed.utimeTicks + parsed.stimeTicks) * (1_000_000_000 / linuxClockTickHz),
		}
		if exe, err := os.Readlink(filepath.Join(dir, "exe")); err == nil {
			rec.ExecPath = strings.TrimSuffix(exe, " (deleted)")
		}
		if cwd, err := os.Readlink(filepath.Join(dir, "cwd")); err == nil {
			rec.CWD = cwd
		}
		if cmdRaw, err := os.ReadFile(filepath.Join(dir, "cmdline")); err == nil && len(cmdRaw) > 0 {
			rec.Args = splitLinuxNulStrings(cmdRaw)
		}
		if envRaw, err := os.ReadFile(filepath.Join(dir, "environ")); err != nil || len(envRaw) == 0 {
			rec.EnvReadFailed = true
		} else {
			env, envOK := parseLinuxTrackedEnv(envRaw)
			rec.Env = env
			rec.EnvReadFailed = !envOK
		}
		out = append(out, rec)
	}
	return out, nil
}

type linuxStatRecord struct {
	name       string
	state      string
	ppid       int
	pgid       int
	utimeTicks uint64
	stimeTicks uint64
	startTicks uint64
}

func parseLinuxStatFields(raw string) (linuxStatRecord, bool) {
	openIdx := strings.IndexByte(raw, '(')
	closeIdx := strings.LastIndexByte(raw, ')')
	if openIdx < 0 || closeIdx <= openIdx || closeIdx+2 >= len(raw) {
		return linuxStatRecord{}, false
	}
	fields := strings.Fields(raw[closeIdx+2:])
	// fields[0]=state, [1]=ppid, [2]=pgrp, [11]=utime, [12]=stime, [19]=starttime.
	if len(fields) < 20 {
		return linuxStatRecord{}, false
	}
	ppid, err1 := strconv.Atoi(fields[1])
	pgid, err2 := strconv.Atoi(fields[2])
	utime, err3 := strconv.ParseUint(fields[11], 10, 64)
	stime, err4 := strconv.ParseUint(fields[12], 10, 64)
	start, err5 := strconv.ParseUint(fields[19], 10, 64)
	if err1 != nil || err2 != nil || err3 != nil || err4 != nil || err5 != nil {
		return linuxStatRecord{}, false
	}
	return linuxStatRecord{
		name:       raw[openIdx+1 : closeIdx],
		state:      fields[0],
		ppid:       ppid,
		pgid:       pgid,
		utimeTicks: utime,
		stimeTicks: stime,
		startTicks: start,
	}, true
}

func readLinuxProcMemory(procDir string, pageSize int64) int64 {
	if rollup, err := os.ReadFile(filepath.Join(procDir, "smaps_rollup")); err == nil {
		var pssKB, rssKB int64
		for _, line := range strings.Split(string(rollup), "\n") {
			if rest, ok := strings.CutPrefix(line, "Pss:"); ok {
				pssKB = parseLinuxKBField(rest)
			} else if rest, ok := strings.CutPrefix(line, "Rss:"); ok {
				rssKB = parseLinuxKBField(rest)
			}
		}
		if pssKB > 0 {
			return pssKB * 1024
		}
		if rssKB > 0 {
			return rssKB * 1024
		}
	}
	if statm, err := os.ReadFile(filepath.Join(procDir, "statm")); err == nil {
		fields := strings.Fields(string(statm))
		if len(fields) >= 2 {
			if residentPages, err := strconv.ParseInt(fields[1], 10, 64); err == nil && residentPages > 0 {
				return residentPages * pageSize
			}
		}
	}
	return 0
}

func parseLinuxKBField(raw string) int64 {
	fields := strings.Fields(raw)
	if len(fields) == 0 {
		return 0
	}
	val, err := strconv.ParseInt(fields[0], 10, 64)
	if err != nil || val < 0 {
		return 0
	}
	return val
}

func splitLinuxNulStrings(raw []byte) []string {
	chunks := bytes.Split(raw, []byte{0})
	out := make([]string, 0, len(chunks))
	for _, c := range chunks {
		if len(c) > 0 {
			out = append(out, string(c))
		}
	}
	return out
}

func parseLinuxTrackedEnv(raw []byte) (map[string]string, bool) {
	if len(raw) == 0 {
		return nil, false
	}
	envOK := true
	chunks := bytes.Split(raw, []byte{0})
	if raw[len(raw)-1] != 0 {
		envOK = false
		chunks = chunks[:len(chunks)-1]
	}
	var env map[string]string
	for _, chunk := range chunks {
		if len(chunk) == 0 {
			continue
		}
		k, v, ok := strings.Cut(string(chunk), "=")
		if !ok || strings.TrimSpace(k) == "" {
			envOK = false
			continue
		}
		if !linproc.IsLineageEnvKey(k) && !strings.EqualFold(strings.TrimSpace(k), "PWD") {
			continue
		}
		if env == nil {
			env = make(map[string]string, 7)
		}
		env[strings.ToUpper(strings.TrimSpace(k))] = v
	}
	return env, envOK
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
	statRaw, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		return 0, false
	}
	parsed, ok := parseLinuxStatFields(string(statRaw))
	if !ok || parsed.state == "Z" || parsed.state == "X" {
		return 0, false
	}
	startNS := linuxStartTicksToNS(parsed.startTicks)
	if startNS <= 0 {
		return 0, false
	}
	return startNS / 1_000_000, true
}

func lookupSingleProcessBasicPlatform(pid int) (int64, string, int64, bool) {
	if pid <= 1 {
		return 0, "", 0, false
	}
	dir := filepath.Join("/proc", strconv.Itoa(pid))
	fi, err := os.Stat(dir)
	if err != nil {
		return 0, "", 0, false
	}
	st, okStat := fi.Sys().(*syscall.Stat_t)
	if !okStat || st.Uid != uint32(os.Getuid()) {
		return 0, "", 0, false
	}
	statRaw, err := os.ReadFile(filepath.Join(dir, "stat"))
	if err != nil {
		return 0, "", 0, false
	}
	parsed, okParsed := parseLinuxStatFields(string(statRaw))
	if !okParsed || parsed.state == "Z" || parsed.state == "X" {
		return 0, "", 0, false
	}
	startNS := linuxStartTicksToNS(parsed.startTicks)
	if startNS <= 0 {
		return 0, "", 0, false
	}
	pageSize := int64(max(os.Getpagesize(), 4096))
	return startNS, strconv.FormatUint(parsed.startTicks, 10), readLinuxProcMemory(dir, pageSize), true
}

func inspectLiveProcessPlatform(pid int) (rawOSProcess, bool) {
	if pid <= 1 {
		return rawOSProcess{}, false
	}
	dir := filepath.Join("/proc", strconv.Itoa(pid))
	fi, err := os.Stat(dir)
	if err != nil {
		return rawOSProcess{}, false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st.Uid != uint32(os.Getuid()) {
		return rawOSProcess{}, false
	}
	statRaw, err := os.ReadFile(filepath.Join(dir, "stat"))
	if err != nil {
		return rawOSProcess{}, false
	}
	parsed, ok := parseLinuxStatFields(string(statRaw))
	if !ok || parsed.state == "Z" || parsed.state == "X" {
		return rawOSProcess{}, false
	}
	startNS := linuxStartTicksToNS(parsed.startTicks)
	if startNS <= 0 {
		return rawOSProcess{}, false
	}
	pageSize := int64(max(os.Getpagesize(), 4096))
	rec := rawOSProcess{
		PID:         pid,
		PPID:        parsed.ppid,
		PGID:        parsed.pgid,
		UID:         st.Uid,
		StartTimeNS: startNS,
		StartToken:  strconv.FormatUint(parsed.startTicks, 10),
		Name:        parsed.name,
		MemoryBytes: readLinuxProcMemory(dir, pageSize),
		CPUTimeNS:   (parsed.utimeTicks + parsed.stimeTicks) * (1_000_000_000 / linuxClockTickHz),
	}
	if exe, err := os.Readlink(filepath.Join(dir, "exe")); err == nil {
		rec.ExecPath = strings.TrimSuffix(exe, " (deleted)")
	}
	if cwd, err := os.Readlink(filepath.Join(dir, "cwd")); err == nil {
		rec.CWD = cwd
	}
	if cmdRaw, err := os.ReadFile(filepath.Join(dir, "cmdline")); err == nil && len(cmdRaw) > 0 {
		rec.Args = splitLinuxNulStrings(cmdRaw)
	}
	if envRaw, err := os.ReadFile(filepath.Join(dir, "environ")); err != nil || len(envRaw) == 0 {
		rec.EnvReadFailed = true
	} else {
		env, envOK := parseLinuxTrackedEnv(envRaw)
		rec.Env = env
		rec.EnvReadFailed = !envOK
	}
	return rec, true
}

func probeProcessIdentityPlatform(pid int, expectedStartNS int64) linproc.ProcessProbeStatus {
	if pid <= 1 || expectedStartNS <= 0 {
		return linproc.ProbeUnknown
	}
	dir := filepath.Join("/proc", strconv.Itoa(pid))
	if _, err := os.Stat(dir); err != nil {
		if linproc.IsProcessGoneErr(err) {
			return linproc.ProbeExited
		}
		return linproc.ProbeUnknown
	}
	statRaw, err := os.ReadFile(filepath.Join(dir, "stat"))
	if err != nil {
		if linproc.IsProcessGoneErr(err) {
			return linproc.ProbeExited
		}
		return linproc.ProbeUnknown
	}
	parsed, ok := parseLinuxStatFields(string(statRaw))
	if !ok {
		return linproc.ProbeUnknown
	}
	if linuxStartTicksToNS(parsed.startTicks) != expectedStartNS {
		return linproc.ProbeExited
	}
	if parsed.state == "Z" || parsed.state == "X" {
		return linproc.ProbeExited
	}
	return linproc.ProbeAlive
}

func verifyProcessIdentityPlatform(pid int, expectedStartNS int64) bool {
	if pid <= 1 || expectedStartNS <= 0 {
		return false
	}
	dir := filepath.Join("/proc", strconv.Itoa(pid))
	fi, err := os.Stat(dir)
	if err != nil {
		return false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st.Uid != uint32(os.Getuid()) {
		return false
	}
	statRaw, err := os.ReadFile(filepath.Join(dir, "stat"))
	if err != nil {
		return false
	}
	parsed, ok := parseLinuxStatFields(string(statRaw))
	if !ok || parsed.state == "Z" || parsed.state == "X" {
		return false
	}
	return linuxStartTicksToNS(parsed.startTicks) == expectedStartNS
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
	sig := unix.SIGTERM
	if force {
		sig = unix.SIGKILL
	}
	// Open pidfd FIRST so the kernel pins the process while we verify UID,
	// non-zombie state, birth time, and live ownership/resident protection.
	// runCritical completes slow inspection outside lineageRegistry.mu and then
	// executes final registry+activeOps+resident checks AND send() inside the
	// exact same lineageRegistry.mu critical section.
	pidfd, openErr := unix.PidfdOpen(pid, 0)
	if openErr == nil {
		defer func() { _ = unix.Close(pidfd) }()
		if !verifyProcessIdentityPlatform(pid, startNS) {
			return ErrIdentityMismatch
		}
		send := func() error {
			// Confirm the pidfd still pins a live task after inspecting /proc/<pid>.
			if checkErr := unix.PidfdSendSignal(pidfd, 0, nil, 0); checkErr != nil {
				if errors.Is(checkErr, unix.ESRCH) {
					return ErrIdentityMismatch
				}
				return checkErr
			}
			err := unix.PidfdSendSignal(pidfd, sig, nil, 0)
			if errors.Is(err, unix.ESRCH) {
				return nil
			}
			return err
		}
		if runCritical != nil {
			return runCritical(send)
		}
		return send()
	}
	if errors.Is(openErr, unix.ESRCH) {
		return ErrIdentityMismatch
	}
	// Fallback when kernel lacks pidfd_open (ENOSYS/EOPNOTSUPP): re-verify
	// identity before entering the atomic lock-held ownership check + signal.
	if errors.Is(openErr, unix.ENOSYS) || errors.Is(openErr, unix.EOPNOTSUPP) {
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
	return openErr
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
