import { useEffect, useState } from "react";

import type { LiveStudioAgentEntry } from "@/features/live-studio/types";
import { isImeComposition } from "@/lib/ime";

import type {
  OpsCanvasActionError,
  OpsCanvasHandoffApprovalTarget,
  OpsCanvasHandoffDraft,
  OpsCanvasHandoffRunReceipt,
  OpsCanvasHandoffWire,
  OpsCanvasNode,
  OpsCanvasPendingWire,
  OpsCanvasProjectZone,
  OpsCanvasViewport,
} from "./ops-canvas-types";
import type { OpsCanvasZoneContextTarget } from "./ops-canvas-zone-context-popover";

export interface ApprovalDrawerTarget {
  readonly nodeId: string;
  readonly decisionId: string | null;
  readonly agent: LiveStudioAgentEntry;
}

export interface HandoffApprovalSession {
  readonly target: OpsCanvasHandoffApprovalTarget;
  readonly snapshotWire: OpsCanvasHandoffWire;
  readonly snapshotRun: OpsCanvasHandoffRunReceipt;
}

export interface ZoneConfirmAction {
  readonly kind: "pause" | "archive" | "delete";
  readonly zone: OpsCanvasProjectZone;
}

export interface OpsCanvasOverlayState {
  readonly pendingWire: OpsCanvasPendingWire | null;
  readonly handoffDraft: OpsCanvasHandoffDraft | null;
  readonly handoffConfigError: OpsCanvasActionError | null;
  readonly inspectingWireId: string | null;
  readonly inspectorError: OpsCanvasActionError | null;
  readonly inspectingFigureNodeId: string | null;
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
  readonly workflowDrawerOpen: boolean;
}

export const INITIAL_OVERLAY_STATE: OpsCanvasOverlayState = {
  approvalTarget: null,
  contextInspectTarget: null,
  cutConfirmError: null,
  cutConfirmWire: null,
  handoffApprovalError: null,
  handoffApprovalSession: null,
  handoffConfigError: null,
  handoffDraft: null,
  inspectingFigureNodeId: null,
  inspectingWireId: null,
  inspectingZoneId: null,
  inspectorError: null,
  pendingWire: null,
  workflowDrawerOpen: false,
  zoneConfirmAction: null,
  zoneConfirmError: null,
  zoneCreateError: null,
  zoneCreateOpen: false,
  zoneInspectorError: null,
};

export type OpsCanvasOverlayAction =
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
  | { readonly type: "open_figure_inspector"; readonly nodeId: string }
  | { readonly type: "close_figure_inspector" }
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
  | { readonly type: "zone_removed"; readonly zoneId: string }
  | { readonly type: "open_workflow_drawer" }
  | { readonly type: "close_workflow_drawer" };

export function opsCanvasOverlayReducer(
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
        inspectingFigureNodeId: null,
        inspectingWireId: null,
        inspectingZoneId: null,
        inspectorError: null,
        pendingWire: null,
        workflowDrawerOpen: false,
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
        inspectingFigureNodeId: null,
        inspectingWireId: action.wireId,
        inspectingZoneId: null,
        inspectorError: null,
        workflowDrawerOpen: false,
        zoneCreateError: null,
        zoneCreateOpen: false,
        zoneInspectorError: null,
      };
    case "close_inspector":
      return { ...state, inspectingWireId: null, inspectorError: null };
    case "open_figure_inspector":
      return {
        ...state,
        approvalTarget: null,
        contextInspectTarget: null,
        handoffApprovalError: null,
        handoffApprovalSession: null,
        handoffConfigError: null,
        handoffDraft: null,
        inspectingFigureNodeId: action.nodeId,
        inspectingWireId: null,
        inspectingZoneId: null,
        inspectorError: null,
        workflowDrawerOpen: false,
        zoneCreateError: null,
        zoneCreateOpen: false,
        zoneInspectorError: null,
      };
    case "close_figure_inspector":
      return { ...state, inspectingFigureNodeId: null };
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
        inspectingFigureNodeId: null,
        inspectingWireId: null,
        inspectingZoneId: null,
        inspectorError: null,
        workflowDrawerOpen: false,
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
        inspectingFigureNodeId: null,
        inspectingWireId: null,
        inspectingZoneId: null,
        inspectorError: null,
        workflowDrawerOpen: false,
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
        inspectingFigureNodeId: null,
        inspectingWireId: null,
        inspectingZoneId: null,
        inspectorError: null,
        workflowDrawerOpen: false,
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
        inspectingFigureNodeId: null,
        inspectingWireId: null,
        inspectingZoneId: action.zoneId,
        inspectorError: null,
        workflowDrawerOpen: false,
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
        inspectingFigureNodeId: null,
        inspectingWireId: null,
        inspectingZoneId: null,
        inspectorError: null,
        workflowDrawerOpen: false,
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
    case "open_workflow_drawer":
      return {
        ...state,
        approvalTarget: null,
        contextInspectTarget: null,
        handoffApprovalError: null,
        handoffApprovalSession: null,
        handoffConfigError: null,
        handoffDraft: null,
        inspectingFigureNodeId: null,
        inspectingWireId: null,
        inspectingZoneId: null,
        inspectorError: null,
        pendingWire: null,
        workflowDrawerOpen: true,
        zoneCreateError: null,
        zoneCreateOpen: false,
        zoneInspectorError: null,
      };
    case "close_workflow_drawer":
      return { ...state, workflowDrawerOpen: false };
  }
}

export function useIsMobileViewport(): boolean {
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

export function buildApprovalAgentEntry(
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

export interface OpsCanvasKeyDownContext {
  readonly approvalTarget: ApprovalDrawerTarget | null;
  readonly clampViewport: (next: OpsCanvasViewport) => OpsCanvasViewport;
  readonly closeExpandedRoom: () => void;
  readonly closeSelectedNode: () => void;
  readonly contextInspectTarget: OpsCanvasZoneContextTarget | null;
  readonly createZonePending: boolean;
  readonly cutConfirmWire: OpsCanvasHandoffWire | null;
  readonly dispatchOverlay: (action: OpsCanvasOverlayAction) => void;
  readonly expandedRoomNodeId: string | null;
  readonly handoffApprovalSession: HandoffApprovalSession | null;
  readonly handoffDraft: OpsCanvasHandoffDraft | null;
  readonly inspectingFigureNodeId: string | null;
  readonly inspectingWireId: string | null;
  readonly inspectingZoneId: string | null;
  readonly onCenterZoom: () => void;
  readonly onRedLightFlight: () => void;
  readonly onStageViewportChange: (next: OpsCanvasViewport) => void;
  readonly onZoomBy: (multiplier: number) => void;
  readonly pendingWire: OpsCanvasPendingWire | null;
  readonly selectedNodeId: string | null;
  readonly viewport: OpsCanvasViewport;
  readonly workflowDrawerOpen: boolean;
  readonly workspaceEl: HTMLElement | null;
  readonly zoneConfirmAction: ZoneConfirmAction | null;
  readonly zoneCreateOpen: boolean;
}

export function handleOpsCanvasWindowKeyDown(
  event: KeyboardEvent,
  ctx: OpsCanvasKeyDownContext,
): void {
  if (isImeComposition(event) || event.defaultPrevented) return;

  if (typeof document !== "undefined") {
    const externalDialogs = document.querySelectorAll(
      '[aria-modal="true"], [role="dialog"], dialog[open]',
    );
    for (const dialog of externalDialogs) {
      if (!ctx.workspaceEl?.contains(dialog)) {
        return;
      }
    }
  }

  if (ctx.cutConfirmWire || ctx.zoneConfirmAction) return;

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
    if (ctx.zoneCreateOpen) {
      event.preventDefault();
      if (!ctx.createZonePending) {
        ctx.dispatchOverlay({ type: "close_zone_create" });
      }
      return;
    }

    if (ctx.workflowDrawerOpen) {
      event.preventDefault();
      ctx.dispatchOverlay({ type: "close_workflow_drawer" });
      return;
    }

    if (isEditableTarget) {
      const insideInspector = Boolean(
        target.closest(
          '[data-testid="ops-canvas-zone-inspector"], [data-testid="ops-canvas-turntable-popover"]',
        ),
      );
      if (!insideInspector) {
        return;
      }
    }

    if (ctx.handoffDraft) {
      event.preventDefault();
      ctx.dispatchOverlay({ type: "close_handoff_draft" });
    } else if (ctx.pendingWire) {
      event.preventDefault();
      ctx.dispatchOverlay({ type: "close_pending_wire" });
    } else if (ctx.handoffApprovalSession) {
      event.preventDefault();
      ctx.dispatchOverlay({ type: "close_handoff_approval" });
    } else if (ctx.approvalTarget) {
      event.preventDefault();
      ctx.dispatchOverlay({ type: "close_standard_approval" });
    } else if (ctx.inspectingFigureNodeId) {
      event.preventDefault();
      ctx.dispatchOverlay({ type: "close_figure_inspector" });
    } else if (ctx.contextInspectTarget) {
      event.preventDefault();
      ctx.dispatchOverlay({ type: "close_context_popover" });
    } else if (ctx.inspectingZoneId) {
      event.preventDefault();
      ctx.dispatchOverlay({ type: "close_zone_inspector" });
    } else if (ctx.inspectingWireId) {
      event.preventDefault();
      ctx.dispatchOverlay({ type: "close_inspector" });
    } else if (ctx.expandedRoomNodeId) {
      event.preventDefault();
      ctx.closeExpandedRoom();
    } else if (ctx.selectedNodeId) {
      event.preventDefault();
      ctx.closeSelectedNode();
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
    ctx.approvalTarget ||
    ctx.handoffApprovalSession ||
    ctx.handoffDraft ||
    ctx.inspectingFigureNodeId ||
    ctx.inspectingWireId ||
    ctx.inspectingZoneId ||
    ctx.contextInspectTarget ||
    ctx.zoneCreateOpen ||
    ctx.workflowDrawerOpen
  ) {
    return;
  }

  if (event.key === "+" || event.key === "=") {
    event.preventDefault();
    ctx.onZoomBy(1.15);
  } else if (event.key === "-") {
    event.preventDefault();
    ctx.onZoomBy(1 / 1.15);
  } else if (event.key === "0") {
    event.preventDefault();
    ctx.onCenterZoom();
  } else if (event.key === "n" || event.key === "N") {
    event.preventDefault();
    ctx.onRedLightFlight();
  } else if (event.key === "ArrowLeft") {
    event.preventDefault();
    ctx.onStageViewportChange(
      ctx.clampViewport({
        ...ctx.viewport,
        x: ctx.viewport.x + 64,
      }),
    );
  } else if (event.key === "ArrowRight") {
    event.preventDefault();
    ctx.onStageViewportChange(
      ctx.clampViewport({
        ...ctx.viewport,
        x: ctx.viewport.x - 64,
      }),
    );
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    ctx.onStageViewportChange(
      ctx.clampViewport({
        ...ctx.viewport,
        y: ctx.viewport.y + 64,
      }),
    );
  } else if (event.key === "ArrowDown") {
    event.preventDefault();
    ctx.onStageViewportChange(
      ctx.clampViewport({
        ...ctx.viewport,
        y: ctx.viewport.y - 64,
      }),
    );
  }
}
