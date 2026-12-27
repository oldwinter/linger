import { defineMessages } from "@/i18n/messages";

export const storageManagerMessages = defineMessages("storageManager", {
  tabTitle: "Storage & Files",
  libraryHeaderButton: "Storage",
  heading: "Storage & Files",
  subtitle: "See where space goes and safely free caches or trashed files.",
  modeSimple: "Simple",
  modeExpert: "Expert",
  modeToggleAria: "Storage detail level",
  refresh: "Refresh",
  refreshing: "Scanning…",
  lastScanned: "Updated {time}",
  cachedTag: "Cached",
  diskFreeOfTotal: "{free} free of {total}",
  totalLingerFootprint: "{size} used by LingerX",
  physicalDiskLabel: "On this computer",
  libraryFootprintWeb: "{size} across {count} files",
  webModeBadge: "Web view",
  daemonOnlineLabel: "Local service ready",
  daemonScanningLabel: "Scanning local storage…",
  daemonErrorLabel: "Local scan unavailable",
  daemonOfflineLabel: "Local helper service offline",
  daemonOfflineNotice:
    "The local helper service is offline. Archived logs, stale installers, and Library Trash can still be managed here.",
  webModeNotice:
    "You are viewing Library storage from a web browser. Local logs, update archives, and helper folders are available in the LingerX desktop app.",
  partialScanNotice:
    "Some folders reached the scan limit, so totals may be slightly undercounted.",

  // Per-source error banners (P2-2 & P2-3: shown even when stale cache exists)
  tenantSourceErrorTitle: "Could not load Library storage totals",
  tenantRefreshErrorTitle:
    "Could not refresh Library totals — showing last loaded data",
  desktopSourceErrorTitle: "Could not scan local folders on this computer",
  desktopRefreshErrorTitle:
    "Could not refresh local folder scan — showing last scanned data",
  sourceRetry: "Retry",

  // Pure Web standalone database reference note (P1-6: never added to logical total)
  standaloneDatabaseSimple:
    "Total app data store: {size} (already includes active files above; shown for reference)",
  standaloneDatabaseExpert:
    "Total database size: {size} (already includes active files above; not added twice)",

  // Logical Library & Trash summary strip (P1-5: separated cleanly from physical disk total)
  logicalStripTitle: "Library & Trash (Logical)",
  logicalActiveSummary: "{count} active files · {size} deduplicated",
  logicalScopeSplit: "Mine {owned} · Shared/Helpers {shared}",
  logicalTrashSummary: "Trash: {count} files · {size} reclaimable",
  logicalTrashEmpty: "Trash is empty",
  logicalPhysicalNote:
    "Already included in the on-device file store above; never double-counted.",

  // Physical 5-bucket bar + reclaimable callout (zero developer jargon in Simple mode)
  breakdownBarAria: "Storage usage breakdown by category",
  bucketLibrary: "Library files & attachments",
  bucketAssistants: "Helper workspaces & cache",
  bucketModels: "Local models & voice packs",
  bucketDatabaseSimple: "App data & backups",
  bucketDatabaseExpert: "Database & upgrade backups",
  bucketLogsPreviews: "Logs & local copies",
  bucketReclaimable: "Safe to free",
  bucketReclaimableHint: "Caches above + Trash",
  manageModelsLink: "Manage models →",
  bucketHoverSummary: "{label}: {size} ({pct}%)",

  // Sub-navigation sections
  sectionTabsAria: "Storage manager sections",
  sectionOverview: "Overview & cleanup",
  sectionAssistantFolders: "Assistant folders",
  sectionLargeFiles: "Large files & helpers",
  sectionLocalFolders: "Local folders",

  // One-click Safe Cleanup
  cleanupTitle: "One-click safe cleanup",
  cleanupSubtitle:
    "Select temporary caches or Library Trash to free space safely. Active helper runs, locally opened editable copies, and your documents are never removed.",
  cleanupLoadingSubtitle: "Scanning temporary caches and Library Trash…",
  cleanupNothingReclaimable:
    "Everything looks tidy — no temporary caches or trashed files need cleaning right now.",
  cleanupSelectedSummary: "Selected: ~{size}",
  cleanupSelectedCount: "{count} selected",
  cleanupRunButton: "Clean selected",
  cleanupRunWithSize: "Clean {size}",
  cleanupRunning: "Cleaning…",
  cleanupSelectAll: "Select all reclaimable",
  cleanupClearSelection: "Clear selection",
  cleanupUnavailableOffline: "Offline",
  cleanupDesktopOnlyTag: "Desktop only",
  cleanupActiveProtected: "{count} active protected",
  cleanupItemCount: "{count} items",
  cleanupTrashCount: "{count} in Trash",

  // Cleanup category labels & descriptions (Simple-safe, zero dev jargon)
  catPreviewCachesTitle: "Opened document copies",
  catPreviewCachesDesc:
    "Protected because externally opened documents or folders may contain local edits.",
  catLogsUpdatesTitle: "Archived logs & old installers",
  catLogsUpdatesDesc:
    "Past diagnostic log archives and expired update installers. Current logs, active downloads, and pending updates stay protected.",
  catRuntimeHomesTitle: "Idle helper caches",
  catRuntimeHomesDesc:
    "Unused isolated helper runtime caches. Any helper that is currently running stays locked and untouched.",
  catOperationTmpTitle: "Finished task temp files",
  catOperationTmpDesc:
    "Temporary scratch files left behind after completed runs. Running tasks are never affected.",
  catStaleCachesTitle: "Temporary tool caches",
  catStaleCachesDesc:
    "Expired built-in tool caches. Active tools and helper working folders are never removed.",
  catLibraryTrashTitle: "Empty Library Trash",
  catLibraryTrashDesc:
    "Permanently erase trashed Library documents and reclaim their stored files. This action cannot be undone.",

  // Cleanup confirmation dialog (P0-2 frozen snapshot + drift protection)
  confirmCleanupTitle: "Confirm safe cleanup",
  confirmCleanupBody:
    "LingerX will safely clean {count} selected categories and free an estimated {size}.",
  confirmCleanupTrashWarning:
    "Emptying Library Trash permanently erases {count} trashed documents and cannot be undone.",
  confirmCleanupDriftWarning:
    "Library Trash or workspace contents changed while this dialog was open. Close this dialog and review the latest list before confirming.",
  confirmCleanupCancel: "Cancel",
  confirmCleanupProceed: "Clean now",

  // Before/After comparison receipt (P1-3 confirmed freed bytes + P1-4 per-category breakdown)
  receiptTitle: "Cleanup complete",
  receiptTitlePartial: "Cleanup completed with notes",
  receiptTitleFailed: "Cleanup failed",
  receiptBeforeAfter:
    "Confirmed freed {freed} (Storage total {before} → {after})",
  receiptConfirmedOnly: "Confirmed freed {freed}",
  receiptIncompleteNote:
    "One or more folders hit the scan limit; totals before/after may be partial.",
  receiptCleanedCount: "{count} items cleaned",
  receiptSkippedActive:
    "{count} active or protected items were safely skipped.",
  receiptSkippedOrdinary: "{count} additional items were skipped.",
  receiptDaemonOfflineSkipped:
    "Helper cache cleanup was skipped because the local helper service is offline.",
  receiptDaemonOutdated:
    "Temporary tool cache cleanup was skipped because the background service needs a restart to finish updating.",
  receiptDaemonUnknown:
    "The local helper service timed out or disconnected mid-cleanup. Refresh to verify actual freed space.",
  receiptLocalUnknown:
    "Cleanup was submitted, but the local app connection timed out or dropped before returning a result. Click Refresh to verify actual freed space.",
  receiptTrashUnknown:
    "Empty Library Trash was submitted, but the connection timed out or dropped before a reply arrived. Click Refresh to verify whether Trash was cleared.",
  receiptTrashConflict:
    "Library Trash changed just before cleanup. Latest totals have been refreshed — review and confirm again if you still want to empty Trash.",
  receiptRefreshFailed:
    "Cleanup finished, but refreshing the latest storage totals failed. Click Refresh to check current usage.",
  receiptStatusSucceeded: "Cleaned",
  receiptStatusPartial: "Partial",
  receiptStatusSkipped: "Skipped",
  receiptStatusFailed: "Failed",
  receiptStatusUnknown: "Result unknown",
  receiptDismiss: "Dismiss",

  // Large files & by-helper breakdown
  largeFilesTitle: "Largest Library files",
  largeFilesSubtitle:
    "Top {count} active documents sorted by size. Move unused large files to Trash to reclaim space.",
  largeFilesEmptyTitle: "No active files yet",
  largeFilesEmptyBody:
    "Documents and attachments you or your helpers save in Library will appear here ranked by size.",
  largeFilesLoadErrorTitle: "Could not load large files",
  largeFilesLoadErrorBody:
    "Library storage details could not be fetched right now. Try refreshing.",
  largeFilesSelectAria: "Select {title}",
  largeFilesReadOnlyHint: "View-only",
  largeFilesScopeOwned: "My file",
  largeFilesScopeShared: "Helper / Shared",
  largeFilesSelectedBar: "{count} selected · {size}",
  largeFilesMoveToTrash: "Move to Trash",
  largeFilesMoving: "Moving…",
  largeFilesOpenDoc: "Open",
  largeFilesMovedToast: "Moved {count} files to Library Trash.",
  largeFilesPartialFailToast:
    "Moved {succeeded} files to Trash; {failed} could not be moved.",
  largeFilesErrorToast: "Could not move files to Trash: {reason}",
  largeFilesNonOwnerTitle: "Move shared files to Trash?",
  largeFilesNonOwnerBody:
    "{count} selected file(s) belong to someone else. Only the owner can restore them from Trash later.",
  largeFilesNonOwnerDriftWarning:
    "One or more selected files changed while this confirmation was open. Close and review the latest list before continuing.",
  largeFilesNonOwnerConfirm: "Move to Trash",

  byOwnerTitle: "Usage by person & helper",
  byOwnerSubtitle:
    "Active Library documents grouped by who owns them, using deduplicated storage size.",
  byOwnerEmpty: "No owner attribution data yet.",
  byOwnerDocsCount: "{count} files",
  byOwnerDedupNote: "Logical {logical}",
  byOwnerScopeYou: "You",
  byOwnerScopeHelper: "Helper",
  byOwnerScopeShared: "Shared",

  // Local folders & details (Simple vs Expert)
  localDetailsTitle: "Local storage breakdown",
  localDetailsSubtitleSimple:
    "Overview of folders managed by LingerX on this computer.",
  localDetailsSubtitleExpert:
    "Full folder paths, item counts, active locks, and quick folder access.",
  localDetailsEmpty:
    "Local folder statistics are only available inside the LingerX desktop app.",
  localDetailsLoadError:
    "Could not read local folder usage on this computer. Try scanning again.",
  localEntryOpenFolder: "Open folder",
  localEntryOpenFailed: "Could not open folder: {reason}",
  localEntryNotCreated: "Not created yet",
  localEntryProtectedBadge: "Protected",
  localEntryEditableProtectedNote:
    "Contains locally opened or editable document copies — protected from automatic cleanup.",
  localEntryWorktreesProtectedNote:
    "Helper working folders are excluded from automatic cleanup to protect unsaved edits.",
  localEntryActiveBadge: "{count} active",
  localEntryReclaimableBadge: "{size} reclaimable",
  localEntryFilesCount: "{count} files",
  localEntryTruncatedHint: "Partial scan limit reached",
  localContextsTitle: "Helper runtime & workspace folders",
  localContextsSubtitle:
    "Active folders are locked while a helper is running and are never cleaned.",
  localContextActive: "Active",
  localContextIdle: "Idle",

  // Friendly labels for local directories (Simple mode MUST stay jargon-free)
  dirLibraryArtifactsSimple: "Library file store",
  dirLibraryArtifactsExpert: "Library object store (data/artifacts)",
  dirVaultMirrorSimple: "Local vault mirror",
  dirVaultMirrorExpert: "Vault mirror (data/vault-mirror)",
  dirLocalRecoverySimple: "Recovery snapshots",
  dirLocalRecoveryExpert: "Local recovery snapshots (local-recovery)",
  dirDatabaseSimple: "Local app data",
  dirDatabaseExpert: "PostgreSQL database (postgres-data)",
  dirBackupsSimple: "Upgrade backups",
  dirBackupsExpert: "Upgrade backups (backups)",
  dirLocalModelsSimple: "Local AI models",
  dirLocalModelsExpert: "Local AI models (runtime/localmodels)",
  dirLocalSpeechSimple: "Local speech recognition packs",
  dirLocalSpeechExpert: "Local speech packs (local-speech)",
  dirLocalTtsSimple: "Local voice packs",
  dirLocalTtsExpert: "Local voice packs (local-tts)",
  dirPreviewCachesSimple: "Opened document copies",
  dirPreviewCachesExpert:
    "Opened document copies (artifact-files / artifact-folders)",
  dirLogsUpdatesSimple: "Logs & update downloads",
  dirLogsUpdatesExpert: "Logs & updates (logs / updates / downloads)",
  dirUserWorkspaceSimple: "Default LingerX workspace",
  dirUserWorkspaceExpert: "Default user workspace (~/LingerX)",
  dirContextViewsSimple: "Helper context workspaces",
  dirContextViewsExpert: "Context views (context-views)",
  dirTaskWorkspacesSimple: "Task workspaces",
  dirTaskWorkspacesExpert: "Task workspaces (task-workspaces)",
  dirRuntimeHomesSimple: "Helper runtime caches",
  dirRuntimeHomesExpert: "Isolated runtime homes (runtime-homes)",
  dirWorktreesSimple: "Helper working folders",
  dirWorktreesExpert: "Isolated Git worktrees (worktrees)",
  dirOperationTmpSimple: "Temporary task files",
  dirOperationTmpExpert: "Operation temp directory (operation-tmp)",
  dirComputerToolsSimple: "Built-in computer tools",
  dirComputerToolsExpert: "Computer tools & catalog (computer-tools)",
  dirBrowserProfilesSimple: "Helper browser profiles",
  dirBrowserProfilesExpert: "Managed browser profiles (browser-profiles)",

  // Error states
  loadFailedTitle: "Could not load storage summary",
  loadFailedBody:
    "Check your connection or try refreshing to inspect storage usage again.",
  retry: "Try again",

  // Phase 3: Assistant working folders (zero developer jargon in Simple mode)
  assistantDefaultLocationTitle: "Default file save location",
  assistantDefaultLocationNote:
    "Changes apply only to new chats and tasks, without interrupting running assistants. System settings remain in a protected folder.",
  assistantDefaultBadge: "Default location",
  assistantCustomBadge: "Custom location",
  assistantChangeDefaultAction: "Change default location",
  assistantOpenFolderAction: "Open folder",
  assistantResetDefaultAction: "Reset to default",
  assistantCustomizeLocationAction: "Custom location",
  assistantChangeLocationAction: "Change location",
  assistantPathDetailsAction: "Path details",
  assistantFoldersListTitle: "Assistant working folders",
  assistantFoldersListSubtitleSimple:
    "Files each assistant creates are saved in its own folder so you can view and organize them anytime.",
  assistantFoldersListSubtitleExpert:
    "Per-assistant save paths, folder sizes, active status, and previous-folder file migration.",
  assistantFoldersWebOnlyTitle: "Available in the LingerX desktop app",
  assistantFoldersWebOnlyBody:
    "Default file save locations and folder migration live on your computer. Open LingerX Desktop to view or change where assistants save files.",
  assistantFoldersDaemonOfflineBanner:
    "The local helper service is offline. Saved locations and existing folders remain accessible; live folder sizes and file migration resume once reconnected.",
  assistantFoldersLoadErrorTitle: "Could not load assistant working folders",
  assistantFoldersLoadErrorBody:
    "Check that the local app is ready and try again.",
  assistantFoldersEmptyTitle: "No assistants yet",
  assistantFoldersEmptyBody:
    "Once you create an assistant, its working folder will appear here automatically.",
  assistantActiveBadge: "Working",
  assistantLegacyFoundBadge: "Previous folder files ({size})",
  assistantLegacyOpenAction: "Previous folder",
  assistantMigrateAction: "Migrate previous files",
  assistantMigrateBusyHint:
    "Wait for this assistant to finish its active task before migrating previous files.",
  assistantFolderNotCreatedYet: "Created when first file is saved",
  assistantFolderItemCount: "{count} items",
  assistantPartialSizeHint: "Partial scan",
  assistantMigratedPreviously: "Previous files copied {time}",

  assistantMigrateDialogTitle: "Migrate previous files",
  assistantMigrateDialogBody:
    "Copy {count} file(s) ({size}) from {name}'s previous folder into a new Migrated subfolder inside its current working folder.",
  assistantMigrateDialogSafety:
    "Safe copy only: existing files with the same name are automatically numbered to avoid overwriting, and original files in the previous folder stay untouched.",
  assistantMigrateDialogCancel: "Cancel",
  assistantMigrateDialogConfirm: "Start safe migration",
  assistantMigrateRunning: "Migrating…",

  assistantMigrateReceiptTitle: "Previous files migrated",
  assistantMigrateReceiptPartialTitle: "Migration completed with notes",
  assistantMigrateReceiptSummary:
    "Safely copied {count} file(s) ({size}) for {name}. Original files were kept intact.",
  assistantMigrateReceiptZero: "No user files were found to copy for {name}.",
  assistantMigrateReceiptSkipped:
    "{count} internal or unsupported items were safely skipped.",
  assistantMigrateReceiptOpenDest: "Open destination folder",
  assistantMigrateReceiptDismiss: "Dismiss",

  assistantDefaultUpdatedToast:
    "Default file save location updated. Applies to new chats and tasks.",
  assistantDefaultSavedPendingToast:
    "Saved locally. The new default location will apply once the local helper service reconnects.",
  assistantDefaultResetToast: "Restored default file save location.",
  assistantDefaultResetPendingToast:
    "Saved locally. The default location will be restored once the local helper service reconnects.",
  assistantOverrideUpdatedToast:
    "Updated custom location for {name}. Applies to new chats and tasks.",
  assistantOverrideSavedPendingToast:
    "Saved custom location for {name} locally. Will apply once the local helper service reconnects.",
  assistantOverrideResetToast:
    "Restored {name} to the default file save location.",
  assistantOverrideResetPendingToast:
    "Saved locally. {name} will return to the default location once the local helper service reconnects.",
  assistantPendingSyncBadge: "Pending sync",
  assistantFolderUnmanagedHint:
    "Folder settings unavailable for this assistant",
  assistantMigrateDialogTargetLabel: "Destination folder",
  assistantMigrateConflictError:
    "Folder settings changed while confirming. Please refresh and confirm again.",
  assistantActionErrorToast: "Could not update folder location: {reason}",
  assistantMigrateActiveError:
    "{name} is currently running a task. Wait until it finishes before migrating.",
  assistantMigrateOfflineError:
    "The local helper service is offline. Reconnect to migrate previous files.",
  assistantMigrateFailedError: "Could not migrate previous files: {reason}",

  assistantErrUnsafePath:
    "This folder is protected by the system or app and cannot be used. Please choose another folder.",
  assistantErrReadOnlyGrant:
    "This folder is currently read-only. Choose another folder or allow write access first.",
  assistantErrSymlinkBlocked:
    "Linked or shortcut folders are blocked for safety.",
  assistantErrInvalidAgent:
    "Assistant information is out of date. Refresh and try again.",
  assistantErrConfigConflict:
    "Folder settings changed elsewhere. Refresh and try again.",
  assistantErrPendingQueueFull:
    "Too many unsynced folder changes are waiting. Reconnect and refresh before making more changes.",
  assistantErrFolderAllocationExhausted:
    "Could not create a unique folder name because too many folders already use that name. Choose a custom location or tidy up conflicting folders first.",
  assistantErrInstanceMismatch:
    "Local folder settings are switching to the active workspace. Refresh and try again.",
  assistantErrDaemonOffline:
    "The local helper service is offline. Reconnect and try again.",
  assistantErrOutcomeUnknown:
    "Could not confirm the result. Refresh to check the latest folder state.",
  assistantErrMigrationLimit:
    "Reached the single-migration size limit. Remaining files stayed safely in the previous folder.",
  assistantErrAtomicPublishUnsupported:
    "This drive does not support safe non-overwriting file transfer. Original files remain untouched in the previous folder.",
  assistantErrMetadataSaveFailed:
    "Your files were copied safely, but recording the migration history did not finish. Refresh to check the latest state.",
  assistantErrPermissionDenied:
    "Permission was denied while reading or writing some files.",
  assistantErrReadError: "Some files in the previous folder could not be read.",
  assistantErrCopyFailed: "Some files could not be copied safely.",
  assistantErrUnsafeLink: "Skipped linked entries pointing outside the folder.",
  assistantErrCancelled: "Migration was cancelled before all files finished.",
  assistantErrNotFound: "This folder does not exist yet.",
  assistantErrOpenFailed: "Could not open this folder in your file manager.",
  assistantErrGeneric: "Something went wrong. Please try again.",

  assistantDialogSectionLabel: "File location",
  assistantDialogSectionNote:
    "Applies to new chats and tasks only; running tasks are not interrupted.",
  assistantDialogDefaultLocation: "Default location",
  assistantDialogCustomLocation: "Custom location",

  // Living Drop-Folder Autopilot (#45)
  dropInboxRulesAction: "Inbox rules",
  dropInboxDialogTitle: "Inbox rules \u00b7 {name}",
  dropInboxStatusUnknown: "Inbox status unavailable",
  dropInboxStatusWatching: "Watching this Inbox",
  dropInboxWatcherUnknown: "Enabled in rules (watcher status unknown)",
  dropInboxStatusPaused: "Enabled in rules (watcher paused)",
  dropInboxStatusOff: "Off (default)",
  dropInboxCounters: "{processed} processed \u00b7 {rejected} skipped",
  dropInboxEnableAction: "Enable Inbox",
  dropInboxDisableAction: "Pause Inbox",
  dropInboxPathLabel: "Drop into Inbox",
  dropInboxOutboxPathLabel: "Deliverables in Outbox",
  dropInboxSafetyNote:
    "Only Inbox/ can be watched. Files dropped there are treated as untrusted input and still require write approvals.",
  dropInboxBridgeUnavailableHint:
    "Desktop sync for live Inbox rules is unavailable on this client. Open the folder to inspect or edit Inbox/_RULES.md directly.",
  dropInboxLoadError: "Could not load Inbox rules. Try opening again.",
  dropInboxSaveError: "Could not save Inbox rules. Try again.",
  dropInboxFrontmatterError:
    "Check the YAML fields, values and --- delimiters in _RULES.md.",
  dropInboxUnknownKeyError:
    'Unknown frontmatter key "{key}" in _RULES.md. Remove or fix the key before saving.',
  dropInboxPartialSyncNotice:
    "The local service confirmed the switch but did not confirm the full text. Your draft is still open. Check Inbox/_RULES.md before closing.",
  dropInboxRulesTooLargeError: "_RULES.md exceeds the 128 KiB limit.",
  dropInboxEnabledToast: "Inbox enabled in the rules for {name}.",
  dropInboxPausedToast: "Inbox disabled in the rules for {name}.",
  dropInboxSavedToast: "Inbox rules saved to _RULES.md.",
  dropInboxEditorAria: "Edit Inbox _RULES.md for {name}",
});
