import {
  AlertCircleIcon,
  ArrowUpRight01Icon,
  BellOffIcon,
  Calendar03Icon,
  CheckmarkCircle02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import {
  computeTomorrowMorningIso,
  normalizeActionHomeFeed,
} from "@/features/action-home/action-home-model";
import {
  actionHomeFeedQueryKey,
  actionHomeFeedQueryOptions,
} from "@/features/action-home/action-home-queries";
import type { ActionHomeFeedResponse } from "@/features/action-home/types";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouInbox,
  TeamHubNeedsYouTrackingItem,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/date-format";

import { useInterfaceMode } from "../../../interface-mode/workspace-context";
import { SourceJumpLink } from "../../../source-jump-link";
import { SnoozePresetBar } from "../../action-center-items";
import { roomDisplayName } from "../../action-center-room-avatar";
import { actionCenterMessages as m } from "../../action-center.messages";
import { liveCenterLayoutMessages as lm } from "../../live-center-layout.messages";
import {
  resolveTrackingItemSourceLink,
  roomMessageHref,
} from "../../live-center-rows";
import {
  needsYouInboxQueryKey,
  normalizeNeedsYouInbox,
  type SnoozePresetId,
} from "../../use-needs-you-inbox";
import {
  ActivityPopoverComposer,
  type ActivityPopoverComposerSubmitPayload,
} from "../activity-popover-composer";
import {
  advanceTrackingItemRevisionFloor,
  beginTrackingItemAction,
  clearTrackingItemWindowExhausted,
  endTrackingItemAction,
  getTrackingItemGuardState,
  markTrackingItemConfirmedGone,
  markTrackingItemWindowExhausted,
  recordTrackingItemRejectedRevision,
  useTrackingItemGuardState,
} from "../activity-popover-drafts";
import {
  formatPopoverError,
  resolveTrackingRoomTarget,
} from "../activity-popover-types";
import { activityPopoverMessages as pm } from "../activity-popover.messages";
import { PopoverMessageTimeline } from "../popover-message-timeline";
import {
  buildPopoverRoomReplyPayload,
  sendPopoverRoomMessage,
  usePopoverRoomMessages,
} from "../use-popover-room-messages";

const ACTION_HOME_DEFAULT_LIMIT = 20;
const ACTION_HOME_MAX_LIMIT = 50;
const NEEDS_YOU_INBOX_LIMIT = 100;

/**
 * Per-tenant monotonic refresh generation guarding `setQueryData` writes from
 * `fetchAuthoritativeInboxTrackingItem` so a slow/late 409 refresh can NEVER
 * roll back a newer tracking revision (e.g. 7 -> 6) or clobber a concurrent
 * snooze/unsnooze update on another item.
 */
const inboxRefreshGenerationByTenant = new Map<string, number>();

function nextInboxRefreshGeneration(tenantId: string): number {
  const next = (inboxRefreshGenerationByTenant.get(tenantId) ?? 0) + 1;
  inboxRefreshGenerationByTenant.set(tenantId, next);
  return next;
}

function hasRegressedTrackingRevision(
  current: TeamHubNeedsYouInbox | undefined,
  incoming: TeamHubNeedsYouInbox,
): boolean {
  const currentItems = current?.due_tracking_items;
  const incomingItems = incoming.due_tracking_items;
  if (!currentItems?.length || !incomingItems?.length) return false;
  const incomingById = new Map<string, number>();
  for (const entry of incomingItems) {
    const rev = readInlineTrackingRevision(entry);
    if (rev !== undefined) incomingById.set(entry.id, rev);
  }
  for (const entry of currentItems) {
    const currentRev = readInlineTrackingRevision(entry);
    const incomingRev = incomingById.get(entry.id);
    if (
      currentRev !== undefined &&
      incomingRev !== undefined &&
      incomingRev < currentRev
    ) {
      return true;
    }
  }
  return false;
}

function isActionHomeFeedPossiblyTruncated(
  feed: ActionHomeFeedResponse | undefined,
  requestedLimit: number,
): boolean {
  if (!feed) return true;
  const items = feed.items;
  if (items.length >= requestedLimit) return true;
  if ((feed.counts?.total ?? 0) > items.length) return true;
  const trackingCount = items.filter((entry) =>
    Boolean(entry.tracking_item),
  ).length;
  if ((feed.counts?.due_followup ?? 0) > trackingCount) return true;
  return false;
}

function readInlineTrackingRevision(
  item: TeamHubNeedsYouTrackingItem,
): number | undefined {
  return typeof item.revision === "number" &&
    Number.isSafeInteger(item.revision) &&
    item.revision >= 1
    ? item.revision
    : undefined;
}

function maxDefinedNumber(
  ...values: ReadonlyArray<number | undefined>
): number | undefined {
  let best: number | undefined;
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      best = best === undefined ? value : Math.max(best, value);
    }
  }
  return best;
}

export interface TrackingPopoverViewProps {
  readonly activeRoomId?: string;
  readonly currentActorId?: string;
  readonly dictationRoomId?: string;
  readonly item: TeamHubNeedsYouTrackingItem;
  readonly itemKey: string;
  readonly nowMs: number;
  readonly onClose: () => void;
  readonly onNavigate: () => void;
  readonly onSnooze?: (preset: SnoozePresetId) => Promise<void>;
  readonly onUnsnooze?: () => Promise<void>;
  readonly pending?: boolean;
  /**
   * Authoritative membership from the unfiltered Needs You inbox when loaded.
   * Prevents falsely marking snoozed, filtered-out, or page-2+ follow-ups as
   * handled solely because they are absent from the top-20 Action Home slice.
   */
  readonly presentInInbox?: boolean;
  readonly roomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  readonly tenantId: string;
}

type TrackingErrorState =
  | {
      readonly error: unknown;
      readonly fallback: string;
      readonly kind: "error";
    }
  | { readonly kind: "message"; readonly text: string };

export function TrackingPopoverView({
  activeRoomId,
  currentActorId,
  dictationRoomId,
  item,
  itemKey,
  nowMs,
  onClose,
  onNavigate,
  onSnooze,
  onUnsnooze,
  pending,
  presentInInbox,
  roomsById,
  tenantId,
}: TrackingPopoverViewProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const interfaceMode = useInterfaceMode();
  const isSimpleMode = Boolean(interfaceMode?.simple);
  const snoozeTarget = item.content?.trim() || item.id;

  const [acting, setActing] = useState<"complete" | "reschedule" | null>(null);
  const [actionErrorState, setActionErrorState] =
    useState<TrackingErrorState | null>(null);
  const [conflictRevision, setConflictRevision] = useState<number | null>(null);
  const [feedLatchedGone, setFeedLatchedGone] = useState(false);
  const [windowLookupExhausted, setWindowLookupExhausted] = useState(false);
  const mountedRef = useRef(true);

  // Module-level cross-mount guards survive switching away and returning:
  // `confirmedGone` (from 404/complete) and `rejectedRevisionFloor` (from 409).
  const persistedGuard = useTrackingItemGuardState(tenantId, item.id);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setConflictRevision(null);
    setFeedLatchedGone(false);
    setWindowLookupExhausted(false);
    setActionErrorState(null);
  }, [item.id]);

  const inlineRevision = readInlineTrackingRevision(item);
  const hasServerInlineRevision = inlineRevision !== undefined;

  const actionHomeQuery = useQuery({
    ...actionHomeFeedQueryOptions(client, tenantId),
    enabled: !hasServerInlineRevision,
  });
  const actionHomeData = actionHomeQuery.data;
  const matchingDefaultItem = actionHomeData?.items.find(
    (entry) => entry.tracking_item?.tracking_item_id === item.id,
  );
  const defaultFeedTruncated = isActionHomeFeedPossiblyTruncated(
    actionHomeData,
    ACTION_HOME_DEFAULT_LIMIT,
  );

  // Legacy fallback only: when an older TeamHub server omits `revision` on
  // `due_tracking_items`, escalate to the 50-item Action Home window so
  // Mark done / Move to tomorrow resolve the real revision or cleanly exhaust
  // the 50-item window once instead of looping on GET [20, 50].
  const needsExpandedActionHome = Boolean(
    !hasServerInlineRevision &&
    !persistedGuard.confirmedGone &&
    !matchingDefaultItem &&
    Boolean(actionHomeData) &&
    actionHomeQuery.isFetched &&
    !actionHomeQuery.isError &&
    defaultFeedTruncated,
  );
  const expandedFeedQueryKey = [
    ...actionHomeFeedQueryKey(tenantId),
    "limit",
    ACTION_HOME_MAX_LIMIT,
  ] as const;
  const expandedActionHomeQuery = useQuery({
    enabled: needsExpandedActionHome,
    queryFn: async () => {
      const raw = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/action-home", {
          params: {
            path: { tenantId },
            query: { limit: ACTION_HOME_MAX_LIMIT },
          },
        }),
      );
      return normalizeActionHomeFeed(raw);
    },
    queryKey: expandedFeedQueryKey,
    retry: false,
    staleTime: 10_000,
  });

  const expandedData = expandedActionHomeQuery.data;
  const matchingExpandedItem = expandedData?.items.find(
    (entry) => entry.tracking_item?.tracking_item_id === item.id,
  );
  const matchingActionHomeItem = matchingDefaultItem ?? matchingExpandedItem;
  const feedRevision = maxDefinedNumber(
    matchingDefaultItem?.tracking_item?.revision,
    matchingExpandedItem?.tracking_item?.revision,
    inlineRevision,
  );

  // Determine whether the authoritative Action Home fetch we inspected is
  // complete (non-truncated).
  const activeFeed = needsExpandedActionHome ? expandedData : actionHomeData;
  const activeLimit = needsExpandedActionHome
    ? ACTION_HOME_MAX_LIMIT
    : ACTION_HOME_DEFAULT_LIMIT;
  const activeFeedFetched = needsExpandedActionHome
    ? expandedActionHomeQuery.isFetched
    : actionHomeQuery.isFetched;
  const activeFeedError = needsExpandedActionHome
    ? expandedActionHomeQuery.isError
    : actionHomeQuery.isError;
  const activeFeedTruncated = isActionHomeFeedPossiblyTruncated(
    activeFeed,
    activeLimit,
  );

  // Confirm absence ONLY when:
  // 1) Server confirmed 404 or complete (`persistedGuard.confirmedGone`), OR
  // 2) Unfiltered Needs You inbox loaded cleanly and no longer lists this item, OR
  // 3) Standalone view (no inbox info): item is unsnoozed, the widest checked
  //    Action Home feed succeeded without truncation, and the item is absent.
  // Intentionally never gate on `!isFetching` so background polling refetches
  // cannot flicker-unlock a confirmed-gone item.
  const confirmedAbsentFromFeed = Boolean(
    !item.snoozed &&
    presentInInbox !== true &&
    activeFeedFetched &&
    !activeFeedError &&
    Boolean(activeFeed) &&
    !activeFeedTruncated &&
    !matchingActionHomeItem,
  );

  useEffect(() => {
    if (confirmedAbsentFromFeed || presentInInbox === false) {
      setFeedLatchedGone(true);
      setConflictRevision(null);
    } else if (
      !persistedGuard.confirmedGone &&
      (Boolean(matchingActionHomeItem) || presentInInbox === true)
    ) {
      setFeedLatchedGone(false);
    }
  }, [
    confirmedAbsentFromFeed,
    matchingActionHomeItem,
    persistedGuard.confirmedGone,
    presentInInbox,
  ]);

  useEffect(() => {
    if (typeof feedRevision === "number" && feedRevision > 1) {
      advanceTrackingItemRevisionFloor(tenantId, item.id, feedRevision);
    }
  }, [feedRevision, item.id, tenantId]);

  const isItemUnavailable =
    persistedGuard.confirmedGone ||
    feedLatchedGone ||
    presentInInbox === false ||
    confirmedAbsentFromFeed;

  const rejectedFloor = persistedGuard.rejectedRevisionFloor;

  // Always pick the newest authoritative revision across the live feed and any
  // conflict/mutation receipt, strictly rejecting any revision <= a revision
  // already rejected with 409 (persisted monotonically across unmount/remount).
  // Never guess 1.
  const candidateRevision = isItemUnavailable
    ? undefined
    : feedRevision !== undefined && conflictRevision !== null
      ? Math.max(feedRevision, conflictRevision)
      : (feedRevision ?? conflictRevision ?? undefined);
  const resolvedRevision =
    candidateRevision !== undefined &&
    (rejectedFloor === null || candidateRevision > rejectedFloor)
      ? candidateRevision
      : undefined;
  const revisionLoading =
    resolvedRevision === undefined &&
    !isItemUnavailable &&
    ((!hasServerInlineRevision && actionHomeQuery.isPending) ||
      (needsExpandedActionHome && expandedActionHomeQuery.isPending));

  // TeamHub's public Action Home endpoint caps `limit` at 50 while the Needs
  // You inbox lists up to 100 due follow-ups without inline `revision`. Once
  // the 50-item window has been checked cleanly (or the full non-truncated
  // feed excludes a snoozed/inbox item) and this item still lacks a revision,
  // persist `windowExhausted` in `trackingItemGuards` independently of whether
  // a stale/rejected row later appears in cache. Cleared ONLY when the server
  // returns a revision strictly above `rejectedRevisionFloor`.
  const freshWindowExhausted = Boolean(
    !isItemUnavailable &&
    resolvedRevision === undefined &&
    !matchingActionHomeItem &&
    inlineRevision === undefined &&
    ((expandedActionHomeQuery.isFetched &&
      !expandedActionHomeQuery.isError &&
      Boolean(expandedData)) ||
      (!defaultFeedTruncated &&
        actionHomeQuery.isFetched &&
        !actionHomeQuery.isError &&
        Boolean(actionHomeData) &&
        (presentInInbox === true || item.snoozed))),
  );

  useEffect(() => {
    if (resolvedRevision !== undefined) {
      setWindowLookupExhausted(false);
      clearTrackingItemWindowExhausted(tenantId, item.id, resolvedRevision);
    } else if (freshWindowExhausted) {
      markTrackingItemWindowExhausted(tenantId, item.id);
    }
  }, [freshWindowExhausted, item.id, resolvedRevision, tenantId]);

  const outsideActionHomeWindow = Boolean(
    !isItemUnavailable &&
    resolvedRevision === undefined &&
    (persistedGuard.windowExhausted ||
      windowLookupExhausted ||
      freshWindowExhausted),
  );

  const outsideWindowCopy = item.snoozed
    ? t(pm.trackingOutsideWindowSnoozedHint)
    : t(pm.trackingOutsideWindowHint);

  const actionBusy = acting !== null || persistedGuard.inFlightAction !== null;

  const actionError =
    actionErrorState === null
      ? null
      : actionErrorState.kind === "message"
        ? actionErrorState.text
        : formatPopoverError(
            actionErrorState.error,
            actionErrorState.fallback,
            isSimpleMode,
          );

  const roomTarget = resolveTrackingRoomTarget(
    item.source_ref,
    roomsById,
    tenantId,
  );
  const resolvedRoomTarget =
    roomTarget?.kind === "resolved" ? roomTarget : null;
  const unresolvedThreadTarget =
    roomTarget?.kind === "unresolved_thread" ? roomTarget : null;
  const invalidSourceTarget =
    roomTarget?.kind === "invalid_target" ? roomTarget : null;
  const targetRoom = resolvedRoomTarget
    ? roomsById.get(resolvedRoomTarget.roomId)
    : undefined;
  const sourceLink = invalidSourceTarget
    ? null
    : resolveTrackingItemSourceLink(item.source_ref, tenantId, roomsById);
  const unresolvedThreadHref = unresolvedThreadTarget
    ? roomMessageHref(
        tenantId,
        unresolvedThreadTarget.parentRoomId,
        unresolvedThreadTarget.messageId,
        roomsById,
        unresolvedThreadTarget.threadRootId,
      )
    : null;

  const contextMessages = usePopoverRoomMessages({
    activeRoomId,
    aroundMessageId: resolvedRoomTarget?.messageId,
    enabled: Boolean(resolvedRoomTarget?.roomId),
    limit: 16,
    roomId: resolvedRoomTarget?.roomId,
    tenantId,
    windowSize: 5,
  });

  const dueLabel =
    item.due_text ||
    (item.due_at ? formatDateTime(item.due_at, undefined, locale) : "");
  const kindLabel =
    item.kind === "question"
      ? t(m.trackingKindQuestion)
      : item.kind === "meeting"
        ? t(m.trackingKindMeeting)
        : t(m.trackingKindTodo);

  /**
   * Refetches the full 100-item Needs You inbox to obtain an authoritative
   * inline `revision` when the server supports `due_tracking_items[].revision`
   * (covering items #51–#100 and snoozed items without Action Home's 50-cap).
   *
   * Strictly checks request generation and TanStack Query cache timestamps /
   * revision monotonicity before writing to cache so a late 409 refresh can
   * NEVER roll back a newer revision (e.g. 7 -> 6) or overwrite a concurrent
   * snooze/unsnooze change on another item.
   */
  async function fetchAuthoritativeInboxTrackingItem(): Promise<
    | { readonly error: unknown; readonly kind: "error" }
    | { readonly kind: "gone" }
    | { readonly kind: "legacy_no_revision" }
    | { readonly kind: "revision"; readonly revision: number }
    | { readonly kind: "window_exhausted" }
  > {
    const inboxKey = needsYouInboxQueryKey(tenantId);
    const beforeState =
      queryClient.getQueryState<TeamHubNeedsYouInbox>(inboxKey);
    const beforeUpdateCount = beforeState?.dataUpdateCount ?? 0;
    const beforeUpdatedAt = beforeState?.dataUpdatedAt ?? 0;
    const beforeGeneratedAt = beforeState?.data?.generated_at
      ? Date.parse(beforeState.data.generated_at)
      : Number.NaN;
    const requestGen = nextInboxRefreshGeneration(tenantId);

    try {
      const raw = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/inbox/needs-you", {
          params: {
            path: { tenantId },
            query: { include_snoozed: true, limit: NEEDS_YOU_INBOX_LIMIT },
          },
        }),
      );
      const normalized = normalizeNeedsYouInbox(raw);

      const currentState =
        queryClient.getQueryState<TeamHubNeedsYouInbox>(inboxKey);
      const currentUpdateCount = currentState?.dataUpdateCount ?? 0;
      const currentUpdatedAt = currentState?.dataUpdatedAt ?? 0;
      const incomingGeneratedAt = normalized.generated_at
        ? Date.parse(normalized.generated_at)
        : Number.NaN;
      const supersededByNewerRefresh =
        inboxRefreshGenerationByTenant.get(tenantId) !== requestGen;
      const cacheUpdatedWhileInFlight =
        currentUpdateCount !== beforeUpdateCount ||
        currentUpdatedAt > beforeUpdatedAt ||
        currentState?.fetchStatus === "fetching";
      const generatedAtRegressed =
        Number.isFinite(beforeGeneratedAt) &&
        Number.isFinite(incomingGeneratedAt) &&
        incomingGeneratedAt < beforeGeneratedAt;
      const revisionRegressed = hasRegressedTrackingRevision(
        currentState?.data,
        normalized,
      );

      const isStaleResponse =
        supersededByNewerRefresh ||
        cacheUpdatedWhileInFlight ||
        generatedAtRegressed ||
        revisionRegressed;

      if (!isStaleResponse) {
        queryClient.setQueryData(inboxKey, normalized);
      }

      // When a fresher cache snapshot already superseded this late response,
      // read from the fresher cache snapshot so callers never adopt a rolled-
      // back revision (and never mutate the fresher cache).
      const authoritativeInbox =
        isStaleResponse && currentState?.data ? currentState.data : normalized;
      const items = authoritativeInbox.due_tracking_items ?? [];
      const match = items.find((entry) => entry.id === item.id);
      if (!match) {
        return items.length < NEEDS_YOU_INBOX_LIMIT
          ? { kind: "gone" }
          : { kind: "window_exhausted" };
      }
      const freshRev = readInlineTrackingRevision(match);
      if (freshRev === undefined) {
        return { kind: "legacy_no_revision" };
      }
      return { kind: "revision", revision: freshRev };
    } catch (error) {
      return { error, kind: "error" };
    }
  }

  /**
   * Refetches Action Home to obtain an authoritative revision, escalating from
   * limit=20 to limit=50 whenever the item is absent from a truncated 20-item
   * slice. Strictly returns `{ kind: "error" }` on HTTP failure instead of
   * reading stale cached TanStack Query data.
   */
  async function fetchAuthoritativeActionHome(): Promise<
    | { readonly error: unknown; readonly kind: "error" }
    | {
        readonly feed: ActionHomeFeedResponse;
        readonly kind: "ok";
        readonly limit: number;
      }
  > {
    const refreshed20 = await actionHomeQuery.refetch();
    if (refreshed20.isError || !refreshed20.data) {
      return { error: refreshed20.error, kind: "error" };
    }
    const found20 = refreshed20.data.items.find(
      (entry) => entry.tracking_item?.tracking_item_id === item.id,
    );
    if (
      found20 ||
      !isActionHomeFeedPossiblyTruncated(
        refreshed20.data,
        ACTION_HOME_DEFAULT_LIMIT,
      )
    ) {
      return {
        feed: refreshed20.data,
        kind: "ok",
        limit: ACTION_HOME_DEFAULT_LIMIT,
      };
    }

    try {
      const raw50 = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/action-home", {
          params: {
            path: { tenantId },
            query: { limit: ACTION_HOME_MAX_LIMIT },
          },
        }),
      );
      const normalized50 = normalizeActionHomeFeed(raw50);
      queryClient.setQueryData(expandedFeedQueryKey, normalized50);
      return {
        feed: normalized50,
        kind: "ok",
        limit: ACTION_HOME_MAX_LIMIT,
      };
    } catch (error) {
      return { error, kind: "error" };
    }
  }

  async function runTrackingAction(action: "complete" | "reschedule") {
    const startGuard = getTrackingItemGuardState(tenantId, item.id);
    if (
      acting ||
      isItemUnavailable ||
      outsideActionHomeWindow ||
      startGuard.confirmedGone ||
      startGuard.inFlightAction !== null ||
      (startGuard.windowExhausted && resolvedRevision === undefined)
    ) {
      return;
    }
    if (!beginTrackingItemAction(tenantId, item.id, action)) return;
    setActing(action);
    setActionErrorState(null);
    let sentRevision: number | undefined = resolvedRevision;
    try {
      let revision = resolvedRevision;
      if (revision === undefined) {
        let useActionHomeFallback = !hasServerInlineRevision;
        if (hasServerInlineRevision) {
          const inboxRefreshed = await fetchAuthoritativeInboxTrackingItem();
          const postRefreshGuard = getTrackingItemGuardState(tenantId, item.id);
          if (postRefreshGuard.confirmedGone) {
            if (mountedRef.current) {
              setConflictRevision(null);
              setActionErrorState({
                kind: "message",
                text: t(pm.trackingItemGoneHint),
              });
            }
            return;
          }
          if (!mountedRef.current) return;
          if (inboxRefreshed.kind === "legacy_no_revision") {
            useActionHomeFallback = true;
          } else if (inboxRefreshed.kind === "revision") {
            const freshFloor = postRefreshGuard.rejectedRevisionFloor;
            if (freshFloor === null || inboxRefreshed.revision > freshFloor) {
              revision = inboxRefreshed.revision;
              clearTrackingItemWindowExhausted(tenantId, item.id, revision);
              advanceTrackingItemRevisionFloor(tenantId, item.id, revision);
            } else {
              setActionErrorState({
                kind: "message",
                text: t(pm.trackingRefreshFailedHint),
              });
              return;
            }
          } else if (inboxRefreshed.kind === "gone") {
            setFeedLatchedGone(true);
            setConflictRevision(null);
            setActionErrorState({
              kind: "message",
              text: t(pm.trackingItemGoneHint),
            });
            return;
          } else if (inboxRefreshed.kind === "window_exhausted") {
            markTrackingItemWindowExhausted(tenantId, item.id);
            setWindowLookupExhausted(true);
            setActionErrorState(null);
            return;
          } else {
            setActionErrorState({
              kind: "message",
              text:
                postRefreshGuard.rejectedRevisionFloor !== null
                  ? t(pm.trackingRefreshFailedHint)
                  : t(pm.trackingRevisionMissingHint),
            });
            return;
          }
        }

        if (revision === undefined && useActionHomeFallback) {
          const refreshed = await fetchAuthoritativeActionHome();
          const postRefreshGuard = getTrackingItemGuardState(tenantId, item.id);
          if (postRefreshGuard.confirmedGone) {
            if (mountedRef.current) {
              setConflictRevision(null);
              setActionErrorState({
                kind: "message",
                text: t(pm.trackingItemGoneHint),
              });
            }
            return;
          }
          if (!mountedRef.current) return;
          if (refreshed.kind === "error") {
            setActionErrorState({
              kind: "message",
              text:
                postRefreshGuard.rejectedRevisionFloor !== null
                  ? t(pm.trackingRefreshFailedHint)
                  : t(pm.trackingRevisionMissingHint),
            });
            return;
          }
          const freshMatch = refreshed.feed.items.find(
            (entry) => entry.tracking_item?.tracking_item_id === item.id,
          );
          const freshRev = freshMatch?.tracking_item?.revision;
          const freshFloor = postRefreshGuard.rejectedRevisionFloor;
          if (
            typeof freshRev === "number" &&
            (freshFloor === null || freshRev > freshFloor)
          ) {
            revision = freshRev;
            clearTrackingItemWindowExhausted(tenantId, item.id, freshRev);
            advanceTrackingItemRevisionFloor(tenantId, item.id, freshRev);
          } else if (typeof freshRev === "number") {
            setActionErrorState({
              kind: "message",
              text: t(pm.trackingRefreshFailedHint),
            });
            return;
          } else {
            if (
              !isActionHomeFeedPossiblyTruncated(
                refreshed.feed,
                refreshed.limit,
              ) &&
              !item.snoozed &&
              presentInInbox !== true
            ) {
              setFeedLatchedGone(true);
              setConflictRevision(null);
              setActionErrorState({
                kind: "message",
                text: t(pm.trackingItemGoneHint),
              });
            } else if (
              refreshed.limit >= ACTION_HOME_MAX_LIMIT ||
              presentInInbox === true ||
              item.snoozed
            ) {
              markTrackingItemWindowExhausted(tenantId, item.id);
              setWindowLookupExhausted(true);
              setActionErrorState(null);
            } else {
              setActionErrorState({
                kind: "message",
                text: t(pm.trackingRevisionMissingHint),
              });
            }
            return;
          }
        }
        if (revision === undefined) return;
      }

      // Final synchronous guard check immediately before POST /act so a
      // concurrent 404 or monotonic floor update during any prior await can
      // NEVER let a stale or gone revision slip through.
      const prePostGuard = getTrackingItemGuardState(tenantId, item.id);
      if (prePostGuard.confirmedGone) {
        if (mountedRef.current) {
          setConflictRevision(null);
          setActionErrorState({
            kind: "message",
            text: t(pm.trackingItemGoneHint),
          });
        }
        return;
      }
      if (
        prePostGuard.rejectedRevisionFloor !== null &&
        revision <= prePostGuard.rejectedRevisionFloor
      ) {
        if (mountedRef.current) {
          setConflictRevision(null);
          setActionErrorState({
            kind: "message",
            text: t(pm.trackingRefreshFailedHint),
          });
        }
        return;
      }

      sentRevision = revision;
      const updated = await teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
          {
            body:
              action === "reschedule"
                ? {
                    action: "reschedule",
                    due_at: computeTomorrowMorningIso(),
                    expected_revision: revision,
                  }
                : {
                    action: "complete",
                    expected_revision: revision,
                  },
            params: {
              path: {
                tenantId,
                trackingItemId: item.id,
              },
            },
          },
        ),
      );
      if (typeof updated?.revision === "number") {
        advanceTrackingItemRevisionFloor(tenantId, item.id, updated.revision);
        if (mountedRef.current) {
          setConflictRevision(updated.revision);
        }
      } else {
        recordTrackingItemRejectedRevision(tenantId, item.id, revision);
      }
      if (action === "complete") {
        markTrackingItemConfirmedGone(tenantId, item.id);
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: needsYouInboxQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: actionHomeFeedQueryKey(tenantId),
        }),
      ]);
      showToast({
        message:
          action === "complete"
            ? t(pm.markDoneSuccess)
            : t(pm.moveToTomorrowSuccess),
        tone: "neutral",
      });
      if (action === "complete" && mountedRef.current) {
        onClose();
      }
    } catch (error) {
      if (error instanceof TeamHubError && error.status === 404) {
        markTrackingItemConfirmedGone(tenantId, item.id);
        void queryClient.invalidateQueries({
          queryKey: needsYouInboxQueryKey(tenantId),
        });
        if (mountedRef.current) {
          setConflictRevision(null);
          setActionErrorState({
            kind: "message",
            text: t(pm.trackingItemGoneHint),
          });
        }
        return;
      }
      if (error instanceof TeamHubError && error.status === 409) {
        const rejectedRev = sentRevision ?? 0;
        recordTrackingItemRejectedRevision(tenantId, item.id, rejectedRev);
        if (mountedRef.current) {
          setConflictRevision(null);
        }
        if (hasServerInlineRevision) {
          const inboxRefreshed = await fetchAuthoritativeInboxTrackingItem();
          void queryClient.invalidateQueries({
            queryKey: actionHomeFeedQueryKey(tenantId),
          });
          const latestGuard = getTrackingItemGuardState(tenantId, item.id);
          if (latestGuard.confirmedGone) {
            if (mountedRef.current) {
              setConflictRevision(null);
              setActionErrorState({
                kind: "message",
                text: t(pm.trackingItemGoneHint),
              });
            }
            return;
          }
          if (inboxRefreshed.kind !== "legacy_no_revision") {
            const effectiveFloor = Math.max(
              rejectedRev,
              latestGuard.rejectedRevisionFloor ?? 0,
            );
            if (
              inboxRefreshed.kind === "revision" &&
              inboxRefreshed.revision > effectiveFloor
            ) {
              clearTrackingItemWindowExhausted(
                tenantId,
                item.id,
                inboxRefreshed.revision,
              );
              advanceTrackingItemRevisionFloor(
                tenantId,
                item.id,
                inboxRefreshed.revision,
              );
              if (mountedRef.current) {
                setConflictRevision(inboxRefreshed.revision);
                setActionErrorState({
                  kind: "message",
                  text: t(pm.trackingConflictRefreshedHint),
                });
              }
            } else if (!mountedRef.current) {
              return;
            } else if (inboxRefreshed.kind === "gone") {
              setFeedLatchedGone(true);
              setActionErrorState({
                kind: "message",
                text: t(pm.trackingItemGoneHint),
              });
            } else if (inboxRefreshed.kind === "window_exhausted") {
              markTrackingItemWindowExhausted(tenantId, item.id);
              setWindowLookupExhausted(true);
              setActionErrorState(null);
            } else {
              setActionErrorState({
                kind: "message",
                text: t(pm.trackingRefreshFailedHint),
              });
            }
            return;
          }
        }
        const refreshed = await fetchAuthoritativeActionHome();
        void queryClient.invalidateQueries({
          queryKey: needsYouInboxQueryKey(tenantId),
        });
        const latestGuard = getTrackingItemGuardState(tenantId, item.id);
        if (latestGuard.confirmedGone) {
          if (mountedRef.current) {
            setConflictRevision(null);
            setActionErrorState({
              kind: "message",
              text: t(pm.trackingItemGoneHint),
            });
          }
          return;
        }
        if (refreshed.kind === "error") {
          if (mountedRef.current) {
            setActionErrorState({
              kind: "message",
              text: t(pm.trackingRefreshFailedHint),
            });
          }
          return;
        }
        const freshMatch = refreshed.feed.items.find(
          (entry) => entry.tracking_item?.tracking_item_id === item.id,
        );
        const freshRev = freshMatch?.tracking_item?.revision;
        const effectiveFloor = Math.max(
          rejectedRev,
          latestGuard.rejectedRevisionFloor ?? 0,
        );
        if (typeof freshRev === "number" && freshRev > effectiveFloor) {
          clearTrackingItemWindowExhausted(tenantId, item.id, freshRev);
          advanceTrackingItemRevisionFloor(tenantId, item.id, freshRev);
          if (mountedRef.current) {
            setConflictRevision(freshRev);
            setActionErrorState({
              kind: "message",
              text: t(pm.trackingConflictRefreshedHint),
            });
          }
        } else if (!mountedRef.current) {
          return;
        } else if (typeof freshRev === "number") {
          setActionErrorState({
            kind: "message",
            text: t(pm.trackingRefreshFailedHint),
          });
        } else if (
          !isActionHomeFeedPossiblyTruncated(refreshed.feed, refreshed.limit) &&
          !item.snoozed &&
          presentInInbox !== true
        ) {
          setFeedLatchedGone(true);
          setActionErrorState({
            kind: "message",
            text: t(pm.trackingItemGoneHint),
          });
        } else if (
          refreshed.limit >= ACTION_HOME_MAX_LIMIT ||
          presentInInbox === true ||
          item.snoozed
        ) {
          markTrackingItemWindowExhausted(tenantId, item.id);
          setWindowLookupExhausted(true);
          setActionErrorState(null);
        } else {
          setActionErrorState({
            kind: "message",
            text: t(pm.trackingRevisionMissingHint),
          });
        }
        return;
      }
      if (!mountedRef.current) return;
      setActionErrorState({
        error,
        fallback: t(pm.trackingActionFailed),
        kind: "error",
      });
    } finally {
      endTrackingItemAction(tenantId, item.id);
      if (mountedRef.current) {
        setActing(null);
      }
    }
  }

  async function handleReplySubmit(
    payload: ActivityPopoverComposerSubmitPayload,
  ) {
    if (isItemUnavailable || !resolvedRoomTarget?.roomId) return;
    const destinationRoomId = payload.targetRoomId ?? resolvedRoomTarget.roomId;
    if (destinationRoomId !== resolvedRoomTarget.roomId) return;
    const contextMessageIds = resolvedRoomTarget.messageId
      ? [resolvedRoomTarget.messageId]
      : undefined;
    const { body, mentions } = buildPopoverRoomReplyPayload({
      body: payload.body,
      hasContextMessage: Boolean(contextMessageIds?.length),
      preferredAgent: targetRoom?.direct_peer,
      room: targetRoom,
    });
    const idempotencyKey = payload.resolveIdempotencyKey({
      attachmentIds: payload.attachments.map((att) => att.clientId),
      body,
      contextMessageIds,
      kind: "room_message",
      mentionIds: mentions.map((mention) => mention.id),
      targetId: resolvedRoomTarget.roomId,
    });
    await sendPopoverRoomMessage({
      attachments: payload.attachments,
      body,
      client,
      contextMessageIds,
      idempotencyKey,
      mentions,
      queryClient,
      roomId: resolvedRoomTarget.roomId,
      tenantId,
    });
    showToast({ message: t(pm.replySentToast), tone: "neutral" });
    void contextMessages.refetch();
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="activity-popover-tracking-view"
    >
      <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Icon
              className={cn(
                "shrink-0",
                item.overdue && !item.snoozed
                  ? "text-app-danger"
                  : "text-app-warning",
              )}
              icon={AlertCircleIcon}
              size={14}
            />
            <StatusPill tone="neutral">{kindLabel}</StatusPill>
            {item.overdue && !item.snoozed ? (
              <StatusPill tone="danger">{t(m.trackingOverdueBadge)}</StatusPill>
            ) : null}
            {item.snoozed && item.snoozed_until ? (
              <StatusPill tone="neutral">
                {t(m.snoozedUntil, {
                  time: formatDateTime(item.snoozed_until, undefined, locale),
                })}
              </StatusPill>
            ) : null}
            {dueLabel ? (
              <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">
                {t(pm.trackingDueAt, { time: dueLabel })}
              </span>
            ) : null}
          </div>

          <h3 className="text-[16px] leading-6 font-semibold tracking-[-0.01em] text-foreground [overflow-wrap:anywhere]">
            {item.content}
          </h3>

          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <button
              className="inline-flex h-7.5 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
              data-testid="activity-popover-tracking-complete"
              disabled={
                actionBusy ||
                revisionLoading ||
                isItemUnavailable ||
                outsideActionHomeWindow
              }
              onClick={() => void runTrackingAction("complete")}
              type="button"
            >
              <Icon icon={CheckmarkCircle02Icon} size={13} />
              <span>{t(pm.markDone)}</span>
            </button>

            <button
              className="inline-flex h-7.5 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
              data-testid="activity-popover-tracking-reschedule"
              disabled={
                actionBusy ||
                revisionLoading ||
                isItemUnavailable ||
                outsideActionHomeWindow
              }
              onClick={() => void runTrackingAction("reschedule")}
              type="button"
            >
              <Icon icon={Calendar03Icon} size={13} />
              <span>{t(pm.moveToTomorrow)}</span>
            </button>

            {item.snoozed && onUnsnooze ? (
              <button
                aria-label={t(lm.rowAction, {
                  action: t(m.unsnooze),
                  target: snoozeTarget,
                })}
                className="inline-flex h-7.5 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50"
                disabled={pending || actionBusy || isItemUnavailable}
                onClick={() => void onUnsnooze()}
                type="button"
              >
                <Icon icon={BellOffIcon} size={12} />
                <span>{t(m.unsnooze)}</span>
              </button>
            ) : !item.snoozed && onSnooze ? (
              <SnoozePresetBar
                disabled={pending || actionBusy || isItemUnavailable}
                onSnooze={onSnooze}
                targetLabel={snoozeTarget}
              />
            ) : null}

            {sourceLink && !roomTarget ? (
              sourceLink.external ? (
                <a
                  className="ml-auto inline-flex h-7.5 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  href={sourceLink.href}
                  onClick={onNavigate}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  <span>{t(pm.openSource)}</span>
                  <Icon icon={ArrowUpRight01Icon} size={12} />
                </a>
              ) : (
                <SourceJumpLink
                  className="ml-auto inline-flex h-7.5 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  onNavigate={onNavigate}
                  to={sourceLink.href}
                >
                  <span>{t(pm.openSource)}</span>
                  <Icon icon={ArrowUpRight01Icon} size={12} />
                </SourceJumpLink>
              )
            ) : null}
          </div>

          {outsideActionHomeWindow ? (
            <p
              className="rounded-lg border border-border bg-app-surface-soft px-3 py-2 text-xs text-muted-foreground"
              data-testid="activity-popover-tracking-window-limit"
              role="status"
            >
              {outsideWindowCopy}
            </p>
          ) : actionError ? (
            <p
              className="rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
              data-testid="activity-popover-tracking-error"
              role="alert"
            >
              {actionError}
            </p>
          ) : isItemUnavailable ? (
            <p
              className="rounded-lg border border-border bg-app-surface-soft px-3 py-2 text-xs text-muted-foreground"
              data-testid="activity-popover-tracking-gone"
              role="status"
            >
              {t(pm.trackingItemGoneHint)}
            </p>
          ) : null}
        </div>

        {invalidSourceTarget ? (
          <div
            className="rounded-xl border border-app-warning/40 bg-(--app-status-warning-surface) px-3.5 py-3 text-xs text-(--app-status-warning-text)"
            data-testid="activity-popover-tracking-source-invalid"
            role="status"
          >
            <p className="leading-5">{t(pm.trackingSourceInvalidHint)}</p>
          </div>
        ) : null}

        {unresolvedThreadTarget && unresolvedThreadHref ? (
          <div
            className="flex flex-col gap-2 rounded-xl border border-app-warning/40 bg-(--app-status-warning-surface) px-3.5 py-3 text-xs text-(--app-status-warning-text)"
            data-testid="activity-popover-tracking-thread-unresolved"
            role="status"
          >
            <p className="leading-5">{t(pm.trackingThreadUnresolvedHint)}</p>
            <div>
              <SourceJumpLink
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                onNavigate={onNavigate}
                to={unresolvedThreadHref}
              >
                <span>{t(pm.openInChat)}</span>
                <Icon icon={ArrowUpRight01Icon} size={12} />
              </SourceJumpLink>
            </div>
          </div>
        ) : null}

        {resolvedRoomTarget ? (
          <section
            aria-label={t(pm.conversationContextHeading)}
            className="flex flex-col gap-2"
          >
            <h4 className="text-xs font-medium text-muted-foreground">
              {t(pm.conversationContextHeading)}
            </h4>
            {contextMessages.isPending &&
            contextMessages.messages.length === 0 ? (
              <p className="text-xs text-muted-foreground" role="status">
                {t(commonMessages.loading)}
              </p>
            ) : (
              <PopoverMessageTimeline
                currentActorId={currentActorId}
                emptyLabel={t(pm.noRecentMessages)}
                highlightMessageId={resolvedRoomTarget.messageId}
                messages={contextMessages.messages}
                nowMs={nowMs}
                tenantId={tenantId}
              />
            )}
          </section>
        ) : null}
      </div>

      {resolvedRoomTarget ? (
        <ActivityPopoverComposer
          attachmentRoomId={
            isItemUnavailable ? undefined : resolvedRoomTarget.roomId
          }
          canSendToRoom={!isItemUnavailable}
          dictationRoomId={
            isItemUnavailable
              ? undefined
              : (dictationRoomId ?? resolvedRoomTarget.roomId)
          }
          disabled={isItemUnavailable}
          helperHint={
            isItemUnavailable
              ? t(pm.trackingItemGoneHint)
              : t(pm.composerReplyToChatHint, {
                  target: targetRoom
                    ? roomDisplayName(targetRoom)
                    : t(pm.assistantFallback),
                })
          }
          itemKey={itemKey}
          onSubmit={handleReplySubmit}
          placeholder={
            isItemUnavailable
              ? t(pm.trackingItemGoneHint)
              : t(pm.composerPlaceholderChat)
          }
          targetRoomId={
            isItemUnavailable ? undefined : resolvedRoomTarget.roomId
          }
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}
