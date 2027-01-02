//go:build darwin

package telemetry

import "math"

func readHostPhysicalRAMBytes() int64 {
	if mem, ok := darwinSysctlUint64("hw.memsize"); ok && mem > 0 && mem <= math.MaxInt64 {
		return int64(mem)
	}
	return 0
}

func sampleHostMemoryFastPlatform() HostMemorySnapshot {
	snap := HostMemorySnapshot{Platform: "darwin"}

	if total := HostPhysicalRAMBytes(); total > 0 {
		snap.RAMTotalBytes = total
		snap.HasRAMTotal = true
	}
	if pressure, ok := darwinSysctlMemoryPressure(); ok {
		snap.Pressure = pressure
		snap.HasPressure = true
		snap.NativePressure = true
	}
	if used, _, ok := darwinSysctlSwapUsage(); ok && used <= math.MaxInt64 {
		snap.SwapUsedBytes = int64(used)
		snap.HasSwap = true
	}
	if avail, ok := darwinFastAvailableRAMBytes(snap.RAMTotalBytes); ok {
		snap.RAMAvailableBytes = avail
		snap.HasRAMAvailable = true
	}
	return snap
}

// darwinFastAvailableRAMBytes estimates immediately reclaimable + free RAM via
// zero-fork vm.page_*_count sysctls (free + speculative + purgeable +
// pageable external file-backed pages), falling back to kern.memorystatus_level.
func darwinFastAvailableRAMBytes(totalBytes int64) (int64, bool) {
	pageSize, okPS := darwinSysctlUint64("vm.pagesize")
	if !okPS || pageSize == 0 {
		pageSize, okPS = darwinSysctlUint64("hw.pagesize")
	}
	if okPS && pageSize > 0 {
		freePages, okFree := darwinSysctlUint64("vm.page_free_count")
		if okFree {
			specPages, _ := darwinSysctlUint64("vm.page_speculative_count")
			purgePages, _ := darwinSysctlUint64("vm.page_purgeable_count")
			extPages, _ := darwinSysctlUint64("vm.page_pageable_external_count")
			availPages := freePages + specPages + purgePages + extPages
			avail := availPages * pageSize
			if totalBytes > 0 && avail > uint64(totalBytes) {
				avail = uint64(totalBytes)
			}
			if avail <= math.MaxInt64 {
				return int64(avail), true
			}
		}
	}
	if totalBytes > 0 {
		if pct, ok := darwinSysctlUint64("kern.memorystatus_level"); ok && pct <= 100 {
			return (totalBytes * int64(pct)) / 100, true
		}
	}
	return 0, false
}
