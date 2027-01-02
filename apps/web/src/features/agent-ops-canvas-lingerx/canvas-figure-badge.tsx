import { memo, useEffect, useRef } from "react";

import PocketMini from "@/features/agent-tower-lingerx/pocket/album/mini";
import { useT } from "@/i18n/use-translation";

import type { CanvasAgentFigureInfo } from "./canvas-figure-sync";
import { scheduleTurntablePreload } from "./canvas-turntable-preload";
import { opsCanvasMessages as m } from "./ops-canvas.messages";

export interface CanvasFigureBadgeProps {
  readonly nodeId: string;
  readonly title: string;
  readonly figureInfo: CanvasAgentFigureInfo;
  readonly compact?: boolean;
  readonly onInspect?: (nodeId: string) => void;
}

/**
 * Zero-WebGL calibrated 9x9 sprite miniature badge rendered inside 2D Ops Canvas
 * agent cards (detail and compact zoom tiers). Clicking opens the lazy single-WebGL2
 * 3D Turntable Inspector popover for this agent.
 */
export const CanvasFigureBadge = memo(function CanvasFigureBadge({
  compact = false,
  figureInfo,
  nodeId,
  onInspect,
  title,
}: CanvasFigureBadgeProps) {
  const t = useT();
  const cancelPreloadRef = useRef<(() => void) | null>(null);
  const label = t(m.figureBadgeInspectAria, {
    figure: `#${figureInfo.number}`,
    title,
  });

  useEffect(
    () => () => {
      cancelPreloadRef.current?.();
      cancelPreloadRef.current = null;
    },
    [],
  );

  const startPreload = () => {
    cancelPreloadRef.current?.();
    cancelPreloadRef.current = scheduleTurntablePreload(figureInfo.figure);
  };

  const stopPreload = () => {
    cancelPreloadRef.current?.();
    cancelPreloadRef.current = null;
  };

  if (compact) {
    return (
      <span
        className="relative inline-flex shrink-0 items-center justify-center rounded-full border border-border bg-app-surface-soft"
        data-figure-id={figureInfo.figure}
        data-figure-number={`#${figureInfo.number}`}
        data-testid={`ops-canvas-figure-badge-${nodeId}`}
        style={{ height: 26, width: 26 }}
      >
        <PocketMini
          color={figureInfo.color}
          figure={figureInfo.figure}
          size={24}
        />
      </span>
    );
  }

  return (
    <button
      aria-label={label}
      className="group relative inline-flex shrink-0 cursor-pointer items-center justify-center rounded-xl border border-border bg-app-surface-soft transition-colors hover:border-border-hover hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-figure-id={figureInfo.figure}
      data-figure-number={`#${figureInfo.number}`}
      data-testid={`ops-canvas-figure-badge-${nodeId}`}
      data-voice-readonly=""
      onBlur={stopPreload}
      onClick={(event) => {
        stopPreload();
        event.stopPropagation();
        onInspect?.(nodeId);
      }}
      onFocus={startPreload}
      onPointerDown={(event) => {
        event.stopPropagation();
      }}
      onPointerEnter={startPreload}
      onPointerLeave={stopPreload}
      style={{ height: 34, width: 34 }}
      title={label}
      type="button"
    >
      <PocketMini
        color={figureInfo.color}
        figure={figureInfo.figure}
        size={30}
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute rounded-md border border-border bg-app-surface px-1 text-2xs font-semibold tabular-nums text-app-ink shadow-xs"
        style={{
          bottom: -5,
          fontSize: 9,
          lineHeight: "13px",
          right: -6,
        }}
      >
        #{figureInfo.number}
      </span>
    </button>
  );
});
