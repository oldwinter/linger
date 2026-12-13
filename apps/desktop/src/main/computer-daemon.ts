import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { finished } from "node:stream";

import {
  localModelsConfig,
  localmodelsToolFromEnvironment,
  type LocalmodelsComputerTool,
} from "@linger/local-installation/localmodels-computer";
import { windowsTreeTermination } from "@linger/local-installation/process";
import { mergeCaseInsensitiveEnv } from "@linger/local-installation/service-proxy";

import type { RuntimeState } from "../shared/api.js";
import type {
  ComputerCredential,
  CredentialStore,
} from "./computer-credential.js";
import type { DesktopConfig } from "./config.js";
import { NetworkActivityBridge } from "./network-activity.js";
import {
  applyDevLocalmodelsEnvironment,
  ensureDevLocalmodelsDirectories,
} from "./dev-localmodels.js";
import {
  createRotatingLogStream,
  type RotatingLogStreamOptions,
} from "./log.js";
import type {
  ComputerUseApp,
  Module,
  ModuleContext,
  StopReason,
} from "./modules.js";
export type { ComputerUseApp };
import {
  SYSTEM_PERMISSION_IDS,
  type SystemPermissions,
} from "./system-permissions.js";
import { processProxyEnv } from "./system-proxy.js";

// The child process seam; tests use a fake child.
export interface DaemonChild {
  // reason is the last line the daemon wrote to stderr, which names why a
  // daemon that failed to start exited.
  onExit(listener: (code: number | null, reason?: string) => void): void;
  // One line the daemon wrote to stdout or the desktop control socket.
  onLine(listener: (line: string) => void): void;
  // Writes one line to the daemon's stdin or desktop control socket; a daemon
  // that already exited drops it.
  write(line: string): void;
  // Requests graceful shutdown (closes stdin in stdio mode, or sends shutdown
  // over the desktop control socket in socket mode).
  stop(): void;
  kill(): void;
  // Transport mode; omitted defaults to "stdio" for existing test doubles.
  readonly mode?: "stdio" | "socket";
  // Detaches from a socket-managed daemon without terminating it (used on
  // update restarts so active sessions stay online across shell restarts).
  detach?(): Promise<void> | void;
}
export interface SpawnDaemonLaunchOptions {
  readonly desktopSocket?: string;
}
export type SpawnDaemon = (
  configFile: string,
  env: Record<string, string>,
  launchOptions?: SpawnDaemonLaunchOptions,
) => DaemonChild;

export interface AttachDesktopSocketOptions {
  readonly connectTimeoutMs?: number;
  readonly features?: readonly string[];
  readonly expectedUid?: number;
  readonly stopGraceMs?: number;
}
export type AttachDesktopSocket = (
  socketPath: string,
  options?: AttachDesktopSocketOptions,
) => Promise<DaemonChild | undefined>;

export interface DaemonAttachTelemetry {
  readonly attached: boolean;
  readonly detachedDaemonsKept: number;
  readonly keptActiveOperations: number;
  readonly pendingBinaryRotation: boolean;
  readonly recordedAt?: string;
}

interface HostDriver {
  readonly socket: string;
  start(ctx: ModuleContext): Promise<void>;
  stop(): Promise<void>;
}

export interface ComputerDaemonOptions {
  readonly createEmbeddedDriver?: (selected: () => boolean) => HostDriver;
  readonly spawn: SpawnDaemon;
  readonly credentials: CredentialStore;
  // Holds the daemon config and, under state/, its own state.
  readonly directory: string;
  // The bundled teamhub CLI, so runtimes reply with a matching version.
  readonly teamhubCliDirectory?: string;
  // The approval card names the computer; setup may leave the name unset.
  readonly defaultDisplayName?: string;
  // The daemon's environment. Resolving the login shell takes a moment, so
  // the first launch waits for it instead of the app start.
  readonly env?:
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>;
  // The app's own macOS permissions, which the daemon asks about over stdio.
  // Only set on macOS; without it the daemon gets no hello and reports the
  // permissions as unknown.
  readonly permissions?: Pick<
    SystemPermissions,
    "status" | "prompt" | "openSettings"
  >;
  // Quits and starts the app again, for a Screen Recording grant to apply.
  readonly relaunch?: () => void;
  // Gives the given directories and the files directly in them an owner-only
  // ACL before the first launch. Only set on Windows, where Node's file modes
  // do nothing and the daemon refuses a config other users could read.
  readonly protect?: (directories: readonly string[]) => Promise<void>;
  // Development override pointing the daemon's localmodels runner at a local
  // llm-inference-lab checkout, even when connecting directly to `pnpm dev`.
  readonly devLocalmodels?: LocalmodelsComputerTool;
  // Resolves OS system proxy settings (fixed or PAC, e.g. Windows WinINET)
  // into standard HTTP_PROXY / HTTPS_PROXY / NO_PROXY when the environment has
  // no explicit HTTPS_PROXY.
  readonly resolveProxy?: (url: string) => Promise<string>;
  // Overrides the graceful shutdown wait before SIGKILL (STOP_GRACE_MS by default).
  readonly stopGraceMs?: number;
  // Overrides the hard fallback wait after SIGKILL (KILL_FALLBACK_MS by default).
  readonly killFallbackMs?: number;
  // Enables detached Unix control socket mode on macOS/Linux (attach-first,
  // detach on update restart, and idle binary rotation). Ignored on Windows.
  readonly detachedSocket?: boolean;
  // Explicit desktop bridge socket path override (defaults to
  // `<stateDir>/desktop-bridge.sock` or a short hashed fallback in `/tmp`).
  readonly desktopSocketPath?: string;
  // Seam for attaching to an already running desktop bridge socket in tests.
  readonly attachSocket?: AttachDesktopSocket;
  // Expected daemon binary path for this Desktop shell build (used to detect
  // outdated binaries on attach and schedule an idle rotation).
  readonly expectedDaemonExecutable?: string;
  // Expected Linger app version for this Desktop shell build.
  readonly expectedAppVersion?: string;
  // Optional SHA-256 override (or lazy resolver) for the expected daemon binary.
  readonly expectedBinarySha256?: string | (() => Promise<string | undefined>);
  // Bounds how long attach-first waits for the first status frame on a live socket.
  readonly attachStatusTimeoutMs?: number;
  // Minimum acceptable desktop-bridge protocol version when attaching to a
  // surviving detached Daemon (defaults to 0 so pre-protocol-versioned Daemons
  // remain attachable across a first upgrade hop; negative values are rejected).
  readonly minBridgeProtocolVersion?: number;
  // When true, an attached outdated Daemon emits `computer.binary_rotation_pending`
  // for `DeferredBackgroundUpgradeCoordinator` instead of rotating independently.
  readonly deferBinaryRotationToCoordinator?: boolean;
  // When true on macOS, asks the Go Daemon to host the signed embedded
  // `cua-driver` process directly instead of Electron holding its liveness pipe.
  readonly cuaDaemonHosted?: boolean;
  // Platform override for unit tests; defaults to process.platform.
  readonly platform?: NodeJS.Platform;
}

function parseComputerUseApps(raw: unknown): ComputerUseApp[] {
  if (!Array.isArray(raw)) return [];
  const apps: ComputerUseApp[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const bundleId =
      typeof record.bundle_id === "string" ? record.bundle_id.trim() : "";
    const pid =
      typeof record.pid === "number" && Number.isFinite(record.pid)
        ? Math.trunc(record.pid)
        : 0;
    const rawName =
      typeof record.app_name === "string" ? record.app_name.trim() : "";
    const appName = rawName || bundleId || (pid > 0 ? `PID ${pid}` : "");
    if (!appName && !bundleId && pid <= 0) continue;
    const windowIds = Array.isArray(record.window_ids)
      ? record.window_ids
          .filter(
            (id): id is number =>
              typeof id === "number" && Number.isFinite(id) && id > 0,
          )
          .map((id) => Math.trunc(id))
      : [];
    apps.push({ bundleId, appName, pid, windowIds });
  }
  return apps;
}

function sameComputerUseApps(
  left: readonly ComputerUseApp[],
  right: readonly ComputerUseApp[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.bundleId !== b.bundleId ||
      a.appName !== b.appName ||
      a.pid !== b.pid ||
      a.windowIds.length !== b.windowIds.length
    ) {
      return false;
    }
    for (let j = 0; j < a.windowIds.length; j++) {
      if (a.windowIds[j] !== b.windowIds[j]) return false;
    }
  }
  return true;
}

// The stdio features this Desktop offers the daemon in its hello line.
export const DAEMON_FEATURES = ["permissions.v1"];
// Wire protocol version advertised on the desktop-bridge control socket.
export const DESKTOP_BRIDGE_PROTOCOL_VERSION = 1;
export const MIN_COMPATIBLE_BRIDGE_PROTOCOL_VERSION = 0;

// Structured shutdown reason telling the daemon to cancel in-flight Operations
// with this reason before exiting when the user picks "Quit and Stop Tasks".
export const DAEMON_STOP_TASKS_SHUTDOWN_REASON = "desktop_quit_stop_tasks";
// Structured shutdown reason telling the daemon that active Operations are
// interrupted by an app update installation (not a user quit or removed Agent).
export const DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON = "update_install";
// Structured shutdown reason telling the daemon that the host app is restarting.
export const DAEMON_HOST_RESTART_SHUTDOWN_REASON = "host_restart";

// Structured shutdown reason used when rotating an attached Daemon to a newer
// binary once active operations become idle after an update.
export const DAEMON_BINARY_ROTATION_SHUTDOWN_REASON = "desktop_binary_rotation";

export const DESKTOP_BRIDGE_SOCKET_NAME = "desktop-bridge.sock";
export const DESKTOP_BRIDGE_TOKEN_NAME = "desktop-bridge.token";
const DESKTOP_BRIDGE_MAX_SOCKET_PATH_BYTES = 100;
const DESKTOP_BRIDGE_FALLBACK_DIR_PREFIX = "lx-db-";
const DESKTOP_BRIDGE_HOME_DIR_PREFIX = ".lx-db-";
const DESKTOP_BRIDGE_DIGEST_HEX_LEN = 16;
const DESKTOP_BRIDGE_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
export const ATTACH_CONNECT_TIMEOUT_MS = 1_500;
export const ATTACH_STATUS_TIMEOUT_MS = 2_000;
export const SPAWN_SOCKET_CONNECT_TIMEOUT_MS = 15_000;
const SPAWN_SOCKET_MAX_RECONNECT_ATTEMPTS = 5;
const SPAWN_SOCKET_RECONNECT_BASE_DELAY_MS = 100;
export const DETACH_FLUSH_TIMEOUT_MS = 300;
const DETACHED_LOG_MAX_BYTES = 10 * 1024 * 1024;
const DETACHED_LOG_MAX_ROTATIONS = 3;

export interface DesktopBridgeSocketPathOptions {
  readonly platform?: NodeJS.Platform;
  readonly uid?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly tmpDir?: string;
}

export function desktopBridgeTokenPath(socketPath: string): string {
  return path.join(
    path.dirname(path.resolve(socketPath)),
    DESKTOP_BRIDGE_TOKEN_NAME,
  );
}

function defaultEffectiveUid(): number {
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

// Computes the private Unix domain socket path for Desktop <-> Daemon control.
// Mirrors Go's desktopBridgeSocketPath() priority chain and digest format:
// 1. <stateDir>/desktop-bridge.sock when within the 100-byte sun_path budget
// 2. $XDG_RUNTIME_DIR/lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock (owned, 0700)
// 3. $TMPDIR/lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock (owned, 0700)
// 4. $HOME/.lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock (owned, non-group/world-writable)
// 5. Last-resort sticky/private tmpDir/lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock
//    when the subdirectory either does not exist or is an owned 0700 non-symlink directory.
export function desktopBridgeSocketPath(
  stateDirectory: string,
  options?: DesktopBridgeSocketPathOptions,
): string | undefined {
  const platform = options?.platform ?? process.platform;
  if (platform === "win32") return undefined;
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

interface ParsedDaemonStatus {
  readonly type: "status";
  readonly gateway_state?: string;
  readonly active_operations?: number;
  readonly active_model_invokes?: number;
  readonly computer_use_apps?: unknown;
  readonly pid?: number;
  readonly executable_path?: string;
  readonly binary_sha256?: string;
  readonly app_version?: string;
  readonly daemon_version?: string;
  readonly computer_id?: string;
  readonly bridge_protocol_version?: number;
}

function parseStatusFrame(line: string): ParsedDaemonStatus | undefined {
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
      ...(typeof parsed.active_model_invokes === "number"
        ? { active_model_invokes: parsed.active_model_invokes }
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

function canonicalPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

async function computeFileSha256(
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

function isSafeExecutablePath(
  filePath: string | undefined,
): filePath is string {
  if (typeof filePath !== "string") return false;
  if (
    filePath.length === 0 ||
    filePath.length > 4096 ||
    hasControlChars(filePath)
  ) {
    return false;
  }
  if (!path.isAbsolute(filePath)) return false;
  return !filePath.split(/[\\/]/).includes("..");
}

function isSafeKillableChildPid(pid: number | undefined): pid is number {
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
): string | undefined {
  if (!tokenPath || hasControlChars(tokenPath)) return undefined;
  const resolvedToken = path.resolve(tokenPath);
  const parentDir = path.dirname(resolvedToken);
  try {
    const parentInfo = lstatSync(parentDir);
    if (
      parentInfo.isSymbolicLink() ||
      !parentInfo.isDirectory() ||
      parentInfo.uid !== expectedUid ||
      (parentInfo.mode & 0o077) !== 0
    ) {
      return undefined;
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
      info.uid !== expectedUid ||
      (info.mode & 0o077) !== 0 ||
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

async function waitForSocketRemoval(
  socketPath: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    try {
      lstatSync(socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 25);
      timer.unref?.();
    });
  }
}

function removeStaleSocketQuietly(
  socketPath: string,
  expectedUid = defaultEffectiveUid(),
): void {
  if (!validatePrivateSocketPath(socketPath, expectedUid).ok) return;
  try {
    unlinkSync(socketPath);
  } catch {
    // Already removed or inaccessible.
  }
}

function flushDetachAndClose(socket: Socket): Promise<void> {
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
  const expectedUid = options?.expectedUid ?? defaultEffectiveUid();
  if (!validatePrivateSocketPath(socketPath, expectedUid).ok) return undefined;
  const authToken = readDesktopBridgeToken(
    desktopBridgeTokenPath(socketPath),
    expectedUid,
  );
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
      if (error.code === "ECONNREFUSED") {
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
      void waitForSocketRemoval(socketPath, stopGraceMs).finally(() =>
        notifyExit(0),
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
    stop: () => {
      if (detached || stopping) return;
      stopping = true;
      if (!shutdownSent && !socket.destroyed && socket.writable) {
        shutdownSent = true;
        socket.write(`${JSON.stringify({ type: "shutdown" })}\n`);
      }
      if (socket.destroyed) {
        void waitForSocketRemoval(socketPath, stopGraceMs).finally(() =>
          notifyExit(0),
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

interface PermissionRequest {
  readonly id: string;
  readonly op: unknown;
  readonly permission: unknown;
}

// The daemon reads the Gateway credential from this variable (gateway.token_env).
export const TOKEN_ENV = "LINGER_COMPUTER_TOKEN";

const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
// A daemon that stayed up this long resets the backoff.
const HEALTHY_AFTER_MS = 60_000;
// After this many consecutive attempts without a status line, setup stops
// waiting for the daemon and shows the reason.
export const FAILED_AFTER_EXITS = 3;
// After stdin closes the daemon cancels its tasks and exits; this bounds it
// below the module stop timeout.
export const STOP_GRACE_MS = 4_000;
// Hard fallback bound after SIGKILL / taskkill so a stuck process or inherited
// stdio descriptor can never deadlock #terminate() or #restart().
export const KILL_FALLBACK_MS = 2_000;
// Maximum time to drain daemon stdio into the log after child "exit" before
// destroying pipes kept open by grandchildren and firing onExit.
export const EXIT_DRAIN_MS = 1_000;

export const restartDelay = (failures: number): number =>
  Math.min(BACKOFF_START_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);

// The connection value of the status the SPA reads (ComputerStatus.bridge).
export const connectionState = (gatewayState: string): string => {
  switch (gatewayState) {
    case "connected":
      return "online";
    case "authentication-failed":
      return "auth_failed";
    case "identity-conflict":
      return "identity_conflict";
    case "upgrade-required":
      return "upgrade_required";
    default:
      return "connecting";
  }
};

export const RUNTIME_PATHS = {
  codex: "LINGER_CODEX_PATH",
  claude: "LINGER_CLAUDE_PATH",
  pi: "LINGER_PI_PATH",
  antigravity: "LINGER_ANTIGRAVITY_PATH",
} as const;

// The daemon's environment: the app's, with the runtime the local server's
// installer set up (its executables and profiles: CODEX_HOME,
// CLAUDE_CONFIG_DIR, PI_CODING_AGENT_DIR) in place of what was inherited.
// Windows names are case-insensitive, so an inherited "Codex_Home" goes too.
export const daemonEnvironment = (
  env: Readonly<Record<string, string>>,
  runtime: Readonly<Record<string, string>> | undefined,
  platformPath: typeof path = path,
): Record<string, string> => {
  const own = Object.entries(runtime ?? {}).filter(([, value]) =>
    platformPath.isAbsolute(value),
  );
  const names = new Set(own.map(([name]) => name.toUpperCase()));
  return {
    ...Object.fromEntries(
      Object.entries(env).filter(([name]) => !names.has(name.toUpperCase())),
    ),
    ...Object.fromEntries(own),
  };
};

// The Go daemon config (computerconfig.Load). Owners come from the
// credential's claims.
export const daemonConfig = (
  config: DesktopConfig,
  credential: ComputerCredential,
  options: {
    readonly directory: string;
    readonly teamhubCliDirectory?: string;
    readonly defaultDisplayName?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly platformPath?: typeof path;
    readonly cuaSocket?: string;
    readonly cuaDaemonHosted?: boolean;
  },
) => {
  const platformPath = options.platformPath ?? path;
  const runtimePaths: Record<string, string> = {};
  for (const [runtime, name] of Object.entries(RUNTIME_PATHS)) {
    const value = options.env?.[name];
    if (value && platformPath.isAbsolute(value)) runtimePaths[runtime] = value;
  }
  const localModels = localmodelsToolFromEnvironment(options.env, platformPath);
  return {
    runner_id: credential.computerId,
    display_name:
      config.displayName || options.defaultDisplayName || "LingerX Desktop",
    gateway: { url: credential.gatewayUrl, token_env: TOKEN_ENV },
    state_directory: platformPath.join(options.directory, "state"),
    ...(Object.keys(runtimePaths).length > 0
      ? { runtime_paths: runtimePaths }
      : {}),
    ...(config.preferredRuntime
      ? { preferred_runtime: config.preferredRuntime }
      : {}),
    workspace_grants: config.workspaceGrants.map((g) => ({
      grant_id: g.grantId,
      label: g.label,
      tenant_id: config.tenantId!,
      root_path: g.path,
      mode: g.access === "read_only" ? "read-only" : "workspace-write",
      scope: "owner",
    })),
    desktop: {
      ...(options.teamhubCliDirectory
        ? { teamhub_cli_directory: options.teamhubCliDirectory }
        : {}),
      ...(options.cuaSocket
        ? { cua_socket: options.cuaSocket }
        : options.cuaDaemonHosted
          ? { cua_daemon_hosted: true }
          : {}),
    },
    ...(localModels ? { local_models: localModelsConfig(localModels) } : {}),
  };
};

// Runs the Go daemon as a child while this computer is enrolled, restarts it
// with exponential backoff after a crash, and restarts it when the Computer,
// its name or its workspace grants change. It exits with the app.
export class ComputerDaemonModule implements Module {
  readonly name = "ComputerDaemon";
  readonly dependsOn = ["Config", "WorkspaceGrants"];
  readonly #options: ComputerDaemonOptions;
  #spawnOverride: SpawnDaemon | undefined;
  #teamhubCliOverride: string | undefined;
  #extraEnv: Readonly<Record<string, string>> | undefined;
  #ctx: ModuleContext | undefined;
  #child: DaemonChild | undefined;
  readonly networkActivity = new NetworkActivityBridge((message) =>
    this.#send(this.#child, message),
  );
  #driver?: HostDriver;
  #closingDriver?: Promise<void>;
  #state: RuntimeState = "stopped";
  #connection = "disconnected";
  #running = 0;
  #modelInvokes = 0;
  #computerUseApps: readonly ComputerUseApp[] = [];
  #failures = 0;
  #startedAt = 0;
  #retry: NodeJS.Timeout | undefined;
  #stopping = false;
  #pendingShutdownReason: string | undefined;
  #pendingReloadShutdownReason: string | undefined;
  #restartPending = false;
  #cancelIdleRestart?: () => void;
  #restarting: Promise<void> = Promise.resolve();
  #env: Readonly<Record<string, string>> | undefined;
  #failure: string | undefined;
  // Consecutive launches that never reported a status.
  #startFailures = 0;
  // Invalidates in-flight async launches when a restart or stop overtakes them.
  #launchGeneration = 0;
  // Set when attached to a live Daemon whose binary/version differs from this
  // Desktop shell; cleared once rotated to the new binary at idle.
  #pendingBinaryRotation = false;
  #attachedAppVersion: string | undefined;
  #attachedExecutablePath: string | undefined;
  #attachedBridgeProtocolVersion: number | undefined;
  #initialAttachSettled = false;
  #initialAttachDone: Promise<DaemonAttachTelemetry> = Promise.resolve({
    attached: false,
    detachedDaemonsKept: 0,
    keptActiveOperations: 0,
    pendingBinaryRotation: false,
  });
  #lastAttachTelemetry: DaemonAttachTelemetry = {
    attached: false,
    detachedDaemonsKept: 0,
    keptActiveOperations: 0,
    pendingBinaryRotation: false,
  };
  #expectedDaemonExecutable: string | undefined;
  #expectedAppVersion: string | undefined;
  #expectedBinarySha256Override:
    | string
    | (() => Promise<string | undefined>)
    | undefined;
  #cachedExpectedSha256:
    | { path: string; value: string | undefined }
    | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: ComputerDaemonOptions) {
    this.#options = options;
    this.#expectedDaemonExecutable = options.expectedDaemonExecutable;
    this.#expectedAppVersion = options.expectedAppVersion;
    this.#expectedBinarySha256Override = options.expectedBinarySha256;
  }

  state(): RuntimeState {
    return this.#state;
  }

  // True when attached to a pre-update Daemon waiting for active operations to
  // reach zero before smoothly rotating to the new binary.
  pendingBinaryRotation(): boolean {
    return this.#pendingBinaryRotation;
  }

  // Sanitized aggregate telemetry from the latest detached daemon re-attach.
  // Exposes only counts and booleans, never PIDs, stdout, env vars, or paths.
  getLastAttachTelemetry(): DaemonAttachTelemetry {
    return {
      ...this.#lastAttachTelemetry,
      pendingBinaryRotation: this.#pendingBinaryRotation,
    };
  }

  // True once the startup attach-first probe has settled (either attached to a
  // surviving detached Daemon or fell back to fresh launch).
  initialAttachSettled(): boolean {
    return this.#initialAttachSettled;
  }

  // Resolves once the startup attach-first probe has settled (either attached
  // to a surviving detached Daemon or fell back to fresh launch), bounded by
  // `timeoutMs` so startup callers never hang.
  async waitForInitialAttach(
    timeoutMs = 2_000,
  ): Promise<DaemonAttachTelemetry> {
    if (timeoutMs <= 0) return this.getLastAttachTelemetry();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.#initialAttachDone,
        new Promise<DaemonAttachTelemetry>((resolve) => {
          timer = setTimeout(
            () => resolve(this.getLastAttachTelemetry()),
            timeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  attachedAppVersion(): string | undefined {
    return this.#attachedAppVersion;
  }

  attachedExecutablePath(): string | undefined {
    return this.#attachedExecutablePath;
  }

  attachedBridgeProtocolVersion(): number | undefined {
    return this.#attachedBridgeProtocolVersion;
  }

  expectedAppVersion(): string | undefined {
    return this.#expectedAppVersion;
  }

  expectedDaemonExecutable(): string | undefined {
    return this.#expectedDaemonExecutable;
  }

  currentExecutablePath(): string | undefined {
    return this.#attachedExecutablePath ?? this.#expectedDaemonExecutable;
  }

  canDetachForUpdate(): boolean {
    return Boolean(this.#child?.detach);
  }

  // Rotates the live Daemon to the expected binary right now and waits for the
  // replacement launch to complete. Driven by DeferredBackgroundUpgradeCoordinator
  // after active work drains to zero (or on explicit user force-switch).
  async rotateToExpectedBinaryNow(): Promise<void> {
    if (this.#stopping || !this.#ctx) return;
    if (this.#cancelIdleRestart) {
      this.#cancelIdleRestart();
      this.#cancelIdleRestart = undefined;
      this.#restartPending = false;
    }
    this.#pendingBinaryRotation = true;
    this.#restart();
    await this.#restarting;
  }

  // Where the Go daemon stores its control socket / named pipe discovery
  // files and local instance state.
  stateDirectory(): string {
    return path.join(this.#options.directory, "state");
  }

  // Private Unix domain socket path for Desktop <-> Daemon control, or
  // undefined on Windows or when detached socket mode is disabled.
  desktopSocketPath(): string | undefined {
    if (!this.#useDesktopSocket()) return undefined;
    return (
      this.#options.desktopSocketPath ??
      desktopBridgeSocketPath(this.stateDirectory(), {
        platform: this.#platform(),
      })
    );
  }

  #platform(): NodeJS.Platform {
    return this.#options.platform ?? process.platform;
  }

  #useDesktopSocket(): boolean {
    return (
      this.#options.detachedSocket === true && this.#platform() !== "win32"
    );
  }

  // Operations the daemon is executing right now.
  running(): number {
    return this.#running;
  }

  // One-shot background model invocations the daemon is executing right now.
  modelInvokes(): number {
    return this.#modelInvokes;
  }

  // Desktop applications currently operated by active Computer Use tasks.
  computerUseApps(): readonly ComputerUseApp[] {
    return this.#computerUseApps;
  }

  // Stop ScreenCaptureKit overlays and tasks targeting this application.
  stopComputerUseApp(app: Pick<ComputerUseApp, "bundleId" | "pid">): void {
    this.#send(this.#child, {
      type: "computer_use.stop_app",
      bundle_id: app.bundleId,
      pid: app.pid,
    });
  }

  // Ask the daemon to stop all active Computer Use overlays and tasks.
  stopAllComputerUse(): void {
    this.#send(this.#child, { type: "computer_use.stop_all" });
  }

  // Engages a reversible admission drain fence on the live Daemon so active
  // work finishes while new Runs pause cleanly until the update installs.
  enterUpdateDrain(
    reason: string = DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
  ): void {
    this.#send(this.#child, { type: "drain_enter", reason });
  }

  // Lifts a reversible admission drain fence on the live Daemon.
  exitUpdateDrain(): void {
    this.#send(this.#child, { type: "drain_exit" });
  }

  // Engages the update drain fence and interrupts active Daemon work with a
  // structured update_install reason without terminating the Daemon process,
  // allowing InterruptedTaskWatchdog to auto-resume delegated Tasks and
  // keeping the Daemon reusable if pre-switch backup/rollback aborts.
  async interruptActiveForUpdate(
    reason: string = DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
    waitTimeoutMs = 3_000,
  ): Promise<void> {
    const child = this.#child;
    if (!child) return;
    this.#send(child, { type: "interrupt_for_update", reason });
    if (this.#running + this.#modelInvokes === 0 || !this.#ctx) return;
    const bus = this.#ctx.bus;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        offActivity();
        offModel();
        resolve();
      };
      const check = (): void => {
        if (this.#running + this.#modelInvokes === 0) finish();
      };
      const offActivity = bus.on("runtime.activity", check);
      const offModel = bus.on("runtime.model_activity", check);
      const timer = setTimeout(finish, Math.max(0, waitTimeoutMs));
      timer.unref?.();
      check();
    });
  }

  // online, connecting, auth_failed, upgrade_required, or disconnected
  // while no daemon runs.
  connection(): string {
    return this.#connection;
  }

  // Why the daemon fails before it reports a status, once it failed
  // FAILED_AFTER_EXITS times in a row.
  failure(): string | undefined {
    return this.#failure;
  }

  /**
   * V2 incremental update hook: swaps the daemon executable, teamhub-cli path,
   * and shared Node/tools env overrides, then gracefully restarts when idle.
   */
  reloadBinary(options: {
    readonly spawn: SpawnDaemon;
    readonly teamhubCliDirectory?: string;
    readonly extraEnv?: Readonly<Record<string, string>>;
    readonly whenIdle?: boolean;
    readonly shutdownReason?: string;
    readonly executablePath?: string;
    readonly appVersion?: string;
    readonly binarySha256?: string;
  }): void {
    this.#spawnOverride = options.spawn;
    if (options.teamhubCliDirectory !== undefined) {
      this.#teamhubCliOverride = options.teamhubCliDirectory;
    }
    if (options.extraEnv !== undefined) {
      this.#extraEnv = options.extraEnv;
    }
    if (options.executablePath !== undefined) {
      this.#expectedDaemonExecutable = options.executablePath;
      this.#cachedExpectedSha256 = undefined;
    }
    if (options.appVersion !== undefined) {
      this.#expectedAppVersion = options.appVersion;
    }
    if (options.binarySha256 !== undefined) {
      this.#expectedBinarySha256Override = options.binarySha256;
    }
    this.#pendingBinaryRotation = false;
    this.#pendingReloadShutdownReason = options.shutdownReason;
    this.#requestRestart(options.whenIdle ?? true);
  }

  // The localmodels --base-dir the daemon runs with, read from the same
  // environment it launches with; undefined until that environment resolves
  // or when it names no localmodels tool.
  localmodelsBaseDirectory(): string | undefined {
    if (!this.#env || !this.#ctx) return undefined;
    return localmodelsToolFromEnvironment(
      this.#launchEnvironment(this.#env, this.#ctx.config.get()),
    )?.baseDirectory;
  }

  #launchEnvironment(
    env: Readonly<Record<string, string>>,
    config: DesktopConfig,
  ): Record<string, string> {
    const baseEnv = daemonEnvironment(env, config.runtimeEnvironment);
    const envWithDev = this.#options.devLocalmodels
      ? applyDevLocalmodelsEnvironment(baseEnv, this.#options.devLocalmodels)
      : baseEnv;
    return {
      ...envWithDev,
      ...(this.#extraEnv ?? {}),
    };
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#unsubscribe.push(
      // A different (or no) computer identity applies at once.
      ctx.bus.on("computer.changed", () => this.#requestRestart(false)),
      // New folders or a new name wait for running tasks instead of
      // cancelling them.
      ctx.bus.on("grants.changed", () => this.#requestRestart(true)),
      ctx.bus.on("computer.renamed", () => this.#requestRestart(true)),
      ctx.bus.on("computer.runtime", () => this.#requestRestart(true)),
    );
    const env = this.#options.env ?? {};
    const protect = this.#protect();
    if (!(env instanceof Promise) && !protect) {
      this.#env = env;
    }
    const envReady = protect
      ? Promise.all([env, protect]).then(([resolved]) => resolved)
      : Promise.resolve(env);

    // Attempt detached socket attach immediately without waiting for loginShell
    // so BundleStore and LocalServer learn about active surviving tasks within
    // a few milliseconds on Shell restart.
    const socketPath = this.desktopSocketPath();
    if (socketPath) {
      const generation = ++this.#launchGeneration;
      const attachAttempt = this.#tryEarlyStartupAttach(
        socketPath,
        generation,
      ).finally(() => {
        this.#initialAttachSettled = true;
      });
      this.#initialAttachDone = attachAttempt.then(() =>
        this.getLastAttachTelemetry(),
      );
      void Promise.all([attachAttempt, envReady]).then(
        ([outcome, resolved]) => {
          this.#env = resolved;
          if (outcome === "fallback" && !this.#stopping && !this.#child) {
            void this.#launch({ allowAttach: false });
            return;
          }
          if (
            outcome === "attached" &&
            this.#pendingBinaryRotation &&
            !this.#options.deferBinaryRotationToCoordinator &&
            !this.#restartPending &&
            !this.#stopping
          ) {
            this.#requestRestart(true, { waitForModelInvokes: true });
          }
        },
      );
      return;
    }

    this.#initialAttachSettled = true;
    this.#initialAttachDone = Promise.resolve(this.getLastAttachTelemetry());
    if (!(env instanceof Promise) && !protect) {
      void this.#launch();
      return;
    }
    void envReady.then((resolved) => {
      this.#env = resolved;
      void this.#launch();
    });
  }

  async #tryEarlyStartupAttach(
    socketPath: string,
    generation: number,
  ): Promise<"attached" | "aborted" | "fallback"> {
    const ctx = this.#ctx;
    if (!ctx || this.#stopping || this.#child) return "aborted";
    const config = ctx.config.get();
    if (!config.computerId || !config.tenantId) return "fallback";
    const credential = this.#options.credentials.read();
    if (credential?.computerId !== config.computerId) return "fallback";
    const result = await this.#tryAttachExistingDaemon(
      socketPath,
      config.computerId,
      generation,
    );
    return result.outcome;
  }

  // A failed repair still launches the daemon: it then names the path it
  // refuses, which setup shows.
  #protect(): Promise<void> | undefined {
    const protect = this.#options.protect;
    if (!protect) return undefined;
    const started = Date.now();
    const directory = this.#options.directory;
    return protect([directory, path.join(directory, "state")]).then(
      () =>
        this.#ctx?.log.info("computer_daemon.protected", {
          ms: Date.now() - started,
        }),
      (error: unknown) =>
        this.#ctx?.log.warn("computer_daemon.protect_failed", {
          error: String(error),
        }),
    );
  }

  // Notifies the live Daemon to record the structured stop-tasks shutdown
  // reason and stop active Computer Use tasks WITHOUT closing the channel yet,
  // so local model unloading can still delegate through the live Daemon before
  // `stop()` terminates the Daemon process.
  prepareStopTasksOnQuit(): void {
    this.#stopping = true;
    this.#pendingShutdownReason = DAEMON_STOP_TASKS_SHUTDOWN_REASON;
    clearTimeout(this.#retry);
    if (this.#cancelIdleRestart) {
      this.#cancelIdleRestart();
      this.#cancelIdleRestart = undefined;
      this.#restartPending = false;
    }
    const child = this.#child;
    if (!child) return;
    this.#send(child, {
      type: child.mode === "socket" ? "prepare_shutdown" : "shutdown",
      reason: DAEMON_STOP_TASKS_SHUTDOWN_REASON,
    });
    this.#send(child, { type: "computer_use.stop_all" });
  }

  // Detaches from a socket-managed Daemon during an app update restart so
  // active sessions keep running uninterrupted until the new Desktop shell
  // reattaches. Falls back to normal termination in stdio mode (Windows).
  async detachForUpdate(): Promise<void> {
    this.#stopping = true;
    this.#launchGeneration += 1;
    this.#pendingBinaryRotation = false;
    this.#pendingShutdownReason = undefined;
    this.#pendingReloadShutdownReason = undefined;
    for (const off of this.#unsubscribe.splice(0)) off();
    clearTimeout(this.#retry);
    if (this.#cancelIdleRestart) {
      this.#cancelIdleRestart();
      this.#cancelIdleRestart = undefined;
      this.#restartPending = false;
    }
    const child = this.#child;
    if (!child) {
      await this.#waitDriver(this.#closeDriver());
      this.#setState("stopped");
      return;
    }
    if (!child.detach) {
      await this.#terminate(DAEMON_HOST_RESTART_SHUTDOWN_REASON);
      this.#setState("stopped");
      return;
    }
    this.#child = undefined;
    const closingDriver = this.#closeDriver();
    this.#setRunning(0);
    this.#setModelInvokes(0);
    this.#setComputerUseApps([]);
    this.#setConnection("disconnected");
    try {
      await child.detach();
      this.#ctx?.log.info("computer_daemon.detached_for_update");
    } catch (error) {
      this.#ctx?.log.warn("computer_daemon.detach_failed", {
        error: String(error),
      });
    }
    await this.#waitDriver(closingDriver);
    this.#setState("stopped");
  }

  async stop(reason?: StopReason): Promise<void> {
    if (
      reason === "update" &&
      !this.#pendingShutdownReason &&
      this.#child?.detach
    ) {
      await this.detachForUpdate();
      return;
    }
    this.#stopping = true;
    this.#pendingBinaryRotation = false;
    for (const off of this.#unsubscribe.splice(0)) off();
    clearTimeout(this.#retry);
    if (this.#cancelIdleRestart) {
      this.#cancelIdleRestart();
      this.#cancelIdleRestart = undefined;
      this.#restartPending = false;
    }
    const shutdownReason =
      this.#pendingShutdownReason ??
      (reason === "update" ? DAEMON_HOST_RESTART_SHUTDOWN_REASON : undefined);
    this.#pendingShutdownReason = undefined;
    this.#pendingReloadShutdownReason = undefined;
    await this.#terminate(shutdownReason);
    this.#setState("stopped");
  }

  // Stops the daemon for an explicit "Quit and Stop Tasks" or force-update
  // confirmation by sending a structured shutdown reason before closing stdin.
  async stopTasksAndTerminate(
    reason: string = DAEMON_STOP_TASKS_SHUTDOWN_REASON,
  ): Promise<void> {
    this.#stopping = true;
    this.#pendingBinaryRotation = false;
    for (const off of this.#unsubscribe.splice(0)) off();
    clearTimeout(this.#retry);
    if (this.#cancelIdleRestart) {
      this.#cancelIdleRestart();
      this.#cancelIdleRestart = undefined;
      this.#restartPending = false;
    }
    this.#pendingShutdownReason = undefined;
    this.#pendingReloadShutdownReason = undefined;
    await this.#terminate(reason);
    this.#setState("stopped");
  }

  // Events that arrive together (enrollment emits computer and grants
  // changes back to back) cause a single restart.
  #requestRestart(
    whenIdle: boolean,
    options?: { readonly waitForModelInvokes?: boolean },
  ): void {
    if (!whenIdle && this.#cancelIdleRestart) {
      this.#cancelIdleRestart();
      this.#cancelIdleRestart = undefined;
      this.#restartPending = false;
    }
    if (!this.#env || this.#restartPending) return;
    this.#restartPending = true;
    const waitForModelInvokes = options?.waitForModelInvokes === true;
    const isIdle = (): boolean =>
      waitForModelInvokes
        ? this.#running + this.#modelInvokes === 0
        : this.#running === 0;
    const restart = (): void => {
      this.#restartPending = false;
      this.#failures = 0;
      this.#startFailures = 0;
      this.#setFailure(undefined);
      this.#restart();
    };
    if (!whenIdle || isIdle()) {
      setImmediate(restart);
      return;
    }
    const checkIdle = (): void => {
      if (!isIdle()) return;
      cancel();
      restart();
    };
    const offActivity = this.#ctx!.bus.on("runtime.activity", checkIdle);
    const offModelActivity = waitForModelInvokes
      ? this.#ctx!.bus.on("runtime.model_activity", checkIdle)
      : undefined;
    const cancel = (): void => {
      offActivity();
      offModelActivity?.();
      this.#cancelIdleRestart = undefined;
    };
    this.#cancelIdleRestart = cancel;
    this.#unsubscribe.push(cancel);
  }

  // Restarts never overlap: the next daemon starts after the previous exited.
  #restart(): void {
    this.#restarting = this.#restarting
      .then(async () => {
        // An earlier restart can arm a retry while this one is queued.
        clearTimeout(this.#retry);
        const shutdownReason = this.#pendingBinaryRotation
          ? DAEMON_BINARY_ROTATION_SHUTDOWN_REASON
          : this.#pendingReloadShutdownReason;
        this.#pendingBinaryRotation = false;
        this.#pendingReloadShutdownReason = undefined;
        await this.#terminate(shutdownReason);
        await this.#launch({ allowAttach: false });
      })
      .catch((error: unknown) => {
        // A cycle that threw must not leave the chain rejected, or every
        // later restart would silently not run.
        this.#ctx?.log.warn("computer_daemon.restart_failed", {
          error: String(error),
        });
      });
  }

  #scheduleRetry(
    startFailure: string | undefined,
    log: (delay: number) => void,
  ): void {
    this.#failures += 1;
    const delay = restartDelay(this.#failures);
    this.#setState("crashed");
    log(delay);
    if (startFailure !== undefined) {
      this.#startFailures += 1;
      if (this.#startFailures >= FAILED_AFTER_EXITS)
        this.#setFailure(startFailure);
    }
    this.#retry = setTimeout(() => {
      void this.#launch();
    }, delay);
  }

  #closeDriver(): Promise<void> | undefined {
    const driver = this.#driver;
    if (!driver) return this.#closingDriver;
    this.#driver = undefined;
    this.#closingDriver = driver
      .stop()
      .catch((error: unknown) => {
        this.#ctx?.log.warn("computer_daemon.driver_stop_failed", {
          error: String(error),
        });
      })
      .finally(() => {
        this.#closingDriver = undefined;
      });
    return this.#closingDriver;
  }

  async #resolveExpectedBinarySha256(): Promise<string | undefined> {
    const override = this.#expectedBinarySha256Override;
    if (typeof override === "string") return override;
    if (typeof override === "function") {
      try {
        return await override();
      } catch {
        return undefined;
      }
    }
    const executable = this.#expectedDaemonExecutable;
    if (!executable) return undefined;
    const resolved = canonicalPath(executable);
    if (this.#cachedExpectedSha256?.path === resolved) {
      return this.#cachedExpectedSha256.value;
    }
    const digest = await computeFileSha256(resolved);
    this.#cachedExpectedSha256 = { path: resolved, value: digest };
    return digest;
  }

  async #isAttachedBinaryOutdated(
    status: ParsedDaemonStatus,
  ): Promise<boolean> {
    if (this.#expectedAppVersion) {
      const reportedVersion = status.app_version?.trim() ?? "";
      if (!reportedVersion || reportedVersion !== this.#expectedAppVersion) {
        return true;
      }
    }
    const expectedSha = await this.#resolveExpectedBinarySha256();
    if (expectedSha) {
      const reportedSha = status.binary_sha256?.trim().toLowerCase() ?? "";
      if (!reportedSha || reportedSha !== expectedSha.trim().toLowerCase()) {
        return true;
      }
    }
    if (this.#expectedDaemonExecutable) {
      if (!isSafeExecutablePath(status.executable_path)) {
        return true;
      }
      if (
        canonicalPath(status.executable_path) !==
        canonicalPath(this.#expectedDaemonExecutable)
      ) {
        return true;
      }
    }
    return false;
  }

  async #tryAttachExistingDaemon(
    socketPath: string,
    computerId: string,
    generation: number,
  ): Promise<
    | { readonly outcome: "attached"; readonly child: DaemonChild }
    | { readonly outcome: "aborted" }
    | { readonly outcome: "fallback" }
  > {
    const attach = this.#options.attachSocket ?? attachDesktopBridgeSocket;
    let attached: DaemonChild | undefined;
    try {
      attached = await attach(socketPath, {
        features: this.#options.permissions ? DAEMON_FEATURES : [],
      });
    } catch (error) {
      this.#ctx?.log.warn("computer_daemon.attach_failed", {
        error: String(error),
      });
      return { outcome: "fallback" };
    }
    if (!attached) return { outcome: "fallback" };
    if (
      this.#stopping ||
      this.#child ||
      generation !== this.#launchGeneration
    ) {
      await attached.detach?.();
      return { outcome: "aborted" };
    }

    const buffered: string[] = [];
    let liveForward = false;
    let resolveFirst!: (status: ParsedDaemonStatus | undefined) => void;
    const firstStatusPromise = new Promise<ParsedDaemonStatus | undefined>(
      (resolve) => {
        resolveFirst = resolve;
      },
    );
    let settledFirst = false;
    const finishFirst = (status: ParsedDaemonStatus | undefined): void => {
      if (settledFirst) return;
      settledFirst = true;
      clearTimeout(statusTimer);
      resolveFirst(status);
    };
    const statusTimeoutMs =
      this.#options.attachStatusTimeoutMs ?? ATTACH_STATUS_TIMEOUT_MS;
    const statusTimer = setTimeout(
      () => finishFirst(undefined),
      statusTimeoutMs,
    );
    statusTimer.unref?.();

    attached.onLine((line) => {
      if (liveForward) {
        this.#handleChildLine(attached, line);
        return;
      }
      buffered.push(line);
      const parsed = parseStatusFrame(line);
      if (parsed) finishFirst(parsed);
    });
    attached.onExit(() => {
      if (!settledFirst) finishFirst(undefined);
    });
    if (this.#options.permissions && this.#options.attachSocket) {
      this.#send(attached, { type: "hello", features: DAEMON_FEATURES });
    }

    const firstStatus = await firstStatusPromise;
    if (
      this.#stopping ||
      this.#child ||
      generation !== this.#launchGeneration
    ) {
      await attached.detach?.();
      return { outcome: "aborted" };
    }
    if (!firstStatus) {
      this.#ctx?.log.warn("computer_daemon.attach_timeout", {
        socket: socketPath,
      });
      await attached.detach?.();
      return { outcome: "fallback" };
    }
    const reportedComputerId = firstStatus.computer_id?.trim() ?? "";
    if (!reportedComputerId) {
      this.#ctx?.log.warn("computer_daemon.attach_missing_computer_id", {
        expected_computer_id: computerId,
      });
      await attached.detach?.();
      if (this.#stopping || generation !== this.#launchGeneration) {
        return { outcome: "aborted" };
      }
      return { outcome: "fallback" };
    }
    if (reportedComputerId !== computerId) {
      this.#ctx?.log.info("computer_daemon.attach_computer_mismatch", {
        daemon_computer_id: reportedComputerId,
        expected_computer_id: computerId,
      });
      await this.#terminateHandle(attached, "computer_changed");
      if (this.#stopping || generation !== this.#launchGeneration) {
        return { outcome: "aborted" };
      }
      return { outcome: "fallback" };
    }
    const minProtocol =
      this.#options.minBridgeProtocolVersion ??
      MIN_COMPATIBLE_BRIDGE_PROTOCOL_VERSION;
    const reportedProtocol = firstStatus.bridge_protocol_version ?? 0;
    if (reportedProtocol < minProtocol) {
      this.#ctx?.log.warn("computer_daemon.attach_protocol_incompatible", {
        daemon_protocol: reportedProtocol,
        min_protocol: minProtocol,
      });
      await attached.detach?.();
      if (this.#stopping || generation !== this.#launchGeneration) {
        return { outcome: "aborted" };
      }
      return { outcome: "fallback" };
    }

    this.#child = attached;
    this.#startedAt = Date.now();
    this.#pendingBinaryRotation = false;
    this.#attachedAppVersion = firstStatus.app_version?.trim() || undefined;
    this.#attachedExecutablePath = isSafeExecutablePath(
      firstStatus.executable_path,
    )
      ? firstStatus.executable_path
      : undefined;
    this.#attachedBridgeProtocolVersion = reportedProtocol;
    this.#wireChildExit(attached);
    liveForward = true;
    for (const line of buffered.splice(0)) {
      if (this.#child !== attached) break;
      this.#handleChildLine(attached, line);
    }
    if (this.#child !== attached || this.#stopping) {
      return { outcome: "aborted" };
    }
    this.#ctx?.log.info("computer_daemon.attached", {
      pid: firstStatus.pid,
      app_version: firstStatus.app_version,
      active_operations: this.#running,
      active_model_invokes: this.#modelInvokes,
      bridge_protocol_version: reportedProtocol,
    });

    const outdated = await this.#isAttachedBinaryOutdated(firstStatus);
    if (
      outdated &&
      this.#child === attached &&
      !this.#stopping &&
      generation === this.#launchGeneration
    ) {
      this.#pendingBinaryRotation = true;
      this.#ctx?.log.info("computer_daemon.binary_rotation_pending", {
        running: this.#running,
        model_invokes: this.#modelInvokes,
        daemon_pid: firstStatus.pid,
        daemon_version: firstStatus.app_version,
        expected_version: this.#expectedAppVersion,
      });
      this.#ctx?.bus.emit("computer.binary_rotation_pending");
      if (!this.#options.deferBinaryRotationToCoordinator) {
        this.#requestRestart(true, { waitForModelInvokes: true });
      }
    }
    const keptActiveOperations = Math.max(
      0,
      Math.trunc(
        typeof firstStatus.active_operations === "number" &&
          Number.isFinite(firstStatus.active_operations)
          ? firstStatus.active_operations
          : this.#running,
      ),
    );
    this.#lastAttachTelemetry = {
      attached: true,
      detachedDaemonsKept: 1,
      keptActiveOperations,
      pendingBinaryRotation: this.#pendingBinaryRotation,
      recordedAt: new Date().toISOString(),
    };
    return { outcome: "attached", child: attached };
  }

  async #launch(options?: { readonly allowAttach?: boolean }): Promise<void> {
    const generation = ++this.#launchGeneration;
    if (this.#closingDriver) await this.#closingDriver;
    if (
      this.#stopping ||
      this.#child ||
      this.#driver ||
      !this.#env ||
      generation !== this.#launchGeneration
    )
      return;
    const ctx = this.#ctx!;
    let child: DaemonChild;
    let startingDriver: HostDriver | undefined;
    try {
      const config = ctx.config.get();
      if (!config.computerId || !config.tenantId) {
        this.#setConnection("disconnected");
        this.#setState("stopped");
        return;
      }
      const credential = this.#options.credentials.read();
      if (credential?.computerId !== config.computerId) {
        // Reconnecting this computer stores a new credential.
        ctx.log.warn("computer_daemon.no_credential");
        this.#setConnection("auth_failed");
        this.#setState("stopped");
        return;
      }
      const socketPath = this.desktopSocketPath();
      if (socketPath && options?.allowAttach !== false) {
        const attached = await this.#tryAttachExistingDaemon(
          socketPath,
          config.computerId,
          generation,
        );
        if (attached.outcome !== "fallback") return;
      }
      let env = this.#launchEnvironment(this.#env, config);
      if (this.#options.resolveProxy) {
        const startedAt = Date.now();
        const directUrls = [
          credential.gatewayUrl,
          ...(config.serverUrl ? [config.serverUrl] : []),
        ];
        const proxy = await processProxyEnv(env, this.#options.resolveProxy, {
          directUrls,
        });
        if (
          this.#stopping ||
          this.#child ||
          this.#driver ||
          generation !== this.#launchGeneration
        )
          return;
        ctx.log.info("computer_daemon.system_proxy", {
          source: proxy.source,
          ms: Date.now() - startedAt,
        });
        env = mergeCaseInsensitiveEnv(env, proxy.env);
      }
      if (this.#options.devLocalmodels) {
        await ensureDevLocalmodelsDirectories(env);
        if (
          this.#stopping ||
          this.#child ||
          this.#driver ||
          generation !== this.#launchGeneration
        )
          return;
      }
      if (this.#options.createEmbeddedDriver) {
        const selected = (): boolean => {
          const current = ctx.config.get();
          return (
            this.#driver === driver &&
            !this.#stopping &&
            current.computerId === config.computerId &&
            current.tenantId === config.tenantId
          );
        };
        const driver = this.#options.createEmbeddedDriver(selected);
        startingDriver = driver;
        this.#driver = driver;
        await driver.start(ctx);
        if (this.#driver !== driver) return;
        if (
          !selected() ||
          this.#options.credentials.read()?.token !== credential.token
        ) {
          await this.#closeDriver();
          return;
        }
      }
      const configFile = this.#writeConfig(config, credential, env);
      this.#setState("starting");
      this.#setConnection("connecting");
      this.#startedAt = Date.now();
      this.#pendingBinaryRotation = false;
      this.#attachedAppVersion = undefined;
      this.#attachedExecutablePath = undefined;
      this.#attachedBridgeProtocolVersion = undefined;
      const spawnFn = this.#spawnOverride ?? this.#options.spawn;
      const launchEnv = {
        ...env,
        [TOKEN_ENV]: credential.token,
      };
      child = socketPath
        ? spawnFn(configFile, launchEnv, { desktopSocket: socketPath })
        : spawnFn(configFile, launchEnv);
    } catch (error) {
      if (startingDriver && this.#driver !== startingDriver) return;
      void this.#closeDriver();
      if (this.#stopping) return;
      this.#setConnection("disconnected");
      // Node's invalid argument message can include a credential from env.
      const reason =
        error instanceof Error &&
        "code" in error &&
        error.code === "ERR_INVALID_ARG_VALUE"
          ? "Invalid daemon launch argument (ERR_INVALID_ARG_VALUE)"
          : String(error);
      this.#scheduleRetry(reason, (delay) =>
        ctx.log.warn("computer_daemon.launch_failed", {
          error: reason,
          restart_in_ms: delay,
        }),
      );
      return;
    }
    this.#child = child;
    if (this.#options.permissions)
      this.#send(child, { type: "hello", features: DAEMON_FEATURES });
    child.onLine((line) => this.#handleChildLine(child, line));
    this.#wireChildExit(child);
  }

  #handleChildLine(child: DaemonChild, line: string): void {
    if (this.#child !== child) return;
    let status: {
      type?: unknown;
      id?: unknown;
      op?: unknown;
      permission?: unknown;
      gateway_state?: unknown;
      active_operations?: unknown;
      active_model_invokes?: unknown;
      computer_use_apps?: unknown;
      events?: unknown;
    };
    try {
      status = JSON.parse(line) as typeof status;
    } catch {
      return;
    }
    if (this.networkActivity.receive(status)) return;
    if (status.type === "permission.request") {
      if (typeof status.id === "string")
        void this.#answer(child, {
          id: status.id,
          op: status.op,
          permission: status.permission,
        });
      return;
    }
    if (status.type !== "status") return;
    this.#startFailures = 0;
    this.#setFailure(undefined);
    this.#setState("ready");
    if (typeof status.gateway_state === "string")
      this.#setConnection(connectionState(status.gateway_state));
    if (typeof status.active_operations === "number")
      this.#setRunning(status.active_operations);
    if (typeof status.active_model_invokes === "number")
      this.#setModelInvokes(status.active_model_invokes);
    this.#setComputerUseApps(parseComputerUseApps(status.computer_use_apps));
  }

  #wireChildExit(child: DaemonChild): void {
    const ctx = this.#ctx!;
    child.onExit((code, reason) => {
      if (this.#child !== child) return;
      this.#child = undefined;
      this.#pendingBinaryRotation = false;
      this.#attachedAppVersion = undefined;
      this.#attachedExecutablePath = undefined;
      this.#attachedBridgeProtocolVersion = undefined;
      void this.#closeDriver();
      this.#setRunning(0);
      this.#setModelInvokes(0);
      this.#setComputerUseApps([]);
      this.#setConnection("disconnected");
      if (this.#stopping) return;
      if (Date.now() - this.#startedAt >= HEALTHY_AFTER_MS) this.#failures = 0;
      const startFailure =
        this.#state === "ready"
          ? undefined
          : (reason ?? `exit code ${String(code)}`);
      this.#scheduleRetry(startFailure, (delay) =>
        ctx.log.warn("computer_daemon.exited", {
          code,
          restart_in_ms: delay,
          ...(reason ? { reason } : {}),
        }),
      );
    });
  }

  // Requests run independently; each writes its own complete response line.
  async #answer(child: DaemonChild, request: PermissionRequest): Promise<void> {
    const respond = (body: object): void =>
      void this.#send(child, {
        type: "permission.response",
        id: request.id,
        ...body,
      });
    const permissions = this.#options.permissions;
    if (!permissions) return respond({ ok: false, error: "unsupported" });
    const id = SYSTEM_PERMISSION_IDS.find((p) => p === request.permission);
    let step: () => Promise<unknown>;
    switch (request.op) {
      case "status":
        step = async () => {};
        break;
      case "prompt":
      case "open_settings":
        if (!id) return respond({ ok: false, error: "invalid_permission" });
        step =
          request.op === "prompt"
            ? () => permissions.prompt(id)
            : () => permissions.openSettings(id);
        break;
      case "relaunch":
        if (!this.#options.relaunch)
          return respond({ ok: false, error: "unsupported" });
        step = async () => {};
        break;
      default:
        return respond({ ok: false, error: "unsupported" });
    }
    try {
      await step();
      respond({ ok: true, permissions: permissions.status() });
    } catch (error) {
      this.#ctx?.log.warn("computer_daemon.permission_failed", {
        op: request.op,
        error: String(error),
      });
      return respond({ ok: false, error: "failed" });
    }
    // The daemon has its answer before the app quits and closes its stdin.
    if (request.op === "relaunch") this.#options.relaunch!();
  }

  #send(child: DaemonChild | undefined, message: object): boolean {
    if (!child) return false;
    try {
      child.write(JSON.stringify(message));
      return true;
    } catch (error) {
      this.#ctx?.log.warn("computer_daemon.write_failed", {
        error: String(error),
      });
      return false;
    }
  }

  async #waitDriver(closingDriver: Promise<void> | undefined): Promise<void> {
    if (!closingDriver) return;
    const killFallbackMs = this.#options.killFallbackMs ?? KILL_FALLBACK_MS;
    let driverTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        closingDriver,
        new Promise<void>((resolve) => {
          driverTimer = setTimeout(resolve, killFallbackMs);
          driverTimer.unref?.();
        }),
      ]);
    } finally {
      if (driverTimer !== undefined) clearTimeout(driverTimer);
    }
  }

  async #terminateHandle(
    child: DaemonChild,
    shutdownReason?: string,
  ): Promise<void> {
    const stopGraceMs = this.#options.stopGraceMs ?? STOP_GRACE_MS;
    const killFallbackMs = this.#options.killFallbackMs ?? KILL_FALLBACK_MS;
    await new Promise<void>((resolve) => {
      let settled = false;
      let graceTimer: NodeJS.Timeout | undefined;
      let killFallbackTimer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
          graceTimer = undefined;
        }
        if (killFallbackTimer !== undefined) {
          clearTimeout(killFallbackTimer);
          killFallbackTimer = undefined;
        }
        resolve();
      };
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        this.#ctx?.log.warn("computer_daemon.kill");
        child.kill();
        killFallbackTimer = setTimeout(() => {
          killFallbackTimer = undefined;
          this.#ctx?.log.warn("computer_daemon.kill_timeout", {
            grace_ms: stopGraceMs,
            kill_fallback_ms: killFallbackMs,
          });
          finish();
        }, killFallbackMs);
        killFallbackTimer.unref?.();
      }, stopGraceMs);
      graceTimer.unref?.();
      child.onExit(finish);
      if (shutdownReason) {
        this.#send(child, { type: "shutdown", reason: shutdownReason });
      } else if (child.mode === "socket") {
        this.#send(child, { type: "shutdown" });
      }
      child.stop();
    });
  }

  async #terminate(shutdownReason?: string): Promise<void> {
    this.#launchGeneration += 1;
    const closingDriver = this.#closeDriver();
    const child = this.#child;
    if (!child) return this.#waitDriver(closingDriver);
    this.#child = undefined;
    this.#setRunning(0);
    this.#setModelInvokes(0);
    this.#setComputerUseApps([]);
    this.#setConnection("disconnected");
    await this.#terminateHandle(child, shutdownReason);
    await this.#waitDriver(closingDriver);
  }

  #writeConfig(
    config: DesktopConfig,
    credential: ComputerCredential,
    env: Readonly<Record<string, string>>,
  ): string {
    const directory = this.#options.directory;
    mkdirSync(path.join(directory, "state"), { recursive: true, mode: 0o700 });
    const file = path.join(directory, "config.json");
    const staged = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(
      staged,
      JSON.stringify(
        daemonConfig(config, credential, {
          directory,
          cuaSocket: this.#driver?.socket,
          ...(!this.#driver?.socket && this.#options.cuaDaemonHosted
            ? { cuaDaemonHosted: true }
            : {}),
          ...((this.#teamhubCliOverride ?? this.#options.teamhubCliDirectory)
            ? {
                teamhubCliDirectory:
                  this.#teamhubCliOverride ?? this.#options.teamhubCliDirectory,
              }
            : {}),
          ...(this.#options.defaultDisplayName
            ? { defaultDisplayName: this.#options.defaultDisplayName }
            : {}),
          env,
        }),
        null,
        2,
      ),
      { mode: 0o600 },
    );
    renameSync(staged, file);
    return file;
  }

  #setFailure(failure: string | undefined): void {
    if (this.#failure === failure) return;
    this.#failure = failure;
    this.#ctx?.bus.emit("computer.failed", failure);
  }

  #setRunning(running: number): void {
    if (this.#running === running) return;
    this.#running = running;
    this.#ctx?.bus.emit("runtime.activity", running);
  }

  #setModelInvokes(modelInvokes: number): void {
    if (this.#modelInvokes === modelInvokes) return;
    this.#modelInvokes = modelInvokes;
    this.#ctx?.bus.emit("runtime.model_activity", modelInvokes);
  }

  #setComputerUseApps(apps: readonly ComputerUseApp[]): void {
    if (sameComputerUseApps(this.#computerUseApps, apps)) return;
    this.#computerUseApps = apps;
    this.#ctx?.bus.emit("computer_use.changed", apps);
  }

  #setConnection(connection: string): void {
    if (this.#connection === connection) return;
    this.#connection = connection;
    this.#ctx?.bus.emit("computer.connection", connection);
  }

  #setState(state: RuntimeState): void {
    if (this.#state === state) return;
    this.#state = state;
    this.#ctx?.bus.emit("runtime.state", state);
  }
}

// Starts the daemon executable with only the given environment. Its stderr
// (the daemon log) and any stdout that is not a status line go to logFile.
// A record of the daemon's log: Go's log package prefix, then the level.
const LOG_RECORD =
  /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? (?:DEBUG|INFO|WARN|ERROR)\b/;
// The first line of a Go runtime crash.
const GO_CRASH = /^(?:panic|fatal error): /;

export interface SpawnDaemonOptions extends RotatingLogStreamOptions {
  // Maximum time to drain stdio into the log after the daemon emits "exit"
  // before destroying pipes inherited by grandchildren and firing onExit.
  readonly exitDrainMs?: number;
  // Platform override for unit tests; defaults to process.platform.
  readonly platform?: NodeJS.Platform;
  // Child process spawner override for unit tests; defaults to node:child_process.spawn.
  readonly spawnProcess?: typeof spawn;
  // Bounds initial detached socket connection polling; defaults to SPAWN_SOCKET_CONNECT_TIMEOUT_MS.
  readonly connectTimeoutMs?: number;
  // Bounds automatic reconnect attempts after an unexpected socket close.
  readonly maxReconnectAttempts?: number;
  // Initial exponential backoff delay between automatic socket reconnect attempts.
  readonly reconnectBaseDelayMs?: number;
  // Expected UID override for socket/token ownership validation in unit tests.
  readonly expectedUid?: number;
}

function windowsSystemRoot(
  env: Readonly<Record<string, string | undefined>>,
): string {
  return (
    env.SystemRoot ||
    env.SYSTEMROOT ||
    env.WINDIR ||
    env.windir ||
    process.env.SystemRoot ||
    process.env.WINDIR ||
    "C:\\Windows"
  );
}

function rotateDetachedLogIfNeeded(
  logFile: string,
  maxBytes = DETACHED_LOG_MAX_BYTES,
  maxRotations = DETACHED_LOG_MAX_ROTATIONS,
): void {
  try {
    const info = lstatSync(logFile);
    if (!info.isFile() || info.size < maxBytes) return;
    for (let i = maxRotations; i >= 1; i--) {
      const from = i === 1 ? logFile : `${logFile}.${String(i - 1)}`;
      const to = `${logFile}.${String(i)}`;
      if (existsSync(from)) renameSync(from, to);
    }
  } catch {
    // Best-effort log rotation before launch.
  }
}

function readDetachedLogReason(
  logFile: string,
  startOffset: number,
): string | undefined {
  let fd: number | undefined;
  try {
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(logFile, flags);
    const info = fstatSync(fd);
    if (!info.isFile()) return undefined;
    const size = info.size;
    if (size <= startOffset) return undefined;
    const maxRead = 64 * 1024;
    const readFrom = Math.max(startOffset, size - maxRead);
    const length = size - readFrom;
    const buf = Buffer.alloc(length);
    const bytesRead = readSync(fd, buf, 0, length, readFrom);
    if (bytesRead <= 0) return undefined;
    let crashed = false;
    let reason: string | undefined;
    for (const rawLine of buf
      .subarray(0, bytesRead)
      .toString("utf8")
      .split(/\r?\n/)) {
      const text = rawLine.trim();
      if (!text || crashed || LOG_RECORD.test(text)) continue;
      crashed = GO_CRASH.test(text);
      reason = text.slice(0, 500);
    }
    return reason;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function spawnDetachedSocketDaemon(
  executable: string,
  logFile: string,
  configFile: string,
  env: Record<string, string>,
  desktopSocket: string,
  logOptions?: SpawnDaemonOptions,
): DaemonChild {
  const spawnProcess = logOptions?.spawnProcess ?? spawn;
  const expectedUid = logOptions?.expectedUid ?? defaultEffectiveUid();
  const connectTimeoutMs =
    logOptions?.connectTimeoutMs ?? SPAWN_SOCKET_CONNECT_TIMEOUT_MS;
  const maxReconnectAttempts =
    logOptions?.maxReconnectAttempts ?? SPAWN_SOCKET_MAX_RECONNECT_ATTEMPTS;
  const reconnectBaseDelayMs =
    logOptions?.reconnectBaseDelayMs ?? SPAWN_SOCKET_RECONNECT_BASE_DELAY_MS;
  const tokenPath = desktopBridgeTokenPath(desktopSocket);

  mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  rotateDetachedLogIfNeeded(
    logFile,
    logOptions?.maxFileBytes,
    logOptions?.maxRotations,
  );
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_APPEND |
    (fsConstants.O_NOFOLLOW ?? 0);
  const logFd = openSync(logFile, openFlags, 0o600);
  let logOffset = 0;
  try {
    logOffset = fstatSync(logFd).size;
  } catch {
    logOffset = 0;
  }
  let child: ReturnType<typeof spawn>;
  try {
    child = spawnProcess(
      executable,
      ["--config", configFile, "--desktop-socket", desktopSocket],
      {
        cwd: path.dirname(configFile),
        env,
        // Regular file descriptors for stdout/stderr (no pipes to Electron) so
        // detaching on update never triggers SIGPIPE in the Go daemon.
        stdio: ["ignore", logFd, logFd],
        detached: true,
        windowsHide: true,
      },
    );
  } finally {
    closeSync(logFd);
  }

  const lines: ((line: string) => void)[] = [];
  const queuedLines: string[] = [];
  const exits: ((code: number | null, reason?: string) => void)[] = [];
  const pendingWrites: string[] = [];
  let helloFeatures: string[] = [];
  let socket: Socket | undefined;
  let rl: ReturnType<typeof createInterface> | undefined;
  let connectTimer: NodeJS.Timeout | undefined;
  let preConnectStopTimer: NodeJS.Timeout | undefined;
  let detached = false;
  let stopping = false;
  let shutdownSent = false;
  let hasConnected = false;
  let reconnectAttempts = 0;
  let exited: { code: number | null; reason?: string } | undefined;
  let spawnError: string | undefined;

  const clearTimers = (): void => {
    if (connectTimer !== undefined) {
      clearTimeout(connectTimer);
      connectTimer = undefined;
    }
    if (preConnectStopTimer !== undefined) {
      clearTimeout(preConnectStopTimer);
      preConnectStopTimer = undefined;
    }
  };

  const notifyExit = (code: number | null, reason?: string): void => {
    if (exited || detached) return;
    clearTimers();
    rl?.close();
    rl = undefined;
    if (socket && !socket.destroyed) socket.destroy();
    socket = undefined;
    const effectiveReason = reason ?? readDetachedLogReason(logFile, logOffset);
    exited = { code, ...(effectiveReason ? { reason: effectiveReason } : {}) };
    for (const listener of exits.splice(0))
      listener(exited.code, exited.reason);
  };

  const onChildError = (error: Error): void => {
    if (detached) return;
    spawnError = `spawn failed: ${String(error)}`;
    notifyExit(null, spawnError);
  };
  const onChildExit = (code: number | null): void => {
    if (detached) return;
    notifyExit(code, spawnError);
  };
  child.once("error", onChildError);
  child.once("exit", onChildExit);

  const connectDeadline = Date.now() + connectTimeoutMs;

  const scheduleNextConnect = (delayMs: number): void => {
    if (detached || exited || connectTimer !== undefined) return;
    connectTimer = setTimeout(() => {
      connectTimer = undefined;
      attemptConnect();
    }, delayMs);
    connectTimer.unref?.();
  };

  const handleReconnectOrFail = (reason: string): void => {
    if (detached || exited || stopping) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      notifyExit(child.exitCode, reason);
      return;
    }
    if (!hasConnected) {
      if (Date.now() > connectDeadline) {
        notifyExit(null, "desktop bridge socket connect timeout");
        return;
      }
      scheduleNextConnect(50);
      return;
    }
    reconnectAttempts += 1;
    if (reconnectAttempts > maxReconnectAttempts) {
      notifyExit(null, reason);
      return;
    }
    const backoffMs =
      reconnectBaseDelayMs * 2 ** Math.max(0, reconnectAttempts - 1);
    scheduleNextConnect(backoffMs);
  };

  const attemptConnect = (): void => {
    if (detached || exited) return;
    if (!hasConnected && Date.now() > connectDeadline) {
      if (!stopping) notifyExit(null, "desktop bridge socket connect timeout");
      return;
    }
    if (!validatePrivateSocketPath(desktopSocket, expectedUid).ok) {
      handleReconnectOrFail("desktop bridge socket unavailable");
      return;
    }
    const authToken = readDesktopBridgeToken(tokenPath, expectedUid);
    if (!authToken) {
      handleReconnectOrFail("desktop bridge auth token unavailable");
      return;
    }
    const conn = createConnection(desktopSocket);
    let settled = false;
    conn.once("connect", () => {
      if (settled) return;
      settled = true;
      if (detached || exited) {
        conn.destroy();
        return;
      }
      if (preConnectStopTimer !== undefined) {
        clearTimeout(preConnectStopTimer);
        preConnectStopTimer = undefined;
      }
      socket = conn;
      conn.on("error", () => {});
      rl = createInterface({ input: conn });
      rl.on("line", (line) => {
        if (detached || exited) return;
        if (line.startsWith("{")) {
          if (parseStatusFrame(line)) {
            hasConnected = true;
            reconnectAttempts = 0;
          }
          if (lines.length === 0) queuedLines.push(line);
          else for (const listener of [...lines]) listener(line);
        }
      });
      conn.once("close", () => {
        rl?.close();
        rl = undefined;
        const wasCurrent = socket === conn;
        if (wasCurrent) socket = undefined;
        if (detached || stopping || exited || !wasCurrent) return;
        handleReconnectOrFail("desktop bridge socket closed");
      });
      if (conn.writable) {
        conn.write(
          `${JSON.stringify({
            type: "hello",
            auth_token: authToken,
            bridge_protocol_version: DESKTOP_BRIDGE_PROTOCOL_VERSION,
            features: helloFeatures,
          })}\n`,
        );
      }
      for (const queued of pendingWrites.splice(0)) {
        if (conn.writable) conn.write(`${queued}\n`);
      }
      if (stopping && !shutdownSent && conn.writable) {
        shutdownSent = true;
        conn.write(`${JSON.stringify({ type: "shutdown" })}\n`);
      }
    });
    conn.once("error", () => {
      if (settled) return;
      settled = true;
      conn.destroy();
      if (detached || exited) return;
      handleReconnectOrFail("desktop bridge socket closed");
    });
  };
  attemptConnect();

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
      if (detached || exited) return;
      let isHello = false;
      try {
        const parsed = JSON.parse(line) as {
          type?: unknown;
          features?: unknown;
        };
        if (parsed.type === "shutdown") shutdownSent = true;
        if (parsed.type === "hello") {
          isHello = true;
          if (Array.isArray(parsed.features)) {
            helloFeatures = parsed.features.filter(
              (feature): feature is string => typeof feature === "string",
            );
          }
        }
      } catch {
        // Forward non-JSON line as-is.
      }
      if (socket && !socket.destroyed && socket.writable) {
        socket.write(`${line}\n`);
      } else if (!isHello) {
        pendingWrites.push(line);
      }
    },
    stop: () => {
      if (detached || exited || stopping) return;
      stopping = true;
      if (socket && !socket.destroyed && socket.writable) {
        if (!shutdownSent) {
          shutdownSent = true;
          socket.write(`${JSON.stringify({ type: "shutdown" })}\n`);
        }
        return;
      }
      // Socket not yet connected: queue shutdown and fall back to SIGTERM if
      // the daemon is still initializing past a short grace window.
      if (!shutdownSent) {
        shutdownSent = true;
        pendingWrites.push(JSON.stringify({ type: "shutdown" }));
      }
      preConnectStopTimer = setTimeout(() => {
        preConnectStopTimer = undefined;
        if (detached || exited || socket) return;
        try {
          if (isSafeKillableChildPid(child.pid))
            process.kill(-child.pid, "SIGTERM");
          else child.kill("SIGTERM");
        } catch {
          try {
            child.kill("SIGTERM");
          } catch {
            // Already exited.
          }
        }
      }, 500);
      preConnectStopTimer.unref?.();
    },
    kill: () => {
      if (detached) return;
      clearTimers();
      rl?.close();
      if (socket && !socket.destroyed) socket.destroy();
      try {
        if (isSafeKillableChildPid(child.pid))
          process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }
    },
    detach: async () => {
      if (detached) return;
      detached = true;
      clearTimers();
      exits.length = 0;
      pendingWrites.length = 0;
      rl?.close();
      rl = undefined;
      child.removeListener("error", onChildError);
      child.removeListener("exit", onChildExit);
      child.unref?.();
      const activeSocket = socket;
      socket = undefined;
      if (activeSocket) {
        await flushDetachAndClose(activeSocket);
      }
    },
  };
}

export const spawnDaemon =
  (
    executable: string,
    logFile: string,
    logOptions?: SpawnDaemonOptions,
  ): SpawnDaemon =>
  (configFile, env, launchOptions) => {
    const platform = logOptions?.platform ?? process.platform;
    if (platform !== "win32" && launchOptions?.desktopSocket) {
      return spawnDetachedSocketDaemon(
        executable,
        logFile,
        configFile,
        env,
        launchOptions.desktopSocket,
        logOptions,
      );
    }
    const spawnProcess = logOptions?.spawnProcess ?? spawn;
    const exitDrainMs = logOptions?.exitDrainMs ?? EXIT_DRAIN_MS;
    mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    const child = spawnProcess(executable, ["--config", configFile], {
      cwd: path.dirname(configFile),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      // The daemon must lead its own process group, which it stops with its
      // runtimes. It still exits with the app: its stdin closes then.
      detached: platform !== "win32",
      windowsHide: true,
    });
    const log = createRotatingLogStream(logFile, logOptions);
    // A full disk can break the log while the daemon is still serving. Keep
    // consuming its output and reporting its status until it actually exits.
    log.on("error", () => {});
    const lines: ((line: string) => void)[] = [];
    const exits: ((code: number | null, reason?: string) => void)[] = [];
    let exiting = false;
    let exited: { code: number | null; reason?: string } | undefined;
    let reason: string | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    child.stderr.pipe(log, { end: false });
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    // The daemon prints why it stopped as its last line outside its log;
    // its log records (a timestamp, then the level) may come from any time
    // before. A Go runtime crash leads with its panic line, then a trace.
    let crashed = false;
    const stderrLines = createInterface({ input: child.stderr });
    stderrLines.on("line", (line) => {
      const text = line.trim();
      if (!text || crashed || LOG_RECORD.test(text)) return;
      crashed = GO_CRASH.test(text);
      reason = text.slice(0, 500);
    });
    const stdoutLines = createInterface({ input: child.stdout });
    stdoutLines.on("line", (line) => {
      if (line.startsWith("{")) for (const listener of lines) listener(line);
      else if (!log.destroyed && !log.writableEnded) log.write(`${line}\n`);
    });
    const exit = (code: number | null, destroyPipes = false): void => {
      if (exiting) return;
      exiting = true;
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      if (destroyPipes) {
        child.stderr.unpipe(log);
        stderrLines.close();
        stdoutLines.close();
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      }
      const result = { code, ...(reason ? { reason } : {}) };
      log.end();
      let logTimer: NodeJS.Timeout | undefined;
      const notify = (): void => {
        if (exited) return;
        exited = result;
        if (logTimer !== undefined) {
          clearTimeout(logTimer);
          logTimer = undefined;
        }
        for (const listener of exits.splice(0))
          listener(result.code, result.reason);
      };
      logTimer = setTimeout(() => {
        logTimer = undefined;
        if (!log.destroyed) log.destroy();
        notify();
      }, exitDrainMs);
      logTimer.unref?.();
      // Listeners hear of the exit once the log file holds everything the
      // daemon wrote, or once the log has failed or exceeded the drain cap.
      finished(log, () => {
        notify();
      });
    };
    // stdin errors when the daemon already exited; exit reports that.
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      reason = `spawn failed: ${String(error)}`;
      if (!log.destroyed && !log.writableEnded) log.write(`${reason}\n`);
      exit(null);
    });
    // If a grandchild inherits stdout/stderr pipes, "close" may never fire
    // after the daemon itself exits. Allow a bounded drain window after "exit"
    // before tearing down the pipes and resolving exit listeners.
    child.once("exit", (code) => {
      if (exiting || drainTimer !== undefined) return;
      drainTimer = setTimeout(() => {
        drainTimer = undefined;
        exit(code, true);
      }, exitDrainMs);
      drainTimer.unref?.();
    });
    // close follows exit once stdout and stderr are drained into the log.
    child.on("close", (code) => exit(code));
    return {
      onExit: (listener) => {
        if (exited) listener(exited.code, exited.reason);
        else exits.push(listener);
      },
      onLine: (listener) => lines.push(listener),
      write: (line) => {
        if (child.stdin.writable) child.stdin.write(`${line}\n`);
      },
      stop: () => child.stdin.end(),
      // Its whole process group / Windows process tree, for a daemon that hangs.
      kill: () => {
        if (platform === "win32") {
          let fallbackSent = false;
          const fallbackKill = (): void => {
            if (exiting || fallbackSent) return;
            fallbackSent = true;
            try {
              child.kill("SIGKILL");
            } catch {
              // Already exited.
            }
          };
          try {
            const termination = windowsTreeTermination(
              child,
              windowsSystemRoot(env),
            );
            if (termination) {
              const killer = spawnProcess(
                termination.command,
                termination.args,
                {
                  stdio: "ignore",
                  windowsHide: true,
                  shell: false,
                },
              );
              killer.unref?.();
              killer.once("error", fallbackKill);
              killer.once("close", (code) => {
                if (!exiting && code !== 0) fallbackKill();
              });
              return;
            }
          } catch {
            // Fall back to direct termination if taskkill cannot be spawned.
          }
          if (child.exitCode === null && child.signalCode === null) {
            fallbackKill();
          }
          return;
        }
        try {
          if (isSafeKillableChildPid(child.pid)) {
            process.kill(-child.pid, "SIGKILL");
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already exited.
          }
        }
      },
    };
  };

// Runs the daemon's Windows platform helper, which applies an owner-only ACL
// to each directory and the files directly in it.
export const protectWithDaemon =
  (executable: string, timeoutMs = 60_000) =>
  (directories: readonly string[]): Promise<void> =>
    new Promise((resolve, reject) => {
      const child = spawn(executable, ["platform"], {
        stdio: ["pipe", "ignore", "pipe"],
        windowsHide: true,
        timeout: timeoutMs,
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-2_000);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else
          reject(
            new Error(
              stderr.trim() || `platform helper exited ${String(code)}`,
            ),
          );
      });
      child.stdin.on("error", () => {});
      child.stdin.end(
        JSON.stringify({
          action: "protect-private-directories",
          paths: directories,
        }),
      );
    });
