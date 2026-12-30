import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { isRunWorking } from "@/features/teamhub/run-status";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubRoomQueuedMessage,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

import type { QueuedMessageCancelOutcome } from "../recovery-lingerx/queued-withdraw-recovery";
import {
  roomMessagesQueryKey,
  roomQueuedMessagesQueryKey,
  roomQueuedMessagesQueryOptions,
  roomRunStatusesQueryKey,
} from "../room-queries";
import { readRoomComposerDraft, type RoomDraftScope } from "../room-drafts";
import { draftQuoteIds, markWithdrawn } from "./retracted-quote-lingerx/quotes";
import { composerMessages } from "./composer.messages";

const EMPTY_QUEUED_MESSAGES: readonly TeamHubRoomQueuedMessage[] = [];
const EMPTY_RUN_STATUSES: readonly TeamHubRunStatus[] = [];

export type { QueuedMessageCancelOutcome };
export type QueuedMessagePendingAction = "steer" | "cancel";

/**
 * Tracks unclaimed queued Human conversation Messages for a Room or Thread
 * while at least one Agent Run is active, refreshing reactively on Run status
 * transitions without polling idle sessions.
 */
export function useRoomQueuedMessages({
  client,
  draftScope,
  enabled = true,
  roomId,
  runStatuses,
  tenantId,
}: {
  client: Pick<TeamHubClient, "api">;
  enabled?: boolean;
  draftScope?: RoomDraftScope;
  roomId: string;
  runStatuses: readonly TeamHubRunStatus[];
  tenantId: string;
}) {
  const queryClient = useQueryClient();
  const safeRunStatuses = useMemo(
    () => (Array.isArray(runStatuses) ? runStatuses : EMPTY_RUN_STATUSES),
    [runStatuses],
  );
  const hasWorkingRun = safeRunStatuses.some(isRunWorking);
  const hasRunningRun = safeRunStatuses.some(
    (status) => isRunWorking(status) && !status.queued,
  );
  const runStatusesSignature = useMemo(
    () =>
      safeRunStatuses
        .map(
          (status) =>
            `${status.id}:${status.status}:${status.queued ? 1 : 0}:${status.revision}:${status.replied ? 1 : 0}`,
        )
        .sort()
        .join("|"),
    [safeRunStatuses],
  );
  const canQuery =
    enabled &&
    Boolean(roomId) &&
    hasWorkingRun &&
    typeof client.api?.GET === "function";

  const query = useQuery({
    ...roomQueuedMessagesQueryOptions(client, tenantId, roomId),
    enabled: canQuery,
  });
  const previousSignatureRef = useRef(runStatusesSignature);
  useEffect(() => {
    if (previousSignatureRef.current === runStatusesSignature) return;
    previousSignatureRef.current = runStatusesSignature;
    if (!canQuery) return;
    void queryClient.invalidateQueries({
      queryKey: roomQueuedMessagesQueryKey(tenantId, roomId),
    });
  }, [canQuery, queryClient, roomId, runStatusesSignature, tenantId]);

  const activeRoomRef = useRef(roomId);
  const mountedRef = useRef(true);
  const pendingIdsRef = useRef<Set<string>>(new Set());
  const [pendingActionByMessageId, setPendingActionByMessageId] = useState<
    Readonly<Record<string, QueuedMessagePendingAction>>
  >({});
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    const pendingIds = pendingIdsRef.current;
    return () => {
      mountedRef.current = false;
      pendingIds.clear();
    };
  }, []);

  useEffect(() => {
    activeRoomRef.current = roomId;
    setActionError(null);
    setPendingActionByMessageId({});
  }, [roomId]);

  const items =
    canQuery && Array.isArray(query.data?.items)
      ? query.data.items
      : EMPTY_QUEUED_MESSAGES;

  // Hide a solitary idle-starting message (no active running Run yet) so a
  // normal first send in an idle Room does not flash the queue bar before claim.
  const visibleItems = useMemo(() => {
    if (items.length === 0) return EMPTY_QUEUED_MESSAGES;
    if (hasRunningRun || items.length > 1) return items;
    return items[0]?.can_steer ? items : EMPTY_QUEUED_MESSAGES;
  }, [hasRunningRun, items]);

  const refreshAfterMutation = useCallback(
    async (refreshMessages: boolean, targetRoomId: string) => {
      const invalidations = [
        queryClient.invalidateQueries({
          queryKey: roomQueuedMessagesQueryKey(tenantId, targetRoomId),
        }),
        queryClient.invalidateQueries({
          queryKey: roomRunStatusesQueryKey(tenantId, targetRoomId),
        }),
      ];
      if (refreshMessages) {
        invalidations.push(
          queryClient.invalidateQueries({
            queryKey: roomMessagesQueryKey(tenantId, targetRoomId),
          }),
        );
      }
      await Promise.all(invalidations);
    },
    [queryClient, tenantId],
  );

  const steerMessage = useCallback(
    async (messageId: string) => {
      const targetRoomId = roomId;
      if (!targetRoomId) return;
      const lockKey = `${targetRoomId}:${messageId}`;
      if (pendingIdsRef.current.has(lockKey)) return;
      pendingIdsRef.current.add(lockKey);
      setActionError(null);
      setPendingActionByMessageId((prev) => ({
        ...prev,
        [messageId]: "steer",
      }));
      try {
        const result = await teamHubData(
          client.api.POST(
            "/v0/rooms/{roomId}/queued-messages/{messageId}/steer",
            {
              params: { path: { roomId: targetRoomId, messageId } },
            },
          ),
        );
        if (mountedRef.current && activeRoomRef.current === targetRoomId) {
          if (result?.status === "already_claimed") {
            setActionError(
              translate(composerMessages.queuedMessageAlreadyClaimed),
            );
          } else if (result?.status === "not_running") {
            setActionError(translate(composerMessages.queuedMessageNotRunning));
          }
        }
        await refreshAfterMutation(result?.status === "steered", targetRoomId);
      } catch (cause) {
        if (mountedRef.current && activeRoomRef.current === targetRoomId) {
          setActionError(
            cause instanceof Error && cause.message.trim()
              ? cause.message
              : translate(composerMessages.queuedMessageActionFailed),
          );
        }
      } finally {
        pendingIdsRef.current.delete(lockKey);
        if (mountedRef.current && activeRoomRef.current === targetRoomId) {
          setPendingActionByMessageId((prev) => {
            if (!(messageId in prev)) return prev;
            const next = { ...prev };
            delete next[messageId];
            return next;
          });
        }
      }
    },
    [client, refreshAfterMutation, roomId],
  );

  const cancelMessage = useCallback(
    async (messageId: string): Promise<QueuedMessageCancelOutcome> => {
      const targetRoomId = roomId;
      if (!targetRoomId) return "failed";
      const lockKey = `${targetRoomId}:${messageId}`;
      if (pendingIdsRef.current.has(lockKey)) return "failed";
      pendingIdsRef.current.add(lockKey);
      setActionError(null);
      setPendingActionByMessageId((prev) => ({
        ...prev,
        [messageId]: "cancel",
      }));
      try {
        const result = await teamHubData(
          client.api.POST(
            "/v0/rooms/{roomId}/queued-messages/{messageId}/cancel",
            { params: { path: { roomId: targetRoomId, messageId } } },
          ),
        );
        // Do not append the withdrawn original straight back into the
        // reply being cleaned by the withdrawal notification.
        const quoting =
          draftScope &&
          draftQuoteIds(readRoomComposerDraft(draftScope)).includes(messageId);
        if (result?.status === "canceled")
          markWithdrawn(
            queryClient,
            { tenantId, roomId: targetRoomId },
            messageId,
          );
        if (!mountedRef.current || activeRoomRef.current !== targetRoomId) {
          await refreshAfterMutation(false, targetRoomId);
          return "stale_room";
        }
        if (result?.status === "already_claimed") {
          setActionError(
            translate(composerMessages.queuedMessageAlreadyClaimed),
          );
          await refreshAfterMutation(false, targetRoomId);
          return !mountedRef.current || activeRoomRef.current !== targetRoomId
            ? "stale_room"
            : "already_claimed";
        }
        await refreshAfterMutation(result?.status === "canceled", targetRoomId);
        if (!mountedRef.current || activeRoomRef.current !== targetRoomId) {
          return "stale_room";
        }
        return result?.status === "not_queued"
          ? "not_queued"
          : quoting
            ? "canceled_quote"
            : "canceled";
      } catch (cause) {
        if (!mountedRef.current || activeRoomRef.current !== targetRoomId) {
          return "stale_room";
        }
        setActionError(
          cause instanceof Error && cause.message.trim()
            ? cause.message
            : translate(composerMessages.queuedMessageActionFailed),
        );
        return "failed";
      } finally {
        pendingIdsRef.current.delete(lockKey);
        if (mountedRef.current && activeRoomRef.current === targetRoomId) {
          setPendingActionByMessageId((prev) => {
            if (!(messageId in prev)) return prev;
            const next = { ...prev };
            delete next[messageId];
            return next;
          });
        }
      }
    },
    [client, draftScope, refreshAfterMutation, roomId, queryClient, tenantId],
  );

  const dismissError = useCallback(() => setActionError(null), []);

  return {
    actionError,
    cancelMessage,
    dismissError,
    items,
    pendingActionByMessageId,
    steerMessage,
    visibleItems,
  };
}
