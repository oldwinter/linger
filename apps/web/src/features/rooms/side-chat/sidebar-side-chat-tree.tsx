import {
  AlertCircleIcon,
  Archive02Icon,
  ArrowDown01Icon,
  MessageMultiple01Icon,
} from "@hugeicons/core-free-icons";
import { type InfiniteData, QueryClientContext } from "@tanstack/react-query";
import { type CSSProperties, type MouseEvent, useContext } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import type {
  TeamHubMessagePage,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatRelativeActivityTime,
  formatRelativeActivityTitle,
} from "../relative-activity-time";
import { roomListMessages } from "../room-list.messages";
import { roomMessagesQueryKey } from "../room-queries";
import { resolveSideChatDisplayTitle } from "./clarity-lingerx/side-chat-title-model";
import { sideChatMessages } from "./side-chat.messages";
import {
  SIDEBAR_SIDE_CHAT_ARCHIVE_BUTTON_CLASS,
  SIDEBAR_SIDE_CHAT_REVEAL_CLASS,
  sidebarSideChatLinkClass,
} from "./sidebar-side-chat-styles";
import {
  CollapsedRowSignalIndicator,
  resolveCollapsedRowSignal,
  type CollapsedRowSignal,
} from "../sidebar-stream-lingerx/collapsed-row-signal";
import {
  isSideChatRunning,
  sideChatActivityIso,
  type ParentSideChatRollup,
} from "./sidebar-side-chats";

export interface SideChatCollapsedSummary {
  readonly hasFailed?: boolean;
  readonly hasRunning?: boolean;
  readonly unreadCount?: number;
  readonly waitingApprovalCount?: number;
}

export function SideChatTreeToggle({
  collapsedSignal,
  collapsedSummary,
  expanded,
  listId,
  name,
  onToggle,
  rollup,
  roomId,
}: {
  collapsedSignal?: CollapsedRowSignal | null;
  collapsedSummary?: SideChatCollapsedSummary;
  expanded: boolean;
  listId: string;
  name: string;
  onToggle: () => void;
  rollup: ParentSideChatRollup;
  roomId: string;
}) {
  const t = useT();
  const baseLabel = expanded
    ? t(roomListMessages.sideChatsCollapse, { name })
    : t(roomListMessages.sideChatsExpand, {
        count: rollup.activeCount,
        name,
      });
  const effectiveFailed = collapsedSummary?.hasFailed ?? rollup.hasFailedChild;
  const effectiveWaiting = collapsedSummary?.waitingApprovalCount ?? 0;
  const effectiveUnread = collapsedSummary?.unreadCount ?? rollup.unreadCount;
  const effectiveRunning =
    collapsedSummary?.hasRunning ?? rollup.hasRunningChild;
  const statusParts = expanded
    ? []
    : [
        ...(effectiveFailed ? [t(roomListMessages.lastRunFailed)] : []),
        ...(effectiveWaiting > 0
          ? [t(roomListMessages.anotherMeWaitingApproval)]
          : []),
        ...(effectiveUnread > 0
          ? [t(roomListMessages.unreadMessages, { count: effectiveUnread })]
          : []),
        ...(effectiveRunning ? [t(roomListMessages.agentWorking)] : []),
      ];
  const label =
    statusParts.length > 0
      ? `${baseLabel} · ${statusParts.join(" · ")}`
      : baseLabel;
  const resolvedSignal =
    collapsedSignal !== undefined
      ? collapsedSignal
      : resolveCollapsedRowSignal({
          hasFailed: rollup.hasFailedChild,
          hasRunning: rollup.hasRunningChild,
          unreadCount: rollup.unreadCount,
        });

  return (
    <button
      aria-controls={listId}
      aria-expanded={expanded}
      aria-label={label}
      className={cn(
        "inline-flex h-6 shrink-0 items-center justify-center gap-1 rounded-md text-2xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        expanded
          ? "w-6 text-app-muted hover:bg-foreground/[0.075] hover:text-foreground"
          : "bg-app-hover/85 px-1.5 text-app-muted hover:bg-foreground/[0.09] hover:text-foreground",
      )}
      data-testid={`agent-side-chats-toggle-${roomId}`}
      onClick={(event) => {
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
      {!expanded ? (
        <>
          <span>{rollup.activeCount}</span>
          <CollapsedRowSignalIndicator
            signal={resolvedSignal}
            testId={`side-chat-collapsed-signal-${roomId}`}
          />
        </>
      ) : null}
    </button>
  );
}

export function SidebarSideChatList({
  activeRoomId,
  archivingId,
  failedRoomIds,
  listId,
  onArchive,
  onNavigate,
  parentName,
  parentRoomId,
  relativeNow,
  runningRoomIds,
  sideChats,
  tenantId,
}: {
  activeRoomId?: string;
  archivingId?: string | null;
  failedRoomIds: ReadonlySet<string>;
  listId: string;
  onArchive: (sideChat: TeamHubSideChatSummary) => void;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>, roomId: string) => void;
  parentName: string;
  parentRoomId: string;
  relativeNow: number;
  runningRoomIds: ReadonlySet<string>;
  sideChats: readonly TeamHubSideChatSummary[];
  tenantId: string;
}) {
  const { language, t } = useTranslation();
  const queryClient = useContext(QueryClientContext);
  const locale = formatLocale(language);

  const safeSideChats = Array.isArray(sideChats)
    ? sideChats.filter((item): item is TeamHubSideChatSummary => Boolean(item))
    : [];
  if (safeSideChats.length === 0) return null;

  return (
    <ul
      aria-label={t(roomListMessages.sideChatsListAria, { name: parentName })}
      className="mt-0.5 ml-5 space-y-0.5 border-l border-border/70 pl-2"
      data-testid={`agent-side-chats-${parentRoomId}`}
      id={listId}
    >
      {safeSideChats.map((item) => {
        const isActive = item.id === activeRoomId;
        const isRunning = isSideChatRunning(item, runningRoomIds);
        const isFailed = !isRunning && failedRoomIds.has(item.id);
        const unreadCount = item.unread_message_count ?? 0;
        const hasUnread = unreadCount > 0;
        const rawTitle =
          typeof item.title === "string" ? item.title.trim() : "";
        const defaultTitle =
          rawTitle === "New thread"
            ? t(sideChatMessages.newGroupThread)
            : t(sideChatMessages.newSideChat);
        const cachedMessages = queryClient?.getQueryData<
          InfiniteData<TeamHubMessagePage>
        >(roomMessagesQueryKey(tenantId, item.id));
        const { title } = resolveSideChatDisplayTitle({
          cachedMessages,
          defaultTitle,
          latestMessageText: item.latest_message?.raw_message,
          rawTitle: item.title,
        });
        const activityIso = sideChatActivityIso(item);
        const activityLabel = formatRelativeActivityTime(
          activityIso,
          relativeNow,
        );
        const activityTitle = formatRelativeActivityTitle(
          activityIso,
          locale,
          relativeNow,
        );
        const unreadLabel = hasUnread
          ? t(roomListMessages.unreadMessages, {
              count: unreadCount,
            })
          : undefined;
        const archiving = archivingId === item.id;

        return (
          <li
            className={cn(
              "group relative flex items-center rounded-md transition-colors",
              isActive ? "bg-muted" : "hover:bg-app-hover",
            )}
            data-reveal-room-id={item.id}
            data-testid={`sidebar-side-chat-row-${item.id}`}
            key={item.id}
            style={{ "--row-reveal-fade": "34px" } as CSSProperties}
          >
            <Link
              aria-current={isActive ? "page" : undefined}
              className={sidebarSideChatLinkClass(isActive || hasUnread)}
              draggable={false}
              onClick={(event) => onNavigate(event, item.id)}
              title={title}
              to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(item.id)}/chat`}
            >
              <span className="flex size-3.5 shrink-0 items-center justify-center">
                {isRunning ? (
                  <Spinner size={12} />
                ) : isFailed ? (
                  <Icon
                    className="text-app-danger"
                    icon={AlertCircleIcon}
                    size={12}
                  />
                ) : (
                  <Icon icon={MessageMultiple01Icon} size={13} />
                )}
              </span>
              <span className="min-w-0 flex-1 truncate">{title}</span>
              <span className="row-reveal-hide flex shrink-0 items-center gap-1.5">
                {hasUnread ? (
                  <span
                    aria-label={unreadLabel}
                    className="inline-flex h-3.5 min-w-3.5 shrink-0 items-center justify-center rounded-full bg-(--app-unread) px-1 text-[10px] leading-none font-medium text-(--app-unread-foreground) tabular-nums"
                    title={unreadLabel}
                  >
                    {unreadCount > 99 ? "99+" : unreadCount}
                  </span>
                ) : null}
                {activityLabel ? (
                  <span
                    className="shrink-0 text-2xs tabular-nums text-app-muted"
                    data-testid={`side-chat-activity-time-${item.id}`}
                    title={activityTitle}
                  >
                    {activityLabel}
                  </span>
                ) : null}
              </span>
            </Link>
            <div className={SIDEBAR_SIDE_CHAT_REVEAL_CLASS}>
              <button
                aria-label={t(roomListMessages.sideChatArchiveAction, {
                  title,
                })}
                className={SIDEBAR_SIDE_CHAT_ARCHIVE_BUTTON_CLASS}
                data-testid={`sidebar-side-chat-archive-${item.id}`}
                data-voice-close=""
                data-voice-risk="never"
                disabled={archiving}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onArchive(item);
                }}
                title={t(sideChatMessages.closeAction)}
                type="button"
              >
                <Icon icon={Archive02Icon} size={12} />
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
