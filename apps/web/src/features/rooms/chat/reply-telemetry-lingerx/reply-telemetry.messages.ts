import { defineMessages } from "@/i18n/messages";

/**
 * Copy for the compact inference telemetry footer under Assistant replies,
 * its hover/click breakdown popover, and display visibility settings.
 */
export const replyTelemetryMessages = defineMessages("replyTelemetryLingerx", {
  // Compact single-line segments (professional units unified across modes).
  cacheHit: "Cache {percent}%",
  ttftInline: "TTFT {duration}",
  stepCount: { one: "{count} step", other: "{count} steps" },
  toolCount: { one: "{count} tool", other: "{count} tools" },

  // Accessibility labels.
  regionAria: "Reply inference telemetry",
  triggerDetailsAria: "Show inference details",
  popoverTitle: "Inference details",

  // Detail popover sections and rows.
  sectionTokens: "Tokens",
  tokenInput: "Input",
  tokenOutput: "Output",
  tokenReasoning: "Thinking",
  tokenCacheRead: "Cache read",
  tokenCacheWrite: "Cache write",
  tokenTotal: "Total",

  sectionTiming: "Timing & speed",
  durationTotal: "Total time",
  ttftLabel: "TTFT",
  firstBlockLabel: "First block",
  decodeDuration: "Decode time",
  generationSpeed: "Speed",
  cacheHitRate: "Cache hit",
  stepsAndTools: "Steps & tools",

  sectionRuntime: "Runtime",
  modelLabel: "Model",
  engineLabel: "Engine",
  localityLocal: "Local",
  localityRemote: "Remote",
  liveUpdating: "Updating…",
  viewTrace: "View Trace",

  // Settings & browser preferences.
  browserPreferenceLabel: "Reply inference stats display",
  settingLabel: "Reply inference stats",
  settingDescription:
    "Show token counts, latency, tok/s, and cache hit rate beneath assistant replies.",
  visibilityAlways: "Always show (all models)",
  visibilityLocalOnly: "Local models only",
  visibilityHover: "Show on hover",
  visibilityHidden: "Hidden",
});
