package telemetry

import "sync"

// HostMemorySnapshot is a lightweight, zero-fork point-in-time snapshot of
// host memory pressure, swap usage, and RAM capacity/availability.
type HostMemorySnapshot struct {
	// Pressure carries an authoritative native OS kernel pressure signal
	// ("normal", "warning", "critical") when NativePressure is true, or "" when
	// the platform does not expose a native kernel pressure level (so policy
	// evaluators derive pressure strictly from configured RAM/swap thresholds).
	Pressure          string
	SwapUsedBytes     int64
	RAMTotalBytes     int64
	RAMAvailableBytes int64
	HasPressure       bool
	NativePressure    bool
	HasSwap           bool
	HasRAMTotal       bool
	HasRAMAvailable   bool
}

var (
	cachedHostRAMOnce  sync.Once
	cachedHostRAMBytes int64
)

// HostPhysicalRAMBytes returns the host's total physical memory in bytes using
// zero-fork OS primitives, cached after the first successful lookup. Returns 0
// when unavailable.
func HostPhysicalRAMBytes() int64 {
	cachedHostRAMOnce.Do(func() {
		cachedHostRAMBytes = readHostPhysicalRAMBytes()
	})
	return cachedHostRAMBytes
}

// SampleHostMemoryFast reads current host memory pressure, swap usage, and
// total/available RAM using zero-fork OS calls suitable for periodic heartbeat
// intervals.
func SampleHostMemoryFast() HostMemorySnapshot {
	return sampleHostMemoryFastPlatform()
}
