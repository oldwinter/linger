package telemetry

import (
	"math"
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	// DefaultHistoryCapacity retains 5 minutes of rolling telemetry at ~2s intervals.
	DefaultHistoryCapacity = 150
	// DefaultHistoryMinInterval prevents rapid coalesced polls from exhausting
	// the 5-minute circular buffer prematurely.
	DefaultHistoryMinInterval = 1500 * time.Millisecond
)

// HistoryRing is a thread-safe fixed-capacity circular buffer of compact numeric
// telemetry samples powering live sparklines.
type HistoryRing struct {
	mu       sync.Mutex
	capacity int
	buf      []wire.SystemTelemetryHistorySample
	start    int
	count    int
}

// NewHistoryRing builds a HistoryRing with capacity (defaulting to DefaultHistoryCapacity).
func NewHistoryRing(capacity int) *HistoryRing {
	if capacity <= 0 {
		capacity = DefaultHistoryCapacity
	}
	return &HistoryRing{
		capacity: capacity,
		buf:      make([]wire.SystemTelemetryHistorySample, capacity),
	}
}

// Push appends one sample, overwriting the oldest entry when full.
func (r *HistoryRing) Push(sample wire.SystemTelemetryHistorySample) {
	if r == nil || r.capacity <= 0 {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.count < r.capacity {
		r.buf[(r.start+r.count)%r.capacity] = cloneHistorySample(sample)
		r.count++
		return
	}
	r.buf[r.start] = cloneHistorySample(sample)
	r.start = (r.start + 1) % r.capacity
}

// Snapshot returns a chronological copy of all retained history samples.
func (r *HistoryRing) Snapshot() []wire.SystemTelemetryHistorySample {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.count == 0 {
		return []wire.SystemTelemetryHistorySample{}
	}
	out := make([]wire.SystemTelemetryHistorySample, r.count)
	for i := range r.count {
		out[i] = cloneHistorySample(r.buf[(r.start+i)%r.capacity])
	}
	return out
}

// Len returns the number of retained samples.
func (r *HistoryRing) Len() int {
	if r == nil {
		return 0
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.count
}

// BuildHistorySample extracts one compact numeric tick from a full snapshot.
func BuildHistorySample(
	now time.Time,
	hw wire.SystemTelemetryHardware,
	inf wire.SystemTelemetryInference,
) wire.SystemTelemetryHistorySample {
	tsMs := uint64(max(now.UnixMilli(), 0))
	var memPct float64
	if hw.Memory.TotalBytes > 0 {
		memPct = round1(clampFloat((float64(hw.Memory.UsedBytes)/float64(hw.Memory.TotalBytes))*100, 0, 100))
	}
	var swapUsed *uint64
	if hw.Memory.SwapUsedBytes != nil {
		v := *hw.Memory.SwapUsedBytes
		swapUsed = &v
	}
	var ttft *float64
	if inf.TtftLiveMs != nil && !math.IsNaN(*inf.TtftLiveMs) && !math.IsInf(*inf.TtftLiveMs, 0) && *inf.TtftLiveMs >= 0 {
		v := round1(*inf.TtftLiveMs)
		ttft = &v
	}
	var gpuUtil *float64
	if hw.Gpu.UtilPct != nil && !math.IsNaN(*hw.Gpu.UtilPct) && !math.IsInf(*hw.Gpu.UtilPct, 0) {
		v := round1(clampFloat(*hw.Gpu.UtilPct, 0, 100))
		gpuUtil = &v
	}
	var powerW *float64
	if hw.Power.PackageW != nil && !math.IsNaN(*hw.Power.PackageW) && !math.IsInf(*hw.Power.PackageW, 0) && *hw.Power.PackageW >= 0 {
		v := round1(*hw.Power.PackageW)
		powerW = &v
	} else if hw.Power.GpuW != nil && !math.IsNaN(*hw.Power.GpuW) && !math.IsInf(*hw.Power.GpuW, 0) && *hw.Power.GpuW >= 0 {
		v := round1(*hw.Power.GpuW)
		powerW = &v
	}
	var tempC *float64
	if hw.Thermal.GpuTempC != nil && !math.IsNaN(*hw.Thermal.GpuTempC) && !math.IsInf(*hw.Thermal.GpuTempC, 0) {
		v := round1(*hw.Thermal.GpuTempC)
		tempC = &v
	} else if hw.Thermal.SocTempC != nil && !math.IsNaN(*hw.Thermal.SocTempC) && !math.IsInf(*hw.Thermal.SocTempC, 0) {
		v := round1(*hw.Thermal.SocTempC)
		tempC = &v
	}

	return wire.SystemTelemetryHistorySample{
		TimestampMs:   tsMs,
		DecodeTokS:    round1(max(inf.DecodeTokS, 0)),
		PrefillTokS:   round1(max(inf.PrefillTokS, 0)),
		TtftMs:        ttft,
		MemoryUsedPct: memPct,
		SwapUsedBytes: swapUsed,
		GpuUtilPct:    gpuUtil,
		SystemPowerW:  powerW,
		GpuTempC:      tempC,
		ActiveSlots:   inf.ActiveSlots,
	}
}

func cloneHistorySample(s wire.SystemTelemetryHistorySample) wire.SystemTelemetryHistorySample {
	return wire.SystemTelemetryHistorySample{
		TimestampMs:   s.TimestampMs,
		DecodeTokS:    s.DecodeTokS,
		PrefillTokS:   s.PrefillTokS,
		TtftMs:        cloneFloatPtr(s.TtftMs),
		MemoryUsedPct: s.MemoryUsedPct,
		SwapUsedBytes: cloneUint64Ptr(s.SwapUsedBytes),
		GpuUtilPct:    cloneFloatPtr(s.GpuUtilPct),
		SystemPowerW:  cloneFloatPtr(s.SystemPowerW),
		GpuTempC:      cloneFloatPtr(s.GpuTempC),
		ActiveSlots:   s.ActiveSlots,
	}
}

func cloneUint64Ptr(v *uint64) *uint64 {
	if v == nil {
		return nil
	}
	copied := *v
	return &copied
}
