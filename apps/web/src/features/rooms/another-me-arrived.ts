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
const MAX_UNSEQUENCED_CACHE_IDS = 8;
const MAX_ANNOUNCED_IDS = 64;
const BACKFILL_FETCH_LIMIT = 12;
const QUIET_HOLD_CLOCK_SKEW_MS = 60_000;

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

interface QuietHoldWindow {
  readonly endedAtMs: number;
  readonly startedAtMs: number;
}

function formatArrivalBody(raw: string | undefined): string {
  const text = markdownPlainText(raw ?? "").trim();
  if (!text) return "";
  return text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text;
}

function isFiniteSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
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

function isCreatedDuringQuietHold(
  createdAt: string | undefined,
  window: QuietHoldWindow | null,
): boolean {
  if (!window || typeof createdAt !== "string" || !createdAt) return false;
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) return false;
  return (
    createdMs >= window.startedAtMs - QUIET_HOLD_CLOCK_SKEW_MS &&
    createdMs <= window.endedAtMs
  );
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
    Boolean(message) &&
    typeof message === "object" &&
    typeof message.id === "string" &&
    message.id.length > 0 &&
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
  /** Only `pages[0].snapshot_room_seq` when `pageParams[0]` is the unpaginated head page. */
  readonly headPageSnapshotSeq: number | undefined;
  readonly maxMessageRoomSeq: number | undefined;
  readonly messageIds: ReadonlySet<string>;
  readonly messages: readonly TeamHubMessage[];
  /** Bounded fallback IDs ONLY for head-page messages lacking a finite `room_seq`. */
  readonly unsequencedHeadIds: readonly string[];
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

  // Older cursor pages carry the Room's global `snapshot_room_seq` at the time
  // of pagination, NOT proof that page 0 contains messages up to that seq.
  const firstPage = cached.pages[0];
  const isUnpaginatedHead =
    !Array.isArray(cached.pageParams) || cached.pageParams[0] === undefined;
  const headPageSnapshotSeq =
    isUnpaginatedHead &&
    firstPage &&
    typeof firstPage === "object" &&
    isFiniteSeq(firstPage.snapshot_room_seq)
      ? firstPage.snapshot_room_seq
      : undefined;

  const messages: TeamHubMessage[] = [];
  const messageIds = new Set<string>();
  const unsequencedHeadIds: string[] = [];
  let maxMessageRoomSeq: number | undefined;

  for (let pageIndex = 0; pageIndex < cached.pages.length; pageIndex += 1) {
    const page = cached.pages[pageIndex];
    if (!page || typeof page !== "object") continue;
    const items = Array.isArray(page.items) ? page.items : [];
    for (const message of items) {
      if (!message || typeof message !== "object") continue;
      if (message.room_id !== roomId || message.tenant_id !== tenantId) {
        continue;
      }
      messages.push(message);
      if (typeof message.id === "string" && message.id.length > 0) {
        messageIds.add(message.id);
      }
      if (isFiniteSeq(message.room_seq)) {
        maxMessageRoomSeq = maxSeq(maxMessageRoomSeq, message.room_seq);
      } else if (
        pageIndex === 0 &&
        typeof message.id === "string" &&
        message.id.length > 0
      ) {
        unsequencedHeadIds.push(message.id);
      }
    }
  }

  return {
    headPageSnapshotSeq,
    maxMessageRoomSeq,
    messageIds,
    messages,
    unsequencedHeadIds:
      unsequencedHeadIds.length > MAX_UNSEQUENCED_CACHE_IDS
        ? unsequencedHeadIds.slice(-MAX_UNSEQUENCED_CACHE_IDS)
        : unsequencedHeadIds,
  };
}

function doesCacheCoverTargetSeq(
  snapshot: CachedRoomMessagesSnapshot | undefined,
  targetSeq: number,
  latestId: string | null,
  latestMessageSeq: number | undefined,
): boolean {
  if (!snapshot) return false;
  if (
    snapshot.maxMessageRoomSeq !== undefined &&
    snapshot.maxMessageRoomSeq >= targetSeq
  ) {
    return true;
  }
  if (
    snapshot.headPageSnapshotSeq !== undefined &&
    snapshot.headPageSnapshotSeq >= targetSeq
  ) {
    // Only trust page 0's snapshot_room_seq when it is not contradicted by a
    // newer conversation latest_message missing from page 0.
    if (
      latestId &&
      latestMessageSeq !== undefined &&
      !snapshot.messageIds.has(latestId) &&
      (snapshot.maxMessageRoomSeq === undefined ||
        snapshot.maxMessageRoomSeq < latestMessageSeq)
    ) {
      return false;
    }
    return true;
  }
  return false;
}

function filterBackfillMessages(
  messages: readonly TeamHubMessage[],
  options: {
    readonly agentActorId: string;
    readonly dismissedSet: ReadonlySet<string>;
    readonly maxRoomSeq: number;
    readonly minExclusiveSeq: number | undefined;
    readonly quietHoldWindow: QuietHoldWindow | null;
    readonly roomId: string;
    readonly tenantId: string;
  },
): readonly AnotherMeArrival[] {
  const results: AnotherMeArrival[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if (options.dismissedSet.has(message.id)) continue;
    const seq = message.room_seq;
    if (!isFiniteSeq(seq)) continue;
    if (
      options.minExclusiveSeq !== undefined &&
      seq <= options.minExclusiveSeq
    ) {
      continue;
    }
    if (seq > options.maxRoomSeq) continue;
    if (isCreatedDuringQuietHold(message.created_at, options.quietHoldWindow)) {
      continue;
    }
    const arrival = toBackfillArrival(message, {
      agentActorId: options.agentActorId,
      roomId: options.roomId,
      tenantId: options.tenantId,
    });
    if (arrival) results.push(arrival);
  }
  return results;
}

interface ActiveQuietHold {
  readonly startedAtMs: number;
  readonly untilMs: number;
}

interface ArrivalScopeState {
  readonly activeHold: ActiveQuietHold | null;
  readonly baselineReadThroughSeq: number | undefined;
  /** Initial observed room_seq when the target Room first appeared; older history never backfills. */
  readonly baselineSeq: number | undefined;
  /** Bounded ID set for explicit single-card dismisses and unsequenced fallbacks ONLY (never bulk history). */
  readonly dismissedIds: readonly string[];
  readonly initialized: boolean;
  readonly lastLatestId: string | null;
  readonly lastLatestMessageSeq: number | undefined;
  readonly queued: readonly AnotherMeArrival[];
  /** Preserves the most recent Quiet Hold [startedAt, endedAt] boundary across 60ms unflushed hints. */
  readonly quietHoldWindow: QuietHoldWindow | null;
  readonly scopeKey: string;
  readonly seenId: string | null | undefined;
  /** Monotonic suppression watermark (in-room read, exit cache, Quiet Hold, dismissAll, read_through advance). */
  readonly suppressedSeq: number | undefined;
  /** Highest room_seq already processed/backfilled in this scope. */
  readonly trackedSeq: number | undefined;
}

function emptyScopeState(scopeKey: string): ArrivalScopeState {
  return {
    activeHold: null,
    baselineReadThroughSeq: undefined,
    baselineSeq: undefined,
    dismissedIds: [],
    initialized: false,
    lastLatestId: null,
    lastLatestMessageSeq: undefined,
    queued: [],
    quietHoldWindow: null,
    scopeKey,
    seenId: undefined,
    suppressedSeq: undefined,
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

function findScopedAnotherMeRoom(
  rooms: readonly TeamHubRoomListItem[] | undefined,
  anotherMeRoomId: string | undefined,
  tenantId: string | undefined,
): TeamHubRoomListItem | undefined {
  if (!anotherMeRoomId || !Array.isArray(rooms)) return undefined;
  for (const item of rooms) {
    if (!item || typeof item !== "object") continue;
    if (item.id !== anotherMeRoomId) continue;
    if (tenantId && item.tenant_id !== tenantId) continue;
    return item;
  }
  return undefined;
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
  const room = findScopedAnotherMeRoom(rooms, anotherMeRoomId, tenantId);
  const resolvedTenantId = tenantId ?? room?.tenant_id;
  // Strictly scope state to (tenantId, accountId, anotherMeRoomId) with zero
  // cross-tenant or suffix matching.
  const scopeKey = `${resolvedTenantId ?? ""}\0${accountId ?? ""}\0${anotherMeRoomId ?? ""}`;

  const [state, setState] = useState<ArrivalScopeState>(() =>
    emptyScopeState(scopeKey),
  );
  const scoped =
    state.scopeKey === scopeKey ? state : emptyScopeState(scopeKey);

  const rawLatest =
    room?.latest_message && typeof room.latest_message === "object"
      ? room.latest_message
      : undefined;
  const latestTenantMatches =
    !resolvedTenantId ||
    !rawLatest?.author?.tenant_id ||
    rawLatest.author.tenant_id === resolvedTenantId;
  const latest =
    rawLatest &&
    typeof rawLatest.id === "string" &&
    rawLatest.id.length > 0 &&
    latestTenantMatches
      ? rawLatest
      : undefined;

  const latestId = latest?.id ?? null;
  const latestCreatedAt = latest?.created_at;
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
  const unreadCount =
    typeof room?.unread_message_count === "number" &&
    Number.isFinite(room.unread_message_count)
      ? room.unread_message_count
      : undefined;

  const hasRoom = Boolean(room);
  const here = Boolean(anotherMeRoomId && activeRoomId === anotherMeRoomId);
  const held = quiet.until !== undefined;
  const quietUntil = quiet.until;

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

  // Derive the active Quiet Hold suppression window purely from state so a
  // message flushed on the same render as hold-end never flashes, while the
  // effect below commits the exact `Math.min(Date.now(), activeHold.untilMs)`
  // boundary immediately upon commit.
  const effectiveQuietHoldWindow: QuietHoldWindow | null =
    !held && scoped.activeHold
      ? {
          endedAtMs: Math.max(
            scoped.quietHoldWindow?.endedAtMs ?? 0,
            scoped.activeHold.untilMs,
          ),
          startedAtMs: scoped.quietHoldWindow
            ? Math.min(
                scoped.quietHoldWindow.startedAtMs,
                scoped.activeHold.startedAtMs,
              )
            : scoped.activeHold.startedAtMs,
        }
      : scoped.quietHoldWindow;

  const dismissedSet = useMemo(
    () => new Set(scoped.dismissedIds),
    [scoped.dismissedIds],
  );

  const advancedReadThroughSeq =
    readThroughSeq !== undefined &&
    scoped.initialized &&
    (scoped.baselineReadThroughSeq === undefined ||
      readThroughSeq > scoped.baselineReadThroughSeq)
      ? readThroughSeq
      : undefined;

  const effectiveSuppressedSeq = maxSeq(
    scoped.suppressedSeq,
    advancedReadThroughSeq,
  );
  const effectiveBackfillWatermarkSeq = maxSeq(
    scoped.baselineSeq,
    effectiveSuppressedSeq,
  );

  const latestSuppressedBySeq =
    latestMessageRoomSeq !== undefined &&
    ((effectiveSuppressedSeq !== undefined &&
      latestMessageRoomSeq <= effectiveSuppressedSeq) ||
      (scoped.baselineSeq !== undefined &&
        latestMessageRoomSeq < scoped.baselineSeq));

  const latestSuppressedByQuietBoundary = isCreatedDuringQuietHold(
    latestCreatedAt,
    effectiveQuietHoldWindow,
  );

  const candidate = hasRoom
    ? anotherMeArrival({
        agentActorId,
        dismissedId:
          latest &&
          (dismissedSet.has(latest.id) ||
            latestSuppressedBySeq ||
            latestSuppressedByQuietBoundary)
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
        seenId: scoped.initialized ? scoped.seenId : undefined,
      })
    : undefined;

  const candidateActorId = candidate?.actorId;
  const candidateMessageId = candidate?.messageId;
  const candidateName = candidate?.name;
  const candidateRoomSeq = candidate?.roomSeq;
  const candidateText = candidate?.text;

  // On leaving Another Me's room before the 60ms room-list refresh flushes,
  // capture ONLY actual cached message room_seq (never paginated older-page
  // snapshot_room_seq) so already-viewed messages never replay after exit.
  useEffect(() => {
    if (!here || !anotherMeRoomId || !resolvedTenantId) return undefined;
    return () => {
      const snapshot = readCachedRoomMessages(
        queryClient,
        resolvedTenantId,
        anotherMeRoomId,
      );
      if (!snapshot) return;
      setState((previous) => {
        if (previous.scopeKey !== scopeKey || !previous.initialized) {
          return previous;
        }
        const nextSuppressed = maxSeq(
          previous.suppressedSeq,
          snapshot.maxMessageRoomSeq,
        );
        const nextTracked = maxSeq(previous.trackedSeq, nextSuppressed);
        const nextDismissed =
          snapshot.unsequencedHeadIds.length > 0
            ? appendDismissedIds(
                previous.dismissedIds,
                snapshot.unsequencedHeadIds,
              )
            : previous.dismissedIds;
        if (
          nextSuppressed === previous.suppressedSeq &&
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
          suppressedSeq: nextSuppressed,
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

  // Core watermark, disappearance reset, direct arrival, and bounded off-room
  // seq-jump backfill. Intentionally omits `dismissedIds` from dependencies so
  // updating dismissed state can never trigger a re-render feedback loop.
  useEffect(() => {
    if (!anotherMeRoomId) return;

    // F6: Never establish an empty baseline while `rooms` is empty or the
    // target Room is absent; if the Room disappears after initialization,
    // immediately abort in-flight requests and reset state.
    if (!hasRoom) {
      cancelBackfill();
      if (lastBackfillRef.current?.scopeKey === scopeKey) {
        lastBackfillRef.current = null;
      }
      setState((previous) => {
        if (previous.scopeKey !== scopeKey || !previous.initialized) {
          return previous;
        }
        return emptyScopeState(scopeKey);
      });
      return;
    }

    if (here || held) {
      cancelBackfill();
      const cacheSnapshot = here
        ? readCachedRoomMessages(queryClient, resolvedTenantId, anotherMeRoomId)
        : undefined;
      setState((previous) => {
        const current =
          previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
        const queuedMaxSeq = maxSeq(
          ...current.queued.map((item) => item.roomSeq),
        );
        const nextSuppressed = maxSeq(
          current.suppressedSeq,
          effectiveRoomSeq,
          readThroughSeq,
          cacheSnapshot?.maxMessageRoomSeq,
          queuedMaxSeq,
        );
        const nextBaseline = maxSeq(current.baselineSeq, nextSuppressed);
        const nextTracked = maxSeq(current.trackedSeq, nextSuppressed);
        const unsequencedIds: string[] = [];
        if (latestId && latestMessageRoomSeq === undefined) {
          unsequencedIds.push(latestId);
        }
        for (const item of current.queued) {
          if (item.roomSeq === undefined) unsequencedIds.push(item.messageId);
        }
        if (cacheSnapshot && cacheSnapshot.unsequencedHeadIds.length > 0) {
          unsequencedIds.push(...cacheSnapshot.unsequencedHeadIds);
        }
        const nextDismissed = appendDismissedIds(
          current.dismissedIds,
          unsequencedIds,
        );
        const nextActiveHold: ActiveQuietHold | null =
          held && quietUntil !== undefined
            ? current.activeHold
              ? current.activeHold.untilMs === quietUntil
                ? current.activeHold
                : { ...current.activeHold, untilMs: quietUntil }
              : { startedAtMs: Date.now(), untilMs: quietUntil }
            : current.activeHold;
        if (
          current.initialized &&
          current.activeHold === nextActiveHold &&
          current.seenId === latestId &&
          current.lastLatestId === latestId &&
          current.lastLatestMessageSeq === latestMessageRoomSeq &&
          current.baselineSeq === nextBaseline &&
          current.suppressedSeq === nextSuppressed &&
          current.trackedSeq === nextTracked &&
          current.queued.length === 0 &&
          nextDismissed === current.dismissedIds
        ) {
          return previous === current ? previous : current;
        }
        return {
          ...current,
          activeHold: nextActiveHold,
          baselineReadThroughSeq:
            current.baselineReadThroughSeq ?? readThroughSeq,
          baselineSeq: nextBaseline,
          dismissedIds: nextDismissed,
          initialized: true,
          lastLatestId: latestId,
          lastLatestMessageSeq: latestMessageRoomSeq,
          queued: [],
          seenId: latestId,
          suppressedSeq: nextSuppressed,
          trackedSeq: nextTracked,
        };
      });
      return;
    }

    // First reading with the target Room present establishes the silent baseline.
    if (!scoped.initialized) {
      setState((previous) => {
        const current =
          previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
        if (current.initialized) return previous;
        const baselineSeq = maxSeq(effectiveRoomSeq, readThroughSeq);
        return {
          ...current,
          baselineReadThroughSeq: readThroughSeq,
          baselineSeq,
          initialized: true,
          lastLatestId: latestId,
          lastLatestMessageSeq: latestMessageRoomSeq,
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

    // F10: A metadata-only `latest_room_seq` jump (e.g. reaction/pin/member
    // update with unreadCount === 0 and unchanged latest_message) has zero new
    // conversation messages and must not issue a redundant backfill request.
    // A human-tail burst (`[agent m11, agent m12, human m13]`) DOES change
    // `latest_message` to m13 with `latestMessageRoomSeq > prevTrackedSeq + 1`
    // and therefore still triggers bounded backfill cleanly.
    const latestMessageChanged =
      latestId !== scoped.lastLatestId ||
      latestMessageRoomSeq !== scoped.lastLatestMessageSeq;
    const backfillTargetSeq = latestMessageRoomSeq ?? roomLatestSeq;
    const hasBackfillJump =
      latestMessageChanged &&
      backfillTargetSeq !== undefined &&
      prevTrackedSeq !== undefined &&
      backfillTargetSeq > prevTrackedSeq + 1 &&
      (effectiveSuppressedSeq === undefined ||
        backfillTargetSeq > effectiveSuppressedSeq);

    const cacheSnapshot =
      hasBackfillJump && agentActorId && resolvedTenantId
        ? readCachedRoomMessages(queryClient, resolvedTenantId, anotherMeRoomId)
        : undefined;
    const cacheCoversJump =
      hasBackfillJump &&
      backfillTargetSeq !== undefined &&
      doesCacheCoverTargetSeq(
        cacheSnapshot,
        backfillTargetSeq,
        latestId,
        latestMessageRoomSeq,
      );

    const quietHoldSuppressedSeq =
      latestSuppressedByQuietBoundary && latestMessageRoomSeq !== undefined
        ? latestMessageRoomSeq
        : undefined;
    const quietHoldUnsequencedId =
      latestSuppressedByQuietBoundary &&
      latestId &&
      latestMessageRoomSeq === undefined
        ? latestId
        : undefined;

    setState((previous) => {
      const current =
        previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
      let nextQuietHoldWindow = current.quietHoldWindow;
      let nextActiveHold = current.activeHold;
      if (current.activeHold) {
        const endedAtMs = Math.min(Date.now(), current.activeHold.untilMs);
        const startedAtMs = Math.min(current.activeHold.startedAtMs, endedAtMs);
        nextQuietHoldWindow = {
          endedAtMs: Math.max(
            current.quietHoldWindow?.endedAtMs ?? 0,
            endedAtMs,
          ),
          startedAtMs: current.quietHoldWindow
            ? Math.min(current.quietHoldWindow.startedAtMs, startedAtMs)
            : startedAtMs,
        };
        nextActiveHold = null;
      }
      const nextReadThroughSuppressed =
        readThroughSeq !== undefined &&
        (current.baselineReadThroughSeq === undefined ||
          readThroughSeq > current.baselineReadThroughSeq)
          ? readThroughSeq
          : undefined;
      const latestBlockedByClosedHold = isCreatedDuringQuietHold(
        latestCreatedAt,
        nextQuietHoldWindow,
      );
      const nextSuppressed = maxSeq(
        current.suppressedSeq,
        nextReadThroughSuppressed,
        quietHoldSuppressedSeq,
        latestBlockedByClosedHold ? latestMessageRoomSeq : undefined,
      );
      const unsequencedBlockedId =
        latestBlockedByClosedHold &&
        latestId &&
        latestMessageRoomSeq === undefined
          ? latestId
          : undefined;
      const nextDismissed = appendDismissedIds(current.dismissedIds, [
        quietHoldUnsequencedId,
        unsequencedBlockedId,
      ]);
      const currentDismissedSet = new Set(nextDismissed);

      let nextQueued =
        nextSuppressed !== undefined
          ? current.queued.filter(
              (item) =>
                item.roomSeq === undefined || item.roomSeq > nextSuppressed,
            )
          : current.queued;

      if (
        cacheCoversJump &&
        cacheSnapshot &&
        agentActorId &&
        resolvedTenantId &&
        backfillTargetSeq !== undefined
      ) {
        const cachedBackfill = filterBackfillMessages(cacheSnapshot.messages, {
          agentActorId,
          dismissedSet: currentDismissedSet,
          maxRoomSeq: backfillTargetSeq,
          minExclusiveSeq: maxSeq(
            prevTrackedSeq,
            current.baselineSeq,
            nextSuppressed,
          ),
          quietHoldWindow: nextQuietHoldWindow,
          roomId: anotherMeRoomId,
          tenantId: resolvedTenantId,
        });
        if (cachedBackfill.length > 0) {
          nextQueued = mergeAnotherMeArrivalList(nextQueued, cachedBackfill);
        }
      }

      if (
        !latestBlockedByClosedHold &&
        candidateMessageId &&
        candidateActorId &&
        candidateName &&
        candidateText &&
        !currentDismissedSet.has(candidateMessageId)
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
        nextSuppressed,
        effectiveRoomSeq,
      );
      if (
        nextQueued === current.queued &&
        nextSuppressed === current.suppressedSeq &&
        nextTracked === current.trackedSeq &&
        nextDismissed === current.dismissedIds &&
        nextActiveHold === current.activeHold &&
        nextQuietHoldWindow === current.quietHoldWindow &&
        current.lastLatestId === latestId &&
        current.lastLatestMessageSeq === latestMessageRoomSeq
      ) {
        return previous === current ? previous : current;
      }
      return {
        ...current,
        activeHold: nextActiveHold,
        dismissedIds: nextDismissed,
        lastLatestId: latestId,
        lastLatestMessageSeq: latestMessageRoomSeq,
        queued: nextQueued,
        quietHoldWindow: nextQuietHoldWindow,
        suppressedSeq: nextSuppressed,
        trackedSeq: nextTracked,
      };
    });

    const alreadyRequested =
      lastBackfillRef.current?.scopeKey === scopeKey &&
      backfillTargetSeq !== undefined &&
      lastBackfillRef.current.seq >= backfillTargetSeq;

    // Skip if metadata-only / single step / cache hit / fully suppressed /
    // already requested / zero unread with unchanged latest message.
    const skipForNoUnreadUnchanged = unreadCount === 0 && !latestMessageChanged;

    if (
      !hasBackfillJump ||
      cacheCoversJump ||
      skipForNoUnreadUnchanged ||
      alreadyRequested ||
      latestSuppressedByQuietBoundary ||
      !agentActorId ||
      !resolvedTenantId ||
      !client?.api?.GET ||
      backfillTargetSeq === undefined ||
      prevTrackedSeq === undefined
    ) {
      return;
    }

    lastBackfillRef.current = { scopeKey, seq: backfillTargetSeq };
    cancelBackfill();
    const controller = new AbortController();
    backfillAbortRef.current = controller;
    const requestGen = backfillGenRef.current;
    const fromSeq = prevTrackedSeq;
    const seqGap = backfillTargetSeq - fromSeq;
    const limit = Math.min(
      BACKFILL_FETCH_LIMIT,
      Math.max(MAX_VISIBLE_ANOTHER_ME_ARRIVALS * 2, seqGap + 2),
    );
    const targetSeq = backfillTargetSeq;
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
            !previous.initialized ||
            scopeRef.current.here ||
            scopeRef.current.held
          ) {
            return previous;
          }
          const rtSeq = scopeRef.current.readThroughSeq;
          const advancedRt =
            rtSeq !== undefined &&
            (previous.baselineReadThroughSeq === undefined ||
              rtSeq > previous.baselineReadThroughSeq)
              ? rtSeq
              : undefined;
          const minExclusiveSeq = maxSeq(
            fromSeq,
            previous.baselineSeq,
            previous.suppressedSeq,
            advancedRt,
          );
          const currentDismissed = new Set(previous.dismissedIds);
          const eligible = filterBackfillMessages(rawItems, {
            agentActorId: targetAgentActorId,
            dismissedSet: currentDismissed,
            maxRoomSeq: targetSeq,
            minExclusiveSeq,
            quietHoldWindow: previous.quietHoldWindow,
            roomId: targetRoomId,
            tenantId: targetTenantId,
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
    effectiveBackfillWatermarkSeq,
    effectiveRoomSeq,
    effectiveSuppressedSeq,
    hasRoom,
    held,
    here,
    latestCreatedAt,
    latestId,
    latestMessageRoomSeq,
    latestSuppressedByQuietBoundary,
    queryClient,
    quietUntil,
    readThroughSeq,
    resolvedTenantId,
    roomLatestSeq,
    scopeKey,
    scoped.initialized,
    scoped.lastLatestId,
    scoped.lastLatestMessageSeq,
    scoped.trackedSeq,
    unreadCount,
  ]);

  const arrivals = useMemo<readonly AnotherMeArrival[]>(() => {
    if (!hasRoom || held || here) return [];
    const visibleQueued = scoped.queued.filter(
      (item) =>
        !dismissedSet.has(item.messageId) &&
        (effectiveSuppressedSeq === undefined ||
          item.roomSeq === undefined ||
          item.roomSeq > effectiveSuppressedSeq),
    );
    return mergeAnotherMeArrivals(visibleQueued, candidate);
  }, [
    candidate,
    dismissedSet,
    effectiveSuppressedSeq,
    hasRoom,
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

  // F4: Clearing all arrivals (bottom banner or multi-alert compact bar) aborts
  // any in-flight backfill and advances the suppression watermark through the
  // current room seq so delayed responses or evicted 4th+ cards never resurrect.
  const dismissAll = useCallback(() => {
    cancelBackfill();
    const arrivalMaxSeq = maxSeq(...arrivals.map((item) => item.roomSeq));
    const watermarkTarget = maxSeq(
      effectiveRoomSeq,
      scoped.trackedSeq,
      arrivalMaxSeq,
    );
    if (watermarkTarget !== undefined) {
      lastBackfillRef.current = {
        scopeKey,
        seq: Math.max(
          lastBackfillRef.current?.scopeKey === scopeKey
            ? lastBackfillRef.current.seq
            : 0,
          watermarkTarget,
        ),
      };
    }
    const unsequencedIds = arrivals
      .filter((item) => item.roomSeq === undefined)
      .map((item) => item.messageId);
    if (latestId && latestMessageRoomSeq === undefined) {
      unsequencedIds.push(latestId);
    }
    setState((previous) => {
      const current =
        previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
      const nextSuppressed = maxSeq(
        current.suppressedSeq,
        watermarkTarget,
        ...current.queued.map((item) => item.roomSeq),
      );
      const nextTracked = maxSeq(current.trackedSeq, nextSuppressed);
      const queuedUnsequenced = current.queued
        .filter((item) => item.roomSeq === undefined)
        .map((item) => item.messageId);
      const nextDismissed = appendDismissedIds(current.dismissedIds, [
        ...unsequencedIds,
        ...queuedUnsequenced,
      ]);
      if (
        current.queued.length === 0 &&
        current.suppressedSeq === nextSuppressed &&
        current.trackedSeq === nextTracked &&
        nextDismissed === current.dismissedIds
      ) {
        return previous === current ? previous : current;
      }
      return {
        ...current,
        dismissedIds: nextDismissed,
        queued: [],
        suppressedSeq: nextSuppressed,
        trackedSeq: nextTracked,
      };
    });
  }, [
    arrivals,
    cancelBackfill,
    effectiveRoomSeq,
    latestId,
    latestMessageRoomSeq,
    scopeKey,
    scoped.trackedSeq,
  ]);

  return {
    announcement,
    arrival,
    arrivals,
    dismiss,
    dismissAll,
  };
}
