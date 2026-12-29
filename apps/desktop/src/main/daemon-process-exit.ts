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
const WINDOWS_INSPECT_TIMEOUT_MS = 1_500;
const WINDOWS_EPOCH_OFFSET_MS = 11_644_473_600_000n;
const WINDOWS_TICKS_PER_MS = 10_000n;
const WINDOWS_ISO_CAPTURE_TOLERANCE_TICKS = 10_000_000n;
const STRICT_POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const DARWIN_PS_LINE_PATTERN =
  /^(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.*))?$/;

export type ProcessInspectExecFileSync = (
  file: string,
  args: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly encoding: "utf8";
    readonly timeout: number;
    readonly stdio: ["ignore", "pipe", "ignore"];
    readonly windowsHide: true;
  },
) => string;

export interface AttachedDaemonProcessIdentity {
  readonly pid: number;
  readonly platform: NodeJS.Platform;
  readonly verification:
    | "owner_file"
    | "proc_stat"
    | "ps_lstart"
    | "win32_process";
  /**
   * True only when live OS process inspection positively verified the running
   * process's start time and owner/image identity at capture time. Signaling is
   * strictly forbidden whenever this is false.
   */
  readonly osVerified: boolean;
  readonly startTime?: string;
  readonly executablePath?: string;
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
  readonly execFile?: ProcessInspectExecFileSync;
}

export interface ProbeAttachedProcessOptions {
  readonly deepCheck?: boolean;
  readonly execFile?: ProcessInspectExecFileSync;
}

export interface CanSafelySignalOptions {
  readonly execFile?: ProcessInspectExecFileSync;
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

interface WindowsProcessSnapshot {
  readonly pid: number;
  readonly startTime: string;
  readonly executablePath?: string;
}

const defaultExecFileSync: ProcessInspectExecFileSync = (file, args, options) =>
  execFileSync(file, args, {
    ...options,
    windowsHide: true,
  });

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

function parseStrictPositiveInt(
  value: unknown,
  minValue: number,
): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= minValue ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!STRICT_POSITIVE_INT_PATTERN.test(trimmed)) return undefined;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= minValue
      ? parsed
      : undefined;
  }
  return undefined;
}

export function parseWindowsProcessInspectOutput(
  raw: string,
  expectedPid: number,
): WindowsProcessSnapshot | "esrch" | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: {
    missing?: unknown;
    pid?: unknown;
    fileTime?: unknown;
    exe?: unknown;
  };
  try {
    parsed = JSON.parse(trimmed) as typeof parsed;
  } catch {
    return undefined;
  }
  if (parsed.missing === true) return "esrch";
  const parsedPid = parseStrictPositiveInt(parsed.pid, 2);
  if (parsedPid === undefined || parsedPid !== expectedPid) {
    return undefined;
  }
  // Windows FILETIME values exceed IEEE-754 MAX_SAFE_INTEGER (53 bits), so
  // require an exact positive decimal string rather than a lossy JS number.
  const rawFileTime =
    typeof parsed.fileTime === "string" ? parsed.fileTime.trim() : "";
  if (!STRICT_POSITIVE_INT_PATTERN.test(rawFileTime)) {
    return undefined;
  }
  const exe =
    typeof parsed.exe === "string" && parsed.exe.trim().length > 0
      ? parsed.exe.trim()
      : undefined;
  return {
    pid: expectedPid,
    startTime: `windows:${rawFileTime}`,
    ...(exe ? { executablePath: exe } : {}),
  };
}

function parseWindowsFileTime(raw: string): bigint | undefined {
  const match = /^windows:([1-9]\d*)$/.exec(raw.trim());
  if (!match?.[1]) return undefined;
  try {
    return BigInt(match[1]);
  } catch {
    return undefined;
  }
}

function windowsFileTimesEqualExact(a: string, b: string): boolean {
  const ftA = parseWindowsFileTime(a);
  const ftB = parseWindowsFileTime(b);
  return ftA !== undefined && ftB !== undefined && ftA === ftB;
}

function windowsOwnerStartTimeMatchesLive(
  ownerStartTime: string,
  liveStartTime: string,
): boolean {
  const trimmedOwner = ownerStartTime.trim();
  if (trimmedOwner.startsWith("windows:")) {
    return windowsFileTimesEqualExact(trimmedOwner, liveStartTime);
  }
  if (STRICT_POSITIVE_INT_PATTERN.test(trimmedOwner)) {
    return windowsFileTimesEqualExact(`windows:${trimmedOwner}`, liveStartTime);
  }
  // Reconcile legacy coarse ISO timestamps from owner.json ONLY at initial
  // capture (within < 1000ms); post-capture checks always require exact BigInt
  // FILETIME equality with 0-tick tolerance.
  const liveFt = parseWindowsFileTime(liveStartTime);
  const ownerMs = Date.parse(trimmedOwner);
  if (liveFt === undefined || !Number.isFinite(ownerMs)) return false;
  const ownerFt =
    (BigInt(Math.trunc(ownerMs)) + WINDOWS_EPOCH_OFFSET_MS) *
    WINDOWS_TICKS_PER_MS;
  const diff = liveFt >= ownerFt ? liveFt - ownerFt : ownerFt - liveFt;
  return diff < WINDOWS_ISO_CAPTURE_TOLERANCE_TICKS;
}

function windowsExecutableMatches(
  liveExe: string | undefined,
  expectedExe: string | undefined,
): boolean {
  if (!liveExe || !expectedExe) return false;
  return (
    canonicalPathForComparison(liveExe, "win32") ===
    canonicalPathForComparison(expectedExe, "win32")
  );
}

function darwinOwnerStartTimeMatches(
  ownerStartTime: string,
  utcPsStartTime: string,
): boolean {
  const normalizedOwner = normalizeProcessStartTime(ownerStartTime);
  const normalizedPs = normalizeProcessStartTime(utcPsStartTime);
  if (normalizedOwner === normalizedPs) return true;
  const psUtcMs = Date.parse(`${normalizedPs} UTC`);
  const ownerLocalMs = Date.parse(normalizedOwner);
  return (
    Number.isFinite(psUtcMs) &&
    Number.isFinite(ownerLocalMs) &&
    Math.abs(psUtcMs - ownerLocalMs) <= 1_000
  );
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
    const pid = parseStrictPositiveInt(parsed.pid, 2) ?? -1;
    const processGroupId =
      parseStrictPositiveInt(parsed.processGroupId, 1) ?? -1;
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
  execFileFn?: ProcessInspectExecFileSync,
): DarwinProcessSnapshot | "esrch" | undefined {
  if (!execFileFn && process.platform !== "darwin") {
    return undefined;
  }
  const runExec = execFileFn ?? defaultExecFileSync;
  for (const psBinary of ["/bin/ps", "ps"]) {
    try {
      const stdout = runExec(
        psBinary,
        ["-ww", "-o", "uid=,stat=,lstart=,command=", "-p", String(pid)],
        {
          env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
          encoding: "utf8",
          timeout: DARWIN_PS_TIMEOUT_MS,
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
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

function inspectWindowsProcess(
  pid: number,
  execFileFn?: ProcessInspectExecFileSync,
): WindowsProcessSnapshot | "esrch" | undefined {
  if (!isSafeKillableChildPid(pid)) return undefined;
  if (!execFileFn && process.platform !== "win32") {
    return undefined;
  }
  const runExec = execFileFn ?? defaultExecFileSync;
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const powershellBin = path.win32.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    `  $p = [System.Diagnostics.Process]::GetProcessById(${String(pid)})`,
    "  $ft = $p.StartTime.ToFileTimeUtc().ToString()",
    "  $exe = ''",
    "  try { $exe = $p.MainModule.FileName } catch {",
    `    try { $cim = Get-CimInstance Win32_Process -Filter 'ProcessId=${String(pid)}' -ErrorAction SilentlyContinue; if ($cim -and $cim.ExecutablePath) { $exe = [string]$cim.ExecutablePath } } catch {}`,
    "  }",
    `  [PSCustomObject]@{ pid = ${String(pid)}; fileTime = $ft; exe = [string]$exe } | ConvertTo-Json -Compress`,
    "} catch [System.ArgumentException] {",
    "  '{\"missing\":true}'",
    "}",
  ].join("; ");
  try {
    const stdout = runExec(
      powershellBin,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
      ],
      {
        encoding: "utf8",
        timeout: WINDOWS_INSPECT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    const parsed = parseWindowsProcessInspectOutput(stdout, pid);
    if (parsed === "esrch") return "esrch";
    if (parsed) return parsed;
    return isProcessExited(pid) ? "esrch" : undefined;
  } catch {
    return isProcessExited(pid) ? "esrch" : undefined;
  }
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
 *
 * When live OS inspection is unavailable (e.g. macOS `/bin/ps` EPERM or missing
 * Windows process inspection), any fallback identity based on `owner.json` is
 * marked `osVerified: false`, which permits passive exit waiting (`ESRCH`) but
 * strictly forbids sending OS signals (`canSafelySignalAttachedProcess` returns
 * `"skip"`).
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
          osVerified: false,
          startTime: owner.startTime,
          ...(options?.executablePath
            ? { executablePath: options.executablePath }
            : {}),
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
    if (ownerMatches) {
      if (owner.startTime === proc.startTime) {
        return {
          pid,
          platform,
          verification: "owner_file",
          osVerified: true,
          startTime: proc.startTime,
          ...(options?.executablePath
            ? { executablePath: options.executablePath }
            : {}),
          ...(options?.stateDirectory
            ? { stateDirectory: options.stateDirectory }
            : {}),
          ownerFilePath: owner.ownerFilePath,
          ownerNonce: owner.nonce,
          expectedUid,
        };
      }
      // Conflicting owner.json start time for the same PID proves PID reuse.
      return undefined;
    }
    if (linuxExecutableMatches(proc, options?.executablePath)) {
      return {
        pid,
        platform,
        verification: "proc_stat",
        osVerified: true,
        startTime: proc.startTime,
        ...(options?.executablePath
          ? { executablePath: options.executablePath }
          : {}),
        expectedUid,
      };
    }
    return undefined;
  }

  if (platform === "darwin") {
    const proc = inspectDarwinProcess(pid, options?.execFile);
    if (proc === "esrch") return undefined;
    if (!proc) {
      // Restricted macOS sandboxes may deny /bin/ps with EPERM. Allow passive
      // exit waiting when owner.json matches, but mark osVerified: false so no
      // OS signal is ever authorized without live OS identity verification.
      if (ownerMatches) {
        return {
          pid,
          platform,
          verification: "owner_file",
          osVerified: false,
          startTime: normalizeProcessStartTime(owner.startTime),
          ...(options?.executablePath
            ? { executablePath: options.executablePath }
            : {}),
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
    if (ownerMatches) {
      if (darwinOwnerStartTimeMatches(owner.startTime, proc.startTime)) {
        return {
          pid,
          platform,
          verification: "owner_file",
          osVerified: true,
          startTime: proc.startTime,
          ...(options?.executablePath
            ? { executablePath: options.executablePath }
            : {}),
          ...(options?.stateDirectory
            ? { stateDirectory: options.stateDirectory }
            : {}),
          ownerFilePath: owner.ownerFilePath,
          ownerNonce: owner.nonce,
          expectedUid,
        };
      }
      // Conflicting owner.json start time for the same PID proves PID reuse.
      return undefined;
    }
    if (darwinCommandMatches(proc.command, options?.executablePath)) {
      return {
        pid,
        platform,
        verification: "ps_lstart",
        osVerified: true,
        startTime: proc.startTime,
        ...(options?.executablePath
          ? { executablePath: options.executablePath }
          : {}),
        expectedUid,
      };
    }
    return undefined;
  }

  if (platform === "win32") {
    const proc = inspectWindowsProcess(pid, options?.execFile);
    if (proc === "esrch") return undefined;
    if (!proc) {
      // Without live OS process inspection, owner.json alone can never prove a
      // live PID was not reused after a crash. Permit passive exit waiting only
      // and strictly forbid OS signaling (osVerified: false).
      if (ownerMatches) {
        return {
          pid,
          platform,
          verification: "owner_file",
          osVerified: false,
          startTime: owner.startTime,
          ...(options?.executablePath
            ? { executablePath: options.executablePath }
            : {}),
          ...(options?.stateDirectory
            ? { stateDirectory: options.stateDirectory }
            : {}),
          ownerFilePath: owner.ownerFilePath,
          ownerNonce: owner.nonce,
        };
      }
      return undefined;
    }
    const exeConflict =
      Boolean(options?.executablePath) &&
      Boolean(proc.executablePath) &&
      !windowsExecutableMatches(proc.executablePath, options?.executablePath);
    if (ownerMatches) {
      if (
        windowsOwnerStartTimeMatchesLive(owner.startTime, proc.startTime) &&
        !exeConflict
      ) {
        return {
          pid,
          platform,
          verification: "owner_file",
          osVerified: true,
          startTime: proc.startTime,
          ...(proc.executablePath || options?.executablePath
            ? { executablePath: proc.executablePath ?? options?.executablePath }
            : {}),
          ...(options?.stateDirectory
            ? { stateDirectory: options.stateDirectory }
            : {}),
          ownerFilePath: owner.ownerFilePath,
          ownerNonce: owner.nonce,
        };
      }
      // Conflicting owner.json creation time or executable proves PID reuse;
      // never fall back to win32_process when owner.json disagrees.
      return undefined;
    }
    if (
      windowsExecutableMatches(proc.executablePath, options?.executablePath)
    ) {
      return {
        pid,
        platform,
        verification: "win32_process",
        osVerified: true,
        startTime: proc.startTime,
        ...(proc.executablePath ? { executablePath: proc.executablePath } : {}),
      };
    }
    return undefined;
  }

  return undefined;
}

/**
 * Returns true once the captured daemon OS process is confirmed exited (either
 * absent via ESRCH, zombie/dead, or its PID has been reused by a process with a
 * different start time, UID, or executable).
 */
export function probeAttachedProcessExit(
  identity: AttachedDaemonProcessIdentity,
  options?: ProbeAttachedProcessOptions,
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

  if (identity.platform === "darwin" && options?.deepCheck) {
    const proc = inspectDarwinProcess(identity.pid, options.execFile);
    if (proc === "esrch") return true;
    if (!proc) return false;
    if (proc.state === "Z") return true;
    if (identity.expectedUid !== undefined && proc.uid !== identity.expectedUid)
      return true;
    if (identity.startTime) {
      const sameStart = identity.osVerified
        ? proc.startTime === normalizeProcessStartTime(identity.startTime)
        : darwinOwnerStartTimeMatches(identity.startTime, proc.startTime);
      if (!sameStart) return true;
    }
    return false;
  }

  if (identity.platform === "win32" && options?.deepCheck) {
    const proc = inspectWindowsProcess(identity.pid, options.execFile);
    if (proc === "esrch") return true;
    if (!proc) return false;
    if (identity.startTime) {
      const sameStart = identity.osVerified
        ? windowsFileTimesEqualExact(identity.startTime, proc.startTime)
        : windowsOwnerStartTimeMatchesLive(identity.startTime, proc.startTime);
      if (!sameStart) return true;
    }
    if (
      identity.executablePath &&
      proc.executablePath &&
      !windowsExecutableMatches(proc.executablePath, identity.executablePath)
    ) {
      return true;
    }
    return false;
  }

  return false;
}

/**
 * Re-verifies live OS process identity immediately before escalating to an OS
 * signal so a reused PID or foreign process is never signaled.
 *
 * Fail-closed guarantee: NEVER authorizes signaling based solely on a stale
 * `owner.json` record when live OS process inspection fails or is unavailable.
 */
export function canSafelySignalAttachedProcess(
  identity: AttachedDaemonProcessIdentity,
  options?: CanSafelySignalOptions,
): "signal" | "exited" | "skip" {
  if (
    probeAttachedProcessExit(identity, {
      deepCheck: true,
      ...(options?.execFile ? { execFile: options.execFile } : {}),
    })
  ) {
    return "exited";
  }
  if (!identity.osVerified || !identity.startTime) {
    return "skip";
  }
  if (identity.platform === "linux") {
    if (process.platform !== "linux") {
      return "skip";
    }
    const proc = inspectLinuxProcess(identity.pid);
    if (proc === "esrch") return "exited";
    if (!proc) return "skip";
    if (
      proc.state === "Z" ||
      proc.state === "X" ||
      (identity.expectedUid !== undefined &&
        proc.uid !== identity.expectedUid) ||
      proc.startTime !== identity.startTime
    ) {
      return "exited";
    }
    if (
      identity.verification === "proc_stat" &&
      identity.executablePath &&
      !linuxExecutableMatches(proc, identity.executablePath)
    ) {
      return "exited";
    }
    return "signal";
  }
  if (identity.platform === "darwin") {
    const proc = inspectDarwinProcess(identity.pid, options?.execFile);
    if (proc === "esrch") return "exited";
    if (!proc) return "skip";
    if (
      proc.state === "Z" ||
      (identity.expectedUid !== undefined &&
        proc.uid !== identity.expectedUid) ||
      proc.startTime !== normalizeProcessStartTime(identity.startTime)
    ) {
      return "exited";
    }
    if (
      identity.verification === "ps_lstart" &&
      identity.executablePath &&
      !darwinCommandMatches(proc.command, identity.executablePath)
    ) {
      return "exited";
    }
    return "signal";
  }
  if (identity.platform === "win32") {
    const proc = inspectWindowsProcess(identity.pid, options?.execFile);
    if (proc === "esrch") return "exited";
    if (!proc) return "skip";
    if (!windowsFileTimesEqualExact(identity.startTime, proc.startTime)) {
      return "exited";
    }
    if (
      identity.executablePath &&
      proc.executablePath &&
      !windowsExecutableMatches(proc.executablePath, identity.executablePath)
    ) {
      return "exited";
    }
    return "signal";
  }
  return "skip";
}
