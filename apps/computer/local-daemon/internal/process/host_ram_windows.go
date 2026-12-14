//go:build windows

package process

import (
	"math"
	"unsafe"

	"golang.org/x/sys/windows"
)

type winMemoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys            uint64
	AvailPhys            uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

var procHostRAMGlobalMemoryStatusEx = windows.NewLazySystemDLL("kernel32.dll").NewProc("GlobalMemoryStatusEx")

func readHostPhysicalRAMBytes() int64 {
	var mem winMemoryStatusEx
	mem.Length = uint32(unsafe.Sizeof(mem))
	if r1, _, _ := procHostRAMGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&mem))); r1 != 0 && mem.TotalPhys > 0 && mem.TotalPhys <= math.MaxInt64 { //nolint:gosec // Win32 GlobalMemoryStatusEx fills a fixed-size MEMORYSTATUSEX struct
		return int64(mem.TotalPhys)
	}
	return 0
}
