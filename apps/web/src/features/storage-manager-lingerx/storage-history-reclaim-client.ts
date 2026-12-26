import type { DesktopStorageSummary } from "./storage-manager-client";

export type HistoryReclaimIdleDays = 7 | 14 | 30;

export type HistoryReclaimCategory =
  | "task_workspaces_stale_caches"
  | "task_workspaces_archived"
  | "context_views_reclaimable";

export type HistoryReclaimMode = "trash" | "permanent";

export interface HistoryReclaimAutoRunSummary {
  readonly ranAtMs: number;
  readonly idleDays: number;
  readonly reclaimedBytes: number;
  readonly cleanedItems: number;
  readonly skippedDirtyWorktrees: number;
  readonly skippedActiveItems: number;
  readonly unlinkedSymlinks: number;
}

export interface HistoryReclaimPolicy {
  readonly enabled: boolean;
  readonly idleDays: HistoryReclaimIdleDays;
  readonly updatedAtMs?: number;
  readonly lastAutoRun?: HistoryReclaimAutoRunSummary;
}

export interface HistoryReclaimStaleCacheItem {
  readonly id: string;
  readonly taskId: string;
  readonly kind: "empty_dir" | "clean_worktree" | "dependency_cache";
  readonly label: string;
  readonly bytes: number;
  readonly idleDays: number;
  readonly updatedAtMs: number;
  readonly protectedReason?: string;
}

export interface HistoryReclaimStaleCachesPreview {
  readonly reclaimableBytes: number;
  readonly emptyDirCount: number;
  readonly cleanWorktreeCount: number;
  readonly cacheDirCount: number;
  readonly skippedDirtyWorktreeCount: number;
  readonly skippedActiveCount: number;
  readonly items: readonly HistoryReclaimStaleCacheItem[];
}

export interface HistoryReclaimArchivedTaskItem {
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

export interface HistoryReclaimArchivedTasksPreview {
  readonly totalBytes: number;
  readonly reclaimableBytes: number;
  readonly eligibleCount: number;
  readonly protectedCount: number;
  readonly items: readonly HistoryReclaimArchivedTaskItem[];
}

export interface HistoryReclaimContextViewItem {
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

export interface HistoryReclaimContextViewsPreview {
  readonly totalBytes: number;
  readonly reclaimableBytes: number;
  readonly projectionCacheBytes: number;
  readonly migratedLegacyBytes: number;
  readonly unmigratedLegacyBytes: number;
  readonly eligibleCount: number;
  readonly protectedCount: number;
  readonly items: readonly HistoryReclaimContextViewItem[];
}

export interface HistoryReclaimPreview {
  readonly scannedAtMs: number;
  readonly idleDays: HistoryReclaimIdleDays;
  readonly incomplete: boolean;
  readonly policy: HistoryReclaimPolicy;
  readonly staleCaches: HistoryReclaimStaleCachesPreview;
  readonly archivedTasks: HistoryReclaimArchivedTasksPreview;
  readonly contextViews: HistoryReclaimContextViewsPreview;
}

export interface HistoryReclaimExecuteRequest {
  readonly categories: readonly HistoryReclaimCategory[];
  readonly idleDays?: HistoryReclaimIdleDays;
  readonly mode?: HistoryReclaimMode;
  readonly confirmPermanent?: boolean;
  readonly selectedItemIds?: readonly string[];
  readonly explicitItemIds?: readonly string[];
}

export interface HistoryReclaimCategoryResult {
  readonly category: HistoryReclaimCategory;
  readonly status:
    | "succeeded"
    | "partial"
    | "skipped"
    | "failed"
    | "outcome_unknown";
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

export interface HistoryReclaimExecuteResult {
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
  readonly results: readonly HistoryReclaimCategoryResult[];
  readonly preview?: HistoryReclaimPreview;
  readonly policy?: HistoryReclaimPolicy;
}

export interface HistoryReclaimPolicyUpdateRequest {
  readonly enabled?: boolean;
  readonly idleDays?: HistoryReclaimIdleDays;
}

export interface DesktopSummaryWithHistoryReclaim extends DesktopStorageSummary {
  readonly historyReclaim?: HistoryReclaimPreview;
}

export interface HistoryReclaimBridgeApi {
  fetchPreview(
    idleDays: HistoryReclaimIdleDays,
  ): Promise<HistoryReclaimPreview | undefined>;
  updatePolicy(request: HistoryReclaimPolicyUpdateRequest): Promise<{
    readonly policy?: HistoryReclaimPolicy;
    readonly preview?: HistoryReclaimPreview;
    readonly summary?: DesktopSummaryWithHistoryReclaim;
  }>;
  executeReclaim(request: HistoryReclaimExecuteRequest): Promise<{
    readonly result?: HistoryReclaimExecuteResult;
    readonly summary?: DesktopSummaryWithHistoryReclaim;
  }>;
}

interface RawWindowStorageManager {
  getSummary(request?: {
    readonly forceRefresh?: boolean;
    readonly historyReclaimIdleDays?: HistoryReclaimIdleDays;
    readonly historyReclaimOnly?: boolean;
  }): Promise<DesktopSummaryWithHistoryReclaim>;
  cleanup(request: {
    readonly historyReclaimExecute?: HistoryReclaimExecuteRequest;
    readonly historyReclaimPolicyUpdate?: HistoryReclaimPolicyUpdateRequest;
  }): Promise<{
    readonly historyReclaimResult?: HistoryReclaimExecuteResult;
    readonly historyReclaimPolicy?: HistoryReclaimPolicy;
    readonly summary?: DesktopSummaryWithHistoryReclaim;
  }>;
}

export function extractHistoryReclaimPreview(
  summary: DesktopStorageSummary | undefined,
): HistoryReclaimPreview | undefined {
  if (!summary) return undefined;
  return (summary as DesktopSummaryWithHistoryReclaim).historyReclaim;
}

export function getHistoryReclaimBridgeApi():
  | HistoryReclaimBridgeApi
  | undefined {
  if (typeof window === "undefined") return undefined;
  const raw = (
    window as {
      lingerDesktop?: {
        storageManager?: RawWindowStorageManager;
      };
    }
  ).lingerDesktop?.storageManager;
  if (
    !raw ||
    typeof raw.getSummary !== "function" ||
    typeof raw.cleanup !== "function"
  ) {
    return undefined;
  }
  return {
    async fetchPreview(idleDays) {
      const summary = await raw.getSummary({
        historyReclaimIdleDays: idleDays,
        historyReclaimOnly: true,
      });
      return summary?.historyReclaim;
    },
    async updatePolicy(request) {
      const res = await raw.cleanup({
        historyReclaimPolicyUpdate: request,
      });
      return {
        policy: res.historyReclaimPolicy,
        preview: res.summary?.historyReclaim,
        summary: res.summary,
      };
    },
    async executeReclaim(request) {
      const res = await raw.cleanup({
        historyReclaimExecute: request,
      });
      return {
        result: res.historyReclaimResult,
        summary: res.summary,
      };
    },
  };
}
