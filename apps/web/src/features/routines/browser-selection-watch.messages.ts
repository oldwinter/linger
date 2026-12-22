import { defineMessages } from "@/i18n/messages";

/**
 * Fork-owned copy for BrowserSelectionWatchPanel relocate guidance and
 * accessible region controls (backed by
 * `lingerx/selection-watch-lingerx.zh-CN.json`).
 */
export const selectionWatchLingerxMessages = defineMessages(
  "selectionWatchLingerx",
  {
    relocateHintMultiSelect: "Select a highlighted region in the preview.",
    relocateHintNone: "No selectable regions are available in this preview.",
    relocateHintSingleConfirm:
      "This read-only preview only offers {region}. Click {region} in the preview to confirm the sample selection.",
    relocateHintSingleRestore:
      "Click {region} in the preview to restore the sample selection.",
    targetConfirmAria:
      "{region}, {value}. Click to confirm the sample selection",
    targetRestoreAria:
      "{region}, {value}. Click to restore the sample selection",
    targetRestoreBadge: "Click to restore",
    targetSelectableBadge: "Selectable",
    targetSelectedAria: "{region}, {value}, selected",
    targetUnselectedAria: "{region}, {value}, not selected",
  },
);
