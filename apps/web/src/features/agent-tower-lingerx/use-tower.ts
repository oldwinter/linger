import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useT } from "@/i18n/use-translation";
import { useTeamHubRuntime } from "../teamhub/teamhub-runtime";
import {
  useLiveStudioSnapshot,
  useDocumentVisibility,
} from "../live-studio/queries";
import { useRoomActivity } from "../rooms/use-room-activity";
import {
  anotherMeQueryOptions,
  tenantRoomsQueryOptions,
  tenantAgentsQueryOptions,
} from "../rooms/bootstrap-queries";
import { useNeedsYouInbox } from "../rooms/action-center/use-needs-you-inbox";
import { localModelsQueryOptions } from "../local-models/local-models-queries";
import { tenantRoutinesQueryOptions } from "../routines/routines-queries";
import { useSystemTelemetryStream } from "../system-monitor/system-monitor-queries";
import { adapt } from "./tower-data-adapter";
import { plan, type Layout } from "./plan";
import type { Clothes } from "./preferences";
import { m } from "./tower.messages";

export function useTower(
  tenantId: string,
  layout: Layout,
  clothes: Clothes,
  simple: boolean,
) {
  const { client } = useTeamHubRuntime(),
    visible = useDocumentVisibility(),
    t = useT();
  const { data: agents } = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const { data: another } = useQuery(anotherMeQueryOptions(client, tenantId));
  const { data: rooms } = useQuery(tenantRoomsQueryOptions(client, tenantId));
  const { data: snapshot } = useLiveStudioSnapshot(tenantId, visible);
  const { data: inbox } = useNeedsYouInbox(tenantId, visible);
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
    quota: snapshot?.studio_lighting === "night_quota_wait",
    online: view?.online ?? models?.available ?? false,
    metrics: view?.telemetry,
    routines: routines?.items.length ?? 0,
  };
}
