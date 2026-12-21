import {
  Add01Icon,
  AlertCircleIcon,
  Archive02Icon,
  ArrowDown01Icon,
  Clock01Icon,
  GitBranchIcon,
  Link01Icon,
  MessageMultiple01Icon,
  MoreHorizontalIcon,
  PlugSocketIcon,
  Settings01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { type InfiniteData, QueryClientContext } from "@tanstack/react-query";
import {
  type CSSProperties,
  type MouseEvent,
  useContext,
  useState,
} from "react";
import { Link, useNavigate } from "react-router";

import {
  ActionMenu,
  isEditableContextMenuTarget,
  type ActionMenuItem,
} from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { showToast } from "@/components/ui/toast-store";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type {
  TeamHubMessagePage,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import { ChannelBrandIcon } from "../../channel-icon";
import {
  formatRelativeActivityTime,
  formatRelativeActivityTitle,
} from "../../relative-activity-time";
import { roomListMessages } from "../../room-list.messages";
import { roomMarkReadCursor } from "../../room-mark-read";
import { roomMessagesQueryKey } from "../../room-queries";
import { roomChatPath } from "../../room-routes";
import type { TenantRunningTask } from "../../use-room-activity";
import { resolveSideChatDisplayTitle } from "../clarity-lingerx/side-chat-title-model";
import { sideChatMessages } from "../side-chat.messages";
import {
  SIDEBAR_SIDE_CHAT_ARCHIVE_BUTTON_CLASS,
  SIDEBAR_SIDE_CHAT_REVEAL_CLASS,
  sidebarSideChatLinkClass,
} from "../sidebar-side-chat-styles";
import { isSideChatRunning, sideChatActivityIso } from "../sidebar-side-chats";
import { anotherMeChannelsMessages as m } from "./another-me-channels.messages";
import {
  type AnotherMeTreeModel,
  type AnotherMeTreeRollup,
  type ChannelTreeEntry,
} from "./another-me-tree-model";
import { channelDisplayName, channelSettingsHref } from "./channel-registry";
import type { ChannelVisualStatus } from "./use-channel-runtime-status";

function formatCompactElapsed(isoTimestamp: string, nowMs: number): string {
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return "";
  const elapsedSec = Math.max(0, Math.floor((nowMs - parsed) / 1_000));
  if (elapsedSec < 60) return `${elapsedSec}s`;
  const mins = Math.floor(elapsedSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function buildAnotherMeAddMenuItems({
  canCreateSideChat,
  creatingSideChat,
  onCloseMobile,
  onConnectChannel,
  onCreateSideChat,
  t,
}: {
  readonly canCreateSideChat: boolean;
  readonly creatingSideChat: boolean;
  readonly onCloseMobile?: () => void;
  readonly onConnectChannel: () => void;
  readonly onCreateSideChat?: () => void;
  readonly t: ReturnType<typeof useT>;
}): ActionMenuItem[] {
  const items: ActionMenuItem[] = [];
  if (canCreateSideChat && onCreateSideChat) {
    items.push({
      description: t(m.newSideChatDescription),
      disabled: creatingSideChat,
      icon: <Icon icon={GitBranchIcon} size={14} />,
      id: "another-me-new-side-chat",
      label: t(m.newSideChat),
      onSelect: () => {
        onCreateSideChat();
      },
      testId: "another-me-menu-new-side-chat",
    });
  }
  items.push({
    description: t(m.connectExternalChannelDescription),
    icon: <Icon icon={PlugSocketIcon} size={14} />,
    id: "another-me-connect-channel",
    label: t(m.connectExternalChannel),
    onSelect: () => {
      onCloseMobile?.();
      onConnectChannel();
    },
    testId: "another-me-menu-connect-channel",
  });
  return items;
}

export function AnotherMeAddMenuButton({
  active,
  canCreateSideChat,
  creatingSideChat,
  name,
  onCloseMobile,
  onCreateSideChat,
  tenantId,
}: {
  readonly active: boolean;
  readonly canCreateSideChat: boolean;
  readonly creatingSideChat: boolean;
  readonly name: string;
  readonly onCloseMobile?: () => void;
  readonly onCreateSideChat?: () => void;
  readonly tenantId: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const items = buildAnotherMeAddMenuItems({
    canCreateSideChat,
    creatingSideChat,
    onCloseMobile,
    onConnectChannel: () => void navigate(channelSettingsHref(tenantId)),
    onCreateSideChat,
    t,
  });

  return (
    <ActionMenu
      buttonClassName={cn(
        "flex size-6 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:size-8",
        active
          ? "text-(--am-text) opacity-85 hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/10"
          : "text-app-muted hover:bg-foreground/[0.08] hover:text-foreground",
      )}
      items={items}
      label={t(m.addMenuLabel, { name })}
      menuClassName="app-popover-card fixed z-[100] min-w-[236px] max-w-[280px] p-1"
      menuTestId="another-me-add-menu"
      placement="bottom-end"
      trigger={<Icon icon={Add01Icon} size={14} />}
      triggerTestId="another-me-add-menu-trigger"
    />
  );
}

export function AnotherMeCardContextMenu({
  anchorPoint,
  canCreateSideChat,
  creatingSideChat,
  name,
  onClose,
  onCloseMobile,
  onCreateSideChat,
  tenantId,
}: {
  readonly anchorPoint: { readonly x: number; readonly y: number } | null;
  readonly canCreateSideChat: boolean;
  readonly creatingSideChat: boolean;
  readonly name: string;
  readonly onClose: () => void;
  readonly onCloseMobile?: () => void;
  readonly onCreateSideChat?: () => void;
  readonly tenantId: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  if (!anchorPoint) return null;
  const items = buildAnotherMeAddMenuItems({
    canCreateSideChat,
    creatingSideChat,
    onCloseMobile,
    onConnectChannel: () => void navigate(channelSettingsHref(tenantId)),
    onCreateSideChat,
    t,
  });

  return (
    <ActionMenu
      anchorPoint={anchorPoint}
      hideTrigger
      items={items}
      label={t(m.addMenuLabel, { name })}
      menuClassName="app-popover-card fixed z-[100] min-w-[236px] max-w-[280px] p-1"
      menuTestId="another-me-context-menu"
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      open
      showScrim={false}
    />
  );
}

/**
 * Compact header toggle aligned with SideChatTreeToggle: displays only a calm
 * chevron when expanded, and aggregates count + running/unread/error/warning
 * cues when collapsed.
 */
export function AnotherMeTreeToggle({
  activeSurface,
  expanded,
  listId,
  name,
  onToggle,
  rollup,
  roomId,
}: {
  readonly activeSurface: boolean;
  readonly expanded: boolean;
  readonly listId: string;
  readonly name: string;
  readonly onToggle: () => void;
  readonly rollup: AnotherMeTreeRollup;
  readonly roomId: string;
}) {
  const t = useT();
  const hasAlert = rollup.hasFailedChild || rollup.hasDangerChild;
  const hasWarning = !hasAlert && rollup.hasWarningChild;
  const attentionCount = rollup.dangerCount + rollup.warningCount;
  const summaryParts = [
    t(m.rollupSummaryItemCount, { count: rollup.activeCount }),
    ...(rollup.unreadCount > 0
      ? [t(m.rollupSummaryUnread, { count: rollup.unreadCount })]
      : []),
    ...(rollup.hasRunningChild ? [t(m.rollupSummaryRunning)] : []),
    ...(attentionCount > 0
      ? [t(m.rollupSummaryAttention, { count: attentionCount })]
      : []),
  ];
  const label = expanded
    ? t(m.anotherMeSubItemsToggleCollapse, { name })
    : t(m.anotherMeSubItemsToggleExpand, {
        name,
        summary: summaryParts.join(" · "),
      });

  return (
    <button
      aria-controls={listId}
      aria-expanded={expanded}
      aria-label={label}
      className={cn(
        "inline-flex h-6 shrink-0 items-center justify-center gap-1 rounded-md text-2xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        activeSurface
          ? expanded
            ? "w-6 text-(--am-text) opacity-80 hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/10"
            : "bg-black/10 px-1.5 text-(--am-text) hover:bg-black/15 dark:bg-white/12 dark:hover:bg-white/18"
          : expanded
            ? "w-6 text-app-muted hover:bg-foreground/[0.075] hover:text-foreground"
            : "bg-app-hover/85 px-1.5 text-app-muted hover:bg-foreground/[0.09] hover:text-foreground",
      )}
      data-room-id={roomId}
      data-testid="another-me-subitems-toggle"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onToggle();
      }}
      title={label}
      type="button"
    >
      <Icon
        className={cn(
          "size-3 shrink-0 transition-transform",
          !expanded && "-rotate-90",
        )}
        icon={ArrowDown01Icon}
        size={12}
      />
      {expanded ? (
        <span className="sr-only">
          {t(roomListMessages.anotherMeSubItemsCount, {
            count: rollup.activeCount,
          })}
        </span>
      ) : (
        <>
          <span>{rollup.activeCount}</span>
          {rollup.hasRunningChild ? (
            <span
              className="inline-flex shrink-0 items-center"
              data-testid="another-me-collapsed-running-spinner"
            >
              <Spinner size={10} />
            </span>
          ) : null}
          {rollup.unreadCount > 0 ? (
            <span
              aria-hidden="true"
              className="inline-flex h-3.5 min-w-3.5 shrink-0 items-center justify-center rounded-full bg-(--app-unread) px-1 text-[9px] leading-none font-semibold text-(--app-unread-foreground) tabular-nums"
              data-testid="another-me-collapsed-unread-dot"
            >
              {rollup.unreadCount > 99 ? "99+" : rollup.unreadCount}
            </span>
          ) : null}
          {hasAlert ? (
            <span
              aria-hidden="true"
              className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full bg-destructive text-destructive-foreground"
              data-testid="another-me-collapsed-danger-indicator"
            >
              <Icon icon={AlertCircleIcon} size={10} />
            </span>
          ) : hasWarning ? (
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-app-warning"
              data-testid="another-me-collapsed-warning-dot"
            />
          ) : null}
        </>
      )}
    </button>
  );
}

function ChannelStatusDot({
  status,
}: {
  readonly status: ChannelVisualStatus;
}) {
  if (!status.showSidebarDot) return null;
  const dotToneClass =
    status.health === "danger"
      ? "bg-destructive"
      : status.health === "warning"
        ? "bg-app-warning"
        : null;
  if (!dotToneClass) return null;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-[1.5px] ring-card",
        dotToneClass,
      )}
      data-channel-status-dot={status.health}
    />
  );
}

function ChannelSideChatRow({
  active,
  entry,
  failed,
  locale,
  onCloseMobile,
  onMarkRead,
  onNavigate,
  relativeNow,
  running,
  tenantId,
}: {
  readonly active: boolean;
  readonly entry: ChannelTreeEntry;
  readonly failed: boolean;
  readonly locale: string;
  readonly onCloseMobile?: () => void;
  readonly onMarkRead?: (roomId: string, throughRoomSeq: number) => void;
  readonly onNavigate?: (
    event: MouseEvent<HTMLAnchorElement>,
    roomId: string,
  ) => void;
  readonly relativeNow: number;
  readonly running: boolean;
  readonly tenantId: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const { room, status } = entry;
  const displayName = channelDisplayName(room.channel, t, room.name);
  const unreadCount = room.unread_message_count ?? 0;
  const hasUnread = unreadCount > 0 || (room.unread_mention_count ?? 0) > 0;
  const unreadLabel = hasUnread
    ? t(roomListMessages.unreadMessages, {
        count: unreadCount || room.unread_mention_count,
      })
    : undefined;
  const activityLabel = formatRelativeActivityTime(
    entry.activityIso,
    relativeNow,
  );
  const activityTitle = formatRelativeActivityTitle(
    entry.activityIso,
    locale,
    relativeNow,
  );
  const statusTooltip = status.tooltipMessage ? t(status.tooltipMessage) : null;
  const linkTitle = statusTooltip
    ? `${displayName} · ${statusTooltip}`
    : displayName;
  const markReadCursor = hasUnread ? roomMarkReadCursor(room) : undefined;
  const [contextAnchor, setContextAnchor] = useState<{
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  const menuItems: ActionMenuItem[] = [
    ...(markReadCursor !== undefined && onMarkRead
      ? [
          {
            icon: <Icon icon={Tick02Icon} size={14} />,
            id: `channel-mark-read-${room.id}`,
            label: t(m.markAsRead),
            onSelect: () => onMarkRead(room.id, markReadCursor),
            testId: `channel-menu-mark-read-${room.id}`,
          },
        ]
      : []),
    {
      icon: <Icon icon={Link01Icon} size={14} />,
      id: `channel-copy-link-${room.id}`,
      label: t(m.copyConversationLink),
      onSelect: () => {
        const href = `${window.location.origin}${roomChatPath(tenantId, room.id)}`;
        void writeClipboardText(href)
          .then(() => {
            showToast({ message: t(m.copiedLinkToast), tone: "neutral" });
          })
          .catch(() => {
            showToast({ message: t(m.copyLinkFailedToast), tone: "danger" });
          });
      },
      testId: `channel-menu-copy-link-${room.id}`,
    },
    {
      description: t(m.openChannelSettingsDescription),
      icon: <Icon icon={Settings01Icon} size={14} />,
      id: `channel-settings-${room.id}`,
      label: t(m.openChannelSettings),
      onSelect: () => {
        onCloseMobile?.();
        void navigate(channelSettingsHref(tenantId, room.channel));
      },
      separatorBefore: true,
      testId: `channel-menu-settings-${room.id}`,
    },
  ];

  function handleContextMenu(event: MouseEvent<HTMLLIElement>) {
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
      isKeyboard ? null : { x: event.clientX, y: event.clientY },
    );
    setMenuOpen(true);
  }

  return (
    <li
      className={cn(
        "group relative flex items-center rounded-md transition-colors",
        active ? "bg-muted" : menuOpen ? "bg-app-hover" : "hover:bg-app-hover",
      )}
      data-channel-historical={
        status.isHistoricalDisconnected ? "true" : undefined
      }
      data-channel-provider={room.channel}
      data-reveal-room-id={room.id}
      data-testid={`sidebar-channel-row-${room.id}`}
      onContextMenu={handleContextMenu}
      style={{ "--row-reveal-fade": "34px" } as CSSProperties}
    >
      <Link
        aria-current={active ? "page" : undefined}
        className={cn(
          sidebarSideChatLinkClass(active || hasUnread),
          status.isHistoricalDisconnected && !active && "text-app-muted/80",
        )}
        draggable={false}
        onClick={(event) => {
          if (onNavigate) {
            onNavigate(event, room.id);
          } else {
            onCloseMobile?.();
          }
        }}
        title={linkTitle}
        to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(room.id)}/chat`}
      >
        <span className="relative flex size-4 shrink-0 items-center justify-center">
          <ChannelBrandIcon
            channel={room.channel ?? ""}
            className={cn(
              "rounded-[4px] transition-opacity",
              status.isHistoricalDisconnected && "opacity-55",
            )}
            size={16}
          />
          <ChannelStatusDot status={status} />
        </span>
        <span className="min-w-0 flex-1 truncate">{displayName}</span>
        <span className="row-reveal-hide flex shrink-0 items-center gap-1.5">
          {running ? (
            <span
              aria-label={t(roomListMessages.agentWorking)}
              className="flex shrink-0 text-app-muted"
              role="img"
              title={t(roomListMessages.agentWorking)}
            >
              <Spinner size={12} />
            </span>
          ) : failed ? (
            <span
              aria-label={t(roomListMessages.lastRunFailed)}
              className="flex shrink-0 text-app-danger"
              role="img"
              title={t(roomListMessages.lastRunFailed)}
            >
              <Icon icon={AlertCircleIcon} size={12} />
            </span>
          ) : null}
          {hasUnread ? (
            <span
              aria-label={unreadLabel}
              className="inline-flex h-3.5 min-w-3.5 shrink-0 items-center justify-center rounded-full bg-(--app-unread) px-1 text-[10px] leading-none font-medium text-(--app-unread-foreground) tabular-nums"
              title={unreadLabel}
            >
              {(unreadCount || room.unread_mention_count) > 99
                ? "99+"
                : unreadCount || room.unread_mention_count}
            </span>
          ) : null}
          {activityLabel ? (
            <span
              className="shrink-0 text-2xs tabular-nums text-app-muted"
              data-testid={`channel-activity-time-${room.id}`}
              title={activityTitle}
            >
              {activityLabel}
            </span>
          ) : null}
        </span>
      </Link>
      <div className={SIDEBAR_SIDE_CHAT_REVEAL_CLASS}>
        <ActionMenu
          anchorPoint={menuOpen ? contextAnchor : null}
          buttonClassName={SIDEBAR_SIDE_CHAT_ARCHIVE_BUTTON_CLASS}
          items={menuItems}
          label={t(m.channelActionsAria, { name: displayName })}
          menuClassName="app-popover-card fixed z-[100] min-w-[216px] max-w-[272px] p-1"
          menuTestId={`channel-context-menu-${room.id}`}
          onOpenChange={(nextOpen) => {
            setMenuOpen(nextOpen);
            if (!nextOpen) setContextAnchor(null);
          }}
          open={menuOpen}
          placement="bottom-end"
          showScrim={false}
          trigger={<Icon icon={MoreHorizontalIcon} size={13} />}
          triggerTestId={`sidebar-channel-menu-${room.id}`}
        />
      </div>
    </li>
  );
}

export function AnotherMeSubItemsTree({
  activeRoomId,
  archivingSideChatId,
  clockNow,
  failedRoomIds,
  listId,
  locale,
  model,
  onArchiveSideChat,
  onCloseMobile,
  onMarkRoomRead,
  onNavigateRoom,
  parentName,
  parentRoomId,
  relativeNow,
  runningRoomIds,
  tenantId,
}: {
  readonly activeRoomId?: string;
  readonly archivingSideChatId?: string | null;
  readonly clockNow: number;
  readonly failedRoomIds: ReadonlySet<string>;
  readonly listId: string;
  readonly locale: string;
  readonly model: AnotherMeTreeModel;
  readonly onArchiveSideChat?: (sideChat: TeamHubSideChatSummary) => void;
  readonly onCloseMobile?: () => void;
  readonly onMarkRoomRead?: (roomId: string, throughRoomSeq: number) => void;
  readonly onNavigateRoom?: (
    event: MouseEvent<HTMLAnchorElement>,
    roomId: string,
  ) => void;
  readonly parentName: string;
  readonly parentRoomId: string;
  readonly relativeNow: number;
  readonly runningRoomIds: ReadonlySet<string>;
  readonly tenantId: string;
}) {
  const t = useT();
  const queryClient = useContext(QueryClientContext);
  const [historyExpandedOverride, setHistoryExpandedOverride] = useState<
    boolean | null
  >(null);

  const hasHistory = model.historyChannels.length > 0;
  const historyExpanded = !model.collapseHistoryByDefault
    ? true
    : (historyExpandedOverride ?? false);

  return (
    <ul
      aria-label={t(m.anotherMeSubItemsListAria, { name: parentName })}
      className="mt-0.5 ml-5 space-y-0.5 border-l border-border/70 pl-2"
      data-testid="another-me-subitems-list"
      id={listId}
    >
      {model.visibleRunningTasks.map((task: TenantRunningTask) => {
        const taskTarget =
          task.assignee_room_id && task.assignee_room_id !== parentRoomId
            ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(task.assignee_room_id)}/chat`
            : task.work_item_id
              ? `/t/${encodeURIComponent(tenantId)}/dashboard/${encodeURIComponent(task.work_item_id)}`
              : `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(parentRoomId)}/chat`;
        const waitingApproval = task.status === "waiting_for_approval";
        const elapsed = formatCompactElapsed(task.started_at, clockNow);
        return (
          <li key={`task:${task.task_id}`}>
            <Link
              className="flex min-h-8 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={onCloseMobile}
              title={
                task.latest_summary
                  ? `${task.title} — ${task.latest_summary}`
                  : task.title
              }
              to={taskTarget}
            >
              <span
                aria-label={t(
                  waitingApproval
                    ? roomListMessages.anotherMeWaitingApproval
                    : roomListMessages.anotherMeRunningSubtask,
                )}
                className="flex size-4 shrink-0 items-center justify-center"
                role="img"
              >
                {waitingApproval ? (
                  <Icon
                    className="text-(--app-status-warning-text)"
                    icon={Clock01Icon}
                    size={12}
                  />
                ) : (
                  <Spinner size={12} />
                )}
              </span>
              <span className="min-w-0 flex-1 truncate font-medium">
                {task.title}
              </span>
              {elapsed ? (
                <span className="shrink-0 text-2xs tabular-nums text-app-muted">
                  {elapsed}
                </span>
              ) : null}
            </Link>
          </li>
        );
      })}

      {model.primaryItems.map((entry) => {
        if (entry.kind === "channel") {
          const isRunning = runningRoomIds.has(entry.room.id);
          return (
            <ChannelSideChatRow
              active={entry.room.id === activeRoomId}
              entry={entry}
              failed={!isRunning && failedRoomIds.has(entry.room.id)}
              key={`channel:${entry.room.id}`}
              locale={locale}
              onCloseMobile={onCloseMobile}
              onMarkRead={onMarkRoomRead}
              onNavigate={onNavigateRoom}
              relativeNow={relativeNow}
              running={isRunning}
              tenantId={tenantId}
            />
          );
        }

        const { sideChat } = entry;
        const isSideChatActive = sideChat.id === activeRoomId;
        const sideChatRunning = isSideChatRunning(sideChat, runningRoomIds);
        const isSideChatFailed =
          !sideChatRunning && failedRoomIds.has(sideChat.id);
        const sideChatUnread = sideChat.unread_message_count ?? 0;
        const sideChatHasUnread = sideChatUnread > 0;
        const cachedMessages = queryClient?.getQueryData<
          InfiniteData<TeamHubMessagePage>
        >(roomMessagesQueryKey(tenantId, sideChat.id));
        const { title: sideChatTitle } = resolveSideChatDisplayTitle({
          cachedMessages,
          defaultTitle: t(sideChatMessages.newSideChat),
          latestMessageText: sideChat.latest_message?.raw_message,
          rawTitle: sideChat.title,
        });
        const sideChatIso = sideChatActivityIso(sideChat);
        const sideChatTime = formatRelativeActivityTime(
          sideChatIso,
          relativeNow,
        );
        const sideChatTimeTitle = formatRelativeActivityTitle(
          sideChatIso,
          locale,
          relativeNow,
        );

        return (
          <li
            className={cn(
              "group relative flex items-center rounded-md transition-colors",
              isSideChatActive ? "bg-muted" : "hover:bg-app-hover",
            )}
            data-reveal-room-id={sideChat.id}
            data-testid={`sidebar-side-chat-row-${sideChat.id}`}
            key={`side-chat:${sideChat.id}`}
            style={{ "--row-reveal-fade": "34px" } as CSSProperties}
          >
            <Link
              aria-current={isSideChatActive ? "page" : undefined}
              className={sidebarSideChatLinkClass(
                isSideChatActive || sideChatHasUnread,
              )}
              draggable={false}
              onClick={(event) => {
                if (onNavigateRoom) {
                  onNavigateRoom(event, sideChat.id);
                } else {
                  onCloseMobile?.();
                }
              }}
              title={sideChatTitle}
              to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(sideChat.id)}/chat`}
            >
              <span className="flex size-4 shrink-0 items-center justify-center">
                {sideChatRunning ? (
                  <Spinner size={12} />
                ) : isSideChatFailed ? (
                  <Icon
                    className="text-app-danger"
                    icon={AlertCircleIcon}
                    size={12}
                  />
                ) : (
                  <Icon icon={MessageMultiple01Icon} size={13} />
                )}
              </span>
              <span className="min-w-0 flex-1 truncate">{sideChatTitle}</span>
              <span className="row-reveal-hide flex shrink-0 items-center gap-1.5">
                {sideChatHasUnread ? (
                  <span
                    aria-label={t(roomListMessages.unreadMessages, {
                      count: sideChatUnread,
                    })}
                    className="inline-flex h-3.5 min-w-3.5 shrink-0 items-center justify-center rounded-full bg-(--app-unread) px-1 text-[10px] leading-none font-medium text-(--app-unread-foreground) tabular-nums"
                  >
                    {sideChatUnread > 99 ? "99+" : sideChatUnread}
                  </span>
                ) : null}
                {sideChatTime ? (
                  <span
                    className="shrink-0 text-2xs tabular-nums text-app-muted"
                    data-testid={`side-chat-activity-time-${sideChat.id}`}
                    title={sideChatTimeTitle}
                  >
                    {sideChatTime}
                  </span>
                ) : null}
              </span>
            </Link>
            {onArchiveSideChat ? (
              <div className={SIDEBAR_SIDE_CHAT_REVEAL_CLASS}>
                <button
                  aria-label={t(roomListMessages.sideChatArchiveAction, {
                    title: sideChatTitle,
                  })}
                  className={SIDEBAR_SIDE_CHAT_ARCHIVE_BUTTON_CLASS}
                  data-testid={`sidebar-side-chat-archive-${sideChat.id}`}
                  data-voice-close=""
                  data-voice-risk="never"
                  disabled={archivingSideChatId === sideChat.id}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onArchiveSideChat(sideChat);
                  }}
                  title={t(sideChatMessages.closeAction)}
                  type="button"
                >
                  <Icon icon={Archive02Icon} size={12} />
                </button>
              </div>
            ) : null}
          </li>
        );
      })}

      {model.visibleThreads.map((thread) => {
        const isThreadActive = thread.id === activeRoomId;
        const isThreadRunning = runningRoomIds.has(thread.id);
        const threadHasUnread =
          thread.unread_message_count > 0 || thread.unread_mention_count > 0;
        const threadLabel =
          thread.name?.trim() ||
          (thread.latest_message
            ? markdownPlainText(thread.latest_message.raw_message)
            : "") ||
          t(roomListMessages.anotherMeThreadFallback);
        const threadTime = formatRelativeActivityTime(
          thread.latest_message?.created_at ??
            thread.updated_at ??
            thread.created_at,
          relativeNow,
        );
        return (
          <li data-reveal-room-id={thread.id} key={`thread:${thread.id}`}>
            <Link
              aria-current={isThreadActive ? "page" : undefined}
              className={cn(
                "flex min-h-8 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                isThreadActive
                  ? "bg-muted font-medium text-foreground"
                  : "text-app-muted hover:bg-app-hover hover:text-app-ink",
              )}
              onClick={(event) => {
                if (onNavigateRoom) {
                  onNavigateRoom(event, thread.id);
                } else {
                  onCloseMobile?.();
                }
              }}
              title={threadLabel}
              to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(thread.id)}/chat`}
            >
              <span className="flex size-4 shrink-0 items-center justify-center">
                {isThreadRunning ? (
                  <Spinner size={12} />
                ) : (
                  <Icon icon={MessageMultiple01Icon} size={13} />
                )}
              </span>
              <span className="min-w-0 flex-1 truncate">{threadLabel}</span>
              {threadHasUnread ? (
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full bg-(--app-unread)"
                />
              ) : null}
              {threadTime ? (
                <span className="shrink-0 text-2xs tabular-nums text-app-muted">
                  {threadTime}
                </span>
              ) : null}
            </Link>
          </li>
        );
      })}

      {hasHistory ? (
        model.collapseHistoryByDefault ? (
          <li className="pt-0.5" key="history-channels-group">
            <button
              aria-expanded={historyExpanded}
              aria-label={
                historyExpanded
                  ? t(m.historyChannelsCollapse)
                  : t(m.historyChannelsExpand, {
                      count: model.historyChannels.length,
                    })
              }
              className="flex min-h-7 w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-2xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="another-me-history-channels-toggle"
              data-voice-close=""
              onClick={() =>
                setHistoryExpandedOverride((current) => !(current ?? false))
              }
              type="button"
            >
              <Icon
                className={cn(
                  "size-3 shrink-0 transition-transform",
                  !historyExpanded && "-rotate-90",
                )}
                icon={ArrowDown01Icon}
                size={12}
              />
              <span className="truncate">
                {t(m.historyChannelsLabel, {
                  count: model.historyChannels.length,
                })}
              </span>
            </button>
            {historyExpanded ? (
              <ul
                className="mt-0.5 space-y-0.5"
                data-testid="another-me-history-channels-list"
              >
                <ChannelRowsList
                  activeRoomId={activeRoomId}
                  entries={model.historyChannels}
                  failedRoomIds={failedRoomIds}
                  keyPrefix="history-channel"
                  locale={locale}
                  onCloseMobile={onCloseMobile}
                  onMarkRoomRead={onMarkRoomRead}
                  onNavigateRoom={onNavigateRoom}
                  relativeNow={relativeNow}
                  runningRoomIds={runningRoomIds}
                  tenantId={tenantId}
                />
              </ul>
            ) : null}
          </li>
        ) : (
          <ChannelRowsList
            activeRoomId={activeRoomId}
            entries={model.historyChannels}
            failedRoomIds={failedRoomIds}
            keyPrefix="history-channel"
            locale={locale}
            onCloseMobile={onCloseMobile}
            onMarkRoomRead={onMarkRoomRead}
            onNavigateRoom={onNavigateRoom}
            relativeNow={relativeNow}
            runningRoomIds={runningRoomIds}
            tenantId={tenantId}
          />
        )
      ) : null}
    </ul>
  );
}

function ChannelRowsList({
  activeRoomId,
  entries,
  failedRoomIds,
  keyPrefix,
  locale,
  onCloseMobile,
  onMarkRoomRead,
  onNavigateRoom,
  relativeNow,
  runningRoomIds,
  tenantId,
}: {
  readonly activeRoomId?: string;
  readonly entries: readonly ChannelTreeEntry[];
  readonly failedRoomIds: ReadonlySet<string>;
  readonly keyPrefix: string;
  readonly locale: string;
  readonly onCloseMobile?: () => void;
  readonly onMarkRoomRead?: (roomId: string, throughRoomSeq: number) => void;
  readonly onNavigateRoom?: (
    event: MouseEvent<HTMLAnchorElement>,
    roomId: string,
  ) => void;
  readonly relativeNow: number;
  readonly runningRoomIds: ReadonlySet<string>;
  readonly tenantId: string;
}) {
  return (
    <>
      {entries.map((entry) => {
        const isRunning = runningRoomIds.has(entry.room.id);
        return (
          <ChannelSideChatRow
            active={entry.room.id === activeRoomId}
            entry={entry}
            failed={!isRunning && failedRoomIds.has(entry.room.id)}
            key={`${keyPrefix}:${entry.room.id}`}
            locale={locale}
            onCloseMobile={onCloseMobile}
            onMarkRead={onMarkRoomRead}
            onNavigate={onNavigateRoom}
            relativeNow={relativeNow}
            running={isRunning}
            tenantId={tenantId}
          />
        );
      })}
    </>
  );
}
