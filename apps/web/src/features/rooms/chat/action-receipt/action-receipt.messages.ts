import { defineMessages } from "@/i18n/messages";

/**
 * Beginner-friendly copy for the tail-of-message Semantic Action Receipt
 * linked to LingerX Network Activity monitoring.
 */
export const actionReceiptMessages = defineMessages("actionReceipt", {
  // Compact 1-line summary clauses.
  summaryRead: "Read {summary}",
  summaryWrote: "Wrote/Sent {summary}",
  summaryWroteNone: "Read-only",
  summaryUntouched: "Untouched: {summary}",
  summaryOutbound: "Outbound {traffic}",
  summaryOutboundUnavailable: "Outbound traffic unavailable",

  // Expanded 4-row labels.
  labelRead: "Read",
  labelWrote: "Wrote / Sent",
  labelUntouched: "Untouched",
  labelOutbound: "Outbound traffic",

  // Structured read source categories.
  readSourceFiles: { one: "{count} file", other: "{count} files" },
  readSourceSearch: {
    one: "{count} web search",
    other: "{count} web searches",
  },
  readSourceWeb: { one: "{count} web page", other: "{count} web pages" },
  readSourceMessages: { one: "{count} message", other: "{count} messages" },
  readSourceTools: {
    one: "{count} tool lookup",
    other: "{count} tool lookups",
  },
  readSourceNone: "Conversation context only",

  // Structured write / outbound categories.
  wroteFiles: { one: "{count} file edit", other: "{count} file edits" },
  wroteMessages: { one: "{count} message", other: "{count} messages" },
  wroteCommands: { one: "{count} command", other: "{count} commands" },
  wroteImages: { one: "{count} image", other: "{count} images" },
  wroteDelegations: { one: "{count} sub-task", other: "{count} sub-tasks" },
  wroteAppAction: "{app} ({count})",
  wroteAppActionSingle: "{app}",
  wroteNone: "Nothing modified or sent",

  // Deterministic untouched guarantees.
  untouchedLocalFiles: "local files",
  untouchedExternalMessages: "external messages",
  untouchedSystemCommands: "system commands",
  untouchedOffDevice: "off-device uploads",
  untouchedNone: "All action scopes used",

  // Network activity details.
  outboundZeroLocal: "0 B (stayed on this device)",
  outboundSummary: "{sent} sent · {received} received",
  outboundEstimatedSuffix: " (est.)",
  outboundDestinations: "Destinations: {hosts}",
  openNetworkActivity: "Network activity",

  // Accessibility, punctuation, and footer metadata.
  receiptRegionAria: "Action receipt",
  toggleExpandAria: "Show action receipt details",
  toggleCollapseAria: "Hide action receipt details",
  listSeparator: ", ",
  stepCount: { one: "{count} step", other: "{count} steps" },
});
