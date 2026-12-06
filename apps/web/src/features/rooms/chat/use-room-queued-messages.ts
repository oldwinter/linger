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

import {
  roomMessagesQueryKey,
  roomQueuedMessagesQueryKey,
  roomQueuedMessagesQueryOptions,
  roomRunStatusesQueryKey,
} from "../room-queries";
import { composerMessages } from "./composer.messages";

const EMPTY_QUEUED_MESSAGES: readonly TeamHubRoomQueuedMessage[] = [];

export type QueuedMessagePendingAction = "steer" | "cancel";

/**
 * Tracks unclaimed queued Human conversation Messages for a Room or Thread
 * while at least one Agent Run is active, refreshing reactively on Run status
 * transitions without polling idle sessions.
 */
export function useRoomQueuedMessages({
  client,
  enabled = true,
  roomId,
  runStatuses,
  tenantId,
}: {
  client: Pick<TeamHubClient, "api">;
  enabled?: boolean;
  roomId: string;
  runStatuses: readonly TeamHubRunStatus[];
  tenantId: string;
}) {
  const queryClient = useQueryClient();
  const hasWorkingRun = runStatuses.some(isRunWorking);
  const hasRunningRun = runStatuses.some(
    (status) => isRunWorking(status) && !status.queued,
  );
  const runStatusesSignature = useMemo(
    () =>
      runStatuses
        .map(
          (status) =>
            `${status.id}:${status.status}:${status.queued ? 1 : 0}:${status.revision}:${status.replied ? 1 : 0}`,
        )
        .sort()
        .join("|"),
    [runStatuses],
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

  const [pendingActionByMessageId, setPendingActionByMessageId] = useState<
    Readonly<Record<string, QueuedMessagePendingAction>>
  >({});
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setActionError(null);
    setPendingActionByMessageId({});
  }, [roomId]);

  const items = canQuery
    ? (query.data?.items ?? EMPTY_QUEUED_MESSAGES)
    : EMPTY_QUEUED_MESSAGES;

  // Hide a solitary idle-starting message (no active running Run yet) so a
  // normal first send in an idle Room does not flash the queue bar before claim.
  const visibleItems = useMemo(() => {
    if (items.length === 0) return EMPTY_QUEUED_MESSAGES;
    if (hasRunningRun || items.length > 1) return items;
    return items[0]?.can_steer ? items : EMPTY_QUEUED_MESSAGES;
  }, [hasRunningRun, items]);

  const refreshAfterMutation = useCallback(
    async (refreshMessages: boolean) => {
      const invalidations = [
        queryClient.invalidateQueries({
          queryKey: roomQueuedMessagesQueryKey(tenantId, roomId),
        }),
        queryClient.invalidateQueries({
          queryKey: roomRunStatusesQueryKey(tenantId, roomId),
        }),
      ];
      if (refreshMessages) {
        invalidations.push(
          queryClient.invalidateQueries({
            queryKey: roomMessagesQueryKey(tenantId, roomId),
          }),
        );
      }
      await Promise.all(invalidations);
    },
    [queryClient, roomId, tenantId],
  );

  const steerMessage = useCallback(
    async (messageId: string) => {
      if (!roomId) return;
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
              params: { path: { roomId, messageId } },
            },
          ),
        );
        if (result.status === "already_claimed") {
          setActionError(
            translate(composerMessages.queuedMessageAlreadyClaimed),
          );
        } else if (result.status === "not_running") {
          setActionError(translate(composerMessages.queuedMessageNotRunning));
        }
        await refreshAfterMutation(result.status === "steered");
      } catch (cause) {
        setActionError(
          cause instanceof Error && cause.message.trim()
            ? cause.message
            : translate(composerMessages.queuedMessageActionFailed),
        );
      } finally {
        setPendingActionByMessageId((prev) => {
          if (!(messageId in prev)) return prev;
          const next = { ...prev };
          delete next[messageId];
          return next;
        });
      }
    },
    [client, refreshAfterMutation, roomId],
  );

  const cancelMessage = useCallback(
    async (messageId: string) => {
      if (!roomId) return;
      setActionError(null);
      setPendingActionByMessageId((prev) => ({
        ...prev,
        [messageId]: "cancel",
      }));
      try {
        const result = await teamHubData(
          client.api.POST(
            "/v0/rooms/{roomId}/queued-messages/{messageId}/cancel",
            { params: { path: { roomId, messageId } } },
          ),
        );
        if (result.status === "already_claimed") {
          setActionError(
            translate(composerMessages.queuedMessageAlreadyClaimed),
          );
        }
        await refreshAfterMutation(false);
      } catch (cause) {
        setActionError(
          cause instanceof Error && cause.message.trim()
            ? cause.message
            : translate(composerMessages.queuedMessageActionFailed),
        );
      } finally {
        setPendingActionByMessageId((prev) => {
          if (!(messageId in prev)) return prev;
          const next = { ...prev };
          delete next[messageId];
          return next;
        });
      }
    },
    [client, refreshAfterMutation, roomId],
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
