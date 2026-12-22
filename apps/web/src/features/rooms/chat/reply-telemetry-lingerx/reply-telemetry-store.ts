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
  readonly latestTelemetry?: TeamHubMessageReplyTelemetry;
  readonly usageOrdinal?: bigint;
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
  readonly persistedBaselineTelemetry?: TeamHubMessageReplyTelemetry;
  readonly persistedBaselineOnly?: boolean;
  readonly supersededByOtherRoom?: boolean;
  readonly targetMarkedContinuing?: boolean;
  readonly entry?: LiveReplyTelemetryEntry;
}

const liveTelemetryByMessageId = new Map<string, LiveReplyTelemetryEntry>();
const runBindingByKey = new Map<string, RunTelemetryBinding>();
const listenersByMessageId = new Map<string, Set<() => void>>();
const listenersByRunKey = new Map<string, Set<() => void>>();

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
    sameTelemetry(a.latestTelemetry, b.latestTelemetry)
  );
}

/**
 * Returns true when a telemetry payload carries at least one meaningful metric
 * so historical messages with empty shells never render a blank footer line.
 */
export function hasRenderableReplyTelemetry(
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
 * Selects the single authoritative snapshot between persisted
 * `message.reply_telemetry` and a volatile live snapshot.
 *
 * Cross-Run snapshots are never merged: if both carry distinct `run_id`s, the
 * persisted snapshot owned by the message wins unconditionally. Within the
 * same Run, snapshots are selected whole (never field-merged) so an omitted
 * metric in a newer snapshot can never inherit stale fields from an older one.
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

  if (live.final && !persisted.final) {
    return live;
  }
  if (persisted.final && !live.final) {
    return persisted;
  }

  const liveSteps = live.step_count ?? 0;
  const persistedSteps = persisted.step_count ?? 0;
  const liveTokens = live.total_tokens ?? 0;
  const persistedTokens = persisted.total_tokens ?? 0;
  if (
    liveSteps > persistedSteps ||
    (liveSteps === persistedSteps && liveTokens > persistedTokens)
  ) {
    return live;
  }
  return persisted;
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
  readonly latestTelemetry?: TeamHubMessageReplyTelemetry;
  readonly usageOrdinal?: bigint;
}

function isTelemetryStrictlyNewerThanBaseline(
  baseline: TeamHubMessageReplyTelemetry,
  incoming: TeamHubMessageReplyTelemetry,
): boolean {
  const baseSteps = baseline.step_count ?? 0;
  const inSteps = incoming.step_count ?? 0;
  if (inSteps !== baseSteps) {
    return inSteps > baseSteps;
  }
  const baseTokens = baseline.total_tokens ?? 0;
  const inTokens = incoming.total_tokens ?? 0;
  if (inTokens !== baseTokens) {
    return inTokens > baseTokens;
  }
  return Boolean(incoming.final && !baseline.final);
}

/**
 * Resolves the Run's authoritative usage snapshot strictly monotonically by
 * `usageOrdinal` (independent of target message changes) and seeds from any
 * persisted Run snapshot baseline so switching from persisted A (210 tok) to
 * newer target B never downgrades telemetry to 100 tok.
 */
function resolveRunUsage(
  existing: RunTelemetryBinding | undefined,
  incomingTelemetry: TeamHubMessageReplyTelemetry | undefined,
  incomingUsageOrdinal: bigint | undefined,
  persistedBaselineTelemetry?: TeamHubMessageReplyTelemetry,
): ResolvedRunUsage {
  // First seed the Run's usage baseline from any persisted message snapshot so
  // even a single-render target switch A (persisted 210) -> B (stale 100)
  // starts from the 210 tok baseline.
  let baseTelemetry = hasRenderableReplyTelemetry(existing?.latestTelemetry)
    ? existing?.latestTelemetry
    : undefined;
  let baseOrdinal = existing?.usageOrdinal;

  if (hasRenderableReplyTelemetry(persistedBaselineTelemetry)) {
    if (!baseTelemetry) {
      baseTelemetry = persistedBaselineTelemetry;
      baseOrdinal = undefined;
    } else if (
      baseOrdinal === undefined &&
      isTelemetryStrictlyNewerThanBaseline(
        baseTelemetry,
        persistedBaselineTelemetry,
      )
    ) {
      baseTelemetry = persistedBaselineTelemetry;
    }
  }

  const hasIncoming = hasRenderableReplyTelemetry(incomingTelemetry);
  if (!hasIncoming) {
    return {
      ...(baseTelemetry !== undefined
        ? { latestTelemetry: baseTelemetry }
        : {}),
      ...(baseOrdinal !== undefined ? { usageOrdinal: baseOrdinal } : {}),
    };
  }
  if (!baseTelemetry) {
    return {
      latestTelemetry: incomingTelemetry,
      ...(incomingUsageOrdinal !== undefined
        ? { usageOrdinal: incomingUsageOrdinal }
        : baseOrdinal !== undefined
          ? { usageOrdinal: baseOrdinal }
          : {}),
    };
  }

  if (baseOrdinal !== undefined && incomingUsageOrdinal !== undefined) {
    if (incomingUsageOrdinal > baseOrdinal) {
      return {
        latestTelemetry: incomingTelemetry,
        usageOrdinal: incomingUsageOrdinal,
      };
    }
    if (incomingUsageOrdinal < baseOrdinal) {
      return {
        latestTelemetry: baseTelemetry,
        usageOrdinal: baseOrdinal,
      };
    }
    if (baseTelemetry.final && !incomingTelemetry.final) {
      return {
        latestTelemetry: baseTelemetry,
        usageOrdinal: baseOrdinal,
      };
    }
    if (incomingTelemetry.final && !baseTelemetry.final) {
      return {
        latestTelemetry: incomingTelemetry,
        usageOrdinal: incomingUsageOrdinal,
      };
    }
    const winner = mergeReplyTelemetry(baseTelemetry, incomingTelemetry);
    return {
      latestTelemetry: winner ?? baseTelemetry,
      usageOrdinal: baseOrdinal,
    };
  }

  if (baseOrdinal === undefined && incomingUsageOrdinal !== undefined) {
    if (
      isTelemetryStrictlyNewerThanBaseline(baseTelemetry, incomingTelemetry)
    ) {
      return {
        latestTelemetry: incomingTelemetry,
        usageOrdinal: incomingUsageOrdinal,
      };
    }
    return { latestTelemetry: baseTelemetry };
  }

  if (baseOrdinal !== undefined && incomingUsageOrdinal === undefined) {
    if (incomingTelemetry.final && !baseTelemetry.final) {
      const winner = mergeReplyTelemetry(baseTelemetry, incomingTelemetry);
      if (winner === incomingTelemetry) {
        return {
          latestTelemetry: incomingTelemetry,
          usageOrdinal: baseOrdinal,
        };
      }
    }
    return {
      latestTelemetry: baseTelemetry,
      usageOrdinal: baseOrdinal,
    };
  }

  const winner = mergeReplyTelemetry(baseTelemetry, incomingTelemetry);
  return { latestTelemetry: winner ?? baseTelemetry };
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
    if (existing.telemetry.final && !incoming.telemetry.final) {
      return existing;
    }
    return incoming;
  }
  if (
    incoming.eventOrdinal !== undefined &&
    existing.eventOrdinal === undefined
  ) {
    return incoming;
  }
  if (
    existing.eventOrdinal !== undefined &&
    incoming.eventOrdinal === undefined
  ) {
    if (incoming.telemetry.final && !existing.telemetry.final) {
      return incoming;
    }
    return existing;
  }

  const winner = mergeReplyTelemetry(existing.telemetry, incoming.telemetry);
  if (winner === existing.telemetry) {
    return existing;
  }
  return incoming;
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
    obs.persistedBaselineTelemetry,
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
    ...(nextUsage.latestTelemetry !== undefined
      ? { latestTelemetry: nextUsage.latestTelemetry }
      : {}),
    ...(nextUsage.usageOrdinal !== undefined
      ? { usageOrdinal: nextUsage.usageOrdinal }
      : {}),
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

  if (
    !obs.persistedBaselineOnly &&
    nextBinding.targetMessageId &&
    hasRenderableReplyTelemetry(nextBinding.latestTelemetry)
  ) {
    writeMessageLiveEntry(
      {
        messageId: nextBinding.targetMessageId,
        roomId: obs.roomId,
        telemetry: nextBinding.latestTelemetry,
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

  if (changedMessageIds.size > 0) {
    notifyKeyed(listenersByMessageId, changedMessageIds);
  }
  if (changedRunKeys.size > 0) {
    notifyKeyed(listenersByRunKey, changedRunKeys);
  }
}

export function upsertMessageReplyTelemetry(
  entries: readonly LiveReplyTelemetryEntry[],
): void {
  const changedMessageIds = new Set<string>();
  const changedRunKeys = new Set<string>();
  for (const entry of entries) {
    upsertEntryUnlocked(entry, changedMessageIds, changedRunKeys);
  }
  evictOverflowEntries(changedMessageIds, changedRunKeys);
  if (changedMessageIds.size > 0) {
    notifyKeyed(listenersByMessageId, changedMessageIds);
  }
  if (changedRunKeys.size > 0) {
    notifyKeyed(listenersByRunKey, changedRunKeys);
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
    liveTelemetryByMessageId.clear();
    runBindingByKey.clear();
    if (changedMessageIds.size > 0) {
      notifyKeyed(listenersByMessageId, changedMessageIds);
    }
    if (changedRunKeys.size > 0) {
      notifyKeyed(listenersByRunKey, changedRunKeys);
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
  if (changedMessageIds.size > 0) {
    notifyKeyed(listenersByMessageId, changedMessageIds);
  }
  if (changedRunKeys.size > 0) {
    notifyKeyed(listenersByRunKey, changedRunKeys);
  }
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
