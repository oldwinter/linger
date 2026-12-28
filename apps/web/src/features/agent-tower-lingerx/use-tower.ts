import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useT } from "@/i18n/use-translation";
import { useTeamHubRuntime } from "../teamhub/teamhub-runtime";
import {
  useLiveStudioSnapshot,
  useDocumentVisibility,
  liveStudioSnapshotQueryKey,
} from "../live-studio/queries";
import {
  useRoomActivity,
  type TenantFailedRoomRun,
  type TenantRunningTask,
} from "../rooms/use-room-activity";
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
import { deskRefresh } from "./pocket/desk-refresh";

const subscribe = (notify: () => void) => onlineManager.subscribe(notify);
const connected = () => onlineManager.isOnline() && navigator.onLine !== false;

function sameStringArray(a: readonly string[], b: readonly string[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameRunningTasks(
  a: readonly TenantRunningTask[],
  b: readonly TenantRunningTask[],
) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!,
      y = b[i]!;
    if (
      x.task_id !== y.task_id ||
      x.status !== y.status ||
      x.work_item_id !== y.work_item_id ||
      x.origin_room_id !== y.origin_room_id ||
      x.assignee_room_id !== y.assignee_room_id ||
      x.assignee_agent_id !== y.assignee_agent_id ||
      x.assignee_name !== y.assignee_name
    )
      return false;
  }
  return true;
}

function sameFailedRooms(
  a: readonly TenantFailedRoomRun[],
  b: readonly TenantFailedRoomRun[],
) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!,
      y = b[i]!;
    if (
      x.room_id !== y.room_id ||
      x.agent_actor_id !== y.agent_actor_id ||
      x.agent_display_name !== y.agent_display_name
    )
      return false;
  }
  return true;
}

function sameClothes(a: Clothes, b: Clothes) {
  if (a === b) return true;
  const keysA = Object.keys(a),
    keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) if (a[key] !== b[key]) return false;
  return true;
}

function useStable<T>(value: T, equal: (a: T, b: T) => boolean): T {
  const ref = useRef(value);
  if (!equal(ref.current, value)) ref.current = value;
  return ref.current;
}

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
  const [review, setReview] = useState<ReturnType<typeof deskRefresh>>();
  const inboxKey = needsYouInboxQueryKey(tenantId);
  const agentOptions = tenantAgentsQueryOptions(client, tenantId);
  const roomOptions = tenantRoomsQueryOptions(client, tenantId);
  const deskKeys = useMemo(
    () => [
      roomOptions.queryKey,
      agentOptions.queryKey,
      tenantRoomActivityQueryKey(tenantId),
      inboxKey,
      liveStudioSnapshotQueryKey(tenantId),
    ],
    [roomOptions.queryKey, agentOptions.queryKey, tenantId, inboxKey],
  );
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
  const stableRunningRoomIds = useStable(runningRoomIds, sameStringArray);
  const stableRunningTasks = useStable(runningTasks, sameRunningTasks);
  const stableFailedRooms = useStable(failedRooms, sameFailedRooms);
  const stableFailedRoomIds = useStable(failedRoomIds, sameStringArray);
  const stableClothes = useStable(clothes, sameClothes);
  const homeTitle = t(m.studio);
  const fallbackTitle = t(m.assistant);
  const untitledTitle = t(m.room);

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
  const agentItems = agents?.items;
  const roomItems = rooms?.items;
  const leadId = another?.agent_actor_id;
  const leadRoomId = another?.room_id;

  const building = useMemo(
    () =>
      plan(
        adapt({
          agents: agentItems,
          rooms: roomItems ?? [],
          lead: leadId,
          leadRoom: leadRoomId,
          snapshot,
          activity: {
            runningRoomIds: stableRunningRoomIds,
            runningTasks: stableRunningTasks,
            failedRooms: stableFailedRooms,
            failedRoomIds: stableFailedRoomIds,
          },
          inbox,
          clothes: stableClothes,
          simple,
          home: homeTitle,
          fallback: fallbackTitle,
          untitled: untitledTitle,
        }),
        layout,
      ),
    [
      agentItems,
      roomItems,
      leadId,
      leadRoomId,
      snapshot,
      stableRunningRoomIds,
      stableRunningTasks,
      stableFailedRooms,
      stableFailedRoomIds,
      inbox,
      stableClothes,
      simple,
      homeTitle,
      fallbackTitle,
      untitledTitle,
      layout,
    ],
  );
  return {
    building,
    inbox,
    visible,
    inboxReady: cache.getQueryState(inboxKey)?.status === "success",
    canReview:
      available &&
      !agentError &&
      !roomError &&
      !inboxError &&
      visible &&
      (!review || review.current()),
    // On return the directory and the snapshot may have different ages. Use
    // the original queries, including their scope checks, without a new poll.
    async refreshDesks() {
      const check = deskRefresh(cache, deskKeys);
      setReview(check);
      if (!visible || !connected()) return false;
      return (await check.refresh()) && connected();
    },
    quota: snapshot?.studio_lighting === "night_quota_wait",
    online: view?.online ?? models?.available ?? false,
    metrics: view?.telemetry,
    routines: routines?.items.length ?? 0,
  };
}
