import {
  HISTORY_RECLAIM_CATEGORIES,
  type DesktopHistoryReclaimArchivedTaskItem,
  type DesktopHistoryReclaimAutoRunSummary,
  type DesktopHistoryReclaimCategoryResult,
  type DesktopHistoryReclaimContextViewItem,
  type DesktopHistoryReclaimExecuteRequest,
  type DesktopHistoryReclaimExecuteResult,
  type DesktopHistoryReclaimPolicy,
  type DesktopHistoryReclaimPolicyUpdateRequest,
  type DesktopHistoryReclaimPreview,
  type DesktopHistoryReclaimStaleCacheItem,
  type HistoryReclaimCategory,
  type HistoryReclaimIdleDays,
  type HistoryReclaimMode,
  type StorageCleanupItemStatus,
} from "../shared/storage-manager-api.js";
import type { DaemonControlRequester } from "./local-vaults.js";

function asInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

function asStr(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asIdleDays(value: unknown): HistoryReclaimIdleDays {
  if (value === 7 || value === 14 || value === 30) {
    return value;
  }
  return 14;
}

function asMode(value: unknown): HistoryReclaimMode {
  return value === "permanent" ? "permanent" : "trash";
}

function asStatus(value: unknown): StorageCleanupItemStatus {
  if (
    value === "succeeded" ||
    value === "partial" ||
    value === "skipped" ||
    value === "failed" ||
    value === "outcome_unknown"
  ) {
    return value;
  }
  return "succeeded";
}

function isHistoryCategory(value: unknown): value is HistoryReclaimCategory {
  return (
    typeof value === "string" &&
    (HISTORY_RECLAIM_CATEGORIES as readonly string[]).includes(value)
  );
}

function parseAutoRunSummary(
  raw: unknown,
): DesktopHistoryReclaimAutoRunSummary | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  return {
    ranAtMs: asInt(r.ran_at_ms),
    idleDays: asInt(r.idle_days) || 14,
    reclaimedBytes: asInt(r.reclaimed_bytes),
    cleanedItems: asInt(r.cleaned_items),
    skippedDirtyWorktrees: asInt(r.skipped_dirty_worktrees),
    skippedActiveItems: asInt(r.skipped_active_items),
    unlinkedSymlinks: asInt(r.unlinked_symlinks),
  };
}

export function parseDaemonHistoryReclaimPolicy(
  raw: unknown,
): DesktopHistoryReclaimPolicy {
  const r =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const lastAutoRun = parseAutoRunSummary(r.last_auto_run);
  const updatedAtMs = asInt(r.updated_at_ms);
  return {
    enabled: r.enabled === true,
    idleDays: asIdleDays(r.idle_days),
    ...(updatedAtMs > 0 ? { updatedAtMs } : {}),
    ...(lastAutoRun ? { lastAutoRun } : {}),
  };
}

export function parseDaemonHistoryReclaimPreview(
  raw: unknown,
): DesktopHistoryReclaimPreview | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const staleRaw =
    r.stale_caches && typeof r.stale_caches === "object"
      ? (r.stale_caches as Record<string, unknown>)
      : {};
  const archivedRaw =
    r.archived_tasks && typeof r.archived_tasks === "object"
      ? (r.archived_tasks as Record<string, unknown>)
      : {};
  const cvRaw =
    r.context_views && typeof r.context_views === "object"
      ? (r.context_views as Record<string, unknown>)
      : {};

  const staleItems: DesktopHistoryReclaimStaleCacheItem[] = [];
  for (const item of Array.isArray(staleRaw.items) ? staleRaw.items : []) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = asStr(rec.id);
    if (!id) continue;
    const rawKind = asStr(rec.kind);
    const kind =
      rawKind === "empty_dir" ||
      rawKind === "clean_worktree" ||
      rawKind === "dependency_cache"
        ? rawKind
        : "dependency_cache";
    const protectedReason = asStr(rec.protected_reason);
    staleItems.push({
      id,
      taskId: asStr(rec.task_id),
      kind,
      label: asStr(rec.label) || id,
      bytes: asInt(rec.bytes),
      idleDays: asInt(rec.idle_days),
      updatedAtMs: asInt(rec.updated_at_ms),
      ...(protectedReason ? { protectedReason } : {}),
    });
  }

  const archivedItems: DesktopHistoryReclaimArchivedTaskItem[] = [];
  for (const item of Array.isArray(archivedRaw.items)
    ? archivedRaw.items
    : []) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = asStr(rec.id);
    if (!id) continue;
    const agentId = asStr(rec.agent_id);
    const roomKey = asStr(rec.room_key);
    const protectedReason = asStr(rec.protected_reason);
    archivedItems.push({
      id,
      taskId: asStr(rec.task_id),
      label: asStr(rec.label) || id,
      ...(agentId ? { agentId } : {}),
      ...(roomKey ? { roomKey } : {}),
      bytes: asInt(rec.bytes),
      idleDays: asInt(rec.idle_days),
      updatedAtMs: asInt(rec.updated_at_ms),
      lockedOrActive: rec.locked_or_active === true,
      hasDirtyWorktree: rec.has_dirty_worktree === true,
      dirtyWorktreeCount: asInt(rec.dirty_worktree_count),
      hasBoundLink: rec.has_bound_link === true,
      eligible: rec.eligible === true,
      ...(protectedReason ? { protectedReason } : {}),
    });
  }

  const cvItems: DesktopHistoryReclaimContextViewItem[] = [];
  for (const item of Array.isArray(cvRaw.items) ? cvRaw.items : []) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = asStr(rec.id);
    if (!id) continue;
    const rawKind = asStr(rec.kind);
    const kind =
      rawKind === "projection_caches" ||
      rawKind === "migrated_legacy_playground" ||
      rawKind === "unmigrated_legacy_playground" ||
      rawKind === "protected_legacy_artifact"
        ? rawKind
        : "projection_caches";
    const agentId = asStr(rec.agent_id);
    const protectedReason = asStr(rec.protected_reason);
    cvItems.push({
      id,
      kind,
      viewHash: asStr(rec.view_hash),
      label: asStr(rec.label) || id,
      ...(agentId ? { agentId } : {}),
      bytes: asInt(rec.bytes),
      idleDays: asInt(rec.idle_days),
      updatedAtMs: asInt(rec.updated_at_ms),
      lockedOrActive: rec.locked_or_active === true,
      migrated: rec.migrated === true,
      defaultSuggested: rec.default_suggested === true,
      requiresExplicitSelection: rec.requires_explicit_selection === true,
      eligible: rec.eligible === true,
      ...(protectedReason ? { protectedReason } : {}),
    });
  }

  return {
    scannedAtMs: asInt(r.scanned_at_ms),
    idleDays: asIdleDays(r.idle_days),
    incomplete: r.incomplete === true,
    policy: parseDaemonHistoryReclaimPolicy(r.policy),
    staleCaches: {
      reclaimableBytes: asInt(staleRaw.reclaimable_bytes),
      emptyDirCount: asInt(staleRaw.empty_dir_count),
      cleanWorktreeCount: asInt(staleRaw.clean_worktree_count),
      cacheDirCount: asInt(staleRaw.cache_dir_count),
      skippedDirtyWorktreeCount: asInt(staleRaw.skipped_dirty_worktree_count),
      skippedActiveCount: asInt(staleRaw.skipped_active_count),
      items: staleItems,
    },
    archivedTasks: {
      totalBytes: asInt(archivedRaw.total_bytes),
      reclaimableBytes: asInt(archivedRaw.reclaimable_bytes),
      eligibleCount: asInt(archivedRaw.eligible_count),
      protectedCount: asInt(archivedRaw.protected_count),
      items: archivedItems,
    },
    contextViews: {
      totalBytes: asInt(cvRaw.total_bytes),
      reclaimableBytes: asInt(cvRaw.reclaimable_bytes),
      projectionCacheBytes: asInt(cvRaw.projection_cache_bytes),
      migratedLegacyBytes: asInt(cvRaw.migrated_legacy_bytes),
      unmigratedLegacyBytes: asInt(cvRaw.unmigrated_legacy_bytes),
      eligibleCount: asInt(cvRaw.eligible_count),
      protectedCount: asInt(cvRaw.protected_count),
      items: cvItems,
    },
  };
}

export async function fetchDaemonHistoryReclaimPreview(
  requestDaemon: DaemonControlRequester | undefined,
  idleDays?: HistoryReclaimIdleDays,
): Promise<DesktopHistoryReclaimPreview | undefined> {
  if (!requestDaemon) return undefined;
  try {
    const query = idleDays ? `?idle_days=${idleDays}` : "";
    const response = await requestDaemon(
      "GET",
      `/v1/storage/history-reclaim/preview${query}`,
    );
    if (
      response.status < 200 ||
      response.status >= 300 ||
      !response.body ||
      typeof response.body !== "object"
    ) {
      return undefined;
    }
    return parseDaemonHistoryReclaimPreview(response.body);
  } catch {
    return undefined;
  }
}

export async function updateDaemonHistoryReclaimPolicy(
  requestDaemon: DaemonControlRequester | undefined,
  request: DesktopHistoryReclaimPolicyUpdateRequest,
): Promise<DesktopHistoryReclaimPolicy> {
  if (!requestDaemon) {
    throw new Error("Local Computer Daemon is offline");
  }
  const payload: Record<string, unknown> = {};
  if (typeof request.enabled === "boolean") {
    payload.enabled = request.enabled;
  }
  if (request.idleDays !== undefined) {
    payload.idle_days = request.idleDays;
  }
  const response = await requestDaemon(
    "PUT",
    "/v1/storage/history-reclaim/policy",
    payload,
  );
  if (
    response.status < 200 ||
    response.status >= 300 ||
    !response.body ||
    typeof response.body !== "object"
  ) {
    throw new Error(
      `Failed to update history reclaim policy (HTTP ${response.status})`,
    );
  }
  return parseDaemonHistoryReclaimPolicy(response.body);
}

export async function executeDaemonHistoryReclaim(
  requestDaemon: DaemonControlRequester | undefined,
  request: DesktopHistoryReclaimExecuteRequest,
): Promise<DesktopHistoryReclaimExecuteResult> {
  if (!requestDaemon) {
    throw new Error("Local Computer Daemon is offline");
  }
  const payload: Record<string, unknown> = {
    categories: request.categories,
    ...(request.idleDays !== undefined ? { idle_days: request.idleDays } : {}),
    ...(request.mode ? { mode: request.mode } : {}),
    ...(request.confirmPermanent === true ? { confirm_permanent: true } : {}),
    ...(request.selectedItemIds && request.selectedItemIds.length > 0
      ? { selected_item_ids: request.selectedItemIds }
      : {}),
    ...(request.explicitItemIds && request.explicitItemIds.length > 0
      ? { explicit_item_ids: request.explicitItemIds }
      : {}),
  };
  const response = await requestDaemon(
    "POST",
    "/v1/storage/history-reclaim/execute",
    payload,
  );
  if (
    response.status < 200 ||
    response.status >= 300 ||
    !response.body ||
    typeof response.body !== "object"
  ) {
    throw new Error(`History reclaim request failed (HTTP ${response.status})`);
  }
  const r = response.body as Record<string, unknown>;
  const results: DesktopHistoryReclaimCategoryResult[] = [];
  for (const item of Array.isArray(r.results) ? r.results : []) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (!isHistoryCategory(rec.category)) continue;
    results.push({
      category: rec.category,
      status: asStatus(rec.status),
      mode: asMode(rec.mode),
      freedBytes: asInt(rec.freed_bytes),
      trashedBytes: asInt(rec.trashed_bytes),
      quarantinedBytes: asInt(rec.quarantined_bytes),
      cleanedItems: asInt(rec.cleaned_items),
      trashedItems: asInt(rec.trashed_items),
      quarantinedItems: asInt(rec.quarantined_items),
      skippedItems: asInt(rec.skipped_items),
      skippedActiveItems: asInt(rec.skipped_active_items),
      skippedDirtyWorktrees: asInt(rec.skipped_dirty_worktrees),
      unlinkedSymlinks: asInt(rec.unlinked_symlinks),
      prunedLinkRows: asInt(rec.pruned_link_rows),
      errors: Array.isArray(rec.errors)
        ? rec.errors.filter((e: unknown): e is string => typeof e === "string")
        : [],
    });
  }
  const preview = parseDaemonHistoryReclaimPreview(r.preview);
  const policy =
    r.policy && typeof r.policy === "object"
      ? parseDaemonHistoryReclaimPolicy(r.policy)
      : undefined;
  return {
    mode: asMode(r.mode),
    idleDays: asIdleDays(r.idle_days),
    freedBytes: asInt(r.freed_bytes),
    trashedBytes: asInt(r.trashed_bytes),
    quarantinedBytes: asInt(r.quarantined_bytes),
    cleanedItems: asInt(r.cleaned_items),
    trashedItems: asInt(r.trashed_items),
    quarantinedItems: asInt(r.quarantined_items),
    skippedItems: asInt(r.skipped_items),
    skippedActiveItems: asInt(r.skipped_active_items),
    skippedDirtyWorktrees: asInt(r.skipped_dirty_worktrees),
    unlinkedSymlinks: asInt(r.unlinked_symlinks),
    prunedLinkRows: asInt(r.pruned_link_rows),
    incomplete: r.incomplete === true,
    errors: Array.isArray(r.errors)
      ? r.errors.filter((e: unknown): e is string => typeof e === "string")
      : [],
    results,
    ...(preview ? { preview } : {}),
    ...(policy ? { policy } : {}),
  };
}
