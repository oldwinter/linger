import { echo, invalidFlag } from "./input-issues.js";

const DURATION_SEGMENT_RE = /(\d+(?:\.\d+)?)(ms|s|m|h)/gu;
const FULL_DURATION_RE = /^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/u;

const UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

export interface DurationBounds {
  readonly minMs: number;
  readonly maxMs: number;
  readonly minLabel: string;
  readonly maxLabel: string;
}

/**
 * Parses a positive CLI duration string (such as `500ms`, `2s`, `1m30s`, `10m`)
 * into whole milliseconds bounded by `[minMs, maxMs]`.
 */
export function parseCliDurationMs(
  raw: string,
  flag: string,
  bounds: DurationBounds,
): number {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || !FULL_DURATION_RE.test(trimmed)) {
    throw invalidFlag(
      flag,
      "invalid_value",
      `expected a positive duration like 500ms, 2s, or 10m; got ${echo(raw)}.`,
    );
  }
  let totalMs = 0;
  for (const match of trimmed.matchAll(DURATION_SEGMENT_RE)) {
    const amount = Number(match[1]);
    const unit = match[2]!;
    if (!Number.isFinite(amount)) {
      throw invalidFlag(
        flag,
        "invalid_value",
        `duration ${echo(raw)} is not a finite number.`,
      );
    }
    totalMs += amount * UNIT_MS[unit]!;
    if (!Number.isFinite(totalMs) || totalMs > Number.MAX_SAFE_INTEGER) {
      throw invalidFlag(
        flag,
        "out_of_range",
        `must be between ${bounds.minLabel} and ${bounds.maxLabel}; got ${echo(raw)}.`,
      );
    }
  }
  const rounded = Math.round(totalMs);
  if (rounded <= 0 || rounded < bounds.minMs || rounded > bounds.maxMs) {
    throw invalidFlag(
      flag,
      "out_of_range",
      `must be between ${bounds.minLabel} and ${bounds.maxLabel}; got ${echo(raw)}.`,
    );
  }
  return rounded;
}
