import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState, useSyncExternalStore } from "react";
import { useT } from "@/i18n/use-translation";
import { useTeamHubRuntime } from "../teamhub/teamhub-runtime";
import {
  useLiveStudioSnapshot,
  useDocumentVisibility,
  liveStudioSnapshotQueryKey,
} from "../live-studio/queries";
import { useRoomActivity } from "../rooms/use-room-activity";
import {
  anotherMeQueryOptions,
  tenantRoomsQueryOptions,
  tenantAgentsQueryOptions,
} from "../rooms/bootstrap-queries";
import { tenantRoomActivityQueryKey } from "../rooms/room-queries";
import {
  needsYouInboxQueryKey,
  useNeedsYouInbox,
} from "../rooms/action-center/use-needs-you-inbox";
import { localModelsQueryOptions } from "../local-models/local-models-queries";
import { tenantRoutinesQueryOptions } from "../routines/routines-queries";
import { useSystemTelemetryStream } from "../system-monitor/system-monitor-queries";
import { adapt } from "./tower-data-adapter";
import { plan, type Layout } from "./plan";
import type { Clothes } from "./preferences";
import { m } from "./tower.messages";

const subscribe = (notify: () => void) => onlineManager.subscribe(notify);
const connected = () => onlineManager.isOnline() && navigator.onLine !== false;

export function useTower(
  tenantId: string,
  layout: Layout,
  clothes: Clothes,
  simple: boolean,
) {
  const { client } = useTeamHubRuntime(),
    cache = useQueryClient(),
    visible = useDocumentVisibility(),
    t = useT();
  const available = useSyncExternalStore(subscribe, connected);
  const [reviewAfter, setReviewAfter] = useState(0);
  const inboxKey = needsYouInboxQueryKey(tenantId);
  const agentOptions = tenantAgentsQueryOptions(client, tenantId);
  const roomOptions = tenantRoomsQueryOptions(client, tenantId);
  const { data: agents, isError: agentError } = useQuery(agentOptions);
  const { data: another } = useQuery(anotherMeQueryOptions(client, tenantId));
  const { data: rooms, isError: roomError } = useQuery(roomOptions);
  const { data: snapshot } = useLiveStudioSnapshot(tenantId, visible);
  const { data: inbox, error: inboxError } = useNeedsYouInbox(
    tenantId,
    visible,
  );
  const { runningRoomIds, runningTasks, failedRooms, failedRoomIds } =
    useRoomActivity(tenantId, visible);
  const { data: routines } = useQuery(
    tenantRoutinesQueryOptions(client, tenantId),
  );
  const computerId =
    agents?.items.find((a) => a?.runtime?.placement?.computer_id)?.runtime
      .placement?.computer_id ?? "";
  const { data: models } = useQuery({
    ...localModelsQueryOptions(client, tenantId, computerId),
    enabled: visible && !!computerId,
  });
  const { view } = useSystemTelemetryStream({
    tenantId,
    computerId,
    enabled: !simple && !!computerId && !!models?.viewer_is_owner,
    paused: !visible,
    retryToken: 0,
  });
  const building = useMemo(
    () =>
      plan(
        adapt({
          agents: agents?.items,
          rooms: rooms?.items ?? [],
          lead: another?.agent_actor_id,
          leadRoom: another?.room_id,
          snapshot,
          activity: {
            runningRoomIds,
            runningTasks,
            failedRooms,
            failedRoomIds,
          },
          inbox,
          clothes,
          simple,
          home: t(m.studio),
          fallback: t(m.assistant),
          untitled: t(m.room),
        }),
        layout,
      ),
    [
      agents,
      rooms,
      another,
      snapshot,
      runningRoomIds,
      runningTasks,
      failedRooms,
      failedRoomIds,
      inbox,
      clothes,
      simple,
      t,
      layout,
    ],
  );
  return {
    building,
    inbox,
    canReview:
      available &&
      !agentError &&
      !roomError &&
      !inboxError &&
      visible &&
      (cache.getQueryState(inboxKey)?.dataUpdatedAt ?? 0) >= reviewAfter,
    // On return the directory and the snapshot may have different ages. Use
    // the original queries, including their scope checks, without a new poll.
    async refreshDesks() {
      const since = Date.now();
      setReviewAfter(since);
      if (!visible || !connected()) return false;
      const keys = [
        roomOptions.queryKey,
        agentOptions.queryKey,
        tenantRoomActivityQueryKey(tenantId),
        inboxKey,
        liveStudioSnapshotQueryKey(tenantId),
      ];
      const refreshing = Promise.all(
        keys.map((queryKey) =>
          cache.refetchQueries(
            { queryKey, exact: true, type: "active" },
            { cancelRefetch: false },
          ),
        ),
      );
      // Let shared queries finish even if the user has left. A paused or
      // unresponsive endpoint must never hold the user inside the theatre.
      let timer: number | undefined;
      try {
        await Promise.race([
          refreshing,
          new Promise<void>((resolve) => {
            timer = window.setTimeout(resolve, 4000);
          }),
        ]);
        return (
          connected() &&
          keys.every((key) => {
            const state = cache.getQueryState(key);
            return state?.status === "success" && state.dataUpdatedAt >= since;
          })
        );
      } finally {
        window.clearTimeout(timer);
      }
    },
    quota: snapshot?.studio_lighting === "night_quota_wait",
    online: view?.online ?? models?.available ?? false,
    metrics: view?.telemetry,
    routines: routines?.items.length ?? 0,
  };
}
