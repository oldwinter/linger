import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import {
  type AnotherMeArrival,
  type AnotherMeArrivalInput,
  type ArrivalAnnouncementState,
  type ArrivalScopeState,
  BACKFILL_FETCH_LIMIT,
  EMPTY_ARRIVAL_ANNOUNCEMENT,
  MAX_VISIBLE_ANOTHER_ME_ARRIVALS,
  type QuietHoldWindow,
  anotherMeArrival,
  appendDismissedIds,
  appendQuietHoldWindow,
  buildClosedQuietHoldWindow,
  doesCacheCoverSeqRange,
  emptyScopeState,
  extractScopedLatestMessage,
  filterBackfillMessages,
  findScopedAnotherMeRoom,
  isCreatedDuringQuietHolds,
  isEligibleAnotherMeBackfillMessage,
  isValidSeq,
  maxSeq,
  mergeAnotherMeArrivalList,
  mergeAnotherMeArrivals,
  nextArrivalAnnouncementState,
  readCachedRoomMessages,
  reduceDismissAllScopeState,
  reduceHereOrHeldScopeState,
  sampleLiveClockOffsetMs,
} from "./another-me-arrived-model";
import { useAnotherMeQuiet } from "./another-me-quiet";

export {
  MAX_VISIBLE_ANOTHER_ME_ARRIVALS,
  anotherMeArrival,
  isEligibleAnotherMeBackfillMessage,
  mergeAnotherMeArrivalList,
  mergeAnotherMeArrivals,
  nextArrivalAnnouncementState,
};
export type {
  AnotherMeArrival,
  AnotherMeArrivalInput,
  ArrivalAnnouncementState,
};

interface InFlightBackfill {
  readonly controller: AbortController;
  readonly fromSeq: number;
  readonly scopeKey: string;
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
  // Strictly scope state and in-flight requests to (tenantId, accountId,
  // anotherMeRoomId, agentActorId) with zero cross-tenant or suffix matching.
  const scopeKey = `${resolvedTenantId ?? ""}\0${accountId ?? ""}\0${anotherMeRoomId ?? ""}\0${agentActorId ?? ""}`;

  const [state, setState] = useState<ArrivalScopeState>(() =>
    emptyScopeState(scopeKey),
  );
  const scoped =
    state.scopeKey === scopeKey ? state : emptyScopeState(scopeKey);

  // Validate room/tenant/author and reject invalid room_seq BEFORE deriving
  // any watermark or candidate so foreign seqs or negative/Infinity cannot
  // poison watermarks or bypass dismisses.
  const latest = extractScopedLatestMessage(
    room,
    anotherMeRoomId,
    resolvedTenantId,
  );
  const latestId = latest?.id ?? null;
  const latestCreatedAt = latest?.created_at;
  const roomUpdatedAt = room?.updated_at;
  const latestMessageRoomSeq = isValidSeq(latest?.room_seq)
    ? latest.room_seq
    : undefined;
  const roomLatestSeq = isValidSeq(room?.latest_room_seq)
    ? room.latest_room_seq
    : undefined;
  const effectiveRoomSeq = maxSeq(roomLatestSeq, latestMessageRoomSeq);
  const readThroughSeq = isValidSeq(room?.read_through_room_seq)
    ? room.read_through_room_seq
    : undefined;
  const unreadCount =
    typeof room?.unread_message_count === "number" &&
    Number.isFinite(room.unread_message_count)
      ? room.unread_message_count
      : undefined;

  const hasRoom = Boolean(anotherMeRoomId && room);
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

  const backfillInFlightRef = useRef<InFlightBackfill | null>(null);
  const backfillGenRef = useRef(0);
  const lastBackfillRef = useRef<{
    readonly scopeKey: string;
    readonly seq: number;
  } | null>(null);

  const cancelBackfill = useCallback(() => {
    backfillGenRef.current += 1;
    if (backfillInFlightRef.current) {
      backfillInFlightRef.current.controller.abort();
      backfillInFlightRef.current = null;
    }
  }, []);

  // Same-render leave suppression: if transitioning from in-room (`wasHere`)
  // to off-room (`!here`) before the commit cleanup runs, include cached
  // room message watermarks immediately so already-viewed messages (e.g. m2)
  // never flash or emit a transient announcement on the leave render.
  const leavingCacheSnapshot =
    hasRoom && !here && scoped.wasHere
      ? readCachedRoomMessages(queryClient, resolvedTenantId, anotherMeRoomId)
      : undefined;

  // Derive pending Quiet Hold suppression purely from state so a message
  // flushed on the exact render hold lifts never flashes before commit.
  const effectiveQuietHoldWindows: readonly QuietHoldWindow[] =
    !held && scoped.activeHold
      ? appendQuietHoldWindow(
          scoped.quietHoldWindows,
          buildClosedQuietHoldWindow(
            scoped.activeHold,
            scoped.activeHold.untilMs,
          ),
        )
      : scoped.quietHoldWindows;

  const dismissedSet = useMemo(() => {
    const ids = new Set(scoped.dismissedIds);
    if (leavingCacheSnapshot) {
      for (const id of leavingCacheSnapshot.unsequencedHeadIds) {
        ids.add(id);
      }
    }
    return ids;
  }, [leavingCacheSnapshot, scoped.dismissedIds]);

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
    leavingCacheSnapshot?.maxMessageRoomSeq,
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

  const latestSuppressedByQuietBoundary = isCreatedDuringQuietHolds(
    latestCreatedAt,
    effectiveQuietHoldWindows,
    scoped.clockOffsetMs,
  );
  // Defer synchronous candidate rendering on the very first uncalibrated
  // post-Quiet-Hold message until `useEffect` calibrates server clock offset,
  // preventing a 1-frame flash or screen-reader announcement under clock skew.
  const deferForQuietCalibration =
    effectiveQuietHoldWindows.length > 0 &&
    scoped.clockOffsetMs === null &&
    latestId !== scoped.lastLatestId;

  const candidate =
    hasRoom && !deferForQuietCalibration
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

  // On leaving Another Me's room before the 60ms room-list refresh flushes,
  // capture ONLY actual cached message room_seq so already-viewed messages
  // never replay after exit.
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
          previous.queued.length === 0 &&
          !previous.wasHere
        ) {
          return previous;
        }
        return {
          ...previous,
          dismissedIds: nextDismissed,
          queued: [],
          suppressedSeq: nextSuppressed,
          trackedSeq: nextTracked,
          wasHere: false,
        };
      });
    };
  }, [anotherMeRoomId, here, queryClient, resolvedTenantId, scopeKey]);

  // Abort any in-flight backfill on scope/identity change or unmount.
  useEffect(() => {
    return () => {
      cancelBackfill();
    };
  }, [cancelBackfill, scopeKey]);

  // Core watermark, disappearance/transient-ID reset, Quiet Hold independent
  // intervals, direct arrival, and bounded off-room seq-jump backfill.
  useEffect(() => {
    // Sample wall-clock time outside state updaters so reducers remain pure.
    const nowMs = Date.now();

    // F6 + P2-3: Never establish an empty baseline when `anotherMeRoomId` is
    // absent or `rooms` omits the target Room; immediately cancel in-flight
    // requests and wipe stale scope state so re-entry never replays old alerts.
    if (!hasRoom) {
      cancelBackfill();
      if (lastBackfillRef.current?.scopeKey === scopeKey) {
        lastBackfillRef.current = null;
      }
      setState((previous) => {
        if (
          previous.scopeKey === scopeKey &&
          !previous.initialized &&
          previous.queued.length === 0
        ) {
          return previous;
        }
        return emptyScopeState(scopeKey);
      });
      return;
    }

    // Sample live clock offset ONLY on post-init live updates (never on
    // initial baseline load where `latest_message` may be stale history).
    const liveTimestampSamples: (string | undefined)[] = [];
    if (scoped.initialized) {
      if (latestId !== scoped.lastLatestId) {
        liveTimestampSamples.push(latestCreatedAt);
      }
      if (roomUpdatedAt !== scoped.lastRoomUpdatedAt) {
        liveTimestampSamples.push(roomUpdatedAt);
      }
    }
    const nextClockOffsetMs = sampleLiveClockOffsetMs(
      scoped.clockOffsetMs,
      liveTimestampSamples,
      nowMs,
    );

    if (here || held) {
      cancelBackfill();
      const cacheSnapshot = here
        ? readCachedRoomMessages(queryClient, resolvedTenantId, anotherMeRoomId)
        : undefined;
      setState((previous) =>
        reduceHereOrHeldScopeState(previous, {
          cacheSnapshot,
          effectiveRoomSeq,
          held,
          here,
          latestId,
          latestMessageRoomSeq,
          liveTimestampSamples,
          nowMs,
          quietUntil,
          readThroughSeq,
          roomUpdatedAt,
          scopeKey,
        }),
      );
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
          clockOffsetMs: null,
          initialized: true,
          lastLatestId: latestId,
          lastLatestMessageSeq: latestMessageRoomSeq,
          lastRoomUpdatedAt: roomUpdatedAt,
          seenId: latestId,
          trackedSeq: baselineSeq,
          wasHere: false,
        };
      });
      return;
    }

    const prevTrackedSeq = maxSeq(
      scoped.trackedSeq,
      effectiveBackfillWatermarkSeq,
    );

    const latestMessageChanged =
      latestId !== scoped.lastLatestId ||
      latestMessageRoomSeq !== scoped.lastLatestMessageSeq;
    const skipForNoUnreadUnchanged =
      !latestMessageChanged && (unreadCount === 0 || unreadCount === undefined);
    const backfillTargetSeq = effectiveRoomSeq;
    const hasBackfillJump =
      !skipForNoUnreadUnchanged &&
      backfillTargetSeq !== undefined &&
      prevTrackedSeq !== undefined &&
      backfillTargetSeq > prevTrackedSeq + 1 &&
      (effectiveSuppressedSeq === undefined ||
        backfillTargetSeq > effectiveSuppressedSeq);

    // P2-5: Inherit earliest unfinished lower bound if a prior backfill in the
    // same scope is still in flight so intermediate messages (e.g. m3 when
    // 1->4 is preempted by human m6) are neither assumed cached nor skipped.
    const effectiveFromSeq =
      prevTrackedSeq !== undefined &&
      backfillInFlightRef.current?.scopeKey === scopeKey
        ? Math.min(prevTrackedSeq, backfillInFlightRef.current.fromSeq)
        : prevTrackedSeq;

    const cacheSnapshot =
      hasBackfillJump && agentActorId && resolvedTenantId
        ? readCachedRoomMessages(queryClient, resolvedTenantId, anotherMeRoomId)
        : undefined;
    const cacheCoversJump =
      hasBackfillJump &&
      backfillTargetSeq !== undefined &&
      effectiveFromSeq !== undefined &&
      doesCacheCoverSeqRange(
        cacheSnapshot,
        effectiveFromSeq,
        backfillTargetSeq,
        latestId,
        latestMessageRoomSeq,
      );

    const leaveSnapshotForState = scoped.wasHere
      ? readCachedRoomMessages(queryClient, resolvedTenantId, anotherMeRoomId)
      : undefined;

    const latestArrivalForEffect = anotherMeArrival({
      agentActorId,
      dismissedId:
        latest && (dismissedSet.has(latest.id) || latestSuppressedBySeq)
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

    const resolvedQuietWindows = scoped.activeHold
      ? appendQuietHoldWindow(
          scoped.quietHoldWindows,
          buildClosedQuietHoldWindow(scoped.activeHold, nowMs),
        )
      : scoped.quietHoldWindows;
    const effectLatestBlockedByQuiet = isCreatedDuringQuietHolds(
      latestCreatedAt,
      resolvedQuietWindows,
      nextClockOffsetMs,
    );

    setState((previous) => {
      const current =
        previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
      const resolvedClockOffset = sampleLiveClockOffsetMs(
        current.clockOffsetMs,
        liveTimestampSamples,
        nowMs,
      );
      let nextQuietHoldWindows = current.quietHoldWindows;
      let nextActiveHold = current.activeHold;
      if (current.activeHold) {
        const closedWindow = buildClosedQuietHoldWindow(
          current.activeHold,
          nowMs,
        );
        nextQuietHoldWindows = appendQuietHoldWindow(
          current.quietHoldWindows,
          closedWindow,
        );
        nextActiveHold = null;
      }
      const nextReadThroughSuppressed =
        readThroughSeq !== undefined &&
        (current.baselineReadThroughSeq === undefined ||
          readThroughSeq > current.baselineReadThroughSeq)
          ? readThroughSeq
          : undefined;
      const latestBlockedByClosedHold = isCreatedDuringQuietHolds(
        latestCreatedAt,
        nextQuietHoldWindows,
        resolvedClockOffset,
      );
      const nextSuppressed = maxSeq(
        current.suppressedSeq,
        nextReadThroughSuppressed,
        leaveSnapshotForState?.maxMessageRoomSeq,
        latestBlockedByClosedHold ? latestMessageRoomSeq : undefined,
      );
      const unsequencedBlockedId =
        latestBlockedByClosedHold &&
        latestId &&
        latestMessageRoomSeq === undefined
          ? latestId
          : undefined;
      const nextDismissed = appendDismissedIds(current.dismissedIds, [
        unsequencedBlockedId,
        ...(leaveSnapshotForState?.unsequencedHeadIds ?? []),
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
          clockOffsetMs: resolvedClockOffset,
          dismissedSet: currentDismissedSet,
          maxRoomSeq: backfillTargetSeq,
          minExclusiveSeq: maxSeq(
            effectiveFromSeq,
            current.baselineSeq,
            nextSuppressed,
          ),
          quietHoldWindows: nextQuietHoldWindows,
          roomId: anotherMeRoomId!,
          tenantId: resolvedTenantId,
        });
        if (cachedBackfill.length > 0) {
          nextQueued = mergeAnotherMeArrivalList(nextQueued, cachedBackfill);
        }
      }

      if (
        !latestBlockedByClosedHold &&
        latestArrivalForEffect &&
        !currentDismissedSet.has(latestArrivalForEffect.messageId) &&
        (nextSuppressed === undefined ||
          latestArrivalForEffect.roomSeq === undefined ||
          latestArrivalForEffect.roomSeq > nextSuppressed)
      ) {
        nextQueued = mergeAnotherMeArrivals(nextQueued, latestArrivalForEffect);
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
        nextQuietHoldWindows === current.quietHoldWindows &&
        resolvedClockOffset === current.clockOffsetMs &&
        current.wasHere === false &&
        current.lastLatestId === latestId &&
        current.lastLatestMessageSeq === latestMessageRoomSeq &&
        current.lastRoomUpdatedAt === roomUpdatedAt
      ) {
        return previous === current ? previous : current;
      }
      return {
        ...current,
        activeHold: nextActiveHold,
        clockOffsetMs: resolvedClockOffset,
        dismissedIds: nextDismissed,
        lastLatestId: latestId,
        lastLatestMessageSeq: latestMessageRoomSeq,
        lastRoomUpdatedAt: roomUpdatedAt,
        queued: nextQueued,
        quietHoldWindows: nextQuietHoldWindows,
        suppressedSeq: nextSuppressed,
        trackedSeq: nextTracked,
        wasHere: false,
      };
    });

    const alreadyRequested =
      lastBackfillRef.current?.scopeKey === scopeKey &&
      backfillTargetSeq !== undefined &&
      lastBackfillRef.current.seq >= backfillTargetSeq;

    if (
      !hasBackfillJump ||
      cacheCoversJump ||
      alreadyRequested ||
      effectLatestBlockedByQuiet ||
      !agentActorId ||
      !resolvedTenantId ||
      !anotherMeRoomId ||
      !client?.api?.GET ||
      backfillTargetSeq === undefined ||
      effectiveFromSeq === undefined
    ) {
      return;
    }

    const inheritedFromSeq = effectiveFromSeq;

    lastBackfillRef.current = { scopeKey, seq: backfillTargetSeq };
    cancelBackfill();
    const controller = new AbortController();
    backfillInFlightRef.current = {
      controller,
      fromSeq: inheritedFromSeq,
      scopeKey,
    };
    const requestGen = backfillGenRef.current;
    const seqGap = backfillTargetSeq - inheritedFromSeq;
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
        if (controller.signal.aborted || backfillGenRef.current !== requestGen)
          return;
        const liveScope = scopeRef.current;
        if (
          liveScope.scopeKey !== scopeKey ||
          liveScope.here ||
          liveScope.held
        ) {
          return;
        }
        const items = Array.isArray(page?.items)
          ? (page.items as readonly TeamHubMessage[])
          : [];
        if (items.length === 0) return;

        setState((previous) => {
          if (previous.scopeKey !== scopeKey || !previous.initialized) {
            return previous;
          }
          const advancedRt =
            liveScope.readThroughSeq !== undefined &&
            (previous.baselineReadThroughSeq === undefined ||
              liveScope.readThroughSeq > previous.baselineReadThroughSeq)
              ? liveScope.readThroughSeq
              : undefined;
          const eligible = filterBackfillMessages(items, {
            agentActorId: targetAgentActorId,
            clockOffsetMs: previous.clockOffsetMs,
            dismissedSet: new Set(previous.dismissedIds),
            maxRoomSeq: targetSeq,
            minExclusiveSeq: maxSeq(
              inheritedFromSeq,
              previous.baselineSeq,
              previous.suppressedSeq,
              advancedRt,
            ),
            quietHoldWindows: previous.quietHoldWindows,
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
        if (backfillInFlightRef.current?.controller === controller) {
          backfillInFlightRef.current = null;
        }
      });
  }, [
    agentActorId,
    anotherMeRoomId,
    cancelBackfill,
    client,
    dismissedSet,
    effectiveBackfillWatermarkSeq,
    effectiveRoomSeq,
    effectiveSuppressedSeq,
    hasRoom,
    held,
    here,
    latest,
    latestCreatedAt,
    latestId,
    latestMessageRoomSeq,
    latestSuppressedBySeq,
    queryClient,
    quietUntil,
    readThroughSeq,
    resolvedTenantId,
    roomUpdatedAt,
    scopeKey,
    scoped.activeHold,
    scoped.clockOffsetMs,
    scoped.initialized,
    scoped.lastLatestId,
    scoped.lastLatestMessageSeq,
    scoped.lastRoomUpdatedAt,
    scoped.quietHoldWindows,
    scoped.seenId,
    scoped.trackedSeq,
    scoped.wasHere,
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

  // F4: Clearing all arrivals aborts in-flight backfill and advances the
  // suppression watermark through current room seq so delayed responses or
  // evicted 4th+ cards never resurrect.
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
    setState((previous) =>
      reduceDismissAllScopeState(previous, {
        scopeKey,
        unsequencedIds,
        watermarkTarget,
      }),
    );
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
