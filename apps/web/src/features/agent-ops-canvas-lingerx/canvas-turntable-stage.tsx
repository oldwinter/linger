import { Rotate360Icon } from "@hugeicons/core-free-icons";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import PocketMini from "@/features/agent-tower-lingerx/pocket/album/mini";
import {
  createTurntable,
  type Turntable,
} from "@/features/agent-tower-lingerx/pocket/album/turntable";
import { useT } from "@/i18n/use-translation";

import { CANVAS_TURNTABLE_STAGE_STYLE } from "./canvas-turntable-shell";
import { opsCanvasMessages as m } from "./ops-canvas.messages";

export interface CanvasTurntableStageProps {
  readonly figureId: string;
  readonly figureColor: string;
  readonly figureLabel: string;
  readonly dark: boolean;
  readonly reducedMotion: boolean;
  readonly visible: boolean;
}

const AUTO_SPIN_DEG_PER_SEC = 18;
const INITIAL_YAW_DEG = 18;

/**
 * Lazily loaded single-WebGL2 3D Turntable stage for the 2D Ops Canvas figure
 * inspector. Reuses `createTurntable(..., { useSharedCache: true })` and
 * `FigureCache` cleanly, keeping strictly <= 1 WebGL context alive while open
 * and synchronously releasing GPU resources on unmount.
 */
export default function CanvasTurntableStage({
  dark,
  figureColor,
  figureId,
  figureLabel,
  reducedMotion,
  visible,
}: CanvasTurntableStageProps) {
  const t = useT();
  const stageHostRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<Turntable | null>(null);
  const angleRef = useRef<number>(INITIAL_YAW_DEG);
  const draggingRef = useRef<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startAngle: number;
  } | null>(null);

  const [stageReady, setStageReady] = useState(false);
  const [webglUnavailable, setWebglUnavailable] = useState(false);
  const [loadedFigureId, setLoadedFigureId] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [displayAngle, setDisplayAngle] = useState(INITIAL_YAW_DEG);
  const [userRotated, setUserRotated] = useState(false);

  const active = stageReady && !webglUnavailable && loadedFigureId === figureId;

  // Mount ONE pooled WebGL2 turntable synchronously before paint so the initial
  // figure load starts in the same commit without an extra render round-trip.
  useLayoutEffect(() => {
    const host = stageHostRef.current;
    if (!host || typeof WebGL2RenderingContext === "undefined") {
      setWebglUnavailable(true);
      return undefined;
    }
    let disposed = false;
    let instance: Turntable | null = null;

    const handleLost = () => {
      if (disposed) return;
      instance?.dispose();
      instance = null;
      stageRef.current = null;
      setStageReady(false);
      setWebglUnavailable(true);
    };

    try {
      instance = createTurntable(host, handleLost, {
        pooled: true,
        useSharedCache: true,
      });
      stageRef.current = instance;
      setStageReady(true);
    } catch {
      setWebglUnavailable(true);
    }

    return () => {
      disposed = true;
      draggingRef.current = null;
      stageRef.current = null;
      instance?.dispose();
    };
  }, []);

  // Swap target figure inside the single WebGL2 turntable when figureId changes.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;
    const controller = new AbortController();
    setLoadFailed(false);
    setLoadedFigureId(null);
    angleRef.current = INITIAL_YAW_DEG;
    setDisplayAngle(INITIAL_YAW_DEG);
    setUserRotated(false);

    void stage.show(figureId, INITIAL_YAW_DEG, controller.signal).then(
      () => {
        if (!controller.signal.aborted) {
          setLoadedFigureId(figureId);
        }
      },
      () => {
        if (!controller.signal.aborted) {
          setLoadFailed(true);
        }
      },
    );

    return () => {
      controller.abort();
      draggingRef.current = null;
    };
  }, [figureId, stageReady]);

  // Gentle auto-turntable spin; honors prefers-reduced-motion, hidden tab, and drag.
  useEffect(() => {
    if (!active || reducedMotion || !visible) return undefined;
    let rafId = 0;
    let lastTs: number | null = null;
    const tick = (ts: number) => {
      const stage = stageRef.current;
      if (!stage) return;
      if (lastTs !== null && !draggingRef.current) {
        const dt = Math.min(0.05, Math.max(0, (ts - lastTs) / 1000));
        const next = (angleRef.current + dt * AUTO_SPIN_DEG_PER_SEC) % 360;
        angleRef.current = next;
        stage.rotate(next);
      }
      lastTs = ts;
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [active, reducedMotion, visible]);

  function applyYaw(nextRaw: number, markUser = true) {
    const yaw = ((nextRaw % 360) + 360) % 360;
    angleRef.current = yaw;
    setDisplayAngle(Math.round(yaw));
    if (markUser) setUserRotated(true);
    stageRef.current?.rotate(yaw);
  }

  return (
    <div
      className="relative flex shrink-0 flex-col items-center justify-center overflow-hidden rounded-xl border border-border bg-app-surface-soft"
      data-reduced-motion={reducedMotion ? "true" : "false"}
      data-testid="ops-canvas-turntable-stage"
      data-turntable-active={active ? "true" : "false"}
      style={{
        ...CANVAS_TURNTABLE_STAGE_STYLE,
        backgroundImage: dark
          ? "radial-gradient(ellipse 68% 58% at 50% 48%, color-mix(in oklab, var(--app-surface) 72%, transparent), transparent 76%)"
          : "radial-gradient(ellipse 68% 58% at 50% 48%, color-mix(in oklab, var(--app-surface) 92%, transparent), transparent 78%)",
      }}
    >
      {!active ? (
        <div
          className="pointer-events-none flex flex-col items-center justify-center gap-2"
          data-testid="ops-canvas-turntable-fallback"
        >
          <PocketMini color={figureColor} figure={figureId} size={72} />
          <span className="text-2xs font-medium text-app-muted">
            {webglUnavailable || loadFailed
              ? t(m.turntableStillPreview)
              : t(m.turntableLoading)}
          </span>
        </div>
      ) : null}

      <div
        aria-hidden={!active}
        aria-label={t(m.turntableRotateAria, { name: figureLabel })}
        aria-valuemax={359}
        aria-valuemin={0}
        aria-valuenow={displayAngle % 360}
        className="absolute inset-0 size-full cursor-grab touch-none active:cursor-grabbing"
        data-testid="ops-canvas-turntable-canvas"
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey || event.altKey) return;
          if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
            applyYaw(angleRef.current - 18);
          } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
            applyYaw(angleRef.current + 18);
          } else if (event.key === "Home") {
            applyYaw(INITIAL_YAW_DEG, false);
            setUserRotated(false);
          } else if (event.key === "End") {
            applyYaw(359);
          } else {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
        }}
        onLostPointerCapture={() => {
          draggingRef.current = null;
        }}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          event.stopPropagation();
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // Synthetic pointer events in unit tests may lack capture.
          }
          draggingRef.current = {
            pointerId: event.pointerId,
            startAngle: angleRef.current,
            startX: event.clientX,
          };
        }}
        onPointerMove={(event) => {
          const drag = draggingRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          const width = Math.max(1, event.currentTarget.clientWidth);
          applyYaw(
            drag.startAngle + ((drag.startX - event.clientX) * 280) / width,
          );
        }}
        onPointerUp={(event) => {
          if (draggingRef.current?.pointerId === event.pointerId) {
            draggingRef.current = null;
          }
        }}
        ref={stageHostRef}
        role="slider"
        style={{ visibility: active ? "visible" : "hidden" }}
        tabIndex={active ? 0 : -1}
      />

      {active ? (
        <div
          className="pointer-events-none absolute inset-x-0 bottom-2 flex items-center justify-center"
          style={{ paddingLeft: 8, paddingRight: 8 }}
        >
          <button
            className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-border bg-app-surface/90 px-2.5 py-1 text-2xs font-medium text-app-muted shadow-xs transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="ops-canvas-turntable-reset-angle"
            data-voice-risk="confirm"
            onClick={() => {
              applyYaw(INITIAL_YAW_DEG, false);
              setUserRotated(false);
            }}
            type="button"
          >
            <Icon icon={Rotate360Icon} size={12} />
            <span>
              {userRotated ? t(m.turntableResetAngle) : t(m.turntableDragHint)}
            </span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
