import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";

import type { BundleModuleId } from "@linger/local-installation/release-descriptor";

import { isValidPreOpenRegularFileIdentity } from "./companion/workspace-path-guard.js";
import {
  matchesEntryIdentity,
  openPinnedConfinedDirectory,
  openRegularFileInPinnedDir,
  readEntryIdentity,
  writeFileAtomicInPinnedDir,
  type PinnedConfinedDirectory,
} from "./confined-dirfd-fs.js";
import { readBoundedRegularFile } from "./diagnostics-fs.js";
import { redactServiceLogText } from "./v2-service-logs.js";

export const ROLLBACK_HISTORY_FILENAME = "rollback-history.jsonl";
export const MAX_ROLLBACK_HISTORY_ENTRIES = 50;
const MAX_ALLOWED_HISTORY_ENTRIES = 500;
const MAX_ROLLBACK_HISTORY_BYTES = 2 * 1024 * 1024;
const VALID_STAGES = new Set(["migrate", "healthcheck", "crash-watchdog"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const appendQueues = new Map<string, Promise<void>>();

export interface RollbackHistoryEntry {
  readonly timestamp: string;
  readonly failedVersion: string;
  readonly restoredVersion: string;
  readonly stage: "migrate" | "healthcheck" | "crash-watchdog";
  readonly changedModules: readonly BundleModuleId[];
  readonly failedServices: readonly string[];
  readonly reason: string;
  readonly serviceLogTails?: Readonly<Record<string, string>>;
  readonly rollbackSafe: boolean;
  readonly dbBackupFile?: string;
  readonly dbRestored: boolean;
  readonly manualRecoveryRequired: boolean;
  readonly denylisted: boolean;
}

export function rollbackHistoryPath(home: string): string {
  return path.join(path.resolve(home), "state", ROLLBACK_HISTORY_FILENAME);
}

function parseRollbackHistoryJsonl(
  raw: string,
  limit: number,
): RollbackHistoryEntry[] {
  const parsed: RollbackHistoryEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const item = JSON.parse(trimmed) as Partial<RollbackHistoryEntry>;
      if (
        item &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        typeof item.timestamp === "string" &&
        typeof item.failedVersion === "string" &&
        typeof item.restoredVersion === "string" &&
        typeof item.stage === "string" &&
        VALID_STAGES.has(item.stage) &&
        typeof item.reason === "string"
      ) {
        parsed.push(item as RollbackHistoryEntry);
      }
    } catch {
      // Ignore malformed/truncated JSONL lines so diagnostics never fail.
    }
  }
  const boundedLimit = Math.floor(limit);
  return parsed.slice(-boundedLimit);
}

async function ensureNonSymlinkHomeDir(resolvedHome: string): Promise<void> {
  const homeErr =
    "Rollback history home directory is a symlink or not a regular folder";
  const missing: string[] = [];
  let cursor = resolvedHome;
  for (;;) {
    const info = await lstat(cursor, { bigint: true }).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    });
    if (info) {
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error(homeErr);
      }
      break;
    }
    missing.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) throw new Error(homeErr);
    cursor = parent;
  }
  for (let i = missing.length - 1; i >= 0; i -= 1) {
    const step = missing[i]!;
    await mkdir(step, { mode: 0o700 }).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    });
    const created = await lstat(step, { bigint: true });
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new Error(homeErr);
    }
  }
}

async function readExistingHistoryInPinnedDir(
  stateDir: PinnedConfinedDirectory,
  limit: number,
): Promise<RollbackHistoryEntry[]> {
  const opened = await openRegularFileInPinnedDir(
    stateDir,
    ROLLBACK_HISTORY_FILENAME,
    MAX_ROLLBACK_HISTORY_BYTES,
  );
  if (!opened.ok) {
    if (opened.reason === "not_found") return [];
    if (opened.reason === "hardlinked") {
      throw new Error("Rollback history file is hardlinked or invalid");
    }
    if (opened.reason === "too_large") {
      throw new Error("Rollback history file exceeds maximum allowed size");
    }
    throw new Error("Rollback history file is a symlink or not a regular file");
  }
  try {
    const size = Number(opened.stat.size);
    if (size <= 0) return [];
    const buf = Buffer.alloc(size);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await opened.handle.read(
        buf,
        offset,
        buf.length - offset,
        offset,
      );
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return parseRollbackHistoryJsonl(
      buf.subarray(0, offset).toString("utf8"),
      limit,
    );
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

/**
 * Reads persisted V2 rollback records from `<home>/state/rollback-history.jsonl`.
 * Returns at most the latest `limit` valid entries (empty array if absent).
 */
export async function readRollbackHistory(
  home: string,
  limit = MAX_ROLLBACK_HISTORY_ENTRIES,
): Promise<RollbackHistoryEntry[]> {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const resolvedHome = path.resolve(home);
  const homeInfo = await lstat(resolvedHome, { bigint: true }).catch(
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    },
  );
  if (!homeInfo) return [];
  if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) {
    throw new Error(
      "Rollback history home directory is a symlink or not a regular folder",
    );
  }
  const filePath = rollbackHistoryPath(resolvedHome);
  const stateDir = path.dirname(filePath);
  const dirInfo = await lstat(stateDir, { bigint: true }).catch(
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    },
  );
  if (!dirInfo) return [];
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error("Rollback history state directory is not a regular folder");
  }
  const fileInfo = await lstat(filePath, { bigint: true }).catch(
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    },
  );
  if (!fileInfo) return [];
  if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
    throw new Error("Rollback history file is a symlink or not a regular file");
  }
  if (!isValidPreOpenRegularFileIdentity(fileInfo)) {
    throw new Error("Rollback history file is hardlinked or invalid");
  }
  if (fileInfo.size > BigInt(MAX_ROLLBACK_HISTORY_BYTES)) {
    throw new Error("Rollback history file exceeds maximum allowed size");
  }
  if (fileInfo.size === 0n) return [];

  const raw = await readBoundedRegularFile(
    filePath,
    MAX_ROLLBACK_HISTORY_BYTES,
    resolvedHome,
  );
  if (raw === undefined) {
    const afterInfo = await lstat(filePath, { bigint: true }).catch(
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        throw error;
      },
    );
    if (
      !afterInfo ||
      (isValidPreOpenRegularFileIdentity(afterInfo) && afterInfo.size === 0n)
    ) {
      return [];
    }
    throw new Error(
      "Rollback history file failed confined regular-file verification",
    );
  }

  return parseRollbackHistoryJsonl(raw, limit);
}

function sanitizeHistoryEntry(
  entry: RollbackHistoryEntry,
): RollbackHistoryEntry {
  const sanitizedTails = entry.serviceLogTails
    ? Object.fromEntries(
        Object.entries(entry.serviceLogTails)
          .filter(([svc]) => !FORBIDDEN_KEYS.has(svc))
          .map(([svc, tail]) => [svc, redactServiceLogText(tail)]),
      )
    : undefined;
  return {
    ...entry,
    reason: redactServiceLogText(entry.reason),
    ...(sanitizedTails && Object.keys(sanitizedTails).length > 0
      ? { serviceLogTails: sanitizedTails }
      : {}),
  };
}

/**
 * Atomically appends a sanitized rollback record to
 * `<home>/state/rollback-history.jsonl` (0o700 dir, 0o600 file on POSIX),
 * retaining at most the newest `maxEntries` (default 50) entries.
 */
export async function appendRollbackHistory(
  home: string,
  entry: RollbackHistoryEntry,
  options: {
    readonly maxEntries?: number;
    readonly platform?: NodeJS.Platform;
  } = {},
): Promise<void> {
  const rawMax = options.maxEntries ?? MAX_ROLLBACK_HISTORY_ENTRIES;
  const maxEntries = Number.isFinite(rawMax)
    ? Math.max(1, Math.min(Math.floor(rawMax), MAX_ALLOWED_HISTORY_ENTRIES))
    : MAX_ROLLBACK_HISTORY_ENTRIES;
  const platform = options.platform ?? process.platform;
  const resolvedHome = path.resolve(home);
  const filePath = rollbackHistoryPath(resolvedHome);

  const runAppend = async (): Promise<void> => {
    const homeErr =
      "Rollback history home directory is a symlink or not a regular folder";
    const stateErr = "Rollback history state directory is not a regular folder";
    await ensureNonSymlinkHomeDir(resolvedHome);

    const homeParent = path.dirname(resolvedHome);
    const pinnedHome =
      homeParent === resolvedHome
        ? await openPinnedConfinedDirectory(resolvedHome, resolvedHome, {
            allowSameDir: true,
          })
        : await openPinnedConfinedDirectory(homeParent, resolvedHome);
    if (!pinnedHome) {
      throw new Error(homeErr);
    }

    let pinnedState: PinnedConfinedDirectory | undefined;
    try {
      if (!(await pinnedHome.verifyStillConfined())) {
        throw new Error(homeErr);
      }
      let stateStat = await pinnedHome.lstatEntry("state");
      if (!stateStat) {
        try {
          await mkdir(pinnedHome.entryPath("state"), { mode: 0o700 });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== "EEXIST") {
            if (code === "ELOOP" || code === "ENOTDIR") {
              throw new Error(stateErr, { cause: err });
            }
            throw err;
          }
        }
        if (!(await pinnedHome.verifyStillConfined())) {
          throw new Error(homeErr);
        }
        stateStat = await pinnedHome.lstatEntry("state");
      }
      if (
        !stateStat ||
        stateStat.isSymbolicLink() ||
        !stateStat.isDirectory()
      ) {
        throw new Error(stateErr);
      }
      const expectedStateId = readEntryIdentity(stateStat);
      if (!expectedStateId) {
        throw new Error(stateErr);
      }
      if (!(await pinnedHome.verifyStillConfined())) {
        throw new Error(homeErr);
      }
      const openedState = await pinnedHome.openChildDirectory(
        "state",
        expectedStateId,
      );
      if (openedState.kind !== "ok") {
        throw new Error(stateErr);
      }
      pinnedState = openedState.dir;

      if (!(await pinnedState.verifyStillConfined())) {
        throw new Error(stateErr);
      }
      const openedStateStat = await pinnedState.stat();
      if (
        !openedStateStat ||
        !matchesEntryIdentity(openedStateStat, expectedStateId)
      ) {
        throw new Error(stateErr);
      }
      if (
        platform !== "win32" &&
        Number(openedStateStat.mode & 0o777n) !== 0o700
      ) {
        if (!(await pinnedState.verifyStillConfined())) {
          throw new Error(stateErr);
        }
        await pinnedState.chmod(0o700, platform);
      }

      if (!(await pinnedState.verifyStillConfined())) {
        throw new Error(stateErr);
      }
      const existing = await readExistingHistoryInPinnedDir(
        pinnedState,
        maxEntries,
      );
      const next = [...existing, sanitizeHistoryEntry(entry)].slice(
        -maxEntries,
      );
      const payload = `${next.map((item) => JSON.stringify(item)).join("\n")}\n`;

      if (!(await pinnedState.verifyStillConfined())) {
        throw new Error(stateErr);
      }
      await writeFileAtomicInPinnedDir(
        pinnedState,
        ROLLBACK_HISTORY_FILENAME,
        payload,
        { mode: 0o600, platform },
      );
    } finally {
      if (pinnedState) await pinnedState.close();
      await pinnedHome.close();
    }
  };

  const prev = appendQueues.get(filePath) ?? Promise.resolve();
  const nextOp = prev.catch(() => undefined).then(runAppend);
  appendQueues.set(filePath, nextOp);
  try {
    await nextOp;
  } finally {
    if (appendQueues.get(filePath) === nextOp) {
      appendQueues.delete(filePath);
    }
  }
}
