import { defineMessages } from "@/i18n/messages";

/**
 * Copy for L2 Restart-Resume Recovery pills, details, and inline Resume controls
 * in Room and Thread run status surfaces.
 */
export const restartResumeMessages = defineMessages("restartResume", {
  autoResumedPill: "Restarted \u00b7 Auto-resumed",
  autoResumedPillAttempt: "Restarted \u00b7 Auto-resumed ({attempt}/{max})",
  manualResumedPill: "Resumed",
  causeProcessInterrupted: "Interrupted by unexpected restart",
  causeUpdateInstall: "Interrupted by update",
  causeHostRestart: "Interrupted by host disconnect",
  causeManualQuit: "Paused when LingerX quit",
  causeGeneric: "Interrupted by restart",
  priorRunReference: "Continuing from run {runId}",
  noticeInterrupted: "Interrupted by restart",
  noticePausedOnQuit: "Paused on quit",
  noticeCapExhausted: "Auto-resume paused after repeated interruption",
  resumeAction: "Resume",
  resumeAnywayAction: "Resume anyway",
  resumeAgentAria: "Resume {name}'s interrupted run",
  resuming: "Resuming\u2026",
  resumed: "Resumed",
  alreadyResumed: "Already resumed",
  alreadyActive: "Already running",
  notResumable: "Cannot resume",
  resumeFailed: "Resume failed. Try again.",
});
