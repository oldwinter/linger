package telemetry

import (
	"math"
	"strings"
	"sync"
)

// WindowsPagefileRAMGateHeadroomPct is the margin above RAMWarningAvailPct
// below which Windows pagefile.sys TotalInUse is treated as active memory
// pressure. With the default 15% warning threshold this yields 20% available
// physical RAM (aligned with Windows MemoryLoad >= 80%). Above this headroom,
// retained historical pagefile allocations do not escalate memory pressure.
const WindowsPagefileRAMGateHeadroomPct = 5.0

// HostMemorySnapshot is a lightweight, zero-fork point-in-time snapshot of
// host memory pressure, swap usage, and RAM capacity/availability.
type HostMemorySnapshot struct {
	// Platform identifies the host OS ("darwin", "linux", "windows") that
	// produced this snapshot. Evaluators use this to distinguish sticky
	// Windows pagefile backing occupancy from active Unix swap usage.
	Platform string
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

// HostMemoryPressureThresholds defines the swap and available-RAM thresholds
// used to classify a HostMemorySnapshot into "normal", "warning", or "critical".
type HostMemoryPressureThresholds struct {
	SwapWarningBytes    int64
	SwapCriticalBytes   int64
	RAMWarningAvailPct  float64
	RAMCriticalAvailPct float64
}

// IsWindowsHostPlatform reports whether platform identifies Windows (both Go
// runtime.GOOS "windows" and runner.hello wire "win32").
func IsWindowsHostPlatform(platform string) bool {
	switch strings.ToLower(strings.TrimSpace(platform)) {
	case "windows", "win32":
		return true
	default:
		return false
	}
}

// WindowsSwapPressureRAMGateAvailPct returns the available physical RAM
// percentage threshold below which Windows pagefile usage may escalate memory
// pressure. Matches the warning-exit RAM boundary (ramWarn + 5%, clamped to
// [1, 99]; 20% for the default 15% warning threshold).
func WindowsSwapPressureRAMGateAvailPct(ramWarningAvailPct float64) float64 {
	if math.IsNaN(ramWarningAvailPct) || math.IsInf(ramWarningAvailPct, 0) || ramWarningAvailPct < 1 {
		ramWarningAvailPct = 15
	}
	return min(99.0, ramWarningAvailPct+WindowsPagefileRAMGateHeadroomPct)
}

// EvaluateHostMemoryPressure classifies a HostMemorySnapshot into "normal",
// "warning", or "critical" using native kernel pressure (when authoritative),
// physical RAM availability, and swap/pagefile usage.
//
// On Windows, SYSTEM_PAGEFILE_INFORMATION.TotalInUse reflects historical/lazy
// pagefile backing allocations that persist long after physical RAM is freed.
// Swap-driven escalation is therefore gated on Windows so pagefile usage only
// escalates pressure while physical RAM headroom is tight
// (available RAM < WindowsSwapPressureRAMGateAvailPct). Raw SwapUsedBytes is
// unaffected and remains available for observability and UI display.
func EvaluateHostMemoryPressure(snap HostMemorySnapshot, thresholds HostMemoryPressureThresholds) string {
	pressure := "normal"
	if snap.HasPressure && snap.NativePressure {
		switch snap.Pressure {
		case "normal", "warning", "critical":
			pressure = snap.Pressure
		}
	}

	hasAvailPct := false
	availPct := 0.0
	if snap.HasRAMTotal && snap.HasRAMAvailable && snap.RAMTotalBytes > 0 && snap.RAMAvailableBytes >= 0 {
		hasAvailPct = true
		availPct = float64(snap.RAMAvailableBytes) / float64(snap.RAMTotalBytes) * 100
		if availPct < 0 {
			availPct = 0
		} else if availPct > 100 {
			availPct = 100
		}
	}

	evaluateSwap := snap.HasSwap && snap.SwapUsedBytes >= 0
	if evaluateSwap && IsWindowsHostPlatform(snap.Platform) && hasAvailPct {
		if availPct >= WindowsSwapPressureRAMGateAvailPct(thresholds.RAMWarningAvailPct) {
			evaluateSwap = false
		}
	}

	if evaluateSwap {
		if snap.SwapUsedBytes >= thresholds.SwapCriticalBytes {
			pressure = "critical"
		} else if snap.SwapUsedBytes >= thresholds.SwapWarningBytes && pressure == "normal" {
			pressure = "warning"
		}
	}

	if hasAvailPct {
		if availPct < thresholds.RAMCriticalAvailPct {
			pressure = "critical"
		} else if availPct < thresholds.RAMWarningAvailPct && pressure == "normal" {
			pressure = "warning"
		}
	}
	return pressure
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
