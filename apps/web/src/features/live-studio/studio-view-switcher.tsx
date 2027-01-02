import type { MouseEvent } from "react";
import { Link } from "react-router";

import { opsCanvasEntryMessages as cm } from "@/features/agent-ops-canvas-lingerx/ops-canvas-entry.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { StudioHistoryState } from "./studio-hash";

export type StudioViewKind = "tower" | "canvas" | "cards";

export interface StudioViewSwitcherProps {
  readonly activeView: StudioViewKind;
  readonly towerHref: string;
  readonly canvasHref: string;
  readonly cardsHref: string;
  readonly towerState?: StudioHistoryState;
  readonly canvasState?: StudioHistoryState;
  readonly onBeforeSelectTower?: (event: MouseEvent<HTMLAnchorElement>) => void;
  readonly onBeforeSelectCanvas?: (
    event: MouseEvent<HTMLAnchorElement>,
  ) => void;
  readonly onBeforeSelectCards?: (event: MouseEvent<HTMLAnchorElement>) => void;
  readonly variant?: "glass" | "surface" | "inline";
  readonly compact?: boolean;
  readonly ariaLabel?: string;
  readonly testId?: string;
  readonly towerAriaLabel?: string;
  readonly canvasAriaLabel?: string;
  readonly cardsAriaLabel?: string;
  readonly view3dLabel?: string;
  readonly canvasLabel?: string;
  readonly view2dLabel?: string;
  readonly className?: string;
}

const CONTAINER_CLASSES: Readonly<
  Record<"glass" | "surface" | "inline", string>
> = {
  glass:
    "pointer-events-auto inline-flex items-center gap-0.5 rounded-2xl border border-border bg-app-surface/75 p-1 text-app-ink shadow-lg backdrop-blur-md",
  inline: "inline-flex items-center gap-0.5",
  surface:
    "pointer-events-auto inline-flex items-center gap-0.5 rounded-2xl border border-border bg-app-surface/95 p-1 text-app-ink shadow-sm",
};

/**
 * Unified top-left segmented view switcher shared across 3D Agent Tower,
 * 2D Ops Canvas, and 2D Live Studio Cards in a fixed spatial order:
 * `[ 3D | Canvas | 2D ]` (localized via `cm.canvasViewTab`).
 */
export function StudioViewSwitcher({
  activeView,
  ariaLabel,
  canvasAriaLabel,
  canvasHref,
  canvasLabel,
  canvasState,
  cardsAriaLabel,
  cardsHref,
  className,
  compact = false,
  onBeforeSelectCanvas,
  onBeforeSelectCards,
  onBeforeSelectTower,
  testId = "studio-view-switcher",
  towerAriaLabel,
  towerHref,
  towerState,
  variant = "surface",
  view2dLabel = "2D",
  view3dLabel = "3D",
}: StudioViewSwitcherProps) {
  const t = useT();
  const resolvedCanvasLabel = canvasLabel ?? t(cm.canvasViewTab);

  const pillBase = cn(
    "inline-flex shrink-0 items-center justify-center rounded-full text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
    compact ? "px-2.5 py-1" : "px-3 py-1.5",
  );
  const pillActive = cn(pillBase, "bg-app-ink text-app-surface shadow-xs");
  const pillIdle = cn(pillBase, "text-app-ink hover:bg-app-hover");

  return (
    <div
      aria-label={ariaLabel}
      className={cn(CONTAINER_CLASSES[variant], className)}
      data-active-view={activeView}
      data-testid={testId}
      role="group"
    >
      {activeView === "tower" ? (
        <span aria-current="page" className={pillActive}>
          {view3dLabel}
        </span>
      ) : (
        <Link
          aria-label={towerAriaLabel}
          className={pillIdle}
          onClick={onBeforeSelectTower}
          state={towerState}
          to={towerHref}
        >
          {view3dLabel}
        </Link>
      )}

      {activeView === "canvas" ? (
        <span aria-current="page" className={pillActive}>
          {resolvedCanvasLabel}
        </span>
      ) : (
        <Link
          aria-label={canvasAriaLabel}
          className={pillIdle}
          onClick={onBeforeSelectCanvas}
          state={canvasState}
          to={canvasHref}
        >
          {resolvedCanvasLabel}
        </Link>
      )}

      {activeView === "cards" ? (
        <span aria-current="page" className={pillActive}>
          {view2dLabel}
        </span>
      ) : (
        <Link
          aria-label={cardsAriaLabel}
          className={pillIdle}
          onClick={onBeforeSelectCards}
          to={cardsHref}
        >
          {view2dLabel}
        </Link>
      )}
    </div>
  );
}
