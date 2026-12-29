import { defineMessages } from "@/i18n/messages";

export const desktopUpdatesSettingsMessages = defineMessages(
  "desktopUpdatesSettings",
  {
    autoInstallFailed: "Could not update automatic install setting. Try again.",
    autoInstallHint:
      "Install verified updates automatically once running tasks and voice sessions stay idle for 10 seconds.",
    autoInstallLabel: "Auto-install updates when idle",
    cancelWaiting: "Cancel waiting",
    guardAutoResumed: {
      one: "Guard report: {count} task resumed automatically after the last upgrade.",
      other:
        "Guard report: {count} tasks resumed automatically after the last upgrade.",
    },
    guardCleanUpgrade:
      "Guard report: the last upgrade completed cleanly with local data intact.",
    guardDaemonKept:
      "Guard report: background daemon stayed connected during the last upgrade.",
    guardKeptOps: {
      one: "Guard report: {count} active task stayed online during the last upgrade.",
      other:
        "Guard report: {count} active tasks stayed online during the last upgrade.",
    },
    historyDbRestored: "Database restored",
    historyEmpty: "No automatic rollbacks recorded.",
    historyManualRecovery: "Manual check recommended",
    historyReasonAutomaticRollback: "Automatic rollback recorded",
    historyReasonManualRollback: "User-initiated verified version rollback",
    historySafeTag: "Schema compatible",
    historyStageHealthcheck: "Health check",
    historyStageMigrate: "Migration",
    historyStageWatchdog: "Startup guard",
    historyTitle: "Update health & rollback history",
    historyTransition: "{from} \u2192 {to}",
    historyUnsafeTag: "Schema locked",
    replayWhatsNewButton: "View highlight",
    replayWhatsNewHint: "Review the top highlights from {version} anytime.",
    replayWhatsNewLabel: "What's New Highlight",
    rollbackButton: "Version Rollback",
    rollbackConfirmCancel: "Cancel",
    rollbackConfirmCheckbox:
      "I understand local services will briefly restart to restore {version}.",
    rollbackConfirmDataSafe:
      "Your local data and conversation history remain unchanged after rolling back.",
    rollbackConfirmDescription: "Switch from LingerX {from} back to {to}.",
    rollbackConfirmSubmit: "Confirm rollback",
    rollbackConfirmTitle: "Confirm Version Rollback",
    rollbackCurrentLabel: "Current",
    rollbackDescription:
      "Return to the verified previous release stored on this computer if an upgrade affects your workflow.",
    rollbackErrorFailed:
      "Could not restore the previous version. Local data and conversation history remain unchanged.",
    rollbackErrorInvalidRequest:
      "Rollback target is locked to the locally verified previous release.",
    rollbackFailed: "Could not roll back: {error}",
    rollbackNoPrevious: "None stored",
    rollbackPreviousLabel: "Previous",
    rollbackReasonActiveOps:
      "Wait for running tasks and voice sessions to finish before rolling back.",
    rollbackReasonDenylisted:
      "The previous release previously failed startup checks and is blocked from automatic rollback.",
    rollbackReasonIntegrity:
      "The cached previous release failed integrity verification. Download the version you need from the official release page.",
    rollbackReasonNoPrevious:
      "No verified previous release is available on this computer yet.",
    rollbackReasonSchema:
      "Database schema version differs from the previous release. Automatic rollback is disabled to protect local data.",
    rollbackReasonShell:
      "The previous release requires a different LingerX desktop shell version. Download the matching installer from the official release page.",
    rollbackReasonUnavailable:
      "Version rollback is unavailable for this installation.",
    rollbackReasonUnsafe:
      "Automatic rollback is disabled because LingerX can’t confirm it’s safe to roll back to the version saved on this computer. Keep the current version or restore from an external backup.",
    rollbackReasonUpdateBusy:
      "Wait until the active update completes or is canceled before rolling back.",
    rollbackRollingBack: "Rolling back…",
    rollbackSafeBadge: "Rollback safe",
    rollbackSuccess:
      "Restored LingerX {version}. Local data and conversation history remain unchanged.",
    rollbackTitle: "Version Rollback",
    rollbackUnavailableBadge: "Rollback unavailable",
    title: "Updates",
    updateNow: "Update now",
    upgradedFromSummary: "Upgraded from {from} to {to}",
    versionSummary: "Current version {version}",
    waitingForIdle:
      "Waiting for running tasks to become idle before automatically updating to {version}.",
    waitingForIdleServices:
      "Waiting for running tasks to become idle before automatically updating services.",
  },
);
