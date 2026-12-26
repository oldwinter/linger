import { defineMessages } from "@/i18n/messages";

export const localModelsUxMessages = defineMessages("localModelsUx", {
  budgetComfortable: "Comfortable fit ≤ {size}",
  budgetEstimated: "Estimated model usage · {active} / {limit}",
  budgetEstimatedLimit: "Estimated model limit · {size}",
  budgetFitGuide: "Model fit guide",
  budgetHostUsed: "Host RAM {pct}% used",
  budgetKnown: "Known model usage · {active} / {limit}",
  budgetLimit: "Model limit · {size}",
  budgetNear: "Near model limit",
  budgetOther: "Other usage",
  budgetOver: "Over model limit",
  budgetPool: "Unified memory pool",
  budgetPoolFree: "Est. pool free",
  budgetPoolFreeSummary: "{used} / {total} used · {free} estimated free",
  budgetPoolSummary:
    "Unified pool · {used} of {total} used · {free} estimated free",
  budgetPoolUnavailable: "Unified pool usage unavailable",
  budgetTarget: "Default model target · {size}",
  budgetUnknown: "Model usage unavailable",
  budgetUsage: "Local model usage · {active} / {limit}",
  budgetWithin: "Within model budget",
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
  fluencyEstimatedExpert: "{tier} · ~{value} tok/s est.",
  fluencyEstimatedSimple: "{tier} · Estimated",
  fluencyMeasured: "Measured {value} tok/s",
  fluencyMeasuredExpert: "{tier} · {value} tok/s measured",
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
  logsCopySuccessToast:
    "Logs copied. Check for personal details before sharing.",
  logsDesktopOnlyBody:
    "Live local engine logs are read directly from the Desktop app's local daemon. Open LingerX Desktop on this machine to inspect sanitized logs offline.",
  logsDesktopOnlyTitle: "Available in LingerX Desktop",
  logsEmptyBody:
    "No log lines recorded for {source} yet. Load or run a local model to populate runtime output.",
  logsJumpToBottom: "Jump to bottom",
  logsLineCount: "{count} lines",
  logsOfflineRedactedBadge: "Local · Read only",
  logsOpenButton: "Engine logs",
  logsPausePolling: "Pause",
  logsRefreshButton: "Refresh",
  logsResumePolling: "Resume",
  logsSourceUnavailable: "No log file yet",
  logsSubtitle:
    "Common email addresses and home folders are masked. Check filenames and other personal details before sharing.",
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
  removeBusyNotice:
    "This model is running or downloading. Stop it first, then remove it.",
  removeCleanupPendingToast:
    "Moved to Trash, but the model list could not be updated yet. The files are safe in Trash; reopen Models to refresh.",
  removeDeletePermanently: "Delete permanently",
  removeFailedGeneric: "Could not remove this model. Please try again.",
  removeMovedToTrashToast:
    "Moved to Trash. Restore it from your system Trash anytime before emptying it.",
  removeMoveToTrash: "Move to Trash",
  removeOutcomeUnconfirmedNotice:
    "We could not confirm whether this model was deleted. Check the model list before retrying.",
  removePermanentCheckboxPlain: "Permanently delete immediately (skip Trash)",
  removePermanentCheckboxUpTo:
    "Permanently delete to free up to {size} immediately (skip Trash)",
  removePermanentDescriptionPlain:
    "Permanently deletes its files right away. This cannot be undone.",
  removePermanentDescriptionUpTo:
    "Permanently deletes its files and frees up to {size} of disk right away. This cannot be undone.",
  removePermanentlyDeletedToast: "Deleted permanently. Freed {size}.",
  removePermanentlyDeletedToastPlain: "Deleted permanently.",
  removeTrashDescription:
    "Moves its {size} of files to your system Trash. You can restore them from Trash later.",
  removeTrashUnavailableNotice:
    "This drive cannot move files to Trash. Tick “Permanently delete” if you want to remove it permanently.",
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
  storageModelsBusyWarning:
    "A model is running or downloading. Stop it first, then move the folder.",
  storageModelsCancelMove: "Cancel move",
  storageModelsCancelled: "Move cancelled.",
  storageModelsCurrent: "Current folder",
  storageModelsDesktopOnly:
    "Folder picking runs in the LingerX Desktop app on this computer.",
  storageModelsDescription:
    "Models you download live in one folder. Move it to another drive to free up space on this one.",
  storageModelsDismissNotice: "Dismiss notice",
  storageModelsDoneToast: "Models folder moved.",
  storageModelsEarlier: "Earlier move · separate from the current status",
  storageModelsFailedToast: "The move did not finish.",
  storageModelsInsufficientSpace:
    "Not enough free space on that drive for your models.",
  storageModelsInvalidTarget:
    "That folder cannot be used. Pick an empty folder outside the current models folder.",
  storageModelsManualLabel: "Folder path",
  storageModelsManualPlaceholder: "Folder path on this computer",
  storageModelsMoveButton: "Move models folder",
  storageModelsPickHint:
    "Pick a folder on another drive. An empty folder works best.",
  storageModelsPickTitle: "Choose a new folder",
  storageModelsPreviewCopy:
    "Another drive — files are copied and checked first, then switched over.",
  storageModelsPreviewSameDrive: "Same drive — moves almost instantly.",
  storageModelsPreviewSize: "{size} in {count} files",
  storageModelsProgress: "Moving models… {percent}%",
  storageModelsRemoteHint:
    "Move models folder is available on that computer in the LingerX Desktop app.",
  storageModelsReview:
    "Save any recovery location now. Reloading shows only the latest move.",
  storageModelsReviewSimple:
    "Switch to Engineering Mode on this computer and open the detailed view to check for retained files if you have access. Reloading shows only the latest move.",
  storageModelsShortcut: "Move models to another drive",
  storageModelsSizeFree: "{size} of models · {free} free on that drive",
  storageModelsStartMove: "Start move",
  storageModelsTitle: "Local models folder",
  variantSelectAction: "Select",
});
