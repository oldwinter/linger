import { defineMessages } from "@/i18n/messages";

/** Local Compute Mesh & Game Mode Auto-Yield controls on a Local Computer. */
export const computeMeshMessages = defineMessages("computeMesh", {
  sectionTitle: "Compute Mesh & Game Mode",
  sectionSubtitle:
    "View local GPU peers and automatically yield local model memory when a full-screen game or heavy foreground app runs.",
  refresh: "Refresh",
  loading: "Loading Compute Mesh status…",
  loadError: "Could not load Compute Mesh status.",
  updateError: "Could not update Game Mode setting.",
  retry: "Retry",
  statusOnline: "Mesh live",
  statusOffline: "Computer offline",
  statusFallback: "Local fallback",
  gameModeTitle: "Game Mode Auto-Yield",
  gameModeDescription:
    "Automatically pauses background jobs, reroutes inference to another peer, or frees GPU memory when a game or heavy creative app takes focus.",
  gameModeToggleLabel: "Toggle Game Mode Auto-Yield",
  gameModeStateNormal: "Standing by",
  gameModeStateDisabled: "Off",
  gameModeStateYielding: "Yielding GPU",
  gameModeStateCooldown: "Cooling down",
  gameModeStateActive: "Active",
  gameModeActionNone: "No active yield",
  gameModeActionPausedBackground: "Background jobs paused",
  gameModeActionRerouted: "Rerouted to peer",
  gameModeActionResumedAfterCooldown: "Resumed after cooldown",
  gameModeActionUnloaded: "Local models unloaded",
  gameModeActionOther: "Custom yield policy active",
  gameModeTrigger: "Detected foreground app: {process}",
  gameModeCooldown: "Cooldown remaining: {seconds}s",
  gameModeReroutedPeer: "Rerouted peer: {peer}",
  gameModeGpuUtilization: "GPU utilization: {pct}%",
  peersHeading: "Mesh peers",
  peersCount: {
    one: "{count} peer",
    other: "{count} peers",
  },
  peersEmpty:
    "No mesh peers reported yet. Connect this computer to see its live local peer and Tailscale mesh nodes.",
  peerLocalBadge: "This computer",
  peerHealthy: "Healthy",
  peerUnhealthy: "Unreachable",
  peerThermalThrottled: "Thermal throttled",
  peerVram: "{free} / {total} GB free VRAM",
  peerLatency: "{ms} ms",
  peerSlots: "{active}/{max} slots",
  peerFailoverTarget: "Failover target",
  meshVramTitle: "Aggregate Mesh VRAM",
  meshVramSummary:
    "{free} GB free · {used} / {total} GB used ({online} online)",
  meshVramAria:
    "Aggregate mesh VRAM: {used} GB used of {total} GB across {online} online peers",
  meshVramFreeSegment: "Free Mesh VRAM",
  meshVramPeerUsed: "{name} (used)",
  gameModeActiveBannerTitle: "Auto-Yield active",
});
