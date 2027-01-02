import {
  CrosshairIcon,
  Download04Icon,
  File01Icon,
  FolderAddIcon,
  Layers01Icon,
  LayoutGridIcon,
  MinusSignIcon,
  PlusSignIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { memo } from "react";
import { Link, useLocation } from "react-router";

import { Icon } from "@/components/ui/icon";
import {
  buildStudioUrl,
  type StudioHistoryState,
} from "@/features/live-studio/studio-hash";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { opsCanvasEntryMessages as cm } from "./ops-canvas-entry.messages";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type { OpsCanvasLens } from "./ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./workflow-phase3-lingerx/ops-canvas-phase3.messages";

const SURFACE_BAR =
  "pointer-events-auto flex items-center gap-0.5 rounded-2xl border border-border bg-app-surface/95 p-1 text-app-ink shadow-sm xl:gap-1";
const PILL_BASE =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:px-3 xl:py-1.5";
const PILL_IDLE = `${PILL_BASE} text-app-ink hover:bg-app-hover`;
const PILL_ACTIVE = `${PILL_BASE} bg-primary text-primary-foreground`;

export interface OpsCanvasHudProps {
  readonly lens: OpsCanvasLens;
  readonly zoom: number;
  readonly needsYouCount: number;
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly isExporting: boolean;
  readonly isRefreshing: boolean;
  readonly listHref?: string;
  readonly towerHref?: string;
  readonly towerState?: StudioHistoryState;
  readonly onBeforeNavigateStudio?: () => void;
  readonly onLensChange: (lens: OpsCanvasLens) => void;
  readonly onAutoArrange: () => void;
  readonly onCreateGroup: () => void;
  readonly onCreateZone: () => void;
  readonly onOpenWorkflowDrawer?: () => void;
  readonly onExportCanvas: () => void;
  readonly onRefresh: () => void;
  readonly onRedLightFlight: () => void;
  readonly onZoomIn: () => void;
  readonly onZoomOut: () => void;
  readonly onCenterZoom: () => void;
  readonly onFitAll: () => void;
}

/**
 * Floating top/bottom HUD for the 2D Ops Canvas: 2D/Canvas/3D switcher,
 * 3-lens toggle, Red-Light Flight pill (`N`), Auto-arrange, New Group,
 * New Zone, Export `.canvas`, and tabular zoom controls.
 * Designed to stay on one clean row at 768–1024px without blur backdrop
 * readback overhead or toast overlap.
 */
export const OpsCanvasHud = memo(function OpsCanvasHud({
  isExporting,
  isRefreshing,
  lens,
  listHref,
  needsYouCount,
  onAutoArrange,
  onBeforeNavigateStudio,
  onCenterZoom,
  onCreateGroup,
  onCreateZone,
  onExportCanvas,
  onFitAll,
  onLensChange,
  onOpenWorkflowDrawer,
  onRedLightFlight,
  onRefresh,
  onZoomIn,
  onZoomOut,
  readOnly,
  simple,
  towerHref,
  towerState,
  zoom,
}: OpsCanvasHudProps) {
  const t = useT();
  const location = useLocation();
  const zoomPct = Math.round(zoom * 100);

  return (
    <>
      <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-wrap items-center justify-between gap-1.5 px-3 py-2.5 sm:px-4 sm:py-3">
        <div className="flex min-w-0 items-center gap-1.5 xl:gap-2">
          <nav
            aria-label={t(m.switchViewAria)}
            className={SURFACE_BAR}
            data-testid="ops-canvas-view-switcher"
          >
            <Link
              className={PILL_IDLE}
              onClick={onBeforeNavigateStudio}
              to={listHref ?? buildStudioUrl(location, "")}
            >
              {t(m.view2d)}
            </Link>
            <span aria-current="page" className={PILL_ACTIVE}>
              {t(cm.canvasViewTab)}
            </span>
            <Link
              className={PILL_IDLE}
              onClick={onBeforeNavigateStudio}
              state={towerState}
              to={towerHref ?? buildStudioUrl(location, "#tower")}
            >
              {t(m.view3d)}
            </Link>
          </nav>

          <div
            aria-label={t(m.lensGroupAria)}
            className={SURFACE_BAR}
            data-testid="ops-canvas-lens-switcher"
            role="group"
          >
            {(
              [
                ["topology", m.lensTopology],
                ["lanes", m.lensLanes],
                ["focus", m.lensFocus],
              ] as const
            ).map(([key, label]) => (
              <button
                aria-pressed={lens === key}
                className={lens === key ? PILL_ACTIVE : PILL_IDLE}
                data-testid={`ops-canvas-lens-${key}`}
                data-voice-readonly=""
                key={key}
                onClick={() => onLensChange(key)}
                type="button"
              >
                {t(label)}
              </button>
            ))}
          </div>

          <div
            className="pointer-events-auto hidden items-center rounded-2xl border border-border px-3 py-1.5 shadow-sm xl:flex"
            style={{
              backgroundColor:
                "color-mix(in oklab, var(--app-surface) 90%, transparent)",
            }}
          >
            <h1 className="text-xs font-semibold text-app-ink">
              {t(simple ? m.everydayTitle : m.engineeringTitle)}
            </h1>
          </div>
        </div>

        <div className={SURFACE_BAR}>
          <button
            aria-label={t(m.redLightJumpAria)}
            className={cn(
              PILL_BASE,
              needsYouCount > 0
                ? "border border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text) hover:bg-app-hover"
                : "text-app-muted hover:bg-app-hover",
            )}
            data-testid="ops-canvas-red-light-flight"
            data-voice-readonly=""
            disabled={needsYouCount === 0}
            onClick={onRedLightFlight}
            type="button"
          >
            <CalmStatusDot
              size="xs"
              tone={needsYouCount > 0 ? "attention" : "success"}
            />
            <span className="tabular-nums">
              {needsYouCount > 0
                ? t(m.redLightCount, { count: needsYouCount })
                : t(m.redLightClear)}
            </span>
            {needsYouCount > 0 ? (
              <kbd className="rounded border border-(--app-status-warning-border) px-1 text-2xs font-semibold">
                N
              </kbd>
            ) : null}
          </button>

          <button
            aria-label={t(m.autoArrange)}
            className={PILL_IDLE}
            data-testid="ops-canvas-auto-arrange"
            data-voice-readonly=""
            onClick={onAutoArrange}
            title={t(m.autoArrange)}
            type="button"
          >
            <Icon icon={LayoutGridIcon} size={14} />
            <span className="hidden xl:inline">{t(m.autoArrange)}</span>
          </button>

          {!readOnly ? (
            <button
              aria-label={t(m.newGroup)}
              className={PILL_IDLE}
              data-testid="ops-canvas-new-group"
              data-voice-risk="confirm"
              onClick={onCreateGroup}
              title={t(m.newGroup)}
              type="button"
            >
              <Icon icon={FolderAddIcon} size={14} />
              <span className="hidden xl:inline">{t(m.newGroup)}</span>
            </button>
          ) : null}

          {!readOnly ? (
            <button
              aria-label={t(m.newZone)}
              className={PILL_IDLE}
              data-testid="ops-canvas-new-zone"
              data-voice-risk="confirm"
              onClick={onCreateZone}
              title={t(m.newZone)}
              type="button"
            >
              <Icon icon={Layers01Icon} size={14} />
              <span className="hidden xl:inline">{t(m.newZone)}</span>
            </button>
          ) : null}

          {!readOnly && onOpenWorkflowDrawer ? (
            <button
              aria-label={t(p3.hudWorkflowButtonAria)}
              className={PILL_IDLE}
              data-testid="ops-canvas-workflow-btn"
              data-voice-readonly=""
              onClick={onOpenWorkflowDrawer}
              title={t(p3.hudWorkflowButton)}
              type="button"
            >
              <Icon icon={File01Icon} size={14} />
              <span className="hidden xl:inline">
                {t(p3.hudWorkflowButton)}
              </span>
            </button>
          ) : null}

          {!readOnly ? (
            <button
              aria-label={t(m.exportCanvas)}
              className={PILL_IDLE}
              data-testid="ops-canvas-export"
              data-voice-readonly=""
              disabled={isExporting}
              onClick={onExportCanvas}
              title={t(m.exportCanvas)}
              type="button"
            >
              <Icon icon={Download04Icon} size={14} />
              <span className="hidden 2xl:inline">
                {isExporting ? t(m.exportingCanvas) : t(m.exportCanvas)}
              </span>
            </button>
          ) : null}

          <button
            aria-label={t(m.refreshCanvas)}
            className={PILL_IDLE}
            data-testid="ops-canvas-refresh"
            data-voice-readonly=""
            disabled={isRefreshing}
            onClick={onRefresh}
            title={t(m.refreshCanvas)}
            type="button"
          >
            <Icon icon={RefreshIcon} size={14} />
          </button>
        </div>
      </div>

      <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex items-center justify-between gap-2 px-3 sm:px-4">
        <div
          className="pointer-events-auto hidden rounded-full border border-border px-3 py-1.5 text-2xs text-app-muted shadow-sm lg:block"
          style={{
            backgroundColor:
              "color-mix(in oklab, var(--app-surface) 90%, transparent)",
          }}
        >
          {t(m.keyboardHint)}
        </div>

        <div
          className={cn(SURFACE_BAR, "ml-auto")}
          data-testid="ops-canvas-zoom-controls"
        >
          <button
            aria-label={t(m.zoomOut)}
            className={PILL_IDLE}
            data-testid="ops-canvas-zoom-out"
            data-voice-readonly=""
            onClick={onZoomOut}
            type="button"
          >
            <Icon icon={MinusSignIcon} size={14} />
          </button>
          <button
            aria-label={t(m.centerView)}
            className={cn(PILL_IDLE, "w-14 font-mono tabular-nums")}
            data-testid="ops-canvas-zoom-readout"
            data-voice-readonly=""
            onClick={onCenterZoom}
            type="button"
          >
            {zoomPct}%
          </button>
          <button
            aria-label={t(m.zoomIn)}
            className={PILL_IDLE}
            data-testid="ops-canvas-zoom-in"
            data-voice-readonly=""
            onClick={onZoomIn}
            type="button"
          >
            <Icon icon={PlusSignIcon} size={14} />
          </button>
          <button
            aria-label={t(m.fitAll)}
            className={PILL_IDLE}
            data-testid="ops-canvas-fit-all"
            data-voice-readonly=""
            onClick={onFitAll}
            type="button"
          >
            <Icon icon={CrosshairIcon} size={14} />
          </button>
        </div>
      </div>
    </>
  );
});
