import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
} from "node:fs";
import path from "node:path";

import {
  canonicalPathForComparison,
  defaultEffectiveUid,
  isSafeKillableChildPid,
} from "./computer-daemon-bridge.js";

const OWNER_LOCK_DIR_NAME = "daemon.lock";
const OWNER_FILE_NAME = "owner.json";
const MAX_OWNER_FILE_BYTES = 64 * 1024;
const DARWIN_PS_TIMEOUT_MS = 500;
const DARWIN_PS_LINE_PATTERN =
  /^(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.*))?$/;

export interface AttachedDaemonProcessIdentity {
  readonly pid: number;
  readonly platform: NodeJS.Platform;
  readonly verification: "owner_file" | "proc_stat" | "ps_lstart";
  readonly startTime?: string;
  readonly stateDirectory?: string;
  readonly ownerFilePath?: string;
  readonly ownerNonce?: string;
  readonly expectedUid?: number;
}

export interface CaptureAttachedProcessOptions {
  readonly stateDirectory?: string;
  readonly executablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly expectedUid?: number;
}

export interface DaemonOwnerRecord {
  readonly ownerFilePath: string;
  readonly pid: number;
  readonly processGroupId: number;
  readonly startTime: string;
  readonly nonce: string;
}

interface LinuxProcessSnapshot {
  readonly state: string;
  readonly startTime: string;
  readonly uid: number;
  readonly exePath?: string;
  readonly argv: readonly string[];
}

interface DarwinProcessSnapshot {
  readonly uid: number;
  readonly state: string;
  readonly startTime: string;
  readonly command: string;
}

export function isProcessExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ESRCH";
  }
}

export function signalProcess(
  pid: number,
  signal: "SIGTERM" | "SIGKILL",
): "sent" | "esrch" | "failed" {
  try {
    process.kill(pid, signal);
    return "sent";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ESRCH") return "esrch";
    return "failed";
  }
}

export function normalizeProcessStartTime(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

export function parseLinuxProcStat(
  raw: string,
): { readonly state: string; readonly startTime: string } | undefined {
  const closeIdx = raw.lastIndexOf(")");
  if (closeIdx < 0) return undefined;
  const fields = raw
    .slice(closeIdx + 1)
    .trim()
    .split(/\s+/);
  if (fields.length < 20) return undefined;
  const state = fields[0];
  const startTime = fields[19];
  if (!state || !startTime || !/^\d+$/.test(startTime)) return undefined;
  return { state, startTime };
}

export function parseDarwinPsLine(
  raw: string,
): DarwinProcessSnapshot | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const match = DARWIN_PS_LINE_PATTERN.exec(trimmed);
  if (!match) return undefined;
  const uid = Number(match[1]);
  const stat = match[2];
  const startTime = match[3];
  const command = match[4]?.trim() ?? "";
  if (!Number.isInteger(uid) || uid < 0 || !stat || !startTime) {
    return undefined;
  }
  return {
    uid,
    state: stat.slice(0, 1),
    startTime: normalizeProcessStartTime(startTime),
    command,
  };
}

export function readDaemonOwnerFile(
  stateDirectory: string,
): DaemonOwnerRecord | undefined {
  if (!stateDirectory) return undefined;
  const lockDir = path.join(path.resolve(stateDirectory), OWNER_LOCK_DIR_NAME);
  const ownerFilePath = path.join(lockDir, OWNER_FILE_NAME);
  let fd: number | undefined;
  try {
    const dirInfo = lstatSync(lockDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return undefined;
    const fileInfo = lstatSync(ownerFilePath);
    if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) return undefined;
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(ownerFilePath, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_OWNER_FILE_BYTES) {
      return undefined;
    }
    const buf = Buffer.alloc(stat.size);
    const bytesRead = readSync(fd, buf, 0, stat.size, 0);
    if (bytesRead <= 0) return undefined;
    const parsed = JSON.parse(
      buf.subarray(0, bytesRead).toString("utf8"),
    ) as Record<string, unknown>;
    const pid = typeof parsed.pid === "number" ? Math.trunc(parsed.pid) : -1;
    const processGroupId =
      typeof parsed.processGroupId === "number"
        ? Math.trunc(parsed.processGroupId)
        : -1;
    const startTime =
      typeof parsed.startTime === "string" ? parsed.startTime.trim() : "";
    const nonce = typeof parsed.nonce === "string" ? parsed.nonce.trim() : "";
    if (
      !isSafeKillableChildPid(pid) ||
      processGroupId < 1 ||
      !startTime ||
      !nonce
    ) {
      return undefined;
    }
    return {
      ownerFilePath,
      pid,
      processGroupId,
      startTime,
      nonce,
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function inspectLinuxProcess(
  pid: number,
): LinuxProcessSnapshot | "esrch" | undefined {
  let rawStat: string;
  try {
    rawStat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ESRCH") return "esrch";
    return undefined;
  }
  const stat = parseLinuxProcStat(rawStat);
  if (!stat) return undefined;

  let uid = -1;
  try {
    const rawStatus = readFileSync(`/proc/${String(pid)}/status`, "utf8");
    const uidMatch = /^Uid:\s+(\d+)\s+(\d+)/m.exec(rawStatus);
    if (uidMatch) {
      uid = Number(uidMatch[2]);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ESRCH") return "esrch";
    return undefined;
  }
  if (!Number.isInteger(uid) || uid < 0) return undefined;

  let exePath: string | undefined;
  try {
    const rawExe = readlinkSync(`/proc/${String(pid)}/exe`);
    exePath = rawExe.endsWith(" (deleted)") ? rawExe.slice(0, -10) : rawExe;
  } catch {
    exePath = undefined;
  }

  let argv: string[] = [];
  try {
    const rawCmdline = readFileSync(`/proc/${String(pid)}/cmdline`, "utf8");
    argv = rawCmdline.split("\0").filter((item) => item.length > 0);
  } catch {
    // Keep empty argv when /proc/<pid>/cmdline is unreadable.
  }

  return {
    state: stat.state,
    startTime: stat.startTime,
    uid,
    ...(exePath ? { exePath } : {}),
    argv,
  };
}

function inspectDarwinProcess(
  pid: number,
): DarwinProcessSnapshot | "esrch" | undefined {
  for (const psBinary of ["/bin/ps", "ps"]) {
    try {
      const stdout = execFileSync(
        psBinary,
        ["-ww", "-o", "uid=,stat=,lstart=,command=", "-p", String(pid)],
        {
          env: { ...process.env, LC_ALL: "C" },
          encoding: "utf8",
          timeout: DARWIN_PS_TIMEOUT_MS,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      const firstLine = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      if (!firstLine) {
        return isProcessExited(pid) ? "esrch" : undefined;
      }
      return parseDarwinPsLine(firstLine);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (psBinary === "/bin/ps" && code === "ENOENT") {
        continue;
      }
      return isProcessExited(pid) ? "esrch" : undefined;
    }
  }
  return isProcessExited(pid) ? "esrch" : undefined;
}

function linuxExecutableMatches(
  proc: LinuxProcessSnapshot,
  executablePath: string | undefined,
): boolean {
  if (!executablePath) return false;
  const expected = canonicalPathForComparison(executablePath, "linux");
  if (
    proc.exePath &&
    canonicalPathForComparison(proc.exePath, "linux") === expected
  ) {
    return true;
  }
  for (const arg of proc.argv) {
    if (
      path.isAbsolute(arg) &&
      canonicalPathForComparison(arg, "linux") === expected
    ) {
      return true;
    }
  }
  return false;
}

function darwinCommandMatches(
  command: string,
  executablePath: string | undefined,
): boolean {
  if (!executablePath || !command) return false;
  const expected = canonicalPathForComparison(executablePath, "darwin");
  const normalizedCommand = command.toLowerCase();
  if (
    normalizedCommand.includes(expected) ||
    normalizedCommand.includes(executablePath.toLowerCase())
  ) {
    return true;
  }
  const firstToken = command.split(/\s+/)[0];
  return Boolean(
    firstToken &&
    path.isAbsolute(firstToken) &&
    canonicalPathForComparison(firstToken, "darwin") === expected,
  );
}

/**
 * Captures an OS-verified process identity for a live attached daemon PID.
 *
 * Requires positive ownership evidence (a matching `daemon.lock/owner.json`
 * lease record or a matching live process executable owned by the current user)
 * so fake test PIDs or unrelated OS processes are never waited on or signaled.
 */
export function captureAttachedProcessIdentity(
  pid: number | undefined,
  options?: CaptureAttachedProcessOptions,
): AttachedDaemonProcessIdentity | undefined {
  if (!isSafeKillableChildPid(pid)) return undefined;
  if (isProcessExited(pid)) return undefined;

  const platform = options?.platform ?? process.platform;
  const expectedUid = options?.expectedUid ?? defaultEffectiveUid();
  const owner = options?.stateDirectory
    ? readDaemonOwnerFile(options.stateDirectory)
    : undefined;
  const ownerMatches = owner !== undefined && owner.pid === pid;

  if (platform === "linux") {
    if (process.platform !== "linux") {
      if (ownerMatches) {
        return {
          pid,
          platform,
          verification: "owner_file",
          startTime: owner.startTime,
          ...(options?.stateDirectory
            ? { stateDirectory: options.stateDirectory }
            : {}),
          ownerFilePath: owner.ownerFilePath,
          ownerNonce: owner.nonce,
          expectedUid,
        };
      }
      return undefined;
    }
    const proc = inspectLinuxProcess(pid);
    if (
      !proc ||
      proc === "esrch" ||
      proc.state === "Z" ||
      proc.state === "X" ||
      proc.uid !== expectedUid
    ) {
      return undefined;
    }
    if (ownerMatches && owner.startTime === proc.startTime) {
      return {
        pid,
        platform,
        verification: "owner_file",
        startTime: proc.startTime,
        ...(options?.stateDirectory
          ? { stateDirectory: options.stateDirectory }
          : {}),
        ownerFilePath: owner.ownerFilePath,
        ownerNonce: owner.nonce,
        expectedUid,
      };
    }
    if (linuxExecutableMatches(proc, options?.executablePath)) {
      return {
        pid,
        platform,
        verification: "proc_stat",
        startTime: proc.startTime,
        expectedUid,
      };
    }
    return undefined;
  }

  if (platform === "darwin") {
    const proc =
      process.platform === "darwin" ? inspectDarwinProcess(pid) : undefined;
    if (proc === "esrch") return undefined;
    if (!proc) {
      // Restricted macOS sandboxes may deny /bin/ps with EPERM; fall back to
      // the authenticated daemon.lock/owner.json lease record when present.
      if (ownerMatches) {
        return {
          pid,
          platform,
          verification: "owner_file",
          startTime: normalizeProcessStartTime(owner.startTime),
          ...(options?.stateDirectory
            ? { stateDirectory: options.stateDirectory }
            : {}),
          ownerFilePath: owner.ownerFilePath,
          ownerNonce: owner.nonce,
          expectedUid,
        };
      }
      return undefined;
    }
    if (proc.state === "Z" || proc.uid !== expectedUid) {
      return undefined;
    }
    if (
      ownerMatches &&
      normalizeProcessStartTime(owner.startTime) === proc.startTime
    ) {
      return {
        pid,
        platform,
        verification: "owner_file",
        startTime: proc.startTime,
        ...(options?.stateDirectory
          ? { stateDirectory: options.stateDirectory }
          : {}),
        ownerFilePath: owner.ownerFilePath,
        ownerNonce: owner.nonce,
        expectedUid,
      };
    }
    if (darwinCommandMatches(proc.command, options?.executablePath)) {
      return {
        pid,
        platform,
        verification: "ps_lstart",
        startTime: proc.startTime,
        expectedUid,
      };
    }
    return undefined;
  }

  if (ownerMatches) {
    return {
      pid,
      platform,
      verification: "owner_file",
      startTime: owner.startTime,
      ...(options?.stateDirectory
        ? { stateDirectory: options.stateDirectory }
        : {}),
      ownerFilePath: owner.ownerFilePath,
      ownerNonce: owner.nonce,
    };
  }
  return undefined;
}

/**
 * Returns true once the captured daemon OS process is confirmed exited (either
 * absent via ESRCH, zombie/dead, or its PID has been reused by a process with a
 * different start time or UID).
 */
export function probeAttachedProcessExit(
  identity: AttachedDaemonProcessIdentity,
  options?: { readonly deepCheck?: boolean },
): boolean {
  if (isProcessExited(identity.pid)) return true;

  if (identity.platform === "linux" && process.platform === "linux") {
    const proc = inspectLinuxProcess(identity.pid);
    if (proc === "esrch") return true;
    if (!proc) return false;
    if (proc.state === "Z" || proc.state === "X") return true;
    if (identity.expectedUid !== undefined && proc.uid !== identity.expectedUid)
      return true;
    if (identity.startTime && proc.startTime !== identity.startTime)
      return true;
    return false;
  }

  if (
    identity.platform === "darwin" &&
    process.platform === "darwin" &&
    options?.deepCheck
  ) {
    const proc = inspectDarwinProcess(identity.pid);
    if (proc === "esrch") return true;
    if (!proc) return false;
    if (proc.state === "Z") return true;
    if (identity.expectedUid !== undefined && proc.uid !== identity.expectedUid)
      return true;
    if (
      identity.startTime &&
      proc.startTime !== normalizeProcessStartTime(identity.startTime)
    ) {
      return true;
    }
    return false;
  }

  return false;
}

function ownerRecordStillMatches(
  identity: AttachedDaemonProcessIdentity,
): boolean {
  const stateDir =
    identity.stateDirectory ??
    (identity.ownerFilePath
      ? path.dirname(path.dirname(identity.ownerFilePath))
      : undefined);
  if (!stateDir || !identity.ownerNonce) return false;
  const owner = readDaemonOwnerFile(stateDir);
  return Boolean(
    owner && owner.pid === identity.pid && owner.nonce === identity.ownerNonce,
  );
}

/**
 * Re-verifies process identity immediately before escalating to an OS signal so
 * a reused PID or foreign process is never signaled.
 */
export function canSafelySignalAttachedProcess(
  identity: AttachedDaemonProcessIdentity,
): "signal" | "exited" | "skip" {
  if (probeAttachedProcessExit(identity, { deepCheck: true })) {
    return "exited";
  }
  if (identity.platform === "win32") {
    return ownerRecordStillMatches(identity) ? "signal" : "skip";
  }
  if (identity.platform === "linux") {
    if (process.platform !== "linux") {
      return ownerRecordStillMatches(identity) ? "signal" : "skip";
    }
    const proc = inspectLinuxProcess(identity.pid);
    if (proc === "esrch") return "exited";
    if (!proc) return "skip";
    if (
      proc.state === "Z" ||
      proc.state === "X" ||
      (identity.expectedUid !== undefined &&
        proc.uid !== identity.expectedUid) ||
      (identity.startTime !== undefined &&
        proc.startTime !== identity.startTime)
    ) {
      return "exited";
    }
    return "signal";
  }
  if (identity.platform === "darwin") {
    if (process.platform !== "darwin") {
      return ownerRecordStillMatches(identity) ? "signal" : "skip";
    }
    const proc = inspectDarwinProcess(identity.pid);
    if (proc === "esrch") return "exited";
    if (!proc) {
      return ownerRecordStillMatches(identity) ? "signal" : "skip";
    }
    if (
      proc.state === "Z" ||
      (identity.expectedUid !== undefined &&
        proc.uid !== identity.expectedUid) ||
      (identity.startTime !== undefined &&
        proc.startTime !== normalizeProcessStartTime(identity.startTime))
    ) {
      return "exited";
    }
    return "signal";
  }
  return "skip";
}
