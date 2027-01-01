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
  dockedDecisionFailed: "Could not submit decision. Try again.",
  dockedDenyAction: "Deny",
  dockedDetailsAction: "Details",
  dockedDetailsEmpty: "No additional details attached.",
  dockedHideDetailsAction: "Hide details",
  dockedRationaleLabel: "Reason",
  dockedRequesterLabel: "Requested by {name}",
  dockedShortcutApprove: "Approve",
  dockedShortcutDetails: "Details",
  dockedShortcutKeyEnter: "Enter",
  dockedShortcutKeyEsc: "Esc",
  dockedShortcutKeySpace: "Space",
  dockedShortcutSkip: "Skip",
  dockedSkipAction: "Skip",
  dockedSubmitting: "Submitting\u2026",
  dockedToolLabel: "Tool",
  dockedViewInThreadAction: "View in thread",
  expandToReviewAction: "Expand to review full details",
  expandToReviewHint: "Expand to review full details before approving",
  keyboardShortcutEnter: "Enter",
  postRejectionPlaceholder:
    "Tell the helper what to change or try instead\u2026",
});
