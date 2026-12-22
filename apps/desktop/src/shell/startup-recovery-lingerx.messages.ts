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
  statusBadgeFailed: "Startup interrupted",
  statusBadgeExhausted: "Retry needed",

  titleStarting: "Starting local service",
  titleAutoRetrying: "Automatically restarting local service",
  titleRetrying: "Restarting local service",
  titleTimeout: "Local service startup timed out",
  titleFailed: "Local service could not start",
  titleExhausted: "Local service did not start after retries",

  descriptionStarting:
    "LingerX is starting its local service on this computer. Your conversations and local data are safely preserved.",
  descriptionAutoRetrying:
    "Startup took longer than usual right after boot. LingerX is automatically retrying ({attempt}/{maxAutoAttempts}); your conversations and local data are safely preserved.",
  descriptionRetrying:
    "Restarting the local service on this computer. This usually takes a few seconds and opens your workspace automatically once ready.",
  descriptionTimeout:
    "The local service took too long to respond, which can happen when the computer just restarted or disk activity is high. Your conversations and local data are safely preserved.",
  descriptionFailed:
    "The local service stopped before finishing startup. Your conversations and local data are safely preserved—try restarting it below.",
  descriptionExhausted:
    "Automatic recovery reached its limit without the local service coming online. Your conversations and local data are safely preserved—you can try restarting manually or inspect the diagnostic summary.",

  dataSafeLabel:
    "All conversations, settings, and local files remain safely stored on this computer.",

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
