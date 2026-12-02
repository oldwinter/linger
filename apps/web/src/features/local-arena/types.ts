export type BenchmarkAxis = "speed" | "efficiency" | "endurance" | "agent";

export type HardwareClass =
  | "apple_silicon_uma"
  | "nvidia_discrete"
  | "amd_discrete"
  | "cpu_only";

export type HardwareBadge =
  | "bandwidth_maximizer"
  | "efficiency_king"
  | "thermal_ironman"
  | "tool_precision_ace";

export type BottleneckKind =
  | "idle"
  | "healthy"
  | "memory_bw_bound"
  | "kv_cache_bound"
  | "vram_pressure"
  | "thermal_throttled"
  | "prefill_compute_bound";

export type RecommendationMatchScope =
  | "exact_gpu"
  | "hardware_tier"
  | "hardware_class"
  | "fallback_heuristic";

export interface BenchmarkSubmissionRecord {
  readonly id: string;
  readonly submitted_at: string;
  readonly measured_at: string;
  readonly hardware_fingerprint: string;
  readonly hardware_class: HardwareClass;
  readonly architecture: string;
  readonly platform: string;
  readonly arch: string;
  readonly gpu_model: string;
  readonly normalized_gpu: string;
  readonly memory_total_gb: number;
  readonly vram_total_gb?: number;
  readonly model_id: string;
  readonly quant: string;
  readonly engine: string;
  readonly context_window: number;
  readonly slots: number;
  readonly kv_quant?: string;
  readonly prefill_tok_s: number;
  readonly decode_tok_s: number;
  readonly ttft_ms: number;
  readonly bandwidth_efficiency_pct?: number;
  readonly tok_s_per_watt?: number;
  readonly average_power_w?: number;
  readonly stability_score: number;
  readonly throughput_retention_pct: number;
  readonly thermal_throttled: boolean;
  readonly json_schema_compliance_pct: number;
  readonly tool_call_fidelity_pct: number;
  readonly long_context_degradation_ratio: number;
  readonly agent_composite_score: number;
  readonly bottleneck_kind: string;
  readonly integrity_digest?: string;
  readonly badges: readonly HardwareBadge[];
}

export interface AxisPercentiles {
  readonly speed: number;
  readonly efficiency?: number;
  readonly endurance: number;
  readonly agent: number;
  readonly overall: number;
}

export interface LeaderboardEntry {
  readonly rank: number;
  readonly percentile: number;
  readonly axis_score: number;
  readonly submission: BenchmarkSubmissionRecord;
}

export interface LeaderboardResponse {
  readonly axis: BenchmarkAxis;
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly has_more: boolean;
  readonly next_offset?: number;
  readonly entries: readonly LeaderboardEntry[];
}

export interface LeaderboardQueryParams {
  readonly axis?: BenchmarkAxis;
  readonly hardwareClass?: HardwareClass | "";
  readonly modelId?: string;
  readonly quant?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface SubmitBenchmarkInput {
  readonly schema_version: string;
  readonly opt_in: true;
  readonly measured_at?: string;
  readonly hardware_fingerprint: string;
  readonly hardware_class?: HardwareClass;
  readonly architecture?: string;
  readonly platform?: string;
  readonly arch?: string;
  readonly gpu_model: string;
  readonly memory_total_gb: number;
  readonly vram_total_gb?: number;
  readonly model_id: string;
  readonly quant: string;
  readonly engine: string;
  readonly context_window: number;
  readonly slots: number;
  readonly kv_quant?: string;
  readonly prefill_tok_s: number;
  readonly decode_tok_s: number;
  readonly ttft_ms: number;
  readonly bandwidth_efficiency_pct?: number;
  readonly tok_s_per_watt?: number;
  readonly average_power_w?: number;
  readonly stability_score: number;
  readonly throughput_retention_pct: number;
  readonly thermal_throttled: boolean;
  readonly json_schema_compliance_pct: number;
  readonly tool_call_fidelity_pct: number;
  readonly long_context_degradation_ratio: number;
  readonly agent_composite_score: number;
  readonly bottleneck_kind?: string;
  readonly integrity_digest?: string;
}

export interface SubmitBenchmarkResponse {
  readonly submission: BenchmarkSubmissionRecord;
  readonly percentiles: AxisPercentiles;
  readonly badges: readonly HardwareBadge[];
}

export interface RecommendationQueryParams {
  readonly gpuModel: string;
  readonly memoryGb?: number;
  readonly hardwareClass?: HardwareClass;
  readonly modelId?: string;
  readonly decodeTokS?: number;
  readonly toksPerWatt?: number;
  readonly bandwidthEfficiencyPct?: number;
  readonly stabilityScore?: number;
  readonly thermalThrottled?: boolean;
  readonly jsonSchemaCompliancePct?: number;
  readonly toolCallFidelityPct?: number;
  readonly agentCompositeScore?: number;
}

export interface PeerRecommendationResponse {
  readonly gpu_model: string;
  readonly hardware_class: HardwareClass;
  readonly memory_gb: number;
  readonly match_scope: RecommendationMatchScope;
  readonly sample_count: number;
  readonly median_decode_tok_s: number;
  readonly median_prefill_tok_s: number;
  readonly p90_decode_tok_s: number;
  readonly best_quant: string;
  readonly recommended_engine: string;
  readonly recommended_slots: number;
  readonly recommended_context_window: number;
  readonly recommended_kv_quant: string;
  readonly percentiles?: AxisPercentiles;
  readonly badges: readonly HardwareBadge[];
}

export interface CyberRigSummary {
  readonly gpuModel: string;
  readonly memoryGb: number;
  readonly modelId: string;
  readonly quant: string;
  readonly engine: string;
  readonly decodeTokS: number;
  readonly toksPerWatt?: number;
  readonly stabilityScore: number;
  readonly agentCompositeScore: number;
  readonly percentile: number;
  readonly bottleneckKind: BottleneckKind;
  readonly badges: readonly HardwareBadge[];
}

export type DiscoverySource = "local" | "mdns" | "tailscale" | "manual";

export type CircuitState = "closed" | "open" | "half_open";

export type YieldState = "disabled" | "normal" | "yielding" | "cooldown";

export type YieldActionKind =
  | "none"
  | "pause_background_models"
  | "migrate_to_peer"
  | "resume_after_cooldown";

export type ClusterBackend = "llama_rpc" | "mlx_distributed";

export type ParallelismMode = "pipeline" | "tensor";

export interface MeshPeerStatus {
  readonly peer_id: string;
  readonly display_name: string;
  readonly is_local: boolean;
  readonly online: boolean;
  readonly discovery_source: DiscoverySource;
  readonly endpoint_url: string;
  readonly rtt_ms: number;
  readonly loaded_models: readonly string[];
  readonly circuit_state: CircuitState;
  readonly consecutive_failures: number;
  readonly free_memory_bytes: number;
  readonly total_memory_bytes: number;
  readonly active_slots: number;
  readonly total_slots: number;
  readonly queued_requests: number;
  readonly thermally_healthy: boolean;
}

export interface GameModeYieldStatus {
  readonly enabled: boolean;
  readonly state: YieldState;
  readonly active_action: YieldActionKind;
  readonly reason_code: string;
  readonly target_peer_id?: string;
  readonly trigger_process?: string;
  readonly cooldown_remaining_s: number;
  readonly pressure_active: boolean;
}

export interface ClusterShardPreview {
  readonly node_id: string;
  readonly display_name: string;
  readonly gpu_model: string;
  readonly layer_start: number;
  readonly layer_end: number;
  readonly layer_count: number;
  readonly total_assigned_bytes: number;
  readonly usable_budget_bytes: number;
  readonly budget_utilization_pct: number;
}

export interface ClusterIssue {
  readonly code: string;
  readonly node_id?: string;
  readonly message: string;
}

export interface ClusterPoolPreview {
  readonly cluster_id: string;
  readonly name: string;
  readonly backend: ClusterBackend;
  readonly parallelism_mode: ParallelismMode;
  readonly model_id: string;
  readonly quant: string;
  readonly valid: boolean;
  readonly total_required_bytes: number;
  readonly total_usable_cluster_bytes: number;
  readonly cluster_utilization_pct: number;
  readonly shards: readonly ClusterShardPreview[];
  readonly errors: readonly ClusterIssue[];
  readonly warnings: readonly ClusterIssue[];
}

export interface ComputeMeshSnapshot {
  readonly active_route_peer_id?: string;
  readonly is_local_fallback: boolean;
  readonly peers: readonly MeshPeerStatus[];
  readonly game_mode: GameModeYieldStatus;
  readonly cluster?: ClusterPoolPreview | null;
}
