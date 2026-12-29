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
  useSyncExternalStore,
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
  areGroupGeometriesEqual,
  areNodeGeometriesEqual,
  computeAutoLayout,
  detectLocalCycle,
  isCompletableNodeKind,
  isNodeNeedingAttention,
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
} from "./ops-canvas-queries";
import {
  OpsCanvasStage,
  type OpsCanvasHandoffOverlayRenderContext,
} from "./ops-canvas-stage";
import {
  type StagedOrdinaryGroupOp,
  getOpsCanvasTenantSyncStore,
  normalizeOpsCanvasSnapshot,
  sameViewport,
} from "./ops-canvas-sync-store";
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
} from "./ops-canvas-zone-model";
import {
  opsCanvasMobileOutlineQueryKey,
  opsCanvasMountedContextPrefixQueryKey,
  opsCanvasZonesPrefixQueryKey,
  useArchiveOpsCanvasZone,
  useCreateOpsCanvasZone,
  useDeleteOpsCanvasZone,
  useOpsCanvasMobileOutline,
  usePauseOpsCanvasZone,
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
  const syncStore = useMemo(
    () => getOpsCanvasTenantSyncStore(queryClient, tenantId),
    [queryClient, tenantId],
  );
  const syncVersion = useSyncExternalStore(
    useCallback((cb) => syncStore.subscribe(cb), [syncStore]),
    useCallback(() => syncStore.getVersion(), [syncStore]),
    useCallback(() => syncStore.getVersion(), [syncStore]),
  );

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
  const stageViewportFlushRef = useRef<
    | ((options?: {
        readonly wheelOnly?: boolean;
        readonly cancelFlightSilently?: boolean;
      }) => OpsCanvasViewport | null)
    | null
  >(null);
  const mountedRef = useRef(true);
  const activeTenantRef = useRef(tenantId);
  const isDraggingRef = useRef(false);
  const pendingRemoteSyncRef = useRef(false);
  const lastSyncedSnapshotRef = useRef<OpsCanvasSnapshotResponse | null>(null);
  const lastSyncedVersionRef = useRef<number>(-1);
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
  const observedPendingDecisionIdsRef = useRef(new Set<string>());
  const stageSizeRef = useRef(stageSize);
  const geometriesRef = useRef(geometries);
  const groupsRef = useRef(groups);
  const viewportRef = useRef(viewport);
  const lensRef = useRef(lens);

  // P2-03: Only mark viewport dirty in the QueryClient-scoped store when
  // viewport genuinely changes (stationary clicks never mark viewport dirty).
  const handleStageViewportChange = useCallback(
    (nextViewport: OpsCanvasViewport) => {
      const prev = viewportRef.current;
      if (sameViewport(prev, nextViewport)) {
        return;
      }
      syncStore.recordViewport(nextViewport, prev);
      viewportRef.current = nextViewport;
      setViewport(nextViewport);
    },
    [syncStore],
  );

  // P2-04, R4-17 & F13: Synchronously flush any pending stage wheel debounce /
  // flight before HUD actions build or persist layout payloads.
  const flushStageViewport = useCallback(
    (options?: {
      readonly wheelOnly?: boolean;
      readonly cancelFlightSilently?: boolean;
    }): OpsCanvasViewport => {
      const flushed = stageViewportFlushRef.current?.(options);
      if (flushed && !sameViewport(viewportRef.current, flushed)) {
        syncStore.recordViewport(flushed, viewportRef.current);
        viewportRef.current = flushed;
        setViewport(flushed);
        return flushed;
      }
      return viewportRef.current;
    },
    [syncStore],
  );

  const flyViewportTo = useCallback(
    (
      next:
        | OpsCanvasViewport
        | ((current: OpsCanvasViewport) => OpsCanvasViewport),
    ) => {
      // R4-17 & F13: Cancel any superseded in-flight camera glide silently
      // (without committing its un-progressed start coordinates!), and flush
      // pending wheel debounces only when computing a relative updater zoom.
      const current = flushStageViewport({
        cancelFlightSilently: true,
        wheelOnly: typeof next === "function",
      });
      const resolved = typeof next === "function" ? next(current) : next;
      syncStore.recordViewport(resolved, current);
      viewportRef.current = resolved;
      setViewport(resolved);
      setViewportFlightToken((token) => token + 1);
    },
    [flushStageViewport, syncStore],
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

  // R23 [F8]: Register an active tenant-scoped error consumer so conflicts
  // latched across unmount/remount or in-flight PUT settlement ALWAYS route
  // to the mounted replacement view instead of an unmounted view's callback.
  useEffect(() => {
    if (readOnly) return undefined;
    const requestedTenantId = tenantId;
    return syncStore.registerErrorConsumer((err) => {
      if (
        !mountedRef.current ||
        activeTenantRef.current !== requestedTenantId
      ) {
        return false;
      }
      reportActionError(err);
      return true;
    });
  }, [readOnly, reportActionError, syncStore, tenantId]);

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
    () => (snapshot ? syncStore.getEffectiveZones(snapshot) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- syncVersion notifies on in-flight zone intent changes
    [snapshot, syncStore, syncVersion],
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
      if (cached) return normalizeOpsCanvasSnapshot(cached);
    }
    return snapshot ? normalizeOpsCanvasSnapshot(snapshot) : undefined;
  }, [queryClient, readOnly, snapshot, tenantId]);

  // P1-01: Live rebased zone frames derived directly from the freshest snapshot +
  // syncStore deltas so mid-drag SSE zone expansions immediately update drop preview.
  const liveZoneFrames = useMemo(() => {
    if (!snapshot) return groups;
    const projected = syncStore.projectLayout(snapshot, {
      fallbackLens: lens,
      fallbackViewport: viewport,
      forceInit: false,
      includeSpeculative: true,
      stageSize,
    });
    return projected.reconciledGroups;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- syncVersion re-projects on store updates
  }, [groups, lens, snapshot, stageSize, syncStore, syncVersion, viewport]);

  const applyRemoteSnapshotLayout = useCallback(
    (forceInit: boolean, overrideSnapshot?: OpsCanvasSnapshotResponse) => {
      const targetSnapshot = overrideSnapshot ?? getLatestSnapshot();
      if (!targetSnapshot) return;
      // R7-04: Never feed local drag projection calls into remote-snapshot
      // reconciliation (QueryCache & queryFn already observe authoritative
      // snapshots); only seed baselines once if mounted against pre-cached data.
      syncStore.hydrateIfUnseeded(targetSnapshot);
      const projected = syncStore.projectLayout(targetSnapshot, {
        fallbackLens: lensRef.current,
        fallbackViewport: viewportRef.current,
        forceInit,
        includeSpeculative: true,
        stageSize: stageSizeRef.current,
      });
      lastSyncedSnapshotRef.current = targetSnapshot;
      lastSyncedVersionRef.current = syncStore.getVersion();

      if (
        forceInit ||
        !areNodeGeometriesEqual(geometriesRef.current, projected.merged)
      ) {
        geometriesRef.current = projected.merged;
        setGeometries(projected.merged);
      }
      if (
        forceInit ||
        !areGroupGeometriesEqual(groupsRef.current, projected.reconciledGroups)
      ) {
        groupsRef.current = projected.reconciledGroups;
        setGroups(projected.reconciledGroups);
      }
      if (
        forceInit ||
        !sameViewport(viewportRef.current, projected.effectiveViewport)
      ) {
        viewportRef.current = projected.effectiveViewport;
        setViewport(projected.effectiveViewport);
      }
      if (forceInit || lensRef.current !== projected.effectiveLens) {
        lensRef.current = projected.effectiveLens;
        setLens(projected.effectiveLens);
      }
    },
    [getLatestSnapshot, syncStore],
  );

  useEffect(() => {
    if (!snapshot) return;
    if (
      snapshot === lastSyncedSnapshotRef.current &&
      syncVersion === lastSyncedVersionRef.current
    ) {
      return;
    }
    if (isDraggingRef.current) {
      pendingRemoteSyncRef.current = true;
      return;
    }
    const firstInit = !initializedLayoutRef.current;
    initializedLayoutRef.current = true;
    applyRemoteSnapshotLayout(firstInit);
    // R4-06, R6-03 & R8-05: On warm remount onto a failed-resync-guarded store,
    // kick one authoritative recovery GET immediately; otherwise resume any
    // queued PUT paused during eviction when the queue is not busy.
    if (!readOnly && !syncStore.isQueueBusy()) {
      const requestedTenantId = tenantId;
      const putContext = {
        client: runtime.client,
        fallbackLens: lensRef.current,
        fallbackViewport: viewportRef.current,
        onError: (err: OpsCanvasActionError) => {
          if (
            mountedRef.current &&
            activeTenantRef.current === requestedTenantId
          ) {
            reportActionError(err);
            return true;
          }
          return false;
        },
        queryClient,
        stageSize: stageSizeRef.current,
      };
      if (firstInit && syncStore.isBlockedByResyncFailure()) {
        syncStore.recoverBlockedResyncOnMount(putContext);
      } else if (syncStore.hasPendingPut()) {
        syncStore.resumePendingPutIfNeeded(putContext);
      }
    }
  }, [
    applyRemoteSnapshotLayout,
    queryClient,
    readOnly,
    reportActionError,
    runtime.client,
    snapshot,
    syncStore,
    syncVersion,
    tenantId,
  ]);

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

  const persistLayout = useCallback(() => {
    if (readOnly) return;
    const requestedTenantId = tenantId;
    const liveVp = flushStageViewport();
    syncStore.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: lensRef.current,
      fallbackViewport: liveVp,
      onError: (err) => {
        if (
          mountedRef.current &&
          activeTenantRef.current === requestedTenantId
        ) {
          reportActionError(err);
          return true;
        }
        return false;
      },
      queryClient,
      stageSize: stageSizeRef.current,
    });
  }, [
    flushStageViewport,
    queryClient,
    readOnly,
    reportActionError,
    runtime.client,
    syncStore,
    tenantId,
  ]);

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
      syncStore.bumpNodeGen(nodeId);
      const prev = geometriesRef.current.get(nodeId);
      if (!prev || (prev.x === x && prev.y === y)) return;
      const next = new Map(geometriesRef.current);
      next.set(nodeId, { ...prev, x, y });
      geometriesRef.current = next;
      setGeometries(next);
    },
    [syncStore],
  );

  const handleMoveNodeEnd = useCallback(
    (
      nodeId: string,
      _previousGeometry?: { readonly x: number; readonly y: number },
      renderedCardMetrics?: {
        readonly width: number;
        readonly height: number;
      },
    ) => {
      const opGen = syncStore.bumpNodeGen(nodeId);
      const liveVp = flushStageViewport();
      const latestSnapshot = getLatestSnapshot();
      const latestProjected = latestSnapshot
        ? syncStore.projectLayout(latestSnapshot, {
            fallbackLens: lensRef.current,
            fallbackViewport: liveVp,
            forceInit: false,
            includeSpeculative: true,
            stageSize: stageSizeRef.current,
          })
        : null;

      // F03: If SSE deleted this node while dragging, abort without resurrecting it.
      if (latestProjected && !latestProjected.liveNodeIds.has(nodeId)) {
        pendingRemoteSyncRef.current = false;
        applyRemoteSnapshotLayout(false, latestSnapshot);
        return null;
      }

      const dropped = geometriesRef.current.get(nodeId);
      const latestGroups =
        latestProjected?.reconciledGroups ?? groupsRef.current;
      const effectiveZones = latestSnapshot
        ? syncStore.getEffectiveZones(latestSnapshot)
        : activeZones;
      const liveZonesById = new Map<string, OpsCanvasProjectZone>();
      for (const zone of effectiveZones) {
        liveZonesById.set(zone.zoneId, zone);
      }

      const compactFallback = isCompactZoom(liveVp.zoom);
      const cardW =
        renderedCardMetrics?.width ??
        (compactFallback ? OPS_CANVAS_COMPACT_WIDTH : OPS_CANVAS_DETAIL_WIDTH);
      const cardH =
        renderedCardMetrics?.height ??
        (compactFallback
          ? OPS_CANVAS_COMPACT_HEIGHT
          : OPS_CANVAS_DETAIL_HEIGHT);

      // R4-09 & F10: Compute dependent ordinary-group membership ops strictly
      // against CONFIRMED ordinary-group state (`includeSpeculative: false`) so
      // repeated drops inside an overlapping Zone + ordinary group while POST
      // is held NEVER diff against optimistic membership and discard the staged add!
      const confirmedProjected = latestSnapshot
        ? syncStore.projectLayout(latestSnapshot, {
            fallbackLens: lensRef.current,
            fallbackViewport: liveVp,
            forceInit: false,
            includeSpeculative: false,
            stageSize: stageSizeRef.current,
          })
        : null;
      const confirmedGroups =
        confirmedProjected?.reconciledGroups ?? latestGroups;
      const ordinaryGroupOps: StagedOrdinaryGroupOp[] = [];
      if (dropped && confirmedGroups.length > 0) {
        const centerX = dropped.x + cardW / 2;
        const centerY = dropped.y + cardH / 2;
        for (const group of confirmedGroups) {
          if (liveZonesById.has(group.id) || isProjectZoneGroupId(group.id)) {
            continue;
          }
          const members = new Set(safeStringArray(group.nodeIds));
          const inside = isPointInsideGroup(centerX, centerY, group);
          if (inside && !members.has(nodeId)) {
            ordinaryGroupOps.push({
              action: "add",
              groupId: group.id,
              nodeId,
            });
          } else if (!inside && members.has(nodeId)) {
            ordinaryGroupOps.push({
              action: "remove",
              groupId: group.id,
              nodeId,
            });
          }
        }
      }

      const draggedNode =
        latestProjected?.targetNodes.find((item) => item.id === nodeId) ??
        projectedById.get(nodeId)?.node;
      const memberRef = nodeToZoneMember(draggedNode);
      const requestedTenantId = tenantId;
      const makeScopedErrorHandler = () => (err: OpsCanvasActionError) => {
        if (
          mountedRef.current &&
          activeTenantRef.current === requestedTenantId
        ) {
          reportActionError(err);
          return true;
        }
        return false;
      };

      if (dropped && draggedNode && memberRef && effectiveZones.length > 0) {
        const diff = computeNodeZoneMembershipDiff(
          draggedNode,
          { x: dropped.x + cardW / 2, y: dropped.y + cardH / 2 },
          effectiveZones,
          latestGroups,
        );
        if (
          !readOnly &&
          (diff.enteredZoneIds.length > 0 || diff.leftZoneIds.length > 0)
        ) {
          reportActionError(null);
          pendingRemoteSyncRef.current = false;
          // R4-07/08/09/12/16: Delegate enter, leave-only, and cross-zone drops
          // to the unified per-member serializer with atomic position + ordinary-group staging!
          syncStore.runZoneMembershipDrop({
            client: runtime.client,
            droppedPos: { x: dropped.x, y: dropped.y },
            enteredZoneIds: diff.enteredZoneIds,
            fallbackLens: lensRef.current,
            fallbackViewport: liveVp,
            leftZoneIds: diff.leftZoneIds,
            member: memberRef,
            nodeGen: opGen,
            nodeId,
            onError: makeScopedErrorHandler(),
            onInvalidate: () => {
              void Promise.all([
                queryClient.invalidateQueries({
                  exact: true,
                  queryKey: opsCanvasSnapshotQueryKey(requestedTenantId),
                }),
                queryClient.invalidateQueries({
                  exact: true,
                  queryKey: opsCanvasMobileOutlineQueryKey(requestedTenantId),
                }),
                queryClient.invalidateQueries({
                  queryKey: opsCanvasZonesPrefixQueryKey(requestedTenantId),
                }),
                queryClient.invalidateQueries({
                  queryKey:
                    opsCanvasMountedContextPrefixQueryKey(requestedTenantId),
                }),
              ]);
            },
            onNotice: ({ mounted, revoked }) => {
              if (
                !mountedRef.current ||
                activeTenantRef.current !== requestedTenantId
              ) {
                return;
              }
              if (mounted > 0) {
                setStatusNotice(
                  t(m.zoneNoticeMemberMounted, { count: mounted }),
                );
              } else if (revoked > 0) {
                setStatusNotice(
                  t(m.zoneNoticeMemberRevoked, { count: revoked }),
                );
              }
            },
            ordinaryGroupOps,
            queryClient,
            stageSize: stageSizeRef.current,
          });
          applyRemoteSnapshotLayout(false, latestSnapshot);
          return geometriesRef.current.get(nodeId) ?? null;
        }
      }

      // R4-08: If this node still has an unresolved zone membership transition
      // in flight (e.g. dragged again inside Alpha while POST Alpha is pending),
      // keep the new position & ordinary-group edits strictly speculative so
      // unconfirmed coordinates are NEVER written to a layout PUT before confirmation!
      if (
        !readOnly &&
        dropped &&
        syncStore.hasActiveMembershipTransitionForNode(nodeId, memberRef)
      ) {
        syncStore.updateSpeculativePlacement(nodeId, {
          fallbackLens: lensRef.current,
          fallbackViewport: liveVp,
          member: memberRef,
          nodeGen: opGen,
          onError: makeScopedErrorHandler(),
          ordinaryGroupOps,
          stageSize: stageSizeRef.current,
          x: dropped.x,
          y: dropped.y,
        });
        pendingRemoteSyncRef.current = false;
        applyRemoteSnapshotLayout(false, latestSnapshot);
        return geometriesRef.current.get(nodeId) ?? null;
      }

      for (const op of ordinaryGroupOps) {
        syncStore.recordOrdinaryGroupMemberChange(
          op.groupId,
          op.nodeId,
          op.action,
        );
      }
      if (dropped) {
        syncStore.recordNodePos(nodeId, dropped.x, dropped.y);
      }
      pendingRemoteSyncRef.current = false;
      applyRemoteSnapshotLayout(false, latestSnapshot);
      persistLayout();
      return geometriesRef.current.get(nodeId) ?? null;
    },
    [
      activeZones,
      applyRemoteSnapshotLayout,
      flushStageViewport,
      getLatestSnapshot,
      persistLayout,
      projectedById,
      queryClient,
      readOnly,
      reportActionError,
      runtime.client,
      syncStore,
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
          syncStore.bumpNodeGen(memberId);
          const existing = nextGeoms.get(memberId);
          if (existing) {
            nextGeoms.set(memberId, { ...existing, x: pos.x, y: pos.y });
          }
        }
        geometriesRef.current = nextGeoms;
        setGeometries(nextGeoms);
      }
    },
    [syncStore],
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
    ): ReadonlyMap<
      string,
      { readonly x: number; readonly y: number }
    > | null => {
      const liveVp = flushStageViewport();
      const latestSnapshot = getLatestSnapshot();
      const liveMemberIds = latestSnapshot
        ? syncStore.resolveLiveGroupMemberIds(
            latestSnapshot,
            groupId,
            stageSizeRef.current,
            liveVp,
            lensRef.current,
          )
        : null;

      // F03 / P2-01: Abort cleanly if SSE deleted the group/zone while dragging
      // and return `null` so Stage synchronously restores pre-drag DOM transforms.
      if (latestSnapshot && liveMemberIds === null) {
        pendingRemoteSyncRef.current = false;
        applyRemoteSnapshotLayout(false, latestSnapshot);
        return null;
      }

      const localGroup = groupsRef.current.find((g) => g.id === groupId);
      const targetX = committedMove?.x ?? localGroup?.x;
      const targetY = committedMove?.y ?? localGroup?.y;

      if (targetX !== undefined && targetY !== undefined) {
        syncStore.recordGroupPos(groupId, targetX, targetY);
      }

      // F03 / P1-03 / R4-08 / F08: Apply member offsets ONLY to confirmed live
      // members; keep any member with an unresolved zone membership transition
      // strictly speculative (never writing unconfirmed positions or speculative
      // zone memberships to persisted layout PUTs!).
      if (committedMove) {
        const latestNodeById = new Map<string, OpsCanvasNode>();
        for (const item of latestSnapshot?.nodes ?? []) {
          latestNodeById.set(item.id, item);
        }
        for (const [memberId, pos] of committedMove.memberPositions.entries()) {
          const memberNode =
            latestNodeById.get(memberId) ?? projectedById.get(memberId)?.node;
          const memberRef = nodeToZoneMember(memberNode);
          if (
            syncStore.hasActiveMembershipTransitionForNode(memberId, memberRef)
          ) {
            const nextGen = syncStore.bumpNodeGen(memberId);
            syncStore.updateSpeculativePlacement(memberId, {
              fallbackLens: lensRef.current,
              fallbackViewport: liveVp,
              member: memberRef,
              nodeGen: nextGen,
              stageSize: stageSizeRef.current,
              x: pos.x,
              y: pos.y,
            });
            continue;
          }
          if (liveMemberIds && !liveMemberIds.has(memberId)) {
            continue;
          }
          syncStore.bumpNodeGen(memberId);
          syncStore.recordNodePos(memberId, pos.x, pos.y);
        }
      }

      pendingRemoteSyncRef.current = false;
      applyRemoteSnapshotLayout(false, latestSnapshot);
      persistLayout();
      // P2-01: Return authoritative final member positions so Stage resets any
      // SSE-rejected member's imperative DOM transform synchronously.
      return geometriesRef.current;
    },
    [
      applyRemoteSnapshotLayout,
      flushStageViewport,
      getLatestSnapshot,
      persistLayout,
      projectedById,
      syncStore,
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
      const liveVp = flushStageViewport();
      const latestSnapshot = getLatestSnapshot();
      const liveMemberIds = latestSnapshot
        ? syncStore.resolveLiveGroupMemberIds(
            latestSnapshot,
            groupId,
            stageSizeRef.current,
            liveVp,
            lensRef.current,
          )
        : null;

      // F03: Abort cleanly if SSE deleted the group/zone while resizing.
      if (latestSnapshot && liveMemberIds === null) {
        pendingRemoteSyncRef.current = false;
        applyRemoteSnapshotLayout(false, latestSnapshot);
        return;
      }

      const localGroup = groupsRef.current.find((g) => g.id === groupId);
      const targetW = committedSize?.width ?? localGroup?.width;
      const targetH = committedSize?.height ?? localGroup?.height;
      if (targetW !== undefined && targetH !== undefined) {
        syncStore.recordGroupSize(groupId, targetW, targetH);
      }

      pendingRemoteSyncRef.current = false;
      applyRemoteSnapshotLayout(false, latestSnapshot);
      persistLayout();
    },
    [
      applyRemoteSnapshotLayout,
      flushStageViewport,
      getLatestSnapshot,
      persistLayout,
      syncStore,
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
    // P2-04: Flush any pending wheel debounce so New Group centers & persists live zoom
    const liveVp = flushStageViewport();
    const index = groupsRef.current.length + 1;
    groupSeqRef.current += 1;
    const cascadeOffset = ((index - 1) % 6) * 28;
    const worldCenterX = clampCoordinate(
      Math.round(
        (stageSize.width / 2 - liveVp.x) / liveVp.zoom - 220 + cascadeOffset,
      ),
    );
    const worldCenterY = clampCoordinate(
      Math.round(
        (stageSize.height / 2 - liveVp.y) / liveVp.zoom - 140 + cascadeOffset,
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
    syncStore.recordGroupCreate(newGroup);
    const nextGroups = [...groupsRef.current, newGroup];
    groupsRef.current = nextGroups;
    setGroups(nextGroups);
    persistLayout();
  }, [
    flushStageViewport,
    persistLayout,
    readOnly,
    stageSize.height,
    stageSize.width,
    syncStore,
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
      // R4-12: Route Inspector add-member through the exact same QueryClient-scoped
      // per-member desired-state serializer used by canvas drag transitions.
      void syncStore
        .enqueueInspectorZoneMemberMutation({
          client: runtime.client,
          desired: "present",
          member,
          onInvalidate: () => {
            void Promise.all([
              queryClient.invalidateQueries({
                exact: true,
                queryKey: opsCanvasSnapshotQueryKey(requestedTenantId),
              }),
              queryClient.invalidateQueries({
                exact: true,
                queryKey: opsCanvasMobileOutlineQueryKey(requestedTenantId),
              }),
              queryClient.invalidateQueries({
                queryKey: opsCanvasZonesPrefixQueryKey(requestedTenantId),
              }),
              queryClient.invalidateQueries({
                queryKey:
                  opsCanvasMountedContextPrefixQueryKey(requestedTenantId),
              }),
            ]);
          },
          queryClient,
          zoneId,
        })
        .then((res) => {
          if (!isStillCurrent()) return;
          setStatusNotice(
            t(m.zoneNoticeMemberMounted, {
              count: res.mounted,
            }),
          );
        })
        .catch((err: unknown) => {
          if (!isStillCurrent()) return;
          dispatchOverlay({
            error: extractOpsCanvasError(err),
            type: "set_zone_inspector_error",
          });
        })
        .finally(() => {
          zoneMemberInFlightRef.current.delete(lockKey);
          if (!isStillCurrent()) return;
          setZoneMemberBusyKey((prev) => (prev === lockKey ? null : prev));
        });
    },
    [queryClient, readOnly, runtime.client, syncStore, t, tenantId],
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
      // R4-12: Route Inspector remove-member through the unified per-member serializer.
      void syncStore
        .enqueueInspectorZoneMemberMutation({
          client: runtime.client,
          desired: "absent",
          member,
          onInvalidate: () => {
            void Promise.all([
              queryClient.invalidateQueries({
                exact: true,
                queryKey: opsCanvasSnapshotQueryKey(requestedTenantId),
              }),
              queryClient.invalidateQueries({
                exact: true,
                queryKey: opsCanvasMobileOutlineQueryKey(requestedTenantId),
              }),
              queryClient.invalidateQueries({
                queryKey: opsCanvasZonesPrefixQueryKey(requestedTenantId),
              }),
              queryClient.invalidateQueries({
                queryKey:
                  opsCanvasMountedContextPrefixQueryKey(requestedTenantId),
              }),
            ]);
          },
          queryClient,
          zoneId,
        })
        .then((res) => {
          if (!isStillCurrent()) return;
          setStatusNotice(
            t(m.zoneNoticeMemberRevoked, {
              count: res.revoked,
            }),
          );
        })
        .catch((err: unknown) => {
          if (!isStillCurrent()) return;
          dispatchOverlay({
            error: extractOpsCanvasError(err),
            type: "set_zone_inspector_error",
          });
        })
        .finally(() => {
          zoneMemberInFlightRef.current.delete(lockKey);
          if (!isStillCurrent()) return;
          setZoneMemberBusyKey((prev) => (prev === lockKey ? null : prev));
        });
    },
    [queryClient, readOnly, runtime.client, syncStore, t, tenantId],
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
      syncStore.recordGroupLabel(groupId, nextLabel);
      const nextGroups = groupsRef.current.map((group) =>
        group.id === groupId ? { ...group, label: nextLabel } : group,
      );
      groupsRef.current = nextGroups;
      setGroups(nextGroups);
      persistLayout();
    },
    [activeZonesById, handleSaveZone, persistLayout, readOnly, syncStore],
  );

  const handleDeleteEmptyGroup = useCallback(
    (groupId: string) => {
      if (readOnly) return;
      const target = groupsRef.current.find((group) => group.id === groupId);
      if (!target || safeStringArray(target.nodeIds).length > 0) return;
      syncStore.recordGroupDelete(groupId);
      const nextGroups = groupsRef.current.filter(
        (group) => group.id !== groupId,
      );
      groupsRef.current = nextGroups;
      setGroups(nextGroups);
      persistLayout();
    },
    [persistLayout, readOnly, syncStore],
  );

  const handleAutoArrange = useCallback(
    (nextLens: OpsCanvasLens = lensRef.current) => {
      // R4-17 & F13: Silently cancel any active camera flight or wheel debounce
      // BEFORE computing and installing the fit viewport so persistLayout()
      // saves the computed fit target directly without restoring old flight state.
      flushStageViewport({ cancelFlightSilently: true });
      const arranged = computeAutoLayout(nodes, edges, conflicts, nextLens);
      const nextViewport = computeFitViewport(
        [...arranged.values()],
        stageSize,
        104,
      );
      for (const [id, geom] of arranged.entries()) {
        syncStore.bumpNodeGen(id);
        syncStore.recordNodePos(id, geom.x, geom.y);
      }
      geometriesRef.current = arranged;
      setGeometries(arranged);
      flyViewportTo(nextViewport);
      persistLayout();
    },
    [
      conflicts,
      edges,
      flushStageViewport,
      flyViewportTo,
      nodes,
      persistLayout,
      stageSize,
      syncStore,
    ],
  );

  const handleLensChange = useCallback(
    (nextLens: OpsCanvasLens) => {
      syncStore.recordLens(nextLens, lensRef.current);
      lensRef.current = nextLens;
      setLens(nextLens);
      handleAutoArrange(nextLens);
    },
    [handleAutoArrange, syncStore],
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
        groups={context.groups}
        measuredHeights={context.measuredHeights}
        nodes={nodes}
        onInspectWire={handleInspectWire}
        onOpenHandoffApproval={handleOpenHandoffApproval}
        onRequestCutWire={handleRequestCutWire}
        projectedById={projectedById}
        readOnly={readOnly}
        selectedWireId={inspectingWireId}
        spotlightNodeId={context.spotlightNodeId}
        stageBounds={context.stageBounds}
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
          className="pointer-events-auto absolute left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-2xl border border-(--app-status-success-border) bg-app-status-success-surface px-4 py-1.5 text-xs font-medium text-app-status-success-text shadow-lg"
          data-testid="ops-canvas-status-notice"
          role="status"
          style={{
            maxWidth: "min(52rem, calc(100% - 2rem))",
            top: "4.5rem",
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
            liveZoneFrames={liveZoneFrames}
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
            viewportFlushRef={stageViewportFlushRef}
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
