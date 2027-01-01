import {
  AlarmClockIcon,
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  BellOffIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  PlayIcon,
  StopIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouTrackingItem,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import {
  ExternalLinkChips,
  formatWakeSource,
} from "@/features/work-items/work-item-external-links";
import { isManagedTaskRunning } from "@/features/work-items/work-item-transitions";
import { workItemsMessages as wm } from "@/features/work-items/work-items.messages";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/date-format";
import { safeDecodeURIComponent } from "@/lib/safe-decode-uri-component";

import { ActorAvatar } from "../members/actor-avatar";
import { CalmStatusDot } from "../calm-status-lingerx/calm-status-dot";
import { SourceJumpLink } from "../source-jump-link";
import { RuntimeFailureDiagnosticsDetails } from "../runtime-status/failure-diagnostics-card";
import { AgentTaskDecisionCard } from "../task-sidebar/agent-task-sidebar/agent-task-decision-card";
import {
  type AgentSidebarSnoozePreset,
  formatCompactFutureTime,
  formatCompactRelativeTime,
} from "../task-sidebar/agent-task-sidebar/agent-task-sidebar-model";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import { workingDuration } from "../working-duration";
import { formatTaskElapsed } from "../working-now";
import { formatLatestActivityStage } from "./action-center-failure-distribution";
import { decisionSnoozeTarget, SnoozePresetBar } from "./action-center-items";
import { DrawerRoomAvatar, roomDisplayName } from "./action-center-room-avatar";
import type {
  ActiveRoomEntry,
  AttentionRoomEntry,
} from "./action-center-summary";
import { actionCenterMessages as m } from "./action-center.messages";
import { liveCenterDismissMessages as dm } from "./live-center-dismiss.messages";
import { liveCenterLayoutMessages as lm } from "./live-center-layout.messages";
import type { LiveCenterWorkItemEntry } from "./live-center-model";
import {
  normalizeAgentIdentityToken,
  resolveLiveCenterRowAgentPresentation,
} from "./live-center-row-meta";
import {
  AgentTaskStatusIcon,
  LIVE_CENTER_ACTION_HEIGHT as ROW_ACTION_HEIGHT,
  LIVE_CENTER_CHIP,
  LIVE_CENTER_CHIP_CLOSE,
  LIVE_CENTER_HOVER_ACTION_FADE,
  LIVE_CENTER_HOVER_ACTION_TRAY,
  LIVE_CENTER_HOVER_ICON_BTN,
  LIVE_CENTER_MONO_META,
  LIVE_CENTER_TOUCH_ACTION_CLUSTER,
  liveCenterRoomChatPath,
  sidebarMessages as tm,
} from "./live-center-ui";
import {
  isExplicitJumpClick,
  resolveTrackingRoomTarget,
} from "./popover-lingerx/activity-popover-types";
import { activityPopoverMessages as pm } from "./popover-lingerx/activity-popover.messages";
import type { SnoozePresetId } from "./use-needs-you-inbox";

export function roomChatHref(
  tenantId: string,
  room: TeamHubRoomListItem,
): string {
  if (room.kind === "thread" && room.parent_room_id && room.root_message_id) {
    return `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(room.parent_room_id)}/chat?thread=${encodeURIComponent(room.root_message_id)}`;
  }
  return `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(room.id)}/chat`;
}

export function roomMessageHref(
  tenantId: string,
  roomId: string,
  messageId?: string,
  roomsById?: ReadonlyMap<string, TeamHubRoomListItem>,
  threadRootId?: string,
): string {
  const decodedRoomId = safeDecodeURIComponent(roomId);
  const decodedMessageId = messageId
    ? safeDecodeURIComponent(messageId)
    : undefined;
  const decodedThreadRootId = threadRootId
    ? safeDecodeURIComponent(threadRootId)
    : undefined;
  const targetRoom = roomsById?.get(decodedRoomId);
  if (
    targetRoom?.kind === "thread" &&
    targetRoom.parent_room_id &&
    targetRoom.root_message_id
  ) {
    const params = new URLSearchParams();
    params.set("thread", targetRoom.root_message_id);
    if (decodedMessageId) params.set("message", decodedMessageId);
    return `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(targetRoom.parent_room_id)}/chat?${params.toString()}`;
  }
  const base = `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(decodedRoomId)}/chat`;
  if (!decodedThreadRootId && !decodedMessageId) return base;
  const params = new URLSearchParams();
  if (decodedThreadRootId) params.set("thread", decodedThreadRootId);
  if (decodedMessageId) params.set("message", decodedMessageId);
  return `${base}?${params.toString()}`;
}

export function decisionMessageHref(
  tenantId: string,
  decision: TeamHubNeedsYouDecisionItem,
  roomsById: ReadonlyMap<string, TeamHubRoomListItem>,
): string {
  return roomMessageHref(
    tenantId,
    decision.room_id,
    decision.message_id,
    roomsById,
  );
}

export function LiveCenterSectionHeader({
  collapsed,
  count,
  icon,
  onToggle,
  title,
}: {
  collapsed?: boolean;
  count?: number;
  icon?: ReactNode;
  onToggle?: () => void;
  title: string;
}) {
  const content = (
    <>
      {icon ? (
        <span className="flex size-4 shrink-0 items-center justify-center">
          {icon}
        </span>
      ) : null}
      <span className="truncate">{title}</span>
      {count !== undefined && count > 0 ? (
        <span className="text-[11px] tabular-nums text-muted-foreground/80">
          {count}
        </span>
      ) : null}
      {onToggle ? (
        <Icon
          className={cn(
            "size-3 shrink-0 transition-opacity",
            collapsed
              ? "opacity-75"
              : "opacity-0 group-hover/section:opacity-100 [@media(hover:none),(pointer:coarse)]:opacity-75",
          )}
          icon={collapsed ? ArrowRight01Icon : ArrowDown01Icon}
          size={12}
        />
      ) : null}
    </>
  );

  if (onToggle) {
    return (
      <button
        aria-expanded={!collapsed}
        className="group/section flex h-7 min-w-0 items-center gap-2 rounded-sm px-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        onClick={onToggle}
        type="button"
      >
        {content}
      </button>
    );
  }

  return (
    <div className="flex h-7 min-w-0 items-center gap-2 px-2 text-xs font-medium text-muted-foreground">
      {content}
    </div>
  );
}

export function LiveCenterFilterChip({
  label,
  onRemove,
}: {
  label: string;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  return (
    <span className={LIVE_CENTER_CHIP}>
      <span className="min-w-0 truncate">{label}</span>
      <button
        aria-label={t(tm.filterRemove, { name: label })}
        className={LIVE_CENTER_CHIP_CLOSE}
        data-voice-risk="never"
        onClick={onRemove}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={11} />
      </button>
    </span>
  );
}

function LiveCenterDraftBadge() {
  const { t } = useTranslation();
  return (
    <span
      className="inline-flex shrink-0 items-center rounded-full border border-border/80 bg-app-surface-soft px-1.5 py-px text-[10px] leading-3.5 font-medium text-foreground/80"
      data-testid="live-center-row-draft"
    >
      {t(pm.draftBadge)}
    </span>
  );
}

/**
 * High-density cross-agent Work Item row mirroring Orca Bot Activity items.
 * Clicking the row opens the interactive popover beside Live Center without
 * switching the middle chat; Cmd/Ctrl+Click or the hover link jumps directly.
 */
export function LiveCenterWorkItemRow({
  currentActorId,
  entry,
  hasDraft = false,
  locale,
  nowMs,
  onCloseItem,
  onDecisionSubmitted,
  onDoneItem,
  onJumpToRoom,
  onKeyDown,
  onOpen,
  onResume,
  onSnooze,
  pending,
  registerRef,
  selected = false,
  tenantId,
}: {
  currentActorId?: string;
  entry: LiveCenterWorkItemEntry;
  hasDraft?: boolean;
  locale: string;
  nowMs: number;
  onCloseItem?: () => void;
  onDecisionSubmitted?: () => void;
  onDoneItem?: () => void;
  onJumpToRoom?: (roomId: string, messageId?: string) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
  onOpen: () => void;
  onResume?: () => void;
  onSnooze?: (preset?: AgentSidebarSnoozePreset, clear?: boolean) => void;
  pending?: boolean;
  registerRef?: (node: HTMLButtonElement | null) => void;
  selected?: boolean;
  tenantId: string;
}) {
  const { t } = useTranslation();
  const { agentActor, decisions, group, item, roomId, roomName, snoozed } =
    entry;
  // Keep "#number title" unique to the primary Open button in name searches.
  const actionLabel = (action: string) =>
    t(lm.rowAction, { action, target: `#${item.number} · ${item.title}` });
  const isClosed = group === "closed";
  const canResume =
    item.state === "waiting" && !item.task_execution && Boolean(onResume);
  const relativeTime = formatCompactRelativeTime(
    item.updated_at,
    nowMs,
    locale,
  );
  const primaryDecision = decisions[0];

  const snoozeItems: ActionMenuItem[] = onSnooze
    ? [
        {
          label: t(tm.snoozeLaterToday),
          onSelect: () => onSnooze("later_today"),
        },
        {
          label: t(tm.snoozeTomorrow),
          onSelect: () => onSnooze("tomorrow"),
        },
        {
          label: t(tm.snoozeNextWeek),
          onSelect: () => onSnooze("next_week"),
        },
        ...(snoozed
          ? [
              {
                label: t(tm.snoozeClear),
                onSelect: () => onSnooze(undefined, true),
                separatorBefore: true,
              },
            ]
          : []),
      ]
    : [];

  const externalLinks = item.external_links ?? [];
  const {
    delegatedCoordinatorName,
    delegatedExecutor,
    delegatedSpecialistId,
    distinctRoomName,
    liveExecutionStartedAt,
    liveExecutionState,
    primaryAgent,
  } = resolveLiveCenterRowAgentPresentation({
    agentActor,
    item,
    roomName,
    runningTask: entry.runningTask,
  });

  const delegationTooltip =
    primaryAgent && delegatedExecutor
      ? t(lm.delegatedExecutionTooltip, {
          executor: delegatedExecutor.display_name,
          owner: primaryAgent.display_name,
        })
      : primaryAgent && delegatedSpecialistId && delegatedCoordinatorName
        ? t(wm.delegatedSpecialistTitle, {
            coordinator: delegatedCoordinatorName,
            specialist: primaryAgent.display_name,
          })
        : undefined;

  const activeExecutorName =
    delegatedExecutor?.display_name ?? primaryAgent?.display_name ?? "";
  const liveExecutionElapsed = liveExecutionStartedAt
    ? formatTaskElapsed(liveExecutionStartedAt, nowMs)
    : undefined;
  const liveExecutionTooltip =
    liveExecutionState === "waiting_for_approval"
      ? activeExecutorName
        ? t(lm.awaitingApprovalByAgentTooltip, { agent: activeExecutorName })
        : t(m.waitingForApprovalBadge)
      : liveExecutionState === "running"
        ? activeExecutorName && liveExecutionElapsed
          ? t(lm.runningByAgentDurationTooltip, {
              agent: activeExecutorName,
              duration: liveExecutionElapsed,
            })
          : activeExecutorName
            ? t(lm.runningByAgentTooltip, { agent: activeExecutorName })
            : liveExecutionElapsed
              ? t(m.runningFor, { duration: liveExecutionElapsed })
              : t(m.runningTaskBadge)
        : undefined;

  const liveExecutionBadge = liveExecutionState ? (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[10px] leading-3.5 font-medium",
        liveExecutionState === "waiting_for_approval"
          ? "bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
          : "bg-(--app-status-success-surface) text-(--app-status-success-text)",
      )}
      data-live-execution={liveExecutionState}
      data-testid={`live-center-work-item-execution-${item.id}`}
      title={liveExecutionTooltip}
    >
      <CalmStatusDot
        halo={false}
        size="xs"
        tone={
          liveExecutionState === "waiting_for_approval"
            ? "attention"
            : "running"
        }
      />
      <span>
        {liveExecutionState === "waiting_for_approval"
          ? t(m.waitingForApprovalBadge)
          : t(m.runningTaskBadge)}
      </span>
    </span>
  ) : null;

  const isTaskRunning = isManagedTaskRunning(item);
  const hasQuickActions =
    canResume ||
    (!isClosed && Boolean(onDoneItem)) ||
    (!isClosed && snoozeItems.length > 0) ||
    (!isClosed && Boolean(onCloseItem)) ||
    Boolean(roomId && onJumpToRoom);

  const targetMessageId =
    roomId && primaryDecision && primaryDecision.room_id === roomId
      ? primaryDecision.message_id
      : roomId && roomId === item.origin_room_id
        ? item.origin_message_id
        : undefined;

  const handleRowClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (isExplicitJumpClick(event) && roomId && onJumpToRoom) {
      event.preventDefault();
      onJumpToRoom(roomId, targetMessageId);
      return;
    }
    onOpen();
  };

  const handleRowAuxClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.button === 1 && roomId && onJumpToRoom) {
      event.preventDefault();
      onJumpToRoom(roomId, targetMessageId);
    }
  };

  return (
    <div
      className={cn(
        "group/item relative flex flex-col gap-1.5 rounded-lg px-2 py-1.5 transition-colors",
        primaryDecision &&
          "border border-border/80 bg-card/85 px-2.5 py-2 hover:border-border-hover",
        selected
          ? "bg-accent ring-1 ring-inset ring-border-hover"
          : "hover:bg-accent focus-within:bg-accent has-[[aria-expanded=true]]:bg-accent",
      )}
      data-item-number={item.number}
      data-popover-selected={selected ? "true" : undefined}
      data-testid={`live-center-work-item-${item.id}`}
      role="listitem"
    >
      <div className="relative flex min-w-0 items-start gap-x-2 gap-y-1.5 [@media(hover:none),(pointer:coarse)]:flex-wrap">
        <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
          <AgentTaskStatusIcon
            group={group}
            muted={snoozed}
            resolution={item.resolution}
          />
        </span>

        <button
          aria-label={t(tm.openItem, {
            number: item.number,
            title: item.title,
          })}
          className="flex min-w-0 flex-1 flex-col gap-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onAuxClick={handleRowAuxClick}
          onClick={handleRowClick}
          onKeyDown={onKeyDown}
          ref={registerRef}
          title={item.title}
          type="button"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-[13px] leading-5 font-medium tracking-[-0.005em]",
                isClosed || snoozed
                  ? "text-muted-foreground"
                  : "text-foreground",
              )}
            >
              {item.title}
            </span>
            {hasDraft ? <LiveCenterDraftBadge /> : null}
            <span
              className={cn(
                "shrink-0 text-[11px] tabular-nums text-muted-foreground/80",
                hasQuickActions &&
                  "group-hover/item:invisible group-focus-within/item:invisible group-has-[[aria-expanded=true]]/item:invisible [@media(hover:none),(pointer:coarse)]:visible!",
              )}
            >
              {entry.snoozedUntil
                ? formatCompactFutureTime(entry.snoozedUntil, nowMs, locale)
                : relativeTime}
            </span>
          </div>

          <div
            className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-4 text-muted-foreground"
            data-testid={`live-center-work-item-meta-${item.id}`}
          >
            {primaryAgent && delegatedExecutor ? (
              <span
                className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 text-foreground/75"
                data-delegated-specialist={delegatedSpecialistId}
                data-testid={`live-center-delegation-${item.id}`}
                title={delegationTooltip}
              >
                <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                  <ActorAvatar
                    actorId={primaryAgent.id}
                    kind="agent"
                    name={primaryAgent.display_name}
                    showTitle={false}
                    size="micro"
                  />
                  <span
                    className="min-w-0 truncate"
                    title={primaryAgent.display_name}
                  >
                    {primaryAgent.display_name}
                  </span>
                </span>
                <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                  <span className="inline-flex min-w-0 items-center gap-1">
                    <span
                      aria-hidden="true"
                      className="shrink-0 text-muted-foreground/65"
                    >
                      →
                    </span>
                    <span className="inline-flex min-w-0 items-center gap-1 rounded bg-muted/75 px-1 py-px text-foreground/85 ring-1 ring-inset ring-border/60 group-hover/item:bg-card/85">
                      <ActorAvatar
                        actorId={delegatedExecutor.id}
                        kind="agent"
                        name={delegatedExecutor.display_name}
                        showTitle={false}
                        size="micro"
                      />
                      <span
                        className="min-w-0 truncate font-medium"
                        title={delegatedExecutor.display_name}
                      >
                        {delegatedExecutor.display_name}
                      </span>
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    className="shrink-0 text-muted-foreground/45"
                  >
                    ·
                  </span>
                  <span
                    className={cn(
                      LIVE_CENTER_MONO_META,
                      "text-muted-foreground/75",
                    )}
                  >
                    #{item.number}
                  </span>
                  {liveExecutionBadge}
                </span>
              </span>
            ) : primaryAgent ? (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                <span
                  className="inline-flex min-w-0 items-center gap-1"
                  data-delegated-specialist={delegatedSpecialistId}
                >
                  <ActorAvatar
                    actorId={primaryAgent.id}
                    kind="agent"
                    name={primaryAgent.display_name}
                    showTitle={false}
                    size="micro"
                  />
                  <span
                    className="min-w-0 truncate text-foreground/75"
                    title={delegationTooltip ?? primaryAgent.display_name}
                  >
                    {primaryAgent.display_name}
                  </span>
                </span>
                <span
                  aria-hidden="true"
                  className="shrink-0 text-muted-foreground/45"
                >
                  ·
                </span>
                <span
                  className={cn(
                    LIVE_CENTER_MONO_META,
                    "text-muted-foreground/75",
                  )}
                >
                  #{item.number}
                </span>
                {liveExecutionBadge}
              </span>
            ) : (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                <span
                  className={cn(
                    LIVE_CENTER_MONO_META,
                    "text-muted-foreground/75",
                  )}
                >
                  #{item.number}
                </span>
                {liveExecutionBadge}
              </span>
            )}
            {distinctRoomName ? (
              <>
                <span
                  aria-hidden="true"
                  className="shrink-0 text-muted-foreground/45"
                >
                  ·
                </span>
                <span
                  className="min-w-0 truncate text-muted-foreground"
                  title={distinctRoomName}
                >
                  {distinctRoomName}
                </span>
              </>
            ) : null}
            {item.wake_source ? (
              <>
                <span
                  aria-hidden="true"
                  className="shrink-0 text-muted-foreground/45"
                >
                  ·
                </span>
                <span className="inline-flex shrink-0 items-center gap-0.5 text-muted-foreground">
                  <Icon icon={Clock01Icon} size={10} />
                  <span>{formatWakeSource(item.wake_source, t)}</span>
                </span>
              </>
            ) : null}
          </div>

          {item.wait_reason ? (
            <p className="line-clamp-2 min-w-0 text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]">
              {item.wait_reason}
            </p>
          ) : null}
        </button>

        {hasQuickActions ? (
          /* Opaque hover/focus quick-action cluster (inline row on touch devices) */
          <span
            className={cn(
              "pointer-events-none absolute -top-[3px] right-0 z-10 flex items-center opacity-0 transition-opacity duration-150 motion-reduce:transition-none",
              LIVE_CENTER_HOVER_ACTION_FADE,
              "group-hover/item:pointer-events-auto group-hover/item:opacity-100",
              "group-focus-within/item:pointer-events-auto group-focus-within/item:opacity-100",
              "group-has-[[aria-expanded=true]]/item:pointer-events-auto group-has-[[aria-expanded=true]]/item:opacity-100",
              LIVE_CENTER_TOUCH_ACTION_CLUSTER,
            )}
            data-testid={`live-center-work-item-actions-${item.id}`}
          >
            <span className={LIVE_CENTER_HOVER_ACTION_TRAY}>
              {canResume ? (
                <button
                  aria-label={actionLabel(t(m.resumeWorkItem))}
                  className={LIVE_CENTER_HOVER_ICON_BTN}
                  disabled={pending}
                  onClick={(event) => {
                    event.stopPropagation();
                    onResume?.();
                  }}
                  title={t(m.resumeWorkItem)}
                  type="button"
                >
                  <Icon icon={PlayIcon} size={11} />
                </button>
              ) : null}
              {!isClosed && onDoneItem ? (
                <button
                  aria-label={actionLabel(t(tm.rowActionDone))}
                  className={LIVE_CENTER_HOVER_ICON_BTN}
                  disabled={pending || isTaskRunning}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (isTaskRunning) return;
                    onDoneItem();
                  }}
                  title={t(tm.rowActionDone)}
                  type="button"
                >
                  <Icon icon={CheckmarkCircle02Icon} size={12} />
                </button>
              ) : null}
              {!isClosed && snoozeItems.length > 0 ? (
                <ActionMenu
                  buttonClassName={LIVE_CENTER_HOVER_ICON_BTN}
                  items={snoozeItems}
                  label={actionLabel(t(tm.rowActionSnooze))}
                  placement="bottom-end"
                  trigger={<Icon icon={AlarmClockIcon} size={12} />}
                />
              ) : null}
              {!isClosed && onCloseItem ? (
                <button
                  aria-label={actionLabel(t(tm.rowActionClose))}
                  className={LIVE_CENTER_HOVER_ICON_BTN}
                  data-voice-close="true"
                  disabled={pending || isTaskRunning}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (isTaskRunning) return;
                    onCloseItem();
                  }}
                  title={t(tm.rowActionClose)}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={11} />
                </button>
              ) : null}
              {roomId && onJumpToRoom ? (
                <button
                  aria-label={actionLabel(
                    roomName && roomName !== item.title && roomName !== roomId
                      ? t(m.openChatAria, { name: roomName })
                      : t(m.openChatAction),
                  )}
                  className={LIVE_CENTER_HOVER_ICON_BTN}
                  onClick={(event) => {
                    event.stopPropagation();
                    const targetMessageId =
                      primaryDecision?.room_id === roomId
                        ? primaryDecision.message_id
                        : roomId === item.origin_room_id
                          ? item.origin_message_id
                          : undefined;
                    onJumpToRoom(roomId, targetMessageId);
                  }}
                  title={t(m.openChatAction)}
                  type="button"
                >
                  <Icon icon={ArrowUpRight01Icon} size={12} />
                </button>
              ) : null}
            </span>
          </span>
        ) : null}
      </div>

      {externalLinks.length > 0 ? (
        <div className="pl-6">
          <ExternalLinkChips links={externalLinks} />
        </div>
      ) : null}

      {primaryDecision && !snoozed ? (
        <div className="pt-0.5">
          <AgentTaskDecisionCard
            currentActorId={
              currentActorId ?? primaryDecision.card.decision_owner?.id ?? ""
            }
            decision={primaryDecision}
            onResolved={onDecisionSubmitted}
            tenantId={tenantId}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Inline Needs-You decision card directly actionable inside Live Center
 * (1-click quick-reply options for questions, Approve/Grant/Decline for gates)
 * plus Snooze/Unsnooze, inline detail expansion, and explicit Open chat link.
 */
export function LiveCenterDecisionCard({
  currentActorId,
  decision,
  hasDraft = false,
  locale,
  onDecisionSubmitted,
  onInspect,
  onJumpToRoom,
  onNavigate,
  onSnooze,
  onUnsnooze,
  pending,
  roomsById,
  selected = false,
  tenantId,
}: {
  currentActorId?: string;
  decision: TeamHubNeedsYouDecisionItem;
  hasDraft?: boolean;
  locale: string;
  onDecisionSubmitted?: () => void;
  onInspect: () => void;
  onJumpToRoom?: (roomId: string, messageId?: string) => void;
  onNavigate: () => void;
  onSnooze?: (preset: SnoozePresetId) => Promise<void>;
  onUnsnooze?: () => Promise<void>;
  pending?: boolean;
  roomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  selected?: boolean;
  tenantId: string;
}) {
  const { t } = useTranslation();
  const requester = decision.card?.requester;
  const snoozeTarget = decisionSnoozeTarget(decision);
  const href = decisionMessageHref(tenantId, decision, roomsById);

  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-xl border bg-card p-2.5 transition-colors",
        selected
          ? "border-border-hover bg-accent/55 ring-1 ring-inset ring-border-hover"
          : "border-border/85 hover:border-border-hover",
      )}
      data-popover-selected={selected ? "true" : undefined}
      data-testid={`live-center-decision-${decision.decision_id}`}
      role="listitem"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 [&>.town-badge]:h-auto! [&>.town-badge]:min-h-[22px]! [&>.town-badge]:max-w-full! [&>.town-badge]:py-0.5! [&>.town-badge]:whitespace-normal!">
        <button
          className="flex min-w-0 flex-auto items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onAuxClick={(event) => {
            if (event.button === 1 && decision.room_id && onJumpToRoom) {
              event.preventDefault();
              onJumpToRoom(decision.room_id, decision.message_id);
            }
          }}
          onClick={(event) => {
            if (
              isExplicitJumpClick(event) &&
              decision.room_id &&
              onJumpToRoom
            ) {
              event.preventDefault();
              onJumpToRoom(decision.room_id, decision.message_id);
              return;
            }
            onInspect();
          }}
          title={decision.card?.title || decision.room_name}
          type="button"
        >
          {requester?.kind === "agent" ? (
            <ActorAvatar
              actorId={requester.id}
              kind="agent"
              name={requester.display_name}
              showTitle={false}
              size="micro"
            />
          ) : null}
          <span className="truncate text-xs font-semibold text-foreground">
            {decision.room_name || requester?.display_name || ""}
          </span>
          {hasDraft ? <LiveCenterDraftBadge /> : null}
        </button>

        {decision.snoozed && decision.snoozed_until ? (
          <StatusPill tone="neutral">
            {t(m.snoozedUntil, {
              time: formatDateTime(decision.snoozed_until, undefined, locale),
            })}
          </StatusPill>
        ) : null}

        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
          {decision.snoozed && onUnsnooze ? (
            <button
              aria-label={t(lm.rowAction, {
                action: t(m.unsnooze),
                target: snoozeTarget,
              })}
              className={`inline-flex ${ROW_ACTION_HEIGHT} items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50`}
              disabled={pending}
              onClick={() => void onUnsnooze()}
              type="button"
            >
              <Icon icon={BellOffIcon} size={11} />
              <span>{t(m.unsnooze)}</span>
            </button>
          ) : onSnooze ? (
            <SnoozePresetBar
              disabled={pending}
              onSnooze={onSnooze}
              targetLabel={snoozeTarget}
            />
          ) : null}

          <SourceJumpLink
            aria-label={t(m.openChatAria, { name: decision.room_name })}
            className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-0.5 rounded-lg border border-border bg-app-surface-soft px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground`}
            onNavigate={onNavigate}
            to={href}
          >
            <span>{t(m.openChatAction)}</span>
            <Icon icon={ArrowUpRight01Icon} size={11} />
          </SourceJumpLink>
        </div>
      </div>

      <AgentTaskDecisionCard
        currentActorId={
          currentActorId ?? decision.card.decision_owner?.id ?? ""
        }
        decision={decision}
        onResolved={onDecisionSubmitted}
        tenantId={tenantId}
      />
    </div>
  );
}

/**
 * Compact live background task row with elapsed pulse, inline Work Item
 * inspection, one-click Stop, and explicit Open chat link.
 */
export function LiveCenterRunningTaskRow({
  hasDraft = false,
  now,
  onInspectWorkItem,
  onJumpToRoom,
  onNavigate,
  onSelectTask,
  onStop,
  originRoomName,
  selected = false,
  stopping,
  task,
  tenantId,
}: {
  hasDraft?: boolean;
  now: number;
  onInspectWorkItem?: (workItemId: string) => void;
  onJumpToRoom?: (roomId: string) => void;
  onNavigate: () => void;
  onSelectTask?: (task: TenantRunningTask) => void;
  onStop?: () => Promise<void> | void;
  originRoomName?: string;
  selected?: boolean;
  stopping?: boolean;
  task: TenantRunningTask;
  tenantId: string;
}) {
  const { t } = useTranslation();
  const elapsed = formatTaskElapsed(task.started_at, now);
  const waitingApproval = task.status === "waiting_for_approval";
  const canInspect = Boolean(
    onSelectTask || (task.work_item_id && onInspectWorkItem),
  );

  const openTaskPopover = (event?: MouseEvent<HTMLButtonElement>) => {
    if (event && isExplicitJumpClick(event) && onJumpToRoom) {
      event.preventDefault();
      onJumpToRoom(task.origin_room_id);
      return;
    }
    if (onSelectTask) {
      onSelectTask(task);
    } else if (task.work_item_id && onInspectWorkItem) {
      onInspectWorkItem(task.work_item_id);
    }
  };

  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-xl border p-2.5 transition-colors",
        selected
          ? "border-border-hover bg-accent/65 ring-1 ring-inset ring-border-hover"
          : "border-border/80 bg-app-surface-soft/50 hover:border-border-hover",
      )}
      data-popover-selected={selected ? "true" : undefined}
      data-testid={`live-center-running-task-${task.task_id}`}
      role="listitem"
    >
      <div className="flex items-start gap-2">
        <CalmStatusDot
          className="mt-1.5"
          size="xs"
          tone={waitingApproval ? "attention" : "running"}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {canInspect ? (
              <button
                className="min-w-0 truncate text-left text-[13px] leading-5 font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                onAuxClick={(event) => {
                  if (event.button === 1 && onJumpToRoom) {
                    event.preventDefault();
                    onJumpToRoom(task.origin_room_id);
                  }
                }}
                onClick={openTaskPopover}
                type="button"
              >
                {task.title}
              </button>
            ) : (
              <span className="min-w-0 truncate text-[13px] leading-5 font-medium text-foreground">
                {task.title}
              </span>
            )}
            {hasDraft ? <LiveCenterDraftBadge /> : null}
            <StatusPill tone={waitingApproval ? "warning" : "success"}>
              {waitingApproval
                ? t(m.waitingForApprovalBadge)
                : elapsed
                  ? t(m.runningFor, { duration: elapsed })
                  : t(m.runningTaskBadge)}
            </StatusPill>
          </div>
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
            {[
              task.assignee_name,
              originRoomName &&
              normalizeAgentIdentityToken(originRoomName) !==
                normalizeAgentIdentityToken(task.assignee_name)
                ? t(m.originRoomLabel, { name: originRoomName })
                : undefined,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          {task.latest_summary ? (
            <p className="mt-1 line-clamp-2 min-w-0 text-xs leading-4 text-app-body [overflow-wrap:anywhere]">
              {task.latest_summary}
            </p>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border/50 pt-1.5">
        <div>
          {onStop ? (
            <button
              aria-label={t(m.stopTaskAria, { title: task.title })}
              className={`inline-flex ${ROW_ACTION_HEIGHT} items-center gap-1 rounded-lg border border-border bg-card px-2 text-[11px] font-medium text-foreground transition-colors hover:border-(--app-status-danger-border) hover:bg-(--app-status-danger-surface) hover:text-(--app-status-danger-text) disabled:opacity-50`}
              data-voice-risk="confirm"
              disabled={stopping}
              onClick={() => void onStop()}
              type="button"
            >
              <Icon icon={StopIcon} size={11} />
              <span>{stopping ? t(m.stoppingRun) : t(m.stopRun)}</span>
            </button>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          {canInspect ? (
            <button
              className={`inline-flex ${ROW_ACTION_HEIGHT} items-center gap-1 rounded-lg border border-border bg-card px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground`}
              onClick={() => openTaskPopover()}
              type="button"
            >
              <span>{t(m.openTaskDetails)}</span>
            </button>
          ) : null}
          <SourceJumpLink
            aria-label={t(m.openChatAria, {
              name: originRoomName ?? task.origin_room_id,
            })}
            className={`inline-flex ${ROW_ACTION_HEIGHT} items-center gap-0.5 rounded-lg border border-border bg-app-surface-soft px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-app-hover`}
            onNavigate={onNavigate}
            to={liveCenterRoomChatPath(tenantId, task.origin_room_id)}
          >
            <span>{t(m.openChatAction)}</span>
            <Icon icon={ArrowUpRight01Icon} size={11} />
          </SourceJumpLink>
        </div>
      </div>
    </div>
  );
}

/**
 * Compact active Room / Thread run row with live duration, Stop, and Open chat.
 */
export function LiveCenterActiveRoomRow({
  entry,
  hasDraft,
  now,
  onJumpToRoom,
  onNavigate,
  onSelectRoom,
  onStopRoom,
  selectedTargetKey,
  sinceByRoomId,
  stoppingRoomIds,
  tenantId,
}: {
  entry: ActiveRoomEntry;
  hasDraft?: (key: string) => boolean;
  now: number;
  onJumpToRoom?: (roomId: string) => void;
  onNavigate: () => void;
  onSelectRoom?: (roomId: string, threadId?: string) => void;
  onStopRoom?: (roomId: string) => void;
  selectedTargetKey?: string | null;
  sinceByRoomId: Readonly<Record<string, number>>;
  stoppingRoomIds: ReadonlySet<string>;
  tenantId: string;
}) {
  const { t } = useTranslation();
  const { room, roomRunning, threads } = entry;
  const name = roomDisplayName(room);
  const duration = roomRunning
    ? workingDuration(sinceByRoomId[room.id], now)
    : undefined;
  const preview = room.latest_message
    ? markdownPlainText(room.latest_message.raw_message)
    : t(m.noLatestMessage);
  const stopping = stoppingRoomIds.has(room.id);
  const roomKey = `active_room:${room.id}`;
  const selected = selectedTargetKey === roomKey;
  const roomHasDraft = Boolean(hasDraft?.(roomKey));

  const mainContent = (
    <div className="flex min-w-0 items-start gap-2">
      <DrawerRoomAvatar room={room} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate text-[13px] leading-5 font-medium text-foreground">
            {name}
          </span>
          {roomHasDraft ? <LiveCenterDraftBadge /> : null}
          {room.kind === "thread" ? (
            <StatusPill tone="neutral">{t(m.threadBadge)}</StatusPill>
          ) : null}
          <StatusPill tone="info">
            {roomRunning
              ? duration
                ? t(m.workingFor, { duration: duration.short })
                : t(m.workingNow)
              : t(m.threadActiveBadge)}
          </StatusPill>
        </div>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">
          {preview}
        </p>
      </div>
    </div>
  );

  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-xl border p-2.5 transition-colors",
        selected
          ? "border-border-hover bg-accent/65 ring-1 ring-inset ring-border-hover"
          : "border-border/80 bg-app-surface-soft/50 hover:border-border-hover",
      )}
      data-popover-selected={selected ? "true" : undefined}
      data-testid={`live-center-active-room-${room.id}`}
      role="listitem"
    >
      {onSelectRoom ? (
        <button
          className="w-full min-w-0 rounded-md text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onAuxClick={(event) => {
            if (event.button === 1 && onJumpToRoom) {
              event.preventDefault();
              onJumpToRoom(room.id);
            }
          }}
          onClick={(event) => {
            if (isExplicitJumpClick(event) && onJumpToRoom) {
              event.preventDefault();
              onJumpToRoom(room.id);
              return;
            }
            onSelectRoom(room.id);
          }}
          type="button"
        >
          {mainContent}
        </button>
      ) : (
        mainContent
      )}

      <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border/50 pt-1.5">
        {roomRunning && onStopRoom ? (
          <button
            aria-label={t(m.stopRunAria, { name })}
            className={`inline-flex ${ROW_ACTION_HEIGHT} items-center gap-1 rounded-lg border border-border bg-card px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50`}
            data-voice-risk="confirm"
            disabled={stopping}
            onClick={() => onStopRoom(room.id)}
            type="button"
          >
            <Icon icon={StopIcon} size={11} />
            <span>{stopping ? t(m.stoppingRun) : t(m.stopRun)}</span>
          </button>
        ) : null}
        <SourceJumpLink
          aria-label={t(m.openChatAria, { name })}
          className={`inline-flex ${ROW_ACTION_HEIGHT} items-center gap-0.5 rounded-lg border border-border bg-card px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-app-hover`}
          onNavigate={onNavigate}
          to={roomChatHref(tenantId, room)}
        >
          <span>{t(m.openChatAction)}</span>
          <Icon icon={ArrowUpRight01Icon} size={11} />
        </SourceJumpLink>
      </div>

      {threads.length > 0 ? (
        <ul className="space-y-1.5 border-t border-border/50 pt-1.5 pl-3">
          {threads.map((thread) => {
            const threadName = roomDisplayName(thread);
            const threadDuration = workingDuration(
              sinceByRoomId[thread.id],
              now,
            );
            const threadStopping = stoppingRoomIds.has(thread.id);
            return (
              <li
                className={cn(
                  "flex items-center justify-between gap-2 rounded-lg px-2 py-1.5",
                  selectedTargetKey === `active_room:${thread.id}`
                    ? "bg-accent ring-1 ring-inset ring-border-hover"
                    : "bg-card/65",
                )}
                key={thread.id}
              >
                <div className="min-w-0 flex-1">
                  {onSelectRoom ? (
                    <button
                      className="flex min-w-0 flex-wrap items-center gap-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      onAuxClick={(event) => {
                        if (event.button === 1 && onJumpToRoom) {
                          event.preventDefault();
                          onJumpToRoom(thread.id);
                        }
                      }}
                      onClick={(event) => {
                        if (isExplicitJumpClick(event) && onJumpToRoom) {
                          event.preventDefault();
                          onJumpToRoom(thread.id);
                          return;
                        }
                        onSelectRoom(room.id, thread.id);
                      }}
                      type="button"
                    >
                      <span className="truncate text-xs font-medium text-foreground">
                        {threadName}
                      </span>
                      <StatusPill tone="info">
                        {threadDuration
                          ? t(m.workingFor, { duration: threadDuration.short })
                          : t(m.workingNow)}
                      </StatusPill>
                    </button>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="truncate text-xs font-medium text-foreground">
                        {threadName}
                      </span>
                      <StatusPill tone="info">
                        {threadDuration
                          ? t(m.workingFor, { duration: threadDuration.short })
                          : t(m.workingNow)}
                      </StatusPill>
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {onStopRoom ? (
                    <button
                      aria-label={t(m.stopRunAria, { name: threadName })}
                      className={`inline-flex ${ROW_ACTION_HEIGHT} items-center gap-1 rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground hover:bg-app-hover disabled:opacity-50`}
                      data-voice-risk="confirm"
                      disabled={threadStopping}
                      onClick={() => onStopRoom(thread.id)}
                      type="button"
                    >
                      <Icon icon={StopIcon} size={10} />
                      <span>
                        {threadStopping ? t(m.stoppingRun) : t(m.stopRun)}
                      </span>
                    </button>
                  ) : null}
                  <SourceJumpLink
                    aria-label={t(m.openChatAria, { name: threadName })}
                    className={`inline-flex ${ROW_ACTION_HEIGHT} items-center gap-0.5 rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground hover:bg-app-hover`}
                    onNavigate={onNavigate}
                    to={roomChatHref(tenantId, thread)}
                  >
                    <span>{t(m.openRoom)}</span>
                    <Icon icon={ArrowRight01Icon} size={10} />
                  </SourceJumpLink>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

const EMPTY_DISMISSING_RUN_IDS: ReadonlySet<string> = new Set();

/**
 * Attention row for failed Room/Thread runs (with structured failure
 * diagnostics, single Dismiss, & View logs) and unread @mentions (with
 * in-place Mark read).
 */
export function LiveCenterAttentionRoomRow({
  canMarkRead,
  dismissingAllFailed = false,
  dismissingRunIds = EMPTY_DISMISSING_RUN_IDS,
  entry,
  hasDraft,
  markingReadRoomIds,
  onDismissFailedRun,
  onJumpToRoom,
  onMarkRead,
  onNavigate,
  onOpenFailedRunLogs,
  onSelectAttention,
  selectedTargetKey,
  tenantId,
}: {
  canMarkRead: (room: TeamHubRoomListItem) => boolean;
  dismissingAllFailed?: boolean;
  dismissingRunIds?: ReadonlySet<string>;
  entry: AttentionRoomEntry;
  hasDraft?: (key: string) => boolean;
  markingReadRoomIds: ReadonlySet<string>;
  onDismissFailedRun?: (runId: string) => void;
  onJumpToRoom?: (roomId: string) => void;
  onMarkRead: (room: TeamHubRoomListItem) => void;
  onNavigate: () => void;
  onOpenFailedRunLogs: (
    failedRun: TenantFailedRoomRun,
    targetHref?: string,
  ) => void;
  onSelectAttention?: (roomId: string, threadId?: string) => void;
  selectedTargetKey?: string | null;
  tenantId: string;
}) {
  const { t } = useTranslation();
  const { failed, failedRun, mentions, room, threads } = entry;
  const name = roomDisplayName(room);
  const href = roomChatHref(tenantId, room);
  const marking = markingReadRoomIds.has(room.id);
  const dismissRunId = failed && failedRun?.run_id ? failedRun.run_id : null;
  const dismissing =
    dismissingAllFailed ||
    Boolean(dismissRunId && dismissingRunIds.has(dismissRunId));
  const attentionKey = `attention_room:${room.id}`;
  const selected = selectedTargetKey === attentionKey;
  const attentionHasDraft = Boolean(hasDraft?.(attentionKey));

  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-xl border bg-card p-2.5 transition-colors",
        selected
          ? "border-border-hover bg-accent/55 ring-1 ring-inset ring-border-hover"
          : "border-border/80 hover:border-border-hover",
      )}
      data-popover-selected={selected ? "true" : undefined}
      data-testid={`live-center-attention-room-${room.id}`}
      role="listitem"
    >
      <div className="flex items-start gap-2">
        <DrawerRoomAvatar room={room} />
        <div className="min-w-0 flex-1">
          {onSelectAttention ? (
            <button
              className="flex w-full min-w-0 flex-wrap items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onAuxClick={(event) => {
                if (event.button === 1 && onJumpToRoom) {
                  event.preventDefault();
                  onJumpToRoom(room.id);
                }
              }}
              onClick={(event) => {
                if (isExplicitJumpClick(event) && onJumpToRoom) {
                  event.preventDefault();
                  onJumpToRoom(room.id);
                  return;
                }
                onSelectAttention(room.id);
              }}
              type="button"
            >
              <span className="truncate text-[13px] leading-5 font-medium text-foreground">
                {name}
              </span>
              {attentionHasDraft ? <LiveCenterDraftBadge /> : null}
              {failed ? (
                <StatusPill tone="danger">{t(m.runFailed)}</StatusPill>
              ) : null}
              {mentions > 0 ? (
                <StatusPill tone="warning">
                  {t(m.unreadMentions, { count: mentions })}
                </StatusPill>
              ) : null}
            </button>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[13px] leading-5 font-medium text-foreground">
                {name}
              </span>
              {failed ? (
                <StatusPill tone="danger">{t(m.runFailed)}</StatusPill>
              ) : null}
              {mentions > 0 ? (
                <StatusPill tone="warning">
                  {t(m.unreadMentions, { count: mentions })}
                </StatusPill>
              ) : null}
            </div>
          )}
          {failedRun ? (
            <div className="mt-1.5">
              <RuntimeFailureDiagnosticsDetails
                agentDisplayName={failedRun.agent_display_name}
                attemptCount={failedRun.attempt_count}
                compact
                failedAt={failedRun.failed_at}
                failure={failedRun.failure}
                latestActivity={formatLatestActivityStage(
                  failedRun.latest_activity,
                  t,
                )}
                onViewLogs={() => onOpenFailedRunLogs(failedRun, href)}
                roomId={failedRun.room_id}
                roomName={name}
                runId={failedRun.run_id}
                statusRoomId={failedRun.status_room_id}
                visibilityKind={failedRun.visibility_kind}
              />
            </div>
          ) : room.latest_message ? (
            <p className="mt-0.5 truncate text-xs text-muted-foreground">
              {markdownPlainText(room.latest_message.raw_message)}
            </p>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border/50 pt-1.5">
        {dismissRunId && onDismissFailedRun ? (
          <button
            aria-label={t(dm.dismissFailedRunAria, { name })}
            className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground disabled:opacity-50`}
            data-dismiss-run-id={dismissRunId}
            data-testid="dismiss-failed-run-button"
            data-voice-risk="confirm"
            disabled={dismissing}
            onClick={() => onDismissFailedRun(dismissRunId)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={11} />
            <span>
              {dismissing ? t(dm.dismissingFailedRun) : t(dm.dismissFailedRun)}
            </span>
          </button>
        ) : null}
        {mentions > 0 && canMarkRead(room) ? (
          <button
            aria-label={t(m.markAsReadAria, { name })}
            className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50`}
            disabled={marking}
            onClick={() => onMarkRead(room)}
            type="button"
          >
            <Icon icon={Tick02Icon} size={11} />
            <span>{marking ? t(m.markingAsRead) : t(m.markAsRead)}</span>
          </button>
        ) : null}
        <SourceJumpLink
          aria-label={t(m.openChatAria, { name })}
          className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-0.5 rounded-lg border border-border bg-app-surface-soft px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-app-hover`}
          onNavigate={onNavigate}
          to={href}
        >
          <span>{t(m.openChatAction)}</span>
          <Icon icon={ArrowUpRight01Icon} size={11} />
        </SourceJumpLink>
      </div>

      {threads.length > 0 ? (
        <ul className="space-y-1.5 border-t border-border/50 pt-1.5 pl-3">
          {threads.map((child) => {
            const childName = roomDisplayName(child.room);
            const childHref = roomChatHref(tenantId, child.room);
            const childMarking = markingReadRoomIds.has(child.room.id);
            const childDismissRunId =
              child.failed && child.failedRun?.run_id
                ? child.failedRun.run_id
                : null;
            const childDismissing =
              dismissingAllFailed ||
              Boolean(
                childDismissRunId && dismissingRunIds.has(childDismissRunId),
              );
            return (
              <li
                className="flex flex-col gap-1.5 rounded-lg bg-app-surface-soft/60 px-2 py-1.5"
                key={child.room.id}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  {onSelectAttention ? (
                    <button
                      className="flex min-w-0 flex-wrap items-center gap-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      onAuxClick={(event) => {
                        if (event.button === 1 && onJumpToRoom) {
                          event.preventDefault();
                          onJumpToRoom(child.room.id);
                        }
                      }}
                      onClick={(event) => {
                        if (isExplicitJumpClick(event) && onJumpToRoom) {
                          event.preventDefault();
                          onJumpToRoom(child.room.id);
                          return;
                        }
                        onSelectAttention(room.id, child.room.id);
                      }}
                      type="button"
                    >
                      <span className="truncate text-xs font-medium text-foreground">
                        {childName}
                      </span>
                      {child.failed ? (
                        <StatusPill tone="danger">{t(m.runFailed)}</StatusPill>
                      ) : null}
                      {child.mentions > 0 ? (
                        <StatusPill tone="warning">
                          {t(m.unreadMentions, { count: child.mentions })}
                        </StatusPill>
                      ) : null}
                    </button>
                  ) : (
                    <div className="flex min-w-0 flex-wrap items-center gap-1">
                      <span className="truncate text-xs font-medium text-foreground">
                        {childName}
                      </span>
                      {child.failed ? (
                        <StatusPill tone="danger">{t(m.runFailed)}</StatusPill>
                      ) : null}
                      {child.mentions > 0 ? (
                        <StatusPill tone="warning">
                          {t(m.unreadMentions, { count: child.mentions })}
                        </StatusPill>
                      ) : null}
                    </div>
                  )}
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    {childDismissRunId && onDismissFailedRun ? (
                      <button
                        aria-label={t(dm.dismissFailedRunAria, {
                          name: childName,
                        })}
                        className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 text-[11px] font-medium text-muted-foreground hover:bg-app-hover hover:text-foreground disabled:opacity-50`}
                        data-dismiss-run-id={childDismissRunId}
                        data-testid={`dismiss-failed-thread-run-${child.room.id}`}
                        data-voice-risk="confirm"
                        disabled={childDismissing}
                        onClick={() => onDismissFailedRun(childDismissRunId)}
                        type="button"
                      >
                        <Icon icon={Cancel01Icon} size={10} />
                        <span>
                          {childDismissing
                            ? t(dm.dismissingFailedRun)
                            : t(dm.dismissFailedRun)}
                        </span>
                      </button>
                    ) : null}
                    {child.mentions > 0 && canMarkRead(child.room) ? (
                      <button
                        aria-label={t(m.markAsReadAria, { name: childName })}
                        className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground hover:bg-app-hover disabled:opacity-50`}
                        disabled={childMarking}
                        onClick={() => onMarkRead(child.room)}
                        type="button"
                      >
                        <Icon icon={Tick02Icon} size={10} />
                        <span>
                          {childMarking ? t(m.markingAsRead) : t(m.markAsRead)}
                        </span>
                      </button>
                    ) : null}
                    <SourceJumpLink
                      aria-label={t(m.openChatAria, { name: childName })}
                      className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-0.5 rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground hover:bg-app-hover`}
                      onNavigate={onNavigate}
                      to={childHref}
                    >
                      <span>{t(m.openRoom)}</span>
                      <Icon icon={ArrowRight01Icon} size={10} />
                    </SourceJumpLink>
                  </div>
                </div>
                {child.failedRun ? (
                  <RuntimeFailureDiagnosticsDetails
                    agentDisplayName={child.failedRun.agent_display_name}
                    attemptCount={child.failedRun.attempt_count}
                    compact
                    failedAt={child.failedRun.failed_at}
                    failure={child.failedRun.failure}
                    latestActivity={formatLatestActivityStage(
                      child.failedRun.latest_activity,
                      t,
                    )}
                    onViewLogs={() =>
                      onOpenFailedRunLogs(child.failedRun!, childHref)
                    }
                    roomId={child.failedRun.room_id}
                    roomName={childName}
                    runId={child.failedRun.run_id}
                    statusRoomId={child.failedRun.status_room_id}
                    visibilityKind={child.failedRun.visibility_kind}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

interface TrackingSourceTarget {
  external: boolean;
  href: string;
  label: string;
}

const TRACKING_WIKI_COLLECTIONS = new Set([
  "adrs",
  "clients",
  "contacts",
  "ideas",
  "projects",
  "runbooks",
  "topics",
]);

function extractCalendarDate(raw: string): string | undefined {
  const match = /\b(\d{4}-\d{2}-\d{2})\b/.exec(raw);
  if (!match?.[1]) return undefined;
  const candidate = match[1];
  const [year, month, day] = candidate.split("-").map(Number) as [
    number,
    number,
    number,
  ];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined;
  }
  return candidate;
}

function libraryDayHref(tenantId: string, date?: string): string {
  const base = `/t/${encodeURIComponent(tenantId)}/library/day`;
  return date ? `${base}?date=${encodeURIComponent(date)}` : base;
}

function safeSameTenantInternalPath(
  raw: string,
  tenantId: string,
): string | null {
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("..")) {
    return null;
  }
  const encodedTenant = encodeURIComponent(tenantId);
  const rawPrefix = `/t/${tenantId}/`;
  const encodedPrefix = `/t/${encodedTenant}/`;
  if (raw.startsWith(rawPrefix)) {
    return `${encodedPrefix}${raw.slice(rawPrefix.length)}`;
  }
  if (raw.startsWith(encodedPrefix)) {
    return raw;
  }
  if (raw.startsWith("/rooms/")) {
    return `/t/${encodedTenant}${raw}`;
  }
  return null;
}

export function resolveTrackingItemSourceLink(
  sourceRef: string | undefined,
  tenantId: string,
  roomsById?: ReadonlyMap<string, TeamHubRoomListItem>,
): TrackingSourceTarget | null {
  const raw = sourceRef?.trim();
  if (!raw) return null;

  // Share the single canonical room/thread/tenant parser with Activity Popover
  // so list jumps and popover replies/links stay 100% consistent: cross-tenant
  // links and malformed/conflicting `?thread=` parameters are rejected outright
  // (never falling back to `/library/remembered` or a parent Room), child
  // thread Room IDs map to canonical thread links, and `?m=` is preserved.
  const strictRoomTarget = resolveTrackingRoomTarget(raw, roomsById, tenantId);
  if (strictRoomTarget) {
    if (strictRoomTarget.kind === "invalid_target") {
      return null;
    }
    if (strictRoomTarget.kind === "resolved") {
      const targetRoom = roomsById?.get(strictRoomTarget.roomId);
      return {
        external: false,
        href: roomMessageHref(
          tenantId,
          strictRoomTarget.roomId,
          strictRoomTarget.messageId,
          roomsById,
          strictRoomTarget.threadRootId,
        ),
        label: targetRoom ? roomDisplayName(targetRoom) : raw,
      };
    }
    const parentRoom = roomsById?.get(strictRoomTarget.parentRoomId);
    return {
      external: false,
      href: roomMessageHref(
        tenantId,
        strictRoomTarget.parentRoomId,
        strictRoomTarget.messageId,
        roomsById,
        strictRoomTarget.threadRootId,
      ),
      label: parentRoom ? roomDisplayName(parentRoom) : raw,
    };
  }

  // Reject any non-room cross-tenant internal path (`/t/<other>/...`) outright
  // instead of falling back to `/library/remembered`.
  const anyTenantPathMatch = /^\/t\/([^/?#]+)\//i.exec(raw);
  if (
    anyTenantPathMatch?.[1] &&
    safeDecodeURIComponent(anyTenantPathMatch[1]) !== tenantId
  ) {
    return null;
  }

  const documentMatch =
    /^(?:teamhub:\/\/documents\/|document:\/\/)([^/?#]+)(?:\/versions\/([^/?#]+))?/i.exec(
      raw,
    );
  if (documentMatch?.[1]) {
    const documentId = safeDecodeURIComponent(documentMatch[1]);
    return {
      external: false,
      href: `/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(documentId)}`,
      label: raw,
    };
  }

  const workItemMatch =
    /^(?:teamhub:\/\/work-items\/|work[_-]item:)([^/?#]+)$/i.exec(raw);
  if (workItemMatch?.[1]) {
    const workItemId = safeDecodeURIComponent(workItemMatch[1]);
    return {
      external: false,
      href: `/t/${encodeURIComponent(tenantId)}/work-items/${encodeURIComponent(workItemId)}`,
      label: raw,
    };
  }

  const teamHubPocketNoteMatch =
    /^teamhub:\/\/pocket-notes\/(\d{4}-\d{2}-\d{2})/i.exec(raw);
  if (teamHubPocketNoteMatch?.[1]) {
    const date = extractCalendarDate(teamHubPocketNoteMatch[1]);
    return {
      external: false,
      href: libraryDayHref(tenantId, date),
      label: raw,
    };
  }

  const teamHubMemoryMatch =
    /^teamhub:\/\/memory\/(daily|weekly)(?:\/([^/?#]+))?/i.exec(raw);
  if (teamHubMemoryMatch?.[1]) {
    if (teamHubMemoryMatch[1].toLowerCase() === "weekly") {
      return {
        external: false,
        href: `/t/${encodeURIComponent(tenantId)}/library/week`,
        label: raw,
      };
    }
    const date = extractCalendarDate(teamHubMemoryMatch[2] ?? raw);
    return {
      external: false,
      href: libraryDayHref(tenantId, date),
      label: raw,
    };
  }

  const evidenceSessionMatch =
    /^(?:[^/?#]+\/)?evidence\/(\d{4}-\d{2}-\d{2})\/sessions\/(.+?)(?:\.md)?$/i.exec(
      raw,
    );
  if (evidenceSessionMatch?.[1] && evidenceSessionMatch[2]) {
    const date = extractCalendarDate(evidenceSessionMatch[1]);
    const sessionTarget = safeDecodeURIComponent(evidenceSessionMatch[2]);
    if (
      sessionTarget.toLowerCase() === "pocket-note" ||
      sessionTarget.toLowerCase().startsWith("recordings/")
    ) {
      return {
        external: false,
        href: libraryDayHref(tenantId, date),
        label: raw,
      };
    }
    const targetRoom = roomsById?.get(sessionTarget);
    if (targetRoom || /^room[_-]/i.test(sessionTarget)) {
      return {
        external: false,
        href: roomMessageHref(tenantId, sessionTarget, undefined, roomsById),
        label: targetRoom ? roomDisplayName(targetRoom) : raw,
      };
    }
    return {
      external: false,
      href: libraryDayHref(tenantId, date),
      label: raw,
    };
  }

  const internalPath = safeSameTenantInternalPath(raw, tenantId);
  if (internalPath) {
    return {
      external: false,
      href: internalPath,
      label: raw,
    };
  }

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return {
          external: true,
          href: parsed.href,
          label: parsed.hostname,
        };
      }
    } catch {
      // Fall through to library destination.
    }
  }

  const meetingIdMatch = /^meeting:([^/?#]+)$/i.exec(raw);
  if (meetingIdMatch?.[1]) {
    const meetingId = safeDecodeURIComponent(meetingIdMatch[1]);
    return {
      external: false,
      href: `/t/${encodeURIComponent(tenantId)}/library/meetings?entry=${encodeURIComponent(meetingId)}`,
      label: raw,
    };
  }

  if (/^Meetings\//i.test(raw)) {
    return {
      external: false,
      href: `/t/${encodeURIComponent(tenantId)}/library?tab=meetings`,
      label: raw,
    };
  }

  if (
    /^(?:pocket_note:|Pocket Notes\/|memory\/pocket-notes\/|Daily\/|memory:daily_report:)/i.test(
      raw,
    )
  ) {
    return {
      external: false,
      href: libraryDayHref(tenantId, extractCalendarDate(raw)),
      label: raw,
    };
  }

  if (/^(?:Weekly\/|memory:weekly_report:)/i.test(raw)) {
    return {
      external: false,
      href: `/t/${encodeURIComponent(tenantId)}/library/week`,
      label: raw,
    };
  }

  const wikiMatch = /^wiki(?:[:/]([a-z-]+))?(?:\/.*)?$/i.exec(raw);
  if (wikiMatch) {
    const collection = wikiMatch[1]?.toLowerCase();
    const base = `/t/${encodeURIComponent(tenantId)}/library/wiki`;
    return {
      external: false,
      href:
        collection && TRACKING_WIKI_COLLECTIONS.has(collection)
          ? `${base}/${encodeURIComponent(collection)}`
          : base,
      label: raw,
    };
  }

  return {
    external: false,
    href: `/t/${encodeURIComponent(tenantId)}/library/remembered`,
    label: raw,
  };
}

function trackingKindLabel(
  kind: TeamHubNeedsYouTrackingItem["kind"],
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (kind) {
    case "question":
      return t(m.trackingKindQuestion);
    case "meeting":
      return t(m.trackingKindMeeting);
    default:
      return t(m.trackingKindTodo);
  }
}

/**
 * Due tracking follow-up row from the Needs You inbox.
 */
export function LiveCenterDueTrackingRow({
  hasDraft = false,
  item,
  locale,
  onJumpToHref,
  onNavigate,
  onSelectTracking,
  onSnooze,
  onUnsnooze,
  pending,
  roomsById,
  selected = false,
  tenantId,
}: {
  hasDraft?: boolean;
  item: TeamHubNeedsYouTrackingItem;
  locale: string;
  onJumpToHref?: (href: string, external: boolean) => void;
  onNavigate?: () => void;
  onSelectTracking?: (item: TeamHubNeedsYouTrackingItem) => void;
  onSnooze?: (preset: SnoozePresetId) => Promise<void>;
  onUnsnooze?: () => Promise<void>;
  pending?: boolean;
  roomsById?: ReadonlyMap<string, TeamHubRoomListItem>;
  selected?: boolean;
  tenantId?: string;
}) {
  const { t } = useTranslation();
  const sourceLink = tenantId
    ? resolveTrackingItemSourceLink(item.source_ref, tenantId, roomsById)
    : null;
  const snoozeTarget = item.content?.trim() || item.id;
  const dueLabel =
    item.due_text ||
    (item.due_at ? formatDateTime(item.due_at, undefined, locale) : "");
  const trackingActionButtonClass = cn(
    "inline-flex items-center gap-1 rounded-lg border border-border bg-app-surface-soft",
    "px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50",
    ROW_ACTION_HEIGHT,
  );
  const trackingSourceLinkClass = cn(
    trackingActionButtonClass,
    "min-w-0 max-w-44",
  );

  const trackingBody = (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        <Icon
          className={cn(
            "shrink-0",
            item.overdue && !item.snoozed
              ? "text-app-danger"
              : "text-app-warning",
          )}
          icon={AlertCircleIcon}
          size={13}
        />
        <StatusPill tone="neutral">
          {trackingKindLabel(item.kind, t)}
        </StatusPill>
        {hasDraft ? <LiveCenterDraftBadge /> : null}
        {item.overdue && !item.snoozed ? (
          <StatusPill tone="danger">{t(m.trackingOverdueBadge)}</StatusPill>
        ) : null}
        {item.snoozed && item.snoozed_until ? (
          <StatusPill tone="neutral">
            {t(m.snoozedUntil, {
              time: formatDateTime(item.snoozed_until, undefined, locale),
            })}
          </StatusPill>
        ) : null}
      </div>
      <p className="mt-1 line-clamp-2 min-w-0 text-[13px] leading-5 font-medium text-foreground [overflow-wrap:anywhere]">
        {item.content}
      </p>
      {dueLabel ? (
        <p className="mt-1 text-[11px] tabular-nums text-muted-foreground">
          {dueLabel}
        </p>
      ) : null}
    </>
  );

  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-xl border bg-card p-2.5 transition-colors",
        selected
          ? "border-border-hover bg-accent/55 ring-1 ring-inset ring-border-hover"
          : "border-border/80 hover:border-border-hover",
      )}
      data-popover-selected={selected ? "true" : undefined}
      data-testid={`live-center-tracking-${item.id}`}
      role="listitem"
    >
      {onSelectTracking ? (
        <button
          className="min-w-0 flex-1 rounded-md text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onAuxClick={(event) => {
            if (event.button === 1 && sourceLink && onJumpToHref) {
              event.preventDefault();
              onJumpToHref(sourceLink.href, sourceLink.external);
            }
          }}
          onClick={(event) => {
            if (isExplicitJumpClick(event) && sourceLink && onJumpToHref) {
              event.preventDefault();
              onJumpToHref(sourceLink.href, sourceLink.external);
              return;
            }
            onSelectTracking(item);
          }}
          type="button"
        >
          {trackingBody}
        </button>
      ) : (
        <div className="min-w-0 flex-1">{trackingBody}</div>
      )}

      {onSnooze || onUnsnooze || sourceLink ? (
        <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border/60 pt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {item.snoozed && onUnsnooze ? (
              <button
                aria-label={t(lm.rowAction, {
                  action: t(m.unsnooze),
                  target: snoozeTarget,
                })}
                className={trackingActionButtonClass}
                disabled={pending}
                onClick={() => void onUnsnooze()}
                type="button"
              >
                <Icon icon={BellOffIcon} size={12} />
                <span>{t(m.unsnooze)}</span>
              </button>
            ) : !item.snoozed && onSnooze ? (
              <SnoozePresetBar
                disabled={pending}
                onSnooze={onSnooze}
                targetLabel={snoozeTarget}
              />
            ) : null}
          </div>
          {sourceLink ? (
            sourceLink.external ? (
              <a
                aria-label={t(m.trackingOpenSourceAria, {
                  content: item.content,
                })}
                className={trackingSourceLinkClass}
                href={sourceLink.href}
                onClick={onNavigate}
                rel="noopener noreferrer"
                target="_blank"
                title={sourceLink.label}
              >
                <span className="truncate">{t(m.trackingOpenSource)}</span>
                <Icon icon={ArrowUpRight01Icon} size={12} />
              </a>
            ) : (
              <SourceJumpLink
                aria-label={t(m.trackingOpenSourceAria, {
                  content: item.content,
                })}
                className={trackingSourceLinkClass}
                onNavigate={onNavigate}
                title={sourceLink.label}
                to={sourceLink.href}
              >
                <span className="truncate">{t(m.trackingOpenSource)}</span>
                <Icon icon={ArrowRight01Icon} size={12} />
              </SourceJumpLink>
            )
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
