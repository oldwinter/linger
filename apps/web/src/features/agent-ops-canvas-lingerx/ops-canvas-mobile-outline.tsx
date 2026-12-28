import {
  ArrowRight01Icon,
  Cancel01Icon,
  Download04Icon,
  PauseIcon,
  PlayIcon,
  Route01Icon,
  Scissor01Icon,
  Settings02Icon,
} from "@hugeicons/core-free-icons";
import { Link, useLocation } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { useT } from "@/i18n/use-translation";

import { opsCanvasEntryMessages as cm } from "./ops-canvas-entry.messages";
import {
  deriveHandoffWireVisualState,
  findPendingHandoffByApprovalId,
  formatConflictReason,
  formatHandoffReasonCode,
  formatOpsCanvasError,
  resolveWireEndpointNodeId,
  safeWirePendingRuns,
  type HandoffWireVisualState,
} from "./ops-canvas-handoff-model";
import {
  isCompletableNodeKind,
  statusToCalmTone,
  truncateCodePoints,
} from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasActionError,
  OpsCanvasConflict,
  OpsCanvasHandoffRunReceipt,
  OpsCanvasHandoffWire,
  OpsCanvasMobileOutlineApprovalItem,
  OpsCanvasMobileOutlineItem,
  OpsCanvasMobileOutlineResponse,
  OpsCanvasMobileOutlineZoneGroup,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasProjectZone,
  OpsCanvasProjectedNode,
  OpsCanvasQueueRule,
} from "./ops-canvas-types";
import { normalizeZoneColor } from "./ops-canvas-zone-model";

function mobileWireTone(
  state: HandoffWireVisualState,
): "danger" | "info" | "neutral" | "success" | "warning" {
  switch (state) {
    case "awaiting_approval":
      return "warning";
    case "blocked":
    case "failed":
      return "danger";
    case "paused":
      return "neutral";
    case "dispatched":
      return "success";
    case "active":
      return "info";
  }
}

function mobileWireLabelMessage(state: HandoffWireVisualState) {
  switch (state) {
    case "awaiting_approval":
      return m.handoffStateAwaitingApproval;
    case "blocked":
      return m.handoffStateBlocked;
    case "failed":
      return m.handoffStateFailed;
    case "paused":
      return m.handoffStatePaused;
    case "dispatched":
      return m.handoffStateDispatched;
    case "active":
      return m.handoffStateActive;
  }
}

export interface OpsCanvasMobileOutlineProps {
  readonly mobileOutline: OpsCanvasMobileOutlineResponse;
  readonly activeZonesById: ReadonlyMap<string, OpsCanvasProjectZone>;
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly nodes: readonly OpsCanvasNode[];
  readonly geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>;
  readonly conflicts: readonly OpsCanvasConflict[];
  readonly activeQueueRules: readonly OpsCanvasQueueRule[];
  readonly handoffWires: readonly OpsCanvasHandoffWire[];
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly tenantId: string;
  readonly isExporting: boolean;
  readonly queuingPairKey: string | null;
  readonly cancellingRuleId: string | null;
  readonly togglingWireId: string | null;
  readonly pausingZoneId: string | null;
  readonly resumingZoneId: string | null;
  readonly actionError: OpsCanvasActionError | null;
  readonly onDismissError: () => void;
  readonly onOpenApproval: (nodeId: string) => void;
  readonly onOpenHandoffApproval: (
    wire: OpsCanvasHandoffWire,
    run: OpsCanvasHandoffRunReceipt,
    targetNodeId: string,
  ) => void;
  readonly onToggleHandoffWireEnabled: (
    wire: OpsCanvasHandoffWire,
    nextEnabled: boolean,
  ) => void;
  readonly onRequestCutHandoffWire: (wire: OpsCanvasHandoffWire) => void;
  readonly onQueueAfter: (waitForNodeId: string, queuedNodeId: string) => void;
  readonly onCancelQueueRule: (ruleId: string) => void;
  readonly onExportCanvas: () => void;
  readonly onInspectZone: (zoneId: string) => void;
  readonly onRequestPauseZone: (zone: OpsCanvasProjectZone) => void;
  readonly onResumeZone: (zone: OpsCanvasProjectZone) => void;
}

function MobileNeedsYouSection({
  handoffWires,
  needsYouItems,
  onOpenApproval,
  onOpenHandoffApproval,
  projectedById,
}: {
  readonly needsYouItems: readonly OpsCanvasMobileOutlineApprovalItem[];
  readonly handoffWires: readonly OpsCanvasHandoffWire[];
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly onOpenApproval: (nodeId: string) => void;
  readonly onOpenHandoffApproval: (
    wire: OpsCanvasHandoffWire,
    run: OpsCanvasHandoffRunReceipt,
    targetNodeId: string,
  ) => void;
}) {
  const t = useT();

  return (
    <section
      className="space-y-2"
      data-mobile-section="needs_you_approvals"
      data-testid="ops-canvas-mobile-section-needs-you"
    >
      <h2 className="text-xs font-semibold uppercase tracking-wide text-app-muted">
        {t(m.mobileSectionNeedsYou)} ({needsYouItems.length})
      </h2>
      {needsYouItems.length === 0 ? (
        <p className="rounded-xl border border-border bg-app-surface px-3 py-2.5 text-xs text-app-muted">
          {t(m.redLightClear)}
        </p>
      ) : (
        <ul className="space-y-2">
          {needsYouItems.map((item) => {
            const handoffMatch = item.approvalId
              ? findPendingHandoffByApprovalId(handoffWires, item.approvalId)
              : item.wireId && item.operationId
                ? (() => {
                    const w = handoffWires.find(
                      (candidate) => candidate.wireId === item.wireId,
                    );
                    const r = w
                      ? safeWirePendingRuns(w).find(
                          (run) =>
                            run.operationId === item.operationId &&
                            run.status === "awaiting_approval",
                        )
                      : undefined;
                    return w && r ? { run: r, wire: w } : null;
                  })()
                : null;
            const projected = projectedById.get(item.nodeId);
            const reasonSummary = handoffMatch
              ? formatHandoffReasonCode(
                  handoffMatch.run.reasonCode,
                  t,
                  handoffMatch.run.status,
                )
              : (projected?.summary ?? item.summary);

            return (
              <li
                className="flex items-center justify-between gap-3 rounded-xl border border-(--app-status-warning-border) bg-app-surface p-3"
                data-testid={`ops-canvas-mobile-approval-${item.nodeId}`}
                key={item.nodeId}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <CalmStatusDot size="xs" tone="attention" />
                    <span className="truncate text-sm font-medium text-app-ink">
                      {projected?.title ?? item.title}
                    </span>
                  </div>
                  <p
                    className={
                      handoffMatch
                        ? "mt-1 line-clamp-2 text-xs text-(--app-status-warning-text)"
                        : "mt-1 line-clamp-2 text-xs text-app-muted"
                    }
                    data-testid={`ops-canvas-mobile-approval-reason-${item.nodeId}`}
                  >
                    {reasonSummary}
                  </p>
                </div>
                <Button
                  data-voice-risk="confirm"
                  onClick={() => {
                    if (handoffMatch) {
                      onOpenHandoffApproval(
                        handoffMatch.wire,
                        handoffMatch.run,
                        item.nodeId,
                      );
                    } else {
                      onOpenApproval(item.nodeId);
                    }
                  }}
                  size="compact"
                  tone="primary"
                >
                  {t(m.handleNow)}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function safeNonNegativeInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function MobileZonesSection({
  activeZonesById,
  onInspectZone,
  onRequestPauseZone,
  onResumeZone,
  pausingZoneId,
  projectedById,
  readOnly,
  resumingZoneId,
  simple,
  tenantId,
  zoneGroups,
}: {
  readonly zoneGroups: readonly OpsCanvasMobileOutlineZoneGroup[];
  readonly activeZonesById: ReadonlyMap<string, OpsCanvasProjectZone>;
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly tenantId: string;
  readonly pausingZoneId: string | null;
  readonly resumingZoneId: string | null;
  readonly onInspectZone: (zoneId: string) => void;
  readonly onRequestPauseZone: (zone: OpsCanvasProjectZone) => void;
  readonly onResumeZone: (zone: OpsCanvasProjectZone) => void;
}) {
  const t = useT();

  return (
    <section
      className="space-y-2"
      data-mobile-section="zones"
      data-testid="ops-canvas-mobile-section-zones"
    >
      <h2 className="text-xs font-semibold uppercase tracking-wide text-app-muted">
        {t(m.mobileSectionZones)} ({zoneGroups.length})
      </h2>
      {zoneGroups.length === 0 ? (
        <p className="rounded-xl border border-border bg-app-surface px-3 py-2.5 text-xs text-app-muted">
          {t(m.mobileSectionZonesEmpty)}
        </p>
      ) : (
        <ul className="space-y-2">
          {zoneGroups.map((group) => {
            const liveZone = activeZonesById.get(group.zoneId) ?? null;
            const hex = normalizeZoneColor(group.color);
            const validItems = Array.isArray(group.items)
              ? group.items.filter((item): item is OpsCanvasMobileOutlineItem =>
                  Boolean(
                    item &&
                    typeof item === "object" &&
                    typeof item.nodeId === "string",
                  ),
                )
              : [];
            const fallbackRoomCount = liveZone
              ? liveZone.memberRoomIds.length
              : validItems.filter(
                  (item) => item.kind === "room" || item.kind === "side_chat",
                ).length;
            const fallbackAgentCount = liveZone
              ? liveZone.memberAgentIds.length
              : validItems.filter((item) => item.kind === "agent").length;
            const fallbackRefCount = liveZone
              ? liveZone.sharedWikiRefs.length
              : 0;
            const memberRoomCount = safeNonNegativeInt(
              group.memberRoomCount,
              fallbackRoomCount,
            );
            const memberAgentCount = safeNonNegativeInt(
              group.memberAgentCount,
              fallbackAgentCount,
            );
            const sharedWikiRefCount = safeNonNegativeInt(
              group.sharedWikiRefCount,
              fallbackRefCount,
            );
            const redLightCount = safeNonNegativeInt(group.redLightCount, 0);
            return (
              <li
                className={
                  group.paused
                    ? "space-y-2 rounded-xl border border-dashed border-(--app-status-warning-border) bg-app-surface p-3 text-xs"
                    : "space-y-2 rounded-xl border border-border bg-app-surface p-3 text-xs"
                }
                data-testid={`ops-canvas-mobile-zone-${group.zoneId}`}
                key={group.zoneId}
                style={
                  group.paused
                    ? undefined
                    : {
                        borderColor: `color-mix(in srgb, ${hex} 42%, var(--app-border))`,
                      }
                }
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: hex }}
                      />
                      <span className="truncate text-sm font-semibold text-app-ink">
                        {group.title}
                      </span>
                      {group.paused ? (
                        <StatusPill tone="warning">
                          {t(m.zoneStatusPaused)}
                        </StatusPill>
                      ) : null}
                      {redLightCount > 0 ? (
                        <StatusPill tone="warning">
                          {t(m.mobileZoneRedLights, {
                            count: redLightCount,
                          })}
                        </StatusPill>
                      ) : null}
                    </div>
                    <p
                      className="mt-1 text-2xs text-app-muted tabular-nums"
                      data-testid={`ops-canvas-mobile-zone-meta-${group.zoneId}`}
                    >
                      {t(m.mobileZoneMetaSummary, {
                        agents: t(
                          simple
                            ? m.mobileZoneAssistantCount
                            : m.mobileZoneAgentCount,
                          { count: memberAgentCount },
                        ),
                        refs: t(m.mobileZoneRefsShort, {
                          count: sharedWikiRefCount,
                        }),
                        rooms: t(m.mobileZoneRoomCount, {
                          count: memberRoomCount,
                        }),
                      })}
                    </p>
                  </div>

                  {liveZone ? (
                    <div className="flex shrink-0 items-center gap-1">
                      {!readOnly ? (
                        liveZone.paused ? (
                          <button
                            aria-label={t(m.zoneResumeAction)}
                            className="inline-flex size-7 items-center justify-center rounded-lg border border-border bg-app-surface-soft text-app-ink hover:bg-app-hover"
                            data-testid={`ops-canvas-mobile-zone-resume-${group.zoneId}`}
                            data-voice-risk="confirm"
                            disabled={resumingZoneId === group.zoneId}
                            onClick={() => onResumeZone(liveZone)}
                            type="button"
                          >
                            <Icon icon={PlayIcon} size={12} />
                          </button>
                        ) : (
                          <button
                            aria-label={t(m.zonePauseAction)}
                            className="inline-flex size-7 items-center justify-center rounded-lg border border-border bg-app-surface-soft text-app-muted hover:bg-app-hover hover:text-app-ink"
                            data-testid={`ops-canvas-mobile-zone-pause-${group.zoneId}`}
                            data-voice-risk="never"
                            disabled={pausingZoneId === group.zoneId}
                            onClick={() => onRequestPauseZone(liveZone)}
                            type="button"
                          >
                            <Icon icon={PauseIcon} size={12} />
                          </button>
                        )
                      ) : null}
                      <button
                        aria-label={t(m.zoneInspectAction)}
                        className="inline-flex size-7 items-center justify-center rounded-lg border border-border bg-app-surface-soft text-app-muted hover:bg-app-hover hover:text-app-ink"
                        data-testid={`ops-canvas-mobile-zone-settings-${group.zoneId}`}
                        data-voice-readonly=""
                        onClick={() => onInspectZone(group.zoneId)}
                        type="button"
                      >
                        <Icon icon={Settings02Icon} size={12} />
                      </button>
                    </div>
                  ) : null}
                </div>

                {validItems.length > 0 ? (
                  <ul className="space-y-1.5 border-t border-border pt-2">
                    {validItems.map((item) => {
                      const roomHref = item.roomId
                        ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(item.roomId)}/chat`
                        : null;
                      return (
                        <li
                          className="flex items-center justify-between gap-2"
                          key={`${group.zoneId}:${item.nodeId}`}
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <CalmStatusDot
                              size="xs"
                              tone={statusToCalmTone(item.status)}
                            />
                            <span className="truncate font-medium text-app-ink">
                              {projectedById.get(item.nodeId)?.title ??
                                item.title}
                            </span>
                          </div>
                          {roomHref ? (
                            <Link
                              className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-lg border border-border bg-app-surface-soft px-2 text-2xs font-medium text-app-ink hover:bg-app-hover"
                              to={roomHref}
                            >
                              <span>{t(m.openRoom)}</span>
                              <Icon icon={ArrowRight01Icon} size={11} />
                            </Link>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function MobileActiveItemsSection({
  activeItems,
  projectedById,
  tenantId,
}: {
  readonly activeItems: readonly OpsCanvasMobileOutlineItem[];
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly tenantId: string;
}) {
  const t = useT();

  return (
    <section
      className="space-y-2"
      data-mobile-section="active_items"
      data-testid="ops-canvas-mobile-section-active-items"
    >
      <h2 className="text-xs font-semibold uppercase tracking-wide text-app-muted">
        {t(m.mobileSectionActive)} ({activeItems.length})
      </h2>
      {activeItems.length === 0 ? (
        <p className="rounded-xl border border-border bg-app-surface px-3 py-2.5 text-xs text-app-muted">
          {t(m.mobileEmptySection)}
        </p>
      ) : (
        <ul className="space-y-2">
          {activeItems.map((item) => {
            const projected = projectedById.get(item.nodeId);
            const roomHref = item.roomId
              ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(item.roomId)}/chat`
              : null;
            return (
              <li
                className="flex items-center justify-between gap-2 rounded-xl border border-border bg-app-surface p-3"
                key={item.nodeId}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <CalmStatusDot
                      size="xs"
                      tone={statusToCalmTone(item.status)}
                    />
                    <span className="truncate text-sm font-medium text-app-ink">
                      {projected?.title ?? item.title}
                    </span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-xs text-app-muted">
                    {projected?.summary ?? item.summary}
                  </p>
                </div>
                {roomHref ? (
                  <Link
                    className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-app-ink hover:bg-app-hover"
                    to={roomHref}
                  >
                    <span>{t(m.openRoom)}</span>
                    <Icon icon={ArrowRight01Icon} size={12} />
                  </Link>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function MobileAutoHandoffsSection({
  geometries,
  handoffWires,
  nodes,
  onOpenHandoffApproval,
  onRequestCutHandoffWire,
  onToggleHandoffWireEnabled,
  projectedById,
  readOnly,
  togglingWireId,
}: Pick<
  OpsCanvasMobileOutlineProps,
  | "geometries"
  | "handoffWires"
  | "nodes"
  | "onOpenHandoffApproval"
  | "onRequestCutHandoffWire"
  | "onToggleHandoffWireEnabled"
  | "projectedById"
  | "readOnly"
  | "togglingWireId"
>) {
  const t = useT();

  return (
    <section className="space-y-2" data-testid="ops-canvas-mobile-handoffs">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-app-muted">
        {t(m.handoffMobileSectionTitle)} ({handoffWires.length})
      </h2>
      {handoffWires.length === 0 ? (
        <p className="rounded-xl border border-border bg-app-surface px-3 py-2.5 text-xs text-app-muted">
          {t(m.handoffMobileEmpty)}
        </p>
      ) : (
        <ul className="space-y-2">
          {handoffWires.map((wire) => {
            const fromNodeId = resolveWireEndpointNodeId(
              wire.source,
              geometries,
              nodes,
            );
            const toNodeId = resolveWireEndpointNodeId(
              wire.target,
              geometries,
              nodes,
            );
            const sourceTitle = truncateCodePoints(
              (fromNodeId ? projectedById.get(fromNodeId)?.title : null) ??
                (typeof wire.source?.id === "string" ? wire.source.id : ""),
              16,
            );
            const targetTitle = truncateCodePoints(
              (toNodeId ? projectedById.get(toNodeId)?.title : null) ??
                (typeof wire.target?.id === "string" ? wire.target.id : ""),
              16,
            );
            const visualState = deriveHandoffWireVisualState(wire);
            const pendingApproval = safeWirePendingRuns(wire).find(
              (run) =>
                run.status === "awaiting_approval" &&
                Boolean(run.approvalRequestId),
            );

            return (
              <li
                className="space-y-2 rounded-xl border border-border bg-app-surface p-3 text-xs"
                data-testid={`ops-canvas-mobile-handoff-${wire.wireId}`}
                key={wire.wireId}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-1 font-medium text-app-ink">
                    <span className="truncate">{sourceTitle}</span>
                    <Icon
                      className="shrink-0 text-app-muted"
                      icon={ArrowRight01Icon}
                      size={11}
                    />
                    <span className="truncate">{targetTitle}</span>
                  </div>
                  <StatusPill tone={mobileWireTone(visualState)}>
                    {t(mobileWireLabelMessage(visualState))}
                  </StatusPill>
                </div>

                {pendingApproval ? (
                  <p
                    className="line-clamp-2 text-(--app-status-warning-text)"
                    data-testid={`ops-canvas-mobile-handoff-reason-${wire.wireId}`}
                  >
                    {formatHandoffReasonCode(
                      pendingApproval.reasonCode,
                      t,
                      pendingApproval.status,
                    )}
                  </p>
                ) : wire.lastRunReceipt ? (
                  <p
                    className="line-clamp-2 text-app-muted"
                    data-testid={`ops-canvas-mobile-handoff-reason-${wire.wireId}`}
                  >
                    {formatHandoffReasonCode(
                      wire.lastRunReceipt.reasonCode,
                      t,
                      wire.lastRunReceipt.status,
                    )}
                  </p>
                ) : null}

                <div className="flex flex-wrap items-center gap-1.5">
                  {pendingApproval ? (
                    <Button
                      data-testid={`ops-canvas-mobile-handoff-approve-${wire.wireId}`}
                      data-voice-readonly=""
                      onClick={() =>
                        onOpenHandoffApproval(
                          wire,
                          pendingApproval,
                          toNodeId ??
                            `approval:${pendingApproval.approvalRequestId}`,
                        )
                      }
                      size="compact"
                      tone="primary"
                    >
                      {t(m.handoffOpenApprovalCard)}
                    </Button>
                  ) : null}

                  {!readOnly ? (
                    <>
                      <Button
                        data-testid={`ops-canvas-mobile-handoff-toggle-${wire.wireId}`}
                        data-voice-risk={wire.enabled ? "never" : "confirm"}
                        loading={togglingWireId === wire.wireId}
                        onClick={() =>
                          onToggleHandoffWireEnabled(wire, !wire.enabled)
                        }
                        size="compact"
                        tone="secondary"
                      >
                        <Icon
                          icon={wire.enabled ? PauseIcon : PlayIcon}
                          size={12}
                        />
                        <span>
                          {t(
                            wire.enabled
                              ? m.handoffDisableLabel
                              : m.handoffEnableLabel,
                          )}
                        </span>
                      </Button>
                      <Button
                        data-testid={`ops-canvas-mobile-handoff-cut-${wire.wireId}`}
                        data-voice-risk="never"
                        onClick={() => onRequestCutHandoffWire(wire)}
                        size="compact"
                        tone="danger"
                      >
                        <Icon icon={Scissor01Icon} size={12} />
                        <span>{t(m.handoffMobileCutAction)}</span>
                      </Button>
                    </>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function MobileConflictsQueuedSection({
  activeQueueRules,
  cancellingRuleId,
  conflicts,
  onCancelQueueRule,
  onQueueAfter,
  projectedById,
  queuingPairKey,
  readOnly,
  simple,
}: Pick<
  OpsCanvasMobileOutlineProps,
  | "activeQueueRules"
  | "cancellingRuleId"
  | "conflicts"
  | "onCancelQueueRule"
  | "onQueueAfter"
  | "projectedById"
  | "queuingPairKey"
  | "readOnly"
  | "simple"
>) {
  const t = useT();

  return (
    <section className="space-y-2 pb-4">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-app-muted">
        {t(m.mobileSectionConflictsQueued)} (
        {conflicts.length + activeQueueRules.length})
      </h2>
      {conflicts.length === 0 && activeQueueRules.length === 0 ? (
        <p className="rounded-xl border border-border bg-app-surface px-3 py-2.5 text-xs text-app-muted">
          {t(m.mobileEmptySection)}
        </p>
      ) : (
        <div className="space-y-2">
          {conflicts.map((conflict) => {
            const entryA = projectedById.get(conflict.nodeA);
            const entryB = projectedById.get(conflict.nodeB);
            const titleA =
              entryA?.title ?? truncateCodePoints(conflict.nodeA, 22);
            const titleB =
              entryB?.title ?? truncateCodePoints(conflict.nodeB, 22);
            const canQueueBAfterA =
              !readOnly &&
              Boolean(entryA && isCompletableNodeKind(entryA.node.kind));
            const canQueueAAfterB =
              !readOnly &&
              !canQueueBAfterA &&
              Boolean(entryB && isCompletableNodeKind(entryB.node.kind));
            const waitId = canQueueAAfterB ? conflict.nodeB : conflict.nodeA;
            const queuedId = canQueueAAfterB ? conflict.nodeA : conflict.nodeB;
            const waitLabel = canQueueAAfterB ? titleB : titleA;
            const queuedLabel = canQueueAAfterB ? titleA : titleB;
            const pairKey = `${waitId}->${queuedId}`;
            return (
              <div
                className="space-y-2 rounded-xl border border-(--app-status-danger-border) bg-app-surface p-3 text-xs"
                key={conflict.conflictId}
              >
                <div className="flex items-center gap-2 font-medium text-app-ink">
                  <CalmStatusDot size="xs" tone="error" />
                  <span className="min-w-0 truncate">
                    {titleA} · {titleB}
                  </span>
                </div>
                <p className="text-app-muted">
                  {formatConflictReason(conflict.reasonKind, simple, t)}
                </p>
                {canQueueBAfterA || canQueueAAfterB ? (
                  <Button
                    data-testid={`ops-canvas-mobile-conflict-queue-${conflict.conflictId}`}
                    data-voice-risk="confirm"
                    loading={queuingPairKey === pairKey}
                    onClick={() => onQueueAfter(waitId, queuedId)}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon icon={Route01Icon} size={13} />
                    <span>
                      {t(m.conflictQueueAction, {
                        queued: truncateCodePoints(queuedLabel, 12),
                        waitFor: truncateCodePoints(waitLabel, 12),
                      })}
                    </span>
                  </Button>
                ) : null}
              </div>
            );
          })}

          {activeQueueRules.map((rule) => {
            const waitTitle =
              projectedById.get(rule.waitForNodeId)?.title ??
              truncateCodePoints(rule.waitForNodeId, 20);
            const queuedTitle =
              projectedById.get(rule.queuedNodeId)?.title ??
              truncateCodePoints(rule.queuedNodeId, 20);
            return (
              <div
                className="flex items-center justify-between gap-2 rounded-xl border border-border bg-app-surface p-3 text-xs"
                key={rule.ruleId}
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-app-ink">
                    {queuedTitle}
                  </p>
                  <p className="truncate text-app-muted">
                    {t(m.queuedBehind, { target: waitTitle })}
                  </p>
                </div>
                {!readOnly ? (
                  <Button
                    data-voice-risk="confirm"
                    loading={cancellingRuleId === rule.ruleId}
                    onClick={() => onCancelQueueRule(rule.ruleId)}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.cancelQueue)}
                  </Button>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/**
 * Touch-friendly `< 768px` outline enforcing strict Track B3 section priority:
 * (1) `needs_you_approvals` -> (2) `zones` -> (3) `active_items`, followed by
 * Auto-handoffs and Conflicts & Queued with zero horizontal overflow.
 */
export function OpsCanvasMobileOutline({
  actionError,
  activeQueueRules,
  activeZonesById,
  cancellingRuleId,
  conflicts,
  geometries,
  handoffWires,
  isExporting,
  mobileOutline,
  nodes,
  onCancelQueueRule,
  onDismissError,
  onExportCanvas,
  onInspectZone,
  onOpenApproval,
  onOpenHandoffApproval,
  onQueueAfter,
  onRequestCutHandoffWire,
  onRequestPauseZone,
  onResumeZone,
  onToggleHandoffWireEnabled,
  pausingZoneId,
  projectedById,
  queuingPairKey,
  readOnly,
  resumingZoneId,
  simple,
  tenantId,
  togglingWireId,
}: OpsCanvasMobileOutlineProps) {
  const t = useT();
  const location = useLocation();

  const needsYouItems = Array.isArray(mobileOutline.needsYouApprovals)
    ? mobileOutline.needsYouApprovals.filter(
        (item): item is OpsCanvasMobileOutlineApprovalItem =>
          Boolean(
            item && typeof item === "object" && typeof item.nodeId === "string",
          ),
      )
    : [];
  const zoneGroups = Array.isArray(mobileOutline.zones)
    ? mobileOutline.zones.filter(
        (item): item is OpsCanvasMobileOutlineZoneGroup =>
          Boolean(
            item && typeof item === "object" && typeof item.zoneId === "string",
          ),
      )
    : [];
  const activeItems = Array.isArray(mobileOutline.activeItems)
    ? mobileOutline.activeItems.filter(
        (item): item is OpsCanvasMobileOutlineItem =>
          Boolean(
            item && typeof item === "object" && typeof item.nodeId === "string",
          ),
      )
    : [];

  return (
    <div
      className="flex min-h-0 w-full flex-1 flex-col gap-4 overflow-y-auto overflow-x-hidden bg-app-canvas px-4 py-4 md:hidden"
      data-testid="ops-canvas-mobile-outline"
    >
      <header className="flex flex-col gap-3 border-b border-border pb-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h1 className="truncate text-lg font-semibold text-app-ink">
              {t(simple ? m.everydayTitle : m.engineeringTitle)}
            </h1>
            <p className="text-xs text-app-muted">
              {t(m.mobileWideScreenHint)}
            </p>
          </div>
          {!readOnly ? (
            <button
              aria-label={t(m.exportCanvas)}
              className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl border border-border bg-app-surface text-app-ink hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-readonly=""
              disabled={isExporting}
              onClick={onExportCanvas}
              type="button"
            >
              <Icon icon={Download04Icon} size={15} />
            </button>
          ) : null}
        </div>

        <nav
          aria-label={t(m.switchViewAria)}
          className="inline-flex w-fit items-center gap-1 rounded-full border border-border bg-app-surface p-1"
        >
          <Link
            className="rounded-full px-3 py-1 text-xs font-medium text-app-ink hover:bg-app-hover"
            to={location.pathname}
          >
            {t(m.view2d)}
          </Link>
          <span
            aria-current="page"
            className="rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground"
          >
            {t(cm.canvasViewTab)}
          </span>
          <Link
            className="rounded-full px-3 py-1 text-xs font-medium text-app-ink hover:bg-app-hover"
            to="#tower"
          >
            {t(m.view3d)}
          </Link>
        </nav>
      </header>

      {actionError ? (
        <div
          className="flex items-center justify-between gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
          role="alert"
        >
          <span className="min-w-0 flex-1 break-words">
            {formatOpsCanvasError(actionError, t, simple)}
          </span>
          <button
            aria-label={t(m.dismissNotice)}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-app-hover"
            data-voice-close=""
            onClick={onDismissError}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={12} />
          </button>
        </div>
      ) : null}

      <MobileNeedsYouSection
        handoffWires={handoffWires}
        needsYouItems={needsYouItems}
        onOpenApproval={onOpenApproval}
        onOpenHandoffApproval={onOpenHandoffApproval}
        projectedById={projectedById}
      />

      <MobileZonesSection
        activeZonesById={activeZonesById}
        onInspectZone={onInspectZone}
        onRequestPauseZone={onRequestPauseZone}
        onResumeZone={onResumeZone}
        pausingZoneId={pausingZoneId}
        projectedById={projectedById}
        readOnly={readOnly}
        resumingZoneId={resumingZoneId}
        simple={simple}
        tenantId={tenantId}
        zoneGroups={zoneGroups}
      />

      <MobileActiveItemsSection
        activeItems={activeItems}
        projectedById={projectedById}
        tenantId={tenantId}
      />

      <MobileAutoHandoffsSection
        geometries={geometries}
        handoffWires={handoffWires}
        nodes={nodes}
        onOpenHandoffApproval={onOpenHandoffApproval}
        onRequestCutHandoffWire={onRequestCutHandoffWire}
        onToggleHandoffWireEnabled={onToggleHandoffWireEnabled}
        projectedById={projectedById}
        readOnly={readOnly}
        togglingWireId={togglingWireId}
      />

      <MobileConflictsQueuedSection
        activeQueueRules={activeQueueRules}
        cancellingRuleId={cancellingRuleId}
        conflicts={conflicts}
        onCancelQueueRule={onCancelQueueRule}
        onQueueAfter={onQueueAfter}
        projectedById={projectedById}
        queuingPairKey={queuingPairKey}
        readOnly={readOnly}
        simple={simple}
      />
    </div>
  );
}
