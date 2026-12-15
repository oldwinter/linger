import { defineMessages } from "@/i18n/messages";

/**
 * Lazy-loaded copy for the Organize My Crew confirmation, before/after diff,
 * dry-run rehearsal, undo, and outcome follow-up dialog.
 * Novice-facing language only: never expose internal engineering jargon.
 */
export const crewMessages = defineMessages("crew", {
  dialogTitle: "Organize my crew",
  dialogSubtitle: "Another Me",
  loadingTitle: "Checking recent helper patterns…",
  loadingDescription:
    "Reviewing your helpers, groups, scenarios, and structured task/handoff/feedback records. Chat message text is not scanned.",
  preDiagnoseTitle: "Review how your helpers work together",
  preDiagnoseDescription:
    "Pick a perspective below (or leave it automatic) and run a grounded check based on your real structured records. Nothing changes until you confirm.",
  startDiagnoseAction: "Start diagnosis",
  startingDiagnoseAction: "Checking your crew…",
  loadFailedTitle: "Could not check your crew right now",
  loadFailedDescription:
    "No helpers or groups were changed. Check your connection and try again.",
  retryDiagnose: "Try again",

  // Availability / honest offline states
  availabilityOfflineTitle: "Your local computer is offline",
  availabilityOfflineDescription:
    "Another Me needs your connected computer to review real helper records. Reconnect your computer and try again—no placeholder suggestions are shown.",
  availabilityUnconfiguredTitle: "Model setup is needed first",
  availabilityUnconfiguredDescription:
    "Configure a ready model for Another Me before diagnosing your crew. Existing groups remain visible below.",
  diagnosisInvalidNotice:
    "Another Me could not verify a grounded suggestion this time. Try running the check again.",
  diagnosisTimeoutNotice:
    "Analysis took longer than expected. No helpers or groups were changed — try running it again.",
  diagnosisSyncMismatchNotice:
    "Analysis finished, but the latest preview has not synced yet. Click refresh to load it.",
  diagnosisCancelUnsupportedNotice:
    "This server does not support cancelling analysis yet. Progress will keep updating until it finishes.",
  diagnosisCancelUnconfirmedNotice:
    "Could not confirm cancellation due to a network interruption. Syncing the latest status — if analysis is still running, click Cancel again.",
  diagnosisCancelFailedNotice:
    "Could not cancel analysis right now. Check your connection and try again.",
  reanalyzeAction: "Re-analyze",

  // Real-time 3-stage analysis progress & background controls
  analysisProgressHeading: "Another Me is reviewing your crew",
  analysisStep1Title: "Gather recent collaboration signals",
  analysisStep1Pending:
    "Reading active helpers, existing groups, and recent structured handoff records (chat text is not scanned).",
  analysisStep1DoneCounts:
    "Gathered {helpers} helpers and {evidence} collaboration signals · chat text not scanned",
  analysisStep1DoneFallback:
    "Gathered recent collaboration signals · chat text not scanned",
  analysisStep2Title: "Another Me analyzes roles & grouping opportunities",
  analysisStep2Pending: "Waiting for collaboration signals to finish loading.",
  analysisStep2Running:
    "Model reasoning typically takes 15–40 seconds. Closing this window or switching tabs will not interrupt it.",
  analysisStep2Repairing:
    "Refining proposal structure to pass safety and evidence checks…",
  analysisStep2DeepThinkingHint:
    "Model is still thinking deeply — feel free to continue in the background anytime while you work on other things.",
  analysisStep2Done: "Drafted grounded role and grouping recommendations.",
  analysisStep3Title: "Verify safety & build before/after preview",
  analysisStep3Pending:
    "When ready, a status pill in the corner will let you open the preview in one click.",
  analysisStep3Running:
    "Checking helper availability, dependencies, and unchanged safety guarantees…",
  analysisElapsedBadge: "Elapsed {seconds}s",
  analysisSafeCloseNote:
    "Clicking ×, pressing Esc, or clicking the button below keeps analysis running safely in the background.",
  continueInBackgroundAction: "Continue in background",
  cancelAnalysisAction: "Cancel analysis",
  cancellingAnalysisAction: "Cancelling…",
  analysisFailedTitle: "Crew analysis did not finish",

  // Hero stamps & states
  stampProactive: "Based on recent activity",
  stampManual: "Ready to review",
  stampConfirm: "Final check",
  stampColdStart: "Start with one thing",
  stampQuiet: "Working smoothly",
  stampPaused: "Paused for now",
  stampApplied: {
    one: "Applied {count} change",
    other: "Applied {count} changes",
  },
  stampReview: "Follow-up check",
  stampStale: "Needs refresh",
  stampConflict: "Crew updated elsewhere",

  // Evidence disclosure
  whyThisSuggestion: "Why this suggestion",
  hideEvidence: "Hide evidence",
  evidenceFactsHeading: "Observed from your recent activity",
  evidenceInferredHeading: "What this suggests",
  evidenceGoalHeading: "Based on your goal",
  evidenceUncertaintyHeading: "Still uncertain",
  evidencePrivacyNote:
    "Based on your helpers, groups, scenarios, structured task/handoff records, goals, feedback, and pause reasons. Chat message text, attachments, Wiki text, and private memory text are not scanned.",

  // Built-in templates (3 novice-facing perspectives + mixed support)
  templatesNavLabel: "Built-in crew templates",
  templatesPrompt: "Try another perspective",
  templateByPurpose: "By purpose",
  templateExpertPanel: "Specialist team",
  templateLifeAssistant: "Daily life",
  templateLifeWheel: "Life wheel · 8 areas",
  templateMixed: "Combined setup",
  templateRecommendedBadge: "Recommended",
  templateByPurposeDesc:
    "Organize what stays close at hand versus what can be tucked away.",
  templateExpertPanelDesc:
    "Agree on who coordinates, who researches, and who wraps up—while quick questions still go to one helper.",
  templateLifeAssistantDesc:
    "Group concrete everyday tasks and errands under one calm starting point without sharing private files or turning on reminders.",
  templateLifeWheelDesc:
    "Look at your broader rhythm across 8 life areas and pick only the ones you care about right now—combinable with any other view.",
  templateMixedHint:
    "The same helper can join more than one group while keeping one identity.",
  templateSwitching: "Checking this perspective…",
  templateNoChangesInView:
    "No adjustments are needed from this perspective based on your records.",

  // Life wheel · 8 areas (canonical order: health, career, finances, growth, family, intimacy, friends, leisure)
  lifeAreaHealth: "Health",
  lifeAreaCareer: "Career",
  lifeAreaFinances: "Finances",
  lifeAreaGrowth: "Personal growth",
  lifeAreaFamily: "Family",
  lifeAreaIntimacy: "Intimacy",
  lifeAreaFriends: "Friends & social",
  lifeAreaLeisure: "Leisure & joy",
  lifeWheelHeading: "Pick only the areas you care about right now",
  lifeWheelSubtitle:
    "Unlike Daily life's specific errands, the 8-area wheel helps you spot gentle helper support across life domains. Areas without records are never scored or judged.",
  lifeWheelGroupAria: "Eight life areas",
  lifeWheelSelectedCount: {
    one: "{count} area selected",
    other: "{count} areas selected",
  },
  lifeWheelNoneSelected: "No areas selected yet—pick one or more petals",
  lifeWheelClearSelection: "Clear",
  lifeWheelGenerateAction: "See suggestion for selected areas",
  lifeWheelGeneratingAction: "Checking selected areas…",
  lifeWheelStateSelected: "Selected",
  lifeWheelStateUnselected: "Unselected",
  lifeWheelEvidenceObserved: "Has records",
  lifeWheelEvidenceInsufficient: "No records yet",
  lifeWheelSmallAdjustmentHeading: "One small adjustment available",
  lifeWheelNoEvidenceHint:
    "No structured records yet for these areas. Share one small thing below or keep your current setup as is.",
  lifeWheelPrivacyNote:
    "Picking areas limits recommendations without scoring missing areas, scanning chat text, guessing sensitive conditions, auto-adding 8 helpers, or expanding permissions. Diagnosis still sees other areas' helpers, groups, scenarios, and structured usage records.",
  selectionStaleBanner:
    "You changed the perspective or selected areas since this preview was generated. Refresh the suggestion before confirming so an older preview is not applied.",
  selectionStaleAction: "Generate updated preview",

  // Handoff modes & purpose slots
  handoffAskUserFirst: "Ask me before handoff",
  handoffDirectReport: "Report back to coordinator",
  handoffOnDemand: "Join only when needed",
  handoffModeLabel: "Handoff style",
  purposeSlotFinishedShelf: "Finished",

  // Diff grid & inline edits
  diffColumnItem: "Item",
  diffColumnNow: "Now",
  diffColumnAfter: "After",
  diffGroupTarget: "Group",
  diffScenarioTarget: "Scenario",
  diffSectionScenarioTitle: "Scenario workflow · {scenario}",
  diffSectionScenarioFallbackTitle: "Scenario workflow",
  diffSectionGroupTitle: "Helper groups",
  diffSectionCount: {
    one: "{count} item",
    other: "{count} items",
  },
  diffFlowLabel: "Suggested path",
  diffFlowEntryPrefix: "Entry · {name}",
  diffFlowGateAskFirst: "Ask you first",
  diffFlowGateDirectReport: "Direct report",
  diffFlowGateOnDemand: "On demand",
  diffBadgeScenarioEntry: "Set scenario entry",
  diffBadgeScenarioRole: "Role assignment",
  diffBadgeCreateGroup: "New group",
  diffBadgeCreateGroupWithCount: {
    one: "New group · {count} helper",
    other: "New group · {count} helpers",
  },
  diffBadgeUpdateGroup: "Update group",
  diffBadgeUpdateGroupWithCount: {
    one: "Update group · {count} helper",
    other: "Update group · {count} helpers",
  },
  diffBadgeAssignMember: "Add to group",
  diffBadgeRemoveMember: "Remove from group",
  diffBadgeRemoveRole: "Remove role",
  diffAfterMembersLabel: "Included helpers",
  diffMembersShowMore: "+{count} more",
  diffMembersShowLess: "Show fewer",
  diffConstraintEntryOnly: "Entry helper only · no automatic handoffs",
  diffConstraintNextAskFirst: "Next: {recipient} (asks you first)",
  diffConstraintAskFirst: "Asks you before handoff",
  diffConstraintOnDemand: "Joins only when needed",
  diffConstraintOnDemandTarget: "Joins only when needed · next: {recipient}",
  diffConstraintRemovalSafe: "List cleanup only · keeps past chats unchanged",
  footerSafetyCommitment:
    "Applies to new tasks only · active tasks, private chats, memory, and helper identities stay unchanged",
  diffKeepAsIs: "Keep as is",
  diffSelectRowAria: "Select adjustment for {target}: {proposed}",
  diffArchivedHelperBadge: "Archived helper",
  diffArchivedHelperHint:
    "Archived helpers stay read-only. Restore this helper in My Helpers first, or pick another active helper.",
  diffUnavailableHelperBadge: "Helper unavailable",
  diffEditOption: "Adjust",
  diffDoneEditing: "Done",
  diffAssigneeLabel: "Helper",
  diffEntryAgentLabel: "Entry helper",
  diffHandoffTargetLabel: "Handoff target",
  diffGroupNameLabel: "Group name",
  diffGroupNamePlaceholder: "Enter a clear group name",
  diffGroupMembersIncluded: "Includes helpers: {names}",
  diffUnavailableHelperHint:
    "One or more helpers in this row are unavailable or removed. Swap to an active helper or recalculate.",
  diffModifiedBadge: "Customized",
  diffArchivedCleanupBadge: "Remove archived helper",
  diffArchivedCleanupSummary: "Remove archived helper {helper} from {target}",
  diffRemoveMemberSummary: "Remove {helper} from group “{group}”",
  diffRemoveRoleSummary: "Remove {helper} from scenario “{scenario}”",
  diffUpsertGroupSummary: "Save group “{group}”",
  diffAssignMemberSummary: "Add {helper} to group “{group}”",
  diffUpsertScenarioSummary: "Set entry helper {helper} for “{scenario}”",
  diffSetRoleSummary: "Assign {helper} in “{scenario}”",
  diffImpactAssignMember:
    "Adds {helper} to group “{group}”; keeps global identity, private memory, and permissions unchanged.",
  diffImpactRemoveArchivedMember:
    "Removes archived helper {helper} from group “{group}”; keeps past chats and other groups unchanged.",
  diffImpactRemoveArchivedRole:
    "Removes archived helper {helper} from “{scenario}”; keeps past chats and active tasks unchanged.",
  diffImpactRemoveMember:
    "Removes {helper} from group “{group}”; keeps the helper, past chats, and other groups unchanged.",
  diffImpactRemoveRole:
    "Removes {helper} from future “{scenario}” tasks; keeps the helper, past chats, and active tasks unchanged.",
  diffImpactSetRoleAskFirst:
    "Applies only to new “{scenario}” tasks; asks you before any handoff, and active tasks stay unchanged.",
  diffImpactSetRoleAskFirstTarget:
    "Applies only to new “{scenario}” tasks; asks you before handing off to {recipient}, and active tasks stay unchanged.",
  diffImpactSetRoleDirectReport:
    "Applies only to new “{scenario}” tasks; {helper} sends to {recipient} ({scope}), and active tasks stay unchanged.",
  diffImpactSetRoleDirectReportMissing:
    "Applies only to new “{scenario}” tasks; choose a direct-report recipient before confirming, and active tasks stay unchanged.",
  diffImpactSetRoleOnDemand:
    "Applies only to new “{scenario}” tasks; {helper} joins only when needed, and active tasks stay unchanged.",
  diffImpactUpsertGroupOnly:
    "Organizes group “{group}”; keeps other groups, past chats, and permissions unchanged.",
  diffImpactUpsertGroupWithMembers:
    "Organizes group “{group}” ({names}); keeps other groups, past chats, and permissions unchanged.",
  diffImpactUpsertScenarioEntryOnly:
    "Sets only the entry helper ({helper}) for new “{scenario}” tasks; no automatic handoffs, and active tasks stay unchanged.",
  diffImpactUpsertScenarioWithRoles:
    "Sets the entry helper ({helper}) for new “{scenario}” tasks; single-helper chats and active tasks stay unchanged.",
  diffDirectReportHeading: "Direct report handoff",
  diffDirectReportSender: "Sender: {name}",
  diffDirectReportRecipient: "Recipient: {name}",
  diffDirectReportScope: "Limited handoff scope: {scope}",
  diffDirectReportDefaultScope:
    "Only this scenario's deliverable (no extra memory or permissions)",
  diffDirectReportResponsibility: "Role responsibility: {responsibility}",
  diffDirectReportMissingRecipient: "Recipient not selected",
  diffExplicitEntryOverrideNote: "Also changes scenario entry helper to {name}",
  diffUnlinkedGroupNote:
    "The proposed group “{group}” is unchecked, so this scenario will save without creating or linking that group.",
  issueFocusAreaScopeMismatchTarget:
    "“{target}” is outside the selected life areas (untagged or belongs to another area). Uncheck this row, clear the area filter, or recalculate.",
  issueFocusAreaScopeMismatch:
    "This change touches an arrangement outside the selected life areas. Uncheck this row, clear the area filter, or recalculate.",
  issueMissingParentGroup:
    "Requires group “{group}”. Check that group row or uncheck this member row (unchecked groups are never auto-created).",
  issueMissingParentGroupGeneric:
    "Requires its parent group to exist or be checked first (unchecked groups are never auto-created).",
  issueMissingParentScenario:
    "Requires scenario “{scenario}”. Check that scenario row or uncheck this role row (unchecked scenarios are never auto-created).",
  issueMissingParentScenarioGeneric:
    "Requires its parent scenario to exist or be checked first (unchecked scenarios are never auto-created).",
  issueMissingDirectReportRecipient:
    "Direct report needs an active recipient helper. Choose a handoff target or switch back to “Ask me before handoff”.",
  issueSelfHandoffRecipient:
    "Handoff recipient cannot be the same helper as the sender. Pick a different active helper.",
  issueDirectReportRecipientNotInScenarioNamed:
    "“{name}” is not the entry helper or a role in “{scenario}”. Pick a helper in this scenario, explicitly select a role for them, or switch back to “Ask me before handoff”.",
  issueDirectReportRecipientNotInScenario:
    "Direct report recipient must be the scenario entry helper or hold a role in this scenario. Pick a helper in this scenario or switch back to “Ask me before handoff”.",
  issueAmbiguousHelperName:
    "Multiple helpers share the name “{name}” with no distinguishing description. Rename or add a short description in My Helpers before confirming.",
  issueAmbiguousHelperNameGeneric:
    "Multiple helpers share the same name with no distinguishing description. Update their names or descriptions in My Helpers before confirming.",
  issueConflictingScenarioEntry:
    "Multiple selected items set different entry helpers for the same scenario. Choose the same entry helper or uncheck one before previewing or applying.",
  issueConflictingScenarioEntryNamed:
    "Multiple selected items set different entry helpers for “{scenario}”. Choose the same entry helper or uncheck one before previewing or applying.",
  planBlockingGuardBanner: {
    one: "Resolve {count} issue in your selected items before previewing or applying.",
    other:
      "Resolve {count} issues in your selected items before previewing or applying.",
  },
  scenarioHasArchivedHelperNote: "Includes archived helper — clean up or swap",

  // Unchanged guarantees (§5)
  guaranteeHistoryPreserved:
    "Existing conversations and messages stay untouched",
  guaranteeMemoryIsolated:
    "Helpers do not share or merge private memory or files",
  guaranteePermissionsUnchanged:
    "App permissions and access boundaries stay unchanged",
  guaranteeRoutinesUnchanged:
    "No automations or reminders are created or turned on",
  guaranteeActiveTasksUnchanged:
    "Active tasks keep their current helper and plan",
  guaranteeSingleHelperPreserved:
    "One-off questions to a single helper stay direct",
  guaranteeNoGroupChatCreated: "Organizing groups does not create a group chat",

  // Out-of-scope follow-ups
  outOfScopeHeading: "Handled separately (not included in this apply)",
  outOfScopeArchiveHelper: "Archive helper",
  outOfScopeCreateHelper: "Create new helper",
  outOfScopeHandoffExperience: "Carry over experience",
  outOfScopeRoutineAdjustment: "Adjust reminder schedule",

  // Dry-run rehearsal
  dryRunShow: "Try with a sample request",
  dryRunHide: "Hide rehearsal",
  dryRunSafeTag: "Preview only · Does not send or assign any task",
  dryRunPromptLabel: "Sample request to test",
  dryRunPromptPlaceholder: "Type a short request to see who would handle it…",
  dryRunRunAction: "Preview path",
  dryRunRunning: "Previewing path…",
  dryRunBeforeLabel: "Now",
  dryRunAfterLabel: "After selected changes",
  dryRunUnchangedPath: "Follows your current setup",
  dryRunFailed: "Could not preview that request right now. Try again.",
  dryRunSelectHint:
    "Select at least one adjustment above to see how the path changes.",
  dryRunStaleHint:
    "Your selection changed. Preview again to see the updated path.",

  // Selection controls & footer
  selectedSummary: "Selected {selected} of {total} · 0 new helpers added",
  reviewSelectedAction: {
    one: "Review {count} selected change",
    other: "Review {count} selected changes",
  },
  selectAtLeastOne: "Select changes to apply",
  notNowAction: "Not now",
  dontSuggestAgainAction: "Don't suggest again",
  boundaryFootNote:
    "Organizing groups does not create a group chat, share memory, change global helper identity, archive helpers, or turn on reminders.",

  // Confirmation step
  confirmHeroTitle: {
    one: "Ready to apply {count} change",
    other: "Ready to apply {count} changes",
  },
  confirmHeroPartialTitle: {
    one: "Ready to apply {count} of {total} changes",
    other: "Ready to apply {count} of {total} changes",
  },
  previewUpdatedTitle: {
    one: "Updated plan · {count} change",
    other: "Updated plan · {count} changes",
  },
  previewUpdatedPartialTitle: {
    one: "Updated plan · {count} of {total} selected",
    other: "Updated plan · {count} of {total} selected",
  },
  previewNoneSelectedTitle: "No adjustments selected",
  previewNoneSelectedDescription:
    "Select at least one adjustment below to rehearse or confirm.",
  planBriefJoiner: "; ",
  planBriefSentence: "{items}.",
  planBriefMore: {
    one: "{items} (+ {count} more).",
    other: "{items} (+ {count} more).",
  },
  planBriefPartialTail: "{summary} Unchecked items stay as they are.",
  confirmTitle: {
    one: "Confirm this {count} change",
    other: "Confirm these {count} changes",
  },
  confirmGuarantee:
    "Affects future requests only. Past chats, file permissions, active tasks, and existing reminders stay untouched. Nothing is sent or shared.",
  confirmSeparateFlowsNote:
    "Archiving a helper, creating a new helper, or editing automations always uses its own separate confirmation.",
  backToEdit: "Back to edit",
  backToOverview: "Back to crew",
  applyAction: "Apply changes",
  applyingAction: "Applying…",

  // Stale / Conflict / Failure recovery
  staleBannerCrewChanged:
    "Your crew changed after this suggestion was prepared. Recalculate to review fresh changes.",
  staleBannerHelperArchived:
    "A helper in this suggestion was archived. Swap to an active helper or recalculate.",
  staleBannerHelperUnavailable:
    "A helper in this suggestion is no longer available. Swap to an active helper or recalculate.",
  staleBannerExpired:
    "This suggestion has expired. Run a fresh check to see what fits now.",
  staleConflictTitle: "Your crew changed while you were reviewing",
  staleConflictDescription:
    "No changes were applied so nothing was overwritten. Refresh to recalculate against your latest helpers.",
  archivedConflictTitle: "A selected helper was archived",
  archivedConflictDescription:
    "Archived helpers cannot be reorganized until restored. Swap the helper or refresh the preview.",
  expiredConflictTitle: "This suggestion expired",
  expiredConflictDescription:
    "Nothing was changed. Run a fresh check to get an up-to-date suggestion.",
  applyFailedTitle: "Could not apply changes",
  applyFailedDescription:
    "Your current groupings and roles were not changed. Check your connection and try again.",
  refreshLatest: "Recalculate",

  // Applied & Undo states
  appliedTitle: "Your new arrangement is ready.",
  appliedCustomizedSubtitle:
    "Your updated selections were applied. Everything else stayed as it was.",
  appliedPartialSubtitle:
    "Only the adjustments you checked were applied. Everything else stayed as it was.",
  appliedFullSubtitle: "Your helpers now follow this updated arrangement.",
  appliedListHeading: "What changed",
  undoAction: "Undo this adjustment",
  undoingAction: "Undoing…",
  undoSuccessNotice:
    "Undone. Your previous groups and scenario roles are restored.",
  undoConflictNotice:
    "Could not undo because a later edit or active scenario still depends on this group or scenario. Undo dependent scenarios first; later edits were kept safe.",
  undoAlreadyUndoneNotice: "This adjustment was already undone.",
  undoBlockedNotice:
    "Undo is unavailable because a later edit or active scenario still depends on this group or scenario. Undo dependent scenarios first.",
  undoFailedNotice:
    "Could not undo this adjustment. Your current setup was not changed—please try again.",
  waitForActivityNote:
    "Another Me will check back after a few comparable tasks to see how this feels.",
  doneCloseAction: "Done",

  // Paused / Opted out states
  pausedTitle: "Okay, keeping your current rhythm.",
  pausedDescription:
    "No helpers were changed. This suggestion is tucked away, and you can open Organize my crew anytime.",
  optedOutTitle: "Proactive crew suggestions paused.",
  optedOutDescription:
    "Another Me will not bring this up on its own. You can still organize your crew manually or turn suggestions back on in My Rules.",
  reopenSuggestion: "Look at it again",
  reenableProactive: "Turn suggestions back on",

  // Cold start (new user single follow-up question)
  coldStartTitle: "What is one thing you would like to take off your plate?",
  coldStartDescription:
    "There is not enough activity yet to suggest changes from history. Tell Another Me one recurring habit or goal you want help with.",
  coldStartInputLabel: "One thing you want help organizing",
  coldStartInputPlaceholder:
    "For example: weekly newsletter, trip notes, or weekend plans…",
  coldStartSubmit: "See a tailored suggestion",
  coldStartSubmitting: "Thinking through an arrangement…",
  coldStartFailed:
    "Could not generate a suggestion from that right now. Try again.",

  // Quiet wrap-up (no change needed)
  noChangeTitle: "This setup is working smoothly. Keeping it as is.",
  noChangeDescription:
    "Recent tasks went through cleanly without extra handoffs or duplicate reminders.",
  noChangeSummary: "No adjustments needed · 0 new helpers added",
  recheckAction: "Check again",

  // Active crew summary (persisted groups / scenarios / revisions)
  currentCrewHeading: "Current crew arrangement",
  currentGroupsCount: {
    one: "{count} group",
    other: "{count} groups",
  },
  currentScenariosCount: {
    one: "{count} scenario",
    other: "{count} scenarios",
  },
  openRecentReview: "Review recent change",
  openLatestAdjustment: "Recent adjustment",
  scenarioRolesCount: {
    one: "{count} helper",
    other: "{count} helpers",
  },
  runFreshCheck: "Check for new suggestions",

  // Outcome Follow-up Review
  reviewTitle: "How has this arrangement been working?",
  reviewHeroDescription: {
    one: "Check whether this {count} applied change has made recent tasks smoother.",
    other:
      "Check whether these {count} applied changes have made recent tasks smoother.",
  },
  reviewWindowDays: {
    one: "{count} day",
    other: "{count} days",
  },
  reviewWindowTasks: {
    one: "{count} task",
    other: "{count} tasks",
  },
  reviewWindowBefore: "Before · last {days} ({tasks})",
  reviewWindowAfter: "After · last {days} ({tasks})",
  revisionAppliedSummary: {
    one: "Applied {count} change using “{template}”",
    other: "Applied {count} changes using “{template}”",
  },
  revisionAppliedTimestamp: "Applied {time}",
  revisionOriginalRecordHeading: "Original record",
  revisionOriginalRecordHide: "Hide original record",
  revisionOriginalRecordShow: "View original record",
  revisionUndoneBadge: "Undone",
  reviewMetricHandoffs: "Manual handoffs",
  reviewMetricReassignments: "Reassignments",
  reviewMetricRepeatReminders: "Repeat reminders",
  reviewRatio: "{numerator} / {denominator}",
  reviewInsufficientMetric:
    "Not enough new comparable tasks yet ({current} / {minimum}). Another Me will not claim improvements before real results arrive.",
  reviewFeedbackKeep: "Works well, keep it",
  reviewFeedbackAdjust: "Adjust slightly",
  reviewFeedbackRestore: "Restore previous setup",
  reviewSavingFeedback: "Saving your feedback…",
  reviewKeptNotice: "Got it. Keeping this arrangement.",
  reviewAdjustedNotice: "Noted. Recalculating a gentle adjustment…",
  reviewRestoredNotice:
    "Restored your previous arrangement and noted your preference.",
  reviewRestoredWithoutUndoNotice:
    "Noted your preference to go back. Later edits on the same group were kept safe rather than overwritten.",
  reviewFeedbackFailed: "Could not save your feedback. Please try again.",
});
