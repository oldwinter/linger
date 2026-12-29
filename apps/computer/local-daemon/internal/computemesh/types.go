// Package computemesh implements Multi-Host Local Compute Mesh peer routing
// and Game-Mode Auto-Yield hysteresis control for the Local Computer Daemon.
package computemesh

import (
	"errors"
	"math"
	"math/bits"
	"strings"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// DiscoverySource identifies how a peer Local Computer endpoint was discovered.
type DiscoverySource string

const (
	// DiscoverySourceMDNS represents a zero-config LAN mDNS peer.
	DiscoverySourceMDNS DiscoverySource = "mdns"
	// DiscoverySourceTailscale represents a mesh VPN Tailscale peer.
	DiscoverySourceTailscale DiscoverySource = "tailscale"
	// DiscoverySourceManual represents an explicitly configured peer endpoint.
	DiscoverySourceManual DiscoverySource = "manual"
	// DiscoverySourceLocal represents the current Local Computer itself.
	DiscoverySourceLocal DiscoverySource = "local"
)

// CircuitState tracks per-peer circuit-breaker state for failover protection.
type CircuitState string

const (
	// CircuitClosed indicates the peer is healthy and accepts routed traffic.
	CircuitClosed CircuitState = "closed"
	// CircuitOpen indicates recent failures tripped the breaker; peer is skipped until cooldown ends.
	CircuitOpen CircuitState = "open"
	// CircuitHalfOpen indicates the breaker cooldown elapsed and one probe request is allowed.
	CircuitHalfOpen CircuitState = "half_open"
)

// YieldState tracks the Game-Mode Auto-Yield finite state machine.
type YieldState string

const (
	// YieldStateDisabled indicates Game-Mode Auto-Yield is turned off by the user.
	YieldStateDisabled YieldState = "disabled"
	// YieldStateNormal indicates no non-LLM GPU pressure is active.
	YieldStateNormal YieldState = "normal"
	// YieldStateYielding indicates local background inference has yielded to foreground GPU work.
	YieldStateYielding YieldState = "yielding"
	// YieldStateCooldown indicates pressure cleared and the controller is waiting before resuming.
	YieldStateCooldown YieldState = "cooldown"
)

// YieldActionKind identifies the structured action emitted by GameModeYieldController.
type YieldActionKind string

const (
	// YieldActionNone indicates no state transition action is required on this tick.
	YieldActionNone YieldActionKind = "none"
	// YieldActionPauseBackgroundModels instructs the Daemon to pause local background model work.
	YieldActionPauseBackgroundModels YieldActionKind = "pause_background_models"
	// YieldActionMigrateToPeer instructs the Daemon to offload active work to an eligible mesh peer.
	YieldActionMigrateToPeer YieldActionKind = "migrate_to_peer"
	// YieldActionResumeAfterCooldown instructs the Daemon to resume local inference after cooldown.
	YieldActionResumeAfterCooldown YieldActionKind = "resume_after_cooldown"
)

var (
	// ErrNoEligiblePeer indicates neither a remote peer nor a local fallback can serve the request.
	ErrNoEligiblePeer = errors.New("no eligible compute mesh peer available")
	// ErrInvalidPeer indicates a peer descriptor is missing required identity or endpoint metadata.
	ErrInvalidPeer = errors.New("invalid compute mesh peer")
)

// PeerEndpoint represents one reachable transport address for a peer Local Computer.
type PeerEndpoint struct {
	Source DiscoverySource `json:"source"`
	URL    string          `json:"url"`
	RTTMs  float64         `json:"rtt_ms"`
}

// PeerNode captures a Local Computer participating in the Compute Mesh.
type PeerNode struct {
	PeerID          string                       `json:"peer_id"`
	DisplayName     string                       `json:"display_name"`
	IsLocal         bool                         `json:"is_local"`
	Online          bool                         `json:"online"`
	DiscoverySource DiscoverySource              `json:"discovery_source"`
	EndpointURL     string                       `json:"endpoint_url"`
	AltEndpoints    []PeerEndpoint               `json:"alt_endpoints,omitempty"`
	RTTMs           float64                      `json:"rtt_ms"`
	RTTInvalid      bool                         `json:"rtt_invalid,omitempty"`
	LastSeenAt      time.Time                    `json:"last_seen_at"`
	LoadedModels    []string                     `json:"loaded_models"`
	AvailableModels []string                     `json:"available_models,omitempty"`
	Telemetry       wire.SystemTelemetrySnapshot `json:"telemetry"`
}

// PeerRuntimeStatus exposes a peer's merged live telemetry and circuit-breaker state.
type PeerRuntimeStatus struct {
	PeerNode
	CircuitState        CircuitState    `json:"circuit_state"`
	ConsecutiveFailures int             `json:"consecutive_failures"`
	CircuitOpensUntil   *time.Time      `json:"circuit_opens_until,omitempty"`
	FreeMemoryBytes     uint64          `json:"free_memory_bytes"`
	TotalMemoryBytes    uint64          `json:"total_memory_bytes"`
	ActiveQueueDepth    uint64          `json:"active_queue_depth"`
	ThermallyHealthy    bool            `json:"thermally_healthy"`
	LiveEndpointURL     string          `json:"-"`
	LiveDiscoverySource DiscoverySource `json:"-"`
	LiveRTTMs           float64         `json:"-"`
	LiveRTTValid        bool            `json:"-"`
}

type memoryHeadroom struct {
	freeBytes  uint64
	totalBytes uint64
	freeKnown  bool
	totalKnown bool
}

func isDiscreteArchitecture(arch string) bool {
	return strings.EqualFold(strings.TrimSpace(arch), "discrete")
}

func isUMAArchitecture(arch string) bool {
	return strings.EqualFold(strings.TrimSpace(arch), "uma")
}

func hasExplicitDiscreteVRAMFields(mem wire.SystemTelemetryMemory) bool {
	return mem.VramTotalBytes != nil || mem.VramUsedBytes != nil || mem.VramFreeBytes != nil
}

func useDiscreteVRAMAccounting(hw wire.SystemTelemetryHardware) bool {
	if isDiscreteArchitecture(hw.Architecture) {
		return true
	}
	return !isUMAArchitecture(hw.Architecture) && hasExplicitDiscreteVRAMFields(hw.Memory)
}

func hasDiscreteGPUPoolProvenance(mem wire.SystemTelemetryMemory) bool {
	return mem.VramTotalBytes != nil && *mem.VramTotalBytes > 0 && mem.TotalBytes > 0 && mem.TotalBytes == *mem.VramTotalBytes
}

// freeAndTotalMemoryBytes extracts effective free and total accelerator/pool memory
// from a live telemetry snapshot (discrete VRAM on discrete rigs, working-set/unified pool on UMA).
func freeAndTotalMemoryBytes(hw wire.SystemTelemetryHardware) (freeBytes, totalBytes uint64) {
	h := resolveMemoryHeadroom(hw)
	return h.freeBytes, h.totalBytes
}

func resolveMemoryHeadroom(hw wire.SystemTelemetryHardware) memoryHeadroom {
	if useDiscreteVRAMAccounting(hw) {
		return discreteMemoryHeadroom(hw.Memory)
	}
	if hw.Memory.RecommendedWorkingSetBytes != nil && *hw.Memory.RecommendedWorkingSetBytes > 0 {
		total := *hw.Memory.RecommendedWorkingSetBytes
		physicalTotal := hw.Memory.TotalBytes
		if physicalTotal == 0 {
			physicalTotal = hw.Memory.SystemRamTotalBytes
		}
		if physicalTotal > 0 && total > physicalTotal {
			total = physicalTotal
		}
		usedByInference := saturatingAddUint64(
			hw.Memory.ModelWeightsBytes,
			hw.Memory.KvCacheBytes,
			hw.Memory.ComputeBufferBytes,
		)
		var headroom uint64
		if total > usedByInference {
			headroom = total - usedByInference
		}
		if hw.Memory.FreeHeadroomBytes > 0 && hw.Memory.FreeHeadroomBytes < headroom {
			headroom = hw.Memory.FreeHeadroomBytes
		}
		// Bound working-set headroom by remaining physical unified memory so an
		// exhausted host with FreeHeadroomBytes == 0 never reports free capacity.
		if physicalTotal > 0 {
			accountedUsed := saturatingAddUint64(
				usedByInference,
				hw.Memory.ActiveAppsBytes,
				derefUint64Ptr(hw.Memory.PinnedRetrievalBytes),
				derefUint64Ptr(hw.Memory.MultimodalBytes),
				derefUint64Ptr(hw.Memory.VoiceBytes),
				derefUint64Ptr(hw.Memory.OsWiredBytes),
				derefUint64Ptr(hw.Memory.CompressedBytes),
			)
			effectiveUsed := max(hw.Memory.UsedBytes, accountedUsed)
			if effectiveUsed >= physicalTotal {
				headroom = 0
			} else if effectiveUsed > 0 {
				headroom = min(headroom, physicalTotal-effectiveUsed)
			}
		}
		headroom = applyMeasuredSystemRAMBounds(headroom, hw.Memory)
		return memoryHeadroom{
			freeBytes:  headroom,
			totalBytes: total,
			freeKnown:  true,
			totalKnown: true,
		}
	}
	total := hw.Memory.TotalBytes
	if total == 0 {
		total = hw.Memory.SystemRamTotalBytes
	}
	if total == 0 {
		return memoryHeadroom{}
	}
	usedByInference := saturatingAddUint64(
		hw.Memory.ModelWeightsBytes,
		hw.Memory.KvCacheBytes,
		hw.Memory.ComputeBufferBytes,
	)
	accountedUsed := saturatingAddUint64(
		usedByInference,
		hw.Memory.ActiveAppsBytes,
		derefUint64Ptr(hw.Memory.PinnedRetrievalBytes),
		derefUint64Ptr(hw.Memory.MultimodalBytes),
		derefUint64Ptr(hw.Memory.VoiceBytes),
		derefUint64Ptr(hw.Memory.OsWiredBytes),
		derefUint64Ptr(hw.Memory.CompressedBytes),
	)
	effectiveUsed := max(hw.Memory.UsedBytes, accountedUsed)
	free := min(hw.Memory.FreeHeadroomBytes, total)
	if effectiveUsed >= total {
		free = 0
	} else if effectiveUsed > 0 {
		free = min(free, total-effectiveUsed)
	}
	free = applyMeasuredSystemRAMBounds(free, hw.Memory)
	return memoryHeadroom{
		freeBytes:  free,
		totalBytes: total,
		freeKnown:  true,
		totalKnown: true,
	}
}

func hasMeasuredOSPageSample(mem wire.SystemTelemetryMemory) bool {
	return mem.ActiveAppsBytes > 0 ||
		derefUint64Ptr(mem.OsWiredBytes) > 0 ||
		derefUint64Ptr(mem.CompressedBytes) > 0 ||
		mem.SwapIoMbS != nil
}

func applyMeasuredSystemRAMBounds(headroom uint64, mem wire.SystemTelemetryMemory) uint64 {
	if mem.SystemRamAvailableBytes > 0 {
		headroom = min(headroom, mem.SystemRamAvailableBytes)
	}
	if mem.SystemRamTotalBytes == 0 {
		return headroom
	}
	if mem.SystemRamAvailableBytes == 0 {
		if mem.SystemRamUsedBytes > 0 && mem.SystemRamUsedBytes < mem.SystemRamTotalBytes {
			headroom = min(headroom, mem.SystemRamTotalBytes-mem.SystemRamUsedBytes)
		} else if mem.SystemRamUsedBytes >= mem.SystemRamTotalBytes && (mem.FreeHeadroomBytes == 0 || hasMeasuredOSPageSample(mem)) {
			// Measured zero physical RAM availability clamps headroom to 0 even when
			// segment math left positive FreeHeadroomBytes, while an unmeasured vm_stat
			// miss (no OS page counters populated and FreeHeadroomBytes > 0) does not
			// synthesize 100% RAM exhaustion.
			headroom = 0
		}
	}
	return headroom
}

// discreteMemoryHeadroom computes discrete GPU VRAM capacity strictly from
// direct GPU counters and verified GPU-pool provenance, never falling back to
// host RAM or inventing a synthetic total denominator.
func discreteMemoryHeadroom(mem wire.SystemTelemetryMemory) memoryHeadroom {
	reconciledAI := saturatingAddUint64(
		mem.ModelWeightsBytes,
		mem.KvCacheBytes,
		mem.ComputeBufferBytes,
		derefUint64Ptr(mem.VoiceBytes),
	)

	if mem.VramTotalBytes != nil && *mem.VramTotalBytes > 0 {
		total := *mem.VramTotalBytes
		gpuPoolProvenance := hasDiscreteGPUPoolProvenance(mem)

		reconciledUsed := reconciledAI
		if gpuPoolProvenance {
			reconciledUsed = saturatingAddUint64(reconciledAI, mem.ActiveAppsBytes)
		}

		hasDirectFree := mem.VramFreeBytes != nil
		hasDirectUsed := mem.VramUsedBytes != nil
		if !hasDirectFree && !hasDirectUsed {
			// Total VRAM is known, but neither direct GPU free nor used counters were
			// measured. Matching TotalBytes == VramTotalBytes proves pool identity, not
			// that free VRAM was measured, so free capacity remains unknown.
			return memoryHeadroom{
				freeBytes:  0,
				totalBytes: total,
				freeKnown:  false,
				totalKnown: true,
			}
		}

		effectiveUsed := max(derefUint64Ptr(mem.VramUsedBytes), reconciledUsed)
		if gpuPoolProvenance {
			effectiveUsed = max(effectiveUsed, mem.UsedBytes)
		}
		var derivedFree uint64
		if total > effectiveUsed {
			derivedFree = total - effectiveUsed
		}

		if hasDirectFree {
			free := min(*mem.VramFreeBytes, derivedFree)
			if gpuPoolProvenance && mem.FreeHeadroomBytes > 0 && mem.FreeHeadroomBytes < free {
				free = mem.FreeHeadroomBytes
			}
			return memoryHeadroom{
				freeBytes:  free,
				totalBytes: total,
				freeKnown:  true,
				totalKnown: true,
			}
		}
		free := derivedFree
		if gpuPoolProvenance && mem.FreeHeadroomBytes > 0 && mem.FreeHeadroomBytes < free {
			free = mem.FreeHeadroomBytes
		}
		return memoryHeadroom{
			freeBytes:  free,
			totalBytes: total,
			freeKnown:  true,
			totalKnown: true,
		}
	}

	// VramTotalBytes is absent or zero on a discrete GPU: never fall back to host RAM
	// and never invent a synthetic denominator from used-only or free-only counters.
	if mem.VramFreeBytes != nil {
		rawFree := *mem.VramFreeBytes
		if mem.VramUsedBytes != nil {
			rawUsed := *mem.VramUsedBytes
			derivedTotal := saturatingAddUint64(rawUsed, rawFree)
			effectiveUsed := max(rawUsed, reconciledAI)
			var free uint64
			if rawFree > 0 && derivedTotal > effectiveUsed {
				free = min(rawFree, derivedTotal-effectiveUsed)
			}
			return memoryHeadroom{
				freeBytes:  free,
				totalBytes: derivedTotal,
				freeKnown:  true,
				totalKnown: derivedTotal > 0,
			}
		}
		return memoryHeadroom{
			freeBytes:  rawFree,
			totalBytes: 0,
			freeKnown:  true,
			totalKnown: false,
		}
	}
	return memoryHeadroom{}
}

func derefUint64Ptr(p *uint64) uint64 {
	if p == nil {
		return 0
	}
	return *p
}

func isFinite(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0)
}

func isFiniteNonNegative(v float64) bool {
	return isFinite(v) && v >= 0
}

func saturatingAddUint64(vals ...uint64) uint64 {
	var sum uint64
	for _, v := range vals {
		next, carry := bits.Add64(sum, v, 0)
		if carry != 0 {
			return math.MaxUint64
		}
		sum = next
	}
	return sum
}

func round1(v float64) float64 {
	if !isFinite(v) {
		return 0
	}
	r := math.Round(v*10) / 10
	if r == 0 {
		return 0
	}
	return r
}

func clampFloat(v, low, high float64) float64 {
	if math.IsNaN(v) {
		return low
	}
	if v < low {
		return low
	}
	if v > high {
		return high
	}
	return v
}
