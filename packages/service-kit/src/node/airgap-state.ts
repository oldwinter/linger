/**
 * Node-only atomic persistence for `<LINGER_HOME>/airgap-state.json`, matching
 * Go's `packages/secguard-go/airgap` file format and 0600 permissions.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import path from "node:path";

import {
  AIRGAP_STATE_FILENAME,
  parseAirgapStateFile,
  type AirgapStateFile,
} from "../airgap.js";

const MAX_AIRGAP_STATE_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 16 * 1024;
const OPEN_READ_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);
const OPEN_EXCLUSIVE_WRITE_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

const DARWIN_CANONICAL_SYMLINK_TARGETS = new Map<string, ReadonlySet<string>>([
  ["/tmp", new Set(["private/tmp", "/private/tmp"])],
  ["/var", new Set(["private/var", "/private/var"])],
  ["/etc", new Set(["private/etc", "/private/etc"])],
]);

interface PinnedDir {
  readonly parentDir: string;
  readonly canonicalPath: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

function isErrno(error: unknown, code: string): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isDarwinCanonicalSystemSymlinkSync(candidatePath: string): boolean {
  if (process.platform !== "darwin") return false;
  const allowedTargets = DARWIN_CANONICAL_SYMLINK_TARGETS.get(candidatePath);
  if (!allowedTargets) return false;
  try {
    return allowedTargets.has(readlinkSync(candidatePath));
  } catch {
    return false;
  }
}

function splitPathFromRoot(directoryPath: string): {
  readonly normalized: string;
  readonly root: string;
  readonly segments: readonly string[];
} {
  const normalized = path.resolve(directoryPath);
  const parsed = path.parse(normalized);
  const relative = normalized.slice(parsed.root.length);
  return {
    normalized,
    root: parsed.root,
    segments: relative.split(path.sep).filter((segment) => segment.length > 0),
  };
}

function assertNoSymlinkAncestorsSync(directoryPath: string): boolean {
  const { root, segments } = splitPathFromRoot(directoryPath);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        return false;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      if (isDarwinCanonicalSystemSymlinkSync(current)) continue;
      throw new Error("Airgap state directory must not be a symlink");
    }
    if (!stat.isDirectory()) {
      throw new Error("Airgap state parent path must be a directory");
    }
  }
  return true;
}

function pinParentDirSync(parentDir: string): PinnedDir | undefined {
  const resolvedParent = path.resolve(parentDir);
  if (!assertNoSymlinkAncestorsSync(resolvedParent)) {
    return undefined;
  }
  let canonicalPath: string;
  let dirStat: BigIntStats;
  try {
    canonicalPath = realpathSync(resolvedParent);
    dirStat = lstatSync(resolvedParent, { bigint: true });
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    throw error;
  }
  if (dirStat.isSymbolicLink()) {
    if (!isDarwinCanonicalSystemSymlinkSync(resolvedParent)) {
      throw new Error("Airgap state directory must not be a symlink");
    }
    dirStat = lstatSync(canonicalPath, { bigint: true });
  }
  if (!dirStat.isDirectory()) {
    throw new Error("Airgap state parent path must be a directory");
  }
  const canonicalStat = lstatSync(canonicalPath, { bigint: true });
  if (
    !canonicalStat.isDirectory() ||
    canonicalStat.dev !== dirStat.dev ||
    canonicalStat.ino !== dirStat.ino
  ) {
    throw new Error("Airgap state parent directory identity mismatch");
  }
  return {
    parentDir: resolvedParent,
    canonicalPath,
    dev: dirStat.dev,
    ino: dirStat.ino,
  };
}

function ensureConfinedParentDirSync(
  directoryPath: string,
  dirMode = 0o700,
): PinnedDir {
  const { normalized, root, segments } = splitPathFromRoot(directoryPath);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
      try {
        mkdirSync(current, { mode: dirMode });
      } catch (mkdirError) {
        if (!isErrno(mkdirError, "EEXIST")) throw mkdirError;
      }
      stat = lstatSync(current);
    }
    if (stat.isSymbolicLink()) {
      if (isDarwinCanonicalSystemSymlinkSync(current)) continue;
      throw new Error("Airgap state directory must not be a symlink");
    }
    if (!stat.isDirectory()) {
      throw new Error("Airgap state parent path must be a directory");
    }
  }
  const pinned = pinParentDirSync(normalized);
  if (!pinned) {
    throw new Error("Airgap state parent directory missing after creation");
  }
  return pinned;
}

function verifyParentConfinementSync(pinned: PinnedDir): void {
  if (!assertNoSymlinkAncestorsSync(pinned.parentDir)) {
    throw new Error("Airgap state parent directory disappeared");
  }
  const canonicalPath = realpathSync(pinned.parentDir);
  if (canonicalPath !== pinned.canonicalPath) {
    throw new Error("Airgap state parent directory escaped confined path");
  }
  let dirStat = lstatSync(pinned.parentDir, { bigint: true });
  if (dirStat.isSymbolicLink()) {
    if (!isDarwinCanonicalSystemSymlinkSync(pinned.parentDir)) {
      throw new Error("Airgap state directory must not be a symlink");
    }
    dirStat = lstatSync(canonicalPath, { bigint: true });
  }
  if (
    !dirStat.isDirectory() ||
    dirStat.dev !== pinned.dev ||
    dirStat.ino !== pinned.ino
  ) {
    throw new Error("Airgap state parent directory identity changed");
  }
}

function assertRegularSingleLinkStat(stat: BigIntStats): void {
  if (stat.isSymbolicLink()) {
    throw new Error("Airgap state file must not be a symlink");
  }
  if (!stat.isFile()) {
    throw new Error("Airgap state file must be a regular file");
  }
  if (stat.nlink !== 1n) {
    throw new Error("Airgap state file must not be hard-linked");
  }
}

function verifyLinuxFdConfinementSync(
  fd: number,
  expectedCanonicalPath: string,
  mode: "read" | "exclusive_write",
): void {
  if (process.platform !== "linux") return;
  let fdLink: string;
  try {
    fdLink = readlinkSync(`/proc/self/fd/${String(fd)}`);
  } catch {
    throw new Error("Airgap state Linux fd confinement check failed");
  }
  if (fdLink === expectedCanonicalPath) return;
  if (mode === "read" && fdLink === `${expectedCanonicalPath} (deleted)`) {
    return;
  }
  throw new Error("Airgap state open file descriptor escaped confined path");
}

function failClosedState(source: string): AirgapStateFile {
  return {
    version: 1,
    enabled: true,
    updatedAt: new Date().toISOString(),
    source,
  };
}

export function airgapStatePathForHome(
  homeDir: string | undefined,
): string | undefined {
  const trimmed = homeDir?.trim();
  if (!trimmed) return undefined;
  return path.join(trimmed, AIRGAP_STATE_FILENAME);
}

export function readAirgapStateFileSync(
  filePath: string | undefined,
): AirgapStateFile | undefined {
  const trimmed = filePath?.trim();
  if (!trimmed) return undefined;
  if (hasAsciiControlChars(trimmed)) {
    return failClosedState("tampered_state_fail_closed");
  }
  const resolved = path.resolve(trimmed);
  const parentDir = path.dirname(resolved);
  const baseName = path.basename(resolved);
  if (!baseName || baseName === "." || baseName === "..") {
    return failClosedState("tampered_state_fail_closed");
  }

  let pinnedParent: PinnedDir | undefined;
  try {
    pinnedParent = pinParentDirSync(parentDir);
  } catch {
    return failClosedState("tampered_state_fail_closed");
  }
  if (!pinnedParent) {
    return undefined;
  }

  let preStat: BigIntStats;
  try {
    preStat = lstatSync(resolved, { bigint: true });
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    return failClosedState("tampered_state_fail_closed");
  }
  if (
    preStat.isSymbolicLink() ||
    !preStat.isFile() ||
    preStat.nlink !== 1n ||
    preStat.size > BigInt(MAX_AIRGAP_STATE_BYTES)
  ) {
    return failClosedState("tampered_state_fail_closed");
  }

  const expectedCanonicalPath = path.join(pinnedParent.canonicalPath, baseName);
  let fd: number;
  try {
    fd = openSync(resolved, OPEN_READ_FLAGS);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    return failClosedState("tampered_state_fail_closed");
  }

  let raw: string;
  try {
    const fdStat = fstatSync(fd, { bigint: true });
    if (
      !fdStat.isFile() ||
      fdStat.nlink !== 1n ||
      fdStat.dev !== preStat.dev ||
      fdStat.ino !== preStat.ino ||
      fdStat.size > BigInt(MAX_AIRGAP_STATE_BYTES)
    ) {
      return failClosedState("tampered_state_fail_closed");
    }
    verifyLinuxFdConfinementSync(fd, expectedCanonicalPath, "read");
    verifyParentConfinementSync(pinnedParent);

    const postStat = lstatSync(resolved, { bigint: true });
    assertRegularSingleLinkStat(postStat);
    if (postStat.dev !== fdStat.dev || postStat.ino !== fdStat.ino) {
      return failClosedState("tampered_state_fail_closed");
    }
    verifyParentConfinementSync(pinnedParent);

    const readLimit = MAX_AIRGAP_STATE_BYTES + 1;
    const chunks: Buffer[] = [];
    let totalRead = 0;
    while (totalRead < readLimit) {
      const toRead = Math.min(READ_CHUNK_BYTES, readLimit - totalRead);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, totalRead);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
      totalRead += bytesRead;
      if (totalRead > MAX_AIRGAP_STATE_BYTES) {
        return failClosedState("corrupt_state_fail_closed");
      }
    }
    raw = Buffer.concat(chunks, totalRead).toString("utf8");
  } catch {
    return failClosedState("tampered_state_fail_closed");
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close failure while unwinding.
    }
  }

  const parsed = parseAirgapStateFile(raw);
  if (!parsed) {
    // An existing but corrupt or truncated state file fails closed.
    return failClosedState("corrupt_state_fail_closed");
  }
  return parsed;
}

function assertWritableTargetSync(resolvedTarget: string): void {
  try {
    const stat = lstatSync(resolvedTarget, { bigint: true });
    assertRegularSingleLinkStat(stat);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
  }
}

function safeUnlinkConfinedTmpSync(
  tmpPath: string,
  pinnedParent: PinnedDir,
  expectedIdentity?: { readonly dev: bigint; readonly ino: bigint },
): void {
  try {
    verifyParentConfinementSync(pinnedParent);
    const stat = lstatSync(tmpPath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) {
      return;
    }
    if (
      expectedIdentity &&
      (stat.dev !== expectedIdentity.dev || stat.ino !== expectedIdentity.ino)
    ) {
      return;
    }
    verifyParentConfinementSync(pinnedParent);
    unlinkSync(tmpPath);
  } catch {
    // Preserve the original failure and never unlink outside the confined parent.
  }
}

export function writeAirgapStateFileAtomicSync(
  filePath: string,
  state: AirgapStateFile,
): void {
  const trimmed = filePath.trim();
  if (!trimmed || hasAsciiControlChars(trimmed)) {
    throw new Error("Airgap state path must be a valid non-empty path");
  }
  const resolved = path.resolve(trimmed);
  const dir = path.dirname(resolved);
  const baseName = path.basename(resolved);
  if (!baseName || baseName === "." || baseName === "..") {
    throw new Error("Airgap state path must be a regular file");
  }

  const pinnedParent = ensureConfinedParentDirSync(dir, 0o700);
  assertWritableTargetSync(resolved);
  verifyParentConfinementSync(pinnedParent);

  const payload = `${JSON.stringify(
    {
      version: 1,
      enabled: state.enabled,
      ...(state.updatedAt ? { updatedAt: state.updatedAt } : {}),
      ...(state.source ? { source: state.source } : {}),
    },
    null,
    2,
  )}\n`;
  const payloadBuf = Buffer.from(payload, "utf8");
  const tmpBase = `.${baseName}.${randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpBase);
  const expectedCanonicalTmpPath = path.join(
    pinnedParent.canonicalPath,
    tmpBase,
  );

  let fd: number;
  try {
    fd = openSync(tmpPath, OPEN_EXCLUSIVE_WRITE_FLAGS, 0o600);
  } catch (error) {
    if (isErrno(error, "ELOOP")) {
      throw new Error("Airgap state file must not be a symlink", {
        cause: error,
      });
    }
    throw error;
  }

  let tmpCreated = true;
  let tmpIdentity: { readonly dev: bigint; readonly ino: bigint } | undefined;
  try {
    try {
      const fdStat = fstatSync(fd, { bigint: true });
      assertRegularSingleLinkStat(fdStat);
      verifyLinuxFdConfinementSync(
        fd,
        expectedCanonicalTmpPath,
        "exclusive_write",
      );
      verifyParentConfinementSync(pinnedParent);

      const tmpLstat = lstatSync(tmpPath, { bigint: true });
      assertRegularSingleLinkStat(tmpLstat);
      if (tmpLstat.dev !== fdStat.dev || tmpLstat.ino !== fdStat.ino) {
        throw new Error("Airgap state temporary file identity mismatch");
      }
      verifyParentConfinementSync(pinnedParent);
      tmpIdentity = { dev: fdStat.dev, ino: fdStat.ino };

      if (process.platform !== "win32") {
        fchmodSync(fd, 0o600);
      }

      let offset = 0;
      while (offset < payloadBuf.byteLength) {
        const bytesWritten = writeSync(
          fd,
          payloadBuf,
          offset,
          payloadBuf.byteLength - offset,
          offset,
        );
        if (bytesWritten <= 0) {
          throw new Error("Airgap state short write");
        }
        offset += bytesWritten;
      }
      fsyncSync(fd);
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure while unwinding.
      }
    }

    verifyParentConfinementSync(pinnedParent);
    assertWritableTargetSync(resolved);
    const preRenameTmpStat = lstatSync(tmpPath, { bigint: true });
    assertRegularSingleLinkStat(preRenameTmpStat);
    if (
      !tmpIdentity ||
      preRenameTmpStat.dev !== tmpIdentity.dev ||
      preRenameTmpStat.ino !== tmpIdentity.ino
    ) {
      throw new Error("Airgap state temporary file changed before rename");
    }
    verifyParentConfinementSync(pinnedParent);
    renameSync(tmpPath, resolved);
    tmpCreated = false;
  } catch (error) {
    if (tmpCreated) {
      safeUnlinkConfinedTmpSync(tmpPath, pinnedParent, tmpIdentity);
    }
    throw error;
  }
}
