export type Power = "live" | "ambient" | "idle" | "hidden";

const LIVE_WINDOW_MS = 4000;
const AMBIENT_SETTLE_MS = 8000;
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

  constructor(private paint: (time: number) => void) {}

  invalidate(reduced = this.reduced) {
    this.reduced = reduced;
    this.schedule();
  }

  /**
   * Immediately paint one animation frame without waiting for the 12 FPS idle
   * timer, used for hover rings and approval badge/state updates.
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

  setBusy(value: boolean) {
    this.busy = value;
    this.settled = !value;
  }

  state(now = performance.now()): Power {
    if (!this.visible) return "hidden";
    if (this.blurred) return this.busy ? "ambient" : "idle";
    if (now - this.interaction < LIVE_WINDOW_MS || now < this.activeUntil)
      return "live";
    if (this.busy) return "ambient";
    if (this.settled || now - this.interaction >= AMBIENT_SETTLE_MS)
      return "idle";
    return "ambient";
  }

  cadence(now = performance.now()): number {
    const mode = this.state(now);
    if (mode === "hidden") return 0;
    if (mode === "live") return 60;
    if (mode === "ambient") return this.blurred ? IDLE_FPS : AMBIENT_FPS;
    return this.blurred ? BLURRED_IDLE_FPS : IDLE_FPS;
  }

  show(visible: boolean) {
    if (visible === this.visible) return;
    this.visible = visible;
    this.cancel();
    if (visible) this.schedule();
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
    if (state === "hidden" || this.frame !== null || this.timer !== null)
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
