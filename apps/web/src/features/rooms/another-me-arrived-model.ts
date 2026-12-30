import type { InfiniteData, QueryClient } from "@tanstack/react-query";

import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type {
  TeamHubMessage,
  TeamHubMessagePage,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import { roomMessagesQueryKey } from "./bootstrap-queries";

const BODY_LIMIT = 160;
const MAX_DISMISSED_IDS = 32;
const MAX_UNSEQUENCED_CACHE_IDS = 8;
const MAX_ANNOUNCED_IDS = 64;
const MAX_QUIET_HOLD_WINDOWS = 8;
const MAX_CLOCK_OFFSET_SAMPLE_DELTA_MS = 15_000;
const QUIET_HOLD_ALIGNED_TOLERANCE_MS = 250;

export const BACKFILL_FETCH_LIMIT = 12;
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

export interface QuietHoldWindow {
  readonly endedAtMs: number;
  readonly startedAtMs: number;
}

export interface ActiveQuietHold {
  readonly startedAtMs: number;
  readonly untilMs: number;
}

export interface ArrivalAnnouncementState {
  readonly lastAnnouncedId: string | null;
  readonly repeatToggle: boolean;
  readonly seenIds: readonly string[];
  readonly text: string;
}

export const EMPTY_ARRIVAL_ANNOUNCEMENT: ArrivalAnnouncementState = {
  lastAnnouncedId: null,
  repeatToggle: false,
  seenIds: [],
  text: "",
};

export interface CachedRoomMessagesSnapshot {
  /** Only `pages[0].snapshot_room_seq` when `pageParams[0]` is the unpaginated head page. */
  readonly headPageSnapshotSeq: number | undefined;
  readonly maxMessageRoomSeq: number | undefined;
  readonly messageIds: ReadonlySet<string>;
  readonly messageSeqs: ReadonlySet<number>;
  readonly messages: readonly TeamHubMessage[];
  /** Bounded fallback IDs ONLY for head-page messages genuinely lacking `room_seq`. */
  readonly unsequencedHeadIds: readonly string[];
}

export interface ArrivalScopeState {
  readonly activeHold: ActiveQuietHold | null;
  readonly baselineReadThroughSeq: number | undefined;
  /** Initial observed room_seq when the target Room first appeared; older history never backfills. */
  readonly baselineSeq: number | undefined;
  /** Estimated `serverNowMs - clientNowMs` from recent live Room timestamps, when observed. */
  readonly clockOffsetMs: number | null;
  /** Bounded ID set for explicit single-card dismisses and unsequenced fallbacks ONLY. */
  readonly dismissedIds: readonly string[];
  readonly initialized: boolean;
  readonly lastLatestId: string | null;
  readonly lastLatestMessageSeq: number | undefined;
  readonly lastRoomUpdatedAt: string | undefined;
  readonly queued: readonly AnotherMeArrival[];
  /** Independent Quiet Hold intervals (never merged across unmuted gaps). */
  readonly quietHoldWindows: readonly QuietHoldWindow[];
  readonly scopeKey: string;
  readonly seenId: string | null | undefined;
  /** Monotonic suppression watermark (in-room read, exit cache, Quiet Hold, dismissAll, read_through advance). */
  readonly suppressedSeq: number | undefined;
  /** Highest room_seq already processed/backfilled in this scope. */
  readonly trackedSeq: number | undefined;
  /** Tracks whether the previous committed render was inside Another Me's room. */
  readonly wasHere: boolean;
}

function formatArrivalBody(raw: string | undefined): string {
  const text = markdownPlainText(raw ?? "").trim();
  if (!text) return "";
  return text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text;
}

/** Returns true when a sequence property was explicitly supplied (even if malformed). */
export function hasProvidedSeq(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** Returns true only for valid non-negative finite room sequence numbers. */
export function isValidSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function maxSeq(
  ...values: ReadonlyArray<number | undefined>
): number | undefined {
  let best: number | undefined;
  for (const value of values) {
    if (!isValidSeq(value)) continue;
    best = best === undefined ? value : Math.max(best, value);
  }
  return best;
}

export function emptyScopeState(scopeKey: string): ArrivalScopeState {
  return {
    activeHold: null,
    baselineReadThroughSeq: undefined,
    baselineSeq: undefined,
    clockOffsetMs: null,
    dismissedIds: [],
    initialized: false,
    lastLatestId: null,
    lastLatestMessageSeq: undefined,
    lastRoomUpdatedAt: undefined,
    queued: [],
    quietHoldWindows: [],
    scopeKey,
    seenId: undefined,
    suppressedSeq: undefined,
    trackedSeq: undefined,
    wasHere: false,
  };
}

export function appendDismissedIds(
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

/**
 * Estimates `serverNowMs - clientNowMs` from post-init live server timestamps.
 * Because `created_at <= serverNow`, fresher live updates produce a higher
 * (less-negative) delta that converges monotonically toward true clock skew.
 */
export function sampleLiveClockOffsetMs(
  previousOffsetMs: number | null,
  timestamps: ReadonlyArray<string | undefined>,
  nowMs: number,
): number | null {
  let freshestDelta: number | null = null;
  for (const raw of timestamps) {
    if (typeof raw !== "string" || !raw) continue;
    const parsed = Date.parse(raw);
    if (!Number.isFinite(parsed)) continue;
    const delta = parsed - nowMs;
    if (Math.abs(delta) > MAX_CLOCK_OFFSET_SAMPLE_DELTA_MS) continue;
    if (freshestDelta === null || delta > freshestDelta) {
      freshestDelta = delta;
    }
  }
  if (freshestDelta === null) return previousOffsetMs;
  if (previousOffsetMs === null) return freshestDelta;
  return Math.max(previousOffsetMs, freshestDelta);
}

/**
 * Records a closed Quiet Hold window in client wall-clock ms so later clock
 * offset calibration can align all stored windows accurately against server
 * `created_at` timestamps without merging disjoint intervals.
 */
export function buildClosedQuietHoldWindow(
  activeHold: ActiveQuietHold,
  nowMs: number,
): QuietHoldWindow {
  const endedAtMs = Math.min(nowMs, activeHold.untilMs);
  const startedAtMs = Math.min(activeHold.startedAtMs, endedAtMs);
  return { endedAtMs, startedAtMs };
}

export function appendQuietHoldWindow(
  existing: readonly QuietHoldWindow[],
  next: QuietHoldWindow,
): readonly QuietHoldWindow[] {
  const last = existing[existing.length - 1];
  if (
    last &&
    last.startedAtMs === next.startedAtMs &&
    last.endedAtMs === next.endedAtMs
  ) {
    return existing;
  }
  const merged = [...existing, next];
  return merged.length > MAX_QUIET_HOLD_WINDOWS
    ? merged.slice(-MAX_QUIET_HOLD_WINDOWS)
    : merged;
}

export function isCreatedDuringQuietHolds(
  createdAt: string | undefined,
  windows: readonly QuietHoldWindow[],
  clockOffsetMs: number | null,
): boolean {
  if (windows.length === 0 || typeof createdAt !== "string" || !createdAt) {
    return false;
  }
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) return false;
  const offset = clockOffsetMs ?? 0;
  for (const window of windows) {
    const startServerMs =
      window.startedAtMs + offset - QUIET_HOLD_ALIGNED_TOLERANCE_MS;
    const endServerMs =
      window.endedAtMs + offset + QUIET_HOLD_ALIGNED_TOLERANCE_MS;
    if (createdMs >= startServerMs && createdMs <= endServerMs) {
      return true;
    }
  }
  return false;
}

/**
 * Another Me's new words, when the person is somewhere else in the app.
 * Rejects malformed sequence numbers rather than degrading them to unsequenced.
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
  if (hasProvidedSeq(latest.roomSeq) && !isValidSeq(latest.roomSeq)) return;
  if (latest.id === input.seenId || latest.id === input.dismissedId) return;
  const text = formatArrivalBody(latest.raw);
  if (!text) return;
  return {
    actorId: agentActorId,
    messageId: latest.id,
    name: (latest.authorName ?? "").trim() || "Another Me",
    ...(isValidSeq(latest.roomSeq) ? { roomSeq: latest.roomSeq } : {}),
    text,
  };
}

/**
 * Matches TeamHub's room-list visibility criteria (`collaboration.sql` lines
 * 156-159): same Room and Tenant, authored by Another Me, `message_kind ===
 * "conversation"`, no `card_context_message_id`, and a valid non-negative
 * finite `room_seq`.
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
    isValidSeq(message.room_seq)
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
 * ordering by `roomSeq` descending when valid sequence numbers are present,
 * and bounding the visible stack so consecutive arrivals never overlap.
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
      if (isValidSeq(leftSeq) && isValidSeq(rightSeq)) {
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

/**
 * Pure transition for screen-reader polite live announcements keyed strictly on
 * newly arrived `messageId`s.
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

export function findScopedAnotherMeRoom(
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

/**
 * Validates `room.latest_message` against `(anotherMeRoomId, resolvedTenantId)`
 * and rejects malformed sequence numbers before any watermark or candidate
 * derivation, preventing foreign-room/tenant payloads (e.g. seq 200) or
 * negative/Infinity sequences from poisoning watermarks or bypassing dismiss.
 */
export function extractScopedLatestMessage(
  room: TeamHubRoomListItem | undefined,
  anotherMeRoomId: string | undefined,
  resolvedTenantId: string | undefined,
): TeamHubRoomListItem["latest_message"] | undefined {
  const raw = room?.latest_message;
  if (!raw || typeof raw !== "object") return undefined;
  if (typeof raw.id !== "string" || raw.id.length === 0) return undefined;
  const rawRecord = raw as Record<string, unknown>;
  if (
    typeof rawRecord.room_id === "string" &&
    anotherMeRoomId &&
    rawRecord.room_id !== anotherMeRoomId
  ) {
    return undefined;
  }
  if (
    typeof rawRecord.tenant_id === "string" &&
    resolvedTenantId &&
    rawRecord.tenant_id !== resolvedTenantId
  ) {
    return undefined;
  }
  if (
    resolvedTenantId &&
    raw.author?.tenant_id &&
    raw.author.tenant_id !== resolvedTenantId
  ) {
    return undefined;
  }
  if (hasProvidedSeq(raw.room_seq) && !isValidSeq(raw.room_seq)) {
    return undefined;
  }
  return raw;
}

export function readCachedRoomMessages(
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

  const firstPage = cached.pages[0];
  const isUnpaginatedHead =
    !Array.isArray(cached.pageParams) || cached.pageParams[0] === undefined;
  const headPageSnapshotSeq =
    isUnpaginatedHead &&
    firstPage &&
    typeof firstPage === "object" &&
    isValidSeq(firstPage.snapshot_room_seq)
      ? firstPage.snapshot_room_seq
      : undefined;

  const messages: TeamHubMessage[] = [];
  const messageIds = new Set<string>();
  const messageSeqs = new Set<number>();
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
      if (hasProvidedSeq(message.room_seq) && !isValidSeq(message.room_seq)) {
        continue;
      }
      messages.push(message);
      if (typeof message.id === "string" && message.id.length > 0) {
        messageIds.add(message.id);
      }
      if (isValidSeq(message.room_seq)) {
        messageSeqs.add(message.room_seq);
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
    messageSeqs,
    messages,
    unsequencedHeadIds:
      unsequencedHeadIds.length > MAX_UNSEQUENCED_CACHE_IDS
        ? unsequencedHeadIds.slice(-MAX_UNSEQUENCED_CACHE_IDS)
        : unsequencedHeadIds,
  };
}

/**
 * Returns true only when cached data proves the entire range
 * `(fromExclusiveSeq, targetSeq]` is covered:
 * - Either unpaginated page 0 has `snapshot_room_seq >= targetSeq` without
 *   local appends past `snapshot_room_seq` or a missing newer `latest_message`,
 * - Or every integer sequence in `(fromExclusiveSeq, targetSeq]` is present
 *   in `snapshot.messageSeqs` (bounded check).
 * A locally appended `m13` on top of a page ending at `seq 10` leaves `11/12`
 * absent and returns `false` so bounded backfill recovers them.
 */
export function doesCacheCoverSeqRange(
  snapshot: CachedRoomMessagesSnapshot | undefined,
  fromExclusiveSeq: number,
  targetSeq: number,
  latestId: string | null,
  latestMessageSeq: number | undefined,
): boolean {
  if (!snapshot) return false;
  if (
    snapshot.headPageSnapshotSeq !== undefined &&
    snapshot.headPageSnapshotSeq >= targetSeq &&
    (snapshot.maxMessageRoomSeq === undefined ||
      snapshot.maxMessageRoomSeq <= snapshot.headPageSnapshotSeq)
  ) {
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
  if (targetSeq <= fromExclusiveSeq) return true;
  if (targetSeq - fromExclusiveSeq > BACKFILL_FETCH_LIMIT) return false;
  for (let seq = fromExclusiveSeq + 1; seq <= targetSeq; seq += 1) {
    if (!snapshot.messageSeqs.has(seq)) return false;
  }
  return true;
}

export function filterBackfillMessages(
  messages: readonly TeamHubMessage[],
  options: {
    readonly agentActorId: string;
    readonly clockOffsetMs: number | null;
    readonly dismissedSet: ReadonlySet<string>;
    readonly maxRoomSeq: number;
    readonly minExclusiveSeq: number | undefined;
    readonly quietHoldWindows: readonly QuietHoldWindow[];
    readonly roomId: string;
    readonly tenantId: string;
  },
): readonly AnotherMeArrival[] {
  const results: AnotherMeArrival[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if (options.dismissedSet.has(message.id)) continue;
    const seq = message.room_seq;
    if (!isValidSeq(seq)) continue;
    if (
      options.minExclusiveSeq !== undefined &&
      seq <= options.minExclusiveSeq
    ) {
      continue;
    }
    if (seq > options.maxRoomSeq) continue;
    if (
      isCreatedDuringQuietHolds(
        message.created_at,
        options.quietHoldWindows,
        options.clockOffsetMs,
      )
    ) {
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

export function reduceHereOrHeldScopeState(
  previous: ArrivalScopeState,
  input: {
    readonly cacheSnapshot: CachedRoomMessagesSnapshot | undefined;
    readonly effectiveRoomSeq: number | undefined;
    readonly held: boolean;
    readonly here: boolean;
    readonly latestId: string | null;
    readonly latestMessageRoomSeq: number | undefined;
    readonly liveTimestampSamples: ReadonlyArray<string | undefined>;
    readonly nowMs: number;
    readonly quietUntil: number | undefined;
    readonly readThroughSeq: number | undefined;
    readonly roomUpdatedAt: string | undefined;
    readonly scopeKey: string;
  },
): ArrivalScopeState {
  const current =
    previous.scopeKey === input.scopeKey
      ? previous
      : emptyScopeState(input.scopeKey);
  const queuedMaxSeq = maxSeq(...current.queued.map((item) => item.roomSeq));
  const nextSuppressed = maxSeq(
    current.suppressedSeq,
    input.effectiveRoomSeq,
    input.readThroughSeq,
    input.cacheSnapshot?.maxMessageRoomSeq,
    queuedMaxSeq,
  );
  const nextBaseline = maxSeq(current.baselineSeq, nextSuppressed);
  const nextTracked = maxSeq(current.trackedSeq, nextSuppressed);
  const unsequencedIds: string[] = [];
  if (input.latestId && input.latestMessageRoomSeq === undefined) {
    unsequencedIds.push(input.latestId);
  }
  for (const item of current.queued) {
    if (item.roomSeq === undefined) unsequencedIds.push(item.messageId);
  }
  if (
    input.cacheSnapshot &&
    input.cacheSnapshot.unsequencedHeadIds.length > 0
  ) {
    unsequencedIds.push(...input.cacheSnapshot.unsequencedHeadIds);
  }
  const nextDismissed = appendDismissedIds(
    current.dismissedIds,
    unsequencedIds,
  );
  // P2-2: Clear `activeHold` when hold lifts while in-room (`here && !held`)
  // so leaving the room later never inherits a stale suppression window.
  const nextActiveHold: ActiveQuietHold | null =
    input.held && input.quietUntil !== undefined
      ? current.activeHold
        ? current.activeHold.untilMs === input.quietUntil
          ? current.activeHold
          : { ...current.activeHold, untilMs: input.quietUntil }
        : { startedAtMs: input.nowMs, untilMs: input.quietUntil }
      : null;
  const resolvedClockOffset =
    current.initialized && input.liveTimestampSamples.length > 0
      ? sampleLiveClockOffsetMs(
          current.clockOffsetMs,
          input.liveTimestampSamples,
          input.nowMs,
        )
      : current.clockOffsetMs;
  if (
    current.initialized &&
    current.activeHold === nextActiveHold &&
    current.clockOffsetMs === resolvedClockOffset &&
    current.wasHere === input.here &&
    current.seenId === input.latestId &&
    current.lastLatestId === input.latestId &&
    current.lastLatestMessageSeq === input.latestMessageRoomSeq &&
    current.lastRoomUpdatedAt === input.roomUpdatedAt &&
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
      current.baselineReadThroughSeq ?? input.readThroughSeq,
    baselineSeq: nextBaseline,
    clockOffsetMs: resolvedClockOffset,
    dismissedIds: nextDismissed,
    initialized: true,
    lastLatestId: input.latestId,
    lastLatestMessageSeq: input.latestMessageRoomSeq,
    lastRoomUpdatedAt: input.roomUpdatedAt,
    queued: [],
    seenId: input.latestId,
    suppressedSeq: nextSuppressed,
    trackedSeq: nextTracked,
    wasHere: input.here,
  };
}

export function reduceDismissAllScopeState(
  previous: ArrivalScopeState,
  input: {
    readonly scopeKey: string;
    readonly unsequencedIds: readonly string[];
    readonly watermarkTarget: number | undefined;
  },
): ArrivalScopeState {
  const current =
    previous.scopeKey === input.scopeKey
      ? previous
      : emptyScopeState(input.scopeKey);
  const nextSuppressed = maxSeq(
    current.suppressedSeq,
    input.watermarkTarget,
    ...current.queued.map((item) => item.roomSeq),
  );
  const nextTracked = maxSeq(current.trackedSeq, nextSuppressed);
  const queuedUnsequenced = current.queued
    .filter((item) => item.roomSeq === undefined)
    .map((item) => item.messageId);
  const nextDismissed = appendDismissedIds(current.dismissedIds, [
    ...input.unsequencedIds,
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
}
