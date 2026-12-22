import { defineMessages } from "@/i18n/messages";

export const localModelsUxMessages = defineMessages("localModelsUx", {
  byokAliasDescription:
    "For display only. Upstream API requests always send the real Model ID.",
  byokAliasLabel: "Display alias",
  byokAliasPlaceholder: "Optional friendly name (defaults to {model})",
  byokAliasPlaceholderEmpty: "Optional friendly name (max 64 chars)",
  byokAliasUpgradeRequired:
    "Upgrade LingerX on this computer to configure a custom display alias.",
  filterAllModels: "All models ({count})",
  filterFitsComputer: "Fits my computer ({count})",
  filterFitsEmptyBody:
    "No models match the current hardware memory filter. Clear the filter to browse all catalog models or choose a lighter version.",
  filterFitsEmptyReset: "Show all models",
  filterFitsEmptyTitle: "No models currently fit available memory",
  filterFitsVisionEmptyBody:
    "No vision models match the current hardware memory filter. Clear the filter to browse all vision models or choose a lighter version.",
  filterFitsVisionEmptyTitle: "No vision models currently fit available memory",
  fitAutoMatchedBadge: "Auto-matched size",
  fitAutoMatchedHint:
    "Automatically switched to a lighter version that fits this computer right now.",
  fluencyEstimatedHint:
    "Static reference ~{value} tok/s. Actual speed is shown once measured on this machine.",
  fluencyEstimatedHintSimple:
    "Estimated from this computer's specs. Updates after your first run.",
  fluencyMeasured: "Measured {value} tok/s",
  fluencyMeasuredHintSimple: "Measured from real replies on this computer.",
  fluencyMeasuredSimple: "{tier} · Measured",
  fluencyTierModerate: "Moderate",
  fluencyTierSilky: "Silky",
  fluencyTierSmooth: "Smooth",
  fluencyTierStrained: "Strained",
  fluencyTierTooLarge: "Too large",
  fluencyTierUsable: "Usable",
  inlineQuantAria: "Select quantization variant for {name}",
  inlineQuantAriaSimple: "Choose version for {name}",
  inlineQuantFitExceeds: "Too large",
  inlineQuantFitFitsNow: "Fits",
  inlineQuantFitTight: "Tight",
  inlineQuantInstalledTag: "Installed",
  inlineQuantLoadedTag: "Loaded",
  inlineQuantRecommendedTag: "Rec",
  inlineQuantStatusDownloading: "Downloading",
  inlineQuantStatusFailed: "Needs retry",
  inlineQuantStatusLoading: "Starting",
  logsAutoFollowActive: "Following live",
  logsAutoFollowPaused: "Scroll locked",
  logsCloseButton: "Close",
  logsCopiedButton: "Copied",
  logsCopyButton: "Copy logs",
  logsCopyFailedToast: "Could not copy logs to clipboard.",
  logsCopySuccessToast: "Engine logs copied to clipboard.",
  logsDesktopOnlyBody:
    "Live local engine logs are read directly from the Desktop app's local daemon. Open LingerX Desktop on this machine to inspect sanitized logs offline.",
  logsDesktopOnlyTitle: "Available in LingerX Desktop",
  logsEmptyBody:
    "No log lines recorded for {source} yet. Load or run a local model to populate runtime output.",
  logsJumpToBottom: "Jump to bottom",
  logsLineCount: "{count} lines",
  logsOfflineRedactedBadge: "Offline · Redacted",
  logsOpenButton: "Engine logs",
  logsPausePolling: "Pause",
  logsRefreshButton: "Refresh",
  logsResumePolling: "Resume",
  logsSourceUnavailable: "No log file yet",
  logsSubtitle:
    "Read-only sanitized tail from local inference engines on this computer.",
  logsTitle: "Local engine logs",
  logsTruncatedNotice: "Showing latest tail",
  makeRoomVariantNoLongerFitsNotice:
    "This version no longer fits your active filter after the latest check. Close this dialog to pick a lighter version or clear the filter.",
  makeRoomVariantNoLongerFitsToast:
    "{name} no longer fits your active filter and was not loaded.",
  quantTierBalanced: "Balanced",
  quantTierHighQuality: "High quality",
  quantTierLight: "Light",
  quantTierNearLossless: "Near-lossless",
  quantTierUltraLight: "Ultra-light",
  resetDefaultsAdvancedDescription:
    "Restore controllable local model tuning overrides to factory defaults and restart the local runtime cleanly.",
  resetDefaultsAdvancedTitle: "Parameter recovery",
  resetDefaultsButton: "Reset defaults & restart",
  resetDefaultsDesktopOnlyToast:
    "One-click parameter reset and engine restart is only available in LingerX Desktop on this computer.",
  resetDefaultsFailedToast: "Could not reset default parameters: {reason}",
  resetDefaultsNoopToast:
    "Local model parameters are already at factory defaults. No reset needed.",
  resetDefaultsRunning: "Resetting…",
  resetDefaultsSuccessHotRestoredToast:
    "Restored {count} default parameters (no engine restart needed).",
  resetDefaultsSuccessRestartedToast:
    "Restored {count} default parameters and restarted local engine.",
  resetDefaultsSuccessToast:
    "Default parameters restored and local model health refreshed.",
  simpleDegradationMemoryAdjusted:
    "Adjusted automatically to fit available memory",
  simpleFallbackModelName: "Local model",
  simpleIssueLoadFailed: "Could not start this model on this computer",
  simpleIssueUnavailable: "Not available for this computer right now",
  simpleMemoryAdjustedBadge: "Auto-adjusted for memory",
  simpleQualityHeading: "Version quality",
  simpleVariantsColSpeed: "Experience",
  simpleVariantsHeading: "Available versions ({count})",
  variantSelectAction: "Select",
});
