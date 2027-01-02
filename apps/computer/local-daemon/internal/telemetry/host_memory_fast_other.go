//go:build !darwin && !linux && !windows

package telemetry

import "runtime"

func readHostPhysicalRAMBytes() int64 {
	return 0
}

func sampleHostMemoryFastPlatform() HostMemorySnapshot {
	return HostMemorySnapshot{Platform: runtime.GOOS}
}
