import { defineMessages } from "@/i18n/messages";

/**
 * Fork-only copy for Feature Discovery Round 2 N1:
 * Focus Writing Sheet and customizable send shortcut (Enter vs Cmd/Ctrl+Enter).
 */
export const composerWritingUxMessages = defineMessages(
  "composerWritingUxLingerx",
  {
    // Send shortcut preference (Settings & composer toolbar)
    sendShortcutSettingLabel: "Send shortcut",
    sendShortcutSettingDescription:
      "Choose whether Enter sends your message or inserts a new line. IME composition is always protected.",
    sendShortcutOptionEnter: "Enter (Shift+Enter for new line)",
    sendShortcutOptionModEnter: "{modEnter} (Enter for new line)",
    sendShortcutToggleAria:
      "Message shortcut: {current}. Click to switch to {next}",
    sendShortcutToggleTitle:
      "Active key: {current} · click to switch to {next}",
    sendButtonTitle: "Send ({shortcut})",
    deliveryModeSwitchToQueueNoShortcut: "Switch to Queue",
    newlineHint: "{newlineKey} for new line",

    // Focus Writing Sheet
    expandWritingLabel: "Expand writing",
    expandWritingTitle: "Expand writing ({shortcut})",
    focusSheetTitle: "Focus writing",
    focusSheetDescription:
      "Draft long messages with comfortable space. Press Esc to return with your text and cursor intact.",
    collapseWritingLabel: "Collapse writing",
    collapseWritingTitle: "Collapse writing (Esc)",
    characterCount: "{count} / {limit}",
    characterCountAria: "{count} of {limit} characters",

    // Browser preferences registry label
    browserPreferenceLabel: "Message send shortcut",
  },
);
