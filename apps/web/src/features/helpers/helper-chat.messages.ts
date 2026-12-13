import { defineMessages } from "@/i18n/messages";

/**
 * Minimal copy used inside the Room Chat static closure (message rows and the
 * archived helper composer banner). Kept separate from shell/dialog messages
 * so Room Chat stays strictly within its static Brotli bundle budget.
 */
export const helperChatMessages = defineMessages("helpers", {
  archivedHelpersHint:
    "Archived helpers stop receiving new work or reminders. History remains searchable and read-only.",
  restoreHelperAction: "Restore helper",
  saveSnippetAction: "Save to helper",
});
