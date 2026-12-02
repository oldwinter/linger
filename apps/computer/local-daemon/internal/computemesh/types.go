// Package computemesh implements Multi-Host Local Compute Mesh peer routing,
// Game-Mode Auto-Yield hysteresis control, and multi-host distributed RPC/MLX
// cluster topology validation for the Local Computer Daemon.
package computemesh

import (
	"errors"
	"math"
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

// ClusterBackend identifies the distributed multi-host inference runtime protocol.
type ClusterBackend string

const (
	// ClusterBackendLlamaRPC represents llama.cpp distributed RPC tensor/layer offloading.
	ClusterBackendLlamaRPC ClusterBackend = "llama_rpc"
	// ClusterBackendMLXDistributed represents Apple Silicon MLX distributed ring/jaccl pooling.
	ClusterBackendMLXDistributed ClusterBackend = "mlx_distributed"
)

// ParallelismMode describes how a model is partitioned across cluster nodes.
type ParallelismMode string

const (
	// ParallelismPipeline splits sequential transformer layers across nodes.
	ParallelismPipeline ParallelismMode = "pipeline"
	// ParallelismTensor shards individual layer matrices across low-latency interconnects.
	ParallelismTensor ParallelismMode = "tensor"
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
	LastSeenAt      time.Time                    `json:"last_seen_at"`
	LoadedModels    []string                     `json:"loaded_models"`
	AvailableModels []string                     `json:"available_models,omitempty"`
	Telemetry       wire.SystemTelemetrySnapshot `json:"telemetry"`
}

// PeerRuntimeStatus exposes a peer's merged live telemetry and circuit-breaker state.
type PeerRuntimeStatus struct {
	PeerNode
	CircuitState        CircuitState `json:"circuit_state"`
	ConsecutiveFailures int          `json:"consecutive_failures"`
	CircuitOpensUntil   *time.Time   `json:"circuit_opens_until,omitempty"`
	FreeMemoryBytes     uint64       `json:"free_memory_bytes"`
	TotalMemoryBytes    uint64       `json:"total_memory_bytes"`
	ActiveQueueDepth    uint64       `json:"active_queue_depth"`
	ThermallyHealthy    bool         `json:"thermally_healthy"`
}

// freeAndTotalMemoryBytes extracts effective free and total accelerator/pool memory
// from a live telemetry snapshot (discrete VRAM on discrete rigs, working-set/unified pool on UMA).
func freeAndTotalMemoryBytes(hw wire.SystemTelemetryHardware) (freeBytes, totalBytes uint64) {
	if hw.Architecture == "discrete" && hw.Memory.VramTotalBytes != nil && *hw.Memory.VramTotalBytes > 0 {
		total := *hw.Memory.VramTotalBytes
		if hw.Memory.VramFreeBytes != nil {
			return min(*hw.Memory.VramFreeBytes, total), total
		}
		if hw.Memory.VramUsedBytes != nil && total > *hw.Memory.VramUsedBytes {
			return total - *hw.Memory.VramUsedBytes, total
		}
		return min(hw.Memory.FreeHeadroomBytes, total), total
	}
	if hw.Memory.RecommendedWorkingSetBytes != nil && *hw.Memory.RecommendedWorkingSetBytes > 0 {
		total := *hw.Memory.RecommendedWorkingSetBytes
		usedByInference := hw.Memory.ModelWeightsBytes + hw.Memory.KvCacheBytes + hw.Memory.ComputeBufferBytes
		var headroom uint64
		if total > usedByInference {
			headroom = total - usedByInference
		}
		if hw.Memory.FreeHeadroomBytes > 0 && hw.Memory.FreeHeadroomBytes < headroom {
			headroom = hw.Memory.FreeHeadroomBytes
		}
		return headroom, total
	}
	total := hw.Memory.TotalBytes
	if total == 0 {
		total = hw.Memory.SystemRamTotalBytes
	}
	return min(hw.Memory.FreeHeadroomBytes, total), total
}

func round1(v float64) float64 {
	return math.Round(v*10) / 10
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
