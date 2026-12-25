import { defineMessages } from "@/i18n/messages";

/** Expandable live run plan and steer panel docked inside the status bar. */
export const liveRunCapsuleMessages = defineMessages("liveRunCapsule", {
  expandDetails: "Expand live run details",
  collapseDetails: "Collapse live run details",
  stepProgress: "{completed}/{total}",
  backToCurrentStep: "Back to current step",
  noPlanYet: "No step plan published yet.",
  steerLabel: "Steer or follow up with {name}",
  steerPlaceholder: "Guide {name} with a follow-up…",
  steerAction: "Steer",
  steerSending: "Sending…",
  steerSent: "Follow-up sent to {name}.",
  steerFailed: "Could not send follow-up. Try again.",
  phaseStepperAria: "Live execution phase",
  phaseQueued: "Local wait",
  phaseThinking: "Thinking",
  phaseTools: "Tools",
  phaseToolsCount: "Tools ({count})",
  phaseWriting: "Writing",
  retryBadgeAttempt: "Retrying · attempt {attempt}",
  retryBadgeAttemptHttp: "Retrying · attempt {attempt}, HTTP {status}",
  retryBadgeGeneric: "Retrying model request",
  compactionBadge: "Compacting context",
  liveUsageTokens: "{tokens} tok",
  liveUsageSteps: {
    one: "{count} step",
    other: "{count} steps",
  },
  liveUsageTools: {
    one: "{count} tool",
    other: "{count} tools",
  },
  liveUsageKvDegraded: "KV degraded",
});
