import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubMessagePage,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import { useAnotherMeQuiet } from "./another-me-quiet";
import { roomMessagesQueryKey } from "./bootstrap-queries";

const BODY_LIMIT = 160;
const MAX_DISMISSED_IDS = 32;
const MAX_ANNOUNCED_IDS = 64;
const BACKFILL_FETCH_LIMIT = 12;

export const MAX_VISIBLE_ANOTHER_ME_ARRIVALS = 3;

export interface AnotherMeArrival {
  actorId: string;
  messageId: string;
  name: string;
  roomSeq?: number;
  text: string;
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
    roomSeq?: number;
  };
  /** Undefined until the first reading, which only records where to start. */
  seenId: string | null | undefined;
}

function formatArrivalBody(raw: string | undefined): string {
  const text = markdownPlainText(raw ?? "").trim();
  if (!text) return "";
  return text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text;
}

function isFiniteSeq(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function maxSeq(
  ...values: ReadonlyArray<number | undefined>
): number | undefined {
  let best: number | undefined;
  for (const value of values) {
    if (!isFiniteSeq(value)) continue;
    best = best === undefined ? value : Math.max(best, value);
  }
  return best;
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
  const text = formatArrivalBody(latest.raw);
  if (!text) return;
  return {
    actorId: agentActorId,
    messageId: latest.id,
    name: (latest.authorName ?? "").trim() || "Another Me",
    ...(isFiniteSeq(latest.roomSeq) ? { roomSeq: latest.roomSeq } : {}),
    text,
  };
}

/**
 * Matches TeamHub's room-list visibility criteria (`collaboration.sql` lines
 * 156-159): same Room and Tenant, authored by Another Me, `message_kind ===
 * "conversation"`, and no `card_context_message_id` (excluding runtime,
 * terminal, notice, or card-context internal messages).
 */
export function isEligibleAnotherMeBackfillMessage(
  message: TeamHubMessage,
  scope: {
    readonly agentActorId: string;
    readonly roomId: string;
    readonly tenantId: string;
  },
): boolean {
  return (
    Boolean(message?.id) &&
    message.room_id === scope.roomId &&
    message.tenant_id === scope.tenantId &&
    message.author?.tenant_id === scope.tenantId &&
    message.author?.id === scope.agentActorId &&
    message.message_kind === "conversation" &&
    !message.card_context_message_id &&
    isFiniteSeq(message.room_seq)
  );
}

function toBackfillArrival(
  message: TeamHubMessage,
  scope: {
    readonly agentActorId: string;
    readonly roomId: string;
    readonly tenantId: string;
  },
): AnotherMeArrival | undefined {
  if (!isEligibleAnotherMeBackfillMessage(message, scope)) return undefined;
  const text = formatArrivalBody(message.raw_message);
  if (!text) return undefined;
  return {
    actorId: scope.agentActorId,
    messageId: message.id,
    name: (message.author?.display_name ?? "").trim() || "Another Me",
    roomSeq: message.room_seq,
    text,
  };
}

function arrivalsEqual(
  left: readonly AnotherMeArrival[],
  right: readonly AnotherMeArrival[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a.messageId !== b.messageId ||
      a.actorId !== b.actorId ||
      a.name !== b.name ||
      a.text !== b.text ||
      a.roomSeq !== b.roomSeq
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Merges incoming arrivals with the active stack, deduplicating by `messageId`,
 * ordering by `roomSeq` descending when sequence numbers are present (newest
 * first), and bounding the visible stack so consecutive arrivals never overlap
 * or flood the workspace.
 */
export function mergeAnotherMeArrivalList(
  current: readonly AnotherMeArrival[],
  additions: readonly AnotherMeArrival[],
  maxVisible = MAX_VISIBLE_ANOTHER_ME_ARRIVALS,
): readonly AnotherMeArrival[] {
  if (additions.length === 0) return current;
  const cap = Math.max(1, maxVisible);
  const byId = new Map<
    string,
    { readonly item: AnotherMeArrival; readonly rank: number }
  >();
  // Existing items keep their relative order; additions receive higher rank
  // when sequence numbers are absent so newer arrivals prepend cleanly.
  let nextRank = 0;
  for (let index = current.length - 1; index >= 0; index -= 1) {
    const entry = current[index]!;
    byId.set(entry.messageId, { item: entry, rank: ++nextRank });
  }
  for (const addition of additions) {
    const existing = byId.get(addition.messageId);
    const merged: AnotherMeArrival =
      existing &&
      addition.roomSeq === undefined &&
      existing.item.roomSeq !== undefined
        ? { ...addition, roomSeq: existing.item.roomSeq }
        : addition;
    byId.set(addition.messageId, {
      item: merged,
      rank: existing ? existing.rank : ++nextRank,
    });
  }

  const ordered = Array.from(byId.values())
    .sort((left, right) => {
      const leftSeq = left.item.roomSeq;
      const rightSeq = right.item.roomSeq;
      if (isFiniteSeq(leftSeq) && isFiniteSeq(rightSeq)) {
        if (rightSeq !== leftSeq) return rightSeq - leftSeq;
      }
      return right.rank - left.rank;
    })
    .slice(0, cap)
    .map((entry) => entry.item);

  return arrivalsEqual(current, ordered) ? current : ordered;
}

/**
 * Prepends a single arrival to the active queue (newest first), deduplicating
 * by `messageId`, sorting by `roomSeq` when present, and bounding the stack.
 */
export function mergeAnotherMeArrivals(
  current: readonly AnotherMeArrival[],
  next: AnotherMeArrival | undefined,
  maxVisible = MAX_VISIBLE_ANOTHER_ME_ARRIVALS,
): readonly AnotherMeArrival[] {
  if (!next) return current;
  return mergeAnotherMeArrivalList(current, [next], maxVisible);
}

export interface ArrivalAnnouncementState {
  readonly lastAnnouncedId: string | null;
  readonly repeatToggle: boolean;
  readonly seenIds: readonly string[];
  readonly text: string;
}

const EMPTY_ARRIVAL_ANNOUNCEMENT: ArrivalAnnouncementState = {
  lastAnnouncedId: null,
  repeatToggle: false,
  seenIds: [],
  text: "",
};

/**
 * Pure transition for screen-reader polite live announcements:
 * - Announces only when a brand-new `messageId` enters as the newest arrival.
 * - Alternates an invisible trailing zero-width space when a new `messageId`
 *   carries identical text so assistive technologies still emit a new update.
 * - Never re-announces an older card when dismissing the top card shifts it
 *   into slot 0.
 */
export function nextArrivalAnnouncementState(
  prev: ArrivalAnnouncementState,
  arrivals: readonly AnotherMeArrival[],
): ArrivalAnnouncementState {
  if (arrivals.length === 0) {
    if (prev.text === "" && prev.lastAnnouncedId === null) return prev;
    return {
      ...prev,
      lastAnnouncedId: null,
      text: "",
    };
  }
  const seen = new Set(prev.seenIds);
  const newest = arrivals[0]!;
  const isFreshTop = !seen.has(newest.messageId);
  let seenChanged = false;
  const nextSeenIds = [...prev.seenIds];
  for (const item of arrivals) {
    if (!seen.has(item.messageId)) {
      seen.add(item.messageId);
      nextSeenIds.push(item.messageId);
      seenChanged = true;
    }
  }
  const boundedSeen =
    nextSeenIds.length > MAX_ANNOUNCED_IDS
      ? nextSeenIds.slice(-MAX_ANNOUNCED_IDS)
      : nextSeenIds;

  if (!isFreshTop) {
    return seenChanged ? { ...prev, seenIds: boundedSeen } : prev;
  }

  const baseText = `${newest.name}: ${newest.text}`;
  const sameAsDisplayed = prev.text === baseText;
  const repeatToggle = sameAsDisplayed ? !prev.repeatToggle : false;
  const text = repeatToggle ? `${baseText}\u200B` : baseText;
  return {
    lastAnnouncedId: newest.messageId,
    repeatToggle,
    seenIds: boundedSeen,
    text,
  };
}

/**
 * Tracks polite screen-reader announcement text keyed on newly arrived
 * `messageId`s rather than blindly mirroring `arrivals[0]`.
 */
export function useArrivalLiveAnnouncement(
  arrivals: readonly AnotherMeArrival[],
  scopeKey = "",
): string {
  const [scoped, setScoped] = useState<{
    readonly scopeKey: string;
    readonly state: ArrivalAnnouncementState;
  }>(() => ({
    scopeKey,
    state: nextArrivalAnnouncementState(EMPTY_ARRIVAL_ANNOUNCEMENT, arrivals),
  }));

  const baseState =
    scoped.scopeKey === scopeKey ? scoped.state : EMPTY_ARRIVAL_ANNOUNCEMENT;
  const nextState = nextArrivalAnnouncementState(baseState, arrivals);
  if (scoped.scopeKey !== scopeKey || nextState !== scoped.state) {
    setScoped({ scopeKey, state: nextState });
  }
  return nextState.text;
}

interface CachedRoomMessagesSnapshot {
  readonly ids: readonly string[];
  readonly maxRoomSeq: number | undefined;
  readonly messages: readonly TeamHubMessage[];
}

function readCachedRoomMessages(
  queryClient: QueryClient | undefined,
  tenantId: string | undefined,
  roomId: string | undefined,
): CachedRoomMessagesSnapshot | undefined {
  if (!queryClient || !tenantId || !roomId) return undefined;
  const cached = queryClient.getQueryData<
    InfiniteData<TeamHubMessagePage, string | undefined>
  >(roomMessagesQueryKey(tenantId, roomId));
  if (!cached || !Array.isArray(cached.pages) || cached.pages.length === 0) {
    return undefined;
  }
  const messages: TeamHubMessage[] = [];
  const ids: string[] = [];
  let maxRoomSeq: number | undefined;
  for (const page of cached.pages) {
    if (!page || typeof page !== "object") continue;
    if (isFiniteSeq(page.snapshot_room_seq)) {
      maxRoomSeq = maxSeq(maxRoomSeq, page.snapshot_room_seq);
    }
    const items = Array.isArray(page.items) ? page.items : [];
    for (const message of items) {
      if (!message || typeof message !== "object") continue;
      if (message.room_id !== roomId || message.tenant_id !== tenantId) {
        continue;
      }
      messages.push(message);
      if (message.id) ids.push(message.id);
      if (isFiniteSeq(message.room_seq)) {
        maxRoomSeq = maxSeq(maxRoomSeq, message.room_seq);
      }
    }
  }
  return { ids, maxRoomSeq, messages };
}

function filterBackfillMessages(
  messages: readonly TeamHubMessage[],
  options: {
    readonly agentActorId: string;
    readonly dismissedSet: ReadonlySet<string>;
    readonly maxRoomSeq: number;
    readonly roomId: string;
    readonly tenantId: string;
    readonly watermarkSeq: number | undefined;
  },
): readonly AnotherMeArrival[] {
  const results: AnotherMeArrival[] = [];
  for (const message of messages) {
    if (options.dismissedSet.has(message.id)) continue;
    const seq = message.room_seq;
    if (!isFiniteSeq(seq)) continue;
    if (options.watermarkSeq !== undefined && seq <= options.watermarkSeq) {
      continue;
    }
    if (seq > options.maxRoomSeq) continue;
    const arrival = toBackfillArrival(message, {
      agentActorId: options.agentActorId,
      roomId: options.roomId,
      tenantId: options.tenantId,
    });
    if (arrival) results.push(arrival);
  }
  return results;
}

interface ArrivalScopeState {
  /** Initial observed read_through_room_seq at scope mount. */
  readonly baselineReadThroughSeq: number | undefined;
  /** Initial observed room_seq when the scope mounted; history <= baselineSeq never backfills. */
  readonly baselineSeq: number | undefined;
  readonly dismissedIds: readonly string[];
  readonly queued: readonly AnotherMeArrival[];
  /** Explicit read/suppression watermark advanced on room entry, exit cache snapshot, Quiet Hold, or read_through_room_seq progress. */
  readonly readSuppressedSeq: number | undefined;
  readonly scopeKey: string;
  readonly seenId: string | null | undefined;
  /** Highest room_seq already processed/backfilled in this scope. */
  readonly trackedSeq: number | undefined;
}

function emptyScopeState(scopeKey: string): ArrivalScopeState {
  return {
    baselineReadThroughSeq: undefined,
    baselineSeq: undefined,
    dismissedIds: [],
    queued: [],
    readSuppressedSeq: undefined,
    scopeKey,
    seenId: undefined,
    trackedSeq: undefined,
  };
}

function appendDismissedIds(
  existing: readonly string[],
  ids: readonly (string | null | undefined)[],
): readonly string[] {
  const valid = ids.filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  if (valid.length === 0) return existing;
  const seen = new Set(existing);
  const merged = [...existing];
  let changed = false;
  for (const id of valid) {
    if (!seen.has(id)) {
      seen.add(id);
      merged.push(id);
      changed = true;
    }
  }
  if (!changed) return existing;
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
  client,
  queryClient,
  rooms,
  tenantId,
}: {
  accountId?: string;
  activeRoomId?: string;
  agentActorId?: string;
  anotherMeRoomId?: string;
  client?: Pick<TeamHubClient, "api">;
  queryClient?: QueryClient;
  rooms: readonly TeamHubRoomListItem[] | undefined;
  tenantId?: string;
}) {
  const quiet = useAnotherMeQuiet(accountId);
  const room = anotherMeRoomId
    ? rooms?.find((item) => item.id === anotherMeRoomId)
    : undefined;
  const resolvedTenantId = tenantId ?? room?.tenant_id;
  // Strictly scope state to (tenantId, accountId, anotherMeRoomId) with zero
  // cross-tenant or suffix matching.
  const scopeKey = `${resolvedTenantId ?? ""}\0${accountId ?? ""}\0${anotherMeRoomId ?? ""}`;

  const [state, setState] = useState<ArrivalScopeState>(() =>
    emptyScopeState(scopeKey),
  );
  const scoped =
    state.scopeKey === scopeKey ? state : emptyScopeState(scopeKey);

  const latest = room?.latest_message;
  const latestId = latest?.id ?? null;
  const latestMessageRoomSeq = isFiniteSeq(latest?.room_seq)
    ? latest.room_seq
    : undefined;
  const roomLatestSeq = isFiniteSeq(room?.latest_room_seq)
    ? room.latest_room_seq
    : undefined;
  const effectiveRoomSeq = maxSeq(roomLatestSeq, latestMessageRoomSeq);
  const readThroughSeq = isFiniteSeq(room?.read_through_room_seq)
    ? room.read_through_room_seq
    : undefined;
  const unreadCount = room?.unread_message_count;

  const here = Boolean(anotherMeRoomId && activeRoomId === anotherMeRoomId);
  const held = quiet.until !== undefined;
  const hasRooms = Boolean(rooms);

  const scopeRef = useRef({
    held,
    here,
    readThroughSeq,
    scopeKey,
  });

  useEffect(() => {
    scopeRef.current = {
      held,
      here,
      readThroughSeq,
      scopeKey,
    };
  }, [held, here, readThroughSeq, scopeKey]);

  const backfillAbortRef = useRef<AbortController | null>(null);
  const backfillGenRef = useRef(0);
  const lastBackfillRef = useRef<{
    readonly scopeKey: string;
    readonly seq: number;
  } | null>(null);

  const cancelBackfill = useCallback(() => {
    backfillGenRef.current += 1;
    if (backfillAbortRef.current) {
      backfillAbortRef.current.abort();
      backfillAbortRef.current = null;
    }
  }, []);

  const dismissedSet = useMemo(
    () => new Set(scoped.dismissedIds),
    [scoped.dismissedIds],
  );

  const advancedReadThroughSeq =
    readThroughSeq !== undefined &&
    (scoped.baselineReadThroughSeq === undefined ||
      readThroughSeq > scoped.baselineReadThroughSeq) &&
    scoped.seenId !== undefined
      ? readThroughSeq
      : undefined;

  const effectiveReadSuppressedSeq = maxSeq(
    scoped.readSuppressedSeq,
    advancedReadThroughSeq,
  );
  const effectiveBackfillWatermarkSeq = maxSeq(
    scoped.baselineSeq,
    effectiveReadSuppressedSeq,
  );

  const latestSuppressedByWatermark =
    latestMessageRoomSeq !== undefined &&
    ((effectiveReadSuppressedSeq !== undefined &&
      latestMessageRoomSeq <= effectiveReadSuppressedSeq) ||
      (scoped.baselineSeq !== undefined &&
        latestMessageRoomSeq < scoped.baselineSeq));

  const candidate = anotherMeArrival({
    agentActorId,
    dismissedId:
      latest && (dismissedSet.has(latest.id) || latestSuppressedByWatermark)
        ? latest.id
        : undefined,
    held,
    here,
    latest: latest
      ? {
          authorId: latest.author?.id ?? "",
          authorName: latest.author?.display_name ?? "",
          id: latest.id,
          raw: latest.raw_message ?? "",
          roomSeq: latestMessageRoomSeq,
        }
      : undefined,
    seenId: scoped.seenId,
  });

  const candidateActorId = candidate?.actorId;
  const candidateMessageId = candidate?.messageId;
  const candidateName = candidate?.name;
  const candidateRoomSeq = candidate?.roomSeq;
  const candidateText = candidate?.text;

  // When leaving Another Me's room before the 60ms room-list refresh flushes,
  // capture the latest room timeline cache watermark synchronously on exit so
  // messages already viewed in the room never replay after navigation.
  useEffect(() => {
    if (!here || !anotherMeRoomId || !resolvedTenantId) return undefined;
    return () => {
      const snapshot = readCachedRoomMessages(
        queryClient,
        resolvedTenantId,
        anotherMeRoomId,
      );
      if (!snapshot) return;
      const tailIds = snapshot.ids.slice(-MAX_DISMISSED_IDS);
      setState((previous) => {
        if (previous.scopeKey !== scopeKey) return previous;
        const nextReadSuppressed = maxSeq(
          previous.readSuppressedSeq,
          snapshot.maxRoomSeq,
        );
        const nextTracked = maxSeq(previous.trackedSeq, nextReadSuppressed);
        const nextDismissed = appendDismissedIds(
          previous.dismissedIds,
          tailIds,
        );
        if (
          nextReadSuppressed === previous.readSuppressedSeq &&
          nextTracked === previous.trackedSeq &&
          nextDismissed === previous.dismissedIds &&
          previous.queued.length === 0
        ) {
          return previous;
        }
        return {
          ...previous,
          dismissedIds: nextDismissed,
          queued: [],
          readSuppressedSeq: nextReadSuppressed,
          trackedSeq: nextTracked,
        };
      });
    };
  }, [anotherMeRoomId, here, queryClient, resolvedTenantId, scopeKey]);

  // Abort any in-flight backfill on scope change or unmount.
  useEffect(() => {
    return () => {
      cancelBackfill();
    };
  }, [cancelBackfill, scopeKey]);

  // Core watermark, direct arrival, and bounded off-room seq-jump backfill.
  useEffect(() => {
    if (!hasRooms || !anotherMeRoomId) return;

    if (here || held) {
      cancelBackfill();
      const cacheSnapshot = here
        ? readCachedRoomMessages(queryClient, resolvedTenantId, anotherMeRoomId)
        : undefined;
      const cacheTailIds = cacheSnapshot
        ? cacheSnapshot.ids.slice(-MAX_DISMISSED_IDS)
        : [];
      setState((previous) => {
        const current =
          previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
        const queuedMaxSeq = maxSeq(
          ...current.queued.map((item) => item.roomSeq),
        );
        const nextReadSuppressed = maxSeq(
          current.readSuppressedSeq,
          effectiveRoomSeq,
          readThroughSeq,
          cacheSnapshot?.maxRoomSeq,
          queuedMaxSeq,
        );
        const nextBaseline = maxSeq(current.baselineSeq, nextReadSuppressed);
        const nextTracked = maxSeq(current.trackedSeq, nextReadSuppressed);
        const nextDismissed = appendDismissedIds(current.dismissedIds, [
          latestId,
          ...current.queued.map((item) => item.messageId),
          ...cacheTailIds,
        ]);
        if (
          current.seenId === latestId &&
          current.baselineSeq === nextBaseline &&
          current.readSuppressedSeq === nextReadSuppressed &&
          current.trackedSeq === nextTracked &&
          current.queued.length === 0 &&
          nextDismissed === current.dismissedIds
        ) {
          return previous === current ? previous : current;
        }
        return {
          ...current,
          baselineSeq: nextBaseline,
          dismissedIds: nextDismissed,
          queued: [],
          readSuppressedSeq: nextReadSuppressed,
          seenId: latestId,
          trackedSeq: nextTracked,
        };
      });
      return;
    }

    // First reading establishes baseline watermark without replaying history.
    if (scoped.seenId === undefined) {
      setState((previous) => {
        const current =
          previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
        if (current.seenId !== undefined) return previous;
        const baselineSeq = maxSeq(effectiveRoomSeq, readThroughSeq);
        return {
          ...current,
          baselineReadThroughSeq: readThroughSeq,
          baselineSeq,
          seenId: latestId,
          trackedSeq: baselineSeq,
        };
      });
      return;
    }

    const prevTrackedSeq = maxSeq(
      scoped.trackedSeq,
      effectiveBackfillWatermarkSeq,
    );
    const hasSeqJump =
      effectiveRoomSeq !== undefined &&
      prevTrackedSeq !== undefined &&
      effectiveRoomSeq > prevTrackedSeq + 1;

    // Check whether existing query cache already covers a multi-message jump.
    const cacheSnapshot =
      hasSeqJump && agentActorId && resolvedTenantId
        ? readCachedRoomMessages(queryClient, resolvedTenantId, anotherMeRoomId)
        : undefined;
    const cacheCoversJump =
      Boolean(cacheSnapshot) &&
      effectiveRoomSeq !== undefined &&
      cacheSnapshot!.maxRoomSeq !== undefined &&
      cacheSnapshot!.maxRoomSeq >= effectiveRoomSeq;

    const cachedBackfill =
      cacheCoversJump &&
      agentActorId &&
      resolvedTenantId &&
      effectiveRoomSeq !== undefined
        ? filterBackfillMessages(cacheSnapshot!.messages, {
            agentActorId,
            dismissedSet,
            maxRoomSeq: effectiveRoomSeq,
            roomId: anotherMeRoomId,
            tenantId: resolvedTenantId,
            watermarkSeq: effectiveBackfillWatermarkSeq,
          })
        : [];

    setState((previous) => {
      const current =
        previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
      const nextReadSuppressed = maxSeq(
        current.readSuppressedSeq,
        readThroughSeq !== undefined &&
          (current.baselineReadThroughSeq === undefined ||
            readThroughSeq > current.baselineReadThroughSeq)
          ? readThroughSeq
          : undefined,
      );
      // Drop queued items that have since been read through on another surface.
      let nextQueued =
        nextReadSuppressed !== undefined
          ? current.queued.filter(
              (item) =>
                item.roomSeq === undefined || item.roomSeq > nextReadSuppressed,
            )
          : current.queued;
      if (cachedBackfill.length > 0) {
        nextQueued = mergeAnotherMeArrivalList(nextQueued, cachedBackfill);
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
          ...(candidateRoomSeq !== undefined
            ? { roomSeq: candidateRoomSeq }
            : {}),
          text: candidateText,
        });
      }
      const nextTracked = maxSeq(
        current.trackedSeq,
        nextReadSuppressed,
        effectiveRoomSeq,
      );
      if (
        nextQueued === current.queued &&
        nextReadSuppressed === current.readSuppressedSeq &&
        nextTracked === current.trackedSeq
      ) {
        return previous === current ? previous : current;
      }
      return {
        ...current,
        queued: nextQueued,
        readSuppressedSeq: nextReadSuppressed,
        trackedSeq: nextTracked,
      };
    });

    // Bounded off-room backfill for multi-message bursts coalesced into a
    // single `resource.invalidated` room hint. Uses the existing authorized
    // TeamHub read endpoint (with transparent network/airgap controls), zero
    // polling, and hard-capped limit.
    const skipForZeroUnread =
      unreadCount === 0 && latest?.author?.id !== agentActorId;
    const alreadyRequested =
      lastBackfillRef.current?.scopeKey === scopeKey &&
      effectiveRoomSeq !== undefined &&
      lastBackfillRef.current.seq >= effectiveRoomSeq;

    if (
      !hasSeqJump ||
      cacheCoversJump ||
      skipForZeroUnread ||
      alreadyRequested ||
      !agentActorId ||
      !resolvedTenantId ||
      !client?.api?.GET ||
      effectiveRoomSeq === undefined ||
      prevTrackedSeq === undefined
    ) {
      return;
    }

    lastBackfillRef.current = { scopeKey, seq: effectiveRoomSeq };
    cancelBackfill();
    const controller = new AbortController();
    backfillAbortRef.current = controller;
    const requestGen = backfillGenRef.current;
    const seqGap = effectiveRoomSeq - prevTrackedSeq;
    const limit = Math.min(
      BACKFILL_FETCH_LIMIT,
      Math.max(MAX_VISIBLE_ANOTHER_ME_ARRIVALS * 2, seqGap + 2),
    );
    const targetSeq = effectiveRoomSeq;
    const targetTenantId = resolvedTenantId;
    const targetRoomId = anotherMeRoomId;
    const targetAgentActorId = agentActorId;

    void teamHubData(
      client.api.GET("/v0/rooms/{roomId}/messages", {
        params: {
          path: { roomId: targetRoomId },
          query: { limit },
        },
        signal: controller.signal,
      }),
    )
      .then((page) => {
        if (
          controller.signal.aborted ||
          backfillGenRef.current !== requestGen ||
          scopeRef.current.scopeKey !== scopeKey ||
          scopeRef.current.here ||
          scopeRef.current.held
        ) {
          return;
        }
        const rawItems = Array.isArray(page?.items) ? page.items : [];
        if (rawItems.length === 0) return;
        setState((previous) => {
          if (
            previous.scopeKey !== scopeKey ||
            scopeRef.current.here ||
            scopeRef.current.held
          ) {
            return previous;
          }
          const currentWatermark = maxSeq(
            previous.baselineSeq,
            previous.readSuppressedSeq,
            scopeRef.current.readThroughSeq,
          );
          const currentDismissed = new Set(previous.dismissedIds);
          const eligible = filterBackfillMessages(rawItems, {
            agentActorId: targetAgentActorId,
            dismissedSet: currentDismissed,
            maxRoomSeq: targetSeq,
            roomId: targetRoomId,
            tenantId: targetTenantId,
            watermarkSeq: currentWatermark,
          });
          if (eligible.length === 0) return previous;
          const nextQueued = mergeAnotherMeArrivalList(
            previous.queued,
            eligible,
          );
          if (nextQueued === previous.queued) return previous;
          return {
            ...previous,
            queued: nextQueued,
          };
        });
      })
      .catch(() => {
        // Offline, airgap-blocked, aborted, or unauthorized reads fail safely
        // back to whatever `latest_message` already displayed with no retry loop.
      })
      .finally(() => {
        if (backfillAbortRef.current === controller) {
          backfillAbortRef.current = null;
        }
      });
  }, [
    agentActorId,
    anotherMeRoomId,
    cancelBackfill,
    candidateActorId,
    candidateMessageId,
    candidateName,
    candidateRoomSeq,
    candidateText,
    client,
    dismissedSet,
    effectiveBackfillWatermarkSeq,
    effectiveRoomSeq,
    hasRooms,
    held,
    here,
    latest?.author?.id,
    latestId,
    queryClient,
    readThroughSeq,
    resolvedTenantId,
    scopeKey,
    scoped.seenId,
    scoped.trackedSeq,
    unreadCount,
  ]);

  const arrivals = useMemo<readonly AnotherMeArrival[]>(() => {
    if (held || here) return [];
    const visibleQueued = scoped.queued.filter(
      (item) =>
        !dismissedSet.has(item.messageId) &&
        (effectiveReadSuppressedSeq === undefined ||
          item.roomSeq === undefined ||
          item.roomSeq > effectiveReadSuppressedSeq),
    );
    return mergeAnotherMeArrivals(visibleQueued, candidate);
  }, [
    candidate,
    dismissedSet,
    effectiveReadSuppressedSeq,
    held,
    here,
    scoped.queued,
  ]);

  const arrival = arrivals[0];
  const announcement = useArrivalLiveAnnouncement(arrivals, scopeKey);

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
    const ids = arrivals.map((item) => item.messageId);
    if (ids.length === 0) return;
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
    announcement,
    arrival,
    arrivals,
    dismiss,
    dismissAll,
  };
}
