import { defineMessages } from "@/i18n/messages";

/**
 * Fork-only copy for the Command Palette (Cmd+K) enhancement:
 * pinned frequent actions, offline local-result fallback notice, and browser
 * preference registry label.
 */
export const commandPaletteLingerxMessages = defineMessages(
  "commandPaletteLingerx",
  {
    pinnedSection: "Pinned",
    pinActionAria: "Pin {name}",
    unpinActionAria: "Unpin {name}",
    offlineLocalResultsNotice:
      "Server search is unavailable; showing local commands, settings, and cached items.",
    browserPreferenceLabel: "Pinned command palette actions",
  },
);
