//go:build darwin

package localmodels

import (
	"context"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	darwinUnifiedMemOnce  sync.Once
	darwinUnifiedMemTotal uint64
	darwinMetalWorkingSet uint64
)

func detectHostUnifiedMemory() (totalBytes, metalWorkingSetBytes uint64) {
	darwinUnifiedMemOnce.Do(func() {
		if raw, ok := runLocalHostProbe(500*time.Millisecond, "/usr/sbin/sysctl", "-n", "hw.memsize"); ok {
			if n, err := strconv.ParseUint(strings.TrimSpace(raw), 10, 64); err == nil {
				darwinUnifiedMemTotal = n
			}
		}
		if rawLimit, ok := runLocalHostProbe(500*time.Millisecond, "/usr/sbin/sysctl", "-n", "iogpu.wired_limit_mb"); ok {
			if mb, err := strconv.ParseUint(strings.TrimSpace(rawLimit), 10, 64); err == nil && mb > 0 {
				darwinMetalWorkingSet = mb << 20
			}
		}
		if darwinMetalWorkingSet == 0 {
			if rawWS, ok := runLocalHostProbe(2*time.Second, "/usr/bin/osascript", "-l", "JavaScript", "-e",
				`ObjC.import("Metal"); const d = $.MTLCreateSystemDefaultDevice(); d ? String(d.recommendedMaxWorkingSetSize) : ""`); ok {
				if ws, err := strconv.ParseUint(strings.TrimSpace(rawWS), 10, 64); err == nil && ws > 0 {
					darwinMetalWorkingSet = ws
				}
			}
		}
	})
	return darwinUnifiedMemTotal, darwinMetalWorkingSet
}

func runLocalHostProbe(timeout time.Duration, name string, args ...string) (string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	if err != nil {
		return "", false
	}
	return string(out), true
}
