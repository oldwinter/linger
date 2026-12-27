import type { DragEvent, MouseEvent, Ref } from "react";

import { useT } from "@/i18n/use-translation";

import { CalmStatusDot } from "../calm-status-lingerx/calm-status-dot";
import { navigationMessages } from "../room-navigation.messages";
import { PRIMARY_NAV_PRESENTATION } from "./primary-nav-icons";
import { RoomRailGlyph } from "./terminal-rail-button";

/**
 * Primary navigation rail button for Live Center (Action Center).
 * Displays a crisp pulse icon and at most a calm non-numeric dot while work is
 * actively running—never a numeric unread badge.
 */
export function RailActionCenterButton({
  active,
  dragging = false,
  dropPosition,
  expanded,
  hasBackgroundTasks,
  onClick,
  onContextMenu,
  onDragEnd,
  onDragOver,
  onDragStart,
  onDrop,
  onPrefetch,
  ref,
  runningCount,
}: {
  active: boolean;
  dragging?: boolean;
  dropPosition?: "before" | "after";
  expanded: boolean;
  hasBackgroundTasks: boolean;
  onClick: () => void;
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void;
  onDragEnd?: () => void;
  onDragOver?: (event: DragEvent<HTMLButtonElement>) => void;
  onDragStart?: (event: DragEvent<HTMLButtonElement>) => void;
  onDrop?: (event: DragEvent<HTMLButtonElement>) => void;
  onPrefetch?: () => void;
  ref?: Ref<HTMLButtonElement>;
  runningCount: number;
}) {
  const t = useT();
  const label = t(navigationMessages.actionCenter);
  const ariaLabel =
    runningCount > 0
      ? t(navigationMessages.actionCenterRunning, { count: runningCount })
      : label;

  const suppressCollapsedTooltip = active && !expanded;

  return (
    <button
      aria-keyshortcuts="Control+. Meta+."
      aria-label={ariaLabel}
      aria-pressed={active}
      className={`room-rail-link relative flex cursor-pointer select-none items-center ${
        active ? "text-app-ink" : "text-app-muted"
      } ${dragging ? "opacity-50" : ""}`}
      data-active={active || undefined}
      data-drop-position={dropPosition}
      data-rail-item="action-center"
      data-tooltip-suppressed={suppressCollapsedTooltip ? "true" : undefined}
      draggable
      onClick={onClick}
      onContextMenu={onContextMenu}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragStart={onDragStart}
      onDrop={onDrop}
      onFocus={onPrefetch}
      onPointerEnter={onPrefetch}
      ref={ref}
      style={
        suppressCollapsedTooltip
          ? {
              background: "hsl(var(--town-sidebar-muted))",
              color: "hsl(var(--town-sidebar-foreground))",
              paddingRight: 0,
              width: "32px",
            }
          : undefined
      }
      title={suppressCollapsedTooltip ? undefined : ariaLabel}
      type="button"
    >
      <RoomRailGlyph icon={PRIMARY_NAV_PRESENTATION["action-center"].icon} />
      {suppressCollapsedTooltip ? null : (
        <span className="primary-navigation-label truncate">{label}</span>
      )}
      {runningCount > 0 ? (
        <CalmStatusDot
          className={
            expanded
              ? "ml-auto mr-2.5"
              : "room-rail-badge pointer-events-none absolute top-1.5 right-1.5"
          }
          data-testid="action-center-running-dot"
          tone={hasBackgroundTasks ? "running" : "queued"}
        />
      ) : null}
    </button>
  );
}
