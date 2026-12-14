//go:build windows

package telemetry

import (
	"math"
	"unsafe"
)

func readHostPhysicalRAMBytes() int64 {
	var mem memoryStatusEx
	mem.Length = uint32(unsafe.Sizeof(mem))
	if r1, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&mem))); r1 != 0 && mem.TotalPhys > 0 && mem.TotalPhys <= math.MaxInt64 { //nolint:gosec // Win32 GlobalMemoryStatusEx fills a fixed-size MEMORYSTATUSEX struct
		return int64(mem.TotalPhys)
	}
	return 0
}

func sampleHostMemoryFastPlatform() HostMemorySnapshot {
	var snap HostMemorySnapshot
	var mem memoryStatusEx
	mem.Length = uint32(unsafe.Sizeof(mem))
	r1, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&mem))) //nolint:gosec // Win32 GlobalMemoryStatusEx fills a fixed-size MEMORYSTATUSEX struct
	if r1 != 0 && mem.TotalPhys > 0 {
		if mem.TotalPhys <= math.MaxInt64 {
			snap.RAMTotalBytes = int64(mem.TotalPhys)
			snap.HasRAMTotal = true
		}
		avail := min(mem.AvailPhys, mem.TotalPhys)
		if avail <= math.MaxInt64 {
			snap.RAMAvailableBytes = int64(avail)
			snap.HasRAMAvailable = true
		}
		switch {
		case mem.MemoryLoad >= 92:
			snap.Pressure = "critical"
		case mem.MemoryLoad >= 80:
			snap.Pressure = "warning"
		default:
			snap.Pressure = "normal"
		}
		snap.HasPressure = true
	}
	if swapUsed, _, ok := sampleWindowsPagefile(); ok && swapUsed <= math.MaxInt64 {
		snap.SwapUsedBytes = int64(swapUsed)
		snap.HasSwap = true
	}
	return snap
}
