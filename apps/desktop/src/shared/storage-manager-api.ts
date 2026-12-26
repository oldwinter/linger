export const STORAGE_MANAGER_IPC = {
  storageManagerGetSummary: "storage-manager.get-summary",
  storageManagerCleanup: "storage-manager.cleanup",
  storageManagerOpenFolder: "storage-manager.open-folder",
} as const;

export const STORAGE_CLEANUP_CATEGORIES = [
  "preview_caches",
  "old_logs_and_updates",
  "runtime_homes_idle",
  "operation_tmp_stale",
  "stale_tool_caches_v2",
] as const;

export type StorageCleanupCategory =
  (typeof STORAGE_CLEANUP_CATEGORIES)[number];

export type StorageCleanupItemStatus =
  | "succeeded"
  | "partial"
  | "skipped"
  | "failed"
  | "outcome_unknown";

export type StorageProtectedReason =
  | "editable_local_copies"
  | "worktrees_excluded"
  | "system_protected";

export const ALLOWED_STORAGE_FOLDER_TARGETS = [
  "userWorkspace",
  "localModels",
  "logs",
  "vaultMirror",
  "backups",
  "previewCaches",
  "daemonState",
] as const;

export type AllowedStorageFolderTarget =
  (typeof ALLOWED_STORAGE_FOLDER_TARGETS)[number];

export type DesktopStorageBucketId =
  | "library"
  | "assistants"
  | "models"
  | "database_backups"
  | "logs_previews"
  | "workspace";

export interface DesktopStorageDiskSpace {
  readonly available: boolean;
  readonly totalBytes: number;
  readonly freeBytes: number;
  readonly availableBytes: number;
  readonly usedBytes: number;
}

export interface DesktopStorageDirectoryEntry {
  readonly key: string;
  readonly bucket: DesktopStorageBucketId;
  readonly source: "desktop" | "daemon";
  readonly bytes: number;
  readonly reclaimableBytes: number;
  readonly entryCount: number;
  readonly activeCount: number;
  readonly exists: boolean;
  readonly truncated: boolean;
  readonly path: string;
  readonly openFolderTarget?: AllowedStorageFolderTarget;
  readonly cleanupCategory?: StorageCleanupCategory;
  readonly protectedReason?: StorageProtectedReason;
}

export interface DesktopStorageContextItem {
  readonly id: string;
  readonly category: string;
  readonly label: string;
  readonly provider?: string;
  readonly bytes: number;
  readonly reclaimableBytes: number;
  readonly active: boolean;
  readonly updatedAtMs: number;
}

export interface DesktopStorageBuckets {
  readonly libraryBytes: number;
  readonly assistantsBytes: number;
  readonly modelsBytes: number;
  readonly databaseBackupsBytes: number;
  readonly logsPreviewsBytes: number;
  readonly reclaimableBytes: number;
  readonly userWorkspaceBytes: number;
}

export const HISTORY_RECLAIM_CATEGORIES = [
  "task_workspaces_stale_caches",
  "task_workspaces_archived",
  "context_views_reclaimable",
] as const;

export type HistoryReclaimCategory =
  (typeof HISTORY_RECLAIM_CATEGORIES)[number];

export type HistoryReclaimIdleDays = 7 | 14 | 30;

export type HistoryReclaimMode = "trash" | "permanent";

export interface DesktopHistoryReclaimAutoRunSummary {
  readonly ranAtMs: number;
  readonly idleDays: number;
  readonly reclaimedBytes: number;
  readonly cleanedItems: number;
  readonly skippedDirtyWorktrees: number;
  readonly skippedActiveItems: number;
  readonly unlinkedSymlinks: number;
}

export interface DesktopHistoryReclaimPolicy {
  readonly enabled: boolean;
  readonly idleDays: HistoryReclaimIdleDays;
  readonly updatedAtMs?: number;
  readonly lastAutoRun?: DesktopHistoryReclaimAutoRunSummary;
}

export interface DesktopHistoryReclaimStaleCacheItem {
  readonly id: string;
  readonly taskId: string;
  readonly kind: "empty_dir" | "clean_worktree" | "dependency_cache";
  readonly label: string;
  readonly bytes: number;
  readonly idleDays: number;
  readonly updatedAtMs: number;
  readonly protectedReason?: string;
}

export interface DesktopHistoryReclaimStaleCachesPreview {
  readonly reclaimableBytes: number;
  readonly emptyDirCount: number;
  readonly cleanWorktreeCount: number;
  readonly cacheDirCount: number;
  readonly skippedDirtyWorktreeCount: number;
  readonly skippedActiveCount: number;
  readonly items: readonly DesktopHistoryReclaimStaleCacheItem[];
}

export interface DesktopHistoryReclaimArchivedTaskItem {
  readonly id: string;
  readonly taskId: string;
  readonly label: string;
  readonly agentId?: string;
  readonly roomKey?: string;
  readonly bytes: number;
  readonly idleDays: number;
  readonly updatedAtMs: number;
  readonly lockedOrActive: boolean;
  readonly hasDirtyWorktree: boolean;
  readonly dirtyWorktreeCount: number;
  readonly hasBoundLink: boolean;
  readonly eligible: boolean;
  readonly protectedReason?: string;
}

export interface DesktopHistoryReclaimArchivedTasksPreview {
  readonly totalBytes: number;
  readonly reclaimableBytes: number;
  readonly eligibleCount: number;
  readonly protectedCount: number;
  readonly items: readonly DesktopHistoryReclaimArchivedTaskItem[];
}

export interface DesktopHistoryReclaimContextViewItem {
  readonly id: string;
  readonly kind:
    | "projection_caches"
    | "migrated_legacy_playground"
    | "unmigrated_legacy_playground"
    | "protected_legacy_artifact";
  readonly viewHash: string;
  readonly label: string;
  readonly agentId?: string;
  readonly bytes: number;
  readonly idleDays: number;
  readonly updatedAtMs: number;
  readonly lockedOrActive: boolean;
  readonly migrated: boolean;
  readonly defaultSuggested: boolean;
  readonly requiresExplicitSelection: boolean;
  readonly eligible: boolean;
  readonly protectedReason?: string;
}

export interface DesktopHistoryReclaimContextViewsPreview {
  readonly totalBytes: number;
  readonly reclaimableBytes: number;
  readonly projectionCacheBytes: number;
  readonly migratedLegacyBytes: number;
  readonly unmigratedLegacyBytes: number;
  readonly eligibleCount: number;
  readonly protectedCount: number;
  readonly items: readonly DesktopHistoryReclaimContextViewItem[];
}

export interface DesktopHistoryReclaimPreview {
  readonly scannedAtMs: number;
  readonly idleDays: HistoryReclaimIdleDays;
  readonly incomplete: boolean;
  readonly policy: DesktopHistoryReclaimPolicy;
  readonly staleCaches: DesktopHistoryReclaimStaleCachesPreview;
  readonly archivedTasks: DesktopHistoryReclaimArchivedTasksPreview;
  readonly contextViews: DesktopHistoryReclaimContextViewsPreview;
}

export interface DesktopHistoryReclaimPolicyUpdateRequest {
  readonly enabled?: boolean;
  readonly idleDays?: HistoryReclaimIdleDays;
}

export interface DesktopHistoryReclaimExecuteRequest {
  readonly categories: readonly HistoryReclaimCategory[];
  readonly idleDays?: HistoryReclaimIdleDays;
  readonly mode?: HistoryReclaimMode;
  readonly confirmPermanent?: boolean;
  readonly selectedItemIds?: readonly string[];
  readonly explicitItemIds?: readonly string[];
}

export interface DesktopHistoryReclaimCategoryResult {
  readonly category: HistoryReclaimCategory;
  readonly status: StorageCleanupItemStatus;
  readonly mode: HistoryReclaimMode;
  readonly freedBytes: number;
  readonly trashedBytes: number;
  readonly quarantinedBytes: number;
  readonly cleanedItems: number;
  readonly trashedItems: number;
  readonly quarantinedItems: number;
  readonly skippedItems: number;
  readonly skippedActiveItems: number;
  readonly skippedDirtyWorktrees: number;
  readonly unlinkedSymlinks: number;
  readonly prunedLinkRows: number;
  readonly errors: readonly string[];
}

export interface DesktopHistoryReclaimExecuteResult {
  readonly mode: HistoryReclaimMode;
  readonly idleDays: HistoryReclaimIdleDays;
  readonly freedBytes: number;
  readonly trashedBytes: number;
  readonly quarantinedBytes: number;
  readonly cleanedItems: number;
  readonly trashedItems: number;
  readonly quarantinedItems: number;
  readonly skippedItems: number;
  readonly skippedActiveItems: number;
  readonly skippedDirtyWorktrees: number;
  readonly unlinkedSymlinks: number;
  readonly prunedLinkRows: number;
  readonly incomplete: boolean;
  readonly errors: readonly string[];
  readonly results: readonly DesktopHistoryReclaimCategoryResult[];
  readonly preview?: DesktopHistoryReclaimPreview;
  readonly policy?: DesktopHistoryReclaimPolicy;
}

export interface DesktopStorageSummary {
  readonly scannedAtMs: number;
  readonly instanceId: string;
  readonly scanGeneration: number;
  readonly cached: boolean;
  readonly truncated: boolean;
  readonly disk: DesktopStorageDiskSpace;
  readonly totalLingerBytes: number;
  readonly totalReclaimableBytes: number;
  readonly daemonStatus: "online" | "offline";
  readonly daemonError?: string;
  readonly activeOperationsCount: number;
  readonly buckets: DesktopStorageBuckets;
  readonly entries: readonly DesktopStorageDirectoryEntry[];
  readonly daemonContexts: readonly DesktopStorageContextItem[];
  readonly historyReclaim?: DesktopHistoryReclaimPreview;
}

export interface DesktopStorageGetSummaryRequest {
  readonly forceRefresh?: boolean;
  readonly historyReclaimIdleDays?: HistoryReclaimIdleDays;
  readonly historyReclaimOnly?: boolean;
}

export interface DesktopStorageCleanupRequest {
  readonly categories?: readonly StorageCleanupCategory[];
  readonly historyReclaimExecute?: DesktopHistoryReclaimExecuteRequest;
  readonly historyReclaimPolicyUpdate?: DesktopHistoryReclaimPolicyUpdateRequest;
}

export interface DesktopStorageCleanupItemReceipt {
  readonly category: StorageCleanupCategory;
  readonly status: StorageCleanupItemStatus;
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly freedBytes: number;
  readonly cleanedItems: number;
  readonly skippedItems: number;
  readonly skippedActiveItems: number;
  readonly errors: readonly string[];
}

export interface DesktopStorageCleanupResult {
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly freedBytes: number;
  readonly incomplete: boolean;
  readonly cleanedItems: number;
  readonly skippedItems: number;
  readonly skippedActiveItems: number;
  readonly errors: readonly string[];
  readonly items: readonly DesktopStorageCleanupItemReceipt[];
  readonly daemonOfflineSkippedCategories: readonly StorageCleanupCategory[];
  readonly daemonOutcomeUnknownCategories: readonly StorageCleanupCategory[];
  readonly daemonOutdatedCategories: readonly StorageCleanupCategory[];
  readonly summary: DesktopStorageSummary;
  readonly historyReclaimResult?: DesktopHistoryReclaimExecuteResult;
  readonly historyReclaimPolicy?: DesktopHistoryReclaimPolicy;
}

export interface DesktopStorageOpenFolderRequest {
  readonly target: AllowedStorageFolderTarget;
}

export interface DesktopStorageOpenFolderResult {
  readonly ok: boolean;
  readonly code?:
    | "INVALID_TARGET"
    | "NOT_FOUND"
    | "SYMLINK_BLOCKED"
    | "OPEN_FAILED";
  readonly path?: string;
  readonly message?: string;
}

export interface DesktopStorageManagerApi {
  getSummary(
    request?: DesktopStorageGetSummaryRequest,
  ): Promise<DesktopStorageSummary>;
  cleanup(
    request: DesktopStorageCleanupRequest,
  ): Promise<DesktopStorageCleanupResult>;
  openFolder(
    request: DesktopStorageOpenFolderRequest,
  ): Promise<DesktopStorageOpenFolderResult>;
}
