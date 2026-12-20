import { defineMessages } from "@/i18n/messages";

/**
 * Copy for expired approval safe re-request and queued message
 * withdraw-to-draft recovery.
 */
export const recoveryLingerxMessages = defineMessages("recoveryLingerx", {
  draftAgentChange:
    "The earlier Agent update confirmation for \u201c{title}\u201d expired. Please prepare a fresh confirmation with the latest changes.",
  draftCliAction:
    "The earlier high-risk confirmation for \u201c{title}\u201d expired without running. If still needed, please generate a new confirmation card for review.",
  draftConnectorWrite:
    "The earlier confirmation for \u201c{title}\u201d expired. Please prepare a fresh confirmation with the latest details.",
  draftExternalAccess:
    "The earlier external access request for \u201c{title}\u201d expired. Please prepare a fresh access request so I can review it.",
  draftGeneric:
    "The earlier request for \u201c{title}\u201d expired. Please prepare a fresh request so I can review it.",
  draftRoomCreation:
    "The earlier Room creation request for \u201c{title}\u201d expired. Please prepare a fresh request so I can review it.",
  draftRuntimePermission:
    "The earlier permission request for \u201c{title}\u201d expired. If this step is still needed, please request permission again.",
  fallbackCardTitle: "this action",
  queuedFallbackCopiedToast: "Withdrawn message copied.",
  queuedFallbackCopyAction: "Copy text",
  queuedFallbackCopyFailedToast: "Could not copy withdrawn message.",
  queuedFallbackDismissAria: "Dismiss recovered draft notice",
  queuedFallbackNotice:
    "Withdrawn message kept here because the composer is unavailable: {preview}",
  queuedRestoredToDraftToast:
    "Queued message withdrawn and restored to your composer.",
  queuedWithdrawAria: "Withdraw queued message to draft: {preview}",
  queuedWithdrawHint:
    "Withdraw before the Agent claims it and restore the text to your composer",
  queuedWithdrawHintExpert:
    "Withdraw before the Agent claims it and append the text to your composer draft",
  queuedWithdrawLabel: "Withdraw to draft",
  rerequestAction: "Request again",
  rerequestActionAria: "Draft a follow-up to request {title} again",
  rerequestHint:
    "Fills the composer draft only; a fresh confirmation card will be created after you post it",
  rerequestHintExpert:
    "Fills the composer draft only; posting creates a fresh confirmation card without reusing the expired digest lock",
  rerequestPlacedAction: "Placed in draft",
  rerequestToastPlaced:
    "Follow-up draft placed in the composer. Review and send when ready.",
  rerequestToastUnavailable:
    "Composer is unavailable right now. Copy or post a follow-up manually.",
});
