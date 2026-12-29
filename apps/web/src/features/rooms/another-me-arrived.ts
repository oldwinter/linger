import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";

import type { TeamHubEventSignal } from "@/features/teamhub/event-transport";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { registerAccountPreferenceCleaner } from "@/lib/local-preference-keys";

import { useAnotherMeQuiet } from "./another-me-quiet";

const BODY_LIMIT = 160;
const MAX_DISMISSED_IDS = 32;
const MAX_BUFFERED_ROOM_MESSAGES = 12;

export const MAX_VISIBLE_ANOTHER_ME_ARRIVALS = 3;

export interface AnotherMeArrival {
  actorId: string;
  messageId: string;
  name: string;
  text: string;
}

export interface BatchedRoomCreatedMessage {
  readonly authorId: string;
  readonly authorName: string;
  readonly id: string;
  readonly raw: string;
  readonly roomId: string;
  readonly seq: number;
  readonly tenantId: string;
}

const batchedRoomMessages = new Map<string, BatchedRoomCreatedMessage[]>();
const batchedRoomListeners = new Set<() => void>();
let batchedMessageSeq = 0;

function batchedRoomKey(tenantId: string, roomId: string): string {
  return `${tenantId}:${roomId}`;
}

function notifyBatchedRoomListeners(): void {
  for (const listener of batchedRoomListeners) {
    listener();
  }
}

/**
 * Records `message.created` payloads already delivered in a TeamHub event batch
 * so rapid multi-message bursts within the 60ms coalescing window do not lose
 * intermediate arrivals when the Room list refresh returns only `latest_message`.
 * Does not issue any network requests or alter global query invalidation.
 */
export function recordBatchedRoomCreatedMessages(
  signals: readonly TeamHubEventSignal[],
): void {
  let changed = false;
  for (const signal of signals) {
    if (
      signal.type !== "room.event" ||
      signal.event.event_type !== "message.created" ||
      signal.event.payload.kind !== "message.created"
    ) {
      continue;
    }
    const message = signal.event.payload.message;
    if (!message?.id || !signal.event.room_id || !signal.event.tenant_id) {
      continue;
    }
    const key = batchedRoomKey(signal.event.tenant_id, signal.event.room_id);
    const existing = batchedRoomMessages.get(key) ?? [];
    batchedMessageSeq += 1;
    const entry: BatchedRoomCreatedMessage = {
      authorId: message.author?.id ?? "",
      authorName: message.author?.display_name ?? "",
      id: message.id,
      raw: message.raw_message ?? "",
      roomId: signal.event.room_id,
      seq: batchedMessageSeq,
      tenantId: signal.event.tenant_id,
    };
    const deduped = existing.filter((item) => item.id !== entry.id);
    deduped.push(entry);
    batchedRoomMessages.set(
      key,
      deduped.length > MAX_BUFFERED_ROOM_MESSAGES
        ? deduped.slice(-MAX_BUFFERED_ROOM_MESSAGES)
        : deduped,
    );
    changed = true;
  }
  if (changed) {
    notifyBatchedRoomListeners();
  }
}

export function clearBatchedRoomCreatedMessages(): void {
  if (batchedRoomMessages.size === 0) return;
  batchedRoomMessages.clear();
  notifyBatchedRoomListeners();
}

function subscribeBatchedRoomCreatedMessages(listener: () => void): () => void {
  batchedRoomListeners.add(listener);
  return () => {
    batchedRoomListeners.delete(listener);
  };
}

function readBatchedRoomCreatedMessages(
  tenantId: string | undefined,
  roomId: string | undefined,
): readonly BatchedRoomCreatedMessage[] {
  if (!roomId) return EMPTY_BATCHED_MESSAGES;
  if (tenantId) {
    return (
      batchedRoomMessages.get(batchedRoomKey(tenantId, roomId)) ??
      EMPTY_BATCHED_MESSAGES
    );
  }
  // Fallback when a caller omits tenantId: match the first roomId suffix.
  const suffix = `:${roomId}`;
  for (const [key, list] of batchedRoomMessages.entries()) {
    if (key.endsWith(suffix)) return list;
  }
  return EMPTY_BATCHED_MESSAGES;
}

const EMPTY_BATCHED_MESSAGES: readonly BatchedRoomCreatedMessage[] = [];

registerAccountPreferenceCleaner(() => {
  clearBatchedRoomCreatedMessages();
});

if (import.meta.env.MODE === "test") {
  (globalThis as { [key: symbol]: Set<() => void> | undefined })[
    Symbol.for("linger.test.resetRegistry")
  ]?.add(() => {
    batchedRoomMessages.clear();
    batchedMessageSeq = 0;
  });
}

export interface AnotherMeArrivalInput {
  agentActorId?: string;
  dismissedId?: string;
  /** Quiet hours or a pause already holds Another Me's notices. */
  held: boolean;
  /** The person is already in Another Me's chat. */
  here: boolean;
  latest?: {
    authorId: string;
    authorName: string;
    id: string;
    raw: string;
  };
  /** Undefined until the first reading, which only records where to start. */
  seenId: string | null | undefined;
}

/**
 * Another Me's new words, when the person is somewhere else in the app.
 * The first reading only marks the latest message, so opening the app never
 * replays an old one.
 */
export function anotherMeArrival(
  input: AnotherMeArrivalInput,
): AnotherMeArrival | undefined {
  const { agentActorId, latest } = input;
  if (
    input.seenId === undefined ||
    input.held ||
    input.here ||
    !agentActorId ||
    !latest ||
    latest.authorId !== agentActorId
  ) {
    return;
  }
  if (latest.id === input.seenId || latest.id === input.dismissedId) return;
  const text = markdownPlainText(latest.raw ?? "").trim();
  if (!text) return;
  return {
    actorId: agentActorId,
    messageId: latest.id,
    name: (latest.authorName ?? "").trim() || "Another Me",
    text: text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text,
  };
}

/**
 * Prepends a new arrival to the active queue (newest first), deduplicating by
 * `messageId` and bounding the stack so consecutive arrivals never overlap or
 * flood the workspace.
 */
export function mergeAnotherMeArrivals(
  current: readonly AnotherMeArrival[],
  next: AnotherMeArrival | undefined,
  maxVisible = MAX_VISIBLE_ANOTHER_ME_ARRIVALS,
): readonly AnotherMeArrival[] {
  if (!next) return current;
  const existingIndex = current.findIndex(
    (item) => item.messageId === next.messageId,
  );
  if (existingIndex !== -1) {
    const existing = current[existingIndex]!;
    if (
      existing.actorId === next.actorId &&
      existing.name === next.name &&
      existing.text === next.text
    ) {
      return current;
    }
    const updated = [...current];
    updated[existingIndex] = next;
    return updated;
  }
  return [next, ...current].slice(0, Math.max(1, maxVisible));
}

interface ArrivalScopeState {
  readonly consumedBatchSeq: number;
  readonly dismissedIds: readonly string[];
  readonly queued: readonly AnotherMeArrival[];
  readonly scopeKey: string;
  readonly seenId: string | null | undefined;
}

function emptyScopeState(scopeKey: string): ArrivalScopeState {
  return {
    consumedBatchSeq: 0,
    dismissedIds: [],
    queued: [],
    scopeKey,
    seenId: undefined,
  };
}

function latestBatchSeqOf(
  entries: readonly BatchedRoomCreatedMessage[],
): number {
  return entries.length > 0 ? entries[entries.length - 1]!.seq : 0;
}

function mergeArrivalList(
  current: readonly AnotherMeArrival[],
  additions: readonly AnotherMeArrival[],
  maxVisible = MAX_VISIBLE_ANOTHER_ME_ARRIVALS,
): readonly AnotherMeArrival[] {
  let next = current;
  for (const addition of additions) {
    next = mergeAnotherMeArrivals(next, addition, maxVisible);
  }
  return next;
}

function appendDismissedIds(
  existing: readonly string[],
  ids: readonly string[],
): readonly string[] {
  if (ids.length === 0) return existing;
  const merged = [...existing];
  for (const id of ids) {
    if (!merged.includes(id)) merged.push(id);
  }
  return merged.length > MAX_DISMISSED_IDS
    ? merged.slice(-MAX_DISMISSED_IDS)
    : merged;
}

/** Watches Another Me's chat and surfaces new messages away from that room. */
export function useAnotherMeArrival({
  accountId,
  activeRoomId,
  agentActorId,
  anotherMeRoomId,
  rooms,
  tenantId,
}: {
  accountId?: string;
  activeRoomId?: string;
  agentActorId?: string;
  anotherMeRoomId?: string;
  rooms: readonly TeamHubRoomListItem[] | undefined;
  tenantId?: string;
}) {
  const quiet = useAnotherMeQuiet(accountId);
  const scopeKey = `${accountId ?? ""}:${anotherMeRoomId ?? ""}`;
  const [state, setState] = useState<ArrivalScopeState>(() =>
    emptyScopeState(scopeKey),
  );
  const scoped =
    state.scopeKey === scopeKey ? state : emptyScopeState(scopeKey);
  const room = anotherMeRoomId
    ? rooms?.find((item) => item.id === anotherMeRoomId)
    : undefined;
  const resolvedTenantId = tenantId ?? room?.tenant_id;
  const latest = room?.latest_message;
  const latestId = latest?.id ?? null;
  const here = Boolean(anotherMeRoomId && activeRoomId === anotherMeRoomId);
  const held = quiet.until !== undefined;
  const hasRooms = Boolean(rooms);

  const batchedMessages = useSyncExternalStore(
    subscribeBatchedRoomCreatedMessages,
    () => readBatchedRoomCreatedMessages(resolvedTenantId, anotherMeRoomId),
    () => EMPTY_BATCHED_MESSAGES,
  );
  const latestBatchSeq = latestBatchSeqOf(batchedMessages);

  const dismissedSet = useMemo(
    () => new Set(scoped.dismissedIds),
    [scoped.dismissedIds],
  );

  const batchedCandidates = useMemo<readonly AnotherMeArrival[]>(() => {
    if (scoped.seenId === undefined || held || here || !agentActorId) {
      return [];
    }
    const items: AnotherMeArrival[] = [];
    for (const entry of batchedMessages) {
      if (entry.seq <= scoped.consumedBatchSeq) continue;
      const arrived = anotherMeArrival({
        agentActorId,
        dismissedId: dismissedSet.has(entry.id) ? entry.id : undefined,
        held,
        here,
        latest: {
          authorId: entry.authorId,
          authorName: entry.authorName,
          id: entry.id,
          raw: entry.raw,
        },
        seenId: scoped.seenId,
      });
      if (arrived) items.push(arrived);
    }
    return items;
  }, [
    agentActorId,
    batchedMessages,
    dismissedSet,
    held,
    here,
    scoped.consumedBatchSeq,
    scoped.seenId,
  ]);

  const candidate = anotherMeArrival({
    agentActorId,
    dismissedId: latest && dismissedSet.has(latest.id) ? latest.id : undefined,
    held,
    here,
    latest: latest
      ? {
          authorId: latest.author?.id ?? "",
          authorName: latest.author?.display_name ?? "",
          id: latest.id,
          raw: latest.raw_message ?? "",
        }
      : undefined,
    seenId: scoped.seenId,
  });

  const candidateActorId = candidate?.actorId;
  const candidateMessageId = candidate?.messageId;
  const candidateName = candidate?.name;
  const candidateText = candidate?.text;

  useEffect(() => {
    if (!hasRooms || !anotherMeRoomId) return;
    setState((previous) => {
      const current =
        previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
      if (current.seenId === undefined) {
        return {
          ...current,
          consumedBatchSeq: latestBatchSeq,
          seenId: latestId,
        };
      }
      if (here) {
        const seenBatchIds =
          latestBatchSeq > current.consumedBatchSeq
            ? batchedMessages
                .filter((entry) => entry.seq > current.consumedBatchSeq)
                .map((entry) => entry.id)
            : [];
        const nextDismissedIds = appendDismissedIds(
          current.dismissedIds,
          seenBatchIds,
        );
        if (
          current.seenId === latestId &&
          current.queued.length === 0 &&
          current.consumedBatchSeq === latestBatchSeq &&
          nextDismissedIds === current.dismissedIds
        ) {
          return previous === current ? previous : current;
        }
        return {
          ...current,
          consumedBatchSeq: latestBatchSeq,
          dismissedIds: nextDismissedIds,
          queued: [],
          seenId: latestId,
        };
      }
      if (held) {
        if (current.consumedBatchSeq === latestBatchSeq) {
          return previous === current ? previous : current;
        }
        return {
          ...current,
          consumedBatchSeq: latestBatchSeq,
        };
      }

      let nextQueued = current.queued;
      if (batchedCandidates.length > 0) {
        nextQueued = mergeArrivalList(nextQueued, batchedCandidates);
      }
      if (
        candidateMessageId &&
        candidateActorId &&
        candidateName &&
        candidateText
      ) {
        nextQueued = mergeAnotherMeArrivals(nextQueued, {
          actorId: candidateActorId,
          messageId: candidateMessageId,
          name: candidateName,
          text: candidateText,
        });
      }
      const seqChanged = latestBatchSeq > current.consumedBatchSeq;
      if (nextQueued === current.queued && !seqChanged) {
        return previous === current ? previous : current;
      }
      return {
        ...current,
        consumedBatchSeq: Math.max(current.consumedBatchSeq, latestBatchSeq),
        queued: nextQueued,
      };
    });
  }, [
    anotherMeRoomId,
    batchedCandidates,
    batchedMessages,
    candidateActorId,
    candidateMessageId,
    candidateName,
    candidateText,
    hasRooms,
    held,
    here,
    latestBatchSeq,
    latestId,
    scopeKey,
  ]);

  const arrivals = useMemo<readonly AnotherMeArrival[]>(() => {
    if (held || here) return [];
    const visibleQueued = scoped.queued.filter(
      (item) => !dismissedSet.has(item.messageId),
    );
    const withBatched = mergeArrivalList(visibleQueued, batchedCandidates);
    return mergeAnotherMeArrivals(withBatched, candidate);
  }, [batchedCandidates, candidate, dismissedSet, held, here, scoped.queued]);

  const arrival = arrivals[0];

  const dismiss = useCallback(
    (messageId?: string) => {
      const targetId = messageId ?? arrival?.messageId;
      if (!targetId) return;
      setState((previous) => {
        const current =
          previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
        return {
          ...current,
          dismissedIds: appendDismissedIds(current.dismissedIds, [targetId]),
          queued: current.queued.filter((item) => item.messageId !== targetId),
        };
      });
    },
    [arrival?.messageId, scopeKey],
  );

  const dismissAll = useCallback(() => {
    if (arrivals.length === 0) return;
    const ids = arrivals.map((item) => item.messageId);
    setState((previous) => {
      const current =
        previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
      return {
        ...current,
        dismissedIds: appendDismissedIds(current.dismissedIds, ids),
        queued: [],
      };
    });
  }, [arrivals, scopeKey]);

  return {
    arrival,
    arrivals,
    dismiss,
    dismissAll,
  };
}
