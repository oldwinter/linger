import { defineMessages } from "@/i18n/messages";

export const localArenaStrings = defineMessages("localArena", {
  pageTitle: "Local Arena & Compute Mesh",
  pageSubtitle:
    "Compare real-world silicon performance, copy proven peer configs, and coordinate multi-host local inference.",
  hubTabLeaderboard: "Silicon Leaderboard",
  hubTabMesh: "Compute Mesh",
  hubTabAriaLabel: "Local Arena views",

  // 4-axis tabs
  axisTabsLabel: "Benchmark ranking axis",
  axisSpeed: "Pure Speed",
  axisEfficiency: "Efficiency",
  axisEndurance: "Thermal Endurance",
  axisAgent: "Real Agent Probe",

  // Filters
  filterHardwareLabel: "Hardware class",
  filterHardwareAll: "All hardware",
  filterHardwareApple: "Apple Silicon UMA",
  filterHardwareNvidia: "NVIDIA Discrete",
  filterHardwareAmd: "AMD Discrete",
  filterHardwareCpu: "CPU Only",
  filterModelLabel: "Model",
  filterModelAll: "All models",
  filterQuantLabel: "Quantization",
  filterQuantAll: "All quants",
  resetFilters: "Reset filters",
  refreshButton: "Refresh",

  // Leaderboard table
  leaderboardTitle: "Community Silicon Rankings",
  leaderboardCount: "{count} verified rigs",
  leaderboardEmptyTitle: "No benchmark entries match these filters",
  leaderboardEmptyHint:
    "Try clearing a filter or run an opt-in local benchmark to publish your anonymized silicon score.",
  leaderboardLoadError: "Could not load leaderboard rankings.",
  retryButton: "Try again",
  localRigEmptyTitle: "No local benchmark recorded yet",
  localRigEmptyHint:
    "Run a local benchmark on this computer to generate your Cyber Rig Card and personalized peer config recommendations.",
  rankColumn: "Rank",
  rigColumn: "Silicon & Config",
  scoreColumn: "Axis Score",
  metricsColumn: "Speed / Stability / Agent",
  badgesColumn: "Badges",
  tokPerSecUnit: "tok/s",
  tokPerWattUnit: "tok/s/W",
  prefillLabel: "Prefill {rate} tok/s",
  stabilityLabel: "Stability {score}%",
  agentScoreLabel: "Agent {score}%",
  throttledPill: "Throttled",
  steadyPill: "Thermal steady",
  slotsContextSummary: "{slots} slots · {ctx} ctx",
  pageSummary: "Showing {shown} of {total}",
  prevPage: "Previous",
  nextPage: "Next",

  // Badges
  badgeBandwidthMaximizer: "Bandwidth Maximizer",
  badgeEfficiencyKing: "Efficiency King",
  badgeThermalIronman: "Thermal Ironman",
  badgeToolPrecisionAce: "Tool Precision Ace",

  // Bottlenecks
  bottleneckHealthy: "Balanced & Healthy",
  bottleneckMemoryBw: "Memory Bandwidth Ceiling",
  bottleneckThermal: "Thermal Throttled",
  bottleneckVram: "VRAM Headroom Constrained",
  bottleneckKvCache: "KV Cache Saturated",
  bottleneckPrefill: "Prefill Compute Bound",
  bottleneckIdle: "Idle",

  // Copy My Config Recommender
  recommenderTitle: "Copy My Config",
  recommenderSubtitle: "Peer-verified configuration for {gpu} ({memoryGb} GB)",
  recommenderScopeExact: "Exact GPU peer match ({count} runs)",
  recommenderScopeTier: "Hardware tier match ({count} runs)",
  recommenderScopeClass: "Architecture match ({count} runs)",
  recommenderScopeHeuristic: "Bandwidth heuristic baseline",
  recommenderMedianDecode: "Median Decode",
  recommenderP90Decode: "P90 Decode",
  recommenderBestQuant: "Best Quant",
  recommenderSlots: "Recommended Slots",
  recommenderContext: "Context Window",
  recommenderKvQuant: "KV Quant",
  recommenderEngine: "Runtime Engine",
  copyConfigButton: "Copy Config",
  configCopiedButton: "Config Copied",
  applyConfigButton: "Apply Locally",

  // Cyber Rig Benchmark Card
  rigCardTitle: "Cyber Rig Benchmark Card",
  rigCardSubtitle: "Anonymized silicon summary · Zero PII or prompts",
  rigCardPercentileBadge: "P{percentile} standing",
  rigCardTopBadge: "Top {top}%",
  rigCardBottleneckLabel: "Dominant Bottleneck",
  rigCardSpeedBar: "Decode Throughput",
  rigCardEfficiencyBar: "Power Efficiency",
  rigCardEnduranceBar: "Thermal Stability",
  rigCardAgentBar: "Agent Probe Fidelity",
  rigCardCopyButton: "Copy Rig Card",
  rigCardCopiedButton: "Rig Card Copied",

  // Compute Mesh Pool
  meshSummaryTitle: "Multi-Host Compute Pool",
  meshSummarySubtitle:
    "LAN mDNS & Tailscale peer routing with automatic local failover.",
  meshOnlinePeers: "Online Peers",
  meshPoolFreeVram: "Aggregate Free Pool",
  meshActiveSlots: "Routed Active Slots",
  meshFailoverPolicy: "Failover Target",
  meshFailoverLocal: "Local Fallback Ready",
  meshFailoverRemote: "Routing to {peer}",
  meshPeersHeading: "Connected Local Computers",
  meshPeersEmpty: "No peer Local Computers discovered yet.",
  meshNoComputerTitle: "No local computer connected",
  meshNoComputerHint:
    "Connect a local computer in Settings → Computers to inspect multi-host Compute Mesh routing and Game-Mode Auto-Yield.",
  meshOpenComputers: "Open Computers",
  meshLoadError: "Could not load compute mesh topology.",

  // Peer status & transport
  transportLocal: "This Computer",
  transportMdns: "LAN mDNS",
  transportTailscale: "Tailscale",
  transportManual: "Manual Peer",
  circuitHealthy: "Healthy",
  circuitHalfOpen: "Half-Open Probe",
  circuitOpen: "Circuit Open",
  peerOffline: "Offline",
  peerThermalOk: "Cool",
  peerThermalHot: "Thermal Limit",
  peerRttLabel: "{rtt} ms RTT",
  peerMemoryLabel: "{free} free / {total}",
  peerQueueLabel: "{active}/{total} slots · {queued} queued",
  peerNoModelsLoaded: "No warm models",

  // Game-Mode Auto-Yield
  gameModeTitle: "Game-Mode Auto-Yield",
  gameModeSubtitle:
    "Automatically pauses local background models or migrates work to a healthy mesh peer during fullscreen games or GPU surges.",
  gameModeToggleLabel: "Enable Game-Mode Auto-Yield",
  gameModeStateStandby: "Standby",
  gameModeStateYielding: "Yielding",
  gameModeStateCooldown: "Cooling Down",
  gameModeStateDisabled: "Paused",
  gameModeCooldownBadge: "{seconds}s cooldown",
  gameModeActionPause: "Paused local background models",
  gameModeActionMigrate: "Migrated inference to {peer}",
  gameModeActionResume: "Resumed after cooldown",
  gameModeActionNone: "Monitoring GPU pressure",
  gameModeTriggerProcess: "Foreground workload: {process}",

  // Distributed Cluster Pool Preview
  clusterTitle: "Distributed Cluster Pool",
  clusterSubtitle:
    "Split oversized models across multiple Apple Silicon or NVIDIA hosts with VRAM budget verification.",
  clusterBackendMlx: "MLX Distributed",
  clusterBackendLlamaRpc: "llama.cpp RPC",
  clusterModePipeline: "Pipeline Parallel",
  clusterModeTensor: "Tensor Parallel",
  clusterBudgetValid: "VRAM Budget Verified",
  clusterBudgetInvalid: "Budget Verification Failed",
  clusterAggregateLabel:
    "{required} required / {usable} cluster usable ({pct}%)",
  clusterShardLayers: "Layers {start}–{end} ({count})",
  clusterShardBudget: "{assigned} / {budget} ({pct}%)",
  clusterEmpty:
    "Connect at least two peers to preview distributed model pooling.",
});
