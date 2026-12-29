import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";

import { isWindowsNamedPipePath } from "./computer-daemon-bridge.js";
import {
  captureAttachedProcessIdentity,
  readDaemonOwnerFile,
  type DaemonOwnerRecord,
  type ProcessInspectExecFileSync,
} from "./daemon-process-exit.js";

const INSTANCE_LEASE_LOCK_NAME = "daemon-instance.lock";
const LEGACY_LOCK_NAME = "daemon.lock";
const BRIDGE_REACHABILITY_TIMEOUT_MS = 150;
const DARWIN_FLOCK_PROBE_TIMEOUT_MS = 500;
const DARWIN_FLOCK_PERL_SCRIPT =
  "use strict; use warnings; use Fcntl ':flock'; use Errno (); " +
  "my $p = $ARGV[0]; my $fh; " +
  "if (!open($fh, '+<', $p) && !open($fh, '<', $p)) { exit($!{ENOENT} ? 3 : 2); } " +
  "if (flock($fh, LOCK_EX | LOCK_NB)) { flock($fh, LOCK_UN); close($fh); exit 0; } " +
  "my $held = ($!{EWOULDBLOCK} || $!{EAGAIN}) ? 1 : 0; " +
  "close($fh); exit($held ? 1 : 2);";

export type InstanceLeaseLockState = "held" | "free" | "absent" | "unknown";
export type DaemonInstanceLeaseState = "held" | "free" | "unknown";

export type LeaseFlockProbeExecFileSync = (
  file: string,
  args: readonly string[],
  options: {
    readonly encoding: "utf8";
    readonly timeout: number;
    readonly stdio: ["ignore", "ignore", "ignore"];
    readonly windowsHide: true;
  },
) => string;

export interface ProbeInstanceLeaseOptions {
  readonly platform?: NodeJS.Platform;
  readonly executablePath?: string;
  readonly flockExecFile?: LeaseFlockProbeExecFileSync;
  readonly processExecFile?: ProcessInspectExecFileSync;
}

const defaultFlockExecFileSync: LeaseFlockProbeExecFileSync = (
  file,
  args,
  options,
) =>
  execFileSync(file, args, {
    ...options,
    windowsHide: true,
  });

function linuxDevMajorMinorInode(filePath: string): string | undefined {
  try {
    const info = lstatSync(filePath, { bigint: true });
    if (info.isSymbolicLink() || !info.isFile()) return undefined;
    const dev = info.dev;
    const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
    const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
    return `${major.toString(16).padStart(2, "0")}:${minor.toString(16).padStart(2, "0")}:${info.ino.toString(10)}`;
  } catch {
    return undefined;
  }
}

function isRegularNonSymlinkFile(
  filePath: string,
): "file" | "absent" | "other" {
  try {
    const info = lstatSync(filePath);
    if (info.isSymbolicLink()) return "other";
    return info.isFile() ? "file" : "other";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" ? "absent" : "other";
  }
}

function probeLinuxFlockFile(lockPath: string): InstanceLeaseLockState {
  const kind = isRegularNonSymlinkFile(lockPath);
  if (kind === "absent") return "absent";
  if (kind !== "file") return "unknown";
  const target = linuxDevMajorMinorInode(lockPath);
  if (!target) return "unknown";
  try {
    const raw = readFileSync("/proc/locks", "utf8");
    for (const line of raw.split("\n")) {
      if (!line.includes(target)) continue;
      const fields = line.trim().split(/\s+/);
      if (
        fields.length >= 6 &&
        fields[1] === "FLOCK" &&
        fields[3] === "WRITE" &&
        fields[5] === target
      ) {
        return "held";
      }
    }
    return "free";
  } catch {
    return "unknown";
  }
}

function probePosixPerlFlockFile(
  lockPath: string,
  execFileFn?: LeaseFlockProbeExecFileSync,
): InstanceLeaseLockState {
  const kind = isRegularNonSymlinkFile(lockPath);
  if (kind === "absent") return "absent";
  if (kind !== "file") return "unknown";
  const runExec = execFileFn ?? defaultFlockExecFileSync;
  for (const perlBinary of ["/usr/bin/perl", "perl"]) {
    try {
      runExec(perlBinary, ["-e", DARWIN_FLOCK_PERL_SCRIPT, "--", lockPath], {
        encoding: "utf8",
        timeout: DARWIN_FLOCK_PROBE_TIMEOUT_MS,
        stdio: ["ignore", "ignore", "ignore"],
        windowsHide: true,
      });
      return "free";
    } catch (error) {
      const err = error as NodeJS.ErrnoException & {
        readonly status?: number | null;
      };
      if (perlBinary === "/usr/bin/perl" && err.code === "ENOENT") {
        continue;
      }
      if (err.status === 1) return "held";
      if (err.status === 3) return "absent";
      return "unknown";
    }
  }
  return "unknown";
}

export function isLinuxFlockHeld(lockPath: string): boolean {
  if (process.platform !== "linux") return false;
  return probeLinuxFlockFile(lockPath) === "held";
}

/**
 * Probes the authoritative OS `flock` lock state of the daemon instance lease
 * file(s) in `stateDirectory`:
 * - On Linux, reads `/proc/locks` directly (zero subprocesses, zero lock touches)
 *   and falls back to non-blocking `perl` `flock` only if `/proc/locks` is unreadable.
 * - On macOS (`darwin`), probes non-blocking `flock(LOCK_EX | LOCK_NB)` via
 *   system `/usr/bin/perl` and immediately unlocks + closes if free.
 */
export function probeInstanceLeaseLock(
  stateDirectory: string,
  options?: Pick<ProbeInstanceLeaseOptions, "platform" | "flockExecFile">,
): InstanceLeaseLockState {
  const platform = options?.platform ?? process.platform;
  if (platform === "win32") return "unknown";

  const resolvedDir = path.resolve(stateDirectory);
  const candidates: string[] = [
    path.join(resolvedDir, INSTANCE_LEASE_LOCK_NAME),
  ];
  const legacyPath = path.join(resolvedDir, LEGACY_LOCK_NAME);
  if (isRegularNonSymlinkFile(legacyPath) === "file") {
    candidates.push(legacyPath);
  }

  let sawFree = false;
  let sawUnknown = false;
  for (const candidate of candidates) {
    let state: InstanceLeaseLockState;
    if (
      platform === "linux" &&
      process.platform === "linux" &&
      !options?.flockExecFile
    ) {
      state = probeLinuxFlockFile(candidate);
      if (
        state === "unknown" &&
        isRegularNonSymlinkFile(candidate) === "file"
      ) {
        state = probePosixPerlFlockFile(candidate);
      }
    } else if (
      platform === "darwin" &&
      (process.platform === "darwin" || options?.flockExecFile !== undefined)
    ) {
      state = probePosixPerlFlockFile(candidate, options?.flockExecFile);
    } else if (options?.flockExecFile !== undefined) {
      state = probePosixPerlFlockFile(candidate, options.flockExecFile);
    } else {
      state =
        isRegularNonSymlinkFile(candidate) === "absent" ? "absent" : "unknown";
    }

    if (state === "held") return "held";
    if (state === "free") sawFree = true;
    if (state === "unknown") sawUnknown = true;
  }

  if (sawFree && !sawUnknown) return "free";
  if (sawUnknown) return "unknown";
  return "absent";
}

/**
 * Probes the tri-state instance lease state (`"held"`, `"free"`, or `"unknown"`)
 * for `stateDirectory`.
 *
 * Fail-closed guarantees:
 * 1. When an OS lease lock file (`daemon-instance.lock` or regular-file
 *    `daemon.lock`) exists and its OS `flock` state is `"held"` or `"free"`,
 *    that OS lock state is authoritative.
 * 2. When a POSIX OS lease lock file exists on disk and probing returns
 *    `"unknown"` (e.g. transient `ETIMEDOUT` or `EPERM`), NEVER treat it as
 *    `"free"` (even when `owner.json` is absent): return `"held"` if live
 *    `owner.json` verification confirms a live daemon, otherwise `"unknown"` so
 *    callers keep polling within `stopGraceMs` and fail closed on timeout.
 * 3. When no lock file is present on disk (or on `win32` where `flock` is not
 *    available), consult `owner.json` with positive live OS identity
 *    verification (`captureAttachedProcessIdentity`).
 */
export function probeDaemonInstanceLeaseState(
  stateDirectory: string | undefined,
  expectedOwner?: Pick<DaemonOwnerRecord, "pid" | "nonce">,
  options?: ProbeInstanceLeaseOptions,
): DaemonInstanceLeaseState {
  if (!stateDirectory) return "free";
  const platform = options?.platform ?? process.platform;
  const lockState = probeInstanceLeaseLock(stateDirectory, {
    platform,
    ...(options?.flockExecFile ? { flockExecFile: options.flockExecFile } : {}),
  });
  if (lockState === "held") return "held";
  if (lockState === "free") return "free";

  const currentOwner = readDaemonOwnerFile(stateDirectory);
  if (currentOwner) {
    const ownerMatches =
      !expectedOwner ||
      (currentOwner.pid === expectedOwner.pid &&
        currentOwner.nonce === expectedOwner.nonce);
    if (ownerMatches) {
      const verified = captureAttachedProcessIdentity(currentOwner.pid, {
        stateDirectory,
        platform,
        ...(options?.executablePath
          ? { executablePath: options.executablePath }
          : {}),
        ...(options?.processExecFile
          ? { execFile: options.processExecFile }
          : {}),
      });
      if (verified) {
        return verified.osVerified ? "held" : "unknown";
      }
    }
  }

  // On POSIX, if a lock file exists on disk and probing it returned "unknown",
  // never treat the lease as free until a probe positively confirms "free".
  if (lockState === "unknown" && platform !== "win32") {
    return "unknown";
  }
  return "free";
}

/**
 * Fail-closed boolean wrapper around `probeDaemonInstanceLeaseState`: returns
 * `true` for both `"held"` and `"unknown"` and `false` ONLY when `"free"`.
 */
export function isDaemonInstanceLeaseHeld(
  stateDirectory: string | undefined,
  expectedOwner?: Pick<DaemonOwnerRecord, "pid" | "nonce">,
  options?: ProbeInstanceLeaseOptions,
): boolean {
  return (
    probeDaemonInstanceLeaseState(stateDirectory, expectedOwner, options) !==
    "free"
  );
}

/**
 * Probes whether a daemon is still accepting connections on the Desktop Bridge
 * Unix socket or Windows Named Pipe without sending a `hello` frame so an
 * active peer is never evicted.
 */
export function isDesktopBridgeSocketReachable(
  socketPath: string | undefined,
  timeoutMs = BRIDGE_REACHABILITY_TIMEOUT_MS,
): Promise<boolean> {
  if (!socketPath) return Promise.resolve(false);
  const isNamedPipe = isWindowsNamedPipePath(socketPath);
  if (!isNamedPipe) {
    try {
      const info = lstatSync(socketPath);
      if (info.isSymbolicLink() || !info.isSocket()) {
        return Promise.resolve(false);
      }
    } catch {
      return Promise.resolve(false);
    }
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const conn = createConnection(socketPath);
    const finish = (reachable: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.removeAllListeners();
      if (!conn.destroyed) conn.destroy();
      resolve(reachable);
    };
    const timer = setTimeout(() => finish(true), timeoutMs);
    timer.unref?.();
    conn.once("connect", () => finish(true));
    conn.once("error", () => finish(false));
  });
}
