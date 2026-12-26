import { defineMessages } from "@/i18n/messages";

export const receiptNetworkMessages = defineMessages("receiptNetwork", {
  label: "Network activity",
  proxySummary: "Destination unknown",
  unknown: "The destination is unknown.",
  otherUnknown: "Another destination is unknown.",
  received: "Received {traffic}",
  receivedUnknown: "Received {traffic} · Route unknown",
  hosts: "Hosts: {hosts}",
  proxyObserved: "The local proxy's final destination is unknown.",
  proxyDetails:
    "{sent} reached the local proxy. The final destination is unknown.",
  proxyEstimate:
    "About {sent} reached the local proxy. The final destination is unknown.",
  confirmed: "Confirmed outbound {traffic}",
});

export const receiptSandboxMessages = defineMessages("receiptSandbox", {
  available: "Current runtime sandbox: {backend} available",
  degraded: "Current runtime sandbox: Unavailable",
  degradedWithReason: "Current runtime sandbox: Unavailable ({reason})",
  unverified: "Current runtime sandbox: Enforcement unverified",
  reasonHelperMissing: "helper missing",
  reasonNestedSandbox: "nested sandbox",
  reasonUnavailable: "unavailable",
  reasonUnsupportedKernel: "unsupported kernel",
  reasonUnsupportedOs: "unsupported OS",
});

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

  // Visibility preference controls & recovery toast.
  visibilityTitle: "Message action receipts",
  visibilityDescription:
    "Choose when to show the summary bar under Agent replies. Background network monitoring always stays active.",
  visibilityMenuAria: "Action receipt display options",
  visibilityFooterLabel: "Display: {mode}",
  visibilityAlways: "Always show",
  visibilityAlwaysShort: "Always",
  visibilityAlwaysHint: "Show under every multi-step Agent reply.",
  visibilityAlwaysMenuHint: "Show on every multi-step reply",
  visibilityEgressOnly: "Off-device only",
  visibilityEgressOnlyShort: "Off-device",
  visibilityEgressOnlyHint:
    "Show only when traffic or connector writes leave this device. Local 0 B turns stay hidden.",
  visibilityEgressOnlyMenuHint: "Hide 0 B local-only turns",
  visibilityHidden: "Hidden",
  visibilityHiddenMenu: "Hide action receipts",
  visibilityHiddenHint:
    "Hide in chat. Network activity keeps recording normally.",
  visibilityHiddenMenuHint: "Network activity keeps recording",
  toastEgressOnly:
    "Showing action receipts only for off-device traffic. Re-enable anytime in Settings → System → Network activity or composer Network activity.",
  toastHidden:
    "Action receipts hidden in chat. Re-enable anytime in Settings → System → Network activity or composer Network activity.",
  toastUndo: "Undo",
});

export const receiptOutcomeMessages = defineMessages("receiptOutcomes", {
  results: "Step results",
  failed: "{count} failed",
  declined: "{count} declined",
  unconfirmed: "{count} unconfirmed",
  succeeded: "{count} succeeded",
  readAttempts: "Read attempts",
  writeAttempts: "Write / send attempts",
  noExclusions: "None confirmed",
});
