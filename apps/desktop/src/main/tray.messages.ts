import { defineMessages } from "@linger/service-kit/messages";

// The status line at the top of the tray menu and in the title bar.
export const statusMessages = defineMessages("status", {
  notConnected: "Not Connected",
  signInExpired: "Sign-in Expired · Reconnect This Computer",
  identityConflict: "Computer Identity Conflict · Reconnect This Computer",
  updateRequired: "Update Required",
  runtimeError: "Runtime Error · Restarting",
  starting: "Starting…",
  offline: "Offline · Reconnecting",
  running: { one: "Running {count} Task", other: "Running {count} Tasks" },
  idle: "Online · Idle",
});

// The tray menu, its tooltip and the update notifications.
export const trayMessages = defineMessages("tray", {
  tooltip: "LingerX · {status}",
  unreadMentions: {
    one: "{count} unread mention",
    other: "{count} unread mentions",
  },
  open: "Open LingerX",
  newNote: "New Note",
  actionCenter: "Action Center…",
  viewRunningTasks: {
    one: "View Running Task ({count})…",
    other: "View Running Tasks ({count})…",
  },
  reconnect: "Reconnect This Computer",
  connect: "Connect This Computer…",
  preventSleep: "Keep Awake While Idle",
  mobileCompanion: "Mobile Companion…",
  hudIsland: "Dynamic Island HUD",
  resetHudPosition: "Reset HUD to Top Center",
  showLogs: "Show Logs",
  saveDiagnostics: "Save Diagnostics…",
  sendDiagnostics: "Send Diagnostics…",
  quit: "Quit LingerX",
  checkForUpdates: "Check for Updates…",
  checkingForUpdates: "Checking for Updates…",
  downloading: "Downloading Update {version}…",
  restartToUpdate: "Restart to Update ({version})",
  waiting: "Updating to {version} When Tasks Finish",
  autoWaiting: "Waiting for Idle to Auto-Update ({version})",
  stopTasksAndUpdateNow: "Stop Tasks & Update Now ({version})",
  cancelUpdateWait: "Cancel Waiting",
  download: "Download LingerX {version}…",
  serviceDownloading: "Downloading Service Update…",
  updateServices: "Update Services",
  serviceWaiting: "Will Update Services When Tasks Finish",
  serviceAutoWaiting: "Waiting for Idle to Auto-Update Services",
  stopTasksAndUpdateServicesNow: "Stop Tasks & Update Services Now",
  serviceInstalling: "Updating Services…",
  updateFailed: "Update Failed: {reason}",
  tryUpdatingAgain: "Try Updating Again",
  availableTitle: "Update available",
  available: "LingerX {version} is available. Click to open its download page.",
  readyTitle: "Update ready",
  ready:
    "LingerX {version} is downloaded. Click to restart LingerX and update.",
  signInFirst: "Sign in first",
  signInFirstDetail:
    "Sign in to LingerX in the window, then choose Connect This Computer again.",
  enrollFailed: "Couldn't connect this computer",
  computerUse: "Computer Use",
  stopUsingApp: "Stop Using {app}",
  stopAllComputerUse: "Stop All Computer Use",
});
