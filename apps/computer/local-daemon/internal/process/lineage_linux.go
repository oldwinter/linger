//go:build linux

package process

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

func snapshotLineageProcesses() ([]lineageProcessInfo, error) {
	res, err := snapshotLineageProcessesWithStatus()
	return res.processes, err
}

// snapshotBasicProcessesPlatform collects only /proc/<pid>/stat metadata for
// same-UID non-zombie processes without reading exe, cwd, cmdline, or environ
// for unrelated processes.
func snapshotBasicProcessesPlatform() ([]lineageProcessInfo, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	ownUID := uint32(os.Getuid())
	out := make([]lineageProcessInfo, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 1 {
			continue
		}
		procDir := filepath.Join("/proc", entry.Name())
		fi, err := os.Stat(procDir)
		if err != nil {
			continue
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok || st.Uid != ownUID {
			continue
		}
		statBytes, err := os.ReadFile(filepath.Join(procDir, "stat"))
		if err != nil {
			continue
		}
		name, state, ppid, pgid, startToken, ok := parseLinuxProcStat(string(statBytes))
		if !ok || state == "Z" || state == "X" {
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
	return out, nil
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

func snapshotLineageProcessesWithStatus() (lineageSnapshotResult, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return lineageSnapshotResult{incomplete: true}, err
	}
	ownUID := uint32(os.Getuid())
	out := make([]lineageProcessInfo, 0, len(entries))
	incomplete := false
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 1 {
			continue
		}
		procDir := filepath.Join("/proc", entry.Name())
		fi, err := os.Stat(procDir)
		if err != nil {
			if !IsProcessGoneErr(err) {
				incomplete = true
			}
			continue
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok {
			incomplete = true
			continue
		}
		if st.Uid != ownUID {
			continue
		}
		statBytes, err := os.ReadFile(filepath.Join(procDir, "stat"))
		if err != nil {
			if !IsProcessGoneErr(err) {
				incomplete = true
			}
			continue
		}
		name, state, ppid, pgid, startToken, ok := parseLinuxProcStat(string(statBytes))
		if !ok {
			incomplete = true
			continue
		}
		if state == "Z" || state == "X" {
			continue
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
		out = append(out, info)
	}
	return lineageSnapshotResult{processes: out, incomplete: incomplete}, nil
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
