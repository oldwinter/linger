import {
  forwardRef,
  memo,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from "react";

import type { OpsCanvasViewport } from "./ops-canvas-types";

export interface OpsCanvasDotGridHandle {
  setTransform: (x: number, y: number, zoom: number) => void;
}

export interface OpsCanvasDotGridProps {
  readonly viewport: OpsCanvasViewport;
}

const BASE_GRID_STEP = 28;
const COARSE_GRID_ZOOM = 0.48;

function applyPatternTransform(
  patternEl: SVGPatternElement | null,
  dotEl: SVGCircleElement | null,
  x: number,
  y: number,
  zoom: number,
  lastZoomRef: { current: number },
) {
  if (!patternEl) return;
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const scaleFactor = safeZoom < COARSE_GRID_ZOOM ? 2 : 1;
  const step = BASE_GRID_STEP * scaleFactor;
  const screenStep = step * safeZoom;
  // Keep pattern origin wrapped within [0, screenStep) to avoid floating-point drift at huge coordinates.
  const offsetX = ((x % screenStep) + screenStep) % screenStep;
  const offsetY = ((y % screenStep) + screenStep) % screenStep;
  patternEl.setAttribute(
    "patternTransform",
    `translate(${offsetX.toFixed(2)} ${offsetY.toFixed(2)}) scale(${safeZoom.toFixed(4)})`,
  );
  if (lastZoomRef.current !== safeZoom) {
    lastZoomRef.current = safeZoom;
    patternEl.setAttribute("width", String(step));
    patternEl.setAttribute("height", String(step));
    if (dotEl) {
      const radius = Math.min(2.1, Math.max(0.95, 1.15 / Math.sqrt(safeZoom)));
      dotEl.setAttribute("r", radius.toFixed(2));
      dotEl.setAttribute("cx", String(step * 0.5));
      dotEl.setAttribute("cy", String(step * 0.5));
    }
  }
}

/**
 * Compositor-friendly SVG `<pattern>` dot grid that tracks continuous zoom and
 * pan imperatively via ref without mutating `background-position` or
 * `background-size` on the stage root.
 */
export const OpsCanvasDotGrid = memo(
  forwardRef<OpsCanvasDotGridHandle, OpsCanvasDotGridProps>(
    function OpsCanvasDotGrid({ viewport }, ref) {
      const patternId = useId();
      const patternRef = useRef<SVGPatternElement>(null);
      const dotRef = useRef<SVGCircleElement>(null);
      const lastZoomRef = useRef<number>(-1);

      useLayoutEffect(() => {
        applyPatternTransform(
          patternRef.current,
          dotRef.current,
          viewport.x,
          viewport.y,
          viewport.zoom,
          lastZoomRef,
        );
      }, [viewport.x, viewport.y, viewport.zoom]);

      useImperativeHandle(
        ref,
        () => ({
          setTransform(x: number, y: number, zoom: number) {
            applyPatternTransform(
              patternRef.current,
              dotRef.current,
              x,
              y,
              zoom,
              lastZoomRef,
            );
          },
        }),
        [],
      );

      return (
        <svg
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 h-full w-full"
          data-testid="ops-canvas-dot-grid"
        >
          <defs>
            <pattern
              height={BASE_GRID_STEP}
              id={patternId}
              patternUnits="userSpaceOnUse"
              ref={patternRef}
              width={BASE_GRID_STEP}
            >
              <circle
                cx={BASE_GRID_STEP * 0.5}
                cy={BASE_GRID_STEP * 0.5}
                fill="var(--app-border)"
                r={1.15}
                ref={dotRef}
              />
            </pattern>
          </defs>
          <rect fill={`url(#${patternId})`} height="100%" width="100%" />
        </svg>
      );
    },
  ),
);
