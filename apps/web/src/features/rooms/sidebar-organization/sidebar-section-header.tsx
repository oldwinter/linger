import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Delete02Icon,
  DragDropVerticalIcon,
  PencilEdit02Icon,
  PinIcon,
  PinOffIcon,
} from "@hugeicons/core-free-icons";
import type { DragEvent, KeyboardEvent, MouseEvent, ReactNode } from "react";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import type { Translation } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { CalmStatusDot } from "../calm-status-lingerx/calm-status-dot";
import { roomListMessages as m } from "../room-list.messages";
import { globalPinnedAndNotifTestMessages as gm } from "./global-pinned-and-notif-test.messages";
import type { SidebarSection } from "./sidebar-organization";

/** Crisp 2px insertion indicator rendered above or below a sidebar drop target. */
export function SidebarDropIndicator({
  position,
}: {
  readonly position: "before" | "after" | null;
}) {
  if (!position) return null;
  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-x-2 z-20 flex items-center",
        position === "before" ? "-top-0.5" : "-bottom-0.5",
      )}
      data-drop-indicator={position}
    >
      <span className="size-1.5 shrink-0 rounded-full bg-ring" />
      <span className="h-0.5 flex-1 rounded-full bg-ring" />
    </div>
  );
}

/** Shared menu items for custom sidebar section overflow and context menus. */
export function buildCustomSectionMenuItems({
  canMoveDown = false,
  canMoveUp = false,
  onDelete,
  onMoveDown,
  onMoveUp,
  onRename,
  onTogglePin,
  pinned,
  t,
}: {
  readonly canMoveDown?: boolean;
  readonly canMoveUp?: boolean;
  readonly onDelete: () => void;
  readonly onMoveDown?: () => void;
  readonly onMoveUp?: () => void;
  readonly onRename: () => void;
  readonly onTogglePin?: () => void;
  readonly pinned: boolean;
  readonly t: Translation["t"];
}): ActionMenuItem[] {
  const items: ActionMenuItem[] = [];
  if (onTogglePin) {
    items.push({
      icon: <Icon icon={pinned ? PinOffIcon : PinIcon} size={14} />,
      label: t(pinned ? gm.unpinSectionFromTop : gm.pinSectionToTop),
      onSelect: onTogglePin,
      testId: pinned
        ? "custom-section-action-unpin"
        : "custom-section-action-pin",
    });
  }
  if (onMoveUp && onMoveDown) {
    items.push(
      {
        disabled: !canMoveUp,
        icon: <Icon icon={ArrowUp01Icon} size={14} />,
        label: t(m.moveUp),
        onSelect: onMoveUp,
        separatorBefore: Boolean(onTogglePin),
        testId: "custom-section-action-move-up",
      },
      {
        disabled: !canMoveDown,
        icon: <Icon icon={ArrowDown01Icon} size={14} />,
        label: t(m.moveDown),
        onSelect: onMoveDown,
        testId: "custom-section-action-move-down",
      },
    );
  }
  items.push(
    {
      icon: <Icon icon={PencilEdit02Icon} size={14} />,
      label: t(m.renameSection),
      onSelect: onRename,
      separatorBefore: Boolean(onMoveUp && onMoveDown),
      testId: "custom-section-action-rename",
    },
    {
      danger: true,
      icon: <Icon icon={Delete02Icon} size={14} />,
      label: t(m.deleteSection),
      onSelect: onDelete,
      separatorBefore: true,
      testId: "custom-section-action-delete",
      voiceRisk: "never",
    },
  );
  return items;
}

export function SidebarSectionHeader({
  canMoveDown = false,
  canMoveUp = false,
  draggable = false,
  dropActive = false,
  needsYouBadge,
  onContextMenu,
  onDelete,
  onDragEnd,
  onDragLeave,
  onDragOver,
  onDragStart,
  onDrop,
  onMoveDown,
  onMoveUp,
  onRename,
  onToggleCollapse,
  onTogglePin,
  pinned = false,
  section,
  title,
  trailing,
}: {
  canMoveDown?: boolean;
  canMoveUp?: boolean;
  draggable?: boolean;
  dropActive?: boolean;
  needsYouBadge?: ReactNode;
  onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void;
  onDelete?: () => void;
  onDragEnd?: () => void;
  onDragLeave?: (event: DragEvent<HTMLDivElement>) => void;
  onDragOver?: (event: DragEvent<HTMLDivElement>) => void;
  onDragStart?: (event: DragEvent<HTMLDivElement>) => void;
  onDrop?: (event: DragEvent<HTMLDivElement>) => void;
  onMoveDown?: () => void;
  onMoveUp?: () => void;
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
  const isDraggable = isCustom && draggable;
  const showCollapsedRunning =
    !isCustom && collapsed && summary.activeWorkCount > 0;
  const showCollapsedUnread = !isCustom && collapsed && summary.unreadCount > 0;

  function handleDragHandleKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    event.stopPropagation();
    const handleEl = event.currentTarget;
    if (event.key === "ArrowUp" && canMoveUp) {
      onMoveUp?.();
    } else if (event.key === "ArrowDown" && canMoveDown) {
      onMoveDown?.();
    } else {
      return;
    }
    requestAnimationFrame(() => {
      if (handleEl.isConnected && document.activeElement !== handleEl) {
        handleEl.focus();
      }
    });
  }

  return (
    <div
      className={cn(
        "group/section relative flex min-h-6 items-center gap-1 rounded-md transition-colors motion-reduce:transition-none",
        isDraggable ? "pl-4 pr-1.5" : "px-1.5",
        dropActive ? "bg-app-hover/90 ring-2 ring-ring" : "hover:bg-muted/50",
      )}
      data-section-header={section.id}
      draggable={isDraggable || undefined}
      onContextMenu={onContextMenu}
      onDragEnd={isDraggable ? onDragEnd : undefined}
      onDragLeave={onDragLeave}
      onDragOver={onDragOver}
      onDragStart={isDraggable ? onDragStart : undefined}
      onDrop={onDrop}
    >
      {isDraggable ? (
        <button
          aria-keyshortcuts="ArrowUp ArrowDown Alt+ArrowUp Alt+ArrowDown"
          aria-label={t(gm.reorderSectionHandle, { name: title })}
          className="absolute top-1/2 left-0.5 z-10 flex size-4 -translate-y-1/2 cursor-grab items-center justify-center rounded-sm text-app-subtle opacity-40 transition-opacity duration-150 motion-reduce:transition-none hover:text-app-ink group-hover/section:opacity-80 group-focus-within/section:opacity-80 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
          data-custom-section-drag-handle={
            section.customSectionId ?? section.id
          }
          data-drag-grip=""
          onClick={(event) => {
            event.stopPropagation();
          }}
          onKeyDown={handleDragHandleKeyDown}
          title={t(gm.reorderSectionHint)}
          type="button"
        >
          <Icon icon={DragDropVerticalIcon} size={11} />
        </button>
      ) : null}

      <button
        aria-expanded={!collapsed}
        className="flex min-h-6 min-w-0 flex-1 items-center gap-1 text-left text-[11px] leading-4 font-medium tracking-wide text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onToggleCollapse}
        type="button"
      >
        <Icon
          className={cn(
            "size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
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
            items={buildCustomSectionMenuItems({
              canMoveDown,
              canMoveUp,
              onDelete,
              onMoveDown,
              onMoveUp,
              onRename,
              onTogglePin,
              pinned,
              t,
            })}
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
