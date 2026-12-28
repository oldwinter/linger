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
  useReducer,
  useRef,
  useState,
} from "react";
import { useParams } from "react-router";

import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useDocumentVisibility,
  usePrefersReducedMotion,
} from "@/features/live-studio/queries";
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
import { OpsCanvasHandoffApprovalCard } from "./ops-canvas-handoff-approval-card";
import { OpsCanvasHandoffConfigPopover } from "./ops-canvas-handoff-config-popover";
import { OpsCanvasHandoffInspector } from "./ops-canvas-handoff-inspector";
import {
  classifyWireDropPair,
  findPendingHandoffForNode,
  formatOpsCanvasError,
  nodeToHandoffSource,
  nodeToHandoffTarget,
  resolveWireEndpointNodeId,
  safeValidHandoffWires,
} from "./ops-canvas-handoff-model";
import {
  useApproveOpsCanvasHandoffWire,
  useCreateOpsCanvasHandoffWire,
  useDeleteOpsCanvasHandoffWire,
  useRejectOpsCanvasHandoffWire,
  useUpdateOpsCanvasHandoffWire,
} from "./ops-canvas-handoff-queries";
import { OpsCanvasHandoffWireLayer } from "./ops-canvas-handoff-wire-layer";
import { OpsCanvasHud } from "./ops-canvas-hud";
import { OpsCanvasMobileOutline } from "./ops-canvas-mobile-outline";
import {
  areCanvasLayoutsEqual,
  areGroupGeometriesEqual,
  areNodeGeometriesEqual,
  computeAutoLayout,
  detectLocalCycle,
  isCompletableNodeKind,
  isNodeNeedingAttention,
  mergeNodeGeometries,
  normalizeLens,
  prepareLayoutUpdatePayload,
  projectNodes,
  safeStringArray,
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
import {
  OpsCanvasStage,
  type OpsCanvasHandoffOverlayRenderContext,
} from "./ops-canvas-stage";
import {
  OpsCanvasZoneContextPopover,
  type OpsCanvasZoneContextTarget,
} from "./ops-canvas-zone-context-popover";
import { OpsCanvasZoneDialog } from "./ops-canvas-zone-dialog";
import { OpsCanvasZoneInspector } from "./ops-canvas-zone-inspector";
import {
  buildFallbackMobileOutline,
  computeNodeZoneMembershipDiff,
  isProjectZoneGroupId,
  nodeToZoneMember,
  reconcileZoneCanvasFrames,
  resolveZoneMemberNodeIds,
  safeActiveZones,
} from "./ops-canvas-zone-model";
import {
  useAddOpsCanvasZoneMember,
  useArchiveOpsCanvasZone,
  useCreateOpsCanvasZone,
  useDeleteOpsCanvasZone,
  useOpsCanvasMobileOutline,
  usePauseOpsCanvasZone,
  useRemoveOpsCanvasZoneMember,
  useResumeOpsCanvasZone,
  useUpdateOpsCanvasZone,
} from "./ops-canvas-zone-queries";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  CreateOpsCanvasHandoffWireRequest,
  CreateOpsCanvasProjectZoneRequest,
  OpsCanvasActionError,
  OpsCanvasGroupContextExtension,
  OpsCanvasGroupGeometry,
  OpsCanvasHandoffApprovalTarget,
  OpsCanvasHandoffDraft,
  OpsCanvasHandoffRunReceipt,
  OpsCanvasHandoffWire,
  OpsCanvasHandoffWireExtension,
  OpsCanvasLens,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasPendingWire,
  OpsCanvasProjectZone,
  OpsCanvasProjectedNode,
  OpsCanvasSnapshotResponse,
  OpsCanvasStageSize,
  OpsCanvasViewport,
  OpsCanvasZoneMemberKind,
  UpdateOpsCanvasHandoffWireRequest,
  UpdateOpsCanvasProjectZoneRequest,
} from "./ops-canvas-types";
import {
  OPS_CANVAS_COMPACT_HEIGHT,
  OPS_CANVAS_COMPACT_WIDTH,
  OPS_CANVAS_DEFAULT_STAGE_SIZE,
  OPS_CANVAS_DEFAULT_VIEWPORT,
  OPS_CANVAS_DETAIL_HEIGHT,
  OPS_CANVAS_DETAIL_WIDTH,
  clampCoordinate,
  clampViewportForUi,
  computeFitViewport,
  computeFlightViewport,
  isCompactZoom,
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

interface HandoffApprovalSession {
  readonly target: OpsCanvasHandoffApprovalTarget;
  readonly snapshotWire: OpsCanvasHandoffWire;
  readonly snapshotRun: OpsCanvasHandoffRunReceipt;
}

interface ZoneConfirmAction {
  readonly kind: "pause" | "archive" | "delete";
  readonly zone: OpsCanvasProjectZone;
}

interface UnconfirmedNodeDelta {
  readonly baseX: number | undefined;
  readonly baseY: number | undefined;
  readonly version: number;
  readonly x: number;
  readonly y: number;
}

interface UnconfirmedGroupDelta {
  readonly baseHeight?: number;
  readonly baseLabel?: string;
  readonly baseNodeIds?: readonly string[];
  readonly baseWidth?: number;
  readonly baseX?: number;
  readonly baseY?: number;
  readonly created?: OpsCanvasGroupGeometry;
  readonly deleted?: boolean;
  readonly height?: number;
  readonly label?: string;
  readonly nodeIds?: readonly string[];
  readonly version: number;
  readonly width?: number;
  readonly x?: number;
  readonly y?: number;
}

interface OpsCanvasOverlayState {
  readonly pendingWire: OpsCanvasPendingWire | null;
  readonly handoffDraft: OpsCanvasHandoffDraft | null;
  readonly handoffConfigError: OpsCanvasActionError | null;
  readonly inspectingWireId: string | null;
  readonly inspectorError: OpsCanvasActionError | null;
  readonly approvalTarget: ApprovalDrawerTarget | null;
  readonly handoffApprovalSession: HandoffApprovalSession | null;
  readonly handoffApprovalError: OpsCanvasActionError | null;
  readonly cutConfirmWire: OpsCanvasHandoffWire | null;
  readonly cutConfirmError: string | null;
  readonly zoneCreateOpen: boolean;
  readonly zoneCreateError: OpsCanvasActionError | null;
  readonly inspectingZoneId: string | null;
  readonly zoneInspectorError: OpsCanvasActionError | null;
  readonly contextInspectTarget: OpsCanvasZoneContextTarget | null;
  readonly zoneConfirmAction: ZoneConfirmAction | null;
  readonly zoneConfirmError: string | null;
}

const INITIAL_OVERLAY_STATE: OpsCanvasOverlayState = {
  approvalTarget: null,
  contextInspectTarget: null,
  cutConfirmError: null,
  cutConfirmWire: null,
  handoffApprovalError: null,
  handoffApprovalSession: null,
  handoffConfigError: null,
  handoffDraft: null,
  inspectingWireId: null,
  inspectingZoneId: null,
  inspectorError: null,
  pendingWire: null,
  zoneConfirmAction: null,
  zoneConfirmError: null,
  zoneCreateError: null,
  zoneCreateOpen: false,
  zoneInspectorError: null,
};

type OpsCanvasOverlayAction =
  | { readonly type: "open_pending_wire"; readonly wire: OpsCanvasPendingWire }
  | { readonly type: "close_pending_wire" }
  | {
      readonly type: "open_handoff_draft";
      readonly draft: OpsCanvasHandoffDraft;
    }
  | { readonly type: "close_handoff_draft" }
  | {
      readonly type: "set_handoff_config_error";
      readonly error: OpsCanvasActionError | null;
    }
  | { readonly type: "open_inspector"; readonly wireId: string }
  | { readonly type: "close_inspector" }
  | {
      readonly type: "set_inspector_error";
      readonly error: OpsCanvasActionError | null;
    }
  | {
      readonly type: "open_standard_approval";
      readonly target: ApprovalDrawerTarget;
    }
  | { readonly type: "close_standard_approval" }
  | {
      readonly type: "open_handoff_approval";
      readonly session: HandoffApprovalSession;
    }
  | { readonly type: "close_handoff_approval" }
  | {
      readonly type: "set_handoff_approval_error";
      readonly error: OpsCanvasActionError | null;
    }
  | { readonly type: "open_cut_confirm"; readonly wire: OpsCanvasHandoffWire }
  | { readonly type: "close_cut_confirm" }
  | { readonly type: "set_cut_confirm_error"; readonly error: string | null }
  | { readonly type: "wire_deleted"; readonly wireId: string }
  | { readonly type: "open_zone_create" }
  | { readonly type: "close_zone_create" }
  | {
      readonly type: "set_zone_create_error";
      readonly error: OpsCanvasActionError | null;
    }
  | { readonly type: "open_zone_inspector"; readonly zoneId: string }
  | { readonly type: "close_zone_inspector" }
  | {
      readonly type: "set_zone_inspector_error";
      readonly error: OpsCanvasActionError | null;
    }
  | {
      readonly type: "open_context_popover";
      readonly target: OpsCanvasZoneContextTarget;
    }
  | { readonly type: "close_context_popover" }
  | {
      readonly type: "open_zone_confirm";
      readonly confirm: ZoneConfirmAction;
    }
  | { readonly type: "close_zone_confirm" }
  | { readonly type: "set_zone_confirm_error"; readonly error: string | null }
  | { readonly type: "zone_removed"; readonly zoneId: string };

function opsCanvasOverlayReducer(
  state: OpsCanvasOverlayState,
  action: OpsCanvasOverlayAction,
): OpsCanvasOverlayState {
  switch (action.type) {
    case "open_pending_wire":
      return {
        ...state,
        handoffConfigError: null,
        handoffDraft: null,
        pendingWire: action.wire,
      };
    case "close_pending_wire":
      return { ...state, pendingWire: null };
    case "open_handoff_draft":
      return {
        ...state,
        approvalTarget: null,
        contextInspectTarget: null,
        handoffApprovalError: null,
        handoffApprovalSession: null,
        handoffConfigError: null,
        handoffDraft: action.draft,
        inspectingWireId: null,
        inspectingZoneId: null,
        inspectorError: null,
        pendingWire: null,
        zoneCreateError: null,
        zoneCreateOpen: false,
        zoneInspectorError: null,
      };
    case "close_handoff_draft":
      return { ...state, handoffConfigError: null, handoffDraft: null };
    case "set_handoff_config_error":
      return { ...state, handoffConfigError: action.error };
    case "open_inspector":
      return {
        ...state,
        approvalTarget: null,
        contextInspectTarget: null,
        handoffApprovalError: null,
        handoffApprovalSession: null,
        handoffConfigError: null,
        handoffDraft: null,
        inspectingWireId: action.wireId,
        inspectingZoneId: null,
        inspectorError: null,
        zoneCreateError: null,
        zoneCreateOpen: false,
        zoneInspectorError: null,
      };
    case "close_inspector":
      return { ...state, inspectingWireId: null, inspectorError: null };
    case "set_inspector_error":
      return { ...state, inspectorError: action.error };
    case "open_standard_approval":
      return {
        ...state,
        approvalTarget: action.target,
        contextInspectTarget: null,
        handoffApprovalError: null,
        handoffApprovalSession: null,
        handoffConfigError: null,
        handoffDraft: null,
        inspectingWireId: null,
        inspectingZoneId: null,
        inspectorError: null,
        zoneCreateError: null,
        zoneCreateOpen: false,
        zoneInspectorError: null,
      };
    case "close_standard_approval":
      return { ...state, approvalTarget: null };
    case "open_handoff_approval":
      return {
        ...state,
        approvalTarget: null,
        contextInspectTarget: null,
        handoffApprovalError: null,
        handoffApprovalSession: action.session,
        handoffConfigError: null,
        handoffDraft: null,
        inspectingWireId: null,
        inspectingZoneId: null,
        inspectorError: null,
        zoneCreateError: null,
        zoneCreateOpen: false,
        zoneInspectorError: null,
      };
    case "close_handoff_approval":
      return {
        ...state,
        handoffApprovalError: null,
        handoffApprovalSession: null,
      };
    case "set_handoff_approval_error":
      return { ...state, handoffApprovalError: action.error };
    case "open_cut_confirm":
      return { ...state, cutConfirmError: null, cutConfirmWire: action.wire };
    case "close_cut_confirm":
      return { ...state, cutConfirmError: null, cutConfirmWire: null };
    case "set_cut_confirm_error":
      return { ...state, cutConfirmError: action.error };
    case "wire_deleted":
      return {
        ...state,
        cutConfirmError: null,
        cutConfirmWire: null,
        handoffApprovalError:
          state.handoffApprovalSession?.target.wireId === action.wireId
            ? null
            : state.handoffApprovalError,
        handoffApprovalSession:
          state.handoffApprovalSession?.target.wireId === action.wireId
            ? null
            : state.handoffApprovalSession,
        inspectingWireId:
          state.inspectingWireId === action.wireId
            ? null
            : state.inspectingWireId,
        inspectorError:
          state.inspectingWireId === action.wireId
            ? null
            : state.inspectorError,
      };
    case "open_zone_create":
      return {
        ...state,
        approvalTarget: null,
        contextInspectTarget: null,
        handoffApprovalError: null,
        handoffApprovalSession: null,
        handoffConfigError: null,
        handoffDraft: null,
        inspectingWireId: null,
        inspectingZoneId: null,
        inspectorError: null,
        zoneCreateError: null,
        zoneCreateOpen: true,
        zoneInspectorError: null,
      };
    case "close_zone_create":
      return { ...state, zoneCreateError: null, zoneCreateOpen: false };
    case "set_zone_create_error":
      return { ...state, zoneCreateError: action.error };
    case "open_zone_inspector":
      return {
        ...state,
        approvalTarget: null,
        contextInspectTarget: null,
        handoffApprovalError: null,
        handoffApprovalSession: null,
        handoffConfigError: null,
        handoffDraft: null,
        inspectingWireId: null,
        inspectingZoneId: action.zoneId,
        inspectorError: null,
        zoneCreateError: null,
        zoneCreateOpen: false,
        zoneInspectorError: null,
      };
    case "close_zone_inspector":
      return { ...state, inspectingZoneId: null, zoneInspectorError: null };
    case "set_zone_inspector_error":
      return { ...state, zoneInspectorError: action.error };
    case "open_context_popover":
      return {
        ...state,
        approvalTarget: null,
        contextInspectTarget: action.target,
        handoffApprovalError: null,
        handoffApprovalSession: null,
        handoffConfigError: null,
        handoffDraft: null,
        inspectingWireId: null,
        inspectingZoneId: null,
        inspectorError: null,
        zoneCreateError: null,
        zoneCreateOpen: false,
        zoneInspectorError: null,
      };
    case "close_context_popover":
      return { ...state, contextInspectTarget: null };
    case "open_zone_confirm":
      return {
        ...state,
        zoneConfirmAction: action.confirm,
        zoneConfirmError: null,
      };
    case "close_zone_confirm":
      return { ...state, zoneConfirmAction: null, zoneConfirmError: null };
    case "set_zone_confirm_error":
      return { ...state, zoneConfirmError: action.error };
    case "zone_removed":
      return {
        ...state,
        inspectingZoneId:
          state.inspectingZoneId === action.zoneId
            ? null
            : state.inspectingZoneId,
        zoneConfirmAction:
          state.zoneConfirmAction?.zone.zoneId === action.zoneId
            ? null
            : state.zoneConfirmAction,
        zoneConfirmError:
          state.zoneConfirmAction?.zone.zoneId === action.zoneId
            ? null
            : state.zoneConfirmError,
        zoneInspectorError:
          state.inspectingZoneId === action.zoneId
            ? null
            : state.zoneInspectorError,
      };
  }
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
  const reducedMotion = usePrefersReducedMotion();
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
  const createHandoffMutation = useCreateOpsCanvasHandoffWire(tenantId);
  const updateHandoffMutation = useUpdateOpsCanvasHandoffWire(tenantId);
  const deleteHandoffMutation = useDeleteOpsCanvasHandoffWire(tenantId);
  const approveHandoffMutation = useApproveOpsCanvasHandoffWire(tenantId);
  const rejectHandoffMutation = useRejectOpsCanvasHandoffWire(tenantId);

  const hasServerZonesSupport = Array.isArray(snapshotQuery.data?.zones);
  const mobileOutlineQuery = useOpsCanvasMobileOutline(
    tenantId,
    isMobile && !readOnly && hasServerZonesSupport,
    visible,
  );
  const createZoneMutation = useCreateOpsCanvasZone(tenantId);
  const updateZoneMutation = useUpdateOpsCanvasZone(tenantId);
  const deleteZoneMutation = useDeleteOpsCanvasZone(tenantId);
  const addZoneMemberMutation = useAddOpsCanvasZoneMember(tenantId);
  const removeZoneMemberMutation = useRemoveOpsCanvasZoneMember(tenantId);
  const pauseZoneMutation = usePauseOpsCanvasZone(tenantId);
  const resumeZoneMutation = useResumeOpsCanvasZone(tenantId);
  const archiveZoneMutation = useArchiveOpsCanvasZone(tenantId);

  const [lens, setLens] = useState<OpsCanvasLens>("topology");
  const [viewport, setViewport] = useState<OpsCanvasViewport>(
    OPS_CANVAS_DEFAULT_VIEWPORT,
  );
  const [viewportFlightToken, setViewportFlightToken] = useState(0);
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
  const [overlay, dispatchOverlay] = useReducer(
    opsCanvasOverlayReducer,
    INITIAL_OVERLAY_STATE,
  );
  const [togglingWireId, setTogglingWireId] = useState<string | null>(null);
  const [savingWireId, setSavingWireId] = useState<string | null>(null);
  const [savingZoneId, setSavingZoneId] = useState<string | null>(null);
  const [pausingZoneId, setPausingZoneId] = useState<string | null>(null);
  const [resumingZoneId, setResumingZoneId] = useState<string | null>(null);
  const [zoneMemberBusyKey, setZoneMemberBusyKey] = useState<string | null>(
    null,
  );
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
  const lastSyncedSnapshotRef = useRef<OpsCanvasSnapshotResponse | null>(null);
  const initializedLayoutRef = useRef(false);
  const redLightIndexRef = useRef(0);
  const groupSeqRef = useRef(0);
  const queueAfterInFlightRef = useRef(false);
  const cancelQueueInFlightRef = useRef(new Set<string>());
  const exportInFlightRef = useRef(false);
  const createHandoffInFlightRef = useRef(false);
  const toggleWireInFlightRef = useRef(new Set<string>());
  const saveWireInFlightRef = useRef(new Set<string>());
  const cutWireInFlightRef = useRef(false);
  const decisionWireInFlightRef = useRef(false);
  const createZoneInFlightRef = useRef(false);
  const zoneMemberInFlightRef = useRef(new Set<string>());
  const zoneLifecycleInFlightRef = useRef(false);
  const saveZoneInFlightRef = useRef(new Set<string>());
  const pendingDragCoordsRef = useRef(
    new Map<string, { readonly x: number; readonly y: number }>(),
  );
  const observedPendingDecisionIdsRef = useRef(new Set<string>());
  const localDeltaVersionRef = useRef(0);
  const inFlightPutVersionRef = useRef(0);
  const layoutPutInFlightRef = useRef(false);
  const pendingLayoutPutRef = useRef(false);
  const unconfirmedNodeDeltasRef = useRef(
    new Map<string, UnconfirmedNodeDelta>(),
  );
  const unconfirmedGroupDeltasRef = useRef(
    new Map<string, UnconfirmedGroupDelta>(),
  );
  const lastRemoteGeometriesRef = useRef(
    new Map<string, OpsCanvasNodeGeometry>(),
  );
  const lastRemoteGroupsRef = useRef<OpsCanvasGroupGeometry[]>([]);
  const lastRemoteViewportRef = useRef<OpsCanvasViewport | null>(null);
  const lastRemoteLensRef = useRef<OpsCanvasLens | null>(null);
  const viewportDirtyVersionRef = useRef(0);
  const lensDirtyVersionRef = useRef(0);
  const nodeOpGenRef = useRef(new Map<string, number>());
  const flushLayoutPutQueueRef = useRef<() => void>(() => {});
  const stageSizeRef = useRef(stageSize);
  const geometriesRef = useRef(geometries);
  const groupsRef = useRef(groups);
  const viewportRef = useRef(viewport);
  const lensRef = useRef(lens);

  const bumpDeltaVersion = useCallback(() => {
    localDeltaVersionRef.current += 1;
    return localDeltaVersionRef.current;
  }, []);

  const bumpNodeOpGen = useCallback((nodeId: string) => {
    const next = (nodeOpGenRef.current.get(nodeId) ?? 0) + 1;
    nodeOpGenRef.current.set(nodeId, next);
    pendingDragCoordsRef.current.delete(nodeId);
    return next;
  }, []);

  const handleStageViewportChange = useCallback(
    (nextViewport: OpsCanvasViewport) => {
      viewportRef.current = nextViewport;
      viewportDirtyVersionRef.current = bumpDeltaVersion();
      setViewport(nextViewport);
    },
    [bumpDeltaVersion],
  );

  const flyViewportTo = useCallback(
    (
      next:
        | OpsCanvasViewport
        | ((current: OpsCanvasViewport) => OpsCanvasViewport),
    ) => {
      const resolved =
        typeof next === "function" ? next(viewportRef.current) : next;
      viewportRef.current = resolved;
      viewportDirtyVersionRef.current = bumpDeltaVersion();
      setViewport(resolved);
      setViewportFlightToken((token) => token + 1);
    },
    [bumpDeltaVersion],
  );

  const recordNodeDelta = useCallback(
    (
      nodeId: string,
      x: number,
      y: number,
      remoteBaseGeoms: ReadonlyMap<
        string,
        OpsCanvasNodeGeometry
      > = lastRemoteGeometriesRef.current,
    ) => {
      const prev = unconfirmedNodeDeltasRef.current.get(nodeId);
      const remote = remoteBaseGeoms.get(nodeId);
      unconfirmedNodeDeltasRef.current.set(nodeId, {
        baseX: prev ? prev.baseX : remote?.x,
        baseY: prev ? prev.baseY : remote?.y,
        version: bumpDeltaVersion(),
        x,
        y,
      });
    },
    [bumpDeltaVersion],
  );

  const recordGroupDelta = useCallback(
    (
      groupId: string,
      patch: {
        readonly created?: OpsCanvasGroupGeometry;
        readonly deleted?: boolean;
        readonly height?: number;
        readonly label?: string;
        readonly nodeIds?: readonly string[];
        readonly width?: number;
        readonly x?: number;
        readonly y?: number;
      },
      remoteBaseGroups: readonly OpsCanvasGroupGeometry[] = lastRemoteGroupsRef.current,
    ) => {
      const prev = unconfirmedGroupDeltasRef.current.get(groupId);
      if (patch.deleted && prev?.created) {
        unconfirmedGroupDeltasRef.current.delete(groupId);
        return;
      }
      const remote = remoteBaseGroups.find((g) => g.id === groupId);
      unconfirmedGroupDeltasRef.current.set(groupId, {
        ...prev,
        ...patch,
        baseHeight:
          prev?.baseHeight !== undefined ? prev.baseHeight : remote?.height,
        baseLabel:
          prev?.baseLabel !== undefined ? prev.baseLabel : remote?.label,
        baseNodeIds:
          prev?.baseNodeIds !== undefined
            ? prev.baseNodeIds
            : remote
              ? safeStringArray(remote.nodeIds)
              : undefined,
        baseWidth:
          prev?.baseWidth !== undefined ? prev.baseWidth : remote?.width,
        baseX: prev?.baseX !== undefined ? prev.baseX : remote?.x,
        baseY: prev?.baseY !== undefined ? prev.baseY : remote?.y,
        version: bumpDeltaVersion(),
      });
    },
    [bumpDeltaVersion],
  );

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
    () =>
      Array.isArray(snapshot?.nodes)
        ? snapshot.nodes.filter((item): item is OpsCanvasNode =>
            Boolean(
              item && typeof item === "object" && typeof item.id === "string",
            ),
          )
        : [],
    [snapshot?.nodes],
  );
  const edges = useMemo(
    () =>
      Array.isArray(snapshot?.edges)
        ? snapshot.edges.filter((item) =>
            Boolean(
              item && typeof item === "object" && typeof item.id === "string",
            ),
          )
        : [],
    [snapshot?.edges],
  );
  const conflicts = useMemo(
    () =>
      Array.isArray(snapshot?.conflicts)
        ? snapshot.conflicts.filter((item) =>
            Boolean(
              item &&
              typeof item === "object" &&
              typeof item.conflictId === "string",
            ),
          )
        : [],
    [snapshot?.conflicts],
  );
  const queueRules = useMemo(
    () =>
      Array.isArray(snapshot?.queueRules)
        ? snapshot.queueRules.filter((item) =>
            Boolean(
              item &&
              typeof item === "object" &&
              typeof item.ruleId === "string",
            ),
          )
        : [],
    [snapshot?.queueRules],
  );
  const handoffWires = useMemo(
    () => safeValidHandoffWires(snapshot?.handoffWires),
    [snapshot?.handoffWires],
  );
  const handoffWiresById = useMemo(() => {
    const map = new Map<string, OpsCanvasHandoffWire>();
    for (const wire of handoffWires) {
      map.set(wire.wireId, wire);
    }
    return map;
  }, [handoffWires]);

  const activeZones = useMemo(
    () => safeActiveZones(snapshot?.zones),
    [snapshot?.zones],
  );
  const activeZonesById = useMemo(() => {
    const map = new Map<string, OpsCanvasProjectZone>();
    for (const zone of activeZones) {
      map.set(zone.zoneId, zone);
    }
    return map;
  }, [activeZones]);

  const effectiveMobileOutline = useMemo(
    () =>
      !readOnly && mobileOutlineQuery.data
        ? mobileOutlineQuery.data
        : buildFallbackMobileOutline(snapshot),
    [mobileOutlineQuery.data, readOnly, snapshot],
  );

  const pendingWire = readOnly ? null : overlay.pendingWire;
  const handoffDraft = readOnly ? null : overlay.handoffDraft;
  const handoffConfigError = readOnly ? null : overlay.handoffConfigError;
  const cutConfirmWire = readOnly ? null : overlay.cutConfirmWire;
  const cutConfirmError = readOnly ? null : overlay.cutConfirmError;
  const approvalTarget = overlay.approvalTarget;
  const handoffApprovalError = overlay.handoffApprovalError;
  const zoneCreateOpen = readOnly ? false : overlay.zoneCreateOpen;
  const zoneCreateError = readOnly ? null : overlay.zoneCreateError;
  const contextInspectTarget = overlay.contextInspectTarget;
  const zoneConfirmAction = readOnly ? null : overlay.zoneConfirmAction;
  const zoneConfirmError = readOnly ? null : overlay.zoneConfirmError;

  const inspectingZone = overlay.inspectingZoneId
    ? (activeZonesById.get(overlay.inspectingZoneId) ?? null)
    : null;
  const inspectingZoneId = inspectingZone ? inspectingZone.zoneId : null;
  const zoneInspectorError = inspectingZone ? overlay.zoneInspectorError : null;

  const inspectingWire = overlay.inspectingWireId
    ? (handoffWiresById.get(overlay.inspectingWireId) ?? null)
    : null;
  const inspectingWireId = inspectingWire ? inspectingWire.wireId : null;
  const inspectorError = inspectingWire ? overlay.inspectorError : null;

  const handoffApprovalSession = useMemo(() => {
    const session = overlay.handoffApprovalSession;
    if (!session) return null;
    if (overlay.handoffApprovalError || !snapshot) return session;
    const liveWire = handoffWiresById.get(session.target.wireId);
    const liveRun = liveWire?.pendingRuns.find(
      (run) =>
        run.operationId === session.target.operationId &&
        run.status === "awaiting_approval",
    );
    return liveWire && liveRun ? session : null;
  }, [
    handoffWiresById,
    overlay.handoffApprovalError,
    overlay.handoffApprovalSession,
    snapshot,
  ]);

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

  const getLatestSnapshot = useCallback(():
    | OpsCanvasSnapshotResponse
    | undefined => {
    if (!readOnly) {
      const cached = queryClient.getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      );
      if (cached) return cached;
    }
    return snapshot;
  }, [queryClient, readOnly, snapshot, tenantId]);

  const computeRemoteSnapshotLayout = useCallback(
    (
      forceInit: boolean,
      sourceSnapshot?: OpsCanvasSnapshotResponse,
      options?: { readonly includeUnconfirmedDeltas?: boolean },
    ) => {
      const targetSnapshot = sourceSnapshot ?? snapshot;
      if (!targetSnapshot) return null;
      const includeUnconfirmedDeltas =
        options?.includeUnconfirmedDeltas !== false;
      const targetNodes = Array.isArray(targetSnapshot.nodes)
        ? targetSnapshot.nodes.filter((item): item is OpsCanvasNode =>
            Boolean(
              item && typeof item === "object" && typeof item.id === "string",
            ),
          )
        : [];
      const liveNodeIds = new Set(targetNodes.map((item) => item.id));
      const targetEdges = Array.isArray(targetSnapshot.edges)
        ? targetSnapshot.edges.filter((item) =>
            Boolean(
              item && typeof item === "object" && typeof item.id === "string",
            ),
          )
        : [];
      const targetConflicts = Array.isArray(targetSnapshot.conflicts)
        ? targetSnapshot.conflicts.filter((item) =>
            Boolean(item && typeof item === "object"),
          )
        : [];
      const targetZones = safeActiveZones(targetSnapshot.zones);
      const nextLens = forceInit
        ? normalizeLens(targetSnapshot.layout?.viewMode)
        : lensRef.current;
      const rawMerged = mergeNodeGeometries(
        targetNodes,
        targetEdges,
        targetConflicts,
        targetSnapshot.layout?.nodes,
        nextLens,
      );
      const merged = new Map(rawMerged);

      const safeGroups = Array.isArray(targetSnapshot.layout?.groups)
        ? targetSnapshot.layout.groups
            .filter((group): group is OpsCanvasGroupGeometry =>
              Boolean(
                group &&
                typeof group === "object" &&
                typeof group.id === "string",
              ),
            )
            .map((group) => ({
              ...group,
              label: typeof group.label === "string" ? group.label : "",
              nodeIds: safeStringArray(group.nodeIds),
            }))
        : [];
      const nextViewportForReconcile = forceInit
        ? targetSnapshot.layout?.viewport
          ? clampViewportForUi(targetSnapshot.layout.viewport)
          : merged.size > 0
            ? computeFitViewport(
                [...merged.values()],
                stageSizeRef.current,
                128,
              )
            : viewportRef.current
        : viewportRef.current;

      const rawReconciledGroups = reconcileZoneCanvasFrames(
        targetZones,
        targetNodes,
        safeGroups,
        rawMerged,
        nextViewportForReconcile,
        stageSizeRef.current,
      );

      let reconciledGroups = [...rawReconciledGroups];

      if (includeUnconfirmedDeltas) {
        const inFlightVersion = inFlightPutVersionRef.current;

        // Replay unconfirmed node deltas on top of the latest remote layout while
        // pruning deleted nodes (F03) and yielding to newer SSE edits that changed
        // a field away from the pre-edit base while our PUT was in flight (F04).
        for (const [
          dragId,
          delta,
        ] of unconfirmedNodeDeltasRef.current.entries()) {
          if (!liveNodeIds.has(dragId)) {
            unconfirmedNodeDeltasRef.current.delete(dragId);
            continue;
          }
          const remote = rawMerged.get(dragId);
          if (!remote) continue;
          const remoteChangedFromBase =
            delta.baseX !== undefined &&
            delta.baseY !== undefined &&
            (remote.x !== delta.baseX || remote.y !== delta.baseY);
          const remoteMatchesDelta =
            remote.x === delta.x && remote.y === delta.y;
          if (
            remoteChangedFromBase &&
            !remoteMatchesDelta &&
            inFlightVersion > 0 &&
            delta.version <= inFlightVersion
          ) {
            unconfirmedNodeDeltasRef.current.delete(dragId);
            continue;
          }
          merged.set(dragId, { ...remote, x: delta.x, y: delta.y });
        }

        if (pendingDragCoordsRef.current.size > 0) {
          for (const [dragId, pos] of pendingDragCoordsRef.current.entries()) {
            if (!liveNodeIds.has(dragId)) {
              pendingDragCoordsRef.current.delete(dragId);
              continue;
            }
            const existing = merged.get(dragId);
            if (existing) {
              merged.set(dragId, { ...existing, x: pos.x, y: pos.y });
            }
          }
        }

        // Replay unconfirmed group deltas (resize, move, rename, create, delete, member lists)
        // on top of incoming snapshots until server acknowledgement (F02/F03/F04).
        for (const [
          groupId,
          delta,
        ] of unconfirmedGroupDeltasRef.current.entries()) {
          if (delta.deleted) {
            const existsRemotely = reconciledGroups.some(
              (group) => group.id === groupId,
            );
            if (!existsRemotely) {
              unconfirmedGroupDeltasRef.current.delete(groupId);
            } else {
              reconciledGroups = reconciledGroups.filter(
                (group) => group.id !== groupId,
              );
            }
            continue;
          }
          const idx = reconciledGroups.findIndex(
            (group) => group.id === groupId,
          );
          if (idx < 0) {
            if (delta.created) {
              reconciledGroups.push({
                ...delta.created,
                ...(delta.x !== undefined ? { x: delta.x } : {}),
                ...(delta.y !== undefined ? { y: delta.y } : {}),
                ...(delta.width !== undefined ? { width: delta.width } : {}),
                ...(delta.height !== undefined ? { height: delta.height } : {}),
                ...(delta.label !== undefined ? { label: delta.label } : {}),
                ...(delta.nodeIds !== undefined
                  ? { nodeIds: [...delta.nodeIds] }
                  : {}),
              });
            } else {
              // Group was deleted remotely by SSE; do not resurrect it (F03).
              unconfirmedGroupDeltasRef.current.delete(groupId);
            }
            continue;
          }

          const remoteGroup = reconciledGroups[idx]!;
          let nextGroup = remoteGroup;

          if (delta.x !== undefined || delta.y !== undefined) {
            const remotePosChanged =
              delta.baseX !== undefined &&
              delta.baseY !== undefined &&
              (remoteGroup.x !== delta.baseX || remoteGroup.y !== delta.baseY);
            const matchesPos =
              (delta.x === undefined || remoteGroup.x === delta.x) &&
              (delta.y === undefined || remoteGroup.y === delta.y);
            if (
              !(
                remotePosChanged &&
                !matchesPos &&
                inFlightVersion > 0 &&
                delta.version <= inFlightVersion
              )
            ) {
              nextGroup = {
                ...nextGroup,
                x: delta.x ?? nextGroup.x,
                y: delta.y ?? nextGroup.y,
              };
            }
          }

          if (delta.width !== undefined || delta.height !== undefined) {
            const remoteSizeChanged =
              delta.baseWidth !== undefined &&
              delta.baseHeight !== undefined &&
              (remoteGroup.width !== delta.baseWidth ||
                remoteGroup.height !== delta.baseHeight);
            const matchesSize =
              (delta.width === undefined ||
                remoteGroup.width === delta.width) &&
              (delta.height === undefined ||
                remoteGroup.height === delta.height);
            if (
              !(
                remoteSizeChanged &&
                !matchesSize &&
                inFlightVersion > 0 &&
                delta.version <= inFlightVersion
              )
            ) {
              nextGroup = {
                ...nextGroup,
                height: delta.height ?? nextGroup.height,
                width: delta.width ?? nextGroup.width,
              };
            }
          }

          if (delta.label !== undefined) {
            const remoteLabelChanged =
              delta.baseLabel !== undefined &&
              remoteGroup.label !== delta.baseLabel;
            if (
              !(
                remoteLabelChanged &&
                remoteGroup.label !== delta.label &&
                inFlightVersion > 0 &&
                delta.version <= inFlightVersion
              )
            ) {
              nextGroup = { ...nextGroup, label: delta.label };
            }
          }

          if (delta.nodeIds !== undefined) {
            const filteredMembers = delta.nodeIds.filter((id) =>
              liveNodeIds.has(id),
            );
            nextGroup = { ...nextGroup, nodeIds: filteredMembers };
          }

          reconciledGroups[idx] = nextGroup;
        }
      }

      return {
        liveNodeIds,
        merged,
        nextLens,
        rawMerged,
        rawReconciledGroups,
        reconciledGroups,
        snapshot: targetSnapshot,
        targetNodes,
        targetZones,
      };
    },
    [snapshot],
  );

  const syncRemoteViewportAndLens = useCallback(
    (
      targetSnapshot: OpsCanvasSnapshotResponse,
      forceInit: boolean,
      fallbackNodes: readonly OpsCanvasNodeGeometry[],
    ) => {
      const remoteVp = targetSnapshot.layout?.viewport
        ? clampViewportForUi(targetSnapshot.layout.viewport)
        : null;
      const remoteLens = targetSnapshot.layout?.viewMode
        ? normalizeLens(targetSnapshot.layout.viewMode)
        : null;

      if (forceInit) {
        lastRemoteViewportRef.current = remoteVp;
        lastRemoteLensRef.current = remoteLens;
        viewportDirtyVersionRef.current = 0;
        lensDirtyVersionRef.current = 0;
        const initLens = remoteLens ?? "topology";
        lensRef.current = initLens;
        setLens(initLens);
        if (remoteVp) {
          viewportRef.current = remoteVp;
          setViewport(remoteVp);
        } else if (fallbackNodes.length > 0) {
          const fit = computeFitViewport(
            fallbackNodes,
            stageSizeRef.current,
            128,
          );
          viewportRef.current = fit;
          setViewport(fit);
        }
        return;
      }

      const inFlightVersion = inFlightPutVersionRef.current;

      if (remoteVp) {
        const prevRemoteVp = lastRemoteViewportRef.current;
        const remoteVpChanged =
          !prevRemoteVp ||
          prevRemoteVp.x !== remoteVp.x ||
          prevRemoteVp.y !== remoteVp.y ||
          prevRemoteVp.zoom !== remoteVp.zoom;
        lastRemoteViewportRef.current = remoteVp;
        const canAdoptRemoteVp =
          viewportDirtyVersionRef.current === 0 ||
          (inFlightVersion > 0 &&
            viewportDirtyVersionRef.current <= inFlightVersion);
        if (remoteVpChanged && canAdoptRemoteVp) {
          viewportDirtyVersionRef.current = 0;
          viewportRef.current = remoteVp;
          setViewport(remoteVp);
        }
      }

      if (remoteLens) {
        const prevRemoteLens = lastRemoteLensRef.current;
        const remoteLensChanged = prevRemoteLens !== remoteLens;
        lastRemoteLensRef.current = remoteLens;
        const canAdoptRemoteLens =
          lensDirtyVersionRef.current === 0 ||
          (inFlightVersion > 0 &&
            lensDirtyVersionRef.current <= inFlightVersion);
        if (remoteLensChanged && canAdoptRemoteLens) {
          lensDirtyVersionRef.current = 0;
          lensRef.current = remoteLens;
          setLens(remoteLens);
        }
      }
    },
    [],
  );

  const consumePendingRemoteLayout = useCallback(() => {
    const latestSnapshot = getLatestSnapshot();
    const hasNewerSnapshot =
      Boolean(latestSnapshot) &&
      latestSnapshot !== lastSyncedSnapshotRef.current;
    if (!pendingRemoteSyncRef.current && !hasNewerSnapshot) {
      return null;
    }
    pendingRemoteSyncRef.current = false;
    if (!latestSnapshot) return null;
    const computed = computeRemoteSnapshotLayout(false, latestSnapshot);
    if (computed) {
      lastSyncedSnapshotRef.current = latestSnapshot;
      lastRemoteGeometriesRef.current = computed.rawMerged;
      lastRemoteGroupsRef.current = computed.rawReconciledGroups;
      syncRemoteViewportAndLens(latestSnapshot, false, [
        ...computed.merged.values(),
      ]);
    }
    return computed;
  }, [
    computeRemoteSnapshotLayout,
    getLatestSnapshot,
    syncRemoteViewportAndLens,
  ]);

  // Sync layout from remote snapshot when not actively dragging.
  // Reads stageSize via ref so window resize or sidebar collapse never overwrites local layout.
  const applyRemoteSnapshotLayout = useCallback(
    (forceInit: boolean, overrideSnapshot?: OpsCanvasSnapshotResponse) => {
      const targetSnapshot = overrideSnapshot ?? getLatestSnapshot();
      if (!targetSnapshot) return;
      const computed = computeRemoteSnapshotLayout(forceInit, targetSnapshot);
      if (!computed) return;
      lastSyncedSnapshotRef.current = targetSnapshot;
      lastRemoteGeometriesRef.current = computed.rawMerged;
      lastRemoteGroupsRef.current = computed.rawReconciledGroups;
      const { merged, reconciledGroups } = computed;
      if (forceInit || !areNodeGeometriesEqual(geometriesRef.current, merged)) {
        geometriesRef.current = merged;
        setGeometries(merged);
      }
      if (
        forceInit ||
        !areGroupGeometriesEqual(groupsRef.current, reconciledGroups)
      ) {
        groupsRef.current = reconciledGroups;
        setGroups(reconciledGroups);
      }
      syncRemoteViewportAndLens(targetSnapshot, forceInit, [
        ...merged.values(),
      ]);
    },
    [computeRemoteSnapshotLayout, getLatestSnapshot, syncRemoteViewportAndLens],
  );

  useEffect(() => {
    if (!snapshot) return;
    if (snapshot === lastSyncedSnapshotRef.current) return;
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
        dispatchOverlay({ type: "close_standard_approval" });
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
        dispatchOverlay({ type: "close_standard_approval" });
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

  const flushLayoutPutQueue = useCallback(() => {
    if (readOnly || !mountedRef.current) return;
    if (layoutPutInFlightRef.current) {
      pendingLayoutPutRef.current = true;
      return;
    }
    const requestedTenantId = tenantId;
    const capturedVersion = localDeltaVersionRef.current;
    const baseSnapshot = getLatestSnapshot();
    let nextGeoms = geometriesRef.current;
    let nextGroups = groupsRef.current;
    if (baseSnapshot) {
      const fresh = computeRemoteSnapshotLayout(false, baseSnapshot);
      if (fresh) {
        nextGeoms = fresh.merged;
        nextGroups = fresh.reconciledGroups;
        lastRemoteGeometriesRef.current = fresh.rawMerged;
        lastRemoteGroupsRef.current = fresh.rawReconciledGroups;
        syncRemoteViewportAndLens(baseSnapshot, false, [...nextGeoms.values()]);
      }
    }
    const nextViewport = viewportRef.current;
    const nextLens = lensRef.current;
    const prepared = prepareLayoutUpdatePayload(
      nextGeoms,
      nextGroups,
      nextViewport,
      nextLens,
    );
    if (!prepared.ok) {
      pendingLayoutPutRef.current = false;
      reportActionError({
        code:
          prepared.reason === "payload_too_large"
            ? "OPS_CANVAS_PAYLOAD_TOO_LARGE"
            : "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED",
      });
      return;
    }

    layoutPutInFlightRef.current = true;
    pendingLayoutPutRef.current = false;
    inFlightPutVersionRef.current = capturedVersion;

    saveLayoutMutation.mutate(prepared.payload, {
      onError: (err) => {
        if (
          mountedRef.current &&
          activeTenantRef.current === requestedTenantId
        ) {
          reportActionError(extractOpsCanvasError(err));
        }
      },
      onSettled: () => {
        layoutPutInFlightRef.current = false;
        inFlightPutVersionRef.current = 0;
        if (
          !mountedRef.current ||
          activeTenantRef.current !== requestedTenantId
        ) {
          return;
        }
        if (pendingLayoutPutRef.current) {
          pendingLayoutPutRef.current = false;
          flushLayoutPutQueueRef.current();
        }
      },
      onSuccess: () => {
        if (
          !mountedRef.current ||
          activeTenantRef.current !== requestedTenantId
        ) {
          return;
        }
        const latestCached =
          queryClient.getQueryData<OpsCanvasSnapshotResponse>(
            opsCanvasSnapshotQueryKey(requestedTenantId),
          );
        const remoteLayoutChangedDuringFlight =
          Boolean(
            baseSnapshot && latestCached && latestCached !== baseSnapshot,
          ) &&
          !areCanvasLayoutsEqual(baseSnapshot?.layout, latestCached?.layout);

        const latestRemoteNodes = latestCached?.layout?.nodes ?? {};
        const latestRemoteGroups = Array.isArray(latestCached?.layout?.groups)
          ? latestCached.layout.groups
          : [];

        for (const [id, delta] of unconfirmedNodeDeltasRef.current.entries()) {
          if (delta.version > capturedVersion) continue;
          if (!remoteLayoutChangedDuringFlight) {
            unconfirmedNodeDeltasRef.current.delete(id);
            continue;
          }
          // When queries.ts skipped writing our PUT response due to a concurrent
          // remote layout change (e.g. remote viewport/viewMode update), only clear
          // this delta if the newer SSE already updated or superseded this node.
          const remoteNode = latestRemoteNodes[id];
          const remoteStillAtBase =
            remoteNode &&
            delta.baseX !== undefined &&
            delta.baseY !== undefined &&
            remoteNode.x === delta.baseX &&
            remoteNode.y === delta.baseY &&
            (remoteNode.x !== delta.x || remoteNode.y !== delta.y);
          if (!remoteStillAtBase) {
            unconfirmedNodeDeltasRef.current.delete(id);
          }
        }
        const latestRemoteGroupById = new Map<string, OpsCanvasGroupGeometry>();
        for (const group of latestRemoteGroups) {
          if (group && typeof group.id === "string") {
            latestRemoteGroupById.set(group.id, group);
          }
        }
        for (const [id, delta] of unconfirmedGroupDeltasRef.current.entries()) {
          if (delta.version > capturedVersion) continue;
          if (!remoteLayoutChangedDuringFlight) {
            unconfirmedGroupDeltasRef.current.delete(id);
            continue;
          }
          const remoteGroup = latestRemoteGroupById.get(id);
          const remoteStillAtBase =
            Boolean(delta.created && !remoteGroup) ||
            Boolean(delta.deleted && remoteGroup) ||
            Boolean(
              remoteGroup &&
              ((delta.width !== undefined &&
                delta.baseWidth !== undefined &&
                remoteGroup.width === delta.baseWidth &&
                remoteGroup.width !== delta.width) ||
                (delta.height !== undefined &&
                  delta.baseHeight !== undefined &&
                  remoteGroup.height === delta.baseHeight &&
                  remoteGroup.height !== delta.height) ||
                (delta.x !== undefined &&
                  delta.baseX !== undefined &&
                  remoteGroup.x === delta.baseX &&
                  remoteGroup.x !== delta.x) ||
                (delta.y !== undefined &&
                  delta.baseY !== undefined &&
                  remoteGroup.y === delta.baseY &&
                  remoteGroup.y !== delta.y)),
            );
          if (!remoteStillAtBase) {
            unconfirmedGroupDeltasRef.current.delete(id);
          }
        }
        if (viewportDirtyVersionRef.current <= capturedVersion) {
          viewportDirtyVersionRef.current = 0;
        }
        if (lensDirtyVersionRef.current <= capturedVersion) {
          lensDirtyVersionRef.current = 0;
        }

        if (remoteLayoutChangedDuringFlight && latestCached) {
          if (!isDraggingRef.current) {
            applyRemoteSnapshotLayout(false, latestCached);
          } else {
            pendingRemoteSyncRef.current = true;
          }
        }
      },
    });
  }, [
    applyRemoteSnapshotLayout,
    computeRemoteSnapshotLayout,
    getLatestSnapshot,
    queryClient,
    readOnly,
    reportActionError,
    saveLayoutMutation,
    syncRemoteViewportAndLens,
    tenantId,
  ]);

  useEffect(() => {
    flushLayoutPutQueueRef.current = flushLayoutPutQueue;
  }, [flushLayoutPutQueue]);

  const persistLayout = useCallback(() => {
    if (readOnly) return;
    flushLayoutPutQueue();
  }, [flushLayoutPutQueue, readOnly]);

  const handleDragStateChange = useCallback(
    (dragging: boolean, committed = false) => {
      isDraggingRef.current = dragging;
      if (!dragging && pendingRemoteSyncRef.current && !committed) {
        pendingRemoteSyncRef.current = false;
        applyRemoteSnapshotLayout(false);
      }
    },
    [applyRemoteSnapshotLayout],
  );

  const handleMoveNode = useCallback(
    (nodeId: string, x: number, y: number) => {
      bumpNodeOpGen(nodeId);
      const prev = geometriesRef.current.get(nodeId);
      if (!prev || (prev.x === x && prev.y === y)) return;
      const next = new Map(geometriesRef.current);
      next.set(nodeId, { ...prev, x, y });
      geometriesRef.current = next;
      setGeometries(next);
    },
    [bumpNodeOpGen],
  );

  const handleMoveNodeEnd = useCallback(
    (
      nodeId: string,
      previousGeometry?: { readonly x: number; readonly y: number },
      renderedCardMetrics?: {
        readonly width: number;
        readonly height: number;
      },
    ) => {
      const opGen = bumpNodeOpGen(nodeId);
      const latestSnapshot = getLatestSnapshot();
      const latestComputed = latestSnapshot
        ? computeRemoteSnapshotLayout(false, latestSnapshot, {
            includeUnconfirmedDeltas: false,
          })
        : null;

      // F03: If SSE deleted this node while dragging, abort without resurrecting it.
      if (latestComputed && !latestComputed.liveNodeIds.has(nodeId)) {
        unconfirmedNodeDeltasRef.current.delete(nodeId);
        pendingDragCoordsRef.current.delete(nodeId);
        applyRemoteSnapshotLayout(false, latestSnapshot);
        return;
      }

      const dropped = geometriesRef.current.get(nodeId);
      if (dropped) {
        recordNodeDelta(
          nodeId,
          dropped.x,
          dropped.y,
          latestComputed?.rawMerged ?? lastRemoteGeometriesRef.current,
        );
      }

      // If a newer SSE snapshot arrived while dragging, rebase onto it while
      // replaying all still-unconfirmed local deltas (including this drop).
      const remote = consumePendingRemoteLayout();
      if (remote) {
        geometriesRef.current = remote.merged;
        setGeometries(remote.merged);
        groupsRef.current = remote.reconciledGroups;
        setGroups(remote.reconciledGroups);
      }

      const latestGeom = geometriesRef.current.get(nodeId);
      const compactFallback = isCompactZoom(viewportRef.current.zoom);
      const cardW =
        renderedCardMetrics?.width ??
        (compactFallback ? OPS_CANVAS_COMPACT_WIDTH : OPS_CANVAS_DETAIL_WIDTH);
      const cardH =
        renderedCardMetrics?.height ??
        (compactFallback
          ? OPS_CANVAS_COMPACT_HEIGHT
          : OPS_CANVAS_DETAIL_HEIGHT);

      const liveZones = latestComputed?.targetZones ?? activeZones;
      const liveZonesById = new Map<string, OpsCanvasProjectZone>();
      for (const zone of liveZones) {
        liveZonesById.set(zone.zoneId, zone);
      }

      let nextGroups = groupsRef.current;
      if (latestGeom && groupsRef.current.length > 0) {
        const centerX = latestGeom.x + cardW / 2;
        const centerY = latestGeom.y + cardH / 2;
        let changed = false;
        nextGroups = groupsRef.current.map((group) => {
          if (liveZonesById.has(group.id) || isProjectZoneGroupId(group.id)) {
            return group;
          }
          const members = new Set(safeStringArray(group.nodeIds));
          const inside = isPointInsideGroup(centerX, centerY, group);
          if (inside && !members.has(nodeId)) {
            members.add(nodeId);
            changed = true;
            const updatedIds = [...members];
            recordGroupDelta(
              group.id,
              { nodeIds: updatedIds },
              latestComputed?.rawReconciledGroups ??
                lastRemoteGroupsRef.current,
            );
            return { ...group, nodeIds: updatedIds };
          }
          if (!inside && members.has(nodeId)) {
            members.delete(nodeId);
            changed = true;
            const updatedIds = [...members];
            recordGroupDelta(
              group.id,
              { nodeIds: updatedIds },
              latestComputed?.rawReconciledGroups ??
                lastRemoteGroupsRef.current,
            );
            return { ...group, nodeIds: updatedIds };
          }
          return group;
        });
        if (changed) {
          groupsRef.current = nextGroups;
          setGroups(nextGroups);
        }
      }

      const draggedNode =
        latestComputed?.targetNodes.find((item) => item.id === nodeId) ??
        projectedById.get(nodeId)?.node;
      const memberRef = nodeToZoneMember(draggedNode);
      if (latestGeom && draggedNode && memberRef && liveZones.length > 0) {
        const diff = computeNodeZoneMembershipDiff(
          draggedNode,
          { x: latestGeom.x + cardW / 2, y: latestGeom.y + cardH / 2 },
          liveZones,
          nextGroups,
        );
        if (
          !readOnly &&
          (diff.enteredZoneIds.length > 0 || diff.leftZoneIds.length > 0)
        ) {
          const requestedTenantId = tenantId;
          const droppedPos = { x: latestGeom.x, y: latestGeom.y };
          const isStillCurrent = () =>
            mountedRef.current && activeTenantRef.current === requestedTenantId;
          const isLatestNodeOp = () =>
            nodeOpGenRef.current.get(nodeId) === opGen;
          const rollbackNodePosition = () => {
            if (!previousGeometry || !isLatestNodeOp()) return;
            unconfirmedNodeDeltasRef.current.delete(nodeId);
            const prev = geometriesRef.current.get(nodeId);
            if (!prev) return;
            const next = new Map(geometriesRef.current);
            next.set(nodeId, {
              ...prev,
              x: previousGeometry.x,
              y: previousGeometry.y,
            });
            geometriesRef.current = next;
            setGeometries(next);
          };

          const enteredToRun: string[] = [];
          const leftToRun: string[] = [];
          const lockedKeys: string[] = [];

          for (const zoneId of diff.enteredZoneIds) {
            const lockKey = `${zoneId}:${memberRef.kind}:${memberRef.id}`;
            if (zoneMemberInFlightRef.current.has(lockKey)) continue;
            zoneMemberInFlightRef.current.add(lockKey);
            lockedKeys.push(lockKey);
            enteredToRun.push(zoneId);
          }

          for (const zoneId of diff.leftZoneIds) {
            const lockKey = `${zoneId}:${memberRef.kind}:${memberRef.id}`;
            if (zoneMemberInFlightRef.current.has(lockKey)) continue;
            zoneMemberInFlightRef.current.add(lockKey);
            lockedKeys.push(lockKey);
            leftToRun.push(zoneId);
          }

          if (enteredToRun.length > 0 || leftToRun.length > 0) {
            pendingDragCoordsRef.current.set(nodeId, droppedPos);
            reportActionError(null);
            void (async () => {
              const succeededEnteredZoneIds: string[] = [];
              let totalMounted = 0;
              let totalRevoked = 0;
              const rollbackOnFailure = async (err: unknown) => {
                // Best-effort rollback of any newly-entered mount before reverting position.
                if (succeededEnteredZoneIds.length > 0) {
                  await Promise.allSettled(
                    succeededEnteredZoneIds.map((enteredId) =>
                      removeZoneMemberMutation.mutateAsync({
                        member: memberRef,
                        tenantId: requestedTenantId,
                        zoneId: enteredId,
                      }),
                    ),
                  );
                }
                if (isLatestNodeOp()) {
                  pendingDragCoordsRef.current.delete(nodeId);
                }
                if (!isStillCurrent() || !isLatestNodeOp()) return;
                rollbackNodePosition();
                reportActionError(extractOpsCanvasError(err));
              };
              try {
                // Phase 1: Mount newly entered zones FIRST; abort before revoking
                // any left zone if a target zone rejects (e.g. HTTP 409).
                const enterResults = await Promise.allSettled(
                  enteredToRun.map(async (zoneId) => {
                    const res = await addZoneMemberMutation.mutateAsync({
                      member: memberRef,
                      tenantId: requestedTenantId,
                      zoneId,
                    });
                    return { res, zoneId };
                  }),
                );
                let firstEnterError: unknown = null;
                for (const outcome of enterResults) {
                  if (outcome.status === "fulfilled") {
                    succeededEnteredZoneIds.push(outcome.value.zoneId);
                    totalMounted += outcome.value.res?.mountedRefCount ?? 0;
                    totalRevoked += outcome.value.res?.revokedRefCount ?? 0;
                  } else if (firstEnterError === null) {
                    firstEnterError = outcome.reason;
                  }
                }
                if (firstEnterError !== null) {
                  await rollbackOnFailure(firstEnterError);
                  return;
                }

                // Phase 2: Only after ALL enters succeed, revoke left zones.
                const leaveResults = await Promise.all(
                  leftToRun.map((zoneId) =>
                    removeZoneMemberMutation.mutateAsync({
                      member: memberRef,
                      tenantId: requestedTenantId,
                      zoneId,
                    }),
                  ),
                );
                for (const res of leaveResults) {
                  totalMounted += res?.mountedRefCount ?? 0;
                  totalRevoked += res?.revokedRefCount ?? 0;
                }

                if (isLatestNodeOp()) {
                  pendingDragCoordsRef.current.delete(nodeId);
                }
                // F05: If a newer drag/move superseded this node while zone APIs
                // were in flight, never overwrite the newer coordinates or trigger
                // a stale PUT with obsolete coordinates.
                if (!isStillCurrent() || !isLatestNodeOp()) return;
                if (totalMounted > 0) {
                  setStatusNotice(
                    t(m.zoneNoticeMemberMounted, { count: totalMounted }),
                  );
                } else if (totalRevoked > 0) {
                  setStatusNotice(
                    t(m.zoneNoticeMemberRevoked, { count: totalRevoked }),
                  );
                }
                const postSnap = getLatestSnapshot();
                const postNodes = Array.isArray(postSnap?.nodes)
                  ? postSnap.nodes
                  : null;
                if (
                  postNodes &&
                  !postNodes.some((item) => item && item.id === nodeId)
                ) {
                  unconfirmedNodeDeltasRef.current.delete(nodeId);
                  return;
                }
                const nextGeoms = new Map(geometriesRef.current);
                const existing = nextGeoms.get(nodeId);
                if (existing) {
                  nextGeoms.set(nodeId, {
                    ...existing,
                    x: droppedPos.x,
                    y: droppedPos.y,
                  });
                  geometriesRef.current = nextGeoms;
                  setGeometries(nextGeoms);
                }
                recordNodeDelta(nodeId, droppedPos.x, droppedPos.y);
                persistLayout();
              } catch (err: unknown) {
                await rollbackOnFailure(err);
              } finally {
                for (const lockKey of lockedKeys) {
                  zoneMemberInFlightRef.current.delete(lockKey);
                }
              }
            })();
            return;
          }
        }
      }

      persistLayout();
    },
    [
      activeZones,
      addZoneMemberMutation,
      applyRemoteSnapshotLayout,
      bumpNodeOpGen,
      computeRemoteSnapshotLayout,
      consumePendingRemoteLayout,
      getLatestSnapshot,
      persistLayout,
      projectedById,
      readOnly,
      recordGroupDelta,
      recordNodeDelta,
      removeZoneMemberMutation,
      reportActionError,
      t,
      tenantId,
    ],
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
      const nextGroups = groupsRef.current.map((group) =>
        group.id === groupId ? { ...group, x: groupX, y: groupY } : group,
      );
      groupsRef.current = nextGroups;
      setGroups(nextGroups);
      if (memberPositions.size > 0) {
        const nextGeoms = new Map(geometriesRef.current);
        for (const [memberId, pos] of memberPositions.entries()) {
          bumpNodeOpGen(memberId);
          const existing = nextGeoms.get(memberId);
          if (existing) {
            nextGeoms.set(memberId, { ...existing, x: pos.x, y: pos.y });
          }
        }
        geometriesRef.current = nextGeoms;
        setGeometries(nextGeoms);
      }
    },
    [bumpNodeOpGen],
  );

  const handleMoveGroupEnd = useCallback(
    (
      groupId: string,
      committedMove?: {
        readonly x: number;
        readonly y: number;
        readonly memberPositions: ReadonlyMap<
          string,
          { readonly x: number; readonly y: number }
        >;
      },
    ) => {
      const latestSnapshot = getLatestSnapshot();
      const latestRaw = latestSnapshot
        ? computeRemoteSnapshotLayout(false, latestSnapshot, {
            includeUnconfirmedDeltas: false,
          })
        : null;

      const isLocallyCreated = Boolean(
        unconfirmedGroupDeltasRef.current.get(groupId)?.created,
      );
      const liveGroup = latestRaw?.rawReconciledGroups.find(
        (g) => g.id === groupId,
      );
      // F03: Abort cleanly if SSE deleted the group/zone while dragging.
      if (latestRaw && !liveGroup && !isLocallyCreated) {
        unconfirmedGroupDeltasRef.current.delete(groupId);
        applyRemoteSnapshotLayout(false, latestSnapshot);
        return;
      }

      const localGroup = groupsRef.current.find((g) => g.id === groupId);
      const targetX = committedMove?.x ?? localGroup?.x;
      const targetY = committedMove?.y ?? localGroup?.y;

      if (targetX !== undefined && targetY !== undefined) {
        recordGroupDelta(
          groupId,
          { x: targetX, y: targetY },
          latestRaw?.rawReconciledGroups ?? lastRemoteGroupsRef.current,
        );
      }

      // F03: Apply member offsets ONLY to nodes that still exist AND still belong
      // to this live group/zone in the latest snapshot.
      const liveZone = latestRaw?.targetZones.find((z) => z.zoneId === groupId);
      const liveMemberIds = latestRaw
        ? liveZone
          ? new Set(resolveZoneMemberNodeIds(liveZone, latestRaw.targetNodes))
          : new Set(
              safeStringArray(
                liveGroup?.nodeIds ??
                  unconfirmedGroupDeltasRef.current.get(groupId)?.nodeIds ??
                  localGroup?.nodeIds,
              ),
            )
        : null;

      if (committedMove) {
        for (const [memberId, pos] of committedMove.memberPositions.entries()) {
          if (
            latestRaw &&
            (!latestRaw.liveNodeIds.has(memberId) ||
              (liveMemberIds && !liveMemberIds.has(memberId)))
          ) {
            continue;
          }
          bumpNodeOpGen(memberId);
          recordNodeDelta(
            memberId,
            pos.x,
            pos.y,
            latestRaw?.rawMerged ?? lastRemoteGeometriesRef.current,
          );
        }
      }

      const remote = consumePendingRemoteLayout();
      if (remote) {
        geometriesRef.current = remote.merged;
        setGeometries(remote.merged);
        groupsRef.current = remote.reconciledGroups;
        setGroups(remote.reconciledGroups);
      } else if (latestSnapshot) {
        const rebased = computeRemoteSnapshotLayout(false, latestSnapshot);
        if (rebased) {
          geometriesRef.current = rebased.merged;
          setGeometries(rebased.merged);
          groupsRef.current = rebased.reconciledGroups;
          setGroups(rebased.reconciledGroups);
        }
      }

      persistLayout();
    },
    [
      applyRemoteSnapshotLayout,
      bumpNodeOpGen,
      computeRemoteSnapshotLayout,
      consumePendingRemoteLayout,
      getLatestSnapshot,
      persistLayout,
      recordGroupDelta,
      recordNodeDelta,
    ],
  );

  const handleResizeGroup = useCallback(
    (groupId: string, width: number, height: number) => {
      const prev = groupsRef.current.find((group) => group.id === groupId);
      if (!prev || (prev.width === width && prev.height === height)) return;
      const nextGroups = groupsRef.current.map((group) =>
        group.id === groupId ? { ...group, height, width } : group,
      );
      groupsRef.current = nextGroups;
      setGroups(nextGroups);
    },
    [],
  );

  const handleResizeGroupEnd = useCallback(
    (
      groupId: string,
      committedSize?: { readonly width: number; readonly height: number },
    ) => {
      const latestSnapshot = getLatestSnapshot();
      const latestRaw = latestSnapshot
        ? computeRemoteSnapshotLayout(false, latestSnapshot, {
            includeUnconfirmedDeltas: false,
          })
        : null;
      const isLocallyCreated = Boolean(
        unconfirmedGroupDeltasRef.current.get(groupId)?.created,
      );
      const liveGroup = latestRaw?.rawReconciledGroups.find(
        (g) => g.id === groupId,
      );
      // F03: Abort cleanly if SSE deleted the group/zone while resizing.
      if (latestRaw && !liveGroup && !isLocallyCreated) {
        unconfirmedGroupDeltasRef.current.delete(groupId);
        applyRemoteSnapshotLayout(false, latestSnapshot);
        return;
      }

      const localGroup = groupsRef.current.find((g) => g.id === groupId);
      const targetW = committedSize?.width ?? localGroup?.width;
      const targetH = committedSize?.height ?? localGroup?.height;
      if (targetW !== undefined && targetH !== undefined) {
        recordGroupDelta(
          groupId,
          { height: targetH, width: targetW },
          latestRaw?.rawReconciledGroups ?? lastRemoteGroupsRef.current,
        );
      }

      const remote = consumePendingRemoteLayout();
      if (remote) {
        geometriesRef.current = remote.merged;
        setGeometries(remote.merged);
        groupsRef.current = remote.reconciledGroups;
        setGroups(remote.reconciledGroups);
      }
      persistLayout();
    },
    [
      applyRemoteSnapshotLayout,
      computeRemoteSnapshotLayout,
      consumePendingRemoteLayout,
      getLatestSnapshot,
      persistLayout,
      recordGroupDelta,
    ],
  );

  const handleKeyboardResizeGroup = useCallback(
    (groupId: string, width: number, height: number) => {
      if (readOnly) return;
      handleResizeGroup(groupId, width, height);
      handleResizeGroupEnd(groupId, { height, width });
    },
    [handleResizeGroup, handleResizeGroupEnd, readOnly],
  );

  const handleCreateGroup = useCallback(() => {
    if (readOnly) return;
    const index = groupsRef.current.length + 1;
    groupSeqRef.current += 1;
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
      id: `grp_${Date.now().toString(36)}_${index}_${groupSeqRef.current}`,
      label: t(m.groupDefaultName, { index }),
      x: worldCenterX,
      y: worldCenterY,
      width: 440,
      height: 300,
      nodeIds: [],
    };
    recordGroupDelta(newGroup.id, { created: newGroup });
    const nextGroups = [...groupsRef.current, newGroup];
    groupsRef.current = nextGroups;
    setGroups(nextGroups);
    persistLayout();
  }, [
    persistLayout,
    readOnly,
    recordGroupDelta,
    stageSize.height,
    stageSize.width,
    t,
  ]);

  const handleSaveZone = useCallback(
    (zoneId: string, patch: UpdateOpsCanvasProjectZoneRequest) => {
      if (readOnly || saveZoneInFlightRef.current.has(zoneId)) return;
      saveZoneInFlightRef.current.add(zoneId);
      const requestedTenantId = tenantId;
      const isStillCurrent = () =>
        mountedRef.current && activeTenantRef.current === requestedTenantId;
      setSavingZoneId(zoneId);
      dispatchOverlay({ error: null, type: "set_zone_inspector_error" });
      reportActionError(null);
      updateZoneMutation.mutate(
        { body: patch, tenantId: requestedTenantId, zoneId },
        {
          onError: (err) => {
            if (!isStillCurrent()) return;
            const parsed = extractOpsCanvasError(err);
            if (inspectingZoneId === zoneId) {
              dispatchOverlay({
                error: parsed,
                type: "set_zone_inspector_error",
              });
            } else {
              reportActionError(parsed);
            }
          },
          onSettled: () => {
            saveZoneInFlightRef.current.delete(zoneId);
            if (!isStillCurrent()) return;
            setSavingZoneId((prev) => (prev === zoneId ? null : prev));
          },
          onSuccess: () => {
            if (!isStillCurrent()) return;
            setStatusNotice(t(m.zoneNoticeUpdated));
          },
        },
      );
    },
    [
      inspectingZoneId,
      readOnly,
      reportActionError,
      t,
      tenantId,
      updateZoneMutation,
    ],
  );

  const handleCreateZone = useCallback(
    (body: CreateOpsCanvasProjectZoneRequest) => {
      if (readOnly || createZoneInFlightRef.current) return;
      createZoneInFlightRef.current = true;
      const requestedTenantId = tenantId;
      const isStillCurrent = () =>
        mountedRef.current && activeTenantRef.current === requestedTenantId;
      dispatchOverlay({ error: null, type: "set_zone_create_error" });
      createZoneMutation.mutate(
        { body, tenantId: requestedTenantId },
        {
          onError: (err) => {
            if (!isStillCurrent()) return;
            dispatchOverlay({
              error: extractOpsCanvasError(err),
              type: "set_zone_create_error",
            });
          },
          onSettled: () => {
            createZoneInFlightRef.current = false;
          },
          onSuccess: (res) => {
            if (!isStillCurrent()) return;
            if (res?.zone?.zoneId) {
              dispatchOverlay({
                type: "open_zone_inspector",
                zoneId: res.zone.zoneId,
              });
            } else {
              dispatchOverlay({ type: "close_zone_create" });
            }
            setStatusNotice(t(m.zoneNoticeCreated));
          },
        },
      );
    },
    [createZoneMutation, readOnly, t, tenantId],
  );

  const handleAddZoneMember = useCallback(
    (
      zoneId: string,
      member: { readonly kind: OpsCanvasZoneMemberKind; readonly id: string },
    ) => {
      const lockKey = `${zoneId}:${member.kind}:${member.id}`;
      if (readOnly || zoneMemberInFlightRef.current.has(lockKey)) return;
      zoneMemberInFlightRef.current.add(lockKey);
      const requestedTenantId = tenantId;
      const isStillCurrent = () =>
        mountedRef.current && activeTenantRef.current === requestedTenantId;
      setZoneMemberBusyKey(lockKey);
      dispatchOverlay({ error: null, type: "set_zone_inspector_error" });
      addZoneMemberMutation.mutate(
        { member, tenantId: requestedTenantId, zoneId },
        {
          onError: (err) => {
            if (!isStillCurrent()) return;
            dispatchOverlay({
              error: extractOpsCanvasError(err),
              type: "set_zone_inspector_error",
            });
          },
          onSettled: () => {
            zoneMemberInFlightRef.current.delete(lockKey);
            if (!isStillCurrent()) return;
            setZoneMemberBusyKey((prev) => (prev === lockKey ? null : prev));
          },
          onSuccess: (res) => {
            if (!isStillCurrent()) return;
            setStatusNotice(
              t(m.zoneNoticeMemberMounted, {
                count: res?.mountedRefCount ?? 0,
              }),
            );
          },
        },
      );
    },
    [addZoneMemberMutation, readOnly, t, tenantId],
  );

  const handleRemoveZoneMember = useCallback(
    (
      zoneId: string,
      member: { readonly kind: OpsCanvasZoneMemberKind; readonly id: string },
    ) => {
      const lockKey = `${zoneId}:${member.kind}:${member.id}`;
      if (readOnly || zoneMemberInFlightRef.current.has(lockKey)) return;
      zoneMemberInFlightRef.current.add(lockKey);
      const requestedTenantId = tenantId;
      const isStillCurrent = () =>
        mountedRef.current && activeTenantRef.current === requestedTenantId;
      setZoneMemberBusyKey(lockKey);
      dispatchOverlay({ error: null, type: "set_zone_inspector_error" });
      removeZoneMemberMutation.mutate(
        { member, tenantId: requestedTenantId, zoneId },
        {
          onError: (err) => {
            if (!isStillCurrent()) return;
            dispatchOverlay({
              error: extractOpsCanvasError(err),
              type: "set_zone_inspector_error",
            });
          },
          onSettled: () => {
            zoneMemberInFlightRef.current.delete(lockKey);
            if (!isStillCurrent()) return;
            setZoneMemberBusyKey((prev) => (prev === lockKey ? null : prev));
          },
          onSuccess: (res) => {
            if (!isStillCurrent()) return;
            setStatusNotice(
              t(m.zoneNoticeMemberRevoked, {
                count: res?.revokedRefCount ?? 0,
              }),
            );
          },
        },
      );
    },
    [readOnly, removeZoneMemberMutation, t, tenantId],
  );

  const handleResumeZone = useCallback(
    (zone: OpsCanvasProjectZone) => {
      if (readOnly || zoneLifecycleInFlightRef.current) return;
      zoneLifecycleInFlightRef.current = true;
      const requestedTenantId = tenantId;
      const isStillCurrent = () =>
        mountedRef.current && activeTenantRef.current === requestedTenantId;
      setResumingZoneId(zone.zoneId);
      dispatchOverlay({ error: null, type: "set_zone_inspector_error" });
      reportActionError(null);
      resumeZoneMutation.mutate(
        { tenantId: requestedTenantId, zoneId: zone.zoneId },
        {
          onError: (err) => {
            if (!isStillCurrent()) return;
            const parsed = extractOpsCanvasError(err);
            if (inspectingZoneId === zone.zoneId) {
              dispatchOverlay({
                error: parsed,
                type: "set_zone_inspector_error",
              });
            } else {
              reportActionError(parsed);
            }
          },
          onSettled: () => {
            zoneLifecycleInFlightRef.current = false;
            if (!isStillCurrent()) return;
            setResumingZoneId((prev) => (prev === zone.zoneId ? null : prev));
          },
          onSuccess: (res) => {
            if (!isStillCurrent()) return;
            setStatusNotice(
              t(m.zoneNoticeResumedHonest, {
                routines: res?.resumedRoutineCount ?? 0,
                wires: res?.resumedHandoffWireCount ?? 0,
              }),
            );
          },
        },
      );
    },
    [
      inspectingZoneId,
      readOnly,
      reportActionError,
      resumeZoneMutation,
      t,
      tenantId,
    ],
  );

  const handleConfirmZoneAction = useCallback(() => {
    if (readOnly || !zoneConfirmAction || zoneLifecycleInFlightRef.current) {
      return;
    }
    zoneLifecycleInFlightRef.current = true;
    const { kind, zone } = zoneConfirmAction;
    const requestedTenantId = tenantId;
    const isStillCurrent = () =>
      mountedRef.current && activeTenantRef.current === requestedTenantId;
    dispatchOverlay({ error: null, type: "set_zone_confirm_error" });

    if (kind === "pause") {
      setPausingZoneId(zone.zoneId);
      pauseZoneMutation.mutate(
        { tenantId: requestedTenantId, zoneId: zone.zoneId },
        {
          onError: (err) => {
            if (!isStillCurrent()) return;
            dispatchOverlay({
              error: formatOpsCanvasError(
                extractOpsCanvasError(err),
                t,
                simple,
              ),
              type: "set_zone_confirm_error",
            });
          },
          onSettled: () => {
            zoneLifecycleInFlightRef.current = false;
            if (!isStillCurrent()) return;
            setPausingZoneId((prev) => (prev === zone.zoneId ? null : prev));
          },
          onSuccess: (res) => {
            if (!isStillCurrent()) return;
            dispatchOverlay({ type: "close_zone_confirm" });
            setStatusNotice(
              t(m.zoneNoticePausedHonest, {
                cancelled: res?.cancelledPendingHandoffCount ?? 0,
                routines: res?.pausedRoutineCount ?? 0,
                running: res?.untouchedRunningCount ?? 0,
                wires: res?.pausedHandoffWireCount ?? 0,
              }),
            );
          },
        },
      );
      return;
    }

    if (kind === "archive") {
      archiveZoneMutation.mutate(
        { tenantId: requestedTenantId, zoneId: zone.zoneId },
        {
          onError: (err) => {
            if (!isStillCurrent()) return;
            dispatchOverlay({
              error: formatOpsCanvasError(
                extractOpsCanvasError(err),
                t,
                simple,
              ),
              type: "set_zone_confirm_error",
            });
          },
          onSettled: () => {
            zoneLifecycleInFlightRef.current = false;
          },
          onSuccess: (res) => {
            if (!isStillCurrent()) return;
            dispatchOverlay({ type: "zone_removed", zoneId: zone.zoneId });
            setStatusNotice(
              t(m.zoneNoticeArchivedHonest, {
                agents: res?.preservedAgentCount ?? 0,
                members: res?.revokedMemberCount ?? 0,
                rooms: res?.preservedRoomCount ?? 0,
                slots: res?.revokedSlotCount ?? 0,
              }),
            );
          },
        },
      );
      return;
    }

    deleteZoneMutation.mutate(
      { tenantId: requestedTenantId, zoneId: zone.zoneId },
      {
        onError: (err) => {
          if (!isStillCurrent()) return;
          dispatchOverlay({
            error: formatOpsCanvasError(extractOpsCanvasError(err), t, simple),
            type: "set_zone_confirm_error",
          });
        },
        onSettled: () => {
          zoneLifecycleInFlightRef.current = false;
        },
        onSuccess: (res) => {
          if (!isStillCurrent()) return;
          dispatchOverlay({ type: "zone_removed", zoneId: zone.zoneId });
          setStatusNotice(
            t(m.zoneNoticeDeletedHonest, {
              members: res?.revokedMemberCount ?? 0,
              slots: res?.revokedSlotCount ?? 0,
            }),
          );
        },
      },
    );
  }, [
    archiveZoneMutation,
    deleteZoneMutation,
    pauseZoneMutation,
    readOnly,
    simple,
    t,
    tenantId,
    zoneConfirmAction,
  ]);

  const handleInspectNodeContext = useCallback(
    (nodeId: string) => {
      const entry = projectedById.get(nodeId);
      const member = nodeToZoneMember(entry?.node);
      if (!entry || !member) return;
      dispatchOverlay({
        target: { id: member.id, kind: member.kind, title: entry.title },
        type: "open_context_popover",
      });
    },
    [projectedById],
  );

  const handleRenameGroup = useCallback(
    (groupId: string, nextLabel: string) => {
      if (readOnly) return;
      if (activeZonesById.has(groupId)) {
        handleSaveZone(groupId, { title: nextLabel });
        return;
      }
      recordGroupDelta(groupId, { label: nextLabel });
      const nextGroups = groupsRef.current.map((group) =>
        group.id === groupId ? { ...group, label: nextLabel } : group,
      );
      groupsRef.current = nextGroups;
      setGroups(nextGroups);
      persistLayout();
    },
    [
      activeZonesById,
      handleSaveZone,
      persistLayout,
      readOnly,
      recordGroupDelta,
    ],
  );

  const handleDeleteEmptyGroup = useCallback(
    (groupId: string) => {
      if (readOnly) return;
      const target = groupsRef.current.find((group) => group.id === groupId);
      if (!target || safeStringArray(target.nodeIds).length > 0) return;
      recordGroupDelta(groupId, { deleted: true });
      const nextGroups = groupsRef.current.filter(
        (group) => group.id !== groupId,
      );
      groupsRef.current = nextGroups;
      setGroups(nextGroups);
      persistLayout();
    },
    [persistLayout, readOnly, recordGroupDelta],
  );

  const handleAutoArrange = useCallback(
    (nextLens: OpsCanvasLens = lensRef.current) => {
      const arranged = computeAutoLayout(nodes, edges, conflicts, nextLens);
      const nextViewport = computeFitViewport(
        [...arranged.values()],
        stageSize,
        104,
      );
      for (const [id, geom] of arranged.entries()) {
        bumpNodeOpGen(id);
        recordNodeDelta(id, geom.x, geom.y);
      }
      geometriesRef.current = arranged;
      setGeometries(arranged);
      flyViewportTo(nextViewport);
      persistLayout();
    },
    [
      bumpNodeOpGen,
      conflicts,
      edges,
      flyViewportTo,
      nodes,
      persistLayout,
      recordNodeDelta,
      stageSize,
    ],
  );

  const handleLensChange = useCallback(
    (nextLens: OpsCanvasLens) => {
      lensRef.current = nextLens;
      lensDirtyVersionRef.current = bumpDeltaVersion();
      setLens(nextLens);
      handleAutoArrange(nextLens);
    },
    [bumpDeltaVersion, handleAutoArrange],
  );

  const openStandardDecisionDrawer = useCallback(
    (nodeId: string) => {
      const entry = projectedById.get(nodeId);
      if (!entry) return;
      const decisionId = entry.node.approvalId ?? null;
      if (decisionId) {
        observedPendingDecisionIdsRef.current.delete(decisionId);
      }
      setSelectedNodeId(nodeId);
      dispatchOverlay({
        target: {
          agent: buildApprovalAgentEntry(
            entry.node,
            entry.title,
            t(m.approvalFallbackRole),
          ),
          decisionId,
          nodeId,
        },
        type: "open_standard_approval",
      });
    },
    [projectedById, t],
  );

  const handleOpenHandoffApproval = useCallback(
    (
      wire: OpsCanvasHandoffWire,
      run: OpsCanvasHandoffRunReceipt,
      nodeId: string,
      fallbackDecisionNodeId?: string,
    ) => {
      if (!run.approvalRequestId) return;
      setSelectedNodeId(nodeId);
      dispatchOverlay({
        session: {
          snapshotRun: run,
          snapshotWire: wire,
          target: {
            approvalRequestId: run.approvalRequestId,
            fallbackDecisionNodeId,
            nodeId,
            operationId: run.operationId,
            wireId: wire.wireId,
          },
        },
        type: "open_handoff_approval",
      });
    },
    [],
  );

  const handleOpenApproval = useCallback(
    (nodeId: string) => {
      const entry = projectedById.get(nodeId);
      if (!entry) return;
      const handoffMatch = findPendingHandoffForNode(handoffWires, entry.node);
      if (handoffMatch?.run.approvalRequestId) {
        const hasStandardDecision =
          Boolean(
            entry.node.approvalId &&
            !entry.node.approvalId.startsWith("hwapr_"),
          ) ||
          (entry.node.blockedBy ?? []).some(
            (id) =>
              id.startsWith("approval:") && !id.startsWith("approval:hwapr_"),
          );
        handleOpenHandoffApproval(
          handoffMatch.wire,
          handoffMatch.run,
          nodeId,
          hasStandardDecision ? nodeId : undefined,
        );
        return;
      }
      openStandardDecisionDrawer(nodeId);
    },
    [
      handleOpenHandoffApproval,
      handoffWires,
      openStandardDecisionDrawer,
      projectedById,
    ],
  );

  const handleFocusNode = useCallback(
    (nodeId: string) => {
      const geom = geometriesRef.current.get(nodeId);
      setSelectedNodeId(nodeId);
      if (geom) {
        flyViewportTo(computeFlightViewport(geom, stageSize, 1));
      }
    },
    [flyViewportTo, stageSize],
  );

  const handleRedLightFlight = useCallback(() => {
    if (needsYouNodes.length === 0) return;
    const index = redLightIndexRef.current % needsYouNodes.length;
    redLightIndexRef.current = index + 1;
    const target = needsYouNodes[index]!;
    const geom = geometriesRef.current.get(target.node.id);
    if (geom) {
      flyViewportTo(computeFlightViewport(geom, stageSize, 1));
    }
    handleOpenApproval(target.node.id);
  }, [flyViewportTo, handleOpenApproval, needsYouNodes, stageSize]);

  const submitQueueAfter = useCallback(
    (waitForNodeId: string, queuedNodeId: string) => {
      if (readOnly || queueAfterInFlightRef.current) return;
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
      queueAfterInFlightRef.current = true;
      reportActionError(null);
      setQueuingPairKey(pairKey);
      createQueueMutation.mutate(
        { queuedNodeId, waitForNodeId },
        {
          onError: (err) => {
            reportActionError(extractOpsCanvasError(err));
          },
          onSettled: () => {
            queueAfterInFlightRef.current = false;
            setQueuingPairKey((prev) => (prev === pairKey ? null : prev));
          },
          onSuccess: (res) => {
            dispatchOverlay({ type: "close_pending_wire" });
            setStatusNotice(
              res?.rule?.status === "dispatched"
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

  const openQueueWireConfirmation = useCallback(
    (fromNodeId: string, toNodeId: string) => {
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
      dispatchOverlay({
        type: "open_pending_wire",
        wire: { queuedNodeId: toNodeId, waitForNodeId: fromNodeId },
      });
    },
    [edges, projectedById, queueRules, reportActionError],
  );

  const handleCompleteWire = useCallback(
    (fromNodeId: string, toNodeId: string) => {
      if (readOnly) return;
      const fromEntry = projectedById.get(fromNodeId);
      const toEntry = projectedById.get(toNodeId);
      const pairKind = classifyWireDropPair(fromEntry?.node, toEntry?.node);

      if (pairKind === "handoff_only" || pairKind === "handoff_or_queue") {
        const source = fromEntry ? nodeToHandoffSource(fromEntry.node) : null;
        const target = toEntry ? nodeToHandoffTarget(toEntry.node) : null;
        if (!source || !target) {
          reportActionError({ code: "OPS_CANVAS_UNSUPPORTED_PAIR" });
          return;
        }
        reportActionError(null);
        dispatchOverlay({
          draft: {
            canAlsoQueueAfter: pairKind === "handoff_or_queue",
            fromNodeId,
            source,
            target,
            toNodeId,
          },
          type: "open_handoff_draft",
        });
        return;
      }

      if (pairKind === "queue_only") {
        dispatchOverlay({ type: "close_handoff_draft" });
        openQueueWireConfirmation(fromNodeId, toNodeId);
        return;
      }

      reportActionError({ code: "OPS_CANVAS_UNSUPPORTED_PAIR" });
    },
    [openQueueWireConfirmation, projectedById, readOnly, reportActionError],
  );

  const handleCreateHandoffWire = useCallback(
    (body: CreateOpsCanvasHandoffWireRequest) => {
      if (readOnly || createHandoffInFlightRef.current) return;
      createHandoffInFlightRef.current = true;
      const requestedTenantId = tenantId;
      const isStillCurrent = () =>
        mountedRef.current && activeTenantRef.current === requestedTenantId;
      dispatchOverlay({ error: null, type: "set_handoff_config_error" });
      createHandoffMutation.mutate(
        { body, tenantId: requestedTenantId },
        {
          onError: (err) => {
            if (!isStillCurrent()) return;
            dispatchOverlay({
              error: extractOpsCanvasError(err),
              type: "set_handoff_config_error",
            });
          },
          onSettled: () => {
            createHandoffInFlightRef.current = false;
          },
          onSuccess: (res) => {
            if (!isStillCurrent()) return;
            if (res?.wire?.wireId) {
              dispatchOverlay({
                type: "open_inspector",
                wireId: res.wire.wireId,
              });
            } else {
              dispatchOverlay({ type: "close_handoff_draft" });
            }
            setStatusNotice(t(m.handoffNoticeCreated));
          },
        },
      );
    },
    [createHandoffMutation, readOnly, t, tenantId],
  );

  const handleToggleHandoffWireEnabled = useCallback(
    (wire: OpsCanvasHandoffWire, nextEnabled: boolean) => {
      if (readOnly || toggleWireInFlightRef.current.has(wire.wireId)) return;
      toggleWireInFlightRef.current.add(wire.wireId);
      const requestedTenantId = tenantId;
      const isStillCurrent = () =>
        mountedRef.current && activeTenantRef.current === requestedTenantId;
      setTogglingWireId(wire.wireId);
      dispatchOverlay({ error: null, type: "set_inspector_error" });
      reportActionError(null);
      updateHandoffMutation.mutate(
        {
          body: { enabled: nextEnabled },
          tenantId: requestedTenantId,
          wireId: wire.wireId,
        },
        {
          onError: (err) => {
            if (!isStillCurrent()) return;
            const parsed = extractOpsCanvasError(err);
            if (inspectingWireId === wire.wireId) {
              dispatchOverlay({ error: parsed, type: "set_inspector_error" });
            } else {
              reportActionError(parsed);
            }
          },
          onSettled: () => {
            toggleWireInFlightRef.current.delete(wire.wireId);
            if (!isStillCurrent()) return;
            setTogglingWireId((prev) => (prev === wire.wireId ? null : prev));
          },
          onSuccess: (res) => {
            if (!isStillCurrent()) return;
            if (!nextEnabled) {
              setStatusNotice(
                t(m.handoffNoticePausedHonest, {
                  cancelled: res?.cancelledPendingCount ?? 0,
                  running: res?.untouchedRunningDownstreamCount ?? 0,
                }),
              );
            } else {
              setStatusNotice(t(m.handoffNoticeUpdated));
            }
          },
        },
      );
    },
    [
      inspectingWireId,
      readOnly,
      reportActionError,
      t,
      tenantId,
      updateHandoffMutation,
    ],
  );

  const handleSaveHandoffWire = useCallback(
    (
      wireId: string,
      patch: UpdateOpsCanvasHandoffWireRequest,
      onSaved?: () => void,
    ) => {
      if (readOnly || saveWireInFlightRef.current.has(wireId)) return;
      saveWireInFlightRef.current.add(wireId);
      const requestedTenantId = tenantId;
      const isStillCurrent = () =>
        mountedRef.current && activeTenantRef.current === requestedTenantId;
      setSavingWireId(wireId);
      dispatchOverlay({ error: null, type: "set_inspector_error" });
      updateHandoffMutation.mutate(
        { body: patch, tenantId: requestedTenantId, wireId },
        {
          onError: (err) => {
            if (!isStillCurrent()) return;
            dispatchOverlay({
              error: extractOpsCanvasError(err),
              type: "set_inspector_error",
            });
          },
          onSettled: () => {
            saveWireInFlightRef.current.delete(wireId);
            if (!isStillCurrent()) return;
            setSavingWireId((prev) => (prev === wireId ? null : prev));
          },
          onSuccess: () => {
            if (!isStillCurrent()) return;
            onSaved?.();
            setStatusNotice(t(m.handoffNoticeUpdated));
          },
        },
      );
    },
    [readOnly, t, tenantId, updateHandoffMutation],
  );

  const handleConfirmCutHandoffWire = useCallback(() => {
    if (readOnly || !cutConfirmWire || cutWireInFlightRef.current) return;
    cutWireInFlightRef.current = true;
    const wire = cutConfirmWire;
    const requestedTenantId = tenantId;
    const isStillCurrent = () =>
      mountedRef.current && activeTenantRef.current === requestedTenantId;
    dispatchOverlay({ error: null, type: "set_cut_confirm_error" });
    deleteHandoffMutation.mutate(
      { tenantId: requestedTenantId, wireId: wire.wireId },
      {
        onError: (err) => {
          if (!isStillCurrent()) return;
          dispatchOverlay({
            error: formatOpsCanvasError(extractOpsCanvasError(err), t, simple),
            type: "set_cut_confirm_error",
          });
        },
        onSettled: () => {
          cutWireInFlightRef.current = false;
        },
        onSuccess: (res) => {
          if (!isStillCurrent()) return;
          dispatchOverlay({ type: "wire_deleted", wireId: wire.wireId });
          setStatusNotice(
            t(m.handoffNoticeCutHonest, {
              cancelled: res?.cancelledPendingCount ?? 0,
              running: res?.untouchedRunningDownstreamCount ?? 0,
            }),
          );
        },
      },
    );
  }, [cutConfirmWire, deleteHandoffMutation, readOnly, simple, t, tenantId]);

  const handleApproveHandoffRun = useCallback(
    (reason?: string) => {
      if (
        readOnly ||
        !handoffApprovalSession ||
        decisionWireInFlightRef.current
      )
        return;
      decisionWireInFlightRef.current = true;
      const { operationId, wireId } = handoffApprovalSession.target;
      const requestedTenantId = tenantId;
      const isStillCurrent = () =>
        mountedRef.current && activeTenantRef.current === requestedTenantId;
      dispatchOverlay({ error: null, type: "set_handoff_approval_error" });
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
            dispatchOverlay({
              error: extractOpsCanvasError(err),
              type: "set_handoff_approval_error",
            });
          },
          onSettled: () => {
            decisionWireInFlightRef.current = false;
          },
          onSuccess: () => {
            if (!isStillCurrent()) return;
            dispatchOverlay({ type: "close_handoff_approval" });
            setStatusNotice(t(m.handoffNoticeApproved));
          },
        },
      );
    },
    [approveHandoffMutation, handoffApprovalSession, readOnly, t, tenantId],
  );

  const handleRejectHandoffRun = useCallback(
    (reason?: string) => {
      if (
        readOnly ||
        !handoffApprovalSession ||
        decisionWireInFlightRef.current
      )
        return;
      decisionWireInFlightRef.current = true;
      const { operationId, wireId } = handoffApprovalSession.target;
      const requestedTenantId = tenantId;
      const isStillCurrent = () =>
        mountedRef.current && activeTenantRef.current === requestedTenantId;
      dispatchOverlay({ error: null, type: "set_handoff_approval_error" });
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
            dispatchOverlay({
              error: extractOpsCanvasError(err),
              type: "set_handoff_approval_error",
            });
          },
          onSettled: () => {
            decisionWireInFlightRef.current = false;
          },
          onSuccess: () => {
            if (!isStillCurrent()) return;
            dispatchOverlay({ type: "close_handoff_approval" });
            setStatusNotice(t(m.handoffNoticeRejected));
          },
        },
      );
    },
    [handoffApprovalSession, readOnly, rejectHandoffMutation, t, tenantId],
  );

  const handleCancelQueueRule = useCallback(
    (ruleId: string) => {
      if (readOnly || cancelQueueInFlightRef.current.has(ruleId)) return;
      cancelQueueInFlightRef.current.add(ruleId);
      reportActionError(null);
      setCancellingRuleId(ruleId);
      cancelQueueMutation.mutate(ruleId, {
        onError: (err) => {
          reportActionError(extractOpsCanvasError(err));
        },
        onSettled: () => {
          cancelQueueInFlightRef.current.delete(ruleId);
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
    if (!runtime || readOnly || exportInFlightRef.current) return;
    exportInFlightRef.current = true;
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
      exportInFlightRef.current = false;
      if (isStillCurrent()) {
        setIsExporting(false);
      }
    }
  }, [readOnly, reportActionError, runtime, t, tenantId]);

  const handleZoomBy = useCallback(
    (deltaMultiplier: number) => {
      flyViewportTo((current) =>
        zoomViewportAroundPoint(
          current,
          current.zoom * deltaMultiplier,
          stageSize.width / 2,
          stageSize.height / 2,
        ),
      );
    },
    [flyViewportTo, stageSize.height, stageSize.width],
  );

  const handleCenterZoom = useCallback(() => {
    flyViewportTo((current) =>
      zoomViewportAroundPoint(
        current,
        1,
        stageSize.width / 2,
        stageSize.height / 2,
      ),
    );
  }, [flyViewportTo, stageSize.height, stageSize.width]);

  const handleFitAll = useCallback(() => {
    flyViewportTo(
      computeFitViewport([...geometriesRef.current.values()], stageSize, 104),
    );
  }, [flyViewportTo, stageSize]);

  // Keyboard shortcuts: +, -, 0, N, arrows, Escape.
  // Never hijacks system modifiers (Cmd/Ctrl/Alt), form fields, or external modals.
  const handleWindowKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (isImeComposition(event) || event.defaultPrevented) return;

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

    if (cutConfirmWire || zoneConfirmAction) return;

    const target = event.target;
    const isEditableTarget =
      target instanceof Element &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        (target instanceof HTMLElement && target.isContentEditable) ||
        Boolean(
          target.closest('input, textarea, select, [contenteditable="true"]'),
        ));

    if (event.key === "Escape") {
      if (zoneCreateOpen) {
        event.preventDefault();
        if (!createZoneMutation.isPending && !createZoneInFlightRef.current) {
          dispatchOverlay({ type: "close_zone_create" });
        }
        return;
      }

      if (isEditableTarget) {
        const insideZoneInspector = Boolean(
          target.closest('[data-testid="ops-canvas-zone-inspector"]'),
        );
        if (!insideZoneInspector) {
          return;
        }
      }

      if (handoffDraft) {
        event.preventDefault();
        dispatchOverlay({ type: "close_handoff_draft" });
      } else if (pendingWire) {
        event.preventDefault();
        dispatchOverlay({ type: "close_pending_wire" });
      } else if (handoffApprovalSession) {
        event.preventDefault();
        dispatchOverlay({ type: "close_handoff_approval" });
      } else if (approvalTarget) {
        event.preventDefault();
        dispatchOverlay({ type: "close_standard_approval" });
      } else if (contextInspectTarget) {
        event.preventDefault();
        dispatchOverlay({ type: "close_context_popover" });
      } else if (inspectingZoneId) {
        event.preventDefault();
        dispatchOverlay({ type: "close_zone_inspector" });
      } else if (inspectingWireId) {
        event.preventDefault();
        dispatchOverlay({ type: "close_inspector" });
      } else if (expandedRoomNodeId) {
        event.preventDefault();
        setExpandedRoomNodeId(null);
      } else if (selectedNodeId) {
        event.preventDefault();
        setSelectedNodeId(null);
      }
      return;
    }

    if (
      event.defaultPrevented ||
      isEditableTarget ||
      (event.target instanceof Element &&
        Boolean(event.target.closest("[data-ops-group-resize]")))
    ) {
      return;
    }

    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (
      approvalTarget ||
      handoffApprovalSession ||
      handoffDraft ||
      inspectingWireId ||
      inspectingZoneId ||
      contextInspectTarget ||
      zoneCreateOpen
    ) {
      return;
    }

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
      handleStageViewportChange(
        clampViewportForUi({
          ...viewportRef.current,
          x: viewportRef.current.x + 64,
        }),
      );
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      handleStageViewportChange(
        clampViewportForUi({
          ...viewportRef.current,
          x: viewportRef.current.x - 64,
        }),
      );
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      handleStageViewportChange(
        clampViewportForUi({
          ...viewportRef.current,
          y: viewportRef.current.y + 64,
        }),
      );
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      handleStageViewportChange(
        clampViewportForUi({
          ...viewportRef.current,
          y: viewportRef.current.y - 64,
        }),
      );
    }
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => handleWindowKeyDown(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleRequestCutWire = useCallback((wire: OpsCanvasHandoffWire) => {
    dispatchOverlay({ type: "open_cut_confirm", wire });
  }, []);

  const handleInspectWire = useCallback((wireId: string) => {
    dispatchOverlay({ type: "open_inspector", wireId });
  }, []);

  const handleInspectZone = useCallback((zoneId: string) => {
    dispatchOverlay({ type: "open_zone_inspector", zoneId });
  }, []);

  const handleRequestPauseZone = useCallback((zone: OpsCanvasProjectZone) => {
    dispatchOverlay({
      confirm: { kind: "pause", zone },
      type: "open_zone_confirm",
    });
  }, []);

  const handleRequestArchiveZone = useCallback((zone: OpsCanvasProjectZone) => {
    dispatchOverlay({
      confirm: { kind: "archive", zone },
      type: "open_zone_confirm",
    });
  }, []);

  const handleRequestDeleteZone = useCallback((zone: OpsCanvasProjectZone) => {
    dispatchOverlay({
      confirm: { kind: "delete", zone },
      type: "open_zone_confirm",
    });
  }, []);

  const stageGroupContextExtension = useMemo<OpsCanvasGroupContextExtension>(
    () => ({
      ...groupContextExtension,
      activeZonesById,
      onInspectZone: handleInspectZone,
      onRequestArchiveZone: handleRequestArchiveZone,
      onRequestPauseZone: handleRequestPauseZone,
      onResumeZone: handleResumeZone,
      pausingZoneId,
      resumingZoneId,
    }),
    [
      activeZonesById,
      groupContextExtension,
      handleInspectZone,
      handleRequestArchiveZone,
      handleRequestPauseZone,
      handleResumeZone,
      pausingZoneId,
      resumingZoneId,
    ],
  );

  const renderBuiltinHandoffOverlay = useCallback(
    (context: OpsCanvasHandoffOverlayRenderContext) => (
      <OpsCanvasHandoffWireLayer
        cardHeight={context.cardHeight}
        cardWidth={context.cardWidth}
        compact={context.compact}
        geometries={context.geometries}
        measuredHeights={context.measuredHeights}
        nodes={nodes}
        onInspectWire={handleInspectWire}
        onOpenHandoffApproval={handleOpenHandoffApproval}
        onRequestCutWire={handleRequestCutWire}
        projectedById={projectedById}
        readOnly={readOnly}
        selectedWireId={inspectingWireId}
        spotlightNodeId={context.spotlightNodeId}
        visibleBounds={context.visibleBounds}
        wires={handoffWires}
      />
    ),
    [
      handleInspectWire,
      handleOpenHandoffApproval,
      handleRequestCutWire,
      handoffWires,
      inspectingWireId,
      nodes,
      projectedById,
      readOnly,
    ],
  );

  const handleSelectNodeStable = useCallback((id: string | null) => {
    setSelectedNodeId(id);
    if (id === null) {
      setExpandedRoomNodeId(null);
    }
  }, []);

  const handleToggleRoomPreviewStable = useCallback((id: string) => {
    setExpandedRoomNodeId((current) => (current === id ? null : id));
  }, []);

  const handleAutoArrangeClick = useCallback(() => {
    handleAutoArrange();
  }, [handleAutoArrange]);

  const handleOpenZoneCreate = useCallback(() => {
    dispatchOverlay({ type: "open_zone_create" });
  }, []);

  const handleExportCanvasClick = useCallback(() => {
    void handleExportCanvas();
  }, [handleExportCanvas]);

  const handleRefreshCanvasClick = useCallback(() => {
    void snapshotQuery.refetch();
  }, [snapshotQuery]);

  const handleZoomInClick = useCallback(() => {
    handleZoomBy(1.15);
  }, [handleZoomBy]);

  const handleZoomOutClick = useCallback(() => {
    handleZoomBy(1 / 1.15);
  }, [handleZoomBy]);

  const inspectingFromNodeId = inspectingWire
    ? resolveWireEndpointNodeId(inspectingWire.source, geometries, nodes)
    : null;
  const inspectingToNodeId = inspectingWire
    ? resolveWireEndpointNodeId(inspectingWire.target, geometries, nodes)
    : null;

  const activeApprovalWire = handoffApprovalSession
    ? (handoffWiresById.get(handoffApprovalSession.target.wireId) ??
      handoffApprovalSession.snapshotWire)
    : null;
  const activeApprovalRun =
    handoffApprovalSession && activeApprovalWire
      ? (activeApprovalWire.pendingRuns.find(
          (run) =>
            run.operationId === handoffApprovalSession.target.operationId,
        ) ?? handoffApprovalSession.snapshotRun)
      : null;
  const activeApprovalFromNodeId = activeApprovalWire
    ? resolveWireEndpointNodeId(activeApprovalWire.source, geometries, nodes)
    : null;
  const activeApprovalToNodeId = activeApprovalWire
    ? resolveWireEndpointNodeId(activeApprovalWire.target, geometries, nodes)
    : null;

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
          className="pointer-events-auto absolute left-1/2 top-[4.5rem] z-30 flex -translate-x-1/2 items-center gap-2 rounded-2xl border border-(--app-status-success-border) bg-app-status-success-surface px-4 py-1.5 text-xs font-medium text-app-status-success-text shadow-lg"
          data-testid="ops-canvas-status-notice"
          role="status"
          style={{
            maxWidth: "min(52rem, calc(100% - 2rem))",
            width: "max-content",
          }}
        >
          <Icon className="shrink-0" icon={CheckmarkCircle02Icon} size={14} />
          <span className="whitespace-normal break-words text-center">
            {statusNotice}
          </span>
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
          activeZonesById={activeZonesById}
          cancellingRuleId={cancellingRuleId}
          conflicts={conflicts}
          geometries={geometries}
          handoffWires={handoffWires}
          isExporting={isExporting}
          mobileOutline={effectiveMobileOutline}
          nodes={nodes}
          onCancelQueueRule={handleCancelQueueRule}
          onDismissError={() => setActionError(null)}
          onExportCanvas={() => void handleExportCanvas()}
          onInspectZone={handleInspectZone}
          onOpenApproval={handleOpenApproval}
          onOpenHandoffApproval={(wire, run, targetNodeId) =>
            handleOpenHandoffApproval(wire, run, targetNodeId)
          }
          onQueueAfter={submitQueueAfter}
          onRequestCutHandoffWire={handleRequestCutWire}
          onRequestPauseZone={handleRequestPauseZone}
          onResumeZone={handleResumeZone}
          onToggleHandoffWireEnabled={handleToggleHandoffWireEnabled}
          pausingZoneId={pausingZoneId}
          projectedById={projectedById}
          queuingPairKey={queuingPairKey}
          readOnly={readOnly}
          resumingZoneId={resumingZoneId}
          simple={simple}
          tenantId={tenantId}
          togglingWireId={togglingWireId}
        />
      ) : (
        <div className="relative hidden min-h-0 flex-1 overflow-hidden md:flex">
          <OpsCanvasStage
            activeZones={activeZones}
            cancellingRuleId={cancellingRuleId}
            edges={edges}
            expandedRoomNodeId={expandedRoomNodeId}
            geometries={geometries}
            groupContextExtension={stageGroupContextExtension}
            groups={groups}
            handoffWireExtension={handoffWireExtension}
            handoffWires={handoffWires}
            onCancelQueueRule={handleCancelQueueRule}
            onCompleteWire={handleCompleteWire}
            onDeleteEmptyGroup={handleDeleteEmptyGroup}
            onDragStateChange={handleDragStateChange}
            onInspectNodeContext={handleInspectNodeContext}
            onKeyboardResizeGroup={handleKeyboardResizeGroup}
            onMoveGroup={handleMoveGroup}
            onMoveGroupEnd={handleMoveGroupEnd}
            onMoveNode={handleMoveNode}
            onMoveNodeEnd={handleMoveNodeEnd}
            onOpenApproval={handleOpenApproval}
            onRenameGroup={handleRenameGroup}
            onResizeGroup={handleResizeGroup}
            onResizeGroupEnd={handleResizeGroupEnd}
            onSelectNode={handleSelectNodeStable}
            onStageSizeChange={setStageSize}
            onToggleRoomPreview={handleToggleRoomPreviewStable}
            onViewportChange={handleStageViewportChange}
            projectedNodes={projectedNodes}
            readOnly={readOnly}
            reducedMotion={reducedMotion}
            renderBuiltinHandoffOverlay={renderBuiltinHandoffOverlay}
            selectedNodeId={selectedNodeId}
            simple={simple}
            tenantId={tenantId}
            viewport={viewport}
            viewportFlightToken={viewportFlightToken}
          />

          <OpsCanvasHud
            isExporting={isExporting}
            isRefreshing={snapshotQuery.isFetching}
            lens={lens}
            needsYouCount={needsYouNodes.length}
            onAutoArrange={handleAutoArrangeClick}
            onCenterZoom={handleCenterZoom}
            onCreateGroup={handleCreateGroup}
            onCreateZone={handleOpenZoneCreate}
            onExportCanvas={handleExportCanvasClick}
            onFitAll={handleFitAll}
            onLensChange={handleLensChange}
            onRedLightFlight={handleRedLightFlight}
            onRefresh={handleRefreshCanvasClick}
            onZoomIn={handleZoomInClick}
            onZoomOut={handleZoomOutClick}
            readOnly={readOnly}
            simple={simple}
            zoom={viewport.zoom}
          />

          <OpsCanvasConflictBar
            actionError={actionError}
            approvalDrawerOpen={Boolean(
              approvalTarget ||
              handoffApprovalSession ||
              inspectingWire ||
              inspectingZone ||
              contextInspectTarget,
            )}
            conflicts={conflicts}
            onCancelPendingWire={() =>
              dispatchOverlay({ type: "close_pending_wire" })
            }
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

          {handoffDraft ? (
            <OpsCanvasHandoffConfigPopover
              draft={handoffDraft}
              key={`${handoffDraft.fromNodeId}->${handoffDraft.toNodeId}`}
              nodes={nodes}
              onCancel={() => dispatchOverlay({ type: "close_handoff_draft" })}
              onClearServerError={() =>
                dispatchOverlay({
                  error: null,
                  type: "set_handoff_config_error",
                })
              }
              onSubmit={handleCreateHandoffWire}
              onSwitchToQueueAfter={(waitForNodeId, queuedNodeId) => {
                dispatchOverlay({ type: "close_handoff_draft" });
                openQueueWireConfirmation(waitForNodeId, queuedNodeId);
              }}
              readOnly={readOnly}
              serverError={handoffConfigError}
              simple={simple}
              sourceTitle={
                projectedById.get(handoffDraft.fromNodeId)?.title ??
                handoffDraft.source.id
              }
              submitting={createHandoffMutation.isPending}
              targetTitle={
                projectedById.get(handoffDraft.toNodeId)?.title ??
                handoffDraft.target.id
              }
              wires={handoffWires}
            />
          ) : null}

          {inspectingWire && !handoffApprovalSession && !approvalTarget ? (
            <OpsCanvasHandoffInspector
              key={inspectingWire.wireId}
              nodes={nodes}
              onClearServerError={() =>
                dispatchOverlay({ error: null, type: "set_inspector_error" })
              }
              onClose={() => dispatchOverlay({ type: "close_inspector" })}
              onOpenApproval={(wire, run, targetNodeId) =>
                handleOpenHandoffApproval(wire, run, targetNodeId)
              }
              onRequestCutWire={handleRequestCutWire}
              onSaveChanges={handleSaveHandoffWire}
              onToggleEnabled={handleToggleHandoffWireEnabled}
              readOnly={readOnly}
              saving={savingWireId === inspectingWire.wireId}
              serverError={inspectorError}
              simple={simple}
              sourceTitle={
                (inspectingFromNodeId
                  ? projectedById.get(inspectingFromNodeId)?.title
                  : null) ?? inspectingWire.source.id
              }
              targetNodeId={
                inspectingToNodeId ??
                `${inspectingWire.target.kind}:${inspectingWire.target.id}`
              }
              targetTitle={
                (inspectingToNodeId
                  ? projectedById.get(inspectingToNodeId)?.title
                  : null) ?? inspectingWire.target.id
              }
              toggling={togglingWireId === inspectingWire.wireId}
              wire={inspectingWire}
              wires={handoffWires}
            />
          ) : null}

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

      {handoffApprovalSession && activeApprovalWire && activeApprovalRun ? (
        <div
          className="absolute right-4 top-16 z-40 w-80 max-w-[calc(100%-2rem)] overflow-y-auto"
          data-testid="ops-canvas-approval-overlay"
          style={{ maxHeight: "calc(100% - 8.5rem)" }}
        >
          <OpsCanvasHandoffApprovalCard
            approving={approveHandoffMutation.isPending}
            hasFallbackDecision={Boolean(
              handoffApprovalSession.target.fallbackDecisionNodeId,
            )}
            key={`${tenantId}:${handoffApprovalSession.target.wireId}:${handoffApprovalSession.target.operationId}`}
            onApprove={handleApproveHandoffRun}
            onClose={() => dispatchOverlay({ type: "close_handoff_approval" })}
            onReject={handleRejectHandoffRun}
            onSwitchToDecision={
              handoffApprovalSession.target.fallbackDecisionNodeId
                ? () =>
                    openStandardDecisionDrawer(
                      handoffApprovalSession.target.fallbackDecisionNodeId!,
                    )
                : undefined
            }
            readOnly={readOnly}
            rejecting={rejectHandoffMutation.isPending}
            run={activeApprovalRun}
            serverError={handoffApprovalError}
            simple={simple}
            sourceTitle={
              (activeApprovalFromNodeId
                ? projectedById.get(activeApprovalFromNodeId)?.title
                : null) ?? activeApprovalWire.source.id
            }
            targetTitle={
              (activeApprovalToNodeId
                ? projectedById.get(activeApprovalToNodeId)?.title
                : null) ?? activeApprovalWire.target.id
            }
            wire={activeApprovalWire}
          />
        </div>
      ) : approvalTarget ? (
        <div
          className="absolute right-4 top-16 z-40 w-80 max-w-[calc(100%-2rem)] overflow-y-auto"
          data-testid="ops-canvas-approval-overlay"
          style={{ maxHeight: "calc(100% - 8.5rem)" }}
        >
          <StudioApprovalDrawer
            agent={approvalTarget.agent}
            key={`${tenantId}:${approvalTarget.decisionId ?? approvalTarget.nodeId}`}
            onClose={() => dispatchOverlay({ type: "close_standard_approval" })}
            onDecisionResolved={(agentName) => {
              dispatchOverlay({ type: "close_standard_approval" });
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

      {zoneCreateOpen ? (
        <OpsCanvasZoneDialog
          onCancel={() => {
            if (createZoneMutation.isPending || createZoneInFlightRef.current) {
              return;
            }
            dispatchOverlay({ type: "close_zone_create" });
          }}
          onClearServerError={() =>
            dispatchOverlay({ error: null, type: "set_zone_create_error" })
          }
          onSubmit={handleCreateZone}
          projectedNodes={projectedNodes}
          readOnly={readOnly}
          serverError={zoneCreateError}
          simple={simple}
          submitting={createZoneMutation.isPending}
          tenantId={tenantId}
        />
      ) : null}

      {inspectingZone &&
      !handoffApprovalSession &&
      !approvalTarget &&
      !contextInspectTarget ? (
        <OpsCanvasZoneInspector
          key={inspectingZone.zoneId}
          memberBusyKey={zoneMemberBusyKey}
          onAddMember={handleAddZoneMember}
          onClearServerError={() =>
            dispatchOverlay({ error: null, type: "set_zone_inspector_error" })
          }
          onClose={() => dispatchOverlay({ type: "close_zone_inspector" })}
          onInspectMemberContext={(member, title) =>
            dispatchOverlay({
              target: { id: member.id, kind: member.kind, title },
              type: "open_context_popover",
            })
          }
          onRemoveMember={handleRemoveZoneMember}
          onRequestArchiveZone={handleRequestArchiveZone}
          onRequestDeleteZone={handleRequestDeleteZone}
          onRequestPauseZone={handleRequestPauseZone}
          onResumeZone={handleResumeZone}
          onSaveZone={handleSaveZone}
          pausing={pausingZoneId === inspectingZone.zoneId}
          projectedNodes={projectedNodes}
          readOnly={readOnly}
          resuming={resumingZoneId === inspectingZone.zoneId}
          saving={savingZoneId === inspectingZone.zoneId}
          serverError={zoneInspectorError}
          simple={simple}
          tenantId={tenantId}
          zone={inspectingZone}
        />
      ) : null}

      {contextInspectTarget && !handoffApprovalSession && !approvalTarget ? (
        <OpsCanvasZoneContextPopover
          key={`${tenantId}:${contextInspectTarget.kind}:${contextInspectTarget.id}`}
          onClose={() => dispatchOverlay({ type: "close_context_popover" })}
          onOpenZoneSettings={handleInspectZone}
          simple={simple}
          target={contextInspectTarget}
          tenantId={tenantId}
        />
      ) : null}

      {cutConfirmWire ? (
        <ConfirmDialog
          confirmLabel={t(m.handoffCutConfirmAction)}
          confirmTone="danger"
          description={t(m.handoffCutConfirmDescription)}
          error={cutConfirmError}
          onCancel={() => dispatchOverlay({ type: "close_cut_confirm" })}
          onConfirm={handleConfirmCutHandoffWire}
          pending={deleteHandoffMutation.isPending}
          title={t(m.handoffCutConfirmTitle)}
          voiceRisk="never"
        />
      ) : null}

      {zoneConfirmAction ? (
        <ConfirmDialog
          confirmLabel={t(
            zoneConfirmAction.kind === "pause"
              ? m.zonePauseConfirmAction
              : zoneConfirmAction.kind === "archive"
                ? m.zoneArchiveConfirmAction
                : m.zoneDeleteConfirmAction,
          )}
          confirmTone="danger"
          description={t(
            zoneConfirmAction.kind === "pause"
              ? m.zonePauseConfirmDescription
              : zoneConfirmAction.kind === "archive"
                ? m.zoneArchiveConfirmDescription
                : m.zoneDeleteConfirmDescription,
          )}
          error={zoneConfirmError}
          onCancel={() => dispatchOverlay({ type: "close_zone_confirm" })}
          onConfirm={handleConfirmZoneAction}
          pending={
            pauseZoneMutation.isPending ||
            archiveZoneMutation.isPending ||
            deleteZoneMutation.isPending
          }
          title={t(
            zoneConfirmAction.kind === "pause"
              ? m.zonePauseConfirmTitle
              : zoneConfirmAction.kind === "archive"
                ? m.zoneArchiveConfirmTitle
                : m.zoneDeleteConfirmTitle,
          )}
          voiceRisk="never"
        />
      ) : null}
    </section>
  );
}
