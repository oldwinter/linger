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

function commandStartsWithExecutable(
  command: string,
  prefixPath: string,
  caseInsensitive: boolean,
): boolean {
  const trimmedCmd = command.trimStart();
  if (!prefixPath || trimmedCmd.length < prefixPath.length) return false;
  const head = trimmedCmd.slice(0, prefixPath.length);
  const matched = caseInsensitive
    ? head.toLowerCase() === prefixPath.toLowerCase()
    : head === prefixPath;
  if (!matched) return false;
  return (
    trimmedCmd.length === prefixPath.length ||
    /\s/.test(trimmedCmd[prefixPath.length]!)
  );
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

export function isScriptInterpreterExecutable(executablePath: string): boolean {
  const trimmed = executablePath.trim();
  if (!trimmed) return false;
  const base = path.posix.basename(trimmed).toLowerCase();
  return SCRIPT_INTERPRETER_BASENAMES.has(base);
}

function stripLeadingExecutable(
  command: string,
  comm: string,
): string | undefined {
  const trimmedCmd = command.trim();
  const trimmedComm = comm.trim();
  if (!trimmedCmd || !trimmedComm) return undefined;
  if (commandStartsWithExecutable(trimmedCmd, trimmedComm, true)) {
    return trimmedCmd.slice(trimmedComm.length).trimStart();
  }
  const canonicalComm = canonicalPathForComparison(trimmedComm, "darwin");
  if (commandStartsWithExecutable(trimmedCmd, canonicalComm, true)) {
    return trimmedCmd.slice(canonicalComm.length).trimStart();
  }
  const firstToken = trimmedCmd.split(/\s+/)[0];
  if (
    firstToken &&
    path.isAbsolute(firstToken) &&
    canonicalPathForComparison(firstToken, "darwin") === canonicalComm
  ) {
    return trimmedCmd.slice(firstToken.length).trimStart();
  }
  return undefined;
}

function hasExactArgumentBoundary(remainder: string): boolean {
  const trimmed = remainder.trimStart();
  return trimmed.length === 0 || trimmed.startsWith("-");
}

function matchesScriptArgument(
  afterInterp: string,
  executablePath: string,
  expectedCanonical: string,
): boolean {
  if (!afterInterp) return false;
  if (
    commandStartsWithExecutable(afterInterp, executablePath, true) &&
    hasExactArgumentBoundary(afterInterp.slice(executablePath.length))
  ) {
    return true;
  }
  if (
    commandStartsWithExecutable(afterInterp, expectedCanonical, true) &&
    hasExactArgumentBoundary(afterInterp.slice(expectedCanonical.length))
  ) {
    return true;
  }
  const firstArg = afterInterp.split(/\s+/)[0];
  if (
    firstArg &&
    path.isAbsolute(firstArg) &&
    canonicalPathForComparison(firstArg, "darwin") === expectedCanonical &&
    hasExactArgumentBoundary(afterInterp.slice(firstArg.length))
  ) {
    return true;
  }
  return false;
}

export function darwinExecutableMatches(
  proc: { readonly comm: string; readonly command?: string },
  executablePath: string | undefined,
): boolean {
  if (!executablePath) return false;
  const comm = proc.comm.trim();
  if (!comm) return false;
  const expected = canonicalPathForComparison(executablePath, "darwin");
  // Primary match: exact equality on `ps -ww -o comm=` (never split on spaces),
  // so `"linger-computer-daemon Helper"` can never match `"linger-computer-daemon"`.
  if (
    path.isAbsolute(comm) &&
    canonicalPathForComparison(comm, "darwin") === expected
  ) {
    return true;
  }
  // Secondary match ONLY when `comm` is an explicit known script/test runtime
  // interpreter (node, electron, sh, python, perl, etc.) running a script path.
  if (!isScriptInterpreterExecutable(comm) || !proc.command) {
    return false;
  }
  const afterInterp = stripLeadingExecutable(proc.command, comm);
  if (!afterInterp) return false;
  return matchesScriptArgument(afterInterp, executablePath, expected);
}
