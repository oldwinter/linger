import { defineMessages } from "@/i18n/messages";

export const actionHomeMessages = defineMessages("actionHome", {
  sectionTitle: "Today's Action Desk",
  sectionSubtitle: "{count} ready for one-click action",
  sectionSubtitleSingle: "1 ready for one-click action",
  calmTitle: "All clear for today",
  calmDescription: "Nothing needs your decision right now.",
  calmMutedHint: "{count} reminder types muted",
  manageMutesLink: "Manage muted types",
  showMore: "Show {count} more",
  showLess: "Show fewer",
  collapseStrip: "Collapse",
  expandStrip: "Expand",
  refreshLabel: "Refresh Action Desk",
  loadingLabel: "Checking today's actions…",
  loadError: "Could not load today's action cards right now.",
  retry: "Try again",

  sourceNeedsYou: "Needs you",
  sourceLookAround: "Proactive find",
  sourceConnectorAlert: "Connection",
  sourceDueFollowup: "Due soon",

  overdueBadge: "Overdue",
  dueAtLabel: "Due {time}",

  verbSendDraft: "Send draft",
  verbApprove: "Approve & run",
  verbReview: "Review details",
  verbResume: "Continue",
  verbOrganize: "Tidy up",
  verbNewAutomation: "New automation",
  verbFollowUp: "Follow up",
  verbReconnect: "Reconnect",
  verbUpdateSchedule: "Update schedule",
  verbArchiveDone: "Archive done",

  actionDecline: "Decline",
  ignoreOnce: "Ignore once",
  muteSimilar: "Don't remind me about this",
  moreCardActions: "More options for this card",
  undoAction: "Undo",
  openResultLink: "View",

  factConnectorExpired: "{app} paused syncing and needs a quick reconnect.",
  factConnectorFailed: "{app} ran into a sync issue and needs reconnecting.",
  factConnectorUnconfirmed: "{app} connection was not confirmed yet.",
  factInterrupted:
    "{title} — Interrupted by a LingerX update, restart, or computer reconnect. Waiting to resume automatically.",
  factQuotaReset: "{title} — {provider} subscription quota resets at {time}.",

  receiptApproved: "Approved — your helper is taking care of it.",
  receiptDraftSent: "Draft approved and handed off to send.",
  receiptDeclined: "Declined.",
  receiptResumed: "Resumed and back in motion.",
  receiptLookAroundPromoted: "Added to follow-up for your helper.",
  receiptLookAroundAutomation: "Queued for follow-up — ready to automate.",
  receiptReconnectStarted: "Opened the reconnect window for {app}.",
  receiptReconnectFallback: "Opened Connected Apps so you can reconnect {app}.",
  receiptTrackingDone: "Marked done and archived.",
  receiptTrackingRescheduled: "Moved to tomorrow morning.",
  receiptWorkItemArchived: "Completed and archived.",
  receiptIgnoredOnce: "Hidden for now.",
  receiptMutedSimilar:
    "Muted “{label}”. You can restore it anytime in Settings.",
  receiptUndone: "Undone — restored to your Action Desk.",
  receiptActionFailed: "Could not complete that action. Try again.",
  receiptAcceptanceRequired:
    "Confirm the acceptance checklist in details before completing.",
  receiptBlockedByOpenWork:
    "This item still has active work or pending approvals — open details to finish it.",
  receiptApprovalChanged:
    "This approval's details changed — review it in the conversation before deciding.",
  receiptConnectorNeedsSetup:
    "{app} needs setup in Connected Apps before reconnecting.",
  receiptItemChanged:
    "This item's status changed, so the list was refreshed. Open details if it still needs action.",
  receiptItemUnavailable:
    "This item is no longer available. Refreshed your Action Desk.",
  receiptActionForbidden:
    "You do not have permission to run this action right now.",
  receiptSessionExpired: "Your session expired. Sign in again and retry.",
  receiptUndoFailed: "Could not undo that change.",
  receiptUndoStale:
    "This item already changed again, so undo could not run. Refreshed your Action Desk.",

  muteCategoryWaiting: "Waiting follow-ups",
  muteCategoryCleanup: "Cleanup tips",
  muteCategoryMissedReply: "Missed reply reminders",
  muteCategoryReview: "Review reminders",
  muteCategoryCheckup: "Proactive alerts",
  muteCategoryGeneral: "Proactive suggestions",
  muteCategoryConnector: "{app} connection alerts",
  muteCategoryConnectorGeneric: "Connection alerts",
  muteCategorySchedule: "Schedule follow-ups",
  muteCategoryDueReminder: "Due reminders",
  muteCategoryWrapUp: "Wrap-up reminders",

  settingsTitle: "Action Desk muted reminders",
  settingsDescription:
    "Categories you silenced with “Don't remind me about this” stay quiet across your home desk, briefing, and Live Center until you restore them.",
  settingsEmpty: "No reminder categories are muted right now.",
  settingsMutedCount: "{count} muted",
  settingsRestoreOne: "Restore",
  settingsRestoreAll: "Restore all",
  settingsRestoredToast: "Reminders restored for “{label}”.",
  settingsRestoredAllToast: "All muted reminder categories restored.",
  settingsRestoreFailed: "Could not restore reminders. Please try again.",
  settingsMutedOn: "Muted {date}",
});
