import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  realpath,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { asError } from "@linger/service-kit";
import {
  extractArchiveFallback,
  tarCommand,
} from "@linger/local-installation/archive";
import { removeRetrying } from "@linger/local-installation/fs-retry";
import type { LocalmodelsComputerTool } from "@linger/local-installation/localmodels-computer";
import { hasNativeInferenceKit } from "@linger/local-installation/localmodels-tool";

import type { SetupLocationError } from "../shared/setup.js";
import { createDesktopZstdDecompress } from "./archive-extract.js";
import { isRestrictedNetworkHost } from "./update-manifest.js";

export const MAX_CHILD_OUTPUT_BYTES = 64 * 1024;

const STRIPPED_CHILD_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_FORCE_FLAT_NAMESPACE",
  "NODE_OPTIONS",
  "NODE_PATH",
  "ELECTRON_RUN_AS_NODE",
  "LINGER_COMPUTER_TOKEN",
  "TEAMHUB_LOCAL_IDENTITY_KEY",
]);

/**
 * Strips dynamic loader injection variables, Node option injection flags, and
 * unrelated Desktop credentials from child process environments without
 * mutating the source env object.
 */
export function sanitizeChildEnv(
  source: Readonly<NodeJS.ProcessEnv>,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (STRIPPED_CHILD_ENV_KEYS.has(key.toUpperCase())) continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * Applies single-user Desktop local-server defaults to a sanitized child
 * environment without mutating the source object. Routine prechecks default to
 * enabled for the local Desktop server while still honoring explicit overrides
 * such as `TEAMHUB_ROUTINE_PRECHECK_ENABLED=false`.
 */
export function applyLocalServerDefaults(
  source: Readonly<NodeJS.ProcessEnv>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source };
  if (!env.TEAMHUB_ROUTINE_PRECHECK_ENABLED?.trim()) {
    env.TEAMHUB_ROUTINE_PRECHECK_ENABLED = "true";
  }
  return env;
}

// Short initial polling interval while fast setup steps settle, before
// relaxing back to the caller's steady-state interval.
export const FAST_POLL_MS = 200;
export const FAST_POLL_WINDOW_MS = 10_000;

export function pollDelayMs(
  startedAt: number,
  basePollMs: number,
  now = Date.now(),
): number {
  return now - startedAt < FAST_POLL_WINDOW_MS
    ? Math.min(FAST_POLL_MS, basePollMs)
    : basePollMs;
}

export const MiB = 1024 * 1024;
export const GiB = 1024 * MiB;
// Minimum free space reserved for a first installation (native base services,
// download/extract staging, and runtime headroom); a local model adds its own
// disk budget on top.
export const LOCATION_FREE_BYTES = 6 * GiB;

// The bundled services' native packages need this glibc or newer, like the
// PostgreSQL build: Ubuntu 22.04, Debian 12.
export const MIN_GLIBC = "2.35";

// The oldest macOS every binary Linger runs on a Mac starts on: the bundled
// PostgreSQL and LiveKit's ffmpeg are built for 14.0 (Node.js 26 for 13.5,
// Electron for 13.0). packaging/mac/package.py writes the same value as
// LSMinimumSystemVersion.
export const MIN_MACOS = "14.0";

export const atLeast = (version: string, minimum: string): boolean => {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  const [wantMajor = 0, wantMinor = 0] = minimum.split(".").map(Number);
  return major !== wantMajor ? major > wantMajor : minor >= wantMinor;
};

// Whether a server is ready to serve at an origin. When `ready` is true
// (default), probes /readyz first so a web host whose TeamHub or database
// upstream is down is not mistaken for ready, falling back to HEAD / when an
// older server returns 404. When `ready` is false, checks plain liveness at
// HEAD / so transient backend blips do not look like a removed installation.
export async function answers(
  fetcher: typeof fetch,
  origin: string,
  timeoutMs = 1_000,
  options: { ready?: boolean; signal?: AbortSignal } = {},
): Promise<boolean> {
  const probeSignal = (ms: number): AbortSignal =>
    options.signal
      ? AbortSignal.any([AbortSignal.timeout(ms), options.signal])
      : AbortSignal.timeout(ms);
  if (options.ready === false) {
    try {
      const response = await fetcher(origin, {
        method: "HEAD",
        redirect: "manual",
        signal: probeSignal(timeoutMs),
      });
      await response.body?.cancel().catch(() => {});
      return true;
    } catch {
      return false;
    }
  }
  const startedAt = Date.now();
  try {
    const response = await fetcher(new URL("/readyz", origin).toString(), {
      method: "HEAD",
      redirect: "manual",
      signal: probeSignal(timeoutMs),
    });
    await response.body?.cancel().catch(() => {});
    if (response.ok) return true;
    if (response.status !== 404) return false;
  } catch {
    return false;
  }
  const remainingMs = Math.max(200, timeoutMs - (Date.now() - startedAt));
  try {
    const fallback = await fetcher(origin, {
      method: "HEAD",
      redirect: "manual",
      signal: probeSignal(remainingMs),
    });
    await fallback.body?.cancel().catch(() => {});
    return fallback.status < 500;
  } catch {
    return false;
  }
}

// Release assets redirect to a CDN; the digest, not the host, is what is
// trusted, but every hop stays on HTTPS without embedded credentials or SSRF
// redirects into loopback/private networks.
export const followHttps =
  (fetcher: typeof fetch): typeof fetch =>
  async (input, init) => {
    let url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== "https:")
      throw new Error("Download URL must use HTTPS");
    if (url.username || url.password)
      throw new Error("Download URL must not contain credentials");
    const initialRestricted = isRestrictedNetworkHost(url.hostname);
    let currentInit = init;
    for (let hop = 0; hop < 5; hop++) {
      const response = await fetcher(url, {
        ...currentInit,
        redirect: "manual",
      });
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location) {
        if (response.url) {
          const finalUrl = new URL(response.url);
          if (finalUrl.protocol !== "https:") {
            await response.body?.cancel().catch(() => undefined);
            throw new Error("Download redirected away from HTTPS");
          }
          if (finalUrl.username || finalUrl.password) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error("Download redirected to URL with credentials");
          }
          if (
            !initialRestricted &&
            finalUrl.hostname !== url.hostname &&
            isRestrictedNetworkHost(finalUrl.hostname)
          ) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error("Download redirected to a restricted host");
          }
        }
        return response;
      }
      await response.body?.cancel().catch(() => undefined);
      const next = new URL(location, url);
      if (next.protocol !== "https:")
        throw new Error("Download redirected away from HTTPS");
      if (next.username || next.password)
        throw new Error("Download redirected to URL with credentials");
      if (!initialRestricted && isRestrictedNetworkHost(next.hostname))
        throw new Error("Download redirected to a restricted host");
      if (next.origin !== url.origin && currentInit?.headers) {
        const headers = new Headers(currentInit.headers);
        headers.delete("authorization");
        headers.delete("cookie");
        headers.delete("proxy-authorization");
        currentInit = { ...currentInit, headers };
      }
      url = next;
    }
    throw new Error("Too many download redirects");
  };

// The folder a picked one installs into: the folder itself when it is empty
// or already holds Linger, else a Linger folder inside it.
export const installLocation = async (picked: string): Promise<string> => {
  const entries = await readdir(picked).catch(() => [] as string[]);
  return entries.every((entry) => entry.startsWith(".")) ||
    entries.includes("instances") ||
    entries.includes("installer")
    ? picked
    : path.join(picked, "Linger");
};

// Walks up from `directory` to the nearest existing directory without creating
// anything; undefined for non-absolute paths or when the root does not exist.
const nearestExistingDirectory = async (
  directory: string,
): Promise<string | undefined> => {
  if (!path.isAbsolute(directory)) return undefined;
  let existing = directory;
  while (!(await isDirectory(existing))) {
    if (path.dirname(existing) === existing) return undefined;
    existing = path.dirname(existing);
  }
  return existing;
};

// Available disk bytes on `directory`'s filesystem without creating folders or
// writing probe files; undefined when the path or filesystem cannot be read.
export async function freeDiskBytes(
  directory: string,
): Promise<number | undefined> {
  const existing = await nearestExistingDirectory(directory);
  if (!existing) return undefined;
  try {
    const disk = await statfs(existing);
    const free = Number(disk.bavail) * Number(disk.bsize);
    return Number.isFinite(free) && free >= 0 ? free : undefined;
  } catch {
    return undefined;
  }
}

export interface LocationCheckFailure {
  readonly message: string;
  readonly detail: SetupLocationError;
}

// Why Linger cannot write to `directory`, or undefined when it can.
export async function checkLocationWritable(
  directory: string,
): Promise<LocationCheckFailure | undefined> {
  if (!path.isAbsolute(directory)) {
    return {
      message: "Choose a folder on this computer.",
      detail: { code: "not_local" },
    };
  }
  const existing = await nearestExistingDirectory(directory);
  if (!existing) {
    return {
      message: "This folder can't be found.",
      detail: { code: "not_found" },
    };
  }
  const probe = path.join(existing, `.linger-${randomUUID()}`);
  try {
    await writeFile(probe, "", { flag: "wx" });
  } catch {
    return {
      message: "LingerX can't write to this folder. Choose another one.",
      detail: { code: "not_writable" },
    };
  } finally {
    await rm(probe, { force: true });
  }
  return undefined;
}

// Why `directory`'s disk lacks `neededBytes` free, or undefined when it fits.
export async function checkLocationSpaceDetail(
  directory: string,
  neededBytes: number,
): Promise<LocationCheckFailure | undefined> {
  if (!path.isAbsolute(directory)) {
    return {
      message: "Choose a folder on this computer.",
      detail: { code: "not_local" },
    };
  }
  const existing = await nearestExistingDirectory(directory);
  if (!existing) {
    return {
      message: "This folder can't be found.",
      detail: { code: "not_found" },
    };
  }
  const disk = await statfs(existing);
  const free = Number(disk.bavail) * Number(disk.bsize);
  if (free < neededBytes) {
    const neededGb = Math.ceil(neededBytes / GiB);
    const freeGb = Math.floor(free / GiB);
    return {
      message: `Needs ${neededGb} GB free; this disk has ${freeGb} GB.`,
      detail: { code: "space_low", neededGb, freeGb },
    };
  }
  return undefined;
}

export async function checkLocationSpace(
  directory: string,
  neededBytes: number,
): Promise<string | undefined> {
  return (await checkLocationSpaceDetail(directory, neededBytes))?.message;
}

export async function checkLocationDetail(
  directory: string,
  neededBytes: number,
): Promise<LocationCheckFailure | undefined> {
  const writableError = await checkLocationWritable(directory);
  if (writableError) return writableError;
  return checkLocationSpaceDetail(directory, neededBytes);
}

// Why Linger cannot install into `directory`, or undefined when it can: the
// folder (or the one it will be made in) must take files and its disk must
// have `neededBytes` free.
export const checkLocation = async (
  directory: string,
  neededBytes: number,
): Promise<string | undefined> =>
  (await checkLocationDetail(directory, neededBytes))?.message;

export const isDirectory = async (file: string): Promise<boolean> => {
  try {
    return (await stat(file)).isDirectory();
  } catch {
    return false;
  }
};

export const isFile = async (file: string): Promise<boolean> => {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
};

export interface UnpackArchiveOptions {
  readonly command?: string;
  readonly platform?: NodeJS.Platform;
  readonly runCommand?: typeof run;
  readonly fallback?: typeof extractArchiveFallback;
  readonly onFallback?: (command: string) => void;
  readonly verifySha256?: string;
  readonly verifyBytes?: number;
}

async function digestArchiveFile(
  file: string,
  signal: AbortSignal,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file, { signal })) {
    const buffer = chunk as Buffer;
    bytes += buffer.length;
    hash.update(buffer);
  }
  return { sha256: hash.digest("hex"), bytes };
}

function assertArchiveIntegrity(
  file: string,
  actual: { sha256: string; bytes: number },
  expected: { verifySha256?: string; verifyBytes?: number },
  cause?: unknown,
): void {
  if (
    (expected.verifyBytes !== undefined &&
      actual.bytes !== expected.verifyBytes) ||
    (expected.verifySha256 !== undefined &&
      actual.sha256 !== expected.verifySha256)
  ) {
    throw new Error(
      `The bundled ${path.basename(file)} is damaged`,
      cause !== undefined ? { cause } : undefined,
    );
  }
}

// Unpacks `file` (stripping its single top-level directory) into an empty
// `unpacked` folder. If system tar is missing (for example on stripped Windows
// images without System32\tar.exe), falls back to the pure-Node extractor and
// surfaces an actionable error if that also fails.
export async function unpackArchive(
  file: string,
  unpacked: string,
  signal: AbortSignal,
  options: UnpackArchiveOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const command = options.command ?? tarCommand(platform);
  const runCommand = options.runCommand ?? run;
  const fallback = options.fallback ?? extractArchiveFallback;
  const shouldVerify =
    options.verifySha256 !== undefined || options.verifyBytes !== undefined;
  // `reason` says why tar was not used; `cause` is tar's own failure.
  // `verified` skips hashing the archive again when that already happened.
  const extractWithFallback = async (
    reason: string,
    cause?: unknown,
    verified = false,
  ): Promise<void> => {
    if (shouldVerify && !verified) {
      assertArchiveIntegrity(
        file,
        await digestArchiveFile(file, signal),
        options,
        cause,
      );
    }
    await removeRetrying(unpacked);
    await mkdir(unpacked, { recursive: true, mode: 0o700 });
    try {
      await fallback(file, unpacked, { strip: 1, signal });
    } catch (fallbackError) {
      const detail =
        fallbackError instanceof Error
          ? fallbackError.message
          : String(fallbackError);
      const hint =
        platform === "win32"
          ? "Restore Windows tar.exe or reinstall LingerX."
          : "Install tar or reinstall LingerX.";
      throw new Error(
        `Failed to unpack ${path.basename(file)}: ${reason} and the built-in extractor failed (${detail}). ${hint}`,
        { cause: fallbackError },
      );
    }
  };
  await removeRetrying(unpacked);
  await mkdir(unpacked, { recursive: true, mode: 0o700 });
  try {
    // Windows' tar may not read zstd; Node's zlib does, and tar reads stdin.
    if (file.endsWith(".zst")) {
      if (!shouldVerify) {
        const source = createReadStream(file, { signal });
        const decompressor = createDesktopZstdDecompress();
        source.on("error", (err) => {
          if (!decompressor.destroyed) decompressor.destroy(err);
        });
        decompressor.on("error", () => {
          // Handled through runCommand's pipeline/termination path.
        });
        try {
          await runCommand(
            command,
            ["-xf", "-", "--strip-components=1"],
            unpacked,
            signal,
            source.pipe(decompressor),
          );
        } finally {
          if (!source.destroyed) source.destroy();
          if (!decompressor.destroyed) decompressor.destroy();
        }
        return;
      }
      const hash = createHash("sha256");
      let bytes = 0;
      let meterFlushed = false;
      const source = createReadStream(file, { signal });
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          hash.update(chunk);
          callback(null, chunk);
        },
        flush(callback) {
          meterFlushed = true;
          callback();
        },
      });
      const decompressor = createDesktopZstdDecompress();
      source.on("error", (err) => {
        if (!meter.destroyed) meter.destroy(err);
        if (!decompressor.destroyed) decompressor.destroy(err);
      });
      meter.on("error", (err) => {
        if (!decompressor.destroyed) decompressor.destroy(err);
      });
      decompressor.on("error", () => {
        // Handled through runCommand's pipeline/termination path.
      });
      const input = source.pipe(meter).pipe(decompressor);
      try {
        await runCommand(
          command,
          ["-xf", "-", "--strip-components=1"],
          unpacked,
          signal,
          input,
        );
      } catch (error) {
        if (
          signal.aborted ||
          (error as NodeJS.ErrnoException)?.code === "ENOENT"
        )
          throw error;
        const actual = meterFlushed
          ? { sha256: hash.digest("hex"), bytes }
          : await digestArchiveFile(file, signal);
        assertArchiveIntegrity(file, actual, options, error);
        throw error;
      } finally {
        if (!source.destroyed) source.destroy();
        if (!meter.destroyed) meter.destroy();
        if (!decompressor.destroyed) decompressor.destroy();
      }
      const actual = meterFlushed
        ? { sha256: hash.digest("hex"), bytes }
        : await digestArchiveFile(file, signal);
      assertArchiveIntegrity(file, actual, options);
      return;
    }
    if (shouldVerify) {
      assertArchiveIntegrity(
        file,
        await digestArchiveFile(file, signal),
        options,
      );
    }
    // Windows' tar.exe reads argv in the ANSI code page, so pass a relative path
    // from the resolved destination when both share a drive; POSIX tar is UTF-8
    // native and takes the archive path directly without symlink depth drift.
    let archiveArg = file;
    let cwd = unpacked;
    if (platform === "win32") {
      const realUnpacked = await realpath(unpacked).catch(() => unpacked);
      const realFile = await realpath(file).catch(() => file);
      archiveArg = path.relative(realUnpacked, realFile);
      cwd = realUnpacked;
      // A non-ASCII path would reach tar.exe mangled, so the slower built-in
      // extractor takes it; an ASCII path, even absolute across drives, is
      // fine for tar.exe.
      if (/\P{ASCII}/u.test(archiveArg)) {
        options.onFallback?.(command);
        // The archive was verified just above.
        await extractWithFallback(
          `${command} cannot read a non-ASCII archive path`,
          undefined,
          true,
        );
        return;
      }
    }
    await runCommand(
      command,
      ["-xf", archiveArg, "--strip-components=1"],
      cwd,
      signal,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    options.onFallback?.(command);
    await extractWithFallback(`${command} was not found (ENOENT)`, error);
  }
}

// Resolves once the child exited and closed its stdio, so nothing of it
// still holds the files it wrote.
// `input`, when given, is the child's stdin.
export function runChild(
  command: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  input?: Readable,
): Promise<void> {
  if (signal.aborted)
    return Promise.reject(
      signal.reason ?? new DOMException("Aborted", "AbortError"),
    );
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: sanitizeChildEnv(process.env),
      stdio: [input ? "pipe" : "ignore", "ignore", "ignore"],
      windowsHide: true,
    });
    let settled = false;
    let failure: unknown;
    let escalated: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      if (escalated) {
        clearTimeout(escalated);
        escalated = undefined;
      }
    };
    const terminate = (reason: unknown) => {
      if (settled) return;
      failure ??= reason;
      if (input && !input.destroyed) input.destroy();
      try {
        if (process.platform === "win32") child.kill();
        else child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      escalated ??= setTimeout(() => {
        if (settled) return;
        try {
          if (process.platform === "win32" && child.pid) {
            spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
            }).once("error", () => {
              try {
                child.kill("SIGKILL");
              } catch {
                // Already exited.
              }
            });
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // Already exited.
        }
      }, 2_000);
      escalated.unref?.();
    };
    const onAbort = () =>
      terminate(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    child.once("error", (error) => {
      if (settled) return;
      if (child.pid === undefined) {
        settled = true;
        cleanup();
        if (input && !input.destroyed) input.destroy();
        reject(error);
        return;
      }
      failure ??= error;
    });
    if (input)
      pipeline(input, child.stdin!).catch((error: unknown) => {
        terminate(error);
      });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (failure !== undefined) reject(asError(failure));
      else if (code === 0) resolve();
      else reject(new Error(`${command} exited with code ${code}`));
    });
  });
}

export const run = runChild;

export function normalizeRequestedAt(
  requestedAt: number | undefined,
): number | undefined {
  return requestedAt !== undefined &&
    Number.isFinite(requestedAt) &&
    requestedAt >= 0
    ? Math.trunc(requestedAt)
    : undefined;
}

const KIT_SHA256_DIR_PATTERN = /^[a-f0-9]{64}$/;

export function sameKitDirectory(
  left: string | undefined,
  right: string,
  platform: NodeJS.Platform,
): boolean {
  if (!left) return false;
  return platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export function kitDirForModuleDirectory(
  moduleDirectory: string,
): string | undefined {
  let current = path.resolve(moduleDirectory);
  for (let depth = 0; depth < 3; depth += 1) {
    if (KIT_SHA256_DIR_PATTERN.test(path.basename(current))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export async function isReadyLocalmodelsTool(
  tool: LocalmodelsComputerTool,
): Promise<boolean> {
  return (
    (await isInstalledLocalmodelsTool(tool)) &&
    (await hasNativeInferenceKit(tool.moduleDirectory))
  );
}

// Offline upgrades retain the installed paths even when the next local
// action needs a signed upgrade before this Kit can be activated.
export async function isInstalledLocalmodelsTool(
  tool: LocalmodelsComputerTool,
): Promise<boolean> {
  const [pyInfo, modInfo] = await Promise.all([
    stat(tool.python).catch(() => undefined),
    stat(tool.moduleDirectory).catch(() => undefined),
  ]);
  if (!pyInfo?.isFile() || !modInfo?.isDirectory()) return false;
  const kitDir = kitDirForModuleDirectory(tool.moduleDirectory);
  if (kitDir) {
    const manifestInfo = await lstat(path.join(kitDir, "tool.json")).catch(
      () => undefined,
    );
    if (
      !manifestInfo ||
      manifestInfo.isSymbolicLink() ||
      !manifestInfo.isFile()
    ) {
      return false;
    }
  }
  return true;
}

export const raceAbort = <T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> => {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
};
