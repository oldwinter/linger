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
  readonly hasTargetUpdate?: boolean;
  readonly usageOrdinal?: bigint;
  readonly usageTelemetry?: TeamHubMessageReplyTelemetry;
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
  if (binding.targetMessageId === undefined) {
    return Boolean(
      binding.supersededByOtherRoom || binding.targetMarkedContinuing,
    );
  }
  if (binding.targetMessageId === messageId) {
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
    ...(binding.supersededByOtherRoom ? { supersededByOtherRoom: true } : {}),
    ...(binding.targetMarkedContinuing ? { targetMarkedContinuing: true } : {}),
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
  return {
    ...(obs.targetMessageId !== undefined
      ? { targetMessageId: obs.targetMessageId }
      : {}),
    ...(obs.outputOrdinal !== undefined
      ? { outputOrdinal: obs.outputOrdinal }
      : {}),
    ...(targetRoomSeq !== undefined ? { targetRoomSeq } : {}),
    ...(obs.supersededByOtherRoom ? { supersededByOtherRoom: true } : {}),
    ...(obs.targetMarkedContinuing ? { targetMarkedContinuing: true } : {}),
  };
}

/**
 * Resolves the Run's authoritative output target independently from usage
 * snapshots so:
 * - newer targets (by outputOrdinal or higher room_seq) replace older targets,
 * - persisted higher-room_seq targets are never downgraded by stale batches,
 * - missing-page replays never retract an already-established target.
 */
function resolveRunTarget(
  existing: RunTelemetryBinding | undefined,
  incoming: RoomRunTelemetryObservation,
): ResolvedRunTarget {
  const incomingCarriesTarget = Boolean(
    incoming.hasTargetUpdate ||
    incoming.targetMessageId !== undefined ||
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
    return targetFieldsFromObservation(incoming, undefined);
  }

  const keepExisting = (): ResolvedRunTarget => {
    const base = targetFieldsFromBinding(existing);
    if (
      incoming.targetMessageId !== undefined &&
      incoming.targetMessageId === existing.targetMessageId &&
      existing.targetRoomSeq === undefined &&
      incoming.targetRoomSeq !== undefined
    ) {
      return { ...base, targetRoomSeq: incoming.targetRoomSeq };
    }
    return base;
  };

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

/**
 * Resolves the Run's authoritative usage snapshot strictly monotonically by
 * `usageOrdinal` (independent of target message changes) so switching from
 * message A to newer target B never downgrades telemetry (e.g. 210 -> 100).
 */
function resolveRunUsage(
  existing: RunTelemetryBinding | undefined,
  incomingTelemetry: TeamHubMessageReplyTelemetry | undefined,
  incomingUsageOrdinal: bigint | undefined,
): ResolvedRunUsage {
  const hasExisting = hasRenderableReplyTelemetry(existing?.latestTelemetry);
  const hasIncoming = hasRenderableReplyTelemetry(incomingTelemetry);
  if (!hasIncoming) {
    return {
      ...(hasExisting ? { latestTelemetry: existing?.latestTelemetry } : {}),
      ...(existing?.usageOrdinal !== undefined
        ? { usageOrdinal: existing.usageOrdinal }
        : {}),
    };
  }
  if (!hasExisting || !existing?.latestTelemetry) {
    return {
      latestTelemetry: incomingTelemetry,
      ...(incomingUsageOrdinal !== undefined
        ? { usageOrdinal: incomingUsageOrdinal }
        : existing?.usageOrdinal !== undefined
          ? { usageOrdinal: existing.usageOrdinal }
          : {}),
    };
  }

  if (
    existing.usageOrdinal !== undefined &&
    incomingUsageOrdinal !== undefined
  ) {
    if (incomingUsageOrdinal > existing.usageOrdinal) {
      return {
        latestTelemetry: incomingTelemetry,
        usageOrdinal: incomingUsageOrdinal,
      };
    }
    if (incomingUsageOrdinal < existing.usageOrdinal) {
      return {
        latestTelemetry: existing.latestTelemetry,
        usageOrdinal: existing.usageOrdinal,
      };
    }
    if (existing.latestTelemetry.final && !incomingTelemetry.final) {
      return {
        latestTelemetry: existing.latestTelemetry,
        usageOrdinal: existing.usageOrdinal,
      };
    }
    if (incomingTelemetry.final && !existing.latestTelemetry.final) {
      return {
        latestTelemetry: incomingTelemetry,
        usageOrdinal: incomingUsageOrdinal,
      };
    }
    const winner = mergeReplyTelemetry(
      existing.latestTelemetry,
      incomingTelemetry,
    );
    return {
      latestTelemetry: winner ?? existing.latestTelemetry,
      usageOrdinal: existing.usageOrdinal,
    };
  }

  if (
    existing.usageOrdinal === undefined &&
    incomingUsageOrdinal !== undefined
  ) {
    const winner = mergeReplyTelemetry(
      existing.latestTelemetry,
      incomingTelemetry,
    );
    if (winner === existing.latestTelemetry) {
      return { latestTelemetry: existing.latestTelemetry };
    }
    return {
      latestTelemetry: incomingTelemetry,
      usageOrdinal: incomingUsageOrdinal,
    };
  }

  if (
    existing.usageOrdinal !== undefined &&
    incomingUsageOrdinal === undefined
  ) {
    if (incomingTelemetry.final && !existing.latestTelemetry.final) {
      const winner = mergeReplyTelemetry(
        existing.latestTelemetry,
        incomingTelemetry,
      );
      if (winner === incomingTelemetry) {
        return {
          latestTelemetry: incomingTelemetry,
          usageOrdinal: existing.usageOrdinal,
        };
      }
    }
    return {
      latestTelemetry: existing.latestTelemetry,
      usageOrdinal: existing.usageOrdinal,
    };
  }

  const winner = mergeReplyTelemetry(
    existing.latestTelemetry,
    incomingTelemetry,
  );
  return { latestTelemetry: winner ?? existing.latestTelemetry };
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
