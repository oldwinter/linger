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
  readonly usageOrdinal?: bigint;
  readonly supersededByOtherRoom?: boolean;
}

export interface RoomRunTelemetryObservation {
  readonly roomId: string;
  readonly runId: string;
  readonly targetMessageId?: string;
  readonly outputOrdinal?: bigint;
  readonly targetRoomSeq?: number;
  readonly usageOrdinal?: bigint;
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
    a.usageOrdinal === b.usageOrdinal &&
    a.supersededByOtherRoom === b.supersededByOtherRoom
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
    return true;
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

function isStaleRunObservation(
  existing: RunTelemetryBinding,
  incoming: RoomRunTelemetryObservation,
): boolean {
  if (existing.outputOrdinal !== undefined) {
    if (incoming.outputOrdinal === undefined) {
      return true;
    }
    if (incoming.outputOrdinal < existing.outputOrdinal) {
      return true;
    }
    if (
      incoming.outputOrdinal === existing.outputOrdinal &&
      incoming.targetMessageId === undefined &&
      existing.targetMessageId !== undefined &&
      !incoming.supersededByOtherRoom &&
      !incoming.targetMarkedContinuing
    ) {
      return true;
    }
  }
  if (
    existing.targetRoomSeq !== undefined &&
    incoming.targetRoomSeq !== undefined &&
    incoming.targetRoomSeq < existing.targetRoomSeq
  ) {
    return true;
  }
  if (
    existing.outputOrdinal === undefined &&
    incoming.outputOrdinal === undefined &&
    existing.usageOrdinal !== undefined &&
    incoming.usageOrdinal !== undefined &&
    incoming.usageOrdinal < existing.usageOrdinal
  ) {
    return true;
  }
  if (
    incoming.targetMessageId === existing.targetMessageId &&
    existing.usageOrdinal !== undefined &&
    incoming.usageOrdinal !== undefined &&
    incoming.usageOrdinal < existing.usageOrdinal
  ) {
    return true;
  }
  return false;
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

function upsertEntryUnlocked(
  incoming: LiveReplyTelemetryEntry,
  changedMessageIds: Set<string>,
  changedRunKeys: Set<string>,
): boolean {
  if (!incoming.messageId || !hasRenderableReplyTelemetry(incoming.telemetry)) {
    return false;
  }

  const existing = liveTelemetryByMessageId.get(incoming.messageId);
  if (
    existing &&
    existing.telemetry.run_id &&
    incoming.telemetry.run_id &&
    existing.telemetry.run_id !== incoming.telemetry.run_id
  ) {
    return false;
  }

  const runId = incoming.telemetry.run_id;
  if (runId) {
    const bindKey = runBindingKey(incoming.roomId, runId);
    const existingBinding = runBindingByKey.get(bindKey);
    const pseudoObs: RoomRunTelemetryObservation = {
      roomId: incoming.roomId,
      runId,
      targetMessageId: incoming.messageId,
      ...(incoming.outputOrdinal !== undefined
        ? { outputOrdinal: incoming.outputOrdinal }
        : {}),
      ...(incoming.targetRoomSeq !== undefined
        ? { targetRoomSeq: incoming.targetRoomSeq }
        : {}),
      ...(incoming.eventOrdinal !== undefined
        ? { usageOrdinal: incoming.eventOrdinal }
        : {}),
      entry: incoming,
    };
    if (existingBinding && isStaleRunObservation(existingBinding, pseudoObs)) {
      return false;
    }
    retractRunTargetMessage(
      incoming.roomId,
      runId,
      incoming.messageId,
      changedMessageIds,
    );
    const nextBinding: RunTelemetryBinding = {
      roomId: incoming.roomId,
      runId,
      targetMessageId: incoming.messageId,
      ...(incoming.outputOrdinal !== undefined
        ? { outputOrdinal: incoming.outputOrdinal }
        : existingBinding?.outputOrdinal !== undefined &&
            existingBinding.targetMessageId === incoming.messageId
          ? { outputOrdinal: existingBinding.outputOrdinal }
          : {}),
      ...(incoming.targetRoomSeq !== undefined
        ? { targetRoomSeq: incoming.targetRoomSeq }
        : existingBinding?.targetRoomSeq !== undefined &&
            existingBinding.targetMessageId === incoming.messageId
          ? { targetRoomSeq: existingBinding.targetRoomSeq }
          : {}),
      ...(incoming.eventOrdinal !== undefined
        ? { usageOrdinal: incoming.eventOrdinal }
        : existingBinding?.usageOrdinal !== undefined &&
            existingBinding.targetMessageId === incoming.messageId
          ? { usageOrdinal: existingBinding.usageOrdinal }
          : {}),
    };
    if (!sameRunBinding(existingBinding, nextBinding)) {
      runBindingByKey.set(bindKey, nextBinding);
      changedRunKeys.add(bindKey);
    }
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
    const bindKey = runBindingKey(roomId, obs.runId);
    const existingBinding = runBindingByKey.get(bindKey);
    if (existingBinding && isStaleRunObservation(existingBinding, obs)) {
      continue;
    }

    if (obs.entry && obs.targetMessageId) {
      upsertEntryUnlocked(obs.entry, changedMessageIds, changedRunKeys);
      continue;
    }

    // No eligible target in this Room (e.g. Run moved to a Thread or latest
    // message is `continues: true`) at an output ordinal >= existingBinding.
    if (
      obs.supersededByOtherRoom ||
      obs.targetMarkedContinuing ||
      (existingBinding &&
        obs.outputOrdinal !== undefined &&
        existingBinding.outputOrdinal !== undefined &&
        obs.outputOrdinal > existingBinding.outputOrdinal)
    ) {
      retractRunTargetMessage(roomId, obs.runId, undefined, changedMessageIds);
      const nextBinding: RunTelemetryBinding = {
        roomId,
        runId: obs.runId,
        ...(obs.outputOrdinal !== undefined
          ? { outputOrdinal: obs.outputOrdinal }
          : existingBinding?.outputOrdinal !== undefined
            ? { outputOrdinal: existingBinding.outputOrdinal }
            : {}),
        ...(obs.usageOrdinal !== undefined
          ? { usageOrdinal: obs.usageOrdinal }
          : existingBinding?.usageOrdinal !== undefined
            ? { usageOrdinal: existingBinding.usageOrdinal }
            : {}),
        ...(obs.supersededByOtherRoom ? { supersededByOtherRoom: true } : {}),
      };
      if (!sameRunBinding(existingBinding, nextBinding)) {
        runBindingByKey.set(bindKey, nextBinding);
        changedRunKeys.add(bindKey);
      }
    }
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
