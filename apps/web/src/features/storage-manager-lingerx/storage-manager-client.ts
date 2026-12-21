import type { TeamHubTenantStorageSummary } from "@/features/teamhub/teamhub-types";

export type StorageCleanupCategory =
  | "preview_caches"
  | "old_logs_and_updates"
  | "runtime_homes_idle"
  | "operation_tmp_stale"
  | "stale_worktrees_and_caches";

export type AllowedStorageFolderTarget =
  | "userWorkspace"
  | "localModels"
  | "logs"
  | "vaultMirror"
  | "backups"
  | "previewCaches"
  | "daemonState";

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
  readonly cached: boolean;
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

export interface DesktopStorageCleanupItemReceipt {
  readonly category: StorageCleanupCategory;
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
  readonly cleanedItems: number;
  readonly skippedItems: number;
  readonly skippedActiveItems: number;
  readonly errors: readonly string[];
  readonly items: readonly DesktopStorageCleanupItemReceipt[];
  readonly daemonOfflineSkippedCategories: readonly StorageCleanupCategory[];
  readonly summary: DesktopStorageSummary;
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

export interface WebDesktopStorageManagerApi {
  getSummary(request?: {
    readonly forceRefresh?: boolean;
  }): Promise<DesktopStorageSummary>;
  cleanup(request: {
    readonly categories: readonly StorageCleanupCategory[];
  }): Promise<DesktopStorageCleanupResult>;
  openFolder(request: {
    readonly target: AllowedStorageFolderTarget;
  }): Promise<DesktopStorageOpenFolderResult>;
}

export type StorageSegmentId =
  | "library"
  | "assistants"
  | "models"
  | "database"
  | "logs_previews"
  | "reclaimable";

export interface StorageSegmentDescriptor {
  readonly id: StorageSegmentId;
  readonly bytes: number;
  readonly colorClass: string;
  readonly targetSection: "overview" | "large-files" | "local";
}

export const STORAGE_SEGMENT_CLASSES: Readonly<
  Record<StorageSegmentId, string>
> = {
  library: "bg-telemetry-kv",
  assistants: "bg-telemetry-pinned",
  models: "bg-telemetry-compute",
  database: "bg-telemetry-wired",
  logs_previews: "bg-telemetry-apps",
  reclaimable: "bg-telemetry-ok",
};

export function getDesktopStorageManagerApi():
  | WebDesktopStorageManagerApi
  | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as {
      lingerDesktop?: { storageManager?: WebDesktopStorageManagerApi };
    }
  ).lingerDesktop?.storageManager;
  if (
    candidate &&
    typeof candidate.getSummary === "function" &&
    typeof candidate.cleanup === "function" &&
    typeof candidate.openFolder === "function"
  ) {
    return candidate;
  }
  return undefined;
}

/** Formats byte totals cleanly from B up to TB with stable tabular precision. */
export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  const decimals = unitIdx >= 2 ? 2 : 1;
  const rounded = Number(value.toFixed(decimals));
  if (rounded >= 1024 && unitIdx < units.length - 1) {
    return `${Number((value / 1024).toFixed(2))} ${units[unitIdx + 1]}`;
  }
  return `${unitIdx >= 2 ? value.toFixed(2) : rounded} ${units[unitIdx]}`;
}

export function isTrashSnapshotConflict(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const record = cause as { status?: unknown; code?: unknown };
  return record.status === 409 || record.code === "LIBRARY_TRASH_CHANGED";
}

export function computeStorageOverviewMetrics(
  desktop: DesktopStorageSummary | undefined,
  tenant: TeamHubTenantStorageSummary | undefined,
): {
  readonly totalFootprintBytes: number;
  readonly reclaimableBytes: number;
  readonly segments: readonly StorageSegmentDescriptor[];
} {
  const trashReclaimable = tenant?.trash_reclaimable_bytes ?? 0;

  if (desktop) {
    const libraryBytes = Math.max(
      desktop.buckets.libraryBytes,
      tenant?.active_unique_bytes ?? 0,
    );
    const databaseBytes =
      desktop.buckets.databaseBackupsBytes > 0
        ? desktop.buckets.databaseBackupsBytes
        : (tenant?.database_size_bytes ?? 0);
    const localReclaimable = desktop.totalReclaimableBytes;
    const totalReclaimable = localReclaimable + trashReclaimable;

    // Subtract reclaimable local caches from the non-reclaimable bar portion
    // so the 6-category segmented bar sums cleanly without double-counting.
    const logsPreviewsNonReclaimable = Math.max(
      0,
      desktop.buckets.logsPreviewsBytes -
        sumReclaimableForBucket(desktop.entries, "logs_previews"),
    );
    const assistantsNonReclaimable = Math.max(
      0,
      desktop.buckets.assistantsBytes -
        sumReclaimableForBucket(desktop.entries, "assistants"),
    );

    const segments: readonly StorageSegmentDescriptor[] = [
      {
        id: "library",
        bytes: libraryBytes,
        colorClass: STORAGE_SEGMENT_CLASSES.library,
        targetSection: "large-files",
      },
      {
        id: "assistants",
        bytes: assistantsNonReclaimable,
        colorClass: STORAGE_SEGMENT_CLASSES.assistants,
        targetSection: "local",
      },
      {
        id: "models",
        bytes: desktop.buckets.modelsBytes,
        colorClass: STORAGE_SEGMENT_CLASSES.models,
        targetSection: "local",
      },
      {
        id: "database",
        bytes: databaseBytes,
        colorClass: STORAGE_SEGMENT_CLASSES.database,
        targetSection: "local",
      },
      {
        id: "logs_previews",
        bytes: logsPreviewsNonReclaimable,
        colorClass: STORAGE_SEGMENT_CLASSES.logs_previews,
        targetSection: "overview",
      },
      {
        id: "reclaimable",
        bytes: totalReclaimable,
        colorClass: STORAGE_SEGMENT_CLASSES.reclaimable,
        targetSection: "overview",
      },
    ];

    const totalFootprintBytes =
      libraryBytes +
      desktop.buckets.assistantsBytes +
      desktop.buckets.modelsBytes +
      databaseBytes +
      desktop.buckets.logsPreviewsBytes +
      trashReclaimable;

    return {
      totalFootprintBytes,
      reclaimableBytes: totalReclaimable,
      segments,
    };
  }

  // Pure Web fallback: show Library active unique bytes, optional DB bytes, and Trash reclaimable.
  const libraryBytes = tenant?.active_unique_bytes ?? 0;
  const databaseBytes = tenant?.database_size_bytes ?? 0;
  const segments: readonly StorageSegmentDescriptor[] = [
    {
      id: "library",
      bytes: libraryBytes,
      colorClass: STORAGE_SEGMENT_CLASSES.library,
      targetSection: "large-files",
    },
    {
      id: "assistants",
      bytes: 0,
      colorClass: STORAGE_SEGMENT_CLASSES.assistants,
      targetSection: "local",
    },
    {
      id: "models",
      bytes: 0,
      colorClass: STORAGE_SEGMENT_CLASSES.models,
      targetSection: "local",
    },
    {
      id: "database",
      bytes: databaseBytes,
      colorClass: STORAGE_SEGMENT_CLASSES.database,
      targetSection: "local",
    },
    {
      id: "logs_previews",
      bytes: 0,
      colorClass: STORAGE_SEGMENT_CLASSES.logs_previews,
      targetSection: "overview",
    },
    {
      id: "reclaimable",
      bytes: trashReclaimable,
      colorClass: STORAGE_SEGMENT_CLASSES.reclaimable,
      targetSection: "overview",
    },
  ];

  return {
    totalFootprintBytes: libraryBytes + databaseBytes + trashReclaimable,
    reclaimableBytes: trashReclaimable,
    segments,
  };
}

function sumReclaimableForBucket(
  entries: readonly DesktopStorageDirectoryEntry[],
  bucket: DesktopStorageBucketId,
): number {
  let sum = 0;
  for (const entry of entries) {
    if (entry.bucket === bucket) {
      sum += entry.reclaimableBytes;
    }
  }
  return sum;
}
