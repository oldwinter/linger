import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import type { TeamHubEventSignal } from "@/features/teamhub/event-transport";
import { isRunWorking } from "@/features/teamhub/run-status";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";

import {
  roomRunStatusesQueryKey,
  roomRunStatusesQueryOptions,
} from "./room-queries";

export const ROOM_RUN_STATUS_POLL_MS = 2_000;

/**
 * Whether any published Run status in the Room is still active or queued
 * (waiting to run or running before its final reply).
 */
export function hasWorkingRoomRun(
  items: readonly TeamHubRunStatus[] | undefined,
): boolean {
  return Array.isArray(items) && items.some(isRunWorking);
}

function matchesRoomRunStatusSignal(
  signal: TeamHubEventSignal,
  tenantId: string,
  roomId: string,
): boolean {
  switch (signal.type) {
    case "stream.resync":
      return true;
    case "room.resync":
      return (
        signal.resync.tenant_id === tenantId && signal.resync.room_id === roomId
      );
    case "room.event":
      return (
        signal.event.tenant_id === tenantId &&
        signal.event.room_id === roomId &&
        signal.event.event_type === "agent_run.status_changed"
      );
    case "resource.invalidated": {
      const { hint } = signal;
      return (
        hint.tenant_id === tenantId &&
        (hint.resource === "room-run-status" || hint.resource === "room") &&
        (!hint.id || hint.id === roomId)
      );
    }
    default: {
      const _exhaustive: never = signal;
      return Boolean(_exhaustive);
    }
  }
}

/**
 * Queries a Room's published Run statuses with idle-gated 2s polling and SSE
 * invalidation so idle Room views never poll while still waking immediately
 * when a Run starts.
 */
export function useRoomRunStatusesQuery(tenantId: string, roomId: string) {
  const { client, events } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!events || typeof events.subscribeSignals !== "function") return;
    const queryKey = roomRunStatusesQueryKey(tenantId, roomId);
    return events.subscribeSignals((signal) => {
      if (!matchesRoomRunStatusSignal(signal, tenantId, roomId)) return;
      void queryClient.invalidateQueries({
        queryKey,
        refetchType: "active",
      });
    });
  }, [events, queryClient, roomId, tenantId]);

  return useQuery({
    ...roomRunStatusesQueryOptions(client, tenantId, roomId),
    refetchInterval: (query) =>
      hasWorkingRoomRun(query.state.data?.items)
        ? ROOM_RUN_STATUS_POLL_MS
        : false,
    refetchIntervalInBackground: false,
  });
}
