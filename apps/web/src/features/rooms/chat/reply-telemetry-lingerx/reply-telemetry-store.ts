import { useSyncExternalStore } from "react";

import type { TeamHubMessageReplyTelemetry } from "@/features/teamhub/teamhub-types";

const MAX_REPLY_TELEMETRY_ENTRIES = 256;

export interface LiveReplyTelemetryEntry {
  readonly messageId: string;
  readonly roomId: string;
  readonly telemetry: TeamHubMessageReplyTelemetry;
}

const liveTelemetryByMessageId = new Map<string, LiveReplyTelemetryEntry>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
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
 * Reconciles persisted `message.reply_telemetry` with the real-time volatile
 * snapshot so `message.created` arriving before `usage.updated(final: true)`
 * transitions smoothly without losing metrics or reverting to partial state.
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

  if (live.final && !persisted.final) {
    return { ...persisted, ...live };
  }
  if (persisted.final && !live.final) {
    return { ...live, ...persisted };
  }
  const liveSteps = live.step_count ?? 0;
  const persistedSteps = persisted.step_count ?? 0;
  const liveTokens = live.total_tokens ?? 0;
  const persistedTokens = persisted.total_tokens ?? 0;
  if (
    liveSteps > persistedSteps ||
    (liveSteps === persistedSteps && liveTokens >= persistedTokens)
  ) {
    return { ...persisted, ...live };
  }
  return { ...live, ...persisted };
}

export function upsertMessageReplyTelemetry(
  entries: readonly LiveReplyTelemetryEntry[],
): void {
  let changed = false;
  for (const incoming of entries) {
    if (!incoming.messageId || !hasRenderableReplyTelemetry(incoming.telemetry))
      continue;
    const existing = liveTelemetryByMessageId.get(incoming.messageId);
    const mergedTelemetry = existing
      ? (mergeReplyTelemetry(existing.telemetry, incoming.telemetry) ??
        incoming.telemetry)
      : incoming.telemetry;
    if (
      existing &&
      existing.roomId === incoming.roomId &&
      sameTelemetry(existing.telemetry, mergedTelemetry)
    ) {
      continue;
    }
    if (existing) {
      liveTelemetryByMessageId.delete(incoming.messageId);
    }
    liveTelemetryByMessageId.set(incoming.messageId, {
      messageId: incoming.messageId,
      roomId: incoming.roomId,
      telemetry: mergedTelemetry,
    });
    changed = true;
  }

  while (liveTelemetryByMessageId.size > MAX_REPLY_TELEMETRY_ENTRIES) {
    const oldestKey = liveTelemetryByMessageId.keys().next().value;
    if (oldestKey === undefined) break;
    liveTelemetryByMessageId.delete(oldestKey);
    changed = true;
  }

  if (changed) notify();
}

export function purgeMessageReplyTelemetry(roomId?: string): void {
  if (!roomId) {
    if (liveTelemetryByMessageId.size === 0) return;
    liveTelemetryByMessageId.clear();
    notify();
    return;
  }
  let removed = false;
  for (const [key, entry] of liveTelemetryByMessageId.entries()) {
    if (entry.roomId === roomId) {
      liveTelemetryByMessageId.delete(key);
      removed = true;
    }
  }
  if (removed) notify();
}

export function useMessageReplyTelemetry(
  messageId: string,
): TeamHubMessageReplyTelemetry | undefined {
  return useSyncExternalStore(
    subscribe,
    () => liveTelemetryByMessageId.get(messageId)?.telemetry,
    () => undefined,
  );
}
