import { defineMessages } from "@/i18n/messages";

export const liveRunCalmMessages = defineMessages("liveRunCalm", {
  progressLabel: "Step progress",
  progressSummary: "{completed} of {total} steps done",
  progressAllDone: "All {total} steps completed",
  stageNarrativeQueued: "Waiting for the local model queue to clear\u2026",
  stageNarrativeThinking:
    "Reviewing your request and planning the next move\u2026",
  stageNarrativeTools: "Working through the required tools\u2026",
  stageNarrativeWriting: "Drafting the reply\u2026",
  calmRetryingAttempt: "Retrying automatically (attempt {attempt})",
  calmRetryingGeneric: "Reconnecting automatically\u2026",
  calmTidyingContext: "Tidying long conversation notes",
  calmActionsCount: {
    one: "1 action completed",
    other: "{count} actions completed",
  },
  showTechnicalDetails: "Run details",
  hideTechnicalDetails: "Hide details",
  technicalDetailsRegionAria: "Technical run metrics",
  expertUsageTokens: "{tokens} tokens",
  expertCacheWarming: "Context cache rebuilding",
});
