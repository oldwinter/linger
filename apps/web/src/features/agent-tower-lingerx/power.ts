export type Power = "live" | "ambient" | "hidden";
export class PowerLoop {
  private frame: number | null = null;
  private timer: number | null = null;
  private interaction = performance.now();
  private blurred = false;
  private visible = false;
  private activeUntil = 0;
  private last = -Infinity;
  private reduced = false;
  invalidate(reduced = this.reduced) {
    this.reduced = reduced;
    this.schedule();
  }
  constructor(private paint: (time: number) => void) {}
  state(now = performance.now()): Power {
    if (!this.visible) return "hidden";
    if (this.blurred) return "ambient";
    return now - this.interaction < 4000 || now < this.activeUntil
      ? "live"
      : "ambient";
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
    const state = this.state();
    if (state === "hidden" || this.frame !== null || this.timer !== null)
      return;
    if (state === "ambient")
      this.timer = window.setTimeout(
        () => {
          this.timer = null;
          this.tick(performance.now());
        },
        Math.max(1, 1000 / 30 - (performance.now() - this.last)),
      );
    else this.frame = requestAnimationFrame(this.tick);
  }
  private tick = (time: number) => {
    this.frame = null;
    if (!this.visible) return;
    if (
      this.reduced ||
      time - this.last >= 15.7 ||
      this.state(time) === "ambient"
    ) {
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
