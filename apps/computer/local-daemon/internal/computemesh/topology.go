package computemesh

import (
	"fmt"
	"math"
	"sort"
	"strings"
)

const (
	defaultNodeReserveRatio      = 0.15
	defaultMinNodeReserveBytes   = uint64(2) << 30 // 2 GiB safety headroom per node
	maxPipelineInterNodeRTTMs    = 25.0
	maxTensorInterNodeRTTMs      = 5.0
	warnPipelineInterNodeRTTMs   = 10.0
	minClusterNodesForPooling    = 2
	defaultComputeOverheadRatio  = 0.08
	defaultClusterMaxUtilization = 0.92
)

// ClusterNode describes one physical host participating in a distributed inference cluster.
type ClusterNode struct {
	NodeID                 string          `json:"node_id"`
	DisplayName            string          `json:"display_name"`
	Platform               string          `json:"platform"`
	Architecture           string          `json:"architecture"`
	GPUModel               string          `json:"gpu_model"`
	EndpointURL            string          `json:"endpoint_url"`
	DiscoverySource        DiscoverySource `json:"discovery_source"`
	Online                 bool            `json:"online"`
	TotalMemoryBytes       uint64          `json:"total_memory_bytes"`
	AvailableMemoryBytes   uint64          `json:"available_memory_bytes"`
	MemoryBandwidthGBs     float64         `json:"memory_bandwidth_gb_s,omitempty"`
	InterNodeRTTMs         float64         `json:"inter_node_rtt_ms"`
	SupportsMLXDistributed bool            `json:"supports_mlx_distributed"`
	SupportsLlamaRPC       bool            `json:"supports_llama_rpc"`
}

// ModelPlacementSpec specifies the resource footprint of the large model being pooled.
type ModelPlacementSpec struct {
	ModelID            string `json:"model_id"`
	Quant              string `json:"quant"`
	TotalLayers        uint64 `json:"total_layers"`
	WeightsBytes       uint64 `json:"weights_bytes"`
	KVCacheBytes       uint64 `json:"kv_cache_bytes"`
	ComputeBufferBytes uint64 `json:"compute_buffer_bytes"`
	ContextWindow      uint64 `json:"context_window"`
}

// ShardAssignment records the planned layer and memory allocation assigned to one cluster node.
type ShardAssignment struct {
	NodeID               string  `json:"node_id"`
	LayerStart           uint64  `json:"layer_start"`
	LayerEnd             uint64  `json:"layer_end"`
	LayerCount           uint64  `json:"layer_count"`
	AssignedWeightsBytes uint64  `json:"assigned_weights_bytes"`
	AssignedKVBytes      uint64  `json:"assigned_kv_bytes"`
	AssignedComputeBytes uint64  `json:"assigned_compute_bytes"`
	TotalAssignedBytes   uint64  `json:"total_assigned_bytes"`
	UsableBudgetBytes    uint64  `json:"usable_budget_bytes"`
	BudgetUtilizationPct float64 `json:"budget_utilization_pct"`
}

// ClusterTopology describes a multi-host distributed RPC or MLX cluster pool.
type ClusterTopology struct {
	ClusterID       string             `json:"cluster_id"`
	Name            string             `json:"name"`
	Backend         ClusterBackend     `json:"backend"`
	ParallelismMode ParallelismMode    `json:"parallelism_mode"`
	Nodes           []ClusterNode      `json:"nodes"`
	Model           ModelPlacementSpec `json:"model"`
	Shards          []ShardAssignment  `json:"shards"`
}

// TopologyIssue represents one structured error or warning from cluster validation.
type TopologyIssue struct {
	Code    string `json:"code"`
	NodeID  string `json:"node_id,omitempty"`
	Message string `json:"message"`
}

// TopologyValidationResult summarizes whether a ClusterTopology satisfies
// backend compatibility, latency, and per-node VRAM budget invariants.
type TopologyValidationResult struct {
	Valid                   bool            `json:"valid"`
	TotalRequiredBytes      uint64          `json:"total_required_bytes"`
	TotalUsableClusterBytes uint64          `json:"total_usable_cluster_bytes"`
	ClusterUtilizationPct   float64         `json:"cluster_utilization_pct"`
	Errors                  []TopologyIssue `json:"errors"`
	Warnings                []TopologyIssue `json:"warnings"`
}

// UsableNodeMemoryBytes computes a node's safe allocatable memory budget after
// reserving OS/driver headroom.
func UsableNodeMemoryBytes(node ClusterNode) uint64 {
	avail := node.AvailableMemoryBytes
	if avail == 0 {
		avail = node.TotalMemoryBytes
	}
	if avail == 0 {
		return 0
	}
	reserve := max(defaultMinNodeReserveBytes, uint64(float64(node.TotalMemoryBytes)*defaultNodeReserveRatio))
	if avail <= reserve {
		return 0
	}
	return avail - reserve
}

// TotalRequiredModelBytes returns weights + KV cache + compute buffer bytes for a model placement.
func TotalRequiredModelBytes(spec ModelPlacementSpec) uint64 {
	compute := spec.ComputeBufferBytes
	if compute == 0 && spec.WeightsBytes > 0 {
		compute = uint64(float64(spec.WeightsBytes) * defaultComputeOverheadRatio)
	}
	return spec.WeightsBytes + spec.KVCacheBytes + compute
}

// ValidateClusterTopology checks backend compatibility, node uniqueness/reachability,
// interconnect latency, shard layer coverage, and per-node VRAM budgets.
func ValidateClusterTopology(topology ClusterTopology) TopologyValidationResult {
	res := TopologyValidationResult{
		TotalRequiredBytes: TotalRequiredModelBytes(topology.Model),
		Errors:             []TopologyIssue{},
		Warnings:           []TopologyIssue{},
	}

	if topology.Backend != ClusterBackendLlamaRPC && topology.Backend != ClusterBackendMLXDistributed {
		res.Errors = append(res.Errors, TopologyIssue{
			Code:    "UNSUPPORTED_BACKEND",
			Message: "cluster backend must be llama_rpc or mlx_distributed",
		})
	}
	if topology.ParallelismMode != ParallelismPipeline && topology.ParallelismMode != ParallelismTensor {
		res.Errors = append(res.Errors, TopologyIssue{
			Code:    "UNSUPPORTED_PARALLELISM_MODE",
			Message: "parallelism mode must be pipeline or tensor",
		})
	}
	if len(topology.Nodes) < minClusterNodesForPooling {
		res.Errors = append(res.Errors, TopologyIssue{
			Code:    "INSUFFICIENT_NODES",
			Message: "distributed cluster pooling requires at least 2 nodes",
		})
	}
	if strings.TrimSpace(topology.Model.ModelID) == "" || topology.Model.WeightsBytes == 0 || topology.Model.TotalLayers == 0 {
		res.Errors = append(res.Errors, TopologyIssue{
			Code:    "INVALID_MODEL_SPEC",
			Message: "model_id, weights_bytes, and total_layers are required",
		})
	}

	nodeByID := make(map[string]ClusterNode, len(topology.Nodes))
	usableByID := make(map[string]uint64, len(topology.Nodes))

	for _, node := range topology.Nodes {
		id := strings.TrimSpace(node.NodeID)
		if id == "" {
			res.Errors = append(res.Errors, TopologyIssue{
				Code:    "EMPTY_NODE_ID",
				Message: "every cluster node must have a non-empty node_id",
			})
			continue
		}
		if _, dup := nodeByID[id]; dup {
			res.Errors = append(res.Errors, TopologyIssue{
				Code:    "DUPLICATE_NODE_ID",
				NodeID:  id,
				Message: "duplicate node_id in cluster topology",
			})
			continue
		}
		nodeByID[id] = node

		if strings.TrimSpace(node.EndpointURL) == "" {
			res.Errors = append(res.Errors, TopologyIssue{
				Code:    "MISSING_ENDPOINT",
				NodeID:  id,
				Message: "cluster node requires a reachable RPC/mesh endpoint",
			})
		}
		if !node.Online {
			res.Errors = append(res.Errors, TopologyIssue{
				Code:    "NODE_OFFLINE",
				NodeID:  id,
				Message: "cluster node is currently offline",
			})
		}

		// Backend compatibility checks.
		switch topology.Backend {
		case ClusterBackendMLXDistributed:
			if !strings.EqualFold(node.Platform, "darwin") || !strings.EqualFold(node.Architecture, "uma") {
				res.Errors = append(res.Errors, TopologyIssue{
					Code:    "MLX_REQUIRES_APPLE_SILICON",
					NodeID:  id,
					Message: "mlx_distributed requires Apple Silicon UMA (darwin/uma) nodes",
				})
			} else if !node.SupportsMLXDistributed {
				res.Errors = append(res.Errors, TopologyIssue{
					Code:    "BACKEND_CAPABILITY_MISSING",
					NodeID:  id,
					Message: "node does not report mlx_distributed support",
				})
			}
		case ClusterBackendLlamaRPC:
			if !node.SupportsLlamaRPC {
				res.Errors = append(res.Errors, TopologyIssue{
					Code:    "BACKEND_CAPABILITY_MISSING",
					NodeID:  id,
					Message: "node does not report llama_rpc support",
				})
			}
		}

		// Inter-node latency checks.
		if topology.ParallelismMode == ParallelismTensor && node.InterNodeRTTMs > maxTensorInterNodeRTTMs {
			res.Errors = append(res.Errors, TopologyIssue{
				Code:    "RTT_TOO_HIGH_FOR_TENSOR_PARALLELISM",
				NodeID:  id,
				Message: fmt.Sprintf("inter-node RTT %.1fms exceeds %.1fms tensor parallelism limit", node.InterNodeRTTMs, maxTensorInterNodeRTTMs),
			})
		} else if topology.ParallelismMode == ParallelismPipeline {
			if node.InterNodeRTTMs > maxPipelineInterNodeRTTMs {
				res.Errors = append(res.Errors, TopologyIssue{
					Code:    "RTT_TOO_HIGH_FOR_PIPELINE",
					NodeID:  id,
					Message: fmt.Sprintf("inter-node RTT %.1fms exceeds %.1fms pipeline RPC limit", node.InterNodeRTTMs, maxPipelineInterNodeRTTMs),
				})
			} else if node.InterNodeRTTMs > warnPipelineInterNodeRTTMs {
				res.Warnings = append(res.Warnings, TopologyIssue{
					Code:    "HIGH_INTERCONNECT_LATENCY",
					NodeID:  id,
					Message: fmt.Sprintf("inter-node RTT %.1fms may reduce distributed token latency", node.InterNodeRTTMs),
				})
			}
		}

		usable := UsableNodeMemoryBytes(node)
		usableByID[id] = usable
		res.TotalUsableClusterBytes += usable
	}

	if res.TotalUsableClusterBytes > 0 {
		res.ClusterUtilizationPct = round1((float64(res.TotalRequiredBytes) / float64(res.TotalUsableClusterBytes)) * 100.0)
	}
	if res.TotalRequiredBytes > res.TotalUsableClusterBytes {
		res.Errors = append(res.Errors, TopologyIssue{
			Code:    "CLUSTER_MEMORY_INSUFFICIENT",
			Message: "aggregate usable cluster memory is smaller than model weights + KV + compute budget",
		})
	} else if res.TotalUsableClusterBytes > 0 && float64(res.TotalRequiredBytes)/float64(res.TotalUsableClusterBytes) > defaultClusterMaxUtilization {
		res.Warnings = append(res.Warnings, TopologyIssue{
			Code:    "CLUSTER_MEMORY_TIGHT",
			Message: "cluster memory utilization exceeds 92%; context growth may trigger paging",
		})
	}

	// Validate explicit shard assignments when provided.
	if len(topology.Shards) > 0 {
		var coveredLayers uint64
		var assignedWeights uint64
		seenShardNode := make(map[string]bool, len(topology.Shards))
		for _, shard := range topology.Shards {
			if _, ok := nodeByID[shard.NodeID]; !ok {
				res.Errors = append(res.Errors, TopologyIssue{
					Code:    "UNKNOWN_SHARD_NODE",
					NodeID:  shard.NodeID,
					Message: "shard references a node not present in topology",
				})
				continue
			}
			if seenShardNode[shard.NodeID] {
				res.Errors = append(res.Errors, TopologyIssue{
					Code:    "DUPLICATE_SHARD_NODE",
					NodeID:  shard.NodeID,
					Message: "node has multiple shard assignments",
				})
			}
			seenShardNode[shard.NodeID] = true
			coveredLayers += shard.LayerCount
			assignedWeights += shard.AssignedWeightsBytes

			shardTotal := shard.TotalAssignedBytes
			if shardTotal == 0 {
				shardTotal = shard.AssignedWeightsBytes + shard.AssignedKVBytes + shard.AssignedComputeBytes
			}
			budget := usableByID[shard.NodeID]
			if shardTotal > budget {
				res.Errors = append(res.Errors, TopologyIssue{
					Code:    "NODE_VRAM_BUDGET_EXCEEDED",
					NodeID:  shard.NodeID,
					Message: "assigned shard exceeds node usable VRAM/unified memory budget",
				})
			}
		}
		if topology.ParallelismMode == ParallelismPipeline && topology.Model.TotalLayers > 0 && coveredLayers != topology.Model.TotalLayers {
			res.Errors = append(res.Errors, TopologyIssue{
				Code:    "INCOMPLETE_LAYER_COVERAGE",
				Message: fmt.Sprintf("pipeline shards cover %d of %d model layers", coveredLayers, topology.Model.TotalLayers),
			})
		}
		if assignedWeights < topology.Model.WeightsBytes {
			res.Errors = append(res.Errors, TopologyIssue{
				Code:    "INCOMPLETE_WEIGHT_COVERAGE",
				Message: "assigned shard weights do not cover full model weights",
			})
		}
	}

	res.Valid = len(res.Errors) == 0
	return res
}

// PlanClusterShards partitions model layers and memory across nodes proportional
// to each node's usable VRAM/unified memory budget and validates the resulting ClusterTopology.
func PlanClusterShards(
	clusterID, name string,
	backend ClusterBackend,
	mode ParallelismMode,
	nodes []ClusterNode,
	model ModelPlacementSpec,
) (ClusterTopology, TopologyValidationResult) {
	sortedNodes := append([]ClusterNode(nil), nodes...)
	sort.Slice(sortedNodes, func(i, j int) bool {
		ui, uj := UsableNodeMemoryBytes(sortedNodes[i]), UsableNodeMemoryBytes(sortedNodes[j])
		if ui != uj {
			return ui > uj
		}
		return sortedNodes[i].NodeID < sortedNodes[j].NodeID
	})

	computeBytes := model.ComputeBufferBytes
	if computeBytes == 0 && model.WeightsBytes > 0 {
		computeBytes = uint64(float64(model.WeightsBytes) * defaultComputeOverheadRatio)
	}
	modelCopy := model
	modelCopy.ComputeBufferBytes = computeBytes

	var totalUsable uint64
	usables := make([]uint64, len(sortedNodes))
	for i, n := range sortedNodes {
		usables[i] = UsableNodeMemoryBytes(n)
		totalUsable += usables[i]
	}

	shards := make([]ShardAssignment, 0, len(sortedNodes))
	if totalUsable > 0 && len(sortedNodes) > 0 && modelCopy.TotalLayers > 0 {
		var assignedLayers uint64
		var assignedWeights uint64
		var assignedKV uint64
		var assignedCompute uint64

		for i, n := range sortedNodes {
			var layers, weights, kv, comp uint64
			if i == len(sortedNodes)-1 {
				layers = modelCopy.TotalLayers - assignedLayers
				weights = modelCopy.WeightsBytes - assignedWeights
				kv = modelCopy.KVCacheBytes - assignedKV
				comp = modelCopy.ComputeBufferBytes - assignedCompute
			} else {
				share := float64(usables[i]) / float64(totalUsable)
				layers = uint64(math.Round(float64(modelCopy.TotalLayers) * share))
				remainingNodes := uint64(len(sortedNodes) - 1 - i)
				if layers == 0 && modelCopy.TotalLayers-assignedLayers > remainingNodes {
					layers = 1
				}
				if assignedLayers+layers > modelCopy.TotalLayers {
					layers = modelCopy.TotalLayers - assignedLayers
				}
				layerShare := float64(layers) / float64(modelCopy.TotalLayers)
				weights = min(uint64(math.Round(float64(modelCopy.WeightsBytes)*layerShare)), modelCopy.WeightsBytes-assignedWeights)
				kv = min(uint64(math.Round(float64(modelCopy.KVCacheBytes)*layerShare)), modelCopy.KVCacheBytes-assignedKV)
				comp = min(uint64(math.Round(float64(modelCopy.ComputeBufferBytes)*layerShare)), modelCopy.ComputeBufferBytes-assignedCompute)
			}

			layerStart := assignedLayers
			layerEnd := layerStart
			if layers > 0 {
				layerEnd = layerStart + layers - 1
			}
			assignedLayers += layers
			assignedWeights += weights
			assignedKV += kv
			assignedCompute += comp

			totalAssigned := weights + kv + comp
			utilPct := 0.0
			if usables[i] > 0 {
				utilPct = round1((float64(totalAssigned) / float64(usables[i])) * 100.0)
			}

			shards = append(shards, ShardAssignment{
				NodeID:               n.NodeID,
				LayerStart:           layerStart,
				LayerEnd:             layerEnd,
				LayerCount:           layers,
				AssignedWeightsBytes: weights,
				AssignedKVBytes:      kv,
				AssignedComputeBytes: comp,
				TotalAssignedBytes:   totalAssigned,
				UsableBudgetBytes:    usables[i],
				BudgetUtilizationPct: utilPct,
			})
		}
	}

	topology := ClusterTopology{
		ClusterID:       clusterID,
		Name:            name,
		Backend:         backend,
		ParallelismMode: mode,
		Nodes:           sortedNodes,
		Model:           modelCopy,
		Shards:          shards,
	}
	return topology, ValidateClusterTopology(topology)
}
