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
  libraryFootprintWeb: "{size} across {count} files",
  webModeBadge: "Web view",
  daemonOnlineLabel: "Local service ready",
  daemonOfflineLabel: "Local helper service offline",
  daemonOfflineNotice:
    "The local helper service is offline. Preview caches, archived logs, and Library Trash can still be managed here.",
  webModeNotice:
    "You are viewing Library storage from a web browser. Local preview caches, logs, and helper folders are available in the LingerX desktop app.",

  // 6-bucket attribution bar & legend (zero developer jargon in Simple mode)
  breakdownBarAria: "Storage usage breakdown by category",
  bucketLibrary: "Library files & attachments",
  bucketAssistants: "Helper workspaces & cache",
  bucketModels: "Local models & voice packs",
  bucketDatabaseSimple: "App data & backups",
  bucketDatabaseExpert: "Database & upgrade backups",
  bucketLogsPreviews: "Logs & preview cache",
  bucketReclaimable: "Safe to free",
  manageModelsLink: "Manage models →",
  bucketHoverSummary: "{label}: {size} ({pct}%)",

  // Sub-navigation sections
  sectionTabsAria: "Storage manager sections",
  sectionOverview: "Overview & cleanup",
  sectionLargeFiles: "Large files & helpers",
  sectionLocalFolders: "Local folders",

  // One-click Safe Cleanup
  cleanupTitle: "One-click safe cleanup",
  cleanupSubtitle:
    "Select temporary caches or Library Trash to free space safely. Active helper runs and your documents are never removed.",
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
  catPreviewCachesTitle: "File preview caches",
  catPreviewCachesDesc:
    "Temporary previews generated when opening documents or exported folders. Rebuilt automatically when needed.",
  catLogsUpdatesTitle: "Archived logs & old installers",
  catLogsUpdatesDesc:
    "Past diagnostic log archives and completed update installers. Current logs and active downloads stay untouched.",
  catRuntimeHomesTitle: "Idle helper caches",
  catRuntimeHomesDesc:
    "Unused isolated helper runtime caches. Any helper that is currently running stays locked and untouched.",
  catOperationTmpTitle: "Finished task temp files",
  catOperationTmpDesc:
    "Temporary scratch files left behind after completed runs. Running tasks are never affected.",
  catStaleCachesTitle: "Temporary tool caches",
  catStaleCachesDesc:
    "Temporary tool catalogs and empty leftover working folders. User files and active workspaces are never removed.",
  catLibraryTrashTitle: "Empty Library Trash",
  catLibraryTrashDesc:
    "Permanently erase trashed Library documents and reclaim their stored files. This action cannot be undone.",

  // Cleanup confirmation dialog
  confirmCleanupTitle: "Confirm safe cleanup",
  confirmCleanupBody:
    "LingerX will safely clean {count} selected categories and free an estimated {size}.",
  confirmCleanupTrashWarning:
    "Emptying Library Trash permanently erases {count} trashed documents and cannot be undone.",
  confirmCleanupCancel: "Cancel",
  confirmCleanupProceed: "Clean now",

  // Before/After comparison receipt
  receiptTitle: "Cleanup complete",
  receiptTitlePartial: "Cleanup completed with notes",
  receiptBeforeAfter: "Before {before} → After {after} · Freed {freed}",
  receiptCleanedCount: "{count} items cleaned",
  receiptSkippedActive:
    "{count} active or protected items were safely skipped.",
  receiptDaemonOfflineSkipped:
    "Helper cache cleanup was skipped because the local helper service is offline.",
  receiptTrashConflict:
    "Library Trash changed just before cleanup. Latest totals have been refreshed — review and confirm again if you still want to empty Trash.",
  receiptDismiss: "Dismiss",

  // Large files & by-helper breakdown
  largeFilesTitle: "Largest Library files",
  largeFilesSubtitle:
    "Top {count} active documents sorted by size. Move unused large files to Trash to reclaim space.",
  largeFilesEmptyTitle: "No active files yet",
  largeFilesEmptyBody:
    "Documents and attachments you or your helpers save in Library will appear here ranked by size.",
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
  largeFilesNonOwnerTitle: "Move shared files to Trash?",
  largeFilesNonOwnerBody:
    "{count} selected file(s) belong to someone else. Only the owner can restore them from Trash later.",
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
  localEntryOpenFolder: "Open folder",
  localEntryOpenFailed: "Could not open folder: {reason}",
  localEntryNotCreated: "Not created yet",
  localEntryProtectedBadge: "Protected",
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
  dirPreviewCachesSimple: "File preview caches",
  dirPreviewCachesExpert: "Preview caches (artifact-files / artifact-folders)",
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
});
