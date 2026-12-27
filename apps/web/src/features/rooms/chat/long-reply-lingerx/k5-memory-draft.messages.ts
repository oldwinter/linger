import { defineMessages } from "@/i18n/messages";

/**
 * Copy for progressive long-reply folding and composer draft recovery notices.
 * Loaded only by lazy K5 modules so Room Chat's static JS closure stays lean.
 */
export const k5MemoryDraftMessages = defineMessages("k5MemoryDraftLingerx", {
  expandLongReply: "Show full reply (about {count} characters)",
  collapseLongReply: "Collapse long reply",
  longReplyPreviewLabel: "Long reply preview",
  draftClearedNotice: "Draft cleared",
  undoClearDraft: "Undo",
  draftRestoredNotice: "Restored your unsent draft",
  clearRestoredDraft: "Clear",
  draftMemoryOnlyNotice:
    "Browser storage is full. This draft is kept on this page only and may be lost on refresh.",
  copyDraftBackup: "Copy backup",
  draftBackupCopied: "Copied",
  dismissDraftNotice: "Dismiss notice",
});
