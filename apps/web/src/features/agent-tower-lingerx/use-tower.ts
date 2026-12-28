import {
  onlineManager,
  useIsFetching,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useMemo, useState, useSyncExternalStore } from "react";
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
import type { Clothes, FigureOverrides } from "./preferences";
import { m } from "./tower.messages";
import { deskRefresh } from "./pocket/desk-refresh";

const subscribe = (notify: () => void) => onlineManager.subscribe(notify);
const connected = () => onlineManager.isOnline() && navigator.onLine !== false;

function serializeRunningTasks(tasks: readonly TenantRunningTask[]): string {
  if (!tasks.length) return "[]";
  return JSON.stringify(
    tasks.map((task) => ({
      task_id: task.task_id,
      status: task.status,
      work_item_id: task.work_item_id,
      origin_room_id: task.origin_room_id,
      assignee_room_id: task.assignee_room_id,
      assignee_agent_id: task.assignee_agent_id,
      assignee_name: task.assignee_name,
    })),
  );
}

function serializeFailedRooms(rooms: readonly TenantFailedRoomRun[]): string {
  if (!rooms.length) return "[]";
  return JSON.stringify(
    rooms.map((room) => ({
      room_id: room.room_id,
      agent_actor_id: room.agent_actor_id,
      agent_display_name: room.agent_display_name,
    })),
  );
}

function isStaleAtMount(
  cache: ReturnType<typeof useQueryClient>,
  queryKey: readonly unknown[],
  staleTime: number,
  mountedAt: number,
): boolean {
  const state = cache.getQueryState(queryKey);
  if (!state || state.status !== "success") return false;
  return (
    state.isInvalidated ||
    state.dataUpdatedAt === 0 ||
    mountedAt - state.dataUpdatedAt >= staleTime
  );
}

export function useTower(
  tenantId: string,
  layout: Layout,
  clothes: Clothes,
  simple: boolean,
  figures: FigureOverrides = {},
) {
  const { client } = useTeamHubRuntime(),
    cache = useQueryClient(),
    visible = useDocumentVisibility(),
    t = useT();
  const available = useSyncExternalStore(subscribe, connected);
  const [mountedAt] = useState(() => Date.now());
  const [review, setReview] = useState<ReturnType<typeof deskRefresh>>();
  const inboxKey = needsYouInboxQueryKey(tenantId);
  const snapshotKey = liveStudioSnapshotQueryKey(tenantId);
  const activityKey = tenantRoomActivityQueryKey(tenantId);
  const agentOptions = tenantAgentsQueryOptions(client, tenantId);
  const roomOptions = tenantRoomsQueryOptions(client, tenantId);
  const deskKeys = useMemo(
    () => [
      roomOptions.queryKey,
      agentOptions.queryKey,
      activityKey,
      inboxKey,
      snapshotKey,
    ],
    [
      roomOptions.queryKey,
      agentOptions.queryKey,
      activityKey,
      inboxKey,
      snapshotKey,
    ],
  );
  const {
    data: agents,
    isError: agentError,
    isSuccess: agentsSuccess,
    isFetching: agentsFetching,
  } = useQuery(agentOptions);
  const { data: another } = useQuery(anotherMeQueryOptions(client, tenantId));
  const {
    data: rooms,
    isError: roomError,
    isSuccess: roomsSuccess,
    isFetching: roomsFetching,
  } = useQuery(roomOptions);
  const {
    data: snapshot,
    isSuccess: snapshotSuccess,
    isPlaceholderData: snapshotPlaceholder,
    isFetching: snapshotFetching,
  } = useLiveStudioSnapshot(tenantId, visible);
  const {
    data: inbox,
    error: inboxError,
    isRefreshing: inboxRefreshing,
  } = useNeedsYouInbox(tenantId, visible);
  const activityFetching = useIsFetching({ queryKey: activityKey }) > 0;
  const {
    isHealthy: activityReady,
    runningRoomIds,
    runningTasks,
    failedRooms,
    failedRoomIds,
  } = useRoomActivity(tenantId, visible);

  // Stabilize volatile array/record inputs via primitive serialization keys
  // so identical polling snapshots keep `building` referentially stable.
  const runningRoomIdsJson = JSON.stringify(runningRoomIds);
  const runningTasksJson = serializeRunningTasks(runningTasks);
  const failedRoomsJson = serializeFailedRooms(failedRooms);
  const failedRoomIdsJson = JSON.stringify(failedRoomIds);
  const clothesJson = JSON.stringify(clothes);
  const figuresJson = JSON.stringify(figures);

  const stableRunningRoomIds = useMemo(
    () => JSON.parse(runningRoomIdsJson) as string[],
    [runningRoomIdsJson],
  );
  const stableRunningTasks = useMemo(
    () => JSON.parse(runningTasksJson) as TenantRunningTask[],
    [runningTasksJson],
  );
  const stableFailedRooms = useMemo(
    () => JSON.parse(failedRoomsJson) as TenantFailedRoomRun[],
    [failedRoomsJson],
  );
  const stableFailedRoomIds = useMemo(
    () => JSON.parse(failedRoomIdsJson) as string[],
    [failedRoomIdsJson],
  );
  const stableClothes = useMemo(
    () => JSON.parse(clothesJson) as Clothes,
    [clothesJson],
  );
  const stableFigures = useMemo(
    () => JSON.parse(figuresJson) as FigureOverrides,
    [figuresJson],
  );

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
          figures: stableFigures,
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
      stableFigures,
      simple,
      homeTitle,
      fallbackTitle,
      untitledTitle,
      layout,
    ],
  );
  const inboxReady = cache.getQueryState(inboxKey)?.status === "success";
  // Detect warm-cache entries that were ALREADY stale when this Tower mounted
  // synchronously on Render 1 BEFORE TanStack Query's post-mount effect starts
  // its refetch (`useIsFetching` is still 0 on Render 1). Keep mount freshness
  // unresolved even when hidden or offline until a post-mount fetch settles,
  // while anchoring to `mountedAt` so steady-state gaps between `staleTime`
  // (4s) and poll intervals (15s) never falsely stall `fresh`.
  const pendingMountRefetch =
    isStaleAtMount(cache, agentOptions.queryKey, 30_000, mountedAt) ||
    isStaleAtMount(cache, roomOptions.queryKey, 10_000, mountedAt) ||
    isStaleAtMount(cache, snapshotKey, 4_000, mountedAt) ||
    isStaleAtMount(cache, activityKey, 5_000, mountedAt) ||
    isStaleAtMount(cache, inboxKey, 10_000, mountedAt);
  const anyStationPaused =
    cache.getQueryState(agentOptions.queryKey)?.fetchStatus === "paused" ||
    cache.getQueryState(roomOptions.queryKey)?.fetchStatus === "paused" ||
    cache.getQueryState(snapshotKey)?.fetchStatus === "paused" ||
    cache.getQueryState(activityKey)?.fetchStatus === "paused" ||
    cache.getQueryState(inboxKey)?.fetchStatus === "paused";
  const snapshotActorIds = useMemo(
    () =>
      snapshotSuccess && !snapshotPlaceholder && Array.isArray(snapshot?.agents)
        ? new Set(
            snapshot.agents
              .map((a) => a?.actor_id)
              .filter((id): id is string => Boolean(id)),
          )
        : undefined,
    [snapshot?.agents, snapshotPlaceholder, snapshotSuccess],
  );
  const baseReady =
    agentsSuccess &&
    roomsSuccess &&
    snapshotSuccess &&
    !snapshotPlaceholder &&
    activityReady &&
    inboxReady;
  const anyStationFetching =
    agentsFetching ||
    roomsFetching ||
    snapshotFetching ||
    inboxRefreshing ||
    activityFetching;
  return {
    building,
    inbox,
    visible,
    ready: baseReady,
    fresh:
      baseReady &&
      !anyStationFetching &&
      !anyStationPaused &&
      !pendingMountRefetch,
    snapshotActorIds,
    inboxReady,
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
