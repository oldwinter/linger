import { defineMessages } from "@/i18n/messages";

/**
 * Copy for approval card anti-misclick guardrails, keyboard hints, and
 * post-rejection composer guidance.
 */
export const approvalUxMessages = defineMessages("approvalUxLingerx", {
  cooldownGuardedHint: "Ready in a moment\u2026",
  expandToReviewAction: "Expand to review full details",
  expandToReviewHint: "Expand to review full details before approving",
  keyboardShortcutEnter: "Enter",
  postRejectionPlaceholder:
    "Tell the helper what to change or try instead\u2026",
});
