import { type CSSProperties, type MouseEvent, useState } from "react";
import { Link } from "react-router";

import { useTheme } from "@/app/theme";
import { isEditableContextMenuTarget } from "@/components/ui/action-menu";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type {
  TeamHubRoomListItem,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { RoomRunningActivityKind } from "../activity-ring-lingerx/activity-ring-classifier";
import type { AgentComputerIdentity } from "../agent-computer-identity";
import { AgentHostTag } from "../agent-computer-badge";
import { useAnotherMeQuiet } from "../another-me-quiet";
import { displayRoomLatestMessage } from "../cards/agent-opening";
import { ActorAvatar } from "../members/actor-avatar";
import { useAgentAvatarRecord } from "../members/actor-avatar-image";
import {
  agentAvatarAppearance,
  resolveAgentAvatarKey,
} from "../members/agent-avatar";
import { roomListMessages } from "../room-list.messages";
import type { ContextMenuPoint } from "../room-nav-actions";
import type { RoomFilterMode } from "../room-unread-filter";
import {
  AnotherMeAddMenuButton,
  AnotherMeCardContextMenu,
  AnotherMeSubItemsTree,
  AnotherMeTreeToggle,
} from "../side-chat/another-me-channels-lingerx/another-me-subitems-tree";
import type { AnotherMeTreeModel } from "../side-chat/another-me-channels-lingerx/another-me-tree-model";
import type { KnownChannelProvider } from "../side-chat/another-me-channels-lingerx/channel-registry";
import type { ChannelVisualStatus } from "../side-chat/another-me-channels-lingerx/use-channel-runtime-status";
import { resolveCollapsedRowSignal } from "../sidebar-stream-lingerx/collapsed-row-signal";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import type { WorkingDuration } from "../working-duration";
import { RoomFailureBadge, RoomRunningTasksBadge } from "../working-now-strip";
import {
  resolveAnotherMeCardContrast,
  resolveQuietRoomRowSignal,
  RoomNeedsYouSignalBadge,
  RoomRowStatus,
  useAnotherMeSubItemsState,
} from "./room-row-signal";

const EMPTY_RUNNING_TASKS: readonly TenantRunningTask[] = [];
const EMPTY_SIDE_CHATS: readonly TeamHubSideChatSummary[] = [];

export interface AnotherMeCardProps {
  accountId?: string;
  active: boolean;
  activeRoomId?: string;
  activityKind?: RoomRunningActivityKind;
  archivingSideChatId?: string | null;
  canCreateSideChat?: boolean;
  channelRooms?: readonly TeamHubRoomListItem[];
  channelStatusByProvider?: ReadonlyMap<
    KnownChannelProvider,
    ChannelVisualStatus
  >;
  clockNow: number;
  computerIdentity?: AgentComputerIdentity;
  creatingSideChat?: boolean;
  duration?: WorkingDuration;
  failed: boolean;
  failedRoomIds?: ReadonlySet<string>;
  failedRun?: TenantFailedRoomRun;
  filterMode?: RoomFilterMode;
  locale: string;
  needsYouCount?: number;
  onArchiveSideChat?: (sideChat: TeamHubSideChatSummary) => void;
  onCloseMobile?: () => void;
  onCreateSideChat?: () => void;
  onMarkRoomRead?: (roomId: string, throughRoomSeq: number) => void;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void;
  onNavigateRoom?: (
    event: MouseEvent<HTMLAnchorElement>,
    roomId: string,
  ) => void;
  relativeNow: number;
  revealSubItemsNonce?: number;
  room: TeamHubRoomListItem;
  runningRoomIds?: ReadonlySet<string>;
  runningTasks?: readonly TenantRunningTask[];
  sideChats?: readonly TeamHubSideChatSummary[];
  tenantId: string;
  threads?: readonly TeamHubRoomListItem[];
  treeModel?: AnotherMeTreeModel;
  working: boolean;
}

/**
 * Stationary Another Me card pinned above the room lists. Pointer tilt and
 * radial glow are omitted so the card stays physically calm with a 120ms
 * surface hover transition and at most one resting right-side signal.
 */
export function AnotherMeCard({
  accountId,
  active,
  activeRoomId,
  activityKind,
  archivingSideChatId,
  canCreateSideChat = false,
  channelRooms = [],
  channelStatusByProvider,
  clockNow,
  computerIdentity,
  creatingSideChat = false,
  duration,
  failed,
  failedRoomIds,
  failedRun,
  filterMode = "all",
  locale,
  needsYouCount = 0,
  onArchiveSideChat,
  onCloseMobile,
  onCreateSideChat,
  onMarkRoomRead,
  onNavigate,
  onNavigateRoom,
  relativeNow,
  revealSubItemsNonce = 0,
  room,
  runningRoomIds,
  runningTasks = EMPTY_RUNNING_TASKS,
  sideChats = EMPTY_SIDE_CHATS,
  tenantId,
  threads = [],
  treeModel: providedTreeModel,
  working,
}: AnotherMeCardProps) {
  const t = useT();
  const { resolved: resolvedTheme } = useTheme();
  const name = actorDisplayName(room.direct_peer, t) || "Another Me";
  const quiet = useAnotherMeQuiet(accountId);
  const agentRecord = useAgentAvatarRecord(room.direct_peer?.id);
  const brand = agentAvatarAppearance(
    resolveAgentAvatarKey({
      actorId: room.direct_peer?.id,
      name,
      storedKey: agentRecord?.avatarKey,
    }),
  ).color;
  const { contrast, darkText } = resolveAnotherMeCardContrast(brand);
  const [hovered, setHovered] = useState(false);
  const [contextAnchor, setContextAnchor] = useState<ContextMenuPoint | null>(
    null,
  );
  const {
    activityLabel,
    activityTitle,
    effectiveFailedIds,
    effectiveRunningIds,
    hasVisibleSubItems,
    isAnotherMeCollapsed,
    showTreeToggle,
    subItemsExpanded,
    toggleSubItems,
    treeModel,
  } = useAnotherMeSubItemsState({
    activeRoomId,
    channelRooms,
    channelStatusByProvider,
    failedRoomIds,
    filterMode,
    locale,
    providedTreeModel,
    relativeNow,
    revealSubItemsNonce,
    room,
    runningRoomIds,
    runningTasks,
    sideChats,
    tenantId,
    threads,
  });

  function handleCardContextMenu(event: MouseEvent<HTMLDivElement>) {
    if (
      event.defaultPrevented ||
      event.shiftKey ||
      isEditableContextMenuTarget(event.target)
    ) {
      return;
    }
    if (window.getSelection()?.toString()) return;
    event.preventDefault();
    const isKeyboard = event.clientX === 0 && event.clientY === 0;
    setContextAnchor(
      isKeyboard ? { x: 24, y: 80 } : { x: event.clientX, y: event.clientY },
    );
  }

  const subItemsListId = `another-me-subitems-${room.id}`;
  const waitingApprovalCount = runningTasks.filter(
    (task) => task.status === "waiting_for_approval",
  ).length;
  const totalNeedsYou = needsYouCount + waitingApprovalCount;
  const unreadCount = Math.max(
    room.unread_message_count,
    room.unread_mention_count,
  );
  const anotherMeCollapsedSignal = isAnotherMeCollapsed
    ? resolveCollapsedRowSignal({
        failedCount:
          (failed || Boolean(failedRun) ? 1 : 0) +
          treeModel.rollup.dangerCount +
          (treeModel.rollup.hasFailedChild && treeModel.rollup.dangerCount === 0
            ? 1
            : 0),
        hasFailed:
          failed ||
          Boolean(failedRun) ||
          treeModel.rollup.hasFailedChild ||
          treeModel.rollup.hasDangerChild,
        hasRunning:
          working ||
          runningTasks.length > 0 ||
          treeModel.rollup.hasRunningChild,
        runningCount:
          (runningTasks.length > 0 ? runningTasks.length : working ? 1 : 0) +
          (treeModel.rollup.hasRunningChild ? 1 : 0),
        unreadCount: unreadCount + treeModel.rollup.unreadCount,
        waitingApprovalCount,
        warningCount: treeModel.rollup.warningCount,
      })
    : null;
  const quietSignal = resolveQuietRoomRowSignal({
    hasFailed: failed || Boolean(failedRun),
    hasRunning: working || runningTasks.length > 0,
    hasTime: Boolean(activityLabel),
    needsYouCount: totalNeedsYou,
    unreadCount,
  });
  const showTrailingNeedsYouBadge =
    !isAnotherMeCollapsed &&
    quietSignal === "needs-you" &&
    runningTasks.length === 0;
  const showTrailingTasksBadge =
    !isAnotherMeCollapsed &&
    (quietSignal === "needs-you" || quietSignal === "running") &&
    runningTasks.length > 0;
  const showTrailingFailureBadge =
    !isAnotherMeCollapsed && quietSignal === "failed" && Boolean(failedRun);
  const showTimeAtRest = isAnotherMeCollapsed
    ? Boolean(activityLabel) && anotherMeCollapsedSignal === null
    : quietSignal === "time";
  const collapsedSignalsWidth = anotherMeCollapsedSignal
    ? anotherMeCollapsedSignal.count !== null
      ? 24
      : 12
    : 0;
  const collapsedPillWidthPx = 40 + collapsedSignalsWidth;
  const dockCollapsedToggleBottomRight = isAnotherMeCollapsed;
  const hasTrailingBadges =
    showTrailingNeedsYouBadge ||
    showTrailingTasksBadge ||
    showTrailingFailureBadge ||
    showTreeToggle;
  const trailingReservePx =
    (showTrailingTasksBadge ? 50 : 0) +
    (showTrailingNeedsYouBadge ? 44 : 0) +
    (showTrailingFailureBadge ? 24 : 0) +
    (showTreeToggle && !dockCollapsedToggleBottomRight
      ? subItemsExpanded
        ? 30
        : collapsedPillWidthPx
      : 0);
  const addActionRightPx = dockCollapsedToggleBottomRight
    ? 8
    : trailingReservePx > 0
      ? trailingReservePx + 10
      : 8;
  const revealFadePx = dockCollapsedToggleBottomRight
    ? 36
    : addActionRightPx + 30;

  return (
    <div className="space-y-1">
      <div
        className="another-me-card group relative flex flex-wrap items-center"
        data-active={active ? "true" : undefined}
        data-am-ink={darkText ? "dark" : "light"}
        data-parent-active={
          !active && treeModel.rollup.hasActiveChild ? "true" : undefined
        }
        data-reveal-room-id={room.id}
        data-row-signal={quietSignal}
        onContextMenu={handleCardContextMenu}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") setHovered(true);
        }}
        onPointerLeave={() => setHovered(false)}
        style={
          {
            "--am-brand": brand,
            "--row-reveal-fade": `${revealFadePx}px`,
            ...(resolvedTheme === "dark"
              ? undefined
              : {
                  "--am-text": darkText
                    ? "var(--app-ink)"
                    : "var(--app-surface)",
                  "--am-sub-opacity": contrast >= 7 ? 0.82 : 1,
                }),
          } as CSSProperties
        }
      >
        <Link
          aria-current={active ? "page" : undefined}
          aria-label={t(roomListMessages.directChatLabel, { name })}
          className="workspace-nav-row another-me-card-link flex min-w-0 flex-1 text-app-ink"
          onClick={onNavigate}
          to={`/t/${tenantId}/rooms/${room.id}/chat`}
        >
          <span className="another-me-card-avatar flex shrink-0 items-center self-stretch">
            <ActorAvatar
              actorId={room.direct_peer?.id}
              animate={hovered || working}
              kind="agent"
              name={name}
              size="card"
            />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1">
              <span
                className={cn(
                  "another-me-card-title min-w-0 truncate text-sm leading-[18px] font-medium text-app-ink",
                  computerIdentity ? "shrink" : "flex-1",
                )}
              >
                {name}
              </span>
              {computerIdentity ? (
                <AgentHostTag
                  identity={computerIdentity}
                  onAccentSurface
                  variant="quiet"
                />
              ) : null}
              {showTimeAtRest && activityLabel ? (
                <span
                  className="another-me-card-sub row-reveal-hide ml-auto shrink-0 text-[11px] leading-4 tabular-nums text-app-muted"
                  data-testid={`room-activity-time-${room.id}`}
                  title={activityTitle}
                >
                  {activityLabel}
                </span>
              ) : null}
            </span>
            <span
              className="another-me-card-sub mt-0.5 block truncate text-xs leading-4 text-app-muted"
              style={
                dockCollapsedToggleBottomRight
                  ? { paddingRight: `${collapsedPillWidthPx + 8}px` }
                  : undefined
              }
            >
              {quiet.label ??
                (room.latest_message
                  ? markdownPlainText(displayRoomLatestMessage(room, t))
                  : t(roomListMessages.personalAgent))}
            </span>
          </span>
          {!isAnotherMeCollapsed &&
          !showTrailingTasksBadge &&
          !showTrailingNeedsYouBadge &&
          !showTrailingFailureBadge ? (
            <RoomRowStatus
              activityKind={activityKind}
              duration={duration}
              failed={failed && !failedRun}
              onAccentSurface={active}
              ringSize="md"
              room={room}
              signal={quietSignal}
              working={working}
            />
          ) : null}
        </Link>
        <div
          className="row-reveal-action z-20 flex items-center"
          style={
            dockCollapsedToggleBottomRight
              ? { right: "8px", top: "9px", translate: "none" }
              : { right: `${addActionRightPx}px` }
          }
        >
          <AnotherMeAddMenuButton
            active={active}
            canCreateSideChat={canCreateSideChat}
            creatingSideChat={creatingSideChat}
            name={name}
            onCloseMobile={onCloseMobile}
            onCreateSideChat={onCreateSideChat}
            tenantId={tenantId}
          />
        </div>
        {hasTrailingBadges ? (
          <div
            className={
              dockCollapsedToggleBottomRight
                ? "absolute right-2 bottom-2 z-10 flex items-center"
                : "relative z-10 flex shrink-0 items-center gap-1 pr-2"
            }
          >
            {showTrailingNeedsYouBadge ? (
              <RoomNeedsYouSignalBadge
                count={totalNeedsYou}
                onSurfaceAccent={active}
                roomName={name}
              />
            ) : null}
            {showTrailingTasksBadge ? (
              <RoomRunningTasksBadge
                now={clockNow}
                onSurfaceAccent={active}
                roomName={name}
                tasks={runningTasks}
              />
            ) : null}
            {showTrailingFailureBadge && failedRun ? (
              <RoomFailureBadge
                accountId={accountId}
                failedRun={failedRun}
                onNavigate={onCloseMobile}
                roomName={name}
                tenantId={tenantId}
              />
            ) : null}
            {showTreeToggle ? (
              <AnotherMeTreeToggle
                activeSurface={active}
                collapsedSignal={anotherMeCollapsedSignal}
                expanded={subItemsExpanded}
                listId={subItemsListId}
                name={name}
                onToggle={toggleSubItems}
                parentSummary={
                  isAnotherMeCollapsed
                    ? {
                        failedCount: failed || Boolean(failedRun) ? 1 : 0,
                        hasRunning: working || runningTasks.length > 0,
                        unreadCount,
                        waitingApprovalCount,
                      }
                    : undefined
                }
                rollup={treeModel.rollup}
                roomId={room.id}
              />
            ) : null}
          </div>
        ) : null}
        <AnotherMeCardContextMenu
          anchorPoint={contextAnchor}
          canCreateSideChat={canCreateSideChat}
          creatingSideChat={creatingSideChat}
          name={name}
          onClose={() => setContextAnchor(null)}
          onCloseMobile={onCloseMobile}
          onCreateSideChat={onCreateSideChat}
          tenantId={tenantId}
        />
      </div>
      {subItemsExpanded && hasVisibleSubItems ? (
        <div data-testid="another-me-subitems">
          <AnotherMeSubItemsTree
            activeRoomId={activeRoomId}
            archivingSideChatId={archivingSideChatId}
            clockNow={clockNow}
            failedRoomIds={effectiveFailedIds}
            listId={subItemsListId}
            locale={locale}
            model={treeModel}
            onArchiveSideChat={onArchiveSideChat}
            onCloseMobile={onCloseMobile}
            onMarkRoomRead={onMarkRoomRead}
            onNavigateRoom={onNavigateRoom}
            parentName={name}
            parentRoomId={room.id}
            relativeNow={relativeNow}
            runningRoomIds={effectiveRunningIds}
            tenantId={tenantId}
          />
        </div>
      ) : null}
    </div>
  );
}
