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
} from "../shared/storage-manager-api.js";
import type { DaemonControlRequester } from "./local-vaults.js";
import { LOCAL_INSTANCE } from "./modules.js";

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_SCAN_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_DEPTH = 16;
const DEFAULT_MAX_ENTRIES = 200_000;

const DESKTOP_CATEGORIES = new Set<StorageCleanupCategory>([
  "preview_caches",
  "old_logs_and_updates",
]);
const DAEMON_CATEGORIES = new Set<StorageCleanupCategory>([
  "runtime_homes_idle",
  "operation_tmp_stale",
  "stale_worktrees_and_caches",
]);

const DESKTOP_LOG_RE = /^desktop-(\d{8})(?:\.([1-9]\d*))?\.log$/;
const ROTATED_ARCHIVE_LOG_RE = /\.(?:log\.\d+|log\.gz|log\.old|gz|old)$/i;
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
const INSTALLER_CACHE_EXTENSIONS = [
  ".dmg",
  ".zip",
  ".pkg",
  ".exe",
  ".msi",
  ".appimage",
  ".tar.gz",
  ".tar.xz",
  ".sha256",
  ".blockmap",
] as const;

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
  readonly state_directory?: unknown;
  readonly total_bytes?: unknown;
  readonly reclaimable_bytes?: unknown;
  readonly active_operations_count?: unknown;
  readonly categories?: readonly RawDaemonDirectoryStat[];
  readonly contexts?: readonly RawDaemonContextItem[];
}

interface RawDaemonCleanupCategoryResult {
  readonly category?: unknown;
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
  readonly cleaned_items?: unknown;
  readonly skipped_items?: unknown;
  readonly skipped_active_items?: unknown;
  readonly errors?: readonly unknown[];
  readonly results?: readonly RawDaemonCleanupCategoryResult[];
}

interface TreeScanResult {
  readonly bytes: number;
  readonly entryCount: number;
  readonly exists: boolean;
  readonly truncated: boolean;
  readonly isSymlink: boolean;
}

export interface StorageManagerBridgeOptions {
  readonly requestDaemon?: DaemonControlRequester;
  readonly userDataDir: string;
  readonly homeDir: string;
  readonly lingerHomeDir: string;
  readonly instanceName?: string;
  readonly userWorkspaceDir?: string;
  readonly resolveDaemonStateDir?: () => string | undefined;
  readonly openPath: (directoryPath: string) => Promise<string>;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly cacheTtlMs?: number;
  readonly scanTimeoutMs?: number;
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

async function scanTreeSafe(
  root: string,
  deadlineMs: number,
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
  let visited = 0;
  const stack: Array<{ dir: string; depth: number }> = [
    { dir: root, depth: 0 },
  ];

  while (stack.length > 0) {
    if (now() > deadlineMs) {
      truncated = true;
      break;
    }
    const current = stack.pop();
    if (!current) break;

    let names: string[];
    try {
      names = await fs.readdir(current.dir);
    } catch {
      continue;
    }

    for (const name of names) {
      if (now() > deadlineMs) {
        truncated = true;
        break;
      }
      visited += 1;
      if (visited > DEFAULT_MAX_ENTRIES) {
        truncated = true;
        break;
      }
      const childPath = path.join(current.dir, name);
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
          truncated = true;
        }
      } else if (info.isFile()) {
        bytes += info.size;
        entryCount += 1;
      }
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

async function removeSubtreeNoFollow(targetPath: string): Promise<void> {
  let info;
  try {
    info = await fs.lstat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw err;
  }
  if (info.isSymbolicLink()) {
    return;
  }
  if (!info.isDirectory()) {
    await fs.unlink(targetPath);
    return;
  }
  const names = await fs.readdir(targetPath);
  let preservedSymlink = false;
  for (const name of names) {
    const child = path.join(targetPath, name);
    let childInfo;
    try {
      childInfo = await fs.lstat(child);
    } catch {
      continue;
    }
    if (childInfo.isSymbolicLink()) {
      preservedSymlink = true;
      continue;
    }
    if (childInfo.isDirectory()) {
      await removeSubtreeNoFollow(child);
    } else {
      await fs.unlink(child);
    }
  }
  if (!preservedSymlink) {
    try {
      await fs.rmdir(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }
  }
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

function isHistoricalNativeLog(name: string): boolean {
  const lower = name.toLowerCase();
  if (ACTIVE_NATIVE_LOG_NAMES.has(lower)) return false;
  if (ROTATED_ARCHIVE_LOG_RE.test(name)) return true;
  if (DATED_NATIVE_LOG_RE.test(name)) return true;
  return false;
}

function isCleanableUpdateArtifact(name: string): boolean {
  const lower = name.toLowerCase();
  if (
    lower === "current.json" ||
    lower === "state.json" ||
    lower.endsWith(".part") ||
    lower.endsWith(".tmp") ||
    lower.endsWith(".downloading") ||
    lower.endsWith(".lock") ||
    lower.startsWith("pending") ||
    lower.startsWith("staged")
  ) {
    return false;
  }
  return INSTALLER_CACHE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

async function listCleanableFilesInDir(
  baseDir: string,
  targetDir: string,
  platform: NodeJS.Platform,
  matcher: (name: string) => boolean,
): Promise<{
  readonly files: Array<{ readonly filePath: string; readonly size: number }>;
  readonly skippedActive: number;
}> {
  const verified = await verifyContainedRealDirectory(
    baseDir,
    targetDir,
    platform,
  );
  if (!verified.ok) {
    return { files: [], skippedActive: 0 };
  }
  let names: string[];
  try {
    names = await fs.readdir(verified.realTarget);
  } catch {
    return { files: [], skippedActive: 0 };
  }
  const files: Array<{ readonly filePath: string; readonly size: number }> = [];
  let skippedActive = 0;
  for (const name of names) {
    const childPath = path.join(verified.realTarget, name);
    let info;
    try {
      info = await fs.lstat(childPath);
    } catch {
      continue;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      continue;
    }
    if (matcher(name)) {
      files.push({ filePath: childPath, size: info.size });
    } else {
      skippedActive += 1;
    }
  }
  return { files, skippedActive };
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
    case "worktrees":
    case "computer_tools":
      return "stale_worktrees_and_caches";
    default:
      return undefined;
  }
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
 * coalescing, symlink-safe scanning, and strictly allowlisted cleanup.
 */
export class StorageManagerBridge {
  readonly #options: StorageManagerBridgeOptions;
  readonly #platform: NodeJS.Platform;
  readonly #instanceName: string;
  readonly #userWorkspaceDir: string;
  readonly #now: () => number;
  readonly #cacheTtlMs: number;
  readonly #scanTimeoutMs: number;

  #cachedSummary: DesktopStorageSummary | undefined;
  #cachedAtMs = 0;
  #generation = 0;
  #inFlight: Promise<DesktopStorageSummary> | undefined;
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
  }

  async getSummary(
    request?: DesktopStorageGetSummaryRequest,
  ): Promise<DesktopStorageSummary> {
    const forceRefresh = request?.forceRefresh === true;
    const currentNow = this.#now();

    if (
      !forceRefresh &&
      this.#cachedSummary &&
      currentNow - this.#cachedAtMs < this.#cacheTtlMs
    ) {
      return {
        ...this.#cachedSummary,
        cached: true,
      };
    }

    if (!forceRefresh && this.#inFlight) {
      const result = await this.#inFlight;
      return {
        ...result,
        cached: true,
      };
    }

    const startGeneration = this.#generation;
    const scanPromise = this.#scanFresh(forceRefresh);
    if (!forceRefresh) {
      this.#inFlight = scanPromise;
    }

    try {
      const summary = await scanPromise;
      if (this.#generation === startGeneration) {
        this.#cachedSummary = summary;
        this.#cachedAtMs = this.#now();
      }
      return summary;
    } finally {
      if (this.#inFlight === scanPromise) {
        this.#inFlight = undefined;
      }
    }
  }

  async cleanup(
    request: DesktopStorageCleanupRequest,
  ): Promise<DesktopStorageCleanupResult> {
    if (
      !request ||
      !Array.isArray(request.categories) ||
      request.categories.length === 0
    ) {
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
      const beforeSummary = await this.#scanFresh(true);
      const desktopCategories = deduped.filter((c) =>
        DESKTOP_CATEGORIES.has(c),
      );
      const daemonCategories = deduped.filter((c) => DAEMON_CATEGORIES.has(c));

      const receipts: DesktopStorageCleanupItemReceipt[] = [];
      const errors: string[] = [];
      const daemonOfflineSkippedCategories: StorageCleanupCategory[] = [];

      for (const category of desktopCategories) {
        const receipt =
          category === "preview_caches"
            ? await this.#cleanupPreviewCaches()
            : await this.#cleanupOldLogsAndUpdates();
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
      }

      this.#generation += 1;
      this.#cachedSummary = undefined;
      this.#inFlight = undefined;

      const afterSummary = await this.#scanFresh(true);
      this.#cachedSummary = afterSummary;
      this.#cachedAtMs = this.#now();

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
      const freedBytes = Math.max(
        0,
        beforeSummary.totalLingerBytes - afterSummary.totalLingerBytes,
      );

      return {
        beforeBytes: beforeSummary.totalLingerBytes,
        afterBytes: afterSummary.totalLingerBytes,
        freedBytes,
        cleanedItems,
        skippedItems,
        skippedActiveItems,
        errors,
        items: receipts,
        daemonOfflineSkippedCategories,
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

    const resolved = this.#resolveFolderTarget(request.target);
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

  #instanceRoot(): string {
    return path.join(
      this.#options.lingerHomeDir,
      "instances",
      this.#instanceName,
    );
  }

  #resolveFolderTarget(target: AllowedStorageFolderTarget): string | undefined {
    const instanceRoot = this.#instanceRoot();
    switch (target) {
      case "userWorkspace":
        return this.#userWorkspaceDir;
      case "localModels":
        return path.join(this.#options.lingerHomeDir, "runtime", "localmodels");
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

  async #readDiskSpace(): Promise<DesktopStorageDiskSpace> {
    const candidates = [
      this.#options.lingerHomeDir,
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
    readonly activeOperationsCount: number;
    readonly entries: readonly DesktopStorageDirectoryEntry[];
    readonly contexts: readonly DesktopStorageContextItem[];
  }> {
    if (!this.#options.requestDaemon) {
      return {
        status: "offline",
        error: "Local Computer Daemon control socket is unavailable",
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
        entries.push({
          key: key === "local_models" ? "daemon_local_models" : key,
          bucket: daemonCategoryBucket(key),
          source: "daemon",
          bytes: asNonNegInt(item.bytes),
          reclaimableBytes: asNonNegInt(item.reclaimable_bytes),
          entryCount: asNonNegInt(item.entry_count),
          activeCount: asNonNegInt(item.active_count),
          exists: item.exists === true,
          truncated: item.truncated === true,
          path: asString(item.path),
          ...(cleanupCategory ? { cleanupCategory } : {}),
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
        activeOperationsCount: asNonNegInt(raw.active_operations_count),
        entries,
        contexts,
      };
    } catch (err) {
      return {
        status: "offline",
        error: err instanceof Error ? err.message : String(err),
        activeOperationsCount: 0,
        entries: [],
        contexts: [],
      };
    }
  }

  async #scanFresh(forceRefresh: boolean): Promise<DesktopStorageSummary> {
    this.#options.onScanExecuted?.();
    const startNow = this.#now();
    const deadlineMs = startNow + this.#scanTimeoutMs;
    const todayYmd = utcTodayYmd(startNow);
    const instanceRoot = this.#instanceRoot();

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
    const downloadsDir = path.join(this.#options.lingerHomeDir, "downloads");
    const localModelsDir = path.join(
      this.#options.lingerHomeDir,
      "runtime",
      "localmodels",
    );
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
      cleanableUpdates,
      cleanableDownloads,
    ] = await Promise.all([
      this.#readDiskSpace(),
      this.#fetchDaemonSummary(forceRefresh),
      scanTreeSafe(artifactFilesDir, deadlineMs, this.#now),
      scanTreeSafe(artifactFoldersDir, deadlineMs, this.#now),
      scanTreeSafe(desktopLogsDir, deadlineMs, this.#now),
      scanTreeSafe(desktopUpdatesDir, deadlineMs, this.#now),
      scanTreeSafe(nativeLogsDir, deadlineMs, this.#now),
      scanTreeSafe(downloadsDir, deadlineMs, this.#now),
      scanTreeSafe(localModelsDir, deadlineMs, this.#now),
      scanTreeSafe(libraryArtifactsDir, deadlineMs, this.#now),
      scanTreeSafe(vaultMirrorDir, deadlineMs, this.#now),
      scanTreeSafe(localRecoveryDir, deadlineMs, this.#now),
      scanTreeSafe(postgresDataDir, deadlineMs, this.#now),
      scanTreeSafe(backupsDir, deadlineMs, this.#now),
      scanTreeSafe(this.#userWorkspaceDir, deadlineMs, this.#now),
      listCleanableFilesInDir(
        this.#options.userDataDir,
        desktopLogsDir,
        this.#platform,
        (name) => isHistoricalDesktopLog(name, todayYmd),
      ),
      listCleanableFilesInDir(
        this.#options.lingerHomeDir,
        nativeLogsDir,
        this.#platform,
        isHistoricalNativeLog,
      ),
      listCleanableFilesInDir(
        this.#options.userDataDir,
        desktopUpdatesDir,
        this.#platform,
        isCleanableUpdateArtifact,
      ),
      listCleanableFilesInDir(
        this.#options.lingerHomeDir,
        downloadsDir,
        this.#platform,
        isCleanableUpdateArtifact,
      ),
    ]);

    const previewBytes = artifactFilesScan.bytes + artifactFoldersScan.bytes;
    const logsAndUpdatesBytes =
      desktopLogsScan.bytes +
      desktopUpdatesScan.bytes +
      nativeLogsScan.bytes +
      downloadsScan.bytes;
    const logsAndUpdatesReclaimable =
      cleanableDesktopLogs.files.reduce((s, f) => s + f.size, 0) +
      cleanableNativeLogs.files.reduce((s, f) => s + f.size, 0) +
      cleanableUpdates.files.reduce((s, f) => s + f.size, 0) +
      cleanableDownloads.files.reduce((s, f) => s + f.size, 0);

    const desktopEntries: DesktopStorageDirectoryEntry[] = [
      {
        key: "preview_caches",
        bucket: "logs_previews",
        source: "desktop",
        bytes: previewBytes,
        reclaimableBytes: previewBytes,
        entryCount:
          artifactFilesScan.entryCount + artifactFoldersScan.entryCount,
        activeCount: 0,
        exists: artifactFilesScan.exists || artifactFoldersScan.exists,
        truncated: artifactFilesScan.truncated || artifactFoldersScan.truncated,
        path: artifactFilesDir,
        openFolderTarget: "previewCaches",
        cleanupCategory: "preview_caches",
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
          cleanableNativeLogs.skippedActive,
        exists:
          desktopLogsScan.exists ||
          desktopUpdatesScan.exists ||
          nativeLogsScan.exists ||
          downloadsScan.exists,
        truncated:
          desktopLogsScan.truncated ||
          desktopUpdatesScan.truncated ||
          nativeLogsScan.truncated ||
          downloadsScan.truncated,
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

    for (const entry of entries) {
      totalReclaimableBytes += entry.reclaimableBytes;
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
      cached: false,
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
    };
  }

  async #cleanupPreviewCaches(): Promise<DesktopStorageCleanupItemReceipt> {
    const deadlineMs = this.#now() + this.#scanTimeoutMs;
    const dirs = [
      path.join(this.#options.userDataDir, "artifact-files"),
      path.join(this.#options.userDataDir, "artifact-folders"),
    ];

    let beforeBytes = 0;
    let afterBytes = 0;
    let cleanedItems = 0;
    let skippedItems = 0;
    const errors: string[] = [];

    for (const dir of dirs) {
      const before = await scanTreeSafe(dir, deadlineMs, this.#now);
      beforeBytes += before.bytes;
      if (!before.exists) continue;

      const verified = await verifyContainedRealDirectory(
        this.#options.userDataDir,
        dir,
        this.#platform,
      );
      if (!verified.ok) {
        if (!verified.missing) {
          skippedItems += 1;
          errors.push(
            `Skipped unsafe preview cache directory: ${path.basename(dir)}`,
          );
        }
        afterBytes += before.bytes;
        continue;
      }

      let names: string[];
      try {
        names = await fs.readdir(verified.realTarget);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
        afterBytes += before.bytes;
        continue;
      }

      for (const name of names) {
        const child = path.join(verified.realTarget, name);
        let childInfo;
        try {
          childInfo = await fs.lstat(child);
        } catch {
          continue;
        }
        if (childInfo.isSymbolicLink()) {
          skippedItems += 1;
          continue;
        }
        try {
          await removeSubtreeNoFollow(child);
          cleanedItems += 1;
        } catch (err) {
          skippedItems += 1;
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }

      const after = await scanTreeSafe(dir, deadlineMs, this.#now);
      afterBytes += after.bytes;
    }

    return {
      category: "preview_caches",
      beforeBytes,
      afterBytes,
      freedBytes: Math.max(0, beforeBytes - afterBytes),
      cleanedItems,
      skippedItems,
      skippedActiveItems: 0,
      errors,
    };
  }

  async #cleanupOldLogsAndUpdates(): Promise<DesktopStorageCleanupItemReceipt> {
    const startNow = this.#now();
    const deadlineMs = startNow + this.#scanTimeoutMs;
    const todayYmd = utcTodayYmd(startNow);
    const instanceRoot = this.#instanceRoot();

    const targets: ReadonlyArray<{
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
        baseDir: this.#options.lingerHomeDir,
        dir: path.join(instanceRoot, "native", "logs"),
        matcher: isHistoricalNativeLog,
      },
      {
        baseDir: this.#options.userDataDir,
        dir: path.join(this.#options.userDataDir, "updates"),
        matcher: isCleanableUpdateArtifact,
      },
      {
        baseDir: this.#options.lingerHomeDir,
        dir: path.join(this.#options.lingerHomeDir, "downloads"),
        matcher: isCleanableUpdateArtifact,
      },
    ];

    let beforeBytes = 0;
    let afterBytes = 0;
    let cleanedItems = 0;
    let skippedItems = 0;
    let skippedActiveItems = 0;
    const errors: string[] = [];

    for (const target of targets) {
      const before = await scanTreeSafe(target.dir, deadlineMs, this.#now);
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
          await fs.unlink(item.filePath);
          cleanedItems += 1;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            skippedItems += 1;
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }
      }

      const after = await scanTreeSafe(target.dir, deadlineMs, this.#now);
      afterBytes += after.bytes;
    }

    return {
      category: "old_logs_and_updates",
      beforeBytes,
      afterBytes,
      freedBytes: Math.max(0, beforeBytes - afterBytes),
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
  }> {
    if (!this.#options.requestDaemon) {
      return {
        receipts: [],
        errors: ["Local Computer Daemon is offline; daemon cleanup skipped"],
        offlineSkippedCategories: categories,
      };
    }
    try {
      const response = await this.#options.requestDaemon(
        "POST",
        "/v1/storage/cleanup",
        { categories },
      );
      if (
        response.status < 200 ||
        response.status >= 300 ||
        !response.body ||
        typeof response.body !== "object"
      ) {
        return {
          receipts: [],
          errors: [
            `Local Computer Daemon cleanup failed with HTTP ${response.status}`,
          ],
          offlineSkippedCategories: categories,
        };
      }
      const raw = response.body as RawDaemonCleanupResult;
      const receipts: DesktopStorageCleanupItemReceipt[] = [];
      for (const item of Array.isArray(raw.results) ? raw.results : []) {
        const rawCat = asString(item?.category);
        if (!isAllowlistedStorageCleanupCategory(rawCat)) continue;
        receipts.push({
          category: rawCat,
          beforeBytes: asNonNegInt(item.before_bytes),
          afterBytes: asNonNegInt(item.after_bytes),
          freedBytes: asNonNegInt(item.freed_bytes),
          cleanedItems: asNonNegInt(item.cleaned_items),
          skippedItems: asNonNegInt(item.skipped_items),
          skippedActiveItems: asNonNegInt(item.skipped_active_items),
          errors: Array.isArray(item.errors)
            ? item.errors.filter(
                (e: unknown): e is string => typeof e === "string",
              )
            : [],
        });
      }
      const errors = Array.isArray(raw.errors)
        ? raw.errors.filter((e: unknown): e is string => typeof e === "string")
        : [];
      return { receipts, errors, offlineSkippedCategories: [] };
    } catch (err) {
      return {
        receipts: [],
        errors: [
          err instanceof Error
            ? err.message
            : "Local Computer Daemon is unreachable",
        ],
        offlineSkippedCategories: categories,
      };
    }
  }
}
