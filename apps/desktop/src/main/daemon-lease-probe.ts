import { lstatSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";

import { isWindowsNamedPipePath } from "./computer-daemon-bridge.js";
import {
  isProcessExited,
  readDaemonOwnerFile,
  type DaemonOwnerRecord,
} from "./daemon-process-exit.js";

const INSTANCE_LEASE_LOCK_NAME = "daemon-instance.lock";
const BRIDGE_REACHABILITY_TIMEOUT_MS = 150;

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

export function isLinuxFlockHeld(lockPath: string): boolean {
  if (process.platform !== "linux") return false;
  const target = linuxDevMajorMinorInode(lockPath);
  if (!target) return false;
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
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Checks without spawning subprocesses or perturbing any lock whether a
 * previous daemon still holds the instance lease for `stateDirectory`.
 *
 * Returns true if either:
 * 1. `daemon.lock/owner.json` still records a live owner process (matching
 *    `expectedOwner` when supplied, or any live owner record), or
 * 2. On Linux, `/proc/locks` reports an active exclusive `FLOCK` on
 *    `daemon-instance.lock`.
 */
export function isDaemonInstanceLeaseHeld(
  stateDirectory: string | undefined,
  expectedOwner?: Pick<DaemonOwnerRecord, "pid" | "nonce">,
): boolean {
  if (!stateDirectory) return false;
  const currentOwner = readDaemonOwnerFile(stateDirectory);
  if (currentOwner) {
    if (expectedOwner) {
      if (
        currentOwner.pid === expectedOwner.pid &&
        currentOwner.nonce === expectedOwner.nonce &&
        !isProcessExited(currentOwner.pid)
      ) {
        return true;
      }
    } else if (!isProcessExited(currentOwner.pid)) {
      return true;
    }
  }
  const lockPath = path.join(
    path.resolve(stateDirectory),
    INSTANCE_LEASE_LOCK_NAME,
  );
  return isLinuxFlockHeld(lockPath);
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
