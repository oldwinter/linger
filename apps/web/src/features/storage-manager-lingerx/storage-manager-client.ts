import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import type { TeamHubTenantStorageSummary } from "@/features/teamhub/teamhub-types";

import type { DropInboxRules } from "./drop-inbox-rules-codec";
import { storageManagerMessages as m } from "./storage-manager.messages";

export type StorageCleanupCategory =
  | "preview_caches"
  | "old_logs_and_updates"
  | "runtime_homes_idle"
  | "operation_tmp_stale"
  | "stale_tool_caches_v2";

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
  readonly instanceId?: string;
  readonly scanGeneration?: number;
  readonly cached: boolean;
  readonly truncated?: boolean;
  readonly incomplete?: boolean;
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
  readonly daemonOutdatedCategories?: readonly StorageCleanupCategory[];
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

export type AllowedAssistantWorkspaceOpenTarget =
  | "default_root"
  | "assistant_current"
  | "assistant_legacy"
  | "assistant_migrated";

export type AssistantWorkspaceSyncState = "synced" | "pending_sync";

export type AssistantWorkspaceMigrationStatus =
  | "empty"
  | "completed"
  | "partial"
  | "failed";

export interface DesktopAssistantWorkspaceLegacyInfo {
  readonly hasLegacyOutputs: boolean;
  readonly bytes: number;
  readonly fileCount: number;
  readonly incomplete: boolean;
  readonly legacyPath?: string;
  readonly lastMigratedAtMs?: number;
  readonly lastMigratedTo?: string;
}

export interface DesktopAssistantWorkspaceItem {
  readonly agentId: string;
  readonly displayName?: string;
  readonly folderName: string;
  readonly registered?: boolean;
  readonly allocationUnavailable?: boolean;
  readonly effectivePath: string;
  readonly isCustomOverride: boolean;
  readonly customPath?: string;
  readonly exists: boolean;
  readonly bytes: number;
  readonly entryCount: number;
  readonly incomplete: boolean;
  readonly lastActiveAtMs?: number;
  readonly activeTask: boolean;
  readonly legacy: DesktopAssistantWorkspaceLegacyInfo;
}

export type AssistantWorkspaceSyncErrorCode =
  | "PENDING_QUEUE_FULL"
  | "FOLDER_ALLOCATION_EXHAUSTED"
  | "CONFIG_CONFLICT"
  | "INSTANCE_MISMATCH"
  | "DAEMON_OFFLINE"
  | "OUTCOME_UNKNOWN"
  | "FAILED";

export interface DesktopAssistantWorkspacesSummary {
  readonly scannedAtMs: number;
  readonly instanceId?: string;
  readonly configRevision?: number;
  readonly hasPendingSync?: boolean;
  readonly syncErrorCode?: AssistantWorkspaceSyncErrorCode;
  readonly daemonStatus: "online" | "offline";
  readonly daemonError?: string;
  readonly defaultRoot: string;
  readonly effectiveDefaultRoot: string;
  readonly isCustomDefaultRoot: boolean;
  readonly incomplete: boolean;
  readonly assistants: readonly DesktopAssistantWorkspaceItem[];
}

export interface DesktopAssistantWorkspaceActionResult {
  readonly ok: boolean;
  readonly canceled?: boolean;
  readonly syncState?: AssistantWorkspaceSyncState;
  readonly code?:
    | "CANCELLED"
    | "INVALID_AGENT_ID"
    | "UNSAFE_PATH"
    | "READ_ONLY_GRANT"
    | "CONFIG_CONFLICT"
    | "PENDING_QUEUE_FULL"
    | "FOLDER_ALLOCATION_EXHAUSTED"
    | "INSTANCE_MISMATCH"
    | "DAEMON_OFFLINE"
    | "OUTCOME_UNKNOWN"
    | "FAILED";
  readonly message?: string;
  readonly summary?: DesktopAssistantWorkspacesSummary;
}

export interface DesktopAssistantWorkspaceOpenFolderResult {
  readonly ok: boolean;
  readonly code?:
    | "INVALID_TARGET"
    | "INVALID_AGENT_ID"
    | "NOT_FOUND"
    | "SYMLINK_BLOCKED"
    | "CONFIG_CONFLICT"
    | "PENDING_QUEUE_FULL"
    | "FOLDER_ALLOCATION_EXHAUSTED"
    | "INSTANCE_MISMATCH"
    | "UNSAFE_PATH"
    | "OPEN_FAILED";
  readonly path?: string;
  readonly message?: string;
}

export interface DesktopAssistantWorkspaceMigrateResult {
  readonly ok: boolean;
  readonly status?: AssistantWorkspaceMigrationStatus;
  readonly migrationId?: string;
  readonly code?:
    | "INVALID_AGENT_ID"
    | "ASSISTANT_ACTIVE"
    | "CONFIG_CONFLICT"
    | "FOLDER_ALLOCATION_EXHAUSTED"
    | "INSTANCE_MISMATCH"
    | "DAEMON_OFFLINE"
    | "UNSAFE_PATH"
    | "MIGRATION_LIMIT_EXCEEDED"
    | "ATOMIC_PUBLISH_UNSUPPORTED"
    | "METADATA_SAVE_FAILED"
    | "CANCELLED"
    | "PERMISSION_DENIED"
    | "READ_ERROR"
    | "OUTCOME_UNKNOWN"
    | "FAILED";
  readonly message?: string;
  readonly destinationPath?: string;
  readonly copiedFiles: number;
  readonly copiedBytes: number;
  readonly skippedItems: number;
  readonly errorCodes?: readonly string[];
  readonly errors: readonly string[];
  readonly summary?: DesktopAssistantWorkspacesSummary;
}

export interface DesktopAssistantDropInboxStatus {
  readonly agent_id: string;
  readonly workspace_path: string;
  readonly inbox_path: string;
  readonly outbox_path: string;
  readonly rules_path: string;
  readonly rules_exists: boolean;
  readonly enabled: boolean;
  readonly rules: DropInboxRules;
  readonly watcher_running: boolean;
  readonly watcher_active?: boolean;
  readonly last_batch_at_ms?: number;
  readonly processed_count: number;
  readonly rejected_count: number;
  readonly rules_markdown?: string;
}

export interface DesktopAssistantDropInboxUpdateRequest {
  readonly agentId: string;
  readonly enabled?: boolean;
  readonly scaffoldOnly?: boolean;
  readonly rulesMarkdown?: string;
}

export interface WebDesktopAssistantWorkspacesApi {
  getSummary(request?: {
    readonly forceRefresh?: boolean;
  }): Promise<DesktopAssistantWorkspacesSummary>;
  pickAndSetDefaultRoot(): Promise<DesktopAssistantWorkspaceActionResult>;
  resetDefaultRoot(): Promise<DesktopAssistantWorkspaceActionResult>;
  pickAndSetAssistantOverride(request: {
    readonly agentId: string;
    readonly displayName?: string;
  }): Promise<DesktopAssistantWorkspaceActionResult>;
  clearAssistantOverride(request: {
    readonly agentId: string;
  }): Promise<DesktopAssistantWorkspaceActionResult>;
  openFolder(request: {
    readonly target: AllowedAssistantWorkspaceOpenTarget;
    readonly agentId?: string;
    readonly displayName?: string;
    readonly migrationId?: string;
  }): Promise<DesktopAssistantWorkspaceOpenFolderResult>;
  migrateLegacyOutputs(request: {
    readonly agentId: string;
    readonly displayName?: string;
    readonly expectedConfigRevision?: number;
    readonly expectedTargetPath?: string;
  }): Promise<DesktopAssistantWorkspaceMigrateResult>;
  getDropInbox?(request: {
    readonly agentId: string;
  }): Promise<DesktopAssistantDropInboxStatus>;
  configureDropInbox?(
    request: DesktopAssistantDropInboxUpdateRequest,
  ): Promise<DesktopAssistantDropInboxStatus>;
}

export interface AssistantFolderAvailability {
  /** True when opening the current folder is blocked and no path may be fabricated. */
  readonly openUnavailable: boolean;
  /** Structured error code explaining why the folder path is unavailable. */
  readonly unavailableCode?: string;
}

const BLOCKING_SYNC_ERROR_CODES = new Set<AssistantWorkspaceSyncErrorCode>([
  "FOLDER_ALLOCATION_EXHAUSTED",
  "CONFIG_CONFLICT",
  "INSTANCE_MISMATCH",
  "PENDING_QUEUE_FULL",
]);

/**
 * Type guard reporting whether a Desktop/Daemon error code is one of the
 * explicit blocking sync error codes that must immediately disable opening
 * cached/unconfirmed assistant paths across both UI views (Round 9 R9-3).
 */
export function isBlockingSyncErrorCode(
  code: string | undefined,
): code is AssistantWorkspaceSyncErrorCode {
  return Boolean(
    code &&
    BLOCKING_SYNC_ERROR_CODES.has(code as AssistantWorkspaceSyncErrorCode),
  );
}

// Per-QueryClient monotonic read epoch keyed by tenantId so any in-flight
// getSummary() started BEFORE an openFolder blocking error cannot overwrite the
// newly recorded blocking state when it resolves late (Round 10 R10-2).
const assistantWorkspacesReadEpochByClient = new WeakMap<
  object,
  Map<string, number>
>();

export function bumpAssistantWorkspacesReadEpoch(
  queryClient: object,
  tenantId: string,
): number {
  let byTenant = assistantWorkspacesReadEpochByClient.get(queryClient);
  if (!byTenant) {
    byTenant = new Map();
    assistantWorkspacesReadEpochByClient.set(queryClient, byTenant);
  }
  const next = (byTenant.get(tenantId) ?? 0) + 1;
  byTenant.set(tenantId, next);
  return next;
}

export function getAssistantWorkspacesReadEpoch(
  queryClient: object,
  tenantId: string,
): number {
  return (
    assistantWorkspacesReadEpochByClient.get(queryClient)?.get(tenantId) ?? 0
  );
}

/**
 * Resolves any active blocking sync error code across component-local state
 * and the shared React Query cache entry so background refetches and failed
 * mutations never silently lift an unresolved blocking error (Round 11 R11-2).
 */
export function resolveActiveBlockingSyncErrorCode(
  localCode: AssistantWorkspaceSyncErrorCode | undefined,
  cached: DesktopAssistantWorkspacesSummary | undefined,
): AssistantWorkspaceSyncErrorCode | undefined {
  if (isBlockingSyncErrorCode(localCode)) {
    return localCode;
  }
  if (isBlockingSyncErrorCode(cached?.syncErrorCode)) {
    return cached.syncErrorCode;
  }
  return undefined;
}

/**
 * Shared unblock predicate for both Storage Settings and Edit Assistant dialog
 * (Round 12 R12-2): an explicit user retry (or mutation summary) may clear an
 * active blocking error ONLY when the returned summary is confirmed online,
 * carries no sync error code, and has no pending unsynced changes.
 */
export function isSummaryHealthyForUnblock(
  summary: Pick<
    DesktopAssistantWorkspacesSummary,
    "daemonStatus" | "hasPendingSync" | "syncErrorCode"
  >,
): boolean {
  return (
    summary.daemonStatus === "online" &&
    !summary.syncErrorCode &&
    summary.hasPendingSync !== true
  );
}

/**
 * Shared availability rule for both Storage Settings and Edit Assistant dialog
 * (Round 7 P2-06, Round 8 R8-3):
 * - Explicit row `allocationUnavailable` or explicit blocking summary errors
 *   (`FOLDER_ALLOCATION_EXHAUSTED`, `CONFIG_CONFLICT`, `INSTANCE_MISMATCH`,
 *   `PENDING_QUEUE_FULL`) strictly take precedence over any unconfirmed cached
 *   local `effectivePath`.
 * - Plain offline (`DAEMON_OFFLINE` with no blocking error) remains openable.
 */
export function resolveAssistantFolderAvailability(params: {
  readonly item?: Pick<
    DesktopAssistantWorkspaceItem,
    "allocationUnavailable" | "effectivePath"
  >;
  readonly summaryDaemonStatus?: "online" | "offline";
  readonly summarySyncErrorCode?: AssistantWorkspaceSyncErrorCode;
}): AssistantFolderAvailability {
  if (params.item?.allocationUnavailable === true) {
    return {
      openUnavailable: true,
      unavailableCode: "FOLDER_ALLOCATION_EXHAUSTED",
    };
  }
  const summaryCode = params.summarySyncErrorCode;
  if (summaryCode && BLOCKING_SYNC_ERROR_CODES.has(summaryCode)) {
    return {
      openUnavailable: true,
      unavailableCode: summaryCode,
    };
  }
  const hasConfirmedPath =
    params.summaryDaemonStatus !== "offline" &&
    Boolean(params.item?.effectivePath?.trim());
  if (!hasConfirmedPath && summaryCode && summaryCode !== "DAEMON_OFFLINE") {
    return {
      openUnavailable: true,
      unavailableCode: summaryCode,
    };
  }
  return { openUnavailable: false };
}

/**
 * Maps structured Desktop/Daemon assistant-workspace error codes to localized
 * user-facing i18n copy without ever rendering raw backend English prose.
 */
export function resolveAssistantWorkspaceErrorMessage(
  code: string | undefined,
  t: (message: (typeof m)[keyof typeof m]) => string,
): string {
  switch (code) {
    case "UNSAFE_PATH":
      return t(m.assistantErrUnsafePath);
    case "READ_ONLY_GRANT":
      return t(m.assistantErrReadOnlyGrant);
    case "SYMLINK_BLOCKED":
      return t(m.assistantErrSymlinkBlocked);
    case "INVALID_AGENT_ID":
      return t(m.assistantErrInvalidAgent);
    case "CONFIG_CONFLICT":
      return t(m.assistantErrConfigConflict);
    case "PENDING_QUEUE_FULL":
      return t(m.assistantErrPendingQueueFull);
    case "FOLDER_ALLOCATION_EXHAUSTED":
      return t(m.assistantErrFolderAllocationExhausted);
    case "INSTANCE_MISMATCH":
      return t(m.assistantErrInstanceMismatch);
    case "DAEMON_OFFLINE":
      return t(m.assistantErrDaemonOffline);
    case "OUTCOME_UNKNOWN":
      return t(m.assistantErrOutcomeUnknown);
    case "MIGRATION_LIMIT_EXCEEDED":
      return t(m.assistantErrMigrationLimit);
    case "ATOMIC_PUBLISH_UNSUPPORTED":
      return t(m.assistantErrAtomicPublishUnsupported);
    case "METADATA_SAVE_FAILED":
      return t(m.assistantErrMetadataSaveFailed);
    case "PERMISSION_DENIED":
      return t(m.assistantErrPermissionDenied);
    case "READ_ERROR":
      return t(m.assistantErrReadError);
    case "COPY_FAILED":
      return t(m.assistantErrCopyFailed);
    case "UNSAFE_LINK":
      return t(m.assistantErrUnsafeLink);
    case "CANCELLED":
      return t(m.assistantErrCancelled);
    case "NOT_FOUND":
      return t(m.assistantErrNotFound);
    case "OPEN_FAILED":
      return t(m.assistantErrOpenFailed);
    default:
      return t(m.assistantErrGeneric);
  }
}

export function assistantWorkspacesQueryKey(tenantId: string) {
  return ["desktop-assistant-workspaces", tenantId] as const;
}

export function getDesktopAssistantWorkspacesApi():
  | WebDesktopAssistantWorkspacesApi
  | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as {
      lingerDesktop?: {
        assistantWorkspaces?: WebDesktopAssistantWorkspacesApi;
      };
    }
  ).lingerDesktop?.assistantWorkspaces;
  if (
    candidate &&
    typeof candidate.getSummary === "function" &&
    typeof candidate.pickAndSetDefaultRoot === "function" &&
    typeof candidate.resetDefaultRoot === "function" &&
    typeof candidate.pickAndSetAssistantOverride === "function" &&
    typeof candidate.clearAssistantOverride === "function" &&
    typeof candidate.openFolder === "function" &&
    typeof candidate.migrateLegacyOutputs === "function"
  ) {
    return candidate;
  }
  return undefined;
}

/**
 * Formats an OS home directory prefix cleanly as `~` for scannable display
 * while preserving the exact full path when needed.
 */
export function formatFriendlyHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  const macMatch = /^\/Users\/[^/]+(\/.*)?$/u.exec(trimmed);
  if (macMatch) return `~${macMatch[1] ?? ""}`;
  const linuxMatch = /^\/home\/[^/]+(\/.*)?$/u.exec(trimmed);
  if (linuxMatch) return `~${linuxMatch[1] ?? ""}`;
  return trimmed;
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
 * Thrown when `POST /v0/tenants/{tenantId}/library/trash/purge` succeeded at
 * the HTTP transport layer (200) but the body could not be decoded or missed
 * required receipt fields, leaving the purge outcome indeterminate (P1-4).
 */
export class TrashPurgeIndeterminateError extends Error {
  constructor(message = "Trash purge response was incomplete") {
    super(message);
    this.name = "TrashPurgeIndeterminateError";
  }
}

export interface ValidatedTrashPurgeReceipt {
  readonly purged_documents: number;
  readonly freed_bytes: number;
  readonly skipped_documents: number;
}

function isFiniteNonNegNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Validates the Library Trash purge receipt fields. Missing or non-numeric
 * fields after a submitted HTTP 200 request throw `TrashPurgeIndeterminateError`
 * so the caller classifies the purge as `outcome_unknown` rather than `failed`.
 */
export function parseTrashPurgeReceipt(
  raw: unknown,
): ValidatedTrashPurgeReceipt {
  if (!raw || typeof raw !== "object") {
    throw new TrashPurgeIndeterminateError(
      "Library Trash purge returned an empty or unreadable receipt",
    );
  }
  const rec = raw as {
    readonly purged_documents?: unknown;
    readonly freed_bytes?: unknown;
    readonly skipped_documents?: unknown;
  };
  if (
    !isFiniteNonNegNumber(rec.purged_documents) ||
    !isFiniteNonNegNumber(rec.freed_bytes) ||
    !isFiniteNonNegNumber(rec.skipped_documents)
  ) {
    throw new TrashPurgeIndeterminateError(
      "Library Trash purge receipt was missing required counts",
    );
  }
  return {
    purged_documents: rec.purged_documents,
    freed_bytes: rec.freed_bytes,
    skipped_documents: rec.skipped_documents,
  };
}

/**
 * Executes a Library Trash purge call and validates the returned receipt so
 * ANY non-TeamHubError thrown after submission (including a plain `Error` from
 * an interrupted HTTP 200 `ReadableStream`, `response.json()`/`response.text()`,
 * or missing receipt fields) is wrapped as `TrashPurgeIndeterminateError`
 * (`outcome_unknown`), while explicit non-2xx `TeamHubError`s (409/4xx/5xx)
 * propagate intact (P1-2).
 */
export async function unwrapTrashPurgeCall(
  call: Promise<{ readonly data?: unknown }>,
): Promise<ValidatedTrashPurgeReceipt> {
  try {
    const result = await call;
    return parseTrashPurgeReceipt(result?.data);
  } catch (err) {
    if (err instanceof TeamHubError) {
      throw err;
    }
    if (err instanceof TrashPurgeIndeterminateError) {
      throw err;
    }
    throw new TrashPurgeIndeterminateError(
      err instanceof Error
        ? err.message
        : "Library Trash purge response was interrupted",
    );
  }
}

export interface DesktopCleanupGenerationFloor {
  readonly instanceId: string;
  readonly minGeneration: number;
}

/**
 * Pure cache-layer guard (P2-4): returns `true` only when `incoming` is safe
 * to store over `existing` in the shared React Query cache. For the same
 * `instanceId`, a lower `scanGeneration` (e.g. G3 vs G4) or any generation at
 * or below an active cleanup floor is strictly rejected regardless of mount
 * lifecycle or manual-refresh epochs.
 */
export function shouldAcceptDesktopSummaryForCache(
  existing: DesktopStorageSummary | undefined,
  incoming: DesktopStorageSummary,
  floor?: DesktopCleanupGenerationFloor,
): boolean {
  const incomingGen =
    typeof incoming.scanGeneration === "number"
      ? incoming.scanGeneration
      : undefined;

  if (
    floor &&
    incoming.instanceId !== undefined &&
    incoming.instanceId === floor.instanceId &&
    incomingGen !== undefined &&
    incomingGen <= floor.minGeneration
  ) {
    return false;
  }

  if (
    existing?.instanceId !== undefined &&
    incoming.instanceId !== undefined &&
    existing.instanceId === incoming.instanceId &&
    typeof existing.scanGeneration === "number" &&
    incomingGen !== undefined &&
    incomingGen < existing.scanGeneration
  ) {
    return false;
  }

  return true;
}

/**
 * Reports whether a Trash purge failure happened after request submission
 * without a definitive server verdict (network drop, abort, HTTP 200 body
 * stream/JSON decode failure, incomplete receipt, or gateway timeout).
 */
export function isIndeterminatePurgeError(cause: unknown): boolean {
  if (cause instanceof TrashPurgeIndeterminateError) return true;
  if (cause instanceof TeamHubTransportError) return true;
  if (cause instanceof SyntaxError) return true;
  if (cause instanceof TypeError) return true;
  if (cause instanceof TeamHubError) {
    return cause.status === 408 || cause.status === 502 || cause.status === 504;
  }
  if (cause instanceof Error && cause.name === "AbortError") {
    return true;
  }
  return false;
}

/**
 * Formats an error for storage receipts with safe HTTP status and request ID
 * (never exposing stack traces or dropping server error context).
 */
export function formatSafeStorageError(cause: unknown): string {
  if (cause instanceof TeamHubError) {
    const ref = cause.requestId
      ? `HTTP ${cause.status} · ${cause.requestId}`
      : `HTTP ${cause.status}`;
    return `${cause.message} (${ref})`;
  }
  if (cause instanceof Error) {
    const firstLine = cause.message.split("\n")[0]?.trim();
    return firstLine || cause.name;
  }
  return "Request failed";
}

/**
 * Computes storage overview metrics with ZERO double counting (P1-5 & P1-6):
 * - In Desktop mode, `totalFootprintBytes` and the top segmented bar represent
 *   strictly mutually exclusive on-disk physical directory buckets. Logical
 *   Library Trash bytes are NEVER added on top of `data/artifacts`, and
 *   "Safe to free" is rendered as a non-additive callout ("Caches above + Trash").
 * - In pure Web mode (no physical disk buckets), `active_unique_bytes` already
 *   includes database-stored document bodies, so `database_size_bytes` is NEVER
 *   added to `totalFootprintBytes` or `barSegments`; it is returned separately
 *   as `standaloneDatabaseBytes` for read-only display.
 */
export function computeStorageOverviewMetrics(
  desktop: DesktopStorageSummary | undefined,
  tenant: TeamHubTenantStorageSummary | undefined,
): {
  readonly isPhysical: boolean;
  readonly totalFootprintBytes: number;
  readonly reclaimableBytes: number;
  readonly standaloneDatabaseBytes: number | null;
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
      standaloneDatabaseBytes: null,
      barSegments: physicalSegments,
      legendItems: [...physicalSegments, reclaimableCallout],
    };
  }

  // P1-6 Pure Web fallback: NEVER add `database_size_bytes` on top of
  // `active_unique_bytes` (active documents already include DB-stored bodies).
  const libraryBytes = tenant?.active_unique_bytes ?? 0;
  const standaloneDatabaseBytes =
    typeof tenant?.database_size_bytes === "number" &&
    tenant.database_size_bytes > 0
      ? tenant.database_size_bytes
      : null;

  const barSegments: readonly StorageSegmentDescriptor[] = [
    {
      id: "library",
      bytes: libraryBytes,
      colorClass: STORAGE_SEGMENT_CLASSES.library,
      targetSection: "large-files",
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

  const legendItems: readonly StorageSegmentDescriptor[] = [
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
      inBar: false,
    },
    {
      id: "models",
      bytes: 0,
      colorClass: STORAGE_SEGMENT_CLASSES.models,
      targetSection: "local",
      inBar: false,
    },
    {
      id: "database",
      bytes: 0,
      colorClass: STORAGE_SEGMENT_CLASSES.database,
      targetSection: "local",
      inBar: false,
    },
    {
      id: "logs_previews",
      bytes: 0,
      colorClass: STORAGE_SEGMENT_CLASSES.logs_previews,
      targetSection: "overview",
      inBar: false,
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
    totalFootprintBytes: libraryBytes + trashReclaimable,
    reclaimableBytes: trashReclaimable,
    standaloneDatabaseBytes,
    barSegments,
    legendItems,
  };
}
