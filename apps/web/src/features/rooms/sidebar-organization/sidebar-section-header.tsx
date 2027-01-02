import {
  ArrowDown01Icon,
  Delete02Icon,
  PencilEdit02Icon,
  PinIcon,
  PinOffIcon,
} from "@hugeicons/core-free-icons";
import type { DragEvent, MouseEvent, ReactNode } from "react";

import { ActionMenu } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { CalmStatusDot } from "../calm-status-lingerx/calm-status-dot";
import { roomListMessages as m } from "../room-list.messages";
import { globalPinnedAndNotifTestMessages as gm } from "./global-pinned-and-notif-test.messages";
import type { SidebarSection } from "./sidebar-organization";

export function SidebarSectionHeader({
  dropActive = false,
  needsYouBadge,
  onContextMenu,
  onDelete,
  onDragLeave,
  onDragOver,
  onDrop,
  onRename,
  onToggleCollapse,
  onTogglePin,
  pinned = false,
  section,
  title,
  trailing,
}: {
  dropActive?: boolean;
  needsYouBadge?: ReactNode;
  onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void;
  onDelete?: () => void;
  onDragLeave?: (event: DragEvent<HTMLDivElement>) => void;
  onDragOver?: (event: DragEvent<HTMLDivElement>) => void;
  onDrop?: (event: DragEvent<HTMLDivElement>) => void;
  onRename?: () => void;
  onToggleCollapse: () => void;
  onTogglePin?: () => void;
  pinned?: boolean;
  section: SidebarSection;
  title: string;
  trailing?: ReactNode;
}) {
  const t = useT();
  const { collapsed, kind, summary } = section;
  const isCustom = kind === "custom";
  const showCollapsedRunning =
    !isCustom && collapsed && summary.activeWorkCount > 0;
  const showCollapsedUnread = !isCustom && collapsed && summary.unreadCount > 0;

  return (
    <div
      className={cn(
        "group/section flex min-h-6 items-center gap-1 rounded-md px-1.5 transition-colors",
        dropActive ? "bg-app-hover/90 ring-2 ring-ring" : "hover:bg-muted/50",
      )}
      data-section-header={section.id}
      onContextMenu={onContextMenu}
      onDragLeave={onDragLeave}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <button
        aria-expanded={!collapsed}
        className="flex min-h-6 min-w-0 flex-1 items-center gap-1 text-left text-[11px] leading-4 font-medium tracking-wide text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onToggleCollapse}
        type="button"
      >
        <Icon
          className={cn(
            "size-3 shrink-0 transition-transform duration-150",
            collapsed ? "-rotate-90" : "",
          )}
          icon={ArrowDown01Icon}
          size={12}
        />
        {kind === "running" ? <CalmStatusDot tone="running" /> : null}
        <span className="min-w-0 truncate">{title}</span>
        {isCustom ? (
          <span
            aria-hidden="true"
            className="shrink-0 text-2xs leading-none font-normal text-app-muted tabular-nums"
            data-testid={`custom-folder-member-count-${section.customSectionId ?? section.id}`}
          >
            {section.rooms.length}
          </span>
        ) : null}
      </button>

      {!isCustom && !collapsed && trailing ? trailing : null}

      {showCollapsedRunning || showCollapsedUnread ? (
        <span className="flex shrink-0 items-center gap-1">
          {showCollapsedRunning ? (
            <span
              aria-label={t(m.sectionRunningSummary, {
                count: summary.activeWorkCount,
                name: title,
              })}
              className={cn(
                "inline-flex h-4 shrink-0 items-center gap-1 rounded-full border px-1.5 text-2xs leading-none font-medium tabular-nums",
                summary.hasWaitingApproval
                  ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                  : "border-(--app-status-success-border) bg-(--app-status-success-surface) text-(--app-status-success-text)",
              )}
              data-testid={`section-collapsed-running-${section.id}`}
              title={t(m.sectionRunningSummary, {
                count: summary.activeWorkCount,
                name: title,
              })}
            >
              <CalmStatusDot
                tone={summary.hasWaitingApproval ? "attention" : "running"}
              />
              <span>
                {summary.activeWorkCount > 99 ? "99+" : summary.activeWorkCount}
              </span>
            </span>
          ) : null}
          {showCollapsedUnread ? (
            <span
              aria-label={t(m.sectionUnreadSummary, {
                count: summary.unreadCount,
                name: title,
              })}
              className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-(--app-unread) px-1 text-2xs leading-none font-medium text-(--app-unread-foreground) tabular-nums"
              data-testid={`section-collapsed-unread-${section.id}`}
              title={t(m.sectionUnreadSummary, {
                count: summary.unreadCount,
                name: title,
              })}
            >
              {summary.unreadCount > 99 ? "99+" : summary.unreadCount}
            </span>
          ) : null}
        </span>
      ) : null}

      {isCustom && onRename && onDelete ? (
        <div
          className="flex size-5 shrink-0 items-center justify-center transition-opacity duration-150 md:opacity-0 md:group-hover/section:opacity-100 md:group-focus-within/section:opacity-100 md:has-[[aria-expanded='true']]:opacity-100"
          data-testid={`custom-folder-menu-slot-${section.customSectionId ?? section.id}`}
        >
          <ActionMenu
            buttonClassName="flex size-5 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-foreground/5 hover:text-foreground aria-expanded:bg-foreground/5 aria-expanded:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            items={[
              ...(onTogglePin
                ? [
                    {
                      icon: (
                        <Icon icon={pinned ? PinOffIcon : PinIcon} size={14} />
                      ),
                      label: t(
                        pinned ? gm.unpinSectionFromTop : gm.pinSectionToTop,
                      ),
                      onSelect: onTogglePin,
                      testId: pinned
                        ? "custom-section-action-unpin"
                        : "custom-section-action-pin",
                    },
                  ]
                : []),
              {
                icon: <Icon icon={PencilEdit02Icon} size={14} />,
                label: t(m.renameSection),
                onSelect: onRename,
              },
              {
                danger: true,
                icon: <Icon icon={Delete02Icon} size={14} />,
                label: t(m.deleteSection),
                onSelect: onDelete,
                separatorBefore: true,
                voiceRisk: "never",
              },
            ]}
            label={t(m.sectionActions, { name: title })}
            placement="right-start"
          />
        </div>
      ) : null}

      {isCustom && needsYouBadge ? (
        <div
          className="flex shrink-0 items-center"
          data-testid={`custom-folder-needs-you-slot-${section.customSectionId ?? section.id}`}
        >
          {needsYouBadge}
        </div>
      ) : null}
    </div>
  );
}
