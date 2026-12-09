import {
  ArrowDown01Icon,
  Delete02Icon,
  PencilEdit02Icon,
} from "@hugeicons/core-free-icons";
import type { DragEvent, ReactNode } from "react";

import { ActionMenu } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { roomListMessages as m } from "../room-list.messages";
import type { SidebarSection } from "./sidebar-organization";

export function SidebarSectionHeader({
  dropActive = false,
  onDelete,
  onDragLeave,
  onDragOver,
  onDrop,
  onRename,
  onToggleCollapse,
  section,
  title,
  trailing,
}: {
  dropActive?: boolean;
  onDelete?: () => void;
  onDragLeave?: (event: DragEvent<HTMLDivElement>) => void;
  onDragOver?: (event: DragEvent<HTMLDivElement>) => void;
  onDrop?: (event: DragEvent<HTMLDivElement>) => void;
  onRename?: () => void;
  onToggleCollapse: () => void;
  section: SidebarSection;
  title: string;
  trailing?: ReactNode;
}) {
  const t = useT();
  const { collapsed, kind, summary } = section;
  const isCustom = kind === "custom";
  const showCollapsedRunning = collapsed && summary.activeWorkCount > 0;
  const showCollapsedUnread = collapsed && summary.unreadCount > 0;

  return (
    <div
      className={cn(
        "group/section flex min-h-6 items-center gap-1 rounded-md px-1.5 transition-colors",
        dropActive ? "bg-app-hover/90 ring-2 ring-ring" : "hover:bg-muted/50",
      )}
      data-section-header={section.id}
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
        {kind === "running" ? (
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-app-success motion-safe:animate-pulse"
          />
        ) : null}
        <span className="min-w-0 truncate">{title}</span>
      </button>

      {!collapsed && trailing ? trailing : null}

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
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full motion-safe:animate-pulse",
                  summary.hasWaitingApproval
                    ? "bg-app-warning"
                    : "bg-app-success",
                )}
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
        <div className="flex shrink-0 items-center transition-opacity duration-150 md:-ml-1 md:w-0 md:overflow-hidden md:opacity-0 md:group-hover/section:ml-0 md:group-hover/section:w-5 md:group-hover/section:opacity-100 md:group-focus-within/section:ml-0 md:group-focus-within/section:w-5 md:group-focus-within/section:opacity-100 md:has-[[aria-expanded='true']]:ml-0 md:has-[[aria-expanded='true']]:w-5 md:has-[[aria-expanded='true']]:opacity-100">
          <ActionMenu
            buttonClassName="flex size-5 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-foreground/5 hover:text-foreground aria-expanded:bg-foreground/5 aria-expanded:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            items={[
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
    </div>
  );
}
