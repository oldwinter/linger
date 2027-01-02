import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, type RefObject } from "react";

import { needsYouInboxQueryKey } from "@/features/rooms/action-center/use-needs-you-inbox";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import {
  generateHandoffOperationId,
  normalizeHandoffWire,
  safeValidHandoffWires,
} from "./ops-canvas-handoff-model";
import {
  extractOpsCanvasError,
  opsCanvasSnapshotQueryKey,
} from "./ops-canvas-queries";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  CreateOpsCanvasHandoffWireRequest,
  DeleteOpsCanvasHandoffWireResponse,
  OpsCanvasActionError,
  OpsCanvasHandoffWire,
  OpsCanvasHandoffWireDecisionRequest,
  OpsCanvasHandoffWireDecisionResponse,
  OpsCanvasHandoffWireMutationResponse,
  OpsCanvasHandoffWireSendBackRequest,
  OpsCanvasHandoffWireSendBackResponse,
  OpsCanvasHandoffWireUpdateResponse,
  OpsCanvasSnapshotResponse,
  UpdateOpsCanvasHandoffWireRequest,
} from "./ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./workflow-phase3-lingerx/ops-canvas-phase3.messages";
import {
  generateSendBackOperationId,
  isActionableReviewOrApprovalRun,
} from "./workflow-phase3-lingerx/ops-canvas-workflow-model";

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

export function upsertWireInSnapshot(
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
      if (isActionableReviewOrApprovalRun(run) && run.approvalRequestId) {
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
          current &&
          res &&
          typeof res === "object" &&
          res.wire &&
          typeof res.wire === "object"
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
          current &&
          res &&
          typeof res === "object" &&
          res.wire &&
          typeof res.wire === "object"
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
          current &&
          res &&
          typeof res === "object" &&
          res.wire &&
          typeof res.wire === "object"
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
          current &&
          res &&
          typeof res === "object" &&
          res.wire &&
          typeof res.wire === "object"
            ? upsertWireInSnapshot(current, res.wire)
            : current,
      );
    },
  });
}

export interface HandoffWireSendBackVariables {
  readonly tenantId: string;
  readonly wireId: string;
  readonly body: OpsCanvasHandoffWireSendBackRequest;
}

export function useSendBackOpsCanvasHandoffWire(defaultTenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation<
    OpsCanvasHandoffWireSendBackResponse,
    unknown,
    HandoffWireSendBackVariables
  >({
    mutationFn: async (variables) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const targetTenantId = variables.tenantId || defaultTenantId;
      const sendBackOperationId =
        variables.body.sendBackOperationId?.trim() ||
        generateSendBackOperationId();
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/send-back",
          {
            body: {
              ...variables.body,
              sendBackOperationId,
            },
            params: {
              header: {
                "Idempotency-Key": sendBackOperationId,
              },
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
          current &&
          res &&
          typeof res === "object" &&
          res.wire &&
          typeof res.wire === "object"
            ? upsertWireInSnapshot(current, res.wire)
            : current,
      );
    },
  });
}

export interface HandoffDecisionSessionTarget {
  readonly wireId: string;
  readonly operationId: string;
}

export interface HandoffSendBackInput {
  readonly feedback: string;
  readonly reason?: string;
  readonly sendBackOperationId: string;
}

export interface UseOpsCanvasHandoffDecisionHandlersOptions {
  readonly tenantId: string;
  readonly readOnly: boolean;
  readonly sessionTarget: HandoffDecisionSessionTarget | null;
  readonly mountedRef: RefObject<boolean>;
  readonly activeTenantRef: RefObject<string>;
  readonly onSetError: (error: OpsCanvasActionError | null) => void;
  readonly onCloseApproval: () => void;
  readonly onStatusNotice: (notice: string) => void;
}

/**
 * Coordinates approve / reject / send-back handoff run mutations behind a
 * single in-flight latch and tenant-staleness guard.
 */
export function useOpsCanvasHandoffDecisionHandlers({
  activeTenantRef,
  mountedRef,
  onCloseApproval,
  onSetError,
  onStatusNotice,
  readOnly,
  sessionTarget,
  tenantId,
}: UseOpsCanvasHandoffDecisionHandlersOptions) {
  const t = useT();
  const approveHandoffMutation = useApproveOpsCanvasHandoffWire(tenantId);
  const rejectHandoffMutation = useRejectOpsCanvasHandoffWire(tenantId);
  const sendBackHandoffMutation = useSendBackOpsCanvasHandoffWire(tenantId);
  const decisionWireInFlightRef = useRef(false);

  const handleApproveHandoffRun = useCallback(
    (reason?: string) => {
      if (readOnly || !sessionTarget || decisionWireInFlightRef.current) return;
      decisionWireInFlightRef.current = true;
      const { operationId, wireId } = sessionTarget;
      const requestedTenantId = tenantId;
      const isStillCurrent = () =>
        mountedRef.current && activeTenantRef.current === requestedTenantId;
      onSetError(null);
      approveHandoffMutation.mutate(
        {
          body: {
            operationId,
            ...(reason ? { reason } : {}),
          },
          tenantId: requestedTenantId,
          wireId,
        },
        {
          onError: (err) => {
            if (!isStillCurrent()) return;
            onSetError(extractOpsCanvasError(err));
          },
          onSettled: () => {
            decisionWireInFlightRef.current = false;
          },
          onSuccess: () => {
            if (!isStillCurrent()) return;
            onCloseApproval();
            onStatusNotice(t(m.handoffNoticeApproved));
          },
        },
      );
    },
    [
      activeTenantRef,
      approveHandoffMutation,
      mountedRef,
      onCloseApproval,
      onSetError,
      onStatusNotice,
      readOnly,
      sessionTarget,
      t,
      tenantId,
    ],
  );

  const handleRejectHandoffRun = useCallback(
    (reason?: string) => {
      if (readOnly || !sessionTarget || decisionWireInFlightRef.current) return;
      decisionWireInFlightRef.current = true;
      const { operationId, wireId } = sessionTarget;
      const requestedTenantId = tenantId;
      const isStillCurrent = () =>
        mountedRef.current && activeTenantRef.current === requestedTenantId;
      onSetError(null);
      rejectHandoffMutation.mutate(
        {
          body: {
            operationId,
            ...(reason ? { reason } : {}),
          },
          tenantId: requestedTenantId,
          wireId,
        },
        {
          onError: (err) => {
            if (!isStillCurrent()) return;
            onSetError(extractOpsCanvasError(err));
          },
          onSettled: () => {
            decisionWireInFlightRef.current = false;
          },
          onSuccess: () => {
            if (!isStillCurrent()) return;
            onCloseApproval();
            onStatusNotice(t(m.handoffNoticeRejected));
          },
        },
      );
    },
    [
      activeTenantRef,
      mountedRef,
      onCloseApproval,
      onSetError,
      onStatusNotice,
      readOnly,
      rejectHandoffMutation,
      sessionTarget,
      t,
      tenantId,
    ],
  );

  const handleSendBackHandoffRun = useCallback(
    (input: HandoffSendBackInput, onSent?: () => void) => {
      if (readOnly || !sessionTarget || decisionWireInFlightRef.current) return;
      decisionWireInFlightRef.current = true;
      const { operationId, wireId } = sessionTarget;
      const requestedTenantId = tenantId;
      const isStillCurrent = () =>
        mountedRef.current && activeTenantRef.current === requestedTenantId;
      onSetError(null);
      sendBackHandoffMutation.mutate(
        {
          body: {
            feedback: input.feedback,
            operationId,
            ...(input.reason ? { reason: input.reason } : {}),
            sendBackOperationId: input.sendBackOperationId,
          },
          tenantId: requestedTenantId,
          wireId,
        },
        {
          onError: (err) => {
            if (!isStillCurrent()) return;
            onSetError(extractOpsCanvasError(err));
          },
          onSettled: () => {
            decisionWireInFlightRef.current = false;
          },
          onSuccess: (res) => {
            if (!isStillCurrent()) return;
            if (
              !res ||
              typeof res !== "object" ||
              typeof res.sendBackCount !== "number" ||
              !Number.isFinite(res.sendBackCount) ||
              typeof res.sendBackLimit !== "number" ||
              !Number.isFinite(res.sendBackLimit)
            ) {
              onSetError({ code: "OPS_CANVAS_UNAVAILABLE" });
              return;
            }
            onSent?.();
            onStatusNotice(
              t(p3.sendBackNoticeSuccess, {
                count: res.sendBackCount,
                limit: res.sendBackLimit,
              }),
            );
          },
        },
      );
    },
    [
      activeTenantRef,
      mountedRef,
      onSetError,
      onStatusNotice,
      readOnly,
      sendBackHandoffMutation,
      sessionTarget,
      t,
      tenantId,
    ],
  );

  return {
    approving: approveHandoffMutation.isPending,
    handleApproveHandoffRun,
    handleRejectHandoffRun,
    handleSendBackHandoffRun,
    rejecting: rejectHandoffMutation.isPending,
    sendingBack: sendBackHandoffMutation.isPending,
  };
}
