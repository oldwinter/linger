import { defineMessages } from "@/i18n/messages";

/**
 * Copy for approval card anti-misclick guardrails, keyboard hints, and
 * post-rejection composer guidance.
 */
export const approvalUxMessages = defineMessages("approvalUxLingerx", {
  cooldownGuardedHint: "Ready in a moment\u2026",
  dockedApprovalLabel: "Pending approval",
  dockedApproveAction: "Approve",
  dockedChangesLabel: "Changes",
  dockedCommandLabel: "Command",
  dockedDenyAction: "Deny",
  dockedDetailsAction: "Details",
  dockedDetailsEmpty: "No additional details attached.",
  dockedFallbackActionConfirmationTitle: "Action confirmation",
  dockedFallbackAgentUpdateTitle: "Agent update",
  dockedFallbackApprovalTitle: "Approval requested",
  dockedFallbackConnectorActionTitle: "Connector action",
  dockedFallbackCreateRoomTitle: "Create room",
  dockedFallbackExternalAccessTitle: "External access request",
  dockedHideDetailsAction: "Hide details",
  dockedMessageSubject: "Subject: {subject}",
  dockedMessageTo: "To: {recipients}",
  dockedRationaleLabel: "Reason",
  dockedRequesterLabel: "Requested by {name}",
  dockedReviewInThreadAction: "Review in thread",
  dockedShortcutApprove: "Approve",
  dockedShortcutDetails: "Details",
  dockedShortcutKeyEnter: "Enter",
  dockedShortcutKeyEsc: "Esc",
  dockedShortcutKeySpace: "Space",
  dockedShortcutSkip: "Skip",
  dockedSkipAction: "Skip",
  dockedSyncingHint: "Preparing approval controls in thread\u2026",
  dockedViewInThreadAction: "View in thread",
  expandToReviewAction: "Expand to review full details",
  expandToReviewHint: "Expand to review full details before approving",
  keyboardShortcutEnter: "Enter",
  postRejectionPlaceholder:
    "Tell the helper what to change or try instead\u2026",
});
