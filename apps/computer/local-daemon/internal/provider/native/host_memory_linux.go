//go:build linux

package native

import "golang.org/x/sys/unix"

func sysinfoUint64[T ~uint32 | ~uint64](v T) uint64 {
	return uint64(v)
}

func hostTotalMemoryBytes() uint64 {
	var info unix.Sysinfo_t
	if err := unix.Sysinfo(&info); err != nil {
		return 0
	}
	unit := sysinfoUint64(info.Unit)
	if unit == 0 {
		unit = 1
	}
	return sysinfoUint64(info.Totalram) * unit
}
