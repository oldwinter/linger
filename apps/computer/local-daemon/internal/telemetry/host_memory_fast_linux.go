//go:build linux

package telemetry

import (
	"math"
	"os"
)

func readHostPhysicalRAMBytes() int64 {
	raw, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0
	}
	info, ok := ParseProcMeminfo(string(raw))
	if !ok || info.MemTotal == 0 || info.MemTotal > math.MaxInt64 {
		return 0
	}
	return int64(info.MemTotal)
}

func sampleHostMemoryFastPlatform() HostMemorySnapshot {
	snap := HostMemorySnapshot{Platform: "linux"}
	raw, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return snap
	}
	info, ok := ParseProcMeminfo(string(raw))
	if !ok || info.MemTotal == 0 {
		return snap
	}
	if info.MemTotal <= math.MaxInt64 {
		snap.RAMTotalBytes = int64(info.MemTotal)
		snap.HasRAMTotal = true
	}
	avail := info.MemAvailable
	if avail == 0 {
		avail = info.MemFree + info.Buffers + info.Cached
	}
	if avail > info.MemTotal {
		avail = info.MemTotal
	}
	if avail <= math.MaxInt64 {
		snap.RAMAvailableBytes = int64(avail)
		snap.HasRAMAvailable = true
	}
	if info.SwapTotal >= info.SwapFree {
		swapUsed := info.SwapTotal - info.SwapFree
		if swapUsed <= math.MaxInt64 {
			snap.SwapUsedBytes = int64(swapUsed)
			snap.HasSwap = true
		}
	}
	// Linux /proc/meminfo provides raw RAM and swap counters without a native
	// kernel pressure level. Do not synthesize a hardcoded ratio pressure here:
	// policy evaluators compute pressure from user-configured RAM/swap thresholds.
	return snap
}
