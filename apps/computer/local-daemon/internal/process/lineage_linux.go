//go:build linux

package process

import (
	"bytes"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

func snapshotLineageProcesses() ([]lineageProcessInfo, error) {
	res, err := snapshotLineageProcessesWithStatus()
	return res.processes, err
}

func openProcDirFD() (int, error) {
	for {
		fd, err := unix.Open("/proc", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		return fd, err
	}
}

func readLinuxProcStatAt(procFD int, pidName string, scratch []byte) (string, error) {
	relPath := pidName + "/stat"
	var fd int
	var err error
	for {
		fd, err = unix.Openat(procFD, relPath, unix.O_RDONLY|unix.O_CLOEXEC, 0)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		break
	}
	if err != nil {
		return "", err
	}
	var n int
	for {
		n, err = unix.Read(fd, scratch)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		break
	}
	_ = unix.Close(fd)
	if err != nil {
		return "", err
	}
	if n < len(scratch) {
		return string(scratch[:n]), nil
	}
	raw, readErr := os.ReadFile("/proc/" + relPath)
	if readErr != nil {
		return "", readErr
	}
	return string(raw), nil
}

func parsePositiveDecimalPID(raw []byte) (int, bool) {
	if len(raw) == 0 || raw[0] < '1' || raw[0] > '9' {
		return 0, false
	}
	pid := 0
	for _, c := range raw {
		if c < '0' || c > '9' {
			return 0, false
		}
		if pid > (1<<30)/10 {
			return 0, false
		}
		pid = pid*10 + int(c-'0')
	}
	return pid, pid > 1
}

// snapshotBasicProcessesBoundedLinux enumerates /proc/<pid>/stat metadata for
// same-UID non-zombie processes while pre-filtering foreign-UID entries via
// fstatat before opening any per-process file and honoring an optional deadline.
func snapshotBasicProcessesBoundedLinux(deadline time.Time) (lineageSnapshotResult, error) {
	hasDeadline := !deadline.IsZero()
	if hasDeadline && !time.Now().Before(deadline) {
		return lineageSnapshotResult{incomplete: true}, errLineageSnapshotDeadline
	}
	procFD, err := openProcDirFD()
	if err != nil {
		return lineageSnapshotResult{incomplete: true}, err
	}
	defer func() { _ = unix.Close(procFD) }()

	ownUID := uint32(os.Getuid())
	out := make([]lineageProcessInfo, 0, 256)
	incomplete := false
	var direntBuf [8192]byte
	var statBuf [2048]byte
	var st unix.Stat_t
	checkedPIDs := 0

	for {
		if hasDeadline && !time.Now().Before(deadline) {
			return lineageSnapshotResult{incomplete: true}, errLineageSnapshotDeadline
		}
		n, gdErr := unix.Getdents(procFD, direntBuf[:])
		if gdErr != nil {
			if errors.Is(gdErr, unix.EINTR) {
				continue
			}
			return lineageSnapshotResult{incomplete: true}, gdErr
		}
		if n <= 0 {
			break
		}
		buf := direntBuf[:n]
		for len(buf) >= 20 {
			reclen := int(binary.NativeEndian.Uint16(buf[16:18]))
			if reclen < 20 || reclen > len(buf) {
				break
			}
			entry := buf[:reclen]
			buf = buf[reclen:]
			dType := entry[18]
			if dType != unix.DT_UNKNOWN && dType != unix.DT_DIR {
				continue
			}
			nameRaw := entry[19:]
			if nameRaw[0] < '1' || nameRaw[0] > '9' {
				continue
			}
			nulIdx := bytes.IndexByte(nameRaw, 0)
			if nulIdx <= 0 {
				continue
			}
			nameBytes := nameRaw[:nulIdx]
			pid, okPID := parsePositiveDecimalPID(nameBytes)
			if !okPID {
				continue
			}
			checkedPIDs++
			if hasDeadline && (checkedPIDs&63) == 0 && !time.Now().Before(deadline) {
				return lineageSnapshotResult{incomplete: true}, errLineageSnapshotDeadline
			}
			pidName := string(nameBytes)
			var statErr error
			for {
				statErr = unix.Fstatat(procFD, pidName, &st, unix.AT_SYMLINK_NOFOLLOW)
				if errors.Is(statErr, unix.EINTR) {
					continue
				}
				break
			}
			if statErr != nil {
				if !IsProcessGoneErr(statErr) {
					incomplete = true
				}
				continue
			}
			if st.Uid != ownUID {
				continue
			}
			if hasDeadline && !time.Now().Before(deadline) {
				return lineageSnapshotResult{incomplete: true}, errLineageSnapshotDeadline
			}
			rawStat, readErr := readLinuxProcStatAt(procFD, pidName, statBuf[:])
			if readErr != nil {
				if !IsProcessGoneErr(readErr) {
					incomplete = true
				}
				continue
			}
			name, state, ppid, pgid, startToken, ok := parseLinuxProcStat(rawStat)
			if !ok {
				incomplete = true
				continue
			}
			if state == "Z" || state == "X" {
				continue
			}
			out = append(out, lineageProcessInfo{
				PID:           pid,
				PPID:          ppid,
				PGID:          pgid,
				UID:           st.Uid,
				StartToken:    startToken,
				Name:          name,
				EnvReadFailed: true,
			})
		}
	}
	return lineageSnapshotResult{processes: out, incomplete: incomplete}, nil
}

// snapshotBasicProcessesPlatform collects only /proc/<pid>/stat metadata for
// same-UID non-zombie processes without reading exe, cwd, cmdline, or environ
// for unrelated processes.
func snapshotBasicProcessesPlatform() ([]lineageProcessInfo, error) {
	res, err := snapshotBasicProcessesBoundedLinux(time.Time{})
	return res.processes, err
}

// enrichCandidateProcessPlatform reads exe, cmdline, and environ for a single
// candidate process without reading cwd (unused by launch descendant tracking).
func enrichCandidateProcessPlatform(info *lineageProcessInfo) {
	if info == nil || info.PID <= 1 {
		return
	}
	procDir := filepath.Join("/proc", strconv.Itoa(info.PID))
	if exe, err := os.Readlink(filepath.Join(procDir, "exe")); err == nil {
		info.ExecPath = strings.TrimSuffix(exe, " (deleted)")
	} else {
		info.ExecPath = ""
	}
	if cmdline, err := os.ReadFile(filepath.Join(procDir, "cmdline")); err == nil && len(cmdline) > 0 {
		info.Args = parseNulSeparated(cmdline)
	} else {
		info.Args = nil
	}
	if envBytes, envErr := os.ReadFile(filepath.Join(procDir, "environ")); envErr != nil || len(envBytes) == 0 {
		info.Env = nil
		info.EnvReadFailed = true
		info.EnvTagConflict = false
	} else {
		env, envOK, envConflict := parseLinuxEnviron(envBytes)
		info.Env = env
		info.EnvReadFailed = !envOK
		info.EnvTagConflict = envConflict
	}
}

func enrichSelectedLinuxProcesses(
	basic []lineageProcessInfo,
	shouldSeed func(p lineageProcessInfo) bool,
	descendantSeedPIDs []int,
	directOnlyPIDs []int,
	includeDescendants bool,
	deadline time.Time,
) ([]lineageProcessInfo, error) {
	if len(basic) == 0 {
		return basic, nil
	}
	hasDeadline := !deadline.IsZero()
	indexByPID := make(map[int]int, len(basic))
	var childrenByPPID map[int][]int
	if includeDescendants {
		childrenByPPID = make(map[int][]int, len(basic))
	}
	for i := range basic {
		p := basic[i]
		indexByPID[p.PID] = i
		if includeDescendants && p.PPID > 1 {
			childrenByPPID[p.PPID] = append(childrenByPPID[p.PPID], p.PID)
		}
	}

	selected := make(map[int]bool, 16)
	queued := make(map[int]bool, 16)
	var queue []int
	seedWithDescendants := func(pid int) {
		if pid <= 1 {
			return
		}
		if _, ok := indexByPID[pid]; !ok {
			return
		}
		selected[pid] = true
		if includeDescendants && !queued[pid] {
			queued[pid] = true
			queue = append(queue, pid)
		}
	}
	seedDirectOnly := func(pid int) {
		if pid <= 1 {
			return
		}
		if _, ok := indexByPID[pid]; !ok {
			return
		}
		selected[pid] = true
	}

	seedDirectOnly(os.Getpid())
	for _, pid := range directOnlyPIDs {
		seedDirectOnly(pid)
	}
	for _, resPID := range currentLiveResidentPIDs() {
		seedDirectOnly(resPID)
	}
	for _, pid := range descendantSeedPIDs {
		seedWithDescendants(pid)
	}
	if shouldSeed != nil {
		for i := range basic {
			if shouldSeed(basic[i]) {
				seedWithDescendants(basic[i].PID)
			}
		}
	}
	for len(queue) > 0 {
		parentPID := queue[0]
		queue = queue[1:]
		for _, childPID := range childrenByPPID[parentPID] {
			seedWithDescendants(childPID)
		}
	}

	seeds := make([]int, 0, len(selected))
	for pid := range selected {
		seeds = append(seeds, pid)
	}
	for _, pid := range seeds {
		cur := pid
		for steps := 0; steps < 128 && cur > 1; steps++ {
			idx, ok := indexByPID[cur]
			if !ok {
				break
			}
			selected[cur] = true
			ppid := basic[idx].PPID
			if ppid <= 1 || ppid == cur {
				break
			}
			cur = ppid
		}
	}

	for pid := range selected {
		if hasDeadline && !time.Now().Before(deadline) {
			return nil, errLineageSnapshotDeadline
		}
		idx, ok := indexByPID[pid]
		if !ok {
			continue
		}
		enrichCandidateProcessPlatform(&basic[idx])
	}
	return basic, nil
}

func snapshotLaunchLineageProcessesPlatform(launchID string, rootPID int, immutableRootToken string, deadline time.Time) ([]lineageProcessInfo, error) {
	res, err := snapshotBasicProcessesBoundedLinux(deadline)
	if err != nil {
		return nil, err
	}
	rootTicks, parseErr := strconv.ParseUint(immutableRootToken, 10, 64)
	hasRootFloor := parseErr == nil && rootTicks > 0
	regEntries := SnapshotTrackedLineageEntries()
	descSeeds := []int{rootPID}
	var directSeeds []int
	for _, entry := range regEntries {
		if launchID == "" || entry.LaunchID == launchID {
			descSeeds = append(descSeeds, entry.PID)
		} else {
			directSeeds = append(directSeeds, entry.PID)
		}
	}
	return enrichSelectedLinuxProcesses(
		res.processes,
		func(p lineageProcessInfo) bool {
			if !hasRootFloor {
				return true
			}
			pTicks, pErr := strconv.ParseUint(p.StartToken, 10, 64)
			if pErr != nil {
				return true
			}
			return pTicks+1 >= rootTicks
		},
		descSeeds,
		directSeeds,
		true,
		deadline,
	)
}

func snapshotGroupProcessesWithStatusPlatform(pgid int, rootPID int) (lineageSnapshotResult, error) {
	res, err := snapshotBasicProcessesBoundedLinux(time.Time{})
	if err != nil {
		return res, err
	}
	regEntries := SnapshotTrackedLineageEntries()
	directSeeds := make([]int, 0, len(regEntries)+1)
	directSeeds = append(directSeeds, rootPID)
	for _, entry := range regEntries {
		directSeeds = append(directSeeds, entry.PID)
	}
	procs, enrichErr := enrichSelectedLinuxProcesses(
		res.processes,
		func(p lineageProcessInfo) bool {
			return pgid > 1 && p.PGID == pgid
		},
		nil,
		directSeeds,
		false,
		time.Time{},
	)
	if enrichErr != nil {
		return lineageSnapshotResult{incomplete: true}, enrichErr
	}
	res.processes = procs
	return res, nil
}

func snapshotLineageProcessesWithStatus() (lineageSnapshotResult, error) {
	res, err := snapshotBasicProcessesBoundedLinux(time.Time{})
	if err != nil {
		return res, err
	}
	for i := range res.processes {
		enrichCandidateProcessPlatform(&res.processes[i])
		procDir := "/proc/" + strconv.Itoa(res.processes[i].PID)
		if cwd, cwdErr := os.Readlink(procDir + "/cwd"); cwdErr == nil {
			res.processes[i].CWD = cwd
		}
	}
	return res, nil
}

// parseLinuxProcStat extracts comm, state, ppid, pgid, and starttime from /proc/<pid>/stat.
func parseLinuxProcStat(raw string) (name, state string, ppid, pgid int, startToken string, ok bool) {
	openIdx := strings.IndexByte(raw, '(')
	closeIdx := strings.LastIndexByte(raw, ')')
	if openIdx < 0 || closeIdx <= openIdx || closeIdx+2 >= len(raw) {
		return "", "", 0, 0, "", false
	}
	name = raw[openIdx+1 : closeIdx]
	fields := strings.Fields(raw[closeIdx+2:])
	// fields[0]=state (field 3), [1]=ppid (field 4), [2]=pgrp (field 5), ..., [19]=starttime (field 22).
	if len(fields) < 20 {
		return "", "", 0, 0, "", false
	}
	ppidVal, err1 := strconv.Atoi(fields[1])
	pgidVal, err2 := strconv.Atoi(fields[2])
	if err1 != nil || err2 != nil || fields[19] == "" {
		return "", "", 0, 0, "", false
	}
	return name, fields[0], ppidVal, pgidVal, fields[19], true
}

func parseNulSeparated(raw []byte) []string {
	parts := bytes.Split(raw, []byte{0})
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		if len(part) == 0 {
			continue
		}
		out = append(out, string(part))
	}
	return out
}

func parseLinuxEnviron(raw []byte) (env map[string]string, envOK bool, conflict bool) {
	if len(raw) == 0 {
		return nil, false, false
	}
	envOK = true
	parts := bytes.Split(raw, []byte{0})
	if raw[len(raw)-1] != 0 {
		// Unterminated trailing entry indicates a truncated /proc/<pid>/environ
		// buffer: drop the incomplete final chunk while keeping already-complete
		// NUL-terminated tags and marking envOK=false (EnvReadFailed=true).
		envOK = false
		parts = parts[:len(parts)-1]
	}
	for _, entry := range parts {
		if len(entry) == 0 {
			continue
		}
		RecordPOSIXTrackedEnvEntry(string(entry), &env, &envOK, &conflict)
	}
	return env, envOK, conflict
}

func inspectLiveLineageProcess(pid int) (lineageProcessInfo, bool) {
	if pid <= 1 {
		return lineageProcessInfo{}, false
	}
	procDir := filepath.Join("/proc", strconv.Itoa(pid))
	fi, err := os.Stat(procDir)
	if err != nil {
		return lineageProcessInfo{}, false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st.Uid != uint32(os.Getuid()) {
		return lineageProcessInfo{}, false
	}
	statBytes, err := os.ReadFile(filepath.Join(procDir, "stat"))
	if err != nil {
		return lineageProcessInfo{}, false
	}
	name, state, ppid, pgid, startToken, ok := parseLinuxProcStat(string(statBytes))
	if !ok || state == "Z" || state == "X" {
		return lineageProcessInfo{}, false
	}
	info := lineageProcessInfo{
		PID:        pid,
		PPID:       ppid,
		PGID:       pgid,
		UID:        st.Uid,
		StartToken: startToken,
		Name:       name,
	}
	if exe, err := os.Readlink(filepath.Join(procDir, "exe")); err == nil {
		info.ExecPath = strings.TrimSuffix(exe, " (deleted)")
	}
	if cwd, err := os.Readlink(filepath.Join(procDir, "cwd")); err == nil {
		info.CWD = cwd
	}
	if cmdline, err := os.ReadFile(filepath.Join(procDir, "cmdline")); err == nil && len(cmdline) > 0 {
		info.Args = parseNulSeparated(cmdline)
	}
	if envBytes, envErr := os.ReadFile(filepath.Join(procDir, "environ")); envErr != nil || len(envBytes) == 0 {
		info.EnvReadFailed = true
	} else {
		env, envOK, envConflict := parseLinuxEnviron(envBytes)
		info.Env = env
		info.EnvReadFailed = !envOK
		info.EnvTagConflict = envConflict
	}
	return info, true
}

func probeProcessIdentityPlatform(
	pid int,
	expectedStartToken string,
) ProcessProbeStatus {
	procDir := filepath.Join("/proc", strconv.Itoa(pid))
	if _, err := os.Stat(procDir); err != nil {
		if IsProcessGoneErr(err) {
			return ProbeExited
		}
		return ProbeUnknown
	}
	statBytes, err := os.ReadFile(filepath.Join(procDir, "stat"))
	if err != nil {
		if IsProcessGoneErr(err) {
			return ProbeExited
		}
		return ProbeUnknown
	}
	_, state, _, _, startToken, ok := parseLinuxProcStat(string(statBytes))
	if !ok {
		return ProbeUnknown
	}
	if startToken != expectedStartToken {
		return ProbeExited
	}
	if state == "Z" || state == "X" {
		return ProbeExited
	}
	return ProbeAlive
}

func lookupProcessStartToken(pid int) (string, bool) {
	if pid <= 1 {
		return "", false
	}
	procDir := filepath.Join("/proc", strconv.Itoa(pid))
	fi, err := os.Stat(procDir)
	if err != nil {
		return "", false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st.Uid != uint32(os.Getuid()) {
		return "", false
	}
	statBytes, err := os.ReadFile(filepath.Join(procDir, "stat"))
	if err != nil {
		return "", false
	}
	_, state, _, _, startToken, ok := parseLinuxProcStat(string(statBytes))
	if !ok || state == "Z" || state == "X" {
		return "", false
	}
	return startToken, true
}

func lookupProcessStartTokenPlatform(pid int) string {
	tok, _ := lookupProcessStartToken(pid)
	return tok
}

// lookupOwnedRootStartTokenPlatform captures the kernel birth token of a
// newly started direct child before cmd.Wait() has reaped it, tolerating
// already-exited zombie state ("Z") so fast commands like /usr/bin/true never
// lose their birth identity during start().
func lookupOwnedRootStartTokenPlatform(pid int) string {
	if pid <= 1 {
		return ""
	}
	procDir := filepath.Join("/proc", strconv.Itoa(pid))
	fi, err := os.Stat(procDir)
	if err != nil {
		return ""
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st.Uid != uint32(os.Getuid()) {
		return ""
	}
	statBytes, err := os.ReadFile(filepath.Join(procDir, "stat"))
	if err != nil {
		return ""
	}
	_, state, _, _, startToken, ok := parseLinuxProcStat(string(statBytes))
	if !ok || state == "X" {
		return ""
	}
	return startToken
}

func verifyProcessIdentity(pid int, expectedStartToken string) bool {
	if pid <= 1 || expectedStartToken == "" {
		return false
	}
	startToken, ok := lookupProcessStartToken(pid)
	return ok && startToken == expectedStartToken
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
	// Open pidfd FIRST so the kernel pins the target process while we verify
	// UID, non-zombie state, exact birth token, and live ownership invariants.
	pidfd, openErr := unix.PidfdOpen(pid, 0)
	if openErr == nil {
		defer func() { _ = unix.Close(pidfd) }()
		if !verifyProcessIdentity(pid, expectedStartToken) {
			return false, nil
		}
		send := func() error {
			// Confirm pidfd still references a live task after reading /proc/<pid>
			// so a reaped-and-reused PID cannot slip past the handle check.
			if probeErr := unix.PidfdSendSignal(pidfd, 0, nil, 0); probeErr != nil {
				return probeErr
			}
			return unix.PidfdSendSignal(pidfd, sig, nil, 0)
		}
		if runCritical != nil {
			return runCritical(send)
		}
		return true, send()
	}
	if errors.Is(openErr, unix.ESRCH) {
		return false, nil
	}
	if errors.Is(openErr, unix.ENOSYS) || errors.Is(openErr, unix.EOPNOTSUPP) {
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
	return false, nil
}
