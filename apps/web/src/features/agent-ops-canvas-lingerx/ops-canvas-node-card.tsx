import {
  Alert02Icon,
  ArrowRight01Icon,
  BookOpen01Icon,
  BotIcon,
  BubbleChatIcon,
  Cancel01Icon,
  Clock01Icon,
  CubeIcon,
  MessageMultiple01Icon,
  Route01Icon,
  Task01Icon,
} from "@hugeicons/core-free-icons";
import { useInfiniteQuery } from "@tanstack/react-query";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { roomMessagesInfiniteQueryOptions } from "@/features/rooms/bootstrap-queries";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { CanvasFigureBadge } from "./canvas-figure-badge";
import type { CanvasAgentFigureInfo } from "./canvas-figure-sync";
import { canStartCanvasWire } from "./ops-canvas-handoff-model";
import {
  isNodeNeedingAttention,
  statusToCalmTone,
  truncateCodePoints,
} from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasNodeGeometry,
  OpsCanvasNodeKind,
  OpsCanvasNodeStatus,
  OpsCanvasProjectZone,
  OpsCanvasProjectedNode,
} from "./ops-canvas-types";
import { normalizeZoneColor } from "./ops-canvas-zone-model";
import {
  OPS_CANVAS_COMPACT_HEIGHT,
  OPS_CANVAS_COMPACT_WIDTH,
  OPS_CANVAS_DETAIL_HEIGHT,
  OPS_CANVAS_DETAIL_WIDTH,
} from "./ops-canvas-viewport";

export type OpsCanvasSpotlightState =
  | "normal"
  | "active"
  | "connected"
  | "dimmed";

function kindIcon(kind: OpsCanvasNodeKind) {
  switch (kind) {
    case "room":
      return MessageMultiple01Icon;
    case "side_chat":
      return BubbleChatIcon;
    case "agent":
      return BotIcon;
    case "task":
      return Task01Icon;
    case "automation":
      return Clock01Icon;
    case "approval":
      return Alert02Icon;
    default:
      return Task01Icon;
  }
}

function statusPillTone(
  status: OpsCanvasNodeStatus,
): "danger" | "info" | "neutral" | "success" | "warning" {
  switch (status) {
    case "working":
      return "success";
    case "needs_you":
      return "warning";
    case "error":
      return "danger";
    case "waiting":
      return "info";
    case "done":
      return "neutral";
    default:
      return "neutral";
  }
}

function kindLabelMessage(kind: OpsCanvasNodeKind, simple: boolean) {
  switch (kind) {
    case "room":
      return m.kindRoom;
    case "side_chat":
      return m.kindSideChat;
    case "agent":
      return simple ? m.kindAgentEveryday : m.kindAgentEngineering;
    case "task":
      return m.kindTask;
    case "automation":
      return m.kindAutomation;
    case "approval":
      return m.kindApproval;
    default:
      return m.kindTask;
  }
}

function statusLabelMessage(status: OpsCanvasNodeStatus) {
  switch (status) {
    case "working":
      return m.statusWorking;
    case "needs_you":
      return m.statusNeedsYou;
    case "waiting":
      return m.statusWaiting;
    case "done":
      return m.statusDone;
    case "error":
      return m.statusError;
    default:
      return m.statusWaiting;
  }
}

function OpsCanvasRoomMessagesPreview({
  roomId,
  tenantId,
}: {
  readonly roomId: string;
  readonly tenantId: string;
}) {
  const runtime = useOptionalTeamHubRuntime();
  if (!runtime) return null;
  return (
    <OpsCanvasRoomMessagesPreviewBody
      client={runtime.client}
      roomId={roomId}
      tenantId={tenantId}
    />
  );
}

function OpsCanvasRoomMessagesPreviewBody({
  client,
  roomId,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly roomId: string;
  readonly tenantId: string;
}) {
  const t = useT();

  const messagesQuery = useInfiniteQuery({
    ...roomMessagesInfiniteQueryOptions(client, tenantId, roomId),
    enabled: Boolean(tenantId && roomId),
  });

  const recentMessages = (messagesQuery.data?.pages ?? [])
    .flatMap((page) => (Array.isArray(page.items) ? page.items : []))
    .slice(-5);

  return (
    <div
      className="mt-2.5 border-t border-border pt-2"
      data-testid={`ops-canvas-room-preview-${roomId}`}
    >
      {messagesQuery.isLoading ? (
        <p className="text-2xs text-app-muted">{t(m.loadingMessages)}</p>
      ) : recentMessages.length === 0 ? (
        <p className="text-2xs text-app-muted">{t(m.noRecentMessages)}</p>
      ) : (
        <ul className="space-y-1">
          {recentMessages.map((msg) => {
            const author =
              msg.author?.display_name ?? msg.author?.id ?? t(m.kindRoom);
            const snippet = truncateCodePoints(msg.raw_message ?? "", 72);
            return (
              <li
                className="flex items-baseline gap-1.5 text-2xs leading-4"
                key={msg.id}
              >
                <span className="shrink-0 font-semibold text-app-ink">
                  {truncateCodePoints(author, 18)}:
                </span>
                <span className="min-w-0 flex-1 truncate text-app-muted">
                  {snippet || "…"}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export interface OpsCanvasNodeCardProps {
  readonly projected: OpsCanvasProjectedNode;
  readonly geometry: OpsCanvasNodeGeometry;
  readonly compact: boolean;
  readonly selected: boolean;
  readonly spotlightState?: OpsCanvasSpotlightState;
  readonly isWireHoverTarget: boolean;
  readonly isExpandedRoom: boolean;
  readonly readOnly: boolean;
  readonly simple: boolean;
  readonly tenantId: string;
  readonly cancellingRuleId: string | null;
  readonly memberZones?: readonly OpsCanvasProjectZone[];
  readonly agentFigure?: CanvasAgentFigureInfo;
  readonly onInspectFigure?: (nodeId: string) => void;
  readonly onSelect: (nodeId: string) => void;
  readonly onDragPointerDown: (
    nodeId: string,
    event: ReactPointerEvent<HTMLElement>,
  ) => void;
  readonly onPortPointerDown: (
    nodeId: string,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => void;
  readonly onOpenApproval: (nodeId: string) => void;
  readonly onToggleRoomPreview: (nodeId: string) => void;
  readonly onCancelQueueRule: (ruleId: string) => void;
  readonly onInspectZoneContext?: (nodeId: string) => void;
  readonly onHoverChange?: (nodeId: string, hovering: boolean) => void;
  readonly onRegisterElement?: (nodeId: string, el: HTMLElement | null) => void;
}

/**
 * 3-tier semantic zoom card kept on one persistent `<article>` root across
 * compact and detail tiers so hysteresis transitions never unmount focus:
 * - Tier 1 (`compact === true`): 220x56 traffic-light pill
 * - Tier 2 (`compact === false`): 300x144+ detail card + wire port
 * - Tier 3 (single clicked expanded Room): on-demand recent-5-messages preview
 */
export const OpsCanvasNodeCard = memo(function OpsCanvasNodeCard({
  agentFigure,
  cancellingRuleId,
  compact,
  geometry,
  isExpandedRoom,
  isWireHoverTarget,
  memberZones,
  onCancelQueueRule,
  onDragPointerDown,
  onHoverChange,
  onInspectFigure,
  onInspectZoneContext,
  onOpenApproval,
  onPortPointerDown,
  onRegisterElement,
  onSelect,
  onToggleRoomPreview,
  projected,
  readOnly,
  selected,
  simple,
  spotlightState = "normal",
  tenantId,
}: OpsCanvasNodeCardProps) {
  const t = useT();
  const { node } = projected;
  const isNeedsYou = isNodeNeedingAttention(node);
  const isRoomKind = node.kind === "room" || node.kind === "side_chat";
  const roomHref = node.roomId
    ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(node.roomId)}/chat`
    : null;

  const cardElRef = useRef<HTMLElement | null>(null);
  const hadFocusWithinRef = useRef(false);

  const setCardRef = useCallback(
    (el: HTMLElement | null) => {
      cardElRef.current = el;
      onRegisterElement?.(node.id, el);
    },
    [node.id, onRegisterElement],
  );

  const handleCardFocus = useCallback(() => {
    hadFocusWithinRef.current = true;
  }, []);

  const handleCardBlur = useCallback((event: ReactFocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      hadFocusWithinRef.current = false;
    }
  }, []);

  // Preserve keyboard focus inside the card when crossing the detail <-> compact
  // semantic-zoom threshold so focused controls (e.g. wire port) never drop to BODY.
  useLayoutEffect(() => {
    if (!hadFocusWithinRef.current) return;
    const cardEl = cardElRef.current;
    if (!cardEl || typeof document === "undefined") return;
    if (!cardEl.contains(document.activeElement)) {
      const target =
        cardEl.querySelector<HTMLElement>(
          'button:not([disabled]), a[href], [tabindex="0"]',
        ) ?? cardEl;
      target.focus({ preventScroll: true });
    }
  }, [compact]);

  const borderClass = isWireHoverTarget
    ? "border-app-info ring-2"
    : projected.hasConflict || node.status === "error"
      ? "border-(--app-status-danger-border)"
      : isNeedsYou
        ? "border-(--app-status-warning-border)"
        : selected || spotlightState === "active"
          ? "border-app-ink/60 ring-2"
          : spotlightState === "connected"
            ? "shadow-md"
            : "border-border";

  const borderTokenStyle: CSSProperties = isWireHoverTarget
    ? ({
        "--tw-ring-color":
          "color-mix(in oklab, var(--app-info) 30%, transparent)",
      } as CSSProperties)
    : projected.hasConflict || node.status === "error" || isNeedsYou
      ? {}
      : selected || spotlightState === "active"
        ? ({
            "--tw-ring-color":
              "color-mix(in oklab, var(--app-ink) 20%, transparent)",
          } as CSSProperties)
        : spotlightState === "connected"
          ? {
              borderColor:
                "color-mix(in oklab, var(--app-info) 70%, transparent)",
            }
          : {};

  const cardZIndex = isExpandedRoom
    ? undefined
    : spotlightState === "active" || selected
      ? 18
      : spotlightState === "connected"
        ? 12
        : 10;

  const spotlightOpacityClass =
    spotlightState === "dimmed" ? "opacity-55" : "opacity-100";

  if (compact) {
    return (
      <article
        className={cn(
          "absolute flex cursor-grab select-none rounded-2xl border bg-app-surface text-app-ink shadow-sm transition-opacity duration-150 hover:shadow-md active:cursor-grabbing motion-reduce:transition-none",
          borderClass,
          isExpandedRoom ? "z-20" : undefined,
          spotlightOpacityClass,
        )}
        data-ops-node-id={node.id}
        data-ops-node-kind={node.kind}
        data-ops-node-spotlight={spotlightState}
        data-ops-node-status={node.status}
        data-ops-node-tier="compact"
        data-testid={`ops-canvas-node-${node.id}`}
        onBlur={handleCardBlur}
        onFocus={handleCardFocus}
        onPointerDown={(event) => {
          if (readOnly) return;
          onDragPointerDown(node.id, event);
        }}
        onPointerEnter={() => onHoverChange?.(node.id, true)}
        onPointerLeave={() => onHoverChange?.(node.id, false)}
        ref={setCardRef}
        style={{
          ...borderTokenStyle,
          contain: "layout style",
          height: `${OPS_CANVAS_COMPACT_HEIGHT}px`,
          transform: `translate3d(${geometry.x}px, ${geometry.y}px, 0)`,
          width: `${OPS_CANVAS_COMPACT_WIDTH}px`,
          ...(cardZIndex !== undefined ? { zIndex: cardZIndex } : {}),
        }}
        tabIndex={-1}
      >
        <button
          className="flex size-full cursor-grab items-center gap-2.5 rounded-2xl px-3.5 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
          data-voice-readonly=""
          onClick={(event) => {
            event.stopPropagation();
            onSelect(node.id);
            if (isNeedsYou) {
              onOpenApproval(node.id);
            }
          }}
          type="button"
        >
          <CalmStatusDot size="sm" tone={statusToCalmTone(node.status)} />
          {node.kind === "agent" && agentFigure ? (
            <CanvasFigureBadge
              compact
              figureInfo={agentFigure}
              nodeId={node.id}
              title={projected.title}
            />
          ) : null}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-semibold text-app-ink">
              {projected.title}
            </span>
            <span className="block truncate text-2xs text-app-muted">
              {t(kindLabelMessage(node.kind, simple))} ·{" "}
              {t(statusLabelMessage(node.status))}
            </span>
          </span>
        </button>
      </article>
    );
  }

  return (
    <article
      className={cn(
        "absolute flex cursor-grab select-none flex-col justify-between rounded-2xl border bg-app-surface p-3.5 text-app-ink shadow-sm transition-opacity duration-150 hover:shadow-md active:cursor-grabbing motion-reduce:transition-none",
        borderClass,
        isExpandedRoom ? "z-20" : undefined,
        spotlightOpacityClass,
      )}
      data-ops-node-id={node.id}
      data-ops-node-kind={node.kind}
      data-ops-node-spotlight={spotlightState}
      data-ops-node-status={node.status}
      data-ops-node-tier="detail"
      data-testid={`ops-canvas-node-${node.id}`}
      onBlur={handleCardBlur}
      onFocus={handleCardFocus}
      onPointerDown={(event) => {
        if ((event.target as HTMLElement | null)?.closest("button, a, input")) {
          return;
        }
        onSelect(node.id);
        if (readOnly) return;
        onDragPointerDown(node.id, event);
      }}
      onPointerEnter={() => onHoverChange?.(node.id, true)}
      onPointerLeave={() => onHoverChange?.(node.id, false)}
      ref={setCardRef}
      style={{
        ...borderTokenStyle,
        contain: "layout style",
        minHeight: `${OPS_CANVAS_DETAIL_HEIGHT}px`,
        transform: `translate3d(${geometry.x}px, ${geometry.y}px, 0)`,
        width: `${OPS_CANVAS_DETAIL_WIDTH}px`,
        ...(cardZIndex !== undefined ? { zIndex: cardZIndex } : {}),
      }}
      tabIndex={-1}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {node.kind === "agent" && agentFigure ? (
            <CanvasFigureBadge
              figureInfo={agentFigure}
              nodeId={node.id}
              onInspect={onInspectFigure}
              title={projected.title}
            />
          ) : (
            <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-xl border border-border bg-app-surface-soft text-app-ink">
              <Icon icon={kindIcon(node.kind)} size={14} />
            </span>
          )}
          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold leading-5 text-app-ink">
              {projected.title}
            </h3>
            <p className="text-2xs text-app-muted">
              {t(kindLabelMessage(node.kind, simple))}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center">
          <StatusPill tone={statusPillTone(node.status)}>
            {t(statusLabelMessage(node.status))}
          </StatusPill>
        </div>
      </div>

      <p className="mt-1.5 line-clamp-2 text-xs leading-4 text-app-muted">
        {projected.summary}
      </p>

      {memberZones && memberZones.length > 0 ? (
        <div className="mt-1.5 flex items-center">
          <button
            className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-app-surface-soft px-2 py-0.5 text-2xs font-medium text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid={`ops-canvas-node-zone-badge-${node.id}`}
            data-voice-readonly=""
            onClick={(event) => {
              event.stopPropagation();
              onInspectZoneContext?.(node.id);
            }}
            type="button"
          >
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full"
              style={{
                backgroundColor: normalizeZoneColor(memberZones[0]?.color),
              }}
            />
            <Icon className="shrink-0" icon={BookOpen01Icon} size={10} />
            <span className="truncate tabular-nums">
              {memberZones.length === 1
                ? t(m.zoneNodeBadgeSingle, {
                    count: memberZones[0]?.sharedWikiRefs.length ?? 0,
                    title: truncateCodePoints(memberZones[0]?.title ?? "", 18),
                  })
                : t(m.zoneNodeBadgeMulti, {
                    count: memberZones.length,
                    refs: memberZones.reduce(
                      (sum, z) => sum + z.sharedWikiRefs.length,
                      0,
                    ),
                  })}
            </span>
          </button>
        </div>
      ) : null}

      {!simple && (projected.runBadgeId || projected.blockedByCount > 0) ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-2xs text-app-muted">
          {projected.runBadgeId ? (
            <span className="rounded-md border border-border bg-app-surface-soft px-1.5 py-0.5 font-mono">
              {t(m.runBadge, { id: projected.runBadgeId })}
            </span>
          ) : null}
          {projected.blockedByCount > 0 ? (
            <span className="rounded-md border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-1.5 py-0.5 text-(--app-status-warning-text) tabular-nums">
              {t(m.blockedCount, { count: projected.blockedByCount })}
            </span>
          ) : null}
        </div>
      ) : null}

      {projected.activeQueueRule ? (
        <div className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-border bg-app-surface-soft px-2 py-1 text-2xs">
          <span className="flex min-w-0 items-center gap-1 text-app-info">
            <Icon className="shrink-0" icon={Route01Icon} size={11} />
            <span className="truncate">
              {t(m.queuedBehind, {
                target: projected.queuedBehindTitle ?? "",
              })}
            </span>
          </span>
          {!readOnly ? (
            <button
              className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 font-medium text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid={`ops-canvas-cancel-queue-${projected.activeQueueRule.ruleId}`}
              data-voice-risk="confirm"
              disabled={cancellingRuleId === projected.activeQueueRule.ruleId}
              onClick={(event) => {
                event.stopPropagation();
                onCancelQueueRule(projected.activeQueueRule!.ruleId);
              }}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={10} />
              <span>
                {cancellingRuleId === projected.activeQueueRule.ruleId
                  ? t(m.cancellingQueue)
                  : t(m.cancelQueue)}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {isNeedsYou ? (
            <button
              className="inline-flex h-7 items-center gap-1 rounded-full bg-primary px-2.5 text-2xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid={`ops-canvas-handle-${node.id}`}
              data-voice-risk="confirm"
              onClick={(event) => {
                event.stopPropagation();
                onOpenApproval(node.id);
              }}
              type="button"
            >
              <span>{t(m.handleNow)}</span>
            </button>
          ) : null}

          {isRoomKind && node.roomId ? (
            <button
              aria-expanded={isExpandedRoom}
              className="inline-flex h-7 items-center gap-1 rounded-full border border-border bg-app-surface-soft px-2.5 text-2xs font-medium text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid={`ops-canvas-preview-toggle-${node.id}`}
              data-voice-readonly=""
              onClick={(event) => {
                event.stopPropagation();
                onToggleRoomPreview(node.id);
              }}
              type="button"
            >
              <span>
                {isExpandedRoom ? t(m.collapsePreview) : t(m.recentMessages)}
              </span>
            </button>
          ) : null}

          {node.kind === "agent" &&
          agentFigure &&
          onInspectFigure &&
          selected ? (
            <button
              aria-label={t(m.figureInspect3dAria, { title: projected.title })}
              className="inline-flex h-7 items-center gap-1 rounded-full border border-border bg-app-surface-soft px-2.5 text-2xs font-medium text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid={`ops-canvas-inspect-3d-${node.id}`}
              data-voice-readonly=""
              onClick={(event) => {
                event.stopPropagation();
                onInspectFigure(node.id);
              }}
              type="button"
            >
              <Icon icon={CubeIcon} size={11} />
              <span>{t(m.figureInspect3dAction)}</span>
            </button>
          ) : null}

          {roomHref ? (
            <Link
              className="inline-flex h-7 items-center gap-0.5 rounded-full border border-border bg-app-surface px-2.5 text-2xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink"
              onClick={(event) => event.stopPropagation()}
              to={roomHref}
            >
              <span>{t(m.openRoom)}</span>
              <Icon icon={ArrowRight01Icon} size={11} />
            </Link>
          ) : null}
        </div>

        {canStartCanvasWire(node.kind) && !readOnly ? (
          <button
            aria-label={t(m.dragWirePortUnifiedAria, {
              title: projected.title,
            })}
            className="inline-flex size-6 shrink-0 cursor-crosshair items-center justify-center rounded-full border border-app-border-strong bg-app-surface-soft text-app-muted transition-colors hover:border-border-hover hover:bg-app-hover hover:text-app-info focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-ops-port-out={node.id}
            data-testid={`ops-canvas-port-${node.id}`}
            data-voice-risk="confirm"
            onPointerDown={(event) => {
              event.stopPropagation();
              onPortPointerDown(node.id, event);
            }}
            title={t(m.dragWirePortUnifiedHint)}
            type="button"
          >
            <Icon icon={Route01Icon} size={12} />
          </button>
        ) : null}
      </div>

      {isExpandedRoom && isRoomKind && node.roomId ? (
        <OpsCanvasRoomMessagesPreview
          roomId={node.roomId}
          tenantId={tenantId}
        />
      ) : null}
    </article>
  );
});
