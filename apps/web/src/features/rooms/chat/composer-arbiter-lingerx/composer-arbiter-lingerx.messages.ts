import { defineMessages } from "@/i18n/messages";

/**
 * Copy for Package B chrome polish:
 * - Room Header overflow items (Pinned messages, Side Chat, Working folder)
 * - Global Shell demoted notice chip
 * - Composer Single-Eave Notice Arbiter queue indicator
 * - Unified `+` Composer Menu & active selection chips
 * - Model popover Context usage trigger
 */
export const composerArbiterMessages = defineMessages(
  "composerArbiterLingerx",
  {
    // Unified `+` menu
    plusMenuAria: "Add attachments or composer tools",
    plusMenuInsertSection: "Insert",
    plusMenuControlsSection: "Controls & writing",
    plusMenuUploadFiles: "Upload files or images",
    plusMenuReferenceDoc: "Reference a document",
    plusMenuTemplates: "Insert a template",
    plusMenuTargetComputer: "Target computer",
    plusMenuPrivacyShield: "Privacy Shield & Airlock",
    plusMenuPrivacyActiveHint: "Active",
    plusMenuPrivacyPausedHint: "Paused",
    plusMenuPrivacyAttentionHint: "Needs review",
    plusMenuLocalJury: "Ask Local Jury",
    plusMenuExpandWriting: "Expand writing",
    plusMenuOptimizePrompt: "Refine wording",
    plusMenuUndoOptimize: "Undo wording refinement",

    // Active non-default selection chips (top strip inside composer)
    activeSelectionsRegion: "Active message options",
    clearTargetComputer: "Reset target computer to automatic",
    openPrivacyShieldChip: "Open Privacy Shield settings",
    privacyChipStrict: "Privacy: Strict",
    privacyChipPaused: "Privacy: Paused",
    privacyChipReview: "Privacy review",
    privacyChipDirect: "Direct cloud",

    // Model popover context usage link
    modelPopoverContextUsage: "Context usage",

    // Composer single-eave arbiter
    eaveRegionLabel: "Composer notice",
    eaveQueuedCount: {
      one: "+{count} more",
      other: "+{count} more",
    },
    eaveShowNextNotice: "Show next notice",
    eaveDismissNotice: "Dismiss notice",

    // Global shell demoted notice chip
    shellDemotedEngineeringLabel: "Engineering view available",
    shellDemotedEngineeringAction: "Switch",
    shellDemotedMeetingLabel: "Meeting recording active",

    // Room header overflow additions
    headerPinnedMessages: "Pinned messages",
    headerPinnedMessagesWithCount: "Pinned messages ({count})",
    headerWorkingFolderSection: "Workspace",
    headerWorkingFolder: "Working folder",
    headerNewSideChat: "New side chat",
    headerArchivedSideChats: "Archived side chats",
  },
);
