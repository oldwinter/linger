import {
  AlertCircleIcon,
  ArrowUpRight01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import type { TeamHubNeedsYouHerdrTerminalItem } from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { CalmStatusDot } from "../calm-status-lingerx/calm-status-dot";
import { formatCompactRelativeTime } from "../task-sidebar/agent-task-sidebar/agent-task-sidebar-model";
import { DrawerRoomAvatar } from "./action-center-room-avatar";
import { actionCenterMessages as m } from "./action-center.messages";
import { LiveCenterEmptyState } from "./live-center-controls";
import {
  type LiveCenterUnreadsModel,
  type UnreadNotificationItem,
} from "./live-center-unreads";
import { liveCenterUnreadsMessages as um } from "./live-center-unreads.messages";
import { activityPopoverTargetKey } from "./popover-lingerx/activity-popover-types";

export interface LiveCenterUnreadsViewProps {
  readonly filterActive: boolean;
  readonly nowMs: number;
  readonly onClearFilter?: () => void;
  readonly onJumpToRoom?: (roomId: string, messageId?: string) => void;
  readonly onOpenTerminal?: (
    terminal: TeamHubNeedsYouHerdrTerminalItem,
  ) => void;
  readonly onSelectItem: (item: UnreadNotificationItem) => void;
  readonly selectedTargetKey: string | null;
  readonly selectedUnreadId: string | null;
  readonly unreads: LiveCenterUnreadsModel;
}

function rowLeadingVisual(item: UnreadNotificationItem) {
  if (item.room) {
    return <DrawerRoomAvatar room={item.room} />;
  }
  if (item.kind === "blocked_terminal") {
    return (
      <span className="flex size-6 shrink-0 items-center justify-center rounded-lg border border-border bg-app-surface-soft text-foreground">
        <Icon icon={ComputerTerminal01Icon} size={13} />
      </span>
    );
  }
  if (item.kind === "due_tracking" || item.kind === "waiting_approval_task") {
    return (
      <span className="flex size-6 shrink-0 items-center justify-center rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)">
        <Icon icon={Clock01Icon} size={13} />
      </span>
    );
  }
  return (
    <span className="flex size-6 shrink-0 items-center justify-center rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)">
      <Icon icon={AlertCircleIcon} size={13} />
    </span>
  );
}

/**
 * Strict newest-first Unreads notification feed with in-place selected
 * retention for read FYI items and badge locking for actionable approvals,
 * questions, blocked terminals, and failed runs.
 */
export function LiveCenterUnreadsView({
  filterActive,
  nowMs,
  onClearFilter,
  onJumpToRoom,
  onOpenTerminal,
  onSelectItem,
  selectedTargetKey,
  selectedUnreadId,
  unreads,
}: LiveCenterUnreadsViewProps) {
  const { language, t } = useTranslation();

  if (unreads.items.length === 0) {
    return (
      <LiveCenterEmptyState
        description={
          filterActive ? t(m.emptyFilteredDescription) : t(um.emptyDescription)
        }
        onClearFilter={filterActive ? onClearFilter : undefined}
        title={filterActive ? t(m.emptyFilteredTitle) : t(um.emptyTitle)}
      />
    );
  }

  return (
    <div
      aria-label={t(um.listAria)}
      className="flex flex-col gap-1.5"
      data-testid="live-center-unreads-list"
      role="list"
    >
      {unreads.items.map((item) => {
        const popoverKey = item.popoverTarget
          ? activityPopoverTargetKey(item.popoverTarget)
          : null;
        const selected =
          selectedUnreadId === item.id ||
          (popoverKey !== null && selectedTargetKey === popoverKey);
        const relativeTime = item.timestampIso
          ? formatCompactRelativeTime(item.timestampIso, nowMs, language)
          : "";

        return (
          <div
            className={cn(
              "group flex flex-col gap-1.5 rounded-xl border p-2.5 transition-colors",
              selected
                ? "border-border-hover bg-accent/60 ring-1 ring-inset ring-border-hover"
                : item.retainedRead
                  ? "border-border/70 bg-app-surface-soft/50"
                  : "border-border/80 bg-card hover:border-border-hover",
            )}
            data-actionable={item.actionable ? "true" : "false"}
            data-retained-read={item.retainedRead ? "true" : undefined}
            data-selected={selected ? "true" : undefined}
            data-testid={`live-center-unread-item-${item.id}`}
            key={item.id}
            role="listitem"
          >
            <div className="flex items-start gap-2">
              {rowLeadingVisual(item)}
              <button
                aria-current={selected ? "true" : undefined}
                className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                data-testid={`live-center-unread-select-${item.id}`}
                onClick={() => {
                  onSelectItem(item);
                  if (item.kind === "blocked_terminal" && item.terminal) {
                    onOpenTerminal?.(item.terminal);
                  }
                }}
                type="button"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {!item.retainedRead ? (
                      <CalmStatusDot
                        size="xs"
                        tone={item.actionable ? "attention" : "queued"}
                      />
                    ) : (
                      <Icon
                        className="shrink-0 text-muted-foreground"
                        icon={CheckmarkCircle02Icon}
                        size={12}
                      />
                    )}
                    <span
                      className={cn(
                        "truncate text-[13px] leading-5",
                        item.retainedRead
                          ? "font-normal text-muted-foreground"
                          : "font-medium text-foreground",
                      )}
                    >
                      {item.title}
                    </span>
                  </div>
                  {relativeTime ? (
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                      {relativeTime}
                    </span>
                  ) : null}
                </div>

                {item.preview ? (
                  <p className="mt-0.5 line-clamp-2 text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]">
                    {item.preview}
                  </p>
                ) : null}

                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {item.retainedRead ? (
                    <StatusPill tone="neutral">
                      <Icon icon={Tick02Icon} size={10} />
                      <span>{t(um.badgeRead)}</span>
                    </StatusPill>
                  ) : item.kind === "decision" ||
                    item.kind === "waiting_approval_task" ? (
                    <StatusPill tone="warning">
                      {t(um.badgeNeedsApproval)}
                    </StatusPill>
                  ) : item.kind === "question_card" ? (
                    <StatusPill tone="warning">
                      {t(um.badgeQuestion)}
                    </StatusPill>
                  ) : item.kind === "blocked_terminal" ? (
                    <StatusPill tone="warning">{t(um.badgeBlocked)}</StatusPill>
                  ) : item.kind === "failed_run" ? (
                    <StatusPill tone="danger">
                      {t(um.badgeRunFailed)}
                    </StatusPill>
                  ) : item.kind === "due_tracking" ? (
                    <StatusPill tone="warning">{t(um.badgeDue)}</StatusPill>
                  ) : item.mentionCount > 0 ? (
                    <StatusPill tone="warning">
                      {t(m.unreadMentions, { count: item.mentionCount })}
                    </StatusPill>
                  ) : (
                    <StatusPill tone="neutral">
                      {t(um.badgeUnreadMessages, { count: item.unreadCount })}
                    </StatusPill>
                  )}

                  {item.retainedRead ? (
                    <span className="text-[11px] text-muted-foreground">
                      {t(um.retainedReadHint)}
                    </span>
                  ) : null}
                </div>
              </button>

              {item.roomId && onJumpToRoom ? (
                <button
                  aria-label={t(m.openChatAria, { name: item.title })}
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-75 transition-colors hover:bg-app-hover hover:text-foreground hover:opacity-100"
                  onClick={() =>
                    onJumpToRoom(
                      item.threadId ?? item.roomId!,
                      item.decision?.message_id,
                    )
                  }
                  title={t(m.openChatAction)}
                  type="button"
                >
                  <Icon icon={ArrowUpRight01Icon} size={12} />
                </button>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
