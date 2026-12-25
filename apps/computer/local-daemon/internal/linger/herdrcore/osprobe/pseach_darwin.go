//go:build darwin

package osprobe

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

const (
	darwinProcCacheTTL     = 5 * time.Minute
	darwinProcCacheMaxSize = 512
	maxDarwinArgvTokens    = 64
)

type cachedProcEntry struct {
	info       ProcessInfo
	expiresAt  time.Time
	lastAccess time.Time
}

type darwinProcTableCache struct {
	mu      sync.Mutex
	entries map[int32]*cachedProcEntry
}

var globalDarwinProcCache = &darwinProcTableCache{
	entries: make(map[int32]*cachedProcEntry),
}

// InspectProcess returns zero-fork process identity and argv for pid using
// Darwin sysctl kern.proc.pid and kern.procargs2 with a 5-minute TTL cache
// bounded by single-entry LRU eviction.
func InspectProcess(ctx context.Context, pid int32) (ProcessInfo, error) {
	if pid <= 0 {
		return ProcessInfo{}, errors.New("pid must be positive")
	}
	if err := ctx.Err(); err != nil {
		return ProcessInfo{}, err
	}
	now := time.Now()
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", int(pid))
	if err != nil {
		globalDarwinProcCache.delete(pid)
		return ProcessInfo{}, err
	}
	startTime := time.Unix(kp.Proc.P_starttime.Sec, int64(kp.Proc.P_starttime.Usec)*1000)

	if cached, ok := globalDarwinProcCache.get(pid, startTime, now); ok {
		return cached, nil
	}

	info := ProcessInfo{
		PID:       pid,
		PPID:      kp.Eproc.Ppid,
		UID:       kp.Eproc.Ucred.Uid,
		Comm:      cStringInt8(kp.Proc.P_comm[:]),
		StartTime: startTime,
	}
	if rawArgs, err := unix.SysctlRaw("kern.procargs2", int(pid)); err == nil {
		info.Argv = parseDarwinProcArgs2(rawArgs)
	}
	globalDarwinProcCache.put(info, now)
	return info, nil
}

// ListProcesses enumerates live processes via sysctl kern.proc.all without
// forking ps or pgrep, populating argv lazily for matching processes or via
// the 5-minute TTL cache.
func ListProcesses(ctx context.Context, includeArgv bool) ([]ProcessInfo, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	procs, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, err
	}
	now := time.Now()
	livePIDs := make(map[int32]struct{}, len(procs))
	out := make([]ProcessInfo, 0, len(procs))
	for i := range procs {
		if ctx.Err() != nil {
			return out, ctx.Err()
		}
		kp := &procs[i]
		pid := kp.Proc.P_pid
		if pid <= 0 {
			continue
		}
		livePIDs[pid] = struct{}{}
		startTime := time.Unix(kp.Proc.P_starttime.Sec, int64(kp.Proc.P_starttime.Usec)*1000)
		if includeArgv {
			if cached, ok := globalDarwinProcCache.get(pid, startTime, now); ok {
				out = append(out, cached)
				continue
			}
		}
		info := ProcessInfo{
			PID:       pid,
			PPID:      kp.Eproc.Ppid,
			UID:       kp.Eproc.Ucred.Uid,
			Comm:      cStringInt8(kp.Proc.P_comm[:]),
			StartTime: startTime,
		}
		if includeArgv {
			if rawArgs, argErr := unix.SysctlRaw("kern.procargs2", int(pid)); argErr == nil {
				info.Argv = parseDarwinProcArgs2(rawArgs)
			}
			globalDarwinProcCache.put(info, now)
		}
		out = append(out, info)
	}
	globalDarwinProcCache.prune(livePIDs)
	return out, nil
}

func (c *darwinProcTableCache) get(pid int32, startTime time.Time, now time.Time) (ProcessInfo, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[pid]
	if !ok {
		return ProcessInfo{}, false
	}
	if !entry.info.StartTime.Equal(startTime) || !now.Before(entry.expiresAt) {
		delete(c.entries, pid)
		return ProcessInfo{}, false
	}
	entry.lastAccess = now
	return cloneProcessInfo(entry.info), true
}

func (c *darwinProcTableCache) put(info ProcessInfo, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.entries[info.PID]; !exists && len(c.entries) >= darwinProcCacheMaxSize {
		var oldestPID int32
		var oldestAccess time.Time
		first := true
		for pid, entry := range c.entries {
			if first || entry.lastAccess.Before(oldestAccess) {
				oldestPID = pid
				oldestAccess = entry.lastAccess
				first = false
			}
		}
		if !first {
			delete(c.entries, oldestPID)
		}
	}
	c.entries[info.PID] = &cachedProcEntry{
		info:       cloneProcessInfo(info),
		expiresAt:  now.Add(darwinProcCacheTTL),
		lastAccess: now,
	}
}

func (c *darwinProcTableCache) delete(pid int32) {
	c.mu.Lock()
	delete(c.entries, pid)
	c.mu.Unlock()
}

func (c *darwinProcTableCache) prune(live map[int32]struct{}) {
	c.mu.Lock()
	for pid := range c.entries {
		if _, alive := live[pid]; !alive {
			delete(c.entries, pid)
		}
	}
	c.mu.Unlock()
}

func cloneProcessInfo(info ProcessInfo) ProcessInfo {
	if len(info.Argv) == 0 {
		return info
	}
	cp := info
	cp.Argv = append([]string(nil), info.Argv...)
	return cp
}

// parseDarwinProcArgs2 decodes XNU's KERN_PROCARGS2 layout:
//
//	int32 argc | exec_path \0+ | argv[0] \0 argv[1] \0 ... argv[argc-1] \0 | envp...
func parseDarwinProcArgs2(raw []byte) []string {
	if len(raw) < 4 {
		return nil
	}
	argc := int(binary.LittleEndian.Uint32(raw[:4]))
	if argc <= 0 {
		return nil
	}
	if argc > maxDarwinArgvTokens {
		argc = maxDarwinArgvTokens
	}
	rest := raw[4:]
	// Skip exec_path up to first NUL.
	nul := bytes.IndexByte(rest, 0)
	if nul < 0 {
		return nil
	}
	rest = rest[nul+1:]
	// Skip padding NULs between exec_path and argv[0].
	for len(rest) > 0 && rest[0] == 0 {
		rest = rest[1:]
	}
	argv := make([]string, 0, argc)
	for len(argv) < argc && len(rest) > 0 {
		end := bytes.IndexByte(rest, 0)
		if end < 0 {
			argv = append(argv, string(rest))
			break
		}
		argv = append(argv, string(rest[:end]))
		rest = rest[end+1:]
	}
	return argv
}

func cStringInt8[T ~byte | ~int8](buf []T) string {
	out := make([]byte, 0, len(buf))
	for _, b := range buf {
		if b == 0 {
			break
		}
		out = append(out, byte(b))
	}
	return string(out)
}
