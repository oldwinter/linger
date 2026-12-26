import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";

import {
  ALLOWED_STORAGE_FOLDER_TARGETS,
  STORAGE_CLEANUP_CATEGORIES,
  type AllowedStorageFolderTarget,
  type DesktopStorageBucketId,
  type DesktopStorageCleanupItemReceipt,
  type DesktopStorageCleanupRequest,
  type DesktopStorageCleanupResult,
  type DesktopStorageContextItem,
  type DesktopStorageDirectoryEntry,
  type DesktopStorageDiskSpace,
  type DesktopStorageGetSummaryRequest,
  type DesktopStorageOpenFolderRequest,
  type DesktopStorageOpenFolderResult,
  type DesktopStorageSummary,
  type StorageCleanupCategory,
  type StorageCleanupItemStatus,
  type StorageProtectedReason,
} from "../shared/storage-manager-api.js";
import {
  DaemonControlRequestError,
  type DaemonControlRequester,
} from "./local-vaults.js";
import {
  executeDaemonHistoryReclaim,
  fetchDaemonHistoryReclaimPreview,
  updateDaemonHistoryReclaimPolicy,
} from "./storage-history-reclaim-lingerx.js";
import { LOCAL_INSTANCE } from "./modules.js";
import type {
  UpdaterScanBudget,
  UpdaterStaleDownloadsInspection,
  UpdaterStaleDownloadsPruneResult,
} from "./updater.js";

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_SCAN_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_DEPTH = 16;
const DEFAULT_MAX_ENTRIES = 200_000;
const OPENDIR_BUFFER_SIZE = 128;

const DESKTOP_CATEGORIES = new Set<StorageCleanupCategory>([
  "preview_caches",
  "old_logs_and_updates",
]);
const DAEMON_CATEGORIES = new Set<StorageCleanupCategory>([
  "runtime_homes_idle",
  "operation_tmp_stale",
  "stale_tool_caches_v2",
]);

const DESKTOP_LOG_RE = /^desktop-(\d{8})(?:\.([1-9]\d*))?\.log$/;
// Matches native-log-rotation.ts rotatedNativeLogPaths (`${base}.${index}${ext}`),
// e.g. `teamhub.1.log`, `node-services.2.log`, `postgres.1.log`.
const NATIVE_ROTATED_INDEXED_LOG_RE = /^[a-z0-9][a-z0-9_-]*\.[1-9]\d*\.log$/i;
const ROTATED_ARCHIVE_LOG_RE = /\.(?:log\.[1-9]\d*|log\.gz|log\.old|gz|old)$/i;
const DATED_NATIVE_LOG_RE = /-\d{8}(?:[._-]\d+)?\.log$/i;
const ACTIVE_NATIVE_LOG_NAMES = new Set([
  "teamhub.log",
  "node-services.log",
  "web.log",
  "postgres.log",
  "livekit.log",
  "rustxng.log",
  "daemon.log",
]);

interface RawDaemonDirectoryStat {
  readonly key?: unknown;
  readonly bytes?: unknown;
  readonly reclaimable_bytes?: unknown;
  readonly entry_count?: unknown;
  readonly active_count?: unknown;
  readonly exists?: unknown;
  readonly truncated?: unknown;
  readonly path?: unknown;
}

interface RawDaemonContextItem {
  readonly id?: unknown;
  readonly category?: unknown;
  readonly label?: unknown;
  readonly provider?: unknown;
  readonly bytes?: unknown;
  readonly reclaimable_bytes?: unknown;
  readonly active?: unknown;
  readonly updated_at_ms?: unknown;
}

interface RawDaemonStorageSummary {
  readonly scanned_at_ms?: unknown;
  readonly cached?: unknown;
  readonly truncated?: unknown;
  readonly incomplete?: unknown;
  readonly state_directory?: unknown;
  readonly total_bytes?: unknown;
  readonly reclaimable_bytes?: unknown;
  readonly active_operations_count?: unknown;
  readonly categories?: readonly RawDaemonDirectoryStat[];
  readonly contexts?: readonly RawDaemonContextItem[];
}

interface RawDaemonCleanupCategoryResult {
  readonly category?: unknown;
  readonly status?: unknown;
  readonly before_bytes?: unknown;
  readonly after_bytes?: unknown;
  readonly freed_bytes?: unknown;
  readonly cleaned_items?: unknown;
  readonly skipped_items?: unknown;
  readonly skipped_active_items?: unknown;
  readonly errors?: readonly unknown[];
}

interface RawDaemonCleanupResult {
  readonly before_bytes?: unknown;
  readonly after_bytes?: unknown;
  readonly freed_bytes?: unknown;
  readonly incomplete?: unknown;
  readonly cleaned_items?: unknown;
  readonly skipped_items?: unknown;
  readonly skipped_active_items?: unknown;
  readonly errors?: readonly unknown[];
  readonly results?: readonly RawDaemonCleanupCategoryResult[];
}

interface ScanBudget {
  remainingEntries: number;
  readonly deadlineMs: number;
  truncated: boolean;
}

interface TreeScanResult {
  readonly bytes: number;
  readonly entryCount: number;
  readonly exists: boolean;
  readonly truncated: boolean;
  readonly isSymlink: boolean;
}

export interface StorageManagerUpdateDownloadsAdapter {
  inspectStaleDownloads(
    budget?: UpdaterScanBudget,
  ): Promise<UpdaterStaleDownloadsInspection>;
  pruneStaleDownloads(): Promise<UpdaterStaleDownloadsPruneResult>;
}

export interface StorageManagerBridgeOptions {
  readonly requestDaemon?: DaemonControlRequester;
  readonly userDataDir: string;
  readonly homeDir: string;
  readonly lingerHomeDir: string;
  /**
   * Resolves the active local installation home (e.g. from
   * `localServer.activeHome()`) so custom `LINGER_HOME` / custom install paths
   * are always reflected across scans, cleanup, and `openFolder`.
   */
  readonly resolveLingerHome?: () => Promise<string> | string;
  /**
   * Delegates stale update download inspection & pruning directly to
   * `UpdaterModule` so staged Windows `.exe` setups and active downloads stay
   * 100% protected. When omitted, update downloads fail closed (never deleted).
   */
  readonly updateDownloads?: StorageManagerUpdateDownloadsAdapter;
  readonly instanceName?: string;
  readonly userWorkspaceDir?: string;
  readonly resolveDaemonStateDir?: () => string | undefined;
  readonly openPath: (directoryPath: string) => Promise<string>;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly cacheTtlMs?: number;
  readonly scanTimeoutMs?: number;
  readonly maxScanEntries?: number;
  readonly onScanExecuted?: () => void;
}

function asNonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function utcTodayYmd(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10).replaceAll("-", "");
}

function isCaseInsensitivePlatform(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "win32";
}

function isPathStrictlyInside(
  parentReal: string,
  childReal: string,
  platform: NodeJS.Platform,
): boolean {
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const normParent = pathImpl.normalize(parentReal);
  const normChild = pathImpl.normalize(childReal);
  const cmpParent = isCaseInsensitivePlatform(platform)
    ? normParent.toLowerCase()
    : normParent;
  const cmpChild = isCaseInsensitivePlatform(platform)
    ? normChild.toLowerCase()
    : normChild;
  const rel = pathImpl.relative(cmpParent, cmpChild);
  if (rel === "" || rel === "..") return false;
  if (rel.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(rel)) {
    return false;
  }
  return true;
}

async function verifyContainedRealDirectory(
  baseDir: string,
  targetDir: string,
  platform: NodeJS.Platform,
): Promise<
  { ok: true; realTarget: string } | { ok: false; missing?: boolean }
> {
  let baseReal: string;
  try {
    baseReal = await fs.realpath(baseDir);
  } catch {
    return { ok: false };
  }
  let targetLstat;
  try {
    targetLstat = await fs.lstat(targetDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: false, missing: true };
    }
    return { ok: false };
  }
  if (targetLstat.isSymbolicLink() || !targetLstat.isDirectory()) {
    return { ok: false };
  }
  let targetReal: string;
  try {
    targetReal = await fs.realpath(targetDir);
  } catch {
    return { ok: false };
  }
  if (!isPathStrictlyInside(baseReal, targetReal, platform)) {
    return { ok: false };
  }
  return { ok: true, realTarget: targetReal };
}

/**
 * Scans a directory subtree using batched `fs.opendir` and `lstat` (never
 * following symlinks) while charging a single shared global entry/time budget.
 */
async function scanTreeSafe(
  root: string,
  budget: ScanBudget,
  now: () => number,
): Promise<TreeScanResult> {
  let rootInfo;
  try {
    rootInfo = await fs.lstat(root);
  } catch {
    return {
      bytes: 0,
      entryCount: 0,
      exists: false,
      truncated: false,
      isSymlink: false,
    };
  }
  if (rootInfo.isSymbolicLink()) {
    return {
      bytes: 0,
      entryCount: 0,
      exists: true,
      truncated: false,
      isSymlink: true,
    };
  }
  if (!rootInfo.isDirectory()) {
    return {
      bytes: rootInfo.isFile() ? rootInfo.size : 0,
      entryCount: rootInfo.isFile() ? 1 : 0,
      exists: true,
      truncated: false,
      isSymlink: false,
    };
  }

  let bytes = 0;
  let entryCount = 0;
  let truncated = false;
  const stack: Array<{ dir: string; depth: number }> = [
    { dir: root, depth: 0 },
  ];

  while (stack.length > 0) {
    if (now() > budget.deadlineMs || budget.remainingEntries <= 0) {
      budget.truncated = true;
      truncated = true;
      break;
    }
    const current = stack.pop();
    if (!current) break;

    let dirHandle;
    try {
      dirHandle = await fs.opendir(current.dir, {
        bufferSize: OPENDIR_BUFFER_SIZE,
      });
    } catch {
      continue;
    }

    try {
      for await (const dirent of dirHandle) {
        if (now() > budget.deadlineMs) {
          budget.truncated = true;
          truncated = true;
          break;
        }
        if (budget.remainingEntries <= 0) {
          budget.truncated = true;
          truncated = true;
          break;
        }
        budget.remainingEntries -= 1;

        const childPath = path.join(current.dir, dirent.name);
        let info;
        try {
          info = await fs.lstat(childPath);
        } catch {
          continue;
        }
        if (info.isSymbolicLink()) {
          // Never follow symlinks or attribute outside targets.
          continue;
        }
        if (info.isDirectory()) {
          if (current.depth < DEFAULT_MAX_DEPTH) {
            stack.push({ dir: childPath, depth: current.depth + 1 });
          } else {
            budget.truncated = true;
            truncated = true;
          }
        } else if (info.isFile()) {
          bytes += info.size;
          entryCount += 1;
        }
      }
    } catch {
      // Skip transient mid-scan errors on individual folders.
    } finally {
      await dirHandle.close().catch(() => {});
    }
  }

  return {
    bytes,
    entryCount,
    exists: true,
    truncated,
    isSymlink: false,
  };
}

function isHistoricalDesktopLog(name: string, todayYmd: string): boolean {
  if (name.endsWith(".rotating.tmp")) return false;
  const match = DESKTOP_LOG_RE.exec(name);
  if (match) {
    const day = match[1];
    const rotation = match[2];
    if (rotation) return true;
    return day !== todayYmd;
  }
  return ROTATED_ARCHIVE_LOG_RE.test(name);
}

/**
 * Matches rotated native service log archives (`teamhub.1.log`, `postgres.2.log`,
 * `teamhub.log.1`, `*.log.gz`, dated archives) while strictly preserving active
 * `<service>.log` files and in-flight `*.rotating.tmp` staging files.
 */
export function isHistoricalNativeLog(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.endsWith(".rotating.tmp")) return false;
  if (ACTIVE_NATIVE_LOG_NAMES.has(lower)) return false;
  if (NATIVE_ROTATED_INDEXED_LOG_RE.test(name)) return true;
  if (ROTATED_ARCHIVE_LOG_RE.test(name)) return true;
  if (DATED_NATIVE_LOG_RE.test(name)) return true;
  return false;
}

async function listCleanableFilesInDir(
  baseDir: string,
  targetDir: string,
  platform: NodeJS.Platform,
  matcher: (name: string) => boolean,
  budget?: ScanBudget,
  now: () => number = Date.now,
): Promise<{
  readonly files: Array<{ readonly filePath: string; readonly size: number }>;
  readonly skippedActive: number;
  readonly truncated: boolean;
}> {
  const verified = await verifyContainedRealDirectory(
    baseDir,
    targetDir,
    platform,
  );
  if (!verified.ok) {
    return { files: [], skippedActive: 0, truncated: false };
  }
  let dirHandle;
  try {
    dirHandle = await fs.opendir(verified.realTarget, {
      bufferSize: OPENDIR_BUFFER_SIZE,
    });
  } catch {
    return { files: [], skippedActive: 0, truncated: false };
  }
  const files: Array<{ readonly filePath: string; readonly size: number }> = [];
  let skippedActive = 0;
  let truncated = false;
  try {
    for await (const dirent of dirHandle) {
      if (budget) {
        if (now() > budget.deadlineMs || budget.remainingEntries <= 0) {
          budget.truncated = true;
          truncated = true;
          break;
        }
        budget.remainingEntries -= 1;
      }
      const childPath = path.join(verified.realTarget, dirent.name);
      let info;
      try {
        info = await fs.lstat(childPath);
      } catch {
        continue;
      }
      if (info.isSymbolicLink() || !info.isFile()) {
        continue;
      }
      if (matcher(dirent.name)) {
        files.push({ filePath: childPath, size: info.size });
      } else {
        skippedActive += 1;
      }
    }
  } catch {
    return { files, skippedActive, truncated };
  } finally {
    await dirHandle.close().catch(() => {});
  }
  return { files, skippedActive, truncated };
}

function daemonCategoryBucket(key: string): DesktopStorageBucketId {
  switch (key) {
    case "local_models":
    case "local_speech":
    case "local_tts":
      return "models";
    case "context_views":
    case "task_workspaces":
    case "runtime_homes":
    case "worktrees":
    case "operation_tmp":
    case "computer_tools":
    case "browser_profiles":
    default:
      return "assistants";
  }
}

function daemonCategoryCleanup(
  key: string,
): StorageCleanupCategory | undefined {
  switch (key) {
    case "runtime_homes":
      return "runtime_homes_idle";
    case "operation_tmp":
      return "operation_tmp_stale";
    case "computer_tools":
      return "stale_tool_caches_v2";
    // Worktrees are strictly read-only / excluded from generic cleanup (P0-3).
    case "worktrees":
    default:
      return undefined;
  }
}

function daemonCategoryProtectedReason(
  key: string,
): StorageProtectedReason | undefined {
  if (key === "worktrees") {
    return "worktrees_excluded";
  }
  return undefined;
}

function classifyReceiptStatus(params: {
  readonly cleanedItems: number;
  readonly freedBytes: number;
  readonly skippedItems: number;
  readonly skippedActiveItems: number;
  readonly errors: readonly string[];
}): StorageCleanupItemStatus {
  if (params.errors.length > 0) {
    return params.cleanedItems > 0 || params.freedBytes > 0
      ? "partial"
      : "failed";
  }
  if (
    params.cleanedItems === 0 &&
    (params.skippedItems > 0 || params.skippedActiveItems > 0)
  ) {
    return "skipped";
  }
  if (
    params.cleanedItems > 0 &&
    (params.skippedItems > 0 || params.skippedActiveItems > 0)
  ) {
    return "partial";
  }
  return "succeeded";
}

function parseDaemonReceiptStatus(
  rawStatus: unknown,
  fallbackParams: {
    readonly cleanedItems: number;
    readonly freedBytes: number;
    readonly skippedItems: number;
    readonly skippedActiveItems: number;
    readonly errors: readonly string[];
  },
): StorageCleanupItemStatus {
  if (
    rawStatus === "succeeded" ||
    rawStatus === "partial" ||
    rawStatus === "skipped" ||
    rawStatus === "failed" ||
    rawStatus === "outcome_unknown"
  ) {
    return rawStatus;
  }
  return classifyReceiptStatus(fallbackParams);
}

/**
 * Structurally distinguishes Daemon being offline before request submission
 * (`DaemonControlRequestError.kind === "daemon_offline"` or pre-connect OS
 * errno codes `ENOENT`/`ECONNREFUSED`/`ENOTSOCK`/`EACCES`) from indeterminate
 * mid-flight failures (timeout, abort, ECONNRESET, premature close) without
 * matching prose error strings.
 */
function classifyDaemonRequestError(err: unknown): "offline" | "unknown" {
  const visited = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current && !visited.has(current); depth++) {
    visited.add(current);
    if (current instanceof DaemonControlRequestError) {
      return current.kind === "daemon_offline" ? "offline" : "unknown";
    }
    if (typeof current === "object") {
      const rec = current as {
        readonly code?: unknown;
        readonly name?: unknown;
        readonly cause?: unknown;
      };
      const code = typeof rec.code === "string" ? rec.code : "";
      if (
        code === "ETIMEDOUT" ||
        code === "ECONNRESET" ||
        code === "EPIPE" ||
        code === "ECONNABORTED" ||
        code === "ERR_STREAM_PREMATURE_CLOSE" ||
        rec.name === "AbortError"
      ) {
        return "unknown";
      }
      if (
        code === "ENOENT" ||
        code === "ECONNREFUSED" ||
        code === "ENOTSOCK" ||
        code === "EACCES"
      ) {
        return "offline";
      }
      current = rec.cause;
      continue;
    }
    break;
  }
  return "unknown";
}

const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9._-]{1,128}$/;

function sanitizeSafeToken(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return SAFE_IDENTIFIER_RE.test(trimmed) ? trimmed : "";
}

/**
 * Extracts structured Daemon HTTP error metadata without forwarding raw 5xx
 * response bodies or stack traces to the renderer (P2-2).
 */
function extractDaemonErrorInfo(
  body: unknown,
  status: number,
): {
  readonly code: string;
  readonly requestId: string;
  readonly safeMessage: string;
} {
  let code = "";
  let requestId = "";
  if (body && typeof body === "object") {
    const record = body as {
      readonly request_id?: unknown;
      readonly error?: {
        readonly code?: unknown;
        readonly request_id?: unknown;
      };
    };
    code = sanitizeSafeToken(record.error?.code);
    requestId =
      sanitizeSafeToken(record.error?.request_id) ||
      sanitizeSafeToken(record.request_id);
  }
  const refParts = [`HTTP ${status}`];
  if (status >= 400 && status < 500 && code) {
    refParts.push(code);
  }
  if (requestId) {
    refParts.push(requestId);
  }
  const prefix =
    status >= 400 && status < 500
      ? "Local Computer Daemon rejected cleanup"
      : "Local Computer Daemon cleanup error";
  return {
    code,
    requestId,
    safeMessage: `${prefix} (${refParts.join(" · ")})`,
  };
}

function hashLingerInstanceId(lingerHomeDir: string): string {
  return createHash("sha256")
    .update(path.resolve(lingerHomeDir))
    .digest("hex")
    .slice(0, 12);
}

export function isAllowlistedStorageCleanupCategory(
  value: string,
): value is StorageCleanupCategory {
  return (STORAGE_CLEANUP_CATEGORIES as readonly string[]).includes(value);
}

export function isAllowlistedStorageFolderTarget(
  value: string,
): value is AllowedStorageFolderTarget {
  return (ALLOWED_STORAGE_FOLDER_TARGETS as readonly string[]).includes(value);
}

/**
 * Aggregates local Desktop directories, disk capacity (`statfs`), and Local
 * Computer Daemon `/v1/storage/*` telemetry with a 30s TTL cache, singleflight
 * coalescing, symlink-safe batched scanning, dynamic `activeHome` resolution,
 * and strictly allowlisted cleanup.
 */
export class StorageManagerBridge {
  readonly #options: StorageManagerBridgeOptions;
  readonly #platform: NodeJS.Platform;
  readonly #instanceName: string;
  readonly #userWorkspaceDir: string;
  readonly #now: () => number;
  readonly #cacheTtlMs: number;
  readonly #scanTimeoutMs: number;
  readonly #maxScanEntries: number;

  #cachedSummary: DesktopStorageSummary | undefined;
  #cachedLingerHomeDir: string | undefined;
  #cachedAtMs = 0;
  #generation = 0;
  #scanSequence = 0;
  #inFlight: Promise<DesktopStorageSummary> | undefined;
  #inFlightHomeDir: string | undefined;
  #cleanupChain: Promise<void> = Promise.resolve();

  constructor(options: StorageManagerBridgeOptions) {
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
    this.#instanceName = options.instanceName ?? LOCAL_INSTANCE;
    this.#userWorkspaceDir =
      options.userWorkspaceDir ?? path.join(options.homeDir, "LingerX");
    this.#now = options.now ?? Date.now;
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.#scanTimeoutMs = options.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
    this.#maxScanEntries =
      options.maxScanEntries && options.maxScanEntries > 0
        ? Math.floor(options.maxScanEntries)
        : DEFAULT_MAX_ENTRIES;
  }

  async getSummary(
    request?: DesktopStorageGetSummaryRequest,
  ): Promise<DesktopStorageSummary> {
    const forceRefresh = request?.forceRefresh === true;
    const historyIdleDays = request?.historyReclaimIdleDays;
    const historyReclaimOnly = request?.historyReclaimOnly === true;
    const lingerHomeDir = await this.#resolveLingerHomeDir();
    const currentNow = this.#now();

    if (
      historyReclaimOnly &&
      this.#cachedSummary &&
      this.#cachedLingerHomeDir === lingerHomeDir
    ) {
      const historyReclaim = await fetchDaemonHistoryReclaimPreview(
        this.#options.requestDaemon,
        historyIdleDays,
      );
      return {
        ...this.#cachedSummary,
        cached: true,
        historyReclaim,
      };
    }

    if (
      !forceRefresh &&
      !historyIdleDays &&
      this.#cachedSummary &&
      !this.#cachedSummary.truncated &&
      this.#cachedLingerHomeDir === lingerHomeDir &&
      currentNow - this.#cachedAtMs < this.#cacheTtlMs
    ) {
      return {
        ...this.#cachedSummary,
        cached: true,
      };
    }

    if (
      !forceRefresh &&
      !historyIdleDays &&
      this.#inFlight &&
      this.#inFlightHomeDir === lingerHomeDir
    ) {
      const result = await this.#inFlight;
      return {
        ...result,
        cached: !result.truncated,
      };
    }

    const startGeneration = this.#generation;
    const scanPromise = this.#scanFresh(
      forceRefresh,
      lingerHomeDir,
      historyIdleDays,
    );
    if (!forceRefresh && !historyIdleDays) {
      this.#inFlight = scanPromise;
      this.#inFlightHomeDir = lingerHomeDir;
    }

    try {
      const summary = await scanPromise;
      if (this.#generation === startGeneration) {
        if (!summary.truncated) {
          this.#cachedSummary = summary;
          this.#cachedLingerHomeDir = lingerHomeDir;
          this.#cachedAtMs = this.#now();
        } else {
          // Never cache truncated partial scans as complete summaries (P2-2).
          this.#cachedSummary = undefined;
          this.#cachedLingerHomeDir = undefined;
        }
      }
      return summary;
    } finally {
      if (this.#inFlight === scanPromise) {
        this.#inFlight = undefined;
        this.#inFlightHomeDir = undefined;
      }
    }
  }

  async cleanup(
    request: DesktopStorageCleanupRequest,
  ): Promise<DesktopStorageCleanupResult> {
    if (!request) {
      throw new Error("Cleanup request is required");
    }
    if (request.historyReclaimPolicyUpdate) {
      const policy = await updateDaemonHistoryReclaimPolicy(
        this.#options.requestDaemon,
        request.historyReclaimPolicyUpdate,
      );
      const historyReclaim = await fetchDaemonHistoryReclaimPreview(
        this.#options.requestDaemon,
        policy.idleDays,
      );
      const baseSummary =
        this.#cachedSummary ?? (await this.getSummary({ forceRefresh: false }));
      const nextSummary: DesktopStorageSummary = {
        ...baseSummary,
        historyReclaim,
      };
      if (baseSummary === this.#cachedSummary)
        this.#cachedSummary = nextSummary;
      return {
        beforeBytes: nextSummary.totalLingerBytes,
        afterBytes: nextSummary.totalLingerBytes,
        freedBytes: 0,
        incomplete: false,
        cleanedItems: 0,
        skippedItems: 0,
        skippedActiveItems: 0,
        errors: [],
        items: [],
        daemonOfflineSkippedCategories: [],
        daemonOutcomeUnknownCategories: [],
        daemonOutdatedCategories: [],
        summary: nextSummary,
        historyReclaimPolicy: policy,
      };
    }
    if (request.historyReclaimExecute) {
      let releaseQueue!: () => void;
      const previous = this.#cleanupChain;
      this.#cleanupChain = new Promise<void>((resolve) => {
        releaseQueue = resolve;
      });
      await previous;
      try {
        const lingerHomeDir = await this.#resolveLingerHomeDir();
        const beforeBytes = this.#cachedSummary?.totalLingerBytes ?? 0;
        const historyReclaimResult = await executeDaemonHistoryReclaim(
          this.#options.requestDaemon,
          request.historyReclaimExecute,
        );
        this.#generation += 1;
        this.#cachedSummary = undefined;
        this.#cachedLingerHomeDir = undefined;
        this.#inFlight = undefined;
        this.#inFlightHomeDir = undefined;

        const afterSummary = await this.#scanFresh(
          true,
          lingerHomeDir,
          request.historyReclaimExecute.idleDays,
        );
        const mergedSummary: DesktopStorageSummary =
          historyReclaimResult.preview
            ? {
                ...afterSummary,
                historyReclaim: historyReclaimResult.preview,
              }
            : afterSummary;
        if (!mergedSummary.truncated) {
          this.#cachedSummary = mergedSummary;
          this.#cachedLingerHomeDir = lingerHomeDir;
          this.#cachedAtMs = this.#now();
        }
        return {
          beforeBytes,
          afterBytes: mergedSummary.totalLingerBytes,
          freedBytes: historyReclaimResult.freedBytes,
          incomplete:
            mergedSummary.truncated || historyReclaimResult.incomplete,
          cleanedItems:
            historyReclaimResult.cleanedItems +
            historyReclaimResult.trashedItems +
            historyReclaimResult.quarantinedItems,
          skippedItems: historyReclaimResult.skippedItems,
          skippedActiveItems: historyReclaimResult.skippedActiveItems,
          errors: historyReclaimResult.errors,
          items: [],
          daemonOfflineSkippedCategories: [],
          daemonOutcomeUnknownCategories: [],
          daemonOutdatedCategories: [],
          summary: mergedSummary,
          historyReclaimResult,
          ...(historyReclaimResult.policy
            ? { historyReclaimPolicy: historyReclaimResult.policy }
            : {}),
        };
      } finally {
        releaseQueue();
      }
    }
    if (!Array.isArray(request.categories) || request.categories.length === 0) {
      throw new Error("At least one cleanup category is required");
    }
    const deduped: StorageCleanupCategory[] = [];
    for (const cat of request.categories) {
      if (
        typeof cat !== "string" ||
        !isAllowlistedStorageCleanupCategory(cat)
      ) {
        throw new Error(`Unsupported storage cleanup category: ${String(cat)}`);
      }
      if (!deduped.includes(cat)) {
        deduped.push(cat);
      }
    }

    let releaseQueue!: () => void;
    const previous = this.#cleanupChain;
    this.#cleanupChain = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    await previous;

    try {
      const lingerHomeDir = await this.#resolveLingerHomeDir();
      const beforeSummary = await this.#scanFresh(true, lingerHomeDir);
      const desktopCategories = deduped.filter((c) =>
        DESKTOP_CATEGORIES.has(c),
      );
      const daemonCategories = deduped.filter((c) => DAEMON_CATEGORIES.has(c));

      const receipts: DesktopStorageCleanupItemReceipt[] = [];
      const errors: string[] = [];
      const daemonOfflineSkippedCategories: StorageCleanupCategory[] = [];
      const daemonOutcomeUnknownCategories: StorageCleanupCategory[] = [];
      const daemonOutdatedCategories: StorageCleanupCategory[] = [];
      let daemonIncomplete = false;

      for (const category of desktopCategories) {
        const receipt =
          category === "preview_caches"
            ? await this.#skipProtectedEditableCopies()
            : await this.#cleanupOldLogsAndUpdates(lingerHomeDir);
        receipts.push(receipt);
        errors.push(...receipt.errors);
      }

      if (daemonCategories.length > 0) {
        const daemonOutcome =
          await this.#cleanupDaemonCategories(daemonCategories);
        receipts.push(...daemonOutcome.receipts);
        errors.push(...daemonOutcome.errors);
        daemonOfflineSkippedCategories.push(
          ...daemonOutcome.offlineSkippedCategories,
        );
        daemonOutcomeUnknownCategories.push(
          ...daemonOutcome.outcomeUnknownCategories,
        );
        daemonOutdatedCategories.push(...daemonOutcome.outdatedCategories);
        daemonIncomplete = daemonOutcome.incomplete;
      }

      this.#generation += 1;
      this.#cachedSummary = undefined;
      this.#cachedLingerHomeDir = undefined;
      this.#inFlight = undefined;
      this.#inFlightHomeDir = undefined;

      const afterSummary = await this.#scanFresh(true, lingerHomeDir);
      if (!afterSummary.truncated) {
        this.#cachedSummary = afterSummary;
        this.#cachedLingerHomeDir = lingerHomeDir;
        this.#cachedAtMs = this.#now();
      }

      // Strictly sum confirmed freed bytes across receipts (never global scan diff, P1-3).
      const freedBytes = receipts.reduce(
        (sum, item) => sum + item.freedBytes,
        0,
      );
      const cleanedItems = receipts.reduce(
        (sum, item) => sum + item.cleanedItems,
        0,
      );
      const skippedItems = receipts.reduce(
        (sum, item) => sum + item.skippedItems,
        0,
      );
      const skippedActiveItems = receipts.reduce(
        (sum, item) => sum + item.skippedActiveItems,
        0,
      );

      return {
        beforeBytes: beforeSummary.totalLingerBytes,
        afterBytes: afterSummary.totalLingerBytes,
        freedBytes,
        incomplete:
          beforeSummary.truncated || afterSummary.truncated || daemonIncomplete,
        cleanedItems,
        skippedItems,
        skippedActiveItems,
        errors,
        items: receipts,
        daemonOfflineSkippedCategories,
        daemonOutcomeUnknownCategories,
        daemonOutdatedCategories,
        summary: afterSummary,
      };
    } finally {
      releaseQueue();
    }
  }

  async openFolder(
    request: DesktopStorageOpenFolderRequest,
  ): Promise<DesktopStorageOpenFolderResult> {
    if (
      !request ||
      typeof request.target !== "string" ||
      !isAllowlistedStorageFolderTarget(request.target)
    ) {
      return {
        ok: false,
        code: "INVALID_TARGET",
        message: "Requested storage folder target is not allowlisted",
      };
    }

    const lingerHomeDir = await this.#resolveLingerHomeDir();
    const resolved = this.#resolveFolderTarget(request.target, lingerHomeDir);
    if (!resolved) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "Storage folder path is not available",
      };
    }

    let info;
    try {
      info = await fs.lstat(resolved);
    } catch {
      return {
        ok: false,
        code: "NOT_FOUND",
        path: resolved,
        message: "Storage folder does not exist yet",
      };
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return {
        ok: false,
        code: "SYMLINK_BLOCKED",
        path: resolved,
        message: "Refused to open symlink or non-directory storage path",
      };
    }

    try {
      const openError = await this.#options.openPath(resolved);
      if (openError && openError.trim().length > 0) {
        return {
          ok: false,
          code: "OPEN_FAILED",
          path: resolved,
          message: openError.trim(),
        };
      }
      return { ok: true, path: resolved };
    } catch (err) {
      return {
        ok: false,
        code: "OPEN_FAILED",
        path: resolved,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async #resolveLingerHomeDir(): Promise<string> {
    if (this.#options.resolveLingerHome) {
      try {
        const resolved = await this.#options.resolveLingerHome();
        if (typeof resolved === "string" && resolved.trim().length > 0) {
          return path.resolve(resolved.trim());
        }
      } catch {
        // Fall back to configured default lingerHomeDir if dynamic lookup fails.
      }
    }
    return this.#options.lingerHomeDir;
  }

  #instanceRoot(lingerHomeDir: string): string {
    return path.join(lingerHomeDir, "instances", this.#instanceName);
  }

  #resolveFolderTarget(
    target: AllowedStorageFolderTarget,
    lingerHomeDir: string,
  ): string | undefined {
    const instanceRoot = this.#instanceRoot(lingerHomeDir);
    switch (target) {
      case "userWorkspace":
        return this.#userWorkspaceDir;
      case "localModels":
        return path.join(lingerHomeDir, "runtime", "localmodels");
      case "logs":
        return path.join(this.#options.userDataDir, "logs");
      case "vaultMirror":
        return path.join(instanceRoot, "data", "vault-mirror");
      case "backups":
        return path.join(instanceRoot, "backups");
      case "previewCaches":
        return path.join(this.#options.userDataDir, "artifact-files");
      case "daemonState":
        return this.#options.resolveDaemonStateDir?.();
    }
  }

  async #readDiskSpace(
    lingerHomeDir: string,
  ): Promise<DesktopStorageDiskSpace> {
    const candidates = [
      lingerHomeDir,
      this.#options.userDataDir,
      this.#options.homeDir,
    ];
    for (const candidate of candidates) {
      try {
        const stats = await fs.statfs(candidate);
        const bsize = Number(stats.bsize);
        const totalBytes = Math.max(
          0,
          Math.floor(Number(stats.blocks) * bsize),
        );
        const freeBytes = Math.max(0, Math.floor(Number(stats.bfree) * bsize));
        const availableBytes = Math.max(
          0,
          Math.floor(Number(stats.bavail) * bsize),
        );
        const usedBytes = Math.max(0, totalBytes - freeBytes);
        return {
          available: totalBytes > 0,
          totalBytes,
          freeBytes,
          availableBytes,
          usedBytes,
        };
      } catch {
        continue;
      }
    }
    return {
      available: false,
      totalBytes: 0,
      freeBytes: 0,
      availableBytes: 0,
      usedBytes: 0,
    };
  }

  async #fetchDaemonSummary(forceRefresh: boolean): Promise<{
    readonly status: "online" | "offline";
    readonly error?: string;
    readonly truncated: boolean;
    readonly activeOperationsCount: number;
    readonly entries: readonly DesktopStorageDirectoryEntry[];
    readonly contexts: readonly DesktopStorageContextItem[];
  }> {
    if (!this.#options.requestDaemon) {
      return {
        status: "offline",
        error: "Local Computer Daemon control socket is unavailable",
        truncated: false,
        activeOperationsCount: 0,
        entries: [],
        contexts: [],
      };
    }
    try {
      const endpoint = forceRefresh
        ? "/v1/storage/summary?refresh=1"
        : "/v1/storage/summary";
      const response = await this.#options.requestDaemon("GET", endpoint);
      if (
        response.status < 200 ||
        response.status >= 300 ||
        !response.body ||
        typeof response.body !== "object"
      ) {
        return {
          status: "offline",
          error: `Daemon storage summary returned HTTP ${response.status}`,
          truncated: false,
          activeOperationsCount: 0,
          entries: [],
          contexts: [],
        };
      }
      const raw = response.body as RawDaemonStorageSummary;
      const entries: DesktopStorageDirectoryEntry[] = [];
      for (const item of Array.isArray(raw.categories) ? raw.categories : []) {
        const key = asString(item?.key);
        if (!key) continue;
        const cleanupCategory = daemonCategoryCleanup(key);
        const protectedReason = daemonCategoryProtectedReason(key);
        entries.push({
          key: key === "local_models" ? "daemon_local_models" : key,
          bucket: daemonCategoryBucket(key),
          source: "daemon",
          bytes: asNonNegInt(item.bytes),
          reclaimableBytes:
            key === "worktrees" ? 0 : asNonNegInt(item.reclaimable_bytes),
          entryCount: asNonNegInt(item.entry_count),
          activeCount: asNonNegInt(item.active_count),
          exists: item.exists === true,
          truncated: item.truncated === true,
          path: asString(item.path),
          ...(cleanupCategory ? { cleanupCategory } : {}),
          ...(protectedReason ? { protectedReason } : {}),
        });
      }
      const contexts: DesktopStorageContextItem[] = [];
      for (const item of Array.isArray(raw.contexts) ? raw.contexts : []) {
        const id = asString(item?.id);
        if (!id) continue;
        const provider = asString(item.provider);
        contexts.push({
          id,
          category: asString(item.category),
          label: asString(item.label) || id,
          ...(provider ? { provider } : {}),
          bytes: asNonNegInt(item.bytes),
          reclaimableBytes: asNonNegInt(item.reclaimable_bytes),
          active: item.active === true,
          updatedAtMs: asNonNegInt(item.updated_at_ms),
        });
      }
      return {
        status: "online",
        truncated: raw.truncated === true || raw.incomplete === true,
        activeOperationsCount: asNonNegInt(raw.active_operations_count),
        entries,
        contexts,
      };
    } catch (err) {
      return {
        status: "offline",
        error: err instanceof Error ? err.message : String(err),
        truncated: false,
        activeOperationsCount: 0,
        entries: [],
        contexts: [],
      };
    }
  }

  async #scanFresh(
    forceRefresh: boolean,
    lingerHomeDir: string,
    historyIdleDays?: 7 | 14 | 30,
  ): Promise<DesktopStorageSummary> {
    this.#options.onScanExecuted?.();
    const scanGeneration = ++this.#scanSequence;
    const instanceId = hashLingerInstanceId(lingerHomeDir);
    const startNow = this.#now();
    const budget: ScanBudget = {
      remainingEntries: this.#maxScanEntries,
      deadlineMs: startNow + this.#scanTimeoutMs,
      truncated: false,
    };
    const todayYmd = utcTodayYmd(startNow);
    const instanceRoot = this.#instanceRoot(lingerHomeDir);

    const artifactFilesDir = path.join(
      this.#options.userDataDir,
      "artifact-files",
    );
    const artifactFoldersDir = path.join(
      this.#options.userDataDir,
      "artifact-folders",
    );
    const desktopLogsDir = path.join(this.#options.userDataDir, "logs");
    const desktopUpdatesDir = path.join(this.#options.userDataDir, "updates");
    const nativeLogsDir = path.join(instanceRoot, "native", "logs");
    const downloadsDir = path.join(lingerHomeDir, "downloads");
    const localModelsDir = path.join(lingerHomeDir, "runtime", "localmodels");
    const libraryArtifactsDir = path.join(instanceRoot, "data", "artifacts");
    const vaultMirrorDir = path.join(instanceRoot, "data", "vault-mirror");
    const localRecoveryDir = path.join(instanceRoot, "data", "local-recovery");
    const postgresDataDir = path.join(instanceRoot, "native", "postgres-data");
    const backupsDir = path.join(instanceRoot, "backups");

    const [
      disk,
      daemon,
      artifactFilesScan,
      artifactFoldersScan,
      desktopLogsScan,
      desktopUpdatesScan,
      nativeLogsScan,
      downloadsScan,
      localModelsScan,
      libraryArtifactsScan,
      vaultMirrorScan,
      localRecoveryScan,
      postgresDataScan,
      backupsScan,
      userWorkspaceScan,
      cleanableDesktopLogs,
      cleanableNativeLogs,
      staleUpdatesInspection,
      historyReclaim,
    ] = await Promise.all([
      this.#readDiskSpace(lingerHomeDir),
      this.#fetchDaemonSummary(forceRefresh),
      scanTreeSafe(artifactFilesDir, budget, this.#now),
      scanTreeSafe(artifactFoldersDir, budget, this.#now),
      scanTreeSafe(desktopLogsDir, budget, this.#now),
      scanTreeSafe(desktopUpdatesDir, budget, this.#now),
      scanTreeSafe(nativeLogsDir, budget, this.#now),
      scanTreeSafe(downloadsDir, budget, this.#now),
      scanTreeSafe(localModelsDir, budget, this.#now),
      scanTreeSafe(libraryArtifactsDir, budget, this.#now),
      scanTreeSafe(vaultMirrorDir, budget, this.#now),
      scanTreeSafe(localRecoveryDir, budget, this.#now),
      scanTreeSafe(postgresDataDir, budget, this.#now),
      scanTreeSafe(backupsDir, budget, this.#now),
      scanTreeSafe(this.#userWorkspaceDir, budget, this.#now),
      listCleanableFilesInDir(
        this.#options.userDataDir,
        desktopLogsDir,
        this.#platform,
        (name) => isHistoricalDesktopLog(name, todayYmd),
        budget,
        this.#now,
      ),
      listCleanableFilesInDir(
        lingerHomeDir,
        nativeLogsDir,
        this.#platform,
        isHistoricalNativeLog,
        budget,
        this.#now,
      ),
      this.#options.updateDownloads
        ? this.#options.updateDownloads
            .inspectStaleDownloads(budget)
            .catch(() => ({
              reclaimableBytes: 0,
              cleanableItems: 0,
              protectedItems: 0,
              truncated: false,
            }))
        : Promise.resolve<UpdaterStaleDownloadsInspection>({
            reclaimableBytes: 0,
            cleanableItems: 0,
            protectedItems: 0,
            truncated: false,
          }),
      fetchDaemonHistoryReclaimPreview(
        this.#options.requestDaemon,
        historyIdleDays,
      ),
    ]);

    // P0-1: artifact-files & artifact-folders hold locally opened/in-place
    // editable document copies and are NEVER blindly reclaimable.
    const openedCopiesBytes =
      artifactFilesScan.bytes + artifactFoldersScan.bytes;
    const logsAndUpdatesBytes =
      desktopLogsScan.bytes +
      desktopUpdatesScan.bytes +
      nativeLogsScan.bytes +
      downloadsScan.bytes;
    const logsAndUpdatesReclaimable =
      cleanableDesktopLogs.files.reduce((s, f) => s + f.size, 0) +
      cleanableNativeLogs.files.reduce((s, f) => s + f.size, 0) +
      staleUpdatesInspection.reclaimableBytes;

    const desktopEntries: DesktopStorageDirectoryEntry[] = [
      {
        key: "preview_caches",
        bucket: "logs_previews",
        source: "desktop",
        bytes: openedCopiesBytes,
        reclaimableBytes: 0,
        entryCount:
          artifactFilesScan.entryCount + artifactFoldersScan.entryCount,
        activeCount: 0,
        exists: artifactFilesScan.exists || artifactFoldersScan.exists,
        truncated: artifactFilesScan.truncated || artifactFoldersScan.truncated,
        path: artifactFilesDir,
        openFolderTarget: "previewCaches",
        protectedReason: "editable_local_copies",
      },
      {
        key: "logs_and_updates",
        bucket: "logs_previews",
        source: "desktop",
        bytes: logsAndUpdatesBytes,
        reclaimableBytes: logsAndUpdatesReclaimable,
        entryCount:
          desktopLogsScan.entryCount +
          desktopUpdatesScan.entryCount +
          nativeLogsScan.entryCount +
          downloadsScan.entryCount,
        activeCount:
          cleanableDesktopLogs.skippedActive +
          cleanableNativeLogs.skippedActive +
          staleUpdatesInspection.protectedItems,
        exists:
          desktopLogsScan.exists ||
          desktopUpdatesScan.exists ||
          nativeLogsScan.exists ||
          downloadsScan.exists,
        truncated:
          desktopLogsScan.truncated ||
          desktopUpdatesScan.truncated ||
          nativeLogsScan.truncated ||
          downloadsScan.truncated ||
          cleanableDesktopLogs.truncated ||
          cleanableNativeLogs.truncated ||
          staleUpdatesInspection.truncated,
        path: desktopLogsDir,
        openFolderTarget: "logs",
        cleanupCategory: "old_logs_and_updates",
      },
      {
        key: "local_models",
        bucket: "models",
        source: "desktop",
        bytes: localModelsScan.bytes,
        reclaimableBytes: 0,
        entryCount: localModelsScan.entryCount,
        activeCount: 0,
        exists: localModelsScan.exists,
        truncated: localModelsScan.truncated,
        path: localModelsDir,
        openFolderTarget: "localModels",
        protectedReason: "system_protected",
      },
      {
        key: "library_artifacts",
        bucket: "library",
        source: "desktop",
        bytes: libraryArtifactsScan.bytes,
        reclaimableBytes: 0,
        entryCount: libraryArtifactsScan.entryCount,
        activeCount: 0,
        exists: libraryArtifactsScan.exists,
        truncated: libraryArtifactsScan.truncated,
        path: libraryArtifactsDir,
        protectedReason: "system_protected",
      },
      {
        key: "vault_mirror",
        bucket: "library",
        source: "desktop",
        bytes: vaultMirrorScan.bytes,
        reclaimableBytes: 0,
        entryCount: vaultMirrorScan.entryCount,
        activeCount: 0,
        exists: vaultMirrorScan.exists,
        truncated: vaultMirrorScan.truncated,
        path: vaultMirrorDir,
        openFolderTarget: "vaultMirror",
        protectedReason: "system_protected",
      },
      {
        key: "local_recovery",
        bucket: "library",
        source: "desktop",
        bytes: localRecoveryScan.bytes,
        reclaimableBytes: 0,
        entryCount: localRecoveryScan.entryCount,
        activeCount: 0,
        exists: localRecoveryScan.exists,
        truncated: localRecoveryScan.truncated,
        path: localRecoveryDir,
        protectedReason: "system_protected",
      },
      {
        key: "database_data",
        bucket: "database_backups",
        source: "desktop",
        bytes: postgresDataScan.bytes,
        reclaimableBytes: 0,
        entryCount: postgresDataScan.entryCount,
        activeCount: 0,
        exists: postgresDataScan.exists,
        truncated: postgresDataScan.truncated,
        path: postgresDataDir,
        protectedReason: "system_protected",
      },
      {
        key: "backups",
        bucket: "database_backups",
        source: "desktop",
        bytes: backupsScan.bytes,
        reclaimableBytes: 0,
        entryCount: backupsScan.entryCount,
        activeCount: 0,
        exists: backupsScan.exists,
        truncated: backupsScan.truncated,
        path: backupsDir,
        openFolderTarget: "backups",
        protectedReason: "system_protected",
      },
      {
        key: "user_workspace",
        bucket: "workspace",
        source: "desktop",
        bytes: userWorkspaceScan.bytes,
        reclaimableBytes: 0,
        entryCount: userWorkspaceScan.entryCount,
        activeCount: 0,
        exists: userWorkspaceScan.exists,
        truncated: userWorkspaceScan.truncated,
        path: this.#userWorkspaceDir,
        openFolderTarget: "userWorkspace",
        protectedReason: "system_protected",
      },
    ];

    const entries = [...desktopEntries, ...daemon.entries];
    let libraryBytes = 0;
    let assistantsBytes = 0;
    let modelsBytes = 0;
    let databaseBackupsBytes = 0;
    let logsPreviewsBytes = 0;
    let userWorkspaceBytes = 0;
    let totalReclaimableBytes = 0;
    let truncated = budget.truncated || daemon.truncated;

    for (const entry of entries) {
      totalReclaimableBytes += entry.reclaimableBytes;
      if (entry.truncated) {
        truncated = true;
      }
      switch (entry.bucket) {
        case "library":
          libraryBytes += entry.bytes;
          break;
        case "assistants":
          assistantsBytes += entry.bytes;
          break;
        case "models":
          modelsBytes += entry.bytes;
          break;
        case "database_backups":
          databaseBackupsBytes += entry.bytes;
          break;
        case "logs_previews":
          logsPreviewsBytes += entry.bytes;
          break;
        case "workspace":
          userWorkspaceBytes += entry.bytes;
          break;
      }
    }

    const totalLingerBytes =
      libraryBytes +
      assistantsBytes +
      modelsBytes +
      databaseBackupsBytes +
      logsPreviewsBytes;

    return {
      scannedAtMs: this.#now(),
      instanceId,
      scanGeneration,
      cached: false,
      truncated,
      disk,
      totalLingerBytes,
      totalReclaimableBytes,
      daemonStatus: daemon.status,
      ...(daemon.error ? { daemonError: daemon.error } : {}),
      activeOperationsCount: daemon.activeOperationsCount,
      buckets: {
        libraryBytes,
        assistantsBytes,
        modelsBytes,
        databaseBackupsBytes,
        logsPreviewsBytes,
        reclaimableBytes: totalReclaimableBytes,
        userWorkspaceBytes,
      },
      entries,
      daemonContexts: daemon.contexts,
      ...(historyReclaim ? { historyReclaim } : {}),
    };
  }

  /**
   * P0-1 protection: `artifact-files/` and `artifact-folders/` may contain
   * unsynced in-place edits or user-added files created in external apps.
   * Storage Manager never blindly deletes them.
   */
  async #skipProtectedEditableCopies(): Promise<DesktopStorageCleanupItemReceipt> {
    const budget: ScanBudget = {
      remainingEntries: this.#maxScanEntries,
      deadlineMs: this.#now() + this.#scanTimeoutMs,
      truncated: false,
    };
    const [filesScan, foldersScan] = await Promise.all([
      scanTreeSafe(
        path.join(this.#options.userDataDir, "artifact-files"),
        budget,
        this.#now,
      ),
      scanTreeSafe(
        path.join(this.#options.userDataDir, "artifact-folders"),
        budget,
        this.#now,
      ),
    ]);
    const totalBytes = filesScan.bytes + foldersScan.bytes;
    const totalEntries = filesScan.entryCount + foldersScan.entryCount;
    return {
      category: "preview_caches",
      status: "skipped",
      beforeBytes: totalBytes,
      afterBytes: totalBytes,
      freedBytes: 0,
      cleanedItems: 0,
      skippedItems: totalEntries,
      skippedActiveItems: totalEntries,
      errors: [],
    };
  }

  async #cleanupOldLogsAndUpdates(
    lingerHomeDir: string,
  ): Promise<DesktopStorageCleanupItemReceipt> {
    const startNow = this.#now();
    const todayYmd = utcTodayYmd(startNow);
    const instanceRoot = this.#instanceRoot(lingerHomeDir);

    const logTargets: ReadonlyArray<{
      readonly baseDir: string;
      readonly dir: string;
      readonly matcher: (name: string) => boolean;
    }> = [
      {
        baseDir: this.#options.userDataDir,
        dir: path.join(this.#options.userDataDir, "logs"),
        matcher: (name) => isHistoricalDesktopLog(name, todayYmd),
      },
      {
        baseDir: lingerHomeDir,
        dir: path.join(instanceRoot, "native", "logs"),
        matcher: isHistoricalNativeLog,
      },
    ];

    const measureBudget = (): ScanBudget => ({
      remainingEntries: this.#maxScanEntries,
      deadlineMs: this.#now() + this.#scanTimeoutMs,
      truncated: false,
    });
    const updatesDir = path.join(this.#options.userDataDir, "updates");

    let beforeBytes = 0;
    let afterBytes = 0;
    let confirmedFreedBytes = 0;
    let cleanedItems = 0;
    let skippedItems = 0;
    let skippedActiveItems = 0;
    const errors: string[] = [];

    for (const target of logTargets) {
      const before = await scanTreeSafe(target.dir, measureBudget(), this.#now);
      beforeBytes += before.bytes;
      if (!before.exists) continue;

      const listed = await listCleanableFilesInDir(
        target.baseDir,
        target.dir,
        this.#platform,
        target.matcher,
      );
      skippedActiveItems += listed.skippedActive;
      skippedItems += listed.skippedActive;

      for (const item of listed.files) {
        try {
          const info = await fs.lstat(item.filePath);
          if (info.isSymbolicLink() || !info.isFile()) {
            skippedItems += 1;
            continue;
          }
          const size = info.size;
          await fs.unlink(item.filePath);
          cleanedItems += 1;
          confirmedFreedBytes += size;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            skippedItems += 1;
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }
      }

      const after = await scanTreeSafe(target.dir, measureBudget(), this.#now);
      afterBytes += after.bytes;
    }

    // P1-1: Delegate `<userData>/updates` cleanup strictly to UpdaterModule so
    // pending Windows setup `.exe`, staged app bundles, and active downloads
    // remain 100% protected. Never guess-delete `<lingerHome>/downloads`.
    const updatesBefore = await scanTreeSafe(
      updatesDir,
      measureBudget(),
      this.#now,
    );
    beforeBytes += updatesBefore.bytes;
    if (this.#options.updateDownloads) {
      try {
        const pruneRes =
          await this.#options.updateDownloads.pruneStaleDownloads();
        confirmedFreedBytes += pruneRes.freedBytes;
        cleanedItems += pruneRes.cleanedItems;
        skippedActiveItems += pruneRes.skippedActiveItems;
        skippedItems += pruneRes.skippedActiveItems;
        errors.push(...pruneRes.errors);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    } else if (updatesBefore.entryCount > 0) {
      // Fail-closed when no updater ownership adapter is wired.
      skippedActiveItems += updatesBefore.entryCount;
      skippedItems += updatesBefore.entryCount;
    }
    const updatesAfter = await scanTreeSafe(
      updatesDir,
      measureBudget(),
      this.#now,
    );
    afterBytes += updatesAfter.bytes;

    const status = classifyReceiptStatus({
      cleanedItems,
      freedBytes: confirmedFreedBytes,
      skippedItems,
      skippedActiveItems,
      errors,
    });

    return {
      category: "old_logs_and_updates",
      status,
      beforeBytes,
      afterBytes,
      freedBytes: confirmedFreedBytes,
      cleanedItems,
      skippedItems,
      skippedActiveItems,
      errors,
    };
  }

  async #cleanupDaemonCategories(
    categories: readonly StorageCleanupCategory[],
  ): Promise<{
    readonly receipts: readonly DesktopStorageCleanupItemReceipt[];
    readonly errors: readonly string[];
    readonly offlineSkippedCategories: readonly StorageCleanupCategory[];
    readonly outcomeUnknownCategories: readonly StorageCleanupCategory[];
    readonly outdatedCategories: readonly StorageCleanupCategory[];
    readonly incomplete: boolean;
  }> {
    if (!this.#options.requestDaemon) {
      const reason = "Local Computer Daemon is offline; daemon cleanup skipped";
      return {
        receipts: categories.map((category) => ({
          category,
          status: "skipped" as const,
          beforeBytes: 0,
          afterBytes: 0,
          freedBytes: 0,
          cleanedItems: 0,
          skippedItems: 0,
          skippedActiveItems: 0,
          errors: [],
        })),
        errors: [reason],
        offlineSkippedCategories: categories,
        outcomeUnknownCategories: [],
        outdatedCategories: [],
        incomplete: false,
      };
    }

    try {
      const response = await this.#options.requestDaemon(
        "POST",
        "/v1/storage/cleanup",
        { categories },
      );

      if (response.status >= 400 && response.status < 500) {
        const errInfo = extractDaemonErrorInfo(response.body, response.status);
        // P0-1: Older Daemons reject `stale_tool_caches_v2` with HTTP 400
        // `invalid_category`. NEVER fall back to legacy
        // `stale_worktrees_and_caches`; skip `stale_tool_caches_v2` as outdated
        // and still execute any other selected categories safely.
        if (
          response.status === 400 &&
          errInfo.code === "invalid_category" &&
          categories.includes("stale_tool_caches_v2")
        ) {
          const outdatedReceipt: DesktopStorageCleanupItemReceipt = {
            category: "stale_tool_caches_v2",
            status: "skipped",
            beforeBytes: 0,
            afterBytes: 0,
            freedBytes: 0,
            cleanedItems: 0,
            skippedItems: 1,
            skippedActiveItems: 0,
            errors: [],
          };
          const remaining = categories.filter(
            (cat) => cat !== "stale_tool_caches_v2",
          );
          if (remaining.length === 0) {
            return {
              receipts: [outdatedReceipt],
              errors: [],
              offlineSkippedCategories: [],
              outcomeUnknownCategories: [],
              outdatedCategories: ["stale_tool_caches_v2"],
              incomplete: false,
            };
          }
          const rest = await this.#cleanupDaemonCategories(remaining);
          return {
            receipts: [...rest.receipts, outdatedReceipt],
            errors: rest.errors,
            offlineSkippedCategories: rest.offlineSkippedCategories,
            outcomeUnknownCategories: rest.outcomeUnknownCategories,
            outdatedCategories: [
              ...rest.outdatedCategories,
              "stale_tool_caches_v2",
            ],
            incomplete: rest.incomplete,
          };
        }
        return {
          receipts: categories.map((category) => ({
            category,
            status: "failed" as const,
            beforeBytes: 0,
            afterBytes: 0,
            freedBytes: 0,
            cleanedItems: 0,
            skippedItems: 0,
            skippedActiveItems: 0,
            errors: [errInfo.safeMessage],
          })),
          errors: [errInfo.safeMessage],
          offlineSkippedCategories: [],
          outcomeUnknownCategories: [],
          outdatedCategories: [],
          incomplete: false,
        };
      }

      if (
        response.status < 200 ||
        response.status >= 300 ||
        !response.body ||
        typeof response.body !== "object"
      ) {
        // 5xx or malformed response after request submission: side effects on
        // disk are indeterminate, so report outcome_unknown (never skipped!)
        // using ONLY safe HTTP status + request_id (P2-2).
        const errInfo = extractDaemonErrorInfo(response.body, response.status);
        return {
          receipts: categories.map((category) => ({
            category,
            status: "outcome_unknown" as const,
            beforeBytes: 0,
            afterBytes: 0,
            freedBytes: 0,
            cleanedItems: 0,
            skippedItems: 0,
            skippedActiveItems: 0,
            errors: [errInfo.safeMessage],
          })),
          errors: [errInfo.safeMessage],
          offlineSkippedCategories: [],
          outcomeUnknownCategories: categories,
          outdatedCategories: [],
          incomplete: false,
        };
      }

      const raw = response.body as RawDaemonCleanupResult;
      const receipts: DesktopStorageCleanupItemReceipt[] = [];
      const returnedCategories = new Set<StorageCleanupCategory>();
      for (const item of Array.isArray(raw.results) ? raw.results : []) {
        const rawCat = asString(item?.category);
        if (!isAllowlistedStorageCleanupCategory(rawCat)) continue;
        returnedCategories.add(rawCat);
        const itemErrors = Array.isArray(item.errors)
          ? item.errors.filter(
              (e: unknown): e is string => typeof e === "string",
            )
          : [];
        const freedBytes = asNonNegInt(item.freed_bytes);
        const cleanedItems = asNonNegInt(item.cleaned_items);
        const skippedItems = asNonNegInt(item.skipped_items);
        const skippedActiveItems = asNonNegInt(item.skipped_active_items);
        receipts.push({
          category: rawCat,
          status: parseDaemonReceiptStatus(item.status, {
            cleanedItems,
            freedBytes,
            skippedItems,
            skippedActiveItems,
            errors: itemErrors,
          }),
          beforeBytes: asNonNegInt(item.before_bytes),
          afterBytes: asNonNegInt(item.after_bytes),
          freedBytes,
          cleanedItems,
          skippedItems,
          skippedActiveItems,
          errors: itemErrors,
        });
      }

      const outcomeUnknownCategories: StorageCleanupCategory[] = [];
      const errors = Array.isArray(raw.errors)
        ? raw.errors.filter((e: unknown): e is string => typeof e === "string")
        : [];
      for (const requested of categories) {
        if (!returnedCategories.has(requested)) {
          outcomeUnknownCategories.push(requested);
          const msg = `Daemon response omitted cleanup status for ${requested}`;
          errors.push(msg);
          receipts.push({
            category: requested,
            status: "outcome_unknown",
            beforeBytes: 0,
            afterBytes: 0,
            freedBytes: 0,
            cleanedItems: 0,
            skippedItems: 0,
            skippedActiveItems: 0,
            errors: [msg],
          });
        }
      }

      return {
        receipts,
        errors,
        offlineSkippedCategories: [],
        outcomeUnknownCategories,
        outdatedCategories: [],
        incomplete: raw.incomplete === true,
      };
    } catch (err) {
      const kind = classifyDaemonRequestError(err);
      const message =
        err instanceof Error
          ? err.message
          : "Local Computer Daemon request failed";
      if (kind === "offline") {
        return {
          receipts: categories.map((category) => ({
            category,
            status: "skipped" as const,
            beforeBytes: 0,
            afterBytes: 0,
            freedBytes: 0,
            cleanedItems: 0,
            skippedItems: 0,
            skippedActiveItems: 0,
            errors: [],
          })),
          errors: [message],
          offlineSkippedCategories: categories,
          outcomeUnknownCategories: [],
          outdatedCategories: [],
          incomplete: false,
        };
      }
      // Timeout, abort, reset, or mid-flight drop: cleanup may still have run.
      return {
        receipts: categories.map((category) => ({
          category,
          status: "outcome_unknown" as const,
          beforeBytes: 0,
          afterBytes: 0,
          freedBytes: 0,
          cleanedItems: 0,
          skippedItems: 0,
          skippedActiveItems: 0,
          errors: [message],
        })),
        errors: [message],
        offlineSkippedCategories: [],
        outcomeUnknownCategories: categories,
        outdatedCategories: [],
        incomplete: false,
      };
    }
  }
}
