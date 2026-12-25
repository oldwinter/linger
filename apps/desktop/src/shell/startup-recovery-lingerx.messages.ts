import { defineMessages } from "@linger/service-kit/messages";

// Standalone cold-start recovery page (app://shell/startup-recovery-lingerx.html).
// Primary headings, descriptions, and actions intentionally avoid developer
// jargon so everyday users immediately understand their data is safe and how
// to recover. Sanitized technical tokens live strictly inside the collapsible
// diagnostic details panel.
export const startupRecoveryMessages = defineMessages("startupRecovery", {
  pageTitle: "LingerX · Local Service Recovery",
  brandName: "LingerX",
  statusBadgeStarting: "Starting",
  statusBadgeAutoRetrying: "Auto-retrying",
  statusBadgeRetrying: "Restarting",
  statusBadgeTimeout: "Startup timed out",
  statusBadgeDiskFull: "Local service paused",
  statusBadgeFailed: "Startup interrupted",
  statusBadgeInterrupted: "Recovery paused",
  statusBadgeManualRecovery: "Manual check needed",
  statusBadgeReplanRequired: "Setup review needed",
  statusBadgeExhausted: "Retry needed",

  titleStarting: "Starting local service",
  titleAutoRetrying: "Automatically restarting local service",
  titleRetrying: "Restarting local service",
  titleTimeout: "Local service startup timed out",
  titleDiskFull: "Your disk is full",
  titleFailed: "Local service could not start",
  titleInterrupted: "Automatic recovery was paused",
  titleManualRecovery: "Pre-start recovery did not finish",
  titleReplanRequired: "Local configuration needs review",
  titleExhausted: "Local service did not start after retries",

  descriptionStarting:
    "LingerX is starting its local service on this computer. Your conversations and local data are safely preserved.",
  descriptionDiskFull:
    "Free up some disk space on this computer, then choose Restart Local Service.",
  diskFullNoticeLabel:
    "You can move other files to another drive. Keep your LingerX data in place.",
  descriptionAutoRetrying:
    "Startup took longer than usual right after boot. LingerX is automatically retrying ({attempt}/{maxAutoAttempts}); your conversations and local data are safely preserved.",
  descriptionRetrying:
    "Restarting the local service on this computer. This usually takes a few seconds and opens your workspace automatically once ready.",
  descriptionTimeout:
    "The local service took too long to respond, which can happen when the computer just restarted or disk activity is high. Your conversations and local data are safely preserved.",
  descriptionFailed:
    "The local service stopped before finishing startup. Your conversations and local data are safely preserved—try restarting it below.",
  descriptionInterrupted:
    "Automatic startup recovery was paused by another maintenance operation. Your conversations and local data are safely preserved—click below to restart the local service.",
  descriptionManualRecovery:
    "A recovery step after an interrupted update did not finish automatically. LingerX paused startup to avoid making further changes. Open the logs or save diagnostics to check what needs attention, then try restarting or run setup again.",
  descriptionReplanRequired:
    "The saved local setup needs to be reviewed or confirmed before starting. Your conversations and local data will not be deleted—open Set Up Again to review your configuration, or try restarting below.",
  descriptionExhausted:
    "Automatic recovery reached its limit without the local service coming online. Your conversations and local data are safely preserved—you can try restarting manually or inspect the diagnostic summary.",

  dataSafeLabel:
    "All conversations, settings, and local files remain safely stored on this computer.",
  manualRecoveryNoticeLabel:
    "Pre-start recovery is incomplete, so local data status cannot be verified automatically yet. Retrying only re-checks the pre-start step.",
  replanNoticeLabel:
    "Retrying re-applies the current configuration. To review or pick a new configuration, choose Set Up Again.",

  progressAutoRetryCountdown: "Retrying automatically in {seconds}s…",
  progressRestartingNow: "Restarting local service, please wait…",
  progressStartingNow: "Preparing local service…",

  retryButton: "Restart Local Service",
  retryButtonBusy: "Restarting Local Service…",
  retryShortcutHint: "Press Enter to retry",

  diagnosticsToggleShow: "View diagnostic details",
  diagnosticsToggleHide: "Hide diagnostic details",
  diagnosticsHeading: "Redacted diagnostic summary",
  diagnosticsLabelStage: "Stage",
  diagnosticsLabelSubstep: "Sub-step",
  diagnosticsLabelElapsed: "Elapsed",
  diagnosticsLabelAttempt: "Attempt",
  diagnosticsLabelErrorCode: "Error code",
  diagnosticsLabelTimestamp: "Recorded",
  diagnosticsValueUnknown: "Not reported",
  diagnosticsElapsedMs: "{ms} ms",
  diagnosticsAttemptRatio: "{attempt} / {max}",

  copyDiagnostics: "Copy redacted diagnostics",
  copyDiagnosticsSuccess: "Redacted diagnostics copied",
  copyDiagnosticsFailed: "Could not copy diagnostics",

  openLogs: "Open Logs",
  saveDiagnostics: "Save Diagnostics",
  sendDiagnostics: "Send Diagnostics",
  setUpAgain: "Set Up Again",

  resetConfirmTitle: "Run setup again?",
  resetConfirmSubtitle: "Re-open the setup wizard to check your configuration",
  resetConfirmBody:
    "Your conversations and local data will not be deleted. Use this only if restarting the local service repeatedly fails.",
  resetConfirmAction: "Continue to setup",
  cancel: "Cancel",
  closeDialog: "Close",
});
