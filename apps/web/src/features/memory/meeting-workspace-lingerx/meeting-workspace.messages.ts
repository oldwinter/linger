import { defineMessages } from "@/i18n/messages";

/**
 * Full English dictionary for the lazy-loaded 3-view meeting workspace,
 * non-destructive transcript corrector, privacy-first share modal, and
 * bilingual summary template manager.
 */
export const meetingWorkspaceMessages = defineMessages("meetingWorkspace", {
  // Memo panel & live recording memo
  memoSectionLabel: "Private meeting memo",
  memoPrivateBadge:
    "Only visible to you · Excluded from shared summaries by default",
  memoPlaceholder:
    "Jot down private thoughts, follow-ups, or context for this meeting…",
  memoLivePlaceholder:
    "Write private notes while recording. Saved automatically to this meeting…",
  memoSaveButton: "Save memo",
  memoStatusSaved: "Saved",
  memoStatusSaving: "Saving…",
  memoStatusUnsaved: "Unsaved changes",
  memoStatusReady: "Private notes ready",
  memoCharCount: "{count} / {max}",
  memoConflictBanner:
    "This memo changed in another tab or device. Choose how to resolve without losing your draft.",
  memoConflictViewServer: "View server latest",
  memoConflictHideServer: "Hide server latest",
  memoConflictPullLatest: "Pull server latest",
  memoConflictOverwrite: "Overwrite with my draft",
  memoConflictServerHeading: "Latest version on server (v{version})",
  memoConflictEmptyServer: "The server copy is currently empty.",
  memoUnsupportedHint:
    "Private memo storage is unavailable on this server version.",

  // Privacy-first share dialog
  shareDialogTitle: "Share meeting summary",
  shareDialogDescription:
    "Export a clean summary or send it directly to an authorized Room.",
  sharePrivacyBannerExcluded:
    "Private memo hidden automatically — only sharing meeting summary",
  sharePrivacyBannerIncluded:
    "Your private memo will be appended to this shared copy",
  shareIncludeMemoLabel: "Include my private memo in this share",
  shareIncludeMemoHint:
    "Off by default. Other participants never see your private memo unless you turn this on.",
  shareFormatLabel: "Export format",
  shareFormatMarkdown: "Markdown",
  shareFormatJson: "JSON",
  shareCopyAction: "Copy",
  shareDownloadAction: "Download",
  shareCopiedStatus: "Copied to clipboard",
  shareDownloadedStatus: "Downloaded",
  shareRoomSectionLabel: "Send to a Room",
  shareRoomPlaceholder: "Choose a Room",
  shareRoomLoading: "Loading Rooms…",
  shareRoomEmpty: "No Rooms available",
  shareSendToRoomAction: "Send to Room",
  shareSentToRoomStatus: "Shared to {room}",
  shareMemoStrippedNotice:
    "Private-memo content was automatically stripped from the shared summary.",
  shareWithMemoUnsupportedError:
    "This server version does not support sharing with your private memo yet.",

  // Transcript corrector
  transcriptModeLabel: "Transcript mode",
  transcriptModeReading: "Reading",
  transcriptModeCorrecting: "Correcting",
  transcriptCorrectorLabel: "Transcript correction workspace",
  transcriptOriginalSafeHint:
    "Original audio transcript stays preserved. Every change can be compared or restored.",
  transcriptCompareOriginal: "Compare original",
  transcriptHideOriginal: "Hide original",
  transcriptResetAll: "Reset to original",
  transcriptResetConfirmTitle: "Reset transcript to original?",
  transcriptResetConfirmBody:
    "This clears your text corrections, splits, and merges and restores the original speech transcript.",
  transcriptResetConfirmAction: "Reset transcript",
  transcriptSegmentEdit: "Edit text",
  transcriptSegmentSave: "Save line",
  transcriptSegmentSplit: "Split",
  transcriptSegmentMerge: "Merge with next",
  transcriptSegmentEditedBadge: "Edited",
  transcriptSegmentSelfBadge: "You",
  transcriptSplitTitle: "Split segment",
  transcriptSplitFirstLabel: "First part",
  transcriptSplitSecondLabel: "Second part",
  transcriptSplitApply: "Apply split",
  transcriptOriginalColumnTitle: "Original transcript (read-only)",
  transcriptEmptySegments: "No transcript segments available yet.",
  transcriptConflictBanner:
    "The transcript changed elsewhere. Your draft is kept — refresh to load the latest version.",
  transcriptConflictRefresh: "Refresh latest",
  transcriptSeekTimestamp: "Jump recording to {time}",
  transcriptDefaultSpeaker: "Speaker",

  // Speaker popover
  speakerPopoverLabel: "Speaker settings",
  speakerScopeLabel: "Apply change to",
  speakerScopeSingle: "This segment only",
  speakerScopeMeeting: "Rename across meeting ({count})",
  speakerNameLabel: "Display name",
  speakerNamePlaceholder: "Enter speaker name",
  speakerThisIsMeLabel: "This is me",
  speakerThisIsMeHint:
    "Remember your name for future meetings when this speaker slot appears.",
  speakerContactLabel: "Link Wiki contact",
  speakerContactNone: "No linked contact",
  speakerAssignTargetLabel: "Assign speaker",
  speakerApplyAction: "Apply",
  speakerResetDefault: "Reset to default",
  speakerNameRequired: "Display name must be between 1 and 120 characters.",

  // Summary controls & empty state
  summaryControlsLabel: "Summary controls",
  summaryTemplateLabel: "Template",
  summaryTemplatePinnedGroup: "Pinned favorites",
  summaryTemplateBuiltinGroup: "Built-in templates",
  summaryTemplateCustomGroup: "Custom templates",
  summaryTemplateManageAction: "Customize templates & preferences…",
  summaryLengthLabel: "Summary length",
  summaryLengthConcise: "Concise",
  summaryLengthStandard: "Standard",
  summaryLengthDetailed: "Detailed",
  summaryRegenerateAction: "Regenerate",
  summaryRegeneratingAction: "Regenerating…",
  summaryMemoFusedBadge: "Regenerated using your private memo",
  summaryAutoOffTitle: "Auto-summary is turned off",
  summaryAutoOffDescription:
    "Your transcript and recording are ready. Generate a summary whenever you want, or turn auto-summarize back on.",
  summaryGenerateNowAction: "Generate summary now",
  summaryTurnOnAutoAction: "Turn on auto-summarize",

  // Template & preferences manager dialog
  templateManagerTitle: "Templates & meeting preferences",
  templateManagerTabsLabel: "Template manager sections",
  templateManagerTabTemplates: "My templates",
  templateManagerTabAutoFormat: "Auto format",
  templateManagerTabPreferences: "Meeting preferences",
  templateBuiltinBadge: "Built-in",
  templateCustomBadge: "Custom",
  templateReadOnlyHint:
    "Built-in templates stay read-only. Pin favorites or create a custom template.",
  templatePinFavorite: "Pin favorite",
  templateUnpinFavorite: "Unpin favorite",
  templateCreateAction: "New template",
  templateCustomizeAction: "Customize",
  templateDeleteAction: "Delete template",
  templateDeleteConfirmTitle: "Delete custom template?",
  templateDeleteConfirmBody:
    "This removes {name} from your custom summary templates. Past meeting summaries stay unchanged.",
  templateDeleteConfirmAction: "Delete",
  templateSlugLabel: "Slug",
  templateSlugPlaceholder: "e.g. weekly-architecture-sync",
  templateNameEnLabel: "English name",
  templateNameEnPlaceholder: "Template name",
  templateNameZhLabel: "Chinese name (optional)",
  templateNameZhPlaceholder: "Optional Chinese display name",
  templateDescriptionEnLabel: "Description",
  templateDescriptionEnPlaceholder: "When to use this template",
  templateDefaultLengthLabel: "Default length",
  templateSectionsLabel: "Sections (up to 12)",
  templateSectionAdd: "Add section",
  templateSectionRemove: "Remove section",
  templateSectionKeyPlaceholder: "Key (e.g. risks)",
  templateSectionHeadingPlaceholder: "Section heading",
  templateSectionGuidancePlaceholder: "Guidance for this section",
  templatePromptLabel: "Instructions",
  templatePromptPlaceholder:
    "Describe the structure and tone for generated summaries…",
  templateSaveAction: "Save template",
  templateSlugError:
    "Slug must be 1 to 64 characters (letters, digits, - or _).",
  templateNameError: "Template name is required (up to 120 characters).",
  templatePromptLimitError: "Instructions must be 4,000 characters or fewer.",
  templateSectionsLimitError: "At most 12 sections are allowed.",

  // Auto format preference
  autoFormatHeading: "Custom Auto format preference",
  autoFormatEverydayDescription:
    "Tell the Auto template how you like summaries organized. Click a chip below to insert meeting details.",
  autoFormatEngineeringDescription:
    "Configure Auto template prompt instructions (up to 2,000 characters) using allowlisted double-brace placeholders.",
  autoFormatInstructionsLabel: "Auto format instructions",
  autoFormatInstructionsPlaceholder:
    "Lead with key decisions, owners, and open risks…",
  autoFormatVariablesHeading: "Insert meeting details",
  autoFormatSaveAction: "Save Auto format",
  autoFormatSavedStatus: "Auto format saved",
  autoFormatLimitError:
    "Auto format instructions must be 2,000 characters or fewer.",
  autoFormatUnbalancedBraces:
    "Check placeholder braces: opening and closing double braces must match.",
  autoFormatUnknownVariable: "Unsupported placeholder: {name}.",

  // Friendly labels for the 7 allowlisted variables (Everyday mode)
  varMeetingTitle: "Meeting title",
  varMeetingDate: "Meeting date",
  varAttendees: "Attendees",
  varDuration: "Duration",
  varLengthMode: "Summary length",
  varOutputLanguage: "Output language",
  varMemoOutline: "Private memo outline",

  // Meeting preferences tab
  prefAutoSummarizeLabel: "Auto-summarize meetings",
  prefAutoSummarizeDescription:
    "Automatically write a summary when a recording finishes. Turning this off keeps recordings and transcripts ready for manual summaries.",
  prefDefaultTemplateLabel: "Default summary template",
  prefDefaultLengthLabel: "Default summary length",
  prefSelfProfileHeading: "Your speaker profile",
  prefSelfProfileEmpty:
    "Not set yet. Click any speaker name in a transcript and mark “This is me”.",
  prefSelfProfileSummary: "{name} (default slot: {slot})",
  prefSelfProfileClear: "Clear profile",
  prefSeriesDefaultsHeading: "Recurring series defaults",
  prefSeriesRemoveDefault: "Remove override",
  prefSaveAction: "Save preferences",
  prefSavedStatus: "Preferences saved",

  // All 13 backend contract error codes
  errorInvalidRequest: "Please check your input and try again.",
  errorInvalidTemplateVariable:
    "One or more template placeholders are invalid or unbalanced.",
  errorInvalidTranscriptEdit:
    "This transcript change cannot be applied. Check segment selection and try again.",
  errorUnauthenticated: "Your session expired. Sign in again to continue.",
  errorBuiltinTemplateImmutable:
    "Built-in templates cannot be modified or deleted.",
  errorRoomLeft: "You are no longer a member of the selected Room.",
  errorTenantNotFound: "Workspace not found or access denied.",
  errorMeetingNotFound: "This meeting could not be found.",
  errorMeetingMemoConflict:
    "Your private memo changed elsewhere. Review the latest version before saving.",
  errorMeetingTranscriptConflict:
    "The transcript changed elsewhere. Refresh before applying more edits.",
  errorTemplateSlugConflict:
    "A template with this slug already exists. Choose a different slug.",
  errorSummaryRegenerationUnavailable:
    "Summary regeneration is not available for this recording right now.",
  errorMemoryUnavailable:
    "Personal memory service is temporarily unavailable. Try again shortly.",
  errorUnknown: "Something went wrong. Please try again.",
});
