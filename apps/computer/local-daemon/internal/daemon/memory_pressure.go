package daemon

import (
	"math"
	"sync/atomic"

	hosttelemetry "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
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

// DefaultMemoryPressurePolicy returns the baseline pressure thresholds.
// Staggering defaults to off so memory pressure triggers alerts, idle resident
// recycling, and prewarm skipping without queueing conversations.
func DefaultMemoryPressurePolicy() MemoryPressurePolicy {
	return MemoryPressurePolicy{
		StaggerEnabled:      false,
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

// ToWire builds the backward-compatible runner.heartbeat policy object with
// consistent enter and exit hysteresis thresholds. For default inputs
// (4 GiB / 8 GiB swap, 15% / 8% RAM) this matches the Phase 1 constants
// (3 GiB / 6 GiB swap exit, 20% / 12% RAM exit).
func (p MemoryPressurePolicy) ToWire() *wire.HostMemoryPressurePolicy {
	warnSwap := max(p.SwapWarningBytes, 0)
	critSwap := max(p.SwapCriticalBytes, warnSwap+1)
	warnSwapExit := int64(math.Round(float64(warnSwap) * 0.75))
	if warnSwapExit >= warnSwap && warnSwap > 0 {
		warnSwapExit = warnSwap - 1
	}
	critSwapExit := int64(math.Round(float64(critSwap) * 0.75))
	if critSwapExit <= warnSwapExit {
		critSwapExit = warnSwap + (critSwap-warnSwap)/2
	}
	if critSwapExit >= critSwap {
		critSwapExit = critSwap - 1
	}

	ramWarn := p.RAMWarningAvailPct
	if ramWarn < 1 || ramWarn > 98 {
		ramWarn = 15
	}
	ramCrit := p.RAMCriticalAvailPct
	if ramCrit < 1 || ramCrit >= ramWarn {
		ramCrit = max(1, ramWarn-1)
	}
	ramWarnExit := min(99.0, ramWarn+5.0)
	ramCritExit := min(ramWarnExit-0.5, ramCrit+4.0)
	if ramCritExit <= ramCrit {
		ramCritExit = min(ramWarnExit, ramCrit+(ramWarn-ramCrit)/2)
	}

	uWarn := uint64(warnSwap)
	uWarnExit := uint64(max(warnSwapExit, 0))
	uCrit := uint64(critSwap)
	uCritExit := uint64(max(critSwapExit, 0))
	return &wire.HostMemoryPressurePolicy{
		StaggerEnabled:          p.StaggerEnabled,
		SwapWarningBytes:        &uWarn,
		SwapWarningExitBytes:    &uWarnExit,
		SwapCriticalBytes:       &uCrit,
		SwapCriticalExitBytes:   &uCritExit,
		RamWarningAvailPct:      &ramWarn,
		RamWarningExitAvailPct:  &ramWarnExit,
		RamCriticalAvailPct:     &ramCrit,
		RamCriticalExitAvailPct: &ramCritExit,
	}
}

// NotifyHeartbeat wakes the active heartbeat loop (non-blocking) so live
// policy changes reach the Agent Service immediately.
func (d *Daemon) NotifyHeartbeat() {
	if d == nil || d.heartbeatNotify == nil {
		return
	}
	select {
	case d.heartbeatNotify <- struct{}{}:
	default:
	}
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
	// Only authoritative native kernel pressure signals (such as macOS
	// kern.memorystatus_vm_pressure_level) populate the wire pressure field and
	// act as a kernel floor. Ratio-based platforms (Linux/Windows) leave
	// pressure empty so user-configured swap/RAM thresholds govern enter/exit.
	if snap.HasPressure && snap.NativePressure && (snap.Pressure == "normal" || snap.Pressure == "warning" || snap.Pressure == "critical") {
		pressure = snap.Pressure
		effectivePressure = snap.Pressure
	}
	if snap.HasSwap && snap.SwapUsedBytes >= 0 {
		v := uint64(snap.SwapUsedBytes)
		swapUsed = &v
		if snap.SwapUsedBytes >= policy.SwapCriticalBytes {
			effectivePressure = "critical"
		} else if snap.SwapUsedBytes >= policy.SwapWarningBytes && effectivePressure == "normal" {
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
			if availPct < policy.RAMCriticalAvailPct {
				effectivePressure = "critical"
			} else if availPct < policy.RAMWarningAvailPct && effectivePressure == "normal" {
				effectivePressure = "warning"
			}
		}
	}
	return pressure, swapUsed, ramTotal, ramAvail, effectivePressure
}

type heartbeatPayload struct {
	ActiveOperationIDs        []string                       `json:"active_operation_ids"`
	Draining                  *bool                          `json:"draining,omitempty"`
	HostMemoryPressure        string                         `json:"host_memory_pressure,omitempty"`
	HostSwapUsedBytes         *uint64                        `json:"host_swap_used_bytes,omitempty"`
	HostRAMTotalBytes         *uint64                        `json:"host_ram_total_bytes,omitempty"`
	HostRAMAvailableBytes     *uint64                        `json:"host_ram_available_bytes,omitempty"`
	PressurePolicy            *wire.HostMemoryPressurePolicy `json:"host_memory_pressure_policy,omitempty"`
	CLIToolsSupported         *bool                          `json:"cli_tools_supported,omitempty"`
	DshExtensionsSupported    *bool                          `json:"dsh_extensions_supported,omitempty"`
	McpToolsBaselineSupported *bool                          `json:"mcp_tools_baseline_supported,omitempty"`
}

func (d *Daemon) buildHeartbeatPayload() (heartbeatPayload, string) {
	payload := heartbeatPayload{ActiveOperationIDs: d.activeOperationIDs()}
	if d.runnerDraining.Load() {
		draining := d.IsDraining()
		payload.Draining = &draining
	}
	if d.cliTools.Load() {
		payload.CLIToolsSupported = new(true)
	}
	if d.dshExtensions.Load() {
		supported := true
		payload.DshExtensionsSupported = &supported
	}
	if d.mcpToolsBaselineFeature.Load() {
		supported := true
		payload.McpToolsBaselineSupported = &supported
	}
	policy := CurrentMemoryPressurePolicy()
	pressure, swapUsed, ramTotal, ramAvail, effectivePressure := d.sampleHostMemorySnapshot()
	if d.hostMemoryPressurePolicyFeature.Load() {
		// Policy-aware Agent Service: transmit full raw memory metrics together
		// with host_memory_pressure_policy so host-admission evaluates custom
		// thresholds and hysteresis directly.
		payload.HostMemoryPressure = pressure
		payload.HostSwapUsedBytes = swapUsed
		payload.HostRAMTotalBytes = ramTotal
		payload.HostRAMAvailableBytes = ramAvail
		payload.PressurePolicy = policy.ToWire()
	} else if d.hostMemoryPressureFeature.Load() {
		// Legacy Agent Service without host_memory_pressure_policy support:
		// transmit only the stagger-gated pressure tier (and ram_total_bytes)
		// while omitting raw swap_used / ram_available so the old peer's
		// hardcoded 8% RAM / 8 GiB swap rules cannot override custom thresholds
		// or staggerEnabled=false.
		if policy.StaggerEnabled {
			payload.HostMemoryPressure = effectivePressure
		} else {
			payload.HostMemoryPressure = "normal"
		}
		payload.HostRAMTotalBytes = ramTotal
	}
	return payload, effectivePressure
}
