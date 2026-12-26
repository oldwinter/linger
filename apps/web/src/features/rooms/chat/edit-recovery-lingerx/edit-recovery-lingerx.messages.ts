import { defineMessages } from "@/i18n/messages";

/**
 * Plain-language copy for lossless edit-target recovery when an edited queued
 * message or outbound draft disappears, expires, or loses compose permission.
 */
export const editRecoveryLingerxMessages = defineMessages(
  "editRecoveryLingerx",
  {
    tier1NoticeRegionAria: "Edit exited and saved to draft",
    tier2NoticeRegionAria: "Recovered unsaved edit",
    tier1NoticeNavigated: "Your previous edit was saved to the draft",
    tier2HeadingNavigated:
      "Your previous edit was kept without overwriting your draft",
    tier1NoticeRemoved:
      "Original message was removed — exited editing and kept your changes as a draft",
    tier1NoticeOutbound:
      "Draft card is no longer editable — exited editing and kept your changes as a draft",
    tier2HeadingExistingDraftRemoved:
      "Original message was removed — kept your unsaved edit without overwriting your draft",
    tier2HeadingExistingDraftOutbound:
      "Draft card is no longer editable — kept your unsaved edit without overwriting your draft",
    tier2HeadingReadOnlyRemoved:
      "This Room is read-only — exited editing and kept your unsaved edit here",
    tier2HeadingReadOnlyOutbound:
      "This Room is read-only — exited draft editing and kept your unsaved changes here",
    sourceQueuedLabel: "Queued message",
    sourceOutboundLabel: "Outbound draft",
    appendToDraftAction: "Append to draft",
    copyAction: "Copy",
    copiedAction: "Copied",
    discardAction: "Discard",
    dismissNoticeAria: "Dismiss draft recovery notice",
  },
);
