import { Rotate360Icon } from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";
import { withLocalPreloadRetry } from "@/app/vite-preload-recovery";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { m, players } from "./album.messages";
import cover from "./cover.webp";
import { height, width, type Seat } from "./seating";
import type { Turntable } from "./turntable";

export function Portrait({ seat, dark }: { seat: Seat; dark: boolean }) {
  const t = useT();
  const clip = useId();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [stage, setStage] = useState<Turntable | null>();
  const [loaded, setLoaded] = useState<string | null>();
  const [angle, setAngle] = useState(0);
  const drag = useRef<{ id: number; x: number; angle: number } | null>(null);
  const active = !!stage && loaded === seat.id;

  useEffect(() => {
    const el = canvas.current!;
    if (typeof WebGL2RenderingContext === "undefined") {
      setStage(null);
      return;
    }
    let stopped = false;
    let turntable: Turntable | undefined;
    function fallback() {
      if (!stopped) {
        turntable?.dispose();
        setStage(null);
      }
    }
    async function prepare() {
      try {
        const { createTurntable } = await withLocalPreloadRetry(
          () => import("./turntable"),
        );
        if (stopped) return;
        turntable = createTurntable(el, fallback);
        setStage(turntable);
      } catch {
        fallback();
      }
    }
    void prepare();
    return () => {
      stopped = true;
      turntable?.dispose();
    };
  }, []);

  useEffect(() => {
    if (!stage) return;
    setLoaded(undefined);
    setAngle(0);
    const controller = new AbortController();
    // Let rapid keyboard browsing settle before requesting a single model.
    const timer = window.setTimeout(() => {
      void stage.show(seat.id, seat.yaw, controller.signal).then(
        () => {
          if (!controller.signal.aborted) setLoaded(seat.id);
        },
        () => {
          if (!controller.signal.aborted) setLoaded(null);
        },
      );
    }, 140);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      drag.current = null;
      stage.clear();
    };
  }, [stage, seat]);

  function rotate(value: number) {
    const yaw = ((value % 360) + 360) % 360;
    setAngle(yaw);
    stage?.rotate(seat.yaw + yaw);
  }
  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-col items-center">
      <div className="relative min-h-0 w-full flex-1 [container-type:size]">
        <div
          className="pointer-events-none absolute inset-0 rounded-full"
          style={
            dark
              ? {
                  backgroundImage:
                    "radial-gradient(ellipse, #f7d7a444, transparent 70%)",
                }
              : {
                  // Match the turntable's framing on the shorter side, even
                  // when the enlarged canvas is much wider than the figure.
                  backgroundImage:
                    "radial-gradient(ellipse 42% 12% at 54% 84%, #493b3080, #70533644 50%, transparent), radial-gradient(ellipse 48% 39% at 52% 61%, #315d58ca, #46756bb3 53%, #789b8661 79%, transparent)",
                  backgroundSize: "min(100cqw, 100cqh) min(100cqw, 100cqh)",
                  backgroundPosition: "center",
                  backgroundRepeat: "no-repeat",
                }
          }
        />
        {!active && (
          <svg
            aria-hidden="true"
            viewBox={seat.box}
            className="pointer-events-none absolute size-4/5"
            style={{ inset: "10%", filter: "drop-shadow(0 3px 3px #0000001f)" }}
          >
            <defs>
              <clipPath id={clip}>
                <path d={seat.path} clipRule="evenodd" />
              </clipPath>
            </defs>
            <image
              href={cover}
              width={width}
              height={height}
              clipPath={`url(#${clip})`}
            />
          </svg>
        )}
        <canvas
          ref={canvas}
          className="absolute inset-0 size-full cursor-grab touch-none rounded-lg active:cursor-grabbing"
          style={{ visibility: active ? "visible" : "hidden" }}
          role="slider"
          tabIndex={active ? 0 : -1}
          aria-hidden={!active}
          aria-label={t(m.rotate, { name: t(players[seat.id]) })}
          aria-valuemin={0}
          aria-valuemax={359}
          aria-valuenow={Math.round(angle) % 360}
          onPointerDown={(e) => {
            if (!e.isPrimary || e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { id: e.pointerId, x: e.clientX, angle };
          }}
          onPointerMove={(e) => {
            const start = drag.current;
            if (start?.id === e.pointerId)
              rotate(
                start.angle +
                  ((start.x - e.clientX) * 300) / e.currentTarget.clientWidth,
              );
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
          onKeyDown={(e) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            if (e.key === "ArrowLeft" || e.key === "ArrowDown")
              rotate(angle - 15);
            else if (e.key === "ArrowRight" || e.key === "ArrowUp")
              rotate(angle + 15);
            else if (e.key === "Home") rotate(0);
            else if (e.key === "End") rotate(359);
            else return;
            e.preventDefault();
            e.stopPropagation();
          }}
        />
      </div>
      <div className="flex min-h-8 shrink-0 items-center text-xs">
        {active ? (
          <button
            type="button"
            className="inline-flex min-h-8 items-center gap-1 rounded-full px-2 hover:bg-current/10"
            onClick={() => rotate(0)}
            title={t(m.reset)}
          >
            <Icon icon={Rotate360Icon} />
            {t(angle === 0 ? m.spin : m.reset)}
          </button>
        ) : (
          <span>
            {t(stage === null || loaded === null ? m.still : m.loading)}
          </span>
        )}
      </div>
    </div>
  );
}
