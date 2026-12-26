import {
  Cancel01Icon,
  CheckmarkCircle02Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { useParams } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { useDocumentVisibility } from "@/features/live-studio/queries";
import type { StudioApprovalDrawer as ApprovalDrawerComponent } from "@/features/live-studio/studio-approval-drawer";
import type { LiveStudioAgentEntry } from "@/features/live-studio/types";
import {
  needsYouInboxQueryKey,
  useNeedsYouInbox,
} from "@/features/rooms/action-center/use-needs-you-inbox";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import {
  useOptionalTeamHubRuntime,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { OpsCanvasConflictBar } from "./ops-canvas-conflict-bar";
import { OpsCanvasHud } from "./ops-canvas-hud";
import { OpsCanvasMobileOutline } from "./ops-canvas-mobile-outline";
import {
  computeAutoLayout,
  detectLocalCycle,
  isCompletableNodeKind,
  isNodeNeedingAttention,
  mergeNodeGeometries,
  normalizeLens,
  prepareLayoutUpdatePayload,
  projectNodes,
  truncateCodePoints,
} from "./ops-canvas-model";
import {
  exportOpsCanvasDocument,
  extractOpsCanvasError,
  opsCanvasSnapshotQueryKey,
  useCancelOpsCanvasQueueAfter,
  useCreateOpsCanvasQueueAfter,
  useLegacyOpsCanvasFallback,
  useOpsCanvasSnapshot,
  useSaveOpsCanvasLayout,
} from "./ops-canvas-queries";
import { OpsCanvasStage } from "./ops-canvas-stage";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasActionError,
  OpsCanvasGroupContextExtension,
  OpsCanvasGroupGeometry,
  OpsCanvasHandoffWireExtension,
  OpsCanvasLens,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasPendingWire,
  OpsCanvasProjectedNode,
  OpsCanvasStageSize,
  OpsCanvasViewport,
} from "./ops-canvas-types";
import {
  OPS_CANVAS_DEFAULT_STAGE_SIZE,
  OPS_CANVAS_DEFAULT_VIEWPORT,
  OPS_CANVAS_DETAIL_HEIGHT,
  OPS_CANVAS_DETAIL_WIDTH,
  clampCoordinate,
  clampViewportForUi,
  computeFitViewport,
  computeFlightViewport,
  isPointInsideGroup,
  zoomViewportAroundPoint,
} from "./ops-canvas-viewport";

export interface OpsCanvasViewProps {
  readonly StudioApprovalDrawer: typeof ApprovalDrawerComponent;
  readonly handoffWireExtension?: OpsCanvasHandoffWireExtension;
  readonly groupContextExtension?: OpsCanvasGroupContextExtension;
}

interface ApprovalDrawerTarget {
  readonly nodeId: string;
  readonly decisionId: string | null;
  readonly agent: LiveStudioAgentEntry;
}

function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia("(max-width: 767.98px)").matches;
  });

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return undefined;
    }
    const media = window.matchMedia("(max-width: 767.98px)");
    const sync = () => setIsMobile(media.matches);
    sync();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", sync);
      return () => media.removeEventListener("change", sync);
    }
    return undefined;
  }, []);

  return isMobile;
}

function buildApprovalAgentEntry(
  node: OpsCanvasNode,
  displayName: string,
  fallbackRole: string,
): LiveStudioAgentEntry {
  return {
    actor_id: node.agentId || node.id,
    avatar_key: "",
    compacting: false,
    decision_id: node.approvalId,
    display_name: displayName,
    error_streak: 0,
    role: fallbackRole,
    room_id: node.roomId,
    state: "needs_you",
    updated_at: node.updatedAt,
    work_item_id: node.taskId,
  };
}

/**
 * Lazy-loaded entry point for Track A Wave A1 Agent Ops Canvas.
 * Keys `<OpsCanvasWorkspace>` by `tenantId` for complete tenant switch isolation.
 */
export default function OpsCanvasView(props: OpsCanvasViewProps) {
  const { tenantId = "" } = useParams();
  const runtime = useOptionalTeamHubRuntime();
  if (!runtime) return null;
  return (
    <OpsCanvasWorkspace
      key={tenantId}
      runtime={runtime}
      tenantId={tenantId}
      {...props}
    />
  );
}

function OpsCanvasWorkspace({
  StudioApprovalDrawer,
  groupContextExtension,
  handoffWireExtension,
  runtime,
  tenantId,
}: OpsCanvasViewProps & {
  readonly runtime: TeamHubRuntime;
  readonly tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const visible = useDocumentVisibility();
  const simple = useInterfaceMode()?.simple ?? true;
  const isMobile = useIsMobileViewport();

  const snapshotQuery = useOpsCanvasSnapshot(tenantId, visible);
  const readOnly = snapshotQuery.fallbackActive;
  const fallbackSnapshot = useLegacyOpsCanvasFallback(
    runtime.client,
    tenantId,
    readOnly,
    visible,
    simple,
  );
  const snapshot = readOnly ? fallbackSnapshot : snapshotQuery.data;

  const saveLayoutMutation = useSaveOpsCanvasLayout(tenantId);
  const createQueueMutation = useCreateOpsCanvasQueueAfter(tenantId);
  const cancelQueueMutation = useCancelOpsCanvasQueueAfter(tenantId);

  const [lens, setLens] = useState<OpsCanvasLens>("topology");
  const [viewport, setViewport] = useState<OpsCanvasViewport>(
    OPS_CANVAS_DEFAULT_VIEWPORT,
  );
  const [stageSize, setStageSize] = useState<OpsCanvasStageSize>(
    OPS_CANVAS_DEFAULT_STAGE_SIZE,
  );
  const [geometries, setGeometries] = useState<
    Map<string, OpsCanvasNodeGeometry>
  >(() => new Map());
  const [groups, setGroups] = useState<OpsCanvasGroupGeometry[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [expandedRoomNodeId, setExpandedRoomNodeId] = useState<string | null>(
    null,
  );
  const [pendingWire, setPendingWire] = useState<OpsCanvasPendingWire | null>(
    null,
  );
  const [approvalTarget, setApprovalTarget] =
    useState<ApprovalDrawerTarget | null>(null);
  const [actionError, setActionError] = useState<OpsCanvasActionError | null>(
    null,
  );
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [queuingPairKey, setQueuingPairKey] = useState<string | null>(null);
  const [cancellingRuleId, setCancellingRuleId] = useState<string | null>(null);

  const workspaceRef = useRef<HTMLElement>(null);
  const mountedRef = useRef(true);
  const activeTenantRef = useRef(tenantId);
  const isDraggingRef = useRef(false);
  const pendingRemoteSyncRef = useRef(false);
  const initializedLayoutRef = useRef(false);
  const redLightIndexRef = useRef(0);
  const observedPendingDecisionIdsRef = useRef(new Set<string>());
  const stageSizeRef = useRef(stageSize);
  const geometriesRef = useRef(geometries);
  const groupsRef = useRef(groups);
  const viewportRef = useRef(viewport);
  const lensRef = useRef(lens);

  useEffect(() => {
    mountedRef.current = true;
    activeTenantRef.current = tenantId;
    return () => {
      mountedRef.current = false;
    };
  }, [tenantId]);

  useEffect(() => {
    stageSizeRef.current = stageSize;
    geometriesRef.current = geometries;
    groupsRef.current = groups;
    viewportRef.current = viewport;
    lensRef.current = lens;
  }, [geometries, groups, lens, stageSize, viewport]);

  useEffect(() => {
    if (!statusNotice) return undefined;
    const timer = window.setTimeout(() => {
      setStatusNotice(null);
    }, 4_000);
    return () => window.clearTimeout(timer);
  }, [statusNotice]);

  const reportActionError = useCallback(
    (error: OpsCanvasActionError | null) => {
      if (error) {
        setStatusNotice(null);
      }
      setActionError(error);
    },
    [],
  );

  const nodes = useMemo(
    () => (Array.isArray(snapshot?.nodes) ? snapshot.nodes : []),
    [snapshot?.nodes],
  );
  const edges = useMemo(
    () => (Array.isArray(snapshot?.edges) ? snapshot.edges : []),
    [snapshot?.edges],
  );
  const conflicts = useMemo(
    () => (Array.isArray(snapshot?.conflicts) ? snapshot.conflicts : []),
    [snapshot?.conflicts],
  );
  const queueRules = useMemo(
    () => (Array.isArray(snapshot?.queueRules) ? snapshot.queueRules : []),
    [snapshot?.queueRules],
  );

  const activeQueueRules = useMemo(
    () =>
      queueRules.filter(
        (rule) => rule.status === "queued" || rule.status === "ready",
      ),
    [queueRules],
  );

  const projectionFallbacks = useMemo(
    () => ({
      everydaySummaryByStatus: {
        done: t(m.everydayFallbackSummaryDone),
        error: t(m.everydayFallbackSummaryError),
        needs_you: t(m.everydayFallbackSummaryNeedsYou),
        waiting: t(m.everydayFallbackSummaryWaiting),
        working: t(m.everydayFallbackSummaryWorking),
      },
      untitledByKind: {
        agent: t(simple ? m.untitledAgentEveryday : m.untitledAgentEngineering),
        approval: t(m.untitledApproval),
        automation: t(m.untitledAutomation),
        room: t(m.untitledRoom),
        side_chat: t(m.untitledSideChat),
        task: t(m.untitledTask),
      },
    }),
    [simple, t],
  );

  const projectedNodes = useMemo(
    () =>
      projectNodes(nodes, conflicts, queueRules, simple, projectionFallbacks),
    [conflicts, nodes, projectionFallbacks, queueRules, simple],
  );

  const projectedById = useMemo(() => {
    const map = new Map<string, OpsCanvasProjectedNode>();
    for (const entry of projectedNodes) {
      map.set(entry.node.id, entry);
    }
    return map;
  }, [projectedNodes]);

  const needsYouNodes = useMemo(
    () => projectedNodes.filter((entry) => isNodeNeedingAttention(entry.node)),
    [projectedNodes],
  );

  // Sync layout from remote snapshot when not actively dragging.
  // Reads stageSize via ref so window resize or sidebar collapse never overwrites local layout.
  const applyRemoteSnapshotLayout = useCallback(
    (forceInit: boolean) => {
      if (!snapshot) return;
      const nextLens = forceInit
        ? normalizeLens(snapshot.layout?.viewMode)
        : lensRef.current;
      const merged = mergeNodeGeometries(
        nodes,
        edges,
        conflicts,
        snapshot.layout?.nodes,
        nextLens,
      );
      setGeometries(merged);
      setGroups(
        Array.isArray(snapshot.layout?.groups) ? snapshot.layout.groups : [],
      );
      if (forceInit) {
        setLens(nextLens);
        if (snapshot.layout?.viewport) {
          setViewport(clampViewportForUi(snapshot.layout.viewport));
        } else if (merged.size > 0) {
          setViewport(
            computeFitViewport([...merged.values()], stageSizeRef.current, 104),
          );
        }
      }
    },
    [conflicts, edges, nodes, snapshot],
  );

  useEffect(() => {
    if (!snapshot) return;
    if (isDraggingRef.current) {
      pendingRemoteSyncRef.current = true;
      return;
    }
    const firstInit = !initializedLayoutRef.current;
    initializedLayoutRef.current = true;
    applyRemoteSnapshotLayout(firstInit);
  }, [applyRemoteSnapshotLayout, snapshot]);

  // Auto-close approval drawer cleanly when snapshot transitions the node out of attention
  // or when a tracked pending decisionId disappears from an error-free inbox (including -> []).
  const approvalInbox = useNeedsYouInbox(tenantId, Boolean(approvalTarget));
  useEffect(() => {
    if (!approvalTarget) return;
    if (snapshot) {
      const liveNode = projectedById.get(approvalTarget.nodeId)?.node;
      if (!liveNode || !isNodeNeedingAttention(liveNode)) {
        setApprovalTarget(null);
        return;
      }
    }
    const decisionId = approvalTarget.decisionId;
    if (
      decisionId &&
      approvalInbox.isAvailable &&
      !approvalInbox.isLoading &&
      !approvalInbox.error
    ) {
      const isPendingNow = approvalInbox.data.decisions.some(
        (item) =>
          item?.decision_id === decisionId && item.card?.status === "pending",
      );
      if (isPendingNow) {
        observedPendingDecisionIdsRef.current.add(decisionId);
      } else if (observedPendingDecisionIdsRef.current.has(decisionId)) {
        observedPendingDecisionIdsRef.current.delete(decisionId);
        setApprovalTarget(null);
      }
    }
  }, [
    approvalInbox.data.decisions,
    approvalInbox.error,
    approvalInbox.isAvailable,
    approvalInbox.isLoading,
    approvalTarget,
    projectedById,
    snapshot,
  ]);

  const persistLayout = useCallback(
    (
      nextGeometries: ReadonlyMap<string, OpsCanvasNodeGeometry>,
      nextGroups: readonly OpsCanvasGroupGeometry[],
      nextViewport: OpsCanvasViewport,
      nextLens: OpsCanvasLens,
    ) => {
      if (readOnly) return;
      const prepared = prepareLayoutUpdatePayload(
        nextGeometries,
        nextGroups,
        nextViewport,
        nextLens,
      );
      if (!prepared.ok) {
        reportActionError({
          code:
            prepared.reason === "payload_too_large"
              ? "OPS_CANVAS_PAYLOAD_TOO_LARGE"
              : "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED",
        });
        return;
      }
      saveLayoutMutation.mutate(prepared.payload, {
        onError: (err) => reportActionError(extractOpsCanvasError(err)),
      });
    },
    [readOnly, reportActionError, saveLayoutMutation],
  );

  const handleDragStateChange = useCallback(
    (dragging: boolean, committed = false) => {
      isDraggingRef.current = dragging;
      if (!dragging && pendingRemoteSyncRef.current) {
        pendingRemoteSyncRef.current = false;
        // When a drag committed, let the PUT /layout mutation own reconciliation
        // instead of snapping the freshly moved node back to a stale SSE snapshot.
        if (!committed) {
          applyRemoteSnapshotLayout(false);
        }
      }
    },
    [applyRemoteSnapshotLayout],
  );

  const handleMoveNode = useCallback((nodeId: string, x: number, y: number) => {
    setGeometries((current) => {
      const prev = current.get(nodeId);
      if (!prev) return current;
      const next = new Map(current);
      next.set(nodeId, { ...prev, x, y });
      return next;
    });
  }, []);

  const handleMoveNodeEnd = useCallback(
    (nodeId: string) => {
      const latestGeom = geometriesRef.current.get(nodeId);
      let nextGroups = groupsRef.current;
      if (latestGeom && groupsRef.current.length > 0) {
        const centerX = latestGeom.x + OPS_CANVAS_DETAIL_WIDTH / 2;
        const centerY = latestGeom.y + OPS_CANVAS_DETAIL_HEIGHT / 2;
        let changed = false;
        nextGroups = groupsRef.current.map((group) => {
          const members = new Set(group.nodeIds ?? []);
          const inside = isPointInsideGroup(centerX, centerY, group);
          if (inside && !members.has(nodeId)) {
            members.add(nodeId);
            changed = true;
            return { ...group, nodeIds: [...members] };
          }
          if (!inside && members.has(nodeId)) {
            members.delete(nodeId);
            changed = true;
            return { ...group, nodeIds: [...members] };
          }
          return group;
        });
        if (changed) {
          setGroups(nextGroups);
        }
      }
      persistLayout(
        geometriesRef.current,
        nextGroups,
        viewportRef.current,
        lensRef.current,
      );
    },
    [persistLayout],
  );

  const handleMoveGroup = useCallback(
    (
      groupId: string,
      groupX: number,
      groupY: number,
      memberPositions: ReadonlyMap<
        string,
        { readonly x: number; readonly y: number }
      >,
    ) => {
      setGroups((current) =>
        current.map((group) =>
          group.id === groupId ? { ...group, x: groupX, y: groupY } : group,
        ),
      );
      if (memberPositions.size > 0) {
        setGeometries((current) => {
          const next = new Map(current);
          for (const [memberId, pos] of memberPositions.entries()) {
            const existing = next.get(memberId);
            if (existing) {
              next.set(memberId, { ...existing, x: pos.x, y: pos.y });
            }
          }
          return next;
        });
      }
    },
    [],
  );

  const handleMoveGroupEnd = useCallback(() => {
    persistLayout(
      geometriesRef.current,
      groupsRef.current,
      viewportRef.current,
      lensRef.current,
    );
  }, [persistLayout]);

  const handleCreateGroup = useCallback(() => {
    if (readOnly) return;
    const index = groupsRef.current.length + 1;
    const cascadeOffset = ((index - 1) % 6) * 28;
    const worldCenterX = clampCoordinate(
      Math.round(
        (stageSize.width / 2 - viewportRef.current.x) /
          viewportRef.current.zoom -
          220 +
          cascadeOffset,
      ),
    );
    const worldCenterY = clampCoordinate(
      Math.round(
        (stageSize.height / 2 - viewportRef.current.y) /
          viewportRef.current.zoom -
          140 +
          cascadeOffset,
      ),
    );
    const newGroup: OpsCanvasGroupGeometry = {
      id: `grp_${Date.now().toString(36)}_${index}`,
      label: t(m.groupDefaultName, { index }),
      x: worldCenterX,
      y: worldCenterY,
      width: 440,
      height: 300,
      nodeIds: [],
    };
    const nextGroups = [...groupsRef.current, newGroup];
    setGroups(nextGroups);
    persistLayout(
      geometriesRef.current,
      nextGroups,
      viewportRef.current,
      lensRef.current,
    );
  }, [persistLayout, readOnly, stageSize.height, stageSize.width, t]);

  const handleRenameGroup = useCallback(
    (groupId: string, nextLabel: string) => {
      if (readOnly) return;
      const nextGroups = groupsRef.current.map((group) =>
        group.id === groupId ? { ...group, label: nextLabel } : group,
      );
      setGroups(nextGroups);
      persistLayout(
        geometriesRef.current,
        nextGroups,
        viewportRef.current,
        lensRef.current,
      );
    },
    [persistLayout, readOnly],
  );

  const handleDeleteEmptyGroup = useCallback(
    (groupId: string) => {
      if (readOnly) return;
      const target = groupsRef.current.find((group) => group.id === groupId);
      if (!target || (target.nodeIds && target.nodeIds.length > 0)) return;
      const nextGroups = groupsRef.current.filter(
        (group) => group.id !== groupId,
      );
      setGroups(nextGroups);
      persistLayout(
        geometriesRef.current,
        nextGroups,
        viewportRef.current,
        lensRef.current,
      );
    },
    [persistLayout, readOnly],
  );

  const handleAutoArrange = useCallback(
    (nextLens: OpsCanvasLens = lensRef.current) => {
      const arranged = computeAutoLayout(nodes, edges, conflicts, nextLens);
      const nextViewport = computeFitViewport(
        [...arranged.values()],
        stageSize,
        104,
      );
      setGeometries(arranged);
      setViewport(nextViewport);
      persistLayout(arranged, groupsRef.current, nextViewport, nextLens);
    },
    [conflicts, edges, nodes, persistLayout, stageSize],
  );

  const handleLensChange = useCallback(
    (nextLens: OpsCanvasLens) => {
      setLens(nextLens);
      handleAutoArrange(nextLens);
    },
    [handleAutoArrange],
  );

  const handleOpenApproval = useCallback(
    (nodeId: string) => {
      const entry = projectedById.get(nodeId);
      if (!entry) return;
      const decisionId = entry.node.approvalId ?? null;
      if (decisionId) {
        observedPendingDecisionIdsRef.current.delete(decisionId);
      }
      setSelectedNodeId(nodeId);
      setApprovalTarget({
        agent: buildApprovalAgentEntry(
          entry.node,
          entry.title,
          t(m.approvalFallbackRole),
        ),
        decisionId,
        nodeId,
      });
    },
    [projectedById, t],
  );

  const handleFocusNode = useCallback(
    (nodeId: string) => {
      const geom = geometriesRef.current.get(nodeId);
      setSelectedNodeId(nodeId);
      if (geom) {
        setViewport(computeFlightViewport(geom, stageSize, 1));
      }
    },
    [stageSize],
  );

  const handleRedLightFlight = useCallback(() => {
    if (needsYouNodes.length === 0) return;
    const index = redLightIndexRef.current % needsYouNodes.length;
    redLightIndexRef.current = index + 1;
    const target = needsYouNodes[index]!;
    const geom = geometriesRef.current.get(target.node.id);
    if (geom) {
      setViewport(computeFlightViewport(geom, stageSize, 1));
    }
    handleOpenApproval(target.node.id);
  }, [handleOpenApproval, needsYouNodes, stageSize]);

  const submitQueueAfter = useCallback(
    (waitForNodeId: string, queuedNodeId: string) => {
      if (readOnly) return;
      const upstream = projectedById.get(waitForNodeId);
      if (upstream && !isCompletableNodeKind(upstream.node.kind)) {
        reportActionError({ code: "OPS_CANVAS_NON_COMPLETABLE_SOURCE" });
        return;
      }

      const cycle = detectLocalCycle(
        edges,
        queueRules,
        waitForNodeId,
        queuedNodeId,
      );
      if (cycle?.kind === "self") {
        reportActionError({ code: "OPS_CANVAS_SELF_DEPENDENCY" });
        return;
      }
      if (cycle?.kind === "cycle") {
        const readablePath = cycle.path
          .map(
            (id) => projectedById.get(id)?.title ?? truncateCodePoints(id, 18),
          )
          .join(" -> ");
        reportActionError({
          code: "OPS_CANVAS_DEPENDENCY_CYCLE",
          detailReason: readablePath,
        });
        return;
      }

      const pairKey = `${waitForNodeId}->${queuedNodeId}`;
      reportActionError(null);
      setQueuingPairKey(pairKey);
      createQueueMutation.mutate(
        { queuedNodeId, waitForNodeId },
        {
          onError: (err) => {
            reportActionError(extractOpsCanvasError(err));
          },
          onSettled: () => {
            setQueuingPairKey((prev) => (prev === pairKey ? null : prev));
          },
          onSuccess: (res) => {
            setPendingWire(null);
            setStatusNotice(
              res.rule.status === "dispatched"
                ? t(m.noticeQueueDispatchedImmediately)
                : t(m.noticeQueueCreated),
            );
          },
        },
      );
    },
    [
      createQueueMutation,
      edges,
      projectedById,
      queueRules,
      readOnly,
      reportActionError,
      t,
    ],
  );

  const handleCompleteWire = useCallback(
    (fromNodeId: string, toNodeId: string) => {
      if (readOnly) return;
      const upstream = projectedById.get(fromNodeId);
      if (!upstream || !isCompletableNodeKind(upstream.node.kind)) {
        reportActionError({ code: "OPS_CANVAS_NON_COMPLETABLE_SOURCE" });
        return;
      }
      const cycle = detectLocalCycle(edges, queueRules, fromNodeId, toNodeId);
      if (cycle?.kind === "self") {
        reportActionError({ code: "OPS_CANVAS_SELF_DEPENDENCY" });
        return;
      }
      if (cycle?.kind === "cycle") {
        const readablePath = cycle.path
          .map(
            (id) => projectedById.get(id)?.title ?? truncateCodePoints(id, 18),
          )
          .join(" -> ");
        reportActionError({
          code: "OPS_CANVAS_DEPENDENCY_CYCLE",
          detailReason: readablePath,
        });
        return;
      }
      reportActionError(null);
      setPendingWire({ queuedNodeId: toNodeId, waitForNodeId: fromNodeId });
    },
    [edges, projectedById, queueRules, readOnly, reportActionError],
  );

  const handleCancelQueueRule = useCallback(
    (ruleId: string) => {
      if (readOnly) return;
      reportActionError(null);
      setCancellingRuleId(ruleId);
      cancelQueueMutation.mutate(ruleId, {
        onError: (err) => {
          reportActionError(extractOpsCanvasError(err));
        },
        onSettled: () => {
          setCancellingRuleId((prev) => (prev === ruleId ? null : prev));
        },
        onSuccess: () => {
          setStatusNotice(t(m.noticeQueueCancelled));
        },
      });
    },
    [cancelQueueMutation, readOnly, reportActionError, t],
  );

  const handleExportCanvas = useCallback(async () => {
    if (!runtime || readOnly || isExporting) return;
    const requestedTenantId = tenantId;
    const isStillCurrent = () =>
      mountedRef.current && activeTenantRef.current === requestedTenantId;
    setIsExporting(true);
    reportActionError(null);
    try {
      const exported = await exportOpsCanvasDocument(
        runtime.client,
        requestedTenantId,
        isStillCurrent,
      );
      if (exported && isStillCurrent()) {
        setStatusNotice(t(m.noticeExportSuccess));
      }
    } catch (err) {
      if (isStillCurrent()) {
        reportActionError(extractOpsCanvasError(err));
      }
    } finally {
      if (isStillCurrent()) {
        setIsExporting(false);
      }
    }
  }, [isExporting, readOnly, reportActionError, runtime, t, tenantId]);

  const handleZoomBy = useCallback(
    (deltaMultiplier: number) => {
      setViewport((current) =>
        zoomViewportAroundPoint(
          current,
          current.zoom * deltaMultiplier,
          stageSize.width / 2,
          stageSize.height / 2,
        ),
      );
    },
    [stageSize.height, stageSize.width],
  );

  const handleCenterZoom = useCallback(() => {
    setViewport((current) =>
      zoomViewportAroundPoint(
        current,
        1,
        stageSize.width / 2,
        stageSize.height / 2,
      ),
    );
  }, [stageSize.height, stageSize.width]);

  const handleFitAll = useCallback(() => {
    setViewport(
      computeFitViewport([...geometriesRef.current.values()], stageSize, 104),
    );
  }, [stageSize]);

  // Keyboard shortcuts: +, -, 0, N, arrows, Escape.
  // Never hijacks system modifiers (Cmd/Ctrl/Alt), form fields, or external modals.
  const handleWindowKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (isImeComposition(event) || event.defaultPrevented) return;
    const target = event.target;
    if (
      target instanceof Element &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        (target instanceof HTMLElement && target.isContentEditable) ||
        Boolean(
          target.closest('input, textarea, select, [contenteditable="true"]'),
        ))
    ) {
      return;
    }

    if (typeof document !== "undefined") {
      const externalDialogs = document.querySelectorAll(
        '[aria-modal="true"], [role="dialog"], dialog[open]',
      );
      for (const dialog of externalDialogs) {
        if (!workspaceRef.current?.contains(dialog)) {
          return;
        }
      }
    }

    if (event.key === "Escape") {
      if (pendingWire) {
        event.preventDefault();
        setPendingWire(null);
      } else if (approvalTarget) {
        event.preventDefault();
        setApprovalTarget(null);
      } else if (expandedRoomNodeId) {
        event.preventDefault();
        setExpandedRoomNodeId(null);
      } else if (selectedNodeId) {
        event.preventDefault();
        setSelectedNodeId(null);
      }
      return;
    }

    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (approvalTarget) return;

    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      handleZoomBy(1.15);
    } else if (event.key === "-") {
      event.preventDefault();
      handleZoomBy(1 / 1.15);
    } else if (event.key === "0") {
      event.preventDefault();
      handleCenterZoom();
    } else if (event.key === "n" || event.key === "N") {
      event.preventDefault();
      handleRedLightFlight();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      setViewport((vp) => clampViewportForUi({ ...vp, x: vp.x + 64 }));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setViewport((vp) => clampViewportForUi({ ...vp, x: vp.x - 64 }));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setViewport((vp) => clampViewportForUi({ ...vp, y: vp.y + 64 }));
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      setViewport((vp) => clampViewportForUi({ ...vp, y: vp.y - 64 }));
    }
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => handleWindowKeyDown(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const isLoadingInitial = !snapshot && snapshotQuery.isLoading;

  return (
    <section
      aria-label={t(simple ? m.everydayTitle : m.engineeringTitle)}
      className="relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-app-canvas text-app-ink"
      data-ops-mode={simple ? "everyday" : "engineering"}
      data-ops-readonly={readOnly ? "true" : "false"}
      data-paused={visible ? "false" : "true"}
      data-testid="ops-canvas-workspace"
      ref={workspaceRef}
    >
      {readOnly ? (
        <div
          className="z-30 flex items-center justify-between gap-2 border-b border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-4 py-2 text-xs font-medium text-(--app-status-warning-text)"
          data-testid="ops-canvas-fallback-banner"
          role="status"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Icon className="shrink-0" icon={InformationCircleIcon} size={14} />
            <span className="truncate">
              {simple
                ? t(m.fallbackBannerEveryday)
                : t(m.fallbackBannerEngineering, {
                    code:
                      snapshotQuery.fallbackCode ?? "OPS_CANVAS_UNAVAILABLE",
                  })}
            </span>
          </span>
        </div>
      ) : null}

      {statusNotice ? (
        <div
          className="pointer-events-auto absolute left-1/2 top-16 z-30 flex max-w-md -translate-x-1/2 items-center gap-2 rounded-full border border-(--app-status-success-border) bg-app-status-success-surface px-3.5 py-1.5 text-xs font-medium text-app-status-success-text shadow-md"
          data-testid="ops-canvas-status-notice"
          role="status"
        >
          <Icon className="shrink-0" icon={CheckmarkCircle02Icon} size={14} />
          <span className="truncate">{statusNotice}</span>
          <button
            aria-label={t(m.dismissNotice)}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-full hover:bg-app-hover"
            data-voice-close=""
            onClick={() => setStatusNotice(null)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={11} />
          </button>
        </div>
      ) : null}

      {isLoadingInitial ? (
        <div
          aria-busy="true"
          className="flex flex-1 flex-col items-center justify-center gap-3 p-6"
          data-testid="ops-canvas-loading"
        >
          <Skeleton className="h-24 w-72 rounded-2xl" />
          <p className="text-xs text-app-muted">{t(m.loadingCanvas)}</p>
        </div>
      ) : isMobile ? (
        <OpsCanvasMobileOutline
          actionError={actionError}
          activeQueueRules={activeQueueRules}
          cancellingRuleId={cancellingRuleId}
          conflicts={conflicts}
          isExporting={isExporting}
          onCancelQueueRule={handleCancelQueueRule}
          onDismissError={() => setActionError(null)}
          onExportCanvas={() => void handleExportCanvas()}
          onOpenApproval={handleOpenApproval}
          onQueueAfter={submitQueueAfter}
          projectedById={projectedById}
          projectedNodes={projectedNodes}
          queuingPairKey={queuingPairKey}
          readOnly={readOnly}
          simple={simple}
          tenantId={tenantId}
        />
      ) : (
        <div className="relative hidden min-h-0 flex-1 overflow-hidden md:flex">
          <OpsCanvasStage
            cancellingRuleId={cancellingRuleId}
            edges={edges}
            expandedRoomNodeId={expandedRoomNodeId}
            geometries={geometries}
            groupContextExtension={groupContextExtension}
            groups={groups}
            handoffWireExtension={handoffWireExtension}
            onCancelQueueRule={handleCancelQueueRule}
            onCompleteWire={handleCompleteWire}
            onDeleteEmptyGroup={handleDeleteEmptyGroup}
            onDragStateChange={handleDragStateChange}
            onMoveGroup={handleMoveGroup}
            onMoveGroupEnd={handleMoveGroupEnd}
            onMoveNode={handleMoveNode}
            onMoveNodeEnd={handleMoveNodeEnd}
            onOpenApproval={handleOpenApproval}
            onRenameGroup={handleRenameGroup}
            onSelectNode={(id) => {
              setSelectedNodeId(id);
              if (id === null) {
                setExpandedRoomNodeId(null);
              }
            }}
            onStageSizeChange={setStageSize}
            onToggleRoomPreview={(id) =>
              setExpandedRoomNodeId((current) => (current === id ? null : id))
            }
            onViewportChange={setViewport}
            projectedNodes={projectedNodes}
            readOnly={readOnly}
            selectedNodeId={selectedNodeId}
            simple={simple}
            tenantId={tenantId}
            viewport={viewport}
          />

          <OpsCanvasHud
            isExporting={isExporting}
            isRefreshing={snapshotQuery.isFetching}
            lens={lens}
            needsYouCount={needsYouNodes.length}
            onAutoArrange={() => handleAutoArrange()}
            onCenterZoom={handleCenterZoom}
            onCreateGroup={handleCreateGroup}
            onExportCanvas={() => void handleExportCanvas()}
            onFitAll={handleFitAll}
            onLensChange={handleLensChange}
            onRedLightFlight={handleRedLightFlight}
            onRefresh={() => void snapshotQuery.refetch()}
            onZoomIn={() => handleZoomBy(1.15)}
            onZoomOut={() => handleZoomBy(1 / 1.15)}
            readOnly={readOnly}
            simple={simple}
            zoom={viewport.zoom}
          />

          <OpsCanvasConflictBar
            actionError={actionError}
            approvalDrawerOpen={Boolean(approvalTarget)}
            conflicts={conflicts}
            onCancelPendingWire={() => setPendingWire(null)}
            onConfirmPendingWire={() => {
              if (!pendingWire) return;
              submitQueueAfter(
                pendingWire.waitForNodeId,
                pendingWire.queuedNodeId,
              );
            }}
            onDismissError={() => setActionError(null)}
            onFocusNode={handleFocusNode}
            onQueueAfter={submitQueueAfter}
            pendingWire={pendingWire}
            pendingWireSubmitting={createQueueMutation.isPending}
            projectedById={projectedById}
            queuingPairKey={queuingPairKey}
            readOnly={readOnly}
            simple={simple}
          />

          {nodes.length === 0 ? (
            <div
              className="pointer-events-none absolute inset-0 flex items-center justify-center p-6"
              data-testid="ops-canvas-empty"
            >
              <div className="max-w-sm rounded-2xl border border-border bg-app-surface/95 p-6 text-center shadow-sm backdrop-blur-md">
                <h2 className="text-sm font-semibold text-app-ink">
                  {t(m.emptyCanvasTitle)}
                </h2>
                <p className="mt-1.5 text-xs leading-5 text-app-muted">
                  {t(m.emptyCanvasBody)}
                </p>
              </div>
            </div>
          ) : null}
        </div>
      )}

      {approvalTarget ? (
        <div
          className="absolute right-4 top-16 z-40 w-80 max-w-[calc(100%-2rem)] overflow-y-auto"
          data-testid="ops-canvas-approval-overlay"
          style={{ maxHeight: "calc(100% - 8.5rem)" }}
        >
          <StudioApprovalDrawer
            agent={approvalTarget.agent}
            key={`${tenantId}:${approvalTarget.decisionId ?? approvalTarget.nodeId}`}
            onClose={() => setApprovalTarget(null)}
            onDecisionResolved={(agentName) => {
              setApprovalTarget(null);
              setStatusNotice(t(m.noticeDecisionResolved, { name: agentName }));
              void Promise.all([
                queryClient.invalidateQueries({
                  exact: true,
                  queryKey: opsCanvasSnapshotQueryKey(tenantId),
                }),
                queryClient.invalidateQueries({
                  queryKey: needsYouInboxQueryKey(tenantId),
                }),
              ]);
            }}
            tenantId={tenantId}
          />
        </div>
      ) : null}
    </section>
  );
}
