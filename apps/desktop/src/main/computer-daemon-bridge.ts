import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";

export interface DesktopBridgeRuntimeProxy {
  readonly https_proxy?: string;
  readonly http_proxy?: string;
  readonly no_proxy?: string;
}

// The child process seam; tests use a fake child.
export interface DaemonChild {
  // reason is the last line the daemon wrote to stderr, which names why a
  // daemon that failed to start exited.
  onExit(listener: (code: number | null, reason?: string) => void): void;
  // Fires ONLY when the underlying spawned OS process actually exits (never on
  // a detached bridge socket connect timeout while the child is still alive).
  onProcessExit?(listener: (code: number | null) => void): void;
  // One line the daemon wrote to stdout or the desktop control socket.
  onLine(listener: (line: string) => void): void;
  // Writes one line to the daemon's stdin or desktop control socket; a daemon
  // that already exited drops it.
  write(line: string): void;
  // Writes one line immediately ONLY when the transport is already connected
  // and writable, returning false without queuing otherwise.
  writeImmediate?(line: string): boolean;
  // Requests graceful shutdown (closes stdin in stdio mode, or sends shutdown
  // over the desktop control socket in socket mode).
  stop(): void;
  kill(): void;
  // OS process ID of the spawned child when available (used as launch proof
  // on explicit restarts).
  readonly pid?: number;
  // Transport mode; omitted defaults to "stdio" for existing test doubles.
  readonly mode?: "stdio" | "socket";
  // Detaches from a socket-managed daemon without terminating it (used on
  // update restarts so active sessions stay online across shell restarts).
  detach?(): Promise<void> | void;
}

export interface AttachDesktopSocketOptions {
  readonly connectTimeoutMs?: number;
  readonly features?: readonly string[];
  readonly expectedUid?: number;
  readonly stopGraceMs?: number;
  readonly tokenPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly runtimeProxy?: DesktopBridgeRuntimeProxy;
}
export type AttachDesktopSocket = (
  socketPath: string,
  options?: AttachDesktopSocketOptions,
) => Promise<DaemonChild | undefined>;

// The stdio features this Desktop offers the daemon in its hello line.
export const DAEMON_FEATURES = ["permissions.v1"];
// Wire protocol version advertised on the desktop-bridge control socket.
export const DESKTOP_BRIDGE_PROTOCOL_VERSION = 1;
export const MIN_COMPATIBLE_BRIDGE_PROTOCOL_VERSION = 0;

export const DESKTOP_BRIDGE_SOCKET_NAME = "desktop-bridge.sock";
export const DESKTOP_BRIDGE_TOKEN_NAME = "desktop-bridge.token";
export const DESKTOP_BRIDGE_WINDOWS_PIPE_PREFIX =
  "\\\\.\\pipe\\linger-desktop-bridge-";
const DESKTOP_BRIDGE_WINDOWS_PIPE_DIGEST_LEN = 32;
const WINDOWS_NAMED_PIPE_PATTERN = /^\\\\\.\\pipe\\[^\\/\0\r\n]+$/i;
const DESKTOP_BRIDGE_MAX_SOCKET_PATH_BYTES = 100;
const DESKTOP_BRIDGE_FALLBACK_DIR_PREFIX = "lx-db-";
const DESKTOP_BRIDGE_HOME_DIR_PREFIX = ".lx-db-";
const DESKTOP_BRIDGE_DIGEST_HEX_LEN = 16;
const DESKTOP_BRIDGE_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
export const ATTACH_CONNECT_TIMEOUT_MS = 1_500;
export const ATTACH_STATUS_TIMEOUT_MS = 2_000;
export const SPAWN_SOCKET_CONNECT_TIMEOUT_MS = 15_000;
export const DETACH_FLUSH_TIMEOUT_MS = 300;
// After stdin closes the daemon cancels its tasks and exits; this bounds it
// below the module stop timeout.
export const STOP_GRACE_MS = 4_000;

export interface DesktopBridgeSocketPathOptions {
  readonly platform?: NodeJS.Platform;
  readonly uid?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly tmpDir?: string;
}

export function stripWinExtendedPathPrefix(value: string): string {
  if (value.startsWith("\\\\?\\UNC\\") || value.startsWith("\\\\?\\unc\\")) {
    return `\\\\${value.slice(8)}`;
  }
  if (value.startsWith("\\\\?\\")) {
    return value.slice(4);
  }
  return value;
}

function isWindowsDriveOrUncPath(value: string): boolean {
  const cleaned = stripWinExtendedPathPrefix(value);
  return /^[a-zA-Z]:[\\/]/.test(cleaned) || cleaned.startsWith("\\\\");
}

function stripNonRootTrailingSlashes(normalizedPosixPath: string): string {
  let out = normalizedPosixPath;
  while (out.length > 1 && out.endsWith("/") && !/^[a-zA-Z]:\/$/.test(out)) {
    out = out.slice(0, -1);
  }
  return out;
}

function nativeRealpathSync(target: string): string {
  const realpathFn =
    process.platform === "win32" && typeof realpathSync.native === "function"
      ? realpathSync.native
      : realpathSync;
  return stripWinExtendedPathPrefix(realpathFn(target));
}

export function isWindowsNamedPipePath(socketPath: string): boolean {
  return WINDOWS_NAMED_PIPE_PATTERN.test(socketPath);
}

export function desktopBridgeTokenPath(
  socketPath: string,
  stateDirectory?: string,
): string {
  if (isWindowsNamedPipePath(socketPath)) {
    const trimmedState = stateDirectory?.trim();
    if (!trimmedState) return "";
    return isWindowsDriveOrUncPath(trimmedState) && process.platform !== "win32"
      ? path.win32.join(trimmedState, DESKTOP_BRIDGE_TOKEN_NAME)
      : path.join(path.resolve(trimmedState), DESKTOP_BRIDGE_TOKEN_NAME);
  }
  return path.join(
    path.dirname(path.resolve(socketPath)),
    DESKTOP_BRIDGE_TOKEN_NAME,
  );
}

export function defaultEffectiveUid(): number {
  return process.geteuid?.() ?? process.getuid?.() ?? 0;
}

function hasControlChars(value: string): boolean {
  return value.includes("\0") || value.includes("\r") || value.includes("\n");
}

function validatePrivateOwnedBaseDir(
  rawDir: string | undefined,
  expectedUid: number,
  requireOwnerOnly: boolean,
): string | undefined {
  if (!rawDir || hasControlChars(rawDir) || !path.isAbsolute(rawDir)) {
    return undefined;
  }
  const cleaned = path.resolve(rawDir);
  if (cleaned === path.dirname(cleaned)) return undefined;
  let info: Stats;
  try {
    info = lstatSync(cleaned);
  } catch {
    return undefined;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
  if (info.uid !== expectedUid) return undefined;
  const mask = requireOwnerOnly ? 0o077 : 0o022;
  if ((info.mode & mask) !== 0) return undefined;
  return cleaned;
}

function validateSafeFallbackTmpRoot(
  rawTmp: string | undefined,
  expectedUid: number,
): string | undefined {
  if (!rawTmp || hasControlChars(rawTmp) || !path.isAbsolute(rawTmp)) {
    return undefined;
  }
  const cleaned = path.resolve(rawTmp);
  if (cleaned === path.dirname(cleaned)) return undefined;
  let info: Stats;
  try {
    info = statSync(cleaned);
  } catch {
    return undefined;
  }
  if (!info.isDirectory()) return undefined;
  const ownerPrivate = info.uid === expectedUid && (info.mode & 0o077) === 0;
  const stickyDir = (info.mode & 0o1000) !== 0;
  if (!ownerPrivate && !stickyDir) return undefined;
  return cleaned;
}

function isReusablePrivateSubdir(dir: string, expectedUid: number): boolean {
  let info: Stats;
  try {
    info = lstatSync(dir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return false;
  if (info.uid !== expectedUid) return false;
  return (info.mode & 0o077) === 0;
}

// Computes the private control bridge address for Desktop <-> Daemon control:
// - Windows: Owner-ACL Named Pipe `\\.\pipe\linger-desktop-bridge-<sha256[:32]>`
// - macOS/Linux: Unix domain socket mirroring Go's desktopBridgeSocketPath()
//   priority chain and digest format:
//   1. <stateDir>/desktop-bridge.sock when within the 100-byte sun_path budget
//   2. $XDG_RUNTIME_DIR/lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock (owned, 0700)
//   3. $TMPDIR/lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock (owned, 0700)
//   4. $HOME/.lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock (owned, non-group/world-writable)
//   5. Last-resort sticky/private tmpDir/lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock
//      when the subdirectory either does not exist or is an owned 0700 non-symlink directory.
export function desktopBridgeSocketPath(
  stateDirectory: string,
  options?: DesktopBridgeSocketPathOptions,
): string | undefined {
  const platform = options?.platform ?? process.platform;
  if (platform === "win32") {
    const trimmed = stateDirectory.trim();
    if (!trimmed || hasControlChars(trimmed)) return undefined;
    const cleaned = stripWinExtendedPathPrefix(trimmed);
    const absolute =
      process.platform === "win32"
        ? path.resolve(cleaned)
        : isWindowsDriveOrUncPath(cleaned)
          ? path.win32.resolve(cleaned)
          : path.resolve(cleaned);
    const normalized = stripNonRootTrailingSlashes(
      absolute.replace(/\\/g, "/").toLowerCase(),
    );
    const digest = createHash("sha256")
      .update(normalized)
      .digest("hex")
      .slice(0, DESKTOP_BRIDGE_WINDOWS_PIPE_DIGEST_LEN);
    return `${DESKTOP_BRIDGE_WINDOWS_PIPE_PREFIX}${digest}`;
  }
  const absolute = path.resolve(stateDirectory);
  const colocated = path.join(absolute, DESKTOP_BRIDGE_SOCKET_NAME);
  if (Buffer.byteLength(colocated) <= DESKTOP_BRIDGE_MAX_SOCKET_PATH_BYTES) {
    return colocated;
  }
  const uid = options?.uid ?? defaultEffectiveUid();
  if (!Number.isInteger(uid) || uid < 0) return undefined;
  const env = options?.env ?? process.env;
  const digest = createHash("sha256")
    .update(absolute)
    .digest("hex")
    .slice(0, DESKTOP_BRIDGE_DIGEST_HEX_LEN);
  const subDir = `${DESKTOP_BRIDGE_FALLBACK_DIR_PREFIX}${String(uid)}-${digest}`;
  const homeSubDir = `${DESKTOP_BRIDGE_HOME_DIR_PREFIX}${String(uid)}-${digest}`;

  const xdgDir = validatePrivateOwnedBaseDir(env.XDG_RUNTIME_DIR, uid, true);
  if (xdgDir) {
    const candidate = path.join(xdgDir, subDir, DESKTOP_BRIDGE_SOCKET_NAME);
    if (Buffer.byteLength(candidate) <= DESKTOP_BRIDGE_MAX_SOCKET_PATH_BYTES) {
      return candidate;
    }
  }
  const privateTmpDir = validatePrivateOwnedBaseDir(env.TMPDIR, uid, true);
  if (privateTmpDir) {
    const candidate = path.join(
      privateTmpDir,
      subDir,
      DESKTOP_BRIDGE_SOCKET_NAME,
    );
    if (Buffer.byteLength(candidate) <= DESKTOP_BRIDGE_MAX_SOCKET_PATH_BYTES) {
      return candidate;
    }
  }
  const homeDir = validatePrivateOwnedBaseDir(env.HOME, uid, false);
  if (homeDir) {
    const candidate = path.join(
      homeDir,
      homeSubDir,
      DESKTOP_BRIDGE_SOCKET_NAME,
    );
    if (Buffer.byteLength(candidate) <= DESKTOP_BRIDGE_MAX_SOCKET_PATH_BYTES) {
      return candidate;
    }
  }

  const tmpRoot = validateSafeFallbackTmpRoot(options?.tmpDir ?? "/tmp", uid);
  if (tmpRoot) {
    const candidateParent = path.join(tmpRoot, subDir);
    const candidate = path.join(candidateParent, DESKTOP_BRIDGE_SOCKET_NAME);
    if (
      Buffer.byteLength(candidate) <= DESKTOP_BRIDGE_MAX_SOCKET_PATH_BYTES &&
      isReusablePrivateSubdir(candidateParent, uid)
    ) {
      return candidate;
    }
  }
  return undefined;
}

export interface ParsedDaemonStatus {
  readonly type: "status";
  readonly gateway_state?: string;
  readonly active_operations?: number;
  readonly executing_operations?: number;
  readonly active_model_invokes?: number;
  readonly active_gateway_requests?: number;
  readonly local_model_busy_ids?: readonly string[];
  readonly herdr_core_working_ids?: readonly string[];
  readonly herdr_core_watch_online?: boolean;
  readonly computer_use_apps?: unknown;
  readonly pid?: number;
  readonly executable_path?: string;
  readonly binary_sha256?: string;
  readonly app_version?: string;
  readonly daemon_version?: string;
  readonly computer_id?: string;
  readonly bridge_protocol_version?: number;
}

export function parseStatusFrame(line: string): ParsedDaemonStatus | undefined {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || parsed.type !== "status")
      return undefined;
    return {
      type: "status",
      ...(typeof parsed.gateway_state === "string"
        ? { gateway_state: parsed.gateway_state }
        : {}),
      ...(typeof parsed.active_operations === "number"
        ? { active_operations: parsed.active_operations }
        : {}),
      ...(typeof parsed.executing_operations === "number"
        ? { executing_operations: parsed.executing_operations }
        : {}),
      ...(typeof parsed.active_model_invokes === "number"
        ? { active_model_invokes: parsed.active_model_invokes }
        : {}),
      ...(typeof parsed.active_gateway_requests === "number"
        ? { active_gateway_requests: parsed.active_gateway_requests }
        : {}),
      ...(Array.isArray(parsed.local_model_busy_ids)
        ? {
            local_model_busy_ids: parsed.local_model_busy_ids.filter(
              (id): id is string =>
                typeof id === "string" && id.trim().length > 0,
            ),
          }
        : {}),
      ...(Array.isArray(parsed.herdr_core_working_ids)
        ? {
            herdr_core_working_ids: parsed.herdr_core_working_ids.filter(
              (id): id is string =>
                typeof id === "string" && id.trim().length > 0,
            ),
          }
        : {}),
      ...(typeof parsed.herdr_core_watch_online === "boolean"
        ? { herdr_core_watch_online: parsed.herdr_core_watch_online }
        : {}),
      ...(parsed.computer_use_apps !== undefined
        ? { computer_use_apps: parsed.computer_use_apps }
        : {}),
      ...(typeof parsed.pid === "number" &&
      Number.isFinite(parsed.pid) &&
      Math.trunc(parsed.pid) > 1
        ? { pid: Math.trunc(parsed.pid) }
        : {}),
      ...(typeof parsed.executable_path === "string"
        ? { executable_path: parsed.executable_path }
        : {}),
      ...(typeof parsed.binary_sha256 === "string"
        ? { binary_sha256: parsed.binary_sha256 }
        : {}),
      ...(typeof parsed.app_version === "string"
        ? { app_version: parsed.app_version }
        : {}),
      ...(typeof parsed.daemon_version === "string"
        ? { daemon_version: parsed.daemon_version }
        : {}),
      ...(typeof parsed.computer_id === "string"
        ? { computer_id: parsed.computer_id }
        : {}),
      ...(typeof parsed.bridge_protocol_version === "number" &&
      Number.isInteger(parsed.bridge_protocol_version) &&
      parsed.bridge_protocol_version >= 0
        ? { bridge_protocol_version: parsed.bridge_protocol_version }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export function canonicalPath(filePath: string): string {
  const cleaned = stripWinExtendedPathPrefix(filePath);
  const resolved =
    process.platform !== "win32" && isWindowsDriveOrUncPath(cleaned)
      ? path.win32.resolve(cleaned)
      : path.resolve(cleaned);
  try {
    return nativeRealpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Normalizes a filesystem path for cross-process comparisons (such as
 * `isPathInsideRoots`, GC lease matching, and attached-binary identity checks).
 *
 * On Windows, uses `realpathSync.native` (`GetFinalPathNameByHandleW`) to expand
 * 8.3 short paths (`RUNNER~1`, `JOHNDO~1`, `PROGRA~1`) and junctions, strips
 * extended-length `\\?\` prefixes, unifies path separators to `/`, strips
 * non-root trailing slashes, and folds case so TS comparisons match Go's
 * `filepath.EvalSymlinks()`.
 */
export function canonicalPathForComparison(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const cleaned = stripWinExtendedPathPrefix(filePath);
  const isWinPath =
    platform === "win32" &&
    (process.platform === "win32" || isWindowsDriveOrUncPath(cleaned));
  const pathOps = isWinPath ? path.win32 : path;
  const abs = pathOps.resolve(cleaned);
  let resolved = abs;
  if (process.platform === "win32" || !isWindowsDriveOrUncPath(cleaned)) {
    try {
      resolved = nativeRealpathSync(abs);
    } catch {
      // Walk up to the deepest existing ancestor so macOS `/tmp -> /private/tmp`
      // symlinks and Windows 8.3 short-path parent directories still resolve
      // even if the leaf does not exist yet or was moved during a swap.
      const suffix: string[] = [];
      let cursor = abs;
      while (true) {
        const parent = pathOps.dirname(cursor);
        if (parent === cursor) break;
        suffix.unshift(pathOps.basename(cursor));
        cursor = parent;
        try {
          resolved = pathOps.join(nativeRealpathSync(cursor), ...suffix);
          break;
        } catch {
          // Keep walking up.
        }
      }
    }
  }
  if (platform === "win32") {
    return stripNonRootTrailingSlashes(
      stripWinExtendedPathPrefix(resolved).replace(/\\/g, "/").toLowerCase(),
    );
  }
  return platform === "darwin" ? resolved.toLowerCase() : resolved;
}

export async function computeFileSha256(
  filePath: string,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", () => resolve(undefined));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export function isSafeExecutablePath(
  filePath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): filePath is string {
  if (typeof filePath !== "string") return false;
  if (
    filePath.length === 0 ||
    filePath.length > 4096 ||
    hasControlChars(filePath)
  ) {
    return false;
  }
  const cleaned = stripWinExtendedPathPrefix(filePath);
  const isAbs =
    platform === "win32"
      ? isWindowsDriveOrUncPath(cleaned) || path.isAbsolute(cleaned)
      : path.isAbsolute(cleaned);
  if (!isAbs) return false;
  return !cleaned.split(/[\\/]/).includes("..");
}

export type DaemonRestartResult = { readonly launchedPid?: number } | void;

export function positiveChildPid(pid: number | undefined): number | undefined {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0
    ? pid
    : undefined;
}

export function childPidProp(pid: number | undefined): {
  readonly pid?: number;
} {
  const safe = positiveChildPid(pid);
  return safe !== undefined ? { pid: safe } : {};
}

export function isSafeKillableChildPid(pid: number | undefined): pid is number {
  return (
    typeof pid === "number" &&
    Number.isInteger(pid) &&
    pid > 1 &&
    pid !== process.pid
  );
}

export type PrivateSocketValidation =
  | { readonly ok: true; readonly parentDir: string }
  | { readonly ok: false; readonly reason: string; readonly code?: string };

export function validatePrivateSocketPath(
  socketPath: string,
  expectedUid = defaultEffectiveUid(),
): PrivateSocketValidation {
  if (!socketPath || hasControlChars(socketPath)) {
    return { ok: false, reason: "invalid socket path" };
  }
  if (isWindowsNamedPipePath(socketPath)) {
    // Windows Named Pipes live in the kernel pipe namespace rather than the
    // filesystem; never call lstatSync/unlinkSync/chmod on them. Access control
    // is enforced by the kernel Owner-only DACL plus the 256-bit auth token.
    return { ok: true, parentDir: "" };
  }
  const resolvedSocket = path.resolve(socketPath);
  const parentDir = path.dirname(resolvedSocket);
  let parentInfo: Stats;
  try {
    parentInfo = lstatSync(parentDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      reason: "socket parent directory inaccessible",
      ...(code ? { code } : {}),
    };
  }
  if (parentInfo.isSymbolicLink()) {
    return {
      ok: false,
      reason: "socket parent directory must not be a symlink",
    };
  }
  if (!parentInfo.isDirectory()) {
    return { ok: false, reason: "socket parent path is not a directory" };
  }
  if (parentInfo.uid !== expectedUid) {
    return {
      ok: false,
      reason: "socket parent directory is not owned by current user",
    };
  }
  if ((parentInfo.mode & 0o077) !== 0) {
    return {
      ok: false,
      reason: "socket parent directory permissions are too broad",
    };
  }

  let sockInfo: Stats;
  try {
    sockInfo = lstatSync(resolvedSocket);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      reason: "socket inaccessible",
      ...(code ? { code } : {}),
    };
  }
  if (sockInfo.isSymbolicLink()) {
    return { ok: false, reason: "socket path must not be a symlink" };
  }
  if (!sockInfo.isSocket()) {
    return { ok: false, reason: "socket path is not a Unix domain socket" };
  }
  if (sockInfo.uid !== expectedUid) {
    return { ok: false, reason: "socket is not owned by current user" };
  }
  if ((sockInfo.mode & 0o077) !== 0) {
    return { ok: false, reason: "socket permissions are too broad" };
  }
  return { ok: true, parentDir };
}

export function readDesktopBridgeToken(
  tokenPath: string,
  expectedUid = defaultEffectiveUid(),
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!tokenPath || hasControlChars(tokenPath)) return undefined;
  const resolvedToken = path.resolve(tokenPath);
  const parentDir = path.dirname(resolvedToken);
  try {
    const parentInfo = lstatSync(parentDir);
    if (
      parentInfo.isSymbolicLink() ||
      !parentInfo.isDirectory() ||
      (platform !== "win32" &&
        (parentInfo.uid !== expectedUid || (parentInfo.mode & 0o077) !== 0))
    ) {
      return undefined;
    }
    if (platform === "win32") {
      const tokenInfo = lstatSync(resolvedToken);
      if (tokenInfo.isSymbolicLink() || !tokenInfo.isFile()) {
        return undefined;
      }
    }
  } catch {
    return undefined;
  }

  let fd: number | undefined;
  try {
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(resolvedToken, flags);
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (platform !== "win32" &&
        (info.uid !== expectedUid || (info.mode & 0o077) !== 0)) ||
      info.size <= 0 ||
      info.size > 4096
    ) {
      return undefined;
    }
    const buf = Buffer.alloc(info.size);
    const bytesRead = readSync(fd, buf, 0, info.size, 0);
    if (bytesRead <= 0) return undefined;
    const token = buf.subarray(0, bytesRead).toString("utf8").trim();
    if (!DESKTOP_BRIDGE_TOKEN_PATTERN.test(token)) return undefined;
    return token;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export async function waitForSocketRemoval(
  socketPath: string,
  timeoutMs: number,
  tokenPath?: string,
): Promise<boolean> {
  const probePath = isWindowsNamedPipePath(socketPath)
    ? tokenPath && !isWindowsNamedPipePath(tokenPath)
      ? tokenPath
      : undefined
    : socketPath;
  if (!probePath) return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    try {
      lstatSync(probePath);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 25);
      timer.unref?.();
    });
  }
  try {
    lstatSync(probePath);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export function removeStaleSocketQuietly(
  socketPath: string,
  expectedUid = defaultEffectiveUid(),
): void {
  if (isWindowsNamedPipePath(socketPath)) return;
  if (!validatePrivateSocketPath(socketPath, expectedUid).ok) return;
  try {
    unlinkSync(socketPath);
  } catch {
    // Already removed or inaccessible.
  }
}

export function flushDetachAndClose(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.destroyed) {
      resolve();
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (!socket.destroyed) socket.destroy();
      resolve();
    };
    timer = setTimeout(finish, DETACH_FLUSH_TIMEOUT_MS);
    timer.unref?.();
    socket.once("close", finish);
    socket.once("error", finish);
    try {
      if (socket.writable && !socket.writableEnded) {
        socket.end(`${JSON.stringify({ type: "detach" })}\n`, finish);
      } else {
        finish();
      }
    } catch {
      finish();
    }
  });
}

// Connects to an already-running Daemon's private Unix control socket.
// Strictly validates parent directory and socket ownership/permissions and
// authenticates with the 0600 handshake token file before returning a handle.
// Cleans up a verified stale socket (ECONNREFUSED) and returns undefined
// whenever no healthy authorized Daemon is listening.
export const attachDesktopBridgeSocket: AttachDesktopSocket = async (
  socketPath,
  options,
) => {
  const platform = options?.platform ?? process.platform;
  const expectedUid = options?.expectedUid ?? defaultEffectiveUid();
  const isNamedPipe = isWindowsNamedPipePath(socketPath);
  if (!isNamedPipe && !validatePrivateSocketPath(socketPath, expectedUid).ok) {
    return undefined;
  }
  const tokenPath = options?.tokenPath ?? desktopBridgeTokenPath(socketPath);
  if (!tokenPath) return undefined;
  const authToken = readDesktopBridgeToken(tokenPath, expectedUid, platform);
  if (!authToken) return undefined;

  const timeoutMs = options?.connectTimeoutMs ?? ATTACH_CONNECT_TIMEOUT_MS;
  const stopGraceMs = options?.stopGraceMs ?? STOP_GRACE_MS;
  const features = options?.features ? [...options.features] : [];
  const socket = await new Promise<Socket | undefined>((resolve) => {
    let settled = false;
    const conn = createConnection(socketPath);
    const finish = (result: Socket | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.removeListener("connect", onConnect);
      conn.removeListener("error", onError);
      resolve(result);
    };
    const onConnect = (): void => finish(conn);
    const onError = (error: NodeJS.ErrnoException): void => {
      conn.destroy();
      if (!isNamedPipe && error.code === "ECONNREFUSED") {
        removeStaleSocketQuietly(socketPath, expectedUid);
      }
      finish(undefined);
    };
    const timer = setTimeout(() => {
      conn.destroy();
      finish(undefined);
    }, timeoutMs);
    timer.unref?.();
    conn.once("connect", onConnect);
    conn.once("error", onError);
  });
  if (!socket) return undefined;

  const lines: ((line: string) => void)[] = [];
  const queuedLines: string[] = [];
  const exits: ((code: number | null, reason?: string) => void)[] = [];
  let detached = false;
  let stopping = false;
  let shutdownSent = false;
  let exited: { code: number | null; reason?: string } | undefined;

  const notifyExit = (code: number | null, reason?: string): void => {
    if (exited || detached) return;
    exited = { code, ...(reason ? { reason } : {}) };
    for (const listener of exits.splice(0))
      listener(exited.code, exited.reason);
  };

  socket.on("error", () => {});
  const rl = createInterface({ input: socket });
  rl.on("line", (line) => {
    if (detached) return;
    if (line.startsWith("{")) {
      if (lines.length === 0) queuedLines.push(line);
      else for (const listener of [...lines]) listener(line);
    }
  });
  socket.once("close", () => {
    rl.close();
    if (detached) return;
    if (stopping) {
      void waitForSocketRemoval(socketPath, stopGraceMs, tokenPath).then(
        (removed) =>
          notifyExit(
            removed ? 0 : null,
            removed ? undefined : "desktop bridge socket removal timed out",
          ),
      );
      return;
    }
    notifyExit(null, "desktop bridge socket closed");
  });

  // Authenticate immediately on connect before the Daemon promotes this peer.
  socket.write(
    `${JSON.stringify({
      type: "hello",
      auth_token: authToken,
      bridge_protocol_version: DESKTOP_BRIDGE_PROTOCOL_VERSION,
      features,
      ...(options?.runtimeProxy ? { runtime_proxy: options.runtimeProxy } : {}),
    })}\n`,
  );

  return {
    mode: "socket",
    onExit: (listener) => {
      if (exited) listener(exited.code, exited.reason);
      else exits.push(listener);
    },
    onLine: (listener) => {
      lines.push(listener);
      if (lines.length === 1 && queuedLines.length > 0) {
        for (const line of queuedLines.splice(0)) listener(line);
      }
    },
    write: (line) => {
      if (detached || socket.destroyed || !socket.writable) return;
      try {
        const parsed = JSON.parse(line) as { type?: unknown };
        if (parsed.type === "shutdown") shutdownSent = true;
      } catch {
        // Non-JSON line forwarded as-is.
      }
      socket.write(`${line}\n`);
    },
    writeImmediate: (line) => {
      if (detached || exited || socket.destroyed || !socket.writable) {
        return false;
      }
      socket.write(`${line}\n`);
      return true;
    },
    stop: () => {
      if (detached || stopping) return;
      stopping = true;
      if (!shutdownSent && !socket.destroyed && socket.writable) {
        shutdownSent = true;
        socket.write(`${JSON.stringify({ type: "shutdown" })}\n`);
      }
      if (socket.destroyed) {
        void waitForSocketRemoval(socketPath, stopGraceMs, tokenPath).then(
          (removed) =>
            notifyExit(
              removed ? 0 : null,
              removed ? undefined : "desktop bridge socket removal timed out",
            ),
        );
      }
    },
    kill: () => {
      // Never send OS signals to a self-reported PID learned from an attached
      // socket; request shutdown over the authenticated channel and close it.
      if (detached) return;
      stopping = true;
      if (!shutdownSent && !socket.destroyed && socket.writable) {
        shutdownSent = true;
        socket.write(`${JSON.stringify({ type: "shutdown" })}\n`);
      }
      rl.close();
      if (!socket.destroyed) socket.destroy();
      notifyExit(null);
    },
    detach: async () => {
      if (detached) return;
      detached = true;
      rl.close();
      exits.length = 0;
      await flushDetachAndClose(socket);
    },
  };
};
