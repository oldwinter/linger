import { defineMessages } from "@/i18n/messages";

/**
 * Novice-friendly copy for My Helpers across Web & Desktop.
 * Uses only the three active purposes plus Archived, with no engineering jargon.
 */
export const helpersMessages = defineMessages("helpers", {
  // Core 3 + 1 taxonomy (hot-path surface labels live in ui.messages.ts)
  myHelpers: "My Helpers",

  // Purpose plain-language descriptions
  purposeGoalDesc:
    "Has a clear finish line. Once done, keep useful learnings and archive the helper.",
  purposeOngoingDesc:
    "Keeps helping over time. Reminders turn on only after you confirm.",
  purposeReferenceDesc:
    "Answers from the materials you provide. Quiet by default with no reminders.",

  // One relevant follow-up question per purpose
  followUpGoalLabel: "What counts as done?",
  followUpGoalPlaceholder: "Describe the result you want, or add it later",
  followUpOngoingLabel: "When would you like reminders?",
  followUpOngoingPlaceholder:
    "For example, Sunday evenings — or leave blank for now",
  followUpReferenceLabel: "What should it check first?",
  followUpReferencePlaceholder:
    "For example, saved notes or reference docs — you can add more anytime",

  // Create & Edit dialog
  editHelperTitle: "Adjust helper",
  reuseHelperTitle: "Start fresh with experience",
  intentLabel: "What would you like this helper to do?",
  intentPlaceholder: "Describe what you want help with in one sentence…",
  howToHelpHeading: "How should it help?",
  recommendedBadge: "Recommended from your description · changeable",
  manuallyChosenBadge: "Selected manually",
  changeableHint: "Changeable anytime",
  nicknameLabel: "Helper name",
  nicknamePlaceholder: "Give it a memorable name",
  similarHelperHeading: "You can also ask {name}",
  similarHelperHint: "Reuse an existing helper instead of creating a new one.",
  deviceSummaryLabel: "Runs on {computer} · {model}",
  deviceSummaryConfigure: "Change device or model",
  deviceSummaryHide: "Hide device settings",
  deviceSetupNeeded: "Connect a computer or select a ready model to continue.",
  advancedTemplatesLink: "Browse templates or import package",
  createHelperSubmit: "Create helper",
  saveChangesSubmit: "Save changes",
  reuseCreateSubmit: "Create new helper",
  reuseCarryBannerTitle: "Carry only confirmed experience",
  reuseCarryBannerHint:
    "Old chat history, permissions, and reminder schedules are not copied.",
  creatingHelper: "Creating helper…",
  savingHelper: "Saving changes…",
  createFailed: "Could not create this helper. Try again.",
  saveFailed: "Could not save changes. Try again.",
  configurationConflict:
    "This helper changed elsewhere. Review your edits and save again.",

  // Purpose conversion confirmation
  convertPurposeTitle: "Change how this helper works?",
  convertPurposeBody: "{name} will switch from {from} to {to}.",
  convertPurposeNoteKeep:
    "Existing notes, materials, and conversation history stay intact. Other helpers are unaffected.",
  convertPurposeNotePauseReminders:
    "Active reminders for this helper will pause until you confirm new ones.",
  convertPurposePauseToggleLabel: {
    one: "Pause {count} active reminder during this change",
    other: "Pause {count} active reminders during this change",
  },
  convertPurposePauseDefaultHint:
    "Reminders default to paused when leaving Ongoing help so nothing fires unexpectedly.",
  convertPurposeConfirm: "Confirm change",
  editBlockedRunning:
    "Finish or wait for active work before changing this helper.",

  // Sidebar & Search
  archivedHelpersEmpty: "No archived helpers yet.",
  archivedOpenAction: "View",
  searchHelpers: "Find helper",
  searchHelpersPlaceholder: "Search by name, purpose, or notes…",
  searchHelpersEmpty: "No matching helpers. Try another word.",
  archivedCount: {
    one: "{count} archived",
    other: "{count} archived",
  },
  helperCount: {
    one: "{count} helper",
    other: "{count} helpers",
  },

  // Header & Workspace Strip
  workspaceGoalsHeading: "Goals",
  workspaceGoalsSummary: {
    one: "{count} active goal",
    other: "{count} active goals",
  },
  workspaceParallelSummary: "{count} running in parallel",
  workspacePendingDecision: {
    one: "{count} waiting for your choice",
    other: "{count} waiting for your choice",
  },
  workspaceCompletedCount: {
    one: "{count} completed",
    other: "{count} completed",
  },
  workspaceAddGoal: "New goal",
  workspaceCompleteGoal: "Complete goal",
  workspaceGoalDoneBadge: "Done",
  workspaceGoalRunningBadge: "Working",
  workspaceGoalWaitingBadge: "Needs your choice",
  workspaceGoalEmpty: "No goals tracked yet. Start a goal or chat directly.",
  workspaceOngoingHeading: "Reminders",
  workspaceRemindersOff: "Reminders are off · confirm when ready",
  workspaceRemindersOn: {
    one: "{count} active reminder",
    other: "{count} active reminders",
  },
  workspaceConfigureReminders: "Set up reminder",
  workspacePauseReminders: "Pause reminder",
  workspaceReferenceHeading: "Reference materials",
  workspaceReferenceQuiet: "Quiet by default · no proactive reminders",
  workspaceMaterialsCount: {
    one: "{count} saved material",
    other: "{count} saved materials",
  },
  workspaceAddMaterial: "Add material",
  workspaceMaterialEmpty:
    "No saved materials yet. Save a snippet from chat or add one directly.",
  workspaceCitationsLabel: "Sources used",
  workspaceExpand: "Show helper details",
  workspaceCollapse: "Hide helper details",

  // New goal inline dialog
  newGoalDialogTitle: "Add a goal for {name}",
  newGoalTitleLabel: "Goal",
  newGoalTitlePlaceholder: "What should {name} get done?",
  newGoalCriteriaLabel: "What counts as done?",
  newGoalCriteriaPlaceholder: "Optional completion criteria…",
  newGoalSubmit: "Add goal",
  newGoalFailed: "Could not add this goal. Try again.",

  // Complete goal + explicit unchecked handoff
  completeGoalTitle: "Mark this goal complete?",
  completeGoalRecapHeading: "Summary",
  completeGoalHandoffHeading: "Optional: save selected experience elsewhere",
  completeGoalHandoffHint:
    "Nothing is checked by default. Only items you tick are copied to the helper you choose.",
  completeGoalTargetLabel: "Save selected items to",
  completeGoalTargetPlaceholder: "Choose a helper…",
  selectedTargetConfirmation: "Will save to: {target}",
  ambiguousTargetBlocked:
    "Multiple helpers share this exact name and description. Open one to inspect or rename it before saving so nothing goes to the wrong helper.",
  ambiguousReuseWarning:
    "Multiple helpers share this exact name and description. Open one to inspect or rename it before reusing.",
  ambiguousReuseHint: "Open to inspect or rename (your draft stays here)",
  ambiguousInspectAction: "Inspect helper {index}",
  completeGoalNoTargets:
    "No other active helper is available to receive saved experience.",
  completeGoalStayActiveNote:
    "Completing a goal keeps this helper active in your list. You can start another goal or archive it later.",
  completeGoalConfirm: "Confirm completion",
  completeGoalSuccess: "Goal marked complete.",
  completeGoalSuccessWithHandoff:
    "Goal completed and selected experience saved to {target}.",
  completeGoalFailed: "Could not complete this goal. Try again.",

  // Archive preflight & Restore
  archiveDialogTitle: "Archive {name}?",
  archiveRunningBlockedBanner:
    "{name} is still working right now. Wait for active work to finish before archiving so nothing is silently interrupted.",
  archiveUnfinishedNotice: {
    one: "{count} unfinished goal will be kept as-is and can resume if you restore later.",
    other:
      "{count} unfinished goals will be kept as-is and can resume if you restore later.",
  },
  archiveDecisionsNotice: {
    one: "{count} pending choice will pause until restored.",
    other: "{count} pending choices will pause until restored.",
  },
  archiveRoutinesNotice: {
    one: "{count} active reminder will pause. Restoring later will not auto-enable it.",
    other:
      "{count} active reminders will pause. Restoring later will not auto-enable it.",
  },
  archiveImpactKeepHistory: "Moves to Archived",
  archiveImpactKeepHistoryDetail:
    "Conversations, goals, and saved materials stay searchable and read-only.",
  archiveImpactStopDispatch: "Stops receiving new work",
  archiveImpactStopDispatchDetail:
    "Removed from your active list and new assignment pickers. Other helpers keep working.",
  archiveConfirm: "Confirm archive",
  archivePauseAndConfirm: "Pause reminders and archive",
  archiveGotIt: "Got it",
  archiveBackendPending:
    "Helper archiving requires the latest server helper lifecycle update.",
  restoreDialogTitle: "Restore {name}?",
  restoreDialogBody:
    "Original conversations, notes, and purpose remain intact.",
  restoreDialogNoBackfill:
    "Missed runs will not backfill, and reminders stay off until you confirm them again.",
  restoreConfirm: "Confirm restore",
  restoreFailed: "Could not restore this helper. Try again.",

  // Reuse experience
  reuseExperienceAction: "New goal from experience",
  reuseSelectHeading: "Choose experience entries to carry forward",
  reuseSelectHint:
    "Only checked entries are carried into the new goal. Old chats, permissions, and schedules stay behind.",
  reuseNoEntries: "Write a short takeaway to carry into the new goal.",
  reuseCustomEntryLabel: "Takeaway to carry forward",
  reuseCustomEntryPlaceholder: "For example, keep daily plans light…",

  // Save conversation snippet
  saveSnippetFloatingButton: "Save snippet",
  saveSnippetDialogTitle: "Save to helper materials",
  saveSnippetModeExisting: "Save to existing helper",
  saveSnippetModeCreate: "Create new helper",
  saveSnippetPrivacyNotice:
    "Carries only the confirmed snippet above. Other chat history, permissions, and reminders stay behind.",
  saveSnippetPreviewTitle: "Review before creating helper",
  saveSnippetPreviewSubmit: "Preview and confirm",
  saveSnippetConfirmCreate: "Confirm and create helper",
  saveSnippetPreviewCarryLabel: "Only this selected content will be carried",
  saveSnippetPlanLoading: "Checking similar helpers and recommended purpose…",
  saveSnippetCreatedSuccess: "Created {name} with your confirmed snippet.",
  saveSnippetCreateFailed:
    "Could not create a helper from this snippet. Try again.",
  saveSnippetSwitchToExisting: "Use {name} instead",
  saveSnippetTopicLabel: "Title",
  saveSnippetTopicPlaceholder: "Give this material a short title",
  saveSnippetContentLabel: "Content",
  saveSnippetContentPlaceholder: "Edit the snippet to save…",
  saveSnippetTargetLabel: "Save to helper",
  saveSnippetSourceLabel: "Source: {source}",
  saveSnippetNoTarget: "No active helper available to save materials.",
  saveSnippetSubmit: "Save material",
  saveSnippetSuccess: "Saved to {target}.",
  saveSnippetFailed: "Could not save this material. Try again.",

  // Explicit separation of Remove from collaboration vs Archive vs Delete
  removeFromCollaboration: "Remove from collaboration",
  deleteHelperAction: "Delete helper permanently",

  // Reminder explicit confirmation
  reminderDialogEnableTitle: "Confirm reminder schedule",
  reminderDialogPauseTitle: "Pause reminders?",
  reminderDialogPauseHint:
    "You can still chat anytime. Your schedule stays saved and off until you turn it back on.",
  reminderDialogConfirmEnable: "Confirm and turn on",
  reminderDialogConfirmPause: "Pause reminders",

  // Reusing an existing helper from Create dialog
  reusedHelperToast: "Opened {name} with your note ready to send.",

  // 20-second 4-line dictate-to-helper onboarding & Never redlines
  dictateButton: "Voice dictate",
  dictateStop: "Stop listening",
  dictateListening: "Listening… speak in one sentence",
  dictateAirgapHint:
    "Voice dictation is paused in Air-Gapped mode. Type your sentence instead.",
  dictateUnsupportedHint: "Voice dictation is not supported in this browser.",
  fourLinePreviewTitle: "4-line helper brief",
  fourLinePreviewHint:
    "Mirrored to your local Vault Mirror and enforced first on every turn.",
  fourLineNameLabel: "Name",
  fourLineNameEmpty: "Auto-named from your sentence",
  fourLineJobLabel: "Job",
  fourLineJobEmpty: "Describe what this helper handles",
  fourLineScopeLabel: "Scope & deliverable",
  fourLineScopeEmpty: "Optional — add what it checks or delivers",
  fourLineNeverLabel: "Never (hard redlines)",
  fourLineNeverRequiredBadge: "Required",
  fourLineNeverRequiredHint:
    "Pick at least one boundary or write your own so this helper knows where to stop.",
  neverPresetNoExternalSend:
    "Never send or publish externally without confirmation",
  neverPresetNoFabricateData: "Never fabricate data, numbers, or sources",
  neverPresetNoDeleteOriginal: "Never delete or overwrite original files",
  neverPresetNoLeakPrivate:
    "Never share private details outside this workspace",
  neverCustomPlaceholder: "Add your own Never boundary…",
  neverAddAction: "Add",
  neverRemoveAction: "Remove boundary {rule}",

  // Localized generated helper instruction templates & handoff source labels
  instructionPurposeGoal:
    "Focus on completing the user's goal cleanly and clearly.",
  instructionPurposeOngoing:
    "Provide ongoing follow-up help. Never enable proactive reminders without explicit user confirmation.",
  instructionPurposeReference:
    "Answer questions on demand using saved notes and provided materials, citing sources whenever used. Stay quiet without proactive reminders.",
  instructionCompletionCriteria: "Completion criteria: {value}",
  instructionPreferredCadence: "Preferred cadence: {value}",
  instructionPrioritySources: "Priority reference sources: {value}",
  instructionScope: "Scope: {value}",
  instructionConfirmedExperienceHeading: "Confirmed reusable experience:",
  handoffSourceHelperRule: "Helper guideline",
  handoffSourceMemorySummary: "Working memory summary",
  handoffSourceGoalSummary: "Goal completion summary",
  handoffCandidateEntry: "{title}: {content}",
});
