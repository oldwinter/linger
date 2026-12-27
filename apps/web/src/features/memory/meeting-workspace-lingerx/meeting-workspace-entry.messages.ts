import { defineMessages } from "@/i18n/messages";

/**
 * Tiny static entry messages imported directly by thin mount points so the
 * full workspace dictionary stays inside the lazy meeting-workspace chunk.
 */
export const meetingWorkspaceEntryMessages = defineMessages(
  "meetingWorkspace",
  {
    memoTab: "Memo",
    splitViewToggle: "Side-by-side",
    splitViewExit: "Single view",
    shareAction: "Share",
    privacyPillLocal: "Local transcription",
    privacyPillCloud: "Cloud transcription",
    privacyPillPrivate: "Private memo",
  },
);
