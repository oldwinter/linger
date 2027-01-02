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

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameStringRecord<T extends Record<string, string | undefined>>(
  a: T,
  b: T,
): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i]!;
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function sameRunningTasks(
  a: readonly TenantRunningTask[],
  b: readonly TenantRunningTask[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.task_id !== y.task_id ||
      x.status !== y.status ||
      x.work_item_id !== y.work_item_id ||
      x.origin_room_id !== y.origin_room_id ||
      x.assignee_room_id !== y.assignee_room_id ||
      x.assignee_agent_id !== y.assignee_agent_id ||
      x.assignee_name !== y.assignee_name
    ) {
      return false;
    }
  }
  return true;
}

function sameFailedRooms(
  a: readonly TenantFailedRoomRun[],
  b: readonly TenantFailedRoomRun[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.room_id !== y.room_id ||
      x.agent_actor_id !== y.agent_actor_id ||
      x.agent_display_name !== y.agent_display_name
    ) {
      return false;
    }
  }
  return true;
}

function useStableValue<T>(value: T, isEqual: (a: T, b: T) => boolean): T {
  const [stable, setStable] = useState(value);
  if (!isEqual(stable, value)) {
    setStable(value);
    return value;
  }
  return stable;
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

  // Stabilize volatile array/record inputs via structural equality without
  // JSON.stringify / JSON.parse churn on every render or SSE snapshot.
  const stableRunningRoomIds = useStableValue(runningRoomIds, sameStringArray);
  const stableRunningTasks = useStableValue(runningTasks, sameRunningTasks);
  const stableFailedRooms = useStableValue(failedRooms, sameFailedRooms);
  const stableFailedRoomIds = useStableValue(failedRoomIds, sameStringArray);
  const stableClothes = useStableValue(clothes, sameStringRecord);
  const stableFigures = useStableValue(figures, sameStringRecord);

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
  const actorTelemetry = useMemo(() => {
    const map = new Map<
      string,
      {
        readonly activityLabel?: string;
        readonly contextOccupancyPct?: number;
        readonly contextWindow?: number;
      }
    >();
    for (const a of snapshot?.agents ?? []) {
      if (!a?.actor_id) continue;
      map.set(a.actor_id, {
        activityLabel: a.activity_label ?? undefined,
        contextOccupancyPct:
          typeof a.context_occupancy_pct === "number"
            ? a.context_occupancy_pct
            : undefined,
        contextWindow:
          typeof a.context_window === "number" ? a.context_window : undefined,
      });
    }
    return map;
  }, [snapshot?.agents]);

  return {
    actorTelemetry,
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
