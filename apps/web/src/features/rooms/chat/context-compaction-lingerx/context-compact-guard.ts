import { isRecord } from "@linger/service-kit";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

export type RoomContextCompactResult =
  components["schemas"]["RoomContextCompactResult"];
export type RoomContextCompactStatus = RoomContextCompactResult["status"];

const VALID_CONTEXT_COMPACT_STATUSES: ReadonlySet<string> =
  new Set<RoomContextCompactStatus>([
    "compacted",
    "configured",
    "inspected",
    "busy",
    "unavailable",
    "suspended",
    "unsupported",
    "nothing_to_compact",
    "input_arrived",
  ]);

function validThresholdPercent(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.trunc(value);
  return rounded >= 0 && rounded <= 85 ? rounded : undefined;
}

function validThresholdTokens(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.trunc(value);
  return rounded >= 1 ? rounded : undefined;
}

/**
 * Strict boundary parser for `POST /v0/rooms/:roomId/context-compact` responses.
 * Rejects non-objects (`null`, arrays, primitives), empty `{}` bodies, and
 * unrecognized status values while normalizing optional threshold numbers so
 * malformed payloads never silently succeed or trigger ToPrimitive crashes.
 */
export function parseStrictContextCompactResult(
  raw: unknown,
): RoomContextCompactResult | null {
  if (!isRecord(raw) || typeof raw.status !== "string") {
    return null;
  }
  if (!VALID_CONTEXT_COMPACT_STATUSES.has(raw.status)) {
    return null;
  }
  const thresholdPercent = validThresholdPercent(raw.threshold_percent);
  const thresholdTokens = validThresholdTokens(raw.compaction_threshold_tokens);
  return {
    status: raw.status as RoomContextCompactStatus,
    ...(thresholdPercent !== undefined
      ? { threshold_percent: thresholdPercent }
      : {}),
    ...(thresholdTokens !== undefined
      ? { compaction_threshold_tokens: thresholdTokens }
      : {}),
  };
}
