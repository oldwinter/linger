import { defineMessages } from "@/i18n/messages";

export const liveCenterUnreadsMessages = defineMessages("liveCenterUnreads", {
  viewUnreads: "Unreads",
  listAria: "Unread notifications, newest first",
  emptyTitle: "All caught up",
  emptyDescription:
    "Unread replies, mentions, approvals, and questions will appear here newest first.",
  badgeRead: "Read",
  badgeNeedsApproval: "Needs approval",
  badgeQuestion: "Question",
  badgeBlocked: "Needs input",
  badgeRunFailed: "Run failed",
  badgeDue: "Due",
  badgeUnreadMessages: {
    one: "{count} unread",
    other: "{count} unread",
  },
  retainedReadHint: "Marked read — stays here while you read",
  actionableBadgeLockHint: "Stays unread until you respond or snooze",
  markAllRead: "Mark all read",
});
