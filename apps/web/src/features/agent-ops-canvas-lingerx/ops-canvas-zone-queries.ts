import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { needsYouInboxQueryKey } from "@/features/rooms/action-center/use-needs-you-inbox";
import type { TeamHubEventSignal } from "@/features/teamhub/event-transport";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubDocument } from "@/features/teamhub/teamhub-types";

import {
  isOpsCanvasFallbackError,
  opsCanvasSnapshotQueryKey,
} from "./ops-canvas-queries";
import {
  getOpsCanvasTenantSyncStore,
  patchZoneMemberConfirmedInSnapshot,
  peekOpsCanvasTenantSyncStore,
} from "./ops-canvas-sync-store";
import type {
  CreateOpsCanvasProjectZoneRequest,
  DeleteOpsCanvasProjectZoneResponse,
  OpsCanvasGroupGeometry,
  OpsCanvasMobileOutlineResponse,
  OpsCanvasMountedContextResponse,
  OpsCanvasProjectZone,
  OpsCanvasProjectZoneArchiveResponse,
  OpsCanvasProjectZoneListResponse,
  OpsCanvasProjectZoneMutationResponse,
  OpsCanvasProjectZonePauseResponse,
  OpsCanvasProjectZoneResponse,
  OpsCanvasProjectZoneResumeResponse,
  OpsCanvasSnapshotResponse,
  OpsCanvasZoneMemberKind,
  OpsCanvasZoneMemberMutationRequest,
  OpsCanvasZoneMemberMutationResponse,
  UpdateOpsCanvasProjectZoneRequest,
} from "./ops-canvas-types";
import {
  computeZoneMountedSlotCountClient,
  generateZoneOperationId,
  normalizeProjectZone,
  safeActiveZones,
  safeStringList,
} from "./ops-canvas-zone-model";

const OPS_CANVAS_MOBILE_SSE_COALESCE_MS = 250;

export function opsCanvasZonesQueryKey(
  tenantId: string,
  includeArchived = false,
) {
  return [
    "teamhub",
    tenantId,
    "ops-canvas-zones",
    includeArchived ? "all" : "active",
  ] as const;
}

export function opsCanvasZonesPrefixQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "ops-canvas-zones"] as const;
}

export function opsCanvasMountedContextPrefixQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "ops-canvas-mounted-context"] as const;
}

export function opsCanvasMountedContextQueryKey(
  tenantId: string,
  kind: OpsCanvasZoneMemberKind,
  id: string,
) {
  return ["teamhub", tenantId, "ops-canvas-mounted-context", kind, id] as const;
}

export function opsCanvasMobileOutlineQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "ops-canvas-mobile-outline"] as const;
}

export function opsCanvasZoneWikiCandidatesQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "ops-canvas-zone-wiki-candidates"] as const;
}

export interface OpsCanvasZoneWikiCandidate {
  readonly documentId: string;
  readonly title: string;
  readonly updatedAt: string;
}

function upsertZoneInSnapshot(
  snapshot: OpsCanvasSnapshotResponse,
  rawZone: OpsCanvasProjectZone | null | undefined,
): OpsCanvasSnapshotResponse {
  if (!snapshot || typeof snapshot !== "object") return snapshot;
  const zone = normalizeProjectZone(rawZone);
  if (!zone) return snapshot;
  const existing = safeActiveZones(snapshot.zones);
  if (zone.archivedAt) {
    return {
      ...snapshot,
      zones: existing.filter((item) => item.zoneId !== zone.zoneId),
    };
  }
  const index = existing.findIndex((item) => item.zoneId === zone.zoneId);
  const nextZones =
    index >= 0
      ? existing.map((item, idx) => (idx === index ? zone : item))
      : [...existing, zone];
  return {
    ...snapshot,
    zones: nextZones,
  };
}

function removeZoneFromSnapshot(
  snapshot: OpsCanvasSnapshotResponse,
  zoneId: string,
): OpsCanvasSnapshotResponse {
  if (!snapshot || typeof snapshot !== "object") return snapshot;
  const existing = safeActiveZones(snapshot.zones);
  return {
    ...snapshot,
    zones: existing.filter((item) => item.zoneId !== zoneId),
  };
}

function restoreRemovedZoneInSnapshot(
  snapshot: OpsCanvasSnapshotResponse,
  removedZone: OpsCanvasProjectZone,
  removedIndex: number,
  removedFrame?: OpsCanvasGroupGeometry,
): OpsCanvasSnapshotResponse {
  if (!snapshot || typeof snapshot !== "object") return snapshot;
  const existing = safeActiveZones(snapshot.zones);
  const nextZones = existing.some((item) => item.zoneId === removedZone.zoneId)
    ? existing
    : (() => {
        const insertAt = Math.max(0, Math.min(removedIndex, existing.length));
        return [
          ...existing.slice(0, insertAt),
          removedZone,
          ...existing.slice(insertAt),
        ];
      })();

  // F11: Restore the zone's confirmed layout frame alongside the zone if missing
  // from current.layout.groups, without reverting unrelated node/group layout edits.
  let nextLayout = snapshot.layout;
  if (
    removedFrame &&
    snapshot.layout &&
    Array.isArray(snapshot.layout.groups)
  ) {
    const hasFrame = snapshot.layout.groups.some(
      (g) => g && g.id === removedFrame.id,
    );
    if (!hasFrame) {
      nextLayout = {
        ...snapshot.layout,
        groups: [...snapshot.layout.groups, removedFrame],
      };
    }
  }

  return {
    ...snapshot,
    layout: nextLayout,
    zones: nextZones,
  };
}

function mutateZoneMemberInSnapshot(
  snapshot: OpsCanvasSnapshotResponse,
  zoneId: string,
  member: OpsCanvasZoneMemberMutationRequest,
  mode: "add" | "remove",
): OpsCanvasSnapshotResponse {
  if (!snapshot || typeof snapshot !== "object") return snapshot;
  const existing = safeActiveZones(snapshot.zones);
  const nextZones = existing.map((zone) => {
    if (zone.zoneId !== zoneId) return zone;
    const rooms = safeStringList(zone.memberRoomIds);
    const agents = safeStringList(zone.memberAgentIds);
    const nextRooms =
      member.kind === "room"
        ? mode === "add"
          ? rooms.includes(member.id)
            ? rooms
            : [...rooms, member.id]
          : rooms.filter((id) => id !== member.id)
        : rooms;
    const nextAgents =
      member.kind === "agent"
        ? mode === "add"
          ? agents.includes(member.id)
            ? agents
            : [...agents, member.id]
          : agents.filter((id) => id !== member.id)
        : agents;
    const updated: OpsCanvasProjectZone = {
      ...zone,
      memberAgentIds: nextAgents,
      memberRoomIds: nextRooms,
    };
    return {
      ...updated,
      mountedSlotCount: computeZoneMountedSlotCountClient(updated),
    };
  });
  return {
    ...snapshot,
    zones: nextZones,
  };
}

function invalidateZoneReadCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  tenantId: string,
  options: {
    readonly includeContext?: boolean;
    readonly includeInbox?: boolean;
  } = {},
) {
  const tasks: Promise<unknown>[] = [
    queryClient.invalidateQueries({
      exact: true,
      queryKey: opsCanvasSnapshotQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      exact: true,
      queryKey: opsCanvasMobileOutlineQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: opsCanvasZonesPrefixQueryKey(tenantId),
    }),
  ];
  if (options.includeContext) {
    tasks.push(
      queryClient.invalidateQueries({
        queryKey: opsCanvasMountedContextPrefixQueryKey(tenantId),
      }),
    );
  }
  if (options.includeInbox) {
    tasks.push(
      queryClient.invalidateQueries({
        queryKey: needsYouInboxQueryKey(tenantId),
      }),
    );
  }
  void Promise.all(tasks);
}

/** Lazy on-demand list of Project Context Zones including archived zones. */
export function useOpsCanvasArchivedZones(tenantId: string, enabled: boolean) {
  const runtime = useOptionalTeamHubRuntime();
  return useQuery<OpsCanvasProjectZoneListResponse>({
    enabled: Boolean(runtime && tenantId && enabled),
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/ops-canvas/zones", {
          params: {
            path: { tenantId },
            query: { includeArchived: true },
          },
          signal,
        }),
      );
    },
    queryKey: opsCanvasZonesQueryKey(tenantId, true),
    refetchInterval: false,
    retry: (count, error) => !isOpsCanvasFallbackError(error) && count < 1,
    staleTime: 4_000,
  });
}

/** On-demand live mounted context inspector query for a single Room or Agent. */
export function useOpsCanvasMountedContext(
  tenantId: string,
  target: {
    readonly kind: OpsCanvasZoneMemberKind;
    readonly id: string;
  } | null,
) {
  const runtime = useOptionalTeamHubRuntime();
  const kind = target?.kind ?? "agent";
  const id = target?.id ?? "";
  return useQuery<OpsCanvasMountedContextResponse>({
    enabled: Boolean(runtime && tenantId && target && id),
    queryFn: async ({ signal }) => {
      if (!runtime || !target) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/ops-canvas/context", {
          params: {
            path: { tenantId },
            query: { id: target.id, kind: target.kind },
          },
          signal,
        }),
      );
    },
    queryKey: opsCanvasMountedContextQueryKey(tenantId, kind, id),
    refetchInterval: false,
    retry: (count, error) => !isOpsCanvasFallbackError(error) && count < 1,
    staleTime: 2_000,
  });
}

const MOBILE_OUTLINE_SSE_RESOURCES = new Set<string>([
  "ops-canvas",
  "room",
  "room-run-status",
  "work-items",
  "agents",
]);

function isMobileOutlineSignal(
  signal: TeamHubEventSignal,
  tenantId: string,
): boolean {
  if (signal.type === "stream.resync" || signal.type === "room.resync") {
    return true;
  }
  if (signal.type === "room.event") {
    return (
      signal.event.event_type === "agent_run.status_changed" ||
      signal.event.event_type === "card.changed" ||
      signal.event.event_type === "work_item.changed"
    );
  }
  if (signal.hint.tenant_id && signal.hint.tenant_id !== tenantId) {
    return false;
  }
  return MOBILE_OUTLINE_SSE_RESOURCES.has(signal.hint.resource);
}

/**
 * Loads `GET /v0/tenants/{tenantId}/ops-canvas/mobile-outline` only on mobile viewports,
 * coalesces `ops-canvas` SSE hints with a 250ms debounce while visible, and falls back
 * silently on 404/501/503 so older servers and unmocked tests degrade cleanly.
 */
export function useOpsCanvasMobileOutline(
  tenantId: string,
  enabled: boolean,
  visible: boolean,
) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const active = Boolean(runtime && tenantId && enabled);

  const query = useQuery<OpsCanvasMobileOutlineResponse>({
    enabled: active,
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.GET(
          "/v0/tenants/{tenantId}/ops-canvas/mobile-outline",
          {
            params: { path: { tenantId } },
            signal,
          },
        ),
      );
    },
    queryKey: opsCanvasMobileOutlineQueryKey(tenantId),
    refetchInterval: false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: visible && active,
    retry: (count, error) => !isOpsCanvasFallbackError(error) && count < 1,
    staleTime: 4_000,
  });

  const visibleRef = useRef(visible);
  const wasHiddenRef = useRef(!visible);
  const debounceTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    visibleRef.current = visible;
    if (visible && wasHiddenRef.current && active) {
      wasHiddenRef.current = false;
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasMobileOutlineQueryKey(tenantId),
      });
    } else if (!visible) {
      wasHiddenRef.current = true;
      if (debounceTimerRef.current !== undefined) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
    }
  }, [active, queryClient, tenantId, visible]);

  useEffect(() => {
    if (!active || !runtime) return;

    const scheduleRefresh = () => {
      if (!visibleRef.current) return;
      if (debounceTimerRef.current !== undefined) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = undefined;
        if (!visibleRef.current) return;
        void queryClient.invalidateQueries({
          exact: true,
          queryKey: opsCanvasMobileOutlineQueryKey(tenantId),
        });
      }, OPS_CANVAS_MOBILE_SSE_COALESCE_MS);
    };

    const unsubscribe = runtime.events.subscribeSignals((signal) => {
      if (isMobileOutlineSignal(signal, tenantId)) {
        scheduleRefresh();
      }
    });

    return () => {
      unsubscribe();
      if (debounceTimerRef.current !== undefined) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
    };
  }, [active, queryClient, runtime, tenantId]);

  const fallbackActive = isOpsCanvasFallbackError(query.error);

  return {
    ...query,
    fallbackActive,
  };
}

/**
 * Lazy on-demand Personal Wiki document picker feed for Zone Create Dialog & Inspector.
 * Filters strictly to `item.status === "active" && item.tenant_id === tenantId`.
 */
export function useOpsCanvasZoneWikiCandidates(
  tenantId: string,
  enabled: boolean,
) {
  const runtime = useOptionalTeamHubRuntime();
  return useQuery<OpsCanvasZoneWikiCandidate[]>({
    enabled: Boolean(runtime && tenantId && enabled),
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const page = await teamHubData(
        runtime.client.api.GET(
          "/v0/tenants/{tenantId}/personal-wiki/documents",
          {
            params: {
              path: { tenantId },
              query: { limit: 50 },
            },
            signal,
          },
        ),
      );
      const items = Array.isArray(page?.items) ? page.items : [];
      const candidates: OpsCanvasZoneWikiCandidate[] = [];
      for (const rawItem of items) {
        const item = rawItem as Partial<TeamHubDocument> | null | undefined;
        if (
          !item ||
          typeof item !== "object" ||
          item.status !== "active" ||
          item.tenant_id !== tenantId ||
          typeof item.id !== "string" ||
          !item.id.trim()
        ) {
          continue;
        }
        candidates.push({
          documentId: item.id,
          title:
            typeof item.title === "string" && item.title.trim()
              ? item.title.trim()
              : item.id,
          updatedAt: typeof item.updated_at === "string" ? item.updated_at : "",
        });
      }
      return candidates;
    },
    queryKey: opsCanvasZoneWikiCandidatesQueryKey(tenantId),
    refetchInterval: false,
    retry: (count, error) => !isOpsCanvasFallbackError(error) && count < 1,
    staleTime: 10_000,
  });
}

export interface CreateProjectZoneVariables {
  readonly tenantId: string;
  readonly body: CreateOpsCanvasProjectZoneRequest;
}

export function useCreateOpsCanvasZone(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasProjectZoneMutationResponse,
    unknown,
    CreateProjectZoneVariables
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      const operationId =
        variables.body.operationId?.trim() || generateZoneOperationId();
      return await teamHubData(
        runtime.client.api.POST("/v0/tenants/{tenantId}/ops-canvas/zones", {
          body: {
            ...variables.body,
            operationId,
          },
          params: {
            header: {
              "Idempotency-Key": operationId,
            },
            path: { tenantId: targetTenantId },
          },
        }),
      );
    },
    onSettled: (_data, _error, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      invalidateZoneReadCaches(queryClient, targetTenantId, {
        includeContext: true,
      });
    },
    onSuccess: (res, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(targetTenantId),
        (current) =>
          current && res && typeof res === "object"
            ? upsertZoneInSnapshot(current, res.zone)
            : current,
      );
    },
  });
}

export interface UpdateProjectZoneVariables {
  readonly tenantId: string;
  readonly zoneId: string;
  readonly body: UpdateOpsCanvasProjectZoneRequest;
}

interface UpdateZoneMutationContext {
  readonly mutatedColor?: {
    readonly optimistic: string;
    readonly previous: string | undefined;
  };
  readonly mutatedTitle?: {
    readonly optimistic: string;
    readonly previous: string;
  };
  readonly targetTenantId: string;
}

interface RemoveZoneMutationContext {
  readonly removedFrame: OpsCanvasGroupGeometry | undefined;
  readonly removedIndex: number;
  readonly removedZone: OpsCanvasProjectZone | undefined;
  readonly targetTenantId: string;
}

interface SnapshotMutationContext {
  readonly previousSnapshot: OpsCanvasSnapshotResponse | undefined;
  readonly targetTenantId: string;
}

export function useUpdateOpsCanvasZone(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasProjectZoneResponse,
    unknown,
    UpdateProjectZoneVariables,
    UpdateZoneMutationContext
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      return await teamHubData(
        runtime.client.api.PATCH(
          "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}",
          {
            body: variables.body,
            params: {
              path: {
                tenantId: targetTenantId,
                zoneId: variables.zoneId,
              },
            },
          },
        ),
      );
    },
    onError: (_error, variables, context) => {
      // R4-11, F12 & R8-07: Roll back ONLY fields that THIS PATCH optimistically
      // mutated AND that still carry our optimistic value, using non-creating
      // `peekOpsCanvasTenantSyncStore` so late rejections after eviction NEVER
      // allocate an orphaned store or QueryCache listener!
      if (!context || (!context.mutatedTitle && !context.mutatedColor)) return;
      const rollbackUpdater = (
        current: OpsCanvasSnapshotResponse | undefined,
      ): OpsCanvasSnapshotResponse | undefined => {
        if (!current) return undefined;
        const existing = safeActiveZones(current.zones);
        const match = existing.find((z) => z.zoneId === variables.zoneId);
        if (!match) return current;
        let changed = false;
        let nextTitle = match.title;
        let nextColor = match.color;
        if (
          context.mutatedTitle &&
          match.title === context.mutatedTitle.optimistic
        ) {
          nextTitle = context.mutatedTitle.previous;
          changed = true;
        }
        if (
          context.mutatedColor &&
          match.color === context.mutatedColor.optimistic
        ) {
          nextColor = context.mutatedColor.previous;
          changed = true;
        }
        if (!changed) return current;
        return upsertZoneInSnapshot(current, {
          ...match,
          color: nextColor,
          title: nextTitle,
        });
      };
      const syncStore = peekOpsCanvasTenantSyncStore(
        queryClient,
        context.targetTenantId,
      );
      if (syncStore) {
        syncStore.applyLocalCachePatch(queryClient, rollbackUpdater);
      } else {
        queryClient.setQueryData<OpsCanvasSnapshotResponse>(
          opsCanvasSnapshotQueryKey(context.targetTenantId),
          rollbackUpdater,
        );
      }
    },
    onMutate: (variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      const key = opsCanvasSnapshotQueryKey(targetTenantId);
      const previousSnapshot =
        queryClient.getQueryData<OpsCanvasSnapshotResponse>(key);
      let mutatedTitle:
        | { readonly optimistic: string; readonly previous: string }
        | undefined;
      let mutatedColor:
        | { readonly optimistic: string; readonly previous: string | undefined }
        | undefined;
      if (
        previousSnapshot &&
        (typeof variables.body.title === "string" ||
          typeof variables.body.color === "string")
      ) {
        const currentZones = safeActiveZones(previousSnapshot.zones);
        const match = currentZones.find((z) => z.zoneId === variables.zoneId);
        if (match) {
          if (typeof variables.body.title === "string") {
            mutatedTitle = {
              optimistic: variables.body.title,
              previous: match.title,
            };
          }
          if (typeof variables.body.color === "string") {
            mutatedColor = {
              optimistic: variables.body.color,
              previous: match.color,
            };
          }
          const optimisticUpdater = (
            current: OpsCanvasSnapshotResponse | undefined,
          ): OpsCanvasSnapshotResponse | undefined =>
            current
              ? upsertZoneInSnapshot(current, {
                  ...match,
                  color: mutatedColor ? mutatedColor.optimistic : match.color,
                  title: mutatedTitle ? mutatedTitle.optimistic : match.title,
                })
              : undefined;
          const syncStore = peekOpsCanvasTenantSyncStore(
            queryClient,
            targetTenantId,
          );
          if (syncStore) {
            syncStore.applyLocalCachePatch(queryClient, optimisticUpdater);
          } else {
            queryClient.setQueryData<OpsCanvasSnapshotResponse>(
              key,
              optimisticUpdater,
            );
          }
        }
      }
      return { mutatedColor, mutatedTitle, targetTenantId };
    },
    onSettled: (_data, _error, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      invalidateZoneReadCaches(queryClient, targetTenantId, {
        includeContext: true,
      });
    },
    onSuccess: (res, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(targetTenantId),
        (current) =>
          current && res && typeof res === "object"
            ? upsertZoneInSnapshot(current, res.zone)
            : current,
      );
    },
  });
}

export interface ZoneIdVariables {
  readonly tenantId: string;
  readonly zoneId: string;
}

export function useDeleteOpsCanvasZone(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    DeleteOpsCanvasProjectZoneResponse,
    unknown,
    ZoneIdVariables,
    RemoveZoneMutationContext
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      return await teamHubData(
        runtime.client.api.DELETE(
          "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}",
          {
            params: {
              path: {
                tenantId: targetTenantId,
                zoneId: variables.zoneId,
              },
            },
          },
        ),
      );
    },
    onError: (_error, variables, context) => {
      const targetTenantId =
        context?.targetTenantId ?? variables.tenantId ?? defaultTenantId;
      const syncStore = peekOpsCanvasTenantSyncStore(
        queryClient,
        targetTenantId,
      );
      const held = syncStore?.endOptimisticZoneLifecycleHide(
        variables.zoneId,
        "reverted",
      );
      // R7-07: If an authoritative snapshot already confirmed server deletion,
      // do not resurrect the deleted zone on rollback.
      if (held?.authoritativelyDeleted) return;
      // R4-11, F11, R6-06 & R7-06: Re-insert ONLY the deleted zone and its
      // latest confirmed frame state (`absent` -> undefined, never stale
      // `context.removedFrame`) via local cache patch.
      const zoneToRestore = held?.zone ?? context?.removedZone;
      if (!zoneToRestore) return;
      const frameToRestore = held
        ? held.frame.kind === "present"
          ? held.frame.value
          : undefined
        : context?.removedFrame;
      const removedIndex = context?.removedIndex ?? -1;
      const restoreUpdater = (
        current: OpsCanvasSnapshotResponse | undefined,
      ): OpsCanvasSnapshotResponse | undefined =>
        current
          ? restoreRemovedZoneInSnapshot(
              current,
              zoneToRestore,
              removedIndex,
              frameToRestore,
            )
          : undefined;
      if (syncStore) {
        syncStore.applyLocalCachePatch(queryClient, restoreUpdater);
      } else {
        queryClient.setQueryData<OpsCanvasSnapshotResponse>(
          opsCanvasSnapshotQueryKey(targetTenantId),
          restoreUpdater,
        );
      }
    },
    onMutate: (variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      const key = opsCanvasSnapshotQueryKey(targetTenantId);
      const previousSnapshot =
        queryClient.getQueryData<OpsCanvasSnapshotResponse>(key);
      let removedZone: OpsCanvasProjectZone | undefined;
      let removedIndex = -1;
      let removedFrame: OpsCanvasGroupGeometry | undefined;
      if (previousSnapshot) {
        const existing = safeActiveZones(previousSnapshot.zones);
        removedIndex = existing.findIndex((z) => z.zoneId === variables.zoneId);
        if (removedIndex >= 0) {
          removedZone = existing[removedIndex];
        }
        if (Array.isArray(previousSnapshot.layout?.groups)) {
          removedFrame = previousSnapshot.layout.groups.find(
            (g) => g && g.id === variables.zoneId,
          );
        }
        if (removedZone) {
          getOpsCanvasTenantSyncStore(
            queryClient,
            targetTenantId,
          ).beginOptimisticZoneLifecycleHide(
            queryClient,
            variables.zoneId,
            removedZone,
            removedFrame,
            (current) => removeZoneFromSnapshot(current, variables.zoneId),
          );
        }
      }
      return { removedFrame, removedIndex, removedZone, targetTenantId };
    },
    onSettled: (_data, _error, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      invalidateZoneReadCaches(queryClient, targetTenantId, {
        includeContext: true,
      });
    },
    onSuccess: (_data, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      peekOpsCanvasTenantSyncStore(
        queryClient,
        targetTenantId,
      )?.endOptimisticZoneLifecycleHide(variables.zoneId, "confirmed");
    },
  });
}

export interface ZoneMemberVariables {
  readonly tenantId: string;
  readonly zoneId: string;
  readonly member: OpsCanvasZoneMemberMutationRequest;
}

export function useAddOpsCanvasZoneMember(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasZoneMemberMutationResponse,
    unknown,
    ZoneMemberVariables,
    SnapshotMutationContext
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
          {
            body: variables.member,
            params: {
              path: {
                tenantId: targetTenantId,
                zoneId: variables.zoneId,
              },
            },
          },
        ),
      );
    },
    onError: (_error, variables, context) => {
      if (!context?.previousSnapshot) return;
      // Scope optimistic rollback strictly to the failed membership addition on
      // the current cache so newer SSE layout/node updates are never clobbered.
      const prevZones = Array.isArray(context.previousSnapshot.zones)
        ? context.previousSnapshot.zones
        : [];
      const prevZone = prevZones.find((z) => z?.zoneId === variables.zoneId);
      const wasAlreadyMember = prevZone
        ? variables.member.kind === "room"
          ? Array.isArray(prevZone.memberRoomIds) &&
            prevZone.memberRoomIds.includes(variables.member.id)
          : Array.isArray(prevZone.memberAgentIds) &&
            prevZone.memberAgentIds.includes(variables.member.id)
        : false;
      if (wasAlreadyMember) return;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(context.targetTenantId),
        (current) =>
          current
            ? mutateZoneMemberInSnapshot(
                current,
                variables.zoneId,
                variables.member,
                "remove",
              )
            : current,
      );
    },
    onMutate: (variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      const key = opsCanvasSnapshotQueryKey(targetTenantId);
      const previousSnapshot =
        queryClient.getQueryData<OpsCanvasSnapshotResponse>(key);
      if (previousSnapshot) {
        queryClient.setQueryData<OpsCanvasSnapshotResponse>(
          key,
          mutateZoneMemberInSnapshot(
            previousSnapshot,
            variables.zoneId,
            variables.member,
            "add",
          ),
        );
      }
      return { previousSnapshot, targetTenantId };
    },
    onSettled: (_data, _error, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      invalidateZoneReadCaches(queryClient, targetTenantId, {
        includeContext: true,
      });
    },
    onSuccess: (res, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(targetTenantId),
        (current) =>
          current
            ? patchZoneMemberConfirmedInSnapshot(
                current,
                variables.zoneId,
                variables.member,
                "add",
                res?.zone,
              )
            : current,
      );
    },
  });
}

export function useRemoveOpsCanvasZoneMember(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasZoneMemberMutationResponse,
    unknown,
    ZoneMemberVariables,
    SnapshotMutationContext
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      return await teamHubData(
        runtime.client.api.DELETE(
          "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
          {
            params: {
              path: {
                memberId: variables.member.id,
                memberKind: variables.member.kind,
                tenantId: targetTenantId,
                zoneId: variables.zoneId,
              },
            },
          },
        ),
      );
    },
    onError: (_error, variables, context) => {
      if (!context?.previousSnapshot) return;
      // Scope optimistic rollback strictly to the failed membership removal on
      // the current cache so newer SSE layout/node updates are never clobbered.
      const prevZones = Array.isArray(context.previousSnapshot.zones)
        ? context.previousSnapshot.zones
        : [];
      const prevZone = prevZones.find((z) => z?.zoneId === variables.zoneId);
      const wasPreviouslyMember = prevZone
        ? variables.member.kind === "room"
          ? Array.isArray(prevZone.memberRoomIds) &&
            prevZone.memberRoomIds.includes(variables.member.id)
          : Array.isArray(prevZone.memberAgentIds) &&
            prevZone.memberAgentIds.includes(variables.member.id)
        : false;
      if (!wasPreviouslyMember) return;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(context.targetTenantId),
        (current) =>
          current
            ? mutateZoneMemberInSnapshot(
                current,
                variables.zoneId,
                variables.member,
                "add",
              )
            : current,
      );
    },
    onMutate: (variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      const key = opsCanvasSnapshotQueryKey(targetTenantId);
      const previousSnapshot =
        queryClient.getQueryData<OpsCanvasSnapshotResponse>(key);
      if (previousSnapshot) {
        queryClient.setQueryData<OpsCanvasSnapshotResponse>(
          key,
          mutateZoneMemberInSnapshot(
            previousSnapshot,
            variables.zoneId,
            variables.member,
            "remove",
          ),
        );
      }
      return { previousSnapshot, targetTenantId };
    },
    onSettled: (_data, _error, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      invalidateZoneReadCaches(queryClient, targetTenantId, {
        includeContext: true,
      });
    },
    onSuccess: (res, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(targetTenantId),
        (current) =>
          current
            ? patchZoneMemberConfirmedInSnapshot(
                current,
                variables.zoneId,
                variables.member,
                "remove",
                res?.zone,
              )
            : current,
      );
    },
  });
}

export function usePauseOpsCanvasZone(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasProjectZonePauseResponse,
    unknown,
    ZoneIdVariables
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/pause",
          {
            params: {
              path: {
                tenantId: targetTenantId,
                zoneId: variables.zoneId,
              },
            },
          },
        ),
      );
    },
    onSettled: (_data, _error, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      invalidateZoneReadCaches(queryClient, targetTenantId, {
        includeInbox: true,
      });
    },
    onSuccess: (res, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(targetTenantId),
        (current) =>
          current && res && typeof res === "object"
            ? upsertZoneInSnapshot(current, res.zone)
            : current,
      );
    },
  });
}

export function useResumeOpsCanvasZone(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasProjectZoneResumeResponse,
    unknown,
    ZoneIdVariables
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/resume",
          {
            params: {
              path: {
                tenantId: targetTenantId,
                zoneId: variables.zoneId,
              },
            },
          },
        ),
      );
    },
    onSettled: (_data, _error, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      invalidateZoneReadCaches(queryClient, targetTenantId);
    },
    onSuccess: (res, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(targetTenantId),
        (current) =>
          current && res && typeof res === "object"
            ? upsertZoneInSnapshot(current, res.zone)
            : current,
      );
    },
  });
}

export function useArchiveOpsCanvasZone(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasProjectZoneArchiveResponse,
    unknown,
    ZoneIdVariables,
    RemoveZoneMutationContext
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/archive",
          {
            params: {
              path: {
                tenantId: targetTenantId,
                zoneId: variables.zoneId,
              },
            },
          },
        ),
      );
    },
    onError: (_error, variables, context) => {
      const targetTenantId =
        context?.targetTenantId ?? variables.tenantId ?? defaultTenantId;
      const syncStore = peekOpsCanvasTenantSyncStore(
        queryClient,
        targetTenantId,
      );
      const held = syncStore?.endOptimisticZoneLifecycleHide(
        variables.zoneId,
        "reverted",
      );
      // R7-07: If an authoritative snapshot already confirmed server deletion,
      // do not resurrect the deleted zone on rollback.
      if (held?.authoritativelyDeleted) return;
      // R4-11, F11, R6-06 & R7-06: Re-insert ONLY the archived zone and its
      // latest confirmed frame state (`absent` -> undefined, never stale
      // `context.removedFrame`) via local cache patch.
      const zoneToRestore = held?.zone ?? context?.removedZone;
      if (!zoneToRestore) return;
      const frameToRestore = held
        ? held.frame.kind === "present"
          ? held.frame.value
          : undefined
        : context?.removedFrame;
      const removedIndex = context?.removedIndex ?? -1;
      const restoreUpdater = (
        current: OpsCanvasSnapshotResponse | undefined,
      ): OpsCanvasSnapshotResponse | undefined =>
        current
          ? restoreRemovedZoneInSnapshot(
              current,
              zoneToRestore,
              removedIndex,
              frameToRestore,
            )
          : undefined;
      if (syncStore) {
        syncStore.applyLocalCachePatch(queryClient, restoreUpdater);
      } else {
        queryClient.setQueryData<OpsCanvasSnapshotResponse>(
          opsCanvasSnapshotQueryKey(targetTenantId),
          restoreUpdater,
        );
      }
    },
    onMutate: (variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      const key = opsCanvasSnapshotQueryKey(targetTenantId);
      const previousSnapshot =
        queryClient.getQueryData<OpsCanvasSnapshotResponse>(key);
      let removedZone: OpsCanvasProjectZone | undefined;
      let removedIndex = -1;
      let removedFrame: OpsCanvasGroupGeometry | undefined;
      if (previousSnapshot) {
        const existing = safeActiveZones(previousSnapshot.zones);
        removedIndex = existing.findIndex((z) => z.zoneId === variables.zoneId);
        if (removedIndex >= 0) {
          removedZone = existing[removedIndex];
        }
        if (Array.isArray(previousSnapshot.layout?.groups)) {
          removedFrame = previousSnapshot.layout.groups.find(
            (g) => g && g.id === variables.zoneId,
          );
        }
        if (removedZone) {
          getOpsCanvasTenantSyncStore(
            queryClient,
            targetTenantId,
          ).beginOptimisticZoneLifecycleHide(
            queryClient,
            variables.zoneId,
            removedZone,
            removedFrame,
            (current) => removeZoneFromSnapshot(current, variables.zoneId),
          );
        }
      }
      return { removedFrame, removedIndex, removedZone, targetTenantId };
    },
    onSettled: (_data, _error, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      invalidateZoneReadCaches(queryClient, targetTenantId, {
        includeContext: true,
      });
    },
    onSuccess: (_data, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      peekOpsCanvasTenantSyncStore(
        queryClient,
        targetTenantId,
      )?.endOptimisticZoneLifecycleHide(variables.zoneId, "confirmed");
    },
  });
}
