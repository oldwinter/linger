import { useCallback, useSyncExternalStore } from "react";

import type { TeamHubMessageReplyTelemetry } from "@/features/teamhub/teamhub-types";

const MAX_REPLY_TELEMETRY_ENTRIES = 256;

export interface LiveReplyTelemetryEntry {
  readonly messageId: string;
  readonly roomId: string;
  readonly telemetry: TeamHubMessageReplyTelemetry;
  readonly eventOrdinal?: bigint;
}

const liveTelemetryByMessageId = new Map<string, LiveReplyTelemetryEntry>();
const messageIdByRunKey = new Map<string, string>();
const listenersByMessageId = new Map<string, Set<() => void>>();

function runBindingKey(roomId: string, runId: string): string {
  return `${roomId}\0${runId}`;
}

function getServerSnapshot(): undefined {
  return undefined;
}

function subscribeMessage(messageId: string, listener: () => void): () => void {
  let set = listenersByMessageId.get(messageId);
  if (!set) {
    set = new Set();
    listenersByMessageId.set(messageId, set);
  }
  set.add(listener);
  return () => {
    const current = listenersByMessageId.get(messageId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByMessageId.delete(messageId);
    }
  };
}

function notifyMessageIds(messageIds: ReadonlySet<string>): void {
  for (const messageId of messageIds) {
    const listeners = listenersByMessageId.get(messageId);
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

function retractRunBinding(
  roomId: string,
  runId: string,
  keepMessageId: string | undefined,
  changedMessageIds: Set<string>,
): void {
  const key = runBindingKey(roomId, runId);
  const previousMessageId = messageIdByRunKey.get(key);
  if (previousMessageId && previousMessageId !== keepMessageId) {
    const previousEntry = liveTelemetryByMessageId.get(previousMessageId);
    if (previousEntry && previousEntry.telemetry.run_id === runId) {
      liveTelemetryByMessageId.delete(previousMessageId);
      changedMessageIds.add(previousMessageId);
    }
  }
  if (!keepMessageId) {
    messageIdByRunKey.delete(key);
  }
}

function applyEntries(
  entries: readonly LiveReplyTelemetryEntry[],
  changedMessageIds: Set<string>,
): void {
  for (const incoming of entries) {
    if (!incoming.messageId || !hasRenderableReplyTelemetry(incoming.telemetry))
      continue;

    const existing = liveTelemetryByMessageId.get(incoming.messageId);
    if (
      existing &&
      existing.telemetry.run_id &&
      incoming.telemetry.run_id &&
      existing.telemetry.run_id !== incoming.telemetry.run_id
    ) {
      continue;
    }

    if (incoming.telemetry.run_id) {
      retractRunBinding(
        incoming.roomId,
        incoming.telemetry.run_id,
        incoming.messageId,
        changedMessageIds,
      );
    }

    const resolved = existing ? resolveLiveEntry(existing, incoming) : incoming;

    if (resolved.telemetry.run_id) {
      messageIdByRunKey.set(
        runBindingKey(resolved.roomId, resolved.telemetry.run_id),
        resolved.messageId,
      );
    }

    if (
      existing &&
      existing.roomId === resolved.roomId &&
      existing.eventOrdinal === resolved.eventOrdinal &&
      sameTelemetry(existing.telemetry, resolved.telemetry)
    ) {
      continue;
    }

    if (existing) {
      liveTelemetryByMessageId.delete(incoming.messageId);
    }
    liveTelemetryByMessageId.set(incoming.messageId, resolved);
    changedMessageIds.add(incoming.messageId);
  }

  while (liveTelemetryByMessageId.size > MAX_REPLY_TELEMETRY_ENTRIES) {
    const oldestKey = liveTelemetryByMessageId.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = liveTelemetryByMessageId.get(oldestKey);
    liveTelemetryByMessageId.delete(oldestKey);
    if (evicted?.telemetry.run_id) {
      const bindKey = runBindingKey(evicted.roomId, evicted.telemetry.run_id);
      if (messageIdByRunKey.get(bindKey) === oldestKey) {
        messageIdByRunKey.delete(bindKey);
      }
    }
    changedMessageIds.add(oldestKey);
  }
}

/**
 * Synchronizes all volatile telemetry bindings observed by the Room collector.
 * Retracts stale entries when a Run's final reply moves to a later message,
 * moves to another Room/Thread, or becomes an interim `continues` message.
 */
export function syncRoomReplyTelemetry(
  roomId: string,
  entries: readonly LiveReplyTelemetryEntry[],
  observedRunIds: readonly string[],
): void {
  const changedMessageIds = new Set<string>();
  const boundRunIds = new Set<string>();

  for (const entry of entries) {
    if (entry.roomId === roomId && entry.telemetry.run_id) {
      boundRunIds.add(entry.telemetry.run_id);
    }
  }

  for (const runId of observedRunIds) {
    if (!runId || boundRunIds.has(runId)) continue;
    retractRunBinding(roomId, runId, undefined, changedMessageIds);
  }

  applyEntries(entries, changedMessageIds);

  if (changedMessageIds.size > 0) {
    notifyMessageIds(changedMessageIds);
  }
}

export function upsertMessageReplyTelemetry(
  entries: readonly LiveReplyTelemetryEntry[],
): void {
  const changedMessageIds = new Set<string>();
  applyEntries(entries, changedMessageIds);
  if (changedMessageIds.size > 0) {
    notifyMessageIds(changedMessageIds);
  }
}

export function purgeMessageReplyTelemetry(roomId?: string): void {
  const changedMessageIds = new Set<string>();
  if (!roomId) {
    for (const key of liveTelemetryByMessageId.keys()) {
      changedMessageIds.add(key);
    }
    liveTelemetryByMessageId.clear();
    messageIdByRunKey.clear();
    if (changedMessageIds.size > 0) {
      notifyMessageIds(changedMessageIds);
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
  for (const key of messageIdByRunKey.keys()) {
    if (key.startsWith(roomPrefix)) {
      messageIdByRunKey.delete(key);
    }
  }
  if (changedMessageIds.size > 0) {
    notifyMessageIds(changedMessageIds);
  }
}

export function useMessageReplyTelemetry(
  messageId: string,
): TeamHubMessageReplyTelemetry | undefined {
  const subscribe = useCallback(
    (listener: () => void) => subscribeMessage(messageId, listener),
    [messageId],
  );
  const getSnapshot = useCallback(
    () => liveTelemetryByMessageId.get(messageId)?.telemetry,
    [messageId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
