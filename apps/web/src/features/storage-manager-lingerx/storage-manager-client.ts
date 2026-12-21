import type { TeamHubTenantStorageSummary } from "@/features/teamhub/teamhub-types";

export type StorageCleanupCategory =
  | "preview_caches"
  | "old_logs_and_updates"
  | "runtime_homes_idle"
  | "operation_tmp_stale"
  | "stale_worktrees_and_caches";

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
  readonly cached: boolean;
  readonly truncated?: boolean;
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
  readonly status?: StorageCleanupItemStatus;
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
  readonly incomplete?: boolean;
  readonly cleanedItems: number;
  readonly skippedItems: number;
  readonly skippedActiveItems: number;
  readonly errors: readonly string[];
  readonly items: readonly DesktopStorageCleanupItemReceipt[];
  readonly daemonOfflineSkippedCategories: readonly StorageCleanupCategory[];
  readonly daemonOutcomeUnknownCategories?: readonly StorageCleanupCategory[];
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
  /** True when this item is part of the mutually exclusive top bar sum. */
  readonly inBar: boolean;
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

/**
 * Computes storage overview metrics with ZERO double counting (P1-5):
 * - In Desktop mode, `totalFootprintBytes` and the top segmented bar represent
 *   strictly mutually exclusive on-disk physical directory buckets. Logical
 *   Library Trash bytes are NEVER added on top of `data/artifacts`, and
 *   "Safe to free" is rendered as a non-additive callout ("Caches above + Trash").
 * - In pure Web mode (no physical disk buckets), the bar shows mutually
 *   exclusive logical buckets: Active Library, exclusive single-tenant DB (if
 *   provided), and Library Trash reclaimable.
 */
export function computeStorageOverviewMetrics(
  desktop: DesktopStorageSummary | undefined,
  tenant: TeamHubTenantStorageSummary | undefined,
): {
  readonly isPhysical: boolean;
  readonly totalFootprintBytes: number;
  readonly reclaimableBytes: number;
  readonly barSegments: readonly StorageSegmentDescriptor[];
  readonly legendItems: readonly StorageSegmentDescriptor[];
} {
  const trashReclaimable = tenant?.trash_reclaimable_bytes ?? 0;

  if (desktop) {
    const libraryPhysical = desktop.buckets.libraryBytes;
    const assistantsPhysical = desktop.buckets.assistantsBytes;
    const modelsPhysical = desktop.buckets.modelsBytes;
    const databasePhysical = desktop.buckets.databaseBackupsBytes;
    const logsPreviewsPhysical = desktop.buckets.logsPreviewsBytes;
    const totalPhysical =
      libraryPhysical +
      assistantsPhysical +
      modelsPhysical +
      databasePhysical +
      logsPreviewsPhysical;

    const totalReclaimable = desktop.totalReclaimableBytes + trashReclaimable;

    const physicalSegments: readonly StorageSegmentDescriptor[] = [
      {
        id: "library",
        bytes: libraryPhysical,
        colorClass: STORAGE_SEGMENT_CLASSES.library,
        targetSection: "large-files",
        inBar: true,
      },
      {
        id: "assistants",
        bytes: assistantsPhysical,
        colorClass: STORAGE_SEGMENT_CLASSES.assistants,
        targetSection: "local",
        inBar: true,
      },
      {
        id: "models",
        bytes: modelsPhysical,
        colorClass: STORAGE_SEGMENT_CLASSES.models,
        targetSection: "local",
        inBar: true,
      },
      {
        id: "database",
        bytes: databasePhysical,
        colorClass: STORAGE_SEGMENT_CLASSES.database,
        targetSection: "local",
        inBar: true,
      },
      {
        id: "logs_previews",
        bytes: logsPreviewsPhysical,
        colorClass: STORAGE_SEGMENT_CLASSES.logs_previews,
        targetSection: "overview",
        inBar: true,
      },
    ];

    const reclaimableCallout: StorageSegmentDescriptor = {
      id: "reclaimable",
      bytes: totalReclaimable,
      colorClass: STORAGE_SEGMENT_CLASSES.reclaimable,
      targetSection: "overview",
      inBar: false,
    };

    return {
      isPhysical: true,
      totalFootprintBytes: totalPhysical,
      reclaimableBytes: totalReclaimable,
      barSegments: physicalSegments,
      legendItems: [...physicalSegments, reclaimableCallout],
    };
  }

  // Pure Web fallback: Active Library, optional exclusive single-tenant DB, and Trash are disjoint logical sets.
  const libraryBytes = tenant?.active_unique_bytes ?? 0;
  const databaseBytes = tenant?.database_size_bytes ?? 0;
  const segments: readonly StorageSegmentDescriptor[] = [
    {
      id: "library",
      bytes: libraryBytes,
      colorClass: STORAGE_SEGMENT_CLASSES.library,
      targetSection: "large-files",
      inBar: true,
    },
    {
      id: "assistants",
      bytes: 0,
      colorClass: STORAGE_SEGMENT_CLASSES.assistants,
      targetSection: "local",
      inBar: true,
    },
    {
      id: "models",
      bytes: 0,
      colorClass: STORAGE_SEGMENT_CLASSES.models,
      targetSection: "local",
      inBar: true,
    },
    {
      id: "database",
      bytes: databaseBytes,
      colorClass: STORAGE_SEGMENT_CLASSES.database,
      targetSection: "local",
      inBar: true,
    },
    {
      id: "logs_previews",
      bytes: 0,
      colorClass: STORAGE_SEGMENT_CLASSES.logs_previews,
      targetSection: "overview",
      inBar: true,
    },
    {
      id: "reclaimable",
      bytes: trashReclaimable,
      colorClass: STORAGE_SEGMENT_CLASSES.reclaimable,
      targetSection: "overview",
      inBar: true,
    },
  ];

  return {
    isPhysical: false,
    totalFootprintBytes: libraryBytes + databaseBytes + trashReclaimable,
    reclaimableBytes: trashReclaimable,
    barSegments: segments,
    legendItems: segments,
  };
}
