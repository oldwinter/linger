import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { parentPort } from "node:worker_threads";

const LOG_DIRECTORY_MODE = 0o700;
const LOG_FILE_MODE = 0o600;
const OPEN_APPEND_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_APPEND |
  fsConstants.O_CREAT |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);
const OPEN_DIR_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_DIRECTORY ?? 0) |
  (fsConstants.O_NOFOLLOW ?? 0);
const OPEN_READ_NOFOLLOW_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

const DARWIN_CANONICAL_SYMLINK_TARGETS = new Map([
  ["/tmp", new Set(["private/tmp", "/private/tmp"])],
  ["/var", new Set(["private/var", "/private/var"])],
  ["/etc", new Set(["private/etc", "/private/etc"])],
]);

const hasAsciiControlChars = (value) => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const isErrno = (error, code) =>
  error !== null && typeof error === "object" && error.code === code;

const isDarwinCanonicalSystemSymlinkSync = (candidatePath) => {
  if (process.platform !== "darwin") return false;
  const allowedTargets = DARWIN_CANONICAL_SYMLINK_TARGETS.get(candidatePath);
  if (!allowedTargets) return false;
  try {
    return allowedTargets.has(readlinkSync(candidatePath));
  } catch {
    return false;
  }
};

const splitPathFromRoot = (directoryPath) => {
  const normalized = path.resolve(directoryPath);
  const parsed = path.parse(normalized);
  const relative = normalized.slice(parsed.root.length);
  return {
    normalized,
    root: parsed.root,
    segments: relative.split(path.sep).filter((segment) => segment.length > 0),
  };
};

const assertNoSymlinkAncestorsSync = (directoryPath) => {
  const { root, segments } = splitPathFromRoot(directoryPath);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (isErrno(error, "ENOENT")) break;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      if (isDarwinCanonicalSystemSymlinkSync(current)) continue;
      throw new Error("Agent log directory must not be a symlink");
    }
    if (!stat.isDirectory()) {
      throw new Error("Agent log parent path must be a directory");
    }
  }
};

const pinDirSync = (directoryPath) => {
  const resolved = path.resolve(directoryPath);
  assertNoSymlinkAncestorsSync(resolved);
  const canonicalPath = realpathSync(resolved);
  let dirStat = lstatSync(resolved, { bigint: true });
  if (dirStat.isSymbolicLink()) {
    if (!isDarwinCanonicalSystemSymlinkSync(resolved)) {
      throw new Error("Agent log directory must not be a symlink");
    }
    dirStat = lstatSync(canonicalPath, { bigint: true });
  }
  if (!dirStat.isDirectory()) {
    throw new Error("Agent log parent path must be a directory");
  }
  const canonicalStat = lstatSync(canonicalPath, { bigint: true });
  if (
    !canonicalStat.isDirectory() ||
    canonicalStat.dev !== dirStat.dev ||
    canonicalStat.ino !== dirStat.ino
  ) {
    throw new Error("Agent log directory identity mismatch");
  }
  return {
    parentDir: resolved,
    canonicalPath,
    dev: dirStat.dev,
    ino: dirStat.ino,
  };
};

const verifyPinnedDirSync = (pinned) => {
  assertNoSymlinkAncestorsSync(pinned.parentDir);
  const canonicalPath = realpathSync(pinned.parentDir);
  if (canonicalPath !== pinned.canonicalPath) {
    throw new Error("Agent log directory escaped confined path");
  }
  let dirStat = lstatSync(pinned.parentDir, { bigint: true });
  if (dirStat.isSymbolicLink()) {
    if (!isDarwinCanonicalSystemSymlinkSync(pinned.parentDir)) {
      throw new Error("Agent log directory must not be a symlink");
    }
    dirStat = lstatSync(canonicalPath, { bigint: true });
  }
  if (
    !dirStat.isDirectory() ||
    dirStat.dev !== pinned.dev ||
    dirStat.ino !== pinned.ino
  ) {
    throw new Error("Agent log directory identity changed");
  }
};

const ensureConfinedDirSync = (directoryPath, hardenMode) => {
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
        mkdirSync(current, { mode: LOG_DIRECTORY_MODE });
      } catch (mkdirError) {
        if (!isErrno(mkdirError, "EEXIST")) throw mkdirError;
      }
      stat = lstatSync(current);
    }
    if (stat.isSymbolicLink()) {
      if (isDarwinCanonicalSystemSymlinkSync(current)) continue;
      throw new Error("Agent log directory must not be a symlink");
    }
    if (!stat.isDirectory()) {
      throw new Error("Agent log parent path must be a directory");
    }
  }
  const pinned = pinDirSync(normalized);
  if (hardenMode && process.platform !== "win32") {
    const fd = openSync(pinned.canonicalPath, OPEN_DIR_FLAGS);
    try {
      const fdStat = fstatSync(fd, { bigint: true });
      if (
        !fdStat.isDirectory() ||
        fdStat.dev !== pinned.dev ||
        fdStat.ino !== pinned.ino
      ) {
        throw new Error("Agent log directory identity changed");
      }
      fchmodSync(fd, LOG_DIRECTORY_MODE);
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure while unwinding.
      }
    }
  }
  return pinned;
};

const assertRegularSingleLinkStat = (stat) => {
  if (stat.isSymbolicLink()) {
    throw new Error("Agent log file must not be a symlink");
  }
  if (!stat.isFile()) {
    throw new Error("Agent log file must be a regular file");
  }
  if (stat.nlink !== 1n) {
    throw new Error("Agent log file must not be hard-linked");
  }
};

const verifyLinuxFdDentrySync = (fd, expectedCanonicalPath) => {
  if (process.platform !== "linux") return;
  let fdLink;
  try {
    fdLink = readlinkSync(`/proc/self/fd/${String(fd)}`);
  } catch {
    throw new Error("Agent log Linux fd confinement check failed");
  }
  if (fdLink !== expectedCanonicalPath) {
    throw new Error("Agent log open file descriptor escaped confined path");
  }
};

const hardenConfinedFileModeSync = (pinnedDir, filePath, expectedStat) => {
  if (process.platform === "win32") return;
  verifyPinnedDirSync(pinnedDir);
  const expectedCanonical = path.join(
    pinnedDir.canonicalPath,
    path.basename(filePath),
  );
  let fd;
  try {
    fd = openSync(filePath, OPEN_READ_NOFOLLOW_FLAGS);
  } catch (error) {
    if (isErrno(error, "ELOOP") || isErrno(error, "ENXIO")) {
      throw new Error("Agent log rotated file is not a safe regular file", {
        cause: error,
      });
    }
    throw error;
  }
  try {
    const fdStat = fstatSync(fd, { bigint: true });
    assertRegularSingleLinkStat(fdStat);
    if (fdStat.dev !== expectedStat.dev || fdStat.ino !== expectedStat.ino) {
      throw new Error("Agent log rotated file identity mismatch");
    }
    verifyLinuxFdDentrySync(fd, expectedCanonical);
    verifyPinnedDirSync(pinnedDir);
    fchmodSync(fd, LOG_FILE_MODE);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close failure while unwinding.
    }
  }
};

const assertSafeAgentSegment = (agentId) => {
  if (
    typeof agentId !== "string" ||
    agentId.length === 0 ||
    agentId === "." ||
    agentId === ".." ||
    agentId.includes("/") ||
    agentId.includes("\\") ||
    hasAsciiControlChars(agentId)
  ) {
    throw new Error("Agent log segment is invalid");
  }
};

const rotateIfRequired = (
  pinnedDir,
  filePath,
  incomingBytes,
  maximumBytes,
  maximumFiles,
) => {
  verifyPinnedDirSync(pinnedDir);
  let fileStat;
  try {
    fileStat = lstatSync(filePath, { bigint: true });
  } catch (error) {
    if (isErrno(error, "ENOENT")) return;
    throw error;
  }
  assertRegularSingleLinkStat(fileStat);
  const currentBytes = Number(fileStat.size);
  if (currentBytes === 0 || currentBytes + incomingBytes <= maximumBytes) {
    return;
  }

  for (let index = maximumFiles - 1; index >= 1; index -= 1) {
    verifyPinnedDirSync(pinnedDir);
    const source = index === 1 ? filePath : `${filePath}.${index - 1}`;
    const destination = `${filePath}.${index}`;

    let destStat;
    try {
      destStat = lstatSync(destination, { bigint: true });
      assertRegularSingleLinkStat(destStat);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }

    if (index === maximumFiles - 1 && destStat) {
      verifyPinnedDirSync(pinnedDir);
      unlinkSync(destination);
    }

    let sourceStat;
    try {
      sourceStat = lstatSync(source, { bigint: true });
    } catch (error) {
      if (isErrno(error, "ENOENT")) continue;
      throw error;
    }
    assertRegularSingleLinkStat(sourceStat);
    verifyPinnedDirSync(pinnedDir);
    renameSync(source, destination);
    hardenConfinedFileModeSync(pinnedDir, destination, sourceStat);
  }

  if (maximumFiles === 1) {
    verifyPinnedDirSync(pinnedDir);
    const recheck = lstatSync(filePath, { bigint: true });
    assertRegularSingleLinkStat(recheck);
    if (recheck.dev !== fileStat.dev || recheck.ino !== fileStat.ino) {
      throw new Error("Agent log file changed concurrently before rotation");
    }
    unlinkSync(filePath);
  }
};

const appendConfinedLogLineSync = (pinnedDir, filePath, payloadBuf) => {
  verifyPinnedDirSync(pinnedDir);
  const expectedCanonical = path.join(
    pinnedDir.canonicalPath,
    path.basename(filePath),
  );

  let preStat;
  try {
    preStat = lstatSync(filePath, { bigint: true });
    assertRegularSingleLinkStat(preStat);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
  }
  verifyPinnedDirSync(pinnedDir);

  let fd;
  try {
    fd = openSync(filePath, OPEN_APPEND_FLAGS, LOG_FILE_MODE);
  } catch (error) {
    if (isErrno(error, "ELOOP")) {
      throw new Error("Agent log file must not be a symlink", { cause: error });
    }
    if (isErrno(error, "ENXIO")) {
      throw new Error("Agent log file must be a regular file", {
        cause: error,
      });
    }
    throw error;
  }

  try {
    const fdStat = fstatSync(fd, { bigint: true });
    assertRegularSingleLinkStat(fdStat);
    if (preStat && (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino)) {
      throw new Error("Agent log file changed concurrently during open");
    }

    verifyLinuxFdDentrySync(fd, expectedCanonical);
    verifyPinnedDirSync(pinnedDir);

    const postStat = lstatSync(filePath, { bigint: true });
    assertRegularSingleLinkStat(postStat);
    if (postStat.dev !== fdStat.dev || postStat.ino !== fdStat.ino) {
      throw new Error("Agent log file identity changed after open");
    }
    verifyPinnedDirSync(pinnedDir);

    if (process.platform !== "win32") {
      fchmodSync(fd, LOG_FILE_MODE);
    }

    let offset = 0;
    while (offset < payloadBuf.byteLength) {
      const written = writeSync(
        fd,
        payloadBuf,
        offset,
        payloadBuf.byteLength - offset,
      );
      if (written <= 0) {
        throw new Error("Agent log short write");
      }
      offset += written;
    }
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close failure while unwinding.
    }
  }
};

export const writeLocalLine = ({
  root,
  agentId,
  line,
  maximumBytes,
  maximumFiles,
}) => {
  if (typeof root !== "string" || !root.trim() || hasAsciiControlChars(root)) {
    throw new Error("Agent log root must be a valid path");
  }
  const resolvedRoot = path.resolve(root);
  ensureConfinedDirSync(resolvedRoot, false);
  let targetDir;
  if (agentId !== undefined) {
    assertSafeAgentSegment(agentId);
    const agentsDir = path.join(resolvedRoot, "agents");
    ensureConfinedDirSync(agentsDir, true);
    targetDir = path.join(agentsDir, agentId);
  } else {
    targetDir = path.join(resolvedRoot, "system");
  }
  const pinnedDir = ensureConfinedDirSync(targetDir, true);
  const filePath = path.join(pinnedDir.parentDir, "events.ndjson");
  const payloadBuf = Buffer.from(line, "utf8");
  rotateIfRequired(
    pinnedDir,
    filePath,
    payloadBuf.byteLength,
    maximumBytes,
    maximumFiles,
  );
  appendConfinedLogLineSync(pinnedDir, filePath, payloadBuf);
};

if (parentPort) {
  parentPort.on("message", (records) => {
    let failed = 0;
    for (const record of records) {
      try {
        writeLocalLine(record);
      } catch {
        failed += 1;
      }
    }
    parentPort.postMessage({ failed });
  });
}
