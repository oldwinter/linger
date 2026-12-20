import type { OpenKitchenSessionView } from "../open-kitchen-types";

const MAX_ERROR_DETAIL_LENGTH = 140;
const STACK_FRAME_LINE_RE = /^\s*at\s+/u;

function parseTimestampMs(iso: string | undefined): number | null {
  if (typeof iso !== "string") return null;
  const trimmed = iso.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Picks the most reliable ISO timestamp anchor for the current waiting or
 * active-takeover phase, falling back safely when metadata is partial.
 */
export function resolveWaitingAnchorIso(
  session: Pick<OpenKitchenSessionView, "blocker" | "state" | "updatedAt">,
  takeoverEnteredAtIso?: string,
): string | undefined {
  if (session.state === "needs_takeover") {
    if (parseTimestampMs(session.blocker?.detectedAt) !== null) {
      return session.blocker?.detectedAt;
    }
    if (parseTimestampMs(session.updatedAt) !== null) {
      return session.updatedAt;
    }
    return undefined;
  }

  if (session.state === "user_taking_over") {
    if (parseTimestampMs(takeoverEnteredAtIso) !== null) {
      return takeoverEnteredAtIso;
    }
    if (parseTimestampMs(session.updatedAt) !== null) {
      return session.updatedAt;
    }
    if (parseTimestampMs(session.blocker?.detectedAt) !== null) {
      return session.blocker?.detectedAt;
    }
    return undefined;
  }

  return undefined;
}

/**
 * Computes non-negative whole seconds elapsed since `anchorIso`. Invalid
 * timestamps and future clock skew clamp cleanly to 0.
 */
export function computeElapsedSeconds(
  anchorIso: string | undefined,
  nowMs: number = Date.now(),
): number {
  const anchorMs = parseTimestampMs(anchorIso);
  if (anchorMs === null || !Number.isFinite(nowMs)) return 0;
  const diffSeconds = Math.floor((nowMs - anchorMs) / 1000);
  return diffSeconds > 0 ? diffSeconds : 0;
}

/**
 * Formats whole elapsed seconds into compact tabular-friendly copy:
 * `< 60s` -> `42s`, `< 1h` -> `1m 05s`, `>= 1h` -> `1h 02m`.
 */
export function formatCompactElapsed(totalSeconds: number): string {
  const safeSeconds =
    Number.isFinite(totalSeconds) && totalSeconds > 0
      ? Math.floor(totalSeconds)
      : 0;
  if (safeSeconds < 60) {
    return `${safeSeconds}s`;
  }
  const totalMinutes = Math.floor(safeSeconds / 60);
  if (totalMinutes < 60) {
    const remSeconds = safeSeconds % 60;
    return `${totalMinutes}m ${String(remSeconds).padStart(2, "0")}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  return `${hours}h ${String(remMinutes).padStart(2, "0")}m`;
}

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : input[i]!;
  }
  return out;
}

/**
 * Sanitizes an Open Kitchen error message for Expert-mode single-line display:
 * strips stack traces, newlines, and control characters, then truncates.
 */
export function sanitizeOpenKitchenErrorMessage(
  raw: string | undefined,
  maxLength: number = MAX_ERROR_DETAIL_LENGTH,
): string | null {
  if (typeof raw !== "string") return null;
  const lines = raw.split(/\r?\n/u);
  let firstLine = "";
  for (const line of lines) {
    if (STACK_FRAME_LINE_RE.test(line)) break;
    const cleaned = stripControlChars(line).replace(/\s+/gu, " ").trim();
    if (cleaned) {
      firstLine = cleaned;
      break;
    }
  }
  if (!firstLine) return null;
  if (firstLine.length <= maxLength) return firstLine;
  const sliceLen = Math.max(1, maxLength - 1);
  return `${firstLine.slice(0, sliceLen).trimEnd()}…`;
}
