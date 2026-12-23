import { defineMessages } from "@/i18n/messages";

export const activityPopoverMessages = defineMessages("activityPopover", {
  assistantFallback: "Assistant",
  attachFile: "Attach file",
  attachmentUploadFailedSimple:
    "Could not upload this file. Remove it or try again.",
  attachmentsUnsupportedInNoteMode:
    "Attachments cannot be saved in Note only mode. Remove attachments or switch back to chat.",
  attentionThreadUnavailable:
    "This thread is no longer available. Your draft is kept safely and will not be sent to the parent chat.",
  automationActive: "Active",
  automationEditRule: "Edit rule",
  automationKindListener: "App listener",
  automationKindSchedule: "Scheduled automation",
  automationPaused: "Paused",
  automationRecentRuns: "Recent runs",
  automationRuleLabel: "Rule & instructions",
  automationRunErrorSimple:
    "This run could not finish. Try running it again or ask in chat.",
  automationRunNow: "Run now",
  automationRunQueued: "Automation run queued.",
  automationRunQuiet: "Completed quietly",
  automationRunQuietSummary: "No changes. No action needed.",
  automationTriggerLabel: "Trigger",
  cancelRun: "Cancel",
  closePanel: "Close panel",
  composerNoteOnlyHint:
    "Adds a note to this item's record without waking the assistant.",
  composerNoteOnlyLabel: "Note only",
  composerPlaceholderChat: "Reply to continue in chat…",
  composerPlaceholderDecision: "Ask a follow-up question in chat…",
  composerPlaceholderNote: "Add a note to this item…",
  composerPlaceholderRun: "Send a follow-up or steering note…",
  composerPlaceholderSuggestion: "Optional extra instructions before starting…",
  composerReplyToChatHint: "Sends to {target} and wakes the assistant.",
  composerSend: "Send",
  composerSendHint: "Send ({shortcut})",
  composerSending: "Sending…",
  composerWakeRunningTaskHint:
    "Sends directly to the active task and wakes the assistant.",
  conversationContextHeading: "Recent conversation",
  conversationSubtitle: "Recent conversation",
  crossRoomAttachmentsHint:
    "Staged files belong to a previous conversation. Confirm switching chats to clear them before sending.",
  deliveryModeQueue: "Queue",
  deliveryModeSteer: "Steer now",
  deliveryModeTooltip:
    "Choose whether this message waits in queue or steers the running assistant now.",
  dictationCancel: "Cancel dictation",
  dictationClearNotice: "Clear voice notice",
  dictationConnecting: "Connecting mic…",
  dictationFailedSimple: "Voice input could not finish. Please try again.",
  dictationMicBusy: "Microphone is currently in use by another voice session.",
  dictationOffline: "Voice input is unavailable while offline.",
  dictationPartialErrorNotice:
    "Voice input ended with an error. Captured text was kept—please review before sending.",
  dictationPartialTimeoutNotice:
    "Transcription timed out. Unconfirmed text was inserted—please review before sending.",
  dictationPermissionDenied:
    "Microphone access is not allowed. Enable microphone permission in browser settings.",
  dictationRecording: "Recording…",
  dictationSpeechModelLoading: "Preparing speech recognition…",
  dictationStart: "Voice input",
  dictationStop: "Stop and insert",
  dictationStopShort: "Done",
  dictationTranscribing: "Transcribing…",
  dictationUnavailable:
    "Voice input is not enabled yet. Set up speech input in Voice settings.",
  dismissAction: "Dismiss",
  draftBadge: "Draft",
  draftSaveAsNoteInstead: "Save as note instead",
  draftSavedToast: "Draft saved",
  draftSwitchToCurrentChat: "Switch to current chat",
  draftTargetChangedHint:
    "The destination for this draft has changed since you started typing. Confirm where to send before continuing.",
  failedAlreadyResumedHint:
    "This run is already active or has already been resumed.",
  failedNonResumableHint:
    "This run cannot resume automatically. Send a follow-up below or open the chat to continue.",
  failedResumeSuccess: "Retrying run…",
  failedRetryButton: "Retry run",
  failedRetryingButton: "Retrying…",
  failedSummarySimple:
    "The assistant hit a temporary interruption before finishing.",
  failedViewLogs: "View logs",
  hideLiveProgress: "Hide live progress",
  itemNotFound: "This item is no longer available.",
  liveTrajectoryHeading: "Live progress",
  markAsRead: "Mark read",
  markDone: "Mark done",
  markDoneSuccess: "Marked done.",
  moveToTomorrow: "Move to tomorrow",
  moveToTomorrowSuccess: "Moved to tomorrow morning.",
  nextItem: "Next item",
  noRecentMessages: "No recent messages yet.",
  openInChat: "Open in chat",
  openInChatNamed: "Open {name}",
  openInChatShortcut: "Open in chat ({shortcut})",
  openSource: "Open source",
  previousItem: "Previous item",
  removeAllAttachments: "Remove attachments",
  removeAttachment: "Remove {name}",
  replySentToast: "Reply sent",
  retryUpload: "Retry",
  runningChatSubtitle: "Working in conversation",
  runningTaskRoomLoading: "Connecting to the active task conversation…",
  runningTaskRoomUnavailable:
    "This task conversation is not available right now. Open the original chat to continue.",
  runningTaskSubtitle: "Background task",
  sendFailed: "Could not send message. Please try again.",
  showLiveProgress: "Show live progress",
  suggestionBadge: "Suggested next",
  suggestionDismissed: "Suggestion dismissed.",
  suggestionNoteRetryDiscard: "Discard",
  suggestionNoteRetryHint:
    "The task has already started, but your extra instructions could not be added. Retry to post your note without starting a duplicate task.",
  suggestionNoteRetrySuccess: "Follow-up note saved to work item.",
  suggestionPromoted: "Started task from suggestion.",
  suggestionReadOnlyHint:
    "Only the assistant owner can start or dismiss this suggestion.",
  suggestionRetryNoteButton: "Retry note",
  suggestionStart: "Start",
  suggestionStarting: "Starting…",
  timelineHeading: "Timeline & updates",
  trackingActionFailed: "Could not update this follow-up item.",
  trackingConflictRefreshedHint:
    "This follow-up changed elsewhere. We refreshed it—please try again.",
  trackingDueAt: "Due {time}",
  trackingHeading: "Follow-up",
  trackingItemGoneHint:
    "This follow-up is no longer open or has already been handled.",
  trackingOutsideWindowHint:
    "This follow-up is outside the current quick-action window. Open in chat or snooze it here instead.",
  trackingOutsideWindowSnoozedHint:
    "This follow-up is snoozed and outside the current quick-action window. Open in chat to handle it now, or unsnooze it here.",
  trackingRefreshFailedHint:
    "Could not refresh the latest follow-up status. Try again in a moment.",
  trackingRevisionMissingHint:
    "Latest follow-up state is unavailable right now. Refresh or snooze instead.",
  trackingSourceInvalidHint:
    "This follow-up points to an unrecognized conversation link and cannot be replied to directly here.",
  trackingThreadUnresolvedHint:
    "This follow-up belongs to a thread that cannot be opened directly here. Use Open in chat to reply in that thread.",
  unreadMentionsTitle: "Unread mentions",
  uploadingAttachment: "Uploading…",
});
