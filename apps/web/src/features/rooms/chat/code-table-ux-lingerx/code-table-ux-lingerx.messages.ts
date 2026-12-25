import { defineMessages } from "@/i18n/messages";

/**
 * Fork-only copy for Feature Wave 2A (F1):
 * rich-text chat table copy and long code block word-wrap toggle.
 */
export const codeTableUxMessages = defineMessages("codeTableUxLingerx", {
  copyTable: "Copy table",
  copiedTable: "Copied",
  copyTableFailed: "Copy failed",
  copyTableAria: "Copy table as rich text",
  copiedTableAria: "Table copied",
  copyTableFailedAria: "Could not copy table",
  wrapCodeLines: "Wrap lines",
  scrollCodeHorizontally: "Scroll horizontally",
  wrapCodeLinesAria: "Wrap long code lines",
  scrollCodeHorizontallyAria: "Scroll code horizontally",
  browserPreferenceLabel: "Code block line wrapping",
});
