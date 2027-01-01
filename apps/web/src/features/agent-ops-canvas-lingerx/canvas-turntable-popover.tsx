import {
  ArrowRight01Icon,
  Cancel01Icon,
  CubeIcon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { useTheme } from "@/app/theme";
import { withLocalPreloadRetry } from "@/app/vite-preload-recovery";
import { Icon } from "@/components/ui/icon";
import { FigurePicker } from "@/features/agent-tower-lingerx/figure-picker";
import {
  family as albumFamily,
  players,
} from "@/features/agent-tower-lingerx/pocket/album/album.messages";
import type { Player } from "@/features/agent-tower-lingerx/pocket/album/seating";
import type { StudioHistoryState } from "@/features/live-studio/studio-hash";
import { useT } from "@/i18n/use-translation";

import type { CanvasAgentFigureInfo } from "./canvas-figure-sync";
import {
  CANVAS_TURNTABLE_POPOVER_STYLE,
  CanvasTurntableErrorBoundary,
  CanvasTurntablePreviewBox,
} from "./canvas-turntable-shell";
import { opsCanvasMessages as m } from "./ops-canvas.messages";

const LazyCanvasTurntableStage = lazy(() =>
  withLocalPreloadRetry(() => import("./canvas-turntable-stage")),
);

export interface CanvasTurntablePopoverProps {
  readonly nodeId: string;
  readonly actorId: string;
  readonly agentTitle: string;
  readonly figureInfo?: CanvasAgentFigureInfo;
  readonly reducedMotion: boolean;
  readonly visible: boolean;
  readonly towerHref: string;
  readonly towerState?: StudioHistoryState;
  readonly roomHref?: string | null;
  readonly manageFocusRestore?: boolean;
  readonly onSelectFigure: (actorId: string, figureId: Player) => void;
  readonly onResetFigure: (actorId: string) => void;
  readonly onBeforeOpenTower: () => void;
  readonly onClose: () => void;
}

/**
 * Raycast x Orca floating 3D Turntable Inspector popover for 2D Ops Canvas.
 * Loaded lazily on demand; swaps target agents inside a single WebGL2 stage
 * instance and persists figure overrides strictly in tenant-scoped preferences.
 */
export default function CanvasTurntablePopover({
  actorId,
  agentTitle,
  figureInfo,
  manageFocusRestore = true,
  nodeId,
  onBeforeOpenTower,
  onClose,
  onResetFigure,
  onSelectFigure,
  reducedMotion,
  roomHref,
  towerHref,
  towerState,
  visible,
}: CanvasTurntablePopoverProps) {
  const t = useT();
  const { resolved } = useTheme();
  const dialogRef = useRef<HTMLElement | null>(null);
  const figureLabel = figureInfo ? t(players[figureInfo.figure]) : null;
  const familyLabel = figureInfo ? t(albumFamily(figureInfo.figure)) : null;

  const [previousFocus] = useState<HTMLElement | null>(() =>
    manageFocusRestore &&
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );

  // Move focus into the dialog cleanly without scrolling ancestors; restore on
  // unmount when rendered standalone without `CanvasTurntableBoundary`.
  useEffect(() => {
    const dialogEl = dialogRef.current;
    dialogEl?.focus({ preventScroll: true });
    return () => {
      if (!previousFocus?.isConnected || typeof document === "undefined") {
        return;
      }
      const current = document.activeElement;
      if (
        !current ||
        current === document.body ||
        dialogEl?.contains(current)
      ) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [previousFocus]);

  return (
    <aside
      aria-label={t(m.turntableTitle)}
      className="absolute right-4 top-16 z-40 flex flex-col gap-3 overflow-hidden rounded-2xl border border-border bg-app-surface/95 p-3.5 text-app-ink shadow-lg backdrop-blur-md focus-visible:outline-none"
      data-agent-id={actorId}
      data-figure-id={figureInfo?.figure ?? ""}
      data-node-id={nodeId}
      data-testid="ops-canvas-turntable-popover"
      ref={dialogRef}
      role="dialog"
      style={CANVAS_TURNTABLE_POPOVER_STYLE}
      tabIndex={-1}
    >
      <header className="flex shrink-0 items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-sm font-semibold text-app-ink">
              {agentTitle}
            </h2>
            {figureInfo ? (
              <span
                className="shrink-0 rounded-md border border-border bg-app-surface-soft px-1.5 py-0.5 text-2xs font-medium tabular-nums text-app-muted"
                data-testid="ops-canvas-turntable-number"
              >
                #{figureInfo.number}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 truncate text-xs text-app-muted">
            {figureLabel && familyLabel
              ? `${figureLabel} · ${familyLabel}`
              : t(m.turntableTitle)}
          </p>
        </div>
        <button
          aria-label={t(m.turntableCloseAria)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-app-surface-soft text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-turntable-close"
          data-voice-close=""
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </header>

      {figureInfo ? (
        <CanvasTurntableErrorBoundary
          fallback={
            <CanvasTurntablePreviewBox
              figureInfo={figureInfo}
              label={t(m.turntableStillPreview)}
              testId="ops-canvas-turntable-fallback"
            />
          }
          resetKey={`${actorId}:${figureInfo.figure}`}
        >
          <Suspense
            fallback={
              <CanvasTurntablePreviewBox
                figureInfo={figureInfo}
                label={t(m.turntableLoading)}
                testId="ops-canvas-turntable-suspense"
              />
            }
          >
            <LazyCanvasTurntableStage
              dark={resolved === "dark"}
              figureColor={figureInfo.color}
              figureId={figureInfo.figure}
              figureLabel={figureLabel ?? agentTitle}
              reducedMotion={reducedMotion}
              visible={visible}
            />
          </Suspense>
        </CanvasTurntableErrorBoundary>
      ) : (
        <CanvasTurntablePreviewBox
          label={t(m.turntablePickPrompt)}
          testId="ops-canvas-turntable-unassigned"
        />
      )}

      <div
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden border-t border-border pt-2.5"
        data-testid="ops-canvas-turntable-picker-section"
      >
        <span
          className="shrink-0 text-2xs font-semibold text-app-muted"
          data-testid="ops-canvas-turntable-picker-heading"
        >
          {t(m.turntablePickerHeading)}
        </span>
        <FigurePicker
          characterMode="minis"
          currentFigure={figureInfo?.figure}
          fillHeight
          hasOverride={Boolean(figureInfo?.hasOverride)}
          onReset={() => onResetFigure(actorId)}
          onSelect={(figureId) => onSelectFigure(actorId, figureId)}
          onSwitchToMinis={() => undefined}
        />
      </div>

      <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border pt-2.5">
        <Link
          className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-full bg-app-ink px-3 text-xs font-medium text-app-surface transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-view-in-tower"
          onClick={onBeforeOpenTower}
          state={towerState}
          to={towerHref}
        >
          <Icon icon={CubeIcon} size={14} />
          <span>{t(m.turntableViewInTower)}</span>
        </Link>
        {roomHref ? (
          <Link
            className="inline-flex h-8 items-center gap-0.5 rounded-full border border-border bg-app-surface px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="ops-canvas-turntable-open-room"
            to={roomHref}
          >
            <span>{t(m.openRoom)}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </Link>
        ) : null}
      </footer>
    </aside>
  );
}
