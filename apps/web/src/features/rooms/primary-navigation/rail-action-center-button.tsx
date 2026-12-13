import type { DragEvent, MouseEvent, Ref } from "react";

import { useT } from "@/i18n/use-translation";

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
  const passiveDotTone = hasBackgroundTasks ? "bg-app-success" : "bg-app-info";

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
      title={ariaLabel}
      type="button"
    >
      <RoomRailGlyph icon={PRIMARY_NAV_PRESENTATION["action-center"].icon} />
      <span className="primary-navigation-label truncate">{label}</span>
      {runningCount > 0 ? (
        <span
          aria-hidden="true"
          className={
            expanded
              ? `ml-auto mr-2.5 size-1.5 shrink-0 rounded-full motion-safe:animate-pulse ${passiveDotTone}`
              : `room-rail-badge pointer-events-none absolute top-1.5 right-1.5 size-1.5 rounded-full motion-safe:animate-pulse ${passiveDotTone}`
          }
          data-testid="action-center-running-dot"
        />
      ) : null}
    </button>
  );
}
