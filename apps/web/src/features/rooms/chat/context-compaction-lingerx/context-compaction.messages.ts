import { defineMessages } from "@/i18n/messages";

export const contextCompactionMessages = defineMessages("contextCompaction", {
  compact: "Compact context now",
  saving: "Saving…",
  compacting: "Compacting…",
  busy: "Wait for the current reply to finish before compacting.",
  readOnly: "Context usage is read-only for this Agent.",
  suspended:
    "This session is asleep. Send a message to wake it before changing the threshold or compacting.",
  unsupported: "This runtime does not support context compaction.",
  threshold: "Auto-compact at",
  automatic: "Auto",
  percent: "{value}%",
  model: "Applies to this model on this Computer.",
  session: "Applies to this conversation after a reply finishes.",
  compacted: "Context compacted.",
  configured: "Threshold saved.",
  interrupted: "New input arrived. Compaction stopped.",
  unavailable: "No idle session is available. Try again after the next reply.",
  noThreshold: "Threshold settings are unavailable for this model.",
  nothing: "There is no context to compact yet.",
  failed: "Could not complete this request. Check the Computer connection.",
});
