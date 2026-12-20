import { defineMessages } from "@/i18n/messages";

/**
 * Fork-owned Live Center failed-run dismissal, stopped-stage wording, and
 * past-tense quota reset messages (backed by `lingerx/live-center-dismiss.zh-CN.json`).
 */
export const liveCenterDismissMessages = defineMessages(
  "liveCenterDismissLingerx",
  {
    dismissFailedRun: "Dismiss",
    dismissingFailedRun: "Dismissing…",
    dismissFailedRunAria: "Dismiss failure alert for {name}",
    dismissAllFailedRuns: "Dismiss all failed ({count})",
    dismissingAllFailedRuns: "Dismissing…",
    dismissAllFailedRunsAria: "Dismiss all {count} failed run alerts",
    dismissFailedRunsError:
      "Could not dismiss the failed run alert. Try again.",
    failureQuotaAlreadyResetAt: "Quota reset at {time}",
    failedStageResponding: "Stopped while replying",
    failedStageThinking: "Stopped while thinking",
    failedStageRunning: "Stopped while running",
    failedStageQueued: "Stopped while queued",
    failedStagePlanning: "Stopped while planning",
    failedStageSearching: "Stopped while searching",
    failedStageWriting: "Stopped while writing",
    failedStageWaitingTool: "Stopped while waiting on tool",
  },
);
