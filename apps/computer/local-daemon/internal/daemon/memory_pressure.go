package daemon

import (
	hosttelemetry "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
)

const (
	hostSwapWarningBytes  int64 = 4 << 30
	hostSwapCriticalBytes int64 = 8 << 30
)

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
	snap := sampler()
	effectivePressure = "normal"
	if snap.HasPressure && (snap.Pressure == "normal" || snap.Pressure == "warning" || snap.Pressure == "critical") {
		pressure = snap.Pressure
		effectivePressure = snap.Pressure
	}
	if snap.HasSwap && snap.SwapUsedBytes >= 0 {
		v := uint64(snap.SwapUsedBytes)
		swapUsed = &v
		if snap.SwapUsedBytes >= hostSwapCriticalBytes {
			effectivePressure = "critical"
		} else if snap.SwapUsedBytes >= hostSwapWarningBytes && effectivePressure == "normal" {
			effectivePressure = "warning"
		}
	}
	if snap.HasRAMTotal && snap.RAMTotalBytes >= 0 {
		v := uint64(snap.RAMTotalBytes)
		ramTotal = &v
	}
	if snap.HasRAMAvailable && snap.RAMAvailableBytes >= 0 {
		v := uint64(snap.RAMAvailableBytes)
		ramAvail = &v
		if snap.HasRAMTotal && snap.RAMTotalBytes > 0 {
			availPct := float64(snap.RAMAvailableBytes) / float64(snap.RAMTotalBytes) * 100
			if availPct < 8 {
				effectivePressure = "critical"
			} else if availPct < 15 && effectivePressure == "normal" {
				effectivePressure = "warning"
			}
		}
	}
	return pressure, swapUsed, ramTotal, ramAvail, effectivePressure
}
