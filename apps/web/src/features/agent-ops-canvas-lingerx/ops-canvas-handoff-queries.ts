import { useMutation, useQueryClient } from "@tanstack/react-query";

import { needsYouInboxQueryKey } from "@/features/rooms/action-center/use-needs-you-inbox";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import {
  generateHandoffOperationId,
  normalizeHandoffWire,
  safeValidHandoffWires,
} from "./ops-canvas-handoff-model";
import { opsCanvasSnapshotQueryKey } from "./ops-canvas-queries";
import type {
  CreateOpsCanvasHandoffWireRequest,
  DeleteOpsCanvasHandoffWireResponse,
  OpsCanvasHandoffWire,
  OpsCanvasHandoffWireDecisionRequest,
  OpsCanvasHandoffWireDecisionResponse,
  OpsCanvasHandoffWireMutationResponse,
  OpsCanvasHandoffWireUpdateResponse,
  OpsCanvasSnapshotResponse,
  UpdateOpsCanvasHandoffWireRequest,
} from "./ops-canvas-types";

function safePendingRuns(
  wire: OpsCanvasHandoffWire | null | undefined,
): OpsCanvasHandoffWire["pendingRuns"] {
  if (!wire || typeof wire !== "object" || !Array.isArray(wire.pendingRuns)) {
    return [];
  }
  return wire.pendingRuns.filter((run) =>
    Boolean(run && typeof run === "object"),
  );
}

function safeValidWires(
  wires: OpsCanvasSnapshotResponse["handoffWires"],
): OpsCanvasHandoffWire[] {
  return safeValidHandoffWires(wires);
}

function safeValidEdges(
  edges: OpsCanvasSnapshotResponse["edges"],
): OpsCanvasSnapshotResponse["edges"] {
  if (!Array.isArray(edges)) return [];
  return edges.filter((edge) => Boolean(edge && typeof edge === "object"));
}

function pruneApprovalNodes(
  nodes: OpsCanvasSnapshotResponse["nodes"],
  removedApprovalIds: ReadonlySet<string>,
): OpsCanvasSnapshotResponse["nodes"] {
  if (!Array.isArray(nodes)) return [];
  const next: OpsCanvasSnapshotResponse["nodes"] = [];
  for (const node of nodes) {
    if (!node || typeof node !== "object" || typeof node.id !== "string") {
      continue;
    }
    if (removedApprovalIds.has(node.id)) continue;
    const blockedBy = Array.isArray(node.blockedBy) ? node.blockedBy : [];
    if (blockedBy.some((id) => removedApprovalIds.has(id))) {
      next.push({
        ...node,
        blockedBy: blockedBy.filter((id) => !removedApprovalIds.has(id)),
      });
    } else {
      next.push(node);
    }
  }
  return next;
}

function upsertWireInSnapshot(
  snapshot: OpsCanvasSnapshotResponse,
  wire: OpsCanvasHandoffWire | null | undefined,
): OpsCanvasSnapshotResponse {
  if (!snapshot || typeof snapshot !== "object") {
    return snapshot;
  }
  const normalizedWire = normalizeHandoffWire(wire);
  if (!normalizedWire) {
    return snapshot;
  }
  const existing = safeValidWires(snapshot.handoffWires);
  const index = existing.findIndex(
    (item) => item.wireId === normalizedWire.wireId,
  );
  const nextWires =
    index >= 0
      ? existing.map((item, idx) => (idx === index ? normalizedWire : item))
      : [...existing, normalizedWire];

  const activeApprovalIds = new Set<string>();
  for (const w of nextWires) {
    for (const run of safePendingRuns(w)) {
      if (run.status === "awaiting_approval" && run.approvalRequestId) {
        activeApprovalIds.add(`approval:${run.approvalRequestId}`);
      }
    }
  }

  const prevWire = index >= 0 ? existing[index] : undefined;
  const staleApprovalIds = new Set<string>();
  if (prevWire) {
    for (const run of safePendingRuns(prevWire)) {
      if (run.approvalRequestId) {
        const nodeId = `approval:${run.approvalRequestId}`;
        if (!activeApprovalIds.has(nodeId)) {
          staleApprovalIds.add(nodeId);
        }
      }
    }
  }

  if (staleApprovalIds.size === 0) {
    return { ...snapshot, handoffWires: nextWires };
  }

  return {
    ...snapshot,
    edges: safeValidEdges(snapshot.edges).filter(
      (edge) =>
        !staleApprovalIds.has(edge.fromNodeId) &&
        !staleApprovalIds.has(edge.toNodeId),
    ),
    handoffWires: nextWires,
    nodes: pruneApprovalNodes(snapshot.nodes, staleApprovalIds),
  };
}

function removeWireFromSnapshot(
  snapshot: OpsCanvasSnapshotResponse,
  wireId: string,
): OpsCanvasSnapshotResponse {
  if (!snapshot || typeof snapshot !== "object") {
    return snapshot;
  }
  const existing = safeValidWires(snapshot.handoffWires);
  const target = existing.find((item) => item.wireId === wireId);
  const removedApprovalNodeIds = new Set<string>();
  if (target) {
    for (const run of safePendingRuns(target)) {
      if (run.approvalRequestId) {
        removedApprovalNodeIds.add(`approval:${run.approvalRequestId}`);
      }
    }
  }
  const wireEdgeId = `edge:handoff_wire:${wireId}`;
  return {
    ...snapshot,
    edges: safeValidEdges(snapshot.edges).filter(
      (edge) =>
        !(edge.kind === "handoff_wire" && edge.id === wireEdgeId) &&
        !removedApprovalNodeIds.has(edge.fromNodeId) &&
        !removedApprovalNodeIds.has(edge.toNodeId),
    ),
    handoffWires: existing.filter((item) => item.wireId !== wireId),
    nodes: pruneApprovalNodes(snapshot.nodes, removedApprovalNodeIds),
  };
}

export interface CreateHandoffWireVariables {
  readonly tenantId: string;
  readonly body: CreateOpsCanvasHandoffWireRequest;
}

export function useCreateOpsCanvasHandoffWire(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasHandoffWireMutationResponse,
    unknown,
    CreateHandoffWireVariables
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      const operationId =
        variables.body.operationId?.trim() || generateHandoffOperationId();
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/ops-canvas/handoff-wires",
          {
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
          },
        ),
      );
    },
    onSettled: (_data, _error, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(targetTenantId),
      });
    },
    onSuccess: (res, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(targetTenantId),
        (current) =>
          current && res && typeof res === "object"
            ? upsertWireInSnapshot(current, res.wire)
            : current,
      );
    },
  });
}

export interface UpdateHandoffWireVariables {
  readonly tenantId: string;
  readonly wireId: string;
  readonly body: UpdateOpsCanvasHandoffWireRequest;
}

export function useUpdateOpsCanvasHandoffWire(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasHandoffWireUpdateResponse,
    unknown,
    UpdateHandoffWireVariables
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      return await teamHubData(
        runtime.client.api.PATCH(
          "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}",
          {
            body: variables.body,
            params: {
              path: {
                tenantId: targetTenantId,
                wireId: variables.wireId,
              },
            },
          },
        ),
      );
    },
    onSettled: (_data, _error, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(targetTenantId),
      });
    },
    onSuccess: (res, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(targetTenantId),
        (current) =>
          current && res && typeof res === "object"
            ? upsertWireInSnapshot(current, res.wire)
            : current,
      );
    },
  });
}

export interface DeleteHandoffWireVariables {
  readonly tenantId: string;
  readonly wireId: string;
}

interface DeleteHandoffWireContext {
  readonly removedIndex: number;
  readonly removedWire: OpsCanvasHandoffWire | undefined;
  readonly targetTenantId: string;
}

export function useDeleteOpsCanvasHandoffWire(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    DeleteOpsCanvasHandoffWireResponse,
    unknown,
    DeleteHandoffWireVariables,
    DeleteHandoffWireContext
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      return await teamHubData(
        runtime.client.api.DELETE(
          "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}",
          {
            params: {
              path: {
                tenantId: targetTenantId,
                wireId: variables.wireId,
              },
            },
          },
        ),
      );
    },
    onError: (_error, _variables, context) => {
      if (!context?.removedWire) return;
      const { removedIndex, removedWire, targetTenantId } = context;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(targetTenantId),
        (current) => {
          // R8-04: NEVER recreate an evicted (`undefined`) cache entry from an
          // optimistic rollback, and re-insert only the failed wire without
          // reverting unrelated layout or zone edits.
          if (!current) return undefined;
          const existing = Array.isArray(current.handoffWires)
            ? current.handoffWires
            : [];
          if (existing.some((wire) => wire?.wireId === removedWire.wireId)) {
            return current;
          }
          const insertAt = Math.max(0, Math.min(removedIndex, existing.length));
          return {
            ...current,
            handoffWires: [
              ...existing.slice(0, insertAt),
              removedWire,
              ...existing.slice(insertAt),
            ],
          };
        },
      );
    },
    onMutate: (variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      const key = opsCanvasSnapshotQueryKey(targetTenantId);
      const previousSnapshot =
        queryClient.getQueryData<OpsCanvasSnapshotResponse>(key);
      let removedWire: OpsCanvasHandoffWire | undefined;
      let removedIndex = -1;
      if (previousSnapshot) {
        const existing = Array.isArray(previousSnapshot.handoffWires)
          ? previousSnapshot.handoffWires
          : [];
        removedIndex = existing.findIndex(
          (wire) => wire?.wireId === variables.wireId,
        );
        if (removedIndex >= 0) {
          removedWire = existing[removedIndex];
        }
        queryClient.setQueryData<OpsCanvasSnapshotResponse>(key, (current) =>
          current
            ? removeWireFromSnapshot(current, variables.wireId)
            : undefined,
        );
      }
      return { removedIndex, removedWire, targetTenantId };
    },
    onSettled: (_data, _error, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(targetTenantId),
      });
    },
  });
}

export interface HandoffWireDecisionVariables {
  readonly tenantId: string;
  readonly wireId: string;
  readonly body: OpsCanvasHandoffWireDecisionRequest;
}

export function useApproveOpsCanvasHandoffWire(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasHandoffWireDecisionResponse,
    unknown,
    HandoffWireDecisionVariables
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/approve",
          {
            body: variables.body,
            params: {
              path: {
                tenantId: targetTenantId,
                wireId: variables.wireId,
              },
            },
          },
        ),
      );
    },
    onSettled: (_data, _error, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      void Promise.all([
        queryClient.invalidateQueries({
          exact: true,
          queryKey: opsCanvasSnapshotQueryKey(targetTenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: needsYouInboxQueryKey(targetTenantId),
        }),
      ]);
    },
    onSuccess: (res, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(targetTenantId),
        (current) =>
          current && res && typeof res === "object"
            ? upsertWireInSnapshot(current, res.wire)
            : current,
      );
    },
  });
}

export function useRejectOpsCanvasHandoffWire(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasHandoffWireDecisionResponse,
    unknown,
    HandoffWireDecisionVariables
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/reject",
          {
            body: variables.body,
            params: {
              path: {
                tenantId: targetTenantId,
                wireId: variables.wireId,
              },
            },
          },
        ),
      );
    },
    onSettled: (_data, _error, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      void Promise.all([
        queryClient.invalidateQueries({
          exact: true,
          queryKey: opsCanvasSnapshotQueryKey(targetTenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: needsYouInboxQueryKey(targetTenantId),
        }),
      ]);
    },
    onSuccess: (res, variables) => {
      const targetTenantId = variables.tenantId || defaultTenantId;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(targetTenantId),
        (current) =>
          current && res && typeof res === "object"
            ? upsertWireInSnapshot(current, res.wire)
            : current,
      );
    },
  });
}
