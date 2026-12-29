import type { QueryClient } from "@tanstack/react-query";

import {
  type TeamHubClient,
  TeamHubError,
} from "@/features/teamhub/teamhub-client";

import { sanitizeDetailReason } from "../ops-canvas-model";
import type {
  OpsCanvasActionError,
  OpsCanvasGroupGeometry,
  OpsCanvasLayoutUpdateRequest,
  OpsCanvasLens,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasProjectZone,
  OpsCanvasSnapshotResponse,
  OpsCanvasStageSize,
  OpsCanvasViewport,
} from "../ops-canvas-types";
import type { OpsCanvasZoneMemberRef } from "../ops-canvas-zone-model";

export function opsCanvasSnapshotQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "ops-canvas-snapshot"] as const;
}

export function isMatchingSnapshotKey(
  queryKey: readonly unknown[],
  tenantId: string,
): boolean {
  return (
    queryKey.length === 3 &&
    queryKey[0] === "teamhub" &&
    queryKey[1] === tenantId &&
    queryKey[2] === "ops-canvas-snapshot"
  );
}

export function extractSyncError(error: unknown): OpsCanvasActionError {
  if (error instanceof OpsCanvasLayoutConflictError) {
    return { code: error.code };
  }
  if (error instanceof OpsCanvasPreconditionUnresolvedError) {
    return { code: error.code };
  }
  if (error instanceof TeamHubError) {
    const firstDetail =
      Array.isArray(error.details) && error.details.length > 0
        ? (error.details[0] as { reason?: unknown } | undefined)
        : undefined;
    return {
      code: error.code,
      detailReason: sanitizeDetailReason(firstDetail?.reason),
    };
  }
  if (isOpsCanvasLayoutConflictError(error)) {
    return { code: "OPS_CANVAS_LAYOUT_CONFLICT" };
  }
  if (error && typeof error === "object") {
    const candidate = error as { readonly code?: unknown };
    if (
      typeof candidate.code === "string" &&
      candidate.code.trim().length > 0
    ) {
      return { code: candidate.code.trim() };
    }
  }
  return { code: "UNKNOWN" };
}

export const UNCHANGED_WRITE_DRAIN_FORWARD_PROGRESS_STREAK = 3;
// R18 [P3-01]: Strictly 5 total PUT attempts per edit generation (1 initial + 4 retries).
export const MAX_TOTAL_LAYOUT_CONFLICT_ATTEMPTS = 5;

export type CachedSnapshotTokenProvenance =
  | { readonly kind: "tokenized"; readonly token: string }
  | { readonly kind: "tokenless" };

export type ParsedOpsCanvasETag =
  | { readonly kind: "strong"; readonly token: string }
  | { readonly kind: "weak"; readonly raw: string }
  | { readonly kind: "absent" }
  | { readonly kind: "invalid"; readonly raw: string };

const STRONG_OPS_CANVAS_TOKEN_RE = /^[0-9a-f]{64}$/;
const STRONG_OPS_CANVAS_ETAG_RE = /^"([0-9a-f]{64})"$/;

export function isValidStrongOpsCanvasToken(token: string): boolean {
  return STRONG_OPS_CANVAS_TOKEN_RE.test(token);
}

export class OpsCanvasLayoutConflictError extends Error {
  readonly status = 409;
  readonly code = "OPS_CANVAS_LAYOUT_CONFLICT";

  constructor(message = "Ops canvas layout changed before save") {
    super(message);
    this.name = "OpsCanvasLayoutConflictError";
  }
}

export class OpsCanvasPreconditionUnresolvedError extends Error {
  readonly status = 412;
  readonly code = "OPS_CANVAS_PRECONDITION_UNRESOLVED";

  constructor(
    message = "Ops canvas layout concurrency precondition could not be resolved",
  ) {
    super(message);
    this.name = "OpsCanvasPreconditionUnresolvedError";
  }
}

export function isOpsCanvasLayoutConflictError(error: unknown): boolean {
  if (error instanceof OpsCanvasLayoutConflictError) {
    return true;
  }
  if (error instanceof TeamHubError) {
    return error.status === 409 && error.code === "OPS_CANVAS_LAYOUT_CONFLICT";
  }
  if (error && typeof error === "object") {
    const candidate = error as {
      readonly code?: unknown;
      readonly status?: unknown;
    };
    return (
      candidate.status === 409 &&
      candidate.code === "OPS_CANVAS_LAYOUT_CONFLICT"
    );
  }
  return false;
}

const TERMINAL_LAYOUT_REJECTION_CODES = new Set<string>([
  "INVALID_REQUEST",
  "OPS_CANVAS_INVALID_PRECONDITION",
  "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED",
  "OPS_CANVAS_PAYLOAD_TOO_LARGE",
  "OPS_CANVAS_PRECONDITION_FAILED",
  "OPS_CANVAS_PRECONDITION_UNRESOLVED",
]);

export function isTerminalLayoutRejectionError(error: unknown): boolean {
  if (error instanceof OpsCanvasPreconditionUnresolvedError) {
    return true;
  }
  if (error instanceof TeamHubError) {
    return (
      error.status === 400 ||
      error.status === 412 ||
      error.status === 413 ||
      error.status === 422 ||
      TERMINAL_LAYOUT_REJECTION_CODES.has(error.code)
    );
  }
  if (error && typeof error === "object") {
    const candidate = error as {
      readonly code?: unknown;
      readonly status?: unknown;
    };
    if (
      candidate.status === 400 ||
      candidate.status === 412 ||
      candidate.status === 413 ||
      candidate.status === 422
    ) {
      return true;
    }
    if (
      typeof candidate.code === "string" &&
      TERMINAL_LAYOUT_REJECTION_CODES.has(candidate.code)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * R19 [P2-1]: Strictly parses HTTP `ETag` response headers while preserving
 * validator strength. NEVER strips `W/` to promote a weak validator into a
 * strong concurrency token.
 */
export function parseOpsCanvasETag(
  response?: {
    readonly headers?: { get?(name: string): string | null };
  } | null,
): ParsedOpsCanvasETag {
  const raw =
    response?.headers?.get?.("etag") ?? response?.headers?.get?.("ETag");
  if (typeof raw !== "string") {
    return { kind: "absent" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { kind: "invalid", raw };
  }
  if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) {
    return { kind: "weak", raw: trimmed };
  }
  const strongMatch = STRONG_OPS_CANVAS_ETAG_RE.exec(trimmed);
  if (strongMatch?.[1]) {
    return { kind: "strong", token: strongMatch[1] };
  }
  return { kind: "invalid", raw: trimmed };
}

export function extractOpsCanvasETag(
  response?: {
    readonly headers?: { get?(name: string): string | null };
  } | null,
): string | null {
  const parsed = parseOpsCanvasETag(response);
  return parsed.kind === "strong" ? parsed.token : null;
}

export type Baseline<T> =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly value: T };

export interface FieldDelta<T> {
  opId: number;
  base: Baseline<T>;
  value: T;
}

// R18 [P2-04]: Component-wise geometry deltas so width vs height and x vs y
// rebase independently across 409 conflicts without silently discarding a
// non-overlapping local axis edit.
export interface AxisPairDelta {
  opId: number;
  x?: FieldDelta<number>;
  y?: FieldDelta<number>;
}

export interface SizePairDelta {
  opId: number;
  width?: FieldDelta<number>;
  height?: FieldDelta<number>;
}

// F01 & F02: Per-field in-flight tracker so multi-revision SSE sequences
// (`rev=2 (echo)` -> `rev=3 (remote revert to original baseline)`) are detected
// cleanly without losing newer remote changes or dropping queued edits.
export interface InFlightFieldTracker<T> {
  readonly base: Baseline<T>;
  readonly sent: T;
  echoSeen: boolean;
  remoteOverridden: boolean;
  remoteClearedToAbsent?: boolean;
}

export interface InFlightPosTracker {
  x?: InFlightFieldTracker<number>;
  y?: InFlightFieldTracker<number>;
}

export interface InFlightSizeTracker {
  width?: InFlightFieldTracker<number>;
  height?: InFlightFieldTracker<number>;
}

export interface InFlightGroupCreateTracker {
  echoSeen: boolean;
  readonly preDispatchGroup?: OpsCanvasGroupGeometry;
  remoteDeleted: boolean;
  remoteDiverged: boolean;
  sentGroup: OpsCanvasGroupGeometry;
}

export interface OptimisticLifecycleHiddenZone {
  zone: OpsCanvasProjectZone;
  frame: Baseline<OpsCanvasGroupGeometry>;
  authoritativelyDeleted: boolean;
  count: number;
}

export interface SuspendedFallbackPromotion {
  readonly client: TeamHubClient;
  readonly queryClient: QueryClient;
  readonly member: OpsCanvasZoneMemberRef;
  readonly placement: PendingPlacementTarget;
  readonly totals: { readonly mounted: number; readonly revoked: number };
  readonly requireGenMatch: boolean;
  readonly requiredConfirmedZoneId?: string;
}

export interface GroupMemberOpDelta {
  opId: number;
  action: "add" | "remove";
  basePresent: boolean;
}

export interface InFlightMemberTracker {
  readonly action: "add" | "remove";
  readonly basePresent: boolean;
  echoSeen: boolean;
  remoteOverridden: boolean;
}

export interface ActiveZoneStepObserver {
  readonly zoneId: string;
  readonly member: OpsCanvasZoneMemberRef;
  readonly mode: "add" | "remove";
  echoSeen: boolean;
  remoteOverridden: boolean;
  zoneDeleted: boolean;
}

export interface StagedOrdinaryGroupOp {
  readonly groupId: string;
  readonly nodeId: string;
  readonly action: "add" | "remove";
}

export interface PendingPlacementTarget {
  readonly nodeId: string;
  nodeGen: number;
  x: number;
  y: number;
  ordinaryGroupOps: readonly StagedOrdinaryGroupOp[];
  fallbackLens: OpsCanvasLens;
  fallbackViewport: OpsCanvasViewport;
  stageSize: OpsCanvasStageSize;
  onNotice?: (counts: {
    readonly mounted: number;
    readonly revoked: number;
  }) => void;
  onError?: OpsCanvasErrorHandler;
}

export interface MemberTransitionWaiter {
  readonly ownerGen: number;
  readonly resolve: (res: { mounted: number; revoked: number }) => void;
  readonly reject: (err: unknown) => void;
}

export interface MemberTransitionState {
  readonly memberKey: string;
  readonly member: OpsCanvasZoneMemberRef;
  desiredByZone: Map<string, "present" | "absent">;
  requiredDestinationZoneIds: Set<string>;
  running: boolean;
  suspendedWaitingForSnapshot: boolean;
  abortedDueToMissingDestination: boolean;
  supersededByRemoteOverride: boolean;
  accumulatedTotals: { mounted: number; revoked: number };
  latestOwnerGen: number;
  stagedPlacement: PendingPlacementTarget | null;
  lastEnteredPlacementsByZone: Map<string, PendingPlacementTarget>;
  confirmedAddedZoneIds: Set<string>;
  latestClient: TeamHubClient;
  latestQueryClient: QueryClient;
  latestOnInvalidate?: () => void;
  latestOnError?: OpsCanvasErrorHandler;
  waiters: MemberTransitionWaiter[];
}

export type OpsCanvasErrorHandler = (err: OpsCanvasActionError) => unknown;

export interface PendingLayoutPutContext {
  client: TeamHubClient;
  queryClient: QueryClient;
  stageSize: OpsCanvasStageSize;
  fallbackViewport: OpsCanvasViewport;
  fallbackLens: OpsCanvasLens;
  onError?: OpsCanvasErrorHandler;
}

export interface ProjectedCanvasLayout {
  readonly liveNodeIds: ReadonlySet<string>;
  readonly merged: Map<string, OpsCanvasNodeGeometry>;
  readonly rawMerged: Map<string, OpsCanvasNodeGeometry>;
  readonly reconciledGroups: OpsCanvasGroupGeometry[];
  readonly rawReconciledGroups: OpsCanvasGroupGeometry[];
  readonly targetNodes: OpsCanvasNode[];
  readonly targetZones: OpsCanvasProjectZone[];
  readonly effectiveViewport: OpsCanvasViewport;
  readonly effectiveLens: OpsCanvasLens;
}

export interface ZoneMembershipDropParams {
  readonly client: TeamHubClient;
  readonly queryClient: QueryClient;
  readonly nodeId: string;
  readonly nodeGen: number;
  readonly member: OpsCanvasZoneMemberRef;
  readonly enteredZoneIds: readonly string[];
  readonly leftZoneIds: readonly string[];
  readonly droppedPos: { readonly x: number; readonly y: number };
  readonly ordinaryGroupOps?: readonly StagedOrdinaryGroupOp[];
  readonly stageSize: OpsCanvasStageSize;
  readonly fallbackViewport: OpsCanvasViewport;
  readonly fallbackLens: OpsCanvasLens;
  readonly onNotice?: (counts: {
    readonly mounted: number;
    readonly revoked: number;
  }) => void;
  readonly onError?: OpsCanvasErrorHandler;
  readonly onInvalidate?: () => void;
}

export interface InspectorZoneMemberParams {
  readonly client: TeamHubClient;
  readonly queryClient: QueryClient;
  readonly zoneId: string;
  readonly member: OpsCanvasZoneMemberRef;
  readonly desired: "present" | "absent";
  readonly onInvalidate?: () => void;
}

export interface UncertainDispatchedMemberOp {
  readonly action: "add" | "remove";
  readonly groupId: string;
  readonly nodeId: string;
}

export interface UncertainDispatchedScalars {
  readonly groupH: ReadonlyMap<string, number>;
  readonly groupLabel: ReadonlyMap<string, string>;
  readonly groupW: ReadonlyMap<string, number>;
  readonly groupX: ReadonlyMap<string, number>;
  readonly groupY: ReadonlyMap<string, number>;
  readonly lens: OpsCanvasLens | null;
  readonly nodeX: ReadonlyMap<string, number>;
  readonly nodeY: ReadonlyMap<string, number>;
  readonly viewport: OpsCanvasViewport | null;
}

export interface PutPayloadMaterialization {
  readonly payloadGroupById: ReadonlyMap<string, OpsCanvasGroupGeometry>;
  readonly payloadNodes: Readonly<Record<string, OpsCanvasNodeGeometry>>;
  readonly trackedGroupHIds: ReadonlySet<string>;
  readonly trackedGroupLabelIds: ReadonlySet<string>;
  readonly trackedGroupWIds: ReadonlySet<string>;
  readonly trackedGroupXIds: ReadonlySet<string>;
  readonly trackedGroupYIds: ReadonlySet<string>;
  readonly trackedNodeXIds: ReadonlySet<string>;
  readonly trackedNodeYIds: ReadonlySet<string>;
  readonly untrackedLensSent: OpsCanvasLens | null;
  readonly untrackedViewportSerialized: OpsCanvasViewport | null;
  readonly untrackedViewportUnrounded: OpsCanvasViewport | null;
}

export interface PendingUncertainPutContext {
  readonly dispatchedMembers: readonly UncertainDispatchedMemberOp[];
  readonly dispatchedScalars: UncertainDispatchedScalars;
  readonly expectedGroupById: ReadonlyMap<string, OpsCanvasGroupGeometry>;
  readonly flushedOpId: number;
  readonly materialization: PutPayloadMaterialization;
  readonly minConfirmationFetchEpoch: number;
  readonly preDispatchGroupById?: ReadonlyMap<string, OpsCanvasGroupGeometry>;
  readonly writeEpoch: number;
}

export interface PreparedPutDispatch {
  readonly acceptedAuthEpochAtPutStart: number;
  readonly baseSnapshot: OpsCanvasSnapshotResponse;
  readonly expectedGroupById: Map<string, OpsCanvasGroupGeometry>;
  readonly flushedOpId: number;
  readonly payloadGroupById: Map<string, OpsCanvasGroupGeometry>;
  readonly payloadNodes: Readonly<Record<string, OpsCanvasNodeGeometry>>;
  readonly payloadViewMode: OpsCanvasLens;
  readonly preDispatchGroupById: Map<string, OpsCanvasGroupGeometry>;
  readonly putMaterialization: PutPayloadMaterialization;
  readonly putRequestBody: OpsCanvasLayoutUpdateRequest;
  readonly sentCreatedGroupIds: Set<string>;
  readonly sentDeletedGroupIds: Set<string>;
  readonly sentEditGen: number;
  readonly sentGroupMemberAdditions: Map<string, Set<string>>;
  readonly sentGroupMemberRemovals: Map<string, Set<string>>;
  readonly sentSerializedViewport: OpsCanvasViewport;
  readonly sentUnroundedViewport: OpsCanvasViewport;
  readonly writeEpochAtPutStart: number;
}
