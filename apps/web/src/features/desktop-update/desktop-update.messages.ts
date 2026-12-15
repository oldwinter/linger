import { defineMessages } from "@/i18n/messages";

/** Messages for the lazy-loaded v12 desktop update orb and macOS update sheet. */
export const desktopUpdateMessages = defineMessages("desktopUpdate", {
  close: "Close",
  titleCheckFailed: "Unable to Check for Updates",
  titleVersion: "LingerX {version}",
  currentVersion: "Current {version}",

  // Bottom-left porcelain orb tooltip & accessible labels
  tooltipAvailable: "LingerX {version} available",
  tooltipDownloading: "Downloading {version}",
  tooltipDownloadingPercent: "Downloading {version} · {percent}%",
  tooltipWaiting: "Waiting to install {version}",
  tooltipInstalling: "Installing {version}",
  tooltipRollback: "Previous update rolled back",
  tooltipFailed: "Update failed",
  tooltipFailedVersion: "Failed to update to {version}",

  // Sheet header single-line status subtitle
  subReadyReload: "Ready to install with a quick page reload",
  subReadyServices: "Ready to install with a quick service restart",
  subReadyApp: "Ready to install after restarting LingerX",
  subAvailableShell: "A new installer is available to download",
  subDownloading: "Downloading in the background",
  subWaiting: "Ready once your active task finishes",
  subWaitingVoice: "Waiting for your active voice session to finish",
  subWaitingBreaking:
    "Includes a runtime change; will restart automatically once active tasks finish",
  subWaitingCleanRestart:
    "Will restart automatically once active tasks finish on this installation",
  subInstalling: "Applying update…",
  subRollback: "Previous update rolled back safely to {version}",
  subCheckFailed:
    "Currently running {version}. Could not reach the update server.",
  subFailed: "Could not complete update; staying on {version}",
  subChecking: "Checking for updates…",
  subUpToDate: "LingerX is up to date",

  // Inline progress band (downloading)
  downloadingLabel: "Downloading LingerX {version}",
  downloadingPreparing: "Preparing…",
  downloadingProgress: "{percent}% — {downloaded} of {total}",

  // Understated rollback / error footnote below the release notes plate
  rollbackBanner:
    "Package verification did not complete. Retry whenever you're ready.",
  checkFailedBanner: "Update check failed: {error}",
  failedBanner: "Update failed: {error}",

  // Single-version dynamic release notes
  notesLeadDefault:
    "This update includes the following improvements and fixes:",
  notesLoading: "Loading release notes…",
  notesCheckFailed:
    "LingerX couldn't check whether a newer version is available. Verify your network or proxy settings and check again.",
  notesEmptyFallback:
    "Detailed release notes aren't available for this version. It includes general improvements and stability fixes.",
  notesLatestFallbackLead:
    "Detailed notes for this build aren't bundled yet. Showing latest release notes (v{version}):",
  notesUpToDate: "You are running the latest available version of LingerX.",

  // Footer action buttons
  notNow: "Not Now",
  hide: "Hide",
  cancelDownload: "Cancel Download",
  cancelWaiting: "Cancel Waiting",
  downloadInBrowser: "Download in Browser",
  stopTasksAndUpdateNow: "Stop Tasks & Update Now",
  updateNow: "Update Now",
  download: "Download",
  waitingCta: "Waiting…",
  updatingCta: "Updating…",
  tryAgain: "Try Again",
  checkAgain: "Check Again",
  checkForUpdates: "Check for Updates",
  checkingCta: "Checking…",
  viewReleaseNotes: "View Release Notes",

  // 5-second What's New Highlight gift rail & guard report
  giftTitle: "What's New Highlight",
  giftOrbTooltip: "What's New Highlight · {version}",
  giftVersionRange: "{from} \u2192 {to}",
  giftVersionSingle: "v{version}",
  giftForYou: "For you",
  giftTryIt: "Try it",
  giftGotIt: "Got it",
  giftEvolutionAtlas: "Full Evolution Atlas",
  giftMoreCount: "+{count} more",
  giftLoadError: "Could not load release notes right now. Try again later.",
  giftFallbackFixes: "This release focuses on reliability and stability fixes.",
  giftGuardKeptOps: {
    one: "Guard report: {count} active task stayed online during upgrade.",
    other: "Guard report: {count} active tasks stayed online during upgrade.",
  },
  giftGuardAutoResumed: {
    one: "Guard report: {count} task resumed automatically after upgrade.",
    other: "Guard report: {count} tasks resumed automatically after upgrade.",
  },
  giftGuardDaemonKept:
    "Guard report: background daemon stayed connected during upgrade.",
  giftGuardCleanUpgrade:
    "Guard report: background upgrade completed with local data intact.",

  // Deferred background engine switch strip (after zero-interrupt shell restart)
  deferredPendingWithTasks: {
    one: "Updated to {version} · Background engine will switch after {count} active task finishes",
    other:
      "Updated to {version} · Background engine will switch after {count} active tasks finish",
  },
  deferredPendingIdle:
    "Updated to {version} · Switching background engine once idle",
  deferredDraining: "Draining tasks to switch background engine to {version}…",
  deferredSwitching: "Switching background engine to {version}…",
  deferredFailed: "Background engine switch failed",
  deferredDrainAction: "Switch after current tasks",
  deferredCancelDrainAction: "Allow new tasks",
  deferredForceAction: "Switch now",
  deferredForceConfirmPrompt: "Stop active tasks and switch engine now?",
  deferredForceConfirmOk: "Confirm switch",
  deferredForceConfirmCancel: "Cancel",
  deferredRetryAction: "Retry switch",
});
