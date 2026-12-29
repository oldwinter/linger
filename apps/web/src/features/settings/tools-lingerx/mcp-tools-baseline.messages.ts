import { defineMessages } from "@/i18n/messages";

export const mcpToolsBaselineMessages = defineMessages("mcpToolsBaseline", {
  sectionTitle: "Extension tool changes waiting for your review",
  sectionTitleInitial: "New extension tools waiting for your review",
  sectionDescription:
    "Tools on {computer} changed since they were last trusted and stay paused until you approve or keep them blocked.",
  sectionDescriptionInitial:
    "First-time high-risk extension tools on {computer} stay paused until you review and trust them or keep them blocked.",
  sectionDescriptionMixed:
    "Extension tools on {computer} need your review before agents can run them.",
  sectionDescriptionOffline:
    "{computer} is offline right now. Connect it or switch to another computer to review extension tools.",
  failClosedTitle: "Saved extension tool trust records could not be verified",
  failClosedDescription:
    "External extension tools on this computer stay blocked until the local trust file is repaired.",
  pendingBadge: {
    one: "{count} server awaiting review",
    other: "{count} servers awaiting review",
  },
  otherComputersPendingHint: {
    one: "{count} other computer also has extension tools waiting for review.",
    other:
      "{count} other computers also have extension tools waiting for review.",
  },
  selectedComputerHealthy:
    "All extension tools on {computer} match your trusted baseline.",
  selectedComputerLoading: "Checking extension tools on {computer}…",
  selectedComputerUnsupported:
    "{computer} needs an update before it can verify extension tool changes.",
  statusBlocked: "Paused for review",
  statusKeptBlocked: "Kept blocked",
  addedHeading: "Added tools",
  changedHeading: "Changed tools",
  removedHeading: "Removed tools",
  previousSummaryLabel: "Previously: {text}",
  updatedSummaryLabel: "Now: {text}",
  noDescription: "No description provided",
  summaryAdded: {
    one: "{count} added",
    other: "{count} added",
  },
  summaryChanged: {
    one: "{count} changed",
    other: "{count} changed",
  },
  summaryRemoved: {
    one: "{count} removed",
    other: "{count} removed",
  },
  summaryHighRisk: {
    one: "{count} high-risk",
    other: "{count} high-risk",
  },
  summaryExemptClaim: {
    one: "{count} asks to skip approval",
    other: "{count} ask to skip approval",
  },
  summaryInitialPrefix: "First-time review · {details}",
  summaryDriftedPrefix: "Changed since last trusted · {details}",
  summaryNoToolDiff: "Tool definitions changed",
  summaryPartSeparator: ", ",
  summaryRiskSeparator: " · ",
  approveInitialAction: "Trust tools",
  approveAction: "Trust updated tools",
  approvingAction: "Preparing…",
  rejectAction: "Keep blocked",
  rejectingAction: "Updating…",
  retryLoadAction: "Retry",
  confirmModalTitle: "Confirm trusting extension tools",
  confirmModalInitialTitle: "Confirm trusting new extension tools",
  confirmModalSubtitle:
    "Review the frozen tool summary from {computer} before approving.",
  confirmOwnerRequester: "You (Computer owner)",
  confirmSubmitAction: "Confirm and trust",
  confirmSubmittingAction: "Applying…",
  confirmCancelAction: "Cancel",
  confirmDeniedNotice: "Confirmation cancelled — these tools stay blocked.",
  confirmDenyErrorNotice:
    "Could not cancel this confirmation right now. Check your connection and try again.",
  confirmExpiredNotice:
    "This confirmation expired before it was approved. Start a fresh review when ready.",
  confirmPendingTimeoutNotice:
    "Approval is still being applied on {computer}. Retry refreshing in a moment.",
  confirmRoomUnavailableNotice:
    "Open or join a Room in this workspace before confirming extension tool changes.",
  confirmUnknownNotice:
    "Approval was sent to {computer}, but its final result could not be confirmed yet. Click Retry to refresh current status.",
  computerOfflineNotice: "{computer} went offline. Reconnect it and try again.",
  conflictNotice:
    "These tools changed again while you were reviewing. The latest changes are loaded below — review them before trusting.",
  conflictRefreshFailedNotice:
    "These tools changed again, and the latest changes could not be loaded right now. Click Retry to reload before trusting.",
  storageErrorNotice:
    "Could not verify or save the local tool trust file on {computer}. External tools stay blocked until the file is repaired.",
  unsupportedErrorNotice:
    "Update this Computer before reviewing extension tool trust changes.",
  loadErrorNotice:
    "Could not check extension tool changes on {computer}. Check your connection and try again.",
  actionErrorNotice: "Could not update tool trust right now. Please try again.",
  riskConfirmationExempt: "Asks to skip approval",
  riskDestructive: "Can delete data",
  riskExecShell: "Can run commands",
  riskFilesystemWrite: "Can edit files",
  riskNetworkOutbound: "Connects outside",
  riskCredentialAccess: "Accesses credentials",
  riskBrowserControl: "Controls browser or screen",
  riskNotReadOnly: "Can make changes",
  riskReadOnly: "Read-only",
  changeDescription: "Instructions changed",
  changeInputSchema: "Inputs changed",
  changeOutputSchema: "Outputs changed",
  changeAnnotations: "Permissions changed",
  changeMeta: "Metadata changed",
  changeTitle: "Title changed",
  changeReadOnlyFlip: "Read-only claim changed",
  changeExemptClaim: "Added skip-approval claim",
});
