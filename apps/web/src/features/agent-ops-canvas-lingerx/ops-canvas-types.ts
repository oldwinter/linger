import type { ReactNode } from "react";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

export type OpsCanvasNodeKind = components["schemas"]["OpsCanvasNodeKind"];
export type OpsCanvasNodeStatus = components["schemas"]["OpsCanvasNodeStatus"];
export type OpsCanvasTrigger = components["schemas"]["OpsCanvasTrigger"];
export type OpsCanvasNode = components["schemas"]["OpsCanvasNode"];
export type OpsCanvasEdgeKind = components["schemas"]["OpsCanvasEdgeKind"];
export type OpsCanvasEdge = components["schemas"]["OpsCanvasEdge"];
export type OpsCanvasConflictReasonKind =
  components["schemas"]["OpsCanvasConflictReasonKind"];
export type OpsCanvasConflictSeverity =
  components["schemas"]["OpsCanvasConflictSeverity"];
export type OpsCanvasConflict = components["schemas"]["OpsCanvasConflict"];
export type OpsCanvasQueueRuleStatus =
  components["schemas"]["OpsCanvasQueueRuleStatus"];
export type OpsCanvasQueueRule = components["schemas"]["OpsCanvasQueueRule"];
export type OpsCanvasViewMode = components["schemas"]["OpsCanvasViewMode"];
export type OpsCanvasNodeGeometry =
  components["schemas"]["OpsCanvasNodeGeometry"];
export type OpsCanvasGroupGeometry =
  components["schemas"]["OpsCanvasGroupGeometry"];
export type OpsCanvasViewport = components["schemas"]["OpsCanvasViewport"];
export type OpsCanvasLayout = components["schemas"]["OpsCanvasLayout"];
export type OpsCanvasLayoutUpdateRequest =
  components["schemas"]["OpsCanvasLayoutUpdateRequest"];
export type OpsCanvasSnapshotResponse =
  components["schemas"]["OpsCanvasSnapshotResponse"];
export type CreateOpsCanvasQueueAfterRequest =
  components["schemas"]["CreateOpsCanvasQueueAfterRequest"];
export type OpsCanvasQueueAfterMutationResponse =
  components["schemas"]["OpsCanvasQueueAfterMutationResponse"];
export type OpsCanvasQueueAfterCancelResponse =
  components["schemas"]["OpsCanvasQueueAfterCancelResponse"];
export type ObsidianJsonCanvasDocument =
  components["schemas"]["ObsidianJsonCanvasDocument"];

// Track B2 Live Handoff Wire generated schemas (17 types)
export type OpsCanvasHandoffSourceKind =
  components["schemas"]["OpsCanvasHandoffSourceKind"];
export type OpsCanvasHandoffSource =
  components["schemas"]["OpsCanvasHandoffSource"];
export type OpsCanvasHandoffTargetKind =
  components["schemas"]["OpsCanvasHandoffTargetKind"];
export type OpsCanvasHandoffTarget =
  components["schemas"]["OpsCanvasHandoffTarget"];
export type OpsCanvasHandoffTrigger =
  components["schemas"]["OpsCanvasHandoffTrigger"];
export type OpsCanvasHandoffRunStatus =
  components["schemas"]["OpsCanvasHandoffRunStatus"];
export type OpsCanvasHandoffRunReceipt =
  components["schemas"]["OpsCanvasHandoffRunReceipt"];
export type OpsCanvasNullableHandoffRunReceipt =
  components["schemas"]["OpsCanvasNullableHandoffRunReceipt"];
export type OpsCanvasHandoffWire =
  components["schemas"]["OpsCanvasHandoffWire"];
export type OpsCanvasHandoffWireListResponse =
  components["schemas"]["OpsCanvasHandoffWireListResponse"];
export type CreateOpsCanvasHandoffWireRequest =
  components["schemas"]["CreateOpsCanvasHandoffWireRequest"];
export type OpsCanvasHandoffWireMutationResponse =
  components["schemas"]["OpsCanvasHandoffWireMutationResponse"];
export type UpdateOpsCanvasHandoffWireRequest =
  components["schemas"]["UpdateOpsCanvasHandoffWireRequest"];
export type OpsCanvasHandoffWireUpdateResponse =
  components["schemas"]["OpsCanvasHandoffWireUpdateResponse"];
export type DeleteOpsCanvasHandoffWireResponse =
  components["schemas"]["DeleteOpsCanvasHandoffWireResponse"];
export type OpsCanvasHandoffWireDecisionRequest =
  components["schemas"]["OpsCanvasHandoffWireDecisionRequest"];
export type OpsCanvasHandoffWireDecisionResponse =
  components["schemas"]["OpsCanvasHandoffWireDecisionResponse"];

export type OpsCanvasLens = "topology" | "lanes" | "focus";

export type OpsCanvasErrorCode =
  | "OPS_CANVAS_SELF_DEPENDENCY"
  | "OPS_CANVAS_DEPENDENCY_CYCLE"
  | "IDEMPOTENCY_KEY_REUSED"
  | "OPS_CANVAS_DUPLICATE_QUEUE_RULE"
  | "OPS_CANVAS_RULE_ALREADY_DISPATCHED"
  | "OPS_CANVAS_QUEUE_LIMIT_EXCEEDED"
  | "OPS_CANVAS_NODE_NOT_FOUND"
  | "OPS_CANVAS_RULE_NOT_FOUND"
  | "OPS_CANVAS_PAYLOAD_TOO_LARGE"
  | "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED"
  | "INVALID_REQUEST"
  | "UNAUTHENTICATED"
  | "NOT_FOUND"
  | "OPS_CANVAS_UNAVAILABLE"
  // Track B2 Live Handoff Wire error codes
  | "OPS_CANVAS_WIRE_CYCLE_DETECTED"
  | "OPS_CANVAS_WIRE_NOT_FOUND"
  | "OPS_CANVAS_DUPLICATE_HANDOFF_WIRE"
  | "OPS_CANVAS_WIRE_LIMIT_EXCEEDED"
  | "OPS_CANVAS_WIRE_DISABLED"
  | "OPS_CANVAS_WIRE_CUT"
  | "OPS_CANVAS_HANDOFF_RUN_NOT_FOUND"
  | "OPS_CANVAS_HANDOFF_RUN_NOT_AWAITING_APPROVAL"
  | "OPS_CANVAS_HANDOFF_RUN_ALREADY_DISPATCHED"
  | "OPS_CANVAS_HANDOFF_RUN_IN_FLIGHT"
  | "OPS_CANVAS_MAX_HOPS_EXCEEDED"
  | "OPS_CANVAS_TARGET_UNAUTHORIZED"
  | "OPS_CANVAS_TARGET_UNAVAILABLE";

export interface OpsCanvasStageSize {
  readonly width: number;
  readonly height: number;
}

export interface OpsCanvasWorldRect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface OpsCanvasProjectedNode {
  readonly node: OpsCanvasNode;
  readonly title: string;
  readonly summary: string;
  readonly completable: boolean;
  readonly runBadgeId: string | null;
  readonly blockedByCount: number;
  readonly triggerCount: number;
  readonly activeQueueRule: OpsCanvasQueueRule | null;
  readonly queuedBehindTitle: string | null;
  readonly hasConflict: boolean;
}

export interface OpsCanvasWirePreview {
  readonly fromNodeId: string;
  readonly toX: number;
  readonly toY: number;
  readonly hoverTargetNodeId: string | null;
}

export interface OpsCanvasPendingWire {
  readonly waitForNodeId: string;
  readonly queuedNodeId: string;
}

export interface OpsCanvasHandoffDraft {
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly source: OpsCanvasHandoffSource;
  readonly target: OpsCanvasHandoffTarget;
  readonly canAlsoQueueAfter: boolean;
}

export interface OpsCanvasHandoffApprovalTarget {
  readonly wireId: string;
  readonly operationId: string;
  readonly approvalRequestId: string;
  readonly nodeId: string;
  readonly fallbackDecisionNodeId?: string;
}

export interface OpsCanvasActionError {
  readonly code: string;
  readonly detailReason?: string;
}

/** Wave A2 extension slot for live handoff protocol wires on the stage. */
export interface OpsCanvasHandoffWireExtension {
  readonly renderOverlay?: (context: {
    readonly geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>;
    readonly viewport: OpsCanvasViewport;
    readonly simple: boolean;
    readonly compact: boolean;
    readonly cardWidth: number;
    readonly cardHeight: number;
  }) => ReactNode;
}

/** Reserved Wave A2 extension slot for group-level context badges. */
export interface OpsCanvasGroupContextExtension {
  readonly renderGroupContextBadge?: (
    group: OpsCanvasGroupGeometry,
    simple: boolean,
  ) => ReactNode;
}
