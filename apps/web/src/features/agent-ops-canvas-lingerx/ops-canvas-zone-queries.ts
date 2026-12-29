import { useMutation, useQueryClient } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import { opsCanvasSnapshotQueryKey } from "./ops-canvas-queries";
import {
  getOpsCanvasTenantSyncStore,
  patchZoneMemberConfirmedInSnapshot,
  peekOpsCanvasTenantSyncStore,
} from "./ops-canvas-sync-store";
import type {
  CreateOpsCanvasProjectZoneRequest,
  DeleteOpsCanvasProjectZoneResponse,
  OpsCanvasGroupGeometry,
  OpsCanvasProjectZone,
  OpsCanvasProjectZoneArchiveResponse,
  OpsCanvasProjectZoneMutationResponse,
  OpsCanvasProjectZonePauseResponse,
  OpsCanvasProjectZoneResponse,
  OpsCanvasProjectZoneResumeResponse,
  OpsCanvasSnapshotResponse,
  OpsCanvasZoneMemberMutationRequest,
  OpsCanvasZoneMemberMutationResponse,
  UpdateOpsCanvasProjectZoneRequest,
} from "./ops-canvas-types";
import {
  invalidateZoneReadCaches,
  mutateZoneMemberInSnapshot,
  removeZoneFromSnapshot,
  restoreRemovedZoneInSnapshot,
  upsertZoneInSnapshot,
} from "./ops-canvas-zone-cache-helpers";
import {
  generateZoneOperationId,
  safeActiveZones,
} from "./ops-canvas-zone-model";

export {
  opsCanvasMobileOutlineQueryKey,
  opsCanvasMountedContextPrefixQueryKey,
  opsCanvasMountedContextQueryKey,
  opsCanvasZonesPrefixQueryKey,
  opsCanvasZonesQueryKey,
  opsCanvasZoneWikiCandidatesQueryKey,
  useOpsCanvasArchivedZones,
  useOpsCanvasMobileOutline,
  useOpsCanvasMountedContext,
  useOpsCanvasZoneWikiCandidates,
  type OpsCanvasZoneWikiCandidate,
} from "./ops-canvas-zone-cache-helpers";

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
