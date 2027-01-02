import type { Camera } from "./camera";
import type { PowerLoop } from "./power";

export interface StageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface StagePointerCallbacks<THit extends { kind: string }> {
  readonly isSuspended: () => boolean;
  readonly isDetail: () => boolean;
  readonly getHostRect: () => StageRect;
  readonly getHeight: () => number;
  readonly hitAt: (clientX: number, clientY: number) => THit | undefined;
  readonly onHover: (hit: THit | undefined) => void;
  readonly onClick: (hit: THit | undefined) => void;
  readonly onReset: () => void;
}

/**
 * Encapsulates mouse/touch orbit, pan, pinch-zoom, trackpad wheel, hover
 * raycast throttling, and drag cancellation for `AgentTowerStageController`.
 */
export class StagePointerInput<THit extends { kind: string }> {
  private hoverFrame: number | null = null;
  private pendingHoverX = 0;
  private pendingHoverY = 0;
  private lastTrackpadPan = -Infinity;
  private activeTouches = new Map<number, { x: number; y: number }>();
  private pinchDistance: number | null = null;
  private hadMultitouch = false;
  private drag?: {
    id: number;
    x: number;
    y: number;
    distance: number;
    mode: "orbit" | "pan";
  };

  constructor(
    private camera: Camera,
    private power: PowerLoop,
    private callbacks: StagePointerCallbacks<THit>,
  ) {}

  private touchSpan() {
    if (this.activeTouches.size < 2) return null;
    let first: { x: number; y: number } | undefined;
    let second: { x: number; y: number } | undefined;
    for (const pt of this.activeTouches.values()) {
      if (!first) first = pt;
      else {
        second = pt;
        break;
      }
    }
    if (!first || !second) return null;
    return {
      distance: Math.hypot(second.x - first.x, second.y - first.y),
      midX: (first.x + second.x) * 0.5,
      midY: (first.y + second.y) * 0.5,
    };
  }

  cancel(canvas?: HTMLCanvasElement) {
    if (this.hoverFrame !== null) {
      cancelAnimationFrame(this.hoverFrame);
      this.hoverFrame = null;
    }
    this.drag = undefined;
    this.activeTouches.clear();
    this.pinchDistance = null;
    this.hadMultitouch = false;
    if (canvas) canvas.style.cursor = "grab";
  }

  bind(canvas: HTMLCanvasElement, signal: AbortSignal) {
    const options = { signal };
    canvas.addEventListener(
      "contextmenu",
      (e) => {
        e.preventDefault();
      },
      options,
    );
    canvas.addEventListener(
      "pointerdown",
      (e) => {
        if (this.callbacks.isSuspended()) return;
        if (e.pointerType === "touch") {
          this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
          try {
            canvas.setPointerCapture(e.pointerId);
          } catch {
            /* Synthetic test events may not have active pointers. */
          }
          if (this.activeTouches.size >= 2) {
            this.hadMultitouch = true;
            this.drag = undefined;
            this.pinchDistance = this.touchSpan()?.distance ?? null;
            this.camera.interrupt();
            this.power.interact();
            return;
          }
        }
        if (this.drag || (e.button !== 0 && e.button !== 1 && e.button !== 2))
          return;
        const mode: "orbit" | "pan" =
          e.button === 2 || e.button === 1 || e.shiftKey ? "pan" : "orbit";
        if (this.hoverFrame !== null) {
          cancelAnimationFrame(this.hoverFrame);
          this.hoverFrame = null;
        }
        try {
          canvas.setPointerCapture(e.pointerId);
        } catch {
          /* Synthetic test events may not have active pointers. */
        }
        this.drag = {
          id: e.pointerId,
          x: e.clientX,
          y: e.clientY,
          distance: 0,
          mode,
        };
        canvas.style.cursor = mode === "pan" ? "move" : "grabbing";
        this.camera.interrupt();
        this.power.interact();
      },
      options,
    );
    canvas.addEventListener(
      "pointermove",
      (e) => {
        if (e.pointerType === "touch" && this.activeTouches.has(e.pointerId)) {
          this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
          if (this.activeTouches.size >= 2) {
            const span = this.touchSpan();
            if (
              span &&
              this.pinchDistance !== null &&
              this.pinchDistance > 0 &&
              span.distance > 0
            ) {
              const scale = span.distance / this.pinchDistance;
              const box = this.callbacks.getHostRect();
              const ndcX =
                box.width > 0
                  ? ((span.midX - box.left) * 2) / box.width - 1
                  : 0;
              const ndcY =
                box.height > 0
                  ? 1 - ((span.midY - box.top) * 2) / box.height
                  : 0;
              this.camera.dollyAt(-Math.log(scale) * 1000, ndcX, ndcY, 0.001);
            }
            this.pinchDistance = span?.distance ?? null;
            this.power.interact();
            return;
          }
        }
        if (!this.drag) {
          this.pendingHoverX = e.clientX;
          this.pendingHoverY = e.clientY;
          if (this.hoverFrame === null) {
            this.hoverFrame = requestAnimationFrame(() => {
              this.hoverFrame = null;
              if (this.drag || this.callbacks.isSuspended()) return;
              const hit = this.callbacks.hitAt(
                this.pendingHoverX,
                this.pendingHoverY,
              );
              this.callbacks.onHover(hit);
              canvas.style.cursor = hit ? "pointer" : "grab";
            });
          }
          return;
        }
        if (e.pointerId !== this.drag.id) return;
        const dx = e.clientX - this.drag.x,
          dy = e.clientY - this.drag.y;
        const mode = this.drag.mode === "pan" || e.shiftKey ? "pan" : "orbit";
        this.drag = {
          id: e.pointerId,
          x: e.clientX,
          y: e.clientY,
          distance: this.drag.distance + Math.hypot(dx, dy),
          mode,
        };
        if (mode === "pan") this.camera.pan(dx, dy, this.callbacks.getHeight());
        else this.camera.orbit(dx, dy);
        this.power.interact();
      },
      options,
    );
    canvas.addEventListener(
      "pointerleave",
      () => {
        if (this.hoverFrame !== null) {
          cancelAnimationFrame(this.hoverFrame);
          this.hoverFrame = null;
        }
        this.callbacks.onHover(undefined);
      },
      options,
    );
    const clearPointer = (e: PointerEvent) => {
      this.activeTouches.delete(e.pointerId);
      if (this.activeTouches.size < 2) this.pinchDistance = null;
      if (this.activeTouches.size === 0) this.hadMultitouch = false;
      if (this.drag?.id === e.pointerId) {
        this.drag = undefined;
        canvas.style.cursor = "grab";
      }
    };
    canvas.addEventListener("pointercancel", clearPointer, options);
    canvas.addEventListener("lostpointercapture", clearPointer, options);
    canvas.addEventListener(
      "pointerup",
      (e) => {
        if (e.pointerType === "touch") {
          this.activeTouches.delete(e.pointerId);
          if (this.activeTouches.size < 2) this.pinchDistance = null;
          if (this.hadMultitouch) {
            this.drag = undefined;
            canvas.style.cursor = "grab";
            if (this.activeTouches.size === 0) this.hadMultitouch = false;
            return;
          }
        }
        if (!this.drag || this.drag.id !== e.pointerId) return;
        const wasOrbit = this.drag.mode === "orbit" && e.button === 0;
        const click =
          wasOrbit &&
          this.drag.distance +
            Math.hypot(e.clientX - this.drag.x, e.clientY - this.drag.y) <
            5;
        this.drag = undefined;
        canvas.style.cursor = "grab";
        if (!click) return;
        this.callbacks.onClick(this.callbacks.hitAt(e.clientX, e.clientY));
      },
      options,
    );
    canvas.addEventListener(
      "dblclick",
      () => {
        if (!this.callbacks.isDetail() && !this.callbacks.isSuspended())
          this.callbacks.onReset();
      },
      options,
    );
    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        if (this.callbacks.isSuspended()) return;
        const now = performance.now();
        const box = this.callbacks.getHostRect();
        const ndcX =
          box.width > 0 ? ((e.clientX - box.left) * 2) / box.width - 1 : 0;
        const ndcY =
          box.height > 0 ? 1 - ((e.clientY - box.top) * 2) / box.height : 0;
        if (e.ctrlKey) {
          this.camera.dollyAt(e.deltaY, ndcX, ndcY, 0.01);
        } else if (e.shiftKey) {
          const dx = e.deltaX !== 0 ? -e.deltaX : -e.deltaY;
          const dy = e.deltaX !== 0 ? -e.deltaY : 0;
          this.camera.pan(dx, dy, this.callbacks.getHeight());
        } else if (
          e.deltaMode === 0 &&
          (e.deltaX !== 0 || now - this.lastTrackpadPan < 250)
        ) {
          this.lastTrackpadPan = now;
          this.camera.pan(-e.deltaX, -e.deltaY, this.callbacks.getHeight());
        } else {
          this.camera.dollyAt(e.deltaY, ndcX, ndcY, 0.001);
        }
        this.power.interact();
      },
      { ...options, passive: false },
    );
  }
}
