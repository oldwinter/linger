import { defineMessages } from "@/i18n/messages";

/** Messages for the lazy-loaded v12 desktop update orb and macOS update sheet. */
export const desktopUpdateMessages = defineMessages("desktopUpdate", {
  close: "Close",
  titleCheckFailed: "Unable to Check for Updates",
  titleVersion: "LingerX {version}",
  currentVersion: "Current v{version}",

  // Bottom-left porcelain orb tooltip & accessible labels
  tooltipAvailable: "New update v{version} · Click to download",
  tooltipReady: "Update v{version} ready · Click to update",
  tooltipDownloading: "Downloading update v{version}…",
  tooltipDownloadingPercent: "Downloading update v{version} · {percent}%",
  tooltipWaiting: "Update v{version} ready · Waiting for tasks",
  tooltipInstalling: "Updating to v{version}…",
  tooltipRollback: "Last update didn't finish · Click for details",
  tooltipFailed: "Update failed · Click to retry",
  tooltipFailedVersion: "Failed to update to {version}",
  tooltipCheckFailed: "Couldn't check for updates · Click to retry",

  // Sheet header single-line status subtitle
  subReadyReload: "Ready to install with a quick page reload",
  subReadyServices: "Ready to install with a quick service restart",
  subReadyApp: "Ready to install after restarting LingerX",
  subAvailableShell: "A new installer is available to download",
  subDownloading: "Downloading in the background",
  subDownloadingRetrying:
    "Connection interrupted — resuming automatically from cached progress",
  subWaiting: "Ready once your active task finishes",
  subWaitingVoice: "Waiting for your active voice session to finish",
  subWaitingBreaking:
    "Includes a runtime change; will restart automatically once active tasks finish",
  subWaitingCleanRestart:
    "Will restart automatically once active tasks finish on this installation",
  subInstalling: "Applying update…",
  subRollback: "Last update didn't finish; still on v{version}",
  subCheckFailed:
    "Currently running {version}. Could not reach the update server.",
  subFailed: "Could not complete update; staying on v{version}",
  subFailedNetwork:
    "Network or proxy connection interrupted; staying on v{version}",
  subFailedVerification:
    "Package verification or signature check failed; staying on v{version}",
  subChecking: "Checking for updates…",
  subUpToDate: "LingerX is up to date",
  subUpToDateCheckedAt: "LingerX is up to date · Checked at {time}",
  subUpdated: "Just updated — up to date",

  // Lightweight top porcelain capsules (post-hot-update & manual up-to-date check)
  completedToast: "Updated to LingerX {version}",
  upToDateToast: "You're up to date (v{version})",
  viewReleaseNotes: "Release notes",
  dismissNotice: "Dismiss update notice",

  // Inline progress band (downloading)
  downloadingLabel: "Downloading LingerX {version}",
  downloadingPreparing: "Preparing…",
  downloadingProgress: "{percent}% — {downloaded} of {total}",
  downloadingRetrying:
    "Connection interrupted — resuming automatically (retry {attempt})…",
  downloadingCachedHint: "{downloaded} of {total} cached locally",

  // Understated rollback / error footnote below the release notes plate
  actionFailed: "Could not complete this update action. Please try again.",
  rollbackBanner:
    "Update verification did not finish. You can retry whenever you're ready.",
  checkFailedNetworkBanner:
    "Unable to reach the update server. Check your internet connection and try again.",
  checkFailedGenericBanner:
    "Couldn't check for updates right now. Please try again later.",
  installFailedNetworkBanner:
    "The update download was interrupted. Check your internet connection and try again.",
  installFailedLockedWithAppsBanner:
    "Couldn't finish installing because {apps} is using LingerX files. Close {apps} and try again.",
  installFailedLockedBanner:
    "Couldn't finish installing because another app is using LingerX files. Close running apps and try again.",
  installFailedDiskFullBanner:
    "Not enough free disk space to complete the update. Free up space and try again.",
  installFailedPermissionBanner:
    "Access to the installation folder was blocked. Check your antivirus or folder permissions and try again.",
  installFailedGenericBanner:
    "Could not complete the update. Please try again later.",
  failedNetworkTitle: "Network or proxy connection interrupted",
  failedNetworkCachedHint:
    "{downloaded} of {total} cached locally — retrying will resume from where it stopped.",
  failedNetworkHint:
    "Check your network or proxy settings and retry, or download manually from the Releases page.",
  failedVerificationTitle: "Package verification or signature failed",
  failedVerificationHint:
    "The incomplete or invalid download was cleared. Redownload for a fresh copy, or download manually from the Releases page.",

  // Single-version dynamic release notes
  notesInstalledEyebrow: "Installed version {version} · Release notes",
  notesLeadDefault:
    "This update includes the following improvements and fixes:",
  notesLeadInstalled: "This installed version includes:",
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
  openReleasePage: "Download from Releases",
  retryDownload: "Retry Download",
  redownload: "Redownload",
  stopTasksAndUpdateNow: "Stop Tasks & Update Now",
  updateNow: "Update Now",
  download: "Download",
  waitingCta: "Waiting…",
  updatingCta: "Updating…",
  tryAgain: "Try Again",
  checkAgain: "Check Again",
  checkingCta: "Checking…",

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
  deferredActionFailed:
    "Could not switch the background engine right now. Please try again.",
  deferredDrainAction: "Switch after current tasks",
  deferredCancelDrainAction: "Allow new tasks",
  deferredForceAction: "Switch now",
  deferredForceConfirmPrompt: "Stop active tasks and switch engine now?",
  deferredForceConfirmOk: "Confirm switch",
  deferredForceConfirmCancel: "Cancel",
  deferredRetryAction: "Retry switch",
});
