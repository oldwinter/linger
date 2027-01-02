import { chmod, lstat, mkdir } from "node:fs/promises";
import path from "node:path";

import { atomicPrivate } from "@linger/local-installation/private-files";
import type { BundleModuleId } from "@linger/local-installation/release-descriptor";

import { isValidPreOpenRegularFileIdentity } from "./companion/workspace-path-guard.js";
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
  const stateDir = path.dirname(filePath);

  const runAppend = async (): Promise<void> => {
    const existingHome = await lstat(resolvedHome, { bigint: true }).catch(
      () => undefined,
    );
    if (
      existingHome &&
      (existingHome.isSymbolicLink() || !existingHome.isDirectory())
    ) {
      throw new Error(
        "Rollback history home directory is a symlink or not a regular folder",
      );
    }
    const existingDir = await lstat(stateDir, { bigint: true }).catch(
      () => undefined,
    );
    if (
      existingDir &&
      (existingDir.isSymbolicLink() || !existingDir.isDirectory())
    ) {
      throw new Error(
        "Rollback history state directory is not a regular folder",
      );
    }
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const createdHome = await lstat(resolvedHome, { bigint: true });
    if (createdHome.isSymbolicLink() || !createdHome.isDirectory()) {
      throw new Error(
        "Rollback history home directory is a symlink or not a regular folder",
      );
    }
    const createdDir = await lstat(stateDir, { bigint: true });
    if (createdDir.isSymbolicLink() || !createdDir.isDirectory()) {
      throw new Error(
        "Rollback history state directory is not a regular folder",
      );
    }
    if (platform !== "win32") {
      await chmod(stateDir, 0o700);
    }
    const existingFile = await lstat(filePath, { bigint: true }).catch(
      () => undefined,
    );
    if (existingFile) {
      if (existingFile.isSymbolicLink() || !existingFile.isFile()) {
        throw new Error(
          "Rollback history file is a symlink or not a regular file",
        );
      }
      if (!isValidPreOpenRegularFileIdentity(existingFile)) {
        throw new Error("Rollback history file is hardlinked or invalid");
      }
    }

    const existing = await readRollbackHistory(resolvedHome, maxEntries).catch(
      () => [],
    );
    const next = [...existing, sanitizeHistoryEntry(entry)].slice(-maxEntries);
    const payload = `${next.map((item) => JSON.stringify(item)).join("\n")}\n`;

    await atomicPrivate(filePath, payload);
    if (platform !== "win32") {
      const writtenInfo = await lstat(filePath);
      if (writtenInfo.isSymbolicLink() || !writtenInfo.isFile()) {
        throw new Error("Rollback history output is not a regular file");
      }
      await chmod(filePath, 0o600);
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
