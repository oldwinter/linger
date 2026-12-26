import { useMutation, useQueryClient } from "@tanstack/react-query";

import { needsYouInboxQueryKey } from "@/features/rooms/action-center/use-needs-you-inbox";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import { generateHandoffOperationId } from "./ops-canvas-handoff-model";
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

function pruneApprovalNodes(
  nodes: OpsCanvasSnapshotResponse["nodes"],
  removedApprovalIds: ReadonlySet<string>,
): OpsCanvasSnapshotResponse["nodes"] {
  const next: OpsCanvasSnapshotResponse["nodes"] = [];
  for (const node of nodes) {
    if (removedApprovalIds.has(node.id)) continue;
    if (node.blockedBy.some((id) => removedApprovalIds.has(id))) {
      next.push({
        ...node,
        blockedBy: node.blockedBy.filter((id) => !removedApprovalIds.has(id)),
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
  if (!wire || typeof wire !== "object" || typeof wire.wireId !== "string") {
    return snapshot;
  }
  const existing = Array.isArray(snapshot.handoffWires)
    ? snapshot.handoffWires.filter((item): item is OpsCanvasHandoffWire =>
        Boolean(
          item && typeof item === "object" && typeof item.wireId === "string",
        ),
      )
    : [];
  const index = existing.findIndex((item) => item.wireId === wire.wireId);
  const nextWires =
    index >= 0
      ? existing.map((item, idx) => (idx === index ? wire : item))
      : [...existing, wire];

  const activeApprovalIds = new Set<string>();
  for (const w of nextWires) {
    for (const run of w.pendingRuns) {
      if (run.status === "awaiting_approval" && run.approvalRequestId) {
        activeApprovalIds.add(`approval:${run.approvalRequestId}`);
      }
    }
  }

  const prevWire = index >= 0 ? existing[index] : undefined;
  const staleApprovalIds = new Set<string>();
  if (prevWire) {
    for (const run of prevWire.pendingRuns) {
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
    edges: snapshot.edges.filter(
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
  const existing = Array.isArray(snapshot.handoffWires)
    ? snapshot.handoffWires
    : [];
  const target = existing.find((item) => item.wireId === wireId);
  const removedApprovalNodeIds = new Set<string>();
  if (target) {
    for (const run of target.pendingRuns) {
      if (run.approvalRequestId) {
        removedApprovalNodeIds.add(`approval:${run.approvalRequestId}`);
      }
    }
  }
  const wireEdgeId = `edge:handoff_wire:${wireId}`;
  return {
    ...snapshot,
    edges: snapshot.edges.filter(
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
          current ? upsertWireInSnapshot(current, res.wire) : current,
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
          current ? upsertWireInSnapshot(current, res.wire) : current,
      );
    },
  });
}

export interface DeleteHandoffWireVariables {
  readonly tenantId: string;
  readonly wireId: string;
}

interface DeleteHandoffWireContext {
  readonly previousSnapshot: OpsCanvasSnapshotResponse | undefined;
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
      if (!context?.previousSnapshot) return;
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(context.targetTenantId),
        context.previousSnapshot,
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
          removeWireFromSnapshot(previousSnapshot, variables.wireId),
        );
      }
      return { previousSnapshot, targetTenantId };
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
          current ? upsertWireInSnapshot(current, res.wire) : current,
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
          current ? upsertWireInSnapshot(current, res.wire) : current,
      );
    },
  });
}
