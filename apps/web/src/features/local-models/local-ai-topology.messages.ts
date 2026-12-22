import { defineMessages } from "@/i18n/messages";

export const localAiTopologyMessages = defineMessages("localAiTopology", {
  sectionTitle: "Local AI Routing Topology",
  sectionSubtitle:
    "Unified routing matrix across interactive agents, background workloads, memory intelligence, media, privacy airlock, and Compute Mesh.",
  expandAction: "Inspect routing matrix",
  collapseAction: "Hide routing matrix",
  columnCapability: "Capability",
  columnRoute: "Execution route",
  columnTarget: "Bound target & live health",
  routeLocalResident: "Local Resident",
  routeLocalOnDemand: "Local On-Demand (Arbiter)",
  routeLocalHotOnly: "Local Hot-Only",
  routeComputeMesh: "Compute Mesh Peer",
  routeMagpieByok: "Magpie / BYOK",
  routeCloudFallback: "Cloud Fallback",

  // 1. Interactive Chat Agents
  rowChatTitle: "Interactive Chat Agents",
  rowChatDesc:
    "Direct room conversations and coding sessions on this Computer.",
  chatModelsLoaded: "{count} local loaded · {memory}",
  chatAgentsBound: "{count} agents bound",
  chatMagpieRouted: "Magpie gateway · {count} runtimes taken over",
  chatByokTarget: "BYOK · {model}",
  chatSubscriptionTarget: "Subscription · {runtime}",
  chatNoLocalLoaded: "No local chat model loaded",
  passthroughSummary:
    "Cloud / proxy passthrough: {active} active · no queueing",
  queueSummary:
    "Local protection: {active} active · {queued} waiting · cap {cap}",
  queueOverloadCooldown: "Overload cooldown",
  queueQuietWindow: "Quiet window",

  // 2. Background Workloads (SystemModelRoutes)
  rowBackgroundTitle: "Background Workloads",
  rowBackgroundDesc:
    "Built-in background tasks (memory, wiki, lint, insights, sweeps, triage, automations, approval, and voice).",
  configureLink: "Configure",
  tokenSavingPresetLink: "Token-saving preset",
  backgroundSummary: "{custom} custom · {following} follow Another Me",
  backgroundFallbackCount: "{count} fallback",
  backgroundUnavailable: "Background routes unavailable",
  workloadWiki: "Wiki",
  workloadWikiLint: "Wiki Lint",
  workloadMemory: "Memory",
  workloadAgentMemory: "Agent Memory",
  workloadProfileInsight: "Insights",
  workloadVoice: "Voice",
  workloadApproval: "Approval",
  workloadLookAround: "Look Around",
  workloadTriage: "Triage",
  workloadRoutineDefault: "Automations",
  workloadFollowDefault: "Another Me",
  workloadFallbackTag: "Fallback",

  // 3. Memory Intelligence
  rowMemoryTitle: "Memory Intelligence",
  rowMemoryDesc:
    "Always-hot local embeddings, reranking, and SystemOne routing.",
  memoryEmbeddingLabel: "qwen3-embedding",
  memoryRerankerLabel: "qwen3-reranker",
  memoryDecisionLabel: "SystemOne ({model})",
  memoryPinnedFootprint: "Pinned {size}",
  memoryFootprintMeasured: "Measured resident {size}",
  memoryFootprintMeasuredWithReserve:
    "Measured resident {size} · {reserve} reserve",
  memoryFootprintEstimated: "Estimated resident ~{size}",
  memoryFootprintEstimatedWithReserve:
    "Estimated resident ~{size} · {reserve} reserve",
  memoryFootprintEstimatedOnnx: "Estimated resident ~{size} (ONNX)",
  memoryFootprintEstimatedOnnxWithReserve:
    "Estimated resident ~{size} (ONNX) · {reserve} reserve",
  memoryFootprintInactive: "Resident 0 GB",
  memoryFootprintInactiveWithReserve:
    "Resident 0 GB · {reserve} estimated when enabled",
  memoryFootprintTelemetryUnavailable: "Resident memory telemetry unavailable",
  memoryFootprintTelemetryUnavailableWithReserve:
    "Resident memory unavailable · {reserve} reference budget",
  healthHealthy: "Healthy",
  healthDisabled: "Disabled",
  healthCircuitOpen: "Circuit open ({failures} fails)",
  healthInFlight: "{count} in-flight",
  healthUnavailable: "Companion health unavailable",

  // 4. Media & Voice
  rowMediaTitle: "Media & Voice",
  rowMediaDesc: "On-demand image/video generation, local STT, and local TTS.",
  mediaMultimodalReady: "Multimodal: {models}",
  mediaMultimodalIdle: "Multimodal: standby",
  mediaSttLoaded: "STT: {model}",
  mediaSttIdle: "STT: idle",
  mediaTtsLoaded: "TTS: {model}",
  mediaTtsIdle: "TTS: idle",
  mediaMemoryFootprint: "Active {size}",

  // 5. Privacy Airlock
  rowPrivacyTitle: "Privacy Airlock",
  rowPrivacyDesc: "L1 deterministic scanner and L2 hot local LLM classifier.",
  privacyLink: "Airlock",
  privacyL1AndL2: "L1 + L2 ({model})",
  privacyL1Only: "L1 deterministic only",
  privacyOffloadShare: "{pct}% local offload · ${saved} saved",
  privacyMaskedCount: "{count} masked",
  privacyUnavailable: "Airlock telemetry unavailable",

  // 6. Compute Mesh
  rowMeshTitle: "Compute Mesh Peers",
  rowMeshDesc:
    "LAN & Tailscale peer GPUs with automatic failover and Game Mode yield.",
  meshPeersOnline: "{online}/{total} online · {free} / {totalVram} GB free",
  meshFailoverTarget: "Failover: {peer}",
  meshGameModeYielding: "Game Mode yielding ({process})",
  meshLocalOnly: "Local host only",
  meshUnavailable: "Mesh telemetry unavailable",

  // Summary strip when collapsed
  collapsedLoadedModels: "{count} resident",
  collapsedCompanionOk: "Memory AI healthy",
  collapsedCompanionPartial: "Memory AI partial ({active}/{total})",
  collapsedCompanionStandby: "Memory AI standby",
  collapsedCompanionDegraded: "Memory AI degraded",
  openSystemMonitor: "System Monitor",
});
