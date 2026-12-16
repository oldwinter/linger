import { defineMessages } from "@/i18n/messages";

/**
 * Execution history drawer (`routine_runs`) and live run cancellation copy.
 */
export const routineRunsMessages = defineMessages("routineRuns", {
  drawerTitle: "Run history",
  drawerSubtitle: "Recent executions for “{name}”",
  refresh: "Refresh",
  loading: "Loading run history…",
  loadFailed: "Could not load run history.",
  emptyTitle: "No runs recorded yet",
  emptyBody:
    "Executions appear here once this Automation fires on schedule, by event, or when run manually.",
  loadMore: "Load older runs",
  loadingMore: "Loading…",
  // Trigger kinds
  triggerScheduled: "Scheduled",
  triggerManual: "Manual",
  triggerOnceWait: "Event wait",
  triggerWatchPr: "PR watch",
  triggerWebhook: "Webhook",
  triggerAppListener: "App listener",
  triggerEventListener: "Event listener",
  triggerUnknown: "Triggered",
  // Run statuses
  statusRunning: "Running",
  statusCanceling: "Canceling…",
  statusSucceeded: "Succeeded",
  statusFailed: "Failed",
  statusSkippedPrecheck: "Skipped (precheck)",
  statusSkippedOverlap: "Skipped (overlap)",
  statusSkippedInactive: "Skipped (inactive)",
  statusSkippedMissedGrace: "Skipped (missed grace)",
  statusSkippedClosed: "Skipped (closed)",
  statusSkippedQuiet: "Quiet (no change)",
  statusFailedMissingSource: "Source disconnected",
  statusCanceled: "Canceled",
  statusUnknown: "Unknown",
  // Run metadata
  durationSeconds: "{count}s",
  durationMinutes: "{minutes}m {seconds}s",
  durationHours: "{hours}h {minutes}m",
  inProgressDuration: "Running ({elapsed})",
  foldedEventsBadge: {
    one: "Folded {count} follow-up event",
    other: "Folded {count} follow-up events",
  },
  triggerPayloadLabel: "Trigger",
  summaryLabel: "Summary",
  errorLabel: "Error",
  lastQuietRunBanner:
    "Last quiet run: {when} — ran normally with no chat notification.",
  reconnectSourceLink: "Reconnect or troubleshoot source",
  externalDeliveryPending: "Delivery pending",
  externalDeliveryDelivered: "Delivered externally",
  externalDeliveryFailed: "Delivery failed",
  externalDeliveryBlockedAirgap: "Delivery blocked (Air-Gapped)",
  externalDeliveryBlockedForbidden: "Delivery blocked (unauthorized)",
  externalDeliveryDetailLabel: "External delivery",
  // Cancel action
  cancelRunAction: "Cancel run",
  cancelingRun: "Canceling…",
  cancellationRequestedBadge: "Cancellation requested",
  cancelRunSucceededToast: "Run canceled.",
  cancelRunAcceptedToast:
    "Cancellation requested. Waiting for the active run to finish stopping.",
  cancelRunFailed: "Could not cancel this run.",
});
