import {
  ArrowRight01Icon,
  Cancel01Icon,
  CubeIcon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense } from "react";
import { Link } from "react-router";

import { useTheme } from "@/app/theme";
import { Icon } from "@/components/ui/icon";
import { FigurePicker } from "@/features/agent-tower-lingerx/figure-picker";
import {
  family as albumFamily,
  players,
} from "@/features/agent-tower-lingerx/pocket/album/album.messages";
import PocketMini from "@/features/agent-tower-lingerx/pocket/album/mini";
import type { Player } from "@/features/agent-tower-lingerx/pocket/album/seating";
import type { StudioHistoryState } from "@/features/live-studio/studio-hash";
import { useT } from "@/i18n/use-translation";

import type { CanvasAgentFigureInfo } from "./canvas-figure-sync";
import { opsCanvasMessages as m } from "./ops-canvas.messages";

const LazyCanvasTurntableStage = lazy(() => import("./canvas-turntable-stage"));

export interface CanvasTurntablePopoverProps {
  readonly nodeId: string;
  readonly actorId: string;
  readonly agentTitle: string;
  readonly figureInfo: CanvasAgentFigureInfo;
  readonly reducedMotion: boolean;
  readonly visible: boolean;
  readonly towerHref: string;
  readonly towerState?: StudioHistoryState;
  readonly roomHref?: string | null;
  readonly onSelectFigure: (actorId: string, figureId: Player) => void;
  readonly onResetFigure: (actorId: string) => void;
  readonly onBeforeOpenTower: () => void;
  readonly onClose: () => void;
}

function TurntableFallback({
  figureColor,
  figureId,
  label,
}: {
  readonly figureColor: string;
  readonly figureId: string;
  readonly label: string;
}) {
  return (
    <div
      className="flex shrink-0 flex-col items-center justify-center gap-2 rounded-xl border border-border bg-app-surface-soft"
      data-testid="ops-canvas-turntable-suspense"
      style={{ height: "clamp(136px, 21vh, 172px)", minHeight: 136 }}
    >
      <PocketMini color={figureColor} figure={figureId} size={84} />
      <span className="text-2xs font-medium text-app-muted">{label}</span>
    </div>
  );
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
  const figureLabel = t(players[figureInfo.figure]);
  const familyLabel = t(albumFamily(figureInfo.figure));

  return (
    <aside
      aria-label={t(m.turntableTitle)}
      className="absolute right-4 top-16 z-40 flex flex-col gap-3 overflow-hidden rounded-2xl border border-border bg-app-surface/95 p-3.5 text-app-ink shadow-lg backdrop-blur-md"
      data-agent-id={actorId}
      data-figure-id={figureInfo.figure}
      data-node-id={nodeId}
      data-testid="ops-canvas-turntable-popover"
      role="dialog"
      style={{
        maxHeight: "calc(100% - 8.25rem)",
        width: "min(352px, calc(100vw - 2rem))",
      }}
    >
      <header className="flex shrink-0 items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-sm font-semibold text-app-ink">
              {agentTitle}
            </h2>
            <span
              className="shrink-0 rounded-md border border-border bg-app-surface-soft px-1.5 py-0.5 text-2xs font-medium tabular-nums text-app-muted"
              data-testid="ops-canvas-turntable-number"
            >
              #{figureInfo.number}
            </span>
          </div>
          <p className="mt-0.5 truncate text-xs text-app-muted">
            {figureLabel} · {familyLabel}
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

      <Suspense
        fallback={
          <TurntableFallback
            figureColor={figureInfo.color}
            figureId={figureInfo.figure}
            label={t(m.turntableLoading)}
          />
        }
      >
        <LazyCanvasTurntableStage
          dark={resolved === "dark"}
          figureColor={figureInfo.color}
          figureId={figureInfo.figure}
          figureLabel={figureLabel}
          reducedMotion={reducedMotion}
          visible={visible}
        />
      </Suspense>

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain border-t border-border pt-2.5">
        <span className="shrink-0 text-2xs font-semibold text-app-muted">
          {t(m.turntablePickerHeading)}
        </span>
        <FigurePicker
          characterMode="minis"
          currentFigure={figureInfo.figure}
          hasOverride={figureInfo.hasOverride}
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
