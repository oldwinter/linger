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
  | "OPS_CANVAS_UNAVAILABLE";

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

export interface OpsCanvasActionError {
  readonly code: string;
  readonly detailReason?: string;
}

/** Reserved Wave A2 extension slot for handoff protocol wires on the stage. */
export interface OpsCanvasHandoffWireExtension {
  readonly renderOverlay?: (context: {
    readonly geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>;
    readonly viewport: OpsCanvasViewport;
    readonly simple: boolean;
  }) => ReactNode;
}

/** Reserved Wave A2 extension slot for group-level context badges. */
export interface OpsCanvasGroupContextExtension {
  readonly renderGroupContextBadge?: (
    group: OpsCanvasGroupGeometry,
    simple: boolean,
  ) => ReactNode;
}
