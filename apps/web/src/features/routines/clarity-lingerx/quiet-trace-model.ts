import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";

import { formatTabularDateTime } from "../routines-model";

export type QuietPatrolState = "none" | "all_clear" | "source_warning";

export interface QuietPatrolSummary {
  readonly state: QuietPatrolState;
  readonly latestQuietAtIso: string | null;
  readonly latestQuietAtMs: number | null;
  readonly latestRoutineId: string | null;
  readonly latestRoutineTitle: string;
  readonly quietRoutineCount: number;
  readonly missingSourceCount: number;
}

const DEFAULT_MAX_TITLE_CODE_POINTS = 24;
const MAX_SCAN_CODE_POINTS = 16_384;

function isControlCodePoint(cp: number): boolean {
  return cp <= 0x1f || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f);
}

function isCollapsibleWhitespace(cp: number): boolean {
  return (
    cp === 0x20 ||
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    cp === 0x0b ||
    cp === 0x0c ||
    cp === 0x00a0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000 ||
    cp === 0xfeff
  );
}

function isLoneSurrogate(cp: number): boolean {
  return cp >= 0xd800 && cp <= 0xdfff;
}

/**
 * Single-pass O(n) routine title sanitizer with zero backtracking regexes and
 * strict UTF-16 surrogate-pair safety. Strips control characters and lone
 * surrogates, collapses whitespace, and truncates by Unicode code points with
 * a horizontal ellipsis when exceeded.
 */
export function sanitizeRoutineTitle(
  raw: string | null | undefined,
  maxCodePoints = DEFAULT_MAX_TITLE_CODE_POINTS,
): string {
  if (typeof raw !== "string" || raw.length === 0 || maxCodePoints <= 0) {
    return "";
  }

  const out: string[] = [];
  let pendingSpace = false;
  let truncated = false;
  let scanned = 0;

  for (const ch of raw) {
    scanned += 1;
    if (scanned > MAX_SCAN_CODE_POINTS) {
      break;
    }

    const cp = ch.codePointAt(0);
    if (cp === undefined || isLoneSurrogate(cp)) {
      continue;
    }

    if (isCollapsibleWhitespace(cp) || isControlCodePoint(cp)) {
      if (out.length > 0) {
        pendingSpace = true;
      }
      continue;
    }

    if (pendingSpace) {
      if (out.length >= maxCodePoints) {
        truncated = true;
        break;
      }
      out.push(" ");
      pendingSpace = false;
    }

    if (out.length >= maxCodePoints) {
      truncated = true;
      break;
    }

    out.push(ch);
  }

  while (out.length > 0 && out[out.length - 1] === " ") {
    out.pop();
  }

  if (out.length === 0) return "";
  const joined = out.join("");
  return truncated ? `${joined}\u2026` : joined;
}

function extractFirstNonEmptyLine(raw: string | null | undefined): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  let lineStart = 0;
  let hasVisible = false;
  const limit = Math.min(raw.length, MAX_SCAN_CODE_POINTS);

  for (let i = 0; i < limit; i += 1) {
    const unit = raw.charCodeAt(i);
    if (unit === 0x0a || unit === 0x0d) {
      if (hasVisible) {
        return raw.slice(lineStart, i);
      }
      lineStart = i + 1;
      continue;
    }
    if (unit > 0x20 && unit !== 0x7f) {
      hasVisible = true;
    }
  }

  return hasVisible ? raw.slice(lineStart, limit) : "";
}

function resolveRoutineCandidateTitle(
  routine: TeamHubRoutine,
  maxCodePoints: number,
): string {
  const fromName = sanitizeRoutineTitle(routine.name, maxCodePoints);
  if (fromName) return fromName;
  const firstInstructionLine = extractFirstNonEmptyLine(routine.instruction);
  return sanitizeRoutineTitle(firstInstructionLine, maxCodePoints);
}

interface QuietCandidate {
  readonly iso: string;
  readonly ms: number;
  readonly id: string;
  readonly routine: TeamHubRoutine;
}

function isNewerCandidate(
  candidate: QuietCandidate,
  current: QuietCandidate | null,
): boolean {
  if (!current) return true;
  if (candidate.ms !== current.ms) return candidate.ms > current.ms;
  return candidate.id < current.id;
}

/**
 * Pure null-safe aggregator over a Room's routines list. Computes the latest
 * valid `last_quiet_run_at`, prioritizes enabled routines with fallback to
 * historical entries, and switches to `"source_warning"` whenever any enabled
 * routine reports `failed_missing_source` so the UI never falsely reports
 * "All clear".
 */
export function summarizeQuietPatrol(
  routines: readonly (TeamHubRoutine | null | undefined)[] | null | undefined,
  maxTitleCodePoints = DEFAULT_MAX_TITLE_CODE_POINTS,
): QuietPatrolSummary {
  if (!Array.isArray(routines) || routines.length === 0) {
    return {
      state: "none",
      latestQuietAtIso: null,
      latestQuietAtMs: null,
      latestRoutineId: null,
      latestRoutineTitle: "",
      quietRoutineCount: 0,
      missingSourceCount: 0,
    };
  }

  let quietRoutineCount = 0;
  let missingSourceCount = 0;
  let latestEnabled: QuietCandidate | null = null;
  let latestAny: QuietCandidate | null = null;

  for (const item of routines) {
    if (!item || typeof item !== "object") continue;

    if (
      item.enabled === true &&
      item.last_fire_status === "failed_missing_source"
    ) {
      missingSourceCount += 1;
    }

    const rawQuietAt = item.last_quiet_run_at;
    if (typeof rawQuietAt !== "string") continue;
    const trimmedQuietAt = rawQuietAt.trim();
    if (!trimmedQuietAt) continue;

    const parsedMs = Date.parse(trimmedQuietAt);
    if (!Number.isFinite(parsedMs)) continue;

    quietRoutineCount += 1;
    const candidate: QuietCandidate = {
      id: typeof item.id === "string" ? item.id : "",
      iso: trimmedQuietAt,
      ms: parsedMs,
      routine: item,
    };

    if (item.enabled === true && isNewerCandidate(candidate, latestEnabled)) {
      latestEnabled = candidate;
    }
    if (isNewerCandidate(candidate, latestAny)) {
      latestAny = candidate;
    }
  }

  const chosen = latestEnabled ?? latestAny;
  if (!chosen || quietRoutineCount === 0) {
    return {
      state: "none",
      latestQuietAtIso: null,
      latestQuietAtMs: null,
      latestRoutineId: null,
      latestRoutineTitle: "",
      quietRoutineCount: 0,
      missingSourceCount,
    };
  }

  return {
    state: missingSourceCount > 0 ? "source_warning" : "all_clear",
    latestQuietAtIso: chosen.iso,
    latestQuietAtMs: chosen.ms,
    latestRoutineId: chosen.id || null,
    latestRoutineTitle: resolveRoutineCandidateTitle(
      chosen.routine,
      maxTitleCodePoints,
    ),
    quietRoutineCount,
    missingSourceCount,
  };
}

/**
 * Formats a quiet-check timestamp compactly: local `HH:mm` when on the same
 * calendar day as `nowMs`, falling back to `formatTabularDateTime` across days.
 */
export function formatQuietCheckTime(
  isoTimestamp: string | null | undefined,
  locale: string,
  nowMs = Date.now(),
): string {
  if (typeof isoTimestamp !== "string") return "";
  const trimmed = isoTimestamp.trim();
  if (!trimmed) return "";

  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return "";

  const targetDate = new Date(targetMs);
  const nowDate = new Date(nowMs);
  const sameLocalDay =
    targetDate.getFullYear() === nowDate.getFullYear() &&
    targetDate.getMonth() === nowDate.getMonth() &&
    targetDate.getDate() === nowDate.getDate();

  if (sameLocalDay) {
    return new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(targetDate);
  }

  return formatTabularDateTime(trimmed, locale);
}
