import { useCallback, useSyncExternalStore } from "react";

import type { TeamHubMessageReplyTelemetry } from "@/features/teamhub/teamhub-types";

const MAX_REPLY_TELEMETRY_ENTRIES = 256;

export interface LiveReplyTelemetryEntry {
  readonly messageId: string;
  readonly roomId: string;
  readonly telemetry: TeamHubMessageReplyTelemetry;
  readonly eventOrdinal?: bigint;
  readonly outputOrdinal?: bigint;
  readonly targetRoomSeq?: number;
}

export interface RunTelemetryBinding {
  readonly roomId: string;
  readonly runId: string;
  readonly targetMessageId?: string;
  readonly outputOrdinal?: bigint;
  readonly targetRoomSeq?: number;
  readonly parkedTargetMessageId?: string;
  readonly parkedOutputOrdinal?: bigint;
  readonly provenSupersededMessageIds?: readonly string[];
  readonly supersededByOtherRoom?: boolean;
  readonly targetMarkedContinuing?: boolean;
  readonly persistedBaselineTelemetry?: TeamHubMessageReplyTelemetry;
  readonly persistedTruncatedMessageId?: string;
  readonly liveUsageTelemetry?: TeamHubMessageReplyTelemetry;
  readonly liveTruncatedMessageId?: string;
  readonly latestTelemetry?: TeamHubMessageReplyTelemetry;
  readonly truncatedMessageId?: string;
  readonly usageOrdinal?: bigint;
  readonly runFinal?: boolean;
}

export interface RoomRunTelemetryObservation {
  readonly roomId: string;
  readonly runId: string;
  readonly targetMessageId?: string;
  readonly outputOrdinal?: bigint;
  readonly targetRoomSeq?: number;
  readonly parkedTargetMessageId?: string;
  readonly parkedOutputOrdinal?: bigint;
  readonly provenSupersededMessageIds?: readonly string[];
  readonly hasTargetUpdate?: boolean;
  readonly usageOrdinal?: bigint;
  readonly usageTelemetry?: TeamHubMessageReplyTelemetry;
  readonly liveTruncatedMessageId?: string;
  readonly persistedBaselineTelemetry?: TeamHubMessageReplyTelemetry;
  readonly persistedTruncatedMessageId?: string;
  readonly persistedBaselineOnly?: boolean;
  readonly runFinal?: boolean;
  readonly supersededByOtherRoom?: boolean;
  readonly targetMarkedContinuing?: boolean;
  readonly entry?: LiveReplyTelemetryEntry;
}

const liveTelemetryByMessageId = new Map<string, LiveReplyTelemetryEntry>();
const runBindingByKey = new Map<string, RunTelemetryBinding>();
const listenersByMessageId = new Map<string, Set<() => void>>();
const listenersByRunKey = new Map<string, Set<() => void>>();
const listenersByRoomTruncated = new Map<string, Set<() => void>>();
const liveTruncatedKeyByRoomId = new Map<string, string>();

function runBindingKey(roomId: string, runId: string): string {
  return `${roomId}\0${runId}`;
}

function getServerSnapshot(): undefined {
  return undefined;
}

function getSupersededServerSnapshot(): boolean {
  return false;
}

function noopSubscribe(): () => void {
  return () => undefined;
}

function subscribeKeyed(
  map: Map<string, Set<() => void>>,
  key: string,
  listener: () => void,
): () => void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = map.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      map.delete(key);
    }
  };
}

function notifyKeyed(
  map: Map<string, Set<() => void>>,
  keys: ReadonlySet<string>,
): void {
  for (const key of keys) {
    const listeners = map.get(key);
    if (!listeners) continue;
    for (const listener of listeners) {
      listener();
    }
  }
}

function sameTelemetry(
  a: TeamHubMessageReplyTelemetry | undefined,
  b: TeamHubMessageReplyTelemetry | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.model === b.model &&
    a.engine === b.engine &&
    a.runtime_type === b.runtime_type &&
    a.is_local === b.is_local &&
    a.granularity === b.granularity &&
    a.input_tokens === b.input_tokens &&
    a.output_tokens === b.output_tokens &&
    a.cache_read_tokens === b.cache_read_tokens &&
    a.cache_write_tokens === b.cache_write_tokens &&
    a.reasoning_tokens === b.reasoning_tokens &&
    a.total_tokens === b.total_tokens &&
    a.cache_hit_ratio === b.cache_hit_ratio &&
    a.duration_ms === b.duration_ms &&
    a.ttft_ms === b.ttft_ms &&
    a.decode_ms === b.decode_ms &&
    a.tokens_per_second === b.tokens_per_second &&
    a.step_count === b.step_count &&
    a.tool_count === b.tool_count &&
    a.truncated_reason === b.truncated_reason &&
    a.final === b.final &&
    a.run_id === b.run_id
  );
}

function sameStringList(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return (a?.length ?? 0) === (b?.length ?? 0);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function mergeStringSet(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!a?.length && !b?.length) return undefined;
  const merged = new Set<string>();
  if (a) {
    for (const id of a) merged.add(id);
  }
  if (b) {
    for (const id of b) merged.add(id);
  }
  return Array.from(merged);
}

function sameRunBinding(
  a: RunTelemetryBinding | undefined,
  b: RunTelemetryBinding | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.roomId === b.roomId &&
    a.runId === b.runId &&
    a.targetMessageId === b.targetMessageId &&
    a.outputOrdinal === b.outputOrdinal &&
    a.targetRoomSeq === b.targetRoomSeq &&
    a.parkedTargetMessageId === b.parkedTargetMessageId &&
    a.parkedOutputOrdinal === b.parkedOutputOrdinal &&
    sameStringList(
      a.provenSupersededMessageIds,
      b.provenSupersededMessageIds,
    ) &&
    a.supersededByOtherRoom === b.supersededByOtherRoom &&
    a.targetMarkedContinuing === b.targetMarkedContinuing &&
    a.usageOrdinal === b.usageOrdinal &&
    a.runFinal === b.runFinal &&
    a.persistedTruncatedMessageId === b.persistedTruncatedMessageId &&
    a.liveTruncatedMessageId === b.liveTruncatedMessageId &&
    a.truncatedMessageId === b.truncatedMessageId &&
    sameTelemetry(a.persistedBaselineTelemetry, b.persistedBaselineTelemetry) &&
    sameTelemetry(a.liveUsageTelemetry, b.liveUsageTelemetry) &&
    sameTelemetry(a.latestTelemetry, b.latestTelemetry)
  );
}

/**
 * Returns true when a telemetry payload carries at least one numeric inference
 * metric suitable for rendering the compact telemetry stats footer.
 */
export function hasTelemetryMetrics(
  telemetry: TeamHubMessageReplyTelemetry | undefined,
): telemetry is TeamHubMessageReplyTelemetry {
  if (!telemetry) return false;
  return (
    (telemetry.total_tokens !== undefined && telemetry.total_tokens > 0) ||
    (telemetry.input_tokens !== undefined && telemetry.input_tokens > 0) ||
    (telemetry.output_tokens !== undefined && telemetry.output_tokens > 0) ||
    (telemetry.duration_ms !== undefined && telemetry.duration_ms > 0) ||
    (telemetry.step_count !== undefined && telemetry.step_count > 0) ||
    (telemetry.tool_count !== undefined && telemetry.tool_count > 0)
  );
}

/**
 * Returns true when a telemetry payload carries at least one meaningful metric
 * or a canonical truncation reason so historical messages with empty shells
 * never render a blank footer line while truncation-only shells still flow
 * through the store.
 */
export function hasRenderableReplyTelemetry(
  telemetry: TeamHubMessageReplyTelemetry | undefined,
): telemetry is TeamHubMessageReplyTelemetry {
  if (!telemetry) return false;
  if (telemetry.truncated_reason === "max_tokens") return true;
  return hasTelemetryMetrics(telemetry);
}

function effectiveTotalTokens(telemetry: TeamHubMessageReplyTelemetry): number {
  if (
    telemetry.total_tokens !== undefined &&
    Number.isFinite(telemetry.total_tokens) &&
    telemetry.total_tokens > 0
  ) {
    return telemetry.total_tokens;
  }
  const sum =
    (telemetry.input_tokens ?? 0) +
    (telemetry.cache_read_tokens ?? 0) +
    (telemetry.cache_write_tokens ?? 0) +
    (telemetry.output_tokens ?? 0);
  return sum > 0 ? sum : 0;
}

/**
 * Compares two same-Run telemetry snapshots primarily by effective total token
 * volume so a persisted baseline that legally omits `step_count` (Go fallback)
 * or carries fewer steps (`1 vs 2`) is never downgraded to a smaller token
 * total. `step_count` and `duration_ms` act only as tiebreakers.
 */
function compareTelemetryVolume(
  a: TeamHubMessageReplyTelemetry,
  b: TeamHubMessageReplyTelemetry,
): number {
  const aTokens = effectiveTotalTokens(a);
  const bTokens = effectiveTotalTokens(b);
  if (aTokens !== bTokens) {
    return aTokens - bTokens;
  }
  const aSteps = a.step_count ?? 0;
  const bSteps = b.step_count ?? 0;
  if (aSteps !== bSteps) {
    return aSteps - bSteps;
  }
  return (a.duration_ms ?? 0) - (b.duration_ms ?? 0);
}

function withResolvedTruncatedReason(
  base: TeamHubMessageReplyTelemetry,
  truncatedReason: TeamHubMessageReplyTelemetry["truncated_reason"],
): TeamHubMessageReplyTelemetry {
  if (base.truncated_reason === truncatedReason) {
    return base;
  }
  if (truncatedReason === undefined) {
    const { truncated_reason: _omitted, ...rest } = base;
    return rest;
  }
  return { ...base, truncated_reason: truncatedReason };
}

/**
 * Resolves `truncated_reason` strictly by finality (and authority/recency on
 * equal finality), completely independent of numeric token totals. A clean
 * `final: true` update always clears a provisional `max_tokens` reason even
 * when token counts are equal or lower, and a provisional `max_tokens` never
 * overrides a clean `final: true` snapshot.
 */
function resolveTruncatedReasonByFinality(
  first: TeamHubMessageReplyTelemetry,
  second: TeamHubMessageReplyTelemetry,
  preferSecondOnEqualFinality: boolean,
): {
  readonly reason: TeamHubMessageReplyTelemetry["truncated_reason"];
  readonly source: "first" | "second";
} {
  const firstFinal = Boolean(first.final);
  const secondFinal = Boolean(second.final);
  if (firstFinal !== secondFinal) {
    return secondFinal
      ? { reason: second.truncated_reason, source: "second" }
      : { reason: first.truncated_reason, source: "first" };
  }
  return preferSecondOnEqualFinality
    ? { reason: second.truncated_reason, source: "second" }
    : { reason: first.truncated_reason, source: "first" };
}

function projectTelemetryForMessage(
  telemetry: TeamHubMessageReplyTelemetry | undefined,
  messageId: string,
  boundTruncatedMessageId: string | undefined,
): TeamHubMessageReplyTelemetry | undefined {
  if (!telemetry) return undefined;
  if (telemetry.truncated_reason !== "max_tokens") return telemetry;
  if (boundTruncatedMessageId === messageId) return telemetry;
  const stripped = withResolvedTruncatedReason(telemetry, undefined);
  return hasRenderableReplyTelemetry(stripped) ? stripped : undefined;
}

/**
 * Selects the single authoritative snapshot between persisted
 * `message.reply_telemetry` and a volatile live snapshot.
 *
 * Cross-Run snapshots are never merged: if both carry distinct `run_id`s, the
 * persisted snapshot owned by the message wins unconditionally. Within the
 * same Run, numeric metrics are compared by effective total token volume first
 * with `final` monotonically elevated, while `truncated_reason` is resolved
 * strictly by finality independently of token totals so a clean `final: true`
 * snapshot clears any superseded provisional `max_tokens` reason.
 */
export function mergeReplyTelemetry(
  persisted: TeamHubMessageReplyTelemetry | undefined,
  live: TeamHubMessageReplyTelemetry | undefined,
): TeamHubMessageReplyTelemetry | undefined {
  const hasPersisted = hasRenderableReplyTelemetry(persisted);
  const hasLive = hasRenderableReplyTelemetry(live);
  if (!hasPersisted && !hasLive) return undefined;
  if (!hasPersisted) return live;
  if (!hasLive) return persisted;

  if (persisted.run_id && live.run_id && persisted.run_id !== live.run_id) {
    return persisted;
  }

  const volumeCmp = compareTelemetryVolume(live, persisted);
  const anyFinal = Boolean(persisted.final || live.final);
  const resolvedTruncation = resolveTruncatedReasonByFinality(
    persisted,
    live,
    !persisted.final,
  );

  const metricsBase =
    volumeCmp < 0
      ? persisted
      : volumeCmp > 0
        ? live
        : live.final && !persisted.final
          ? live
          : persisted;
  const withFinal =
    anyFinal && !metricsBase.final
      ? { ...metricsBase, final: true }
      : metricsBase;
  return withResolvedTruncatedReason(withFinal, resolvedTruncation.reason);
}

/**
 * Reports whether an older persisted message belonging to `persistedRunId` has
 * been superseded by a newer output target (or cross-Room move) for that Run,
 * preventing simultaneous dual display of persisted message A and newer B.
 */
export function isMessageSupersededByRun(
  roomId: string,
  messageId: string,
  persistedRunId: string | undefined,
  persistedRoomSeq?: number,
): boolean {
  if (!persistedRunId) return false;
  const binding = runBindingByKey.get(runBindingKey(roomId, persistedRunId));
  if (!binding) return false;
  if (binding.provenSupersededMessageIds?.includes(messageId)) {
    return true;
  }
  if (binding.targetMessageId === undefined) {
    return Boolean(
      binding.supersededByOtherRoom || binding.targetMarkedContinuing,
    );
  }
  if (binding.targetMessageId === messageId) {
    return false;
  }
  // Never hide a persisted message with a known room_seq based solely on an
  // unloaded/parked target whose room_seq is unknown unless explicitly proven
  // superseded in the Run's output stream.
  if (binding.targetRoomSeq === undefined && persistedRoomSeq !== undefined) {
    return false;
  }
  if (
    binding.targetRoomSeq !== undefined &&
    persistedRoomSeq !== undefined &&
    persistedRoomSeq > binding.targetRoomSeq
  ) {
    return false;
  }
  return true;
}

interface ResolvedRunTarget {
  readonly targetMessageId?: string;
  readonly outputOrdinal?: bigint;
  readonly targetRoomSeq?: number;
  readonly parkedTargetMessageId?: string;
  readonly parkedOutputOrdinal?: bigint;
  readonly provenSupersededMessageIds?: readonly string[];
  readonly supersededByOtherRoom?: boolean;
  readonly targetMarkedContinuing?: boolean;
}

function targetFieldsFromBinding(
  binding: RunTelemetryBinding,
): ResolvedRunTarget {
  return {
    ...(binding.targetMessageId !== undefined
      ? { targetMessageId: binding.targetMessageId }
      : {}),
    ...(binding.outputOrdinal !== undefined
      ? { outputOrdinal: binding.outputOrdinal }
      : {}),
    ...(binding.targetRoomSeq !== undefined
      ? { targetRoomSeq: binding.targetRoomSeq }
      : {}),
    ...(binding.parkedTargetMessageId !== undefined
      ? { parkedTargetMessageId: binding.parkedTargetMessageId }
      : {}),
    ...(binding.parkedOutputOrdinal !== undefined
      ? { parkedOutputOrdinal: binding.parkedOutputOrdinal }
      : {}),
    ...(binding.provenSupersededMessageIds?.length
      ? { provenSupersededMessageIds: binding.provenSupersededMessageIds }
      : {}),
    ...(binding.supersededByOtherRoom ? { supersededByOtherRoom: true } : {}),
    ...(binding.targetMarkedContinuing ? { targetMarkedContinuing: true } : {}),
  };
}

function mergeParkedTarget(
  existing: RunTelemetryBinding | undefined,
  incomingId: string | undefined,
  incomingOrdinal: bigint | undefined,
  activeTargetId: string | undefined,
  activeOutputOrdinal: bigint | undefined,
): {
  readonly parkedTargetMessageId?: string;
  readonly parkedOutputOrdinal?: bigint;
} {
  let id = existing?.parkedTargetMessageId;
  let ordinal = existing?.parkedOutputOrdinal;

  if (incomingId !== undefined) {
    if (
      id === undefined ||
      ordinal === undefined ||
      (incomingOrdinal !== undefined && incomingOrdinal >= ordinal)
    ) {
      id = incomingId;
      ordinal = incomingOrdinal ?? ordinal;
    }
  }

  // Clear parked entry once the parked message becomes active or is strictly
  // outranked by a confirmed output ordinal.
  if (
    id === undefined ||
    id === activeTargetId ||
    (activeOutputOrdinal !== undefined &&
      ordinal !== undefined &&
      activeOutputOrdinal > ordinal)
  ) {
    return {};
  }

  return {
    parkedTargetMessageId: id,
    ...(ordinal !== undefined ? { parkedOutputOrdinal: ordinal } : {}),
  };
}

function targetFieldsFromObservation(
  obs: RoomRunTelemetryObservation,
  existing: RunTelemetryBinding | undefined,
): ResolvedRunTarget {
  const sameTarget =
    obs.targetMessageId !== undefined &&
    existing?.targetMessageId === obs.targetMessageId;
  const targetRoomSeq =
    obs.targetRoomSeq ?? (sameTarget ? existing.targetRoomSeq : undefined);
  const provenSuperseded = mergeStringSet(
    existing?.provenSupersededMessageIds,
    obs.provenSupersededMessageIds,
  );
  const parked = mergeParkedTarget(
    existing,
    obs.parkedTargetMessageId,
    obs.parkedOutputOrdinal,
    obs.targetMessageId,
    obs.outputOrdinal,
  );
  return {
    ...(obs.targetMessageId !== undefined
      ? { targetMessageId: obs.targetMessageId }
      : {}),
    ...(obs.outputOrdinal !== undefined
      ? { outputOrdinal: obs.outputOrdinal }
      : {}),
    ...(targetRoomSeq !== undefined ? { targetRoomSeq } : {}),
    ...parked,
    ...(provenSuperseded?.length
      ? { provenSupersededMessageIds: provenSuperseded }
      : {}),
    ...(obs.supersededByOtherRoom ? { supersededByOtherRoom: true } : {}),
    ...(obs.targetMarkedContinuing ? { targetMarkedContinuing: true } : {}),
  };
}

/**
 * Resolves the Run's authoritative output target independently from usage
 * snapshots so:
 * - newer targets (by outputOrdinal or higher room_seq) replace older targets,
 * - persisted higher-room_seq targets are never hidden or downgraded by
 *   missing-page outputs with unknown room_seq (those are parked instead),
 * - missing-page replays never retract an already-established target.
 */
function resolveRunTarget(
  existing: RunTelemetryBinding | undefined,
  incoming: RoomRunTelemetryObservation,
): ResolvedRunTarget {
  const incomingCarriesTarget = Boolean(
    incoming.hasTargetUpdate ||
    incoming.targetMessageId !== undefined ||
    incoming.parkedTargetMessageId !== undefined ||
    incoming.provenSupersededMessageIds?.length ||
    incoming.supersededByOtherRoom ||
    incoming.targetMarkedContinuing,
  );
  if (!incomingCarriesTarget) {
    return existing ? targetFieldsFromBinding(existing) : {};
  }
  if (!existing) {
    return targetFieldsFromObservation(incoming, undefined);
  }

  const existingHasTargetAxis = Boolean(
    existing.targetMessageId !== undefined ||
    existing.outputOrdinal !== undefined ||
    existing.targetRoomSeq !== undefined ||
    existing.supersededByOtherRoom ||
    existing.targetMarkedContinuing,
  );
  if (!existingHasTargetAxis) {
    return targetFieldsFromObservation(incoming, existing);
  }

  const keepExisting = (
    extraParkedId?: string,
    extraParkedOrdinal?: bigint,
  ): ResolvedRunTarget => {
    const base = targetFieldsFromBinding(existing);
    const mergedSuperseded = mergeStringSet(
      existing.provenSupersededMessageIds,
      incoming.provenSupersededMessageIds,
    );
    const nextRoomSeq =
      incoming.targetMessageId !== undefined &&
      incoming.targetMessageId === existing.targetMessageId &&
      existing.targetRoomSeq === undefined &&
      incoming.targetRoomSeq !== undefined
        ? incoming.targetRoomSeq
        : base.targetRoomSeq;
    const parked = mergeParkedTarget(
      existing,
      extraParkedId ?? incoming.parkedTargetMessageId,
      extraParkedOrdinal ?? incoming.parkedOutputOrdinal,
      base.targetMessageId,
      base.outputOrdinal,
    );
    return {
      ...base,
      ...(nextRoomSeq !== undefined ? { targetRoomSeq: nextRoomSeq } : {}),
      ...parked,
      ...(mergedSuperseded?.length
        ? { provenSupersededMessageIds: mergedSuperseded }
        : {}),
    };
  };

  // Never let an unloaded target with unknown room_seq overwrite or hide an
  // established target with a known room_seq unless the event stream explicitly
  // proved the established target was superseded. Park the unknown-seq target.
  const existingTargetId = existing.targetMessageId;
  const provenSupersedesExisting = Boolean(
    existingTargetId &&
    incoming.provenSupersededMessageIds?.includes(existingTargetId),
  );
  if (
    existingTargetId !== undefined &&
    existing.targetRoomSeq !== undefined &&
    incoming.targetMessageId !== undefined &&
    incoming.targetMessageId !== existingTargetId &&
    incoming.targetRoomSeq === undefined &&
    !provenSupersedesExisting
  ) {
    return keepExisting(incoming.targetMessageId, incoming.outputOrdinal);
  }

  if (
    existing.outputOrdinal !== undefined &&
    incoming.outputOrdinal !== undefined
  ) {
    if (incoming.outputOrdinal < existing.outputOrdinal) {
      return keepExisting();
    }
    if (incoming.outputOrdinal > existing.outputOrdinal) {
      if (
        existing.targetRoomSeq !== undefined &&
        incoming.targetRoomSeq !== undefined &&
        incoming.targetRoomSeq < existing.targetRoomSeq
      ) {
        return keepExisting();
      }
      if (
        incoming.targetMessageId === undefined &&
        existing.targetMessageId !== undefined &&
        !incoming.supersededByOtherRoom &&
        !incoming.targetMarkedContinuing
      ) {
        return keepExisting();
      }
      return targetFieldsFromObservation(incoming, existing);
    }
    // Same outputOrdinal.
    if (
      existing.targetRoomSeq !== undefined &&
      incoming.targetRoomSeq !== undefined &&
      incoming.targetRoomSeq < existing.targetRoomSeq
    ) {
      return keepExisting();
    }
    if (
      incoming.targetMessageId === undefined &&
      existing.targetMessageId !== undefined
    ) {
      if (incoming.supersededByOtherRoom || incoming.targetMarkedContinuing) {
        return targetFieldsFromObservation(incoming, existing);
      }
      return keepExisting();
    }
    if (
      incoming.targetMessageId !== undefined &&
      existing.targetMessageId === undefined
    ) {
      if (existing.supersededByOtherRoom || existing.targetMarkedContinuing) {
        return keepExisting();
      }
      return targetFieldsFromObservation(incoming, existing);
    }
    if (
      incoming.targetMessageId !== undefined &&
      existing.targetMessageId !== undefined &&
      incoming.targetMessageId !== existing.targetMessageId
    ) {
      if (
        incoming.targetRoomSeq !== undefined &&
        existing.targetRoomSeq !== undefined &&
        incoming.targetRoomSeq > existing.targetRoomSeq
      ) {
        return targetFieldsFromObservation(incoming, existing);
      }
      return keepExisting();
    }
    return keepExisting();
  }

  if (
    existing.outputOrdinal !== undefined &&
    incoming.outputOrdinal === undefined
  ) {
    if (
      incoming.targetMessageId !== undefined &&
      incoming.targetRoomSeq !== undefined &&
      existing.targetRoomSeq !== undefined &&
      incoming.targetRoomSeq > existing.targetRoomSeq
    ) {
      return {
        ...targetFieldsFromObservation(incoming, existing),
        outputOrdinal: existing.outputOrdinal,
      };
    }
    const mergedSuperseded = mergeStringSet(
      existing.provenSupersededMessageIds,
      incoming.provenSupersededMessageIds,
    );
    if (
      existing.targetMessageId !== undefined &&
      existing.targetRoomSeq === undefined &&
      incoming.targetMessageId !== undefined &&
      incoming.targetRoomSeq !== undefined &&
      !mergedSuperseded?.includes(incoming.targetMessageId)
    ) {
      return {
        ...targetFieldsFromObservation(incoming, existing),
        ...mergeParkedTarget(
          existing,
          existing.targetMessageId,
          existing.outputOrdinal,
          incoming.targetMessageId,
          undefined,
        ),
      };
    }
    return keepExisting();
  }

  if (
    existing.outputOrdinal === undefined &&
    incoming.outputOrdinal !== undefined
  ) {
    if (
      existing.targetRoomSeq !== undefined &&
      incoming.targetRoomSeq !== undefined &&
      incoming.targetRoomSeq < existing.targetRoomSeq
    ) {
      return keepExisting();
    }
    if (
      incoming.targetMessageId === undefined &&
      existing.targetMessageId !== undefined &&
      !incoming.supersededByOtherRoom &&
      !incoming.targetMarkedContinuing
    ) {
      return keepExisting();
    }
    return targetFieldsFromObservation(incoming, existing);
  }

  // Neither carries outputOrdinal: compare targetRoomSeq.
  if (
    existing.targetRoomSeq !== undefined &&
    incoming.targetRoomSeq !== undefined &&
    incoming.targetRoomSeq < existing.targetRoomSeq
  ) {
    return keepExisting();
  }
  if (
    incoming.targetMessageId === undefined &&
    existing.targetMessageId !== undefined &&
    !incoming.supersededByOtherRoom &&
    !incoming.targetMarkedContinuing
  ) {
    return keepExisting();
  }
  return targetFieldsFromObservation(incoming, existing);
}

interface ResolvedRunUsage {
  readonly persistedBaselineTelemetry?: TeamHubMessageReplyTelemetry;
  readonly persistedTruncatedMessageId?: string;
  readonly liveUsageTelemetry?: TeamHubMessageReplyTelemetry;
  readonly liveTruncatedMessageId?: string;
  readonly latestTelemetry?: TeamHubMessageReplyTelemetry;
  readonly truncatedMessageId?: string;
  readonly usageOrdinal?: bigint;
  readonly runFinal?: boolean;
}

function applyPersistedUsageFloor(
  floor: TeamHubMessageReplyTelemetry | undefined,
  live: TeamHubMessageReplyTelemetry | undefined,
  floorTruncatedMessageId: string | undefined,
  liveTruncatedMessageId: string | undefined,
): {
  readonly telemetry?: TeamHubMessageReplyTelemetry;
  readonly truncatedMessageId?: string;
} {
  const validFloor = hasRenderableReplyTelemetry(floor) ? floor : undefined;
  const validLive = hasRenderableReplyTelemetry(live) ? live : undefined;
  if (!validFloor && !validLive) return {};
  if (!validFloor && validLive) {
    return {
      telemetry: validLive,
      ...(validLive.truncated_reason === "max_tokens" &&
      liveTruncatedMessageId !== undefined
        ? { truncatedMessageId: liveTruncatedMessageId }
        : {}),
    };
  }
  if (validFloor && !validLive) {
    return {
      telemetry: validFloor,
      ...(validFloor.truncated_reason === "max_tokens" &&
      floorTruncatedMessageId !== undefined
        ? { truncatedMessageId: floorTruncatedMessageId }
        : {}),
    };
  }
  if (!validFloor || !validLive) return {};

  const volumeCmp = compareTelemetryVolume(validLive, validFloor);
  const anyFinal = Boolean(validFloor.final || validLive.final);
  const resolvedTruncation = resolveTruncatedReasonByFinality(
    validFloor,
    validLive,
    !validFloor.final,
  );
  const metricsBase =
    volumeCmp < 0
      ? validFloor
      : volumeCmp > 0
        ? validLive
        : validFloor.final && !validLive.final
          ? validFloor
          : validLive;
  const withFinal =
    anyFinal && !metricsBase.final
      ? { ...metricsBase, final: true }
      : metricsBase;
  const telemetry = withResolvedTruncatedReason(
    withFinal,
    resolvedTruncation.reason,
  );
  const truncatedMessageId =
    telemetry.truncated_reason === "max_tokens"
      ? resolvedTruncation.source === "second"
        ? liveTruncatedMessageId
        : floorTruncatedMessageId
      : undefined;
  return {
    ...(hasRenderableReplyTelemetry(telemetry) ? { telemetry } : {}),
    ...(truncatedMessageId !== undefined ? { truncatedMessageId } : {}),
  };
}

/**
 * Resolves the Run's usage across two strictly separated axes:
 * 1. `persistedBaselineTelemetry`: monotonic persisted floor (even when a
 *    persisted 210 tok snapshot arrives late after live 100 tok events, or
 *    legally omits `step_count` / carries fewer steps).
 * 2. `liveUsageTelemetry` + `usageOrdinal`: monotonic live SSE event stream
 *    tracked strictly by raw event ordinal, never polluted by persisted floors.
 *
 * The effective `latestTelemetry` is always the envelope of both axes so
 * promoting a stale live snapshot (100 tok) to `final` on `completed` can
 * never downgrade a higher persisted baseline (210 tok), older out-of-order
 * live events (e.g. #1=300 after #3=100) are rejected by `usageOrdinal`, and
 * `truncated_reason` / `truncatedMessageId` resolve strictly by finality and
 * ordinal independently of token totals.
 */
function resolveRunUsage(
  existing: RunTelemetryBinding | undefined,
  incomingTelemetry: TeamHubMessageReplyTelemetry | undefined,
  incomingUsageOrdinal: bigint | undefined,
  incomingLiveTruncatedMessageId: string | undefined,
  persistedBaselineTelemetry?: TeamHubMessageReplyTelemetry,
  incomingPersistedTruncatedMessageId?: string,
  incomingRunFinal?: boolean,
): ResolvedRunUsage {
  const existingPersistedBaseline = hasRenderableReplyTelemetry(
    existing?.persistedBaselineTelemetry,
  )
    ? existing?.persistedBaselineTelemetry
    : undefined;
  const incomingPersistedBaseline = hasRenderableReplyTelemetry(
    persistedBaselineTelemetry,
  )
    ? persistedBaselineTelemetry
    : undefined;
  const nextPersistedBaseline = mergeReplyTelemetry(
    existingPersistedBaseline,
    incomingPersistedBaseline,
  );
  let nextPersistedTruncatedMessageId: string | undefined;
  if (nextPersistedBaseline?.truncated_reason === "max_tokens") {
    if (existingPersistedBaseline && incomingPersistedBaseline) {
      const winner = resolveTruncatedReasonByFinality(
        existingPersistedBaseline,
        incomingPersistedBaseline,
        !existingPersistedBaseline.final,
      );
      nextPersistedTruncatedMessageId =
        winner.source === "second"
          ? incomingPersistedTruncatedMessageId
          : existing?.persistedTruncatedMessageId;
    } else if (incomingPersistedBaseline) {
      nextPersistedTruncatedMessageId = incomingPersistedTruncatedMessageId;
    } else {
      nextPersistedTruncatedMessageId = existing?.persistedTruncatedMessageId;
    }
  }

  let nextLiveUsage = hasRenderableReplyTelemetry(existing?.liveUsageTelemetry)
    ? existing.liveUsageTelemetry
    : undefined;
  let nextLiveTruncatedMessageId =
    nextLiveUsage?.truncated_reason === "max_tokens"
      ? existing?.liveTruncatedMessageId
      : undefined;
  let nextUsageOrdinal = existing?.usageOrdinal;

  if (
    nextUsageOrdinal !== undefined &&
    incomingUsageOrdinal !== undefined &&
    incomingUsageOrdinal < nextUsageOrdinal
  ) {
    // Strictly older live event ordinal — ignore completely on the live axis
    // while still allowing independent `incomingRunFinal` to latch below.
  } else if (hasRenderableReplyTelemetry(incomingTelemetry)) {
    if (!nextLiveUsage) {
      nextLiveUsage = incomingTelemetry;
      nextLiveTruncatedMessageId =
        incomingTelemetry.truncated_reason === "max_tokens"
          ? incomingLiveTruncatedMessageId
          : undefined;
      nextUsageOrdinal = incomingUsageOrdinal ?? nextUsageOrdinal;
    } else if (
      nextUsageOrdinal !== undefined &&
      incomingUsageOrdinal !== undefined
    ) {
      if (incomingUsageOrdinal > nextUsageOrdinal) {
        nextLiveUsage = incomingTelemetry;
        nextLiveTruncatedMessageId =
          incomingTelemetry.truncated_reason === "max_tokens"
            ? incomingLiveTruncatedMessageId
            : undefined;
        nextUsageOrdinal = incomingUsageOrdinal;
      } else {
        const merged = mergeReplyTelemetry(nextLiveUsage, incomingTelemetry);
        const winner = resolveTruncatedReasonByFinality(
          nextLiveUsage,
          incomingTelemetry,
          !nextLiveUsage.final,
        );
        nextLiveUsage = merged ?? nextLiveUsage;
        nextLiveTruncatedMessageId =
          nextLiveUsage.truncated_reason === "max_tokens"
            ? winner.source === "second"
              ? incomingLiveTruncatedMessageId
              : nextLiveTruncatedMessageId
            : undefined;
      }
    } else if (
      nextUsageOrdinal === undefined &&
      incomingUsageOrdinal !== undefined
    ) {
      nextLiveUsage = incomingTelemetry;
      nextLiveTruncatedMessageId =
        incomingTelemetry.truncated_reason === "max_tokens"
          ? incomingLiveTruncatedMessageId
          : undefined;
      nextUsageOrdinal = incomingUsageOrdinal;
    } else if (
      nextUsageOrdinal !== undefined &&
      incomingUsageOrdinal === undefined
    ) {
      if (incomingTelemetry.final && !nextLiveUsage.final) {
        const merged = mergeReplyTelemetry(nextLiveUsage, incomingTelemetry);
        nextLiveUsage = merged ?? nextLiveUsage;
        nextLiveTruncatedMessageId =
          nextLiveUsage.truncated_reason === "max_tokens"
            ? incomingLiveTruncatedMessageId
            : undefined;
      }
    } else {
      const merged = mergeReplyTelemetry(nextLiveUsage, incomingTelemetry);
      const winner = resolveTruncatedReasonByFinality(
        nextLiveUsage,
        incomingTelemetry,
        !nextLiveUsage.final,
      );
      nextLiveUsage = merged ?? nextLiveUsage;
      nextLiveTruncatedMessageId =
        nextLiveUsage.truncated_reason === "max_tokens"
          ? winner.source === "second"
            ? incomingLiveTruncatedMessageId
            : nextLiveTruncatedMessageId
          : undefined;
    }
  } else if (
    incomingUsageOrdinal !== undefined &&
    (nextUsageOrdinal === undefined || incomingUsageOrdinal > nextUsageOrdinal)
  ) {
    nextUsageOrdinal = incomingUsageOrdinal;
  }

  const nextRunFinal = Boolean(
    existing?.runFinal ||
    incomingRunFinal ||
    nextPersistedBaseline?.final ||
    nextLiveUsage?.final,
  );

  const floored = applyPersistedUsageFloor(
    nextPersistedBaseline,
    nextLiveUsage,
    nextPersistedTruncatedMessageId,
    nextLiveTruncatedMessageId,
  );
  const latestTelemetry =
    floored.telemetry && nextRunFinal && !floored.telemetry.final
      ? { ...floored.telemetry, final: true }
      : floored.telemetry;

  return {
    ...(nextPersistedBaseline !== undefined
      ? { persistedBaselineTelemetry: nextPersistedBaseline }
      : {}),
    ...(nextPersistedTruncatedMessageId !== undefined
      ? { persistedTruncatedMessageId: nextPersistedTruncatedMessageId }
      : {}),
    ...(nextLiveUsage !== undefined
      ? { liveUsageTelemetry: nextLiveUsage }
      : {}),
    ...(nextLiveTruncatedMessageId !== undefined
      ? { liveTruncatedMessageId: nextLiveTruncatedMessageId }
      : {}),
    ...(latestTelemetry !== undefined ? { latestTelemetry } : {}),
    ...(floored.truncatedMessageId !== undefined
      ? { truncatedMessageId: floored.truncatedMessageId }
      : {}),
    ...(nextUsageOrdinal !== undefined
      ? { usageOrdinal: nextUsageOrdinal }
      : {}),
    ...(nextRunFinal ? { runFinal: true } : {}),
  };
}

function resolveLiveEntry(
  existing: LiveReplyTelemetryEntry,
  incoming: LiveReplyTelemetryEntry,
): LiveReplyTelemetryEntry {
  // Refuse cross-Run overwrites on the same message.
  if (
    existing.telemetry.run_id &&
    incoming.telemetry.run_id &&
    existing.telemetry.run_id !== incoming.telemetry.run_id
  ) {
    return existing;
  }

  // Prefer monotonic event_ordinal ordering whenever available so recovery
  // turns and out-of-order SSE deliveries always converge deterministically.
  if (
    existing.eventOrdinal !== undefined &&
    incoming.eventOrdinal !== undefined
  ) {
    if (incoming.eventOrdinal > existing.eventOrdinal) {
      return incoming;
    }
    if (incoming.eventOrdinal < existing.eventOrdinal) {
      return existing;
    }
    const winner = mergeReplyTelemetry(existing.telemetry, incoming.telemetry);
    if (!winner || sameTelemetry(winner, existing.telemetry)) {
      return existing;
    }
    return {
      ...incoming,
      telemetry: winner,
    };
  }
  if (
    incoming.eventOrdinal !== undefined &&
    existing.eventOrdinal === undefined
  ) {
    const winner = mergeReplyTelemetry(existing.telemetry, incoming.telemetry);
    return {
      ...incoming,
      telemetry: winner ?? incoming.telemetry,
    };
  }
  if (
    existing.eventOrdinal !== undefined &&
    incoming.eventOrdinal === undefined
  ) {
    const winner = mergeReplyTelemetry(existing.telemetry, incoming.telemetry);
    if (!winner || sameTelemetry(winner, existing.telemetry)) {
      return existing;
    }
    return {
      ...existing,
      telemetry: winner,
    };
  }

  const winner = mergeReplyTelemetry(existing.telemetry, incoming.telemetry);
  if (!winner || sameTelemetry(winner, existing.telemetry)) {
    return existing;
  }
  return {
    ...incoming,
    telemetry: winner,
  };
}

function retractRunTargetMessage(
  roomId: string,
  runId: string,
  keepMessageId: string | undefined,
  changedMessageIds: Set<string>,
): void {
  const key = runBindingKey(roomId, runId);
  const existing = runBindingByKey.get(key);
  const previousMessageId = existing?.targetMessageId;
  if (previousMessageId && previousMessageId !== keepMessageId) {
    const previousEntry = liveTelemetryByMessageId.get(previousMessageId);
    if (previousEntry && previousEntry.telemetry.run_id === runId) {
      liveTelemetryByMessageId.delete(previousMessageId);
      changedMessageIds.add(previousMessageId);
    }
  }
}

function writeMessageLiveEntry(
  incoming: LiveReplyTelemetryEntry,
  changedMessageIds: Set<string>,
): boolean {
  const existing = liveTelemetryByMessageId.get(incoming.messageId);
  if (
    existing &&
    existing.telemetry.run_id &&
    incoming.telemetry.run_id &&
    existing.telemetry.run_id !== incoming.telemetry.run_id
  ) {
    return false;
  }

  const resolved = existing ? resolveLiveEntry(existing, incoming) : incoming;
  if (
    existing &&
    existing.roomId === resolved.roomId &&
    existing.eventOrdinal === resolved.eventOrdinal &&
    existing.outputOrdinal === resolved.outputOrdinal &&
    sameTelemetry(existing.telemetry, resolved.telemetry)
  ) {
    return false;
  }

  if (existing) {
    liveTelemetryByMessageId.delete(incoming.messageId);
  }
  liveTelemetryByMessageId.set(incoming.messageId, resolved);
  changedMessageIds.add(incoming.messageId);
  return true;
}

function applyRunObservationUnlocked(
  obs: RoomRunTelemetryObservation,
  changedMessageIds: Set<string>,
  changedRunKeys: Set<string>,
): void {
  const bindKey = runBindingKey(obs.roomId, obs.runId);
  const existingBinding = runBindingByKey.get(bindKey);

  const nextTarget = resolveRunTarget(existingBinding, obs);
  const incomingUsage = obs.usageTelemetry ?? obs.entry?.telemetry;
  const incomingUsageOrdinal = obs.usageOrdinal ?? obs.entry?.eventOrdinal;
  const nextUsage = resolveRunUsage(
    existingBinding,
    incomingUsage,
    incomingUsageOrdinal,
    obs.liveTruncatedMessageId,
    obs.persistedBaselineTelemetry,
    obs.persistedTruncatedMessageId,
    obs.runFinal,
  );

  const nextBinding: RunTelemetryBinding = {
    roomId: obs.roomId,
    runId: obs.runId,
    ...(nextTarget.targetMessageId !== undefined
      ? { targetMessageId: nextTarget.targetMessageId }
      : {}),
    ...(nextTarget.outputOrdinal !== undefined
      ? { outputOrdinal: nextTarget.outputOrdinal }
      : {}),
    ...(nextTarget.targetRoomSeq !== undefined
      ? { targetRoomSeq: nextTarget.targetRoomSeq }
      : {}),
    ...(nextTarget.parkedTargetMessageId !== undefined
      ? { parkedTargetMessageId: nextTarget.parkedTargetMessageId }
      : {}),
    ...(nextTarget.parkedOutputOrdinal !== undefined
      ? { parkedOutputOrdinal: nextTarget.parkedOutputOrdinal }
      : {}),
    ...(nextTarget.provenSupersededMessageIds?.length
      ? { provenSupersededMessageIds: nextTarget.provenSupersededMessageIds }
      : {}),
    ...(nextTarget.supersededByOtherRoom
      ? { supersededByOtherRoom: true }
      : {}),
    ...(nextTarget.targetMarkedContinuing
      ? { targetMarkedContinuing: true }
      : {}),
    ...(nextUsage.persistedBaselineTelemetry !== undefined
      ? { persistedBaselineTelemetry: nextUsage.persistedBaselineTelemetry }
      : {}),
    ...(nextUsage.persistedTruncatedMessageId !== undefined
      ? { persistedTruncatedMessageId: nextUsage.persistedTruncatedMessageId }
      : {}),
    ...(nextUsage.liveUsageTelemetry !== undefined
      ? { liveUsageTelemetry: nextUsage.liveUsageTelemetry }
      : {}),
    ...(nextUsage.liveTruncatedMessageId !== undefined
      ? { liveTruncatedMessageId: nextUsage.liveTruncatedMessageId }
      : {}),
    ...(nextUsage.latestTelemetry !== undefined
      ? { latestTelemetry: nextUsage.latestTelemetry }
      : {}),
    ...(nextUsage.truncatedMessageId !== undefined
      ? { truncatedMessageId: nextUsage.truncatedMessageId }
      : {}),
    ...(nextUsage.usageOrdinal !== undefined
      ? { usageOrdinal: nextUsage.usageOrdinal }
      : {}),
    ...(nextUsage.runFinal ? { runFinal: true } : {}),
  };

  if (
    existingBinding?.targetMessageId &&
    existingBinding.targetMessageId !== nextBinding.targetMessageId
  ) {
    retractRunTargetMessage(
      obs.roomId,
      obs.runId,
      nextBinding.targetMessageId,
      changedMessageIds,
    );
  }

  if (!sameRunBinding(existingBinding, nextBinding)) {
    runBindingByKey.set(bindKey, nextBinding);
    changedRunKeys.add(bindKey);
  }

  const existingTargetLive = nextBinding.targetMessageId
    ? liveTelemetryByMessageId.get(nextBinding.targetMessageId)
    : undefined;
  const shouldSyncLiveEntry =
    !obs.persistedBaselineOnly ||
    (existingTargetLive !== undefined &&
      existingTargetLive.telemetry.run_id === obs.runId);

  if (shouldSyncLiveEntry && nextBinding.targetMessageId) {
    const projectedTargetTelemetry = projectTelemetryForMessage(
      nextBinding.latestTelemetry,
      nextBinding.targetMessageId,
      nextBinding.truncatedMessageId,
    );
    if (hasRenderableReplyTelemetry(projectedTargetTelemetry)) {
      writeMessageLiveEntry(
        {
          messageId: nextBinding.targetMessageId,
          roomId: obs.roomId,
          telemetry: projectedTargetTelemetry,
          ...(nextBinding.usageOrdinal !== undefined
            ? { eventOrdinal: nextBinding.usageOrdinal }
            : {}),
          ...(nextBinding.outputOrdinal !== undefined
            ? { outputOrdinal: nextBinding.outputOrdinal }
            : {}),
          ...(nextBinding.targetRoomSeq !== undefined
            ? { targetRoomSeq: nextBinding.targetRoomSeq }
            : {}),
        },
        changedMessageIds,
      );
    } else if (
      existingTargetLive !== undefined &&
      existingTargetLive.telemetry.run_id === obs.runId
    ) {
      liveTelemetryByMessageId.delete(nextBinding.targetMessageId);
      changedMessageIds.add(nextBinding.targetMessageId);
    }
  }
}

function upsertEntryUnlocked(
  incoming: LiveReplyTelemetryEntry,
  changedMessageIds: Set<string>,
  changedRunKeys: Set<string>,
): boolean {
  if (!incoming.messageId || !hasRenderableReplyTelemetry(incoming.telemetry)) {
    return false;
  }

  const runId = incoming.telemetry.run_id;
  if (runId) {
    applyRunObservationUnlocked(
      {
        roomId: incoming.roomId,
        runId,
        targetMessageId: incoming.messageId,
        hasTargetUpdate: true,
        ...(incoming.outputOrdinal !== undefined
          ? { outputOrdinal: incoming.outputOrdinal }
          : {}),
        ...(incoming.targetRoomSeq !== undefined
          ? { targetRoomSeq: incoming.targetRoomSeq }
          : {}),
        ...(incoming.eventOrdinal !== undefined
          ? { usageOrdinal: incoming.eventOrdinal }
          : {}),
        usageTelemetry: incoming.telemetry,
        ...(incoming.telemetry.truncated_reason === "max_tokens"
          ? { liveTruncatedMessageId: incoming.messageId }
          : {}),
        entry: incoming,
      },
      changedMessageIds,
      changedRunKeys,
    );
    return true;
  }

  return writeMessageLiveEntry(incoming, changedMessageIds);
}

function evictOverflowEntries(
  changedMessageIds: Set<string>,
  changedRunKeys: Set<string>,
): void {
  while (liveTelemetryByMessageId.size > MAX_REPLY_TELEMETRY_ENTRIES) {
    const oldestKey = liveTelemetryByMessageId.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = liveTelemetryByMessageId.get(oldestKey);
    liveTelemetryByMessageId.delete(oldestKey);
    if (evicted?.telemetry.run_id) {
      const bindKey = runBindingKey(evicted.roomId, evicted.telemetry.run_id);
      if (runBindingByKey.get(bindKey)?.targetMessageId === oldestKey) {
        runBindingByKey.delete(bindKey);
        changedRunKeys.add(bindKey);
      }
    }
    changedMessageIds.add(oldestKey);
  }
}

/**
 * Synchronizes all volatile Run telemetry observations for a Room.
 *
 * Strictly compares monotonic output & usage ordinals per Run so:
 * - Newer targets supersede both volatile and persisted old messages for the
 *   same Run (preventing dual display of persisted A + live B),
 * - Cross-Room / Thread final outputs retract stale parent-Room entries,
 * - Out-of-order older batches can never retract or overwrite a newer target.
 */
export function syncRoomReplyTelemetry(
  roomId: string,
  observations: readonly RoomRunTelemetryObservation[],
): void {
  const changedMessageIds = new Set<string>();
  const changedRunKeys = new Set<string>();

  for (const obs of observations) {
    if (!obs.runId || obs.roomId !== roomId) continue;
    applyRunObservationUnlocked(obs, changedMessageIds, changedRunKeys);
  }

  evictOverflowEntries(changedMessageIds, changedRunKeys);

  const changedTruncatedRooms = refreshRoomLiveTruncatedKeys([roomId]);
  if (changedMessageIds.size > 0) {
    notifyKeyed(listenersByMessageId, changedMessageIds);
  }
  if (changedRunKeys.size > 0) {
    notifyKeyed(listenersByRunKey, changedRunKeys);
  }
  if (changedTruncatedRooms.size > 0) {
    notifyKeyed(listenersByRoomTruncated, changedTruncatedRooms);
  }
}

export function upsertMessageReplyTelemetry(
  entries: readonly LiveReplyTelemetryEntry[],
): void {
  const changedMessageIds = new Set<string>();
  const changedRunKeys = new Set<string>();
  const touchedRooms = new Set<string>();
  for (const entry of entries) {
    touchedRooms.add(entry.roomId);
    upsertEntryUnlocked(entry, changedMessageIds, changedRunKeys);
  }
  evictOverflowEntries(changedMessageIds, changedRunKeys);
  const changedTruncatedRooms = refreshRoomLiveTruncatedKeys(touchedRooms);
  if (changedMessageIds.size > 0) {
    notifyKeyed(listenersByMessageId, changedMessageIds);
  }
  if (changedRunKeys.size > 0) {
    notifyKeyed(listenersByRunKey, changedRunKeys);
  }
  if (changedTruncatedRooms.size > 0) {
    notifyKeyed(listenersByRoomTruncated, changedTruncatedRooms);
  }
}

export function purgeMessageReplyTelemetry(roomId?: string): void {
  const changedMessageIds = new Set<string>();
  const changedRunKeys = new Set<string>();
  if (!roomId) {
    for (const key of liveTelemetryByMessageId.keys()) {
      changedMessageIds.add(key);
    }
    for (const key of runBindingByKey.keys()) {
      changedRunKeys.add(key);
    }
    const previousTruncatedRooms = new Set(liveTruncatedKeyByRoomId.keys());
    liveTelemetryByMessageId.clear();
    runBindingByKey.clear();
    liveTruncatedKeyByRoomId.clear();
    if (changedMessageIds.size > 0) {
      notifyKeyed(listenersByMessageId, changedMessageIds);
    }
    if (changedRunKeys.size > 0) {
      notifyKeyed(listenersByRunKey, changedRunKeys);
    }
    if (previousTruncatedRooms.size > 0) {
      notifyKeyed(listenersByRoomTruncated, previousTruncatedRooms);
    }
    return;
  }

  for (const [key, entry] of liveTelemetryByMessageId.entries()) {
    if (entry.roomId === roomId) {
      liveTelemetryByMessageId.delete(key);
      changedMessageIds.add(key);
    }
  }
  const roomPrefix = `${roomId}\0`;
  for (const key of runBindingByKey.keys()) {
    if (key.startsWith(roomPrefix)) {
      runBindingByKey.delete(key);
      changedRunKeys.add(key);
    }
  }
  const changedTruncatedRooms = refreshRoomLiveTruncatedKeys([roomId]);
  if (changedMessageIds.size > 0) {
    notifyKeyed(listenersByMessageId, changedMessageIds);
  }
  if (changedRunKeys.size > 0) {
    notifyKeyed(listenersByRunKey, changedRunKeys);
  }
  if (changedTruncatedRooms.size > 0) {
    notifyKeyed(listenersByRoomTruncated, changedTruncatedRooms);
  }
}

function computeRoomLiveTruncatedKey(roomId: string): string {
  const ids = new Set<string>();
  for (const entry of liveTelemetryByMessageId.values()) {
    if (
      entry.roomId === roomId &&
      entry.telemetry.truncated_reason === "max_tokens"
    ) {
      ids.add(entry.messageId);
    }
  }
  const roomPrefix = `${roomId}\0`;
  for (const [key, binding] of runBindingByKey.entries()) {
    if (!key.startsWith(roomPrefix)) continue;
    if (
      binding.targetMessageId &&
      binding.latestTelemetry?.truncated_reason === "max_tokens" &&
      binding.truncatedMessageId === binding.targetMessageId
    ) {
      ids.add(binding.targetMessageId);
    }
  }
  if (ids.size === 0) return "";
  return Array.from(ids).sort().join("\0");
}

function refreshRoomLiveTruncatedKeys(
  roomIds: Iterable<string>,
): ReadonlySet<string> {
  const changed = new Set<string>();
  for (const roomId of roomIds) {
    const prev = liveTruncatedKeyByRoomId.get(roomId) ?? "";
    const next = computeRoomLiveTruncatedKey(roomId);
    if (next === prev) continue;
    if (next === "") {
      liveTruncatedKeyByRoomId.delete(roomId);
    } else {
      liveTruncatedKeyByRoomId.set(roomId, next);
    }
    changed.add(roomId);
  }
  return changed;
}

function getEmptyRoomTruncatedKey(): string {
  return "";
}

/**
 * Subscribes strictly to changes in the set of message IDs carrying a live
 * `truncated_reason === "max_tokens"` in `roomId`. Normal non-truncated SSE
 * ticks keep the key unchanged (`""`), avoiding unnecessary re-renders.
 */
export function useRoomLiveTruncatedMessageIds(roomId: string): string {
  const subscribe = useCallback(
    (listener: () => void) =>
      subscribeKeyed(listenersByRoomTruncated, roomId, listener),
    [roomId],
  );
  const getSnapshot = useCallback(
    () => liveTruncatedKeyByRoomId.get(roomId) ?? "",
    [roomId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getEmptyRoomTruncatedKey);
}

export function useMessageReplyTelemetry(
  messageId: string,
): TeamHubMessageReplyTelemetry | undefined {
  const subscribe = useCallback(
    (listener: () => void) =>
      subscribeKeyed(listenersByMessageId, messageId, listener),
    [messageId],
  );
  const getSnapshot = useCallback(
    () => liveTelemetryByMessageId.get(messageId)?.telemetry,
    [messageId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export function getRunTargetReplyTelemetry(
  roomId: string,
  messageId: string,
  persistedRunId: string | undefined,
  persistedTelemetry: TeamHubMessageReplyTelemetry | undefined,
): TeamHubMessageReplyTelemetry | undefined {
  if (!persistedRunId) return undefined;
  const binding = runBindingByKey.get(runBindingKey(roomId, persistedRunId));
  if (
    !binding ||
    binding.targetMessageId !== messageId ||
    !binding.latestTelemetry
  ) {
    return undefined;
  }
  const projected = projectTelemetryForMessage(
    binding.latestTelemetry,
    messageId,
    binding.truncatedMessageId,
  );
  if (!projected || sameTelemetry(projected, persistedTelemetry)) {
    return undefined;
  }
  return projected;
}

/**
 * Subscribes a persisted target message to its Run binding's merged telemetry
 * floor so off-page target switches (even when `runStatuses=[]`) or terminal
 * `runFinal` latches immediately surface the merged baseline snapshot with
 * zero re-renders on normal historical rows whose snapshot already matches.
 */
export function useRunTargetReplyTelemetry(
  roomId: string,
  messageId: string,
  persistedRunId: string | undefined,
  persistedTelemetry: TeamHubMessageReplyTelemetry | undefined,
): TeamHubMessageReplyTelemetry | undefined {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!persistedRunId) return noopSubscribe();
      return subscribeKeyed(
        listenersByRunKey,
        runBindingKey(roomId, persistedRunId),
        listener,
      );
    },
    [persistedRunId, roomId],
  );
  const getSnapshot = useCallback(
    () =>
      getRunTargetReplyTelemetry(
        roomId,
        messageId,
        persistedRunId,
        persistedTelemetry,
      ),
    [messageId, persistedRunId, persistedTelemetry, roomId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export function useRunTelemetrySuperseded(
  roomId: string,
  messageId: string,
  persistedRunId: string | undefined,
  persistedRoomSeq: number | undefined,
): boolean {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!persistedRunId) return noopSubscribe();
      return subscribeKeyed(
        listenersByRunKey,
        runBindingKey(roomId, persistedRunId),
        listener,
      );
    },
    [persistedRunId, roomId],
  );
  const getSnapshot = useCallback(
    () =>
      isMessageSupersededByRun(
        roomId,
        messageId,
        persistedRunId,
        persistedRoomSeq,
      ),
    [messageId, persistedRoomSeq, persistedRunId, roomId],
  );
  return useSyncExternalStore(
    subscribe,
    getSnapshot,
    getSupersededServerSnapshot,
  );
}
