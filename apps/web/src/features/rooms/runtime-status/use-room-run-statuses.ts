import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { reportTeamHubAuthenticationRequired } from "@/features/teamhub/teamhub-authentication";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRunStatus,
  TeamHubRunStatusList,
} from "@/features/teamhub/teamhub-types";

import {
  type RoomRunStatusCollection,
  roomRunStatusesQueryKey,
  roomRunStatusesQueryOptions,
  roomMessageRunStatusesQueryRoot,
  tenantRoomActivityQueryKey,
} from "../room-queries";

interface RoomRunStatusSubscription {
  enabled?: boolean;
  roomId: string;
  tenantId: string;
}

const emptyRunStatuses: readonly TeamHubRunStatus[] = [];

export function useRoomRunStatusCollection({
  enabled = true,
  roomId,
  tenantId,
}: RoomRunStatusSubscription) {
  const { client, runStatuses } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const target = enabled ? `${tenantId}:${roomId}` : "";
  const [loaded, setLoaded] = useState<{
    readonly k: string;
    readonly s: typeof runStatuses;
  } | null>(null);
  const initialSnapshotLoaded = Boolean(
    enabled && loaded && loaded.k === target && loaded.s === runStatuses,
  );
  const runStatusQuery = useQuery({
    ...roomRunStatusesQueryOptions(client, tenantId, roomId),
    enabled: false,
  });

  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;
    const runStatusQueryKey = roomRunStatusesQueryKey(tenantId, roomId);
    let previousActiveRunStatusIds = collectActiveRunStatusIds(
      queryClient.getQueryData<TeamHubRunStatusList>(runStatusQueryKey)
        ?.items ?? [],
    );
    let published = false;
    const unsubscribe = runStatuses.subscribe({
      onCollection: (items) => {
        queryClient.setQueryData<RoomRunStatusCollection>(
          runStatusQueryKey,
          (previous) => ({
            items,
            livePublishers:
              (previous?.livePublishers ?? 0) + (published ? 0 : 1),
          }),
        );
        published = true;
        const activeRunStatusIds = collectActiveRunStatusIds(items);
        if (
          [...previousActiveRunStatusIds].some(
            (runStatusId) => !activeRunStatusIds.has(runStatusId),
          )
        ) {
          void queryClient.invalidateQueries({
            queryKey: roomMessageRunStatusesQueryRoot(tenantId, roomId),
          });
          void queryClient.invalidateQueries({
            queryKey: tenantRoomActivityQueryKey(tenantId),
          });
        }
        previousActiveRunStatusIds = activeRunStatusIds;
      },
      onInitialSnapshotLoaded: () => {
        if (active) setLoaded({ k: target, s: runStatuses });
      },
      onSessionExpired: reportTeamHubAuthenticationRequired,
      roomId,
    });
    return () => {
      active = false;
      setLoaded(null);
      unsubscribe();
      if (published)
        queryClient.setQueryData<RoomRunStatusCollection>(
          runStatusQueryKey,
          (previous) =>
            previous && {
              ...previous,
              livePublishers: Math.max(0, (previous.livePublishers ?? 0) - 1),
            },
        );
    };
  }, [client, enabled, queryClient, roomId, runStatuses, target, tenantId]);

  return {
    initialSnapshotLoaded,
    items: runStatusQuery.data?.items ?? emptyRunStatuses,
    synchronized: enabled && (runStatusQuery.data?.livePublishers ?? 0) > 0,
  };
}

function collectActiveRunStatusIds(items: readonly TeamHubRunStatus[]) {
  const activeRunStatusIds = new Set<string>();
  for (const item of items) {
    if (item.status === "active") {
      activeRunStatusIds.add(item.id);
    }
  }
  return activeRunStatusIds;
}
