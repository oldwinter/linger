import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";

import { isImeComposition } from "@/lib/ime";

import type { OpsCanvasDotGridHandle } from "./ops-canvas-dot-grid";
import type { OpsCanvasViewport } from "./ops-canvas-types";
import {
  clampViewportLive,
  classifyWheelGesture,
  isCompactZoom,
  resolveSemanticZoomCompact,
  zoomViewportAroundPoint,
} from "./ops-canvas-viewport";

const WHEEL_COMMIT_DEBOUNCE_MS = 100;
const TRACKPAD_PAN_STREAK_MS = 180;
const CAMERA_FLIGHT_DURATION_MS = 220;

export interface UseOpsCanvasViewportControllerOptions {
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly worldRef: RefObject<HTMLDivElement | null>;
  readonly gridRef: RefObject<OpsCanvasDotGridHandle | null>;
  readonly viewport: OpsCanvasViewport;
  readonly flightToken?: number;
  readonly reducedMotion: boolean;
  readonly onCommitViewport: (viewport: OpsCanvasViewport) => void;
  readonly onLiveViewportSample?: (viewport: OpsCanvasViewport) => void;
}

export interface OpsCanvasViewportController {
  readonly compact: boolean;
  readonly isSpacePanning: boolean;
  readonly liveViewportRef: RefObject<OpsCanvasViewport>;
  readonly setLiveViewport: (
    next: OpsCanvasViewport,
    commitMode?: "none" | "debounced" | "immediate",
  ) => void;
  readonly commitLiveViewport: () => void;
  readonly flushPendingViewportCommit: (options?: {
    readonly wheelOnly?: boolean;
    readonly cancelFlightSilently?: boolean;
  }) => OpsCanvasViewport | null;
  readonly cancelCameraFlight: (commitInterrupted?: boolean) => void;
}

function sameViewport(a: OpsCanvasViewport, b: OpsCanvasViewport): boolean {
  return a.x === b.x && a.y === b.y && a.zoom === b.zoom;
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      (target instanceof HTMLElement && target.isContentEditable) ||
      Boolean(
        target.closest(
          'input, textarea, select, button, a, [contenteditable="true"]',
        ),
      ))
  );
}

function hasOpenModalDialog(stageEl: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  const dialogs = document.querySelectorAll(
    '[aria-modal="true"], [role="dialog"], dialog[open]',
  );
  for (const dialog of dialogs) {
    if (!stageEl || !stageEl.contains(dialog)) {
      return true;
    }
  }
  return false;
}

/**
 * Imperative rAF-coalesced viewport controller for the 2D Ops Canvas:
 * - Drives pan and wheel gestures directly on the GPU-composited world layer
 *   and SVG dot-grid pattern with zero per-frame React re-renders.
 * - Handles macOS trackpad pinch-to-zoom, 2D trackpad pan, discrete mouse wheel
 *   zoom, and Space+drag panning.
 * - Provides semantic-zoom hysteresis (`< 0.60` compact / `> 0.68` detail) and
 *   interruptible 220ms eased camera flights for Fit/Focus/Zoom controls.
 */
export function useOpsCanvasViewportController({
  flightToken = 0,
  gridRef,
  onCommitViewport,
  onLiveViewportSample,
  reducedMotion,
  stageRef,
  viewport,
  worldRef,
}: UseOpsCanvasViewportControllerOptions): OpsCanvasViewportController {
  const [compact, setCompact] = useState<boolean>(() =>
    isCompactZoom(viewport.zoom),
  );
  const [isSpacePanning, setIsSpacePanning] = useState(false);

  const compactRef = useRef(compact);
  const liveViewportRef = useRef<OpsCanvasViewport>(viewport);
  const lastCommittedRef = useRef<OpsCanvasViewport | null>(null);
  const lastFlightTokenRef = useRef<number>(flightToken);
  const initializedRef = useRef(false);
  const paintRafRef = useRef<number | null>(null);
  const flightRafRef = useRef<number | null>(null);
  const wheelDebounceRef = useRef<number | null>(null);
  const lastTrackpadPanMsRef = useRef<number>(-Infinity);
  const lastStageZoomAttrRef = useRef<string | null>(null);
  const onCommitRef = useRef(onCommitViewport);
  const onLiveSampleRef = useRef(onLiveViewportSample);
  const reducedMotionRef = useRef(reducedMotion);

  useLayoutEffect(() => {
    onCommitRef.current = onCommitViewport;
    onLiveSampleRef.current = onLiveViewportSample;
    reducedMotionRef.current = reducedMotion;
  }, [onCommitViewport, onLiveViewportSample, reducedMotion]);

  const applyVisualViewport = useCallback(
    (vp: OpsCanvasViewport) => {
      const worldEl = worldRef.current;
      if (worldEl) {
        worldEl.style.transform = `translate3d(${vp.x}px, ${vp.y}px, 0) scale(${vp.zoom})`;
      }
      gridRef.current?.setTransform(vp.x, vp.y, vp.zoom);
      const stageEl = stageRef.current;
      if (stageEl) {
        const nextZoomAttr = vp.zoom.toFixed(2);
        if (lastStageZoomAttrRef.current !== nextZoomAttr) {
          lastStageZoomAttrRef.current = nextZoomAttr;
          stageEl.setAttribute("data-ops-zoom", nextZoomAttr);
        }
      }
      onLiveSampleRef.current?.(vp);
    },
    [gridRef, stageRef, worldRef],
  );

  const cancelPaintRaf = useCallback(() => {
    if (
      paintRafRef.current !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(paintRafRef.current);
      paintRafRef.current = null;
    }
  }, []);

  const clearWheelDebounce = useCallback(() => {
    if (wheelDebounceRef.current !== null) {
      window.clearTimeout(wheelDebounceRef.current);
      wheelDebounceRef.current = null;
    }
  }, []);

  const commitNow = useCallback(
    (vpRaw: OpsCanvasViewport) => {
      clearWheelDebounce();
      // Preserve full floating-point zoom precision across wheel debounces so
      // slow micro-pinches at the 25% zoom floor climb cleanly with zero anchor drift.
      const vp = clampViewportLive(vpRaw);
      liveViewportRef.current = vp;
      lastCommittedRef.current = vp;
      const nextCompact = resolveSemanticZoomCompact(
        vp.zoom,
        compactRef.current,
      );
      if (nextCompact !== compactRef.current) {
        compactRef.current = nextCompact;
        setCompact(nextCompact);
      }
      onCommitRef.current(vp);
    },
    [clearWheelDebounce],
  );

  // Decoupled from wheel debounce teardown: cancelling a camera flight never
  // silently discards an unrelated pending wheel commit.
  const cancelCameraFlight = useCallback(
    (commitInterrupted = true) => {
      if (flightRafRef.current === null) {
        return;
      }
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(flightRafRef.current);
      }
      flightRafRef.current = null;
      if (commitInterrupted) {
        const settled = clampViewportLive(liveViewportRef.current);
        liveViewportRef.current = settled;
        applyVisualViewport(settled);
        commitNow(settled);
      }
    },
    [applyVisualViewport, commitNow],
  );

  // Synchronously flushes any active camera flight, pending paint, or pending
  // wheel debounce so DOM transform, HUD %, and persisted layout stay aligned.
  // Returns the flushed viewport ONLY when an uncommitted local gesture was pending.
  // - `cancelFlightSilently`: cancels any in-flight camera glide (and wheel debounce
  //   unless `wheelOnly` is also true) WITHOUT committing stale intermediate/start
  //   coordinates back to React/persist (F13).
  // - `wheelOnly`: flushes a pending wheel debounce without committing an active flight.
  const flushPendingViewportCommit = useCallback(
    (options?: {
      readonly wheelOnly?: boolean;
      readonly cancelFlightSilently?: boolean;
    }): OpsCanvasViewport | null => {
      const wheelOnly = Boolean(options?.wheelOnly);
      const cancelFlightSilently = Boolean(options?.cancelFlightSilently);
      const hadFlight = flightRafRef.current !== null;
      const hadWheel = wheelDebounceRef.current !== null;
      const hadPaint = paintRafRef.current !== null;

      if (cancelFlightSilently) {
        if (hadFlight) {
          cancelCameraFlight(false);
        }
        if (wheelOnly && hadWheel) {
          cancelPaintRaf();
          clearWheelDebounce();
          const settled = clampViewportLive(liveViewportRef.current);
          liveViewportRef.current = settled;
          applyVisualViewport(settled);
          commitNow(settled);
          return settled;
        }
        cancelPaintRaf();
        clearWheelDebounce();
        return null;
      }

      if (wheelOnly) {
        if (hadWheel) {
          cancelPaintRaf();
          clearWheelDebounce();
          const settled = clampViewportLive(liveViewportRef.current);
          liveViewportRef.current = settled;
          applyVisualViewport(settled);
          commitNow(settled);
          return settled;
        }
        return null;
      }
      if (hadFlight) {
        cancelCameraFlight(true);
        return liveViewportRef.current;
      }
      if (hadWheel || hadPaint) {
        cancelPaintRaf();
        clearWheelDebounce();
        const settled = clampViewportLive(liveViewportRef.current);
        liveViewportRef.current = settled;
        applyVisualViewport(settled);
        commitNow(settled);
        return settled;
      }
      return null;
    },
    [
      applyVisualViewport,
      cancelCameraFlight,
      cancelPaintRaf,
      clearWheelDebounce,
      commitNow,
    ],
  );

  const schedulePaint = useCallback(() => {
    if (typeof requestAnimationFrame !== "function") {
      applyVisualViewport(liveViewportRef.current);
      return;
    }
    if (paintRafRef.current !== null) return;
    paintRafRef.current = requestAnimationFrame(() => {
      paintRafRef.current = null;
      applyVisualViewport(liveViewportRef.current);
    });
  }, [applyVisualViewport]);

  const setLiveViewport = useCallback(
    (
      nextRaw: OpsCanvasViewport,
      commitMode: "none" | "debounced" | "immediate" = "none",
    ) => {
      cancelCameraFlight(false);
      const next = clampViewportLive(nextRaw);
      const unchanged = sameViewport(liveViewportRef.current, next);
      if (unchanged && commitMode !== "immediate") {
        // Even at a zoom cap (e.g. 200%), preserve or schedule the debounced
        // commit if an earlier frame in the gesture has not yet settled to React.
        if (commitMode === "debounced" && wheelDebounceRef.current !== null) {
          clearWheelDebounce();
          wheelDebounceRef.current = window.setTimeout(() => {
            wheelDebounceRef.current = null;
            const settled = clampViewportLive(liveViewportRef.current);
            liveViewportRef.current = settled;
            applyVisualViewport(settled);
            commitNow(settled);
          }, WHEEL_COMMIT_DEBOUNCE_MS);
        }
        return;
      }
      liveViewportRef.current = next;

      const nextCompact = resolveSemanticZoomCompact(
        next.zoom,
        compactRef.current,
      );
      const crossedSemanticZoom = nextCompact !== compactRef.current;

      if (commitMode === "immediate") {
        cancelPaintRaf();
        applyVisualViewport(next);
        commitNow(next);
        return;
      }

      schedulePaint();

      if (crossedSemanticZoom) {
        compactRef.current = nextCompact;
        setCompact(nextCompact);
        commitNow(next);
        return;
      }

      if (commitMode === "debounced") {
        clearWheelDebounce();
        wheelDebounceRef.current = window.setTimeout(() => {
          wheelDebounceRef.current = null;
          const settled = clampViewportLive(liveViewportRef.current);
          liveViewportRef.current = settled;
          applyVisualViewport(settled);
          commitNow(settled);
        }, WHEEL_COMMIT_DEBOUNCE_MS);
      }
    },
    [
      applyVisualViewport,
      cancelCameraFlight,
      cancelPaintRaf,
      clearWheelDebounce,
      commitNow,
      schedulePaint,
    ],
  );

  const commitLiveViewport = useCallback(() => {
    cancelPaintRaf();
    const settled = clampViewportLive(liveViewportRef.current);
    liveViewportRef.current = settled;
    applyVisualViewport(settled);
    commitNow(settled);
  }, [applyVisualViewport, cancelPaintRaf, commitNow]);

  // Synchronize external React viewport updates (Fit All, Focus Node, Zoom +/-,
  // snapshot hydration) with an interruptible 220ms easeOutCubic camera glide.
  useLayoutEffect(() => {
    // Any programmatic viewport update supersedes pending wheel debounces or
    // in-flight paints so stale wheel timers can never overwrite Fit/Zoom.
    clearWheelDebounce();
    cancelPaintRaf();

    const nextCompact = initializedRef.current
      ? resolveSemanticZoomCompact(viewport.zoom, compactRef.current)
      : isCompactZoom(viewport.zoom);
    if (nextCompact !== compactRef.current) {
      compactRef.current = nextCompact;
      setCompact(nextCompact);
    }

    if (
      lastCommittedRef.current &&
      sameViewport(lastCommittedRef.current, viewport)
    ) {
      lastCommittedRef.current = null;
      liveViewportRef.current = viewport;
      applyVisualViewport(viewport);
      initializedRef.current = true;
      return;
    }

    const from = liveViewportRef.current;
    const isInitial = !initializedRef.current;
    initializedRef.current = true;

    const requestedFlight = flightToken !== lastFlightTokenRef.current;
    lastFlightTokenRef.current = flightToken;

    const deltaMove = Math.hypot(viewport.x - from.x, viewport.y - from.y);
    const deltaZoom = Math.abs(viewport.zoom - from.zoom);
    const shouldAnimate =
      !isInitial &&
      requestedFlight &&
      !reducedMotionRef.current &&
      typeof requestAnimationFrame === "function" &&
      (deltaMove > 1.5 || deltaZoom > 0.005);

    cancelCameraFlight(false);

    if (!shouldAnimate) {
      liveViewportRef.current = viewport;
      applyVisualViewport(viewport);
      return;
    }

    let cancelled = false;
    let frameId = 0;
    const startTime = performance.now();
    const step = (now: number) => {
      if (cancelled) return;
      const progress = Math.min(
        1,
        (now - startTime) / CAMERA_FLIGHT_DURATION_MS,
      );
      const eased = 1 - (1 - progress) ** 3;
      const interp: OpsCanvasViewport =
        progress >= 1
          ? viewport
          : {
              x: from.x + (viewport.x - from.x) * eased,
              y: from.y + (viewport.y - from.y) * eased,
              zoom: from.zoom + (viewport.zoom - from.zoom) * eased,
            };
      liveViewportRef.current = interp;
      applyVisualViewport(interp);
      if (progress < 1) {
        frameId = requestAnimationFrame(step);
        flightRafRef.current = frameId;
      } else {
        flightRafRef.current = null;
        commitNow(viewport);
      }
    };
    frameId = requestAnimationFrame(step);
    flightRafRef.current = frameId;
    return () => {
      cancelled = true;
      cancelAnimationFrame(frameId);
      if (flightRafRef.current === frameId) {
        flightRafRef.current = null;
      }
    };
  }, [
    applyVisualViewport,
    cancelCameraFlight,
    cancelPaintRaf,
    clearWheelDebounce,
    commitNow,
    flightToken,
    viewport,
  ]);

  // Attach non-passive wheel listener so trackpad pinch & two-finger pan never
  // leak to browser zoom/overscroll.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return undefined;

    const handleNativeWheel = (event: WheelEvent) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      event.preventDefault();
      const now = performance.now();
      const inPanStreak =
        now - lastTrackpadPanMsRef.current < TRACKPAD_PAN_STREAK_MS;
      const gesture = classifyWheelGesture(
        {
          ctrlKey: event.ctrlKey,
          deltaMode: event.deltaMode,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          metaKey: event.metaKey,
        },
        inPanStreak,
      );
      const current = liveViewportRef.current;
      if (gesture.kind === "pan") {
        lastTrackpadPanMsRef.current = now;
        setLiveViewport(
          {
            x: current.x + gesture.dx,
            y: current.y + gesture.dy,
            zoom: current.zoom,
          },
          "debounced",
        );
        return;
      }
      const anchorX = event.clientX - rect.left;
      const anchorY = event.clientY - rect.top;
      setLiveViewport(
        zoomViewportAroundPoint(
          current,
          current.zoom * gesture.factor,
          anchorX,
          anchorY,
        ),
        "debounced",
      );
    };

    el.addEventListener("wheel", handleNativeWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", handleNativeWheel);
    };
  }, [setLiveViewport, stageRef]);

  // Spacebar hand-tool pan mode (disabled in inputs, buttons, IME, or open modals).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.code !== "Space" ||
        event.repeat ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        isImeComposition(event) ||
        isEditableKeyboardTarget(event.target) ||
        hasOpenModalDialog(stageRef.current)
      ) {
        return;
      }
      event.preventDefault();
      setIsSpacePanning(true);
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") {
        setIsSpacePanning(false);
      }
    };

    const handleBlur = () => {
      setIsSpacePanning(false);
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleBlur);
    };
  }, [stageRef]);

  useEffect(() => {
    return () => {
      cancelPaintRaf();
      cancelCameraFlight(false);
      clearWheelDebounce();
    };
  }, [cancelCameraFlight, cancelPaintRaf, clearWheelDebounce]);

  return {
    cancelCameraFlight,
    commitLiveViewport,
    compact,
    flushPendingViewportCommit,
    isSpacePanning,
    liveViewportRef,
    setLiveViewport,
  };
}
