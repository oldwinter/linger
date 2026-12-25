import { defineMessages } from "@/i18n/messages";

export const herdrCoreUxMessages = defineMessages("herdrCoreUx", {
  reconnectingBanner: "Reconnecting to live terminal stream…",
  simpleWorkbenchTitle: "Assistant Terminals",
  simpleConnectingTerminal: "Connecting to terminal…",
  simpleNotInstalledTitle:
    "Local terminal service is not installed on this Computer",
  simpleNotInstalledBody:
    "Install the local terminal service on this Computer, then refresh to view and control your terminals.",
  simpleUnavailableTitle: "Local terminal service is paused",
  simpleUnavailableBody:
    "Start the local terminal service on this Computer to open and guide your terminals.",
  simpleStartLocalService: "Start terminal service",
  simpleInteractiveMode: "Live Terminal",
  simpleDropFileHint: "Drag and drop a file to upload (max 8 MiB)",
  simpleKeepRecoveryHint:
    "Auto-restart is on. You can resume the last screen after a pause.",
  simpleCockpitOffline: "Terminal service offline",
  simpleCockpitNotInstalled: "Terminal service not installed",
  simpleCockpitUnavailable: "Terminal service paused",
  simpleCockpitUnavailableHint:
    "Install or start the local terminal service on this Computer to monitor terminals here.",
  promptCardTitle: "Action required",
  promptCardSubmit: "Submit",
  promptCardRawScreenToggle: "Screen preview",
  promptCardCustomReplyLabel: "Custom reply",
  promptCardCustomReplyPlaceholder: "Type your answer…",
  promptCardCustomReplySend: "Send reply",
  promptCardScreenChanged:
    "The prompt updated on screen before sending. Review the refreshed options below.",
  promptCardPromptDismissed:
    "This prompt is no longer waiting on screen. Nothing was sent.",
  promptCardVerifying: "Checking screen…",
  promptCardSending: "Sending…",
  promptCardReadOnlyHint: "Click Take Over to reply to this prompt.",
  promptCardClippedHint: "Earlier output continues above the visible screen.",
  promptCardOptionCount: {
    one: "{count} option",
    other: "{count} options",
  },
  promptCardDismiss: "Hide prompt card",
  turnCopyReply: "Copy reply",
  turnCopied: "Copied",
  turnChangesToggle: "Toggle file changes ({files} files, +{plus} -{minus})",
  turnChangesFileCount: {
    one: "{count} file changed",
    other: "{count} files changed",
  },
  turnDiffShowFull: "Show full diff ({lines} more lines)",
  turnDiffTruncatedNotice: "Showing first {shown} of {total} lines.",
  turnDiffNoLines: "No line-level diff recorded.",
  conversationWorkingQuiet: "Assistant is working…",
  optimisticSentBadge: "Sent",
  sidebarGroupModeLabel: "Group terminals",
  sidebarGroupFlat: "Tree",
  sidebarGroupStatus: "Status",
  sidebarGroupTime: "Time",
  sidebarStatusNeedsYou: "Needs you",
  sidebarStatusWorking: "Working",
  sidebarStatusDone: "Done",
  sidebarTimeToday: "Today",
  sidebarTimeYesterday: "Yesterday",
  sidebarTimePrevious7Days: "Previous 7 Days",
  sidebarTimeEarlier: "Earlier",
  attachTerminalTarget: "{action} {target}",
  closePaneTarget: "{action} — {target}",
  killTerminalTarget: "{action} — {target}",
  sessionRepairTitleSimple: "Desktop session needs repair",
  sessionRepairBodySimple:
    "The local terminal service is not running in a desktop graphical session, which may prevent reading sign-in credentials. Click Repair to restore it.",
  sessionRepairHoldersBodySimple:
    "Some running terminal sessions are still waiting to finish a smooth transfer. Click Repair to complete it.",
  sessionRepairExpertMeta:
    "Session: {manager} · Retired SSH holders: {holders}",
  sessionRepairAction: "Repair session",
  sessionRepairing: "Repairing…",
  sessionRepairCooldown: "Retry in {seconds}s",
  sessionRepairSuccess: "Desktop terminal session restored.",
  sessionRepairSuccessWithHolders: {
    one: "Desktop terminal session restored ({count} session handed off smoothly).",
    other:
      "Desktop terminal session restored ({count} sessions handed off smoothly).",
  },
  sessionRepairAlreadyHealthy: "Desktop terminal session is already healthy.",
  sessionRepairIncompleteUnverifiedHolders:
    "Session switched, but some existing sessions could not be verified and were left untouched.",
  sessionRepairIncompleteUnconfirmed:
    "Could not confirm the local terminal session state. Please retry from LingerX Desktop.",
  sessionRepairIncompleteVerificationFailed:
    "Repair ran, but the desktop session could not be verified as healthy yet.",
  sessionRepairIncompleteStillBackground:
    "The local terminal service is still outside a desktop graphical session. Open LingerX Desktop on this Mac and try again.",
  sessionRepairIncompleteHoldersRemaining:
    "Some older terminal sessions could not be transferred yet. Try Repair again in a moment.",
  sessionRepairIncompleteFallback:
    "Session repair did not finish cleanly. Check the details and try again.",
  sessionRepairFailedSimple:
    "Could not repair the desktop terminal session right now. Please try again from LingerX Desktop.",
  sessionRepairNonGuiError:
    "Open LingerX Desktop inside an active Mac desktop session, then retry Repair.",
  sessionRepairCooldownNotice:
    "Repair was just attempted. Wait {seconds}s before trying again.",
  sessionRepairDismiss: "Dismiss session notice",
  ptyCapacityBadgeSimple: "Terminal slots: {used} / {max}",
  ptyCapacityBadgeExpert: "PTY: {used} / {max}",
  ptyCapacityWarningTitleSimple: "Terminal capacity is nearly full",
  ptyCapacityWarningBodySimple:
    "Only {remaining} open terminal slots remain ({used} / {max}). Close unused terminals so new sessions can start.",
  ptyCapacityWarningBodyExpert:
    "Remaining host PTY slots ({remaining}) reached the reserve threshold ({reserve}) at {used} / {max}. Close unused terminals to free slots.",
  ptyExhaustedSimple:
    "Too many terminals are open on this computer to start another one. Close unused terminals and try again.",
  ptyExhaustedExpert:
    "Host PTY capacity exhausted (503 pty_exhausted). Close unused terminals to free slots before launching another session.",
  ptyJumpToTerminals: "View open terminals",
  paneHealthDisconnectedTitle: "Session disconnected",
  paneHealthDisconnectedBodySimple:
    "This terminal lost its connection. Reconnect to resume working here.",
  paneHealthDisconnectedBodyExpert:
    "Pane health detected a disconnected session. Reconnect or inspect the resume command below.",
  paneHealthReconnectAction: "Reconnect",
  paneHealthResumeCommandLabel: "Resume command",
  paneHealthUsageLimitTitle: "Usage limit reached",
  paneHealthUsageLimitWindowReset: "{window} · Resets in {countdown}",
  paneHealthUsageLimitResetReady: "{window} · Reset window reached",
  paneHealthUsageLimitFallbackBody:
    "This assistant paused because its current usage limit was reached.",
  paneHealthWindowSession: "Session window",
  paneHealthWindow5h: "5-hour window",
  paneHealthWindowDaily: "Daily window",
  paneHealthWindowWeekly: "Weekly window",
  paneHealthWindowMonthly: "Monthly window",
  paneHealthWindowDefault: "Quota window",
  sidebarHealthDisconnected: "Disconnected",
  sidebarHealthUsageLimit: "Quota limit",
  diffQuoteSnippetAction: "Quote",
  diffReferencePathAction: "Reference",
  diffQuoteStagedNotice: "Added to composer tray: {label}",
  quoteTrayLabel: "Staged file quotes",
  quoteKindSnippet: "Quote",
  quoteKindReference: "Ref",
  quoteTrayExpandPreview: "Preview",
  quoteTrayCollapsePreview: "Collapse",
  quoteTrayJumpSource: "Jump to {label}",
  quoteTrayDismissCard: "Dismiss {label}",
  quoteTrayCount: {
    one: "{count} item",
    other: "{count} items",
  },
  slashBridgeNotice:
    "{command} opens an interactive terminal picker that works best in Live Terminal.",
  slashBridgeSwitchAction: "Switch to Live Terminal",
  slashBridgeSwitchAndSendAction: "Send in Live Terminal",
});
