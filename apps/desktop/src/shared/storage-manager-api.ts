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
}

export interface DesktopStorageGetSummaryRequest {
  readonly forceRefresh?: boolean;
}

export interface DesktopStorageCleanupRequest {
  readonly categories: readonly StorageCleanupCategory[];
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
