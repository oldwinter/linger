import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import path from "node:path";

import { isNodeError } from "@linger/service-kit";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  assertNoSymlinkAncestorsSync,
  ensureConfinedParentDirSync,
  hardenConfinedDirModeSync,
  hasAsciiControlChars,
  pinParentDirSync,
  readConfinedRegularFileSync,
  resolveConfinedFileUnderRootSync,
  unlinkConfinedEntryInDirFdSync,
  unlinkConfinedEntryInPinnedDirSync,
  verifyLinuxFdConfinementSync,
  verifyParentConfinementSync,
  withPinnedDirFdSync,
  type PinnedParentDir,
} from "../confined-file-io.js";

export interface OwnerClaimAtomicPublishIo {
  readonly writeFileSync?: typeof writeFileSync;
  readonly fsyncSync?: typeof fsyncSync;
  readonly linkSync?: typeof linkSync;
}

export type ConfinedLedgerDeleteResult =
  | { readonly status: "deleted"; readonly filePath: string }
  | { readonly status: "already_absent"; readonly filePath: string }
  | { readonly status: "failed"; readonly error: unknown };

export type ConfinedLedgerDirResult =
  | {
      readonly ok: true;
      readonly dirPath: string;
      readonly pinnedDir: PinnedParentDir;
    }
  | { readonly ok: false; readonly error: unknown };

export function isValidLedgerPath(value: string): boolean {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !hasAsciiControlChars(value)
  );
}

export function isSafeLedgerFilename(filename: string): boolean {
  return (
    typeof filename === "string" &&
    filename.length > 0 &&
    filename.length <= 255 &&
    filename !== "." &&
    filename !== ".." &&
    !filename.includes("/") &&
    !filename.includes("\\") &&
    !filename.includes(":") &&
    !hasAsciiControlChars(filename)
  );
}

export function fsyncLedgerDirectoryBestEffort(
  pinnedDir: PinnedParentDir,
): void {
  let fd: number | undefined;
  try {
    verifyParentConfinementSync(
      pinnedDir.parentDir,
      pinnedDir,
      "Outbound intent ledger directory",
    );
    const flags =
      constants.O_RDONLY |
      (constants.O_DIRECTORY ?? 0) |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0);
    fd = openSync(pinnedDir.canonicalPath, flags);
    const fdStat = fstatSync(fd, { bigint: true });
    if (
      !fdStat.isDirectory() ||
      fdStat.dev !== pinnedDir.dev ||
      fdStat.ino !== pinnedDir.ino
    ) {
      return;
    }
    verifyLinuxFdConfinementSync(fd, pinnedDir.canonicalPath, {
      mode: "exclusive_write",
      label: "Outbound intent ledger directory",
    });
    verifyParentConfinementSync(
      pinnedDir.parentDir,
      pinnedDir,
      "Outbound intent ledger directory",
    );
    fsyncSync(fd);
  } catch {
    // Directory fsync is unsupported on some platforms/filesystems (e.g. Windows).
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function ensureConfinedLedgerDir(
  persistPath: string,
  dirPath: string,
  logger?: JsonLogger,
): ConfinedLedgerDirResult {
  if (!isValidLedgerPath(persistPath)) {
    return {
      ok: false,
      error: new Error("Refusing invalid outbound intent ledger path"),
    };
  }
  try {
    let created = false;
    let existingMode: number | undefined;
    try {
      assertNoSymlinkAncestorsSync(dirPath, "Outbound intent ledger");
      const stat = lstatSync(dirPath, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        const err = new Error(
          `Refusing non-directory or symlink ledger directory: ${dirPath}`,
        );
        logger?.log("warn", "channels.outbound_intent_ledger_symlink_refused", {
          path: dirPath,
        });
        return { ok: false, error: err };
      }
      existingMode = Number(stat.mode) & 0o777;
    } catch (statErr) {
      if (!isNodeError(statErr, "ENOENT")) {
        throw statErr;
      }
      created = true;
    }
    const pinnedDir = created
      ? ensureConfinedParentDirSync(dirPath, "Outbound intent ledger", 0o700)
      : pinParentDirSync(dirPath, "Outbound intent ledger");
    if (created) {
      hardenConfinedDirModeSync(pinnedDir, 0o700, "Outbound intent ledger");
    } else if (existingMode !== undefined && (existingMode & 0o077) !== 0) {
      hardenConfinedDirModeSync(
        pinnedDir,
        existingMode & 0o700,
        "Outbound intent ledger",
      );
    }
    return { ok: true, dirPath: pinnedDir.parentDir, pinnedDir };
  } catch (err) {
    logger?.log("warn", "channels.outbound_intent_ledger_save_failed", {
      error: String(err),
    });
    return { ok: false, error: err };
  }
}

export function cleanupOwnerClaimFilesByPrefixBestEffort(
  dirOrPinned: string | PinnedParentDir,
  prefix: string,
  readClaimBindingId?: (
    filePath: string,
    pinnedDir: PinnedParentDir,
  ) => string | undefined,
  expectedBindingId?: string,
): void {
  try {
    const pinnedDir =
      typeof dirOrPinned === "string"
        ? pinParentDirSync(dirOrPinned, "Outbound intent ledger")
        : dirOrPinned;
    let unlinkedAny = false;
    withPinnedDirFdSync(pinnedDir, "Outbound intent ledger", (dirFd) => {
      dirFd.hardenOwnerOnlyMode("Outbound intent ledger");
      for (const name of readdirSync(dirFd.dirPath)) {
        if (
          !isSafeLedgerFilename(name) ||
          !name.startsWith(prefix) ||
          !name.endsWith(".claim")
        ) {
          continue;
        }
        try {
          const stat = dirFd.lstatEntry(name, "Outbound intent ledger claim");
          if (
            !stat ||
            stat.isSymbolicLink() ||
            !stat.isFile() ||
            stat.nlink !== 1n
          ) {
            continue;
          }
          if (expectedBindingId !== undefined) {
            const fullPath = path.join(pinnedDir.parentDir, name);
            const bindingId = readClaimBindingId?.(fullPath, pinnedDir);
            if (!bindingId || bindingId !== expectedBindingId) continue;
          }
          const outcome = unlinkConfinedEntryInDirFdSync(dirFd, name, {
            label: "Outbound intent ledger claim",
            expectedIdentity: { dev: stat.dev, ino: stat.ino },
          });
          if (outcome === "deleted") {
            unlinkedAny = true;
          }
        } catch {
          // Best-effort cleanup of completed takeover claim markers.
        }
      }
    });
    if (unlinkedAny) {
      fsyncLedgerDirectoryBestEffort(pinnedDir);
    }
  } catch {
    // Ignore directory read errors during best-effort claim cleanup.
  }
}

/**
 * Atomically publishes an exclusive takeover claim file via temp-file + `0600`
 * + full JSON write + `fsync` + POSIX `link(2)` + dir `fsync`, unlinking the
 * temp path in `finally` regardless of outcome so a crash or `ENOSPC` mid-write
 * can NEVER leave a 0-byte or truncated poison `.claim` file at `claimPath`.
 */
export function publishExclusiveClaimFileAtomic(
  pinnedDir: PinnedParentDir,
  claimFilename: string,
  payload: string,
  io?: OwnerClaimAtomicPublishIo,
): void {
  if (!isSafeLedgerFilename(claimFilename)) {
    throw new Error("Refusing invalid outbound intent claim filename");
  }
  verifyParentConfinementSync(
    pinnedDir.parentDir,
    pinnedDir,
    "Outbound intent ledger",
  );
  const claimPath = path.join(pinnedDir.parentDir, claimFilename);
  const tmpFilename = `${claimFilename}.${String(process.pid)}.${randomUUID()}.tmp`;
  const tmpPath = path.join(pinnedDir.parentDir, tmpFilename);
  const expectedCanonicalTmpPath = path.join(
    pinnedDir.canonicalPath,
    tmpFilename,
  );
  const openFlags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  const doWrite = io?.writeFileSync ?? writeFileSync;
  const doFsync = io?.fsyncSync ?? fsyncSync;
  const doLink = io?.linkSync ?? linkSync;
  let fd: number | undefined;
  let tmpCreated = false;
  let tmpIdentity: { readonly dev: bigint; readonly ino: bigint } | undefined;
  try {
    fd = openSync(tmpPath, openFlags, 0o600);
    tmpCreated = true;
    const fdStat = fstatSync(fd, { bigint: true });
    if (!fdStat.isFile() || fdStat.nlink !== 1n) {
      throw new Error("Outbound intent claim temp file must be a regular file");
    }
    verifyLinuxFdConfinementSync(fd, expectedCanonicalTmpPath, {
      mode: "exclusive_write",
      label: "Outbound intent ledger claim",
    });
    verifyParentConfinementSync(
      pinnedDir.parentDir,
      pinnedDir,
      "Outbound intent ledger",
    );
    const tmpStat = lstatSync(tmpPath, { bigint: true });
    if (
      tmpStat.isSymbolicLink() ||
      !tmpStat.isFile() ||
      tmpStat.nlink !== 1n ||
      tmpStat.dev !== fdStat.dev ||
      tmpStat.ino !== fdStat.ino
    ) {
      throw new Error("Outbound intent claim temp file identity mismatch");
    }
    tmpIdentity = { dev: fdStat.dev, ino: fdStat.ino };
    try {
      fchmodSync(fd, 0o600);
    } catch {
      // Best-effort on platforms without fchmod.
    }
    doWrite(fd, payload, "utf8");
    doFsync(fd);
    closeSync(fd);
    fd = undefined;
    verifyParentConfinementSync(
      pinnedDir.parentDir,
      pinnedDir,
      "Outbound intent ledger",
    );
    const preLinkStat = lstatSync(tmpPath, { bigint: true });
    if (
      preLinkStat.isSymbolicLink() ||
      !preLinkStat.isFile() ||
      preLinkStat.nlink !== 1n ||
      preLinkStat.dev !== tmpIdentity.dev ||
      preLinkStat.ino !== tmpIdentity.ino
    ) {
      throw new Error("Outbound intent claim temp file changed before link");
    }
    doLink(tmpPath, claimPath);
    fsyncLedgerDirectoryBestEffort(pinnedDir);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    if (tmpCreated) {
      try {
        unlinkConfinedEntryInPinnedDirSync(pinnedDir, tmpFilename, {
          label: "Outbound intent ledger claim",
          ...(tmpIdentity
            ? {
                expectedIdentity: tmpIdentity,
                allowHardlinkedExpectedIdentity: true,
              }
            : {}),
        });
      } catch {
        // Ignore temp file cleanup errors and never unlink outside pinned dir.
      }
    }
  }
}

export function deleteConfinedLedgerEntryFile(
  persistPath: string,
  dirPath: string,
  filename: string,
  logger?: JsonLogger,
): ConfinedLedgerDeleteResult {
  if (!isSafeLedgerFilename(filename)) {
    const err = new Error("Refusing invalid outbound intent ledger filename");
    logger?.log("warn", "channels.outbound_intent_ledger_delete_failed", {
      path: dirPath,
      error: String(err),
    });
    return { status: "failed", error: err };
  }
  const targetPath = path.join(dirPath, filename);
  const ownerClaimPrefix =
    filename.startsWith("owner__") && filename.endsWith(".json")
      ? `claim__${filename.slice("owner__".length, -".json".length)}__`
      : undefined;
  try {
    if (!isValidLedgerPath(persistPath)) {
      throw new Error("Refusing invalid outbound intent ledger path");
    }
    assertNoSymlinkAncestorsSync(dirPath, "Outbound intent ledger");
    let dirStat: BigIntStats;
    try {
      dirStat = lstatSync(dirPath, { bigint: true });
    } catch (err) {
      if (isNodeError(err, "ENOENT")) {
        return { status: "already_absent", filePath: targetPath };
      }
      throw err;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      const err = new Error(
        `Refusing non-directory or symlink ledger directory: ${dirPath}`,
      );
      logger?.log("warn", "channels.outbound_intent_ledger_symlink_refused", {
        path: dirPath,
      });
      return { status: "failed", error: err };
    }
    const pinnedDir = pinParentDirSync(dirPath, "Outbound intent ledger");
    const confinedTarget = resolveConfinedFileUnderRootSync(
      path.join(pinnedDir.parentDir, filename),
      pinnedDir,
      "Outbound intent ledger entry",
    );
    const deleteOutcome = withPinnedDirFdSync(
      pinnedDir,
      "Outbound intent ledger",
      (dirFd): "deleted" | "already_absent" | "unsafe_entry" => {
        dirFd.hardenOwnerOnlyMode("Outbound intent ledger");
        const stat = dirFd.lstatEntry(filename, "Outbound intent ledger entry");
        if (!stat) {
          return "already_absent";
        }
        if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) {
          return "unsafe_entry";
        }
        return unlinkConfinedEntryInDirFdSync(dirFd, filename, {
          label: "Outbound intent ledger entry",
          expectedIdentity: { dev: stat.dev, ino: stat.ino },
        });
      },
    );
    if (deleteOutcome === "unsafe_entry") {
      const err = new Error(
        `Refusing to unlink symlink, non-file, or hard-linked ledger entry: ${confinedTarget.resolvedPath}`,
      );
      logger?.log("warn", "channels.outbound_intent_ledger_symlink_refused", {
        path: confinedTarget.resolvedPath,
      });
      return { status: "failed", error: err };
    }
    if (deleteOutcome === "already_absent") {
      if (ownerClaimPrefix) {
        cleanupOwnerClaimFilesByPrefixBestEffort(pinnedDir, ownerClaimPrefix);
      }
      return { status: "already_absent", filePath: targetPath };
    }
    if (ownerClaimPrefix) {
      cleanupOwnerClaimFilesByPrefixBestEffort(pinnedDir, ownerClaimPrefix);
    }
    fsyncLedgerDirectoryBestEffort(pinnedDir);
    return { status: "deleted", filePath: confinedTarget.resolvedPath };
  } catch (err) {
    logger?.log("warn", "channels.outbound_intent_ledger_delete_failed", {
      path: targetPath,
      error: String(err),
    });
    return { status: "failed", error: err };
  }
}

export function readConfinedLedgerEntryText(
  persistPath: string,
  dirPath: string,
  filename: string,
  maxBytes: number,
  logger?: JsonLogger,
): string | undefined {
  if (!isValidLedgerPath(persistPath) || !isSafeLedgerFilename(filename)) {
    return undefined;
  }
  const filePath = path.join(dirPath, filename);
  try {
    const pinnedDir = pinParentDirSync(dirPath, "Outbound intent ledger");
    const { content } = readConfinedRegularFileSync(
      path.join(pinnedDir.parentDir, filename),
      {
        maxBytes,
        allowEmpty: false,
        label: "Outbound intent ledger entry",
        confinedRoot: pinnedDir,
      },
    );
    return content;
  } catch (err) {
    if (isNodeError(err, "ENOENT")) {
      return undefined;
    }
    logger?.log("warn", "channels.outbound_intent_ledger_load_failed", {
      path: filePath,
      error: String(err),
    });
    return undefined;
  }
}

export function listConfinedLedgerJsonFiles(
  persistPath: string,
  dirPath: string,
): string[] {
  if (!isValidLedgerPath(persistPath)) {
    return [];
  }
  try {
    const pinnedDir = pinParentDirSync(dirPath, "Outbound intent ledger");
    return readdirSync(pinnedDir.canonicalPath)
      .filter((name) => name.endsWith(".json") && isSafeLedgerFilename(name))
      .sort();
  } catch {
    return [];
  }
}

export function readConfinedLegacyLedgerText(
  filePath: string,
  maxBytes: number,
  logger?: JsonLogger,
): string | undefined {
  if (!isValidLedgerPath(filePath)) {
    return undefined;
  }
  try {
    const { content } = readConfinedRegularFileSync(filePath, {
      maxBytes,
      allowEmpty: false,
      label: "Legacy outbound intent ledger",
    });
    return content;
  } catch (err) {
    if (isNodeError(err, "ENOENT")) {
      return undefined;
    }
    logger?.log("warn", "channels.outbound_intent_ledger_load_failed", {
      error: String(err),
    });
    return undefined;
  }
}
