import { execFile } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { open as openFileAsync } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { loginShellEnvironment } from "../shell-env.js";
import {
  MAX_CONFIG_TOML_BYTES,
  parseHerdrCoreConfigToml,
  type HerdrCoreConfigToml,
} from "./config-toml.js";
import type {
  HerdrCoreDetection,
  HerdrCoreStartServerResult,
} from "./types.js";

export { parseHerdrCoreConfigToml, type HerdrCoreConfigToml };

const execFileAsync = promisify(execFile);

export interface HerdrCoreDetectorDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly exists?: (candidate: string) => boolean;
  readonly isSocket?: (candidate: string) => boolean;
  readonly isExecutable?: (candidate: string) => boolean;
  readonly readFile?: (candidate: string) => string | null;
  readonly readFileAsync?: (candidate: string) => Promise<string | null>;
  readonly loginShellEnv?: Promise<
    Readonly<Record<string, string>> | undefined
  >;
  readonly resolvedLoginShellEnv?: Readonly<Record<string, string>>;
  readonly readLoginShellEnv?: (
    timeoutMs: number,
  ) => Promise<Readonly<Record<string, string>> | undefined>;
  readonly loginShellTimeoutMs?: number;
  readonly runCommand?: (
    file: string,
    args: readonly string[],
    options: {
      readonly env?: NodeJS.ProcessEnv;
      readonly timeoutMs: number;
    },
  ) => Promise<{ readonly stdout: string; readonly stderr: string }>;
}

const DEFAULT_SESSION = "default";
const VERSION_TIMEOUT_MS = 3_000;
const START_TIMEOUT_MS = 10_000;
const LOGIN_SHELL_ENV_TIMEOUT_MS = 2_500;
const MAX_PATH_LENGTH = 4096;
const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/u;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/u;

const CONFIG_TOML_CACHE_TTL_MS = 5_000;
const cachedAsyncConfigByPath = new Map<
  string,
  { readonly parsed: HerdrCoreConfigToml; readonly updatedAt: number }
>();
const inFlightConfigReads = new Map<string, Promise<HerdrCoreConfigToml>>();

function configOpenFlags(): number {
  let flags = fsConstants.O_RDONLY;
  if (
    process.platform !== "win32" &&
    typeof fsConstants.O_NONBLOCK === "number"
  ) {
    flags |= fsConstants.O_NONBLOCK;
  }
  return flags;
}

function defaultReadConfigFile(candidate: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(candidate, configOpenFlags());
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_CONFIG_TOML_BYTES) return null;
    const buf = Buffer.allocUnsafe(MAX_CONFIG_TOML_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > MAX_CONFIG_TOML_BYTES) return null;
    return buf.subarray(0, total).toString("utf8");
  } catch {
    return null;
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

async function defaultReadConfigFileAsync(
  candidate: string,
): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof openFileAsync>> | undefined;
  try {
    fh = await openFileAsync(candidate, configOpenFlags());
    const info = await fh.stat();
    if (!info.isFile() || info.size > MAX_CONFIG_TOML_BYTES) return null;
    const buf = Buffer.allocUnsafe(MAX_CONFIG_TOML_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await fh.read(buf, total, buf.length - total, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
    }
    if (total > MAX_CONFIG_TOML_BYTES) return null;
    return buf.subarray(0, total).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}

function expandHomeDir(
  candidate: string | undefined,
  homeDir: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  if (trimmed === "~") return homeDir;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (
    trimmed.startsWith("~/") ||
    (platform === "win32" && trimmed.startsWith("~\\"))
  ) {
    return pathApi.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

export function resolveHerdrCoreConfigPath(options: {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
}): string | null {
  const { platform, env, homeDir } = options;
  const override = env.HC_CONFIG?.trim();
  if (override && isSafeAbsolutePath(override, platform)) {
    return override;
  }
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfig && isSafeAbsolutePath(xdgConfig, platform)) {
    return pathApi.join(xdgConfig, "herdr-core", "config.toml");
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (appData && isSafeAbsolutePath(appData, platform)) {
      return pathApi.join(appData, "herdr-core", "config.toml");
    }
  }
  return pathApi.join(homeDir, ".config", "herdr-core", "config.toml");
}

function expandParsedConfigToml(
  parsed: HerdrCoreConfigToml,
  homeDir: string,
  platform: NodeJS.Platform,
): HerdrCoreConfigToml {
  return {
    ...(parsed.session ? { session: parsed.session } : {}),
    ...(parsed.socket
      ? { socket: expandHomeDir(parsed.socket, homeDir, platform) }
      : {}),
    ...(parsed.stateDir
      ? { stateDir: expandHomeDir(parsed.stateDir, homeDir, platform) }
      : {}),
    ...(parsed.runtimeDir
      ? { runtimeDir: expandHomeDir(parsed.runtimeDir, homeDir, platform) }
      : {}),
  };
}

export function readHerdrCoreConfigToml(options: {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly readFile?: (candidate: string) => string | null;
}): HerdrCoreConfigToml {
  const configPath = resolveHerdrCoreConfigPath(options);
  if (!configPath) return {};
  const raw = (options.readFile ?? defaultReadConfigFile)(configPath);
  if (!raw) return {};
  return expandParsedConfigToml(
    parseHerdrCoreConfigToml(raw),
    options.homeDir,
    options.platform,
  );
}

export async function readHerdrCoreConfigTomlAsync(options: {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly readFile?: (candidate: string) => string | null;
  readonly readFileAsync?: (candidate: string) => Promise<string | null>;
}): Promise<HerdrCoreConfigToml> {
  const configPath = resolveHerdrCoreConfigPath(options);
  if (!configPath) return {};
  let raw: string | null;
  if (options.readFileAsync) {
    raw = await options.readFileAsync(configPath).catch(() => null);
  } else if (options.readFile) {
    raw = options.readFile(configPath);
  } else {
    raw = await defaultReadConfigFileAsync(configPath);
  }
  const expanded = raw
    ? expandParsedConfigToml(
        parseHerdrCoreConfigToml(raw),
        options.homeDir,
        options.platform,
      )
    : {};
  if (!options.readFile && !options.readFileAsync) {
    cachedAsyncConfigByPath.set(configPath, {
      parsed: expanded,
      updatedAt: Date.now(),
    });
  }
  return expanded;
}

function readCachedConfigOrScheduleAsync(options: {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly readFile?: (candidate: string) => string | null;
  readonly readFileAsync?: (candidate: string) => Promise<string | null>;
}): HerdrCoreConfigToml {
  if (options.readFile) {
    return readHerdrCoreConfigToml(options);
  }
  const configPath = resolveHerdrCoreConfigPath(options);
  if (!configPath) return {};
  const cached = cachedAsyncConfigByPath.get(configPath);
  const now = Date.now();
  if (!cached || now - cached.updatedAt >= CONFIG_TOML_CACHE_TTL_MS) {
    if (!inFlightConfigReads.has(configPath)) {
      const task = readHerdrCoreConfigTomlAsync(options)
        .catch(() => ({}))
        .finally(() => {
          inFlightConfigReads.delete(configPath);
        });
      inFlightConfigReads.set(configPath, task);
    }
  }
  return cached?.parsed ?? {};
}

const LOGIN_SHELL_ENV_KEYS = new Set([
  "PATH",
  "HC_SOCKET",
  "HC_SESSION",
  "HC_CONFIG",
  "HC_INSTALL_DIR",
  "XDG_STATE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
]);

function isRelevantHerdrEnvKey(key: string): boolean {
  return LOGIN_SHELL_ENV_KEYS.has(key) || key.startsWith("HERDR_SOCKET");
}

export function mergeHerdrCoreLoginShellEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  loginEnv: Readonly<Record<string, string>> | undefined,
  platform: NodeJS.Platform,
): Record<string, string | undefined> {
  if (!loginEnv) return { ...baseEnv };
  const merged: Record<string, string | undefined> = { ...baseEnv };
  const delimiter = platform === "win32" ? ";" : ":";
  for (const [key, value] of Object.entries(loginEnv)) {
    if (!isRelevantHerdrEnvKey(key) || !value) continue;
    if (key === "PATH") {
      const existing = merged.PATH ?? "";
      const combined = [
        ...value.split(delimiter),
        ...existing.split(delimiter),
      ].filter((part) => part.trim().length > 0);
      merged.PATH = [...new Set(combined)].join(delimiter);
    } else if (!merged[key]) {
      merged[key] = value;
    }
  }
  return merged;
}

const settledLoginShellEnvByPromise = new WeakMap<
  Promise<Readonly<Record<string, string>> | undefined>,
  Readonly<Record<string, string>> | undefined
>();
const trackedLoginShellEnvPromises = new WeakSet<
  Promise<Readonly<Record<string, string>> | undefined>
>();

/**
 * Attaches a non-blocking settlement listener so synchronous fast probes
 * (`probeHerdrCoreFast`) immediately inherit the same injected login shell
 * environment as `detectHerdrCore`.
 */
export function trackHerdrCoreLoginShellEnv(
  promise: Promise<Readonly<Record<string, string>> | undefined> | undefined,
): void {
  if (!promise || trackedLoginShellEnvPromises.has(promise)) return;
  trackedLoginShellEnvPromises.add(promise);
  void promise
    .then((resolved) => {
      settledLoginShellEnvByPromise.set(promise, resolved);
    })
    .catch(() => {
      settledLoginShellEnvByPromise.set(promise, undefined);
    });
}

let cachedDefaultDarwinLoginEnv: Readonly<Record<string, string>> | undefined;
let defaultDarwinLoginEnvSettled = false;
let defaultDarwinLoginEnvPromise: Promise<
  Readonly<Record<string, string>> | undefined
> | null = null;

async function resolveBoundedLoginShellEnv(
  deps: HerdrCoreDetectorDeps,
  platform: NodeJS.Platform,
): Promise<Readonly<Record<string, string>> | undefined> {
  if (deps.resolvedLoginShellEnv) {
    return deps.resolvedLoginShellEnv;
  }
  if (platform !== "darwin" && !deps.loginShellEnv && !deps.readLoginShellEnv) {
    return undefined;
  }
  const timeoutMs = deps.loginShellTimeoutMs ?? LOGIN_SHELL_ENV_TIMEOUT_MS;
  const raceWithTimeout = async (
    source: Promise<Readonly<Record<string, string>> | undefined>,
  ): Promise<Readonly<Record<string, string>> | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        source.catch(() => undefined),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  if (deps.loginShellEnv) {
    trackHerdrCoreLoginShellEnv(deps.loginShellEnv);
    const resolved = await raceWithTimeout(deps.loginShellEnv);
    if (resolved) {
      settledLoginShellEnvByPromise.set(deps.loginShellEnv, resolved);
    }
    return resolved;
  }
  if (deps.readLoginShellEnv) {
    return raceWithTimeout(deps.readLoginShellEnv(timeoutMs));
  }
  // When caller passes an explicit env override in unit tests, do not spawn a
  // real host login shell unless readLoginShellEnv/loginShellEnv was provided.
  if (deps.env !== undefined) {
    return undefined;
  }
  if (defaultDarwinLoginEnvSettled) {
    return cachedDefaultDarwinLoginEnv;
  }
  defaultDarwinLoginEnvPromise ??= loginShellEnvironment()
    .then((env) => {
      cachedDefaultDarwinLoginEnv = env;
      defaultDarwinLoginEnvSettled = true;
      return env;
    })
    .catch(() => {
      defaultDarwinLoginEnvSettled = true;
      return undefined;
    });
  return raceWithTimeout(defaultDarwinLoginEnvPromise);
}

function isSafeAbsolutePath(
  candidate: string,
  platform: NodeJS.Platform,
): boolean {
  if (
    candidate.length === 0 ||
    candidate.length > MAX_PATH_LENGTH ||
    CONTROL_CHAR_PATTERN.test(candidate)
  ) {
    return false;
  }
  if (platform === "win32") {
    // Require local drive-absolute paths; reject relative, root-relative (\foo),
    // UNC network shares (\\host\share), and device namespace paths (\\.\ / \\?\).
    return WINDOWS_DRIVE_ABSOLUTE.test(candidate);
  }
  return path.posix.isAbsolute(candidate) && !candidate.startsWith("//");
}

function defaultIsSocket(candidate: string): boolean {
  try {
    const info = lstatSync(candidate);
    if (info.isSymbolicLink() || !info.isSocket()) return false;
    if (process.platform !== "win32") {
      if ((info.mode & 0o002) !== 0) return false;
      if (
        typeof process.getuid === "function" &&
        info.uid !== process.getuid()
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function defaultIsExecutable(candidate: string): boolean {
  try {
    const info = statSync(candidate);
    if (!info.isFile()) return false;
    if (process.platform === "win32") return true;
    if ((info.mode & 0o002) !== 0) return false;
    return (info.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

async function defaultRunCommand(
  file: string,
  args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs: number },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const result = await execFileAsync(file, [...args], {
    env: options.env,
    timeout: options.timeoutMs,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  return {
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
}

export function herdrCoreInstallHint(platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return "Install herdr-core (hc) and run `hc server start` in a desktop terminal.";
  }
  if (platform === "darwin") {
    return "Install Herdr Core (`hc`) so `~/.local/bin/hc` or `Herdr Core.app` is available, then run `hc server start`.";
  }
  return "Install herdr-core (`hc`) into `~/.local/bin/hc`, then run `hc server start`.";
}

export function isValidHerdrCoreSession(session: string): boolean {
  if (
    session.length === 0 ||
    session.length > 128 ||
    session === "." ||
    session === ".." ||
    session.startsWith("-") ||
    session.includes("/") ||
    session.includes("\\") ||
    /\p{Cc}/u.test(session)
  ) {
    return false;
  }
  return true;
}

export function resolveHerdrCoreSession(
  env: Readonly<Record<string, string | undefined>>,
  config?: HerdrCoreConfigToml,
): string {
  const raw = env.HC_SESSION?.trim();
  if (raw && isValidHerdrCoreSession(raw)) return raw;
  const cfgSession = config?.session?.trim();
  if (cfgSession && isValidHerdrCoreSession(cfgSession)) return cfgSession;
  return DEFAULT_SESSION;
}

/**
 * Resolves the Unix domain socket path for `herdr-core` on macOS/Linux,
 * or the Windows state directory / named pipe indicator on Windows.
 * Always prioritizes the user's shared default `herdr-core` socket so macOS
 * TCC privacy grants and `herdr-app` interoperability stay intact.
 */
export function resolveHerdrCoreSocketPath(options: {
  readonly isSocket?: (candidate: string) => boolean;
  readonly readFile?: (candidate: string) => string | null;
  readonly config?: HerdrCoreConfigToml;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
}): string | null {
  const { platform, env, homeDir } = options;
  const config =
    options.config ??
    readHerdrCoreConfigToml({
      platform,
      env,
      homeDir,
      readFile: options.readFile,
    });
  const session = resolveHerdrCoreSession(env, config);

  const override = env.HC_SOCKET?.trim();
  if (override && isSafeAbsolutePath(override, platform)) {
    return override;
  }

  const configSocket = config.socket?.trim();
  if (configSocket && isSafeAbsolutePath(configSocket, platform)) {
    return configSocket;
  }

  if (platform === "win32") {
    if (config.stateDir && isSafeAbsolutePath(config.stateDir, platform)) {
      return path.win32.join(
        config.stateDir,
        "herdr-core",
        session,
        `${session}.sock`,
      );
    }
    const rawLocalAppData = env.LOCALAPPDATA?.trim();
    const localAppData =
      rawLocalAppData && isSafeAbsolutePath(rawLocalAppData, platform)
        ? rawLocalAppData
        : path.win32.join(homeDir, "AppData", "Local");
    return path.win32.join(
      localAppData,
      "herdr-core",
      session,
      `${session}.sock`,
    );
  }

  // Current cores keep sockets in the runtime directory when one is
  // available. A stopped or older core still uses the state-directory path.
  const uid = process.getuid?.();
  const runtimeDir =
    env.XDG_RUNTIME_DIR?.trim() ||
    (config.runtimeDir && isSafeAbsolutePath(config.runtimeDir, platform)
      ? config.runtimeDir
      : "") ||
    (platform === "linux" && uid !== undefined ? `/run/user/${uid}` : "");
  if (isSafeAbsolutePath(runtimeDir, platform)) {
    const candidate = path.posix.join(
      runtimeDir,
      "herdr-core",
      `${session}.sock`,
    );
    if ((options.isSocket ?? defaultIsSocket)(candidate)) return candidate;
  }

  if (config.stateDir && isSafeAbsolutePath(config.stateDir, platform)) {
    return path.posix.join(
      config.stateDir,
      "herdr-core",
      session,
      `${session}.sock`,
    );
  }

  const xdgState = env.XDG_STATE_HOME?.trim();
  const stateRoot =
    xdgState && isSafeAbsolutePath(xdgState, platform)
      ? xdgState
      : path.posix.join(homeDir, ".local", "state");

  return path.posix.join(stateRoot, "herdr-core", session, `${session}.sock`);
}

function candidateBinaryPaths(options: {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
}): string[] {
  const { platform, env, homeDir } = options;
  const isWindows = platform === "win32";
  const pathApi = isWindows ? path.win32 : path.posix;
  const delimiter = isWindows ? ";" : ":";
  const binaryNames = isWindows ? ["hc.exe", "hc.cmd", "hc"] : ["hc"];
  const candidates: string[] = [];

  const installDir = env.HC_INSTALL_DIR?.trim();
  if (installDir && isSafeAbsolutePath(installDir, platform)) {
    for (const name of binaryNames) {
      candidates.push(pathApi.join(installDir, name));
    }
  }

  const pathEnv = env.PATH ?? env.Path ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed || !isSafeAbsolutePath(trimmed, platform)) continue;
    for (const name of binaryNames) {
      candidates.push(pathApi.join(trimmed, name));
    }
  }

  if (isWindows) {
    const rawLocalAppData = env.LOCALAPPDATA?.trim();
    const localAppData =
      rawLocalAppData && isSafeAbsolutePath(rawLocalAppData, platform)
        ? rawLocalAppData
        : pathApi.join(homeDir, "AppData", "Local");
    candidates.push(
      pathApi.join(localAppData, "Programs", "herdr-core", "hc.exe"),
      pathApi.join(localAppData, "herdr-core", "hc.exe"),
      pathApi.join(homeDir, ".local", "bin", "hc.exe"),
    );
  } else if (platform === "darwin") {
    candidates.push(
      pathApi.join(homeDir, ".local", "bin", "hc"),
      pathApi.join(
        homeDir,
        ".local",
        "share",
        "herdr-core",
        "active",
        "Herdr Core.app",
        "Contents",
        "MacOS",
        "herdr-core",
      ),
      "/Applications/Herdr Core.app/Contents/MacOS/herdr-core",
      "/opt/homebrew/bin/hc",
      "/usr/local/bin/hc",
    );
  } else {
    candidates.push(
      pathApi.join(homeDir, ".local", "bin", "hc"),
      "/usr/local/bin/hc",
      "/usr/bin/hc",
    );
  }

  return [...new Set(candidates)];
}

export function locateHerdrCoreBinary(
  deps: HerdrCoreDetectorDeps = {},
): string | null {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? os.homedir();
  const isExecutable = deps.isExecutable ?? defaultIsExecutable;

  for (const candidate of candidateBinaryPaths({ platform, env, homeDir })) {
    if (isExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function parseHcVersionOutput(stdout: string): string | null {
  const firstLine = stdout.trim().split(/\r?\n/u)[0]?.trim();
  if (!firstLine) return null;
  const match = /(?:^|\s)(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/u.exec(firstLine);
  return match?.[1] ?? firstLine.replace(/^(?:hc|herdr-core)\s+/iu, "").trim();
}

// `hc server status --json` auto-starts a new daemon on an uninitialized state
// directory in hc 0.1.21+. Only probe it when existing daemon state files
// (socket, pid, lock, or pipe metadata) already exist in the session directory.
export function hasExistingHerdrCoreState(options: {
  readonly socketPath: string | null;
  readonly session: string;
  readonly platform: NodeJS.Platform;
  readonly exists: (candidate: string) => boolean;
}): boolean {
  const { socketPath, session, platform, exists } = options;
  if (!socketPath) return false;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const stateDir = pathApi.dirname(socketPath);
  const candidates = [
    socketPath,
    pathApi.join(stateDir, `${session}.pid`),
    pathApi.join(stateDir, "server.pid"),
    pathApi.join(stateDir, "pid"),
    pathApi.join(stateDir, `${session}.lock`),
    pathApi.join(stateDir, "server.lock"),
    pathApi.join(stateDir, "lock"),
    ...(platform === "win32"
      ? [pathApi.join(stateDir, `${session}.pipe`)]
      : []),
  ];
  return candidates.some((candidate) => exists(candidate));
}

/**
 * Fast, zero-subprocess readiness probe for background activity polling.
 * Inspects only the shared Unix socket / Windows pipe without spawning
 * `hc --version` or `hc server status --json`, and avoids blocking sync
 * `config.toml` filesystem reads by using the async-populated cache.
 */
export function probeHerdrCoreFast(
  deps: HerdrCoreDetectorDeps = {},
  cachedDetection?: HerdrCoreDetection,
): HerdrCoreDetection {
  const platform = deps.platform ?? process.platform;
  const baseEnv = deps.env ?? process.env;
  if (deps.loginShellEnv) {
    trackHerdrCoreLoginShellEnv(deps.loginShellEnv);
  }
  const loginEnv =
    deps.resolvedLoginShellEnv ??
    (deps.loginShellEnv
      ? settledLoginShellEnvByPromise.get(deps.loginShellEnv)
      : undefined) ??
    (platform === "darwin" && deps.env === undefined
      ? cachedDefaultDarwinLoginEnv
      : undefined);
  const env = mergeHerdrCoreLoginShellEnv(baseEnv, loginEnv, platform);
  const homeDir = deps.homeDir ?? os.homedir();
  const exists = deps.exists ?? existsSync;
  const isSocket = deps.isSocket ?? defaultIsSocket;
  const config = readCachedConfigOrScheduleAsync({
    platform,
    env,
    homeDir,
    readFile: deps.readFile,
    readFileAsync: deps.readFileAsync,
  });

  const session = resolveHerdrCoreSession(env, config);
  const socketPath = resolveHerdrCoreSocketPath({
    platform,
    env,
    homeDir,
    isSocket,
    config,
  });
  const running = Boolean(
    socketPath &&
    (platform === "win32"
      ? hasExistingHerdrCoreState({ socketPath, session, platform, exists })
      : isSocket(socketPath)),
  );
  const binaryPath = cachedDetection?.binaryPath ?? null;

  return {
    installed:
      Boolean(binaryPath) || running || Boolean(cachedDetection?.installed),
    running,
    binaryPath,
    socketPath,
    session,
    platform,
    sharedCore: true,
    version: cachedDetection?.version ?? null,
    installHint: herdrCoreInstallHint(platform),
  };
}

/**
 * Async zero-subprocess readiness probe that reads `config.toml` via bounded
 * async descriptor-checked I/O so main-thread polling never performs sync
 * open/fstat/read on `config.toml`.
 */
export async function probeHerdrCoreFastAsync(
  deps: HerdrCoreDetectorDeps = {},
  cachedDetection?: HerdrCoreDetection,
): Promise<HerdrCoreDetection> {
  const platform = deps.platform ?? process.platform;
  const baseEnv = deps.env ?? process.env;
  if (deps.loginShellEnv) {
    trackHerdrCoreLoginShellEnv(deps.loginShellEnv);
  }
  const loginEnv =
    deps.resolvedLoginShellEnv ??
    (deps.loginShellEnv
      ? settledLoginShellEnvByPromise.get(deps.loginShellEnv)
      : undefined) ??
    (platform === "darwin" && deps.env === undefined
      ? cachedDefaultDarwinLoginEnv
      : undefined);
  const env = mergeHerdrCoreLoginShellEnv(baseEnv, loginEnv, platform);
  const homeDir = deps.homeDir ?? os.homedir();
  const exists = deps.exists ?? existsSync;
  const isSocket = deps.isSocket ?? defaultIsSocket;
  const config = await readHerdrCoreConfigTomlAsync({
    platform,
    env,
    homeDir,
    readFile: deps.readFile,
    readFileAsync: deps.readFileAsync,
  });

  const session = resolveHerdrCoreSession(env, config);
  const socketPath = resolveHerdrCoreSocketPath({
    platform,
    env,
    homeDir,
    isSocket,
    config,
  });
  const running = Boolean(
    socketPath &&
    (platform === "win32"
      ? hasExistingHerdrCoreState({ socketPath, session, platform, exists })
      : isSocket(socketPath)),
  );
  const binaryPath = cachedDetection?.binaryPath ?? null;

  return {
    installed:
      Boolean(binaryPath) || running || Boolean(cachedDetection?.installed),
    running,
    binaryPath,
    socketPath,
    session,
    platform,
    sharedCore: true,
    version: cachedDetection?.version ?? null,
    installHint: herdrCoreInstallHint(platform),
  };
}

/**
 * Inspects the local machine for a running shared `herdr-core` socket and
 * installed `hc` binary without starting or mutating any daemon state.
 */
export async function detectHerdrCore(
  deps: HerdrCoreDetectorDeps = {},
): Promise<HerdrCoreDetection> {
  const platform = deps.platform ?? process.platform;
  const baseEnv = deps.env ?? process.env;
  const loginEnv = await resolveBoundedLoginShellEnv(deps, platform);
  const env = mergeHerdrCoreLoginShellEnv(baseEnv, loginEnv, platform);
  const homeDir = deps.homeDir ?? os.homedir();
  const exists = deps.exists ?? existsSync;
  const isSocket = deps.isSocket ?? defaultIsSocket;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const config = await readHerdrCoreConfigTomlAsync({
    platform,
    env,
    homeDir,
    readFile: deps.readFile,
    readFileAsync: deps.readFileAsync,
  });

  const session = resolveHerdrCoreSession(env, config);
  const socketPath = resolveHerdrCoreSocketPath({
    platform,
    env,
    homeDir,
    isSocket,
    config,
  });
  const binaryPath = locateHerdrCoreBinary({
    platform,
    env,
    homeDir,
    isExecutable: deps.isExecutable,
  });

  let running = false;
  if (socketPath) {
    running = platform === "win32" ? exists(socketPath) : isSocket(socketPath);
  }

  let version: string | null = null;
  if (binaryPath) {
    try {
      const result = await runCommand(binaryPath, ["--version"], {
        env: env,
        timeoutMs: VERSION_TIMEOUT_MS,
      });
      version = parseHcVersionOutput(result.stdout);
    } catch {
      version = null;
    }

    // Never invoke `hc server status --json` on an uninitialized/empty state
    // directory: real `hc` auto-starts a background daemon when no state exists.
    if (
      !running &&
      platform === "win32" &&
      hasExistingHerdrCoreState({ socketPath, session, platform, exists })
    ) {
      try {
        const statusRes = await runCommand(
          binaryPath,
          ["server", "status", "--json"],
          {
            env: env,
            timeoutMs: VERSION_TIMEOUT_MS,
          },
        );
        const parsed = JSON.parse(statusRes.stdout) as {
          readonly pid?: unknown;
        };
        if (typeof parsed.pid === "number" && parsed.pid > 0) {
          running = true;
        }
      } catch {
        running = false;
      }
    }
  }

  return {
    installed: Boolean(binaryPath) || running,
    running,
    binaryPath,
    socketPath,
    session,
    platform,
    sharedCore: true,
    version,
    installHint: herdrCoreInstallHint(platform),
  };
}

/**
 * Starts the user's shared `herdr-core` server ONLY on explicit user action.
 * If a running core is already detected, reuses it immediately without restart.
 */
export async function startHerdrCoreServer(
  deps: HerdrCoreDetectorDeps = {},
): Promise<HerdrCoreStartServerResult> {
  const before = await detectHerdrCore(deps);
  if (before.running) {
    return { ok: true, detection: before };
  }
  if (!before.binaryPath) {
    return {
      ok: false,
      detection: before,
      error: before.installHint,
    };
  }

  const runCommand = deps.runCommand ?? defaultRunCommand;
  const env = deps.env ?? process.env;
  try {
    await runCommand(before.binaryPath, ["server", "start"], {
      env: env,
      timeoutMs: START_TIMEOUT_MS,
    });
  } catch (error) {
    const afterFailure = await detectHerdrCore(deps);
    if (afterFailure.running) {
      return { ok: true, detection: afterFailure };
    }
    return {
      ok: false,
      detection: afterFailure,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const after = await detectHerdrCore(deps);
  return {
    ok: after.running,
    detection: after,
    ...(after.running
      ? {}
      : {
          error: "herdr-core server started but its socket is not ready yet.",
        }),
  };
}
