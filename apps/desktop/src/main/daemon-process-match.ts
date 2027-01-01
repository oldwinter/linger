import path from "node:path";

import { canonicalPathForComparison } from "./computer-daemon-bridge.js";

const WINDOWS_EPOCH_OFFSET_MS = 11_644_473_600_000n;
const WINDOWS_TICKS_PER_MS = 10_000n;
const WINDOWS_ISO_CAPTURE_TOLERANCE_TICKS = 10_000_000n;
const STRICT_POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const EXPLICIT_TZ_ISO_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const DARWIN_ANSIC_PATTERN =
  /^[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/;

const ANSIC_MONTHS: Readonly<Record<string, number>> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

const SCRIPT_INTERPRETER_BASENAMES = new Set([
  "node",
  "nodejs",
  "electron",
  "sh",
  "bash",
  "zsh",
  "dash",
  "python",
  "python3",
  "perl",
  "ruby",
]);

export function normalizeProcessStartTime(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

export function parseStrictPositiveInt(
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

export function isStrictPositiveIntString(raw: string): boolean {
  return STRICT_POSITIVE_INT_PATTERN.test(raw);
}

export function parseWindowsFileTime(raw: string): bigint | undefined {
  const match = /^windows:([1-9]\d*)$/.exec(raw.trim());
  if (!match?.[1]) return undefined;
  try {
    return BigInt(match[1]);
  } catch {
    return undefined;
  }
}

export function windowsFileTimesEqualExact(a: string, b: string): boolean {
  const ftA = parseWindowsFileTime(a);
  const ftB = parseWindowsFileTime(b);
  return ftA !== undefined && ftB !== undefined && ftA === ftB;
}

export function windowsOwnerStartTimeMatchesLive(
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
  if (!EXPLICIT_TZ_ISO_PATTERN.test(trimmedOwner)) return false;
  // Reconcile legacy coarse RFC3339 timestamps from owner.json ONLY at initial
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

export function windowsExecutableMatches(
  liveExe: string | undefined,
  expectedExe: string | undefined,
): boolean {
  if (!liveExe || !expectedExe) return false;
  return (
    canonicalPathForComparison(liveExe, "win32") ===
    canonicalPathForComparison(expectedExe, "win32")
  );
}

interface ParsedAnsicParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

function parseAnsicParts(raw: string): ParsedAnsicParts | undefined {
  const normalized = normalizeProcessStartTime(raw);
  const match = DARWIN_ANSIC_PATTERN.exec(normalized);
  if (!match) return undefined;
  const month = ANSIC_MONTHS[match[1]!];
  const day = Number(match[2]);
  const hour = Number(match[3]);
  const minute = Number(match[4]);
  const second = Number(match[5]);
  const year = Number(match[6]);
  if (
    month === undefined ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    year < 1970
  ) {
    return undefined;
  }
  return { year, month, day, hour, minute, second };
}

/**
 * Parses a macOS `LC_ALL=C TZ=UTC /bin/ps -o lstart=` ANSIC string strictly as
 * UTC integer epoch seconds.
 */
export function parseDarwinAnsicUtcEpochSec(raw: string): number | undefined {
  const p = parseAnsicParts(raw);
  if (!p) return undefined;
  const ms = Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== p.year ||
    check.getUTCMonth() !== p.month ||
    check.getUTCDate() !== p.day ||
    check.getUTCHours() !== p.hour ||
    check.getUTCMinutes() !== p.minute ||
    check.getUTCSeconds() !== p.second
  ) {
    return undefined;
  }
  return Math.floor(ms / 1_000);
}

/**
 * Parses a macOS `owner.json` `startTime` value into exact UTC epoch seconds.
 *
 * Accepts:
 * 1. Timezone-qualified RFC3339 / ISO-8601 (`Z` or `+/-HH:MM` offset; bare ISO
 *    without a timezone suffix is strictly rejected), or
 * 2. Go `instance_identity_darwin.go`'s local `time.ANSIC` string, parsed
 *    strictly in host local time (never compared directly against raw UTC text).
 */
export function parseDarwinOwnerEpochSec(
  ownerStartTime: string,
): number | undefined {
  const trimmed = ownerStartTime.trim();
  if (!trimmed) return undefined;
  if (EXPLICIT_TZ_ISO_PATTERN.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? Math.floor(ms / 1_000) : undefined;
  }
  const p = parseAnsicParts(trimmed);
  if (!p) return undefined;
  const localDate = new Date(
    p.year,
    p.month,
    p.day,
    p.hour,
    p.minute,
    p.second,
  );
  if (
    localDate.getFullYear() !== p.year ||
    localDate.getMonth() !== p.month ||
    localDate.getDate() !== p.day ||
    localDate.getHours() !== p.hour ||
    localDate.getMinutes() !== p.minute ||
    localDate.getSeconds() !== p.second
  ) {
    return undefined;
  }
  return Math.floor(localDate.getTime() / 1_000);
}

/**
 * Compares an `owner.json` `startTime` against a `LC_ALL=C TZ=UTC /bin/ps -o
 * lstart=` timestamp requiring an exact 0-second UTC epoch match.
 */
export function darwinOwnerStartTimeMatches(
  ownerStartTime: string,
  utcPsStartTime: string,
): boolean {
  const psUtcSec = parseDarwinAnsicUtcEpochSec(utcPsStartTime);
  if (psUtcSec === undefined) return false;
  const ownerSec = parseDarwinOwnerEpochSec(ownerStartTime);
  if (ownerSec === undefined) return false;
  return ownerSec === psUtcSec;
}

/**
 * Compares two `LC_ALL=C TZ=UTC /bin/ps -o lstart=` timestamps requiring an
 * exact 0-second UTC epoch match.
 */
export function darwinUtcStartTimesEqualExact(a: string, b: string): boolean {
  const secA = parseDarwinAnsicUtcEpochSec(a);
  const secB = parseDarwinAnsicUtcEpochSec(b);
  return secA !== undefined && secB !== undefined && secA === secB;
}

export function linuxExecutableMatches(
  proc: { readonly exePath?: string; readonly argv: readonly string[] },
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
  if (proc.argv.length >= 2) {
    const interpBase = path.posix
      .basename(proc.exePath ?? proc.argv[0] ?? "")
      .toLowerCase();
    const scriptArg = proc.argv[1]!;
    if (
      SCRIPT_INTERPRETER_BASENAMES.has(interpBase) &&
      path.isAbsolute(scriptArg) &&
      canonicalPathForComparison(scriptArg, "linux") === expected
    ) {
      return true;
    }
  }
  return false;
}

export type DarwinExecutableMatch = "match" | "mismatch" | "ambiguous";

export function isScriptInterpreterExecutable(executablePath: string): boolean {
  if (!executablePath || executablePath.trim().length === 0) return false;
  // Never trim executablePath so a binary named "node " is not misclassified.
  const base = path.posix.basename(executablePath).toLowerCase();
  return SCRIPT_INTERPRETER_BASENAMES.has(base);
}

function stripLeadingExecutable(
  command: string,
  comm: string,
):
  | { readonly kind: "ok"; readonly rest: string }
  | { readonly kind: "no_args" | "mismatch" } {
  if (!command || !comm) return { kind: "mismatch" };
  const cmdLower = command.toLowerCase();
  const commLower = comm.toLowerCase();
  if (cmdLower === commLower) return { kind: "no_args" };
  if (
    command.length > comm.length &&
    cmdLower.startsWith(commLower) &&
    command[comm.length] === " "
  ) {
    return { kind: "ok", rest: command.slice(comm.length + 1) };
  }
  const canonicalComm = canonicalPathForComparison(comm, "darwin");
  const canonicalLower = canonicalComm.toLowerCase();
  if (cmdLower === canonicalLower) return { kind: "no_args" };
  if (
    command.length > canonicalComm.length &&
    cmdLower.startsWith(canonicalLower) &&
    command[canonicalComm.length] === " "
  ) {
    return { kind: "ok", rest: command.slice(canonicalComm.length + 1) };
  }
  const firstSpace = command.indexOf(" ");
  if (firstSpace > 0) {
    const firstToken = command.slice(0, firstSpace);
    if (
      path.isAbsolute(firstToken) &&
      canonicalPathForComparison(firstToken, "darwin") === canonicalComm
    ) {
      return { kind: "ok", rest: command.slice(firstSpace + 1) };
    }
  }
  return { kind: "mismatch" };
}

/**
 * Compares a macOS (`darwin`) process snapshot against `expectedExecutablePath`
 * with zero filesystem heuristics:
 * - Native binaries (`!isScriptInterpreterExecutable(comm)`): `ps -ww -o comm=`
 *   is the exact executable path without argv flattening, so comparison is
 *   authoritatively `"match"` or `"mismatch"`.
 * - Script interpreters (`isScriptInterpreterExecutable(comm)`): because macOS
 *   `ps -ww -o command=` joins `argv[]` with ASCII spaces, it is mathematically
 *   unambiguous ONLY when `command=` starts with `${comm} ` and the remaining
 *   string contains zero whitespace (proving `argc === 2` and `argv[1] === rest`).
 *   Any whitespace in `rest` returns `"ambiguous"` so callers fail closed on
 *   signaling without falsely marking a live process exited.
 */
export function darwinExecutableMatches(
  proc: { readonly comm: string; readonly command?: string },
  executablePath: string | undefined,
): DarwinExecutableMatch {
  if (!executablePath || executablePath.trim().length === 0) return "mismatch";
  // Preserve exact leading/trailing ASCII space bytes on comm; never trim.
  const comm = proc.comm;
  if (!comm || comm.trim().length === 0) return "mismatch";
  const expected = canonicalPathForComparison(executablePath, "darwin");
  // Case A: exact equality on `ps -ww -o comm=` (never split on spaces),
  // so `"linger-computer-daemon Helper"` and `"linger-computer-daemon "` can
  // never match `"linger-computer-daemon"`.
  if (
    path.isAbsolute(comm) &&
    canonicalPathForComparison(comm, "darwin") === expected
  ) {
    return "match";
  }
  if (!isScriptInterpreterExecutable(comm)) {
    return "mismatch";
  }
  // Case B: script interpreter on macOS where `ps -ww -o command=` is space-flattened.
  if (!proc.command) {
    return "ambiguous";
  }
  const stripped = stripLeadingExecutable(proc.command, comm);
  if (stripped.kind !== "ok") {
    return "mismatch";
  }
  const rest = stripped.rest;
  if (rest.length === 0) {
    return "mismatch";
  }
  if (/\s/.test(rest)) {
    return "ambiguous";
  }
  if (
    path.isAbsolute(rest) &&
    canonicalPathForComparison(rest, "darwin") === expected
  ) {
    return "match";
  }
  return "mismatch";
}
