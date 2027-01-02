export type Power = "live" | "ambient" | "idle" | "still" | "hidden";

const LIVE_WINDOW_MS = 4000;
const PASSIVE_WANDER_CUTOFF_MS = 6000;
const AMBIENT_SETTLE_MS = 8000;
const STILL_SETTLE_MS = 9000;
const AMBIENT_FPS = 30;
const IDLE_FPS = 12;
const BLURRED_IDLE_FPS = 6;

export class PowerLoop {
  private frame: number | null = null;
  private timer: number | null = null;
  private interaction = performance.now();
  private blurred = false;
  private visible = false;
  private activeUntil = 0;
  private last = -Infinity;
  private reduced = false;
  private busy = false;
  private settled = false;
  private stillAllowed = true;

  constructor(private paint: (time: number) => void) {}

  invalidate(reduced = this.reduced) {
    this.reduced = reduced;
    const mode = this.state();
    if (mode === "still") return;
    this.schedule();
  }

  /**
   * Immediately paint one animation frame without waiting for the idle timer
   * or waking permanently out of `still` sleep. Used for hover rings, SSE
   * state updates, and approval badge changes.
   */
  wake() {
    if (!this.visible) return;
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.frame === null) {
      this.frame = requestAnimationFrame(this.tick);
    }
  }

  setBusy(value: boolean, allowStill = !value) {
    const wasStill = this.state() === "still";
    this.busy = value;
    this.settled = !value;
    this.stillAllowed = allowStill;
    const next = this.state();
    if (next === "still") {
      this.cancel();
    } else if (wasStill) {
      this.schedule();
    }
  }

  state(now = performance.now()): Power {
    if (!this.visible) return "hidden";
    if (this.blurred) {
      if (this.busy) return "ambient";
      if (
        this.settled &&
        this.stillAllowed &&
        now - this.interaction >= STILL_SETTLE_MS &&
        now >= this.activeUntil
      ) {
        return "still";
      }
      return "idle";
    }
    if (now - this.interaction < LIVE_WINDOW_MS || now < this.activeUntil)
      return "live";
    if (this.busy) return "ambient";
    if (
      this.settled &&
      this.stillAllowed &&
      now - this.interaction >= STILL_SETTLE_MS
    ) {
      return "still";
    }
    if (this.settled || now - this.interaction >= AMBIENT_SETTLE_MS)
      return "idle";
    return "ambient";
  }

  cadence(now = performance.now()): number {
    const mode = this.state(now);
    if (mode === "hidden" || mode === "still") return 0;
    if (mode === "live") return 60;
    if (mode === "ambient") return this.blurred ? IDLE_FPS : AMBIENT_FPS;
    return this.blurred ? BLURRED_IDLE_FPS : IDLE_FPS;
  }

  /** True once user interaction has elapsed past the passive wander cutoff. */
  isPassive(now = performance.now()): boolean {
    return (
      now - this.interaction >= PASSIVE_WANDER_CUTOFF_MS &&
      now >= this.activeUntil
    );
  }

  show(visible: boolean) {
    if (visible === this.visible) return;
    this.visible = visible;
    this.cancel();
    if (visible) {
      if (this.state() === "still") {
        this.wake();
      } else {
        this.schedule();
      }
    }
  }

  blur(value: boolean) {
    this.blurred = value;
    this.cancel();
    this.schedule();
  }

  interact(duration = 0) {
    this.interaction = performance.now();
    this.activeUntil = Math.max(this.activeUntil, this.interaction + duration);
    if (this.timer !== null) this.cancel();
    this.schedule();
  }

  private schedule() {
    const now = performance.now();
    const state = this.state(now);
    if (
      state === "hidden" ||
      state === "still" ||
      this.frame !== null ||
      this.timer !== null
    )
      return;
    if (state === "live") {
      this.frame = requestAnimationFrame(this.tick);
      return;
    }
    const fps = this.cadence(now);
    const delay = Math.max(1, 1000 / fps - (now - this.last));
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.tick(performance.now());
    }, delay);
  }

  private tick = (time: number) => {
    this.frame = null;
    if (!this.visible) return;
    const mode = this.state(time);
    if (this.reduced || time - this.last >= 15.7 || mode !== "live") {
      this.last = time;
      this.paint(time);
    }
    if (!this.reduced) this.schedule();
  };

  private cancel() {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.frame = null;
    this.timer = null;
  }
}
