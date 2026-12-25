//go:build linux

package osprobe

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const maxLinuxArgvTokens = 64

// InspectProcess reads /proc/<pid>/cmdline and /proc/<pid>/stat directly on
// Linux without forking ps or pgrep.
func InspectProcess(ctx context.Context, pid int32) (ProcessInfo, error) {
	if pid <= 0 {
		return ProcessInfo{}, errors.New("pid must be positive")
	}
	if err := ctx.Err(); err != nil {
		return ProcessInfo{}, err
	}
	procDir := filepath.Join("/proc", strconv.Itoa(int(pid)))
	statInfo, err := os.Stat(procDir)
	if err != nil {
		return ProcessInfo{}, err
	}
	info := ProcessInfo{
		PID:       pid,
		StartTime: statInfo.ModTime(),
	}
	if statBytes, err := os.ReadFile(filepath.Join(procDir, "stat")); err == nil {
		info.Comm, info.PPID = parseLinuxProcStat(statBytes)
	}
	if cmdBytes, err := os.ReadFile(filepath.Join(procDir, "cmdline")); err == nil {
		info.Argv = parseLinuxCmdline(cmdBytes)
	}
	return info, nil
}

// ListProcesses enumerates numeric PID directories in /proc directly without
// forking ps or pgrep.
func ListProcesses(ctx context.Context, includeArgv bool) ([]ProcessInfo, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	out := make([]ProcessInfo, 0, 128)
	for _, entry := range entries {
		if ctx.Err() != nil {
			return out, ctx.Err()
		}
		if !entry.IsDir() {
			continue
		}
		pidVal, err := strconv.ParseInt(entry.Name(), 10, 32)
		if err != nil || pidVal <= 0 {
			continue
		}
		pid := int32(pidVal)
		procDir := filepath.Join("/proc", entry.Name())
		info := ProcessInfo{PID: pid}
		if statInfo, err := os.Stat(procDir); err == nil {
			info.StartTime = statInfo.ModTime()
		} else {
			continue
		}
		if statBytes, err := os.ReadFile(filepath.Join(procDir, "stat")); err == nil {
			info.Comm, info.PPID = parseLinuxProcStat(statBytes)
		}
		if includeArgv {
			if cmdBytes, err := os.ReadFile(filepath.Join(procDir, "cmdline")); err == nil {
				info.Argv = parseLinuxCmdline(cmdBytes)
			}
		}
		out = append(out, info)
	}
	return out, nil
}

func parseLinuxProcStat(raw []byte) (comm string, ppid int32) {
	openIdx := bytes.IndexByte(raw, '(')
	closeIdx := bytes.LastIndexByte(raw, ')')
	if openIdx < 0 || closeIdx <= openIdx || closeIdx+2 >= len(raw) {
		return "", 0
	}
	comm = string(raw[openIdx+1 : closeIdx])
	fields := strings.Fields(string(raw[closeIdx+2:]))
	if len(fields) >= 2 {
		if parsed, err := strconv.ParseInt(fields[1], 10, 32); err == nil {
			ppid = int32(parsed)
		}
	}
	return comm, ppid
}

func parseLinuxCmdline(raw []byte) []string {
	raw = bytes.TrimRight(raw, "\x00")
	if len(raw) == 0 {
		return nil
	}
	parts := bytes.Split(raw, []byte{0})
	limit := min(len(parts), maxLinuxArgvTokens)
	argv := make([]string, 0, limit)
	for i := range limit {
		argv = append(argv, string(parts[i]))
	}
	return argv
}
