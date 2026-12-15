package daemon

import (
	"sync/atomic"

	hosttelemetry "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
)

const (
	hostSwapWarningBytes  int64 = 4 << 30
	hostSwapCriticalBytes int64 = 8 << 30
)

// MemoryPressurePolicy controls how host memory pressure escalation and
// backpressure staggering are evaluated on each heartbeat sample.
type MemoryPressurePolicy struct {
	StaggerEnabled      bool
	SwapWarningBytes    int64
	SwapCriticalBytes   int64
	RAMWarningAvailPct  float64
	RAMCriticalAvailPct float64
}

// DefaultMemoryPressurePolicy returns the baseline Phase 1 pressure thresholds.
func DefaultMemoryPressurePolicy() MemoryPressurePolicy {
	return MemoryPressurePolicy{
		StaggerEnabled:      true,
		SwapWarningBytes:    hostSwapWarningBytes,
		SwapCriticalBytes:   hostSwapCriticalBytes,
		RAMWarningAvailPct:  15,
		RAMCriticalAvailPct: 8,
	}
}

var globalMemoryPressurePolicy atomic.Pointer[MemoryPressurePolicy]

// SetMemoryPressurePolicy updates the live memory pressure evaluation thresholds.
func SetMemoryPressurePolicy(policy MemoryPressurePolicy) {
	if policy.SwapWarningBytes <= 0 {
		policy.SwapWarningBytes = hostSwapWarningBytes
	}
	if policy.SwapCriticalBytes <= policy.SwapWarningBytes {
		policy.SwapCriticalBytes = policy.SwapWarningBytes + (1 << 30)
	}
	if policy.RAMWarningAvailPct <= 0 || policy.RAMWarningAvailPct > 80 {
		policy.RAMWarningAvailPct = 15
	}
	if policy.RAMCriticalAvailPct <= 0 || policy.RAMCriticalAvailPct >= policy.RAMWarningAvailPct {
		policy.RAMCriticalAvailPct = min(8, policy.RAMWarningAvailPct-1)
	}
	copied := policy
	globalMemoryPressurePolicy.Store(&copied)
}

// CurrentMemoryPressurePolicy returns the active memory pressure thresholds.
func CurrentMemoryPressurePolicy() MemoryPressurePolicy {
	if ptr := globalMemoryPressurePolicy.Load(); ptr != nil {
		return *ptr
	}
	return DefaultMemoryPressurePolicy()
}

// CurrentHostMemoryPressure returns the latest sampled host memory pressure
// level ("normal", "warning", or "critical"), sampling once on cold start
// before the first heartbeat has run.
func (d *Daemon) CurrentHostMemoryPressure() string {
	if d == nil {
		return "normal"
	}
	if v, ok := d.lastHostMemoryPressure.Load().(string); ok && v != "" {
		return v
	}
	_, _, _, _, effectivePressure := d.sampleHostMemorySnapshot()
	d.lastHostMemoryPressure.Store(effectivePressure)
	return effectivePressure
}

func (d *Daemon) sampleHostMemorySnapshot() (pressure string, swapUsed, ramTotal, ramAvail *uint64, effectivePressure string) {
	sampler := d.sampleHostMemory
	if sampler == nil {
		sampler = hosttelemetry.SampleHostMemoryFast
	}
	policy := CurrentMemoryPressurePolicy()
	snap := sampler()
	effectivePressure = "normal"
	if snap.HasPressure && (snap.Pressure == "normal" || snap.Pressure == "warning" || snap.Pressure == "critical") {
		pressure = snap.Pressure
		if policy.StaggerEnabled {
			effectivePressure = snap.Pressure
		}
	}
	if snap.HasSwap && snap.SwapUsedBytes >= 0 {
		v := uint64(snap.SwapUsedBytes)
		swapUsed = &v
		if policy.StaggerEnabled {
			if snap.SwapUsedBytes >= policy.SwapCriticalBytes {
				effectivePressure = "critical"
			} else if snap.SwapUsedBytes >= policy.SwapWarningBytes && effectivePressure == "normal" {
				effectivePressure = "warning"
			}
		}
	}
	if snap.HasRAMTotal && snap.RAMTotalBytes >= 0 {
		v := uint64(snap.RAMTotalBytes)
		ramTotal = &v
	}
	if snap.HasRAMAvailable && snap.RAMAvailableBytes >= 0 {
		v := uint64(snap.RAMAvailableBytes)
		ramAvail = &v
		if policy.StaggerEnabled && snap.HasRAMTotal && snap.RAMTotalBytes > 0 {
			availPct := float64(snap.RAMAvailableBytes) / float64(snap.RAMTotalBytes) * 100
			if availPct < policy.RAMCriticalAvailPct {
				effectivePressure = "critical"
			} else if availPct < policy.RAMWarningAvailPct && effectivePressure == "normal" {
				effectivePressure = "warning"
			}
		}
	}
	return pressure, swapUsed, ramTotal, ramAvail, effectivePressure
}
