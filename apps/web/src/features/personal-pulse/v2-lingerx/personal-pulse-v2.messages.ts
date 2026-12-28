import { defineMessages } from "@/i18n/messages";

export const personalPulseV2Messages = defineMessages(
  "personalPulseV2Lingerx",
  {
    // Navigation & Shared
    navGeneratingHint: "Updating today's brief…",
    refreshBriefButton: "Refresh",
    updatedNotice: "Updated",
    actionFailedGeneric: "Could not complete that action. Please try again.",
    sentToAssistant: "Sent to Another Me",
    openAssistantChat: "Open chat",

    // Moments Page — Header & Async Synthesis
    momentsSubtitle:
      "What matters most today from your notes, meetings, and active goals.",
    editionMorningBrief: "Morning brief",
    editionMiddayBrief: "Midday brief",
    editionEveningBrief: "Evening brief",
    editionLateBrief: "Late brief",
    momentsQuietHeadline:
      "Everything is quiet today — jot down an idea or add a goal whenever you're ready.",
    momentsGeneratingBanner:
      "Putting together today's brief from your recent records. You can read the current edition meanwhile…",
    momentsGeneratingTimedOut:
      "Taking a little longer than usual — refresh again in a moment.",
    momentsFallbackNote:
      "Quick local summary for now. Deeper synthesis will fill in automatically once a model is ready.",
    momentsHighlightsTitle: "At a glance",
    momentsStreamTitle: "Today's highlights",
    momentsFilterAll: "All",
    momentsFilterAssistant: "Assistant",
    momentsFilterGoals: "Goals",
    momentsFilterNeedsYou: "Needs you",
    momentsFilterNotes: "Notes & reflections",
    momentsOverflowToggle: {
      one: "1 more minor update — show",
      other: "{count} more minor updates — show",
    },
    momentsOverflowCollapse: {
      one: "Fold 1 minor update",
      other: "Fold {count} minor updates",
    },
    momentsEmptyTitle: "Nothing urgent right now",
    momentsEmptyBody:
      "As you capture notes, wrap up meetings, or make progress on goals, today's top updates will gather here.",
    momentsEmptyGoIdeas: "Open Ideas",
    momentsEmptyGoGoals: "Add a goal",

    // Moments Curation Bar
    curationBarAriaLabel: "Brief preferences and schedule",
    curationLoadingPlaceholder: "Loading brief preferences…",
    curationLoadError: "Could not load your brief preferences.",
    curationRetryButton: "Retry",
    curationFocusPlaceholder: "Tell your assistant what to watch for lately…",
    curationAutoNightlyBadge: "Auto-organized nightly · {time}",
    curationManualBadge: "Manual updates",
    curationEditButton: "Tune preferences",
    curationFoldButton: "Done tuning",
    curationFocusLabel: "What should today's brief focus on?",
    curationFocusHint: "Up to {max} characters ({count}/{max})",
    curationFocusTooLong: "Keep your focus note within {max} characters.",
    curationMutedTopicsLabel: "Quieted topics",
    curationMutedTopicsEmpty: "No quieted topics yet.",
    curationRestoreTopicAria: "Show topic again: {topic}",
    curationRestoreTopicLabel: "Show again",
    curationAutoNightlyLabel: "Prepare my morning brief automatically",
    curationAutoNightlyHint:
      "Organizes recent notes and meetings overnight so your brief is ready in the morning.",
    curationMorningHourLabel: "Morning update time",
    curationTimezoneLabel: "Timezone: {timezone}",
    curationSaveButton: "Save preferences",
    curationSavedNotice: "Preferences saved",
    curationSaveFailed: "Could not save preferences.",
    curationManageRulesLink: "Manage reminder rules",

    // Moment Card v2
    momentSourceGoals: "Goal progress",
    momentSourceTasks: "Tasks",
    momentSourcePreferences: "Preferences",
    momentSourceIdeas: "Ideas",
    momentSourceMeetings: "Meeting notes",
    momentSourcePocketNotes: "Pocket Notes",
    momentSourceWiki: "Personal Wiki",
    momentSourceConversations: "Conversations",
    momentSourceDocuments: "Documents",
    momentSourceAutomations: "Automations",
    momentSourceReflections: "Daily reflections",
    momentEvidenceToggle: {
      one: "1 source",
      other: "{count} sources",
    },
    momentModelNote: "Prepared with {model}",
    momentLessLikeThis: "Less like this",
    momentLessLikeThisAria: "Show less like this: {title}",
    momentMutedCooldownToast: "Won't surface similar topics for 30 days.",
    momentUndoMute: "Undo",
    momentMoreActionsAria: "More options for {title}",
    momentActionSnooze8h: "Remind me in 8 hours",
    momentActionSavePocketNote: "Save to Pocket Notes",
    momentActionTellSooner: "Tell me sooner next time",
    momentActionMarkDone: "Got it",
    momentActionRestore: "Show in stream again",
    momentSnoozedToast: "Snoozed for 8 hours.",
    momentSavedPocketToast: "Saved to today's Pocket Notes.",
    momentTellSoonerToast: "Noted — we'll highlight similar updates sooner.",
    momentSaveAsRuleButton: "Keep as standing rule",
    momentRulePlaceholder:
      "Standing rule (e.g. Release delays -> Tell me right away)",
    momentRuleSaveButton: "Save rule",
    momentOpenSourceFallback: "Open",

    // Ideas Page v2
    ideasSubtitle:
      "Helpful next moves spotted across your recent notes, meetings, and Wiki.",
    ideasDistillButton: "Find new ideas",
    ideasDistillingButton: "Looking through recent notes…",
    ideasDistillCreated: {
      one: "Added 1 new idea.",
      other: "Added {count} new ideas.",
    },
    ideasDistillUpdated: {
      one: "Refreshed 1 idea.",
      other: "Refreshed {count} ideas.",
    },
    ideasDistillCreatedAndUpdated:
      "Added {created} new and refreshed {updated} ideas.",
    ideasDistillNone: "You're all caught up — no new ideas right now.",
    ideasCapturePlaceholder: "Jot down a quick idea…",
    ideasCaptureSubmit: "Save idea",
    ideasCaptureDetailsToggle: "Add details",
    ideasCaptureDetailsFold: "Fewer fields",
    ideasCategoryFilterLabel: "Filter ideas by type",
    ideasCategoryAll: "All",
    ideasCategoryErrand: "Quick win",
    ideasCategoryConnection: "Connected clue",
    ideasCategoryUnblock: "Unstick",
    ideasCategoryWikiGap: "Wiki gap",
    ideasCategoryManual: "Quick note",
    ideasStatusPending: "To review ({count})",
    ideasStatusPromoted: "Turned into goals ({count})",
    ideasStatusDismissed: "Not now ({count})",
    ideaWhyNowPrefix: "Why now:",
    ideaSourcesToggle: {
      one: "1 related source",
      other: "{count} related sources",
    },
    ideaDelegateButton: "Have assistant do it",
    ideaPromoteButton: "Make a goal",
    ideaNotNowButton: "Not needed",
    ideaRestoreButton: "Bring back",
    ideaPromotedNotice: "Added to your Goals.",
    ideaViewGoalLink: "View goal",
    ideaDismissedCooldownNotice:
      "Set aside — we'll pause similar suggestions for 30 days.",
    ideaRestoredNotice: "Brought back to your review list.",
    ideasEmptyTitle: "Nothing waiting here right now",
    ideasEmptyBody:
      "Whenever a thought comes up, jot it down above — or let your assistant look through recent notes and meetings.",
    ideasEmptyDistillButton: "Check recent notes",

    // Goals Page v2
    goalsSubtitle:
      "Keep meaningful work moving with clear steps and calm check-ins from your assistant.",
    goalsRefreshButton: "Refresh advice",
    goalsQuickCreatePlaceholder: "What goal do you want to move forward next?",
    goalsQuickCreateSubmit: "Add goal",
    goalsQuickCreateDetailsToggle: "Add timeline & steps",
    goalsQuickCreateDetailsFold: "Fewer options",
    goalsQuickCreateOutcomePlaceholder: "What does done look like? (optional)",
    goalsQuickCreateStepsPlaceholder: "Key steps, one per line (optional)",
    goalsStatusActive: "In progress",
    goalsStatusAchieved: "Completed",
    goalsStatusPaused: "Paused",
    goalsStatusAll: "All",
    goalHealthOnTrack: "On track",
    goalHealthDrifting: "Needs a check-in",
    goalHealthWaiting: "Waiting on you",
    goalHealthPaused: "Paused",
    goalHealthAchieved: "Completed",
    goalCoachNudgeLabel: "Suggested next step",
    goalCoachAdvanceButton: "Let assistant move it forward",
    goalMilestonesTitle: "Steps",
    goalMilestoneAddPlaceholder: "Add a step…",
    goalMilestoneLockedHint:
      "Editing is locked in Advanced constraints below. Unlock it there to change steps.",
    goalLinkedItemsTitle: "Assistant is following up on",
    goalLinkedItemsEmpty:
      "No follow-up tasks yet. Hand a step to your assistant whenever you're ready.",
    goalLinkedStatusInProgress: "In progress",
    goalLinkedStatusWaitingApproval: "Needs your confirmation",
    goalLinkedStatusWaiting: "Waiting",
    goalLinkedStatusCompleted: "Done",
    goalLinkedStatusClosed: "Closed",
    goalLinkedStatusProblem: "Hit a snag",
    goalLinkedStatusOpen: "Queued",
    goalHandToAssistantButton: "Hand to assistant",
    goalCoachMessagePlaceholder:
      "Tell your assistant how to adjust or push this goal forward…",
    goalCoachMessageSend: "Send to assistant",
    goalRecommendationsTitle: "Suggested from recent notes",
    goalRecommendationsSubtitle:
      "Based on your recent meetings, notes, and open threads.",
    goalRecommendationAddButton: "Add to my goals",
    goalRevisionConflictError:
      "This goal changed elsewhere. Refresh to load the latest version, then try again.",
    goalRefreshLatestButton: "Refresh latest",
    goalDraftStaleRevisionBanner:
      "This goal was updated elsewhere (Revision #{oldRev} → #{newRev}). Load the latest version before saving so newer edits aren't lost.",
    goalDraftLoadLatestButton: "Load latest version",

    // Goal Advanced Constraints (Collapsed by default)
    goalAdvancedToggle: "Advanced constraints (optional)",
    goalAdvancedLockedTag: "Locked",
    goalAdvancedLockTitle: "Step lock",
    goalAdvancedLockDescription:
      "Locking prevents your assistant from editing or loosening your steps and boundaries.",
    goalAdvancedRevisionLabel: "Revision #{revision}",
    goalAdvancedLockButton: "Lock constraints",
    goalAdvancedUnlockButton: "Unlock constraints",
    goalAdvancedBoundariesTitle: "Boundaries",
    goalAdvancedEvidenceTitle: "Step verification records",
    goalAdvancedEvidenceNotePlaceholder:
      "Optional note on how this step was checked…",
    goalAdvancedEvidenceConfirm: "Mark checked",
    goalAdvancedDigestLabel: "Verification fingerprint",

    // Wiki DreamCurationCard schedule additions
    wikiDreamAutoNightlySchedule: "Auto-organized nightly (updates at {time})",
    wikiDreamAutoNightlyPaused: "Nightly auto-organization is paused",
  },
);
