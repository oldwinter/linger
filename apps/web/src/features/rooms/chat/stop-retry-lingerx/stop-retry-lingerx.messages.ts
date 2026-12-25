import { defineMessages } from "@/i18n/messages";

export const stopRetryLingerxMessages = defineMessages("stopRetryLingerx", {
  stop: "Stop",
  stopping: "Stopping…",
  stopped: "Stopped",
  retryStop: "Retry stop",
  retryStopAria: "Retry stopping {name}'s task",
  stopNotDelivered: "Stop didn't go through. Retry.",
  stopTimedOut: "Stop didn't go through (no confirmation after 8s). Retry.",
  stoppingAnnouncement: "Stopping {name}'s task…",
  stoppedAnnouncement: "{name}'s task stopped.",
  retryAvailableAnnouncement:
    "Stop didn't go through for {name}. You can retry stopping.",
});
