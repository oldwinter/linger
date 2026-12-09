import { defineMessages } from "@/i18n/messages";

/** Inline Nightly Wiki Lint strip inside knowledge documents. */
export const wikiLintMessages = defineMessages("wikiLint", {
  title: "Nightly Wiki Lint",
  regionLabel: "Nightly Wiki Lint checks",
  itemCount: {
    one: "{count} check",
    other: "{count} checks",
  },
  allDismissed: "All lint items dismissed",
  expand: "Show checks",
  collapse: "Hide checks",
  severityHigh: "High",
  severityMedium: "Medium",
  checkedBy: "Checked by {model}",
  jumpToSource: "Jump to source",
  requestFix: "Request fix",
  fixRequested: "Fix requested",
  fixPromptCopied: "Fix prompt copied",
  fixPromptCopyUnavailable: "Copy unavailable in this browser",
  dismiss: "Dismiss",
  restoreDismissed: "Restore dismissed",
  restoreDismissedCount: {
    one: "Restore {count} dismissed",
    other: "Restore {count} dismissed",
  },
});
