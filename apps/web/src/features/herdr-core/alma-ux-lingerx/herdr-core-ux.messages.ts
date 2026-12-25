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
});
