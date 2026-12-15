import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventPage,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";

import { roomRuntimePresentationEventsQueryOptions } from "./runtime-presentation-events-query";
import { createRuntimePresentationEventsSync } from "./runtime-presentation-events-sync";

interface RoomRuntimePresentationsResult {
  readonly eventsByRunStatusId: Record<
    string,
    readonly TeamHubRuntimePresentationEventRecord[]
  >;
  readonly progressVersion: string;
}

export function useRoomRuntimePresentations({
  activeRunStatuses,
  runStatuses,
  roomId,
  tenantId,
}: {
  activeRunStatuses?: readonly TeamHubRunStatus[];
  runStatuses: readonly TeamHubRunStatus[];
  roomId: string;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const syncRef = useRef<ReturnType<
    typeof createRuntimePresentationEventsSync
  > | null>(null);
  const eagerlySyncedRunStatuses = useMemo(
    () => new Map<string, { revision: number; terminal: boolean }>(),
    // Eager-sync bookkeeping is scoped to the Room and its runtime clients.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scope identities are intentional reset keys
    [client, queryClient, roomId, tenantId],
  );
  // Counts eager syncs finished after their Run ended, so the observed set
  // drops them and React Query can collect their events.
  const [releasedSyncs, setReleasedSyncs] = useState(0);
  const runStatusesToSync = activeRunStatuses ?? runStatuses;
  const observedRunStatusIds = useMemo(() => {
    void releasedSyncs;
    const runStatusIds = runStatuses.map((runStatus) => runStatus.id);
    const visibleRunStatusIds = new Set(runStatusIds);
    for (const runStatusId of eagerlySyncedRunStatuses.keys()) {
      if (!visibleRunStatusIds.has(runStatusId)) runStatusIds.push(runStatusId);
    }
    return runStatusIds;
  }, [runStatuses, eagerlySyncedRunStatuses, releasedSyncs]);
  const queryOptions = useMemo(
    () =>
      observedRunStatusIds.map((runStatusId) => ({
        ...roomRuntimePresentationEventsQueryOptions(
          client,
          tenantId,
          roomId,
          runStatusId,
        ),
        enabled: false,
      })),
    [client, observedRunStatusIds, roomId, tenantId],
  );
  const eventQueries = useQueries({
    queries: queryOptions,
  });

  const queryIndexByRunStatusId = useMemo(
    () =>
      new Map(
        observedRunStatusIds.map((runStatusId, index) => [runStatusId, index]),
      ),
    [observedRunStatusIds],
  );

  // Primitive cache signature keeps `combined` referentially identical across
  // parent streaming re-renders while reading exact shared `page.items`
  // references from TanStack Query's cache when any query updates.
  const queryDataVersion = runStatuses
    .map((runStatus) => {
      const index = queryIndexByRunStatusId.get(runStatus.id);
      const result = index === undefined ? undefined : eventQueries[index];
      const page = result?.data;
      if (!page) return "";
      return `${runStatus.id}:${result.dataUpdatedAt}:${page.published_through_ordinal}:${page.items.length}`;
    })
    .join("|");

  const combined = useMemo<RoomRuntimePresentationsResult>(() => {
    void queryDataVersion;
    const eventsByRunStatusId: Record<
      string,
      readonly TeamHubRuntimePresentationEventRecord[]
    > = {};
    const publishedOrdinals: string[] = [];
    for (const runStatus of runStatuses) {
      const page =
        queryClient.getQueryData<TeamHubRuntimePresentationEventPage>(
          roomRuntimePresentationEventsQueryOptions(
            client,
            tenantId,
            roomId,
            runStatus.id,
          ).queryKey,
        );
      if (!page) continue;
      eventsByRunStatusId[runStatus.id] = page.items;
      publishedOrdinals.push(
        `${runStatus.id}:${page.published_through_ordinal}`,
      );
    }
    return {
      eventsByRunStatusId,
      progressVersion: publishedOrdinals.join("|"),
    };
  }, [client, queryClient, queryDataVersion, roomId, runStatuses, tenantId]);

  useEffect(() => {
    const sync = createRuntimePresentationEventsSync({
      client,
      onRevisionComplete: (runStatusId) => {
        const target = eagerlySyncedRunStatuses.get(runStatusId);
        if (
          !target?.terminal ||
          !sync.isRevisionComplete(runStatusId, target.revision)
        ) {
          return;
        }
        eagerlySyncedRunStatuses.delete(runStatusId);
        setReleasedSyncs((count) => count + 1);
      },
      queryClient,
      roomId,
      tenantId,
    });
    syncRef.current = sync;
    return () => {
      sync.dispose();
      syncRef.current = null;
    };
  }, [client, queryClient, roomId, tenantId, eagerlySyncedRunStatuses]);
  useEffect(() => {
    const sync = syncRef.current;
    if (!sync) return;
    for (const runStatus of runStatusesToSync) {
      const current = eagerlySyncedRunStatuses.get(runStatus.id);
      eagerlySyncedRunStatuses.set(runStatus.id, {
        revision: Math.max(current?.revision ?? -1, runStatus.revision),
        terminal: runStatus.status !== "active",
      });
    }
    for (const runStatus of runStatuses) {
      const current = eagerlySyncedRunStatuses.get(runStatus.id);
      if (!current && runStatus.status !== "aborted") continue;
      const target = {
        revision: Math.max(current?.revision ?? -1, runStatus.revision),
        terminal: runStatus.status !== "active",
      };
      eagerlySyncedRunStatuses.set(runStatus.id, target);
    }
    const shownRunStatusIds = new Set(
      [...runStatuses, ...runStatusesToSync].map((runStatus) => runStatus.id),
    );
    for (const [runStatusId, target] of eagerlySyncedRunStatuses) {
      if (target.terminal || shownRunStatusIds.has(runStatusId)) continue;
      // The Run left before its end reached this hook (a reconnect snapshot
      // omits succeeded Runs, or updates were batched): read once more now
      // that it has ended, then release it.
      const ended = { revision: target.revision + 1, terminal: true };
      eagerlySyncedRunStatuses.set(runStatusId, ended);
    }
    for (const [runStatusId, target] of eagerlySyncedRunStatuses) {
      sync.request(runStatusId, target.revision);
      if (
        target.terminal &&
        sync.isRevisionComplete(runStatusId, target.revision)
      ) {
        eagerlySyncedRunStatuses.delete(runStatusId);
      }
    }
    const retainedRunStatusIds = new Set(
      runStatuses.map((runStatus) => runStatus.id),
    );
    for (const runStatusId of eagerlySyncedRunStatuses.keys()) {
      retainedRunStatusIds.add(runStatusId);
    }
    sync.retain(retainedRunStatusIds);
  }, [runStatuses, runStatusesToSync, eagerlySyncedRunStatuses, releasedSyncs]);

  return combined;
}
