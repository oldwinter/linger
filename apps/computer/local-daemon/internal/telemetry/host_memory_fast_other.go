//go:build !darwin && !linux && !windows

package telemetry

func readHostPhysicalRAMBytes() int64 {
	return 0
}

func sampleHostMemoryFastPlatform() HostMemorySnapshot {
	return HostMemorySnapshot{}
}
