import { createMascotSvgElement } from "./factory-mascot-dom";
import type {
  FactoryCardView,
  FactoryMascotPersona,
  FactoryMascotTone,
} from "./factory-model";

export interface ViewportPoint {
  readonly cx: number;
  readonly cy: number;
}

export interface ViewportRect {
  readonly bottom: number;
  readonly cx: number;
  readonly cy: number;
  readonly height: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly width: number;
}

export interface FlyingCardOptions {
  readonly accentTone?: FactoryMascotTone | "success";
  readonly arcHeight?: number;
  readonly durationMs?: number;
  readonly mascotPersona?: FactoryMascotPersona | null;
  readonly statusOverride?: string;
  readonly tiltPeak?: number;
}

interface ConfettiParticle {
  color: string;
  decay: number;
  life: number;
  rot: number;
  size: number;
  star: boolean;
  vrot: number;
  vx: number;
  vy: number;
  x: number;
  y: number;
}

const CODE_GLYPHS = ["</>", "{}", "()", "=>", "ts", "\u2713"] as const;

const CONFETTI_CSS_VARS = [
  "--lx-confetti-1",
  "--lx-confetti-2",
  "--lx-confetti-3",
  "--lx-confetti-4",
  "--lx-confetti-5",
  "--lx-confetti-6",
] as const;

export function escapeSelectorValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

function safeCanvas2dContext(
  canvas: HTMLCanvasElement | null,
): CanvasRenderingContext2D | null {
  if (!canvas || typeof window === "undefined") return null;
  if (
    typeof navigator !== "undefined" &&
    /\bjsdom\b/i.test(navigator.userAgent)
  ) {
    return null;
  }
  try {
    return canvas.getContext("2d");
  } catch {
    return null;
  }
}

export function toViewportRect(rect: DOMRect): ViewportRect {
  return {
    bottom: rect.bottom,
    cx: rect.left + rect.width / 2,
    cy: rect.top + rect.height / 2,
    height: rect.height,
    left: rect.left,
    right: rect.right,
    top: rect.top,
    width: rect.width,
  };
}

/** Captures card `top` coordinates inside a column container prior to reflow. */
export function snapshotColumnTops(
  container: HTMLElement | null,
): Map<string, number> {
  const tops = new Map<string, number>();
  if (!container) return tops;
  container
    .querySelectorAll<HTMLElement>("[data-factory-card-id]")
    .forEach((el) => {
      const id = el.dataset.factoryCardId;
      if (id) tops.set(id, el.getBoundingClientRect().top);
    });
  return tops;
}

/** Plays GPU-only FLIP vertical reflow animations on shifted cards inside a column. */
export function playColumnFLIP(
  container: HTMLElement | null,
  prevTops: ReadonlyMap<string, number>,
  speed: number,
  reducedMotion: boolean,
): void {
  if (reducedMotion || !container || prevTops.size === 0) return;
  container
    .querySelectorAll<HTMLElement>("[data-factory-card-id]")
    .forEach((el) => {
      const id = el.dataset.factoryCardId;
      if (!id) return;
      const oldTop = prevTops.get(id);
      if (oldTop === undefined) return;
      const newTop = el.getBoundingClientRect().top;
      const dy = oldTop - newTop;
      if (Math.abs(dy) < 1 || typeof el.animate !== "function") return;
      el.animate(
        [
          { transform: `translate3d(0, ${dy.toFixed(1)}px, 0)` },
          { transform: "translate3d(0, 0, 0)" },
        ],
        {
          duration: Math.max(180, 340 / Math.sqrt(Math.max(0.25, speed))),
          easing: "cubic-bezier(0.22, 1.12, 0.36, 1)",
        },
      );
    });
}

function createFlyingCardNode(
  card: FactoryCardView,
  options: FlyingCardOptions,
): HTMLElement {
  const article = document.createElement("div");
  article.className = "lx-card lx-flying-card";
  if (options.accentTone) {
    article.dataset.flightAccent = options.accentTone;
  }
  if (options.mascotPersona) {
    article.classList.add("has-mascot");
  }

  const top = document.createElement("div");
  top.className = "lx-card-top";

  const idEl = document.createElement("span");
  idEl.className = "lx-card-id";
  idEl.textContent = `LX-${card.num}`;
  top.appendChild(idEl);

  const topRight = document.createElement("span");
  topRight.className = "lx-card-top-right";

  if (card.addLines > 0 || card.delLines > 0) {
    const diff = document.createElement("span");
    diff.className = "lx-diff";
    const addSpan = document.createElement("span");
    addSpan.className = "lx-diff-add";
    addSpan.textContent = `+${card.addLines}`;
    const delSpan = document.createElement("span");
    delSpan.className = "lx-diff-del";
    delSpan.textContent = `-${card.delLines}`;
    diff.append(addSpan, delSpan);
    topRight.appendChild(diff);
  }

  const tag = document.createElement("span");
  tag.className = "lx-card-tag";
  tag.dataset.tagTone = card.tagTone;
  const tagDot = document.createElement("span");
  tagDot.className = "lx-tag-dot";
  tag.append(tagDot, document.createTextNode(card.tagLabel));
  topRight.appendChild(tag);
  top.appendChild(topRight);

  const title = document.createElement("div");
  title.className = "lx-card-title";
  title.textContent = card.title;

  const meta = document.createElement("div");
  meta.className = "lx-card-meta";
  const status = document.createElement("span");
  status.className = "lx-card-status is-pass";
  status.textContent = options.statusOverride ?? card.statusText;
  meta.appendChild(status);

  article.append(top, title, meta);

  if (options.mascotPersona) {
    const mascotWrap = document.createElement("div");
    mascotWrap.className = "lx-card-mascot";
    mascotWrap.appendChild(createMascotSvgElement(options.mascotPersona, 30));
    article.appendChild(mascotWrap);
  }

  return article;
}

/**
 * Owns imperative GPU-only animations inside the fixed non-interactive flight
 * layer and confetti canvas so overflowing scroll containers never clip cards,
 * mascots, or particles. Respects reduced-motion and hidden-tab suspension.
 */
export class FactoryChoreographyController {
  #activeElements = new Set<HTMLElement>();
  #activeRafIds = new Set<number>();
  #canvas: HTMLCanvasElement | null = null;
  #disposed = false;
  #flightLayer: HTMLElement | null = null;
  #particleRaf: number | null = null;
  #particles: ConfettiParticle[] = [];
  #pauseWhenHidden = true;
  #reducedMotion = false;
  #root: HTMLElement | null = null;
  #speed = 1;

  attach(
    root: HTMLElement | null,
    flightLayer: HTMLElement | null,
    canvas: HTMLCanvasElement | null,
  ): void {
    this.#root = root;
    this.#flightLayer = flightLayer;
    this.#canvas = canvas;
    this.resizeCanvas();
  }

  configure(options: {
    pauseWhenHidden: boolean;
    reducedMotion: boolean;
    speed: number;
  }): void {
    this.#pauseWhenHidden = options.pauseWhenHidden;
    this.#reducedMotion = options.reducedMotion;
    this.#speed = options.speed;
    if (this.#reducedMotion) {
      this.#clearParticles();
    }
  }

  resizeCanvas(): void {
    const canvas = this.#canvas;
    if (!canvas || typeof window === "undefined") return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, window.innerWidth);
    const height = Math.max(1, window.innerHeight);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = safeCanvas2dContext(canvas);
    ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  #isSuspended(): boolean {
    return (
      this.#disposed ||
      this.#reducedMotion ||
      (this.#pauseWhenHidden &&
        typeof document !== "undefined" &&
        document.hidden)
    );
  }

  #resolveConfettiPalette(): string[] {
    if (typeof window === "undefined" || !this.#root) return [];
    const computed = window.getComputedStyle(this.#root);
    return CONFETTI_CSS_VARS.flatMap((name) => {
      const value = computed.getPropertyValue(name).trim();
      return value ? [value] : [];
    });
  }

  #clearParticles(): void {
    this.#particles.length = 0;
    if (this.#particleRaf !== null) {
      cancelAnimationFrame(this.#particleRaf);
      this.#particleRaf = null;
    }
    const canvas = this.#canvas;
    if (canvas) {
      const ctx = safeCanvas2dContext(canvas);
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
    }
  }

  #tickParticles = (): void => {
    this.#particleRaf = null;
    if (this.#disposed || this.#reducedMotion) {
      this.#clearParticles();
      return;
    }
    if (
      this.#pauseWhenHidden &&
      typeof document !== "undefined" &&
      document.hidden
    ) {
      if (this.#particles.length > 0) {
        this.#particleRaf = requestAnimationFrame(this.#tickParticles);
      }
      return;
    }
    const canvas = this.#canvas;
    const ctx = safeCanvas2dContext(canvas);
    if (!canvas || !ctx) {
      this.#particles.length = 0;
      return;
    }

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (let i = this.#particles.length - 1; i >= 0; i -= 1) {
      const p = this.#particles[i]!;
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.11;
      p.vx *= 0.985;
      p.rot += p.vrot;
      p.life -= p.decay;
      if (p.life <= 0) {
        this.#particles.splice(i, 1);
        continue;
      }
      ctx.save();
      ctx.globalAlpha = Math.max(0, p.life);
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      if (p.star) {
        ctx.beginPath();
        for (let s = 0; s < 4; s += 1) {
          const a = (s * Math.PI) / 2;
          ctx.lineTo(Math.cos(a) * p.size * 1.4, Math.sin(a) * p.size * 1.4);
          ctx.lineTo(
            Math.cos(a + Math.PI / 4) * p.size * 0.45,
            Math.sin(a + Math.PI / 4) * p.size * 0.45,
          );
        }
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.65);
      }
      ctx.restore();
    }

    if (this.#particles.length > 0) {
      this.#particleRaf = requestAnimationFrame(this.#tickParticles);
    }
  };

  spawnConfettiBurst(x: number, y: number): void {
    if (this.#isSuspended()) return;
    const palette = this.#resolveConfettiPalette();
    if (palette.length === 0) return;
    for (let i = 0; i < 18; i += 1) {
      const angle = (Math.PI * 2 * i) / 18 + (Math.random() - 0.5) * 0.35;
      const speed = 1.6 + Math.random() * 3.4;
      this.#particles.push({
        color: palette[i % palette.length]!,
        decay: 0.02 + Math.random() * 0.015,
        life: 1,
        rot: Math.random() * Math.PI * 2,
        size: 2.5 + Math.random() * 3.2,
        star: i % 3 === 0,
        vrot: (Math.random() - 0.5) * 0.25,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 1.4,
        x,
        y,
      });
    }
    if (this.#particleRaf === null) {
      this.#particleRaf = requestAnimationFrame(this.#tickParticles);
    }
  }

  spawnCodeGlyph(cardEl: HTMLElement | null, tone: FactoryMascotTone): void {
    if (this.#isSuspended() || !this.#flightLayer || !cardEl) return;
    const rect = cardEl.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const el = document.createElement("span");
    el.className = "lx-code-glyph";
    el.dataset.mascotTone = tone;
    el.textContent =
      CODE_GLYPHS[Math.floor(Math.random() * CODE_GLYPHS.length)] ?? "</>";
    const startX = rect.right - 26 + (Math.random() - 0.5) * 18;
    const startY = rect.bottom - 34;
    const driftX = (Math.random() - 0.5) * 26;

    this.#flightLayer.appendChild(el);
    this.#activeElements.add(el);

    if (typeof el.animate !== "function") {
      el.remove();
      this.#activeElements.delete(el);
      return;
    }

    const anim = el.animate(
      [
        {
          opacity: 0,
          transform: `translate3d(${startX}px, ${startY}px, 0) scale(0.85)`,
        },
        {
          offset: 0.25,
          opacity: 0.95,
          transform: `translate3d(${startX + driftX * 0.4}px, ${startY - 14}px, 0) scale(1.05)`,
        },
        {
          opacity: 0,
          transform: `translate3d(${startX + driftX}px, ${startY - 34}px, 0) scale(0.92)`,
        },
      ],
      {
        duration: Math.max(480, 920 / Math.max(0.25, this.#speed)),
        easing: "cubic-bezier(0.23, 1, 0.32, 1)",
        fill: "forwards",
      },
    );
    anim.onfinish = () => {
      el.remove();
      this.#activeElements.delete(el);
    };
  }

  spawnTapRing(cx: number, cy: number): void {
    if (this.#isSuspended() || !this.#flightLayer) return;
    const ring = document.createElement("div");
    ring.className = "lx-tap-ring";
    ring.style.transform = `translate3d(${cx}px, ${cy}px, 0)`;
    this.#flightLayer.appendChild(ring);
    this.#activeElements.add(ring);
    window.setTimeout(() => {
      ring.remove();
      this.#activeElements.delete(ring);
    }, 520);
  }

  animateParabolicMascot(
    persona: FactoryMascotPersona,
    from: ViewportPoint,
    to: ViewportPoint,
    durationMs: number,
    arcHeight = 68,
  ): Promise<void> {
    if (this.#isSuspended() || !this.#flightLayer) {
      return Promise.resolve();
    }
    const layer = this.#flightLayer;
    return new Promise((resolve) => {
      const el = document.createElement("div");
      el.className = "lx-flying-mascot";
      const dirX = to.cx - from.cx;
      const dirY = to.cy - from.cy;
      const len = Math.hypot(dirX, dirY) || 1;
      el.appendChild(
        createMascotSvgElement(
          persona,
          42,
          (dirX / len) * 2.2,
          (dirY / len) * 1.6,
        ),
      );
      layer.appendChild(el);
      this.#activeElements.add(el);

      const ctrlX = (from.cx + to.cx) / 2;
      const ctrlY = Math.min(from.cy, to.cy) - arcHeight;
      const start = performance.now();

      const step = (now: number) => {
        if (this.#disposed || this.#reducedMotion) {
          el.remove();
          this.#activeElements.delete(el);
          resolve();
          return;
        }
        const rawT = Math.min(1, (now - start) / Math.max(1, durationMs));
        const t =
          rawT < 0.5
            ? 4 * rawT * rawT * rawT
            : 1 - Math.pow(-2 * rawT + 2, 3) / 2;
        const omt = 1 - t;
        const x = omt * omt * from.cx + 2 * omt * t * ctrlX + t * t * to.cx;
        const y = omt * omt * from.cy + 2 * omt * t * ctrlY + t * t * to.cy;

        const vx = 2 * omt * (ctrlX - from.cx) + 2 * t * (to.cx - ctrlX);
        const vy = 2 * omt * (ctrlY - from.cy) + 2 * t * (to.cy - ctrlY);
        const tilt = Math.max(-18, Math.min(18, vx * 0.032));
        const stretch = 1 + Math.sin(rawT * Math.PI) * 0.12;
        const landingSquash = rawT > 0.86 ? (rawT - 0.86) / 0.14 : 0;
        const sx = stretch * (1 + landingSquash * 0.14);
        const sy =
          (1 / stretch) * (1 - landingSquash * 0.14) +
          (Math.abs(vy) > 120 ? 0.05 : 0);

        el.style.transform = `translate3d(${(x - 22).toFixed(1)}px, ${(y - 22).toFixed(1)}px, 0) rotate(${tilt.toFixed(1)}deg) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
        if (rawT < 1) {
          const id = requestAnimationFrame((nextNow) => {
            this.#activeRafIds.delete(id);
            step(nextNow);
          });
          this.#activeRafIds.add(id);
        } else {
          el.remove();
          this.#activeElements.delete(el);
          resolve();
        }
      };

      const firstId = requestAnimationFrame((now) => {
        this.#activeRafIds.delete(firstId);
        step(now);
      });
      this.#activeRafIds.add(firstId);
    });
  }

  animateFlyingCard(
    card: FactoryCardView,
    fromRect: ViewportRect,
    toRect: ViewportRect,
    options: FlyingCardOptions = {},
  ): Promise<void> {
    if (this.#isSuspended() || !this.#flightLayer) {
      return Promise.resolve();
    }
    const { arcHeight = 52, durationMs = 520, tiltPeak = 7 } = options;
    const layer = this.#flightLayer;
    return new Promise((resolve) => {
      const clone = createFlyingCardNode(card, options);
      clone.style.width = `${Math.max(180, fromRect.width)}px`;
      layer.appendChild(clone);
      this.#activeElements.add(clone);

      const ctrlX = (fromRect.left + toRect.left) / 2;
      const ctrlY = Math.min(fromRect.top, toRect.top) - arcHeight;
      const start = performance.now();

      const step = (now: number) => {
        if (this.#disposed || this.#reducedMotion) {
          clone.remove();
          this.#activeElements.delete(clone);
          resolve();
          return;
        }
        const rawT = Math.min(1, (now - start) / Math.max(1, durationMs));
        const t =
          rawT < 0.5
            ? 2.2 * rawT * rawT * (1.2 - 0.4 * rawT)
            : 1 - Math.pow(1 - rawT, 3.2) * 0.9;
        const clampedT = Math.min(1, Math.max(0, t));
        const omt = 1 - clampedT;

        const x =
          omt * omt * fromRect.left +
          2 * omt * clampedT * ctrlX +
          clampedT * clampedT * toRect.left;
        const y =
          omt * omt * fromRect.top +
          2 * omt * clampedT * ctrlY +
          clampedT * clampedT * toRect.top;
        const lift = Math.sin(rawT * Math.PI);
        const rot = Math.sin(rawT * Math.PI) * tiltPeak;
        const scale = 1 + lift * 0.045;

        clone.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) rotate(${rot.toFixed(2)}deg) scale(${scale.toFixed(3)})`;
        if (rawT < 1) {
          const id = requestAnimationFrame((nextNow) => {
            this.#activeRafIds.delete(id);
            step(nextNow);
          });
          this.#activeRafIds.add(id);
        } else {
          clone.remove();
          this.#activeElements.delete(clone);
          resolve();
        }
      };

      const firstId = requestAnimationFrame((now) => {
        this.#activeRafIds.delete(firstId);
        step(now);
      });
      this.#activeRafIds.add(firstId);
    });
  }

  dispose(): void {
    this.#disposed = true;
    for (const id of this.#activeRafIds) {
      cancelAnimationFrame(id);
    }
    this.#activeRafIds.clear();
    for (const el of this.#activeElements) {
      el.remove();
    }
    this.#activeElements.clear();
    this.#clearParticles();
  }
}
