import { defineMessages } from "@/i18n/messages";

/**
 * Localized source-disconnect diagnostic triage and redacted detail copy
 * for the global Automations list (`RoutineListRow`).
 */
export const automationSourceDiagnosticsMessages = defineMessages(
  "automationSourceDiagnostics",
  {
    categoryAuth: "Authorization failed",
    categoryTransient: "Service temporarily unavailable",
    categoryUnknown: "Source read failed",
    sourceBadge: "Source: {source}",
    summaryAuthWithSource:
      "Last run could not authorize {source}. Check the connection or reconnect it.",
    summaryAuthGeneric:
      "Last run could not verify source authorization. Check the connection or reconnect it.",
    summaryTransientWithSource:
      "Last run found {source} temporarily unavailable. Try again later—no need to reconnect yet.",
    summaryTransientGeneric:
      "Last run found the external service temporarily unavailable. Try again later—no need to reconnect yet.",
    summaryUnknownWithSource:
      "Last run could not read {source}. Expand technical details or try again later.",
    summaryUnknownGeneric:
      "Last run could not read this data source. Expand technical details or try again later.",
    summaryUnknownWithSourceNoDetails:
      "Last run could not read {source}. Try again later or check the connection.",
    summaryUnknownGenericNoDetails:
      "Last run could not read this data source. Try again later or check the connection.",
    showDetails: "View details",
    hideDetails: "Hide details",
    detailsHeading: "Last run diagnostic (redacted)",
  },
);
