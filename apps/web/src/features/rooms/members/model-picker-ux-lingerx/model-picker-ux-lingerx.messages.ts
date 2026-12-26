import { defineMessages } from "@/i18n/messages";

/**
 * Fork-only copy for the Model Picker hover/focus capability detail card
 * (Everyday / Simple mode and Engineering / Expert mode) and pinned 1-4 badges.
 */
export const modelPickerUxMessages = defineMessages("modelPickerUxLingerx", {
  // Simple / Everyday fallback title
  simpleFallbackModelName: "Local model",
  simpleFallbackCloudModelName: "Cloud model",

  // Readiness & source status
  readinessReady: "Ready",
  readinessStarting: "Starting",
  readinessDownloading: "Downloading",
  readinessNeedsDownload: "Needs download",
  readinessNeedsAttention: "Needs attention",
  readinessUnavailable: "Unavailable",
  readinessCloud: "Cloud",
  readinessGateway: "Gateway",
  readinessOffline: "Offline",

  // Hardware fit badges (Simple & Expert)
  fitComfortable: "Fits smoothly",
  fitTight: "Tight fit",
  fitTooLarge: "Too large",
  bestForHostBadge: "Recommended",
  bestForHostExpertBadge: "Best for host",
  offlineHint:
    "This computer is offline. Selecting it applies when reconnected.",

  // Simple mode fluency tiers (jargon-free)
  fluencySilky: "Very fast",
  fluencySmooth: "Smooth",
  fluencyModerate: "Steady",
  fluencyStrained: "Slower on this device",

  // Simple mode capability chips
  capabilityVision: "Vision",
  capabilityTools: "Tools",
  capabilityReasoning: "Reasoning",
  capabilityCoding: "Coding",
  capabilityMultilingual: "Multilingual",
  capabilitiesAria: "Model capabilities",

  // Expert mode telemetry labels
  metricContext: "Context",
  metricMaxOutput: "Max output",
  metricScale: "Parameters",
  metricPrecision: "Precision",
  metricMemory: "Memory",
  metricSpeed: "Speed",
  metricSource: "Source",
  metricReasoning: "Thinking",
  metricPosture: "Posture",

  // Expert mode value formatters
  valueContextTokens: "{value} tokens",
  valueActiveParams: "{total} ({active})",
  valueQuantWithBpw: "{quant} · {bpw} bpw",
  valueBpwOnly: "{bpw} bpw",
  valueMemoryWithHostRam: "{memory} + {hostRam}",
  valueMemoryWithTotalRam: "{memory} / {totalRam}",
  valueMeasuredSpeed: "{value} tok/s",
  valueEstimatedSpeed: "~{value} tok/s est.",
  valuePostureSummary: "{context} · {slots} slots",
  valuePostureSingleSlot: "{context} · 1 slot",
  valueLinkApi: "API",
  valueLinkSubscription: "Subscription",
  valueDegraded: "Stepped down",
  valueMemoryPressureHigh: "High memory pressure",
  valueMemoryPressureSoft: "Memory tight",
  valueHybridOffload: "Hybrid offload",
  valueCpuOffload: "CPU offload",
  valueArchMoe: "MoE",
  valueArchDense: "Dense",
  valueReasoningLevels: "{count} levels",
  valueReasoningSupported: "Supported",
});
