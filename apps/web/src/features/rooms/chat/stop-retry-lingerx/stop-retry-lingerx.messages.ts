import { defineMessages } from "@/i18n/messages";

export const stopRetryLingerxMessages = defineMessages("stopRetryLingerx", {
  stop: "Stop",
  stopping: "Stopping…",
  stopped: "Stopped",
  retryStop: "Retry stop",
  retryStopAria: "Retry stopping {name}'s task",
  stopNotDelivered: "Stop didn't go through — not confirmed yet. Retry.",
  stopTimedOut: "No stop confirmation after 8s. Retry stop.",
  stoppingAnnouncement: "Stopping {name}'s task…",
  stoppedAnnouncement: "{name}'s task stopped.",
});
